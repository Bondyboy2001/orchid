//! Render, generously crop, losslessly optimize, and save PDF figures as
//! vault PNG attachments for `/textbook` cleanup.

use std::io::Cursor;
use std::path::Path;

use orchid_core::Vault;
use percent_encoding::{AsciiSet, CONTROLS, utf8_percent_encode};
use serde_json::{Value, json};

use super::{discover_companion_pdf, resolve_vault_note};

const DEFAULT_WIDTH: usize = 1600;
const MIN_WIDTH: usize = 600;
const MAX_WIDTH: usize = 3000;
const MAX_REPLY_IMAGE_BYTES: usize = 6 * 1024 * 1024;
const WHITE_THRESHOLD: u8 = 250;
const MIN_PAD_PX: usize = 24;
const PAD_FRACTION: f64 = 0.03;

/// Percent-encode characters that break CommonMark inline image destinations.
const MD_DEST_ENCODE: &AsciiSet = &CONTROLS
    .add(b' ')
    .add(b'<')
    .add(b'>')
    .add(b'#')
    .add(b'(')
    .add(b')')
    .add(b'%');

pub(crate) struct ExtractRequest<'a> {
    pub note_path: &'a str,
    pub pdf_path: Option<&'a str>,
    pub page: usize,
    pub figure: Option<&'a str>,
    pub crop: Option<&'a Value>,
    pub width: Option<usize>,
    pub preview_only: bool,
}

pub(crate) struct ExtractedFigure {
    pub metadata: Value,
    /// PNG bytes returned inline to vision-capable agents (omitted if oversized).
    pub preview_png: Option<Vec<u8>>,
}

struct RgbaImage {
    width: usize,
    height: usize,
    pixels: Vec<u8>,
}

fn sanitize_slug(label: &str) -> String {
    let mut out = String::new();
    for ch in label.trim().chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_') {
            out.push(ch);
        } else if (ch.is_whitespace() || ch == '/') && !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
    }
    let trimmed = out.trim_matches(|c| c == '-' || c == '.');
    if trimmed.is_empty() {
        "fig".to_owned()
    } else {
        trimmed.chars().take(48).collect()
    }
}

fn parse_crop(raw: Option<&Value>) -> Result<Option<[f64; 4]>, String> {
    let Some(val) = raw else {
        return Ok(None);
    };
    if val.is_null() {
        return Ok(None);
    }
    let arr = val
        .as_array()
        .ok_or("`crop` must be [x0, y0, x1, y1] normalized in 0..=1.")?;
    if arr.len() != 4 {
        return Err("`crop` must have exactly 4 numbers: [x0, y0, x1, y1].".into());
    }
    let mut box_ = [0.0f64; 4];
    for (slot, item) in box_.iter_mut().zip(arr) {
        let v = item
            .as_f64()
            .filter(|n| n.is_finite())
            .ok_or("`crop` coordinates must be finite numbers.")?;
        *slot = v;
    }
    let [x0, y0, x1, y1] = box_;
    if x0 < 0.0 || y0 < 0.0 || x1 > 1.0 || y1 > 1.0 || x1 <= x0 || y1 <= y0 {
        return Err("`crop` must satisfy 0 <= x0 < x1 <= 1 and 0 <= y0 < y1 <= 1.".into());
    }
    if (x1 - x0) < 0.02 || (y1 - y0) < 0.02 {
        return Err("`crop` region is too small; include the whole figure.".into());
    }
    Ok(Some(box_))
}

fn decode_png_rgba(bytes: &[u8]) -> Result<RgbaImage, String> {
    let mut decoder = png::Decoder::new(Cursor::new(bytes));
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = decoder
        .read_info()
        .map_err(|e| format!("Failed to decode rendered page PNG: {e}"))?;
    let buf_size = reader
        .output_buffer_size()
        .ok_or("Rendered page PNG buffer size overflowed.")?;
    let mut buf = vec![0u8; buf_size];
    let info = reader
        .next_frame(&mut buf)
        .map_err(|e| format!("Failed to read rendered page pixels: {e}"))?;
    let src = &buf[..info.buffer_size()];
    let width = info.width as usize;
    let height = info.height as usize;
    let count = width
        .checked_mul(height)
        .ok_or("Rendered page dimensions overflowed.")?;
    let pixels = match info.color_type {
        png::ColorType::Rgba => src.to_vec(),
        png::ColorType::Rgb => {
            let mut out = Vec::with_capacity(count * 4);
            for chunk in src.as_chunks::<3>().0 {
                out.extend_from_slice(&[chunk[0], chunk[1], chunk[2], 255]);
            }
            out
        }
        png::ColorType::Grayscale => {
            let mut out = Vec::with_capacity(count * 4);
            for &g in src {
                out.extend_from_slice(&[g, g, g, 255]);
            }
            out
        }
        png::ColorType::GrayscaleAlpha => {
            let mut out = Vec::with_capacity(count * 4);
            for chunk in src.as_chunks::<2>().0 {
                out.extend_from_slice(&[chunk[0], chunk[0], chunk[0], chunk[1]]);
            }
            out
        }
        png::ColorType::Indexed => {
            return Err("Unexpected indexed PNG from renderer.".into());
        }
    };
    Ok(RgbaImage {
        width,
        height,
        pixels,
    })
}

