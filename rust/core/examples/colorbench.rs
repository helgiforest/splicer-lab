use splicer_core::color::*;
fn main() {
    let (w, h) = (2400usize, 1600usize);
    let mut buf: Vec<u8> = (0..w * h * 3).map(|i| (i * 7 % 251) as u8).collect();
    let g = compute_guides(&buf, w, h, 3, 0.6, 6000.0);
    for (name, a) in [("basic", Adjust { pv: Some(2), exposure: 30.0, temp: 20.0, ..Default::default() }), ("local", Adjust { pv: Some(2), texture: 40.0, shadows: 30.0, dehaze: 20.0, ..Default::default() })] {
        let t = std::time::Instant::now();
        for _ in 0..5 { let mut b = buf.clone(); apply_with(&mut b, w, h, 3, &a, Some(&g)); }
        println!("{name}: {:.1} ms per recolor", t.elapsed().as_secs_f64() * 1000.0 / 5.0);
    }
    let t = std::time::Instant::now(); let _ = compute_guides(&buf, w, h, 3, 0.6, 6000.0); println!("guides: {} ms", t.elapsed().as_millis());
    buf[0] = 1;
}
