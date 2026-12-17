import Foundation

/// What each answer from tavya means for camera backup, and how long to wait
/// after it: the same table as Android's Policy.java. A stop (storage full,
/// lost access) is looked at again after a doubling wait, with a read only.
public enum BackupPolicy {
    public enum Step: String { case create, head, patch, commit, list }

    public enum Outcome: String {
        case ok, transient
        case storageFull = "storage-full"
        case signedOut = "signed-out"
        case noPermission = "no-permission"
        case gone, resync, clash
        case assetFailed = "asset-failed"
    }

    static let partSeconds: Double = 20
    public static let partMin: Int64 = 8 * 1024 * 1024
    public static let partMax: Int64 = 64 * 1024 * 1024
    static let transientTries = 6
    static let assetTries = 3

    public static func outcome(_ step: Step, _ status: Int) -> Outcome {
        if status == 401 { return .signedOut }
        if status == 0 || status == 408 || status == 423 || status == 429 || (status >= 500 && status != 501 && status != 507) { return .transient }
        if status == 507 { return .storageFull }
        switch step {
        case .create: return status == 201 ? .ok : (status == 403 || status == 404) ? .noPermission : .assetFailed
        case .head: return status == 200 ? .ok : .gone
        case .patch: return status == 204 ? .ok : status == 409 ? .resync : .gone
        case .commit:
            if (200..<300).contains(status) { return .ok }
            if status == 409 { return .clash }
            return (status == 403 || status == 404) ? .noPermission : .assetFailed
        case .list:
            if status == 200 || status == 404 { return .ok }
            return status == 403 ? .noPermission : .transient
        }
    }

    public static func backoffMs(_ outcome: Outcome, attempt: Int) -> Int64 {
        let (base, top): (Int64, Int64)
        switch outcome {
        case .storageFull: (base, top) = (900, 21_600)
        case .noPermission: (base, top) = (3_600, 86_400)
        default: (base, top) = (1, 30)
        }
        var seconds = base
        var i = 0
        while i < attempt && seconds < top { seconds *= 2; i += 1 }
        return min(seconds, top) * 1000
    }

    /// When a file the phone could not read is tried again: 1 min, doubling to 6 h (never skipped for it).
    public static func readBackoffMs(attempt: Int) -> Int64 {
        var seconds: Int64 = 60
        var i = 0
        while i < attempt && seconds < 21_600 { seconds *= 2; i += 1 }
        return min(seconds, 21_600) * 1000
    }

    /// The next part's size after `bytes` went in `ms`: ~20 s of sending, within [partMin, partMax].
    public static func nextPart(bytes: Int64, ms: Int64) -> Int64 {
        let rate = Double(bytes) / Double(max(ms, 50)) * 1000
        let mib = Double(1024 * 1024)
        let size = Int64((rate * partSeconds / mib).rounded()) * Int64(mib)
        return max(partMin, min(partMax, size))
    }
}
