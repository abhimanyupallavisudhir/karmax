// swift-tools-version:5.9
// Camera backup's engine for the iOS app (wiki features/project-files § Camera backup).
// The app target compiles Sources/CameraBackupCore's files itself (App.xcodeproj);
// this package is how they are tested off the phone: `swift test` (Linux, macOS) and
// `xcodebuild test` on an iOS simulator (mobile.yml). cli/ (its own package, so this
// one stays a library an iOS simulator builds) runs the engine against a real local
// tavya (tests/camera-backup.test.ts).
import PackageDescription

let package = Package(
    name: "CameraBackupCore",
    platforms: [.iOS(.v15), .macOS(.v12)],
    products: [
        .library(name: "CameraBackupCore", targets: ["CameraBackupCore"]),
    ],
    targets: [
        .target(name: "CameraBackupCore"),
        .testTarget(name: "CameraBackupCoreTests", dependencies: ["CameraBackupCore"]),
    ],
    swiftLanguageVersions: [.v5]
)
