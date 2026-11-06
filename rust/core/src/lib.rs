//! Splicer Lab core: the photo library, on-disk caches and every image
//! algorithm — no UI. Shares its data directory and file formats with the
//! Electron app, so both see the same library, edits and caches.

pub mod cache;
pub mod color;
pub mod exif;
pub mod import;
pub mod export;
pub mod jsnum;
pub mod remove;
pub mod stamp;
pub mod straighten;
pub mod library;
pub mod neural;
pub mod render;
pub mod wb;

use std::path::PathBuf;

/// `~/Library/Application Support/Splicer Lab` (Electron's userData for the
/// app; the same folder on every platform's equivalent).
pub fn data_dir() -> PathBuf {
    // SPLICER_DATA: another data folder (tests run on a copy)
    if let Ok(d) = std::env::var("SPLICER_DATA") {
        return PathBuf::from(d);
    }
    dirs::data_dir().unwrap_or_else(|| PathBuf::from(".")).join("Splicer Lab")
}

/// runs `f(y, row)` over every `stride`-byte row of `buf`, rows split across
/// all cores
pub fn par_rows<F>(buf: &mut [u8], stride: usize, f: F)
where
    F: Fn(usize, &mut [u8]) + Sync,
{
    let rows = buf.len() / stride;
    let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).min(rows.max(1));
    let per = rows.div_ceil(threads);
    std::thread::scope(|sc| {
        for (i, chunk) in buf.chunks_mut(per * stride).enumerate() {
            let f = &f;
            sc.spawn(move || {
                for (j, row) in chunk.chunks_mut(stride).enumerate() {
                    f(i * per + j, row);
                }
            });
        }
    });
}
