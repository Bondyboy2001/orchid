//! Web math extraction (MathJax v2/v3/v4, KaTeX, MathML, Pandoc/Quarto,
//! MkDocs Arithmatex) for `paste`.

use crate::dom::Doc;
use crate::md::collapse_ws;

pub(crate) struct Formula {
    pub(crate) tex: String,
    pub(crate) display: bool,
}

// ---------------------------------------------------------------------------
// DOM predicates
// ---------------------------------------------------------------------------

fn classes(doc: &Doc, id: usize) -> impl Iterator<Item = &str> {
    doc.attr(id, "class")
        .into_iter()
        .flat_map(str::split_ascii_whitespace)
}

/// Whether `id` is a MathJax v2 `<script type="math/tex...">` source node.
pub(crate) fn is_math_tex_script(doc: &Doc, id: usize) -> bool {
    doc.tag_lower(id) == Some("script") && doc.attr(id, "type").is_some_and(is_math_tex_mime)
}

fn is_math_tex_mime(ty: &str) -> bool {
    let b = ty.trim().as_bytes();
    b.len() >= 8
        && b[..8].eq_ignore_ascii_case(b"math/tex")
        && matches!(b.get(8), None | Some(b';' | b' ' | b'\t'))
}

/// Whether `id` is rendered MathJax v2 chrome or duplicate assistive MathML
/// that should be dropped so the extracted TeX isn't duplicated.
pub(crate) fn is_mathjax_v2_chrome(doc: &Doc, id: usize) -> bool {
    let Some(tag) = doc.tag_lower(id) else {
        return false;
    };
    if tag == "mjx-assistive-mml" || doc.has_class(id, "MJX_Assistive_MathML") {
        return true;
    }
    if tag == "mjx-container" || doc.has_attr(id, "data-orchid-tex") {
        return false;
    }
    let is_v2_class = classes(doc, id).any(|cls| {
        matches!(
            cls,
            "MathJax"
                | "MathJax_CHTML"
                | "MathJax_SVG"
                | "MathJax_Display"
                | "MathJax_SVG_Display"
                | "MathJax_CHTML_Display"
                | "MathJax_Preview"
                | "MathJax_Error"
        )
    });
    if !is_v2_class {
        return false;
    }
    doc.nodes[id].parent.is_some_and(|parent| {
        doc.nodes[parent]
            .children
            .iter()
            .any(|&sib| is_math_tex_script(doc, sib))
    })
}

// ---------------------------------------------------------------------------
// DOM formula extraction
// ---------------------------------------------------------------------------

#[derive(Default)]
struct MathClasses {
    mathml_wrapper: bool,
    math: bool,
    inline: bool,
    display: bool,
    arithmatex: bool,
}

fn classify_math_node(doc: &Doc, id: usize) -> MathClasses {
    let mut flags = MathClasses::default();
    for cls in classes(doc, id) {
        match cls {
            "katex" | "katex-display" | "mwe-math-element" => flags.mathml_wrapper = true,
            "math" => flags.math = true,
            "inline" => flags.inline = true,
            "display" => flags.display = true,
            "arithmatex" => flags.arithmatex = true,
            _ => {}
        }
    }
    flags
}

/// Extract a TeX formula from a DOM node if it represents a math element.
pub(crate) fn extract_math(doc: &Doc, id: usize) -> Option<Formula> {
    let tag = doc.tag_lower(id)?;

    if let Some(formula) = extract_live_mathjax(doc, id) {
        return Some(formula);
    }
    if tag == "script" {
        return extract_mathjax_v2_script(doc, id);
    }

    let flags = classify_math_node(doc, id);
    if matches!(tag, "math" | "mjx-container") || flags.mathml_wrapper {
        return extract_mathml_or_katex(doc, id, tag);
    }
    if (flags.math && (flags.inline || flags.display)) || flags.arithmatex {
        return extract_pandoc_or_arithmatex(doc, id, tag, &flags);
    }
    None
}

fn extract_live_mathjax(doc: &Doc, id: usize) -> Option<Formula> {
    let raw_tex = doc.attr(id, "data-orchid-tex")?;
    let display =
        doc.attr(id, "data-orchid-display") == Some("1") || doc.attr(id, "display") == Some("true");
    make_formula(raw_tex, display)
}

fn extract_mathjax_v2_script(doc: &Doc, id: usize) -> Option<Formula> {
    let ty = doc.attr(id, "type")?;
    if !is_math_tex_mime(ty) {
        return None;
    }
    let display = contains_ascii_ci(ty, "mode=display");
    make_formula(&doc.text_content(id), display)
}

