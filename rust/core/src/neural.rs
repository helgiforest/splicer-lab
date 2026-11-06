//! Neural inpainting for Remove — a port of electron/neuralFill.mjs on the
//! native ONNX Runtime (the `ort` crate) instead of onnxruntime-web's WASM:
//!   MI-GAN  (migan_pipeline_v2.onnx, any size, uint8 in/out) — "Fast"
//!   LaMa    (lama_fp32.onnx, fixed 512², float) — "Max", for big holes
//! Same inputs, crops, letterboxing and mask growth as the JS, so the
//! networks see exactly what they saw there.

use ort::session::Session;
use ort::value::Tensor;
use std::path::PathBuf;
use std::sync::Mutex;

const LAMA: usize = 512;
const LAMA_DILATE: usize = 6;
const LAMA_CONTEXT: f64 = 0.6;

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Engine {
    Migan,
    Lama,
}

/// where the models live: the Electron app's — MI-GAN ships next to its
/// code, LaMa is downloaded into userData/models (a dev checkout may have
/// it next to MI-GAN too)
fn model_dirs() -> Vec<PathBuf> {
    let mut v = vec![crate::data_dir().join("models")];
    if let Ok(d) = std::env::var("SPLICER_MODELS") {
        v.insert(0, PathBuf::from(d));
    }
    // repo layout: rust/ next to electron/
    let here = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    v.push(here.join("../../electron/models"));
    if let Ok(exe) = std::env::current_exe() {
        if let Some(d) = exe.parent() {
            v.push(d.join("models"));
            // Splicer Lab.app/Contents/Resources/models
            v.push(d.join("../Resources/models"));
        }
    }
    v
}

fn find(name: &str) -> Option<PathBuf> {
    model_dirs().into_iter().map(|d| d.join(name)).find(|p| p.exists())
}

pub fn lama_available() -> bool {
    find("lama_fp32.onnx").is_some()
}
pub fn migan_available() -> bool {
    find("migan_pipeline_v2.onnx").is_some()
}

static MIGAN: Mutex<Option<Session>> = Mutex::new(None);
static LAMA_S: Mutex<Option<Session>> = Mutex::new(None);

fn env() -> Result<&'static ort::environment::Environment, String> {
    static ENV: std::sync::OnceLock<Result<ort::environment::Environment, String>> = std::sync::OnceLock::new();
    ENV.get_or_init(|| ort::init().with_name("splicer").build().map_err(|e| e.to_string())).as_ref().map_err(|e| e.clone())
}

fn load(name: &str) -> Result<Session, String> {
    use ort::session::builder::GraphOptimizationLevel as G;
    let path = find(name).ok_or_else(|| format!("{name} not found"))?;
    let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4);
    // (tried: caching the optimized graph on disk — it can't be serialized
    // once layout-optimized, and loading takes 11-15 s at every level
    // anyway; CoreML — neither model compiles for it. So: CPU, warmed up
    // in the background at launch.)
    Session::builder(env()?).map_err(|e| e.to_string())?
        .with_intra_threads(threads).map_err(|e| e.to_string())?
        .with_optimization_level(G::All).map_err(|e| e.to_string())?
        .commit_from_file(&path).map_err(|e| e.to_string())
}

fn with_session<T>(slot: &Mutex<Option<Session>>, name: &str, f: impl FnOnce(&mut Session) -> Result<T, String>) -> Result<T, String> {
    let mut g = slot.lock().unwrap();
    if g.is_none() {
        *g = Some(load(name)?);
    }
    f(g.as_mut().unwrap())
}

/// loads a model ahead of its first use
pub fn warm(engine: Engine) {
    let _ = match engine {
        Engine::Migan => with_session(&MIGAN, "migan_pipeline_v2.onnx", |_| Ok(())),
        Engine::Lama => with_session(&LAMA_S, "lama_fp32.onnx", |_| Ok(())),
    };
}

