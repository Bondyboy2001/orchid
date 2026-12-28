//! `Orchid --benchmark-mcp`: the vault's tools over a throwaway vault, with no
//! app or window, for automated skill benchmarks.

use std::io::{self, Write};
use std::path::{Path, PathBuf};

use orchid_core::Vault;
use parking_lot::Mutex;
use serde_json::{Value, json};

use super::mcp::serve;
use super::vault_tools::vault_relative;
use super::{BENCHMARK_MCP_FLAG, Reply, tools, vault_tool};

/// A benchmark run's cache folder in the temp folder: this, its process id, a number.
const BENCH_CACHE: &str = "orchid-bench-cache-";

/// Delete the caches in `temp` of benchmark runs that were killed, which
/// couldn't delete their own.
fn clear_dead_caches(temp: &Path) {
    // Elsewhere `process_alive` can't tell a run that's still going.
    if !cfg!(unix) {
        return;
    }
    for entry in std::fs::read_dir(temp).into_iter().flatten().flatten() {
        let name = entry.file_name();
        let pid = name
            .to_str()
            .and_then(|n| n.strip_prefix(BENCH_CACHE)?.split('-').next()?.parse().ok());
        if pid.is_some_and(|pid| !orchid_api::process::process_alive(pid)) {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

fn run_headless_outline(vault: &Vault, args: &Value) -> Reply {
    let Some(raw) = args.get("path").and_then(Value::as_str) else {
        return Reply::error("Expected `path`.");
    };
    let Ok(rel) = vault_relative(vault.root(), raw) else {
        return Reply::error(format!("“{raw}” isn't in the vault"));
    };
    if orchid_core::is_pdf(&rel) {
        let file = vault.root().join(&rel);
        let Some(entries) = crate::pdf_kit::pdf_outline(&file) else {
            return Reply::ok(json!({"path": rel, "outline": []}).to_string());
        };
        return Reply::ok(json!({"path": rel, "outline": entries}).to_string());
    }
    match vault.read(&rel) {
        Ok(note) => {
            let mut headings = Vec::new();
            let mut in_fence = false;
            for (idx, line) in note.text.lines().enumerate() {
                let trimmed = line.trim_start();
                if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
                    in_fence = !in_fence;
                    continue;
                }
                if in_fence {
                    continue;
                }
                let hashes = trimmed.bytes().take_while(|&b| b == b'#').count();
                if (1..=6).contains(&hashes)
                    && trimmed.as_bytes().get(hashes).is_some_and(|&b| b == b' ')
                {
                    headings.push(json!({
                        "level": hashes,
                        "text": trimmed[hashes + 1..].trim(),
                        "line": idx + 1,
                    }));
                }
            }
            Reply::ok(json!({"path": rel, "outline": headings}).to_string())
        }
        Err(e) => Reply::error(e.to_string()),
    }
}

/// `Orchid --benchmark-mcp <temp-vault-dir> [--trace <trace.jsonl>]` or
/// `Orchid --benchmark-mcp --print-tools`: headless MCP server against a
/// disposable temp vault for automated A/B skill benchmarks.
pub fn run_benchmark_mcp(mut args: impl Iterator<Item = String>) {
    let Some(first) = args.next() else {
        eprintln!(
            "usage: Orchid {BENCHMARK_MCP_FLAG} <temp-vault-dir> [--trace <file>] | --print-tools"
        );
        std::process::exit(2);
    };
    if first == "--print-tools" {
        println!(
            "{}",
            serde_json::to_string_pretty(&tools()).unwrap_or_else(|_| tools().to_string())
        );
        return;
    }
    let mut trace_path: Option<PathBuf> = None;
    while let Some(arg) = args.next() {
        if arg == "--trace" {
            trace_path = args.next().map(PathBuf::from);
        }
    }
    let root = match PathBuf::from(&first).canonicalize() {
        Ok(p) => p,
        Err(e) => {
            eprintln!("invalid benchmark vault path {first}: {e}");
            std::process::exit(2);
        }
    };
    let tmp_canon = std::env::temp_dir()
        .canonicalize()
        .unwrap_or_else(|_| std::env::temp_dir());
    let in_tmp = root.starts_with(&tmp_canon)
        || root.starts_with("/private/tmp")
        || root.starts_with("/tmp");
    if !in_tmp {
        eprintln!(
            "Refusing to run benchmark MCP outside temp directory: {}",
            root.display()
        );
        std::process::exit(2);
    }
    clear_dead_caches(&std::env::temp_dir());
    let cache_dir = std::env::temp_dir().join(format!(
        "{BENCH_CACHE}{}-{}",
        std::process::id(),
        fastrand::u64(..)
    ));
    let _ = std::fs::create_dir_all(&cache_dir);
    let vault = match Vault::open(
        &root,
        &cache_dir,
        orchid_core::VaultOptions {
            watch: false,
            background: false,
            ..Default::default()
        },
    ) {
        Ok(v) => v,
        Err(e) => {
            let _ = std::fs::remove_dir_all(&cache_dir);
            eprintln!("failed to open benchmark vault: {e}");
            std::process::exit(1);
        }
    };
    let trace_lock = trace_path.map(Mutex::new);
    let stdin = io::stdin();
    let result = serve(stdin.lock(), io::stdout(), |tool, call_args| {
        let started = std::time::Instant::now();
        let reply = if let Some(run) = vault_tool(tool) {
            run(&vault, call_args)
        } else if tool == "outline" {
            run_headless_outline(&vault, call_args)
        } else if tool == "open_in_orchid" {
            Reply::ok(
                json!({
                    "opened": call_args.get("path").and_then(Value::as_str).unwrap_or(""),
                    "headless": true
                })
                .to_string(),
            )
        } else {
            Reply::error(format!(
                "Tool `{tool}` is unavailable in headless benchmark mode."
            ))
        };
        if let Some(lock) = &trace_lock {
            let elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;
            let error_preview = if reply.is_error {
                Some(reply.text.chars().take(240).collect::<String>())
            } else {
                None
            };
            let entry = json!({
                "tool": tool,
                "args": call_args,
                "durationMs": (elapsed_ms * 100.0).round() / 100.0,
                "isError": reply.is_error,
                "replyBytes": reply.text.len(),
                "images": reply.images.len(),
                "error": error_preview,
            });
            let path = lock.lock();
            if let Ok(mut file) = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&*path)
            {
                let _ = writeln!(file, "{entry}");
            }
        }
        reply
    });
    let _ = std::fs::remove_dir_all(&cache_dir);
    if let Err(e) = result {
        eprintln!("{e}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn a_killed_benchmark_runs_cache_is_cleared_and_a_live_ones_kept() {
        let temp = tempfile::tempdir().unwrap();
        let mut gone = std::process::Command::new("true").spawn().unwrap();
        gone.wait().unwrap();
        let folder = |name: String| {
            let dir = temp.path().join(name);
            std::fs::create_dir(&dir).unwrap();
            dir
        };
        let dead = folder(format!("{BENCH_CACHE}{}-1", gone.id()));
        let live = folder(format!("{BENCH_CACHE}{}-1", std::process::id()));
        let other = folder(format!("something-else-{}-1", gone.id()));
        clear_dead_caches(temp.path());
        assert!(!dead.exists());
        assert!(live.exists() && other.exists());
    }
}
