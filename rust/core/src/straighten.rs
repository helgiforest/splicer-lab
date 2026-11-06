//! Auto Straighten — a port of electron/autoStraighten.mjs (Lightroom
//! Upright's roll: LSD line segments → vanishing directions on the Gaussian
//! sphere → vertical/horizontal roll, plus a horizon finder, weighed
//! together). Same constants and decision rules as the JS.

use std::f64::consts::PI;

const ANALYSIS_SIZE: f64 = 1024.0;
const DIAG_35MM: f64 = 43.266615305567875; // hypot(24, 36)
const DEFAULT_FOCAL_35: f64 = 35.0;

pub fn analysis_gray(px: &[u8], width: usize, height: usize, ch: usize, size: f64) -> (Vec<f64>, usize, usize) {
    let s = (size / width.max(height) as f64).min(1.0);
    let w = ((width as f64 * s).round() as usize).max(1);
    let h = ((height as f64 * s).round() as usize).max(1);
    let mut out = vec![0f64; w * h];
    let mut cnt = vec![0f64; w * h];
    for y in 0..height {
        let gy = ((y as f64 * s).floor() as usize).min(h - 1);
        for x in 0..width {
            let gx = ((x as f64 * s).floor() as usize).min(w - 1);
            let o = (y * width + x) * ch;
            out[gy * w + gx] += 0.2126 * px[o] as f64 + 0.7152 * px[o + 1] as f64 + 0.0722 * px[o + 2] as f64;
            cnt[gy * w + gx] += 1.0;
        }
    }
    for i in 0..w * h {
        out[i] /= if cnt[i] != 0.0 { cnt[i] } else { 1.0 };
    }
    (out, w, h)
}

// ------------------------------------------------------------------- LSD

const LSD_SCALE: f64 = 0.8;
const LSD_SIGMA_SCALE: f64 = 0.6;
const LSD_QUANT: f64 = 2.0;
const LSD_ANG_TH: f64 = 22.5;
const LSD_LOG_EPS: f64 = 0.0;
const LSD_DENSITY_TH: f64 = 0.7;
const LSD_NBINS: usize = 1024;
const NOTDEF: f64 = -1024.0;
const M_3_2_PI: f64 = 4.71238898038;
const M_2_PI: f64 = 6.28318530718;

#[derive(Clone, Copy, Debug)]
pub struct Seg {
    pub x1: f64,
    pub y1: f64,
    pub x2: f64,
    pub y2: f64,
}

fn gaussian_sampler(img: &[f64], w: usize, h: usize, scale: f64, sigma_scale: f64) -> (Vec<f64>, usize, usize) {
    let sigma = if scale < 1.0 { sigma_scale / scale } else { sigma_scale };
    let prec = 3.0;
    let hs = (sigma * (2.0 * prec * 10f64.ln()).sqrt()).ceil() as i64;
    let n = (1 + 2 * hs) as usize;
    let ww = (w as f64 * scale).floor() as usize;
    let hh = (h as f64 * scale).floor() as usize;
    let mut tmp = vec![0f64; ww * h];
    let mut out = vec![0f64; ww * hh];
    let mut ker = vec![0f64; n];
    let kernel = |ker: &mut Vec<f64>, offset: f64| {
        let mut sum = 0.0;
        for i in 0..n {
            let v = (i as f64 - hs as f64 - offset) / sigma;
            ker[i] = (-0.5 * v * v).exp();
            sum += ker[i];
        }
        for k in ker.iter_mut() {
            *k /= sum;
        }
    };
    let dbl = |v: i64, size: usize| -> usize {
        let mut v = if v < 0 { -v - 1 } else { v };
        let p = 2 * size as i64;
        v %= p;
        (if v >= size as i64 { p - 1 - v } else { v }) as usize
    };
    for x in 0..ww {
        let xx = x as f64 / scale;
        let xc = (xx + 0.5).floor();
        kernel(&mut ker, xx - xc);
        for y in 0..h {
            let mut sum = 0.0;
            for i in 0..n {
                sum += img[y * w + dbl(xc as i64 - hs + i as i64, w)] * ker[i];
            }
            tmp[y * ww + x] = sum;
        }
    }
    for y in 0..hh {
        let yy = y as f64 / scale;
        let yc = (yy + 0.5).floor();
        kernel(&mut ker, yy - yc);
        for x in 0..ww {
            let mut sum = 0.0;
            for i in 0..n {
                sum += tmp[dbl(yc as i64 - hs + i as i64, h) * ww + x] * ker[i];
            }
            out[y * ww + x] = sum;
        }
    }
    (out, ww, hh)
}

fn log_gamma(x: f64) -> f64 {
    if x > 15.0 {
        return 0.918938533204673 + (x - 0.5) * x.ln() - x + 0.5 * x * (x * (1.0 / x).sinh() + 1.0 / (810.0 * x.powi(6))).ln();
    }
    let q = [75122.6331530, 80916.6278952, 36308.2951477, 8687.24529705, 1168.92649479, 83.8676043424, 2.50662827511];
    let mut a = (x + 0.5) * (x + 5.5).ln() - (x + 5.5);
    let mut b = 0.0;
    for (n, qn) in q.iter().enumerate() {
        a -= (x + n as f64).ln();
        b += qn * x.powi(n as i32);
    }
    a + b.ln()
}

