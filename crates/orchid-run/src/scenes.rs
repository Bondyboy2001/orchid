//! A note's ```manim blocks, drawn as diagrams are: each block's scenes
//! render once, in the background, into a cache kept by its source and its
//! note's folder (where the scene finds its images), so the note shows its
//! videos at once from then on, across launches.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};

use parking_lot::Mutex;
use serde::Serialize;

use crate::run::{Cell, RunOutput, Runs, SCENE_RUN, scene_source};
use orchid_api::error::{CmdError, CmdResult};

/// A video or picture a block rendered, by absolute path.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct Scene {
    pub path: String,
    pub mime: String,
}

pub struct Scenes {
    /// `<app cache>/scenes`: one folder per block rendered.
    dir: PathBuf,
    seq: AtomicU32,
    /// One render at a time: manim's partial-movie cache is shared.
    busy: Mutex<()>,
}

impl Scenes {
    pub fn new(dir: PathBuf) -> Scenes {
        Scenes {
            dir,
            seq: AtomicU32::new(0),
            busy: Mutex::new(()),
        }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// The scenes `code` renders, run in `folder`: from the cache, or made
    /// now. A block that fails is an error with what manim printed.
    pub fn render(&self, runs: &Runs, folder: &Path, code: &str) -> CmdResult<Vec<Scene>> {
        let mut bytes = folder.as_os_str().as_encoded_bytes().to_vec();
        bytes.push(0);
        bytes.extend_from_slice(code.as_bytes());
        let done = self.dir.join(orchid_api::hash::fnv1a_64_hex(&bytes));
        if let Some(scenes) = cached(&done) {
            return Ok(scenes);
        }
        let _busy = self.busy.lock();
        if let Some(scenes) = cached(&done) {
            return Ok(scenes);
        }
        let n = self.seq.fetch_add(1, Ordering::Relaxed);
        let work = self.dir.join(format!("{n}.part"));
        let _ = std::fs::remove_dir_all(&work);
        std::fs::create_dir_all(&work).map_err(|e| CmdError::Io(e.to_string()))?;
        let file = work.join("scene.py");
        std::fs::write(&file, scene_source(code).as_bytes())
            .map_err(|e| CmdError::Io(e.to_string()))?;
        let made = Mutex::new(Vec::new());
        let printed = Mutex::new(String::new());
        let cell = Cell {
            folder,
            rust_warnings: true,
        };
        let exit = runs.run_in(SCENE_RUN | n, &file, Some(&cell), None, &|o| match o {
            RunOutput::Media { path, mime } => made.lock().push((PathBuf::from(path), mime)),
            RunOutput::Stdout { text } | RunOutput::Stderr { text } => {
                printed.lock().push_str(&text)
            }
            _ => {}
        });
        let made = made.into_inner();
        let result = match exit {
            Ok(exit) if exit.code == Some(0) && !made.is_empty() => {
                // Numbered, so the folder lists them in the order of the scenes.
                for (i, (path, _)) in made.iter().enumerate() {
                    let name = path.file_name().unwrap_or_default().to_string_lossy();
                    let _ = std::fs::rename(path, work.join(format!("{i:03}-{name}")));
                }
                let _ = std::fs::remove_file(&file);
                let _ = std::fs::remove_dir_all(&done);
                std::fs::rename(&work, &done).map_err(|e| CmdError::Io(e.to_string()))?;
                Ok(cached(&done).unwrap_or_default())
            }
            Ok(_) => {
                let printed = printed.into_inner();
                Err(CmdError::CantRun(if printed.trim().is_empty() {
                    "The block rendered no scene.".into()
                } else {
                    printed
                }))
            }
            Err(e) => Err(e),
        };
        let _ = std::fs::remove_dir_all(&work);
        result
    }
}

/// The scenes rendered into `dir`, in order, or None if it holds none.
fn cached(dir: &Path) -> Option<Vec<Scene>> {
    let mut paths: Vec<PathBuf> = std::fs::read_dir(dir)
        .ok()?
        .flatten()
        .map(|e| e.path())
        .collect();
    paths.sort();
    let scenes: Vec<Scene> = paths
        .into_iter()
        .filter_map(|path| {
            let mime = crate::work::media_mime(&path)?;
            Some(Scene {
                path: path.to_string_lossy().into_owned(),
                mime: mime.into(),
            })
        })
        .collect();
    (!scenes.is_empty()).then_some(scenes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_block_renders_once_then_comes_from_the_cache() {
        let runs = Runs::new(&tempfile::tempdir().unwrap().keep(), None);
        if crate::run::find_program("manim", runs.search_path()).is_none() {
            eprintln!("manim isn't installed; skipped");
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let scenes = Scenes::new(dir.path().join("scenes"));
        let code =
            "class Dot1(Scene):\n    def construct(self):\n        self.play(Create(Dot()))\n";
        let first = scenes.render(&runs, dir.path(), code).unwrap();
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].mime, "video/mp4");
        assert!(Path::new(&first[0].path).is_file());
        assert_eq!(scenes.render(&runs, dir.path(), code).unwrap(), first);
        let err = scenes.render(
            &runs,
            dir.path(),
            "class Bad(Scene):\n    def construct(self):\n        nope()\n",
        );
        assert!(matches!(err, Err(CmdError::CantRun(text)) if text.contains("nope")));
    }
}