fn is_ink(r: u8, g: u8, b: u8, a: u8) -> bool {
    a > 12 && (r < WHITE_THRESHOLD || g < WHITE_THRESHOLD || b < WHITE_THRESHOLD)
}

/// Crop conservatively: pad any requested `crop` box so edges aren't clipped,
/// then trim only excess outer near-white margin while keeping generous padding
/// around all detected ink pixels.
fn crop_and_trim(
    img: &RgbaImage,
    crop: Option<[f64; 4]>,
    allow_blank: bool,
) -> Result<(RgbaImage, [f64; 4], bool), String> {
    let w = img.width;
    let h = img.height;
    let (mut rx0, mut ry0, mut rx1, mut ry1) = if let Some([cx0, cy0, cx1, cy1]) = crop {
        let pad_x = ((w as f64) * PAD_FRACTION).round().max(MIN_PAD_PX as f64) as usize;
        let pad_y = ((h as f64) * PAD_FRACTION).round().max(MIN_PAD_PX as f64) as usize;
        let x0 = ((cx0 * w as f64).floor() as usize).saturating_sub(pad_x);
        let y0 = ((cy0 * h as f64).floor() as usize).saturating_sub(pad_y);
        let x1 = (((cx1 * w as f64).ceil() as usize) + pad_x).min(w);
        let y1 = (((cy1 * h as f64).ceil() as usize) + pad_y).min(h);
        (x0, y0, x1.max(x0 + 1).min(w), y1.max(y0 + 1).min(h))
    } else {
        (0, 0, w, h)
    };

    let mut min_x = rx1;
    let mut min_y = ry1;
    let mut max_x = rx0;
    let mut max_y = ry0;
    let mut found_ink = false;
    for y in ry0..ry1 {
        let row_start = y * w * 4;
        for x in rx0..rx1 {
            let i = row_start + x * 4;
            if is_ink(
                img.pixels[i],
                img.pixels[i + 1],
                img.pixels[i + 2],
                img.pixels[i + 3],
            ) {
                found_ink = true;
                if x < min_x {
                    min_x = x;
                }
                if y < min_y {
                    min_y = y;
                }
                if x + 1 > max_x {
                    max_x = x + 1;
                }
                if y + 1 > max_y {
                    max_y = y + 1;
                }
            }
        }
    }

    let trimmed = if found_ink {
        let box_side = (rx1 - rx0).min(ry1 - ry0);
        let margin = ((box_side as f64) * PAD_FRACTION)
            .round()
            .max(MIN_PAD_PX as f64) as usize;
        let nx0 = min_x.saturating_sub(margin).max(rx0);
        let ny0 = min_y.saturating_sub(margin).max(ry0);
        let nx1 = (max_x + margin).min(rx1);
        let ny1 = (max_y + margin).min(ry1);
        let changed = nx0 > rx0 || ny0 > ry0 || nx1 < rx1 || ny1 < ry1;
        rx0 = nx0;
        ry0 = ny0;
        rx1 = nx1;
        ry1 = ny1;
        changed
    } else {
        if !allow_blank {
            return Err(
                "Selected region appears blank (no figure pixels found). Widen `crop` or check the page number."
                    .into(),
            );
        }
        false
    };

    let out_w = rx1 - rx0;
    let out_h = ry1 - ry0;
    let mut out = Vec::with_capacity(out_w * out_h * 4);
    for y in ry0..ry1 {
        let start = (y * w + rx0) * 4;
        let end = start + out_w * 4;
        out.extend_from_slice(&img.pixels[start..end]);
    }
    let applied = [
        rx0 as f64 / w as f64,
        ry0 as f64 / h as f64,
        rx1 as f64 / w as f64,
        ry1 as f64 / h as f64,
    ];
    Ok((
        RgbaImage {
            width: out_w,
            height: out_h,
            pixels: out,
        },
        applied,
        trimmed,
    ))
}

