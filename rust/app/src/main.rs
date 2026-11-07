#![allow(deprecated)]
//! Splicer Lab — native Rust edition (egui). The library and the editor,
//! laid out and styled like the Electron app (src/App.jsx), on the same
//! library.json and caches.

mod crop;
mod develop;
mod editor;
mod export_ui;
mod library_ops;
mod loader;
mod theme;
mod tools;
mod gpu;
mod widgets;
mod zoom;

use eframe::egui::{self, pos2, vec2, Align2, Color32, FontId, Key, Rect, Sense, Stroke, StrokeKind, TextureHandle, TextureOptions};
use loader::{Job, Loader};
use splicer_core::cache::Kind;
use splicer_core::library::{Item, Library};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use widgets::{ghost_icon, paint_icon, pal};

pub const GRID_TEX_LONG: u32 = 320;
const MAX_TEXTURES: usize = 700;
const SIDEBAR_MIN_W: f32 = 160.0;
const SIDEBAR_MAX_W: f32 = 420.0;

fn main() -> eframe::Result {
    let opts = eframe::NativeOptions {
        viewport: egui::ViewportBuilder::default()
            .with_title("Splicer Lab")
            .with_inner_size([1440.0, 920.0])
            .with_min_inner_size([900.0, 560.0])
            .with_icon(eframe::icon_data::from_png_bytes(include_bytes!("../../../build/icon.png")).unwrap_or_default()),
        ..Default::default()
    };
    eframe::run_native("Splicer Lab", opts, Box::new(|cc| Ok(Box::new(App::new(cc)))))
}

#[derive(PartialEq, Clone)]
pub enum Filter {
    All,
    Edited,
    Folder(String),
}

pub struct App {
    pub lib: Library,
    load_error: Option<String>,
    pub filter: Filter,
    min_rating: u8,
    sort_desc: bool,
    pub visible: Vec<usize>,
    pub selected: HashSet<usize>,
    select_mode: bool,
    pub cursor: Option<usize>,
    loader: Loader,
    pub textures: HashMap<String, TextureHandle>,
    tex_order: Vec<String>,
    pub failed: HashMap<String, String>,
    pub editor: Option<editor::Editor>,
    thumb: f32,
    dirty: Option<std::time::Instant>,
    pub save_error: Option<String>,
    shot: Option<Shot>,
    pub export_dialog: Option<export_ui::Dialog>,
    pub export_progress: Option<std::sync::Arc<std::sync::Mutex<export_ui::Progress>>>,
    pub export_done_at: Option<std::time::Instant>,
    pub pending_import: Vec<(std::sync::Arc<std::sync::Mutex<Option<Vec<Item>>>>, Option<(String, usize)>)>,
    pub ctx_menu: Option<library_ops::Menu>,
    pub lib_toast: Option<(String, std::time::Instant)>,
    /// what "Undo" on the remove-folder toast brings back
    pub undo_remove: Option<(Vec<Item>, Vec<serde_json::Value>)>,
    focused: bool,
    preview_due: bool,
}

/// SPLICER_SHOT=out.png [SPLICER_SHOT_OPEN=n] [SPLICER_SHOT_AT=secs]
/// [SPLICER_SHOT_ADJUST=json] [SPLICER_SHOT_MODE=crop|…]: screenshot the
/// window after a while (opening the n-th photo first) — UI checks without
/// anyone at the screen
struct Shot {
    path: String,
    open: Option<usize>,
    started: std::time::Instant,
    requested: bool,
}

