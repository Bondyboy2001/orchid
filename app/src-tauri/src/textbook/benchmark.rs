use super::guard::{body_text, retention};
use super::*;
use std::time::Instant;

#[test]
fn benchmark_detects_equal_count_substitutions() {
    assert_eq!(retention("one two two three", "one two three three"), 75.0);
    assert_ne!(
        protected_blocks("![560](a.png)"),
        protected_blocks("![](a.png)")
    );
    assert_ne!(
        protected_blocks("![560](a.png)"),
        protected_blocks("![560](b.png)")
    );
}

#[test]
fn benchmark_chapter_footnotes_and_reading_order() {
    let mut book = String::new();
    for ch in 1..=40 {
        book.push_str(&format!("# Chapter {ch}\n\nA reference<sup>1</sup> and $x^2$.\n\nConsider two\n\n```python\nx = 1\n```\n\n**Box C.{ch}.1:** *An example.* matrices of equal size.\n\nA complete sentence.\n\n> [!figure] Figure {ch}.1\n> ![alt|560](p{ch}.png)\n\nThis is a new paragraph.\n\n---\n\n<sup>1</sup>Note for chapter {ch}.\n\n"));
    }
    let (fixed, counts) = fix_markdown(&book, &FixOptions::default());
    assert_eq!(counts.counts["convertedSupFootnotes"], 40);
    for ch in 1..=40 {
        assert!(fixed.contains(&format!("A reference[^ch{ch}-1]")));
        assert!(fixed.contains(&format!("[^ch{ch}-1]: Note for chapter {ch}.")));
    }
    let audit = audit_markdown_range(&fixed, None, None, None, None, None);
    let issues = audit["structure"]["readingOrder"].as_array().unwrap();
    let detected: Vec<_> = issues
        .iter()
        .map(|v| v["line"].as_u64().unwrap() as usize)
        .collect();
    let expected: Vec<_> = fixed
        .lines()
        .enumerate()
        .filter_map(|(i, l)| l.starts_with("**Box C.").then_some(i + 1))
        .collect();
    assert_eq!(expected.len(), 40);
    assert_eq!(detected, expected);
    assert_eq!(audit["structure"]["footnoteIssues"], json!([]));
    assert_eq!(protected_blocks(&book), protected_blocks(&fixed));
    assert!(fix_markdown(&fixed, &FixOptions::default()).0 == fixed);
}

