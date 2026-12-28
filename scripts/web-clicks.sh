#!/bin/sh
# Real mouse presses on a live website with a hole in it (the copilot's, a
# dialog's): do they go through to Orchid's page, and is the site dimmed or tinted
# as it should be? Do files dragged over it go to Orchid? Run after a macOS update, or a change to
# app/src-tauri/src/web_hole.rs or web_hole_linux.rs. Not part of check.sh: it opens a window (behind
# the desktop picture, never in front).
set -eu
cd "$(dirname "$0")/web-clicks"
# The versions Orchid itself is built with.
cp ../../Cargo.lock Cargo.lock
trap 'rm -f Cargo.lock' EXIT
export CARGO_TARGET_DIR=../../target/web-clicks
if [ "$(uname)" = Darwin ]; then
  cargo run --quiet --bin web-clicks
  exit
fi
# Linux: in a desktop of its own that no screen shows (needs sway and grim).
# With `x11`, as an X11 app.
cargo build --quiet --bin web-clicks-linux
RIG=$PWD OUT=$(mktemp) CLICKS=$(cd "$CARGO_TARGET_DIR/debug" && pwd)/web-clicks-linux
export RIG OUT CLICKS __NV_DISABLE_EXPLICIT_SYNC=1
if [ "${1:-}" = x11 ]; then export GDK_BACKEND=x11 WEBKIT_DISABLE_DMABUF_RENDERER=1; fi
# On the graphics card, as on a real desktop.
for card in /dev/dri/renderD*; do
  if [ -e "$card" ]; then export WLR_RENDERER="${WLR_RENDERER:-gles2}" WLR_RENDER_DRM_DEVICE="$card"; break; fi
done
env -u WAYLAND_DISPLAY -u DISPLAY -u SWAYSOCK WLR_BACKENDS=headless WLR_LIBINPUT_NO_DEVICES=1 \
  timeout 90 sway --unsupported-gpu -c sway.conf >"$OUT.sway" 2>&1 || true
cat "$OUT"
passed=1
grep -q '^exit 0$' "$OUT" && passed=0
rm -f "$OUT" "$OUT.sway"
exit $passed
