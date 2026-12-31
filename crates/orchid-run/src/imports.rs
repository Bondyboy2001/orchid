//! What a file or cell imports, and what each language's installer calls it.

use std::borrow::Cow;
use std::path::Path;

/// A package a cell imports, by the name it imports it by, and the version
/// it is pinned to, if the import's line ends in a `@version` comment
/// (Python also takes a specifier such as `>=2,<3`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Need {
    pub name: String,
    pub pin: Option<String>,
}

impl Need {
    /// What `checked` knows it by: a new pin is a new check.
    pub(crate) fn key(&self) -> String {
        match &self.pin {
            Some(pin) => format!("{}@{pin}", self.name),
            None => self.name.clone(),
        }
    }
}

/// What `code` imports; packages the language always has (Julia's Base,
/// R's base, Rust's std) are left out, as are Rust modules it defines and
/// Python modules its `%%writefile` cells write. For Python, `import`/`from`
/// lines inside string literals (docstrings, multiline strings) are ignored
/// using `orchid-cells`'s tree-sitter parser.
pub(crate) fn imports(language: &str, code: &str) -> Vec<Need> {
    let comment = if language == "rust" { "//" } else { "#" };
    let is_python = language == "python";
    let has_quotes = is_python && (code.contains('"') || code.contains('\''));
    // Lazily populated only if a Python cell with quotes yields a candidate import.
    let mut string_ranges: Option<Vec<(usize, usize)>> = None;
    let mut range_idx = 0usize;
    let mut needs: Vec<Need> = Vec::new();
    let mut line_offset = 0usize;
    for line in code.split('\n') {
        let line_start = line_offset;
        line_offset += line.len() + 1;
        let line = line.strip_suffix('\r').unwrap_or(line);
        let (code_part, note) = match line.find(comment) {
            Some(at) => (&line[..at], Some(line[at + comment.len()..].trim())),
            None => (line, None),
        };
        // `import a; import b` and Julia's `using A;` are statements each.
        let mut names: Vec<Cow<str>> = Vec::new();
        let mut stmt_offset = line_start;
        for statement in code_part.split(';') {
            let stmt_start = stmt_offset;
            stmt_offset += statement.len() + 1;
            let found = line_imports(language, statement);
            if found.is_empty() {
                continue;
            }
            if has_quotes {
                let lead = statement.len() - statement.trim_start().len();
                let pos = stmt_start + lead;
                let ranges =
                    string_ranges.get_or_insert_with(|| orchid_cells::python_string_ranges(code));
                if in_string_ranges(ranges, &mut range_idx, pos) {
                    continue;
                }
            }
            names.extend(found.into_iter().filter(|n| is_name(n, language)));
        }
        // A pin names one package, so it needs a line of one import.
        let pin = note
            .and_then(|n| pin_of(language, n))
            .filter(|_| names.len() == 1);
        for name in names {
            match needs.iter_mut().find(|n| n.name == *name) {
                Some(need) => need.pin = need.pin.take().or_else(|| pin.clone()),
                None => needs.push(Need {
                    name: name.to_string(),
                    pin: pin.clone(),
                }),
            }
        }
    }
    let defined = match language {
        "rust" => rust_modules(code),
        "python" => written_modules(code),
        _ => vec![],
    };
    needs.retain(|n| !defined.contains(&n.name.as_str()));
    needs
}

fn in_string_ranges(ranges: &[(usize, usize)], cursor: &mut usize, pos: usize) -> bool {
    while *cursor < ranges.len() && ranges[*cursor].1 <= pos {
        *cursor += 1;
    }
    *cursor < ranges.len() && ranges[*cursor].0 < pos && pos < ranges[*cursor].1
}

