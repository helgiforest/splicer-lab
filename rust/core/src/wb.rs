//! Lightroom-style incremental Temperature/Tint for rendered images — a
//! line-for-line port of electron/whiteBalance.mjs (see its header for the
//! derivation). Used by process version 2 only.

type M3 = [[f64; 3]; 3];

const ROBERTSON: [[f64; 4]; 31] = [
    [0.0, 0.18006, 0.26352, -0.24341], [10.0, 0.18066, 0.26589, -0.25479], [20.0, 0.18133, 0.26846, -0.26876],
    [30.0, 0.18208, 0.27119, -0.28539], [40.0, 0.18293, 0.27407, -0.30470], [50.0, 0.18388, 0.27709, -0.32675],
    [60.0, 0.18494, 0.28021, -0.35156], [70.0, 0.18611, 0.28342, -0.37915], [80.0, 0.18740, 0.28668, -0.40955],
    [90.0, 0.18880, 0.28997, -0.44278], [100.0, 0.19032, 0.29326, -0.47888], [125.0, 0.19462, 0.30141, -0.58204],
    [150.0, 0.19962, 0.30921, -0.70471], [175.0, 0.20525, 0.31647, -0.84901], [200.0, 0.21142, 0.32312, -1.0182],
    [225.0, 0.21807, 0.32909, -1.2168], [250.0, 0.22511, 0.33439, -1.4512], [275.0, 0.23247, 0.33904, -1.7298],
    [300.0, 0.24010, 0.34308, -2.0637], [325.0, 0.24702, 0.34655, -2.4681], [350.0, 0.25591, 0.34951, -2.9641],
    [375.0, 0.26400, 0.35200, -3.5814], [400.0, 0.27218, 0.35407, -4.3633], [425.0, 0.28039, 0.35577, -5.3762],
    [450.0, 0.28863, 0.35714, -6.7262], [475.0, 0.29685, 0.35823, -8.5955], [500.0, 0.30505, 0.35907, -11.324],
    [525.0, 0.31320, 0.35968, -15.628], [550.0, 0.32129, 0.36011, -23.325], [575.0, 0.32931, 0.36038, -40.770],
    [600.0, 0.33724, 0.36051, -116.45],
];
const TINT_SCALE: f64 = -3000.0;
const TINT_REF: f64 = 9.562965;

pub fn incremental_to_temperature(inc: f64) -> f64 {
    let v = inc.clamp(-150.0, 100.0);
    if v >= -100.0 {
        let x = v / 100.0;
        return 50000.0 / (x * (3.0 * x - 12.0) + 10.0);
    }
    let t = (v + 150.0) / 50.0;
    let h00 = 2.0 * t.powi(3) - 3.0 * t.powi(2) + 1.0;
    let h10 = t.powi(3) - 2.0 * t.powi(2) + t;
    let h01 = -2.0 * t.powi(3) + 3.0 * t.powi(2);
    let h11 = t.powi(3) - t.powi(2);
    50000.0 / (h00 * (100.0 / 3.0) + h10 * 50.0 * (-1.0 / 6.0) + h01 * 25.0 + h11 * 50.0 * -0.18)
}

pub fn incremental_to_tint(inc: f64) -> f64 {
    let x = (inc / 100.0).clamp(-1.0, 1.0);
    let u = 0.5 * x * (x.abs() + 1.0);
    TINT_REF + u * (150.0 - TINT_REF * u)
}

pub fn temperature_tint_to_xy(temp: f64, tint: f64) -> [f64; 2] {
    let r = 1e6 / temp;
    let off = tint / TINT_SCALE;
    for k in 0..30 {
        if r < ROBERTSON[k + 1][0] || k == 29 {
            let (a, b) = (ROBERTSON[k], ROBERTSON[k + 1]);
            let f = (b[0] - r) / (b[0] - a[0]);
            let mut u = a[1] * f + b[1] * (1.0 - f);
            let mut v = a[2] * f + b[2] * (1.0 - f);
            let l1 = (1.0f64).hypot(a[3]);
            let l2 = (1.0f64).hypot(b[3]);
            let mut du = f / l1 + (1.0 - f) / l2;
            let mut dv = (a[3] / l1) * f + (b[3] / l2) * (1.0 - f);
            let l3 = du.hypot(dv);
            du /= l3;
            dv /= l3;
            u += du * off;
            v += dv * off;
            let d = u - 4.0 * v + 2.0;
            return [(1.5 * u) / d, v / d];
        }
    }
    [0.3457, 0.3585]
}

fn mul3(a: &M3, b: &M3) -> M3 {
    let mut o = [[0.0; 3]; 3];
    for i in 0..3 {
        for j in 0..3 {
            o[i][j] = a[i][0] * b[0][j] + a[i][1] * b[1][j] + a[i][2] * b[2][j];
        }
    }
    o
}
fn apply3(a: &M3, v: [f64; 3]) -> [f64; 3] {
    [0, 1, 2].map(|i| a[i][0] * v[0] + a[i][1] * v[1] + a[i][2] * v[2])
}
fn inv3(m: &M3) -> M3 {
    let [a, b, c] = m[0];
    let [d, e, f] = m[1];
    let [g, h, i] = m[2];
    let aa = e * i - f * h;
    let bb = -(d * i - f * g);
    let cc = d * h - e * g;
    let det = a * aa + b * bb + c * cc;
    [
        [aa / det, -(b * i - c * h) / det, (b * f - c * e) / det],
        [bb / det, (a * i - c * g) / det, -(a * f - c * d) / det],
        [cc / det, -(a * h - b * g) / det, (a * e - b * d) / det],
    ]
}
fn xy_to_xyz(xy: [f64; 2]) -> [f64; 3] {
    [xy[0] / xy[1], 1.0, (1.0 - xy[0] - xy[1]) / xy[1]]
}
const BRADFORD: M3 = [[0.8951, 0.2664, -0.1614], [-0.7502, 1.7135, 0.0367], [0.0389, -0.0685, 1.0296]];
fn bradford(src: [f64; 2], dst: [f64; 2]) -> M3 {
    let s = apply3(&BRADFORD, xy_to_xyz(src));
    let d = apply3(&BRADFORD, xy_to_xyz(dst));
    let dm = [[d[0] / s[0], 0.0, 0.0], [0.0, d[1] / s[1], 0.0], [0.0, 0.0, d[2] / s[2]]];
    mul3(&inv3(&BRADFORD), &mul3(&dm, &BRADFORD))
}
const SRGB_TO_XYZ_D65: M3 = [[0.4124564, 0.3575761, 0.1804375], [0.2126729, 0.7151522, 0.0721750], [0.0193339, 0.1191920, 0.9503041]];