impl App {
    fn new(cc: &eframe::CreationContext) -> App {
        egui_extras::install_image_loaders(&cc.egui_ctx);
        if let Some(rs) = cc.wgpu_render_state.as_ref() {
            gpu::init(rs);
        }
        theme::fonts(&cc.egui_ctx);
        let path = splicer_core::data_dir().join("library.json");
        let (lib, load_error) = match Library::load(&path) {
            Ok(l) => (l, None),
            Err(e) => (Library::default(), Some(e)),
        };
        theme::set(&cc.egui_ctx, lib.settings.get("theme").and_then(|v| v.as_str()) == Some("light"));
        use splicer_core::remove::{set_ai_mode, AiMode};
        let mode = AiMode::from_setting(lib.settings.get("aiMode").and_then(|v| v.as_str()));
        set_ai_mode(mode);
        if mode != AiMode::Off {
            // the networks load in the background (LaMa ~15 s)
            std::thread::spawn(move || {
                splicer_core::neural::warm(splicer_core::neural::Engine::Migan);
                if mode == AiMode::Max {
                    splicer_core::neural::warm(splicer_core::neural::Engine::Lama);
                }
            });
        }
        let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).clamp(2, 6);
        let thumb = lib.settings.get("thumb").and_then(|v| v.as_f64()).unwrap_or(200.0) as f32;
        let mut app = App {
            lib,
            load_error,
            filter: Filter::All,
            min_rating: 0,
            sort_desc: true,
            visible: vec![],
            selected: HashSet::new(),
            select_mode: false,
            cursor: None,
            loader: Loader::new(threads, cc.egui_ctx.clone()),
            textures: HashMap::new(),
            tex_order: vec![],
            failed: HashMap::new(),
            editor: None,
            thumb,
            dirty: None,
            save_error: None,
            export_dialog: None,
            export_progress: None,
            export_done_at: None,
            pending_import: vec![],
            ctx_menu: None,
            lib_toast: None,
            undo_remove: None,
            focused: false,
            preview_due: false,
            shot: std::env::var("SPLICER_SHOT").ok().map(|path| Shot {
                path,
                open: std::env::var("SPLICER_SHOT_OPEN").ok().and_then(|v| v.parse().ok()),
                started: std::time::Instant::now(),
                requested: false,
            }),
        };
        app.refilter();
        app
    }

    pub fn setting_f32(&self, key: &str, default: f32) -> f32 {
        self.lib.settings.get(key).and_then(|v| v.as_f64()).map_or(default, |v| v as f32)
    }
    pub fn set_setting(&mut self, key: &str, v: serde_json::Value) {
        if !self.lib.settings.is_object() {
            self.lib.settings = serde_json::Value::Object(Default::default());
        }
        self.lib.settings.as_object_mut().unwrap().insert(key.into(), v);
        self.mark_dirty();
    }

    pub fn refilter(&mut self) {
        let f = self.filter.clone();
        let items = &self.lib.items;
        let mut v: Vec<usize> = (0..items.len())
            .filter(|&i| {
                let it = &items[i];
                let inf = match &f {
                    Filter::All => true,
                    Filter::Edited => it.is_edited(),
                    Filter::Folder(name) => &it.folder == name || it.folder.starts_with(&format!("{name}/")),
                };
                inf && (self.min_rating == 0 || it.rating >= self.min_rating)
            })
            .collect();
        let desc = self.sort_desc;
        v.sort_by(|&a, &b| {
            let o = items[a].added_at.partial_cmp(&items[b].added_at).unwrap_or(std::cmp::Ordering::Equal);
            if desc { o.reverse() } else { o }
        });
        self.visible = v;
    }

    /// texture key for an item: changes with its edits, so an edit re-renders
    pub fn item_key(prefix: &str, it: &Item) -> String {
        let e = it.edits.as_ref().map(|v| format!("{:x}", md5::compute(v.to_string()))).unwrap_or_default();
        format!("{prefix}:{}:{e}", it.id)
    }

    pub fn item_texture(&mut self, prefix: &str, idx: usize, kind: Kind, max_long: u32) -> Option<TextureHandle> {
        let it = &self.lib.items[idx];
        let key = Self::item_key(prefix, it);
        if let Some(t) = self.textures.get(&key) {
            let t = t.clone();
            if let Some(pos) = self.tex_order.iter().position(|k| k == &key) {
                let k = self.tex_order.remove(pos);
                self.tex_order.push(k);
            }
            return Some(t);
        }
        if !self.failed.contains_key(&key) {
            // an edited photo shows its baked preview (previews/, written by
            // either app's editor) — never a retouch re-run per tile; without
            // one, the plain thumbnail, like the Electron grid
            let kind = match kind {
                Kind::Thumb if it.is_edited() && splicer_core::cache::cache_path(Kind::Preview, std::path::Path::new(&it.path)).is_some_and(|p| p.exists()) => Kind::Preview,
                k => k,
            };
            self.loader.request(Job { key, kind, src: PathBuf::from(&it.path), max_long, edits: None });
        }
        None
    }

    fn take_loaded(&mut self, ctx: &egui::Context) {
        for done in self.loader.poll() {
            match done.image {
                Ok(img) => {
                    let opts = TextureOptions { magnification: egui::TextureFilter::Linear, minification: egui::TextureFilter::Linear, mipmap_mode: Some(egui::TextureFilter::Linear), ..Default::default() };
                    let tex = ctx.load_texture(&done.key, img, opts);
                    self.textures.insert(done.key.clone(), tex);
                    self.tex_order.push(done.key);
                }
                Err(e) => {
                    self.failed.insert(done.key, e);
                }
            }
        }
        while self.tex_order.len() > MAX_TEXTURES {
            let k = self.tex_order.remove(0);
            self.textures.remove(&k);
        }
    }

    pub fn toast_lib(&mut self, msg: &str) {
        self.lib_toast = Some((msg.to_string(), std::time::Instant::now()));
        self.undo_remove = None;
    }

    pub fn mark_dirty(&mut self) {
        self.dirty = Some(std::time::Instant::now());
        if self.editor.is_some() {
            self.preview_due = true;
        }
    }

    /// writes library.json, plus — for the photo open in the editor — the
    /// small preview the Electron app's grid shows, so it's current there too
    pub fn save(&mut self) {
        self.dirty = None;
        let path = splicer_core::data_dir().join("library.json");
        self.save_error = self.lib.save(&path).err();
    }

    /// the small baked preview the grids (this app's and Electron's) show
    /// for an edited photo — written once the editor's image is final
    pub fn write_preview(&mut self) {
        self.preview_due = false;
        let mut refreshed = None;
        if let Some(ed) = self.editor.as_ref().filter(|ed| ed.dev.settled()) {
            if let Some(img) = &ed.dev.colored {
                let it = &self.lib.items[ed.idx];
                if let Some(out) = splicer_core::cache::cache_path(Kind::Preview, std::path::Path::new(&it.path)) {
                    let (w, h) = (img.width(), img.height());
                    let k = (560.0 / w.max(h) as f32).min(1.0);
                    let small = image::imageops::thumbnail(img, ((w as f32 * k) as u32).max(1), ((h as f32 * k) as u32).max(1));
                    let _ = std::fs::create_dir_all(out.parent().unwrap());
                    let tmp = out.with_extension("part");
                    if small.save_with_format(&tmp, image::ImageFormat::Jpeg).is_ok() && std::fs::rename(&tmp, &out).is_ok() {
                        refreshed = Some(format!("t:{}:", it.id));
                    }
                }
            }
        }
        // the tile picks the new preview up
        if let Some(prefix) = refreshed {
            self.textures.retain(|k, _| !k.starts_with(&prefix));
        }
    }

    /// before the editor lets go of a photo: its preview, if it's final
    pub fn flush_preview(&mut self) {
        if self.preview_due && self.editor.as_ref().is_some_and(|e| e.dev.settled()) {
            self.write_preview();
        }
        self.preview_due = false;
    }

    pub fn open_editor(&mut self, idx: usize) {
        self.flush_preview();
        self.cursor = Some(idx);
        self.editor = Some(editor::Editor::new(&self.lib.items[idx], idx));
    }

    pub fn toggle_theme(&mut self, ctx: &egui::Context) {
        let next_light = theme::pal(ctx).dark;
        theme::set(ctx, next_light);
        self.set_setting("theme", (if next_light { "light" } else { "dark" }).into());
    }

    // ------------------------------------------------------------ library UI

    fn topbar(&mut self, root: &mut egui::Ui) {
        let p = pal(root);
        egui::Panel::top("top").exact_size(52.0).frame(egui::Frame::new().fill(p.surface).inner_margin(egui::Margin::symmetric(16, 0))).show(root, |ui| {
            let r = ui.max_rect();
            ui.painter().hline(r.x_range(), r.bottom() - 0.5, Stroke::new(1.0, p.stroke_soft));
            ui.horizontal_centered(|ui| {
                ui.spacing_mut().item_spacing.x = 12.0;
                let (dot, _) = ui.allocate_exact_size(vec2(7.0, 7.0), Sense::hover());
                ui.painter().circle_filled(dot.center(), 3.5, p.accent);
                ui.add_space(-4.0);
                brand(ui, p);
                let up = ghost_icon(ui, "upload", "Import photos or a folder", false);
                if up.clicked() {
                    self.ctx_menu = Some(library_ops::Menu { at: up.rect.left_bottom() + vec2(0.0, 6.0), kind: library_ops::Ctx::Import });
                }
                ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                    ui.spacing_mut().item_spacing.x = 6.0;
                    let dark = p.dark;
                    if ghost_icon(ui, if dark { "sun" } else { "moon" }, if dark { "Switch to light theme" } else { "Switch to dark theme" }, false).clicked() {
                        let ctx = ui.ctx().clone();
                        self.toggle_theme(&ctx);
                    }
                    if !self.selected.is_empty() {
                        if ghost_icon(ui, "export", &format!("Export {} selected photos", self.selected.len()), false).clicked() {
                            let mut idxs: Vec<usize> = self.selected.iter().copied().collect();
                            idxs.sort();
                            self.export_dialog = Some(export_ui::Dialog::new(export_ui::items_for(self, &idxs)));
                        }
                        if ghost_icon(ui, "reset", "Reset all edits on the selected photos", false).clicked() {
                            for &i in &self.selected {
                                self.lib.items[i].edits = None;
                            }
                            self.mark_dirty();
                        }
                        if ghost_icon(ui, "close", "Cancel selection", false).clicked() {
                            self.selected.clear();
                            self.select_mode = false;
                        }
                        ui.label(egui::RichText::new(self.selected.len().to_string()).size(13.0).color(p.muted));
                    } else if ghost_icon(ui, "select", "Select photos", self.select_mode).clicked() {
                        self.select_mode = !self.select_mode;
                    }
                    ui.add_space(6.0);
                    ui.allocate_ui(vec2(110.0, 20.0), |ui| {
                        let mut v = self.thumb as f64;
                        if widgets::range_track(ui, &mut v, 96.0, 280.0, 96.0, None).changed() {
                            self.thumb = v as f32;
                        }
                    });
                    if ghost_icon(ui, "sort", if self.sort_desc { "Newest first" } else { "Oldest first" }, false).clicked() {
                        self.sort_desc = !self.sort_desc;
                        self.refilter();
                    }
                });
            });
        });
    }

    fn sidebar(&mut self, root: &mut egui::Ui) {
        let p = pal(root);
        let width = self.setting_f32("sidebarWidth", 208.0).clamp(SIDEBAR_MIN_W, SIDEBAR_MAX_W);
        let resp = egui::Panel::left("side").exact_size(width).frame(egui::Frame::new().fill(p.surface).inner_margin(egui::Margin::symmetric(10, 14))).show(root, |ui| {
            egui::ScrollArea::vertical().auto_shrink([false, false]).show(ui, |ui| {
                ui.spacing_mut().item_spacing.y = 0.0;
                let mut pick = None;
                let edited = self.lib.items.iter().filter(|i| i.is_edited()).count();
                if side_item(ui, Some("photos"), "All Photos", self.lib.items.len(), self.filter == Filter::All, 0).clicked() {
                    pick = Some(Filter::All);
                }
                if side_item(ui, Some("level"), "Edited", edited, self.filter == Filter::Edited, 0).clicked() {
                    pick = Some(Filter::Edited);
                }
                side_label(ui, "Sort by rating");
                // .side-rating: padding 2px 10px 4px; 15px stars, 2px padding, 1px gap
                let (row, _) = ui.allocate_exact_size(vec2(ui.available_width(), 2.0 + 19.0 + 4.0), Sense::hover());
                let mut x = row.left() + 10.0;
                for n in 1..=5u8 {
                    let r = Rect::from_min_size(pos2(x, row.top() + 2.0), vec2(19.0, 19.0));
                    let resp = ui.interact(r, egui::Id::new(("side-star", n)), Sense::click()).on_hover_text(format!("Show ★{n} and up"));
                    let c = if n <= self.min_rating { p.accent } else if resp.hovered() { p.muted } else { p.faint };
                    ui.painter().text(r.center(), Align2::CENTER_CENTER, "★", FontId::proportional(15.0), c);
                    if resp.clicked() {
                        self.min_rating = if self.min_rating == n { 0 } else { n };
                        self.refilter();
                    }
                    x += 20.0;
                }
                if self.min_rating > 0 {
                    let r = Rect::from_min_size(pos2(x + 4.0, row.top() + 6.0), vec2(11.0, 11.0));
                    let resp = ui.interact(r.expand(3.0), egui::Id::new("side-star-clear"), Sense::click()).on_hover_text("Clear filter");
                    paint_icon(ui, "close", r, if resp.hovered() { p.muted } else { p.faint });
                    if resp.clicked() {
                        self.min_rating = 0;
                        self.refilter();
                    }
                }
                // hierarchical folder tree: every path prefix is a node
                let mut counts: std::collections::BTreeMap<String, usize> = Default::default();
                for it in &self.lib.items {
                    if it.folder.is_empty() {
                        continue;
                    }
                    let mut acc = String::new();
                    for (i, part) in it.folder.split('/').enumerate() {
                        if i > 0 {
                            acc.push('/');
                        }
                        acc.push_str(part);
                        *counts.entry(acc.clone()).or_default() += 1;
                    }
                }
                if !counts.is_empty() {
                    side_label(ui, "Folders");
                }
                let mut nodes: Vec<(String, usize)> = counts.into_iter().collect();
                nodes.sort_by(|a, b| a.0.to_lowercase().cmp(&b.0.to_lowercase()));
                for (label, n) in nodes {
                    let depth = label.matches('/').count();
                    let name = label.rsplit('/').next().unwrap_or(&label).to_string();
                    let on = self.filter == Filter::Folder(label.clone());
                    let r = side_item(ui, Some("folder"), &name, n, on, depth).on_hover_text(format!("{label} · right-click to remove"));
                    if r.secondary_clicked() {
                        self.ctx_menu = Some(library_ops::Menu { at: r.interact_pointer_pos().unwrap_or(r.rect.left_bottom()), kind: library_ops::Ctx::Folder(label.clone()) });
                    }
                    if r.clicked() {
                        pick = Some(Filter::Folder(label));
                    }
                }
                if let Some(f) = pick {
                    self.filter = f;
                    self.refilter();
                }
            });
        });
        let pr = resp.response.rect;
        root.painter().vline(pr.right(), pr.y_range(), Stroke::new(1.0, p.stroke_soft));
        // the resize handle on the sidebar's edge
        let edge = Rect::from_center_size(pos2(pr.right(), pr.center().y), vec2(6.0, pr.height()));
        let h = root.interact(edge, egui::Id::new("side-resize"), Sense::drag());
        let c = if h.hovered() || h.dragged() { p.accent } else { p.stroke_soft };
        root.painter().rect_filled(Rect::from_center_size(edge.center(), vec2(3.0, 32.0)), 2.0, c);
        if h.hovered() || h.dragged() {
            root.ctx().set_cursor_icon(egui::CursorIcon::ResizeHorizontal);
        }
        if h.dragged() {
            let w = (width + h.drag_delta().x).clamp(SIDEBAR_MIN_W, SIDEBAR_MAX_W);
            self.set_setting("sidebarWidth", serde_json::Value::from(w as f64));
        }
    }

    fn grid(&mut self, ui: &mut egui::Ui) {
        let p = pal(ui);
        if let Some(e) = &self.load_error {
            ui.centered_and_justified(|ui| ui.label(format!("Couldn't read the library: {e}")));
            return;
        }
        if self.lib.items.is_empty() {
            let mut go = false;
            ui.vertical_centered(|ui| {
                ui.add_space((ui.available_height() / 2.0 - 80.0).max(0.0));
                let (r, _) = ui.allocate_exact_size(vec2(44.0, 44.0), Sense::hover());
                paint_icon(ui, "upload", r, p.faint);
                ui.add_space(14.0);
                ui.label(egui::RichText::new("Your library is empty").size(17.0).family(theme::family(theme::W_SEMIBOLD)).color(p.text));
                ui.add_space(6.0);
                ui.label(egui::RichText::new("Import photos or a folder, or drop them here").size(13.0).color(p.muted));
                ui.add_space(16.0);
                go = widgets::primary_button(ui, Some("upload"), "Import…").clicked();
            });
            if go {
                let ctx = ui.ctx().clone();
                if let Some(f) = rfd::FileDialog::new().set_title("Import a folder").pick_folder() {
                    library_ops::import(self, vec![f], &ctx);
                }
            }
            return;
        }
        let gap = 6.0;
        let avail = ui.available_width();
        let cols = ((avail + gap) / (self.thumb + gap)).floor().max(1.0) as usize;
        let tile = (avail - gap * (cols as f32 - 1.0)) / cols as f32;
        let rows = self.visible.len().div_ceil(cols);
        let mut open = None;
        let (shift, cmd) = ui.input(|i| (i.modifiers.shift, i.modifiers.command));
        egui::ScrollArea::vertical().auto_shrink([false, false]).show_rows(ui, tile + gap, rows, |ui, range| {
            for r in range {
                let (row_rect, _) = ui.allocate_exact_size(vec2(avail, tile + gap), Sense::hover());
                for c in 0..cols {
                    let slot = r * cols + c;
                    let Some(&idx) = self.visible.get(slot) else { break };
                    let rect = Rect::from_min_size(row_rect.min + vec2(c as f32 * (tile + gap), 0.0), vec2(tile, tile));
                    let resp = ui.interact(rect, ui.scope_id().with(("cell", idx)), Sense::click());
                    if resp.secondary_clicked() {
                        let mut ids: Vec<usize> = if self.selected.contains(&idx) { self.selected.iter().copied().collect() } else { vec![idx] };
                        ids.sort();
                        self.ctx_menu = Some(library_ops::Menu { at: resp.interact_pointer_pos().unwrap_or(rect.center()), kind: library_ops::Ctx::Export(ids) });
                    }
                    if resp.clicked() {
                        if self.select_mode || cmd {
                            if !self.selected.remove(&idx) {
                                self.selected.insert(idx);
                            }
                        } else if shift {
                            if let Some(a) = self.cursor.and_then(|c| self.visible.iter().position(|&v| v == c)) {
                                for s in a.min(slot)..=a.max(slot) {
                                    self.selected.insert(self.visible[s]);
                                }
                            }
                        } else {
                            open = Some(idx);
                        }
                        self.cursor = Some(idx);
                    }
                    self.cell(ui, rect, idx, resp.hovered(), p);
                }
            }
        });
        if let Some(i) = open {
            self.open_editor(i);
        }
    }

    fn cell(&mut self, ui: &egui::Ui, rect: Rect, idx: usize, hovered: bool, p: theme::Pal) {
        let (key, rating, edited) = {
            let it = &self.lib.items[idx];
            (Self::item_key("t", it), it.rating, it.is_edited())
        };
        let painter = ui.painter_at(rect);
        painter.rect_filled(rect, 6.0, p.raised);
        if let Some(t) = self.item_texture("t", idx, Kind::Thumb, GRID_TEX_LONG) {
            cover(&painter, rect, &t, 6.0);
        } else if self.failed.contains_key(&key) {
            painter.text(rect.center(), Align2::CENTER_CENTER, "can't open", FontId::proportional(11.0), p.faint);
        }
        let sel = self.selected.contains(&idx);
        if sel {
            painter.rect_stroke(rect, 6.0, Stroke::new(2.0, p.accent), StrokeKind::Inside);
        }
        if (hovered && self.select_mode) || self.select_mode || sel {
            let c = rect.left_top() + vec2(18.5, 18.5);
            painter.circle(c, 10.5, if sel { p.accent } else { Color32::from_black_alpha(90) }, Stroke::new(1.5, if sel { p.accent } else { Color32::from_white_alpha(217) }));
            if sel {
                paint_icon(ui, "check", Rect::from_center_size(c, vec2(12.0, 12.0)), p.accent_ink);
            }
        }
        if edited {
            widgets::badge(ui, rect.right_bottom() + vec2(-7.0, -7.0), Align2::RIGHT_BOTTOM, "EDITED", p.accent);
        }
        if rating > 0 {
            widgets::badge(ui, rect.left_bottom() + vec2(7.0, -7.0), Align2::LEFT_BOTTOM, &"★".repeat(rating as usize), p.accent);
        }
    }

    fn debug_shot(&mut self, ctx: &egui::Context) {
        let open = match &mut self.shot {
            Some(shot) => shot.open.take(),
            None => return,
        };
        if let Some(n) = open.filter(|&n| n < self.visible.len()) {
            let idx = self.visible[n];
            self.open_editor(idx);
            if let Ok(j) = std::env::var("SPLICER_SHOT_ADJUST") {
                let it = &mut self.lib.items[idx];
                let mut a = develop::adjust_of(it);
                let patch: serde_json::Value = serde_json::from_str(&j).unwrap_or_default();
                let mut v = serde_json::to_value(&a).unwrap();
                if let (Some(m), Some(p)) = (v.as_object_mut(), patch.as_object()) {
                    for (k, x) in p {
                        m.insert(k.clone(), x.clone());
                    }
                }
                a = serde_json::from_value(v).unwrap_or(a);
                self.editor.as_mut().unwrap().dev.snapshot(&self.lib.items[idx]);
                develop::set_adjust(&mut self.lib.items[idx], &a);
                self.mark_dirty();
            }
            if let Some(z) = std::env::var("SPLICER_SHOT_ZOOM").ok().and_then(|v| v.parse::<f32>().ok()) {
                self.editor.as_mut().unwrap().dev.zoom = z;
            }
            if std::env::var("SPLICER_SHOT_MODE").as_deref() == Ok("export") {
                self.export_dialog = Some(export_ui::Dialog::new(export_ui::items_for(self, &[idx])));
            }
            if let Ok(m) = std::env::var("SPLICER_SHOT_MODE") {
                if let Some(ed) = self.editor.as_mut() {
                    ed.debug_mode(&m, &self.lib.items[idx]);
                }
            }
        }
        if self.ctx_menu.is_none() && self.editor.is_none() {
            let at = pos2(420.0, 160.0);
            match std::env::var("SPLICER_SHOT_MODE").as_deref() {
                Ok("menu-export") if !self.visible.is_empty() => self.ctx_menu = Some(library_ops::Menu { at, kind: library_ops::Ctx::Export(vec![self.visible[0]]) }),
                Ok("menu-folder") => self.ctx_menu = Some(library_ops::Menu { at: pos2(120.0, 260.0), kind: library_ops::Ctx::Folder(self.lib.items.first().map(|i| i.folder.clone()).unwrap_or_default()) }),
                Ok("menu-import") => self.ctx_menu = Some(library_ops::Menu { at: pos2(150.0, 58.0), kind: library_ops::Ctx::Import }),
                _ => {}
            }
        }
        let shot = self.shot.as_mut().unwrap();
        let at = std::env::var("SPLICER_SHOT_AT").ok().and_then(|v| v.parse().ok()).unwrap_or(6.0);
        if shot.started.elapsed().as_secs_f32() > at && !shot.requested {
            shot.requested = true;
            let path = shot.path.clone();
            ctx.send_viewport_cmd(egui::ViewportCommand::Screenshot(egui::ScreenshotCallback::new(move |img| {
                let [w, h] = img.size;
                let bytes: Vec<u8> = img.pixels.iter().flat_map(|c| c.to_array()).collect();
                if let Some(buf) = image::RgbaImage::from_raw(w as u32, h as u32, bytes) {
                    let _ = buf.save(&path);
                }
                std::process::exit(0);
            })));
        }
        ctx.request_repaint();
    }
}

