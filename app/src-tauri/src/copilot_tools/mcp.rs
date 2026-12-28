//! MCP on stdio for the agents (`run_server`, `run_mcp`), and the private
//! socket that carries each call to the running app.

use std::io::{self, BufRead, BufReader, Write};
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
#[cfg(unix)]
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::{FLAG, Reply, tools};

/// The MCP version spoken when the client names none.
const PROTOCOL: &str = "2025-06-18";

/// A call as it crosses the socket.
#[derive(Debug, Serialize, Deserialize)]
pub(super) struct Request {
    pub(super) window: String,
    pub(super) tool: String,
    pub(super) args: Value,
}

/// Answer one MCP message; `None` for a notification.
fn answer(message: &Value, call: &(impl Fn(&str, &Value) -> Reply + Sync)) -> Option<Value> {
    let id = message.get("id")?.clone();
    let method = message.get("method").and_then(Value::as_str).unwrap_or("");
    let params = message.get("params").cloned().unwrap_or(Value::Null);
    let result = match method {
        "initialize" => json!({
            "protocolVersion": params.get("protocolVersion").and_then(Value::as_str).unwrap_or(PROTOCOL),
            "capabilities": { "tools": {} },
            "serverInfo": { "name": "orchid", "version": env!("CARGO_PKG_VERSION") },
        }),
        "ping" => json!({}),
        "tools/list" => json!({ "tools": tools() }),
        "tools/call" => {
            let name = params.get("name").and_then(Value::as_str).unwrap_or("");
            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            let reply = call(name, &args);
            let mut content = vec![json!({ "type": "text", "text": reply.text })];
            for image in reply.images {
                content.push(
                    json!({ "type": "image", "data": image.data, "mimeType": image.mime_type }),
                );
            }
            json!({ "content": content, "isError": reply.is_error })
        }
        _ => {
            return Some(json!({
                "jsonrpc": "2.0", "id": id,
                "error": { "code": -32601, "message": format!("No method {method}") },
            }));
        }
    };
    Some(json!({ "jsonrpc": "2.0", "id": id, "result": result }))
}

/// Speak MCP on `input` and `output` until the input ends. `tools/call` runs
/// on a worker thread so parallel tool calls from an agent do not block each other.
pub(super) fn serve(
    input: impl BufRead,
    output: impl Write + Send,
    call: impl Fn(&str, &Value) -> Reply + Sync,
) -> io::Result<()> {
    let output = Mutex::new(output);
    let respond = |message: &Value| {
        if let Some(reply) = answer(message, &call) {
            let mut out = output.lock();
            let _ = writeln!(*out, "{reply}");
            let _ = out.flush();
        }
    };
    let respond = &respond;
    std::thread::scope(|scope| -> io::Result<()> {
        for line in input.lines() {
            let line = line?;
            if line.trim().is_empty() {
                continue;
            }
            let Ok(message) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if message.get("method").and_then(Value::as_str) == Some("tools/call")
                && message.get("id").is_some()
            {
                scope.spawn(move || respond(&message));
            } else {
                respond(&message);
            }
        }
        Ok(())
    })
}

/// Pass one call to the app on `endpoint` (Unix socket path on Unix,
/// `127.0.0.1:<port>` on Windows) and wait for its answer.
pub(super) fn ask(endpoint: &str, window: &str, tool: &str, args: &Value) -> io::Result<Reply> {
    let request = Request {
        window: window.to_owned(),
        tool: tool.to_owned(),
        args: args.clone(),
    };
    #[cfg(unix)]
    let mut stream = UnixStream::connect(endpoint)?;
    #[cfg(not(unix))]
    let mut stream = std::net::TcpStream::connect(endpoint)?;
    writeln!(stream, "{}", serde_json::to_string(&request)?)?;
    let mut line = String::new();
    BufReader::new(stream).read_line(&mut line)?;
    Ok(serde_json::from_str(&line)?)
}

/// `Orchid --copilot-tools <endpoint> <window>`: the server an agent starts.
pub fn run_server(mut args: impl Iterator<Item = String>) {
    let (Some(endpoint), Some(window)) = (args.next(), args.next()) else {
        eprintln!("usage: Orchid {FLAG} <endpoint> <window>");
        std::process::exit(2);
    };
    let stdin = io::stdin();
    let result = serve(stdin.lock(), io::stdout(), |tool, args| {
        ask(&endpoint, &window, tool, args)
            .unwrap_or_else(|e| Reply::error(format!("Orchid didn't answer: {e}")))
    });
    if let Err(e) = result {
        eprintln!("{e}");
        std::process::exit(1);
    }
}

/// The running app's socket for agents outside it, in its data folder (as
/// Tauri names it: `dev.orchid.app`), so an agent started anywhere, with any
/// temp folder, finds it. None where that path is too long for a socket
/// (104 bytes on macOS) or there's no home folder.
pub fn agents_socket() -> Option<PathBuf> {
    let home = PathBuf::from(std::env::var_os("HOME")?);
    #[cfg(target_os = "macos")]
    let data = home.join("Library/Application Support");
    #[cfg(not(target_os = "macos"))]
    let data =
        std::env::var_os("XDG_DATA_HOME").map_or_else(|| home.join(".local/share"), PathBuf::from);
    let path = data.join("dev.orchid.app").join("agents.sock");
    (path.as_os_str().len() < 104).then_some(path)
}

