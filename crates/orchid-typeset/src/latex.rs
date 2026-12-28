//! LaTeX files (`.tex`): compiled as they're typed with the TeX installed
//! (MacTeX, BasicTeX), to a PDF for the preview beside the editor, as Typst
//! files are (`lib.rs`). Each file compiles in a folder of its own in
//! Orchid's cache, run from the file's folder: `\input`s and images resolve
//! beside it, while the .aux, .log and PDF stay out of the vault. The .aux
//! files are kept between compiles, so most edits take a single pass.
//!
//! Most of a pass is TeX starting: finding its files (~115 ms), loading its
//! format, then the preamble. So a TeX is started ahead of each pass, which
//! does all that and waits on its stdin for the rest of the file; a pass
//! with the same preamble only sends it on.

use std::collections::VecDeque;
use std::ffi::OsStr;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use parking_lot::Mutex;

use crate::cache::SlotCache;
use crate::exec::{LIMIT, spawn, wait};
use crate::{Typeset, TypesetError};
use orchid_api::hash::fnv1a_64_hex;
use orchid_api::process::{find_program, kill_group};

mod sync;

/// TeX passes in one compile at most: references settle in two, a
/// bibliography in three.
const PASSES: usize = 4;
/// What a pass writes for the next to read. Once a pass changes none of
/// them, the pages are final.
const CARRIED: &[&str] = &["aux", "toc", "lof", "lot", "loa", "bbl", "nav", "snm"];
/// Auxiliary lists in `.aux` (`\@writefile{<ext>}`) that only affect a next
/// pass when the corresponding `{stem}.<ext>` file actually exists.
const AUX_LISTS: &[&str] = &["toc", "lof", "lot", "loa"];
/// How many TeXs are kept started ahead. A preamble can take far longer
/// than a pass (0.8 s against 0.2 s with TikZ): edits a pass apart each find
/// one that has had several passes' time to get through it.
const AHEAD: usize = 3;

/// How many of those stay once the typing stops (`Latex::rest`): one, so the
/// next edit still finds a TeX ready. Each waits with its preamble loaded:
/// 43 MB for pdfLaTeX, 112 for LuaLaTeX, 177 for XeLaTeX.
const AT_REST: usize = 1;
/// At most this many errors are shown.
const SHOWN: usize = 20;
/// pdfTeX reads TeX Live's whole font map (pdftex.map, ~5 MB) every pass,
/// ~180 ms of a ~480 ms pass. A file's passes read this one in its folder
/// instead: the lines for the fonts it loaded, kept from a pass that read
/// the whole.
const FONTS: &str = "fonts.map";
/// The preamble a TeX started ahead runs, in its own output folder: with a
/// dot, so no file's stem (`\jobname`) is its name.
const PREAMBLE: &str = "orchid.preamble.tex";
/// Precompiled pdfLaTeX format dumped from the document's preamble + `SKIP`,
/// named after `PREAMBLE` so TeX logs `(preloaded format=orchid.preamble.tex …)`.
const FORMAT_FILE: &str = "orchid.preamble.tex.fmt";
/// What the format was made from: its key, when that began, and the files
/// its preamble read, a line each.
const FORMAT_KEY_FILE: &str = "orchid.preamble.tex.fmt.key";
/// After the preamble it ran: `\documentclass` skips the file's own preamble
/// up to `\begin{document}`, so the file is read from its first line and
/// what TeX says is at the lines it says.
const SKIP: &str = "\\edef\\orchidat{\\catcode64=\\the\\catcode64\\relax}\\catcode64=11
\\def\\orchid@doc{document}
\\long\\def\\documentclass#1\\begin#2{\\def\\orchid@tmp{#2}\\ifx\\orchid@tmp\\orchid@doc
  \\expandafter\\orchid@begin\\else\\expandafter\\documentclass\\fi}
\\def\\orchid@begin{\\begin{document}}
\\orchidat
";

/// Whether `file` is a LaTeX file, previewed here.
pub fn is_latex(file: &Path) -> bool {
    file.extension()
        .and_then(OsStr::to_str)
        .is_some_and(|e| e.eq_ignore_ascii_case("tex") || e.eq_ignore_ascii_case("ltx"))
}

#[derive(Clone)]
pub struct Latex(Arc<Inner>);

/// Maximum number of `.tex` files whose warm TeX processes stay resident.
const MAX_CACHED_JOBS: usize = 2;

struct Inner {
    /// `<app cache>/latex`: a folder per file.
    dir: PathBuf,
    /// Each file compiled, locked on its own, so one compiling holds up no
    /// other. Bounded to `MAX_CACHED_JOBS`.
    jobs: Mutex<SlotCache<Job>>,
}

#[derive(Default)]
struct FmtState {
    /// A format is being dumped on a background thread (one at a time; the
    /// next clean compile starts one for a newer preamble).
    building: bool,
    /// Format key whose `-ini` dump failed (not retried until preamble changes).
    failed: Option<String>,
}

#[derive(Default)]
struct Job {
    /// What the bibliography was last made from.
    bib: Option<u128>,
    /// Why Biber couldn't make it from that, said until it does.
    bib_error: Option<String>,
    /// TeXs started for the next passes, oldest (likeliest ready) first.
    warm: VecDeque<Warm>,
    /// Background precompiled preamble `.fmt` build state.
    fmt_state: Arc<Mutex<FmtState>>,
}

/// A TeX started ahead of a pass, in a folder of its own: its preamble run,
/// it waits on its stdin for the file. It ends when Orchid does, its stdin
/// closing.
struct Warm {
    child: Option<Child>,
    /// Its output folder, one of `AHEAD + 1`: those ahead start while it runs.
    slot: usize,
    out: PathBuf,
    engine: Engine,
    trimmed: bool,
    preamble: String,
    /// The TeX files beside the file as it started (`inputs`).
    inputs: u128,
    /// When it started.
    started: SystemTime,
    /// Whether it began from the precompiled preamble.
    precompiled: bool,
}

/// A pass under way, in its own folder (a TeX started ahead) or the file's.
struct Pass {
    child: Child,
    out: Option<PathBuf>,
}

/// The TeX engine a file is compiled with.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Engine {
    Pdf,
    Xe,
    Lua,
}

impl Engine {
    fn program(self) -> &'static str {
        match self {
            Engine::Pdf => "pdflatex",
            Engine::Xe => "xelatex",
            Engine::Lua => "lualatex",
        }
    }
}

/// The engine `text` asks for: a `% !TEX program = …` line at its top, else
/// XeLaTeX when it loads system fonts (fontspec, which pdfLaTeX can't),
/// else pdfLaTeX.
fn engine(text: &str) -> Engine {
    let named = |name: &str| {
        if name.contains("xe") {
            Some(Engine::Xe)
        } else if name.contains("lua") {
            Some(Engine::Lua)
        } else if name.contains("latex") || name.contains("tex") {
            Some(Engine::Pdf)
        } else {
            None
        }
    };
    let top = text
        .lines()
        .map(str::trim)
        .take_while(|l| l.is_empty() || l.starts_with('%'));
    for line in top {
        let line = line.to_ascii_lowercase();
        if line.contains("!tex")
            && let Some((key, value)) = line.split_once('=')
            && key.contains("program")
            && let Some(engine) = named(value.trim())
        {
            return engine;
        }
    }
    let preamble = text.split("\\begin{document}").next().unwrap_or_default();
    let system_fonts = preamble
        .lines()
        .filter(|l| !l.trim_start().starts_with('%'))
        .any(|l| {
            l.contains("fontspec") || l.contains("unicode-math") || l.contains("\\setmainfont")
        });
    if system_fonts {
        Engine::Xe
    } else {
        Engine::Pdf
    }
}

impl Latex {
    pub fn new(dir: PathBuf) -> Latex {
        Latex(Arc::new(Inner {
            dir,
            jobs: Mutex::new(SlotCache::new(MAX_CACHED_JOBS)),
        }))
    }

