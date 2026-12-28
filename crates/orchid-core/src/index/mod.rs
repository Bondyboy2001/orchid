//! SQLite index: a disposable cache of what is on disk.
//!
//! One write connection and a pool of read connections (WAL mode lets reads run
//! while a write transaction is open). On a schema version mismatch every
//! table is dropped and recreated; the caller then reindexes from disk.
//! Because it is a cache, durability is traded for speed (`synchronous=OFF`):
//! an app crash is safe in WAL mode, and an index damaged by power loss fails
//! to open and is rebuilt.

mod query;
mod schema;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};

use parking_lot::Mutex;
use rusqlite::{Connection, OptionalExtension, params};

pub use query::{DeadLink, HeadingMatch, OutgoingLink};

use crate::Result;
use crate::error::io_err;
use crate::links::LinkResolver;
use crate::parse::ParsedNote;
use crate::paths::{self, FileKind, TreeEntry};

/// Key in the index `meta` table: "1" while SQLite has changes the search
/// index has not committed yet. Found set on open -> both are rebuilt.
pub const SEARCH_DIRTY: &str = "search_dirty";

pub type Hash = [u8; 32];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Stamp {
    pub kind: FileKind,
    pub size: u64,
    pub mtime_ns: i64,
    pub hash: Option<Hash>,
    pub dev: u64,
    pub ino: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileRow {
    pub path: String,
    pub kind: FileKind,
    pub size: u64,
    pub mtime_ns: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LinkRow {
    pub id: i64,
    pub src_path: String,
    pub target_text: String,
    /// Written `[[x]]` / `![[x]]`: never relative to the source note.
    pub wiki: bool,
    pub target_id: Option<i64>,
}

/// A `Stamp` from the `kind, size, mtime_ns, hash, dev, ino` columns starting at column `at`.
fn stamp_at(r: &rusqlite::Row<'_>, at: usize) -> rusqlite::Result<Stamp> {
    let hash = r
        .get_ref(at + 3)?
        .as_bytes_or_null()?
        .and_then(|h| h.try_into().ok());
    Ok(Stamp {
        kind: FileKind::from_db(r.get_ref(at)?.as_str()?),
        size: r.get::<_, i64>(at + 1)? as u64,
        mtime_ns: r.get(at + 2)?,
        hash,
        dev: r.get::<_, i64>(at + 4)? as u64,
        ino: r.get::<_, i64>(at + 5)? as u64,
    })
}

/// Number of read-only SQLite connections in the WAL reader pool.
const READER_POOL_SIZE: usize = 4;

pub struct Index {
    db_path: PathBuf,
    write: Mutex<Connection>,
    /// Slot 0 is opened eagerly in `Index::open`; slots 1..READER_POOL_SIZE are
    /// opened lazily on first read contention so launch avoids opening 3 extra
    /// SQLite connections and running their PRAGMAs upfront.
    readers: Vec<OnceLock<Mutex<Connection>>>,
    next_reader: AtomicUsize,
    /// While non-zero, `set_search_dirty(false)` is ignored (see `pin_search_dirty`).
    dirty_pins: AtomicUsize,
    /// In-flight SQLite+search dirty updates (see `dirty_guard`).
    dirty_active: AtomicUsize,
    /// Monotonic counter bumped whenever a search-dirty update starts or ends.
    dirty_gen: AtomicU64,
}

/// Keeps the `search_dirty` flag set while alive (see `Index::pin_search_dirty`).
pub struct DirtyPin<'a>(&'a Index);

impl Drop for DirtyPin<'_> {
    fn drop(&mut self) {
        self.0.dirty_gen.fetch_add(1, Ordering::SeqCst);
        self.0.dirty_pins.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Marks a SQLite+search update as in-flight so deferred commits never clear
/// `search_dirty` out from under a concurrent save or reconcile.
pub struct DirtyGuard<'a>(&'a Index);

impl Drop for DirtyGuard<'_> {
    fn drop(&mut self) {
        self.0.dirty_gen.fetch_add(1, Ordering::SeqCst);
        self.0.dirty_active.fetch_sub(1, Ordering::SeqCst);
    }
}

