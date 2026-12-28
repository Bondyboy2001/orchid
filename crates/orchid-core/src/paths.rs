//! Vault-relative path rules. Every path crossing the public API is a
//! vault-relative string using `/` separators, e.g. `Projects/Orchid.md`.

use std::path::Path;

use serde::Serialize;
use unicode_normalization::UnicodeNormalization;

use crate::{Error, Result};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "lowercase")]
pub enum FileKind {
    Note,
    Attachment,
    Folder,
}

impl FileKind {
    pub fn as_str(self) -> &'static str {
        match self {
            FileKind::Note => "note",
            FileKind::Attachment => "attachment",
            FileKind::Folder => "folder",
        }
    }

    pub fn from_db(s: &str) -> FileKind {
        match s {
            "note" => FileKind::Note,
            "folder" => FileKind::Folder,
            _ => FileKind::Attachment,
        }
    }
}

/// Validate and normalize a vault-relative path. Rejects anything that could
/// escape the vault root (absolute paths, `..`) or is malformed.
pub fn validate(rel: &str) -> Result<String> {
    let trimmed = rel.trim_end_matches('/');
    let bad = trimmed.is_empty()
        || trimmed.starts_with('/')
        || trimmed.contains('\\')
        || trimmed.contains('\0')
        || trimmed
            .split('/')
            .any(|c| c.is_empty() || c == "." || c == "..");
    if bad {
        return Err(Error::InvalidPath(rel.to_string()));
    }
    Ok(trimmed.to_string())
}

/// The hidden folder pasted images go in. Unlike other dot-folders it is
/// part of the vault (indexed, so embeds resolve); the UI leaves it out of
/// the file tree.
pub const ATTACHMENTS: &str = ".attachments";

/// Hidden companion PDF folders (e.g. `.pdf/Book.pdf`, `Books/.pdf/Book.pdf`).
pub const HIDDEN_PDF: &str = ".pdf";

/// How the names of files being written start: ones that will replace
/// another, and ones that will be new.
pub const TMP: &str = ".orchid-tmp-";
pub const NEW: &str = ".orchid-new-";

/// Whether the file name `name` is one of Orchid's own part-written files.
pub fn is_temp(name: &str) -> bool {
    name.starts_with(TMP) || name.starts_with(NEW)
}

/// Dot-files and dot-folders (`.obsidian`, `.git`, `.trash`, `.DS_Store`,
/// Orchid's own temp files) are never indexed or shown, except `ATTACHMENTS`
/// at the vault root. `name` is one path component.
pub fn is_hidden_entry(at_root: bool, name: &str) -> bool {
    name.starts_with('.') && !(at_root && name == ATTACHMENTS)
}

/// Whether any part of `rel` is hidden (`is_hidden_entry`).
pub fn is_ignored(rel: &str) -> bool {
    rel.split('/')
        .enumerate()
        .any(|(i, c)| is_hidden_entry(i == 0, c))
}

/// Folders Orchid or a version control system keeps its own data in, whose
/// files are never the user's to change here. `name` is one path component.
pub fn is_reserved(name: &str) -> bool {
    [".orchid", ".git", ".svn", ".hg", ".trash"]
        .iter()
        .any(|r| name.eq_ignore_ascii_case(r))
}

/// The entry `name` of the folder `dir` (`""` for the root).
pub fn child(dir: &str, name: &str) -> String {
    if dir.is_empty() {
        return name.to_string();
    }
    let mut path = String::with_capacity(dir.len() + 1 + name.len());
    path.push_str(dir);
    path.push('/');
    path.push_str(name);
    path
}

/// The file flags `is_dataless` looks for.
#[cfg(target_os = "macos")]
pub(crate) const DATALESS_FLAGS: u32 = {
    const SF_DATALESS: u32 = 0x4000_0000;
    if cfg!(test) {
        SF_DATALESS | libc::UF_NODUMP
    } else {
        SF_DATALESS
    }
};

