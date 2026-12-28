#!/usr/bin/env bash
# Builds tavya in Finder for the Mac app (on a Mac; desktop.yml's mac job runs it before `npm run dist:mac`):
#   1. the sync engine (desktop/sync, Rust) for Apple silicon and Intel, as one static library in an xcframework;
#   2. its Swift bindings (UniFFI);
#   3. the File Provider extension (SwiftPM) → build/TavyaFinder.appex, universal, ad-hoc signed;
#   4. the app's native module for domains and the shared keychain → build/tavya-finder.node, universal;
#   5. tavya-screen, the helper agents use the person's screen through (Screen/build.sh) → build/tavya-screen, universal.
# desktop/scripts/finder.cjs (electron-builder's afterPack) puts both into the app and signs the extension.
# `./build.sh test` also runs the extension's XCTest suite (FinderCoreTests).
set -euo pipefail
cd "$(dirname "$0")"
here="$(pwd)"
sync="$here/../sync"
version="${TAVYA_VERSION:-$(node -p "require('../package.json').version")}"
mkdir -p build
# The extension runs from macOS 13: the engine and the C it builds (aws-lc, SQLite) too, else the linker warns and an
# older Mac could meet instructions it lacks.
export MACOSX_DEPLOYMENT_TARGET=13.0

echo "── engine (Rust), arm64 + x86_64"
rustup target add aarch64-apple-darwin x86_64-apple-darwin >/dev/null
(cd "$sync" && cargo build --release -p tavya-sync --target aarch64-apple-darwin --target x86_64-apple-darwin)
rm -rf build/lib build/include build/bindings build/swift build/TavyaSyncFFI.xcframework
mkdir -p build/lib build/include build/swift/TavyaSync
lipo -create "$sync/target/aarch64-apple-darwin/release/libtavya_sync.a" "$sync/target/x86_64-apple-darwin/release/libtavya_sync.a" -output build/lib/libtavya_sync.a

echo "── Swift bindings (UniFFI)"
(cd "$sync" && cargo run -q --release -p uniffi-bindgen -- generate --library "target/aarch64-apple-darwin/release/libtavya_sync.dylib" --language swift --out-dir "$here/build/bindings")
cp build/bindings/tavya_sync.swift build/swift/TavyaSync/
cp build/bindings/tavya_syncFFI.h build/include/
cp build/bindings/tavya_syncFFI.modulemap build/include/module.modulemap
xcodebuild -create-xcframework -library build/lib/libtavya_sync.a -headers build/include -output build/TavyaSyncFFI.xcframework >/dev/null

if [ "${1:-}" = test ]; then
  echo "── FinderCoreTests (XCTest)"
  swift test
fi

echo "── the extension (SwiftPM), universal"
# One architecture at a time with SwiftPM's own build system, then lipo. `--arch arm64 --arch x86_64` goes through
# Xcode's build system, which pre-links each module into one object; Xcode 16.4's linker asserts reading the
# extension's Objective-C class from it (ld: ObjCClassReadOnlyDataRef). The tests link through this same path.
mkdir -p build/bin
for arch in arm64 x86_64; do
  swift build -c release --triple "$arch-apple-macosx13.0" --product TavyaFinder
  cp "$(swift build -c release --triple "$arch-apple-macosx13.0" --show-bin-path)/TavyaFinder" "build/bin/TavyaFinder-$arch"
done
bin=build/bin/TavyaFinder
lipo -create build/bin/TavyaFinder-arm64 build/bin/TavyaFinder-x86_64 -output "$bin"
appex=build/TavyaFinder.appex
rm -rf "$appex"
mkdir -p "$appex/Contents/MacOS"
cp "$bin" "$appex/Contents/MacOS/TavyaFinder"
sed "s/__VERSION__/$version/g" Finder/Info.plist > "$appex/Contents/Info.plist"
plutil -lint "$appex/Contents/Info.plist"
codesign --force --sign - --entitlements Finder/Finder.entitlements --options runtime "$appex"
lipo -archs "$appex/Contents/MacOS/TavyaFinder"

echo "── the app's native module"
node_include="$(node -p "require('path').resolve(process.execPath, '../../include/node')")"
clang++ -std=c++17 -ObjC++ -fobjc-arc -Wall -Werror -bundle -undefined dynamic_lookup -arch arm64 -arch x86_64 -mmacosx-version-min=12.0 \
  -DNODE_GYP_MODULE_NAME=tavya_finder -I"$node_include" Native/finder.mm \
  -framework Foundation -framework FileProvider -framework Security -o build/tavya-finder.node
lipo -archs build/tavya-finder.node

echo "── tavya-screen (agents on the person's screen)"
Screen/build.sh
echo "built: $appex, build/tavya-finder.node, build/tavya-screen"
