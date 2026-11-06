//! Library operations: import (dialogs, drag & drop), syncing watched
//! folders with the disk, removing a folder, and the right-click menus.

use crate::widgets::pal;
use crate::App;
use eframe::egui::{self, vec2, FontId, RichText, Sense, Stroke};
use splicer_core::import::{self, Record};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

pub enum Ctx {
    Import,
    Folder(String),
    Export(Vec<usize>),
}

pub struct Menu {
    pub at: egui::Pos2,
    pub kind: Ctx,
}

/// imports in the background: decoding headers for thousands of files
/// shouldn't stall the UI
pub fn import(app: &mut App, paths: Vec<PathBuf>, ctx: &egui::Context) {
    let (recs, roots) = import::records_for(&paths);
    let mut watched: Vec<String> = app.lib.watched_roots.iter().filter_map(|v| v.as_str().map(String::from)).collect();
    for r in roots {
        if !watched.contains(&r) {
            watched.push(r);
        }
    }
    app.lib.watched_roots = watched.into_iter().map(serde_json::Value::from).collect();
    let existing: std::collections::HashSet<&str> = app.lib.items.iter().map(|i| i.path.as_str()).collect();
    let fresh: Vec<Record> = recs.into_iter().filter(|r| !existing.contains(r.path.as_str())).collect();
    if fresh.is_empty() {
        app.toast_lib(if paths.is_empty() { "No supported images found" } else { "These photos are already in the library" });
        app.mark_dirty();
        return;
    }
    load_records(app, fresh, None, ctx);
}

/// decodes the records' sizes on worker threads, then adds them
fn load_records(app: &mut App, recs: Vec<Record>, sync_note: Option<(String, usize)>, ctx: &egui::Context) {
    let slot: Arc<Mutex<Option<Vec<splicer_core::library::Item>>>> = Arc::new(Mutex::new(None));
    app.pending_import.push((slot.clone(), sync_note));
    let ctx = ctx.clone();
    let base = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_millis() as f64);
    std::thread::spawn(move || {
        let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4);
        let chunk = recs.len().div_ceil(threads).max(1);
        let items: Vec<splicer_core::library::Item> = std::thread::scope(|s| {
            let hs: Vec<_> = recs.chunks(chunk).enumerate().map(|(ci, c)| s.spawn(move || c.iter().enumerate().filter_map(|(i, r)| import::item_for(r, base + (ci * chunk + i) as f64)).collect::<Vec<_>>())).collect();
            hs.into_iter().flat_map(|h| h.join().unwrap_or_default()).collect()
        });
        *slot.lock().unwrap() = Some(items);
        ctx.request_repaint();
    });
}

/// lands finished imports in the library
pub fn poll(app: &mut App) {
    let mut done = vec![];
    for (i, (slot, _)) in app.pending_import.iter().enumerate() {
        if slot.lock().unwrap().is_some() {
            done.push(i);
        }
    }
    for i in done.into_iter().rev() {
        let (slot, note) = app.pending_import.remove(i);
        let items = slot.lock().unwrap().take().unwrap_or_default();
        let existing: std::collections::HashSet<String> = app.lib.items.iter().map(|i| i.path.clone()).collect();
        let add: Vec<_> = items.into_iter().filter(|i| !existing.contains(&i.path)).collect();
        let n = add.len();
        app.lib.items.extend(add);
        match note {
            Some((root, removed)) => {
                if n > 0 || removed > 0 {
                    let mut parts = vec![];
                    if n > 0 {
                        parts.push(format!("+{n}"));
                    }
                    if removed > 0 {
                        parts.push(format!("−{removed}"));
                    }
                    app.toast_lib(&format!("\"{}\" synced ({})", root.rsplit('/').next().unwrap_or(&root), parts.join(", ")));
                }
            }
            None => app.toast_lib(&if n == 0 { "Couldn't decode those files".to_string() } else { format!("Imported {n} photo{}", if n > 1 { "s" } else { "" }) }),
        }
        if n > 0 {
            app.mark_dirty();
        }
        app.refilter();
    }
}

