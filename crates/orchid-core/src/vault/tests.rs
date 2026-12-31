use std::fs;
use std::ops::ControlFlow;
use std::path::Path;
use std::time::{Duration, Instant};

use crossbeam_channel::Receiver;

use super::*;
use crate::index::FileRow;
use crate::vault::ops;
use crate::{ExactSearch, LinkKind};

struct Fixture {
    vault_dir: tempfile::TempDir,
    cache_dir: tempfile::TempDir,
}

impl Fixture {
    fn new(files: &[(&str, &str)]) -> Fixture {
        let f = Fixture {
            vault_dir: tempfile::tempdir().unwrap(),
            cache_dir: tempfile::tempdir().unwrap(),
        };
        for (p, t) in files {
            f.put(p, t);
        }
        f
    }

    fn root(&self) -> &Path {
        self.vault_dir.path()
    }

    fn put(&self, rel: &str, text: &str) {
        let p = self.root().join(rel);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, text).unwrap();
    }

    fn get(&self, rel: &str) -> String {
        fs::read_to_string(self.root().join(rel)).unwrap()
    }

    fn open(&self, watch: bool) -> Vault {
        let opts = VaultOptions {
            watch,
            background: false,
            delete_mode: DeleteMode::Permanent,
        };
        Vault::open(self.root(), self.cache_dir.path(), opts).unwrap()
    }
}

fn paths_of(v: &Vault) -> Vec<String> {
    v.tree().unwrap().into_iter().map(|e| e.path).collect()
}

#[test]
fn folder_lock_survives_reopening_and_moves_and_blocks_deleting_its_parent() {
    let f = Fixture::new(&[
        ("Books/Reading/notes.md", "notes"),
        ("Books/other.md", "other"),
    ]);
    {
        let vault = f.open(false);
        assert!(!vault.folder_lock("Books/Reading", None).unwrap());
        assert!(vault.folder_lock("Books/Reading", Some(true)).unwrap());
        assert!(f.root().join("Books/Reading/.orchid/locked").is_file());
    }
    let vault = f.open(false);
    assert!(vault.folder_lock("Books/Reading", None).unwrap());
    let target = if cfg!(any(target_os = "macos", target_os = "windows")) {
        "books"
    } else {
        "Books"
    };
    assert!(matches!(
        vault.check_delete(&["Books/other.md".into(), target.into()]),
        Err(Error::LockedFolder(p)) if p == "Books/Reading"
    ));
    assert!(matches!(
        vault.delete("Books/Reading"),
        Err(Error::LockedFolder(_))
    ));
    assert!(matches!(vault.delete("Books"), Err(Error::LockedFolder(_))));
    vault.delete("Books/Reading/notes.md").unwrap();
    vault.rename("Books", "Library", false).unwrap();
    assert!(vault.folder_lock("Library/Reading", None).unwrap());
    assert!(!vault.folder_lock("Library/Reading", Some(false)).unwrap());
    vault.delete("Library").unwrap();
    assert!(!f.root().join("Library").exists());
}

fn wait_for(rx: &Receiver<VaultEvent>, mut pred: impl FnMut(&VaultEvent) -> bool) -> VaultEvent {
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        match rx.recv_timeout(left) {
            Ok(e) if pred(&e) => return e,
            Ok(_) => {}
            Err(_) => panic!("timed out waiting for event"),
        }
    }
}

const HOME: &str = "# Home\nSee [[Alpha]], [[Alpha#Intro|intro]] and [md](notes/Alpha.md).\n";

fn standard() -> Fixture {
    Fixture::new(&[
        ("Home.md", HOME),
        (
            "notes/Alpha.md",
            "---\naliases: [First]\n---\n## Intro\nAlpha text.",
        ),
        ("notes/Beta.md", "Beta talks about Alpha and First things."),
        ("img/pic.png", "png"),
    ])
}

#[test]
fn open_builds_tree_and_lookups() {
    let f = standard();
    let v = f.open(false);
    assert!(v.is_ready());
    assert_eq!(
        paths_of(&v),
        vec![
            "Home.md",
            "img",
            "img/pic.png",
            "notes",
            "notes/Alpha.md",
            "notes/Beta.md"
        ]
    );
    assert_eq!(
        v.resolve("Home.md", "alpha", false).as_deref(),
        Some("notes/Alpha.md")
    );
    assert_eq!(v.quick_switch("first", 5)[0].path, "notes/Alpha.md");
    assert_eq!(v.read("Home.md").unwrap().text, HOME);
    assert!(matches!(
        v.read("../etc/passwd"),
        Err(Error::InvalidPath(_))
    ));
    assert!(matches!(v.read("nope.md"), Err(Error::NotFound(_))));
}

#[test]
fn reopen_uses_cache_and_catches_offline_changes() {
    let f = standard();
    drop(f.open(false));
    f.put("notes/New.md", "made while closed");
    fs::remove_file(f.root().join("notes/Beta.md")).unwrap();
    let v = f.open(false);
    let p = paths_of(&v);
    assert!(p.contains(&"notes/New.md".to_string()));
    assert!(!p.contains(&"notes/Beta.md".to_string()));
}

#[test]
fn corrupt_index_is_rebuilt() {
    let f = standard();
    drop(f.open(false));
    let vaults = f.cache_dir.path().join("vaults");
    let dir = fs::read_dir(&vaults)
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    fs::write(dir.join("index.sqlite"), b"this is not a database").unwrap();
    let _ = fs::remove_file(dir.join("index.sqlite-wal"));
    let v = f.open(false);
    assert_eq!(paths_of(&v).len(), 6);
}

#[test]
fn interrupted_index_update_triggers_full_rebuild() {
    let f = standard();
    {
        let v = f.open(false);
        // Simulate a crash between the SQLite commit and the search commit.
        v.inner
            .index
            .set_meta(crate::index::SEARCH_DIRTY, "1")
            .unwrap();
    }
    let v = f.open(false);
    assert_eq!(
        v.inner
            .index
            .meta(crate::index::SEARCH_DIRTY)
            .unwrap()
            .as_deref(),
        Some("0")
    );
    let mut hits = 0;
    v.search("alpha", 10, |_| {
        hits += 1;
        ControlFlow::Continue(())
    })
    .unwrap();
    assert!(hits > 0);
    assert_eq!(v.backlinks("notes/Alpha.md").unwrap().len(), 3);
}

#[test]
fn unicode_names_and_empty_vault() {
    let f = Fixture::new(&[
        ("Café 🌸/Ünïcode Nöte.md", "# Ö\n[[Other 日本]]"),
        ("Other 日本.md", "x"),
    ]);
    let v = f.open(false);
    assert_eq!(
        v.resolve("x.md", "ünïcode nöte", false).as_deref(),
        Some("Café 🌸/Ünïcode Nöte.md")
    );
    assert_eq!(v.backlinks("Other 日本.md").unwrap().len(), 1);
    assert_eq!(
        v.read("Café 🌸/Ünïcode Nöte.md").unwrap().text,
        "# Ö\n[[Other 日本]]"
    );
    assert_eq!(
        v.quick_switch("unicode", 5)[0].path,
        "Café 🌸/Ünïcode Nöte.md"
    );

    let empty = Fixture::new(&[]);
    let v = empty.open(false);
    assert!(v.tree().unwrap().is_empty());
    assert!(v.quick_switch("x", 5).is_empty());
    v.search("anything", 5, |_| ControlFlow::Continue(()))
        .unwrap();
}

#[test]
fn concurrent_saves_from_two_threads() {
    let f = Fixture::new(&[("a.md", "a0"), ("b.md", "b0")]);
    let v = std::sync::Arc::new(f.open(false));
    let handles: Vec<_> = ["a.md", "b.md"]
        .into_iter()
        .map(|p| {
            let v = v.clone();
            std::thread::spawn(move || {
                let mut hash = v.read(p).unwrap().hash;
                for i in 0..20 {
                    let text = format!("{p} v{i} [[{}]]", if p == "a.md" { "b" } else { "a" });
                    match v.write(p, &text, &hash).unwrap() {
                        WriteOutcome::Written { hash: h } => hash = h,
                        other => panic!("{other:?}"),
                    }
                }
            })
        })
        .collect();
    for h in handles {
        h.join().unwrap();
    }
    assert_eq!(f.get("a.md"), "a.md v19 [[b]]");
    assert_eq!(v.backlinks("a.md").unwrap().len(), 1);
    assert_eq!(v.backlinks("b.md").unwrap().len(), 1);
}

#[test]
fn mutations_and_reads_refuse_dot_paths() {
    let f = standard();
    f.put(".obsidian/app.json", "{}");
    let v = f.open(false);
    assert!(matches!(
        v.create(".obsidian/evil.md", "[[Home]]"),
        Err(Error::InvalidPath(_))
    ));
    assert!(matches!(
        v.create_folder(".git"),
        Err(Error::InvalidPath(_))
    ));
    assert!(matches!(
        v.write(".obsidian/app.json", "x", "h"),
        Err(Error::InvalidPath(_))
    ));
    assert!(matches!(v.delete(".git"), Err(Error::InvalidPath(_))));
    assert!(matches!(
        v.rename("Home.md", ".trash/Home.md", true),
        Err(Error::InvalidPath(_))
    ));
    assert!(matches!(
        v.read(".obsidian/app.json"),
        Err(Error::InvalidPath(_))
    ));
    assert!(f.root().join(".obsidian/app.json").exists());
    assert_eq!(v.backlinks("Home.md").unwrap().len(), 0);
}

#[test]
fn paths_through_symlinks_are_rejected() {
    let f = standard();
    let outside = tempfile::tempdir().unwrap();
    fs::write(outside.path().join("secret.txt"), "secret").unwrap();
    std::os::unix::fs::symlink(outside.path(), f.root().join("ext")).unwrap();
    let v = f.open(false);
    assert!(matches!(
        v.read("ext/secret.txt"),
        Err(Error::InvalidPath(_))
    ));
    assert!(matches!(
        v.create("ext/evil.md", "x"),
        Err(Error::InvalidPath(_))
    ));
    assert!(matches!(
        v.rename("Home.md", "ext/Home.md", true),
        Err(Error::InvalidPath(_))
    ));
    assert!(matches!(v.delete("ext"), Err(Error::InvalidPath(_))));
    assert!(!outside.path().join("evil.md").exists());
    assert!(outside.path().join("secret.txt").exists());
}

/// "docs/Paper.pdf" as typed in lower case, which only a Mac's
/// case-insensitive disk finds; Linux's needs the name as it is.
const ANY_CASE_PAPER: &str = if cfg!(target_os = "macos") {
    "docs/paper.pdf"
} else {
    "docs/Paper.pdf"
};

#[test]
fn replace_file_overwrites_only_an_existing_file() {
    let f = Fixture::new(&[("docs/Paper.pdf", "old")]);
    let v = f.open(false);
    let rx = v.subscribe();
    v.replace_file(ANY_CASE_PAPER, b"%PDF new", false, "main")
        .unwrap();
    assert_eq!(f.get("docs/Paper.pdf"), "%PDF new", "found in any case");
    let e = wait_for(&rx, |e| matches!(e, VaultEvent::Modified { .. }));
    assert!(
        matches!(e, VaultEvent::Modified { path, origin: Origin::Local, .. } if path == "docs/Paper.pdf")
    );
    assert!(matches!(
        v.replace_file("docs/Missing.pdf", b"x", false, "main"),
        Err(Error::NotFound(_))
    ));
    assert!(!f.root().join("docs/Missing.pdf").exists());
    assert!(matches!(
        v.replace_file("docs", b"x", false, "main"),
        Err(Error::InvalidPath(_))
    ));
    assert!(matches!(
        v.replace_file("../out.pdf", b"x", false, "main"),
        Err(Error::InvalidPath(_))
    ));
}

#[test]
fn replace_file_from_keeps_the_start_only_if_it_is_unchanged() {
    let f = Fixture::new(&[("docs/Paper.pdf", "%PDF-1.7 body %%EOF")]);
    let v = f.open(false);
    let rx = v.subscribe();
    let put =
        |from, check, rest: &[u8]| v.replace_file_from(ANY_CASE_PAPER, from, check, rest, "main");
    // An incremental save: the opened bytes, then more; "%%EOF" checked.
    assert_eq!(
        put(14, 5, b"%%EOF\nupdate %%EOF").unwrap(),
        FileReplaced::Written
    );
    assert_eq!(
        f.get("docs/Paper.pdf"),
        "%PDF-1.7 body %%EOF\nupdate %%EOF",
        "found in any case"
    );
    let e = wait_for(&rx, |e| matches!(e, VaultEvent::Modified { .. }));
    assert!(
        matches!(e, VaultEvent::Modified { path, origin: Origin::Local, .. } if path == "docs/Paper.pdf")
    );
    // A later save from the same opening: the earlier update goes.
    assert_eq!(
        put(14, 5, b"%%EOF\nagain %%EOF").unwrap(),
        FileReplaced::Written
    );
    assert_eq!(f.get("docs/Paper.pdf"), "%PDF-1.7 body %%EOF\nagain %%EOF");
    // Nothing after the checked bytes: back to them.
    assert_eq!(put(14, 5, b"%%EOF").unwrap(), FileReplaced::Written);
    assert_eq!(f.get("docs/Paper.pdf"), "%PDF-1.7 body %%EOF");
    // Changed elsewhere (or shorter): nothing written.
    f.put("docs/Paper.pdf", "%PDF-1.7 else %%EOX");
    assert_eq!(put(14, 5, b"%%EOF\nupdate").unwrap(), FileReplaced::No);
    assert_eq!(put(30, 5, b"%%EOF\nupdate").unwrap(), FileReplaced::No);
    assert_eq!(put(0, 9, b"short").unwrap(), FileReplaced::No);
    assert_eq!(f.get("docs/Paper.pdf"), "%PDF-1.7 else %%EOX");
    assert!(matches!(
        v.replace_file_from("docs/Missing.pdf", 0, 0, b"x", "main"),
        Err(Error::NotFound(_))
    ));
    assert!(matches!(
        v.replace_file_from("docs", 0, 0, b"x", "main"),
        Err(Error::InvalidPath(_))
    ));
    let leftovers = fs::read_dir(f.root().join("docs")).unwrap().count();
    assert_eq!(leftovers, 1, "no temp files left");
}

#[test]
fn a_pdf_saved_over_keeps_highlights_synced_to_it_while_it_was_open() {
    use crate::pdf_merge::tests::{base, edges, highlight, page, save};
    let opened = base(true, "4 0 R");
    let with = |n: u32| {
        save(
            &opened,
            &[page(&format!("4 0 R {n} 0 R")), (n, highlight(n, None))],
        )
    };
    let put_from = |v: &Vault, bytes: &[u8], window: &str| {
        let from = opened.len() as u64 - 10;
        v.replace_file_from("a.pdf", from, 10, &bytes[opened.len() - 10..], window)
            .unwrap()
    };
    let put = |v: &Vault, bytes: &[u8]| put_from(v, bytes, "main");
    let f = Fixture::new(&[("a.pdf", "")]);
    let file = f.root().join("a.pdf");
    fs::write(&file, &opened).unwrap();
    let v = f.open(false);
    let shown = || edges(&fs::read(&file).unwrap());
    // Its own saves replace each other: the highlight made first was undone.
    assert_eq!(put(&v, &with(6)), FileReplaced::Written);
    assert_eq!(put(&v, &with(7)), FileReplaced::Written);
    assert_eq!(shown(), [4, 7]);
    // Another machine's version arrives; the view saves before it has seen it.
    fs::write(&file, with(8)).unwrap();
    assert_eq!(put(&v, &with(7)), FileReplaced::Merged);
    assert_eq!(shown(), [4, 7, 8]);
    // And once more, still not having seen it: nothing twice, nothing lost.
    assert_eq!(put(&v, &with(7)), FileReplaced::Merged);
    assert_eq!(shown(), [4, 7, 8]);
    // Sent whole, unless it is to go back to just these bytes.
    fs::write(&file, with(8)).unwrap();
    let whole = |keep| v.replace_file("a.pdf", &with(7), keep, "main").unwrap();
    assert_eq!(whole(true), FileReplaced::Merged);
    assert_eq!(whole(false), FileReplaced::Written);
    assert_eq!(shown(), [4, 7]);
    // Another window's highlight, made since this one opened the PDF.
    assert_eq!(put_from(&v, &with(9), "window-1"), FileReplaced::Merged);
    assert_eq!(shown(), [4, 9, 7]);
    // Erased here as another machine's version, with it and one more, arrives.
    assert_eq!(whole(false), FileReplaced::Written);
    assert_eq!(put(&v, &with(6)), FileReplaced::Written);
    let synced = save(
        &with(6),
        &[page("4 0 R 6 0 R 8 0 R"), (8, highlight(8, None))],
    );
    fs::write(&file, synced).unwrap();
    assert_eq!(put(&v, &opened), FileReplaced::Merged);
    assert_eq!(shown(), [4, 8]);
}

