//! Renders every edited photo that has only crop/rotate/color edits from its
//! proxy and compares it with the Electron app's own baked preview.
//! usage: cargo run --release --example compare -- <out-dir>
use splicer_core::cache::{cache_path, Kind};
use splicer_core::library::Library;
use splicer_core::render::{render, Edits};

fn main() {
    let out = std::env::args().nth(1).expect("out dir");
    let lib = Library::load(&splicer_core::data_dir().join("library.json")).unwrap();
    let (mut n, mut worst) = (0, Vec::new());
    for it in &lib.items {
        let Some(ev) = &it.edits else { continue };
        if ev.get("stamp").is_some_and(|s| s.as_array().is_some_and(|a| !a.is_empty())) || ev.get("redeye").is_some() || ev.get("heal").is_some() {
            continue;
        }
        let Some(e) = Edits::from_json(Some(ev)) else { continue };
        let src = std::path::Path::new(&it.path);
        let (Some(px), Some(pv)) = (cache_path(Kind::Proxy, src), cache_path(Kind::Preview, src)) else { continue };
        if !px.exists() || !pv.exists() { continue }
        let proxy = image::open(&px).unwrap().to_rgb8();
        let theirs = image::open(&pv).unwrap().to_rgb8();
        let t0 = std::time::Instant::now();
        let mine = render(&proxy, it.w, it.h, Some(&e), Some(560));
        let ms = t0.elapsed().as_millis();
        if mine.dimensions() != theirs.dimensions() {
            println!("{} size mine {:?} theirs {:?}", it.name, mine.dimensions(), theirs.dimensions());
            continue;
        }
        let d: f64 = mine.as_raw().iter().zip(theirs.as_raw()).map(|(a, b)| (*a as f64 - *b as f64).abs()).sum::<f64>() / mine.as_raw().len() as f64;
        n += 1;
        println!("{:<28} theta {:>6.1} adjust {:<5} diff {:5.2}  {} ms", it.name, e.theta, e.adjust.is_some(), d, ms);
        worst.push((d, it.name.clone(), mine, theirs));
    }
    worst.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap());
    for (i, (d, name, mine, theirs)) in worst.iter().take(4).enumerate() {
        let (w, h) = mine.dimensions();
        let mut pair = image::RgbImage::new(w * 2 + 8, h);
        image::imageops::replace(&mut pair, mine, 0, 0);
        image::imageops::replace(&mut pair, theirs, (w + 8) as i64, 0);
        pair.save(format!("{out}/cmp{i}.png")).unwrap();
        println!("cmp{i}: {name} diff {d:.2}");
    }
    println!("{n} compared");
}
