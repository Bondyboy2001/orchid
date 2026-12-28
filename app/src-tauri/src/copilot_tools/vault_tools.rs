//! The tools answered here from the open vault, with no hop to a window.

use std::ops::ControlFlow;
use std::path::{Component, Path, PathBuf};

use orchid_core::{HIT_END, HIT_START, Vault};
use serde_json::{Value, json};

use super::{Reply, ReplyImage};
use crate::commands::search::{linked_files, linking_notes};

const SEARCH_DEFAULT_LIMIT: usize = 20;
const SEARCH_MAX_LIMIT: usize = 50;
const PDF_MAX_PAGES_PER_CALL: usize = 20;
const PDF_MAX_CHARS_PER_CALL: usize = 48_000;

/// Normalize a vault-relative or absolute path inside `root` into a clean
/// forward-slash vault-relative path, rejecting escapes outside the vault.
pub(super) fn vault_relative(root: &Path, raw: &str) -> Result<String, ()> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(());
    }
    let normalized_raw = trimmed.replace('\\', "/");
    let candidate = Path::new(&normalized_raw);
    let rel_path: PathBuf = if candidate.is_absolute() {
        if let Ok(stripped) = candidate.strip_prefix(root) {
            stripped.to_path_buf()
        } else {
            let canon_root = root.canonicalize().map_err(|_| ())?;
            let canon_cand = candidate.canonicalize().map_err(|_| ())?;
            canon_cand
                .strip_prefix(&canon_root)
                .map_err(|_| ())?
                .to_path_buf()
        }
    } else {
        candidate.to_path_buf()
    };

    let mut parts: Vec<String> = Vec::new();
    for comp in rel_path.components() {
        match comp {
            Component::CurDir => {}
            Component::Normal(s) => parts.push(s.to_string_lossy().into_owned()),
            Component::ParentDir => {
                if parts.pop().is_none() {
                    return Err(());
                }
            }
            Component::RootDir | Component::Prefix(_) => return Err(()),
        }
    }
    if parts.is_empty() {
        return Err(());
    }
    Ok(parts.join("/"))
}

fn tool_path(vault: &Vault, args: &Value, noun: &str) -> Result<String, Reply> {
    let Some(raw) = args.get("path").and_then(Value::as_str) else {
        return Err(Reply::error(format!("Give the {noun}'s path")));
    };
    vault_relative(vault.root(), raw)
        .map_err(|()| Reply::error(format!("“{raw}” isn't in the vault")))
}

/// Strip leading Markdown line markers (`>`, `# `, `- `, `1. `, `[x] `).
fn strip_line_marks(mut s: &str) -> &str {
    loop {
        s = s.trim_start();
        if let Some(rest) = s.strip_prefix('>') {
            s = rest;
            continue;
        }
        // ATX heading `#`..`######` followed by whitespace
        let hashes = s.bytes().take_while(|&b| b == b'#').count();
        if (1..=6).contains(&hashes)
            && s.as_bytes()
                .get(hashes)
                .is_some_and(u8::is_ascii_whitespace)
        {
            s = &s[hashes..];
            continue;
        }
        // Bullet `-`, `*`, `+` followed by whitespace
        if matches!(s.as_bytes().first(), Some(b'-' | b'*' | b'+'))
            && s.as_bytes().get(1).is_some_and(u8::is_ascii_whitespace)
        {
            s = &s[1..];
            continue;
        }
        // Ordered list `1.` or `1)` followed by whitespace
        let digits = s.bytes().take_while(u8::is_ascii_digit).count();
        if digits > 0
            && matches!(s.as_bytes().get(digits), Some(b'.' | b')'))
            && s.as_bytes()
                .get(digits + 1)
                .is_some_and(u8::is_ascii_whitespace)
        {
            s = &s[digits + 1..];
            continue;
        }
        // Task marker `[ ]`, `[x]`, `[X]` followed by whitespace
        if s.len() >= 4
            && s.as_bytes()[0] == b'['
            && matches!(s.as_bytes()[1], b' ' | b'x' | b'X')
            && s.as_bytes()[2] == b']'
            && s.as_bytes()[3].is_ascii_whitespace()
        {
            s = &s[3..];
            continue;
        }
        break;
    }
    s
}

