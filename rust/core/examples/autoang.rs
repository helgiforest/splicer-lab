fn main() {
    let lib = splicer_core::library::Library::load(&splicer_core::data_dir().join("library.json")).unwrap();
    for name in std::env::args().skip(1) {
        let it = lib.items.iter().find(|i| i.name == name).unwrap();
        let t = std::time::Instant::now();
        let a = splicer_core::straighten::auto_angle_for(std::path::Path::new(&it.path), 0);
        println!("{name} {a:?} {} ms", t.elapsed().as_millis());
    }
}
