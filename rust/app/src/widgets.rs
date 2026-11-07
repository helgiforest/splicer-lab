//! Shared look: the Electron app's SVG icons, its buttons, stars, slider
//! tracks, glass panels and badges, drawn with egui.

use crate::theme::{self, Pal};
use eframe::egui::{self, pos2, vec2, Align2, Color32, CornerRadius, FontId, Rect, Response, Sense, Stroke, StrokeKind, Ui};

macro_rules! icons {
    ($($name:ident),*) => {
        pub fn icon_bytes(name: &str) -> &'static [u8] {
            match name {
                $(stringify!($name) => include_bytes!(concat!("../assets/icons/", stringify!($name), ".svg")),)*
                _ => include_bytes!("../assets/icons/close.svg"),
            }
        }
    };
}
icons!(back, check, close, compare, done, export, flip, folder, level, moon, photos, reset, rotateLeft, rotateRight, select, sort, sun, tool_clone, tool_crop, tool_heal, tool_level, tool_redeye, tool_remove, tool_wb, upload);

/// an icon, tinted (the SVGs are white)
pub fn icon(name: &str, size: f32, tint: Color32) -> egui::Image<'static> {
    egui::Image::from_bytes(format!("bytes://icon/{name}.svg"), icon_bytes(name)).fit_to_exact_size(vec2(size, size)).tint(tint)
}

pub fn paint_icon(ui: &Ui, name: &str, rect: Rect, tint: Color32) {
    icon(name, rect.width(), tint).paint_at(ui, rect);
}

/// `.btn.ghost.icon`: 34×34, muted icon, raised background on hover
pub fn ghost_icon(ui: &mut Ui, name: &str, tip: &str, active: bool) -> Response {
    let p = theme::pal(ui.ctx());
    let (rect, resp) = ui.allocate_exact_size(vec2(34.0, 34.0), Sense::click());
    let hov = resp.hovered();
    if hov {
        ui.painter().rect_filled(rect, 8.0, p.raised);
    }
    if active {
        ui.painter().rect_stroke(rect, 8.0, Stroke::new(1.0, p.accent), StrokeKind::Inside);
    }
    let c = if active { p.accent } else if hov { p.text } else { p.muted };
    paint_icon(ui, name, Rect::from_center_size(rect.center(), vec2(15.0, 15.0)), c);
    resp.on_hover_text(tip)
}

/// text with CSS `letter-spacing` (px) laid out as one galley
pub fn spaced(ui: &Ui, text: &str, font: FontId, color: Color32, spacing: f32) -> std::sync::Arc<egui::Galley> {
    let mut job = egui::text::LayoutJob::default();
    job.append(text, 0.0, egui::TextFormat { font_id: font, color, extra_letter_spacing: spacing, ..Default::default() });
    ui.painter().layout_job(job)
}

/// `.btn.primary` (600; the editor's `.btn-export` is 650)
pub fn primary_button(ui: &mut Ui, icon_name: Option<&str>, label: &str) -> Response {
    primary_button_w(ui, icon_name, label, theme::W_SEMIBOLD)
}
pub fn primary_button_w(ui: &mut Ui, icon_name: Option<&str>, label: &str, weight: u16) -> Response {
    let p = theme::pal(ui.ctx());
    let font = theme::font(13.0, weight);
    let galley = ui.painter().layout_no_wrap(label.to_string(), font, p.accent_ink);
    let w = 24.0 + galley.size().x + if icon_name.is_some() { 22.0 } else { 0.0 };
    let (rect, resp) = ui.allocate_exact_size(vec2(w, 34.0), Sense::click());
    let fill = if resp.hovered() { Color32::from_rgb(0xf8, 0xcf, 0x6e) } else { p.accent };
    ui.painter().rect_filled(rect, 8.0, fill);
    let mut x = rect.left() + 12.0;
    if let Some(n) = icon_name {
        paint_icon(ui, n, Rect::from_center_size(pos2(x + 7.5, rect.center().y), vec2(15.0, 15.0)), p.accent_ink);
        x += 22.0;
    }
    ui.painter().galley(pos2(x, rect.center().y - galley.size().y / 2.0), galley, p.accent_ink);
    resp
}

/// five stars; returns the clicked value
pub fn stars(ui: &mut Ui, value: u8, size: f32) -> Option<u8> {
    let p = theme::pal(ui.ctx());
    let mut out = None;
    ui.horizontal(|ui| {
        ui.spacing_mut().item_spacing.x = 1.0;
        for n in 1..=5u8 {
            let (rect, resp) = ui.allocate_exact_size(vec2(size + 4.0, size + 4.0), Sense::click());
            let c = if n <= value { p.accent } else if resp.hovered() { p.muted } else { p.faint };
            ui.painter().text(rect.center(), Align2::CENTER_CENTER, "★", FontId::proportional(size), c);
            if resp.clicked() {
                out = Some(n);
            }
        }
    });
    out
}

