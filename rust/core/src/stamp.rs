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

#[derive(Debug, Clone, Deserialize, Default, PartialEq)]
pub struct Point {
    pub x: f64,
    pub y: f64,
    #[serde(default)]
    pub dx: Option<f64>,
    #[serde(default)]
    pub dy: Option<f64>,
}

#[derive(Debug, Clone, Deserialize, Default, PartialEq)]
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
    // the same stroke over the same pixels writes what it wrote last time
    let key = stroke_key(stroke, width, height, channels, buf, (rx0, ry0, rx1, ry1));
    if let Some(e) = cache_get(&key) {
        for (i, &k) in e.0.iter().enumerate() {
            let o = k as usize * channels;
            buf[o..o + 3].copy_from_slice(&e.1[i * 3..i * 3 + 3]);
        }
        return;
    }
    let mut written: Vec<u32> = vec![];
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
    let mut is_final = true;
    if mode == "remove" {
        let hole_keys: Vec<usize> = best.iter().filter(|b| b.dist <= outer).map(|b| b.key).collect();
        let pts_s: Vec<String> = pts.iter().map(|p| format!("{},{}", to_fixed(p.x, 1), to_fixed(p.y, 1))).collect();
        let stroke_key = format!("{}|{}|{}", to_fixed(radius, 2), num_str(feather), pts_s.join(";"));
        let band = 2f64.max(outer - radius * (1.0 - REMOVE_EDGE_IN));
        if hole_keys.is_empty() {
            return;
        }
        // not available yet at this thread's fill level: left as it is
        let Some((r, fin)) = remove_fill(buf, width, height, channels, &hole_keys, &stroke_key, band) else { return };
        is_final = fin;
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
        written.push(b.key as u32);
    }
    // only a finished result is remembered (the JS `isFinal`)
    if is_final {
        let rgb: Vec<u8> = written.iter().flat_map(|&k| buf[k as usize * channels..k as usize * channels + 3].to_vec()).collect();
        cache_put(key, (written, rgb));
    }
}

// ---- per-stroke result cache (the JS strokeCache): an edit to one stroke
// re-runs only the strokes whose input changed, not every Remove fill
type Entry = (Vec<u32>, Vec<u8>);
struct Cache {
    map: std::collections::HashMap<String, std::sync::Arc<Entry>>,
    order: std::collections::VecDeque<String>,
    bytes: usize,
}
static CACHE: std::sync::Mutex<Option<Cache>> = std::sync::Mutex::new(None);
const CACHE_MAX_BYTES: usize = 192 * 1024 * 1024;

fn cache_get(key: &str) -> Option<std::sync::Arc<Entry>> {
    {
        let g = CACHE.lock().unwrap();
        if let Some(e) = g.as_ref().and_then(|c| c.map.get(key).cloned()) {
            return Some(e);
        }
    }
    // on disk from an earlier session
    let bytes = std::fs::read(disk_path(key)).ok()?;
    if bytes.len() < 4 {
        return None;
    }
    let n = u32::from_le_bytes(bytes[0..4].try_into().ok()?) as usize;
    if bytes.len() != 4 + n * 7 {
        return None;
    }
    let keys: Vec<u32> = bytes[4..4 + n * 4].chunks_exact(4).map(|c| u32::from_le_bytes(c.try_into().unwrap())).collect();
    let e = (keys, bytes[4 + n * 4..].to_vec());
    cache_put_mem(key.to_string(), e.clone());
    cache_get_mem(key)
}
fn cache_get_mem(key: &str) -> Option<std::sync::Arc<Entry>> {
    CACHE.lock().unwrap().as_ref().and_then(|c| c.map.get(key).cloned())
}

/// the stroke results persist like the Electron app's fill-cache (st|):
/// reopening a retouched photo doesn't run PatchMatch or LaMa again
fn disk_dir() -> std::path::PathBuf {
    crate::data_dir().join("stroke-cache")
}
fn disk_path(key: &str) -> std::path::PathBuf {
    disk_dir().join(format!("{:x}.bin", md5::compute(format!("v1|{key}"))))
}
const DISK_MAX_BYTES: u64 = 512 * 1024 * 1024;
static PUTS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

