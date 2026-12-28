use super::*;
use crate::links::LinkResolver;
use crate::parse::parse;

fn open() -> (tempfile::TempDir, Index) {
    let dir = tempfile::tempdir().unwrap();
    let (idx, fresh) = Index::open(&dir.path().join("cache/index.sqlite")).unwrap();
    assert!(fresh);
    (dir, idx)
}

fn add(idx: &Index, path: &str, text: &str) -> i64 {
    idx.write(|tx| {
        let id = tx.upsert_file(
            path,
            FileKind::Note,
            text.len() as u64,
            1,
            Some(&blake3::hash(text.as_bytes()).into()),
        )?;
        let parsed = parse(text);
        tx.set_note(id, path, &parsed, &vec![None; parsed.links.len()], false)?;
        Ok(id)
    })
    .unwrap()
}

fn resolve_all(idx: &Index) {
    let mut r = LinkResolver::new();
    for f in idx.files().unwrap() {
        if f.kind != FileKind::Folder {
            r.insert(&f.path);
        }
    }
    idx.resolve_links(&r, &LinkScope::All).unwrap();
}

fn sample() -> (tempfile::TempDir, Index) {
    let (d, idx) = open();
    add(
        &idx,
        "Home.md",
        "# Home\n\nSee [[Alpha]] and [[Missing]].\n\n## Next\nText [[#Next]]",
    );
    add(
        &idx,
        "notes/Alpha.md",
        "---\naliases: [First]\n---\nAlpha body about orchids.\n\nlinks [[Home]]",
    );
    add(
        &idx,
        "notes/Beta.md",
        "Beta mentions Alpha by name.\nAnd orchids too.",
    );
    resolve_all(&idx);
    (d, idx)
}

#[test]
fn meta_values_and_reset() {
    let (_d, idx) = sample();
    assert_eq!(idx.meta("k").unwrap(), None);
    idx.set_meta("k", "1").unwrap();
    idx.set_meta("k", "2").unwrap();
    assert_eq!(idx.meta("k").unwrap().as_deref(), Some("2"));
    idx.reset().unwrap();
    assert!(idx.files().unwrap().is_empty());
    assert_eq!(idx.meta("k").unwrap(), None);
}

#[test]
fn reopening_keeps_data_and_version_bump_rebuilds() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("index.sqlite");
    {
        let (idx, fresh) = Index::open(&db).unwrap();
        assert!(fresh);
        add(&idx, "a.md", "x");
    }
    let (idx, fresh) = Index::open(&db).unwrap();
    assert!(!fresh);
    assert_eq!(idx.files().unwrap().len(), 1);
    drop(idx);
    rusqlite::Connection::open(&db)
        .unwrap()
        .execute_batch("PRAGMA user_version = 0")
        .unwrap();
    let (idx, fresh) = Index::open(&db).unwrap();
    assert!(fresh);
    assert!(idx.files().unwrap().is_empty());
}

#[test]
fn a_version_1_index_is_rebuilt() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("index.sqlite");
    // Version 1's schema, with a row in each table.
    rusqlite::Connection::open(&db)
        .unwrap()
        .execute_batch(
            "CREATE TABLE files (id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE,
                kind TEXT NOT NULL, size INTEGER NOT NULL, mtime_ns INTEGER NOT NULL, hash BLOB);
             CREATE TABLE notes (file_id INTEGER PRIMARY KEY REFERENCES files(id) ON DELETE CASCADE,
                title TEXT NOT NULL, frontmatter TEXT, aliases TEXT NOT NULL, body_line INTEGER NOT NULL);
             CREATE TABLE links (id INTEGER PRIMARY KEY, src_id INTEGER NOT NULL, target_text TEXT NOT NULL,
                target_key TEXT NOT NULL, target_id INTEGER, kind TEXT NOT NULL, subpath TEXT, alias TEXT,
                line INTEGER NOT NULL, col INTEGER NOT NULL);
             CREATE TABLE tags (file_id INTEGER NOT NULL, tag TEXT NOT NULL, line INTEGER NOT NULL);
             CREATE INDEX tags_tag ON tags(tag);
             CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
             INSERT INTO files VALUES (1, 'a.md', 'note', 1, 1, NULL);
             INSERT INTO notes VALUES (1, 'a', NULL, '[]', 0);
             INSERT INTO tags VALUES (1, 'x', 0);
             PRAGMA user_version = 1;",
        )
        .unwrap();
    let (idx, fresh) = Index::open(&db).unwrap();
    assert!(fresh, "an old version means a full reindex");
    assert!(idx.files().unwrap().is_empty());
    add(&idx, "a.md", "---\naliases: [A]\n---\n[[b]] #t");
    assert_eq!(idx.aliases_of("a.md").unwrap(), ["A"]);
    assert_eq!(idx.outgoing("a.md").unwrap().len(), 1);
}

