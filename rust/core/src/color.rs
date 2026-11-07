//! Tone/color adjustments — a port of electron/colorAdjust.mjs (process
//! versions 1 and 2, guide planes for Texture/Clarity/Dehaze and pv-2
//! Highlights/Shadows). Same constants, same order of operations, so a photo
//! looks the same in both apps. See the JS module's header for the reasoning
//! behind each step.

use serde::Deserialize;

const EV_RANGE: f64 = 2.5;
const TEMP_STRENGTH: f64 = 0.45;
const TINT_STRENGTH: f64 = 0.35;
const CONTRAST_STRENGTH: f64 = 1.0;
const HIGHLIGHT_STRENGTH: f64 = 0.9;
const SHADOW_STRENGTH: f64 = 0.9;
const BLACKPOINT_STRENGTH: f64 = 0.3;
const WHITEPOINT_STRENGTH: f64 = 0.3;
const SATURATION_STRENGTH: f64 = 1.0;
pub const CURRENT_PV: u32 = 2;
const PV2_SHOULDER_MAX: f64 = 0.35;
const PV2_HIGHLIGHT_STOPS: f64 = 1.5;
const PV2_SHADOW_STOPS: f64 = 1.75;
const PV2_CONTRAST_AMP: f64 = 0.12;
const PV2_WHITES_STRENGTH: f64 = 0.25;
const PV2_BLACKS_STRENGTH: f64 = 0.2;
const TEXTURE_STRENGTH: f64 = 1.2;
const CLARITY_STRENGTH: f64 = 0.8;
const VIBRANCE_STRENGTH: f64 = 1.0;
const DEHAZE_T_MIN: f64 = 0.3;
const DEHAZE_OMEGA: f64 = 0.9;

/// a stored `edits.adjust`; missing sliders are 0, a missing `pv` means 1
#[derive(Debug, Clone, Default, Deserialize, serde::Serialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Adjust {
    pub pv: Option<u32>,
    pub temp: f64,
    pub tint: f64,
    pub saturation: f64,
    pub vibrance: f64,
    pub exposure: f64,
    pub contrast: f64,
    pub highlights: f64,
    pub shadows: f64,
    pub white_point: f64,
    pub black_point: f64,
    pub texture: f64,
    pub clarity: f64,
    pub dehaze: f64,
}

impl Adjust {
    pub fn is_default(&self) -> bool {
        [self.temp, self.tint, self.saturation, self.vibrance, self.exposure, self.contrast, self.highlights, self.shadows, self.white_point, self.black_point, self.texture, self.clarity, self.dehaze]
            .iter()
            .all(|v| *v == 0.0)
    }
}

#[derive(Debug, Clone)]
pub struct Compiled {
    pv: u32,
    wb_gain: [f64; 3],
    sat_gain: f64,
    exposure_gain: f64,
    contrast_amt: f64,
    highlight_gain: f64,
    shadow_gain: f64,
    white_shift: f64,
    black_shift: f64,
    vibrance: f64,
    texture_amt: f64,
    clarity_amt: f64,
    dehaze_amt: f64,
    airlight: f64,
    wb_mat: Option<[f64; 9]>,
    shoulder_knee: f64,
    hi_stops: f64,
    sh_stops: f64,
    contrast_s: f64,
    whites_amt: f64,
    blacks_amt: f64,
}