#[test]
fn unlinked_mentions_look_for_the_name_without_its_extension() {
    let f = Fixture::new(&[
        ("Wave Model.notebook", "# %% python\n1\n"),
        ("Tide Report.qmd", "Text.\n"),
        ("Log.md", "Ran the wave model for the tide report.\n"),
    ]);
    let v = f.open(false);
    for path in ["Wave Model.notebook", "Tide Report.qmd"] {
        let hits = v.unlinked_mentions(path, 10).unwrap();
        let found: Vec<_> = hits.iter().map(|h| h.path.as_str()).collect();
        assert_eq!(found, ["Log.md"], "{path}");
    }
}

#[test]
fn numbered_files_never_overwrite() {
    let f = Fixture::new(&[("img/pic.png", "old"), ("data", "d"), ("a.tar.gz", "z")]);
    let v = f.open(false);
    let rx = v.subscribe();
    let png = [0x89, b'P', b'N', b'G', 0xff, 0x00];
    assert_eq!(
        v.create_numbered("img/pic.png", &png).unwrap(),
        "img/pic 1.png"
    );
    assert_eq!(
        v.create_numbered("img/pic.png", b"2").unwrap(),
        "img/pic 2.png"
    );
    assert_eq!(f.get("img/pic.png"), "old", "never overwritten");
    assert_eq!(fs::read(f.root().join("img/pic 1.png")).unwrap(), png);
    assert_eq!(v.create_numbered("data", b"x").unwrap(), "data 1");
    assert_eq!(v.create_numbered("a.tar.gz", b"x").unwrap(), "a.tar 1.gz");
    assert_eq!(
        v.create_numbered("img/new.png", b"x").unwrap(),
        "img/new.png"
    );
    assert_eq!(kind_of(&v, "img/pic 1.png"), FileKind::Attachment);
    let e = wait_for(&rx, |e| matches!(e, VaultEvent::Added { .. }));
    assert_eq!(
        e,
        VaultEvent::Added {
            path: "img/pic 1.png".into(),
            kind: FileKind::Attachment
        }
    );
    assert!(
        fs::read_dir(f.root().join("img")).unwrap().all(|e| !e
            .unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with('.')),
        "no temp files left behind"
    );
}

#[test]
fn the_hidden_attachments_folder_is_indexed_but_other_dot_folders_are_not() {
    let f = Fixture::new(&[
        ("Plan.md", "![[Plan 1.png]]"),
        (".attachments/Old/Old.png", "png"),
        (".attachments/.DS_Store", "x"),
        (".obsidian/app.json", "{}"),
    ]);
    let v = f.open(false);
    let tree = paths_of(&v);
    assert!(tree.contains(&".attachments".to_string()));
    assert!(tree.contains(&".attachments/Old/Old.png".to_string()));
    assert!(
        !tree
            .iter()
            .any(|p| p.contains(".DS_Store") || p.starts_with(".obsidian"))
    );

    // Created (with its folders), embedded by name, and renamed with links.
    assert_eq!(
        v.create_numbered(".attachments/Notes/Plan 1.png", b"png")
            .unwrap(),
        ".attachments/Notes/Plan 1.png"
    );
    assert_eq!(
        v.resolve("Plan.md", "Plan 1.png", false).as_deref(),
        Some(".attachments/Notes/Plan 1.png")
    );
    let report = v
        .rename(
            ".attachments/Notes/Plan 1.png",
            ".attachments/Notes/Roadmap 1.png",
            true,
        )
        .unwrap();
    assert_eq!(report.rewritten, ["Plan.md"]);
    assert_eq!(v.read("Plan.md").unwrap().text, "![[Roadmap 1.png]]");
    // Other hidden paths stay out of reach.
    assert!(matches!(
        v.create_numbered(".obsidian/x.png", b"x"),
        Err(Error::InvalidPath(_))
    ));
}

#[test]
fn attachments_create_folders_and_refuse_bad_paths() {
    let f = standard();
    let outside = tempfile::tempdir().unwrap();
    std::os::unix::fs::symlink(outside.path(), f.root().join("ext")).unwrap();
    let v = f.open(false);
    let rx = v.subscribe();
    assert_eq!(
        v.create_numbered("new/deep/a.bin", b"x").unwrap(),
        "new/deep/a.bin"
    );
    let mut added = Vec::new();
    while let Ok(e) = rx.try_recv() {
        if let VaultEvent::Added { path, kind } = e {
            added.push((path, kind));
        }
    }
    assert_eq!(
        added,
        vec![
            ("new".to_string(), FileKind::Folder),
            ("new/deep".to_string(), FileKind::Folder),
            ("new/deep/a.bin".to_string(), FileKind::Attachment),
        ]
    );
    for bad in [
        ".hidden/a.png",
        "img/.a.png",
        "../a.png",
        "/abs.png",
        "ext/a.png",
        "",
    ] {
        assert!(
            matches!(v.create_numbered(bad, b"x"), Err(Error::InvalidPath(_))),
            "{bad:?}"
        );
    }
    assert_eq!(fs::read_dir(outside.path()).unwrap().count(), 0);
}

#[test]
fn import_copies_an_outside_file_without_clobbering() {
    let f = standard();
    let outside = tempfile::tempdir().unwrap();
    let photo = outside.path().join("photo.jpg");
    fs::write(&photo, b"\xff\xd8jpeg").unwrap();
    let v = f.open(false);
    let file = |path: &str| Imported {
        path: path.into(),
        folder: false,
    };
    assert_eq!(v.import_file(&photo, "img").unwrap(), file("img/photo.jpg"));
    assert_eq!(
        v.import_file(&photo, "img/").unwrap(),
        file("img/photo 1.jpg")
    );
    assert_eq!(v.import_file(&photo, "").unwrap(), file("photo.jpg"));
    assert_eq!(
        v.import_file(&photo, "inbox/new").unwrap(),
        file("inbox/new/photo.jpg")
    );
    assert_eq!(
        fs::read(f.root().join("img/photo 1.jpg")).unwrap(),
        b"\xff\xd8jpeg"
    );
    assert!(photo.exists(), "the original stays");
    assert!(paths_of(&v).contains(&"inbox/new/photo.jpg".to_string()));
    assert!(matches!(
        v.import_file(&outside.path().join("missing.png"), "img"),
        Err(Error::NotFound(_))
    ));
    assert!(matches!(
        v.import_file(&photo, "../escape"),
        Err(Error::InvalidPath(_))
    ));
}

#[test]
fn import_copies_a_folder_with_its_contents_but_not_hidden_files_or_symlinks() {
    let f = standard();
    let outside = tempfile::tempdir().unwrap();
    let src = outside.path().join("Course");
    fs::create_dir_all(src.join("week 1/figs")).unwrap();
    fs::create_dir_all(src.join(".git")).unwrap();
    fs::create_dir_all(src.join("empty")).unwrap();
    fs::write(src.join("Index.md"), "# Course\n[[Lecture]]").unwrap();
    fs::write(src.join("week 1/Lecture.md"), "# Lecture").unwrap();
    fs::write(src.join("week 1/figs/plot.png"), b"png").unwrap();
    fs::write(src.join(".DS_Store"), b"x").unwrap();
    fs::write(src.join(".git/config"), b"x").unwrap();
    std::os::unix::fs::symlink(src.join("Index.md"), src.join("alias.md")).unwrap();
    let v = f.open(false);

    let folder = |path: &str| Imported {
        path: path.into(),
        folder: true,
    };
    assert_eq!(
        v.import_file(&src, "notes").unwrap(),
        folder("notes/Course")
    );
    // A second drop never merges into or replaces the first.
    assert_eq!(
        v.import_file(&src, "notes").unwrap(),
        folder("notes/Course 1")
    );

    let mut copied: Vec<String> = walkdir::WalkDir::new(f.root().join("notes/Course"))
        .min_depth(1)
        .into_iter()
        .map(|e| {
            let e = e.unwrap();
            let rel = e.path().strip_prefix(f.root()).unwrap();
            rel.to_string_lossy().into_owned()
        })
        .collect();
    copied.sort();
    assert_eq!(
        copied,
        [
            "notes/Course/Index.md",
            "notes/Course/empty",
            "notes/Course/week 1",
            "notes/Course/week 1/Lecture.md",
            "notes/Course/week 1/figs",
            "notes/Course/week 1/figs/plot.png",
        ]
    );
    // Indexed at once: the tree and link resolution know the new notes.
    let tree = paths_of(&v);
    assert!(tree.contains(&"notes/Course/week 1/figs/plot.png".to_string()));
    assert!(tree.contains(&"notes/Course 1/week 1/Lecture.md".to_string()));
    assert!(src.join("Index.md").exists(), "the original stays");
    // No staging folder left behind.
    let leftovers = fs::read_dir(f.root().join("notes"))
        .unwrap()
        .filter(|e| {
            e.as_ref()
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(".orchid")
        })
        .count();
    assert_eq!(leftovers, 0);
}

#[test]
fn import_refuses_a_folder_holding_the_vault() {
    let f = standard();
    let v = f.open(false);
    assert!(matches!(
        v.import_file(f.root(), "notes"),
        Err(Error::InvalidPath(_))
    ));
    assert!(matches!(
        v.import_file(f.root().parent().unwrap(), ""),
        Err(Error::InvalidPath(_))
    ));
}

fn temp_files(dir: &Path) -> Vec<(String, u64)> {
    fs::read_dir(dir)
        .map(|d| {
            d.filter_map(|e| e.ok())
                .filter_map(|e| {
                    let name = e.file_name().into_string().ok()?;
                    let len = e.metadata().ok()?.len();
                    name.starts_with(".orchid-").then_some((name, len))
                })
                .collect()
        })
        .unwrap_or_default()
}

#[test]
fn import_copies_before_taking_the_vault_lock() {
    let f = standard();
    let outside = tempfile::tempdir().unwrap();
    let big = outside.path().join("big.bin");
    fs::write(&big, vec![7u8; 1 << 20]).unwrap();
    let v = f.open(false);
    std::thread::scope(|s| {
        let held = v.inner.mutate.lock();
        let import = s.spawn(|| v.import_file(&big, "img"));
        // While another operation holds the lock, the copy is made anyway.
        eventually(|| {
            temp_files(&f.root().join("img"))
                .iter()
                .any(|(_, len)| *len == 1 << 20)
        });
        drop(held);
        assert_eq!(import.join().unwrap().unwrap().path, "img/big.bin");
    });
    assert!(temp_files(&f.root().join("img")).is_empty());
    assert_eq!(
        fs::read(f.root().join("img/big.bin")).unwrap().len(),
        1 << 20
    );
    assert!(paths_of(&v).contains(&"img/big.bin".to_string()));
}

#[test]
fn import_refuses_a_fifo_without_waiting_for_a_writer() {
    let f = standard();
    let outside = tempfile::tempdir().unwrap();
    let fifo = outside.path().join("pipe.png");
    let c = std::ffi::CString::new(fifo.to_str().unwrap()).unwrap();
    // SAFETY: a valid NUL-terminated path.
    assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o644) }, 0);
    let v = std::sync::Arc::new(f.open(false));
    let (tx, rx) = std::sync::mpsc::channel();
    let v2 = v.clone();
    std::thread::spawn(move || {
        let _ = tx.send(v2.import_file(&fifo, "img").map_err(|e| e.to_string()));
    });
    let got = rx
        .recv_timeout(Duration::from_secs(20))
        .expect("import blocked on a fifo");
    assert!(got.is_err(), "{got:?}");
    assert!(temp_files(&f.root().join("img")).is_empty());
}

// A Mac's disk ignores Unicode form and case; Linux's matches bytes.
#[cfg(target_os = "macos")]
#[test]
fn unicode_forms_and_case_map_to_the_name_on_disk() {
    let nfd = "Cafe\u{301}.md"; // as Finder often writes it
    let f = Fixture::new(&[(nfd, "coffee"), ("Home.md", "See [[Café]].")]);
    let v = f.open(false);
    assert_eq!(v.resolve("Home.md", "Café", false).as_deref(), Some(nfd));
    assert_eq!(
        v.backlinks("Café.md").unwrap().len(),
        1,
        "NFC path finds the NFD file"
    );
    let c = v.read("Café.md").unwrap();
    v.write("Café.md", "more coffee", &c.hash).unwrap();
    let c = v.read("home.md").unwrap();
    v.write("home.md", "See [[Café]] again.", &c.hash).unwrap();
    let tree = paths_of(&v);
    assert_eq!(
        tree,
        vec!["Cafe\u{301}.md".to_string(), "Home.md".to_string()],
        "no duplicate rows, spelling kept"
    );
    assert_eq!(f.get(nfd), "more coffee");
}

// On a Mac the test below checks this too.
#[cfg(not(target_os = "macos"))]
#[test]
fn saving_keeps_permissions() {
    use std::os::unix::fs::PermissionsExt;
    let f = Fixture::new(&[("private.md", "secret")]);
    let abs = f.root().join("private.md");
    fs::set_permissions(&abs, fs::Permissions::from_mode(0o600)).unwrap();
    let v = f.open(false);
    let c = v.read("private.md").unwrap();
    v.write("private.md", "still secret", &c.hash).unwrap();
    let mode = fs::metadata(&abs).unwrap().permissions().mode();
    assert_eq!(mode & 0o777, 0o600, "mode kept");
    assert_eq!(f.get("private.md"), "still secret");
}

// Extended attributes and creation time are carried over on a Mac only.
#[cfg(target_os = "macos")]
#[test]
fn saving_keeps_permissions_xattrs_and_creation_time() {
    use std::os::unix::fs::PermissionsExt;
    let f = Fixture::new(&[("private.md", "secret")]);
    let abs = f.root().join("private.md");
    fs::set_permissions(&abs, fs::Permissions::from_mode(0o600)).unwrap();
    let tag = std::process::Command::new("xattr")
        .args(["-w", "com.orchid.test", "kept"])
        .arg(&abs)
        .status()
        .unwrap();
    assert!(tag.success());
    let created = fs::metadata(&abs).unwrap().created().unwrap();

    let v = f.open(false);
    let c = v.read("private.md").unwrap();
    v.write("private.md", "still secret", &c.hash).unwrap();

    let meta = fs::metadata(&abs).unwrap();
    assert_eq!(meta.permissions().mode() & 0o777, 0o600, "mode kept");
    assert_eq!(meta.created().unwrap(), created, "creation time kept");
    let out = std::process::Command::new("xattr")
        .args(["-p", "com.orchid.test"])
        .arg(&abs)
        .output()
        .unwrap();
    assert_eq!(
        String::from_utf8_lossy(&out.stdout).trim(),
        "kept",
        "xattr kept"
    );
    assert_eq!(f.get("private.md"), "still secret");
}

fn kind_of(v: &Vault, path: &str) -> FileKind {
    v.tree()
        .unwrap()
        .into_iter()
        .find(|e| e.path == path)
        .unwrap()
        .kind
}

#[test]
fn rename_that_changes_extension_reindexes_the_file() {
    let f = Fixture::new(&[
        ("Target.md", "t"),
        ("draft.txt", "[[Target]]"),
        ("real.md", "[[Target]]"),
    ]);
    let v = f.open(false);
    v.rename("draft.txt", "draft.md", true).unwrap();
    assert_eq!(kind_of(&v, "draft.md"), FileKind::Note);
    v.rename("real.md", "real.txt", true).unwrap();
    assert_eq!(kind_of(&v, "real.txt"), FileKind::Attachment);
    assert_eq!(v.backlinks("Target.md").unwrap(), vec!["draft.md"]);
}

#[test]
fn external_rename_pairing_needs_same_kind_and_content() {
    let f = Fixture::new(&[("empty.md", ""), ("pic.png", "same bytes")]);
    let v = f.open(false);
    let rx = v.subscribe();
    // Create the new files before removing the old ones so Linux ext4/tmpfs
    // cannot reuse a freed inode and match them as an OS rename.
    f.put("other.md", "");
    f.put("note.md", "same bytes");
    fs::remove_file(f.root().join("empty.md")).unwrap();
    fs::remove_file(f.root().join("pic.png")).unwrap();
    v.inner
        .on_fs_events(fs_events(
            &f,
            &["empty.md", "other.md", "pic.png", "note.md"],
        ))
        .unwrap();
    let events: Vec<_> = rx.try_iter().collect();
    assert!(
        !events
            .iter()
            .any(|e| matches!(e, VaultEvent::Renamed { .. })),
        "{events:?}"
    );
    assert_eq!(kind_of(&v, "note.md"), FileKind::Note);
}