    /// Compile `text` as the LaTeX file at `file` (absolute), finding TeX on
    /// `path`. No PDF comes when its pages' keys are `have`. Blocks: run it
    /// off the runtime.
    pub fn typeset(
        &self,
        file: &Path,
        text: String,
        have: &[String],
        path: &OsStr,
    ) -> Result<Typeset, String> {
        let folder = file.parent().ok_or("A LaTeX file needs a folder")?;
        // Nothing to typeset: TeX would only abort ("Emergency stop").
        if text.lines().all(|l| code_of(l).trim().is_empty()) {
            return Ok(Typeset {
                pages: Some(Vec::new()),
                pdf: None,
                errors: Vec::new(),
            });
        }
        let (slot, evicted) = self.0.jobs.lock().get_or_insert_with(file, Job::default);
        drop(evicted);
        let ticket = slot.next_ticket();
        let mut job = slot.value.lock();
        if !slot.is_current(ticket) {
            return Ok(Typeset::superseded());
        }
        let dir = self.out_dir(file);
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let stem = job_name(file);
        let main = dir.join(format!("{stem}.tex"));
        std::fs::write(&main, &text).map_err(|e| e.to_string())?;
        let written_files = written(&text);
        for name in &written_files {
            if !name.starts_with(&format!("{stem}.")) && *name != FONTS {
                let _ = std::fs::remove_file(dir.join(name));
            }
        }
        let engine = engine(&text);
        let program = engine.program();
        let Some(tex) = find_program(program, path) else {
            return Ok(failed(format!(
                "{program} isn't installed (looked in your shell's PATH)."
            )));
        };

        let pdf_file = dir.join(format!("{stem}.pdf"));
        let deadline = Instant::now() + LIMIT;
        let mut log = String::new();
        let fonts = dir.join(FONTS);
        // TeX can be handed paths in the output folder (the stem is plain).
        let quotable = plain(&main);
        // Whether a pass may read the file's own font map.
        let trimmable = engine == Engine::Pdf && quotable;
        let preamble_text = preamble(&text).filter(|_| quotable);
        let inputs_hash = inputs(folder, file);
        let fmt_key = (engine == Engine::Pdf && written_files.is_empty())
            .then_some(preamble_text)
            .flatten()
            .map(|pre| format_key(pre, inputs_hash, &tex));
        let fmt = fmt_key
            .as_deref()
            .filter(|key| format_ready(&dir, key, folder))
            .map(|_| PREAMBLE);
        let ahead = Ahead {
            tex: &tex,
            engine,
            folder,
            path,
            fonts: &fonts,
            dir: &dir,
            stem: &stem,
            preamble: preamble_text,
            inputs: inputs_hash,
            fmt,
        };
        for _ in 0..PASSES {
            if !slot.is_current(ticket) {
                return Ok(Typeset::superseded());
            }
            let before = carried(&dir, &stem);
            log = match tex_pass(&mut job.warm, &ahead, &main, &pdf_file, trimmable, deadline) {
                Ok(log) => log,
                Err(e) => return Ok(failed(e)),
            };
            Warm::top_up(&mut job.warm, &ahead, trimmable && kept(&fonts), None);
            if !pdf_file.exists() {
                break;
            }
            if let Err(e) = bibliography(&mut job, &dir, &stem, folder, path, deadline) {
                return Ok(failed(e));
            }
            if carried(&dir, &stem) == before {
                break;
            }
        }

        let mut errors = errors(&log, &main);
        // After a clean pdfLaTeX compile, dump a precompiled `.fmt` for the
        // preamble in the background so future warm refills and reopens skip
        // re-parsing packages (TikZ, hyperref, amsmath, ...).
        if errors.is_empty()
            && pdf_file.exists()
            && fmt.is_none()
            && let (Some(key), Some(pre)) = (fmt_key, preamble_text)
        {
            maybe_build_format(&job.fmt_state, &ahead, pre, key);
        }
        let Ok(bytes) = std::fs::read(&pdf_file) else {
            let errors = if errors.is_empty() {
                vec![stop(&log)]
            } else {
                errors
            };
            return Ok(Typeset::failed(errors));
        };
        let bytes = Arc::new(bytes);
        let pages = page_keys(Arc::clone(&bytes)).ok_or("LaTeX made a PDF that can't be read")?;
        let pdf = (pages != have).then(|| Arc::try_unwrap(bytes).unwrap_or_else(|a| (*a).clone()));
        // TeX only says the citations are undefined, not why.
        errors.extend(job.bib_error.clone().map(|message| TypesetError {
            message,
            line: None,
        }));
        Ok(Typeset {
            pages: Some(pages),
            pdf,
            errors,
        })
    }

    /// The folder `file` compiles in.
    fn out_dir(&self, file: &Path) -> PathBuf {
        self.0
            .dir
            .join(fnv1a_64_hex(file.as_os_str().as_encoded_bytes()))
    }

    /// Drop what was kept for `file`, once no preview shows it. Its folder
    /// stays: the next preview starts from its .aux files.
    pub fn forget(&self, file: &Path) {
        let removed = self.0.jobs.lock().remove(file);
        drop(removed);
    }

    /// Nothing has compiled for a while: end the TeXs started ahead but
    /// `AT_REST` a file. The next compile starts the others again as it runs.
    pub fn rest(&self) {
        let jobs = self.0.jobs.lock().all();
        for slot in jobs {
            // Locked: it's compiling after all.
            let Some(mut job) = slot.value.try_lock() else {
                continue;
            };
            let kept = job.warm.len().min(AT_REST);
            let ended = job.warm.split_off(kept);
            drop(job);
            drop(ended);
        }
    }

    /// Stop every warm TeX process kept across all files (on app exit).
    pub fn stop_all(&self) {
        let jobs = self.0.jobs.lock().take_all();
        drop(jobs);
    }
}

/// What `file` compiles as: named for it, as `\jobname` has it, minus what
/// TeX won't take.
fn job_name(file: &Path) -> String {
    file.file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || "-_".contains(c) {
                c
            } else {
                '_'
            }
        })
        .collect()
}

/// What a TeX started ahead is started with: a file's, for each of its passes.
struct Ahead<'a> {
    tex: &'a Path,
    engine: Engine,
    folder: &'a Path,
    path: &'a OsStr,
    fonts: &'a Path,
    dir: &'a Path,
    stem: &'a str,
    /// None when no TeX can run it ahead.
    preamble: Option<&'a str>,
    /// The TeX files beside the file (`inputs`).
    inputs: u128,
    /// Precompiled `.fmt` name in `dir` when one matches `preamble` + `inputs`.
    fmt: Option<&'a str>,
}

impl Warm {
    /// Start TeXs ahead till `AHEAD` wait, in folders free of them and of
    /// the pass under way (`running`).
    fn top_up(pool: &mut VecDeque<Warm>, ahead: &Ahead, trimmed: bool, running: Option<usize>) {
        while pool.len() < AHEAD {
            let taken = |n: &usize| Some(*n) == running || pool.iter().any(|w| w.slot == *n);
            let Some(slot) = (0..=AHEAD).find(|n| !taken(n)) else {
                return;
            };
            let Some(warm) = Warm::start(ahead, trimmed, slot) else {
                return;
            };
            pool.push_back(warm);
        }
    }

    /// Start a TeX in the file's output folder `slot`, running its preamble
    /// (with the file's own font map when `trimmed`).
    fn start(ahead: &Ahead, trimmed: bool, slot: usize) -> Option<Warm> {
        let preamble = ahead.preamble?;
        let out = ahead.dir.join(format!("ahead{slot}"));
        let _ = std::fs::remove_dir_all(&out);
        std::fs::create_dir_all(&out).ok()?;
        let mut command = tex_command(ahead.tex, &out, ahead.stem, ahead.folder, ahead.path);
        let map = if trimmed {
            command.env("MKTEXPK", "0");
            font_map(ahead.fonts)
        } else {
            String::new()
        };
        let start = if let Some(fmt) = ahead.fmt {
            apply_fmt(&mut command, ahead.dir, fmt);
            String::new()
        } else {
            let pre = out.join(PREAMBLE);
            std::fs::write(&pre, format!("{preamble}{SKIP}")).ok()?;
            format!("\\input \"{}\"", pre.display())
        };
        command
            .arg(format!("{map}{start}\\input \"/dev/stdin\""))
            .stdin(Stdio::piped());
        let started = SystemTime::now();
        Some(Warm {
            child: Some(spawn(command).ok()?),
            slot,
            out,
            engine: ahead.engine,
            trimmed,
            preamble: preamble.to_string(),
            inputs: ahead.inputs,
            started,
            precompiled: ahead.fmt.is_some(),
        })
    }

