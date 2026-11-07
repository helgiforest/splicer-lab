//! The Export dialog (src/App.jsx ExportDialog): presets, format, max file
//! size, resolution, Keep EXIF, a live size estimate for one photo, save as
//! preset — and the export itself in the background with progress.

use crate::theme::Pal;
use crate::widgets::pal;
use crate::App;
use eframe::egui::{self, vec2, Color32, FontId, RichText, Sense, Stroke};
use serde_json::{json, Value};
use splicer_core::export::{self, Format, Opts};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

pub struct Item {
    pub path: PathBuf,
    pub name: String,
    pub w: f64,
    pub h: f64,
    pub edits: Option<Value>,
}

pub struct Dialog {
    items: Vec<Item>,
    format: Format,
    target: String,
    scale: u32,
    keep_exif: bool,
    preset_name: String,
    est: Option<Arc<Mutex<Option<Result<export::Estimate, String>>>>>,
    est_key: String,
    shown: Option<Result<export::Estimate, String>>,
    calculating: bool,
}

#[derive(Default)]
pub struct Progress {
    pub done: usize,
    pub total: usize,
    pub name: String,
    pub finished: Option<(usize, usize, Option<PathBuf>)>,
    /// a preset export: its name (the result reads "name": exported n → dir)
    pub preset: Option<String>,
}

impl Dialog {
    pub fn new(items: Vec<Item>) -> Dialog {
        Dialog { items, format: Format::Jpeg, target: "2".into(), scale: 100, keep_exif: false, preset_name: String::new(), est: None, est_key: String::new(), shown: None, calculating: false }
    }
    fn opts(&self) -> Opts {
        Opts { format: self.format, target_mb: self.target.parse::<f64>().unwrap_or(0.05).max(0.05), scale: self.scale, template: "{name}".into(), keep_exif: self.keep_exif }
    }
}

pub fn items_for(app: &App, idxs: &[usize]) -> Vec<Item> {
    idxs.iter().map(|&i| {
        let it = &app.lib.items[i];
        Item { path: PathBuf::from(&it.path), name: it.name.clone(), w: it.w, h: it.h, edits: it.edits.clone() }
    }).collect()
}

/// runs an export in the background; progress lands in `app.export_progress`
pub fn run(app: &mut App, items: Vec<Item>, o: Opts, dir: Option<PathBuf>, ctx: &egui::Context) {
    let ext = if o.format == Format::Webp { "webp" } else { "jpg" };
    let (dir, file) = match dir {
        Some(d) => (Some(d), None),
        None if items.len() == 1 => {
            let it = &items[0];
            let name = export::export_name(&it.name, &it.path, it.edits.is_some(), &o.template, ext);
            let mut d = rfd::FileDialog::new().set_title("Export photo").set_file_name(&name);
            if let Some(last) = app.lib.settings.get("lastExportDir").and_then(|v| v.as_str()) {
                d = d.set_directory(last);
            }
            match d.save_file() {
                Some(f) => (None, Some(f)),
                None => return,
            }
        }
        None => match rfd::FileDialog::new().set_title("Choose export folder").pick_folder() {
            Some(d) => (Some(d), None),
            None => return,
        },
    };
    let last = file.as_ref().and_then(|f| f.parent().map(|p| p.to_path_buf())).or(dir.clone());
    if let Some(l) = &last {
        app.set_setting("lastExportDir", json!(l.to_string_lossy()));
    }
    let prog = Arc::new(Mutex::new(Progress { total: items.len(), ..Default::default() }));
    app.export_progress = Some(prog.clone());
    let ctx = ctx.clone();
    std::thread::spawn(move || {
        let (mut ok, mut failed) = (0, 0);
        for (i, it) in items.iter().enumerate() {
            {
                let mut p = prog.lock().unwrap();
                p.done = i;
                p.name = it.name.clone();
            }
            ctx.request_repaint();
            let e = splicer_core::render::Edits::from_json(it.edits.as_ref());
            match export::export_one(&it.path, &it.name, it.w, it.h, e.as_ref(), it.edits.is_some(), &o, dir.as_deref(), file.as_deref()) {
                Ok(_) => ok += 1,
                Err(_) => failed += 1,
            }
        }
        prog.lock().unwrap().finished = Some((ok, failed, last));
        ctx.request_repaint();
    });
}

