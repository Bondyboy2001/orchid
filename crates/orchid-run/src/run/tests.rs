use std::fs;
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::sync::Arc;

use super::*;

/// A run's output, with consecutive text from one stream joined.
fn collect(runs: &Runs, id: u32, file: &Path) -> (Vec<RunOutput>, CmdResult<RunExit>) {
    let got = Mutex::new(Vec::<RunOutput>::new());
    let exit = runs.run_vault_file(id, file, file.parent().unwrap(), &|o| {
        let mut got = got.lock();
        match (got.last_mut(), &o) {
            (Some(RunOutput::Stdout { text }), RunOutput::Stdout { text: more })
            | (Some(RunOutput::Stderr { text }), RunOutput::Stderr { text: more }) => {
                text.push_str(more);
            }
            _ => got.push(o),
        }
    });
    (got.into_inner(), exit)
}

/// All of stdout's text, or stderr's. Each stream comes in order, but the
/// two pipes have no order between them: stderr's line may be read before
/// the newline a program wrote to stdout as a write of its own.
fn stream(out: &[RunOutput], err: bool) -> String {
    out.iter()
        .filter_map(|o| match o {
            RunOutput::Stdout { text } if !err => Some(text.as_str()),
            RunOutput::Stderr { text } if err => Some(text.as_str()),
            _ => None,
        })
        .collect()
}

fn runs(cache: &Path) -> Runs {
    Runs::new(cache, std::env::var_os("PATH"))
}

fn files_in(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
}

fn steps(plan: Plan) -> Vec<Step> {
    let compile = plan.compile.map(|c| c.step);
    compile.into_iter().chain([plan.run]).collect()
}

/// The steps of a file's run.
fn plan(
    file: &Path,
    build: &Path,
    find: &dyn Fn(&str) -> Option<PathBuf>,
) -> Result<Vec<Step>, String> {
    super::plan(file, build, None, find).map(steps)
}

fn cell(folder: &Path, rust_warnings: bool) -> Cell<'_> {
    Cell {
        folder,
        rust_warnings,
    }
}

#[test]
fn plan_uses_the_first_program_found() {
    let only = |names: &'static [&'static str]| {
        move |n: &str| names.contains(&n).then(|| PathBuf::from("/bin").join(n))
    };
    for ext in ["js", "mjs", "cjs", "ts", "mts"] {
        let source = PathBuf::from(format!("/v/app.{ext}"));
        let steps = plan(
            &source,
            Path::new("/cache/1"),
            &only(&["node", "bun", "deno"]),
        )
        .unwrap();
        assert_eq!(steps.len(), 1);
        assert_eq!(steps[0].program, Path::new("/bin/bun"));
        assert_eq!(steps[0].args, [source.into_os_string()]);
    }
    let file = Path::new("/v/code/app.TS");
    let steps = plan(file, Path::new("/cache/1"), &only(&["deno", "node"])).unwrap();
    assert_eq!(steps.len(), 1);
    assert_eq!(steps[0].shown, "deno run -A app.TS");
    assert_eq!(steps[0].cwd, Path::new("/v/code"));
    assert_eq!(steps[0].args.last().unwrap(), "/v/code/app.TS");

    let steps = plan(
        Path::new("/v/hi.rs"),
        Path::new("/cache/1"),
        &only(&["rustc"]),
    )
    .unwrap();
    assert_eq!(steps[0].shown, "rustc --edition 2024 hi.rs");
    assert_eq!(steps[0].cwd, Path::new("/cache/1"));
    assert_eq!(steps[1].program, Path::new("/cache/1/hi"));
    assert_eq!(steps[1].shown, "./hi");
    assert_eq!(steps[1].cwd, Path::new("/v"));

    // Go builds from the file's folder (so a go.mod there counts), into the cache.
    let steps = plan(Path::new("/v/hi.go"), Path::new("/cache/1"), &only(&["go"])).unwrap();
    assert_eq!(steps[0].shown, "go build hi.go");
    assert_eq!(steps[0].cwd, Path::new("/v"));
    assert_eq!(steps[0].args[..3], ["build", "-o", "/cache/1/hi"]);
    assert_eq!(steps[1].program, Path::new("/cache/1/hi"));

    assert_eq!(
        plan(Path::new("/v/a.lua"), Path::new("/c"), &only(&[])),
        Err("“lua” isn't installed (looked in your shell's PATH).".into())
    );
    assert_eq!(
        plan(Path::new("/v/a.ts"), Path::new("/c"), &only(&[])),
        Err("“bun” or “deno” or “node” isn't installed (looked in your shell's PATH).".into())
    );
    assert_eq!(
        plan(Path::new("/v/a.txt"), Path::new("/c"), &only(&["cat"])),
        Err("Orchid doesn't know how to run .txt files.".into())
    );
    let known = |p: &str| runners(&extension(Path::new(p))).is_some();
    assert!(known("x/Main.JAVA") && known("a.py") && !known("a.md"));

    // Julia runs in the nearest project above it (the hidden `.julia-env`
    // a setup made, or its own `Project.toml`); R with the nearest
    // `.Rlib` on its library path.
    let dir = tempfile::tempdir().unwrap();
    let sub = dir.path().join("sub");
    fs::create_dir_all(&sub).unwrap();
    let jl = sub.join("script.jl");
    fs::write(&jl, "println(1)\n").unwrap();
    let env_dir = dir.path().join(".julia-env");
    fs::create_dir_all(&env_dir).unwrap();
    fs::write(env_dir.join("Project.toml"), "").unwrap();
    let steps = plan(&jl, Path::new("/c"), &only(&["julia"])).unwrap();
    let project_arg = format!("--project={}", env_dir.display());
    assert_eq!(steps[0].args[0], OsString::from(project_arg));
    assert!(steps[0].env.is_empty());

    let lib = dir.path().join(".Rlib");
    fs::create_dir_all(&lib).unwrap();
    let r_file = sub.join("script.R");
    fs::write(&r_file, "print(1)\n").unwrap();
    let steps = plan(&r_file, Path::new("/c"), &only(&["Rscript"])).unwrap();
    assert_eq!(
        steps[0].env,
        [("R_LIBS".to_string(), lib.to_string_lossy().into_owned())]
    );
}

#[test]
fn native_files_get_the_standards_the_editor_assumes() {
    let standards = [
        ("c", crate::languages::C_STANDARD),
        ("cpp", crate::languages::CPP_STANDARD),
    ];
    for (ext, standard) in standards {
        let (choices, _) = runners(ext).unwrap();
        for choice in choices {
            assert!(choice.contains(&format!("-std={standard}").as_str()));
        }
    }
}

