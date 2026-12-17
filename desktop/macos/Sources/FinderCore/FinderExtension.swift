// tavya's File Provider extension (macOS 13+, replicated): one instance per domain, i.e. per project
// the person added to Finder. macOS keeps the placeholders, downloads a file when it's opened, frees
// space, and offers Keep Downloaded; this answers its calls from tavya's sync engine (desktop/sync)
// and nothing more. Wiki planned/files-drive § Phase 4 design, P4-2, "Sync engine boundary".

import FileProvider
import Foundation
import TavyaSync
import UniformTypeIdentifiers

/// The engine reads the domain's token from the shared keychain at each request, so a token the app renewed or
/// removed takes effect at once.
final class KeychainCredentials: Credentials, @unchecked Sendable {
    let domain: String
    init(domain: String) { self.domain = domain }
    func token() -> String? { Shared.config(domain: domain)?.token }
}

@objc(TavyaFinderExtension)
public final class FinderExtension: NSObject, NSFileProviderReplicatedExtension {
    let domain: NSFileProviderDomain
    let manager: NSFileProviderManager?
    let engine: SyncEngine?
    let queue = DispatchQueue(label: "io.tavya.finder", qos: .userInitiated, attributes: .concurrent)
    private var poll: DispatchSourceTimer?

    /// Keeps this class in the extension's executable (main.swift calls it).
    public static func linkIn() { _ = FinderExtension.self }

    public required init(domain: NSFileProviderDomain) {
        self.domain = domain
        self.manager = NSFileProviderManager(for: domain)
        self.engine = FinderExtension.openEngine(domain: domain.identifier.rawValue)
        super.init()
        startPolling()
    }

    /// An engine with a test project (FinderCoreTests): the same calls, no keychain, no system.
    init(domain: NSFileProviderDomain, engine: SyncEngine?) {
        self.domain = domain
        self.manager = nil
        self.engine = engine
        super.init()
    }

    static func openEngine(domain: String) -> SyncEngine? {
        guard let config = Shared.config(domain: domain) else { return nil }
        let state = Shared.stateDirectory(domain: domain)
        return try? SyncEngine.open(config: EngineConfig(server: config.server, projectId: config.projectId, deviceName: config.device,
                                                         stateDir: state.path), credentials: KeychainCredentials(domain: domain))
    }

    public func invalidate() {
        poll?.cancel()
        poll = nil
    }

