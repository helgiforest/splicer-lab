//! Splicer Lab — native Rust edition (egui).
//! The library (folders, grid, ratings) and the editor: develop sliders on
//! top of the photo's crop/retouch, rating, undo. Reads and writes the
//! Electron app's library.json.

mod develop;
mod loader;
mod theme;

use eframe::egui::{self, pos2, vec2, Align2, Color32, FontId, Key, Rect, Sense, TextureHandle, TextureOptions, Vec2};
use loader::{Job, Loader};
use splicer_core::cache::Kind;
use splicer_core::library::{Item, Library};
use splicer_core::render::Edits;
use std::collections::HashMap;
use std::path::PathBuf;

const GRID_TEX_LONG: u32 = 320; // thumbnails are uploaded at this size: enough for the grid, 1/2.5 the GPU memory of 512
const MAX_TEXTURES: usize = 600;

fn main() -> eframe::Result {
    let opts = eframe::NativeOptions {
        viewport: egui::ViewportBuilder::default()
            .with_title("Splicer Lab")
            .with_inner_size([1400.0, 900.0])
            .with_min_inner_size([800.0, 520.0]),
        ..Default::default()
    };
    eframe::run_native("Splicer Lab", opts, Box::new(|cc| Ok(Box::new(App::new(cc)))))
}

#[derive(PartialEq, Clone)]
enum Filter {
    All,
    Edited,
    Folder(String),
}

struct Viewer {
    index: usize, // into App::visible
    dev: develop::Develop,
}

struct App {
    lib: Library,
    load_error: Option<String>,
    filter: Filter,
    visible: Vec<usize>, // indices into lib.items for the current filter
    selected: Option<usize>,
    loader: Loader,
    textures: HashMap<String, TextureHandle>,
    tex_order: Vec<String>, // LRU: most recently used last
    failed: HashMap<String, String>,
    viewer: Option<Viewer>,
    tile: f32,
    shot: Option<Shot>,
    /// unsaved library changes since this instant (saved after a pause)
    dirty: Option<std::time::Instant>,
    save_error: Option<String>,
}

/// SPLICER_SHOT=out.png [SPLICER_SHOT_OPEN=n]: after a few seconds save a
/// screenshot of the window (and, with _OPEN, open the n-th photo first) —
/// for checking the UI without anyone at the screen
struct Shot {
    path: String,
    open: Option<usize>,
    started: std::time::Instant,
    requested: bool,
}

