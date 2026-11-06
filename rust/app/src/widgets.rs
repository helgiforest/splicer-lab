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

/// `.btn.primary`
pub fn primary_button(ui: &mut Ui, icon_name: Option<&str>, label: &str) -> Response {
    let p = theme::pal(ui.ctx());
    let font = FontId::proportional(13.0);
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

/// the develop slider (`RangeTrack`): a thin track, the fill from `origin`
/// in accent (or a gradient track), a white thumb with a ring
pub fn range_track(ui: &mut Ui, value: &mut f64, min: f64, max: f64, origin: f64, grad: Option<[Color32; 2]>) -> Response {
    let p = theme::pal(ui.ctx());
    let w = ui.available_width();
    let (rect, mut resp) = ui.allocate_exact_size(vec2(w, 18.0), Sense::click_and_drag());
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
    let y = rect.center().y;
    let (x0, x1) = (rect.left() + 7.0, rect.right() - 7.0);
    let xv = |v: f64| x0 + ((v - min) / span) as f32 * (x1 - x0);
    let painter = ui.painter();
    let track = Rect::from_min_max(pos2(x0 - 1.0, y - 2.0), pos2(x1 + 1.0, y + 2.0));
    match grad {
        Some([a, b]) => {
            let mut mesh = egui::Mesh::default();
            mesh.colored_vertex(track.left_top(), a);
            mesh.colored_vertex(track.right_top(), b);
            mesh.colored_vertex(track.right_bottom(), b);
            mesh.colored_vertex(track.left_bottom(), a);
            mesh.add_triangle(0, 1, 2);
            mesh.add_triangle(0, 2, 3);
            painter.add(mesh);
        }
        None => {
            painter.rect_filled(track, 2.0, p.track);
            let (a, b) = (xv(origin.min(*value)), xv(origin.max(*value)));
            if b - a > 0.5 {
                painter.rect_filled(Rect::from_min_max(pos2(a, y - 2.0), pos2(b, y + 2.0)), 2.0, p.accent);
            }
        }
    }
    let c = pos2(xv(*value), y);
    painter.circle_filled(c + vec2(0.0, 1.0), 7.5, Color32::from_black_alpha(60));
    painter.circle(c, 7.0, p.thumb, Stroke::new(1.0, p.thumb_ring));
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
    let galley = ui.painter().layout_no_wrap(text.to_string(), FontId::proportional(9.5), color);
    let size = galley.size() + vec2(12.0, 6.0);
    let rect = align.anchor_size(anchor, size);
    ui.painter().rect_filled(rect, 5.0, Color32::from_black_alpha(140));
    ui.painter().galley(rect.min + vec2(6.0, 3.0), galley, color);
    rect
}

pub fn pal(ui: &Ui) -> Pal {
    theme::pal(ui.ctx())
}
