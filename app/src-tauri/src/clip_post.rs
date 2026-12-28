//! Off-main-thread post-processing for clipped Markdown notes:
//! 1. Extracts remote `http(s)://` image URLs, downloads them in parallel (a
//!    page clipped in the app: `.attachments/<note's path>`; a note from
//!    `orchid://new`: `<note_folder>/assets`), and rewrites links to local
//!    vault paths.
//! 2. Formats fenced code blocks with Orchid's installed formatters
//!    (`deno fmt`, `ruff`, `rustfmt`, etc.), four blocks at a time, with a
//!    fast Rust SVG/XML indenter fallback.

use std::collections::HashMap;
use std::ffi::OsStr;
use std::path::Path;

use orchid_api::{CmdError, CmdResult};
use orchid_run::format::Formatters;
use orchid_run::run::Runs;
use tauri::{AppHandle, Manager, Runtime};

use crate::CoreResultExt as _;
use crate::shell::Shell;
use crate::websites;

/// Fast zero-allocation check for whether `markdown` contains any `data:image/` URL.
pub fn has_data_image_url(markdown: &str) -> bool {
    markdown
        .as_bytes()
        .windows(11)
        .any(|w| w.eq_ignore_ascii_case(b"data:image/"))
}

fn is_data_image_url(raw: &str) -> bool {
    let lower = raw.to_ascii_lowercase();
    let Some(after) = lower.strip_prefix("data:image/") else {
        return false;
    };
    let Some((subtype, _rest)) = after.split_once(";base64,") else {
        return false;
    };
    !subtype.is_empty()
        && subtype
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'.' | b'-'))
}

fn is_clip_image_url(raw: &str) -> bool {
    let lower = raw.get(..10).unwrap_or(raw).to_ascii_lowercase();
    lower.starts_with("http://") || lower.starts_with("https://") || is_data_image_url(raw)
}

/// The Markdown image (`![alt](url "title")`) starting at byte `at`, as its
/// alt text, its URL and where it ends. Brackets may stand in the alt text,
/// the URL (balanced) and the title.
fn markdown_image(markdown: &str, at: usize) -> Option<(&str, &str, usize)> {
    let alt_from = at + 2;
    let bytes = markdown.as_bytes();
    if !markdown[at..].starts_with("![") {
        return None;
    }
    let balanced = |from: usize, open: u8, close: u8, stops: fn(u8) -> bool| {
        let mut depth = 0usize;
        let mut i = from;
        while i < bytes.len() && !stops(bytes[i]) {
            match bytes[i] {
                b'\\' => i += 1,
                b if b == open => depth += 1,
                b if b == close && depth == 0 => break,
                b if b == close => depth -= 1,
                _ => {}
            }
            i += 1;
        }
        i.min(bytes.len())
    };
    let alt_to = balanced(alt_from, b'[', b']', |b| b == b'\n');
    if !markdown.get(alt_to..)?.starts_with("](") {
        return None;
    }
    let spaces = |from: usize| {
        from + bytes[from..]
            .iter()
            .take_while(|b| b.is_ascii_whitespace())
            .count()
    };
    let url_from = spaces(alt_to + 2);
    let url_to = balanced(url_from, b'(', b')', |b| b.is_ascii_whitespace());
    let mut end = spaces(url_to);
    if let Some(&quote @ (b'"' | b'\'')) = bytes.get(end) {
        end += 1;
        while bytes.get(end).is_some_and(|&b| b != quote) {
            end += if bytes[end] == b'\\' { 2 } else { 1 };
        }
        end = spaces((end + 1).min(bytes.len()));
    }
    (bytes.get(end) == Some(&b')')).then(|| {
        (
            &markdown[alt_from..alt_to],
            &markdown[url_from..url_to],
            end + 1,
        )
    })
}

