import Foundation

/// The per-device record, one file per project: a journal of JSON lines (a
/// record as it is now, a removal, a meta value), the same format as
/// Android's RecordStore.java. Every change is one appended line, so a killed
/// app loses at most the line it was writing (a torn last line is skipped);
/// rewritten whole (temp file, then replaced) once history outweighs records.
public final class BackupRecordStore {
    private let url: URL
    private var records: [String: BackupRecord] = [:]
    private var meta: [String: String] = [:]
    private var handle: FileHandle?
    private var lines = 0
    private let lock = NSRecursiveLock()

    public init(url: URL) throws {
        self.url = url
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        if FileManager.default.fileExists(atPath: url.path) { try read() }
        if lines > compactAt { try compact() } else { try open() }
    }

    private func read() throws {
        let data = try Data(contentsOf: url)
        for raw in data.split(separator: UInt8(ascii: "\n"), omittingEmptySubsequences: false) {
            if raw.isEmpty { continue }
            lines += 1
            guard let text = String(data: Data(raw), encoding: .utf8), let m = BackupJson.parse(text) as? [String: Any] else { continue }
            if let name = m["m"] as? String { meta[name] = m["v"] as? String; continue }
            guard let key = m["k"] as? String else { continue }
            if BackupJson.int(m["x"]) == 1 { records[key] = nil } else if let r = BackupRecord.from(m) { records[key] = r }
        }
    }

    private func open() throws {
        if !FileManager.default.fileExists(atPath: url.path) { FileManager.default.createFile(atPath: url.path, contents: nil) }
        handle = try FileHandle(forWritingTo: url)
        let end = handle!.seekToEndOfFile()
        // A torn last line must not swallow the next one.
        if end > 0, let reader = try? FileHandle(forReadingFrom: url) {
            reader.seek(toFileOffset: end - 1)
            let last = reader.readData(ofLength: 1)
            try? reader.close()
            if last != Data([UInt8(ascii: "\n")]) { handle!.write(Data([UInt8(ascii: "\n")])) }
        }
    }

    private var compactAt: Int { 2 * (records.count + meta.count) + 1000 }

    public func get(_ key: String) -> BackupRecord? { lock.lock(); defer { lock.unlock() }; return records[key] }

    public func put(_ record: BackupRecord) throws {
        lock.lock(); defer { lock.unlock() }
        records[record.key] = record
        try append(record.line())
    }

    public func remove(_ key: String) throws {
        lock.lock(); defer { lock.unlock() }
        if records.removeValue(forKey: key) != nil { try append("{\"k\":\(BackupJson.quote(key)),\"x\":1}") }
    }

    public func meta(_ name: String) -> String? { lock.lock(); defer { lock.unlock() }; return meta[name] }

    public func setMeta(_ name: String, _ value: String?) throws {
        lock.lock(); defer { lock.unlock() }
        if meta[name] == value { return }
        meta[name] = value
        try append("{\"m\":\(BackupJson.quote(name)),\"v\":\(BackupJson.quote(value))}")
    }

    public var count: Int { lock.lock(); defer { lock.unlock() }; return records.count }

    /// What is still to back up, newest first.
    public func pending() -> [BackupRecord] {
        lock.lock(); defer { lock.unlock() }
        return records.values.filter { $0.state == BackupRecord.pending }
            .sorted { $0.created != $1.created ? $0.created > $1.created : $0.key < $1.key }
    }

    public func count(_ state: String) -> Int {
        lock.lock(); defer { lock.unlock() }
        return records.values.reduce(0) { $0 + ($1.state == state ? 1 : 0) }
    }

    private func append(_ line: String) throws {
        guard let handle else { throw CocoaError(.fileWriteUnknown) }
        handle.write(Data((line + "\n").utf8))
        lines += 1
        if lines > compactAt { try compact() }
    }

    private func compact() throws {
        try? handle?.close()
        handle = nil
        var text = ""
        for (name, value) in meta { text += "{\"m\":\(BackupJson.quote(name)),\"v\":\(BackupJson.quote(value))}\n" }
        for record in records.values { text += record.line() + "\n" }
        let temp = url.appendingPathExtension("tmp")
        try Data(text.utf8).write(to: temp, options: .atomic)
        _ = try? FileManager.default.removeItem(at: url)
        try FileManager.default.moveItem(at: temp, to: url)
        lines = records.count + meta.count
        try open()
    }

    public func close() {
        lock.lock(); defer { lock.unlock() }
        try? handle?.close()
        handle = nil
    }
}
