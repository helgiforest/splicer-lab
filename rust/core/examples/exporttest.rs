use splicer_core::export::*;
fn main() {
    let a: Vec<String> = std::env::args().collect();
    let lib = splicer_core::library::Library::load(&splicer_core::data_dir().join("library.json")).unwrap();
    let it = lib.items.iter().find(|i| i.name == a[1]).unwrap();
    let e = splicer_core::render::Edits::from_json(it.edits.as_ref());
    let o = Opts { format: if a[3] == "webp" { Format::Webp } else { Format::Jpeg }, target_mb: a[4].parse().unwrap(), scale: 100, template: "{name}".into(), keep_exif: true };
    let t = std::time::Instant::now();
    let est = estimate(std::path::Path::new(&it.path), it.w, it.h, e.as_ref(), &o).unwrap();
    println!("estimate {} B q{} {}x{} over {} maxed {} in {} ms", est.size, est.quality, est.w, est.h, est.over, est.maxed, t.elapsed().as_millis());
    let t = std::time::Instant::now();
    let p = export_one(std::path::Path::new(&it.path), &it.name, it.w, it.h, e.as_ref(), it.is_edited(), &o, Some(std::path::Path::new(&a[2])), None).unwrap();
    println!("exported {} {} B in {} ms", p.display(), std::fs::metadata(&p).unwrap().len(), t.elapsed().as_millis());
}