fn seg(ui: &mut egui::Ui, options: &[(&str, bool)], p: Pal) -> Option<usize> {
    let mut out = None;
    let w: f32 = options.iter().map(|(l, _)| ui.painter().layout_no_wrap(l.to_string(), FontId::proportional(12.5), p.text).size().x + 22.0).sum::<f32>() + 6.0;
    let (r, _) = ui.allocate_exact_size(vec2(w, 32.0), Sense::hover());
    ui.painter().rect_filled(r, 8.0, p.raised);
    let mut x = r.left() + 3.0;
    for (i, (label, on)) in options.iter().enumerate() {
        let lw = ui.painter().layout_no_wrap(label.to_string(), FontId::proportional(12.5), p.text).size().x + 22.0;
        let br = egui::Rect::from_min_size(egui::pos2(x, r.top() + 3.0), vec2(lw, 26.0));
        let resp = ui.interact(br, ui.id().with(("seg", label)), Sense::click());
        let tt = crate::anim::seg_bg(ui, resp.id, br, 6.0, *on, resp.hovered(), p.seg_on, None);
        ui.painter().text(br.center(), egui::Align2::CENTER_CENTER, *label, crate::theme::font(12.5, if *on { crate::theme::W_SEMIBOLD } else { 400 }), crate::anim::mix(p.muted, p.text, tt));
        if resp.clicked() {
            out = Some(i);
        }
        x += lw;
    }
    out
}

fn fmt_mb(b: u64) -> String {
    format!("{:.2} MB", b as f64 / 1048576.0)
}

