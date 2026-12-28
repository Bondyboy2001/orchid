//! The languages Orchid runs, one row each: their names, their files, their
//! Jupyter kernels and their environments. The app's copy,
//! `packages/shared/src/gen/languages.ts`, is written from this table.

/// A language cells and files can be in.
pub struct Language {
    /// What the rest of Orchid calls it.
    pub id: &'static str,
    pub name: &'static str,
    /// Its other fence names.
    pub aliases: &'static [&'static str],
    /// The extension Run file knows it by: how a cell runs fresh.
    pub ext: &'static str,
    /// "New notebook" offers it, in the table's order.
    pub notebook: bool,
    pub kernel: Option<Kernel>,
    /// A folder can have an environment of it.
    pub env: Option<Environment>,
}

/// A language's Jupyter kernel, which its cells need to share variables.
#[derive(PartialEq, Eq, Debug)]
pub struct Kernel {
    /// The kernel as messages about installing it call it.
    pub name: &'static str,
    /// What to run by hand to get it.
    pub command: &'static str,
    /// How Orchid installs it itself; None for Python, whose environments
    /// Orchid makes.
    pub installer: Option<Installer>,
}

/// The program that must be on the PATH, and a `sh` script that installs the
/// kernel's spec where Jupyter looks (`$JUPYTER_DATA_DIR`, which the caller
/// sets to `user_data_dir`).
#[derive(PartialEq, Eq, Debug)]
pub struct Installer {
    pub program: &'static str,
    pub script: &'static str,
}

pub struct Environment {
    /// Its source files' extensions.
    pub sources: &'static [&'static str],
    pub headers: &'static [&'static str],
    /// The version (edition, standard) a new one gets; "" for a language
    /// whose environments have none.
    pub version: &'static str,
}

pub const PYTHON_VERSION: &str = "3.13";
pub const RUST_EDITION: &str = "2024";
pub const C_STANDARD: &str = "c17";
pub const CPP_STANDARD: &str = "c++20";

const DENO: Option<Kernel> = Some(Kernel {
    name: "Deno",
    command: "deno jupyter --install",
    installer: Some(Installer {
        program: "deno",
        script: "deno jupyter --install",
    }),
});

/// In a folder of its own: Homebrew's micromamba makes environments inside its
/// version's folder, which the next `brew upgrade` deletes.
const XEUS_CPP: Option<Kernel> = Some(Kernel {
    name: "C and C++",
    command: "micromamba create -p ~/.local/share/mamba/envs/xeus-cpp -c conda-forge xeus-cpp, then jupyter kernelspec install --user ~/.local/share/mamba/envs/xeus-cpp/share/jupyter/kernels/xcpp23",
    installer: Some(Installer {
        program: "micromamba",
        script: r#"prefix="$HOME/.local/share/mamba/envs/xeus-cpp" && micromamba create -y -p "$prefix" -c conda-forge xeus-cpp && mkdir -p "$JUPYTER_DATA_DIR/kernels" && cp -R "$prefix"/share/jupyter/kernels/xc* "$JUPYTER_DATA_DIR/kernels/""#,
    }),
});

/// A language with no kernel or environment Orchid sets up.
const fn plain(id: &'static str, name: &'static str, ext: &'static str) -> Language {
    Language {
        id,
        name,
        aliases: &[],
        ext,
        notebook: true,
        kernel: None,
        env: None,
    }
}

