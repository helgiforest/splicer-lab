//! The editor's develop state for the open photo: its base image (retouch
//! + crop, rendered in the background, with the color guide planes), undo/
//! redo. The color itself is applied on the GPU every frame (gpu.rs — the
//! Electron GLImage shader); the CPU colors a small copy alongside for the
//! histogram and the grid preview, like the Electron histogram does.

use eframe::egui;
use image::RgbImage;
use serde_json::Value;
use splicer_core::cache::{self, Kind};
use splicer_core::color::{self, Adjust, Guides, CURRENT_PV};
use splicer_core::library::Item;
use splicer_core::render::{geometry, retouch, Edits};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

/// the base drawn at fit and moderate zoom (screen-sized: sampled without
/// mipmaps it shouldn't be much bigger than what it covers)
const DISPLAY_LONG: u32 = 2400;

/// App.jsx's FULL_RES_SIZE_LIMIT: originals up to this size are edited
/// directly (retouch computed on the real pixels, like the Electron app);
/// bigger ones work on the 3200 px proxy
const FULL_RES_SIZE_LIMIT: f64 = 30.0 * 1024.0 * 1024.0;

/// the CPU-colored copy's long edge (histogram ~480, preview 560)
const SMALL_LONG: u32 = 560;

static BASE_IDS: AtomicU64 = AtomicU64::new(1);

pub struct Base {
    /// unique per image (the GPU keeps its texture by this)
    pub id: u64,
    pub img: RgbImage,
    pub guides: Guides,
    /// `img` at ≤560 px for the CPU coloring
    small: RgbImage,
    /// the untouched working pixels — what the tools sample (source
    /// picking, red eye, the white balance eyedropper)
    work: Arc<RgbImage>,
    /// `work` with the retouching applied (deep zoom renders from it)
    retouched: Arc<RgbImage>,
    /// some Remove stroke is still unfilled or waiting for its network
    pub pending: bool,
}

impl Base {
    fn new(img: RgbImage, guides: Guides, work: Arc<RgbImage>, retouched: Arc<RgbImage>, pending: bool) -> Base {
        let (w, h) = (img.width(), img.height());
        let k = (SMALL_LONG as f32 / w.max(h) as f32).min(1.0);
        let small = image::imageops::thumbnail(&img, ((w as f32 * k).round() as u32).max(1), ((h as f32 * k).round() as u32).max(1));
        Base { id: BASE_IDS.fetch_add(1, Ordering::Relaxed), img, guides, small, work, retouched, pending }
    }
}

type Slot = Arc<Mutex<Option<Result<Base, String>>>>;

struct BaseJob {
    slot: Slot,
    cancel: Arc<AtomicBool>,
}

pub struct Develop {
    base_key: String,
    job: Option<BaseJob>,
    pub base: Option<Arc<Base>>,
    pub error: Option<String>,
    shown: Option<Adjust>,
    /// the small copy colored on the CPU (histogram, grid preview)
    pub colored: Option<RgbImage>,
    undo: Vec<Snap>,
    redo: Vec<Snap>,
    pub zoom: f32,
    pub pan: egui::Vec2,
    /// a double-click zoom-to-fit in flight
    pub flip: Option<crate::zoom::Flip>,
    /// the stage size last frame (a resize refits, like the Electron stage)
    pub stage_size: egui::Vec2,
    pub proxy: Option<Arc<RgbImage>>,
    /// the decoded working pixels, kept across edits of the same photo
    work: Arc<Mutex<Option<(String, Arc<RgbImage>)>>>,
    /// deep zoom: the same render at full working resolution (long edge
    /// ≤ FULL_LONG), with its own guides
    full: FullRes,
    /// Before/After: the same framing with no retouch (its color is the
    /// untouched adjust) — App.jsx displayAdjust/displayStamp while comparing
    plain: FullRes,
}

/// the deep-zoom texture's long-edge cap (GPU texture limits, memory)
const FULL_LONG: u32 = 8192;

