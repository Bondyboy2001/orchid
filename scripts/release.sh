#!/bin/sh
# Cut a local release of Orchid that installed copies can update to:
#   ORCHID_UPDATE_URL=https://<host>/orchid sh scripts/release.sh
#   ORCHID_UPDATE_URL=https://<host>/orchid sh scripts/release.sh 0.2.0
#
# Without an explicit version, bumps the patch version (0.1.1 -> 0.1.2).
# ORCHID_UPDATE_URL is compiled into the binary (checks <url>/latest.json) and
# written into latest.json. Set ALLOW_NO_UPDATE_URL=1 only for offline test builds.
# Signed with ~/.tauri/orchid.key (or $TAURI_SIGNING_PRIVATE_KEY_PATH).
# On macOS, defaults to ad-hoc signing ("-") unless APPLE_SIGNING_IDENTITY is set.
# Outputs land in target/release-out/<version>/.
set -eu
cd "$(dirname "$0")/.."

key="${TAURI_SIGNING_PRIVATE_KEY_PATH:-$HOME/.tauri/orchid.key}"
[ -f "$key" ] || { echo "No signing key at $key" >&2; exit 1; }

update_url="${ORCHID_UPDATE_URL:-}"
update_url="${update_url%/}"
if [ -z "$update_url" ] && [ "${ALLOW_NO_UPDATE_URL:-0}" != 1 ]; then
  echo "Set ORCHID_UPDATE_URL (no trailing slash), e.g.:" >&2
  echo "  ORCHID_UPDATE_URL=https://<host>/orchid sh scripts/release.sh" >&2
  echo "Or pass ALLOW_NO_UPDATE_URL=1 for an offline local build." >&2
  exit 1
fi

conf=app/src-tauri/tauri.conf.json
pkg=app/package.json
cargo_toml=app/src-tauri/Cargo.toml

current=$(sed -n 's/^  "version": "\([^"]*\)".*/\1/p' "$conf")
if [ $# -ge 1 ]; then
  version=$1
else
  version=$(echo "$current" | awk -F. '{ printf "%d.%d.%d", $1, $2, $3 + 1 }')
fi
echo "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || { echo "Not a version: $version (expected 1.2.3)" >&2; exit 1; }

if [ "$version" != "$current" ]; then
  sed -i.bak "s/^  \"version\": \"$current\"/  \"version\": \"$version\"/" "$conf" && rm "$conf.bak"
  sed -i.bak "s/^  \"version\": \"[^\"]*\"/  \"version\": \"$version\"/" "$pkg" && rm "$pkg.bak"
  sed -i.bak "1,/^version = /s/^version = \"$current\"/version = \"$version\"/" "$cargo_toml" && rm "$cargo_toml.bak"
fi

sh scripts/check.sh

TAURI_SIGNING_PRIVATE_KEY=$(cat "$key")
TAURI_SIGNING_PRIVATE_KEY_PASSWORD=${TAURI_SIGNING_PRIVATE_KEY_PASSWORD:-}
ORCHID_UPDATE_URL="$update_url"
export TAURI_SIGNING_PRIVATE_KEY TAURI_SIGNING_PRIVATE_KEY_PASSWORD ORCHID_UPDATE_URL

# The Linux file comes second, so its bundle targets win over the Mac's.
platform_config=""
case "$(uname -s)" in
  Darwin) export APPLE_SIGNING_IDENTITY="${APPLE_SIGNING_IDENTITY:--}" ;;
  Linux) platform_config="--config src-tauri/tauri.linux.conf.json" ;;
esac
# shellcheck disable=SC2086
(cd app && bun run --bun tauri build --config src-tauri/tauri.release.conf.json $platform_config -- --profile dist)

out="target/release-out/$version"
mkdir -p "$out"
extra=""
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64)
    platform=darwin-aarch64
    built=target/dist/bundle/macos/Orchid.app.tar.gz
    file="Orchid_${version}_aarch64.app.tar.gz"
    extra=$(ls target/dist/bundle/dmg/Orchid_"$version"_*.dmg 2>/dev/null | head -n 1 || true)
    ;;
  Darwin-x86_64)
    platform=darwin-x86_64
    built=target/dist/bundle/macos/Orchid.app.tar.gz
    file="Orchid_${version}_x64.app.tar.gz"
    extra=$(ls target/dist/bundle/dmg/Orchid_"$version"_*.dmg 2>/dev/null | head -n 1 || true)
    ;;
  Linux-x86_64)
    platform=linux-x86_64
    built=$(ls target/dist/bundle/appimage/Orchid_"$version"_*.AppImage)
    file="Orchid_${version}_amd64.AppImage"
    extra=$(ls target/dist/bundle/deb/Orchid_"$version"_*.deb 2>/dev/null | head -n 1 || true)
    ;;
  *)
    echo "No release packaging rules for $(uname -s) $(uname -m)" >&2
    exit 1
    ;;
esac

cp "$built" "$out/$file"
cp "$built.sig" "$out/$file.sig"
if [ -n "$extra" ] && [ -f "$extra" ]; then
  cp "$extra" "$out/$(basename "$extra")"
fi

VERSION=$version PLATFORM=$platform FILE=$file OUT=$out URL=$update_url bun -e '
const fs = require("fs");
const { VERSION, PLATFORM, FILE, OUT, URL } = process.env;
const path = `${OUT}/latest.json`;
const latest = fs.existsSync(path)
  ? JSON.parse(fs.readFileSync(path, "utf8"))
  : { version: VERSION, notes: "", platforms: {} };
latest.version = VERSION;
latest.pub_date = new Date().toISOString();
latest.platforms[PLATFORM] = {
  signature: fs.readFileSync(`${OUT}/${FILE}.sig`, "utf8").trim(),
  url: URL ? `${URL}/${FILE}` : FILE,
};
fs.writeFileSync(path, JSON.stringify(latest, null, 2) + "\n");
'

echo "Released $version to $out"
if [ -n "$update_url" ]; then
  echo "Upload those files to $update_url"
fi
