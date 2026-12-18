// The File Provider layer, without the system: its translations, and the extension's calls answered by
// the real engine (through UniFFI) over an in-memory sample project. What fileproviderd itself does
// (placeholders, hydration on open, eviction) is the OS's and is not run here.

import FileProvider
import XCTest
import TavyaSync
@testable import FinderCore

final class TranslationTests: XCTestCase {
    func item(_ kind: ItemKind, _ caps: Capabilities, id: String = "i7", parent: String = "root", name: String = "a.pdf") -> Item {
        Item(id: id, parentId: parent, name: name, kind: kind, size: 42, modifiedMs: 1_700_000_000_000, contentVersion: "c9",
             metadataVersion: "12", capabilities: caps, path: "x/\(name)")
    }

    func testIdentifiersMapTheRootBothWays() {
        XCTAssertEqual(Ids.engine(.rootContainer), "root")
        XCTAssertEqual(Ids.provider("root"), .rootContainer)
        XCTAssertEqual(Ids.provider("i12").rawValue, "i12")
        XCTAssertEqual(Ids.engine(NSFileProviderItemIdentifier("i12")), "i12")
    }

    func testItemsSayWhatTheEngineAllows() {
        let all = Capabilities(read: true, writeContents: true, addChildren: true, rename: true, reparent: true, delete: true)
        let readOnly = Capabilities(read: true, writeContents: false, addChildren: false, rename: false, reparent: false, delete: false)
        let file = FinderItem(item(.file, all))
        XCTAssertEqual(file.capabilities, [.allowsReading, .allowsWriting, .allowsRenaming, .allowsReparenting, .allowsDeleting, .allowsEvicting])
        XCTAssertEqual(FinderItem(item(.file, readOnly)).capabilities, [.allowsReading, .allowsEvicting])
        XCTAssertEqual(FinderItem(item(.folder, readOnly)).capabilities, [.allowsContentEnumerating, .allowsEvicting])
        XCTAssertEqual(FinderItem(item(.folder, all)).capabilities,
                       [.allowsContentEnumerating, .allowsAddingSubItems, .allowsRenaming, .allowsReparenting, .allowsDeleting, .allowsEvicting])
        XCTAssertEqual(file.contentType, .pdf)
        XCTAssertEqual(FinderItem(item(.file, all, name: "noext")).contentType, .data)
        XCTAssertEqual(FinderItem(item(.folder, all)).contentType, .folder)
        XCTAssertEqual(file.documentSize, 42)
        XCTAssertNil(FinderItem(item(.folder, all)).documentSize)
        XCTAssertEqual(file.contentModificationDate, Date(timeIntervalSince1970: 1_700_000_000))
        XCTAssertEqual(file.parentItemIdentifier, .rootContainer)
    }

    func testVersionsCarryContentAndMetadata() {
        let caps = Capabilities(read: true, writeContents: false, addChildren: false, rename: false, reparent: false, delete: false)
        let version = Versions.of(item(.file, caps))
        XCTAssertEqual(version.contentVersion, Data("c9".utf8))
        XCTAssertEqual(version.metadataVersion, Data("12".utf8))
        XCTAssertEqual(Versions.content(version), "c9")
        XCTAssertNil(Versions.content(Versions.of(item(.folder, caps))))
    }

    func testEveryStopBecomesAFileProviderErrorWithItsReason() {
        func code(_ error: SyncError) -> Int { Errors.provider(error).code }
        XCTAssertEqual(code(.NotFound(message: "gone")), NSFileProviderError.Code.noSuchItem.rawValue)
        XCTAssertEqual(code(.NameTaken(message: "taken")), NSFileProviderError.Code.filenameCollision.rawValue)
        XCTAssertEqual(code(.DeletionRejected(message: "changed")), NSFileProviderError.Code.deletionRejected.rawValue)
        XCTAssertEqual(code(.QuotaFull(message: "full")), NSFileProviderError.Code.insufficientQuota.rawValue)
        XCTAssertEqual(code(.ReadOnly(message: "read only")), NSFileProviderError.Code.cannotSynchronize.rawValue)
        XCTAssertEqual(code(.NotAuthenticated), NSFileProviderError.Code.notAuthenticated.rawValue)
        XCTAssertEqual(code(.Offline(message: "offline")), NSFileProviderError.Code.serverUnreachable.rawValue)
        XCTAssertEqual(code(.AnchorExpired), NSFileProviderError.Code.syncAnchorExpired.rawValue)
        XCTAssertEqual(code(.Failed(message: "no")), NSFileProviderError.Code.cannotSynchronize.rawValue)
        XCTAssertEqual(Errors.provider(SyncError.Cancelled).code, NSUserCancelledError)
        XCTAssertEqual(Errors.provider(SyncError.QuotaFull(message: "Your organization’s tavya storage is full.")).localizedDescription,
                       "Your organization’s tavya storage is full.")
        // A File Provider error passes through as it is.
        XCTAssertEqual(Errors.provider(Errors.fileProvider(.versionNoLongerAvailable, "x")).code, NSFileProviderError.Code.versionNoLongerAvailable.rawValue)
    }

