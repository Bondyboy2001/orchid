//! Cell output caches are per notebook, outside the vault. After the first
//! save, only changed rows are written.

use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use orchid_api::{CmdError, CmdResult};

use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, params};
use serde::Deserialize;
use serde_json::value::RawValue;

#[derive(Deserialize)]
struct Patch<'a> {
    base: Option<&'a str>,
    remove: Vec<i64>,
    #[serde(borrow)]
    cells: Vec<(i64, &'a RawValue)>,
}

fn io_error(e: impl std::fmt::Display) -> CmdError {
    CmdError::Io(e.to_string())
}

/// Open a notebook's outputs to change them. They're disposable 30-day caches
/// (load() falls back cleanly on corrupt/empty DBs), so SQLite's rollback is
/// kept in memory and every cell run skips the F_FULLFSYNC barriers.
fn open_rw(db: &Path) -> rusqlite::Result<Connection> {
    let conn = Connection::open(db)?;
    conn.pragma_update(None, "journal_mode", "MEMORY")?;
    conn.pragma_update(None, "synchronous", "OFF")?;
    Ok(conn)
}

fn revision(conn: &Connection) -> rusqlite::Result<Option<String>> {
    conn.query_row("SELECT revision FROM state", [], |r| r.get(0))
        .optional()
}

/// Outputs not saved for this long are dropped (the notebook was deleted,
/// renamed or not opened since).
const KEPT_FOR: Duration = Duration::from_secs(30 * 24 * 60 * 60);

/// More than this isn't cached (it stays in memory while the notebook is open).
const MAX_BYTES: usize = 32 * 1024 * 1024;