/// `folder-scan`: drop items whose files are gone, refresh size/mtime,
/// add new files
pub fn sync_roots(app: &mut App, ctx: &egui::Context) {
    let roots: Vec<String> = app.lib.watched_roots.iter().filter_map(|v| v.as_str().map(String::from)).collect();
    for root in roots {
        let rp = PathBuf::from(&root);
        if !rp.exists() {
            continue;
        }
        let label = rp.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
        let mut recs = vec![];
        import::scan_dir(&rp, &label, &mut recs);
        let present: std::collections::HashMap<&str, &Record> = recs.iter().map(|r| (r.path.as_str(), r)).collect();
        let before = app.lib.items.len();
        let prefix = format!("{root}/");
        app.lib.items.retain(|it| !it.path.starts_with(&prefix) || present.contains_key(it.path.as_str()));
        let removed = before - app.lib.items.len();
        let mut touched = removed > 0;
        for it in app.lib.items.iter_mut() {
            if let Some(r) = present.get(it.path.as_str()) {
                if r.size != it.size_bytes || (r.mtime - it.mtime).abs() > 0.5 {
                    it.size_bytes = r.size;
                    it.mtime = r.mtime;
                    touched = true;
                }
            }
        }
        let have: std::collections::HashSet<&str> = app.lib.items.iter().map(|i| i.path.as_str()).collect();
        let fresh: Vec<Record> = recs.iter().filter(|r| !have.contains(r.path.as_str())).cloned().collect();
        if touched {
            app.mark_dirty();
            app.refilter();
        }
        if !fresh.is_empty() {
            load_records(app, fresh, Some((root.clone(), removed)), ctx);
        } else if removed > 0 {
            app.toast_lib(&format!("\"{label}\" synced (−{removed})"));
        }
    }
}

/// `removeFolder`: the folder's photos leave the library (files stay), its
/// root stops being watched
pub fn remove_folder(app: &mut App, label: &str) {
    let inside = |f: &str| f == label || f.starts_with(&format!("{label}/"));
    let n = app.lib.items.iter().filter(|i| inside(&i.folder)).count();
    if n == 0 {
        return;
    }
    let group = label.split('/').next().unwrap_or(label).to_string();
    let roots_before = app.lib.watched_roots.clone();
    // a subfolder alone doesn't stop the root being watched
    if !label.contains('/') {
        app.lib.watched_roots.retain(|r| r.as_str().is_none_or(|r| !r.ends_with(&format!("/{group}"))));
    }
    let gone: Vec<_> = app.lib.items.iter().filter(|i| inside(&i.folder)).cloned().collect();
    app.lib.items.retain(|i| !inside(&i.folder));
    app.selected.clear();
    app.cursor = None;
    app.filter = crate::Filter::All;
    app.refilter();
    app.mark_dirty();
    app.toast_lib(&format!("Removed \"{}\" ({n} photo{}) — files stay on disk", label.rsplit('/').next().unwrap_or(label), if n > 1 { "s" } else { "" }));
    app.undo_remove = Some((gone, roots_before));
}

fn undo_remove(app: &mut App) {
    if let Some((items, roots)) = app.undo_remove.take() {
        let have: std::collections::HashSet<String> = app.lib.items.iter().map(|i| i.path.clone()).collect();
        app.lib.items.extend(items.into_iter().filter(|i| !have.contains(&i.path)));
        app.lib.watched_roots = roots;
        app.lib_toast = None;
        app.refilter();
        app.mark_dirty();
    }
}