#[test]
fn fresh_native_cells_use_the_notes_folder_environment() {
    let dir = tempfile::tempdir().unwrap();
    let project = dir.path().join("vault");
    let notebook_folder = project.join("notes");
    let cache = dir.path().join("cache");
    let find = |name: &str| Some(PathBuf::from("/bin").join(name));
    let env = project.join(".orchid-env/rust");
    fs::create_dir_all(&env).unwrap();
    fs::write(env.join("Cargo.toml"), "[package]\nedition = \"2021\"\n").unwrap();
    let cell = cell(&notebook_folder, true);
    let plan = |source: &Path| super::plan(source, &cache, Some(&cell), &find).map(steps);
    let steps = plan(&cache.join("cell.rs")).unwrap();
    assert_eq!(steps[0].args[..2], ["--edition", "2021"]);

    for (ext, standard) in [("c", "c99"), ("cpp", "c++17")] {
        let env = crate::folder_env::env_dir(&project, ext);
        fs::create_dir_all(&env).unwrap();
        fs::write(env.join("std.txt"), standard).unwrap();
        fs::write(env.join("flags.txt"), "-DORCHID_TEST\n-lm\n").unwrap();
        let source = cache.join(format!("cell.{ext}"));
        let steps = plan(&source).unwrap();
        let args = &steps[0].args;
        assert!(args.contains(&OsString::from(format!("-std={standard}"))));
        assert!(args.contains(&"-DORCHID_TEST".into()));
        assert_eq!(args[args.len() - 2], source.as_os_str());
        assert_eq!(args.last().unwrap(), "-lm");
    }
}

#[test]
fn lean_is_checked_or_run_and_uses_its_lake_project() {
    assert!(lean_has_main("def main : IO Unit := pure ()"));
    assert!(lean_has_main(
        "def main(args : List String) : IO Unit := pure ()"
    ));
    assert!(lean_has_main(
        "@[export x] unsafe def main (args : List String) : IO UInt32 := pure 0"
    ));
    assert!(!lean_has_main("def mainly := 1\n-- def main"));

    let dir = tempfile::tempdir().unwrap();
    let find = |n: &str| Some(PathBuf::from("/bin").join(n));
    let lone = dir.path().join("Hi.lean");
    fs::write(&lone, "#eval 1 + 1\n").unwrap();
    let steps = plan(&lone, Path::new("/c"), &find).unwrap();
    assert_eq!(steps[0].shown, "lean Hi.lean");
    assert_eq!(steps[0].program, Path::new("/bin/lean"));
    assert_eq!(steps[0].args, [lone.as_os_str()]);

    let project = dir.path().join("proj");
    fs::create_dir_all(project.join("Proj")).unwrap();
    fs::write(project.join("lakefile.toml"), "name = \"proj\"\n").unwrap();
    let file = project.join("Proj/Main.lean");
    fs::write(&file, "def main : IO Unit := IO.println \"hi\"\n").unwrap();
    let steps = plan(&file, Path::new("/c"), &find).unwrap();
    assert_eq!(steps[0].shown, "lake env lean --run Main.lean");
    assert_eq!(steps[0].program, Path::new("/bin/lake"));
    let args: Vec<_> = steps[0]
        .args
        .iter()
        .map(|a| a.to_string_lossy().into_owned())
        .collect();
    let root = project.to_string_lossy().into_owned();
    let path = file.to_string_lossy().into_owned();
    assert_eq!(args, ["-d", &root, "env", "lean", "--run", &path]);
}

#[test]
fn a_manim_file_is_told_by_its_imports() {
    // The app's `importsManim` is tested with these too.
    let sources: std::collections::HashMap<String, bool> = serde_json::from_str(include_str!(
        "../../../../app/src/lib/fixtures/importsManim.json"
    ))
    .unwrap();
    for (source, manim) in sources {
        assert_eq!(is_manim(&source), manim, "{source}");
    }
}

#[test]
fn a_manim_file_renders_every_scene_into_the_media_folder() {
    let dir = tempfile::tempdir().unwrap();
    for (name, text) in [
        ("s.py", "from manim import *"),
        ("p.py", "print(1)"),
        ("s.txt", "import manim"),
    ] {
        fs::write(dir.path().join(name), text).unwrap();
    }
    assert!(is_scene_file(&dir.path().join("s.py")));
    assert!(!is_scene_file(&dir.path().join("p.py")));
    assert!(!is_scene_file(&dir.path().join("s.txt")));
    assert!(!is_scene_file(&dir.path().join("gone.py")));

    let only = |names: &'static [&'static str]| {
        move |n: &str| names.contains(&n).then(|| PathBuf::from("/bin").join(n))
    };
    let media = Path::new("/cache/media/1");
    let step = plan_manim(
        Path::new("/v/anim/scenes.py"),
        media,
        &only(&["manim", "python3"]),
    )
    .unwrap();
    assert_eq!(step.shown, "manim scenes.py");
    assert_eq!(step.cwd, Path::new("/v/anim"));
    let n = step.args.len();
    assert_eq!(
        step.args[n - 3..],
        ["--media_dir", "/cache/media/1", "/v/anim/scenes.py"]
    );
    // Installed as a module only.
    let step = plan_manim(Path::new("/v/s.py"), media, &only(&["python3"])).unwrap();
    assert_eq!(step.shown, "python3 -m manim s.py");
    assert_eq!(step.args[..3], ["-m", "manim", "-qm"]);
    assert_eq!(
        plan_manim(Path::new("/v/s.py"), media, &only(&[])),
        Err("“manim” or “python3” isn't installed (looked in your shell's PATH).".into())
    );
}

#[test]
fn rendered_moves_out_this_runs_videos_then_pictures_and_keeps_the_cache() {
    let dir = tempfile::tempdir().unwrap();
    let media = dir.path().join("cache");
    let videos = media.join("videos/s/720p30");
    fs::create_dir_all(videos.join("partial_movie_files/A")).unwrap();
    fs::create_dir_all(media.join("images/s")).unwrap();
    fs::create_dir_all(media.join("Tex")).unwrap();
    let stamp = |path: &Path, at: SystemTime| {
        fs::File::options()
            .write(true)
            .open(path)
            .and_then(|f| f.set_modified(at))
            .unwrap();
    };
    let since = SystemTime::now();
    // From an earlier run: a scene since deleted from the file.
    fs::write(videos.join("Old.mp4"), "").unwrap();
    stamp(&videos.join("Old.mp4"), since - Duration::from_secs(5));
    fs::write(videos.join("partial_movie_files/A/x.mp4"), "").unwrap();
    stamp(
        &videos.join("partial_movie_files/A/x.mp4"),
        since + Duration::from_secs(1),
    );
    fs::write(media.join("Tex/f.svg"), "").unwrap();
    stamp(&media.join("Tex/f.svg"), since + Duration::from_secs(1));
    fs::write(videos.join("A.mp4"), "").unwrap();
    stamp(&videos.join("A.mp4"), since + Duration::from_secs(1));
    fs::write(media.join("images/s/B.png"), "").unwrap();
    stamp(
        &media.join("images/s/B.png"),
        since + Duration::from_secs(2),
    );
    let into = dir.path().join("out");
    assert_eq!(
        rendered(&media, since, &into),
        [
            (into.join("A.mp4"), "video/mp4"),
            (into.join("B.png"), "image/png")
        ]
    );
    assert!(videos.join("partial_movie_files/A/x.mp4").exists());
    assert!(videos.join("Old.mp4").exists());
}