/// 3×3 on LINEAR sRGB for incremental slider values (−100..+100 each)
pub fn wb_matrix(inc_temp: f64, inc_tint: f64) -> M3 {
    let d50 = temperature_tint_to_xy(5000.0, TINT_REF);
    let srgb_to_xyz_d50 = mul3(&bradford([0.3127, 0.3290], d50), &SRGB_TO_XYZ_D65);
    let xyz_d50_to_srgb = inv3(&srgb_to_xyz_d50);
    let xy = temperature_tint_to_xy(incremental_to_temperature(inc_temp), incremental_to_tint(inc_tint));
    mul3(&xyz_d50_to_srgb, &mul3(&bradford(xy, d50), &srgb_to_xyz_d50))
}

pub fn temperature_to_incremental(temp: f64) -> f64 {
    let t = temp.clamp(1500.0, 50000.0);
    if t >= 2000.0 {
        let p = (50000.0 / t).min(25.0);
        let x = (12.0 - (144.0 - 12.0 * if p < 1.0 { 9.0 } else { 10.0 - p }).sqrt()) / 6.0;
        return (x * 100.0).clamp(-100.0, 100.0);
    }
    let (mut lo, mut hi) = (-150.0, -100.0);
    for _ in 0..64 {
        let mid = 0.5 * (lo + hi);
        if incremental_to_temperature(mid) < t { lo = mid } else { hi = mid }
    }
    0.5 * (lo + hi)
}

pub fn tint_to_incremental(tint: f64) -> f64 {
    let t = tint.clamp(-150.0, 150.0);
    let u = (150.0 - (22500.0 + 4.0 * TINT_REF * (TINT_REF - t)).sqrt()) / (2.0 * TINT_REF);
    if u >= 0.0 { 50.0 * ((1.0 + 8.0 * u).sqrt() - 1.0) } else { -50.0 * ((1.0 - 8.0 * u).sqrt() - 1.0) }
}

/// inverse Robertson: CIE xy → (temperature K, tint)
pub fn xy_to_temperature_tint(x: f64, y: f64) -> (f64, f64) {
    let d0 = 1.5 - x + 6.0 * y;
    let (u, v) = (2.0 * x / d0, 3.0 * y / d0);
    let (mut last_dt, mut last_du, mut last_dv) = (0.0, 0.0, 0.0);
    for k in 1..=30 {
        let (row, prev) = (ROBERTSON[k], ROBERTSON[k - 1]);
        let len = 1f64.hypot(row[3]);
        let (mut du, mut dv) = (1.0 / len, row[3] / len);
        let mut dt = -(u - row[1]) * dv + (v - row[2]) * du;
        if dt <= 0.0 || k == 30 {
            if dt > 0.0 {
                dt = 0.0;
            }
            dt = -dt;
            let f = if k == 1 { 0.0 } else { dt / (last_dt + dt) };
            let temperature = 1e6 / (prev[0] * f + row[0] * (1.0 - f));
            let uu = u - (prev[1] * f + row[1] * (1.0 - f));
            let vv = v - (prev[2] * f + row[2] * (1.0 - f));
            du = du * (1.0 - f) + last_du * f;
            dv = dv * (1.0 - f) + last_dv * f;
            let l = du.hypot(dv);
            return (temperature, ((uu * du + vv * dv) / l) * TINT_SCALE);
        }
        last_dt = dt;
        last_du = du;
        last_dv = dv;
    }
    (5000.0, TINT_REF)
}

/// the incremental sliders that make linear-sRGB `rgb` neutral
pub fn neutralizing_incrementals(rgb: [f64; 3]) -> (f64, f64) {
    let d50 = temperature_tint_to_xy(5000.0, TINT_REF);
    let srgb_to_xyz_d50 = mul3(&bradford([0.3127, 0.3290], d50), &SRGB_TO_XYZ_D65);
    let [x, y, z] = apply3(&srgb_to_xyz_d50, rgb);
    let s = x + y + z;
    if s <= 0.0 {
        return (0.0, 0.0);
    }
    let (t, n) = xy_to_temperature_tint(x / s, y / s);
    (temperature_to_incremental(t), tint_to_incremental(n))
}

#[cfg(test)]
mod tests {
    #[test]
    fn identity_at_zero() {
        let m = super::wb_matrix(0.0, 0.0);
        for i in 0..3 {
            for j in 0..3 {
                assert!((m[i][j] - if i == j { 1.0 } else { 0.0 }).abs() < 1e-3, "{m:?}");
            }
        }
    }
}
