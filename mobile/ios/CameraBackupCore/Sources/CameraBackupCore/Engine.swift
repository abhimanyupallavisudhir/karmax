import Foundation

/// Camera backup's one run, the same as Android's Engine.java (read that one's
/// comment for the whole story): stops first, then the library's changes
/// become pending records, then newest first, a few at a time: fingerprint,
/// name once, send as a tus resumable upload (an open one resumes at tavya's
/// offset), and write finished uploads in batches of one files/changes each.
/// Nothing here deletes in tavya.
public final class BackupEngine {
    public static let batch = 20

    // Test hooks.
    static var killAfterDrop = false
    static var beforeCommit: (() -> Void)?
    static var afterFile: (() -> Void)?
    struct Killed: Error {}

    public var parallel = 3

    private let settings: BackupSettings
    private let store: BackupRecordStore
    private let library: BackupLibrary
    private let server: BackupServer
    private let device: BackupDevice
    private let listener: (BackupStatus) -> Void

    private var status = BackupStatus()
    private var folders: [String: [String: Int64]] = [:]
    private var reserved = Set<String>()
    private var written: [Item] = []
    private var stop: BackupServer.Answer?
    private var stopReason: String?
    private var waiting: String?
    private var succeeded = false
    private var killed = false
    private let lock = NSRecursiveLock()
    private let commitLock = NSLock()
    private let folderLock = NSLock()

    private struct Item {
        var record: BackupRecord
        let upload: String
        let fp: String
        let fresh: Bool
    }

    public init(settings: BackupSettings, store: BackupRecordStore, library: BackupLibrary, server: BackupServer, device: BackupDevice,
                listener: @escaping (BackupStatus) -> Void = { _ in }) {
        self.settings = settings
        self.store = store
        self.library = library
        self.server = server
        self.device = device
        self.listener = listener
    }

    /// One run until `deadline` (device time); `manual`: the person asked (a stop is looked at now).
    public func run(deadline: Int64 = .max, manual: Bool = false) throws -> BackupStatus {
        status.at = device.now
        status.skipped = store.count(BackupRecord.skipped)
        guard settings.enabled, settings.projectId != nil else { return finish("off", nil) }
        let access = library.access
        if access == .denied || access == .undetermined { return try halt("no-photos", nil, "No access to photos") }

        if let stopped = store.meta("stop") {
            let until = Int64(store.meta("stopUntil") ?? "") ?? 0
            if stopped == "storage-full" {
                if !manual && device.now < until { return still(stopped, until) }
                // A read of the storage meter, never a write: still full, wait longer. (Can't tell: the next upload's creation will.)
                if server.room() == false { return try halt(stopped, .storageFull, store.meta("stopDetail")) }
            } else if stopped == "no-permission" {
                if !manual && device.now < until { return still(stopped, until) }
            }
            try store.setMeta("stop", nil)
            try store.setMeta("stopUntil", nil)
        }

        try discover()
        if !device.onAllowedNetwork(wifiOnly: settings.wifiOnly) { return finish("waiting", "wifi") }

        let queue = store.pending().filter(wanted)
        status.total = queue.count
        if queue.isEmpty { return try done() }
        emit("uploading")

        var next = queue.makeIterator()
        let take: () -> BackupRecord? = { [self] in
            lock.lock(); defer { lock.unlock() }
            if stop != nil || waiting != nil || killed { return nil }
            if device.now >= deadline { return nil }
            if !device.onAllowedNetwork(wifiOnly: settings.wifiOnly) { waiting = "wifi"; return nil }
            return next.next()
        }
        let work = { [self] in
            while let record = take() {
                backupOne(record)
                BackupEngine.afterFile?()
            }
        }
        let workers = max(1, min(parallel, queue.count))
        if workers == 1 { work() } else {
            let group = DispatchGroup()
            for i in 0..<workers {
                group.enter()
                let thread = Thread { work(); group.leave() }
                thread.name = "camera-backup-\(i)"
                thread.start()
            }
            group.wait()
        }
        if killed { throw Killed() }
        if stop == nil { flush() }
        if succeeded { try store.setMeta("stopAttempt", nil) }
        if let stop { return try halt(stopReason ?? stop.outcome.rawValue, stop.outcome, stop.message) }
        if let waiting { return finish("waiting", waiting) }
        if store.pending().contains(where: wanted) { return finish("uploading", nil) }
        return try done()
    }

    private func wanted(_ r: BackupRecord) -> Bool { r.created >= settings.since && (settings.videos || !r.video) }

    private func discover() throws {
        let scope = settings.scope
        let cursor = store.meta("scope") == scope ? store.meta("cursor") : nil
        let changes = try library.changes(since: cursor)
        for a in changes.assets {
            if a.created < settings.since || (a.video && !settings.videos) { continue }
            if var r = store.get(a.key) {
                if r.sig != a.sig {
                    r.sig = a.sig
                    r.size = a.size
                    if r.path == nil { r.name = a.name }
                    r.state = BackupRecord.pending
                    r.fails = 0
                    try store.put(r)
                }
            } else {
                try store.put(BackupRecord(key: a.key, name: a.name, created: a.created, size: a.size, sig: a.sig, video: a.video))
            }
        }
        try store.setMeta("scope", scope)
        try store.setMeta("cursor", changes.cursor)
    }

