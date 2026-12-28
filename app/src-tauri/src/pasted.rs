//! Images pasted into the copilot's message box, kept with the app (never in
//! the vault): `<cache>/pasted/Pasted image <n>.<ext>`. The agent is given
//! the file along with the image itself. A week on, they go (`prune`).

use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use orchid_api::{CmdError, CmdResult};

pub struct Pasted {
    dir: PathBuf,
}

impl Pasted {
    /// Stored under `cache_dir/pasted`.
    pub fn new(cache_dir: &Path) -> Pasted {
        Pasted {
            dir: cache_dir.join("pasted"),
        }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// Delete the images pasted more than `age` ago: by then the chats
    /// they went with have had them.
    pub fn prune(&self, age: Duration) {
        orchid_api::fs::prune_older_than(&self.dir, SystemTime::now(), age);
    }

    /// Write `bytes` as a new image with extension `ext` (`png` if it isn't
    /// a plain one); returns the file.
    pub fn save(&self, ext: &str, bytes: &[u8]) -> CmdResult<PathBuf> {
        let ext = if !ext.is_empty()
            && ext.len() <= 5
            && ext.chars().all(|c| c.is_ascii_alphanumeric())
        {
            ext.to_ascii_lowercase()
        } else {
            "png".to_string()
        };
        let file = (1..)
            .map(|n| self.dir.join(format!("Pasted image {n}.{ext}")))
            .find(|f| !f.exists())
            .expect("a free name");
        orchid_api::fs::write_whole(&file, bytes).map_err(|e| CmdError::Io(e.to_string()))?;
        Ok(file)
    }
}

/// Save an image pasted into the copilot's message box; returns the file's
/// absolute path. Sent like `create_attachment`: raw body, the image's
/// extension in the `path` header.
#[tauri::command]
pub async fn pasted_image_save<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    request: tauri::ipc::Request<'_>,
) -> CmdResult<String> {
    use tauri::Manager as _;
    let (ext, bytes) = crate::commands::raw_file(&request, "pasted_image_save")?;
    let bytes = bytes.to_vec();
    crate::commands::blocking(move || {
        Ok(app
            .state::<crate::shell::Shell>()
            .pasted
            .save(&ext, &bytes)?
            .display()
            .to_string())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_paste_gets_a_new_file_and_odd_extensions_become_png() {
        let cache = tempfile::tempdir().unwrap();
        let pasted = Pasted::new(cache.path());
        let a = pasted.save("png", b"one").unwrap();
        let b = pasted.save("PNG", b"two").unwrap();
        assert_eq!(a, cache.path().join("pasted/Pasted image 1.png"));
        assert_eq!(b, cache.path().join("pasted/Pasted image 2.png"));
        assert_eq!(std::fs::read(&a).unwrap(), b"one");
        assert_eq!(
            pasted.save("jpeg", b"x").unwrap(),
            cache.path().join("pasted/Pasted image 1.jpeg")
        );
        assert_eq!(
            pasted.save("../x", b"x").unwrap(),
            cache.path().join("pasted/Pasted image 3.png")
        );
    }

    #[test]
    fn prune_deletes_only_the_old_images() {
        let cache = tempfile::tempdir().unwrap();
        let pasted = Pasted::new(cache.path());
        let old = pasted.save("png", b"old").unwrap();
        let new = pasted.save("png", b"new").unwrap();
        let week = Duration::from_secs(7 * 24 * 60 * 60);
        std::fs::File::options()
            .write(true)
            .open(&old)
            .unwrap()
            .set_modified(SystemTime::now() - week - Duration::from_secs(60))
            .unwrap();
        pasted.prune(week);
        assert!(!old.exists());
        assert!(new.exists());
        // Its name is free again.
        assert_eq!(pasted.save("png", b"x").unwrap(), old);
        // No folder yet: nothing to do.
        Pasted::new(&cache.path().join("none")).prune(week);
    }
}