/// Extract unique remote `http(s)://` or `data:image/...;base64,...` image URLs
/// from Markdown `![alt](url)` and HTML `<img src="url">` tags.
pub fn extract_remote_image_urls(markdown: &str) -> Vec<String> {
    let mut urls = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut push = |raw: &str| {
        if is_clip_image_url(raw) && seen.insert(raw.to_string()) {
            urls.push(raw.to_string());
        }
    };

    // Scan `![...](url)`
    let bytes = markdown.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'!'
            && let Some((_, url, end)) = markdown_image(markdown, i)
        {
            push(url);
            i = end;
            continue;
        }
        i += 1;
    }

    // Scan `<img ... src="url">` only when an `<img` tag is actually present,
    // avoiding a full-document lowercase allocation on pure-Markdown clips.
    if bytes.windows(4).any(|w| w.eq_ignore_ascii_case(b"<img")) {
        let lower = markdown.to_ascii_lowercase();
        let mut pos = 0;
        while let Some(rel) = lower[pos..].find("<img") {
            let start = pos + rel;
            let Some(end_rel) = markdown[start..].find('>') else {
                break;
            };
            let tag = &markdown[start..start + end_rel];
            let tag_lower = &lower[start..start + end_rel];
            if let Some(src_pos) = tag_lower.find("src=") {
                let rest = &tag[src_pos + 4..];
                if let Some(quote) = rest.chars().next().filter(|&c| c == '"' || c == '\'')
                    && let Some(end_q) = rest[1..].find(quote)
                {
                    push(&rest[1..1 + end_q]);
                }
            }
            pos = start + end_rel + 1;
        }
    }

    urls
}

/// What can't stand as it is in a Markdown link's address or an HTML
/// attribute: a `%` would be decoded, a `)` or quote would end it, and `#` or
/// `?` would cut the path short.
const LINK_PATH: &percent_encoding::AsciiSet = &percent_encoding::CONTROLS
    .add(b' ')
    .add(b'%')
    .add(b'(')
    .add(b')')
    .add(b'<')
    .add(b'>')
    .add(b'"')
    .add(b'\'')
    .add(b'#')
    .add(b'?')
    .add(b'\\');

fn encode_vault_path(path: &str) -> String {
    percent_encoding::utf8_percent_encode(path, LINK_PATH).to_string()
}

/// Rewrite localized image URLs in `markdown` to their vault-relative paths.
pub fn rewrite_image_urls(markdown: &str, mapping: &HashMap<String, String>) -> String {
    if mapping.is_empty() {
        return markdown.to_string();
    }
    let mut out = String::with_capacity(markdown.len());
    let mut cursor = 0usize;
    let bytes = markdown.as_bytes();
    while cursor < bytes.len() {
        if bytes[cursor] == b'!'
            && let Some((alt, url, end)) = markdown_image(markdown, cursor)
            && let Some(local) = mapping.get(url)
        {
            // `[![[x.png]]](page)` isn't a linked picture; `[![](x.png)](page)` is.
            let in_link = out.ends_with('[') && markdown[end..].starts_with("](");
            out.push_str(&if alt.trim().is_empty() && !in_link {
                format!("![[{local}]]")
            } else {
                let encoded = encode_vault_path(local);
                format!("![{alt}]({encoded})")
            });
            cursor = end;
            continue;
        }
        if bytes[cursor..].len() >= 4
            && bytes[cursor..cursor + 4].eq_ignore_ascii_case(b"<img")
            && let Some(end_rel) = markdown[cursor..].find('>')
        {
            let tag = &markdown[cursor..cursor + end_rel + 1];
            let tag_lower = tag.to_ascii_lowercase();
            if let Some(src_pos) = tag_lower.find("src=") {
                let rest = &tag[src_pos + 4..];
                if let Some(quote) = rest.chars().next().filter(|&c| c == '"' || c == '\'')
                    && let Some(end_q) = rest[1..].find(quote)
                {
                    let url = &rest[1..1 + end_q];
                    let replacement = mapping.get(url).map(|local| encode_vault_path(local));
                    if let Some(rep) = replacement {
                        let prefix = &tag[..src_pos + 4];
                        let suffix = &rest[1 + end_q..];
                        out.push_str(prefix);
                        out.push(quote);
                        out.push_str(&rep);
                        out.push_str(suffix);
                        cursor += end_rel + 1;
                        continue;
                    }
                }
            }
        }
        let ch = markdown[cursor..].chars().next().unwrap();
        out.push(ch);
        cursor += ch.len_utf8();
    }
    out
}

