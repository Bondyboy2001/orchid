//! Where the vault lives: on iOS, the app's Documents, which the Files app
//! shows under On My iPhone > Orchid (so notes can be added or shared from
//! other apps). Trying the phone UI on a desktop, a folder in ~/Documents.

use std::path::{Path, PathBuf};

pub fn vault_root(documents: &Path) -> PathBuf {
    if cfg!(any(target_os = "ios", target_os = "android")) {
        documents.to_path_buf()
    } else {
        documents.join("Orchid Mobile")
    }
}
