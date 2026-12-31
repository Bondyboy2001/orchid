//! The tools Orchid gives the copilot's agent: run a note's code block in its
//! own kernel, read what a block last printed, and check whether a LaTeX or
//! Typst file compiles.
//!
//! Agents take extra tools from an MCP server they start as a program, and
//! the kernels are driven from the UI of the window the agent belongs to. So
//! the agent starts `Orchid --copilot-tools <socket> <window>`, which speaks
//! MCP on its stdio (one JSON message a line) and passes each call over a
//! private Unix socket to the running app, which asks that window.
//!
//! Agents outside Orchid (Claude Code, Codex) get the same tools from
//! `Orchid --mcp`, which reaches the running app on a socket of fixed name
//! (`agents_socket`), open from launch; their calls go to the main window.

use std::collections::HashMap;
use std::io;
#[cfg(unix)]
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use crossbeam_channel::{Sender, bounded};
use orchid_core::Vault;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tauri::{AppHandle, Emitter, Manager, Runtime};

use crate::shell::Shell;

mod mcp;
mod vault_tools;

use mcp::{Request, agents_socket, listen};
pub use mcp::{run_mcp, run_server};
use vault_tools::{run_note_links, run_read_pdf_pages, run_search_vault};

/// The argument that makes the app's binary this server instead of the app.
pub const FLAG: &str = "--copilot-tools";
/// The same server for agents outside Orchid, on the running app's fixed socket.
pub const MCP_FLAG: &str = "--mcp";
/// The event a window gets for each call.
const EVENT: &str = "copilot-tool";
/// How long a window has to answer: a run waits two minutes at most, so
/// this is only reached by a window that went away.
const REPLY_WAIT: Duration = Duration::from_secs(180);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplyImage {
    pub data: String,
    pub mime_type: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Reply {
    pub text: String,
    pub is_error: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<ReplyImage>,
}

impl Reply {
    fn ok(text: impl Into<String>) -> Reply {
        Reply {
            text: text.into(),
            is_error: false,
            images: Vec::new(),
        }
    }

    fn error(text: impl Into<String>) -> Reply {
        Reply {
            text: text.into(),
            is_error: true,
            images: Vec::new(),
        }
    }
}

#[cfg(test)]
fn handle_backend_tool_with_vault(vault: &Vault, tool: &str, args: &Value) -> Option<Reply> {
    Some(vault_tool(tool)?(vault, args))
}

fn handle_backend_tool<R: Runtime>(app: &AppHandle<R>, tool: &str, args: &Value) -> Option<Reply> {
    let run = vault_tool(tool)?;
    Some(match app.state::<Shell>().vault() {
        Ok(v) => run(&v, args),
        Err(e) => Reply::error(format!("{e:?}")),
    })
}

/// What a window is sent for a call.
#[derive(Clone, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct CopilotToolCall {
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    id: u64,
    tool: String,
    #[cfg_attr(feature = "ts", ts(type = "Record<string, unknown>"))]
    args: Value,
}

/// The command an agent starts to get the tools.
#[derive(Debug, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct CopilotToolsCommand {
    pub command: String,
    pub args: Vec<String>,
}

/// Where a tool is answered: here, from the open vault, or in the window, whose
/// editor, kernels and previews it needs.
enum Answer {
    Vault(fn(&Vault, &Value) -> Reply),
    Window,
}

/// A tool as agents see it (`name`, `description`, `input`) and as the chat
/// shows its use (`title`, ACP's `kind`).
struct Tool {
    name: &'static str,
    #[cfg_attr(not(test), allow(dead_code, reason = "only written to orchidTools.ts"))]
    title: &'static str,
    #[cfg_attr(not(test), allow(dead_code, reason = "only written to orchidTools.ts"))]
    kind: &'static str,
    description: &'static str,
    input: fn() -> Value,
    answer: Answer,
}

