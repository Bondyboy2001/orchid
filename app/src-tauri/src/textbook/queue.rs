use super::*;
use std::collections::{BTreeMap, BTreeSet};

pub(super) const GREEK_HINT: &str = "Compare Greek identifier spelling with the PDF";
const OUTPUT_DOUBT: &str = "Check whether this output is needed to understand the example";

#[derive(Default)]
struct Finding {
    priority: u8,
    pages: BTreeSet<u64>,
    reasons: BTreeSet<String>,
}

fn excerpt(s: &str) -> String {
    s.trim().chars().take(180).collect()
}

pub(super) fn build(text: &str, audit: &Value, quality: &Value) -> Vec<Value> {
    let lines: Vec<_> = text.lines().collect();
    let mut entries = BTreeMap::<(Option<u64>, String), Finding>::new();
    let mut add = |line: Option<u64>, page: Option<u64>, priority: u8, reason: String| {
        let line = line.filter(|&n| n > 0 && n <= lines.len() as u64);
        let key = (
            line,
            if line.is_none() {
                format!("{page:?}{reason}")
            } else {
                String::new()
            },
        );
        let item = entries.entry(key).or_insert_with(|| Finding {
            priority,
            ..Default::default()
        });
        item.priority = item.priority.min(priority);
        item.pages.extend(page.filter(|&n| n > 0));
        item.reasons.insert(excerpt(&reason));
    };
    if let Some(line) = audit["equations"]["unmatchedDisplayMath"].as_u64() {
        add(Some(line), None, 0, "Unclosed display math".into());
    }
    for row in quality["native"]["review"].as_array().into_iter().flatten() {
        let reason = row["message"].as_str().unwrap_or("Verify source");
        add(row["line"].as_u64(), row["page"].as_u64(), 0, reason.into());
    }
    for row in audit["words"]["differences"]
        .as_array()
        .into_iter()
        .flatten()
    {
        add(
            row["line"].as_u64(),
            row["page"].as_u64(),
            if row["typo"] == true {
                2
            } else {
                u8::from(row["scanned"] == true)
            },
            row["message"].as_str().unwrap_or("Verify wording").into(),
        );
    }
    for row in ["maths", "code", "tables"]
        .iter()
        .flat_map(|kind| audit[kind]["differences"].as_array())
        .flatten()
    {
        add(
            row["line"].as_u64(),
            row["page"].as_u64(),
            // Missing backticks change how a word looks, not what it says.
            if row["looks"] == true {
                2
            } else {
                u8::from(row["scanned"] == true)
            },
            row["message"]
                .as_str()
                .unwrap_or("Verify against the PDF")
                .into(),
        );
    }
    let hints: BTreeMap<_, _> = quality["identifierHints"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|row| Some((row[0].as_u64()?, row)))
        .collect();
    for list in [&quality["issues"], &quality["math"]["errors"]] {
        for row in list.as_array().into_iter().flatten() {
            if row[1] == cell_quality::LINE_UNMATCHED
                && let Some(n) = row[0].as_u64()
                && let Some(hint) = hints.get(&n)
            {
                for p in hint[1].as_array().into_iter().flatten() {
                    add(Some(n), p.as_u64(), 2, GREEK_HINT.into());
                }
                continue;
            }
            add(
                row[0].as_u64(),
                None,
                0,
                row[1].as_str().unwrap_or("Verify syntax").into(),
            );
        }
    }
    for row in quality["pdfLayout"].as_array().into_iter().flatten() {
        if row[2] == cell_quality::PROBABLE_MARGIN {
            add(
                row[0].as_u64(),
                row[1].as_u64(),
                1,
                format!("Check PDF margin label {}", row[4].as_str().unwrap_or("")),
            );
        }
    }
    for &(group, key, priority, _) in audit::FINDINGS {
        let Some(priority) = priority else { continue };
        for item in audit[group][key].as_array().into_iter().flatten() {
            let line = item
                .as_u64()
                .or_else(|| item["line"].as_u64())
                .or_else(|| item["lines"][0].as_u64());
            let detail = [
                "message",
                "issue",
                "kind",
                "label",
                "figure",
                "table",
                "reference",
                "mention",
                "text",
                "path",
            ]
            .iter()
            .find_map(|k| item[*k].as_str())
            .or_else(|| item.as_str())
            .unwrap_or("");
            let is_algo_table = key == "outsideTableCalloutLines"
                && line.is_some_and(|n| {
                    let idx = (n as usize).saturating_sub(1);
                    lines.get(idx).is_some_and(|l| l.contains("//"))
                        && lines[idx.saturating_sub(8)..idx].iter().any(|prev| {
                            let t = prev.trim().trim_start_matches('#').trim().trim_matches('*');
                            t.starts_with("Algorithm ")
                        })
                });
            let message = if is_algo_table {
                format!("{key} OCR algorithm box — convert to [!algorithm] callout")
            } else {
                format!("{key} {detail}")
            };
            add(line, item["page"].as_u64(), priority, message);
        }
    }
    for key in ["missingInNote", "levelMismatches"] {
        for item in audit["pdfOutline"][key].as_array().into_iter().flatten() {
            let title = item["text"].as_str().unwrap_or("");
            if !is_contents_heading(title) {
                add(
                    item["line"].as_u64(),
                    item["page"].as_u64(),
                    2,
                    format!("PDF outline {key} {title}"),
                );
            }
        }
    }
    for n in outputs::classify(text).review {
        add(Some(n as u64), None, 2, OUTPUT_DOUBT.into());
    }
    // Where on its page a formula stands, to look at it there.
    let crops: BTreeMap<u64, &Value> = audit["maths"]["differences"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|row| row["crop"].is_array())
        .filter_map(|row| Some((row["line"].as_u64()?, &row["crop"])))
        .collect();
    let mut items = Vec::new();
    for ((line, _), finding) in entries {
        let context = line.map(|n|{
            let i=n as usize-1;
            json!({"before":lines[..i].iter().rev().find(|s|!s.trim().is_empty()).map(|s|excerpt(s)),
                "text":excerpt(lines[i]),"after":lines[i+1..].iter().find(|s|!s.trim().is_empty()).map(|s|excerpt(s))})
        });
        let page = if finding.pages.len() == 1 {
            finding.pages.first().copied()
        } else {
            None
        };
        let message = finding.reasons.into_iter().collect::<Vec<_>>().join(" · ");
        let mut item = json!({"priority":format!("P{}",finding.priority),"line":line,"page":page,
            "identifierFamily":line.and_then(|n| hints.get(&n)).map(|r| &r[2]),"pages":finding.pages,"message":message,"context":context});
        if page.is_some()
            && let Some(crop) = line.and_then(|n| crops.get(&n))
        {
            item["crop"] = (*crop).clone();
        }
        items.push(item);
    }
    items.sort_by_key(|v| {
        (
            v["priority"].as_str().unwrap().to_owned(),
            v["line"].as_u64().unwrap_or(u64::MAX),
        )
    });
    items
}