    /// While the extension runs, the log is read every minute (one small request); the app also signals a domain
    /// when tavya tells it Files changed, and every minute while it runs.
    private func startPolling() {
        guard engine != nil else { return }
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now() + 60, repeating: 60, leeway: .seconds(10))
        timer.setEventHandler { [weak self] in self?.pullAndSignal() }
        timer.resume()
        poll = timer
    }

    func pullAndSignal() {
        guard let engine, let result = try? engine.pull(), result.changed else { return }
        signalWorkingSet()
    }

    func signalWorkingSet() {
        manager?.signalEnumerator(for: .workingSet) { _ in }
    }

    private func run(_ progress: Foundation.Progress, _ work: @escaping (SyncEngine) throws -> Void, failed: @escaping (Error) -> Void) {
        guard let engine else {
            failed(Errors.fileProvider(.notAuthenticated, "Sign in to tavya in the app to keep this folder in sync."))
            return
        }
        queue.async {
            do { try work(engine) } catch { failed(Errors.provider(error)) }
            if progress.completedUnitCount < progress.totalUnitCount { progress.completedUnitCount = progress.totalUnitCount }
        }
    }

    // ── items ──────────────────────────────────────────────────────────────

    public func item(for identifier: NSFileProviderItemIdentifier, request: NSFileProviderRequest,
                     completionHandler: @escaping (NSFileProviderItem?, Error?) -> Void) -> Foundation.Progress {
        let progress = Foundation.Progress(totalUnitCount: 1)
        run(progress, { engine in completionHandler(FinderItem(try engine.item(id: Ids.engine(identifier))), nil) },
            failed: { completionHandler(nil, $0) })
        return progress
    }

    public func enumerator(for containerItemIdentifier: NSFileProviderItemIdentifier, request: NSFileProviderRequest) throws -> NSFileProviderEnumerator {
        guard let engine else { throw Errors.fileProvider(.notAuthenticated, "Sign in to tavya in the app to keep this folder in sync.") }
        if containerItemIdentifier == .workingSet { return Enumerator(engine: engine, container: nil) }
        // There is no Trash in Finder's domain: a delete goes to tavya's Trash (restore it in Files).
        if containerItemIdentifier == .trashContainer { throw Errors.fileProvider(.noSuchItem, "No Trash here: see tavya's Trash in Files.") }
        return Enumerator(engine: engine, container: Ids.engine(containerItemIdentifier))
    }

    // ── contents ───────────────────────────────────────────────────────────

    func temporaryFile() throws -> URL {
        let directory = try manager?.temporaryDirectoryURL() ?? FileManager.default.temporaryDirectory
        return directory.appendingPathComponent(UUID().uuidString)
    }

    public func fetchContents(for itemIdentifier: NSFileProviderItemIdentifier, version requestedVersion: NSFileProviderItemVersion?,
                              request: NSFileProviderRequest, completionHandler: @escaping (URL?, NSFileProviderItem?, Error?) -> Void) -> Foundation.Progress {
        let progress = Foundation.Progress(totalUnitCount: 100)
        let cancel = Cancel()
        progress.cancellationHandler = { cancel.cancel() }
        run(progress, { engine in
            let url = try self.temporaryFile()
            let item = try engine.fetch(id: Ids.engine(itemIdentifier), destination: url.path, progress: ProgressBridge(progress), cancel: cancel)
            completionHandler(url, FinderItem(item), nil)
        }, failed: { completionHandler(nil, nil, $0) })
        return progress
    }

    // ── changes made on this Mac ───────────────────────────────────────────

    public func createItem(basedOn itemTemplate: NSFileProviderItem, fields: NSFileProviderItemFields, contents url: URL?,
                           options: NSFileProviderCreateItemOptions = [], request: NSFileProviderRequest,
                           completionHandler: @escaping (NSFileProviderItem?, NSFileProviderItemFields, Bool, Error?) -> Void) -> Foundation.Progress {
        let progress = Foundation.Progress(totalUnitCount: 100)
        let cancel = Cancel()
        progress.cancellationHandler = { cancel.cancel() }
        let name = itemTemplate.filename
        let type = itemTemplate.contentType ?? nil
        if LocalOnly.excluded(name) || type?.conforms(to: .symbolicLink) == true || type?.conforms(to: .aliasFile) == true {
            completionHandler(nil, [], false, Errors.fileProvider(.excludedFromSync, "Kept on this Mac only."))
            return progress
        }
        let kind: ItemKind = type?.conforms(to: .folder) == true ? .folder : .file
        let parent = Ids.engine(itemTemplate.parentItemIdentifier)
        run(progress, { engine in
            // Also how the system re-imports what the domain had (`.mayAlreadyExist`): the engine compares the bytes, so a
            // file tavya holds exactly is that same item (nothing sent), and one edited here and never uploaded is kept
            // beside tavya's as a conflict copy, never reported as tavya's.
            let item = try engine.create(parent: parent, name: name, kind: kind, contents: kind == .file ? url?.path : nil,
                                         progress: ProgressBridge(progress), cancel: cancel)
            // A name taken meanwhile: tavya kept both, and this file comes back under its conflict copy's name.
            if item.name != name { self.signalWorkingSet() }
            completionHandler(FinderItem(item), [], false, nil)
        }, failed: { completionHandler(nil, [], false, $0) })
        return progress
    }

    public func modifyItem(_ item: NSFileProviderItem, baseVersion version: NSFileProviderItemVersion, changedFields: NSFileProviderItemFields,
                           contents newContents: URL?, options: NSFileProviderModifyItemOptions = [], request: NSFileProviderRequest,
                           completionHandler: @escaping (NSFileProviderItem?, NSFileProviderItemFields, Bool, Error?) -> Void) -> Foundation.Progress {
        let progress = Foundation.Progress(totalUnitCount: 100)
        let cancel = Cancel()
        progress.cancellationHandler = { cancel.cancel() }
        let id = Ids.engine(item.itemIdentifier)
        let changes = ItemChanges(
            name: changedFields.contains(.filename) ? item.filename : nil,
            parentId: changedFields.contains(.parentItemIdentifier) ? Ids.engine(item.parentItemIdentifier) : nil,
            contents: changedFields.contains(.contents) ? newContents?.path : nil)
        run(progress, { engine in
            // Dates, tags and the like stay on this Mac: tavya keeps names, folders and contents.
            if changes.name == nil, changes.parentId == nil, changes.contents == nil {
                completionHandler(FinderItem(try engine.item(id: id)), [], false, nil)
                return
            }
            let done = try engine.modify(id: id, baseVersion: Versions.content(version), changes: changes, progress: ProgressBridge(progress), cancel: cancel)
            if done.conflictCopy != nil { self.signalWorkingSet() }
            // Lost a race: tavya's version stays at this item (download it again); the edit is the conflict copy beside it.
            completionHandler(FinderItem(done.item), [], done.conflictCopy != nil, nil)
        }, failed: { completionHandler(nil, [], false, $0) })
        return progress
    }

    public func deleteItem(identifier: NSFileProviderItemIdentifier, baseVersion version: NSFileProviderItemVersion,
                           options: NSFileProviderDeleteItemOptions = [], request: NSFileProviderRequest,
                           completionHandler: @escaping (Error?) -> Void) -> Foundation.Progress {
        let progress = Foundation.Progress(totalUnitCount: 1)
        run(progress, { engine in
            do {
                try engine.delete(id: Ids.engine(identifier), baseVersion: Versions.content(version), recursive: options.contains(.recursive))
            } catch let error as SyncError {
                // Refused for what Finder had not shown: it reads that now (the engine's next pull says "changed"), so the
                // folder comes back with it, even with the app closed.
                if case .DeletionRejected = error { self.queue.async { self.pullAndSignal() } }
                throw error
            }
            completionHandler(nil)
        }, failed: { completionHandler($0) })
        return progress
    }
}

