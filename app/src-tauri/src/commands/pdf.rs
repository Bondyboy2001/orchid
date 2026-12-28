use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::SystemTime;

use orchid_api::{CmdError, CmdResult};
use parking_lot::Mutex;
use tauri::ipc::Response;
use tauri::{AppHandle, Manager, Runtime};

use crate::pdf_kit::{self, PdfAnnotationEntry, PdfOutlineEntry, PdfPageSize};
use crate::shell::Shell;

use super::blocking;

const MAX_CACHED_RANGE_FILES: usize = 4;

struct CachedPdfFile {
    vault_root: PathBuf,
    rel_path: String,
    abs_path: PathBuf,
    file: Arc<std::fs::File>,
    len: u64,
    mtime: Option<SystemTime>,
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
}

impl CachedPdfFile {
    fn open(vault_root: PathBuf, rel_path: String, abs_path: PathBuf) -> CmdResult<Self> {
        let meta = std::fs::symlink_metadata(&abs_path).map_err(|e| CmdError::Io(e.to_string()))?;
        if meta.file_type().is_symlink() {
            return Err(CmdError::InvalidPath(rel_path));
        }
        let file = std::fs::File::open(&abs_path).map_err(|e| CmdError::Io(e.to_string()))?;
        let fmeta = file.metadata().map_err(|e| CmdError::Io(e.to_string()))?;
        #[cfg(unix)]
        let (dev, ino) = {
            use std::os::unix::fs::MetadataExt;
            (fmeta.dev(), fmeta.ino())
        };
        Ok(Self {
            vault_root,
            rel_path,
            abs_path,
            file: Arc::new(file),
            len: fmeta.len(),
            mtime: fmeta.modified().ok(),
            #[cfg(unix)]
            dev,
            #[cfg(unix)]
            ino,
        })
    }

    /// The file's length (u64, little-endian), then its first `chunk` bytes.
    fn head(&self, chunk: usize) -> CmdResult<Vec<u8>> {
        let take = self.len.min(chunk.max(1) as u64) as usize;
        let mut buf = vec![0u8; 8 + take];
        buf[..8].copy_from_slice(&self.len.to_le_bytes());
        read_exact_at_offset(&self.file, 0, &mut buf[8..])?;
        Ok(buf)
    }

    /// Bytes `begin..end`; an error past the end of the file.
    fn range(&self, begin: u64, end: u64) -> CmdResult<Vec<u8>> {
        if end < begin {
            return Err(CmdError::Io(format!("Invalid PDF range {begin}..{end}")));
        }
        if end > self.len {
            return Err(CmdError::Io(format!(
                "PDF range {begin}..{end} exceeds file length {}",
                self.len
            )));
        }
        let mut buf = vec![0u8; (end - begin) as usize];
        read_exact_at_offset(&self.file, begin, &mut buf)?;
        Ok(buf)
    }

    fn matches(&self, meta: &std::fs::Metadata) -> bool {
        if meta.file_type().is_symlink() || meta.len() != self.len {
            return false;
        }
        if meta.modified().ok() != self.mtime {
            return false;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            meta.dev() == self.dev && meta.ino() == self.ino
        }
        #[cfg(not(unix))]
        {
            true
        }
    }
}

/// Small bounded LRU of open vault PDF file descriptors for `pdf_read_range`,
/// avoiding per-256KB-chunk `disk_file_any` path/directory scans and `open`/`close` churn.
#[derive(Default)]
pub(crate) struct PdfRangeCache(Mutex<Vec<Arc<CachedPdfFile>>>);

impl PdfRangeCache {
    pub(crate) fn clear(&self) {
        self.0.lock().clear();
    }

    fn get(&self, vault_root: &Path, rel_path: &str) -> Option<Arc<CachedPdfFile>> {
        let mut entries = self.0.lock();
        let pos = entries
            .iter()
            .position(|e| e.vault_root == vault_root && e.rel_path == rel_path)?;
        if pos > 0 {
            let hit = entries.remove(pos);
            entries.insert(0, hit);
        }
        Some(entries[0].clone())
    }

    fn put(&self, entry: Arc<CachedPdfFile>) {
        let mut entries = self.0.lock();
        entries.retain(|e| !(e.vault_root == entry.vault_root && e.rel_path == entry.rel_path));
        entries.insert(0, entry);
        entries.truncate(MAX_CACHED_RANGE_FILES);
    }

    fn resolve_and_cache_early(
        &self,
        shell: &Shell,
        rel_path: &str,
    ) -> CmdResult<Arc<CachedPdfFile>> {
        let abs = shell.file_any_early(rel_path)?;
        let root = shell.known_root().ok_or(CmdError::NoVault)?;
        let entry = Arc::new(CachedPdfFile::open(root, rel_path.to_owned(), abs)?);
        self.put(entry.clone());
        Ok(entry)
    }

    fn get_or_open_early(&self, shell: &Shell, rel_path: &str) -> CmdResult<Arc<CachedPdfFile>> {
        if let Some(root) = shell.known_root()
            && let Some(cached) = self.get(&root, rel_path)
            && let Ok(meta) = std::fs::symlink_metadata(&cached.abs_path)
            && cached.matches(&meta)
        {
            return Ok(cached);
        }
        self.resolve_and_cache_early(shell, rel_path)
    }
}

fn read_exact_at_offset(file: &std::fs::File, offset: u64, buf: &mut [u8]) -> CmdResult<()> {
    if buf.is_empty() {
        return Ok(());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::FileExt;
        file.read_exact_at(buf, offset)
            .map_err(|e| CmdError::Io(e.to_string()))
    }
    #[cfg(not(unix))]
    {
        use std::io::{Read, Seek, SeekFrom};
        let mut clone = file.try_clone().map_err(|e| CmdError::Io(e.to_string()))?;
        clone
            .seek(SeekFrom::Start(offset))
            .map_err(|e| CmdError::Io(e.to_string()))?;
        clone
            .read_exact(buf)
            .map_err(|e| CmdError::Io(e.to_string()))
    }
}

