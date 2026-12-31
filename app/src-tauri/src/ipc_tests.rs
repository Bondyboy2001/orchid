//! Drives the real command handler through Tauri's mock runtime, checking
//! command names, argument names (camelCase from JS) and JSON shapes.

use std::ffi::OsString;
use std::path::Path;

use crate::shell::Shell;
use serde_json::{Value, json};
use tauri::http::{HeaderMap, HeaderName, HeaderValue};
use tauri::ipc::{CallbackFn, InvokeBody};
use tauri::test::{
    INVOKE_KEY, MockRuntime, get_ipc_response, mock_builder, mock_context, noop_assets,
};
use tauri::webview::InvokeRequest;
use tauri::{App, Manager, WebviewWindow, WebviewWindowBuilder};

/// A mock context with the app's own asset scope from tauri.conf.json.
fn context() -> tauri::Context<MockRuntime> {
    let mut context = mock_context(noop_assets());
    let conf: Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
    let scope = conf["app"]["security"]["assetProtocol"]["scope"].clone();
    context.config_mut().app.security.asset_protocol.scope = serde_json::from_value(scope).unwrap();
    context
}

fn app(dir: &Path) -> (App<MockRuntime>, WebviewWindow<MockRuntime>) {
    let app = mock_builder()
        .manage(Shell::new(dir.join("cache"), &dir.join("cfg")))
        .manage(crate::quit::QuitGate::default())
        .manage(orchid_tables::Tables::default())
        .manage(crate::language::Translator::new(
            dir.join("data/language"),
            OsString::new,
        ))
        .manage(orchid_run::run::Runs::new(
            &dir.join("cache"),
            std::env::var_os("PATH"),
        ))
        .manage(orchid_run::notebook::Notebook::new(
            &dir.join("cache"),
            None,
        ))
        .manage(crate::history::History::new(&dir.join("data"), Vec::new))
        .manage(orchid_run::lsp::LanguageServers::new(
            dir.join("data/language-servers"),
            dir.join("cache/language-servers"),
        ))
        .manage(orchid_run::format::Formatters::new(
            dir.join("data/formatters"),
        ))
        .invoke_handler(crate::handler())
        .build(context())
        .unwrap();
    let window = WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();
    (app, window)
}

fn call(w: &WebviewWindow<MockRuntime>, cmd: &str, args: Value) -> Result<Value, Value> {
    call_with(w, cmd, InvokeBody::Json(args), Default::default())
}

