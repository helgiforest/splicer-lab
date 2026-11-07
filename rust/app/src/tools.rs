//! The retouching tools over the stage, like the Electron StampOverlay /
//! RedEyeOverlay / WBPickOverlay: Clone, Heal and Remove brushes (dab
//! spacing, automatic source offset, auto-feather, stroke continuation,
//! selection, source/resize handles, delete), red-eye boxes and the white
//! balance eyedropper, plus their HUDs.

use crate::develop::{adjust_of, set_adjust};
use crate::editor::Mode;
use crate::theme::Pal;
use crate::widgets::{self, glass, paint_icon};
use crate::App;
use eframe::egui::{self, pos2, vec2, Align2, Color32, FontId, Pos2, Rect, Sense, Stroke as PStroke};
use image::RgbImage;
use serde_json::{json, Value};
use splicer_core::stamp::{self, RedEye, Stroke};

const MAX_STAMP_DABS: usize = 300;
const STAMP_SOURCE_OFFSET_MULT: f64 = 2.5;
const STAMP_MIN_RADIUS: f64 = 3.0;
const STAMP_DAB_SPACING: f64 = 0.5;
const STAMP_SRC_HIT_MIN: f32 = 22.0;
const STAMP_OVERLAP_MARGIN: f64 = 1.6;
const STAMP_OFFSET_SEARCH_DEGREES: [f64; 23] = [15., -15., 30., -30., 45., -45., 60., -60., 75., -75., 90., -90., 105., -105., 120., -120., 135., -135., 150., -150., 165., -165., 180.];
const STAMP_DIST_MULTS: [f64; 6] = [1.0, 1.4, 1.8, 2.2, 2.8, 3.5];
const STAMP_DIST_EASE_STEP: f64 = 0.15;
const STAMP_ANGLE_EASE_STEP_DEG: f64 = 6.0;
const STAMP_FEATHER_MIN: f64 = 0.15;
const STAMP_FEATHER_MAX: f64 = 0.6;
const STAMP_FEATHER_VARIANCE_NORM: f64 = 300.0;
const STROKE_CONTINUE_MS: u128 = 400;
const STROKE_CONTINUE_DIST_MULT: f64 = 3.0;
const REDEYE_CLICK_BOX: f64 = 0.05;
const WB_SAMPLE_RADIUS: i64 = 2;

pub fn outline_for(mode: Option<&str>) -> Color32 {
    match mode {
        Some("heal") => Color32::from_rgba_unmultiplied(120, 230, 140, 242),
        Some("remove") => Color32::from_rgba_unmultiplied(255, 160, 90, 242),
        _ => Color32::from_rgba_unmultiplied(130, 215, 255, 242),
    }
}

/// screen ↔ original-image px (top-left origin) for the shown, cropped photo
#[derive(Clone, Copy)]
pub struct ViewMap {
    pub rect: Rect,
    kd: f64,
    qx: f64,
    qy: f64,
    sin: f64,
    cos: f64,
    pub iw: f64,
    pub ih: f64,
}

impl ViewMap {
    pub fn new(rect: Rect, it: &splicer_core::library::Item) -> ViewMap {
        let e = splicer_core::render::Edits::from_json(it.edits.as_ref());
        let (th, qx, qy, cw) = e.map_or((0.0, 0.0, 0.0, it.w), |e| (e.theta, e.qcx, e.qcy, if e.cw > 0.0 { e.cw } else { it.w }));
        let (sin, cos) = th.to_radians().sin_cos();
        ViewMap { rect, kd: rect.width() as f64 / cw, qx, qy, sin, cos, iw: it.w, ih: it.h }
    }
    pub fn k(&self) -> f32 {
        self.kd as f32
    }
    pub fn to_image(&self, p: Pos2) -> (f64, f64) {
        let (u, v) = (((p.x - self.rect.center().x) as f64) / self.kd, ((p.y - self.rect.center().y) as f64) / self.kd);
        (self.qx + self.cos * u + self.sin * v + self.iw / 2.0, self.qy - self.sin * u + self.cos * v + self.ih / 2.0)
    }
    pub fn to_screen(&self, x: f64, y: f64) -> Pos2 {
        let (dx, dy) = (x - self.iw / 2.0 - self.qx, y - self.ih / 2.0 - self.qy);
        let (u, v) = (self.cos * dx - self.sin * dy, self.sin * dx + self.cos * dy);
        self.rect.center() + vec2((u * self.kd) as f32, (v * self.kd) as f32)
    }
}

pub struct ToolState {
    pub brush_radius: f64,
    pub feather: f64,
    pub opacity: f64,
    pub stamp_mode: &'static str,
    pub selected: Option<usize>,
    pub draft: Option<Draft>,
    drag: Option<HandleDrag>,
    last_end: Option<(usize, (f64, f64), std::time::Instant)>,
    pub eye_size: f64,
    pub eye_darken: f64,
    pub selected_eye: Option<usize>,
    eye_box: Option<((f64, f64), Pos2)>,
    pub toast: Option<(String, std::time::Instant)>,
}

pub struct Draft {
    index: usize,
    is_new: bool,
    points: Vec<(f64, f64, Option<(f64, f64)>)>,
    radius: f64,
    dx: f64,
    dy: f64,
    feather: f64,
    mode: Option<&'static str>,
    last: (f64, f64),
    obstacles: Vec<(f64, f64, f64)>,
    preferred: (f64, f64),
}

enum HandleDrag {
    Move(usize, Vec<(f64, f64)>, (f64, f64)),
    Src(usize, (f64, f64), (f64, f64)),
    Resize(usize, (f64, f64)),
}

impl ToolState {
    pub fn new(iw: f64, ih: f64) -> ToolState {
        ToolState { brush_radius: (iw.min(ih) * 0.03).round(), feather: 0.3, opacity: 1.0, stamp_mode: "clone", selected: None, draft: None, drag: None, last_end: None, eye_size: 1.0, eye_darken: 0.5, selected_eye: None, eye_box: None, toast: None }
    }
    pub fn toast(&mut self, s: &str) {
        self.toast = Some((s.to_string(), std::time::Instant::now()));
    }
}

// ------------------------------------------------------------ edits I/O

pub fn strokes_of(it: &splicer_core::library::Item) -> Vec<Stroke> {
    let v = it.edits.as_ref().and_then(|e| e.get("stamp").or(e.get("heal")));
    v.and_then(|v| serde_json::from_value::<Vec<Stroke>>(v.clone()).ok()).map(|s| stamp::normalize(&s)).unwrap_or_default()
}

fn stroke_json(s: &Stroke) -> Value {
    let pts: Vec<Value> = s
        .points
        .iter()
        .map(|p| match (p.dx, p.dy) {
            (Some(dx), Some(dy)) => json!({"x": p.x, "y": p.y, "dx": dx, "dy": dy}),
            _ => json!({"x": p.x, "y": p.y}),
        })
        .collect();
    let mut o = json!({"points": pts, "radius": s.radius, "dx": s.dx, "dy": s.dy, "feather": s.feather.unwrap_or(0.3), "opacity": s.opacity.unwrap_or(1.0)});
    if let Some(m) = &s.mode {
        if m != "clone" {
            o["mode"] = json!(m);
        }
    }
    o
}

fn write_strokes(it: &mut splicer_core::library::Item, s: &[Stroke]) {
    let m = it.edits_mut();
    m.remove("heal");
    if s.is_empty() {
        m.remove("stamp");
    } else {
        m.insert("stamp".into(), Value::Array(s.iter().map(stroke_json).collect()));
    }
}

pub fn eyes_of(it: &splicer_core::library::Item) -> Vec<RedEye> {
    it.edits.as_ref().and_then(|e| e.get("redeye")).and_then(|v| serde_json::from_value(v.clone()).ok()).unwrap_or_default()
}
fn write_eyes(it: &mut splicer_core::library::Item, e: &[RedEye]) {
    let m = it.edits_mut();
    if e.is_empty() {
        m.remove("redeye");
    } else {
        m.insert("redeye".into(), serde_json::to_value(e).unwrap_or(Value::Null));
    }
}

// --------------------------------------------------- source picking helpers