fn secondary_indexes(idx: &Index) -> Vec<String> {
    let conn = idx.reader();
    let mut stmt = conn
        .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name",
        )
        .unwrap();
    stmt.query_map([], |r| r.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap()
}

#[test]
fn opening_restores_secondary_indexes_a_cancelled_bulk_load_dropped() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("index.sqlite");
    let all = {
        let (idx, _) = Index::open(&db).unwrap();
        let all = secondary_indexes(&idx);
        assert!(all.len() >= 3, "{all:?}");
        idx.write(|tx| tx.drop_secondary_indexes()).unwrap();
        assert_ne!(secondary_indexes(&idx), all);
        all
    };
    let (idx, fresh) = Index::open(&db).unwrap();
    assert!(!fresh);
    assert_eq!(secondary_indexes(&idx), all);
}

#[test]
fn a_bulk_load_keeps_the_indexes_changes_during_it_need() {
    let (_d, idx) = open();
    let all = secondary_indexes(&idx);
    idx.write(|tx| tx.drop_secondary_indexes()).unwrap();
    // Deleting or re-indexing a note finds its rows through this.
    assert_eq!(secondary_indexes(&idx), vec!["links_src"]);
    let mut n = 0;
    while idx.write(|tx| tx.create_secondary_index(n)).unwrap() {
        n += 1;
    }
    assert_eq!(secondary_indexes(&idx), all, "built one at a time");
}

#[test]
fn backlinks_and_outgoing() {
    let (_d, idx) = sample();
    let bl = idx.backlinks("notes/Alpha.md").unwrap();
    assert_eq!(bl, vec!["Home.md"]);
    // self-link [[#Next]] is not a backlink
    assert_eq!(idx.backlinks("Home.md").unwrap().len(), 1);
    let out = idx.outgoing("Home.md").unwrap();
    let targets: Vec<_> = out.iter().map(|o| o.target_path.as_deref()).collect();
    // [[Alpha]], [[Missing]], [[#Next]]
    assert_eq!(targets, vec![Some("notes/Alpha.md"), None, Some("Home.md")]);
}

#[test]
fn remove_folder_cascades_and_unresolves_links() {
    let (_d, idx) = sample();
    let removed = idx.write(|tx| tx.remove("notes")).unwrap();
    assert_eq!(removed.len(), 2);
    let out = idx.outgoing("Home.md").unwrap();
    assert_eq!(
        out[0].target_path, None,
        "link to deleted note becomes unresolved"
    );
}

#[test]
fn rename_keeps_links_and_note_data() {
    let (_d, idx) = sample();
    idx.write(|tx| tx.rename("notes", "archive/notes")).unwrap();
    let out = idx.outgoing("Home.md").unwrap();
    assert_eq!(
        out[0].target_path.as_deref(),
        Some("archive/notes/Alpha.md")
    );
    idx.write(|tx| tx.rename("archive/notes/Alpha.md", "archive/notes/Omega.md"))
        .unwrap();
    assert_eq!(
        idx.aliases_of("archive/notes/Omega.md").unwrap(),
        vec!["First"]
    );
}

#[test]
fn targeted_resolution_picks_up_new_files() {
    let (_d, idx) = sample();
    add(&idx, "Missing.md", "now exists");
    let mut r = LinkResolver::new();
    for f in idx.files().unwrap() {
        r.insert(&f.path);
    }
    let changed = idx
        .resolve_links(
            &r,
            &LinkScope::Targeted {
                srcs: vec!["Missing.md".into()],
                keys: vec!["missing".into()],
            },
        )
        .unwrap();
    assert_eq!(changed, 1);
    assert_eq!(idx.backlinks("Missing.md").unwrap()[0], "Home.md");
}

