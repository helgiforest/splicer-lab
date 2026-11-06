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
}

/// the edits that shape the base: everything but `adjust`
fn base_key(it: &Item) -> String {
    let mut v = it.edits.clone().unwrap_or(Value::Null);
    if let Value::Object(m) = &mut v {
        m.remove("adjust");
    }
    format!("{:x}", md5::compute(v.to_string()))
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
        }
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
    let proxy = image::open(&file).map_err(|e| e.to_string())?.to_rgb8();
    let img = render_base(&proxy, w, h, edits, Some(DISPLAY_LONG));
    let cw = edits.map(|e| if e.cw > 0.0 { e.cw } else { w }).unwrap_or(w);
    let scale = img.width() as f64 / cw;
    let guides = color::compute_guides(&img, img.width() as usize, img.height() as usize, 3, scale, w.hypot(h));
    Ok(Base { img, guides })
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

/// the develop sliders; returns true when the edits changed
pub fn panel(ui: &mut egui::Ui, it: &mut Item, dev: &mut Develop) -> bool {
    use crate::theme;
    let mut a = adjust_of(it);
    let before = a.clone();
    let mut begin = false;
    for (title, fields) in GROUPS {
        ui.add_space(10.0);
        ui.label(egui::RichText::new(title.to_uppercase()).size(11.0).color(theme::FAINT));
        ui.add_space(4.0);
        for (key, label) in fields.iter() {
            let v = field(&mut a, key);
            ui.horizontal(|ui| {
                ui.label(egui::RichText::new(*label).color(theme::MUTED));
                ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                    let txt = if *v == 0.0 { "0".to_string() } else { format!("{:+}", *v as i64) };
                    ui.label(egui::RichText::new(txt).monospace().size(11.5).color(if *v == 0.0 { theme::FAINT } else { theme::TEXT }));
                });
            });
            ui.spacing_mut().slider_width = ui.available_width();
            let r = ui.add(egui::Slider::new(v, -100.0..=100.0).step_by(1.0).show_value(false));
            if r.drag_started() || (r.changed() && !r.dragged()) {
                begin = true;
            }
            // double-click resets, like the Electron sliders
            if r.double_clicked() {
                begin = true;
                *v = 0.0;
            }
        }
    }
    ui.add_space(14.0);
    let mut reset = false;
    ui.horizontal(|ui| {
        if ui.add_enabled(!before.is_default(), egui::Button::new("Reset color")).clicked() {
            reset = true;
        }
        if before.pv.unwrap_or(1) < 2 {
            ui.label(egui::RichText::new("process v1").size(11.0).color(theme::FAINT))
                .on_hover_text("This photo was edited with the first process version and keeps rendering with it");
        }
    });
    if reset {
        begin = true;
        a = Adjust { pv: before.pv, ..Default::default() };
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
