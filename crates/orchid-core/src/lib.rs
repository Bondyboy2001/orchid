//! Orchid core: vault access, parsing, indexing and search.
//! Has no Tauri dependency so any shell (Tauri, Swift via UniFFI, CLI) can use it.

mod bibliography;
#[cfg(target_os = "macos")]
mod bulk;
mod error;
mod events;
mod exact;
mod excerpt;
mod fuzzy;
mod index;
mod js_space;
mod links;
mod merge;
mod parse;
mod paths;
mod pdf_merge;
mod rewrite;
mod search;
mod sync;
mod vault;

pub use bibliography::bibliography_keys;
#[cfg(target_os = "macos")]
pub use bulk::{BulkKind, read_dir_bulk};
pub use error::{Error, Result};
pub use events::{NoteObserver, Origin, VaultEvent};
pub use exact::{ExactSearch, MatchCount};
pub use fuzzy::SwitchMatch;
pub use index::{HeadingMatch, OutgoingLink};
pub use merge::{MergeResult, merge_keeping_ours, merge_sync_conflict, merge_three_way};
pub use parse::{Heading, LinkKind, split_target};
pub use paths::{
    ATTACHMENTS, FileKind, HIDDEN_PDF, child as child_path, is_dataless, is_ignored, is_pdf,
    is_source, kind_of_file, validate as validate_path,
};
pub use pdf_merge::merge_pdfs;
pub use search::{HIT_END, HIT_START, HitLine, PdfStamp, SearchHit, TagCount};
pub use vault::{
    DeadLink, DeleteMode, FileReplaced, IfExists, Imported, LinkHealth, MergeWriteOutcome,
    NoteContent, RenameReport, ReplaceReport, Replaced, ResolvedLink, StalePdfs, Trashed,
    TreeEntry, Vault, VaultOptions, WriteOutcome, disk_file_under_root, read_under_root,
    write_under_root,
};