/// rgb: w·h·3 interleaved; hole: w·h (1 = fill). Returns w·h·3.
pub fn inpaint(rgb: &[u8], hole: &[u8], w: usize, h: usize, engine: Engine) -> Result<Vec<u8>, String> {
    if engine == Engine::Lama && lama_available() {
        return lama_run(rgb, hole, w, h);
    }
    let n = w * h;
    let mut planar = vec![0u8; 3 * n];
    let mut mask = vec![0u8; n];
    for q in 0..n {
        planar[q] = rgb[q * 3];
        planar[n + q] = rgb[q * 3 + 1];
        planar[2 * n + q] = rgb[q * 3 + 2];
        mask[q] = if hole[q] != 0 { 0 } else { 255 };
    }
    with_session(&MIGAN, "migan_pipeline_v2.onnx", |s| {
        let image = Tensor::from_array(([1usize, 3, h, w], planar)).map_err(|e| e.to_string())?;
        let mask = Tensor::from_array(([1usize, 1, h, w], mask)).map_err(|e| e.to_string())?;
        let out = s.run(ort::inputs!["image" => image, "mask" => mask]).map_err(|e| e.to_string())?;
        let (_, res) = out["result"].try_extract_tensor::<u8>().map_err(|e| e.to_string())?;
        let mut inter = vec![0u8; 3 * n];
        for q in 0..n {
            inter[q * 3] = res[q];
            inter[q * 3 + 1] = res[n + q];
            inter[q * 3 + 2] = res[2 * n + q];
        }
        Ok(inter)
    })
}

fn bilinear<T: Copy + Into<f64>>(src: &[T], w: usize, h: usize, fx: f64, fy: f64) -> [f64; 3] {
    let x = fx.max(0.0).min((w - 1) as f64);
    let y = fy.max(0.0).min((h - 1) as f64);
    let (x0, y0) = (x.floor() as usize, y.floor() as usize);
    let (x1, y1) = ((x0 + 1).min(w - 1), (y0 + 1).min(h - 1));
    let (tx, ty) = (x - x0 as f64, y - y0 as f64);
    [0, 1, 2].map(|c| {
        let a: f64 = src[(y0 * w + x0) * 3 + c].into();
        let b: f64 = src[(y0 * w + x1) * 3 + c].into();
        let d: f64 = src[(y1 * w + x0) * 3 + c].into();
        let e: f64 = src[(y1 * w + x1) * 3 + c].into();
        (a + (b - a) * tx) + ((d + (e - d) * tx) - (a + (b - a) * tx)) * ty
    })
}

/// LaMa on a tighter square around the hole (LAMA_CONTEXT × its size on
/// each side), pasted back into the full crop
fn lama_run(rgb: &[u8], hole: &[u8], w: usize, h: usize) -> Result<Vec<u8>, String> {
    let (mut hx0, mut hy0, mut hx1, mut hy1) = (w as i64, h as i64, -1i64, -1i64);
    for y in 0..h {
        for x in 0..w {
            if hole[y * w + x] != 0 {
                hx0 = hx0.min(x as i64);
                hx1 = hx1.max(x as i64);
                hy0 = hy0.min(y as i64);
                hy1 = hy1.max(y as i64);
            }
        }
    }
    if hx1 < 0 {
        return Ok(rgb.to_vec());
    }
    let side = (w.max(h) as f64).min(crate::jsnum::round((hx1 - hx0).max(hy1 - hy0) as f64 * (1.0 + 2.0 * LAMA_CONTEXT)) + 32.0) as usize;
    let (cx, cy) = ((hx0 + hx1) as f64 / 2.0, (hy0 + hy1) as f64 / 2.0);
    let sx0 = (crate::jsnum::round(cx - side as f64 / 2.0) as i64).min((w - side.min(w)) as i64).max(0) as usize;
    let sy0 = (crate::jsnum::round(cy - side as f64 / 2.0) as i64).min((h - side.min(h)) as i64).max(0) as usize;
    let (sw, sh) = (side.min(w), side.min(h));
    let mut sub_rgb = vec![0u8; sw * sh * 3];
    let mut sub_hole = vec![0u8; sw * sh];
    for y in 0..sh {
        for x in 0..sw {
            let (q, t) = ((y + sy0) * w + x + sx0, y * sw + x);
            sub_rgb[t * 3..t * 3 + 3].copy_from_slice(&rgb[q * 3..q * 3 + 3]);
            sub_hole[t] = hole[q];
        }
    }
    let sub = lama_square(&sub_rgb, &sub_hole, sw, sh)?;
    let mut result = rgb.to_vec();
    for y in 0..sh {
        for x in 0..sw {
            let (q, t) = ((y + sy0) * w + x + sx0, y * sw + x);
            if hole[q] == 0 {
                continue;
            }
            result[q * 3..q * 3 + 3].copy_from_slice(&sub[t * 3..t * 3 + 3]);
        }
    }
    Ok(result)
}