    func testPagesAndAnchorsRoundTrip() {
        XCTAssertNil(Pages.engine(NSFileProviderPage.initialPageSortedByName as NSFileProviderPage))
        XCTAssertNil(Pages.engine(NSFileProviderPage.initialPageSortedByDate as NSFileProviderPage))
        XCTAssertEqual(Pages.engine(Pages.provider("7:file 0999.jpg")), "7:file 0999.jpg")
        XCTAssertEqual(Anchors.engine(Anchors.provider("abc:12:34")), "abc:12:34")
    }

    func testPartialReadsAreAlignedReadAheadAndEndAtTheEnd() {
        let r = partialRange(requested: NSRange(location: 5_000, length: 100), alignment: 4_096, size: 5_000_000_000, readAhead: 1 << 20)
        XCTAssertEqual(r.location, 4_096)
        XCTAssertEqual(r.location % 4_096, 0)
        XCTAssertEqual((r.location + r.length) % 4_096, 0)
        XCTAssertGreaterThanOrEqual(r.location + r.length, 5_100)
        XCTAssertGreaterThanOrEqual(r.length, 1 << 20)
        let tail = partialRange(requested: NSRange(location: 4_990_000_000, length: 100), alignment: 4_096, size: 4_990_000_050, readAhead: 1 << 20)
        XCTAssertEqual(tail.location + tail.length, 4_990_000_050, "runs to the end, unaligned there")
    }

    func testFinderAndEditorDroppingsStayOnThisMac() {
        for name in [".DS_Store", "._report.pdf", ".~lock.doc#", "~$budget.xlsx"] { XCTAssertTrue(LocalOnly.excluded(name), name) }
        for name in ["report.pdf", ".env.example", "~notes.txt"] { XCTAssertFalse(LocalOnly.excluded(name), name) }
    }

    func testTheAppsConfigDecodes() {
        let json = #"{"server":"https://tavya.io","projectId":"proj_1","token":"tvp_x","device":"Ana’s Mac"}"#
        XCTAssertEqual(Shared.decode(Data(json.utf8)), DomainConfig(server: "https://tavya.io", projectId: "proj_1", token: "tvp_x", device: "Ana’s Mac"))
        XCTAssertNil(Shared.decode(Data("{}".utf8)))
        XCTAssertTrue(Shared.stateDirectory(domain: "proj_1/../x").lastPathComponent.allSatisfy { $0 != "/" && $0 != "." })
    }
}

/// Collects what an enumeration reports.
final class Observer: NSObject, NSFileProviderEnumerationObserver, NSFileProviderChangeObserver {
    var items: [NSFileProviderItem] = []
    var deleted: [NSFileProviderItemIdentifier] = []
    var next: NSFileProviderPage?
    var anchor: NSFileProviderSyncAnchor?
    var error: Error?
    let done = XCTestExpectation(description: "enumerated")
    func didEnumerate(_ updatedItems: [NSFileProviderItem]) { items += updatedItems }
    func finishEnumerating(upTo nextPage: NSFileProviderPage?) { next = nextPage; done.fulfill() }
    func finishEnumeratingWithError(_ error: Error) { self.error = error; done.fulfill() }
    func didUpdate(_ updatedItems: [NSFileProviderItem]) { items += updatedItems }
    func didDeleteItems(withIdentifiers deletedItemIdentifiers: [NSFileProviderItemIdentifier]) { deleted += deletedItemIdentifiers }
    func finishEnumeratingChanges(upTo anchor: NSFileProviderSyncAnchor, moreComing: Bool) { self.anchor = anchor; done.fulfill() }
}

final class ExtensionTests: XCTestCase {
    var fp: FinderExtension!
    var engine: SyncEngine!
    var dir: URL!

