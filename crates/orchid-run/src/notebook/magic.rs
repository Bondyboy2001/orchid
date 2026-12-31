use super::{CellOutput, CellStatus, label};
use std::io::Write;
use std::path::{Component, Path, PathBuf};

pub(super) enum Magic<'a> {
    Error {
        want: &'a str,
        body: &'a str,
    },
    Write {
        args: &'a str,
        title: &'a str,
        body: &'a str,
    },
    /// A Cargo package (see `rust_package`).
    Package {
        args: &'a str,
        body: &'a str,
    },
}

pub(super) fn parse(code: &str, python: bool) -> Option<Magic<'_>> {
    let mut rest = code;
    let mut title = "";
    while !rest.is_empty() {
        let (line, body) = rest.split_once('\n').unwrap_or((rest, ""));
        rest = body;
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with('#') || (!python && (line.starts_with("//") || line.starts_with("--")))
        {
            if title.is_empty() {
                title = line.trim_start_matches(['/', '#', '-']);
            }
            continue;
        }
        let (name, args) = line.split_once(char::is_whitespace).unwrap_or((line, ""));
        let args = args.trim();
        return match name {
            "%%error" => Some(Magic::Error { want: args, body }),
            "%%writefile" => Some(Magic::Write { args, title, body }),
            "%%package" if !python => Some(Magic::Package { args, body }),
            "%%file" if python => Some(Magic::Write { args, title, body }),
            _ => None,
        };
    }
    None
}

pub(crate) fn has_magic(code: &str) -> bool {
    parse(code, false).is_some()
}

/// Cleanup must only consider a directive at the head of a cell. A string
/// literal or a file's contents can themselves contain a writefile line.
pub(super) fn obsolete_file(language: &str, code: &str, kept: &[String]) -> Option<PathBuf> {
    let written = |code: &str| {
        let Magic::Write { args, title, .. } = parse(code, language == "python")? else {
            return None;
        };
        target(language, args, title).ok()
    };
    let (path, append) = written(code)?;
    if append
        || kept
            .iter()
            .filter_map(|c| written(c))
            .any(|(other, _)| other == path)
    {
        return None;
    }
    Some(path)
}

fn target(language: &str, args: &str, title: &str) -> Result<(PathBuf, bool), String> {
    let (append, name) = match args.split_once(char::is_whitespace).unwrap_or((args, "")) {
        ("-a" | "--append", name) => (true, name.trim()),
        _ => (false, args),
    };
    let inferred;
    let name = if name.is_empty() {
        inferred = label::module_name(title);
        inferred.as_str()
    } else {
        name
    };
    let name = if name.starts_with(['\'', '"']) {
        name[1..]
            .strip_suffix(&name[..1])
            .ok_or("Unclosed quote in filename")?
    } else {
        if name.starts_with('-') || name.contains(char::is_whitespace) {
            return Err("Use %%writefile [-a] filename (quote names with spaces)".into());
        }
        name
    };
    let mut path = PathBuf::from(name);
    if path.file_name().is_none()
        || !path
            .components()
            .all(|c| matches!(c, Component::Normal(_) | Component::CurDir))
    {
        return Err("Give %%writefile a filename inside the working folder".into());
    }
    if path.extension().is_none()
        && let Some(l) = crate::languages::by_id(language)
    {
        path.set_extension(l.ext);
    }
    Ok((path, append))
}

pub(super) fn write(
    work: &Path,
    language: &str,
    args: &str,
    title: &str,
    body: &str,
) -> Result<String, String> {
    let (name, append) = target(language, args, title)?;
    let dest = work.join(&name);
    let parent = dest.parent().unwrap();
    let io = |e: std::io::Error| format!("{}: {e}", name.display());
    if !parent
        .canonicalize()
        .map_err(io)?
        .starts_with(work.canonicalize().map_err(io)?)
        || dest.is_symlink()
    {
        return Err(format!(
            "{} points outside the working folder or is a link",
            name.display()
        ));
    }
    let exists = dest.exists();
    let action = if append {
        "Appending to"
    } else if exists {
        "Overwriting"
    } else {
        "Writing"
    };
    let mut temp = tempfile::NamedTempFile::new_in(parent).map_err(io)?;
    if append && exists {
        let mut source = std::fs::File::open(&dest).map_err(io)?;
        std::io::copy(&mut source, &mut temp).map_err(io)?;
    }
    temp.write_all(body.as_bytes()).map_err(io)?;
    temp.persist(&dest).map_err(|e| io(e.error))?;
    Ok(format!("{action} {}", name.display()))
}

