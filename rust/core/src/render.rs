//! A photo with its edits applied — the Rust twin of App.jsx's bakePreview:
//! rotate by `theta` about the image center, take the `cw×ch` crop whose
//! center sits `(qcx, qcy)` from the image center (both in ORIGINAL-image px,
//! the EXIF-oriented, pre-rotate frame), then color. Retouching (stamp, red
//! eye) runs first, on the uncropped image in that same frame — the order
//! the Electron export uses.

use crate::color::{self, Adjust};
use image::RgbImage;
use serde::Deserialize;

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct Edits {
    pub theta: f64,
    pub qcx: f64,
    pub qcy: f64,
    pub cw: f64,
    pub ch: f64,
    pub adjust: Option<Adjust>,
    pub stamp: Option<Vec<crate::stamp::Stroke>>,
    /// photos saved before the heal → clone-stamp rename
    pub heal: Option<Vec<crate::stamp::Stroke>>,
    pub redeye: Option<Vec<crate::stamp::RedEye>>,
}

impl Edits {
    pub fn has_retouch(&self) -> bool {
        self.strokes().is_some_and(|s| !s.is_empty()) || self.redeye.as_ref().is_some_and(|r| !r.is_empty())
    }
    fn strokes(&self) -> Option<&Vec<crate::stamp::Stroke>> {
        self.stamp.as_ref().or(self.heal.as_ref())
    }
}

impl Edits {
    pub fn from_json(v: Option<&serde_json::Value>) -> Option<Edits> {
        let v = v?;
        if !v.is_object() || v.as_object()?.is_empty() {
            return None;
        }
        serde_json::from_value(v.clone()).ok()
    }
}

/// `src`: the photo (EXIF-oriented) at any scale — the proxy, usually.
/// `orig_w/orig_h`: the original's size, the frame the edits are stored in.
/// `max_dim`: cap on the output's long edge.
pub fn render(src: &RgbImage, orig_w: f64, orig_h: f64, edits: Option<&Edits>, max_dim: Option<u32>) -> RgbImage {
    render_inner(src, orig_w, orig_h, edits, max_dim, true)
}

fn render_inner(src: &RgbImage, orig_w: f64, orig_h: f64, edits: Option<&Edits>, max_dim: Option<u32>, with_color: bool) -> RgbImage {
    let s0 = src.width() as f64 / orig_w; // src px per original px
    let retouched;
    let src = match edits {
        Some(e) if e.has_retouch() => {
            let mut b = src.clone();
            let (w, h) = (b.width() as usize, b.height() as usize);
            if let Some(st) = e.strokes() {
                let scaled: Vec<_> = st.iter().map(|s| s.scaled(s0)).collect();
                crate::stamp::apply(&mut b, w, h, 3, &scaled);
            }
            if let Some(r) = &e.redeye {
                crate::stamp::apply_red_eye(&mut b, w, h, 3, r, s0);
            }
            retouched = b;
            &retouched
        }
        _ => src,
    };
    let e = match edits {
        Some(e) if e.cw > 0.0 && e.ch > 0.0 => e.clone(),
        _ => Edits { cw: orig_w, ch: orig_h, ..edits.cloned().unwrap_or_default() },
    };
    let (mut out_w, mut out_h) = (e.cw * s0, e.ch * s0);
    if let Some(m) = max_dim {
        let cap = m as f64 / out_w.max(out_h);
        if cap < 1.0 {
            out_w *= cap;
            out_h *= cap;
        }
    }
    let (ow, oh) = ((out_w.round() as u32).max(1), (out_h.round() as u32).max(1));
    let s = ow as f64 / e.cw; // output px per original px

    let identity = e.theta.abs() < 1e-9 && (e.cw - orig_w).abs() < 0.5 && (e.ch - orig_h).abs() < 0.5 && e.qcx.abs() < 0.5 && e.qcy.abs() < 0.5;
    let mut out = if identity && ow == src.width() && oh == src.height() {
        src.clone()
    } else {
        let mut out = RgbImage::new(ow, oh);
        let (sin, cos) = e.theta.to_radians().sin_cos();
        let (sw, sh) = (src.width() as usize, src.height() as usize);
        let raw = src.as_raw();
        let k = s0 / s; // output px → src px
        crate::par_rows(&mut out, ow as usize * 3, |y, row| {
            for x in 0..ow as usize {
                // output offset from its center, in output px
                let ox = x as f64 + 0.5 - ow as f64 / 2.0;
                let oy = y as f64 + 0.5 - oh as f64 / 2.0;
                // R(−θ)·o, scaled to src px, + the crop center, from src center
                let px = (cos * ox + sin * oy) * k + e.qcx * s0 + sw as f64 / 2.0;
                let py = (-sin * ox + cos * oy) * k + e.qcy * s0 + sh as f64 / 2.0;
                let rgb = sample(raw, sw, sh, px - 0.5, py - 0.5, k);
                row[x * 3..x * 3 + 3].copy_from_slice(&rgb);
            }
        });
        out
    };
    if let (Some(a), true) = (&e.adjust, with_color) {
        let (w, h) = (out.width() as usize, out.height() as usize);
        color::apply(&mut out, w, h, 3, a, s, orig_w.hypot(orig_h));
    }
    out
}

