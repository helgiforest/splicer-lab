//! macOS specifics: the import panel that takes files AND folders in one
//! (Electron's showOpenDialog openFile+openDirectory+multiSelections)

use std::path::PathBuf;

const IMAGE_EXTS: [&str; 29] = [
    "jpg", "jpeg", "png", "webp", "gif", "avif", "bmp", "tif", "tiff", "heic", "heif", "cr2", "cr3", "nef", "nrw", "arw", "srf", "sr2", "orf", "rw2", "raf", "dng", "pef", "srw", "erf", "kdc", "3fr", "mrw", "x3f",
];

/// "Import photos or a folder": the picked files and folders (empty when
/// canceled). Must run on the main thread (egui's UI thread on macOS).
#[cfg(target_os = "macos")]
#[allow(deprecated)]
pub fn pick_files_or_folder() -> Vec<PathBuf> {
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSModalResponseOK, NSOpenPanel};
    use objc2_foundation::{NSArray, NSString};
    let Some(mtm) = MainThreadMarker::new() else { return vec![] };
    let panel = NSOpenPanel::openPanel(mtm);
    panel.setTitle(Some(&NSString::from_str("Import photos or a folder")));
    panel.setCanChooseFiles(true);
    panel.setCanChooseDirectories(true);
    panel.setAllowsMultipleSelection(true);
    let types: Vec<objc2::rc::Retained<NSString>> = IMAGE_EXTS.iter().map(|e| NSString::from_str(e)).collect();
    panel.setAllowedFileTypes(Some(&NSArray::from_retained_slice(&types)));
    if panel.runModal() != NSModalResponseOK {
        return vec![];
    }
    panel.URLs().iter().filter_map(|u| u.path().map(|p| PathBuf::from(p.to_string()))).collect()
}

#[cfg(not(target_os = "macos"))]
pub fn pick_files_or_folder() -> Vec<PathBuf> {
    rfd::FileDialog::new().set_title("Import photos or a folder").add_filter("Images", &IMAGE_EXTS).pick_files().unwrap_or_default()
}
