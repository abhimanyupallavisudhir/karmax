#!/usr/bin/env bash
# Builds tavya in Finder for the Mac app (on a Mac; desktop.yml's mac job runs it before `npm run dist:mac`):
#   1. the sync engine (desktop/sync, Rust) for Apple silicon and Intel, as one static library in an xcframework;
#   2. its Swift bindings (UniFFI);
#   3. the File Provider extension (SwiftPM) → build/TavyaFinder.appex, universal, ad-hoc signed;
#   4. the app's native module for domains and the shared keychain → build/tavya-finder.node, universal.
# desktop/scripts/finder.cjs (electron-builder's afterPack) puts both into the app and signs the extension.
# `./build.sh test` also runs the extension's XCTest suite (FinderCoreTests).
set -euo pipefail
cd "$(dirname "$0")"
here="$(pwd)"
sync="$here/../sync"
version="${TAVYA_VERSION:-$(node -p "require('../package.json').version")}"
mkdir -p build

echo "── engine (Rust), arm64 + x86_64"
rustup target add aarch64-apple-darwin x86_64-apple-darwin >/dev/null
(cd "$sync" && MACOSX_DEPLOYMENT_TARGET=13.0 cargo build --release -p tavya-sync --target aarch64-apple-darwin --target x86_64-apple-darwin)
(cd "$sync" && cargo rustc --release -p tavya-sync --lib --crate-type staticlib --target aarch64-apple-darwin -- --print native-static-libs 2>&1 | grep native-static-libs || true)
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
swift build -c release --arch arm64 --arch x86_64 --product TavyaFinder
bin="$(swift build -c release --arch arm64 --arch x86_64 --show-bin-path)/TavyaFinder"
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
echo "built: $appex, build/tavya-finder.node"
