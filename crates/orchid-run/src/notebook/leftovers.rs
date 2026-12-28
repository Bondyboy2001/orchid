//! Kernels a crashed Orchid left running. Beside each connection file is a
//! pid file, naming the kernel's process group and the Orchid that started
//! it, from which the next start finds and kills them.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::run::kill_group;

pub(super) fn pid_file(connection: &Path) -> PathBuf {
    let mut name = connection.as_os_str().to_owned();
    name.push(".pid");
    PathBuf::from(name)
}

/// Note that this Orchid started the kernel of `connection`, as group `pgid`.
pub(super) fn note_kernel(connection: &Path, pgid: i32) {
    let _ = std::fs::write(
        pid_file(connection),
        format!("{pgid} {}\n", std::process::id()),
    );
}

/// The process group and Orchid a pid file names.
fn noted(pid_file: &Path) -> (Option<i32>, Option<i32>) {
    let text = std::fs::read_to_string(pid_file).unwrap_or_default();
    let mut ids = text.split_whitespace().map(|n| n.parse().ok());
    (ids.next().flatten(), ids.next().flatten())
}

pub(super) fn remove_files(connection: &Path) {
    let _ = std::fs::remove_file(connection);
    let _ = std::fs::remove_file(pid_file(connection));
}

/// Empty the connection-file folder, first killing the kernels a crashed
/// Orchid left running: each pid file names a kernel's process group and the
/// Orchid that started it. Another Orchid still running keeps its kernels.
pub(super) fn clear_kernels(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let boot = boot_time();
    let mut keep = HashSet::new();
    for path in entries.flatten().map(|e| e.path()) {
        if path.extension().is_none_or(|x| x != "pid") {
            continue;
        }
        let (pgid, owner) = noted(&path);
        if owner.is_some_and(orchid_api::process::process_alive) {
            keep.insert(path.with_extension(""));
            keep.insert(path);
            continue;
        }
        let modified = path.metadata().and_then(|m| m.modified()).ok();
        let (Some(pgid), Some(modified), Some(boot)) = (pgid, modified, boot) else {
            continue;
        };
        // From before the last boot, its ids now mean other processes. The
        // kernel led its own group, so a leader that started after the file
        // was written is someone else's; anything unsure is left alone.
        if modified >= boot
            && group_exists(pgid)
            && !is_own_pgrp(pgid)
            && started_at(pgid).is_some_and(|s| s <= modified + Duration::from_secs(2))
        {
            kill_group(pgid);
        }
    }
    if keep.is_empty() {
        let _ = std::fs::remove_dir_all(dir);
        return;
    }
    for path in std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
    {
        if !keep.contains(&path) {
            let _ = std::fs::remove_file(&path);
        }
    }
}

fn is_own_pgrp(pgid: i32) -> bool {
    #[cfg(unix)]
    // SAFETY: getpgrp has no preconditions.
    {
        pgid == unsafe { libc::getpgrp() }
    }
    #[cfg(not(unix))]
    {
        pgid == i32::try_from(std::process::id()).unwrap_or(0)
    }
}

/// Whether a process group `pgid` has any process in it.
#[cfg(unix)]
fn group_exists(pgid: i32) -> bool {
    // SAFETY: signal 0 only checks that the group exists and may be signalled.
    pgid > 1 && unsafe { libc::killpg(pgid, 0) } == 0
}

#[cfg(not(unix))]
fn group_exists(_pgid: i32) -> bool {
    false
}

/// When process `pid` started; `None` if it's gone or can't be asked.
#[cfg(target_os = "macos")]
fn started_at(pid: i32) -> Option<SystemTime> {
    // SAFETY: proc_bsdinfo is plain data, so all zeroes is a valid value.
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = i32::try_from(std::mem::size_of::<libc::proc_bsdinfo>()).ok()?;
    // SAFETY: the buffer is a proc_bsdinfo of `size` bytes.
    let got =
        unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, (&raw mut info).cast(), size) };
    (got == size).then(|| UNIX_EPOCH + Duration::from_secs(info.pbi_start_tvsec))
}

/// When process `pid` started; `None` if it's gone or can't be asked.
#[cfg(all(unix, not(target_os = "macos")))]
fn started_at(pid: i32) -> Option<SystemTime> {
    // Field 22 of /proc/<pid>/stat is clock ticks after boot. The name
    // (field 2) may hold spaces, so fields are counted from its ')'.
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let ticks: u64 = stat
        .rsplit_once(')')?
        .1
        .split_whitespace()
        .nth(19)?
        .parse()
        .ok()?;
    // SAFETY: sysconf has no preconditions.
    let hz = u64::try_from(unsafe { libc::sysconf(libc::_SC_CLK_TCK) })
        .ok()
        .filter(|&hz| hz > 0)?;
    Some(boot_time()? + Duration::from_millis(ticks * 1000 / hz))
}

#[cfg(not(unix))]
fn started_at(_pid: i32) -> Option<SystemTime> {
    None
}

/// When the machine last booted.
#[cfg(all(unix, not(target_os = "macos")))]
fn boot_time() -> Option<SystemTime> {
    let stat = std::fs::read_to_string("/proc/stat").ok()?;
    let secs = stat
        .lines()
        .find_map(|l| l.strip_prefix("btime "))?
        .trim()
        .parse()
        .ok()?;
    Some(UNIX_EPOCH + Duration::from_secs(secs))
}

#[cfg(not(unix))]
fn boot_time() -> Option<SystemTime> {
    None
}