/// a texture filling `rect` like CSS object-fit: cover
pub fn cover(painter: &egui::Painter, rect: Rect, t: &TextureHandle, radius: f32) {
    let s = t.size_vec2();
    let (ra, rr) = (s.x / s.y, rect.width() / rect.height());
    let uv = if ra > rr {
        let u = (1.0 - rr / ra) / 2.0;
        Rect::from_min_max(pos2(u, 0.0), pos2(1.0 - u, 1.0))
    } else {
        let v = (1.0 - ra / rr) / 2.0;
        Rect::from_min_max(pos2(0.0, v), pos2(1.0, 1.0 - v))
    };
    painter.add(egui::epaint::RectShape::filled(rect, radius, Color32::WHITE).with_texture(t.id(), uv));
}

/// the brand: bold, letter-spaced "SPLICER LAB"
fn brand(ui: &mut egui::Ui, p: theme::Pal) {
    // .brand .name: 13px, 700, letter-spacing .14em
    let g = widgets::spaced(ui, "SPLICER LAB", theme::font(13.0, theme::W_BOLD), p.text, 13.0 * 0.14);
    let (r, _) = ui.allocate_exact_size(vec2(g.size().x + 8.0, 20.0), Sense::hover());
    ui.painter().galley(pos2(r.left(), r.center().y - g.size().y / 2.0), g, p.text);
}

