//! Typst's own fonts (Libertinus Serif, New Computer Modern, DejaVu Sans
//! Mono), packed with brotli into `$OUT_DIR/fonts.br`: each font as its
//! length (u32, little-endian) then its bytes. ~4.6 MB in the app instead of
//! the 9.7 MB typst-kit's `embedded-fonts` adds; unpacked on a Typst file's
//! first compile (lib.rs `bundled_fonts`).

fn main() {
    println!("cargo::rerun-if-changed=build.rs");
    let mut fonts = Vec::new();
    for font in typst_assets::fonts() {
        fonts.extend_from_slice(&u32::try_from(font.len()).unwrap().to_le_bytes());
        fonts.extend_from_slice(font);
    }
    let params = brotli::enc::BrotliEncoderParams {
        quality: 9,
        lgwin: 24,
        ..Default::default()
    };
    let path = std::path::Path::new(&std::env::var_os("OUT_DIR").unwrap()).join("fonts.br");
    let mut out = std::fs::File::create(path).unwrap();
    brotli::BrotliCompress(&mut fonts.as_slice(), &mut out, &params).unwrap();
}
