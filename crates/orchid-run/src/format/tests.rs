use super::julia::{NO_RUNIC, runic_failure};
use super::process::failure;
use super::python::cell_failure;
use super::rust::unwrap_body;
use super::*;

fn normalize_python_blank_lines(code: &str) -> String {
    blank_lines::normalize("py", code.to_owned())
}

/// The app's PATH, and the folder of a Ruff Orchid installed, if any.
fn path_env() -> std::ffi::OsString {
    let path = crate::run::Runs::new(&std::env::temp_dir(), None)
        .search_path()
        .clone();
    let installed = crate::run::installed_data_dir().map(|d| d.join("formatters/python/bin"));
    let mut dirs: Vec<PathBuf> = std::env::split_paths(&path).collect();
    dirs.extend(installed.filter(|d| d.join("ruff").is_file()));
    std::env::join_paths(dirs).unwrap()
}

fn formatters() -> (tempfile::TempDir, Formatters) {
    let dir = tempfile::tempdir().unwrap();
    let f = Formatters::new(dir.path().join("formatters"));
    (dir, f)
}

/// An executable shell script at `dir/name`.
fn script(dir: &Path, name: &str, body: &str) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let p = dir.join(name);
    std::fs::write(&p, format!("#!/bin/sh\n{body}\n")).unwrap();
    std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
    p
}

fn program(language: &str) -> &'static str {
    match tool(language).unwrap().0 {
        Tool::Rustfmt => "rustfmt",
        Tool::Deno => "deno",
        Tool::Gofmt => "gofmt",
        Tool::ClangFormat => "clang-format",
        Tool::Ruff => "ruff",
        Tool::Air => "air",
        Tool::Runic => "julia",
    }
}

/// `code` in `language` in `file` (a cell if `cell`), or None when its
/// formatter isn't here.
async fn format_in(
    f: &Formatters,
    language: &str,
    code: &str,
    file: Option<&Path>,
    cell: bool,
) -> Option<Result<String, String>> {
    let path = path_env();
    find_program(program(language), &path)?;
    Some(
        f.format(language, code, file, cell, true, &path)
            .await
            .map(Option::unwrap),
    )
}

async fn cell(f: &Formatters, language: &str, code: &str) -> Option<String> {
    format_in(f, language, code, None, true)
        .await
        .map(Result::unwrap)
}

#[test]
fn languages_are_known_by_fence_and_extension() {
    for name in [
        "python",
        "py",
        "julia",
        "jl",
        "r",
        "R",
        "rust",
        "rs",
        "c",
        "h",
        "cpp",
        "c++",
        "hpp",
        "js",
        "jsx",
        "ts",
        "tsx",
        "typescript",
        "json",
        "css",
        "html",
        "yaml",
        "yml",
        "go",
    ] {
        assert!(tool(name).is_some(), "{name}");
    }
    assert!(tool("markdown").is_none());
    assert!(tool("mermaid").is_none());
    assert!(tool("").is_none());
}

#[test]
fn a_rust_cell_comes_back_out_of_its_function() {
    assert_eq!(
        unwrap_body(
            "fn main() {\n    let x = 3 * 4;\n    if x > 1 {\n        x\n    }\n}\n",
            "    "
        )
        .as_deref(),
        Some("let x = 3 * 4;\nif x > 1 {\n    x\n}\n")
    );
    assert_eq!(
        unwrap_body("fn main() {\n\tif x {\n\t\tx\n\t}\n}\n", "\t").as_deref(),
        Some("if x {\n\tx\n}\n")
    );
    assert_eq!(unwrap_body("fn main() {}\n", "    "), None);
}

#[test]
fn a_crate_s_edition_is_its_cargo_toml_s_or_its_workspace_s() {
    let dir = tempfile::tempdir().unwrap();
    let (root, a, b, c) = (
        dir.path(),
        dir.path().join("a/src"),
        dir.path().join("b/src"),
        dir.path().join("c/src"),
    );
    for d in [&a, &b, &c] {
        std::fs::create_dir_all(d).unwrap();
    }
    let write = |p: PathBuf, t: &str| std::fs::write(p, t).unwrap();
    write(
        root.join("Cargo.toml"),
        "[workspace]\nmembers = [\"a\", \"b\"]\n\n[workspace.package]\nedition = \"2018\"\n",
    );
    write(
        root.join("a/Cargo.toml"),
        "[package]\nname = \"a\"\nedition = \"2021\"\n",
    );
    write(
        root.join("b/Cargo.toml"),
        "[ package ] # child\nname = \"b\"\ninclude = [\n [\"src\"]\n]\nedition.workspace = true\n",
    );
    write(root.join("c/Cargo.toml"), "[package]\nname = \"c\"\n");
    let (_cache, f) = formatters();
    assert_eq!(f.0.cargo_edition(&a).as_deref(), Some("2021"));
    assert_eq!(f.0.cargo_edition(&b).as_deref(), Some("2018"));
    assert_eq!(f.0.cargo_edition(&c).as_deref(), Some("2015"));
    assert_eq!(f.0.cargo_edition(root).as_deref(), Some("2018"));
}

#[tokio::test]
async fn deno_formats_data_and_style_gofmt_go() {
    let (_dir, f) = formatters();
    let go = "package main\nfunc main(){x:=1\n_=x}\n";
    let go_formatted = "package main\n\nfunc main() {\n\tx := 1\n\t_ = x\n}\n";
    let cases = [
        (
            "json",
            "{\"a\":1,\"b\":[1,2]}\n",
            "{ \"a\": 1, \"b\": [1, 2] }\n",
        ),
        (
            "css",
            "a{color:red;margin:0}\n",
            "a {\n  color: red;\n  margin: 0;\n}\n",
        ),
        (
            "html",
            "<div><p>hi</p></div>\n",
            "<div>\n  <p>hi</p>\n</div>\n",
        ),
        ("yaml", "a:   1\nb:  [1,2]\n", "a: 1\nb: [1, 2]\n"),
        ("go", go, go_formatted),
    ];
    for (language, code, want) in cases {
        if let Some(out) = format_in(&f, language, code, None, false).await {
            assert_eq!(out.unwrap(), want, "{language}");
        }
    }
}

#[tokio::test]
async fn unknown_languages_and_empty_cells_are_left() {
    let (_dir, f) = formatters();
    let path = path_env();
    assert_eq!(
        f.format("mermaid", "a-->b", None, true, true, &path).await,
        Ok(None)
    );
    assert_eq!(
        f.format("python", "  \n", None, true, true, &path).await,
        Ok(Some("  \n".into()))
    );
}

#[tokio::test]
async fn cells_are_formatted_and_keep_their_lack_of_a_final_newline() {
    let (_dir, f) = formatters();
    if let Some(out) = cell(&f, "rust", "let x=3*4;\nif x>1 { println!(\"{}\",x) }").await {
        assert_eq!(
            out,
            "let x = 3 * 4;\n\nif x > 1 {\n    println!(\"{}\", x)\n}"
        );
    }
    if let Some(out) = cell(&f, "cpp", "int x=3*4;").await {
        assert_eq!(out, "int x = 3 * 4;");
    }
    if let Some(out) = cell(&f, "ts", "const x=3*4").await {
        assert_eq!(out, "const x = 3 * 4;");
    }
    if let Some(out) = cell(&f, "python", "x=3*4\n").await {
        assert_eq!(out, "x = 3 * 4\n");
    }
}

#[tokio::test]
async fn a_c_cell_s_statements_are_formatted_as_statements() {
    let (_dir, f) = formatters();
    for (code, want) in [
        // Not `a *b`, a parameter's declaration, as at the top of a file.
        ("printf(\"%d\\n\",a*b);", "printf(\"%d\\n\", a * b);"),
        ("v.push_back(a * b);\nx", "v.push_back(a * b);\nx"),
        (
            "#include <vector>\nint add(int a,int b){return a+b;}\n\nadd(1,2)\n",
            "#include <vector>\nint add(int a, int b) { return a + b; }\n\nadd(1, 2)\n",
        ),
    ] {
        for language in ["cpp", "c"] {
            if let Some(out) = cell(&f, language, code).await {
                assert_eq!(out, want);
            }
        }
    }
    // The raw string keeps its text, with a gap before the following block.
    let code = "const char* s = R\"(\n  two\n)\";\nif(x){\nf(a*b);\n}\n";
    if let Some(out) = cell(&f, "cpp", code).await {
        assert_eq!(
            out,
            "const char *s = R\"(\n  two\n)\";\n\nif (x) {\n  f(a * b);\n}\n"
        );
    }
}

#[tokio::test]
async fn a_c_cell_is_indented_as_clang_format_says() {
    let path = path_env();
    if find_program("clang-format", &path).is_none() {
        return;
    }
    let (dir, f) = formatters();
    std::fs::write(
        dir.path().join(".clang-format"),
        "BasedOnStyle: LLVM\nIndentWidth: 4\n",
    )
    .unwrap();
    let note = dir.path().join("a.notebook");
    let code = "const char* s = R\"(\n    four\n  two\n)\";\nif(x){\nf(a*b);\n}";
    let out = f.format("cpp", code, Some(&note), true, true, &path).await;
    assert_eq!(
        out.unwrap().unwrap(),
        "const char *s = R\"(\n    four\n  two\n)\";\nif (x) {\n    f(a * b);\n}"
    );
}

#[tokio::test]
async fn a_c_cell_that_is_the_kernel_s_command_is_left() {
    let (_dir, f) = formatters();
    for code in [
        "// label\n%%file a.txt\nx=1;",
        "/* title */\n// label\n!ls -la",
        "%%file hello.txt\nsome   text here",
        "%timeit f(1,2)",
        "?std::vector",
        "!ls -la",
    ] {
        if let Some(out) = cell(&f, "cpp", code).await {
            assert_eq!(out, code);
        }
    }
}

