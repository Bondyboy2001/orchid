use std::borrow::Cow;

use pulldown_cmark::Parser;

use crate::{frontmatter, headings};

pub struct HeadingOut {
    pub level: u8,
    pub line: u32,
    pub text: String,
}

fn normalize_newlines(text: &str) -> Cow<'_, str> {
    if !text.as_bytes().contains(&b'\r') {
        return Cow::Borrowed(text);
    }
    let mut out = String::with_capacity(text.len());
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\r' {
            out.push('\n');
            if i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
                i += 2;
            } else {
                i += 1;
            }
        } else {
            let next = memchr::memchr(b'\r', &bytes[i..]).map_or(bytes.len(), |n| i + n);
            out.push_str(&text[i..next]);
            i = next;
        }
    }
    Cow::Owned(out)
}

fn try_fast_atx_outline(body: &str, base_line: u32) -> Option<Vec<HeadingOut>> {
    let mut out = Vec::new();
    let bytes = body.as_bytes();
    let mut pos = 0usize;
    let mut line_no = base_line;
    let mut fence: Option<(u8, usize)> = None;
    let mut prev_non_blank = false;

    while pos < bytes.len() {
        let nl = memchr::memchr(b'\n', &bytes[pos..]).map_or(bytes.len(), |n| pos + n);
        let line = &body[pos..nl];
        let lb = line.as_bytes();

        // Count up to 4 leading spaces.
        let mut indent = 0usize;
        while indent < lb.len() && lb[indent] == b' ' && indent < 4 {
            indent += 1;
        }
        let rest = &lb[indent..];

        if let Some((fch, flen)) = fence {
            if indent < 4 && rest.first() == Some(&fch) {
                let run = rest.iter().take_while(|&&b| b == fch).count();
                if run >= flen && rest[run..].iter().all(|&b| b == b' ' || b == b'\t') {
                    fence = None;
                }
            }
            prev_non_blank = false;
        } else if rest.is_empty() || rest.iter().all(|&b| b == b' ' || b == b'\t') {
            prev_non_blank = false;
        } else if indent < 4 {
            let first = rest[0];
            if (first == b'`' || first == b'~') && rest.len() >= 3 {
                let run = rest.iter().take_while(|&&b| b == first).count();
                if run >= 3 && (first == b'~' || !rest[run..].contains(&b'`')) {
                    fence = Some((first, run));
                    prev_non_blank = false;
                    pos = if nl < bytes.len() {
                        nl + 1
                    } else {
                        bytes.len()
                    };
                    line_no += 1;
                    continue;
                }
            }
            // Potential HTML block (can swallow subsequent `#` lines) or blockquote/list heading.
            if first == b'<' {
                return None;
            }
            if first == b'>' && memchr::memchr3(b'#', b'=', b'-', rest).is_some() {
                return None;
            }
            // Potential setext heading underline.
            if prev_non_blank && (first == b'=' || first == b'-') {
                let run = rest.iter().take_while(|&&b| b == first).count();
                if rest[run..].iter().all(|&b| b == b' ' || b == b'\t') {
                    return None;
                }
            }
            // Potential ATX heading inside a list item (`- # foo`, `1. # foo`).
            if matches!(first, b'-' | b'*' | b'+' | b'0'..=b'9') && list_may_have_atx_heading(rest)
            {
                return None;
            }
            if first == b'#' {
                let level = rest.iter().take_while(|&&b| b == b'#').count();
                if (1..=6).contains(&level) {
                    let after = &rest[level..];
                    if after.is_empty() || after[0] == b' ' || after[0] == b'\t' {
                        let content_bytes = trim_atx_closing(after);
                        if content_bytes.contains(&b'[') {
                            return None;
                        }
                        let text = if content_bytes.iter().any(|&b| {
                            matches!(
                                b,
                                b'\\' | b']' | b'*' | b'_' | b'`' | b'<' | b'&' | b'~' | b'$'
                            )
                        }) {
                            let mut reader = headings::HeadingReader::default();
                            let mut parsed = None;
                            for (event, range) in
                                Parser::new_ext(line, headings::options()).into_offset_iter()
                            {
                                if let Some((_, _, t)) = reader.read(line, &event, &range) {
                                    parsed = Some(t);
                                    break;
                                }
                            }
                            parsed?
                        } else {
                            let start_off =
                                (content_bytes.as_ptr() as usize) - (line.as_ptr() as usize);
                            let content = &line[start_off..start_off + content_bytes.len()];
                            headings::strip_block_id(content.trim()).to_string()
                        };
                        out.push(HeadingOut {
                            level: level as u8,
                            line: line_no,
                            text,
                        });
                        prev_non_blank = false;
                        pos = if nl < bytes.len() {
                            nl + 1
                        } else {
                            bytes.len()
                        };
                        line_no += 1;
                        continue;
                    }
                }
            }
            prev_non_blank = true;
        } else {
            // Indented 4+ spaces or starts with tab: could be indented code or list continuation.
            if memchr::memchr(b'#', rest).is_some() {
                return None;
            }
            prev_non_blank = true;
        }

        pos = if nl < bytes.len() {
            nl + 1
        } else {
            bytes.len()
        };
        line_no += 1;
    }

    Some(out)
}