pub fn compile(a: &Adjust) -> Compiled {
    let pv = a.pv.filter(|&p| p > 0).unwrap_or(1);
    let temp = a.temp / 100.0;
    let tint = a.tint / 100.0;
    let ev = a.exposure / 100.0 * EV_RANGE;
    let mut c = Compiled {
        pv,
        wb_gain: [
            1.0 + temp * TEMP_STRENGTH + tint * TINT_STRENGTH * 0.3,
            1.0 - tint * TINT_STRENGTH,
            1.0 - temp * TEMP_STRENGTH + tint * TINT_STRENGTH * 0.3,
        ],
        sat_gain: 1.0 + a.saturation / 100.0 * SATURATION_STRENGTH,
        exposure_gain: 2f64.powf(ev),
        contrast_amt: a.contrast / 100.0 * CONTRAST_STRENGTH,
        highlight_gain: a.highlights / 100.0 * HIGHLIGHT_STRENGTH,
        shadow_gain: a.shadows / 100.0 * SHADOW_STRENGTH,
        white_shift: a.white_point / 100.0 * WHITEPOINT_STRENGTH,
        black_shift: -(a.black_point / 100.0) * BLACKPOINT_STRENGTH,
        vibrance: a.vibrance / 100.0 * VIBRANCE_STRENGTH,
        texture_amt: a.texture / 100.0 * TEXTURE_STRENGTH,
        clarity_amt: a.clarity / 100.0 * CLARITY_STRENGTH,
        dehaze_amt: a.dehaze / 100.0,
        airlight: 1.0,
        wb_mat: None,
        shoulder_knee: 1.0,
        hi_stops: 0.0,
        sh_stops: 0.0,
        contrast_s: 0.0,
        whites_amt: 0.0,
        blacks_amt: 0.0,
    };
    if pv >= 2 {
        c.wb_gain = [1.0; 3];
        if a.temp != 0.0 || a.tint != 0.0 {
            let m = crate::wb::wb_matrix(a.temp, a.tint);
            c.wb_mat = Some([m[0][0], m[0][1], m[0][2], m[1][0], m[1][1], m[1][2], m[2][0], m[2][1], m[2][2]]);
        }
        c.shoulder_knee = 1.0 - PV2_SHOULDER_MAX * (ev / 2.0).clamp(0.0, 1.0);
        c.hi_stops = a.highlights / 100.0 * PV2_HIGHLIGHT_STOPS;
        c.sh_stops = a.shadows / 100.0 * PV2_SHADOW_STOPS;
        c.contrast_s = a.contrast / 100.0 * PV2_CONTRAST_AMP;
        c.whites_amt = a.white_point / 100.0 * PV2_WHITES_STRENGTH;
        c.blacks_amt = a.black_point / 100.0 * PV2_BLACKS_STRENGTH;
    }
    c
}

impl Compiled {
    pub fn needs_guides(&self) -> bool {
        self.texture_amt != 0.0 || self.clarity_amt != 0.0 || self.dehaze_amt != 0.0 || self.hi_stops != 0.0 || self.sh_stops != 0.0
    }
}

/// White Balance Selector: the temp/tint values that make the sampled input
/// color (0-255) neutral, in this process version's white-balance model
pub fn neutralize_white_balance(rgb: [f64; 3], pv: u32) -> (f64, f64) {
    let lin = rgb.map(|v| srgb_to_linear(v / 255.0));
    let c100 = |v: f64| v.clamp(-100.0, 100.0);
    if pv >= 2 {
        let (t, n) = crate::wb::neutralizing_incrementals(lin);
        return (c100(t), c100(n));
    }
    let (t, n) = (TEMP_STRENGTH, TINT_STRENGTH);
    let (lr, lg, lb) = (lin[0], lin[1], lin[2]);
    let (a11, a12, b1) = (t * lr, 0.3 * n * lr + n * lg, lg - lr);
    let (a21, a22, b2) = (-t * lb, 0.3 * n * lb + n * lg, lg - lb);
    let det = a11 * a22 - a12 * a21;
    if det.abs() <= 1e-12 {
        return (0.0, 0.0);
    }
    (c100((b1 * a22 - a12 * b2) / det * 100.0), c100((a11 * b2 - b1 * a21) / det * 100.0))
}