#[tokio::test]
async fn a_rust_cell_keeps_evcxr_s_commands() {
    let (_dir, f) = formatters();
    // A path from the crate root (`::std`) is Rust.
    let code = ":dep serde = \"1\"\n:dep rand=\"0.8\"\nuse serde::Serialize;\nlet y=::std::mem::take(&mut z);\n:vars\nlet x=1;";
    if let Some(out) = cell(&f, "rust", code).await {
        assert_eq!(
            out,
            ":dep serde = \"1\"\n:dep rand=\"0.8\"\nuse serde::Serialize;\n\nlet y = ::std::mem::take(&mut z);\n:vars\nlet x = 1;"
        );
    }
}

#[test]
fn a_folder_s_config_reads_differently_once_a_config_file_changes() {
    let pause = || std::thread::sleep(std::time::Duration::from_millis(20));
    let (dir, f) = formatters();
    let sub = dir.path().join("sub");
    std::fs::create_dir_all(&sub).unwrap();
    let note = sub.join("a.notebook");
    let none = f.config(Some(&note));
    assert_eq!(f.config(Some(&note)), none);
    // One in a folder above counts: formatters look up from the note's.
    // Pause past Linux ext4's coarse (~4 ms) mtime tick between changes.
    let ruff = dir.path().join("ruff.toml");
    pause();
    std::fs::write(&ruff, "line-length = 100\n").unwrap();
    let added = f.config(Some(&note));
    assert_ne!(added, none);
    pause();
    std::fs::write(&ruff, "line-length = 60\n\n").unwrap();
    let edited = f.config(Some(&note));
    assert_ne!(edited, added);
    pause();
    std::fs::write(sub.join(".clang-format"), "IndentWidth: 4\n").unwrap();
    assert_ne!(f.config(Some(&note)), edited);
    pause();
    std::fs::remove_file(sub.join(".clang-format")).unwrap();
    std::fs::remove_file(&ruff).unwrap();
    assert_eq!(f.config(Some(&note)), none);
}

#[test]
fn a_formatter_s_colours_are_taken_out_of_its_error() {
    let err = "\x1b[1m\x1b[91merror[internal]\x1b[0m: \x1b[1mleft behind trailing whitespace\x1b[0m\n \x1b[1m\x1b[94m-->\x1b[0m <stdin>:3:3:1\n";
    assert_eq!(
        failure(err),
        "Failed to parse cell:3:1: error[internal]: left behind trailing whitespace"
    );
}

#[tokio::test]
async fn a_package_cell_s_files_are_each_formatted() {
    let dir = tempfile::tempdir().unwrap();
    let f = Formatters::new(dir.path().join("formatters"));
    let code = "%%package p\n\n-- lib.rs --\npub mod a;pub fn b()->i32{1}\n-- a.rs --\n\nfn broken( {\n\n\n--  data.txt  --\n a=1\n-- main.rs --\nfn main(){p::b();}";
    let want = "%%package p\n-- lib.rs --\npub mod a;\n\npub fn b() -> i32 {\n    1\n}\n\n-- a.rs --\nfn broken( {\n\n--  data.txt  --\n a=1\n-- main.rs --\nfn main() {\n    p::b();\n}";
    let Some(out) = format_in(&f, "rust", code, None, true).await else {
        return;
    };
    assert_eq!(out.unwrap(), want);
    assert_eq!(
        format_in(&f, "rust", want, None, true)
            .await
            .unwrap()
            .unwrap(),
        want
    );
}

#[tokio::test]
async fn a_rust_cell_s_strings_over_lines_keep_their_text() {
    let (_dir, f) = formatters();
    let code = "let s = \"a\n    b\nc\";\nlet t = r#\"\n\n  d\"#;\nlet x=1;";
    if let Some(out) = cell(&f, "rust", code).await {
        assert_eq!(out, code.replace("x=1", "x = 1"));
    }
}

#[tokio::test]
async fn a_rust_cell_is_as_wide_as_python_unless_configured() {
    let path = path_env();
    if find_program("rustfmt", &path).is_none() {
        return;
    }
    let (dir, f) = formatters();
    let long = "fn main() {\n    let floats: [Array<f64, 2>; 2] = [Array { data: [2.0, 3.0] }, Array { data: [5.0, 6.0] }];\n}";
    let split = "fn main() {\n    let floats: [Array<f64, 2>; 2] =\n        [Array { data: [2.0, 3.0] }, Array { data: [5.0, 6.0] }];\n}";
    let note = dir.path().join("a.md");
    let source = dir.path().join("a.rs");
    let format = async |file: &Path, cell: bool| {
        f.format("rust", long, Some(file), cell, true, &path)
            .await
            .unwrap()
            .unwrap()
            .trim_end()
            .to_owned()
    };
    assert_eq!(format(&note, true).await, split);
    // A source file keeps rustfmt's own width, as does a folder with a config.
    assert_eq!(format(&source, false).await, long);
    std::fs::write(dir.path().join("rustfmt.toml"), "tab_spaces = 4\n").unwrap();
    assert_eq!(format(&note, true).await, long);
}

#[tokio::test]
async fn a_rust_cell_is_indented_as_rustfmt_toml_says() {
    let path = path_env();
    if find_program("rustfmt", &path).is_none() {
        return;
    }
    for (config, indent) in [
        ("tab_spaces = 2\n", "  "),
        ("hard_tabs = true\n", "\t"),
        ("newline_style = \"Windows\"\n", "    "),
    ] {
        let (dir, f) = formatters();
        std::fs::write(dir.path().join("rustfmt.toml"), config).unwrap();
        let note = dir.path().join("a.notebook");
        let out = f
            .format(
                "rust",
                "if x>1 {\nfoo();\nlet s = \"a\n  b\";\n}",
                Some(&note),
                true,
                true,
                &path,
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            out,
            format!("if x > 1 {{\n{indent}foo();\n{indent}let s = \"a\n  b\";\n}}")
        );
    }
}

#[tokio::test]
async fn python_imports_are_sorted_and_docstring_examples_formatted() {
    let (dir, f) = formatters();
    let code = "import sys\nimport os\ndef f():\n    \"\"\"\n    >>> f( 1,2 )\n    \"\"\"";
    if let Some(out) = cell(&f, "python", code).await {
        assert_eq!(
            out,
            "import os\nimport sys\n\n\ndef f():\n    \"\"\"\n    >>> f(1, 2)\n    \"\"\""
        );
    }
    let file = dir.path().join("a.py");
    if let Some(out) = format_in(&f, "py", "import sys\nimport os\n", Some(&file), false).await {
        assert_eq!(out.unwrap(), "import os\nimport sys\n");
    }
}

#[test]
fn python_blank_lines_compact_simple_statements_and_pad_blocks() {
    // Blank lines between consecutive simple statements are removed.
    let dog = "my_dog = Dog(\"Willie\", 6)\n\nprint(f\"My dog's name is {my_dog.name}\")\nprint(f\"My dog is {my_dog.age} year old\")";
    assert_eq!(
        normalize_python_blank_lines(dog),
        "my_dog = Dog(\"Willie\", 6)\nprint(f\"My dog's name is {my_dog.name}\")\nprint(f\"My dog is {my_dog.age} year old\")"
    );

    let car = "my_new_car = Car(make=\"audi\", model=\"a4\", year=2024)\nprint(my_new_car.get_descriptive_name())\n\nmy_new_car.update_odometer(23)\nmy_new_car.read_odometer()\n";
    assert_eq!(
        normalize_python_blank_lines(car),
        "my_new_car = Car(make=\"audi\", model=\"a4\", year=2024)\nprint(my_new_car.get_descriptive_name())\nmy_new_car.update_odometer(23)\nmy_new_car.read_odometer()\n"
    );

    // Compound blocks get 1 blank line before and after, recursively.
    let blocks = "def show(items):\n    count = 0\n    for item in items:\n        print(item)\n\n        count += 1\n    return count\n";
    assert_eq!(
        normalize_python_blank_lines(blocks),
        "def show(items):\n    count = 0\n\n    for item in items:\n        print(item)\n        count += 1\n\n    return count\n"
    );

    // Consecutive compound blocks get 1 blank line between them.
    let two_ifs = "if a:\n    do_a()\nif b:\n    do_b()";
    assert_eq!(
        normalize_python_blank_lines(two_ifs),
        "if a:\n    do_a()\n\nif b:\n    do_b()"
    );

    // Comments attached to a compound block stay with the block, with the
    // blank line before the comment.
    let comment_block = "x = 1\n# check\nif x:\n    do_it()\n# after\ny = 2";
    assert_eq!(
        normalize_python_blank_lines(comment_block),
        "x = 1\n\n# check\nif x:\n    do_it()\n\n# after\ny = 2"
    );

    // Multiline strings keep their internal blank lines.
    let multiline = "msg = \"\"\"hello\n\nworld\"\"\"\n\nprint(msg)";
    assert_eq!(
        normalize_python_blank_lines(multiline),
        "msg = \"\"\"hello\n\nworld\"\"\"\nprint(msg)"
    );

    // Ruff's def/class, docstring, and import spacing is preserved.
    let structure = "import os\n\nimport third_party\n\n\nclass Car:\n    \"\"\"A car.\"\"\"\n\n    wheels = 4\n\n    doors = 4\n\n    def drive(self):\n        x = 1\n\n        return x\n";
    assert_eq!(
        normalize_python_blank_lines(structure),
        "import os\n\nimport third_party\n\n\nclass Car:\n    \"\"\"A car.\"\"\"\n\n    wheels = 4\n    doors = 4\n\n    def drive(self):\n        x = 1\n        return x\n"
    );
}

