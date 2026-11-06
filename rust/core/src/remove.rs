//! Content-aware Remove — a port of electron/removeTool.mjs: PatchMatch
//! inpainting (Barnes et al. 2009; Wexler et al. 2007) and the texture
//! transfer that rebuilds a fill from the photo's own detail. Float widths
//! (f32 storage, f64 arithmetic), rounding and random sequences follow the
//! JS exactly, so a stroke fills identically in both apps. See the JS
//! module for why each step is the way it is.
//! With AI fill on (set_ai_mode), the PatchMatch-filled crop goes through a
//! network (neural.rs) and the texture transfer rebuilds its detail.

use crate::jsnum::{clamped_u8, imul, kth_smallest, robust_sigma, round, seed_of, Rng};

const PR: i64 = 3;
const REMOVE_PAD_FACTOR: f64 = 2.2;
const REMOVE_PAD_MIN: f64 = 40.0;
const REMOVE_MAX_HOLE_PX: f64 = 60000.0;
const REMOVE_COARSE_HOLE: f64 = 10.0;
const EM_COARSE: usize = 5;
const EM_FINE: usize = 2;
const PM_PASSES: usize = 2;
const NPIX: f64 = ((2 * PR + 1) * (2 * PR + 1)) as f64;
const BIAS_PENALTY: f64 = 0.95;
const BIAS_MAX: f64 = 6.0;

const TT_PAD_MIN: f64 = 40.0;
const TT_PAD_MAX: f64 = 256.0;
const TT_ITERS: usize = 5;
const TT_GRID: i64 = 2;
const TT_SIGMA_STEPS: [f64; 6] = [1.0, 1.5, 2.0, 3.0, 4.0, 6.0];
const TT_SIGMA_MAX: f64 = 3.0;
const TT_BOOST_FROM: f64 = 0.4;
const TT_BOOST_UNTIL: f64 = 0.9;
const TT_BOOST_MAX: f64 = 1.6;
const TT_DISPS: usize = 12;
const OWN_PENALTY: f64 = 2.0;
const LAMA_HOLE_FRACTION: f64 = 0.002;

/// the user's "AI fill" choice — the Electron app's settings.aiMode
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum AiMode {
    Off,
    Fast,
    Max,
}
static AI_MODE: std::sync::atomic::AtomicU8 = std::sync::atomic::AtomicU8::new(0);
pub fn set_ai_mode(m: AiMode) {
    AI_MODE.store(m as u8, std::sync::atomic::Ordering::Relaxed);
}
pub fn ai_mode() -> AiMode {
    match AI_MODE.load(std::sync::atomic::Ordering::Relaxed) {
        1 => AiMode::Fast,
        2 => AiMode::Max,
        _ => AiMode::Off,
    }
}
impl AiMode {
    pub fn from_setting(v: Option<&str>) -> AiMode {
        match v {
            Some("fast") => AiMode::Fast,
            Some("max") => AiMode::Max,
            _ => AiMode::Off,
        }
    }
}
fn engine_for(hole_px: usize, buffer_px: usize) -> Option<crate::neural::Engine> {
    use crate::neural::{lama_available, migan_available, Engine};
    let e = match ai_mode() {
        AiMode::Off => return None,
        AiMode::Fast => Engine::Migan,
        AiMode::Max if lama_available() && hole_px as f64 / buffer_px as f64 > LAMA_HOLE_FRACTION => Engine::Lama,
        AiMode::Max => Engine::Migan,
    };
    (e == Engine::Lama || migan_available()).then_some(e)
}

/// the network's blur scale, in buffer px (its 512² cells)
fn net_sigma(hole_w: f64, hole_h: f64, w: usize, h: usize, s: f64) -> f64 {
    let side = (w.max(h) as f64).min(round(hole_w.max(hole_h) * s * 1.3) + 32.0);
    let per_cell = side.max(1.0) / 512.0 / s;
    4f64.min(1.5f64.max(1.1 * per_cell))
}

// ------------------------------------------------------------------ PatchMatch

struct Level {
    w: usize,
    h: usize,
    img: Vec<f32>,
    hole: Vec<u8>,
}

fn downsample(lv: &Level) -> Level {
    let (w, h) = (lv.w, lv.h);
    let (w2, h2) = ((w.div_ceil(2)).max(1), (h.div_ceil(2)).max(1));
    let mut img = vec![0f32; w2 * h2 * 3];
    let mut hole = vec![0u8; w2 * h2];
    for y in 0..h2 {
        for x in 0..w2 {
            let (mut r, mut g, mut b, mut n, mut any) = (0f64, 0f64, 0f64, 0f64, 0u8);
            for j in 0..2 {
                for i in 0..2 {
                    let (sx, sy) = (2 * x + i, 2 * y + j);
                    if sx >= w || sy >= h {
                        continue;
                    }
                    let q = sy * w + sx;
                    if lv.hole[q] != 0 {
                        any = 1;
                        continue;
                    }
                    r += lv.img[q * 3] as f64;
                    g += lv.img[q * 3 + 1] as f64;
                    b += lv.img[q * 3 + 2] as f64;
                    n += 1.0;
                }
            }
            let q2 = y * w2 + x;
            hole[q2] = any;
            if n > 0.0 {
                img[q2 * 3] = (r / n) as f32;
                img[q2 * 3 + 1] = (g / n) as f32;
                img[q2 * 3 + 2] = (b / n) as f32;
            }
        }
    }
    Level { w: w2, h: h2, img, hole }
}

struct Sources {
    ok: Vec<u8>,
    list: Vec<i64>,
}

fn valid_sources(w: usize, h: usize, hole: &[u8]) -> Sources {
    let sw = w + 1;
    let mut sat = vec![0i32; sw * (h + 1)];
    for y in 0..h {
        for x in 0..w {
            sat[(y + 1) * sw + x + 1] = hole[y * w + x] as i32 + sat[y * sw + x + 1] + sat[(y + 1) * sw + x] - sat[y * sw + x];
        }
    }
    let mut ok = vec![0u8; w * h];
    let mut list = vec![];
    let pr = PR as usize;
    if w > 2 * pr && h > 2 * pr {
        for y in pr..h - pr {
            for x in pr..w - pr {
                let (x0, y0, x1, y1) = (x - pr, y - pr, x + pr + 1, y + pr + 1);
                let s = sat[y1 * sw + x1] - sat[y0 * sw + x1] - sat[y1 * sw + x0] + sat[y0 * sw + x0];
                if s == 0 {
                    ok[y * w + x] = 1;
                    list.push((y * w + x) as i64);
                }
            }
        }
    }
    Sources { ok, list }
}

fn targets_of(w: usize, h: usize, hole: &[u8]) -> Vec<i64> {
    let mut t = vec![];
    let pr = PR as usize;
    if w <= 2 * pr || h <= 2 * pr {
        return t;
    }
    for y in pr..h - pr {
        for x in pr..w - pr {
            let mut touches = false;
            'o: for j in 0..=2 * pr {
                for i in 0..=2 * pr {
                    if hole[(y + j - pr) * w + x + i - pr] != 0 {
                        touches = true;
                        break 'o;
                    }
                }
            }
            if touches {
                t.push((y * w + x) as i64);
            }
        }
    }
    t
}