/// the develop slider (`RangeTrack`): no bubble
pub fn range_track(ui: &mut Ui, value: &mut f64, min: f64, max: f64, origin: f64, grad: Option<[Color32; 2]>) -> Response {
    range_track_b(ui, value, min, max, origin, grad, None)
}

/// App.jsx RangeTrack: a 22px track; the line full width (4px, 6px on
/// hover/drag; a gradient line at .85 opacity), the fill between the thumb
/// and `origin` (to the line's end at the scale's ends), a mid tick at an
/// inner origin, a 14px thumb (×1.12 on hover, ×1.22 with an accent halo
/// while dragged) and the value bubble above it while dragged
pub fn range_track_b(ui: &mut Ui, value: &mut f64, min: f64, max: f64, origin: f64, grad: Option<[Color32; 2]>, bubble: Option<String>) -> Response {
    let p = theme::pal(ui.ctx());
    let w = ui.available_width();
    let h = 22f32.min(ui.available_height().max(14.0));
    let (rect, mut resp) = ui.allocate_exact_size(vec2(w, h), Sense::click_and_drag());
    let span = (max - min).max(1e-9);
    if let Some(pos) = resp.interact_pointer_pos() {
        if resp.dragged() || resp.clicked() || resp.drag_started() {
            let t = ((pos.x - rect.left() - 7.0) / (rect.width() - 14.0)).clamp(0.0, 1.0) as f64;
            let v = (min + t * span).round();
            if v != *value {
                *value = v;
                resp.mark_changed();
            }
        }
    }
    let active = resp.dragged() || resp.is_pointer_button_down_on();
    let hot = active || resp.hovered();
    let y = rect.center().y;
    let pv = ((*value - min) / span).clamp(0.0, 1.0) as f32;
    let o = ((origin - min) / span).clamp(0.0, 1.0) as f32;
    let at = |t: f32| rect.left() + 7.0 + (rect.width() - 14.0) * t;
    let painter = ui.painter();
    let lh = if hot { 3.0 } else { 2.0 };
    let line = Rect::from_min_max(pos2(rect.left(), y - lh), pos2(rect.right(), y + lh));
    match grad {
        Some([a, b]) => {
            let k = if hot { 1.0 } else { 0.85 };
            let (a, b) = (a.gamma_multiply(k), b.gamma_multiply(k));
            // rounded ends: caps in the end colors, a gradient between
            painter.circle_filled(pos2(line.left() + lh, y), lh, a);
            painter.circle_filled(pos2(line.right() - lh, y), lh, b);
            let inner = line.shrink2(vec2(lh, 0.0));
            let mut mesh = egui::Mesh::default();
            mesh.colored_vertex(inner.left_top(), a);
            mesh.colored_vertex(inner.right_top(), b);
            mesh.colored_vertex(inner.right_bottom(), b);
            mesh.colored_vertex(inner.left_bottom(), a);
            mesh.add_triangle(0, 1, 2);
            mesh.add_triangle(0, 2, 3);
            painter.add(mesh);
        }
        None => {
            painter.rect_filled(line, lh, p.track);
            let (lo, hi) = (pv.min(o), pv.max(o));
            let x0 = if lo > 0.0 { at(lo) } else { rect.left() };
            let x1 = if hi < 1.0 { at(hi) } else { rect.right() };
            if x1 - x0 > 0.5 {
                painter.rect_filled(Rect::from_min_max(pos2(x0, y - lh), pos2(x1, y + lh)), lh, p.accent);
            }
        }
    }
    if o > 0.0 && o < 1.0 {
        let c = if grad.is_some() { p.surface.gamma_multiply(0.9) } else { p.faint.gamma_multiply(0.55) };
        painter.rect_filled(Rect::from_center_size(pos2(at(o), y), vec2(2.0, 10.0)), 1.0, c);
    }
    let c = pos2(at(pv), y);
    let r = 7.0 * if active { 1.22 } else if hot { 1.12 } else { 1.0 };
    if active {
        painter.circle_filled(c, r + 6.0, p.accent_soft);
    }
    painter.circle_filled(c + vec2(0.0, 1.0), r + 1.5, Color32::from_black_alpha(45));
    painter.circle(c, r, p.thumb, Stroke::new(1.0, p.thumb_ring));
    if let (Some(text), true) = (bubble, active) {
        let g = painter.layout_no_wrap(text, theme::font(11.5, theme::W_650), p.tip_text);
        let bw = (g.size().x + 14.0).max(30.0);
        let br = Rect::from_min_size(pos2(c.x - bw / 2.0, rect.bottom() - 21.0 - 22.0), vec2(bw, 22.0));
        let fg = ui.ctx().layer_painter(egui::LayerId::new(egui::Order::Tooltip, egui::Id::new("bubble")));
        fg.add(egui::epaint::Shadow { offset: [0, 6], blur: 16, spread: 0, color: Color32::from_black_alpha(77) }.as_shape(br, CornerRadius::same(7)));
        fg.rect_filled(br, 7.0, p.tip_bg);
        let tip = [pos2(br.center().x - 4.0, br.bottom() - 0.5), pos2(br.center().x + 4.0, br.bottom() - 0.5), pos2(br.center().x, br.bottom() + 4.0)];
        fg.add(egui::Shape::convex_polygon(tip.to_vec(), p.tip_bg, Stroke::NONE));
        fg.galley(br.center() - g.size() / 2.0, g, p.tip_text);
    }
    resp
}