/// The file's contents are only in the cloud: iCloud's "Optimize Mac
/// Storage" leaves an evicted file at its path with `SF_DATALESS` set, and
/// reading it waits for the download (forever, offline). Orchid's own bulk
/// work leaves such files unread. Tests set `UF_NODUMP` instead, which they
/// can (`SF_DATALESS` is the system's to set).
pub fn is_dataless(meta: &std::fs::Metadata) -> bool {
    #[cfg(target_os = "macos")]
    {
        use std::os::macos::fs::MetadataExt;
        meta.st_flags() & DATALESS_FLAGS != 0
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = meta;
        false
    }
}

/// Put the file at `abs` in the cloud or bring it back, as far as
/// `is_dataless` can tell in tests.
#[cfg(all(test, target_os = "macos"))]
pub(crate) fn set_dataless(abs: &Path, on: bool) {
    use std::os::unix::ffi::OsStrExt;
    let c = std::ffi::CString::new(abs.as_os_str().as_bytes()).unwrap();
    let flags = if on { libc::UF_NODUMP } else { 0 };
    // SAFETY: a valid NUL-terminated path.
    assert_eq!(unsafe { libc::chflags(c.as_ptr(), flags) }, 0);
}

/// Markdown notes: `.md`, Quarto's `.qmd` and R Markdown's `.Rmd`, whose
/// `{r}` and `{python}` chunks run as a note's code blocks do.
const MARKDOWN: &[&str] = &["md", "qmd", "rmd"];

/// A notebook: Markdown whose code blocks are its cells.
const NOTEBOOK: &[&str] = &["notebook"];

/// Image files.
const IMAGES: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif", "heic", "heif", "tif", "tiff", "ico",
];

/// Plain-text files Orchid opens in its code editor.
#[rustfmt::skip]
const SOURCES: &[&str] = &[
    "txt", "text", "log", "csv", "tsv", "json", "jsonc", "json5", "yaml", "yml", "toml", "ini", "cfg",
    "conf", "env", "xml", "svg", "html", "htm", "xhtml", "css", "scss", "sass", "less", "js", "mjs", "cjs",
    "jsx", "ts", "mts", "cts", "tsx", "svelte", "vue", "py", "pyi", "ipynb", "r", "jl", "m", "rs", "go",
    "c", "h", "cc", "cpp", "cxx", "hpp", "hh", "java", "kt", "kts", "scala", "swift", "cs", "fs", "rb",
    "php", "pl", "lua", "sh", "bash", "zsh", "fish", "ps1", "bat", "sql", "graphql", "gql", "proto", "tex",
    "ltx", "bib", "sty", "cls", "typ", "dockerfile", "makefile", "cmake", "gradle", "diff", "patch", "org",
    "rst", "adoc", "markdown", "mdx", "gitignore", "lock", "hs", "elm", "ex", "exs", "erl", "clj", "dart",
    "zig", "zon", "nim", "vim", "lean", "ml", "mli", "stan", "language",
];

/// Source files with no extension, by their lower-case name.
#[rustfmt::skip]
const SOURCE_NAMES: &[&str] = &[
    "makefile", "dockerfile", "license", "readme", "gemfile", "rakefile", "procfile", ".env", ".gitignore",
    ".gitattributes", ".editorconfig", ".dockerignore", ".npmrc", ".prettierrc", ".eslintrc", ".bashrc",
    ".zshrc", ".profile",
];

/// A note is a Markdown file or a notebook.
pub fn kind_of_file(rel: &str) -> FileKind {
    if has_extension(rel, MARKDOWN) || has_extension(rel, NOTEBOOK) {
        FileKind::Note
    } else {
        FileKind::Attachment
    }
}

/// A text file that isn't a note: source code, data, plain text.
pub fn is_source(rel: &str) -> bool {
    if extension(rel).is_empty() {
        let name = file_name(rel);
        SOURCE_NAMES.iter().any(|n| name.eq_ignore_ascii_case(n))
    } else {
        has_extension(rel, SOURCES)
    }
}

pub fn file_name(rel: &str) -> &str {
    rel.rsplit('/').next().unwrap_or(rel)
}

