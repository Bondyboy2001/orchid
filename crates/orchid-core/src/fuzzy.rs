//! Quick-switcher matching over file names and aliases (nucleo). Each word of
//! the query must appear as typed, letters together ("jellyin" doesn't find
//! "jellyfin"); words may come in any order. A file whose name doesn't match
//! is found by its whole path instead ("admiral notes" finds
//! `Admiral Money/Notes.md`), below every name match. A query with a `/` in
//! it is matched against whole paths only.

use nucleo_matcher::chars::{normalize, to_lower_case};
use nucleo_matcher::pattern::{AtomKind, CaseMatching, Normalization, Pattern};
use nucleo_matcher::{Config, Matcher, Utf32Str, Utf32String};
use rayon::prelude::*;
use serde::Serialize;
use unicode_normalization::UnicodeNormalization;
use unicode_segmentation::UnicodeSegmentation;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct SwitchMatch {
    pub path: String,
    /// Set when the match came from a frontmatter alias.
    pub alias: Option<String>,
    pub score: u32,
    /// Where the query matched, for highlighting: `[from, to)` UTF-16
    /// offsets into `alias` if set, else into `path`.
    pub ranges: Vec<(u32, u32)>,
}

struct Item {
    path: String,
    alias: Option<String>,
    /// See [`haystack`].
    haystack: Utf32String,
    /// The haystack without the file's extension (`Plan` of `Plan.excalidraw`),
    /// matched when the query has no `.`: names show without one. None for a
    /// note (already without `.md`), an alias, or a name with no extension.
    bare: Option<Utf32String>,
    /// Where the file name starts in `haystack` (0 for an alias), found once
    /// rather than on every keystroke.
    name_start: u32,
}

thread_local! {
    /// One matcher per thread, kept from one query to the next (each is
    /// ~130 KB, too big to make per keystroke).
    static MATCHER: std::cell::RefCell<Matcher> =
        std::cell::RefCell::new(Matcher::new(Config::DEFAULT.match_paths()));
}

/// Appended to non-ASCII haystacks. nucleo 0.3's substring search over them
/// never tries the last possible start, so a word ending the name ("sume"
/// in "Résumé") would not match; nothing a query holds matches this.
const END: char = '\0';

/// `text` as matched: NFC (a decomposed `é` from Finder is matched like a
/// typed one), then [`END`] if it is not ASCII.
fn haystack(text: &str) -> Utf32String {
    if text.is_ascii() {
        return text.into();
    }
    let mut s: String = text.nfc().collect();
    s.push(END);
    s.into()
}

impl Item {
    fn new(path: &str, alias: Option<String>, text: &str) -> Item {
        let mut item = Item {
            path: path.to_string(),
            alias,
            haystack: haystack(text),
            bare: None,
            name_start: 0,
        };
        if item.alias.is_none() {
            item.name_start = name_start(item.text());
            let ext = crate::paths::extension(text);
            if !path.ends_with(".md") && !ext.is_empty() {
                item.bare = Some(haystack(&text[..text.len() - ext.len() - 1]));
            }
        }
        item
    }

    /// Where a query is matched, and from where in the haystack: the file name
    /// (from the start for an alias, or a query with a `/`), without its
    /// extension unless the query has a `.`.
    fn searched(&self, by_path: bool, dotted: bool) -> (u32, Utf32Str<'_>) {
        let from = if by_path { 0 } else { self.name_start };
        let haystack = match &self.bare {
            Some(bare) if !dotted => bare,
            _ => &self.haystack,
        };
        (from, haystack.slice(from as usize..))
    }

    /// The haystack without [`END`].
    fn text(&self) -> Utf32Str<'_> {
        without_end(&self.haystack)
    }
}

/// `haystack` without [`END`].
fn without_end(haystack: &Utf32String) -> Utf32Str<'_> {
    match haystack {
        Utf32String::Ascii(_) => haystack.slice(..),
        Utf32String::Unicode(c) => haystack.slice(..c.len() - 1),
    }
}