/// Strip inline Markdown syntax (`[[target|alias]]`, `[text](url)`, `**`, `` ` ``).
fn strip_inline_marks(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        // `![[...]]` or `[[...]]`
        let is_embed =
            bytes[i] == b'!' && bytes.get(i + 1) == Some(&b'[') && bytes.get(i + 2) == Some(&b'[');
        let is_wiki = bytes[i] == b'[' && bytes.get(i + 1) == Some(&b'[');
        if is_embed || is_wiki {
            let start = i + if is_embed { 3 } else { 2 };
            if let Some(rel_end) = s[start..].find("]]") {
                let inner = &s[start..start + rel_end];
                if !inner.contains(']') {
                    let display = if let Some((_, alias)) = inner.split_once('|') {
                        alias
                    } else if let Some((target, _)) = inner.split_once('#') {
                        target
                    } else {
                        inner
                    };
                    out.push_str(display);
                    i = start + rel_end + 2;
                    continue;
                }
            }
        }
        // `[text](url)`
        if bytes[i] == b'['
            && let Some(rel_br) = s[i + 1..].find(']')
        {
            let after_br = i + 1 + rel_br + 1;
            if bytes.get(after_br) == Some(&b'(')
                && let Some(rel_p) = s[after_br + 1..].find(')')
            {
                out.push_str(&s[i + 1..i + 1 + rel_br]);
                i = after_br + 1 + rel_p + 1;
                continue;
            }
        }
        // `**bold**`, but not Python's `a ** b` or `**kwargs`
        if let Some(rest) = s[i..].strip_prefix("**")
            && let Some(end) = rest.find("**")
            && end > 0
            && !rest.starts_with(char::is_whitespace)
            && !rest[..end].ends_with(|c: char| c.is_whitespace() || matches!(c, ',' | '('))
        {
            out.push_str(&strip_inline_marks(&rest[..end]));
            i += end + 4;
            continue;
        }
        if bytes[i] == b'`' {
            i += 1;
            continue;
        }
        let ch = s[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// A search snippet as one line for the agent: keep hit lines (or the
/// first line), strip Markdown and the STX/ETX highlights (marking them would
/// alter code), and collapse whitespace.
fn format_search_snippet(snippet: &str) -> String {
    let lines: Vec<&str> = snippet
        .split('\n')
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    let hit_lines: Vec<&str> = lines
        .iter()
        .copied()
        .filter(|l| l.contains(HIT_START))
        .collect();
    let chosen: &[&str] = if hit_lines.is_empty() {
        &lines[..lines.len().min(1)]
    } else {
        &hit_lines
    };
    let plain = chosen
        .iter()
        .map(|l| strip_inline_marks(strip_line_marks(l)))
        .collect::<Vec<_>>()
        .join(" ");

    let plain = plain.replace([HIT_START, HIT_END], "");
    plain.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub(super) fn run_search_vault(vault: &Vault, args: &Value) -> Reply {
    let query = args
        .get("query")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if query.is_empty() {
        return Reply::error("Give words to search for");
    }
    let limit = args
        .get("limit")
        .and_then(Value::as_f64)
        .filter(|&n| n.is_finite() && n > 0.0)
        .map_or(SEARCH_DEFAULT_LIMIT, |n| {
            (n.floor() as usize).min(SEARCH_MAX_LIMIT)
        });

    let mut hits = Vec::new();
    if let Err(e) = vault.search(query, limit, |hit| {
        hits.push(hit);
        ControlFlow::Continue(())
    }) {
        return Reply::error(e.to_string());
    }
    if hits.is_empty() {
        return Reply::ok(format!("Nothing in the vault matches “{query}”."));
    }
    let noun = if hits.len() == 1 { "match" } else { "matches" };
    let mut out = format!("{} {noun}, best first:", hits.len());
    for hit in &hits {
        let where_str = if orchid_core::is_pdf(&hit.path) {
            format!("page {}", hit.line + 1)
        } else {
            format!("line {}", hit.line + 1)
        };
        let text = format_search_snippet(&hit.snippet);
        out.push_str(&format!("\n- {} ({where_str}): {text}", hit.path));
    }
    Reply::ok(out)
}

pub(super) fn run_note_links(vault: &Vault, args: &Value) -> Reply {
    let path = match tool_path(vault, args, "file") {
        Ok(p) => p,
        Err(reply) => return reply,
    };
    let found = linked_files(vault, &path)
        .and_then(|out| Ok((out, linking_notes(vault, &path)?, vault.dead_links()?)));
    let (outgoing, backlinks, dead) = match found {
        Ok(found) => found,
        Err(e) => return Reply::error(e.to_string()),
    };
    let broken: Vec<String> = dead
        .iter()
        .filter(|l| l.path == path)
        .map(|l| format!("- line {}: {}", l.line + 1, l.target))
        .collect();
    let broken_section = if broken.is_empty() {
        String::new()
    } else {
        format!(
            "\n\nBroken links ({}):\n{}",
            broken.len(),
            broken.join("\n")
        )
    };

    let out_section = if outgoing.is_empty() {
        "Outgoing links: none".to_owned()
    } else {
        let list = outgoing
            .iter()
            .map(|p| format!("- {p}"))
            .collect::<Vec<_>>()
            .join("\n");
        format!("Outgoing links ({}):\n{list}", outgoing.len())
    };
    let back_section = if backlinks.is_empty() {
        "Backlinks: none".to_owned()
    } else {
        let list = backlinks
            .iter()
            .map(|p| format!("- {p}"))
            .collect::<Vec<_>>()
            .join("\n");
        format!("Backlinks ({}):\n{list}", backlinks.len())
    };
    Reply::ok(format!("{out_section}{broken_section}\n\n{back_section}"))
}

fn json_positive_int(v: Option<&Value>) -> Option<usize> {
    let n = v?.as_f64()?;
    if !n.is_finite() || n.fract() != 0.0 || n < 1.0 {
        return None;
    }
    Some(n as usize)
}

pub(super) fn run_read_pdf_pages(vault: &Vault, args: &Value) -> Reply {
    let path = match tool_path(vault, args, "PDF") {
        Ok(p) => p,
        Err(reply) => return reply,
    };
    if !orchid_core::is_pdf(&path) {
        return Reply::error(format!("“{path}” isn't a PDF"));
    }
    let Some(from) = json_positive_int(args.get("from")) else {
        return Reply::error(
            "Expected 1-based integer page numbers `from` (and optional `to` >= `from`)",
        );
    };
    let raw_to = match args.get("to") {
        None | Some(Value::Null) => from,
        other => match json_positive_int(other) {
            Some(n) if n >= from => n,
            _ => {
                return Reply::error(
                    "Expected 1-based integer page numbers `from` (and optional `to` >= `from`)",
                );
            }
        },
    };
    let to = raw_to.min(from + PDF_MAX_PAGES_PER_CALL - 1);
    let capped = if raw_to > to {
        format!(" (capped to {PDF_MAX_PAGES_PER_CALL} pages: {from}–{to})")
    } else {
        String::new()
    };

    let file = match crate::textbook::resolve_vault_pdf(vault, &path) {
        Ok(f) => f,
        Err(msg) => return Reply::error(msg),
    };
    let Some((total_pages, pages)) = crate::pdf_search::read_pdf_pages(&file, from, to) else {
        return Reply::error(format!("“{path}” couldn't be read"));
    };
    let text = crate::pdf_search::format_pdf_pages(pages.iter().map(|(p, t)| (*p, t.as_str())));
    if text.is_empty() {
        return if total_pages > 0 {
            Reply::ok(format!(
                "No text found on pages {from}–{to} of “{path}” (document has {total_pages} pages)."
            ))
        } else {
            Reply::ok(format!("“{path}” has no text layer (it may be scanned)."))
        };
    }
    let body = if text.chars().count() > PDF_MAX_CHARS_PER_CALL {
        let prefix: String = text.chars().take(PDF_MAX_CHARS_PER_CALL - 1).collect();
        // Which page it stops on: the last `[Page N]` that made it in.
        let last = prefix
            .lines()
            .rev()
            .find_map(|l| l.strip_prefix("[Page ")?.strip_suffix(']'))
            .unwrap_or("the first");
        format!(
            "{}…\n\n(Cut short during page {last}: ask for fewer pages to read on from there.)",
            prefix.trim_end()
        )
    } else {
        text
    };
    Reply::ok(format!("Pages {from}–{to} of “{path}”{capped}:\n\n{body}"))
}

fn textbook_path(vault: &Vault, args: &Value) -> Result<String, Reply> {
    let raw = args
        .get("path")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let path = Path::new(raw);
    let relative = path.strip_prefix(vault.root()).unwrap_or(path);
    let rel = relative.to_str().unwrap_or_default();
    if !crate::textbook::markdown_book_path(rel)
        || raw.contains("//")
        || raw.split('/').any(|part| matches!(part, "." | ".."))
    {
        return Err(Reply::error(
            "Select a Markdown book in Books/ or Textbooks/ or named *.book.md or *.textbook.md.",
        ));
    }
    if let Some(pdf) = args.get("pdf_path").and_then(Value::as_str) {
        let name = pdf.to_ascii_lowercase();
        if name.contains(".notebook") || name.contains(".ipynb") {
            return Err(Reply::error("Notebooks cannot be textbook references."));
        }
    }
    Ok(rel.to_owned())
}

fn textbook_pdf_path(vault: &Vault, args: &Value) -> Result<Option<String>, Reply> {
    match args.get("pdf_path").and_then(Value::as_str) {
        Some(raw) if !raw.trim().is_empty() => vault_relative(vault.root(), raw)
            .map(Some)
            .map_err(|()| Reply::error(format!("“{raw}” isn't in the vault"))),
        _ => Ok(None),
    }
}

pub(super) fn run_audit_textbook_note(vault: &Vault, args: &Value) -> Reply {
    let path = match textbook_path(vault, args) {
        Ok(p) => p,
        Err(reply) => return reply,
    };
    let pdf_path = match textbook_pdf_path(vault, args) {
        Ok(p) => p,
        Err(reply) => return reply,
    };
    let request = crate::textbook::snapshot::AuditRequest {
        path: &path,
        pdf_path: pdf_path.as_deref(),
        from_line: json_positive_int(args.get("from_line")),
        to_line: json_positive_int(args.get("to_line")),
        summary_only: args["summary_only"] == true,
        queue_offset: args["queue_offset"].as_u64().unwrap_or(0) as usize,
        queue_from_line: json_positive_int(args.get("queue_from_line")),
        queue_to_line: json_positive_int(args.get("queue_to_line")),
    };
    match crate::textbook::snapshot::audit(vault, &request) {
        Ok(report) => Reply::ok(report.to_string()),
        Err(err) => Reply::error(err),
    }
}

pub(super) fn run_repair_textbook_passages(vault: &Vault, args: &Value) -> Reply {
    let path = match textbook_path(vault, args) {
        Ok(path) => path,
        Err(err) => return err,
    };
    match crate::textbook::manual::repair(vault, &path, args) {
        Ok(result) => Reply::ok(result.to_string()),
        Err(err) => Reply::error(err),
    }
}

pub(super) fn run_fix_textbook_note(vault: &Vault, args: &Value) -> Reply {
    let path = match textbook_path(vault, args) {
        Ok(p) => p,
        Err(reply) => return reply,
    };
    let opts = crate::textbook::FixOptions::from_args(args);
    let pdf_path = match textbook_pdf_path(vault, args) {
        Ok(p) => p,
        Err(reply) => return reply,
    };
    match crate::textbook::fix_note(vault.root(), &path, &opts, pdf_path.as_deref()) {
        Ok(mut result) => {
            if args["summary_only"] == true {
                if let Some(quality) = result["quality"].as_object_mut() {
                    quality.retain(|k, _| {
                        matches!(
                            k.as_str(),
                            "stats"
                                | "preservation"
                                | "unavailable"
                                | "pdfAvailable"
                                | "rejected"
                                | "listingContinuations"
                        )
                    });
                    if let Some(rows) = quality
                        .get("listingContinuations")
                        .and_then(Value::as_array)
                    {
                        quality.insert(
                            "listingContinuations".into(),
                            json!({"total": rows.len(), "sample": &rows[..rows.len().min(4)]}),
                        );
                    }
                }
                for key in ["boldEvidence", "unmatchedCallouts", "strippedHeaderTexts"] {
                    if let Some(rows) = result[key].as_array() {
                        result[key] =
                            json!({"total":rows.len(), "sample":&rows[..rows.len().min(4)]});
                    }
                }
                return Reply::ok(result.to_string());
            }
            Reply::ok(serde_json::to_string_pretty(&result).unwrap_or_else(|_| result.to_string()))
        }
        Err(err) => Reply::error(err),
    }
}

pub(super) fn run_extract_pdf_figure(vault: &Vault, args: &Value) -> Reply {
    use base64::Engine as _;
    let note_path = match args.get("note_path").and_then(Value::as_str) {
        Some(raw) => match vault_relative(vault.root(), raw) {
            Ok(p) => p,
            Err(()) => return Reply::error("Expected a vault-relative `note_path`."),
        },
        None => return Reply::error("Expected `note_path`."),
    };
    let pdf_path = match textbook_pdf_path(vault, args) {
        Ok(p) => p,
        Err(reply) => return reply,
    };
    let Some(page) = json_positive_int(args.get("page")) else {
        return Reply::error("Expected a 1-based integer `page`.");
    };
    let figure = args.get("figure").and_then(Value::as_str);
    let width = match args.get("width") {
        None | Some(Value::Null) => None,
        other => match json_positive_int(other) {
            Some(n) => Some(n),
            None => return Reply::error("Expected a positive integer `width`."),
        },
    };
    let preview_only = args
        .get("preview_only")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    match crate::textbook::figures::extract_figure(
        vault,
        crate::textbook::figures::ExtractRequest {
            note_path: &note_path,
            pdf_path: pdf_path.as_deref(),
            page,
            figure,
            crop: args.get("crop"),
            width,
            preview_only,
        },
    ) {
        Ok(res) => {
            let images = res
                .preview_png
                .into_iter()
                .map(|bytes| ReplyImage {
                    data: base64::engine::general_purpose::STANDARD.encode(bytes),
                    mime_type: "image/png".to_owned(),
                })
                .collect();
            Reply {
                text: serde_json::to_string_pretty(&res.metadata)
                    .unwrap_or_else(|_| res.metadata.to_string()),
                is_error: false,
                images,
            }
        }
        Err(err) => Reply::error(err),
    }
}

#[cfg(test)]
mod tests {
    use super::super::handle_backend_tool_with_vault;
    use super::*;

    #[test]
    fn a_snippet_keeps_code_as_written() {
        let snippet = format!("def {HIT_START}__init__{HIT_END}(self, **kwargs): return 2 ** 3");
        assert_eq!(
            format_search_snippet(&snippet),
            "def __init__(self, **kwargs): return 2 ** 3"
        );
        let bold = format!("- see **the {HIT_START}dice{HIT_END}** in [[Games|games]]");
        assert_eq!(format_search_snippet(&bold), "see the dice in games");
        assert_eq!(
            format_search_snippet("f(*args, **a, **b)"),
            "f(*args, **a, **b)"
        );
    }

    #[test]
    fn backend_search_and_links_tools_answer_directly_from_vault() {
        let dir = tempfile::tempdir().unwrap();
        let cache = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("alpha.md"),
            "# Alpha\n\nSee [[beta]] for quantum notes.\n\nAnd [[gone]].\n",
        )
        .unwrap();
        std::fs::write(
            dir.path().join("beta.md"),
            "# Beta\n\nQuantum mechanics overview.\n",
        )
        .unwrap();
        let vault = Vault::open(
            dir.path(),
            cache.path(),
            orchid_core::VaultOptions {
                watch: false,
                background: false,
                ..Default::default()
            },
        )
        .unwrap();

        let search =
            handle_backend_tool_with_vault(&vault, "search_vault", &json!({"query": "quantum"}))
                .unwrap();
        assert!(!search.is_error);
        assert!(search.text.contains("alpha.md"));
        assert!(search.text.contains("beta.md"));
        assert!(!search.text.contains("**"));
        assert!(!search.text.contains([HIT_START, HIT_END]));

        let links =
            handle_backend_tool_with_vault(&vault, "note_links", &json!({"path": "alpha.md"}))
                .unwrap();
        assert!(!links.is_error);
        assert!(links.text.contains("Outgoing links (1):\n- beta.md"));
        assert!(links.text.contains("Broken links (1):\n- line 5: gone"));
        assert!(links.text.contains("Backlinks: none"));

        let back =
            handle_backend_tool_with_vault(&vault, "note_links", &json!({"path": "beta.md"}))
                .unwrap();
        assert!(!back.is_error);
        assert!(back.text.contains("Backlinks (1):\n- alpha.md"));

        let escaped =
            handle_backend_tool_with_vault(&vault, "note_links", &json!({"path": "../outside.md"}))
                .unwrap();
        assert!(escaped.is_error);

        let not_pdf = handle_backend_tool_with_vault(
            &vault,
            "read_pdf_pages",
            &json!({"path": "alpha.md", "from": 1}),
        )
        .unwrap();
        assert!(not_pdf.is_error);
        assert!(not_pdf.text.contains("isn't a PDF"));

        std::fs::write(
            vault.root().join("alpha.book.md"),
            "# Chapter 1. Alpha\n\nSee [[beta]] for quantum notes.\n",
        )
        .unwrap();
        for tool in [
            "audit_textbook_note",
            "fix_textbook_note",
            "repair_textbook_passages",
        ] {
            for path in [
                "alpha.md",
                "Books/study.notebook",
                "Books/study.Notebook.md",
                "other/../alpha.book.md",
            ] {
                let reply =
                    handle_backend_tool_with_vault(&vault, tool, &json!({"path": path})).unwrap();
                assert!(reply.is_error, "{tool}: {path}");
            }
        }
        let audit = handle_backend_tool_with_vault(
            &vault,
            "audit_textbook_note",
            &json!({"path": "alpha.book.md"}),
        )
        .unwrap();
        assert!(!audit.is_error);
        let audit_json: Value = serde_json::from_str(&audit.text).unwrap();
        assert!(audit_json.get("figures").is_some());
        assert!(audit_json.get("equations").is_some());
        assert!(audit_json.get("crossRefs").is_some());
        assert!(audit_json.get("structure").is_some());
        assert!(audit_json.get("chapters").is_some());
        assert!(audit_json["revision"].is_string());
        assert!(audit_json["reviewQueue"].is_array());
        let stale =
            run_repair_textbook_passages(&vault, &json!({"path":"alpha.book.md","revision":"old"}));
        assert!(stale.is_error && stale.text.contains("Stale"));

        let fix = handle_backend_tool_with_vault(
            &vault,
            "fix_textbook_note",
            &json!({"path": "alpha.book.md", "dry_run": true}),
        )
        .unwrap();
        assert!(!fix.is_error);
        let fix_json: Value = serde_json::from_str(&fix.text).unwrap();
        assert_eq!(fix_json["changed"], json!(false));
        assert_eq!(fix_json["dryRun"], json!(true));
        let brief = run_fix_textbook_note(
            &vault,
            &json!({"path":"alpha.book.md","dry_run":true,"summary_only":true}),
        );
        let brief: Value = serde_json::from_str(&brief.text).unwrap();
        assert_eq!(
            brief["quality"]["preservation"],
            fix_json["quality"]["preservation"]
        );
        assert!(brief["quality"].get("native").is_none());
        assert!(brief["boldEvidence"]["total"].is_number());

        let audit_escaped = handle_backend_tool_with_vault(
            &vault,
            "audit_textbook_note",
            &json!({"path": "../outside.md"}),
        )
        .unwrap();
        assert!(audit_escaped.is_error);

        // UI-only tools return None so they still route to the WebView.
        assert!(handle_backend_tool_with_vault(&vault, "run_block", &json!({})).is_none());
    }
}
