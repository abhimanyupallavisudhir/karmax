import Foundation

// Camera backup's engine (wiki features/project-files § Camera backup): the
// same rules as the Android app's (mobile/android/app/src/main/java/io/tavya/app/backup),
// both tested against mobile/shared/camera-backup-vectors.json. Foundation only,
// so it runs on the phone, in `swift test` and against a real tavya on Linux.

/// One file on the phone to back up: a photo, a video, or one half of a Live
/// Photo (its still and its video are two assets, side by side). `sig` changes
/// whenever the phone may have changed the file (cheap: dates, sizes, edits);
/// the bytes are then checked against what was sent.
public struct BackupAsset {
    public let key: String
    public let name: String
    public let created: Int64
    public let size: Int64
    public let sig: String
    public let video: Bool

    public init(key: String, name: String, created: Int64, size: Int64, sig: String, video: Bool) {
        self.key = key; self.name = name; self.created = created; self.size = size; self.sig = sig; self.video = video
    }
}

/// What the person allowed: every photo, only those they chose (Limited), none, or not asked yet.
public enum BackupAccess: String {
    case granted, limited, denied, undetermined
}

/// The settings on this device, remembered here only. `since` is the first run's
/// choice: 0 backs up the photos already on the phone, a time only newer ones.
public struct BackupSettings {
    public var enabled = false
    public var projectId: String?
    public var projectName: String?
    public var organizationId: String?
    /// Who turned it on (the console's user id): another person signing in turns it off.
    public var owner: String?
    public var wifiOnly = true
    public var videos = true
    public var since: Int64 = 0
    /// The device token's grant when it was turned on: a run as another grant (another person signed in) stops until the console says whose it is.
    public var grant: String?
    /// Android only (the iOS library has no folders): only the camera's folder.
    public var cameraOnly = true

    public init() {}

    var scope: String { "\(projectId ?? "")|\(videos)|\(since)|\(cameraOnly)" }

    public func json() -> [String: Any] {
        var out: [String: Any] = ["enabled": enabled, "wifiOnly": wifiOnly, "videos": videos, "since": since]
        out["projectId"] = projectId ?? NSNull()
        out["projectName"] = projectName ?? NSNull()
        out["organizationId"] = organizationId ?? NSNull()
        out["owner"] = owner ?? NSNull()
        out["grant"] = grant ?? NSNull()
        out["cameraOnly"] = cameraOnly
        return out
    }

    public static func from(_ json: [String: Any]?) -> BackupSettings {
        var s = BackupSettings()
        guard let json else { return s }
        s.enabled = json["enabled"] as? Bool ?? false
        s.projectId = json["projectId"] as? String
        s.projectName = json["projectName"] as? String
        s.organizationId = json["organizationId"] as? String
        s.owner = json["owner"] as? String
        s.wifiOnly = json["wifiOnly"] as? Bool ?? true
        s.videos = json["videos"] as? Bool ?? true
        s.since = (json["since"] as? NSNumber)?.int64Value ?? 0
        s.grant = json["grant"] as? String
        s.cameraOnly = json["cameraOnly"] as? Bool ?? true
        return s
    }
}

/// What camera backup is doing, for the console's status line: off, uploading
/// ("Backing up 34 of 1,204"), waiting (for Wi-Fi), done ("Up to date") or
/// stopped with its reason and when it looks again (`next`).
public struct BackupStatus {
    public var state = "off"
    public var done = 0
    public var total = 0
    public var skipped = 0
    /// Files the phone could not read (tried again later, never skipped).
    public var unread = 0
    public var reason: String?
    public var detail: String?
    public var at: Int64 = 0
    public var next: Int64 = 0

    public init() {}

    public func json() -> [String: Any] {
        ["state": state, "done": done, "total": total, "skipped": skipped, "unread": unread, "reason": reason ?? NSNull(),
         "detail": detail ?? NSNull(), "at": at, "next": next]
    }

    public static func from(_ json: [String: Any]?) -> BackupStatus {
        var s = BackupStatus()
        guard let json else { return s }
        s.state = json["state"] as? String ?? "off"
        s.done = json["done"] as? Int ?? 0
        s.total = json["total"] as? Int ?? 0
        s.skipped = json["skipped"] as? Int ?? 0
        s.unread = json["unread"] as? Int ?? 0
        s.reason = json["reason"] as? String
        s.detail = json["detail"] as? String
        s.at = (json["at"] as? NSNumber)?.int64Value ?? 0
        s.next = (json["next"] as? NSNumber)?.int64Value ?? 0
        return s
    }
}

