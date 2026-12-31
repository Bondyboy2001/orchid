#![allow(clippy::needless_range_loop)]

#[cfg(target_arch = "wasm32")]
use core::arch::wasm32::*;
use std::cell::UnsafeCell;

const INK_CONTRAST: f64 = 65.0;
const NEUTRAL_CHROMA: f64 = 45.0;
const COLOR_MATCH_COS2: f64 = 0.97 * 0.97;
const MAX_LEARNED_COLORS: usize = 14;
const WHITE_WORD: u32 = 0xffff_ffff;

struct Scratch {
    rgba: Vec<u32>,
    boxes: Vec<i32>,
    bits: Vec<u8>,
    box_labels: Vec<u8>,
    inked: Vec<u8>,
    order: Vec<usize>,
    counts: [u32; 4096],
    sums: [f64; 4096 * 3],
    paper: [f64; 3],
}

impl Scratch {
    const fn new() -> Self {
        Self {
            rgba: Vec::new(),
            boxes: Vec::new(),
            bits: Vec::new(),
            box_labels: Vec::new(),
            inked: Vec::new(),
            order: Vec::new(),
            counts: [0; 4096],
            sums: [0.0; 4096 * 3],
            paper: [255.0; 3],
        }
    }
}

struct SyncScratch(UnsafeCell<Scratch>);
unsafe impl Sync for SyncScratch {}

static SCRATCH: SyncScratch = SyncScratch(UnsafeCell::new(Scratch::new()));

#[inline]
fn scratch() -> &'static mut Scratch {
    // WASM is single-threaded; each exported call has exclusive access.
    unsafe { &mut *SCRATCH.0.get() }
}

/// Reserve `byte_len` bytes (4-byte aligned) for the RGBA input buffer and return its pointer.
#[unsafe(no_mangle)]
pub extern "C" fn alloc_rgba(byte_len: usize) -> *mut u8 {
    let s = scratch();
    let words = byte_len.div_ceil(4);
    if s.rgba.len() < words {
        s.rgba.resize(words, 0);
    }
    s.rgba.as_mut_ptr() as *mut u8
}

/// Reserve `box_count * 6` i32 slots `[x0, y0, x1, y1, order, sample]` and return its pointer.
#[unsafe(no_mangle)]
pub extern "C" fn alloc_boxes(box_count: usize) -> *mut i32 {
    let s = scratch();
    let len = box_count * 6;
    if s.boxes.len() < len {
        s.boxes.resize(len, 0);
    }
    s.boxes.as_mut_ptr()
}

#[unsafe(no_mangle)]
pub extern "C" fn bits_ptr() -> *const u8 {
    scratch().bits.as_ptr()
}

#[unsafe(no_mangle)]
pub extern "C" fn box_labels_ptr() -> *const u8 {
    scratch().box_labels.as_ptr()
}

#[unsafe(no_mangle)]
pub extern "C" fn paper_ptr() -> *const f64 {
    scratch().paper.as_ptr()
}

#[inline(always)]
fn contrast_word(word: u32, pr: f64, pg: f64, pb: f64) -> f64 {
    if (word >> 24) < 40 {
        return 0.0;
    }
    let r = (word & 255) as f64;
    let g = ((word >> 8) & 255) as f64;
    let b = ((word >> 16) & 255) as f64;
    let dr = (r - pr).abs();
    let dg = (g - pg).abs();
    let db = (b - pb).abs();
    dr.max(dg).max(db)
}

#[inline(always)]
fn is_neutral_f64(r: f64, g: f64, b: f64, light_paper: bool, lr: f64, lg: f64, lb: f64) -> bool {
    let passes = if light_paper {
        r < lr && g < lg && b < lb
    } else {
        r > lr && g > lg && b > lb
    };
    if !passes {
        return false;
    }
    let max_c = r.max(g).max(b);
    let min_c = r.min(g).min(b);
    max_c - min_c < NEUTRAL_CHROMA
}

#[inline(always)]
fn is_neutral_u8(
    r: u32,
    g: u32,
    b: u32,
    light_paper: bool,
    lr_int: i32,
    lg_int: i32,
    lb_int: i32,
    lr_hi: i32,
    lg_hi: i32,
    lb_hi: i32,
) -> bool {
    let (ri, gi, bi) = (r as i32, g as i32, b as i32);
    let passes = if light_paper {
        ri < lr_int && gi < lg_int && bi < lb_int
    } else {
        ri > lr_hi && gi > lg_hi && bi > lb_hi
    };
    if !passes {
        return false;
    }
    let max_c = r.max(g).max(b);
    let min_c = r.min(g).min(b);
    (max_c - min_c) < 45
}

