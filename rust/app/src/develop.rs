//! The editor's develop state for the open photo: its base image (retouch
//! + crop, rendered once in the background, with the color guide planes),
//! the color sliders applied live on top of it, undo/redo.

use eframe::egui::{self, ColorImage, TextureHandle, TextureOptions};
use image::RgbImage;
use serde_json::Value;
use splicer_core::cache::{self, Kind};
use splicer_core::color::{self, Adjust, Guides, CURRENT_PV};
use splicer_core::library::Item;
use splicer_core::render::{render_base, Edits};
use std::sync::{Arc, Mutex};

/// the editor works on this long edge (the proxy is 3200): enough to look
/// sharp on a large screen, small enough that a slider move recolors it in
/// a few ms
const DISPLAY_LONG: u32 = 2400;

pub struct Base {
    pub img: RgbImage,
    guides: Guides,
    /// the untouched proxy — what the tools sample (source picking, red
    /// eye, the white balance eyedropper)
    proxy: Arc<RgbImage>,
}

type Slot = Arc<Mutex<Option<Result<Base, String>>>>;

pub struct Develop {
    base_key: String,
    job: Option<Slot>,
    pub base: Option<Arc<Base>>,
    pub error: Option<String>,
    tex: Option<TextureHandle>,
    shown: Option<Adjust>,
    /// the colored display image, kept for the preview written on save
    pub colored: Option<RgbImage>,
    undo: Vec<Option<Value>>,
    redo: Vec<Option<Value>>,
    pub zoom: f32,
    pub pan: egui::Vec2,
    pub proxy: Option<Arc<RgbImage>>,
    /// deep zoom: the same render from the original (long edge ≤ FULL_LONG),
    /// colored in the background once the sliders rest
    full: FullRes,
}

/// the deep-zoom texture's long-edge cap (GPU texture limits, memory)
const FULL_LONG: u32 = 8192;

