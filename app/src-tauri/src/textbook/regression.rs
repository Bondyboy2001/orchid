use super::*;

#[test]
fn scoped_superscripts_preserve_literals_and_repeat_cleanly() {
    let input = r#"# Chapter 1

Words<sup>1</sup> and more<sup>1</sup>. [ABC<sup>1</sup>22]
    
`code<sup>1</sup>` and $math<sup>1</sup>$.

$$
math<sup>1</sup>
$$

```text
example<sup>1</sup>
```

![Image|560](img/p1.png)

---

<sup>1</sup>First note.

## 2. Next

More<sup>1</sup>.

<sup>1</sup> Second note.
"#;
    let (out, counts) = fix_markdown(input, &FixOptions::default());
    assert_eq!(counts.counts["convertedSupFootnotes"], 2, "{out}");
    assert!(out.contains("Words[^ch1-1] and more[^ch1-1]."));
    assert!(out.ends_with("# Footnotes\n\n[^ch1-1]: First note.\n\n[^ch2-1]: Second note.\n"));
    for span in [
        "[ABC<sup>1</sup>22]",
        "code<sup>1</sup>",
        "example<sup>1</sup>",
        "![Image|560](img/p1.png)",
    ] {
        assert!(out.contains(span));
    }
    assert_eq!(out.matches("math<sup>1</sup>").count(), 2);
    let (again, summary) = fix_markdown(&out, &FixOptions::default());
    assert_eq!(out, again);
    assert_eq!(summary.counts["groupedFootnotes"], 0);
    assert_eq!(summary.counts["convertedSupFootnotes"], 0);
}

#[test]
fn leave_ambiguous_footnotes_for_review() {
    let input = "# 3. Title\n\nWord<sup>1</sup> and word<sup>2</sup> and word<sup>3</sup>.\n\n<sup>1</sup>One.\n<sup>1</sup>Duplicate.\n\n<sup>2</sup>This note is cut off in the\n\n<sup>3</sup>Three.\n\n[^ch3-3]: Existing.\n";
    let (out, counts) = fix_markdown(input, &FixOptions::default());
    assert_eq!(counts.counts["convertedSupFootnotes"], 0);
    assert_eq!(out.matches("<sup>").count(), 7);
}

#[test]
fn audit_checks_footnote_contents_and_global_targets_in_ranges() {
    let input = "Text[^a] and missing[^b].\n\n[^a]: The size of the models has grown and these operations have become\n\n[^c]: Orphan.\n\n[^a]: Duplicate.\n";
    let audit = audit_markdown_range(input, None, None, None, None, None);
    assert_eq!(
        summarize_audit_report(&audit)["counts"]["structure.footnoteIssues"],
        4
    );
    let partial = audit_markdown_range(input, None, None, None, Some(1), Some(1));
    let problems = partial["structure"]["footnoteIssues"].as_array().unwrap();
    assert_eq!(problems.len(), 1);
    assert_eq!(problems[0]["label"], "b");
}

