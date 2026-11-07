//! Crop & straighten — the Electron crop tool's model and behavior (App.jsx
//! Editor: coverageOK, clampCenter, minK, maximizedRect, rotate90, the
//! handle drags with their bisection back into the image), expressed in
//! ORIGINAL-image coordinates instead of stage pixels: the crop is a
//! screen-aligned rectangle `cw×ch` centered `q` from the image center, the
//! image under it turned by `theta` — the same numbers the edits store.

use crate::editor::Mode;
use crate::theme::Pal;
use crate::widgets::{self, glass, paint_icon, pal};
use crate::App;
use eframe::egui::{self, pos2, vec2, Align2, Color32, FontId, Pos2, Rect, Sense, Stroke, TextureHandle, Vec2};
use image::RgbImage;
use serde_json::Value;
use splicer_core::library::Item;
use std::sync::{Arc, Mutex};

const PAD: f32 = 36.0;
const MIN_CROP: f32 = 64.0; // screen px, like the Electron MIN_CROP

pub const ASPECTS: [(&str, &str, f64); 7] = [("free", "Free", 0.0), ("orig", "Original", 0.0), ("1:1", "1:1", 1.0), ("3:2", "3:2", 1.5), ("4:3", "4:3", 4.0 / 3.0), ("16:9", "16:9", 16.0 / 9.0), ("4:5", "4:5", 0.8)];

#[derive(Clone, Copy, PartialEq, Debug)]
pub struct Geo {
    pub theta: f64,
    pub qx: f64,
    pub qy: f64,
    pub cw: f64,
    pub ch: f64,
}

#[derive(Clone, Copy, PartialEq)]
enum Drag {
    Image,
    Handle(i8, i8), // (-1|0|1, -1|0|1): which side(s) move
}