fn lama_square(rgb: &[u8], hole: &[u8], w: usize, h: usize) -> Result<Vec<u8>, String> {
    let k = LAMA as f64 / w.max(h) as f64;
    let sw = (crate::jsnum::round(w as f64 * k) as usize).max(1);
    let sh = (crate::jsnum::round(h as f64 * k) as usize).max(1);
    let n = LAMA * LAMA;
    let mut img = vec![0f32; 3 * n];
    let mut mask = vec![0f32; n];
    for y in 0..LAMA {
        for x in 0..LAMA {
            let q = y * LAMA + x;
            // outside the scaled crop: edge replication — "known" unless what
            // it replicates is hole (see the JS)
            let fx = (x.min(sw - 1) as f64 + 0.5) / k - 0.5;
            let fy = (y.min(sh - 1) as f64 + 0.5) / k - 0.5;
            let px = bilinear(rgb, w, h, fx, fy);
            img[q] = (px[0] / 255.0) as f32;
            img[n + q] = (px[1] / 255.0) as f32;
            img[2 * n + q] = (px[2] / 255.0) as f32;
            let hx = crate::jsnum::round(fx).clamp(0.0, (w - 1) as f64) as usize;
            let hy = crate::jsnum::round(fy).clamp(0.0, (h - 1) as f64) as usize;
            mask[q] = if hole[hy * w + hx] != 0 { 1.0 } else { 0.0 };
        }
    }
    // grow the mask: the brush edge leaves the object's rim just outside
    for _ in 0..LAMA_DILATE {
        let prev = mask.clone();
        for y in 0..LAMA {
            for x in 0..LAMA {
                let q = y * LAMA + x;
                if prev[q] != 0.0 {
                    continue;
                }
                'n: for j in -1i64..=1 {
                    for i in -1i64..=1 {
                        let (xx, yy) = (x as i64 + i, y as i64 + j);
                        if xx >= 0 && yy >= 0 && xx < LAMA as i64 && yy < LAMA as i64 && prev[yy as usize * LAMA + xx as usize] != 0.0 {
                            mask[q] = 1.0;
                            break 'n;
                        }
                    }
                }
            }
        }
    }
    // blank what's under the mask, as in training
    for q in 0..n {
        if mask[q] != 0.0 {
            img[q] = 0.0;
            img[n + q] = 0.0;
            img[2 * n + q] = 0.0;
        }
    }
    let inter: Vec<f32> = with_session(&LAMA_S, "lama_fp32.onnx", |s| {
        let image = Tensor::from_array(([1usize, 3, LAMA, LAMA], img)).map_err(|e| e.to_string())?;
        let mask = Tensor::from_array(([1usize, 1, LAMA, LAMA], mask)).map_err(|e| e.to_string())?;
        let out = s.run(ort::inputs!["image" => image, "mask" => mask]).map_err(|e| e.to_string())?;
        let (_, res) = out["output"].try_extract_tensor::<f32>().map_err(|e| e.to_string())?;
        let mut inter = vec![0f32; 3 * n];
        for q in 0..n {
            inter[q * 3] = res[q];
            inter[q * 3 + 1] = res[n + q];
            inter[q * 3 + 2] = res[2 * n + q];
        }
        Ok(inter)
    })?;
    let mut result = rgb.to_vec();
    for y in 0..h {
        for x in 0..w {
            let q = y * w + x;
            if hole[q] == 0 {
                continue;
            }
            let px = bilinear(&inter, LAMA, LAMA, (x as f64 + 0.5) * k - 0.5, (y as f64 + 0.5) * k - 0.5);
            for c in 0..3 {
                result[q * 3 + c] = crate::jsnum::round(px[c]).clamp(0.0, 255.0) as u8;
            }
        }
    }
    Ok(result)
}

