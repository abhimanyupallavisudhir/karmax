// swift-tools-version:5.9
// tavya in Finder: the macOS File Provider layer over tavya's sync engine (desktop/sync, Rust).
// build.sh makes build/TavyaSyncFFI.xcframework (the engine, universal) and build/swift/TavyaSync (its
// UniFFI bindings) first; then `swift build` makes the extension's executable and `swift test` runs
// FinderCoreTests. Wiki planned/files-drive § Phase 4 design, P4-2, "Sync engine boundary".
import PackageDescription

let package = Package(
    name: "TavyaFinder",
    platforms: [.macOS(.v13)],
    products: [.executable(name: "TavyaFinder", targets: ["TavyaFinder"])],
    targets: [
        .binaryTarget(name: "TavyaSyncFFI", path: "build/TavyaSyncFFI.xcframework"),
        .target(
            name: "TavyaSync",
            dependencies: ["TavyaSyncFFI"],
            path: "build/swift/TavyaSync",
            linkerSettings: [
                .linkedFramework("Security"),
                .linkedFramework("CoreFoundation"),
                .linkedFramework("SystemConfiguration"),
                .linkedLibrary("iconv"),
            ]
        ),
        .target(name: "FinderCore", dependencies: ["TavyaSync"], path: "Sources/FinderCore"),
        .executableTarget(name: "TavyaFinder", dependencies: ["FinderCore"], path: "Sources/TavyaFinder"),
        .testTarget(name: "FinderCoreTests", dependencies: ["FinderCore"], path: "Tests/FinderCoreTests"),
    ]
)
