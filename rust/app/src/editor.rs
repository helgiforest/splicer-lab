//! The editor screen, laid out like the Electron one: top bar (back,
//! breadcrumb, compare, reset, theme, Export), the tool rail on the left,
//! the stage, the tool HUD under it, the Develop/Info panel on the right and
//! the filmstrip at the bottom.

use crate::develop::{self, Develop};
use crate::theme::Pal;
use crate::widgets::{self, ghost_icon, glass, paint_icon, pal};
use crate::{App, GRID_TEX_LONG};
use eframe::egui::{self, pos2, vec2, Align2, Color32, FontId, Key, Pos2, Rect, Sense, Stroke, StrokeKind, Vec2};
use splicer_core::cache::Kind;
use splicer_core::library::Item;

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Mode {
    Develop,
    Crop,
    Clone,
    Heal,
    Remove,
    RedEye,
    Wb,
}

#[derive(Clone, Copy, PartialEq)]
pub enum Tab {
    Develop,
    Info,
}

pub struct Editor {
    pub idx: usize,
    pub dev: Develop,
    pub mode: Mode,
    pub tab: Tab,
    pub collapsed: [bool; 3],
    comparing: bool,
    /// the filmstrip has scrolled this photo to its middle
    pub strip_centered: bool,
    /// the crop tool's aspect and flip, kept while the photo is open
    pub crop_aspect: (&'static str, bool),
    /// the tool whose HUD is up, and since when (its `hudin` entrance)
    hud_mode: Option<(Mode, f64)>,
    hist: Option<(u64, egui::TextureHandle)>,
    exif: Option<splicer_core::exif::Exif>,
    pub crop: Option<crate::crop::CropState>,
    pub tools: crate::tools::ToolState,
    pub view_rect: Option<Rect>,
}

impl Editor {
    pub fn new(it: &Item, idx: usize) -> Editor {
        Editor {
            idx,
            dev: Develop::new(it),
            mode: Mode::Develop,
            tab: Tab::Develop,
            collapsed: sections_closed(),
            comparing: false,
            strip_centered: false,
            crop_aspect: ("free", false),
            hud_mode: None,
            hist: None,
            exif: splicer_core::exif::read(std::path::Path::new(&it.path)),
            crop: None,
            tools: crate::tools::ToolState::new(it.w, it.h),
            view_rect: None,
        }
    }

    /// the crop tool on the current edits, with the remembered aspect
    pub fn begin_crop(&mut self, it: &Item) {
        let mut c = crate::crop::CropState::begin(it);
        (c.aspect, c.flipped) = self.crop_aspect;
        self.crop = Some(c);
        self.mode = Mode::Crop;
    }

