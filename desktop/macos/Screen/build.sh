#!/usr/bin/env bash
# Builds tavya-screen (main.swift: agents on the person's screen, wiki features/person-computer-use § Mac), universal,
# into desktop/macos/build/tavya-screen. macos/build.sh runs it; desktop/scripts/screen-helper.cjs (electron-builder's
# afterPack) puts it next to the app's executable, where electron-builder signs it with the app.
set -euo pipefail
cd "$(dirname "$0")"
out=../build
mkdir -p "$out/bin"
for arch in arm64 x86_64; do
  swiftc -O -swift-version 5 -target "$arch-apple-macos14.0" main.swift -o "$out/bin/tavya-screen-$arch"
done
lipo -create "$out/bin/tavya-screen-arm64" "$out/bin/tavya-screen-x86_64" -output "$out/tavya-screen"
# Signed ad hoc here (a binary of Apple silicon must be signed to run); the app's signing replaces it in a release.
codesign --force --sign - --options runtime "$out/tavya-screen"
lipo -archs "$out/tavya-screen"
echo "built: $out/tavya-screen"