pub(super) fn page(items: &[Value], offset: usize) -> Value {
    let start = offset.min(items.len());
    let end = (start + 12).min(items.len());
    json!({"total":items.len(),"offset":start,"nextOffset":(end<items.len()).then_some(end),
        "items":&items[start..end]})
}

#[test]
fn merges_line_evidence_and_orders_priorities() {
    let audit =
        json!({"structure":{"hyphenSplits":[{"line":1}],"readingOrder":[{"line":3,"page":7}]}});
    let quality = json!({"issues":[[3,"PDF line unmatched"],[3,"PDF line unmatched"]],"native":{"review":[{"line":3,"page":7,"message":"Check identifier"}]}});
    let q = build("First\n\nwrong_name()\nNext", &audit, &quality);
    assert_eq!(q.len(), 2);
    assert_eq!(q[0]["priority"], "P0");
    assert_eq!(q[0]["page"], 7);
    assert_eq!(q[0]["context"]["after"], "Next");
    assert_eq!(
        q[0]["message"]
            .as_str()
            .unwrap()
            .matches("PDF line unmatched")
            .count(),
        1
    );
    let many = vec![q[0].clone(); 14];
    assert_eq!(page(&many, 0)["nextOffset"], 12);
    assert_eq!(page(&many, 12)["items"].as_array().unwrap().len(), 2);
}

