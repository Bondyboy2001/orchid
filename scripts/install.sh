#!/bin/sh
# Build the release app and install it as /Applications/Orchid.app (or
# $ORCHID_INSTALL_DIR/Orchid.app, an absolute path), replacing an older copy.
set -eu
cd "$(dirname "$0")/.."

# One install at a time, build included: two at once took the bundle and the
# installed app from under each other. The system drops the lock once this and
# its build have ended, crashed or not. Outside the project, so other checkouts share it and Syncthing
# doesn't copy it. Whatever outlives this script is started with 9>&-, or it
# would go on holding the lock.
exec 9>>"/tmp/orchid-install-$(id -u).lock"
if command -v lockf >/dev/null 2>&1; then
  lockf -s -t 0 9 || { echo "Another Orchid install is running; waiting for it to finish…" >&2; until lockf -s -t 0 9; do sleep 1; done; }
elif command -v flock >/dev/null 2>&1; then
  flock -n 9 || { echo "Another Orchid install is running; waiting for it to finish…" >&2; flock 9; }
fi

# Vite builds code that doesn't type-check: a name another session hadn't
# imported yet was installed, and the window came up blank. Hash the frontend
# once so unchanged UI skips both typecheck and vite build during Rust-only edits,
# and when UI did change, run typecheck in parallel with `vite build`.
mkdir -p target
frontend_sum=$(find app/src app/public app/index.html app/package.json app/tsconfig.json app/tsconfig.node.json app/vite.config.ts app/playwright.config.ts app/test-queue.ts app/perf.ts app/e2e packages/shared packages/textglide bun.lock \
  \( -name node_modules -o -name dist -o -name .svelte-check -o -name '.DS_Store' \) -prune -o -type f -print0 2>/dev/null |
  xargs -0 sha256sum | LC_ALL=C sort | sha256sum | awk '{print $1}')
frontend_dist_stamp="target/orchid-app-dist.sha"
frontend_check_stamp="target/orchid-app-typecheck.sha"
if [ ! -s app/dist/index.html ] || [ ! -s "$frontend_dist_stamp" ] || [ "$(cat "$frontend_dist_stamp")" != "$frontend_sum" ] ||
   [ ! -s "$frontend_check_stamp" ] || [ "$(cat "$frontend_check_stamp")" != "$frontend_sum" ]; then
  check_log=$(mktemp -t orchid-check.XXXXXX)
  build_ui_log=$(mktemp -t orchid-vite.XXXXXX)
  (cd app && bun run --silent check) 9>&- >"$check_log" 2>&1 & p_chk=$!
  (cd app && bun run --silent --bun build) 9>&- >"$build_ui_log" 2>&1 & p_ui=$!
  chk_rc=0; ui_rc=0
  wait "$p_chk" || chk_rc=$?
  wait "$p_ui" || ui_rc=$?
  if [ "$chk_rc" -ne 0 ]; then
    cat "$check_log" >&2
    rm -f "$check_log" "$build_ui_log"
    echo "Not installed: the type check failed, so Orchid could open to a blank window. Fix the errors above (another session may be partway through an edit) and run this again." >&2
    exit 1
  fi
  if [ "$ui_rc" -ne 0 ]; then
    cat "$build_ui_log" >&2
    rm -f "$check_log" "$build_ui_log"
    exit 1
  fi
  rm -f "$check_log" "$build_ui_log"
  frontend_sum_after=$(find app/src app/public app/index.html app/package.json app/tsconfig.json app/tsconfig.node.json app/vite.config.ts app/playwright.config.ts app/test-queue.ts app/perf.ts app/e2e packages/shared packages/textglide bun.lock \
    \( -name node_modules -o -name dist -o -name .svelte-check -o -name '.DS_Store' \) -prune -o -type f -print0 2>/dev/null |
    xargs -0 sha256sum | LC_ALL=C sort | sha256sum | awk '{print $1}')
  if [ "$frontend_sum_after" = "$frontend_sum" ]; then
    printf '%s\n' "$frontend_sum" > "$frontend_check_stamp"
    printf '%s\n' "$frontend_sum" > "$frontend_dist_stamp"
  fi
fi

