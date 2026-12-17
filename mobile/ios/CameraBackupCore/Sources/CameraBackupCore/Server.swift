import Foundation

/// The tavya calls camera backup makes, as the signed-in person, on the paths
/// the console uses: the folder listing, tus resumable uploads (create, HEAD,
/// PATCH) and one files/changes batch writing them, plus the storage meter.
/// The same as Android's Server.java.
public final class BackupServer {
    public struct Answer: Error {
        public let outcome: BackupPolicy.Outcome
        public let status: Int
        public let message: String
        /// The server's offset, on a 409 to a part.
        public let offset: Int64
    }

    public struct Write {
        public let path: String
        public let upload: String
        /// A new file (expect: null), else a new version of `path`.
        public let fresh: Bool
    }

    private let http: BackupHttp
    private let origin: URL
    private let projectId: String
    private let organizationId: String?
    private let tokens: BackupTokens

    public init(http: BackupHttp, origin: URL, projectId: String, organizationId: String?, tokens: BackupTokens) {
        self.http = http
        self.origin = origin
        self.projectId = projectId
        self.organizationId = organizationId
        self.tokens = tokens
    }

    private func url(_ path: String, _ query: [URLQueryItem] = []) -> URL {
        var components = URLComponents(url: origin, resolvingAgainstBaseURL: false)!
        components.percentEncodedPath = path
        if !query.isEmpty { components.queryItems = query }
        return components.url!
    }

    private var files: String { "/api/projects/\(BackupServer.encode(projectId))/files" }

    private func call(_ request: BackupRequest, _ step: BackupPolicy.Step) throws -> BackupResponse {
        for attempt in 0..<2 {
            let token: String
            do { token = try tokens.token() }
            catch is BackupSignedOut { throw Answer(outcome: .signedOut, status: 401, message: "Signed out", offset: -1) }
            catch { throw Answer(outcome: .transient, status: 0, message: "\(error)", offset: -1) }
            var signed = request
            signed.headers["authorization"] = "Bearer \(token)"
            let response: BackupResponse
            do { response = try http.send(signed) }
            catch { throw Answer(outcome: .transient, status: 0, message: error.localizedDescription, offset: -1) }
            if response.status == 401 && attempt == 0 { tokens.forget(); continue }
            let outcome = BackupPolicy.outcome(step, response.status)
            if outcome != .ok {
                throw Answer(outcome: outcome, status: response.status, message: response.error, offset: Int64(response.header("upload-offset") ?? "") ?? -1)
            }
            return response
        }
        throw Answer(outcome: .signedOut, status: 401, message: "Signed out", offset: -1)
    }

    /// The names in `folder` with their sizes (a folder's is -2); empty when it does not exist yet.
    public func list(_ folder: String) throws -> [String: Int64] {
        let r = try call(BackupRequest(method: "GET", url: url(files, [URLQueryItem(name: "path", value: folder)])), .list)
        var names: [String: Int64] = [:]
        if r.status == 404 { return names }
        guard let parsed = BackupJson.parse(r.text) as? [String: Any] else { throw Answer(outcome: .transient, status: r.status, message: "Not JSON", offset: -1) }
        for entry in parsed["entries"] as? [[String: Any]] ?? [] {
            guard let name = entry["name"] as? String else { continue }
            names[name] = entry["kind"] as? String == "directory" ? -2 : BackupJson.int(entry["size"], -1)
        }
        return names
    }

    /// Which sign-in this is (the device token's grant), or nil when unknown.
    public func account() -> String? { tokens.account() }

    /// SHA-256 (hex) of the file at `path` as tavya has it now, or nil when there is none.
    public func hash(_ path: String) throws -> String? {
        var request = BackupRequest(method: "GET", url: url(files + "/raw", [URLQueryItem(name: "path", value: path)]))
        request.hashBody = true
        let r = try call(request, .list)
        return r.status == 200 ? r.text : nil
    }

    /// A new resumable upload of `size` bytes for `path`: its address.
    public func create(path: String, filename: String, size: Int64) throws -> String {
        var request = BackupRequest(method: "POST", url: url(files + "/uploads"))
        request.headers = ["tus-resumable": "1.0.0", "upload-length": String(size),
                           "upload-metadata": "path \(Data(path.utf8).base64EncodedString()),filename \(Data(filename.utf8).base64EncodedString())"]
        request.body = Data()
        let r = try call(request, .create)
        guard let location = r.header("location") else { throw Answer(outcome: .transient, status: r.status, message: "No Location", offset: -1) }
        return location.hasPrefix("http") ? location : url(location.components(separatedBy: "?")[0]).absoluteString
    }

    /// How many bytes of the upload tavya has.
    public func offset(_ location: String) throws -> Int64 {
        var request = BackupRequest(method: "HEAD", url: URL(string: location)!)
        request.headers = ["tus-resumable": "1.0.0"]
        let r = try call(request, .head)
        guard let offset = Int64(r.header("upload-offset") ?? "") else { throw Answer(outcome: .gone, status: r.status, message: "No offset", offset: -1) }
        return offset
    }

    /// Sends `length` bytes of `file` from `offset`; the server's new offset.
    public func patch(_ location: String, offset: Int64, file: URL, length: Int64) throws -> Int64 {
        var request = BackupRequest(method: "PATCH", url: URL(string: location)!)
        request.headers = ["tus-resumable": "1.0.0", "content-type": "application/offset+octet-stream", "upload-offset": String(offset)]
        request.file = file
        request.offset = offset
        request.length = length
        let r = try call(request, .patch)
        guard let next = Int64(r.header("upload-offset") ?? "") else { throw Answer(outcome: .transient, status: r.status, message: "No offset", offset: -1) }
        return next
    }

    /// Writes the uploads into the project: one batch, one version.
    public func commit(_ writes: [Write]) throws {
        let changes = writes.map { w -> String in
            "{\"op\":\"write\",\"path\":\(BackupJson.quote(w.path)),\"upload\":\(BackupJson.quote(w.upload))\(w.fresh ? ",\"expect\":null" : "")}"
        }
        var request = BackupRequest(method: "POST", url: url(files + "/changes"))
        request.headers = ["content-type": "application/json"]
        request.body = Data("{\"changes\":[\(changes.joined(separator: ","))]}".utf8)
        _ = try call(request, .commit)
    }

    /// Whether the organization's storage has room again (a read of the storage meter); nil when it can't be told.
    public func room() -> Bool? {
        guard let organizationId else { return nil }
        guard let r = try? call(BackupRequest(method: "GET", url: url("/api/organizations/\(BackupServer.encode(organizationId))/storage-usage")), .list),
              r.status == 200, let m = BackupJson.parse(r.text) as? [String: Any] else { return nil }
        if m["state"] as? String == "full" { return false }
        let quota = BackupJson.int(m["quotaBytes"], -1)
        return quota < 0 || BackupJson.int(m["usedBytes"]) < quota
    }

    public static func uploadId(_ location: String) -> String {
        let last = location.components(separatedBy: "/").last ?? location
        return last.removingPercentEncoding ?? last
    }

    static func encode(_ s: String) -> String {
        s.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-._~"))) ?? s
    }
}