#[inline(always)]
fn match_color(dirs: &[[f64; 3]], vr: f64, vg: f64, vb: f64) -> u8 {
    let len2 = vr * vr + vg * vg + vb * vb;
    for (k, d) in dirs.iter().enumerate() {
        let dot = vr * d[0] + vg * d[1] + vb * d[2];
        if dot > 0.0 && dot * dot >= COLOR_MATCH_COS2 * len2 {
            return (k + 2) as u8;
        }
    }
    0
}

#[inline(always)]
fn classify_word(
    word: u32,
    pr: f64,
    pg: f64,
    pb: f64,
    light_paper: bool,
    lr_int: i32,
    lg_int: i32,
    lb_int: i32,
    lr_hi: i32,
    lg_hi: i32,
    lb_hi: i32,
    dirs: &[[f64; 3]],
) -> u8 {
    if (word >> 24) < 40 {
        return 0;
    }
    let r = word & 255;
    let g = (word >> 8) & 255;
    let b = (word >> 16) & 255;
    if is_neutral_u8(r, g, b, light_paper, lr_int, lg_int, lb_int, lr_hi, lg_hi, lb_hi) {
        1
    } else if !dirs.is_empty() && contrast_word(word, pr, pg, pb) >= INK_CONTRAST {
        match_color(dirs, r as f64 - pr, g as f64 - pg, b as f64 - pb)
    } else {
        0
    }
}

fn estimate_paper(words: &[u32], counts: &mut [u32; 4096], sums: &mut [f64; 4096 * 3]) -> [f64; 3] {
    counts.fill(0);
    sums.fill(0.0);

    // Uneven steps of 1 to 32 pixels: even ones can land on every line of a grid.
    let large = words.len() > 100_000;
    let mut step = 0usize;
    let mut white: u32 = 0;
    let mut total: u32 = 0;
    let mut p = 0;
    let len = words.len();
    while p < len {
        step = (step * 5 + 3) & 31;
        let w = unsafe { *words.get_unchecked(p) };
        if w == WHITE_WORD || (w >> 24) < 40 {
            white += 1;
        } else {
            let r = (w & 255) as usize;
            let g = ((w >> 8) & 255) as usize;
            let b = ((w >> 16) & 255) as usize;
            let bin = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
            counts[bin] += 1;
            sums[bin * 3] += r as f64;
            sums[bin * 3 + 1] += g as f64;
            sums[bin * 3 + 2] += b as f64;
        }
        total += 1;
        p += if large { step + 1 } else { 1 };
    }
    counts[4095] += white;
    let wf = (white as f64) * 255.0;
    sums[4095 * 3] += wf;
    sums[4095 * 3 + 1] += wf;
    sums[4095 * 3 + 2] += wf;

    let mut best = 4095usize;
    for bin in 0..4096 {
        if counts[bin] > counts[best] {
            best = bin;
        }
    }
    let n = counts[best] as f64;
    if n < (total as f64) * 0.12 {
        return [255.0, 255.0, 255.0];
    }
    let paper = [sums[best * 3] / n, sums[best * 3 + 1] / n, sums[best * 3 + 2] / n];
    if paper[0].min(paper[1]).min(paper[2]) >= 244.0 {
        [255.0, 255.0, 255.0]
    } else {
        paper
    }
}