fn area_stats(px: &RgbImage, scale: f64, x: f64, y: f64, radius: f64) -> Option<([f64; 3], f64)> {
    let (bx, by, br) = (x * scale, y * scale, (radius * scale).max(1.0));
    let (mut s, mut s2, mut n) = ([0f64; 3], [0f64; 3], 0.0);
    for i in 0..16 {
        let a = i as f64 / 16.0 * std::f64::consts::TAU;
        let (pxx, pyy) = ((bx + a.cos() * br).round(), (by + a.sin() * br).round());
        if pxx < 0.0 || pyy < 0.0 || pxx >= px.width() as f64 || pyy >= px.height() as f64 {
            continue;
        }
        let c = px.get_pixel(pxx as u32, pyy as u32).0;
        for k in 0..3 {
            s[k] += c[k] as f64;
            s2[k] += (c[k] as f64).powi(2);
        }
        n += 1.0;
    }
    if n == 0.0 {
        return None;
    }
    let m = [s[0] / n, s[1] / n, s[2] / n];
    let var = (0..3).map(|k| s2[k] / n - m[k] * m[k]).sum::<f64>() / 3.0;
    Some((m, var))
}

fn overlaps_any(obs: &[(f64, f64, f64)], x: f64, y: f64, r: f64) -> bool {
    obs.iter().any(|q| (x - q.0).hypot(y - q.1) < r.max(q.2) * STAMP_OVERLAP_MARGIN)
}

fn pick_initial_offset(px: Option<(&RgbImage, f64)>, p: (f64, f64), dist: f64, obs: &[(f64, f64, f64)], radius: f64, iw: f64, ih: f64) -> (f64, f64) {
    let Some((img, sc)) = px else { return (dist, 0.0) };
    let mut best = None;
    let mut best_score = f64::INFINITY;
    for i in 0..16 {
        let a = (i as f64 * 22.5).to_radians();
        let (cx, cy) = (p.0 + a.cos() * dist, p.1 + a.sin() * dist);
        if cx < 0.0 || cy < 0.0 || cx > iw || cy > ih || overlaps_any(obs, cx, cy, radius) {
            continue;
        }
        let score = area_stats(img, sc, cx, cy, radius * 0.6).map_or(0.0, |s| s.1);
        if score < best_score {
            best_score = score;
            best = Some((cx - p.0, cy - p.1));
        }
    }
    best.unwrap_or((dist, 0.0))
}

fn angle_diff(a: f64, b: f64) -> f64 {
    let mut d = a - b;
    while d > std::f64::consts::PI {
        d -= std::f64::consts::TAU;
    }
    while d < -std::f64::consts::PI {
        d += std::f64::consts::TAU;
    }
    d
}

#[allow(clippy::too_many_arguments)]
fn pick_dab_offset(meta: (f64, f64, f64), obs: &[(f64, f64, f64)], p: (f64, f64), preferred: (f64, f64), px: Option<(&RgbImage, f64)>, iw: f64, ih: f64) -> (f64, f64, f64, f64) {
    let (sdx, sdy, radius) = meta;
    let nominal_angle = sdy.atan2(sdx);
    let nominal_dist = sdx.hypot(sdy);
    if nominal_dist <= 0.0 {
        return (nominal_angle, 1.0, sdx, sdy);
    }
    let at = |a: f64, dm: f64| (p.0 + a.cos() * nominal_dist * dm, p.1 + a.sin() * nominal_dist * dm);
    let (mut angle, mut dm) = preferred;
    let mut q = at(angle, dm);
    if !overlaps_any(obs, q.0, q.1, radius) {
        let ag = angle_diff(nominal_angle, angle);
        let dg = 1.0 - dm;
        if ag.abs() > 1e-6 || dg.abs() > 1e-6 {
            let ea = angle + ag.signum() * ag.abs().min(STAMP_ANGLE_EASE_STEP_DEG.to_radians());
            let ed = dm + dg.signum() * dg.abs().min(STAMP_DIST_EASE_STEP);
            let pe = at(ea, ed);
            if !overlaps_any(obs, pe.0, pe.1, radius) {
                angle = ea;
                dm = ed;
                q = pe;
            }
        }
        return (angle, dm, q.0 - p.0, q.1 - p.1);
    }
    let dest = px.and_then(|(img, sc)| area_stats(img, sc, p.0, p.1, radius));
    let mut best = None;
    let mut best_score = f64::INFINITY;
    for &m in &STAMP_DIST_MULTS {
        for &deg in &STAMP_OFFSET_SEARCH_DEGREES {
            let cand = preferred.0 + deg.to_radians();
            let cp = at(cand, m);
            if cp.0 < 0.0 || cp.1 < 0.0 || cp.0 > iw || cp.1 > ih || overlaps_any(obs, cp.0, cp.1, radius) {
                continue;
            }
            let mut score = deg.abs() + (m - 1.0) * 10.0;
            if let (Some(d), Some((img, sc))) = (dest, px) {
                if let Some(s) = area_stats(img, sc, cp.0, cp.1, radius) {
                    score += ((d.0[0] - s.0[0]).powi(2) + (d.0[1] - s.0[1]).powi(2) + (d.0[2] - s.0[2]).powi(2)).sqrt() * 0.6;
                }
            }
            if score < best_score {
                best_score = score;
                best = Some((cand, m, cp.0 - p.0, cp.1 - p.1));
            }
        }
    }
    if best.is_none() {
        let mut least = f64::INFINITY;
        for &m in &STAMP_DIST_MULTS {
            for &deg in &STAMP_OFFSET_SEARCH_DEGREES {
                let cand = preferred.0 + deg.to_radians();
                let cp = at(cand, m);
                if cp.0 < 0.0 || cp.1 < 0.0 || cp.0 > iw || cp.1 > ih {
                    continue;
                }
                let pen = obs.iter().fold(0f64, |w, q| w.max(radius.max(q.2) * STAMP_OVERLAP_MARGIN - (cp.0 - q.0).hypot(cp.1 - q.1)));
                if pen < least {
                    least = pen;
                    best = Some((cand, m, cp.0 - p.0, cp.1 - p.1));
                }
            }
        }
    }
    best.unwrap_or((angle, dm, q.0 - p.0, q.1 - p.1))
}

fn auto_feather(px: Option<(&RgbImage, f64)>, p: (f64, f64), radius: f64, fallback: f64) -> f64 {
    let Some((img, sc)) = px else { return fallback };
    let Some((_, var)) = area_stats(img, sc, p.0, p.1, radius) else { return fallback };
    let t = (var / STAMP_FEATHER_VARIANCE_NORM).min(1.0);
    STAMP_FEATHER_MAX - t * (STAMP_FEATHER_MAX - STAMP_FEATHER_MIN)
}

fn dist_to_stroke(s: &Stroke, x: f64, y: f64) -> f64 {
    let p = &s.points;
    if p.len() < 2 {
        return (p[0].x - x).hypot(p[0].y - y);
    }
    let mut m = f64::INFINITY;
    for i in 0..p.len() - 1 {
        let (ax, ay, bx, by) = (p[i].x, p[i].y, p[i + 1].x, p[i + 1].y);
        let (abx, aby) = (bx - ax, by - ay);
        let l = abx * abx + aby * aby;
        let t = if l > 0.0 { (((x - ax) * abx + (y - ay) * aby) / l).clamp(0.0, 1.0) } else { 0.0 };
        m = m.min((x - ax - abx * t).hypot(y - ay - aby * t));
    }
    m
}

fn resample(points: &[(f64, f64)], radius: f64) -> Vec<(f64, f64)> {
    if points.len() < 2 {
        return points.to_vec();
    }
    let total: f64 = points.windows(2).map(|w| (w[1].0 - w[0].0).hypot(w[1].1 - w[0].1)).sum();
    let spacing = (radius * 0.25).max(total / 400.0);
    let mut out = vec![points[0]];
    let mut prev = points[0];
    let mut dist = 0.0;
    for &cur in &points[1..] {
        let mut seg = (cur.0 - prev.0).hypot(cur.1 - prev.1);
        while dist + seg >= spacing && seg > 0.0 {
            let t = (spacing - dist) / seg;
            prev = (prev.0 + (cur.0 - prev.0) * t, prev.1 + (cur.1 - prev.1) * t);
            out.push(prev);
            seg = (cur.0 - prev.0).hypot(cur.1 - prev.1);
            dist = 0.0;
        }
        dist += seg;
        prev = cur;
    }
    out.push(*points.last().unwrap());
    out
}

