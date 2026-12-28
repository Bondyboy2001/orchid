//! The keys a bibliography holds, for citation completion. The UI's copy, for
//! its browser mock, is `bibKeys` in `editor/typesetCompletion.ts`; both run
//! `tests/fixtures/bibliography.json`.

use crate::js_space::js_space as space;

fn bib_entry(after_at: &str) -> Option<(&str, &str)> {
    let kind = after_at
        .as_bytes()
        .iter()
        .position(|b| !b.is_ascii_alphabetic())?;
    if kind == 0 {
        return None;
    }
    let rest = &after_at[kind..];
    let entry = rest
        .trim_start_matches(space)
        .strip_prefix('{')?
        .trim_start_matches(space);
    for (end, b) in entry.bytes().enumerate() {
        match b {
            b',' => return (end > 0).then_some((&entry[..end], &entry[end + 1..])),
            b'{' | b'}' => return None,
            b'!'..=b'~' => continue,
            _ => {
                let end = entry.find(|c| matches!(c, ',' | '{' | '}') || space(c))?;
                let rest = entry[end..].trim_start_matches(space).strip_prefix(',')?;
                return (end > 0).then_some((&entry[..end], rest));
            }
        }
    }
    None
}

pub fn bibliography_keys(text: &str) -> Vec<&str> {
    let mut keys = Vec::new();
    let mut rest = text;
    while let Some((_, after_at)) = rest.split_once('@') {
        if let Some((key, tail)) = bib_entry(after_at) {
            keys.push(key);
            rest = tail;
        } else {
            rest = after_at;
        }
    }
    if keys.is_empty() {
        for line in text.split(['\r', '\n', '\u{2028}', '\u{2029}']) {
            if let Some(key) = line.trim_end_matches(space).strip_suffix(':')
                && !key.is_empty()
                && key
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_-:.".contains(&b))
            {
                keys.push(key);
            }
        }
    }
    keys
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn matches_shared_fixtures() {
        #[derive(serde::Deserialize)]
        struct Fixture {
            name: String,
            text: String,
            keys: Vec<String>,
        }
        let raw = include_str!("../tests/fixtures/bibliography.json");
        for f in serde_json::from_str::<Vec<Fixture>>(raw).unwrap() {
            assert_eq!(bibliography_keys(&f.text), f.keys, "{}", f.name);
        }
    }
}
