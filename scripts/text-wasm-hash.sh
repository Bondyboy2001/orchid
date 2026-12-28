#!/bin/sh
# Prints a hash of the code `text.wasm` is built from: the crate's sources and
# the files of other crates they include (`#[path = "…"]`), without comments.
# build-wasm.sh records it, and a test compares, so a Rust change can't ship
# without a rebuild.
set -eu
cd "$(dirname "$0")/../crates/orchid-text-wasm/src"
{
  cat ./*.rs ../Cargo.toml
  sed -n 's/^#\[path = "\(.*\)"\]$/\1/p' ./*.rs | xargs cat
} | grep -v '^ *//' | shasum -a 256 | cut -d' ' -f1