/// Classify RGBA pixels into a text-erased ink mask. Returns 1 if unfinished, else 0.
#[unsafe(no_mangle)]
pub extern "C" fn classify_ink(width: u32, height: u32, box_count: u32) -> u32 {
    let s = scratch();
    let w = width as usize;
    let h = height as usize;
    let n_pixels = w * h;
    let n_boxes = box_count as usize;

    let words = &s.rgba[..n_pixels];
    let paper = estimate_paper(words, &mut s.counts, &mut s.sums);
    s.paper = paper;
    let [pr, pg, pb] = paper;
    let light_paper = pr * 0.299 + pg * 0.587 + pb * 0.114 >= 128.0;
    let limit = |p: f64| {
        if light_paper {
            p - (INK_CONTRAST * p) / 255.0
        } else {
            p + (INK_CONTRAST * (255.0 - p)) / 255.0
        }
    };
    let lr = limit(pr);
    let lg = limit(pg);
    let lb = limit(pb);
    let lr_int = lr.ceil() as i32;
    let lg_int = lg.ceil() as i32;
    let lb_int = lb.ceil() as i32;
    let lr_hi = lr.floor() as i32;
    let lg_hi = lg.floor() as i32;
    let lb_hi = lb.floor() as i32;

    let is_white_paper = pr == 255.0 && pg == 255.0 && pb == 255.0;

    let mut dirs_buf = [[0.0f64; 3]; MAX_LEARNED_COLORS];
    let mut dirs_len = 0usize;

    s.box_labels.resize(n_boxes, 0);
    s.box_labels[..n_boxes].fill(0);
    s.inked.resize(n_boxes, 0);
    s.inked[..n_boxes].fill(0);

    let wi = w as i32;
    let hi = h as i32;

    // 1. Sample text boxes to learn coloured text inks and detect unpainted boxes.
    for bi in 0..n_boxes {
        let base = bi * 6;
        if s.boxes[base + 5] == 0 {
            continue;
        }
        let x0 = s.boxes[base].max(0);
        let y0 = s.boxes[base + 1].max(0);
        let x1 = s.boxes[base + 2].min(wi - 1);
        let y1 = s.boxes[base + 3].min(hi - 1);
        if x0 > x1 || y0 > y1 {
            continue;
        }
        let (x0u, x1u, y0u, y1u) = (x0 as usize, x1 as usize, y0 as usize, y1 as usize);

        let mut peak = 0.0f64;
        let mut peak_word: u32 = 0;
        let mut covered: usize = 0;
        let mut last_word: u32 = if is_white_paper { WHITE_WORD } else { 0 };
        let mut has_last = is_white_paper;
        let mut last_contrast = 0.0f64;

        for y in y0u..=y1u {
            let row = y * w;
            for p in (row + x0u)..=(row + x1u) {
                let word = unsafe { *words.get_unchecked(p) };
                if !has_last || word != last_word {
                    last_word = word;
                    has_last = true;
                    if is_white_paper && word == WHITE_WORD {
                        last_contrast = 0.0;
                        continue;
                    }
                    last_contrast = contrast_word(word, pr, pg, pb);
                    if last_contrast > peak {
                        peak = last_contrast;
                        peak_word = word;
                    }
                }
                if last_contrast >= 32.0 {
                    covered += 1;
                }
            }
        }
        if covered > 0 {
            s.inked[bi] = 1;
        }
        let area = ((x1u - x0u + 1) * (y1u - y0u + 1)) as f64;
        if peak < INK_CONTRAST || (covered as f64) > area * 0.65 {
            continue;
        }
        let pr_u = peak_word & 255;
        let pg_u = (peak_word >> 8) & 255;
        let pb_u = (peak_word >> 16) & 255;
        if is_neutral_u8(pr_u, pg_u, pb_u, light_paper, lr_int, lg_int, lb_int, lr_hi, lg_hi, lb_hi) {
            continue;
        }

        let core_min = peak * 0.7;
        let mut sr = 0.0f64;
        let mut sg = 0.0f64;
        let mut sb = 0.0f64;
        let mut n = 0.0f64;
        for y in y0u..=y1u {
            let row = y * w;
            for p in (row + x0u)..=(row + x1u) {
                let word = unsafe { *words.get_unchecked(p) };
                if is_white_paper && word == WHITE_WORD {
                    continue;
                }
                if contrast_word(word, pr, pg, pb) < core_min {
                    continue;
                }
                sr += (word & 255) as f64;
                sg += ((word >> 8) & 255) as f64;
                sb += ((word >> 16) & 255) as f64;
                n += 1.0;
            }
        }
        if n == 0.0 {
            continue;
        }
        let r = sr / n;
        let g = sg / n;
        let b = sb / n;
        if is_neutral_f64(r, g, b, light_paper, lr, lg, lb) {
            continue;
        }
        let vr = r - pr;
        let vg = g - pg;
        let vb = b - pb;
        // Two colours can cancel out to that of the paper
        if (vr * vr + vg * vg + vb * vb).sqrt() < 1e-3 {
            continue;
        }
        let mut label = match_color(&dirs_buf[..dirs_len], vr, vg, vb);
        if label == 0 && dirs_len < MAX_LEARNED_COLORS {
            let len = (vr * vr + vg * vg + vb * vb).sqrt();
            dirs_buf[dirs_len] = [vr / len, vg / len, vb / len];
            dirs_len += 1;
            label = (dirs_len + 1) as u8;
        }
        s.box_labels[bi] = label;
    }

    // 2. Full-page classification pass (SIMD128 skips 4 white pixels at once).
    s.bits.resize(n_pixels, 0);
    s.bits[..n_pixels].fill(0);
    let bits = &mut s.bits[..n_pixels];
    let dirs = &dirs_buf[..dirs_len];

    let mut p = 0usize;
    if is_white_paper {
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        {
            let white4 = u32x4_splat(WHITE_WORD);
            let mut last_word = WHITE_WORD;
            let mut label: u8 = 0;
            while p + 4 <= n_pixels {
                let v = unsafe { v128_load(words.as_ptr().add(p) as *const v128) };
                if u32x4_all_true(u32x4_eq(v, white4)) {
                    p += 4;
                    continue;
                }
                for lane in 0..4 {
                    let word = unsafe { *words.get_unchecked(p + lane) };
                    if word == WHITE_WORD {
                        continue;
                    }
                    if word != last_word {
                        last_word = word;
                        label = classify_word(
                            word, pr, pg, pb, light_paper, lr_int, lg_int, lb_int, lr_hi, lg_hi, lb_hi, dirs,
                        );
                    }
                    if label != 0 {
                        unsafe { *bits.get_unchecked_mut(p + lane) = label };
                    }
                }
                p += 4;
            }
            while p < n_pixels {
                let word = unsafe { *words.get_unchecked(p) };
                if word != WHITE_WORD {
                    if word != last_word {
                        last_word = word;
                        label = classify_word(
                            word, pr, pg, pb, light_paper, lr_int, lg_int, lb_int, lr_hi, lg_hi, lb_hi, dirs,
                        );
                    }
                    if label != 0 {
                        unsafe { *bits.get_unchecked_mut(p) = label };
                    }
                }
                p += 1;
            }
        }
        #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
        {
            let mut last_word = WHITE_WORD;
            let mut label: u8 = 0;
            while p < n_pixels {
                let word = unsafe { *words.get_unchecked(p) };
                if word != WHITE_WORD {
                    if word != last_word {
                        last_word = word;
                        label = classify_word(
                            word, pr, pg, pb, light_paper, lr_int, lg_int, lb_int, lr_hi, lg_hi, lb_hi, dirs,
                        );
                    }
                    if label != 0 {
                        unsafe { *bits.get_unchecked_mut(p) = label };
                    }
                }
                p += 1;
            }
        }
    } else {
        let mut last_word: u32 = 0;
        let mut has_last = false;
        let mut label: u8 = 0;
        while p < n_pixels {
            let word = unsafe { *words.get_unchecked(p) };
            if !has_last || word != last_word {
                last_word = word;
                has_last = true;
                label = classify_word(
                    word, pr, pg, pb, light_paper, lr_int, lg_int, lb_int, lr_hi, lg_hi, lb_hi, dirs,
                );
            }
            if label != 0 {
                unsafe { *bits.get_unchecked_mut(p) = label };
            }
            p += 1;
        }
    }

    // 3. Erase every text box (padded by 1px) so only vector graphics remain.
    for bi in 0..n_boxes {
        let base = bi * 6;
        let x0 = (s.boxes[base] - 1).max(0);
        let y0 = (s.boxes[base + 1] - 1).max(0);
        let x1 = (s.boxes[base + 2] + 1).min(wi - 1);
        let y1 = (s.boxes[base + 3] + 1).min(hi - 1);
        if x1 < x0 || y1 < y0 {
            continue;
        }
        let (x0u, x1u, y0u, y1u) = (x0 as usize, x1 as usize, y0 as usize, y1 as usize);
        for y in y0u..=y1u {
            let start = y * w + x0u;
            let end = y * w + x1u + 1;
            bits[start..end].fill(0);
        }
    }

    // 4. Determine whether painting stopped partway through the content stream.
    s.order.clear();
    for bi in 0..n_boxes {
        if s.boxes[bi * 6 + 5] != 0 {
            s.order.push(bi);
        }
    }
    if s.order.is_empty() {
        return 0;
    }
    let boxes_ref = &s.boxes;
    s.order.sort_unstable_by_key(|&i| boxes_ref[i * 6 + 4]);
    if s.inked[*s.order.last().unwrap()] == 0 {
        return 1;
    }
    let mut missing: usize = 0;
    let mut total: usize = 0;
    for (rank, &idx) in s.order.iter().enumerate() {
        let weight = rank + 1;
        total += weight;
        if s.inked[idx] == 0 {
            missing += weight;
        }
    }
    if (missing as f64) >= (total as f64) * 0.1 { 1 } else { 0 }
}
