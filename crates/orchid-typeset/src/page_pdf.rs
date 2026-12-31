//! Export as PDF for an HTML page: printed by headless Chrome (or a browser
//! built on it), as the vault's CV script (`render_pdf.py`) prints it, so the
//! two make the same PDF. Nothing opens on screen.

use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use orchid_api::process::{find_program, process_alive};

/// Chrome and the browsers built on it, first found first used: each app's
/// program, in /Applications or the user's own ~/Applications.
const BROWSERS: &[&str] = &[
    "Google Chrome.app/Contents/MacOS/Google Chrome",
    "Chromium.app/Contents/MacOS/Chromium",
    "Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "Brave Browser.app/Contents/MacOS/Brave Browser",
];

const TIMEOUT: Duration = crate::exec::LIMIT;

#[derive(Clone)]
pub struct PagePrinter {
    /// `<app cache>/print`: each print's throwaway profile and PDF, removed
    /// once read.
    scratch: PathBuf,
}

impl PagePrinter {
    pub fn new(scratch: PathBuf) -> PagePrinter {
        PagePrinter { scratch }
    }

    /// The page at `file` printed to a PDF, with Chrome looked up on `path`
    /// on Linux. An error says why, for the notice.
    pub fn print(&self, file: &Path, path: &OsStr) -> Result<Vec<u8>, String> {
        self.printed(path, |_| Ok(file.to_path_buf()))
    }

    /// `html`, a whole page, printed as `print` does a file.
    pub fn print_html(&self, html: &str, path: &OsStr) -> Result<Vec<u8>, String> {
        self.printed(path, |dir| {
            let file = dir.join("page.html");
            std::fs::write(&file, html).map_err(|e| e.to_string())?;
            Ok(file)
        })
    }