    pub fn debug_mode(&mut self, m: &str, it: &Item) {
        match m {
            "crop" => self.begin_crop(it),
            "info" => self.tab = Tab::Info,
            "remove" => self.mode = Mode::Remove,
            "clone" => self.mode = Mode::Clone,
            "redeye" => self.mode = Mode::RedEye,
            "wb" => self.mode = Mode::Wb,
            _ => {}
        }
    }
}

pub fn show(app: &mut App, root: &mut egui::Ui) {
    let ctx = root.ctx().clone();
    let p = pal(root);
    let idx = app.editor.as_ref().unwrap().idx;

    // ---- keys
    let typing = ctx.memory(|m| m.focused().is_some()) || app.export_dialog.is_some();
    let (esc, left, right, undo, redo, rate, enter) = ctx.input(|i| {
        let cmd = i.modifiers.command;
        let z = i.key_pressed(Key::Z);
        let rate = if cmd || typing { None } else { [Key::Num0, Key::Num1, Key::Num2, Key::Num3, Key::Num4, Key::Num5].iter().position(|k| i.key_pressed(*k)) };
        (i.key_pressed(Key::Escape), i.key_pressed(Key::ArrowLeft) && !cmd, i.key_pressed(Key::ArrowRight) && !cmd, cmd && z && !i.modifiers.shift, cmd && z && i.modifiers.shift, rate, i.key_pressed(Key::Enter))
    });
    let mut changed = false;
    {
        let ed = app.editor.as_mut().unwrap();
        let it = &mut app.lib.items[idx];
        if (undo || redo) && !typing {
            changed |= undo_redo(ed, it, redo);
        }
        if let Some(r) = rate {
            if it.rating != r as u8 {
                it.rating = r as u8;
                changed = true;
            }
            ed.tools.toast(&if r > 0 { format!("Rated {}", "★".repeat(r)) } else { "Rating cleared".into() });
        }
    }

    top_bar(app, root, p);
    if app.editor.is_none() {
        return;
    }
    filmstrip(app, root, p);
    right_panel(app, root, p, &mut changed);

    // ---- workspace: rail, stage, HUD
    let mode_now = app.editor.as_ref().unwrap().mode;
    if mode_now == Mode::Develop {
        app.editor.as_mut().unwrap().hud_mode = None; // the next tool's HUD slides in again
    }
    let space = ctx.input(|i| i.key_down(Key::Space));
    egui::CentralPanel::default().frame(egui::Frame::new().fill(p.canvas)).show(root, |ui| {
        let full = ui.max_rect();
        let rail_w = 64.0;
        // the tool HUDs dock under the stage; the white-balance one floats
        // over it (.hud-float) so the stage never resizes while picking
        let hud_h = if matches!(mode_now, Mode::Develop | Mode::Wb) { 0.0 } else { 76.0 };
        let stage = Rect::from_min_max(pos2(full.left() + rail_w, full.top()), pos2(full.right(), full.bottom() - hud_h));
        let hud = if mode_now == Mode::Wb {
            Rect::from_min_max(pos2(full.left() + rail_w, full.bottom() - 18.0 - 52.0 - 12.0), pos2(full.right(), full.bottom() - 6.0))
        } else {
            Rect::from_min_max(pos2(full.left() + rail_w, full.bottom() - hud_h), full.right_bottom())
        };
        if mode_now == Mode::Crop {
            changed |= crate::crop::stage(app, ui, stage);
            let (hud, mut hui) = hud_entrance(app, ui, hud, mode_now);
            changed |= crate::crop::hud(app, &mut hui, hud, p);
            // the crop tool's snapshots join the one history right away
            let ed = app.editor.as_mut().unwrap();
            if let Some(c) = ed.crop.as_mut() {
                let it = &app.lib.items[ed.idx];
                for g in c.snaps.drain(..) {
                    ed.dev.push(crate::develop::Snap { edits: it.edits.clone(), crop: Some(g) });
                }
            }
        } else {
            let tool = mode_now != Mode::Develop;
            stage_view(app, ui, stage, p, !tool || space);
            if let Some(r) = app.editor.as_ref().unwrap().view_rect {
                let vm = crate::tools::ViewMap::new(r, &app.lib.items[idx]);
                match mode_now {
                    Mode::Clone | Mode::Heal | Mode::Remove => changed |= crate::tools::stamp_overlay(app, ui, vm, stage, space),
                    Mode::RedEye => changed |= crate::tools::redeye_overlay(app, ui, vm, stage, space),
                    Mode::Wb => changed |= crate::tools::wb_overlay(app, ui, vm, stage),
                    _ => {}
                }
            }
            if tool && app.editor.as_ref().unwrap().mode != Mode::Develop {
                let (hud, mut hui) = hud_entrance(app, ui, hud, mode_now);
                changed |= crate::tools::hud(app, &mut hui, hud, p);
            }
            if app.editor.as_ref().unwrap().mode == Mode::Remove {
                crate::tools::ai_prompt(app, ui, stage, p);
            }
        }
        rail(app, ui, Rect::from_min_size(full.min, vec2(rail_w, full.height())), p);
        // the editor's messages go to the one app toast (App.jsx passes
        // its toast() down), bottom center
        if let Some((msg, _)) = app.editor.as_mut().unwrap().tools.toast.take() {
            app.toast_lib(&msg);
        }
    });
    ctx.data_mut(|d| d.insert_temp(egui::Id::new("wb-picking"), app.editor.as_ref().is_some_and(|e| e.mode == Mode::Wb)));
    // the white-balance picker from the Color group's header, and shortcuts
    let wb_req = ctx.data_mut(|d| d.remove_temp::<bool>(egui::Id::new("wb-pick"))).unwrap_or(false);
    let (ks, ke, kw) = ctx.input(|i| (i.key_pressed(Key::S) && !i.modifiers.command, i.key_pressed(Key::E) && !i.modifiers.command, i.key_pressed(Key::W) && !i.modifiers.command));
    // [ / ] quarter turns — in the develop view too, not only in crop
    let turn = ctx.input(|i| if i.modifiers.command { 0.0 } else if i.key_pressed(Key::CloseBracket) { 1.0 } else if i.key_pressed(Key::OpenBracket) { -1.0 } else { 0.0 });
    if turn != 0.0 && !typing {
        let ed = app.editor.as_mut().unwrap();
        match ed.mode {
            Mode::Crop => {
                if let Some(c) = ed.crop.as_mut() {
                    c.rotate90(turn);
                }
            }
            Mode::Develop | Mode::Wb => {
                let it = &mut app.lib.items[ed.idx];
                let mut c = crate::crop::CropState::begin(it);
                c.rotate90(turn);
                ed.dev.snapshot(it);
                c.write(it);
                app.mark_dirty();
            }
            _ => {}
        }
    }
    // App.jsx onKey: S / E only from the view; W toggles the white-balance
    // picker from anywhere (leaving a tool for the view first)
    if !typing {
        let mode = app.editor.as_ref().unwrap().mode;
        if wb_req || kw {
            if mode == Mode::Crop {
                changed |= crate::crop::commit(app);
            }
            let ed = app.editor.as_mut().unwrap();
            ed.mode = if mode == Mode::Wb { Mode::Develop } else { Mode::Wb };
        } else if mode == Mode::Develop {
            let ed = app.editor.as_mut().unwrap();
            if ks {
                ed.mode = match ed.tools.stamp_mode { "heal" => Mode::Heal, "remove" => Mode::Remove, _ => Mode::Clone };
                ed.tools.selected = None;
            } else if ke {
                ed.mode = Mode::RedEye;
            }
        }
    }

    // ---- leaving / navigating — every way out keeps what's on screen,
    // a crop in progress included (App.jsx exit/switchTo → buildEdits)
    let mode = app.editor.as_ref().unwrap().mode;
    if esc && !typing {
        if mode == Mode::Wb {
            // Esc while picking white balance only cancels the picker
            app.editor.as_mut().unwrap().mode = Mode::Develop;
        } else {
            if mode == Mode::Crop {
                changed |= crate::crop::commit(app);
            }
            if changed {
                app.mark_dirty();
            }
            app.flush_preview();
            if std::env::var("SPLICER_TRACE").is_ok() {
                eprintln!("[editor] closed by Esc");
            }
            app.editor = None;
            return;
        }
    }
    if enter && !typing {
        // apply(): commit, back to the view (the picker stays on, as there)
        if mode == Mode::Crop {
            changed |= crate::crop::commit(app);
        } else if mode != Mode::Develop && mode != Mode::Wb {
            let ed = app.editor.as_mut().unwrap();
            ed.mode = Mode::Develop;
            ed.tools.selected = None;
            ed.tools.selected_eye = None;
        }
    }
    if !typing && (left || right) && app.visible.len() > 1 {
        if let Some(slot) = app.visible.iter().position(|&v| v == idx) {
            // wraps around, like the Electron siblings
            let n = app.visible.len();
            let next = if left { (slot + n - 1) % n } else { (slot + 1) % n };
            if mode == Mode::Crop {
                changed |= crate::crop::commit(app);
            }
            if changed {
                app.mark_dirty();
                changed = false;
            }
            let i = app.visible[next];
            app.open_editor(i);
        }
    }
    if changed {
        app.mark_dirty();
    }
}

/// `.hud { animation: hudin .22s cubic-bezier(.2,.9,.25,1.1) }`: from 10px
/// lower and transparent, when a tool starts (the floating WB HUD: none)
fn hud_entrance(app: &mut App, ui: &mut egui::Ui, dock: Rect, mode: Mode) -> (Rect, egui::Ui) {
    let now = ui.input(|i| i.time);
    let ed = app.editor.as_mut().unwrap();
    // Clone/Heal/Remove are one HUD (App.jsx mode "stamp")
    let mode = if matches!(mode, Mode::Heal | Mode::Remove) { Mode::Clone } else { mode };
    if ed.hud_mode.map(|m| m.0) != Some(mode) {
        ed.hud_mode = Some((mode, now));
    }
    let since = ed.hud_mode.unwrap().1;
    let k = if mode == Mode::Wb { 1.0 } else { ((now - since) / 0.22).clamp(0.0, 1.0) };
    let e = crate::zoom::cubic_bezier(0.2, 0.9, 0.25, 1.1, k) as f32;
    let mut child = ui.new_child(egui::UiBuilder::new().max_rect(ui.max_rect()));
    child.set_opacity(e.clamp(0.0, 1.0));
    if k < 1.0 {
        ui.ctx().request_repaint();
    }
    (dock.translate(vec2(0.0, 10.0 * (1.0 - e))), child)
}

/// App.jsx undo()/redo(): one history across every tool; in the crop tool
/// the live frame comes back too, outside it a frame step is written into
/// the edits
fn undo_redo(ed: &mut Editor, it: &mut Item, redo: bool) -> bool {
    use crate::develop::Snap;
    let in_crop = ed.mode == Mode::Crop;
    let cur = Snap { edits: it.edits.clone(), crop: ed.crop.as_ref().filter(|_| in_crop).map(|c| (c.g, c.aspect, c.flipped)) };
    let got = if redo { ed.dev.pop_redo(cur) } else { ed.dev.pop_undo(cur) };
    let Some(s) = got else { return false };
    it.edits = s.edits;
    if in_crop {
        let c = ed.crop.as_mut().unwrap();
        match s.crop {
            Some(g) => c.restore(g),
            None => {
                let mut nc = crate::crop::CropState::begin(it);
                (nc.aspect, nc.flipped) = (c.aspect, c.flipped);
                *c = nc;
            }
        }
    } else if let Some(g) = s.crop {
        let mut c = crate::crop::CropState::begin(it);
        c.restore(g);
        c.write(it);
        ed.crop_aspect = (g.1, g.2);
    }
    ed.tools.selected = None;
    ed.tools.selected_eye = None;
    true
}

fn top_bar(app: &mut App, root: &mut egui::Ui, p: Pal) {
    let idx = app.editor.as_ref().unwrap().idx;
    egui::Panel::top("ed-top").exact_size(52.0).frame(egui::Frame::new().fill(p.surface).inner_margin(egui::Margin::symmetric(16, 0))).show(root, |ui| {
        let r = ui.max_rect();
        ui.painter().hline(r.x_range(), r.bottom() - 0.5, Stroke::new(1.0, p.stroke_soft));
        ui.horizontal_centered(|ui| {
            if ghost_icon(ui, "back", "Back to Library", false).clicked() {
                app.flush_preview();
                app.editor = None;
                return;
            }
            let it = &app.lib.items[idx];
            let folder = it.folder.rsplit('/').next().unwrap_or("").to_string();
            ui.add_space(4.0);
            if !folder.is_empty() {
                ui.label(egui::RichText::new(folder).size(13.0).color(p.muted));
                ui.label(egui::RichText::new("/").size(13.0).color(p.faint));
            }
            ui.label(egui::RichText::new(&it.name).size(13.0).family(crate::theme::family(crate::theme::W_SEMIBOLD)).color(p.text));
            ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                ui.spacing_mut().item_spacing.x = 8.0;
                let nsel = app.selected.len();
                let tip = if nsel > 0 { format!("Export {nsel} selected photos") } else { "Export this photo".to_string() };
                if widgets::primary_button_w(ui, Some("export"), "Export", crate::theme::W_650).on_hover_text(tip).clicked() {
                    // commit live edits first (a crop not yet Done), like buildEdits()
                    if app.editor.as_ref().unwrap().mode == Mode::Crop {
                        crate::crop::commit(app);
                    }
                    let mut ids: Vec<usize> = if nsel > 0 { app.selected.iter().copied().collect() } else { vec![idx] };
                    ids.sort();
                    app.export_dialog = Some(crate::export_ui::Dialog::new(crate::export_ui::items_for(app, &ids)));
                }
                ui.add_space(8.0);
                let dark = p.dark;
                if ghost_icon(ui, if dark { "sun" } else { "moon" }, if dark { "Switch to light theme" } else { "Switch to dark theme" }, false).clicked() {
                    let ctx = ui.ctx().clone();
                    app.toggle_theme(&ctx);
                }
                if ghost_icon(ui, "reset", "Reset all edits", false).clicked() {
                    // App.jsx reset(): everything back, applied at once
                    let ed = app.editor.as_mut().unwrap();
                    let it = &mut app.lib.items[idx];
                    let live = ed.crop.as_ref().filter(|_| ed.mode == Mode::Crop).map(|c| (c.g, c.aspect, c.flipped));
                    ed.dev.push(crate::develop::Snap { edits: it.edits.clone(), crop: live });
                    it.edits = None;
                    ed.tools.selected = None;
                    ed.tools.selected_eye = None;
                    ed.tools.draft = None;
                    // reset(): aspect free, not flipped
                    ed.crop_aspect = ("free", false);
                    if ed.crop.is_some() {
                        ed.crop = Some(crate::crop::CropState::begin(it));
                    }
                    ed.dev.zoom = 1.0;
                    ed.dev.pan = Vec2::ZERO;
                    ed.tools.toast("Restored to original");
                    app.mark_dirty();
                }
                // only when there's something to compare (App.jsx)
                let has = {
                    let it = &app.lib.items[idx];
                    let e = it.edits.as_ref();
                    let nonempty = |k: &str| e.and_then(|e| e.get(k)).and_then(|v| v.as_array()).is_some_and(|a| !a.is_empty());
                    !crate::develop::adjust_of(it).is_default() || nonempty("stamp") || nonempty("heal") || nonempty("redeye")
                };
                let held = ui.input(|i| i.key_down(egui::Key::Backslash) && i.focused);
                let mut pressed = false;
                if has {
                    let cmp = ghost_icon(ui, "compare", "Hold to compare with the original (\\)", held);
                    pressed = cmp.is_pointer_button_down_on();
                }
                app.editor.as_mut().unwrap().comparing = pressed || held;
            });
        });
    });
}