    private func backupOne(_ start: BackupRecord) {
        var r = start
        do {
            let source = try library.open(r.key)
            defer { source.close() }
            let fp = try BackupSHA256.hex(file: source.file)
            if fp == r.fp {
                r.state = BackupRecord.done
                r.location = nil
                r.sending = nil
                r.fails = 0
                try store.put(r)
                minus()
                return
            }
            let fresh = r.fp == nil
            if r.path == nil {
                if let adopted = try plan(&r, size: source.size) {
                    r.path = adopted
                    r.fp = fp
                    r.state = BackupRecord.done
                    try store.put(r)
                    plus()
                    return
                }
                try store.put(r)
            }
            let upload = try send(&r, source: source, fp: fp)
            lock.lock()
            written.append(Item(record: r, upload: upload, fp: fp, fresh: fresh))
            let full = written.count >= BackupEngine.batch
            lock.unlock()
            plus()
            if full { flush() }
        } catch is BackupAssetGone {
            if r.fp == nil { try? store.remove(r.key) } else { r.state = BackupRecord.done; try? store.put(r) }
            minus()
        } catch is BackupNoSpace {
            stopWith(BackupServer.Answer(outcome: .transient, status: 0, message: "This phone is out of space", offset: -1), reason: "phone-full")
        } catch is Killed {
            lock.lock(); killed = true; lock.unlock()
        } catch let a as BackupServer.Answer {
            switch a.outcome {
            case .assetFailed: failed(r)
            case .transient: lock.lock(); if waiting == nil { waiting = "offline" }; lock.unlock()
            default: stopWith(a, reason: nil)
            }
        } catch {
            failed(r)
        }
    }

    private func stopWith(_ a: BackupServer.Answer, reason: String?) {
        lock.lock(); defer { lock.unlock() }
        if stop != nil { return }
        stop = a
        stopReason = reason
    }

    private func failed(_ r: BackupRecord) {
        if var now = store.get(r.key) {
            now.fails += 1
            if now.fails >= BackupPolicy.assetTries { now.state = BackupRecord.skipped; lock.lock(); status.skipped += 1; lock.unlock() }
            try? store.put(now)
        }
        minus()
    }

    /// Its path (set on `r`), or the path of the same file already there (adopted).
    private func plan(_ r: inout BackupRecord, size: Int64) throws -> String? {
        let folder = BackupNames.folder(r.created, zone: device.zone)
        folderLock.lock(); defer { folderLock.unlock() }
        var names: [String: Int64]
        if let cached = folders[folder] { names = cached } else { names = try server.list(folder) }
        defer { folders[folder] = names }
        let name = BackupNames.safe(r.name)
        for candidate in [name, BackupNames.clash(name, key: r.key, longer: false), BackupNames.clash(name, key: r.key, longer: true)] {
            let path = folder + "/" + candidate
            guard let there = names[candidate] else {
                names[candidate] = size
                reserved.insert(path)
                r.path = path
                return nil
            }
            if there == size && !reserved.contains(path) { return path }
        }
        throw BackupServer.Answer(outcome: .assetFailed, status: 409, message: "Every name for it is taken", offset: -1)
    }

    private func send(_ r: inout BackupRecord, source: BackupSource, fp: String) throws -> String {
        let size = source.size
        var part = BackupPolicy.partMin
        var transients = 0, gones = 0
        while true {
            do {
                var offset: Int64
                if let location = r.location, r.sending == fp {
                    offset = try server.offset(location)
                } else {
                    r.location = try server.create(path: r.path!, filename: BackupNames.safe(r.name), size: size)
                    r.sending = fp
                    try store.put(r)
                    offset = 0
                }
                while offset < size {
                    let length = min(part, size - offset)
                    let started = Date()
                    do {
                        offset = try server.patch(r.location!, offset: offset, file: source.file, length: length)
                    } catch let a as BackupServer.Answer where a.outcome == .resync && a.offset >= 0 {
                        offset = a.offset
                        continue
                    }
                    // Wall time, not the uptime clock (a required-reason API in the app's privacy manifest).
                    part = BackupPolicy.nextPart(bytes: length, ms: Int64(Date().timeIntervalSince(started) * 1000))
                    transients = 0
                }
                return BackupServer.uploadId(r.location!)
            } catch let a as BackupServer.Answer {
                if a.outcome == .gone {
                    gones += 1
                    if gones <= 3 { r.location = nil; r.sending = nil; try store.put(r); continue }
                }
                if a.outcome == .transient {
                    if BackupEngine.killAfterDrop { throw Killed() }
                    transients += 1
                    if transients >= BackupPolicy.transientTries { throw a }
                    device.sleep(ms: BackupPolicy.backoffMs(.transient, attempt: transients - 1))
                    continue
                }
                throw a
            }
        }
    }