#[tokio::test]
async fn python_blank_lines_normalized_in_house_style_unless_ruff_configured() {
    let (dir, f) = formatters();
    let code = "a = 1\n\nb = 2\nif a:\n    print(a)\n    \n    print(b)\nc = 3\n";
    let expected = "a = 1\nb = 2\n\nif a:\n    print(a)\n    print(b)\n\nc = 3\n";
    if let Some(out) = cell(&f, "python", code).await {
        assert_eq!(out, expected);
    }
    let file = dir.path().join("a.py");
    if let Some(out) = format_in(&f, "py", code, Some(&file), false).await {
        assert_eq!(out.unwrap(), expected);
    }
    // With a project ruff.toml, Ruff's own blank-line behavior is respected.
    std::fs::write(dir.path().join("ruff.toml"), "line-length = 88\n").unwrap();
    if let Some(out) = format_in(&f, "py", "a = 1\n\nb = 2\n", Some(&file), false).await {
        assert_eq!(out.unwrap(), "a = 1\n\nb = 2\n");
    }
}

#[tokio::test]
async fn python_lines_split_by_width_alone_unless_a_ruff_config_has_the_say() {
    let (dir, f) = formatters();
    // 75 wide: past 72, so it splits; a trailing comma doesn't hold a
    // short one open.
    let code = "settings = {\"name\": \"orchid\", \"theme\": \"paper\", \"font_size\": 1600000000000}\nw = [\n    1,\n    2,\n]\n";
    let expanded = "settings = {\n    \"name\": \"orchid\",\n    \"theme\": \"paper\",\n    \"font_size\": 1600000000000,\n}\nw = [1, 2]\n";
    if let Some(out) = cell(&f, "python", code).await {
        assert_eq!(out, expanded);
    }
    let file = dir.path().join("a.py");
    if let Some(out) = format_in(&f, "py", code, Some(&file), false).await {
        assert_eq!(out.unwrap(), expanded);
    }
    std::fs::write(dir.path().join("ruff.toml"), "line-length = 88\n").unwrap();
    if let Some(out) = format_in(&f, "py", code, Some(&file), false).await {
        assert_eq!(out.unwrap(), code);
    }
}

#[tokio::test]
async fn python_cells_may_use_ipython_s_magics() {
    let (_dir, f) = formatters();
    let code = "%timeit x=3*4\n!ls -la\nx=3*4\nif x:\n  %pip install numpy\ny = !ls";
    if let Some(out) = cell(&f, "python", code).await {
        assert_eq!(
            out,
            "%timeit x=3*4\n\n!ls -la\nx = 3 * 4\n\nif x:\n    %pip install numpy\n\ny = !ls"
        );
    }
    // A cell meant to fail (`%%error`) keeps its body as written, with a
    // blank line after the magic.
    for (code, want) in [
        ("%%error\nprint((x)", "%%error\n\nprint((x)"),
        ("%%error NameError\ny=nope", "%%error NameError\n\ny=nope"),
        (
            "%%error %%pytest\ndef test_a():\n    assert False",
            "%%error %%pytest\n\ndef test_a():\n    assert False",
        ),
    ] {
        if let Some(out) = format_in(&f, "python", code, None, true).await {
            assert_eq!(out.unwrap(), want);
        }
    }
    // Python `%%writefile` cells format their body as Python, with one blank line after the magic.
    let code = "# 8-15. Printing Models\n%%writefile\ndef f(a,b):\n  return a";
    if let Some(out) = format_in(&f, "python", code, None, true).await {
        assert_eq!(
            out.unwrap(),
            "# 8-15. Printing Models\n%%writefile\n\ndef f(a, b):\n    return a"
        );
    }
    let writefile_test = "%%writefile test_name_function.py\n\nfrom name_function import get_formatted_name\n\ndef test_first_last_name():\n    \"\"\"Do names like 'Janis Joplin' work?\"\"\"\n    formatted_name = get_formatted_name('janis', 'joplin')\n    assert formatted_name == 'Janis Joplin'";
    if let Some(out) = format_in(&f, "python", writefile_test, None, true).await {
        assert_eq!(
            out.unwrap(),
            "%%writefile test_name_function.py\n\nfrom name_function import get_formatted_name\n\n\ndef test_first_last_name():\n    \"\"\"Do names like 'Janis Joplin' work?\"\"\"\n    formatted_name = get_formatted_name(\"janis\", \"joplin\")\n    assert formatted_name == \"Janis Joplin\""
        );
    }
    // Non-Python `%%writefile` targets and single-URL downloads keep their bodies untouched.
    for (code, want) in [
        (
            "%%writefile notes.txt\na=1\n\nb=2",
            "%%writefile notes.txt\n\na=1\n\nb=2",
        ),
        (
            "%%writefile mod.py\nhttps://example.com/mod.py",
            "%%writefile mod.py\n\nhttps://example.com/mod.py",
        ),
    ] {
        if let Some(out) = format_in(&f, "python", code, None, true).await {
            assert_eq!(out.unwrap(), want);
        }
    }
    // A syntax error inside a Python `%%writefile` cell names its line in the whole cell.
    if let Some(failed) =
        format_in(&f, "python", "%%writefile bad.py\n\nx = 1\nx y", None, true).await
    {
        let e = failed.unwrap_err();
        assert!(e.contains("cell.py:4:"), "{e}");
    }
    let failed = format_in(&f, "python", "x=1\nx y", None, true).await;
    if let Some(failed) = failed {
        let e = failed.unwrap_err();
        assert!(e.contains("cell.py:2:"), "{e}");
        assert!(!e.contains("ipynb"), "{e}");
    }
}

#[tokio::test]
async fn a_source_file_is_formatted_as_its_own_kind() {
    let (dir, f) = formatters();
    let stub = dir.path().join("types.pyi");
    if let Some(out) = format_in(
        &f,
        "pyi",
        "def f(): ...\n\n\ndef g(): ...\n",
        Some(&stub),
        false,
    )
    .await
    {
        assert_eq!(out.unwrap(), "def f(): ...\ndef g(): ...\n");
    }
}

#[tokio::test]
async fn a_rust_source_file_takes_its_crate_s_edition() {
    let (dir, f) = formatters();
    let path = path_env();
    if find_program("rustfmt", &path).is_none() {
        return;
    }
    // `async` is a name only in 2015.
    let code = "fn main(){let async=1;}\n";
    std::fs::write(
        dir.path().join("Cargo.toml"),
        "[package]\nname = \"a\"\nedition = \"2015\"\n",
    )
    .unwrap();
    let file = dir.path().join("main.rs");
    let out = f.format("rs", code, Some(&file), false, true, &path).await;
    assert_eq!(out, Ok(Some("fn main() {\n    let async = 1;\n}\n".into())));
    std::fs::write(dir.path().join("rustfmt.toml"), "edition = \"2021\"\n").unwrap();
    assert!(
        f.format("rs", code, Some(&file), false, true, &path)
            .await
            .is_err()
    );
}

#[tokio::test]
async fn only_posit_s_air_is_taken_from_the_path() {
    let (dir, f) = formatters();
    let path = path_env();
    let go = script(dir.path(), "go-air", "echo '  __    _   ___'; exit 2");
    let posit = script(dir.path(), "posit-air", "echo 'air 0.12.0'");
    assert!(!f.0.posit_air(&go, &path).await);
    assert!(f.0.posit_air(&posit, &path).await);
}

#[tokio::test]
async fn failed_installs_cool_down_until_explicit_retry() {
    let (dir, f) = formatters();
    // No uv, no Python: the install fails.
    let bare = dir.path().join("bare");
    std::fs::create_dir(&bare).unwrap();
    let path = bare.into_os_string();
    assert_eq!(
        f.format("python", "x=1", None, true, false, &path).await,
        Err("Installing ruff".into())
    );
    let why = "Install Python to get ruff".to_string();
    for _ in 0..1000 {
        if f.0.failed.lock().contains_key("ruff") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(
        f.format("python", "x=1", None, true, false, &path).await,
        Err(why.clone())
    );
    let first = f.0.failed.lock()["ruff"].0;
    assert_eq!(
        f.format("python", "x=1", None, true, true, &path).await,
        Err(why)
    );
    assert!(f.0.failed.lock()["ruff"].0 > first);
    f.0.failed.lock().get_mut("ruff").unwrap().0 -= Duration::from_secs(61);
    assert_eq!(
        f.format("python", "x=1", None, true, false, &path).await,
        Err("Installing ruff".into())
    );
}

#[tokio::test]
async fn runic_is_installed_again_once_when_it_won_t_load() {
    let (dir, f) = formatters();
    let bin = dir.path().join("bin");
    std::fs::create_dir(&bin).unwrap();
    let count = dir.path().join("installs");
    script(
        &bin,
        "julia",
        &format!(
            "case \"$*\" in *Pkg.add*) echo x >> '{}';; *) echo 'juliaup: a new version is out'; echo \"{NO_RUNIC}\"; exit 1;; esac",
            count.display()
        ),
    );
    let path = bin.into_os_string();
    let installs = || {
        std::fs::read_to_string(&count)
            .unwrap_or_default()
            .lines()
            .count()
    };
    assert_eq!(
        f.format("julia", "f(a)=a*2", None, true, true, &path).await,
        Err("Couldn't load Runic".into())
    );
    assert_eq!(installs(), 2);
    assert_eq!(
        f.format("julia", "f(a)=a*2", None, true, true, &path).await,
        Err("Couldn't load Runic".into())
    );
    assert_eq!(installs(), 3);
}

#[tokio::test]
async fn runic_s_julia_is_started_once_and_again_if_it_quits() {
    let (dir, f) = formatters();
    let bin = dir.path().join("bin");
    std::fs::create_dir(&bin).unwrap();
    let starts = dir.path().join("starts");
    // Formats by capitalising; a `!` doesn't parse; `quit` quits.
    script(
        &bin,
        "julia",
        &format!(
            r#"case "$*" in *Pkg.add*) exit 0;; esac
echo x >> '{}'; echo 'juliaup: a new version is out'; echo ready
while read n; do
  s=$(/bin/dd bs=1 count="$n" 2>/dev/null)
  case "$s" in
quit) exit 0;;
*!*) e='ParseError:
# Error @ string:2:3
x!
#  └ ── Expected `)`'; printf 'error %s
%s' "$(printf %s "$e" | /usr/bin/wc -c | /usr/bin/tr -d ' ')" "$e";;
*) s=$(printf %s "$s" | /usr/bin/tr a-z A-Z); printf 'ok %s
%s' "${{#s}}" "$s";;
  esac
done"#,
            starts.display()
        ),
    );
    let path = bin.into_os_string();
    let started = || {
        std::fs::read_to_string(&starts)
            .unwrap_or_default()
            .lines()
            .count()
    };
    let format = |code: &'static str| f.format("julia", code, None, true, true, &path);
    assert_eq!(format("f(a)").await, Ok(Some("F(A)".into())));
    assert_eq!(format("g(b)").await, Ok(Some("G(B)".into())));
    assert_eq!(started(), 1);
    assert_eq!(
        format("x\nx!").await,
        Err("Failed to parse cell.jl:2:3: Expected `)`".into())
    );
    assert_eq!(started(), 1);
    // Started again once, to quit again.
    assert!(format("quit").await.is_err());
    assert_eq!(started(), 2);
    assert_eq!(format("h(c)").await, Ok(Some("H(C)".into())));
    assert_eq!(started(), 3);
    let other = dir.path().join("other");
    std::fs::create_dir(&other).unwrap();
    std::fs::copy(Path::new(&path).join("julia"), other.join("julia")).unwrap();
    assert_eq!(
        f.format("jl", "h(c)", None, true, true, other.as_os_str())
            .await,
        Ok(Some("H(C)".into()))
    );
    assert_eq!(started(), 4);
}

