#!/bin/sh
# Rebuild the Rust -> WebAssembly modules (LTO, panic=abort) and update the
# frontend's `.wasm` assets: all of them, or those named (`build-wasm.sh text`).
# Unchanged modules are skipped via per-crate source hashes (set FORCE_WASM=1 to rebuild all).
set -eu
cd "$(dirname "$0")/.."

# crate (orchid-<name>-wasm), asset under app/src/lib, wasm-opt level
modules="
stroke pdf/stroke.wasm    -O3
diff   state/diff.wasm    -O3
paste  editor/paste.wasm  -Oz
text   wasm/text.wasm     -O3
"
if [ $# -gt 0 ]; then
  modules=$(for name; do echo "$modules" | grep "^$name "; done)
fi

mkdir -p target
module_hash() {
  name="$1"
  {
    find "crates/orchid-$name-wasm" \( -name target -o -name '.DS_Store' \) -prune -o -type f -print0
    printf 'Cargo.toml\0Cargo.lock\0scripts/build-wasm.sh\0'
  } | xargs -0 sha256sum | LC_ALL=C sort | sha256sum | awk '{print $1}'
}

to_build=""
stale_modules=""
while read -r name asset level; do
  [ -z "$name" ] && continue
  out="app/src/lib/$asset"
  stamp="target/orchid-wasm-$name.sha"
  sum=$(module_hash "$name")
  if [ "${FORCE_WASM:-0}" != 1 ] && [ -s "$out" ] && [ -s "$stamp" ] && [ "$(cat "$stamp")" = "$sum" ]; then
    continue
  fi
  to_build="$to_build -p orchid-$name-wasm"
  stale_modules="${stale_modules}${name} ${asset} ${level} ${sum}
"
done <<EOF
$modules
EOF

if [ -z "$to_build" ]; then
  echo "All WASM modules up to date."
  exit 0
fi

# shellcheck disable=SC2086
cargo build --profile wasm-release --target wasm32-unknown-unknown $to_build

pids=""
while read -r name asset level sum; do
  [ -z "$name" ] && continue
  (
    out="app/src/lib/$asset"
    cp "${CARGO_TARGET_DIR:-target}/wasm32-unknown-unknown/wasm-release/orchid_${name}_wasm.wasm" "$out"
    if command -v wasm-opt >/dev/null 2>&1; then
      wasm-opt "$level" --enable-bulk-memory --enable-nontrapping-float-to-int "$out" -o "$out"
    fi
    if [ "$name" = text ]; then sh scripts/text-wasm-hash.sh > "$out.source-hash"; fi
    printf '%s\n' "$sum" > "target/orchid-wasm-$name.sha"
    echo "Updated $out"
  ) &
  pids="$pids $!"
done <<EOF
$stale_modules
EOF

rc=0
for p in $pids; do wait "$p" || rc=$?; done
exit "$rc"
