//! load + save library.json to a temp file; compare semantically with the original
fn main() {
    let p = splicer_core::data_dir().join("library.json");
    let lib = splicer_core::library::Library::load(&p).unwrap();
    let out = std::env::temp_dir().join("lib_roundtrip.json");
    lib.save(&out).unwrap();
    let a: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&p).unwrap()).unwrap();
    let b: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&out).unwrap()).unwrap();
    println!("equal: {}", a == b);
    println!("sizes {} {}", std::fs::metadata(&p).unwrap().len(), std::fs::metadata(&out).unwrap().len());
}
