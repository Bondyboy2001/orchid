//! System & external-tooling diagnostics for Settings and bug reports.

use std::ffi::OsStr;
use std::path::PathBuf;

use orchid_api::CmdResult;
use orchid_run::languages::LANGUAGES;
use orchid_run::notebook::kernels;
use serde::Serialize;
use tauri::{AppHandle, Manager, Runtime};

use crate::commands::blocking;

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct KernelCheck {
    pub name: String,
    pub language: String,
    pub found: bool,
    pub kernel_name: Option<String>,
    pub path: Option<String>,
    pub install_hint: String,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct ToolCheck {
    pub name: String,
    pub command: String,
    #[cfg_attr(feature = "ts", ts(type = "\"compiler\" | \"scripting\""))]
    pub category: String,
    pub found: bool,
    pub path: Option<String>,
    pub install_hint: String,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsReport {
    pub version: String,
    pub os: String,
    pub arch: String,
    pub kernels: Vec<KernelCheck>,
    pub tools: Vec<ToolCheck>,
}

/// The kernels of the languages that have one, by the name each is known by.
fn check_kernels(kernel_dirs: &[PathBuf]) -> Vec<KernelCheck> {
    let installed = kernels::scan(kernel_dirs);
    LANGUAGES
        .iter()
        // Deno's kernel is both's.
        .filter(|l| l.id != "javascript")
        .filter_map(|l| Some((l, l.kernel.as_ref()?)))
        .map(|(l, kernel)| {
            let found = kernels::pick(&installed, l.id);
            KernelCheck {
                name: match l.id {
                    "typescript" => "JavaScript / TypeScript",
                    _ => l.name,
                }
                .to_owned(),
                language: l.id.to_owned(),
                found: found.is_some(),
                kernel_name: found.map(|k| k.spec.display_name.clone()),
                path: found.map(|k| k.dir.to_string_lossy().into_owned()),
                install_hint: kernel.command.to_owned(),
            }
        })
        .collect()
}

fn check_tool_any(
    search_path: &OsStr,
    category: &str,
    name: &str,
    commands: &[&str],
    install_hint: &str,
) -> ToolCheck {
    let found = commands
        .iter()
        .find_map(|cmd| orchid_api::process::find_program(cmd, search_path).map(|p| (*cmd, p)));
    let command = found
        .as_ref()
        .map(|(cmd, _)| *cmd)
        .or_else(|| commands.first().copied())
        .unwrap_or_default();
    ToolCheck {
        name: name.to_owned(),
        command: command.to_owned(),
        category: category.to_owned(),
        found: found.is_some(),
        path: found.map(|(_, p)| p.to_string_lossy().into_owned()),
        install_hint: install_hint.to_owned(),
    }
}

fn collect_report(
    version: String,
    search_path: &OsStr,
    kernel_dirs: &[PathBuf],
) -> DiagnosticsReport {
    let tools = vec![
        // Compiled & Export
        check_tool_any(
            search_path,
            "compiler",
            "C",
            &["clang", "cc"],
            "xcode-select --install",
        ),
        check_tool_any(
            search_path,
            "compiler",
            "C++",
            &["clang++", "c++"],
            "xcode-select --install",
        ),
        check_tool_any(
            search_path,
            "compiler",
            "Rust",
            &["rustc"],
            "https://rustup.rs",
        ),
        check_tool_any(search_path, "compiler", "Go", &["go"], "brew install go"),
        check_tool_any(search_path, "compiler", "Zig", &["zig"], "brew install zig"),
        check_tool_any(
            search_path,
            "compiler",
            "Swift",
            &["swiftc"],
            "xcode-select --install",
        ),
        check_tool_any(
            search_path,
            "compiler",
            "Haskell",
            &["ghc"],
            "brew install ghc",
        ),
        check_tool_any(
            search_path,
            "compiler",
            "OCaml",
            &["ocamlopt"],
            "brew install ocaml",
        ),
        check_tool_any(
            search_path,
            "compiler",
            "Lean 4",
            &["lean"],
            "https://lean-lang.org/install/",
        ),
        check_tool_any(
            search_path,
            "compiler",
            "Kotlin",
            &["kotlinc"],
            "brew install kotlin",
        ),
        check_tool_any(
            search_path,
            "compiler",
            "Java",
            &["java"],
            "brew install openjdk",
        ),
        check_tool_any(
            search_path,
            "compiler",
            "Scala",
            &["scala-cli", "scala"],
            "brew install scala-cli",
        ),
        check_tool_any(
            search_path,
            "compiler",
            "C# / .NET",
            &["dotnet"],
            "https://dotnet.microsoft.com/download",
        ),
        check_tool_any(
            search_path,
            "compiler",
            "Bun",
            &["bun"],
            "curl -fsSL https://bun.sh/install | bash",
        ),
        // Scripting & Documents
        check_tool_any(
            search_path,
            "scripting",
            "Python",
            &["python3"],
            "brew install python",
        ),
        check_tool_any(
            search_path,
            "scripting",
            "Julia",
            &["julia"],
            "curl -fsSL https://install.julialang.org | sh",
        ),
        check_tool_any(
            search_path,
            "scripting",
            "R",
            &["Rscript"],
            "brew install r",
        ),
        check_tool_any(
            search_path,
            "scripting",
            "Jupyter",
            &["jupyter"],
            "pip install jupyter ipykernel",
        ),
        check_tool_any(
            search_path,
            "scripting",
            "Ruby",
            &["ruby"],
            "brew install ruby",
        ),
        check_tool_any(
            search_path,
            "scripting",
            "Perl",
            &["perl"],
            "brew install perl",
        ),
        check_tool_any(
            search_path,
            "scripting",
            "Lua",
            &["lua"],
            "brew install lua",
        ),
        check_tool_any(
            search_path,
            "scripting",
            "DuckDB",
            &["duckdb"],
            "brew install duckdb",
        ),
        check_tool_any(
            search_path,
            "scripting",
            "LaTeX (pdflatex)",
            &["pdflatex"],
            "brew install --cask mactex-no-gui",
        ),
        check_tool_any(
            search_path,
            "scripting",
            "Typst CLI",
            &["typst"],
            "brew install typst",
        ),
        check_tool_any(
            search_path,
            "scripting",
            "Manim",
            &["manim"],
            "pip install manim",
        ),
        check_tool_any(
            search_path,
            "scripting",
            "Git",
            &["git"],
            "xcode-select --install",
        ),
    ];

    DiagnosticsReport {
        version,
        os: std::env::consts::OS.to_owned(),
        arch: std::env::consts::ARCH.to_owned(),
        kernels: check_kernels(kernel_dirs),
        tools,
    }
}

#[tauri::command]
pub async fn diagnostics_report<R: Runtime>(app: AppHandle<R>) -> CmdResult<DiagnosticsReport> {
    let version = app.package_info().version.to_string();
    blocking(move || {
        let search_path = app.state::<orchid_run::run::Runs>().search_path().clone();
        Ok(collect_report(version, &search_path, &kernels::data_dirs()))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    fn make_exec(dir: &std::path::Path, name: &str) {
        let path = dir.join(name);
        fs::write(&path, "#!/bin/sh\n").unwrap();
        let mut perms = fs::metadata(&path).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&path, perms).unwrap();
    }

    #[test]
    fn collect_report_includes_all_kernels_categories_and_fallbacks() {
        let tmp = tempfile::tempdir().unwrap();
        let bin = tmp.path().join("bin");
        let kdir = tmp.path().join("jupyter");
        let py_k = kdir.join("kernels/python3");
        let deno_k = kdir.join("kernels/deno");
        fs::create_dir_all(&bin).unwrap();
        fs::create_dir_all(&py_k).unwrap();
        fs::create_dir_all(&deno_k).unwrap();
        fs::write(
            py_k.join("kernel.json"),
            r#"{"argv":["/bin/sh","-f","{connection_file}"],"display_name":"Python 3.14","language":"python"}"#,
        )
        .unwrap();
        fs::write(
            deno_k.join("kernel.json"),
            r#"{"argv":["/bin/sh","-f","{connection_file}"],"display_name":"Deno","language":"typescript"}"#,
        )
        .unwrap();
        // Provide fallback commands for C (cc) and Scala (scala).
        make_exec(&bin, "cc");
        make_exec(&bin, "scala");

        let report = collect_report("0.1.1".into(), bin.as_os_str(), &[kdir]);
        assert_eq!(report.version, "0.1.1");
        let py = report
            .kernels
            .iter()
            .find(|k| k.language == "python")
            .unwrap();
        assert!(py.found);
        assert_eq!(py.kernel_name.as_deref(), Some("Python 3.14"));
        assert!(py.path.is_some());
        let ts = report
            .kernels
            .iter()
            .find(|k| k.language == "typescript")
            .unwrap();
        assert!(ts.found);
        assert_eq!(ts.kernel_name.as_deref(), Some("Deno"));
        let rust_k = report
            .kernels
            .iter()
            .find(|k| k.language == "rust")
            .unwrap();
        assert!(!rust_k.found);

        let compilers: Vec<_> = report
            .tools
            .iter()
            .filter(|t| t.category == "compiler")
            .collect();
        let scripting: Vec<_> = report
            .tools
            .iter()
            .filter(|t| t.category == "scripting")
            .collect();

        let c_tool = compilers.iter().find(|t| t.name == "C").unwrap();
        assert!(c_tool.found);
        assert_eq!(c_tool.command, "cc");

        let scala_tool = compilers.iter().find(|t| t.name == "Scala").unwrap();
        assert!(scala_tool.found);
        assert_eq!(scala_tool.command, "scala");

        assert!(scripting.iter().any(|t| t.name == "Typst CLI"));
    }
}
