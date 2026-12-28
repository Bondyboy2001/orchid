//! Link text rewriting used when a file is renamed or moved.

use std::ops::Range;

use percent_encoding::{AsciiSet, CONTROLS, utf8_percent_encode};

use crate::links::LinkResolver;
use crate::paths::{self, FileKind};

/// Characters that must be escaped in a Markdown link destination.
const MD_DEST: &AsciiSet = &CONTROLS
    .add(b' ')
    .add(b'(')
    .add(b')')
    .add(b'#')
    .add(b'%')
    .add(b'<')
    .add(b'>');

/// Target text for a `[[wikilink]]` / `![[embed]]` to `new_path` written in
/// `src_path`: the bare name when that resolves unambiguously, otherwise the
/// full vault path (notes drop `.md`).
pub fn wiki_target(new_path: &str, src_path: &str, resolver: &LinkResolver) -> String {
    let short = without_md(paths::file_name(new_path));
    if resolver.resolve(src_path, short, false).as_deref() == Some(new_path) {
        short.to_string()
    } else {
        without_md(new_path).to_string()
    }
}

/// A note's path or name as a wikilink writes it, without `.md`; a note named
/// like `a.md.md` keeps it, as `[[a.md]]` would mean `a.md`.
fn without_md(path: &str) -> &str {
    // A notebook keeps its extension: `[[Stats.notebook]]`.
    if !paths::extension(path).eq_ignore_ascii_case("md") {
        return path;
    }
    let stem = &path[..path.len() - ".md".len()];
    if paths::kind_of_file(stem) == FileKind::Note {
        path
    } else {
        stem
    }
}

/// Target for a Markdown link: `new_path` relative to `src_path`'s folder, percent-encoded.
pub fn markdown_target(new_path: &str, src_path: &str) -> String {
    let from: Vec<&str> = paths::parent(src_path)
        .split('/')
        .filter(|s| !s.is_empty())
        .collect();
    let to: Vec<&str> = new_path.split('/').collect();
    let common = from.iter().zip(&to).take_while(|(a, b)| a == b).count();
    let mut parts: Vec<String> = vec!["..".to_string(); from.len() - common];
    parts.extend(
        to[common..]
            .iter()
            .map(|s| utf8_percent_encode(s, MD_DEST).to_string()),
    );
    parts.join("/")
}

/// Apply non-overlapping `(byte range, replacement)` edits.
pub fn apply(text: &str, mut edits: Vec<(Range<usize>, String)>) -> String {
    if edits.is_empty() {
        return text.to_string();
    }
    edits.sort_by_key(|(r, _)| r.start);
    let mut delta: isize = 0;
    for (r, s) in &edits {
        delta += s.len() as isize - (r.end - r.start) as isize;
    }
    let cap = (text.len() as isize + delta).max(0) as usize;
    let mut out = String::with_capacity(cap);
    let mut cursor = 0;
    for (r, s) in edits {
        debug_assert!(
            r.start >= cursor && r.end <= text.len(),
            "overlapping or out-of-bounds edit: {r:?} after {cursor}"
        );
        out.push_str(&text[cursor..r.start]);
        out.push_str(&s);
        cursor = r.end;
    }
    out.push_str(&text[cursor..]);
    out
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wiki_target_prefers_short_names() {
        let mut r = LinkResolver::new();
        r.insert("new/Unique.md");
        r.insert("a/Dup.md");
        r.insert("b/Dup.md");
        r.insert("img/p.png");
        assert_eq!(wiki_target("new/Unique.md", "x.md", &r), "Unique");
        assert_eq!(wiki_target("b/Dup.md", "x.md", &r), "b/Dup");
        assert_eq!(wiki_target("a/Dup.md", "x.md", &r), "Dup");
        assert_eq!(wiki_target("img/p.png", "x.md", &r), "p.png");
    }

    #[test]
    fn wiki_target_drops_md_in_any_case() {
        let mut r = LinkResolver::new();
        for p in ["a/Dup.md", "b/Dup.MD"] {
            r.insert(p);
        }
        assert_eq!(wiki_target("b/Dup.MD", "x.md", &r), "b/Dup");
    }

    #[test]
    fn wiki_target_keeps_md_of_a_md_md_note() {
        let mut r = LinkResolver::new();
        for p in ["y/a.md", "y/a.md.md", "z/b.md.md"] {
            r.insert(p);
        }
        // `[[a.md]]` / `[[y/a.md]]` would mean y/a.md
        assert_eq!(wiki_target("y/a.md.md", "x.md", &r), "a.md.md");
        assert_eq!(wiki_target("z/b.md.md", "x.md", &r), "b.md.md");
        r.insert("w/a.md.md");
        assert_eq!(wiki_target("y/a.md.md", "x.md", &r), "y/a.md.md");
    }

    #[test]
    fn markdown_target_is_relative_and_encoded() {
        assert_eq!(
            markdown_target("a/b/My Note.md", "a/src.md"),
            "b/My%20Note.md"
        );
        assert_eq!(markdown_target("x/y.md", "a/b/src.md"), "../../x/y.md");
        assert_eq!(markdown_target("top.md", "src.md"), "top.md");
        assert_eq!(markdown_target("a/(1).md", "a/s.md"), "%281%29.md");
    }

    #[test]
    fn apply_edits_in_any_order() {
        let t = "[[A]] and [[B]]";
        let out = apply(t, vec![(2..3, "Alpha".into()), (12..13, "Beta".into())]);
        assert_eq!(out, "[[Alpha]] and [[Beta]]");
    }
}