/// the dialog; returns false when it closed
pub fn show(app: &mut App, ctx: &egui::Context) {
    let Some(mut d) = app.export_dialog.take() else { return };
    let p = pal(&egui::Ui::new(ctx.clone(), egui::Id::new("x"), egui::UiBuilder::new()));
    let single = d.items.len() == 1;
    let mut close = false;
    let mut run_with: Option<(Opts, Option<PathBuf>)> = None;
    let mut preset_name: Option<String> = None;
    // the live estimate (one photo): recomputed when an option changes
    if single {
        let o = d.opts();
        let key = format!("{:?}|{}|{}|{}", o.format, o.target_mb, o.scale, o.keep_exif);
        if key != d.est_key {
            d.est_key = key;
            let slot = Arc::new(Mutex::new(None));
            d.est = Some(slot.clone());
            d.calculating = true;
            let it = &d.items[0];
            let (path, w, h, e, ctx2) = (it.path.clone(), it.w, it.h, splicer_core::render::Edits::from_json(it.edits.as_ref()), ctx.clone());
            std::thread::spawn(move || {
                let r = export::estimate(&path, w, h, e.as_ref(), &o);
                *slot.lock().unwrap() = Some(r);
                ctx2.request_repaint();
            });
        }
        if let Some(r) = d.est.as_ref().and_then(|s| s.lock().unwrap().take()) {
            d.shown = Some(r);
            d.calculating = false;
            d.est = None;
        }
    }
    let presets: Vec<Value> = app.lib.settings.get("exportPresets").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    // .veil rgba(5,6,8,.66); .dialog: 380px, surface, stroke, radius 14,
    // padding 22, box-shadow 0 24px 60px rgba(0,0,0,.5)
    let modal = egui::Modal::new(egui::Id::new("export-dialog")).backdrop_color(Color32::from_rgba_unmultiplied(5, 6, 8, 168)).frame(egui::Frame::NONE).show(ctx, |ui| {
        let slot = ui.painter().add(egui::Shape::Noop);
        let fr = egui::Frame::new().fill(p.surface).stroke(Stroke::new(1.0, p.stroke)).corner_radius(14.0).inner_margin(egui::Margin::same(22)).show(ui, |ui| {
        ui.set_width(380.0 - 44.0);
        ui.label(RichText::new("Export").size(16.0).family(crate::theme::family(crate::theme::W_SEMIBOLD)).color(p.text));
        ui.add_space(3.0);
        ui.label(RichText::new(if single { d.items[0].name.clone() } else { format!("{} photos selected", d.items.len()) }).size(12.0).monospace().color(p.faint));
        ui.add_space(18.0);
        let label = |ui: &mut egui::Ui, t: &str| {
            ui.label(RichText::new(t).size(11.5).color(p.muted));
            ui.add_space(4.0);
        };
        if !presets.is_empty() {
            label(ui, "Presets — one click exports straight to their folder");
            for pr in &presets {
                let name = pr.get("name").and_then(|v| v.as_str()).unwrap_or("Preset");
                let dir = pr.get("dir").and_then(|v| v.as_str()).unwrap_or("");
                let sub = format!("≤{} MB · {} · {}% → {}", pr.get("targetMB").and_then(|v| v.as_f64()).unwrap_or(2.0), pr.get("format").and_then(|v| v.as_str()).unwrap_or("jpeg").to_uppercase(), pr.get("scale").and_then(|v| v.as_u64()).unwrap_or(100), dir.rsplit('/').next().unwrap_or(dir));
                let (r, resp) = ui.allocate_exact_size(vec2(ui.available_width(), 44.0), Sense::click());
                ui.painter().rect(r, 8.0, if resp.hovered() { p.hover } else { p.raised }, Stroke::new(1.0, p.stroke), egui::StrokeKind::Inside);
                ui.painter().text(r.left_top() + vec2(12.0, 8.0), egui::Align2::LEFT_TOP, name, crate::theme::font(13.0, crate::theme::W_MEDIUM), p.text);
                ui.painter().text(r.left_bottom() + vec2(12.0, -8.0), egui::Align2::LEFT_BOTTOM, sub, FontId::proportional(11.0), p.muted);
                if resp.clicked() {
                    let o = preset_opts(pr);
                    run_with = Some((o, Some(PathBuf::from(dir))));
                    preset_name = Some(name.to_string());
                }
                ui.add_space(4.0);
            }
            ui.add_space(10.0);
        }
        label(ui, "Format");
        if let Some(i) = seg(ui, &[("JPEG", d.format == Format::Jpeg), ("WebP", d.format == Format::Webp)], p) {
            d.format = if i == 0 { Format::Jpeg } else { Format::Webp };
        }
        ui.add_space(12.0);
        label(ui, "Max file size");
        ui.horizontal(|ui| {
            ui.add(egui::TextEdit::singleline(&mut d.target).desired_width(80.0).font(FontId::monospace(13.0)));
            ui.label(RichText::new(if single { "MB" } else { "MB each" }).color(p.muted));
        });
        ui.add_space(12.0);
        label(ui, "Resolution");
        let opts: Vec<(String, bool)> = [100u32, 75, 50, 25].iter().map(|s| (format!("{s}%"), d.scale == *s)).collect();
        let o2: Vec<(&str, bool)> = opts.iter().map(|(a, b)| (a.as_str(), *b)).collect();
        if let Some(i) = seg(ui, &o2, p) {
            d.scale = [100, 75, 50, 25][i];
        }
        ui.add_space(12.0);
        ui.checkbox(&mut d.keep_exif, RichText::new("Keep EXIF").color(p.text)).on_hover_text("Adds camera, lens and date to the file");
        ui.add_space(12.0);
        // estimate
        let (r, _) = ui.allocate_exact_size(vec2(ui.available_width(), 44.0), Sense::hover());
        let warn = matches!(&d.shown, Some(Ok(e)) if e.over) && !d.calculating;
        ui.painter().rect(r, 8.0, if warn { Color32::from_rgba_unmultiplied(242, 109, 109, 25) } else { p.raised }, Stroke::new(1.0, if warn { p.danger } else { p.stroke }), egui::StrokeKind::Inside);
        // the text, sizes in <strong> (mono 600)
        let parts: Vec<(String, bool)> = if !single {
            vec![("Each photo will be compressed to stay under ".into(), false), (format!("{} MB", d.target.trim().parse::<f64>().unwrap_or(0.0)), true), (" (JPEG / WebP).".into(), false)]
        } else {
            match &d.shown {
                Some(Ok(e)) if e.over => vec![("Smallest possible at this resolution is ".into(), false), (fmt_mb(e.size), true), (" — lower the resolution to hit the target.".into(), false)],
                Some(Ok(e)) if e.maxed => vec![("Maximum quality reached: ".into(), false), (fmt_mb(e.size), true), (format!(" · quality 100 · {}×{}px — already under your limit, extra bytes wouldn't add detail.", e.w, e.h), false)],
                Some(Ok(e)) => vec![("Estimated file: ".into(), false), (fmt_mb(e.size), true), (format!(" · quality {} · {}×{}px", e.quality, e.w, e.h), false)],
                Some(Err(_)) => vec![("Estimate unavailable".into(), false)],
                None => vec![("Calculating size…".into(), false)],
            }
        };
        let dim = d.calculating && d.shown.is_some();
        let col = if dim { p.text.gamma_multiply(0.55) } else { p.text };
        let mut job = egui::text::LayoutJob::default();
        job.wrap.max_width = r.width() - 24.0 - if d.calculating { 22.0 } else { 0.0 };
        for (t, strong) in parts {
            let font = if strong { FontId::new(12.0, egui::FontFamily::Name("sfmono600".into())) } else { FontId::proportional(12.0) };
            job.append(&t, 0.0, egui::TextFormat { font_id: font, color: col, ..Default::default() });
        }
        let galley = ui.painter().layout_job(job);
        let mut x = r.left() + 12.0;
        if d.calculating {
            // .spin
            let c = egui::pos2(x + 7.0, r.center().y);
            let t = ui.input(|i| i.time) as f32;
            ui.painter().circle_stroke(c, 6.0, Stroke::new(2.0, p.stroke));
            let a0 = t * std::f32::consts::TAU / 0.7;
            let pts: Vec<egui::Pos2> = (0..=10).map(|i| { let a = a0 + i as f32 / 10.0 * std::f32::consts::FRAC_PI_2; c + vec2(a.cos(), a.sin()) * 6.0 }).collect();
            ui.painter().add(egui::Shape::line(pts, Stroke::new(2.0, p.accent)));
            ui.ctx().request_repaint();
            x += 22.0;
        }
        ui.painter().galley(egui::pos2(x, r.center().y - galley.size().y / 2.0), galley, p.text);
        ui.add_space(12.0);
        label(ui, "Save as preset");
        ui.horizontal(|ui| {
            ui.add(egui::TextEdit::singleline(&mut d.preset_name).hint_text("Preset name").desired_width(260.0));
            let ok = !d.preset_name.trim().is_empty();
            if ui.add_enabled(ok, egui::Button::new("Save…")).on_hover_text("Pick a folder and save").clicked() {
                if let Some(dir) = rfd::FileDialog::new().set_title("Choose the preset's folder").pick_folder() {
                    let o = d.opts();
                    let pr = json!({"name": d.preset_name.trim(), "format": if o.format == Format::Webp { "webp" } else { "jpeg" }, "targetMB": o.target_mb, "scale": o.scale, "template": "{name}", "keepExif": o.keep_exif, "dir": dir.to_string_lossy(), "id": uuid::Uuid::new_v4().to_string()});
                    let mut list = presets.clone();
                    list.push(pr);
                    let name = d.preset_name.trim().to_string();
                    d.preset_name.clear();
                    app.set_setting("exportPresets", Value::Array(list));
                    app.toast_lib(&format!("Preset \"{name}\" saved → {}", dir.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default()));
                }
            }
        });
        ui.add_space(18.0);
        ui.horizontal(|ui| {
            ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                if crate::widgets::primary_button(ui, None, &if single { "Export".to_string() } else { format!("Export {}", d.items.len()) }).clicked() {
                    run_with = Some((d.opts(), None));
                }
                if ui.add(egui::Button::new(RichText::new("Cancel").color(p.muted)).frame(false)).clicked() {
                    close = true;
                }
            });
        });
        });
        ui.painter().set(slot, crate::shadow::shape(ui.ctx(), fr.response.rect, 14.0, &crate::shadow::DIALOG, 1.0));
    });
    if modal.should_close() {
        close = true;
    }
    if let Some((o, dir)) = run_with {
        let items = std::mem::take(&mut d.items);
        run(app, items, o, dir, ctx);
        if let Some(pg) = &app.export_progress {
            pg.lock().unwrap().preset = preset_name;
        }
        return;
    }
    if !close {
        app.export_dialog = Some(d);
    }
}