#[test]
fn renders_a_real_manim_file_to_a_video_and_a_picture() {
    let path = std::env::var_os("PATH").unwrap_or_default();
    if find_program("manim", &path).is_none() {
        eprintln!("manim isn't installed; skipped");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let code = dir.path().join("vault/anim");
    fs::create_dir_all(&code).unwrap();
    let file = code.join("scenes.py");
    fs::write(
        &file,
        "from manim import *\n\nclass Grow(Scene):\n    def construct(self):\n        self.play(Create(Circle()), run_time=0.2)\n\nclass Still(Scene):\n    def construct(self):\n        self.add(Square())\n",
    )
    .unwrap();
    let runs = runs(dir.path());
    let (out, exit) = collect(&runs, 1, &file);
    assert_eq!(exit.unwrap().code, Some(0), "{out:?}");
    let media: Vec<(&str, &str)> = out
        .iter()
        .filter_map(|o| match o {
            RunOutput::Media { path, mime } => Some((path.as_str(), mime.as_str())),
            _ => None,
        })
        .collect();
    assert_eq!(media.len(), 2, "{out:?}");
    assert!(media[0].0.ends_with("/Grow.mp4") && media[0].1 == "video/mp4");
    assert!(media[1].0.contains("/Still") && media[1].1 == "image/png");
    assert!(
        media
            .iter()
            .all(|(p, _)| Path::new(p).starts_with(runs.media_dir()))
    );
    // Nothing beside the file.
    assert_eq!(files_in(&code), ["scenes.py"]);
}

#[test]
fn runs_a_script_beside_its_folders_files_and_streams_both_streams() {
    let dir = tempfile::tempdir().unwrap();
    let code = dir.path().join("vault/code");
    fs::create_dir_all(&code).unwrap();
    fs::write(code.join("helper.py"), "NAME = 'helper'\n").unwrap();
    fs::write(
        code.join("main.py"),
        "import sys, helper\nprint(helper.NAME)\nopen('plot.png', 'w').write('png')\nprint('oops é', file=sys.stderr)\nsys.exit(3)\n",
    )
    .unwrap();
    let runs = runs(dir.path());
    let (out, exit) = collect(&runs, 1, &code.join("main.py"));
    let exit = exit.unwrap();
    assert_eq!(exit.code, Some(3));
    assert!(!exit.stopped);
    assert!(matches!(&out[0], RunOutput::Command { line } if line.ends_with(" main.py")));
    assert_eq!(stream(&out, false), "helper\n", "{out:?}");
    assert_eq!(stream(&out, true), "oops é\n", "{out:?}");
    // What it saved is shown, from its working folder.
    let saved = runs.work_dir(&code).join("plot.png");
    assert!(out.contains(&RunOutput::Media {
        path: saved.to_string_lossy().into_owned(),
        mime: "image/png".into()
    }));
    // Nothing new in the vault: not the picture, nor a `__pycache__`.
    assert_eq!(files_in(&code), ["helper.py", "main.py"]);
}

#[test]
fn output_stops_at_the_limit() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("loud.py");
    fs::write(
        &file,
        "import sys\nfor _ in range(4000): sys.stdout.write('x' * 1000)\n",
    )
    .unwrap();
    let runs = runs(dir.path());
    let (out, exit) = collect(&runs, 1, &file);
    assert_eq!(exit.unwrap().code, Some(0));
    assert_eq!(stream(&out, false).len(), OUTPUT_LIMIT);
    assert_eq!(out.last(), Some(&RunOutput::Truncated));
}

#[test]
fn output_cut_where_a_read_ended_still_says_so() {
    let got = Mutex::new(Vec::new());
    let out = |o| got.lock().push(o);
    let mut budget = Budget::new(&out);
    budget.text(false, "x".repeat(OUTPUT_LIMIT));
    assert_eq!(got.lock().len(), 1, "exactly the limit is not cut");
    budget.text(false, "x".into());
    budget.text(false, "x".into());
    assert_eq!(got.lock()[1..], [RunOutput::Truncated]);
}

#[test]
fn output_stops_after_the_line_limit() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("count.py");
    // 4× the limit, and past a pipe's 64 KB.
    fs::write(&file, "for i in range(1, 20_001): print(i)\n").unwrap();
    let runs = runs(dir.path());
    let (out, exit) = collect(&runs, 1, &file);
    assert_eq!(exit.unwrap().code, Some(0));
    let text = stream(&out, false);
    assert_eq!(text.lines().count(), LINE_LIMIT);
    assert!(text.ends_with("\n5000\n"), "{}", &text[text.len() - 20..]);
    assert_eq!(out.last(), Some(&RunOutput::Truncated));
}

#[test]
fn output_of_exactly_the_line_limit_is_not_cut() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("count.py");
    fs::write(&file, format!("for i in range({LINE_LIMIT}): print(i)\n")).unwrap();
    let runs = runs(dir.path());
    let (out, _) = collect(&runs, 1, &file);
    assert_eq!(stream(&out, false).lines().count(), LINE_LIMIT);
    assert!(!out.contains(&RunOutput::Truncated));
}

#[test]
fn a_slow_listener_still_gets_all_the_output_written_before_the_exit() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("burst.sh");
    // 4× a pipe's 64 KB.
    fs::write(&file, "head -c 262144 /dev/zero | tr '\\0' x\n").unwrap();
    let runs = runs(dir.path());
    let got = Mutex::new(0);
    let exit = runs.run_vault_file(1, &file, dir.path(), &|o| {
        if let RunOutput::Stdout { text } = &o {
            *got.lock() += text.len();
        }
        // As a busy UI might.
        std::thread::sleep(Duration::from_millis(20));
    });
    assert_eq!(exit.unwrap().code, Some(0));
    assert_eq!(*got.lock(), 262_144);
}