fn smoothstep(e0: f64, e1: f64, x: f64) -> f64 {
    let t = ((x - e0) / (e1 - e0)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}
pub fn srgb_to_linear(c: f64) -> f64 {
    if c <= 0.04045 { c / 12.92 } else { ((c + 0.055) / 1.055).max(0.0).powf(2.4) }
}
pub fn linear_to_srgb(c: f64) -> f64 {
    if c <= 0.0031308 { c * 12.92 } else { 1.055 * c.max(0.0).powf(1.0 / 2.4) - 0.055 }
}

pub struct Lut([f64; 256]);
impl Lut {
    fn new() -> Lut {
        let mut t = [0.0; 256];
        for (i, v) in t.iter_mut().enumerate() {
            *v = srgb_to_linear(i as f64 / 255.0);
        }
        Lut(t)
    }
}
fn lut() -> &'static Lut {
    static L: std::sync::OnceLock<Lut> = std::sync::OnceLock::new();
    L.get_or_init(Lut::new)
}

fn to_byte(v: f64) -> u8 {
    (v.clamp(0.0, 1.0) * 255.0).round() as u8
}

/// one pixel, 0-255 in/out; `gd` = [fine, mid, coarse, dark] guide sample (0..1)
pub fn adjust_pixel(r: u8, g: u8, b: u8, c: &Compiled, gd: Option<&[f64; 4]>) -> [u8; 3] {
    let lut = &lut().0;
    let (mut lr, mut lg, mut lb) = (lut[r as usize], lut[g as usize], lut[b as usize]);
    let lum_in = if gd.is_some() { linear_to_srgb(0.2126 * lr + 0.7152 * lg + 0.0722 * lb) } else { 0.0 };

    if let (true, Some(gd)) = (c.dehaze_amt != 0.0, gd) {
        let a = c.airlight;
        let t = (1.0 - DEHAZE_OMEGA * srgb_to_linear(gd[3]) / a).max(DEHAZE_T_MIN);
        if c.dehaze_amt > 0.0 {
            let k = c.dehaze_amt;
            lr += ((lr - a) / t + a - lr) * k;
            lg += ((lg - a) / t + a - lg) * k;
            lb += ((lb - a) / t + a - lb) * k;
        } else {
            let k = -c.dehaze_amt * 0.5 * (0.4 + 0.6 * (1.0 - t));
            lr += (a - lr) * k;
            lg += (a - lg) * k;
            lb += (a - lb) * k;
        }
        lr = lr.max(0.0);
        lg = lg.max(0.0);
        lb = lb.max(0.0);
    }

    if let Some(m) = &c.wb_mat {
        let r2 = m[0] * lr + m[1] * lg + m[2] * lb;
        let g2 = m[3] * lr + m[4] * lg + m[5] * lb;
        let b2 = m[6] * lr + m[7] * lg + m[8] * lb;
        lr = r2.max(0.0);
        lg = g2.max(0.0);
        lb = b2.max(0.0);
    } else {
        lr *= c.wb_gain[0];
        lg *= c.wb_gain[1];
        lb *= c.wb_gain[2];
    }
    lr *= c.exposure_gain;
    lg *= c.exposure_gain;
    lb *= c.exposure_gain;

    if c.vibrance != 0.0 {
        let mx = lr.max(lg).max(lb);
        let mn = lr.min(lg).min(lb);
        let sat = if mx > 0.0 { (mx - mn) / mx } else { 0.0 };
        let skin = if lr >= lg && lg >= lb { 0.5 } else { 1.0 };
        let gain = 1.0 + c.vibrance * (1.0 - sat) * (1.0 - sat) * skin;
        let gray = 0.2126 * lr + 0.7152 * lg + 0.0722 * lb;
        lr = gray + (lr - gray) * gain;
        lg = gray + (lg - gray) * gain;
        lb = gray + (lb - gray) * gain;
    }
    if c.sat_gain != 1.0 {
        let gray = 0.2126 * lr + 0.7152 * lg + 0.0722 * lb;
        lr = gray + (lr - gray) * c.sat_gain;
        lg = gray + (lg - gray) * c.sat_gain;
        lb = gray + (lb - gray) * c.sat_gain;
    }
    if let (true, Some(gd)) = (c.hi_stops != 0.0 || c.sh_stops != 0.0, gd) {
        let base = (srgb_to_linear(gd[2]) * c.exposure_gain).max(1e-4);
        let lb2 = base.log2();
        let stops = c.hi_stops * smoothstep(-2.5, 0.0, lb2) + c.sh_stops * (1.0 - smoothstep(-6.5, -2.0, lb2));
        let k = 2f64.powf(stops);
        lr *= k;
        lg *= k;
        lb *= k;
    }
    if c.shoulder_knee < 1.0 {
        let y = 0.2126 * lr + 0.7152 * lg + 0.0722 * lb;
        let kn = c.shoulder_knee;
        if y > kn {
            let s = (kn + (1.0 - kn) * (1.0 - (-(y - kn) / (1.0 - kn)).exp())) / y;
            lr *= s;
            lg *= s;
            lb *= s;
        }
    }

    let (mut cr, mut cg, mut cb) = (linear_to_srgb(lr.max(0.0)), linear_to_srgb(lg.max(0.0)), linear_to_srgb(lb.max(0.0)));

    if c.pv >= 2 {
        if c.contrast_s != 0.0 {
            let (k, tau) = (c.contrast_s, std::f64::consts::TAU);
            cr = cr.clamp(0.0, 1.0);
            cg = cg.clamp(0.0, 1.0);
            cb = cb.clamp(0.0, 1.0);
            cr -= k * (tau * cr).sin();
            cg -= k * (tau * cg).sin();
            cb -= k * (tau * cb).sin();
        }
        if let (true, Some(gd)) = (c.texture_amt != 0.0 || c.clarity_amt != 0.0, gd) {
            let d = detail_shift(cr, cg, cb, c, gd, lum_in);
            cr += d;
            cg += d;
            cb += d;
        }
        if c.whites_amt != 0.0 || c.blacks_amt != 0.0 {
            let lum = 0.2126 * cr + 0.7152 * cg + 0.0722 * cb;
            let d = c.whites_amt * smoothstep(0.45, 1.0, lum) + c.blacks_amt * (1.0 - smoothstep(0.0, 0.55, lum));
            cr += d;
            cg += d;
            cb += d;
        }
        return [to_byte(cr), to_byte(cg), to_byte(cb)];
    }

    cr = (cr - 0.5) * (1.0 + c.contrast_amt) + 0.5;
    cg = (cg - 0.5) * (1.0 + c.contrast_amt) + 0.5;
    cb = (cb - 0.5) * (1.0 + c.contrast_amt) + 0.5;
    let lift = |v: f64, d: f64| if d >= 0.0 { v + d * (1.0 - v) } else { v + d * v };
    if c.highlight_gain != 0.0 {
        let lum = 0.2126 * cr + 0.7152 * cg + 0.0722 * cb;
        let d = smoothstep(0.35, 1.0, lum) * c.highlight_gain;
        cr = lift(cr, d);
        cg = lift(cg, d);
        cb = lift(cb, d);
    }
    if c.shadow_gain != 0.0 {
        let lum = 0.2126 * cr + 0.7152 * cg + 0.0722 * cb;
        let d = (1.0 - smoothstep(0.0, 0.5, lum)) * c.shadow_gain;
        cr = lift(cr, d);
        cg = lift(cg, d);
        cb = lift(cb, d);
    }
    if let (true, Some(gd)) = (c.texture_amt != 0.0 || c.clarity_amt != 0.0, gd) {
        let d = detail_shift(cr, cg, cb, c, gd, lum_in);
        cr += d;
        cg += d;
        cb += d;
    }
    if c.black_shift != 0.0 || c.white_shift != 0.0 {
        let (lo, hi) = (c.black_shift, 1.0 - c.white_shift);
        let denom = (hi - lo).max(0.05);
        cr = (cr - lo) / denom;
        cg = (cg - lo) / denom;
        cb = (cb - lo) / denom;
    }
    [to_byte(cr), to_byte(cg), to_byte(cb)]
}