pub const LANGUAGES: &[Language] = &[
    Language {
        aliases: &["py", "python3", "ipython"],
        kernel: Some(Kernel {
            name: "Python",
            command: "python3 -m pip install ipykernel && python3 -m ipykernel install --user",
            installer: None,
        }),
        env: Some(Environment {
            sources: &["py"],
            headers: &[],
            version: PYTHON_VERSION,
        }),
        ..plain("python", "Python", "py")
    },
    Language {
        aliases: &["jl"],
        kernel: Some(Kernel {
            name: "Julia",
            command: r#"julia -e 'using Pkg; Pkg.add("IJulia")'"#,
            installer: Some(Installer {
                program: "julia",
                script: r#"julia --startup-file=no -e 'import Pkg; Pkg.add("IJulia"); import IJulia; IJulia.installkernel("Julia")'"#,
            }),
        }),
        env: Some(Environment {
            sources: &["jl"],
            headers: &[],
            version: "",
        }),
        ..plain("julia", "Julia", "jl")
    },
    Language {
        kernel: Some(Kernel {
            name: "R",
            command: r#"Rscript -e 'install.packages("IRkernel"); IRkernel::installspec()'"#,
            // Copied by hand: IRkernel's own installspec needs Jupyter's CLI.
            installer: Some(Installer {
                program: "Rscript",
                script: r#"Rscript -e 'install.packages("IRkernel", repos = "https://cloud.r-project.org", quiet = TRUE); src <- system.file("kernelspec", package = "IRkernel"); stopifnot(nzchar(src)); dst <- file.path(Sys.getenv("JUPYTER_DATA_DIR"), "kernels/ir"); dir.create(dst, recursive = TRUE, showWarnings = FALSE); stopifnot(all(file.copy(list.files(src, full.names = TRUE), dst, overwrite = TRUE)))'"#,
            }),
        }),
        env: Some(Environment {
            sources: &["r"],
            headers: &[],
            version: "",
        }),
        ..plain("r", "R", "r")
    },
    Language {
        aliases: &["rs"],
        kernel: Some(Kernel {
            name: "Rust",
            command: "cargo install --locked evcxr_jupyter && evcxr_jupyter --install",
            installer: Some(Installer {
                program: "cargo",
                script: "cargo install --locked evcxr_jupyter && evcxr_jupyter --install",
            }),
        }),
        env: Some(Environment {
            sources: &["rs"],
            headers: &[],
            version: RUST_EDITION,
        }),
        ..plain("rust", "Rust", "rs")
    },
    Language {
        aliases: &["ts"],
        kernel: DENO,
        ..plain("typescript", "TypeScript", "ts")
    },
    Language {
        aliases: &["js", "node"],
        kernel: DENO,
        ..plain("javascript", "JavaScript", "js")
    },
    Language {
        aliases: &["c++", "cxx", "cc"],
        kernel: XEUS_CPP,
        env: Some(Environment {
            sources: &["cpp", "cc", "cxx"],
            headers: &["hpp", "hh", "hxx"],
            version: CPP_STANDARD,
        }),
        ..plain("cpp", "C++", "cpp")
    },
    Language {
        kernel: XEUS_CPP,
        env: Some(Environment {
            sources: &["c"],
            headers: &["h"],
            version: C_STANDARD,
        }),
        ..plain("c", "C", "c")
    },
    Language {
        aliases: &["golang"],
        ..plain("go", "Go", "go")
    },
    plain("java", "Java", "java"),
    plain("swift", "Swift", "swift"),
    plain("zig", "Zig", "zig"),
    Language {
        aliases: &["kt"],
        ..plain("kotlin", "Kotlin", "kt")
    },
    Language {
        aliases: &["hs"],
        ..plain("haskell", "Haskell", "hs")
    },
    Language {
        aliases: &["ml"],
        ..plain("ocaml", "OCaml", "ml")
    },
    Language {
        aliases: &["cs", "c#"],
        ..plain("csharp", "C#", "cs")
    },
    plain("scala", "Scala", "scala"),
    Language {
        aliases: &["lean4"],
        ..plain("lean", "Lean", "lean")
    },
    Language {
        aliases: &["sh", "shell"],
        notebook: false,
        ..plain("bash", "Bash", "sh")
    },
    Language {
        notebook: false,
        ..plain("zsh", "Zsh", "zsh")
    },
    Language {
        notebook: false,
        ..plain("fish", "fish", "fish")
    },
    Language {
        aliases: &["rb"],
        notebook: false,
        ..plain("ruby", "Ruby", "rb")
    },
    Language {
        aliases: &["pl"],
        notebook: false,
        ..plain("perl", "Perl", "pl")
    },
    Language {
        notebook: false,
        ..plain("lua", "Lua", "lua")
    },
    Language {
        notebook: false,
        ..plain("php", "PHP", "php")
    },
    // A scene file, which Run file renders with manim.
    Language {
        notebook: false,
        ..plain("manim", "Manim", "py")
    },
];

/// The row of the language called `id`.
pub fn by_id(id: &str) -> Option<&'static Language> {
    LANGUAGES.iter().find(|l| l.id == id)
}

