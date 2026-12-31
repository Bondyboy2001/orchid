#!/bin/sh
# Every gate, parallelized across independent lanes (Rust, app, mobile/packages)
# with per-lane content-hash skipping (set ORCHID_FORCE_CHECK=1 to force all).
# QUICK=1 (./check.sh) stops before Playwright and the build.
set -eu
cd "$(dirname "$0")/.."
# A package.json script on Bun's runtime: --bun overrides the tools' `#!/usr/bin/env node`.
js() { bun run --silent --bun "$@"; }
step() { printf '\n\033[1m▸ %s\033[0m\n' "$*"; }

mkdir -p target
rust_stamp="target/orchid-rust-check.sha"
app_stamp="target/orchid-app-check.sha"
mobile_stamp="target/orchid-mobile-check.sha"
force="${ORCHID_FORCE_CHECK:-0}"

hash_paths() {
  find "$@" \( -name node_modules -o -name target -o -name dist -o -name .svelte-check -o -name '.DS_Store' \) -prune \
    -o -type f -print0 2>/dev/null | xargs -0 sha256sum | LC_ALL=C sort | sha256sum | awk '{print $1}'
}

rust_sum=$(hash_paths Cargo.toml Cargo.lock .cargo crates app/src-tauri mobile/src-tauri)
app_sum=$(hash_paths app/src app/package.json app/tsconfig.json app/tsconfig.node.json app/vite.config.ts app/playwright.config.ts app/test-queue.ts app/perf.ts app/e2e packages/shared packages/textglide bun.lock)
mobile_sum=$(hash_paths mobile/src mobile/package.json mobile/tsconfig.json packages/shared bun.lock)

