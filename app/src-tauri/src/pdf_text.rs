//! Long PDFs' text for the copilot, kept with the app (never in the vault):
//! `<cache>/pdf-text/<vault key>/<path key>-<name>.txt`. The agent searches
//! and reads it with its own tools rather than getting it all in a prompt.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use orchid_api::hash::{fnv1a_64_hex, vault_key};
use orchid_api::{CmdError, CmdResult};
use parking_lot::Mutex;

#[derive(Clone, Copy, PartialEq, Eq)]
struct FileStamp {
    len: u64,
    mtime_ns: i128,
}

fn file_stamp(path: &Path) -> Option<FileStamp> {
    let meta = std::fs::metadata(path).ok()?;
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos() as i128)
        .unwrap_or(0);
    Some(FileStamp {
        len: meta.len(),
        mtime_ns,
    })
}

struct CachedPdf {
    stamp: FileStamp,
    pages: usize,
    utf16_len: usize,
    /// Saved `.txt` path when written to cache.
    saved_file: Option<PathBuf>,
    /// Inline text when small and not yet saved to disk.
    inline_text: Option<String>,
}

const MAX_CACHED_PDFS: usize = 64;

pub struct PdfTexts {
    dir: PathBuf,
    cache: Mutex<HashMap<PathBuf, CachedPdf>>,
}

impl PdfTexts {
    /// Stored under `cache_dir/pdf-text`.
    pub fn new(cache_dir: &Path) -> PdfTexts {
        PdfTexts {
            dir: cache_dir.join(crate::CACHE_PDF_TEXT),
            cache: Mutex::new(HashMap::new()),
        }
    }

    fn file(&self, root: &Path, path: &str) -> PathBuf {
        // The PDF's name keeps the file recognisable; the key keeps it unique.
        let name: String = Path::new(path)
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_default()
            .chars()
            .map(|c| {
                if c.is_alphanumeric() || " -_.".contains(c) {
                    c
                } else {
                    '_'
                }
            })
            .take(80)
            .collect();
        let folder = self.dir.join(vault_key(root));
        folder.join(format!(
            "{}-{name}.txt",
            &fnv1a_64_hex(path.as_bytes())[..8]
        ))
    }

    /// Write the text of the PDF at `path` (vault-relative) in the vault at
    /// `root`, replacing any earlier copy; returns the file.
    pub fn save(&self, root: &Path, path: &str, text: &str) -> CmdResult<PathBuf> {
        let file = self.file(root, path);
        orchid_api::fs::write_whole(&file, text).map_err(|e| CmdError::Io(e.to_string()))?;
        self.cache
            .lock()
            .retain(|_, entry| entry.saved_file.as_deref() != Some(file.as_path()));
        Ok(file)
    }

    fn lookup_cached(
        &self,
        disk_file: &Path,
        stamp: FileStamp,
        inline: bool,
        limit: usize,
    ) -> Option<PdfContext> {
        let (pages, utf16_len, saved_file, inline_text) = {
            let guard = self.cache.lock();
            let entry = guard.get(disk_file)?;
            if entry.stamp != stamp {
                return None;
            }
            (
                entry.pages,
                entry.utf16_len,
                entry.saved_file.clone(),
                entry.inline_text.clone(),
            )
        };
        if utf16_len == 0 {
            return Some(PdfContext::Inline {
                text: String::new(),
            });
        }
        let long = utf16_len > limit;
        if inline && !long {
            if let Some(text) = inline_text {
                return Some(PdfContext::Inline { text });
            }
            if let Some(saved) = saved_file
                && let Ok(text) = std::fs::read_to_string(&saved)
            {
                return Some(PdfContext::Inline { text });
            }
            return None;
        }
        if let Some(saved) = saved_file
            && saved.is_file()
        {
            return Some(PdfContext::Saved {
                file: saved.display().to_string(),
                pages,
                long,
            });
        }
        None
    }

    fn store_cached(&self, disk_file: PathBuf, entry: CachedPdf) {
        let mut guard = self.cache.lock();
        if guard.len() >= MAX_CACHED_PDFS && !guard.contains_key(&disk_file) {
            guard.clear();
        }
        guard.insert(disk_file, entry);
    }
}

/// Save a long PDF's text for the copilot to read; returns the file's
/// absolute path.
#[tauri::command]
pub async fn pdf_text_save<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    request: tauri::ipc::Request<'_>,
) -> CmdResult<String> {
    use tauri::Manager as _;
    let (path, text) = crate::commands::raw_text(&request, "path")?;
    crate::commands::blocking(move || {
        let shell = app.state::<crate::shell::Shell>();
        let file = shell.pdf_texts.save(shell.vault()?.root(), &path, &text)?;
        Ok(file.display().to_string())
    })
    .await
}

/// A PDF's text for the agent: short enough to send, or the file it was saved to.
#[derive(serde::Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(untagged)]
pub enum PdfContext {
    Inline {
        text: String,
    },
    Saved {
        file: String,
        pages: usize,
        long: bool,
    },
}