    override func setUpWithError() throws {
        dir = FileManager.default.temporaryDirectory.appendingPathComponent("finder-tests-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        engine = try SyncEngine.openSample(stateDir: dir.appendingPathComponent("state").path, deviceName: "Test Mac")
        fp = FinderExtension(domain: NSFileProviderDomain(identifier: NSFileProviderDomainIdentifier("proj_test"), displayName: "Test"), engine: engine)
    }

    override func tearDown() { try? FileManager.default.removeItem(at: dir) }

    func list(_ container: NSFileProviderItemIdentifier) throws -> [NSFileProviderItem] {
        let observer = Observer()
        try fp.enumerator(for: container, request: NSFileProviderRequest()).enumerateItems(for: observer, startingAt: NSFileProviderPage.initialPageSortedByName as NSFileProviderPage)
        wait(for: [observer.done], timeout: 10)
        XCTAssertNil(observer.error)
        return observer.items
    }

    func named(_ items: [NSFileProviderItem], _ name: String) -> NSFileProviderItem { items.first { $0.filename == name }! }

    func testListsTheProjectsDataWithTheRepositoryOnTheWayReadOnly() throws {
        let root = try list(.rootContainer)
        XCTAssertEqual(root.map(\.filename).sorted(), ["notes.txt", "photos", "site"])
        let site = named(root, "site")
        XCTAssertEqual(site.capabilities ?? [], [.allowsContentEnumerating, .allowsEvicting])
        XCTAssertEqual(try list(site.itemIdentifier).map(\.filename), ["data"])
        XCTAssertTrue((named(root, "notes.txt").capabilities ?? []).contains(.allowsWriting))
        XCTAssertThrowsError(try fp.enumerator(for: .trashContainer, request: NSFileProviderRequest()))
    }

    func testFetchesCreatesRenamesAndDeletesThroughTheEngine() throws {
        let notes = named(try list(.rootContainer), "notes.txt")
        // Contents.
        let fetched = expectation(description: "fetched")
        _ = fp.fetchContents(for: notes.itemIdentifier, version: nil, request: NSFileProviderRequest()) { url, item, error in
            XCTAssertNil(error)
            XCTAssertEqual(try? Data(contentsOf: url!), Data("notes".utf8))
            XCTAssertEqual(item?.filename, "notes.txt")
            fetched.fulfill()
        }
        wait(for: [fetched], timeout: 10)
        // A new file.
        let source = dir.appendingPathComponent("new.txt")
        try Data("from the Mac".utf8).write(to: source)
        let template = FinderItem(Item(id: "", parentId: "root", name: "new.txt", kind: .file, size: 12, modifiedMs: 0, contentVersion: "",
                                       metadataVersion: "", capabilities: Capabilities(read: true, writeContents: true, addChildren: false, rename: true, reparent: true, delete: true), path: ""))
        let created = expectation(description: "created")
        var made: NSFileProviderItem?
        _ = fp.createItem(basedOn: template, fields: [.contents, .filename], contents: source, request: NSFileProviderRequest()) { item, remaining, fetch, error in
            XCTAssertNil(error); XCTAssertEqual(remaining, []); XCTAssertFalse(fetch)
            made = item; created.fulfill()
        }
        wait(for: [created], timeout: 10)
        XCTAssertEqual(made?.filename, "new.txt")
        // .DS_Store stays here.
        let excluded = expectation(description: "excluded")
        let junk = FinderItem(Item(id: "", parentId: "root", name: ".DS_Store", kind: .file, size: 1, modifiedMs: 0, contentVersion: "", metadataVersion: "",
                                   capabilities: Capabilities(read: true, writeContents: true, addChildren: false, rename: true, reparent: true, delete: true), path: ""))
        _ = fp.createItem(basedOn: junk, fields: [.contents], contents: source, request: NSFileProviderRequest()) { _, _, _, error in
            XCTAssertEqual((error as NSError?)?.code, NSFileProviderError.Code.excludedFromSync.rawValue); excluded.fulfill()
        }
        wait(for: [excluded], timeout: 10)
        // A rename keeps the identifier.
        let renamedItem = FinderItem(Item(id: made!.itemIdentifier.rawValue, parentId: "root", name: "renamed.txt", kind: .file, size: 12, modifiedMs: 0,
                                          contentVersion: "", metadataVersion: "", capabilities: Capabilities(read: true, writeContents: true, addChildren: false, rename: true, reparent: true, delete: true), path: ""))
        let renamed = expectation(description: "renamed")
        _ = fp.modifyItem(renamedItem, baseVersion: made!.itemVersion!, changedFields: [.filename], contents: nil, request: NSFileProviderRequest()) { item, _, _, error in
            XCTAssertNil(error); XCTAssertEqual(item?.itemIdentifier, made!.itemIdentifier); XCTAssertEqual(item?.filename, "renamed.txt"); renamed.fulfill()
        }
        wait(for: [renamed], timeout: 10)
        // The working set reports what changed since an anchor.
        let anchor = Anchors.provider(try engine.currentAnchor())
        let deleted = expectation(description: "deleted")
        _ = fp.deleteItem(identifier: made!.itemIdentifier, baseVersion: made!.itemVersion!, request: NSFileProviderRequest()) { error in
            XCTAssertNil(error); deleted.fulfill()
        }
        wait(for: [deleted], timeout: 10)
        let observer = Observer()
        try fp.enumerator(for: .workingSet, request: NSFileProviderRequest()).enumerateChanges!(for: observer, from: anchor)
        wait(for: [observer.done], timeout: 10)
        XCTAssertEqual(observer.deleted, [made!.itemIdentifier])
    }

    func testReimportingAdoptsOnlyTheSameBytesAndKeepsAnEditNeverUploaded() throws {
        let notes = named(try list(.rootContainer), "notes.txt")
        let template = FinderItem(Item(id: "", parentId: "root", name: "notes.txt", kind: .file, size: 5, modifiedMs: 0, contentVersion: "",
                                       metadataVersion: "", capabilities: Capabilities(read: true, writeContents: true, addChildren: false, rename: true, reparent: true, delete: true), path: ""))
        func reimport(_ bytes: String) throws -> NSFileProviderItem? {
            let source = dir.appendingPathComponent(UUID().uuidString)
            try Data(bytes.utf8).write(to: source)
            let done = expectation(description: "reimported")
            var got: NSFileProviderItem?
            _ = fp.createItem(basedOn: template, fields: [.contents, .filename], contents: source, options: [.mayAlreadyExist], request: NSFileProviderRequest()) { item, _, _, error in
                XCTAssertNil(error); got = item; done.fulfill()
            }
            wait(for: [done], timeout: 10)
            return got
        }
        // The bytes tavya has: that same item.
        XCTAssertEqual(try reimport("notes")?.itemIdentifier, notes.itemIdentifier)
        // Edited here, never uploaded, of the same size: kept beside tavya's, never taken for it.
        let edited = try reimport("NOTES")
        XCTAssertNotEqual(edited?.itemIdentifier, notes.itemIdentifier)
        XCTAssertEqual(edited?.filename, "notes (conflict, Test Mac).txt")
    }

    func testPartialReadsGiveTheRangeAtItsOffset() throws {
        let photo = named(try list(named(try list(.rootContainer), "photos").itemIdentifier), "trip.jpg")
        let done = expectation(description: "partial")
        _ = fp.fetchPartialContents(for: photo.itemIdentifier, version: photo.itemVersion!, request: NSFileProviderRequest(),
                                    minimalRange: NSRange(location: 1, length: 2), aligningTo: 4_096) { url, item, range, _, error in
            XCTAssertNil(error)
            XCTAssertEqual(range, NSRange(location: 0, length: 4), "the whole (small) file")
            XCTAssertEqual(try? Data(contentsOf: url!), Data([0xFF, 0xD8, 0xFF, 0xE0]))
            XCTAssertEqual(item?.filename, "trip.jpg")
            done.fulfill()
        }
        wait(for: [done], timeout: 10)
    }

    func testWithoutASignInEveryCallSaysSo() throws {
        let signedOut = FinderExtension(domain: NSFileProviderDomain(identifier: NSFileProviderDomainIdentifier("gone"), displayName: "Gone"), engine: nil)
        let done = expectation(description: "refused")
        _ = signedOut.item(for: .rootContainer, request: NSFileProviderRequest()) { _, error in
            XCTAssertEqual((error as NSError?)?.code, NSFileProviderError.Code.notAuthenticated.rawValue); done.fulfill()
        }
        wait(for: [done], timeout: 10)
        XCTAssertThrowsError(try signedOut.enumerator(for: .rootContainer, request: NSFileProviderRequest()))
    }
}