/// the outline of a union of circles (a stroke's footprint): each circle's
/// arc parts that aren't inside another circle, over a dark casing
fn paint_union_outline(painter: &egui::Painter, centers: &[Pos2], r: f32, color: Color32) {
    let w = (r * 0.05).clamp(1.25, 2.25);
    for (casing, col, width) in [(true, Color32::from_black_alpha(153), w + 2.0), (false, color, w)] {
        let _ = casing;
        for (i, c) in centers.iter().enumerate() {
            let n = 48;
            let mut run: Vec<Pos2> = vec![];
            for k in 0..=n {
                let a = k as f32 / n as f32 * std::f32::consts::TAU;
                let p = *c + vec2(a.cos(), a.sin()) * r;
                let hidden = centers.iter().enumerate().any(|(j, o)| j != i && (p - *o).length() < r - 0.6);
                if hidden {
                    if run.len() > 1 {
                        painter.add(egui::Shape::line(std::mem::take(&mut run), PStroke::new(width, col)));
                    }
                    run.clear();
                } else {
                    run.push(p);
                }
            }
            if run.len() > 1 {
                painter.add(egui::Shape::line(run, PStroke::new(width, col)));
            }
        }
    }
}

// --------------------------------------------------------------- overlays

/// the brush tools over the stage; returns true when edits changed
pub fn stamp_overlay(app: &mut App, ui: &mut egui::Ui, vm: ViewMap, stage: Rect, panning: bool) -> bool {
    let idx = app.editor.as_ref().unwrap().idx;
    let proxy = app.editor.as_ref().unwrap().dev.proxy.clone();
    let px = proxy.as_deref().map(|p| (p, p.width() as f64 / vm.iw));
    let mut strokes = strokes_of(&app.lib.items[idx]);
    let ed = app.editor.as_mut().unwrap();
    let ts = &mut ed.tools;
    let painter = ui.painter_at(stage);
    let k = vm.k();
    let mut changed = false;

    // outlines
    for (i, s) in strokes.iter().enumerate() {
        if ts.draft.as_ref().is_some_and(|d| !d.is_new && d.index == i) {
            continue;
        }
        let sel = ts.selected == Some(i);
        let pts: Vec<(f64, f64)> = s.points.iter().map(|p| (p.x, p.y)).collect();
        let centers: Vec<Pos2> = resample(&pts, s.radius).iter().map(|p| vm.to_screen(p.0, p.1)).collect();
        let col = if sel { Color32::from_rgb(0xf3, 0xc3, 0x4f) } else { outline_for(s.mode.as_deref()) };
        paint_union_outline(&painter, &centers, s.radius as f32 * k, col);
        if sel && s.mode.as_deref().is_none_or(|m| m == "clone") {
            let src: Vec<Pos2> = resample(&pts, s.radius).iter().map(|p| vm.to_screen(p.0 + s.dx, p.1 + s.dy)).collect();
            paint_union_outline(&painter, &src, s.radius as f32 * k, Color32::from_rgb(0xf3, 0xc3, 0x4f));
            painter.line_segment([vm.to_screen(s.points[0].x, s.points[0].y), vm.to_screen(s.points[0].x + s.dx, s.points[0].y + s.dy)], PStroke::new(1.5, Color32::from_rgba_unmultiplied(243, 195, 79, 217)));
        }
        if sel {
            let a = vm.to_screen(s.points[0].x, s.points[0].y);
            let h = a + vec2(1.0, -1.0) * (s.radius as f32 * k * std::f32::consts::FRAC_1_SQRT_2);
            painter.circle(h, 5.0, Color32::WHITE, PStroke::new(1.5, Color32::from_black_alpha(140)));
        }
    }
    if let Some(d) = &ts.draft {
        let pts: Vec<(f64, f64)> = d.points.iter().map(|p| (p.0, p.1)).collect();
        let all: Vec<(f64, f64)> = if d.is_new { pts } else { strokes[d.index].points.iter().map(|p| (p.x, p.y)).chain(pts).collect() };
        let centers: Vec<Pos2> = resample(&all, d.radius).iter().map(|p| vm.to_screen(p.0, p.1)).collect();
        paint_union_outline(&painter, &centers, d.radius as f32 * k, outline_for(d.mode));
    }

    let resp = ui.interact(stage, egui::Id::new("stamp-overlay"), Sense::click_and_drag());
    let hover = ui.input(|i| i.pointer.hover_pos()).filter(|p| stage.contains(*p));
    // the brush cursor (hidden over a stroke: there it grabs)
    if let (Some(h), false) = (hover, panning) {
        let (ix, iy) = vm.to_image(h);
        let over = strokes.iter().any(|s| dist_to_stroke(s, ix, iy) <= s.radius);
        if over {
            ui.ctx().set_cursor_icon(egui::CursorIcon::Grab);
        } else if ts.drag.is_none() {
            ui.ctx().set_cursor_icon(egui::CursorIcon::None);
            let r = ts.brush_radius as f32 * k;
            painter.circle_stroke(h, r, PStroke::new(2.5, Color32::from_black_alpha(130)));
            painter.circle_stroke(h, r, PStroke::new(1.2, Color32::WHITE));
        }
    }
    if panning {
        return false;
    }
    let total_dabs: usize = strokes.iter().map(|s| s.points.len()).sum();
    let obstacles_except = |strokes: &[Stroke], ex: Option<usize>| -> Vec<(f64, f64, f64)> {
        strokes.iter().enumerate().filter(|(i, _)| Some(*i) != ex).flat_map(|(_, s)| s.points.iter().map(move |p| (p.x, p.y, s.radius))).collect()
    };
    let heal_offset = |strokes: &[Stroke], pts: &[(f64, f64)], radius: f64, feather: f64, ex: Option<usize>| -> Option<(f64, f64)> {
        let (img, sc) = px?;
        let obs: Vec<(f64, f64, f64)> = obstacles_except(strokes, ex).iter().map(|o| (o.0 * sc, o.1 * sc, o.2 * sc)).collect();
        let p2: Vec<(f64, f64)> = pts.iter().map(|p| (p.0 * sc, p.1 * sc)).collect();
        stamp::find_heal_source(img.as_raw(), img.width() as usize, img.height() as usize, 3, &p2, radius * sc, Some(feather), &obs).map(|o| (o.0 / sc, o.1 / sc))
    };

    if resp.drag_started() || (resp.clicked() && ts.draft.is_none()) {
        let Some(pos) = resp.interact_pointer_pos() else { return false };
        let p0 = vm.to_image(pos);
        // on a stroke: select it; drag moves it (or its source / size)
        let sel_handle = ts.selected.and_then(|i| strokes.get(i).map(|s| (i, s)));
        let mut handled = false;
        if let Some((i, s)) = sel_handle {
            let a = vm.to_screen(s.points[0].x, s.points[0].y);
            let rh = a + vec2(1.0, -1.0) * (s.radius as f32 * k * std::f32::consts::FRAC_1_SQRT_2);
            let src = vm.to_screen(s.points[0].x + s.dx, s.points[0].y + s.dy);
            if (pos - rh).length() < 9.0 {
                ts.drag = Some(HandleDrag::Resize(i, (s.points[0].x, s.points[0].y)));
                handled = true;
            } else if s.mode.as_deref().is_none_or(|m| m == "clone") && (pos - src).length() < (s.radius as f32 * k).max(STAMP_SRC_HIT_MIN) {
                ts.drag = Some(HandleDrag::Src(i, (s.dx, s.dy), p0));
                handled = true;
            }
        }
        if !handled {
            if let Some(hit) = strokes.iter().position(|s| dist_to_stroke(s, p0.0, p0.1) <= s.radius) {
                ts.selected = Some(hit);
                ts.drag = Some(HandleDrag::Move(hit, strokes[hit].points.iter().map(|p| (p.x, p.y)).collect(), p0));
                handled = true;
            }
        }
        if handled {
            ed.dev.snapshot(&app.lib.items[idx]);
        } else if resp.drag_started() || resp.clicked() {
            // paint: continue the last stroke if it just ended nearby
            let cont = ts.last_end.filter(|(i, pt, at)| *i < strokes.len() && at.elapsed().as_millis() < STROKE_CONTINUE_MS && (p0.0 - pt.0).hypot(p0.1 - pt.1) < ts.brush_radius * STROKE_CONTINUE_DIST_MULT);
            let (cx, cy) = (p0.0.clamp(0.0, vm.iw), p0.1.clamp(0.0, vm.ih));
            if let Some((i, last, _)) = cont {
                let s = &strokes[i];
                let mut obs = obstacles_except(&strokes, Some(i));
                obs.extend(s.points.iter().map(|p| (p.x, p.y, s.radius)));
                ts.selected = Some(i);
                ts.draft = Some(Draft { index: i, is_new: false, points: vec![], radius: s.radius, dx: s.dx, dy: s.dy, feather: s.feather.unwrap_or(0.3), mode: match s.mode.as_deref() { Some("heal") => Some("heal"), Some("remove") => Some("remove"), _ => None }, last, obstacles: obs, preferred: (s.dy.atan2(s.dx), 1.0) });
            } else if total_dabs >= MAX_STAMP_DABS {
                ts.toast(&format!("Clone stamp is limited to {MAX_STAMP_DABS} dabs per photo"));
            } else {
                ts.selected = None;
                let r = ts.brush_radius;
                let obs = obstacles_except(&strokes, None);
                let (mut dx, mut dy) = pick_initial_offset(px, (cx, cy), r * STAMP_SOURCE_OFFSET_MULT, &obs, r, vm.iw, vm.ih);
                let mode = match ts.stamp_mode { "heal" => Some("heal"), "remove" => Some("remove"), _ => None };
                if mode == Some("remove") {
                    dx = 0.0;
                    dy = 0.0;
                }
                let feather = auto_feather(px, (cx, cy), r, ts.feather);
                let mut obs2 = obs;
                obs2.push((cx, cy, r));
                let mut d = Draft { index: strokes.len(), is_new: true, points: vec![(cx, cy, None)], radius: r, dx, dy, feather, mode, last: (cx, cy), obstacles: obs2, preferred: (dy.atan2(dx), 1.0) };
                if mode == Some("heal") {
                    if let Some(o) = heal_offset(&strokes, &[(cx, cy)], r, feather, None) {
                        d.dx = o.0;
                        d.dy = o.1;
                    }
                }
                ts.draft = Some(d);
            }
        }
    }
    if resp.dragged() {
        if let Some(pos) = resp.interact_pointer_pos() {
            let cur = vm.to_image(pos);
            match &ts.drag {
                Some(HandleDrag::Move(i, pts0, start)) => {
                    let (dx, dy) = (cur.0 - start.0, cur.1 - start.1);
                    for (p, o) in strokes[*i].points.iter_mut().zip(pts0) {
                        p.x = o.0 + dx;
                        p.y = o.1 + dy;
                    }
                    write_strokes(&mut app.lib.items[idx], &strokes);
                    changed = true;
                }
                Some(HandleDrag::Src(i, d0, start)) => {
                    strokes[*i].dx = d0.0 + cur.0 - start.0;
                    strokes[*i].dy = d0.1 + cur.1 - start.1;
                    write_strokes(&mut app.lib.items[idx], &strokes);
                    changed = true;
                }
                Some(HandleDrag::Resize(i, anchor)) => {
                    strokes[*i].radius = STAMP_MIN_RADIUS.max((cur.0 - anchor.0).hypot(cur.1 - anchor.1));
                    write_strokes(&mut app.lib.items[idx], &strokes);
                    changed = true;
                }
                None => {
                    if let Some(d) = ts.draft.as_mut() {
                        let (cx, cy) = (cur.0.clamp(0.0, vm.iw), cur.1.clamp(0.0, vm.ih));
                        let spacing = ts.brush_radius.max(1.0) * STAMP_DAB_SPACING; // brushRadius · spacing, as in App.jsx
                        let dist = (cx - d.last.0).hypot(cy - d.last.1);
                        let steps = (dist / spacing).floor() as usize;
                        for i in 1..=steps {
                            let t = i as f64 * spacing / dist;
                            let np = (d.last.0 + (cx - d.last.0) * t, d.last.1 + (cy - d.last.1) * t);
                            let fin = if d.mode.is_none() {
                                let r = pick_dab_offset((d.dx, d.dy, d.radius), &d.obstacles, np, d.preferred, px, vm.iw, vm.ih);
                                d.preferred = (r.0, r.1);
                                let nominal = (r.2 - d.dx).hypot(r.3 - d.dy) < 0.01;
                                (np.0, np.1, if nominal { None } else { Some((r.2, r.3)) })
                            } else {
                                (np.0, np.1, None)
                            };
                            d.obstacles.push((fin.0, fin.1, d.radius));
                            d.points.push(fin);
                        }
                        if steps > 0 {
                            d.last = (d.points.last().unwrap().0, d.points.last().unwrap().1);
                        }
                    }
                }
            }
        }
    }
    let released = resp.drag_stopped() || (resp.clicked() && ts.drag.is_none());
    if released {
        if ts.drag.take().is_some() {
            ts.draft = None;
        } else if let Some(mut d) = ts.draft.take() {
            ts.last_end = Some((d.index, d.last, std::time::Instant::now()));
            if d.mode == Some("heal") {
                let all: Vec<(f64, f64)> = if d.is_new { d.points.iter().map(|p| (p.0, p.1)).collect() } else { strokes[d.index].points.iter().map(|p| (p.x, p.y)).chain(d.points.iter().map(|p| (p.0, p.1))).collect() };
                if let Some(o) = heal_offset(&strokes, &all, d.radius, d.feather, Some(d.index)) {
                    d.dx = o.0;
                    d.dy = o.1;
                }
            }
            if !d.points.is_empty() {
                ed.dev.snapshot(&app.lib.items[idx]);
                let room = MAX_STAMP_DABS.saturating_sub(strokes.iter().map(|s| s.points.len()).sum());
                let pts: Vec<stamp::Point> = d.points.iter().take(room).map(|p| stamp::Point { x: p.0, y: p.1, dx: p.2.map(|o| o.0), dy: p.2.map(|o| o.1) }).collect();
                if d.is_new {
                    strokes.push(Stroke { points: pts, radius: d.radius, dx: d.dx, dy: d.dy, feather: Some(d.feather), opacity: Some(ts.opacity), mode: d.mode.map(|m| m.to_string()), ..Default::default() });
                } else {
                    let s = &mut strokes[d.index];
                    s.points.extend(pts);
                    if d.mode == Some("heal") {
                        s.dx = d.dx;
                        s.dy = d.dy;
                    }
                }
                ts.selected = Some(d.index);
                write_strokes(&mut app.lib.items[idx], &strokes);
                changed = true;
            }
        }
    }
    // double-click a stroke: remove it; Delete/Backspace: the selected one
    let del_key = ui.input(|i| i.key_pressed(egui::Key::Delete) || i.key_pressed(egui::Key::Backspace));
    let mut remove = None;
    if resp.double_clicked() {
        if let Some(pos) = resp.interact_pointer_pos() {
            let p = vm.to_image(pos);
            remove = strokes.iter().position(|s| dist_to_stroke(s, p.0, p.1) <= s.radius);
        }
    } else if del_key {
        remove = ts.selected;
    }
    if let Some(i) = remove.filter(|&i| i < strokes.len()) {
        ed.dev.snapshot(&app.lib.items[idx]);
        strokes.remove(i);
        ts.selected = None;
        write_strokes(&mut app.lib.items[idx], &strokes);
        changed = true;
    }
    // [ / ] brush size
    let (grow, shrink) = ui.input(|i| (i.key_pressed(egui::Key::CloseBracket) || i.key_pressed(egui::Key::Equals) || i.key_pressed(egui::Key::Plus), i.key_pressed(egui::Key::OpenBracket) || i.key_pressed(egui::Key::Minus)));
    let (mn, mx) = brush_limits(vm.iw, vm.ih);
    if grow {
        ts.brush_radius = (ts.brush_radius * 1.15).round().clamp(mn, mx);
    }
    if shrink {
        ts.brush_radius = (ts.brush_radius / 1.15).round().clamp(mn, mx);
    }
    changed
}

