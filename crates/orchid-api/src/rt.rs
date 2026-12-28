//! The async runtime domain code runs on, so it needn't depend on the shell.
//!
//! The shell calls [`set`] once at startup with its own runtime's handle;
//! until then (unit tests, tools) a runtime of this crate's own is used.

use std::future::Future;
use std::sync::OnceLock;

use tokio::runtime::{Builder, Handle, Runtime};
use tokio::task::JoinHandle;

static SHELL: OnceLock<Handle> = OnceLock::new();
static FALLBACK: OnceLock<Runtime> = OnceLock::new();

/// Use `handle` from now on. Only the first call counts.
pub fn set(handle: Handle) {
    let _ = SHELL.set(handle);
}

fn handle() -> &'static Handle {
    SHELL.get().unwrap_or_else(|| {
        FALLBACK
            .get_or_init(|| {
                Builder::new_multi_thread()
                    .enable_all()
                    .build()
                    .expect("the async runtime starts")
            })
            .handle()
    })
}

/// Run `future` in the background.
pub fn spawn<F>(future: F) -> JoinHandle<F::Output>
where
    F: Future + Send + 'static,
    F::Output: Send + 'static,
{
    handle().spawn(future)
}

/// Wait for `future` from a thread that is not a runtime worker.
pub fn block_on<F: Future>(future: F) -> F::Output {
    handle().block_on(future)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn runs_futures_without_a_shell() {
        assert_eq!(block_on(async { 1 + 1 }), 2);
        let task = spawn(async { 7 });
        assert_eq!(block_on(task).unwrap(), 7);
    }
}