/// Whether the saved cells and `incoming` more bytes of them pass `MAX_BYTES`.
fn over_limit(tx: &rusqlite::Transaction, incoming: usize) -> CmdResult<bool> {
    let kept: i64 = tx
        .query_row(
            "SELECT coalesce(sum(octet_length(data)+1),0) FROM cells",
            [],
            |r| r.get(0),
        )
        .map_err(io_error)?;
    Ok(kept as usize + incoming + r#"{"version":1,"cells":[]}"#.len() - 1 > MAX_BYTES)
}

fn too_big() -> CmdError {
    CmdError::Io("they're over 32 MB, so they go when Orchid quits".into())
}

pub struct Outputs {
    dir: PathBuf,
}

#[derive(Deserialize)]
pub struct FormatEdit {
    language: String,
    code: String,
    out: String,
    at: usize,
}

impl Outputs {
    fn reformat(&self, notebook: &Path, changes: Vec<FormatEdit>) -> CmdResult<()> {
        use orchid_run::languages;
        use std::collections::HashMap;
        let canonical =
            |s: &str| languages::canonical(s).unwrap_or_else(|| s.trim().to_lowercase());
        let mut edits = HashMap::new();
        for edit in changes {
            let key = (canonical(&edit.language), edit.code);
            let at = (!edits.contains_key(&key)).then_some(edit.at);
            edits.insert(key, (edit.out, at));
        }
        let db = self.file(notebook);
        if !db.exists() || edits.is_empty() {
            return Ok(());
        }
        let mut conn = open_rw(&db).map_err(io_error)?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(io_error)?;
        if revision(&tx).map_err(io_error)?.is_none() {
            return Ok(());
        }
        let mut to_update: Vec<(i64, String, Option<i64>)> = Vec::new();
        {
            let mut scan = tx
                .prepare("SELECT id, json_extract(data,'$.language'), json_extract(data,'$.code') FROM cells")
                .map_err(io_error)?;
            let mut rows = scan.query([]).map_err(io_error)?;
            while let Some(row) = rows.next().map_err(io_error)? {
                let lang: Option<String> = row.get(1).map_err(io_error)?;
                let code: Option<String> = row.get(2).map_err(io_error)?;
                let (Some(lang), Some(code)) = (lang, code) else {
                    continue;
                };
                if let Some((out, at)) = edits.get(&(canonical(&lang), code)) {
                    let id: i64 = row.get(0).map_err(io_error)?;
                    let at = at.and_then(|n| i64::try_from(n).ok());
                    to_update.push((id, out.clone(), at));
                }
            }
        }
        let mut oversized = false;
        if !to_update.is_empty() {
            {
                let mut patch = tx
                    .prepare("UPDATE cells SET data = json_set(data,'$.code',?2,'$.at',coalesce(?3,json_extract(data,'$.at'))) WHERE id=?1")
                    .map_err(io_error)?;
                for (id, code, at) in to_update {
                    patch.execute(params![id, code, at]).map_err(io_error)?;
                }
            }
            oversized = over_limit(&tx, 0)?;
            if oversized {
                tx.execute("DELETE FROM cells", []).map_err(io_error)?;
            }
            tx.execute("DELETE FROM state", []).map_err(io_error)?;
            tx.execute("INSERT INTO state VALUES (hex(randomblob(16)))", [])
                .map_err(io_error)?;
        }
        tx.commit().map_err(io_error)?;
        if oversized {
            return Err(too_big());
        }
        Ok(())
    }

    /// Under `cache`, without spawning background pruning immediately.
    pub fn new(cache: &Path) -> Outputs {
        Outputs {
            dir: cache.join("outputs"),
        }
    }

    /// Drop cached outputs older than `KEPT_FOR`.
    pub fn prune_stale(&self) {
        orchid_api::fs::prune_older_than(&self.dir, SystemTime::now(), KEPT_FOR);
    }

    fn file(&self, notebook: &Path) -> PathBuf {
        let key = orchid_api::hash::fnv1a_64_hex(notebook.to_string_lossy().as_bytes());
        self.dir.join(format!("{key}.sqlite"))
    }

    pub fn load(&self, notebook: &Path) -> Option<String> {
        let db = self.file(notebook);
        // An interrupted first transaction can leave a database without tables.
        let stored =
            Connection::open_with_flags(&db, OpenFlags::SQLITE_OPEN_READ_ONLY).and_then(|conn| {
                let revision = revision(&conn)?;
                let total_bytes: i64 = conn
                    .query_row(
                        "SELECT coalesce(sum(octet_length(data) + 1), 0) FROM cells",
                        [],
                        |r| r.get(0),
                    )
                    .unwrap_or(0);
                let mut stmt = conn.prepare("SELECT id, data FROM cells ORDER BY id")?;
                let mut rows = stmt.query([])?;
                let mut out = if total_bytes > 0 {
                    String::with_capacity((total_bytes as usize).saturating_add(32))
                } else {
                    String::new()
                };
                let mut count = 0usize;
                let mut updates: Vec<(i64, String)> = Vec::new();
                while let Some(row) = rows.next()? {
                    let id: i64 = row.get(0)?;
                    let cell = row.get_ref(1)?.as_str()?;
                    if count == 0 {
                        out.push_str(r#"{"version":1,"cells":["#);
                    } else {
                        out.push(',');
                    }
                    let filled = orchid_run::notebook::output::backfill_cell_json(cell);
                    if let std::borrow::Cow::Owned(owned) = filled {
                        out.push_str(&owned);
                        if revision.is_some() {
                            updates.push((id, owned));
                        }
                    } else {
                        out.push_str(&filled);
                    }
                    count += 1;
                }
                if count == 0 {
                    Ok((None, None, Vec::new()))
                } else {
                    out.push_str("]}");
                    Ok((Some(out), revision, updates))
                }
            });
        match stored {
            Ok((Some(out), Some(revision), updates)) => {
                if !updates.is_empty() {
                    let db_path = db;
                    std::thread::spawn(move || {
                        let _ = Self::persist_backfill(&db_path, &revision, updates);
                    });
                }
                Some(out)
            }
            Ok((Some(out), None, _)) => Some(out),
            Ok((None, _, _)) | Err(_) => None,
        }
    }

    /// Persist backfilled ANSI `lines`/`tail`/`parts` in the background only if
    /// the DB revision still matches, so subsequent launches skip re-parsing.
    fn persist_backfill(
        db: &Path,
        expected_revision: &str,
        updates: Vec<(i64, String)>,
    ) -> rusqlite::Result<()> {
        let mut conn = open_rw(db)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if revision(&tx)?.as_deref() != Some(expected_revision) {
            return Ok(());
        }
        let mut stmt = tx.prepare("UPDATE cells SET data = ?2 WHERE id = ?1")?;
        for (id, data) in updates {
            stmt.execute(params![id, data])?;
        }
        drop(stmt);
        tx.commit()
    }

    /// Read row ids and the revision together so a background format can
    /// update only matching outputs, without replacing another window's runs.
    fn snapshot(&self, notebook: &Path) -> Option<String> {
        let db = self.file(notebook);
        let conn = Connection::open_with_flags(db, OpenFlags::SQLITE_OPEN_READ_ONLY).ok()?;
        conn.query_row(
            "SELECT revision, (SELECT group_concat('[' || id || ',' || data || ']', ',') FROM cells) FROM state",
            [],
            |row| {
                let revision: String = row.get(0)?;
                let cells: Option<String> = row.get(1)?;
                Ok(cells.map(|cells| format!(r#"{{"revision":"{revision}","cells":[{cells}]}}"#)))
            },
        )
        .ok()
        .flatten()
    }

    /// An import replaces all cells, including any left at a reused path.
    pub fn save(&self, notebook: &Path, json: &str) -> CmdResult<()> {
        #[derive(Deserialize)]
        struct Snapshot<'a> {
            #[serde(borrow)]
            cells: Vec<&'a RawValue>,
        }
        let cells = if json.is_empty() {
            vec![]
        } else {
            serde_json::from_str::<Snapshot>(json)
                .map_err(io_error)?
                .cells
        };
        self.apply(
            notebook,
            Patch {
                base: None,
                remove: vec![],
                cells: cells
                    .into_iter()
                    .enumerate()
                    .map(|(i, cell)| (i as i64, cell))
                    .collect(),
            },
        )
        .map(|_| ())
    }

    fn update(&self, notebook: &Path, json: &str) -> CmdResult<Option<String>> {
        self.apply(notebook, serde_json::from_str(json).map_err(io_error)?)
    }

    fn apply(&self, notebook: &Path, patch: Patch<'_>) -> CmdResult<Option<String>> {
        let db = self.file(notebook);
        std::fs::create_dir_all(&self.dir).map_err(io_error)?;
        let fresh = !db.exists();
        let mut conn = open_rw(&db).map_err(io_error)?;
        if fresh {
            conn.pragma_update(None, "auto_vacuum", "INCREMENTAL")
                .map_err(io_error)?;
        }
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(io_error)?;
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS cells(id INTEGER PRIMARY KEY, data TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS state(revision TEXT NOT NULL);",
        )
        .map_err(io_error)?;
        if let Some(base) = patch.base {
            let current = revision(&tx).map_err(io_error)?;
            if current.as_deref() != Some(base) {
                return Ok(None);
            }
            let mut delete = tx
                .prepare("DELETE FROM cells WHERE id=?")
                .map_err(io_error)?;
            for id in patch
                .remove
                .into_iter()
                .chain(patch.cells.iter().map(|(id, _)| *id))
            {
                delete.execute([id]).map_err(io_error)?;
            }
        } else {
            tx.execute("DELETE FROM cells", []).map_err(io_error)?;
        }
        // SQLite can read octet_length from the record header without fetching
        // large plots. Check the limit before writing any incoming cell.
        let incoming: usize = patch
            .cells
            .iter()
            .map(|(_, cell)| cell.get().len() + 1)
            .sum();
        let oversized = over_limit(&tx, incoming)?;
        if oversized {
            tx.execute("DELETE FROM cells", []).map_err(io_error)?;
        } else {
            let mut put = tx
                .prepare("INSERT INTO cells VALUES (?,?)")
                .map_err(io_error)?;
            for (id, cell) in patch.cells {
                put.execute(params![id, cell.get()]).map_err(io_error)?;
            }
        }
        tx.execute("DELETE FROM state", []).map_err(io_error)?;
        let revision = tx
            .query_row(
                "INSERT INTO state VALUES (hex(randomblob(16))) RETURNING revision",
                [],
                |r| r.get(0),
            )
            .map_err(io_error)?;
        tx.commit().map_err(io_error)?;
        if oversized {
            return Err(too_big());
        }
        Ok(Some(revision))
    }
}

/// A notebook's cell outputs from its last session, as the UI saved them.
#[tauri::command]
pub async fn load_outputs<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    note: String,
    snapshot: Option<bool>,
) -> CmdResult<tauri::ipc::Response> {
    use tauri::Manager as _;
    crate::commands::blocking(move || {
        let file = app.state::<crate::shell::Shell>().file_early(&note)?;
        let outputs = app.state::<Outputs>();
        let data = if snapshot.unwrap_or(false) {
            outputs.snapshot(&file)
        } else {
            outputs.load(&file)
        };
        Ok(tauri::ipc::Response::new(
            data.unwrap_or_default().into_bytes(),
        ))
    })
    .await
}

#[tauri::command]
pub async fn reformat_outputs<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    note: String,
    changes: Vec<FormatEdit>,
) -> CmdResult<()> {
    use tauri::Manager as _;
    crate::commands::blocking(move || {
        let file = app.state::<crate::shell::Shell>().file(&note)?;
        app.state::<Outputs>().reformat(&file, changes)
    })
    .await
}

/// Return a new revision, or null if the caller must resend a complete snapshot.
#[tauri::command]
pub async fn save_outputs<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    request: tauri::ipc::Request<'_>,
) -> CmdResult<Option<String>> {
    use tauri::Manager as _;
    let (note, json) = crate::commands::raw_text(&request, "note")?;
    crate::commands::blocking(move || {
        let file = app.state::<crate::shell::Shell>().file(&note)?;
        app.state::<Outputs>().update(&file, &json)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reformat_closed_cache() {
        let cache = tempfile::tempdir().unwrap();
        let store = Outputs::new(cache.path());
        let path = Path::new("test.notebook");
        store.save(path,r#"{"cells":[{"language":"Py","code":"a","at":17,"outputs":[1]},{"language":"r","code":"a","at":12},{"language":"jl","code":"b","at":4}]}"#).unwrap();
        let edit = |lang: &str, code: &str| FormatEdit {
            language: lang.into(),
            code: code.into(),
            out: format!("{code} = 1"),
            at: 9,
        };
        store
            .reformat(
                path,
                vec![
                    edit("python", "a"),
                    edit("python3", "a"),
                    edit("julia", "b"),
                ],
            )
            .unwrap();
        let data: serde_json::Value = serde_json::from_str(&store.load(path).unwrap()).unwrap();
        let cells = &data["cells"];
        assert_eq!(cells[0]["at"], 17);
        assert_eq!(cells[0]["code"], "a = 1");
        assert_eq!(cells[0]["outputs"][0], 1);
        assert_eq!(cells[1]["code"], "a");
        assert_eq!(cells[2]["at"], 9);
    }

    #[test]
    fn saves_and_loads_by_notebook() {
        let cache = tempfile::tempdir().unwrap();
        let outputs = Outputs::new(cache.path());
        let (a, b) = (Path::new("/v/a.notebook"), Path::new("/v/b.notebook"));
        assert_eq!(outputs.load(a), None);
        outputs.save(a, "{\"version\":1,\"cells\":[{}]}").unwrap();
        assert_eq!(
            outputs.load(a).as_deref(),
            Some("{\"version\":1,\"cells\":[{}]}")
        );
        assert_eq!(outputs.load(b), None);
        outputs.save(a, "").unwrap();
        assert_eq!(outputs.load(a), None);

        // A saved stream without pre-parsed lines/tail gets backfilled on load.
        outputs
            .save(
                a,
                r#"{"cells":[{"outputs":[{"type":"stream","stderr":false,"text":"\u001b[31mhi\u001b[0m\n"}]}]}"#,
            )
            .unwrap();
        let loaded = outputs.load(a).unwrap();
        assert!(loaded.contains("\"lines\""), "{loaded}");
        assert!(loaded.contains("ansi-red"), "{loaded}");
    }

    #[test]
    fn prunes_files_not_saved_for_a_month() {
        let cache = tempfile::tempdir().unwrap();
        let outputs = Outputs::new(cache.path());
        let a = Path::new("/v/a.notebook");
        outputs.save(a, r#"{"cells":[{}]}"#).unwrap();
        let saved = |age: Duration| {
            std::fs::File::options()
                .write(true)
                .open(outputs.file(a))
                .unwrap()
                .set_modified(SystemTime::now() - age)
                .unwrap();
        };
        saved(Duration::from_secs(29 * 24 * 60 * 60));
        outputs.prune_stale();
        assert!(outputs.load(a).is_some());
        saved(KEPT_FOR + Duration::from_secs(60));
        outputs.prune_stale();
        assert!(outputs.load(a).is_none());
    }

    #[test]
    fn commits_only_complete_patches() {
        let cache = tempfile::tempdir().unwrap();
        let store = Outputs::new(cache.path());
        let path = Path::new("/vault/book.notebook");
        let full = r#"{"version":1,"cells":[{"code":"α"},{"code":"b"}]}"#;
        let init = r#"{"base":null,"remove":[],"cells":[[7,{"code":"b"}],[3,{"code":"α"}]]}"#;
        let revision = store.update(path, init).unwrap().unwrap();
        let snapshot: serde_json::Value =
            serde_json::from_str(&store.snapshot(path).unwrap()).unwrap();
        assert_eq!(snapshot["revision"], revision);
        assert_eq!(snapshot["cells"].as_array().unwrap().len(), 2);
        assert_eq!(store.load(path).unwrap(), full);
        let patch =
            |cells: &str| format!(r#"{{"base":"{revision}","remove":[7],"cells":[{cells}]}}"#);
        assert!(store.update(path, &patch("[4,{}],[4,{}]")).is_err());
        assert_eq!(store.load(path).unwrap(), full);
        let change = patch(r#"[5,{"code":"c"}]"#);
        let next = store.update(path, &change).unwrap().unwrap();
        assert_eq!(store.update(path, &change).unwrap(), None);
        assert_eq!(
            Outputs::new(cache.path()).load(path).unwrap(),
            full.replace("\"b\"", "\"c\"")
        );
        let clear = format!(r#"{{"base":"{next}","remove":[3,5],"cells":[]}}"#);
        store.update(path, &clear).unwrap().unwrap();
        assert_eq!(store.load(path), None);
    }

    #[test]
    fn oversized_patch_forgets_cache_and_requires_new_snapshot() {
        let cache = tempfile::tempdir().unwrap();
        let store = Outputs::new(cache.path());
        let path = Path::new("plot.notebook");
        let rev = store
            .update(path, r#"{"base":null,"remove":[],"cells":[[1,{}]]}"#)
            .unwrap()
            .unwrap();
        let patch = format!(
            r#"{{"base":"{rev}","remove":[],"cells":[[2,{{"data":"{}"}}]]}}"#,
            "x".repeat(MAX_BYTES)
        );
        assert!(matches!(store.update(path, &patch), Err(CmdError::Io(_))));
        assert_eq!(store.load(path), None);
        assert_eq!(
            store
                .update(
                    path,
                    &format!(r#"{{"base":"{rev}","remove":[],"cells":[]}}"#)
                )
                .unwrap(),
            None
        );
    }
}