// ---------------------------------------------------------------- download

/// electron/main.cjs's LAMA_MODEL: pinned upstream revision, size and hash
const LAMA_URL: &str = "https://huggingface.co/Carve/LaMa-ONNX/resolve/c3c0c9e468934d62e79c329e35d82dd09ff8c444/lama_fp32.onnx";
pub const LAMA_BYTES: u64 = 208_044_816;
const LAMA_SHA256: &str = "1faef5301d78db7dda502fe59966957ec4b79dd64e16f03ed96913c7a4eb68d6";

#[derive(Clone, Debug, PartialEq)]
pub enum Download {
    Idle,
    Running(u32),
    Done(Result<(), String>),
}

static DL: Mutex<Download> = Mutex::new(Download::Idle);

pub fn download_state() -> Download {
    DL.lock().map(|d| d.clone()).unwrap_or(Download::Idle)
}
/// takes a finished result (Done → Idle)
pub fn take_download_result() -> Option<Result<(), String>> {
    let mut d = DL.lock().ok()?;
    if let Download::Done(r) = &*d {
        let r = r.clone();
        *d = Download::Idle;
        return Some(r);
    }
    None
}

/// `downloadLama`: into data_dir/models via .part, SHA-256 checked, in the
/// background; progress in `download_state()`
pub fn download_lama() {
    {
        let mut d = DL.lock().unwrap_or_else(|e| e.into_inner());
        if matches!(*d, Download::Running(_)) || lama_available() {
            return;
        }
        *d = Download::Running(0);
    }
    std::thread::spawn(|| {
        let r = fetch_lama();
        *DL.lock().unwrap_or_else(|e| e.into_inner()) = Download::Done(r);
    });
}

pub fn fetch_lama() -> Result<(), String> {
    use sha2::Digest;
    use std::io::{Read, Write};
    let dest = crate::data_dir().join("models").join("lama_fp32.onnx");
    let tmp = dest.with_extension("onnx.part");
    std::fs::create_dir_all(dest.parent().unwrap()).map_err(|e| e.to_string())?;
    let resp = ureq::get(LAMA_URL).call().map_err(|e| e.to_string())?;
    let mut body = resp.into_reader();
    let mut out = std::fs::File::create(&tmp).map_err(|e| e.to_string())?;
    let mut hash = sha2::Sha256::new();
    let mut buf = vec![0u8; 1 << 16];
    let mut got: u64 = 0;
    loop {
        let n = body.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        hash.update(&buf[..n]);
        out.write_all(&buf[..n]).map_err(|e| e.to_string())?;
        got += n as u64;
        if let Ok(mut d) = DL.lock() {
            *d = Download::Running(((got * 100) / LAMA_BYTES).min(100) as u32);
        }
    }
    out.flush().map_err(|e| e.to_string())?;
    drop(out);
    let hex: String = hash.finalize().iter().map(|b| format!("{b:02x}")).collect();
    if got != LAMA_BYTES || hex != LAMA_SHA256 {
        let _ = std::fs::remove_file(&tmp);
        return Err("the downloaded model failed its checksum".into());
    }
    std::fs::rename(&tmp, &dest).map_err(|e| e.to_string())?;
    Ok(())
}