/// Runs `script` (a shell script that saves its background job's pid in
/// `job`), returning its output, how long it took, and the job's pid.
fn run_leaving_a_job(script: &str) -> (Vec<RunOutput>, Duration, i32) {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("main.sh");
    fs::write(&file, script).unwrap();
    let runs = runs(dir.path());
    let started = Instant::now();
    let (out, exit) = collect(&runs, 1, &file);
    let took = started.elapsed();
    assert_eq!(exit.unwrap().code, Some(0));
    let job = fs::read_to_string(runs.work_dir(dir.path()).join("job"))
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    (out, took, job)
}

#[test]
fn a_job_left_holding_the_output_doesnt_hold_up_the_end() {
    let (out, took, job) = run_leaving_a_job("echo hi\nsleep 30 &\necho $! > job\n");
    // SAFETY: only signals the test's own job.
    unsafe { libc::kill(job, libc::SIGKILL) };
    assert!(took < Duration::from_secs(20), "{took:?}");
    assert_eq!(stream(&out, false), "hi\n", "{out:?}");
}

#[test]
fn a_job_that_never_stops_printing_doesnt_hold_up_the_end() {
    let (_, _, job) = run_leaving_a_job("yes &\necho $! > job\n");
    // SAFETY: only signals the test's own job.
    unsafe { libc::kill(job, libc::SIGKILL) };
}

#[test]
fn stop_kills_the_program_and_what_it_started() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("slow.sh");
    // A child process keeps the pipes open too; both must go.
    fs::write(&file, "echo started\nsleep 30 &\nsleep 30\n").unwrap();
    let runs = Arc::new(runs(dir.path()));
    let (started, running) = std::sync::mpsc::channel();
    let stopper = {
        let runs = runs.clone();
        std::thread::spawn(move || {
            running.recv().unwrap();
            runs.stop(7);
        })
    };
    let t = Instant::now();
    let exit = runs.run_vault_file(7, &file, dir.path(), &|o| {
        if matches!(&o, RunOutput::Stdout { text } if text.contains("started")) {
            let _ = started.send(());
        }
    });
    stopper.join().unwrap();
    let exit = exit.unwrap();
    assert!(exit.stopped);
    assert_eq!(exit.code, None);
    assert!(t.elapsed() < Duration::from_secs(20));
}

#[test]
fn compiled_programs_build_outside_the_vault() {
    let dir = tempfile::tempdir().unwrap();
    let code = dir.path().join("vault");
    fs::create_dir_all(&code).unwrap();
    fs::write(
        code.join("hi.c"),
        "#include <stdio.h>\nint main(void) { puts(\"hi from c\"); return 0; }\n",
    )
    .unwrap();
    fs::write(code.join("bad.c"), "int main(void) { return nope; }\n").unwrap();
    let runs = runs(dir.path());
    let (out, exit) = collect(&runs, 1, &code.join("hi.c"));
    assert_eq!(exit.unwrap().code, Some(0));
    let commands = out
        .iter()
        .filter(|o| matches!(o, RunOutput::Command { .. }))
        .count();
    assert_eq!(commands, 2);
    assert_eq!(stream(&out, false), "hi from c\n", "{out:?}");

    let file = code.join("hi.c");
    let cached = Mutex::new(Vec::new());
    let exit = runs
        .run_vault_file(3, &file, &code, &|o| cached.lock().push(o))
        .unwrap();
    assert_eq!(exit.code, Some(0));
    assert_eq!(stream(&cached.lock(), false), "hi from c\n");
    assert_eq!(
        cached
            .lock()
            .iter()
            .filter(|o| matches!(o, RunOutput::Command { .. }))
            .count(),
        1
    );

    fs::write(
        &file,
        "#include <stdio.h>\nint main(void) { puts(\"edited\"); }\n",
    )
    .unwrap();
    let (out, exit) = collect(&runs, 4, &file);
    assert_eq!(exit.unwrap().code, Some(0));
    assert_eq!(stream(&out, false), "edited\n");

    // A compile error ends the run before the binary step.
    let (out, exit) = collect(&runs, 2, &code.join("bad.c"));
    assert_ne!(exit.unwrap().code, Some(0));
    assert!(matches!(
        &out[..],
        [RunOutput::Command { .. }, RunOutput::Stderr { .. }]
    ));

    assert_eq!(files_in(&code), ["bad.c", "hi.c"]);
    assert!(files_in(&dir.path().join("run")).is_empty());
}

#[test]
fn a_missing_program_is_a_cant_run_error() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("a.lua");
    fs::write(&file, "print(1)").unwrap();
    let runs = Runs::new(dir.path(), Some("/nowhere".into()));
    let (out, exit) = collect(&runs, 1, &file);
    assert!(out.is_empty());
    assert_eq!(
        exit,
        Err(CmdError::CantRun(
            "“lua” isn't installed (looked in your shell's PATH).".into()
        ))
    );
}

#[test]
fn launch_clears_old_builds() {
    let dir = tempfile::tempdir().unwrap();
    fs::create_dir_all(dir.path().join("run/3-0")).unwrap();
    let _runs = runs(dir.path());
    assert!(!dir.path().join("run").exists());
}

#[test]
fn utf8_split_across_chunks_stays_whole() {
    let mut d = Utf8::default();
    let bytes = "é✓".as_bytes();
    assert_eq!(d.push(&bytes[..1]), "");
    assert_eq!(d.push(&bytes[1..3]), "é");
    assert_eq!(d.push(&bytes[3..]), "✓");
    assert_eq!(d.push(&[0xff, b'a']), "\u{fffd}a");
    assert_eq!(d.push(&[0xe2]), "");
    assert_eq!(d.finish(), "\u{fffd}");
}

#[test]
fn login_path_includes_the_system_folders() {
    let path = login_path();
    let dirs: Vec<PathBuf> = std::env::split_paths(&path).collect();
    assert!(dirs.contains(&PathBuf::from("/usr/bin")));
    assert_eq!(dirs.len(), dirs.iter().collect::<HashSet<_>>().len());
}

/// A stand-in login shell: `body` runs, then the command it was given.
fn fake_shell(dir: &Path, body: &str) -> PathBuf {
    let shell = dir.join("shell");
    fs::write(&shell, format!("#!/bin/sh\n{body}\nshift 3\neval \"$1\"\n")).unwrap();
    fs::set_permissions(&shell, fs::Permissions::from_mode(0o755)).unwrap();
    shell
}

/// Whether process `pid` ends within 20 s: is gone, or is a zombie (dead,
/// waiting for its parent to reap it).
fn gone_soon(pid: i32) -> bool {
    let deadline = Instant::now() + Duration::from_secs(20);
    while Instant::now() < deadline {
        if ended(pid) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    false
}

/// Whether process `pid` is gone or a zombie.
#[cfg(target_os = "macos")]
fn ended(pid: i32) -> bool {
    // SAFETY: proc_bsdinfo is plain data, so all zeroes is a valid value.
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = i32::try_from(std::mem::size_of::<libc::proc_bsdinfo>()).unwrap();
    // SAFETY: the buffer is a proc_bsdinfo of `size` bytes.
    let got =
        unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, (&raw mut info).cast(), size) };
    got != size || info.pbi_status == libc::SZOMB
}