/// Added to the score of an entry whose name (file name without `.md`, or
/// alias) or whole path is exactly the query, ignoring case and accents, so
/// "plan" puts `Plan.md` above `Orchid Plan.md`.
const EXACT_BONUS: u32 = 1 << 20;

/// Added to the score of a match in the name (or alias), so every one ranks
/// above the files found only by their folders.
const NAME_BONUS: u32 = 1 << 19;

/// Where a path's file name starts in its haystack (after the last `/`).
fn name_start(haystack: Utf32Str<'_>) -> u32 {
    (0..haystack.len())
        .rev()
        .find(|&i| haystack.get(i as u32) == '/')
        .map_or(0, |slash| slash as u32 + 1)
}

/// `indices` (positions in the haystack nucleo built from `text`, sorted)
/// as `[from, to)` UTF-16 offsets into `text`, adjacent ones merged.
fn utf16_ranges(text: &str, indices: &[u32]) -> Vec<(u32, u32)> {
    let mut ranges: Vec<(u32, u32)> = Vec::new();
    let mut push = |from: u32, to: u32| match ranges.last_mut() {
        Some(last) if last.1 == from => last.1 = to,
        _ => ranges.push((from, to)),
    };
    if text.is_ascii() {
        for &i in indices {
            push(i, i + 1);
        }
        return ranges;
    }
    // Non-ASCII haystacks hold one char per grapheme (see `Utf32String`).
    let mut wanted = indices.iter().peekable();
    let mut at = 0u32;
    for (g, grapheme) in text.graphemes(true).enumerate() {
        let len = grapheme.encode_utf16().count() as u32;
        if wanted.next_if(|&&i| i == g as u32).is_some() {
            push(at, at + len);
        }
        at += len;
    }
    ranges
}

/// A character as nucleo compares it: accents dropped, case folded.
fn fold_char(c: char) -> char {
    to_lower_case(normalize(c))
}

/// Whether `item`'s text (or, for a path, its file name) is exactly `want`
/// (already folded). Allocation-free: it runs for every match.
fn is_exact(item: &Item, want: &[char]) -> bool {
    let same = |haystack: Utf32Str<'_>, start: usize| {
        let len = haystack.len();
        len - start == want.len()
            && (start..len)
                .zip(want)
                .all(|(i, &w)| fold_char(haystack.get(i as u32)) == w)
    };
    let name = item.name_start as usize;
    same(item.text(), 0)
        || (item.alias.is_none()
            && (same(item.text(), name)
                || item
                    .bare
                    .as_ref()
                    .is_some_and(|b| same(without_end(b), name))))
}

fn hash_aliases(aliases: &[String]) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    aliases.hash(&mut hasher);
    hasher.finish()
}

/// A file's entries: its path (without `.md`), then each alias.
fn items_for(path: &str, aliases: &[String]) -> impl Iterator<Item = Item> {
    let shown = path.strip_suffix(".md").unwrap_or(path);
    std::iter::once(Item::new(path, None, shown)).chain(
        aliases
            .iter()
            .map(move |a| Item::new(path, Some(a.clone()), a)),
    )
}

#[derive(Default)]
pub struct FuzzyIndex {
    items: Vec<Item>,
    /// Per-path hash of `aliases` currently in `items`, so edits that don't
    /// change aliases skip the O(N) `remove` scan.
    alias_hashes: std::collections::HashMap<String, u64>,
}

impl FuzzyIndex {
    pub fn new() -> FuzzyIndex {
        FuzzyIndex::default()
    }

    pub(crate) fn from_files(
        files: &[crate::index::FileRow],
        aliases: &std::collections::HashMap<String, Vec<String>>,
    ) -> FuzzyIndex {
        let paths: Vec<&str> = files
            .iter()
            .filter(|f| f.kind != crate::paths::FileKind::Folder)
            .map(|f| f.path.as_str())
            .collect();
        Self::from_paths(&paths, aliases)
    }

