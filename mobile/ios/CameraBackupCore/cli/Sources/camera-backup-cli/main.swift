import Foundation
import CameraBackupCore

// Camera backup's iOS engine on a computer, against a real tavya: the
// end-to-end test (tests/camera-backup.test.ts) and the benchmark run the
// phone's own code through this. The "photos" are files a manifest lists:
// [{key, file, name, created, video}] (sig = size + modified time).
//
//   camera-backup-cli <origin> <token> <projectId> <organizationId> <state dir> <manifest>
//        [--parallel N] [--manual] [--since MS] [--no-videos] [--exit-after-bytes N] [--exit-after-commit]

var args = Array(CommandLine.arguments.dropFirst())
let origin = URL(string: args[0])!, token = args[1], projectId = args[2], organizationId = args[3]
let state = URL(fileURLWithPath: args[4]), manifest = URL(fileURLWithPath: args[5])
var parallel = 3, manual = false, since: Int64 = 0, videos = true, exitAfter: Int64 = -1, exitAfterCommit = false
var i = 6
while i < args.count {
    switch args[i] {
    case "--parallel": i += 1; parallel = Int(args[i])!
    case "--manual": manual = true
    case "--since": i += 1; since = Int64(args[i])!
    case "--no-videos": videos = false
    case "--exit-after-bytes": i += 1; exitAfter = Int64(args[i])!
    case "--exit-after-commit": exitAfterCommit = true
    default: fatalError("unknown \(args[i])")
    }
    i += 1
}

final class Counter { var sent: Int64 = 0; let lock = NSLock() }
let counter = Counter()

/// Counts the bytes of parts as they are read and ends the process abruptly (a kill) past --exit-after-bytes.
final class CountingHttp: BackupHttp {
    let inner = URLSessionBackupHttp()
    func send(_ request: BackupRequest) throws -> BackupResponse {
        if request.file != nil {
            counter.lock.lock()
            let before = counter.sent
            counter.sent += request.length
            counter.lock.unlock()
            if exitAfter >= 0 && before + request.length > exitAfter {
                // Send what fits under the limit, then die mid-part as a killed app would.
                var cut = request
                cut.length = max(0, exitAfter - before)
                if cut.length > 0 { _ = try? inner.send(cut) }
                fflush(stdout)
                exit(137)
            }
        }
        let response = try inner.send(request)
        // --exit-after-commit: tavya applies the first files/changes, then the process dies before reading its answer.
        if exitAfterCommit && request.url.path.hasSuffix("/files/changes") { fflush(stdout); exit(137) }
        return response
    }
}

struct FolderLibrary: BackupLibrary {
    let manifest: URL
    var access: BackupAccess { .granted }
    func entries() throws -> [[String: Any]] { try JSONSerialization.jsonObject(with: Data(contentsOf: manifest)) as! [[String: Any]] }
    func file(_ e: [String: Any]) -> URL { manifest.deletingLastPathComponent().appendingPathComponent(e["file"] as! String) }
    func changes(since cursor: String?) throws -> (assets: [BackupAsset], cursor: String?) {
        var assets: [BackupAsset] = []
        for e in try entries() {
            let url = file(e)
            guard let attributes = try? FileManager.default.attributesOfItem(atPath: url.path) else { continue }
            let size = (attributes[.size] as? NSNumber)?.int64Value ?? 0
            let modified = Int64(((attributes[.modificationDate] as? Date) ?? Date()).timeIntervalSince1970 * 1000)
            assets.append(BackupAsset(key: e["key"] as! String, name: e["name"] as! String, created: (e["created"] as! NSNumber).int64Value,
                                      size: size, sig: "\(size):\(modified)", video: e["video"] as? Bool ?? false))
        }
        return (assets, String(Date().timeIntervalSince1970))
    }
    struct Source: BackupSource { let file: URL; let size: Int64; func close() {} }
    func open(_ key: String) throws -> BackupSource {
        for e in try entries() where e["key"] as? String == key {
            let url = file(e)
            guard let attributes = try? FileManager.default.attributesOfItem(atPath: url.path) else { break }
            return Source(file: url, size: (attributes[.size] as? NSNumber)?.int64Value ?? 0)
        }
        throw BackupAssetGone()
    }
}

struct Computer: BackupDevice {
    var now: Int64 { Int64(Date().timeIntervalSince1970 * 1000) }
    var zone: TimeZone { TimeZone(identifier: "UTC")! }
    func onAllowedNetwork(wifiOnly: Bool) -> Bool { true }
    func sleep(ms: Int64) { Thread.sleep(forTimeInterval: Double(min(ms, 2_000)) / 1000) }
}

struct FixedToken: BackupTokens {
    let value: String
    func token() throws -> String { value }
    func forget() {}
}

func line(_ object: [String: Any]) -> String {
    String(data: try! JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]), encoding: .utf8)!
}

/// Resident memory in bytes (Linux /proc; 0 elsewhere).
func resident() -> Int64 {
    guard let text = try? String(contentsOfFile: "/proc/self/statm", encoding: .utf8) else { return 0 }
    let fields = text.split(separator: " ")
    return fields.count > 1 ? (Int64(fields[1]) ?? 0) * 4096 : 0
}

var settings = BackupSettings()
settings.enabled = true
settings.projectId = projectId
settings.organizationId = organizationId
settings.since = since
settings.videos = videos
settings.wifiOnly = true

var peak: Int64 = 0
let sampler = Thread { while true { peak = max(peak, resident()); Thread.sleep(forTimeInterval: 0.05) } }
sampler.start()
try FileManager.default.createDirectory(at: state, withIntermediateDirectories: true)
let store = try BackupRecordStore(url: state.appendingPathComponent("records-\(projectId).log"))
let server = BackupServer(http: CountingHttp(), origin: origin, projectId: projectId, organizationId: organizationId, tokens: FixedToken(value: token))
let engine = BackupEngine(settings: settings, store: store, library: FolderLibrary(manifest: manifest), server: server, device: Computer()) { status in
    print(line(status.json()))
}
engine.parallel = parallel
let started = Date()
let status = try engine.run(manual: manual)
store.close()
peak = max(peak, resident())
print(line(["result": status.json(), "sent": counter.sent, "ms": Int(Date().timeIntervalSince(started) * 1000), "peakRss": peak]))
fflush(stdout)
