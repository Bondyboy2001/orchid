//! Line-based 3-way text merge for automatic conflict resolution when a note
//! changes externally (iCloud, Git, Copilot) on non-overlapping lines.

use std::collections::HashMap;
use std::ops::Range;

use similar::{DiffOp, TextDiff};

/// Outcome of a 3-way merge between `base`, `ours`, and `theirs`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MergeResult {
    /// Non-overlapping (or identical) edits merged cleanly.
    Clean(String),
    /// Both sides modified overlapping lines differently.
    Conflict,
}

#[derive(Debug, Clone)]
struct Edit<'a> {
    base: Range<usize>,
    replacement: Vec<&'a str>,
}

fn edits_from<'a>(base_lines: &[&'a str], side_lines: &[&'a str]) -> Vec<Edit<'a>> {
    let diff = TextDiff::from_slices(base_lines, side_lines);
    let mut out = Vec::new();
    for op in diff.ops() {
        match *op {
            DiffOp::Equal { .. } => {}
            DiffOp::Delete {
                old_index, old_len, ..
            } => out.push(Edit {
                base: old_index..old_index + old_len,
                replacement: Vec::new(),
            }),
            DiffOp::Insert {
                old_index,
                new_index,
                new_len,
            } => out.push(Edit {
                base: old_index..old_index,
                replacement: side_lines[new_index..new_index + new_len].to_vec(),
            }),
            DiffOp::Replace {
                old_index,
                old_len,
                new_index,
                new_len,
            } => out.push(Edit {
                base: old_index..old_index + old_len,
                replacement: side_lines[new_index..new_index + new_len].to_vec(),
            }),
        }
    }
    out
}

fn overlaps(a: &Range<usize>, b: &Range<usize>) -> bool {
    if a.is_empty() && b.is_empty() {
        a.start == b.start
    } else if a.is_empty() {
        a.start > b.start && a.start < b.end || a.start == b.start
    } else if b.is_empty() {
        b.start > a.start && b.start < a.end || b.start == a.start
    } else {
        a.start < b.end && b.start < a.end
    }
}

/// Attempt a clean 3-way merge of `ours` and `theirs` against common ancestor `base`.
pub fn merge_three_way(base: &str, ours: &str, theirs: &str) -> MergeResult {
    if ours == theirs {
        return MergeResult::Clean(ours.to_string());
    }
    if ours == base {
        return MergeResult::Clean(theirs.to_string());
    }
    if theirs == base {
        return MergeResult::Clean(ours.to_string());
    }

    let base_lines: Vec<&str> = base.split_inclusive('\n').collect();
    let our_lines: Vec<&str> = ours.split_inclusive('\n').collect();
    let their_lines: Vec<&str> = theirs.split_inclusive('\n').collect();

    let our_edits = edits_from(&base_lines, &our_lines);
    let their_edits = edits_from(&base_lines, &their_lines);

    let mut out = String::with_capacity(ours.len().max(theirs.len()) + 64);
    let mut cursor = 0usize;
    let (mut i, mut j) = (0usize, 0usize);

    while i < our_edits.len() || j < their_edits.len() {
        match (our_edits.get(i), their_edits.get(j)) {
            (Some(a), Some(b)) => {
                if overlaps(&a.base, &b.base) {
                    if a.base == b.base && a.replacement == b.replacement {
                        for line in &base_lines[cursor..a.base.start] {
                            out.push_str(line);
                        }
                        for line in &a.replacement {
                            out.push_str(line);
                        }
                        cursor = a.base.end;
                        i += 1;
                        j += 1;
                    } else {
                        return MergeResult::Conflict;
                    }
                } else if a.base.start < b.base.start
                    || (a.base.start == b.base.start && a.base.end < b.base.end)
                {
                    for line in &base_lines[cursor..a.base.start] {
                        out.push_str(line);
                    }
                    for line in &a.replacement {
                        out.push_str(line);
                    }
                    cursor = a.base.end;
                    i += 1;
                } else {
                    for line in &base_lines[cursor..b.base.start] {
                        out.push_str(line);
                    }
                    for line in &b.replacement {
                        out.push_str(line);
                    }
                    cursor = b.base.end;
                    j += 1;
                }
            }
            (Some(a), None) => {
                for line in &base_lines[cursor..a.base.start] {
                    out.push_str(line);
                }
                for line in &a.replacement {
                    out.push_str(line);
                }
                cursor = a.base.end;
                i += 1;
            }
            (None, Some(b)) => {
                for line in &base_lines[cursor..b.base.start] {
                    out.push_str(line);
                }
                for line in &b.replacement {
                    out.push_str(line);
                }
                cursor = b.base.end;
                j += 1;
            }
            (None, None) => break,
        }
    }
    for line in &base_lines[cursor..] {
        out.push_str(line);
    }
    MergeResult::Clean(out)
}

/// Lines as `split('\n')` gives them: text added after a last line with no
/// newline is then an insertion, not a change of that line.
fn lines(text: &str) -> Vec<&str> {
    text.split('\n').collect()
}

/// `ours` and `theirs`, two machines' texts, with both their changes to
/// `base`. Where both changed the same lines `ours` wins; what both added at
/// the same place is all kept, ours first.
pub fn merge_keeping_ours(base: &str, ours: &str, theirs: &str) -> String {
    let base = lines(base);
    let (our_lines, their_lines) = (lines(ours), lines(theirs));
    let mut edits: Vec<(Edit<'_>, bool)> = edits_from(&base, &our_lines)
        .into_iter()
        .map(|e| (e, true))
        .chain(
            edits_from(&base, &their_lines)
                .into_iter()
                .map(|e| (e, false)),
        )
        .collect();
    // Stable: ours come first at the same place.
    edits.sort_by_key(|(e, _)| (e.base.start, e.base.end));

    let mut out: Vec<&str> = Vec::with_capacity(our_lines.len().max(their_lines.len()));
    let mut at = 0;
    let mut rest = edits.as_slice();
    while !rest.is_empty() {
        // The edits that overlap one another, directly or through others.
        let mut n = 1;
        let mut end = rest[0].0.base.end;
        while n < rest.len()
            && rest[..n]
                .iter()
                .any(|(e, _)| overlaps(&e.base, &rest[n].0.base))
        {
            end = end.max(rest[n].0.base.end);
            n += 1;
        }
        let (group, after) = rest.split_at(n);
        rest = after;
        let all_added = group.iter().all(|(e, _)| e.base.is_empty());
        let has_ours = group.iter().any(|(_, ours)| *ours);
        let mut last: Option<&Edit<'_>> = None;
        for (edit, ours) in group {
            let same =
                last.is_some_and(|l| l.base == edit.base && l.replacement == edit.replacement);
            if same || (has_ours && !ours && !all_added) {
                continue;
            }
            out.extend_from_slice(&base[at..edit.base.start]);
            out.extend_from_slice(&edit.replacement);
            at = edit.base.end;
            last = Some(edit);
        }
        out.extend_from_slice(&base[at..end]);
        at = end;
    }
    out.extend_from_slice(&base[at..]);
    out.join("\n")
}

/// How many lines one text has that the other lacks, both ways.
fn distance(a: &str, b: &str) -> usize {
    let mut count: HashMap<&str, isize> = HashMap::new();
    for line in a.split('\n') {
        *count.entry(line).or_default() += 1;
    }
    for line in b.split('\n') {
        *count.entry(line).or_default() -= 1;
    }
    count.values().map(|n| n.unsigned_abs()).sum()
}

/// `version` without what it changed since `before` that `other` never had.
/// Taken as what both started from, such a change (made here, not yet sent)
/// would look like one the other machine took back.
fn as_seen_by(before: &str, version: &str, other: &str) -> String {
    let (before, version, other) = (lines(before), lines(version), lines(other));
    let theirs = edits_from(&version, &other);
    let mut out: Vec<&str> = Vec::with_capacity(version.len());
    let mut at = 0;
    // From `version` back to `before`.
    for back in edits_from(&version, &before) {
        let unseen = theirs.iter().any(|e| {
            (e.base == back.base && e.replacement == back.replacement)
                || (back.replacement.is_empty()
                    && e.replacement.is_empty()
                    && e.base.start <= back.base.start
                    && back.base.end <= e.base.end)
        });
        if unseen {
            out.extend_from_slice(&version[at..back.base.start]);
            out.extend_from_slice(&back.replacement);
            at = back.base.end;
        }
    }
    out.extend_from_slice(&version[at..]);
    out.join("\n")
}

/// The note at `current` and the copy a sync set aside, made one. `history`
/// is the note's text over time on this machine, oldest first: what both
/// started from is in it, the version nearest to what the other machine
/// wrote. `None` if it isn't (a note first seen after it was changed on both).
pub fn merge_sync_conflict(history: &[String], current: &str, copy: &str) -> Option<String> {
    if current == copy {
        return Some(current.to_string());
    }
    // Which of the two was written here, and what came before it.
    let (other, until) = match history.iter().rposition(|v| v == copy) {
        Some(at) => (current, at),
        None => (
            copy,
            history
                .iter()
                .rposition(|v| v == current)
                .unwrap_or(history.len()),
        ),
    };
    let (at, base) = history[..until]
        .iter()
        .enumerate()
        .filter(|(_, v)| *v != current && *v != copy)
        .min_by_key(|(_, v)| distance(v, other))?;
    let base = match at.checked_sub(1) {
        Some(before) => as_seen_by(&history[before], base, other),
        None => base.clone(),
    };
    Some(merge_keeping_ours(&base, current, copy))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merges_non_overlapping_edits_cleanly() {
        let base = "line 1\nline 2\nline 3\nline 4\n";
        let ours = "line 1 edited\nline 2\nline 3\nline 4\n";
        let theirs = "line 1\nline 2\nline 3\nline 4 edited\n";
        assert_eq!(
            merge_three_way(base, ours, theirs),
            MergeResult::Clean("line 1 edited\nline 2\nline 3\nline 4 edited\n".into())
        );
    }

    #[test]
    fn detects_overlapping_conflict() {
        let base = "line 1\nline 2\nline 3\n";
        let ours = "line 1\nours\nline 3\n";
        let theirs = "line 1\ntheirs\nline 3\n";
        assert_eq!(merge_three_way(base, ours, theirs), MergeResult::Conflict);
    }

    #[test]
    fn deduplicates_identical_edits() {
        let base = "a\nb\nc\n";
        let both = "a\nB\nc\n";
        assert_eq!(
            merge_three_way(base, both, both),
            MergeResult::Clean(both.into())
        );
    }
}