#[derive(Default)]
struct FullRes {
    key: String,
    job: Option<Slot>,
    base: Option<Arc<Base>>,
    color_job: Option<Arc<Mutex<Option<(Adjust, RgbImage)>>>>,
    tex: Option<TextureHandle>,
    shown: Option<Adjust>,
    seen: Option<(Adjust, std::time::Instant)>,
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
            tex: None,
            shown: None,
            colored: None,
            undo: vec![],
            redo: vec![],
            zoom: 1.0,
            pan: egui::Vec2::ZERO,
            proxy: None,
            full: FullRes::default(),
        }
    }

    /// the full-resolution texture for deep zoom, when it's current; asks
    /// for it to be made otherwise (`want` = the view needs more pixels
    /// than the display image has)
    pub fn full_texture(&mut self, ctx: &egui::Context, it: &Item, want: bool) -> Option<TextureHandle> {
        let f = &mut self.full;
        let key = base_key(it);
        if !want && f.key != key {
            return None;
        }
        if f.key != key {
            f.key = key;
            f.base = None;
            f.shown = None;
            f.color_job = None;
            let slot: Slot = Arc::new(Mutex::new(None));
            f.job = Some(slot.clone());
            let (path, w, h, edits, ctx2) = (it.path.clone(), it.w, it.h, Edits::from_json(it.edits.as_ref()), ctx.clone());
            std::thread::spawn(move || {
                let r = (|| {
                    let orig = cache::decode_oriented(std::path::Path::new(&path))?.to_rgb8();
                    let (ow, oh) = (orig.width() as f64, orig.height() as f64);
                    let _ = (w, h);
                    let img = render_base(&orig, ow, oh, edits.as_ref(), Some(FULL_LONG));
                    let cw = edits.as_ref().map(|e| if e.cw > 0.0 { e.cw } else { ow }).unwrap_or(ow);
                    let guides = color::compute_guides(&img, img.width() as usize, img.height() as usize, 3, img.width() as f64 / cw, ow.hypot(oh));
                    Ok(Base { img, guides, proxy: Arc::new(RgbImage::new(1, 1)) })
                })();
                *slot.lock().unwrap() = Some(r);
                ctx2.request_repaint();
            });
        }
        if let Some(r) = f.job.as_ref().and_then(|s| s.lock().unwrap().take()) {
            f.job = None;
            f.base = r.ok().map(Arc::new);
        }
        let adjust = adjust_of(it);
        // a finished coloring lands as the texture
        if let Some(done) = f.color_job.as_ref().and_then(|j| j.lock().unwrap().take()) {
            f.color_job = None;
            let (a, img) = done;
            let ci = ColorImage::from_rgb([img.width() as usize, img.height() as usize], img.as_raw());
            let opts = TextureOptions { magnification: egui::TextureFilter::Linear, minification: egui::TextureFilter::Linear, mipmap_mode: Some(egui::TextureFilter::Linear), ..Default::default() };
            match &mut f.tex {
                Some(t) if t.size() == ci.size => t.set(ci, opts),
                _ => f.tex = Some(ctx.load_texture("develop-full", ci, opts)),
            }
            f.shown = Some(a);
        }
        // recolor once the sliders have rested a moment
        if f.seen.as_ref().map(|s| &s.0) != Some(&adjust) {
            f.seen = Some((adjust.clone(), std::time::Instant::now()));
        }
        let rested = f.seen.as_ref().is_some_and(|s| s.1.elapsed().as_millis() > 180);
        if want && f.color_job.is_none() && f.shown.as_ref() != Some(&adjust) {
            if let Some(base) = f.base.clone() {
                if rested {
                    let job = Arc::new(Mutex::new(None));
                    f.color_job = Some(job.clone());
                    let (a, ctx2) = (adjust.clone(), ctx.clone());
                    std::thread::spawn(move || {
                        let mut img = base.img.clone();
                        let (w, h) = (img.width() as usize, img.height() as usize);
                        color::apply_with(&mut img, w, h, 3, &a, Some(&base.guides));
                        *job.lock().unwrap() = Some((a, img));
                        ctx2.request_repaint();
                    });
                } else {
                    ctx.request_repaint_after(std::time::Duration::from_millis(200));
                }
            }
        }
        (f.shown.as_ref() == Some(&adjust)).then(|| f.tex.clone()).flatten()
    }

    /// the texture to show (None while the base is being made)
    pub fn texture(&mut self, ctx: &egui::Context, it: &Item) -> Option<TextureHandle> {
        let key = base_key(it);
        if key != self.base_key {
            self.base_key = key;
            let slot: Slot = Arc::new(Mutex::new(None));
            self.job = Some(slot.clone());
            let (path, w, h, edits, ctx2) = (it.path.clone(), it.w, it.h, Edits::from_json(it.edits.as_ref()), ctx.clone());
            std::thread::spawn(move || {
                let r = make_base(&path, w, h, edits.as_ref());
                *slot.lock().unwrap() = Some(r);
                ctx2.request_repaint();
            });
        }
        let done = self.job.as_ref().and_then(|slot| slot.lock().unwrap().take());
        {
            if let Some(r) = done {
                match r {
                    Ok(b) => {
                        self.proxy = Some(b.proxy.clone());
                        self.base = Some(Arc::new(b));
                        self.shown = None; // recolor
                        self.error = None;
                    }
                    Err(e) => self.error = Some(e),
                }
                self.job = None;
            }
        }
        let base = self.base.clone()?;
        let adjust = adjust_of(it);
        if self.shown.as_ref() != Some(&adjust) || self.tex.is_none() {
            let mut img = base.img.clone();
            let (w, h) = (img.width() as usize, img.height() as usize);
            color::apply_with(&mut img, w, h, 3, &adjust, Some(&base.guides));
            let ci = ColorImage::from_rgb([w, h], img.as_raw());
            let opts = TextureOptions { magnification: egui::TextureFilter::Linear, minification: egui::TextureFilter::Linear, mipmap_mode: Some(egui::TextureFilter::Linear), ..Default::default() };
            match &mut self.tex {
                Some(t) if t.size() == [w, h] => t.set(ci, opts),
                _ => self.tex = Some(ctx.load_texture("develop", ci, opts)),
            }
            self.colored = Some(img);
            self.shown = Some(adjust);
        }
        self.tex.clone()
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

    // ---- undo: snapshots of the whole edits object, taken before a change
    pub fn snapshot(&mut self, it: &Item) {
        self.undo.push(it.edits.clone());
        if self.undo.len() > 200 {
            self.undo.remove(0);
        }
        self.redo.clear();
    }
    pub fn undo(&mut self, it: &mut Item) -> bool {
        match self.undo.pop() {
            Some(prev) => {
                self.redo.push(std::mem::replace(&mut it.edits, prev));
                true
            }
            None => false,
        }
    }
    pub fn redo(&mut self, it: &mut Item) -> bool {
        match self.redo.pop() {
            Some(next) => {
                self.undo.push(std::mem::replace(&mut it.edits, next));
                true
            }
            None => false,
        }
    }
}

