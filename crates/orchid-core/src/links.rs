//! Link resolution following Obsidian's rules.

use std::collections::HashMap;

use crate::paths;

#[derive(Debug, Default)]
pub struct LinkResolver {
    /// Lowercase path -> actual path.
    by_path: HashMap<String, String>,
    /// `paths::link_key` -> `(actual path, folded stem)` sharing that key.
    by_key: HashMap<String, Vec<(String, String)>>,
    /// Bumped on every mutation so resolutions done in parallel (during a
    /// reconcile's read phase) can be detected as stale if the resolver changed.
    gen_count: usize,
}

impl LinkResolver {
    pub fn new() -> LinkResolver {
        LinkResolver::default()
    }

    pub fn with_capacity(cap: usize) -> LinkResolver {
        LinkResolver {
            by_path: HashMap::with_capacity(cap),
            by_key: HashMap::with_capacity(cap),
            gen_count: 0,
        }
    }

    /// The mutation count, as of a read.
    pub fn gen_count(&self) -> usize {
        self.gen_count
    }

    /// Register a note or attachment (not folders).
    pub fn insert(&mut self, path: &str) {
        self.gen_count = self.gen_count.wrapping_add(1);
        let folded = paths::fold(path);
        if self
            .by_path
            .insert(folded.clone(), path.to_string())
            .is_none()
        {
            let folded_stem = folded.strip_suffix(".md").unwrap_or(&folded).to_string();
            self.by_key
                .entry(paths::link_key(path))
                .or_default()
                .push((path.to_string(), folded_stem));
        }
    }

    pub fn remove(&mut self, path: &str) {
        self.gen_count = self.gen_count.wrapping_add(1);
        if self.by_path.remove(&paths::fold(path)).is_some() {
            let key = paths::link_key(path);
            if let Some(v) = self.by_key.get_mut(&key) {
                v.retain(|(p, _)| p != path);
                if v.is_empty() {
                    self.by_key.remove(&key);
                }
            }
        }
    }

    /// Resolve `target` as written in note `from`; `markdown` for `[text](path)`
    /// and `![](path)` links, as opposed to `[[wikilinks]]`. See [`is_relative`].
    pub fn resolve(&self, from: &str, target: &str, markdown: bool) -> Option<String> {
        self.resolve_ref(from, target, markdown).map(str::to_owned)
    }

    /// Borrowed counterpart of [`Self::resolve`], avoiding a `String` allocation
    /// when the caller only needs the target path for a lookup.
    pub fn resolve_ref<'a>(
        &'a self,
        from: &'a str,
        target: &str,
        markdown: bool,
    ) -> Option<&'a str> {
        if target.is_empty() {
            return Some(from);
        }
        if is_relative(markdown, target)
            && let Some(joined) = join(paths::parent(from), target)
            && let Some(p) = self.exact_ref(&joined)
        {
            return Some(p);
        }
        let t = target.trim_start_matches('/');
        let mut lower = paths::fold(t);
        if let Some(p) = self.exact_folded_ref(&mut lower) {
            return Some(p);
        }
        let stem = lower.strip_suffix(".md").unwrap_or(&lower);
        let key = stem.rsplit('/').next().unwrap_or(stem);
        let candidates = self.by_key.get(key)?;
        let want_suffix = t.contains('/').then_some(stem);
        let from_dir = paths::parent(from);
        candidates
            .iter()
            .filter(|(_, p_stem)| match want_suffix {
                Some(suffix) => {
                    p_stem == suffix
                        || (p_stem.len() > suffix.len()
                            && p_stem.ends_with(suffix)
                            && p_stem.as_bytes()[p_stem.len() - suffix.len() - 1] == b'/')
                }
                None => true,
            })
            .min_by(|(a, _), (b, _)| {
                let a_same = paths::parent(a) == from_dir;
                let b_same = paths::parent(b) == from_dir;
                b_same
                    .cmp(&a_same)
                    .then(a.len().cmp(&b.len()))
                    .then(a.cmp(b))
            })
            .map(|(p, _)| p.as_str())
    }

    fn exact_ref(&self, t: &str) -> Option<&str> {
        let mut lower = paths::fold(t);
        self.exact_folded_ref(&mut lower)
    }

    /// Look up `lower` (already folded), or `{lower}.md` if not found; restores
    /// `lower` to its original contents on miss so callers can reuse it.
    fn exact_folded_ref(&self, lower: &mut String) -> Option<&str> {
        if let Some(p) = self.by_path.get(lower.as_str()) {
            return Some(p.as_str());
        }
        let orig_len = lower.len();
        lower.push_str(".md");
        let found = self.by_path.get(lower.as_str()).map(String::as_str);
        lower.truncate(orig_len);
        found
    }
}

