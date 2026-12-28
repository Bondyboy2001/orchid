//! What the system knows of a running process.

use std::path::PathBuf;

/// The processes `pid` has started; None if there are too many to list.
#[cfg(target_os = "macos")]
pub(crate) fn children(pid: i32) -> Option<Vec<i32>> {
    let mut found = vec![0i32; 256];
    // SAFETY: the kernel writes at most the size it is told of.
    let count = unsafe {
        libc::proc_listchildpids(
            pid,
            found.as_mut_ptr().cast(),
            std::mem::size_of_val(&found[..]) as libc::c_int,
        )
    };
    let count = usize::try_from(count).ok().filter(|&n| n < found.len())?;
    found.truncate(count);
    Some(found)
}

/// The program process `pid` runs.
#[cfg(target_os = "macos")]
pub(crate) fn program_path(pid: i32) -> Option<PathBuf> {
    use std::os::unix::ffi::OsStringExt;
    let mut path = vec![0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    // SAFETY: the kernel writes at most the size it is told of.
    let len = unsafe { libc::proc_pidpath(pid, path.as_mut_ptr().cast(), path.len() as u32) };
    path.truncate(usize::try_from(len).ok().filter(|&n| n > 0)?);
    Some(std::ffi::OsString::from_vec(path).into())
}

/// The processes `pid` has started, each listed under the thread it came of.
#[cfg(all(unix, not(target_os = "macos")))]
pub(crate) fn children(pid: i32) -> Option<Vec<i32>> {
    let mut found = Vec::new();
    for thread in std::fs::read_dir(format!("/proc/{pid}/task")).ok()? {
        // (One that has just ended has none.)
        let started = std::fs::read_to_string(thread.ok()?.path().join("children"));
        for child in started.unwrap_or_default().split_whitespace() {
            found.push(child.parse().ok()?);
        }
    }
    Some(found)
}

/// The program process `pid` runs.
#[cfg(all(unix, not(target_os = "macos")))]
pub(crate) fn program_path(pid: i32) -> Option<PathBuf> {
    std::fs::read_link(format!("/proc/{pid}/exe")).ok()
}

/// The files process `pid` has mapped into memory, one for each part mapped.
#[cfg(target_os = "macos")]
pub(crate) fn mapped_files(pid: i32) -> Vec<PathBuf> {
    use std::os::unix::ffi::OsStrExt;

    // Both from <sys/proc_info.h>; the struct is `proc_regionwithpathinfo`.
    const PROC_PIDREGIONPATHINFO: libc::c_int = 8;
    #[repr(C)]
    struct Region {
        protection: [u32; 4],
        offset: u64,
        counts: [u32; 14],
        address: u64,
        size: u64,
        file: libc::vnode_info_path,
    }

    let mut files = Vec::new();
    let mut at = 0u64;
    let size = std::mem::size_of::<Region>();
    loop {
        // SAFETY: plain integers and bytes, for which zeros are valid; the
        // kernel writes at most the `size` bytes it is told of.
        let (region, got) = unsafe {
            let mut region: Region = std::mem::zeroed();
            let got = libc::proc_pidinfo(
                pid,
                PROC_PIDREGIONPATHINFO,
                at,
                (&raw mut region).cast(),
                size as libc::c_int,
            );
            (region, got)
        };
        if usize::try_from(got) != Ok(size) {
            return files;
        }
        let path = region.file.vip_path.as_flattened();
        // SAFETY: `c_char` and `u8` are the same size, and any byte is valid.
        let path = unsafe { std::slice::from_raw_parts(path.as_ptr().cast::<u8>(), path.len()) };
        let len = path.iter().position(|&b| b == 0).unwrap_or(path.len());
        if len > 0 {
            files.push(std::ffi::OsStr::from_bytes(&path[..len]).into());
        }
        match region.address.checked_add(region.size) {
            Some(next) if next > at => at = next,
            _ => return files,
        }
    }
}

/// The files process `pid` has mapped into memory, one for each part mapped.
#[cfg(all(unix, not(target_os = "macos")))]
pub(crate) fn mapped_files(pid: i32) -> Vec<PathBuf> {
    let maps = std::fs::read_to_string(format!("/proc/{pid}/maps")).unwrap_or_default();
    // The path, which may have spaces, is what's from the first slash on; the
    // rest of a line (addresses, device, inode) has none.
    let path = |line: &str| line.find('/').map(|at| PathBuf::from(&line[at..]));
    maps.lines().filter_map(path).collect()
}