    /// Whether the files its preamble has read so far, wherever they are,
    /// are still as it read them.
    fn fresh(&self, ahead: &Ahead) -> bool {
        let fls = self.out.join(format!("{}.fls", ahead.stem));
        unchanged(&recorded(&fls, ahead.folder), self.started)
    }

    /// Send it on to `main`, given what the file's last pass left in `dir`.
    /// None when it has ended (its preamble failed): a pass starts afresh.
    fn go(mut self, dir: &Path, stem: &str, main: &Path) -> Option<Pass> {
        let mut child = self.child.take()?;
        let mut stdin = child.stdin.take()?;
        if !matches!(child.try_wait(), Ok(None)) {
            return None;
        }
        let own = [
            format!("{stem}.tex"),
            format!("{stem}.pdf"),
            format!("{stem}.log"),
            format!("{stem}.fls"),
        ];
        let prefix = format!("{stem}.");
        for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with(&prefix) && !own.contains(&name) {
                std::fs::copy(entry.path(), self.out.join(&name)).ok()?;
            }
        }
        // XeTeX reads the first two characters to tell the encoding, and can't
        // go back to them on a pipe: spaces, which TeX skips.
        stdin
            .write_all(format!("  \\input \"{}\"\n", main.display()).as_bytes())
            .ok()?;
        drop(stdin);
        Some(Pass {
            child,
            out: Some(self.out.clone()),
        })
    }
}

impl Drop for Warm {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            kill_group(child.id() as i32);
            let _ = child.wait();
        }
    }
}

impl Pass {
    /// Wait for it to end, or stop it at `deadline`; what it wrote goes to
    /// `dir`, as if it ran there.
    fn finish(mut self, dir: &Path, deadline: Instant) -> Result<(), String> {
        wait(&mut self.child, deadline)?;
        if let Some(out) = self.out {
            for entry in std::fs::read_dir(&out).into_iter().flatten().flatten() {
                if entry.file_name() != PREAMBLE {
                    let _ = std::fs::rename(entry.path(), dir.join(entry.file_name()));
                }
            }
        }
        Ok(())
    }
}

/// One TeX pass over `main`, passed again with TeX's whole font map when
/// the file's own lacked a font. Returns its log.
fn tex_pass(
    pool: &mut VecDeque<Warm>,
    ahead: &Ahead,
    main: &Path,
    pdf_file: &Path,
    trimmable: bool,
    deadline: Instant,
) -> Result<String, String> {
    let mut trimmed = trimmable && kept(ahead.fonts);
    loop {
        // A pass that makes no PDF mustn't show the last one's.
        let _ = std::fs::remove_file(pdf_file);
        let (pass, running) = start_pass(pool, ahead, main, trimmed)?;
        // The next pass's TeX starts while this one runs, when it
        // will read fonts as this one does: not once a pass with
        // TeX's whole map keeps the file's own.
        if trimmed || !trimmable {
            Warm::top_up(pool, ahead, trimmed, running);
        }
        pass.finish(ahead.dir, deadline)?;

        let log_file = ahead.dir.join(format!("{}.log", ahead.stem));
        let log_bytes = std::fs::read(log_file).unwrap_or_default();
        let log = String::from_utf8_lossy(&log_bytes).into_owned();
        if ahead.engine != Engine::Pdf {
            return Ok(log);
        }
        if !bitmaps(&log) {
            if !trimmed {
                keep_fonts(ahead.dir, ahead.stem, &log, ahead.fonts);
            }
            return Ok(log);
        }
        // A font the map lacked, passed again with the whole; or
        // one only Metafont draws, which the whole map is kept for.
        let _ = std::fs::remove_file(ahead.fonts);
        if !trimmed {
            return Ok(log);
        }
        trimmed = false;
    }
}

/// Start a pass over `main`: in a TeX started ahead that fits, else
/// afresh. With it, the output folder of the TeX started ahead, if any.
fn start_pass(
    pool: &mut VecDeque<Warm>,
    ahead: &Ahead,
    main: &Path,
    trimmed: bool,
) -> Result<(Pass, Option<usize>), String> {
    pool.retain(|w| {
        Some(w.preamble.as_str()) == ahead.preamble
            && w.engine == ahead.engine
            && w.trimmed == trimmed
            && w.inputs == ahead.inputs
            && (!w.precompiled || ahead.fmt.is_some())
            && w.fresh(ahead)
    });
    let warm = pool.pop_front();
    let running = warm.as_ref().map(|w| w.slot);
    if let Some(pass) = warm.and_then(|w| w.go(ahead.dir, ahead.stem, main)) {
        return Ok((pass, running));
    }

    let (dir, stem) = (ahead.dir, ahead.stem);
    let mut command = tex_command(ahead.tex, dir, stem, ahead.folder, ahead.path);
    if let Some(fmt) = ahead.fmt {
        apply_fmt(&mut command, dir, fmt);
    }
    if trimmed {
        let input = format!("{}\\input \"{}\"", font_map(ahead.fonts), main.display());
        command.env("MKTEXPK", "0").arg(input);
    } else if ahead.fmt.is_some() {
        command.arg(format!("\\input \"{}\"", main.display()));
    } else {
        command.arg(main);
    }
    let child = spawn(command)?;
    Ok((Pass { child, out: None }, running))
}

/// TeX, writing to `out`, run from the file's `folder`.
fn tex_command(tex: &Path, out: &Path, stem: &str, folder: &Path, path: &OsStr) -> Command {
    let mut command = Command::new(tex);
    command
        // SyncTeX for jumps between text and pages (`latex/sync.rs`),
        // uncompressed: no slower to write than none.
        .args([
            "-interaction=nonstopmode",
            "-file-line-error",
            "-synctex=-1",
            // The files it reads, for `Warm::fresh` and `keep_fonts`.
            "-recorder",
        ])
        .arg(format!("-output-directory={}", out.display()))
        .arg(format!("-jobname={stem}"))
        .current_dir(folder)
        .env("PATH", path)
        // Messages on one line each, so they read whole.
        .env("max_print_line", "100000")
        .env("error_line", "254")
        .env("half_error_line", "238")
        .stdin(Stdio::null());
    command
}

/// Read the file's own font map in place of TeX's whole one. A font it
/// lacks then fails the pass (`MKTEXPK`), rather than being drawn by Metafont.
fn font_map(fonts: &Path) -> String {
    format!("\\pdfmapfile{{}}\\pdfmapfile{{{}}}", fonts.display())
}

/// Point pdfLaTeX at the precompiled preamble `.fmt` in `dir` via `TEXFORMATS`
/// (a bare format name keeps `-recorder`'s temporary `.fls` path valid).
fn apply_fmt(command: &mut Command, dir: &Path, fmt: &str) {
    let mut formats = std::ffi::OsString::from(dir.as_os_str());
    formats.push(if cfg!(windows) { ";" } else { ":" });
    command
        .env("TEXFORMATS", formats)
        .arg(format!("-fmt={fmt}"));
}

fn format_key(preamble: &str, inputs: u128, tex: &Path) -> String {
    format!(
        "{:032x}",
        typst::utils::hash128(&(preamble, inputs, modified(tex)))
    )
}