#[test]
fn rustfmt_and_deno_errors_name_their_line() {
    assert_eq!(
        failure("error: expected expression, found `;`\n --> <stdin>:3:11\n  |\n"),
        "Failed to parse cell:3:11: expected expression, found `;`"
    );
    assert_eq!(
        above_the_function("Failed to parse cell:3:11: why: this"),
        "Failed to parse cell:2:11: why: this"
    );
    assert_eq!(
        failure(
            "error: SyntaxError: Expression expected\n  |\n1 | let x = ;\n    at file:///private/tmp/a b/_stdin.ts:7:9\n"
        ),
        "Failed to parse cell:7:9: SyntaxError: Expression expected"
    );
    assert_eq!(
        failure("\nERROR Failed to format stdin\n"),
        "ERROR Failed to format stdin"
    );
    assert_eq!(failure(""), "The formatter failed");
}

#[test]
fn runic_s_errors_name_their_line() {
    assert_eq!(
        runic_failure("ParseError:\n# Error @ string:1:6\nf(a=1\n#    └ ── Expected `)` or `,`"),
        "Failed to parse cell.jl:1:6: Expected `)` or `,`"
    );
    assert_eq!(runic_failure("\nsomething else\nmore"), "something else");
}

#[test]
fn a_failed_cell_is_named_as_a_python_file() {
    assert_eq!(
        cell_failure(
            "error: Failed to parse My Notes.ipynb:3:2:5: bad",
            "My Notes"
        ),
        Some((3, "error: Failed to parse My Notes.py:2:5: bad".into()))
    );
    assert_eq!(
        cell_failure("error: Failed to parse /a b/n.ipynb:1:1:1: x", "n"),
        Some((1, "error: Failed to parse /a b/n.py:1:1: x".into()))
    );
    assert_eq!(cell_failure("error: something", "n"), None);
}

#[tokio::test]
async fn a_note_s_python_cells_go_to_one_ruff_and_those_that_don_t_parse_say_so() {
    let (dir, f) = formatters();
    let path = path_env();
    if find_program("ruff", &path).is_none() {
        return;
    }
    // Ruff names a notebook in its own folder from there.
    let note = dir.path().join("My Notes.notebook");
    let codes = ["x=1", "x y", "y=2*3\n", "  ", "if x:\n  z=(", "%time a=1"];
    let out = f
        .format_cells(
            "python",
            codes.iter().map(|c| c.to_string()).collect(),
            Some(note),
            true,
            path,
        )
        .await;
    assert_eq!(out[0], Ok(Some("x = 1".into())));
    let e = out[1].clone().unwrap_err();
    assert!(e.contains("My Notes.py:1:"), "{e}");
    assert!(!e.contains("ipynb"), "{e}");
    assert_eq!(out[2], Ok(Some("y = 2 * 3\n".into())));
    assert_eq!(out[3], Ok(Some("  ".into())));
    assert!(out[4].clone().unwrap_err().contains("My Notes.py:3:"));
    assert_eq!(out[5], Ok(Some("%time a=1".into())));
}

#[tokio::test]
async fn cells_in_an_unknown_language_are_left() {
    let (_dir, f) = formatters();
    assert_eq!(
        f.format_cells("mermaid", vec!["a-->b".into()], None, true, path_env())
            .await,
        vec![Ok(None)]
    );
}

/// Installs Ruff, Air and Runic (minutes, and the network): run with
/// `cargo test -- --ignored formatters_install`.
#[tokio::test]
#[ignore = "installs formatters"]
async fn formatters_install_and_format() {
    let (dir, f) = formatters();
    let path = path_env();
    let file = dir.path().join("a.notebook");
    let run = |lang: &'static str, code: &'static str| {
        let (f, file, path) = (&f, &file, &path);
        async move {
            f.format(lang, code, Some(file), true, true, path)
                .await
                .unwrap()
                .unwrap()
        }
    };
    assert_eq!(run("python", "x=3*4").await, "x = 3 * 4");
    assert_eq!(run("r", "x<-c(1,2)").await, "x <- c(1, 2)");
    assert_eq!(run("julia", "f(a)=a*2").await, "f(a) = a * 2");
    let julia = "f()\nf()\n\nwhile x\n    f()\nend\n\nf()";
    assert_eq!(run("jl", "f()\n\nf()\nwhile x\nf()\nend\nf()").await, julia);
    assert_eq!(run("jl", julia).await, julia);
}

/// The server formats a plain cell, the command line one with a magic in it:
/// the house style is the same either way.
#[tokio::test]
async fn both_ruffs_follow_the_house_style() {
    let (_dir, f) = formatters();
    let code = "def f():\n    \"\"\"\n    >>> g( 1,2 )\n    \"\"\"\n    return [1, 2,]\n\n\nresult = some_function(alpha_argument, beta_argument, gamma_argument, delta_argument,)\n";
    let Some(served) = cell(&f, "python", code).await else {
        return;
    };
    let spawned = cell(&f, "python", &format!("!ls\n{code}")).await.unwrap();
    assert!(served.contains(">>> g(1, 2)"), "{served}");
    assert!(served.contains("return [1, 2]"), "{served}");
    assert!(
        served.contains("    alpha_argument, beta_argument, gamma_argument"),
        "{served}"
    );
    // Ruff puts blank lines between the magic and the `def`.
    let rest = spawned
        .strip_prefix("!ls\n")
        .map(|s| s.trim_start_matches('\n'));
    assert_eq!(rest, Some(served.as_str()));
}

#[test]
fn python_blank_lines_are_normalized_beside_ipython_s_lines() {
    let rule = normalize_python_blank_lines;
    assert_eq!(
        rule("%matplotlib inline\nx = 1\n\n\ny = 2\nif x:\n    pass\nz = 3\n"),
        "%matplotlib inline\n\nx = 1\ny = 2\n\nif x:\n    pass\n\nz = 3\n"
    );
    assert_eq!(
        rule("!ls\n\nfiles = !ls\n\nhelp?\n\n?len\n\nif x:\n    %time f()\n\n    g()\n"),
        "!ls\nfiles = !ls\nhelp?\n?len\n\nif x:\n    %time f()\n\n    g()\n"
    );
    // A command carried over lines, and a cell magic whose body is Python.
    assert_eq!(
        rule("!pip install \\\n    numpy\n\nx = 1\n"),
        "!pip install \\\n    numpy\nx = 1\n"
    );
    assert_eq!(rule("%%time\nx = 1\n\ny = 2\n"), "%%time\n\nx = 1\ny = 2\n");
    // A cell magic whose body isn't Python gets a blank line after the magic
    // while leaving its body untouched.
    assert_eq!(
        rule("%%writefile a.py\nx = 1\n\ny = 2\n"),
        "%%writefile a.py\n\nx = 1\n\ny = 2\n"
    );
    assert_eq!(rule("%%bash\na=1\n\nb=2\n"), "%%bash\n\na=1\n\nb=2\n");
    // %%writefile with a function body, idempotence, and collapsing extra blanks.
    let writefile_fn = "%%writefile name_function.py\n\ndef get_formatted_name(first, last):\n    \"\"\"Generate a neatly formatted full name\"\"\"\n    full_name = f\"{first} {last}\"\n    return full_name.title()";
    assert_eq!(
        rule(
            "%%writefile name_function.py\ndef get_formatted_name(first, last):\n    \"\"\"Generate a neatly formatted full name\"\"\"\n    full_name = f\"{first} {last}\"\n    return full_name.title()"
        ),
        writefile_fn
    );
    assert_eq!(rule(writefile_fn), writefile_fn);
    assert_eq!(
        rule(
            "%%writefile name_function.py\n\n\n\ndef get_formatted_name(first, last):\n    return first"
        ),
        "%%writefile name_function.py\n\ndef get_formatted_name(first, last):\n    return first"
    );
    // A label comment above %%writefile stays attached while a blank line follows %%writefile.
    assert_eq!(
        rule("# 8-15. Printing Models\n%%writefile\ndef f():\n    pass\n"),
        "# 8-15. Printing Models\n%%writefile\n\ndef f():\n    pass\n"
    );
    // Consecutive line magics stay grouped with 1 blank line after the group.
    assert_eq!(
        rule("%load_ext autoreload\n\n%autoreload 2\nimport os\n"),
        "%load_ext autoreload\n%autoreload 2\n\nimport os\n"
    );
    // A line magic before `def` adds a blank line if missing and keeps 2 if Ruff put 2.
    assert_eq!(
        rule("%time x = 1\ndef f():\n    pass\n"),
        "%time x = 1\n\ndef f():\n    pass\n"
    );
    assert_eq!(
        rule("%time x = 1\n\n\ndef f():\n    pass\n"),
        "%time x = 1\n\n\ndef f():\n    pass\n"
    );
    // A backslash-continued line magic gets a blank line after the continuation, not inside.
    assert_eq!(
        rule("%pip install \\\n    numpy\nx = 1\n"),
        "%pip install \\\n    numpy\n\nx = 1\n"
    );
    // A cell magic with no body stays unchanged.
    assert_eq!(rule("%%writefile empty.py\n"), "%%writefile empty.py\n");
}