/// The modules `%%writefile` (or `%%file`) writes in Python `code`:
/// `pizza.py`, or a bare `pizza` (Orchid's magic adds the `.py`, as
/// magics.py's writefile does). A labelled cell is read after
/// label::magic_first, which names a bare `%%writefile`.
fn written_modules(code: &str) -> Vec<&str> {
    code.lines()
        .filter_map(|line| {
            let mut words = line.split_whitespace();
            match words.next()? {
                "%%writefile" | "%%file" => (),
                _ => return None,
            }
            let name = words.rfind(|w| !w.starts_with('-'))?;
            let file = Path::new(name.trim_matches(['"', '\'']));
            if file.extension().is_some_and(|e| e != "py") {
                return None;
            }
            file.file_stem()?.to_str()
        })
        .collect()
}

/// The pin a comment gives: `@1.26`, or for Python a specifier.
fn pin_of(language: &str, comment: &str) -> Option<String> {
    let word = comment.split_whitespace().next()?;
    if let Some(version) = word.strip_prefix('@') {
        let ok = !version.is_empty()
            && version
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || ".-+*".contains(c));
        return ok.then(|| version.to_string());
    }
    let specifier = language == "python"
        && word.starts_with(['=', '<', '>', '~', '!'])
        && word
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "=<>~!.,*+-".contains(c));
    specifier.then(|| word.to_string())
}

/// The packages one line (its comment cut off) imports.
fn line_imports<'a>(language: &str, line: &'a str) -> Vec<Cow<'a, str>> {
    let trimmed = line.trim_start();
    let mut names = Vec::new();
    match language {
        "python" => {
            if let Some(rest) = trimmed.strip_prefix("import ") {
                for item in rest.split(',') {
                    names.push(python_package(item.split_whitespace().next().unwrap_or("")).into());
                }
            } else if let Some(rest) = trimmed.strip_prefix("from ") {
                let module = rest.split_whitespace().next().unwrap_or("");
                // `from . import x` and `from .a import x` are the user's own files.
                if let Some((_, imported)) = rest.split_once(" import ")
                    && !module.starts_with('.')
                {
                    // `from google import genai` names google.genai.
                    let first = imported.trim_start_matches([' ', '(']);
                    let first = first.split([',', ' ', ')']).next().unwrap_or("");
                    let whole = format!("{module}.{first}");
                    let package = python_package(&whole);
                    names.push(if package.len() > module.len() {
                        package.to_string().into()
                    } else {
                        python_package(module).into()
                    });
                }
            } else if trimmed == "%%pytest"
                || trimmed
                    .strip_prefix("%%pytest")
                    .is_some_and(|rest| rest.starts_with(char::is_whitespace))
            {
                names.push("pytest".into());
            }
        }
        "julia" => {
            if let Some(rest) = trimmed
                .strip_prefix("using ")
                .or_else(|| trimmed.strip_prefix("import "))
            {
                // `using A: f, g` names only A; `using A, B` names both.
                for item in rest.split(':').next().unwrap_or("").split(',') {
                    let item = item.trim();
                    if !item.starts_with('.') {
                        names.push(top_level(item.split_whitespace().next().unwrap_or("")).into());
                    }
                }
            }
        }
        "r" => {
            for call in ["library(", "require(", "requireNamespace("] {
                let mut from = 0;
                while let Some(at) = line[from..].find(call) {
                    let start = from + at + call.len();
                    let arg = line[start..].split([',', ')']).next().unwrap_or("");
                    names.push(arg.trim().trim_matches(['"', '\'']).into());
                    from = start;
                }
            }
            // `pkg::f` and `pkg:::f`.
            let mut from = 0;
            while let Some(at) = line[from..].find("::") {
                let end = from + at;
                let start = line[..end]
                    .char_indices()
                    .rfind(|&(_, c)| !(c.is_ascii_alphanumeric() || c == '.'))
                    .map_or(0, |(i, c)| i + c.len_utf8());
                names.push(line[start..end].into());
                from = end + 2;
                while line[from..].starts_with(':') {
                    from += 1;
                }
            }
        }
        "rust" => {
            let rest = trimmed
                .strip_prefix("pub ")
                .unwrap_or(trimmed)
                .strip_prefix("use ")
                .or_else(|| trimmed.strip_prefix("extern crate "));
            if let Some(rest) = rest {
                let rest = rest.trim_start_matches("::");
                let end = rest
                    .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
                    .unwrap_or(rest.len());
                names.push(rest[..end].into());
            }
        }
        _ => {}
    }
    names
}

