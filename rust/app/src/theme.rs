//! The Electron app's design tokens (src/App.jsx `:root` and `.app.light`),
//! both themes, and the system font (SF Pro on macOS, like -apple-system).

use eframe::egui::{self, Color32, CornerRadius, FontData, FontDefinitions, FontFamily, Stroke, Visuals};
use std::sync::Arc;

#[derive(Clone, Copy, Debug)]
pub struct Pal {
    pub dark: bool,
    pub bg: Color32,
    pub surface: Color32,
    pub raised: Color32,
    pub stroke: Color32,
    pub stroke_soft: Color32,
    pub text: Color32,
    pub muted: Color32,
    pub faint: Color32,
    pub accent: Color32,
    pub accent_ink: Color32,
    pub accent_text: Color32,
    pub accent_soft: Color32,
    pub danger: Color32,
    pub hover: Color32,
    pub seg_on: Color32,
    pub strip: Color32,
    pub canvas: Color32,
    pub glass: Color32,
    pub glass_stroke: Color32,
    pub glass_hover: Color32,
    pub glass_hi: Color32,
    pub track: Color32,
    pub thumb: Color32,
    pub thumb_ring: Color32,
    pub tip_bg: Color32,
    pub kbd_bg: Color32,
    pub kbd_stroke: Color32,
    pub tip_text: Color32,
}

const fn rgb(v: u32) -> Color32 {
    Color32::from_rgb((v >> 16) as u8, (v >> 8) as u8, v as u8)
}
const fn rgba(r: u8, g: u8, b: u8, a: f32) -> Color32 {
    let a8 = (a * 255.0) as u8;
    // premultiplied
    Color32::from_rgba_premultiplied((r as u32 * a8 as u32 / 255) as u8, (g as u32 * a8 as u32 / 255) as u8, (b as u32 * a8 as u32 / 255) as u8, a8)
}

pub const DARK: Pal = Pal {
    dark: true,
    bg: rgb(0x0B0C0F),
    surface: rgb(0x14161B),
    raised: rgb(0x1C1F26),
    stroke: rgb(0x2A2E37),
    stroke_soft: rgb(0x22252d),
    text: rgb(0xE9EBEF),
    muted: rgb(0x8B909C),
    faint: rgb(0x5B606C),
    accent: rgb(0xF3C34F),
    accent_ink: rgb(0x241A03),
    accent_text: rgb(0xF3C34F),
    accent_soft: rgba(243, 195, 79, 0.14),
    danger: rgb(0xF26D6D),
    hover: rgb(0x232733),
    seg_on: rgb(0x262b36),
    strip: rgb(0x101217),
    canvas: rgb(0x08090B),
    glass: rgba(27, 30, 37, 0.72),
    glass_stroke: rgba(255, 255, 255, 0.09),
    glass_hover: rgba(255, 255, 255, 0.07),
    glass_hi: rgba(255, 255, 255, 0.06),
    track: rgb(0x2B2F39),
    thumb: rgb(0xF4F5F7),
    thumb_ring: rgba(0, 0, 0, 0.35),
    tip_bg: rgb(0x2A2E38),
    kbd_bg: rgba(255, 255, 255, 0.07),
    kbd_stroke: rgba(255, 255, 255, 0.12),
    tip_text: rgb(0xF2F3F5),
};

pub const LIGHT: Pal = Pal {
    dark: false,
    bg: rgb(0xF2F2F5),
    surface: rgb(0xFFFFFF),
    raised: rgb(0xEBECEF),
    stroke: rgb(0xD6D9E0),
    stroke_soft: rgb(0xE5E7EC),
    text: rgb(0x1C1E24),
    muted: rgb(0x5C6270),
    faint: rgb(0x979DA9),
    accent: rgb(0xE0A21F),
    accent_ink: rgb(0x241A03),
    accent_text: rgb(0x9A6500),
    accent_soft: rgba(224, 162, 31, 0.16),
    danger: rgb(0xD64545),
    hover: rgb(0xE2E4E9),
    seg_on: rgb(0xFFFFFF),
    strip: rgb(0xE9EAEE),
    canvas: rgb(0xE2E3E8),
    glass: rgba(255, 255, 255, 0.78),
    glass_stroke: rgba(18, 20, 26, 0.09),
    glass_hover: rgba(18, 20, 26, 0.06),
    glass_hi: rgba(255, 255, 255, 0.9),
    track: rgb(0xDDE0E6),
    thumb: rgb(0xFFFFFF),
    thumb_ring: rgba(18, 20, 26, 0.22),
    tip_bg: rgb(0x1F2128),
    kbd_bg: rgba(18, 20, 26, 0.06),
    kbd_stroke: rgba(18, 20, 26, 0.14),
    tip_text: rgb(0xF4F5F7),
};

pub fn pal(ctx: &egui::Context) -> Pal {
    ctx.data(|d| d.get_temp::<bool>(egui::Id::new("theme-light"))).map_or(DARK, |l| if l { LIGHT } else { DARK })
}

