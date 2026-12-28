//! Agent Client Protocol (ACP) JSON-RPC 2.0 framing, batch coalescing, and
//! typed events emitted to the UI.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::agent::precompute_file_diff;

pub const METHOD_NOT_FOUND: i64 = -32601;
pub const INTERNAL_ERROR: i64 = -32603;
pub const CLOSED_ERROR: i64 = -32001;

const CLIENT_METHODS: &[&str] = &[
    "session/request_permission",
    "fs/read_text_file",
    "fs/write_text_file",
];

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpRpcError {
    pub code: i64,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

impl AcpRpcError {
    pub fn closed(message: impl Into<String>) -> Self {
        Self {
            code: CLOSED_ERROR,
            message: message.into(),
            data: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum AcpResponse {
    Ok { result: Value },
    Err { error: AcpRpcError },
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum AgentEvent {
    #[serde(rename_all = "camelCase")]
    Update { session_id: String, update: Value },
    #[serde(rename_all = "camelCase")]
    Request {
        id: Value,
        method: String,
        params: Value,
    },
}

#[derive(Debug, Default)]
pub struct BatchResult {
    pub events: Vec<AgentEvent>,
    pub responses: Vec<(u64, Result<Value, AcpRpcError>)>,
    pub immediate_replies: Vec<String>,
}

pub fn format_request(id: u64, method: &str, params: Value) -> String {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": method,
        "params": params,
    })
    .to_string()
}

pub fn format_notification(method: &str, params: Value) -> String {
    json!({
        "jsonrpc": "2.0",
        "method": method,
        "params": params,
    })
    .to_string()
}

pub fn format_reply(id: Value, result: Option<Value>, error: Option<AcpRpcError>) -> String {
    match error {
        Some(err) => json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": err,
        })
        .to_string(),
        None => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": result.unwrap_or(Value::Null),
        })
        .to_string(),
    }
}

pub(crate) fn extract_text_chunk(update: &Value) -> Option<(String, String)> {
    let kind = update.get("sessionUpdate")?.as_str()?;
    if kind != "agent_message_chunk" && kind != "agent_thought_chunk" {
        return None;
    }
    let content = update.get("content")?;
    if content.get("type")?.as_str()? != "text" {
        return None;
    }
    let text = content.get("text")?.as_str()?.to_owned();
    Some((kind.to_owned(), text))
}

pub(crate) fn append_chunk_text(update: &mut Value, text: &str) {
    if let Some(Value::String(existing)) = update.pointer_mut("/content/text") {
        existing.push_str(text);
    }
}

pub(crate) fn attach_precomputed_diffs(update: &mut Value) -> bool {
    let mut modified = false;
    if matches!(
        update.get("sessionUpdate").and_then(Value::as_str),
        Some("tool_call" | "tool_call_update")
    ) && let Some(items) = update.get_mut("content").and_then(Value::as_array_mut)
    {
        for item in items {
            if item.get("type").and_then(Value::as_str) == Some("diff")
                && item.get("precomputedDiff").is_none()
                && let Some(path) = item.get("path").and_then(Value::as_str).map(str::to_owned)
                && let Some(after) = item
                    .get("newText")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            {
                let before = item.get("oldText").and_then(Value::as_str).unwrap_or("");
                let diff = precompute_file_diff(&path, before, &after);
                if let Some(obj) = item.as_object_mut() {
                    obj.insert("precomputedDiff".to_owned(), diff);
                    modified = true;
                }
            }
        }
    }
    modified
}

fn flush_chunk(pending: &mut Option<(String, String, Value)>, events: &mut Vec<AgentEvent>) {
    if let Some((session_id, _, update)) = pending.take() {
        events.push(AgentEvent::Update { session_id, update });
    }
}

fn push_session_update(
    val: &mut Value,
    pending_chunk: &mut Option<(String, String, Value)>,
    events: &mut Vec<AgentEvent>,
) {
    let Some(params) = val.get_mut("params").and_then(Value::as_object_mut) else {
        return;
    };
    let Some(session_id) = params
        .get("sessionId")
        .and_then(Value::as_str)
        .map(str::to_owned)
    else {
        return;
    };
    let Some(mut update) = params.remove("update") else {
        return;
    };
    if let Some((kind, text)) = extract_text_chunk(&update) {
        if let Some((p_sid, p_kind, p_update)) = pending_chunk.as_mut()
            && *p_sid == session_id
            && *p_kind == kind
        {
            append_chunk_text(p_update, &text);
            return;
        }
        flush_chunk(pending_chunk, events);
        *pending_chunk = Some((session_id, kind, update));
        return;
    }
    flush_chunk(pending_chunk, events);
    attach_precomputed_diffs(&mut update);
    events.push(AgentEvent::Update { session_id, update });
}

