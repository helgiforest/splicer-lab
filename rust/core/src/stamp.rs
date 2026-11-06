//! Retouching strokes — a port of electron/stampTool.mjs: Clone (1:1 copy
//! from an offset), Heal (the same copy re-toned by a smooth correction
//! interpolated from the boundary) and Remove (content-aware fill, see
//! remove.rs), each with a dithered feather. Plus red-eye (redEyeTool.mjs).
//! Strokes are in the caller's buffer px.

use crate::jsnum::{imul, round, to_fixed, to_i32, num_str, clamped_u8};
use crate::remove::remove_fill;
use serde::Deserialize;

const REMOVE_EDGE_IN: f64 = 0.15;
const DEFAULT_FEATHER: f64 = 0.3;
const DEFAULT_OPACITY: f64 = 1.0;
const HEAL_RING_FRAC: f64 = 0.15;
const HEAL_RING_MIN: f64 = 2.0;
const HEAL_OUTLIER_K: f64 = 3.0;
const HEAL_OUTLIER_FLOOR: f64 = 0.02;
const HEAL_SWEEPS: usize = 30;
const HEAL_RING_SMOOTH: f64 = 0.5;

#[derive(Debug, Clone, Deserialize, Default)]
pub struct Point {
    pub x: f64,
    pub y: f64,
    #[serde(default)]
    pub dx: Option<f64>,
    #[serde(default)]
    pub dy: Option<f64>,
}

#[derive(Debug, Clone, Deserialize, Default)]
pub struct Stroke {
    #[serde(default)]
    pub points: Vec<Point>,
    #[serde(default)]
    pub radius: f64,
    #[serde(default)]
    pub dx: f64,
    #[serde(default)]
    pub dy: f64,
    #[serde(default)]
    pub feather: Option<f64>,
    #[serde(default)]
    pub opacity: Option<f64>,
    #[serde(default)]
    pub mode: Option<String>,
    // legacy single-dab form
    #[serde(default, rename = "dstX")]
    pub dst_x: Option<f64>,
    #[serde(default, rename = "dstY")]
    pub dst_y: Option<f64>,
    #[serde(default, rename = "srcX")]
    pub src_x: Option<f64>,
    #[serde(default, rename = "srcY")]
    pub src_y: Option<f64>,
}

/// `normalizeStamp`: drops unusable entries, upgrades the legacy form
pub fn normalize(stamp: &[Stroke]) -> Vec<Stroke> {
    let mut out = vec![];
    for e in stamp {
        if !e.points.is_empty() && e.radius > 0.0 {
            let mut s = e.clone();
            s.feather = Some(e.feather.filter(|v| v.is_finite()).unwrap_or(DEFAULT_FEATHER));
            s.opacity = Some(e.opacity.filter(|v| v.is_finite()).unwrap_or(DEFAULT_OPACITY));
            out.push(s);
        } else if let (Some(dx), Some(dy), Some(sx), Some(sy)) = (e.dst_x, e.dst_y, e.src_x, e.src_y) {
            if e.radius > 0.0 {
                out.push(Stroke { points: vec![Point { x: dx, y: dy, dx: None, dy: None }], radius: e.radius, dx: sx - dx, dy: sy - dy, feather: Some(DEFAULT_FEATHER), opacity: Some(DEFAULT_OPACITY), ..Default::default() });
            }
        }
    }
    out
}

impl Stroke {
    /// the same stroke in a buffer `k` times the size of the one it's stored for
    pub fn scaled(&self, k: f64) -> Stroke {
        let mut s = self.clone();
        s.radius *= k;
        s.dx *= k;
        s.dy *= k;
        for p in &mut s.points {
            p.x *= k;
            p.y *= k;
            p.dx = p.dx.map(|v| v * k);
            p.dy = p.dy.map(|v| v * k);
        }
        s
    }
}

