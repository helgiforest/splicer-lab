//! Splicer Lab core: the photo library, on-disk caches and (later) every
//! image algorithm — no UI. Shares its data directory and file formats with
//! the Electron app, so both see the same library, edits and caches.

pub mod cache;
pub mod library;

use std::path::PathBuf;

/// `~/Library/Application Support/Splicer Lab` (Electron's userData for the
/// app; the same folder on every platform's equivalent).
pub fn data_dir() -> PathBuf {
    dirs::data_dir().unwrap_or_else(|| PathBuf::from(".")).join("Splicer Lab")
}
