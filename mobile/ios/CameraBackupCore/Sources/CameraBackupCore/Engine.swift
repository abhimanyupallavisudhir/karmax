import Foundation

/// Camera backup's one run, the same as Android's Engine.java (read that one's
/// comment for the whole story): stops first, then the library's changes
/// become pending records (under limited access every visible asset), then
/// newest first, a few at a time: fingerprint, name once, send as a tus
/// resumable upload (an open one resumes at tavya's offset), and write
/// finished uploads in batches of one files/changes each. A write whose answer
/// was lost is checked at its destination before anything is sent again or
/// renamed; a file the phone cannot read is tried again later, never skipped.
/// Nothing here deletes in tavya.
public final class BackupEngine {
    public static let batch = 20

    // Test hooks.
    static var killAfterDrop = false
    static var killAfterCommit = false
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
    private var cancelled = false
    private var cutShort = false
    private let lock = NSRecursiveLock()
    private let commitLock = NSLock()
    private let folderLock = NSRecursiveLock()

    private struct Item {
        var record: BackupRecord
        let upload: String
        let fp: String
        let size: Int64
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

    /// Stops between files (the background time is up): what was sent is still written.
    public func cancel() { lock.lock(); cancelled = true; lock.unlock() }

    /// One run until `deadline` (device time); `manual`: the person asked (a stop is looked at now).
    public func run(deadline: Int64 = .max, manual: Bool = false) throws -> BackupStatus {
        status.at = device.now
        status.skipped = store.count(BackupRecord.skipped)
        guard settings.enabled, settings.projectId != nil else { return finish("off", nil) }
        let access = library.access
        if access == .denied || access == .undetermined { return try halt("no-photos", nil, "No access to photos") }
        if let grant = settings.grant, let account = server.account(), grant != account {
            return try halt("other-account", nil, "Someone else signed in on this phone")
        }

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

        try discover(access)
        if !device.onAllowedNetwork(wifiOnly: settings.wifiOnly) { return finish("waiting", "wifi") }

        let now = device.now
        let queue = store.pending().filter { wanted($0) && $0.retryAt <= now }
        status.total = queue.count
        if queue.isEmpty { return try done() }
        emit("uploading")

        var next = queue.makeIterator()
        let take: () -> BackupRecord? = { [self] in
            lock.lock(); defer { lock.unlock() }
            if stop != nil || waiting != nil || killed { return nil }
            guard let record = next.next() else { return nil }
            if cancelled || device.now >= deadline { cutShort = true; return nil }
            if !device.onAllowedNetwork(wifiOnly: settings.wifiOnly) { waiting = "wifi"; return nil }
            return record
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
        if stop == nil { try flush() }
        if succeeded { try store.setMeta("stopAttempt", nil) }
        if let stop { return try halt(stopReason ?? stop.outcome.rawValue, stop.outcome, stop.message) }
        if let waiting { return finish("waiting", waiting) }
        if cutShort { return finish("uploading", nil) }
        return try done()
    }

    private func wanted(_ r: BackupRecord) -> Bool { r.created >= settings.since && (settings.videos || !r.video) }

    private func discover(_ access: BackupAccess) throws {
        let scope = settings.scope
        // Limited access: photos chosen later did not change, so only a full read finds them (a small set; records dedupe).
        let cursor = access == .limited || store.meta("scope") != scope ? nil : store.meta("cursor")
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
                    r.readFails = 0
                    r.retryAt = 0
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
        let source: BackupSource
        do { source = try library.open(r.key) } catch is BackupAssetGone { forget(r); return }
        catch is BackupNoSpace { stopWith(BackupServer.Answer(outcome: .transient, status: 0, message: "This phone is out of space", offset: -1), reason: "phone-full"); return }
        catch { unreadable(r); return }
        defer { source.close() }
        let fp: String
        do { fp = try BackupSHA256.hex(file: source.file) } catch { unreadable(r); return }
        let size = source.size
        do {
            if r.readFails > 0 { r.readFails = 0; r.retryAt = 0 }
            if fp == r.fp && !r.committing {
                // The same bytes as sent: touched on the phone, not changed.
                try markDone(&r, fp)
                minus()
                return
            }
            // A write of this file was sent and its answer never seen: it may be there already.
            if r.committing, let path = r.path {
                if try ours(path, size: size, fp: fp) { try markDone(&r, fp); plus(); return }
                // Not there: refused or never arrived. Its upload, if still open, is written again (HEAD says).
                r.committing = false
                try store.put(r)
            }
            let fresh = r.fp == nil
            if r.path == nil {
                if let adopted = try plan(&r, size: size, fp: fp) {
                    r.path = adopted
                    try markDone(&r, fp)
                    plus()
                    return
                }
                try store.put(r)
            }
            let upload = try send(&r, source: source, fp: fp)
            lock.lock()
            written.append(Item(record: r, upload: upload, fp: fp, size: size, fresh: fresh))
            let full = written.count >= BackupEngine.batch
            lock.unlock()
            plus()
            if full { try flush() }
        } catch is Killed {
            lock.lock(); killed = true; lock.unlock()
        } catch let a as BackupServer.Answer {
            switch a.outcome {
            case .assetFailed: failed(r)
            case .transient: lock.lock(); if waiting == nil { waiting = "offline" }; lock.unlock()
            default: stopWith(a, reason: nil)
            }
        } catch {
            // Writing the record failed (the phone's storage): the next run sees it again.
            lock.lock(); if waiting == nil { waiting = "offline" }; lock.unlock()
        }
    }

    /// Deleted on the phone before it went: forgotten here, never deleted in tavya.
    private func forget(_ r: BackupRecord) {
        if r.fp == nil { try? store.remove(r.key) } else if var now = store.get(r.key) { now.state = BackupRecord.done; try? store.put(now) }
        minus()
    }

    /// The phone could not read it: tried again after 1 min, doubling to 6 h; never skipped for it.
    private func unreadable(_ r: BackupRecord) {
        if var now = store.get(r.key) {
            now.readFails += 1
            now.retryAt = device.now + BackupPolicy.readBackoffMs(attempt: now.readFails - 1)
            try? store.put(now)
        }
        minus()
    }

    private func markDone(_ r: inout BackupRecord, _ fp: String) throws {
        r.state = BackupRecord.done
        r.fp = fp
        r.location = nil
        r.sending = nil
        r.fails = 0
        r.committing = false
        r.readFails = 0
        r.retryAt = 0
        try store.put(r)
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
            now.committing = false
            if now.fails >= BackupPolicy.assetTries { now.state = BackupRecord.skipped }
            try? store.put(now)
        }
        minus()
    }