/// rustfmt and clang-format are started ahead: one already waiting takes the
/// config as it is when the code comes, and says the same of code that
/// doesn't parse.
#[tokio::test]
async fn a_formatter_started_ahead_reads_the_config_of_now() {
    let (_dir, f) = formatters();
    let vault = tempfile::tempdir().unwrap();
    for (language, config, key, code) in [
        (
            "rust",
            "rustfmt.toml",
            "tab_spaces = ",
            "fn f() {\nlet a = 1;\nlet b = 2;\n}\n",
        ),
        (
            "c",
            ".clang-format",
            "IndentWidth: ",
            "void f() {\nint a = 1;\nint b = 2;\n}\n",
        ),
    ] {
        let file = vault.path().join(format!("a.{language}"));
        for width in [2, 8, 3] {
            std::fs::write(vault.path().join(config), format!("{key}{width}\n")).unwrap();
            let Some(out) = format_in(&f, language, code, Some(&file), false).await else {
                break;
            };
            let line = out.unwrap().lines().nth(1).unwrap().to_string();
            assert_eq!(line.len() - line.trim_start().len(), width, "{line:?}");
        }
        if language == "rust" {
            let broken = "fn f( {\n";
            let first = format_in(&f, language, broken, Some(&file), false).await;
            let again = format_in(&f, language, broken, Some(&file), false).await;
            assert_eq!(first, again);
            assert!(first.is_none_or(|r| r.is_err()));
        }
    }
}

/// A C cell's indent is remembered, and found again once the config changes.
#[tokio::test]
async fn a_c_cell_follows_a_changed_indent() {
    let (_dir, f) = formatters();
    let vault = tempfile::tempdir().unwrap();
    let note = vault.path().join("n.md");
    for width in [4, 4, 2, 8] {
        std::fs::write(
            vault.path().join(".clang-format"),
            format!("IndentWidth: {width}\n"),
        )
        .unwrap();
        let code = "for (;;) {\nbreak;\n}\n";
        let Some(out) = format_in(&f, "c", code, Some(&note), true).await else {
            return;
        };
        let pad = " ".repeat(width);
        assert_eq!(out.unwrap(), format!("for (;;) {{\n{pad}break;\n}}\n"));
    }
}

#[tokio::test]
async fn large_batches_pull_only_one_window_of_cells_at_a_time() {
    use std::cell::Cell;

    let width = at_once();
    let count = width * 3 + 1;
    let finished = Cell::new(0);
    let jobs = (0..count).map(|i| {
        assert!(i < finished.get() + width);
        async move {
            if i % 2 == 0 {
                tokio::task::yield_now().await;
            }
            (i, i + 1)
        }
    });
    let mut out = vec![0; count];
    run_cells(jobs, |i, value| {
        out[i] = value;
        finished.set(finished.get() + 1);
    })
    .await;
    assert_eq!(out, (1..=count).collect::<Vec<_>>());
}

#[test]
fn spacing_preserves_r_function_boundaries() {
    for op in ["<-", "="] {
        let code = format!("x()\n\nf {op} function(x) {{\nx()\n\ny()\n}}\n\ny()");
        assert_eq!(
            blank_lines::normalize("R", code.clone()),
            code.replace("x()\n\ny()", "x()\ny()")
        );
    }
}

#[test]
fn clang_directives_preserve_spacing() {
    for ext in ["c", "cpp"] {
        let code = "void f() {\n// clang-format off\nf();\n\nf();\n// clang-format on\n}";
        assert_eq!(blank_lines::normalize(ext, code.into()), code);
    }
}

#[test]
fn shared_spacing_pads_loops_and_compacts_statements() {
    for (ext, start, simple, block, end) in [
        ("rs", "fn f() {\n", "f();", "for x in xs {\nf();\n}", "\n}"),
        (
            "jl",
            "function f()\n",
            "f()",
            "for x in xs\nf()\nend",
            "\nend",
        ),
        ("R", "", "f()", "for (x in xs) {\nf()\n}", ""),
        (
            "go",
            "package p\nfunc f() {\n",
            "f()",
            "for x {\nf()\n}",
            "\n}",
        ),
        ("go", "", "f()", "for x {\nf()\n}", ""),
        ("c", "void f() {\n", "f();", "while (x) {\nf();\n}", "\n}"),
        (
            "cpp",
            "void f() {\n",
            "f();",
            "for (auto x : xs) {\nf();\n}",
            "\n}",
        ),
        ("js", "", "f();", "while (x) {\nf();\n}", ""),
        ("jsx", "", "f(<X />);", "while (x) {\nf();\n}", ""),
        ("tsx", "", "f(<X />);", "while (x) {\nf();\n}", ""),
        ("ts", "", "f();", "while (x) {\nf();\n}", ""),
        ("py", "", "f()", "for x in xs:\n    f()", ""),
    ] {
        let input = format!("{start}{simple}\n\n{simple}\n{block}\n{block}\n{simple}{end}");
        let want = format!("{start}{simple}\n{simple}\n\n{block}\n\n{block}\n\n{simple}{end}");
        assert_eq!(blank_lines::normalize(ext, input), want, "{ext}");
        assert_eq!(blank_lines::normalize(ext, want.clone()), want, "{ext}");
    }
}

#[tokio::test]
async fn native_formatters_keep_shared_cell_spacing_on_repeat() {
    let (_dir, f) = formatters();
    for ext in [
        "js", "jsx", "ts", "tsx", "c", "cpp", "go", "rs", "py", "r", "manim",
    ] {
        let code = match ext {
            "go" => "f()\n\nf()\nfor x {\nf()\n}\nf()",
            "py" | "manim" => "f()\n\nf()\nwhile x:\n  f()\nf()",
            "r" => "f()\n\nf()\nwhile (x) {\nf()\n}\nf()",
            "rs" => "f();\n\nf();\nwhile x {\nf();\n}\nf();",
            _ => "f();\n\nf();\nwhile (x) {\nf();\n}\nf();",
        };
        if let Some(out) = cell(&f, ext, code).await {
            let groups: Vec<_> = out.split("\n\n").collect();
            assert_eq!(groups.len(), 3, "{ext}: {out}");
            assert_eq!(groups[0].lines().count(), 2, "{ext}: {out}");
            assert_eq!(groups[2].lines().count(), 1, "{ext}: {out}");
            assert_eq!(cell(&f, ext, &out).await.unwrap(), out, "{ext}");
        }
    }
}

#[tokio::test]
async fn rust_spacing_in_cells_and_source_respects_project_style() {
    let (dir, f) = formatters();
    let file = dir.path().join("main.rs");
    let code = "fn main() {\n    let mut sum: i32 = 0;\n    for i in -3..2 {\n        sum += i\n    }\n    assert!(sum == -3);\n}";
    let want = code
        .replace("\n    for", "\n\n    for")
        .replace("\n    assert", "\n\n    assert");
    for cell in [true, false] {
        let Some(result) = format_in(&f, "rs", code, Some(&file), cell).await else {
            return;
        };
        assert_eq!(result.unwrap(), want);
    }
    std::fs::write(dir.path().join("rustfmt.toml"), "tab_spaces = 4\n").unwrap();
    assert_eq!(
        format_in(&f, "rs", code, Some(&file), false)
            .await
            .unwrap()
            .unwrap(),
        code
    );
}

#[test]
fn rust_spacing_keeps_the_first_block_assignment_next_to_the_function_header() {
    let want = "fn main() {
    let v = {
        let mut x = 1;
        x += 2
    };

    assert_eq!(v, 3);
}";
    for gap in ["\n", "\n\n", "\n\n\n"] {
        let code = want.replace("{\n    let v", &format!("{{{gap}    let v"));
        assert_eq!(blank_lines::normalize("rs", code), want);
    }
    assert_eq!(
        blank_lines::normalize("rs", want.replace("\n\n", "\n")),
        want
    );
}

