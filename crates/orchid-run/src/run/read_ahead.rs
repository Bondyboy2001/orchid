//! Read the files Lean is about to load, ahead of it. Lean maps its imports
//! into memory and reads each page as it first touches it, waiting for the
//! disk every time: Mathlib's 47,000 files take about 30 s on a Mac that no
//! longer holds them. The pages one load used are recorded, and read many at a time
//! as the next one starts (5 to 8 s in all). Only ever a hint: out of date, it
//! reads the wrong pages, and Lean waits for the right ones itself.

use std::fmt::Write as _;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant, SystemTime};

use parking_lot::Mutex;

use super::english::{file_stamp, fnv1a, header_key_of_str, imported_modules};

/// Records kept, one per set of imports (about 6 MB each for Mathlib).
const KEPT: usize = 4;
/// Reads under way at once.
const THREADS: usize = 16;
/// Fewer files than this load at once anyway.
const WORTH_FILES: usize = 1000;
/// Pages this close (in bytes) are read as one.
#[cfg(unix)]
const GAP: u64 = 48 * 1024;

/// A file and the ranges of it to read (offset, length).
type Pages = (PathBuf, Vec<(u64, u64)>);

/// Slower than this from opening a file to its first list, and Lean had to
/// wait for pages its record lacks.
const SLOW: Duration = Duration::from_secs(10);

/// A `lean --server`, as its messages pass: the pages a file it opens will use
/// are read ahead, and recorded once it has listed names in one. (Its first
/// list goes through every name imported, so by then it has used them all.)
pub(crate) struct ServedLean {
    /// Where records are kept.
    dir: PathBuf,
    /// The folder of the Lean it checks files with.
    prefix: PathBuf,
    /// The record of the file last opened, until it's up to date.
    opened: Mutex<Option<(PathBuf, Instant)>>,
}

impl ServedLean {
    pub(crate) fn new(dir: PathBuf, prefix: PathBuf) -> Self {
        Self {
            dir,
            prefix,
            opened: Mutex::new(None),
        }
    }

    /// `message` is on its way to the server.
    pub(crate) fn sent(&self, message: &str) {
        if let Some(record) = self.record(message) {
            start(record.clone());
            *self.opened.lock() = Some((record, Instant::now()));
        }
    }

    /// Where the pages used by the file `message` opens are recorded, for this
    /// build of Lean; None if it opens none, or one that imports nothing.
    fn record(&self, message: &str) -> Option<PathBuf> {
        if !message.contains("\"textDocument/didOpen\"") {
            return None;
        }
        let message: serde_json::Value = serde_json::from_str(message).ok()?;
        let text = message["params"]["textDocument"]["text"].as_str()?;
        if imported_modules(text).is_empty() {
            return None;
        }
        let lean = file_stamp(&self.prefix.join("bin/lean"));
        let name = fnv1a(&[
            b"served",
            self.prefix.as_os_str().as_encoded_bytes(),
            format!("{lean:?}").as_bytes(),
            &header_key_of_str(text).to_le_bytes(),
        ]);
        Some(self.dir.join(format!("{name:016x}")))
    }

    /// The server, process `pid`, has answered `message`.
    pub(crate) fn received(&self, pid: i32, message: &str) {
        if !lists_names(message) {
            return;
        }
        let Some((record, since)) = self.opened.lock().take() else {
            return;
        };
        if since.elapsed() < SLOW && record.is_file() {
            return;
        }
        std::thread::spawn(move || {
            // With several files open, which one this was isn't known.
            if let Some(worker) = only_child(pid) {
                save(worker, &record);
            }
        });
    }
}

/// Is `message` a list of completions with any in it?
fn lists_names(message: &str) -> bool {
    message.contains("\"isIncomplete\":") && !message.contains("\"items\":[]")
}

/// The one process `pid` has started; None if there are more, or none.
#[cfg(unix)]
fn only_child(pid: i32) -> Option<i32> {
    match crate::processes::children(pid)?[..] {
        [child] => Some(child),
        _ => None,
    }
}

#[cfg(not(unix))]
fn only_child(_pid: i32) -> Option<i32> {
    None
}

