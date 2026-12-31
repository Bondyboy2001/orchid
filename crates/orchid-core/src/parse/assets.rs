//! Extract local asset references (images, media, PDFs, embedded files, and
//! `.attachments` links) from Markdown and embedded HTML in a note.

use std::ops::Range;

use pulldown_cmark::{Event, Parser, Tag as MdTag};

use super::{LineIndex, LinkKind, ParsedNote, frontmatter, headings, inline, needs_cmark};

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AssetRef {
    /// Local target path (trimmed, HTML-unescaped, `#fragment` and `?query`
    /// stripped, percent-decoded for Markdown/HTML targets).
    pub target: String,
    /// Byte span of the raw target inside the source text, when available
    /// (for blanking resolved links to other files during reference scans).
    pub span: Option<Range<usize>>,
    /// Resolve relative to the note's folder first (Markdown/HTML), vs
    /// vault-relative unless `./` or `../` (wikilinks).
    pub relative: bool,
    /// True for embeds (`![]()`, `<img/video/audio/source/embed/object/iframe>`),
    /// false for plain links (`[]()`, `<a href>`).
    pub embed: bool,
}

/// Whether `s` begins with a URI scheme like `https:`, `data:`, `mailto:`.
pub(crate) fn has_uri_scheme(s: &str) -> bool {
    let bytes = s.as_bytes();
    let Some(&first) = bytes.first() else {
        return false;
    };
    if !first.is_ascii_alphabetic() {
        return false;
    }
    for &b in &bytes[1..] {
        if b == b':' {
            return true;
        }
        if !(b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.')) {
            return false;
        }
    }
    false
}

fn unescape_html(s: &str) -> std::borrow::Cow<'_, str> {
    if !s.contains('&') {
        return std::borrow::Cow::Borrowed(s);
    }
    let out = s
        .replace("&amp;", "&")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">");
    std::borrow::Cow::Owned(out)
}

/// Normalize a Markdown or HTML target into a local relative/vault path,
/// returning `None` for external URLs, fragments, or empty targets.
pub(crate) fn clean_local_target(
    raw: &str,
    decode_percent: bool,
    decode_html: bool,
) -> Option<String> {
    let trimmed = raw.trim();
    let trimmed = trimmed
        .strip_prefix('<')
        .and_then(|r| r.strip_suffix('>'))
        .unwrap_or(trimmed);
    let unescaped = if decode_html {
        unescape_html(trimmed)
    } else {
        std::borrow::Cow::Borrowed(trimmed)
    };
    let s = unescaped.trim();
    if s.is_empty() || s.starts_with('#') || has_uri_scheme(s) {
        return None;
    }
    let without_frag = s.split('#').next().unwrap_or(s);
    let without_query = without_frag.split('?').next().unwrap_or(without_frag);
    let decoded = if decode_percent {
        percent_encoding::percent_decode_str(without_query).decode_utf8_lossy()
    } else {
        std::borrow::Cow::Borrowed(without_query)
    };
    let target = decoded.trim();
    if target.is_empty() {
        None
    } else {
        Some(target.to_string())
    }
}

/// The local file a note's frontmatter says it is of: a top-level `link:` or
/// `source:`, as `[text](path)`, `[[name]]` or a plain name or path.
pub(crate) fn extract_frontmatter_source(text: &str) -> Option<String> {
    let fm = frontmatter::split(text)?;
    fm.yaml.lines().find_map(|line| {
        let (key, value) = line.split_once(':')?;
        if !key.eq_ignore_ascii_case("link") && !key.eq_ignore_ascii_case("source") {
            return None;
        }
        let raw = value.trim();
        let raw = ['"', '\'']
            .iter()
            .find_map(|&q| raw.strip_prefix(q)?.strip_suffix(q))
            .unwrap_or(raw)
            .trim();
        if let Some((_, path)) = raw.split_once("](") {
            return clean_local_target(path.strip_suffix(')')?, true, false);
        }
        let name = raw
            .strip_prefix("[[")
            .and_then(|r| r.strip_suffix("]]"))
            .map_or(raw, |r| r.split('|').next().unwrap_or(r));
        clean_local_target(name, false, false)
    })
}

