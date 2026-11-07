//! CSS `box-shadow` for egui: a real Gaussian blur of the rounded rect
//! (σ = blur / 2, like browsers), drawn only OUTSIDE the element's box as CSS
//! does — egui's own Shadow is a linear feather that shows mesh streaks on
//! small rounded shapes and darkens a translucent panel from underneath.
//! Each (size, radius, shadows) combination is rendered once to a texture.

use eframe::egui::{self, Color32, Rect, TextureHandle, TextureOptions};
use std::collections::HashMap;
use std::sync::Mutex;

/// one `offset-x offset-y blur spread color` layer
#[derive(Clone, Copy)]
pub struct Layer {
    pub dx: f32,
    pub dy: f32,
    pub blur: f32,
    pub spread: f32,
    pub color: Color32,
}

pub const fn layer(dx: f32, dy: f32, blur: f32, rgba: [u8; 4]) -> Layer {
    Layer { dx, dy, blur, spread: 0.0, color: Color32::from_rgba_premultiplied(rgba[0], rgba[1], rgba[2], rgba[3]) }
}

static CACHE: Mutex<Option<HashMap<String, TextureHandle>>> = Mutex::new(None);

/// complementary error function (Abramowitz–Stegun 7.1.26, |ε| < 1.5e-7)
fn erfc(x: f32) -> f32 {
    let z = x.abs();
    let t = 1.0 / (1.0 + 0.327_591_1 * z);
    let y = t * (0.254_829_6 + t * (-0.284_496_7 + t * (1.421_413_7 + t * (-1.453_152 + t * 1.061_405_4)))) * (-z * z).exp();
    if x >= 0.0 { y } else { 2.0 - y }
}

/// signed distance from `p` to a rounded rect centered at the origin
fn sd_round_rect(px: f32, py: f32, hw: f32, hh: f32, r: f32) -> f32 {
    let r = r.min(hw).min(hh).max(0.0);
    let qx = px.abs() - (hw - r);
    let qy = py.abs() - (hh - r);
    let ox = qx.max(0.0);
    let oy = qy.max(0.0);
    (ox * ox + oy * oy).sqrt() + qx.max(qy).min(0.0) - r
}

/// paints `layers` around `rect` (radius `radius`), under whatever is drawn next
pub fn paint(painter: &egui::Painter, rect: Rect, radius: f32, layers: &[Layer]) {
    paint_alpha(painter, rect, radius, layers, 1.0);
}

/// the same, faded to `alpha` (an element fading in or out)
pub fn paint_alpha(painter: &egui::Painter, rect: Rect, radius: f32, layers: &[Layer], alpha: f32) {
    painter.add(shape(painter.ctx(), rect, radius, layers, alpha));
}

/// the shadow as a shape — to put under a Frame drawn afterwards
/// (`let i = painter.add(Shape::Noop); …; painter.set(i, shape(…))`)
pub fn shape(ctx: &egui::Context, rect: Rect, radius: f32, layers: &[Layer], alpha: f32) -> egui::Shape {
    if layers.is_empty() || rect.width() < 1.0 || rect.height() < 1.0 {
        return egui::Shape::Noop;
    }
    let ppp = ctx.pixels_per_point();
    // how far the shadow reaches past the box
    let reach = layers.iter().map(|l| l.blur * 1.5 + l.spread.max(0.0) + l.dx.abs().max(l.dy.abs())).fold(0.0f32, f32::max).ceil() + 1.0;
    let (w, h) = (rect.width().round(), rect.height().round());
    let key = format!(
        "{w}x{h}r{radius}@{ppp}|{}",
        layers.iter().map(|l| format!("{},{},{},{},{:?}", l.dx, l.dy, l.blur, l.spread, l.color.to_array())).collect::<Vec<_>>().join(";")
    );
    let tex = {
        let mut g = CACHE.lock().unwrap();
        let cache = g.get_or_insert_with(HashMap::new);
        if let Some(t) = cache.get(&key) {
            t.clone()
        } else {
            let t = render(ctx, &key, w, h, radius, layers, reach, ppp);
            if cache.len() > 96 {
                cache.clear();
            }
            cache.insert(key, t.clone());
            t
        }
    };
    let area = Rect::from_center_size(rect.center(), egui::vec2(w + 2.0 * reach, h + 2.0 * reach));
    egui::Shape::image(tex.id(), area, Rect::from_min_max(egui::pos2(0.0, 0.0), egui::pos2(1.0, 1.0)), Color32::WHITE.gamma_multiply(alpha.clamp(0.0, 1.0)))
}

