use super::*;

fn is_jar(ext: &str) -> bool {
    matches!(ext, "java" | "kt" | "scala")
}

fn supported(file: &Path) -> bool {
    let name = file
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .to_lowercase();
    let ext = extension(file);
    !name.ends_with(".d.ts")
        && !name.ends_with(".d.mts")
        && (matches!(
            ext.as_str(),
            "ts" | "mts"
                | "js"
                | "mjs"
                | "cjs"
                | "swift"
                | "hs"
                | "ml"
                | "java"
                | "scala"
                | "lean"
                | "cs"
        ) || runners(&ext).is_some_and(|(_, compiled)| compiled))
}

fn export_plan(
    file: &Path,
    build: &Path,
    find: &dyn Fn(&str) -> Option<PathBuf>,
) -> Result<(Vec<Step>, PathBuf), String> {
    let ext = extension(file);
    let folder = file.parent().ok_or("Missing source folder")?;
    let name = file.file_name().unwrap_or_default().to_string_lossy();
    if runners(&ext).is_some_and(|(_, compiled)| compiled) {
        let compile = plan(file, build, None, find)?
            .compile
            .ok_or("Missing executable")?;
        return Ok((vec![compile.step], compile.artifact));
    }
    let binary = build.join(if is_jar(&ext) {
        "program.jar"
    } else {
        "program"
    });
    let mut steps = Vec::new();
    let mut add = |tool: &str, args: Vec<OsString>| -> Result<(), String> {
        let program = find(tool).ok_or_else(|| {
            if tool == "bun" {
                "Install Bun 1.5 or later to compile executables.".into()
            } else if tool == "dotnet" {
                "Install the .NET 10 SDK or later to publish C# programs.".into()
            } else {
                format!("“{tool}” isn't installed (looked in your shell's PATH).")
            }
        })?;
        steps.push(Step {
            program,
            args,
            cwd: folder.to_path_buf(),
            env: vec![],
            shown: format!("{tool} {name}"),
        });
        Ok(())
    };
    match ext.as_str() {
        "ts" | "mts" | "js" | "mjs" | "cjs" => {
            add(
                "bun",
                vec![
                    "build".into(),
                    "--compile".into(),
                    "--aot".into(),
                    file.into(),
                    "--outfile".into(),
                    binary.clone().into(),
                ],
            )?;
            steps[0].shown = format!("bun build --compile --aot {name}");
        }
        "swift" => {
            let mut args = vec![file.into(), "-o".into(), binary.clone().into()];
            if std::fs::read_to_string(file)
                .is_ok_and(|s| s.lines().any(|l| l.trim_start().starts_with("@main")))
            {
                args.push("-parse-as-library".into());
            }
            add("swiftc", args)?;
        }
        "hs" => add(
            "ghc",
            vec![
                "-outputdir".into(),
                build.into(),
                file.into(),
                "-o".into(),
                binary.clone().into(),
            ],
        )?,
        "ml" => {
            let object = build.join("Program.cmx");
            add(
                "ocamlopt",
                vec!["-c".into(), file.into(), "-o".into(), object.clone().into()],
            )?;
            add(
                "ocamlopt",
                vec![object.into(), "-o".into(), binary.clone().into()],
            )?;
        }
        "cs" => {
            add(
                "dotnet",
                vec![
                    "publish".into(),
                    file.into(),
                    "--output".into(),
                    build.into(),
                    "-p:PublishAot=true".into(),
                    "-p:AssemblyName=program".into(),
                ],
            )?;
        }
        "java" | "scala" => {
            let mut args = vec![
                "--power".into(),
                "package".into(),
                file.into(),
                "--server=false".into(),
                "--assembly".into(),
                "--preamble=false".into(),
                "--workspace".into(),
                build.join("work").into(),
                "-o".into(),
                binary.clone().into(),
            ];
            if let Some(home) = find("java").and_then(|j| java_home(&j)) {
                args.extend(["--java-home".into(), home.into()]);
            }
            add("scala-cli", args)?;
        }
        "lean" => {
            let c = build.join("main.c");
            let root = lake_root(folder);
            for (tool, mut args) in [
                ("lean", vec!["-c".into(), c.clone().into(), file.into()]),
                ("leanc", vec!["-o".into(), binary.clone().into(), c.into()]),
            ] {
                if let Some(root) = &root {
                    args.splice(
                        ..0,
                        [OsString::from("-d"), root.into(), "env".into(), tool.into()],
                    );
                    add("lake", args)?;
                } else {
                    add(tool, args)?;
                }
            }
        }
        _ => return Err("Open a compilable source file.".into()),
    }
    Ok((steps, binary))
}

