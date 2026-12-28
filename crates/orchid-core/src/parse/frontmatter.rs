//! Where a note's YAML frontmatter ends: `---` on the first line, closed by
//! `---` or `...`, either with spaces after it. `orchid-text-wasm` and
//! `orchid-run` build this file too, so it uses nothing else; the UI's copy is
//! `app/src/lib/noteText.ts` (both run `tests/fixtures/frontmatter.json`).

pub struct Frontmatter<'a> {
    pub yaml: &'a str,
    /// Byte offset where the note body starts (just after the closing line).
    pub body_start: usize,
}

fn marker(line: &str) -> &str {
    line.trim_end_matches([' ', '\t', '\r', '\n'])
}

pub fn split(text: &str) -> Option<Frontmatter<'_>> {
    let bom = if text.starts_with('\u{feff}') { 3 } else { 0 };
    let first = text[bom..].split_inclusive('\n').next()?;
    if !first.ends_with('\n') || marker(first) != "---" {
        return None;
    }
    let yaml_start = bom + first.len();
    let mut pos = yaml_start;
    for line in text[yaml_start..].split_inclusive('\n') {
        if matches!(marker(line), "---" | "...") {
            return Some(Frontmatter {
                yaml: &text[yaml_start..pos],
                body_start: pos + line.len(),
            });
        }
        pos += line.len();
    }
    None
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
            body: String,
        }
        let raw = include_str!("../../tests/fixtures/frontmatter.json");
        for f in serde_json::from_str::<Vec<Fixture>>(raw).unwrap() {
            let start = split(&f.text).map_or(0, |fm| fm.body_start);
            assert_eq!(&f.text[start..], f.body, "{}", f.name);
        }
    }

    #[test]
    fn yaml_keeps_its_line_breaks() {
        assert_eq!(
            split("---\ntitle: x\n---\nbody").unwrap().yaml,
            "title: x\n"
        );
        assert_eq!(
            split("\u{feff}---\r\na: 1\r\n...\r\nbody").unwrap().yaml,
            "a: 1\r\n"
        );
    }
}