pub(super) fn result(
    message: Result<String, String>,
    out: &dyn Fn(CellOutput) -> bool,
) -> CellStatus {
    match message {
        Ok(text) => {
            out(CellOutput::Stream {
                stderr: false,
                text: format!("{text}\n"),
                lines: None,
                tail: None,
            });
            CellStatus::Ok
        }
        Err(message) => {
            out(CellOutput::Error {
                name: "UsageError".into(),
                message,
                traceback: vec![],
                parts: None,
            });
            CellStatus::Error
        }
    }
}

#[derive(Default)]
pub(super) struct Capture {
    error: Option<(String, String)>,
    stderr: String,
}

/// A Rust panic's first line on stderr (`thread 'main' panicked at src/lib.rs:2:5:`).
pub(super) fn is_panic_line(line: &str) -> bool {
    line.starts_with("thread '") && line.contains(" panicked at ")
}

impl Capture {
    pub fn record(&mut self, output: CellOutput, out: &dyn Fn(CellOutput) -> bool) -> bool {
        match output {
            CellOutput::Error { name, message, .. } => {
                self.error = Some((name, message));
            }
            CellOutput::Stream {
                stderr: true, text, ..
            } => self.stderr.push_str(&text),
            other => return out(other),
        }
        true
    }

    pub fn finish(
        self,
        language: &str,
        want: &str,
        status: CellStatus,
        out: &dyn Fn(CellOutput) -> bool,
    ) -> CellStatus {
        if !matches!(status, CellStatus::Ok | CellStatus::Error) {
            return status;
        }
        // Evcxr reports a panic as a successful reply with a stderr backtrace.
        let mut lines = self.stderr.lines();
        let panic = language == "rust" && lines.any(is_panic_line);
        let (kind, message) = if panic {
            (
                "panic".to_string(),
                lines.next().unwrap_or_default().to_string(),
            )
        } else if status == CellStatus::Error {
            self.error.unwrap_or_else(|| {
                let detail = self
                    .stderr
                    .lines()
                    .map(str::trim)
                    .find(|line| !line.is_empty())
                    .unwrap_or_default();
                ("Error".into(), detail.to_owned())
            })
        } else {
            let expected = if want.is_empty() { "an error" } else { want };
            return result(
                Err(format!("expected {expected}, but the cell ran without one")),
                out,
            );
        };
        let line = message.lines().next().unwrap_or_default();
        let said = super::output::error_summary(&kind, line);
        result(
            if want.is_empty() || want == kind {
                Ok(said)
            } else {
                Err(format!("expected {want}, got {said}"))
            },
            out,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rust_diagnostic_keeps_its_own_error_label() {
        let diagnostic = "error[E0499]: cannot borrow twice";
        let capture = Capture {
            stderr: format!("{diagnostic}\n  --> main.rs:6:3"),
            ..Capture::default()
        };
        let status = capture.finish("rust", "", CellStatus::Error, &|output| {
            assert!(matches!(output, CellOutput::Stream { text, .. } if text == format!("{diagnostic}\n")));
            true
        });
        assert_eq!(status, CellStatus::Ok);
    }

    #[test]
    fn a_renamed_writefile_drops_its_old_file_only() {
        let renamed = |was: &str, code: &str| obsolete_file("python", was, &[code.into()]);
        assert_eq!(
            renamed(
                "%%writefile printing_models\nx",
                "%%writefile printing_functions\nx"
            ),
            Some(PathBuf::from("printing_models.py"))
        );
        assert_eq!(
            renamed("%%writefile notes.txt\nx", "%%writefile notes.md\nx"),
            Some(PathBuf::from("notes.txt"))
        );
        // Same file, a bare name and its .py, or no longer a writefile.
        assert!(renamed("%%writefile pizza\nx", "%%writefile pizza\ny").is_none());
        assert!(renamed("%%writefile pizza\nx", "%%writefile pizza.py\nx").is_none());
        assert_eq!(
            renamed("%%writefile pizza\nx", "x"),
            Some(PathBuf::from("pizza.py"))
        );
        // A file appended to holds other cells' text too.
        assert!(renamed("%%writefile -a log.txt\nx", "%%writefile -a other.txt\nx").is_none());
        assert!(renamed("print(1)", "%%writefile pizza\nx").is_none());
    }

    #[test]
    fn only_a_real_header_can_remove_a_file() {
        for code in [
            "x = \"\"\"\n%%writefile important.txt\n\"\"\"",
            "%%writefiled important.txt",
            "// comment\n%%writefile important.txt",
        ] {
            assert_eq!(obsolete_file("python", code, &[]), None);
        }
        let code = "# data\n%%writefile \"two words.txt\"\n%%writefile unrelated.txt";
        assert_eq!(
            obsolete_file("python", code, &[]),
            Some(PathBuf::from("two words.txt"))
        );
        assert_eq!(
            obsolete_file(
                "rust",
                "// Samples\n%%writefile\nx",
                &["%%writefile samples.rs\ny".into()]
            ),
            None
        );
    }
}