/// Fast O(n) Rust indenter for minified single-line SVG/HTML blocks when no
/// external formatter is available.
pub fn pretty_format_svg_rust(raw: &str) -> String {
    if raw.contains('\n') || raw.len() < 120 {
        return raw.to_string();
    }
    let mut out = String::with_capacity(raw.len() + raw.len() / 8);
    let mut depth: usize = 0;
    let bytes = raw.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let start = i;
        if bytes[i] == b'<' {
            while i < bytes.len() && bytes[i] != b'>' {
                i += 1;
            }
            if i < bytes.len() {
                i += 1;
            }
            // If immediately followed by short text + matching closing tag on same piece, keep inline.
            let token = raw[start..i].trim();
            let is_closing = token.starts_with("</");
            let is_self_closing =
                token.ends_with("/>") || token.starts_with("<!") || token.starts_with("<?");
            if is_closing {
                depth = depth.saturating_sub(1);
            }
            if !out.is_empty() {
                out.push('\n');
            }
            for _ in 0..depth {
                out.push_str("  ");
            }
            out.push_str(token);
            if !is_closing && !is_self_closing {
                depth += 1;
            }
        } else {
            while i < bytes.len() && bytes[i] != b'<' {
                i += 1;
            }
            let text = raw[start..i].trim();
            if !text.is_empty() {
                out.push_str(text);
            }
        }
    }
    out
}

struct FencedSpan {
    /// Byte range of the code body (excluding opening and closing fence lines).
    body_start: usize,
    body_end: usize,
    lang: String,
}

fn find_fenced_blocks(markdown: &str) -> Vec<FencedSpan> {
    let mut spans = Vec::new();
    let mut offset = 0usize;
    let mut open: Option<(u8, usize, String, usize)> = None;

    for line in markdown.split_inclusive('\n') {
        let stripped = line.strip_suffix('\n').unwrap_or(line);
        let stripped = stripped.strip_suffix('\r').unwrap_or(stripped);
        let trimmed = stripped.trim_start_matches(' ');
        let indent = stripped.len() - trimmed.len();

        if indent <= 3 {
            let first = trimmed.as_bytes().first().copied();
            if matches!(first, Some(b'`') | Some(b'~')) {
                let ch = first.unwrap();
                let count = trimmed.bytes().take_while(|&b| b == ch).count();
                if count >= 3 {
                    if let Some((och, ocount, ref lang, body_start)) = open {
                        if ch == och && count >= ocount && trimmed[count..].trim().is_empty() {
                            if !lang.is_empty() && offset >= body_start {
                                spans.push(FencedSpan {
                                    body_start,
                                    body_end: offset,
                                    lang: lang.clone(),
                                });
                            }
                            open = None;
                            offset += line.len();
                            continue;
                        }
                    } else {
                        let info = trimmed[count..].trim();
                        let lang = info
                            .split_whitespace()
                            .next()
                            .unwrap_or("")
                            .to_ascii_lowercase();
                        open = Some((ch, count, lang, offset + line.len()));
                        offset += line.len();
                        continue;
                    }
                }
            }
        }
        offset += line.len();
    }
    spans
}

/// Format all fenced code blocks in `markdown` off the main thread.
pub async fn format_markdown_code_blocks(
    markdown: &str,
    note_file: Option<&Path>,
    formatters: &Formatters,
    path_env: &OsStr,
) -> String {
    let spans = find_fenced_blocks(markdown);
    if spans.is_empty() {
        return markdown.to_string();
    }
    let body = |span: &FencedSpan| markdown[span.body_start..span.body_end].trim_end_matches('\n');

    let blocks = spans
        .iter()
        .map(|span| (span.lang.clone(), body(span).to_string()))
        .collect();
    let done = formatters
        .format_each(
            blocks,
            note_file.map(Path::to_path_buf),
            false,
            path_env.to_os_string(),
        )
        .await;
    let results: Vec<Option<String>> = spans
        .iter()
        .zip(done)
        .map(|(span, done)| {
            let trimmed = body(span);
            match done {
                Ok(Some(formatted)) if formatted != trimmed => Some(format!("{formatted}\n")),
                _ if (span.lang == "svg" || span.lang == "html")
                    && !trimmed.contains('\n')
                    && trimmed.len() >= 120
                    && trimmed.trim_start().starts_with("<svg") =>
                {
                    let pretty = pretty_format_svg_rust(trimmed);
                    (pretty != trimmed).then(|| format!("{pretty}\n"))
                }
                _ => None,
            }
        })
        .collect();

    if results.iter().all(Option::is_none) {
        return markdown.to_string();
    }

    let mut out = String::with_capacity(markdown.len());
    let mut cursor = 0usize;
    for (span, replacement) in spans.into_iter().zip(results) {
        if let Some(rep) = replacement {
            out.push_str(&markdown[cursor..span.body_start]);
            out.push_str(&rep);
            cursor = span.body_end;
        }
    }
    out.push_str(&markdown[cursor..]);
    out
}