#[test]
fn resolving_by_many_keys_reads_the_links_once_during_a_bulk_load() {
    let (_d, idx) = open();
    idx.write(|tx| {
        tx.drop_secondary_indexes()?;
        let parsed = parse(&"[[some target]] ".repeat(20));
        for i in 0..2_000 {
            let path = format!("n{i}.md");
            let id = tx.upsert_file(&path, FileKind::Note, 1, 1, None)?;
            tx.set_note(id, &path, &parsed, &vec![None; 20], true)?;
        }
        Ok(())
    })
    .unwrap();
    let r = LinkResolver::new();
    let time = |keys: usize| {
        let scope = LinkScope::Targeted {
            srcs: Vec::new(),
            keys: (0..keys).map(|k| format!("key {k}")).collect(),
        };
        let start = std::time::Instant::now();
        idx.resolve_links(&r, &scope).unwrap();
        start.elapsed()
    };
    // Best of three, interleaved: the machine is often busy.
    let (mut few, mut many) = (std::time::Duration::MAX, std::time::Duration::MAX);
    for _ in 0..3 {
        few = few.min(time(2));
        many = many.min(time(200));
    }
    assert!(many < few * 20, "2 keys: {few:?}, 200 keys: {many:?}");
}

#[test]
fn targeted_link_lookups_use_the_indexes_when_present() {
    let (_d, idx) = sample();
    let conn = idx.reader();
    let plan = |sql: &str| -> String {
        let mut stmt = conn.prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap();
        let rows = stmt
            .query_map(["[\"a\"]"], |r| r.get::<_, String>(3))
            .unwrap();
        rows.map(|r| r.unwrap()).collect::<Vec<_>>().join("; ")
    };
    let by_key = plan(LINKS_TO_KEYS);
    assert!(by_key.contains("INDEX links_key"), "{by_key}");
    let by_src = plan(LINKS_FROM);
    assert!(by_src.contains("INDEX links_src"), "{by_src}");
}

#[test]
fn aliases_and_stamps() {
    let (_d, idx) = sample();
    assert_eq!(
        idx.aliases().unwrap(),
        vec![("notes/Alpha.md".to_string(), vec!["First".to_string()])]
    );
    let s = idx.stamps().unwrap();
    assert_eq!(s.len(), 3);
    assert!(s["Home.md"].hash.is_some());
    assert_eq!(
        idx.stamp("notes/Beta.md").unwrap().unwrap().kind,
        FileKind::Note
    );
    assert_eq!(idx.stamp("nope.md").unwrap(), None);
}

#[test]
fn subtree_predicate_uses_the_path_index() {
    let (_d, idx) = open();
    for col in ["path", "f.path"] {
        let sql = format!(
            "EXPLAIN QUERY PLAN SELECT f.path FROM files f WHERE {}",
            super::under(col)
        );
        let conn = idx.reader();
        let mut stmt = conn.prepare(&sql).unwrap();
        let plan: Vec<String> = stmt
            .query_map(["a"], |r| r.get::<_, String>(3))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        assert!(
            plan.iter().all(|d| !d.starts_with("SCAN")),
            "{col}: full table scan in {plan:?}"
        );
    }
}

#[test]
fn subtree_excludes_siblings_sharing_a_prefix() {
    let (_d, idx) = open();
    idx.write(|tx| {
        for p in [
            "f1",
            "f1/a.md",
            "f1/sub/b.md",
            "f1-x.md",
            "f10.md",
            "f10/c.md",
        ] {
            tx.upsert_file(p, FileKind::Note, 1, 1, None)?;
        }
        Ok(())
    })
    .unwrap();
    let mut got: Vec<_> = idx.stamps_under("f1").unwrap().into_keys().collect();
    got.sort();
    assert_eq!(got, vec!["f1", "f1/a.md", "f1/sub/b.md"]);
}

#[test]
fn subtree_of_the_root_is_everything() {
    let (_d, idx) = sample();
    let mut got: Vec<_> = idx.stamps_under("").unwrap().into_keys().collect();
    got.sort();
    assert_eq!(got, vec!["Home.md", "notes/Alpha.md", "notes/Beta.md"]);
    assert_eq!(idx.notes_under("").unwrap().len(), 3);
}

#[test]
fn a_dirty_open_leaves_secondary_indexes_to_the_reset() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("index.sqlite");
    let all = {
        let (idx, _) = Index::open(&db).unwrap();
        let all = secondary_indexes(&idx);
        idx.write(|tx| tx.drop_secondary_indexes()).unwrap();
        idx.set_search_dirty(true).unwrap();
        all
    };
    let (idx, fresh) = Index::open(&db).unwrap();
    assert!(!fresh);
    assert_eq!(secondary_indexes(&idx), ["links_src"]);
    idx.reset().unwrap();
    assert_eq!(secondary_indexes(&idx), all);
}