#[derive(Default)]
struct FullRes {
    key: String,
    job: Option<Arc<Mutex<Option<Base>>>>,
    base: Option<Arc<Base>>,
}

/// the edits that shape the base: everything but `adjust`
fn base_key(it: &Item) -> String {
    let mut v = it.edits.clone().unwrap_or(Value::Null);
    if let Value::Object(m) = &mut v {
        m.remove("adjust");
    }
    // Remove strokes look different per AI mode
    format!("{:x}|{:?}|{}", md5::compute(v.to_string()), splicer_core::remove::ai_mode(), splicer_core::neural::lama_available())
}

/// the photo's color settings as the sliders show them: a stored adjust
/// keeps its process version (none = 1), a fresh one starts on the current
pub fn adjust_of(it: &Item) -> Adjust {
    it.edits
        .as_ref()
        .and_then(|e| e.get("adjust"))
        .and_then(|a| serde_json::from_value::<Adjust>(a.clone()).ok())
        .map(|mut a| {
            a.pv = Some(a.pv.unwrap_or(1));
            a
        })
        .unwrap_or(Adjust { pv: Some(CURRENT_PV), ..Default::default() })
}

impl Develop {
    pub fn new(_it: &Item) -> Develop {
        Develop {
            base_key: String::new(),
            job: None,
            base: None,
            error: None,
            shown: None,
            colored: None,
            undo: vec![],
            redo: vec![],
            zoom: 1.0,
            pan: egui::Vec2::ZERO,
            flip: None,
            stage_size: egui::Vec2::ZERO,
            proxy: None,
            work: Arc::new(Mutex::new(None)),
            full: FullRes::default(),
            plain: FullRes::default(),
        }
    }

    /// the compare view's base: the working pixels cropped/turned like the
    /// photo, without strokes or red eye (made on first use, kept per crop)
    pub fn plain_base(&mut self, ctx: &egui::Context, it: &Item) -> Option<Arc<Base>> {
        let base = self.base.clone()?;
        let mut geo = Edits::from_json(it.edits.as_ref()).unwrap_or_default();
        geo.stamp = None;
        geo.heal = None;
        geo.redeye = None;
        geo.adjust = None;
        let key = format!("{}|{}|{}|{}|{}|{}", it.path, geo.theta, geo.qcx, geo.qcy, geo.cw, geo.ch);
        let f = &mut self.plain;
        if f.key != key {
            f.key = key;
            f.base = None;
            let slot = Arc::new(Mutex::new(None));
            f.job = Some(slot.clone());
            let (w, h, ctx2) = (it.w, it.h, ctx.clone());
            std::thread::spawn(move || {
                let e = Some(&geo).filter(|g| g.cw > 0.0);
                let img = geometry(&base.work, w, h, e, Some(DISPLAY_LONG));
                let guides = guides_for(&img, w, h, e);
                *slot.lock().unwrap() = Some(Base::new(img, guides, base.work.clone(), base.work.clone(), false));
                ctx2.request_repaint();
            });
        }
        if let Some(b) = f.job.as_ref().and_then(|s| s.lock().unwrap().take()) {
            f.job = None;
            f.base = Some(Arc::new(b));
        }
        f.base.clone()
    }

    /// the full-resolution base for deep zoom once it's made; asks for it
    /// (`want` = the view needs more pixels than the display base has)
    pub fn full_base(&mut self, ctx: &egui::Context, it: &Item, want: bool) -> Option<Arc<Base>> {
        // only from a finished base: its retouch is already done
        let base = self.base.clone().filter(|b| !b.pending && self.job.is_none())?;
        let f = &mut self.full;
        let key = self.base_key.clone();
        if f.key != key {
            if !want {
                return None;
            }
            f.key = key;
            f.base = None;
            let slot = Arc::new(Mutex::new(None));
            f.job = Some(slot.clone());
            let (w, h, edits, ctx2) = (it.w, it.h, Edits::from_json(it.edits.as_ref()), ctx.clone());
            std::thread::spawn(move || {
                let img = geometry(&base.retouched, w, h, edits.as_ref(), Some(FULL_LONG));
                let guides = guides_for(&img, w, h, edits.as_ref());
                *slot.lock().unwrap() = Some(Base::new(img, guides, base.work.clone(), base.retouched.clone(), false));
                ctx2.request_repaint();
            });
        }
        if let Some(b) = f.job.as_ref().and_then(|s| s.lock().unwrap().take()) {
            f.job = None;
            f.base = Some(Arc::new(b));
        }
        f.base.clone()
    }

