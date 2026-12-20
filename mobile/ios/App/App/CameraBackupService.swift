import BackgroundTasks
import Foundation
import Network
import Photos
import UIKit

/// Camera backup on iOS (wiki features/project-files § Camera backup): the
/// device's settings, record and status line, and one run of the shared engine
/// (mobile/ios/CameraBackupCore) at a time over PhotoKit, as the signed-in
/// person (the device token, TavyaServer).
///
/// When it runs: the app coming to the foreground; a photo taken while it is
/// open (PhotoKit's change observer); in the background a BGProcessingTask
/// (network required) the system schedules. Parts go through a background
/// URLSession, so a part in flight carries on while the app is suspended;
/// the next run asks tavya where the upload stands, so nothing depends on
/// hearing back. Settings and the record live in Application Support,
/// excluded from backups.
///
/// With several accounts (wiki features/apps-multi-account) the backup is the
/// account's that turned it on (the file `slot`; none = `default`, the one
/// account of before): its runs use that account's device token, whichever
/// account is in front, and stop when it signs out. The other accounts'
/// consoles see it off (TavyaCameraBackupPlugin).
final class CameraBackupService: NSObject, PHPhotoLibraryChangeObserver {
    static let shared = CameraBackupService()
    static let taskIdentifier = "io.tavya.app.camera-backup"

    private let queue = DispatchQueue(label: "io.tavya.app.camera-backup")
    private let pathMonitor = NWPathMonitor()
    private var path: NWPath?
    private var listeners: [UUID: (BackupStatus) -> Void] = [:]
    private let lock = NSLock()
    private var observing = false
    private var debounce: DispatchWorkItem?
    private(set) var running = false
    private var current: BackupEngine?
    private let currentLock = NSLock()

    /// Stops the run in progress between files (its background time is up).
    func cancelCurrent() { currentLock.lock(); current?.cancel(); currentLock.unlock() }
    let uploads = BackgroundUploads()