/// Extract all Markdown image/link targets (including reference-style images
/// `![alt][ref]` and query-string URLs), HTML media/embed/link targets,
/// Obsidian wikilinks/embeds (`![[...]]`, `[[...]]`), and any frontmatter
/// `link:` or `source:` value in a single pass, skipping code blocks and inline code.
pub(crate) fn extract_note_assets(text: &str) -> (Vec<AssetRef>, Option<String>) {
    let source = extract_frontmatter_source(text);
    let base = frontmatter::split(text).map_or(0, |fm| fm.body_start);
    let body = &text[base..];
    let has_md_or_html = body.contains("](") || body.contains("][") || body.contains('<');
    let has_wiki = body.contains("[[");
    if !has_md_or_html && !has_wiki {
        return (Vec::new(), source);
    }

    let mut out = Vec::new();
    let mut excluded: Vec<Range<usize>> = Vec::new();
    if has_md_or_html || needs_cmark(body) {
        for (event, range) in Parser::new_ext(body, headings::options()).into_offset_iter() {
            match event {
                Event::Start(MdTag::CodeBlock(_))
                | Event::Code(_)
                | Event::InlineMath(_)
                | Event::DisplayMath(_) => {
                    if has_wiki {
                        excluded.push(range);
                    }
                }
                Event::Start(MdTag::Image { dest_url, .. }) => {
                    if let Some(target) = clean_local_target(&dest_url, true, false) {
                        out.push(AssetRef {
                            target,
                            span: None,
                            relative: true,
                            embed: true,
                        });
                    }
                }
                Event::Start(MdTag::Link { dest_url, .. }) => {
                    if let Some(target) = clean_local_target(&dest_url, true, false) {
                        out.push(AssetRef {
                            target,
                            span: None,
                            relative: true,
                            embed: false,
                        });
                    }
                }
                Event::Html(_) | Event::InlineHtml(_) => {
                    scan_html_assets(&body[range.clone()], base + range.start, &mut out);
                }
                _ => {}
            }
        }
    }

    if has_wiki {
        if excluded.len() > 1 {
            excluded.sort_by_key(|r| r.start);
        }
        let comments = inline::comment_ranges(body, &excluded);
        if !comments.is_empty() {
            excluded.extend(comments);
            if excluded.len() > 1 {
                excluded.sort_by_key(|r| r.start);
            }
        }
        let lines = LineIndex::new(text);
        let mut parsed = ParsedNote::default();
        inline::scan(body, base, &excluded, &lines, &mut parsed);
        for link in parsed.links {
            if !link.target.is_empty() {
                out.push(AssetRef {
                    target: link.target,
                    span: Some(link.target_span),
                    relative: false,
                    embed: link.kind == LinkKind::Embed,
                });
            }
        }
    }

    (out, source)
}

/// Extract HTML media/embed/link targets with exact byte spans inside `text`
/// (outside code blocks and inline code).
pub(crate) fn extract_html_assets(text: &str) -> Vec<AssetRef> {
    if !text.contains('<') {
        return Vec::new();
    }
    let base = frontmatter::split(text).map_or(0, |fm| fm.body_start);
    let body = &text[base..];
    let mut out = Vec::new();
    for (event, range) in Parser::new_ext(body, headings::options()).into_offset_iter() {
        if matches!(event, Event::Html(_) | Event::InlineHtml(_)) {
            scan_html_assets(&body[range.clone()], base + range.start, &mut out);
        }
    }
    out
}

fn is_asset_tag(tag: &str) -> bool {
    tag.eq_ignore_ascii_case("img")
        || tag.eq_ignore_ascii_case("video")
        || tag.eq_ignore_ascii_case("audio")
        || tag.eq_ignore_ascii_case("source")
        || tag.eq_ignore_ascii_case("embed")
        || tag.eq_ignore_ascii_case("object")
        || tag.eq_ignore_ascii_case("iframe")
        || tag.eq_ignore_ascii_case("a")
}

enum HtmlAttrKind {
    Embed,
    Link,
    Srcset,
}

fn classify_html_attr(tag: &str, attr: &str) -> Option<HtmlAttrKind> {
    if (tag.eq_ignore_ascii_case("img") || tag.eq_ignore_ascii_case("source"))
        && attr.eq_ignore_ascii_case("srcset")
    {
        return Some(HtmlAttrKind::Srcset);
    }
    if attr.eq_ignore_ascii_case("src")
        && (tag.eq_ignore_ascii_case("img")
            || tag.eq_ignore_ascii_case("video")
            || tag.eq_ignore_ascii_case("audio")
            || tag.eq_ignore_ascii_case("source")
            || tag.eq_ignore_ascii_case("embed")
            || tag.eq_ignore_ascii_case("iframe"))
    {
        return Some(HtmlAttrKind::Embed);
    }
    if (tag.eq_ignore_ascii_case("video") && attr.eq_ignore_ascii_case("poster"))
        || (tag.eq_ignore_ascii_case("object") && attr.eq_ignore_ascii_case("data"))
    {
        return Some(HtmlAttrKind::Embed);
    }
    if tag.eq_ignore_ascii_case("a") && attr.eq_ignore_ascii_case("href") {
        return Some(HtmlAttrKind::Link);
    }
    None
}

fn read_attr_value(bytes: &[u8], i: &mut usize) -> (usize, usize) {
    match bytes[*i] {
        q @ (b'"' | b'\'') => {
            *i += 1;
            let start = *i;
            while *i < bytes.len() && bytes[*i] != q {
                *i += 1;
            }
            let end = *i;
            if *i < bytes.len() {
                *i += 1;
            }
            (start, end)
        }
        _ => {
            let start = *i;
            while *i < bytes.len() && !bytes[*i].is_ascii_whitespace() && bytes[*i] != b'>' {
                *i += 1;
            }
            (start, *i)
        }
    }
}