fn stage_view(app: &mut App, ui: &mut egui::Ui, area: Rect, p: Pal, can_pan: bool) {
    let idx = app.editor.as_ref().unwrap().idx;
    let ctx = ui.ctx().clone();
    let comparing = app.editor.as_ref().unwrap().comparing;
    let base = {
        let ed = app.editor.as_mut().unwrap();
        ed.dev.update(&ctx, &app.lib.items[idx])
    };
    // compare: the original, uncropped and unretouched
    // compare: the same framing, no color and no retouch (App.jsx
    // displayAdjust/displayStamp while compareBefore)
    let plain = if comparing { let ed = app.editor.as_mut().unwrap(); ed.dev.plain_base(&ctx, &app.lib.items[idx]) } else { None };
    let orig: Option<egui::TextureHandle> = None;
    let placeholder = if base.is_none() { app.textures.get(&App::item_key("t", &app.lib.items[idx])).cloned() } else { None };
    let (failed, filling) = {
        let ed = app.editor.as_ref().unwrap();
        (ed.dev.error.clone(), ed.dev.filling())
    };
    let resp = ui.interact(area, egui::Id::new("stage"), if can_pan { Sense::click_and_drag() } else { Sense::click() });
    // a double-click the tool overlays left alone (no stroke / eye hit)
    let fit_req = ctx.data_mut(|d| d.remove_temp::<bool>(egui::Id::new("stage-fit"))).unwrap_or(false);
    let mode = app.editor.as_ref().unwrap().mode;
    // right-click: export this photo (or the selection it's part of)
    if resp.secondary_clicked() {
        let mut ids: Vec<usize> = if app.selected.contains(&idx) { app.selected.iter().copied().collect() } else { vec![idx] };
        ids.sort();
        app.ctx_menu = Some(crate::library_ops::Menu { at: resp.interact_pointer_pos().unwrap_or(area.center()), kind: crate::library_ops::Ctx::Export(ids) });
    }
    let ed = app.editor.as_mut().unwrap();
    ed.view_rect = None;
    let v = &mut ed.dev;
    let tex = orig.clone().or(placeholder.clone());
    if tex.is_none() && base.is_none() {
        let msg = failed.map(|e| format!("Can't open this photo\n{e}")).unwrap_or_else(|| "Loading…".into());
        ui.painter().text(area.center(), Align2::CENTER_CENTER, msg, FontId::proportional(13.0), p.muted);
        return;
    }
    let s = match (&tex, &base) {
        (Some(t), _) if orig.is_some() || base.is_none() => t.size_vec2(),
        (_, Some(b)) => vec2(b.img.width() as f32, b.img.height() as f32),
        (Some(t), None) => t.size_vec2(),
        (None, None) => unreachable!(),
    };
    let pad = 36.0;
    let fit_k = ((area.width() - 2.0 * pad) / s.x).min((area.height() - 2.0 * pad) / s.y);
    let now = ui.input(|i| i.time);
    // the stage resized (window, panels): refit, like the Electron stage —
    // but not for a tool's HUD appearing or going away
    let resized = v.stage_size != Vec2::ZERO && (v.stage_size - area.size()).length() > 1.0;
    let hud_toggle = v.stage_size != Vec2::ZERO && (v.stage_size.x - area.width()).abs() < 1.0 && ((v.stage_size.y - area.height()).abs() - 76.0).abs() < 1.0;
    if resized && !hud_toggle {
        v.zoom = 1.0;
        v.pan = Vec2::ZERO;
        v.flip = None;
    }
    v.stage_size = area.size();
    // wheel / pinch about the cursor
    let factor = crate::zoom::wheel_factor(ui);
    if resp.hovered() && (factor - 1.0).abs() > 1e-5 {
        v.flip = None;
        let k = fit_k * v.zoom;
        let k2 = crate::zoom::clamp_k(k, factor, fit_k);
        let f = k2 / k;
        if (f - 1.0).abs() > 1e-6 {
            if k > fit_k && k2 <= fit_k + 1e-6 {
                // the floor: the centered fit a double-click gives
                v.zoom = 1.0;
                v.pan = Vec2::ZERO;
            } else {
                if let Some(m) = ui.input(|i| i.pointer.hover_pos()) {
                    let c = area.center() + v.pan;
                    v.pan += (m - c) * (1.0 - f);
                }
                v.zoom = k2 / fit_k;
            }
        }
    }
    if resp.dragged() && can_pan {
        v.flip = None;
        v.pan += resp.drag_delta();
        ui.ctx().set_cursor_icon(egui::CursorIcon::Grabbing);
    } else if resp.hovered() && can_pan {
        ui.ctx().set_cursor_icon(egui::CursorIcon::Grab);
    }
    // double-click: zoom to fit (never in) — in the develop view, with the
    // Space hand tool in a retouch mode, or where an overlay had no hit
    let dbl = resp.double_clicked() && (can_pan || mode == Mode::Wb);
    if dbl || fit_req {
        match crate::zoom::Flip::new(v.zoom, v.pan, now) {
            Some(f) => v.flip = Some(f),
            None => {
                v.zoom = 1.0;
                v.pan = Vec2::ZERO;
            }
        }
    }
    if let Some(f) = v.flip {
        let (z, pn, done) = f.at(now);
        v.zoom = z;
        v.pan = pn;
        if done {
            v.flip = None;
        } else {
            ui.ctx().request_repaint();
        }
    }
    let k = fit_k * v.zoom;
    let r = Rect::from_center_size(area.center() + v.pan, s * k);
    ed.view_rect = Some(r);
    // deep zoom: past the display image's own pixels, the full-resolution
    // render takes over (made in the background, like Electron's tiles)
    match (&orig, &base) {
        (None, Some(b)) if comparing => {
            // until the plain base is in, the edited one keeps showing
            let (pb, params) = match plain {
                Some(pb) => {
                    let a = splicer_core::color::Adjust { pv: crate::develop::adjust_of(&app.lib.items[idx]).pv, ..Default::default() };
                    let params = splicer_core::color::gpu_params(&a, Some(&pb.guides));
                    (pb, params)
                }
                None => (b.clone(), splicer_core::color::gpu_params(&crate::develop::adjust_of(&app.lib.items[idx]), Some(&b.guides))),
            };
            crate::gpu::paint(&ui.painter_at(area), area, r, pb, params);
        }
        (None, Some(b)) => {
            // the color on the GPU, every frame (the GLImage shader); past
            // the display base's own pixels the full-resolution one
            let want_full = k * ui.ctx().pixels_per_point() > 1.15;
            let full = {
                let ed = app.editor.as_mut().unwrap();
                ed.dev.full_base(&ctx, &app.lib.items[idx], want_full)
            };
            let b = if want_full { full.unwrap_or_else(|| b.clone()) } else { b.clone() };
            let adjust = crate::develop::adjust_of(&app.lib.items[idx]);
            let params = splicer_core::color::gpu_params(&adjust, Some(&b.guides));
            crate::gpu::paint(&ui.painter_at(area), area, r, b, params);
        }
        _ => {
            if let Some(t) = &tex {
                ui.painter_at(area).image(t.id(), r, Rect::from_min_max(pos2(0.0, 0.0), pos2(1.0, 1.0)), Color32::WHITE);
            }
        }
    }
    // .fill-pill: Remove fills still landing
    if filling {
        let g = ui.painter().layout_no_wrap("Filling…".into(), crate::theme::font(12.0, crate::theme::W_SEMIBOLD), p.text);
        let pill = Rect::from_min_size(pos2(area.center().x - (g.size().x + 44.0) / 2.0, area.top() + 14.0), vec2(g.size().x + 44.0, 30.0));
        crate::widgets::glass(ui, pill, 15.0);
        let c = pos2(pill.left() + 17.0, pill.center().y);
        let t = ui.input(|i| i.time) as f32;
        ui.painter().circle_stroke(c, 5.0, Stroke::new(2.0, p.faint));
        let a0 = t * std::f32::consts::TAU / 0.8;
        let pts: Vec<Pos2> = (0..=12).map(|i| { let a = a0 + i as f32 / 12.0 * std::f32::consts::FRAC_PI_2; c + vec2(a.cos(), a.sin()) * 5.0 }).collect();
        ui.painter().add(egui::Shape::line(pts, Stroke::new(2.0, p.accent)));
        ui.painter().galley(pos2(pill.left() + 30.0, pill.center().y - g.size().y / 2.0), g, p.text);
        ui.ctx().request_repaint();
    }
}

