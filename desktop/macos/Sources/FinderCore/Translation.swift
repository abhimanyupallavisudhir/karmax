// Between File Provider and tavya's sync engine: identifiers, items, versions, pages, anchors and
// errors. Nothing here decides anything about sync — the engine does (desktop/sync); this only
// says it in File Provider's words. Wiki planned/files-drive § Phase 4 design, P4-2.

import FileProvider
import Foundation
import TavyaSync
import UniformTypeIdentifiers

public enum Ids {
    /// The engine's id for a File Provider identifier (the root container is the engine's `root`).
    public static func engine(_ identifier: NSFileProviderItemIdentifier) -> String {
        identifier == .rootContainer ? "root" : identifier.rawValue
    }

    /// File Provider's identifier for an engine id.
    public static func provider(_ id: String) -> NSFileProviderItemIdentifier {
        id == "root" ? .rootContainer : NSFileProviderItemIdentifier(id)
    }
}

/// An engine item as File Provider sees it.
public final class FinderItem: NSObject, NSFileProviderItem {
    public let item: Item

    public init(_ item: Item) { self.item = item }

    public var itemIdentifier: NSFileProviderItemIdentifier { Ids.provider(item.id) }
    public var parentItemIdentifier: NSFileProviderItemIdentifier { Ids.provider(item.parentId) }
    public var filename: String { item.name }

    public var contentType: UTType {
        if item.kind == .folder { return .folder }
        let ext = (item.name as NSString).pathExtension
        return ext.isEmpty ? .data : (UTType(filenameExtension: ext) ?? .data)
    }

    public var capabilities: NSFileProviderItemCapabilities { Self.capabilities(item) }

    public var itemVersion: NSFileProviderItemVersion { Versions.of(item) }

    public var documentSize: NSNumber? { item.kind == .file ? NSNumber(value: item.size) : nil }

    public var contentModificationDate: Date? { item.modifiedMs > 0 ? Date(timeIntervalSince1970: Double(item.modifiedMs) / 1000) : nil }

    /// What the engine allows, as File Provider's capabilities: Finder greys out the rest. Anything can be evicted
    /// ("Remove Download"): tavya keeps it.
    public static func capabilities(_ item: Item) -> NSFileProviderItemCapabilities {
        let c = item.capabilities
        var out: NSFileProviderItemCapabilities = [.allowsEvicting]
        if item.kind == .folder {
            if c.read { out.insert(.allowsContentEnumerating) }
            if c.addChildren { out.insert(.allowsAddingSubItems) }
        } else {
            if c.read { out.insert(.allowsReading) }
            if c.writeContents { out.insert(.allowsWriting) }
        }
        if c.rename { out.insert(.allowsRenaming) }
        if c.reparent { out.insert(.allowsReparenting) }
        if c.delete { out.insert(.allowsDeleting) }
        return out
    }
}

public enum Versions {
    /// Content: tavya's content identity (folders: one constant, their content is their children). Metadata: the
    /// engine's metadata version (it changes with the name, folder or capabilities).
    public static func of(_ item: Item) -> NSFileProviderItemVersion {
        let content = item.kind == .folder ? "folder" : item.contentVersion
        return NSFileProviderItemVersion(contentVersion: Data(content.utf8), metadataVersion: Data(item.metadataVersion.utf8))
    }

    /// The content version an edit started from (what the engine writes over).
    public static func content(_ version: NSFileProviderItemVersion) -> String? {
        let text = String(decoding: version.contentVersion, as: UTF8.self)
        return text.isEmpty || text == "folder" ? nil : text
    }
}

public enum Pages {
    /// The engine's page token for a File Provider page (none for either initial page).
    public static func engine(_ page: NSFileProviderPage) -> String? {
        if page == NSFileProviderPage.initialPageSortedByName as NSFileProviderPage || page == NSFileProviderPage.initialPageSortedByDate as NSFileProviderPage {
            return nil
        }
        let text = String(decoding: page.rawValue, as: UTF8.self)
        return text.isEmpty ? nil : text
    }