pub fn brush_limits(iw: f64, ih: f64) -> (f64, f64) {
    ((iw.min(ih) * 0.0012).round().max(2.0), (iw.min(ih) * 0.15).round())
}

/// red-eye: drag a box (or click) → find the pupil; click a correction to
/// select it, double-click / Delete to remove
pub fn redeye_overlay(app: &mut App, ui: &mut egui::Ui, vm: ViewMap, stage: Rect, panning: bool) -> bool {
    let idx = app.editor.as_ref().unwrap().idx;
    let proxy = app.editor.as_ref().unwrap().dev.proxy.clone();
    let mut eyes = eyes_of(&app.lib.items[idx]);
    let ed = app.editor.as_mut().unwrap();
    let ts = &mut ed.tools;
    let painter = ui.painter_at(stage);
    let k = vm.k();
    let mut changed = false;
    let hit = |eyes: &[RedEye], x: f64, y: f64| eyes.iter().position(|e| (x - e.x).hypot(y - e.y) <= (e.sx.max(e.sy) * e.size.unwrap_or(1.0) * 2.4).max(6.0));
    for (i, e) in eyes.iter().enumerate() {
        let (sx, sy) = (e.sx * e.size.unwrap_or(1.0) * 2.0 + 1.0, e.sy * e.size.unwrap_or(1.0) * 2.0 + 1.0);
        let pts: Vec<Pos2> = (0..=48).map(|n| {
            let a = n as f64 / 48.0 * std::f64::consts::TAU;
            vm.to_screen(e.x + a.cos() * sx, e.y + a.sin() * sy)
        }).collect();
        let col = if ts.selected_eye == Some(i) { Color32::from_rgb(0xf3, 0xc3, 0x4f) } else { Color32::from_rgba_unmultiplied(255, 120, 120, 230) };
        painter.add(egui::Shape::line(pts.clone(), PStroke::new(3.0, Color32::from_black_alpha(130))));
        painter.add(egui::Shape::line(pts, PStroke::new(1.5, col)));
    }
    if panning {
        return false;
    }
    let resp = ui.interact(stage, egui::Id::new("redeye-overlay"), Sense::click_and_drag());
    if resp.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::Crosshair);
    }
    if resp.drag_started() {
        if let Some(pos) = resp.interact_pointer_pos() {
            ts.eye_box = Some((vm.to_image(pos), pos));
        }
    }
    if let (Some((_, start)), Some(now)) = (ts.eye_box, resp.interact_pointer_pos()) {
        if resp.dragged() {
            painter.rect_stroke(Rect::from_two_pos(start, now), 2.0, PStroke::new(1.2, Color32::WHITE), egui::StrokeKind::Middle);
        }
    }
    let mut add_box: Option<(f64, f64, f64, f64)> = None;
    if resp.drag_stopped() {
        if let (Some((a, _)), Some(pos)) = (ts.eye_box.take(), resp.interact_pointer_pos()) {
            let b = vm.to_image(pos);
            add_box = Some((a.0, a.1, b.0, b.1));
        }
    } else if resp.clicked() {
        if let Some(pos) = resp.interact_pointer_pos() {
            let p = vm.to_image(pos);
            if let Some(i) = hit(&eyes, p.0, p.1) {
                ts.selected_eye = Some(i);
            } else {
                let h = vm.iw.min(vm.ih) * REDEYE_CLICK_BOX / 2.0;
                add_box = Some((p.0 - h, p.1 - h, p.0 + h, p.1 + h));
            }
        }
    }
    if let Some((x0, y0, x1, y1)) = add_box {
        match &proxy {
            None => ts.toast("Still loading the photo — try again in a moment"),
            Some(px) => {
                let s = px.width() as f64 / vm.iw;
                match stamp::detect_red_eye(px.as_raw(), px.width() as usize, px.height() as usize, 3, x0 * s, y0 * s, x1 * s, y1 * s) {
                    None => ts.toast("No red eye found there — drag a box around the whole eye"),
                    Some(f) => {
                        ed.dev.snapshot(&app.lib.items[idx]);
                        eyes.push(RedEye { x: f.x / s, y: f.y / s, sx: f.sx / s, sy: f.sy / s, rho: f.rho, size: Some(ts.eye_size), darken: Some(ts.eye_darken) });
                        ts.selected_eye = Some(eyes.len() - 1);
                        write_eyes(&mut app.lib.items[idx], &eyes);
                        changed = true;
                    }
                }
            }
        }
    }
    let del = ui.input(|i| i.key_pressed(egui::Key::Delete) || i.key_pressed(egui::Key::Backspace));
    let mut remove = None;
    if resp.double_clicked() {
        if let Some(pos) = resp.interact_pointer_pos() {
            let p = vm.to_image(pos);
            remove = hit(&eyes, p.0, p.1);
            // no eye under it: the stage's zoom-to-fit (it bubbles in Electron)
            if remove.is_none() {
                ui.ctx().data_mut(|d| d.insert_temp(egui::Id::new("stage-fit"), true));
            }
        }
    } else if del {
        remove = ts.selected_eye;
    }
    if let Some(i) = remove.filter(|&i| i < eyes.len()) {
        ed.dev.snapshot(&app.lib.items[idx]);
        eyes.remove(i);
        ts.selected_eye = None;
        write_eyes(&mut app.lib.items[idx], &eyes);
        changed = true;
    }
    changed
}

