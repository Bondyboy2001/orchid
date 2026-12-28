//! The installed Jupyter kernels, found the way Jupyter finds them: a
//! `kernels/<name>/kernel.json` in one of its data folders.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use jupyter_protocol::JupyterKernelspec;

use crate::languages;

/// What to run for `language` to get a kernel (and shared variables).
pub fn install_hint(language: &str) -> Option<String> {
    let row = languages::by_id(language)?;
    Some(format!(
        "No {} kernel, so this ran on its own. For variables shared between cells, install one: {}",
        row.name,
        row.kernel.as_ref()?.command
    ))
}

/// An installed kernel.
#[derive(Debug, Clone)]
pub struct Kernel {
    /// Its folder name, e.g. "python3".
    pub name: String,
    /// The folder holding `kernel.json`.
    pub dir: PathBuf,
    pub spec: JupyterKernelspec,
    /// `spec.language`, normalised.
    pub language: String,
}

/// Where Homebrew installs, each with a `Cellar` of versioned formulae.
const HOMEBREW: &[&str] = &["/opt/homebrew", "/usr/local", "/home/linuxbrew/.linuxbrew"];

/// Jupyter's data folders, plus Homebrew's, which the crate skips.
pub fn data_dirs() -> Vec<PathBuf> {
    let mut dirs = jupyter_zmq_client::data_dirs();
    dirs.extend(HOMEBREW.iter().map(|h| Path::new(h).join("share/jupyter")));
    let mut seen = HashSet::new();
    dirs.retain(|d| seen.insert(d.clone()));
    dirs
}

/// The kernels in `dirs`. Specs that can't be read, name no language, or whose
/// program is gone are skipped; a kernel name found twice keeps the
/// earlier folder's (Jupyter's order).
pub fn scan(dirs: &[PathBuf]) -> Vec<Kernel> {
    scan_in(dirs, &homebrew())
}

fn homebrew() -> Vec<PathBuf> {
    HOMEBREW.iter().map(PathBuf::from).collect()
}

/// `scan`, with programs an upgrade moved looked for under `homebrew`.
fn scan_in(dirs: &[PathBuf], homebrew: &[PathBuf]) -> Vec<Kernel> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for dir in dirs {
        let Ok(entries) = std::fs::read_dir(dir.join("kernels")) else {
            continue;
        };
        let mut folders: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
        folders.sort();
        for folder in folders {
            let Some(name) = folder.file_name().map(|n| n.to_string_lossy().into_owned()) else {
                continue;
            };
            if seen.contains(&name) {
                continue;
            }
            let Ok(text) = std::fs::read_to_string(folder.join("kernel.json")) else {
                continue;
            };
            let Ok(mut spec) = serde_json::from_str::<JupyterKernelspec>(&text) else {
                continue;
            };
            for arg in &mut spec.argv {
                *arg = follow_upgrade(arg, homebrew);
            }
            let Some(language) = languages::canonical(&spec.language) else {
                continue;
            };
            if !spec.argv.first().is_some_and(|p| program_exists(p)) {
                continue;
            }
            seen.insert(name.clone());
            out.push(Kernel {
                name,
                dir: folder,
                spec,
                language,
            });
        }
    }
    out
}

/// An absolute program must exist; a bare name is looked up on the PATH at launch.
fn program_exists(program: &str) -> bool {
    let path = Path::new(program);
    !path.is_absolute() || path.is_file()
}

/// `argv` with any program an upgrade moved found again (see `follow_upgrade`),
/// for a kernel found before the upgrade.
pub fn follow_upgrades(argv: &mut [String]) {
    let homebrew = homebrew();
    for arg in argv {
        *arg = follow_upgrade(arg, &homebrew);
    }
}