fn utf16_len(s: &str) -> usize {
    if s.is_ascii() {
        s.len()
    } else {
        s.encode_utf16().count()
    }
}

fn prepare_with_len(
    texts: &PdfTexts,
    root: &Path,
    path: &str,
    pages: &[String],
    inline: bool,
    limit: usize,
) -> CmdResult<(PdfContext, usize)> {
    let text = crate::pdf_search::format_pdf_pages(
        pages.iter().enumerate().map(|(i, s)| (i + 1, s.as_str())),
    );
    let len_u16 = utf16_len(&text);
    let long = len_u16 > limit;
    if text.is_empty() || (inline && !long) {
        return Ok((PdfContext::Inline { text }, len_u16));
    }
    let file = texts.save(root, path, &text)?;
    Ok((
        PdfContext::Saved {
            file: file.display().to_string(),
            pages: pages.iter().filter(|s| !s.trim().is_empty()).count(),
            long,
        },
        len_u16,
    ))
}

#[cfg(test)]
fn prepare(
    texts: &PdfTexts,
    root: &Path,
    path: &str,
    pages: &[String],
    inline: bool,
    limit: usize,
) -> CmdResult<PdfContext> {
    prepare_with_len(texts, root, path, pages, inline, limit).map(|(ctx, _)| ctx)
}

#[tauri::command]
pub async fn pdf_context<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    path: String,
    inline: bool,
    limit: usize,
) -> CmdResult<PdfContext> {
    use crate::CoreResultExt as _;
    use tauri::Manager as _;
    crate::commands::blocking(move || {
        let shell = app.state::<crate::shell::Shell>();
        let vault = shell.vault()?;
        let file = vault.disk_file(&path).into_cmd()?;
        let stamp = file_stamp(&file);
        if let Some(s) = stamp
            && let Some(hit) = shell.pdf_texts.lookup_cached(&file, s, inline, limit)
        {
            return Ok(hit);
        }
        let pages = crate::pdf_search::pdf_pages(&file)
            .ok_or_else(|| CmdError::Io(format!("Couldn't read {path}")))?;
        let (ctx, utf16_len) =
            prepare_with_len(&shell.pdf_texts, vault.root(), &path, &pages, inline, limit)?;
        if let Some(s) = stamp {
            let entry = match &ctx {
                PdfContext::Inline { text } => CachedPdf {
                    stamp: s,
                    pages: pages.iter().filter(|p| !p.trim().is_empty()).count(),
                    utf16_len,
                    saved_file: None,
                    inline_text: Some(text.clone()),
                },
                PdfContext::Saved {
                    file: saved,
                    pages: non_empty,
                    ..
                } => CachedPdf {
                    stamp: s,
                    pages: *non_empty,
                    utf16_len,
                    saved_file: Some(PathBuf::from(saved)),
                    inline_text: None,
                },
            };
            shell.pdf_texts.store_cached(file, entry);
        }
        Ok(ctx)
    })
    .await
}

/// A page window for the prompt, or 1-based ACP lines. Stop reading once
/// the requested range ends, even when the cache holds a whole textbook.
fn read_range(
    file: &Path,
    page: Option<usize>,
    line: Option<usize>,
    limit: Option<usize>,
) -> std::io::Result<String> {
    use std::io::{BufRead, BufReader};
    if limit == Some(0) {
        return Ok(String::new());
    }
    let mut reader = BufReader::new(std::fs::File::open(file)?);
    let mut buf = String::new();
    let mut out = String::new();
    let start = line.unwrap_or(1).max(1);
    let end = start.saturating_add(limit.unwrap_or(usize::MAX));
    let mut selected = false;
    for n in 1.. {
        if page.is_none() && n >= end {
            break;
        }
        buf.clear();
        if reader.read_line(&mut buf)? == 0 {
            break;
        }
        if let Some(page) = page {
            if let Some(p) = buf
                .trim_end_matches(['\r', '\n'])
                .strip_prefix("[Page ")
                .and_then(|s| s.strip_suffix(']'))
                .and_then(|s| s.parse::<usize>().ok())
            {
                if p > page.saturating_add(1) {
                    break;
                }
                selected = p.abs_diff(page) <= 1;
            }
            if selected {
                out.push_str(&buf);
                if out.len() > limit.unwrap_or(usize::MAX).saturating_mul(3) {
                    break;
                }
            }
        } else if n >= start {
            if n > start {
                out.push('\n');
            }
            out.push_str(buf.strip_suffix('\n').unwrap_or(&buf));
        }
    }
    if page.is_some() {
        out.truncate(out.trim_end().len());
        if let Some(max) = limit
            && out.encode_utf16().nth(max).is_some()
        {
            let mut left = max.saturating_sub(1);
            let cut = out
                .char_indices()
                .find(|(_, ch)| {
                    if ch.len_utf16() > left {
                        return true;
                    }
                    left -= ch.len_utf16();
                    false
                })
                .map_or(out.len(), |(i, _)| i);
            out.truncate(cut);
            out.truncate(out.trim_end().len());
            out.push('…');
        }
    }
    Ok(out)
}