/// Trim leading/trailing spaces & tabs and an optional CommonMark closing `#` sequence.
fn trim_atx_closing(mut b: &[u8]) -> &[u8] {
    while let Some(&c) = b.first() {
        if c == b' ' || c == b'\t' {
            b = &b[1..];
        } else {
            break;
        }
    }
    while let Some(&c) = b.last() {
        if c == b' ' || c == b'\t' {
            b = &b[..b.len() - 1];
        } else {
            break;
        }
    }
    if b.last() == Some(&b'#') {
        let mut end = b.len();
        while end > 0 && b[end - 1] == b'#' {
            end -= 1;
        }
        if end == 0 || b[end - 1] == b' ' || b[end - 1] == b'\t' {
            b = &b[..end];
            while let Some(&c) = b.last() {
                if c == b' ' || c == b'\t' {
                    b = &b[..b.len() - 1];
                } else {
                    break;
                }
            }
        }
    }
    b
}

/// True if a list-like line contains `#` in a position that could open an ATX
/// heading (`#` preceded by space/tab and followed by 0..=5 `#`s + space/tab/EOL).
fn list_may_have_atx_heading(rest: &[u8]) -> bool {
    let mut i = 0;
    while let Some(off) = memchr::memchr(b'#', &rest[i..]) {
        let p = i + off;
        let run = rest[p..].iter().take_while(|&&b| b == b'#').count();
        if p > 0
            && (rest[p - 1] == b' ' || rest[p - 1] == b'\t')
            && run <= 6
            && rest.get(p + run).is_none_or(|&b| b == b' ' || b == b'\t')
        {
            return true;
        }
        i = p + run;
    }
    false
}

pub fn outline_markdown(raw: &str) -> Vec<HeadingOut> {
    let text = normalize_newlines(raw);
    let base = frontmatter::split(&text).map_or(0, |fm| fm.body_start);
    let body = &text[base..];
    if memchr::memchr3(b'#', b'=', b'-', body.as_bytes()).is_none() {
        return Vec::new();
    }

    let base_line = memchr::memchr_iter(b'\n', &text.as_bytes()[..base]).count() as u32;
    if let Some(fast) = try_fast_atx_outline(body, base_line) {
        return fast;
    }

    let mut out = Vec::new();
    let mut reader = headings::HeadingReader::default();
    let mut last_offset = 0usize;
    let mut last_line = base_line;
    let body_bytes = body.as_bytes();

    for (event, range) in Parser::new_ext(body, headings::options()).into_offset_iter() {
        let Some((level, start, text)) = reader.read(body, &event, &range) else {
            continue;
        };
        if start > last_offset {
            last_line += memchr::memchr_iter(b'\n', &body_bytes[last_offset..start]).count() as u32;
            last_offset = start;
        }
        out.push(HeadingOut {
            level,
            line: last_line,
            text,
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    #[derive(Deserialize)]
    struct Fixture {
        name: String,
        text: String,
        headings: Vec<(u8, String, u32)>,
    }

    #[test]
    fn matches_shared_outline_fixtures() {
        let raw = include_str!("../../orchid-core/tests/fixtures/outline.json");
        let fixtures: Vec<Fixture> = serde_json::from_str(raw).unwrap();
        for f in fixtures {
            let got: Vec<(u8, String, u32)> = outline_markdown(&f.text)
                .into_iter()
                .map(|h| (h.level, h.text, h.line))
                .collect();
            assert_eq!(got, f.headings, "fixture: {}", f.name);
        }
    }
}
