//! Thumbnails (512 px) and editor proxies (3200 px), keyed exactly like
//! electron/main.cjs's thumbFor/proxyFor — md5 of `t|path|size|mtimeMs` /
//! `px|path|size|mtimeMs` — so whatever the Electron app already generated
//! is reused, and what this app generates the other one picks up too.

use image::imageops::FilterType;
use image::{DynamicImage, ImageReader, RgbImage};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

pub const THUMB_LONG: u32 = 512;
pub const PROXY_LONG: u32 = 3200;

#[derive(Clone, Copy)]
pub enum Kind {
    Thumb,
    Proxy,
    /// the Electron app's baked edited preview (≤560 px) — read only
    Preview,
}

impl Kind {
    fn prefix(self) -> &'static str {
        match self {
            Kind::Thumb => "t|",
            Kind::Proxy => "px|",
            Kind::Preview => "pv|",
        }
    }
    fn dir(self) -> PathBuf {
        crate::data_dir().join(match self {
            Kind::Thumb => "thumbs",
            Kind::Proxy => "proxies",
            Kind::Preview => "previews",
        })
    }
    fn long(self) -> u32 {
        match self {
            Kind::Thumb | Kind::Preview => THUMB_LONG,
            Kind::Proxy => PROXY_LONG,
        }
    }
}

/// Node's `stat.mtimeMs`: a double, ms since the epoch with the sub-ms part
/// as a fraction, printed by JS's shortest round-trip formatting — which is
/// also what Rust's `Display` for f64 does (no trailing `.0`).
fn mtime_ms(meta: &fs::Metadata) -> Option<f64> {
    let d = meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
    Some(d.as_secs() as f64 * 1000.0 + d.subsec_nanos() as f64 / 1e6)
}

pub fn cache_path(kind: Kind, src: &Path) -> Option<PathBuf> {
    let meta = fs::metadata(src).ok()?;
    let key = format!("{}{}|{}|{}", kind.prefix(), src.display(), meta.len(), mtime_ms(&meta)?);
    Some(kind.dir().join(format!("{:x}.jpg", md5::compute(key.as_bytes()))))
}

/// the cached file, generated first if it isn't there yet
pub fn ensure(kind: Kind, src: &Path) -> Result<PathBuf, String> {
    let out = cache_path(kind, src).ok_or_else(|| format!("can't stat {}", src.display()))?;
    if out.exists() {
        return Ok(out);
    }
    let img = decode_oriented(src)?;
    let long = kind.long();
    let img = if img.width().max(img.height()) > long { img.resize(long, long, FilterType::Lanczos3) } else { img };
    fs::create_dir_all(kind.dir()).map_err(|e| e.to_string())?;
    // write to a temp name first: the other app may be reading this folder
    let tmp = out.with_extension("part");
    img.to_rgb8().save_with_format(&tmp, image::ImageFormat::Jpeg).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &out).map_err(|e| e.to_string())?;
    Ok(out)
}

/// decodes an image with its EXIF orientation applied; HEIC, RAW and AVIF
/// go through the `converted/` JPEG (shared with the Electron app)
pub fn decode_oriented(src: &Path) -> Result<DynamicImage, String> {
    let e = crate::import::ext(src);
    let direct = !(crate::import::is_raw(src) || crate::import::is_heic(src) || e == "avif");
    if direct {
        if let Ok(img) = decode_file(src) {
            return Ok(img);
        }
    }
    decode_file(&displayable(src)?)
}

fn decode_file(src: &Path) -> Result<DynamicImage, String> {
    let mut dec = ImageReader::open(src)
        .map_err(|e| e.to_string())?
        .with_guessed_format()
        .map_err(|e| e.to_string())?
        .into_decoder()
        .map_err(|e| e.to_string())?;
    use image::ImageDecoder;
    let orient = dec.orientation().unwrap_or(image::metadata::Orientation::NoTransforms);
    let mut img = DynamicImage::from_decoder(dec).map_err(|e| e.to_string())?;
    img.apply_orientation(orient);
    Ok(img)
}

static CONV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// `convertToDisplayable`: converted/md5(path|size|mtimeMs).jpg — macOS
/// ImageIO (sips) develops HEIC and RAW (CR3 included); the largest
/// embedded JPEG is the RAW fallback
pub fn displayable(src: &Path) -> Result<PathBuf, String> {
    let meta = fs::metadata(src).map_err(|e| e.to_string())?;
    let key = format!("{}|{}|{}", src.display(), meta.len(), mtime_ms(&meta).unwrap_or(0.0));
    let hex = format!("{:x}", md5::compute(key.as_bytes()));
    let dir = crate::data_dir().join("converted");
    let (jpg, png) = (dir.join(format!("{hex}.jpg")), dir.join(format!("{hex}.png")));
    if jpg.exists() {
        return Ok(jpg);
    }
    if png.exists() {
        return Ok(png);
    }
    // one conversion at a time per file set: RAW development is heavy
    let _g = CONV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if jpg.exists() {
        return Ok(jpg);
    }
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let tmp = dir.join(format!("{hex}.part.jpg"));
    let ok = std::process::Command::new("/usr/bin/sips")
        .args(["-s", "format", "jpeg", "-s", "formatOptions", "95"])
        .arg(src)
        .arg("--out")
        .arg(&tmp)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    if ok && fs::metadata(&tmp).map(|m| m.len() > 1024).unwrap_or(false) {
        fs::rename(&tmp, &jpg).map_err(|e| e.to_string())?;
        return Ok(jpg);
    }
    let _ = fs::remove_file(&tmp);
    if crate::import::is_raw(src) {
        let buf = fs::read(src).map_err(|e| e.to_string())?;
        if let Some(j) = largest_embedded_jpeg(&buf) {
            fs::write(&tmp, j).map_err(|e| e.to_string())?;
            fs::rename(&tmp, &jpg).map_err(|e| e.to_string())?;
            return Ok(jpg);
        }
        return Err("raw decode failed".into());
    }
    Err(format!("can't decode {}", src.display()))
}

fn largest_embedded_jpeg(buf: &[u8]) -> Option<&[u8]> {
    let mut best: Option<(usize, usize)> = None;
    let mut i = 0;
    while i + 3 < buf.len() {
        if buf[i] == 0xff && buf[i + 1] == 0xd8 && buf[i + 2] == 0xff {
            if let Some(off) = buf[i + 3..].windows(2).position(|w| w == [0xff, 0xd9]) {
                let end = i + 3 + off;
                let len = end + 2 - i;
                if best.is_none_or(|b| len > b.1) {
                    best = Some((i, len));
                }
                i = end + 1;
            }
        }
        i += 1;
    }
    best.filter(|b| b.1 > 50 * 1024).map(|(s, l)| &buf[s..s + l])
}

pub fn load_rgb(path: &Path) -> Result<RgbImage, String> {
    Ok(image::open(path).map_err(|e| format!("{}: {e}", path.display()))?.to_rgb8())
}