/// the original photo (no edits) for compare: the proxy, loaded once
fn original_texture(app: &mut App, idx: usize) -> Option<egui::TextureHandle> {
    let mut it = app.lib.items[idx].clone();
    it.edits = None;
    let key = App::item_key("p", &it);
    if let Some(t) = app.textures.get(&key) {
        return Some(t.clone());
    }
    // borrow the loader through a temporary item with no edits
    let saved = std::mem::replace(&mut app.lib.items[idx], it);
    let t = app.item_texture("p", idx, Kind::Proxy, 2400);
    app.lib.items[idx] = saved;
    t
}

/// the tool rail (App.jsx railUI/railTool): a tool starts only from the
/// view; the active tool's button applies it (= Done); Clone/Heal/Remove
/// switch the brush mode inside the stamp tool; tools of another mode are
/// disabled until the current one is applied; the WB picker always works
fn rail(app: &mut App, ui: &mut egui::Ui, dock: Rect, p: Pal) {
    let cur = app.editor.as_ref().unwrap().mode;
    let stamp_on = matches!(cur, Mode::Clone | Mode::Heal | Mode::Remove);
    let in_view = matches!(cur, Mode::Develop | Mode::Wb);
    let tools: [(&str, Mode, String); 6] = [
        ("tool_crop", Mode::Crop, if cur == Mode::Crop { "Apply crop (Enter)".into() } else { "Crop & straighten".into() }),
        ("tool_clone", Mode::Clone, "Clone (S) — exact copy of a source you place · H cycles modes".into()),
        ("tool_heal", Mode::Heal, "Heal — automatic source, blended into the surrounding tone · H cycles modes".into()),
        ("tool_remove", Mode::Remove, "Remove — content-aware fill, rebuilds the area from around it · H cycles modes".into()),
        ("tool_redeye", Mode::RedEye, "Red eye (E)".into()),
        ("tool_wb", Mode::Wb, "White balance selector (W) — click something neutral gray or white".into()),
    ];
    // .rail: padding 5, gap 2, 36px tools, separators 1px + 4px margins
    let h = 5.0 * 2.0 + 6.0 * 36.0 + 5.0 * 2.0 + 2.0 * 9.0;
    let rect = Rect::from_center_size(dock.center(), vec2(46.0, h));
    glass(ui, rect, 14.0);
    let mut y = rect.top() + 5.0;
    // .rail-group.engaged: the three brushes boxed while the stamp tool is on
    // .rail-group.engaged, transition .18s
    let eng = crate::anim::t(ui.ctx(), egui::Id::new("rail-engaged"), stamp_on, 0.18);
    if eng > 0.0 {
        let g = Rect::from_min_size(pos2(rect.left() + 5.0, rect.top() + 5.0 + 38.0 + 9.0), vec2(36.0, 3.0 * 36.0 + 2.0 * 2.0));
        ui.painter().rect(g, 10.0, crate::anim::fade(p.glass_hover, eng), Stroke::new(1.0, crate::anim::fade(p.glass_stroke, eng)), StrokeKind::Inside);
    }
    let mut act: Option<Mode> = None;
    for (i, (icon, mode, tip)) in tools.iter().enumerate() {
        if i == 1 || i == 4 {
            ui.painter().hline(rect.left() + 12.0..=rect.right() - 12.0, y + 4.0, Stroke::new(1.0, p.glass_stroke));
            y += 9.0;
        }
        let r = Rect::from_min_size(pos2(rect.left() + 5.0, y), vec2(36.0, 36.0));
        let same_group = *mode == cur || (stamp_on && matches!(mode, Mode::Clone | Mode::Heal | Mode::Remove));
        let disabled = *mode != Mode::Wb && !in_view && !same_group;
        let resp = ui.interact(r, egui::Id::new(("tool", i)), if disabled { Sense::hover() } else { Sense::click() });
        let resp = if disabled { resp } else { resp.on_hover_text(tip.as_str()) };
        let on = cur == *mode;
        // .tool: background/color .12s, opacity .12s, :active scale(.93) .08s
        let id = egui::Id::new(("tool-anim", i));
        let ton = crate::anim::t(ui.ctx(), id.with("on"), on, 0.12);
        let th = crate::anim::t(ui.ctx(), id.with("h"), resp.hovered() && !disabled && !on, 0.12);
        let td = crate::anim::t(ui.ctx(), id.with("d"), disabled, 0.12);
        let tp = crate::anim::t(ui.ctx(), id.with("p"), resp.is_pointer_button_down_on() && !disabled, 0.08);
        let r2 = Rect::from_center_size(r.center(), r.size() * (1.0 - 0.07 * tp));
        if th > 0.0 {
            ui.painter().rect_filled(r2, 9.0, crate::anim::fade(p.glass_hover, th));
        }
        if ton > 0.0 {
            // box-shadow: 0 2px 8px rgba(243,195,79,.25)
            let glow = [crate::shadow::Layer { dx: 0.0, dy: 2.0, blur: 8.0, spread: 0.0, color: Color32::from_rgba_unmultiplied(243, 195, 79, 64) }];
            crate::shadow::paint_alpha(ui.painter(), r2, 9.0, &glow, ton);
            ui.painter().rect_filled(r2, 9.0, crate::anim::fade(p.accent, ton));
            ui.painter().hline(r2.left() + 6.0..=r2.right() - 6.0, r2.top() + 0.5, Stroke::new(1.0, Color32::from_white_alpha((89.0 * ton) as u8)));
        }
        let c = crate::anim::mix(crate::anim::mix(p.muted, p.text, th), p.accent_ink, ton).gamma_multiply(1.0 - 0.7 * td);
        paint_icon(ui, icon, Rect::from_center_size(r2.center(), vec2(18.0, 18.0)), c);
        if resp.clicked() && !disabled {
            act = Some(*mode);
        }
        y += 38.0;
    }
    let Some(m) = act else { return };
    let idx = app.editor.as_ref().unwrap().idx;
    match m {
        // toggleWB: from a tool, the view first
        Mode::Wb => {
            if cur == Mode::Crop {
                crate::crop::commit(app);
            }
            let ed = app.editor.as_mut().unwrap();
            ed.mode = if cur == Mode::Wb { Mode::Develop } else { Mode::Wb };
        }
        Mode::Crop if in_view => {
            let ed = app.editor.as_mut().unwrap();
            ed.begin_crop(&app.lib.items[idx]);
        }
        Mode::Crop => {
            if crate::crop::commit(app) {
                app.mark_dirty();
            }
        }
        m if in_view => {
            let ed = app.editor.as_mut().unwrap();
            match m {
                Mode::Clone => ed.tools.stamp_mode = "clone",
                Mode::Heal => ed.tools.stamp_mode = "heal",
                Mode::Remove => ed.tools.stamp_mode = "remove",
                _ => {}
            }
            ed.tools.selected = None;
            ed.mode = m;
        }
        m => {
            // inside the active tool: another brush switches; itself applies
            let ed = app.editor.as_mut().unwrap();
            if m != cur && matches!(m, Mode::Clone | Mode::Heal | Mode::Remove) {
                ed.tools.stamp_mode = match m { Mode::Heal => "heal", Mode::Remove => "remove", _ => "clone" };
                ed.mode = m;
            } else {
                ed.mode = Mode::Develop;
                ed.tools.selected = None;
                ed.tools.selected_eye = None;
            }
        }
    }
}

