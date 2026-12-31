//! A note changed on two machines before they synced leaves a copy beside it
//! (`Note.sync-conflict-20261225-122426-4EJVGB4.md`, Syncthing's name for the
//! text that lost). Both are made one again without asking: what each machine
//! changed since the text they shared, found in Note history, goes into the
//! note, and the copy into the Trash. Where they changed the same lines the
//! note's own stay; the copy's text is one of the note's versions. Two
//! copies of a PDF give one with both machines' highlights: what they shared
//! is the start of both files. A copy with nothing to go by (no history of
//! its note, or an image) is left where it is.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

use crossbeam_channel::RecvTimeoutError;
use orchid_core::{FileKind, Vault, VaultEvent};

use crate::history::History;

/// How long after a copy appears it is merged, by the machine whose text the
/// note kept: the sync writes the note and its copy one after the other.
const SETTLE: Duration = Duration::from_millis(if cfg!(test) { 100 } else { 3_000 });
/// The other machine waits longer, so that with Orchid open on both only one
/// merges: by then the copy is gone.
const SECOND: Duration = Duration::from_millis(if cfg!(test) { 600 } else { 60_000 });

/// The file `path` is a sync's copy of, or `None` if it isn't one.
pub fn original(path: &str) -> Option<String> {
    let at = path.rfind(".sync-conflict-")?;
    let tail = &path[at + ".sync-conflict-".len()..];
    let (stamp, extension) = match tail.find('.') {
        Some(dot) => tail.split_at(dot),
        None => (tail, ""),
    };
    let mut parts = stamp.split('-');
    let digits = |s: Option<&str>, n| {
        s.is_some_and(|s| s.len() == n && s.bytes().all(|b| b.is_ascii_digit()))
    };
    let device = |s: Option<&str>| {
        s.is_some_and(|s| s.len() == 7 && s.bytes().all(|b| b.is_ascii_alphanumeric()))
    };
    let named = !path[..at].is_empty() && !path[..at].ends_with('/');
    (named
        && digits(parts.next(), 8)
        && digits(parts.next(), 6)
        && device(parts.next())
        && parts.next().is_none())
    .then(|| format!("{}{extension}", &path[..at]))
}

/// Merge `vault`'s copies as they appear, and those already there, for as
/// long as it is open.
pub fn start(vault: &Arc<Vault>, history: History) {
    let events = vault.subscribe();
    let vault = Arc::downgrade(vault);
    let _ = std::thread::Builder::new()
        .name("sync-conflicts".into())
        .spawn(move || {
            let mut due: HashMap<String, Instant> = HashMap::new();
            // Looked at once: one brought back from the Trash stays.
            let mut seen: HashSet<String> = HashSet::new();
            let mut note =
                |path: String, due: &mut HashMap<String, Instant>, vault: &Weak<Vault>| {
                    if original(&path).is_none() || !seen.insert(path.clone()) {
                        return;
                    }
                    let wait = match vault.upgrade() {
                        Some(v) if written_here(v.root(), &history, &path) => SECOND,
                        _ => SETTLE,
                    };
                    due.insert(path, Instant::now() + wait);
                };
            if vault.upgrade().is_some_and(|v| v.is_ready()) {
                for path in copies(&vault) {
                    note(path, &mut due, &vault);
                }
            }
            loop {
                let event = match due.values().min() {
                    Some(next) => events.recv_deadline(*next),
                    None => events.recv().map_err(|_| RecvTimeoutError::Disconnected),
                };
                match event {
                    Ok(VaultEvent::IndexReady) => {
                        for path in copies(&vault) {
                            note(path, &mut due, &vault);
                        }
                    }
                    Ok(VaultEvent::Added { path, kind }) if kind != FileKind::Folder => {
                        note(path, &mut due, &vault);
                    }
                    Ok(_) => {}
                    Err(RecvTimeoutError::Timeout) => {
                        let now = Instant::now();
                        let Some(vault) = vault.upgrade() else {
                            return;
                        };
                        due.retain(|path, at| {
                            if *at > now {
                                return true;
                            }
                            settle(&vault, &history, path);
                            false
                        });
                    }
                    // The vault was closed.
                    Err(RecvTimeoutError::Disconnected) => return,
                }
            }
        });
}

fn copies(vault: &Weak<Vault>) -> Vec<String> {
    let tree = vault.upgrade().and_then(|v| v.tree().ok());
    tree.into_iter()
        .flatten()
        .filter(|e| e.kind != FileKind::Folder && original(&e.path).is_some())
        .map(|e| e.path)
        .collect()
}

/// Whether the copy at `path` is this machine's text, and the note the other's.
fn written_here(root: &Path, history: &History, path: &str) -> bool {
    original(path).is_some_and(|note| {
        std::fs::read_to_string(root.join(path))
            .is_ok_and(|copy| history.texts(root, &note).contains(&copy))
    })
}