/// the White Balance Selector: click samples the ORIGINAL (5×5, linear)
pub fn wb_overlay(app: &mut App, ui: &mut egui::Ui, vm: ViewMap, stage: Rect) -> bool {
    let idx = app.editor.as_ref().unwrap().idx;
    let resp = ui.interact(stage, egui::Id::new("wb-overlay"), Sense::click());
    if resp.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::Crosshair);
    }
    if !resp.clicked() {
        return false;
    }
    let Some(pos) = resp.interact_pointer_pos() else { return false };
    let (x, y) = vm.to_image(pos);
    if x < 0.0 || y < 0.0 || x >= vm.iw || y >= vm.ih {
        return false;
    }
    let ed = app.editor.as_mut().unwrap();
    let Some(px) = ed.dev.proxy.clone() else {
        ed.tools.toast("Still loading the photo — try again in a moment");
        return false;
    };
    let s = px.width() as f64 / vm.iw;
    let (cx, cy) = ((x * s).round() as i64, (y * s).round() as i64);
    let (mut lin, mut n) = ([0f64; 3], 0.0);
    for j in -WB_SAMPLE_RADIUS..=WB_SAMPLE_RADIUS {
        for i in -WB_SAMPLE_RADIUS..=WB_SAMPLE_RADIUS {
            let (sx, sy) = (cx + i, cy + j);
            if sx < 0 || sy < 0 || sx >= px.width() as i64 || sy >= px.height() as i64 {
                continue;
            }
            let c = px.get_pixel(sx as u32, sy as u32).0;
            for k in 0..3 {
                lin[k] += splicer_core::color::srgb_to_linear(c[k] as f64 / 255.0);
            }
            n += 1.0;
        }
    }
    if n == 0.0 {
        return false;
    }
    let rgb = lin.map(|v| 255.0 * splicer_core::color::linear_to_srgb(v / n));
    let it = &mut app.lib.items[idx];
    let mut a = adjust_of(it);
    let (t, tn) = splicer_core::color::neutralize_white_balance(rgb, a.pv.unwrap_or(1));
    ed.dev.snapshot(it);
    a.temp = t.round();
    a.tint = tn.round();
    set_adjust(it, &a);
    ed.mode = Mode::Develop;
    // JS number formatting: "+12" / "-7" / "0"
    let sg = |v: f64| if v > 0.0 { format!("+{}", v as i64) } else { format!("{}", v as i64) };
    ed.tools.toast(&format!("White balance: Temperature {}, Tint {}", sg(a.temp), sg(a.tint)));
    true
}

