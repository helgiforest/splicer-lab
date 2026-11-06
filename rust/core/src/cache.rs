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

/// decodes a JPEG/PNG with its EXIF orientation applied
pub fn decode_oriented(src: &Path) -> Result<DynamicImage, String> {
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

pub fn load_rgb(path: &Path) -> Result<RgbImage, String> {
    Ok(image::open(path).map_err(|e| format!("{}: {e}", path.display()))?.to_rgb8())
}