/// The modules Rust `code` defines, which `use` may name but are no crates.
pub(crate) fn rust_modules(code: &str) -> Vec<&str> {
    code.lines()
        .filter_map(|l| {
            let l = l.trim_start();
            let l = l.strip_prefix("pub ").unwrap_or(l);
            let rest = l.strip_prefix("mod ")?;
            Some(
                rest.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
                    .next()
                    .unwrap_or(""),
            )
        })
        .collect()
}

/// The module a Python import is installed by: its top level, or for a
/// namespace package's (`google.cloud.storage`, `azure.identity`) as much
/// of it as names the distribution.
fn python_package(module: &str) -> &str {
    let parts: Vec<&str> = module.split('.').collect();
    let levels = match parts.as_slice() {
        ["google", "cloud", _, ..] => 3,
        [
            "azure",
            "storage" | "mgmt" | "ai" | "keyvault" | "monitor",
            _,
            ..,
        ] => 3,
        ["google" | "azure", _, ..] => 2,
        _ => 1,
    };
    let end = parts[..levels].iter().map(|p| p.len()).sum::<usize>() + levels - 1;
    &module[..end]
}

/// Common Python standard library modules: always present in every Python
/// interpreter, so skipping them avoids an unnecessary `missing_query` kernel
/// round-trip before the first cell that imports them.
pub(crate) fn is_python_stdlib(name: &str) -> bool {
    matches!(
        name,
        "__future__"
            | "abc"
            | "argparse"
            | "array"
            | "ast"
            | "asyncio"
            | "base64"
            | "bisect"
            | "builtins"
            | "bz2"
            | "calendar"
            | "cmath"
            | "codecs"
            | "collections"
            | "concurrent"
            | "contextlib"
            | "copy"
            | "cProfile"
            | "csv"
            | "ctypes"
            | "dataclasses"
            | "datetime"
            | "decimal"
            | "difflib"
            | "dis"
            | "doctest"
            | "email"
            | "enum"
            | "errno"
            | "fnmatch"
            | "fractions"
            | "functools"
            | "gc"
            | "gettext"
            | "glob"
            | "graphlib"
            | "gzip"
            | "hashlib"
            | "heapq"
            | "html"
            | "http"
            | "importlib"
            | "inspect"
            | "io"
            | "ipaddress"
            | "itertools"
            | "json"
            | "linecache"
            | "locale"
            | "logging"
            | "lzma"
            | "math"
            | "mimetypes"
            | "mmap"
            | "multiprocessing"
            | "numbers"
            | "operator"
            | "os"
            | "pathlib"
            | "pdb"
            | "pickle"
            | "platform"
            | "pprint"
            | "queue"
            | "random"
            | "re"
            | "sched"
            | "secrets"
            | "select"
            | "selectors"
            | "shutil"
            | "signal"
            | "site"
            | "socket"
            | "sqlite3"
            | "ssl"
            | "stat"
            | "statistics"
            | "string"
            | "struct"
            | "subprocess"
            | "sys"
            | "sysconfig"
            | "tarfile"
            | "tempfile"
            | "textwrap"
            | "threading"
            | "time"
            | "timeit"
            | "tokenize"
            | "tomllib"
            | "traceback"
            | "types"
            | "typing"
            | "unicodedata"
            | "unittest"
            | "urllib"
            | "uuid"
            | "venv"
            | "warnings"
            | "weakref"
            | "xml"
            | "zipfile"
            | "zoneinfo"
    )
}