    pub(crate) fn from_paths(
        paths: &[&str],
        aliases: &std::collections::HashMap<String, Vec<String>>,
    ) -> FuzzyIndex {
        const CHUNK: usize = 2048;
        let build_chunk = |chunk: &[&str]| {
            let mut out = Vec::with_capacity(chunk.len());
            for &path in chunk {
                out.extend(items_for(
                    path,
                    aliases.get(path).map_or(&[], Vec::as_slice),
                ));
            }
            out
        };
        let items = if paths.len() <= CHUNK {
            build_chunk(paths)
        } else {
            paths
                .par_chunks(CHUNK)
                .map(build_chunk)
                .flatten_iter()
                .collect()
        };
        let empty_hash = hash_aliases(&[]);
        let mut alias_hashes = std::collections::HashMap::with_capacity(paths.len());
        for &path in paths {
            let h = aliases
                .get(path)
                .map_or(empty_hash, |list| hash_aliases(list));
            alias_hashes.insert(path.to_string(), h);
        }
        FuzzyIndex {
            items,
            alias_hashes,
        }
    }

    /// Add a file (notes match without `.md`) plus one entry per alias.
    pub fn insert(&mut self, path: &str, aliases: &[String]) {
        self.items.extend(items_for(path, aliases));
        self.alias_hashes
            .insert(path.to_string(), hash_aliases(aliases));
    }

    /// Whether `path` is already indexed with the exact same `aliases`.
    pub fn aliases_match(&self, path: &str, aliases: &[String]) -> bool {
        let h = hash_aliases(aliases);
        self.alias_hashes.get(path) == Some(&h)
    }

    /// Update `path` only if it isn't indexed yet or its aliases changed.
    pub fn sync_file(&mut self, path: &str, aliases: &[String]) {
        let h = hash_aliases(aliases);
        match self.alias_hashes.get(path) {
            Some(&prev) if prev == h => return,
            Some(_) => self.items.retain(|i| i.path != path),
            None => {}
        }
        self.items.extend(items_for(path, aliases));
        self.alias_hashes.insert(path.to_string(), h);
    }

    /// Remove every entry (paths and aliases) for any of `paths`, in one pass.
    pub fn remove_many(&mut self, paths: &[&str]) {
        if paths.is_empty() {
            return;
        }
        let gone: std::collections::HashSet<&str> = paths.iter().copied().collect();
        self.items.retain(|i| !gone.contains(i.path.as_str()));
        for p in paths {
            self.alias_hashes.remove(*p);
        }
    }

