//! The stage's zoom rules, from App.jsx's Editor: wheel/pinch zoom about
//! the cursor between "fit" and 20× fit (reaching the floor snaps to the
//! centered fit), double-click = zoom to fit (a FLIP animation, 260–460 ms,
//! cubic-bezier(.22,.85,.32,1); a jump over 8× just snaps).

use eframe::egui;

/// the wheel/pinch factor of this frame (1 = none). Chromium's wheel:
/// exp(−deltaY·0.0024); a trackpad pinch arrives as its own zoom gesture
pub fn wheel_factor(ui: &egui::Ui) -> f32 {
    ui.input(|i| {
        // raw wheel events, not egui's smoothed scroll: Electron zooms per
        // event, unanimated. egui's +y moves content down = Chromium's −deltaY.
        // ⌘/Ctrl+wheel and pinch reach us as zoom_delta instead.
        let mut dy = 0.0;
        for e in &i.raw.events {
            if let egui::Event::MouseWheel { unit, delta, modifiers, .. } = e {
                if modifiers.command || modifiers.ctrl {
                    continue;
                }
                dy += match unit {
                    egui::MouseWheelUnit::Point => delta.y,
                    egui::MouseWheelUnit::Line => delta.y * 40.0,
                    egui::MouseWheelUnit::Page => delta.y * 800.0,
                };
            }
        }
        (dy * 0.0024).exp() * i.zoom_delta()
    })
}

/// k (screen px per image px) after a zoom step: between min(k, fit) and
/// max(k, 20·fit)
pub fn clamp_k(k: f32, factor: f32, k_fit: f32) -> f32 {
    let lo = k.min(k_fit);
    let hi = k.max(k_fit * 20.0);
    (k * factor).clamp(lo, hi)
}

const FLIP_MAX_JUMP: f32 = 8.0;

/// a refit animation from `from` (zoom, pan) to fit
#[derive(Clone, Copy)]
pub struct Flip {
    pub zoom0: f32,
    pub pan0: egui::Vec2,
    pub start: f64,
    pub dur: f64,
}

impl Flip {
    /// None when the jump is too big to animate (or nothing moves)
    pub fn new(zoom0: f32, pan0: egui::Vec2, now: f64) -> Option<Flip> {
        let jump = zoom0.max(1.0 / zoom0.max(1e-6));
        if (zoom0 - 1.0).abs() < 1e-4 && pan0.length() < 0.5 || jump > FLIP_MAX_JUMP {
            return None;
        }
        let dur = (260.0 + (jump as f64).log2() * 55.0).clamp(260.0, 460.0) / 1000.0;
        Some(Flip { zoom0, pan0, start: now, dur })
    }
    /// (zoom, pan, done) at `now`
    pub fn at(&self, now: f64) -> (f32, egui::Vec2, bool) {
        let t = ((now - self.start) / self.dur).clamp(0.0, 1.0);
        let e = cubic_bezier(0.22, 0.85, 0.32, 1.0, t) as f32;
        // CSS animates the transform's scale linearly in the eased time
        (self.zoom0 + (1.0 - self.zoom0) * e, self.pan0 * (1.0 - e), t >= 1.0)
    }
}

/// CSS cubic-bezier timing: y at time x
pub fn cubic_bezier(x1: f64, y1: f64, x2: f64, y2: f64, x: f64) -> f64 {
    let bx = |t: f64| 3.0 * (1.0 - t) * (1.0 - t) * t * x1 + 3.0 * (1.0 - t) * t * t * x2 + t * t * t;
    let by = |t: f64| 3.0 * (1.0 - t) * (1.0 - t) * t * y1 + 3.0 * (1.0 - t) * t * t * y2 + t * t * t;
    let (mut lo, mut hi) = (0.0, 1.0);
    for _ in 0..40 {
        let mid = (lo + hi) / 2.0;
        if bx(mid) < x { lo = mid } else { hi = mid }
    }
    by((lo + hi) / 2.0)
}
