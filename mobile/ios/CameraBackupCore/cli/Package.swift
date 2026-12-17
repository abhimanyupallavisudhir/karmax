// swift-tools-version:5.9
// camera-backup-cli: the iOS app's camera backup engine (..) on a computer, against a real
// tavya (tests/camera-backup.test.ts and the benchmark). Not part of the app.
import PackageDescription

let package = Package(
    name: "camera-backup-cli",
    platforms: [.macOS(.v12)],
    dependencies: [.package(name: "CameraBackupCore", path: "..")],
    targets: [
        .executableTarget(name: "camera-backup-cli", dependencies: [.product(name: "CameraBackupCore", package: "CameraBackupCore")]),
    ],
    swiftLanguageVersions: [.v5]
)
