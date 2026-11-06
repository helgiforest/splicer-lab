//! Export — electron/main.cjs's bakeRaw / encodeToTarget / estimate-photo /
//! buildExportName: the full-resolution original with every edit applied
//! (retouch, then rotate/crop, then the resize, then color — the Electron
//! order), encoded as JPEG or WebP at the highest quality that stays under
//! a target size.

use crate::render::{render_base, Edits};
use image::RgbImage;
use std::path::{Path, PathBuf};

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Format {
    Jpeg,
    Webp,
}

#[derive(Clone, Debug)]
pub struct Opts {
    pub format: Format,
    pub target_mb: f64,
    pub scale: u32, // percent
    pub template: String,
    pub keep_exif: bool,
}

/// the full-resolution, edited image at `scale_pct`
pub fn bake(path: &Path, w: f64, h: f64, edits: Option<&Edits>, scale_pct: f64) -> Result<RgbImage, String> {
    let orig = crate::cache::decode_oriented(path)?.to_rgb8();
    let (ow, oh) = (orig.width() as f64, orig.height() as f64);
    // the edits are stored in the original's frame; trust the decoded size
    let _ = (w, h);
    let base = render_base(&orig, ow, oh, edits, None);
    let out_w = ((base.width() as f64 * scale_pct / 100.0).round() as u32).max(1);
    let mut img = if out_w != base.width() {
        let out_h = ((base.height() as f64 * out_w as f64 / base.width() as f64).round() as u32).max(1);
        image::imageops::resize(&base, out_w, out_h, image::imageops::FilterType::Lanczos3)
    } else {
        base
    };
    if let Some(a) = edits.and_then(|e| e.adjust.as_ref()) {
        let cw = edits.map_or(ow, |e| if e.cw > 0.0 { e.cw.round() } else { ow });
        let (iw, ih) = (img.width() as usize, img.height() as usize);
        crate::color::apply(&mut img, iw, ih, 3, a, iw as f64 / cw, ow.hypot(oh));
    }
    Ok(img)
}

/// camera make/model/lens/date as an EXIF APP1 payload ("Exif\0\0" + TIFF)
pub fn exif_meta(path: &Path) -> Option<Vec<u8>> {
    let x = crate::exif::read_raw(path)?;
    let mut w = exif::experimental::Writer::new();
    for f in &x {
        w.push_field(f);
    }
    let mut buf = std::io::Cursor::new(Vec::new());
    w.write(&mut buf, false).ok()?;
    let mut out = b"Exif\0\0".to_vec();
    out.extend(buf.into_inner());
    Some(out)
}

pub fn encode(img: &RgbImage, format: Format, quality: u8, exif: Option<&[u8]>) -> Result<Vec<u8>, String> {
    match format {
        Format::Jpeg => {
            let mut out = Vec::new();
            let mut enc = jpeg_encoder::Encoder::new(&mut out, quality);
            // like the Electron export: full chroma from quality 90 up
            enc.set_sampling_factor(if quality >= 90 { jpeg_encoder::SamplingFactor::R_4_4_4 } else { jpeg_encoder::SamplingFactor::R_4_2_0 });
            enc.set_optimized_huffman_tables(true);
            enc.set_progressive(true);
            if let Some(e) = exif {
                enc.add_app_segment(1, e.to_vec()).map_err(|e| e.to_string())?;
            }
            enc.add_icc_profile(SRGB_ICC).map_err(|e| e.to_string())?;
            enc.encode(img.as_raw(), img.width() as u16, img.height() as u16, jpeg_encoder::ColorType::Rgb).map_err(|e| e.to_string())?;
            Ok(out)
        }
        Format::Webp => {
            let enc = webp::Encoder::from_rgb(img.as_raw(), img.width(), img.height());
            Ok(enc.encode(quality as f32).to_vec())
        }
    }
}

pub struct Encoded {
    pub bytes: Vec<u8>,
    pub quality: u8,
    pub over: bool,
    pub maxed: bool,
}

/// `encodeToTarget`: binary search on quality for the largest file under
/// `target` bytes (quality up to 100)
pub fn encode_to_target(img: &RgbImage, format: Format, target: f64, exif: Option<&[u8]>) -> Result<Encoded, String> {
    let (mut lo, mut hi) = (5u8, 100u8);
    let top = encode(img, format, hi, exif)?;
    if top.len() as f64 <= target {
        return Ok(Encoded { bytes: top, quality: hi, over: false, maxed: true });
    }
    let low = encode(img, format, lo, exif)?;
    if low.len() as f64 > target {
        return Ok(Encoded { bytes: low, quality: lo, over: true, maxed: false });
    }
    let mut best = Encoded { bytes: low, quality: lo, over: false, maxed: false };
    for _ in 0..7 {
        if lo >= hi - 1 {
            break;
        }
        let mid = ((lo as u32 + hi as u32 + 1) / 2) as u8;
        let b = encode(img, format, mid, exif)?;
        if b.len() as f64 <= target {
            best = Encoded { bytes: b, quality: mid, over: false, maxed: false };
            lo = mid;
        } else {
            hi = mid;
        }
    }
    Ok(best)
}