/// Whether process `pid` is gone or a zombie.
#[cfg(not(target_os = "macos"))]
fn ended(pid: i32) -> bool {
    // The state follows the name's closing ')': Z for a zombie.
    let Ok(stat) = fs::read_to_string(format!("/proc/{pid}/stat")) else {
        return true;
    };
    stat.rsplit_once(')')
        .and_then(|(_, rest)| rest.split_whitespace().next())
        == Some("Z")
}

#[test]
fn only_a_line_that_starts_with_the_marker_ends_the_wait() {
    let tmp = tempfile::tempdir().unwrap();
    // Something the rc files print that merely contains it.
    let shell = fake_shell(tmp.path(), "printf 'x__ORCHID_PATH__wrong\\n'\nsleep 0.3");
    assert_eq!(
        shell_path(shell.as_os_str(), Duration::from_secs(30)),
        std::env::var("PATH").ok()
    );
}

#[test]
fn a_marker_at_the_very_start_counts() {
    assert_eq!(marker_line("__M__a\nb", "__M__"), Some("a"));
    assert_eq!(marker_line("x\n__M__a\r\n", "__M__"), Some("a"));
    assert_eq!(marker_line("x__M__a\n", "__M__"), None);
    // Not until the line is whole.
    assert_eq!(marker_line("x\n__M__a", "__M__"), None);
}

#[test]
fn the_shells_path_comes_back_though_a_job_it_started_holds_stdout() {
    let tmp = tempfile::tempdir().unwrap();
    let pid_file = tmp.path().join("job");
    let shell = fake_shell(
        tmp.path(),
        &format!("sleep 60 &\necho $! > '{}'", pid_file.display()),
    );
    let started = Instant::now();
    let path = shell_path(shell.as_os_str(), Duration::from_secs(40));
    assert!(
        started.elapsed() < Duration::from_secs(20),
        "{:?}",
        started.elapsed()
    );
    assert_eq!(path, std::env::var("PATH").ok());
    // The job went with it.
    let job: i32 = fs::read_to_string(&pid_file)
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    assert!(gone_soon(job));
}

#[test]
fn a_shell_that_never_says_gives_up_at_the_limit() {
    let tmp = tempfile::tempdir().unwrap();
    let pid_file = tmp.path().join("job");
    let shell = fake_shell(
        tmp.path(),
        &format!("sleep 30 &\necho $! > '{}'\nexit 0", pid_file.display()),
    );
    let started = Instant::now();
    assert_eq!(shell_path(shell.as_os_str(), Duration::from_secs(1)), None);
    assert!(
        started.elapsed() < Duration::from_secs(20),
        "{:?}",
        started.elapsed()
    );
    let job: i32 = fs::read_to_string(&pid_file)
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    assert!(gone_soon(job));
}