#[tauri::command]
pub async fn pdf_context_read<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    path: String,
    page: Option<usize>,
    line: Option<usize>,
    limit: Option<usize>,
) -> CmdResult<tauri::ipc::Response> {
    use crate::CoreResultExt as _;
    use tauri::Manager as _;
    crate::commands::blocking(move || {
        let shell = app.state::<crate::shell::Shell>();
        let vault = shell.vault()?;
        vault.disk_file(&path).into_cmd()?;
        let file = shell.pdf_texts.file(vault.root(), &path);
        let text = read_range(&file, page, line, limit).map_err(|e| CmdError::Io(e.to_string()))?;
        Ok(tauri::ipc::Response::new(text.into_bytes()))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_pdf_gets_its_own_file_per_vault_and_a_new_save_replaces_it() {
        let cache = tempfile::tempdir().unwrap();
        let texts = PdfTexts::new(cache.path());
        let a = texts
            .save(Path::new("/v1"), "books/My Book.pdf", "one")
            .unwrap();
        assert!(a.starts_with(cache.path().join("pdf-text")));
        assert!(
            a.file_name()
                .unwrap()
                .to_string_lossy()
                .ends_with("-My Book.txt")
        );
        assert_eq!(
            texts
                .save(Path::new("/v1"), "books/My Book.pdf", "two")
                .unwrap(),
            a
        );
        assert_eq!(std::fs::read_to_string(&a).unwrap(), "two");
        assert_ne!(
            texts
                .save(Path::new("/v1"), "other/My Book.pdf", "x")
                .unwrap(),
            a
        );
        assert_ne!(
            texts
                .save(Path::new("/v2"), "books/My Book.pdf", "x")
                .unwrap(),
            a
        );
        // The UI's `pdfOfTextFile` reads this name back (agent.test.ts has the same one).
        let read_back = texts.save(Path::new("/v"), "Books/prob.pdf", "x").unwrap();
        assert!(read_back.ends_with("pdf-text/07d65007b49cb218/8ec0bf23-prob.txt"));
        // Odd characters in the name don't make a path.
        let odd = texts.save(Path::new("/v1"), "a/..\\x/y.pdf", "x").unwrap();
        assert_eq!(odd.parent(), a.parent());
    }

    #[test]
    fn extracted_pages_round_trip_through_context_and_line_reads() {
        let dir = tempfile::tempdir().unwrap();
        let pdf = dir.path().join("two.pdf");
        std::fs::write(&pdf, crate::pdf_search::tests::two_page_pdf()).unwrap();
        let pages = crate::pdf_search::pdf_pages(&pdf).unwrap();
        let texts = PdfTexts::new(dir.path());
        let expected = crate::pdf_search::extract_pdf_text(&pdf).unwrap();
        let PdfContext::Inline { text } =
            prepare(&texts, dir.path(), "two.pdf", &pages, true, 60_000).unwrap()
        else {
            panic!()
        };
        assert_eq!(text, expected);
        let PdfContext::Saved { file, pages, long } =
            prepare(&texts, dir.path(), "two.pdf", &pages, false, 60_000).unwrap()
        else {
            panic!()
        };
        assert_eq!(pages, 2);
        assert!(!long);
        let file = Path::new(&file);
        assert_eq!(read_range(file, None, None, None).unwrap(), expected);
        assert_eq!(
            read_range(file, None, Some(2), Some(2)).unwrap(),
            expected
                .split('\n')
                .skip(1)
                .take(2)
                .collect::<Vec<_>>()
                .join("\n")
        );
        assert_eq!(read_range(file, None, None, Some(0)).unwrap(), "");
        assert_eq!(read_range(file, None, Some(999), None).unwrap(), "");
        assert_eq!(
            read_range(file, Some(1), None, Some(12000)).unwrap(),
            expected
        );
    }

    #[test]
    fn sparse_pages_and_unicode_limits() {
        let dir = tempfile::tempdir().unwrap();
        let texts = PdfTexts::new(dir.path());
        let run = |pages: &[String], limit| {
            prepare(&texts, dir.path(), "x.pdf", pages, true, limit).unwrap()
        };
        assert!(matches!(run(&[" ".into()],0), PdfContext::Inline { text } if text.is_empty()));
        assert!(matches!(run(&["😀".into()], 11), PdfContext::Inline { .. }));
        assert!(matches!(
            run(&["😀".into()], 10),
            PdfContext::Saved { long: true, .. }
        ));
        let pages = ["first", "", "😀😀😀", "four", "five"].map(str::to_owned);
        let PdfContext::Saved { file, pages, long } = run(&pages, 1) else {
            panic!()
        };
        assert_eq!(pages, 4);
        assert!(long);
        let file = Path::new(&file);
        assert_eq!(
            read_range(file, Some(3), None, Some(12000)).unwrap(),
            "[Page 3]\n😀😀😀\n\n[Page 4]\nfour"
        );
        assert_eq!(
            read_range(file, Some(3), None, Some(13)).unwrap(),
            "[Page 3]\n😀…"
        );
    }
}