// -------------------------------------------------------------------- HUDs

pub fn hud(app: &mut App, ui: &mut egui::Ui, dock: Rect, p: Pal) -> bool {
    let mode = app.editor.as_ref().unwrap().mode;
    let (iw, ih) = {
        let it = &app.lib.items[app.editor.as_ref().unwrap().idx];
        (it.w, it.h)
    };
    let mut changed = false;
    let stamp = matches!(mode, Mode::Clone | Mode::Heal | Mode::Remove);
    // .hud sizes to its content
    let n_eyes = { let ed = app.editor.as_ref().unwrap(); eyes_of(&app.lib.items[ed.idx]).len() };
    let hint: &str = match mode {
        Mode::RedEye if n_eyes == 0 => "Drag a box around a red eye, or click on it",
        Mode::RedEye => "Drag around another eye · click one to select · Delete removes it",
        _ => "Click something that should be neutral gray or white",
    };
    let hint_w = ui.painter().layout_no_wrap(hint.to_string(), FontId::proportional(12.5), p.muted).size().x + 20.0;
    let w: f32 = if stamp { 760.0 } else if mode == Mode::RedEye { 12.0 + 140.0 + 11.0 + hint_w + 2.0 * 140.0 + 11.0 + 92.0 } else { 12.0 + 154.0 + 11.0 + hint_w + 110.0 };
    let rect = Rect::from_center_size(dock.center(), vec2(w.min(dock.width() - 24.0), 52.0));
    glass(ui, rect, 16.0);
    let mut child = ui.new_child(egui::UiBuilder::new().max_rect(rect.shrink(6.0)).layout(egui::Layout::left_to_right(egui::Align::Center)));
    let ui = &mut child;
    ui.spacing_mut().item_spacing.x = 2.0;
    let (icon, name) = match mode {
        Mode::Clone => ("tool_clone", "Clone"),
        Mode::Heal => ("tool_heal", "Heal"),
        Mode::Remove => ("tool_remove", "Remove"),
        Mode::RedEye => ("tool_redeye", "Red eye"),
        _ => ("tool_wb", "White balance"),
    };
    // the mode chip (Clone/Heal/Remove cycle; H)
    let (chip, cresp) = ui.allocate_exact_size(vec2(if stamp { 118.0 } else { 140.0 }, 40.0), if stamp { Sense::click() } else { Sense::hover() });
    if stamp && cresp.hovered() {
        ui.painter().rect_filled(chip, 10.0, p.glass_hover);
    }
    let ico = Rect::from_min_size(chip.min + vec2(8.0, 6.0), vec2(28.0, 28.0));
    ui.painter().rect_filled(ico, 8.0, p.accent_soft);
    paint_icon(ui, icon, Rect::from_center_size(ico.center(), vec2(16.0, 16.0)), p.accent_text);
    ui.painter().text(pos2(ico.right() + 9.0, chip.center().y - if stamp { 5.0 } else { 0.0 }), Align2::LEFT_CENTER, name, crate::theme::font(13.0, crate::theme::W_650), p.text);
    let key_h = ui.input(|i| i.key_pressed(egui::Key::H) && !i.modifiers.command);
    if stamp {
        let modes = [Mode::Clone, Mode::Heal, Mode::Remove];
        let mut x = ico.right() + 9.0;
        for m in modes {
            let on = m == mode;
            let ww = if on { 12.0 } else { 4.0 };
            ui.painter().rect_filled(Rect::from_min_size(pos2(x, chip.center().y + 6.0), vec2(ww, 4.0)), 2.0, if on { p.accent } else { p.faint.gamma_multiply(0.7) });
            x += ww + 3.0;
        }
        let next_name = match mode { Mode::Clone => "Heal", Mode::Heal => "Remove", _ => "Clone" };
        if cresp.on_hover_text(format!("Switch to {next_name} (H)")).clicked() || key_h {
            let next = match mode { Mode::Clone => Mode::Heal, Mode::Heal => Mode::Remove, _ => Mode::Clone };
            let ed = app.editor.as_mut().unwrap();
            ed.mode = next;
            ed.tools.stamp_mode = match next { Mode::Heal => "heal", Mode::Remove => "remove", _ => "clone" };
        }
    }
    sep(ui, p);
    match mode {
        Mode::Clone | Mode::Heal | Mode::Remove => {
            let ed = app.editor.as_mut().unwrap();
            let idx = ed.idx;
            let ts = &mut ed.tools;
            let sel = ts.selected;
            let mut strokes = strokes_of(&app.lib.items[idx]);
            let sel_stroke = sel.and_then(|i| strokes.get(i).cloned());
            // brush preview
            let (bp, _) = ui.allocate_exact_size(vec2(40.0, 40.0), Sense::hover());
            ui.painter().rect_filled(bp, 10.0, if p.dark { Color32::from_black_alpha(71) } else { Color32::from_rgba_unmultiplied(18, 20, 26, 15) });
            let (mn, mx) = brush_limits(iw, ih);
            let rad = sel_stroke.as_ref().map_or(ts.brush_radius, |s| s.radius);
            let size = 8.0 + 22.0 * (((rad - mn) / (mx - mn).max(1.0)).clamp(0.0, 1.0) as f32).sqrt();
            let fe = sel_stroke.as_ref().and_then(|s| s.feather).unwrap_or(ts.feather) as f32;
            for i in 0..8 {
                let t = i as f32 / 8.0;
                let r = size / 2.0 * (1.0 - t * fe.min(0.8));
                ui.painter().circle_filled(bp.center(), r, p.text.gamma_multiply(0.12 + 0.1 * t));
            }
            ui.add_space(4.0);
            let mut v = ts.brush_radius;
            if field(ui, "Size", &format!("{}", v as i64), "px", false, &mut v, mn, mx, mn, p).changed() {
                ts.brush_radius = v;
            }
            let remove_mode = sel_stroke.as_ref().map_or(mode == Mode::Remove, |s| s.mode.as_deref() == Some("remove"));
            if remove_mode {
                let (r, er) = ui.allocate_exact_size(vec2(80.0, 40.0), Sense::hover());
                er.on_hover_text("Remove blends its edge automatically: it fades into matching background and stays solid over what's being removed");
                ui.painter().text(r.left_center() + vec2(10.0, -6.0), Align2::LEFT_CENTER, "Edge", crate::theme::font(13.0, crate::theme::W_650), p.text);
                ui.painter().text(r.left_center() + vec2(10.0, 9.0), Align2::LEFT_CENTER, "Auto", crate::theme::font(10.5, crate::theme::W_SEMIBOLD), p.muted);
            } else {
                let mut f = sel_stroke.as_ref().and_then(|s| s.feather).unwrap_or(ts.feather) * 100.0;
                let r = field(ui, "Feather", &format!("{}", f.round() as i64), "%", sel.is_some(), &mut f, 0.0, 80.0, 0.0, p);
                if r.changed() {
                    match sel {
                        Some(i) => {
                            if r.drag_started() || !r.dragged() {
                                ed.dev.snapshot(&app.lib.items[idx]);
                            }
                            strokes[i].feather = Some(f / 100.0);
                            write_strokes(&mut app.lib.items[idx], &strokes);
                            changed = true;
                        }
                        None => ts.feather = f / 100.0,
                    }
                }
                let mut o = sel_stroke.as_ref().and_then(|s| s.opacity).unwrap_or(ts.opacity) * 100.0;
                let r = field(ui, "Opacity", &format!("{}", o.round() as i64), "%", sel.is_some(), &mut o, 10.0, 100.0, 10.0, p);
                if r.changed() {
                    match sel {
                        Some(i) => {
                            strokes[i].opacity = Some(o / 100.0);
                            write_strokes(&mut app.lib.items[idx], &strokes);
                            changed = true;
                        }
                        None => ts.opacity = o / 100.0,
                    }
                }
            }
            if mode == Mode::Remove {
                sep(ui, p);
                changed |= ai_field(app, ui, p);
            }
        }
        Mode::RedEye => {
            let ed = app.editor.as_mut().unwrap();
            let idx = ed.idx;
            let mut eyes = eyes_of(&app.lib.items[idx]);
            let sel = ed.tools.selected_eye.filter(|&i| i < eyes.len());
            // .hud-hint
            let (hr, _) = ui.allocate_exact_size(vec2(hint_w, 40.0), Sense::hover());
            ui.painter().text(hr.left_center() + vec2(10.0, 0.0), Align2::LEFT_CENTER, hint, FontId::proportional(12.5), p.muted);
            let mut sz = sel.map_or(ed.tools.eye_size, |i| eyes[i].size.unwrap_or(1.0)) * 100.0;
            let szr = field(ui, "Pupil size", &format!("{}", sz.round() as i64), "%", sel.is_some(), &mut sz, 50.0, 200.0, 50.0, p);
            if sel.is_some() && szr.drag_started() {
                ed.dev.snapshot(&app.lib.items[idx]);
            }
            if szr.changed() {
                match sel {
                    Some(i) => {
                        eyes[i].size = Some(sz / 100.0);
                        write_eyes(&mut app.lib.items[idx], &eyes);
                        changed = true;
                    }
                    None => ed.tools.eye_size = sz / 100.0,
                }
            }
            let mut dk = sel.map_or(ed.tools.eye_darken, |i| eyes[i].darken.unwrap_or(0.5)) * 100.0;
            let dkr = field(ui, "Darken", &format!("{}", dk.round() as i64), "%", sel.is_some(), &mut dk, 0.0, 100.0, 0.0, p);
            if sel.is_some() && dkr.drag_started() {
                ed.dev.snapshot(&app.lib.items[idx]);
            }
            if dkr.changed() {
                match sel {
                    Some(i) => {
                        eyes[i].darken = Some(dk / 100.0);
                        write_eyes(&mut app.lib.items[idx], &eyes);
                        changed = true;
                    }
                    None => ed.tools.eye_darken = dk / 100.0,
                }
            }
        }
        _ => {
            let (r, _) = ui.allocate_exact_size(vec2(hint_w, 40.0), Sense::hover());
            ui.painter().text(r.left_center() + vec2(10.0, 0.0), Align2::LEFT_CENTER, hint, FontId::proportional(12.5), p.muted);
            // .hud-btn "Cancel  Esc" — the picker has no Done
            let cg = ui.painter().layout_no_wrap("Cancel".into(), crate::theme::font(13.0, crate::theme::W_550), p.muted);
            let (br, bresp) = ui.allocate_exact_size(vec2(cg.size().x + 24.0 + 30.0, 40.0), Sense::click());
            if bresp.hovered() {
                ui.painter().rect_filled(br, 10.0, p.glass_hover);
            }
            let col = if bresp.hovered() { p.text } else { p.muted };
            ui.painter().galley(pos2(br.left() + 12.0, br.center().y - cg.size().y / 2.0), cg.clone(), col);
            let kb = Rect::from_min_size(pos2(br.left() + 12.0 + cg.size().x + 7.0, br.center().y - 9.0), vec2(26.0, 18.0));
            ui.painter().rect(kb, 5.0, p.kbd_bg, PStroke::new(1.0, p.kbd_stroke), egui::StrokeKind::Inside);
            ui.painter().text(kb.center(), Align2::CENTER_CENTER, "Esc", crate::theme::mono(10.5, crate::theme::W_SEMIBOLD), p.muted);
            if bresp.clicked() {
                app.editor.as_mut().unwrap().mode = Mode::Develop;
            }
            return changed;
        }
    }
    ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
        let (r, resp) = ui.allocate_exact_size(vec2(88.0, 40.0), Sense::click());
        ui.painter().rect_filled(r, 10.0, if resp.hovered() { Color32::from_rgb(0xf8, 0xcf, 0x6e) } else { p.accent });
        ui.painter().text(r.left_center() + vec2(14.0, 0.0), Align2::LEFT_CENTER, "Done", crate::theme::font(13.0, crate::theme::W_650), p.accent_ink);
        let kb = Rect::from_center_size(r.right_center() - vec2(22.0, 0.0), vec2(20.0, 18.0));
        ui.painter().rect(kb, 5.0, Color32::from_black_alpha(25), PStroke::new(1.0, Color32::from_black_alpha(40)), egui::StrokeKind::Inside);
        ui.painter().text(kb.center(), Align2::CENTER_CENTER, "⏎", FontId::monospace(10.5), p.accent_ink);
        if resp.clicked() {
            app.editor.as_mut().unwrap().mode = Mode::Develop;
        }
    });
    changed
}