/// `arg`, unless it is a path into a Homebrew Cellar's version folder that is
/// gone (a kernel spec names `Cellar/r/4.6.1_1/…`, and `brew upgrade` removes
/// that version): then the same file through Homebrew's stable `opt/<formula>`
/// link, or in the newest version that has it.
fn follow_upgrade(arg: &str, homebrew: &[PathBuf]) -> String {
    let path = Path::new(arg);
    if !path.is_absolute() || path.exists() {
        return arg.to_string();
    }
    for prefix in homebrew {
        let Ok(inside) = path.strip_prefix(prefix.join("Cellar")) else {
            continue;
        };
        let mut parts = inside.components();
        let (Some(formula), Some(_version)) = (parts.next(), parts.next()) else {
            continue;
        };
        let rest = parts.as_path();
        let linked = prefix.join("opt").join(formula).join(rest);
        if linked.exists() {
            return linked.to_string_lossy().into_owned();
        }
        let mut versions: Vec<PathBuf> = std::fs::read_dir(prefix.join("Cellar").join(formula))
            .into_iter()
            .flatten()
            .flatten()
            .map(|e| e.path())
            .collect();
        versions.sort_by(|a, b| {
            let name = |p: &Path| {
                p.file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned()
            };
            orchid_api::sort::natural_cmp(&name(b), &name(a))
        });
        if let Some(found) = versions.iter().map(|v| v.join(rest)).find(|p| p.exists()) {
            return found.to_string_lossy().into_owned();
        }
    }
    arg.to_string()
}