fn sanitize_clip_file_name(title: &str) -> String {
    let cleaned: String = title
        .chars()
        .map(|c| {
            if matches!(
                c,
                '/' | '\\' | '?' | '%' | '*' | ':' | '|' | '"' | '<' | '>'
            ) {
                '-'
            } else {
                c
            }
        })
        .collect();
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let truncated: String = collapsed.chars().take(120).collect();
    if truncated.is_empty() {
        "Untitled".to_owned()
    } else {
        truncated
    }
}

pub(crate) async fn save_clipped_markdown<R: Runtime>(
    app: AppHandle<R>,
    folder: String,
    title: String,
    markdown: String,
) -> CmdResult<String> {
    if markdown.trim().is_empty() {
        return Err(CmdError::Io("Page had no content to clip".into()));
    }
    let target_folder = if folder.is_empty() {
        "Clippings".to_string()
    } else {
        folder
    };
    let base = sanitize_clip_file_name(&title);
    let assets_folder = format!("{}/{target_folder}/{base}", orchid_core::ATTACHMENTS);
    let default_target = format!("{target_folder}/{base}.md");

    let urls = extract_remote_image_urls(&markdown);
    let download = async {
        if urls.is_empty() {
            return HashMap::new();
        }
        websites::clip_assets(app.clone(), urls, assets_folder)
            .await
            .unwrap_or_default()
    };

    let note_file = app
        .state::<Shell>()
        .vault()
        .ok()
        .and_then(|v| v.disk_file(&default_target).ok());
    let path_env = app.state::<Runs>().search_path().clone();
    let formatters = app.state::<Formatters>();
    let format =
        format_markdown_code_blocks(&markdown, note_file.as_deref(), &formatters, &path_env);

    let (mapping, formatted) = tokio::join!(download, format);
    let markdown = rewrite_image_urls(&formatted, &mapping);

    let app_for_write = app.clone();
    crate::commands::blocking(move || {
        app_for_write
            .state::<Shell>()
            .vault()?
            .create_numbered(&default_target, markdown.as_bytes())
            .into_cmd()
    })
    .await
}

/// Tauri command: post-process Orchid Clipper Markdown (localize images and
/// format code blocks in parallel) and save the note in a single IPC call.
#[tauri::command]
pub async fn website_clip_save<R: Runtime>(
    app: AppHandle<R>,
    folder: String,
    title: String,
    markdown: String,
) -> CmdResult<String> {
    save_clipped_markdown(app, folder, title, markdown).await
}

/// The vault folder for the pictures of the note at `note_path`.
fn assets_folder<R: Runtime>(app: &AppHandle<R>, note_path: &Path) -> String {
    app.state::<Shell>()
        .info()
        .map(|v| std::path::PathBuf::from(v.root))
        .and_then(|root| note_path.strip_prefix(&root).ok().map(Path::to_path_buf))
        .and_then(|rel| rel.parent().map(|p| p.to_string_lossy().replace('\\', "/")))
        .map(|dir| {
            if dir.is_empty() {
                "assets".to_string()
            } else {
                format!("{dir}/assets")
            }
        })
        .unwrap_or_else(|| "Clippings/assets".to_string())
}