fn nfa(n: u64, k: u64, p: f64, log_nt: f64) -> f64 {
    if n == 0 || k == 0 {
        return -log_nt;
    }
    if n == k {
        return -log_nt - n as f64 * p.log10();
    }
    let (nf, kf) = (n as f64, k as f64);
    let p_term = p / (1.0 - p);
    let log_inv_bin = |nn: f64, kk: f64| log_gamma(nn + 1.0) - log_gamma(kk + 1.0) - log_gamma(nn - kk + 1.0);
    let log_term = log_inv_bin(nf, kf) + kf * p.ln() + (nf - kf) * (1.0 - p).ln();
    let mut term = log_term.exp();
    if term == 0.0 {
        return if kf > nf * p { -log_term / std::f64::consts::LN_10 - log_nt } else { -log_nt };
    }
    let mut bin_tail = term;
    let tolerance = 0.1;
    let mut i = k + 1;
    while i <= n {
        let bin_term = (nf - i as f64 + 1.0) / i as f64;
        let mult_term = bin_term * p_term;
        term *= mult_term;
        bin_tail += term;
        if bin_term < 1.0 {
            let err = term * ((1.0 - mult_term.powf(nf - i as f64 + 1.0)) / (1.0 - mult_term) - 1.0);
            if err < tolerance * (-bin_tail.log10() - log_nt).abs() * bin_tail {
                break;
            }
        }
        i += 1;
    }
    -bin_tail.log10() - log_nt
}

fn angle_diff(a: f64, b: f64) -> f64 {
    let mut d = a - b;
    while d <= -PI {
        d += M_2_PI;
    }
    while d > PI {
        d -= M_2_PI;
    }
    d.abs()
}

#[derive(Clone, Copy)]
struct Rec {
    x1: f64,
    y1: f64,
    x2: f64,
    y2: f64,
    width: f64,
    x: f64,
    y: f64,
    theta: f64,
    dx: f64,
    dy: f64,
    prec: f64,
    p: f64,
}

