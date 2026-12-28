//! Between a LaTeX file and its pages, by SyncTeX: each pass writes beside
//! the PDF, in the file's cache folder, which boxes each line of the file
//! made, and TeX Live's `synctex` reads that back either way.

use std::ffi::OsStr;
use std::path::Path;
use std::process::{Command, Stdio};

use super::{Latex, job_name};
use crate::{PageBox, PagePlace, SourcePlace};
use orchid_api::process::find_program;

impl Latex {
    /// Where line `line` (1-based) of `file` shows on the pages last made:
    /// the boxes of the lines of type it made, on the first page it's on.
    /// None before any were, or without `synctex` on `path`.
    pub fn place(&self, file: &Path, line: u32, path: &OsStr) -> Option<PagePlace> {
        let (main, pdf) = self.made(file)?;
        let input = format!("{line}:0:{}", main.display());
        let out = synctex(path, &["view", "-i", &input, "-o", &pdf.to_string_lossy()])?;
        place(&out)
    }

    /// The line of `file` that page `page` (1-based) shows at `(x, y)`,
    /// in points from its top-left corner. None when it's another file's
    /// (an `\input`), or nothing's there.
    pub fn spot(
        &self,
        file: &Path,
        page: u32,
        x: f64,
        y: f64,
        path: &OsStr,
    ) -> Option<SourcePlace> {
        let (main, pdf) = self.made(file)?;
        let output = format!("{page}:{x}:{y}:{}", pdf.display());
        let out = synctex(path, &["edit", "-o", &output])?;
        let (input, line) = spot(&out)?;
        same_file(Path::new(input), &main).then_some(SourcePlace { line, column: None })
    }

    /// The copy of `file` compiled, and the PDF it made, when there is one.
    fn made(&self, file: &Path) -> Option<(std::path::PathBuf, std::path::PathBuf)> {
        let dir = self.out_dir(file);
        let stem = job_name(file);
        let pdf = dir.join(format!("{stem}.pdf"));
        pdf.exists().then(|| (dir.join(format!("{stem}.tex")), pdf))
    }
}

/// What `synctex` printed, run with `args`; None when it isn't installed or failed.
fn synctex(path: &OsStr, args: &[&str]) -> Option<String> {
    let program = find_program("synctex", path)?;
    let out = Command::new(program)
        .args(args)
        .env("PATH", path)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    out.status
        .success()
        .then(|| String::from_utf8_lossy(&out.stdout).into_owned())
}

/// The small box marking a point record: its size, and how far its top
/// sits above the point.
const MARK_WIDTH: f64 = 24.0;
const MARK_HEIGHT: f64 = 12.0;
const MARK_RISE: f64 = 10.0;

/// The boxes `synctex view` found (`out`), on the first page it named.
/// Each record is a box by its bottom-left corner (`h`, `v`), width and
/// height; one with no size is a point (`x`, `y`), marked by a small box.
fn place(out: &str) -> Option<PagePlace> {
    let mut records: Vec<(u32, PageBox)> = Vec::new();
    let mut page = None;
    let mut fields = [None::<f64>; 6]; // h v W H x y
    let mut flush = |page: Option<u32>, fields: &mut [Option<f64>; 6]| {
        let found = page.zip(record_box(*fields));
        *fields = [None; 6];
        if let Some(record) = found
            && !records.contains(&record)
        {
            records.push(record);
        }
    };
    for line in out.lines() {
        let Some((key, value)) = line.split_once(':') else {
            continue;
        };
        let number = value.trim().parse::<f64>().ok();
        match key {
            "Output" => {
                flush(page, &mut fields);
                page = None;
            }
            "Page" => page = value.trim().parse().ok(),
            "h" => fields[0] = number,
            "v" => fields[1] = number,
            "W" => fields[2] = number,
            "H" => fields[3] = number,
            "x" => fields[4] = number,
            "y" => fields[5] = number,
            _ => {}
        }
    }
    flush(page, &mut fields);
    let first = records.first()?.0;
    Some(PagePlace {
        page: first,
        boxes: records
            .into_iter()
            .filter(|r| r.0 == first)
            .map(|r| r.1)
            .collect(),
    })
}

