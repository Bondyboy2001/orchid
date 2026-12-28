use super::*;
use proptest::prelude::*;

fn targets(n: &ParsedNote) -> Vec<(&str, LinkKind)> {
    n.links
        .iter()
        .map(|l| (l.target.as_str(), l.kind))
        .collect()
}

fn tags(n: &ParsedNote) -> Vec<&str> {
    n.tags.iter().map(|t| t.tag.as_str()).collect()
}

#[test]
fn wikilink_forms() {
    let n = parse("[[A]] [[B|Bee]] [[C#Head]] [[D#^blk|x]] ![[img.png]] [[#Local]]");
    assert_eq!(
        targets(&n),
        vec![
            ("A", LinkKind::Wiki),
            ("B", LinkKind::Wiki),
            ("C", LinkKind::Wiki),
            ("D", LinkKind::Wiki),
            ("img.png", LinkKind::Embed),
            ("", LinkKind::Wiki),
        ]
    );
}

#[test]
fn table_escaped_pipe_alias() {
    let n = parse("| a | [[Note\\|Alias]] |\n|---|---|\n");
    assert_eq!(n.links[0].target, "Note");
}

#[test]
fn target_span_points_at_target_text() {
    let text = "x [[ Folder/My Note#H|al]] y";
    let n = parse(text);
    assert_eq!(&text[n.links[0].target_span.clone()], "Folder/My Note");
}

#[test]
fn ignores_code_math_and_comments() {
    let text = "`[[a]] #t1`\n\n```\n[[b]] #t2\n```\n\n$[[c]] #t3$\n\n%% [[d]] #t4 %%\n\n    [[e]] #t5\n\n[[ok]] #ok";
    let n = parse(text);
    assert_eq!(targets(&n), vec![("ok", LinkKind::Wiki)]);
    assert_eq!(tags(&n), vec!["ok"]);
}

#[test]
fn unclosed_comment_hides_rest() {
    let n = parse("[[a]] %% [[b]]\n\n[[c]]");
    assert_eq!(targets(&n), vec![("a", LinkKind::Wiki)]);
}

#[test]
fn markdown_links() {
    let text =
        "[x](Other%20Note.md) [y](https://e.com) ![p](img/a%20b.png) [z](n.md#Sec) [w](#local)";
    let n = parse(text);
    assert_eq!(
        targets(&n),
        vec![
            ("Other Note.md", LinkKind::Markdown),
            ("img/a b.png", LinkKind::Embed),
            ("n.md", LinkKind::Markdown),
        ]
    );
    assert_eq!(&text[n.links[0].target_span.clone()], "Other%20Note.md");
    assert!(!n.links[0].is_wiki_syntax);
}

#[test]
fn angle_bracket_destinations_are_taken_whole() {
    let text = "[x](<My Note.md>) ![p](<img/a b.png> \"title\") [t](plain.md \"A title\")";
    let n = parse(text);
    assert_eq!(
        targets(&n),
        vec![
            ("My Note.md", LinkKind::Markdown),
            ("img/a b.png", LinkKind::Embed),
            ("plain.md", LinkKind::Markdown),
        ]
    );
    assert_eq!(&text[n.links[0].target_span.clone()], "My Note.md");
    assert_eq!(&text[n.links[1].target_span.clone()], "img/a b.png");
}

#[test]
fn markdown_link_span_stops_before_the_subpath() {
    let text = "[t](Note.md#Heading) [b](Note.md#^blk) [a](<My Note.md#Sec>) [c](C%23%20notes.md)";
    let n = parse(text);
    assert_eq!(
        targets(&n),
        vec![
            ("Note.md", LinkKind::Markdown),
            ("Note.md", LinkKind::Markdown),
            ("My Note.md", LinkKind::Markdown),
            ("C# notes.md", LinkKind::Markdown),
        ]
    );
    let spans: Vec<&str> = n
        .links
        .iter()
        .map(|l| &text[l.target_span.clone()])
        .collect();
    assert_eq!(
        spans,
        ["Note.md", "Note.md", "My Note.md", "C%23%20notes.md"]
    );
}

#[test]
fn tag_rules() {
    let n = parse("# Heading\n\n#a #b/c/ #2024 x#no #日本 (#paren) #with-dash_und");
    assert_eq!(tags(&n), vec!["a", "b/c", "日本", "with-dash_und"]);
    let n = parse("#re\u{301}sume\u{301} #cafe\u{301}/x");
    assert_eq!(tags(&n), vec!["re\u{301}sume\u{301}", "cafe\u{301}/x"]);
}

#[test]
fn heading_text_keeps_code_math_and_line_breaks() {
    let n = parse("# Use `x` and $y$ **now**\n\nTwo\nlines\n---\n");
    let texts: Vec<_> = n.headings.iter().map(|h| h.text.as_str()).collect();
    assert_eq!(texts, vec!["Use x and $y$ now", "Two lines"]);
    // Code in a heading is still not scanned for links and tags.
    let n = parse("# `[[not]] #nope`");
    assert!(n.links.is_empty() && n.tags.is_empty());
}

#[test]
fn headings_drop_a_trailing_block_id() {
    let n = parse("# Title ^h1\n\nPara text ^p-1\n\nmid ^not here\n\na^b\n\n## Two\n");
    let hs: Vec<_> = n
        .headings
        .iter()
        .map(|h| (h.level, h.text.as_str(), h.line))
        .collect();
    assert_eq!(hs, vec![(1, "Title", 0), (2, "Two", 8)]);
}

#[test]
fn frontmatter_feeds_aliases_tags_and_line_numbers() {
    let n = parse("---\naliases: [Al]\ntags: [fm]\n---\nline four [[X]] #body");
    assert_eq!(n.aliases, vec!["Al"]);
    assert_eq!(tags(&n), vec!["fm", "body"]);
    assert_eq!((n.links[0].line, n.links[0].col), (4, 10));
    assert_eq!(n.body_start, 33);
}