fn cache_put(key: String, e: Entry) {
    let path = disk_path(&key);
    let mut out = Vec::with_capacity(4 + e.0.len() * 7);
    out.extend_from_slice(&(e.0.len() as u32).to_le_bytes());
    for k in &e.0 {
        out.extend_from_slice(&k.to_le_bytes());
    }
    out.extend_from_slice(&e.1);
    let _ = std::fs::create_dir_all(disk_dir());
    let tmp = path.with_extension("part");
    if std::fs::write(&tmp, out).is_ok() {
        let _ = std::fs::rename(&tmp, &path);
    }
    // keep the folder under its cap: drop the least recently written
    if PUTS.fetch_add(1, std::sync::atomic::Ordering::Relaxed) % 40 == 0 {
        if let Ok(rd) = std::fs::read_dir(disk_dir()) {
            let mut files: Vec<(std::time::SystemTime, u64, std::path::PathBuf)> = rd.filter_map(|e| e.ok()).filter_map(|e| { let m = e.metadata().ok()?; Some((m.modified().ok()?, m.len(), e.path())) }).collect();
            let mut total: u64 = files.iter().map(|f| f.1).sum();
            files.sort();
            for f in files {
                if total <= DISK_MAX_BYTES {
                    break;
                }
                let _ = std::fs::remove_file(&f.2);
                total -= f.1;
            }
        }
    }
    cache_put_mem(key, e);
}

fn cache_put_mem(key: String, e: Entry) {
    let mut g = CACHE.lock().unwrap();
    let c = g.get_or_insert_with(|| Cache { map: Default::default(), order: Default::default(), bytes: 0 });
    c.bytes += e.0.len() * 7;
    c.order.push_back(key.clone());
    c.map.insert(key, std::sync::Arc::new(e));
    while c.bytes > CACHE_MAX_BYTES {
        let Some(k) = c.order.pop_front() else { break };
        if let Some(old) = c.map.remove(&k) {
            c.bytes -= old.0.len() * 7;
        }
    }
}
fn stroke_key(s: &Stroke, w: usize, h: usize, ch: usize, buf: &[u8], b: (usize, usize, usize, usize)) -> String {
    let pts: Vec<String> = s.points.iter().map(|p| format!("{},{},{:?},{:?}", p.x, p.y, p.dx, p.dy)).collect();
    let ai = if s.mode.as_deref() == Some("remove") { format!("{:?}|{}", crate::remove::ai_mode(), crate::neural::lama_available()) } else { String::new() };
    format!("{:?}|{}|{:?}|{:?}|{},{}|{}|{w}x{h}x{ch}|{ai}|{}", s.mode, s.radius, s.feather, s.opacity, s.dx, s.dy, pts.join(";"), crate::remove::hash_region(buf, w, ch, b.0, b.1, b.2, b.3))
}

/// every stroke, in order, each reading what the previous ones left
pub fn apply(buf: &mut [u8], width: usize, height: usize, channels: usize, stamp: &[Stroke]) {
    for s in normalize(stamp) {
        if crate::remove::cancelled() {
            return;
        }
        apply_stroke(buf, width, height, channels, &s);
    }
}

// --------------------------------------------------------------- red eye

#[derive(Debug, Clone, Deserialize, serde::Serialize, PartialEq)]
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

// ------------------------------------------------------- heal source search

const HEAL_SRC_ANGLES: usize = 24;
const HEAL_SRC_DIST_MULTS: [f64; 7] = [1.15, 1.5, 2.0, 2.7, 3.6, 5.0, 7.0];
const HEAL_SRC_BAND: f64 = 0.6;
const HEAL_SRC_SAMPLES: f64 = 360.0;
const HEAL_SRC_PATCH_W: f64 = 0.25;

