//! Bounded-time subprocess execution for TeX passes and headless Chrome PDF printing.

use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use orchid_api::process::{isolate_process_group, kill_group};

/// Maximum duration before a compile or print process is terminated.
pub(crate) const LIMIT: Duration = Duration::from_secs(60);

/// Run `command` to completion or kill its process group at `deadline`.
pub(crate) fn run_with_timeout(mut command: Command, deadline: Instant) -> Result<(), String> {
    command.stdin(Stdio::null());
    wait(&mut spawn(command)?, deadline)
}

/// Start `command` in its own process group with stdout/stderr silenced.
pub(crate) fn spawn(mut command: Command) -> Result<Child, String> {
    command.stdout(Stdio::null()).stderr(Stdio::null());
    isolate_process_group(&mut command);
    command.spawn().map_err(|e| e.to_string())
}

/// Wait for `child` to exit or kill its process group at `deadline`.
pub(crate) fn wait(child: &mut Child, deadline: Instant) -> Result<(), String> {
    let pid = child.id() as i32;
    let state = Arc::new((Mutex::new((false, false)), Condvar::new()));
    let watchdog_state = Arc::clone(&state);
    let watchdog = std::thread::spawn(move || {
        let (lock, cv) = &*watchdog_state;
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        while !guard.0 {
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                guard.1 = true;
                drop(guard);
                kill_group(pid);
                return;
            };
            let (next, _) = cv
                .wait_timeout(guard, remaining)
                .unwrap_or_else(|e| e.into_inner());
            guard = next;
        }
    });
    let waited = child.wait();
    let timed_out = {
        let (lock, cv) = &*state;
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        guard.0 = true;
        cv.notify_one();
        guard.1
    };
    let _ = watchdog.join();
    if timed_out {
        return Err(format!("Stopped after {} seconds.", LIMIT.as_secs()));
    }
    waited.map(|_| ()).map_err(|e| e.to_string())
}
