import Foundation
@testable import CameraBackupCore

/// A stand-in for the parts of tavya camera backup uses, with the real
/// server's rules (as the Android tests' FakeTavya.java).
final class FakeTavya: BackupHttp {
    final class Upload { var path = ""; var size: Int64 = 0; var bytes = Data() }

    var files: [String: [Data]] = [:]
    var uploads: [String: Upload] = [:]
    var requests: [String] = []
    var ops: [[String: Any]] = []
    var bytesReceived: Int64 = 0
    private var counter = 0
    private let lock = NSRecursiveLock()

    var createStatus = 0
    var commitStatus = 0
    var commitStatusTimes = 0
    var full = false
    var dropPartAfter: Int64 = -1
    var loseCommitReplies = 0
    var commits = 0

    func send(_ request: BackupRequest) throws -> BackupResponse {
        lock.lock(); defer { lock.unlock() }
        let components = URLComponents(url: request.url, resolvingAgainstBaseURL: false)!
        let path = components.percentEncodedPath
        var method = request.method
        if method == "POST" && request.headers["x-http-method-override"] == "PATCH" { method = "PATCH" }
        requests.append("\(method) \(path)\(components.percentEncodedQuery.map { "?\($0)" } ?? "")")
        if request.headers["authorization"] != "Bearer good" { return answer(401, "{\"error\":\"sign in\"}") }
        if path == "/api/projects/p1/files" && method == "GET" {
            return list(components.queryItems?.first { $0.name == "path" }?.value ?? "")
        }
        if path == "/api/projects/p1/files/raw" && method == "GET" {
            guard let newest = files[components.queryItems?.first { $0.name == "path" }?.value ?? ""]?.last else { return answer(404, "{\"error\":\"Nothing here\"}") }
            return answer(200, request.hashBody ? BackupSHA256.hex(newest) : String(decoding: newest, as: UTF8.self))
        }
        if path == "/api/projects/p1/files/uploads" && method == "POST" { return create(request) }
        if path.hasPrefix("/api/projects/p1/files/uploads/") {
            guard let upload = uploads[String(path.split(separator: "/").last!)] else { return answer(404, "{}") }
            if method == "HEAD" { return answer(200, "", ["upload-offset": String(upload.bytes.count)]) }
            if method == "PATCH" { return try patch(upload, request) }
        }
        if path == "/api/projects/p1/files/changes" && method == "POST" {
            let reply = changes(request.body!)
            if reply.status == 200 { commits += 1 }
            if reply.status == 200 && loseCommitReplies > 0 { loseCommitReplies -= 1; throw URLError(.networkConnectionLost) }
            return reply
        }
        if path == "/api/organizations/o1/storage-usage" {
            return answer(200, full ? "{\"usedBytes\":100,\"quotaBytes\":100,\"state\":\"full\"}" : "{\"usedBytes\":10,\"quotaBytes\":100,\"state\":\"ok\"}")
        }
        return answer(404, "{\"error\":\"Nothing here\"}")
    }

    private func list(_ folder: String) -> BackupResponse {
        let prefix = folder + "/"
        let entries = files.keys.sorted().filter { $0.hasPrefix(prefix) && !$0.dropFirst(prefix.count).contains("/") }
            .map { "{\"name\":\(BackupJson.quote(String($0.dropFirst(prefix.count)))),\"kind\":\"file\",\"size\":\(files[$0]!.last!.count)}" }
        if entries.isEmpty { return answer(404, "{\"error\":\"Nothing here\"}") }
        return answer(200, "{\"kind\":\"directory\",\"entries\":[\(entries.joined(separator: ","))]}")
    }

    private func create(_ request: BackupRequest) -> BackupResponse {
        if createStatus != 0 { return answer(createStatus, "{\"error\":\"refused\"}") }
        if full { return answer(507, "{\"error\":\"Not enough storage\"}") }
        var meta: [String: String] = [:]
        for pair in request.headers["upload-metadata"]!.split(separator: ",") {
            let kv = pair.trimmingCharacters(in: .whitespaces).split(separator: " ")
            meta[String(kv[0])] = String(data: Data(base64Encoded: String(kv[1]))!, encoding: .utf8)
        }
        let upload = Upload()
        upload.path = meta["path"]!
        upload.size = Int64(request.headers["upload-length"]!)!
        counter += 1
        uploads["u\(counter)"] = upload
        return answer(201, "{}", ["location": "/api/projects/p1/files/uploads/u\(counter)"])
    }