/// Read what `record` names, in the background. Nothing if there's none yet.
pub(super) fn start(record: PathBuf) {
    std::thread::spawn(move || {
        let Ok(text) = std::fs::read_to_string(&record) else {
            return;
        };
        // The oldest records go first: this one is in use.
        if let Ok(file) = std::fs::File::options().append(true).open(&record) {
            let _ = file.set_modified(SystemTime::now());
        }
        read(&parse(&text));
    });
}

fn read(files: &[Pages]) {
    let next = AtomicUsize::new(0);
    std::thread::scope(|scope| {
        for _ in 0..THREADS {
            scope.spawn(|| {
                let mut buf = vec![0; 1 << 20];
                while let Some((path, ranges)) = files.get(next.fetch_add(1, Ordering::Relaxed)) {
                    let Ok(file) = std::fs::File::open(path) else {
                        continue;
                    };
                    for &(at, len) in ranges {
                        read_range(&file, at, len, &mut buf);
                    }
                }
            });
        }
    });
}

/// What's read is dropped: the system keeps it for whoever maps the file.
#[cfg(unix)]
fn read_range(file: &std::fs::File, mut at: u64, len: u64, buf: &mut [u8]) {
    use std::os::unix::fs::FileExt;
    let end = at.saturating_add(len);
    while at < end {
        let want = usize::try_from(end - at).map_or(buf.len(), |n| n.min(buf.len()));
        match file.read_at(&mut buf[..want], at) {
            Ok(n) if n > 0 => at += n as u64,
            _ => return,
        }
    }
}

#[cfg(not(unix))]
fn read_range(_: &std::fs::File, _: u64, _: u64, _: &mut [u8]) {}

/// A file's path on a line, then a line for each range: a tab, offset, length.
fn parse(text: &str) -> Vec<Pages> {
    let mut files: Vec<Pages> = Vec::new();
    for line in text.lines() {
        match line.strip_prefix('\t') {
            None => files.push((PathBuf::from(line), Vec::new())),
            Some(range) => {
                if let Some((_, ranges)) = files.last_mut()
                    && let Some((at, len)) = range.split_once(' ')
                    && let (Ok(at), Ok(len)) = (at.parse(), len.parse())
                {
                    ranges.push((at, len));
                }
            }
        }
    }
    files
}

fn format(files: &[Pages]) -> String {
    let mut text = String::new();
    for (path, ranges) in files {
        let Some(path) = path.to_str().filter(|p| !p.contains(['\n', '\t'])) else {
            continue;
        };
        let _ = writeln!(text, "{path}");
        for (at, len) in ranges {
            let _ = writeln!(text, "\t{at} {len}");
        }
    }
    text
}

fn bytes(files: &[Pages]) -> u64 {
    files.iter().flat_map(|(_, r)| r).map(|(_, len)| len).sum()
}

/// Record in `record` the pages process `pid`, which has just loaded a file's
/// imports, has in memory. One already there is only replaced by a fuller one:
/// short of memory, the system may have dropped some again.
pub(super) fn save(pid: i32, record: &Path) {
    let files = loaded(pid);
    if files.len() < WORTH_FILES {
        return;
    }
    if std::fs::read_to_string(record).is_ok_and(|old| bytes(&parse(&old)) >= bytes(&files)) {
        return;
    }
    let Some(dir) = record.parent() else { return };
    let _ = std::fs::create_dir_all(dir);
    // Whole or not at all: another window may be reading it.
    let part = record.with_extension("part");
    if std::fs::write(&part, format(&files)).is_ok() && std::fs::rename(&part, record).is_ok() {
        prune(dir);
    }
}

fn prune(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut records: Vec<(SystemTime, PathBuf)> = entries
        .flatten()
        .filter_map(|e| Some((e.metadata().ok()?.modified().ok()?, e.path())))
        .collect();
    records.sort();
    let extra = records.len().saturating_sub(KEPT);
    for (_, path) in records.into_iter().take(extra) {
        let _ = std::fs::remove_file(path);
    }
}

