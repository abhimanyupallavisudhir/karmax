// swift-tools-version:5.9
// Camera backup's engine for the iOS app (wiki features/project-files § Camera backup).
// The app target compiles Sources/CameraBackupCore's files itself (App.xcodeproj);
// this package is how they are tested off the phone: `swift test` (Linux, macOS),
// `xcodebuild test` on an iOS simulator (mobile.yml), and camera-backup-cli against
// a real local tavya (tests/camera-backup.test.ts).
import PackageDescription

let package = Package(
    name: "CameraBackupCore",
    platforms: [.iOS(.v15), .macOS(.v12)],
    products: [
        .library(name: "CameraBackupCore", targets: ["CameraBackupCore"]),
        .executable(name: "camera-backup-cli", targets: ["camera-backup-cli"]),
    ],
    targets: [
        .target(name: "CameraBackupCore"),
        .executableTarget(name: "camera-backup-cli", dependencies: ["CameraBackupCore"]),
        .testTarget(name: "CameraBackupCoreTests", dependencies: ["CameraBackupCore"]),
    ],
    swiftLanguageVersions: [.v5]
)
