import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

public struct BackupRequest {
    public var method: String
    public var url: URL
    public var headers: [String: String] = [:]
    public var body: Data?
    /// A part: `length` bytes of `file` from `offset`.
    public var file: URL?
    public var offset: Int64 = 0
    public var length: Int64 = 0
    /// Answer the SHA-256 (hex) of the response body as `text`: a file read only to compare it.
    public var hashBody = false

    public init(method: String, url: URL) { self.method = method; self.url = url }
}

public struct BackupResponse {
    public let status: Int
    /// By lower-case name.
    public let headers: [String: String]
    public let text: String

    public init(status: Int, headers: [String: String], text: String) { self.status = status; self.headers = headers; self.text = text }

    public func header(_ name: String) -> String? { headers[name.lowercased()] }

    /// tavya's reason, from its JSON `error`.
    public var error: String { ((BackupJson.parse(text) as? [String: Any])?["error"] as? String) ?? "HTTP \(status)" }
}

/// Sends one request; throws when no answer came (a drop, no network).
public protocol BackupHttp {
    func send(_ request: BackupRequest) throws -> BackupResponse
}

/// A part's bytes as a file of their own when they are not the whole file
/// (URLSession uploads from a file, and a background session only from one).
public enum BackupParts {
    public static func file(for request: BackupRequest) throws -> (URL, Bool) {
        guard let file = request.file else { throw CocoaError(.fileNoSuchFile) }
        let size = (try FileManager.default.attributesOfItem(atPath: file.path)[.size] as? NSNumber)?.int64Value ?? -1
        if request.offset == 0 && request.length == size { return (file, false) }
        let part = FileManager.default.temporaryDirectory.appendingPathComponent("camera-backup-part-\(UUID().uuidString)")
        FileManager.default.createFile(atPath: part.path, contents: nil)
        let reader = try FileHandle(forReadingFrom: file)
        let writer = try FileHandle(forWritingTo: part)
        defer { try? reader.close(); try? writer.close() }
        reader.seek(toFileOffset: UInt64(request.offset))
        var left = request.length
        while left > 0 {
            let chunk = reader.readData(ofLength: Int(min(left, 1 << 20)))
            if chunk.isEmpty { break }
            writer.write(chunk)
            left -= Int64(chunk.count)
        }
        return (part, true)
    }
}

/// BackupHttp over an ordinary URLSession, waiting for each answer.
public final class URLSessionBackupHttp: BackupHttp {
    private let session: URLSession

    public init(session: URLSession? = nil) {
        if let session { self.session = session } else {
            let configuration = URLSessionConfiguration.ephemeral
            configuration.timeoutIntervalForRequest = 120
            self.session = URLSession(configuration: configuration)
        }
    }

    public func send(_ request: BackupRequest) throws -> BackupResponse {
        var urlRequest = URLRequest(url: request.url)
        urlRequest.httpMethod = request.method
        for (name, value) in request.headers { urlRequest.setValue(value, forHTTPHeaderField: name) }
        let done = DispatchSemaphore(value: 0)
        var result: Result<BackupResponse, Error> = .failure(URLError(.unknown))
        let finish: (Data?, URLResponse?, Error?) -> Void = { data, response, error in
            if let error { result = .failure(error) }
            else {
                let http = response as? HTTPURLResponse
                var headers: [String: String] = [:]
                for (name, value) in http?.allHeaderFields ?? [:] { headers[String(describing: name).lowercased()] = String(describing: value) }
                result = .success(BackupResponse(status: http?.statusCode ?? 0, headers: headers, text: data.flatMap { String(data: $0, encoding: .utf8) } ?? ""))
            }
            done.signal()
        }
        var temp: URL?
        if request.hashBody {
            // A file read only to compare it: downloaded to a temporary file and hashed as it streams, never held in memory.
            session.downloadTask(with: urlRequest) { file, response, error in
                if let error { result = .failure(error); done.signal(); return }
                let http = response as? HTTPURLResponse
                var headers: [String: String] = [:]
                for (name, value) in http?.allHeaderFields ?? [:] { headers[String(describing: name).lowercased()] = String(describing: value) }
                let status = http?.statusCode ?? 0
                let text = status == 200 ? (file.flatMap { try? BackupSHA256.hex(file: $0) } ?? "") : (file.flatMap { try? String(contentsOf: $0, encoding: .utf8) } ?? "")
                result = .success(BackupResponse(status: status, headers: headers, text: text))
                done.signal()
            }.resume()
        } else if request.file != nil {
            let (file, made) = try BackupParts.file(for: request)
            if made { temp = file }
            urlRequest.setValue(String(request.length), forHTTPHeaderField: "content-length")
            session.uploadTask(with: urlRequest, fromFile: file, completionHandler: finish).resume()
        } else {
            urlRequest.httpBody = request.body
            session.dataTask(with: urlRequest, completionHandler: finish).resume()
        }
        done.wait()
        if let temp { try? FileManager.default.removeItem(at: temp) }
        return try result.get()
    }
}