    override private init() {
        super.init()
        pathMonitor.pathUpdateHandler = { [weak self] path in self?.path = path }
        pathMonitor.start(queue: DispatchQueue(label: "io.tavya.app.camera-backup.path"))
        NotificationCenter.default.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: nil) { [weak self] _ in
            self?.runSoon(manual: false)
        }
        NotificationCenter.default.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: nil) { [weak self] _ in
            self?.scheduleBackground(soon: true)
        }
    }

    // MARK: Files

    var dir: URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        var dir = base.appendingPathComponent("camera-backup", isDirectory: true)
        if !FileManager.default.fileExists(atPath: dir.path) {
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true,
                                                     attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try? dir.setResourceValues(values)
        }
        return dir
    }

    var settings: BackupSettings {
        get { BackupSettings.from(read("settings.json")) }
        set { write("settings.json", newValue.json()); startObserving() }
    }

    /// The account (slot) the backup belongs to.
    var ownerSlot: String {
        get {
            let slot = (try? String(contentsOf: dir.appendingPathComponent("slot"), encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return AccountsStore.isSlot(slot) ? slot : DeviceToken.defaultSlot
        }
        set {
            try? newValue.data(using: .utf8)?.write(to: dir.appendingPathComponent("slot"), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        }
    }

    var status: BackupStatus {
        settings.enabled ? BackupStatus.from(read("status.json")) : BackupStatus()
    }

    private func read(_ name: String) -> [String: Any]? {
        guard let data = try? Data(contentsOf: dir.appendingPathComponent(name)) else { return nil }
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    }

    private func write(_ name: String, _ object: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: object) else { return }
        try? data.write(to: dir.appendingPathComponent(name), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }

    /// Forgets this device's settings, record and status (another person signed in here).
    func reset() {
        let dir = self.dir
        queue.async { try? FileManager.default.removeItem(at: dir) }
        cancelBackground()
        publish(BackupStatus())
    }

    func cancelBackground() { BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: Self.taskIdentifier) }

    // MARK: Listeners

    func listen(_ listener: @escaping (BackupStatus) -> Void) -> UUID {
        let id = UUID()
        lock.lock(); listeners[id] = listener; lock.unlock()
        return id
    }

    func unlisten(_ id: UUID) { lock.lock(); listeners[id] = nil; lock.unlock() }

    private func publish(_ status: BackupStatus) {
        write("status.json", status.json())
        lock.lock(); let now = Array(listeners.values); lock.unlock()
        for listener in now { listener(status) }
    }

    // MARK: Triggers

    /// At launch (AppDelegate): the background task's handler, and the photo library's observer.
    func register() {
        BGTaskScheduler.shared.register(forTaskWithIdentifier: Self.taskIdentifier, using: nil) { [weak self] task in
            guard let task = task as? BGProcessingTask else { task.setTaskCompleted(success: false); return }
            self?.handle(task)
        }
        startObserving()
    }

    private func startObserving() {
        guard settings.enabled, !observing, PhotoKitLibrary.currentAccess == .granted || PhotoKitLibrary.currentAccess == .limited else { return }
        observing = true
        PHPhotoLibrary.shared().register(self)
    }

    func photoLibraryDidChange(_ changeInstance: PHChange) {
        // A photo taken (or edited) while the app runs: soon, once the burst is over.
        DispatchQueue.main.async {
            if UIApplication.shared.applicationState == .active { self.runSoon(manual: false, after: 5) } else { self.scheduleBackground(soon: true) }
        }
    }

    /// Runs on the backup queue, `after` seconds from now (a later call replaces an earlier one).
    func runSoon(manual: Bool, after seconds: Double = 0) {
        guard settings.enabled else { return }
        debounce?.cancel()
        let item = DispatchWorkItem { [weak self] in
            guard let self else { return }
            // In the background on Low Power Mode, it waits (the system's BGProcessingTask or the next opening).
            if !manual && ProcessInfo.processInfo.isLowPowerModeEnabled && UIApplication.shared.applicationState != .active { return }
            // The app may go to the background mid-run: the extra time iOS gives (~30 s) ends it cleanly between files
            // (the part in flight carries on in the background session), and a run started from the background
            // takes no longer than that time to begin with.
            let ended = Once()
            var background = UIBackgroundTaskIdentifier.invalid
            let end = { DispatchQueue.main.async { if ended.first() { UIApplication.shared.endBackgroundTask(background) } } }
            background = UIApplication.shared.beginBackgroundTask(withName: "camera-backup") { [weak self] in
                self?.cancelCurrent()
                self?.scheduleBackground(soon: true)
                end()
            }
            let foreground = UIApplication.shared.applicationState == .active
            let deadline: Int64 = foreground ? .max : Int64(Date().timeIntervalSince1970 * 1000) + 20_000
            self.queue.async {
                _ = self.runNow(deadline: deadline, manual: manual)
                end()
            }
        }
        debounce = item
        DispatchQueue.main.asyncAfter(deadline: .now() + seconds, execute: item)
    }

    /// Asks the system for a background run (network required; it picks the moment, sooner when plugged in).
    func scheduleBackground(soon: Bool) {
        guard settings.enabled else { return }
        let request = BGProcessingTaskRequest(identifier: Self.taskIdentifier)
        request.requiresNetworkConnectivity = true
        request.requiresExternalPower = false
        let status = self.status
        let wait: TimeInterval = status.state == "stopped" && status.next > 0
            ? max(60, Double(status.next) / 1000 - Date().timeIntervalSince1970)
            : soon || status.state == "uploading" ? 15 * 60 : 6 * 3600
        request.earliestBeginDate = Date(timeIntervalSinceNow: wait)
        try? BGTaskScheduler.shared.submit(request)
    }

    /// A background run: new files start for 3 minutes (a part already sent carries on in the background session).
    private func handle(_ task: BGProcessingTask) {
        let done = Once()
        task.expirationHandler = {
            self.cancelCurrent()
            self.scheduleBackground(soon: true)
            if done.first() { task.setTaskCompleted(success: false) }
        }
        queue.async {
            let status = self.runNow(deadline: Int64(Date().timeIntervalSince1970 * 1000) + 180_000, manual: false)
            self.scheduleBackground(soon: status.state == "uploading" || status.state == "waiting")
            if done.first() { task.setTaskCompleted(success: status.state != "waiting") }
        }
    }

    final class Once { private var used = false; private let lock = NSLock()
        func first() -> Bool { lock.lock(); defer { lock.unlock() }; if used { return false }; used = true; return true } }

    // MARK: One run

    /// On `queue`: one run of the engine (a call while one runs makes it run once more after).
    @discardableResult
    func runNow(deadline: Int64, manual: Bool) -> BackupStatus {
        let settings = self.settings
        guard settings.enabled, let projectId = settings.projectId else { publish(BackupStatus()); return BackupStatus() }
        running = true
        defer { running = false }
        do {
            let store = try BackupRecordStore(url: dir.appendingPathComponent("records-\(projectId.replacingOccurrences(of: "/", with: "_")).log"))
            defer { store.close() }
            let server = BackupServer(http: SplitHttp(parts: uploads.http(wifiOnly: settings.wifiOnly)), origin: TavyaServer.shared.origin,
                                      projectId: projectId, organizationId: settings.organizationId, tokens: DeviceTokens(slot: ownerSlot))
            let device = Phone(path: { self.path })
            // One run at a time: an export left by a run the app was killed in is no one's now.
            let exports = dir.appendingPathComponent("exports")
            try? FileManager.default.removeItem(at: exports)
            let engine = BackupEngine(settings: settings, store: store, library: PhotoKitLibrary(exports: exports),
                                      server: server, device: device) { [weak self] status in self?.publish(status) }
            currentLock.lock(); current = engine; currentLock.unlock()
            defer { currentLock.lock(); current = nil; currentLock.unlock() }
            let status = try engine.run(deadline: deadline, manual: manual)
            publish(status)
            return status
        } catch {
            var status = self.status
            status.state = "waiting"
            status.reason = "offline"
            status.detail = error.localizedDescription
            publish(status)
            return status
        }
    }

    // MARK: The phone around the engine

    struct Phone: BackupDevice {
        let path: () -> NWPath?
        var now: Int64 { Int64(Date().timeIntervalSince1970 * 1000) }
        var zone: TimeZone { TimeZone.current }
        func onAllowedNetwork(wifiOnly: Bool) -> Bool {
            guard let path = path(), path.status == .satisfied else { return false }
            return !wifiOnly || (!path.isExpensive && !path.isConstrained)
        }
        func sleep(ms: Int64) { Thread.sleep(forTimeInterval: Double(ms) / 1000) }
    }

    /// The owner's device token.
    struct DeviceTokens: BackupTokens {
        let slot: String
        func token() throws -> String {
            let done = DispatchSemaphore(value: 0)
            var result: Result<String, Error> = .failure(BackupSignedOut())
            Task {
                do { result = .success(try await TavyaServer.forSlot(slot).accessToken()) } catch { result = .failure(error) }
                done.signal()
            }
            done.wait()
            do { return try result.get() } catch TavyaServerError.signedOut { throw BackupSignedOut() }
        }
        func forget() { TavyaServer.forSlot(slot).forget() }
        func account() -> String? { CameraBackupService.currentGrant() }
    }

    /// The owner's device token's grant (`tvr_<grant>.<secret>`; it stays the same as the secret rotates), or nil when signed out.
    static func currentGrant() -> String? {
        guard let token = DeviceToken.read(slot: shared.ownerSlot), token.hasPrefix("tvr_"), let dot = token.firstIndex(of: ".") else { return nil }
        let grant = token[token.index(token.startIndex, offsetBy: 4)..<dot]
        return grant.isEmpty ? nil : String(grant)
    }

    /// Parts through the background session, everything else through an ordinary one.
    struct SplitHttp: BackupHttp {
        let parts: BackupHttp
        let other = URLSessionBackupHttp()
        func send(_ request: BackupRequest) throws -> BackupResponse {
            try (request.file != nil ? parts : other).send(request)
        }
    }
}

/// Parts sent by background URLSessions (one for Wi-Fi only, one for any
/// network), so a part keeps going while the app is suspended. The engine's
/// thread waits for each answer; if the app is suspended meanwhile, the next
/// run asks tavya for the offset, so a lost answer costs nothing.
final class BackgroundUploads: NSObject, URLSessionDataDelegate {
    static let wifi = "io.tavya.app.camera-backup.wifi"
    static let any = "io.tavya.app.camera-backup.any"

    private var sessions: [String: URLSession] = [:]
    private var waiting: [Int: (DispatchSemaphore, Box)] = [:]
    private let lock = NSLock()
    private var finished: [String: () -> Void] = [:]

    final class Box { var data = Data(); var response: HTTPURLResponse?; var error: Error? }

    func session(_ identifier: String) -> URLSession {
        lock.lock(); defer { lock.unlock() }
        if let session = sessions[identifier] { return session }
        let configuration = URLSessionConfiguration.background(withIdentifier: identifier)
        configuration.sessionSendsLaunchEvents = true
        configuration.isDiscretionary = false
        configuration.allowsExpensiveNetworkAccess = identifier == Self.any
        configuration.allowsConstrainedNetworkAccess = identifier == Self.any
        configuration.timeoutIntervalForRequest = 120
        let session = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
        sessions[identifier] = session
        return session
    }

    /// The app was woken for a background session's events (AppDelegate).
    func handleEvents(_ identifier: String, completion: @escaping () -> Void) {
        lock.lock(); finished[identifier] = completion; lock.unlock()
        _ = session(identifier)
    }

    func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        guard let identifier = session.configuration.identifier else { return }
        lock.lock(); let completion = finished.removeValue(forKey: identifier); lock.unlock()
        DispatchQueue.main.async {
            completion?()
            // What finished in the background is written on the next run.
            CameraBackupService.shared.scheduleBackground(soon: true)
        }
    }

    func http(wifiOnly: Bool) -> BackupHttp { PartHttp(owner: self, session: session(wifiOnly ? Self.wifi : Self.any)) }

    struct PartHttp: BackupHttp {
        let owner: BackgroundUploads
        let session: URLSession
        func send(_ request: BackupRequest) throws -> BackupResponse {
            var urlRequest = URLRequest(url: request.url)
            urlRequest.httpMethod = request.method
            for (name, value) in request.headers { urlRequest.setValue(value, forHTTPHeaderField: name) }
            let (file, temporary) = try BackupParts.file(for: request)
            defer { if temporary { try? FileManager.default.removeItem(at: file) } }
            let task = session.uploadTask(with: urlRequest, fromFile: file)
            let done = DispatchSemaphore(value: 0)
            let box = Box()
            owner.lock.lock(); owner.waiting[task.taskIdentifier] = (done, box); owner.lock.unlock()
            task.resume()
            done.wait()
            if let error = box.error { throw error }
            var headers: [String: String] = [:]
            for (name, value) in box.response?.allHeaderFields ?? [:] { headers[String(describing: name).lowercased()] = String(describing: value) }
            return BackupResponse(status: box.response?.statusCode ?? 0, headers: headers, text: String(data: box.data, encoding: .utf8) ?? "")
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        lock.lock(); waiting[dataTask.taskIdentifier]?.1.data.append(data); lock.unlock()
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        lock.lock(); let entry = waiting.removeValue(forKey: task.taskIdentifier); lock.unlock()
        guard let entry else { return } // a part from a run the app was killed in: the next run asks for the offset
        let (done, box) = entry
        box.response = task.response as? HTTPURLResponse
        box.error = error
        done.signal()
    }
}