/// Lean's compiled files: `.olean`, `.olean.private`, `.ir`…
#[cfg(unix)]
fn is_lean_object(path: &Path) -> bool {
    path.file_name()
        .and_then(|n| n.to_str())
        .and_then(|n| n.split_once('.'))
        .is_some_and(|(_, ext)| ext.starts_with("olean") || ext.starts_with("ir"))
}

/// The compiled Lean files `pid` has mapped, with the ranges now in memory.
#[cfg(unix)]
fn loaded(pid: i32) -> Vec<Pages> {
    let mut paths = crate::processes::mapped_files(pid);
    paths.retain(|path| is_lean_object(path));
    paths.sort_unstable();
    paths.dedup();
    paths
        .into_iter()
        .filter_map(|path| {
            let ranges = in_memory(&path)?;
            (!ranges.is_empty()).then_some((path, ranges))
        })
        .collect()
}

#[cfg(not(unix))]
fn loaded(_pid: i32) -> Vec<Pages> {
    Vec::new()
}

/// The ranges of `path` in memory, whichever process brought them in.
#[cfg(unix)]
fn in_memory(path: &Path) -> Option<Vec<(u64, u64)>> {
    use std::os::fd::AsRawFd;

    let file = std::fs::File::open(path).ok()?;
    let len = usize::try_from(file.metadata().ok()?.len()).ok()?;
    if len == 0 {
        return None;
    }
    // SAFETY: asks for a number.
    let page = u64::try_from(unsafe { libc::sysconf(libc::_SC_PAGESIZE) }).ok()?;
    let mut held = vec![0u8; len.div_ceil(page as usize)];
    // SAFETY: a mapping of our own, never read, and unmapped here; `held` has
    // the byte for each of its pages that `mincore` writes.
    let asked = unsafe {
        let map = libc::mmap(
            std::ptr::null_mut(),
            len,
            libc::PROT_READ,
            libc::MAP_SHARED,
            file.as_raw_fd(),
            0,
        );
        if map == libc::MAP_FAILED {
            return None;
        }
        let asked = libc::mincore(map, len, held.as_mut_ptr().cast());
        libc::munmap(map, len);
        asked
    };
    if asked != 0 {
        return None;
    }
    let held = (0..).zip(held).filter(|(_, held)| held & 1 == 1);
    Some(ranges(held.map(|(i, _)| i * page), page))
}

