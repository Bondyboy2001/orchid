//! `ruff server`, kept running to format Python in the house style.

use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::Stdio;

use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

use super::house_style_settings;

/// A persistent `ruff server` process configured with Orchid's house style.
/// Its stdin closing (or Drop via `kill_on_drop`) ends it.
pub(in crate::format) struct RuffServer {
    _child: tokio::process::Child,
    stdin: tokio::process::ChildStdin,
    stdout: BufReader<tokio::process::ChildStdout>,
    pub(super) program: PathBuf,
    pub(super) cwd: PathBuf,
    next_id: u64,
    seq: u64,
}

impl RuffServer {
    pub(super) async fn start(
        program: &Path,
        path_env: &OsStr,
        cwd: &Path,
    ) -> Result<RuffServer, ()> {
        let mut child = tokio::process::Command::new(program);
        child
            .arg("server")
            .env("PATH", path_env)
            .current_dir(cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        let mut child = child.spawn().map_err(|_| ())?;
        let stdin = child.stdin.take().ok_or(())?;
        let stdout = BufReader::new(child.stdout.take().ok_or(())?);
        let mut server = RuffServer {
            _child: child,
            stdin,
            stdout,
            program: program.to_path_buf(),
            cwd: cwd.to_path_buf(),
            next_id: 1,
            seq: 0,
        };
        let init = serde_json::json!({
            "processId": null,
            "rootUri": url::Url::from_directory_path(cwd).map_err(|_| ())?.as_str(),
            "capabilities": { "textDocument": { "diagnostic": {} } },
            "initializationOptions": { "settings": house_style_settings(cwd) }
        });
        server.request("initialize", init).await?;
        server.notify("initialized", serde_json::json!({})).await?;
        Ok(server)
    }

    async fn send_json(&mut self, value: &serde_json::Value) -> Result<(), ()> {
        let body = serde_json::to_string(value).map_err(|_| ())?;
        let frame = format!("Content-Length: {}\r\n\r\n{body}", body.len());
        self.stdin
            .write_all(frame.as_bytes())
            .await
            .map_err(|_| ())?;
        self.stdin.flush().await.map_err(|_| ())
    }

    async fn notify(&mut self, method: &str, params: serde_json::Value) -> Result<(), ()> {
        self.send_json(&serde_json::json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        }))
        .await
    }

    async fn read_message(&mut self) -> Result<serde_json::Value, ()> {
        let mut len: Option<usize> = None;
        let mut line = String::new();
        loop {
            line.clear();
            let n = self.stdout.read_line(&mut line).await.map_err(|_| ())?;
            if n == 0 {
                return Err(());
            }
            let header = line.trim_end_matches(['\r', '\n']);
            if header.is_empty() {
                if len.is_some() {
                    break;
                }
                continue;
            }
            if let Some((k, v)) = header.split_once(':')
                && k.trim().eq_ignore_ascii_case("content-length")
            {
                len = v.trim().parse().ok();
            }
        }
        let mut body = vec![0u8; len.ok_or(())?];
        self.stdout.read_exact(&mut body).await.map_err(|_| ())?;
        serde_json::from_slice(&body).map_err(|_| ())
    }

    async fn request(
        &mut self,
        method: &str,
        params: serde_json::Value,
    ) -> Result<serde_json::Value, ()> {
        let id = self.next_id;
        self.next_id += 1;
        self.send_json(&serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        }))
        .await?;
        loop {
            let msg = self.read_message().await?;
            if msg.get("method").is_some() && msg.get("id").is_some() {
                // Reply null to any server-initiated request so it doesn't stall.
                let _ = self
                    .send_json(&serde_json::json!({
                        "jsonrpc": "2.0",
                        "id": msg["id"],
                        "result": null,
                    }))
                    .await;
                continue;
            }
            if msg.get("id").and_then(serde_json::Value::as_u64) == Some(id) {
                if msg.get("error").is_some() {
                    return Err(());
                }
                return Ok(msg
                    .get("result")
                    .cloned()
                    .unwrap_or(serde_json::Value::Null));
            }
        }
    }

    pub(super) async fn format(
        &mut self,
        code: &str,
        named: &str,
        has_imports: bool,
    ) -> Result<Result<String, String>, ()> {
        self.seq += 1;
        let ext = if named.ends_with(".pyi") { "pyi" } else { "py" };
        let uri =
            url::Url::from_file_path(self.cwd.join(format!("orchid_ruff_{}.{ext}", self.seq)))
                .map_err(|_| ())?
                .to_string();
        let mut cur = if code.ends_with('\n') {
            code.to_string()
        } else {
            format!("{code}\n")
        };
        let mut version = 1u64;
        self.notify(
            "textDocument/didOpen",
            serde_json::json!({
                "textDocument": {
                    "uri": uri,
                    "languageId": "python",
                    "version": version,
                    "text": cur,
                }
            }),
        )
        .await?;

        if has_imports {
            let end_line = cur.bytes().filter(|&b| b == b'\n').count() + 1;
            if let Ok(actions) = self
                .request(
                    "textDocument/codeAction",
                    serde_json::json!({
                        "textDocument": { "uri": uri },
                        "range": {
                            "start": { "line": 0, "character": 0 },
                            "end": { "line": end_line, "character": 0 }
                        },
                        "context": {
                            "diagnostics": [],
                            "only": ["source.organizeImports.ruff"]
                        }
                    }),
                )
                .await
                && let Some(edits) = actions
                    .as_array()
                    .and_then(|arr| arr.first())
                    .and_then(|a| a.pointer("/edit/changes"))
                    .and_then(|c| c.get(&uri))
                    .and_then(serde_json::Value::as_array)
                && !edits.is_empty()
            {
                let next = apply_lsp_edits(&cur, edits);
                if next != cur {
                    cur = next;
                    version += 1;
                    self.notify(
                        "textDocument/didChange",
                        serde_json::json!({
                            "textDocument": { "uri": uri, "version": version },
                            "contentChanges": [{ "text": cur }]
                        }),
                    )
                    .await?;
                }
            }
        }

        let fmt = self
            .request(
                "textDocument/formatting",
                serde_json::json!({
                    "textDocument": { "uri": uri },
                    "options": { "tabSize": 4, "insertSpaces": true }
                }),
            )
            .await?;

        let result = if let Some(edits) = fmt.as_array().filter(|edits| !edits.is_empty()) {
            Ok(apply_lsp_edits(&cur, edits))
        } else {
            // `ruff server` can return no edits both when code is already formatted
            // and when it has a syntax error; `textDocument/diagnostic` (~40µs)
            // tells them apart.
            let diag = self
                .request(
                    "textDocument/diagnostic",
                    serde_json::json!({ "textDocument": { "uri": uri } }),
                )
                .await?;
            if let Some(err) = diag
                .pointer("/items")
                .and_then(serde_json::Value::as_array)
                .and_then(|items| {
                    items.iter().find(|d| {
                        d.get("code").and_then(serde_json::Value::as_str) == Some("invalid-syntax")
                    })
                })
            {
                let line = err
                    .pointer("/range/start/line")
                    .and_then(serde_json::Value::as_u64)
                    .unwrap_or(0)
                    + 1;
                let col = err
                    .pointer("/range/start/character")
                    .and_then(serde_json::Value::as_u64)
                    .unwrap_or(0)
                    + 1;
                let msg = err
                    .get("message")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("Syntax error");
                Err(format!("Failed to parse {named}:{line}:{col}: {msg}"))
            } else {
                Ok(cur)
            }
        };

        let _ = self
            .notify(
                "textDocument/didClose",
                serde_json::json!({ "textDocument": { "uri": uri } }),
            )
            .await;
        Ok(result)
    }
}