fn scan_html_assets(html: &str, base: usize, out: &mut Vec<AssetRef>) {
    let bytes = html.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let Some(rel) = memchr::memchr(b'<', &bytes[i..]) else {
            break;
        };
        i += rel;
        if bytes[i..].starts_with(b"<!--") {
            match html[i + 4..].find("-->") {
                Some(end) => {
                    i = i + 4 + end + 3;
                    continue;
                }
                None => break,
            }
        }
        i += 1;
        if i >= bytes.len() || !bytes[i].is_ascii_alphabetic() {
            continue;
        }
        let tag_start = i;
        while i < bytes.len()
            && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'-' || bytes[i] == b':')
        {
            i += 1;
        }
        let tag = &html[tag_start..i];
        let want_tag = is_asset_tag(tag);

        while i < bytes.len() {
            while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            if i >= bytes.len() {
                break;
            }
            if bytes[i] == b'>' {
                i += 1;
                break;
            }
            if bytes[i] == b'/' {
                i += 1;
                continue;
            }
            let attr_start = i;
            while i < bytes.len()
                && !bytes[i].is_ascii_whitespace()
                && !matches!(bytes[i], b'=' | b'>' | b'/')
            {
                i += 1;
            }
            let attr = &html[attr_start..i];
            while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            if i >= bytes.len() || bytes[i] != b'=' {
                continue;
            }
            i += 1;
            while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            if i >= bytes.len() {
                break;
            }
            let (val_start, val_end) = read_attr_value(bytes, &mut i);
            if !want_tag || val_start >= val_end {
                continue;
            }
            let val = &html[val_start..val_end];
            match classify_html_attr(tag, attr) {
                Some(HtmlAttrKind::Srcset) => parse_srcset(val, base + val_start, out),
                Some(kind @ (HtmlAttrKind::Embed | HtmlAttrKind::Link)) => {
                    if let Some(target) = clean_local_target(val, true, true) {
                        out.push(AssetRef {
                            target,
                            span: Some(base + val_start..base + val_end),
                            relative: true,
                            embed: matches!(kind, HtmlAttrKind::Embed),
                        });
                    }
                }
                None => {}
            }
        }
    }
}

fn parse_srcset(val: &str, base: usize, out: &mut Vec<AssetRef>) {
    let mut offset = 0;
    for part in val.split(',') {
        let part_start = offset;
        offset += part.len() + 1;
        let lead = part.len() - part.trim_start().len();
        let trimmed = part.trim_start();
        let url_len = trimmed.find(char::is_whitespace).unwrap_or(trimmed.len());
        let raw_url = &trimmed[..url_len];
        if let Some(target) = clean_local_target(raw_url, true, true) {
            let start = base + part_start + lead;
            out.push(AssetRef {
                target,
                span: Some(start..start + url_len),
                relative: true,
                embed: true,
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_markdown_reference_and_html_assets_while_skipping_code_and_urls() {
        let md = "\
---
title: Test
source: \"Book.pdf\"
---
![inline](images/a%201.png?v=2#center)
![ref][fig]
<img src=\".attachments/Book/p1.png\" width=\"300\">
<img srcset=\"img/low.webp 1x, img/high.webp 2x\" src='img/fallback.png'>
<video poster=thumb.jpg><source src=\"clip.mp4\"></video>
<audio src=\"voice.mp3\"></audio>
<object data=\"slides.pdf\"></object>
<iframe src=\"chart.html\"></iframe>
<a href=\".attachments/data.csv\">csv</a>
<img src=\"https://example.com/web.png\">
<img src=\"data:image/png;base64,abc\">
<!-- <img src=\"commented.png\"> -->

```html
<img src=\"codeblock.png\">
```

`<img src=\"inline-code.png\">`

![[wiki.png]]

[fig]: assets/ref%20fig.svg
";
        let (assets, source) = extract_note_assets(md);
        assert_eq!(source.as_deref(), Some("Book.pdf"));
        let got: Vec<(String, bool)> = assets.into_iter().map(|a| (a.target, a.embed)).collect();
        assert_eq!(
            got,
            vec![
                ("images/a 1.png".into(), true),
                ("assets/ref fig.svg".into(), true),
                (".attachments/Book/p1.png".into(), true),
                ("img/low.webp".into(), true),
                ("img/high.webp".into(), true),
                ("img/fallback.png".into(), true),
                ("thumb.jpg".into(), true),
                ("clip.mp4".into(), true),
                ("voice.mp3".into(), true),
                ("slides.pdf".into(), true),
                ("chart.html".into(), true),
                (".attachments/data.csv".into(), false),
                ("wiki.png".into(), true),
            ]
        );
    }

    #[test]
    fn html_asset_spans_match_source_slices() {
        let md = "Hello <img src=\".attachments/B/p1.png\" alt=\"x\"> and <video src='demo.mp4'></video>";
        let html = extract_html_assets(md);
        assert_eq!(html.len(), 2);
        assert_eq!(&md[html[0].span.clone().unwrap()], ".attachments/B/p1.png");
        assert_eq!(&md[html[1].span.clone().unwrap()], "demo.mp4");
    }
}
