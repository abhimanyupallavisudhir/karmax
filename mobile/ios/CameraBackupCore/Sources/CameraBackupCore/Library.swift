import Foundation

/// An asset's bytes as they are (the original), as a file: PhotoKit exports to
/// one on iOS, so a part is a slice of it.
public protocol BackupSource {
    var size: Int64 { get }
    var file: URL { get }
    func close()
}

/// The phone's photos (PhotoKit), as the engine sees them.
public protocol BackupLibrary {
    var access: BackupAccess { get }
    /// Assets added or changed since `cursor` (nil: every asset), and the cursor to ask from next time.
    func changes(since cursor: String?) throws -> (assets: [BackupAsset], cursor: String?)
    /// The asset's bytes; throws BackupAssetGone when it is no longer on the phone, BackupNoSpace when there is no room.
    func open(_ key: String) throws -> BackupSource
}

/// The phone around the engine: its clock and zone, its network, and waiting.
public protocol BackupDevice {
    var now: Int64 { get }
    var zone: TimeZone { get }
    /// Whether uploads may go now: on Wi-Fi (not an expensive or constrained network) when `wifiOnly`.
    func onAllowedNetwork(wifiOnly: Bool) -> Bool
    func sleep(ms: Int64)
}

/// The signed-in person's access token (the app's device token: TavyaServer).
public protocol BackupTokens {
    /// A current access token; throws BackupSignedOut when the phone is signed out.
    func token() throws -> String
    func forget()
    /// Which sign-in this is (the device token's grant), or nil when unknown.
    func account() -> String?
}

public extension BackupTokens {
    func account() -> String? { nil }
}