fn right_panel(app: &mut App, root: &mut egui::Ui, p: Pal, changed: &mut bool) {
    egui::Panel::right("panel").exact_size(296.0).frame(egui::Frame::new().fill(p.surface).inner_margin(egui::Margin { left: 16, right: 16, top: 16, bottom: 12 })).show(root, |ui| {
        let r = ui.max_rect().expand2(vec2(16.0, 16.0));
        ui.painter().vline(r.left(), r.y_range(), Stroke::new(1.0, p.stroke_soft));
        // Develop / Info segmented tabs
        let (tabs, _) = ui.allocate_exact_size(vec2(ui.available_width(), 32.0), Sense::hover());
        ui.painter().rect_filled(tabs, 9.0, p.raised);
        let half = tabs.width() / 2.0;
        for (i, (t, label)) in [(Tab::Develop, "Develop"), (Tab::Info, "Info")].iter().enumerate() {
            let tr = Rect::from_min_size(tabs.min + vec2(i as f32 * half, 0.0), vec2(half, 32.0)).shrink(2.0);
            let resp = ui.interact(tr, egui::Id::new(("tab", i)), Sense::click());
            let on = app.editor.as_ref().unwrap().tab == *t;
            let tt = crate::anim::seg_bg(ui, resp.id, tr, 7.0, on, resp.hovered(), p.seg_on, None);
            ui.painter().text(tr.center(), Align2::CENTER_CENTER, *label, crate::theme::font(12.0, crate::theme::W_SEMIBOLD), crate::anim::mix(p.muted, p.text, tt));
            if resp.clicked() {
                app.editor.as_mut().unwrap().tab = *t;
            }
        }
        ui.add_space(14.0);
        let tab = app.editor.as_ref().unwrap().tab;
        egui::ScrollArea::vertical().auto_shrink([false, false]).show(ui, |ui| match tab {
            Tab::Develop => {
                ui.spacing_mut().item_spacing.y = 0.0;
                // keep the CPU copy current in every mode (crop included)
                {
                    let ctx = ui.ctx().clone();
                    let ed = app.editor.as_mut().unwrap();
                    ed.dev.update(&ctx, &app.lib.items[ed.idx]);
                }
                histogram(app, ui, p);
                let idx = app.editor.as_ref().unwrap().idx;
                let ed = app.editor.as_mut().unwrap();
                let before = ed.collapsed;
                *changed |= develop::panel(ui, &mut app.lib.items[idx], &mut ed.dev, &mut ed.collapsed);
                if ed.collapsed != before {
                    save_sections_closed(ed.collapsed);
                }
            }
            Tab::Info => info(app, ui, p),
        });
    });
}

