//! A Python cell's `# label` comments may sit above its `%%magic`, which
//! IPython only honours on a cell's first line: the magic is moved first
//! before the cell is run or read for imports. A bare `%%writefile` is
//! named by the label (`# 8-15. Printing Models` → printing_models).
//! Multiple `%%` cell magics chained on that header line (`%%error %%pytest`)
//! are split onto separate lines so IPython runs them nested.

use std::borrow::Cow;

/// Split a cell-magic header line at each unquoted, whitespace-preceded
/// `%%<name>` token (`%%error AssertionError %%pytest -v` →
/// `["%%error AssertionError", "%%pytest -v"]`).
fn split_chained_magics(line: &str) -> Vec<&str> {
    let bytes = line.as_bytes();
    let mut parts = Vec::new();
    let mut seg_start = 0;
    let mut in_quote: Option<u8> = None;
    let mut escaped = false;
    let mut prev_space = false;
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if let Some(q) = in_quote {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == q {
                in_quote = None;
            }
            prev_space = false;
            i += 1;
            continue;
        }
        if b == b'\'' || b == b'"' {
            in_quote = Some(b);
            prev_space = false;
            i += 1;
            continue;
        }
        if prev_space
            && b == b'%'
            && bytes.get(i + 1) == Some(&b'%')
            && bytes
                .get(i + 2)
                .is_some_and(|c| c.is_ascii_alphabetic() || *c == b'_')
        {
            parts.push(line[seg_start..i].trim_end());
            seg_start = i;
            prev_space = false;
            i += 2;
            continue;
        }
        prev_space = b.is_ascii_whitespace();
        i += 1;
    }
    parts.push(line[seg_start..].trim_end());
    parts
}

/// `code` with a `%%magic` under its label moved first and any chained `%%`
/// magics on that line split onto separate lines. The label stays under a
/// `%%writefile` of a Python module (and names a bare one); it's dropped from
/// any other magic's cell.
pub fn magic_first(code: &str) -> Cow<'_, str> {
    let lines: Vec<&str> = code.lines().collect();
    let Some(at) = lines
        .iter()
        .position(|l| !l.trim().is_empty() && !l.trim_start().starts_with('#'))
    else {
        return Cow::Borrowed(code);
    };
    let magic = lines[at].trim();
    if !magic.starts_with("%%") {
        return Cow::Borrowed(code);
    }
    let mut chained: Vec<String> = split_chained_magics(magic)
        .into_iter()
        .map(String::from)
        .collect();
    if at == 0 && chained.len() == 1 {
        return Cow::Borrowed(code);
    }
    let label: Vec<&str> = lines[..at]
        .iter()
        .copied()
        .filter(|l| !l.trim().is_empty())
        .collect();
    let mut keep = false;
    if let Some(last) = chained.last_mut() {
        let mut words = last.split_whitespace();
        if let kind @ ("%%writefile" | "%%file") = words.next().unwrap_or_default() {
            let flags: Vec<&str> = words.clone().filter(|w| w.starts_with('-')).collect();
            match words.rfind(|w| !w.starts_with('-')) {
                Some(file) => keep = is_module(file),
                None if !label.is_empty() => {
                    let name = module_name(label[0]);
                    if !name.is_empty() {
                        *last = [kind]
                            .into_iter()
                            .chain(flags)
                            .chain([name.as_str()])
                            .collect::<Vec<_>>()
                            .join(" ");
                        keep = true;
                    }
                }
                None => {}
            }
        }
    }
    let kept = if keep { &label[..] } else { &[] };
    let body = &lines[at + 1..];
    let mut out = chained
        .iter()
        .map(String::as_str)
        .chain(kept.iter().copied())
        .chain(body.iter().copied())
        .collect::<Vec<_>>()
        .join("\n");
    if code.ends_with('\n') {
        out.push('\n');
    }
    Cow::Owned(out)
}

/// A `%%writefile` target that is a Python module: `pizza.py`, or a bare
/// `pizza` (magics.py adds the `.py`).
fn is_module(file: &str) -> bool {
    let file = file.trim_matches(['"', '\'']);
    std::path::Path::new(file)
        .extension()
        .is_none_or(|e| e == "py")
}

/// The module a label names: `# 8-15. Printing Models` is printing_models.
pub(super) fn module_name(comment: &str) -> String {
    let words = comment
        .trim_start()
        .trim_start_matches('#')
        .trim_start_matches(|c: char| c.is_ascii_digit() || ".-".contains(c) || c.is_whitespace());
    let mut name = String::new();
    for c in words.chars() {
        if c.is_ascii_alphanumeric() {
            name.push(c.to_ascii_lowercase());
        } else if !name.is_empty() && !name.ends_with('_') {
            name.push('_');
        }
    }
    if name.ends_with('_') {
        name.pop();
    }
    name
}

#[cfg(test)]
mod tests {
    use super::magic_first;

    #[test]
    fn a_label_above_a_magic_goes_under_it_and_names_a_bare_writefile() {
        let cases = [
            (
                "# 8-15. Printing Models\n%%writefile\ndef f(): pass\n",
                "%%writefile printing_models\n# 8-15. Printing Models\ndef f(): pass\n",
            ),
            (
                "# 8-15. Printing Models\n# helpers\n\n%%writefile -a\nx = 1",
                "%%writefile -a printing_models\n# 8-15. Printing Models\n# helpers\nx = 1",
            ),
            (
                "# Pizza\n%%writefile pizza.py\nx = 1",
                "%%writefile pizza.py\n# Pizza\nx = 1",
            ),
            // A label isn't valid JSON, nor Markdown's heading.
            (
                "# Data\n%%writefile data.json\n{}",
                "%%writefile data.json\n{}",
            ),
            ("# Notes\n%%markdown\n**hi**", "%%markdown\n**hi**"),
            (
                "%%error %%pytest\ndef test_a(): assert False\n",
                "%%error\n%%pytest\ndef test_a(): assert False\n",
            ),
            (
                "%%error AssertionError %%pytest -v\ndef test_a(): assert False",
                "%%error AssertionError\n%%pytest -v\ndef test_a(): assert False",
            ),
            (
                "# Failing test\n%%error %%pytest -k foo\ndef test_foo(): assert False",
                "%%error\n%%pytest -k foo\ndef test_foo(): assert False",
            ),
            (
                "%%capture out %%time %%pytest\ndef test_a(): pass",
                "%%capture out\n%%time\n%%pytest\ndef test_a(): pass",
            ),
        ];
        for (code, want) in cases {
            assert_eq!(magic_first(code), want, "{code:?}");
        }
        for code in [
            "%%writefile x\ny = 1",
            "# just code\nx = 1",
            "# only a comment",
            "%%writefile\nx = 1",
            "%%bash echo '%%notmagic'\necho hi",
            "%%bash printf 100%%\necho hi",
        ] {
            assert_eq!(magic_first(code), code);
        }
    }
}