#[test]
fn output_serializes_for_the_ui() {
    let json = |o: RunOutput| serde_json::to_string(&o).unwrap();
    assert_eq!(
        json(RunOutput::Command {
            line: "go run a.go".into()
        }),
        r#"{"type":"command","line":"go run a.go"}"#
    );
    assert_eq!(
        json(RunOutput::Stderr { text: "e".into() }),
        r#"{"type":"stderr","text":"e"}"#
    );
    assert_eq!(json(RunOutput::Truncated), r#"{"type":"truncated"}"#);
}

#[test]
fn the_ui_offers_run_for_exactly_these_extensions() {
    let ui = include_str!("../../../../app/src/lib/notebook/run.ts");
    let list = ui
        .lines()
        .find_map(|l| l.strip_prefix("const PROGRAM_EXTENSIONS = \""))
        .and_then(|l| l.strip_suffix("\";"))
        .expect("PROGRAM_EXTENSIONS in run.ts");
    for ext in list.split(' ') {
        assert!(
            runners(ext).is_some(),
            "run.ts offers .{ext}, run.rs can't run it"
        );
    }
    let known = [
        "py", "js", "mjs", "cjs", "ts", "mts", "rb", "pl", "sh", "bash", "zsh", "fish", "lua",
        "php", "r", "jl", "go", "swift", "java", "lean", "rs", "c", "cpp", "cc", "cxx", "sql", "m",
        "hs", "ml", "cs", "scala", "stan", "zig", "kt",
    ];
    let mut offered: Vec<&str> = list.split(' ').collect();
    let mut all = known.to_vec();
    offered.sort_unstable();
    all.sort_unstable();
    assert_eq!(offered, all);
}

/// Runs `name` (in a fresh `vault/` folder) if `program` is installed.
fn run_if_installed(
    program: &str,
    name: &str,
    source: &str,
) -> Option<(Vec<RunOutput>, RunExit, Vec<String>)> {
    let dir = tempfile::tempdir().unwrap();
    let runs = runs(dir.path());
    if find_program(program, runs.search_path()).is_none() {
        eprintln!("skipped: {program} isn't installed");
        return None;
    }
    let code = dir.path().join("vault");
    fs::create_dir_all(&code).unwrap();
    fs::write(code.join(name), source).unwrap();
    let (out, exit) = collect(&runs, 1, &code.join(name));
    Some((out, exit.unwrap(), files_in(&code)))
}

#[test]
fn go_keeps_the_programs_exit_code_and_builds_outside_the_vault() {
    let source = "package main\n\nimport (\n\t\"fmt\"\n\t\"os\"\n)\n\nfunc main() {\n\tfmt.Println(\"hi from go\")\n\tfmt.Fprintln(os.Stderr, \"oops é\")\n\tos.Exit(3)\n}\n";
    let Some((out, exit, files)) = run_if_installed("go", "hi.go", source) else {
        return;
    };
    // `go run` would report 1 and add "exit status 3" to the output.
    assert_eq!(exit.code, Some(3));
    assert_eq!(stream(&out, false), "hi from go\n", "{out:?}");
    assert_eq!(stream(&out, true), "oops é\n", "{out:?}");
    assert_eq!(files, ["hi.go"]);
}

#[test]
fn julia_runs_beside_its_folders_files() {
    let source = "println(isfile(\"hi.jl\"))\nprintln(stderr, \"oops é\")\nexit(4)\n";
    let Some((out, exit, files)) = run_if_installed("julia", "hi.jl", source) else {
        return;
    };
    assert_eq!(exit.code, Some(4));
    assert_eq!(
        out[0],
        RunOutput::Command {
            line: "julia hi.jl".into()
        }
    );
    assert_eq!(stream(&out, false), "true\n", "{out:?}");
    assert_eq!(stream(&out, true), "oops é\n", "{out:?}");
    assert_eq!(files, ["hi.jl"]);
}

#[test]
fn run_in_runs_the_program_in_another_folders_working_folder() {
    let tmp = tempfile::tempdir().unwrap();
    let (src, here) = (tmp.path().join("src"), tmp.path().join("here"));
    fs::create_dir_all(&src).unwrap();
    fs::create_dir_all(&here).unwrap();
    let file = src.join("where.sh");
    fs::write(&file, "pwd -P").unwrap();
    let runs = runs(tmp.path());
    let got = Mutex::new(String::new());
    runs.run_in(1, &file, Some(&cell(&here, true)), None, &|o| {
        if let RunOutput::Stdout { text } = o {
            got.lock().push_str(&text);
        }
    })
    .unwrap();
    assert_eq!(
        got.into_inner().trim(),
        runs.work_dir(&here)
            .canonicalize()
            .unwrap()
            .to_string_lossy()
    );
}

#[test]
fn a_stop_before_run_in_starts_counts_but_run_starts_afresh() {
    let tmp = tempfile::tempdir().unwrap();
    let file = tmp.path().join("hi.sh");
    fs::write(&file, "echo hi").unwrap();
    let runs = runs(tmp.path());
    // A notebook cell stopped just as it was handed to Run file.
    runs.stop(1);
    let printed = Mutex::new(false);
    let exit = runs
        .run_in(1, &file, None, None, &|_| {
            *printed.lock() = true;
        })
        .unwrap();
    assert!(exit.stopped);
    assert!(!*printed.lock());
    // Run file's ids are reused: an old stop doesn't end the next run.
    runs.stop(2);
    let (_, exit) = collect(&runs, 2, &file);
    assert!(!exit.unwrap().stopped);
}

#[test]
fn fit_cuts_on_a_character_before_the_first_line_past_the_limit() {
    assert_eq!(fit("1\n2\n3\n", 100, 2, false), (4, 2));
    // Part of a third line isn't kept either.
    assert_eq!(fit("1\n2\n3", 100, 2, false), (4, 2));
    // Going on with an unfinished line starts no line for it.
    assert_eq!(fit("0\n1\n", 100, 1, true), (4, 1));
    assert_eq!(fit("\n1", 100, 0, true), (1, 0));
    // Bytes: never inside a character.
    assert_eq!(fit("aé", 2, 9, false), (1, 1));
    assert_eq!(fit("", 0, 0, false), (0, 0));
}

#[test]
fn sql_runs_in_duckdb_beside_its_files() {
    let dir = tempfile::tempdir().unwrap();
    let runs = runs(dir.path());
    if find_program("duckdb", runs.search_path()).is_none() {
        return eprintln!("skipped: duckdb isn't installed");
    }

    let code = dir.path().join("vault");
    fs::create_dir_all(&code).unwrap();
    fs::write(code.join("cities.csv"), "city,pop\nOslo,700\nBergen,290\n").unwrap();
    let query = "select city, pop * 2 as twice from 'cities.csv' order by pop;\n";
    fs::write(code.join("q.sql"), query).unwrap();

    let (out, exit) = collect(&runs, 1, &code.join("q.sql"));
    assert_eq!(exit.unwrap().code, Some(0));
    let printed = stream(&out, false);
    assert!(printed.contains("│ Bergen │ 580   │"), "{printed}");
    assert_eq!(files_in(&code), ["cities.csv", "q.sql"]);
}

/// Each runs `source` and prints `expected`, its build kept out of the vault.
#[test]
fn more_languages_run_outside_the_vault() {
    // Zig's stdout API moves between versions; its debug print (to stderr) doesn't.
    let zig = r#"const std = @import("std");
pub fn main() void {
    std.debug.print("hi zig\n", .{});
}
"#;
    let cases = [
        (
            "runghc",
            "hi.hs",
            "main :: IO ()\nmain = putStrLn \"hi haskell\"\n",
            "hi haskell\n",
        ),
        (
            "ocaml",
            "hi.ml",
            "let () = print_endline \"hi ocaml\"\n",
            "hi ocaml\n",
        ),
        ("zig", "hi.zig", zig, "hi zig\n"),
        (
            "kotlinc",
            "hi.kt",
            "fun main() {\n    println(\"hi kotlin\")\n}\n",
            "hi kotlin\n",
        ),
        (
            "scala-cli",
            "hi.scala",
            "@main def hi() = println(\"hi scala\")\n",
            "hi scala\n",
        ),
    ];
    for (program, name, source, expected) in cases {
        let Some((out, exit, files)) = run_if_installed(program, name, source) else {
            continue;
        };
        assert_eq!(exit.code, Some(0), "{name}: {out:?}");
        assert_eq!(stream(&out, name == "hi.zig"), expected, "{name}: {out:?}");
        assert_eq!(files, [name], "{name} left files in the vault");
    }
}

#[test]
fn kotlin_and_zig_build_then_run() {
    let find = |program: &str| Some(PathBuf::from(format!("/bin/{program}")));
    let build = Path::new("/cache/run/1");

    let kotlin = plan(Path::new("/v/hi.kt"), build, &find).unwrap();
    let shown: Vec<&str> = kotlin.iter().map(|step| step.shown.as_str()).collect();
    assert_eq!(shown, ["kotlinc hi.kt", "java -jar hi.jar"]);
    let kotlinc_args = ["/v/hi.kt", "-include-runtime", "-d", "/cache/run/1/hi.jar"];
    assert_eq!(kotlin[0].args, kotlinc_args.map(OsString::from));

    let zig = plan(Path::new("/v/hi.zig"), build, &find).unwrap();
    let zig_args = ["build-exe", "/v/hi.zig", "-femit-bin=/cache/run/1/hi"];
    assert_eq!(zig[0].args, zig_args.map(OsString::from));
    assert_eq!(zig[0].cwd, build);
    assert_eq!(zig[1].program, build.join("hi"));
}

#[test]
fn rust_cells_reuse_dependencies_and_run_their_own_code() {
    let tmp = tempfile::tempdir().unwrap();
    let folder = tmp.path();
    let env = crate::folder_env::env_dir(folder, "rust");
    fs::create_dir_all(&env).unwrap();
    let dep = folder.join("helper");
    fs::create_dir_all(dep.join("src")).unwrap();
    fs::write(
        dep.join("Cargo.toml"),
        "[package]\nname='helper'\nversion='1.0.0'\nedition='2024'",
    )
    .unwrap();
    fs::write(dep.join("src/lib.rs"), "pub fn value() -> i32 { 42 }").unwrap();
    fs::write(
        dep.join("build.rs"),
        r#"fn main() {
        println!("cargo:rerun-if-changed=build.rs");
        std::fs::File::create_new("built-once").unwrap();
    }"#,
    )
    .unwrap();
    fs::write(
        env.join("Cargo.toml"),
        format!(
            "[package]\nedition='2024'\n[dependencies]\nhelper = {{ path = '{}' }}",
            dep.display()
        ),
    )
    .unwrap();
    let runs = runs(&folder.join("cache"));
    for (id, expr, expected) in [
        (1, "42", "42"),
        (2, "helper::value()+1", "43"),
        (3, "helper::value()+2", "44"),
    ] {
        let dir = folder.join(id.to_string());
        fs::create_dir(&dir).unwrap();
        let file = dir.join("cell.rs");
        fs::write(
            &file,
            format!(r#"fn main() {{ println!("{{}}", {expr}); }}"#),
        )
        .unwrap();
        let output = Mutex::new(String::new());
        let exit = runs
            .run_in(id, &file, Some(&cell(folder, false)), None, &|o| {
                if let RunOutput::Stdout { text } | RunOutput::Stderr { text } = o {
                    output.lock().push_str(&text);
                }
            })
            .unwrap();
        let text = output.into_inner();
        assert_eq!(exit.code, Some(0), "{text}");
        assert_eq!(text.trim(), expected);
    }
}

#[test]
fn rust_source_files_reuse_dependencies_and_run_their_own_code() {
    let tmp = tempfile::tempdir().unwrap();
    let folder = tmp.path();
    let env = crate::folder_env::env_dir(folder, "rust");
    fs::create_dir_all(&env).unwrap();
    let dep = folder.join("helper");
    fs::create_dir_all(dep.join("src")).unwrap();
    fs::write(
        dep.join("Cargo.toml"),
        "[package]\nname='helper'\nversion='1.0.0'\nedition='2024'",
    )
    .unwrap();
    fs::write(dep.join("src/lib.rs"), "pub fn value() -> i32 { 42 }").unwrap();
    fs::write(
        dep.join("build.rs"),
        r#"fn main() {
        println!("cargo:rerun-if-changed=build.rs");
        std::fs::File::create_new("built-once").unwrap();
    }"#,
    )
    .unwrap();
    fs::write(
        env.join("Cargo.toml"),
        format!(
            "[package]\nedition='2024'\n[dependencies]\nhelper = {{ path = '{}' }}",
            dep.display()
        ),
    )
    .unwrap();
    let runs = runs(&folder.join("cache"));
    let file = folder.join("main.rs");
    for (id, expr, expected) in [
        (1, "helper::value()", "42"),
        (2, "helper::value()+1", "43"),
        (3, "helper::value()+2", "44"),
    ] {
        fs::write(
            &file,
            format!(r#"fn main() {{ println!("{{}}", {expr}); }}"#),
        )
        .unwrap();
        let output = Mutex::new(String::new());
        let exit = runs
            .run_vault_file(id, &file, folder, &|o| {
                if let RunOutput::Stdout { text } | RunOutput::Stderr { text } = o {
                    output.lock().push_str(&text);
                }
            })
            .unwrap();
        let text = output.into_inner();
        assert_eq!(exit.code, Some(0), "{text}");
        assert_eq!(text.trim(), expected);
    }

    // What it is made of may be in folders of its own, or not be Rust.
    fs::create_dir_all(folder.join("parts")).unwrap();
    fs::write(folder.join("parts/mod.rs"), "pub const N: i32 = 1;").unwrap();
    fs::write(folder.join("data.txt"), "one").unwrap();
    fs::write(
        &file,
        r#"mod parts; fn main() { println!("{} {} {}", helper::value(), parts::N, include_str!("data.txt")); }"#,
    )
    .unwrap();
    let run = || {
        let output = Mutex::new(String::new());
        runs.run_vault_file(9, &file, folder, &|o| {
            if let RunOutput::Stdout { text } | RunOutput::Stderr { text } = o {
                output.lock().push_str(&text);
            }
        })
        .unwrap();
        output.into_inner().trim().to_owned()
    };
    assert_eq!(run(), "42 1 one");
    fs::write(folder.join("parts/mod.rs"), "pub const N: i32 = 22;").unwrap();
    assert_eq!(run(), "42 22 one");
    fs::write(folder.join("data.txt"), "three").unwrap();
    assert_eq!(run(), "42 22 three");
}

#[test]
fn a_compiled_file_is_built_again_when_a_file_it_uses_changes() {
    // Each program, the file in a folder of its own it uses, and that before
    // and after an edit; then the same program on its own.
    let cases: [(&str, &str, &str, [&str; 2], &str); 6] = [
        (
            "rustc",
            "mod.rs",
            "mod parts; fn main() { print!(\"{}\", parts::N); }",
            ["pub const N: i32 = 1;", "pub const N: i32 = 2;"],
            "mod parts { pub const N: i32 = 1; } fn main() { print!(\"{}\", parts::N); }",
        ),
        (
            "rustc",
            "text.txt",
            "fn main() { print!(\"{}\", include_str!(\"parts/text.txt\")); }",
            ["1", "2"],
            "fn main() { print!(\"1\"); }",
        ),
        (
            "clang",
            "n.h",
            "#include <stdio.h>\n#include \"parts/n.h\"\nint main(void) { printf(\"%d\", N); }",
            ["#define N 1\n", "#define N 2\n"],
            "#include <stdio.h>\nint main(void) { printf(\"1\"); }",
        ),
        (
            "zig",
            "n.zig",
            "const std = @import(\"std\"); const n = @import(\"parts/n.zig\"); pub fn main() void { std.debug.print(\"{d}\", .{n.n}); }",
            ["pub const n: i32 = 1;", "pub const n: i32 = 2;"],
            "const std = @import(\"std\"); pub fn main() void { std.debug.print(\"1\", .{}); }",
        ),
        (
            "go",
            "n.go",
            "package main\nimport (\"fmt\"; \"m/parts\")\nfunc main() { fmt.Print(parts.N) }",
            ["package parts\nconst N = 1", "package parts\nconst N = 2"],
            "",
        ),
        (
            "go",
            "text.txt",
            "package main\nimport (_ \"embed\"; \"fmt\")\n//go:embed parts/text.txt\nvar n string\nfunc main() { fmt.Print(n) }",
            ["1", "2"],
            "",
        ),
    ];
    for (tool, part, source, [before, after], alone) in cases {
        let tmp = tempfile::tempdir().unwrap();
        let runs = runs(&tmp.path().join("cache"));
        if find_program(tool, runs.search_path()).is_none() {
            continue;
        }
        let folder = tmp.path().join("programs");
        fs::create_dir_all(folder.join("parts")).unwrap();
        let ext = match tool {
            "rustc" => "rs",
            "clang" => "c",
            tool => tool,
        };
        if ext == "go" {
            fs::write(folder.join("go.mod"), "module m\n\ngo 1.21\n").unwrap();
        }
        let file = folder.join(format!("main.{ext}"));
        // What it prints, and whether it was built for that.
        let run = || {
            let (text, commands) = (Mutex::new(String::new()), Mutex::new(0));
            runs.run_vault_file(1, &file, &folder, &|o| match o {
                RunOutput::Stdout { text: t } | RunOutput::Stderr { text: t } => {
                    text.lock().push_str(&t);
                }
                RunOutput::Command { .. } => *commands.lock() += 1,
                _ => {}
            })
            .unwrap();
            (text.into_inner(), commands.into_inner() == 2)
        };
        fs::write(&file, source).unwrap();
        fs::write(folder.join("parts").join(part), before).unwrap();
        assert_eq!(run(), ("1".into(), true), "{tool} {part}");
        fs::write(folder.join("parts").join(part), after).unwrap();
        assert_eq!(run().0, "2", "{tool} {part}: an old build ran");
        if !alone.is_empty() {
            fs::write(&file, alone).unwrap();
            assert_eq!(run(), ("1".into(), true), "{tool}");
            assert_eq!(run(), ("1".into(), false), "{tool}: built twice");
        }
    }
}

#[test]
fn fresh_c_cells_track_nested_headers_and_flags() {
    for ext in ["c", "cpp"] {
        let tmp = tempfile::tempdir().unwrap();
        let folder = tmp.path().join("note folder");
        let env = crate::folder_env::env_dir(&folder, ext);
        fs::create_dir_all(&env).unwrap();
        let flags = env.join("flags.txt");
        fs::write(&flags, "-DVAL=1").unwrap();
        fs::write(folder.join("outer.h"), "#include \"inner file.h\"\n").unwrap();
        let inner = folder.join("inner file.h");
        fs::write(&inner, "#define BASE 1\n").unwrap();
        let runs = runs(&tmp.path().join("cache"));
        let check = |id, expected, commands| {
            let dir = tmp.path().join(format!("cell-{id}"));
            fs::create_dir(&dir).unwrap();
            let file = dir.join(format!("cell.{ext}"));
            fs::write(
                &file,
                "#include \"outer.h\"\nint main(void) { return VAL + BASE; }\n",
            )
            .unwrap();
            let lines = Mutex::new(Vec::new());
            let exit = runs
                .run_in(id, &file, Some(&cell(&folder, true)), None, &|o| {
                    lines.lock().push(o)
                })
                .unwrap();
            let lines = lines.into_inner();
            assert_eq!(exit.code, Some(expected), "{ext}: {lines:?}");
            assert_eq!(
                lines
                    .iter()
                    .filter(|o| matches!(o, RunOutput::Command { .. }))
                    .count(),
                commands,
                "{ext}: {lines:?}"
            );
        };
        check(1, 2, 2);
        check(2, 2, 1);
        fs::write(&inner, "#define BASE 3\n").unwrap();
        check(3, 4, 2);
        check(4, 4, 1);
        fs::write(flags, "-DVAL=2").unwrap();
        check(5, 5, 2);
        fs::remove_file(inner).unwrap();
        check(6, 1, 1);
    }
}

#[test]
fn rust_cell_reuses_compiled_binary_across_ephemeral_dirs() {
    let tmp = tempfile::tempdir().unwrap();
    let folder = tmp.path();
    let runs = runs(&folder.join("cache"));
    let code = "fn main() { println!(\"cached-ok\"); }";

    let mut commands = Vec::new();
    for id in [1u32, 2] {
        let dir = folder.join(format!("run-{id}"));
        fs::create_dir(&dir).unwrap();
        let file = dir.join("cell.rs");
        fs::write(&file, code).unwrap();
        let shown = Mutex::new(Vec::new());
        let out = Mutex::new(String::new());
        let exit = runs
            .run_in(id, &file, Some(&cell(folder, true)), None, &|o| match o {
                RunOutput::Command { line } => shown.lock().push(line),
                RunOutput::Stdout { text } | RunOutput::Stderr { text } => {
                    out.lock().push_str(&text);
                }
                RunOutput::Media { .. } | RunOutput::Truncated => {}
            })
            .unwrap();
        assert_eq!(exit.code, Some(0));
        assert_eq!(out.into_inner().trim(), "cached-ok");
        commands.push(shown.into_inner());
    }
    // First run compiles + runs (2 steps); second run hits binary cache (1 step).
    assert_eq!(commands[0].len(), 2, "{:?}", commands[0]);
    assert_eq!(commands[1].len(), 1, "{:?}", commands[1]);

    // A cell with a compiler warning when rust_warnings is on isn't cached so
    // the warning keeps appearing on subsequent runs.
    let warn_code = "fn main() { let unused = 1; println!(\"warn-ok\"); }";
    for id in [3u32, 4] {
        let dir = folder.join(format!("run-{id}"));
        fs::create_dir(&dir).unwrap();
        let file = dir.join("cell.rs");
        fs::write(&file, warn_code).unwrap();
        let stderr = Mutex::new(String::new());
        let exit = runs
            .run_in(id, &file, Some(&cell(folder, true)), None, &|o| {
                if let RunOutput::Stderr { text } = o {
                    stderr.lock().push_str(&text);
                }
            })
            .unwrap();
        assert_eq!(exit.code, Some(0));
        assert!(stderr.into_inner().contains("unused"));
    }
}

#[test]
fn compile_executable_preserves_source_and_previous_build() {
    let dir = tempfile::tempdir().unwrap();
    let runs = Runs::new(dir.path(), None);
    let file = dir.path().join("hello world.ts");
    let dest = dir.path().join("hello world");
    let source = "console.log('hello from Bun')";
    fs::write(&file, source).unwrap();
    assert!(
        runs.compile_file(1, &file, |_| Some(file.clone()), &|_| {})
            .is_err()
    );
    assert_eq!(fs::read_to_string(&file).unwrap(), source);
    if find_program("bun", runs.search_path()).is_none() {
        return;
    }
    let compile = || {
        runs.compile_file(2, &file, |_| Some(dest.clone()), &|_| {})
            .unwrap()
    };
    assert!(
        runs.compile_file(3, &file, |_| None, &|_| {})
            .unwrap()
            .stopped
    );
    fs::write(&dest, "previous").unwrap();
    fs::write(&file, "const x = ;").unwrap();
    assert_ne!(compile().code, Some(0));
    assert_eq!(fs::read_to_string(&dest).unwrap(), "previous");
    fs::write(&file, source).unwrap();
    assert_eq!(compile().code, Some(0));
    assert_eq!(
        Command::new(dest).output().unwrap().stdout,
        b"hello from Bun\n"
    );
}