fn plane_residuals(xs: &[f64], ys: &[f64], vs: &[f64]) -> Vec<f64> {
    let n = vs.len() as f64;
    let (mut sx, mut sy, mut sxx, mut syy, mut sxy, mut sv, mut sxv, mut syv) = (0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0);
    for i in 0..vs.len() {
        let (x, y, v) = (xs[i], ys[i], vs[i]);
        sx += x;
        sy += y;
        sxx += x * x;
        syy += y * y;
        sxy += x * y;
        sv += v;
        sxv += x * v;
        syv += y * v;
    }
    let a = [[n, sx, sy], [sx, sxx, sxy], [sy, sxy, syy]];
    let b = [sv, sxv, syv];
    let det3 = |m: &[[f64; 3]; 3]| m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
    let d = det3(&a);
    if d.abs() < 1e-9 {
        let m = sv / n;
        return vs.iter().map(|v| v - m).collect();
    }
    let p: Vec<f64> = (0..3)
        .map(|col| {
            let mut m = a;
            for i in 0..3 {
                m[i][col] = b[i];
            }
            det3(&m) / d
        })
        .collect();
    vs.iter().enumerate().map(|(i, v)| v - (p[0] + p[1] * xs[i] + p[2] * ys[i])).collect()
}

fn closest_on_segment(px: f64, py: f64, ax: f64, ay: f64, bx: f64, by: f64) -> (f64, f64) {
    let (abx, aby) = (bx - ax, by - ay);
    let len_sq = abx * abx + aby * aby;
    let t = if len_sq > 0.0 { (((px - ax) * abx + (py - ay) * aby) / len_sq).clamp(0.0, 1.0) } else { 0.0 };
    (ax + abx * t, ay + aby * t)
}

fn dist_to_polyline(pts: &[(f64, f64)], x: f64, y: f64) -> f64 {
    let segs = if pts.len() > 1 { pts.len() - 1 } else { 1 };
    let mut best = f64::INFINITY;
    for s in 0..segs {
        let (a, b) = (pts[s], pts[if pts.len() > 1 { s + 1 } else { 0 }]);
        let (cx, cy) = closest_on_segment(x, y, a.0, a.1, b.0, b.1);
        best = best.min((x - cx).hypot(y - cy));
    }
    best
}

