import Foundation
import XCTest
@testable import CameraBackupCore

/// The engine against a stand-in tavya and photos as files: the same cases as Android's EngineTest.
final class EngineTests: XCTestCase {
    static let dec: Int64 = 1_797_242_400_000 // 2026-12-14 10:00 UTC
    static let nov: Int64 = 1_793_606_400_000 // 2026-11-02 08:00 UTC

    var dir: URL!
    var tavya: FakeTavya!
    var photos: MemoryLibrary!
    var settings = BackupSettings()
    var clock: Int64 = dec + 86_400_000
    var wifi = true
    var token: String? = "good"
    var heard: [BackupStatus] = []
    var account: String?

    final class TestDevice: BackupDevice {
        unowned let test: EngineTests
        init(_ test: EngineTests) { self.test = test }
        var now: Int64 { test.clock }
        var zone: TimeZone { TimeZone(identifier: "Europe/Berlin")! }
        func onAllowedNetwork(wifiOnly: Bool) -> Bool { test.wifi || !wifiOnly }
        func sleep(ms: Int64) { test.clock += ms }
    }

    final class TestTokens: BackupTokens {
        unowned let test: EngineTests
        init(_ test: EngineTests) { self.test = test }
        func token() throws -> String { guard let t = test.token else { throw BackupSignedOut() }; return t }
        func forget() {}
        func account() -> String? { test.account }
    }