#[test]
fn search_dirty_flag_brackets_store_updates() {
    let f = standard();
    let v = f.open(false);
    let dirty = || v.inner.index.meta(crate::index::SEARCH_DIRTY).unwrap();
    v.inner
        .with_search_dirty(|| {
            assert_eq!(dirty().as_deref(), Some("1"));
            Ok(())
        })
        .unwrap();
    assert_eq!(dirty().as_deref(), Some("0"));
    let failed: Result<()> = v
        .inner
        .with_search_dirty(|| Err(Error::Search("boom".into())));
    assert!(failed.is_err());
    assert_eq!(
        dirty().as_deref(),
        Some("1"),
        "left dirty so the next open rebuilds"
    );
}

#[test]
fn save_survives_lost_search_directory() {
    let f = Fixture::new(&[("study.md", "original")]);
    let v = f.open(false);
    v.inner.search.retire_idle_writer();
    fs::remove_dir_all(&v.inner.search_dir).unwrap();
    let rx = v.subscribe();
    let mut hash = v.read("study.md").unwrap().hash;
    for text in ["first edit", "zebrafinch"] {
        let WriteOutcome::Written { hash: saved } = v.write("study.md", text, &hash).unwrap()
        else {
            panic!("unexpected conflict");
        };
        hash = saved;
        assert_eq!(f.get("study.md"), text);
        assert!(matches!(rx.try_recv(), Ok(VaultEvent::Modified { .. })));
    }
    drop(v);
    let v = f.open(false);
    assert_eq!(search_paths(&v, "zebrafinch"), ["study.md"]);
}

#[test]
fn a_save_is_searchable_at_once_and_committed_once_saves_pause() {
    let f = standard();
    let v = f.open(false);
    let dirty = || v.inner.index.meta(crate::index::SEARCH_DIRTY).unwrap();
    let note = v.read("notes/Beta.md").unwrap();
    v.write("notes/Beta.md", "zebrafinch", &note.hash).unwrap();
    assert_eq!(
        dirty().as_deref(),
        Some("1"),
        "a crash now rebuilds the search index"
    );
    let mut hits = Vec::new();
    v.search("zebrafinch", 10, |h| {
        hits.push(h.path);
        ControlFlow::Continue(())
    })
    .unwrap();
    assert_eq!(hits, ["notes/Beta.md"]);
    eventually(|| dirty().as_deref() == Some("0"));
}

#[test]
fn link_rewrites_skip_notes_edited_after_planning() {
    let f = Fixture::new(&[("s.md", "edited meanwhile [[A]]"), ("A.md", "")]);
    let v = f.open(false);
    let plan = ops::Plan {
        src: "s.md".into(),
        text: "as planned [[A]]".into(),
        edits: vec![ops::Edit {
            span: 13..14,
            target: "A.md".into(),
            wiki: true,
            only_if_retargeted: false,
        }],
    };
    let (rewritten, skipped) = v.inner.rewrite_planned(vec![plan]);
    assert!(rewritten.is_empty());
    assert_eq!(skipped, vec!["s.md"]);
    assert_eq!(f.get("s.md"), "edited meanwhile [[A]]");
}

#[test]
fn no_clobber_rename_refuses_an_existing_target() {
    let f = Fixture::new(&[("a.md", "a"), ("b.md", "b")]);
    let err = ops::rename_noclobber(&f.root().join("a.md"), &f.root().join("b.md")).unwrap_err();
    assert_eq!(err.kind(), std::io::ErrorKind::AlreadyExists);
    assert_eq!(
        (f.get("a.md"), f.get("b.md")),
        ("a".to_string(), "b".to_string())
    );
}

#[test]
fn moving_a_note_keeps_its_relative_links_and_indexes_new_folders() {
    let f = Fixture::new(&[
        (
            "a/x.md",
            "![](../attachments/pic.png) and [z](z.md) and [[Wiki]]",
        ),
        ("attachments/pic.png", "png"),
        ("a/z.md", "a"),
        ("b/z.md", "b"),
        ("Wiki.md", "w"),
    ]);
    let v = f.open(false);
    let rx = v.subscribe();
    v.rename("a/x.md", "new/sub/x.md", true).unwrap();
    assert_eq!(
        f.get("new/sub/x.md"),
        "![](../../attachments/pic.png) and [z](../../a/z.md) and [[Wiki]]"
    );
    let targets: Vec<_> = v
        .outgoing("new/sub/x.md")
        .unwrap()
        .into_iter()
        .map(|o| o.target_path)
        .collect();
    assert_eq!(
        targets,
        vec![
            Some("attachments/pic.png".into()),
            Some("a/z.md".into()),
            Some("Wiki.md".into())
        ]
    );
    let tree = paths_of(&v);
    assert!(tree.contains(&"new".to_string()) && tree.contains(&"new/sub".to_string()));
    let added: Vec<_> = rx
        .try_iter()
        .filter_map(|e| match e {
            VaultEvent::Added { path, .. } => Some(path),
            _ => None,
        })
        .collect();
    assert!(
        added.contains(&"new".to_string()) && added.contains(&"new/sub".to_string()),
        "{added:?}"
    );
}

#[test]
fn closing_during_first_index_releases_the_vault_for_reopen() {
    let f = Fixture::new(&[]);
    for i in 0..375 {
        f.put(&format!("n/{i}.md"), "[[x]] some words");
    }
    drop(open_in_background(&f));
    let v = f.open(false); // must not fail on a still-held index lock
    assert_eq!(v.tree().unwrap().len(), 376);
}

fn open_in_background(f: &Fixture) -> Vault {
    let opts = VaultOptions {
        watch: false,
        background: true,
        delete_mode: DeleteMode::Permanent,
    };
    Vault::open(f.root(), f.cache_dir.path(), opts).unwrap()
}

/// Holds a vault's first index after its first chunk until dropped.
struct Held(PathBuf);

impl Drop for Held {
    fn drop(&mut self) {
        super::HOLD_FIRST_INDEX
            .lock()
            .unwrap()
            .retain(|p| p != &self.0);
    }
}

/// Open `f` with its first index held midway. (Bound as `(v, held)`, `held`
/// drops first: dropping the vault waits for the index.)
fn open_held(f: &Fixture) -> (Vault, Held) {
    let root = f.root().canonicalize().unwrap();
    super::HOLD_FIRST_INDEX.lock().unwrap().push(root.clone());
    let held = Held(root);
    (open_in_background(f), held)
}

/// Wait until a held first index has written its first chunk.
fn wait_for_index_midway(v: &Vault) {
    eventually(|| {
        let stamps = v.inner.index.stamps().unwrap();
        stamps.values().any(|s| s.mtime_ns != sync::PLACEHOLDER)
    });
}

#[test]
fn the_quick_switcher_finds_names_during_a_bulk_first_index() {
    let f = Fixture::new(&[]);
    for i in 0..1000 {
        f.put(&format!("n/{i:05}.md"), "plain note");
    }
    let (v, held) = open_held(&f);
    let rx = v.subscribe();
    wait_for_index_midway(&v);
    assert!(!v.is_ready());
    drop(held);
    assert_eq!(v.quick_switch("00999", 5)[0].path, "n/00999.md");
    wait_for(&rx, |e| matches!(e, VaultEvent::IndexReady));
    assert_eq!(v.quick_switch("00999", 5)[0].path, "n/00999.md");
}

#[test]
fn a_save_during_the_first_index_does_not_wait_for_it() {
    let f = Fixture::new(&[]);
    for i in 0..1000 {
        f.put(&format!("n/{i:05}.md"), "plain note");
    }
    let (v, held) = open_held(&f);
    let rx = v.subscribe();
    wait_for_index_midway(&v);
    let out = v
        .write("n/00999.md", "saved during the index", &hex(b"plain note"))
        .unwrap();
    assert!(matches!(out, WriteOutcome::Written { .. }));
    assert!(
        !v.is_ready(),
        "the save did not wait for the whole first index"
    );
    drop(held);
    let mut saved_before_ready = false;
    loop {
        match wait_for(&rx, |_| true) {
            VaultEvent::IndexReady => break,
            VaultEvent::Added { path, .. } | VaultEvent::Modified { path, .. }
                if path == "n/00999.md" =>
            {
                saved_before_ready = true
            }
            _ => {}
        }
    }
    assert!(saved_before_ready);
    assert_eq!(search_paths(&v, "saved during"), vec!["n/00999.md"]);
    assert!(!search_paths(&v, "plain note").contains(&"n/00999.md".to_string()));
}

/// A note's links, in order: the path each resolves to.
type Links = Vec<Option<String>>;

/// Everything a vault reports that the index derives from disk.
#[derive(Debug, PartialEq)]
struct Snapshot {
    tree: Vec<FileRow>,
    outgoing: Vec<(String, Links)>,
    backlinks: Vec<(String, Vec<String>)>,
    search: Vec<(String, Vec<String>)>,
    switch: Vec<(String, Vec<String>)>,
}

fn snapshot(v: &Vault, queries: &[&str], notes: &[&str]) -> Snapshot {
    // A folder's stored mtime is not refreshed when its children change.
    let tree: Vec<FileRow> = v
        .inner
        .index
        .files()
        .unwrap()
        .into_iter()
        .map(|e| FileRow {
            mtime_ns: if e.kind == FileKind::Folder {
                0
            } else {
                e.mtime_ns
            },
            ..e
        })
        .collect();
    let outgoing = tree
        .iter()
        .filter(|e| e.kind == FileKind::Note)
        .map(|e| {
            let links = v.outgoing(&e.path).unwrap();
            let links = links.into_iter().map(|l| l.target_path);
            (e.path.clone(), links.collect())
        })
        .collect();
    let backlinks = notes
        .iter()
        .map(|n| (n.to_string(), v.backlinks(n).unwrap_or_default()))
        .collect();
    let search = queries
        .iter()
        .map(|q| {
            let mut got = Vec::new();
            v.search(q, 100_000, |h| {
                got.push(h.path);
                ControlFlow::Continue(())
            })
            .unwrap();
            got.sort();
            (q.to_string(), got)
        })
        .collect();
    let switch = queries
        .iter()
        .map(|q| {
            let mut got: Vec<String> = v.quick_switch(q, 20).into_iter().map(|m| m.path).collect();
            got.sort();
            (q.to_string(), got)
        })
        .collect();
    Snapshot {
        tree,
        outgoing,
        backlinks,
        search,
        switch,
    }
}

#[test]
fn edits_during_the_first_index_end_as_a_fresh_index_would() {
    let f = Fixture::new(&[("hub.md", "the hub")]);
    let n = 750;
    let text = |i: usize| {
        format!(
            "note {i} links [[{:05}]] and [[hub]] #t{}",
            (i * 7) % n,
            i % 5
        )
    };
    for i in 0..n {
        f.put(&format!("n/{i:05}.md"), &text(i));
    }
    let (v, held) = open_held(&f);
    wait_for_index_midway(&v);
    let hash = |i: usize| hex(text(i).as_bytes());
    v.write("n/00749.md", "rewritten [[hub]] #fresh", &hash(749))
        .unwrap();
    assert!(!v.is_ready(), "edits run during the first index");
    drop(held);
    v.write("n/00000.md", "early rewrite [[00748]] #fresh", &hash(0))
        .unwrap();
    v.create(
        "new/created.md",
        "links to [[00748]], [[renamed]] and [[hub]]",
    )
    .unwrap();
    v.rename("n/00747.md", "moved/renamed.md", false).unwrap();
    v.rename("n/00001.md", "moved/early.md", false).unwrap();
    v.delete("n/00746.md").unwrap();
    v.delete("n/00002.md").unwrap();
    v.create_folder("empty/folder").unwrap();
    v.create_numbered("img/p.png", b"png").unwrap();
    f.put("n/00744.md", "changed behind its back #outside");
    v.rescan().ok(); // a full rescan in the middle of the first index
    v.rename("n/00745.md", "moved/with-links.md", true).unwrap();
    v.write("moved/renamed.md", "renamed then edited #fresh", &hash(747))
        .unwrap();
    eventually(|| v.is_ready());

    let queries = [
        "rewritten",
        "#fresh",
        "#t1",
        "behind",
        "#outside",
        "renamed",
        "00745",
        "hub",
    ];
    let notes = [
        "hub.md",
        "n/00748.md",
        "moved/renamed.md",
        "moved/with-links.md",
        "n/00746.md",
    ];
    let got = snapshot(&v, &queries, &notes);
    let fresh_cache = tempfile::tempdir().unwrap();
    let opts = VaultOptions {
        watch: false,
        background: false,
        delete_mode: DeleteMode::Permanent,
    };
    let fresh = Vault::open(f.root(), fresh_cache.path(), opts).unwrap();
    let want = snapshot(&fresh, &queries, &notes);
    assert_eq!(got.tree, want.tree);
    assert_eq!(got.outgoing, want.outgoing);
    assert_eq!(got, want);
    assert!(got.tree.iter().any(|e| e.path == "moved/with-links.md"));
}

#[test]
fn renaming_a_folder_not_indexed_yet_during_the_first_index_keeps_its_notes() {
    let f = Fixture::new(&[]);
    for d in 0..25 {
        for i in 0..40 {
            f.put(&format!("d{d:03}/n{i:02}.md"), &format!("note {d} {i}"));
        }
    }
    let (v, held) = open_held(&f);
    wait_for_index_midway(&v);
    let stamps = v.inner.index.stamps().unwrap();
    let unread = |p: &str| stamps[p].mtime_ns == sync::PLACEHOLDER;
    let pick = (0..25)
        .map(|d| format!("d{d:03}"))
        .find(|d| unread(d) && unread(&format!("{d}/n00.md")))
        .expect("a folder not written yet");
    v.rename(&pick, "moved", false).unwrap();
    assert!(!v.is_ready());
    drop(held);
    eventually(|| v.is_ready());
    let moved: Vec<String> = paths_of(&v)
        .into_iter()
        .filter(|p| p == "moved" || p.starts_with("moved/"))
        .collect();
    assert_eq!(moved.len(), 41, "{moved:?}");
    let d: usize = pick[1..].parse().unwrap();
    let hits = search_paths(&v, &format!("note {d} 7"));
    assert!(hits.contains(&"moved/n07.md".to_string()), "{hits:?}");
}

#[test]
fn a_first_index_that_panics_does_not_block_what_waits_for_it() {
    let f = Fixture::new(&[("a.md", "[[b]]"), ("b.md", "b")]);
    for i in 0..250 {
        f.put(&format!("n/{i}.md"), "x");
    }
    super::PANIC_IN_FIRST_INDEX
        .lock()
        .unwrap()
        .push(f.root().canonicalize().unwrap());
    let v = std::sync::Arc::new(open_in_background(&f));
    let (tx, rx) = std::sync::mpsc::channel();
    let v2 = v.clone();
    std::thread::spawn(move || {
        let rescanned = v2.rescan().is_ok();
        let renamed = v2.rename("a.md", "c.md", true).is_ok();
        let _ = tx.send((rescanned, renamed));
    });
    let (rescanned, renamed) = rx
        .recv_timeout(Duration::from_secs(60))
        .expect("rescan / rename waited forever for a first index that panicked");
    assert!(rescanned && renamed);
}

/// A vault where every tenth of `n` notes links to `t/Target.md`; returns
/// the linking notes.
fn linked_target_vault(n: usize) -> (Fixture, Vec<String>) {
    let f = Fixture::new(&[("t/Target.md", "target")]);
    let mut linking = Vec::new();
    for i in 0..n {
        let p = format!("n/{i:05}.md");
        if i.is_multiple_of(10) {
            f.put(&p, &format!("note {i} links [[Target]]"));
            linking.push(p);
        } else {
            f.put(&p, &format!("plain {i}"));
        }
    }
    (f, linking)
}

fn assert_links_follow_the_rename(f: &Fixture, v: &Vault, want: &[String], got: &RenameReport) {
    assert_eq!(got.rewritten, want, "notes indexed or not yet");
    eventually(|| v.is_ready());
    for p in want {
        assert!(f.get(p).ends_with("[[Renamed]]"), "{p}: {}", f.get(p));
    }
    assert_eq!(v.backlinks("t/Renamed.md").unwrap().len(), want.len());
}

