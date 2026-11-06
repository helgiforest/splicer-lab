//! JavaScript number semantics the ported algorithms depend on, so their
//! output (and their random sequences) match the Electron app exactly.

/// `Math.round`: half rounds toward +∞
#[inline]
pub fn round(x: f64) -> f64 {
    (x + 0.5).floor()
}

/// assignment into a `Uint8ClampedArray`: clamp, then round half to even
#[inline]
pub fn clamped_u8(x: f64) -> u8 {
    if x.is_nan() {
        return 0;
    }
    x.clamp(0.0, 255.0).round_ties_even() as u8
}

/// `Math.imul`
#[inline]
pub fn imul(a: i32, b: i32) -> i32 {
    a.wrapping_mul(b)
}

/// `x | 0` for a (finite) double: ToInt32, modulo 2³²
#[inline]
pub fn to_i32(x: f64) -> i32 {
    if !x.is_finite() {
        return 0;
    }
    let t = x.trunc();
    let m = t.rem_euclid(4294967296.0);
    (m as u64 as u32) as i32
}

/// the removeTool/stampTool xorshift RNG: `rng(seed)`
pub struct Rng(u32);
impl Rng {
    pub fn new(seed: i32) -> Rng {
        let s = seed as u32;
        Rng(if s == 0 { 1 } else { s })
    }
    #[inline]
    pub fn next(&mut self) -> f64 {
        let mut s = self.0;
        s ^= s << 13;
        s ^= s >> 17;
        s ^= s << 5;
        self.0 = s;
        s as f64 / 4294967296.0
    }
}

/// `seedOf(key)`: FNV-style hash of the UTF-16 code units
pub fn seed_of(key: &str) -> i32 {
    let mut seed: i32 = 2166136261u32 as i32;
    for u in key.encode_utf16() {
        seed = imul(seed ^ u as i32, 16777619);
    }
    seed
}

/// `Number.prototype.toFixed(digits)`: the decimal nearest the EXACT binary
/// value, an exact tie going up (Rust's formatting would go to even)
pub fn to_fixed(x: f64, digits: usize) -> String {
    if x < 0.0 {
        let s = to_fixed(-x, digits);
        return if s.chars().all(|c| c == '0' || c == '.') { s } else { format!("-{s}") };
    }
    let exact = format!("{:.60}", x); // every f64 < 2^53 is exact well within 60 decimals
    let dot = exact.find('.').unwrap();
    let tail = &exact[dot + 1 + digits..];
    let tie = tail.starts_with('5') && tail[1..].bytes().all(|b| b == b'0');
    if tie {
        let p = 10f64.powi(digits as i32);
        let up = (x * p).floor() + 1.0;
        format!("{:.*}", digits, up / p)
    } else {
        format!("{:.*}", digits, x)
    }
}

/// JS `String(number)` for the values used in keys (shortest round trip)
pub fn num_str(x: f64) -> String {
    if x == x.trunc() && x.abs() < 1e21 {
        format!("{}", x as i64)
    } else {
        format!("{x}")
    }
}

/// the k-th smallest (what `a[k]` would be after sorting)
pub fn kth_smallest(a: &mut [f32], k: usize) -> f32 {
    let (_, v, _) = a.select_nth_unstable_by(k, |x, y| x.total_cmp(y));
    *v
}

/// robust σ of a zero-mean sample: 1.4826 × median |v|
pub fn robust_sigma(vals: &[f32]) -> f64 {
    if vals.is_empty() {
        return 0.0;
    }
    let mut a: Vec<f32> = vals.iter().map(|v| v.abs()).collect();
    let k = a.len() >> 1;
    1.4826 * kth_smallest(&mut a, k) as f64
}
