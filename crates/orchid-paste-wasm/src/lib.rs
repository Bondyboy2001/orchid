//! WebAssembly wrapper around `orchid_sites::paste` so the frontend and
//! Vitest execute the exact same Rust HTML parser and rich-paste converter.

use std::cell::RefCell;

use orchid_sites::paste;

thread_local! {
    static INPUT_BUF: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static OUTPUT_BUF: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

/// Resize the reusable UTF-8 input buffer to `len` bytes and return its pointer.
#[unsafe(no_mangle)]
pub extern "C" fn alloc_input(len: usize) -> *mut u8 {
    INPUT_BUF.with(|buf| {
        let mut v = buf.borrow_mut();
        v.resize(len, 0);
        v.as_mut_ptr()
    })
}

/// Convert raw UTF-8 clipboard HTML in `INPUT_BUF[..len]` to Markdown.
/// Writes UTF-8 Markdown into `OUTPUT_BUF` and returns its byte length.
#[unsafe(no_mangle)]
pub extern "C" fn html_to_markdown(len: usize) -> usize {
    let md = INPUT_BUF.with(|buf| {
        let v = buf.borrow();
        let html = std::str::from_utf8(&v[..len.min(v.len())]).unwrap_or("");
        paste::html_to_markdown(html)
    });
    OUTPUT_BUF.with(|buf| {
        let mut out = buf.borrow_mut();
        *out = md.into_bytes();
        out.len()
    })
}

/// Convert raw UTF-8 clipboard HTML in `INPUT_BUF[..len]` to Markdown only if
/// it adds formatting and wasn't copied from a code editor.
/// Returns `-1` for `None`, or the non-negative UTF-8 byte length in `OUTPUT_BUF`.
#[unsafe(no_mangle)]
pub extern "C" fn rich_paste(len: usize) -> i32 {
    let res = INPUT_BUF.with(|buf| {
        let v = buf.borrow();
        let html = std::str::from_utf8(&v[..len.min(v.len())]).unwrap_or("");
        paste::rich_paste(html)
    });
    match res {
        None => -1,
        Some(md) => OUTPUT_BUF.with(|buf| {
            let mut out = buf.borrow_mut();
            *out = md.into_bytes();
            out.len() as i32
        }),
    }
}

/// Pointer to the last output buffer.
#[unsafe(no_mangle)]
pub extern "C" fn output_ptr() -> *const u8 {
    OUTPUT_BUF.with(|buf| buf.borrow().as_ptr())
}