fn make_base(path: &str, w: f64, h: f64, edits: Option<&Edits>) -> Result<Base, String> {
    let file = cache::ensure(Kind::Proxy, std::path::Path::new(path))?;
    let proxy = Arc::new(image::open(&file).map_err(|e| e.to_string())?.to_rgb8());
    let img = render_base(&proxy, w, h, edits, Some(DISPLAY_LONG));
    let cw = edits.map(|e| if e.cw > 0.0 { e.cw } else { w }).unwrap_or(w);
    let scale = img.width() as f64 / cw;
    let guides = color::compute_guides(&img, img.width() as usize, img.height() as usize, 3, scale, w.hypot(h));
    Ok(Base { img, guides, proxy })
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
    use crate::widgets::{paint_icon, range_track};
    use eframe::egui::{pos2, vec2, Align2, Color32, FontId, Rect, Sense, Stroke};
    let p = crate::theme::pal(ui.ctx());
    let mut a = adjust_of(it);
    let before = a.clone();
    let mut begin = false;
    for (gi, (title, fields)) in GROUPS.iter().enumerate() {
        if gi > 0 {
            ui.add_space(8.0);
            let (r, _) = ui.allocate_exact_size(vec2(ui.available_width(), 1.0), Sense::hover());
            ui.painter().rect_filled(r, 0.0, p.stroke_soft);
            ui.add_space(8.0);
        }
        // header
        let (hr, hresp) = ui.allocate_exact_size(vec2(ui.available_width(), 30.0), Sense::click());
        let count = fields.iter().filter(|(k, _)| *field(&mut a, k) != 0.0).count();
        let chev = if collapsed[gi] { "›" } else { "⌄" };
        ui.painter().text(hr.left_center() + vec2(4.0, if collapsed[gi] { 0.0 } else { -2.0 }), Align2::LEFT_CENTER, chev, FontId::proportional(13.0), p.muted);
        let tg = ui.painter().layout_no_wrap(title.to_string(), FontId::proportional(14.0), p.text);
        let tx = hr.left() + 21.0;
        let tw = tg.size().x;
        ui.painter().galley(pos2(tx, hr.center().y - tg.size().y / 2.0), tg.clone(), p.text);
        ui.painter().galley(pos2(tx + 0.4, hr.center().y - tg.size().y / 2.0), tg, p.text);
        if count > 0 {
            let c = pos2(tx + tw + 14.0, hr.center().y);
            ui.painter().circle_filled(c, 9.0, p.accent_soft);
            ui.painter().text(c, Align2::CENTER_CENTER, count.to_string(), FontId::proportional(11.0), p.accent_text);
        }
        // right-side icons: reset group, (Color) white balance picker
        let mut x = hr.right();
        let mut icon_hit = false;
        if gi == 0 {
            let r = Rect::from_center_size(pos2(x - 12.0, hr.center().y), vec2(24.0, 24.0));
            let resp = ui.interact(r, ui.id().with(("wb", gi)), Sense::click()).on_hover_text("White balance selector (W)");
            paint_icon(ui, "tool_wb", Rect::from_center_size(r.center(), vec2(14.0, 14.0)), if resp.hovered() { p.text } else { p.faint });
            icon_hit |= resp.hovered();
            if resp.clicked() {
                ui.ctx().data_mut(|d| d.insert_temp(egui::Id::new("wb-pick"), true));
            }
            x -= 30.0;
        }
        let r = Rect::from_center_size(pos2(x - 12.0, hr.center().y), vec2(24.0, 24.0));
        let resp = ui.interact(r, ui.id().with(("greset", gi)), if count > 0 { Sense::click() } else { Sense::hover() });
        if count > 0 {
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
        ui.add_space(6.0);
        for (key, label) in fields.iter() {
            let v = field(&mut a, key);
            let (lr, _) = ui.allocate_exact_size(vec2(ui.available_width(), 20.0), Sense::hover());
            ui.painter().text(lr.left_center(), Align2::LEFT_CENTER, *label, FontId::proportional(13.0), p.muted);
            let txt = if *v == 0.0 { "0".to_string() } else if *v > 0.0 { format!("+{}", *v as i64) } else { format!("−{}", (-*v) as i64) };
            ui.painter().text(lr.right_center(), Align2::RIGHT_CENTER, txt, FontId::proportional(13.0), if *v == 0.0 { p.faint } else { p.accent_text });
            let grad = match *key {
                "temp" => Some([Color32::from_rgb(0x4f, 0x8f, 0xd9), Color32::from_rgb(0xe8, 0xb2, 0x3d)]),
                "tint" => Some([Color32::from_rgb(0x43, 0xb1, 0x6a), Color32::from_rgb(0xd6, 0x51, 0x9b)]),
                _ => None,
            };
            let r = range_track(ui, v, -100.0, 100.0, 0.0, grad);
            if r.drag_started() || (r.changed() && !r.dragged()) {
                begin = true;
            }
            if r.double_clicked() {
                begin = true;
                *v = 0.0;
            }
            ui.add_space(14.0);
        }
        let _ = Stroke::NONE;
    }
    if before.pv.unwrap_or(1) < 2 {
        ui.add_space(4.0);
        ui.label(egui::RichText::new("Process version 1 — this photo keeps its original rendering").size(10.5).color(p.faint));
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
