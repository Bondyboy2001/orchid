use std::collections::HashSet;
use std::ops::ControlFlow;
use std::sync::atomic::Ordering;

use orchid_api::CmdResult;
use orchid_core::{
    ExactSearch, HeadingMatch, MatchCount, ReplaceReport, ResolvedLink, SearchHit, SwitchMatch,
    TagCount, Vault,
};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, Runtime};

use crate::CoreResultExt as _;
use crate::shell::Shell;

use super::blocking;

#[tauri::command]
pub async fn quick_switch<R: Runtime>(
    app: AppHandle<R>,
    query: String,
    limit: usize,
) -> CmdResult<Vec<SwitchMatch>> {
    blocking(move || Ok(app.state::<Shell>().vault()?.quick_switch(&query, limit))).await
}

// Deliver the first match immediately, then amortize webview IPC across rows.
#[derive(Default)]
struct HitBatches {
    pending: Vec<SearchHit>,
    sent: u32,
}

impl HitBatches {
    fn push(
        &mut self,
        hit: SearchHit,
        send: impl FnOnce(Vec<SearchHit>) -> bool,
    ) -> ControlFlow<()> {
        self.pending.push(hit);
        if self.sent == 0 || self.pending.len() == 16 {
            return self.flush(send);
        }
        ControlFlow::Continue(())
    }

    fn flush(&mut self, send: impl FnOnce(Vec<SearchHit>) -> bool) -> ControlFlow<()> {
        let count = self.pending.len() as u32;
        if count != 0 && !send(std::mem::take(&mut self.pending)) {
            return ControlFlow::Break(());
        }
        self.sent += count;
        ControlFlow::Continue(())
    }
}

#[tauri::command]
pub async fn search<R: Runtime>(
    app: AppHandle<R>,
    query: String,
    limit: usize,
    exact: Option<ExactSearch>,
    on_hit: Channel<Vec<SearchHit>>,
) -> CmdResult<u32> {
    let generation = app
        .state::<Shell>()
        .search_generation
        .fetch_add(1, Ordering::SeqCst)
        .wrapping_add(1);
    blocking(move || {
        let mut batches = HitBatches::default();
        let deliver = |hits| on_hit.send(hits).is_ok();
        let send = |hit| batches.push(hit, deliver);
        let vault = app.state::<Shell>().vault()?;
        let shell = app.state::<Shell>();
        let stale = || shell.search_generation.load(Ordering::SeqCst) != generation;
        let result = match exact {
            Some(opts) => vault.search_exact_cancellable(&query, opts, limit, stale, send),
            None => vault.search_cancellable(&query, limit, stale, send),
        };
        if stale() {
            return Ok(batches.sent);
        }
        result.into_cmd()?;
        let _ = batches.flush(deliver);
        Ok(batches.sent)
    })
    .await
}

/// The files `path` links to or embeds, each once.
pub(crate) fn linked_files(vault: &Vault, path: &str) -> orchid_core::Result<Vec<String>> {
    let mut seen = HashSet::new();
    Ok(vault
        .outgoing(path)?
        .into_iter()
        .filter_map(|l| l.target_path)
        .filter(|p| seen.insert(p.clone()))
        .collect())
}

/// The notes that link to or embed `path`, each once.
pub(crate) fn linking_notes(vault: &Vault, path: &str) -> orchid_core::Result<Vec<String>> {
    let mut notes = vault.backlinks(path)?;
    notes.dedup();
    Ok(notes)
}

#[tauri::command]
pub async fn links_from<R: Runtime>(app: AppHandle<R>, path: String) -> CmdResult<Vec<String>> {
    blocking(move || linked_files(&*app.state::<Shell>().vault()?, &path).into_cmd()).await
}

#[tauri::command]
pub async fn linked_from<R: Runtime>(app: AppHandle<R>, path: String) -> CmdResult<Vec<String>> {
    blocking(move || linking_notes(&*app.state::<Shell>().vault()?, &path).into_cmd()).await
}