fn detail_shift(cr: f64, cg: f64, cb: f64, c: &Compiled, gd: &[f64; 4], lum_in: f64) -> f64 {
    let lum = (0.2126 * cr + 0.7152 * cg + 0.0722 * cb).clamp(0.0, 1.0);
    let mid = 1.0 - (2.0 * lum - 1.0) * (2.0 * lum - 1.0);
    c.texture_amt * (lum_in - gd[0]) + c.clarity_amt * (lum_in - gd[1]) * (0.3 + 0.7 * mid)
}

// ---------------------------------------------------------------- guides

const GUIDE_MAX_DIM: f64 = 2048.0;
const GUIDE_R_FINE: f64 = 0.0015;
const GUIDE_R_MID: f64 = 0.008;
const GUIDE_R_COARSE: f64 = 0.03;
const GUIDE_R_DARK_PATCH: f64 = 0.0008;
const GUIDE_R_DARK_SMOOTH: f64 = 0.004;
const GUIDE_EPS_FINE: f64 = 0.0004;
const GUIDE_EPS_MID: f64 = 0.0025;
const GUIDE_EPS_COARSE: f64 = 0.005;
const GUIDE_EPS_DARK: f64 = 0.0001;

pub struct Guides {
    pub width: usize,
    pub height: usize,
    pub data: Vec<u8>, // RGBA: fine, mid, coarse, dark
    pub airlight: f64,
}

