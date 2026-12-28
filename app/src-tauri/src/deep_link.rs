//! `orchid://open?path=<percent-encoded absolute path to a .md file>` and
//! `orchid://new?file=<relpath>&vault=<name>&clipboard&content=<text>`:
//! another app (Orchid OCR, Orchid Clipper) asks Orchid to open or create a
//! note. The shell keeps the latest request (`Shell::request_open`) and tells
//! the UI, which takes it with `take_open_request` once its vault is showing.

use std::path::{Path, PathBuf};

use orchid_core::IfExists;
use percent_encoding::percent_decode_str;
use tauri::{AppHandle, Emitter, Manager, Runtime, Url};

use crate::CoreResultExt as _;
use crate::shell::Shell;
use orchid_api::{CmdError, CmdResult};

/// Sent (no payload) when a link asks for a note.
pub const EVENT: &str = "open-requested";

/// The percent-decoded value of `key` in `url`. Not `query_pairs`, which would
/// also read `+` as a space.
fn query_param(url: &Url, key: &str) -> Option<String> {
    let prefix = format!("{key}=");
    url.query()?
        .split('&')
        .find_map(|pair| pair.strip_prefix(&prefix))
        .and_then(|v| percent_decode_str(v).decode_utf8().ok())
        .map(|s| s.into_owned())
}

fn has_flag(url: &Url, key: &str) -> bool {
    url.query().unwrap_or_default().split('&').any(|pair| {
        pair == key
            || pair
                .strip_prefix(&format!("{key}="))
                .is_some_and(|v| v == "true" || v == "1")
    })
}

/// The clipboard's text. On macOS, read from the pasteboard itself: `pbpaste` costs a
/// process (50–70 ms before the note opens) and, without a UTF-8 `LANG`,
/// garbles anything past ASCII.
fn read_clipboard() -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        use objc2::msg_send;
        use objc2::rc::autoreleasepool;
        use objc2::runtime::{AnyClass, AnyObject};
        // SAFETY: NSPasteboard and NSString exist on every macOS; every
        // object is null-checked, and the text copied out before the pool
        // that holds it drains.
        autoreleasepool(|_| unsafe {
            let board: *mut AnyObject =
                msg_send![AnyClass::get(c"NSPasteboard")?, generalPasteboard];
            let kind: *mut AnyObject = msg_send![
                AnyClass::get(c"NSString")?,
                stringWithUTF8String: c"public.utf8-plain-text".as_ptr()
            ];
            if board.is_null() || kind.is_null() {
                return None;
            }
            let text: *mut AnyObject = msg_send![board, stringForType: kind];
            if text.is_null() {
                return None;
            }
            let utf8: *const std::ffi::c_char = msg_send![text, UTF8String];
            (!utf8.is_null()).then(|| {
                std::ffi::CStr::from_ptr(utf8)
                    .to_string_lossy()
                    .into_owned()
            })
        })
    }
    // Read on a thread of its own: the app that copied hands the text over
    // itself, so one that has hung would otherwise hang Orchid too.
    #[cfg(target_os = "linux")]
    {
        let (sender, receiver) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let text = arboard::Clipboard::new().and_then(|mut board| board.get_text());
            let _ = sender.send(text);
        });
        receiver
            .recv_timeout(std::time::Duration::from_secs(3))
            .ok()?
            .ok()
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    None
}

/// Resolve the target vault for `orchid://new`: match `vault` by folder name
/// against the open vault or known vaults, otherwise use the open vault or the
/// first known vault.
fn target_vault(
    vault_name: Option<&str>,
    open: Option<&Path>,
    known: &[PathBuf],
) -> Option<PathBuf> {
    if let Some(name) = vault_name.filter(|s| !s.is_empty()) {
        let matches = |p: &Path| {
            p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.eq_ignore_ascii_case(name))
        };
        if let Some(open) = open.filter(|p| matches(p)) {
            return Some(open.to_path_buf());
        }
        if let Some(found) = known.iter().find(|p| matches(p)) {
            return Some(found.clone());
        }
    }
    open.map(Path::to_path_buf)
        .or_else(|| known.first().cloned())
}