/// As `linked_from`, each note with the sentences its links are in.
#[tauri::command]
pub async fn link_contexts<R: Runtime>(
    app: AppHandle<R>,
    path: String,
) -> CmdResult<Vec<SearchHit>> {
    blocking(move || {
        app.state::<Shell>()
            .vault()?
            .link_contexts(&path)
            .into_cmd()
    })
    .await
}

#[tauri::command]
pub async fn headings_matching<R: Runtime>(
    app: AppHandle<R>,
    query: String,
    limit: usize,
) -> CmdResult<Vec<HeadingMatch>> {
    blocking(move || {
        app.state::<Shell>()
            .vault()?
            .headings_matching(&query, limit)
            .into_cmd()
    })
    .await
}

#[tauri::command]
pub async fn open_tasks<R: Runtime>(app: AppHandle<R>) -> CmdResult<u32> {
    blocking(move || app.state::<Shell>().vault()?.open_tasks().into_cmd()).await
}

#[tauri::command]
pub async fn count_matches<R: Runtime>(
    app: AppHandle<R>,
    query: String,
    exact: ExactSearch,
    skip: Vec<String>,
) -> CmdResult<MatchCount> {
    blocking(move || {
        app.state::<Shell>()
            .vault()?
            .count_matches(&query, exact, &skip)
            .into_cmd()
    })
    .await
}

/// Replace what an exact search finds, in every note or in `only`.
#[tauri::command]
pub async fn replace_matches<R: Runtime>(
    app: AppHandle<R>,
    query: String,
    exact: ExactSearch,
    replacement: String,
    only: Option<String>,
    skip: Vec<String>,
) -> CmdResult<ReplaceReport> {
    blocking(move || {
        app.state::<Shell>()
            .vault()?
            .replace_matches(&query, exact, &replacement, only.as_deref(), &skip)
            .into_cmd()
    })
    .await
}

#[tauri::command]
pub async fn tags<R: Runtime>(app: AppHandle<R>) -> CmdResult<Vec<TagCount>> {
    blocking(move || app.state::<Shell>().vault()?.tags().into_cmd()).await
}

#[tauri::command]
pub async fn dead_links<R: Runtime>(app: AppHandle<R>) -> CmdResult<Vec<orchid_core::DeadLink>> {
    blocking(move || app.state::<Shell>().vault()?.dead_links().into_cmd()).await
}

#[tauri::command]
pub async fn link_health<R: Runtime>(app: AppHandle<R>) -> CmdResult<orchid_core::LinkHealth> {
    blocking(move || app.state::<Shell>().vault()?.link_health().into_cmd()).await
}

#[tauri::command]
pub async fn resolve_link<R: Runtime>(
    app: AppHandle<R>,
    from: String,
    target: String,
    markdown: bool,
) -> CmdResult<Option<ResolvedLink>> {
    blocking(move || {
        Ok(app
            .state::<Shell>()
            .vault()?
            .resolve_link(&from, &target, markdown))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn streams_first_hit_then_ordered_batches_and_tail() {
        let mut batches = HitBatches::default();
        let mut sizes = Vec::new();
        let mut lines = Vec::new();
        let mut deliver = |hits: Vec<SearchHit>| {
            sizes.push(hits.len());
            lines.extend(hits.into_iter().map(|hit| hit.line));
            true
        };
        for line in 0..100 {
            let hit = SearchHit {
                path: line.to_string(),
                snippet: String::new(),
                line,
                section: None,
                more: Vec::new(),
            };
            assert!(batches.push(hit, &mut deliver).is_continue());
        }
        assert!(batches.flush(deliver).is_continue());
        assert_eq!(sizes[0], 1, "the first hit goes at once");
        assert!(sizes.len() < 20, "the rest go in batches");
        assert_eq!(lines, (0..100).collect::<Vec<_>>());
        assert_eq!(batches.sent, 100);
    }
}