const TOOLS: &[Tool] = &[
    Tool {
        name: "run_block",
        title: "Run code block",
        kind: "execute",
        description: "Run a code block of a note or notebook in its own kernel, as the user would, and return what it printed. Its output shows under the block.",
        input: block_input,
        answer: Answer::Window,
    },
    Tool {
        name: "block_output",
        title: "Read block output",
        kind: "read",
        description: "Return what a code block of a note or notebook last printed, without running it.",
        input: block_input,
        answer: Answer::Window,
    },
    Tool {
        name: "typeset_errors",
        title: "Check it compiles",
        kind: "read",
        description: "Compile a LaTeX (.tex) or Typst (.typ) file as Orchid's live \
        preview does, as the file is now, and return its errors (or that it compiles).",
        input: file_input,
        answer: Answer::Window,
    },
    Tool {
        name: "page_errors",
        title: "Check the page",
        kind: "read",
        description: "Open an HTML page's live preview in Orchid and return the JavaScript errors, rejected promises and console.error lines (such as shader compile logs) it has reported.",
        input: file_input,
        answer: Answer::Window,
    },
    Tool {
        name: "lean_check",
        title: "Check Lean file",
        kind: "read",
        description: "Check a Lean 4 (.lean) file using Orchid's warm Lean worker (reusing cached Lake/toolchain env and incremental snapshots) and return any errors with line numbers, whether it uses sorry/axioms, or optionally its English translation.",
        input: lean_check_input,
        answer: Answer::Window,
    },
    Tool {
        name: "search_vault",
        title: "Search the vault",
        kind: "search",
        description: "Search the vault's notes and PDFs' text with Orchid's own index (words, \"a phrase\", #tag), \
                best matches first. Returns each match's path, line (a PDF's page) and the text around it.",
        input: search_input,
        answer: Answer::Vault(run_search_vault),
    },
    Tool {
        name: "note_links",
        title: "Read note links",
        kind: "read",
        description: "Return a note's outgoing links, its broken links with their lines, and its backlinks (other notes that link to or embed it).",
        input: file_input,
        answer: Answer::Vault(run_note_links),
    },
    Tool {
        name: "pdf_annotations",
        title: "Read PDF annotations",
        kind: "read",
        description: "Return the user's highlights, comments and annotations on a PDF in the vault, grouped by page.",
        input: file_input,
        answer: Answer::Window,
    },
    Tool {
        name: "read_pdf_pages",
        title: "Read PDF pages",
        kind: "read",
        description: "Read the extracted text of a page range (1-based, inclusive, up to 20 pages) of a PDF in the vault. A very long range is cut short, and says so.",
        input: pdf_pages_input,
        answer: Answer::Vault(run_read_pdf_pages),
    },
    Tool {
        name: "run_all_blocks",
        title: "Run all code blocks",
        kind: "execute",
        description: "Run every code block in a note or notebook top-to-bottom in its own kernel and return each block's output.",
        input: file_input,
        answer: Answer::Window,
    },
    Tool {
        name: "restart_kernel",
        title: "Restart kernel",
        kind: "execute",
        description: "Restart the Jupyter kernel(s) of a note or notebook, clearing all variables and state.",
        input: file_input,
        answer: Answer::Window,
    },
    Tool {
        name: "outline",
        title: "Read outline",
        kind: "read",
        description: "A file's headings with their lines (notes, notebooks with their cells' titles, LaTeX, Typst, Lean declarations and sections) or a PDF's bookmarks with their pages.",
        input: file_input,
        answer: Answer::Window,
    },
    Tool {
        name: "open_in_orchid",
        title: "Open in Orchid",
        kind: "other",
        description: "Show a file to the user in Orchid, at a PDF's page or a text file's line.",
        input: open_input,
        answer: Answer::Window,
    },
    Tool {
        name: "orchid_help",
        title: "Read Orchid's guide",
        kind: "read",
        description: "How Orchid, the app itself, works: its features, commands and the user's current shortcuts. Give the topic for just that part.",
        input: help_input,
        answer: Answer::Window,
    },
];

fn block_input() -> Value {
    json!({
        "type": "object",
        "properties": {
            "path": { "type": "string", "description": "The note, as a path in the vault" },
            "line": { "type": "integer", "description": "Any line of the code block (1-based, fences included)" },
        },
        "required": ["path", "line"],
    })
}

fn file_input() -> Value {
    json!({
        "type": "object",
        "properties": {
            "path": { "type": "string", "description": "The file, as a path in the vault" },
        },
        "required": ["path"],
    })
}

fn lean_check_input() -> Value {
    json!({
        "type": "object",
        "properties": {
            "path": { "type": "string", "description": "The .lean file, as a path in the vault" },
            "english": { "type": "boolean", "description": "Also include Orchid's Lean-to-English Markdown translation when the file checks cleanly (default false)" },
        },
        "required": ["path"],
    })
}

fn search_input() -> Value {
    json!({
        "type": "object",
        "properties": {
            "query": { "type": "string", "description": "What to search for" },
            "limit": { "type": "integer", "description": "Most matches to return (default 20, at most 50)" },
        },
        "required": ["query"],
    })
}