    private func patch(_ upload: Upload, _ request: BackupRequest) throws -> BackupResponse {
        let offset = Int64(request.headers["upload-offset"]!)!
        if offset != Int64(upload.bytes.count) { return answer(409, "{}", ["upload-offset": String(upload.bytes.count)]) }
        if full { return answer(507, "{}") }
        let handle = try FileHandle(forReadingFrom: request.file!)
        defer { try? handle.close() }
        handle.seek(toFileOffset: UInt64(request.offset))
        var chunk = handle.readData(ofLength: Int(request.length))
        if dropPartAfter >= 0 && Int64(chunk.count) > dropPartAfter {
            chunk = chunk.prefix(Int(dropPartAfter))
            upload.bytes.append(chunk)
            bytesReceived += Int64(chunk.count)
            dropPartAfter = -1
            throw URLError(.networkConnectionLost)
        }
        upload.bytes.append(chunk)
        bytesReceived += Int64(chunk.count)
        if Int64(upload.bytes.count) > upload.size { return answer(413, "{}") }
        return answer(204, "", ["upload-offset": String(upload.bytes.count)])
    }

    private func changes(_ body: Data) -> BackupResponse {
        if commitStatusTimes > 0 { commitStatusTimes -= 1; return answer(commitStatus, "{\"error\":\"refused\"}") }
        if full { return answer(507, "{\"error\":\"Not enough storage\"}") }
        let changes = (try! JSONSerialization.jsonObject(with: body) as! [String: Any])["changes"] as! [[String: Any]]
        for op in changes {
            // As the server: an upload already written (or expired) is gone; one not complete is a conflict.
            guard let upload = uploads[op["upload"] as! String] else { return answer(400, "{\"error\":\"That upload is gone\"}") }
            if Int64(upload.bytes.count) != upload.size { return answer(409, "{\"error\":\"not complete\"}") }
            if op.keys.contains("expect") && op["expect"] is NSNull && files[op["path"] as! String] != nil { return answer(409, "{\"error\":\"already exists.\"}") }
        }
        for op in changes {
            ops.append(op)
            let upload = uploads.removeValue(forKey: op["upload"] as! String)!
            files[op["path"] as! String, default: []].append(upload.bytes)
        }
        return answer(200, "{\"commits\":[]}")
    }

    private func answer(_ status: Int, _ text: String, _ headers: [String: String] = [:]) -> BackupResponse {
        BackupResponse(status: status, headers: headers, text: text)
    }

    func count(_ prefix: String) -> Int { requests.filter { $0.hasPrefix(prefix) }.count }
}

/// A phone's photos as files in a temporary folder.
final class MemoryLibrary: BackupLibrary {
    struct Item { var asset: BackupAsset; var file: URL; var generation: Int64 }

    let dir: URL
    var items: [String: Item] = [:]
    var order: [String] = []
    var access: BackupAccess = .granted
    var generation: Int64 = 0
    var opened = 0
    /// Keys whose bytes can't be read now (an iCloud original that will not download, say).
    var unreadable = Set<String>()

    init(dir: URL) { self.dir = dir }

    /// An asset that became visible without changing (chosen later under limited access).
    func reveal(_ key: String, _ name: String, _ created: Int64, _ bytes: Data) {
        let file = dir.appendingPathComponent("revealed-\(key.replacingOccurrences(of: ":", with: "_"))")
        try! bytes.write(to: file)
        if items[key] == nil { order.append(key) }
        items[key] = Item(asset: BackupAsset(key: key, name: name, created: created, size: Int64(bytes.count), sig: "r:\(bytes.count)", video: false), file: file, generation: 0)
    }

    @discardableResult
    func put(_ key: String, _ name: String, _ created: Int64, _ bytes: Data, video: Bool = false) -> MemoryLibrary {
        generation += 1
        let file = dir.appendingPathComponent("asset-\(generation)")
        try! bytes.write(to: file)
        if items[key] == nil { order.append(key) }
        items[key] = Item(asset: BackupAsset(key: key, name: name, created: created, size: Int64(bytes.count), sig: "g\(generation):\(bytes.count)", video: video),
                          file: file, generation: generation)
        return self
    }

    func edit(_ key: String, _ bytes: Data) {
        let old = items[key]!.asset
        put(key, old.name, old.created, bytes, video: old.video)
    }

    func delete(_ key: String) { items[key] = nil; order.removeAll { $0 == key } }

    func changes(since cursor: String?) throws -> (assets: [BackupAsset], cursor: String?) {
        let since = cursor.flatMap { Int64($0) } ?? -1
        return (order.compactMap { items[$0] }.filter { $0.generation > since }.map { $0.asset }, String(generation))
    }

    func open(_ key: String) throws -> BackupSource {
        guard let item = items[key] else { throw BackupAssetGone() }
        opened += 1
        if unreadable.contains(key) { throw CocoaError(.fileReadUnknown) }
        return FileSource(file: item.file, size: item.asset.size)
    }

    struct FileSource: BackupSource {
        let file: URL
        let size: Int64
        func close() {}
    }
}

/// Deterministic bytes for a "photo".
func bytes(_ text: String, _ size: Int) -> Data {
    let seed = Array(text.utf8)
    return Data((0..<size).map { UInt8(truncatingIfNeeded: Int(seed[$0 % seed.count]) + $0 / seed.count) })
}
