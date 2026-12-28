//! Where the programs run from Orchid (Run file, its Terminal, the
//! copilot's agents) keep the files they make for themselves (byte code,
//! lint caches, R's history), so none land beside a note: a folder per tool
//! under `<app cache>/tools`. manim run by hand renders into `tools/manim`,
//! set in its user config: it reads no variable for that.

use std::path::Path;

/// The variables that send each tool's files into `dir`.
pub fn env(dir: &Path) -> Vec<(String, String)> {
    // R writes its history file but won't make the folder for it.
    let _ = std::fs::create_dir_all(dir.join("R"));
    [
        ("PYTHONPYCACHEPREFIX", "pycache"),
        ("RUFF_CACHE_DIR", "ruff"),
        ("MYPY_CACHE_DIR", "mypy"),
        ("R_HISTFILE", "R/history"),
    ]
    .into_iter()
    .map(|(name, sub)| (name.into(), dir.join(sub).to_string_lossy().into_owned()))
    .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_tool_writes_under_the_cache() {
        let tools = tempfile::tempdir().unwrap();
        for (_, path) in env(tools.path()) {
            assert!(
                std::path::Path::new(&path).starts_with(tools.path()),
                "{path}"
            );
        }
        assert!(tools.path().join("R").is_dir());
    }
}