#[derive(Debug, Clone, serde::Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct PdfPagesResult {
    pub total_pages: usize,
    pub from: usize,
    pub to: usize,
    pub text: String,
}

#[tauri::command]
pub async fn pdf_read_pages<R: Runtime>(
    app: AppHandle<R>,
    path: String,
    from: usize,
    to: usize,
) -> CmdResult<PdfPagesResult> {
    blocking(move || {
        let vault = app.state::<Shell>().vault()?;
        let file = crate::textbook::resolve_vault_pdf(&vault, &path).map_err(CmdError::Io)?;
        let (total_pages, pages) = crate::pdf_search::read_pdf_pages(&file, from, to)
            .ok_or_else(|| CmdError::Io(format!("Couldn't read {path}")))?;
        let text = crate::pdf_search::format_pdf_pages(pages.iter().map(|(p, t)| (*p, t.as_str())));
        Ok(PdfPagesResult {
            total_pages,
            from,
            to: to.min(total_pages),
            text,
        })
    })
    .await
}

#[tauri::command]
pub async fn pdf_extract_text<R: Runtime>(app: AppHandle<R>, path: String) -> CmdResult<Response> {
    blocking(move || {
        let vault = app.state::<Shell>().vault()?;
        let file = crate::textbook::resolve_vault_pdf(&vault, &path).map_err(CmdError::Io)?;
        let text = crate::pdf_search::extract_pdf_text(&file)
            .ok_or_else(|| CmdError::Io(format!("Couldn't read {path}")))?;
        Ok(Response::new(text.into_bytes()))
    })
    .await
}

#[tauri::command]
pub async fn pdf_outline<R: Runtime>(
    app: AppHandle<R>,
    path: String,
) -> CmdResult<Option<Vec<PdfOutlineEntry>>> {
    blocking(move || {
        let vault = app.state::<Shell>().vault()?;
        let file = crate::textbook::resolve_vault_pdf(&vault, &path).map_err(CmdError::Io)?;
        Ok(pdf_kit::pdf_outline(&file))
    })
    .await
}

#[tauri::command]
pub async fn pdf_annotations<R: Runtime>(
    app: AppHandle<R>,
    path: String,
) -> CmdResult<Option<Vec<PdfAnnotationEntry>>> {
    blocking(move || {
        let file = app.state::<Shell>().file_any_early(&path)?;
        Ok(pdf_kit::pdf_annotations(&file))
    })
    .await
}

#[tauri::command]
pub async fn pdf_page_sizes<R: Runtime>(
    app: AppHandle<R>,
    path: String,
) -> CmdResult<Option<Vec<PdfPageSize>>> {
    blocking(move || {
        let file = app.state::<Shell>().file_any_early(&path)?;
        Ok(pdf_kit::pdf_page_sizes(&file))
    })
    .await
}

#[tauri::command]
pub async fn pdf_page_image<R: Runtime>(
    app: AppHandle<R>,
    path: String,
    page: usize,
    width: usize,
) -> CmdResult<Response> {
    blocking(move || {
        let file = app.state::<Shell>().file_any_early(&path)?;
        Ok(Response::new(
            pdf_kit::pdf_page_png(&file, page, width).unwrap_or_default(),
        ))
    })
    .await
}

/// Open a vault PDF for exact byte-range reading (bypasses Tauri's `asset://`
/// 1000 KB range clamp and WebView HTTP cache). Returns `[len_le_u64][bytes]`.
#[tauri::command]
pub async fn pdf_open_range<R: Runtime>(
    app: AppHandle<R>,
    path: String,
    chunk_size: usize,
) -> CmdResult<Response> {
    blocking(move || {
        let shell = app.state::<Shell>();
        let entry = shell.pdf_ranges.resolve_and_cache_early(&shell, &path)?;
        Ok(Response::new(entry.head(chunk_size)?))
    })
    .await
}

/// Read exact bytes `[begin..end]` from a vault PDF for pdf.js range requests.
#[tauri::command]
pub async fn pdf_read_range<R: Runtime>(
    app: AppHandle<R>,
    path: String,
    begin: u64,
    end: u64,
) -> CmdResult<Response> {
    blocking(move || {
        let shell = app.state::<Shell>();
        let entry = shell.pdf_ranges.get_or_open_early(&shell, &path)?;
        Ok(Response::new(entry.range(begin, end)?))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn range_helpers_return_exact_unclamped_bytes_and_reject_oob() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("big.pdf");
        // Larger than Tauri asset.rs's 1000 * 1024 clamp.
        let size = 2 * 1024 * 1024 + 137;
        let data: Vec<u8> = (0..size).map(|i| (i % 251) as u8).collect();
        std::fs::write(&file, &data).unwrap();

        let pdf = CachedPdfFile::open(dir.path().into(), "big.pdf".into(), file).unwrap();
        let head = pdf.head(262_144).unwrap();
        let len = u64::from_le_bytes(head[..8].try_into().unwrap());
        assert_eq!(len, size as u64);
        assert_eq!(&head[8..], &data[..262_144]);

        let body = pdf.range(262_144, size as u64).unwrap();
        assert_eq!(body.len(), size - 262_144);
        assert_eq!(body.as_slice(), &data[262_144..]);

        assert!(pdf.range(10, 5).is_err());
        assert!(pdf.range(0, size as u64 + 1).is_err());
    }
}
