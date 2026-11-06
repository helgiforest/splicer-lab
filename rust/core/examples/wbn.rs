fn main() {
    for rgb in [[200.0, 180.0, 150.0], [90.0, 110.0, 140.0], [128.0, 140.0, 120.0]] {
        for pv in [1, 2] {
            let (t, n) = splicer_core::color::neutralize_white_balance(rgb, pv);
            println!("{rgb:?} pv{pv}: {t:.6} {n:.6}");
        }
    }
}