/// `findHealSource`: an automatic source offset for a Heal stroke — the
/// spot around it whose surroundings blend best (plane-fit residuals of
/// the boundary difference) and whose content is closest to the boundary's
/// typical color. `obstacles`: (x, y, radius) of other strokes' dabs.
pub fn find_heal_source(buf: &[u8], width: usize, height: usize, ch: usize, pts: &[(f64, f64)], radius: f64, feather: Option<f64>, obstacles: &[(f64, f64, f64)]) -> Option<(f64, f64)> {
    if pts.is_empty() || radius <= 0.0 {
        return None;
    }
    let outer = radius * (1.0 + feather.filter(|f| f.is_finite()).unwrap_or(DEFAULT_FEATHER));
    let band = outer + 3f64.max(radius * HEAL_SRC_BAND);
    let (mut x0, mut y0, mut x1, mut y1) = (f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY);
    for p in pts {
        x0 = x0.min(p.0);
        y0 = y0.min(p.1);
        x1 = x1.max(p.0);
        y1 = y1.max(p.1);
    }
    let band_area = std::f64::consts::PI * (band * band - outer * outer) + 2.0 * (band - outer) * (x1 - x0).hypot(y1 - y0);
    let step = (band_area / HEAL_SRC_SAMPLES).sqrt().max(1.0);
    let (mut hole, mut ring) = (vec![], vec![]);
    let mut y = (y0 - band).floor();
    while y <= y1 + band {
        let mut x = (x0 - band).floor();
        while x <= x1 + band {
            let (xi, yi) = (round(x), round(y));
            if xi >= 0.0 && yi >= 0.0 && xi < width as f64 && yi < height as f64 {
                let d = dist_to_polyline(pts, xi, yi);
                if d <= outer {
                    hole.push((xi as i64, yi as i64));
                } else if d <= band {
                    ring.push((xi as i64, yi as i64));
                }
            }
            x += step;
        }
        y += step;
    }
    if hole.is_empty() || ring.len() < 6 {
        return None;
    }
    let px = |x: i64, y: i64, c: usize| buf[(y as usize * width + x as usize) * ch + c] as f64;
    let med: Vec<f64> = (0..3).map(|c| median(&ring.iter().map(|&(x, y)| px(x, y, c) as f32).collect::<Vec<_>>())).collect();
    let keep = outer * 1.05;
    let (mx0, my0) = ((x0 - keep).floor() as i64, (y0 - keep).floor() as i64);
    let mw = ((x1 + keep).ceil() as i64 - mx0 + 1) as usize;
    let mh = ((y1 + keep).ceil() as i64 - my0 + 1) as usize;
    let mut mask = vec![0u8; mw * mh];
    let segs = if pts.len() > 1 { pts.len() - 1 } else { 1 };
    for sgi in 0..segs {
        let (a, b) = (pts[sgi], pts[if pts.len() > 1 { sgi + 1 } else { 0 }]);
        let sx0 = mx0.max((a.0.min(b.0) - keep).floor() as i64);
        let sx1 = (mx0 + mw as i64 - 1).min((a.0.max(b.0) + keep).ceil() as i64);
        let sy0 = my0.max((a.1.min(b.1) - keep).floor() as i64);
        let sy1 = (my0 + mh as i64 - 1).min((a.1.max(b.1) + keep).ceil() as i64);
        for y in sy0..=sy1 {
            for x in sx0..=sx1 {
                let (cx, cy) = closest_on_segment(x as f64, y as f64, a.0, a.1, b.0, b.1);
                if (x as f64 - cx).hypot(y as f64 - cy) <= keep {
                    mask[((y - my0) as usize) * mw + (x - mx0) as usize] = 1;
                }
            }
        }
    }
    let in_footprint = |x: f64, y: f64| {
        let (ix, iy) = (round(x) as i64 - mx0, round(y) as i64 - my0);
        ix >= 0 && iy >= 0 && (ix as usize) < mw && (iy as usize) < mh && mask[iy as usize * mw + ix as usize] == 1
    };
    let diam = 2.0 * outer;
    let (cxs, cys) = (0.5 * (x0 + x1), 0.5 * (y0 + y1));
    let mut best: Option<(f64, f64, f64)> = None;
    for &mult in &HEAL_SRC_DIST_MULTS {
        let dist = diam * mult;
        for k in 0..HEAL_SRC_ANGLES {
            let ang = (k as f64 / HEAL_SRC_ANGLES as f64) * std::f64::consts::PI * 2.0;
            let (dx, dy) = (ang.cos() * dist, ang.sin() * dist);
            let ok = hole.iter().all(|&(hx, hy)| {
                let (sx, sy) = (hx as f64 + dx, hy as f64 + dy);
                !(sx < 0.0 || sy < 0.0 || sx >= (width - 1) as f64 || sy >= (height - 1) as f64 || in_footprint(sx, sy) || obstacles.iter().any(|o| (sx - o.0).hypot(sy - o.1) <= o.2 * 1.05))
            });
            if !ok {
                continue;
            }
            let (mut dl, mut xs, mut ys) = ([vec![], vec![], vec![]], vec![], vec![]);
            for &(rx, ry) in &ring {
                let (sx, sy) = (round(rx as f64 + dx) as i64, round(ry as f64 + dy) as i64);
                if sx < 0 || sy < 0 || sx >= width as i64 || sy >= height as i64 {
                    continue;
                }
                xs.push(rx as f64 - cxs);
                ys.push(ry as f64 - cys);
                for c in 0..3 {
                    dl[c].push((px(rx, ry, c) - px(sx, sy, c)) / 255.0);
                }
            }
            if xs.len() < 6 {
                continue;
            }
            let mut context = 0.0;
            for c in 0..3 {
                let r: Vec<f32> = plane_residuals(&xs, &ys, &dl[c]).iter().map(|v| v.abs() as f32).collect();
                context += median(&r);
            }
            let mut patch = 0.0;
            for &(hx, hy) in &hole {
                let (sx, sy) = (round(hx as f64 + dx) as i64, round(hy as f64 + dy) as i64);
                for c in 0..3 {
                    let e = (px(sx, sy, c) - med[c]) / 255.0;
                    patch += e * e;
                }
            }
            let score = context + HEAL_SRC_PATCH_W * patch / hole.len() as f64 + 0.0005 * mult;
            if best.is_none_or(|b| score < b.0) {
                best = Some((score, dx, dy));
            }
        }
    }
    best.map(|b| (b.1, b.2))
}