# Linux: build the program alone and put it at ~/.local/bin/orchid. It runs on
# the system's own WebKitGTK, kept current by the package manager. As an AppImage
# (what scripts/release.sh makes) it first unpacks a copy of that: measured
# 2026-12-25, 584 ms to the first drawn page, not 319.
if [ "$(uname -s)" = Linux ]; then
  (cd app && bun run --bun tauri build --no-bundle --config '{"build":{"beforeBuildCommand":""}}') 9>&-
  bin="$HOME/.local/bin"
  mkdir -p "$bin"
  cp target/release/Orchid "$bin/orchid.new"
  chmod +x "$bin/orchid.new"
  mv "$bin/orchid.new" "$bin/orchid"

  applications="$HOME/.local/share/applications"
  icon_dir="$HOME/.local/share/icons/hicolor/512x512/apps"
  mkdir -p "$applications" "$icon_dir"
  cp app/src-tauri/icons/icon.png "$icon_dir/Orchid.png"
  desktop="$applications/Orchid.desktop"
  cat > "$desktop.new" <<EOF
[Desktop Entry]
Type=Application
Name=Orchid
GenericName=Notes
Comment=Notes, code and papers in one place
Exec="$bin/orchid" %U
Icon=Orchid
Terminal=false
Categories=Office;
Keywords=notes;markdown;jupyter;pdf;
MimeType=x-scheme-handler/orchid;
StartupNotify=true
StartupWMClass=Orchid
EOF
  chmod 644 "$desktop.new"
  mv "$desktop.new" "$desktop"
  if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database "$applications" >/dev/null 2>&1 || true
  fi
  echo "Installed $bin/orchid and $desktop"
  # Opening Orchid shows the copy already running, so the new build waits for that to quit.
  if busctl --user status dev.orchid.app.SingleInstance >/dev/null 2>&1; then
    echo "Orchid is still running the old build: close it, then open it again." >&2
  fi
  exit 0
fi

lsregister=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister
# Default to Cargo.toml's fast incremental [profile.release] (lto="off",
# codegen-units=16, incremental=true) so local deploys finish in seconds instead
# of minutes. Set ORCHID_DIST_BUILD=1 for a smaller thin-LTO [profile.dist] build
# (uses a separate target/dist cache so it won't invalidate target/release).
if [ "${ORCHID_DIST_BUILD:-0}" = 1 ]; then
  profile="dist"
  tauri_profile_args="-- --profile dist"
  frontend_config=""
else
  profile="release"
  tauri_profile_args=""
  # The UI goes in Resources/web (below), so the program doesn't hold a second copy (12 MB).
  frontend_config=',"frontendDist":"missing-web"'