impl Index {
    /// Open (or create) the index at `db_path`. Returns the index and whether
    /// it was (re)created empty, which means a full reindex is needed.
    pub fn open(db_path: &Path) -> Result<(Index, bool)> {
        if let Some(dir) = db_path.parent() {
            std::fs::create_dir_all(dir).map_err(io_err(dir))?;
        }
        let write = Connection::open(db_path)?;
        configure(&write)?;
        let fresh = schema::migrate(&write)?;
        // A bulk load drops these until it ends; if it was cancelled and
        // something cleared `search_dirty` meanwhile, this open is warm and
        // nothing else would bring them back. (A no-op when they exist.)
        // While `search_dirty` is set the caller resets the index (which
        // creates them) instead, so building them now would be wasted.
        let dirty: Option<String> = write
            .query_row(
                "SELECT value FROM meta WHERE key = ?1",
                [SEARCH_DIRTY],
                |r| r.get(0),
            )
            .optional()?;
        if dirty.as_deref() != Some("1") {
            write.execute_batch(schema::CREATE_SECONDARY)?;
        }
        let mut readers = Vec::with_capacity(READER_POOL_SIZE);
        let first = open_reader(db_path)?;
        let slot0 = OnceLock::new();
        let _ = slot0.set(Mutex::new(first));
        readers.push(slot0);
        for _ in 1..READER_POOL_SIZE {
            readers.push(OnceLock::new());
        }
        Ok((
            Index {
                db_path: db_path.to_path_buf(),
                write: Mutex::new(write),
                readers,
                next_reader: AtomicUsize::new(0),
                dirty_pins: AtomicUsize::new(0),
                dirty_active: AtomicUsize::new(0),
                dirty_gen: AtomicU64::new(0),
            },
            fresh,
        ))
    }

    pub fn stamps(&self) -> Result<HashMap<String, Stamp>> {
        let conn = self.reader();
        let mut stmt =
            conn.prepare_cached("SELECT path, kind, size, mtime_ns, hash, dev, ino FROM files")?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, stamp_at(r, 1)?)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn tree(&self) -> Result<Vec<TreeEntry>> {
        let conn = self.reader();
        // Scan in rowid order, then sort paths as in `files`.
        let mut stmt = conn.prepare_cached("SELECT path, kind FROM files")?;
        let rows = stmt.query_map([], |r| {
            Ok(TreeEntry {
                path: r.get(0)?,
                kind: FileKind::from_db(r.get_ref(1)?.as_str()?),
            })
        })?;
        let mut entries = rows.collect::<rusqlite::Result<Vec<_>>>()?;
        entries.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(entries)
    }