fn sep(ui: &mut egui::Ui, p: Pal) {
    let (r, _) = ui.allocate_exact_size(vec2(11.0, 26.0), Sense::hover());
    ui.painter().vline(r.center().x, r.y_range(), PStroke::new(1.0, p.glass_stroke));
}

/// `.hfield`: a label/value head over a slider track
#[allow(clippy::too_many_arguments)]
fn field(ui: &mut egui::Ui, label: &str, value: &str, unit: &str, sel: bool, v: &mut f64, min: f64, max: f64, origin: f64, p: Pal) -> egui::Response {
    let (r, _) = ui.allocate_exact_size(vec2(138.0, 40.0), Sense::hover());
    let mut x = r.left() + 10.0;
    if sel {
        ui.painter().circle_filled(pos2(x + 2.5, r.top() + 10.0), 2.5, p.accent);
        x += 9.0;
    }
    ui.painter().text(pos2(x, r.top() + 10.0), Align2::LEFT_CENTER, label, crate::theme::font(10.5, crate::theme::W_SEMIBOLD), p.muted);
    let ug = ui.painter().layout_no_wrap(unit.to_string(), crate::theme::font(10.5, crate::theme::W_MEDIUM), p.muted);
    let uw = ug.size().x;
    ui.painter().galley(pos2(r.right() - 10.0 - uw, r.top() + 4.0), ug, p.muted);
    ui.painter().text(pos2(r.right() - 11.0 - uw, r.top() + 10.0), Align2::RIGHT_CENTER, value, crate::theme::font(12.5, crate::theme::W_650), p.text);
    let mut c = ui.new_child(egui::UiBuilder::new().max_rect(Rect::from_min_max(r.min + vec2(10.0, 19.0), r.max - vec2(10.0, 0.0))));
    widgets::range_track(&mut c, v, min, max, origin, None)
}