    /// the current base (None until the first pass is in); starts a new one
    /// when the retouch/crop changed, and recolors the small CPU copy
    pub fn update(&mut self, ctx: &egui::Context, it: &Item) -> Option<Arc<Base>> {
        let key = base_key(it);
        if key != self.base_key {
            self.base_key = key;
            // whatever the previous composite was still doing is moot now
            if let Some(j) = self.job.take() {
                j.cancel.store(true, Ordering::Relaxed);
            }
            let slot: Slot = Arc::new(Mutex::new(None));
            let cancel = Arc::new(AtomicBool::new(false));
            self.job = Some(BaseJob { slot: slot.clone(), cancel: cancel.clone() });
            let (path, w, h, size, edits, ctx2, work) = (it.path.clone(), it.w, it.h, it.size_bytes, Edits::from_json(it.edits.as_ref()), ctx.clone(), self.work.clone());
            std::thread::spawn(move || make_base(&path, w, h, size, edits.as_ref(), &work, &slot, &cancel, &ctx2));
        }
        let done = self.job.as_ref().and_then(|j| j.slot.lock().unwrap().take());
        if let Some(r) = done {
            match r {
                Ok(b) => {
                    let last = !b.pending;
                    self.proxy = Some(b.work.clone());
                    self.base = Some(Arc::new(b));
                    self.shown = None; // recolor the small copy
                    self.error = None;
                    if last {
                        self.job = None;
                    }
                }
                Err(e) => {
                    self.error = Some(e);
                    self.job = None;
                }
            }
        }
        let base = self.base.clone()?;
        let adjust = adjust_of(it);
        if self.shown.as_ref() != Some(&adjust) {
            // ≤560 px: well under a millisecond or two
            let mut img = base.small.clone();
            let (w, h) = (img.width() as usize, img.height() as usize);
            color::apply_with(&mut img, w, h, 3, &adjust, Some(&base.guides));
            self.colored = Some(img);
            self.shown = Some(adjust);
        }
        Some(base)
    }

    /// Remove fills still being computed (the "Filling…" pill)
    pub fn filling(&self) -> bool {
        self.job.is_some() && self.base.as_ref().is_some_and(|b| b.pending)
    }

    /// changes whenever the shown image is recolored (for the histogram)
    pub fn shown_stamp(&self) -> u64 {
        self.shown.as_ref().map_or(0, |a| {
            let v = [a.temp, a.tint, a.saturation, a.vibrance, a.exposure, a.contrast, a.highlights, a.shadows, a.white_point, a.black_point, a.texture, a.clarity, a.dehaze];
            v.iter().enumerate().fold(1469598103934665603u64, |h, (i, x)| (h ^ ((*x as i64 as u64) << (i % 7))).wrapping_mul(1099511628211))
        })
    }

    /// whether a newer base is still being made (a crop/retouch change)
    pub fn busy(&self) -> bool {
        self.job.is_some()
    }

    /// the shown image is final (no fill still to land) — only then is it
    /// worth writing as the grid's preview
    pub fn settled(&self) -> bool {
        self.job.is_none() && self.base.as_ref().is_some_and(|b| !b.pending)
    }

