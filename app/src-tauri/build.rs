use std::path::Path;
use std::process::Command;

fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        // Drop the Mach-O dyld export trie (~6.7 MB of internal Rust symbols)
        // from the app executable; `strip = true` strips LC_SYMTAB only.
        println!("cargo:rustc-link-arg-bin=orchid-app=-Wl,-exported_symbol,_main");
        build_translator();
    }
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("linux") {
        // WebKitGTK is to call Orchid's (`refresh_linux.rs`), not libdrm's.
        for arg in ["-u,drmWaitVBlank", "--export-dynamic-symbol=drmWaitVBlank"] {
            println!("cargo:rustc-link-arg-bin=orchid-app=-Wl,{arg}");
        }
    }
    tauri_build::build()
}

/// Compile `language/translate.swift` to where tauri.macos.conf.json's
/// `externalBin` looks for it, so it goes in the app beside Orchid. Only when
/// it's older than its source. Without a Swift toolchain that has macOS 26's
/// translator, a stand-in that ends at once goes there: words are then looked
/// up without a translation.
fn build_translator() {
    const SOURCE: &str = "language/translate.swift";
    println!("cargo:rerun-if-changed={SOURCE}");
    let target = std::env::var("TARGET").expect("set by Cargo");
    let out = format!("../../target/translate/orchid-translate-{target}");
    let modified = |path: &str| std::fs::metadata(path).and_then(|m| m.modified()).ok();
    if Path::new(&out).exists() && modified(&out) >= modified(SOURCE) {
        return;
    }
    std::fs::create_dir_all("../../target/translate").expect("target/translate can be made");
    let arch = if target.starts_with("aarch64") {
        "arm64"
    } else {
        "x86_64"
    };
    // Written beside it and moved in: another build may be reading it.
    let new = format!("{out}.{}", std::process::id());
    let built = Command::new("xcrun")
        .args(["swiftc", "-O", "-parse-as-library", "-swift-version", "5"])
        .args([
            "-target",
            &format!("{arch}-apple-macos26.0"),
            SOURCE,
            "-o",
            &new,
        ])
        .status()
        .is_ok_and(|s| s.success());
    if !built {
        println!(
            "cargo:warning=no Swift toolchain with macOS 26's translator: Orchid is built without translations"
        );
        std::fs::write(&new, "#!/bin/sh\nexit 1\n").expect("target/translate can be written");
        let _ = Command::new("chmod").args(["+x", &new]).status();
    }
    std::fs::rename(&new, &out).expect("target/translate can be written");
}