// Opening a big file reads only what is asked for (a video's first seconds, a PDF's first pages), by range.
extension FinderExtension: NSFileProviderPartialContentFetching {
    public func fetchPartialContents(for itemIdentifier: NSFileProviderItemIdentifier, version requestedVersion: NSFileProviderItemVersion,
                                     request: NSFileProviderRequest, minimalRange requestedRange: NSRange, aligningTo alignment: Int,
                                     options: NSFileProviderFetchContentsOptions = [],
                                     completionHandler: @escaping (URL?, NSFileProviderItem?, NSRange, NSFileProviderMaterializationFlags, Error?) -> Void)
        -> Foundation.Progress {
        let progress = Foundation.Progress(totalUnitCount: 1)
        let cancel = Cancel()
        progress.cancellationHandler = { cancel.cancel() }
        let id = Ids.engine(itemIdentifier)
        run(progress, { engine in
            let size = try engine.item(id: id).size
            let range = partialRange(requested: requestedRange, alignment: alignment, size: size)
            let url = try self.temporaryFile()
            do {
                let item = try engine.fetchRange(id: id, version: Versions.content(requestedVersion), offset: UInt64(range.location),
                                                 length: UInt64(range.length), destination: url.path, cancel: cancel)
                completionHandler(url, FinderItem(item), range, [], nil)
            } catch SyncError.Failed(_) {
                // Not that version any more: the system asks for the new one.
                throw Errors.fileProvider(.versionNoLongerAvailable, "It changed on tavya meanwhile.")
            }
        }, failed: { completionHandler(nil, nil, NSRange(location: 0, length: 0), [], $0) })
        return progress
    }
}