/// Losslessly encode as Grayscale, RGB, or RGBA (picking the smallest format
/// that preserves every pixel identically). `High` made files 4–5% smaller
/// for 8x the time, most of each call.
fn encode_optimized_png(img: &RgbaImage) -> Result<(Vec<u8>, &'static str), String> {
    let mut opaque = true;
    let mut gray = true;
    for p in img.pixels.as_chunks::<4>().0 {
        if p[3] != 255 {
            opaque = false;
            gray = false;
            break;
        }
        if p[0] != p[1] || p[1] != p[2] {
            gray = false;
        }
    }

    let mut out = Vec::with_capacity((img.width * img.height) / 4);
    let mut enc = png::Encoder::new(&mut out, img.width as u32, img.height as u32);
    enc.set_depth(png::BitDepth::Eight);
    enc.set_compression(png::Compression::Balanced);
    enc.set_filter(png::Filter::Adaptive);

    let mode = if gray {
        enc.set_color(png::ColorType::Grayscale);
        let mut data = Vec::with_capacity(img.width * img.height);
        for p in img.pixels.as_chunks::<4>().0 {
            data.push(p[0]);
        }
        let mut writer = enc
            .write_header()
            .map_err(|e| format!("Failed to write PNG header: {e}"))?;
        writer
            .write_image_data(&data)
            .map_err(|e| format!("Failed to encode grayscale PNG: {e}"))?;
        "grayscale"
    } else if opaque {
        enc.set_color(png::ColorType::Rgb);
        let mut data = Vec::with_capacity(img.width * img.height * 3);
        for p in img.pixels.as_chunks::<4>().0 {
            data.extend_from_slice(&p[..3]);
        }
        let mut writer = enc
            .write_header()
            .map_err(|e| format!("Failed to write PNG header: {e}"))?;
        writer
            .write_image_data(&data)
            .map_err(|e| format!("Failed to encode RGB PNG: {e}"))?;
        "rgb"
    } else {
        enc.set_color(png::ColorType::Rgba);
        let mut writer = enc
            .write_header()
            .map_err(|e| format!("Failed to write PNG header: {e}"))?;
        writer
            .write_image_data(&img.pixels)
            .map_err(|e| format!("Failed to encode RGBA PNG: {e}"))?;
        "rgba"
    };

    Ok((out, mode))
}

fn format_markdown_link(note_rel_attachment: &str, alt: &str) -> String {
    let encoded = note_rel_attachment
        .split('/')
        .map(|seg| utf8_percent_encode(seg, MD_DEST_ENCODE).to_string())
        .collect::<Vec<_>>()
        .join("/");
    format!("![{alt}]({encoded})")
}

fn note_relative_attachment_dir(note_path: &str) -> Result<(String, String), String> {
    let path = Path::new(note_path);
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .ok_or("Note path has no file stem.")?;
    let parent = path
        .parent()
        .and_then(|p| p.to_str())
        .unwrap_or("")
        .trim_end_matches('/');
    let rel_dir = format!(".attachments/{stem}");
    let vault_dir = if parent.is_empty() {
        rel_dir.clone()
    } else {
        format!("{parent}/{rel_dir}")
    };
    Ok((rel_dir, vault_dir))
}

fn save_note_attachment(
    root: &Path,
    note: &Path,
    rel_dir: &str,
    vault_dir: &str,
    filename: &str,
    bytes: &[u8],
) -> Result<(String, String), String> {
    let canon_root = root
        .canonicalize()
        .map_err(|e| format!("Failed to resolve vault root: {e}"))?;
    let note_dir = note.parent().unwrap_or(root);
    let target_dir = note_dir.join(rel_dir);
    std::fs::create_dir_all(&target_dir)
        .map_err(|e| format!("Failed to create figure attachment folder: {e}"))?;
    let canon_dir = target_dir
        .canonicalize()
        .map_err(|e| format!("Failed to resolve figure attachment folder: {e}"))?;
    if !canon_dir.starts_with(&canon_root) {
        return Err("Figure attachment folder escapes the vault.".into());
    }
    let stem = Path::new(filename)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("figure");
    let ext = Path::new(filename)
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("png");
    let mut candidate_name = filename.to_owned();
    let mut n = 1usize;
    while canon_dir.join(&candidate_name).exists() {
        candidate_name = format!("{stem}-{n}.{ext}");
        n += 1;
    }
    let target_file = canon_dir.join(&candidate_name);
    std::fs::write(&target_file, bytes)
        .map_err(|e| format!("Failed to save figure attachment: {e}"))?;
    Ok((
        format!("{vault_dir}/{candidate_name}"),
        format!("{rel_dir}/{candidate_name}"),
    ))
}