/// `Orchid --mcp`: Orchid's tools for an agent outside it, answered by the
/// running app (a call while it's closed says so at once).
pub fn run_mcp() {
    let Some(socket) = agents_socket() else {
        eprintln!("Orchid's socket path is too long for this system");
        std::process::exit(1);
    };
    let endpoint = socket.to_string_lossy().into_owned();
    let stdin = io::stdin();
    let result = serve(stdin.lock(), io::stdout(), |tool, args| {
        ask(&endpoint, crate::windows::MAIN, tool, args).unwrap_or_else(|_| {
            Reply::error("Orchid isn't open. Open it (with the vault), then try again.")
        })
    });
    if let Err(e) = result {
        eprintln!("{e}");
        std::process::exit(1);
    }
}

/// Read one request from each connection and answer it there, on a thread of its own.
fn spawn_accept_loop<S, I, E>(
    incoming: I,
    handle: impl Fn(Request) -> Reply + Send + Sync + 'static,
) where
    S: io::Read + io::Write + Send + 'static,
    I: Iterator<Item = Result<S, E>> + Send + 'static,
    E: Send + 'static,
{
    let handle = Arc::new(handle);
    std::thread::spawn(move || {
        for stream in incoming.flatten() {
            let handle = handle.clone();
            std::thread::spawn(move || {
                let mut reader = BufReader::new(stream);
                let mut line = String::new();
                if reader.read_line(&mut line).is_err() {
                    return;
                }
                let mut stream = reader.into_inner();
                let reply = match serde_json::from_str::<Request>(&line) {
                    Ok(request) => {
                        match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                            handle(request)
                        })) {
                            Ok(reply) => reply,
                            Err(payload) => {
                                let msg = payload
                                    .downcast_ref::<&str>()
                                    .copied()
                                    .or_else(|| {
                                        payload.downcast_ref::<String>().map(String::as_str)
                                    })
                                    .unwrap_or("unexpected panic");
                                Reply::error(format!("Orchid tool crashed: {msg}"))
                            }
                        }
                    }
                    Err(e) => Reply::error(e.to_string()),
                };
                if let Ok(text) = serde_json::to_string(&reply) {
                    let _ = writeln!(stream, "{text}");
                }
            });
        }
    });
}

/// Answer calls on a private local endpoint (Unix domain socket on Unix,
/// loopback TCP on Windows), each on its own thread (a run can take minutes).
#[cfg(unix)]
pub(super) fn listen(
    path: &Path,
    handle: impl Fn(Request) -> Reply + Send + Sync + 'static,
) -> io::Result<String> {
    let _ = std::fs::remove_file(path);
    let listener = UnixListener::bind(path)?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    spawn_accept_loop(
        std::iter::from_fn(move || Some(listener.accept().map(|(s, _)| s))),
        handle,
    );
    Ok(path.to_string_lossy().into_owned())
}

