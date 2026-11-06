fn main() {
    let p = std::env::args().nth(1).unwrap();
    let img = image::open(&p).unwrap().to_rgb8();
    let img = image::imageops::thumbnail(&img, 2400, 1600);
    let (w, h) = (img.width() as usize, img.height() as usize);
    for _ in 0..3 {
        let t = std::time::Instant::now();
        let g = splicer_core::color::compute_guides(&img, w, h, 3, 2400.0 / 5444.0, 6569.0);
        println!("{:.1} ms {} {:x}", t.elapsed().as_secs_f64() * 1e3, g.airlight, md5::compute(&g.data));
    }
}