    /// Stamps for a batch of paths in a single query.
    pub fn stamps_for_paths(&self, paths: &[String]) -> Result<HashMap<String, Stamp>> {
        if paths.is_empty() {
            return Ok(HashMap::new());
        }
        let conn = self.reader();
        let mut stmt = conn.prepare_cached(
            "SELECT path, kind, size, mtime_ns, hash, dev, ino FROM files
             WHERE path IN (SELECT value FROM json_each(?1))",
        )?;
        let json = serde_json::to_string(paths).unwrap_or_else(|_| "[]".into());
        let rows = stmt.query_map([json], |r| Ok((r.get::<_, String>(0)?, stamp_at(r, 1)?)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// `(path, size, mtime_ns)` for every PDF file in the vault, served from
    /// the partial `files_pdf` index instead of scanning all vault rows.
    pub fn pdf_files(&self) -> Result<Vec<(String, u64, i64)>> {
        let conn = self.reader();
        let mut stmt = conn.prepare_cached(
            "SELECT path, size, mtime_ns FROM files
             WHERE kind != 'folder' AND substr(lower(path), -4) = '.pdf'",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)? as u64,
                r.get::<_, i64>(2)?,
            ))
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn has_file(&self, path: &str) -> Result<bool> {
        let conn = self.reader();
        let mut stmt = conn.prepare_cached("SELECT 1 FROM files WHERE path = ?1")?;
        Ok(stmt.exists([path])?)
    }

    pub fn files(&self) -> Result<Vec<FileRow>> {
        let conn = self.reader();
        // No ORDER BY: a rowid-order scan reads each page once; ordering
        // 20k paths through the UNIQUE index costs a btree descent per row.
        let mut stmt = conn.prepare_cached("SELECT path, kind, size, mtime_ns FROM files")?;
        let rows = stmt.query_map([], |r| {
            Ok(FileRow {
                path: r.get(0)?,
                kind: FileKind::from_db(r.get_ref(1)?.as_str()?),
                size: r.get::<_, i64>(2)? as u64,
                mtime_ns: r.get(3)?,
            })
        })?;
        let mut files = rows.collect::<rusqlite::Result<Vec<_>>>()?;
        files.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(files)
    }

    /// Stamps for `path` and, if it is a folder, everything under it; `""`
    /// is the vault root.
    pub fn stamps_under(&self, path: &str) -> Result<HashMap<String, Stamp>> {
        if path.is_empty() {
            return self.stamps();
        }
        let conn = self.reader();
        let mut stmt = conn.prepare_cached(&format!(
            "SELECT path, kind, size, mtime_ns, hash, dev, ino FROM files
             WHERE {}",
            under("path")
        ))?;
        let rows = stmt.query_map([path], |r| Ok((r.get::<_, String>(0)?, stamp_at(r, 1)?)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// The notes at or under `path`.
    pub fn notes_under(&self, path: &str) -> Result<Vec<String>> {
        let conn = self.reader();
        if path.is_empty() {
            let mut stmt = conn.prepare_cached("SELECT path FROM files WHERE kind = 'note'")?;
            let rows = stmt.query_map([], |r| r.get(0))?;
            return Ok(rows.collect::<rusqlite::Result<_>>()?);
        }
        let mut stmt = conn.prepare_cached(&format!(
            "SELECT path FROM files WHERE kind = 'note' AND {}",
            under("path")
        ))?;
        let rows = stmt.query_map([path], |r| r.get(0))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn aliases_of(&self, path: &str) -> Result<Vec<String>> {
        let conn = self.reader();
        let json: Option<String> = conn
            .prepare_cached(
                "SELECT n.aliases FROM notes n JOIN files f ON f.id = n.file_id WHERE f.path = ?1",
            )?
            .query_row([path], |r| r.get(0))
            .optional()?;
        Ok(json
            .and_then(|j| serde_json::from_str(&j).ok())
            .unwrap_or_default())
    }

    /// Fetch aliases for many paths in a single SQLite query, preserving order.
    pub fn aliases_of_many(&self, paths: &[String]) -> Result<Vec<Vec<String>>> {
        if paths.is_empty() {
            return Ok(Vec::new());
        }
        if paths.len() == 1 {
            return Ok(vec![self.aliases_of(&paths[0])?]);
        }
        let conn = self.reader();
        let json_paths = serde_json::to_string(paths).expect("strings serialize to JSON");
        let mut stmt = conn.prepare_cached(
            "SELECT f.path, n.aliases FROM notes n JOIN files f ON f.id = n.file_id WHERE f.path IN (SELECT value FROM json_each(?1))",
        )?;
        let mut by_path: HashMap<String, Vec<String>> = HashMap::with_capacity(paths.len());
        let rows = stmt.query_map([&json_paths], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?;
        for row in rows {
            let (p, json) = row?;
            if let Ok(a) = serde_json::from_str::<Vec<String>>(&json) {
                by_path.insert(p, a);
            }
        }
        Ok(paths
            .iter()
            .map(|p| by_path.remove(p).unwrap_or_default())
            .collect())
    }

    /// Distinct notes with a resolved link to `path` or anything under it.
    pub fn linking_sources(&self, path: &str) -> Result<Vec<String>> {
        let conn = self.reader();
        let mut stmt = conn.prepare_cached(&format!(
            "SELECT DISTINCT s.path FROM links l
             JOIN files s ON s.id = l.src_id JOIN files t ON t.id = l.target_id
             WHERE {}
             ORDER BY s.path",
            under("t.path")
        ))?;
        let rows = stmt.query_map([path], |r| r.get(0))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Distinct notes with a link whose target key (`paths::link_key`) is
    /// one of `keys`, resolved or not.
    pub fn sources_linking_keys(&self, keys: &[String]) -> Result<Vec<String>> {
        if keys.is_empty() {
            return Ok(Vec::new());
        }
        let conn = self.reader();
        let mut stmt = conn.prepare_cached(
            "SELECT DISTINCT f.path FROM links l JOIN files f ON f.id = l.src_id
             WHERE l.target_key IN (SELECT value FROM json_each(?1))
             ORDER BY f.path",
        )?;
        // (A list of strings always serializes.)
        let json = serde_json::to_string(keys).unwrap_or_else(|_| "[]".into());
        let rows = stmt.query_map([json], |r| r.get(0))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Notes with a placeholder row: listed, but not indexed yet.
    /// Uses literals matching `files_placeholder` so SQLite's planner hits the
    /// partial covering index instead of scanning every row in `files`.
    pub fn unindexed_notes(&self) -> Result<Vec<String>> {
        const _: () = assert!(crate::sync::PLACEHOLDER == -1);
        debug_assert_eq!(FileKind::Note.as_str(), "note");
        let conn = self.reader();
        let mut stmt =
            conn.prepare_cached("SELECT path FROM files WHERE mtime_ns = -1 AND kind = 'note'")?;
        let rows = stmt.query_map([], |r| r.get(0))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn stamp(&self, path: &str) -> Result<Option<Stamp>> {
        let conn = self.reader();
        Ok(conn
            .prepare_cached(
                "SELECT kind, size, mtime_ns, hash, dev, ino FROM files WHERE path = ?1",
            )?
            .query_row([path], |r| stamp_at(r, 0))
            .optional()?)
    }

    /// `(note path, aliases)` for every note that has aliases.
    pub fn aliases(&self) -> Result<Vec<(String, Vec<String>)>> {
        let conn = self.reader();
        let mut stmt = conn.prepare_cached(
            "SELECT f.path, n.aliases FROM notes n JOIN files f ON f.id = n.file_id
             WHERE n.aliases != '[]'",
        )?;
        let rows = stmt.query_map([], |r| {
            let json: String = r.get(1)?;
            Ok((
                r.get::<_, String>(0)?,
                serde_json::from_str(&json).unwrap_or_default(),
            ))
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Free SQLite's page cache. A bulk index fills it (up to 64 MB per
    /// connection); without this the app keeps that memory until relaunch.
    pub fn shrink_memory(&self) -> Result<()> {
        self.write.lock().execute_batch("PRAGMA shrink_memory")?;
        for slot in &self.readers {
            if let Some(r) = slot.get() {
                r.lock().execute_batch("PRAGMA shrink_memory")?;
            }
        }
        Ok(())
    }

    /// Drop all data (used when the search index and this index disagree).
    pub fn reset(&self) -> Result<()> {
        schema::reset(&self.write.lock())
    }

    pub fn meta(&self, key: &str) -> Result<Option<String>> {
        Ok(self
            .reader()
            .prepare_cached("SELECT value FROM meta WHERE key = ?1")?
            .query_row([key], |r| r.get(0))
            .optional()?)
    }

    pub fn set_meta(&self, key: &str, value: &str) -> Result<()> {
        self.write
            .lock()
            .execute("INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?2", [key, value])?;
        Ok(())
    }

    /// Record whether SQLite has changes the search index has not committed
    /// (`SEARCH_DIRTY`). Clearing is skipped while the flag is pinned.
    pub fn set_search_dirty(&self, dirty: bool) -> Result<()> {
        if !dirty && self.dirty_pins.load(Ordering::SeqCst) > 0 {
            return Ok(());
        }
        self.set_meta(SEARCH_DIRTY, if dirty { "1" } else { "0" })
    }

    /// Whether a `pin_search_dirty` pin is alive.
    pub fn search_dirty_pinned(&self) -> bool {
        self.dirty_pins.load(Ordering::SeqCst) > 0
    }

    /// Set the `search_dirty` flag and keep it set until the pin is dropped,
    /// even if other changes finish (and would clear it) meanwhile. A full
    /// reconcile that lets other changes interleave holds one.
    pub fn pin_search_dirty(&self) -> Result<DirtyPin<'_>> {
        self.dirty_pins.fetch_add(1, Ordering::SeqCst);
        self.dirty_gen.fetch_add(1, Ordering::SeqCst);
        let pin = DirtyPin(self);
        self.set_search_dirty(true)?;
        Ok(pin)
    }

    /// Track an in-flight SQLite+search update across `search_dirty` changes.
    pub fn dirty_guard(&self) -> DirtyGuard<'_> {
        self.dirty_active.fetch_add(1, Ordering::SeqCst);
        self.dirty_gen.fetch_add(1, Ordering::SeqCst);
        DirtyGuard(self)
    }

    /// Current generation if no pin or SQLite+search update is active.
    pub fn dirty_generation(&self) -> Option<u64> {
        if self.dirty_pins.load(Ordering::SeqCst) > 0
            || self.dirty_active.load(Ordering::SeqCst) > 0
        {
            return None;
        }
        Some(self.dirty_gen.load(Ordering::SeqCst))
    }

    /// Clear `search_dirty` atomically inside a SQLite write lock only if no
    /// new update started since `epoch` and nothing remains pending in search.
    pub fn clear_search_dirty_if_gen(
        &self,
        epoch: u64,
        has_pending: impl FnOnce() -> bool,
    ) -> Result<()> {
        self.write(|tx| {
            if self.dirty_pins.load(Ordering::SeqCst) == 0
                && self.dirty_active.load(Ordering::SeqCst) == 0
                && self.dirty_gen.load(Ordering::SeqCst) == epoch
                && !has_pending()
            {
                tx.set_meta(SEARCH_DIRTY, "0")?;
            }
            Ok(())
        })
    }

    /// Run `f` inside one write transaction.
    pub fn write<T>(&self, f: impl FnOnce(&Tx) -> Result<T>) -> Result<T> {
        let mut conn = self.write.lock();
        let tx = conn.transaction()?;
        let out = f(&Tx(&tx))?;
        tx.commit()?;
        Ok(out)
    }

    /// Re-resolve links in `scope` against `resolver`; only changed targets are
    /// written. Returns how many links changed.
    pub fn resolve_links(&self, resolver: &LinkResolver, scope: &LinkScope) -> Result<usize> {
        self.write(|tx| {
            // Look up only the ids of targets that resolve (a handful, usually);
            // loading every file id would scan the whole table on each call.
            let mut ids: HashMap<String, Option<i64>> = HashMap::new();
            let mut changed = 0;
            for row in tx.link_rows(scope)? {
                let target = match resolver.resolve(&row.src_path, &row.target_text, !row.wiki) {
                    Some(p) => match ids.get(&p) {
                        Some(id) => *id,
                        None => {
                            let id = tx.file_id(&p)?;
                            ids.insert(p, id);
                            id
                        }
                    },
                    None => None,
                };
                if target != row.target_id {
                    tx.set_link_target(row.id, target)?;
                    changed += 1;
                }
            }
            Ok(changed)
        })
    }

    fn reader(&self) -> parking_lot::MutexGuard<'_, Connection> {
        let len = self.readers.len();
        let start = self.next_reader.fetch_add(1, Ordering::Relaxed) % len;
        let mut uninit: Option<usize> = None;
        for offset in 0..len {
            let idx = (start + offset) % len;
            match self.readers[idx].get() {
                Some(m) => {
                    if let Some(g) = m.try_lock() {
                        return g;
                    }
                }
                None if uninit.is_none() => uninit = Some(idx),
                None => {}
            }
        }
        if let Some(idx) = uninit
            && let Ok(conn) = open_reader(&self.db_path)
        {
            let m = self.readers[idx].get_or_init(|| Mutex::new(conn));
            return m.lock();
        }
        self.readers[0]
            .get()
            .expect("slot 0 reader is always initialized")
            .lock()
    }
}

fn open_reader(db_path: &Path) -> Result<Connection> {
    let r = Connection::open_with_flags(
        db_path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    configure_reader(&r)?;
    Ok(r)
}

#[cfg(test)]
const LINK_ROWS: &str = "SELECT l.id, f.path, l.target_text, l.wiki, l.target_id
    FROM links l JOIN files f ON f.id = l.src_id";
/// Links from the notes in JSON array `?1`.
const LINKS_FROM: &str = "SELECT l.id, f.path, l.target_text, l.wiki, l.target_id
    FROM links l JOIN files f ON f.id = l.src_id
    WHERE f.path IN (SELECT value FROM json_each(?1))";
/// Links whose target key is in JSON array `?1`.
const LINKS_TO_KEYS: &str = "SELECT l.id, f.path, l.target_text, l.wiki, l.target_id
    FROM links l JOIN files f ON f.id = l.src_id
    WHERE l.target_key IN (SELECT value FROM json_each(?1))";

/// SQL condition "`col` is `?1` or anything under it". Under `p` is the
/// range `[p + "/", p + "0")` (`'0'` follows `'/'`), which SQLite answers from
/// the `path` index instead of scanning the table.
fn under(col: &str) -> String {
    format!("({col} = ?1 OR ({col} >= ?1 || '/' AND {col} < ?1 || '0'))")
}

/// `journal_size_limit`: after a checkpoint the WAL shrinks back to 1 MB
/// instead of keeping the size a bulk index grew it to.
fn configure(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA journal_size_limit = 1048576;
         PRAGMA synchronous = OFF;
         PRAGMA cache_size = -16384;
         PRAGMA mmap_size = 67108864;
         PRAGMA temp_store = MEMORY;
         PRAGMA foreign_keys = ON;
         PRAGMA busy_timeout = 5000;",
    )?;
    Ok(())
}

fn configure_reader(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "PRAGMA query_only = ON;
         PRAGMA cache_size = -8192;
         PRAGMA mmap_size = 67108864;
         PRAGMA temp_store = MEMORY;
         PRAGMA busy_timeout = 5000;",
    )?;
    Ok(())
}

/// Write operations, only available inside `Index::write`.
pub struct Tx<'a>(&'a rusqlite::Transaction<'a>);

impl Tx<'_> {
    pub fn set_meta(&self, key: &str, value: &str) -> Result<()> {
        self.0
            .prepare_cached("INSERT OR REPLACE INTO meta (key, value) VALUES (?1, ?2)")?
            .execute([key, value])?;
        Ok(())
    }
    #[cfg(test)]
    pub fn upsert_file(
        &self,
        path: &str,
        kind: FileKind,
        size: u64,
        mtime_ns: i64,
        hash: Option<&Hash>,
    ) -> Result<i64> {
        self.upsert_file_inode(path, kind, size, mtime_ns, hash, 0, 0)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn upsert_file_inode(
        &self,
        path: &str,
        kind: FileKind,
        size: u64,
        mtime_ns: i64,
        hash: Option<&Hash>,
        dev: u64,
        ino: u64,
    ) -> Result<i64> {
        let mut stmt = self.0.prepare_cached(
            "INSERT INTO files (path, kind, size, mtime_ns, hash, dev, ino)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(path) DO UPDATE SET
                 kind = ?2, size = ?3, mtime_ns = ?4, hash = ?5, dev = ?6, ino = ?7
             RETURNING id",
        )?;
        let hash = hash.map(|h| h.as_slice());
        Ok(stmt.query_row(
            params![
                path,
                kind.as_str(),
                size as i64,
                mtime_ns,
                hash,
                dev as i64,
                ino as i64
            ],
            |r| r.get(0),
        )?)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn update_file_inode_by_id(
        &self,
        id: i64,
        kind: FileKind,
        size: u64,
        mtime_ns: i64,
        hash: Option<&Hash>,
        dev: u64,
        ino: u64,
    ) -> Result<()> {
        let mut stmt = self.0.prepare_cached(
            "UPDATE files SET kind = ?2, size = ?3, mtime_ns = ?4, hash = ?5, dev = ?6, ino = ?7
             WHERE id = ?1",
        )?;
        let hash = hash.map(|h| h.as_slice());
        stmt.execute(params![
            id,
            kind.as_str(),
            size as i64,
            mtime_ns,
            hash,
            dev as i64,
            ino as i64
        ])?;
        Ok(())
    }

    /// Replace everything derived from a note's content. `targets[i]` is the
    /// resolved file id for `parsed.links[i]`. `is_new` skips clearing rows
    /// that cannot exist yet.
    pub fn set_note(
        &self,
        file_id: i64,
        path: &str,
        parsed: &ParsedNote,
        targets: &[Option<i64>],
        is_new: bool,
    ) -> Result<()> {
        if !is_new {
            self.clear_note(file_id)?;
        }
        if !parsed.aliases.is_empty() || parsed.open_tasks > 0 {
            let aliases = serde_json::to_string(&parsed.aliases).unwrap_or_else(|_| "[]".into());
            self.0
                .prepare_cached(
                    "INSERT INTO notes (file_id, aliases, open_tasks) VALUES (?1, ?2, ?3)",
                )?
                .execute(params![file_id, aliases, parsed.open_tasks])?;
        }
        let mut link = self.0.prepare_cached(
            "INSERT INTO links (src_id, target_text, target_key, target_id, kind, wiki, line, col)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        )?;
        for (l, target) in parsed.links.iter().zip(targets) {
            let key = if l.target.is_empty() {
                paths::link_key(path)
            } else {
                paths::link_key(&l.target)
            };
            link.execute(params![
                file_id,
                l.target,
                key,
                target,
                l.kind.as_str(),
                l.is_wiki_syntax,
                l.line,
                l.col
            ])?;
        }
        if !parsed.headings.is_empty() || !parsed.callouts.is_empty() {
            let mut heading = self.0.prepare_cached(
                "INSERT INTO headings (file_id, level, text, key, line) VALUES (?1, ?2, ?3, ?4, ?5)",
            )?;
            for h in &parsed.headings {
                heading.execute(params![
                    file_id,
                    h.level,
                    h.text,
                    paths::fold(&h.text),
                    h.line
                ])?;
            }
            for c in &parsed.callouts {
                heading.execute(params![file_id, 0, c.title, paths::fold(&c.title), c.line])?;
            }
        }
        Ok(())
    }

    /// Remove derived note data (used when a note's content changes or it
    /// stops being a readable note).
    pub fn clear_note(&self, file_id: i64) -> Result<()> {
        for sql in [
            "DELETE FROM notes WHERE file_id = ?1",
            "DELETE FROM links WHERE src_id = ?1",
            "DELETE FROM headings WHERE file_id = ?1",
        ] {
            self.0.prepare_cached(sql)?.execute([file_id])?;
        }
        Ok(())
    }

    /// Remove a file, or a folder and everything under it. Returns removed paths.
    pub fn remove(&self, path: &str) -> Result<Vec<String>> {
        let mut stmt = self.0.prepare_cached(&format!(
            "DELETE FROM files WHERE {} RETURNING path",
            under("path")
        ))?;
        let rows: Vec<String> = stmt
            .query_map([path], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        Ok(rows)
    }

    /// Remove the row of `path` alone (not what is under it, if a folder).
    pub fn remove_one(&self, path: &str) -> Result<()> {
        self.0
            .prepare_cached("DELETE FROM files WHERE path = ?1")?
            .execute([path])?;
        Ok(())
    }

    /// Rename a file, or a folder and everything under it. Row ids are kept,
    /// so resolved links keep pointing at the renamed file.
    pub fn rename(&self, from: &str, to: &str) -> Result<()> {
        self.0
            .prepare_cached(&format!(
                "UPDATE files SET path = ?2 || substr(path, length(?1) + 1)
                 WHERE {}",
                under("path")
            ))?
            .execute(params![from, to])?;
        Ok(())
    }

    pub fn file_id(&self, path: &str) -> Result<Option<i64>> {
        Ok(self
            .0
            .prepare_cached("SELECT id FROM files WHERE path = ?1")?
            .query_row([path], |r| r.get(0))
            .optional()?)
    }

    /// Drop most secondary indexes before a bulk load into an empty index
    /// (see `schema::DROP_SECONDARY`); building them once afterwards is much
    /// faster than maintaining them.
    pub fn drop_secondary_indexes(&self) -> Result<()> {
        self.0.execute_batch(schema::DROP_SECONDARY)?;
        Ok(())
    }

    /// Create the `n`th secondary index if missing. False if there is none.
    pub fn create_secondary_index(&self, n: usize) -> Result<bool> {
        let mut statements = schema::CREATE_SECONDARY.lines().filter(|l| !l.is_empty());
        match statements.nth(n) {
            Some(sql) => {
                self.0.execute_batch(sql)?;
                Ok(true)
            }
            None => Ok(false),
        }
    }

    pub fn file_ids(&self) -> Result<HashMap<String, i64>> {
        let mut stmt = self.0.prepare_cached("SELECT path, id FROM files")?;
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Links to (re)resolve: all of them, or those from `srcs` plus those whose
    /// target key is in `keys`.
    pub fn link_rows(&self, scope: &LinkScope) -> Result<Vec<LinkRow>> {
        let map = |r: &rusqlite::Row| {
            Ok(LinkRow {
                id: r.get(0)?,
                src_path: r.get(1)?,
                target_text: r.get(2)?,
                wiki: r.get(3)?,
                target_id: r.get(4)?,
            })
        };
        match scope {
            #[cfg(test)]
            LinkScope::All => {
                let mut stmt = self.0.prepare(LINK_ROWS)?;
                Ok(stmt.query_map([], map)?.collect::<rusqlite::Result<_>>()?)
            }
            LinkScope::Targeted { srcs, keys } => {
                // One query per list, not per entry: while a bulk load has
                // dropped `links_key`, each lookup by key reads every link.
                let mut out = Vec::new();
                for (sql, list) in [(LINKS_FROM, srcs), (LINKS_TO_KEYS, keys)] {
                    if list.is_empty() {
                        continue;
                    }
                    // (A list of strings always serializes.)
                    let json = serde_json::to_string(list).unwrap_or_else(|_| "[]".into());
                    let mut stmt = self.0.prepare_cached(sql)?;
                    out.extend(
                        stmt.query_map([json], map)?
                            .collect::<rusqlite::Result<Vec<_>>>()?,
                    );
                }
                out.sort_by_key(|r| r.id);
                out.dedup_by_key(|r| r.id);
                Ok(out)
            }
        }
    }

    pub fn set_link_target(&self, link_id: i64, target_id: Option<i64>) -> Result<()> {
        self.0
            .prepare_cached("UPDATE links SET target_id = ?2 WHERE id = ?1")?
            .execute(params![link_id, target_id])?;
        Ok(())
    }
}

#[derive(Debug, Clone)]
pub enum LinkScope {
    /// Every link (tests compare it with the targeted queries).
    #[cfg(test)]
    All,
    Targeted {
        srcs: Vec<String>,
        keys: Vec<String>,
    },
}

#[cfg(test)]
mod tests;