#[test]
fn a_rename_that_updates_links_does_not_wait_for_the_first_index() {
    let (f, want) = linked_target_vault(750);
    let (v, held) = open_held(&f);
    wait_for_index_midway(&v);
    let report = v.rename("t/Target.md", "t/Renamed.md", true).unwrap();
    assert!(!v.is_ready(), "the rename did not wait for the first index");
    drop(held);
    assert_links_follow_the_rename(&f, &v, &want, &report);
}

#[test]
fn a_rename_that_updates_links_while_the_first_index_scans_finds_every_link() {
    let (f, want) = linked_target_vault(750);
    let v = open_in_background(&f);
    // Most likely before the scan has listed the files.
    let report = v.rename("t/Target.md", "t/Renamed.md", true).unwrap();
    assert_links_follow_the_rename(&f, &v, &want, &report);
}

#[test]
fn rescan_picks_up_changes_made_without_a_watcher() {
    let f = standard();
    let v = f.open(false);
    f.put("notes/Late.md", "[[Alpha]]");
    v.rescan().unwrap();
    assert!(paths_of(&v).contains(&"notes/Late.md".to_string()));
    assert_eq!(v.backlinks("notes/Alpha.md").unwrap().len(), 4);
}

#[test]
fn markdown_links_resolve_relative_to_the_note() {
    let f = Fixture::new(&[("sub/A.md", ""), ("sub/Other.md", ""), ("Other.md", "")]);
    let v = f.open(false);
    assert_eq!(
        v.resolve("sub/A.md", "Other.md", true).as_deref(),
        Some("sub/Other.md")
    );
    assert_eq!(
        v.resolve("sub/A.md", "../Other.md", true).as_deref(),
        Some("Other.md")
    );
    assert_eq!(
        v.resolve("sub/A.md", "Other.md", false).as_deref(),
        Some("Other.md"),
        "wiki: exact path first"
    );
}

#[test]
fn wiki_embeds_resolve_by_vault_path_and_markdown_embeds_beside_the_note() {
    let note = "![[sub/pic.png]]\n![](sub/pic.png)\n";
    let f = Fixture::new(&[("notes/a.md", note), ("notes/sub/pic.png", "png")]);
    let v = f.open(false);
    let targets = |v: &Vault| -> Vec<Option<String>> {
        let out = v.outgoing("notes/a.md").unwrap();
        out.into_iter().map(|l| l.target_path).collect()
    };
    // Only the note's own copy exists: the wiki embed finds it by suffix.
    let beside = Some("notes/sub/pic.png".to_string());
    assert_eq!(targets(&v), [beside.clone(), beside.clone()]);

    // A vault-root `sub/pic.png` appears: the wiki embed re-resolves to it
    // (`resolve_links`), the Markdown embed stays beside the note.
    f.put("sub/pic.png", "png");
    v.rescan().unwrap();
    let root = Some("sub/pic.png".to_string());
    assert_eq!(targets(&v), [root.clone(), beside.clone()]);

    // A fresh index (`sync`) agrees.
    drop(v);
    let v = f.open(false);
    assert_eq!(targets(&v), [root, beside]);

    // Renaming the root image rewrites only the wiki embed (to its now
    // unique name).
    v.rename("sub/pic.png", "sub/pic2.png", true).unwrap();
    assert_eq!(f.get("notes/a.md"), "![[pic2.png]]\n![](sub/pic.png)\n");
    // Renaming the note's copy rewrites only the Markdown embed.
    v.rename("notes/sub/pic.png", "notes/sub/pic3.png", true)
        .unwrap();
    assert_eq!(f.get("notes/a.md"), "![[pic2.png]]\n![](sub/pic3.png)\n");
}

#[test]
fn wiki_embeds_written_as_relative_paths_resolve_beside_the_note() {
    let note = "![[../attachments/pic.png]]\n![[./here.png]]\n";
    let f = Fixture::new(&[
        ("notes/a.md", note),
        ("attachments/pic.png", "png"),
        ("notes/here.png", "png"),
        ("here.png", "png"),
    ]);
    let v = f.open(false);
    let targets = |v: &Vault| -> Vec<Option<String>> {
        let out = v.outgoing("notes/a.md").unwrap();
        out.into_iter().map(|l| l.target_path).collect()
    };
    let want = [
        Some("attachments/pic.png".to_string()),
        Some("notes/here.png".to_string()),
    ];
    assert_eq!(targets(&v), want);
    assert!(v.link_health().unwrap().dead_links.is_empty());
    // Moving the note rewrites them, as their paths are relative to it.
    v.rename("notes/a.md", "deep/er/a.md", true).unwrap();
    let moved = v.outgoing("deep/er/a.md").unwrap();
    assert_eq!(
        moved.into_iter().map(|l| l.target_path).collect::<Vec<_>>(),
        want
    );
}

#[test]
fn a_vanished_vault_folder_is_never_recreated() {
    let f = standard();
    let v = f.open(false);
    let away = f.root().with_file_name(format!(
        "{}-moved",
        f.root().file_name().unwrap().to_string_lossy()
    ));
    fs::rename(f.root(), &away).unwrap();
    assert!(v.create("n0.md", "x").is_err());
    assert!(v.create_folder("dir").is_err());
    assert!(v.rename("Home.md", "Elsewhere.md", true).is_err());
    assert!(
        !f.root().exists(),
        "the vault folder must not come back as a near-empty copy"
    );
    fs::rename(&away, f.root()).unwrap();
    v.rescan().unwrap();
    assert_eq!(
        v.tree().unwrap().len(),
        6,
        "everything is still indexed after it returns"
    );
}

#[test]
fn backlinks_list_the_linking_note_once_per_link() {
    let f = standard();
    let v = f.open(false);
    let bl = v.backlinks("notes/Alpha.md").unwrap();
    assert_eq!(bl, vec!["Home.md"; 3]);
}

#[test]
fn write_saves_reindexes_and_detects_conflicts() {
    let f = standard();
    let v = f.open(false);
    let rx = v.subscribe();
    let c = v.read("notes/Beta.md").unwrap();
    let out = v
        .write("notes/Beta.md", "Now links [[Alpha]].", &c.hash)
        .unwrap();
    let WriteOutcome::Written { hash } = out else {
        panic!("{out:?}")
    };
    assert_eq!(f.get("notes/Beta.md"), "Now links [[Alpha]].");
    assert!(matches!(
        wait_for(&rx, |e| matches!(e, VaultEvent::Modified { .. })),
        VaultEvent::Modified {
            origin: Origin::Local,
            ..
        }
    ));
    assert_eq!(v.backlinks("notes/Alpha.md").unwrap().len(), 4);

    // Same text again is a no-op that still succeeds.
    assert_eq!(
        v.write("notes/Beta.md", "Now links [[Alpha]].", &hash)
            .unwrap(),
        WriteOutcome::Written { hash: hash.clone() }
    );

    // Someone else edits the file: our stale base hash is refused.
    f.put("notes/Beta.md", "external edit");
    let out = v.write("notes/Beta.md", "mine", &hash).unwrap();
    assert!(matches!(out, WriteOutcome::Conflict { .. }));
    assert_eq!(
        f.get("notes/Beta.md"),
        "external edit",
        "nothing overwritten"
    );

    fs::remove_file(f.root().join("notes/Beta.md")).unwrap();
    assert!(matches!(
        v.write("notes/Beta.md", "x", &hash),
        Err(Error::NotFound(_))
    ));
    let leftovers: Vec<_> = fs::read_dir(f.root().join("notes"))
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().starts_with(".orchid-tmp"))
        .collect();
    assert!(leftovers.is_empty());
}

#[test]
fn create_resolves_dangling_links_and_rejects_duplicates() {
    let f = Fixture::new(&[("Home.md", "[[Later]]")]);
    let v = f.open(false);
    assert_eq!(v.outgoing("Home.md").unwrap()[0].target_path, None);
    let rx = v.subscribe();
    v.create("deep/er/Later.md", "here").unwrap();
    assert_eq!(
        v.outgoing("Home.md").unwrap()[0].target_path.as_deref(),
        Some("deep/er/Later.md")
    );
    let mut added = Vec::new();
    while let Ok(VaultEvent::Added { path, .. }) = rx.try_recv() {
        added.push(path);
    }
    added.sort();
    assert_eq!(added, vec!["deep", "deep/er", "deep/er/Later.md"]);
    assert!(matches!(
        v.create("deep/er/Later.md", "again"),
        Err(Error::AlreadyExists(_))
    ));
    v.create_folder("empty").unwrap();
    assert!(paths_of(&v).contains(&"empty".to_string()));
}

#[test]
fn delete_folder_unresolves_links() {
    let f = standard();
    let v = f.open(false);
    let rx = v.subscribe();
    v.delete("notes").unwrap();
    assert!(!f.root().join("notes").exists());
    let mut removed = Vec::new();
    while let Ok(VaultEvent::Removed { path }) = rx.try_recv() {
        removed.push(path);
    }
    assert_eq!(removed, vec!["notes", "notes/Alpha.md", "notes/Beta.md"]);
    assert!(
        v.outgoing("Home.md")
            .unwrap()
            .iter()
            .all(|o| o.target_path.is_none())
    );
    assert!(matches!(v.delete("notes"), Err(Error::NotFound(_))));
}

#[test]
fn rename_rewrites_wiki_and_markdown_links() {
    let f = standard();
    let v = f.open(false);
    let report = v
        .rename("notes/Alpha.md", "archive/Omega Note.md", true)
        .unwrap();
    assert_eq!(report.rewritten, vec!["Home.md"]);
    assert_eq!(
        f.get("Home.md"),
        "# Home\nSee [[Omega Note]], [[Omega Note#Intro|intro]] and [md](archive/Omega%20Note.md).\n"
    );
    assert_eq!(v.backlinks("archive/Omega Note.md").unwrap().len(), 3);
    assert_eq!(v.quick_switch("omega", 5)[0].path, "archive/Omega Note.md");
    assert!(
        v.quick_switch("first", 5)
            .iter()
            .all(|m| m.path == "archive/Omega Note.md")
    );
    let mut found = Vec::new();
    v.search("omega", 10, |h| {
        found.push(h.path);
        ControlFlow::Continue(())
    })
    .unwrap();
    // Title match ranks first; Home.md matches too via its rewritten link text.
    assert_eq!(
        found,
        vec!["archive/Omega Note.md", "Home.md"],
        "search follows the rename"
    );
}

#[test]
fn a_rename_rewrites_and_reindexes_the_notes_it_can_write_and_reports_the_rest() {
    use std::os::unix::fs::PermissionsExt;
    let f = Fixture::new(&[("A.md", ""), ("w/x.md", "[[A]]"), ("ro/y.md", "[[A]]")]);
    let v = f.open(false);
    let told = Arc::new(Told::default());
    v.observe_notes(told.clone()).unwrap();
    let ro = f.root().join("ro");
    fs::set_permissions(&ro, fs::Permissions::from_mode(0o555)).unwrap();
    let report = v.rename("A.md", "Zebra.md", true);
    fs::set_permissions(&ro, fs::Permissions::from_mode(0o755)).unwrap();
    let report = report.unwrap();
    assert_eq!(report.rewritten, vec!["w/x.md"]);
    assert_eq!(report.skipped, vec!["ro/y.md"]);
    // Only the note written keeps a version from before the rename.
    let before: Vec<_> = told
        .0
        .lock()
        .iter()
        .filter(|e| e.starts_with("before "))
        .cloned()
        .collect();
    assert_eq!(before, vec!["before w/x.md: [[A]]"]);
    assert_eq!(
        (f.get("w/x.md"), f.get("ro/y.md")),
        ("[[Zebra]]".into(), "[[A]]".into())
    );
    // The written note is reindexed; the other's link no longer resolves.
    assert_eq!(v.backlinks("Zebra.md").unwrap(), vec!["w/x.md"]);
    let mut found = Vec::new();
    v.search("zebra", 10, |h| {
        found.push(h.path);
        ControlFlow::Continue(())
    })
    .unwrap();
    assert_eq!(found, vec!["Zebra.md", "w/x.md"]);
}

#[test]
fn rename_keeps_link_subpaths() {
    let f = Fixture::new(&[
        ("Note.md", "# Heading\ntext ^blk"),
        (
            "src.md",
            "[t](Note.md#Heading) [[Note#Heading]] [b](Note.md#^blk) [c](C%23%20notes.md#H)",
        ),
        ("C# notes.md", "# H"),
        (
            "d/own.md",
            "[up](../Note.md#Heading) [c](<../C%23%20notes.md#H>)",
        ),
    ]);
    let v = f.open(false);
    v.rename("Note.md", "Renamed.md", true).unwrap();
    assert_eq!(
        f.get("src.md"),
        "[t](Renamed.md#Heading) [[Renamed#Heading]] [b](Renamed.md#^blk) [c](C%23%20notes.md#H)"
    );
    // The moved note's own relative links keep theirs too.
    v.rename("d/own.md", "e/f/own.md", true).unwrap();
    assert_eq!(
        f.get("e/f/own.md"),
        "[up](../../Renamed.md#Heading) [c](<../../C%23%20notes.md#H>)"
    );
    v.rename("C# notes.md", "C# more.md", true).unwrap();
    assert!(f.get("src.md").ends_with("[c](C%23%20more.md#H)"));
}

#[test]
fn moving_a_note_keeps_its_bare_wikilinks_on_their_targets() {
    let f = Fixture::new(&[
        ("a/Note.md", "A"),
        ("b/Note.md", "B"),
        ("b/x.md", "[[Note]] [[Note#H|alias]] [[Other]]"),
        ("Other.md", "O"),
    ]);
    let v = f.open(false);
    let report = v.rename("b/x.md", "c/x.md", true).unwrap();
    assert_eq!(report.rewritten, vec!["c/x.md"]);
    assert_eq!(f.get("c/x.md"), "[[b/Note]] [[b/Note#H|alias]] [[Other]]");
    let out = v.outgoing("c/x.md").unwrap();
    assert_eq!(out[0].target_path.as_deref(), Some("b/Note.md"));

    // A folder move that carries the source: `longer/k/y.md` links the
    // shortest `Note`, which becomes `aa/Note.md` once `longer` is `aa`.
    let f = Fixture::new(&[
        ("bb/Note.md", "B"),
        ("longer/Note.md", "L"),
        ("longer/k/y.md", "[[Note]]"),
        ("longer/z.md", "[[Note]]"),
    ]);
    let v = f.open(false);
    v.rename("longer", "aa", true).unwrap();
    assert_eq!(f.get("aa/k/y.md"), "[[bb/Note]]");
    // Its same-folder note moved along with it: left alone.
    assert_eq!(f.get("aa/z.md"), "[[Note]]");
}

#[test]
fn decomposed_names_are_found_by_composed_and_plain_queries() {
    let f = Fixture::new(&[
        ("Re\u{301}sume\u{301}.md", "my cv"),
        ("n.md", "Le re\u{301}sume\u{301} #re\u{301}sume\u{301}"),
    ]);
    let v = f.open(false);
    for q in ["résumé", "resume", "re\u{301}sume\u{301}"] {
        assert_eq!(
            search_paths(&v, q),
            vec!["Re\u{301}sume\u{301}.md", "n.md"],
            "search {q:?}"
        );
        assert_eq!(
            v.quick_switch(q, 5)[0].path,
            "Re\u{301}sume\u{301}.md",
            "switch {q:?}"
        );
    }
    assert_eq!(v.quick_switch("sume", 5)[0].path, "Re\u{301}sume\u{301}.md");
    assert_eq!(search_paths(&v, "#résumé"), vec!["n.md"]);
    let tags: Vec<_> = v.tags().unwrap().into_iter().map(|t| t.tag).collect();
    assert_eq!(tags, ["résumé"]);
}