/// The runs of `pages` (where each starts, in order; `page` bytes long), those
/// close to each other joined.
#[cfg(unix)]
fn ranges(pages: impl Iterator<Item = u64>, page: u64) -> Vec<(u64, u64)> {
    let mut runs: Vec<(u64, u64)> = Vec::new();
    for at in pages {
        match runs.last_mut() {
            Some((from, len)) if at <= *from + *len + GAP => *len = at + page - *from,
            _ => runs.push((at, page)),
        }
    }
    runs
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_record_reads_back_as_written() {
        let files = vec![
            (
                PathBuf::from("/a b/C.olean"),
                vec![(0, 16384), (65536, 32768)],
            ),
            (PathBuf::from("/a b/C.olean.private"), vec![(16384, 16384)]),
        ];
        assert_eq!(parse(&format(&files)), files);
        assert_eq!(bytes(&files), 65536);
        // Cut short or not a record at all, it's what can be read of it.
        assert_eq!(
            parse("\t1 2\n/x\n\tno\n\t5\n\t3 4"),
            [("/x".into(), vec![(3, 4)])]
        );
    }

    #[test]
    fn a_served_file_has_a_record_for_its_imports() {
        let dir = tempfile::tempdir().unwrap();
        let lean = ServedLean::new(dir.path().join("pages"), dir.path().into());
        let open = |text: &str| {
            let message = serde_json::json!({"jsonrpc": "2.0", "method": "textDocument/didOpen",
                "params": {"textDocument": {"uri": "file:///a.lean", "text": text}}});
            lean.record(&message.to_string())
        };
        let mathlib = open("import Mathlib\n\ntheorem a : True := trivial\n");
        assert!(mathlib.is_some());
        assert_eq!(open("-- Notes\nimport Mathlib\n"), mathlib);
        assert_ne!(open("import Mathlib.Data.Nat.Basic\n"), mathlib);
        assert_eq!(open("theorem a : True := trivial\n"), None);
        assert_eq!(
            lean.record(r#"{"method":"textDocument/didChange","params":{}}"#),
            None
        );

        // Once it has listed names, it's settled: a list with none isn't one.
        lean.sent(
            &serde_json::json!({"method": "textDocument/didOpen",
            "params": {"textDocument": {"text": "import Mathlib"}}})
            .to_string(),
        );
        lean.received(0, r#"{"id":1,"result":{"items":[],"isIncomplete":true}}"#);
        lean.received(0, r#"{"id":2,"result":{"contents":"isIncomplete"}}"#);
        assert!(lean.opened.lock().is_some());
        lean.received(
            0,
            r#"{"id":3,"result":{"items":[{"label":"a"}],"isIncomplete":true}}"#,
        );
        assert!(lean.opened.lock().is_none());
    }

    #[cfg(unix)]
    #[test]
    fn a_process_has_one_child_or_it_is_not_said_which() {
        let shell = |script: &str| {
            std::process::Command::new("/bin/sh")
                .args(["-c", script])
                .stdin(std::process::Stdio::piped())
                .spawn()
                .unwrap()
        };
        for (script, one) in [
            ("sleep 5 & wait", true),
            ("sleep 5 & sleep 5 & wait", false),
        ] {
            let mut parent = shell(script);
            std::thread::sleep(Duration::from_millis(300));
            let child = only_child(parent.id() as i32);
            assert_eq!(child.is_some(), one, "{script}");
            let _ = std::process::Command::new("/usr/bin/pkill")
                .args(["-P", &parent.id().to_string()])
                .status();
            let _ = parent.wait();
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_file_a_process_has_mapped_is_found_with_its_pages_in_memory() {
        use std::os::fd::AsRawFd;
        let dir = tempfile::tempdir().unwrap();
        // The system's own name for it (macOS's temporary folder is a link).
        let path = dir.path().canonicalize().unwrap().join("A b.olean.private");
        std::fs::write(&path, vec![1u8; 100_000]).unwrap();
        let file = std::fs::File::open(&path).unwrap();
        // SAFETY: a new mapping of our own, never read, and unmapped below.
        let map = unsafe {
            let fd = file.as_raw_fd();
            libc::mmap(
                std::ptr::null_mut(),
                100_000,
                libc::PROT_READ,
                libc::MAP_SHARED,
                fd,
                0,
            )
        };
        assert_ne!(map, libc::MAP_FAILED);
        let files = loaded(std::process::id() as i32);
        // SAFETY: the mapping made above.
        unsafe { libc::munmap(map, 100_000) };
        let (_, ranges) = files.iter().find(|(p, _)| *p == path).unwrap();
        assert!(ranges.iter().map(|(_, len)| len).sum::<u64>() >= 100_000);
    }

    #[test]
    fn missing_files_and_ranges_past_the_end_are_passed_over() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("short");
        std::fs::write(&file, "abc").unwrap();
        read(&[
            (dir.path().join("gone"), vec![(0, 10)]),
            (file, vec![(0, u64::MAX), (100, 10)]),
        ]);
    }

    #[test]
    fn only_the_newest_records_are_kept() {
        let dir = tempfile::tempdir().unwrap();
        for i in 0..KEPT as u64 + 2 {
            let file = std::fs::File::create(dir.path().join(i.to_string())).unwrap();
            let age = std::time::Duration::from_secs(100 - i);
            file.set_modified(SystemTime::now() - age).unwrap();
        }
        prune(dir.path());
        assert!(!dir.path().join("0").exists() && !dir.path().join("1").exists());
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), KEPT);
    }

    #[cfg(unix)]
    #[test]
    fn pages_in_memory_are_joined_across_small_gaps() {
        let page = GAP / 3;
        assert_eq!(
            ranges([0, 1, 5, 10].into_iter().map(|i| i * page), page),
            [(0, 6 * page), (10 * page, page)]
        );
        assert!(is_lean_object(Path::new("/x/A.olean.private")));
        assert!(!is_lean_object(Path::new("/x/libleanshared.dylib")));
    }
}