/// Create or update a note in `vault` from an `orchid://new?file=…` URL.
pub fn create_note(
    url: &Url,
    open: Option<&Path>,
    known: &[PathBuf],
    clipboard: Option<String>,
) -> CmdResult<PathBuf> {
    let invalid = || CmdError::InvalidPath(url.to_string());
    if url.host_str() != Some("new") {
        return Err(invalid());
    }
    let raw_file = query_param(url, "file").ok_or_else(invalid)?;
    let trimmed = raw_file.trim().trim_start_matches('/');
    if trimmed.is_empty() {
        return Err(invalid());
    }
    let rel_str = if trimmed.to_ascii_lowercase().ends_with(".md") {
        trimmed.to_string()
    } else {
        format!("{trimmed}.md")
    };
    let vault_param = query_param(url, "vault");
    let vault = target_vault(vault_param.as_deref(), open, known)
        .ok_or_else(|| CmdError::NotFound("no vault open".into()))?;

    let content = if has_flag(url, "clipboard") {
        clipboard
            .filter(|s| !s.is_empty())
            .or_else(|| query_param(url, "content"))
            .unwrap_or_default()
    } else {
        query_param(url, "content").unwrap_or_default()
    };

    let if_exists = if has_flag(url, "append") {
        IfExists::Append
    } else if has_flag(url, "prepend") {
        IfExists::Prepend
    } else if has_flag(url, "overwrite") {
        IfExists::Replace
    } else {
        IfExists::Number
    };
    let written =
        orchid_core::write_under_root(&vault, &rel_str, &content, if_exists).into_cmd()?;
    vault
        .join(written)
        .canonicalize()
        .map_err(|e| CmdError::Io(e.to_string()))
}

/// The note `url` asks for: its `path`, percent-decoded, which must be the
/// absolute path of an existing `.md` file. Returned canonical, as vault
/// roots are, so it can be matched against them.
pub fn note_of(url: &Url) -> CmdResult<PathBuf> {
    let invalid = || CmdError::InvalidPath(url.to_string());
    if url.host_str() != Some("open") {
        return Err(invalid());
    }
    let path = query_param(url, "path").ok_or_else(invalid)?;
    let path = Path::new(&path);
    let is_md = path
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("md"));
    if !path.is_absolute() || !is_md {
        return Err(CmdError::InvalidPath(path.display().to_string()));
    }
    match path.canonicalize() {
        Ok(note) if note.is_file() => Ok(note),
        _ => Err(CmdError::NotFound(path.display().to_string())),
    }
}

/// The vault to show `note` in: the `open` one if it holds the note, else
/// the deepest of the `known` (recent) vaults that does, else
/// the note's own folder.
pub fn vault_for(note: &Path, open: Option<&Path>, known: &[PathBuf]) -> PathBuf {
    if let Some(open) = open
        && note.starts_with(open)
    {
        return open.to_path_buf();
    }
    known
        .iter()
        .filter(|root| note.starts_with(root))
        .max_by_key(|root| root.components().count())
        .cloned()
        .unwrap_or_else(|| note.parent().unwrap_or(note).to_path_buf())
}

/// Links macOS asked Orchid to open (at launch or while running): keep the
/// last `orchid://` one for the UI, tell it, and bring the window forward.
pub fn received<R: Runtime>(app: &AppHandle<R>, urls: Vec<Url>) {
    let Some(url) = urls.into_iter().rfind(|u| u.scheme() == "orchid") else {
        return;
    };
    let shell = app.state::<Shell>();
    let silent = has_flag(&url, "silent");
    let result = if url.host_str() == Some("new") {
        let open = shell.info().map(|v| PathBuf::from(v.root));
        let clip = if has_flag(&url, "clipboard") {
            read_clipboard()
        } else {
            None
        };
        let has_embedded = clip
            .as_deref()
            .is_some_and(crate::clip_post::has_data_image_url)
            || query_param(&url, "content")
                .as_deref()
                .is_some_and(crate::clip_post::has_data_image_url);
        let created = create_note(&url, open.as_deref(), &shell.known_vaults(), clip);
        if let Ok(note_path) = created {
            if !has_embedded {
                show(app, Ok(note_path.clone()), silent);
            }
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                let initial = if has_embedded {
                    let md = crate::clip_post::save_embedded_images(&app, &note_path).await;
                    show(&app, Ok(note_path.clone()), silent);
                    md
                } else {
                    None
                };
                // A link that launched Orchid comes before the vault is open.
                for _ in 0..50 {
                    if app.state::<Shell>().info().is_some() {
                        break;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                }
                crate::clip_post::polish_clipped_note(app, note_path, initial).await;
            });
            return;
        }
        created
    } else {
        note_of(&url)
    };
    show(app, result, silent);
}

