//! The copilot's agents, and its saved chats.

use std::path::Path;

use orchid_api::{CmdError, CmdResult};
use orchid_run::acp::{AcpResponse, AcpRpcError, AgentEvent};
use orchid_run::agent::{AgentExit, Agents, Spawn};
use orchid_run::run::Runs;
use tauri::ipc::{Channel, Request, Response};
use tauri::{AppHandle, Manager, Runtime, State};

use crate::shell::Shell;

use super::{blocking, raw_text};

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn agent_start<R: Runtime>(
    app: AppHandle<R>,
    agent_id: u32,
    program: String,
    args: Vec<String>,
    env: Vec<(String, String)>,
    files: Vec<(String, String)>,
    on_events: Channel<Vec<AgentEvent>>,
) -> CmdResult<AgentExit> {
    blocking(move || {
        let dir = app
            .path()
            .app_cache_dir()
            .map_err(|e| CmdError::Internal(e.to_string()))?
            .join("agents");
        if !files.is_empty() {
            std::fs::create_dir_all(&dir).map_err(|e| CmdError::Io(e.to_string()))?;
            for (name, text) in &files {
                let file = Path::new(name)
                    .file_name()
                    .ok_or_else(|| CmdError::InvalidPath(name.clone()))?;
                let target = dir.join(file);
                if std::fs::read(&target).ok().as_deref() != Some(text.as_bytes()) {
                    std::fs::write(target, text).map_err(|e| CmdError::Io(e.to_string()))?;
                }
            }
        }
        let args: Vec<String> = args
            .iter()
            .map(|a| a.replace("{files}", &dir.to_string_lossy()))
            .collect();
        let root = app.state::<Shell>().vault()?.root().to_path_buf();
        let runs = app.state::<Runs>();
        // UI env entries come last so they override ambient shell variables.
        let mut env: Vec<(String, String)> = runs.tool_env().into_iter().chain(env).collect();
        env.push(("ORCHID_VAULT".into(), root.to_string_lossy().into_owned()));
        let spawn = Spawn {
            program: &program,
            args: &args,
            env: &env,
            cwd: &root,
        };
        app.state::<Agents>()
            .run_acp(agent_id, &spawn, runs.search_path(), &|events| {
                on_events.send(events).is_ok()
            })
    })
    .await
}

struct PendingGuard<'a, R: Runtime> {
    app: &'a AppHandle<R>,
    agent_id: u32,
    rpc_id: u64,
    armed: bool,
}

impl<R: Runtime> Drop for PendingGuard<'_, R> {
    fn drop(&mut self) {
        if self.armed {
            self.app
                .state::<Agents>()
                .cancel_pending(self.agent_id, self.rpc_id);
        }
    }
}

#[tauri::command]
pub async fn agent_request<R: Runtime>(
    app: AppHandle<R>,
    agent_id: u32,
    method: String,
    params: serde_json::Value,
) -> CmdResult<AcpResponse> {
    let app_send = app.clone();
    let (rpc_id, rx) = blocking(move || {
        app_send
            .state::<Agents>()
            .start_request(agent_id, &method, params)
    })
    .await?;
    let mut guard = PendingGuard {
        app: &app,
        agent_id,
        rpc_id,
        armed: true,
    };
    let res = rx.await;
    guard.armed = false;
    match res {
        Ok(Ok(result)) => Ok(AcpResponse::Ok { result }),
        Ok(Err(error)) => Ok(AcpResponse::Err { error }),
        Err(_) => Err(CmdError::Io("The agent stopped".into())),
    }
}

#[tauri::command]
pub async fn agent_notify<R: Runtime>(
    app: AppHandle<R>,
    agent_id: u32,
    method: String,
    params: serde_json::Value,
) -> CmdResult<()> {
    blocking(move || app.state::<Agents>().notify(agent_id, &method, params)).await
}

#[tauri::command]
pub async fn agent_reply<R: Runtime>(
    app: AppHandle<R>,
    agent_id: u32,
    id: serde_json::Value,
    result: Option<serde_json::Value>,
    error: Option<AcpRpcError>,
) -> CmdResult<()> {
    blocking(move || app.state::<Agents>().reply(agent_id, id, result, error)).await
}

#[tauri::command(async)]
pub fn agent_stop(agents: State<'_, Agents>, agent_id: u32) {
    agents.stop(agent_id);
}

#[tauri::command(async)]
pub fn agent_idle(agents: State<'_, Agents>, agent_id: u32) -> bool {
    agents.idle(agent_id)
}

#[tauri::command]
pub async fn chats_list<R: Runtime>(app: AppHandle<R>) -> CmdResult<Vec<serde_json::Value>> {
    blocking(move || {
        let shell = app.state::<Shell>();
        Ok(shell.chats.list(shell.vault()?.root()))
    })
    .await
}

#[tauri::command]
pub async fn chat_load<R: Runtime>(app: AppHandle<R>, id: String) -> CmdResult<Response> {
    blocking(move || {
        let shell = app.state::<Shell>();
        let chat = shell.chats.load(shell.vault()?.root(), &id)?;
        Ok(Response::new(chat.into_bytes()))
    })
    .await
}

#[tauri::command]
pub async fn chat_save<R: Runtime>(app: AppHandle<R>, request: Request<'_>) -> CmdResult<()> {
    let (id, chat) = raw_text(&request, "id")?;
    blocking(move || {
        let shell = app.state::<Shell>();
        shell.chats.save(shell.vault()?.root(), &id, &chat)
    })
    .await
}

#[tauri::command]
pub async fn chat_delete<R: Runtime>(app: AppHandle<R>, id: String) -> CmdResult<()> {
    blocking(move || {
        let shell = app.state::<Shell>();
        shell.chats.delete(shell.vault()?.root(), &id)
    })
    .await
}

#[tauri::command]
pub async fn chat_search<R: Runtime>(app: AppHandle<R>, query: String) -> CmdResult<Vec<String>> {
    blocking(move || {
        let shell = app.state::<Shell>();
        Ok(shell.chats.search(shell.vault()?.root(), &query))
    })
    .await
}

#[tauri::command]
pub async fn chat_rename_notes<R: Runtime>(
    app: AppHandle<R>,
    from: String,
    to: String,
    skip_ids: Vec<String>,
) -> CmdResult<u32> {
    blocking(move || {
        let shell = app.state::<Shell>();
        Ok(shell
            .chats
            .rename_notes(shell.vault()?.root(), &from, &to, &skip_ids))
    })
    .await
}
