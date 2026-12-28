//! Python signature values. The editor handles non-ASCII identifiers.
pub(super) fn parts(text: &str, sep: u8) -> impl Iterator<Item = &str> {
    let mut depth = 0usize;
    let mut quote = 0;
    let mut escaped = false;
    let mut start = 0;
    let mut bytes = text.bytes().enumerate();
    std::iter::from_fn(move || {
        for (i, b) in bytes.by_ref() {
            if quote != 0 {
                if escaped {
                    escaped = false;
                } else if b == b'\\' {
                    escaped = true;
                } else if b == quote || (sep == b',' && b == b'\n') {
                    quote = 0;
                }
            } else if b == b'"'
                || (b == b'\''
                    && !(sep == b',' && i > 0 && b"<&+".contains(&text.as_bytes()[i - 1])))
                || (sep == b',' && b == b'`')
            {
                quote = b;
            } else if b"([{".contains(&b) {
                depth += 1;
            } else if b")]}".contains(&b) {
                depth = depth.saturating_sub(1);
            } else if b == sep && depth == 0 {
                let part = &text[start..i];
                start = i + 1;
                return Some(part);
            }
        }
        let last = text.get(start..);
        start = text.len() + 1;
        last
    })
}

fn split(text: &str, sep: u8) -> (&str, &str) {
    let first = parts(text, sep).next().unwrap();
    (
        first.trim(),
        text.get(first.len() + 1..).unwrap_or("").trim(),
    )
}

pub(super) fn identifier(name: &str) -> bool {
    !name.is_empty()
        && !name.as_bytes()[0].is_ascii_digit()
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

fn literal(text: &str) -> Option<String> {
    let text = text.trim();
    let quote = *text.as_bytes().first()?;
    if matches!(quote, b'\'' | b'"') {
        let mut body = text
            .strip_prefix(quote as char)?
            .strip_suffix(quote as char)?
            .bytes();
        let mut out = String::from("\"");
        while let Some(mut b) = body.next() {
            if b == quote {
                return None;
            }
            if b == b'\\' {
                b = match body.next()? {
                    b'n' => b'\n',
                    b't' => b'\t',
                    b'r' => b'\r',
                    c => c,
                };
            }
            match b {
                b'\n' => out.push_str("\\n"),
                b'\t' => out.push_str("\\t"),
                b'\r' => out.push_str("\\r"),
                b'\\' | b'"' => {
                    out.push('\\');
                    out.push(b as char);
                }
                _ => out.push(b as char),
            }
        }
        out.push('"');
        return Some(out);
    }
    let number = text.strip_prefix('-').unwrap_or(text);
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    (matches!(text, "True" | "False" | "None")
        || number
            .split_once('.')
            .map_or_else(|| digits(number), |(a, b)| digits(a) && digits(b)))
    .then(|| text.to_owned())
}

fn allowed(text: &str, depth: u8) -> Vec<String> {
    if depth > 6 {
        return vec![];
    }
    let text = text.trim();
    match text {
        "bool" => return vec!["True".into(), "False".into()],
        "None" | "NoneType" => return vec!["None".into()],
        _ => {}
    }
    let mut out = Vec::new();
    let mut add = |v| {
        if !out.contains(&v) {
            out.push(v)
        }
    };
    if parts(text, b'|').nth(1).is_some() {
        for v in parts(text, b'|').flat_map(|s| allowed(s, depth + 1)) {
            add(v);
        }
    } else if let Some((name, body)) = text.strip_suffix(']').and_then(|t| t.split_once('[')) {
        match name
            .trim_end()
            .strip_prefix("typing.")
            .unwrap_or(name.trim_end())
        {
            "Literal" => {
                for v in parts(body, b',').filter_map(literal) {
                    add(v);
                }
            }
            "Annotated" => return allowed(parts(body, b',').next().unwrap(), depth + 1),
            "Optional" => {
                let mut values = allowed(body, depth + 1);
                if !values.is_empty() && !values.iter().any(|s| s == "None") {
                    values.push("None".into());
                }
                return values;
            }
            "Union" => {
                for v in parts(body, b',').flat_map(|s| allowed(s, depth + 1)) {
                    add(v);
                }
            }
            _ => {}
        }
    }
    out
}

// NUL-separated fields: name, kind, default, values..., empty terminator.
pub(super) fn signature(text: &str, out: &mut Vec<u8>) {
    let slash = text.split('\0').position(|s| s.trim() == "/").unwrap_or(0);
    let mut keyword = false;
    let mut field = |s: &str| {
        out.extend_from_slice(s.as_bytes());
        out.push(0);
    };
    for (i, raw) in text.split('\0').map(str::trim).enumerate() {
        if raw == "*" {
            keyword = true;
            continue;
        }
        let (kind, body) = if let Some(s) = raw.strip_prefix("**") {
            ("varkw", s)
        } else if let Some(s) = raw.strip_prefix('*') {
            keyword = true;
            ("varargs", s)
        } else if i < slash {
            ("positional", raw)
        } else if keyword {
            ("keyword", raw)
        } else {
            ("either", raw)
        };
        let (lhs, rhs) = split(body, b'=');
        let (name, annotation) = split(lhs, b':');
        if !identifier(name) {
            continue;
        }
        let default = literal(rhs).unwrap_or_default();
        let mut values = if annotation.is_empty() {
            vec![]
        } else {
            allowed(annotation, 0)
        };
        if values == ["None"] {
            values.clear();
        }
        if values.is_empty() && matches!(default.as_str(), "True" | "False") {
            values = allowed("bool", 0);
        }
        if let Some(i) = values.iter().position(|v| v == &default) {
            values[..=i].rotate_right(1);
        }
        field(name);
        field(kind);
        field(&default);
        for v in values {
            field(&v);
        }
        field("");
    }
}