#[test]
fn synthetic_corruptions_reach_the_correct_review_line() {
    for (clean, corrupt, priority) in [
        ("See Figure 1.1.", "See Figure 9.8.", "P2"),
        ("$$x = y$$", "$$x = y", "P0"),
        ("$x = 1$", "$x = 1", "P0"),
    ] {
        let run = |s: &str| {
            let book = format!("# Chapter 1\n\n**Figure 1.1:** A plot.\n\n{s}");
            let audit = audit_markdown_range(&book, None, None, None, None, None);
            build(&book, &audit, &Value::Null)
                .into_iter()
                .any(|row| row["line"] == 5 && row["priority"] == priority)
        };
        assert!(!run(clean), "{clean}");
        assert!(run(corrupt), "{corrupt}");
    }
}

struct PageTextIndex {
    haystack: Vec<u8>,
    page_offsets: Vec<usize>,
    index: super::notation::TextIndex,
}

impl PageTextIndex {
    fn build(pages: &[String]) -> Self {
        let total: usize = pages.iter().map(|p| p.len() + 1).sum();
        let mut haystack = Vec::with_capacity(total);
        let mut page_offsets = Vec::with_capacity(pages.len());
        for page in pages {
            page_offsets.push(haystack.len());
            haystack.extend_from_slice(page.as_bytes());
            haystack.push(0);
        }
        let index = super::notation::TextIndex::build(&haystack);
        Self {
            haystack,
            page_offsets,
            index,
        }
    }

    /// The one page (from 1) `needle` stands on.
    fn unique_page(&self, needle: &[u8]) -> Option<usize> {
        if needle.contains(&0) {
            return None;
        }
        let mut pages = self
            .index
            .matches(&self.haystack, needle)
            .map(|start| self.page_offsets.partition_point(|&s| s <= start));
        let first = pages.next()?;
        pages.all(|page| page == first).then_some(first)
    }
}

pub(super) fn locate(items: &mut [Value], text: &str, layout: &str) {
    if items.is_empty() || layout.is_empty() {
        return;
    }
    let compact = |s: &str| s.chars().filter(|c| !c.is_whitespace()).collect::<String>();
    let pages: Vec<_> = layout.split_terminator('\x0c').map(compact).collect();
    let index = PageTextIndex::build(&pages);
    let lines: Vec<_> = text.lines().collect();
    let cache: Vec<std::cell::OnceCell<Option<usize>>> =
        (0..lines.len()).map(|_| Default::default()).collect();
    let exact = |idx: usize| {
        *cache[idx].get_or_init(|| {
            let key = compact(lines[idx]);
            if key.chars().filter(|c| c.is_alphanumeric()).take(18).count() < 18 {
                return None;
            }
            index.unique_page(key.as_bytes())
        })
    };
    for item in items {
        if item["pages"].as_array().is_some_and(|a| !a.is_empty()) {
            continue;
        }
        let Some(n) = item["line"].as_u64() else {
            continue;
        };
        let idx = n as usize - 1;
        let (page, evidence) = if let Some(p) =
            parse_aster_image_page(lines[idx].trim()).filter(|n| (1..=pages.len()).contains(n))
        {
            (p, "Aster image filename")
        } else if let Some(p) = exact(idx) {
            (p, "unique PDF text match")
        } else {
            let left = (idx.saturating_sub(14)..idx).rev().find_map(exact);
            let right = (idx + 1..lines.len().min(idx + 15)).find_map(exact);
            let Some(p) = left.filter(|_| left == right) else {
                continue;
            };
            (p, "nearby text on both sides")
        };
        item["page"] = json!(page);
        item["pages"] = json!([page]);
        item["pageEvidence"] = json!(evidence);
    }
}

