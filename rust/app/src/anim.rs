//! CSS transitions for egui: a 0→1 value that follows a boolean over the
//! transition's duration on CSS `ease`, and color/number blends.

use eframe::egui::{self, Color32, Id};

/// CSS `ease` = cubic-bezier(.25,.1,.25,1)
fn ease(t: f32) -> f32 {
    crate::zoom::cubic_bezier(0.25, 0.1, 0.25, 1.0, t as f64) as f32
}

/// `transition: … <secs>` on a state that's on/off
pub fn t(ctx: &egui::Context, id: Id, on: bool, secs: f32) -> f32 {
    ctx.animate_bool_with_time_and_easing(id, on, secs, ease)
}

/// a color between `a` (t = 0) and `b` (t = 1)
pub fn mix(a: Color32, b: Color32, t: f32) -> Color32 {
    a.lerp_to_gamma(b, t.clamp(0.0, 1.0))
}

/// a background that fades in: `c` at t, transparent at 0
pub fn fade(c: Color32, t: f32) -> Color32 {
    c.gamma_multiply(t.clamp(0.0, 1.0))
}

/// a segmented button's background (`.seg`/`.hud-seg`/`.side-tabs`
/// buttons, transition background/color .12s): the "on" fill fading in,
/// the hover tint under it; returns how far the label is toward full text
pub fn seg_bg(ui: &egui::Ui, id: Id, rect: egui::Rect, radius: f32, on: bool, hovered: bool, on_fill: Color32, hover_fill: Option<Color32>) -> f32 {
    let ton = t(ui.ctx(), id.with("on"), on, 0.12);
    let th = t(ui.ctx(), id.with("hov"), hovered && !on, 0.12);
    if let Some(hf) = hover_fill {
        if th > 0.0 {
            ui.painter().rect_filled(rect, radius, fade(hf, th));
        }
    }
    if ton > 0.0 {
        // .hud-seg button[aria-pressed]: box-shadow 0 1px 3px rgba(0,0,0,.25)
        crate::shadow::paint_alpha(ui.painter(), rect, radius, &[crate::shadow::layer(0.0, 1.0, 3.0, [0, 0, 0, 64])], ton);
        ui.painter().rect_filled(rect, radius, fade(on_fill, ton));
    }
    ton.max(th)
}