/// `.side-label`: 10px, letter-spacing .12em, uppercase, padding 14px 10px 6px
fn side_label(ui: &mut egui::Ui, text: &str) {
    let p = pal(ui);
    let g = widgets::spaced(ui, &text.to_uppercase(), FontId::proportional(10.0), p.faint, 1.2);
    let (r, _) = ui.allocate_exact_size(vec2(ui.available_width(), 14.0 + 12.0 + 6.0), Sense::hover());
    ui.painter().galley(pos2(r.left() + 10.0, r.top() + 14.0 + (12.0 - g.size().y) / 2.0), g, p.faint);
}

fn side_item(ui: &mut egui::Ui, icon: Option<&str>, label: &str, count: usize, on: bool, depth: usize) -> egui::Response {
    let p = pal(ui);
    // padding 7px 10px around a 13px line (~15.5px): 29px rows, no gap
    let (rect, resp) = ui.allocate_exact_size(vec2(ui.available_width(), 29.0), Sense::click());
    let hov = resp.hovered();
    if on || hov {
        ui.painter().rect_filled(rect, 7.0, p.raised);
    }
    let col = if on || hov { p.text } else { p.muted };
    let mut x = rect.left() + 10.0 + depth as f32 * 16.0;
    if let Some(i) = icon {
        let (sz, tint) = if depth > 0 { (12.0, col.gamma_multiply(0.6)) } else { (15.0, col.gamma_multiply(0.8)) };
        paint_icon(ui, i, Rect::from_center_size(pos2(x + sz / 2.0, rect.center().y), vec2(sz, sz)), tint);
        x += sz + 9.0;
    }
    let count_g = ui.painter().layout_no_wrap(count.to_string(), FontId::monospace(11.0), p.faint);
    let maxw = rect.right() - 10.0 - count_g.size().x - 8.0 - x;
    let font = FontId::proportional(13.0);
    let mut name = label.to_string();
    if ui.painter().layout_no_wrap(name.clone(), font.clone(), col).size().x > maxw {
        let mut chars: Vec<char> = label.chars().collect();
        while chars.len() > 1 {
            chars.pop();
            let s: String = chars.iter().collect::<String>() + "…";
            if ui.painter().layout_no_wrap(s.clone(), font.clone(), col).size().x <= maxw {
                name = s;
                break;
            }
        }
    }
    let g = ui.painter().layout_no_wrap(name, font, col);
    ui.painter().galley(pos2(x, rect.center().y - g.size().y / 2.0), g, col);
    ui.painter().galley(pos2(rect.right() - 10.0 - count_g.size().x, rect.center().y - count_g.size().y / 2.0), count_g, p.faint);
    resp
}