/// Read-only Tier 1 real-book benchmark harness (never modifies the vault note).
/// Run with:
/// `ORCHID_BENCH_VAULT=/path/to/vault ORCHID_BENCH_NOTE="Books/Book.md" ORCHID_BENCH_PDF="Books/.pdf/Book.pdf" cargo test --release -p orchid-app -- benchmark_real_vault_book --ignored --nocapture`
#[test]
#[ignore = "runs against a real local vault book when ORCHID_BENCH_VAULT and ORCHID_BENCH_NOTE are set"]
fn benchmark_real_vault_book() {
    let vault_root =
        PathBuf::from(std::env::var("ORCHID_BENCH_VAULT").expect("set ORCHID_BENCH_VAULT"));
    let note_rel = std::env::var("ORCHID_BENCH_NOTE").expect("set ORCHID_BENCH_NOTE");
    let pdf_rel = std::env::var("ORCHID_BENCH_PDF").ok();

    let (root, note_path) = resolve_vault_note(&vault_root, &note_rel).unwrap();
    let original = std::fs::read_to_string(&note_path).unwrap();
    guard::require_book(&original).unwrap();
    let (pdf_file, pdf_info) = discover_companion_pdf(&root, &note_path, pdf_rel.as_deref());
    let outline = pdf_file.as_deref().and_then(recovery::pdf_outline_cached);

    let t0 = Instant::now();
    let before = audit_markdown_range(
        &original,
        note_path.parent(),
        note_path.file_stem().and_then(|s| s.to_str()),
        pdf_file.as_deref(),
        None,
        None,
    );
    let audit_before_ms = t0.elapsed().as_secs_f64() * 1000.0;

    let t1 = Instant::now();
    let source = pdf_file.as_deref().and_then(notation::Source::load);
    let (fixed, summary) = fix::checked_pass(
        &original,
        &FixOptions::default(),
        outline.as_deref().map(Vec::as_slice),
        note_path.parent(),
        source.as_deref(),
    )
    .unwrap();
    let fix_ms = t1.elapsed().as_secs_f64() * 1000.0;

    let t2 = Instant::now();
    let after = audit_markdown_range(
        &fixed,
        note_path.parent(),
        note_path.file_stem().and_then(|s| s.to_str()),
        pdf_file.as_deref(),
        None,
        None,
    );
    let audit_after_ms = t2.elapsed().as_secs_f64() * 1000.0;

    let (normalized, urls) = fix::unwrap_url_fences(&original);
    let (images, _) = protected_blocks(&normalized);

    assert_eq!(summary.counts["unwrappedUrlFences"], urls.len());
    let (new_images, new_code) = protected_blocks(&fixed);
    let raw_retention = retention(&original, &fixed);
    let final_retention = retention(&body_text(&original), &body_text(&fixed));
    let retained = summary.quality["preservation"]["bodyRetention"]
        .as_f64()
        .unwrap();
    eprintln!(
        "raw_retention={raw_retention:.4}% body_retention={retained:.4}% unmatched={:?}",
        summary.unmatched_callouts
    );
    let repeat = Instant::now();
    let (again, second) = fix::checked_pass(
        &fixed,
        &FixOptions::default(),
        outline.as_deref().map(Vec::as_slice),
        note_path.parent(),
        source.as_deref(),
    )
    .unwrap();
    let repeat_ms = repeat.elapsed().as_secs_f64() * 1000.0;
    if let Ok(dir) = std::env::var("ORCHID_BENCH_OUTPUT") {
        use std::io::Write;
        let dir = PathBuf::from(dir);
        std::fs::create_dir(&dir).unwrap();
        let save = |name: &str, data: &[u8]| {
            std::fs::File::create_new(dir.join(name))
                .unwrap()
                .write_all(data)
                .unwrap();
        };
        save(
            note_path.file_name().unwrap().to_str().unwrap(),
            fixed.as_bytes(),
        );
        if again != fixed {
            save("repeat.txt", again.as_bytes());
        }
        save(
            "bold-evidence.json",
            &serde_json::to_vec_pretty(&summary.bold_evidence).unwrap(),
        );
        for (name, report) in [("before.json", &before), ("after.json", &after)] {
            save(name, &serde_json::to_vec_pretty(report).unwrap());
        }
        let blank = PdfText::default();
        let inspect = |text: &str| {
            quality::inspect(
                text,
                source.as_deref().map_or(&blank, notation::Source::printed),
                &FixOptions::default(),
            )
            .1
        };
        let lines: Vec<_> = original.lines().map(str::to_owned).collect();
        let (classified, inferred) = fix::tag_untagged_code_fences(&lines);
        let mut quality = json!({"before":inspect(&classified.join("\n")), "inferredInputLanguages":inferred,
            "repairs":summary.quality,"after":inspect(&fixed),
            "fixMs":fix_ms, "pdfFontDataAvailable":summary.counts["pdfFontDataAvailable"],
            "imageCount":images.len(),
            "bodyRetention":retained,"finalBodyRetention":final_retention,"rawRetention":raw_retention,"stable":again==fixed,"imagesPreserved":images==new_images});
        quality["chapters"] = json!({
            "before":audit::chapter_review(&before,&quality["before"]),
            "after":audit::chapter_review(&after,&quality["after"])
        });
        if let Ok(previous) = std::env::var("ORCHID_BENCH_PREVIOUS") {
            let path = Path::new(&previous);
            assert!(!notebook_path(path) && previous.to_ascii_lowercase().ends_with(".md"));
            assert!(single_file(path) && !notebook_path(&path.canonicalize().unwrap()));
            let text = std::fs::read_to_string(path).unwrap();
            quality["reference"] = if text == original {
                quality["before"].clone()
            } else {
                inspect(&text)
            };
            let prior = audit_markdown_range(
                &text,
                note_path.parent(),
                note_path.file_stem().and_then(|s| s.to_str()),
                pdf_file.as_deref(),
                None,
                None,
            );
            let mut findings = Vec::new();
            for (stage, book, audit) in [("after", &fixed, &after), ("reference", &text, &prior)] {
                let mut items = queue::build(book, audit, &quality[stage]);
                if let Some(source) = &source {
                    queue::locate(&mut items, book, source.layout());
                }
                quality[stage]["queued"] = json!(items.len());
                for mut item in items {
                    item["stage"] = json!(stage);
                    item["status"] = json!("unreviewed");
                    findings.push(item);
                }
            }
            save(
                "review-queue.json",
                &serde_json::to_vec_pretty(&findings).unwrap(),
            );
            quality["chapters"]["reference"] =
                json!(audit::chapter_review(&prior, &quality["reference"]));
            save("previous.json", &serde_json::to_vec_pretty(&prior).unwrap());
            eprintln!("previous_summary={}", summarize_audit_report(&prior));
            eprintln!(
                "previous_body={:.4}% previous_raw={:.4}%",
                retention(&body_text(&original), &body_text(&text)),
                retention(&original, &text)
            );
        }
        save(
            "quality.json",
            &serde_json::to_vec_pretty(&quality).unwrap(),
        );
    }
    let baseline = summarize_audit_report(&before);
    let result = summarize_audit_report(&after);
    eprintln!(
        "book={note_rel} lines={} pdf={pdf_info}",
        original.lines().count()
    );
    eprintln!(
        "audit_ms={audit_before_ms:.2} fix_ms={fix_ms:.2} recheck_ms={audit_after_ms:.2} repeat_ms={repeat_ms:.2}"
    );
    eprintln!(
        "retained={retained:.3}% images={} code_blocks={} stable={} fixes={}",
        images.len(),
        new_code.len(),
        again == fixed,
        summary.counts
    );
    for section in ["counts", "pdfOutline"] {
        for (name, count) in baseline[section].as_object().unwrap() {
            eprintln!("{name}: {count} -> {}", result[section][name]);
        }
    }
    assert!(
        images == new_images,
        "image targets, widths or multiplicity changed"
    );

    assert!(
        retained >= 99.5,
        "only {retained:.3}% of original words retained"
    );
    assert!(
        again == fixed,
        "second run still changes the note: {}",
        second.counts
    );
    assert_eq!(second.counts["groupedFootnotes"], 0);
    assert_eq!(second.counts["movedCallouts"], 0);
    assert_eq!(
        summary.counts["matchedCallouts"],
        second.counts["matchedCallouts"]
    );
    for key in [
        "figures.brokenImages",
        "structure.footnoteIssues",
        "structure.readingOrder",
        "equations.brokenLatex",
    ] {
        assert!(
            result["counts"][key].as_u64().unwrap() <= baseline["counts"][key].as_u64().unwrap(),
            "regression in {key}"
        );
    }
}

#[test]
fn body_metric_ignores_printed_contents_and_tags_but_detects_missing_prose() {
    let raw = "# Contents\n\nRepeated heading\n\n# Book\n\n<table><tr><td>Value</td></tr></table>\n\nTwo essential words.";
    let fixed = "# Book\n\n| Value |\n\nTwo essential words.";
    assert_eq!(retention(&body_text(raw), &body_text(fixed)), 100.0);
    assert!(
        retention(
            &body_text(raw),
            &body_text(&fixed.replace("essential", "duplicate"))
        ) < 99.5
    );
}
