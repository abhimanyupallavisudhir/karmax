import Foundation
import Photos

/// The phone's photos for camera backup, from PhotoKit (wiki features/project-files § Camera backup).
///
/// Changes come from the library's persistent change history (iOS 16+:
/// exactly what was added or changed since the last token), else from what
/// was modified since the last run. Each asset's originals are its files:
/// the photo or video, a Live Photo's video beside its still, a RAW beside its
/// JPEG. An edited asset's bytes are its current rendition (so an edit is a
/// new version of the same file in tavya); the name stays the original's.
/// Limited access: PhotoKit shows only the photos the person chose.
final class PhotoKitLibrary: BackupLibrary {

    /// Which of an asset's files a key names.
    enum Role: String { case photo, video, raw }

    let exports: URL

    init(exports: URL) {
        self.exports = exports
        try? FileManager.default.createDirectory(at: exports, withIntermediateDirectories: true)
    }

    static var currentAccess: BackupAccess {
        switch PHPhotoLibrary.authorizationStatus(for: .readWrite) {
        case .authorized: return .granted
        case .limited: return .limited
        case .notDetermined: return .undetermined
        default: return .denied
        }
    }

    var access: BackupAccess { Self.currentAccess }

    /// Photos and videos visible to the app.
    static func count() -> Int {
        PHAsset.fetchAssets(with: .image, options: nil).count + PHAsset.fetchAssets(with: .video, options: nil).count
    }

    func changes(since cursor: String?) throws -> (assets: [BackupAsset], cursor: String?) {
        let started = Date()
        if #available(iOS 16, *) {
            let next = Self.archive(PHPhotoLibrary.shared().currentChangeToken)
            if let cursor, cursor.hasPrefix("t:"), let token = Self.unarchive(String(cursor.dropFirst(2))) {
                if let changed = try? PHPhotoLibrary.shared().fetchPersistentChanges(since: token) {
                    var ids = Set<String>()
                    for change in changed {
                        guard let details = try? change.changeDetails(for: .asset) else { continue }
                        ids.formUnion(details.insertedLocalIdentifiers)
                        ids.formUnion(details.updatedLocalIdentifiers)
                    }
                    let assets = ids.isEmpty ? [] : assetsOf(PHAsset.fetchAssets(withLocalIdentifiers: Array(ids), options: nil))
                    return (assets, next.map { "t:" + $0 })
                }
                // The history no longer reaches that far back (expired): read everything once.
            }
            return (assetsOf(PHAsset.fetchAssets(with: nil)), next.map { "t:" + $0 })
        }
        // iOS 15: what was modified since the last run (an hour of slack for clocks).
        let options = PHFetchOptions()
        if let cursor, cursor.hasPrefix("m:"), let ms = Double(cursor.dropFirst(2)) {
            options.predicate = NSPredicate(format: "modificationDate > %@", Date(timeIntervalSince1970: ms / 1000 - 3600) as NSDate)
        }
        return (assetsOf(PHAsset.fetchAssets(with: options)), "m:\(Int64(started.timeIntervalSince1970 * 1000))")
    }

    private func assetsOf(_ result: PHFetchResult<PHAsset>) -> [BackupAsset] {
        var out: [BackupAsset] = []
        result.enumerateObjects { asset, _, _ in
            guard asset.mediaType == .image || asset.mediaType == .video else { return }
            let resources = PHAssetResource.assetResources(for: asset)
            let created = Int64((asset.creationDate ?? asset.modificationDate ?? Date()).timeIntervalSince1970 * 1000)
            let modified = Int64((asset.modificationDate ?? Date()).timeIntervalSince1970 * 1000)
            let types = resources.map { String($0.type.rawValue) }.sorted().joined(separator: ",")
            let sig = "\(modified)|\(types)"
            for role in [Role.photo, .video, .raw] {
                guard let original = Self.original(role, of: asset, in: resources) else { continue }
                out.append(BackupAsset(key: "\(asset.localIdentifier)#\(role.rawValue)", name: original.originalFilename, created: created,
                                       size: -1, sig: sig, video: role == .video))
            }
        }
        return out
    }

    /// The resource whose name the file takes (the original's).
    static func original(_ role: Role, of asset: PHAsset, in resources: [PHAssetResource]) -> PHAssetResource? {
        func first(_ types: [PHAssetResourceType]) -> PHAssetResource? { types.lazy.compactMap { t in resources.first { $0.type == t } }.first }
        switch role {
        case .photo: return asset.mediaType == .image ? first([.photo]) : nil
        case .video: return asset.mediaType == .video ? first([.video]) : first([.pairedVideo])
        case .raw: return asset.mediaType == .image ? first([.alternatePhoto]) : nil
        }
    }

    /// The resource whose bytes are sent: the current rendition of an edited asset, else the original.
    static func current(_ role: Role, of asset: PHAsset, in resources: [PHAssetResource]) -> PHAssetResource? {
        func first(_ types: [PHAssetResourceType]) -> PHAssetResource? { types.lazy.compactMap { t in resources.first { $0.type == t } }.first }
        switch role {
        case .photo: return asset.mediaType == .image ? first([.fullSizePhoto, .photo]) : nil
        case .video: return asset.mediaType == .video ? first([.fullSizeVideo, .video]) : first([.fullSizePairedVideo, .pairedVideo])
        case .raw: return asset.mediaType == .image ? first([.alternatePhoto]) : nil
        }
    }

    struct Export: BackupSource {
        let file: URL
        let size: Int64
        func close() { try? FileManager.default.removeItem(at: file) }
    }

    func open(_ key: String) throws -> BackupSource {
        let parts = key.components(separatedBy: "#")
        guard parts.count == 2, let role = Role(rawValue: parts[1]) else { throw BackupAssetGone() }
        guard let asset = PHAsset.fetchAssets(withLocalIdentifiers: [parts[0]], options: nil).firstObject,
              let resource = Self.current(role, of: asset, in: PHAssetResource.assetResources(for: asset)) else { throw BackupAssetGone() }
        let file = exports.appendingPathComponent(BackupSHA256.hex(Data(key.utf8)))
        try? FileManager.default.removeItem(at: file)
        let options = PHAssetResourceRequestOptions()
        // An original kept only in iCloud is downloaded first.
        options.isNetworkAccessAllowed = true
        let done = DispatchSemaphore(value: 0)
        var failure: Error?
        PHAssetResourceManager.default().writeData(for: resource, toFile: file, options: options) { error in
            failure = error
            done.signal()
        }
        done.wait()
        if let failure {
            try? FileManager.default.removeItem(at: file)
            let ns = failure as NSError
            if ns.domain == NSCocoaErrorDomain && ns.code == NSFileWriteOutOfSpaceError { throw BackupNoSpace() }
            if ns.domain == NSPOSIXErrorDomain && ns.code == Int(ENOSPC) { throw BackupNoSpace() }
            throw failure
        }
        let size = ((try? FileManager.default.attributesOfItem(atPath: file.path))?[.size] as? NSNumber)?.int64Value ?? 0
        return Export(file: file, size: size)
    }

    static func archive(_ token: NSObject?) -> String? {
        guard let token, let data = try? NSKeyedArchiver.archivedData(withRootObject: token, requiringSecureCoding: true) else { return nil }
        return data.base64EncodedString()
    }

    @available(iOS 16, *)
    static func unarchive(_ text: String) -> PHPersistentChangeToken? {
        guard let data = Data(base64Encoded: text) else { return nil }
        return try? NSKeyedUnarchiver.unarchivedObject(ofClass: PHPersistentChangeToken.self, from: data)
    }
}