#[test]
fn rust_spacing_separates_multiline_braced_statements() {
    let want = r#"fn main() {
    let x: u32 = 5u32;

    let y: u32 = {
        let squared = x * x;
        squared + x
    };

    // Discard the result.
    let z = {
        2 * x;
    };

    println!("{y}");
    let pair = Pair { x, y };
    let text = "{
}";
    consume(pair);
}"#;
    for gap in ["\n", "\n\n", "\n\n\n"] {
        let code = want.replace("\n\n", gap);
        assert_eq!(blank_lines::normalize("rs", code), want);
    }
}

#[test]
fn rust_spacing_preserves_syntax_and_comment_groups() {
    let code = r##"fn f() {
    let text = r#"a

b"#; // text
    // first
    // second
    if check() {
        loop {
            break;
        }
        f();
    } else {
        g();
    }
    match x {
        _ => {}
    }
}"##;
    let want = code
        .replace("\n    // first", "\n\n    // first")
        .replace("\n        f();", "\n\n        f();")
        .replace("\n    match", "\n\n    match");
    assert_eq!(blank_lines::normalize("rs", code.into()), want);
    let broken = "fn f() {\n    f();\n\n    g();";
    assert_eq!(blank_lines::normalize("rs", broken.into()), broken);
}

#[test]
fn rust_use_groups_leave_one_blank_line() {
    let imports = "// Make it work\nuse std::fmt;\nuse std::mem::size_of_val;";
    for scope in ["", "fn cell() {\n", "mod example {\n"] {
        let end = if scope.is_empty() { "" } else { "\n}" };
        for body in ["fn main() {}", "// Entry point\nfn main() {}"] {
            let want = format!("{scope}{imports}\n\n{body}{end}");
            for gap in ["\n", "\n\n", "\n\n\n"] {
                let code = format!("{scope}{imports}{gap}{body}{end}");
                assert_eq!(blank_lines::normalize("rs", code), want);
            }
        }
    }
}

#[test]
fn spacing_trims_block_edges() {
    let code = "fn f() {\n\n    for i in xs {\n\n        f();\n\n    }\n\n}";
    assert_eq!(
        blank_lines::normalize("rs", code.into()),
        "fn f() {\n    for i in xs {\n        f();\n    }\n}"
    );
}

#[test]
fn spacing_respects_formatter_directives_but_ignores_markers_in_strings() {
    let magic = "%matplotlib inline\n# fmt: off\nf()\n\ng()\n# fmt: on";
    assert_eq!(normalize_python_blank_lines(magic), magic);

    for (ext, marker, call) in [
        ("py", "# fmt: off", "f()"),
        ("jl", "# runic: off", "f()"),
        ("jl", "#! format: off", "f()"),
        ("R", "# fmt: skip", "f()"),
        ("R", "# fmt: off", "f()"),
        ("R", "# fmt: table", "f()"),
        ("js", "// deno-fmt-ignore", "f();"),
        ("jsx", "// deno-fmt-ignore", "f();"),
        ("tsx", "// deno-fmt-ignore", "f();"),
        ("ts", "// deno-fmt-ignore", "f();"),
    ] {
        let code = format!("{marker}\n{call}\n\n{call}");
        assert_eq!(blank_lines::normalize(ext, code.clone()), code, "{ext}");
        let literal = format!("f(\"{marker}\")\n\n{call}");
        assert_eq!(
            blank_lines::normalize(ext, literal.clone()),
            literal.replace("\n\n", "\n"),
            "{ext}"
        );
    }

    let (ext, header, marker) = ("rs", "fn f()", "#[rustfmt::skip]");
    let code = format!("{marker}\n{header} {{\n    f();\n\n    f();\n}}");
    assert_eq!(blank_lines::normalize(ext, code.clone()), code, "{ext}");
    let literal = format!("{header} {{\n    f(\"{marker}\");\n\n    f();\n}}");
    assert_eq!(
        blank_lines::normalize(ext, literal.clone()),
        literal.replace("\n\n", "\n"),
        "{ext}"
    );
}

#[tokio::test]
async fn portable_magics_preserve_the_body_verbatim() {
    let (_dir, f) = formatters();
    for (lang, code) in [
        ("rust", "%%error\nlet x = ;"),
        ("js", "// data\n%%writefile data.txt\nthis isn't JS"),
    ] {
        assert_eq!(
            f.format(lang, code, None, true, true, &path_env()).await,
            Ok(Some(code.into()))
        );
    }
}

#[test]
fn rust_wrapper_handles_brace_styles_and_literal_commands() {
    assert_eq!(
        unwrap_body("fn main()\n{\n    f();\n}\n", "    ").as_deref(),
        Some("f();\n")
    );
    assert_eq!(
        unwrap_body("fn main() { f(); }\n", "    ").as_deref(),
        Some("f();\n")
    );
    let code = ":dep serde = \"1\"\nlet s = r#\"\n:hello\"#;\n/*\n:comment\n*/\n:vars";
    let (_, held) = in_main(code, "    ");
    assert_eq!(held, [":dep serde = \"1\"", ":vars"]);
}

#[test]
fn air_errors_without_a_location_use_the_r_parser() {
    let why = "ERROR Failed to format stdin: Failed to parse due to syntax errors.";
    let error = process::locate_failure("R", "a <- 1\nx <- )", why.into());
    assert!(error.starts_with("Failed to parse cell.R:2:"), "{error}");
}

#[tokio::test]
async fn an_invalid_input_is_sent_to_a_spare_only_once() {
    let (dir, f) = formatters();
    let log = dir.path().join("calls");
    let program = script(
        dir.path(),
        "bad",
        &format!(
            "/bin/cat >/dev/null\necho x >> '{}'\necho syntax >&2\nexit 1",
            log.display()
        ),
    );
    for _ in 0..2 {
        let result = pipe_spared(
            &f.0.rustfmt_spare,
            &program,
            &[],
            "bad".into(),
            dir.path(),
            &path_env(),
        )
        .await;
        assert_eq!(result, Err("syntax".into()));
    }
    assert_eq!(std::fs::read_to_string(log).unwrap(), "x\nx\n");
}

#[tokio::test]
async fn python_fences_use_the_right_ruff_mode() {
    let (_dir, f) = formatters();
    for (language, input, expected) in [
        ("manim", "x=1", "x = 1"),
        (
            "pyi",
            "def f(): ...\n\n\ndef g(): ...",
            "def f(): ...\ndef g(): ...",
        ),
        ("python", "files = !ls\nx=1", "files = !ls\nx = 1"),
        ("python", "out = %pwd\nx=1", "out = %pwd\nx = 1"),
        ("python", "import\tsys\nimport\tos", "import os\nimport sys"),
    ] {
        if let Some(out) = cell(&f, language, input).await {
            assert_eq!(out, expected);
            assert_eq!(cell(&f, language, &out).await.unwrap(), out);
        }
    }
}

#[tokio::test]
async fn local_imports_follow_the_notes_folder() {
    let (dir, f) = formatters();
    for (folder, separator) in [("with # local", "\n\n"), ("without", "\n")] {
        let cwd = dir.path().join(folder);
        std::fs::create_dir(&cwd).unwrap();
        if folder.starts_with("with ") {
            std::fs::write(cwd.join("z_local.py"), "").unwrap();
        }
        let code = "import z_local\nimport a_external";
        if let Some(out) = format_in(&f, "py", code, Some(&cwd.join("n.md")), true).await {
            assert_eq!(
                out.unwrap(),
                format!("import a_external{separator}import z_local")
            );
        }
    }
}

#[tokio::test]
async fn deno_uses_supported_extensions_for_files_and_fences() {
    let (dir, f) = formatters();
    for (ext, input) in [
        ("htm", "<div><p>hi</p></div>"),
        ("svg", "<svg><circle r=\"1\"/></svg>"),
        ("xml", "<root><item a=\"1\"/><item b=\"2\"/></root>"),
        ("vue", "<template><p>hi</p></template>"),
        ("svelte", "<div><p>hi</p></div>"),
        ("astro", "<div><p>hi</p></div>"),
        ("sql", "SELECT  a,b   FROM things WHERE a=1 AND b=2;"),
    ] {
        for cell in [true, false] {
            let file = dir.path().join(format!("test.{ext}"));
            if let Some(out) = format_in(&f, ext, input, Some(&file), cell).await {
                let out = out.unwrap();
                assert_ne!(out, input, "{ext}, cell={cell}");
                assert_eq!(
                    format_in(&f, ext, &out, Some(&file), cell)
                        .await
                        .unwrap()
                        .unwrap(),
                    out
                );
            }
        }
    }
}

#[test]
fn separates_definitions_with_their_leading_comments() {
    for (ext, want) in [
        (
            "js",
            "class C {\n  a() {}\n\n  // next\n  b() {}\n}\n\nfunction score() {}",
        ),
        (
            "ts",
            "class C {\n  a() {}\n\n  // next\n  @log\n  b() {}\n}\n\nfunction score() {}",
        ),
        (
            "rs",
            "struct C {}\n\n// score\nimpl C {\n    fn a() {}\n\n    // next\n    #[inline]\n    fn b() {}\n}\n\nfn score() {}",
        ),
        (
            "cpp",
            "class C {\npublic:\n  void a() {}\n\n  // next\n  void b() {}\n};\n\nint score() { return 1; }",
        ),
        (
            "c",
            "typedef struct { int x; } C;\n\n// score\nint a() { return 1; }\n\nint b() { return 2; }",
        ),
        (
            "go",
            "type C struct{}\n\n// score\nfunc (c C) a() {}\n\nfunc b() {}\n",
        ),
        (
            "jl",
            "struct C\n    x::Int\nend\n\n# score\nfunction a()\n    b()\nend\n\nfunction b()\n    2\nend",
        ),
        (
            "R",
            "a <- function() {\n  f()\n}\n\n# score\nb <- function() {\n  g()\n}",
        ),
        (
            "jsx",
            "function outer() {\n  function inner() {\n    return <div />;\n  }\n\n  return inner();\n}",
        ),
    ] {
        let compact = want.replace("\n\n", "\n");
        assert_eq!(blank_lines::normalize(ext, compact), want, "{ext}");
        assert_eq!(blank_lines::normalize(ext, want.into()), want, "{ext}");
    }
}

