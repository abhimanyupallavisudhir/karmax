import Foundation
import XCTest
@testable import CameraBackupCore

/// Camera backup's shared rules, from mobile/shared/camera-backup-vectors.json:
/// the Android engine's RulesTest reads the same file.
final class RulesTests: XCTestCase {
    static func vectors() throws -> [String: Any] {
        let here = URL(fileURLWithPath: #filePath)
        let file = here.deletingLastPathComponent().appendingPathComponent("../../../../shared/camera-backup-vectors.json").standardizedFileURL
        return try JSONSerialization.jsonObject(with: Data(contentsOf: file)) as! [String: Any]
    }

    func list(_ name: String) throws -> [[String: Any]] { try Self.vectors()[name] as! [[String: Any]] }

    func testMonthFoldersFollowThePhonesZone() throws {
        for v in try list("folders") {
            XCTAssertEqual(BackupNames.folder((v["created"] as! NSNumber).int64Value, zone: TimeZone(identifier: v["zone"] as! String)!),
                           v["folder"] as? String, v["why"] as? String ?? "")
        }
    }

    func testNamesAreSafeFileNames() throws {
        for v in try list("names") {
            var input = v["in"] as! String, output = v["out"] as! String
            if input == "LONGNAME_PLACEHOLDER" {
                input = String(repeating: "é", count: 300) + ".heic"
                output = String(repeating: "é", count: 97) + ".heic"
            }
            XCTAssertEqual(BackupNames.safe(input), output, v["why"] as? String ?? input)
            XCTAssertLessThanOrEqual(BackupNames.safe(input).utf8.count, BackupNames.maxBytes)
        }
    }

    func testAClashTakesASuffixFromTheAssetNotFromOrder() throws {
        for v in try list("clashes") {
            XCTAssertEqual(BackupNames.clash(v["name"] as! String, key: v["key"] as! String, longer: false), v["out"] as? String)
            XCTAssertEqual(BackupNames.clash(v["name"] as! String, key: v["key"] as! String, longer: true), v["long"] as? String)
        }
    }

    func testEveryAnswerHasOneOutcome() throws {
        for v in try list("answers") {
            let step = BackupPolicy.Step(rawValue: v["step"] as! String)!
            XCTAssertEqual(BackupPolicy.outcome(step, v["status"] as! Int).rawValue, v["outcome"] as? String, "\(step) \(v["status"]!)")
        }
    }

    func testBackoffGrowsAndIsBounded() throws {
        for v in try list("backoff") {
            let attempt = v["attempt"] as! Int, reason = v["reason"] as! String
            let ms = reason == "unreadable" ? BackupPolicy.readBackoffMs(attempt: attempt)
                : BackupPolicy.backoffMs(BackupPolicy.Outcome(rawValue: reason)!, attempt: attempt)
            XCTAssertEqual(ms, (v["seconds"] as! NSNumber).int64Value * 1000, "\(reason) #\(attempt)")
        }
    }

    func testPartsLastAboutTwentySecondsWithinBounds() throws {
        for v in try list("parts") {
            XCTAssertEqual(BackupPolicy.nextPart(bytes: (v["bytes"] as! NSNumber).int64Value, ms: (v["ms"] as! NSNumber).int64Value),
                           (v["next"] as! NSNumber).int64Value)
        }
    }

    func testSha256() {
        XCTAssertEqual(BackupSHA256.hex(Data("abc".utf8)), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
        XCTAssertEqual(BackupSHA256.hex(Data()), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
        let million = Data(repeating: UInt8(ascii: "a"), count: 1_000_000)
        XCTAssertEqual(BackupSHA256.hex(million), "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0")
    }

    func testTheRecordLineIsAndroidsFormat() throws {
        var r = BackupRecord(key: "image:1", name: "IMG \"1\".HEIC", created: 10, size: 100, sig: "s", video: true)
        r.state = BackupRecord.done
        r.fp = "ab"
        r.path = "Camera/2026/12/IMG \"1\".HEIC"
        XCTAssertEqual(r.line(), "{\"k\":\"image:1\",\"n\":\"IMG \\\"1\\\".HEIC\",\"c\":10,\"z\":100,\"g\":\"s\",\"s\":\"d\",\"v\":1,\"f\":\"ab\",\"p\":\"Camera/2026/12/IMG \\\"1\\\".HEIC\"}")
    }
}