/// a floating "glass" panel (tool rail, HUD)
pub fn glass(ui: &Ui, rect: Rect, radius: f32) {
    let p = theme::pal(ui.ctx());
    let painter = ui.painter();
    painter.add(egui::epaint::Shadow { offset: [0, 12], blur: 34, spread: 0, color: Color32::from_black_alpha(110) }.as_shape(rect, CornerRadius::same(radius as u8)));
    painter.rect(rect, radius, p.glass, Stroke::new(1.0, p.glass_stroke), StrokeKind::Inside);
}

/// `.badge`: small uppercase label on a dark translucent pill
pub fn badge(ui: &Ui, anchor: egui::Pos2, align: Align2, text: &str, color: Color32) -> Rect {
    // 9px, 600, uppercase, letter-spacing .08em
    let galley = spaced(ui, &text.to_uppercase(), theme::font(9.0, theme::W_SEMIBOLD), color, 0.72);
    let size = galley.size() + vec2(12.0, 6.0);
    let rect = align.anchor_size(anchor, size);
    ui.painter().rect_filled(rect, 5.0, Color32::from_black_alpha(140));
    ui.painter().galley(rect.min + vec2(6.0, 3.0), galley, color);
    rect
}

pub fn pal(ui: &Ui) -> Pal {
    theme::pal(ui.ctx())
}

/// an unstyled Chromium `<input type="range">` on macOS (the library's
/// thumbnail-size slider has no CSS of its own): an 8px light track with a
/// gray border, the blue fill up to a 15px blue thumb
pub fn native_range(ui: &mut Ui, value: &mut f64, min: f64, max: f64, width: f32) -> Response {
    let (rect, mut resp) = ui.allocate_exact_size(vec2(width, 22.0), Sense::click_and_drag());
    let r = 7.5;
    let span = (max - min).max(1e-9);
    if let Some(pos) = resp.interact_pointer_pos() {
        if resp.dragged() || resp.clicked() || resp.drag_started() {
            let t = ((pos.x - rect.left() - r) / (rect.width() - 2.0 * r)).clamp(0.0, 1.0) as f64;
            let v = (min + t * span).round();
            if v != *value {
                *value = v;
                resp.mark_changed();
            }
        }
    }
    let blue = Color32::from_rgb(50, 115, 246);
    let blue_edge = Color32::from_rgb(98, 126, 182);
    let track = Rect::from_center_size(rect.center(), vec2(rect.width(), 8.0));
    let t = ((*value - min) / span).clamp(0.0, 1.0) as f32;
    let cx = rect.left() + r + t * (rect.width() - 2.0 * r);
    let painter = ui.painter();
    painter.rect(track, 4.0, Color32::from_rgb(239, 239, 239), Stroke::new(1.0, Color32::from_rgb(178, 178, 178)), StrokeKind::Inside);
    let fill = Rect::from_min_max(track.min, pos2(cx, track.max.y));
    painter.rect(fill, 4.0, blue, Stroke::new(1.0, blue_edge), StrokeKind::Inside);
    let thumb = if resp.is_pointer_button_down_on() { Color32::from_rgb(38, 96, 214) } else if resp.hovered() { Color32::from_rgb(44, 106, 232) } else { blue };
    painter.circle_filled(pos2(cx, rect.center().y), r, thumb);
    resp
}