/// The language a fence (or a kernel spec: "c++" and "cpp" both mean C++)
/// names, in any case. A name the table doesn't know means itself, so any
/// kernel's language can match.
pub fn canonical(name: &str) -> Option<String> {
    let name = name.trim().to_lowercase();
    if name.is_empty() || name.contains(char::is_whitespace) {
        return None;
    }
    let versioned = |prefix: &str| {
        name.strip_prefix(prefix)
            .is_some_and(|v| v.bytes().all(|b| b.is_ascii_digit()))
    };
    if versioned("xcpp") || versioned("c++") {
        return Some("cpp".into());
    }
    let row = LANGUAGES
        .iter()
        .find(|l| l.id == name || l.aliases.contains(&name.as_str()));
    Some(row.map_or(name, |l| l.id.into()))
}

/// Every fence name that runs without a kernel (fresh, through Run file).
pub fn fence_names() -> impl Iterator<Item = &'static str> {
    LANGUAGES
        .iter()
        .flat_map(|l| std::iter::once(l.id).chain(l.aliases.iter().copied()))
}

/// The environment of language `id`, if it can have one.
pub fn environment(id: &str) -> Option<&'static Environment> {
    by_id(id)?.env.as_ref()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fence_names_normalise_to_languages() {
        // The app's `canonicalLanguage` is tested with these too.
        let names: serde_json::Value = serde_json::from_str(include_str!(
            "../../../app/src/lib/fixtures/languageNames.json"
        ))
        .unwrap();
        for (name, language) in names.as_object().unwrap() {
            assert_eq!(canonical(name).as_deref(), language.as_str(), "{name}");
        }
        assert_eq!(canonical("  "), None);
        assert_eq!(canonical("two words"), None);
    }

    #[test]
    fn every_language_runs_fresh_through_run_file() {
        let mut seen = std::collections::HashSet::new();
        for name in fence_names() {
            assert!(seen.insert(name), "{name} is in two rows");
        }
        for l in LANGUAGES {
            assert!(
                crate::run::runners(l.ext).is_some(),
                "Run file can't run .{}",
                l.ext
            );
        }
    }

    /// The table as the app has it, with what else the app must know of a
    /// language. `bun run bindings` writes it.
    fn typescript() -> String {
        let strings = |items: &[&str]| serde_json::to_string(items).unwrap();
        let mut out = String::from(
            "// This file was generated from crates/orchid-run/src/languages.rs (`bun run bindings`). Do not edit this file manually.\n\n\
             export interface Language {\n  id: string;\n  name: string;\n\
             \x20 /** Its other fence names. */\n  aliases: readonly string[];\n\
             \x20 /** The extension of its files. */\n  ext: string;\n\
             \x20 /** \"New notebook\" offers it. */\n  notebook?: true;\n\
             \x20 /** Its cells' completion can come from a language server. */\n  cellServer?: true;\n\
             \x20 /** A live kernel can drop variables of it. */\n  forgets?: true;\n\
             \x20 /** A folder can have an environment of it, for these files' extensions. */\n  environment?: readonly string[];\n}\n\n\
             export const LANGUAGES: readonly Language[] = [\n",
        );
        for l in LANGUAGES {
            out += &format!(
                "  {{ id: {:?}, name: {:?}, aliases: {}, ext: {:?}",
                l.id,
                l.name,
                strings(l.aliases),
                l.ext
            );
            let forgets = crate::notebook::forget_code(l.id, &["x".into()]).is_some();
            for (flag, on) in [
                ("notebook", l.notebook),
                ("cellServer", crate::lsp::CELL_LANGUAGES.contains(&l.id)),
                ("forgets", forgets),
            ] {
                if on {
                    out += &format!(", {flag}: true");
                }
            }
            if let Some(env) = &l.env {
                let files = [env.sources, env.headers].concat();
                out += &format!(", environment: {}", strings(&files));
            }
            out += " },\n";
        }
        out += &format!(
            "];\n\n/** The extensions of the source files that have a language server. */\n\
             export const SERVER_EXTENSIONS: readonly string[] = {};\n\n\
             /** The languages whose cells one formatter process can take from many notes. */\n\
             export const FOLDER_FORMATTED: readonly string[] = {};\n",
            strings(&crate::lsp::extensions().collect::<Vec<_>>()),
            strings(&crate::format::folder_formatted().collect::<Vec<_>>()),
        );
        out
    }

    #[test]
    fn export_bindings_languages() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../packages/shared/src/gen/languages.ts"
        );
        if cfg!(feature = "ts") {
            std::fs::write(path, typescript()).unwrap();
        }
        assert_eq!(
            std::fs::read_to_string(path).unwrap(),
            typescript(),
            "run `bun run bindings`"
        );
    }
}