/// Moves the pictures embedded in a new note into files. They can be megabytes
/// each, so this comes before the note is opened. Returns the note's current
/// text so the follow-up polish step can reuse it without re-reading disk.
pub async fn save_embedded_images<R: Runtime>(
    app: &AppHandle<R>,
    note_path: &Path,
) -> Option<String> {
    let markdown = tokio::fs::read_to_string(note_path).await.ok()?;
    if !has_data_image_url(&markdown) {
        return Some(markdown);
    }
    let mut urls = extract_remote_image_urls(&markdown);
    urls.retain(|url| is_data_image_url(url));
    if urls.is_empty() {
        return Some(markdown);
    }
    let folder = assets_folder(app, note_path);
    if let Ok(mapping) = websites::clip_assets(app.clone(), urls, folder).await
        && !mapping.is_empty()
    {
        let rewritten = rewrite_image_urls(&markdown, &mapping);
        let _ = orchid_api::fs::write_whole(note_path, &rewritten);
        return Some(rewritten);
    }
    Some(markdown)
}

/// Background post-processor for notes created via `orchid://new`:
/// localizes remote images and formats all fenced code blocks, both at once.
pub async fn polish_clipped_note<R: Runtime>(
    app: AppHandle<R>,
    note_path: std::path::PathBuf,
    initial: Option<String>,
) {
    let original = match initial {
        Some(text) => text,
        None => match tokio::fs::read_to_string(&note_path).await {
            Ok(text) => text,
            Err(_) => return,
        },
    };

    // 1. Download remote images into `<note_folder>/assets` in parallel.
    let urls = extract_remote_image_urls(&original);
    let download = async {
        if urls.is_empty() {
            return None;
        }
        let folder = assets_folder(&app, &note_path);
        websites::clip_assets(app.clone(), urls, folder).await.ok()
    };

    // 2. Format fenced code blocks meanwhile.
    let path_env = app.state::<Runs>().search_path().clone();
    let formatters = app.state::<Formatters>();
    let format = format_markdown_code_blocks(&original, Some(&note_path), &formatters, &path_env);

    let (mapping, formatted) = tokio::join!(download, format);
    let updated = match mapping {
        Some(mapping) => rewrite_image_urls(&formatted, &mapping),
        None => formatted,
    };

    if updated != original {
        let _ =
            tokio::task::spawn_blocking(move || write_polished(&note_path, &original, &updated))
                .await;
    }
}