impl eframe::App for App {
    fn on_exit(&mut self) {
        if self.dirty.is_some() {
            self.save();
        }
    }

    fn ui(&mut self, root: &mut egui::Ui, _frame: &mut eframe::Frame) {
        let ctx = root.ctx().clone();
        self.take_loaded(&ctx);
        library_ops::poll(self);
        // watched folders resync at launch and whenever the window regains focus
        let focused = ctx.input(|i| i.viewport().focused.unwrap_or(true));
        if focused && !self.focused && self.load_error.is_none() {
            library_ops::sync_roots(self, &ctx);
        }
        self.focused = focused;
        let dropped: Vec<PathBuf> = ctx.input(|i| i.raw.dropped_files.iter().map(|f| f.path().to_path_buf()).collect());
        if !dropped.is_empty() && self.editor.is_none() {
            library_ops::import(self, dropped, &ctx);
        }
        self.debug_shot(&ctx);
        if let Some(t) = self.dirty {
            if t.elapsed().as_secs_f32() > 0.8 {
                self.save();
            } else {
                ctx.request_repaint_after(std::time::Duration::from_millis(300));
            }
        }
        if self.preview_due && self.dirty.is_none() && self.editor.as_ref().is_some_and(|e| e.dev.settled()) {
            self.write_preview();
        }
        if self.editor.is_some() {
            editor::show(self, root);
            export_ui::show(self, &ctx);
            export_ui::progress(self, &ctx);
            library_ops::menu(self, &ctx);
            return;
        }
        let p = pal(root);
        self.topbar(root);
        self.sidebar(root);
        egui::CentralPanel::default().frame(egui::Frame::new().fill(p.bg).inner_margin(egui::Margin::same(18))).show(root, |ui| self.grid(ui));
        export_ui::show(self, &ctx);
        export_ui::progress(self, &ctx);
        library_ops::menu(self, &ctx);
        library_ops::drop_hint(&ctx);
        library_ops::toast(self, &ctx);
        if ctx.input(|i| i.key_pressed(Key::Enter)) && self.export_dialog.is_none() {
            if let Some(c) = self.cursor {
                self.open_editor(c);
            }
        }
        if ctx.input(|i| i.key_pressed(Key::Escape)) {
            self.selected.clear();
            self.select_mode = false;
        }
    }
}