/// One record's box from its fields (h v W H x y); None without its
/// corner and size.
fn record_box(fields: [Option<f64>; 6]) -> Option<PageBox> {
    let [Some(h), Some(v), Some(width), Some(height), x, y] = fields else {
        return None;
    };
    if width > 0.0 && height > 0.0 {
        return Some(PageBox {
            x: h,
            y: v - height,
            width,
            height,
        });
    }
    let (x, y) = x.zip(y)?;
    Some(PageBox {
        x: x - MARK_WIDTH / 2.0,
        y: y - MARK_RISE,
        width: MARK_WIDTH,
        height: MARK_HEIGHT,
    })
}

/// The file and line `synctex edit` found (`out`).
fn spot(out: &str) -> Option<(&str, u32)> {
    let field = |name: &str| {
        out.lines()
            .find_map(|l| l.strip_prefix(name)?.strip_prefix(':'))
    };
    let line = field("Line")?.trim().parse().ok().filter(|&l| l > 0)?;
    Some((field("Input")?, line))
}

/// Whether `a` and `b` name one file (SyncTeX writes `dir/./name`).
fn same_file(a: &Path, b: &Path) -> bool {
    match (a.canonicalize(), b.canonicalize()) {
        (Ok(a), Ok(b)) => a == b,
        _ => a == b,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn view_output_boxes_on_first_page() {
        let out = "This is SyncTeX command line utility, version 1.5
SyncTeX result begin
Output:/c/a.pdf
Page:1
x:179.15
y:146.71
h:133.76
v:148.65
W:343.71
H:8.85
before:
offset:-1
Output:/c/a.pdf
Page:1
x:170.32
y:158.67
h:133.76
v:160.61
W:343.71
H:8.85
Output:/c/a.pdf
Page:1
x:170.32
y:158.67
h:133.76
v:160.61
W:343.71
H:8.85
Output:/c/a.pdf
Page:2
x:100
y:100
h:100
v:100
W:0
H:0
SyncTeX result end
";
        let found = place(out).unwrap();
        assert_eq!(found.page, 1);
        assert_eq!(found.boxes.len(), 2, "the same box once");
        let first_box = found.boxes[0];
        assert!((first_box.y - (148.65 - 8.85)).abs() < 1e-9);
        assert!((first_box.height - 8.85).abs() < 1e-9);
        assert!(
            place(&out.replace("W:343.71", "W:0").replace("Page:1", "Page:3"))
                .unwrap()
                .boxes[0]
                .width
                == 24.0
        );
        assert!(place("SyncTeX result begin\nSyncTeX result end\n").is_none());
    }

    #[test]
    fn lines_and_pages_round_trip_via_tex() {
        let path = std::env::var_os("PATH").unwrap_or_default();
        let path = std::env::join_paths(
            std::env::split_paths(&path).chain(orchid_api::process::tex_dirs()),
        )
        .unwrap();
        // Only where TeX is installed.
        if find_program("pdflatex", &path).is_none() || find_program("synctex", &path).is_none() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("my doc.tex");
        let latex = Latex::new(dir.path().join("cache"));
        assert!(
            latex.place(&file, 3, &path).is_none(),
            "nothing before a compile"
        );
        let text = r"\documentclass{article}
\begin{document}
Hello
\newpage
Second page.
\end{document}
";
        // The second compile runs in a TeX started ahead, past the preamble:
        // its lines are the file's all the same.
        for text in [text.to_string(), text.replace("Hello", "Hello there")] {
            let out = latex.typeset(&file, text, &[], &path).unwrap();
            assert_eq!(out.pages.map(|p| p.len()), Some(2), "{:?}", out.errors);
            let first = latex.place(&file, 3, &path).unwrap();
            assert_eq!(first.page, 1);
            let second = latex.place(&file, 5, &path).unwrap();
            assert_eq!(second.page, 2);
            let line_box = second.boxes[0];
            let (x, y) = (line_box.x + 10.0, line_box.y + line_box.height / 2.0);
            assert!(
                line_box.width > 0.0 && line_box.height > 0.0 && line_box.y > 50.0,
                "{line_box:?}"
            );
            let spot = latex.spot(&file, 2, x, y, &path);
            assert_eq!(
                spot,
                Some(SourcePlace {
                    line: 5,
                    column: None
                })
            );
        }
    }

    #[test]
    fn edit_output_gives_the_file_and_line() {
        let out = "SyncTeX result begin
Output:/c/a.pdf
Input:/c/./a.tex
Line:5
Column:-1
SyncTeX result end
";
        assert_eq!(spot(out), Some(("/c/./a.tex", 5)));
        assert_eq!(spot(&out.replace("Line:5", "Line:0")), None);
    }
}
