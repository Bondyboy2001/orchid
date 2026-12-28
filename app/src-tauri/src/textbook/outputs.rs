use super::*;
use pulldown_cmark::{CodeBlockKind, Event, Parser, Tag};
use regex::Regex;

pub(super) struct Outputs {
    pub removed: Vec<std::ops::Range<usize>>,
    pub review: Vec<usize>,
}

pub(super) fn classify(text: &str) -> Outputs {
    static PAIR: std::sync::LazyLock<Regex> =
        std::sync::LazyLock::new(|| Regex::new(r"^(In|Out)\s*\[(\d+)\]\s*:\s*").unwrap());
    static MIXED: std::sync::LazyLock<Regex> =
        std::sync::LazyLock::new(|| Regex::new(r"\b(?:In|Out)\s*\[\d+\]\s*:").unwrap());
    static EXPLANATION: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| {
        Regex::new(r"(?i)\b(expected|sample|example|following|above|below|this|the)\s+(?:printed\s+)?(?:output|result|error|traceback)s?\b|\bOut\s*\[\d+\]").unwrap()
    });
    let mut result = Outputs {
        removed: vec![],
        review: vec![],
    };
    if !text.contains("```") && !text.contains("~~~") {
        return result;
    }
    let pair = &*PAIR;
    let mixed = &*MIXED;
    let explanation = &*EXPLANATION;
    let mut input = None;
    let starts: Vec<_> = std::iter::once(0)
        .chain(text.match_indices('\n').map(|(i, _)| i + 1))
        .collect();
    for (event, span) in Parser::new(text).into_offset_iter() {
        let Event::Start(Tag::CodeBlock(CodeBlockKind::Fenced(lang))) = event else {
            continue;
        };
        let previous = input.take();
        let block = &text[span.clone()];
        if span.start > 0 && text.as_bytes()[span.start - 1] != b'\n' {
            continue;
        }
        let Some((header, tail)) = block.split_once('\n') else {
            continue;
        };
        let fence = header.trim_end().trim_end_matches(lang.as_ref()).trim_end();
        let Some(body) = tail.trim_end().strip_suffix(fence) else {
            continue;
        };
        if !body.is_empty() && !body.ends_with('\n') {
            continue;
        }
        let body = body.trim();
        let prompt = pair.captures(body);
        if matches!(lang.as_ref(), "python" | "py") {
            input = Some((span, body));
            continue;
        }
        if lang.as_ref() != "text" {
            continue;
        }
        let output = prompt.as_ref().filter(|c| &c[1] == "Out");
        let line = starts.partition_point(|&start| start <= span.start);
        let Some((last, code)) =
            previous.filter(|(prev, _)| text[prev.end..span.start].trim().is_empty())
        else {
            if output.is_some() {
                result.review.push(line);
            }
            continue;
        };
        let source = pair.captures(code).filter(|c| &c[1] == "In");
        let paired = source.as_ref().zip(output).is_some_and(|(a, b)| {
            a[2] == b[2] && !code[a.get(0).unwrap().end()..].trim().is_empty()
        });
        let printed = code
            .lines()
            .last()
            .is_some_and(|s| pair.replace(s.trim(), "").starts_with("print("))
            && prompt.is_none()
            && body.lines().all(|l| {
                l.chars()
                    .all(|c| c.is_ascii_digit() || " ,.+-eE[]()".contains(c))
            });
        let context = |part: &str| explanation.is_match(part);
        let lead = text[..last.start]
            .trim_end()
            .lines()
            .next_back()
            .unwrap_or("");
        let next = text[span.end..].trim_start().lines().next().unwrap_or("");
        let protect = mixed.is_match(output.map_or(body, |m| &body[m.get(0).unwrap().end()..]))
            || context(lead)
            || context(next)
            || [
                "Traceback",
                "Error:",
                "![",
                "<img",
                "In [",
                ">>>",
                "~~~",
                "```",
            ]
            .iter()
            .any(|s| body.contains(*s));
        if body.is_empty() || ((paired || printed) && !protect) {
            let mut end = span.end;
            for _ in 0..2 {
                if text[end..].starts_with("\r\n") {
                    end += 2;
                } else if text[end..].starts_with('\n') {
                    end += 1;
                } else {
                    break;
                }
            }
            result.removed.push(span.start..end);
        } else if output.is_some() || source.is_some() {
            result.review.push(line);
        }
    }
    result
}

pub(super) fn remove(mut text: String, report: &mut Value) -> String {
    let output = classify(&text);
    let mut removed = Vec::new();
    for range in output.removed.into_iter().rev() {
        removed.push(json!({"startByte":range.start,"endByte":range.end}));
        text.replace_range(range, "");
    }
    removed.reverse();
    report["removedOutputs"] = json!(removed);
    text
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_remove_separate_verified_outputs() {
        let code = "~~~python\nIn [1]: x + 2\n~~~\n\n";
        let out = "~~~text\nOut [1]: 42\n~~~\n\n";
        let input = format!("{code}{out}Next exercise.");
        assert_eq!(
            remove(input.clone(), &mut json!({})),
            format!("{code}Next exercise.")
        );
        for protected in [
            input.replace("Next exercise.", "The output explains the sign."),
            input.replace("Out [1]", "Out [2]"),
            input.replace("Out [1]: 42", "NameError: x"),
            input.replace("Out [1]: 42", "literal example"),
            input.replace("Out [1]: 42", "Out [1]: 42\nIn [2]: print(x)"),
            input.replace("Out [1]: 42", "Out[1]: 42\nIn[2]: x"),
            input.replace("Out [1]: 42", "Out[1]: 42\nOut[2]: y"),
            input.replace("x + 2", ""),
            input.replace("~~~text", "~~~python"),
            input.replace("~~~text", "An explanation\n\n~~~text"),
        ] {
            assert_eq!(remove(protected.clone(), &mut json!({})), protected);
        }
        let blank = "~~~python\n\n~~~\n\n~~~text\n\n~~~\n";
        assert_eq!(remove(blank.into(), &mut json!({})), "~~~python\n\n~~~\n\n");
    }
}

#[test]
fn automatic_pass_respects_preservation_and_is_stable() {
    let book = "# Chapter 1\n\nA short demonstration of an interactive notebook example.\n\n```python\nIn [3]: 1 + 1\n```\n\n```text\nOut [3]: 2\n```\n\nTry another sum.";
    for remove_outputs in [true, false] {
        let opts = FixOptions {
            remove_outputs,
            ..Default::default()
        };
        let pass = |s| fix::checked_pass(s, &opts, None, None, None).unwrap().0;
        let result = pass(book);
        assert_eq!(result.contains("Out [3]"), !remove_outputs);
        assert!(result.contains("1 + 1"));
        assert_eq!(pass(&result), result);
    }
}
