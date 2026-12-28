//! WebAssembly text utilities for Orchid. Most repeat a rule the editor also has
//! in TypeScript (used until the module loads, for short notes and non-ASCII
//! text); `src/lib/wasm/textWasm.test.ts` runs both on the same notes. What
//! `orchid-core` needs too is built from its source files.

use std::cell::RefCell;

mod arguments;
mod citations;
mod code_outline;
mod completion;
mod footnotes;
pub mod format;
#[allow(dead_code)]
#[path = "../../orchid-core/src/parse/frontmatter.rs"]
mod frontmatter;
mod grid;
#[path = "../../orchid-core/src/parse/headings.rs"]
mod headings;
#[path = "../../orchid-core/src/js_space.rs"]
mod js_space;
pub mod lint;
mod navigation;
mod numbering;
pub mod outline;
mod references;
mod scan;
mod util;
mod vault;

thread_local! {
    static INPUT_BUF: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static OUTPUT_BYTES: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static OUTPUT_U32: RefCell<Vec<u32>> = const { RefCell::new(Vec::new()) };
    static OUTPUT_F64: RefCell<Vec<f64>> = const { RefCell::new(Vec::new()) };
}

#[unsafe(no_mangle)]
pub extern "C" fn alloc_input(len: usize) -> *mut u8 {
    INPUT_BUF.with(|buf| {
        let mut buf = buf.borrow_mut();
        if buf.len() < len {
            buf.resize(len, 0);
        }
        buf.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn output_bytes_ptr() -> *const u8 {
    OUTPUT_BYTES.with(|buf| buf.borrow().as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn output_bytes_len() -> usize {
    OUTPUT_BYTES.with(|buf| buf.borrow().len())
}

#[unsafe(no_mangle)]
pub extern "C" fn output_u32_ptr() -> *const u32 {
    OUTPUT_U32.with(|buf| buf.borrow().as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn output_f64_ptr() -> *const f64 {
    OUTPUT_F64.with(|buf| buf.borrow().as_ptr())
}

fn with_input<R>(len: usize, f: impl FnOnce(&str) -> R) -> R {
    INPUT_BUF.with(|buf| {
        let b = buf.borrow();
        let s = std::str::from_utf8(&b[..len]).unwrap_or("");
        f(s)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn outline_markdown_wasm(len: usize) -> usize {
    let headings = with_input(len, outline::outline_markdown);
    OUTPUT_BYTES.with(|bytes_cell| {
        OUTPUT_U32.with(|u32_cell| {
            let mut ob = bytes_cell.borrow_mut();
            let mut ou = u32_cell.borrow_mut();
            ob.clear();
            ou.clear();
            ou.reserve(headings.len() * 4);
            for h in headings {
                let start = ob.len() as u32;
                ob.extend_from_slice(h.text.as_bytes());
                let tlen = (ob.len() as u32) - start;
                ou.push(h.level as u32);
                ou.push(h.line);
                ou.push(start);
                ou.push(tlen);
            }
            ou.len()
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn note_changes_wasm(len: usize) -> usize {
    let Some(changes) = with_input(len, |text| {
        (!lint::reads_differently(text)).then(|| format::note_changes(text))
    }) else {
        return usize::MAX;
    };
    OUTPUT_BYTES.with(|bytes_cell| {
        OUTPUT_U32.with(|u32_cell| {
            let mut ob = bytes_cell.borrow_mut();
            let mut ou = u32_cell.borrow_mut();
            ob.clear();
            ou.clear();
            ou.reserve(changes.len() * 4);
            for c in changes {
                let start = ob.len() as u32;
                ob.extend_from_slice(c.insert.as_bytes());
                let ilen = (ob.len() as u32) - start;
                ou.push(c.from as u32);
                ou.push(c.to as u32);
                ou.push(start);
                ou.push(ilen);
            }
            ou.len()
        })
    })
}

/// Runs `typedBulletChanges`, `wideBulletChanges`, `inlineCodeChanges`, and `noteChanges`.
/// Returns `usize::MAX` for a note to be left to the JS passes (`lint_body_passes`).
/// Otherwise writes `[pass0_u16_len, pass0_change_count, from, to, start, len, ...]` to `OUTPUT_U32`
/// and returns the number of `u32` words written (`0` means already tidy).
#[unsafe(no_mangle)]
pub extern "C" fn lint_passes_wasm(len: usize) -> usize {
    let Some(passes) = with_input(len, lint::lint_body_passes) else {
        return usize::MAX;
    };
    OUTPUT_BYTES.with(|bytes_cell| {
        OUTPUT_U32.with(|u32_cell| {
            let mut ob = bytes_cell.borrow_mut();
            let mut ou = u32_cell.borrow_mut();
            ob.clear();
            ou.clear();
            for p in passes {
                ou.push(p.length as u32);
                ou.push(p.changes.len() as u32);
                for c in p.changes {
                    let start = ob.len() as u32;
                    ob.extend_from_slice(c.insert.as_bytes());
                    let ilen = (ob.len() as u32) - start;
                    ou.push(c.from as u32);
                    ou.push(c.to as u32);
                    ou.push(start);
                    ou.push(ilen);
                }
            }
            ou.len()
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn completion_names_wasm(len: usize, r: bool, rust: bool) -> usize {
    scan_input(len, |code, out| completion::scan(code, r, rust, out))
}

fn scan_input(len: usize, scan: impl FnOnce(&[u8], &mut Vec<u32>)) -> usize {
    INPUT_BUF.with(|input| {
        OUTPUT_U32.with(|output| {
            let mut out = output.borrow_mut();
            out.clear();
            scan(&input.borrow()[..len], &mut out);
            out.len()
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn table_wasm(len: usize) -> usize {
    INPUT_BUF.with(|input| {
        OUTPUT_U32.with(|u32_cell| {
            OUTPUT_BYTES.with(|bytes_cell| {
                let inp = input.borrow();
                let mut ou = u32_cell.borrow_mut();
                let mut ob = bytes_cell.borrow_mut();
                scan::table(&inp[..len], &mut ou, &mut ob);
                ou.len()
            })
        })
    })
}

/// Computes `columnWidths` over the table most recently parsed by `table_wasm`.
/// `body_len` is the byte length of the body in `INPUT_BUF[..body_len]`;
/// `\0`-separated header cells live in `INPUT_BUF[body_len..body_len + header_len]`.
/// Returns the number of `f64` column widths written to `OUTPUT_F64`, or `0` if ineligible.
#[unsafe(no_mangle)]
pub extern "C" fn table_column_widths_wasm(
    body_len: usize,
    header_len: usize,
    header_count: usize,
) -> usize {
    INPUT_BUF.with(|input| {
        OUTPUT_U32.with(|u32_cell| {
            OUTPUT_BYTES.with(|bytes_cell| {
                OUTPUT_F64.with(|f64_cell| {
                    let inp = input.borrow();
                    let spans = u32_cell.borrow();
                    let ob = bytes_cell.borrow();
                    let mut widths = f64_cell.borrow_mut();
                    let ok = scan::table_column_widths(
                        &inp[..body_len],
                        &inp[body_len..body_len + header_len],
                        header_count,
                        &spans,
                        &ob,
                        &mut widths,
                    );
                    if ok { widths.len() } else { 0 }
                })
            })
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn links_wasm(len: usize) -> usize {
    scan_input(len, scan::links)
}
#[unsafe(no_mangle)]
pub extern "C" fn python_wasm(len: usize) -> usize {
    scan_input(len, scan::python)
}

#[unsafe(no_mangle)]
pub extern "C" fn rank_names_wasm(
    len: usize,
    count: usize,
    token_len: usize,
    filter_python_kw: bool,
    caret: usize,
) -> usize {
    INPUT_BUF.with(|input| {
        OUTPUT_U32.with(|output| {
            let input = input.borrow();
            let mut spans = output.borrow_mut();
            spans.truncate(count);
            completion::rank(
                &input[..len],
                &mut spans,
                &input[len..len + token_len],
                filter_python_kw,
                caret,
            );
            spans.len()
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn vault_order_wasm(len: usize) -> usize {
    scan_input(len, vault::order)
}

#[unsafe(no_mangle)]
pub extern "C" fn block_line_wasm(len: usize, offset: usize) -> i32 {
    with_input(len, |s| {
        let Some((text, id)) = s.split_at_checked(offset) else {
            return -1;
        };
        navigation::block(text, id)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn mentions_wasm(len: usize, target: usize) -> usize {
    scan_input(len, |s, out| navigation::mentions(target, s, out))
}

#[unsafe(no_mangle)]
pub extern "C" fn signature_wasm(len: usize) -> usize {
    with_input(len, |text| {
        OUTPUT_BYTES.with(|cell| {
            let mut out = cell.borrow_mut();
            out.clear();
            if text.is_ascii() {
                arguments::signature(text, &mut out);
            }
            out.len()
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn call_wasm(len: usize) -> usize {
    with_input(len, |text| {
        OUTPUT_U32.with(|cell| {
            let mut out = cell.borrow_mut();
            out.clear();
            if text.is_ascii() {
                completion::call(text, &mut out);
            }
            out.len()
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn grid_order_wasm(len: usize, descending: bool, numeric: bool) -> usize {
    scan_input(len, |s, out| grid::order(s, out, descending, numeric))
}

#[unsafe(no_mangle)]
pub extern "C" fn match_labels_wasm(len: usize) -> usize {
    scan_input(len, grid::matches)
}

#[unsafe(no_mangle)]
pub extern "C" fn number_formulas_wasm(len: usize, count: usize) -> usize {
    INPUT_BUF.with(|input| {
        OUTPUT_U32.with(|u32_cell| {
            OUTPUT_BYTES.with(|bytes_cell| {
                let inp = input.borrow();
                let mut ou = u32_cell.borrow_mut();
                let mut ob = bytes_cell.borrow_mut();
                numbering::number_formulas(&inp[..len], count, &mut ou, &mut ob);
                ou.len()
            })
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn references_wasm(len: usize) -> usize {
    scan_input(len, references::scan_references)
}

#[unsafe(no_mangle)]
pub extern "C" fn footnotes_wasm(len: usize) -> usize {
    INPUT_BUF.with(|input| {
        OUTPUT_U32.with(|u32_cell| {
            OUTPUT_BYTES.with(|bytes_cell| {
                let inp = input.borrow();
                let mut ou = u32_cell.borrow_mut();
                let mut ob = bytes_cell.borrow_mut();
                footnotes::scan_footnotes(&inp[..len], &mut ou, &mut ob);
                ou.len()
            })
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn superscripts_wasm(len: usize) -> usize {
    INPUT_BUF.with(|input| {
        OUTPUT_U32.with(|u32_cell| {
            OUTPUT_BYTES.with(|bytes_cell| {
                let inp = input.borrow();
                let mut ou = u32_cell.borrow_mut();
                let mut ob = bytes_cell.borrow_mut();
                footnotes::scan_superscripts(&inp[..len], &mut ou, &mut ob);
                ou.len()
            })
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn citations_wasm(len: usize) -> usize {
    INPUT_BUF.with(|input| {
        OUTPUT_U32.with(|u32_cell| {
            OUTPUT_BYTES.with(|bytes_cell| {
                let inp = input.borrow();
                let mut ou = u32_cell.borrow_mut();
                let mut ob = bytes_cell.borrow_mut();
                citations::scan_bibliography(&inp[..len], &mut ou, &mut ob);
                ou.len()
            })
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn code_outline_wasm(len: usize, lang: u32) -> usize {
    let Some(lang) = code_outline::CodeLang::from_u32(lang) else {
        return 0;
    };
    INPUT_BUF.with(|input| {
        OUTPUT_U32.with(|u32_cell| {
            OUTPUT_BYTES.with(|bytes_cell| {
                let inp = input.borrow();
                let mut ou = u32_cell.borrow_mut();
                let mut ob = bytes_cell.borrow_mut();
                code_outline::scan_code_outline(lang, &inp[..len], &mut ou, &mut ob);
                ou.len()
            })
        })
    })
}
