//! Read-only link and heading queries on the index.

use rusqlite::OptionalExtension;
use serde::Serialize;

use super::Index;
use crate::Result;
use crate::parse::{Heading, LinkKind};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutgoingLink {
    /// The file the link resolves to, if any.
    pub target_path: Option<String>,
}

/// A heading, or a callout's title, found by what it says.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct HeadingMatch {
    /// The note it is in.
    pub path: String,
    pub text: String,
    /// 1 to 6; 0 for a callout's title.
    pub level: u8,
    /// 0-based line in the note.
    pub line: u32,
}

/// A link or embed whose target doesn't exist.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct DeadLink {
    /// The note it is written in.
    pub path: String,
    /// 0-based line of the link in that note.
    pub line: u32,
    /// What it points at, as written (without `#subpath`).
    pub target: String,
    pub kind: LinkKind,
    /// Written as `[[x]]` / `![[x]]`, not `[t](x)` / `![](x)`.
    pub wiki: bool,
}

impl Index {
    pub(crate) fn file_id(&self, path: &str) -> Result<Option<i64>> {
        Ok(self
            .reader()
            .prepare_cached("SELECT id FROM files WHERE path = ?1")?
            .query_row([path], |r| r.get(0))
            .optional()?)
    }

    /// Distinct image attachments embedded by a note or by notes in a subtree.
    pub(crate) fn embedded_images_under(&self, path: &str) -> Result<Vec<String>> {
        let conn = self.reader();
        let mut stmt = conn.prepare_cached(&format!(
            "SELECT DISTINCT t.path FROM files f JOIN links l ON f.id = l.src_id
             JOIN files t ON t.id = l.target_id
             WHERE {} AND f.kind = 'note' AND l.kind = 'embed' AND t.kind = 'attachment'",
            super::under("f.path")
        ))?;
        let rows = stmt.query_map([path], |r| r.get::<_, String>(0))?;
        Ok(rows
            .collect::<rusqlite::Result<Vec<_>>>()?
            .into_iter()
            .filter(|p| {
                crate::paths::is_within(p, crate::paths::ATTACHMENTS) && crate::paths::is_image(p)
            })
            .collect())
    }