/// When the machine last booted.
#[cfg(target_os = "macos")]
fn boot_time() -> Option<SystemTime> {
    let mut tv = libc::timeval {
        tv_sec: 0,
        tv_usec: 0,
    };
    let mut size = std::mem::size_of::<libc::timeval>();
    // SAFETY: the name is NUL-terminated and `tv`/`size` describe a buffer
    // the size of what kern.boottime returns.
    let ok = unsafe {
        libc::sysctlbyname(
            c"kern.boottime".as_ptr(),
            (&raw mut tv).cast(),
            &raw mut size,
            std::ptr::null_mut(),
            0,
        )
    } == 0;
    let secs = u64::try_from(tv.tv_sec).ok().filter(|&s| ok && s > 0)?;
    Some(UNIX_EPOCH + Duration::from_secs(secs))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::process::CommandExt;
    use std::time::Instant;

    #[test]
    fn kernels_a_crashed_orchid_left_are_killed_at_the_next_start() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("kernels");
        std::fs::create_dir_all(&dir).unwrap();
        let spawn = || {
            std::process::Command::new("sleep")
                .arg("30")
                .process_group(0)
                .spawn()
                .unwrap()
        };
        // An Orchid that is gone: a reaped child's pid.
        let mut gone = std::process::Command::new("true").spawn().unwrap();
        gone.wait().unwrap();
        let (mut orphan, mut other) = (spawn(), spawn());
        std::fs::write(dir.join("kernel-a.json"), "{}").unwrap();
        std::fs::write(
            dir.join("kernel-a.json.pid"),
            format!("{} {}\n", orphan.id(), gone.id()),
        )
        .unwrap();
        // Another Orchid still running (this one) keeps its kernel.
        std::fs::write(dir.join("kernel-b.json"), "{}").unwrap();
        std::fs::write(
            dir.join("kernel-b.json.pid"),
            format!("{} {}\n", other.id(), std::process::id()),
        )
        .unwrap();
        clear_kernels(&dir);
        let deadline = Instant::now() + Duration::from_secs(20);
        while orphan.try_wait().unwrap().is_none() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(
            orphan.try_wait().unwrap().is_some(),
            "the orphan still runs"
        );
        assert!(other.try_wait().unwrap().is_none());
        let mut left: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        left.sort();
        assert_eq!(left, ["kernel-b.json", "kernel-b.json.pid"]);
        other.kill().unwrap();
        other.wait().unwrap();
    }

    /// Ends `child`, checking nothing had sent it a SIGKILL before.
    fn assert_left_alone(mut child: std::process::Child) {
        use std::os::unix::process::ExitStatusExt;
        // SAFETY: only signals the test's own child, not reaped yet.
        unsafe { libc::kill(child.id() as i32, libc::SIGTERM) };
        assert_eq!(child.wait().unwrap().signal(), Some(libc::SIGTERM));
    }

    #[test]
    fn a_pid_file_from_before_the_last_boot_is_deleted_without_a_signal() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("kernels");
        std::fs::create_dir_all(&dir).unwrap();
        let bystander = std::process::Command::new("sleep")
            .arg("30")
            .process_group(0)
            .spawn()
            .unwrap();
        let mut gone = std::process::Command::new("true").spawn().unwrap();
        gone.wait().unwrap();
        let pid = dir.join("kernel-a.json.pid");
        std::fs::write(&pid, format!("{} {}\n", bystander.id(), gone.id())).unwrap();
        // Its group id now belongs to someone else's process.
        std::fs::File::options()
            .write(true)
            .open(&pid)
            .unwrap()
            .set_modified(UNIX_EPOCH + Duration::from_secs(1000))
            .unwrap();
        clear_kernels(&dir);
        assert_left_alone(bystander);
        assert!(!dir.exists());
    }

    #[test]
    fn orchids_own_group_is_never_killed_from_a_pid_file() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("kernels");
        std::fs::create_dir_all(&dir).unwrap();
        let mut gone = std::process::Command::new("true").spawn().unwrap();
        gone.wait().unwrap();
        // SAFETY: getpgrp has no preconditions.
        let own = unsafe { libc::getpgrp() };
        std::fs::write(
            dir.join("kernel-a.json.pid"),
            format!("{own} {}\n", gone.id()),
        )
        .unwrap();
        clear_kernels(&dir);
        // Still here to assert: the test process wasn't SIGKILLed.
        assert!(!dir.exists());
    }

    #[test]
    fn a_group_whose_leader_started_after_the_pid_file_is_left_alone() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("kernels");
        std::fs::create_dir_all(&dir).unwrap();
        let mut gone = std::process::Command::new("true").spawn().unwrap();
        gone.wait().unwrap();
        // The kernel's group died with Orchid and its id went to a newcomer.
        let newcomer = std::process::Command::new("sleep")
            .arg("30")
            .process_group(0)
            .spawn()
            .unwrap();
        let pid = dir.join("kernel-a.json.pid");
        std::fs::write(&pid, format!("{} {}\n", newcomer.id(), gone.id())).unwrap();
        let boot = boot_time().unwrap();
        let hour_ago = SystemTime::now() - Duration::from_secs(3600);
        let written = hour_ago.max(boot + Duration::from_secs(1));
        std::fs::File::options()
            .write(true)
            .open(&pid)
            .unwrap()
            .set_modified(written)
            .unwrap();
        clear_kernels(&dir);
        assert_left_alone(newcomer);
        assert!(!dir.exists());
    }
}