/// The kernel for `language`: the newest-looking display name if several.
/// JavaScript without its own kernel runs in a TypeScript one (Deno's).
pub fn pick<'a>(kernels: &'a [Kernel], language: &str) -> Option<&'a Kernel> {
    let newest = |language: &str| {
        kernels
            .iter()
            .filter(|k| k.language == language)
            .max_by(|a, b| {
                orchid_api::sort::natural_cmp(&a.spec.display_name, &b.spec.display_name)
            })
    };
    newest(language).or_else(|| match language {
        "javascript" => newest("typescript"),
        _ => None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn spec(dir: &Path, name: &str, json: &str) {
        let d = dir.join("kernels").join(name);
        fs::create_dir_all(&d).unwrap();
        fs::write(d.join("kernel.json"), json).unwrap();
    }

    fn kernel_json(program: &str, language: &str, display: &str) -> String {
        format!(
            r#"{{"argv":["{program}","-f","{{connection_file}}"],"display_name":"{display}","language":"{language}"}}"#
        )
    }

    #[test]
    fn scan_reads_specs_and_skips_broken_ones() {
        let tmp = tempfile::tempdir().unwrap();
        spec(
            tmp.path(),
            "python3",
            &kernel_json("/bin/sh", "python", "Python 3.14"),
        );
        spec(
            tmp.path(),
            "gone",
            &kernel_json("/nowhere/julia", "julia", "Julia 1.12"),
        );
        spec(tmp.path(), "nameless", &kernel_json("/bin/sh", " ", "?"));
        spec(tmp.path(), "bad", "{ not json");
        let found = scan(&[tmp.path().to_path_buf()]);
        let names: Vec<&str> = found.iter().map(|k| k.name.as_str()).collect();
        assert_eq!(names, ["python3"]);
        assert_eq!(found[0].language, "python");
    }

    #[test]
    fn earlier_folders_win_for_the_same_kernel_name() {
        let (a, b) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        spec(a.path(), "rust", &kernel_json("/bin/sh", "rust", "Rust A"));
        spec(b.path(), "rust", &kernel_json("/bin/sh", "rust", "Rust B"));
        let found = scan(&[a.path().to_path_buf(), b.path().to_path_buf()]);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].spec.display_name, "Rust A");
    }

    #[test]
    fn pick_prefers_the_newest_looking_display_name() {
        let tmp = tempfile::tempdir().unwrap();
        spec(
            tmp.path(),
            "py39",
            &kernel_json("/bin/sh", "python", "Python 3.9"),
        );
        spec(
            tmp.path(),
            "py314",
            &kernel_json("/bin/sh", "python", "Python 3.14"),
        );
        spec(
            tmp.path(),
            "xcpp17",
            &kernel_json("/bin/sh", "cpp", "C++17"),
        );
        spec(
            tmp.path(),
            "xcpp20",
            &kernel_json("/bin/sh", "c++", "C++20"),
        );
        let found = scan(&[tmp.path().to_path_buf()]);
        assert_eq!(pick(&found, "python").unwrap().name, "py314");
        assert_eq!(pick(&found, "cpp").unwrap().name, "xcpp20");
        assert!(pick(&found, "julia").is_none());
        assert!(pick(&found, "javascript").is_none());
    }

    #[test]
    fn javascript_runs_in_a_typescript_kernel() {
        let tmp = tempfile::tempdir().unwrap();
        spec(
            tmp.path(),
            "deno",
            &kernel_json("/bin/sh", "typescript", "Deno"),
        );
        let found = scan(&[tmp.path().to_path_buf()]);
        assert_eq!(pick(&found, "javascript").unwrap().name, "deno");
        assert_eq!(pick(&found, "typescript").unwrap().name, "deno");
    }

    /// An executable file at `path`, and its folders.
    fn program(path: &Path) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, "").unwrap();
    }

    #[test]
    fn a_program_an_upgrade_moved_is_found_in_the_newest_version() {
        let brew = tempfile::tempdir().unwrap();
        let prefixes = [brew.path().to_path_buf()];
        let cellar = brew.path().join("Cellar/r");
        let old = cellar.join("4.6.1_1/lib/R/bin/R");
        let old = old.to_str().unwrap();
        program(&cellar.join("4.9.0/lib/R/bin/R"));
        program(&cellar.join("4.10.0/lib/R/bin/R"));
        // A version without the file doesn't count.
        fs::create_dir_all(cellar.join("4.11.0")).unwrap();
        assert_eq!(
            follow_upgrade(old, &prefixes),
            cellar.join("4.10.0/lib/R/bin/R").to_str().unwrap()
        );
        // Homebrew's stable link wins.
        let opt = brew.path().join("opt/r/lib/R/bin/R");
        program(&opt);
        assert_eq!(follow_upgrade(old, &prefixes), opt.to_str().unwrap());
        // Anything else is kept as it is.
        let kept = cellar.join("4.9.0/lib/R/bin/R");
        for arg in [
            kept.to_str().unwrap(),
            "/nowhere/Cellar/r/4.6.1_1/bin/R",
            &brew
                .path()
                .join("Cellar/julia/1.0/bin/julia")
                .to_string_lossy(),
            "julia",
            "{connection_file}",
        ] {
            assert_eq!(follow_upgrade(arg, &prefixes), arg);
        }
    }

    #[test]
    fn a_kernel_whose_program_an_upgrade_moved_is_kept() {
        let (data, brew) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let gone = brew.path().join("Cellar/julia/1.13.1_1/bin/julia");
        let now = brew.path().join("Cellar/julia/1.14.0/bin/julia");
        program(&now);
        spec(
            data.path(),
            "julia-1.13",
            &kernel_json(gone.to_str().unwrap(), "julia", "Julia 1.13"),
        );
        let found = scan_in(&[data.path().to_path_buf()], &[brew.path().to_path_buf()]);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].spec.argv[0], now.to_str().unwrap());
    }

    #[test]
    fn data_dirs_include_homebrew() {
        assert!(data_dirs().contains(&PathBuf::from("/opt/homebrew/share/jupyter")));
    }

    #[test]
    fn hints_name_the_install_command() {
        assert!(install_hint("julia").unwrap().contains("IJulia"));
        assert!(install_hint("r").unwrap().contains("IRkernel"));
        assert!(install_hint("ts").is_none());
        assert!(install_hint("typescript").unwrap().contains("deno jupyter"));
        assert!(install_hint("lua").is_none());
    }
}