/// Whether the format in `dir` was made for `key`, from files that haven't
/// changed since.
fn format_ready(dir: &Path, key: &str, folder: &Path) -> bool {
    let made = std::fs::read_to_string(dir.join(FORMAT_KEY_FILE)).unwrap_or_default();
    let mut lines = made.lines();
    let was = lines.next();
    let Some(began) = lines.next().and_then(|n| n.parse().ok()) else {
        return false;
    };
    let read: Vec<PathBuf> = lines.map(|l| folder.join(l)).collect();
    was == Some(key)
        && dir.join(FORMAT_FILE).is_file()
        && unchanged(&read, UNIX_EPOCH + Duration::from_micros(began))
}

/// The files TeX recorded reading in `fls` (`-recorder`, run from `folder`)
/// before the file sent on its stdin: those its preamble read.
fn recorded(fls: &Path, folder: &Path) -> Vec<PathBuf> {
    let text = std::fs::read(fls).unwrap_or_default();
    let mut read: Vec<PathBuf> = String::from_utf8_lossy(&text)
        .lines()
        .filter_map(|l| l.strip_prefix("INPUT "))
        .take_while(|f| *f != "/dev/stdin")
        .map(|f| folder.join(f))
        .collect();
    read.sort_unstable();
    read.dedup();
    read
}

/// Whether every one of `files` is there and as it was at `since`.
fn unchanged(files: &[PathBuf], since: SystemTime) -> bool {
    files
        .iter()
        .all(|f| changed(f).is_some_and(|when| when <= since))
}

/// When `file` was last written or put in place: a file moved over another
/// keeps the date it was written.
fn changed(file: &Path) -> Option<SystemTime> {
    let meta = std::fs::metadata(file).ok()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt as _;
        let secs = u64::try_from(meta.ctime()).ok()?;
        let nanos = u32::try_from(meta.ctime_nsec()).ok()?;
        Some(UNIX_EPOCH + Duration::new(secs, nanos))
    }
    #[cfg(not(unix))]
    meta.modified().ok()
}

/// Dump `{preamble}{SKIP}\dump` into a `.fmt` file on a background thread so
/// the active compile never blocks. Failures are recorded for `key` and fall
/// back cleanly to running the preamble on each warm start.
fn maybe_build_format(state: &Arc<Mutex<FmtState>>, ahead: &Ahead, preamble: &str, key: String) {
    {
        let mut guard = state.lock();
        if guard.building || guard.failed.as_deref() == Some(&key) {
            return;
        }
        guard.building = true;
    }
    let state = Arc::clone(state);
    let tex = ahead.tex.to_path_buf();
    let folder = ahead.folder.to_path_buf();
    let path = ahead.path.to_os_string();
    let dir = ahead.dir.to_path_buf();
    let source = format!("{preamble}{SKIP}\\dump\n");
    std::thread::spawn(move || {
        for entry in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
            if entry
                .file_name()
                .to_str()
                .is_some_and(|n| n.starts_with("fmt-build-"))
            {
                let _ = std::fs::remove_dir_all(entry.path());
            }
        }
        let build_dir = dir.join(format!("fmt-build-{key}"));
        let ok = (|| -> Option<()> {
            let _ = std::fs::remove_dir_all(&build_dir);
            std::fs::create_dir_all(&build_dir).ok()?;
            let pre_file = build_dir.join("pre.tex");
            std::fs::write(&pre_file, &source).ok()?;
            let began = SystemTime::now().duration_since(UNIX_EPOCH).ok()?;
            let mut command = Command::new(&tex);
            command
                .args(["-ini", "-interaction=nonstopmode", "-recorder"])
                .arg(format!("-output-directory={}", build_dir.display()))
                .arg(format!("-jobname={PREAMBLE}"))
                .arg("&pdflatex")
                .arg(&pre_file)
                .current_dir(&folder)
                .env("PATH", &path)
                .stdin(Stdio::null());
            let mut child = spawn(command).ok()?;
            wait(&mut child, Instant::now() + LIMIT).ok()?;
            let status = child.try_wait().ok().flatten()?;
            if !status.success() {
                return None;
            }
            let built = build_dir.join(FORMAT_FILE);
            if !built.is_file() {
                return None;
            }
            std::fs::rename(&built, dir.join(FORMAT_FILE)).ok()?;
            let mut made = format!("{key}\n{}\n", began.as_micros());
            for file in recorded(&build_dir.join(format!("{PREAMBLE}.fls")), &folder) {
                // (Its own source goes with the build folder.)
                if !file.starts_with(&build_dir) {
                    made.push_str(&format!("{}\n", file.display()));
                }
            }
            orchid_api::fs::write_whole(&dir.join(FORMAT_KEY_FILE), &made).ok()?;
            Some(())
        })()
        .is_some();
        let _ = std::fs::remove_dir_all(&build_dir);
        let mut guard = state.lock();
        guard.building = false;
        if !ok {
            guard.failed = Some(key);
        }
    });
}

/// What `text` has before `\begin{document}`, when a TeX started ahead can
/// run it: whole lines, from `\documentclass` or the `filecontents` blocks
/// before it.
fn preamble(text: &str) -> Option<&str> {
    let mut at = 0;
    let mut class = false;
    let mut verbatim = false;
    for line in text.split_inclusive('\n') {
        let code = code_of(line).trim();
        if verbatim {
            verbatim = !line.trim_start().starts_with("\\end{filecontents");
            at += line.len();
            continue;
        }
        if !class && code.starts_with("\\begin{filecontents") {
            verbatim = !code.contains("\\end{filecontents");
            at += line.len();
            continue;
        }
        if let Some(i) = code.find("\\begin{document}") {
            return (i == 0 && class).then(|| &text[..at]);
        }
        if !class && !code.is_empty() {
            if !code.starts_with("\\documentclass") {
                return None;
            }
            class = true;
        }
        at += line.len();
    }
    None
}

/// The files `text`'s `filecontents` blocks write. LaTeX won't write one
/// that's there, so a pass finding last compile's copy would show old data.
fn written(text: &str) -> Vec<&str> {
    text.match_indices("\\begin{filecontents")
        .filter_map(|(i, _)| {
            let rest = &text[i..];
            let rest = &rest[rest.find('}')? + 1..];
            let rest = match rest.trim_start().strip_prefix('[') {
                Some(options) => &options[options.find(']')? + 1..],
                None => rest,
            };
            let name = rest.trim_start().strip_prefix('{')?;
            let name = name[..name.find('}')?].trim();
            let plain = !name.is_empty() && !name.contains(['/', '\\']) && name != "..";
            plain.then_some(name)
        })
        .collect()
}

/// `line` less its comment.
fn code_of(line: &str) -> &str {
    let bytes = line.as_bytes();
    let end = (0..bytes.len())
        .find(|&i| bytes[i] == b'%' && (i == 0 || bytes[i - 1] != b'\\'))
        .unwrap_or(bytes.len());
    &line[..end]
}

/// The TeX files beside `file`, and when each last changed: a preamble that
/// inputs one ran it as it was.
fn inputs(folder: &Path, file: &Path) -> u128 {
    let mut found: Vec<(PathBuf, Option<std::time::SystemTime>)> = std::fs::read_dir(folder)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p != file
                && p.extension()
                    .and_then(OsStr::to_str)
                    .is_some_and(|e| ["tex", "sty", "cls", "def", "cfg", "clo"].contains(&e))
        })
        .map(|p| {
            let when = modified(&p);
            (p, when)
        })
        .collect();
    found.sort();
    typst::utils::hash128(&found)
}

fn failed(message: String) -> Typeset {
    Typeset::failed(vec![TypesetError {
        message,
        line: None,
    }])
}

/// When `file` last changed; None if it isn't there.
fn modified(file: &Path) -> Option<std::time::SystemTime> {
    std::fs::metadata(file).and_then(|m| m.modified()).ok()
}

/// Whether the font map `keep_fonts` wrote at `fonts` is still what TeX's
/// own holds (no fonts installed since).
fn kept(fonts: &Path) -> bool {
    let Some(made) = modified(fonts) else {
        return false;
    };
    let text = std::fs::read_to_string(fonts).unwrap_or_default();
    text.lines()
        .next()
        .and_then(|l| l.strip_prefix("% "))
        .and_then(|map| modified(Path::new(map)))
        .is_some_and(|changed| changed <= made)
}