/// Apply LSP `TextEdit[]` (UTF-16 line/character positions) to `text`.
fn apply_lsp_edits(text: &str, edits: &[serde_json::Value]) -> String {
    if edits.is_empty() {
        return text.to_string();
    }
    let mut line_starts = vec![0usize];
    for (i, b) in text.bytes().enumerate() {
        if b == b'\n' {
            line_starts.push(i + 1);
        }
    }
    let pos_to_byte = |line: usize, utf16_col: usize| -> usize {
        let Some(&start) = line_starts.get(line) else {
            return text.len();
        };
        let end = line_starts.get(line + 1).copied().unwrap_or(text.len());
        let slice = &text[start..end];
        let mut units = 0usize;
        for (idx, ch) in slice.char_indices() {
            if units >= utf16_col {
                return start + idx;
            }
            units += ch.len_utf16();
        }
        end
    };
    let mut parsed: Vec<(usize, usize, &str)> = edits
        .iter()
        .filter_map(|e| {
            let sl = e.pointer("/range/start/line")?.as_u64()? as usize;
            let sc = e.pointer("/range/start/character")?.as_u64()? as usize;
            let el = e.pointer("/range/end/line")?.as_u64()? as usize;
            let ec = e.pointer("/range/end/character")?.as_u64()? as usize;
            let new_text = e.get("newText")?.as_str()?;
            Some((pos_to_byte(sl, sc), pos_to_byte(el, ec), new_text))
        })
        .collect();
    parsed.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    let mut out = String::with_capacity(text.len());
    let mut cursor = 0;
    for (from, to, new_text) in parsed {
        if from >= cursor && from <= to && to <= text.len() {
            out.push_str(&text[cursor..from]);
            out.push_str(new_text);
            cursor = to;
        }
    }
    out.push_str(&text[cursor..]);
    out
}