/// runs `f` over `0..n` split into contiguous bands, one per core
fn par_bands<F: Fn(std::ops::Range<usize>) + Sync>(n: usize, f: F) {
    let t = std::thread::available_parallelism().map_or(4, |v| v.get()).min(n.max(1));
    let step = n.div_ceil(t.max(1)).max(1);
    std::thread::scope(|s| {
        for lo in (0..n).step_by(step) {
            let f = &f;
            s.spawn(move || f(lo..(lo + step).min(n)));
        }
    });
}

/// a shared output buffer each band writes its own disjoint part of
struct Out(*mut f32);
unsafe impl Sync for Out {}
unsafe impl Send for Out {}
impl Out {
    /// SAFETY: callers write disjoint indices only
    unsafe fn set(&self, i: usize, v: f32) {
        unsafe { *self.0.add(i) = v }
    }
}

/// the same sums in the same order as a straight row/column pass (results
/// are bit-identical), rows and column bands in parallel, the vertical
/// pass walking rows so memory is read in order
fn box_mean(src: &[f32], w: usize, h: usize, r: usize) -> Vec<f32> {
    let mut tmp = vec![0f32; w * h];
    let mut out = vec![0f32; w * h];
    let tp = Out(tmp.as_mut_ptr());
    par_bands(h, |rows| {
        let tp = &tp;
        for y in rows {
            let row = y * w;
            let mut s = 0f64;
            for x in 0..=r.min(w - 1) {
                s += src[row + x] as f64;
            }
            for x in 0..w {
                let lo = x.saturating_sub(r);
                let hi = (x + r).min(w - 1);
                unsafe { tp.set(row + x, (s / (hi - lo + 1) as f64) as f32) };
                if x + r + 1 < w {
                    s += src[row + x + r + 1] as f64;
                }
                if x >= r {
                    s -= src[row + x - r] as f64;
                }
            }
        }
    });
    let tmp = &tmp;
    let op = Out(out.as_mut_ptr());
    par_bands(w, |cols| {
        let op = &op;
        let (c0, cw) = (cols.start, cols.len());
        let mut s = vec![0f64; cw];
        for y in 0..=r.min(h - 1) {
            for (j, sj) in s.iter_mut().enumerate() {
                *sj += tmp[y * w + c0 + j] as f64;
            }
        }
        for y in 0..h {
            let lo = y.saturating_sub(r);
            let hi = (y + r).min(h - 1);
            let d = (hi - lo + 1) as f64;
            for (j, sj) in s.iter_mut().enumerate() {
                let x = c0 + j;
                unsafe { op.set(y * w + x, (*sj / d) as f32) };
                if y + r + 1 < h {
                    *sj += tmp[(y + r + 1) * w + x] as f64;
                }
                if y >= r {
                    *sj -= tmp[(y - r) * w + x] as f64;
                }
            }
        }
    });
    out
}

