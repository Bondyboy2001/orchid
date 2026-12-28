//! Running code: the program runner, formatters, notebook kernels, language
//! servers, coding agents and animation scenes. Plain Rust, no UI-shell types.

pub mod acp;
pub mod agent;
pub mod ansi;
mod cargo_manifest;
pub mod chats;
mod elan;
mod folder_env;
pub mod format;
mod imports;
pub mod languages;
pub mod lsp;
pub mod notebook;
#[cfg(unix)]
mod processes;
pub mod run;
pub mod scenes;
mod stderr;
mod tool_env;
pub mod tools;
pub mod work;

pub use folder_env::{FolderEnv, ensure_file_env, env_settings, setup_folder_env, title_folder};
pub use tool_env::python_env;