fn call_with(
    w: &WebviewWindow<MockRuntime>,
    cmd: &str,
    body: InvokeBody,
    headers: HeaderMap,
) -> Result<Value, Value> {
    get_ipc_response(
        w,
        InvokeRequest {
            cmd: cmd.into(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: "tauri://localhost".parse().unwrap(),
            body,
            headers,
            invoke_key: INVOKE_KEY.into(),
        },
    )
    .map(|b| b.deserialize::<Value>().unwrap())
}

fn call_raw(w: &WebviewWindow<MockRuntime>, cmd: &str, args: Value) -> Result<Vec<u8>, Value> {
    match get_ipc_response(
        w,
        InvokeRequest {
            cmd: cmd.into(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: "tauri://localhost".parse().unwrap(),
            body: InvokeBody::Json(args),
            headers: Default::default(),
            invoke_key: INVOKE_KEY.into(),
        },
    )? {
        tauri::ipc::InvokeResponseBody::Raw(bytes) => Ok(bytes),
        tauri::ipc::InvokeResponseBody::Json(s) => {
            panic!("expected raw bytes for {cmd}, got json: {s}")
        }
    }
}

/// Send `text` as the UI does: a raw body, with what it is for in a header.
fn call_text(
    w: &WebviewWindow<MockRuntime>,
    cmd: &str,
    header: (&'static str, &'static str),
    text: &str,
) -> Result<Value, Value> {
    let headers = HeaderMap::from_iter([(
        HeaderName::from_static(header.0),
        HeaderValue::from_static(header.1),
    )]);
    call_with(w, cmd, InvokeBody::Raw(text.into()), headers)
}

fn decode_tree(bytes: &[u8]) -> Vec<(String, char)> {
    bytes
        .split(|&b| b == 0)
        .filter(|entry| entry.len() > 1)
        .map(|entry| {
            let tag = entry[0] as char;
            let path = std::str::from_utf8(&entry[1..]).unwrap().to_string();
            (path, tag)
        })
        .collect()
}

fn decode_note(bytes: &[u8]) -> (String, String) {
    let raw = std::str::from_utf8(bytes).unwrap();
    (raw[..64].to_string(), raw[64..].to_string())
}

/// `invoke("create_attachment", bytes, { headers: { path: encodeURIComponent(path) } })`.
fn attach(
    w: &WebviewWindow<MockRuntime>,
    encoded_path: &str,
    bytes: &[u8],
) -> Result<Value, Value> {
    let mut headers = HeaderMap::new();
    headers.insert("path", HeaderValue::from_str(encoded_path).unwrap());
    call_with(
        w,
        "create_attachment",
        InvokeBody::Raw(bytes.to_vec()),
        headers,
    )
}

fn open_and_wait_ready(w: &WebviewWindow<MockRuntime>, vault: &Path) -> Value {
    let info = call(w, "open_vault", json!({"path": vault})).unwrap();
    for _ in 0..200 {
        if call(w, "is_ready", json!({})).unwrap() == json!(true) {
            return info;
        }
        std::thread::sleep(std::time::Duration::from_millis(25));
    }
    panic!("first index did not finish");
}

#[test]
fn core_notes_links_and_renames_round_trip_through_ipc() {
    let dir = crate::recent::kept_dir();
    let vault = dir.path().join("Vault");
    std::fs::create_dir_all(vault.join("notes")).unwrap();
    std::fs::write(vault.join("Home.md"), "See [[Alpha]].").unwrap();
    std::fs::write(vault.join("notes/Alpha.md"), "# Alpha\nalpha body").unwrap();
    std::fs::write(vault.join("Tagged.md"), "#Project #project/x").unwrap();
    let (_app, w) = app(dir.path());
    assert_eq!(call(&w, "cancel_quit", json!({})), Ok(Value::Null));
    assert_eq!(
        call(
            &w,
            "rich_paste",
            json!({"html": "<h1>Title</h1><p>Some <b>bold</b></p>"})
        ),
        Ok(json!("# Title\n\nSome **bold**"))
    );
    assert_eq!(
        call(&w, "rich_paste", json!({"html": "<p>just words</p>"})),
        Ok(Value::Null)
    );

    assert_eq!(
        call_raw(&w, "tree", json!({})),
        Err(json!({"kind": "noVault"}))
    );
    assert_eq!(call(&w, "current_vault", json!({})), Ok(Value::Null));

    let info = open_and_wait_ready(&w, &vault);
    assert_eq!(info["name"], "Vault");

    let tree = decode_tree(&call_raw(&w, "tree", json!({})).unwrap());
    let paths: Vec<&str> = tree.iter().map(|(p, _)| p.as_str()).collect();
    assert_eq!(
        paths,
        vec!["Home.md", "Tagged.md", "notes", "notes/Alpha.md"]
    );

    let (note_hash, note_text) =
        decode_note(&call_raw(&w, "read_note", json!({"path": "Home.md"})).unwrap());
    assert_eq!(note_text, "See [[Alpha]].");
    let conflict = call(
        &w,
        "write_note",
        json!({"path": "Home.md", "text": "x", "baseHash": "stale"}),
    )
    .unwrap();
    assert_eq!(conflict["status"], "conflict");
    let written = call(
        &w,
        "write_note",
        json!({"path": "Home.md", "text": "See [[Alpha]]!", "baseHash": note_hash}),
    )
    .unwrap();
    assert_eq!(written["status"], "written");
    let raw_headers = HeaderMap::from_iter([
        (
            HeaderName::from_static("path"),
            HeaderValue::from_static("Home.md"),
        ),
        (
            HeaderName::from_static("base-hash"),
            HeaderValue::from_str(written["hash"].as_str().unwrap()).unwrap(),
        ),
    ]);
    let raw_written = call_with(
        &w,
        "write_note",
        InvokeBody::Raw("See [[Alpha]]!!".into()),
        raw_headers,
    )
    .unwrap();
    assert_eq!(raw_written["status"], "written");

    assert_eq!(
        call(
            &w,
            "resolve_link",
            json!({"from": "Home.md", "target": "alpha#Top", "markdown": false})
        ),
        Ok(json!({"path": "notes/Alpha.md", "subpath": "Top"}))
    );
    assert_eq!(
        call(&w, "links_from", json!({"path": "Home.md"})),
        Ok(json!(["notes/Alpha.md"]))
    );
    assert_eq!(
        call(&w, "linked_from", json!({"path": "notes/Alpha.md"})),
        Ok(json!(["Home.md"]))
    );
    assert_eq!(
        call(&w, "quick_switch", json!({"query": "alp", "limit": 5})).unwrap()[0]["path"],
        "notes/Alpha.md"
    );

    assert_eq!(
        call(&w, "link_contexts", json!({"path": "notes/Alpha.md"})).unwrap()[0]["path"],
        "Home.md"
    );
    assert_eq!(call(&w, "open_tasks", json!({})), Ok(json!(0)));
    let literal = json!({"matchCase": false, "wholeWord": false, "regex": false});
    assert_eq!(
        call(
            &w,
            "count_matches",
            json!({"query": "no such words", "exact": literal, "skip": []})
        ),
        Ok(json!({"notes": 0, "matches": 0}))
    );
    assert_eq!(
        call(
            &w,
            "replace_matches",
            json!({"query": "no such words", "exact": literal, "replacement": "x", "only": null, "skip": []})
        ),
        Ok(json!({"changed": [], "skipped": []}))
    );

    let report = call(
        &w,
        "rename_path",
        json!({"from": "notes/Alpha.md", "to": "notes/Beta.md", "updateLinks": true}),
    )
    .unwrap();
    assert_eq!(report["rewritten"], json!(["Home.md"]));
    assert_eq!(
        call(&w, "create_note", json!({"path": "New.md", "text": ""}))
            .unwrap()
            .as_str()
            .unwrap()
            .len(),
        64
    );
    assert_eq!(
        call(
            &w,
            "create_note",
            json!({"path": "../escape.md", "text": ""})
        ),
        Err(json!({"kind": "invalidPath", "message": "../escape.md"}))
    );
}

#[test]
fn attachments_rescan_and_recent_vaults_round_trip_through_ipc() {
    let dir = crate::recent::kept_dir();
    let vault = dir.path().join("Vault");
    std::fs::create_dir_all(&vault).unwrap();
    let (_app, w) = app(dir.path());
    open_and_wait_ready(&w, &vault);

    let png = [0x89, b'P', b'N', b'G', 0, 0xff];
    assert_eq!(
        attach(&w, "img%2FPasted%20%C3%A9.png", &png),
        Ok(json!("img/Pasted é.png"))
    );
    assert_eq!(
        attach(&w, "img%2FPasted%20%C3%A9.png", &png),
        Ok(json!("img/Pasted é 1.png"))
    );
    assert_eq!(
        std::fs::read(vault.join("img/Pasted é 1.png")).unwrap(),
        png
    );
    assert_eq!(
        attach(&w, "..%2Fout.png", &png),
        Err(json!({"kind": "invalidPath", "message": "../out.png"}))
    );
    assert_eq!(
        call_with(
            &w,
            "create_attachment",
            InvokeBody::Json(json!({})),
            HeaderMap::new()
        )
        .unwrap_err()["kind"],
        "internal"
    );
    let mut headers = HeaderMap::new();
    headers.insert(
        "path",
        HeaderValue::from_static("img%2FPasted%20%C3%A9%201.png"),
    );
    assert_eq!(
        call_with(
            &w,
            "replace_file",
            InvokeBody::Raw(b"new".to_vec()),
            headers
        ),
        Ok(json!("written"))
    );
    assert_eq!(
        std::fs::read(vault.join("img/Pasted é 1.png")).unwrap(),
        b"new"
    );
    let outside = dir.path().join("drop.txt");
    std::fs::write(&outside, "dropped").unwrap();
    assert_eq!(
        call(&w, "import_file", json!({"src": outside, "destDir": "img"})),
        Ok(json!({"path": "img/drop.txt", "folder": false}))
    );
    assert_eq!(call(&w, "vault_available", json!({})), Ok(json!(true)));
    std::fs::write(vault.join("Late.md"), "added without a watcher event").unwrap();
    call(&w, "rescan", json!({})).unwrap();
    let tree = decode_tree(&call_raw(&w, "tree", json!({})).unwrap());
    assert!(tree.iter().any(|(p, _)| p == "Late.md"));
    assert_eq!(
        call(&w, "recent_vaults", json!({})).unwrap()[0]["name"],
        "Vault"
    );
    let root = call(&w, "recent_vaults", json!({})).unwrap()[0]["root"].clone();
    call(&w, "forget_vault", json!({ "path": root })).unwrap();
    assert_eq!(call(&w, "recent_vaults", json!({})).unwrap(), json!([]));
}

#[test]
fn runs_cells_and_close_vault_round_trip_through_ipc() {
    let dir = crate::recent::kept_dir();
    let vault = dir.path().join("Vault");
    std::fs::create_dir_all(&vault).unwrap();
    std::fs::write(vault.join("Home.md"), "home").unwrap();
    std::fs::write(vault.join("hi.sh"), "exit 4").unwrap();
    std::fs::write(vault.join("x.lua"), "print(1)").unwrap();
    let (_app, w) = app(dir.path());
    open_and_wait_ready(&w, &vault);

    let run = |path: &str| {
        call(
            &w,
            "run_file",
            json!({"path": path, "runId": 1, "onOutput": "__CHANNEL__:1"}),
        )
    };
    let exit = run("hi.sh").unwrap();
    assert_eq!(
        (&exit["code"], &exit["stopped"]),
        (&json!(4), &json!(false))
    );
    assert!(exit["millis"].is_u64());
    assert_eq!(run("Home.md").unwrap_err()["kind"], "cantRun");
    assert_eq!(run("../x.sh").unwrap_err()["kind"], "invalidPath");
    assert_eq!(call(&w, "stop_run", json!({"runId": 1})), Ok(Value::Null));
    let names = call(&w, "cell_languages", json!({})).unwrap();
    assert!(names.as_array().unwrap().contains(&json!("python")));
    std::fs::write(vault.join("cells.md"), "").unwrap();
    let exit = call(
        &w,
        "run_cell",
        json!({"note": "cells.md", "language": "bash", "code": "echo hi", "cellId": 1, "onOutput": "__CHANNEL__:2"}),
    )
    .unwrap();
    assert_eq!(exit["status"], json!("ok"));
    // A cell that isn't asking for input can't be parked.
    assert_eq!(
        call(&w, "park_cell", json!({"cellId": 1})),
        Ok(json!(false))
    );
    assert_eq!(
        call(&w, "close_sessions", json!({"note": "cells.md"})).unwrap(),
        json!(null)
    );
    call(&w, "close_vault", json!({})).unwrap();
    assert_eq!(
        call_raw(&w, "tree", json!({})),
        Err(json!({"kind": "noVault"}))
    );
}

#[test]
fn language_server_commands_round_trip_through_ipc() {
    let dir = tempfile::tempdir().unwrap();
    let vault = dir.path().join("Vault");
    std::fs::create_dir_all(vault.join("tool/src")).unwrap();
    std::fs::write(vault.join("tool/Cargo.toml"), "").unwrap();
    std::fs::write(vault.join("tool/src/main.rs"), "fn main() {}").unwrap();
    std::fs::write(vault.join("plot.py"), "").unwrap();
    std::fs::write(vault.join("page.html"), "").unwrap();
    let (_app, w) = app(dir.path());
    call(&w, "open_vault", json!({"path": vault})).unwrap();
    let vault = vault.canonicalize().unwrap_or(vault);
    let py = call(&w, "lsp_server", json!({"path": "plot.py"})).unwrap();
    assert_eq!(py["server"], "python");
    assert_eq!(py["languageId"], "python");
    assert_eq!(
        Path::new(py["root"].as_str().unwrap())
            .canonicalize()
            .unwrap(),
        vault
    );
    assert_eq!(py["settings"], Value::Null);
    let rs = call(&w, "lsp_server", json!({"path": "tool/src/main.rs"})).unwrap();
    assert_eq!(
        Path::new(rs["root"].as_str().unwrap())
            .canonicalize()
            .unwrap(),
        vault.join("tool")
    );
    assert!(rs["key"].as_str().unwrap().starts_with("rust\n"));
    assert_eq!(
        call(&w, "lsp_server", json!({"path": "page.html"})),
        Ok(Value::Null)
    );
    // A note's Python blocks: a file of their own beside it, not on disk;
    // R's have no server.
    let cells = call(
        &w,
        "lsp_server",
        json!({"path": "page.html", "cells": "python3"}),
    )
    .unwrap();
    assert_eq!(cells["server"], "python");
    assert!(cells["file"].as_str().unwrap().ends_with("/.page.html.py"));
    assert!(!Path::new(cells["file"].as_str().unwrap()).exists());
    assert_eq!(
        call(&w, "lsp_server", json!({"path": "page.html", "cells": "r"})),
        Ok(Value::Null)
    );
    // Before its server starts, a message waits for it.
    assert_eq!(
        call(&w, "lsp_send", json!({"serverId": 7, "message": "{}"})),
        Ok(Value::Null)
    );
}

#[test]
fn copilot_chats_round_trip_through_ipc() {
    let dir = tempfile::tempdir().unwrap();
    let vault = dir.path().join("Vault");
    std::fs::create_dir_all(&vault).unwrap();
    let (_app, w) = app(dir.path());
    assert_eq!(
        call(&w, "chats_list", json!({})),
        Err(json!({"kind": "noVault"}))
    );
    call(&w, "open_vault", json!({"path": vault})).unwrap();
    assert_eq!(call(&w, "chats_list", json!({})), Ok(json!([])));
    let chat = r#"{"meta":{"id":"abc","title":"Hi"},"items":[]}"#;
    assert_eq!(
        call_text(&w, "chat_save", ("id", "abc"), chat),
        Ok(Value::Null)
    );
    assert_eq!(
        call(&w, "chats_list", json!({})),
        Ok(json!([{"id": "abc", "title": "Hi"}]))
    );
    assert_eq!(
        call_raw(&w, "chat_load", json!({"id": "abc"})).map(|b| String::from_utf8(b).unwrap()),
        Ok(chat.to_string())
    );
    assert_eq!(
        call(&w, "chat_delete", json!({"id": "abc"})),
        Ok(Value::Null)
    );
    assert_eq!(
        call_raw(&w, "chat_load", json!({"id": "abc"})),
        Err(json!({"kind": "notFound", "message": "abc"}))
    );
    assert!(call_text(&w, "chat_save", ("id", "..%2Fx"), "{}").is_err());
    // Nothing is written into the vault.
    assert!(
        std::fs::read_dir(&vault).unwrap().all(|e| !e
            .unwrap()
            .file_name()
            .to_string_lossy()
            .contains("abc"))
    );
}

#[test]
fn a_long_pdfs_text_is_saved_outside_the_vault() {
    let dir = tempfile::tempdir().unwrap();
    let vault = dir.path().join("Vault");
    std::fs::create_dir_all(&vault).unwrap();
    let (_app, w) = app(dir.path());
    call(&w, "open_vault", json!({"path": vault})).unwrap();
    let saved = call_text(
        &w,
        "pdf_text_save",
        ("path", "books%2Fb.pdf"),
        "[Page 1]\nhi",
    )
    .unwrap();
    let file = std::path::PathBuf::from(saved.as_str().unwrap());
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "[Page 1]\nhi");
    assert!(!file.starts_with(&vault));
}

#[test]
fn text_that_could_not_be_saved_is_kept_as_a_version() {
    let dir = tempfile::tempdir().unwrap();
    let vault = dir.path().join("Vault");
    std::fs::create_dir_all(&vault).unwrap();
    std::fs::write(vault.join("Plan.md"), "on disk").unwrap();
    let (_app, w) = app(dir.path());
    call(&w, "open_vault", json!({"path": vault})).unwrap();
    call(
        &w,
        "keep_note_text",
        json!({"path": "Plan.md", "text": "never reached the disk"}),
    )
    .unwrap();
    let listed = || call(&w, "note_history", json!({"path": "Plan.md"})).unwrap();
    for _ in 0..200 {
        if !listed().as_array().unwrap().is_empty() {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(25));
    }
    let id = listed()[0]["id"].as_str().unwrap().to_owned();
    assert_eq!(
        call_raw(&w, "note_version", json!({"path": "Plan.md", "id": id}))
            .map(|b| String::from_utf8(b).unwrap()),
        Ok("never reached the disk".to_string())
    );
    assert_eq!(
        std::fs::read_to_string(vault.join("Plan.md")).unwrap(),
        "on disk"
    );
}

#[test]
fn a_notes_earlier_versions_are_kept_and_follow_it_when_renamed() {
    let dir = tempfile::tempdir().unwrap();
    let vault = dir.path().join("Vault");
    std::fs::create_dir_all(&vault).unwrap();
    std::fs::write(vault.join("Plan.md"), "first").unwrap();
    let (_app, w) = app(dir.path());
    call(&w, "open_vault", json!({"path": vault})).unwrap();
    let poll = |what: &str, done: &dyn Fn() -> bool| {
        for _ in 0..200 {
            if done() {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
        panic!("{what}");
    };
    poll("first index", &|| {
        call(&w, "is_ready", json!({})).unwrap() == json!(true)
    });
    let (note_hash, _note_text) =
        decode_note(&call_raw(&w, "read_note", json!({"path": "Plan.md"})).unwrap());
    // The first index kept "first"; the version the same as the file isn't listed.
    poll("indexed text kept", &|| {
        dir.path()
            .join("data/history")
            .read_dir()
            .is_ok_and(|mut d| d.next().is_some())
    });
    assert_eq!(
        call(&w, "note_history", json!({"path": "Plan.md"})),
        Ok(json!([]))
    );
    // A change from outside starts a version of its own.
    call(
        &w,
        "write_note",
        json!({"path": "Plan.md", "text": "second", "baseHash": note_hash}),
    )
    .unwrap();
    std::fs::write(vault.join("Plan.md"), "the agent's").unwrap();
    let listed = || call(&w, "note_history", json!({"path": "Plan.md"})).unwrap();
    poll("both kept", &|| listed().as_array().unwrap().len() == 2);
    let ids: Vec<String> = listed()
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v["id"].as_str().unwrap().to_owned())
        .collect();
    let text = |path: &str, id: &str| {
        String::from_utf8(call_raw(&w, "note_version", json!({"path": path, "id": id})).unwrap())
            .unwrap()
    };
    assert_eq!(text("Plan.md", &ids[0]), "second");
    assert_eq!(text("Plan.md", &ids[1]), "first");
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    let at = listed()[0]["at"].as_u64().unwrap();
    assert!(
        at.abs_diff(now_ms) < 60_000,
        "unexpected timestamp {at} vs {now_ms}"
    );

    call(
        &w,
        "rename_path",
        json!({"from": "Plan.md", "to": "Roadmap.md", "updateLinks": true}),
    )
    .unwrap();
    poll("moved with it", &|| {
        call(&w, "note_history", json!({"path": "Roadmap.md"}))
            .is_ok_and(|v| v.as_array().unwrap().len() == 2)
    });
    assert_eq!(
        call_raw(
            &w,
            "note_version",
            json!({"path": "Roadmap.md", "id": "nope.md"})
        ),
        Err(json!({"kind": "notFound", "message": "Roadmap.md"}))
    );
}

#[test]
fn files_in_the_vaults_hidden_folders_load() {
    let dir = tempfile::tempdir().unwrap();
    let vault = dir.path().canonicalize().unwrap().join("Vault");
    let inside = [
        "notes/a.png",
        ".attachments/a.png",
        ".attachments/food/a.png",
    ];
    let outside = [
        "../outside.png",
        ".git/config",
        ".env",
        "notes/.secret/b.png",
    ];
    for file in inside.iter().chain(&outside) {
        std::fs::create_dir_all(vault.join(file).parent().unwrap()).unwrap();
        std::fs::write(vault.join(file), "").unwrap();
    }
    let (app, w) = app(dir.path());
    call(&w, "open_vault", json!({"path": vault})).unwrap();
    let scope = app.asset_protocol_scope();
    for file in inside {
        assert!(scope.is_allowed(vault.join(file)), "{file}");
    }
    for file in outside {
        assert!(!scope.is_allowed(vault.join(file)), "{file}");
    }
}

#[test]
fn table_commands_round_trip() {
    let dir = tempfile::tempdir().unwrap();
    let vault = dir.path().canonicalize().unwrap().join("Vault");
    std::fs::create_dir_all(&vault).unwrap();
    std::fs::write(vault.join("scores.csv"), "name,score\nAlice,10\nBob,2\n").unwrap();
    let fixture =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../src/lib/table/fixtures/cities.parquet");
    std::fs::copy(&fixture, vault.join("cities.parquet")).unwrap();

    let (_app, w) = app(dir.path());
    call(&w, "open_vault", json!({"path": vault})).unwrap();

    // Parquet open + sorted window + copy range.
    let meta = call(&w, "table_open", json!({"path": "cities.parquet"})).unwrap();
    assert_eq!(meta["totalRows"], json!(3));
    assert_eq!(meta["editable"], json!(false));
    let win = call(
        &w,
        "table_window",
        json!({"path": "cities.parquet", "offset": 0, "limit": 2, "sortCol": 1, "descending": true}),
    )
    .unwrap();
    assert_eq!(win["rows"][0]["cells"][0], json!("Oslo"));
    let tsv = call(
        &w,
        "table_copy_range",
        json!({"path": "cities.parquet", "rowStart": -1, "rowEnd": 0, "colStart": 0, "colEnd": 1, "sortCol": 1, "descending": true}),
    )
    .unwrap();
    assert_eq!(tsv, json!("city\tpopulation\nOslo\t709000"));

    // CSV open + byte-preserving edit.
    let edited = call(
        &w,
        "table_edit_csv",
        json!({"path": "scores.csv", "edit": {"kind": "setCell", "row": 2, "col": 1, "value": "99"}}),
    )
    .unwrap();
    assert_eq!(edited["initial"][1]["cells"], json!(["Bob", "99"]));
    assert_eq!(
        std::fs::read_to_string(vault.join("scores.csv")).unwrap(),
        "name,score\nAlice,10\nBob,99\n"
    );
}

#[test]
fn bibliography_keys_round_trip_through_ipc() {
    let dir = crate::recent::kept_dir();
    let vault = dir.path().join("Vault");
    std::fs::create_dir_all(&vault).unwrap();
    std::fs::write(vault.join("refs.bib"), "@book{alpha, title={A}}\n@misc{β,}").unwrap();
    let (_app, w) = app(dir.path());
    open_and_wait_ready(&w, &vault);
    let raw = call_raw(&w, "bibliography_keys", json!({"path": "refs.bib"})).unwrap();
    assert_eq!(raw, "alpha\nβ".as_bytes());
}

/// A live website is a second webview in its window, and Tauri then no longer
/// counts the window as a `WebviewWindow`: no command may ask for one.
#[test]
fn window_commands_work_with_a_website_open() {
    let dir = tempfile::tempdir().unwrap();
    let (app, main) = app(dir.path());
    let second = WebviewWindowBuilder::new(&app, "window-1", Default::default())
        .build()
        .unwrap();
    for (window, site) in [(&main, "site-1"), (&second, "site-2")] {
        let blank = tauri::WebviewUrl::External("about:blank".parse().unwrap());
        window
            .as_ref()
            .window()
            .add_child(
                tauri::webview::WebviewBuilder::new(site, blank),
                tauri::LogicalPosition::new(0.0, 0.0),
                tauri::LogicalSize::new(10.0, 10.0),
            )
            .unwrap();
    }
    let ok = Ok(Value::Null);
    assert_eq!(
        call(&main, "set_window_bg", json!({ "rgb": [1, 2, 3] })),
        ok
    );
    // The other window hasn't saved yet, so this asks it and doesn't quit.
    assert_eq!(call(&main, "exit_app", json!({})), ok);
    let gate = app.state::<crate::quit::QuitGate>();
    assert!(!gate.ready("main", &["main".into(), "window-1".into()]));
    assert_eq!(
        call(&main, "focus_window", json!({ "label": "window-1" })),
        ok
    );
    assert_eq!(call(&second, "close_window", json!({})), ok);
}
/// The page opens what this returns, so it has to be the note's path.
#[test]
fn clipping_a_page_returns_the_new_notes_path() {
    let dir = tempfile::tempdir().unwrap();
    let vault = tempfile::tempdir().unwrap();
    let (_app, w) = app(dir.path());
    call(&w, "open_vault", json!({"path": vault.path()})).unwrap();
    for name in ["Clippings/Kelly.md", "Clippings/Kelly 1.md"] {
        let path = call(
            &w,
            "website_clip_save",
            json!({
                "folder": "Clippings",
                "title": "Kelly",
                "markdown": "# Kelly\n\n[https://example.com/kelly](https://example.com/kelly)\n\nBet in proportion to your edge.\n",
            }),
        )
        .unwrap();
        assert_eq!(path, name);
        let text = std::fs::read_to_string(vault.path().join(name)).unwrap();
        assert!(text.contains("Bet in proportion to your edge."), "{text}");
    }
}

#[test]
fn a_clips_embedded_pictures_all_become_files() {
    let dir = crate::recent::kept_dir();
    let vault = dir.path().join("vault");
    std::fs::create_dir(&vault).unwrap();
    let (app, w) = app(dir.path());
    open_and_wait_ready(&w, &vault);

    let picture = |n: usize| {
        use base64::Engine as _;
        let svg = format!("<svg xmlns=\"http://www.w3.org/2000/svg\"><g id=\"{n}\"/></svg>");
        let data = base64::engine::general_purpose::STANDARD.encode(svg);
        format!("![Figure {n}](data:image/svg+xml;base64,{data})\n\n")
    };
    let note = app.state::<Shell>().info().unwrap().root;
    let note = Path::new(&note).join("Clip.md");
    std::fs::write(&note, (0..70).map(picture).collect::<String>()).unwrap();
    tauri::async_runtime::block_on(crate::clip_post::save_embedded_images(app.handle(), &note));

    let text = std::fs::read_to_string(&note).unwrap();
    assert!(!text.contains("data:"));
    assert!(text.starts_with("![Figure 0](assets/figure.svg)"));
    let files = std::fs::read_dir(note.with_file_name("assets")).unwrap();
    assert_eq!(files.count(), 70);
}

#[test]
fn a_clip_is_finished_where_it_is() {
    let dir = crate::recent::kept_dir();
    let vault = dir.path().join("vault");
    std::fs::create_dir(&vault).unwrap();
    let (app, w) = app(dir.path());
    open_and_wait_ready(&w, &vault);
    std::fs::write(
        vault.join("Clip.md"),
        "![a](data:image/svg+xml;base64,PHN2Zy8+)\n",
    )
    .unwrap();
    let finish = |path: &str| {
        let finishing = crate::clip_post::website_clip_finish(app.handle().clone(), path.into());
        tauri::async_runtime::block_on(finishing)
    };
    finish("Clip.md").unwrap();
    let text = std::fs::read_to_string(vault.join("Clip.md")).unwrap();
    assert!(text.starts_with("![a](assets/"), "{text}");
    assert!(finish("../Clip.md").is_err());
    assert!(finish("Gone.md").is_err());
}