pub fn set(ctx: &egui::Context, light: bool) {
    ctx.data_mut(|d| d.insert_temp(egui::Id::new("theme-light"), light));
    let p = pal(ctx);
    let mut v = if light { Visuals::light() } else { Visuals::dark() };
    v.panel_fill = p.bg;
    v.window_fill = p.surface;
    v.extreme_bg_color = p.canvas;
    v.faint_bg_color = p.surface;
    v.override_text_color = Some(p.text);
    v.selection.bg_fill = p.accent_soft;
    v.selection.stroke = Stroke::new(1.0, p.accent);
    v.hyperlink_color = p.accent;
    let r = CornerRadius::same(7);
    for w in [&mut v.widgets.inactive, &mut v.widgets.hovered, &mut v.widgets.active, &mut v.widgets.noninteractive, &mut v.widgets.open] {
        w.corner_radius = r;
    }
    v.widgets.inactive.weak_bg_fill = p.raised;
    v.widgets.inactive.bg_fill = p.raised;
    v.widgets.inactive.bg_stroke = Stroke::new(1.0, p.stroke);
    v.widgets.hovered.weak_bg_fill = p.hover;
    v.widgets.hovered.bg_fill = p.hover;
    v.widgets.noninteractive.bg_stroke = Stroke::new(1.0, p.stroke_soft);
    v.window_stroke = Stroke::new(1.0, p.stroke);
    // .tip-bubble: raised, 1px stroke, radius 6, a soft drop shadow
    v.window_fill = p.raised;
    v.menu_corner_radius = CornerRadius::same(6);
    v.popup_shadow = egui::epaint::Shadow { offset: [0, 4], blur: 14, spread: 0, color: Color32::from_black_alpha(89) };
    ctx.set_visuals(v);
    ctx.global_style_mut(|s| {
        // Tip: a steady 1 s hold, every time (no grace, no stillness needed)
        s.interaction.tooltip_delay = 1.0;
        s.interaction.tooltip_grace_time = 0.0;
        s.interaction.show_tooltips_only_when_still = false;
        s.spacing.menu_margin = egui::Margin::symmetric(9, 5);
        // Chromium's inner scrollers (sidebar, grid, panels) stop dead at
        // the edge — no iOS-style rubber-band bounce
        s.spacing.scroll.kinetic.rubber_band = false;
        s.text_styles.insert(egui::TextStyle::Body, egui::FontId::proportional(12.0));
    });
}

/// SF Pro / SF Mono from the system when present (what -apple-system and
/// ui-monospace resolve to on macOS), egui's own fonts as fallback
/// font-weight steps the Electron CSS uses (400 = the plain family)
pub const W_MEDIUM: u16 = 500;
pub const W_550: u16 = 550;
pub const W_SEMIBOLD: u16 = 600;
pub const W_650: u16 = 650;
pub const W_BOLD: u16 = 700;
const WEIGHTS: [u16; 5] = [W_MEDIUM, W_550, W_SEMIBOLD, W_650, W_BOLD];

/// the font family for a CSS weight (for RichText)
pub fn family(weight: u16) -> FontFamily {
    if weight <= 400 { FontFamily::Proportional } else { FontFamily::Name(format!("sf{weight}").into()) }
}

/// `-apple-system` at a CSS weight (400 = Proportional)
pub fn font(size: f32, weight: u16) -> egui::FontId {
    if weight <= 400 {
        egui::FontId::proportional(size)
    } else {
        egui::FontId::new(size, FontFamily::Name(format!("sf{weight}").into()))
    }
}
/// `ui-monospace` (SF Mono) at a CSS weight
pub fn mono(size: f32, weight: u16) -> egui::FontId {
    if weight <= 400 {
        egui::FontId::monospace(size)
    } else {
        egui::FontId::new(size, FontFamily::Name(format!("sfmono{weight}").into()))
    }
}

/// SF Pro and SF Mono as Chromium draws `-apple-system`/`ui-monospace` on
/// macOS: the variable fonts at the TEXT optical size (opsz 17 — the file's
/// default is the Display cut, 28, narrower and tighter at UI sizes) and
/// the CSS weights, not the files' default instances (SF Mono's is 294)
pub fn fonts(ctx: &egui::Context) {
    use egui::epaint::text::{FontTweak, VariationCoords};
    let mut f = FontDefinitions::default();
    let sf = std::fs::read("/System/Library/Fonts/SFNS.ttf").ok().map(Arc::new);
    let mono = std::fs::read("/System/Library/Fonts/SFNSMono.ttf").ok().map(Arc::new);
    let face = |bytes: &Arc<Vec<u8>>, coords: VariationCoords| {
        Arc::new(FontData::from_owned((**bytes).clone()).tweak(FontTweak { coords, ..Default::default() }))
    };
    if let Some(b) = &sf {
        for w in std::iter::once(400u16).chain(WEIGHTS) {
            let name = if w == 400 { "sf".to_string() } else { format!("sf{w}") };
            f.font_data.insert(name.clone(), face(b, VariationCoords::new([("opsz", 17.0), ("wght", w as f32)])));
            let fam = if w == 400 { FontFamily::Proportional } else { FontFamily::Name(name.clone().into()) };
            let list = f.families.entry(fam).or_default();
            list.insert(0, name);
            // glyphs SF lacks (★ ✕ …) from egui's own fonts
            for fb in ["Ubuntu-Light", "NotoEmoji-Regular", "emoji-icon-font"] {
                if f.font_data.contains_key(fb) && !list.iter().any(|n| n == fb) {
                    list.push(fb.into());
                }
            }
        }
    }
    if let Some(b) = &mono {
        for w in std::iter::once(400u16).chain(WEIGHTS) {
            let name = if w == 400 { "sfmono".to_string() } else { format!("sfmono{w}") };
            f.font_data.insert(name.clone(), face(b, VariationCoords::new([("wght", w as f32)])));
            let fam = if w == 400 { FontFamily::Monospace } else { FontFamily::Name(name.clone().into()) };
            let list = f.families.entry(fam).or_default();
            list.insert(0, name);
            for fb in ["Hack", "Ubuntu-Light", "NotoEmoji-Regular"] {
                if f.font_data.contains_key(fb) && !list.iter().any(|n| n == fb) {
                    list.push(fb.into());
                }
            }
        }
    }
    ctx.set_fonts(f);
}