fn extract_mathml_or_katex(doc: &Doc, id: usize, tag: &str) -> Option<Formula> {
    let math = if tag == "math" {
        id
    } else {
        doc.find_first(id, |d, n| d.tag_lower(n) == Some("math"))?
    };
    let raw_tex = doc
        .find_first(math, |d, n| {
            d.tag_lower(n) == Some("annotation")
                && d.attr(n, "encoding").is_some_and(is_tex_encoding)
        })
        .map(|n| doc.text_content(n))
        .or_else(|| doc.attr(math, "alttext").map(str::to_owned))?;
    let display = doc.has_ancestor_or_self_class(id, "katex-display")
        || doc.attr(id, "display") == Some("true")
        || doc.attr(math, "display") == Some("block");
    make_formula(&raw_tex, display)
}

fn extract_pandoc_or_arithmatex(
    doc: &Doc,
    id: usize,
    tag: &str,
    flags: &MathClasses,
) -> Option<Formula> {
    let has_rendered_child = doc
        .find_first(id, |d, n| {
            matches!(d.tag_lower(n), Some("mjx-container" | "math"))
                || d.has_attr(n, "data-orchid-tex")
                || d.has_class(n, "katex")
                || is_math_tex_script(d, n)
        })
        .is_some();
    if has_rendered_child {
        return None;
    }
    let raw = doc.text_content(id);
    let (stripped, delim_display) = strip_outer_tex_delimiters(raw.trim());
    let display = flags.display || delim_display.unwrap_or(tag == "div" && flags.arithmatex);
    make_formula(stripped, display)
}

fn is_tex_encoding(enc: &str) -> bool {
    let e = enc.trim();
    e.eq_ignore_ascii_case("application/x-tex")
        || e.eq_ignore_ascii_case("application/x-latex")
        || e.eq_ignore_ascii_case("tex")
}

fn make_formula(raw: &str, display: bool) -> Option<Formula> {
    let tex = clean_tex(raw, display);
    (!tex.is_empty()).then_some(Formula { tex, display })
}

fn strip_outer_tex_delimiters(s: &str) -> (&str, Option<bool>) {
    if let Some(inner) = s.strip_prefix("\\[").and_then(|r| r.strip_suffix("\\]")) {
        return (inner, Some(true));
    }
    if let Some(inner) = s.strip_prefix("\\(").and_then(|r| r.strip_suffix("\\)")) {
        return (inner, Some(false));
    }
    if let Some(inner) = s.strip_prefix("$$").and_then(|r| r.strip_suffix("$$")) {
        return (inner, Some(true));
    }
    if s.len() >= 2
        && let Some(inner) = s.strip_prefix('$').and_then(|r| r.strip_suffix('$'))
        && !inner.starts_with('$')
        && !inner.ends_with('$')
    {
        return (inner, Some(false));
    }
    (s, None)
}

fn strip_displaystyle(s: &str) -> &str {
    if let Some(rest) = s.strip_prefix("{\\displaystyle")
        && let Some(inner) = rest.strip_suffix('}')
        && (inner.is_empty() || inner.starts_with(char::is_whitespace))
    {
        return inner.trim_start();
    }
    s
}

fn clean_tex(raw: &str, display: bool) -> String {
    let trimmed = strip_displaystyle(raw.trim()).trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if display {
        if trimmed.contains('\r') {
            trimmed.replace("\r\n", "\n").replace('\r', "")
        } else {
            trimmed.to_owned()
        }
    } else if trimmed.contains(['\n', '\r']) {
        collapse_ws(trimmed).trim().to_owned()
    } else {
        trimmed.to_owned()
    }
}

fn contains_ascii_ci(haystack: &str, needle: &str) -> bool {
    let h = haystack.as_bytes();
    let n = needle.as_bytes();
    if n.is_empty() {
        return true;
    }
    if h.len() < n.len() {
        return false;
    }
    let lo = n[0].to_ascii_lowercase();
    let hi = n[0].to_ascii_uppercase();
    let mut pos = 0;
    while pos + n.len() <= h.len() {
        let rel = if lo == hi {
            memchr::memchr(lo, &h[pos..=h.len() - n.len()])
        } else {
            memchr::memchr2(lo, hi, &h[pos..=h.len() - n.len()])
        };
        let Some(r) = rel else { break };
        let start = pos + r;
        if h[start..start + n.len()].eq_ignore_ascii_case(n) {
            return true;
        }
        pos = start + 1;
    }
    false
}