#[test]
fn bare_wikilinks_keep_their_targets_when_a_same_named_file_moves() {
    // Moved into the linking note's folder: the nearer match would win.
    let f = Fixture::new(&[
        ("a/Note.md", "A"),
        ("c/Note.md", "C"),
        ("b/x.md", "[[Note]] [[Note#H|h]] [[a/Note]]"),
    ]);
    let v = f.open(false);
    let report = v.rename("c/Note.md", "b/Note.md", true).unwrap();
    assert_eq!(report.rewritten, vec!["b/x.md"]);
    assert_eq!(f.get("b/x.md"), "[[a/Note]] [[a/Note#H|h]] [[a/Note]]");
    assert_eq!(
        v.outgoing("b/x.md").unwrap()[0].target_path.as_deref(),
        Some("a/Note.md")
    );

    // Renamed to the name: likewise.
    let f = Fixture::new(&[
        ("a/Note.md", "A"),
        ("b/Draft.md", "D"),
        ("b/x.md", "[[Note]] [[Draft]]"),
    ]);
    let v = f.open(false);
    v.rename("b/Draft.md", "b/Note.md", true).unwrap();
    assert_eq!(f.get("b/x.md"), "[[a/Note]] [[Note]]");

    // A tie-break change: `aa/Note.md` would beat `bb/Note.md`.
    let f = Fixture::new(&[
        ("bb/Note.md", "B"),
        ("longer/Note.md", "L"),
        ("Home.md", "[[Note]]"),
        ("Other.md", "[[longer/Note]] [[Note.md]]"),
    ]);
    let v = f.open(false);
    v.rename("longer", "aa", true).unwrap();
    assert_eq!(f.get("Home.md"), "[[bb/Note]]");
    assert_eq!(f.get("Other.md"), "[[Note]] [[bb/Note]]");
}

#[test]
fn rename_without_update_leaves_links_dangling() {
    let f = standard();
    let v = f.open(false);
    v.rename("notes/Alpha.md", "notes/Gamma.md", false).unwrap();
    assert_eq!(f.get("Home.md"), HOME);
    let out = v.outgoing("Home.md").unwrap();
    assert_eq!(out[0].target_path, None, "[[Alpha]] no longer resolves");
}

#[test]
fn rename_folder_and_edge_cases() {
    let f = standard();
    let v = f.open(false);
    let rx = v.subscribe();
    v.rename("notes", "kb/notes", true).unwrap();
    assert!(matches!(
        wait_for(&rx, |e| matches!(e, VaultEvent::Renamed { .. })),
        VaultEvent::Renamed { from, to } if from == "notes" && to == "kb/notes"
    ));
    assert!(f.get("Home.md").contains("[md](kb/notes/Alpha.md)"));
    assert!(
        f.get("Home.md").contains("[[Alpha]]"),
        "short name still unique"
    );
    assert_eq!(v.backlinks("kb/notes/Alpha.md").unwrap().len(), 3);

    v.rename("kb/notes/Beta.md", "kb/notes/beta.md", true)
        .unwrap();
    assert!(
        paths_of(&v).contains(&"kb/notes/beta.md".to_string()),
        "case-only rename"
    );
    assert!(matches!(
        v.rename("Home.md", "kb/notes/Alpha.md", true),
        Err(Error::AlreadyExists(_))
    ));
    assert!(matches!(
        v.rename("kb", "kb/inside", true),
        Err(Error::AlreadyExists(_))
    ));
    assert!(matches!(
        v.rename("missing.md", "x.md", true),
        Err(Error::NotFound(_))
    ));
}

// A Mac's disk still finds a renamed file under its old spelling, and FSEvents
// reports both.
#[cfg(target_os = "macos")]
#[test]
fn case_only_renames_leave_no_row_under_the_old_spelling() {
    let f = Fixture::new(&[("Books/Rust by practice/a.md", "a"), ("Plan.md", "p")]);
    let v = f.open(false);
    let old = "Books/Rust by practice";
    let new = "Books/Rust By Practice";
    let events = [old, "Books/Rust by practice/a.md", new, "Books"];
    v.rename(old, new, true).unwrap();
    v.inner.on_fs_events(fs_events(&f, &events)).unwrap();
    let want = ["Books", new, "Books/Rust By Practice/a.md", "Plan.md"];
    assert_eq!(paths_of(&v), want, "renamed in Orchid");

    // Renamed back elsewhere, with only one of the spellings reported.
    fs::rename(f.root().join(new), f.root().join(old)).unwrap();
    v.inner.on_fs_events(fs_events(&f, &[new])).unwrap();
    let want = ["Books", old, "Books/Rust by practice/a.md", "Plan.md"];
    assert_eq!(paths_of(&v), want, "renamed elsewhere");

    let rx = v.subscribe();
    fs::rename(f.root().join("Plan.md"), f.root().join("plan.md")).unwrap();
    v.inner
        .on_fs_events(fs_events(&f, &["Plan.md", "plan.md"]))
        .unwrap();
    assert!(matches!(
        wait_for(&rx, |_| true),
        VaultEvent::Renamed { from, to } if from == "Plan.md" && to == "plan.md"
    ));
}

// The same, through the real watcher.
#[cfg(target_os = "macos")]
#[test]
fn a_watched_case_only_rename_moves_the_folder() {
    let f = Fixture::new(&[("Rust by practice/a.md", "a")]);
    let v = f.open(true);
    let rx = v.subscribe();
    v.rename("Rust by practice", "Rust By Practice", true)
        .unwrap();
    // A file made afterwards: once it is seen, so are the rename's events.
    std::thread::sleep(Duration::from_millis(500));
    f.put("later.md", "x");
    wait_for(&rx, |_| paths_of(&v).contains(&"later.md".to_string()));
    let mut got = paths_of(&v);
    got.sort();
    assert_eq!(
        got,
        ["Rust By Practice", "Rust By Practice/a.md", "later.md"]
    );
}

#[test]
fn limited_exact_search_matches_full_ranking_after_edits() {
    let f = Fixture::new(&[
        ("a.md", "rose rose rose"),
        ("b.md", "rose"),
        ("c.md", "---\ntitle: rose\n---\nrose"),
    ]);
    let v = f.open(false);
    v.write("a.md", "gone", &v.read("a.md").unwrap().hash)
        .unwrap();
    let hits = |limit| {
        let mut hits = Vec::new();
        v.search_exact("rose", Default::default(), limit, |h| {
            hits.push((h.path, h.line, h.snippet));
            ControlFlow::Continue(())
        })
        .unwrap();
        hits
    };
    let all = hits(10);
    assert_eq!(all.len(), 2);
    assert_eq!(all[0].0, "c.md");
    assert_eq!(hits(1), all[..1]);
}

#[test]
fn exact_search_ranks_by_matches_and_honours_case() {
    let f = Fixture::new(&[
        ("a.md", "Cell one\ncell two"),
        ("b.md", "Cell\nCell\nCell"),
        ("c.md", "cells only"),
        ("img/cell.png", "Cell"),
    ]);
    let v = f.open(false);
    let run = |q: &str, o: crate::ExactSearch| {
        let mut hits = Vec::new();
        v.search_exact(q, o, 10, |h| {
            hits.push((h.path, h.line));
            ControlFlow::Continue(())
        })
        .unwrap();
        hits
    };
    let case = crate::ExactSearch {
        match_case: true,
        ..Default::default()
    };
    assert_eq!(run("Cell", case), [("b.md".into(), 0), ("a.md".into(), 0)]);
    let word = crate::ExactSearch {
        whole_word: true,
        ..Default::default()
    };
    assert_eq!(run("cell", word), [("b.md".into(), 0), ("a.md".into(), 0)]);
    let lower = crate::ExactSearch {
        match_case: true,
        whole_word: true,
        regex: false,
    };
    assert_eq!(run("cell", lower), [("a.md".to_string(), 1)]);
    let bad = crate::ExactSearch {
        regex: true,
        ..Default::default()
    };
    assert!(
        v.search_exact("(", bad, 10, |_| ControlFlow::Continue(()))
            .is_err()
    );
}

fn search_paths(v: &Vault, q: &str) -> Vec<String> {
    let mut hits = Vec::new();
    v.search(q, 100, |h| {
        hits.push(h.path);
        ControlFlow::Continue(())
    })
    .unwrap();
    hits.sort();
    hits
}

fn tagged_vault() -> Fixture {
    Fixture::new(&[
        (
            "a.md",
            "---\ntags: [Project, idea]\n---\n#project again #Idea",
        ),
        ("b.md", "#project #project/alpha meeting"),
        ("c.md", "`#notatag` #Project\n```\n#incode\n```"),
        ("d.md", "no tags, just #2024 and a#b"),
    ])
}

#[test]
fn frontmatter_tags_obsidian_would_not_accept_are_left_out() {
    let f = Fixture::new(&[
        ("a.md", "---\ntags: [2024, my tag, ok, 7up]\n---\nbody"),
        ("b.md", "---\ntags:\n  - 2025\n  - also ok\n---\nbody"),
    ]);
    let v = f.open(false);
    assert_eq!(search_paths(&v, "#ok"), vec!["a.md"]);
    assert_eq!(search_paths(&v, "#7up"), vec!["a.md"]);
}

#[test]
fn search_filters_by_tag_through_the_vault() {
    let f = tagged_vault();
    let v = f.open(false);
    assert_eq!(search_paths(&v, "#project"), vec!["a.md", "b.md", "c.md"]);
    assert_eq!(search_paths(&v, "tag:project/alpha"), vec!["b.md"]);
    assert_eq!(
        search_paths(&v, "#idea"),
        vec!["a.md"],
        "frontmatter tags count"
    );
    assert_eq!(search_paths(&v, "#project meet"), vec!["b.md"]);
    assert!(
        search_paths(&v, "#incode").is_empty(),
        "not a tag inside code"
    );
    v.rename("b.md", "moved/b2.md", false).unwrap();
    assert_eq!(
        search_paths(&v, "#project/alpha"),
        vec!["moved/b2.md"],
        "a moved note keeps its tags"
    );
}

fn fs_events(f: &Fixture, rels: &[&str]) -> notify_debouncer_mini::DebounceEventResult {
    let root = f.root().canonicalize().unwrap();
    Ok(notify_debouncer_mini::DebouncedEventBatch::Events(
        rels.iter()
            .map(|r| {
                let path = if r.is_empty() {
                    root.clone()
                } else {
                    root.join(r)
                };
                notify_debouncer_mini::DebouncedEvent::new(
                    path,
                    notify_debouncer_mini::DebouncedEventKind::Any,
                )
            })
            .collect(),
    ))
}

#[test]
fn fs_event_batches_reconcile_and_detect_renames() {
    let f = standard();
    let v = f.open(false);
    let rx = v.subscribe();

    f.put("notes/Ext.md", "external [[Alpha]]");
    v.inner
        .on_fs_events(fs_events(&f, &["notes/Ext.md"]))
        .unwrap();
    wait_for(
        &rx,
        |e| matches!(e, VaultEvent::Added { path, .. } if path == "notes/Ext.md"),
    );
    assert_eq!(v.backlinks("notes/Alpha.md").unwrap().len(), 4);

    f.put("notes/Ext.md", "edited [[Alpha]]");
    v.inner
        .on_fs_events(fs_events(&f, &["notes/Ext.md"]))
        .unwrap();
    wait_for(
        &rx,
        |e| matches!(e, VaultEvent::Modified { path, origin: Origin::External, .. } if path == "notes/Ext.md"),
    );

    // Vanished file + new file with identical bytes = rename; links stay attached.
    fs::rename(
        f.root().join("notes/Ext.md"),
        f.root().join("notes/Moved.md"),
    )
    .unwrap();
    v.inner
        .on_fs_events(fs_events(&f, &["notes/Ext.md", "notes/Moved.md"]))
        .unwrap();
    wait_for(
        &rx,
        |e| matches!(e, VaultEvent::Renamed { from, to } if from == "notes/Ext.md" && to == "notes/Moved.md"),
    );
    assert!(
        v.backlinks("notes/Alpha.md")
            .unwrap()
            .iter()
            .any(|p| p == "notes/Moved.md")
    );

    fs::remove_file(f.root().join("notes/Moved.md")).unwrap();
    v.inner
        .on_fs_events(fs_events(&f, &["notes/Moved.md"]))
        .unwrap();
    wait_for(
        &rx,
        |e| matches!(e, VaultEvent::Removed { path } if path == "notes/Moved.md"),
    );

    // The vault root itself (or a watcher error) means "rescan everything".
    f.put("deep/New.md", "x");
    v.inner.on_fs_events(fs_events(&f, &[""])).unwrap();
    assert!(paths_of(&v).contains(&"deep/New.md".to_string()));
    f.put("deep/Newer.md", "y");
    v.inner
        .on_fs_events(Err(notify_debouncer_mini::notify::Error::generic(
            "lost events",
        )))
        .unwrap();
    assert!(paths_of(&v).contains(&"deep/Newer.md".to_string()));
}

fn eventually(mut cond: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(30);
    while !cond() {
        assert!(
            Instant::now() < deadline,
            "condition not reached within 30 s"
        );
        std::thread::sleep(Duration::from_millis(25));
    }
}

#[test]
fn live_watcher_converges_and_ignores_own_writes() {
    let f = standard();
    let v = f.open(true);
    let rx = v.subscribe();

    f.put("notes/Ext.md", "external [[Alpha]]");
    eventually(|| v.backlinks("notes/Alpha.md").unwrap().len() == 4);

    f.put("notes/Ext.md", "now [[Home]]");
    eventually(|| v.backlinks("notes/Alpha.md").unwrap().len() == 3);

    fs::rename(
        f.root().join("notes/Ext.md"),
        f.root().join("notes/Moved.md"),
    )
    .unwrap();
    eventually(|| {
        let p = paths_of(&v);
        p.contains(&"notes/Moved.md".to_string()) && !p.contains(&"notes/Ext.md".to_string())
    });
    eventually(|| {
        v.backlinks("Home.md")
            .unwrap()
            .iter()
            .any(|p| p == "notes/Moved.md")
    });

    fs::remove_file(f.root().join("notes/Moved.md")).unwrap();
    eventually(|| !paths_of(&v).contains(&"notes/Moved.md".to_string()));

    // Our own write must not come back as an External modification.
    while rx.try_recv().is_ok() {}
    let c = v.read("Home.md").unwrap();
    v.write("Home.md", "local edit", &c.hash).unwrap();
    // Changes are told in the order they reach the disk: once this one is
    // heard (and its batch, under the lock, has ended) so is any echo.
    f.put("After.md", "external");
    let echo = |e: &VaultEvent| matches!(e, VaultEvent::Modified { path, origin: Origin::External, .. } if path == "Home.md");
    wait_for(&rx, |e| {
        assert!(!echo(e), "own write echoed back: {e:?}");
        matches!(e, VaultEvent::Added { path, .. } if path == "After.md")
    });
    drop(v.inner.lock_mutate());
    assert!(!rx.try_iter().any(|e| echo(&e)), "own write echoed back");
}

#[test]
fn disk_file_matches_case_and_stays_inside() {
    let f = Fixture::new(&[("code/Hello.py", "print('hi')")]);
    let v = f.open(false);
    // A Mac's disk finds a file in any case; Linux's only in its own.
    let typed = if cfg!(target_os = "macos") {
        "CODE/hello.PY"
    } else {
        "code/Hello.py"
    };
    let abs = v.disk_file(typed).unwrap();
    assert_eq!(abs, v.root().join("code/Hello.py"));
    assert!(matches!(v.disk_file("../x.py"), Err(Error::InvalidPath(_))));
    assert!(matches!(
        v.disk_file(".git/hook.sh"),
        Err(Error::InvalidPath(_))
    ));
}