/// Parse one stdout burst of JSON-RPC 2.0 lines into coalesced `AgentEvent`s,
/// resolved outgoing request responses, and immediate `-32601` error replies
/// for unsupported incoming agent requests.
pub fn process_acp_lines(lines: &[String]) -> BatchResult {
    let mut out = BatchResult::default();
    let mut pending_chunk: Option<(String, String, Value)> = None;

    for line in lines {
        let Ok(mut val) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if !val.is_object() {
            continue;
        }

        if let Some(method) = val.get("method").and_then(Value::as_str).map(str::to_owned) {
            let req_id = val.get("id").filter(|v| !v.is_null()).cloned();
            if let Some(id) = req_id {
                flush_chunk(&mut pending_chunk, &mut out.events);
                if CLIENT_METHODS.contains(&method.as_str()) {
                    let params = val.get("params").cloned().unwrap_or(Value::Null);
                    out.events.push(AgentEvent::Request { id, method, params });
                } else {
                    out.immediate_replies.push(format_reply(
                        id,
                        None,
                        Some(AcpRpcError {
                            code: METHOD_NOT_FOUND,
                            message: format!("Orchid doesn't support {method}"),
                            data: None,
                        }),
                    ));
                }
            } else if method == "session/update" {
                push_session_update(&mut val, &mut pending_chunk, &mut out.events);
            }
            continue;
        }

        let Some(rpc_id) = val.get("id").and_then(Value::as_u64) else {
            continue;
        };
        flush_chunk(&mut pending_chunk, &mut out.events);
        if let Some(err) = val.get("error").filter(|v| !v.is_null()) {
            let error = AcpRpcError {
                code: err
                    .get("code")
                    .and_then(Value::as_i64)
                    .unwrap_or(INTERNAL_ERROR),
                message: err
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("Unknown error")
                    .to_owned(),
                data: err.get("data").cloned(),
            };
            out.responses.push((rpc_id, Err(error)));
        } else {
            let result = val.get("result").cloned().unwrap_or(Value::Null);
            out.responses.push((rpc_id, Ok(result)));
        }
    }

    flush_chunk(&mut pending_chunk, &mut out.events);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn coalesces_chunks_attaches_diffs_and_preserves_order_before_response() {
        let lines = vec![
            "stray log line".to_owned(),
            "[1, 2, 3]".to_owned(),
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "s1",
                    "update": { "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "Hello, " } }
                }
            })
            .to_string(),
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "s1",
                    "update": { "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "world!" } }
                }
            })
            .to_string(),
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "s1",
                    "update": {
                        "sessionUpdate": "tool_call_update",
                        "toolCallId": "t1",
                        "content": [{
                            "type": "diff",
                            "path": "note.md",
                            "oldText": "a\nb\nc\nd\ne\nf\n",
                            "newText": "a\nb\nX\nd\ne\nf\n"
                        }]
                    }
                }
            })
            .to_string(),
            json!({
                "jsonrpc": "2.0",
                "id": 7,
                "result": { "stopReason": "end_turn" }
            })
            .to_string(),
        ];

        let batch = process_acp_lines(&lines);
        assert!(batch.immediate_replies.is_empty());
        assert_eq!(batch.events.len(), 2);
        match &batch.events[0] {
            AgentEvent::Update { session_id, update } => {
                assert_eq!(session_id, "s1");
                assert_eq!(
                    update.pointer("/content/text"),
                    Some(&json!("Hello, world!"))
                );
            }
            other => panic!("expected update, got {other:?}"),
        }
        match &batch.events[1] {
            AgentEvent::Update { session_id, update } => {
                assert_eq!(session_id, "s1");
                let diff = update.pointer("/content/0/precomputedDiff").unwrap();
                assert_eq!(diff["path"], "note.md");
                assert_eq!(diff["added"], 1);
                assert_eq!(diff["removed"], 1);
                assert!(diff["hunks"].as_array().unwrap().len() >= 2);
            }
            other => panic!("expected tool update, got {other:?}"),
        }
        assert_eq!(
            batch.responses,
            vec![(7, Ok(json!({ "stopReason": "end_turn" })))]
        );
    }

    #[test]
    fn routes_supported_requests_and_answers_unsupported_immediately() {
        let lines = vec![
            json!({
                "jsonrpc": "2.0",
                "id": "r1",
                "method": "fs/read_text_file",
                "params": { "sessionId": "s1", "path": "/v/a.md" }
            })
            .to_string(),
            json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "terminal/create",
                "params": { "command": "ls" }
            })
            .to_string(),
            json!({
                "jsonrpc": "2.0",
                "id": 9,
                "error": { "code": -32000, "message": "auth required", "data": { "login": true } }
            })
            .to_string(),
        ];

        let batch = process_acp_lines(&lines);
        assert_eq!(
            batch.events,
            vec![AgentEvent::Request {
                id: json!("r1"),
                method: "fs/read_text_file".to_owned(),
                params: json!({ "sessionId": "s1", "path": "/v/a.md" }),
            }]
        );
        assert_eq!(batch.immediate_replies.len(), 1);
        let err_reply: Value = serde_json::from_str(&batch.immediate_replies[0]).unwrap();
        assert_eq!(err_reply["id"], 2);
        assert_eq!(err_reply["error"]["code"], METHOD_NOT_FOUND);
        assert_eq!(
            batch.responses,
            vec![(
                9,
                Err(AcpRpcError {
                    code: -32000,
                    message: "auth required".to_owned(),
                    data: Some(json!({ "login": true })),
                })
            )]
        );
    }
}