/// What this device knows of one asset: pending, done (its path and the SHA-256
/// of the bytes sent) or skipped. `location` is its open resumable upload.
public struct BackupRecord {
    public static let pending = "p", done = "d", skipped = "s"

    public let key: String
    public var name: String
    public var created: Int64
    public var size: Int64
    public var sig: String?
    public var video: Bool
    public var state = BackupRecord.pending
    public var fp: String?
    public var path: String?
    public var location: String?
    /// SHA-256 of the bytes `location` is uploading.
    public var sending: String?
    public var fails = 0
    /// A files/changes naming this upload was sent and its answer not seen: the next try checks the destination first.
    public var committing = false
    /// The phone could not read it (readFails times); not tried again before retryAt. Never skipped for it.
    public var readFails = 0
    public var retryAt: Int64 = 0

    public init(key: String, name: String, created: Int64, size: Int64, sig: String?, video: Bool) {
        self.key = key; self.name = name; self.created = created; self.size = size; self.sig = sig; self.video = video
    }

    /// The same line format as Android's (Record.java).
    func line() -> String {
        var out = "{\"k\":\(BackupJson.quote(key)),\"n\":\(BackupJson.quote(name)),\"c\":\(created),\"z\":\(size),\"g\":\(BackupJson.quote(sig)),\"s\":\"\(state)\""
        if video { out += ",\"v\":1" }
        if let fp { out += ",\"f\":\(BackupJson.quote(fp))" }
        if let path { out += ",\"p\":\(BackupJson.quote(path))" }
        if let location { out += ",\"l\":\(BackupJson.quote(location))" }
        if let sending { out += ",\"h\":\(BackupJson.quote(sending))" }
        if fails > 0 { out += ",\"e\":\(fails)" }
        if committing { out += ",\"w\":1" }
        if readFails > 0 { out += ",\"rf\":\(readFails),\"rt\":\(retryAt)" }
        return out + "}"
    }

    static func from(_ m: [String: Any]) -> BackupRecord? {
        guard let key = m["k"] as? String else { return nil }
        var r = BackupRecord(key: key, name: m["n"] as? String ?? "", created: BackupJson.int(m["c"]), size: BackupJson.int(m["z"], -1),
                       sig: m["g"] as? String, video: BackupJson.int(m["v"]) == 1)
        r.state = m["s"] as? String ?? BackupRecord.pending
        r.fp = m["f"] as? String
        r.path = m["p"] as? String
        r.location = m["l"] as? String
        r.sending = m["h"] as? String
        r.fails = Int(BackupJson.int(m["e"]))
        r.committing = BackupJson.int(m["w"]) == 1
        r.readFails = Int(BackupJson.int(m["rf"]))
        r.retryAt = BackupJson.int(m["rt"])
        return r
    }
}

/// The phone is signed out of tavya (no device token, or it was revoked).
public struct BackupSignedOut: Error { public init() {} }
/// The asset is no longer on the phone.
public struct BackupAssetGone: Error { public init() {} }
/// The phone has no room to read a photo out.
public struct BackupNoSpace: Error { public init() {} }

enum BackupJson {
    static func quote(_ value: String?) -> String {
        guard let value else { return "null" }
        var out = "\""
        for scalar in value.unicodeScalars {
            switch scalar {
            case "\"": out += "\\\""
            case "\\": out += "\\\\"
            case "\n": out += "\\n"
            case "\r": out += "\\r"
            case "\t": out += "\\t"
            default:
                if scalar.value < 0x20 || scalar.value == 0x2028 || scalar.value == 0x2029 { out += String(format: "\\u%04x", scalar.value) }
                else { out.unicodeScalars.append(scalar) }
            }
        }
        return out + "\""
    }

    static func parse(_ text: String) -> Any? {
        guard let data = text.data(using: .utf8) else { return nil }
        return try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed])
    }

    static func int(_ value: Any?, _ fallback: Int64 = 0) -> Int64 {
        if let n = value as? NSNumber { return n.int64Value }
        if let n = value as? Int { return Int64(n) }
        return fallback
    }

    static func string(_ object: [String: Any]) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]) else { return "{}" }
        return String(data: data, encoding: .utf8) ?? "{}"
    }
}