#[test]
fn spacing_preserves_docstrings_and_compact_declarations() {
    for (ext, code) in [
        ("jl", "\"Bag of values\"\nstruct Bag\n    x::Int\nend"),
        ("ts", "export const a = 1;\nexport const b = 2;"),
        ("cpp", "class C {\npublic:\n  int x;\n\n  int y;\n};"),
        ("py", "class C:\n    def a(self): ...\n    def b(self): ..."),
    ] {
        assert_eq!(blank_lines::normalize(ext, code.into()), code, "{ext}");
    }
}

#[test]
fn nested_control_flow_keeps_comment_groups_inside_methods() {
    let want = "export class Counter {
  count(rows) {
    let total = 0;
    let hits = 0;

    // Scan rows
    // Keep row order
    for (const row of rows) {
      let subtotal = 0;

      // Scan values
      for (const value of row) {
        if (value > 0) {
          subtotal += value; // positive
          hits++;
        } else {
          continue;
        }
      }

      total += subtotal;
    }

    // Report score
    return total + hits;
  }

  // Reset score
  reset() {}
}

export function score() {}";
    for ext in ["js", "jsx", "ts", "tsx"] {
        let input = want
            .replace("\n\n", "\n")
            .replace("0;\n    let", "0;\n\n    let");
        assert_eq!(blank_lines::normalize(ext, input), want, "{ext}");
        assert_eq!(blank_lines::normalize(ext, want.into()), want, "{ext}");
    }
}