impl Runs {
    pub fn compile_file(
        &self,
        id: u32,
        file: &Path,
        choose: impl FnOnce(bool) -> Option<PathBuf>,
        out: &dyn Fn(RunOutput),
    ) -> CmdResult<RunExit> {
        if !supported(file) {
            return Err(CmdError::CantRun("Open a compilable source file.".into()));
        }
        let jar = is_jar(&extension(file));
        let Some(dest) = choose(jar).filter(|_| !self.is_stopped(id)) else {
            self.forget(id);
            return Ok(RunExit {
                code: None,
                millis: 0,
                stopped: true,
            });
        };
        if dest == file
            || dest
                .canonicalize()
                .is_ok_and(|p| Some(p) == file.canonicalize().ok())
        {
            return Err(CmdError::CantRun(
                "Choose a different name to keep the source file.".into(),
            ));
        }
        let started = Instant::now();
        let io = |e: std::io::Error| CmdError::Io(e.to_string());
        let folder = dest
            .parent()
            .ok_or_else(|| CmdError::InvalidPath(dest.display().to_string()))?;
        let staging = tempfile::tempdir_in(folder).map_err(io)?;
        let source_folder = file.parent().unwrap_or(Path::new("/"));
        let (mut steps, binary) = export_plan(file, staging.path(), &|tool| {
            let p = find_program(tool, self.search_path())?;
            if matches!(tool, "lean" | "leanc" | "lake") {
                Some(direct_tool(&p, source_folder, self.search_path()).unwrap_or(p))
            } else {
                Some(p)
            }
        })
        .map_err(CmdError::CantRun)?;
        // In a Lake project, resolve `lake env` once and invoke `lean`/`leanc`
        // directly instead of running `lake env` on both compile and link steps.
        if extension(file) == "lean"
            && let Some(root) = lake_root(source_folder)
            && let Some(lake) = find_program("lake", self.search_path())
        {
            let prefix = direct_prefix(&lake, source_folder, self.search_path());
            let lake_bin = prefix
                .as_ref()
                .map(|p| p.join("bin/lake"))
                .filter(|p| p.is_file())
                .unwrap_or(lake);
            if let Some(env) = lake_env(&root, &lake_bin, self.search_path()) {
                for step in &mut steps {
                    if step.args.len() >= 4
                        && step.args[0] == "-d"
                        && step.args[2] == "env"
                        && let Some(tool_name) = step.args[3].to_str().map(str::to_owned)
                    {
                        let resolved = prefix
                            .as_ref()
                            .map(|p| p.join("bin").join(&tool_name))
                            .filter(|p| p.is_file())
                            .or_else(|| find_program(&tool_name, self.search_path()));
                        if let Some(bin) = resolved {
                            step.program = bin;
                            step.args.drain(..4);
                            step.env.extend(env.clone());
                        }
                    }
                }
            }
        }
        let mut budget = Budget::new(out);
        let mut code = None;
        for step in steps {
            if self.is_stopped(id) {
                break;
            }
            code = self.show_step(id, &step, &mut budget)?;
            if code != Some(0) {
                break;
            }
        }
        let stopped = self.stopped.lock().remove(&id);
        if code == Some(0) && !stopped {
            if !binary.is_file() {
                return Err(CmdError::CantRun(
                    "The compiler didn't produce an executable.".into(),
                ));
            }
            std::fs::rename(binary, &dest).map_err(io)?;
            let text = if jar {
                let path = dest.to_string_lossy().replace('\'', "'\\''");
                format!(
                    "Saved runnable JAR to {}\nRequires Java. Run with java -jar '{path}'\n",
                    dest.display()
                )
            } else {
                format!("Saved executable to {}\n", dest.display())
            };
            budget.send(RunOutput::Stdout { text });
        }
        Ok(RunExit {
            code,
            millis: millis_since(started),
            stopped,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn export_formats_match_the_editor() {
        let ui = include_str!("../../../../app/src/lib/notebook/run.ts");
        let extensions = |key: &str| {
            ui.split_once(key)
                .unwrap()
                .1
                .split('"')
                .nth(1)
                .unwrap()
                .split_whitespace()
        };
        let offered: HashSet<_> = extensions("const COMPILE_EXTENSIONS").collect();
        for ext in extensions("const PROGRAM_EXTENSIONS") {
            assert_eq!(
                offered.contains(ext),
                supported(Path::new(&format!("test.{ext}"))),
                "{ext}"
            );
        }
        assert!(!supported(Path::new("foo.d.ts")));
        assert!(!supported(Path::new("foo.d.mts")));
        for ext in offered {
            let temp = tempfile::tempdir().unwrap();
            let file = temp.path().join(format!("Sample.{ext}"));
            let (steps, binary) =
                export_plan(&file, temp.path(), &|p| Some(PathBuf::from(p))).unwrap();
            assert!(!steps.is_empty());
            assert!(steps.iter().all(|s| s.program != binary));
            assert!(binary.starts_with(temp.path()));
            assert_eq!(extension(&binary) == "jar", is_jar(ext));
        }
    }

    #[test]
    #[ignore = "runs locally installed compiler toolchains"]
    fn export_programs() {
        let dir = tempfile::tempdir().unwrap();
        let vault = dir.path().join("source files");
        std::fs::create_dir(&vault).unwrap();
        let runs = Runs::new(dir.path(), std::env::var_os("PATH"));
        for (ext, source) in [
            (
                "c",
                "#include <stdio.h>\nint main(void) { puts(\"hello\"); }",
            ),
            (
                "cpp",
                "#include <iostream>\nint main() { std::cout << \"hello\"; }",
            ),
            ("rs", "fn main() { println!(\"hello\"); }"),
            (
                "go",
                "package main\nimport \"fmt\"\nfunc main() { fmt.Println(\"hello\") }",
            ),
            ("swift", "print(\"hello\")"),
            ("hs", "main = putStrLn \"hello\""),
            ("ml", "let () = print_endline \"hello\""),
            ("lean", "def main : IO Unit := IO.println \"hello\""),
            (
                "zig",
                "pub fn main() void { @import(\"std\").debug.print(\"hello\", .{}); }",
            ),
            ("kt", "fun main() { println(\"hello\") }"),
            (
                "java",
                "public class Sample { public static void main(String[] args) {System.out.println(\"hello\");}}",
            ),
            (
                "scala",
                "object Sample { def main(args: Array[String]): Unit = println(\"hello\") }",
            ),
            ("cs", "System.Console.WriteLine(\"hello\");"),
        ] {
            if ext == "cs" && find_program("dotnet", runs.search_path()).is_none() {
                eprintln!("Skipping C# without dotnet");
                continue;
            }
            let file = vault.join(format!("Sample.{ext}"));
            std::fs::write(&file, source).unwrap();
            let dest = dir
                .path()
                .join(if is_jar(ext) { "my app.jar" } else { "my app" });
            let exit = runs
                .compile_file(
                    42,
                    &file,
                    |jar| {
                        assert_eq!(jar, is_jar(ext));
                        Some(dest.clone())
                    },
                    &|o| eprintln!("{o:?}"),
                )
                .unwrap();
            assert_eq!(exit.code, Some(0), "{ext}");
            let output = if is_jar(ext) {
                Command::new("java").arg("-jar").arg(&dest).output()
            } else {
                Command::new(&dest).output()
            }
            .unwrap();
            assert!(output.status.success(), "{ext}: {output:?}");
            let stream = if ext == "zig" {
                output.stderr
            } else {
                output.stdout
            };
            assert_eq!(String::from_utf8_lossy(&stream).trim(), "hello", "{ext}");
            assert_eq!(std::fs::read_dir(&vault).unwrap().count(), 1, "{ext}");
            std::fs::remove_file(&file).unwrap();
        }
    }
}