fi
built="$PWD/target/$profile/bundle/macos/Orchid.app"
dir="${ORCHID_INSTALL_DIR:-/Applications}"
case "$dir" in
  /*) ;;
  *) echo "ORCHID_INSTALL_DIR must be an absolute path (got \"$dir\")" >&2; exit 1 ;;
esac
dest="$dir/Orchid.app"

# Compute the Rust source hash so UI-only local installs skip Cargo + Rust relinking
# completely (~2s vs ~18s) by swapping `app/dist` into `Orchid.app/Contents/Resources/web`.
rust_sum=$(find Cargo.toml Cargo.lock .cargo crates app/src-tauri \
  \( -name target -o -name '.DS_Store' \) -prune -o -type f -print0 2>/dev/null |
  xargs -0 sha256sum | LC_ALL=C sort | sha256sum | awk '{print $1}')

# Quit the installed copy first; Orchid saves open notes before it exits. It is
# matched by path, so an Orchid from `tauri dev` keeps running. If Orchid asks
# about changes it couldn't save, wait for an answer rather than give up.
# `Orchid --mcp` (the bridge outside agents such as Claude Code start) isn't
# the app: it has no window to quit and keeps its old binary across the swap.
running() { pgrep -lf "^$dest/Contents/MacOS/" | grep -vq -- ' --mcp'; }
quit_installed() {
  if running; then
    osascript -e "tell application \"$dest\" to quit" 9>&- || true
    i=0
    while running && [ $i -lt 120 ]; do
      [ $i -eq 10 ] && echo "Waiting for Orchid to quit (answer its prompt or quit it)…" >&2
      sleep 0.5
      i=$((i + 1))
    done
    if running; then
      echo "Orchid is still running; quit it and run this again (the build is cached)." >&2
      exit 1
    fi
  fi
}

# Fast UI-only install path: if Rust sources match the already-installed local bundle,
# swap `app/dist` straight into `Contents/Resources/web` and re-seal ad-hoc (~2s).
if [ "${ORCHID_DIST_BUILD:-0}" != 1 ] && [ "${ORCHID_FORCE_RUST:-0}" != 1 ] &&
   [ -x "$dest/Contents/MacOS/Orchid" ] && [ -s "$dest/Contents/Resources/.rust.sha" ] &&
   [ "$(cat "$dest/Contents/Resources/.rust.sha")" = "$rust_sum" ]; then
  quit_installed
  rm -rf "$dest/Contents/Resources/web.new" "$dest/Contents/Resources/web.old"
  mkdir -p "$dest/Contents/Resources/web.new"
  cp -R app/dist/. "$dest/Contents/Resources/web.new/"
  [ ! -d "$dest/Contents/Resources/web" ] || mv "$dest/Contents/Resources/web" "$dest/Contents/Resources/web.old"
  mv "$dest/Contents/Resources/web.new" "$dest/Contents/Resources/web"
  rm -rf "$dest/Contents/Resources/web.old"
  codesign --force --sign "${APPLE_SIGNING_IDENTITY:--}" "$dest" >/dev/null
  codesign --verify --deep --strict "$dest"
  "$dest/Contents/MacOS/Orchid" --version >/dev/null 2>&1 || true
  echo "Installed $dest (UI-only fast update; Rust unchanged)"
  exit 0
fi

# Someone is waiting for this build, so it keeps 8 jobs when others run, where ~/.local/bin/cargo would cut it to 2 or 3.
export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-8}"
# It also skips the queue behind other builds (up to 15 minutes).
export CARGO_URGENT=1

# Sign the whole bundle locally unless a signing identity was supplied.
# Frontend was already verified and built above (or reused from stamp), so tell Tauri to skip beforeBuildCommand.
build() {
  # shellcheck disable=SC2086
  (cd app && APPLE_SIGNING_IDENTITY="${APPLE_SIGNING_IDENTITY:--}" bun run --bun tauri build --config '{"build":{"beforeBuildCommand":""'"$frontend_config"'}}' $tauri_profile_args) 9>&-
}

# A disk cleanup that deletes old files in target/ takes the sources some packages' build scripts wrote
# there, which Cargo doesn't notice ("couldn't find file … bindgen.rs"). Those packages are cleaned, so
# Cargo writes them again, and the build tried again: twice at most, as one can hide another.
log=$(mktemp -t orchid-build.XXXXXX)
trap 'rm -f "$log"' EXIT
for try in 1 2 3; do
  { build 2>&1 && echo 0 || echo 1; } | tee "$log" | sed '$d'
  [ "$(tail -n 1 "$log")" = 0 ] && break
  gone=$(sed -n "s|.*couldn't .*/target/$profile/build/\([^/]*\)/[^/]*/out/.*|\1|p" "$log" | sort -u)
  if [ -z "$gone" ] || [ "$try" = 3 ]; then exit 1; fi
  for package in $gone; do
    echo "Rebuilding $package: files it had written to target/ are gone." >&2
    cargo clean --profile "$profile" -p "$package"
  done
done

# For local installs, stage `app/dist` into `Contents/Resources/web` and record `.rust.sha`
# so subsequent UI-only edits take the ~2s fast update path above.
if [ "${ORCHID_DIST_BUILD:-0}" != 1 ]; then
  rm -rf "$built/Contents/Resources/web"
  mkdir -p "$built/Contents/Resources/web"
  cp -R app/dist/. "$built/Contents/Resources/web/"
  printf '%s\n' "$rust_sum" > "$built/Contents/Resources/.rust.sha"
  codesign --force --sign "${APPLE_SIGNING_IDENTITY:--}" "$built" >/dev/null
fi
codesign --verify --deep --strict "$built"

quit_installed

# Move first (instant on APFS), falling back to ditto across filesystems, then swap so a failed copy leaves the old install in place.
mkdir -p "$dir"
rm -rf "$dest.new"
mv "$built" "$dest.new" 2>/dev/null || ditto "$built" "$dest.new"
rm -rf "$dest"
mv "$dest.new" "$dest"

# Only the installed copy should appear in Spotlight and Launchpad. Spotlight
# re-registers any .app it finds in an indexed folder, so the built bundle is
# removed rather than just unregistered (the compiled binary stays in target/,
# so the next build only re-bundles).
if [ -e "$built" ]; then
  "$lsregister" -u "$built" 2>/dev/null || true
  rm -rf "$built"
fi
"$lsregister" -f "$dest"
# macOS checks each new build (Gatekeeper's scan) the first time it runs,
# which held up the first launch by 0.6-1 s. Run it once now instead.
"$dest/Contents/MacOS/Orchid" --version >/dev/null 2>&1 || true
echo "Installed $dest"
nohup sh scripts/trim-target.sh >/dev/null 2>&1 9>&- &

# A copy installed elsewhere would still show up; say so rather than delete it.
for other in /Applications/Orchid.app "$HOME/Applications/Orchid.app"; do
  if [ "$other" != "$dest" ] && [ -e "$other" ]; then
    echo "Another Orchid is installed at $other; delete it so Spotlight lists one." >&2
  fi
done