fn patch_means(img: &[f32], w: usize, h: usize) -> Vec<f32> {
    let mut tmp = vec![0f32; w * h * 3];
    let mut out = vec![0f32; w * h * 3];
    let pr = PR as usize;
    for y in 0..h {
        for x in 0..w {
            for c in 0..3 {
                let (mut s, mut n) = (0f64, 0f64);
                for i in x.saturating_sub(pr)..=(x + pr).min(w - 1) {
                    s += img[(y * w + i) * 3 + c] as f64;
                    n += 1.0;
                }
                tmp[(y * w + x) * 3 + c] = (s / n) as f32;
            }
        }
    }
    for y in 0..h {
        for x in 0..w {
            for c in 0..3 {
                let (mut s, mut n) = (0f64, 0f64);
                for j in y.saturating_sub(pr)..=(y + pr).min(h - 1) {
                    s += tmp[(j * w + x) * 3 + c] as f64;
                    n += 1.0;
                }
                out[(y * w + x) * 3 + c] = (s / n) as f32;
            }
        }
    }
    out
}

#[inline]
fn clamp_bias(v: f64) -> f64 {
    v.clamp(-BIAS_MAX, BIAS_MAX)
}

#[inline]
fn patch_dist(img: &[f32], w: usize, a: i64, b: i64, cap: f64) -> f64 {
    let mut d = 0f64;
    for j in -PR..=PR {
        let ra = (a + j * w as i64) * 3;
        let rb = (b + j * w as i64) * 3;
        for i in -PR * 3..=PR * 3 + 2 {
            let e = img[(ra + i) as usize] as f64 - img[(rb + i) as usize] as f64;
            d += e * e;
        }
        if d >= cap {
            return d;
        }
    }
    d
}

#[inline]
fn bias_dist(img: &[f32], means: &[f32], w: usize, a: i64, b: i64, cap: f64) -> f64 {
    let mut corr = 0f64;
    for c in 0..3 {
        let dm = means[a as usize * 3 + c] as f64 - means[b as usize * 3 + c] as f64;
        let d = clamp_bias(dm);
        corr += NPIX * (2.0 * d * dm - d * d) - BIAS_PENALTY * NPIX * d * d;
    }
    patch_dist(img, w, a, b, cap + corr) - corr
}