/// Write to `fonts` the lines of TeX's font map that the pass just made
/// (with the whole map, `-recorder`) used: those for the fonts it loaded,
/// and for the font files it embedded, which takes in the fonts preloaded
/// in the format too.
fn keep_fonts(dir: &Path, stem: &str, log: &str, fonts: &Path) {
    let fls = std::fs::read_to_string(dir.join(format!("{stem}.fls"))).unwrap_or_default();
    let read: Vec<&Path> = fls
        .lines()
        .filter_map(|l| l.strip_prefix("INPUT "))
        .map(Path::new)
        .collect();
    let Some(map) = read
        .iter()
        .find(|f| f.file_name() == Some(OsStr::new("pdftex.map")))
    else {
        return;
    };
    let Ok(text) = std::fs::read_to_string(map) else {
        return;
    };
    let loaded: std::collections::HashSet<&OsStr> = read
        .iter()
        .filter(|f| f.extension() == Some(OsStr::new("tfm")))
        .filter_map(|f| f.file_stem())
        .collect();
    let embedded: std::collections::HashSet<&OsStr> = log
        .split('<')
        .skip(1)
        .filter_map(|s| Path::new(s.split('>').next()?).file_name())
        .filter(|f| {
            Path::new(f)
                .extension()
                .and_then(OsStr::to_str)
                .is_some_and(|e| ["pfb", "pfa", "otf", "ttf", "ttc"].contains(&e))
        })
        .collect();
    let mut out = format!("% {}\n", map.display());
    for line in text.lines() {
        let mut words = line.split_whitespace();
        let Some(name) = words.next() else {
            continue;
        };
        let used = loaded.contains(OsStr::new(name))
            || words
                .filter_map(|w| w.strip_prefix('<'))
                .map(|w| OsStr::new(w.trim_start_matches(['<', '['])))
                .any(|w| embedded.contains(w));
        if used {
            out.push_str(line);
            out.push('\n');
        }
    }
    let _ = std::fs::write(fonts, out);
}

/// Whether a pass drew a font from a bitmap (or found none to): one with no
/// line in the font map it read.
fn bitmaps(log: &str) -> bool {
    log.contains("pk>")
        || log
            .lines()
            .any(|l| l.starts_with("!pdfTeX error:") && l.contains("not found"))
}

/// Whether TeX takes `file` as it is, in quotes on its command line.
fn plain(file: &Path) -> bool {
    !file
        .to_string_lossy()
        .contains(['"', '{', '}', '%', '#', '\\', '$', '^', '&', '~'])
}

/// What the files a pass hands the next hold.
/// Lines in `.aux` that only feed a list file (`toc`, `lof`, `lot`, `loa`)
/// which does not exist on disk are ignored so editing a heading in a document
/// without `\tableofcontents` doesn't force an unnecessary second TeX pass.
fn carried(dir: &Path, stem: &str) -> u128 {
    let list_exists: [bool; 4] =
        std::array::from_fn(|i| dir.join(format!("{stem}.{}", AUX_LISTS[i])).exists());
    let files: Vec<Option<Vec<u8>>> = CARRIED
        .iter()
        .map(|ext| {
            let bytes = std::fs::read(dir.join(format!("{stem}.{ext}"))).ok()?;
            if *ext != "aux" || list_exists.iter().all(|&e| e) {
                return Some(bytes);
            }
            let mut filtered = Vec::with_capacity(bytes.len());
            for line in bytes.split_inclusive(|&b| b == b'\n') {
                let skip = AUX_LISTS.iter().enumerate().any(|(i, list)| {
                    !list_exists[i]
                        && line.starts_with(b"\\@writefile{")
                        && line[12..].starts_with(list.as_bytes())
                        && line.get(12 + list.len()) == Some(&b'}')
                });
                if !skip {
                    filtered.extend_from_slice(line);
                }
            }
            Some(filtered)
        })
        .collect();
    typst::utils::hash128(&files)
}

/// Make the bibliography, with Biber for biblatex or BibTeX otherwise, when
/// what it's made from changed: the citations, or a .bib beside the file.
fn bibliography(
    job: &mut Job,
    dir: &Path,
    stem: &str,
    folder: &Path,
    path: &OsStr,
    deadline: Instant,
) -> Result<(), String> {
    let aux = std::fs::read_to_string(dir.join(format!("{stem}.aux"))).unwrap_or_default();
    let bcf_file = dir.join(format!("{stem}.bcf"));
    // A .bcf left from before biblatex was taken out is older than the .aux.
    let bcf = (modified(&bcf_file) >= modified(&dir.join(format!("{stem}.aux"))))
        .then(|| std::fs::read(&bcf_file).ok())
        .flatten();
    let (tool, source) = match bcf {
        Some(bcf) => ("biber", bcf),
        None if aux.contains("\\bibdata{") => (
            "bibtex",
            aux.lines()
                .filter(|l| {
                    l.starts_with("\\citation")
                        || l.starts_with("\\bibdata")
                        || l.starts_with("\\bibstyle")
                })
                .collect::<Vec<_>>()
                .join("\n")
                .into_bytes(),
        ),
        None => {
            job.bib_error = None;
            return Ok(());
        }
    };
    let mut bibs: Vec<(PathBuf, Option<std::time::SystemTime>, u64)> = std::fs::read_dir(folder)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|e| e == "bib"))
        .map(|p| {
            let meta = std::fs::metadata(&p).ok();
            let (when, len) = (
                meta.as_ref().and_then(|m| m.modified().ok()),
                meta.map_or(0, |m| m.len()),
            );
            (p, when, len)
        })
        .collect();
    bibs.sort();
    let Some(program) = find_program(tool, path) else {
        return Ok(());
    };
    // (The program's date too: a repaired install is tried at once.)
    let made_from = typst::utils::hash128(&(tool, &source, &bibs, modified(&program)));
    if job.bib == Some(made_from) {
        return Ok(());
    }
    // Found beside the file, then where TeX keeps its own.
    let inputs = format!("{}:", folder.display());
    let mut command = Command::new(program);
    command
        .env("PATH", path)
        .env("BIBINPUTS", &inputs)
        .env("BSTINPUTS", &inputs);
    if tool == "biber" {
        command
            .current_dir(folder)
            .arg("--output-directory")
            .arg(dir)
            .arg(stem);
    } else {
        command.current_dir(dir).arg(stem);
    }
    // Biber's own account of a failure, not one left from an earlier run.
    let blg = dir.join(format!("{stem}.blg"));
    if tool == "biber" {
        let _ = std::fs::remove_file(&blg);
    }
    command.stdin(Stdio::null());
    let mut child = spawn(command)?;
    wait(&mut child, deadline)?;
    job.bib = Some(made_from);
    // Only Biber's: BibTeX exits with an error for mere warnings.
    let failed =
        tool == "biber" && matches!(child.try_wait(), Ok(Some(status)) if !status.success());
    job.bib_error =
        failed.then(|| biber_failure(&std::fs::read_to_string(&blg).unwrap_or_default()));
    Ok(())
}

/// What to say when Biber fails, with the first error in its log `blg`.
fn biber_failure(blg: &str) -> String {
    let said = "Biber failed, so citations aren't filled in";
    match blg.lines().find_map(|l| l.split_once("ERROR - ")) {
        Some((_, why)) => format!("{said}: {}", why.trim()),
        None => format!("{said}."),
    }
}