fn guided_filter(i: &[f32], p: Option<&[f32]>, w: usize, h: usize, r: usize, eps: f64) -> Vec<f32> {
    let n = w * h;
    let mean_i = box_mean(i, w, h, r);
    let p_is_i = p.is_none();
    let p = p.unwrap_or(i);
    let mean_p = if p_is_i { mean_i.clone() } else { box_mean(p, w, h, r) };
    let ip: Vec<f32> = (0..n).map(|k| (i[k] as f64 * p[k] as f64) as f32).collect();
    let corr_ip = box_mean(&ip, w, h, r);
    let corr_ii = if p_is_i {
        corr_ip.clone()
    } else {
        let ii: Vec<f32> = (0..n).map(|k| (i[k] as f64 * i[k] as f64) as f32).collect();
        box_mean(&ii, w, h, r)
    };
    let mut a = vec![0f32; n];
    let mut b = vec![0f32; n];
    for k in 0..n {
        let (mi, mp) = (mean_i[k] as f64, mean_p[k] as f64);
        let var_i = corr_ii[k] as f64 - mi * mi;
        let cov = corr_ip[k] as f64 - mi * mp;
        a[k] = (cov / (var_i + eps)) as f32;
        b[k] = (mp - a[k] as f64 * mi) as f32;
    }
    let ma = box_mean(&a, w, h, r);
    let mb = box_mean(&b, w, h, r);
    (0..n).map(|k| (ma[k] as f64 * i[k] as f64 + mb[k] as f64) as f32).collect()
}

fn min_filter(src: &[f32], w: usize, h: usize, r: usize) -> Vec<f32> {
    let mut tmp = vec![0f32; w * h];
    let mut out = vec![0f32; w * h];
    for y in 0..h {
        for x in 0..w {
            let mut m = f32::INFINITY;
            for k in x.saturating_sub(r)..=(x + r).min(w - 1) {
                m = m.min(src[y * w + k]);
            }
            tmp[y * w + x] = m;
        }
    }
    for y in 0..h {
        for x in 0..w {
            let mut m = f32::INFINITY;
            for k in y.saturating_sub(r)..=(y + r).min(h - 1) {
                m = m.min(tmp[k * w + x]);
            }
            out[y * w + x] = m;
        }
    }
    out
}