/// Whether a link is looked up beside its note first: a Markdown link always,
/// a wikilink when written as `./x` or `../x` (Obsidian's "relative path" format).
pub fn is_relative(markdown: bool, target: &str) -> bool {
    markdown || target.starts_with("./") || target.starts_with("../")
}

/// Join `dir` and a relative `rel`, resolving `.` and `..`. `None` if it escapes the vault.
pub(crate) fn join(dir: &str, rel: &str) -> Option<String> {
    let mut parts: Vec<&str> = dir.split('/').filter(|s| !s.is_empty()).collect();
    for seg in rel.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            s => parts.push(s),
        }
    }
    Some(parts.join("/"))
}
#[cfg(test)]
mod tests {
    use super::*;

    fn resolver() -> LinkResolver {
        let mut r = LinkResolver::new();
        for p in [
            "Home.md",
            "a/Note.md",
            "b/Note.md",
            "b/deep/Note.md",
            "a/Only A.md",
            "img/pic.png",
            "x/y/Target.md",
            "z/Target.md",
        ] {
            r.insert(p);
        }
        r
    }

    #[test]
    fn resolution_rules() {
        let r = resolver();
        let cases: &[(&str, &str, bool, Option<&str>)] = &[
            // exact path, with or without .md, case-insensitive
            ("Home.md", "a/Note", false, Some("a/Note.md")),
            ("Home.md", "b/deep/Note.md", false, Some("b/deep/Note.md")),
            ("Home.md", "A/NOTE", false, Some("a/Note.md")),
            // name match prefers same folder as source
            ("b/x.md", "Note", false, Some("b/Note.md")),
            ("a/x.md", "note", false, Some("a/Note.md")),
            // otherwise shortest path, then alphabetical
            ("Home.md", "Note", false, Some("a/Note.md")),
            ("Home.md", "Only A", false, Some("a/Only A.md")),
            // partial path matches on suffix
            ("Home.md", "deep/Note", false, Some("b/deep/Note.md")),
            ("Home.md", "y/Target", false, Some("x/y/Target.md")),
            // attachments need their extension
            ("Home.md", "pic.png", false, Some("img/pic.png")),
            ("Home.md", "pic", false, None),
            // markdown links are relative to the source folder first
            ("b/deep/x.md", "../Note.md", true, Some("b/Note.md")),
            ("a/x.md", "Note.md", true, Some("a/Note.md")),
            ("a/x.md", "../../escape.md", true, None),
            // so are wikilinks written as ./ or ../ paths
            ("b/deep/x.md", "../Note", false, Some("b/Note.md")),
            ("img/x.md", "./pic.png", false, Some("img/pic.png")),
            ("a/x.md", "../img/pic.png", false, Some("img/pic.png")),
            ("a/x.md", "../../escape.md", false, None),
            // self link and unresolved
            ("a/Only A.md", "", false, Some("a/Only A.md")),
            ("Home.md", "Missing", false, None),
            ("Home.md", "q/Note", false, None),
        ];
        for (from, target, rel, want) in cases {
            assert_eq!(
                r.resolve(from, target, *rel).as_deref(),
                *want,
                "resolve({from:?}, {target:?}, {rel})"
            );
        }
    }

    #[test]
    fn remove_updates_candidates() {
        let mut r = resolver();
        r.remove("a/Note.md");
        assert_eq!(
            r.resolve("Home.md", "Note", false).as_deref(),
            Some("b/Note.md")
        );
        r.remove("b/Note.md");
        r.remove("b/deep/Note.md");
        assert_eq!(r.resolve("Home.md", "Note", false), None);
        assert_eq!(r.resolve("Home.md", "a/Note.md", false), None);
    }
}