/// The errors in `log`, each on its line when it's in `main` itself. With
/// `-file-line-error` they read `file:line: message`, followed by the text
/// TeX stopped in (`l.12 \badmacro`), which is shown under the message. An
/// error TeX asks about (a missing file) reads `! message`, and where it
/// stopped comes in the `file:line:` line after it.
fn errors(log: &str, main: &Path) -> Vec<TypesetError> {
    let lines: Vec<&str> = log.lines().collect();
    let mut out: Vec<TypesetError> = Vec::new();
    let mut taken = vec![false; lines.len()];
    for (i, line) in lines.iter().enumerate() {
        if taken[i] {
            continue;
        }
        let (place, message) = if let Some(message) = line.strip_prefix("! ") {
            let next =
                (i + 1..lines.len().min(i + 12)).find_map(|j| Some((j, file_line(lines[j])?)));
            if let Some((j, _)) = next {
                taken[j] = true;
            }
            (next.map(|(_, (file, at, _))| (file, at)), message)
        } else if let Some((file, at, message)) = file_line(line) {
            (Some((file, at)), message)
        } else {
            continue;
        };
        let message = message.trim();
        if message.starts_with("==>") || (message.starts_with("Emergency stop") && !out.is_empty())
        {
            continue;
        }
        let mut message = message.to_string();
        let mut line = None;
        if let Some((file, at)) = place {
            // A TeX started ahead ran the preamble from its own copy (in
            // an output folder beside the file's), line for line.
            let path = Path::new(file);
            let preamble = path.file_name() == Some(OsStr::new(PREAMBLE))
                && path.parent().and_then(Path::parent) == main.parent();
            if path == main || preamble {
                line = Some(at);
            } else {
                let name = file
                    .strip_prefix("./")
                    .unwrap_or_else(|| file.rsplit('/').next().unwrap_or(file));
                message = format!("{name}:{at}: {message}");
            }
            let marker = format!("l.{at} ");
            let context = lines[i + 1..]
                .iter()
                .take(16)
                .find_map(|l| l.strip_prefix(&marker))
                .map(str::trim)
                .filter(|c| !c.is_empty());
            if let Some(context) = context {
                message = format!("{message}\n{context}");
            }
        }
        if !out.iter().any(|e| e.line == line && e.message == message) {
            out.push(TypesetError { message, line });
        }
        if out.len() == SHOWN {
            break;
        }
    }
    out
}

/// `file:line: message`, as `-file-line-error` writes an error. The file is
/// a path, `./` relative or absolute.
fn file_line(line: &str) -> Option<(&str, u32, &str)> {
    if !line.starts_with("./") && !line.starts_with('/') {
        return None;
    }
    let mut from = 0;
    while let Some(at) = line[from..].find(':').map(|i| i + from) {
        let rest = &line[at + 1..];
        let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
        if digits > 0 && rest[digits..].starts_with(": ") {
            return Some((
                &line[..at],
                rest[..digits].parse().ok()?,
                &rest[digits + 2..],
            ));
        }
        from = at + 1;
    }
    None
}

/// Why TeX made no PDF when it named no file and line: its last `!` line.
fn stop(log: &str) -> TypesetError {
    let message = log
        .lines()
        .rev()
        .find_map(|l| l.strip_prefix("! "))
        .or_else(|| log.lines().rev().find(|l| l.contains("No pages of output")))
        .unwrap_or("LaTeX made no PDF.");
    TypesetError {
        message: message.trim().to_string(),
        line: None,
    }
}