    // ---- undo (App.jsx hist: one history for everything, 50 deep)
    /// before a change outside the crop tool
    pub fn snapshot(&mut self, it: &Item) {
        self.push(Snap { edits: it.edits.clone(), crop: None });
    }
    pub fn push(&mut self, s: Snap) {
        self.undo.push(s);
        if self.undo.len() > 50 {
            self.undo.remove(0);
        }
        self.redo.clear();
    }
    /// takes the state to go back to, keeping `current` for redo
    pub fn pop_undo(&mut self, current: Snap) -> Option<Snap> {
        let s = self.undo.pop()?;
        self.redo.push(current);
        Some(s)
    }
    pub fn pop_redo(&mut self, current: Snap) -> Option<Snap> {
        let s = self.redo.pop()?;
        self.undo.push(current);
        Some(s)
    }
}

/// one undo step: the photo's edits, plus — when taken in the crop tool —
/// the live frame, aspect and flip (App.jsx snapshot: rect/view/aspect/
/// flipped/adjust/stamp/redeye)
#[derive(Clone)]
pub struct Snap {
    pub edits: Option<Value>,
    pub crop: Option<(crate::crop::Geo, &'static str, bool)>,
}

fn guides_for(img: &RgbImage, w: f64, h: f64, edits: Option<&Edits>) -> Guides {
    let cw = edits.map(|e| if e.cw > 0.0 { e.cw } else { w }).unwrap_or(w);
    color::compute_guides(img, img.width() as usize, img.height() as usize, 3, img.width() as f64 / cw, w.hypot(h))
}

/// the working pixels: the original when it's small enough (Electron's
/// full-res rule), else the proxy
fn load_work(path: &str, size: f64, cache_slot: &Mutex<Option<(String, Arc<RgbImage>)>>) -> Result<Arc<RgbImage>, String> {
    if let Some((p, img)) = cache_slot.lock().unwrap().as_ref() {
        if p == path {
            return Ok(img.clone());
        }
    }
    let p = std::path::Path::new(path);
    let img = if size > 0.0 && size <= FULL_RES_SIZE_LIMIT {
        cache::decode_oriented(p)?.to_rgb8()
    } else {
        let file = cache::ensure(Kind::Proxy, p)?;
        image::open(&file).map_err(|e| e.to_string())?.to_rgb8()
    };
    let img = Arc::new(img);
    *cache_slot.lock().unwrap() = Some((path.to_string(), img.clone()));
    Ok(img)
}

/// the base in passes, each handed over as soon as it's ready (removeTool's
/// async composite): strokes from cache first (unfilled ones left as they
/// are), then PatchMatch fills, then the networks
fn make_base(path: &str, w: f64, h: f64, size: f64, edits: Option<&Edits>, work: &Mutex<Option<(String, Arc<RgbImage>)>>, slot: &Slot, cancel: &Arc<AtomicBool>, ctx: &egui::Context) {
    use splicer_core::remove::{set_cancel, set_fill_level, take_pending, FillLevel};
    let trace = std::env::var("SPLICER_TRACE").is_ok();
    let t0 = std::time::Instant::now();
    let work = match load_work(path, size, work) {
        Ok(w) => w,
        Err(e) => {
            *slot.lock().unwrap() = Some(Err(e));
            ctx.request_repaint();
            return;
        }
    };
    if trace {
        eprintln!("[base] decoded at {:.0} ms", t0.elapsed().as_secs_f64() * 1e3);
    }
    set_cancel(Some(cancel.clone()));
    for level in [FillLevel::CachedOnly, FillLevel::Patch, FillLevel::Full] {
        if cancel.load(Ordering::Relaxed) {
            break;
        }
        set_fill_level(level);
        take_pending();
        let retouched = retouch(&work, w, edits).map(Arc::new).unwrap_or_else(|| work.clone());
        let pending = take_pending();
        if cancel.load(Ordering::Relaxed) {
            break;
        }
        let t1 = std::time::Instant::now();
        let img = geometry(&retouched, w, h, edits, Some(DISPLAY_LONG));
        let t2 = std::time::Instant::now();
        let guides = guides_for(&img, w, h, edits);
        if trace {
            eprintln!("[base] retouch→{:.0} geometry {:.0} guides {:.0} ms", (t1 - t0).as_secs_f64() * 1e3, (t2 - t1).as_secs_f64() * 1e3, t2.elapsed().as_secs_f64() * 1e3);
            eprintln!("[base] {level:?} pending={pending} at {:.0} ms ({}x{})", t0.elapsed().as_secs_f64() * 1e3, work.width(), work.height());
        }
        *slot.lock().unwrap() = Some(Ok(Base::new(img, guides, work.clone(), retouched, pending && level != FillLevel::Full)));
        ctx.request_repaint();
        if !pending {
            break;
        }
    }
    set_fill_level(FillLevel::Full);
    set_cancel(None);
}

/// stores the sliders back into the item's edits
pub fn set_adjust(it: &mut Item, a: &Adjust) {
    let v = serde_json::to_value(a).unwrap_or(Value::Null);
    let mut v = match v {
        Value::Object(m) => m,
        _ => return,
    };
    // the JS stores `pv` only from process version 2 on (none = 1)
    if a.pv.unwrap_or(1) < 2 {
        v.remove("pv");
    }
    // whole numbers as JS writes them (0, not 0.0)
    for x in v.values_mut() {
        if let Some(f) = x.as_f64() {
            if f.fract() == 0.0 {
                *x = Value::from(f as i64);
            }
        }
    }
    let m = it.edits_mut();
    if a.is_default() && a.pv.unwrap_or(1) < 2 {
        m.remove("adjust");
    } else {
        m.insert("adjust".into(), Value::Object(v));
    }
}

// ------------------------------------------------------------------ panel

const GROUPS: [(&str, &[(&str, &str)]); 3] = [
    ("Color", &[("temp", "Temperature"), ("tint", "Tint"), ("vibrance", "Vibrance"), ("saturation", "Saturation")]),
    ("Light & Shadows", &[("exposure", "Exposure"), ("contrast", "Contrast"), ("highlights", "Highlights"), ("shadows", "Shadows"), ("whitePoint", "Whites"), ("blackPoint", "Blacks")]),
    ("Presence", &[("texture", "Texture"), ("clarity", "Clarity"), ("dehaze", "Dehaze")]),
];

fn field<'a>(a: &'a mut Adjust, key: &str) -> &'a mut f64 {
    match key {
        "temp" => &mut a.temp,
        "tint" => &mut a.tint,
        "vibrance" => &mut a.vibrance,
        "saturation" => &mut a.saturation,
        "exposure" => &mut a.exposure,
        "contrast" => &mut a.contrast,
        "highlights" => &mut a.highlights,
        "shadows" => &mut a.shadows,
        "whitePoint" => &mut a.white_point,
        "blackPoint" => &mut a.black_point,
        "texture" => &mut a.texture,
        "clarity" => &mut a.clarity,
        _ => &mut a.dehaze,
    }
}

