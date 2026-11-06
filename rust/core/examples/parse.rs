fn main() {
    let lib = splicer_core::library::Library::load(&splicer_core::data_dir().join("library.json")).unwrap();
    for name in ["R1-05764-005A.JPG", "R1-02759-0001.JPG"] {
        let it = lib.items.iter().find(|i| i.name == name).unwrap();
        let e = it.edits.as_ref().unwrap();
        let st = e.get("stamp").map(|v| serde_json::from_value::<Vec<splicer_core::stamp::Stroke>>(v.clone()));
        let re = e.get("redeye").map(|v| serde_json::from_value::<Vec<splicer_core::stamp::RedEye>>(v.clone()));
        println!("{name}: stamp {:?}", st.map(|r| r.map(|v| v.len()).map_err(|e| e.to_string())));
        println!("{name}: redeye {:?}", re.map(|r| r.map(|v| v.len()).map_err(|e| e.to_string())));
    }
}