#[tokio::test]
async fn deno_batches_keep_order_and_fall_back_for_errors_and_project_settings() {
    let (dir, f) = formatters();
    let path = path_env();
    if find_program("deno", &path).is_none() {
        return;
    }
    let folder = dir.path().to_path_buf();
    let file = Some(folder.join("test.md"));
    let mut codes: Vec<_> = (0..130).map(|i| format!("const x={i}")).collect();
    codes[0] = "  ".into();
    codes[1] = "x();\nwhile(x){y()}\nz()\n".into();
    let batch =
        f.0.file_batch((Tool::Deno, "ts"), &codes, file.as_deref(), true, &path)
            .await
            .unwrap();
    assert_eq!(batch.len(), codes.len());
    assert_eq!(batch[0], Ok(Some("  ".into())));
    assert_eq!(
        batch[1],
        f.format("ts", &codes[1], file.as_deref(), true, true, &path)
            .await
    );
    for (i, result) in batch.iter().enumerate().skip(2) {
        assert_eq!(*result, Ok(Some(format!("const x = {i};"))));
    }
    codes.truncate(10);
    codes[3] = "const = ;".into();
    let mixed = f
        .format_cells("ts", codes.clone(), file.clone(), true, path.clone())
        .await;
    assert!(
        mixed[3]
            .as_ref()
            .unwrap_err()
            .contains("Failed to parse cell:1:")
    );
    assert_eq!(mixed[4], batch[4]);
    codes[3] = "%%writefile a.txt\nx= 1".into();
    let with_magic =
        f.0.file_batch((Tool::Deno, "ts"), &codes, file.as_deref(), true, &path)
            .await
            .unwrap();
    assert_eq!(with_magic[3], Ok(Some(codes[3].clone())));
    assert_eq!(with_magic[4], batch[4]);
    codes[3] = "const x=3".into();
    std::fs::write(folder.join("deno.json"), r#"{"fmt":{"semiColons":false}}"#).unwrap();
    assert!(
        f.0.file_batch((Tool::Deno, "ts"), &codes, file.as_deref(), true, &path)
            .await
            .is_none()
    );
    let configured = f.format_cells("ts", codes, file, true, path).await;
    assert_eq!(configured[3], Ok(Some("const x = 3".into())));
}

#[tokio::test]
async fn clang_batches_match_single_cells_and_preserve_kernel_commands() {
    let (dir, f) = formatters();
    let path = path_env();
    if find_program("clang-format", &path).is_none() {
        return;
    }
    let mut codes = vec!["printf(\"%d\",a*b);".to_owned(); 10];
    codes[1] = "int a=0;\nwhile(a<3){\na++;\n}\nreturn a;\n".into();
    for ext in ["c", "cpp"] {
        let out = f
            .format_cells(
                ext,
                codes.clone(),
                Some(dir.path().join("Book.md")),
                true,
                path.clone(),
            )
            .await;
        for i in [0, 1] {
            assert_eq!(
                out[i],
                f.format(ext, &codes[i], None, true, true, &path).await
            );
        }
    }
    codes[0] = "// title\n%%file x.txt\n  raw".into();
    let with_cmd =
        f.0.file_batch(
            (Tool::ClangFormat, "cpp"),
            &codes,
            Some(&dir.path().join("n.md")),
            true,
            &path,
        )
        .await
        .unwrap();
    assert_eq!(with_cmd[0], Ok(Some(codes[0].clone())));
    assert_eq!(
        with_cmd[1],
        f.format("cpp", &codes[1], None, true, true, &path).await
    );
}

/// Exercise installed tools without downloading missing ones. Set
/// ORCHID_REQUIRE_FORMATTERS=1 to require the entire native matrix.
#[tokio::test]
async fn mixed_note_batches_match_individual_cells() {
    let inputs = include_str!("../../../../app/src/lib/fixtures/format.md");
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("Rows.md");
    let tools = crate::run::installed_data_dir()
        .unwrap_or_else(|| dir.path().to_owned())
        .join("formatters");
    let runic = tools.join("julia").join(crate::tool_env::READY).is_file();
    let f = Formatters::new(tools);
    let path = path_env();
    let mut missing = std::collections::BTreeSet::new();
    for block in inputs.split("```").skip(1).step_by(2) {
        let (labels, code) = block.trim_end().split_once('\n').unwrap();
        for label in labels.split_whitespace() {
            let (kind, _) = tool(label).unwrap_or_else(|| panic!("unsupported label {label}"));
            let name = program(label);
            let Some(binary) = find_program(name, &path) else {
                missing.insert(name);
                continue;
            };
            if kind == Tool::Air && !f.0.posit_air(&binary, &path).await {
                missing.insert("Posit Air");
                continue;
            }
            if kind == Tool::Runic && !runic {
                missing.insert("Runic");
                continue;
            }
            let variant = code
                .replace("Counter", "Counter2")
                .replace("outer", "outer2")
                .replace("Summary", "Summary 2")
                .replace("\"id\":1", "\"id\":10");
            assert_ne!(code, variant, "{label}");
            let mut singles = Vec::new();
            for source in [code, &variant] {
                let formatted = f
                    .format(label, source, Some(&file), true, true, &path)
                    .await
                    .unwrap_or_else(|e| panic!("{label}: {e}"))
                    .expect("supported formatter");
                singles.push(Ok(Some(formatted)));
            }
            assert_ne!(singles[0], singles[1], "{label}");
            let count = if matches!(kind, Tool::Deno | Tool::ClangFormat) {
                8
            } else {
                2
            };
            let codes: Vec<_> = [code.to_owned(), variant]
                .into_iter()
                .cycle()
                .take(count)
                .collect();
            let expected: Vec<_> = singles.into_iter().cycle().take(count).collect();
            let cells = f
                .format_cells(label, codes, Some(file.clone()), true, path.clone())
                .await;
            assert_eq!(cells, expected, "note batch for {label}");
        }
    }
    if !missing.is_empty() {
        assert!(
            std::env::var_os("ORCHID_REQUIRE_FORMATTERS").is_none(),
            "missing {missing:?}"
        );
        eprintln!("Skipped missing formatters: {missing:?}");
    }
}

#[tokio::test]
async fn rust_cells_batch_matches_single_cell_formatting() {
    let path = std::env::var_os("PATH").unwrap_or_default();
    if find_program("rustfmt", &path).is_none() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let f = Formatters::new(dir.path().join("formatters"));
    let file = dir.path().join("study.notebook");
    let codes = vec![
        "fn main(){let x=1+2;println!(\"{x}\");}".to_string(),
        "%%error\nfn main(){let x=1;}".to_string(),
        "   \n".to_string(),
        ":dep serde = \"1\"\nlet x=1+2;".to_string(),
        "fn broken( {".to_string(),
        "struct Pair{a:i32,b:i32}".to_string(),
        "%%package p\nfn main(){let x=1;}".to_string(),
        // Errors of each kind; those of no end stop rustfmt partway.
        "let l=match l{Cons(head, __ tail)=>1,};".to_string(),
        "let s=\"never closed;".to_string(),
        "let  y=2;".to_string(),
        "/* never closed".to_string(),
        "foo(];\nlet  z=3;".to_string(),
        "}\nmod nope;\nfn b(){".to_string(),
        "mod nope;\nlet  a=1;".to_string(),
        "let x='abc;\nlet y=0b12;".to_string(),
        format!(
            "let  s=\"{}\";   \n/* a   \n b */ let t=1;",
            "a".repeat(120)
        ),
        "struct Q{a:i32}".to_string(),
    ];
    let mut expected = Vec::new();
    for code in &codes {
        expected.push(f.format("rust", code, Some(&file), true, true, &path).await);
    }
    let got = f.format_cells("rust", codes, Some(file), true, path).await;
    assert_eq!(got, expected);
}

#[tokio::test]
async fn deno_and_go_batches_format_valid_cells_and_isolate_errors() {
    let path = std::env::var_os("PATH").unwrap_or_default();
    let dir = tempfile::tempdir().unwrap();
    let f = Formatters::new(dir.path().join("formatters"));

    if find_program("deno", &path).is_some() {
        let file = dir.path().join("a.notebook");
        let codes = vec![
            "const x=1+2".to_string(),
            "const broken=".to_string(),
            "function g(a:number){return a*2}".to_string(),
        ];
        let got = f
            .format_cells("typescript", codes, Some(file), true, path.clone())
            .await;
        assert_eq!(got[0], Ok(Some("const x = 1 + 2;".to_string())));
        assert!(
            got[1].is_err(),
            "expected syntax error on broken cell: {:?}",
            got[1]
        );
        assert_eq!(
            got[2],
            Ok(Some(
                "function g(a: number) {\n  return a * 2;\n}".to_string()
            ))
        );
    }

    if find_program("gofmt", &path).is_some() {
        let file = dir.path().join("g.notebook");
        let codes = vec![
            "package main\nfunc main(){x:=1+2;_=x}".to_string(),
            "package main\nfunc broken( {".to_string(),
            "package main\nfunc f(a int)int{return a+1}".to_string(),
        ];
        let got = f.format_cells("go", codes, Some(file), true, path).await;
        assert_eq!(
            got[0],
            Ok(Some(
                "package main\n\nfunc main() { x := 1 + 2; _ = x }".to_string()
            ))
        );
        assert!(
            got[1].is_err(),
            "expected syntax error on broken Go cell: {:?}",
            got[1]
        );
        assert_eq!(
            got[2],
            Ok(Some(
                "package main\n\nfunc f(a int) int { return a + 1 }".to_string()
            ))
        );
    }
}

/// Many cells go to Ruff as files, not one by one to its server: the same,
/// their errors too.
#[tokio::test]
async fn python_cells_as_files_match_single_cell_formatting() {
    let (dir, f) = formatters();
    let path = path_env();
    if find_program("ruff", &path).is_none() {
        return;
    }
    let folder = dir.path().join("a \"b\", # c");
    std::fs::create_dir(&folder).unwrap();
    std::fs::write(folder.join("z_local.py"), "").unwrap();
    let file = folder.join("study.notebook");
    let kinds = [
        "x=[1,2,3,]",
        "import z_local\nimport os,sys\nimport a_external\ndef f():\n  return 1\nf( )",
        "for x in range(3:\n    print( x )",
        "import os\nx = = 2",
        "s = 'é' + + ]",
        "%timeit  sum( [1,2] )",
        "%%writefile m.py\nimport sys\nimport os\ny=2",
        "%%writefile m.py\n\n\ny = (",
        "  \n",
        "# only a comment",
        "x = 'never closed",
        "def g():\n    \"\"\"D.\n\n    >>> f( 1,2 )\n    \"\"\"\n",
    ];
    let codes: Vec<String> = (0..kinds.len() * 6)
        .map(|n| kinds[n % kinds.len()].to_string())
        .collect();
    let mut expected = Vec::new();
    for code in &kinds {
        let one = f.format_cells(
            "python",
            vec![code.to_string()],
            Some(file.clone()),
            true,
            path.clone(),
        );
        expected.extend(one.await);
    }
    let got = f
        .format_cells("python", codes, Some(file), true, path)
        .await;
    for (n, cell) in got.iter().enumerate() {
        assert_eq!(
            cell,
            &expected[n % kinds.len()],
            "{}",
            kinds[n % kinds.len()]
        );
    }
}

/// One cell a tool can't take holds none of the others back, and every cell
/// comes out as it does on its own.
#[tokio::test]
async fn batches_with_odd_cells_match_single_cell_formatting() {
    let (dir, f) = formatters();
    let path = path_env();
    let file = dir.path().join("n.md");
    for (language, codes) in [
        (
            "go",
            vec![
                "import \"fmt\"\nfunc  f(){\nfmt.Println( `a\n  b` )\n}",
                "// c\nvar  x=1\n\n",
                "x:=1\nif x==1{\ny( )\n}",
                "package  main\nfunc  g(){}",
                "  type T struct{a int;bb string}",
                "func (",
                "type  U struct{\na int\nbbb string // d\n}\n",
                "//go:build a&&b",
                "// A\n//\n// B\nfunc  h(){}",
                "\n\nvar  y=`package p`\n\n",
                "x:=1\nx x",
            ],
        ),
        (
            "c",
            vec![
                "int  a=1;",
                "}\nint f( {",
                "// last\n#define X 1\n#define YY 2",
                "f( a*b );",
                "int g(){return 1;}\n",
            ],
        ),
        (
            "r",
            vec!["x=1", "f <- function( {", "y=c(1,2)\n", "z<-3; w<-4"],
        ),
        (
            "css",
            vec!["a{color:red}", "a { color: red", ".b{margin:0}\n"],
        ),
    ] {
        if find_program(program(language), &path).is_none() {
            continue;
        }
        let mut expected = Vec::new();
        for code in &codes {
            expected.push(
                f.format(language, code, Some(&file), true, true, &path)
                    .await,
            );
        }
        let codes = codes.into_iter().map(String::from).collect();
        let got = f
            .format_cells(language, codes, Some(file.clone()), true, path.clone())
            .await;
        assert_eq!(got, expected, "{language}");
    }
}

/// Cells gofmt, clang-format and Deno each spoiled a little more every time.
#[tokio::test]
async fn odd_cells_come_out_whole_and_stay_put() {
    let (_dir, f) = formatters();
    for (language, code, want) in [
        ("go", "//go:build a && !b", "//go:build a && !b"),
        (
            "go",
            "type  T int\n//go:build a\n",
            "type T int\n\n//go:build a\n",
        ),
        ("go", "//go:build a\nx:=1", "//go:build a\nx := 1"),
        (
            "go",
            "// A\n//\n// B\nfunc  f(){}",
            "// A\n//\n// B\nfunc f() {}",
        ),
        (
            "go",
            "// c\npackage  main\nvar  x=1",
            "// c\npackage main\n\nvar x = 1",
        ),
        (
            "go",
            "func put16(x int) int { return x }\nfunc put8(x int) int { return x }",
            "func put16(x int) int { return x }\n\nfunc put8(x int) int { return x }",
        ),
        (
            "go",
            "x := 1 // a\nif x == 1 { // bb\n\ty()\n}",
            "x := 1 // a\n\nif x == 1 { // bb\n\ty()\n}",
        ),
        (
            "c",
            "#define A 1\n    /* one\n       two */\n#define B 2",
            "#define A 1\n/* one\n   two */\n#define B 2",
        ),
        (
            "sql",
            "$$ select 1\n\n\n\nselect 2\n",
            "$$ select 1\n\n\n\nselect 2\n",
        ),
        ("julia", "?sin", "?sin"),
        ("julia", "]add  X", "]add  X"),
    ] {
        let Some(out) = cell(&f, language, code).await else {
            continue;
        };
        assert_eq!(out, want, "{language}");
        assert_eq!(cell(&f, language, &out).await.unwrap(), want, "{language}");
    }
}

/// The line an error names is the cell's own, whatever the cell was put in.
#[tokio::test]
async fn go_errors_name_the_cells_line() {
    let (_dir, f) = formatters();
    if find_program("gofmt", &path_env()).is_none() {
        return;
    }
    for (code, line) in [
        ("var x = 1\nfunc f() {\n\ty = = 2\n}", 3),
        ("\n\nfunc f() {\n\ty = = 2\n}", 4),
        ("x := 1\ny = = 2", 2),
        ("\nx := 1\ny = = 2", 3),
        ("package p\n\nvar = 2", 3),
    ] {
        let why = format_in(&f, "go", code, None, true)
            .await
            .unwrap()
            .unwrap_err();
        assert!(
            why.starts_with(&format!("<standard input>:{line}:")),
            "{why}"
        );
    }
}

#[tokio::test]
async fn yaml_errors_name_their_line() {
    let (_dir, f) = formatters();
    for (code, want) in [
        ("b: [1, }", "cell:1:4: invalid YAML"),
        ("a: 1\nb: [1, }", "cell:2:4: invalid YAML"),
        ("a: 1\nc: \"x", "cell:2:6: expected `\"`"),
    ] {
        if let Some(out) = format_in(&f, "yaml", code, None, true).await {
            assert_eq!(out, Err(format!("Failed to parse {want}")));
        }
    }
}

/// A formatter that loses code changes nothing, for one cell or many.
#[cfg(unix)]
#[tokio::test]
async fn code_a_formatter_spoils_is_left_as_it_was() {
    let (dir, f) = formatters();
    let bin = dir.path().join("bin");
    std::fs::create_dir(&bin).unwrap();
    script(
        &bin,
        "gofmt",
        r#"if [ "$1" = -w ]; then
  shift
  for file; do grep -v lost "$file" > "$file.new"; mv "$file.new" "$file"; done
else
  grep -v lost
fi"#,
    );
    let path = std::env::join_paths([bin.as_path(), "/usr/bin".as_ref(), "/bin".as_ref()]).unwrap();
    let spoiled = Err(guard::SPOILED.to_string());
    let bad = "var a = 1\nvar lost = 2";
    let one = f.format("go", bad, None, true, true, &path).await;
    assert_eq!(one, spoiled);
    let codes = vec![bad.to_string(), "var b = 1".into()];
    let many = f
        .format_cells("go", codes.clone(), None, true, path.clone())
        .await;
    assert_eq!(many, [spoiled.clone(), Ok(Some("var b = 1".into()))]);
    let blocks = codes.into_iter().map(|code| ("go".into(), code)).collect();
    let each = f.format_each(blocks, None, true, path).await;
    assert_eq!(each, [spoiled, Ok(Some("var b = 1".into()))]);
}