    override func setUpWithError() throws {
        dir = FileManager.default.temporaryDirectory.appendingPathComponent("camera-backup-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        tavya = FakeTavya()
        photos = MemoryLibrary(dir: dir)
        settings = BackupSettings()
        settings.enabled = true
        settings.projectId = "p1"
        settings.organizationId = "o1"
        clock = Self.dec + 86_400_000
        account = nil
    }

    override func tearDownWithError() throws { try? FileManager.default.removeItem(at: dir) }

    func engine(_ store: BackupRecordStore) -> BackupEngine {
        let server = BackupServer(http: tavya, origin: URL(string: "https://tavya.test")!, projectId: "p1", organizationId: "o1", tokens: TestTokens(self))
        let engine = BackupEngine(settings: settings, store: store, library: photos, server: server, device: TestDevice(self)) { [weak self] in self?.heard.append($0) }
        engine.parallel = 1
        return engine
    }

    @discardableResult
    func backup(manual: Bool = false) throws -> BackupStatus {
        let store = try BackupRecordStore(url: dir.appendingPathComponent("records-p1.log"))
        defer { store.close() }
        return try engine(store).run(manual: manual)
    }

    func testBacksUpEachPhotoOnceIntoItsMonthFolder() throws {
        photos.put("image:1", "IMG_0001.HEIC", Self.dec, bytes("one", 40_000))
            .put("image:2", "IMG_0002.JPG", Self.nov, bytes("two", 30_000))
            .put("video:3", "VID_0003.MOV", Self.dec, bytes("three", 90_000), video: true)
        let status = try backup()
        XCTAssertEqual(status.state, "done")
        XCTAssertEqual(status.done, 3)
        XCTAssertEqual(tavya.files["Camera/2026/12/IMG_0001.HEIC"]?.first, bytes("one", 40_000))
        XCTAssertEqual(tavya.files["Camera/2026/11/IMG_0002.JPG"]?.first, bytes("two", 30_000))
        XCTAssertEqual(tavya.files["Camera/2026/12/VID_0003.MOV"]?.first, bytes("three", 90_000))
        XCTAssertEqual(tavya.count("POST /api/projects/p1/files/uploads"), 3)
        XCTAssertEqual(tavya.count("POST /api/projects/p1/files/changes"), 1)
        for op in tavya.ops { XCTAssertTrue(op["expect"] is NSNull) }
        XCTAssertTrue(heard.contains { $0.state == "uploading" && $0.done == 1 && $0.total == 3 })
        let requests = tavya.requests.count, opened = photos.opened
        let again = try backup()
        XCTAssertEqual(again.state, "done")
        XCTAssertEqual(again.total, 0)
        XCTAssertEqual(tavya.requests.count, requests)
        XCTAssertEqual(photos.opened, opened)
    }

    func testAnEditedPhotoBecomesANewVersionAndSameBytesAreNeverSentAgain() throws {
        photos.put("image:1", "IMG_0001.HEIC", Self.dec, bytes("one", 40_000))
        try backup()
        photos.edit("image:1", bytes("one, brighter", 41_000))
        XCTAssertEqual(try backup().done, 1)
        XCTAssertEqual(tavya.files["Camera/2026/12/IMG_0001.HEIC"]?.count, 2)
        XCTAssertEqual(tavya.files["Camera/2026/12/IMG_0001.HEIC"]?.last, bytes("one, brighter", 41_000))
        XCTAssertFalse(tavya.ops[1].keys.contains("expect"))
        photos.edit("image:1", bytes("one, brighter", 41_000))
        let received = tavya.bytesReceived
        XCTAssertEqual(try backup().done, 0)
        XCTAssertEqual(tavya.bytesReceived, received)
    }

    func testANameTakenByAnotherFileGetsTheAssetsSuffixAndTheSameFileIsAdopted() throws {
        tavya.files["Camera/2026/12/IMG_0001.HEIC"] = [bytes("theirs", 1_000)]
        tavya.files["Camera/2026/12/IMG_0002.HEIC"] = [bytes("mine", 2_000)]
        photos.put("image:1042", "IMG_0001.HEIC", Self.dec, bytes("ours", 5_000))
            .put("image:2", "IMG_0002.HEIC", Self.dec, bytes("mine", 2_000))
        XCTAssertEqual(try backup().state, "done")
        XCTAssertEqual(tavya.files["Camera/2026/12/IMG_0001 (d9529d).HEIC"]?.first, bytes("ours", 5_000))
        XCTAssertEqual(tavya.files["Camera/2026/12/IMG_0002.HEIC"]?.count, 1)
        XCTAssertEqual(tavya.count("POST /api/projects/p1/files/uploads"), 1)
        XCTAssertEqual(tavya.count("GET /api/projects/p1/files?"), 1)
    }

    func testAFullStorageStopsWithoutALoopAndResumesWhenThereIsRoom() throws {
        photos.put("image:1", "IMG_0001.HEIC", Self.dec, bytes("one", 40_000))
        tavya.full = true
        let stopped = try backup()
        XCTAssertEqual(stopped.reason, "storage-full")
        XCTAssertEqual(stopped.next, clock + 900_000)
        let requests = tavya.requests.count
        photos.put("image:2", "IMG_0002.HEIC", Self.dec, bytes("two", 1_000))
        XCTAssertEqual(try backup().reason, "storage-full")
        XCTAssertEqual(tavya.requests.count, requests)
        clock += 900_000
        let still = try backup()
        XCTAssertEqual(still.next, clock + 1_800_000)
        XCTAssertEqual(tavya.requests.count, requests + 1)
        XCTAssertTrue(tavya.requests[requests].hasPrefix("GET /api/organizations/o1/storage-usage"))
        tavya.full = false
        clock += 1_800_000
        XCTAssertEqual(try backup().state, "done")
        XCTAssertEqual(tavya.files.count, 2)
    }

    func testAFullStorageWhenWritingKeepsTheSentBytesForLater() throws {
        photos.put("image:1", "IMG_0001.HEIC", Self.dec, bytes("one", 40_000))
        tavya.commitStatus = 507
        tavya.commitStatusTimes = 1
        XCTAssertEqual(try backup().reason, "storage-full")
        let received = tavya.bytesReceived
        XCTAssertEqual(try backup(manual: true).state, "done")
        XCTAssertEqual(tavya.bytesReceived, received)
    }

    func testSigningOutStopsItUntilSignedInAgain() throws {
        photos.put("image:1", "IMG_0001.HEIC", Self.dec, bytes("one", 4_000))
        token = nil
        XCTAssertEqual(try backup().reason, "signed-out")
        XCTAssertTrue(tavya.requests.isEmpty)
        token = "revoked"
        XCTAssertEqual(try backup().reason, "signed-out")
        token = "good"
        XCTAssertEqual(try backup().state, "done")
    }

    func testLostWriteAccessStopsAndIsTriedLater() throws {
        photos.put("image:1", "IMG_0001.HEIC", Self.dec, bytes("one", 4_000))
        tavya.createStatus = 404
        let stopped = try backup()
        XCTAssertEqual(stopped.reason, "no-permission")
        XCTAssertEqual(stopped.next, clock + 3_600_000)
        let requests = tavya.requests.count
        XCTAssertEqual(try backup().reason, "no-permission")
        XCTAssertEqual(tavya.requests.count, requests)
        tavya.createStatus = 0
        clock += 3_600_000
        XCTAssertEqual(try backup().state, "done")
    }

    func testADropResumesAtTheServersOffsetAndAKilledAppResumesTheSameUpload() throws {
        let video = bytes("long video", 20 * 1024 * 1024 + 123)
        photos.put("video:9", "VID_0009.MP4", Self.dec, video, video: true)
        tavya.dropPartAfter = 3 * 1024 * 1024
        XCTAssertEqual(try backup().state, "done")
        XCTAssertEqual(tavya.files["Camera/2026/12/VID_0009.MP4"]?.first, video)
        XCTAssertEqual(tavya.bytesReceived, Int64(video.count))

        let second = bytes("second video", 20 * 1024 * 1024)
        photos.put("video:10", "VID_0010.MP4", Self.dec, second, video: true)
        tavya.dropPartAfter = 5 * 1024 * 1024
        BackupEngine.killAfterDrop = true
        XCTAssertThrowsError(try backup())
        BackupEngine.killAfterDrop = false
        let before = tavya.bytesReceived
        XCTAssertEqual(try backup().state, "done")
        XCTAssertEqual(tavya.files["Camera/2026/12/VID_0010.MP4"]?.first, second)
        XCTAssertEqual(tavya.bytesReceived - before, Int64(second.count - 5 * 1024 * 1024))
        XCTAssertEqual(tavya.count("POST /api/projects/p1/files/uploads"), 2)
    }

    func testWaitsForWifiAndRespectsVideosAndTheFirstRunsChoice() throws {
        photos.put("image:1", "OLD.JPG", Self.nov, bytes("old", 1_000))
            .put("image:2", "NEW.JPG", Self.dec, bytes("new", 1_000))
            .put("video:3", "NEW.MOV", Self.dec, bytes("clip", 1_000), video: true)
        settings.videos = false
        settings.since = Self.dec - 1
        wifi = false
        let waiting = try backup()
        XCTAssertEqual(waiting.state, "waiting")
        XCTAssertEqual(waiting.reason, "wifi")
        XCTAssertTrue(tavya.requests.isEmpty)
        wifi = true
        XCTAssertEqual(try backup().state, "done")
        XCTAssertEqual(Array(tavya.files.keys), ["Camera/2026/12/NEW.JPG"])
        settings.videos = true
        XCTAssertEqual(try backup().done, 1)
        XCTAssertNotNil(tavya.files["Camera/2026/12/NEW.MOV"])
    }

    func testDeletingOnThePhoneNeverDeletesInTavya() throws {
        photos.put("image:1", "IMG_0001.HEIC", Self.dec, bytes("one", 4_000)).put("image:2", "IMG_0002.HEIC", Self.dec, bytes("two", 4_000))
        try backup()
        photos.delete("image:1")
        photos.put("image:3", "IMG_0003.HEIC", Self.dec, bytes("three", 4_000))
        try backup()
        XCTAssertEqual(tavya.files.count, 3)
        for op in tavya.ops { XCTAssertEqual(op["op"] as? String, "write") }
        XCTAssertFalse(tavya.requests.contains { $0.hasPrefix("DELETE") })
    }

    func testABusyRepositoryIsWaitedOutAndARaceForANameIsRenamed() throws {
        photos.put("image:1042", "IMG_0001.HEIC", Self.dec, bytes("ours", 5_000))
        tavya.commitStatus = 409
        tavya.commitStatusTimes = 1
        XCTAssertEqual(try backup().state, "done")
        XCTAssertNotNil(tavya.files["Camera/2026/12/IMG_0001.HEIC"])
        photos.put("image:1042b", "IMG_0005.HEIC", Self.dec, bytes("ours too", 5_000))
        BackupEngine.beforeCommit = { [unowned self] in self.tavya.files["Camera/2026/12/IMG_0005.HEIC"] = [bytes("theirs", 10)] }
        defer { BackupEngine.beforeCommit = nil }
        XCTAssertEqual(try backup().state, "done")
        XCTAssertEqual(tavya.files["Camera/2026/12/IMG_0005.HEIC"]?.count, 1)
        XCTAssertNotNil(tavya.files["Camera/2026/12/" + BackupNames.clash("IMG_0005.HEIC", key: "image:1042b", longer: false)])
    }

    func testAPhotoTavyaRefusesIsSkippedAfterThreeTries() throws {
        photos.put("image:1", "IMG_0001.HEIC", Self.dec, bytes("one", 4_000))
        tavya.createStatus = 400
        XCTAssertEqual(try backup().done, 0)
        try backup()
        XCTAssertEqual(try backup().skipped, 1)
        tavya.createStatus = 0
        photos.put("image:2", "IMG_0002.HEIC", Self.dec, bytes("two", 4_000))
        let after = try backup()
        XCTAssertEqual(after.done, 1)
        XCTAssertEqual(after.skipped, 1)
        XCTAssertNil(tavya.files["Camera/2026/12/IMG_0001.HEIC"])
    }

    func testNoPhotoAccessAndOffDoNothing() throws {
        photos.put("image:1", "IMG_0001.HEIC", Self.dec, bytes("one", 4_000))
        photos.access = .limited
        XCTAssertEqual(try backup().state, "done", "Limited access backs up what it may see")
        photos.access = .denied
        XCTAssertEqual(try backup().reason, "no-photos")
        settings.enabled = false
        XCTAssertEqual(try backup().state, "off")
        XCTAssertEqual(tavya.files.count, 1)
    }

    func testStopsBetweenFilesAtItsDeadline() throws {
        for i in 0..<5 { photos.put("image:\(i)", "IMG_\(i).JPG", Self.dec + Int64(i), bytes("p\(i)", 2_000)) }
        let store = try BackupRecordStore(url: dir.appendingPathComponent("records-p1.log"))
        BackupEngine.afterFile = { [unowned self] in self.clock += 60_000 }
        let status = try engine(store).run(deadline: clock + 150_000)
        BackupEngine.afterFile = nil
        store.close()
        XCTAssertEqual(status.state, "uploading")
        XCTAssertEqual(status.total, 5)
        XCTAssertEqual(tavya.files.count, status.done)
        XCTAssertNotNil(tavya.files["Camera/2026/12/IMG_4.JPG"])
        XCTAssertEqual(try backup().state, "done")
        XCTAssertEqual(tavya.files.count, 5)
    }

    func testTheRecordSurvivesATornLineAndCompacts() throws {
        let url = dir.appendingPathComponent("records.log")
        let store = try BackupRecordStore(url: url)
        var a = BackupRecord(key: "image:1", name: "IMG_0001.HEIC", created: 10, size: 100, sig: "s1", video: false)
        for i in 0..<3000 { a.sig = "s\(i)"; try store.put(a) }
        try store.setMeta("cursor", "42")
        store.close()
        let handle = try FileHandle(forWritingTo: url)
        handle.seekToEndOfFile()
        handle.write(Data("{\"k\":\"image:3\",\"n\":\"IMG".utf8))
        try handle.close()
        let again = try BackupRecordStore(url: url)
        XCTAssertEqual(again.get("image:1")?.sig, "s2999")
        XCTAssertNil(again.get("image:3"))
        XCTAssertEqual(again.meta("cursor"), "42")
        try again.put(BackupRecord(key: "image:4", name: "x", created: 1, size: 1, sig: "s", video: false))
        again.close()
        let third = try BackupRecordStore(url: url)
        XCTAssertEqual(third.count, 2)
        third.close()
        XCTAssertLessThan(try String(contentsOf: url, encoding: .utf8).split(separator: "\n").count, 1_200)
    }

    func testACommitWhoseReplyIsLostIsAdoptedNotUploadedAgain() throws {
        photos.put("image:1", "IMG_0001.HEIC", Self.dec, bytes("one", 40_000))
            .put("image:2", "IMG_0002.HEIC", Self.dec, bytes("two", 30_000))
            .put("image:3", "IMG_0003.HEIC", Self.dec, bytes("three", 20_000))
        tavya.loseCommitReplies = 1
        let status = try backup()
        XCTAssertEqual(status.state, "done")
        XCTAssertEqual(status.done, 3)
        XCTAssertEqual(tavya.files.keys.sorted(), ["Camera/2026/12/IMG_0001.HEIC", "Camera/2026/12/IMG_0002.HEIC", "Camera/2026/12/IMG_0003.HEIC"])
        for versions in tavya.files.values { XCTAssertEqual(versions.count, 1) }
        XCTAssertEqual(tavya.bytesReceived, 90_000)
        XCTAssertEqual(tavya.commits, 1)
        let received = tavya.bytesReceived
        XCTAssertEqual(try backup().total, 0)
        XCTAssertEqual(tavya.bytesReceived, received)
    }

    func testKilledAfterTheCommitBeforeRecordingItTheNextRunAdoptsTheFiles() throws {
        photos.put("image:1", "IMG_0001.HEIC", Self.dec, bytes("one", 40_000)).put("image:2", "IMG_0002.HEIC", Self.dec, bytes("two", 30_000))
        BackupEngine.killAfterCommit = true
        XCTAssertThrowsError(try backup())
        BackupEngine.killAfterCommit = false
        XCTAssertEqual(tavya.files.count, 2)
        let received = tavya.bytesReceived
        XCTAssertEqual(try backup().state, "done")
        XCTAssertEqual(tavya.files.count, 2)
        for versions in tavya.files.values { XCTAssertEqual(versions.count, 1) }
        XCTAssertEqual(tavya.bytesReceived, received)
        XCTAssertEqual(tavya.count("POST /api/projects/p1/files/uploads"), 2)
    }

    func testAnEditWhoseCommitReplyIsLostIsOneNewVersion() throws {
        photos.put("image:1", "IMG_0001.HEIC", Self.dec, bytes("one", 40_000))
        try backup()
        photos.edit("image:1", bytes("one, brighter", 41_000))
        tavya.loseCommitReplies = 1
        XCTAssertEqual(try backup().state, "done")
        XCTAssertEqual(tavya.files["Camera/2026/12/IMG_0001.HEIC"]?.count, 2)
        XCTAssertEqual(tavya.files.count, 1)
    }

    func testAFileThereWithTheSameNameAndSizeButOtherBytesIsNotAdopted() throws {
        tavya.files["Camera/2026/12/IMG_0001.HEIC"] = [bytes("theirs", 5_000)]
        photos.put("image:1042", "IMG_0001.HEIC", Self.dec, bytes("ours", 5_000))
        XCTAssertEqual(try backup().state, "done")
        XCTAssertEqual(tavya.files["Camera/2026/12/IMG_0001 (d9529d).HEIC"]?.first, bytes("ours", 5_000))
        XCTAssertEqual(tavya.files["Camera/2026/12/IMG_0001.HEIC"]?.first, bytes("theirs", 5_000))
    }

    func testAPhotoThePhoneCannotReadIsTriedAgainLaterNeverSkipped() throws {
        photos.put("image:1", "IMG_0001.HEIC", Self.dec, bytes("one", 4_000)).put("image:2", "IMG_0002.HEIC", Self.dec - 1, bytes("two", 4_000))
        photos.unreadable.insert("image:1")
        let first = try backup()
        XCTAssertEqual(first.done, 1)
        XCTAssertEqual(first.skipped, 0)
        XCTAssertEqual(first.unread, 1)
        let opened = photos.opened
        XCTAssertEqual(try backup().unread, 1)
        XCTAssertEqual(photos.opened, opened)
        for _ in 0..<5 { clock += 7 * 3_600_000; try backup() }
        XCTAssertEqual(try backup().skipped, 0)
        photos.unreadable.removeAll()
        clock += 7 * 3_600_000
        let later = try backup()
        XCTAssertEqual(later.done, 1)
        XCTAssertEqual(later.unread, 0)
        XCTAssertEqual(tavya.files.count, 2)
    }

    func testPhotosChosenLaterUnderLimitedAccessAreFound() throws {
        photos.access = .limited
        photos.put("image:1", "IMG_0001.HEIC", Self.dec, bytes("one", 4_000))
        try backup()
        photos.reveal("image:2", "IMG_0002.HEIC", Self.dec, bytes("two", 4_000))
        XCTAssertEqual(try backup().done, 1)
        XCTAssertEqual(tavya.files.count, 2)
    }

    func testCancelledItStopsBetweenFilesAndTheRestWaits() throws {
        for i in 0..<4 { photos.put("image:\(i)", "IMG_\(i).JPG", Self.dec + Int64(i), bytes("p\(i)", 2_000)) }
        let store = try BackupRecordStore(url: dir.appendingPathComponent("records-p1.log"))
        let engine = engine(store)
        BackupEngine.afterFile = { engine.cancel() }
        let status = try engine.run()
        BackupEngine.afterFile = nil
        store.close()
        XCTAssertEqual(status.state, "uploading")
        XCTAssertEqual(status.done, 1)
        XCTAssertEqual(tavya.files.count, 1)
        XCTAssertEqual(try backup().state, "done")
        XCTAssertEqual(tavya.files.count, 4)
    }

    func testAnotherAccountOnThePhoneStopsIt() throws {
        photos.put("image:1", "IMG_0001.HEIC", Self.dec, bytes("one", 4_000))
        settings.grant = "grant-of-a"
        account = "grant-of-b"
        let stopped = try backup()
        XCTAssertEqual(stopped.reason, "other-account")
        XCTAssertTrue(tavya.requests.isEmpty)
        account = "grant-of-a"
        XCTAssertEqual(try backup().state, "done")
    }

    func testANameTakenAtEveryCandidateSkipsOnlyThatFile() throws {
        photos.put("image:7", "IMG_0007.HEIC", Self.dec, bytes("seven", 5_000)).put("image:8", "IMG_0008.HEIC", Self.dec, bytes("eight", 5_000))
        BackupEngine.beforeCommit = { [unowned self] in
            self.tavya.files["Camera/2026/12/IMG_0007.HEIC"] = [bytes("a", 10)]
            self.tavya.files["Camera/2026/12/" + BackupNames.clash("IMG_0007.HEIC", key: "image:7", longer: false)] = [bytes("b", 11)]
            self.tavya.files["Camera/2026/12/" + BackupNames.clash("IMG_0007.HEIC", key: "image:7", longer: true)] = [bytes("c", 12)]
        }
        defer { BackupEngine.beforeCommit = nil }
        XCTAssertEqual(try backup().state, "done")
        XCTAssertEqual(tavya.files["Camera/2026/12/IMG_0008.HEIC"]?.first, bytes("eight", 5_000))
        XCTAssertEqual(tavya.files["Camera/2026/12/IMG_0007.HEIC"]?.count, 1)
    }
}
