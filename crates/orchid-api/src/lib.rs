//! Shared utilities, error types, and async runtime handle across Orchid crates.

pub mod error;
pub mod fs;
pub mod hash;
pub mod process;
pub mod rt;
pub mod sort;

pub use error::{CmdError, CmdResult, guard};