/// `scale`: this buffer's px per ORIGINAL-image px; `orig_diag`: the
/// original image's diagonal in its own px
pub fn compute_guides(buf: &[u8], width: usize, height: usize, channels: usize, scale: f64, orig_diag: f64) -> Guides {
    let lut = &lut().0;
    let gs = (GUIDE_MAX_DIM / width.max(height) as f64).min(1.0);
    let gw = ((width as f64 * gs).round() as usize).max(1);
    let gh = ((height as f64 * gs).round() as usize).max(1);
    let n = gw * gh;
    let mut l = vec![0f32; n];
    let mut d = vec![0f32; n];
    // each guide row from its own source rows, in the original order
    let (lp, dp) = (Out(l.as_mut_ptr()), Out(d.as_mut_ptr()));
    par_bands(gh, |grows| {
        let (lp, dp) = (&lp, &dp);
        let mut lr = vec![0f32; gw];
        let mut dr = vec![0f32; gw];
        let mut cr = vec![0f32; gw];
        let mut y = (grows.start * height).div_ceil(gh);
        for gy in grows {
            lr.iter_mut().for_each(|v| *v = 0.0);
            dr.iter_mut().for_each(|v| *v = 0.0);
            cr.iter_mut().for_each(|v| *v = 0.0);
            while y < height && ((y * gh) / height).min(gh - 1) == gy {
                for x in 0..width {
                    let gx = ((x * gw) / width).min(gw - 1);
                    let o = (y * width + x) * channels;
                    let (r, g, b) = (buf[o], buf[o + 1], buf[o + 2]);
                    lr[gx] = (lr[gx] as f64 + (0.2126 * lut[r as usize] + 0.7152 * lut[g as usize] + 0.0722 * lut[b as usize])) as f32;
                    dr[gx] = (dr[gx] as f64 + lut[r.min(g).min(b) as usize]) as f32;
                    cr[gx] += 1.0;
                }
                y += 1;
            }
            for gx in 0..gw {
                let k = if cr[gx] > 0.0 { cr[gx] } else { 1.0 };
                unsafe {
                    lp.set(gy * gw + gx, linear_to_srgb(lr[gx] as f64 / k as f64) as f32);
                    dp.set(gy * gw + gx, linear_to_srgb(dr[gx] as f64 / k as f64) as f32);
                }
            }
        }
    });
    let px = |frac: f64| ((frac * orig_diag * scale * gs).round() as usize).max(1);
    let (fine, mid, coarse, dark) = std::thread::scope(|s| {
        let (l, d) = (&l, &d);
        let fine = s.spawn(move || guided_filter(l, None, gw, gh, px(GUIDE_R_FINE), GUIDE_EPS_FINE));
        let mid = s.spawn(move || guided_filter(l, None, gw, gh, px(GUIDE_R_MID), GUIDE_EPS_MID));
        let coarse = s.spawn(move || guided_filter(l, None, gw, gh, px(GUIDE_R_COARSE), GUIDE_EPS_COARSE));
        let dark = s.spawn(move || {
            let dmin = min_filter(d, gw, gh, px(GUIDE_R_DARK_PATCH));
            guided_filter(l, Some(&dmin), gw, gh, px(GUIDE_R_DARK_SMOOTH), GUIDE_EPS_DARK)
        });
        (fine.join().unwrap(), mid.join().unwrap(), coarse.join().unwrap(), dark.join().unwrap())
    });

    let mut hist = [0u32; 1024];
    for &v in &dark {
        hist[((v * 1024.0).floor() as i64).clamp(0, 1023) as usize] += 1;
    }
    let want = ((n as f64 * 0.001).round() as u32).max(1);
    let (mut bin, mut acc) = (1023usize, 0u32);
    while bin > 0 && acc + hist[bin] < want {
        acc += hist[bin];
        bin -= 1;
    }
    let thr = bin as f32 / 1024.0;
    let (mut a, mut an) = (0f64, 0f64);
    for q in 0..n {
        if dark[q] >= thr {
            a += l[q] as f64;
            an += 1.0;
        }
    }
    let airlight = srgb_to_linear((a / an.max(1.0)).clamp(0.6, 1.0));
    // Uint8ClampedArray stores round-half-to-even of the assigned double
    let byte = |v: f32| (v as f64 * 255.0 + 0.5).clamp(0.0, 255.0).round_ties_even() as u8;
    let mut data = vec![0u8; n * 4];
    for q in 0..n {
        data[q * 4] = byte(fine[q]);
        data[q * 4 + 1] = byte(mid[q]);
        data[q * 4 + 2] = byte(coarse[q]);
        data[q * 4 + 3] = byte(dark[q]);
    }
    Guides { width: gw, height: gh, data, airlight }
}