/// everything but color: the editor's base, which the color sliders then
/// work on (with guides computed once, see color::apply_with)
pub fn render_base(src: &RgbImage, orig_w: f64, orig_h: f64, edits: Option<&Edits>, max_dim: Option<u32>) -> RgbImage {
    render_inner(src, orig_w, orig_h, edits, max_dim, false)
}

/// bilinear when magnifying or close to 1:1; an area average (box over the
/// footprint) when shrinking a lot, like the canvas's high-quality smoothing
fn sample(raw: &[u8], w: usize, h: usize, fx: f64, fy: f64, footprint: f64) -> [u8; 3] {
    if fx < -0.5 || fy < -0.5 || fx > w as f64 - 0.5 || fy > h as f64 - 0.5 {
        return [0, 0, 0];
    }
    if footprint > 1.6 {
        let r = footprint / 2.0;
        let (x0, x1) = (((fx - r + 0.5).floor().max(0.0)) as usize, ((fx + r + 0.5).ceil() as usize).min(w));
        let (y0, y1) = (((fy - r + 0.5).floor().max(0.0)) as usize, ((fy + r + 0.5).ceil() as usize).min(h));
        let mut acc = [0u32; 3];
        let mut n = 0u32;
        for yy in y0..y1.max(y0 + 1).min(h) {
            for xx in x0..x1.max(x0 + 1).min(w) {
                let o = (yy * w + xx) * 3;
                acc[0] += raw[o] as u32;
                acc[1] += raw[o + 1] as u32;
                acc[2] += raw[o + 2] as u32;
                n += 1;
            }
        }
        let n = n.max(1);
        return [(acc[0] / n) as u8, (acc[1] / n) as u8, (acc[2] / n) as u8];
    }
    let x = fx.clamp(0.0, (w - 1) as f64);
    let y = fy.clamp(0.0, (h - 1) as f64);
    let (x0, y0) = (x.floor() as usize, y.floor() as usize);
    let (x1, y1) = ((x0 + 1).min(w - 1), (y0 + 1).min(h - 1));
    let (tx, ty) = (x - x0 as f64, y - y0 as f64);
    let p = |xx: usize, yy: usize, c: usize| raw[(yy * w + xx) * 3 + c] as f64;
    [0, 1, 2].map(|c| {
        let top = p(x0, y0, c) + (p(x1, y0, c) - p(x0, y0, c)) * tx;
        let bot = p(x0, y1, c) + (p(x1, y1, c) - p(x0, y1, c)) * tx;
        (top + (bot - top) * ty).round().clamp(0.0, 255.0) as u8
    })
}

/// just the retouching (strokes, red eye) on `src` — the photo at any
/// scale, in the original's frame — or None when there's none
pub fn retouch(src: &RgbImage, orig_w: f64, edits: Option<&Edits>) -> Option<RgbImage> {
    let e = edits.filter(|e| e.has_retouch())?;
    let s0 = src.width() as f64 / orig_w;
    let mut b = src.clone();
    let (w, h) = (b.width() as usize, b.height() as usize);
    if let Some(st) = e.strokes() {
        let scaled: Vec<_> = st.iter().map(|s| s.scaled(s0)).collect();
        crate::stamp::apply(&mut b, w, h, 3, &scaled);
    }
    if let Some(r) = &e.redeye {
        crate::stamp::apply_red_eye(&mut b, w, h, 3, r, s0);
    }
    Some(b)
}

/// rotate + crop (+ the max_dim cap) of an already retouched image, no color
pub fn geometry(retouched: &RgbImage, orig_w: f64, orig_h: f64, edits: Option<&Edits>, max_dim: Option<u32>) -> RgbImage {
    let bare = edits.map(|e| Edits { stamp: None, heal: None, redeye: None, ..e.clone() });
    render_inner(retouched, orig_w, orig_h, bare.as_ref(), max_dim, false)
}