/// Write the polished clip, unless the note changed while it was being
/// polished (it's open, and may have been typed in and saved): then the
/// polish is merged into what's there, and dropped if they clash, so the
/// typing always wins. Written whole, through a temporary file, so the
/// watcher never sees half a note.
fn write_polished(note: &Path, original: &str, polished: &str) -> std::io::Result<()> {
    let now = std::fs::read_to_string(note)?;
    let text = if now == original {
        polished.to_string()
    } else {
        match orchid_core::merge_three_way(original, polished, &now) {
            orchid_core::MergeResult::Clean(merged) if merged != now => merged,
            _ => return Ok(()),
        }
    };
    orchid_api::fs::write_whole(note, text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_clip_file_names() {
        assert_eq!(sanitize_clip_file_name(r#"A/B: "C"?"#), "A-B- -C--");
        assert_eq!(sanitize_clip_file_name("   "), "Untitled");
        assert_eq!(sanitize_clip_file_name("  Hello   world  "), "Hello world");
    }

    #[test]
    fn extracts_and_rewrites_remote_image_urls() {
        let md = "![Hero](https://example.com/a.png)\n<img src=\"https://example.com/b.jpg\" alt=\"x\">\n![local](assets/c.png)";
        let urls = extract_remote_image_urls(md);
        assert_eq!(
            urls,
            vec!["https://example.com/a.png", "https://example.com/b.jpg"]
        );
        let mut map = HashMap::new();
        map.insert(
            "https://example.com/a.png".into(),
            "Clippings/assets/a 1.png".into(),
        );
        let rewritten = rewrite_image_urls(md, &map);
        assert!(rewritten.contains("![Hero](Clippings/assets/a%201.png)"));

        let data_url = "data:image/png;base64,iVBORw0KGgo=";
        let mixed = format!("![]({data_url})");
        assert_eq!(
            extract_remote_image_urls(&mixed),
            vec![data_url.to_string()]
        );
        let mut mixed_map = HashMap::new();
        mixed_map.insert(data_url.into(), "assets/clip.png".into());
        assert_eq!(
            rewrite_image_urls(&mixed, &mixed_map),
            "![[assets/clip.png]]"
        );
    }

    #[test]
    fn rewritten_images_survive_brackets_and_links() {
        let url = "https://e.com/a_%28b%29.png";
        let map = HashMap::from([(url.to_string(), "assets/a_(b) 50%.png".to_string())]);
        let encoded = "assets/a_%28b%29%2050%25.png";
        assert_eq!(
            rewrite_image_urls(&format!("![A]({url})"), &map),
            format!("![A]({encoded})")
        );
        assert_eq!(
            rewrite_image_urls(&format!("<img src=\"{url}\">"), &map),
            format!("<img src=\"{encoded}\">")
        );
        // A picture with no alt text inside a link stays a linked picture.
        assert_eq!(
            rewrite_image_urls(&format!("[![]({url})](https://e.com/page)"), &map),
            format!("[![]({encoded})](https://e.com/page)")
        );
    }

    #[test]
    fn images_are_rewritten_whole_with_brackets_anywhere() {
        let url = "https://e.com/a_(b).png";
        let map = HashMap::from([(url.to_string(), "assets/a.png".to_string())]);
        for (md, want) in [
            (
                format!("![A]({url} \"Uses (all)\") after"),
                "![A](assets/a.png) after",
            ),
            (format!("![A [1]]({url})."), "![A [1]](assets/a.png)."),
        ] {
            assert_eq!(extract_remote_image_urls(&md), vec![url.to_string()]);
            assert_eq!(rewrite_image_urls(&md, &map), want);
        }
        // Cut short, it isn't an image.
        for md in ["![A", "![A](", "![é](https://e.com/é.png \"é"] {
            assert_eq!(rewrite_image_urls(md, &map), md);
            assert!(extract_remote_image_urls(md).is_empty());
        }
    }

    #[test]
    fn finds_fenced_blocks_and_indents_svg() {
        let md = "Intro\n\n```svg\n<svg><g><rect/></g></svg>\n```\n\nEnd";
        let spans = find_fenced_blocks(md);
        assert_eq!(spans.len(), 1);
        assert_eq!(spans[0].lang, "svg");
        assert_eq!(
            &md[spans[0].body_start..spans[0].body_end],
            "<svg><g><rect/></g></svg>\n"
        );

        let long_svg = format!(
            "<svg viewBox=\"0 0 100 100\"><g>{}</g></svg>",
            "<rect x=\"1\" y=\"1\" width=\"10\" height=\"10\"/>".repeat(4)
        );
        let pretty = pretty_format_svg_rust(&long_svg);
        assert!(pretty.contains("\n  <g>\n    <rect"));
    }

    #[test]
    fn polish_keeps_what_was_typed_meanwhile() {
        let dir = tempfile::tempdir().unwrap();
        let note = dir.path().join("Clip.md");
        let original = "# Clip\n\n![a](https://x/a.png)\n\nBody\n";
        let polished = "# Clip\n\n![a](assets/a.png)\n\nBody\n";
        // Untouched: the polish lands.
        std::fs::write(&note, original).unwrap();
        write_polished(&note, original, polished).unwrap();
        assert_eq!(std::fs::read_to_string(&note).unwrap(), polished);
        // Typed in elsewhere: both stay.
        std::fs::write(&note, format!("{original}My note\n")).unwrap();
        write_polished(&note, original, polished).unwrap();
        assert_eq!(
            std::fs::read_to_string(&note).unwrap(),
            format!("{polished}My note\n")
        );
        // The same line edited: the typing wins.
        let typed = original.replace("![a](https://x/a.png)", "edited");
        std::fs::write(&note, &typed).unwrap();
        write_polished(&note, original, polished).unwrap();
        assert_eq!(std::fs::read_to_string(&note).unwrap(), typed);
        // Non-UTF-8 file on disk: refuse rather than overwrite.
        let raw = b"caf\xe9 notes";
        std::fs::write(&note, raw).unwrap();
        assert!(write_polished(&note, original, polished).is_err());
        assert_eq!(std::fs::read(&note).unwrap(), raw);
    }
}
