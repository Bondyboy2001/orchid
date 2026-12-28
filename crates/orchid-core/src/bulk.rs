//! A folder's entries with their types, sizes, times and flags, read with
//! macOS's `getattrlistbulk`: one call for many entries, where `read_dir`
//! costs an `lstat` each.

use std::cell::RefCell;
use std::ffi::CString;
use std::mem::size_of;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::ffi::OsStrExt;
use std::path::Path;

use crate::paths;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BulkKind {
    Folder,
    File,
    /// Links, sockets, …
    Other,
}

pub struct BulkEntry<'a> {
    pub name: &'a str,
    pub kind: BulkKind,
    pub size: u64,
    /// Since the epoch; 0 if before it.
    pub mtime_ns: i64,
    /// `paths::is_dataless`.
    pub dataless: bool,
    pub dev: u64,
    pub ino: u64,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct AttrReference {
    attr_dataoffset: i32,
    attr_length: u32,
}

/// One packed entry: attributes follow each other in the order asked for,
/// only those the entry has.
struct Fields<'a> {
    entry: &'a [u8],
    at: usize,
}

impl Fields<'_> {
    /// The next attribute, if `returned` says the entry has it.
    fn next<T: Copy>(&mut self, returned: u32, attribute: u32) -> Option<T> {
        (returned & attribute != 0).then(|| self.read())?
    }

    fn read<T: Copy>(&mut self) -> Option<T> {
        if self.at + size_of::<T>() > self.entry.len() {
            return None;
        }
        // SAFETY: in bounds (checked above), and `T` is one of the plain C
        // types `getattrlistbulk` packs, for which any bytes are valid.
        let value = unsafe { std::ptr::read_unaligned(self.entry.as_ptr().add(self.at).cast()) };
        self.at += size_of::<T>();
        Some(value)
    }
}

/// `each` for every entry of `dir`, hidden ones too, in no order. Names that
/// aren't UTF-8 are left out; a folder that can't be read has none.
pub fn read_dir_bulk(dir: &Path, mut each: impl FnMut(BulkEntry)) {
    thread_local! {
        static BUF: RefCell<Vec<u8>> = RefCell::new(vec![0u8; 64 * 1024]);
    }
    let Ok(c_path) = CString::new(dir.as_os_str().as_bytes()) else {
        return;
    };
    // SAFETY: `c_path` is a valid NUL-terminated path.
    let fd = unsafe {
        libc::open(
            c_path.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        return;
    }
    // SAFETY: just opened, and owned by nothing else.
    let fd = unsafe { OwnedFd::from_raw_fd(fd) };

    // SAFETY: `attrlist` is a plain C struct where all-zeroes is valid.
    let mut wanted: libc::attrlist = unsafe { std::mem::zeroed() };
    wanted.bitmapcount = libc::ATTR_BIT_MAP_COUNT;
    wanted.commonattr = libc::ATTR_CMN_RETURNED_ATTRS
        | libc::ATTR_CMN_NAME
        | libc::ATTR_CMN_DEVID
        | libc::ATTR_CMN_OBJTYPE
        | libc::ATTR_CMN_MODTIME
        | libc::ATTR_CMN_FLAGS
        | libc::ATTR_CMN_FILEID;
    wanted.fileattr = libc::ATTR_FILE_DATALENGTH;

    BUF.with_borrow_mut(|buf| {
        loop {
            // SAFETY: `fd` is an open folder, `wanted` is initialized, and
            // `buf` is writable for `buf.len()` bytes.
            let count = unsafe {
                libc::getattrlistbulk(
                    fd.as_raw_fd(),
                    (&raw mut wanted).cast(),
                    buf.as_mut_ptr().cast(),
                    buf.len(),
                    0,
                )
            };
            if count <= 0 {
                break;
            }
            let mut rest = buf.as_slice();
            for _ in 0..count {
                let Some(length) = rest.first_chunk().map(|b| u32::from_ne_bytes(*b) as usize)
                else {
                    break;
                };
                if length == 0 || length > rest.len() {
                    break;
                }
                let (entry, after) = rest.split_at(length);
                rest = after;
                if let Some(entry) = parse(entry) {
                    each(entry);
                }
            }
        }
    });
}

/// An entry as packed: its length, the attributes it has, then those.
fn parse(entry: &[u8]) -> Option<BulkEntry<'_>> {
    const VREG: u32 = 1;
    const VDIR: u32 = 2;

    let mut fields = Fields {
        entry,
        at: size_of::<u32>(),
    };
    let returned: libc::attribute_set_t = fields.read()?;
    let common = returned.commonattr;
    let name_at = fields.at;
    let name: AttrReference = fields.next(common, libc::ATTR_CMN_NAME)?;
    let start = name_at.checked_add_signed(name.attr_dataoffset as isize)?;
    let name = entry.get(start..start.checked_add(name.attr_length as usize)?)?;
    let name = std::str::from_utf8(name.split(|&b| b == 0).next()?).ok()?;
    if name.is_empty() {
        return None;
    }
    let dev: Option<libc::dev_t> = fields.next(common, libc::ATTR_CMN_DEVID);
    let kind: Option<u32> = fields.next(common, libc::ATTR_CMN_OBJTYPE);
    let mtime: Option<libc::timespec> = fields.next(common, libc::ATTR_CMN_MODTIME);
    let flags: Option<u32> = fields.next(common, libc::ATTR_CMN_FLAGS);
    let ino: Option<u64> = fields.next(common, libc::ATTR_CMN_FILEID);
    let size: Option<libc::off_t> = fields.next(returned.fileattr, libc::ATTR_FILE_DATALENGTH);
    Some(BulkEntry {
        name,
        kind: match kind {
            Some(VDIR) => BulkKind::Folder,
            Some(VREG) => BulkKind::File,
            _ => BulkKind::Other,
        },
        size: size.unwrap_or(0) as u64,
        mtime_ns: mtime.filter(|t| t.tv_sec >= 0).map_or(0, |t| {
            t.tv_sec
                .saturating_mul(1_000_000_000)
                .saturating_add(t.tv_nsec)
        }),
        dataless: flags.is_some_and(|f| f & paths::DATALESS_FLAGS != 0),
        dev: dev.unwrap_or(0) as u64,
        ino: ino.unwrap_or(0),
    })
}