impl App {
    fn new(cc: &eframe::CreationContext) -> App {
        theme::apply(&cc.egui_ctx);
        let path = splicer_core::data_dir().join("library.json");
        let (lib, load_error) = match Library::load(&path) {
            Ok(l) => (l, None),
            Err(e) => (Library::default(), Some(e)),
        };
        // AI fill: the Electron app's own setting; the networks load in the
        // background (LaMa takes ~15 s), so the first Remove stroke on screen
        // doesn't pay for it
        use splicer_core::remove::{set_ai_mode, AiMode};
        let mode = AiMode::from_setting(lib.settings.get("aiMode").and_then(|v| v.as_str()));
        set_ai_mode(mode);
        if mode != AiMode::Off {
            std::thread::spawn(move || {
                splicer_core::neural::warm(splicer_core::neural::Engine::Migan);
                if mode == AiMode::Max {
                    splicer_core::neural::warm(splicer_core::neural::Engine::Lama);
                }
            });
        }
        let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).clamp(2, 6);
        let mut app = App {
            lib,
            load_error,
            filter: Filter::All,
            visible: vec![],
            selected: None,
            loader: Loader::new(threads, cc.egui_ctx.clone()),
            textures: HashMap::new(),
            tex_order: vec![],
            failed: HashMap::new(),
            viewer: None,
            tile: 190.0,
            dirty: None,
            save_error: None,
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

    fn refilter(&mut self) {
        let f = self.filter.clone();
        self.visible = (0..self.lib.items.len())
            .filter(|&i| {
                let it = &self.lib.items[i];
                match &f {
                    Filter::All => true,
                    Filter::Edited => it.is_edited(),
                    Filter::Folder(name) => &it.folder == name,
                }
            })
            .collect();
        // newest first, like the Electron grid
        let items = &self.lib.items;
        self.visible.sort_by(|&a, &b| items[a].folder.cmp(&items[b].folder).then(items[a].name.cmp(&items[b].name)));
    }

    /// a texture by key, asking the loader for it if it isn't there yet
    /// texture key for an item: changes with its edits, so an edit re-renders
    fn item_key(prefix: &str, it: &Item) -> String {
        let e = it.edits.as_ref().map(|v| format!("{:x}", md5::compute(v.to_string()))).unwrap_or_default();
        format!("{prefix}:{}:{e}", it.id)
    }

    fn item_texture(&mut self, prefix: &str, idx: usize, kind: Kind, max_long: u32) -> Option<TextureHandle> {
        let it = &self.lib.items[idx];
        let key = Self::item_key(prefix, it);
        let edits = Edits::from_json(it.edits.as_ref()).map(|e| (e, it.w, it.h));
        let path = it.path.clone();
        self.texture_edited(&key, kind, &path, max_long, edits)
    }

    fn texture_edited(&mut self, key: &str, kind: Kind, src: &str, max_long: u32, edits: Option<(Edits, f64, f64)>) -> Option<TextureHandle> {
        if let Some(t) = self.textures.get(key) {
            let t = t.clone();
            if let Some(pos) = self.tex_order.iter().position(|k| k == key) {
                let k = self.tex_order.remove(pos);
                self.tex_order.push(k);
            }
            return Some(t);
        }
        if !self.failed.contains_key(key) {
            self.loader.request(Job { key: key.to_string(), kind, src: PathBuf::from(src), max_long, edits });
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

    // ---------------------------------------------------------------- library

    fn sidebar(&mut self, ui: &mut egui::Ui) {
        ui.add_space(14.0);
        ui.label(egui::RichText::new("SPLICER LAB").strong().size(13.0).color(theme::TEXT));
        ui.add_space(14.0);
        let edited = self.lib.items.iter().filter(|i| i.is_edited()).count();
        let mut pick = None;
        if side_item(ui, "All photos", self.lib.items.len(), self.filter == Filter::All).clicked() {
            pick = Some(Filter::All);
        }
        if side_item(ui, "Edited", edited, self.filter == Filter::Edited).clicked() {
            pick = Some(Filter::Edited);
        }
        ui.add_space(12.0);
        ui.label(egui::RichText::new("FOLDERS").size(11.0).color(theme::FAINT));
        ui.add_space(4.0);
        egui::ScrollArea::vertical().auto_shrink([false, false]).show(ui, |ui| {
            for (name, n) in self.lib.folders() {
                let label = name.rsplit('/').next().unwrap_or(&name).to_string();
                let on = self.filter == Filter::Folder(name.clone());
                if side_item(ui, &label, n, on).on_hover_text(&name).clicked() {
                    pick = Some(Filter::Folder(name));
                }
            }
        });
        if let Some(f) = pick {
            self.filter = f;
            self.selected = None;
            self.refilter();
        }
    }

    fn grid(&mut self, ui: &mut egui::Ui) {
        if let Some(e) = &self.load_error {
            ui.centered_and_justified(|ui| ui.label(format!("Couldn't read the library: {e}")));
            return;
        }
        let gap = 10.0;
        let avail = ui.available_width() - 4.0;
        let cols = ((avail + gap) / (self.tile + gap)).floor().max(1.0) as usize;
        let tile = (avail - gap * (cols as f32 - 1.0)) / cols as f32;
        let row_h = tile + gap;
        let rows = self.visible.len().div_ceil(cols);
        let mut open = None;
        egui::ScrollArea::vertical().auto_shrink([false, false]).show_rows(ui, row_h, rows, |ui, range| {
            for r in range {
                let (row_rect, _) = ui.allocate_exact_size(vec2(avail, row_h), Sense::hover());
                for c in 0..cols {
                    let slot = r * cols + c;
                    let Some(&idx) = self.visible.get(slot) else { break };
                    let rect = Rect::from_min_size(row_rect.min + vec2(c as f32 * (tile + gap), 0.0), vec2(tile, tile));
                    let resp = ui.interact(rect, ui.scope_id().with(("cell", idx)), Sense::click());
                    if resp.clicked() {
                        self.selected = Some(idx);
                    }
                    if resp.double_clicked() {
                        open = Some(slot);
                    }
                    self.cell(ui, rect, idx, resp.hovered());
                }
            }
        });
        if let Some(slot) = open {
            self.open_viewer(slot);
        }
    }

    fn cell(&mut self, ui: &egui::Ui, rect: Rect, idx: usize, hovered: bool) {
        let it: &Item = &self.lib.items[idx];
        let (key, rating, edited, name) = (Self::item_key("t", it), it.rating, it.is_edited(), it.name.clone());
        let painter = ui.painter_at(rect);
        painter.rect_filled(rect, 6.0, if hovered { theme::HOVER } else { theme::SURFACE });
        let tex = self.item_texture("t", idx, Kind::Thumb, GRID_TEX_LONG);
        let inner = rect.shrink(8.0);
        match tex {
            Some(t) => {
                let s = t.size_vec2();
                let k = (inner.width() / s.x).min(inner.height() / s.y);
                let r = Rect::from_center_size(inner.center(), s * k);
                painter.image(t.id(), r, Rect::from_min_max(pos2(0.0, 0.0), pos2(1.0, 1.0)), Color32::WHITE);
            }
            None if self.failed.contains_key(&key) => {
                painter.text(inner.center(), Align2::CENTER_CENTER, "can't open", FontId::proportional(11.0), theme::FAINT);
            }
            None => {}
        }
        if self.selected == Some(idx) {
            painter.rect_stroke(rect, 6.0, egui::Stroke::new(2.0, theme::ACCENT), egui::StrokeKind::Inside);
        }
        if rating > 0 {
            let stars: String = "★".repeat(rating as usize);
            painter.text(rect.left_bottom() + vec2(10.0, -10.0), Align2::LEFT_BOTTOM, stars, FontId::proportional(11.0), theme::ACCENT);
        }
        if edited {
            painter.circle_filled(rect.right_top() + vec2(-12.0, 12.0), 3.5, theme::ACCENT);
        }
        if hovered {
            painter.text(rect.center_bottom() + vec2(0.0, -10.0), Align2::CENTER_BOTTOM, name, FontId::proportional(11.0), theme::MUTED);
        }
    }

    // ----------------------------------------------------------------- viewer

    fn open_viewer(&mut self, slot: usize) {
        self.selected = self.visible.get(slot).copied();
        let Some(&idx) = self.visible.get(slot) else { return };
        self.viewer = Some(Viewer { index: slot, dev: develop::Develop::new(&self.lib.items[idx]) });
    }

    fn mark_dirty(&mut self) {
        self.dirty = Some(std::time::Instant::now());
    }

    /// writes library.json, plus — for the photo just edited — the small
    /// preview the Electron app shows in its grid, so it's current there too
    fn save(&mut self) {
        self.dirty = None;
        let path = splicer_core::data_dir().join("library.json");
        self.save_error = self.lib.save(&path).err();
        if let Some(v) = &self.viewer {
            if let (Some(img), Some(&idx)) = (&v.dev.colored, self.visible.get(v.index)) {
                if let Some(out) = splicer_core::cache::cache_path(Kind::Preview, std::path::Path::new(&self.lib.items[idx].path)) {
                    let small = image::imageops::thumbnail(img, 560.min(img.width()), (560 * img.height() / img.width().max(1)).max(1).min(img.height()));
                    let _ = std::fs::create_dir_all(out.parent().unwrap());
                    let _ = small.save_with_format(&out, image::ImageFormat::Jpeg);
                }
            }
        }
    }

    fn viewer_ui(&mut self, root: &mut egui::Ui) {
        let ctx = root.ctx().clone();
        let Some(v) = &self.viewer else { return };
        let slot = v.index;
        let Some(&idx) = self.visible.get(slot) else {
            self.viewer = None;
            return;
        };
        let it = &self.lib.items[idx];
        let (id, path, name, folder, rating) = (it.id.clone(), it.path.clone(), it.name.clone(), it.folder.clone(), it.rating);

        // keys: Esc back, ←/→ previous/next, 0 fit
        let (back, prev, next, fit) = ctx.input(|i| (i.key_pressed(Key::Escape), i.key_pressed(Key::ArrowLeft), i.key_pressed(Key::ArrowRight), i.key_pressed(Key::Num0)));

        egui::Panel::top("viewer-top").exact_size(44.0).frame(egui::Frame::new().fill(theme::BG).inner_margin(egui::Margin::symmetric(12, 6))).show(root, |ui| {
            ui.horizontal_centered(|ui| {
                if ui.button("← Library").clicked() {
                    self.viewer = None;
                }
                ui.add_space(10.0);
                ui.label(egui::RichText::new(&name).strong());
                ui.label(egui::RichText::new(&folder).color(theme::FAINT));
                ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                    ui.label(egui::RichText::new(format!("{} / {}", slot + 1, self.visible.len())).color(theme::MUTED));
                    if rating > 0 {
                        ui.label(egui::RichText::new("★".repeat(rating as usize)).color(theme::ACCENT));
                    }
                });
            });
        });
        if self.viewer.is_none() || back {
            self.viewer = None;
            return;
        }

        let _ = (&id, &path);
        // keys: 0-5 rating, ⌘Z / ⇧⌘Z undo/redo
        let typing = ctx.memory(|m| m.focused().is_some());
        let (undo, redo, rate) = ctx.input(|i| {
            let cmd = i.modifiers.command;
            let z = i.key_pressed(Key::Z);
            let rate = if cmd || typing { None } else {
                [Key::Num0, Key::Num1, Key::Num2, Key::Num3, Key::Num4, Key::Num5].iter().position(|k| i.key_pressed(*k))
            };
            (cmd && z && !i.modifiers.shift, cmd && z && i.modifiers.shift, rate)
        });
        let mut changed = false;
        {
            let v = self.viewer.as_mut().unwrap();
            let it = &mut self.lib.items[idx];
            if undo { changed |= v.dev.undo(it); }
            if redo { changed |= v.dev.redo(it); }
            if let Some(r) = rate {
                // (0 is "fit" when nothing else uses it — rating 0 clears)
                if it.rating != r as u8 { it.rating = r as u8; changed = true; }
            }
        }

        egui::Panel::right("develop").exact_size(280.0).frame(egui::Frame::new().fill(theme::BG).inner_margin(egui::Margin::symmetric(16, 8))).show(root, |ui| {
            egui::ScrollArea::vertical().auto_shrink([false, false]).show(ui, |ui| {
                let v = self.viewer.as_mut().unwrap();
                let it = &mut self.lib.items[idx];
                ui.add_space(6.0);
                ui.horizontal(|ui| {
                    for n in 1..=5u8 {
                        let on = it.rating >= n;
                        if ui.add(egui::Label::new(egui::RichText::new("★").size(17.0).color(if on { theme::ACCENT } else { theme::FAINT })).sense(Sense::click())).clicked() {
                            it.rating = if it.rating == n { 0 } else { n };
                            changed = true;
                        }
                    }
                });
                changed |= develop::panel(ui, it, &mut v.dev);
            });
        });

        let tex = {
            let v = self.viewer.as_mut().unwrap();
            v.dev.texture(&ctx, &self.lib.items[idx])
        };
        // until the base is ready: whatever the grid already has
        let placeholder = if tex.is_none() {
            let k = Self::item_key("t", &self.lib.items[idx]);
            self.textures.get(&k).cloned()
        } else { None };
        let (failed, busy) = { let v = self.viewer.as_ref().unwrap(); (v.dev.error.clone(), v.dev.busy()) };

        egui::CentralPanel::default().frame(egui::Frame::new().fill(theme::CANVAS)).show(root, |ui| {
            let area = ui.max_rect();
            let resp = ui.allocate_rect(area, Sense::click_and_drag());
            let v = &mut self.viewer.as_mut().unwrap().dev;
            if fit && !typing {
                v.zoom = 1.0;
                v.pan = Vec2::ZERO;
            }
            let Some(tex) = tex.or(placeholder) else {
                let msg = failed.map(|e| format!("Can't open this photo\n{e}")).unwrap_or_else(|| "Loading…".into());
                ui.painter().text(area.center(), Align2::CENTER_CENTER, msg, FontId::proportional(13.0), theme::MUTED);
                return;
            };
            let s = tex.size_vec2();
            let fit_k = ((area.width() - 48.0) / s.x).min((area.height() - 48.0) / s.y);
            let (scroll, pinch, hover) = ui.input(|i| (i.smooth_scroll_delta.y, i.zoom_delta(), i.pointer.hover_pos()));
            let factor = pinch * (scroll / 400.0).exp();
            if resp.hovered() && (factor - 1.0).abs() > 1e-4 {
                let old = v.zoom;
                v.zoom = (v.zoom * factor).clamp(0.25, 64.0 / fit_k.max(1e-3));
                if let Some(p) = hover {
                    let c = area.center() + v.pan;
                    v.pan += (p - c) * (1.0 - v.zoom / old);
                }
            }
            if resp.dragged() {
                v.pan += resp.drag_delta();
            }
            if resp.double_clicked() {
                v.zoom = if v.zoom > 1.01 { 1.0 } else { 1.0 / fit_k };
                v.pan = Vec2::ZERO;
            }
            let k = fit_k * v.zoom;
            let r = Rect::from_center_size(area.center() + v.pan, s * k);
            ui.painter_at(area).image(tex.id(), r, Rect::from_min_max(pos2(0.0, 0.0), pos2(1.0, 1.0)), Color32::WHITE);
            let note = if busy { "rendering…  ".to_string() } else { String::new() };
            ui.painter().text(area.right_bottom() + vec2(-14.0, -12.0), Align2::RIGHT_BOTTOM, format!("{note}{:.0}%", k * 100.0), FontId::monospace(11.0), theme::FAINT);
        });
        if changed {
            self.mark_dirty();
        }

        if prev && slot > 0 {
            self.open_viewer(slot - 1);
        }
        if next && slot + 1 < self.visible.len() {
            self.open_viewer(slot + 1);
        }
    }
}

impl App {
    fn debug_shot(&mut self, ctx: &egui::Context) {
        let open = match &mut self.shot {
            Some(shot) => shot.open.take(),
            None => return,
        };
        if let Some(n) = open.filter(|&n| n < self.visible.len()) {
            self.open_viewer(n);
            // SPLICER_SHOT_ADJUST='{"exposure":30,…}': set sliders the way the
            // panel does (undo snapshot, save) — to test the write path
            if let Ok(j) = std::env::var("SPLICER_SHOT_ADJUST") {
                let idx = self.visible[n];
                let it = &mut self.lib.items[idx];
                let mut a = develop::adjust_of(it);
                let patch: serde_json::Value = serde_json::from_str(&j).unwrap_or_default();
                let mut v = serde_json::to_value(&a).unwrap();
                if let (Some(m), Some(p)) = (v.as_object_mut(), patch.as_object()) {
                    for (k, x) in p { m.insert(k.clone(), x.clone()); }
                }
                a = serde_json::from_value(v).unwrap_or(a);
                self.viewer.as_mut().unwrap().dev.snapshot(&self.lib.items[idx]);
                develop::set_adjust(&mut self.lib.items[idx], &a);
                self.mark_dirty();
            }
        }
        let shot = self.shot.as_mut().unwrap();
        let t = shot.started.elapsed().as_secs_f32();
        if t > std::env::var("SPLICER_SHOT_AT").ok().and_then(|v| v.parse().ok()).unwrap_or(6.0) && !shot.requested {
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

fn side_item(ui: &mut egui::Ui, label: &str, count: usize, on: bool) -> egui::Response {
    let (rect, resp) = ui.allocate_exact_size(vec2(ui.available_width(), 28.0), Sense::click());
    let p = ui.painter();
    if on {
        p.rect_filled(rect, 6.0, theme::RAISED);
    } else if resp.hovered() {
        p.rect_filled(rect, 6.0, theme::HOVER);
    }
    // leave room for the count: cut a long name with an ellipsis
    let max = ((rect.width() - 56.0) / 7.2).max(4.0) as usize;
    let label: String = if label.chars().count() > max { label.chars().take(max - 1).chain(std::iter::once('…')).collect() } else { label.to_string() };
    p.text(rect.left_center() + vec2(10.0, 0.0), Align2::LEFT_CENTER, label, FontId::proportional(13.0), if on { theme::TEXT } else { theme::MUTED });
    p.text(rect.right_center() + vec2(-10.0, 0.0), Align2::RIGHT_CENTER, count.to_string(), FontId::monospace(11.0), theme::FAINT);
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
        self.debug_shot(&ctx);
        if let Some(t) = self.dirty {
            if t.elapsed().as_secs_f32() > 0.8 {
                self.save();
            } else {
                ctx.request_repaint_after(std::time::Duration::from_millis(300));
            }
        }
        if self.viewer.is_some() {
            self.viewer_ui(root);
            return;
        }
        egui::Panel::left("side").exact_size(230.0).frame(egui::Frame::new().fill(theme::BG).inner_margin(egui::Margin::symmetric(12, 0))).show(root, |ui| self.sidebar(ui));
        egui::Panel::top("top").exact_size(44.0).frame(egui::Frame::new().fill(theme::BG).inner_margin(egui::Margin::symmetric(16, 6))).show(root, |ui| {
            ui.horizontal_centered(|ui| {
                let title = match &self.filter {
                    Filter::All => "All photos".to_string(),
                    Filter::Edited => "Edited".to_string(),
                    Filter::Folder(f) => f.clone(),
                };
                ui.label(egui::RichText::new(title).strong().size(15.0));
                ui.label(egui::RichText::new(format!("{} photos", self.visible.len())).color(theme::FAINT));
                ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                    ui.add(egui::Slider::new(&mut self.tile, 120.0..=360.0).show_value(false));
                    ui.label(egui::RichText::new("Size").color(theme::MUTED));
                });
            });
        });
        egui::CentralPanel::default().frame(egui::Frame::new().fill(theme::BG).inner_margin(egui::Margin::symmetric(16, 8))).show(root, |ui| self.grid(ui));
        if ctx.input(|i| i.key_pressed(Key::Enter)) {
            if let Some(slot) = self.selected.and_then(|s| self.visible.iter().position(|&v| v == s)) {
                self.open_viewer(slot);
            }
        }
    }
}
