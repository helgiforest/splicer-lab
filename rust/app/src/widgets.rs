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
icons!(sparkle, back, check, close, compare, done, export, flip, folder, level, moon, photos, reset, rotateLeft, rotateRight, select, sort, sun, tool_clone, tool_crop, tool_heal, tool_level, tool_redeye, tool_remove, tool_wb, upload);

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
    // .btn: transition background/border .15s
    let h = crate::anim::t(ui.ctx(), resp.id.with("h"), resp.hovered(), 0.15);
    let a = crate::anim::t(ui.ctx(), resp.id.with("a"), active, 0.15);
    if h > 0.0 {
        ui.painter().rect_filled(rect, 8.0, crate::anim::fade(p.raised, h));
    }
    if a > 0.0 {
        ui.painter().rect_stroke(rect, 8.0, Stroke::new(1.0, crate::anim::fade(p.accent, a)), StrokeKind::Inside);
    }
    let c = crate::anim::mix(crate::anim::mix(p.muted, p.text, h), p.accent, a);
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
    let h = crate::anim::t(ui.ctx(), resp.id.with("h"), resp.hovered(), 0.15);
    let fill = crate::anim::mix(p.accent, Color32::from_rgb(0xf8, 0xcf, 0x6e), h);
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
    let active_now = resp.dragged() || resp.is_pointer_button_down_on();
    let hot_now = active_now || resp.hovered();
    // .track transitions: line height/thumb .14s, bubble .12s
    let hot_t = crate::anim::t(ui.ctx(), resp.id.with("hot"), hot_now, 0.14);
    let act_t = crate::anim::t(ui.ctx(), resp.id.with("act"), active_now, 0.14);
    let bub_t = crate::anim::t(ui.ctx(), resp.id.with("bub"), active_now, 0.12);
    let (active, hot) = (active_now, hot_now);
    let _ = (active, hot);
    let y = rect.center().y;
    let pv = ((*value - min) / span).clamp(0.0, 1.0) as f32;
    let o = ((origin - min) / span).clamp(0.0, 1.0) as f32;
    let at = |t: f32| rect.left() + 7.0 + (rect.width() - 14.0) * t;
    let painter = ui.painter();
    let lh = 2.0 + hot_t;
    let line = Rect::from_min_max(pos2(rect.left(), y - lh), pos2(rect.right(), y + lh));
    match grad {
        Some([a, b]) => {
            let k = 0.85 + 0.15 * hot_t;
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
    // ×1.12 hovered, ×1.22 dragged, with the accent halo fading in
    let r = 7.0 * (1.0 + 0.12 * hot_t + 0.10 * act_t);
    if act_t > 0.0 {
        painter.circle_filled(c, r + 6.0 * act_t, crate::anim::fade(p.accent_soft, act_t));
    }
    // .thumb box-shadow: 0 1px 4px rgba(0,0,0,.3) (sizes snapped to ½pt so
    // the hover/drag growth reuses a few cached shadows)
    let rs = (r * 2.0).round() / 2.0;
    crate::shadow::paint(painter, Rect::from_center_size(c, vec2(rs * 2.0, rs * 2.0)), rs, &[crate::shadow::layer(0.0, 1.0, 4.0, [0, 0, 0, 77])]);
    painter.circle(c, r, p.thumb, Stroke::new(1.0, p.thumb_ring));
    if let (Some(text), true) = (bubble, bub_t > 0.0) {
        let g = painter.layout_no_wrap(text, theme::font(11.5, theme::W_650), p.tip_text);
        let bw = (g.size().x + 14.0).max(30.0);
        // translate(-50%, 4px) scale(.9) → none, opacity 0 → 1
        let sc = 0.9 + 0.1 * bub_t;
        let br = Rect::from_center_size(pos2(c.x, rect.bottom() - 21.0 - 11.0 + 4.0 * (1.0 - bub_t)), vec2(bw, 22.0) * sc);
        let fg = ui.ctx().layer_painter(egui::LayerId::new(egui::Order::Tooltip, egui::Id::new("bubble")));
        crate::shadow::paint_alpha(&fg, Rect::from_center_size(br.center(), vec2(bw, 22.0)), 7.0, &crate::shadow::BUBBLE, bub_t);
        let bg = crate::anim::fade(p.tip_bg, bub_t);
        fg.rect_filled(br, 7.0, bg);
        let tip = [pos2(br.center().x - 4.0, br.bottom() - 0.5), pos2(br.center().x + 4.0, br.bottom() - 0.5), pos2(br.center().x, br.bottom() + 4.0)];
        fg.add(egui::Shape::convex_polygon(tip.to_vec(), bg, Stroke::NONE));
        fg.galley(br.center() - g.size() / 2.0, g, crate::anim::fade(p.tip_text, bub_t));
    }
    resp
}

/// a floating "glass" panel (tool rail, HUD)
pub fn glass(ui: &Ui, rect: Rect, radius: f32) {
    let p = theme::pal(ui.ctx());
    let painter = ui.painter();
    // .glass: var(--glass-shadow) (outside only, like CSS), the translucent
    // fill, a 1px --glass-stroke border and the inset 0 1px 0 --glass-hi line
    crate::shadow::paint(painter, rect, radius, &crate::shadow::glass(p.dark));
    painter.rect(rect, radius, p.glass, Stroke::new(1.0, p.glass_stroke), StrokeKind::Inside);
    painter.hline(rect.left() + radius..=rect.right() - radius, rect.top() + 1.5, Stroke::new(1.0, p.glass_hi));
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