pub fn sample_guide(g: &Guides, x: usize, y: usize, width: usize, height: usize) -> [f64; 4] {
    let (gw, gh) = (g.width, g.height);
    let fx = (((x as f64 + 0.5) * gw as f64) / width as f64 - 0.5).clamp(0.0, (gw - 1) as f64);
    let fy = (((y as f64 + 0.5) * gh as f64) / height as f64 - 0.5).clamp(0.0, (gh - 1) as f64);
    let (x0, y0) = (fx.floor() as usize, fy.floor() as usize);
    let (x1, y1) = ((x0 + 1).min(gw - 1), (y0 + 1).min(gh - 1));
    let (tx, ty) = (fx - x0 as f64, fy - y0 as f64);
    let (q00, q10, q01, q11) = ((y0 * gw + x0) * 4, (y0 * gw + x1) * 4, (y1 * gw + x0) * 4, (y1 * gw + x1) * 4);
    let d = &g.data;
    [0, 1, 2, 3].map(|k| {
        let top = d[q00 + k] as f64 + (d[q10 + k] as f64 - d[q00 + k] as f64) * tx;
        let bot = d[q01 + k] as f64 + (d[q11 + k] as f64 - d[q01 + k] as f64) * tx;
        (top + (bot - top) * ty) / 255.0
    })
}

/// in place; rows in parallel. `scale`/`orig_diag`: see compute_guides
pub fn apply(buf: &mut [u8], width: usize, height: usize, channels: usize, adjust: &Adjust, scale: f64, orig_diag: f64) {
    if adjust.is_default() {
        return;
    }
    let c = compile(adjust);
    let guides = c.needs_guides().then(|| compute_guides(buf, width, height, channels, scale, orig_diag));
    apply_with(buf, width, height, channels, adjust, guides.as_ref());
}

/// the same with guides computed beforehand (they depend only on the
/// pixels, never on the sliders — the editor computes them once per image)
pub fn apply_with(buf: &mut [u8], width: usize, height: usize, channels: usize, adjust: &Adjust, guides: Option<&Guides>) {
    if adjust.is_default() {
        return;
    }
    let mut c = compile(adjust);
    let guides = if c.needs_guides() { guides } else { None };
    if let Some(g) = guides {
        c.airlight = g.airlight;
    }
    let c = &c;
    crate::par_rows(buf, width * channels, |y, row| {
        for x in 0..width {
            let o = x * channels;
            let gd = guides.map(|g| sample_guide(g, x, y, width, height));
            let out = adjust_pixel(row[o], row[o + 1], row[o + 2], c, gd.as_ref());
            row[o..o + 3].copy_from_slice(&out);
        }
    });
}

/// the GLImage shader's uniforms (App.jsx GLImage draw()), packed as the
/// WGSL `Params` struct in app/src/gpu.rs: the white-balance matrix's three
/// columns, then the scalars in vec4s. `guides`: the planes the shader
/// samples, when there are any for this image (u_useGuide, u_airlight).
pub fn gpu_params(adjust: &Adjust, guides: Option<&Guides>) -> [f32; 32] {
    let c = compile(adjust);
    let use_guide = c.needs_guides() && guides.is_some();
    // pv 2's Bradford matrix (row-major here) or pv 1's gains on the diagonal
    let m = c.wb_mat.unwrap_or([c.wb_gain[0], 0.0, 0.0, 0.0, c.wb_gain[1], 0.0, 0.0, 0.0, c.wb_gain[2]]);
    let f = |v: f64| v as f32;
    [
        f(m[0]), f(m[3]), f(m[6]), 0.0,
        f(m[1]), f(m[4]), f(m[7]), 0.0,
        f(m[2]), f(m[5]), f(m[8]), 0.0,
        f(c.sat_gain), f(c.exposure_gain), f(c.contrast_amt), f(c.highlight_gain),
        f(c.shadow_gain), f(c.white_shift), f(c.black_shift), c.pv as f32,
        f(c.vibrance), f(c.texture_amt), f(c.clarity_amt), f(c.dehaze_amt),
        if use_guide { f(guides.unwrap().airlight) } else { 1.0 }, f(c.shoulder_knee), f(c.hi_stops), f(c.sh_stops),
        f(c.contrast_s), f(c.whites_amt), f(c.blacks_amt), if use_guide { 1.0 } else { 0.0 },
    ]
}
