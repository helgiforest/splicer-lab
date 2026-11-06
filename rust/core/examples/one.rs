//! usage: one <photo name> <out-prefix> — writes <prefix>_geo.png (crop/rotate
//! only) and <prefix>_rs.png (with color), for checking against the JS code
use splicer_core::cache::{cache_path, Kind};
use splicer_core::render::{render, Edits};
fn main() {
    let a: Vec<String> = std::env::args().collect();
    let lib = splicer_core::library::Library::load(&splicer_core::data_dir().join("library.json")).unwrap();
    let it = lib.items.iter().find(|i| i.name == a[1]).unwrap();
    let proxy = image::open(cache_path(Kind::Proxy, std::path::Path::new(&it.path)).unwrap()).unwrap().to_rgb8();
    let mut e = Edits::from_json(it.edits.as_ref()).unwrap();
    if let Ok(j) = std::env::var("ADJ") { e.adjust = Some(serde_json::from_str(&j).unwrap()); }
    let full = render(&proxy, it.w, it.h, Some(&e), Some(1200));
    e.adjust = None;
    let geo = render(&proxy, it.w, it.h, Some(&e), Some(1200));
    geo.save(format!("{}_geo.png", a[2])).unwrap();
    full.save(format!("{}_rs.png", a[2])).unwrap();
    println!("{} {}", full.width(), full.height());
}