pub(crate) fn extract_figure(
    vault: &Vault,
    req: ExtractRequest<'_>,
) -> Result<ExtractedFigure, String> {
    let ExtractRequest {
        note_path,
        pdf_path,
        page,
        figure,
        crop: crop_raw,
        width: width_raw,
        preview_only,
    } = req;
    let (root, note) = resolve_vault_note(vault.root(), note_path)?;
    let (pdf, info) = discover_companion_pdf(&root, &note, pdf_path);
    let pdf_file = pdf.ok_or("No matching companion PDF found. Pass `pdf_path` explicitly.")?;
    let total_pages = info["pages"]
        .as_u64()
        .ok_or("Cannot determine PDF page count.")? as usize;
    if page == 0 || page > total_pages {
        return Err(format!(
            "Page {page} is out of range (PDF has {total_pages} pages)."
        ));
    }
    let crop = parse_crop(crop_raw)?;
    let width = width_raw
        .unwrap_or(DEFAULT_WIDTH)
        .clamp(MIN_WIDTH, MAX_WIDTH);

    let raw_png = crate::pdf_kit::pdf_page_png(&pdf_file, page, width).ok_or_else(|| {
        format!("Could not render page {page} of PDF (page rendering unavailable on this platform or file).")
    })?;
    let decoded = decode_png_rgba(&raw_png)?;
    let (cropped, applied_crop, trimmed) = crop_and_trim(&decoded, crop, preview_only)?;
    let (png_bytes, color_mode) = encode_optimized_png(&cropped)?;

    let (saved_vault_path, note_rel_path, markdown) = if preview_only {
        (None, None, None)
    } else {
        let (rel_dir, vault_dir) = note_relative_attachment_dir(note_path)?;
        let filename = match figure.map(str::trim).filter(|s| !s.is_empty()) {
            Some(label) => format!("p{page}-fig{}.png", sanitize_slug(label)),
            None => format!("p{page}-page.png"),
        };
        let (actual_vault_path, rel_path) =
            save_note_attachment(&root, &note, &rel_dir, &vault_dir, &filename, &png_bytes)?;
        let alt = match figure.map(str::trim).filter(|s| !s.is_empty()) {
            Some(label) => format!("Figure {label}"),
            None => format!("Page {page}"),
        };
        let md = format_markdown_link(&rel_path, &alt);
        (Some(actual_vault_path), Some(rel_path), Some(md))
    };

    let rounded_crop: Vec<f64> = applied_crop
        .iter()
        .map(|v| (v * 1000.0).round() / 1000.0)
        .collect();
    let preview_png = (png_bytes.len() <= MAX_REPLY_IMAGE_BYTES).then_some(png_bytes.clone());
    let metadata = json!({
        "notePath": note_path,
        "pdfPath": info["path"],
        "page": page,
        "totalPages": total_pages,
        "figure": figure.map(str::trim).filter(|s| !s.is_empty()),
        "previewOnly": preview_only,
        "savedPath": saved_vault_path,
        "relativePath": note_rel_path,
        "markdown": markdown,
        "pixelSize": [cropped.width, cropped.height],
        "sizeBytes": png_bytes.len(),
        "colorMode": color_mode,
        "trimmedOuterWhitespace": trimmed,
        "appliedCrop": rounded_crop,
        "imageAttached": preview_png.is_some(),
    });
    Ok(ExtractedFigure {
        metadata,
        preview_png,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn white_canvas(width: usize, height: usize) -> RgbaImage {
        RgbaImage {
            width,
            height,
            pixels: vec![255u8; width * height * 4],
        }
    }

    fn paint_rect(img: &mut RgbaImage, x0: usize, y0: usize, x1: usize, y1: usize, rgba: [u8; 4]) {
        for y in y0..y1.min(img.height) {
            for x in x0..x1.min(img.width) {
                let i = (y * img.width + x) * 4;
                img.pixels[i..i + 4].copy_from_slice(&rgba);
            }
        }
    }

    #[test]
    fn crop_and_trim_keeps_generous_padding_and_never_clips_ink() {
        let mut img = white_canvas(1000, 1000);
        paint_rect(&mut img, 300, 250, 700, 650, [20, 20, 20, 255]);
        let (out, applied, trimmed) = crop_and_trim(&img, None, false).unwrap();
        assert!(trimmed);
        // Full ink box is 400x400, so with >=24px padding each side it must stay >= 448x448.
        assert!(out.width >= 448 && out.width < 1000);
        assert!(out.height >= 448 && out.height < 1000);
        assert!(applied[0] < 0.30 && applied[2] > 0.70);
        assert!(applied[1] < 0.25 && applied[3] > 0.65);
    }

    #[test]
    fn requested_crop_is_padded_so_slightly_tight_boxes_keep_labels() {
        let mut img = white_canvas(1000, 1000);
        // Ink extends 20px outside the requested [0.3, 0.3, 0.7, 0.7] box.
        paint_rect(&mut img, 280, 280, 720, 720, [10, 40, 120, 255]);
        let (out, applied, _) = crop_and_trim(&img, Some([0.3, 0.3, 0.7, 0.7]), false).unwrap();
        // Safety pad is max(24, 30) = 30px, so [270..730] captures the outer ink plus margin.
        assert!(applied[0] <= 0.28 && applied[2] >= 0.72);
        assert!(applied[1] <= 0.28 && applied[3] >= 0.72);
        assert!(out.width >= 440 && out.height >= 440);
    }

    #[test]
    fn blank_region_is_rejected_for_save_but_allowed_for_preview() {
        let img = white_canvas(400, 400);
        assert!(crop_and_trim(&img, None, false).is_err());
        assert!(crop_and_trim(&img, None, true).is_ok());
    }

    #[test]
    fn optimize_png_selects_grayscale_for_monochrome_and_rgb_for_color() {
        let mut mono = white_canvas(64, 64);
        paint_rect(&mut mono, 16, 16, 48, 48, [80, 80, 80, 255]);
        let (mono_png, mono_mode) = encode_optimized_png(&mono).unwrap();
        assert_eq!(mono_mode, "grayscale");
        assert!(mono_png.starts_with(b"\x89PNG\r\n\x1a\n"));

        let mut color = white_canvas(64, 64);
        paint_rect(&mut color, 16, 16, 48, 48, [120, 40, 200, 255]);
        let (color_png, color_mode) = encode_optimized_png(&color).unwrap();
        assert_eq!(color_mode, "rgb");
        assert!(decode_png_rgba(&color_png).unwrap().width == 64);
    }

    #[test]
    fn sanitize_and_markdown_link_encoding() {
        assert_eq!(sanitize_slug("13.1"), "13.1");
        assert_eq!(sanitize_slug(" A/2 (b) "), "A-2-b");
        assert_eq!(
            format_markdown_link(".attachments/My Book/p255-fig13.1.png", "Figure 13.1"),
            "![Figure 13.1](.attachments/My%20Book/p255-fig13.1.png)"
        );
    }

    #[test]
    fn parse_crop_validates_bounds() {
        assert!(parse_crop(None).unwrap().is_none());
        assert_eq!(
            parse_crop(Some(&json!([0.1, 0.2, 0.9, 0.8]))).unwrap(),
            Some([0.1, 0.2, 0.9, 0.8])
        );
        assert!(parse_crop(Some(&json!([0.5, 0.2, 0.4, 0.8]))).is_err());
        assert!(parse_crop(Some(&json!([-0.1, 0.0, 0.5, 0.5]))).is_err());
        assert!(parse_crop(Some(&json!([0.1, 0.1, 0.11, 0.5]))).is_err());
    }

    #[test]
    fn save_note_attachment_writes_under_subfolder_attachments_and_deduplicates() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let note = root.join("Books/My Book.md");
        std::fs::create_dir_all(note.parent().unwrap()).unwrap();
        std::fs::write(&note, "# Book\n").unwrap();
        let (rel_dir, vault_dir) = note_relative_attachment_dir("Books/My Book.md").unwrap();
        let first =
            save_note_attachment(root, &note, &rel_dir, &vault_dir, "p3-fig2.1.png", b"png1")
                .unwrap();
        let second =
            save_note_attachment(root, &note, &rel_dir, &vault_dir, "p3-fig2.1.png", b"png2")
                .unwrap();
        assert_eq!(
            first,
            (
                "Books/.attachments/My Book/p3-fig2.1.png".into(),
                ".attachments/My Book/p3-fig2.1.png".into()
            )
        );
        assert_eq!(
            second,
            (
                "Books/.attachments/My Book/p3-fig2.1-1.png".into(),
                ".attachments/My Book/p3-fig2.1-1.png".into()
            )
        );
        assert_eq!(std::fs::read(root.join(&first.0)).unwrap(), b"png1");
        assert_eq!(std::fs::read(root.join(&second.0)).unwrap(), b"png2");
    }
}