/// Tells the UI to open a link's note, and brings the window forward.
fn show<R: Runtime>(app: &AppHandle<R>, result: CmdResult<PathBuf>, silent: bool) {
    app.state::<Shell>().request_open(result);
    let _ = app.emit_to(crate::windows::MAIN, EVENT, ());
    if !silent && let Some(window) = app.get_window(crate::windows::MAIN) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vault_for_prefers_the_open_vault_then_the_deepest_known_then_the_folder() {
        let p = PathBuf::from;
        let note = p("/Users/me/Notes/OCR/Scans/page.md");
        let known = [
            p("/Users/me/Notes"),
            p("/Users/me/Notes/OCR"),
            p("/Users/me/Other"),
        ];
        assert_eq!(
            vault_for(&note, Some(Path::new("/Users/me/Notes")), &known),
            p("/Users/me/Notes"),
            "the open vault holds it"
        );
        assert_eq!(
            vault_for(&note, Some(Path::new("/Users/me/Other")), &known),
            p("/Users/me/Notes/OCR"),
            "the deepest known vault"
        );
        assert_eq!(vault_for(&note, None, &known), p("/Users/me/Notes/OCR"));
        // Whole components only: `/Users/me/Notes/OC` doesn't hold it.
        assert_eq!(
            vault_for(&note, Some(Path::new("/Users/me/Notes/OC")), &[]),
            p("/Users/me/Notes/OCR/Scans"),
            "no vault holds it: its folder"
        );
    }

    #[test]
    fn note_of_takes_an_existing_md_file_by_absolute_path() {
        let dir = tempfile::tempdir().unwrap();
        let note = dir.path().canonicalize().unwrap().join("My note+1 é.md");
        std::fs::write(&note, "x").unwrap();
        let link = |path: &str| {
            let encoded =
                percent_encoding::utf8_percent_encode(path, percent_encoding::NON_ALPHANUMERIC);
            Url::parse(&format!("orchid://open?path={encoded}")).unwrap()
        };
        assert_eq!(note_of(&link(note.to_str().unwrap())), Ok(note.clone()));
        let raw = format!("orchid://open?path={}", note.display()).replace(' ', "%20");
        assert_eq!(
            note_of(&Url::parse(&raw).unwrap()),
            Ok(note.clone()),
            "a bare + is a +"
        );
        let missing = dir.path().join("gone.md");
        assert!(matches!(
            note_of(&link(missing.to_str().unwrap())),
            Err(CmdError::NotFound(_))
        ));
        let txt = dir.path().join("a.txt");
        std::fs::write(&txt, "x").unwrap();
        assert!(matches!(
            note_of(&link(txt.to_str().unwrap())),
            Err(CmdError::InvalidPath(_))
        ));
        assert!(matches!(
            note_of(&link("relative/n.md")),
            Err(CmdError::InvalidPath(_))
        ));
        let folder = dir.path().join("folder.md");
        std::fs::create_dir(&folder).unwrap();
        assert!(matches!(
            note_of(&link(folder.to_str().unwrap())),
            Err(CmdError::NotFound(_))
        ));
        for bad in [
            "orchid://open",
            "orchid://edit?path=%2Fa.md",
            "orchid://open?file=%2Fa.md",
        ] {
            assert!(
                matches!(
                    note_of(&Url::parse(bad).unwrap()),
                    Err(CmdError::InvalidPath(_))
                ),
                "{bad}"
            );
        }
    }

    #[test]
    fn create_note_writes_new_note_from_clipboard_or_content_and_avoids_clobbering() {
        let dir = tempfile::tempdir().unwrap();
        let vault = dir.path().canonicalize().unwrap();
        let u = Url::parse("orchid://new?file=Clippings%2FMy%20Post&clipboard&content=fallback")
            .unwrap();
        let created = create_note(&u, Some(&vault), &[], Some("# My Post\n\nBody".into())).unwrap();
        assert_eq!(created, vault.join("Clippings/My Post.md"));
        assert_eq!(
            std::fs::read_to_string(&created).unwrap(),
            "# My Post\n\nBody"
        );

        // Second create with same name creates "My Post 1.md".
        let second = create_note(&u, Some(&vault), &[], Some("second".into())).unwrap();
        assert_eq!(second, vault.join("Clippings/My Post 1.md"));

        // Overwrite replaces in place.
        let ow = Url::parse("orchid://new?file=Clippings%2FMy%20Post&overwrite=true&content=fresh")
            .unwrap();
        let replaced = create_note(&ow, Some(&vault), &[], None).unwrap();
        assert_eq!(replaced, created);
        assert_eq!(std::fs::read_to_string(&replaced).unwrap(), "fresh");

        // Parent traversal is rejected.
        let bad = Url::parse("orchid://new?file=..%2Fescape&content=x").unwrap();
        assert!(matches!(
            create_note(&bad, Some(&vault), &[], None),
            Err(CmdError::InvalidPath(_))
        ));
    }

    #[test]
    fn adding_to_a_note_keeps_it_and_refuses_one_that_is_not_text() {
        let dir = tempfile::tempdir().unwrap();
        let vault = dir.path().canonicalize().unwrap();
        let note = vault.join("Log.md");
        let add = |how: &str, text: &str| {
            let url = format!("orchid://new?file=Log&{how}&content={text}");
            create_note(&Url::parse(&url).unwrap(), Some(&vault), &[], None)
        };
        assert_eq!(add("append", "one"), Ok(note.clone()));
        add("append", "two").unwrap();
        add("prepend", "zero").unwrap();
        assert_eq!(
            std::fs::read_to_string(&note).unwrap(),
            "zero\n\none\n\ntwo"
        );

        let latin1 = b"caf\xe9 notes";
        std::fs::write(&note, latin1).unwrap();
        for how in ["append", "prepend"] {
            assert!(matches!(add(how, "new"), Err(CmdError::NotText(_))));
            assert_eq!(std::fs::read(&note).unwrap(), latin1);
        }
    }
}