/// Make the copy at `path` and its note one; whether it could.
fn settle(vault: &Vault, history: &History, path: &str) -> bool {
    let root = vault.root();
    let Some(note) = original(path) else {
        return false;
    };
    let file = root.join(&note);
    if orchid_core::is_pdf(&note) {
        return settle_pdf(vault, &file, path);
    }
    let (Ok(current), Ok(copy)) = (
        std::fs::read_to_string(&file),
        std::fs::read_to_string(root.join(path)),
    ) else {
        return false;
    };
    let past = history.texts(root, &note);
    let Some(merged) = orchid_core::merge_sync_conflict(&past, &current, &copy) else {
        return false;
    };
    if merged != current {
        // Saved to since it was read: the next time the vault opens.
        if std::fs::read_to_string(&file).ok().as_deref() != Some(current.as_str()) {
            return false;
        }
        history.merged(root, &note, [current, copy, merged.clone()]);
        // As any other program's change: an open editor merges it in.
        if orchid_api::fs::write_whole(&file, merged).is_err() {
            return false;
        }
    }
    vault.delete(path).is_ok()
}

/// `settle` for a PDF. The file keeps every byte it had, with the copy's
/// highlights after them, and both machines make the same file of them.
fn settle_pdf(vault: &Vault, file: &Path, path: &str) -> bool {
    let (Ok(current), Ok(copy)) = (std::fs::read(file), std::fs::read(vault.root().join(path)))
    else {
        return false;
    };
    let Some(merged) = orchid_core::merge_pdfs(&current, &copy) else {
        return false;
    };
    if merged != current {
        // Saved to since it was read: the next time the vault opens.
        if std::fs::read(file).ok().as_ref() != Some(&current) {
            return false;
        }
        // As any other program's change: a view showing it loads it again.
        if orchid_api::fs::write_whole(file, merged).is_err() {
            return false;
        }
    }
    vault.delete(path).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_copy_is_known_by_its_name() {
        let of = |p: &str| original(p);
        assert_eq!(
            of("Books/study.sync-conflict-20261225-122426-4EJVGB4.notebook").as_deref(),
            Some("Books/study.notebook")
        );
        assert_eq!(
            of("a.b.sync-conflict-20261225-122426-4EJVGB4.md").as_deref(),
            Some("a.b.md")
        );
        assert_eq!(
            of("Makefile.sync-conflict-20261225-122426-4EJVGB4").as_deref(),
            Some("Makefile")
        );
        for not in [
            "How sync-conflict files work.md",
            "x.sync-conflict-2026-122426-4EJVGB4.md",
            "x.sync-conflict-20261225-122426-4EJVGB4 2.md",
            "x.sync-conflict-20261225-122426.md",
            "dir/.sync-conflict-20261225-122426-4EJVGB4.md",
        ] {
            assert_eq!(of(not), None, "{not}");
        }
    }

    struct Machine {
        _dir: tempfile::TempDir,
        vault: Arc<Vault>,
        history: History,
    }

    /// A vault whose note `N.md` held each of `texts` in turn.
    fn machine(texts: &[&str]) -> Machine {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("v");
        std::fs::create_dir(&root).unwrap();
        let history = History::new(&dir.path().join("data"), Vec::new);
        let root = root.canonicalize().unwrap();
        for text in texts {
            history.keep(&root, "N.md", (*text).to_string());
        }
        std::fs::write(root.join("N.md"), texts.last().unwrap()).unwrap();
        let vault = Vault::open(&root, &dir.path().join("cache"), Default::default()).unwrap();
        let vault = Arc::new(vault);
        while !vault.is_ready() || history.texts(&root, "N.md").len() < texts.len() {
            std::thread::sleep(Duration::from_millis(5));
        }
        Machine {
            _dir: dir,
            vault,
            history,
        }
    }

    const COPY: &str = "N.sync-conflict-20261225-122426-4EJVGB4.md";

    #[test]
    fn both_machines_changes_end_up_in_the_note_and_the_copy_in_the_trash() {
        let m = machine(&["a\nb\nc\n", "a here\nb\nc\n"]);
        let root = m.vault.root().to_path_buf();
        std::fs::write(root.join(COPY), "a\nb\nc there\n").unwrap();
        m.vault.rescan().unwrap();
        assert!(!written_here(&root, &m.history, COPY));
        assert!(settle(&m.vault, &m.history, COPY));
        let read = |p: &str| std::fs::read_to_string(root.join(p));
        assert_eq!(read("N.md").unwrap(), "a here\nb\nc there\n");
        assert!(read(COPY).is_err());
        assert_eq!(m.vault.trash().len(), 1);
        let texts = || m.history.texts(&root, "N.md");
        while texts().len() < 4 {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(texts().contains(&"a\nb\nc there\n".to_string()));
    }

    #[test]
    fn the_machine_whose_text_became_the_copy_merges_to_the_same_note() {
        let m = machine(&["a\nb\nc\n", "a\nb\nc there\n", "a here\nb\nc\n"]);
        let root = m.vault.root().to_path_buf();
        std::fs::write(root.join(COPY), "a\nb\nc there\n").unwrap();
        m.vault.rescan().unwrap();
        assert!(written_here(&root, &m.history, COPY));
        assert!(settle(&m.vault, &m.history, COPY));
        assert_eq!(
            std::fs::read_to_string(root.join("N.md")).unwrap(),
            "a here\nb\nc there\n"
        );
    }

    /// As Syncthing writes them, with the vault open and watched.
    #[test]
    fn copies_are_merged_as_they_arrive_on_either_machine() {
        let merged = "a here\nb\nc there\n";
        for here_wins in [true, false] {
            let m = machine(&["a\nb\nc\n", "a here\nb\nc\n"]);
            let root = m.vault.root().to_path_buf();
            start(&m.vault, m.history.clone());
            let (temp, there) = (root.join(".syncthing.N.md.tmp"), "a\nb\nc there\n");
            std::fs::write(&temp, there).unwrap();
            if here_wins {
                std::fs::rename(&temp, root.join(COPY)).unwrap();
            } else {
                std::fs::rename(root.join("N.md"), root.join(COPY)).unwrap();
                std::fs::rename(&temp, root.join("N.md")).unwrap();
            }
            let until = Instant::now() + Duration::from_secs(20);
            while root.join(COPY).exists() && Instant::now() < until {
                std::thread::sleep(Duration::from_millis(10));
            }
            assert!(!root.join(COPY).exists(), "here wins: {here_wins}");
            let note = std::fs::read_to_string(root.join("N.md")).unwrap();
            assert_eq!(note, merged, "here wins: {here_wins}");
            assert_eq!(m.vault.trash().len(), 1);
        }
    }

    #[test]
    fn with_no_text_both_started_from_the_copy_stays() {
        let m = machine(&["here\n"]);
        let root = m.vault.root().to_path_buf();
        std::fs::write(root.join(COPY), "there\n").unwrap();
        m.vault.rescan().unwrap();
        assert!(!settle(&m.vault, &m.history, COPY));
        assert_eq!(
            std::fs::read_to_string(root.join("N.md")).unwrap(),
            "here\n"
        );
        assert!(root.join(COPY).exists());
    }

    /// `pdf` with a highlight at `x` on its first page, saved as the viewer
    /// saves: the new objects after the bytes it had.
    fn highlighted(pdf: &[u8], x: usize) -> Vec<u8> {
        let mut out = pdf.to_vec();
        let page = out.len();
        out.extend(b"3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 5 0 R /Resources << /Font << /F1 7 0 R >> >> /Annots [8 0 R] >>\nendobj\n");
        let mark = out.len();
        out.extend(
            format!("8 0 obj\n<< /Type /Annot /Subtype /Highlight /Rect [{x} 700 {} 720] /C [1 1 0] >>\nendobj\n", x + 50)
                .bytes(),
        );
        let xref = out.len();
        let text = String::from_utf8_lossy(pdf);
        let prev = text.rsplit("startxref\n").next().unwrap();
        let prev = prev.lines().next().unwrap();
        out.extend(
            format!("xref\n3 1\n{page:010} 00000 n \n8 1\n{mark:010} 00000 n \ntrailer\n<< /Size 9 /Root 1 0 R /Prev {prev} >>\nstartxref\n{xref}\n%%EOF\n")
                .bytes(),
        );
        out
    }

    #[test]
    fn two_copies_of_a_pdf_become_one_with_both_highlights() {
        const PDF_COPY: &str = "Book.sync-conflict-20261225-122426-4EJVGB4.pdf";
        let m = machine(&["a\n"]);
        let root = m.vault.root().to_path_buf();
        let base = orchid_pdf::testing::two_page_pdf();
        std::fs::write(root.join("Book.pdf"), highlighted(&base, 72)).unwrap();
        std::fs::write(root.join(PDF_COPY), highlighted(&base, 300)).unwrap();
        m.vault.rescan().unwrap();
        assert!(settle(&m.vault, &m.history, PDF_COPY));
        let merged = std::fs::read(root.join("Book.pdf")).unwrap();
        assert!(merged.starts_with(&highlighted(&base, 72)));
        let text = String::from_utf8_lossy(&merged);
        for x in [72, 300] {
            let rect = format!("/Rect [{x} 700 {} 720]", x + 50);
            assert_eq!(text.matches(&rect).count(), 1, "{x}");
        }
        #[cfg(target_os = "macos")]
        assert_eq!(
            orchid_pdf::pdf_annotations(&root.join("Book.pdf")).map(|a| a.len()),
            Some(2)
        );
        assert!(!root.join(PDF_COPY).exists());
        assert_eq!(m.vault.trash().len(), 1);

        // Another book under a copy's name: both stay.
        std::fs::write(root.join(PDF_COPY), "%PDF-1.4 something else").unwrap();
        m.vault.rescan().unwrap();
        assert!(!settle(&m.vault, &m.history, PDF_COPY));
        assert!(root.join(PDF_COPY).exists());
    }
}
