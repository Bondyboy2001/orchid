//! The error every command returns, shaped for the UI.

use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(tag = "kind", content = "message", rename_all = "camelCase")]
pub enum CmdError {
    /// No vault is open.
    NoVault,
    InvalidPath(String),
    NotFound(String),
    AlreadyExists(String),
    NotText(String),
    Io(String),
    /// Run file: no program for the file, or it couldn't be started.
    CantRun(String),
    /// Format code: its formatter failed (often, the code doesn't parse).
    CantFormat(String),
    /// Anything unexpected, including a caught panic.
    Internal(String),
}

pub type CmdResult<T> = Result<T, CmdError>;

/// Run a command body, turning a panic into `CmdError::Internal` so one bad
/// call can't take the app down.
pub fn guard<T>(f: impl FnOnce() -> CmdResult<T>) -> CmdResult<T> {
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)) {
        Ok(r) => r,
        Err(panic) => {
            let msg = panic
                .downcast_ref::<&str>()
                .map(std::string::ToString::to_string)
                .or_else(|| panic.downcast_ref::<String>().cloned())
                .unwrap_or_else(|| "unknown panic".into());
            Err(CmdError::Internal(format!("panic: {msg}")))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serializes_with_kind() {
        let e = CmdError::NotFound("a.md".into());
        assert_eq!(
            serde_json::to_string(&e).unwrap(),
            r#"{"kind":"notFound","message":"a.md"}"#
        );
        assert_eq!(
            serde_json::to_string(&CmdError::NoVault).unwrap(),
            r#"{"kind":"noVault"}"#
        );
    }

    #[test]
    fn guard_turns_panics_into_errors() {
        let r: CmdResult<()> = guard(|| panic!("boom"));
        assert_eq!(r, Err(CmdError::Internal("panic: boom".into())));
        assert_eq!(guard(|| Ok(7)), Ok(7));
    }
}