pub fn lsd(gray: &[f64], w0: usize, h0: usize) -> Vec<Seg> {
    let (img, w, h) = gaussian_sampler(gray, w0, h0, LSD_SCALE, LSD_SIGMA_SCALE);
    let prec = PI * LSD_ANG_TH / 180.0;
    let p = LSD_ANG_TH / 180.0;
    let rho_th = LSD_QUANT / prec.sin();
    let mut angles = vec![NOTDEF; w * h];
    let mut modg = vec![0f64; w * h];
    let mut max_grad = 0f64;
    for y in 0..h.saturating_sub(1) {
        for x in 0..w.saturating_sub(1) {
            let (a, b, c, d) = (img[y * w + x], img[y * w + x + 1], img[(y + 1) * w + x], img[(y + 1) * w + x + 1]);
            let (com1, com2) = (d - a, b - c);
            let (gx, gy) = (com1 + com2, com1 - com2);
            let norm = ((gx * gx + gy * gy) / 4.0).sqrt();
            modg[y * w + x] = norm;
            if norm > rho_th {
                angles[y * w + x] = gx.atan2(-gy);
                if norm > max_grad {
                    max_grad = norm;
                }
            }
        }
    }
    let mut bins: Vec<Vec<usize>> = vec![vec![]; LSD_NBINS];
    for y in 0..h.saturating_sub(1) {
        for x in 0..w.saturating_sub(1) {
            let i = y * w + x;
            if angles[i] == NOTDEF {
                continue;
            }
            let b = ((modg[i] * LSD_NBINS as f64 / max_grad).floor() as usize).min(LSD_NBINS - 1);
            bins[b].push(i);
        }
    }
    let log_nt = 5.0 * ((w as f64).log10() + (h as f64).log10()) / 2.0 + 11f64.log10();
    let min_reg_size = (-log_nt / p.log10()).floor() as usize;
    let mut used = vec![0u8; w * h];
    let mut segments = vec![];
    let mut reg_x = vec![0i64; w * h];
    let mut reg_y = vec![0i64; w * h];
    let is_aligned = |angles: &[f64], x: i64, y: i64, theta: f64, prec: f64| -> bool {
        let a = angles[y as usize * w + x as usize];
        if a == NOTDEF {
            return false;
        }
        let mut t = theta - a;
        if t < 0.0 {
            t = -t;
        }
        if t > M_3_2_PI {
            t -= M_2_PI;
            if t < 0.0 {
                t = -t;
            }
        }
        t <= prec
    };
    let region_grow = |x0: i64, y0: i64, prec: f64, used: &mut Vec<u8>, reg_x: &mut Vec<i64>, reg_y: &mut Vec<i64>| -> (usize, f64) {
        let mut n = 1;
        reg_x[0] = x0;
        reg_y[0] = y0;
        let mut reg_angle = angles[y0 as usize * w + x0 as usize];
        let (mut sumdx, mut sumdy) = (reg_angle.cos(), reg_angle.sin());
        used[y0 as usize * w + x0 as usize] = 1;
        let mut i = 0;
        while i < n {
            for yy in reg_y[i] - 1..=reg_y[i] + 1 {
                for xx in reg_x[i] - 1..=reg_x[i] + 1 {
                    if xx < 0 || yy < 0 || xx >= w as i64 || yy >= h as i64 {
                        continue;
                    }
                    let k = yy as usize * w + xx as usize;
                    if used[k] != 1 && is_aligned(&angles, xx, yy, reg_angle, prec) {
                        used[k] = 1;
                        reg_x[n] = xx;
                        reg_y[n] = yy;
                        n += 1;
                        sumdx += angles[k].cos();
                        sumdy += angles[k].sin();
                        reg_angle = sumdy.atan2(sumdx);
                    }
                }
            }
            i += 1;
        }
        (n, reg_angle)
    };
    let region_to_rect = |n: usize, reg_angle: f64, prec: f64, p: f64, reg_x: &[i64], reg_y: &[i64]| -> Rec {
        let (mut x, mut y, mut sum) = (0.0, 0.0, 0.0);
        for i in 0..n {
            let wgt = modg[reg_y[i] as usize * w + reg_x[i] as usize];
            x += reg_x[i] as f64 * wgt;
            y += reg_y[i] as f64 * wgt;
            sum += wgt;
        }
        x /= sum;
        y /= sum;
        let (mut ixx, mut iyy, mut ixy) = (0.0, 0.0, 0.0);
        for i in 0..n {
            let wgt = modg[reg_y[i] as usize * w + reg_x[i] as usize];
            let (rx, ry) = (reg_x[i] as f64, reg_y[i] as f64);
            ixx += (ry - y) * (ry - y) * wgt;
            iyy += (rx - x) * (rx - x) * wgt;
            ixy -= (rx - x) * (ry - y) * wgt;
        }
        let lambda = 0.5 * (ixx + iyy - ((ixx - iyy) * (ixx - iyy) + 4.0 * ixy * ixy).sqrt());
        let mut theta = if ixx.abs() > iyy.abs() { (lambda - ixx).atan2(ixy) } else { ixy.atan2(lambda - iyy) };
        if angle_diff(theta, reg_angle) > prec {
            theta += PI;
        }
        let (dx, dy) = (theta.cos(), theta.sin());
        let (mut l_min, mut l_max, mut w_min, mut w_max) = (0f64, 0f64, 0f64, 0f64);
        for i in 0..n {
            let (rx, ry) = (reg_x[i] as f64, reg_y[i] as f64);
            let l = (rx - x) * dx + (ry - y) * dy;
            let ww = -(rx - x) * dy + (ry - y) * dx;
            if l > l_max {
                l_max = l;
            }
            if l < l_min {
                l_min = l;
            }
            if ww > w_max {
                w_max = ww;
            }
            if ww < w_min {
                w_min = ww;
            }
        }
        Rec { x1: x + l_min * dx, y1: y + l_min * dy, x2: x + l_max * dx, y2: y + l_max * dy, width: (w_max - w_min).max(1.0), x, y, theta, dx, dy, prec, p }
    };
    let rect_nfa = |rec: &Rec| -> f64 {
        let hw = rec.width / 2.0;
        let cx = [rec.x1 - rec.dy * hw, rec.x2 - rec.dy * hw, rec.x2 + rec.dy * hw, rec.x1 + rec.dy * hw];
        let cy = [rec.y1 + rec.dx * hw, rec.y2 + rec.dx * hw, rec.y2 - rec.dx * hw, rec.y1 - rec.dx * hw];
        let x0 = cx.iter().cloned().fold(f64::INFINITY, f64::min).floor().max(0.0) as i64;
        let x1 = (cx.iter().cloned().fold(f64::NEG_INFINITY, f64::max).ceil() as i64).min(w as i64 - 1);
        let y0 = cy.iter().cloned().fold(f64::INFINITY, f64::min).floor().max(0.0) as i64;
        let y1 = (cy.iter().cloned().fold(f64::NEG_INFINITY, f64::max).ceil() as i64).min(h as i64 - 1);
        let len = (rec.x2 - rec.x1).hypot(rec.y2 - rec.y1);
        let (mut pts, mut alg) = (0u64, 0u64);
        for yy in y0..=y1 {
            for xx in x0..=x1 {
                let l = (xx as f64 - rec.x1) * rec.dx + (yy as f64 - rec.y1) * rec.dy;
                let ww = -(xx as f64 - rec.x1) * rec.dy + (yy as f64 - rec.y1) * rec.dx;
                if l < -0.5 || l > len + 0.5 || ww < -hw - 0.5 || ww > hw + 0.5 {
                    continue;
                }
                pts += 1;
                if is_aligned(&angles, xx, yy, rec.theta, rec.prec) {
                    alg += 1;
                }
            }
        }
        nfa(pts, alg, rec.p, log_nt)
    };
    let rect_improve = |rec: &mut Rec| -> f64 {
        let (delta, delta2) = (0.5, 0.25);
        let mut log_nfa = rect_nfa(rec);
        if log_nfa > LSD_LOG_EPS {
            return log_nfa;
        }
        let mut r = *rec;
        for _ in 0..5 {
            r.p /= 2.0;
            r.prec = r.p * PI;
            let v = rect_nfa(&r);
            if v > log_nfa {
                log_nfa = v;
                *rec = r;
            }
        }
        if log_nfa > LSD_LOG_EPS {
            return log_nfa;
        }
        r = *rec;
        for _ in 0..5 {
            if r.width - delta >= 0.5 {
                r.width -= delta;
                let v = rect_nfa(&r);
                if v > log_nfa {
                    *rec = r;
                    log_nfa = v;
                }
            }
        }
        if log_nfa > LSD_LOG_EPS {
            return log_nfa;
        }
        for sign in [1.0, -1.0] {
            r = *rec;
            for _ in 0..5 {
                if r.width - delta >= 0.5 {
                    r.x1 += sign * -r.dy * delta2;
                    r.y1 += sign * r.dx * delta2;
                    r.x2 += sign * -r.dy * delta2;
                    r.y2 += sign * r.dx * delta2;
                    r.width -= delta;
                    let v = rect_nfa(&r);
                    if v > log_nfa {
                        *rec = r;
                        log_nfa = v;
                    }
                }
            }
            if log_nfa > LSD_LOG_EPS {
                return log_nfa;
            }
        }
        r = *rec;
        for _ in 0..5 {
            r.p /= 2.0;
            r.prec = r.p * PI;
            let v = rect_nfa(&r);
            if v > log_nfa {
                log_nfa = v;
                *rec = r;
            }
        }
        log_nfa
    };
    for b in (0..LSD_NBINS).rev() {
        let list = std::mem::take(&mut bins[b]);
        for i in list {
            if used[i] != 0 || angles[i] == NOTDEF {
                continue;
            }
            let (x0, y0) = ((i % w) as i64, (i / w) as i64);
            let (mut n, mut angle) = region_grow(x0, y0, prec, &mut used, &mut reg_x, &mut reg_y);
            if n < min_reg_size {
                continue;
            }
            let mut rec = region_to_rect(n, angle, prec, p, &reg_x, &reg_y);
            let mut density = n as f64 / ((rec.x1 - rec.x2).hypot(rec.y1 - rec.y2) * rec.width);
            if density < LSD_DENSITY_TH {
                let (mut sum, mut s2, mut cnt) = (0.0, 0.0, 0.0);
                let (xc, yc) = (reg_x[0], reg_y[0]);
                let ang0 = angles[yc as usize * w + xc as usize];
                for k in 0..n {
                    used[reg_y[k] as usize * w + reg_x[k] as usize] = 0;
                    if ((xc - reg_x[k]) as f64).hypot((yc - reg_y[k]) as f64) < rec.width {
                        let d = angle_diff(angles[reg_y[k] as usize * w + reg_x[k] as usize], ang0);
                        sum += d;
                        s2 += d * d;
                        cnt += 1.0;
                    }
                }
                let mean = sum / cnt;
                let tau = 2.0 * ((s2 - 2.0 * mean * sum) / cnt + mean * mean).sqrt();
                (n, angle) = region_grow(xc, yc, tau, &mut used, &mut reg_x, &mut reg_y);
                if n < 2 {
                    continue;
                }
                rec = region_to_rect(n, angle, prec, p, &reg_x, &reg_y);
                density = n as f64 / ((rec.x1 - rec.x2).hypot(rec.y1 - rec.y2) * rec.width);
                if density < LSD_DENSITY_TH {
                    let mut rad = (rec.x1 - rec.x2).hypot(rec.y1 - rec.y2) / 2.0;
                    while density < LSD_DENSITY_TH && n > 1 {
                        rad *= 0.75;
                        let mut m = 0;
                        for k in 0..n {
                            if ((xc - reg_x[k]) as f64).hypot((yc - reg_y[k]) as f64) <= rad {
                                reg_x[m] = reg_x[k];
                                reg_y[m] = reg_y[k];
                                m += 1;
                            } else {
                                used[reg_y[k] as usize * w + reg_x[k] as usize] = 0;
                            }
                        }
                        n = m;
                        if n < 2 {
                            break;
                        }
                        rec = region_to_rect(n, angle, prec, p, &reg_x, &reg_y);
                        density = n as f64 / ((rec.x1 - rec.x2).hypot(rec.y1 - rec.y2) * rec.width);
                    }
                    if n < 2 {
                        continue;
                    }
                }
            }
            let log_nfa = rect_improve(&mut rec);
            if log_nfa <= LSD_LOG_EPS {
                continue;
            }
            let k = 1.0 / LSD_SCALE;
            segments.push(Seg { x1: (rec.x1 + 0.5) * k, y1: (rec.y1 + 0.5) * k, x2: (rec.x2 + 0.5) * k, y2: (rec.y2 + 0.5) * k });
        }
    }
    segments
}