/// the library's toast pill, bottom centre (with Undo after a removal)
pub fn toast(app: &mut App, ctx: &egui::Context) {
    let Some((msg, at)) = app.lib_toast.clone() else { return };
    let life = if app.undo_remove.is_some() { 6.0 } else { 3.2 };
    let t = at.elapsed().as_secs_f32();
    if t > life {
        app.lib_toast = None;
        app.undo_remove = None;
        return;
    }
    let p = pal(&egui::Ui::new(ctx.clone(), egui::Id::new("t"), egui::UiBuilder::new()));
    let screen = ctx.content_rect();
    let alpha = ((life - t) / 0.25).clamp(0.0, 1.0).min((t / 0.15).clamp(0.0, 1.0));
    let mut undo = false;
    egui::Area::new(egui::Id::new("lib-toast")).order(egui::Order::Tooltip).anchor(egui::Align2::CENTER_BOTTOM, vec2(0.0, -24.0)).show(ctx, |ui| {
        ui.set_opacity(alpha);
        egui::Frame::new().fill(p.raised).stroke(Stroke::new(1.0, p.stroke)).corner_radius(10.0).inner_margin(egui::Margin::symmetric(16, 10)).shadow(egui::epaint::Shadow { offset: [0, 8], blur: 24, spread: 0, color: egui::Color32::from_black_alpha(90) }).show(ui, |ui| {
            ui.set_max_width(screen.width() - 80.0);
            ui.horizontal(|ui| {
                ui.label(RichText::new(&msg).size(13.0).color(p.text));
                if app.undo_remove.is_some() {
                    ui.add_space(8.0);
                    // .toast-act: 13px 600, uppercase, letter-spacing .05em
                    let g = crate::widgets::spaced(ui, "UNDO", crate::theme::font(13.0, crate::theme::W_SEMIBOLD), p.accent, 0.65);
                    let (r, resp) = ui.allocate_exact_size(g.size(), Sense::click());
                    ui.painter().galley(r.min, g, p.accent);
                    if resp.hovered() {
                        ui.painter().hline(r.x_range(), r.bottom(), Stroke::new(1.0, p.accent));
                    }
                    if resp.clicked() {
                        undo = true;
                    }
                }
            });
        });
    });
    if undo {
        undo_remove(app);
    }
    ctx.request_repaint_after(std::time::Duration::from_millis(100));
}

/// the overlay while files are dragged over the window
pub fn drop_hint(ctx: &egui::Context) {
    if !ctx.input(|i| !i.raw.hovered_files.is_empty()) {
        return;
    }
    let p = pal(&egui::Ui::new(ctx.clone(), egui::Id::new("d"), egui::UiBuilder::new()));
    let r = ctx.content_rect().shrink(12.0);
    let painter = ctx.layer_painter(egui::LayerId::new(egui::Order::Foreground, egui::Id::new("drop")));
    painter.rect_filled(r, 14.0, p.bg.gamma_multiply(0.85));
    painter.rect_stroke(r, 14.0, Stroke::new(2.0, p.accent), egui::StrokeKind::Inside);
    painter.text(r.center(), egui::Align2::CENTER_CENTER, "Drop photos or folders to import", crate::theme::font(17.0, crate::theme::W_SEMIBOLD), p.text);
}

/// .cm-title: 10px, letter-spacing .1em, uppercase, faint
fn cm_title(ui: &mut egui::Ui, t: &str, p: crate::theme::Pal) {
    let g = crate::widgets::spaced(ui, &t.to_uppercase(), FontId::proportional(10.0), p.faint, 1.0);
    let (r, _) = ui.allocate_exact_size(vec2(ui.available_width(), g.size().y + 10.0), Sense::hover());
    ui.painter().galley(r.min + vec2(10.0, 6.0), g, p.faint);
}