/// A key per page of `pdf`, naming what it shows: its size, its drawing,
/// and the pictures and fonts that draws with. TeX writes the whole PDF
/// afresh each time, so keys are made from what's in each page rather than
/// where it sits in the file.
fn page_keys(pdf: Arc<Vec<u8>>) -> Option<Vec<String>> {
    let pdf = hayro_syntax::Pdf::new(pdf).ok()?;
    let mut xobj_cache: std::collections::HashMap<hayro_syntax::object::ObjRef, u128> =
        std::collections::HashMap::new();
    let mut font_cache: std::collections::HashMap<hayro_syntax::object::ObjRef, Vec<u8>> =
        std::collections::HashMap::new();
    let keys = pdf
        .pages()
        .iter()
        .map(|page| {
            let (width, height) = page.render_dimensions();
            let resources = page.resources();
            let pictures: Vec<(Vec<u8>, u128)> = resources
                .x_objects
                .keys()
                .map(|name| {
                    let key = name.as_ref();
                    let hash = if let Some(obj_ref) = resources.x_objects.get_ref(key) {
                        *xobj_cache.entry(obj_ref).or_insert_with(|| {
                            resources
                                .x_objects
                                .get::<hayro_syntax::object::Stream<'_>>(key)
                                .map(|s| typst::utils::hash128(&s.raw_data().as_ref()))
                                .unwrap_or(0)
                        })
                    } else {
                        resources
                            .x_objects
                            .get::<hayro_syntax::object::Stream<'_>>(key)
                            .map(|s| typst::utils::hash128(&s.raw_data().as_ref()))
                            .unwrap_or(0)
                    };
                    (key.to_vec(), hash)
                })
                .collect();
            let fonts: Vec<(Vec<u8>, Vec<u8>)> = resources
                .fonts
                .keys()
                .map(|name| {
                    let key = name.as_ref();
                    let resolve_font = || {
                        resources
                            .fonts
                            .get::<hayro_syntax::object::Dict<'_>>(key)
                            .and_then(|f| f.get::<hayro_syntax::object::Name<'_>>(b"BaseFont"))
                            // Less the subset's tag (`BMAIIV+`), which changes
                            // with any new letter anywhere in the document.
                            .map(|n| {
                                let n = n.as_ref();
                                let tagged = n.len() > 7 && n[6] == b'+';
                                n[if tagged { 7 } else { 0 }..].to_vec()
                            })
                            .unwrap_or_default()
                    };
                    let base = if let Some(obj_ref) = resources.fonts.get_ref(key) {
                        font_cache
                            .entry(obj_ref)
                            .or_insert_with(resolve_font)
                            .clone()
                    } else {
                        resolve_font()
                    };
                    (key.to_vec(), base)
                })
                .collect();
            let key = typst::utils::hash128(&(
                width.to_bits(),
                height.to_bits(),
                page.page_stream().unwrap_or_default(),
                pictures,
                fonts,
            ));
            format!("{key:032x}")
        })
        .collect();
    Some(keys)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn latex() -> Option<(tempfile::TempDir, Latex, PathBuf, std::ffi::OsString)> {
        let path = std::env::var_os("PATH").unwrap_or_default();
        let path = std::env::join_paths(
            std::env::split_paths(&path).chain(orchid_api::process::tex_dirs()),
        )
        .ok()?;
        // Only where TeX is installed.
        find_program("pdflatex", &path)?;
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("doc.tex");
        std::fs::write(&file, "").unwrap();
        let l = Latex::new(dir.path().join("cache"));
        Some((dir, l, file, path))
    }

    const DOC: &str = "\\documentclass{article}\n\\begin{document}\nHello\\label{a}\n\\newpage\nSee page~\\pageref{a}.\n\\end{document}\n";

    #[test]
    fn engines_are_named_or_found_from_the_preamble() {
        assert_eq!(engine(DOC), Engine::Pdf);
        assert_eq!(
            engine("% !TEX program = lualatex\n\\documentclass{article}"),
            Engine::Lua
        );
        assert_eq!(engine("%!TeX TS-program = xelatex\n"), Engine::Xe);
        assert_eq!(
            engine("\\documentclass{article}\n\\usepackage{fontspec}\n\\begin{document}"),
            Engine::Xe
        );
        assert_eq!(
            engine("\\documentclass{article}\n% \\usepackage{fontspec}\n\\begin{document}"),
            Engine::Pdf
        );
    }

    #[test]
    fn errors_have_their_line_and_what_tex_stopped_at() {
        let main = Path::new("/c/doc.tex");
        let log = "(/c/doc.tex\n/c/doc.tex:3: Undefined control sequence.\nl.3 Hello \\nope\n                \n./part.tex:7: LaTeX Error: Environment foo undefined.\n\nl.7 \\begin{foo}\n/c/doc.tex:9: Emergency stop.\n";
        let errors = errors(log, main);
        assert_eq!(errors.len(), 2);
        assert_eq!(errors[0].line, Some(3));
        assert_eq!(
            errors[0].message,
            "Undefined control sequence.\nHello \\nope"
        );
        assert_eq!(errors[1].line, None);
        assert_eq!(
            errors[1].message,
            "part.tex:7: LaTeX Error: Environment foo undefined.\n\\begin{foo}"
        );
    }

    #[test]
    fn an_empty_file_is_blank_not_an_error() {
        let dir = tempfile::tempdir().unwrap();
        let l = Latex::new(dir.path().join("out"));
        let file = dir.path().join("new.tex");
        for text in ["", "\n  \n", "% just a comment\n"] {
            let out = l.typeset(&file, text.into(), &[], OsStr::new("")).unwrap();
            assert!(out.errors.is_empty(), "{:?}", out.errors);
            assert_eq!(out.pages, Some(Vec::new()));
            assert!(out.pdf.is_none());
        }
    }

    #[test]
    fn references_settle_and_unchanged_pages_keep_their_keys() {
        let Some((_dir, l, file, path)) = latex() else {
            return;
        };
        let out = l.typeset(&file, DOC.into(), &[], &path).unwrap();
        assert!(out.errors.is_empty(), "{:?}", out.errors);
        let pages = out.pages.unwrap();
        assert_eq!(pages.len(), 2);
        assert!(out.pdf.unwrap().starts_with(b"%PDF-"));

        // A comment changes no page; an edit to the second changes only it.
        let same = l
            .typeset(&file, format!("{DOC}% x"), &pages, &path)
            .unwrap();
        assert_eq!(same.pages.as_ref(), Some(&pages));
        assert!(same.pdf.is_none());
        let edited = l
            .typeset(&file, DOC.replace("See", "Look at"), &pages, &path)
            .unwrap();
        let keys = edited.pages.unwrap();
        assert_eq!(keys[0], pages[0]);
        assert_ne!(keys[1], pages[1]);
        // The last pass found every reference.
        assert!(!log(&l, &file).contains("undefined references"));
    }

    /// What `file`'s pass left in `name` (in its output folder).
    fn left(l: &Latex, file: &Path, name: &str) -> String {
        let dir = l.out_dir(file);
        std::fs::read_to_string(dir.join(name)).unwrap()
    }

    fn log(l: &Latex, file: &Path) -> String {
        left(l, file, "doc.log")
    }

    #[test]
    fn passes_read_the_files_own_font_map_and_new_fonts_still_draw() {
        let Some((dir, l, file, path)) = latex() else {
            return;
        };
        l.typeset(&file, DOC.into(), &[], &path).unwrap();
        let recorded = |l: &Latex| left(l, &file, "doc.fls");
        assert!(recorded(&l).contains(FONTS));
        assert!(!recorded(&l).contains("pdftex.map"));

        // Sans serif, which the file's map hasn't, is drawn as it is with
        // TeX's whole map, not from a bitmap.
        let sans = DOC.replace("Hello", "Hello \\textsf{sans}");
        let out = l.typeset(&file, sans.clone(), &[], &path).unwrap();
        let whole = Latex::new(dir.path().join("whole"));
        let first = whole.typeset(&file, sans, &[], &path).unwrap();
        assert_eq!(out.pages, first.pages);
        assert!(!log(&l, &file).contains("pk>"));
    }

    #[test]
    fn biblatex_bibliographies_are_made_with_biber() {
        let Some((dir, l, file, path)) = latex() else {
            return;
        };
        if find_program("biber", &path).is_none() {
            return;
        }
        std::fs::write(
            dir.path().join("refs.bib"),
            "@book{knuth, author = {Donald Knuth}, title = {The TeXbook}, year = {1984}}",
        )
        .unwrap();
        let text = "\\documentclass{article}\n\\usepackage{biblatex}\n\\addbibresource{refs.bib}\n\\begin{document}\n\\cite{knuth}\n\\printbibliography\n\\end{document}\n";
        let out = l.typeset(&file, text.into(), &[], &path).unwrap();
        assert!(out.errors.is_empty(), "{:?}", out.errors);
        let log = log(&l, &file);
        assert!(!log.contains("undefined references"), "{log}");
    }

    #[cfg(unix)]
    #[test]
    fn a_biber_that_fails_is_reported_until_it_works() {
        use std::os::unix::fs::PermissionsExt;
        let Some((dir, l, file, path)) = latex() else {
            return;
        };
        let bin = dir.path().join("bin");
        std::fs::create_dir(&bin).unwrap();
        let biber = bin.join("biber");
        let script = |body: &str| {
            std::fs::write(&biber, format!("#!/bin/sh\n{body}\n")).unwrap();
            std::fs::set_permissions(&biber, std::fs::Permissions::from_mode(0o755)).unwrap();
        };
        // As Biber is run: --output-directory <dir> <job>.
        script("echo '[1] Biber.pm:1> ERROR - Cannot read it' > \"$2/$3.blg\"; exit 2");
        let path =
            std::env::join_paths(std::iter::once(bin.clone()).chain(std::env::split_paths(&path)))
                .unwrap();
        std::fs::write(dir.path().join("refs.bib"), "").unwrap();
        let text = "\\documentclass{article}\n\\usepackage{biblatex}\n\\addbibresource{refs.bib}\n\\begin{document}\n\\cite{knuth}\n\\printbibliography\n\\end{document}\n";
        let said = || {
            let out = l.typeset(&file, text.into(), &[], &path).unwrap();
            assert!(out.pages.is_some());
            let messages = out.errors.into_iter().map(|e| e.message);
            messages
                .filter(|m| m.starts_with("Biber"))
                .collect::<Vec<_>>()
        };
        let failed = ["Biber failed, so citations aren't filled in: Cannot read it"];
        assert_eq!(said(), failed);
        // Nothing changed: it isn't run again, and it's still said.
        assert_eq!(said(), failed);
        // Replaced by one that works (a repaired install).
        script("exit 0");
        assert!(said().is_empty());
    }

    #[test]
    fn a_mistake_is_on_its_line_and_files_beside_it_are_read() {
        let Some((dir, l, file, path)) = latex() else {
            return;
        };
        std::fs::write(dir.path().join("part.tex"), "From a part.").unwrap();
        let text =
            "\\documentclass{article}\n\\begin{document}\n\\input{part}\n\\nope\n\\end{document}\n";
        let out = l.typeset(&file, text.into(), &[], &path).unwrap();
        assert!(out.pages.is_some());
        assert_eq!(out.errors[0].line, Some(4), "{:?}", out.errors);
        assert!(out.errors[0].message.contains("\\nope"));
        // Nothing lands in the vault.
        assert!(!dir.path().join("doc.aux").exists());
    }

    #[test]
    fn a_file_named_as_the_old_preamble_is_its_own() {
        let Some((dir, l, file, path)) = latex() else {
            return;
        };
        std::fs::write(dir.path().join("orchid-preamble.tex"), "\\nope\n").unwrap();
        let doc = DOC.replace("Hello", "Hello\\input{orchid-preamble}");
        l.typeset(&file, doc.clone(), &[], &path).unwrap();
        let out = l.typeset(&file, doc, &[], &path).unwrap();
        assert!(log(&l, &file).contains(PREAMBLE));
        let error = &out.errors[0];
        assert_eq!(error.line, None, "{:?}", out.errors);
        assert!(
            error.message.starts_with("orchid-preamble.tex:1:"),
            "{:?}",
            out.errors
        );
    }

    #[test]
    fn edits_go_to_a_tex_started_ahead_with_the_same_pages_and_lines() {
        let Some((dir, l, file, path)) = latex() else {
            return;
        };
        let cold = Latex::new(dir.path().join("cold"));
        let first = l.typeset(&file, DOC.into(), &[], &path).unwrap();
        let edited = DOC.replace("Hello", "Hello again\\nope");
        let out = l.typeset(&file, edited.clone(), &[], &path).unwrap();
        assert!(log(&l, &file).contains(PREAMBLE));
        assert_eq!(
            out.pages,
            cold.typeset(&file, edited, &[], &path).unwrap().pages
        );
        assert_ne!(out.pages, first.pages);
        assert_eq!(out.errors[0].line, Some(3), "{:?}", out.errors);

        // A mistake in the preamble is on its line; a change to it shows.
        let wrong = DOC.replace("\\begin{document}", "\\nope\n\\begin{document}");
        l.typeset(&file, wrong.clone(), &[], &path).unwrap();
        let out = l.typeset(&file, wrong, &[], &path).unwrap();
        assert!(log(&l, &file).contains(PREAMBLE));
        assert_eq!(out.errors[0].line, Some(2), "{:?}", out.errors);
        let a5 = DOC.replace("{article}", "[a5paper]{article}");
        let out = l.typeset(&file, a5.clone(), &[], &path).unwrap();
        assert_eq!(
            out.pages,
            cold.typeset(&file, a5, &[], &path).unwrap().pages
        );
    }

    #[test]
    fn at_rest_one_tex_waits_and_takes_the_next_edit() {
        let Some((_dir, l, file, path)) = latex() else {
            return;
        };
        let waiting = |l: &Latex| {
            let slot = l.0.jobs.lock().get(&file).unwrap();
            let job = slot.value.lock();
            job.warm.len()
        };
        l.typeset(&file, DOC.into(), &[], &path).unwrap();
        assert_eq!(waiting(&l), AHEAD);
        l.rest();
        assert_eq!(waiting(&l), AT_REST);
        l.rest();
        assert_eq!(waiting(&l), AT_REST);
        let edited = DOC.replace("Hello", "Hello again");
        let out = l.typeset(&file, edited, &[], &path).unwrap();
        assert!(out.errors.is_empty(), "{:?}", out.errors);
        assert!(log(&l, &file).contains(PREAMBLE), "a TeX started ahead");
        assert_eq!(waiting(&l), AHEAD);
    }

    /// Wait for `file`'s preamble to be precompiled.
    fn precompiled(l: &Latex, file: &Path) {
        let key = l.out_dir(file).join(FORMAT_KEY_FILE);
        for _ in 0..200 {
            if key.exists() {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        panic!("no format was made");
    }

    #[test]
    fn xelatex_files_go_to_a_tex_started_ahead() {
        let Some((_dir, l, file, path)) = latex() else {
            return;
        };
        if find_program("xelatex", &path).is_none() {
            return;
        }
        let text = format!("% !TEX program = xelatex\n{DOC}");
        l.typeset(&file, text.clone(), &[], &path).unwrap();
        let out = l.typeset(&file, text, &[], &path).unwrap();
        assert!(log(&l, &file).contains(PREAMBLE));
        assert!(out.errors.is_empty(), "{:?}", out.errors);
        assert_eq!(out.pages.unwrap().len(), 2);
    }

    #[test]
    fn a_changed_file_the_preamble_reads_from_another_folder_shows() {
        let Some((dir, _, _, path)) = latex() else {
            return;
        };
        std::fs::create_dir(dir.path().join("sub")).unwrap();
        let macros = dir.path().join("sub/macros.tex");
        let says = |word: &str| {
            std::fs::write(&macros, format!("\\newcommand\\word{{{word}}}\n")).unwrap();
        };
        for engine in ["pdflatex", "lualatex", "xelatex"] {
            if find_program(engine, &path).is_none() {
                continue;
            }
            let file = dir.path().join(format!("{engine}.tex"));
            let text = format!(
                "% !TEX program = {engine}\n\\documentclass{{article}}\n\\input{{sub/macros}}\n\
                 \\begin{{document}}\n\\word\n\\end{{document}}\n"
            );
            let cache = dir.path().join(format!("cache-{engine}"));
            let l = Latex::new(cache.clone());
            let pages = |l: &Latex| {
                let out = l.typeset(&file, text.clone(), &[], &path).unwrap();
                assert!(out.errors.is_empty(), "{engine}: {:?}", out.errors);
                out.pages.unwrap()
            };
            says("old");
            let old = pages(&l);
            // Into a TeX started ahead, by now past the preamble.
            std::thread::sleep(std::time::Duration::from_secs(2));
            says("new");
            let new = pages(&l);
            assert_ne!(new, old, "{engine}: started ahead");
            // From the precompiled preamble, and after a restart.
            if engine == "pdflatex" {
                precompiled(&l, &file);
                assert_eq!(pages(&l), new);
                says("old");
                assert_eq!(pages(&l), old, "precompiled");
                drop(l);
                says("new");
                assert_eq!(pages(&Latex::new(cache)), new, "after a restart");
            }
        }
    }

    #[test]
    fn an_unchanged_preamble_stays_precompiled() {
        let Some((dir, l, file, path)) = latex() else {
            return;
        };
        std::fs::create_dir(dir.path().join("sub")).unwrap();
        std::fs::write(dir.path().join("sub/macros.tex"), "\\def\\word{x}").unwrap();
        std::fs::write(dir.path().join("sub/part.tex"), "One.").unwrap();
        let text = DOC.replace(
            "\\begin{document}",
            "\\input{sub/macros}\n\\begin{document}\n\\input{sub/part}",
        );
        l.typeset(&file, text.clone(), &[], &path).unwrap();
        precompiled(&l, &file);
        // Files only the pages read leave it be.
        std::fs::write(dir.path().join("sub/part.tex"), "Two.").unwrap();
        let again = Latex::new(dir.path().join("cache"));
        again.typeset(&file, text, &[], &path).unwrap();
        assert!(log(&again, &file).contains("format=orchid.preamble.tex"));
    }

    #[test]
    fn data_blocks_before_the_class_run_ahead_and_edits_to_them_show() {
        let data = |n: &str| {
            format!(
                "\\begin{{filecontents*}}{{pts.dat}}\n% kept\n{n}\n\\end{{filecontents*}}\n\
                 \\documentclass{{article}}\n\\begin{{document}}\n\\input{{pts.dat}}\\nope\n\\end{{document}}\n"
            )
        };
        let text = data("1");
        assert!(preamble(&text).is_some_and(|p| p.ends_with("{article}\n")));
        assert_eq!(written(&text), ["pts.dat"]);
        assert_eq!(
            written("\\begin{filecontents}[overwrite]{ a.dat }\\begin{filecontents}{../x}"),
            ["a.dat"]
        );
        let Some((_dir, l, file, path)) = latex() else {
            return;
        };
        l.typeset(&file, text.clone(), &[], &path).unwrap();
        let first = l.typeset(&file, text, &[], &path).unwrap();
        assert!(log(&l, &file).contains(PREAMBLE));
        assert_eq!(first.errors[0].line, Some(7), "{:?}", first.errors);
        let out = l.typeset(&file, data("2"), &[], &path).unwrap();
        assert_ne!(out.pages, first.pages);
        assert!(left(&l, &file, "pts.dat").contains('2'));
    }

    #[test]
    fn a_fatal_error_shows_no_pages() {
        let Some((_dir, l, file, path)) = latex() else {
            return;
        };
        let out = l
            .typeset(&file, "\\documentclass{article}\n\\usepackage{nosuchpackage}\n\\begin{document}x\\end{document}".into(), &[], &path)
            .unwrap();
        assert!(out.pages.is_none());
        assert!(
            out.errors[0].message.contains("nosuchpackage"),
            "{:?}",
            out.errors
        );
        assert!(out.errors[0].line.is_some(), "{:?}", out.errors);
        assert_eq!(out.errors.len(), 1, "{:?}", out.errors);
    }

    #[test]
    fn a_bibliography_is_made() {
        let Some((dir, l, file, path)) = latex() else {
            return;
        };
        std::fs::write(
            dir.path().join("refs.bib"),
            "@book{knuth, author = {Donald Knuth}, title = {The TeXbook}, year = {1984}}",
        )
        .unwrap();
        let text = "\\documentclass{article}\n\\begin{document}\n\\cite{knuth}\n\\bibliographystyle{plain}\n\\bibliography{refs}\n\\end{document}\n";
        let out = l.typeset(&file, text.into(), &[], &path).unwrap();
        assert!(out.errors.is_empty(), "{:?}", out.errors);
        let bbl = std::fs::read_dir(dir.path().join("cache"))
            .unwrap()
            .flatten()
            .map(|e| e.path().join("doc.bbl"))
            .find(|p| p.exists())
            .unwrap();
        assert!(std::fs::read_to_string(bbl).unwrap().contains("TeXbook"));
    }
}
