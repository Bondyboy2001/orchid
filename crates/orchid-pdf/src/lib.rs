//! What Orchid reads of PDFs outside the viewer: their text, outline,
//! annotations and page pictures.

#[cfg(target_os = "macos")]
mod geometry;
mod kit;
mod read;
#[cfg(any(test, feature = "test-support"))]
pub mod testing;

#[cfg(target_os = "macos")]
pub use geometry::{Point, Rect, Size};
pub use kit::*;
pub use read::{
    MOST_THREADS, background_priority, extract_pdf_text, format_pdf_pages, pdf_pages,
    pdf_pages_with, read_pdf_pages,
};
