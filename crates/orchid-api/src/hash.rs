//! Stable 64-bit FNV-1a hash used for cache and storage keys.

use std::path::Path;

/// A stable 64-bit FNV-1a digest for `bytes` (consistent across builds,
/// unlike `std`'s randomised hasher).
pub fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    hash
}

/// A stable 64-bit FNV-1a hex digest for `bytes` (consistent across builds,
/// unlike `std`'s randomised hasher).
pub fn fnv1a_64_hex(bytes: &[u8]) -> String {
    format!("{:016x}", fnv1a_64(bytes))
}

/// The folder name under which an app folder keeps what belongs to the vault at
/// `root`. Changing it orphans every vault's history, chats and saved state.
pub fn vault_key(root: &Path) -> String {
    fnv1a_64_hex(root.as_os_str().as_encoded_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fnv1a_is_deterministic() {
        assert_eq!(fnv1a_64_hex(b""), "cbf29ce484222325");
        assert_eq!(fnv1a_64_hex(b"a"), "af63dc4c8601ec8c");
    }

    #[test]
    fn vault_keys_never_change() {
        assert_eq!(vault_key(Path::new("/v")), "07d65007b49cb218");
    }
}