#[test]
fn link_health_lists_dead_links_and_unused_images() {
    let f = Fixture::new(&[
        (
            "Home.md",
            "# Home\n[[Alpha]] and [[Gone]]\n![[used.png]] [x](missing/Doc.md) [web](https://e.com) [[#Home]]\n",
        ),
        ("Alpha.md", "![[Nope.png]]\n<img src=\"img/in%20html.png\">"),
        ("used.png", "png"),
        ("lonely.png", "png"),
        ("img/Shown.jpg", "jpg"),
        ("img/in html.png", "png"),
        ("img/styled.gif", "gif"),
        (
            "site/style.css",
            "body { background: url(../img/styled.gif); }",
        ),
        ("data/gallery.json", r#"{"cover":"img/shown.jpg"}"#),
        ("paper.pdf", "%PDF"),
    ]);
    let v = f.open(false);
    let health = v.link_health().unwrap();
    let dead: Vec<_> = health
        .dead_links
        .iter()
        .map(|d| (d.path.as_str(), d.line, d.target.as_str(), d.kind))
        .collect();
    assert_eq!(
        dead,
        vec![
            ("Alpha.md", 0, "Nope.png", LinkKind::Embed),
            ("Home.md", 1, "Gone", LinkKind::Wiki),
            ("Home.md", 2, "missing/Doc.md", LinkKind::Markdown),
        ]
    );
    // Embedded, named in HTML, CSS or JSON: used. A PDF isn't an image.
    assert_eq!(health.unused_images, vec!["lonely.png"]);
}

#[cfg(target_os = "macos")]
#[test]
fn while_a_text_file_is_in_the_cloud_no_image_is_unused() {
    let f = Fixture::new(&[("lonely.png", "png"), ("site/page.html", "<p>hi</p>")]);
    let v = f.open(false);
    paths::set_dataless(&f.root().join("site/page.html"), true);
    assert!(v.link_health().unwrap().unused_images.is_empty());
    paths::set_dataless(&f.root().join("site/page.html"), false);
    assert_eq!(v.link_health().unwrap().unused_images, vec!["lonely.png"]);
}

#[cfg(target_os = "macos")]
#[test]
fn a_note_in_the_cloud_is_found_by_name_and_indexed_once_opened() {
    let f = Fixture::new(&[("Away.md", "faraway words"), ("Home.md", "[[Away]]")]);
    paths::set_dataless(&f.root().join("Away.md"), true);
    let v = f.open(false);
    let told = Arc::new(Told::default());
    v.observe_notes(told.clone()).unwrap();
    let take = || std::mem::take(&mut *told.0.lock());
    assert_eq!(take(), ["ready Away.md, Home.md"]);
    assert_eq!(v.quick_switch("away", 5)[0].path, "Away.md");
    assert_eq!(v.backlinks("Away.md").unwrap(), ["Home.md"]);
    assert!(search_paths(&v, "faraway").is_empty());
    // Another arrives in the cloud: listed, its text not read.
    f.put("Later.md", "later words");
    paths::set_dataless(&f.root().join("Later.md"), true);
    v.rescan().unwrap();
    assert!(paths_of(&v).contains(&"Later.md".to_string()));
    assert!(take().is_empty());

    // Opening it downloads it, which nothing else tells of.
    paths::set_dataless(&f.root().join("Away.md"), false);
    assert_eq!(v.read("Away.md").unwrap().text, "faraway words");
    eventually(|| search_paths(&v, "faraway") == ["Away.md"]);
    assert_eq!(take(), ["External Away.md: faraway words"]);
}

#[cfg(target_os = "macos")]
#[test]
fn moving_notes_in_the_cloud_leaves_them_unread_until_opened() {
    let f = Fixture::new(&[("F/away.md", "faraway"), ("F/near.md", "nearby")]);
    let v = f.open(false);
    paths::set_dataless(&f.root().join("F/away.md"), true);
    v.rename("F", "G", true).unwrap();
    assert_eq!(search_paths(&v, "nearby"), ["G/near.md"]);
    assert!(search_paths(&v, "faraway").is_empty());

    paths::set_dataless(&f.root().join("G/away.md"), false);
    v.read("G/away.md").unwrap();
    eventually(|| search_paths(&v, "faraway") == ["G/away.md"]);
}

#[cfg(target_os = "macos")]
#[test]
fn an_external_rename_pairing_never_reads_a_file_in_the_cloud() {
    let f = Fixture::new(&[("old.md", "moving body")]);
    let v = f.open(false);
    fs::rename(f.root().join("old.md"), f.root().join("new.md")).unwrap();
    paths::set_dataless(&f.root().join("new.md"), true);
    watch::HASHED.with(|n| n.set(0));
    v.inner
        .on_fs_events(fs_events(&f, &["old.md", "new.md"]))
        .unwrap();
    assert_eq!(watch::HASHED.with(|n| n.get()), 0);
    assert_eq!(paths_of(&v), ["new.md"]);
}

#[test]
fn an_image_named_inside_a_longer_name_is_unused() {
    let f = Fixture::new(&[
        ("a.png", "png"),
        ("extra.png", "png"),
        ("b c.png", "png"),
        ("d.png", "png"),
        ("e.png", "png"),
        (
            "n.md",
            "![[extra.png]] <img src='my-b%20c.png'>\n<img src=d.png>",
        ),
        ("x.css", ".e{background:url(\"E.png\")}"),
        ("q.png", "png"),
        ("r.png", "png"),
        ("s_t.png", "png"),
        ("t.png", "png"),
        (
            "page.html",
            "<img src=&quot;q.png&quot;> <a>!r.png</a> s_t.png",
        ),
    ]);
    let v = f.open(false);
    assert_eq!(
        v.link_health().unwrap().unused_images,
        vec!["a.png", "b c.png", "t.png"]
    );
}

#[test]
fn resolve_link_splits_the_target_as_written() {
    let f = Fixture::new(&[("C# notes.md", "x"), ("Home.md", "")]);
    let v = f.open(false);
    let got = |raw: &str, markdown| {
        v.resolve_link("Home.md", raw, markdown)
            .map(|r| (r.path, r.subpath))
    };
    let at = |path: &str, subpath: &str| Some((path.to_string(), subpath.to_string()));
    assert_eq!(got("C%23%20notes.md#Top", true), at("C# notes.md", "Top"));
    assert_eq!(got("C# notes", false), None); // names `C`
    assert_eq!(got("#Heading", false), at("Home.md", "Heading"));
    assert_eq!(got("Missing#x", false), None);
}

#[test]
fn resolve_link_finds_hidden_companion_pdfs_only() {
    let f = Fixture::new(&[
        ("Books/CS229 Notes.md", ""),
        ("Books/.pdf/CS229 Notes.pdf", "%PDF-1.4"),
        ("Books/.secret/Other.pdf", "%PDF-1.4"),
    ]);
    let v = f.open(false);
    let got = |raw: &str, markdown| {
        v.resolve_link("Books/CS229 Notes.md", raw, markdown)
            .map(|r| (r.path, r.subpath))
    };
    let at = |path: &str, subpath: &str| Some((path.to_string(), subpath.to_string()));
    assert_eq!(
        got(".pdf/CS229%20Notes.pdf", true),
        at("Books/.pdf/CS229 Notes.pdf", "")
    );
    assert_eq!(
        got(".pdf/CS229%20Notes.pdf#page=7", true),
        at("Books/.pdf/CS229 Notes.pdf", "page=7")
    );
    assert_eq!(got(".pdf/Missing.pdf", true), None);
    assert_eq!(got(".secret/Other.pdf", true), None);
    assert_eq!(
        v.pdf_file("Books/.pdf/CS229 Notes.pdf").unwrap(),
        v.root().join("Books/.pdf/CS229 Notes.pdf")
    );
    assert!(v.pdf_file("Books/.secret/Other.pdf").is_err());
    assert!(v.pdf_file("Books/.pdf/../../out.pdf").is_err());
}

/// What a `NoteObserver` was told, in order.
#[derive(Default)]
struct Told(parking_lot::Mutex<Vec<String>>);

impl NoteObserver for Told {
    /// Notes and drawings, as Orchid's history keeps.
    fn keeps(&self, path: &str) -> bool {
        paths::kind_of_file(path) == FileKind::Note || path.ends_with(".excalidraw")
    }
    fn before(&self, path: &str, text: &str) {
        self.0.lock().push(format!("before {path}: {text}"));
    }
    fn changed(&self, path: &str, text: &str, origin: Origin) {
        self.0.lock().push(format!("{origin:?} {path}: {text}"));
    }
    fn moved(&self, from: &str, to: &str) {
        self.0.lock().push(format!("moved {from} -> {to}"));
    }
    fn removed(&self, path: &str) {
        self.0.lock().push(format!("removed {path}"));
    }
    fn restored(&self, from: &str, to: &str) {
        self.0.lock().push(format!("restored {from} -> {to}"));
    }
    fn ready(&self, mut notes: Vec<String>) {
        notes.sort();
        self.0.lock().push(format!("ready {}", notes.join(", ")));
    }
}

#[test]
fn the_note_observer_hears_each_change_with_the_text_before_and_after() {
    let f = Fixture::new(&[
        ("Home.md", "See [[Plan]]."),
        ("Plan.md", "plan"),
        ("pic.png", "png"),
        ("Sketch.excalidraw", "{}"),
    ]);
    let v = f.open(false);
    let told = Arc::new(Told::default());
    v.observe_notes(told.clone()).unwrap();
    let take = || std::mem::take(&mut *told.0.lock());
    // Indexed already: told so at once. Of the files it keeps only.
    assert_eq!(take(), ["ready Home.md, Plan.md, Sketch.excalidraw"]);
    let hash = v.read("Sketch.excalidraw").unwrap().hash;
    v.write("Sketch.excalidraw", "{\"elements\":[]}", &hash)
        .unwrap();
    assert_eq!(
        take(),
        [
            "before Sketch.excalidraw: {}",
            "Local Sketch.excalidraw: {\"elements\":[]}"
        ]
    );

    let hash = v.read("Plan.md").unwrap().hash;
    v.write("Plan.md", "plan, v2", &hash).unwrap();
    assert_eq!(take(), ["before Plan.md: plan", "Local Plan.md: plan, v2"]);

    v.create("New.md", "new").unwrap();
    assert_eq!(take(), ["Local New.md: new"]);

    // A rename: the move, then the note whose link it rewrote, before and after.
    v.rename("Plan.md", "Roadmap.md", true).unwrap();
    assert_eq!(
        take(),
        [
            "moved Plan.md -> Roadmap.md",
            "before Home.md: See [[Plan]].",
            "Local Home.md: See [[Roadmap]]."
        ]
    );

    // Found changed on disk; attachments aren't notes.
    f.put("Roadmap.md", "edited elsewhere");
    f.put("pic.png", "png2");
    v.rescan().unwrap();
    assert_eq!(take(), ["External Roadmap.md: edited elsewhere"]);

    // A rename that changes the file's kind is still a move.
    v.rename("New.md", "New.txt", true).unwrap();
    assert_eq!(
        take().first().map(String::as_str),
        Some("moved New.md -> New.txt")
    );

    v.delete("Roadmap.md").unwrap();
    assert!(take().contains(&"removed Roadmap.md".to_string()));
}

#[test]
fn the_note_observer_hears_the_first_index_end_once_however_soon_it_is_set() {
    for files in [3, 375] {
        let f = Fixture::new(&[]);
        for i in 0..files {
            f.put(&format!("n/{i:05}.md"), "plain note");
        }
        let v = open_in_background(&f);
        let rx = v.subscribe();
        let told = Arc::new(Told::default());
        v.observe_notes(told.clone()).unwrap();
        if !v.is_ready() {
            wait_for(&rx, |e| matches!(e, VaultEvent::IndexReady));
        }
        let readies = told
            .0
            .lock()
            .iter()
            .filter(|t| t.starts_with("ready"))
            .count();
        assert_eq!(readies, 1, "{files} files");
    }
}

fn open_with_trash(f: &Fixture) -> Vault {
    let opts = VaultOptions {
        watch: false,
        background: false,
        delete_mode: DeleteMode::Trash,
    };
    Vault::open(f.root(), f.cache_dir.path(), opts).unwrap()
}

#[test]
fn unlocking_keeps_the_folders_settings_and_trash_is_in_orchid() {
    let f = Fixture::new(&[("F/b.md", ""), ("a.md", "new")]);
    let v = open_with_trash(&f);
    v.folder_lock("F", Some(true)).unwrap();
    let settings = f.root().join("F/.orchid/settings.json");
    std::fs::write(&settings, "{}").unwrap();
    v.folder_lock("F", Some(false)).unwrap();
    assert!(settings.is_file());
    v.delete("a.md").unwrap();
    let new = v.trash().pop().unwrap();
    assert!(
        f.root()
            .join(".orchid/trash")
            .join(new.at.to_string())
            .join("a.md")
            .is_file()
    );
    assert_eq!(v.restore(&new.id).unwrap(), "a.md");
}

#[test]
fn deleting_the_last_image_prunes_only_empty_attachment_ancestors() {
    let first = ".attachments/A/B/one.png";
    let last = ".attachments/A/B/two.jpg";
    let f = Fixture::new(&[
        (first, "one"),
        (last, "two"),
        (".attachments/C/only.png", "three"),
        (".attachments/C/.keep", "hidden"),
        ("outside/picture.png", "outside"),
    ]);
    let v = open_with_trash(&f);
    v.delete(first).unwrap();
    assert!(f.root().join(".attachments/A/B").is_dir());
    v.delete(last).unwrap();
    assert!(!f.root().join(".attachments/A").exists());
    assert!(
        !paths_of(&v)
            .iter()
            .any(|p| paths::is_within(p, ".attachments/A"))
    );
    v.delete(".attachments/C/only.png").unwrap();
    assert_eq!(f.get(".attachments/C/.keep"), "hidden");
    v.delete("outside/picture.png").unwrap();
    assert!(f.root().join("outside").is_dir());
    let image = v.trash().into_iter().find(|t| t.path == last).unwrap();
    v.restore(&image.id).unwrap();
    assert_eq!(f.get(last), "two");
    assert!(paths_of(&v).contains(&last.to_string()));
}

#[test]
fn deleting_a_note_prunes_to_the_attachment_root_and_restore_recreates_the_tree() {
    let f = Fixture::new(&[
        ("Note.md", "![[one.png]] ![[two.png]]"),
        (".attachments/A/B/one.png", "one"),
        (".attachments/A/B/two.png", "two"),
    ]);
    let v = open_with_trash(&f);
    v.delete("Note.md").unwrap();
    assert!(f.root().join(".attachments").is_dir());
    assert!(!f.root().join(".attachments/A").exists());
    let note = v.trash().into_iter().find(|t| t.path == "Note.md").unwrap();
    v.restore(&note.id).unwrap();
    assert_eq!(f.get(".attachments/A/B/one.png"), "one");
    assert_eq!(f.get(".attachments/A/B/two.png"), "two");
    assert_eq!(
        v.backlinks(".attachments/A/B/two.png").unwrap(),
        ["Note.md"]
    );
}

#[test]
fn deleting_a_folder_checks_nested_notes_together_and_preserves_outside_references() {
    let image = ".attachments/Books/Part one/figure.png";
    let f = Fixture::new(&[
        ("Books/Intro.md", "![[inside.png]] ![[shared.png]]"),
        (
            "Books/Part one/Chapter.md",
            "![[inside.png]] ![](../../.attachments/Books/Part%20one/figure.png)",
        ),
        (
            "Bookshelf/Keep.md",
            "[also used](../.attachments/shared.png) ![[outside.png]]",
        ),
        (image, "figure"),
        (".attachments/inside.png", "inside"),
        (".attachments/shared.png", "shared"),
        (".attachments/outside.png", "outside"),
        (".attachments/Books/unrelated.png", "unrelated"),
    ]);
    let v = open_with_trash(&f);
    v.delete("Books").unwrap();
    let trash = v.trash();
    assert_eq!(trash.len(), 3);
    assert!(!f.root().join(image).exists());
    assert!(!f.root().join(".attachments/inside.png").exists());
    assert!(!f.root().join(".attachments/Books/Part one").exists());
    assert_eq!(f.get(".attachments/shared.png"), "shared");
    assert_eq!(f.get(".attachments/outside.png"), "outside");
    assert_eq!(f.get(".attachments/Books/unrelated.png"), "unrelated");
    let folder = trash.iter().find(|t| t.path == "Books").unwrap();
    v.restore(&folder.id).unwrap();
    assert_eq!(f.get(image), "figure");
    assert_eq!(f.get(".attachments/inside.png"), "inside");
    assert_eq!(v.backlinks(".attachments/inside.png").unwrap().len(), 2);
    assert_eq!(v.backlinks(".attachments/shared.png").unwrap().len(), 2);
    assert!(v.trash().is_empty());
}

#[test]
fn deleting_a_note_trashes_all_exclusive_attachments_and_restore_brings_them_back() {
    let image = ".attachments/Book one/p1.png";
    let f = Fixture::new(&[
        (
            "Book.md",
            "![](.attachments/Book%20one/p1.png) ![[own.png]] ![[shared.png]] ![[outside.png]] ![[data.pdf]] ![[Other]] [[docs/plain.pdf]] [hidden](.attachments/extra.csv)",
        ),
        ("Other.md", "[source](.attachments/shared.png)"),
        (image, "page"),
        (".attachments/own.png", "own"),
        (".attachments/shared.png", "shared"),
        (".attachments/unused.png", "unused"),
        (".attachments/extra.csv", "a,b"),
        ("outside.png", "outside"),
        (".attachments/data.pdf", "pdf"),
        ("docs/plain.pdf", "standalone pdf"),
    ]);
    let v = open_with_trash(&f);
    let original = f.get("Book.md");
    v.delete("Book.md").unwrap();
    let trash = v.trash();
    assert_eq!(trash.len(), 6);
    assert!(!f.root().join(image).exists());
    assert!(!f.root().join(".attachments/own.png").exists());
    assert!(!f.root().join("outside.png").exists());
    assert!(!f.root().join(".attachments/data.pdf").exists());
    assert!(!f.root().join(".attachments/extra.csv").exists());
    // Shared, unrelated, standalone linked files, and other notes stay untouched.
    assert_eq!(f.get(".attachments/shared.png"), "shared");
    assert_eq!(f.get(".attachments/unused.png"), "unused");
    assert_eq!(f.get("docs/plain.pdf"), "standalone pdf");
    assert_eq!(f.get("Other.md"), "[source](.attachments/shared.png)");
    let note = trash.iter().find(|t| t.path == "Book.md").unwrap();
    v.restore(&note.id).unwrap();
    assert_eq!(f.get(image), "page");
    assert_eq!(f.get(".attachments/own.png"), "own");
    assert_eq!(f.get("outside.png"), "outside");
    assert_eq!(f.get(".attachments/data.pdf"), "pdf");
    assert_eq!(f.get(".attachments/extra.csv"), "a,b");
    assert_eq!(f.get("Book.md"), original);
    assert_eq!(v.backlinks(image).unwrap(), ["Book.md"]);
    assert_eq!(v.backlinks("outside.png").unwrap(), ["Book.md"]);
    assert_eq!(v.backlinks(".attachments/data.pdf").unwrap(), ["Book.md"]);
    assert!(v.trash().is_empty());
}

#[test]
fn deleting_a_note_cleans_html_reference_media_and_nested_attachments() {
    let nested_a = "Books/.attachments/Book A/p1.png";
    let nested_b = "Books/.attachments/Book B/p1.png";
    let f = Fixture::new(&[
        (
            "Books/Book A.md",
            "\
![ref][fig]
![](.attachments/Book%20A/p1.png)
<img src=\"../media/banner.webp\" srcset=\"../media/low.png 1x, ../media/high.png 2x\">
<video poster=\"../media/thumb.jpg\"><source src=\"../media/clip.mp4\"></video>
<audio src=\"../media/voice.mp3\"></audio>
<img src=\"../media/shared.png\">

[fig]: ../media/diagram.svg
",
        ),
        (
            "Books/Book B.md",
            "<img src=\".attachments/Book%20B/p1.png\"> ![[shared.png]]",
        ),
        (nested_a, "a-p1"),
        (nested_b, "b-p1"),
        ("Books/.attachments/Book A/.DS_Store", "finder"),
        ("media/diagram.svg", "<svg/>"),
        ("media/banner.webp", "webp"),
        ("media/low.png", "low"),
        ("media/high.png", "high"),
        ("media/thumb.jpg", "jpg"),
        ("media/clip.mp4", "mp4"),
        ("media/voice.mp3", "mp3"),
        ("media/shared.png", "shared"),
    ]);
    let v = open_with_trash(&f);
    v.delete("Books/Book A.md").unwrap();
    for gone in [
        nested_a,
        "Books/.attachments/Book A",
        "media/diagram.svg",
        "media/banner.webp",
        "media/low.png",
        "media/high.png",
        "media/thumb.jpg",
        "media/clip.mp4",
        "media/voice.mp3",
    ] {
        assert!(!f.root().join(gone).exists(), "{gone} should be deleted");
    }
    assert_eq!(f.get(nested_b), "b-p1");
    assert_eq!(f.get("media/shared.png"), "shared");

    // Restoring the note restores all of its attachments, including nested `.attachments`.
    let note = v
        .trash()
        .into_iter()
        .find(|t| t.path == "Books/Book A.md")
        .unwrap();
    v.restore(&note.id).unwrap();
    assert_eq!(f.get(nested_a), "a-p1");
    assert_eq!(f.get("media/clip.mp4"), "mp4");
    assert_eq!(f.get("media/diagram.svg"), "<svg/>");
    assert!(v.trash().is_empty());

    // Deleting both notes removes the nested `.attachments` directory cleanly.
    v.delete("Books/Book A.md").unwrap();
    v.delete("Books/Book B.md").unwrap();
    assert!(!f.root().join("Books/.attachments").exists());
}

#[test]
fn large_and_non_utf8_files_do_not_block_cleanup_and_still_protect_used_assets() {
    let f = Fixture::new(&[
        (
            "Note.md",
            "![[unused_one.png]] ![[used_in_big.png]] ![[used_in_latin1.png]]",
        ),
        (".attachments/unused_one.png", "one"),
        (".attachments/used_in_big.png", "big"),
        (".attachments/used_in_latin1.png", "latin1"),
    ]);
    // 5 MiB CSV exceeding MAX_LINK_HEALTH_READ (4 MiB), mentioning `used_in_big.png` near the end.
    let mut big = "a,b,c\n".repeat(900_000);
    big.push_str("row,used_in_big.png,1\n");
    assert!(big.len() > 4 * 1024 * 1024);
    fs::write(f.root().join("data.csv"), &big).unwrap();
    // Non-UTF-8 text file mentioning `used_in_latin1.png`.
    let mut latin1 = vec![0xffu8, 0xfe, b' ', b'x', b'\n'];
    latin1.extend_from_slice(b"ref: used_in_latin1.png\n");
    fs::write(f.root().join("legacy.txt"), &latin1).unwrap();

    let v = open_with_trash(&f);
    v.delete("Note.md").unwrap();
    assert!(!f.root().join(".attachments/unused_one.png").exists());
    assert_eq!(f.get(".attachments/used_in_big.png"), "big");
    assert_eq!(f.get(".attachments/used_in_latin1.png"), "latin1");
}

#[test]
fn deleting_a_note_respects_transitive_refs_locked_folders_and_permanent_mode() {
    // 1. Transitive SVG -> PNG reference: if SVG is shared, its PNG stays; if not, both go.
    let f = Fixture::new(&[
        (
            "A.md",
            "![[shared.svg]] ![[bg_shared.png]] ![[own.svg]] ![[bg_own.png]] ![[Locked/pic.png]]",
        ),
        ("Keep.md", "![[shared.svg]]"),
        (
            "assets/shared.svg",
            "<svg><image href=\"bg_shared.png\"/></svg>",
        ),
        ("assets/bg_shared.png", "shared-bg"),
        ("assets/own.svg", "<svg><image href=\"bg_own.png\"/></svg>"),
        ("assets/bg_own.png", "own-bg"),
        ("Locked/pic.png", "locked"),
    ]);
    let v = f.open(false); // DeleteMode::Permanent
    v.folder_lock("Locked", Some(true)).unwrap();
    v.delete("A.md").unwrap();
    assert_eq!(
        f.get("assets/shared.svg"),
        "<svg><image href=\"bg_shared.png\"/></svg>"
    );
    assert_eq!(f.get("assets/bg_shared.png"), "shared-bg");
    assert_eq!(f.get("Locked/pic.png"), "locked");
    assert!(!f.root().join("assets/own.svg").exists());
    assert!(!f.root().join("assets/bg_own.png").exists());
    // Permanent mode leaves nothing in `.orchid/trash`.
    assert!(v.trash().is_empty());
}

#[test]
fn deleting_a_note_cleans_hidden_companion_pdf_only_when_no_other_note_uses_it() {
    let f = Fixture::new(&[
        (
            "Books/Book 1.md",
            "---\nsource: \"My Book.pdf\"\n---\n# Book 1\n",
        ),
        (
            "Books/Book 2.md",
            "---\nlink: [My Book.pdf](.pdf/My%20Book.pdf)\n---\n# Book 2\n",
        ),
        ("Books/.pdf/My Book.pdf", "%PDF-book"),
        ("Lecture.md", "# Lecture\n"),
        (".pdf/Lecture.pdf", "%PDF-lecture"),
    ]);
    let v = open_with_trash(&f);

    // Deleting Book 1 keeps Books/.pdf/My Book.pdf because Book 2 still names it in frontmatter.
    v.delete("Books/Book 1.md").unwrap();
    assert_eq!(f.get("Books/.pdf/My Book.pdf"), "%PDF-book");

    // Deleting Book 2 removes Books/.pdf/My Book.pdf and prunes empty Books/.pdf/.
    v.delete("Books/Book 2.md").unwrap();
    assert!(!f.root().join("Books/.pdf/My Book.pdf").exists());
    assert!(!f.root().join("Books/.pdf").exists());

    // Restoring Book 2 brings Books/.pdf/My Book.pdf back too.
    let book2 = v
        .trash()
        .into_iter()
        .find(|t| t.path == "Books/Book 2.md")
        .unwrap();
    v.restore(&book2.id).unwrap();
    assert_eq!(f.get("Books/.pdf/My Book.pdf"), "%PDF-book");

    // Deleting Lecture.md removes exact-stem .pdf/Lecture.pdf and prunes empty .pdf/.
    v.delete("Lecture.md").unwrap();
    assert!(!f.root().join(".pdf/Lecture.pdf").exists());
    assert!(!f.root().join(".pdf").exists());
}

#[test]
fn deleting_last_sharing_note_protects_a_replacement_on_restore() {
    let f = Fixture::new(&[
        ("a.md", "![[x.png]]"),
        ("b.md", "![[x.png]]"),
        (".attachments/x.png", "old"),
    ]);
    let v = open_with_trash(&f);
    v.delete("a.md").unwrap();
    assert_eq!(f.get(".attachments/x.png"), "old");
    v.delete("b.md").unwrap();
    assert!(!f.root().join(".attachments/x.png").exists());
    f.put(".attachments/x.png", "new");
    let note = v.trash().into_iter().find(|t| t.path == "b.md").unwrap();
    v.restore(&note.id).unwrap();
    assert_eq!(f.get(".attachments/x.png"), "new");
    assert!(v.trash().iter().any(|t| t.path == ".attachments/x.png"));
}

#[test]
fn removed_images_only_trash_newly_unused_hidden_attachments() {
    let image = ".attachments/Book one/p1-fig1.png";
    let f = Fixture::new(&[
        (image, "image"),
        (".attachments/shared.png", "shared"),
        (".attachments/other.png", "unrelated"),
        (".attachments/data.pdf", "data"),
        ("outside.png", "external"),
        (
            "a.md",
            "![](.attachments/Book%20one/p1-fig1.png) ![[shared.png]] ![[outside.png]] ![[data.pdf]]",
        ),
        ("b.md", "[shared](.attachments/shared.png)"),
    ]);
    let v = f.open(false);
    v.write("a.md", "kept", &v.read("a.md").unwrap().hash)
        .unwrap();
    v.trash_removed_images().unwrap();
    let trash = v.trash();
    assert_eq!(trash.len(), 1);
    assert_eq!(trash[0].path, image);
    assert!(!f.root().join(".attachments/Book one").exists());
    assert_eq!(v.restore(&trash[0].id).unwrap(), image);
    assert_eq!(f.get(image), "image");
    assert_eq!(f.get(".attachments/shared.png"), "shared");
    assert_eq!(f.get(".attachments/other.png"), "unrelated");
    assert_eq!(f.get("outside.png"), "external");
    assert_eq!(f.get(".attachments/data.pdf"), "data");
}

#[test]
fn removed_images_distinguish_same_named_figures_and_protect_html() {
    let f = Fixture::new(&[
        ("a.md", "![](.attachments/A/p1.png) ![[cover.png]]"),
        (
            "b.md",
            "![](.attachments/B/p1.png) <img src=\".attachments/cover.png\">",
        ),
        (".attachments/A/p1.png", "a"),
        (".attachments/B/p1.png", "b"),
        (".attachments/cover.png", "cover"),
    ]);
    let v = f.open(false);
    v.write("a.md", "", &v.read("a.md").unwrap().hash).unwrap();
    v.trash_removed_images().unwrap();
    assert_eq!(v.trash().len(), 1);
    assert_eq!(v.trash()[0].path, ".attachments/A/p1.png");
}

#[test]
fn removed_images_recheck_after_undo_move_and_replacement() {
    let f = Fixture::new(&[
        ("a.md", "![[x.png]] ![[x.png]]"),
        (".attachments/x.png", "original"),
    ]);
    let v = f.open(false);
    let save = |text| {
        v.write("a.md", text, &v.read("a.md").unwrap().hash)
            .unwrap();
    };
    save("![[x.png]]");
    v.trash_removed_images().unwrap();
    save("");
    save("![[x.png]]");
    v.trash_removed_images().unwrap();
    save("");
    f.put("b.md", "![[x.png]]");
    v.trash_removed_images().unwrap();
    assert_eq!(f.get(".attachments/x.png"), "original");
    f.put("b.md", "");
    save("![[x.png]]");
    save("");
    f.put(".attachments/x.png", "replacement");
    v.trash_removed_images().unwrap();
    assert_eq!(f.get(".attachments/x.png"), "replacement");
    assert!(v.trash().is_empty());
    save("![[x.png]]");
    save("");
    v.trash_removed_images().unwrap();
    assert_eq!(v.trash().len(), 1);
}

#[test]
fn deleting_moves_to_the_vaults_trash_and_restore_puts_it_back() {
    let f = Fixture::new(&[("F/a.md", "alpha"), ("b.md", "beta")]);
    let v = open_with_trash(&f);
    let told = Arc::new(Told::default());
    v.observe_notes(told.clone()).unwrap();
    let take = || std::mem::take(&mut *told.0.lock());
    v.delete("F/a.md").unwrap();
    assert!(!paths_of(&v).contains(&"F/a.md".to_string()));
    let trash = v.trash();
    assert_eq!(trash.len(), 1);
    assert_eq!(
        (trash[0].path.as_str(), trash[0].kind),
        ("F/a.md", FileKind::Note)
    );
    assert_eq!(v.trashed_text(&trash[0].id).unwrap(), "alpha");
    // Its folder gone meanwhile: made again.
    v.delete("F").unwrap();
    assert_eq!(v.trash()[0].kind, FileKind::Folder);
    take();
    assert_eq!(v.restore(&trash[0].id).unwrap(), "F/a.md");
    assert_eq!(f.get("F/a.md"), "alpha");
    // The observer hears where it came back to, then its text.
    assert_eq!(take(), ["restored F/a.md -> F/a.md", "Local F/a.md: alpha"]);
    assert!(paths_of(&v).contains(&"F/a.md".to_string()));
    assert_eq!(v.trash().len(), 1, "the folder's still there");
    // Back beside a file that took its name.
    v.delete("b.md").unwrap();
    v.create("b.md", "new").unwrap();
    let id = v.trash()[0].id.clone();
    take();
    assert_eq!(v.restore(&id).unwrap(), "b 1.md");
    assert_eq!(take(), ["restored b.md -> b 1.md", "Local b 1.md: beta"]);
    assert_eq!(
        (f.get("b.md"), f.get("b 1.md")),
        ("new".into(), "beta".into())
    );
    // Deleted for good, by hand or after a week.
    let folder = v.trash()[0].id.clone();
    v.delete_trashed(&folder).unwrap();
    assert!(v.trash().is_empty());
    assert!(matches!(v.restore(&folder), Err(Error::NotFound(_))));
    assert!(matches!(v.restore("../F"), Err(Error::NotFound(_))));
    v.delete("b.md").unwrap();
    v.inner
        .purge_trash(std::time::SystemTime::now() + trash::KEPT_FOR);
    assert!(v.trash().is_empty());
}

#[test]
fn a_trashed_folder_lists_what_is_in_it() {
    let f = Fixture::new(&[
        ("F/b.md", "b"),
        ("F/a.md", "a"),
        ("F/sub/c.png", "c"),
        ("F/.DS_Store", ""),
        ("d.md", "d"),
    ]);
    let v = open_with_trash(&f);
    v.delete("F").unwrap();
    v.delete("d.md").unwrap();
    let trash = v.trash();
    let folder = trash.iter().find(|t| t.path == "F").unwrap();
    let listed: Vec<(String, FileKind)> = v
        .trashed_folder(&folder.id)
        .unwrap()
        .into_iter()
        .map(|e| (e.path, e.kind))
        .collect();
    // Where each was, folders first at each level, hidden files left out.
    assert_eq!(
        listed,
        [
            ("F/sub".to_string(), FileKind::Folder),
            ("F/sub/c.png".to_string(), FileKind::Attachment),
            ("F/a.md".to_string(), FileKind::Note),
            ("F/b.md".to_string(), FileKind::Note),
        ]
    );
    let file = trash.iter().find(|t| t.path == "d.md").unwrap();
    assert!(matches!(
        v.trashed_folder(&file.id),
        Err(Error::NotFound(_))
    ));
}

fn hits_of(v: &Vault, q: &str) -> Vec<SearchHit> {
    let mut hits = Vec::new();
    v.search(q, 20, |h| {
        hits.push(h);
        ControlFlow::Continue(())
    })
    .unwrap();
    hits
}

#[test]
fn a_pdfs_text_is_searched_by_page_and_read_again_only_when_it_changes() {
    let f = Fixture::new(&[
        ("Home.md", "home"),
        ("books/Measure Theory.pdf", "%PDF-1 first"),
    ]);
    let v = f.open(false);
    let stale = v.stale_pdfs().unwrap();
    assert_eq!(stale.gone, Vec::<String>::new());
    assert_eq!(stale.read.len(), 1);
    let (path, stamp) = stale.read[0].clone();
    assert_eq!(path, "books/Measure Theory.pdf");
    let pages = [
        "Sigma algebras come first.".to_string(),
        "Then the Lebesgue integral.".to_string(),
    ];
    v.index_pdf(&path, stamp, &pages).unwrap();

    let hits = hits_of(&v, "lebesgue");
    assert_eq!(hits.len(), 1);
    assert_eq!(
        (hits[0].path.as_str(), hits[0].line),
        ("books/Measure Theory.pdf", 1)
    );
    assert!(
        hits[0].snippet.contains("\u{2}Lebesgue\u{3}"),
        "{:?}",
        hits[0].snippet
    );
    // Its name finds it (without the extension: "pdf" finds nothing).
    assert_eq!(hits_of(&v, "measure").len(), 1);
    assert!(hits_of(&v, "pdf").is_empty());
    assert_eq!(v.stale_pdfs().unwrap(), StalePdfs::default());

    // Changed on disk: read again.
    f.put("books/Measure Theory.pdf", "%PDF-1 second, longer");
    v.rescan().unwrap();
    assert_eq!(v.stale_pdfs().unwrap().read.len(), 1);

    // Text read from a copy that has since changed isn't kept.
    let mut old = v.stale_pdfs().unwrap().read[0].1;
    old.size += 1;
    v.index_pdf(&path, old, &["Stale words".to_string()])
        .unwrap();
    assert!(hits_of(&v, "stale").is_empty());

    // Deleted: its text goes too.
    fs::remove_file(f.root().join(&path)).unwrap();
    v.rescan().unwrap();
    assert!(hits_of(&v, "lebesgue").is_empty());
    assert_eq!(v.stale_pdfs().unwrap(), StalePdfs::default());
}

#[test]
fn a_renamed_pdf_is_listed_to_read_under_its_new_name() {
    let f = Fixture::new(&[("a.pdf", "%PDF")]);
    let v = f.open(false);
    let (path, stamp) = v.stale_pdfs().unwrap().read[0].clone();
    v.index_pdf(&path, stamp, &["words".to_string()]).unwrap();
    v.rename("a.pdf", "b.pdf", false).unwrap();
    assert!(hits_of(&v, "words").is_empty());
    let stale = v.stale_pdfs().unwrap();
    assert_eq!(
        stale.read.iter().map(|r| r.0.as_str()).collect::<Vec<_>>(),
        ["b.pdf"]
    );
}

#[test]
fn a_pdf_saved_with_highlights_keeps_its_text_without_being_read_again() {
    let f = Fixture::new(&[("a.pdf", "%PDF-1 pages")]);
    let v = f.open(false);
    let (path, stamp) = v.stale_pdfs().unwrap().read[0].clone();
    let pages = [
        "Sigma algebras.".to_string(),
        "Lebesgue \u{c} integral.".to_string(),
    ];
    v.index_pdf(&path, stamp, &pages).unwrap();
    let len = fs::metadata(f.root().join(&path)).unwrap().len();
    assert_eq!(
        v.replace_file_from(&path, len, 0, b" highlights", "main")
            .unwrap(),
        FileReplaced::Written
    );
    v.rescan().unwrap();
    let stale = v.stale_pdfs().unwrap();
    assert_eq!(stale, StalePdfs::default());
    let hits = hits_of(&v, "lebesgue");
    assert_eq!((hits.len(), hits[0].line), (1, 1));
    assert_eq!(hits_of(&v, "sigma").len(), 1);
}

#[test]
fn agent_line_ranges() {
    let text = "α\r\n\n🪴\n";
    let f = Fixture::new(&[("a.txt", text)]);
    let v = f.open(false);
    for line in 1..=6 {
        for limit in [None, Some(0), Some(1), Some(2), Some(6)] {
            let expected = text
                .split('\n')
                .skip(line - 1)
                .take(limit.unwrap_or(usize::MAX))
                .collect::<Vec<_>>()
                .join("\n");
            assert_eq!(v.read_lines("a.txt", line, limit).unwrap(), expected);
        }
    }
    assert!(v.read_lines("../escape", 1, None).is_err());
}

#[test]
fn list_hidden_and_hidden_file_io() {
    let f = Fixture::new(&[
        ("Books/Note.md", "visible"),
        ("Books/.env", "KEY=1"),
        ("Books/.pdf/Book.pdf", "pdf-bytes"),
        ("Books/.pdf/.meta.json", "{}"),
        (".git/HEAD", "ref: refs/heads/main"),
        (".DS_Store", "x"),
    ]);
    let outside = tempfile::tempdir().unwrap();
    std::fs::write(outside.path().join("secret"), "nope").unwrap();
    std::os::unix::fs::symlink(outside.path(), f.root().join("Books/.link")).unwrap();

    let v = f.open(false);
    // Normal tree still excludes hidden entries.
    assert!(
        !paths_of(&v)
            .iter()
            .any(|p| p.contains(".env") || p.contains(".pdf"))
    );

    // Root hidden listing returns dot-entries only, no symlinks.
    let mut root_hidden: Vec<_> = v
        .list_hidden("")
        .unwrap()
        .into_iter()
        .map(|e| (e.path, e.kind))
        .collect();
    root_hidden.sort_by(|a, b| a.0.cmp(&b.0));
    assert!(root_hidden.contains(&(".git".into(), FileKind::Folder)));
    assert!(root_hidden.contains(&(".DS_Store".into(), FileKind::Attachment)));
    assert!(!root_hidden.iter().any(|(p, _)| p == "Books"));

    // Visible folder returns its direct hidden children, skipping symlinks.
    let mut books_hidden: Vec<_> = v
        .list_hidden("Books")
        .unwrap()
        .into_iter()
        .map(|e| (e.path, e.kind))
        .collect();
    books_hidden.sort_by(|a, b| a.0.cmp(&b.0));
    assert_eq!(
        books_hidden,
        vec![
            ("Books/.env".into(), FileKind::Attachment),
            ("Books/.pdf".into(), FileKind::Folder),
        ]
    );

    // Hidden folder returns all direct children (both normal and dot-prefixed).
    let mut pdf_children: Vec<_> = v
        .list_hidden("Books/.pdf")
        .unwrap()
        .into_iter()
        .map(|e| (e.path, e.kind))
        .collect();
    pdf_children.sort_by(|a, b| a.0.cmp(&b.0));
    assert_eq!(
        pdf_children,
        vec![
            ("Books/.pdf/.meta.json".into(), FileKind::Attachment),
            ("Books/.pdf/Book.pdf".into(), FileKind::Attachment),
        ]
    );

    // Reading and writing hidden text files works without touching the index.
    let env = v.read_hidden("Books/.env").unwrap();
    assert_eq!(env.text, "KEY=1");
    assert!(matches!(
        v.write_hidden("Books/.env", "KEY=2", "bad-hash").unwrap(),
        WriteOutcome::Conflict { .. }
    ));
    let written = v.write_hidden("Books/.env", "KEY=2", &env.hash).unwrap();
    assert!(matches!(written, WriteOutcome::Written { .. }));
    assert_eq!(v.read_hidden("Books/.env").unwrap().text, "KEY=2");
    assert!(v.disk_file_any("Books/.link/secret").is_err());
    assert!(v.list_hidden("../outside").is_err());
}

#[test]
fn hidden_folder_file_roundtrip() {
    let file = "Books/.pdf/Example.pdf";
    let f = Fixture::new(&[
        (file, "example"),
        (".git/config", "protected"),
        (".orchid/keep", "safe"),
    ]);
    let v = open_with_trash(&f);
    for path in [
        ".git/config",
        ".orchid/keep",
        ".git",
        ".orchid",
        "Books/.pdf/../Example.pdf",
    ] {
        assert!(v.delete(path).is_err());
    }
    v.check_delete(&[file.to_owned()]).unwrap();
    v.delete(file).unwrap();
    assert!(!f.root().join(file).exists());
    let id = v.trash().pop().unwrap().id;
    assert_eq!(v.restore(&id).unwrap(), file);
    assert_eq!(f.get(file), "example");
}

#[test]
fn dot_files_and_hidden_folders_go_to_the_trash_and_back() {
    let f = Fixture::new(&[
        ("Books/Note.md", "n"),
        ("Books/.DS_Store", "x"),
        ("Books/.pdf/Book.pdf", "book"),
        ("Books/.pdf/.meta.json", "{}"),
        // Named as the trash's own notes are.
        (".images/a.png", "a"),
        (".from", "me"),
    ]);
    let v = open_with_trash(&f);
    for (path, inside) in [
        ("Books/.DS_Store", "Books/.DS_Store"),
        ("Books/.pdf", "Books/.pdf/.meta.json"),
        (".images", ".images/a.png"),
        (".from", ".from"),
    ] {
        let was = f.get(inside);
        v.check_delete(&[path.to_owned()]).unwrap();
        v.delete(path).unwrap();
        assert!(!f.root().join(path).exists(), "{path}");
        let trashed = v.trash().remove(0);
        assert_eq!(trashed.path, path);
        assert_eq!(v.restore(&trashed.id).unwrap(), path);
        assert_eq!(f.get(inside), was);
        assert!(v.trash().is_empty());
    }

    let v = f.open(false);
    v.delete("Books/.pdf").unwrap();
    assert!(!f.root().join("Books/.pdf").exists());
}

fn vault_of(notes: &[(&str, &str)]) -> (Fixture, Vault) {
    let f = Fixture::new(notes);
    let v = f.open(false);
    (f, v)
}

#[test]
fn hits_say_which_section_they_are_in() {
    let (_d, v) = vault_of(&[(
        "n.md",
        "---\ntags: [a]\n---\nan orchid first\n\n# Growing orchids\n\nwater the orchid\n\n## Light\n\n> [!note] Orchid shade\n> orchid sun\n",
    )]);
    for exact in [false, true] {
        let mut hits = Vec::new();
        let keep = |h| {
            hits.push(h);
            ControlFlow::Continue(())
        };
        if exact {
            v.search_exact("orchid", Default::default(), 10, keep)
                .unwrap();
        } else {
            v.search("orchid", 10, keep).unwrap();
        }
        let hit = hits.pop().unwrap();
        let mut got = vec![(hit.line, hit.section)];
        got.extend(hit.more.into_iter().map(|m| (m.line, m.section)));
        got.sort();
        let section = |s: &str| Some(s.to_string());
        for want in [
            (3, None),
            (7, section("Growing orchids")),
            (12, section("Light")),
        ] {
            // The word search shows nearby lines as one excerpt.
            assert!(got.contains(&want) || !exact, "{want:?} in {got:?}");
        }
        assert!(!got.contains(&(5, section("Growing orchids"))), "{got:?}");
    }
}

#[test]
fn headings_and_callout_titles_are_found_by_their_words() {
    let (_d, v) = vault_of(&[
        (
            "a.md",
            "# Large samples\n\n> [!theorem]- Large deviations ^ld\n> x\n\n```\n> [!note] Large code\n```\n",
        ),
        ("b/c.md", "## Not so large\n\n### Enlarged É samples\n"),
    ]);
    let find = |q: &str, n| -> Vec<(String, u8, u32)> {
        let found = v.headings_matching(q, n).unwrap();
        found
            .into_iter()
            .map(|h| (h.text, h.level, h.line))
            .collect()
    };
    let row = |t: &str, l, n| (t.to_string(), l, n);
    assert_eq!(
        find("large", 9),
        [
            row("Large samples", 1, 0),
            row("Large deviations", 0, 2),
            row("Not so large", 2, 0),
            row("Enlarged É samples", 3, 2),
        ]
    );
    assert_eq!(find("large", 1), [row("Large samples", 1, 0)]);
    assert_eq!(find("SAMPLES é", 9), [row("Enlarged É samples", 3, 2)]);
    assert!(find(" ", 9).is_empty());
    // A callout's title isn't a section of the note.
    assert_eq!(v.headings_of("a.md").unwrap().len(), 1);
}

#[test]
fn open_tasks_are_counted_as_notes_change() {
    let (_d, v) = vault_of(&[
        (
            "a.md",
            "- [ ] one\n- [x] done\n- [ ] \n> 2. [ ] two\n\t* [ ] three\nx [ ] no\n-[ ] no\n[ ] no\n",
        ),
        ("b.md", "+ [ ]\n- [ ] four"),
    ]);
    assert_eq!(v.open_tasks().unwrap(), 4);
    let hash = v.read("b.md").unwrap().hash;
    v.write("b.md", "- [x] four", &hash).unwrap();
    assert_eq!(v.open_tasks().unwrap(), 3);
    v.delete("a.md").unwrap();
    assert_eq!(v.open_tasks().unwrap(), 0);
}

#[test]
fn a_backlink_comes_with_its_sentences() {
    let (_d, v) = vault_of(&[
        ("t.md", "[[t]] itself"),
        (
            "a.md",
            "# Top\n\nBefore. Uses [[t]] and [[t|again]]. After.\n\n## Low\n\n- [x](t.md)\n",
        ),
        ("b.md", "![[t]]"),
        ("c.md", "nothing"),
    ]);
    let got = v.link_contexts("t.md").unwrap();
    let mark = |s: &str| s.replace(['\u{2}', '\u{3}'], "|");
    assert_eq!(got.len(), 2);
    assert_eq!(got[0].path, "a.md");
    assert_eq!(mark(&got[0].snippet), "Uses |[[t]]| and [[t|again]].");
    assert_eq!((got[0].line, got[0].section.as_deref()), (2, Some("Top")));
    assert_eq!(got[0].more.len(), 1);
    assert_eq!(mark(&got[0].more[0].snippet), "- |[x](t.md)|");
    assert_eq!(got[0].more[0].section.as_deref(), Some("Low"));
    assert_eq!(mark(&got[1].snippet), "|![[t]]|");
    assert!(v.link_contexts("c.md").unwrap().is_empty());
}

#[test]
fn replacing_changes_what_an_exact_search_finds_and_can_be_undone() {
    let (_d, v) = vault_of(&[
        ("a.md", "---\nk: Rose\n---\nrose, ROSE and roses"),
        ("b.md", "a rose"),
        ("locked.md", "a rose"),
        ("c.md", "tulip"),
    ]);
    let opts = |match_case, whole_word, regex| ExactSearch {
        match_case,
        whole_word,
        regex,
    };
    let skip = ["locked.md".to_string()];
    let text = |p: &str| v.read(p).unwrap().text;
    let count = v
        .count_matches("rose", opts(false, false, false), &skip)
        .unwrap();
    assert_eq!((count.notes, count.matches), (2, 5));

    // `$1` is only special in a regex.
    let r = v
        .replace_matches("rose", opts(true, true, false), "$1", None, &skip)
        .unwrap();
    assert!(r.skipped.is_empty());
    assert_eq!(text("a.md"), "---\nk: Rose\n---\n$1, ROSE and roses");
    assert_eq!(
        (text("b.md"), text("locked.md")),
        ("a $1".into(), "a rose".into())
    );
    // Search knows at once.
    assert_eq!(
        v.count_matches("rose", opts(true, true, false), &[])
            .unwrap()
            .notes,
        1
    );

    for r in r.changed {
        assert!(matches!(
            v.write(&r.path, &r.before, &r.hash).unwrap(),
            WriteOutcome::Written { .. }
        ));
    }
    assert_eq!(text("b.md"), "a rose");

    let r = v
        .replace_matches(
            "(r)ose(s?)",
            opts(true, false, true),
            "${1}uby$2",
            Some("a.md"),
            &[],
        )
        .unwrap();
    assert_eq!((r.changed.len(), r.changed[0].count), (1, 2));
    assert_eq!(text("a.md"), "---\nk: Rose\n---\nruby, ROSE and rubys");
    assert_eq!(text("b.md"), "a rose");
    assert!(
        v.replace_matches("(", opts(false, false, true), "", None, &[])
            .is_err()
    );
    assert_eq!(
        v.replace_matches("", opts(false, false, false), "x", None, &[])
            .unwrap()
            .changed,
        []
    );
}