/// the right-click menu
pub fn menu(app: &mut App, ctx: &egui::Context) {
    let Some(m) = app.ctx_menu.take() else { return };
    let p = pal(&egui::Ui::new(ctx.clone(), egui::Id::new("m"), egui::UiBuilder::new()));
    let mut keep = true;
    let presets: Vec<serde_json::Value> = app.lib.settings.get("exportPresets").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let screen = ctx.content_rect();
    let h_est = match &m.kind { Ctx::Import => 100.0, Ctx::Folder(_) => 80.0, Ctx::Export(_) => 80.0 + 44.0 * presets.len() as f32 };
    let at = egui::pos2(m.at.x.min(screen.right() - 268.0), m.at.y.min(screen.bottom() - h_est - 8.0));
    let mut drop_preset: Option<usize> = None;
    let resp = egui::Area::new(egui::Id::new("ctx-menu")).fixed_pos(at).order(egui::Order::Foreground).show(ctx, |ui| {
        egui::Frame::new().fill(p.surface).stroke(Stroke::new(1.0, p.stroke)).corner_radius(10.0).inner_margin(egui::Margin::same(6)).shadow(egui::epaint::Shadow { offset: [0, 8], blur: 24, spread: 0, color: egui::Color32::from_black_alpha(110) }).show(ui, |ui| {
            ui.set_width(260.0);
            let item = |ui: &mut egui::Ui, name: &str, sub: &str, danger: bool| -> bool {
                let (r, resp) = ui.allocate_exact_size(vec2(ui.available_width(), if sub.is_empty() { 30.0 } else { 40.0 }), Sense::click());
                if resp.hovered() {
                    ui.painter().rect_filled(r, 7.0, p.raised);
                }
                ui.painter().text(r.left_top() + vec2(10.0, 7.0), egui::Align2::LEFT_TOP, name, FontId::proportional(13.0), if danger { p.danger } else { p.text });
                if !sub.is_empty() {
                    ui.painter().text(r.left_bottom() + vec2(10.0, -6.0), egui::Align2::LEFT_BOTTOM, sub, FontId::monospace(10.5), p.faint);
                }
                resp.clicked()
            };
            match &m.kind {
                Ctx::Import => {
                    if item(ui, "Photos…", "pick image files", false) {
                        keep = false;
                        if let Some(fs) = rfd::FileDialog::new().set_title("Import photos").add_filter("Images", &["jpg", "jpeg", "png", "webp", "gif", "avif", "bmp", "tif", "tiff", "heic", "heif", "cr2", "cr3", "nef", "nrw", "arw", "srf", "sr2", "orf", "rw2", "raf", "dng", "pef", "srw", "erf", "kdc", "3fr", "mrw", "x3f"]).pick_files() {
                            import(app, fs, ctx);
                        }
                    }
                    if item(ui, "Folder…", "import and keep it in sync", false) {
                        keep = false;
                        if let Some(f) = rfd::FileDialog::new().set_title("Import a folder").pick_folder() {
                            import(app, vec![f], ctx);
                        }
                    }
                }
                Ctx::Folder(label) => {
                    cm_title(ui, label.rsplit('/').next().unwrap_or(label), p);
                    if item(ui, "Remove folder from library", "files stay on disk", true) {
                        let l = label.clone();
                        remove_folder(app, &l);
                        keep = false;
                    }
                }
                Ctx::Export(ids) => {
                    cm_title(ui, &if ids.len() > 1 { format!("Export {} photos", ids.len()) } else { "Export photo".into() }, p);
                    for (pi, pr) in presets.iter().enumerate() {
                        let sub = format!("≤{} MB · {} · {}% → {}", pr.get("targetMB").and_then(|v| v.as_f64()).unwrap_or(2.0), pr.get("format").and_then(|v| v.as_str()).unwrap_or("jpeg").to_uppercase(), pr.get("scale").and_then(|v| v.as_u64()).unwrap_or(100), pr.get("dir").and_then(|v| v.as_str()).unwrap_or("").rsplit('/').next().unwrap_or(""));
                        let top = ui.cursor().top();
                        let x_rect = egui::Rect::from_min_size(egui::pos2(ui.max_rect().right() - 28.0, top + 6.0), vec2(22.0, 22.0));
                        let x_hit = ui.ctx().pointer_hover_pos().is_some_and(|q| x_rect.contains(q));
                        let clicked = item(ui, pr.get("name").and_then(|v| v.as_str()).unwrap_or("Preset"), &sub, false);
                        if ui.rect_contains_pointer(egui::Rect::from_min_max(egui::pos2(ui.max_rect().left(), top), egui::pos2(ui.max_rect().right(), top + 40.0))) {
                            if x_hit {
                                ui.painter().rect_filled(x_rect, 5.0, p.stroke);
                            }
                            ui.painter().text(x_rect.center(), egui::Align2::CENTER_CENTER, "✕", FontId::proportional(11.0), if x_hit { p.text } else { p.faint });
                        }
                        if clicked && x_hit {
                            drop_preset = Some(pi);
                            continue;
                        }
                        if clicked {
                            let items = crate::export_ui::items_for(app, ids);
                            let dir = pr.get("dir").and_then(|v| v.as_str()).map(PathBuf::from);
                            crate::export_ui::run(app, items, crate::export_ui::preset_opts(pr), dir, ctx);
                            keep = false;
                        }
                    }
                    if item(ui, "Export…", "choose format, size and folder", false) {
                        app.export_dialog = Some(crate::export_ui::Dialog::new(crate::export_ui::items_for(app, ids)));
                        keep = false;
                    }
                }
            }
        });
    });
    if let Some(i) = drop_preset {
        let mut list = presets.clone();
        list.remove(i);
        app.set_setting("exportPresets", serde_json::Value::Array(list));
    }
    let clicked_away = ctx.input(|i| i.pointer.any_pressed()) && !resp.response.contains_pointer() && !resp.response.hovered();
    if keep && !clicked_away && !ctx.input(|i| i.key_pressed(egui::Key::Escape)) {
        app.ctx_menu = Some(m);
    }
}