fn render(ctx: &egui::Context, key: &str, w: f32, h: f32, radius: f32, layers: &[Layer], reach: f32, ppp: f32) -> TextureHandle {
    // a pixel grid at the display's density, so the clip edge stays crisp
    let tw = ((w + 2.0 * reach) * ppp).ceil() as usize;
    let th = ((h + 2.0 * reach) * ppp).ceil() as usize;
    let (cx, cy) = ((w + 2.0 * reach) / 2.0, (h + 2.0 * reach) / 2.0);
    let mut px = vec![0u8; tw * th * 4];
    for y in 0..th {
        for x in 0..tw {
            let (fx, fy) = ((x as f32 + 0.5) / ppp - cx, (y as f32 + 0.5) / ppp - cy);
            // CSS clips the shadow to outside the border box
            let d_box = sd_round_rect(fx, fy, w / 2.0, h / 2.0, radius);
            let outside = (d_box * ppp + 0.5).clamp(0.0, 1.0);
            if outside <= 0.0 {
                continue;
            }
            // layers composite over each other (the first on top)
            let (mut r, mut g, mut b, mut a) = (0.0f32, 0.0f32, 0.0f32, 0.0f32);
            for l in layers.iter().rev() {
                let sigma = (l.blur / 2.0).max(0.01);
                let d = sd_round_rect(fx - l.dx, fy - l.dy, w / 2.0 + l.spread, h / 2.0 + l.spread, (radius + l.spread).max(0.0));
                let cov = 0.5 * erfc(d / (sigma * std::f32::consts::SQRT_2));
                let [lr, lg, lb, la] = l.color.to_srgba_unmultiplied().map(|v| v as f32 / 255.0);
                let la = la * cov;
                // premultiplied "over"
                r = lr * la + r * (1.0 - la);
                g = lg * la + g * (1.0 - la);
                b = lb * la + b * (1.0 - la);
                a = la + a * (1.0 - la);
            }
            let a = a * outside;
            let o = (y * tw + x) * 4;
            let un = |c: f32| if a > 0.0 { (c * outside / a * 255.0).round().clamp(0.0, 255.0) as u8 } else { 0 };
            px[o] = un(r);
            px[o + 1] = un(g);
            px[o + 2] = un(b);
            px[o + 3] = (a * 255.0).round() as u8;
        }
    }
    let img = egui::ColorImage::from_rgba_unmultiplied([tw, th], &px);
    ctx.load_texture(format!("shadow:{key}"), img, TextureOptions::LINEAR)
}

// ---- the App.jsx shadows

/// --glass-shadow (dark): 0 12px 34px rgba(0,0,0,.45), 0 1px 2px rgba(0,0,0,.35)
pub fn glass(dark: bool) -> [Layer; 2] {
    if dark {
        [layer(0.0, 12.0, 34.0, [0, 0, 0, 115]), layer(0.0, 1.0, 2.0, [0, 0, 0, 89])]
    } else {
        // 0 12px 34px rgba(30,34,45,.16), 0 1px 2px rgba(30,34,45,.10)
        [Layer { dx: 0.0, dy: 12.0, blur: 34.0, spread: 0.0, color: Color32::from_rgba_unmultiplied(30, 34, 45, 41) }, Layer { dx: 0.0, dy: 1.0, blur: 2.0, spread: 0.0, color: Color32::from_rgba_unmultiplied(30, 34, 45, 26) }]
    }
}
/// .toast: 0 10px 30px rgba(0,0,0,.45)
pub const TOAST: [Layer; 1] = [layer(0.0, 10.0, 30.0, [0, 0, 0, 115])];
/// .ctxmenu: 0 16px 48px rgba(0,0,0,.45)
pub const MENU: [Layer; 1] = [layer(0.0, 16.0, 48.0, [0, 0, 0, 115])];
/// .dialog: 0 24px 60px rgba(0,0,0,.5)
pub const DIALOG: [Layer; 1] = [layer(0.0, 24.0, 60.0, [0, 0, 0, 128])];
/// .track .bubble: 0 6px 16px rgba(0,0,0,.3)
pub const BUBBLE: [Layer; 1] = [layer(0.0, 6.0, 16.0, [0, 0, 0, 77])];