    /// Best matches first; ties go to the shorter path. Empty query -> no results.
    pub fn query(&self, query: &str, limit: usize) -> Vec<SwitchMatch> {
        if query.trim().is_empty() {
            return Vec::new();
        }
        let query: String = query.nfc().collect();
        let by_path = query.contains('/');
        let dotted = query.contains('.');
        let pattern = Pattern::new(
            &query,
            CaseMatching::Smart,
            Normalization::Smart,
            AtomKind::Substring,
        );
        let want: Vec<char> = query.trim().chars().map(fold_char).collect();
        // Score everything, but only copy out the paths of the `limit` best.
        const CHUNK: usize = 2048;
        let score_chunk = |c: usize, chunk: &[Item]| {
            MATCHER.with_borrow_mut(|matcher| {
                chunk
                    .iter()
                    .enumerate()
                    .filter_map(|(k, i)| {
                        let score = match pattern.score(i.searched(by_path, dotted).1, matcher) {
                            Some(score) => score + NAME_BONUS,
                            // At the vault's top, the path is the name.
                            None if by_path || i.alias.is_some() || i.name_start == 0 => {
                                return None;
                            }
                            None => pattern.score(i.searched(true, dotted).1, matcher)?,
                        };
                        let exact = is_exact(i, &want);
                        Some((score + if exact { EXACT_BONUS } else { 0 }, c * CHUNK + k))
                    })
                    .collect::<Vec<_>>()
            })
        };
        // One chunk's worth is scored here: a hop to the rayon pool costs more.
        let mut scored: Vec<(u32, usize)> = if self.items.len() <= CHUNK {
            score_chunk(0, &self.items)
        } else {
            self.items
                .par_chunks(CHUNK)
                .enumerate()
                .map(|(c, chunk)| score_chunk(c, chunk))
                .flatten_iter()
                .collect()
        };
        let order = |a: &(u32, usize), b: &(u32, usize)| {
            let (pa, pb) = (&self.items[a.1].path, &self.items[b.1].path);
            b.0.cmp(&a.0)
                .then(pa.len().cmp(&pb.len()))
                .then_with(|| pa.cmp(pb))
        };
        if scored.len() > limit && limit > 0 {
            scored.select_nth_unstable_by(limit - 1, order);
        }
        scored.truncate(limit);
        scored.sort_unstable_by(order);
        MATCHER.with_borrow_mut(|matcher| {
            scored
                .into_iter()
                .map(|(score, i)| {
                    let item = &self.items[i];
                    SwitchMatch {
                        path: item.path.clone(),
                        alias: item.alias.clone(),
                        score,
                        // Under NAME_BONUS: found along its whole path.
                        ranges: ranges(
                            item,
                            &pattern,
                            matcher,
                            by_path || score < NAME_BONUS,
                            dotted,
                        ),
                    }
                })
                .collect()
        })
    }
}