/// "AI fill" — Off / Fast / Max (the Electron aiMode setting)
fn ai_field(app: &mut App, ui: &mut egui::Ui, p: Pal) -> bool {
    use splicer_core::remove::{ai_mode, set_ai_mode, AiMode};
    use splicer_core::neural::{self, Download};
    let cur = ai_mode();
    let mut changed = false;
    // LaMa arriving: its fills replace MI-GAN's
    if let Some(res) = neural::take_download_result() {
        let msg = match res {
            Ok(()) => {
                changed = true;
                if ai_mode() == AiMode::Max {
                    std::thread::spawn(|| neural::warm(neural::Engine::Lama));
                }
                "LaMa downloaded — Max quality is on".to_string()
            }
            Err(e) => format!("Couldn't download LaMa ({e}) — using Fast until it's in. Click Max to retry."),
        };
        if let Some(ed) = app.editor.as_mut() {
            ed.tools.toast = Some((msg, std::time::Instant::now()));
        }
    }
    let dl = neural::download_state();
    let lama = neural::lama_available();
    if matches!(dl, Download::Running(_)) {
        ui.ctx().request_repaint_after(std::time::Duration::from_millis(250));
    }
    let (r, _) = ui.allocate_exact_size(vec2(64.0, 40.0), Sense::hover());
    // .ai-name: the SPARKLE svg (12px, accent) + "AI fill", gap 5
    paint_icon(ui, "sparkle", Rect::from_center_size(r.left_center() + vec2(12.0, -6.0), vec2(12.0, 12.0)), p.accent);
    ui.painter().text(r.left_center() + vec2(23.0, -6.0), Align2::LEFT_CENTER, "AI fill", crate::theme::font(13.0, crate::theme::W_650), p.text);
    let sub = match (&dl, cur) {
        (Download::Running(pct), _) => format!("LaMa {pct}%"),
        (_, AiMode::Max) => (if lama { "LaMa" } else { "MI-GAN" }).to_string(),
        (_, AiMode::Fast) => "MI-GAN".into(),
        _ => "plain fill".into(),
    };
    ui.painter().text(r.left_center() + vec2(23.0, 9.0), Align2::LEFT_CENTER, sub, crate::theme::font(10.5, crate::theme::W_SEMIBOLD), p.muted);
    let (seg, _) = ui.allocate_exact_size(vec2(150.0, 38.0), Sense::hover());
    ui.painter().rect_filled(seg, 10.0, if p.dark { Color32::from_black_alpha(71) } else { Color32::from_rgba_unmultiplied(18, 20, 26, 15) });
    let lama_mb = (neural::LAMA_BYTES as f64 / 1048576.0).round();
    for (i, (m, label, tip)) in [(AiMode::Off, "Off", "No AI — content-aware fill only"), (AiMode::Fast, "Fast", "MI-GAN — quick neural fill, included"), (AiMode::Max, "Max", "LaMa for big objects — best structure, slower")].iter().enumerate() {
        let br = Rect::from_min_size(seg.min + vec2(3.0 + i as f32 * 48.0, 3.0), vec2(48.0, 32.0));
        let needs_dl = *m == AiMode::Max && !lama;
        let tip = if needs_dl { format!("{tip} · downloads {lama_mb} MB once") } else { tip.to_string() };
        let resp = ui.interact(br, egui::Id::new(("ai", i)), Sense::click()).on_hover_text(tip);
        let on = cur == *m;
        let tt = crate::anim::seg_bg(ui, resp.id, br, 7.0, on, resp.hovered(), p.seg_on, Some(p.glass_hover));
        let label = if needs_dl && dl == Download::Idle { format!("{label} ↓") } else { label.to_string() };
        ui.painter().text(br.center(), Align2::CENTER_CENTER, label, crate::theme::font(12.0, crate::theme::W_SEMIBOLD), crate::anim::mix(p.muted, p.text, tt));
        // "Max" without LaMa: the click is the go-ahead for its download
        // (MI-GAN covers every hole until it's in); clicking it again retries
        if resp.clicked() && needs_dl {
            neural::download_lama();
        }
        if resp.clicked() && !on {
            choose_ai_mode(app, *m);
            changed = true;
        }
    }
    changed
}

/// App.jsx chooseAiMode: store it, warm the networks; "Max" without LaMa
/// is the go-ahead for its download
pub fn choose_ai_mode(app: &mut App, m: splicer_core::remove::AiMode) {
    use splicer_core::remove::{set_ai_mode, AiMode};
    set_ai_mode(m);
    let key = match m { AiMode::Off => "off", AiMode::Fast => "fast", AiMode::Max => "max" };
    app.set_setting("aiMode", key.into());
    if m == AiMode::Max && !splicer_core::neural::lama_available() {
        splicer_core::neural::download_lama();
    }
    if m != AiMode::Off {
        std::thread::spawn(move || {
            splicer_core::neural::warm(splicer_core::neural::Engine::Migan);
            if m == AiMode::Max {
                splicer_core::neural::warm(splicer_core::neural::Engine::Lama);
            }
        });
    }
}

/// the machine App.jsx aiRecommend looks at: ≥8 cores and ≥7.5 GB → Max
fn ai_recommend() -> splicer_core::remove::AiMode {
    let cpus = std::thread::available_parallelism().map_or(4, |n| n.get());
    let mem = std::process::Command::new("/usr/sbin/sysctl").args(["-n", "hw.memsize"]).output().ok()
        .and_then(|o| String::from_utf8(o.stdout).ok()).and_then(|s| s.trim().parse::<f64>().ok()).unwrap_or(0.0) / 1073741824.0;
    if cpus >= 8 && mem >= 7.5 { splicer_core::remove::AiMode::Max } else { splicer_core::remove::AiMode::Fast }
}

/// .ai-card: the first time in Remove, before any network runs (the
/// aiMode setting has never been chosen)
pub fn ai_prompt(app: &mut App, ui: &mut egui::Ui, stage: Rect, p: Pal) {
    use splicer_core::remove::AiMode;
    if app.lib.settings.get("aiMode").is_some_and(|v| v.is_string()) {
        return;
    }
    static REC: std::sync::OnceLock<AiMode> = std::sync::OnceLock::new();
    let rec = *REC.get_or_init(ai_recommend);
    let lama = splicer_core::neural::lama_available();
    let lama_mb = (splicer_core::neural::LAMA_BYTES as f64 / 1e6).round();
    let w = 440f32.min(stage.width() - 32.0);
    let opts = [
        (AiMode::Max, "Max quality", if lama { "MI-GAN + LaMa for big objects".to_string() } else { format!("MI-GAN + LaMa for big objects · one-time {lama_mb} MB download") }),
        (AiMode::Fast, "Fast", "MI-GAN · included, quick on any computer".to_string()),
        (AiMode::Off, "No AI", "Plain content-aware fill only".to_string()),
    ];
    let text = "A neural network rebuilds what was behind the removed area — shapes, edges, light — far better than the plain fill. It runs on this computer (nothing is uploaded) and works in the background, a few seconds per stroke.";
    let tg = ui.painter().layout(text.to_string(), FontId::proportional(12.5), p.muted, w - 36.0);
    let h = 18.0 + 18.0 + 6.0 + tg.size().y + 12.0 + 3.0 * 50.0 + 2.0 * 6.0 + 10.0 + 14.0 + 14.0;
    // bottom: 94px above the stage's bottom (the HUD dock below it)
    let card = Rect::from_min_size(pos2(stage.center().x - w / 2.0, stage.bottom() + 76.0 - 94.0 - h), vec2(w, h));
    glass(ui, card, 16.0);
    let mut y = card.top() + 18.0;
    let x = card.left() + 18.0;
    ui.painter().text(pos2(x, y), Align2::LEFT_TOP, "Use AI for Remove?", crate::theme::font(15.0, crate::theme::W_BOLD), p.text);
    y += 18.0 + 6.0;
    ui.painter().galley(pos2(x, y), tg.clone(), p.muted);
    y += tg.size().y + 12.0;
    let mut pick = None;
    for (m, name, sub) in opts.iter() {
        let r = Rect::from_min_size(pos2(x, y), vec2(w - 36.0, 50.0));
        let resp = ui.interact(r, egui::Id::new(("ai-opt", name)), Sense::click());
        let well = if p.dark { Color32::from_black_alpha(71) } else { Color32::from_rgba_unmultiplied(18, 20, 26, 15) };
        ui.painter().rect(r, 10.0, if resp.hovered() { p.glass_hover } else { well }, PStroke::new(1.0, if *m == rec { p.accent } else { p.glass_stroke }), egui::StrokeKind::Inside);
        let ng = ui.painter().layout_no_wrap(name.to_string(), crate::theme::font(13.0, crate::theme::W_650), p.text);
        let nw = ng.size().x;
        ui.painter().galley(pos2(r.left() + 12.0, r.top() + 9.0), ng, p.text);
        if *m == rec {
            let eg = ui.painter().layout_no_wrap("Recommended".into(), crate::theme::font(10.5, crate::theme::W_650), p.accent_text);
            let er = Rect::from_min_size(pos2(r.left() + 12.0 + nw + 8.0, r.top() + 9.0), eg.size() + vec2(12.0, 4.0));
            ui.painter().rect_filled(er, 5.0, p.accent_soft);
            ui.painter().galley(er.min + vec2(6.0, 2.0), eg, p.accent_text);
        }
        ui.painter().text(pos2(r.left() + 12.0, r.bottom() - 9.0), Align2::LEFT_BOTTOM, sub.as_str(), FontId::proportional(11.5), p.muted);
        if resp.clicked() {
            pick = Some(*m);
        }
        y += 56.0;
    }
    ui.painter().text(pos2(x, y + 4.0), Align2::LEFT_TOP, "You can change this anytime in the Remove toolbar.", FontId::proportional(11.0), p.faint);
    if let Some(m) = pick {
        choose_ai_mode(app, m);
    }
}