#[test]
fn interruptions_across_code_boxes_and_figures() {
    let input = "Consider two\n\n```python\nx = 1\n```\n\n**Box C.2.3:** *Example.* tensors here.\n\n**Box C.2.4:** *Example.*\n\nwhich is a dot product.\n\nSee the\n\n> [!figure] Figure 2\n> ![alt|560](img/p1.png)\n\nfollowing diagram.\n";
    let (out, _) = fix_markdown(input, &FixOptions::default());
    assert!(out.contains("*Example.*\n\nwhich is a dot product."));
    let before = audit_markdown_range(input, None, None, None, None, None);
    assert_eq!(
        before["structure"]["readingOrder"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert!(out.contains("See the following diagram."));
    let report = audit_markdown_range(&out, None, None, None, None, None);
    assert_eq!(
        report["structure"]["readingOrder"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        normalize_heading_key("Part I — Compass and needle"),
        normalize_heading_key("I Compass and needle")
    );
}

#[test]
fn cleanup_refuses_to_remove_an_image_with_the_contents() {
    let root = tempfile::tempdir().unwrap();
    let file = root.path().join("example.book.md");
    let input =
        "# Contents\n\n![Cover|480](cover.png)\n\n# Chapter 1\n\nText for the opening chapter.\n";
    std::fs::write(&file, input).unwrap();
    let _result = fix_note(root.path(), "example.book.md", &FixOptions::default(), None);
    let saved = std::fs::read_to_string(file).unwrap();
    assert!(saved.contains("![Cover|480](cover.png)"));
}

#[test]
fn first_prose_reference_places_entire_callouts_in_mention_order() {
    let input = r#"> [!figure] Figure 2.1
> ![alt|480](2.png)
>
> Panel.

# Figure 2.1

```text
Table 1 and Figure 2.1
```

See Table 1 and Figure 2.1. More text follows.

Other prose refers to Figure 2.1 again.

> [!table] Table 1
> Counts.
>
> | Value |
> | --- |
> | 2 |

> [!figure] Figure 2.10
> ![560](other.png)
"#;
    let inline = FixOptions {
        group_figures: false,
        ..FixOptions::default()
    };
    let (fixed, summary) = fix_markdown(input, &inline);
    assert_eq!(summary.counts["matchedCallouts"], 2);
    assert_eq!(summary.unmatched_callouts, ["Figure 2.10"]);
    assert!(fixed.contains("More text follows.\n\n> [!table] Table 1"));
    assert!(fixed.contains("> | 2 |\n\n> [!figure] Figure 2.1\n> ![alt|480](2.png)"));
    assert_eq!(protected_blocks(input), protected_blocks(&fixed));
    assert_eq!(fix_markdown(&fixed, &inline).0, fixed);
}

#[test]
fn recover_a_split_note_and_keep_intervening_prose() {
    let input = "# 2. Topic\n\nWe can<sup>1</sup> use the\n\n---\n\n<sup>1</sup>The practice of writing notes has become\n\nfollowing rule.\n\nAnother explanation.\n\n---\n\nless common.\n\nNext topic.\n";
    let (out, _) = fix_markdown(input, &FixOptions::default());
    assert!(out.contains("use the following rule."), "{out}");
    assert!(out.contains("[^ch2-1]: The practice of writing notes has become less common."));
}

#[test]
fn numbered_statements_and_multiline_tables_keep_their_content() {
    let input = "See Definition D.3.2 and Table T.1.\n\n### Definition D.3.2 (Size)\n\nThe size is:\n\n$$n=2$$\n\nCommentary follows.\n\n**Table T.1:** Values.\n\n<table>\n<thead><tr><th>Size</th></tr></thead>\n<tr><td>2</td></tr>\n</table>\n";
    let (out, _) = fix_markdown(input, &FixOptions::default());
    assert!(out.contains("Table T.1.\n\n> [!table] Table T.1"), "{out}");
    assert!(out.contains("> [!definition] **Definition D.3.2 (Size)**"));
    assert!(out.contains("> $$n=2$$\n\nCommentary follows."));
    assert!(!out.contains("<table>"));
    assert_eq!(
        audit_markdown_range(&out, None, None, None, None, None)["crossRefs"]["brokenBoxRefs"],
        json!([])
    );
}

#[test]
fn split_caption_and_unreferenced_figure_keep_original_image_markup() {
    let input = "Text.\n\n**Figure F.2.3:**  \nOne line  \nthen another.\n\n![Alt|560](p3.png)\n";
    let (out, summary) = fix_markdown(input, &FixOptions::default());
    assert!(
        out.contains("> [!figure] Figure F.2.3\n> ![Alt|560](p3.png)\n>\n> One line then another.")
    );
    assert_eq!(summary.unmatched_callouts, ["Figure F.2.3"]);
}
#[test]
fn ambiguous_and_code_only_references_do_not_relocate_callouts() {
    let input = "See Figure 1.\n\n`Figure 2`\n\nBetween.\n\n> [!figure] Figure 1\n> One.\n\n> [!figure] Figure 1\n> Another.\n\n> [!figure] Figure 2\n> Two.\n";
    let (out, summary) = fix_markdown(
        input,
        &FixOptions {
            group_figures: false,
            ..FixOptions::default()
        },
    );
    assert_eq!(summary.unmatched_callouts, ["Figure 1", "Figure 2"]);
    assert_eq!(out, input);
}

#[test]
fn notation_repairs_are_local_to_math_and_sections() {
    let input = r#"# Notation

A matrix $H \sim (t, c')$ and a tensor $X \sim (b,h,w)$.

$$P = \begin{bmatrix} 0 & 1 \\ 1 & 0 \end{bmatrix}$$

Given $\mathbf{X}$ and $\mathbf{\Lambda}$, apply $\Lambda^k$.

$$MHA(PX) = P \cdot MHA(X)$$

$\text{MHA}(X)$ and $\LambdaOther$.

`$H \sim (t, c')$` and MHA(X).

```text
$$MHA(X)$$
```

# Another chapter

A scalar $\Lambda$ and a column $Z = \begin{bmatrix} 1 \\ 2 \end{bmatrix}$.
"#;
    let (out, stats) = fix_markdown(input, &FixOptions::default());
    assert_eq!(stats.counts["notationFixes"], 0);
    assert_eq!(out, input);
    let disabled = FixOptions {
        fix_bold_math: false,
        ..Default::default()
    };
    assert!(fix_markdown(input, &disabled).0.contains("MHA(PX)"));
}

#[test]
fn url_fences_keep_the_destination_and_never_swallow_code() {
    let input = "See here:\n\n```\nhttps://example.org/demo/.\n```\n\n```text\nhttps://example.org/tagged\n```\n\n~~~\nhttps://example.org/multi\nnext\n~~~\n";
    let (out, summary) = fix_markdown(input, &FixOptions::default());
    assert_eq!(summary.counts["unwrappedUrlFences"], 1);
    assert!(out.contains("<https://example.org/demo/>."));
    assert!(preserves_blocks(input, &out, true));
    assert!(!preserves_blocks(
        input,
        &out.replace("demo/", "lost/"),
        true
    ));
    assert!(!preserves_blocks(
        input,
        &out.replace("next", "changed"),
        true
    ));
    assert!(!preserves_blocks(input, &out, false));
    assert_eq!(fix_markdown(&out, &FixOptions::default()).0, out);
}

#[test]
fn join_dimension_phrase_across_a_figure_only_when_the_clause_is_open() {
    let raw = "This is an\n\n> [!figure] Figure 1\n> ![560](p1.png)\n\n$n$ dimensional array.\n\nAn independent sentence.\n\n> [!figure] Figure 2\n> ![](p2.png)\n\n$x$ is a variable.\n";
    let (fixed, counts) = fix_markdown(
        raw,
        &FixOptions {
            group_figures: false,
            ..FixOptions::default()
        },
    );
    assert_eq!(counts.counts["rejoinedAcrossBlocks"], 1);
    assert!(fixed.starts_with("This is an $n$ dimensional array.\n\n> [!figure]"));
    assert!(fixed.ends_with("> ![](p2.png)\n\n$x$ is a variable.\n"));
    assert_eq!(protected_blocks(raw), protected_blocks(&fixed));
}

#[test]
fn keep_math_and_lists_with_their_introduction() {
    for content in [
        "$$x = y$$",
        "1. Alpha\n2. Beta",
        "- first\n- second",
        "```python\nx = 1\n```\n\n**Box C.2.1:** Example.",
    ] {
        let input = format!(
            "See Figure 2 for the steps:\n\n> [!figure] Figure 2\n> ![x|560](x.png)\n>\n> Results.\n\n{content}\n\nNext."
        );
        let inline = FixOptions {
            group_figures: false,
            ..FixOptions::default()
        };
        let (fixed, _) = fix_markdown(&input, &inline);
        assert!(
            fixed.contains(&format!("steps:\n\n{content}\n\n> [!figure]")),
            "{fixed}"
        );
        assert_eq!(fix_markdown(&fixed, &inline).0, fixed);
    }
}

#[test]
fn margin_labels_and_math_led_continuations() {
    let input = "A way of\n\n![560](m.png)\n\nImportant\n\ncomputing it.\n\nThe parameters are $W$ and\n\n![](p.png)\n\n$b$ together.\n";
    let (fixed, _) = fix_markdown(input, &FixOptions::default());
    assert!(fixed.contains("A way of computing it."));
    assert!(fixed.contains("$W$ and $b$ together."));
    assert_eq!(protected_blocks(&fixed), protected_blocks(input));
    assert_eq!(fix_markdown(&fixed, &FixOptions::default()).0, fixed);
}

#[test]
fn review_signals_respect_ranges_and_fences() {
    let text = "$$a+b$$\nThe red term is $a$.\n\n> [!figure] Figure 2\n> ![](x.png)\n\n> [!table] Table 1\n> Source. **Figure 1:** detail.\n\n```\nThe red term\n```";
    let report = audit_markdown_range(text, None, None, None, None, None);
    assert_eq!(
        report["structure"]["captionIssues"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(
        report["equations"]["fidelityReview"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let part = audit_markdown_range(text, None, None, None, Some(4), Some(6));
    assert_eq!(part["equations"]["fidelityReview"], json!([]));
    assert_eq!(
        part["structure"]["captionIssues"].as_array().unwrap().len(),
        1
    );
}

#[test]
fn reproduced_source_caption_stays_separate() {
    let raw = "# **Figure F.2.2:**\n\nThe main caption.\n\n*Reproduced from*\n\n*[Ref].*\n\n![alt|560](p.png)\n\nFigure 1. Detail in Figure 4.\n";
    let (out, _) = fix_markdown(raw, &FixOptions::default());
    assert!(
        out.contains(
            "*Reproduced from [Ref].*\n>\n> **Reproduced caption** — Figure 1. Detail in Figure 4."
        ),
        "{out}"
    );
    assert_eq!(fix_markdown(&out, &FixOptions::default()).0, out);
    let audit = audit_markdown_range(&out, None, None, None, None, None);
    assert_eq!(audit["crossRefs"]["brokenFigureRefs"], json!([]));
    assert_eq!(audit["structure"]["captionIssues"], json!([]));
}

#[test]
fn displaced_code_does_not_split_equation_setup() {
    let raw = "Consider the\n\n```python\nx = 1\n```\n\n**Box C.1.1:** Example.\n\ncase in Figure 1:\n\n$$x=y$$\n\n> [!figure] Figure 1\n> Example.\n";
    let inline = FixOptions {
        group_figures: false,
        ..FixOptions::default()
    };
    let (out, _) = fix_markdown(raw, &inline);
    assert!(
        out.contains("Consider the case in Figure 1:\n\n$$x=y$$\n\n> [!figure]"),
        "{out}"
    );
    assert_eq!(fix_markdown(&out, &inline).0, out);
}

#[test]
fn keep_explanation_after_math_and_uncited_floats_local() {
    for lead in ["See Figure 2 for the steps:", "Here are the steps:"] {
        let input = format!(
            "{lead}\n\n> [!figure] Figure 2\n> Caption.\n\n$$a=b$$\n\nwhere we define:\n\n$$b=c$$\n\nNext."
        );
        let inline = FixOptions {
            group_figures: false,
            ..FixOptions::default()
        };
        let (out, _) = fix_markdown(&input, &inline);
        assert!(
            out.contains("$$a=b$$\n\nwhere we define:\n\n$$b=c$$\n\n> [!figure]"),
            "{out}"
        );
        assert_eq!(fix_markdown(&out, &inline).0, out);
    }
}

#[test]
fn repeated_html_cells_are_not_running_headers() {
    let row = "<tr>\n<td>Intercept</td>\n<td>0.00</td>\n</tr>\n";
    let input = format!(
        "<table border=\"1\">\n<thead>\n<tr><th>Name</th><th>Value</th></tr>\n</thead>\n<tbody>\n{}</tbody>\n</table>\n\n**TABLE 3.1.** Example.\n",
        row.repeat(6)
    );
    let (fixed, summary) = fix_markdown(&input, &FixOptions::default());
    assert_eq!(summary.counts["strippedHeaders"], 0);
    assert_eq!(fixed.matches("Intercept").count(), 6);
    assert_eq!(fixed.matches("0.00").count(), 6);
    assert!(fixed.contains("> [!table] Table 3.1"), "{fixed}");
}

#[test]
fn consecutive_table_captions_stay_with_their_values() {
    let input = "<table><tr><th>P&gt;|t|</th></tr><tr><td>0.01</td></tr></table>\n\n**TABLE 3.4.** Coefficients.\n\n| Value |\n| --- |\n| 1.00 |\n\n**TABLE 3.5.** Correlations.\n";
    let (out, _) = fix_markdown(input, &FixOptions::default());
    let (a, b) = out.split_once("> [!table] Table 3.5").unwrap();
    assert!(a.contains("Coefficients.") && a.contains("0.01") && a.contains("&#124;t&#124;"));
    assert!(b.contains("Correlations.") && b.contains("1.00"));
    assert_eq!(fix_markdown(&out, &FixOptions::default()).0, out);
}

#[test]
fn chapter_from_pdf_requires_matching_page_and_subsection() {
    let outline = [crate::pdf_kit::PdfOutlineEntry {
        level: 1,
        text: "7 Regression".into(),
        page: Some(301),
    }];
    let raw = "![](img/p301-fig1.png)\n\n## Regression\n\nBody.\n\n## 7.1 Models\n";
    let (fixed, _) = fix_markdown_with_outline(raw, &FixOptions::default(), Some(&outline));
    assert!(fixed.starts_with("# 7. Regression\n\n![]"), "{fixed}");
    assert_eq!(
        fix_markdown_with_outline(&fixed, &FixOptions::default(), Some(&outline)).0,
        fixed
    );
    let other = raw.replace("7.1", "8.1");
    assert!(
        !fix_markdown_with_outline(&other, &FixOptions::default(), Some(&outline))
            .0
            .contains("7. Regression")
    );
}

#[test]
fn transcribed_table_with_trailing_figure_caption_keeps_data() {
    let input = "| A | B |\n| --- | --- |\n| cat | dog |\n\n**FIGURE 10.10.** Predictions.\n";
    let (fixed, _) = fix_markdown(input, &FixOptions::default());
    assert!(fixed.contains("> [!figure] Figure 10.10"));
    assert!(fixed.contains("> | cat | dog |"));
    assert!(fixed.contains("> Predictions."));
    assert_eq!(fix_markdown(&fixed, &FixOptions::default()).0, fixed);
}

#[test]
fn chapters_groups_and_equation_placement() {
    let input = "# 1\n\n## Introduction\n\nSee Figures 6.7, 8.3, and 12.14. A model of the form\n\n> [!figure] Figure 6.7\n> Caption.\n\n$$\ny = x\n$$\n\nwhere x is known.\n\n`Figures 2.1 and 2.2`\n";
    let (fixed, _) = fix_markdown(input, &FixOptions::default());
    assert!(fixed.starts_with("# 1. Introduction"), "{fixed}");
    assert!(fixed.contains("Figure 6.7, Figure 8.3, and Figure 12.14."));
    assert!(fixed.contains("`Figures 2.1 and 2.2`"));
    assert!(
        fixed.find("where x").unwrap() < fixed.find("[!figure]").unwrap(),
        "{fixed}"
    );
    assert_eq!(fix_markdown(&fixed, &FixOptions::default()).0, fixed);
}

#[test]
fn merged_superscripts_need_two_distinct_definitions() {
    let s =
        "# 3. Model\n\nA solution.<sup>56</sup>\n\n<sup>5</sup> First.\n\n<sup>6</sup> Second.\n";
    let (fixed, _) = fix_markdown(s, &FixOptions::default());
    assert!(fixed.contains("solution.[^ch3-5][^ch3-6]"), "{fixed}");
    let incomplete = s.split("<sup>6").next().unwrap();
    assert!(
        fix_markdown(incomplete, &FixOptions::default())
            .0
            .contains("<sup>56</sup>")
    );
}

#[test]
fn recover_split_word_around_margin_and_figure() {
    let mut lines="The ROC curve is sum-\n\nROC curve\n\n> [!figure] Figure 4.8\n> Plot.\n\nmarized over all possible thresholds here.".lines().map(String::from).collect::<Vec<_>>();
    assert_eq!(layout::split_across_figure(&mut lines, ""), 0);
    assert_eq!(
        layout::split_across_figure(
            &mut lines,
            "curve is sum-\nPlot.\nmarized over all possible thresholds here."
        ),
        1
    );
    assert_eq!(lines[0], "*ROC curve*");
    assert!(lines[2].contains("is summarized over"));
    assert_eq!(lines[4], "> [!figure] Figure 4.8");
}

#[test]
fn outline_uses_section_ids_for_reused_titles() {
    let outline = [
        ("2.1 Models", 2),
        ("2.3.1 Models", 3),
        ("2.3 Lab", 2),
        ("2.3.2 Rate λ", 3),
    ]
    .map(|(text, level)| crate::pdf_kit::PdfOutlineEntry {
        text: text.into(),
        level,
        page: None,
    });
    let input = "# 2. Test\n\n### 2.1 Models\n\n# ---\n\n## 2.3 Lab\n\n## 2.3.1 Models\n\n# **Algorithm 1** Example\n\n### 2.3.2 Rate $\\lambda$\n";
    let (fixed, _) = fix_markdown_with_outline(input, &FixOptions::default(), Some(&outline));
    assert!(fixed.contains("## 2.1 Models") && fixed.contains("### 2.3.1 Models"));
    assert!(fixed.contains("#### **Algorithm 1**") && !fixed.contains("# ---"));
    let (report, _) = audit::audit_pdf_outline(&fixed, &outline, &|_| true);
    assert_eq!(report["levelMismatches"], json!([]));
    assert_eq!(report["missingInNote"], json!([]));
    assert_eq!(
        fix_markdown_with_outline(&fixed, &FixOptions::default(), Some(&outline)).0,
        fixed
    );
}

#[test]
fn notebook_inputs_outputs_and_unknowns_remain_distinct() {
    let input = "```\nIn [1]: import numpy as np\n```\n\n```\nIn [2]: np.array([1])\n```\n\n```\nOut[2]: array([1])\n```\n\n```\nunknown snippet\n```\n";
    let (fixed, _) = fix_markdown(input, &FixOptions::default());
    assert_eq!(fixed.matches("```python").count(), 2);
    assert!(fixed.contains("```text\nOut[2]"));
    assert!(fixed.contains("```\nunknown snippet"));
    assert!(preserves_blocks(input, &fixed, true));
    let raw = "```\nunknown\n```\n\n".repeat(63);
    let report = audit_markdown_range(&raw, None, None, None, None, None);
    assert_eq!(report["structure"]["untaggedCodeBlockCount"], 63);
    assert_eq!(
        report["structure"]["untaggedCodeBlocks"]
            .as_array()
            .unwrap()
            .len(),
        63
    );
    assert_eq!(queue::build(&raw, &report, &json!({})).len(), 63);
}

#[test]
fn table_number_repair_requires_caption_evidence() {
    let mut lines = vec![
        "### 8.2.3 Factors".into(),
        "The factor loadings are in Table 8.2.3.".to_owned(),
        "".into(),
        "> [!table] Table 8.3".into(),
        "> Factor loading vectors.".into(),
    ];
    let mut ambiguous = lines.clone();
    ambiguous.push("> [!table] Table 8.2.3".into());
    assert!(layout::table_references(&mut ambiguous).is_empty());
    assert_eq!(layout::table_references(&mut lines).len(), 1);
    assert_eq!(lines[1], "The factor loadings are in Table 8.3.");
    lines[1] = "Refer to Table 8.2.3.".into();
    assert!(layout::table_references(&mut lines).is_empty());
}

#[test]
fn notebook_capture_and_table_output_need_context() {
    let lines = ["| a | b | c |", "", ""];
    let classify = |s| notebook::language(s, true, &lines, 1, 2);
    assert_eq!(
        classify("In [2]: %%capture\nx = np.arange(8)"),
        Some("python")
    );
    assert_eq!(classify("In [3]: %%bash\nx=2"), None);
    assert_eq!(classify("4 2.5 3.7e-01"), Some("text"));
    assert_eq!(classify("4 2.5"), None);
}

#[test]
fn grouped_note_exposes_numeric_table_continuation_before_tagging() {
    let input = "# 3. Lab\n\n```\nIn [1]: import numpy as np\n```\n\n```\nIn [2]: np.array([1])\n```\n\nThe result.<sup>1</sup>\n\n| A | B | C |\n| --- | --- | --- |\n| 1 | 2 | 3 |\n\n<sup>1</sup> Explanation.\n\n```\n4 5 6\n```\n";
    let (fixed, _) = fix_markdown(input, &FixOptions::default());
    assert!(fixed.contains("```text\n4 5 6"), "{fixed}");
    assert_eq!(fixed, fix_markdown(&fixed, &FixOptions::default()).0);
}

#[test]
fn mixed_tex_and_html_powers_remain_exponents() {
    let text = "# Chapter 3\n\n> | speed<sup>2</sup> | 10 |\n\n\x60speed\x60$^{2}$, \x60speed\x60$^{3}$ and \x60speed\x60$^{4}$.\n\nReal note<sup>2</sup>.";
    let index = footnotes::index(text);
    assert_eq!(index.superscripts["ch3-2"].len(), 1);
    assert_eq!(index.superscripts["ch3-2"][0].line, 7);
}

#[test]
fn long_exercises_are_not_isolated_notes() {
    let text = "# Chapter 5\n\n18. Find the speed.\n\nExplain the result.\n\n19. In this exercise, estimate the distance.\n\nExplain the units.\n\n## Background\n\n20. See the original source for details.\n";
    let report = audit_markdown_range(text, None, None, None, None, None);
    let notes = report["structure"]["detachedFootnotes"].as_array().unwrap();
    assert_eq!(notes.len(), 1);
    assert_eq!(notes[0]["line"], 13);
}

#[test]
fn raw_image_attributes_and_linked_html_figures_survive() {
    let input = "# Chapter 3\n\nA longer paragraph about reflection and refraction.\n\n<figure id=\"r\">\n<img alt=\"a > b\" data-tex=\"x\n + y\" src=\"lens.svg\" />\n<figcaption>Fig. 7.</figcaption>\n</figure>\n\nSee [Fig. 7](#r) for details. Compare Figures 7 and 8.\n";
    let (result, _) = fix::checked_pass(input, &FixOptions::default(), None, None, None).unwrap();
    assert!(result.contains("data-tex=\"x\n + y\""));
    assert!(result.contains("[Fig. 7](#r)"));
    assert!(result.contains("Figures 7 and 8"));
}

#[test]
fn display_inside_statement_stays_together() {
    let s = "**Lemma 7.3**\n\n$$\\begin{aligned}\na &= b + c \\\\\nd &= e.\n\\end{aligned}$$\n\nA second calculation follows.\n\n$$a+b=c$$\n";
    let (fixed, _) = fix_markdown(s, &FixOptions::default());
    assert!(fixed.contains("> \\end{aligned}$$"));
    assert_eq!(fix_markdown(&fixed, &FixOptions::default()).0, fixed);
    assert!(guard::preserve(s, &fixed).is_ok());
    assert!(guard::preserve(s, &fixed.replace("b + c", "b - c")).is_err());
}

#[test]
fn adjacent_panels_and_tables_keep_their_own_captions() {
    let s = "| Item | Rate |\n| --- | --- |\n| A | 5 |\n\nFigure 2.2: Tabulated measurements.\n\n![](art/p17-fig3.png)\n\nFigure 2.3: Photograph.\n";
    let (fixed, _) = fix_markdown(s, &FixOptions::default());
    assert_eq!(fixed.matches("[!figure]").count(), 2);
    assert_eq!(fix_markdown(&fixed, &FixOptions::default()).0, fixed);
    let s = "| Species | Age | Weight |\n| --- | --- | --- |\n| Bee | 4 | 1 |\n\n| Species | Age | Length |\n| --- | --- | --- |\n| Bee | 5 | 2 |\n\nTable 7: Two samples.\n";
    let (fixed, _) = fix_markdown(s, &FixOptions::default());
    assert!(fixed.contains("> | Bee | 4 | 1 |") && fixed.contains("> | Bee | 5 | 2 |"));
    assert_eq!(fix_markdown(&fixed, &FixOptions::default()).0, fixed);
    let independent = s.replace("Age | Length", "City | Country");
    assert!(
        !fix_markdown(&independent, &FixOptions::default())
            .0
            .contains("> | Bee | 4 | 1 |")
    );
}

#[test]
fn group_same_page_labels_but_not_unrelated_sections() {
    let s = "### Left coast\n\nRate: 10%\n\n![](img/p19-fig1.png)\n\n### Right coast\n\nRate: 12%\n\n![](img/p19-fig2.png)\n\nFigure 3.2: Coastlines.";
    let (result, _) = fix_markdown(s, &FixOptions::default());
    assert!(result.contains("> Left coast") && result.contains("> Right coast"));
    assert!(preserves_blocks(s, &result, true));
    let other = s.replace("p19-fig2", "p20-fig2");
    assert!(
        !fix_markdown(&other, &FixOptions::default())
            .0
            .contains("> Left coast")
    );
}

#[test]
fn module_imports_and_literal_table_operators() {
    for body in [
        "import { query } from 'client';",
        "import tool from \"./module.js\";",
        "import 'style';",
    ] {
        assert_eq!(review::infer(body), Some("javascript"));
        assert_ne!(detect_code_language(body), Some("python"));
    }
    assert_eq!(detect_code_language("import time"), Some("python"));
    let s = "<table><tr><th>Bound</th></tr><tr><td>$|x| &lt; a$</td></tr><tr><td>p | q</td></tr></table>";
    let (fixed, _) = fix_markdown(s, &FixOptions::default());
    assert!(
        fixed.contains(r"\vert x\vert  \lt ") || fixed.contains(r"\vert x\vert \lt "),
        "{fixed}"
    );
    assert!(fixed.contains("&#124;"));
}

#[test]
fn join_braces_only_when_printed_and_parseable() {
    let a = "fn make_result(input: i32) -> i32 {\n    let output = input + 4;\n    let result = output * 2;";
    let b = "    result\n}";
    let note = format!("```rust\n{a}\n}}\n```\n\n```\n{b}\n```\n");
    let pdf = format!("{a}\n12\x0cChapter\n{b}");
    let (fixed, rows) = review::listing_continuations(&note, &pdf);
    assert_eq!(rows.len(), 1);
    assert_eq!(fixed, format!("```rust\n{a}\n{b}\n```\n"));
    for wrong in [
        pdf.replace("output *", "output +"),
        pdf.replace("12", "}"),
        format!("{pdf}\x0c{pdf}"),
    ] {
        assert_eq!(review::listing_continuations(&note, &wrong).0, note);
    }
    let bad = note.replace("    result\n", "    result +\n");
    assert_eq!(
        review::listing_continuations(&bad, &pdf.replace("    result\n", "    result +\n")).0,
        bad
    );
}

#[test]
fn source_confirmed_footers_require_both_page_edges() {
    let a = "A reading passage ends after a few words in the middle of the";
    let b = "discussion about seasonal temperature changes in coastal cities.";
    let note = format!("{a}\n\n---\n\n7. [example.org](https://example.org)\n\n{b}");
    let pdf = format!("{a}\n7. example.org\x0cChapter 8\n{b}");
    let run = |pdf: &str| quality::inspect(&note, &PdfText::new(pdf), &FixOptions::default()).0;
    assert!(run(&pdf).starts_with(&format!("{a} {b}")));
    assert_eq!(run(&pdf.replace("discussion", "conclusion")), note);
    assert_eq!(run(&format!("{pdf}\x0c{pdf}")), note);
}

#[test]
fn symbols_and_listing_checks_are_advisory() {
    let note = "$$E[|g(x+sv)|]=a \\tag{8.5}$$\n\n```javascript\nconst value = settings.read('theme');\n```\n";
    let pdf = "E[g(x+sν)]=a      (8.5)\nconst values = settings.read('theme');";
    let (output, report) = quality::inspect(note, &PdfText::new(pdf), &FixOptions::default());
    assert_eq!(output, note);
    let q = report["native"]["review"].to_string();
    assert!(
        q.contains("Greek") && q.contains("absolute-value") && q.contains("listing"),
        "{q}"
    );
}

#[test]
fn wrapped_panel_labels_are_stable() {
    let input = "![](art/p99-fig1.png)\n\n*An unusually long  \nlabel*\n\nFigure 9.1: A chart.\n";
    let (first, _) = fix_markdown(input, &FixOptions::default());
    assert!(first.contains("[!figure]"));
    assert_eq!(fix_markdown(&first, &FixOptions::default()).0, first);
}

#[test]
fn powers_and_notes_can_share_the_same_number() {
    let raw = "# Chapter 8\n\nArea (cm<sup>2</sup>) and x<sup>2</sup>. Source<sup>2</sup>.\n\n<sup>2</sup> Survey notes.\n";
    let (out, _) = fix_markdown(raw, &FixOptions::default());
    assert!(
        out.contains("cm<sup>2</sup>") && out.contains("x<sup>2</sup>"),
        "{out}"
    );
    assert!(out.contains("Source[^ch8-2]"));
    assert!(guard::preserve(raw, &out.replace("cm<sup>2</sup>", "cm[^ch8-2]")).is_err());
}

#[test]
fn outline_disambiguates_nested_titles_and_scopes_tags() {
    let entries = [
        (2, "Oceans"),
        (3, "Tides"),
        (4, "Tides"),
        (3, "Limits of the model"),
    ]
    .map(|(level, text)| crate::pdf_kit::PdfOutlineEntry {
        level,
        text: text.into(),
        page: Some(42),
    });
    let raw = "# Part IV\n\n# Chapter 8\n\n## Oceans\n\n## 8.1 Tides\n\n## 8.1.1 Tides\n\n## 8.2 Limits of the model $f(x)$\n\n$$\\begin{aligned}a&=b \\quad (8.7) \\end{aligned}$$\n\nSee equation (8.7).\n";
    let run = |s| fix_markdown_with_outline(s, &FixOptions::default(), Some(&entries)).0;
    let out = run(raw);
    for part in [
        "## Chapter 8 — Oceans",
        "### 8.1 Tides",
        "#### 8.1.1 Tides",
        "### 8.2 Limits",
        r"\end{aligned} \tag{8.7}\label{eq:ch8-8.7}",
        r"\eqref{eq:ch8-8.7}",
    ] {
        assert!(out.contains(part), "{out}");
    }
    assert_eq!(run(&out), out);
    guard::check_semantics(raw, &out).unwrap();
    assert!(guard::check_semantics(raw, &out.replace("ch8-", "ch7-")).is_err());
    assert!(guard::check_semantics(raw, &out.replace("8.7", "8.9")).is_err());
    assert!(guard::check_semantics(raw, &out.replace("Chapter 8", "Chapter 7")).is_err());
}

#[test]
fn audit_distinguishes_foreign_figures_and_postfix_currency() {
    let raw = "Cost (500$s) and $x + 2$.\n\nFigure 4 of West et al. [2019] and Figure 9 in this chapter.\n\nUnfinished $z + 2\n";
    let report = audit_markdown_range(raw, None, None, None, None, None);
    assert_eq!(
        report["crossRefs"]["brokenFigureRefs"],
        json!([{"line":3,"figure":"Figure 9"}])
    );
    assert_eq!(
        report["equations"]["unmatchedInlineMath"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(report["equations"]["unmatchedInlineMath"][0]["line"], 5);
}

#[test]
fn standalone_exported_figures_keep_location_and_skip_icons() {
    let dir = tempfile::tempdir().unwrap();
    let folder = dir.path().join("assets");
    std::fs::create_dir(&folder).unwrap();
    for (name, w, h) in [("p42-fig1.png", 600u32, 360u32), ("p42-fig2.png", 90, 90)] {
        let mut data = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec();
        data.extend(w.to_be_bytes());
        data.extend(h.to_be_bytes());
        std::fs::write(folder.join(name), data).unwrap();
    }
    let raw =
        "A view:\n\n![Map|480](assets/p42-fig1.png)\n\nMore text.\n\n![](assets/p42-fig2.png)\n";
    let run = |s| {
        fix::fix_markdown_with_context(
            s,
            &FixOptions {
                group_figures: false,
                ..FixOptions::default()
            },
            None,
            Some(dir.path()),
            None,
        )
        .0
    };
    let out = run(raw);
    assert_eq!(out, raw.replace("![Map", "> [!figure]\n> ![Map"));
    assert_eq!(run(&out), out);
}

#[test]
fn numeric_steps_do_not_reset_explicit_nested_chapters() {
    let raw = "# Part III — Maps\n\n## Chapter 12 — Charts\n\n### 12.5 Routes\n\n## 3. Draw the curve\n\n$$y=x \\quad (12.9)$$\n\nSource<sup>4</sup>.\n\n<sup>4</sup> Chart legend.\n";
    let (out, _) = fix_markdown(raw, &FixOptions::default());
    assert!(out.contains(r"\label{eq:ch12-12.9}"), "{out}");
    assert!(out.contains("Source[^ch12-4]"), "{out}");
    let audit = audit_markdown_range(&out, None, None, None, None, None);
    assert!(
        !audit::chapter_review(&audit, &json!({}))
            .iter()
            .any(|v| v["title"] == "3. Draw the curve")
    );
}

#[test]
fn caption_audit_distinguishes_illustrations_from_missing_captions() {
    let raw = "> [!figure]\n> ![](scene.png)\n\n> [!figure] Figure 7\n> ![](chart.png)\n\n> [!figure]\n\n> [!table]\n> | Data |";
    let issues = fidelity::captions(&iter_unfenced_lines(raw), &|_| true);
    assert_eq!(
        issues
            .iter()
            .map(|i| i["line"].as_u64().unwrap())
            .collect::<Vec<_>>(),
        vec![4, 7, 9]
    );
}

#[test]
fn a_display_inside_a_note_stays_in_the_note_after_a_repeat_pass() {
    let raw = "# Chapter 9\n\nSome results.[^ch9-4]\n\n[^ch9-4]: Under the alternative convention we obtain\n    $$z=x \\tag{9.4}\\label{eq:ch9-9.4}$$\n    This is the final sentence of the note.\n\nThe text resumes here.\n";
    let run = |s| fix_markdown(s, &FixOptions::default()).0;
    let out = run(raw);
    assert_eq!(out, raw);
    assert_eq!(run(&out), out);
}

#[test]
fn merged_notes_after_parentheses_require_both_definitions() {
    let raw = "# Chapter 9\n\nA result (under the usual assumptions)<sup>34</sup>\n\n<sup>3</sup>First explanation.\n\n<sup>4</sup>Second explanation.\n";
    let run = |s| fix_markdown(s, &FixOptions::default()).0;
    assert!(run(raw).contains(")[^ch9-3][^ch9-4]"));
    assert!(run(raw.split("<sup>4").next().unwrap()).contains("<sup>34</sup>"));
}

#[test]
fn trailing_space_does_not_detach_introduced_fence() {
    for fence in ["~~~", "```"] {
        let input = format!(
            "| A | B |\n|---|---|\n| q | r |\n\nTable 3.4: Values\n\nUse Table 3.4 as follows:  \n\n{fence}\nrun()\n{fence}\n"
        );
        let opts = FixOptions::default();
        let out = fix_markdown(&input, &opts).0;
        assert!(
            out.find("run()").unwrap() < out.find("[!table]").unwrap(),
            "{out}"
        );
        assert_eq!(fix_markdown(&out, &opts).0, out);
    }
}

#[test]
fn formatted_section_titles_match_only_with_correct_words() {
    let entries = ["4.8. Aerodynamics", "4.9. Controls", "5.1. Stability"].map(|text| {
        crate::pdf_kit::PdfOutlineEntry {
            text: text.into(),
            level: 2,
            page: None,
        }
    });
    let note = "## **4.8 Aerodynamics**\n\n### __4.9__ Controls\n\n## **5.1 Steering**";
    let (audit, lines) = audit::audit_pdf_outline(note, &entries, &|_| true);
    assert_eq!(lines, vec![3]);
    assert_eq!(audit["missingInNote"].as_array().unwrap().len(), 1);
    assert_eq!(audit["missingInNote"][0]["text"], "5.1. Stability");
}

#[test]
fn parser_validates_distinctive_language_signals() {
    for (s, lang) in [
        ("System.err.println(rate);", "java"),
        ("import java.time.Instant;", "java"),
        ("func scale(n int) int { return n * 2 }", "go"),
        ("std::cout << value;", "cpp"),
    ] {
        assert_eq!(review::infer(s), Some(lang), "{s}");
    }
    assert_eq!(
        detect_code_language("if (a) {\n return b;\n} else {\n return c;\n}"),
        None
    );
    for text in [
        "System.out.println(",
        "x = 7;",
        "Use System.out.println here.",
    ] {
        assert_eq!(review::infer(text), None);
    }
}

#[test]
fn split_listing_tables_need_source_review() {
    for (table, count) in [
        ("|`long `|`a = 1;`|\n|---|---|\n|`ret`|`urn a;`|", 1),
        ("|Code|Example|\n|---|---|\n|`x`|`x++;`|", 0),
        ("|`x++;`|`y++;`|\n|---|---|\n|`x--;`|`y--;`|", 0),
    ] {
        let audit = audit_markdown_range(table, None, None, None, None, None);
        assert_eq!(
            audit["structure"]["splitCodeTables"]
                .as_array()
                .unwrap()
                .len(),
            count
        );
    }
}

#[test]
fn ambiguous_declarations_use_local_language_evidence_only() {
    let input = "## Streams\n\n```\nSystem.out.println(sum);\n```\n\n```\nString name = value;\n```\n\n## Other\n\n```\nString name = value;\n```\n";
    let out = fix_markdown(input, &FixOptions::default()).0;
    assert_eq!(out.matches("```java").count(), 2, "{out}");
    assert!(out.ends_with("```\nString name = value;\n```\n"));
}

#[test]
fn unclosed_listing_is_reviewable_without_a_following_line() {
    let note = "```\npublic class Model {";
    let audit = audit_markdown_range(note, None, None, None, None, None);
    assert_eq!(audit["structure"]["untaggedCodeBlockCount"], 1);
}

#[test]
fn printed_equation_ids_require_real_display_context() {
    let raw = r"$$a = b \quad (8.4)$$
$$x = y \qquad (\text{R.5})$$
$$\begin{aligned} u &= v \quad (9.3) \\ &= z \end{aligned}$$
Prose mentions (4.5).";
    let pdf = "a = b    (8.4)\nx = y    (R.5)\nu = v    (9.3)\nm = n    (4.5)";
    let (_, review) = review::analyze(raw, pdf, true);
    assert_eq!(review["equations"]["aligned"], 3);
    assert_eq!(review["review"].as_array().unwrap().len(), 1);
    assert!(
        review["review"][0]["message"]
            .as_str()
            .unwrap()
            .contains("4.5")
    );
}

#[test]
fn repeated_section_titles_and_inserted_margin_headings_keep_equation_owner() {
    let entries = [("Rates", 2), ("Rates", 1), ("Bonds", 2)].map(|(text, level)| {
        crate::pdf_kit::PdfOutlineEntry {
            text: text.into(),
            level,
            page: None,
        }
    });
    let raw = "## Chapter 7\n\n# Rates\n\n### 7.3 Bonds\n\n# Problem 7.8\n\n#### 7.3.1 Yield\n\n$$r = 1 \\quad (7.5)$$\n";
    let run = |s| fix_markdown_with_outline(s, &FixOptions::default(), Some(&entries)).0;
    let out = run(raw);
    assert!(
        out.contains("# Chapter 7 — Rates") && out.contains("eq:ch7-7.5"),
        "{out}"
    );
    assert!(out.contains("\n### 7.3.1 Yield"));
    assert_eq!(run(&out), out);
}

#[test]
fn repeated_hard_break_notes_are_preserved() {
    let raw = "Appendix Z.8  \nReference value\n\n".repeat(6);
    let out = fix_markdown(&raw, &FixOptions::default()).0;
    assert_eq!(out.matches("Reference value").count(), 6);
    assert_eq!(out.matches("Appendix Z.8").count(), 6);
}

#[test]
fn adjacent_figures_have_distinct_caption_owners() {
    for raw in [
        "**Figure 8.2** Fox\n\n![](img/p8-fig1.png)\n\n![](img/p9-fig1.png)\n\n**Figure 8.3** Owl\n",
        "**Figure 8.2** Fox\n\n![](img/p8-fig1.png)\n\n**Figure 8.3** Owl\n\n![](img/p9-fig1.png)\n",
    ] {
        let out = fix_markdown(raw, &FixOptions::default()).0;
        assert!(
            out.contains("Figure 8.2\n> ![](img/p8-fig1.png)")
                && out.contains("Figure 8.3\n> ![](img/p9-fig1.png)"),
            "{out}"
        );
        assert_eq!(fix_markdown(&out, &FixOptions::default()).0, out);
    }
}

#[test]
fn tables_preserve_norm_delimiters_and_multiline_cells() {
    let raw = "<table>\n<tr><td>Metric</td><td>Bound</td></tr>\n<tr><td>\nfirst<br/>\nsecond\n</td><td>$\\left\\|x\\right\\|$</td></tr>\n</table>\n";
    let out = fix_markdown(raw, &FixOptions::default()).0;
    assert!(
        out.contains(r"\left\Vert x\right\Vert ") && out.contains("first second"),
        "{out}"
    );
    assert!(!out.contains("</td>"));
}

#[test]
fn isolated_panel_caption_needs_source_review() {
    let caption = "**Figure 8.5** Results (a) wet (b) dry";
    let check = |s: &str| fidelity::captions(&iter_unfenced_lines(s), &|_| true);
    assert_eq!(check(caption).len(), 1);
    for content in ["![](plots/run.png)", "| plot |", "```text\nsample\n```"] {
        assert!(check(&format!("Intro\n{content}\n\n{caption}")).is_empty());
    }
    assert!(check("Figure 8.5 shows a) wet b) dry").is_empty());
}

#[test]
fn only_join_years_across_floats_in_open_citations() {
    for (left, right, count) in [
        ("See research (Lee et al.,", "1997b) for examples.", 1),
        ("See results (Lee, 1990),", "1998) Another item.", 0),
        ("See results (Lee,", "2) Another item.", 0),
    ] {
        let mut rows = [left, "> [!figure] Figure 5", "> Plot", right].map(String::from);
        assert_eq!(layout::reconnect(&mut rows), count);
        if count == 1 {
            assert_eq!(rows[0], format!("{left} {right}"));
        }
    }
}

#[test]
fn repeated_outline_title_follows_its_preceding_bookmark() {
    let entries = [
        ("Fieldwork", 1),
        ("Sampling", 2),
        ("Analysis", 1),
        ("Sampling", 2),
    ]
    .map(|(text, level)| crate::pdf_kit::PdfOutlineEntry {
        text: text.into(),
        level,
        page: None,
    });
    let raw = "# Fieldwork\n## 1.1 Sampling\n# Analysis\n### 2.1 Sampling\n";
    let (_, lines) = audit::audit_pdf_outline(raw, &entries, &|_| true);
    assert_eq!(lines, vec![4]);
}

#[test]
fn placeholder_links_are_advisory_and_range_aware() {
    let text = "[Source](#) [Target](#section) [Empty]()\n\n`[Literal](#)` ![Image](#)\n\n[More](#)\n\n```\n[Example](#)\n```\n";
    let audit = |start| audit_markdown_range(text, None, None, None, start, None);
    let report = audit(None);
    assert_eq!(report["placeholderLinks"]["total"], 3);
    let partial = summarize_audit_report(&audit(Some(2)));
    assert_eq!(partial["placeholderLinks"]["total"], 1);
    assert_eq!(partial["placeholderLinks"]["sample"][0]["line"], 5);
}

#[test]
fn paragraph_checks_look_past_panel_labels() {
    let panels = "> [!figure] Figure 3.1\n> a) Before\n>\n> ![](img/p42-fig1.png)\n>\n> b) After\n>\n> ![](img/p42-fig2.png)\n>\n> Comparison.";
    for (before, expected) in [("Complete.", 0), ("Measurements of", 1)] {
        let text = format!("{before}\n\n{panels}\n\nsample sites.\n");
        let report = audit_markdown_range(&text, None, None, None, None, None);
        assert_eq!(
            report["figures"]["review"].as_array().unwrap().len(),
            expected
        );
    }
}

#[test]
fn displays_in_table_rows_and_lines_numbered_one_by_one_stay_as_written() {
    let raw = "\
# Chapter 3 — Layout

| Style | Formula |
| --- | --- |
| display | $$x = y$$ |

$$\\begin{aligned}
a &= b && (3.32) \\\\
&= c && (3.33)
\\end{aligned}$$
";
    let (fixed, _) = fix_markdown(raw, &FixOptions::default());
    assert!(fixed.contains("| display | $$x = y$$ |"), "{fixed}");
    assert!(
        fixed.contains("&& (3.32)") && fixed.contains("&& (3.33)"),
        "{fixed}"
    );
}

#[test]
fn aligned_equation_tags_and_multiline_amp_tags_convert_cleanly() {
    let raw = "\
# Chapter 12 — Transformers

$$\\begin{aligned}
\\mathbf{X} &\\leftarrow \\mathbf{X} + \\text{MhSa}[\\mathbf{X}] \\\\
\\mathbf{X} &\\leftarrow \\text{LayerNorm}[\\mathbf{X}], && (12.13)
\\end{aligned}$$

# Chapter 15 — GANs

$$\\begin{aligned} L[\\phi] &= -a - b \\quad (15.6) \\\\ &= -c \\end{aligned}$$

$$\\begin{aligned} \\text{ELBO} & \\qquad \\qquad \\qquad (18.25) \\\\ &= x \\end{aligned}$$
";
    let (fixed, summary) = fix_markdown(raw, &FixOptions::default());
    assert_eq!(summary.counts["equationTags"], json!(3), "{fixed}");
    assert!(
        fixed.contains("\\end{aligned} \\tag{12.13}\\label{eq:ch12-12.13}$$"),
        "{fixed}"
    );
    assert!(
        fixed.contains("\\end{aligned} \\tag{15.6}\\label{eq:ch15-15.6}$$"),
        "{fixed}"
    );
    assert!(
        fixed.contains("\\end{aligned} \\tag{18.25}\\label{eq:ch15-18.25}$$"),
        "{fixed}"
    );
    let after = audit_markdown_range(&fixed, None, None, None, None, None);
    assert_eq!(after["equations"]["unconvertedTags"], json!([]));
}

#[test]
fn lowercase_figure_refs_and_equation_where_clauses_stay_together() {
    let raw = "\
# Chapter 5 — Loss functions

We compute the loss as:

$$y = x + 1, \\tag{5.1}\\label{eq:ch5-5.1}$$

![](.attachments/Book/p10-fig1.png)

**Figure 5.1** Multimodal data shown in problem 5.4.

where $x$ is the input value.

**Problem 5.4** Sometimes outputs are multimodal (figure 5.1a); see the plot.
";
    let (fixed, summary) = fix_markdown(raw, &FixOptions::default());
    assert_eq!(summary.counts["matchedCallouts"], json!(1), "{fixed}");
    let after = audit_markdown_range(&fixed, None, None, None, None, None);
    assert_eq!(after["structure"]["readingOrder"], json!([]), "{fixed}");
    let eq_pos = fixed.find("\\tag{5.1}").unwrap();
    let where_pos = fixed.find("where $x$").unwrap();
    let fig_pos = fixed.find("> [!figure] Figure 5.1").unwrap();
    assert!(eq_pos < where_pos && where_pos < fig_pos, "{fixed}");
}

#[test]
fn margin_references_do_not_glue_or_flag_as_running_headers() {
    let raw = "\
# Chapter 15 — GANs

Appendix C.2 Expectation

Notebook 15.2 Wasserstein distance

subject to the constraint that $x > 0$.

Appendix C.2 Expectation

More prose here.

Appendix C.2 Expectation
";
    let (fixed, _) = fix_markdown(raw, &FixOptions::default());
    assert!(
        !fixed.contains("Wasserstein distance subject to"),
        "{fixed}"
    );
    let after = audit_markdown_range(&fixed, None, None, None, None, None);
    assert_eq!(after["structure"]["repeatedHeaders"], json!([]));
}

#[test]
fn bracket_balance_catches_stray_bracket_and_allows_half_open_intervals() {
    let bad = "Identity covariance $\\mathbb{E}[(\\mathbf{z} - \\mathbb{E}[\\mathbf{z}])](\\mathbf{z} - \\mathbb{E}[\\mathbf{z}])^T] = \\mathbf{I}$.\n";
    let ok = "The parameter lies in $[0, 1)$ and $(a, b]$ with $\\text{note (1)}$.\n";
    let bad_audit = audit_markdown_range(bad, None, None, None, None, None);
    assert_eq!(
        bad_audit["equations"]["brokenLatex"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let ok_audit = audit_markdown_range(ok, None, None, None, None, None);
    assert_eq!(ok_audit["equations"]["brokenLatex"], json!([]));
}

#[test]
fn bulleted_reading_order_still_flags_mid_sentence_breaks() {
    let text = "\
- It is hence imperative that the gradient

> [!figure] Figure 7.8
> ![](.attachments/Book/p126-fig1.png)
>
> Sample code.

- computation is efficient, and backpropagation helps.
";
    let audit = audit_markdown_range(text, None, None, None, None, None);
    assert_eq!(
        audit["structure"]["readingOrder"].as_array().unwrap().len(),
        1
    );
}

#[test]
fn fidelity_flags_greek_absent_from_pdf_page_and_equation_gaps() {
    let md = "\
# Chapter 10 — Convolutions

$$h_1 = a[\\beta + x], \\tag{10.1}$$

$$h_2 = a[\\beta + y], \\tag{10.2}$$

$$h_{ij} = \\alpha[\\beta + \\omega x], \\tag{10.4}$$
";
    let pdf = "h1 = a[β + x], (10.1)\nh2 = a[β + y], (10.2)\nhij = a[β + ωx], (10.4)\x0cNext page";
    let src = notation::Source::from_layout(pdf);
    let issues = fidelity::math(md, &|_| true, Some(&src));
    assert!(
        issues
            .iter()
            .any(|v| v["issue"].as_str().unwrap_or("").contains("\\alpha")),
        "expected missing Greek \\alpha flag, got: {issues:?}"
    );
    assert!(
        issues
            .iter()
            .any(|v| v["issue"].as_str().unwrap_or("").contains("10.3")),
        "expected missing equation 10.3 gap flag, got: {issues:?}"
    );
}

#[test]
fn multiline_margin_subtitles_stay_attached_and_separate_from_continuations() {
    let raw = "\
# Chapter 15 — GANs

Notebook 15.2
Wasserstein
distance

subject to the constraint that $x > 0$.

Appendix C.1.3
Conditional
probability

Paragraph one.

Appendix C.1.3
Conditional
probability

Paragraph two.

Appendix C.1.3
Conditional
probability
";
    let (fixed, _) = fix_markdown(raw, &FixOptions::default());
    assert!(
        fixed.contains("Notebook 15.2 Wasserstein distance\n\nsubject to the constraint"),
        "{fixed}"
    );
    assert!(
        !fixed.contains("Wasserstein distance subject to"),
        "{fixed}"
    );
    let after = audit_markdown_range(&fixed, None, None, None, None, None);
    assert_eq!(after["structure"]["repeatedHeaders"], json!([]));
}

#[test]
fn fidelity_flags_split_display_equation_and_truncated_compound_subscript() {
    let md = "\
# Chapter 18 — Diffusion

$$q(\\mathbf{z}_1|\\mathbf{x}) = \\text{Norm}[\\mathbf{x}, \\mathbf{I}] \\tag{18.2}$$

$$q(\\mathbf{z}_t|\\mathbf{z}_{t-1}) = \\text{Norm}[\\mathbf{z}_{t-1}, \\mathbf{I}] \\quad \\forall t \\in \\{2, \\dots, T\\}.$$

$$\\mathbb{E}_{q(\\mathbf{z}_{t-1}|\\mathbf{x})}[D_{KL}] \\tag{18.25}$$
";
    let pdf = "(18.2) q(z1|x)\x0c(18.25)\nEq(zt,t−1|x) [DKL]";
    let src = notation::Source::from_layout(pdf);
    let issues = fidelity::math(md, &|_| true, Some(&src));
    assert!(
        issues.iter().any(|v| v["issue"]
            .as_str()
            .unwrap_or("")
            .contains("split display equation")),
        "expected split display equation warning, got: {issues:?}"
    );
    assert!(
        issues
            .iter()
            .any(|v| v["issue"].as_str().unwrap_or("").contains("z_{t,t-1}")),
        "expected truncated compound subscript warning, got: {issues:?}"
    );
}

#[test]
fn queue_marks_ocr_algorithm_tables_for_algorithm_callout() {
    let md = "\
### **Algorithm 18.1:** Diffusion model training

| **for** $i \\in \\mathcal{B}$ **do** | // For every example |
| --- | --- |
| $t \\sim \\text{Uniform}[1, T]$ | // Sample timestep |
";
    let audit = audit_markdown_range(md, None, None, None, None, None);
    let items = queue::build(md, &audit, &Value::Null);
    assert!(
        items
            .iter()
            .any(|v| v["message"].as_str().unwrap_or("").contains("[!algorithm]")),
        "expected [!algorithm] queue hint, got: {items:?}"
    );
}

#[test]
fn tables_of_code_convert_without_counting_tags_as_words() {
    let rows: String = [8, 16, 32, 64, 128]
        .iter()
        .map(|n| format!("<tr>\n<td>{n}-bit</td>\n<td><code>i{n}</code></td>\n<td><code>u{n}</code></td>\n</tr>\n"))
        .collect();
    let raw = format!(
        "# Chapter 3\n\n## Integer types\n\nEach variant has a size.\n\n<table border=\"1\">\n<tr>\n<th>Length</th>\n<th>Signed</th>\n<th>Unsigned</th>\n</tr>\n{rows}</table>\n"
    );
    let (fixed, _) = fix::checked_pass(&raw, &FixOptions::default(), None, None, None).unwrap();
    assert!(fixed.contains("| 16-bit | `i16` | `u16` |"), "{fixed}");
    // A value that really goes missing is still refused.
    let gone = (0..20).map(|i| format!("word{i}x ")).collect::<String>();
    assert!(guard::preserve(&raw.replace("Each variant", &gone), &fixed).is_err());
}

#[test]
fn escaped_symbols_in_tables_are_not_words() {
    let rows: String = [
        "&amp;expr",
        "&amp;&amp;",
        "a &lt; b",
        "x &gt;&gt; y",
        "<code>Result&lt;T, E&gt;</code>",
        "<code>a|b</code>",
    ]
    .iter()
    .map(|cell| format!("<tr>\n<td>{cell}</td>\n<td>Borrow &amp; compare<br/>twice</td>\n</tr>\n"))
    .collect();
    let raw = format!(
        "# Chapter 3\n\n## Operators\n\nEach operator has a use.\n\n<table>\n<tr>\n<th>Operator</th>\n<th>Use</th>\n</tr>\n{rows}</table>\n"
    );
    let (fixed, _) = fix::checked_pass(&raw, &FixOptions::default(), None, None, None).unwrap();
    assert!(fixed.contains("| `Result<T, E>` |"), "{fixed}");
    assert!(fixed.contains(r"| `a\|b` |"), "{fixed}");
    assert!(fixed.contains("| &expr |"), "{fixed}");
    assert_eq!(fix_markdown(&fixed, &FixOptions::default()).0, fixed);
}

#[test]
fn leftover_rules_go_and_their_sentences_join() {
    let dir = tempfile::tempdir().unwrap();
    let raw = "---\ntitle: Book\n---\n\n# Chapter 1\n\n## 1.1 Start\n\nThe first paragraph ends here.\n\n---\n\n**Algorithm 1** Descent\n\n---\n\n1. Take a step.\n\n* * *\n\nA sentence that is split and keeps\n\n---\n\ngoing after it.\n\n> [!note] Box\n> One.\n>\n> ---\n>\n> Two.\n\nHeading by underline\n---\n\n```yaml\na: 1\n\n---\n\nb: 2\n```\n\n> ```yaml\n> ---\n> ```\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\n## 1.2 End\n\nThe last paragraph.\n\n---\n";
    std::fs::write(dir.path().join("Rules.book.md"), raw).unwrap();
    let report = fix_note(dir.path(), "Rules.book.md", &FixOptions::default(), None).unwrap();
    let fixed = std::fs::read_to_string(dir.path().join("Rules.book.md")).unwrap();
    assert_eq!(report["counts"]["removedRules"], 6, "{fixed}");
    for kept in [
        "---\ntitle: Book\n---\n",
        "ends here.\n\n**Algorithm 1** Descent\n\n1. Take a step.\n\n",
        "keeps going after it.",
        "> One.\n>\n> Two.",
        "Heading by underline\n---\n",
        "a: 1\n\n---\n\nb: 2\n",
        "> ```yaml\n> ---\n> ```",
        "| --- | --- |",
    ] {
        assert!(fixed.contains(kept), "{kept:?} in\n{fixed}");
    }
    assert_eq!(fixed.lines().filter(|l| l.trim() == "---").count(), 4);
    assert!(fixed.ends_with("The last paragraph.\n"), "{fixed}");
    let again = fix_note(dir.path(), "Rules.book.md", &FixOptions::default(), None).unwrap();
    assert_eq!(again["changed"], false);
}
