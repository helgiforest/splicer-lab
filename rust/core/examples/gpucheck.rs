//! CPU reference for the GPU shader: the display base (2400) of a photo,
//! colored by core::color with guides → out.png
fn main() {
    let a: Vec<String> = std::env::args().collect();
    let lib = splicer_core::library::Library::load(&splicer_core::data_dir().join("library.json")).unwrap();
    let it = lib.items.iter().find(|i| i.name == a[1]).unwrap();
    let adjust: splicer_core::color::Adjust = serde_json::from_str(&a[2]).unwrap();
    let orig = splicer_core::cache::decode_oriented(std::path::Path::new(&it.path)).unwrap().to_rgb8();
    let mut img = splicer_core::render::geometry(&orig, it.w, it.h, None, Some(2400));
    let (w, h) = (img.width() as usize, img.height() as usize);
    let g = splicer_core::color::compute_guides(&img, w, h, 3, w as f64 / it.w, it.w.hypot(it.h));
    splicer_core::color::apply_with(&mut img, w, h, 3, &adjust, Some(&g));
    img.save(&a[3]).unwrap();
}
