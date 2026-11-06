//! ONNX Runtime's prebuilt static library calls `__isPlatformVersionAtLeast`
//! (Objective-C `@available` in its CoreML provider), which lives in clang's
//! runtime — and rustc links with -nodefaultlibs, so add it explicitly.
fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        if let Ok(out) = std::process::Command::new("clang").arg("--print-resource-dir").output() {
            let dir = String::from_utf8_lossy(&out.stdout).trim().to_string();
            println!("cargo:rustc-link-search=native={dir}/lib/darwin");
            println!("cargo:rustc-link-lib=static=clang_rt.osx");
        }
    }
}