pub struct CropState {
    pub g: Geo,
    start: Geo,
    iw: f64,
    ih: f64,
    pub aspect: &'static str,
    pub flipped: bool,
    undo: Vec<(Geo, &'static str, bool)>,
    redo: Vec<(Geo, &'static str, bool)>,
    /// the view: crop-frame px → screen scale, fixed while dragging
    k: Option<f32>,
    /// the frame center's offset from the stage center (wheel zoom about
    /// the cursor, zoom-to-whole-photo); zero whenever the view refits
    off: egui::Vec2,
    drag: Option<(Drag, Geo, f32)>,
    straighten_base: Option<Geo>,
    /// the view scale when a straighten drag began
    straighten_k: Option<f32>,
    tex: Option<TextureHandle>,
    job: Option<Arc<Mutex<Option<Result<RgbImage, String>>>>>,
    auto_busy: Option<Arc<Mutex<Option<Option<f64>>>>>,
}

impl CropState {
    pub fn begin(it: &Item) -> CropState {
        let e = splicer_core::render::Edits::from_json(it.edits.as_ref());
        let g = match &e {
            Some(e) if e.cw > 0.0 && e.ch > 0.0 => Geo { theta: e.theta, qx: e.qcx, qy: e.qcy, cw: e.cw, ch: e.ch },
            _ => Geo { theta: 0.0, qx: 0.0, qy: 0.0, cw: it.w, ch: it.h },
        };
        CropState { g, start: g, iw: it.w, ih: it.h, aspect: "free", flipped: false, undo: vec![], redo: vec![], k: None, off: egui::Vec2::ZERO, drag: None, straighten_base: None, straighten_k: None, tex: None, job: None, auto_busy: None }
    }

    fn snapshot(&mut self) {
        self.undo.push((self.g, self.aspect, self.flipped));
        if self.undo.len() > 50 {
            self.undo.remove(0);
        }
        self.redo.clear();
    }

    /// corners of a crop (offsets from its center, crop frame) in image coords
    fn corners(&self, g: &Geo) -> [(f64, f64); 4] {
        let (s, c) = g.theta.to_radians().sin_cos();
        [(-1.0, -1.0), (1.0, -1.0), (-1.0, 1.0), (1.0, 1.0)].map(|(sx, sy)| {
            let (u, v) = (sx * g.cw / 2.0, sy * g.ch / 2.0);
            // R(−θ)·(u, v)
            (c * u + s * v, -s * u + c * v)
        })
    }

    /// `coverageOK`: every crop corner inside the image
    fn covered(&self, g: &Geo, margin: f64) -> bool {
        let (hw, hh) = (self.iw / 2.0 + margin, self.ih / 2.0 + margin);
        self.corners(g).iter().all(|(x, y)| (g.qx + x).abs() <= hw && (g.qy + y).abs() <= hh)
    }

    /// `clampCenter`: move the crop's center so it lies inside the image
    fn clamp_center(&self, g: &mut Geo) {
        let cs = self.corners(g);
        let (mut lx, mut hx, mut ly, mut hy) = (f64::MIN, f64::MAX, f64::MIN, f64::MAX);
        for (x, y) in cs {
            lx = lx.max(-self.iw / 2.0 - x);
            hx = hx.min(self.iw / 2.0 - x);
            ly = ly.max(-self.ih / 2.0 - y);
            hy = hy.min(self.ih / 2.0 - y);
        }
        g.qx = if lx > hx { (lx + hx) / 2.0 } else { g.qx.clamp(lx, hx) };
        g.qy = if ly > hy { (ly + hy) / 2.0 } else { g.qy.clamp(ly, hy) };
    }

    /// `minK`: the largest scale ≤ 1 of the crop that the image can contain
    /// at angle θ (by size alone)
    fn fit_scale(&self, cw: f64, ch: f64, theta: f64) -> f64 {
        let (s, c) = theta.to_radians().sin_cos();
        let (co, si) = (c.abs(), s.abs());
        let need = ((cw * co + ch * si) / self.iw).max((cw * si + ch * co) / self.ih);
        if need > 1.0 { 1.0 / (need * 1.0005) } else { 1.0 }
    }

    fn orig_aspect(&self) -> f64 {
        if ((self.g.theta / 90.0).round() as i64).rem_euclid(2) == 1 { self.ih / self.iw } else { self.iw / self.ih }
    }

    pub fn aspect_value(&self) -> Option<f64> {
        let (_, _, v) = ASPECTS.iter().find(|a| a.0 == self.aspect)?;
        let mut v = if self.aspect == "orig" { self.orig_aspect() } else if *v > 0.0 { *v } else { return None };
        if self.flipped && self.aspect != "1:1" {
            v = 1.0 / v;
        }
        Some(v)
    }

    /// `maximizedRect`: the largest crop of aspect `a` the image covers,
    /// centered on the image
    fn maximized(&self, a: f64) -> Geo {
        let of = |sz: f64| {
            let (w, h) = if a >= 1.0 { (sz, sz / a) } else { (sz * a, sz) };
            Geo { theta: self.g.theta, qx: 0.0, qy: 0.0, cw: w, ch: h }
        };
        let (mut lo, mut hi) = (8.0, self.iw + self.ih);
        for _ in 0..40 {
            let mid = (lo + hi) / 2.0;
            if self.covered(&of(mid), 1.0) { lo = mid } else { hi = mid }
        }
        of(lo)
    }

    pub fn pick_aspect(&mut self, key: &'static str) {
        self.snapshot();
        self.aspect = key;
        if matches!(key, "free" | "orig" | "1:1") {
            self.flipped = false;
        }
        if let Some(a) = self.aspect_value() {
            self.g = self.maximized(a);
        }
        self.k = None;
    }

    pub fn toggle_flip(&mut self) {
        if matches!(self.aspect, "free" | "orig" | "1:1") {
            return;
        }
        self.snapshot();
        self.flipped = !self.flipped;
        let a = self.aspect_value().unwrap_or(self.g.ch / self.g.cw);
        self.g = self.maximized(a);
        self.k = None;
    }

    /// a quarter turn of the frame (portrait ↔ landscape), the fine angle kept
    pub fn rotate90(&mut self, dir: f64) {
        self.snapshot();
        let mut deg = self.g.theta + dir * 90.0;
        if deg > 180.0 {
            deg -= 360.0;
        }
        if deg < -180.0 {
            deg += 360.0;
        }
        let mut g = Geo { theta: deg, cw: self.g.ch, ch: self.g.cw, ..self.g };
        let s = self.fit_scale(g.cw, g.ch, deg);
        g.cw *= s;
        g.ch *= s;
        self.clamp_center(&mut g);
        self.g = g;
        self.k = None;
    }

    /// the straighten slider: rotate about the crop's center, shrinking the
    /// crop only as far as the turned image requires (from where the drag
    /// started, so going back restores it)
    pub fn set_angle(&mut self, deg: f64) {
        if self.straighten_base.is_none() {
            self.straighten_k = self.k;
        }
        let base = *self.straighten_base.get_or_insert(self.g);
        let mut g = Geo { theta: deg, ..base };
        let s = self.fit_scale(g.cw, g.ch, deg);
        g.cw *= s;
        g.ch *= s;
        self.clamp_center(&mut g);
        self.g = g;
        // App.jsx applyRotation: the frame keeps its size on screen and the
        // photo scales up behind it (k = max(zoomBase, minK·1.0005))
        if let Some(k0) = self.straighten_k {
            self.k = Some(k0 / s as f32);
        }
    }

    fn fine_angle(&self) -> f64 {
        let t = self.g.theta;
        t - (t / 90.0).round() * 90.0
    }

    pub fn undo(&mut self) {
        if let Some(s) = self.undo.pop() {
            self.redo.push((self.g, self.aspect, self.flipped));
            (self.g, self.aspect, self.flipped) = s;
            self.k = None;
        }
    }
    pub fn redo(&mut self) {
        if let Some(s) = self.redo.pop() {
            self.undo.push((self.g, self.aspect, self.flipped));
            (self.g, self.aspect, self.flipped) = s;
            self.k = None;
        }
    }

    /// the whole photo (retouch + color, no crop) to draw under the frame
    fn texture(&mut self, ctx: &egui::Context, it: &Item) -> Option<TextureHandle> {
        if self.tex.is_none() && self.job.is_none() {
            let slot = Arc::new(Mutex::new(None));
            self.job = Some(slot.clone());
            let (path, w, h, ctx2) = (it.path.clone(), it.w, it.h, ctx.clone());
            let mut e = splicer_core::render::Edits::from_json(it.edits.as_ref()).unwrap_or_default();
            e.theta = 0.0;
            e.qcx = 0.0;
            e.qcy = 0.0;
            e.cw = w;
            e.ch = h;
            std::thread::spawn(move || {
                let r = (|| -> Result<RgbImage, String> {
                    let f = splicer_core::cache::ensure(splicer_core::cache::Kind::Proxy, std::path::Path::new(&path))?;
                    let px = image::open(&f).map_err(|e| e.to_string())?.to_rgb8();
                    Ok(splicer_core::render::render(&px, w, h, Some(&e), Some(2400)))
                })();
                *slot.lock().unwrap() = Some(r);
                ctx2.request_repaint();
            });
        }
        let done = self.job.as_ref().and_then(|s| s.lock().unwrap().take());
        if let Some(r) = done {
            self.job = None;
            if let Ok(img) = r {
                let ci = egui::ColorImage::from_rgb([img.width() as usize, img.height() as usize], img.as_raw());
                let opts = egui::TextureOptions { magnification: egui::TextureFilter::Linear, minification: egui::TextureFilter::Linear, mipmap_mode: Some(egui::TextureFilter::Linear), ..Default::default() };
                self.tex = Some(ctx.load_texture("crop-full", ci, opts));
            }
        }
        self.tex.clone()
    }

    /// the stored edits for this geometry (null crop → identity)
    pub fn write(&self, it: &mut Item) {
        let g = self.g;
        let m = it.edits_mut();
        let num = |v: f64| serde_json::Number::from_f64(v).map(Value::Number).unwrap_or(Value::from(0));
        m.insert("theta".into(), num(g.theta));
        m.insert("qcx".into(), num(g.qx));
        m.insert("qcy".into(), num(g.qy));
        // capped by the image as turned: a quarter turn swaps its sides
        // (capping by the unturned iw/ih squared a portrait-turned frame)
        let odd = ((g.theta / 90.0).round() as i64).rem_euclid(2) == 1;
        let (bw, bh) = if odd { (self.ih, self.iw) } else { (self.iw, self.ih) };
        m.insert("cw".into(), num(g.cw.min(bw)));
        m.insert("ch".into(), num(g.ch.min(bh)));
        // a full, unrotated frame with nothing else is "no edits", like the
        // Electron currentEdits()
        let full = g.theta.abs() < 0.05 && g.qx.abs() < 1.0 && g.qy.abs() < 1.0 && g.cw > self.iw - 2.0 && g.ch > self.ih - 2.0;
        let only_geo = m.keys().all(|k| matches!(k.as_str(), "theta" | "qcx" | "qcy" | "cw" | "ch"));
        if full && only_geo {
            it.edits = None;
        }
    }
}

/// leave crop mode keeping the frame (Done / Enter / the rail's crop button)
pub fn commit(app: &mut App) -> bool {
    let Some(ed) = app.editor.as_mut() else { return false };
    let Some(c) = ed.crop.take() else {
        ed.mode = Mode::Develop;
        return false;
    };
    ed.mode = Mode::Develop;
    if c.g == c.start {
        return false;
    }
    let it = &mut app.lib.items[ed.idx];
    ed.dev.snapshot(it);
    c.write(it);
    true
}

/// leave crop mode discarding the frame (Esc)
pub fn cancel(app: &mut App) {
    if let Some(ed) = app.editor.as_mut() {
        ed.crop = None;
        ed.mode = Mode::Develop;
    }
}

/// the stage in crop mode: the whole photo turned under a screen-aligned
/// frame, dimmed outside it, with the rule-of-thirds grid and handles
pub fn stage(app: &mut App, ui: &mut egui::Ui, area: Rect) -> bool {
    let ctx = ui.ctx().clone();
    let idx = app.editor.as_ref().unwrap().idx;
    let it = app.lib.items[idx].clone();
    let c = app.editor.as_mut().unwrap().crop.as_mut().unwrap();
    let tex = c.texture(&ctx, &it);
    let p = pal(ui);
    let avail = (area.width() - 2.0 * PAD, area.height() - 2.0 * PAD);
    let k_fit = (avail.0 / c.g.cw as f32).min(avail.1 / c.g.ch as f32);
    if c.k.is_none() {
        c.off = egui::Vec2::ZERO;
    }
    let mut k = *c.k.get_or_insert(k_fit);
    // wheel / pinch about the cursor (App.jsx onWheel): between min(k, fit)
    // and max(k, 20·fit); reaching the fit floor snaps to the centered fit
    let factor = crate::zoom::wheel_factor(ui);
    let hovering = ui.rect_contains_pointer(area);
    if hovering && (factor - 1.0).abs() > 1e-5 && c.drag.is_none() {
        let k2 = crate::zoom::clamp_k(k, factor, k_fit);
        let f = k2 / k;
        if (f - 1.0).abs() > 1e-6 {
            if k > k_fit && k2 <= k_fit + 1e-6 {
                c.k = Some(k_fit);
                c.off = egui::Vec2::ZERO;
            } else {
                if let Some(m) = ui.input(|i| i.pointer.hover_pos()) {
                    let fc = area.center() + c.off;
                    c.off = (m + (fc - m) * f) - area.center();
                }
                c.k = Some(k2);
            }
            k = c.k.unwrap();
        }
    }
    let center = area.center() + c.off;
    // image coords → screen: crop frame (u,v) = R(θ)(p − q), screen = center + k·(u,v)
    let (s, co) = c.g.theta.to_radians().sin_cos();
    let to_screen = |px: f64, py: f64, g: &Geo| -> Pos2 {
        let (dx, dy) = (px - g.qx, py - g.qy);
        let (u, v) = (co * dx - s * dy, s * dx + co * dy);
        center + vec2(u as f32, v as f32) * k
    };
    let painter = ui.painter_at(area);
    if let Some(t) = &tex {
        let (hw, hh) = (c.iw / 2.0, c.ih / 2.0);
        let pts = [(-hw, -hh), (hw, -hh), (hw, hh), (-hw, hh)].map(|(x, y)| to_screen(x, y, &c.g));
        let uvs = [pos2(0.0, 0.0), pos2(1.0, 0.0), pos2(1.0, 1.0), pos2(0.0, 1.0)];
        let mut mesh = egui::Mesh::with_texture(t.id());
        for i in 0..4 {
            mesh.vertices.push(egui::epaint::Vertex { pos: pts[i], uv: uvs[i], color: Color32::WHITE });
        }
        mesh.add_triangle(0, 1, 2);
        mesh.add_triangle(0, 2, 3);
        painter.add(mesh);
    } else {
        painter.text(center, Align2::CENTER_CENTER, "Loading…", FontId::proportional(13.0), p.muted);
    }
    let fr = Rect::from_center_size(center, vec2(c.g.cw as f32 * k, c.g.ch as f32 * k));
    // dim outside the frame
    let dim = if p.dark { Color32::from_rgba_unmultiplied(8, 9, 11, 184) } else { Color32::from_rgba_unmultiplied(238, 239, 242, 204) }; // --dim
    for r in [Rect::from_min_max(area.min, pos2(area.right(), fr.top())), Rect::from_min_max(pos2(area.left(), fr.bottom()), area.max), Rect::from_min_max(pos2(area.left(), fr.top()), pos2(fr.left(), fr.bottom())), Rect::from_min_max(pos2(fr.right(), fr.top()), pos2(area.right(), fr.bottom()))] {
        painter.rect_filled(r, 0.0, dim);
    }
    // .cropframe: a 1px rgba(255,255,255,.9) border (border-box: inside)
    painter.rect_stroke(fr, 0.0, Stroke::new(1.0, Color32::from_white_alpha(230)), egui::StrokeKind::Inside);
    // .thirds: 1px rgba(255,255,255,.35)
    for i in 1..3 {
        let x = (fr.left() + fr.width() * i as f32 / 3.0).round();
        let y = (fr.top() + fr.height() * i as f32 / 3.0).round();
        painter.rect_filled(Rect::from_min_size(pos2(x, fr.top()), vec2(1.0, fr.height())), 0.0, Color32::from_white_alpha(89));
        painter.rect_filled(Rect::from_min_size(pos2(fr.left(), y), vec2(fr.width(), 1.0)), 0.0, Color32::from_white_alpha(89));
    }
    // .handle.corner: two white 16×3 bars (radius 2) from each corner inward
    let white = Color32::WHITE;
    for (sx, sy) in [(-1.0f32, -1.0f32), (1.0, -1.0), (-1.0, 1.0), (1.0, 1.0)] {
        let pt = fr.center() + vec2(sx * fr.width() / 2.0, sy * fr.height() / 2.0);
        let hb = Rect::from_two_pos(pt, pt + vec2(-sx * 16.0, -sy * 3.0));
        let vb = Rect::from_two_pos(pt, pt + vec2(-sx * 3.0, -sy * 16.0));
        painter.rect_filled(hb, 2.0, white);
        painter.rect_filled(vb, 2.0, white);
    }
    // .handle.edge::after: 26×3 bars straddling each side (2px out, 1px in)
    let (cx, cy) = (fr.center().x, fr.center().y);
    painter.rect_filled(Rect::from_min_size(pos2(cx - 13.0, fr.top() - 2.0), vec2(26.0, 3.0)), 2.0, white);
    painter.rect_filled(Rect::from_min_size(pos2(cx - 13.0, fr.bottom() - 1.0), vec2(26.0, 3.0)), 2.0, white);
    painter.rect_filled(Rect::from_min_size(pos2(fr.left() - 2.0, cy - 13.0), vec2(3.0, 26.0)), 2.0, white);
    painter.rect_filled(Rect::from_min_size(pos2(fr.right() - 1.0, cy - 13.0), vec2(3.0, 26.0)), 2.0, white);

    // ---- interaction
    let resp = ui.interact(area, egui::Id::new("crop-stage"), Sense::click_and_drag());
    let hover = resp.hover_pos();
    let grab = 6.0;
    // App.jsx handles: corners 22×22 from 5px outside each corner, sides a
    // 12px band 24px in from the corners; anything else moves the photo
    let which = |pos: Pos2| -> Drag {
        let (l, t, r, b) = (fr.left(), fr.top(), fr.right(), fr.bottom());
        let in_r = |x0: f32, x1: f32, y0: f32, y1: f32| pos.x >= x0 && pos.x <= x1 && pos.y >= y0 && pos.y <= y1;
        if in_r(l - 5.0, l + 17.0, t - 5.0, t + 17.0) {
            Drag::Handle(-1, -1)
        } else if in_r(r - 17.0, r + 5.0, t - 5.0, t + 17.0) {
            Drag::Handle(1, -1)
        } else if in_r(l - 5.0, l + 17.0, b - 17.0, b + 5.0) {
            Drag::Handle(-1, 1)
        } else if in_r(r - 17.0, r + 5.0, b - 17.0, b + 5.0) {
            Drag::Handle(1, 1)
        } else if in_r(l + 24.0, r - 24.0, t - 6.0, t + 6.0) {
            Drag::Handle(0, -1)
        } else if in_r(l + 24.0, r - 24.0, b - 6.0, b + 6.0) {
            Drag::Handle(0, 1)
        } else if in_r(l - 6.0, l + 6.0, t + 24.0, b - 24.0) {
            Drag::Handle(-1, 0)
        } else if in_r(r - 6.0, r + 6.0, t + 24.0, b - 24.0) {
            Drag::Handle(1, 0)
        } else {
            Drag::Image
        }
    };
    if let Some(h) = hover {
        let cur = match c.drag.map(|d| d.0).unwrap_or_else(|| which(h)) {
            Drag::Image => egui::CursorIcon::Grab,
            Drag::Handle(x, y) if x != 0 && y != 0 => if x == y { egui::CursorIcon::ResizeNwSe } else { egui::CursorIcon::ResizeNeSw },
            Drag::Handle(0, _) => egui::CursorIcon::ResizeVertical,
            _ => egui::CursorIcon::ResizeHorizontal,
        };
        ui.ctx().set_cursor_icon(cur);
    }
    if resp.drag_started() {
        if let Some(pos) = resp.interact_pointer_pos() {
            c.snapshot();
            // Space: the hand tool — any drag moves the photo (dragOrPan)
            let space = ui.input(|i| i.key_down(egui::Key::Space));
            c.drag = Some((if space { Drag::Image } else { which(pos) }, c.g, k));
        }
    }
    if resp.dragged() {
        if let (Some((d, g0, k0)), Some(start), Some(now)) = (c.drag, resp.interact_pointer_pos().map(|p| p - resp.drag_delta()), resp.interact_pointer_pos()) {
            let _ = start;
            let total = now - ui.input(|i| i.pointer.press_origin()).unwrap_or(now);
            drag_to(c, d, g0, k0, total);
        }
    }
    if resp.drag_stopped() {
        let was_handle = matches!(c.drag, Some((Drag::Handle(..), ..)));
        c.drag = None;
        c.straighten_base = None;
        if was_handle {
            c.k = None; // refit the frame to the stage
            c.off = egui::Vec2::ZERO;
        }
    }
    // double-click on the frame: fit the frame; outside it: the whole
    // photo, the frame left as it is (App.jsx zoomToWholePhoto)
    if resp.double_clicked() {
        let on_frame = resp.interact_pointer_pos().is_some_and(|q| fr.expand(grab).contains(q));
        if on_frame {
            c.k = None;
            c.off = egui::Vec2::ZERO;
        } else {
            let kw = (avail.0 / c.iw as f32).min(avail.1 / c.ih as f32);
            // the image center at the stage center: the frame sits R(θ)q·k off
            let (sn, cs) = c.g.theta.to_radians().sin_cos();
            let (u, v) = (cs * c.g.qx - sn * c.g.qy, sn * c.g.qx + cs * c.g.qy);
            c.k = Some(kw);
            c.off = vec2(u as f32, v as f32) * kw;
        }
    }
    false
}

fn drag_to(c: &mut CropState, d: Drag, g0: Geo, k: f32, total: Vec2) {
    let (dx, dy) = (total.x as f64 / k as f64, total.y as f64 / k as f64); // crop-frame px
    match d {
        Drag::Image => {
            // dragging the photo: it moves under the frame
            let (s, co) = g0.theta.to_radians().sin_cos();
            // screen delta in crop frame → image delta: R(−θ)
            let (ix, iy) = (co * dx + s * dy, -s * dx + co * dy);
            let mut g = Geo { qx: g0.qx - ix, qy: g0.qy - iy, ..g0 };
            c.clamp_center(&mut g);
            c.g = g;
        }
        Drag::Handle(hx, hy) => {
            let a = c.aspect_value();
            let min = MIN_CROP as f64 / k as f64;
            // the frame in crop coords: left/top/right/bottom around q (=0)
            let (l0, t0, r0, b0) = (-g0.cw / 2.0, -g0.ch / 2.0, g0.cw / 2.0, g0.ch / 2.0);
            let (mut l, mut t, mut r, mut b) = (l0, t0, r0, b0);
            if hx != 0 && hy != 0 {
                let mut w1 = if hx > 0 { g0.cw + dx } else { g0.cw - dx };
                let mut h1 = if hy > 0 { g0.ch + dy } else { g0.ch - dy };
                if let Some(a) = a {
                    if w1 / a >= h1 { h1 = w1 / a } else { w1 = h1 * a }
                    w1 = w1.max(min);
                    h1 = w1 / a;
                    if h1 < min {
                        h1 = min;
                        w1 = h1 * a;
                    }
                } else {
                    w1 = w1.max(min);
                    h1 = h1.max(min);
                }
                if hx > 0 { r = l0 + w1 } else { l = r0 - w1 }
                if hy > 0 { b = t0 + h1 } else { t = b0 - h1 }
            } else if hx != 0 {
                let mut w1 = (if hx > 0 { g0.cw + dx } else { g0.cw - dx }).max(min);
                let mut h1 = a.map_or(g0.ch, |a| w1 / a);
                if let Some(a) = a {
                    if h1 < min {
                        h1 = min;
                        w1 = h1 * a;
                    }
                }
                if hx > 0 { r = l0 + w1 } else { l = r0 - w1 }
                t = -h1 / 2.0;
                b = h1 / 2.0;
            } else {
                let mut h1 = (if hy > 0 { g0.ch + dy } else { g0.ch - dy }).max(min);
                let mut w1 = a.map_or(g0.cw, |a| h1 * a);
                if let Some(a) = a {
                    if w1 < min {
                        w1 = min;
                        h1 = w1 / a;
                    }
                }
                if hy > 0 { b = t0 + h1 } else { t = b0 - h1 }
                l = -w1 / 2.0;
                r = w1 / 2.0;
            }
            let geo_of = |l: f64, t: f64, r: f64, b: f64| {
                // new center in crop frame → image coords
                let (cx, cy) = ((l + r) / 2.0, (t + b) / 2.0);
                let (s, co) = g0.theta.to_radians().sin_cos();
                Geo { theta: g0.theta, qx: g0.qx + co * cx + s * cy, qy: g0.qy - s * cx + co * cy, cw: r - l, ch: b - t }
            };
            let cand = geo_of(l, t, r, b);
            c.g = if c.covered(&cand, 0.5) {
                cand
            } else {
                // bisect back toward where the drag started
                let (mut lo, mut hi) = (0.0, 1.0);
                for _ in 0..12 {
                    let m = (lo + hi) / 2.0;
                    let g = geo_of(l0 + (l - l0) * m, t0 + (t - t0) * m, r0 + (r - r0) * m, b0 + (b - b0) * m);
                    if c.covered(&g, 0.5) { lo = m } else { hi = m }
                }
                geo_of(l0 + (l - l0) * lo, t0 + (t - t0) * lo, r0 + (r - r0) * lo, b0 + (b - b0) * lo)
            };
        }
    }
}

/// the crop HUD: chip, aspect presets, orientation, quarter turns,
/// Straighten slider, Auto, Done
pub fn hud(app: &mut App, ui: &mut egui::Ui, dock: Rect, p: Pal) -> bool {
    let idx = app.editor.as_ref().unwrap().idx;
    let it = app.lib.items[idx].clone();
    let c = app.editor.as_mut().unwrap().crop.as_mut().unwrap();
    // .hud sizes to its content: chip, aspects, flip/turns, Straighten
    // (.hfield.wide 210), Auto, Done
    let seg_w0: f32 = ASPECTS.iter().map(|a| if a.0 == "orig" { 66.0 } else if a.0 == "free" { 44.0 } else { 40.0 }).sum::<f32>() + 6.0;
    let w = (12.0 + 96.0 + 11.0 + seg_w0 + 4.0 + 3.0 * 34.0 + 11.0 + 210.0 + 72.0 + 11.0 + 92.0).min(dock.width() - 24.0);
    let rect = Rect::from_center_size(dock.center(), vec2(w, 52.0));
    glass(ui, rect, 16.0);
    let mut done = false;
    let mut child = ui.new_child(egui::UiBuilder::new().max_rect(rect.shrink(6.0)).layout(egui::Layout::left_to_right(egui::Align::Center)));
    let ui = &mut child;
    ui.spacing_mut().item_spacing.x = 2.0;
    // chip
    let (chip, _) = ui.allocate_exact_size(vec2(96.0, 40.0), Sense::hover());
    let ico = Rect::from_min_size(chip.min + vec2(8.0, 6.0), vec2(28.0, 28.0));
    ui.painter().rect_filled(ico, 8.0, p.accent_soft);
    paint_icon(ui, "tool_crop", Rect::from_center_size(ico.center(), vec2(16.0, 16.0)), p.accent_text);
    ui.painter().text(pos2(ico.right() + 9.0, chip.center().y), Align2::LEFT_CENTER, "Crop", crate::theme::font(13.0, crate::theme::W_650), p.text);
    sep(ui, p);
    // aspect segmented control
    let seg_w: f32 = ASPECTS.iter().map(|a| if a.0 == "orig" { 66.0 } else if a.0 == "free" { 44.0 } else { 40.0 }).sum::<f32>() + 6.0;
    let (seg, _) = ui.allocate_exact_size(vec2(seg_w, 38.0), Sense::hover());
    ui.painter().rect_filled(seg, 10.0, if p.dark { Color32::from_black_alpha(71) } else { Color32::from_rgba_unmultiplied(18, 20, 26, 15) });
    let mut x = seg.left() + 3.0;
    for (key, label, _) in ASPECTS {
        let bw = if key == "orig" { 66.0 } else if key == "free" { 44.0 } else { 40.0 };
        let br = Rect::from_min_size(pos2(x, seg.top() + 3.0), vec2(bw, 32.0));
        let r = ui.interact(br, egui::Id::new(("aspect", key)), Sense::click());
        let on = c.aspect == key;
        if on {
            ui.painter().rect_filled(br, 7.0, p.seg_on);
        } else if r.hovered() {
            ui.painter().rect_filled(br, 7.0, p.glass_hover);
        }
        let lab = if c.flipped && key.contains(':') && key != "1:1" { let v: Vec<&str> = label.split(':').collect(); format!("{}:{}", v[1], v[0]) } else { label.to_string() };
        ui.painter().text(br.center(), Align2::CENTER_CENTER, lab, crate::theme::font(12.0, crate::theme::W_SEMIBOLD), if on { p.text } else { p.muted });
        if r.clicked() {
            c.pick_aspect(key);
        }
        x += bw;
    }
    ui.add_space(4.0);
    let flip_ok = !matches!(c.aspect, "free" | "orig" | "1:1");
    if c.flipped && flip_ok {
        // aria-pressed
        let r = Rect::from_min_size(ui.cursor().min + vec2(0.0, (ui.available_height() - 32.0) / 2.0), vec2(32.0, 32.0));
        ui.painter().rect_filled(r, 7.0, p.seg_on);
    }
    if hud_icon(ui, "flip", "Swap portrait / landscape", flip_ok, p) {
        c.toggle_flip();
    }
    if hud_icon(ui, "rotateLeft", "Rotate 90° left", true, p) {
        c.rotate90(-1.0);
    }
    if hud_icon(ui, "rotateRight", "Rotate 90° right", true, p) {
        c.rotate90(1.0);
    }
    sep(ui, p);
    // Straighten
    let (f, _) = ui.allocate_exact_size(vec2(210.0, 40.0), Sense::hover());
    let fine = c.fine_angle();
    ui.painter().text(f.left_top() + vec2(10.0, 5.0), Align2::LEFT_TOP, "Straighten", crate::theme::font(10.5, crate::theme::W_SEMIBOLD), p.muted);
    ui.painter().text(f.right_top() + vec2(-10.0, 3.0), Align2::RIGHT_TOP, format!("{}{:.1}°", if fine > 0.0 { "+" } else { "" }, fine), crate::theme::font(12.5, crate::theme::W_650), if fine.abs() < 0.05 { p.faint } else { p.text });
    let mut child2 = ui.new_child(egui::UiBuilder::new().max_rect(Rect::from_min_max(f.min + vec2(10.0, 19.0), f.max - vec2(10.0, 0.0))));
    let mut v = (fine * 10.0).round() / 10.0;
    let r = widgets::range_track(&mut child2, &mut v, -45.0, 45.0, 0.0, None);
    if r.drag_started() || (r.changed() && !r.dragged()) {
        c.snapshot();
        c.straighten_base = None;
    }
    if r.changed() {
        let quarter = (c.g.theta / 90.0).round() * 90.0;
        c.set_angle(quarter + v);
    }
    // no refit after: the frame stays where it is (App.jsx applyRotation)
    if r.drag_stopped() || (r.changed() && !r.dragged()) {
        c.straighten_base = None;
    }
    if r.double_clicked() {
        c.snapshot();
        let quarter = (c.g.theta / 90.0).round() * 90.0;
        c.set_angle(quarter);
        c.straighten_base = None;
    }
    // Auto straighten (core::autostraighten, run in the background)
    let busy = c.auto_busy.is_some();
    let (ar, aresp) = ui.allocate_exact_size(vec2(70.0, 34.0), Sense::click());
    if aresp.hovered() {
        ui.painter().rect_filled(ar, 8.0, p.glass_hover);
    }
    paint_icon(ui, "tool_level", Rect::from_center_size(ar.left_center() + vec2(16.0, 0.0), vec2(16.0, 16.0)), p.muted);
    ui.painter().text(ar.left_center() + vec2(30.0, 0.0), Align2::LEFT_CENTER, if busy { "…" } else { "Auto" }, crate::theme::font(13.0, crate::theme::W_550), p.muted);
    if aresp.on_hover_text("Auto — level the photo by its lines, like Lightroom's Auto straighten").clicked() && !busy {
        let slot = Arc::new(Mutex::new(None));
        c.auto_busy = Some(slot.clone());
        let ctx = ui.ctx().clone();
        let path = it.path.clone();
        let quarter = (c.g.theta / 90.0).round() as i64;
        std::thread::spawn(move || {
            let r = splicer_core::straighten::auto_angle_for(std::path::Path::new(&path), quarter);
            *slot.lock().unwrap() = Some(r);
            ctx.request_repaint();
        });
    }
    let got = c.auto_busy.as_ref().and_then(|s| s.lock().unwrap().take());
    let mut nothing_level = false;
    if let Some(res) = got {
        c.auto_busy = None;
        nothing_level = res.is_none();
        if let Some(a) = res {
            c.snapshot();
            c.straighten_base = None;
            let quarter = (c.g.theta / 90.0).round() * 90.0;
            c.set_angle(quarter + a);
            c.straighten_base = None;
        }
    }
    sep(ui, p);
    if done_button(ui, p) {
        done = true;
    }
    // ⌘Z / ⇧⌘Z inside crop
    let (u, rd) = ui.input(|i| (i.modifiers.command && i.key_pressed(egui::Key::Z) && !i.modifiers.shift, i.modifiers.command && i.key_pressed(egui::Key::Z) && i.modifiers.shift));
    if u {
        c.undo();
    }
    if rd {
        c.redo();
    }
    if nothing_level {
        app.editor.as_mut().unwrap().tools.toast("Nothing to level by — no clear verticals or horizon");
    }
    if done {
        return commit(app);
    }
    false
}

fn sep(ui: &mut egui::Ui, p: Pal) {
    let (r, _) = ui.allocate_exact_size(vec2(11.0, 26.0), Sense::hover());
    ui.painter().vline(r.center().x, r.y_range(), Stroke::new(1.0, p.glass_stroke));
}

fn hud_icon(ui: &mut egui::Ui, name: &str, tip: &str, enabled: bool, p: Pal) -> bool {
    let (r, resp) = ui.allocate_exact_size(vec2(32.0, 32.0), if enabled { Sense::click() } else { Sense::hover() });
    if enabled && resp.hovered() {
        ui.painter().rect_filled(r, 7.0, p.glass_hover);
    }
    let col = if !enabled { p.faint.gamma_multiply(0.5) } else if resp.hovered() { p.text } else { p.muted };
    paint_icon(ui, name, Rect::from_center_size(r.center(), vec2(15.0, 15.0)), col);
    enabled && resp.on_hover_text(tip).clicked()
}

fn done_button(ui: &mut egui::Ui, p: Pal) -> bool {
    let (r, resp) = ui.allocate_exact_size(vec2(88.0, 40.0), Sense::click());
    ui.painter().rect_filled(r, 10.0, if resp.hovered() { Color32::from_rgb(0xf8, 0xcf, 0x6e) } else { p.accent });
    ui.painter().text(r.left_center() + vec2(14.0, 0.0), Align2::LEFT_CENTER, "Done", crate::theme::font(13.0, crate::theme::W_650), p.accent_ink);
    let k = Rect::from_center_size(r.right_center() - vec2(22.0, 0.0), vec2(20.0, 18.0));
    ui.painter().rect(k, 5.0, Color32::from_black_alpha(25), Stroke::new(1.0, Color32::from_black_alpha(40)), egui::StrokeKind::Inside);
    ui.painter().text(k.center(), Align2::CENTER_CENTER, "⏎", FontId::monospace(10.5), p.accent_ink);
    resp.clicked()
}
