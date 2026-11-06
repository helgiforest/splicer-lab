//! usage: stampcmp <photo name> <out-prefix> [only-mode]
//! writes <prefix>_in.png (the decoded proxy), <prefix>_stamp.json (strokes
//! scaled to it) and <prefix>_rs.png (strokes applied by this crate)
use splicer_core::cache::{cache_path, Kind};
use splicer_core::stamp::{apply, Stroke};
fn main() {
    let a: Vec<String> = std::env::args().collect();
    let lib = splicer_core::library::Library::load(&splicer_core::data_dir().join("library.json")).unwrap();
    let it = lib.items.iter().find(|i| i.name == a[1]).unwrap();
    let mut img = image::open(cache_path(Kind::Proxy, std::path::Path::new(&it.path)).unwrap()).unwrap().to_rgb8();
    let k = img.width() as f64 / it.w;
    let ev = it.edits.as_ref().unwrap();
    let raw = ev.get("stamp").or(ev.get("heal")).unwrap().as_array().unwrap().clone();
    let raw: Vec<serde_json::Value> = raw.into_iter().filter(|s| a.get(3).is_none_or(|m| s.get("mode").and_then(|v| v.as_str()).unwrap_or("clone") == m)).collect();
    let strokes: Vec<Stroke> = raw.iter().map(|s| serde_json::from_value::<Stroke>(s.clone()).unwrap().scaled(k)).collect();
    // the scaled strokes as JSON for the JS side (same numbers, bit for bit)
    let js: Vec<serde_json::Value> = raw.iter().map(|s| {
        let mut s = s.clone();
        let o = s.as_object_mut().unwrap();
        for f in ["radius", "dx", "dy"] { if let Some(v) = o.get(f).and_then(|v| v.as_f64()) { o.insert(f.into(), (v * k).into()); } }
        if let Some(p) = o.get_mut("points").and_then(|v| v.as_array_mut()) {
            for q in p { let q = q.as_object_mut().unwrap(); for f in ["x", "y", "dx", "dy"] { if let Some(v) = q.get(f).and_then(|v| v.as_f64()) { q.insert(f.into(), (v * k).into()); } } }
        }
        s
    }).collect();
    std::fs::write(format!("{}_stamp.json", a[2]), serde_json::to_string(&js).unwrap()).unwrap();
    img.save(format!("{}_in.png", a[2])).unwrap();
    let (w, h) = (img.width() as usize, img.height() as usize);
    splicer_core::remove::set_ai_mode(splicer_core::remove::AiMode::from_setting(std::env::var("AI").ok().as_deref()));
    let t0 = std::time::Instant::now();
    apply(&mut img, w, h, 3, &strokes);
    println!("{} strokes, {} ms", strokes.len(), t0.elapsed().as_millis());
    img.save(format!("{}_rs.png", a[2])).unwrap();
}
