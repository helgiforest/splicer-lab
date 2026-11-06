//! The Electron app's design tokens (src/App.jsx `:root`), dark theme.

use eframe::egui::{self, Color32, CornerRadius, Stroke, Visuals};

pub const BG: Color32 = Color32::from_rgb(0x0B, 0x0C, 0x0F);
pub const SURFACE: Color32 = Color32::from_rgb(0x14, 0x16, 0x1B);
pub const RAISED: Color32 = Color32::from_rgb(0x1C, 0x1F, 0x26);
pub const STROKE: Color32 = Color32::from_rgb(0x2A, 0x2E, 0x37);
pub const TEXT: Color32 = Color32::from_rgb(0xE9, 0xEB, 0xEF);
pub const MUTED: Color32 = Color32::from_rgb(0x8B, 0x90, 0x9C);
pub const FAINT: Color32 = Color32::from_rgb(0x5B, 0x60, 0x6C);
pub const ACCENT: Color32 = Color32::from_rgb(0xF3, 0xC3, 0x4F);
pub const HOVER: Color32 = Color32::from_rgb(0x23, 0x27, 0x33);
pub const CANVAS: Color32 = Color32::from_rgb(0x08, 0x09, 0x0B);

pub fn apply(ctx: &egui::Context) {
    let mut v = Visuals::dark();
    v.panel_fill = BG;
    v.window_fill = SURFACE;
    v.extreme_bg_color = CANVAS;
    v.faint_bg_color = SURFACE;
    v.override_text_color = Some(TEXT);
    v.selection.bg_fill = ACCENT.linear_multiply(0.25);
    v.selection.stroke = Stroke::new(1.0, ACCENT);
    v.hyperlink_color = ACCENT;
    let r = CornerRadius::same(6);
    for w in [&mut v.widgets.inactive, &mut v.widgets.hovered, &mut v.widgets.active, &mut v.widgets.noninteractive, &mut v.widgets.open] {
        w.corner_radius = r;
    }
    v.widgets.inactive.weak_bg_fill = RAISED;
    v.widgets.inactive.bg_fill = RAISED;
    v.widgets.hovered.weak_bg_fill = HOVER;
    v.widgets.hovered.bg_fill = HOVER;
    v.widgets.noninteractive.bg_stroke = Stroke::new(1.0, STROKE);
    ctx.set_visuals(v);
}
