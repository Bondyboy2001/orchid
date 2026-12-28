//! HTML and SVG pages shown beside their editor, served from the vault at
//! `page://localhost/<path>` with the files they link to (by the vault's own
//! rules: nothing hidden, no symlinks). Each HTML page gets `pagePlace.js`
//! first, so its preview keeps its place when the page is drawn again.

use orchid_core::Vault;
use tauri::http::{Response, StatusCode, header};

/// Put first in every HTML page served (the mock does the same).
const PLACE: &str = include_str!("../../src/lib/pagePlace.js");

/// The answer to a `page://` request for `uri`, from `vault`.
pub fn respond(vault: Option<&Vault>, uri: &str) -> Response<Vec<u8>> {
    let found = vault.zip(vault_path(uri)).and_then(|(vault, path)| {
        let bytes = std::fs::read(vault.disk_file(&path).ok()?).ok()?;
        Some((path, bytes))
    });
    let Some((path, bytes)) = found else {
        return Response::builder()
            .status(StatusCode::NOT_FOUND)
            .body(Vec::new())
            .expect("a plain response");
    };
    let content_type = content_type(&path);
    let body = if content_type.starts_with("text/html") {
        match String::from_utf8(bytes) {
            Ok(text) => inject_script(&text, PLACE).into_bytes(),
            Err(e) => e.into_bytes(),
        }
    } else {
        bytes
    };
    Response::builder()
        .header(header::CONTENT_TYPE, content_type)
        // Drawn again after a save, it loads what it links to again too.
        .header(header::CACHE_CONTROL, "no-store")
        .body(body)
        .expect("a plain response")
}

/// Inject `<script>{script}</script>` first inside `<head>` (or `<html>`, or after doctype).
fn inject_script(html: &str, script: &str) -> String {
    let tag = format!("<script>{script}</script>");
    let find_open = |name: &[u8]| -> Option<usize> {
        let bytes = html.as_bytes();
        let mut pos = 0;
        while let Some(rel) = bytes[pos..].iter().position(|&b| b == b'<') {
            let start = pos + rel;
            let after = start + 1 + name.len();
            if after <= bytes.len()
                && bytes[start + 1..after].eq_ignore_ascii_case(name)
                && matches!(
                    bytes.get(after).copied(),
                    Some(b'>' | b' ' | b'\t' | b'\n' | b'\r')
                )
                && let Some(gt) = bytes[after..].iter().position(|&b| b == b'>')
            {
                return Some(after + gt + 1);
            }
            pos = start + 1;
        }
        None
    };
    let at = find_open(b"head")
        .or_else(|| find_open(b"html"))
        .unwrap_or(0);
    let mut out = String::with_capacity(html.len() + tag.len());
    out.push_str(&html[..at]);
    out.push_str(&tag);
    out.push_str(&html[at..]);
    out
}

/// The vault path `page://localhost/<path>` names.
fn vault_path(uri: &str) -> Option<String> {
    let url = url::Url::parse(uri).ok()?;
    let path = percent_encoding::percent_decode_str(url.path().trim_start_matches('/'))
        .decode_utf8()
        .ok()?;
    (!path.is_empty()).then(|| path.into_owned())
}

/// The type a page, or a file it links to, is served as.
fn content_type(path: &str) -> &'static str {
    let ext = path
        .rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "json" => "application/json",
        "txt" | "md" => "text/plain; charset=utf-8",
        "csv" => "text/csv; charset=utf-8",
        "xml" => "application/xml",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "pdf" => "application/pdf",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "wasm" => "application/wasm",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vault() -> (tempfile::TempDir, Vault) {
        let dir = tempfile::tempdir().unwrap();
        let cache = dir.path().join("cache");
        let at = |p: &str| dir.path().join("vault").join(p);
        std::fs::create_dir_all(at("cv")).unwrap();
        std::fs::create_dir_all(at(".secret")).unwrap();
        std::fs::write(
            at("cv/CV page.html"),
            "<!doctype html><html><head><title>CV</title></head><h1>Harry</h1></html>",
        )
        .unwrap();
        std::fs::write(at("cv/style.css"), "h1 { color: red }").unwrap();
        std::fs::write(at(".secret/key.txt"), "x").unwrap();
        let root = dir.path().join("vault");
        let opts = orchid_core::VaultOptions {
            watch: false,
            background: false,
            ..Default::default()
        };
        let vault = Vault::open(&root, &cache, opts).unwrap();
        (dir, vault)
    }

    fn body(r: &Response<Vec<u8>>) -> String {
        String::from_utf8_lossy(r.body()).into_owned()
    }

    #[test]
    fn serves_a_page_with_its_place_keeper_first_in_its_head() {
        let (_dir, vault) = vault();
        let r = respond(Some(&vault), "page://localhost/cv/CV%20page.html");
        assert_eq!(r.status(), StatusCode::OK);
        assert_eq!(
            r.headers()[header::CONTENT_TYPE],
            "text/html; charset=utf-8"
        );
        assert_eq!(r.headers()[header::CACHE_CONTROL], "no-store");
        assert!(
            body(&r).starts_with(&format!(
                "<!doctype html><html><head><script>{PLACE}</script><title>"
            )),
            "{}",
            body(&r)
        );
    }

    #[test]
    fn serves_the_files_a_page_links_to_as_they_are() {
        let (_dir, vault) = vault();
        let r = respond(Some(&vault), "page://localhost/cv/style.css");
        assert_eq!(r.headers()[header::CONTENT_TYPE], "text/css; charset=utf-8");
        assert_eq!(body(&r), "h1 { color: red }");
    }

    #[test]
    fn hidden_missing_and_vaultless_files_are_not_found() {
        let (_dir, vault) = vault();
        for uri in [
            "page://localhost/.secret/key.txt",
            "page://localhost/cv/gone.css",
            "page://localhost/",
        ] {
            assert_eq!(
                respond(Some(&vault), uri).status(),
                StatusCode::NOT_FOUND,
                "{uri}"
            );
        }
        let none = respond(None, "page://localhost/cv/style.css");
        assert_eq!(none.status(), StatusCode::NOT_FOUND);
    }
}