fn is_name(name: &str, language: &str) -> bool {
    let starts = name
        .chars()
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_');
    let ok = starts
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || (language != "julia" && c == '.'));
    ok && match language {
        "julia" => !matches!(name, "Base" | "Core" | "Main"),
        "r" => !R_BASE.contains(&name),
        // Crates are snake_case; a capitalised name is a type or variant.
        "rust" => {
            name.starts_with(|c: char| c.is_ascii_lowercase())
                && !matches!(
                    name,
                    "std" | "core" | "alloc" | "crate" | "self" | "super" | "proc_macro" | "test"
                )
        }
        _ => true,
    }
}

/// A Python pin as pip takes it: `@1.26` means any 1.26.x.
pub(crate) fn python_specifier(pin: &str) -> String {
    if pin.starts_with(['=', '<', '>', '~', '!']) {
        pin.to_string()
    } else if pin.contains('*') || pin.matches('.').count() >= 2 {
        format!("=={pin}")
    } else {
        format!("=={pin}.*")
    }
}

/// The name pip installs a Python module under, where it isn't the same.
pub(crate) fn pip_name(module: &str) -> Cow<'_, str> {
    match module {
        "google.protobuf" => return "protobuf".into(),
        "google.oauth2" => return "google-auth".into(),
        _ if module.starts_with("google.") || module.starts_with("azure.") => {
            return module.replace(['.', '_'], "-").into();
        }
        _ => {}
    }
    match module {
        "cv2" => "opencv-python",
        "sklearn" => "scikit-learn",
        "skimage" => "scikit-image",
        "PIL" => "pillow",
        "yaml" => "pyyaml",
        "bs4" => "beautifulsoup4",
        "dateutil" => "python-dateutil",
        "dotenv" => "python-dotenv",
        "attr" => "attrs",
        "Crypto" => "pycryptodome",
        "serial" => "pyserial",
        "usb" => "pyusb",
        "docx" => "python-docx",
        "pptx" => "python-pptx",
        "fitz" => "pymupdf",
        "jwt" => "pyjwt",
        "OpenSSL" => "pyopenssl",
        "mpl_toolkits" => "matplotlib",
        "zmq" => "pyzmq",
        "umap" => "umap-learn",
        "git" => "gitpython",
        "faiss" => "faiss-cpu",
        "Levenshtein" => "levenshtein",
        "sentence_transformers" => "sentence-transformers",
        "google" => "protobuf",
        _ => module,
    }
    .into()
}

/// R packages that ship with R itself.
const R_BASE: &[&str] = &[
    "base",
    "compiler",
    "datasets",
    "grDevices",
    "graphics",
    "grid",
    "methods",
    "parallel",
    "splines",
    "stats",
    "stats4",
    "tcltk",
    "tools",
    "utils",
];

pub(crate) fn top_level(module: &str) -> &str {
    module.split('.').next().unwrap_or(module)
}

/// A need as pip takes it: `pygame`, `pillow==10.*` for `PIL # @10`.
pub(crate) fn pip_spec(need: &Need) -> String {
    format!(
        "{}{}",
        pip_name(&need.name),
        need.pin
            .as_deref()
            .map(python_specifier)
            .unwrap_or_default()
    )
}

/// Well-known non-standard C/C++ `#include <...>` headers mapped to a
/// pkg-config package or linker flag.
fn c_header_library(header: &str) -> Option<&'static str> {
    if header.starts_with("SDL2/") || header == "SDL.h" {
        return Some("sdl2");
    }
    if header.starts_with("SDL3/") {
        return Some("sdl3");
    }
    if header.starts_with("GLFW/") {
        return Some("glfw3");
    }
    if header.starts_with("OpenGL/") || header.starts_with("GL/") {
        return Some(if cfg!(target_os = "macos") {
            "-framework OpenGL"
        } else {
            "gl"
        });
    }
    if header.starts_with("curl/") {
        return Some("libcurl");
    }
    if header.starts_with("openssl/") {
        return Some("openssl");
    }
    if header.starts_with("Eigen/") {
        return Some("eigen3");
    }
    if header.starts_with("opencv2/") {
        return Some("opencv4");
    }
    if header.starts_with("fmt/") {
        return Some("fmt");
    }
    if header.starts_with("nlohmann/") {
        return Some("nlohmann_json");
    }
    if header.starts_with("gsl/") {
        return Some("gsl");
    }
    match header {
        "sqlite3.h" => Some("sqlite3"),
        "zlib.h" => Some("zlib"),
        "raylib.h" => Some("raylib"),
        "pthread.h" => Some("-lpthread"),
        "png.h" => Some("libpng"),
        "jpeglib.h" => Some("libjpeg"),
        "gmp.h" | "gmpxx.h" => Some("gmp"),
        _ => None,
    }
}