// ------------------------------------------------------- vanishing points

type V3 = [f64; 3];
fn norm3(v: V3) -> V3 {
    let l = (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt();
    let l = if l == 0.0 { 1.0 } else { l };
    [v[0] / l, v[1] / l, v[2] / l]
}
fn cross(a: V3, b: V3) -> V3 {
    [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}
fn dot(a: V3, b: V3) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
fn hyp3(v: V3) -> f64 {
    (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt()
}

const MIN_LEN_FRAC: f64 = 0.025;

#[derive(Clone, Copy)]
struct Line {
    n: V3,
    len: f64,
}

fn plane_normals(segs: &[Seg], w: usize, h: usize, f: f64) -> Vec<Line> {
    let (cx, cy) = (w as f64 / 2.0, h as f64 / 2.0);
    let min_len = MIN_LEN_FRAC * w.max(h) as f64;
    segs.iter()
        .filter_map(|s| {
            let len = (s.x2 - s.x1).hypot(s.y2 - s.y1);
            if len < min_len {
                return None;
            }
            let p = [(s.x1 - cx) / f, (s.y1 - cy) / f, 1.0];
            let q = [(s.x2 - cx) / f, (s.y2 - cy) / f, 1.0];
            Some(Line { n: norm3(cross(p, q)), len })
        })
        .collect()
}

fn vp_tol() -> f64 {
    (1.5 * PI / 180.0).sin()
}
fn support(lines: &[Line], d: V3) -> f64 {
    lines.iter().filter(|l| dot(l.n, d).abs() < vp_tol()).map(|l| l.len).sum()
}
fn refine(lines: &[Line], d: V3) -> V3 {
    let mut m = [0f64; 9];
    let mut any = false;
    for l in lines {
        if dot(l.n, d).abs() >= vp_tol() {
            continue;
        }
        for i in 0..3 {
            for j in 0..3 {
                m[i * 3 + j] += l.len * l.n[i] * l.n[j];
            }
        }
        any = true;
    }
    if !any {
        return d;
    }
    let mut v = d;
    let mut a = m;
    a[0] += 1e-9;
    a[4] += 1e-9;
    a[8] += 1e-9;
    let det = a[0] * (a[4] * a[8] - a[5] * a[7]) - a[1] * (a[3] * a[8] - a[5] * a[6]) + a[2] * (a[3] * a[7] - a[4] * a[6]);
    if det.abs() < 1e-18 {
        return d;
    }
    let inv = [
        (a[4] * a[8] - a[5] * a[7]) / det, (a[2] * a[7] - a[1] * a[8]) / det, (a[1] * a[5] - a[2] * a[4]) / det,
        (a[5] * a[6] - a[3] * a[8]) / det, (a[0] * a[8] - a[2] * a[6]) / det, (a[2] * a[3] - a[0] * a[5]) / det,
        (a[3] * a[7] - a[4] * a[6]) / det, (a[1] * a[6] - a[0] * a[7]) / det, (a[0] * a[4] - a[1] * a[3]) / det,
    ];
    for _ in 0..30 {
        v = norm3([inv[0] * v[0] + inv[1] * v[1] + inv[2] * v[2], inv[3] * v[0] + inv[4] * v[1] + inv[5] * v[2], inv[6] * v[0] + inv[7] * v[1] + inv[8] * v[2]]);
    }
    if dot(v, d) < 0.0 { [-v[0], -v[1], -v[2]] } else { v }
}

const VP_MAX: usize = 10;
const VP_MIN_SHARE: f64 = 0.015;
const VP_MIN_COUNT: usize = 4;
const VP_TRIALS: usize = 6000;
const IN_PLANE_Z: f64 = 0.64;

struct Vp {
    d: V3,
    s: f64,
    n: usize,
}

fn vanishing_directions(lines: &[Line], rand: &mut crate::jsnum::Rng) -> Vec<Vp> {
    let total: f64 = lines.iter().map(|l| l.len).sum();
    let mut remaining: Vec<Line> = lines.to_vec();
    let mut out = vec![];
    while out.len() < VP_MAX && remaining.len() >= 2 {
        let mut cum = Vec::with_capacity(remaining.len());
        let mut tot = 0.0;
        for l in &remaining {
            tot += l.len;
            cum.push(tot);
        }
        let mut best: Option<(V3, f64)> = None;
        for _ in 0..VP_TRIALS {
            let pick = |rand: &mut crate::jsnum::Rng| {
                let r = rand.next() * tot;
                let (mut lo, mut hi) = (0usize, cum.len() - 1);
                while lo < hi {
                    let m = (lo + hi) >> 1;
                    if cum[m] < r { lo = m + 1 } else { hi = m }
                }
                lo
            };
            let (a, b) = (pick(rand), pick(rand));
            if a == b {
                continue;
            }
            let c = cross(remaining[a].n, remaining[b].n);
            if hyp3(c) < 1e-6 {
                continue;
            }
            let d = norm3(c);
            if d[2].abs() >= IN_PLANE_Z {
                continue;
            }
            let s = support(&remaining, d);
            if best.is_none_or(|b| s > b.1) {
                best = Some((d, s));
            }
        }
        let Some((bd, bs)) = best else { break };
        if bs < VP_MIN_SHARE * total {
            break;
        }
        let mut d = bd;
        for _ in 0..3 {
            d = refine(&remaining, d);
        }
        if d[2].abs() >= IN_PLANE_Z {
            d = bd;
        }
        let inl: Vec<&Line> = remaining.iter().filter(|l| dot(l.n, d).abs() < vp_tol()).collect();
        if inl.len() < VP_MIN_COUNT {
            break;
        }
        out.push(Vp { d, s: inl.iter().map(|l| l.len).sum(), n: inl.len() });
        remaining.retain(|l| dot(l.n, d).abs() >= vp_tol());
    }
    if !out.iter().any(|v| v.d[1].abs() > v.d[0].abs()) && remaining.len() >= VP_MIN_COUNT {
        let vert: Vec<Line> = remaining.iter().copied().filter(|l| l.n[0].abs() > l.n[1].abs()).collect();
        let mut best: Option<(V3, f64)> = None;
        for i in 0..vert.len() {
            for j in i + 1..vert.len() {
                let c = cross(vert[i].n, vert[j].n);
                if hyp3(c) < 1e-6 {
                    continue;
                }
                let d = norm3(c);
                if d[2].abs() >= IN_PLANE_Z || d[1].abs() <= d[0].abs() {
                    continue;
                }
                let s = support(&vert, d);
                if best.is_none_or(|b| s > b.1) {
                    best = Some((d, s));
                }
            }
        }
        if let Some((bd, _)) = best {
            let mut d = bd;
            for _ in 0..3 {
                d = refine(&vert, d);
            }
            let inl: Vec<&Line> = vert.iter().filter(|l| dot(l.n, d).abs() < vp_tol()).collect();
            if inl.len() >= VP_MIN_COUNT {
                out.push(Vp { d, s: inl.iter().map(|l| l.len).sum(), n: inl.len() });
            }
        }
    }
    out
}

const ROLL_PRIOR_DEG: f64 = 15.0;
const MIN_SUPPORT: f64 = 0.015;
const TILT_PRIOR_Z: f64 = 0.4;
const ORTHO_TOL: f64 = 0.25;

fn fold45(mut c: f64) -> f64 {
    while c > 45.0 {
        c -= 90.0;
    }
    while c < -45.0 {
        c += 90.0;
    }
    c
}

struct RollC {
    roll: f64,
    len: f64,
    count: usize,
    z: f64,
}

fn roll_from_vanishing(vps: &[Vp], total: f64) -> (Option<RollC>, Option<RollC>) {
    struct C {
        d: V3,
        s: f64,
        n: usize,
        vertical: bool,
        roll: f64,
        score: f64,
    }
    let mut cand: Vec<C> = vps
        .iter()
        .filter(|vp| vp.d[2].abs() < IN_PLANE_Z && vp.s >= MIN_SUPPORT * total)
        .map(|vp| {
            let d = vp.d;
            let vertical = d[1].abs() > d[0].abs();
            let roll = if vertical { (if d[1] < 0.0 { -d[0] } else { d[0] }).atan2(d[1].abs()) * 180.0 / PI } else { (if d[0] < 0.0 { d[1] } else { -d[1] }).atan2(d[0].abs()) * 180.0 / PI };
            C { d, s: vp.s, n: vp.n, vertical, roll: fold45(roll), score: 0.0 }
        })
        .collect();
    let scores: Vec<f64> = (0..cand.len())
        .map(|i| {
            let c = &cand[i];
            let others: f64 = cand.iter().enumerate().map(|(j, o)| if j != i && dot(o.d, c.d).abs() < ORTHO_TOL { o.s } else { 0.0 }).sum();
            (c.s + others) * (-0.5 * (c.roll / ROLL_PRIOR_DEG).powi(2)).exp() * (-0.5 * (c.d[2] / TILT_PRIOR_Z).powi(2)).exp()
        })
        .collect();
    for (c, s) in cand.iter_mut().zip(scores) {
        c.score = s;
    }
    let (mut v, mut h): (Option<usize>, Option<usize>) = (None, None);
    for (i, c) in cand.iter().enumerate() {
        if c.vertical {
            if v.is_none_or(|j| c.score > cand[j].score) {
                v = Some(i);
            }
        } else if h.is_none_or(|j| c.score > cand[j].score) {
            h = Some(i);
        }
    }
    let out = |i: Option<usize>| i.map(|i| RollC { roll: cand[i].roll, len: cand[i].s, count: cand[i].n, z: cand[i].d[2].abs() });
    (out(v), out(h))
}

// ---------------------------------------------------------------- horizon

const HORIZON_SIZE: f64 = 640.0;
const HZ_MERGE_DIST: f64 = 1.0;
const HZ_DIST: f64 = 2.0;
const HZ_MIN_COVER: f64 = 0.4;
const HZ_MAX_TILT: f64 = 12.0;
const HZ_CONF_W: usize = 64;
const HZ_CONF_ROWS: i64 = 5;

#[derive(Clone, Copy)]
struct L2 {
    a: f64,
    b: f64,
    c: f64,
}
fn seg_line(s: &Seg) -> L2 {
    let (dx, dy) = (s.x2 - s.x1, s.y2 - s.y1);
    let l = dx.hypot(dy);
    let l = if l == 0.0 { 1.0 } else { l };
    let (a, b) = (-dy / l, dx / l);
    L2 { a, b, c: -(a * s.x1 + b * s.y1) }
}
fn dist_to_line(l: &L2, x: f64, y: f64) -> f64 {
    (l.a * x + l.b * y + l.c).abs()
}
fn fit_line(segs: &[Seg]) -> L2 {
    let (mut ww, mut sx, mut sy, mut sxx, mut syy, mut sxy) = (0.0, 0.0, 0.0, 0.0, 0.0, 0.0);
    for s in segs {
        let w = (s.x2 - s.x1).hypot(s.y2 - s.y1);
        for (x, y) in [(s.x1, s.y1), (s.x2, s.y2)] {
            ww += w;
            sx += w * x;
            sy += w * y;
            sxx += w * x * x;
            syy += w * y * y;
            sxy += w * x * y;
        }
    }
    let (dx, dy) = (ww * sxx - sx * sx, ww * syy - sy * sy);
    let (a, b, c) = if dx >= dy {
        let m = (ww * sxy - sx * sy) / dx;
        let q = (sy - m * sx) / ww;
        (m, -1.0, q)
    } else {
        let m = (ww * sxy - sx * sy) / dy;
        let q = (sx - m * sy) / ww;
        (-1.0, m, q)
    };
    let n = a.hypot(b);
    let n = if n == 0.0 { 1.0 } else { n };
    L2 { a: a / n, b: b / n, c: c / n }
}
fn merge_collinear(segs: &[Seg]) -> Vec<Seg> {
    let mut cur = segs.to_vec();
    for _ in 0..10 {
        let mut used = vec![false; cur.len()];
        let mut out = vec![];
        let mut merged = false;
        for i in 0..cur.len() {
            if used[i] {
                continue;
            }
            let mut s = cur[i];
            for j in i + 1..cur.len() {
                if used[j] {
                    continue;
                }
                let t = cur[j];
                let (ls, lt) = (seg_line(&s), seg_line(&t));
                if dist_to_line(&ls, t.x1, t.y1).max(dist_to_line(&ls, t.x2, t.y2)) > HZ_MERGE_DIST {
                    continue;
                }
                if dist_to_line(&lt, s.x1, s.y1).max(dist_to_line(&lt, s.x2, s.y2)) > HZ_MERGE_DIST {
                    continue;
                }
                let (ux, uy) = (ls.b, -ls.a);
                let p = |x: f64, y: f64| x * ux + y * uy;
                let (s0, s1) = (p(s.x1, s.y1).min(p(s.x2, s.y2)), p(s.x1, s.y1).max(p(s.x2, s.y2)));
                let (t0, t1) = (p(t.x1, t.y1).min(p(t.x2, t.y2)), p(t.x1, t.y1).max(p(t.x2, t.y2)));
                if t0 > s1 + HZ_MERGE_DIST || s0 > t1 + HZ_MERGE_DIST {
                    continue;
                }
                let l = fit_line(&[s, t]);
                let (vx, vy) = (l.b, -l.a);
                let pts = [(s.x1, s.y1), (s.x2, s.y2), (t.x1, t.y1), (t.x2, t.y2)];
                let (px, py) = ((s.x1 + s.x2 + t.x1 + t.x2) / 4.0, (s.y1 + s.y2 + t.y1 + t.y2) / 4.0);
                let (mut lo, mut hi) = (f64::INFINITY, f64::NEG_INFINITY);
                for (x, y) in pts {
                    let q = (x - px) * vx + (y - py) * vy;
                    lo = lo.min(q);
                    hi = hi.max(q);
                }
                let d = l.a * px + l.b * py + l.c;
                let (fx, fy) = (px - d * l.a, py - d * l.b);
                s = Seg { x1: fx + lo * vx, y1: fy + lo * vy, x2: fx + hi * vx, y2: fy + hi * vy };
                used[j] = true;
                merged = true;
            }
            out.push(s);
        }
        cur = out;
        if !merged {
            break;
        }
    }
    cur
}

struct ContrastImg {
    planes: Vec<Vec<f32>>,
    w: usize,
    h: usize,
    scale: f64,
}

fn horizon_contrast_image(px: &[u8], width: usize, height: usize, ch: usize) -> ContrastImg {
    let s = HZ_CONF_W as f64 / width as f64;
    let w = HZ_CONF_W;
    let h = ((height as f64 * s).round() as usize).max(3);
    let mut rgb = vec![vec![0f32; w * h]; 3];
    let mut cnt = vec![0f32; w * h];
    for y in 0..height {
        let gy = ((y as f64 * s).floor() as usize).min(h - 1);
        for x in 0..width {
            let gx = ((x as f64 * s).floor() as usize).min(w - 1);
            let (o, i) = ((y * width + x) * ch, gy * w + gx);
            for c in 0..3 {
                rgb[c][i] += px[o + c] as f32 / 255.0;
            }
            cnt[i] += 1.0;
        }
    }
    for i in 0..w * h {
        for p in rgb.iter_mut() {
            p[i] /= if cnt[i] != 0.0 { cnt[i] } else { 1.0 };
        }
    }
    let grads: Vec<Vec<f32>> = rgb
        .iter()
        .map(|p| {
            let mut g = vec![0f32; w * h];
            for y in 1..h - 1 {
                for x in 1..w - 1 {
                    let v = |dx: i64, dy: i64| p[(y as i64 + dy) as usize * w + (x as i64 + dx) as usize] as f64;
                    let gx = -v(-1, -1) - 2.0 * v(-1, 0) - v(-1, 1) + v(1, -1) + 2.0 * v(1, 0) + v(1, 1);
                    let gy = -v(-1, -1) - 2.0 * v(0, -1) - v(1, -1) + v(-1, 1) + 2.0 * v(0, 1) + v(1, 1);
                    g[y * w + x] = gx.hypot(gy) as f32;
                }
            }
            g
        })
        .collect();
    let mut planes = rgb;
    planes.extend(grads);
    ContrastImg { planes, w, h, scale: s }
}

fn horizon_contrast(img: &ContrastImg, line: &L2, line_scale: f64) -> f64 {
    let k = img.scale / line_scale;
    let (a, b, c) = (line.a, line.b, line.c * k);
    if b.abs() < 1e-6 {
        return 0.0;
    }
    let mut above = [0f64; 6];
    let mut below = [0f64; 6];
    let (mut na, mut nb) = (0.0, 0.0);
    for x in 0..img.w {
        let yl = ((-(c + a * x as f64) / b).round()).clamp(0.0, img.h as f64) as i64;
        for r in 1..=HZ_CONF_ROWS {
            let (ya, yb) = (yl - r, yl + r);
            if ya >= 0 {
                for p in 0..6 {
                    above[p] += img.planes[p][ya as usize * img.w + x] as f64;
                }
                na += 1.0;
            }
            if yb < img.h as i64 {
                for p in 0..6 {
                    below[p] += img.planes[p][yb as usize * img.w + x] as f64;
                }
                nb += 1.0;
            }
        }
    }
    if na == 0.0 || nb == 0.0 {
        return 0.0;
    }
    (0..6).map(|p| (above[p] / na - below[p] / nb).powi(2)).sum()
}

const AGREE_DEG: f64 = 1.0;
const TILT_SIGMA: f64 = 5.0;
const MIN_EVIDENCE: f64 = 1.5;
const HZ_CONTRAST_FULL: f64 = 0.05;
const VERTICAL_TRUST: f64 = 3.0;
const HORIZONTAL_TRUST: f64 = 0.5;
const STRONG_V_COUNT: usize = 8;
const STRONG_V_TILT: f64 = 4.0;
const STRONG_V_ABS: f64 = 1.2;
const HUGE_V_ABS: f64 = 10.0;
const HORIZON_TRUST: f64 = 8.0;

fn horizon_roll(gray: &[f64], w: usize, h: usize, cimg: Option<&ContrastImg>, line_scale: f64) -> Option<(f64, f64, f64)> {
    let mut segs: Vec<(Seg, f64)> = merge_collinear(&lsd(gray, w, h)).into_iter().map(|s| (s, (s.x2 - s.x1).hypot(s.y2 - s.y1))).collect();
    segs.sort_by(|p, q| q.1.partial_cmp(&p.1).unwrap_or(std::cmp::Ordering::Equal));
    let n = segs.len();
    if n == 0 {
        return None;
    }
    struct R {
        s: Seg,
        l: L2,
        ang: f64,
        flat: bool,
        span: usize,
        lo: usize,
        hi: usize,
    }
    let recs: Vec<R> = segs
        .iter()
        .map(|(s, _)| {
            let l = seg_line(s);
            let mut ang = ((-l.a).atan2(l.b) * 180.0 / PI).abs();
            if ang > 90.0 {
                ang = 180.0 - ang;
            }
            let flat = ang < 45.0;
            let span = if flat { w } else { h };
            let (a0, a1) = if flat { (s.x1, s.x2) } else { (s.y1, s.y2) };
            let lo = (a0.min(a1).round() as i64).clamp(0, span as i64 - 1) as usize;
            let hi = (a0.max(a1).round() as i64).clamp(0, span as i64 - 1) as usize;
            R { s: *s, l, ang, flat, span, lo, hi }
        })
        .collect();
    let cover = |i: usize, members: &[usize]| -> usize {
        let r = &recs[i];
        let mut mark = vec![false; r.span];
        let mut c = 0;
        for &j in members {
            let q = &recs[j];
            if q.flat != r.flat {
                continue;
            }
            for x in q.lo..=q.hi {
                if !mark[x] {
                    mark[x] = true;
                    c += 1;
                }
            }
        }
        c
    };
    struct B {
        score: f64,
        members: Vec<usize>,
        line: Option<L2>,
        contrast: f64,
        rank: f64,
    }
    let mut best: Vec<B> = (0..n)
        .map(|i| {
            let r = &recs[i];
            let members: Vec<usize> = (0..n).filter(|&j| j == i || dist_to_line(&r.l, recs[j].s.x1, recs[j].s.y1).max(dist_to_line(&r.l, recs[j].s.x2, recs[j].s.y2)) <= HZ_DIST).collect();
            let mut best_cover = cover(i, &members);
            let mut best_members = members;
            let (mx, my) = ((r.s.x1 + r.s.x2) / 2.0, (r.s.y1 + r.s.y2) / 2.0);
            for k in -10i32..=10 {
                if k == 0 {
                    continue;
                }
                let rr = (w as f64 * 180.0) / (k as f64 * 0.2 * PI);
                let (cx, cy, ar) = (mx + rr * r.l.a, my + rr * r.l.b, rr.abs());
                let m: Vec<usize> = (0..n)
                    .filter(|&j| {
                        let t = &recs[j].s;
                        let e = (ar - (t.x1 - cx).hypot(t.y1 - cy)).abs().max((ar - (t.x2 - cx).hypot(t.y2 - cy)).abs());
                        j == i || e <= HZ_DIST
                    })
                    .collect();
                let c = cover(i, &m);
                if c > best_cover {
                    best_cover = c;
                    best_members = m;
                }
            }
            let score = if r.ang <= 45.0 { best_cover as f64 / (r.ang * PI / 180.0).cos() / w as f64 } else { 0.0 };
            B { score, members: best_members, line: None, contrast: 0.0, rank: 0.0 }
        })
        .collect();
    let mut top: Option<usize> = None;
    for i in 0..n {
        if best[i].score < HZ_MIN_COVER {
            continue;
        }
        let segs_i: Vec<Seg> = best[i].members.iter().map(|&j| recs[j].s).collect();
        let line = fit_line(&segs_i);
        best[i].contrast = cimg.map_or(1.0, |c| horizon_contrast(c, &line, line_scale));
        let t = fold45((-line.a).atan2(line.b) * 180.0 / PI);
        best[i].line = Some(line);
        best[i].rank = best[i].score * best[i].contrast / (1.0 + (t / TILT_SIGMA).powi(2));
        if top.is_none_or(|t| best[i].rank > best[t].rank) {
            top = Some(i);
        }
    }
    let top = top?;
    let rf = best[top].line.unwrap();
    let (mut a, mut b) = (0.0, 0.0);
    for bi in &best {
        let Some(l) = bi.line else { continue };
        if bi.rank < 0.9 * best[top].rank {
            continue;
        }
        let sgn = if l.a * rf.a + l.b * rf.b < 0.0 { -1.0 } else { 1.0 };
        if (sgn * (l.a * rf.b - l.b * rf.a)).abs() > (PI / 180.0).sin() {
            continue;
        }
        a += sgn * l.a;
        b += sgn * l.b;
    }
    let roll = fold45(-(-a).atan2(b) * 180.0 / PI);
    (roll.abs() < HZ_MAX_TILT).then_some((roll, best[top].score, best[top].contrast))
}

/// the fine angle (degrees, Splicer's theta sign) that levels the photo, or
/// None when there's nothing to level by. `px`: RGB(A), ≤1024 long edge.
pub fn auto_straighten_angle(px: &[u8], width: usize, height: usize, ch: usize, focal35: Option<f64>) -> Option<f64> {
    let (gray, w, h) = analysis_gray(px, width, height, ch, ANALYSIS_SIZE);
    let segments = lsd(&gray, w, h);
    let f = (w as f64).hypot(h as f64) / DIAG_35MM * focal35.filter(|v| *v > 4.0).unwrap_or(DEFAULT_FOCAL_35);
    let lines = plane_normals(&segments, w, h, f);
    let total: f64 = lines.iter().map(|l| l.len).sum();
    let (v, hvp) = if total > 0.0 {
        let mut rand = crate::jsnum::Rng::new(0x5eed);
        roll_from_vanishing(&vanishing_directions(&lines, &mut rand), total)
    } else {
        (None, None)
    };
    let l = w.max(h) as f64;
    let v_abs = v.as_ref().map_or(0.0, |v| v.len / l);
    if let Some(v) = &v {
        if v.count >= STRONG_V_COUNT && ((v_abs >= STRONG_V_ABS && v.roll.abs() <= STRONG_V_TILT) || v_abs >= HUGE_V_ABS) {
            return Some(v.roll);
        }
    }
    let (g2, w2, h2) = analysis_gray(px, width, height, ch, HORIZON_SIZE);
    let cimg = horizon_contrast_image(px, width, height, ch);
    let hz = horizon_roll(&g2, w2, h2, Some(&cimg), w2 as f64 / width as f64);
    let mut cands: Vec<(f64, f64)> = vec![]; // (roll, weight)
    if let Some(v) = &v {
        cands.push((v.roll, VERTICAL_TRUST * v_abs));
    }
    if let Some(hh) = &hvp {
        cands.push((hh.roll, HORIZONTAL_TRUST * (hh.len / l) * (-0.5 * (hh.z / 0.2).powi(2)).exp()));
    }
    if let Some((roll, score, contrast)) = hz {
        cands.push((roll, HORIZON_TRUST * score.min(1.5) * (contrast / HZ_CONTRAST_FULL).min(1.0)));
    }
    // weigh: candidates within AGREE_DEG pool their weight
    let mut best: Option<(f64, f64)> = None; // (score, roll)
    for c in &cands {
        let (mut w, mut lead) = (0.0, *c);
        for o in &cands {
            if (o.0 - c.0).abs() <= AGREE_DEG {
                w += o.1;
                if o.1 > lead.1 {
                    lead = *o;
                }
            }
        }
        let score = w / (1.0 + (c.0 / TILT_SIGMA).powi(2));
        if best.is_none_or(|b| score > b.0) {
            best = Some((score, lead.0));
        }
    }
    best.filter(|b| b.0 >= MIN_EVIDENCE).map(|b| b.1)
}

/// `autoStraightenPhoto`: the proxy, turned by the frame's quarter turns,
/// at ≤1024 px → the fine angle
pub fn auto_angle_for(path: &std::path::Path, quarter_turns: i64) -> Option<f64> {
    let f = crate::cache::ensure(crate::cache::Kind::Proxy, path).ok()?;
    let img = image::open(&f).ok()?;
    let s = (1024.0 / img.width().max(img.height()) as f64).min(1.0);
    let (w, h) = (((img.width() as f64 * s).round() as u32).max(1), ((img.height() as f64 * s).round() as u32).max(1));
    let mut img = img.resize_exact(w, h, image::imageops::FilterType::Triangle);
    img = match quarter_turns.rem_euclid(4) {
        1 => img.rotate90(),
        2 => img.rotate180(),
        3 => img.rotate270(),
        _ => img,
    };
    let rgb = img.to_rgb8();
    let focal = crate::exif::read(path).and_then(|e| e.focal35);
    auto_straighten_angle(rgb.as_raw(), rgb.width() as usize, rgb.height() as usize, 3, focal).map(|a| (a * 100.0).round() / 100.0)
}
