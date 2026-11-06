//! Importing — electron/main.cjs's isImg / scanDir / import-paths and the
//! renderer's loadRecords: files and folders become library items (folder
//! label = the picked folder's name + the subpath), watched roots are
//! rescanned for added/removed files.

use crate::library::Item;
use std::path::Path;

const NATIVE: &[&str] = &["jpg", "jpeg", "png", "webp", "gif", "avif", "bmp"];
const TIFF: &[&str] = &["tif", "tiff"];
const HEIC: &[&str] = &["heic", "heif"];
const RAW: &[&str] = &["cr2", "cr3", "nef", "nrw", "arw", "srf", "sr2", "orf", "rw2", "raf", "dng", "pef", "srw", "erf", "kdc", "3fr", "mrw", "x3f"];

pub fn ext(p: &Path) -> String {
    p.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default()
}
pub fn is_img(p: &Path) -> bool {
    let e = ext(p);
    NATIVE.contains(&e.as_str()) || TIFF.contains(&e.as_str()) || HEIC.contains(&e.as_str()) || RAW.contains(&e.as_str())
}
pub fn is_raw(p: &Path) -> bool {
    RAW.contains(&ext(p).as_str())
}
pub fn is_heic(p: &Path) -> bool {
    HEIC.contains(&ext(p).as_str())
}

#[derive(Clone, Debug)]
pub struct Record {
    pub path: String,
    pub name: String,
    pub folder: String,
    pub size: f64,
    pub mtime: f64,
}

fn mtime_ms(m: &std::fs::Metadata) -> f64 {
    m.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0.0, |d| d.as_secs() as f64 * 1000.0 + d.subsec_nanos() as f64 / 1e6)
}

pub fn scan_dir(dir: &Path, label: &str, out: &mut Vec<Record>) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let mut entries: Vec<_> = rd.filter_map(|e| e.ok()).collect();
    entries.sort_by_key(|e| e.file_name());
    for e in entries {
        let name = e.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }
        let full = e.path();
        let Ok(ft) = e.file_type() else { continue };
        if ft.is_dir() {
            scan_dir(&full, &format!("{label}/{name}"), out);
        } else if ft.is_file() && is_img(&full) {
            let m = e.metadata().ok();
            out.push(Record { path: full.to_string_lossy().to_string(), name, folder: label.to_string(), size: m.as_ref().map_or(0.0, |m| m.len() as f64), mtime: m.as_ref().map_or(0.0, mtime_ms) });
        }
    }
}

/// `import-paths`: folders are scanned (and become watched roots), loose
/// files go in with no folder
pub fn records_for(paths: &[std::path::PathBuf]) -> (Vec<Record>, Vec<String>) {
    let (mut recs, mut roots) = (vec![], vec![]);
    for p in paths {
        let Ok(m) = std::fs::metadata(p) else { continue };
        if m.is_dir() {
            let label = p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
            scan_dir(p, &label, &mut recs);
            roots.push(p.to_string_lossy().to_string());
        } else if m.is_file() && is_img(p) {
            recs.push(Record { path: p.to_string_lossy().to_string(), name: p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(), folder: String::new(), size: m.len() as f64, mtime: mtime_ms(&m) });
        }
    }
    (recs, roots)
}

/// the displayed (EXIF-oriented) size, from the header when possible
pub fn dims(p: &Path) -> Option<(u32, u32)> {
    let conv;
    let p = if is_raw(p) || is_heic(p) || ext(p) == "avif" {
        conv = crate::cache::displayable(p).ok()?;
        conv.as_path()
    } else {
        p
    };
    let r = image::ImageReader::open(p).ok()?.with_guessed_format().ok()?;
    let (w, h) = r.into_dimensions().ok()?;
    let turned = std::fs::File::open(p).ok().and_then(|f| {
        let mut br = std::io::BufReader::new(f);
        let ex = exif::Reader::new().read_from_container(&mut br).ok()?;
        let o = ex.get_field(exif::Tag::Orientation, exif::In::PRIMARY)?.value.get_uint(0)?;
        Some((5..=8).contains(&o))
    });
    Some(if turned == Some(true) { (h, w) } else { (w, h) })
}

/// a new library item for a record (None when the file can't be decoded)
pub fn item_for(r: &Record, added_at: f64) -> Option<Item> {
    let (w, h) = dims(Path::new(&r.path))?;
    let v = serde_json::json!({
        "id": uuid_v4(), "path": r.path, "name": r.name, "folder": r.folder,
        "w": w, "h": h, "sizeBytes": r.size, "mtime": r.mtime, "rating": 0,
        "addedAt": added_at, "edits": null, "size": r.size,
    });
    serde_json::from_value(v).ok()
}

fn uuid_v4() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    // 128 random-ish bits: time + address entropy through md5
    static N: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = N.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let t = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_nanos());
    let mut b = md5::compute(format!("{t}|{n}|{:p}", &n)).0;
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &h[0..8], &h[8..12], &h[12..16], &h[16..20], &h[20..32])
}
