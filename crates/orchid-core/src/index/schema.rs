use rusqlite::Connection;

use crate::Result;

/// Bump when the schema changes; old indexes are dropped and rebuilt.
pub const SCHEMA_VERSION: i64 = 8;

pub const CREATE_SECONDARY: &str = "
CREATE INDEX IF NOT EXISTS links_src ON links(src_id);
CREATE INDEX IF NOT EXISTS links_target ON links(target_id, src_id, line, col);
CREATE INDEX IF NOT EXISTS links_key ON links(target_key);
CREATE INDEX IF NOT EXISTS files_pdf ON files(path) WHERE kind != 'folder' AND substr(lower(path), -4) = '.pdf';
CREATE INDEX IF NOT EXISTS files_placeholder ON files(path) WHERE mtime_ns = -1 AND kind = 'note';
CREATE INDEX IF NOT EXISTS headings_file ON headings(file_id);
";

/// Dropped for a bulk load into an empty index and built at its end:
/// maintaining them row by row costs far more. `links_src` stays: rows are
/// appended in its order (cheap), and changes made during the load find a
/// note's rows through it.
pub const DROP_SECONDARY: &str = "
DROP INDEX IF EXISTS links_target;
DROP INDEX IF EXISTS links_key;
DROP INDEX IF EXISTS files_pdf;
DROP INDEX IF EXISTS files_placeholder;
DROP INDEX IF EXISTS headings_file;
";

const CREATE: &str = "
CREATE TABLE files (
    id       INTEGER PRIMARY KEY,
    path     TEXT NOT NULL UNIQUE,
    kind     TEXT NOT NULL,
    size     INTEGER NOT NULL,
    mtime_ns INTEGER NOT NULL,
    hash     BLOB,
    dev      INTEGER NOT NULL DEFAULT 0,
    ino      INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE notes (
    file_id     INTEGER PRIMARY KEY REFERENCES files(id) ON DELETE CASCADE,
    aliases     TEXT NOT NULL,
    open_tasks  INTEGER NOT NULL
);
CREATE TABLE links (
    id          INTEGER PRIMARY KEY,
    src_id      INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
    target_text TEXT NOT NULL,
    target_key  TEXT NOT NULL,
    target_id   INTEGER REFERENCES files(id) ON DELETE SET NULL,
    kind        TEXT NOT NULL,
    wiki        INTEGER NOT NULL,
    line        INTEGER NOT NULL,
    col         INTEGER NOT NULL
);
-- A callout's title is a row too, at level 0. `key` is `text` folded.
CREATE TABLE headings (
    file_id     INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
    level       INTEGER NOT NULL,
    text        TEXT NOT NULL,
    key         TEXT NOT NULL,
    line        INTEGER NOT NULL
);
CREATE TABLE meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
";

/// Every table any version created, so a reset also removes the ones this
/// version no longer has (`tags`, dropped in version 2; `properties`, in 6).
const DROP: &str = "
DROP TABLE IF EXISTS meta;
DROP TABLE IF EXISTS tags;
DROP TABLE IF EXISTS properties;
DROP TABLE IF EXISTS headings;
DROP TABLE IF EXISTS links;
DROP TABLE IF EXISTS notes;
DROP TABLE IF EXISTS files;
";

/// Ensure the schema is current. Returns true if tables were (re)created,
/// meaning the index is empty and needs a full reindex.
pub fn migrate(conn: &Connection) -> Result<bool> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if version == SCHEMA_VERSION {
        return Ok(false);
    }
    reset(conn)?;
    Ok(true)
}

/// Drop and recreate every table.
pub fn reset(conn: &Connection) -> Result<()> {
    conn.execute_batch(&format!(
        "BEGIN; {DROP} {CREATE} {CREATE_SECONDARY} PRAGMA user_version = {SCHEMA_VERSION}; COMMIT;"
    ))?;
    Ok(())
}