fn smoothstep(e0: f64, e1: f64, x: f64) -> f64 {
    let t = ((x - e0) / (e1 - e0)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

fn dither_threshold(x: usize, y: usize) -> f64 {
    let mut h = to_i32(x as f64 * 374761393.0 + y as f64 * 668265263.0);
    h = imul(h ^ ((h as u32) >> 13) as i32, 1274126177);
    let h = (h ^ ((h as u32) >> 16) as i32) as u32;
    h as f64 / 4294967296.0
}

/// `Float32Array.from(arr).sort()` then the middle
fn median(arr: &[f32]) -> f64 {
    let mut s = arr.to_vec();
    s.sort_by(|a, b| a.total_cmp(b));
    let n = s.len();
    if n == 0 {
        0.0
    } else if n % 2 == 1 {
        s[(n - 1) / 2] as f64
    } else {
        0.5 * (s[n / 2 - 1] as f64 + s[n / 2] as f64)
    }
}

struct Best {
    key: usize,
    dist: f64,
    dx: f32,
    dy: f32,
}

#[allow(clippy::too_many_arguments)]
fn heal_source(best: &[Best], snap: &[f32], rx0: usize, ry0: usize, rw: usize, rh: usize, width: usize, outer: f64, ring_r: i64) -> impl Fn(usize) -> [u8; 3] {
    let (mut gx0, mut gy0, mut gx1, mut gy1) = (usize::MAX, usize::MAX, 0, 0);
    for b in best {
        let (x, y) = (b.key % width, b.key / width);
        gx0 = gx0.min(x);
        gx1 = gx1.max(x);
        gy0 = gy0.min(y);
        gy1 = gy1.max(y);
    }
    let (gw, gh) = (gx1 - gx0 + 1, gy1 - gy0 + 1);
    let n = gw * gh;
    let mut ty = vec![0u8; n];
    let mut sv = vec![0f32; n * 3];
    let mut d = vec![0f32; n * 3];
    let mut ring_idx: Vec<usize> = vec![];
    let snap_v = |x: usize, y: usize, c: usize| (snap[(y * rw + x) * 3 + c] as f64 / 255.0).sqrt();
    for b in best {
        let (x, y) = (b.key % width, b.key / width);
        let g = (y - gy0) * gw + (x - gx0);
        let sx = (round(x as f64 + b.dx as f64 - rx0 as f64)).clamp(0.0, (rw - 1) as f64) as usize;
        let sy = (round(y as f64 + b.dy as f64 - ry0 as f64)).clamp(0.0, (rh - 1) as f64) as usize;
        if b.dist <= outer {
            ty[g] = 1;
            for c in 0..3 {
                sv[g * 3 + c] = snap_v(sx, sy, c) as f32;
            }
        } else {
            ty[g] = 2;
            let (lx, ly) = (x - rx0, y - ry0);
            for c in 0..3 {
                d[g * 3 + c] = (snap_v(lx, ly, c) - snap_v(sx, sy, c)) as f32;
            }
            ring_idx.push(g);
        }
    }
    if ring_idx.len() >= 8 {
        for c in 0..3 {
            let vals: Vec<f32> = ring_idx.iter().map(|&g| d[g * 3 + c]).collect();
            let med = median(&vals);
            let dev: Vec<f32> = vals.iter().map(|&x| (x as f64 - med).abs() as f32).collect();
            let spread = (1.4826 * median(&dev)).max(HEAL_OUTLIER_FLOOR);
            for &g in &ring_idx {
                if (d[g * 3 + c] as f64 - med).abs() > HEAL_OUTLIER_K * spread {
                    ty[g] = 3;
                }
            }
        }
    }
    if ring_r > 0 && !ring_idx.is_empty() {
        let sw = gw + 1;
        let mut sat = vec![0f64; sw * (gh + 1) * 4];
        for j in 0..gh {
            for i in 0..gw {
                let g = j * gw + i;
                let (q, up, lf, ul) = (((j + 1) * sw + i + 1) * 4, (j * sw + i + 1) * 4, ((j + 1) * sw + i) * 4, (j * sw + i) * 4);
                let ok = if ty[g] == 2 { 1.0 } else { 0.0 };
                for k in 0..4 {
                    sat[q + k] = (if k < 3 { d[g * 3 + k] as f64 * ok } else { ok }) + sat[up + k] + sat[lf + k] - sat[ul + k];
                }
            }
        }
        let at = |y: usize, x: usize, k: usize| sat[(y * sw + x) * 4 + k];
        let mut sm = vec![0f32; ring_idx.len() * 3];
        for (t, &g) in ring_idx.iter().enumerate() {
            if ty[g] != 2 {
                continue;
            }
            let (i, j) = ((g % gw) as i64, (g / gw) as i64);
            let x0 = (i - ring_r).max(0) as usize;
            let y0 = (j - ring_r).max(0) as usize;
            let x1 = ((i + ring_r + 1) as usize).min(gw);
            let y1 = ((j + ring_r + 1) as usize).min(gh);
            let cnt = at(y1, x1, 3) - at(y0, x1, 3) - at(y1, x0, 3) + at(y0, x0, 3);
            for c in 0..3 {
                sm[t * 3 + c] = ((at(y1, x1, c) - at(y0, x1, c) - at(y1, x0, c) + at(y0, x0, c)) / cnt) as f32;
            }
        }
        for (t, &g) in ring_idx.iter().enumerate() {
            if ty[g] == 2 {
                for c in 0..3 {
                    d[g * 3 + c] = sm[t * 3 + c];
                }
            }
        }
    }
    let any_known = ring_idx.iter().any(|&g| ty[g] == 2);
    if any_known {
        // pull-push: a pyramid of the known ring values, filled top-down
        struct Lv {
            w: usize,
            h: usize,
            a: Vec<f32>,
            wt: Vec<f32>,
        }
        let mut levels = vec![Lv { w: gw, h: gh, a: vec![0.0; n * 3], wt: vec![0.0; n] }];
        for g in 0..n {
            if ty[g] != 2 {
                continue;
            }
            levels[0].wt[g] = 1.0;
            for c in 0..3 {
                levels[0].a[g * 3 + c] = d[g * 3 + c];
            }
        }
        const K: [f64; 3] = [0.25, 0.5, 0.25];
        while levels.last().unwrap().w > 1 || levels.last().unwrap().h > 1 {
            let f = levels.last().unwrap();
            let (w, h) = (f.w.div_ceil(2), f.h.div_ceil(2));
            let mut a = vec![0f32; w * h * 3];
            let mut wt = vec![0f32; w * h];
            for j in 0..h {
                for i in 0..w {
                    let (mut a0, mut a1, mut a2, mut ww) = (0f64, 0f64, 0f64, 0f64);
                    for b in -1i64..=1 {
                        let y = 2 * j as i64 + b;
                        if y < 0 || y >= f.h as i64 {
                            continue;
                        }
                        for aa in -1i64..=1 {
                            let x = 2 * i as i64 + aa;
                            if x < 0 || x >= f.w as i64 {
                                continue;
                            }
                            let k = K[(aa + 1) as usize] * K[(b + 1) as usize];
                            let q = y as usize * f.w + x as usize;
                            ww += k * f.wt[q] as f64;
                            a0 += k * f.a[q * 3] as f64;
                            a1 += k * f.a[q * 3 + 1] as f64;
                            a2 += k * f.a[q * 3 + 2] as f64;
                        }
                    }
                    let q = j * w + i;
                    wt[q] = ww as f32;
                    a[q * 3] = a0 as f32;
                    a[q * 3 + 1] = a1 as f32;
                    a[q * 3 + 2] = a2 as f32;
                }
            }
            levels.push(Lv { w, h, a, wt });
        }
        let mut fprev: Option<Vec<f32>> = None;
        for l in (0..levels.len()).rev() {
            let lv = &levels[l];
            let mut out = vec![0f32; lv.w * lv.h * 3];
            let p = levels.get(l + 1);
            for j in 0..lv.h {
                for i in 0..lv.w {
                    let q = j * lv.w + i;
                    let mut u = [0f64; 3];
                    if let (Some(prev), Some(p)) = (&fprev, p) {
                        let fx = ((i as f64 + 0.5) / 2.0 - 0.5).max(0.0).min((p.w - 1) as f64);
                        let fy = ((j as f64 + 0.5) / 2.0 - 0.5).max(0.0).min((p.h - 1) as f64);
                        let (x0, y0) = (fx.floor() as usize, fy.floor() as usize);
                        let (x1, y1) = ((x0 + 1).min(p.w - 1), (y0 + 1).min(p.h - 1));
                        let (tx, tyy) = (fx - x0 as f64, fy - y0 as f64);
                        let (w00, w10, w01, w11) = ((1.0 - tx) * (1.0 - tyy), tx * (1.0 - tyy), (1.0 - tx) * tyy, tx * tyy);
                        let (q00, q10, q01, q11) = ((y0 * p.w + x0) * 3, (y0 * p.w + x1) * 3, (y1 * p.w + x0) * 3, (y1 * p.w + x1) * 3);
                        for c in 0..3 {
                            u[c] = w00 * prev[q00 + c] as f64 + w10 * prev[q10 + c] as f64 + w01 * prev[q01 + c] as f64 + w11 * prev[q11 + c] as f64;
                        }
                    }
                    let wt = lv.wt[q] as f64;
                    let alpha = if fprev.is_some() { (wt * 4.0).min(1.0) } else { 1.0 };
                    let inv = if wt > 1e-6 { 1.0 / wt } else { 0.0 };
                    for c in 0..3 {
                        out[q * 3 + c] = (alpha * lv.a[q * 3 + c] as f64 * inv + (1.0 - alpha) * u[c]) as f32;
                    }
                }
            }
            fprev = Some(out);
        }
        let f = fprev.unwrap();
        for g in 0..n {
            if ty[g] == 1 || ty[g] == 3 {
                for c in 0..3 {
                    d[g * 3 + c] = f[g * 3 + c];
                }
            }
        }
        for _ in 0..HEAL_SWEEPS {
            for j in 0..gh {
                for i in 0..gw {
                    let g = j * gw + i;
                    if ty[g] != 1 && ty[g] != 3 {
                        continue;
                    }
                    let (mut s, mut cnt) = ([0f64; 3], 0f64);
                    let mut add = |q: usize| {
                        for c in 0..3 {
                            s[c] += d[q * 3 + c] as f64;
                        }
                        cnt += 1.0;
                    };
                    if i > 0 && ty[g - 1] != 0 {
                        add(g - 1);
                    }
                    if i < gw - 1 && ty[g + 1] != 0 {
                        add(g + 1);
                    }
                    if j > 0 && ty[g - gw] != 0 {
                        add(g - gw);
                    }
                    if j < gh - 1 && ty[g + gw] != 0 {
                        add(g + gw);
                    }
                    if cnt == 0.0 {
                        continue;
                    }
                    for c in 0..3 {
                        d[g * 3 + c] = (s[c] / cnt) as f32;
                    }
                }
            }
        }
    } else {
        d.fill(0.0);
    }
    move |key: usize| {
        let (x, y) = (key % width, key / width);
        let g = ((y - gy0) * gw + (x - gx0)) * 3;
        [0, 1, 2].map(|c| {
            let v = (sv[g + c] as f64 + d[g + c] as f64).clamp(0.0, 1.0);
            round(v * v * 255.0) as u8
        })
    }
}

fn read_box(pts: &[Point], dxs: &[f64], dys: &[f64], reach: f64, width: usize, height: usize) -> Option<(usize, usize, usize, usize)> {
    let m = reach + 1.0;
    let (mut rx0, mut ry0, mut rx1, mut ry1) = (f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY);
    for (i, p) in pts.iter().enumerate() {
        let (sx, sy) = (p.x + dxs[i], p.y + dys[i]);
        rx0 = rx0.min(p.x - m).min(sx - m);
        ry0 = ry0.min(p.y - m).min(sy - m);
        rx1 = rx1.max(p.x + m).max(sx + m);
        ry1 = ry1.max(p.y + m).max(sy + m);
    }
    let rx0 = rx0.floor().max(0.0);
    let ry0 = ry0.floor().max(0.0);
    let rx1 = rx1.ceil().min((width - 1) as f64);
    let ry1 = ry1.ceil().min((height - 1) as f64);
    if rx1 < rx0 || ry1 < ry0 { None } else { Some((rx0 as usize, ry0 as usize, rx1 as usize, ry1 as usize)) }
}

fn apply_stroke(buf: &mut [u8], width: usize, height: usize, channels: usize, stroke: &Stroke) {
    let radius = stroke.radius;
    let pts = &stroke.points;
    if radius <= 0.0 || pts.is_empty() {
        return;
    }
    let feather = stroke.feather.unwrap_or(DEFAULT_FEATHER);
    let opacity = stroke.opacity.unwrap_or(DEFAULT_OPACITY).min(1.0);
    let outer = radius * (1.0 + feather);
    let mode = stroke.mode.as_deref().unwrap_or("clone");
    let heal = mode == "heal";
    let dxs: Vec<f64> = pts.iter().map(|p| if heal { stroke.dx } else { p.dx.unwrap_or(stroke.dx) }).collect();
    let dys: Vec<f64> = pts.iter().map(|p| if heal { stroke.dy } else { p.dy.unwrap_or(stroke.dy) }).collect();
    let ring = if heal { HEAL_RING_MIN.max(radius * HEAL_RING_FRAC) } else { 0.0 };
    let reach = outer + ring;
    let ring_r = if heal { (round(radius * HEAL_RING_SMOOTH) as i64).max(1) } else { 0 };
    let Some((rx0, ry0, rx1, ry1)) = read_box(pts, &dxs, &dys, reach, width, height) else { return };
    let (rw, rh) = (rx1 - rx0 + 1, ry1 - ry0 + 1);
    let mut snap = vec![0f32; rw * rh * 3];
    for y in 0..rh {
        for x in 0..rw {
            let o = ((y + ry0) * width + x + rx0) * channels;
            let so = (y * rw + x) * 3;
            for c in 0..3 {
                snap[so + c] = buf[o + c] as f32;
            }
        }
    }
    let seg_count = if pts.len() > 1 { pts.len() - 1 } else { 1 };
    let mut best_d = vec![f64::INFINITY; rw * rh];
    let mut best_dx = vec![0f32; rw * rh];
    let mut best_dy = vec![0f32; rw * rh];
    let reach_sq = reach * reach;
    for s in 0..seg_count {
        let (i0, i1) = (s, if pts.len() > 1 { s + 1 } else { 0 });
        let (ax, ay, bx, by) = (pts[i0].x, pts[i0].y, pts[i1].x, pts[i1].y);
        let sx0 = (ax.min(bx) - reach).floor().max(0.0);
        let sx1 = (ax.max(bx) + reach).ceil().min((width - 1) as f64);
        let sy0 = (ay.min(by) - reach).floor().max(0.0);
        let sy1 = (ay.max(by) + reach).ceil().min((height - 1) as f64);
        if sx1 < sx0 || sy1 < sy0 {
            continue;
        }
        let (abx, aby) = (bx - ax, by - ay);
        let len_sq = abx * abx + aby * aby;
        for y in sy0 as usize..=sy1 as usize {
            for x in sx0 as usize..=sx1 as usize {
                let (xf, yf) = (x as f64, y as f64);
                let mut t = if len_sq > 0.0 { ((xf - ax) * abx + (yf - ay) * aby) / len_sq } else { 0.0 };
                t = t.clamp(0.0, 1.0);
                let (ex, ey) = (xf - (ax + abx * t), yf - (ay + aby * t));
                let dsq = ex * ex + ey * ey;
                if dsq > reach_sq {
                    continue;
                }
                let i = (y - ry0) * rw + x - rx0;
                let dist = dsq.sqrt();
                if best_d[i] <= dist {
                    continue;
                }
                best_d[i] = dist;
                best_dx[i] = (dxs[i0] + (dxs[i1] - dxs[i0]) * t) as f32;
                best_dy[i] = (dys[i0] + (dys[i1] - dys[i0]) * t) as f32;
            }
        }
    }
    let mut best: Vec<Best> = vec![];
    for y in 0..rh {
        for x in 0..rw {
            let i = y * rw + x;
            if best_d[i] != f64::INFINITY {
                best.push(Best { key: (y + ry0) * width + x + rx0, dist: best_d[i], dx: best_dx[i], dy: best_dy[i] });
            }
        }
    }
    let healed = heal.then(|| heal_source(&best, &snap, rx0, ry0, rw, rh, width, outer, ring_r));
    let mut removed: Option<std::collections::HashMap<usize, ([u8; 3], f32)>> = None;
    if mode == "remove" {
        let hole_keys: Vec<usize> = best.iter().filter(|b| b.dist <= outer).map(|b| b.key).collect();
        let pts_s: Vec<String> = pts.iter().map(|p| format!("{},{}", to_fixed(p.x, 1), to_fixed(p.y, 1))).collect();
        let stroke_key = format!("{}|{}|{}", to_fixed(radius, 2), num_str(feather), pts_s.join(";"));
        let band = 2f64.max(outer - radius * (1.0 - REMOVE_EDGE_IN));
        if hole_keys.is_empty() {
            return;
        }
        let r = remove_fill(buf, width, height, channels, &hole_keys, &stroke_key, band);
        removed = Some(hole_keys.into_iter().zip(r).collect());
    }
    for b in &best {
        let rem = removed.as_ref().map(|m| m.get(&b.key));
        if let Some(None) = rem {
            continue;
        }
        let rem = rem.flatten();
        let alpha_geom = match rem {
            Some((_, a)) => *a as f64,
            None => 1.0 - smoothstep(radius, outer, b.dist),
        };
        if alpha_geom <= 0.0 {
            continue;
        }
        let (x, y) = (b.key % width, b.key / width);
        let dithered = if alpha_geom >= 1.0 { 1.0 } else if dither_threshold(x, y) < alpha_geom { 1.0 } else { 0.0 };
        let alpha = if rem.is_some() { dithered } else { dithered * opacity };
        if alpha <= 0.0 {
            continue;
        }
        let src: [u8; 3] = match (rem, &healed) {
            (Some((c, _)), _) => *c,
            (None, Some(h)) => h(b.key),
            (None, None) => {
                let sx = round(x as f64 + b.dx as f64 - rx0 as f64).clamp(0.0, (rw - 1) as f64) as usize;
                let sy = round(y as f64 + b.dy as f64 - ry0 as f64).clamp(0.0, (rh - 1) as f64) as usize;
                let o = (sy * rw + sx) * 3;
                [snap[o] as u8, snap[o + 1] as u8, snap[o + 2] as u8]
            }
        };
        let o = b.key * channels;
        for c in 0..3 {
            buf[o + c] = clamped_u8(buf[o + c] as f64 * (1.0 - alpha) + src[c] as f64 * alpha);
        }
    }
}

/// every stroke, in order, each reading what the previous ones left
pub fn apply(buf: &mut [u8], width: usize, height: usize, channels: usize, stamp: &[Stroke]) {
    for s in normalize(stamp) {
        apply_stroke(buf, width, height, channels, &s);
    }
}

// --------------------------------------------------------------- red eye

#[derive(Debug, Clone, Deserialize)]
pub struct RedEye {
    pub x: f64,
    pub y: f64,
    pub sx: f64,
    pub sy: f64,
    #[serde(default)]
    pub rho: Option<f64>,
    #[serde(default)]
    pub size: Option<f64>,
    #[serde(default)]
    pub darken: Option<f64>,
}

fn redness(r: u8, g: u8, b: u8) -> f64 {
    if r > 0 { ((r as f64 - g.max(b) as f64) / r as f64).max(0.0) } else { 0.0 }
}

pub fn apply_red_eye(buf: &mut [u8], width: usize, height: usize, channels: usize, list: &[RedEye], k_scale: f64) {
    use crate::color::{linear_to_srgb, srgb_to_linear};
    for e in list {
        if !(e.x.is_finite() && e.y.is_finite() && e.sx > 0.0 && e.sy > 0.0) {
            continue;
        }
        let (ex_, ey_) = (e.x * k_scale, e.y * k_scale);
        let size = e.size.filter(|v| *v > 0.0).unwrap_or(1.0);
        let rho = e.rho.unwrap_or(0.0).clamp(-0.95, 0.95);
        let darken = e.darken.unwrap_or(0.5).clamp(0.0, 1.0);
        let (sx, sy) = (e.sx * k_scale * size, e.sy * k_scale * size);
        let inv = 1.0 / (1.0 - rho * rho);
        let reach = 4.0;
        let (rx, ry) = ((sx * reach).ceil(), (sy * reach).ceil());
        let bx0 = (ex_.floor() - rx).max(0.0) as usize;
        let bx1 = (ex_.ceil() + rx).min((width - 1) as f64);
        let by0 = (ey_.floor() - ry).max(0.0) as usize;
        let by1 = (ey_.ceil() + ry).min((height - 1) as f64);
        if bx1 < bx0 as f64 || by1 < by0 as f64 {
            continue;
        }
        let k = 1.0 - 0.8 * darken;
        for y in by0..=by1 as usize {
            let dy = (y as f64 - ey_) / sy;
            for x in bx0..=bx1 as usize {
                let dx = (x as f64 - ex_) / sx;
                let u = ((dx * dx - 2.0 * rho * dx * dy + dy * dy) * inv).sqrt() / 2.0;
                if u > 2.0 {
                    continue;
                }
                let m = 1.0 / (1.0 + (12.0 * (u - 1.35)).exp());
                let o = (y * width + x) * channels;
                let (r, g, b) = (buf[o], buf[o + 1], buf[o + 2]);
                let w = m * smoothstep(0.35, 0.6, redness(r, g, b));
                if w <= 0.001 {
                    continue;
                }
                let (lr, lg, lb) = (srgb_to_linear(r as f64 / 255.0), srgb_to_linear(g as f64 / 255.0), srgb_to_linear(b as f64 / 255.0));
                let t = 0.5 * (lg + lb) * k;
                buf[o] = round(linear_to_srgb(lr + (t - lr) * w) * 255.0) as u8;
                buf[o + 1] = round(linear_to_srgb(lg + (t - lg) * w) * 255.0) as u8;
                buf[o + 2] = round(linear_to_srgb(lb + (t - lb) * w) * 255.0) as u8;
            }
        }
    }
}