    private func flush() {
        commitLock.lock(); defer { commitLock.unlock() }
        lock.lock()
        let items = written
        written.removeAll()
        lock.unlock()
        if items.isEmpty { return }
        do { try commit(items) }
        catch let a as BackupServer.Answer {
            if a.outcome == .transient { lock.lock(); if waiting == nil { waiting = "offline" }; lock.unlock() } else { stopWith(a, reason: nil) }
        } catch {
            lock.lock(); if waiting == nil { waiting = "offline" }; lock.unlock()
        }
    }

    private func commit(_ start: [Item]) throws {
        var items = start
        var transients = 0
        while true {
            BackupEngine.beforeCommit?()
            do {
                try server.commit(items.map { BackupServer.Write(path: $0.record.path!, upload: $0.upload, fresh: $0.fresh) })
                for item in items {
                    var r = item.record
                    r.state = BackupRecord.done
                    r.fp = item.fp
                    r.location = nil
                    r.sending = nil
                    r.fails = 0
                    try store.put(r)
                }
                succeeded = true
                return
            } catch let a as BackupServer.Answer {
                switch a.outcome {
                case .clash:
                    if try !renameClashes(&items) {
                        transients += 1
                        if transients >= BackupPolicy.transientTries { throw a }
                        device.sleep(ms: BackupPolicy.backoffMs(.transient, attempt: transients - 1))
                    }
                case .transient:
                    transients += 1
                    if transients >= BackupPolicy.transientTries { throw a }
                    device.sleep(ms: BackupPolicy.backoffMs(.transient, attempt: transients - 1))
                case .assetFailed:
                    if items.count > 1 { for item in items { try commit([item]) }; return }
                    lock.lock(); status.done -= 1; lock.unlock()
                    failed(items[0].record)
                    return
                default:
                    throw a
                }
            }
        }
    }

    /// Renames the new files whose names are now taken; false when none is (the data was busy).
    private func renameClashes(_ items: inout [Item]) throws -> Bool {
        folderLock.lock(); defer { folderLock.unlock() }
        var renamed = false
        var fresh: [String: [String: Int64]] = [:]
        for i in items.indices where items[i].fresh {
            let path = items[i].record.path!
            let slash = path.lastIndex(of: "/")!
            let folder = String(path[..<slash]), name = String(path[path.index(after: slash)...])
            var names: [String: Int64]
            if let seen = fresh[folder] { names = seen } else { names = try server.list(folder) }
            defer { fresh[folder] = names; folders[folder] = names }
            if names[name] == nil { continue }
            let base = BackupNames.safe(items[i].record.name)
            let short = BackupNames.clash(base, key: items[i].record.key, longer: false)
            let long = BackupNames.clash(base, key: items[i].record.key, longer: true)
            let next: String? = name == base ? short : name == short ? long : nil
            guard let next, names[next] == nil else {
                throw BackupServer.Answer(outcome: .assetFailed, status: 409, message: "\(name) is taken", offset: -1)
            }
            names[next] = items[i].record.size
            items[i].record.path = folder + "/" + next
            try store.put(items[i].record)
            renamed = true
        }
        return renamed
    }

    private func plus() { lock.lock(); status.done += 1; lock.unlock(); emit("uploading") }
    private func minus() { lock.lock(); status.total -= 1; lock.unlock(); emit("uploading") }

    private func emit(_ state: String) {
        lock.lock()
        status.state = state
        status.at = device.now
        let copy = status
        lock.unlock()
        listener(copy)
    }

    private func done() throws -> BackupStatus {
        try store.setMeta("stopAttempt", nil)
        return finish("done", nil)
    }

    private func finish(_ state: String, _ reason: String?) -> BackupStatus {
        lock.lock()
        status.state = state
        status.reason = reason
        status.at = device.now
        let copy = status
        lock.unlock()
        listener(copy)
        return copy
    }

    private func still(_ reason: String, _ until: Int64) -> BackupStatus {
        status.state = "stopped"
        status.reason = reason
        status.next = until
        status.detail = store.meta("stopDetail")
        status.at = device.now
        listener(status)
        return status
    }

    private func halt(_ reason: String, _ outcome: BackupPolicy.Outcome?, _ detail: String?) throws -> BackupStatus {
        let attempts = store.meta("stopAttempt") ?? ""
        let attempt = attempts.hasPrefix(reason + ":") ? Int(attempts.dropFirst(reason.count + 1)) ?? 0 : 0
        let next: Int64 = (outcome == .storageFull || outcome == .noPermission) ? device.now + BackupPolicy.backoffMs(outcome!, attempt: attempt) : 0
        try store.setMeta("stop", reason)
        try store.setMeta("stopUntil", String(next))
        try store.setMeta("stopDetail", detail)
        try store.setMeta("stopAttempt", "\(reason):\(attempt + 1)")
        status.state = "stopped"
        status.reason = reason
        status.detail = detail
        status.next = next
        status.at = device.now
        listener(status)
        return status
    }
}
