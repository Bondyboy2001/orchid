#!/bin/sh
# Playwright's WebKit on Arch, for the e2e tests: downloads the build this
# Playwright wants, and puts beside it the two older libraries it needs (it is
# built for Ubuntu 24.04), from Arch's own signed packages. Nothing is
# installed in the system. Run again after Playwright is updated.
set -eu
cd "$(dirname "$0")/../app"
# It complains of the missing libraries, which come next.
PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS=1 bunx playwright install webkit
browser=$(bun -e 'console.log(require("node:path").dirname(require("@playwright/test").webkit.executablePath()))')

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
icu=https://archive.archlinux.org/packages/i/icu/icu-74.2-2-x86_64.pkg.tar.zst
for url in "$icu" "$(pacman -Sp libxml2-legacy | tail -n 1)"; do
  file="$tmp/${url##*/}"
  curl -fsSL -o "$file" "$url"
  curl -fsSL -o "$file.sig" "$url.sig"
  pacman-key --verify "$file.sig" "$file" >/dev/null 2>&1 || { echo "Bad signature: $url" >&2; exit 1; }
  bsdtar -xf "$file" -C "$tmp" usr/lib
done
for lib in "$browser"/minibrowser-*/lib; do
  cp -P "$tmp"/usr/lib/libicudata.so.74* "$tmp"/usr/lib/libicui18n.so.74* "$tmp"/usr/lib/libicuuc.so.74* "$tmp"/usr/lib/libxml2.so.2* "$lib/"
done
echo "Ready: $browser"