// ------------------------------------------------------ red-eye detection

/// `detectRedEye`: the red pupil inside a box (buffer px) as an ellipse
/// (center, σx, σy, ρ), or None
pub fn detect_red_eye(buf: &[u8], width: usize, height: usize, ch: usize, bx0: f64, by0: f64, bx1: f64, by1: f64) -> Option<RedEye> {
    let x0 = bx0.min(bx1).floor().max(0.0) as usize;
    let y0 = by0.min(by1).floor().max(0.0) as usize;
    let x1 = (bx0.max(bx1).ceil() as usize).min(width);
    let y1 = (by0.max(by1).ceil() as usize).min(height);
    if x1 < x0 + 3 || y1 < y0 + 3 {
        return None;
    }
    let (bw, bh) = (x1 - x0, y1 - y0);
    let mut red = vec![0f32; bw * bh];
    let mut peak = 0f32;
    for y in 0..bh {
        for x in 0..bw {
            let o = ((y + y0) * width + x + x0) * ch;
            let v = if buf[o] < 40 { 0.0 } else { redness(buf[o], buf[o + 1], buf[o + 2]) as f32 };
            red[y * bw + x] = v;
            peak = peak.max(v);
        }
    }
    if (peak as f64) < 0.4 {
        return None;
    }
    let thr = peak * 0.45;
    let (cx, cy) = ((bw as f64 - 1.0) / 2.0, (bh as f64 - 1.0) / 2.0);
    let mut seed = None;
    let mut best_d = f64::INFINITY;
    for (i, &r) in red.iter().enumerate() {
        if r < thr {
            continue;
        }
        let (dx, dy) = ((i % bw) as f64 - cx, (i / bw) as f64 - cy);
        let d = dx * dx + dy * dy;
        if d < best_d {
            best_d = d;
            seed = Some(i);
        }
    }
    let seed = seed?;
    let mut seen = vec![false; red.len()];
    let mut stack = vec![seed];
    seen[seed] = true;
    let (mut sw, mut sx, mut sy, mut sxx, mut syy, mut sxy, mut count) = (0f64, 0f64, 0f64, 0f64, 0f64, 0f64, 0usize);
    while let Some(i) = stack.pop() {
        let (px, py) = ((i % bw) as f64, (i / bw) as f64);
        let w = red[i] as f64;
        sw += w;
        sx += w * px;
        sy += w * py;
        sxx += w * px * px;
        syy += w * py * py;
        sxy += w * px * py;
        count += 1;
        for ny in (py as i64 - 1)..=(py as i64 + 1) {
            if ny < 0 || ny >= bh as i64 {
                continue;
            }
            for nx in (px as i64 - 1)..=(px as i64 + 1) {
                if nx < 0 || nx >= bw as i64 {
                    continue;
                }
                let j = ny as usize * bw + nx as usize;
                if seen[j] || red[j] < thr {
                    continue;
                }
                seen[j] = true;
                stack.push(j);
            }
        }
    }
    if count < 4 || sw <= 0.0 {
        return None;
    }
    let (mx, my) = (sx / sw, sy / sw);
    let vx = (sxx / sw - mx * mx).max(0.0) + 1.0 / 12.0;
    let vy = (syy / sw - my * my).max(0.0) + 1.0 / 12.0;
    let cxy = sxy / sw - mx * my;
    let rho = (cxy / (vx * vy).sqrt()).clamp(-0.95, 0.95);
    Some(RedEye { x: mx + x0 as f64, y: my + y0 as f64, sx: vx.sqrt(), sy: vy.sqrt(), rho: Some(rho), size: Some(1.0), darken: Some(0.5) })
}
