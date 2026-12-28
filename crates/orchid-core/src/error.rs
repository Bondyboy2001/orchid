use std::path::PathBuf;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("io error at {path}: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("database error: {0}")]
    Db(#[from] rusqlite::Error),
    #[error("search index error: {0}")]
    Search(String),
    #[error("invalid vault path: {0}")]
    InvalidPath(String),
    #[error("not found: {0}")]
    NotFound(String),
    #[error("not a text file: {0}")]
    NotText(String),
    #[error("already exists: {0}")]
    AlreadyExists(String),
    #[error("Unlock “{0}” before deleting it.")]
    LockedFolder(String),
    #[error("file watcher error: {0}")]
    Watch(String),
    #[error("cancelled")]
    Cancelled,
    /// A search pattern that doesn't parse (shown as is).
    #[error("{0}")]
    BadPattern(String),
}

pub type Result<T> = std::result::Result<T, Error>;

/// Attach a path to an io::Error.
pub fn io_err(path: impl Into<PathBuf>) -> impl FnOnce(std::io::Error) -> Error {
    let path = path.into();
    move |source| Error::Io { path, source }
}

/// Like `io_err`, but a file that isn't there is `NotFound(rel)`.
pub fn missing_or_io<'a>(
    rel: &'a str,
    abs: &'a std::path::Path,
) -> impl FnOnce(std::io::Error) -> Error + 'a {
    move |source| match source.kind() {
        std::io::ErrorKind::NotFound => Error::NotFound(rel.to_string()),
        _ => Error::Io {
            path: abs.to_path_buf(),
            source,
        },
    }
}