#[cfg(not(unix))]
pub(super) fn listen(
    _path: &Path,
    handle: impl Fn(Request) -> Reply + Send + Sync + 'static,
) -> io::Result<String> {
    let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
    let addr = listener.local_addr()?.to_string();
    spawn_accept_loop(
        std::iter::from_fn(move || Some(listener.accept().map(|(s, _)| s))),
        handle,
    );
    Ok(addr)
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;
    use crate::copilot_tools::ReplyImage;

    fn exchange(lines: &[Value], call: impl Fn(&str, &Value) -> Reply + Sync) -> Vec<Value> {
        let input = lines
            .iter()
            .map(ToString::to_string)
            .collect::<Vec<_>>()
            .join("\n");
        let mut output = Vec::new();
        serve(input.as_bytes(), &mut output, call).unwrap();
        String::from_utf8(output)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect()
    }

    fn unused(_: &str, _: &Value) -> Reply {
        panic!("no tool should be called")
    }

    #[test]
    fn it_introduces_itself_in_the_clients_version() {
        let out = exchange(
            &[
                json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}),
            ],
            unused,
        );
        assert_eq!(out[0]["id"], 1);
        assert_eq!(out[0]["result"]["protocolVersion"], "2024-11-05");
        assert_eq!(out[0]["result"]["serverInfo"]["name"], "orchid");
        assert!(out[0]["result"]["capabilities"]["tools"].is_object());
    }

    #[test]
    fn it_lists_the_tools_with_their_inputs() {
        let out = exchange(
            &[json!({"jsonrpc":"2.0","id":"a","method":"tools/list"})],
            unused,
        );
        let tools = out[0]["result"]["tools"].as_array().unwrap();
        let required = |name: &str| {
            let tool = tools.iter().find(|t| t["name"] == name).unwrap();
            tool["inputSchema"]["required"].clone()
        };
        assert_eq!(required("run_block"), json!(["path", "line"]));
        assert_eq!(required("typeset_errors"), json!(["path"]));
    }

    #[test]
    fn a_call_goes_through_and_its_reply_comes_back() {
        let out = exchange(
            &[
                json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"run_block","arguments":{"path":"a.md","line":3}}}),
            ],
            |tool, args| {
                assert_eq!(tool, "run_block");
                assert_eq!(args["line"], 3);
                Reply {
                    text: "Status: ok\n\n42".into(),
                    is_error: false,
                    images: vec![ReplyImage {
                        data: "AAAA".into(),
                        mime_type: "image/png".into(),
                    }],
                }
            },
        );
        assert_eq!(out[0]["result"]["content"][0]["text"], "Status: ok\n\n42");
        assert_eq!(out[0]["result"]["content"][1]["type"], "image");
        assert_eq!(out[0]["result"]["content"][1]["data"], "AAAA");
        assert_eq!(out[0]["result"]["content"][1]["mimeType"], "image/png");
        assert_eq!(out[0]["result"]["isError"], false);
    }

    #[test]
    fn parallel_tool_calls_do_not_block_each_other_on_stdio() {
        let (tx, rx) = std::sync::mpsc::sync_channel::<()>(1);
        let rx = std::sync::Mutex::new(rx);
        let out = exchange(
            &[
                json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"slow","arguments":{}}}),
                json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"fast","arguments":{}}}),
            ],
            |tool, _| {
                if tool == "slow" {
                    rx.lock()
                        .unwrap()
                        .recv_timeout(Duration::from_secs(2))
                        .expect("fast call runs and unlocks slow");
                } else {
                    let _ = tx.send(());
                }
                Reply {
                    text: tool.into(),
                    is_error: false,
                    images: Vec::new(),
                }
            },
        );
        // Slow only ends once fast has run; either may then answer first.
        let mut ids: Vec<_> = out.iter().map(|reply| reply["id"].as_i64()).collect();
        ids.sort_unstable();
        assert_eq!(ids, [Some(1), Some(2)]);
    }

    #[test]
    fn a_notification_gets_no_answer_and_an_unknown_method_an_error() {
        let out = exchange(
            &[
                json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
                json!({"jsonrpc":"2.0","id":3,"method":"nope"}),
            ],
            unused,
        );
        assert_eq!(out.len(), 1);
        assert_eq!(out[0]["error"]["code"], -32601);
    }

    #[test]
    fn a_line_that_is_not_json_is_passed_over() {
        let mut output = Vec::new();
        serve("not json\n\n".as_bytes(), &mut output, unused).unwrap();
        assert!(output.is_empty());
    }

    #[test]
    fn the_agents_socket_is_in_the_data_folder_and_short_enough() {
        let path = agents_socket().expect("a home folder");
        assert!(path.ends_with("dev.orchid.app/agents.sock"));
        assert!(path.as_os_str().len() < 104);
    }

    #[test]
    fn a_call_crosses_the_socket_to_the_window_named() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("t.sock");
        let endpoint = listen(&path, |request| Reply {
            text: format!(
                "{} {} {}",
                request.window, request.tool, request.args["line"]
            ),
            is_error: false,
            images: Vec::new(),
        })
        .unwrap();
        #[cfg(unix)]
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        let reply = ask(&endpoint, "main", "block_output", &json!({"line": 9})).unwrap();
        assert_eq!(reply.text, "main block_output 9");
    }

    #[test]
    fn calls_at_the_same_time_do_not_wait_for_each_other() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("t.sock");
        let (entered_tx, entered_rx) = std::sync::mpsc::sync_channel::<()>(1);
        let (release_tx, release_rx) = std::sync::mpsc::sync_channel::<()>(1);
        let release_rx = std::sync::Mutex::new(release_rx);
        let endpoint = listen(&path, move |request| {
            if request.tool == "slow" {
                let _ = entered_tx.send(());
                release_rx
                    .lock()
                    .unwrap()
                    .recv_timeout(Duration::from_secs(2))
                    .expect("quick call finishes before slow releases");
            }
            Reply {
                text: request.tool,
                is_error: false,
                images: Vec::new(),
            }
        })
        .unwrap();
        let slow = {
            let endpoint = endpoint.clone();
            std::thread::spawn(move || ask(&endpoint, "main", "slow", &json!({})).unwrap())
        };
        entered_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("slow request enters handler");
        assert_eq!(
            ask(&endpoint, "main", "quick", &json!({})).unwrap().text,
            "quick"
        );
        let _ = release_tx.send(());
        assert_eq!(slow.join().unwrap().text, "slow");
    }

    #[test]
    fn a_stale_socket_is_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("t.sock");
        std::fs::write(&path, "left over").unwrap();
        let endpoint = listen(&path, |_| Reply {
            text: "ok".into(),
            is_error: false,
            images: Vec::new(),
        })
        .unwrap();
        assert_eq!(ask(&endpoint, "main", "x", &json!({})).unwrap().text, "ok");
    }

    #[test]
    fn with_no_app_listening_the_call_fails_plainly() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("none.sock").to_string_lossy().into_owned();
        assert!(ask(&missing, "main", "x", &json!({})).is_err());
    }
}