fn open_input() -> Value {
    json!({
        "type": "object",
        "properties": {
            "path": { "type": "string", "description": "The file, as a path in the vault" },
            "page": { "type": "integer", "description": "A PDF's page (1-based)" },
            "line": { "type": "integer", "description": "A text file's line (1-based)" },
        },
        "required": ["path"],
    })
}

/// Its topics are the headings of `orchidHelp.md` (a test in helpTool.test.ts
/// keeps them in step).
fn help_input() -> Value {
    json!({
        "type": "object",
        "properties": {
            "topic": {
                "type": "string",
                "enum": [
                    "notes",
                    "notebooks",
                    "code",
                    "lean",
                    "typesetting",
                    "pdfs",
                    "tables, drawings and media",
                    "learning a language",
                    "websites",
                    "finding and organising",
                    "copilot",
                    "settings",
                ],
            },
        },
    })
}

fn pdf_pages_input() -> Value {
    json!({
        "type": "object",
        "properties": {
            "path": { "type": "string", "description": "The PDF, as a path in the vault" },
            "from": { "type": "integer", "description": "First page to read (1-based, inclusive)" },
            "to": { "type": "integer", "description": "Last page to read (1-based, inclusive; defaults to `from`, capped at 20 pages per call)" },
        },
        "required": ["path", "from"],
    })
}

/// `TOOLS` as MCP's `tools/list` gives them.
fn tools() -> Value {
    TOOLS
        .iter()
        .map(
            |t| json!({ "name": t.name, "description": t.description, "inputSchema": (t.input)() }),
        )
        .collect()
}

/// What answers `tool` from the vault, or `None` where the window does.
fn vault_tool(tool: &str) -> Option<fn(&Vault, &Value) -> Reply> {
    match TOOLS.iter().find(|t| t.name == tool)?.answer {
        Answer::Vault(run) => Some(run),
        Answer::Window => None,
    }
}

/// The app's side: the endpoint, opened when an agent first wants the tools,
/// and the calls waiting for a window's answer.
#[derive(Default)]
pub struct CopilotTools {
    socket: Mutex<Option<String>>,
    /// The socket for agents outside Orchid, while this app holds it.
    agents: Mutex<Option<PathBuf>>,
    waiting: Arc<Mutex<HashMap<u64, Sender<Reply>>>>,
    next: Arc<AtomicU64>,
}

impl CopilotTools {
    /// The endpoint, opened on first use (in temp_dir on Unix: a socket's path
    /// is limited to 104 bytes, too short for a cache folder under a long home).
    fn socket<R: Runtime>(&self, app: &AppHandle<R>) -> io::Result<String> {
        let mut socket = self.socket.lock();
        if let Some(endpoint) = socket.as_ref() {
            return Ok(endpoint.clone());
        }
        let path = std::env::temp_dir().join(format!("orchid-tools-{}.sock", std::process::id()));
        let endpoint = listen(&path, self.answerer(app))?;
        *socket = Some(endpoint.clone());
        Ok(endpoint)
    }