fn onion_fill(lv: &mut Level) {
    let (w, h) = (lv.w, lv.h);
    let mut known: Vec<u8> = lv.hole.iter().map(|&v| if v != 0 { 0 } else { 1 }).collect();
    let mut left = true;
    const N8: [(i64, i64); 8] = [(1, 0), (-1, 0), (0, 1), (0, -1), (1, 1), (-1, -1), (1, -1), (-1, 1)];
    while left {
        left = false;
        let mut next: Vec<(usize, f64, f64, f64)> = vec![];
        for q in 0..w * h {
            if known[q] != 0 {
                continue;
            }
            let (x, y) = ((q % w) as i64, (q / w) as i64);
            let (mut r, mut g, mut b, mut n) = (0f64, 0f64, 0f64, 0f64);
            for (dx, dy) in N8 {
                let (nx, ny) = (x + dx, y + dy);
                if nx < 0 || ny < 0 || nx >= w as i64 || ny >= h as i64 {
                    continue;
                }
                let p = (ny * w as i64 + nx) as usize;
                if known[p] == 0 {
                    continue;
                }
                r += lv.img[p * 3] as f64;
                g += lv.img[p * 3 + 1] as f64;
                b += lv.img[p * 3 + 2] as f64;
                n += 1.0;
            }
            if n > 0.0 {
                next.push((q, r / n, g / n, b / n));
            } else {
                left = true;
            }
        }
        if next.is_empty() {
            break;
        }
        for (q, r, g, b) in next {
            lv.img[q * 3] = r as f32;
            lv.img[q * 3 + 1] = g as f32;
            lv.img[q * 3 + 2] = b as f32;
            known[q] = 1;
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn patch_match(lv: &Level, targets: &[i64], nnf: &mut [i64], nnd: &mut [f64], src: &Sources, rand: &mut Rng, passes: usize, means: &[f32]) {
    let (w, h) = (lv.w as i64, lv.h as i64);
    let n = (w * h) as usize;
    let mut t_index = vec![-1i64; n];
    for (k, &t) in targets.iter().enumerate() {
        t_index[t as usize] = k as i64;
    }
    let try_cand = |k: usize, t: i64, s: i64, nnf: &mut [i64], nnd: &mut [f64]| {
        if s < 0 || s >= w * h || src.ok[s as usize] == 0 {
            return;
        }
        let d = bias_dist(&lv.img, means, lv.w, t, s, nnd[k]);
        if d < nnd[k] {
            nnd[k] = d;
            nnf[k] = s;
        }
    };
    let get = |i: i64| if i >= 0 && i < w * h { t_index[i as usize] } else { -1 };
    for pass in 0..passes {
        let fwd = pass % 2 == 0;
        for nn in 0..targets.len() {
            let k = if fwd { nn } else { targets.len() - 1 - nn };
            let t = targets[k];
            let x = t % w;
            let step: i64 = if fwd { -1 } else { 1 };
            let kl = if x + step >= 0 && x + step < w { t_index[(t + step) as usize] } else { -1 };
            if kl >= 0 {
                try_cand(k, t, nnf[kl as usize] - step, nnf, nnd);
            }
            let ku = get(t + step * w);
            if ku >= 0 {
                try_cand(k, t, nnf[ku as usize] - step * w, nnf, nnd);
            }
            let sx = nnf[k] % w;
            let sy = (nnf[k] - sx) / w;
            let mut r = w.max(h);
            while r >= 1 {
                let cx = round(sx as f64 + (rand.next() * 2.0 - 1.0) * r as f64) as i64;
                let cy = round(sy as f64 + (rand.next() * 2.0 - 1.0) * r as f64) as i64;
                r /= 2;
                if cx < PR || cy < PR || cx >= w - PR || cy >= h - PR {
                    continue;
                }
                try_cand(k, t, cy * w + cx, nnf, nnd);
            }
        }
    }
}

fn vote(lv: &mut Level, targets: &[i64], nnf: &[i64], nnd: &[f64], means: &[f32]) {
    let (w, h) = (lv.w, lv.h);
    let mut acc = vec![0f64; w * h * 3];
    let mut ws = vec![0f64; w * h];
    let mut sorted = nnd.to_vec();
    sorted.sort_by(|a, b| a.total_cmp(b));
    let np3 = NPIX * 3.0;
    let sigma2 = (sorted[(sorted.len() as f64 * 0.75).floor() as usize] / np3).max(1.0);
    let pr = PR;
    for k in 0..targets.len() {
        let (t, s) = (targets[k], nnf[k]);
        let wt = (-(nnd[k].max(0.0)) / np3 / (2.0 * sigma2)).exp();
        let b = [0, 1, 2].map(|c| clamp_bias(means[t as usize * 3 + c] as f64 - means[s as usize * 3 + c] as f64));
        for j in -pr..=pr {
            for i in -pr..=pr {
                let q = (t + j * w as i64 + i) as usize;
                if lv.hole[q] == 0 {
                    continue;
                }
                let p = (s + j * w as i64 + i) as usize;
                for c in 0..3 {
                    acc[q * 3 + c] += wt * (lv.img[p * 3 + c] as f64 + b[c]);
                }
                ws[q] += wt;
            }
        }
    }
    for q in 0..w * h {
        if lv.hole[q] != 0 && ws[q] > 0.0 {
            for c in 0..3 {
                lv.img[q * 3 + c] = (acc[q * 3 + c] / ws[q]) as f32;
            }
        }
    }
}

/// fills the hole of a w×h RGB crop (0-255 floats) in place
pub fn inpaint(img: Vec<f32>, w: usize, h: usize, hole: Vec<u8>, seed: i32) -> Vec<f32> {
    let mut rand = Rng::new(seed);
    let mut levels = vec![Level { w, h, img, hole }];
    let hole_span = |lv: &Level| (lv.hole.iter().filter(|&&v| v != 0).count() as f64).sqrt();
    let lim = (4 * (2 * PR + 1)) as usize;
    while hole_span(levels.last().unwrap()) > REMOVE_COARSE_HOLE && levels.last().unwrap().w > lim && levels.last().unwrap().h > lim {
        let d = downsample(levels.last().unwrap());
        levels.push(d);
    }
    let mut prev: Option<(usize, Vec<i64>, Vec<i64>)> = None; // (level, targets, nnf)
    for l in (0..levels.len()).rev() {
        let src = valid_sources(levels[l].w, levels[l].h, &levels[l].hole);
        if src.list.is_empty() {
            onion_fill(&mut levels[l]);
            prev = None;
            continue;
        }
        let targets = targets_of(levels[l].w, levels[l].h, &levels[l].hole);
        let mut nnf = vec![0i64; targets.len()];
        let mut nnd = vec![f64::INFINITY; targets.len()];
        let lw = levels[l].w;
        match &prev {
            None => {
                onion_fill(&mut levels[l]);
                for v in nnf.iter_mut() {
                    *v = src.list[(rand.next() * src.list.len() as f64).floor() as usize];
                }
            }
            Some((pl, ptargets, pnnf)) => {
                let (pw, ph) = (levels[*pl].w, levels[*pl].h);
                let mut p_index = vec![-1i64; pw * ph];
                for (k, &t) in ptargets.iter().enumerate() {
                    p_index[t as usize] = k as i64;
                }
                let lh = levels[l].h;
                for k in 0..targets.len() {
                    let t = targets[k] as usize;
                    let (x, y) = (t % lw, t / lw);
                    let (px, py) = ((x >> 1).min(pw - 1), (y >> 1).min(ph - 1));
                    let pk = p_index[py * pw + px];
                    let mut s: i64 = -1;
                    if pk >= 0 {
                        let ps = pnnf[pk as usize] as usize;
                        let (psx, psy) = (ps % pw, ps / pw);
                        let (sx, sy) = (2 * psx + (x & 1), 2 * psy + (y & 1));
                        if sx < lw && sy < lh && src.ok[sy * lw + sx] != 0 {
                            s = (sy * lw + sx) as i64;
                        }
                    }
                    nnf[k] = if s >= 0 { s } else { src.list[(rand.next() * src.list.len() as f64).floor() as usize] };
                }
                onion_fill(&mut levels[l]);
                let m0 = patch_means(&levels[l].img, lw, levels[l].h);
                for k in 0..targets.len() {
                    nnd[k] = bias_dist(&levels[l].img, &m0, lw, targets[k], nnf[k], f64::INFINITY);
                }
                vote(&mut levels[l], &targets, &nnf, &nnd, &m0);
            }
        }
        let mut means = patch_means(&levels[l].img, lw, levels[l].h);
        for k in 0..targets.len() {
            nnd[k] = bias_dist(&levels[l].img, &means, lw, targets[k], nnf[k], f64::INFINITY);
        }
        let iters = if l == 0 { EM_FINE } else { EM_COARSE };
        for it in 0..iters {
            patch_match(&levels[l], &targets, &mut nnf, &mut nnd, &src, &mut rand, PM_PASSES, &means);
            if l > 0 || it < iters - 1 {
                vote(&mut levels[l], &targets, &nnf, &nnd, &means);
                means = patch_means(&levels[l].img, lw, levels[l].h);
                for k in 0..targets.len() {
                    nnd[k] = bias_dist(&levels[l].img, &means, lw, targets[k], nnf[k], f64::INFINITY);
                }
            }
        }
        if l == 0 {
            let lv = &mut levels[0];
            let mut own = vec![-1i64; lv.w * lv.h];
            for (k, &t) in targets.iter().enumerate() {
                own[t as usize] = nnf[k];
            }
            for q in 0..lv.w * lv.h {
                if lv.hole[q] == 0 || own[q] < 0 {
                    continue;
                }
                let s = own[q] as usize;
                for c in 0..3 {
                    lv.img[q * 3 + c] = (lv.img[s * 3 + c] as f64 + clamp_bias(means[q * 3 + c] as f64 - means[s * 3 + c] as f64)) as f32;
                }
            }
        }
        prev = Some((l, targets, nnf));
    }
    levels.swap_remove(0).img
}

// -------------------------------------------------------- texture transfer

fn box_radii(sigma: f64) -> [i64; 3] {
    let n = 3.0;
    let w_ideal = ((12.0 * sigma * sigma) / n + 1.0).sqrt();
    let mut wl = w_ideal.floor() as i64;
    if wl % 2 == 0 {
        wl -= 1;
    }
    let wlf = wl as f64;
    let m = round((12.0 * sigma * sigma - n * wlf * wlf - 4.0 * n * wlf - 3.0 * n) / (-4.0 * wlf - 4.0)) as i64;
    [0, 1, 2].map(|i| ((if i < m { wl } else { wl + 2 }) - 1) >> 1)
}

/// `count` lines of `len` samples; sample k of line j at j·stride + k·step
fn box_pass(src: &[f32], dst: &mut [f32], len: usize, count: usize, stride: usize, step: usize, r: i64) {
    let inv = 1.0 / (2 * r + 1) as f64;
    let li = len as i64;
    for j in 0..count {
        let o = j * stride;
        let mut acc = 0f64;
        for i in -r..=r {
            acc += src[o + (i.clamp(0, li - 1) as usize) * step] as f64;
        }
        for k in 0..li {
            dst[o + k as usize * step] = (acc * inv) as f32;
            acc += src[o + ((k + r + 1).min(li - 1) as usize) * step] as f64 - src[o + ((k - r).max(0) as usize) * step] as f64;
        }
    }
}

fn gauss_blur(plane: &[f32], w: usize, h: usize, sigma: f64) -> Vec<f32> {
    let mut a = plane.to_vec();
    let mut b = vec![0f32; plane.len()];
    for r in box_radii(sigma) {
        if r < 1 {
            continue;
        }
        box_pass(&a, &mut b, w, h, w, 1, r);
        box_pass(&b, &mut a, h, w, 1, w, r);
    }
    a
}

fn chamfer(w: usize, h: usize, is_seed: impl Fn(usize) -> bool) -> Vec<f32> {
    let mut d: Vec<f32> = (0..w * h).map(|i| if is_seed(i) { 0.0 } else { 1e9 }).collect();
    let (a, b) = (1f64, std::f64::consts::SQRT_2);
    for y in 0..h {
        for x in 0..w {
            let i = y * w + x;
            let mut v = d[i] as f64;
            if x > 0 {
                v = v.min(d[i - 1] as f64 + a);
            }
            if y > 0 {
                v = v.min(d[i - w] as f64 + a);
                if x > 0 {
                    v = v.min(d[i - w - 1] as f64 + b);
                }
                if x < w - 1 {
                    v = v.min(d[i - w + 1] as f64 + b);
                }
            }
            d[i] = v as f32;
        }
    }
    for y in (0..h).rev() {
        for x in (0..w).rev() {
            let i = y * w + x;
            let mut v = d[i] as f64;
            if x < w - 1 {
                v = v.min(d[i + 1] as f64 + a);
            }
            if y < h - 1 {
                v = v.min(d[i + w] as f64 + a);
                if x < w - 1 {
                    v = v.min(d[i + w + 1] as f64 + b);
                }
                if x > 0 {
                    v = v.min(d[i + w - 1] as f64 + b);
                }
            }
            d[i] = v as f32;
        }
    }
    d
}

type Planes = [Vec<f32>; 3];
fn blur3(p: &Planes, w: usize, h: usize, s: f64) -> Planes {
    [gauss_blur(&p[0], w, h, s), gauss_blur(&p[1], w, h, s), gauss_blur(&p[2], w, h, s)]
}

pub struct Fill {
    pub rgb: Vec<f32>,
    pub alpha: Option<Vec<f32>>,
}

#[allow(clippy::too_many_arguments)]
fn texture_fill(buf: &[u8], width: usize, height: usize, channels: usize, hole_keys: &[usize], base: &[f32], key: &str, sigma_in: f64, band: f64, transfer: bool) -> Option<Fill> {
    let n = hole_keys.len();
    let (mut x0, mut y0, mut x1, mut y1) = (i64::MAX, i64::MAX, i64::MIN, i64::MIN);
    for &k in hole_keys {
        let (x, y) = ((k % width) as i64, (k / width) as i64);
        x0 = x0.min(x);
        x1 = x1.max(x);
        y0 = y0.min(y);
        y1 = y1.max(y);
    }
    let rmax = TT_GRID * round(TT_SIGMA_MAX * 0.75) as i64;
    let pad = (round((n as f64).sqrt()).max(TT_PAD_MIN).min(TT_PAD_MAX)) as i64 + rmax + (3.0 * TT_SIGMA_MAX).ceil() as i64;
    let (bx0, by0) = (x0 - pad, y0 - pad);
    let (bw, bh) = ((x1 - x0 + 1 + 2 * pad) as usize, (y1 - y0 + 1 + 2 * pad) as usize);
    let nn = bw * bh;
    let mut hole = vec![-1i32; nn];
    let mut outside = vec![0u8; nn];
    for (i, &k) in hole_keys.iter().enumerate() {
        let (x, y) = ((k % width) as i64, (k / width) as i64);
        hole[((y - by0) as usize) * bw + (x - bx0) as usize] = i as i32;
    }
    let mut ii: Planes = [vec![0f32; nn], vec![0f32; nn], vec![0f32; nn]];
    let mut pp: Planes = [vec![0f32; nn], vec![0f32; nn], vec![0f32; nn]];
    for y in 0..bh {
        for x in 0..bw {
            let gx = (x as i64 + bx0).clamp(0, width as i64 - 1);
            let gy = (y as i64 + by0).clamp(0, height as i64 - 1);
            let i = y * bw + x;
            let o = (gy as usize * width + gx as usize) * channels;
            let hi = hole[((gy - by0) as usize) * bw + (gx - bx0) as usize];
            if gx != x as i64 + bx0 || gy != y as i64 + by0 {
                outside[i] = 1;
            }
            for c in 0..3 {
                pp[c][i] = buf[o + c] as f32;
                ii[c][i] = if hi >= 0 { base[hi as usize * 3 + c] } else { buf[o + c] as f32 };
            }
        }
    }
    let mut sigma = sigma_in;
    let mut boosts: Vec<(f64, f64, f64)> = vec![];
    if transfer {
        let lum: Vec<f32> = (0..nn).map(|i| ((ii[0][i] as f64 + ii[1][i] as f64 + ii[2][i] as f64) / 3.0) as f32).collect();
        let d_deep = chamfer(bw, bh, |i| hole[i] < 0);
        let d_out0 = chamfer(bw, bh, |i| hole[i] >= 0 || outside[i] != 0);
        let mut prev_b = lum.clone();
        let (mut found, mut run, mut prev_sc) = (1.0, true, 0.0);
        for sc in TT_SIGMA_STEPS {
            let b = gauss_blur(&lum, bw, bh, sc);
            let (mut eh, mut nh, mut ep, mut np) = (0f64, 0f64, 0f64, 0f64);
            let mut i = 0;
            while i < nn {
                let v = prev_b[i] as f64 - b[i] as f64;
                if hole[i] >= 0 {
                    if d_deep[i] as f64 > 2.0 * sc + 1.0 {
                        eh += v * v;
                        nh += 1.0;
                    }
                } else if outside[i] == 0 && d_out0[i] as f64 > 2.0 * sc + 1.0 {
                    ep += v * v;
                    np += 1.0;
                }
                i += 2;
            }
            prev_b = b;
            if nh < 50.0 || np < 200.0 {
                break;
            }
            let ratio = eh / nh / (ep / np);
            if run && ratio < 0.5 && sc <= TT_SIGMA_MAX {
                found = sc;
            } else {
                run = false;
                if (TT_BOOST_FROM..TT_BOOST_UNTIL).contains(&ratio) {
                    boosts.push((prev_sc, sc, TT_BOOST_MAX.min((1.0 / ratio).sqrt()) - 1.0));
                }
            }
            prev_sc = sc;
        }
        sigma = TT_SIGMA_MAX.min(found);
    }
    let step = (round(sigma * 0.75) as i64).max(1);
    let r = TT_GRID * step;
    let l = blur3(&ii, bw, bh, sigma);
    let d_out = chamfer(bw, bh, |i| hole[i] >= 0);
    let st0 = ((8f64.min(sigma * 2.5)) * 0.75).ceil() as i64 + 1;
    let rim = r.max(st0) + 1;
    let mut srcs: Vec<i64> = vec![];
    let (bwi, bhi) = (bw as i64, bh as i64);
    for y in rim..bhi - rim {
        for x in rim..bwi - rim {
            let q = (y * bwi + x) as usize;
            if outside[q] == 0 && d_out[q] as f64 > (r + 1) as f64 {
                srcs.push(q as i64);
            }
        }
    }
    if srcs.len() < 256 {
        return None;
    }
    let sample_n = srcs.len().min(20000);
    let pick = |k: usize| srcs[(k * srcs.len()) / sample_n] as usize;
    let hf: Vec<f32> = (0..sample_n)
        .map(|k| {
            let q = pick(k);
            ((pp[0][q] as f64 - l[0][q] as f64 + pp[1][q] as f64 - l[1][q] as f64 + pp[2][q] as f64 - l[2][q] as f64) / 3.0) as f32
        })
        .collect();
    let grain = robust_sigma(&hf).max(1.0);
    let lp_noise = grain / (3.5 * sigma) + 0.75;

    let mut alpha = vec![1f32; n];
    if band > 0.0 {
        let lp = blur3(&pp, bw, bh, sigma);
        let d_in = chamfer(bw, bh, |i| hole[i] < 0 && outside[i] == 0);
        let agree_tol = 3.0 * lp_noise + 2.5;
        for p in 0..nn {
            let i = hole[p];
            if i < 0 {
                continue;
            }
            let e = d_in[p] as f64 - 0.5;
            if e >= band {
                continue;
            }
            let g = if e <= 0.0 { 0.0 } else { (e / band) * (e / band) * (3.0 - 2.0 * (e / band)) };
            let diff = ((lp[0][p] as f64 - l[0][p] as f64).abs() + (lp[1][p] as f64 - l[1][p] as f64).abs() + (lp[2][p] as f64 - l[2][p] as f64).abs()) / 3.0;
            alpha[i as usize] = (1.0 - (1.0 - g) * (-((diff / agree_tol).powi(2))).exp()) as f32;
        }
    }
    if !transfer {
        return Some(Fill { rgb: base.to_vec(), alpha: Some(alpha) });
    }

    let mut offs: Vec<i64> = vec![];
    for j in -TT_GRID..=TT_GRID {
        for i in -TT_GRID..=TT_GRID {
            offs.push(j * step * bwi + i * step);
        }
    }
    let kk = offs.len();
    let (l0, l1, l2) = (&l[0], &l[1], &l[2]);
    let dist = |p: i64, q: i64, cap: f64| -> f64 {
        let mut d = 0f64;
        for &o in &offs {
            let (a, b) = ((p + o) as usize, (q + o) as usize);
            let (e0, e1, e2) = (l0[a] as f64 - l0[b] as f64, l1[a] as f64 - l1[b] as f64, l2[a] as f64 - l2[b] as f64);
            d += e0 * e0 + e1 * e1 + e2 * e2;
            if d >= cap {
                return d;
            }
        }
        d
    };
    let g5 = (2 * TT_GRID + 1) as usize;
    let lite: Vec<i64> = offs.iter().enumerate().filter(|(k, _)| (k % g5) % 2 == 0 && (k / g5) % 2 == 0).map(|(_, &o)| o).collect();
    let lite_k = kk as f64 / lite.len() as f64;
    let dist_lite = |p: i64, q: i64| -> f64 {
        let mut d = 0f64;
        for &o in &lite {
            let (a, b) = ((p + o) as usize, (q + o) as usize);
            let (e0, e1, e2) = (l0[a] as f64 - l0[b] as f64, l1[a] as f64 - l1[b] as f64, l2[a] as f64 - l2[b] as f64);
            d += e0 * e0 + e1 * e1 + e2 * e2;
        }
        d * lite_k
    };
    let tgt: Vec<i64> = (0..nn).filter(|&i| hole[i] >= 0).map(|i| i as i64).collect();
    let g: i64 = if n > 20000 { 3 } else if n > 4000 { 2 } else { 1 };
    let grid: Vec<i64> = tgt.iter().copied().filter(|&p| (p % bwi) % g == 0 && ((p - p % bwi) / bwi) % g == 0).collect();
    let m = grid.len();
    let mut g_of = vec![-1i64; nn];
    for (k, &p) in grid.iter().enumerate() {
        g_of[p as usize] = k as i64;
    }
    let g_at = |i: i64| if i >= 0 && (i as usize) < nn { g_of[i as usize] } else { -1 };
    let mut ok = vec![0u8; nn];
    for &q in &srcs {
        ok[q as usize] = 1;
    }
    let mut rand = Rng::new(seed_of(key) ^ 0x5bd1e995);
    let mut nnf = vec![0i64; m];
    let mut nnd = vec![0f32; m];
    for k in 0..m {
        nnf[k] = srcs[(rand.next() * srcs.len() as f64).floor() as usize];
        nnd[k] = dist(grid[k], nnf[k], f64::INFINITY) as f32;
    }
    let max_r = bwi.max(bhi);
    let nni = nn as i64;
    for it in 0..TT_ITERS {
        let fwd = it & 1 == 0;
        let dir = if fwd { g } else { -g };
        for kk2 in 0..m {
            let k = if fwd { kk2 } else { m - 1 - kk2 };
            let p = grid[k];
            let try_q = |q: i64, nnf: &mut Vec<i64>, nnd: &mut Vec<f32>| {
                if q < 0 || q >= nni || ok[q as usize] == 0 {
                    return;
                }
                let d = dist(p, q, nnd[k] as f64);
                if d < nnd[k] as f64 {
                    nnd[k] = d as f32;
                    nnf[k] = q;
                }
            };
            let (nh, nv) = (g_at(p - dir), g_at(p - dir * bwi));
            if nh >= 0 {
                let q = nnf[nh as usize] + dir;
                try_q(q, &mut nnf, &mut nnd);
            }
            if nv >= 0 {
                let q = nnf[nv as usize] + dir * bwi;
                try_q(q, &mut nnf, &mut nnd);
            }
            let q0 = nnf[k];
            let qx = q0 % bwi;
            let qy = (q0 - qx) / bwi;
            let mut rr = max_r;
            while rr >= 1 {
                let x = qx + round((rand.next() * 2.0 - 1.0) * rr as f64) as i64;
                let y = qy + round((rand.next() * 2.0 - 1.0) * rr as f64) as i64;
                if x >= 0 && y >= 0 && x < bwi && y < bhi {
                    try_q(y * bwi + x, &mut nnf, &mut nnd);
                }
                rr >>= 1;
            }
        }
    }
    // votes, in first-seen order; a stable sort by count
    let mut votes: Vec<(i64, usize)> = vec![];
    let mut vidx: std::collections::HashMap<i64, usize> = Default::default();
    for k in 0..m {
        let d = nnf[k] - grid[k];
        match vidx.get(&d) {
            Some(&j) => votes[j].1 += 1,
            None => {
                vidx.insert(d, votes.len());
                votes.push((d, 1));
            }
        }
    }
    votes.sort_by(|a, b| b.1.cmp(&a.1));
    let mut disp: Vec<(i64, i64, i64)> = vec![];
    for &(d, _) in &votes {
        if disp.len() >= TT_DISPS {
            break;
        }
        let dy = round(d as f64 / bwi as f64) as i64;
        let dx = d - dy * bwi;
        if disp.iter().any(|e| (e.1 - dx).abs() < 3 && (e.2 - dy).abs() < 3) {
            continue;
        }
        disp.push((d, dx, dy));
    }
    let dn = disp.len();
    const BIG: f64 = 1e12;
    let s_t = 8f64.min(sigma * 2.5);
    let lt = blur3(&ii, bw, bh, s_t);
    let step_t = (round(s_t * 0.75) as i64).max(1);
    let mut lite_t: Vec<i64> = vec![];
    for j in -1..=1 {
        for i in -1..=1 {
            lite_t.push(j * step_t * bwi + i * step_t);
        }
    }
    let lite_t_k = kk as f64 / lite_t.len() as f64;
    let dist_t = |p: i64, q: i64| -> f64 {
        let mut d = 0f64;
        for &o in &lite_t {
            let (a, b) = (p + o, q + o);
            if b < 0 || b >= nni {
                return BIG;
            }
            let (a, b) = (a as usize, b as usize);
            let (e0, e1, e2) = (lt[0][a] as f64 - lt[0][b] as f64, lt[1][a] as f64 - lt[1][b] as f64, lt[2][a] as f64 - lt[2][b] as f64);
            d += e0 * e0 + e1 * e1 + e2 * e2;
        }
        d * lite_t_k
    };
    let sm = (round(sigma * 1.5) as i64).max(2);
    let cost: Vec<Vec<f32>> = disp
        .iter()
        .map(|&(d, _, _)| {
            let mut c = vec![BIG as f32; nn];
            for &p in &tgt {
                let q = p + d;
                if q >= 0 && q < nni && ok[q as usize] != 0 {
                    c[p as usize] = (dist_lite(p, q) + dist_t(p, q)) as f32;
                }
            }
            for v in c.iter_mut() {
                *v = (*v as f64).ln_1p() as f32;
            }
            let mut tmp = vec![0f32; nn];
            box_pass(&c, &mut tmp, bw, bh, bw, 1, sm);
            box_pass(&tmp, &mut c, bh, bw, 1, bw, sm);
            c
        })
        .collect();
    let temp = 0.6;
    let mut lb: Vec<Planes> = vec![l.clone(), lt.clone()];
    for f in [6.0, 15.0, 35.0] {
        lb.push(blur3(&ii, bw, bh, sigma * f));
    }
    let nb = lb.len();
    let grad_at = |a: &Planes, p: usize| -> f64 {
        let mut gs = 0f64;
        for c in 0..3 {
            gs += (a[c][p + 1] as f64 - a[c][p - 1] as f64).abs() + (a[c][p + bw] as f64 - a[c][p - bw] as f64).abs();
        }
        gs / 6.0
    };
    let g_med: Vec<f64> = lb
        .iter()
        .map(|a| {
            let mut gs: Vec<f32> = (0..sample_n).map(|k| grad_at(a, pick(k)) as f32).collect();
            let k = gs.len() >> 1;
            (kth_smallest(&mut gs, k) as f64).max(0.05)
        })
        .collect();
    let edge_of = |b: usize, p: usize| -> f64 {
        let r = grad_at(&lb[b], p) / g_med[b];
        if r <= 2.5 {
            0.0
        } else if r >= 5.0 {
            1.0
        } else {
            ((r - 2.5) / 2.5).powi(2) * (3.0 - 2.0 * ((r - 2.5) / 2.5))
        }
    };
    let mut eh: Vec<f32> = (0..nn)
        .map(|i| {
            let mut e = 0f64;
            for c in 0..3 {
                let v = pp[c][i] as f64 - lt[c][i] as f64;
                e += v * v;
            }
            (e / 3.0) as f32
        })
        .collect();
    let er = (round(s_t) as i64).max(2);
    let mut tmp_eh = vec![0f32; nn];
    box_pass(&eh, &mut tmp_eh, bw, bh, bw, 1, er);
    box_pass(&tmp_eh, &mut eh, bh, bw, 1, bw, er);
    let e_max = {
        let mut es: Vec<f32> = (0..sample_n).map(|k| eh[pick(k)]).collect();
        let k = es.len() >> 1;
        2.5 * (kth_smallest(&mut es, k) as f64).max(1.0)
    };
    let busy = |q: usize| if eh[q] as f64 > e_max { 1.5 * (eh[q] as f64 / e_max).ln() } else { 0.0 };
    let tol_log = (8.0 * kk as f64 * 3.0 * (3.0 * lp_noise).powi(2)).ln_1p();
    let mut rgb = vec![0f32; n * 3];
    let mut w = vec![0f32; dn + 1];
    let mut dd = vec![0i64; dn + 1];
    let mut c0 = vec![0f64; dn + 1];
    for &p in &tgt {
        let pu = p as usize;
        let i = hole[pu] as usize;
        let x = p % bwi;
        let y = (p - x) / bwi;
        let gk = g_at((y - y % g) * bwi + x - x % g);
        let mut best = f64::INFINITY;
        for j in 0..=dn {
            dd[j] = if j < dn { disp[j].0 } else if gk >= 0 { nnf[gk as usize] - grid[gk as usize] } else { 0 };
            let q = p + dd[j];
            if j == dn && gk < 0 {
                c0[j] = f64::INFINITY;
                continue;
            }
            c0[j] = if q >= 0 && q < nni && ok[q as usize] != 0 {
                (if j < dn { cost[j][pu] as f64 } else { (dist_lite(p, q) + dist_t(p, q)).ln_1p() + OWN_PENALTY }) + busy(q as usize)
            } else {
                f64::INFINITY
            };
            if c0[j] < best {
                best = c0[j];
            }
        }
        if best == f64::INFINITY {
            for c in 0..3 {
                rgb[i * 3 + c] = l[c][pu];
            }
            continue;
        }
        let (mut sw, mut sw2) = (0f64, 0f64);
        for j in 0..=dn {
            w[j] = if c0[j] == f64::INFINITY { 0.0 } else { (-(c0[j] - best) / temp).exp() as f32 };
            sw += w[j] as f64;
        }
        for j in 0..=dn {
            w[j] = (w[j] as f64 / sw) as f32;
            sw2 += w[j] as f64 * w[j] as f64;
        }
        let norm = 1.0 / sw2.sqrt();
        let e_bad = if best <= tol_log { 0.0 } else { 1f64.min((best - tol_log) / 2.0) };
        let mut keep = vec![0f32; nb];
        keep[1] = edge_of(1, pu).max(e_bad) as f32;
        for b in 2..nb {
            let mut es = 0f64;
            for j in 0..=dn {
                if w[j] as f64 > 1e-3 {
                    es += w[j] as f64 * edge_of(b, (p + dd[j]) as usize);
                }
            }
            keep[b] = edge_of(b, pu).max(es).max(e_bad) as f32;
        }
        let mut jb = 0;
        for j in 1..=dn {
            if w[j] > w[jb] {
                jb = j;
            }
        }
        let qb = (p + dd[jb]) as usize;
        let mut flat = vec![0f32; nb];
        for b in 2..nb {
            let (mut mm, mut mf) = (0f64, 0f64);
            for c in 0..3 {
                mm += (lb[b - 1][c][qb] as f64 - lb[b][c][qb] as f64).abs();
                mf += (lb[b - 1][c][pu] as f64 - lb[b][c][pu] as f64).abs();
            }
            mm /= 3.0;
            mf /= 3.0;
            let fa = if mm <= 1.5 { 1.0 } else if mm >= 4.0 { 0.0 } else { (4.0 - mm) / 2.5 };
            let fb = if mf <= 3.0 { 1.0 } else if mf >= 6.0 { 0.0 } else { (6.0 - mf) / 3.0 };
            flat[b] = ((1.0 - keep[b] as f64) * fa * fb) as f32;
        }
        for c in 0..3 {
            let mut v = lb[nb - 1][c][pu] as f64;
            let (mut h0, mut h1) = (0f64, 0f64);
            for j in 0..=dn {
                if w[j] as f64 <= 1e-3 {
                    continue;
                }
                let q = (p + dd[j]) as usize;
                h0 += w[j] as f64 * (pp[c][q] as f64 - l[c][q] as f64);
                h1 += w[j] as f64 * (lb[0][c][q] as f64 - lb[1][c][q] as f64);
            }
            let k1 = keep[1] as f64;
            v += h0 * norm + k1 * (lb[0][c][pu] as f64 - lb[1][c][pu] as f64) + (1.0 - k1) * h1 * norm;
            for b in 2..nb {
                let fl = flat[b] as f64;
                v += (1.0 - fl) * (lb[b - 1][c][pu] as f64 - lb[b][c][pu] as f64) + fl * (lb[b - 1][c][qb] as f64 - lb[b][c][qb] as f64);
            }
            rgb[i * 3 + c] = v as f32;
        }
    }
    for &(lo_s, hi_s, gain) in &boosts {
        if lo_s < sigma {
            continue;
        }
        let lo = if lo_s == sigma { l.clone() } else { blur3(&ii, bw, bh, lo_s) };
        let hi = blur3(&ii, bw, bh, hi_s);
        for &p in &tgt {
            let pu = p as usize;
            let i = hole[pu] as usize;
            let wgt = gain * (1.0 - edge_of(1, pu));
            if wgt <= 0.0 {
                continue;
            }
            for c in 0..3 {
                rgb[i * 3 + c] = (rgb[i * 3 + c] as f64 + wgt * (lo[c][pu] as f64 - hi[c][pu] as f64)) as f32;
            }
        }
    }
    // tone matched along the hole's edge, spread inward
    let s_b = 6f64.max(s_t * 2.0);
    let real_m: Vec<f32> = (0..nn).map(|i| if hole[i] < 0 && outside[i] == 0 { 1.0 } else { 0.0 }).collect();
    let fill_m: Vec<f32> = (0..nn).map(|i| if hole[i] >= 0 { 1.0 } else { 0.0 }).collect();
    let n_real_w = gauss_blur(&real_m, bw, bh, s_b);
    let n_fill_w = gauss_blur(&fill_m, bw, bh, s_b);
    let real_c: Vec<Vec<f32>> = (0..3).map(|c| gauss_blur(&(0..nn).map(|i| real_m[i] * pp[c][i]).collect::<Vec<_>>(), bw, bh, s_b)).collect();
    let fill_c: Vec<Vec<f32>> = (0..3)
        .map(|c| gauss_blur(&(0..nn).map(|i| if hole[i] >= 0 { rgb[hole[i] as usize * 3 + c] } else { 0.0 }).collect::<Vec<_>>(), bw, bh, s_b))
        .collect();
    let edge_d = chamfer(bw, bh, |i| hole[i] < 0 && outside[i] == 0);
    let mut samp: Vec<[f64; 5]> = vec![];
    for &p in &tgt {
        let pu = p as usize;
        if edge_d[pu] as f64 > 2.0 || (n_real_w[pu] as f64) < 0.15 || (n_fill_w[pu] as f64) < 0.15 {
            continue;
        }
        let d = [0, 1, 2].map(|c| real_c[c][pu] as f64 / n_real_w[pu] as f64 - fill_c[c][pu] as f64 / n_fill_w[pu] as f64);
        samp.push([(p % bwi) as f64, (p / bwi) as f64, d[0], d[1], d[2]]);
    }
    if samp.len() >= 8 {
        let mag: Vec<f32> = samp.iter().map(|t| ((t[2].abs() + t[3].abs() + t[4].abs()) / 3.0) as f32).collect();
        let med = {
            let mut a = mag.clone();
            let k = a.len() >> 1;
            kth_smallest(&mut a, k) as f64
        };
        let keep: Vec<&[f64; 5]> = samp.iter().enumerate().filter(|(j, _)| mag[*j] as f64 <= 3.0 * med + 4.0).map(|(_, t)| t).collect();
        let stride = (keep.len().div_ceil(300)).max(1);
        let used: Vec<&[f64; 5]> = keep.iter().enumerate().filter(|(j, _)| j % stride == 0).map(|(_, t)| *t).collect();
        if !used.is_empty() {
            for &p in &tgt {
                let pu = p as usize;
                let (x, y) = ((p % bwi) as f64, ((p - p % bwi) / bwi) as f64);
                let i = hole[pu] as usize;
                let (mut sw, mut d0, mut d1, mut d2) = (0f64, 0f64, 0f64, 0f64);
                for t in &used {
                    let (dx, dy) = (t[0] - x, t[1] - y);
                    let wgt = 1.0 / (dx * dx + dy * dy + 1.0).powf(1.5);
                    sw += wgt;
                    d0 += wgt * t[2];
                    d1 += wgt * t[3];
                    d2 += wgt * t[4];
                }
                rgb[i * 3] = (rgb[i * 3] as f64 + d0 / sw) as f32;
                rgb[i * 3 + 1] = (rgb[i * 3 + 1] as f64 + d1 / sw) as f32;
                rgb[i * 3 + 2] = (rgb[i * 3 + 2] as f64 + d2 / sw) as f32;
            }
        }
    }
    Some(Fill { rgb, alpha: Some(alpha) })
}

// ---------------------------------------------------------------- entry point

/// `hashRegion`: a sampled FNV-style hash of a buffer region
pub fn hash_region(buf: &[u8], width: usize, channels: usize, x0: usize, y0: usize, x1: usize, y1: usize) -> u32 {
    let mut h: i32 = 2166136261u32 as i32;
    let step = (((x1 - x0 + 1) * (y1 - y0 + 1)) / 4096).max(1);
    let mut k = 0usize;
    for y in y0..=y1 {
        for x in x0..=x1 {
            if k % step == 0 {
                let o = (y * width + x) * channels;
                h = imul(h ^ buf[o] as i32, 16777619) ^ imul(buf[o + 1] as i32, 31) ^ imul(buf[o + 2] as i32, 131);
            }
            k += 1;
        }
    }
    h as u32
}

fn fill_crop(buf: &[u8], width: usize, channels: usize, hole_keys: &[usize], c: (usize, usize, usize, usize), s: f64, w: usize, h: usize) -> (Vec<f32>, Vec<u8>) {
    let (cx0, cy0, cx1, cy1) = c;
    let mut img = vec![0f32; w * h * 3];
    let mut cnt = vec![0f32; w * h];
    let mut hole = vec![0u8; w * h];
    let fw = cx1 - cx0 + 1;
    let mut in_hole = vec![0u8; fw * (cy1 - cy0 + 1)];
    for &k in hole_keys {
        let x = k % width;
        in_hole[(k / width - cy0) * fw + x - cx0] = 1;
    }
    for y in cy0..=cy1 {
        for x in cx0..=cx1 {
            let gx = (((x - cx0) as f64 * s).floor() as usize).min(w - 1);
            let gy = (((y - cy0) as f64 * s).floor() as usize).min(h - 1);
            let g = gy * w + gx;
            let o = (y * width + x) * channels;
            if in_hole[(y - cy0) * fw + x - cx0] != 0 {
                hole[g] = 1;
                continue;
            }
            for c in 0..3 {
                img[g * 3 + c] = (img[g * 3 + c] as f64 + buf[o + c] as f64) as f32;
            }
            cnt[g] += 1.0;
        }
    }
    for g in 0..w * h {
        if cnt[g] != 0.0 {
            for c in 0..3 {
                img[g * 3 + c] = (img[g * 3 + c] as f64 / cnt[g] as f64) as f32;
            }
        } else {
            hole[g] = 1;
        }
    }
    (img, hole)
}

fn sample_bilinear(src: &[u8], w: usize, h: usize, fx: f64, fy: f64) -> [f32; 3] {
    let x = fx.max(0.0).min((w - 1) as f64);
    let y = fy.max(0.0).min((h - 1) as f64);
    let (x0, y0) = (x.floor() as usize, y.floor() as usize);
    let (x1, y1) = ((x0 + 1).min(w - 1), (y0 + 1).min(h - 1));
    let (tx, ty) = (x - x0 as f64, y - y0 as f64);
    [0, 1, 2].map(|c| {
        let a = src[(y0 * w + x0) * 3 + c] as f64;
        let b = src[(y0 * w + x1) * 3 + c] as f64;
        let d = src[(y1 * w + x0) * 3 + c] as f64;
        let e = src[(y1 * w + x1) * 3 + c] as f64;
        let top = a + (b - a) * tx;
        (top + (d + (e - d) * tx - top) * ty) as f32
    })
}

/// `holeKeys`: buffer pixel indices (row-major scan order) to fill; returns
/// [r, g, b] (0-255) and an alpha (the automatic edge) per hole pixel
// ---- progressive fills (removeTool.mjs's async mode) ----
// The on-screen composite never waits on a fill: first every stroke whose
// result is cached, the rest left as they are (CachedOnly); then PatchMatch
// fills (Patch); then the networks (Full). Export and anything else that
// needs the finished photo stays on Full.

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum FillLevel {
    CachedOnly,
    Patch,
    Full,
}

thread_local! {
    static LEVEL: std::cell::Cell<FillLevel> = const { std::cell::Cell::new(FillLevel::Full) };
    static PENDING: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static CANCEL: std::cell::RefCell<Option<std::sync::Arc<std::sync::atomic::AtomicBool>>> = const { std::cell::RefCell::new(None) };
}

/// this thread's fill level (until changed)
pub fn set_fill_level(l: FillLevel) {
    LEVEL.with(|c| c.set(l));
}
fn fill_level() -> FillLevel {
    LEVEL.with(|c| c.get())
}
fn mark_pending() {
    PENDING.with(|c| c.set(true));
}
/// whether a stroke since the last call was left unfilled or not final
pub fn take_pending() -> bool {
    PENDING.with(|c| c.replace(false))
}
/// a flag that stops this thread's composite between strokes
pub fn set_cancel(flag: Option<std::sync::Arc<std::sync::atomic::AtomicBool>>) {
    CANCEL.with(|c| *c.borrow_mut() = flag);
}
pub fn cancelled() -> bool {
    CANCEL.with(|c| c.borrow().as_ref().is_some_and(|f| f.load(std::sync::atomic::Ordering::Relaxed)))
}

/// PatchMatch crops and network results by key (the JS `cache` entries and
/// `neural.results`) — shared by every thread
struct Lru {
    map: std::collections::HashMap<String, std::sync::Arc<Vec<u8>>>,
    order: std::collections::VecDeque<String>,
}
static PM_CACHE: std::sync::Mutex<Option<Lru>> = std::sync::Mutex::new(None);
static NN_CACHE: std::sync::Mutex<Option<Lru>> = std::sync::Mutex::new(None);
const FILL_CACHE_MAX: usize = 64;

fn lru_get(c: &std::sync::Mutex<Option<Lru>>, key: &str) -> Option<std::sync::Arc<Vec<u8>>> {
    c.lock().ok()?.as_ref()?.map.get(key).cloned()
}
fn lru_put(c: &std::sync::Mutex<Option<Lru>>, key: String, v: Vec<u8>) -> std::sync::Arc<Vec<u8>> {
    let v = std::sync::Arc::new(v);
    if let Ok(mut g) = c.lock() {
        let l = g.get_or_insert_with(|| Lru { map: Default::default(), order: Default::default() });
        if l.map.insert(key.clone(), v.clone()).is_none() {
            l.order.push_back(key);
        }
        while l.order.len() > FILL_CACHE_MAX {
            if let Some(k) = l.order.pop_front() {
                l.map.remove(&k);
            }
        }
    }
    v
}

/// the fill for a Remove stroke: None while it isn't available at this
/// thread's fill level; `.1` = final (nothing better is coming)
pub fn remove_fill(buf: &[u8], width: usize, height: usize, channels: usize, hole_keys: &[usize], stroke_key: &str, band: f64) -> Option<(Vec<([u8; 3], f32)>, bool)> {
    let (mut x0, mut y0, mut x1, mut y1) = (usize::MAX, usize::MAX, 0usize, 0usize);
    for &k in hole_keys {
        let (x, y) = (k % width, k / width);
        x0 = x0.min(x);
        x1 = x1.max(x);
        y0 = y0.min(y);
        y1 = y1.max(y);
    }
    let eff = (hole_keys.len() as f64).sqrt();
    let pad = (REMOVE_PAD_MIN.max(round(REMOVE_PAD_FACTOR * eff)) as i64 + PR + 2) as usize;
    let (cx0, cy0) = (x0.saturating_sub(pad), y0.saturating_sub(pad));
    let (cx1, cy1) = ((x1 + pad).min(width - 1), (y1 + pad).min(height - 1));
    let key = format!("{stroke_key}|{width}x{height}|{cx0},{cy0},{cx1},{cy1}|{}", hash_region(buf, width, channels, cx0, cy0, cx1, cy1));
    let s = 1f64.min((REMOVE_MAX_HOLE_PX / (hole_keys.len().max(1) as f64)).sqrt());
    let (fw, fh) = (cx1 - cx0 + 1, cy1 - cy0 + 1);
    let w = (round(fw as f64 * s) as usize).max(1);
    let h = (round(fh as f64 * s) as usize).max(1);
    let level = fill_level();
    let (_, hole) = if level == FillLevel::CachedOnly { (vec![], vec![]) } else { fill_crop(buf, width, channels, hole_keys, (cx0, cy0, cx1, cy1), s, w, h) };
    let pm = match lru_get(&PM_CACHE, &key) {
        Some(pm) => pm,
        None if level == FillLevel::CachedOnly => {
            mark_pending();
            return None;
        }
        None => {
            let (img, hole) = fill_crop(buf, width, channels, hole_keys, (cx0, cy0, cx1, cy1), s, w, h);
            let filled = inpaint(img, w, h, hole, seed_of(&key));
            lru_put(&PM_CACHE, key.clone(), filled.iter().map(|&v| clamped_u8(v as f64)).collect())
        }
    };
    // the network gets the PatchMatch-filled crop (see the JS for why)
    let engine = engine_for(hole_keys.len(), width * height);
    let nkey = engine.map(|e| format!("{key}|{e:?}"));
    let mut nn = nkey.as_ref().and_then(|k| lru_get(&NN_CACHE, k));
    let mut is_final = engine.is_none() || nn.is_some();
    if !is_final && level == FillLevel::Full {
        let hole = if hole.is_empty() { fill_crop(buf, width, channels, hole_keys, (cx0, cy0, cx1, cy1), s, w, h).1 } else { hole };
        match crate::neural::inpaint(&pm, &hole, w, h, engine.unwrap()) {
            Ok(r) => nn = Some(lru_put(&NN_CACHE, nkey.clone().unwrap(), r)),
            Err(_) => {} // a failing network: PatchMatch it is, for good
        }
        is_final = true;
    }
    if !is_final {
        mark_pending();
    }
    let nn = nn.map(|v| v.to_vec());
    let src: &[u8] = nn.as_deref().unwrap_or(&pm);

    let mut base = vec![0f32; hole_keys.len() * 3];
    for (idx, &k) in hole_keys.iter().enumerate() {
        let (x, y) = ((k % width) as f64, (k / width) as f64);
        let px = sample_bilinear(src, w, h, (x - cx0 as f64 + 0.5) * s - 0.5, (y - cy0 as f64 + 0.5) * s - 0.5);
        base[idx * 3..idx * 3 + 3].copy_from_slice(&px);
    }
    let sigma = if nn.is_some() {
        net_sigma((x1 - x0 + 1) as f64, (y1 - y0 + 1) as f64, w, h, s)
    } else if s < 0.9 {
        4f64.min(1.5f64.max(1.1 / s))
    } else {
        0.0
    };
    let done = texture_fill(buf, width, height, channels, hole_keys, &base, &key, if sigma != 0.0 { sigma } else { 1.5 }, band, sigma != 0.0)
        .unwrap_or(Fill { rgb: base.clone(), alpha: None });
    let out = (0..hole_keys.len())
        .map(|idx| {
            let v = |c: usize| round(done.rgb[idx * 3 + c] as f64).clamp(0.0, 255.0) as u8;
            ([v(0), v(1), v(2)], done.alpha.as_ref().map_or(1.0, |a| a[idx]))
        })
        .collect();
    Some((out, is_final))
}