    /// Whether the file at `path` is these bytes: the same size in its folder's listing, then the same SHA-256.
    private func ours(_ path: String, size: Int64, fp: String) throws -> Bool {
        let slash = path.lastIndex(of: "/")!
        let names = try server.list(String(path[..<slash]))
        guard names[String(path[path.index(after: slash)...])] == size else { return false }
        return try server.hash(path) == fp
    }

    /// Its path (set on `r`), or the path of these very bytes already there (adopted).
    private func plan(_ r: inout BackupRecord, size: Int64, fp: String) throws -> String? {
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
            if there == size && !reserved.contains(path), try server.hash(path) == fp { return path }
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

    private func flush() throws {
        commitLock.lock(); defer { commitLock.unlock() }
        lock.lock()
        let items = written
        written.removeAll()
        lock.unlock()
        if items.isEmpty { return }
        do { try commit(items) }
        catch let killed as Killed { throw killed }
        catch let a as BackupServer.Answer {
            if a.outcome == .transient { lock.lock(); if waiting == nil { waiting = "offline" }; lock.unlock() } else { stopWith(a, reason: nil) }
        } catch {
            lock.lock(); if waiting == nil { waiting = "offline" }; lock.unlock()
        }
    }

    private func commit(_ start: [Item]) throws {
        var items = start
        var transients = 0
        var sent = false
        while true {
            if items.isEmpty { return }
            BackupEngine.beforeCommit?()
            for i in items.indices where !items[i].record.committing {
                // Kept before it is sent: if its answer is lost, the next try looks at the destination first.
                items[i].record.committing = true
                try store.put(items[i].record)
            }
            do {
                try server.commit(items.map { BackupServer.Write(path: $0.record.path!, upload: $0.upload, fresh: $0.fresh) })
                if BackupEngine.killAfterCommit { throw Killed() }
                for item in items { var r = item.record; try markDone(&r, item.fp) }
                succeeded = true
                return
            } catch let a as BackupServer.Answer {
                switch a.outcome {
                case .transient:
                    // No answer: it may have been written. The next try's refusal is reconciled below.
                    sent = true
                    transients += 1
                    if transients >= BackupPolicy.transientTries { throw a }
                    device.sleep(ms: BackupPolicy.backoffMs(.transient, attempt: transients - 1))
                case .clash, .assetFailed:
                    let before = items.count
                    let renamed = try reconcile(&items, maybeWritten: sent)
                    if items.count < before || renamed { continue }
                    if a.outcome == .clash {
                        // Nothing there changed: the data was busy.
                        transients += 1
                        if transients >= BackupPolicy.transientTries { throw a }
                        device.sleep(ms: BackupPolicy.backoffMs(.transient, attempt: transients - 1))
                        continue
                    }
                    // A refusal of something in the batch: each alone, so only that one fails.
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

    /// Our bytes at an item's destination (a lost answer) → done and out; another file at a new file's name →
    /// renamed, or with every name taken that file alone failed and out; with `maybeWritten` and nothing there →
    /// sent again on the next run. True when something was renamed.
    private func reconcile(_ items: inout [Item], maybeWritten: Bool) throws -> Bool {
        folderLock.lock(); defer { folderLock.unlock() }
        var renamed = false
        var fresh: [String: [String: Int64]] = [:]
        var kept: [Item] = []
        for var item in items {
            let path = item.record.path!
            let slash = path.lastIndex(of: "/")!
            let folder = String(path[..<slash]), name = String(path[path.index(after: slash)...])
            var names: [String: Int64]
            if let seen = fresh[folder] { names = seen } else { names = try server.list(folder) }
            defer { fresh[folder] = names; folders[folder] = names }
            let there = names[name]
            if there == item.size, try server.hash(path) == item.fp {
                var r = item.record
                try markDone(&r, item.fp)
                succeeded = true
                continue
            }
            if there != nil && item.fresh {
                let base = BackupNames.safe(item.record.name)
                let short = BackupNames.clash(base, key: item.record.key, longer: false)
                let long = BackupNames.clash(base, key: item.record.key, longer: true)
                let next: String? = name == base ? short : name == short ? long : nil
                guard let next, names[next] == nil else {
                    // Every name for it is taken: only this file waits (tried again on later runs).
                    item.record.committing = false
                    try store.put(item.record)
                    lock.lock(); status.done -= 1; lock.unlock()
                    failed(item.record)
                    continue
                }
                names[next] = item.size
                item.record.path = folder + "/" + next
                try store.put(item.record)
                renamed = true
                kept.append(item)
                continue
            }
            if maybeWritten && there == nil {
                // Neither written nor writable as it is (its upload used up or expired): sent again on the next run.
                item.record.committing = false
                item.record.location = nil
                item.record.sending = nil
                try store.put(item.record)
                lock.lock(); status.done -= 1; lock.unlock()
                continue
            }
            kept.append(item)
        }
        items = kept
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

    private var unreadCount: Int { store.pending().filter { $0.readFails > 0 }.count }

    @discardableResult
    private func finish(_ state: String, _ reason: String?) -> BackupStatus {
        lock.lock()
        status.state = state
        status.reason = reason
        status.at = device.now
        status.skipped = store.count(BackupRecord.skipped)
        status.unread = unreadCount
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
        status.unread = unreadCount
        listener(status)
        return status
    }
}