/// Where `pattern` matched `item` (in its name, or along its whole path), as
/// `ranges` reports it.
fn ranges(
    item: &Item,
    pattern: &Pattern,
    matcher: &mut Matcher,
    whole_path: bool,
    dotted: bool,
) -> Vec<(u32, u32)> {
    let (from, searched) = item.searched(whole_path, dotted);
    let mut indices = Vec::new();
    pattern.indices(searched, matcher, &mut indices);
    for i in &mut indices {
        *i += from;
    }
    indices.sort_unstable();
    indices.dedup();
    utf16_ranges(item.alias.as_deref().unwrap_or(&item.path), &indices)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn index() -> FuzzyIndex {
        let mut f = FuzzyIndex::new();
        f.insert("Projects/Orchid Plan.md", &[]);
        f.insert("Daily/2026-10-09.md", &[]);
        f.insert("Areas/Gardening.md", &["Plants".to_string()]);
        f.insert("img/orchid.png", &[]);
        f
    }

    #[test]
    fn matches_paths_without_md_and_ranks() {
        let f = index();
        let hits = f.query("orchid", 10);
        let paths: Vec<_> = hits.iter().map(|h| h.path.as_str()).collect();
        assert_eq!(paths.len(), 2);
        assert!(paths.contains(&"Projects/Orchid Plan.md") && paths.contains(&"img/orchid.png"));
        assert_eq!(f.query("pl or", 10)[0].path, "Projects/Orchid Plan.md");
        assert!(f.query("orpl", 10).is_empty(), "letters must be together");
        assert!(
            f.query(".md", 10).is_empty(),
            ".md is not part of the haystack"
        );
    }

    #[test]
    fn an_exact_name_or_alias_ranks_first() {
        let mut f = FuzzyIndex::new();
        f.insert("Projects/Orchid Plan.md", &[]);
        f.insert("Plans and more.md", &[]);
        f.insert("Archive/2024/plan.md", &[]);
        f.insert("Areas/Gardening.md", &["Planting".to_string()]);
        f.insert(
            "Areas/Roadmap.md",
            &["Plan B".to_string(), "PLAN".to_string()],
        );
        let hits = f.query("plan", 10);
        let top: Vec<_> = hits.iter().take(2).map(|h| h.path.as_str()).collect();
        // Both exact matches (a file name and an alias, any case) come first.
        assert!(top.contains(&"Archive/2024/plan.md"), "{hits:?}");
        assert!(top.contains(&"Areas/Roadmap.md"), "{hits:?}");
        // A whole path typed out counts too.
        assert_eq!(
            f.query("projects/orchid plan", 10)[0].path,
            "Projects/Orchid Plan.md"
        );
        // Café matches cafe exactly (nucleo folds accents).
        let mut g = FuzzyIndex::new();
        g.insert("Notes/Cafe Society.md", &[]);
        g.insert("Café.md", &[]);
        assert_eq!(g.query("cafe", 10)[0].path, "Café.md");
    }

    #[test]
    fn an_extension_matches_only_a_query_with_a_dot() {
        let mut f = FuzzyIndex::new();
        f.insert("Plan.excalidraw", &[]);
        f.insert("Linear algebra.md", &[]);
        f.insert("Lecture 2.pdf", &[]);
        f.insert("Résumé.pdf", &[]);
        // "li" is in "excalidraw", which isn't shown.
        let hits = f.query("li", 10);
        assert_eq!(hits.len(), 1, "{hits:?}");
        assert!(f.query("pdf", 10).is_empty());
        assert_eq!(f.query(".pdf", 10).len(), 2);
        assert_eq!(f.query("plan.ex", 10)[0].path, "Plan.excalidraw");
        // A name typed out is exact without its extension; a word ending a
        // non-ASCII name still matches.
        assert!(f.query("lecture 2", 10)[0].score >= EXACT_BONUS);
        assert_eq!(f.query("sume", 10)[0].path, "Résumé.pdf");
    }

    #[test]
    fn folder_words_match_after_every_name_match() {
        let mut f = FuzzyIndex::new();
        f.insert("job stuff/README.md", &[]);
        f.insert("Notes/Diff tools.md", &[]);
        f.insert("apps/Admiral Money (2026-09-22)/Notes.md", &[]);
        f.insert("apps/Admiral Money (2026-09-22)/Job advert.md", &[]);
        f.insert("apps/bet365 (2026-09-08)/Job advert.md", &[]);
        let paths =
            |q: &str| -> Vec<String> { f.query(q, 10).into_iter().map(|h| h.path).collect() };
        // A file whose name doesn't match is found by its folder, marked there.
        assert_eq!(
            paths("admiral"),
            [
                "apps/Admiral Money (2026-09-22)/Notes.md",
                "apps/Admiral Money (2026-09-22)/Job advert.md"
            ]
        );
        let hits = f.query("admiral notes", 10);
        assert_eq!(hits.len(), 1, "{hits:?}");
        assert_eq!(hits[0].path, "apps/Admiral Money (2026-09-22)/Notes.md");
        assert_eq!(hits[0].ranges, [(5, 12), (32, 37)]);
        // Name matches come first: the Admiral note named Notes, then the
        // note in the Notes folder; "ff" lists Diff tools above job stuff.
        assert_eq!(
            paths("notes"),
            [
                "apps/Admiral Money (2026-09-22)/Notes.md",
                "Notes/Diff tools.md"
            ]
        );
        assert_eq!(paths("ff"), ["Notes/Diff tools.md", "job stuff/README.md"]);
        // A word's letters stay together in a folder too.
        assert!(paths("amrl").is_empty());
        // With a slash the whole path is matched, and marked.
        let hits = f.query("stuff/read", 10);
        assert_eq!(hits[0].path, "job stuff/README.md", "{hits:?}");
        assert_eq!(hits[0].ranges, [(4, 14)]);
    }

    #[test]
    fn ranges_are_utf16_offsets() {
        let mut f = FuzzyIndex::new();
        // "é" decomposed (two chars, one grapheme) and an emoji (two UTF-16 units).
        f.insert("🌿/Cafe\u{301} Plan.md", &[]);
        let hits = f.query("pl", 10);
        let path: Vec<u16> = hits[0].path.encode_utf16().collect();
        let (from, to) = hits[0].ranges[0];
        assert_eq!(
            String::from_utf16(&path[from as usize..to as usize]).unwrap(),
            "Pl"
        );
        let hits = f.query("cafe", 10);
        assert_eq!(hits[0].ranges, [(3, 8)]);
        let aliases = {
            let mut g = FuzzyIndex::new();
            g.insert("A.md", &["Ünder".to_string()]);
            g.query("nde", 10)
        };
        assert_eq!(aliases[0].ranges, [(1, 4)]);
    }

    #[test]
    fn each_word_matches_as_typed() {
        let mut f = FuzzyIndex::new();
        f.insert("vault/jellyfin/jellyfin.csv", &[]);
        f.insert("Notes/jellyin notes.md", &[]);
        let hits = f.query("jellyin", 10);
        assert_eq!(hits.len(), 1, "{hits:?}");
        assert_eq!(hits[0].path, "Notes/jellyin notes.md");
        assert_eq!(hits[0].ranges, [(6, 13)]);
        assert_eq!(f.query("jellyf", 10)[0].ranges, [(15, 21)]);
    }

    #[test]
    fn decomposed_names_match_like_composed_ones() {
        let mut f = FuzzyIndex::new();
        f.insert("a/Re\u{301}sume\u{301}.md", &[]);
        f.insert("b/Résumé.md", &["Cafe\u{301}".to_string()]);
        for q in ["résumé", "re\u{301}sume\u{301}", "resume", "Résumé"] {
            let hits = f.query(q, 10);
            assert_eq!(hits.len(), 2, "{q:?}: {hits:?}");
            // Both are exact name matches.
            assert!(
                hits.iter().all(|h| h.score >= EXACT_BONUS),
                "{q:?}: {hits:?}"
            );
        }
        let hits = f.query("café", 10);
        assert_eq!(hits[0].alias.as_deref(), Some("Cafe\u{301}"));
        assert_eq!(hits[0].ranges, [(0, 5)]);
    }

    #[test]
    fn a_word_ending_a_non_ascii_name_matches() {
        let mut f = FuzzyIndex::new();
        f.insert("Résumé.md", &[]);
        f.insert("Re\u{301}sume\u{301} 2.md", &["Ünder plan".to_string()]);
        for q in ["sume", "sumé", "ésumé", "umé", "é", "sum", "esu"] {
            let hits = f.query(q, 10);
            assert_eq!(hits.len(), 2, "{q:?}: {hits:?}");
        }
        let hits = f.query("sume", 10);
        let r = hits.iter().find(|h| h.path == "Résumé.md").unwrap();
        assert_eq!(r.ranges, [(2, 6)]);
        let hits = f.query("plan", 10);
        assert_eq!(hits[0].ranges, [(6, 10)]);
        // Still letters together.
        assert!(f.query("rsm", 10).is_empty());
    }

    #[test]
    fn aliases_match_and_are_reported() {
        let f = index();
        let hits = f.query("plants", 10);
        assert_eq!(hits[0].path, "Areas/Gardening.md");
        assert_eq!(hits[0].alias.as_deref(), Some("Plants"));
    }

    #[test]
    fn remove_many_drops_all_listed_paths() {
        let mut f = index();
        f.remove_many(&["Areas/Gardening.md", "img/orchid.png"]);
        assert!(f.query("garden", 10).is_empty());
        assert!(f.query("plants", 10).is_empty());
        assert_eq!(f.query("orchid", 10).len(), 1);
    }

    #[test]
    fn limit_applies_and_a_blank_query_finds_nothing() {
        let f = index();
        assert_eq!(f.query("o", 1).len(), 1);
        assert!(f.query("   ", 10).is_empty());
    }
}
