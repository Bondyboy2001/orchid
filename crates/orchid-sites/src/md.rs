//! HTML-to-Markdown helpers for `paste`.

pub(crate) fn collapse_ws(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut prev_ws = false;
    for ch in s.chars() {
        if ch.is_whitespace() {
            if !prev_ws {
                out.push(' ');
                prev_ws = true;
            }
        } else {
            out.push(ch);
            prev_ws = false;
        }
    }
    out
}

pub(crate) fn collapse_blank_lines(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut newlines = 0usize;
    for ch in s.chars() {
        if ch == '\n' {
            newlines += 1;
            if newlines <= 2 {
                out.push('\n');
            }
        } else {
            newlines = 0;
            out.push(ch);
        }
    }
    out
}

pub(crate) fn longest_ticks(text: &str) -> usize {
    let mut best = 0;
    let mut cur = 0;
    for b in text.bytes() {
        if b == b'`' {
            cur += 1;
            if cur > best {
                best = cur;
            }
        } else {
            cur = 0;
        }
    }
    best
}

/// `code` between fences longer than any run of backticks in it.
pub(crate) fn code_fence(language: &str, code: &str) -> String {
    let fence = "`".repeat(3.max(longest_ticks(code) + 1));
    format!("{fence}{language}\n{code}\n{fence}")
}

/// A Markdown table: the first row is its header, short rows are filled up.
pub(crate) fn table(rows: &[Vec<String>]) -> String {
    let width = rows.iter().map(Vec::len).max().unwrap_or(0);
    let mut out = String::new();
    for (i, row) in rows.iter().enumerate() {
        if i > 0 {
            out.push_str("\n|");
        } else {
            out.push('|');
        }
        for col in 0..width {
            out.push(' ');
            out.push_str(row.get(col).map_or("", String::as_str));
            out.push_str(" |");
        }
        if i == 0 {
            out.push_str("\n|");
            out.push_str(&" --- |".repeat(width));
        }
    }
    out
}

pub(crate) fn extract_code_lang(s: &str) -> Option<&str> {
    for prefix in ["language-", "lang-", "highlight-source-"] {
        if let Some(idx) = s.find(prefix) {
            let rest = &s[idx + prefix.len()..];
            let end = rest
                .bytes()
                .take_while(|b| {
                    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'+' | b'#' | b'.' | b'-')
                })
                .count();
            if end > 0 {
                return Some(&rest[..end]);
            }
        }
    }
    None
}