    /// What answers a call off a socket: the window it names, asked over an
    /// event, its reply awaited.
    fn answerer<R: Runtime>(
        &self,
        app: &AppHandle<R>,
    ) -> impl Fn(Request) -> Reply + Send + Sync + 'static {
        let app = app.clone();
        let waiting = self.waiting.clone();
        let next = self.next.clone();
        move |request| {
            if let Some(reply) = handle_backend_tool(&app, &request.tool, &request.args) {
                return reply;
            }
            let id = next.fetch_add(1, Ordering::Relaxed);
            let (tx, rx) = bounded(1);
            waiting.lock().insert(id, tx);
            let call = CopilotToolCall {
                id,
                tool: request.tool,
                args: request.args,
            };
            let reply = match app.emit_to(request.window.as_str(), EVENT, call) {
                Ok(()) => rx
                    .recv_timeout(REPLY_WAIT)
                    .unwrap_or_else(|_| Reply::error("The window didn't answer")),
                Err(e) => Reply::error(e.to_string()),
            };
            waiting.lock().remove(&id);
            reply
        }
    }

    /// Open the socket agents outside Orchid reach it on (`Orchid --mcp`),
    /// unless another running Orchid already answers there (a build from
    /// `tauri dev` beside the installed one): that one keeps it.
    #[cfg(unix)]
    pub fn listen_for_agents<R: Runtime>(&self, app: &AppHandle<R>) {
        let Some(path) = agents_socket() else { return };
        if UnixStream::connect(&path).is_ok() {
            return;
        }
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if listen(&path, self.answerer(app)).is_ok() {
            *self.agents.lock() = Some(path);
        }
    }

    #[cfg(not(unix))]
    pub fn listen_for_agents<R: Runtime>(&self, _app: &AppHandle<R>) {}

    /// What an agent in `window` starts to get the tools.
    pub fn command<R: Runtime>(
        &self,
        app: &AppHandle<R>,
        window: &str,
    ) -> io::Result<CopilotToolsCommand> {
        let endpoint = self.socket(app)?;
        let program = std::env::current_exe()?.to_string_lossy().into_owned();
        Ok(CopilotToolsCommand {
            // Linux marks the running program so once a new build is in its
            // place: the new one answers the same.
            command: program.trim_end_matches(" (deleted)").to_owned(),
            args: vec![FLAG.to_owned(), endpoint, window.to_owned()],
        })
    }

    /// A window's answer to call `id`.
    pub fn reply(&self, id: u64, reply: Reply) {
        if let Some(tx) = self.waiting.lock().remove(&id) {
            let _ = tx.send(reply);
        }
    }

    /// Orchid is quitting: take the sockets away.
    pub fn close(&self) {
        if let Some(endpoint) = self.socket.lock().take() {
            #[cfg(unix)]
            let _ = std::fs::remove_file(endpoint);
            #[cfg(not(unix))]
            let _ = endpoint;
        }
        if let Some(path) = self.agents.lock().take() {
            let _ = std::fs::remove_file(path);
        }
    }
}

/// The command that gives this window's copilot agent Orchid's tools.
#[tauri::command]
pub async fn copilot_tools<R: Runtime>(
    app: AppHandle<R>,
    window: tauri::Window<R>,
) -> orchid_api::CmdResult<CopilotToolsCommand> {
    let label = window.label().to_owned();
    crate::commands::blocking(move || {
        app.state::<CopilotTools>()
            .command(&app, &label)
            .map_err(|e| orchid_api::CmdError::Io(e.to_string()))
    })
    .await
}

/// A window's answer to one of the agent's tool calls.
#[tauri::command(async)]
pub fn copilot_tool_reply(
    tools: tauri::State<'_, CopilotTools>,
    id: u64,
    text: String,
    is_error: bool,
    images: Option<Vec<ReplyImage>>,
) {
    tools.reply(
        id,
        Reply {
            text,
            is_error,
            images: images.unwrap_or_default(),
        },
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `TOOLS` for the UI: written with `--features ts` (`bun run bindings`),
    /// as ts-rs writes the types; otherwise checked.
    #[test]
    fn export_bindings_orchid_tools() {
        let mut ts = String::from(
            "// Generated from app/src-tauri/src/copilot_tools.rs by `bun run bindings`. Do not edit.\n\
             // Orchid's tools for agents: how the chat shows each, and whether the window answers it.\n\
             export const ORCHID_TOOLS = {\n",
        );
        for t in TOOLS {
            let window = matches!(t.answer, Answer::Window);
            ts.push_str(&format!(
                "  {}: {{ title: {:?}, kind: {:?}, window: {window} }},\n",
                t.name, t.title, t.kind
            ));
        }
        ts.push_str("} as const;\n");
        export_or_check("orchidTools.ts", &ts);
    }

    /// Each tool's schema as text, for an agent that would otherwise read it
    /// from a file before its first call.
    #[test]
    fn export_bindings_orchid_tool_schemas() {
        let lines: Vec<String> = TOOLS
            .iter()
            .map(|t| {
                json!({ "name": t.name, "description": t.description, "parameters": (t.input)() })
                    .to_string()
            })
            .collect();
        let ts = format!(
            "// Generated from app/src-tauri/src/copilot_tools.rs by `bun run bindings`. Do not edit.\n\
             // The schemas of Orchid's tools, one a line.\n\
             export const ORCHID_TOOL_SCHEMAS = {};\n",
            serde_json::to_string(&lines.join("\n")).unwrap()
        );
        export_or_check("orchidToolSchemas.ts", &ts);
    }

    fn export_or_check(name: &str, ts: &str) {
        let file = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../packages/shared/src/gen")
            .join(name);
        if cfg!(feature = "ts") {
            std::fs::write(&file, ts).unwrap();
        }
        let written = std::fs::read_to_string(&file).unwrap();
        assert!(
            written.lines().eq(ts.lines()),
            "{} is out of date: run `bun run bindings` in app/",
            file.display()
        );
    }
}