/// App.jsx Histogram: bins of the shown image, Gaussian-smoothed
/// (σ 2.2, r 6, edge-clamped), √-scaled to the tallest bin, R/G/B filled
/// with "lighter" (additive) compositing on a 232×84 canvas stretched over
/// the 88px box; red bars when ≥0.4% of the pixels clip at 0 or 255
fn histogram(app: &mut App, ui: &mut egui::Ui, p: Pal) {
    let ed = app.editor.as_mut().unwrap();
    let (rect, _) = ui.allocate_exact_size(vec2(ui.available_width(), 88.0), Sense::hover());
    ui.painter().rect(rect, 10.0, Color32::from_rgb(0x0F, 0x11, 0x15), Stroke::new(1.0, p.stroke_soft), StrokeKind::Inside);
    let Some(img) = &ed.dev.colored else { return };
    let stamp = img.as_raw().as_ptr() as u64 ^ img.as_raw().len() as u64 ^ ed.dev.shown_stamp();
    if ed.hist.as_ref().map(|h| h.0) != Some(stamp) {
        const CW: usize = 232;
        const CH: usize = 84;
        // ~480px-long sample, like HIST_SAMPLE_DIM
        let step = ((img.width().max(img.height()) as f32 / 480.0).floor() as usize).max(1);
        let (w, h) = (img.width() as usize, img.height() as usize);
        let raw = img.as_raw();
        let mut bins = [[0u32; 256]; 3];
        let mut total = 0u32;
        for y in (0..h).step_by(step) {
            for x in (0..w).step_by(step) {
                let o = (y * w + x) * 3;
                for c in 0..3 {
                    bins[c][raw[o + c] as usize] += 1;
                }
                total += 1;
            }
        }
        let kernel: Vec<f64> = {
            let (sigma, r) = (2.2f64, 6i32);
            let k: Vec<f64> = (-r..=r).map(|i| (-((i * i) as f64) / (2.0 * sigma * sigma)).exp()).collect();
            let sum: f64 = k.iter().sum();
            k.into_iter().map(|v| v / sum).collect()
        };
        let smooth = |arr: &[u32; 256]| -> [f64; 256] {
            let mut out = [0f64; 256];
            for (i, o) in out.iter_mut().enumerate() {
                *o = (-6i32..=6).map(|j| arr[(i as i32 + j).clamp(0, 255) as usize] as f64 * kernel[(j + 6) as usize]).sum();
            }
            out
        };
        let sm = [smooth(&bins[0]), smooth(&bins[1]), smooth(&bins[2])];
        let max = sm.iter().flat_map(|a| a.iter().copied()).fold(1f64, f64::max);
        // premultiplied RGBA accumulation ("lighter": plain addition)
        let mut acc = vec![[0f32; 4]; CW * CH];
        let colors = [[255.0, 90.0, 90.0], [70.0, 220.0, 120.0], [90.0, 150.0, 255.0]];
        for c in 0..3 {
            let col = colors[c];
            for x in 0..CW {
                // the path's height at this pixel column's center
                let fx = (x as f64 + 0.5) / CW as f64 * 255.0;
                let i0 = fx.floor().min(254.0) as usize;
                let t = fx - i0 as f64;
                let v = |i: usize| (sm[c][i] / max).sqrt();
                let hgt = ((v(i0) * (1.0 - t) + v(i0 + 1) * t) * CH as f64) as f32;
                for y in 0..CH {
                    // coverage of this pixel row under the curve
                    let top = CH as f32 - hgt;
                    let cov = ((y as f32 + 1.0) - top).clamp(0.0, 1.0);
                    if cov <= 0.0 {
                        continue;
                    }
                    let a = 0.75 * cov;
                    let px = &mut acc[y * CW + x];
                    for k in 0..3 {
                        px[k] = (px[k] + col[k] / 255.0 * a).min(1.0);
                    }
                    px[3] = (px[3] + a).min(1.0);
                }
            }
        }
        let clip = |i: usize| bins[0][i] + bins[1][i] + bins[2][i] > (total as f32 * 0.004) as u32;
        let bar = 3usize.max((CW as f32 * 0.015) as usize);
        for (lo, hi, on) in [(0, bar, clip(0)), (CW - bar, CW, clip(255))] {
            if on {
                for y in 0..CH {
                    for x in lo..hi {
                        acc[y * CW + x] = [0.9, 40.0 / 255.0 * 0.9, 40.0 / 255.0 * 0.9, 0.9];
                    }
                }
            }
        }
        let rgba: Vec<u8> = acc.iter().flat_map(|px| {
            // un-premultiply for egui's unmultiplied upload
            let a = px[3];
            let u = |v: f32| if a > 0.0 { (v / a * 255.0).round().clamp(0.0, 255.0) as u8 } else { 0 };
            [u(px[0]), u(px[1]), u(px[2]), (a * 255.0).round() as u8]
        }).collect();
        let ci = egui::ColorImage::from_rgba_unmultiplied([CW, CH], &rgba);
        let opts = egui::TextureOptions::LINEAR;
        let tex = match ed.hist.take() {
            Some((_, mut t)) => {
                t.set(ci, opts);
                t
            }
            None => ui.ctx().load_texture("histogram", ci, opts),
        };
        ed.hist = Some((stamp, tex));
    }
    let tex = &ed.hist.as_ref().unwrap().1;
    ui.painter_at(rect.shrink(1.0)).image(tex.id(), rect.shrink(1.0), Rect::from_min_max(pos2(0.0, 0.0), pos2(1.0, 1.0)), Color32::WHITE);
}