#[test]
fn broken_frontmatter_still_indexes_body() {
    let n = parse("---\na: [oops\n---\n[[X]]");
    assert!(n.aliases.is_empty() && n.tags.is_empty());
    assert_eq!(targets(&n), vec![("X", LinkKind::Wiki)]);
}

#[test]
fn malformed_links_are_ignored() {
    let n = parse("[[unclosed\n]] [[]] [[a\nb]] [[x [[y]]");
    assert_eq!(targets(&n), vec![("y", LinkKind::Wiki)]);
}

#[test]
fn crlf_line_endings_keep_line_numbers() {
    let n = parse("---\r\ntags: [a]\r\n---\r\none\r\ntwo [[X]] #t\r\n");
    assert_eq!((n.links[0].line, n.links[0].col), (4, 4));
    assert_eq!(tags(&n), vec!["a", "t"]);
}

#[test]
fn a_big_note_yields_every_link_and_tag() {
    // How long it takes is `adversarial_inputs_parse_in_linear_time`'s to guard.
    let line = "Some text with [[Link]] and #tag and `code [[no]]` here.\n";
    let n = parse(&line.repeat(10_000)); // ~580 KB
    assert_eq!(n.links.len(), 10_000);
    assert_eq!(n.tags.len(), 10_000);
}

#[test]
fn adversarial_inputs_parse_in_linear_time() {
    let cases = [
        (
            "unclosed links per line",
            "[[x and more text\n".repeat(110_000),
        ),
        ("only brackets", "[".repeat(500_000)),
        (
            "one long line of [[",
            format!("{}]]", "[[a ".repeat(500_000)),
        ),
        ("carets with trailing text", " ^a b".repeat(400_000)),
    ];
    for (name, text) in cases {
        let t = std::time::Instant::now();
        parse(&text);
        assert!(
            t.elapsed() < std::time::Duration::from_secs(30),
            "{name}: took {:?}",
            t.elapsed()
        );
    }
}

#[test]
fn fixtures_snapshot() {
    insta::glob!("../../tests/fixtures", "*.md", |path| {
        let text = std::fs::read_to_string(path).unwrap();
        insta::assert_yaml_snapshot!(parse(&text));
    });
}

proptest! {
    #[test]
    fn never_panics_and_spans_are_valid(text in "(\\PC|\n|\\[\\[|\\]\\]|#|\\^|%%|`|\\$|---\n){0,200}") {
        let n = parse(&text);
        for l in &n.links {
            prop_assert!(l.target_span.end <= text.len());
            prop_assert!(text.is_char_boundary(l.target_span.start));
            prop_assert!(text.is_char_boundary(l.target_span.end));
        }
    }
}

/// Headings for the shared fixtures (`tests/fixtures/outline.json`), which
/// the UI's live outline (`app/src/lib/state/outline.ts`) must match too.
/// `ORCHID_UPDATE_FIXTURES=1` rewrites the expectations from this parser.
#[test]
fn outline_fixtures() {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/outline.json");
    let mut cases: Vec<serde_json::Value> =
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let mut wrong = Vec::new();
    for case in &mut cases {
        let text = case["text"].as_str().unwrap();
        let got: Vec<serde_json::Value> = parse(text)
            .headings
            .iter()
            .map(|h| serde_json::json!([h.level, h.text, h.line]))
            .collect();
        let got = serde_json::Value::Array(got);
        if case.get("headings") != Some(&got) {
            wrong.push(format!("{}: got {got}", case["name"]));
            case["headings"] = got;
        }
    }
    if std::env::var_os("ORCHID_UPDATE_FIXTURES").is_some() {
        std::fs::write(path, serde_json::to_string_pretty(&cases).unwrap() + "\n").unwrap();
    } else {
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }
}

/// Link targets for the shared fixtures (`tests/fixtures/link-targets.json`),
/// which the UI's `splitLink` (`app/src/lib/state/resolver.ts`) must match too.
#[test]
fn link_target_fixtures() {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/fixtures/link-targets.json"
    );
    let cases: Vec<serde_json::Value> =
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    for case in &cases {
        let raw = case["raw"].as_str().unwrap();
        let got = split_target(raw, case["markdown"].as_bool().unwrap());
        let want = (
            case["file"].as_str().unwrap().to_string(),
            case["subpath"].as_str().unwrap().to_string(),
        );
        assert_eq!(got, want, "{raw:?}");
    }
}

#[test]
fn parse_for_index_captures_headings_with_code_math_links_and_fast_path_rules() {
    // Technical note triggering pulldown-cmark: headings must still be indexed.
    let tech = "# Intro\n\nSome `inline code` and $x^2$ and [link](other.md).\n\n## Details ^blk-1\n\n```rust\n// # not a heading\n```\n";
    let parsed = parse_for_index(tech);
    let titles: Vec<_> = parsed
        .headings
        .iter()
        .map(|h| (h.level, h.text.as_str()))
        .collect();
    assert_eq!(titles, vec![(1, "Intro"), (2, "Details")]);
    assert_eq!(parsed.headings, parse(tech).headings);

    // Prose-only fast path: trailing block ids and <=3-space indents match `parse`.
    let prose = "# Top ^h1\n\n   ## Indented ok\n";
    let parsed_prose = parse_for_index(prose);
    assert_eq!(parsed_prose.headings, parse(prose).headings);
    let prose_titles: Vec<_> = parsed_prose
        .headings
        .iter()
        .map(|h| (h.level, h.text.as_str()))
        .collect();
    assert_eq!(prose_titles, vec![(1, "Top"), (2, "Indented ok")]);
}