/// the develop groups (collapsible, a count badge, a reset per group, the
/// white-balance picker in Color's header); returns true when edits changed
pub fn panel(ui: &mut egui::Ui, it: &mut Item, dev: &mut Develop, collapsed: &mut [bool; 3]) -> bool {
    use crate::widgets::paint_icon;
    use eframe::egui::{pos2, vec2, Align2, Color32, FontId, Rect, Sense, Stroke};
    let p = crate::theme::pal(ui.ctx());
    let mut a = adjust_of(it);
    let before = a.clone();
    let mut begin = false;
    // .pv-note: an older edit keeps its process version — offered, never
    // forced (undoable)
    if a.pv.unwrap_or(1) < color::CURRENT_PV {
        ui.add_space(10.0);
        let (row, _) = ui.allocate_exact_size(vec2(ui.available_width(), 24.0), Sense::hover());
        ui.painter().text(row.left_center(), Align2::LEFT_CENTER, "Older processing", FontId::proportional(12.0), p.muted);
        let g = ui.painter().layout_no_wrap("Update".into(), FontId::proportional(12.0), p.muted);
        let br = Rect::from_min_size(pos2(row.right() - g.size().x - 24.0, row.center().y - 11.0), vec2(g.size().x + 24.0, 22.0));
        let bresp = ui.interact(br, ui.id().with("pv-update"), Sense::click());
        ui.painter().rect_stroke(br, 11.0, Stroke::new(1.0, if bresp.hovered() { p.faint } else { p.stroke }), egui::StrokeKind::Inside);
        ui.painter().galley(br.center() - g.size() / 2.0, g, if bresp.hovered() { p.text } else { p.muted });
        if bresp.clicked() {
            begin = true;
            a.pv = Some(color::CURRENT_PV);
        }
        ui.add_space(2.0);
    }
    for (gi, (title, fields)) in GROUPS.iter().enumerate() {
        ui.spacing_mut().item_spacing.y = 0.0;
        // .sec: margin-top 12px (after the previous body's 6px), a hairline,
        // then the 44px head with its 30px toggle
        ui.add_space(12.0);
        let (r, _) = ui.allocate_exact_size(vec2(ui.available_width(), 1.0), Sense::hover());
        ui.painter().rect_filled(r, 0.0, p.stroke_soft);
        ui.add_space(7.0);
        let (hr, hresp) = ui.allocate_exact_size(vec2(ui.available_width(), 30.0), Sense::click());
        ui.add_space(7.0);
        // .sec-toggle:hover, transition background .12s
        let th = crate::anim::t(ui.ctx(), ui.id().with(("sec-h", gi)), hresp.hovered(), 0.12);
        if th > 0.0 {
            ui.painter().rect_filled(Rect::from_min_max(hr.min - vec2(8.0, 0.0), pos2(hr.right() - 62.0, hr.bottom())), 8.0, crate::anim::fade(p.hover, th));
        }
        let count = fields.iter().filter(|(k, _)| *field(&mut a, k) != 0.0).count();
        // the CHEVRON svg (12px, stroke 2.4 of 24), turned −90° when closed
        {
            // rotate(-90deg) when closed, transition transform .2s
            let tc = crate::anim::t(ui.ctx(), ui.id().with(("sec-c", gi)), collapsed[gi], 0.2);
            let (sn, cs) = (-std::f32::consts::FRAC_PI_2 * tc).sin_cos();
            let c = pos2(hr.left() + 6.0, hr.center().y);
            let pts: [(f32, f32); 3] = [(-3.0, -1.5), (0.0, 1.5), (3.0, -1.5)];
            let pts: Vec<_> = pts.iter().map(|&(x, y)| c + vec2(x * cs - y * sn, x * sn + y * cs)).collect();
            ui.painter().add(egui::Shape::line(pts, Stroke::new(1.2, p.faint)));
        }
        // .sec-toggle: 12.5px, 650
        let tg = ui.painter().layout_no_wrap(title.to_string(), crate::theme::font(12.5, crate::theme::W_650), p.text);
        let tx = hr.left() + 20.0;
        let tw = tg.size().x;
        ui.painter().galley(pos2(tx, hr.center().y - tg.size().y / 2.0), tg, p.text);
        if count > 0 {
            // .sec-count: 18px pill, 10.5px 700
            let cg = ui.painter().layout_no_wrap(count.to_string(), crate::theme::font(10.5, crate::theme::W_BOLD), p.accent_text);
            let pw = (cg.size().x + 12.0).max(18.0);
            let pill = Rect::from_min_size(pos2(tx + tw + 8.0, hr.center().y - 9.0), vec2(pw, 18.0));
            ui.painter().rect_filled(pill, 9.0, p.accent_soft);
            ui.painter().galley(pill.center() - cg.size() / 2.0, cg, p.accent_text);
        }
        // right-side icons: reset group, (Color) white balance picker
        let mut x = hr.right();
        let mut icon_hit = false;
        if gi == 0 {
            // .ib (26px, radius 7): hover background, .on while picking
            let r = Rect::from_center_size(pos2(x - 13.0, hr.center().y), vec2(26.0, 26.0));
            let resp = ui.interact(r, ui.id().with(("wb", gi)), Sense::click()).on_hover_text("White balance selector (W) — click something that should be neutral gray or white");
            let picking = ui.ctx().data(|d| d.get_temp::<bool>(egui::Id::new("wb-picking"))).unwrap_or(false);
            if picking {
                ui.painter().rect_filled(r, 7.0, p.accent_soft);
            } else if resp.hovered() {
                ui.painter().rect_filled(r, 7.0, p.hover);
            }
            paint_icon(ui, "tool_wb", Rect::from_center_size(r.center(), vec2(14.0, 14.0)), if picking { p.accent_text } else if resp.hovered() { p.text } else { p.faint });
            icon_hit |= resp.hovered();
            if resp.clicked() {
                ui.ctx().data_mut(|d| d.insert_temp(egui::Id::new("wb-pick"), true));
            }
            x -= 30.0;
        }
        let r = Rect::from_center_size(pos2(x - 13.0, hr.center().y), vec2(26.0, 26.0));
        let resp = ui.interact(r, ui.id().with(("greset", gi)), if count > 0 { Sense::click() } else { Sense::hover() });
        if count > 0 {
            if resp.hovered() {
                ui.painter().rect_filled(r, 7.0, p.hover);
            }
            paint_icon(ui, "reset", Rect::from_center_size(r.center(), vec2(14.0, 14.0)), if resp.hovered() { p.text } else { p.faint });
            icon_hit |= resp.hovered();
        }
        if count > 0 && resp.on_hover_text(format!("Reset {title}")).clicked() {
            begin = true;
            for (k, _) in fields.iter() {
                *field(&mut a, k) = 0.0;
            }
        }
        if hresp.clicked() && !icon_hit {
            collapsed[gi] = !collapsed[gi];
        }
        if collapsed[gi] {
            continue;
        }
        ui.spacing_mut().item_spacing.y = 0.0;
        for (key, label) in fields.iter() {
            ui.add_space(3.0);
            let v = field(&mut a, key);
            let (lr, _) = ui.allocate_exact_size(vec2(ui.available_width(), 20.0), Sense::hover());
            // .sl:hover .sl-label, transition color .12s
            let hov = ui.rect_contains_pointer(lr.expand2(vec2(0.0, 14.0)));
            let tl = crate::anim::t(ui.ctx(), ui.id().with(("sl-h", *key)), hov, 0.12);
            ui.painter().text(lr.left_center(), Align2::LEFT_CENTER, *label, FontId::proportional(12.5), crate::anim::mix(p.muted, p.text, tl));
            let txt = if *v == 0.0 { "0".to_string() } else if *v > 0.0 { format!("+{}", *v as i64) } else { format!("−{}", (-*v) as i64) };
            ui.painter().text(lr.right_center(), Align2::RIGHT_CENTER, txt, crate::theme::font(12.0, crate::theme::W_SEMIBOLD), if *v == 0.0 { p.faint } else { p.accent_text });
            let grad = match *key {
                "temp" => Some([Color32::from_rgb(0x4f, 0x8f, 0xd9), Color32::from_rgb(0xe8, 0xb2, 0x3d)]),
                "tint" => Some([Color32::from_rgb(0x43, 0xb1, 0x6a), Color32::from_rgb(0xd6, 0x51, 0x9b)]),
                _ => None,
            };
            let bub = if *v == 0.0 { "0".to_string() } else if *v > 0.0 { format!("+{}", *v as i64) } else { format!("−{}", (-*v) as i64) };
            let r = crate::widgets::range_track_b(ui, v, -100.0, 100.0, 0.0, grad, Some(bub));
            if r.drag_started() || (r.changed() && !r.dragged()) {
                begin = true;
            }
            if r.double_clicked() {
                begin = true;
                *v = 0.0;
            }
            ui.add_space(5.0);
        }
        ui.add_space(6.0);
        let _ = Stroke::NONE;
    }
    if a == before {
        return false;
    }
    if begin {
        dev.snapshot(it);
    }
    set_adjust(it, &a);
    true
}