fn info(app: &mut App, ui: &mut egui::Ui, p: Pal) {
    let ed = app.editor.as_ref().unwrap();
    let it = &app.lib.items[ed.idx];
    let h4 = |ui: &mut egui::Ui, t: &str| {
        ui.add_space(4.0);
        // .meta h4: 10px, 600, letter-spacing .12em, uppercase
        let g = widgets::spaced(ui, &t.to_uppercase(), crate::theme::font(10.0, crate::theme::W_SEMIBOLD), p.faint, 1.2);
        let (r, _) = ui.allocate_exact_size(g.size(), Sense::hover());
        ui.painter().galley(r.min, g, p.faint);
        ui.add_space(4.0);
    };
    let row = |ui: &mut egui::Ui, k: &str, v: String| {
        ui.horizontal(|ui| {
            ui.label(egui::RichText::new(k).size(12.0).color(p.faint));
            ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                ui.label(egui::RichText::new(v).monospace().size(11.5).color(p.text));
            });
        });
    };
    let divider = |ui: &mut egui::Ui| {
        ui.add_space(10.0);
        let (r, _) = ui.allocate_exact_size(vec2(ui.available_width(), 1.0), Sense::hover());
        ui.painter().rect_filled(r, 0.0, p.stroke_soft);
        ui.add_space(10.0);
    };
    h4(ui, "File");
    row(ui, "Name", it.name.clone());
    if !it.folder.is_empty() {
        row(ui, "Folder", it.folder.clone());
    }
    row(ui, "Format", it.name.rsplit('.').next().unwrap_or("").to_uppercase());
    row(ui, "Dimensions", format!("{}×{}", it.w as i64, it.h as i64));
    row(ui, "Megapixels", format!("{:.1} MP", it.w * it.h / 1e6));
    if it.size_bytes > 0.0 {
        row(ui, "Size", fmt_size(it.size_bytes));
    }
    if it.mtime > 0.0 {
        row(ui, "Modified", fmt_date(it.mtime / 1000.0));
    }
    if let Some(x) = &ed.exif {
        if x.model.is_some() || x.iso.is_some() || x.exposure.is_some() || x.fnumber.is_some() {
            divider(ui);
            h4(ui, "Camera");
            let cam: Vec<&str> = [x.make.as_deref(), x.model.as_deref()].into_iter().flatten().collect();
            if !cam.is_empty() {
                row(ui, "Camera", cam.join(" "));
            }
            if let Some(l) = &x.lens {
                row(ui, "Lens", l.clone());
            }
            if let Some(v) = x.iso {
                row(ui, "ISO", v.to_string());
            }
            if let Some(v) = x.exposure {
                row(ui, "Shutter", if v >= 1.0 { format!("{v}s") } else { format!("1/{}s", (1.0 / v).round() as i64) });
            }
            if let Some(v) = x.fnumber {
                row(ui, "Aperture", format!("f/{v}"));
            }
            if let Some(v) = x.focal {
                row(ui, "Focal", format!("{} mm", v.round() as i64));
            }
            if let Some(v) = &x.taken {
                row(ui, "Captured", v.clone());
            }
        }
    }
    divider(ui);
    h4(ui, "Crop");
    let e = splicer_core::render::Edits::from_json(it.edits.as_ref());
    let (cw, ch, th) = e.map_or((it.w, it.h, 0.0), |e| (if e.cw > 0.0 { e.cw } else { it.w }, if e.ch > 0.0 { e.ch } else { it.h }, e.theta));
    row(ui, "Output", format!("{}×{} px", cw.round() as i64, ch.round() as i64));
    row(ui, "Ratio", format!("{:.2}:1", cw / ch.max(1.0)));
    row(ui, "Angle", format!("{}{:.1}°", if th > 0.0 { "+" } else { "" }, th));
}

pub fn fmt_size(b: f64) -> String {
    if b >= 1e6 { format!("{:.1} MB", b / 1048576.0) } else { format!("{} KB", (b / 1024.0).round() as i64) }
}

fn fmt_date(secs: f64) -> String {
    // days since the epoch → civil date (Howard Hinnant's algorithm)
    let z = (secs / 86400.0).floor() as i64 + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    format!("{d:02}.{m:02}.{y}")
}

/// which develop sections are folded — App.jsx keeps it per viewer in
/// localStorage (SECTIONS_KEY); here a small file next to the library
fn sections_file() -> std::path::PathBuf {
    splicer_core::data_dir().join("rust-ui.json")
}
fn sections_closed() -> [bool; 3] {
    let v: serde_json::Value = std::fs::read(sections_file()).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
    let get = |k: &str| v.get("sections").and_then(|s| s.get(k)).and_then(|x| x.as_bool()).unwrap_or(false);
    [get("Color"), get("Light & Shadows"), get("Presence")]
}
fn save_sections_closed(c: [bool; 3]) {
    let v = serde_json::json!({ "sections": { "Color": c[0], "Light & Shadows": c[1], "Presence": c[2] } });
    let _ = std::fs::write(sections_file(), v.to_string());
}

/// App.jsx FILMSTRIP_MIN_H / FILMSTRIP_MAX_H
const FILMSTRIP_MIN_H: f32 = 92.0;
const FILMSTRIP_MAX_H: f32 = 184.0;

