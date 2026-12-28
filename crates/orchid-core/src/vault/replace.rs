//! Replacing what an exact search finds, across the vault's notes.

use std::fs;

use rayon::prelude::*;
use regex::{Captures, Regex};
use serde::Serialize;

use super::ops::atomic_write;
use super::{Vault, hex};
use crate::Result;
use crate::events::Origin;
use crate::exact::{ExactSearch, MatchCount, matcher, prefilter_literals};
use crate::paths;
use crate::sync::{self, Scope};

/// A note whose text a replace changed. Writing `before` back over the text
/// that has `hash` undoes it (`Vault::write`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct Replaced {
    pub path: String,
    /// How many matches were replaced.
    pub count: u32,
    pub before: String,
    pub hash: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct ReplaceReport {
    pub changed: Vec<Replaced>,
    /// Notes with matches that were left as they were: in the cloud, or
    /// they couldn't be read or written.
    pub skipped: Vec<String>,
}

/// `text` with every match of `re` replaced, and how many there were. In a
/// regex `with` can use its groups (`$1`, `${name}`). Empty matches are left,
/// as a search leaves them.
fn replaced(re: &Regex, text: &str, with: &str, regex: bool) -> (String, u32) {
    let mut count = 0;
    let out = re.replace_all(text, |c: &Captures| {
        if c[0].is_empty() {
            return String::new();
        }
        count += 1;
        if !regex {
            return with.to_string();
        }
        let mut out = String::new();
        c.expand(with, &mut out);
        out
    });
    (out.into_owned(), count)
}

impl Vault {
    fn matches(&self, query: &str, opts: ExactSearch) -> Result<(Regex, Vec<(String, usize)>)> {
        let re = matcher(query, opts)?;
        if query.is_empty() {
            return Ok((re, Vec::new()));
        }
        let prefilter = prefilter_literals(query, opts);
        let groups = prefilter.as_ref().map(|p| p.groups.as_slice());
        let found = self.inner.search.count_exact(groups, opts, &re)?;
        Ok((re, found))
    }

    /// How many matches `search_exact` would find, and in how many notes,
    /// those in `skip` aside.
    pub fn count_matches(
        &self,
        query: &str,
        opts: ExactSearch,
        skip: &[String],
    ) -> Result<MatchCount> {
        let (_, mut found) = self.matches(query, opts)?;
        found.retain(|(p, _)| !skip.contains(p));
        Ok(MatchCount {
            notes: found.len() as u32,
            matches: found.iter().map(|f| f.1 as u32).sum(),
        })
    }

    /// Replace every match in the notes, or in the note `only`, but never in
    /// those in `skip`. The matches are found again in each note's text on
    /// disk, which is what is changed.
    pub fn replace_matches(
        &self,
        query: &str,
        opts: ExactSearch,
        with: &str,
        only: Option<&str>,
        skip: &[String],
    ) -> Result<ReplaceReport> {
        let inner = &self.inner;
        let _g = inner.lock_mutate();
        let (re, mut found) = self.matches(query, opts)?;
        found.retain(|(p, _)| {
            !skip.contains(p) && only.is_none_or(|o| paths::fold(o) == paths::fold(p))
        });
        // Each write waits on its own barrier: in parallel, as a rename's are.
        let outcomes: Vec<std::result::Result<Option<Replaced>, String>> = found
            .into_par_iter()
            .map(|(path, _)| {
                let abs = inner.root.join(&path);
                if sync::stat(&inner.root, &path).is_none_or(|e| e.mtime_ns == sync::DATALESS) {
                    return Err(path);
                }
                let Ok(before) = fs::read_to_string(&abs) else {
                    return Err(path);
                };
                let (text, count) = replaced(&re, &before, with, opts.regex);
                if text == before {
                    return Ok(None);
                }
                if atomic_write(&abs, text.as_bytes()).is_err() {
                    return Err(path);
                }
                inner.note_before(&path, before.as_bytes());
                Ok(Some(Replaced {
                    hash: hex(text.as_bytes()),
                    path,
                    count,
                    before,
                }))
            })
            .collect();
        let mut report = ReplaceReport::default();
        for outcome in outcomes {
            match outcome {
                Ok(Some(r)) => report.changed.push(r),
                Ok(None) => {}
                Err(path) => report.skipped.push(path),
            }
        }
        let changed: Vec<String> = report.changed.iter().map(|r| r.path.clone()).collect();
        if !changed.is_empty() {
            inner.sync(Scope::Paths(&changed), Origin::Local)?;
        }
        Ok(report)
    }
}