    public static func provider(_ token: String) -> NSFileProviderPage { NSFileProviderPage(Data(token.utf8)) }
}

public enum Anchors {
    public static func engine(_ anchor: NSFileProviderSyncAnchor) -> String { String(decoding: anchor.rawValue, as: UTF8.self) }
    public static func provider(_ anchor: String) -> NSFileProviderSyncAnchor { NSFileProviderSyncAnchor(Data(anchor.utf8)) }
}

public enum Errors {
    /// An engine stop as File Provider's error, with the reason a person reads. Stops that retrying can't fix
    /// (no right to write, a name tavya refuses) are `cannotSynchronize`: the system waits for the item to change
    /// instead of retrying in a loop; a full quota is `insufficientQuota`, signed out `notAuthenticated`.
    public static func provider(_ error: Error) -> NSError {
        guard let error = error as? SyncError else {
            let ns = error as NSError
            if ns.domain == NSFileProviderErrorDomain || (ns.domain == NSCocoaErrorDomain && ns.code == NSUserCancelledError) { return ns }
            return fileProvider(.cannotSynchronize, ns.localizedDescription)
        }
        switch error {
        case .NotFound(let message): return fileProvider(.noSuchItem, message)
        case .NameTaken(let message): return fileProvider(.filenameCollision, message)
        case .DeletionRejected(let message): return fileProvider(.deletionRejected, message)
        case .QuotaFull(let message): return fileProvider(.insufficientQuota, message)
        case .ReadOnly(let message): return fileProvider(.cannotSynchronize, message)
        case .NotAuthenticated: return fileProvider(.notAuthenticated, "Sign in to tavya again to keep this folder in sync.")
        case .Offline(let message): return fileProvider(.serverUnreachable, message)
        case .Cancelled: return NSError(domain: NSCocoaErrorDomain, code: NSUserCancelledError)
        case .AnchorExpired: return fileProvider(.syncAnchorExpired, "Out of date: listing again.")
        case .Failed(let message): return fileProvider(.cannotSynchronize, message)
        }
    }

    public static func fileProvider(_ code: NSFileProviderError.Code, _ message: String) -> NSError {
        NSError(domain: NSFileProviderErrorDomain, code: code.rawValue, userInfo: [NSLocalizedDescriptionKey: message])
    }
}

/// Files Finder and editors make beside real ones that never belong in tavya: kept on this Mac only.
public enum LocalOnly {
    public static func excluded(_ name: String) -> Bool {
        name == ".DS_Store" || name.hasPrefix("._") || name.hasPrefix(".~lock.") || name == ".localized"
            || (name.hasPrefix("~$") && name.count > 2) || name.hasSuffix(".sb-") || name == "Icon\r"
    }
}

/// Engine transfer progress into a Foundation Progress the system shows (Finder's pie, the download bar).
public final class ProgressBridge: TransferProgress, @unchecked Sendable {
    let progress: Foundation.Progress
    public init(_ progress: Foundation.Progress) { self.progress = progress }
    public func update(done: UInt64, total: UInt64) {
        if total > 0, progress.totalUnitCount != Int64(total) { progress.totalUnitCount = Int64(total) }
        progress.completedUnitCount = Int64(done)
    }
}

/// The range a partial read fetches: aligned as the system asks, at least `readAhead` long (fewer round trips while
/// a video plays or a PDF pages), and running to the end of the file when it gets there.
public func partialRange(requested: NSRange, alignment: Int, size: UInt64, readAhead: Int = 8 << 20) -> NSRange {
    let align = max(1, alignment)
    let start = (requested.location / align) * align
    let wanted = max(requested.location + requested.length, start + readAhead)
    var end = ((wanted + align - 1) / align) * align
    if end >= Int(size) { end = Int(size) }
    return NSRange(location: start, length: max(0, end - start))
}
