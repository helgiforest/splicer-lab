fn main() {
    let t = std::time::Instant::now();
    println!("{:?} in {:.1}s", splicer_core::neural::fetch_lama(), t.elapsed().as_secs_f32());
}