pub fn extension(rel: &str) -> &str {
    let name = file_name(rel);
    match name.rfind('.') {
        Some(i) if i > 0 => &name[i + 1..],
        _ => "",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct TreeEntry {
    pub path: String,
    pub kind: FileKind,
}

/// Non-note text files that can reference an attachment by name (`<img src>`, CSS, JSON, scripts).
const TEXT_REFS: &[&str] = &[
    "md",
    "mdx",
    "html",
    "htm",
    "xhtml",
    "css",
    "scss",
    "sass",
    "less",
    "js",
    "mjs",
    "cjs",
    "ts",
    "jsx",
    "tsx",
    "vue",
    "svelte",
    "json",
    "excalidraw",
    "svg",
    "xml",
    "txt",
    "yaml",
    "yml",
    "toml",
    "tex",
    "ltx",
    "bib",
    "typ",
    "py",
    "ipynb",
    "r",
    "jl",
    "rs",
    "c",
    "cpp",
    "h",
    "csv",
    "tsv",
];

fn has_extension(rel: &str, list: &[&str]) -> bool {
    let ext = extension(rel);
    list.iter().any(|e| ext.eq_ignore_ascii_case(e))
}

pub fn is_image(rel: &str) -> bool {
    has_extension(rel, IMAGES)
}

pub fn is_text_ref(rel: &str) -> bool {
    has_extension(rel, TEXT_REFS)
}

/// Whether `rel` is a PDF (its text is searchable).
pub fn is_pdf(rel: &str) -> bool {
    extension(rel).eq_ignore_ascii_case("pdf")
}

/// Display name: file name without a `.md` (or `.notebook`) extension.
/// Attachments keep theirs.
pub fn note_name(rel: &str) -> &str {
    let name = file_name(rel);
    if kind_of_file(rel) == FileKind::Note {
        &name[..name.len() - extension(rel).len() - 1]
    } else {
        name
    }
}

/// The `n`th alternative name for a taken path, as Obsidian numbers pasted
/// files: `img/pic.png` -> `img/pic 1.png`, `data` -> `data 1`,
/// `a.tar.gz` -> `a.tar 1.gz`. `n = 0` is the path itself.
pub fn numbered(rel: &str, n: u32) -> String {
    if n == 0 {
        return rel.to_string();
    }
    match extension(rel) {
        "" => format!("{rel} {n}"),
        ext => format!("{} {n}.{ext}", &rel[..rel.len() - ext.len() - 1]),
    }
}

/// Whether `rel` is a file inside the vault's `.attachments/` folder or a
/// subfolder-local `<dir>/.attachments/` folder, with no other dot-prefixed
/// components (and not a dot-file itself).
pub fn is_in_attachments_dir(rel: &str) -> bool {
    is_in_hidden_dir(rel, ATTACHMENTS)
}

/// Whether `rel` is a file inside a folder named `hidden`, its only
/// dot-prefixed component.
fn is_in_hidden_dir(rel: &str, hidden: &str) -> bool {
    let mut dotted = parent(rel).split('/').filter(|c| c.starts_with('.'));
    dotted.next() == Some(hidden) && dotted.next().is_none() && !file_name(rel).starts_with('.')
}

/// Whether `rel` is a PDF stored in a hidden `.pdf/` folder (e.g.
/// `.pdf/Book.pdf` or `Books/.pdf/Book.pdf`), with no other dot-prefixed
/// components.
pub fn is_in_hidden_pdf_dir(rel: &str) -> bool {
    is_pdf(rel) && is_in_hidden_dir(rel, HIDDEN_PDF)
}

/// Whether `rel` is a folder path inside `.attachments` (strictly below the
/// root `.attachments`, or at/below a nested `<dir>/.attachments`) or a hidden
/// `.pdf` folder (`<dir>/.pdf` or root `.pdf`), with no other dot-prefixed
/// segments. Used to prune empty companion directories.
pub fn is_prunable_companion_dir(rel: &str) -> bool {
    if rel.is_empty() || rel == ATTACHMENTS {
        return false;
    }
    let mut saw_hidden = false;
    for part in rel.split('/') {
        if part.starts_with('.') {
            if (part == ATTACHMENTS || part == HIDDEN_PDF) && !saw_hidden {
                saw_hidden = true;
            } else {
                return false;
            }
        }
    }
    saw_hidden
}

/// `rel` is `root` itself or inside it.
pub fn is_within(rel: &str, root: &str) -> bool {
    rel.strip_prefix(root)
        .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

/// Parent folder, `""` for the vault root.
pub fn parent(rel: &str) -> &str {
    match rel.rfind('/') {
        Some(i) => &rel[..i],
        None => "",
    }
}

/// Key used to find candidate files for a link target: lowercase last path
/// segment with any `.md` stripped. `[[Folder/My Note]]` -> `my note`.
pub fn link_key(target: &str) -> String {
    let last = fold(target.rsplit('/').next().unwrap_or(target));
    match last.strip_suffix(".md") {
        Some(s) => s.to_string(),
        None => last,
    }
}

/// Comparison form of a name: Unicode NFC, lowercased. APFS treats names
/// that fold equal as the same file, so lookups must too (Finder often
/// writes NFD names while typed links are NFC).
pub fn fold(s: &str) -> String {
    if s.is_ascii() {
        return s.to_ascii_lowercase(); // already NFC
    }
    s.nfc().collect::<String>().to_lowercase()
}

/// Convert an absolute path inside `root` to a vault-relative path.
pub fn to_rel(root: &Path, abs: &Path) -> Option<String> {
    let rel = abs.strip_prefix(root).ok()?;
    let s = rel.to_str()?.replace(std::path::MAIN_SEPARATOR, "/");
    if s.is_empty() { None } else { Some(s) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn is_within_matches_whole_components() {
        assert!(is_within("a/b", "a"));
        assert!(is_within("a", "a"));
        assert!(!is_within("ab", "a"));
        assert!(!is_within("a", "a/b"));
    }

    #[test]
    fn validate_accepts_normal_paths() {
        assert_eq!(validate("a/b.md").unwrap(), "a/b.md");
        assert_eq!(validate("Folder/").unwrap(), "Folder");
        assert_eq!(validate("My Note.md").unwrap(), "My Note.md");
    }

    #[test]
    fn validate_rejects_escapes_and_garbage() {
        for bad in [
            "",
            "/etc/passwd",
            "../x.md",
            "a/../../x",
            "a//b",
            "./a",
            "a\\b",
            "a\0b",
        ] {
            assert!(validate(bad).is_err(), "{bad:?} should be rejected");
        }
    }

    #[test]
    fn ignore_rules() {
        assert!(is_ignored(".obsidian/app.json"));
        assert!(is_ignored("a/.git/HEAD"));
        assert!(is_ignored("a/.orchid-tmp-123"));
        assert!(!is_ignored("a/b.md"));
        // The hidden attachments folder is part of the vault, at the root
        // only, and dot-files inside it are still ignored.
        assert!(!is_ignored(".attachments"));
        assert!(!is_ignored(".attachments/Notes/Plan 1.png"));
        assert!(is_ignored(".attachments/.DS_Store"));
        assert!(is_ignored(".attachments/a/.orchid-new-1"));
        assert!(is_ignored("a/.attachments/x.png"));
        assert!(is_ignored(".Attachments/x.png"));
    }

    #[test]
    fn names_and_keys() {
        assert_eq!(kind_of_file("a/B.MD"), FileKind::Note);
        assert_eq!(kind_of_file("img.png"), FileKind::Attachment);
        assert_eq!(note_name("a/My Note.md"), "My Note");
        assert_eq!(note_name("a/pic.png"), "pic.png");
        assert_eq!(kind_of_file("a/Stats.Notebook"), FileKind::Note);
        assert_eq!(note_name("a/Stats.notebook"), "Stats");
        assert_eq!(link_key("Stats.notebook"), "stats.notebook");
        assert_eq!(parent("a/b/c.md"), "a/b");
        assert_eq!(parent("c.md"), "");
        assert_eq!(link_key("Folder/My Note"), "my note");
        assert_eq!(link_key("My Note.md"), "my note");
        assert_eq!(link_key("pic.PNG"), "pic.png");
        assert_eq!(extension(".hidden"), "");
        assert_eq!(fold("Cafe\u{301}.MD"), fold("café.md"));
        assert_eq!(link_key("Cafe\u{301}"), link_key("CAFÉ.md"));
    }

    /// Each file in `file-kinds.json` with what it is; `packages/shared`'s
    /// `paths.test.ts` checks the TypeScript rules against the same list.
    #[test]
    fn file_kinds_match_the_shared_fixture() {
        let fixture: std::collections::BTreeMap<String, Vec<String>> =
            serde_json::from_str(include_str!("../tests/fixtures/file-kinds.json")).unwrap();
        for (path, kinds) in fixture {
            let mut found = Vec::new();
            for (kind, is) in [
                ("markdown", has_extension(&path, MARKDOWN)),
                ("notebook", has_extension(&path, NOTEBOOK)),
                ("source", is_source(&path)),
                ("image", is_image(&path)),
                ("pdf", is_pdf(&path)),
            ] {
                if is {
                    found.push(kind);
                }
            }
            assert_eq!(found, kinds, "{path}");
            let note = kinds.iter().any(|k| k == "markdown" || k == "notebook");
            assert_eq!(kind_of_file(&path) == FileKind::Note, note, "{path}");
        }
    }

    /// The lists above for the UIs: written with `--features ts` (`bun run
    /// bindings`), as ts-rs writes the types; otherwise checked.
    #[test]
    fn export_bindings_file_kinds() {
        let mut ts = String::from(
            "// Generated from crates/orchid-core/src/paths.rs by `bun run bindings`. Do not edit.\n\
             // Extensions are lower case, without the dot.\n",
        );
        for (name, list) in [
            ("MARKDOWN_EXTENSIONS", MARKDOWN),
            ("NOTEBOOK_EXTENSIONS", NOTEBOOK),
            ("IMAGE_EXTENSIONS", IMAGES),
            ("SOURCE_EXTENSIONS", SOURCES),
            ("SOURCE_NAMES", SOURCE_NAMES),
        ] {
            let list = serde_json::to_string(list).unwrap();
            ts.push_str(&format!("export const {name} = {list};\n"));
        }
        let file = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../packages/shared/src/gen/fileKinds.ts");
        if cfg!(feature = "ts") {
            std::fs::write(&file, &ts).unwrap();
        }
        let written = std::fs::read_to_string(&file).unwrap();
        assert!(
            written.lines().eq(ts.lines()),
            "{} is out of date: run `bun run bindings` in app/",
            file.display()
        );
    }

    #[test]
    fn hidden_companion_folders() {
        assert!(is_in_attachments_dir(".attachments/a/pic.png"));
        assert!(is_in_attachments_dir("Notes/.attachments/pic.png"));
        assert!(!is_in_attachments_dir(".attachments"));
        assert!(!is_in_attachments_dir("a/pic.png"));
        assert!(!is_in_attachments_dir("a/.attachments/.DS_Store"));
        assert!(!is_in_attachments_dir("a/.attachments/.attachments/x.png"));
        assert!(!is_in_attachments_dir(".git/.attachments/x.png"));
        assert!(is_in_hidden_pdf_dir("Books/.pdf/Book.PDF"));
        assert!(!is_in_hidden_pdf_dir("Books/.pdf/notes.md"));
        assert!(!is_in_hidden_pdf_dir("Books/Book.pdf"));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn dataless_is_read_from_the_file_flags() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("n.md");
        std::fs::write(&file, "x").unwrap();
        let dataless = || is_dataless(&std::fs::symlink_metadata(&file).unwrap());
        assert!(!dataless());
        set_dataless(&file, true);
        assert!(dataless());
        set_dataless(&file, false);
        assert!(!dataless());
    }

    #[test]
    fn numbered_names() {
        assert_eq!(numbered("img/pic.png", 0), "img/pic.png");
        assert_eq!(numbered("img/pic.png", 2), "img/pic 2.png");
        assert_eq!(numbered("data", 1), "data 1");
        assert_eq!(numbered("a.tar.gz", 1), "a.tar 1.gz");
        assert_eq!(numbered("v1.2/notes", 3), "v1.2/notes 3");
    }
}