pub fn preset_opts(pr: &Value) -> Opts {
    Opts {
        format: if pr.get("format").and_then(|v| v.as_str()) == Some("webp") { Format::Webp } else { Format::Jpeg },
        target_mb: pr.get("targetMB").and_then(|v| v.as_f64()).unwrap_or(2.0),
        scale: pr.get("scale").and_then(|v| v.as_u64()).unwrap_or(100) as u32,
        template: pr.get("template").and_then(|v| v.as_str()).unwrap_or("{name}").to_string(),
        keep_exif: pr.get("keepExif").and_then(|v| v.as_bool()).unwrap_or(false),
    }
}

/// the progress pill while an export runs, the result toast after
pub fn progress(app: &mut App, ctx: &egui::Context) {
    let Some(pr) = app.export_progress.clone() else { return };
    let p = pal(&egui::Ui::new(ctx.clone(), egui::Id::new("y"), egui::UiBuilder::new()));
    let g = pr.lock().unwrap();
    let text = match &g.finished {
        // App.jsx runPreset / runExport flashBusy texts
        Some((ok, failed, dir)) => {
            let fail = if *failed > 0 { format!(", {failed} failed") } else { String::new() };
            match &g.preset {
                Some(name) => format!("\"{name}\": exported {ok}{fail} → {}", dir.as_ref().and_then(|d| d.file_name()).map(|n| n.to_string_lossy().to_string()).unwrap_or_default()),
                None if g.total > 1 => format!("Exported {ok}{fail}"),
                None => "Photo exported".into(),
            }
        }
        None if g.name.is_empty() => if g.total > 1 { format!("Exporting {}…", g.total) } else { "Exporting…".into() },
        None => format!("Exporting {} / {} — {}…", g.done + 1, g.total, g.name),
    };
    let done = g.finished.is_some();
    drop(g);
    // .topbar-progress: centered in the 52px top bar, ≤46% wide, ellipsized
    let maxw = ctx.content_rect().width() * 0.46 - 28.0;
    egui::Area::new(egui::Id::new("export-pill")).pivot(egui::Align2::CENTER_CENTER).fixed_pos(egui::pos2(ctx.content_rect().center().x, 26.0)).order(egui::Order::Foreground).interactable(false).show(ctx, |ui| {
        egui::Frame::new().fill(p.raised).stroke(Stroke::new(1.0, p.stroke)).corner_radius(8.0).inner_margin(egui::Margin::symmetric(14, 6)).show(ui, |ui| {
            ui.set_max_width(maxw);
            ui.add(egui::Label::new(RichText::new(text).size(13.0).color(p.text)).truncate());
        });
    });
    if done {
        let t = *app.export_done_at.get_or_insert_with(std::time::Instant::now);
        if t.elapsed().as_secs_f32() > 2.6 {
            app.export_progress = None;
            app.export_done_at = None;
        } else {
            ctx.request_repaint_after(std::time::Duration::from_millis(200));
        }
    }
}