fn filmstrip(app: &mut App, root: &mut egui::Ui, p: Pal) {
    if app.visible.len() < 2 {
        return;
    }
    let h = app.setting_f32("filmstripHeight", 92.0).clamp(FILMSTRIP_MIN_H, FILMSTRIP_MAX_H);
    let cur = app.editor.as_ref().unwrap().idx;
    let resp = egui::Panel::bottom("strip").exact_size(h).frame(egui::Frame::new().fill(p.strip).inner_margin(egui::Margin::symmetric(12, 8))).show(root, |ui| {
        let r = ui.max_rect().expand2(vec2(12.0, 8.0));
        ui.painter().hline(r.x_range(), r.top(), Stroke::new(1.0, p.stroke_soft));
        let side = ui.available_height();
        let mut pick = None;
        egui::ScrollArea::horizontal().auto_shrink([false, false]).scroll_bar_visibility(egui::scroll_area::ScrollBarVisibility::VisibleWhenNeeded).show(ui, |ui| {
            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing.x = 6.0;
                let list = app.visible.clone();
                let fs = (h * 0.1).clamp(9.0, 16.0);
                for (slot, idx) in list.iter().copied().enumerate() {
                    let (rect, resp) = ui.allocate_exact_size(vec2(side, side), Sense::click());
                    // the open photo scrolled to the middle (scrollIntoView
                    // inline: center), once per photo
                    if idx == cur && !app.editor.as_ref().unwrap().strip_centered {
                        ui.scroll_to_rect(rect, Some(egui::Align::Center));
                        app.editor.as_mut().unwrap().strip_centered = true;
                    }
                    if !ui.is_rect_visible(rect) {
                        continue;
                    }
                    let sel = app.selected.contains(&idx);
                    let painter = ui.painter_at(rect);
                    painter.rect_filled(rect, 5.0, p.raised);
                    if let Some(t) = app.item_texture("t", idx, Kind::Thumb, GRID_TEX_LONG) {
                        crate::cover(&painter, rect, &t, 5.0);
                        if sel {
                            // .strip-item.sel img { opacity: .75 }
                            painter.rect_filled(rect, 5.0, p.raised.gamma_multiply(0.25));
                        }
                    }
                    let it = &app.lib.items[idx];
                    // .sinfo: transparent → rgba(0,0,0,.75), padding 10/5/3, mono
                    let size_g = painter.layout_no_wrap(fmt_size(it.size_bytes), FontId::monospace(fs), Color32::from_white_alpha(217));
                    let bar = Rect::from_min_max(pos2(rect.left(), rect.bottom() - (size_g.size().y + 13.0)), rect.right_bottom());
                    let mut mesh = egui::Mesh::default();
                    let (t0, t1) = (Color32::TRANSPARENT, Color32::from_black_alpha(191));
                    mesh.colored_vertex(bar.left_top(), t0);
                    mesh.colored_vertex(bar.right_top(), t0);
                    mesh.colored_vertex(bar.right_bottom(), t1);
                    mesh.colored_vertex(bar.left_bottom(), t1);
                    mesh.add_triangle(0, 1, 2);
                    mesh.add_triangle(0, 2, 3);
                    painter.add(mesh);
                    painter.galley(pos2(rect.left() + 5.0, rect.bottom() - 3.0 - size_g.size().y), size_g, Color32::from_white_alpha(217));
                    if it.rating > 0 {
                        let g = crate::widgets::spaced(ui, &"★".repeat(it.rating as usize), FontId::proportional(fs), p.accent, -1.0);
                        painter.galley(pos2(rect.right() - 5.0 - g.size().x, rect.bottom() - 3.0 - g.size().y), g, p.accent);
                    }
                    if it.is_edited() {
                        // .sedit: 6px accent dot, 1.5px dark ring, top-right 4px
                        let c = rect.right_top() + vec2(-7.0, 7.0);
                        painter.circle_filled(c, 4.5, Color32::from_black_alpha(153));
                        painter.circle_filled(c, 3.0, p.accent);
                    }
                    // .strip-item: transition outline-color .12s
                    let blue = Color32::from_rgb(0x4B, 0x9B, 0xFF);
                    let tcur = crate::anim::t(ui.ctx(), egui::Id::new(("strip-cur", idx)), idx == cur, 0.12);
                    let tsel = crate::anim::t(ui.ctx(), egui::Id::new(("strip-sel", idx)), sel, 0.12);
                    let oc = crate::anim::mix(crate::anim::fade(blue, tsel), p.accent, tcur);
                    if tcur.max(tsel) > 0.0 {
                        painter.rect_stroke(rect, 5.0, Stroke::new(2.0, oc), StrokeKind::Inside);
                    }
                    if sel {
                        // .scheck: 17px blue circle at 4,4, white check
                        let c = rect.left_top() + vec2(12.5, 12.5);
                        painter.circle_filled(c, 8.5, blue);
                        crate::widgets::paint_icon(ui, "check", Rect::from_center_size(c, vec2(10.0, 10.0)), Color32::WHITE);
                    }
                    let resp = resp.on_hover_text(format!("{} — Ctrl+click to select, Shift+click for a range, right-click to export", it.name));
                    if resp.secondary_clicked() {
                        let mut ids: Vec<usize> = if sel { app.selected.iter().copied().collect() } else { vec![idx] };
                        ids.sort();
                        app.ctx_menu = Some(crate::library_ops::Menu { at: resp.interact_pointer_pos().unwrap_or(rect.center()), kind: crate::library_ops::Ctx::Export(ids) });
                    }
                    if resp.clicked() {
                        // App.jsx Filmstrip click
                        let (shift, cmd) = ui.input(|i| (i.modifiers.shift, i.modifiers.command || i.modifiers.ctrl));
                        if shift {
                            // no anchor yet: the open photo starts the range
                            let from = app.strip_anchor.filter(|&a| a < list.len()).or_else(|| list.iter().position(|&v| v == cur)).unwrap_or(slot);
                            for s in from.min(slot)..=from.max(slot) {
                                app.selected.insert(list[s]);
                            }
                            app.strip_anchor = Some(slot);
                        } else if cmd {
                            if !app.selected.remove(&idx) {
                                app.selected.insert(idx);
                            }
                            app.strip_anchor = Some(slot);
                        } else {
                            app.strip_anchor = Some(slot);
                            pick = Some(idx);
                        }
                    }
                }
            });
        });
        if let Some(i) = pick {
            if i != cur {
                app.open_editor(i);
            }
        }
    });
    // resize handle on the strip's top edge
    let pr = resp.response.rect;
    let edge = Rect::from_center_size(pos2(pr.center().x, pr.top()), vec2(pr.width(), 6.0));
    let hdl = root.interact(edge, egui::Id::new("strip-resize"), Sense::drag());
    let c = if hdl.hovered() || hdl.dragged() { p.accent } else { p.stroke_soft };
    root.painter().rect_filled(Rect::from_center_size(edge.center(), vec2(32.0, 3.0)), 2.0, c);
    if hdl.hovered() || hdl.dragged() {
        root.ctx().set_cursor_icon(egui::CursorIcon::ResizeVertical);
    }
    if hdl.dragged() {
        let nh = (h - hdl.drag_delta().y).clamp(FILMSTRIP_MIN_H, FILMSTRIP_MAX_H);
        app.set_setting("filmstripHeight", serde_json::Value::from(nh as f64));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item() -> Item {
        serde_json::from_value(serde_json::json!({"id": "t", "path": "/nonexistent.jpg", "name": "t.jpg", "w": 6774, "h": 4492, "edits": null})).unwrap()
    }

    /// App.jsx: one history — a crop step and a color step undo in order,
    /// from any mode, and redo brings them back
    #[test]
    fn unified_undo() {
        let mut it = item();
        let mut ed = Editor::new(&it, 0);
        // crop tool: a quarter turn, then Done
        ed.begin_crop(&it);
        ed.crop.as_mut().unwrap().rotate90(1.0);
        let g = ed.crop.as_ref().unwrap().snaps.clone();
        for s in g {
            ed.dev.push(crate::develop::Snap { edits: it.edits.clone(), crop: Some(s) });
        }
        ed.crop.as_mut().unwrap().snaps.clear();
        let c = ed.crop.take().unwrap();
        c.write(&mut it);
        ed.mode = Mode::Develop;
        let turned = it.edits.clone();
        assert_eq!(turned.as_ref().unwrap()["theta"].as_f64(), Some(90.0));
        assert!(turned.as_ref().unwrap()["ch"].as_f64().unwrap() > 6000.0, "the turned frame keeps the long side: {turned:?}");
        // a color change
        ed.dev.snapshot(&it);
        let mut a = crate::develop::adjust_of(&it);
        a.exposure = 30.0;
        crate::develop::set_adjust(&mut it, &a);
        // undo: color off, crop kept
        assert!(undo_redo(&mut ed, &mut it, false));
        assert_eq!(it.edits, turned);
        // undo: back to the original
        assert!(undo_redo(&mut ed, &mut it, false));
        assert!(it.edits.is_none(), "{:?}", it.edits);
        // redo twice: the turn, then the color
        assert!(undo_redo(&mut ed, &mut it, true));
        assert_eq!(it.edits.as_ref().unwrap()["theta"].as_f64(), Some(90.0));
        assert!(undo_redo(&mut ed, &mut it, true));
        assert_eq!(crate::develop::adjust_of(&it).exposure, 30.0);
        assert!(!undo_redo(&mut ed, &mut it, true));
    }

    /// inside the crop tool, undo walks the live frame back
    #[test]
    fn undo_in_crop() {
        let it0 = item();
        let mut it = it0.clone();
        let mut ed = Editor::new(&it, 0);
        ed.begin_crop(&it);
        let start = ed.crop.as_ref().unwrap().g;
        ed.crop.as_mut().unwrap().pick_aspect("1:1");
        let snaps: Vec<_> = ed.crop.as_mut().unwrap().snaps.drain(..).collect();
        for s in snaps {
            ed.dev.push(crate::develop::Snap { edits: it.edits.clone(), crop: Some(s) });
        }
        assert_ne!(ed.crop.as_ref().unwrap().g, start);
        assert!(undo_redo(&mut ed, &mut it, false));
        assert_eq!(ed.crop.as_ref().unwrap().g, start);
        assert_eq!(ed.crop.as_ref().unwrap().aspect, "free");
        assert!(undo_redo(&mut ed, &mut it, true));
        assert_eq!(ed.crop.as_ref().unwrap().aspect, "1:1");
    }
}