pub struct Estimate {
    pub size: u64,
    pub quality: u8,
    pub over: bool,
    pub maxed: bool,
    pub w: u32,
    pub h: u32,
}

/// `estimate-photo`: the result size without encoding a huge image at full
/// size again and again — on a ≤1400² copy, scaled by the pixel ratio
pub fn estimate(path: &Path, w: f64, h: f64, edits: Option<&Edits>, o: &Opts) -> Result<Estimate, String> {
    let full = bake(path, w, h, edits, o.scale as f64)?;
    let meta = if o.keep_exif { exif_meta(path) } else { None };
    let px = full.width() as f64 * full.height() as f64;
    let cap = 1400.0 * 1400.0;
    let (img, ratio) = if px > cap * 1.3 {
        let k = (cap / px).sqrt();
        let small = image::imageops::resize(&full, ((full.width() as f64 * k).round() as u32).max(1), ((full.height() as f64 * k).round() as u32).max(1), image::imageops::FilterType::Triangle);
        let r = px / (small.width() as f64 * small.height() as f64);
        (small, r)
    } else {
        (full.clone(), 1.0)
    };
    let target = o.target_mb * 1024.0 * 1024.0;
    let r = encode_to_target(&img, o.format, target / ratio, meta.as_deref())?;
    Ok(Estimate { size: (r.bytes.len() as f64 * ratio).round() as u64, quality: r.quality, over: r.over, maxed: r.maxed, w: full.width(), h: full.height() })
}

/// `buildExportName`: {name} and {date} in the template; an edited photo
/// exported with the plain template gets "-edited"
pub fn export_name(name: &str, path: &Path, edited: bool, template: &str, ext: &str) -> String {
    let base = name.rsplit_once('.').map_or(name, |(b, _)| b);
    let date = std::fs::metadata(path).and_then(|m| m.modified()).ok().map(|t| {
        let secs = t.duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs()) as i64;
        civil(secs)
    }).unwrap_or_default();
    let tpl = if template.trim().is_empty() { "{name}" } else { template.trim() };
    let mut n = tpl.replace("{name}", base).replace("{date}", &date);
    if tpl == "{name}" && edited {
        n.push_str("-edited");
    }
    let n: String = n.chars().map(|c| if r#"\/:*?"<>|"#.contains(c) { '-' } else { c }).collect();
    format!("{n}.{ext}")
}

fn civil(secs: i64) -> String {
    let z = secs.div_euclid(86400) + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    format!("{y:04}-{m:02}-{d:02}")
}

/// `uniquePath`: "name (2).jpg" … when the name is taken
pub fn unique_path(dir: &Path, file: &str) -> PathBuf {
    let c = dir.join(file);
    if !c.exists() {
        return c;
    }
    let (stem, ext) = file.rsplit_once('.').map_or((file, ""), |(s, e)| (s, e));
    for i in 2..1000 {
        let c = dir.join(format!("{stem} ({i}).{ext}"));
        if !c.exists() {
            return c;
        }
    }
    c
}

/// exports one photo into `dir` (or to `file` exactly); returns the path
pub fn export_one(path: &Path, name: &str, w: f64, h: f64, edits: Option<&Edits>, edited: bool, o: &Opts, dir: Option<&Path>, file: Option<&Path>) -> Result<PathBuf, String> {
    let img = bake(path, w, h, edits, o.scale as f64)?;
    let meta = if o.keep_exif { exif_meta(path) } else { None };
    let enc = encode_to_target(&img, o.format, o.target_mb * 1024.0 * 1024.0, meta.as_deref())?;
    let ext = if o.format == Format::Webp { "webp" } else { "jpg" };
    let out = match (file, dir) {
        (Some(f), _) => f.to_path_buf(),
        (None, Some(d)) => unique_path(d, &export_name(name, path, edited, &o.template, ext)),
        _ => return Err("no destination".into()),
    };
    if let Some(d) = out.parent() {
        std::fs::create_dir_all(d).map_err(|e| e.to_string())?;
    }
    std::fs::write(&out, enc.bytes).map_err(|e| e.to_string())?;
    Ok(out)
}

/// a minimal sRGB IEC61966-2.1 v2 profile is what sharp's withMetadata()
/// attaches; this is the compact one browsers and macOS recognize
const SRGB_ICC: &[u8] = include_bytes!("srgb.icc");
