use splicer_core::neural::{inpaint, Engine};
fn main() {
    let (w, h) = (900usize, 900usize);
    let rgb = vec![128u8; w * h * 3];
    let mut hole = vec![0u8; w * h];
    for y in 300..600 { for x in 300..600 { hole[y * w + x] = 1; } }
    for e in [Engine::Migan, Engine::Lama].into_iter().filter(|e| std::env::var("ONLY").map_or(true, |o| format!("{e:?}") == o)) {
        let t = std::time::Instant::now();
        splicer_core::neural::warm(e);
        println!("{e:?} load: {} ms", t.elapsed().as_millis());
        for i in 0..3 {
            let t = std::time::Instant::now();
            inpaint(&rgb, &hole, w, h, e).unwrap();
            println!("{e:?} run {i}: {} ms", t.elapsed().as_millis());
        }
    }
}