    /// Distinct attachments owned by a note (or notes in a subtree): every
    /// embedded attachment anywhere in the vault, plus any linked attachment
    /// inside the hidden `.attachments` folder.
    pub(crate) fn referenced_attachments_under(&self, path: &str) -> Result<Vec<String>> {
        let conn = self.reader();
        let mut stmt = conn.prepare_cached(&format!(
            "SELECT DISTINCT t.path, l.kind FROM files f JOIN links l ON f.id = l.src_id
             JOIN files t ON t.id = l.target_id
             WHERE {} AND f.kind = 'note' AND t.kind = 'attachment'",
            super::under("f.path")
        ))?;
        let rows = stmt.query_map([path], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?;
        let mut seen = std::collections::HashSet::new();
        let mut out = Vec::new();
        for row in rows {
            let (target, kind) = row?;
            let keep =
                kind == "embed" || crate::paths::is_within(&target, crate::paths::ATTACHMENTS);
            if keep && seen.insert(target.clone()) {
                out.push(target);
            }
        }
        Ok(out)
    }

    /// The note of each link to `path` (self-links excluded), in path then
    /// line order: a note appears once per link.
    pub fn backlinks(&self, path: &str) -> Result<Vec<String>> {
        let Some(id) = self.file_id(path)? else {
            return Ok(Vec::new());
        };
        self.backlinks_by_id(id)
    }

    pub(crate) fn backlinks_by_id(&self, id: i64) -> Result<Vec<String>> {
        let conn = self.reader();
        let mut stmt = conn.prepare_cached(
            "SELECT f.path FROM links l JOIN files f ON f.id = l.src_id
             WHERE l.target_id = ?1 AND l.src_id != ?1 ORDER BY f.path, l.line, l.col",
        )?;
        let rows = stmt.query_map([id], |r| r.get(0))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    #[cfg(test)]
    pub fn outgoing(&self, path: &str) -> Result<Vec<OutgoingLink>> {
        let Some(id) = self.file_id(path)? else {
            return Ok(Vec::new());
        };
        self.outgoing_by_id(id)
    }

    pub(crate) fn outgoing_by_id(&self, id: i64) -> Result<Vec<OutgoingLink>> {
        let conn = self.reader();
        let mut stmt = conn.prepare_cached(
            "SELECT t.path FROM links l LEFT JOIN files t ON t.id = l.target_id
             WHERE l.src_id = ?1 ORDER BY l.line, l.col",
        )?;
        let rows = stmt.query_map([id], |r| {
            Ok(OutgoingLink {
                target_path: r.get(0)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Every link and embed whose target doesn't exist, in path then line
    /// order. (Web links aren't stored; `[[#heading]]` resolves to its own note.)
    pub fn dead_links(&self) -> Result<Vec<DeadLink>> {
        let conn = self.reader();
        let mut stmt = conn.prepare_cached(
            "SELECT f.path, l.target_text, l.kind, l.wiki, l.line FROM links l JOIN files f ON f.id = l.src_id
             WHERE l.target_id IS NULL ORDER BY f.path, l.line, l.col",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(DeadLink {
                path: r.get(0)?,
                target: r.get(1)?,
                kind: LinkKind::from_db(&r.get::<_, String>(2)?),
                wiki: r.get(3)?,
                line: r.get(4)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Subset of `paths` that have at least one incoming link from another file.
    pub(crate) fn linked_paths(
        &self,
        paths: &[String],
    ) -> Result<std::collections::HashSet<String>> {
        if paths.is_empty() {
            return Ok(std::collections::HashSet::new());
        }
        let conn = self.reader();
        let mut stmt = conn.prepare_cached(
            "SELECT DISTINCT t.path FROM files t
             JOIN links l ON l.target_id = t.id AND l.src_id != t.id
             WHERE t.path IN (SELECT value FROM json_each(?1))",
        )?;
        let json = serde_json::to_string(paths).unwrap_or_else(|_| "[]".into());
        let rows = stmt.query_map([json], |r| r.get::<_, String>(0))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Attachments (every file but notes) that no other file links to or
    /// embeds, in path order.
    pub fn unlinked_attachments(&self) -> Result<Vec<String>> {
        let conn = self.reader();
        let mut stmt = conn.prepare_cached(
            "SELECT f.path FROM files f WHERE f.kind = 'attachment'
             AND NOT EXISTS (SELECT 1 FROM links l WHERE l.target_id = f.id AND l.src_id != f.id)
             ORDER BY f.path",
        )?;
        let rows = stmt.query_map([], |r| r.get(0))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Where each link to `id` is written: its note, line and column (bytes),
    /// in path then line order. Self-links excluded.
    pub(crate) fn link_places(&self, id: i64) -> Result<Vec<(String, u32, u32)>> {
        let conn = self.reader();
        let mut stmt = conn.prepare_cached(
            "SELECT f.path, l.line, l.col FROM links l JOIN files f ON f.id = l.src_id
             WHERE l.target_id = ?1 AND l.src_id != ?1 ORDER BY f.path, l.line, l.col",
        )?;
        let rows = stmt.query_map([id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// The headings and callout titles that have every word of `query`: those
    /// that start with it first, then those whose words start with its words,
    /// the shorter first.
    pub fn headings_matching(&self, query: &str, limit: usize) -> Result<Vec<HeadingMatch>> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let whole = crate::paths::fold(query.trim());
        let words: Vec<&str> = whole.split_whitespace().collect();
        // The longest word leaves the fewest rows to read.
        let Some(longest) = words.iter().max_by_key(|w| w.len()) else {
            return Ok(Vec::new());
        };
        let conn = self.reader();
        let mut stmt = conn
            .prepare_cached("SELECT h.rowid, h.key FROM headings h WHERE instr(h.key, ?1) > 0")?;
        let mut rows = stmt.query([longest])?;
        let mut scored: Vec<(u8, usize, i64)> = Vec::new();
        while let Some(r) = rows.next()? {
            let key = r.get_ref(1)?.as_str().map_err(rusqlite::Error::from)?;
            if words.len() > 1 && !words.iter().all(|w| key.contains(w)) {
                continue;
            }
            let starts = |w: &&str| {
                key.match_indices(*w).any(|(i, _)| {
                    !key[..i]
                        .chars()
                        .next_back()
                        .is_some_and(char::is_alphanumeric)
                })
            };
            let rank = if key.starts_with(whole.as_str()) {
                0u8
            } else if words.iter().all(starts) {
                1u8
            } else {
                2u8
            };
            scored.push((rank, key.len(), r.get(0)?));
        }
        drop(rows);
        drop(stmt);
        if scored.is_empty() {
            return Ok(Vec::new());
        }

        // Keep only rows that can finish in the top `limit` (strictly better
        // than the cutoff, plus any ties at the cutoff so tie-breaking by
        // `(path, line)` stays identical).
        let mut row_rank: std::collections::HashMap<i64, (u8, usize)> =
            std::collections::HashMap::new();
        let mut fetch_ids: Vec<i64> = Vec::new();
        let mut tied_ids: Vec<i64> = Vec::new();
        let mut cutoff = (u8::MAX, usize::MAX);
        if scored.len() > limit {
            scored.select_nth_unstable_by_key(limit - 1, |&(r, l, _)| (r, l));
            cutoff = (scored[limit - 1].0, scored[limit - 1].1);
            for &(r, l, id) in &scored {
                if (r, l) < cutoff {
                    fetch_ids.push(id);
                    row_rank.insert(id, (r, l));
                } else if (r, l) == cutoff {
                    tied_ids.push(id);
                }
            }
            if tied_ids.len() <= 256 {
                for id in tied_ids.drain(..) {
                    fetch_ids.push(id);
                    row_rank.insert(id, cutoff);
                }
            }
        } else {
            fetch_ids.reserve(scored.len());
            for (r, l, id) in scored {
                fetch_ids.push(id);
                row_rank.insert(id, (r, l));
            }
        }

        let mut found: Vec<((u8, usize), HeadingMatch)> = Vec::with_capacity(limit);
        if !fetch_ids.is_empty() {
            let mut fetch_stmt = conn.prepare_cached(
                "SELECT h.rowid, f.path, h.text, h.level, h.line
                 FROM headings h JOIN files f ON f.id = h.file_id
                 WHERE h.rowid IN (SELECT value FROM json_each(?1))",
            )?;
            let json = serde_json::to_string(&fetch_ids).unwrap_or_else(|_| "[]".into());
            let mut rows = fetch_stmt.query([json])?;
            while let Some(r) = rows.next()? {
                let id: i64 = r.get(0)?;
                if let Some(&score) = row_rank.get(&id) {
                    found.push((
                        score,
                        HeadingMatch {
                            path: r.get(1)?,
                            text: r.get(2)?,
                            level: r.get(3)?,
                            line: r.get(4)?,
                        },
                    ));
                }
            }
        }
        if !tied_ids.is_empty() {
            let need = limit.saturating_sub(found.len());
            if need > 0 {
                let mut tie_stmt = conn.prepare_cached(
                    "SELECT f.path, h.text, h.level, h.line
                     FROM headings h JOIN files f ON f.id = h.file_id
                     WHERE h.rowid IN (SELECT value FROM json_each(?1))
                     ORDER BY f.path, h.line LIMIT ?2",
                )?;
                let json = serde_json::to_string(&tied_ids).unwrap_or_else(|_| "[]".into());
                let mut rows = tie_stmt.query(rusqlite::params![json, need as i64])?;
                while let Some(r) = rows.next()? {
                    found.push((
                        cutoff,
                        HeadingMatch {
                            path: r.get(0)?,
                            text: r.get(1)?,
                            level: r.get(2)?,
                            line: r.get(3)?,
                        },
                    ));
                }
            }
        }

        let order = |a: &((u8, usize), HeadingMatch), b: &((u8, usize), HeadingMatch)| {
            (a.0, &a.1.path, a.1.line).cmp(&(b.0, &b.1.path, b.1.line))
        };
        if found.len() > limit {
            found.select_nth_unstable_by(limit, order);
        }
        found.truncate(limit);
        found.sort_unstable_by(order);
        Ok(found.into_iter().map(|(_, m)| m).collect())
    }

    /// How many tasks are still to do in all the notes.
    pub fn open_tasks(&self) -> Result<u32> {
        Ok(self
            .reader()
            .prepare_cached("SELECT coalesce(sum(open_tasks), 0) FROM notes")?
            .query_row([], |r| r.get(0))?)
    }

    /// Indexed headings of the note at `path`, in document order.
    pub(crate) fn headings_at(&self, path: &str) -> Result<Vec<(u32, String)>> {
        let conn = self.reader();
        let mut stmt = conn.prepare_cached(
            "SELECT h.line, h.text FROM files f JOIN headings h ON h.file_id = f.id
             WHERE f.path = ?1 AND h.level > 0 ORDER BY h.line",
        )?;
        let rows = stmt.query_map([path], |r| Ok((r.get(0)?, r.get(1)?)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Indexed headings for every note in `paths`, in document order per note.
    pub(crate) fn headings_for_paths(
        &self,
        paths: &[&str],
    ) -> Result<std::collections::HashMap<String, Vec<(u32, String)>>> {
        let mut out: std::collections::HashMap<String, Vec<(u32, String)>> =
            std::collections::HashMap::new();
        if paths.is_empty() {
            return Ok(out);
        }
        let conn = self.reader();
        let mut stmt = conn.prepare_cached(
            "SELECT f.path, h.line, h.text FROM files f JOIN headings h ON h.file_id = f.id
             WHERE f.path IN (SELECT value FROM json_each(?1)) AND h.level > 0
             ORDER BY f.path, h.line",
        )?;
        let json = serde_json::to_string(paths).unwrap_or_else(|_| "[]".into());
        let mut rows = stmt.query([json])?;
        while let Some(r) = rows.next()? {
            let path: String = r.get(0)?;
            let line: u32 = r.get(1)?;
            let text: String = r.get(2)?;
            out.entry(path).or_default().push((line, text));
        }
        Ok(out)
    }

    /// Indexed headings of `file_id`, in document order.
    pub(crate) fn headings_of_by_id(&self, id: i64) -> Result<Vec<Heading>> {
        let conn = self.reader();
        let mut stmt = conn.prepare_cached(
            "SELECT level, text, line FROM headings WHERE file_id = ?1 AND level > 0 ORDER BY line",
        )?;
        let rows = stmt.query_map([id], |r| {
            Ok(Heading {
                level: r.get::<_, i64>(0)? as u8,
                text: r.get(1)?,
                line: r.get::<_, i64>(2)? as u32,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }
}