logs=$(mktemp -d)
pids=""
cleanup() {
  for p in $pids; do
    pkill -P "$p" 2>/dev/null || true
    kill "$p" 2>/dev/null || true
  done
  rm -rf "$logs"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Lane 1: Rust (rustfmt -> single test build -> clippy + nextest/cargo test in parallel)
run_rust() {
  cargo fmt --all --check
  if command -v cargo-nextest >/dev/null 2>&1; then
    bins="$logs/rust-bins.json"; meta="$logs/rust-meta.json"
    # Build test binaries once and export metadata so nextest runs lock-free alongside clippy.
    cargo nextest list --workspace --list-type binaries-only --message-format json --cargo-quiet >"$bins"
    cargo metadata --format-version 1 --no-deps >"$meta"
    t1="$logs/rust-clippy.log"; t2="$logs/rust-test.log"
    cargo clippy --quiet --workspace --all-targets -- -D warnings >"$t1" 2>&1 & p1=$!
    CARGO_WRAPPER_ACTIVE=1 cargo nextest run --binaries-metadata "$bins" --cargo-metadata "$meta" --no-fail-fast --status-level fail >"$t2" 2>&1 & p2=$!
    rc=0; wait "$p1" || rc=$?; wait "$p2" || rc=$?
    cat "$t1" "$t2"
    return "$rc"
  else
    cargo test --quiet --workspace --no-run --lib --tests
    t1="$logs/rust-clippy.log"; t2="$logs/rust-test.log"
    cargo clippy --quiet --workspace --all-targets -- -D warnings >"$t1" 2>&1 & p1=$!
    CARGO_WRAPPER_ACTIVE=1 cargo test --quiet --workspace --lib --tests >"$t2" 2>&1 & p2=$!
    rc=0; wait "$p1" || rc=$?; wait "$p2" || rc=$?
    cat "$t1" "$t2"
    return "$rc"
  fi
}

# Lane 2: App (svelte-check + tsc + vitest in parallel)
run_app() {
  t1="$logs/app-check.log"; t2="$logs/app-vitest.log"
  (cd app && bun run --silent check) >"$t1" 2>&1 & p1=$!
  (cd app && js test) >"$t2" 2>&1 & p2=$!
  rc=0; wait "$p1" || rc=$?; wait "$p2" || rc=$?
  cat "$t1" "$t2"
  return "$rc"
}

# Lane 3: Mobile + shared packages (svelte-check + bun test in parallel)
run_mobile() {
  t1="$logs/mobile-check.log"; t2="$logs/mobile-test.log"
  (cd mobile && bun run --silent check) >"$t1" 2>&1 & p1=$!
  bun test ./mobile ./packages >"$t2" 2>&1 & p2=$!
  rc=0; wait "$p1" || rc=$?; wait "$p2" || rc=$?
  cat "$t1" "$t2"
  return "$rc"
}

rust_pid="" app_pid="" mobile_pid=""
if [ "$force" != 1 ] && [ -s "$rust_stamp" ] && [ "$(cat "$rust_stamp")" = "$rust_sum" ]; then
  echo "Reusing passed Rust checks (sources unchanged)." >"$logs/rust.log"
else
  run_rust >"$logs/rust.log" 2>&1 &
  rust_pid=$!; pids="$pids $rust_pid"
fi

if [ "$force" != 1 ] && [ -s "$app_stamp" ] && [ "$(cat "$app_stamp")" = "$app_sum" ]; then
  echo "Reusing passed app checks (sources unchanged)." >"$logs/app.log"
else
  run_app >"$logs/app.log" 2>&1 &
  app_pid=$!; pids="$pids $app_pid"
fi

if [ "$force" != 1 ] && [ -s "$mobile_stamp" ] && [ "$(cat "$mobile_stamp")" = "$mobile_sum" ]; then
  echo "Reusing passed mobile/packages checks (sources unchanged)." >"$logs/mobile.log"
else
  run_mobile >"$logs/mobile.log" 2>&1 &
  mobile_pid=$!; pids="$pids $mobile_pid"
fi

rust_rc=0 app_rc=0 mobile_rc=0
[ -n "$rust_pid" ] && { wait "$rust_pid" || rust_rc=$?; }
[ -n "$app_pid" ] && { wait "$app_pid" || app_rc=$?; }
[ -n "$mobile_pid" ] && { wait "$mobile_pid" || mobile_rc=$?; }
pids=""

step "rust (fmt, clippy, tests)"; cat "$logs/rust.log"
step "app (svelte-check, tsc, vitest)"; cat "$logs/app.log"
step "mobile & packages"; cat "$logs/mobile.log"

if [ "$rust_rc" -eq 0 ] && [ -n "$rust_pid" ]; then
  [ "$(hash_paths Cargo.toml Cargo.lock .cargo crates app/src-tauri mobile/src-tauri)" = "$rust_sum" ] && printf '%s\n' "$rust_sum" >"$rust_stamp"
fi
if [ "$app_rc" -eq 0 ] && [ -n "$app_pid" ]; then
  [ "$(hash_paths app/src app/package.json app/tsconfig.json app/tsconfig.node.json app/vite.config.ts app/playwright.config.ts app/test-queue.ts app/perf.ts app/e2e packages/shared packages/textglide bun.lock)" = "$app_sum" ] && printf '%s\n' "$app_sum" >"$app_stamp"
fi
if [ "$mobile_rc" -eq 0 ] && [ -n "$mobile_pid" ]; then
  [ "$(hash_paths mobile/src mobile/package.json mobile/tsconfig.json packages/shared bun.lock)" = "$mobile_sum" ] && printf '%s\n' "$mobile_sum" >"$mobile_stamp"
fi

if [ "$rust_rc" -ne 0 ] || [ "$app_rc" -ne 0 ] || [ "$mobile_rc" -ne 0 ]; then
  exit 1
fi
if [ -n "${QUICK:-}" ]; then printf '\n\033[32m✓ quick checks passed\033[0m\n'; exit 0; fi
if [ "${E2E_REMOTE:-0}" = 1 ] && command -v omarchy-run >/dev/null 2>&1; then
  step "playwright (on omarchy)"; omarchy-run orchid "cd app && bun run --silent e2e"
else
  step "playwright"; (cd app && bun run --silent e2e)
fi
# Playwright's webServer already runs vite build (app/playwright.config.ts), unless E2E_REUSE
# let it test a server that was already up.
if [ -n "${E2E_REUSE:-}" ]; then
  step "vite build"; (cd app && out=$(mktemp -d) && js build --logLevel error --emptyOutDir --outDir "$out" && rm -rf "$out")
fi
printf '\n\033[32m✓ all checks passed\033[0m\n'