    /// The page `file` gives, told the print's own folder, printed to a PDF.
    fn printed(
        &self,
        path: &OsStr,
        file: impl FnOnce(&Path) -> Result<PathBuf, String>,
    ) -> Result<Vec<u8>, String> {
        let chrome = browser(path).ok_or("Export as PDF needs Google Chrome or Chromium")?;
        sweep(&self.scratch);
        static PRINTS: AtomicU64 = AtomicU64::new(0);
        let dir = self.scratch.join(format!(
            "{}-{}",
            std::process::id(),
            PRINTS.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let pdf = dir.join("page.pdf");
        let printed = file(&dir)
            .and_then(|file| {
                url::Url::from_file_path(&file)
                    .map_err(|()| format!("{} has no file URL", file.display()))
            })
            .and_then(|url| print_with(&chrome, &dir, &pdf, url.as_str()))
            .and_then(|()| std::fs::read(&pdf).map_err(|_| "Chrome made no PDF".to_string()));
        remove(&dir);
        printed
    }
}

/// The same browsers on Linux: their program names, looked up on the PATH.
const LINUX_BROWSERS: &[&str] = &[
    "google-chrome",
    "google-chrome-stable",
    "chromium",
    "chromium-browser",
    "microsoft-edge",
    "brave-browser",
];

/// The first of `BROWSERS` installed, then of `LINUX_BROWSERS` on `path`.
fn browser(path: &OsStr) -> Option<PathBuf> {
    let home = std::env::var_os("HOME").map(|h| Path::new(&h).join("Applications"));
    let roots: Vec<PathBuf> = [Some(PathBuf::from("/Applications")), home]
        .into_iter()
        .flatten()
        .collect();
    BROWSERS
        .iter()
        .flat_map(|app| roots.iter().map(move |root| root.join(app)))
        .find(|p| p.is_file())
        .or_else(|| {
            LINUX_BROWSERS
                .iter()
                .find_map(|name| find_program(name, path))
        })
}

/// Remove the folders in `scratch` left by an Orchid that quit or crashed
/// mid-print: each `<pid>-<n>` whose process has ended.
fn sweep(scratch: &Path) {
    for entry in std::fs::read_dir(scratch).into_iter().flatten().flatten() {
        let name = entry.file_name();
        let pid = name
            .to_string_lossy()
            .split('-')
            .next()
            .and_then(|p| p.parse().ok());
        if !pid.is_some_and(process_alive) {
            remove(&entry.path());
        }
    }
}

/// Remove `dir`, trying again for a moment while a browser helper that's
/// still ending writes into it.
fn remove(dir: &Path) {
    for _ in 0..20 {
        if std::fs::remove_dir_all(dir).is_ok() || !dir.exists() {
            return;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
}

/// Run `chrome` headless to print `url` to `pdf`, with a profile in `dir`
/// (the flags `render_pdf.py` uses, and none that would ask for the
/// keychain or start a crash reporter).
fn print_with(chrome: &Path, dir: &Path, pdf: &Path, url: &str) -> Result<(), String> {
    let mut command = Command::new(chrome);
    command
        .args([
            "--headless",
            "--disable-gpu",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-background-networking",
            "--use-mock-keychain",
            "--disable-breakpad",
            "--disable-crash-reporter",
            "--no-pdf-header-footer",
            "--print-to-pdf-no-header",
        ])
        .arg(format!("--user-data-dir={}", dir.join("profile").display()))
        .arg(format!("--print-to-pdf={}", pdf.display()))
        .arg(url);
    crate::exec::run_with_timeout(command, Instant::now() + TIMEOUT)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prints_an_a4_page_to_one_pdf_page_and_leaves_nothing_behind() {
        let path = std::env::var_os("PATH").unwrap_or_default();
        if browser(&path).is_none() {
            return; // no Chrome here: nothing to test
        }
        let root = tempfile::tempdir().unwrap();
        let page = root.path().join("CV page.html");
        std::fs::write(
            &page,
            "<style>@page { size: A4; margin: 0 } body { margin: 0 }</style><h1>Harry</h1>",
        )
        .unwrap();
        let printer = PagePrinter::new(root.path().join("print"));
        let pdf = printer.print(&page, &path).unwrap();
        assert!(pdf.starts_with(b"%PDF"), "{:?}", &pdf[..8.min(pdf.len())]);
        let text = String::from_utf8_lossy(&pdf);
        assert_eq!(
            text.matches("/Type /Page\n").count() + text.matches("/Type/Page/").count(),
            1
        );
        assert_eq!(
            std::fs::read_dir(root.path().join("print"))
                .unwrap()
                .count(),
            0
        );
    }

    #[test]
    fn prints_a_page_given_as_text_and_leaves_nothing_behind() {
        let path = std::env::var_os("PATH").unwrap_or_default();
        if browser(&path).is_none() {
            return; // no Chrome here: nothing to test
        }
        let root = tempfile::tempdir().unwrap();
        let printer = PagePrinter::new(root.path().join("print"));
        let pdf = printer.print_html("<h1>Note</h1>", &path).unwrap();
        assert!(pdf.starts_with(b"%PDF"), "{:?}", &pdf[..8.min(pdf.len())]);
        assert_eq!(
            std::fs::read_dir(root.path().join("print"))
                .unwrap()
                .count(),
            0
        );
    }

    #[cfg(unix)]
    #[test]
    fn sweep_removes_what_another_orchid_left_and_keeps_this_ones() {
        let scratch = tempfile::tempdir().unwrap();
        let mut ended = Command::new("true").spawn().unwrap();
        ended.wait().unwrap();
        let left = scratch.path().join(format!("{}-0", ended.id()));
        std::fs::create_dir_all(left.join("profile/Default")).unwrap();
        std::fs::write(left.join("profile/Default/Cookies"), "x").unwrap();
        let mine = scratch.path().join(format!("{}-7", std::process::id()));
        std::fs::create_dir_all(&mine).unwrap();
        sweep(scratch.path());
        assert!(!left.exists());
        assert!(mine.exists());
    }
}