#[test]
fn only_long_distinct_passages_get_a_source_page() {
    let text = "Repeated example on two pages\nUnique example on page two\nshort";
    let mut q = build(
        text,
        &Value::Null,
        &json!({"issues":[[1,"A"],[2,"B"],[3,"C"]]}),
    );
    locate(
        &mut q,
        text,
        &format!("Repeated example on two pages\x0c{text}"),
    );
    assert!(q[0]["page"].is_null());
    assert_eq!(q[1]["page"], 2);
    assert!(q[2]["page"].is_null());
}

#[test]
fn nearby_hints_need_agreement_and_image_pages_must_exist() {
    let text = "A sufficiently long opening phrase\nshort\nA sufficiently long closing phrase\n![](images/p2-fig1.png)\n![](images/p9-fig1.png)";
    for (separator, want) in [(" ", json!(1)), ("\x0c", Value::Null)] {
        let mut q = build(
            text,
            &Value::Null,
            &json!({"issues":[[2,"A"],[4,"B"],[5,"C"]]}),
        );
        locate(
            &mut q,
            text,
            &format!(
                "A sufficiently long opening phrase{separator}A sufficiently long closing phrase\x0cnext page\x0c"
            ),
        );
        assert_eq!(q[0]["page"], want);
        assert_eq!(q[1]["page"], 2);
        assert!(q[2]["page"].is_null());
    }
}

pub(super) fn grouped(items: &[Value]) -> Vec<Value> {
    let mut groups = BTreeMap::new();
    let mut rows = Vec::new();
    for item in items {
        let msg = item["message"].as_str().unwrap_or("");
        let context = &item["context"];
        let line = context["text"].as_str().unwrap_or("");
        let key = if msg == "outsideTableCalloutLines"
            && context["before"]
                .as_str()
                .is_some_and(|s| matches!(s, "```" | "~~~"))
        {
            Some(format!(
                "table after code · {}",
                line.split('|').map(str::trim).collect::<Vec<_>>().join("|")
            ))
        } else if msg == OUTPUT_DOUBT {
            let body = context["after"].as_str().unwrap_or("");
            if body.starts_with("Out[") || body.starts_with("Out [") {
                let tail = body.split_once(':').map_or("", |(_, t)| t.trim());
                if tail.contains("Error") || tail.contains("Traceback") || tail.is_empty() {
                    None
                } else if tail.starts_with("array(") {
                    Some("array output".into())
                } else if tail.starts_with('(') {
                    Some("tuple output".into())
                } else if tail.parse::<f64>().is_ok() {
                    Some("numeric output".into())
                } else {
                    None
                }
            } else {
                None
            }
        } else if msg == GREEK_HINT {
            item["identifierFamily"]
                .as_str()
                .map(|s| format!("identifier {s}"))
        } else {
            None
        };
        if let Some(key) = key {
            let index = *groups.entry(key.clone()).or_insert_with(|| {
                let index = rows.len();
                let mut group = item.clone();
                group["group"] = json!(key);
                group["members"] = json!([]);
                rows.push(group);
                index
            });
            let row = &mut rows[index];
            row["members"]
                .as_array_mut()
                .unwrap()
                .push(json!({"line":item["line"],"pages":item["pages"]}));
        } else {
            rows.push(item.clone());
        }
    }
    rows
}

pub(super) fn filter_range(
    rows: &[Value],
    from_line: Option<usize>,
    to_line: Option<usize>,
) -> Vec<Value> {
    if from_line.is_none() && to_line.is_none() {
        return rows.to_vec();
    }
    let in_range = |line: u64| {
        from_line.is_none_or(|a| line >= a as u64) && to_line.is_none_or(|b| line <= b as u64)
    };
    let mut out = Vec::new();
    for row in rows {
        if let Some(members) = row["members"].as_array() {
            let kept: Vec<Value> = members
                .iter()
                .filter(|m| m["line"].as_u64().is_some_and(in_range))
                .cloned()
                .collect();
            if !kept.is_empty() {
                let mut item = row.clone();
                item["line"] = kept[0]["line"].clone();
                item["members"] = Value::Array(kept);
                out.push(item);
            }
        } else if row["line"].as_u64().is_some_and(in_range) {
            out.push(row.clone());
        }
    }
    out
}