pub(crate) fn c_libraries(code: &str) -> Vec<String> {
    let mut libs = Vec::new();
    for line in code.lines() {
        let trimmed = line.trim_start();
        let Some(rest) = trimmed.strip_prefix("#include") else {
            continue;
        };
        let rest = rest.trim_start();
        let Some(rest) = rest.strip_prefix('<') else {
            continue;
        };
        let Some(header) = rest.split('>').next() else {
            continue;
        };
        if let Some(lib) = c_header_library(header.trim())
            && !libs.iter().any(|l| l == lib)
        {
            libs.push(lib.to_owned());
        }
    }
    libs
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(language: &str, code: &str) -> Vec<String> {
        imports(language, code)
            .into_iter()
            .map(|n| n.name)
            .collect()
    }

    fn pins(language: &str, code: &str) -> Vec<(String, Option<String>)> {
        imports(language, code)
            .into_iter()
            .map(|n| (n.name, n.pin))
            .collect()
    }

    #[test]
    fn a_comment_pins_the_one_package_its_line_imports() {
        let pinned = |n: &str, p: &str| (n.to_string(), Some(p.to_string()));
        let free = |n: &str| (n.to_string(), None);
        assert_eq!(
            pins(
                "python",
                "import numpy as np  # @1.26\nimport pandas # >=2,<3\nimport a, b  # @1\nimport os  # just a note\n"
            ),
            [
                pinned("numpy", "1.26"),
                pinned("pandas", ">=2,<3"),
                free("a"),
                free("b"),
                free("os")
            ]
        );
        assert_eq!(
            pins("julia", "using DataFrames  # @1.6\n"),
            [pinned("DataFrames", "1.6")]
        );
        assert_eq!(
            pins("r", "library(ggplot2)  # @3.4.0\n"),
            [pinned("ggplot2", "3.4.0")]
        );
        assert_eq!(
            pins("rust", "use rand::Rng; // @0.8\n"),
            [pinned("rand", "0.8")]
        );
        // Only Python takes specifiers.
        assert_eq!(pins("julia", "using CSV  # >=1\n"), [free("CSV")]);
    }

    #[test]
    fn python_pins_become_pip_specifiers() {
        assert_eq!(python_specifier("1.26"), "==1.26.*");
        assert_eq!(python_specifier("1.26.4"), "==1.26.4");
        assert_eq!(python_specifier(">=2,<3"), ">=2,<3");
    }

    #[test]
    fn rust_imports_are_crates_not_std_types_or_its_own_modules() {
        let code = "use rand::Rng;\nuse std::io;\nextern crate serde_json;\nuse Color::*;\nmod shapes { pub struct Sq; }\nuse shapes::Sq;\npub use ::regex::Regex;\n";
        assert_eq!(names("rust", code), ["rand", "serde_json", "regex"]);
    }

    #[test]
    fn python_imports_are_read_by_their_top_level_name() {
        let code = "import numpy as np, os\nfrom pandas.io import json  # x\nfrom . import local\nfrom .sib import y\n    import scipy.stats\nx = 'import nothing'\n";
        assert_eq!(names("python", code), ["numpy", "os", "pandas", "scipy"]);
        assert_eq!(
            names("python", "%%pytest\ndef test_ok(): assert True\n"),
            ["pytest"]
        );
        assert_eq!(
            names("python", "%%pytest -v\ndef test_ok(): assert True\n"),
            ["pytest"]
        );
        assert_eq!(
            names(
                "python",
                &crate::notebook::magic_first(
                    "%%error %%pytest -v\ndef test_fail(): assert False\n"
                )
            ),
            ["pytest"]
        );
    }

    #[test]
    fn python_imports_inside_multiline_strings_are_ignored() {
        let code = "doc = \"\"\"\nimport fake_pkg\nfrom other_fake import x\n%%pytest\n\"\"\"\nimport real_pkg  # @1.2\n";
        assert_eq!(
            imports("python", code),
            vec![Need {
                name: "real_pkg".into(),
                pin: Some("1.2".into()),
            }]
        );
        // Real %%pytest cell with a multiline string containing fake imports.
        let pytest =
            "%%pytest\ns = '''\nimport fake_inside_pytest\n'''\nimport real_inside_pytest\n";
        assert_eq!(names("python", pytest), ["pytest", "real_inside_pytest"]);
    }

    #[test]
    fn julia_imports_name_only_their_modules() {
        let code = "using DataFrames, CSV\nusing LinearAlgebra: norm, dot\nimport Plots.PlotlyJS\nusing .Local\nusing Base.Threads\n";
        assert_eq!(
            names("julia", code),
            ["DataFrames", "CSV", "LinearAlgebra", "Plots"]
        );
    }

    #[test]
    fn r_imports_come_from_library_calls_and_double_colons() {
        let code = "library(ggplot2)\nrequire(\"data.table\")\nx <- dplyr::filter(df)\nbase::print(1)\ny <- stats:::f # library(nope)\n";
        assert_eq!(names("r", code), ["ggplot2", "data.table", "dplyr"]);
    }

    #[test]
    fn modules_a_writefile_cell_writes_are_no_packages() {
        let code = "%%writefile pizza.py\ndef make(): pass\n%%writefile -a sub/shapes\nx = 1\n%%file cars.py\n%%writefile notes.txt\nimport pizza, shapes, cars, notes, numpy\n";
        assert_eq!(names("python", code), ["notes", "numpy"]);
    }

    #[test]
    fn imports_after_a_semicolon_count_too() {
        assert_eq!(
            names("python", "import numpy as np; import pandas as pd\n"),
            ["numpy", "pandas"]
        );
        assert_eq!(
            names("julia", "using Plots;\nusing CSV; using JSON\n"),
            ["Plots", "CSV", "JSON"]
        );
    }

    #[test]
    fn r_double_colons_after_other_scripts_letters_are_read() {
        let code = "x <-\u{a0}dplyr::filter(df)\ncat(\"é::\")\n";
        assert_eq!(names("r", code), ["dplyr"]);
    }

    #[test]
    fn pip_names_cover_the_usual_mismatches() {
        assert_eq!(pip_name("sklearn"), "scikit-learn");
        assert_eq!(pip_name("numpy"), "numpy");
        assert_eq!(pip_name("google.generativeai"), "google-generativeai");
        assert_eq!(pip_name("google.cloud.storage"), "google-cloud-storage");
        assert_eq!(pip_name("google.api_core"), "google-api-core");
        assert_eq!(pip_name("google.protobuf"), "protobuf");
        assert_eq!(pip_name("azure.storage.blob"), "azure-storage-blob");
    }

    #[test]
    fn namespace_packages_are_named_past_their_root() {
        let code = "import google.generativeai as genai\nfrom google import genai\nfrom google.cloud import storage\nfrom azure.identity import DefaultAzureCredential\nimport google.protobuf.message\nimport os.path\n";
        assert_eq!(
            names("python", code),
            [
                "google.generativeai",
                "google.genai",
                "google.cloud.storage",
                "azure.identity",
                "google.protobuf",
                "os"
            ]
        );
    }
}
