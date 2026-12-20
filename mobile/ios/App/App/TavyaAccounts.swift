import Capacitor
import Foundation
import UIKit
import WebKit

/// The tavya accounts this phone holds (wiki features/apps-multi-account), the
/// same decisions as the desktop app's (desktop/src/accounts.cjs) and Android's
/// (Accounts.java). Each account lives in a slot: its own website data store
/// (cookies, drafts, caches), its own device token (DeviceToken) and its own
/// offline files. The list says who is in which slot, never a secret: the app
/// group's defaults, key `accounts` = JSON {active, adding, accounts: {userId:
/// {slot, name, email, image?, signedOut?}}, order: [userIds], drop: [slots]}.
///
/// Slot `default` is where the one-account app always kept its account
/// (WKWebsiteDataStore.default(), Keychain account `device`): an update learns
/// whose it is when its console says (here), so nobody signs in again, and an
/// older app installed over this one opens as that account. Other slots are
/// UUIDs: WKWebsiteDataStore(forIdentifier:) (iOS 17), Keychain `slot:<id>`,
/// files under Application Support/accounts/<slot>/.
final class AccountsStore {
    static let shared = AccountsStore(load: { TavyaShared.defaults.string(forKey: "accounts") },
                                      save: { TavyaShared.defaults.set($0, forKey: "accounts") })
    /// Posted (any thread) when the list changed: the plugin tells the page.
    static let changed = Notification.Name("io.tavya.app.accounts.changed")

    struct Entry {
        var slot: String
        var name = ""
        var email = ""
        var image: String?
        var signedOut = false
    }

    private static let guardLock = NSLock()
    private static var live: String?
    /// The slot of the WebView alive now (TavyaBridgeViewController), or nil before there is one.
    static var current: String? {
        get { guardLock.lock(); defer { guardLock.unlock() }; return live }
        set { guardLock.lock(); live = newValue; guardLock.unlock() }
    }
    /// The slot in front: the live WebView's, else the one the next start shows (Siri, a background task).
    static var front: String { current ?? shared.shown() }

    static func isSlot(_ slot: String) -> Bool {
        slot == DeviceToken.defaultSlot || slot.range(of: "^[A-Za-z0-9_-]{8,36}$", options: .regularExpression) != nil
    }
    private static func isUser(_ id: String) -> Bool { id.range(of: "^[A-Za-z0-9_-]{1,128}$", options: .regularExpression) != nil }

    private let lock = NSRecursiveLock()
    private let store: (String) -> Void
    private let random: () -> String
    private var forMe: [String: Int] = [:]
    private var activeId: String?
    private var addingSlot: String?
    private var accounts: [String: Entry] = [:]
    private var order: [String] = []
    private var drop: [String] = []

    init(load: () -> String?, save: @escaping (String) -> Void, random: @escaping () -> String = { UUID().uuidString }) {
        store = save
        self.random = random
        read(load())
    }

    private func read(_ text: String?) {
        let raw = text.flatMap { $0.data(using: .utf8) }.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
        let list = raw["accounts"] as? [String: Any] ?? [:]
        for (id, value) in list {
            guard Self.isUser(id), let entry = value as? [String: Any], let slot = entry["slot"] as? String, Self.isSlot(slot) else { continue }
            let image = entry["image"] as? String
            accounts[id] = Entry(slot: slot, name: entry["name"] as? String ?? "", email: entry["email"] as? String ?? "",
                                 image: image?.isEmpty == false ? image : nil, signedOut: entry["signedOut"] as? Bool ?? false)
        }
        let stored = (raw["order"] as? [String] ?? []).filter { accounts[$0] != nil }
        order = stored + accounts.keys.filter { !stored.contains($0) }.sorted()
        let rawActive = raw["active"] as? String
        activeId = rawActive.flatMap { accounts[$0] != nil ? $0 : nil } ?? order.first
        let rawAdding = raw["adding"] as? String
        addingSlot = rawAdding.flatMap { Self.isSlot($0) && holder($0) == nil ? $0 : nil }
        drop = (raw["drop"] as? [String] ?? []).filter { Self.isSlot($0) && $0 != DeviceToken.defaultSlot }
    }

    private func save() {
        var list: [String: Any] = [:]
        for (id, e) in accounts {
            var entry: [String: Any] = ["slot": e.slot, "name": e.name, "email": e.email]
            if let image = e.image { entry["image"] = image }
            if e.signedOut { entry["signedOut"] = true }
            list[id] = entry
        }
        var state: [String: Any] = ["active": activeId ?? NSNull(), "adding": addingSlot ?? NSNull(), "accounts": list, "order": order]
        if !drop.isEmpty { state["drop"] = drop }
        if let data = try? JSONSerialization.data(withJSONObject: state), let text = String(data: data, encoding: .utf8) { store(text) }
    }

    private func holder(_ slot: String) -> String? { order.first { accounts[$0]?.slot == slot } }

    private func locked<T>(_ body: () throws -> T) rethrows -> T { lock.lock(); defer { lock.unlock() }; return try body() }

    var active: String? { locked { activeId } }
    var adding: String? { locked { addingSlot } }
    func accountOf(_ slot: String) -> String? { locked { holder(slot) } }
    func slotOf(_ id: String?) -> String? { locked { id.flatMap { accounts[$0]?.slot } } }
    func signedIn() -> [String] { locked { order.filter { accounts[$0]?.signedOut == false } } }

    /// Every slot with something in it: every account's, the one being added; the default one when there is nothing else.
    func slots() -> [String] {
        locked { () -> [String] in
            var slots: [String] = []
            for id in order { if let slot = accounts[id]?.slot, !slots.contains(slot) { slots.append(slot) } }
            if let addingSlot, !slots.contains(addingSlot) { slots.append(addingSlot) }
            return slots.isEmpty ? [DeviceToken.defaultSlot] : slots
        }
    }

    /// The slot in front: the one being added, else the active account's.
    func shown() -> String { locked { addingSlot ?? slotOf(activeId) ?? slots()[0] } }

    /// What TavyaAccounts.list() answers to the page in `slot`.
    func list(slot: String, canAdd: Bool, addHint: String?) -> [String: Any] {
        locked { () -> [String: Any] in
            let rows: [[String: Any]] = order.compactMap { id in
                guard let e = accounts[id] else { return nil }
                var row: [String: Any] = ["id": id, "name": e.name, "email": e.email, "forMe": e.signedOut ? 0 : forMe[e.slot] ?? 0]
                if let image = e.image { row["image"] = image }
                if e.signedOut { row["signedOut"] = true }
                return row
            }
            var out: [String: Any] = ["here": holder(slot) ?? NSNull(), "active": activeId ?? NSNull(), "adding": addingSlot != nil && addingSlot == slot,
                                      "accounts": rows, "canAdd": canAdd]
            if !canAdd, let addHint { out["addHint"] = addHint }
            return out
        }
    }

    func setForMe(slot: String, _ count: Int) {
        locked { forMe[slot] = max(0, count) }
        NotificationCenter.default.post(name: Self.changed, object: nil)
    }

    /// Add account: a new slot showing the sign-in (the default one when no account holds it: what an older app opens).
    func add() -> String {
        locked { () -> String in
            if let addingSlot { return addingSlot }
            let taken = Set(accounts.values.map(\.slot))
            var slot = taken.contains(DeviceToken.defaultSlot) ? random() : DeviceToken.defaultSlot
            while taken.contains(slot) || drop.contains(slot) || !Self.isSlot(slot) { slot = random() }
            addingSlot = slot
            save()
            return slot
        }
    }

    /// Cancel adding: the slot to drop (nothing was signed in there), or nil.
    func cancelAdd() -> String? {
        locked { () -> String? in
            let slot = addingSlot
            addingSlot = nil
            save()
            return slot
        }
    }

    struct Here { var use: String?; var drop: [String] }
    struct Invalid: Error { let message: String }

    /// The page in `slot` says who it is signed in as (`id` and the rest), or that it is signed out (`id` nil).
    func here(slot: String, id: String?, name: String? = nil, email: String? = nil, image: String? = nil) throws -> Here {
        try locked { () throws -> Here in
            guard Self.isSlot(slot) else { return Here(use: nil, drop: []) }
            guard let id, !id.isEmpty else {
                if let held = holder(slot), accounts[held]?.signedOut == false { accounts[held]?.signedOut = true; save() }
                return Here(use: nil, drop: [])
            }
            guard Self.isUser(id) else { throw Invalid(message: "Not an account.") }
            var dropped: [String] = []
            if let elsewhere = accounts[id]?.slot, elsewhere != slot {
                if slot == addingSlot {
                    addingSlot = nil
                    activeId = id
                    save()
                    return Here(use: id, drop: [slot])
                }
                dropped.append(elsewhere)
            }
            // Whoever this slot held before is not here any more.
            for other in order where other != id && accounts[other]?.slot == slot { accounts[other] = nil }
            order.removeAll { accounts[$0] == nil }
            let picture = image.flatMap { ($0.hasPrefix("https:") || $0.hasPrefix("data:image/")) && $0.count < 200_000 ? $0 : nil }
            accounts[id] = Entry(slot: slot, name: String((name ?? "").prefix(200)), email: String((email ?? "").prefix(320)), image: picture)
            if !order.contains(id) { order.append(id) }
            if slot == addingSlot { addingSlot = nil; activeId = id }
            if activeId.flatMap({ accounts[$0] }) == nil { activeId = id }
            save()
            return Here(use: nil, drop: dropped)
        }
    }

    /// Mark a slot's sign-in as ended (its device token was refused): "Sign in again" there; the others go on.
    func signedOut(slot: String) {
        _ = try? here(slot: slot, id: nil)
        NotificationCenter.default.post(name: Self.changed, object: nil)
    }

    /// Show an account.
    func use(_ id: String) throws {
        try locked { () throws -> Void in
            guard accounts[id] != nil else { throw Invalid(message: "That account isn’t signed in here.") }
            activeId = id
            addingSlot = nil // its slot is dropped by the caller (cancelAdd first)
            save()
        }
    }

    /// Forget an account here; the slot to drop. The next account signed in is shown.
    func remove(_ id: String) -> String? {
        locked { () -> String? in
            guard let entry = accounts.removeValue(forKey: id) else { return nil }
            order.removeAll { $0 == id }
            forMe[entry.slot] = nil
            if activeId == id { activeId = signedIn().first ?? order.first }
            save()
            return entry.slot
        }
    }

    /// Data stores to delete once no WebView uses them (one in use can't be).
    func dropLater(_ slot: String) { locked { if slot != DeviceToken.defaultSlot && !drop.contains(slot) { drop.append(slot); save() } } }
    func toDrop() -> [String] { locked { drop } }
    func dropped(_ slot: String) { locked { if drop.contains(slot) { drop.removeAll { $0 == slot }; save() } } }
}

/// Each account's browser storage: slot `default` is WKWebsiteDataStore.default(),
/// the one the one-account app always used; another slot is a persistent store
/// of its own (iOS 17: WKWebsiteDataStore(forIdentifier:)). Earlier iOS keeps one account.
enum AccountDataStores {
    static let addHint = "Update iOS to 17 to add accounts"

    static var supported: Bool {
        if #available(iOS 17.0, *) { return true }
        return false
    }

    @MainActor static func store(for slot: String) -> WKWebsiteDataStore {
        if slot != DeviceToken.defaultSlot, #available(iOS 17.0, *), let id = UUID(uuidString: slot) {
            return WKWebsiteDataStore(forIdentifier: id)
        }
        return .default()
    }

    /// Forgets `slot`'s storage: the default store is emptied, another one deleted (refused while a WebView
    /// still uses it: false, and it is tried again at the next start).
    @MainActor static func clear(_ slot: String) async -> Bool {
        let types = WKWebsiteDataStore.allWebsiteDataTypes()
        if slot == DeviceToken.defaultSlot {
            // Capacitor copies the default store's cookies into the shared jar; those go too.
            HTTPCookieStorage.shared.cookies?.forEach { HTTPCookieStorage.shared.deleteCookie($0) }
            await WKWebsiteDataStore.default().removeData(ofTypes: types, modifiedSince: .distantPast)
            return true
        }
        guard #available(iOS 17.0, *), let id = UUID(uuidString: slot) else { return true }
        // Emptied first: if it is still in use, its sign-in is gone already.
        await WKWebsiteDataStore(forIdentifier: id).removeData(ofTypes: types, modifiedSince: .distantPast)
        do { try await WKWebsiteDataStore.remove(forIdentifier: id); return true } catch { return false }
    }
}

/// Which account a link opens in (wiki features/apps-multi-account § Deep/share
/// links), read first as the CLI and desktop do (desktop/src/link-route.cjs).
enum LinkRouter {
    enum Answer { case sees([String: Any]), cannot, unknown }

    static func route(path: String, as named: String?, current: String?, accounts: [String],
                      check: @escaping (String, String) async -> Answer) async -> [String: Any] {
        var asked: [String: Task<Answer, Never>] = [:]
        func ask(_ id: String) -> Task<Answer, Never> {
            if let task = asked[id] { return task }
            let task = Task { await check(id, path) }
            asked[id] = task
            return task
        }
        func seen(_ id: String) async -> [String: Any]? { if case .sees(let answer) = await ask(id).value { return answer }; return nil }
        let here = Set(accounts)
        if let named, here.contains(named), await seen(named) != nil { return ["id": named] }
        if let current, here.contains(current), let mine = await seen(current) {
            // A task acting for another account here opens as that account, where it is that person's own.
            if let actsFor = mine["actsFor"] as? String, actsFor != current, here.contains(actsFor), await seen(actsFor) != nil { return ["id": actsFor] }
            return ["id": current]
        }
        let others = accounts.filter { $0 != current }
        others.forEach { _ = ask($0) }
        var seeing: [String] = []
        var acting: [String] = []
        for id in others {
            guard let answer = await seen(id) else { continue }
            seeing.append(id)
            if let actsFor = answer["actsFor"] as? String { acting.append(actsFor) }
        }
        if let actsFor = acting.first(where: { seeing.contains($0) }) { return ["id": actsFor] }
        if seeing.count == 1 { return ["id": seeing[0]] }
        if seeing.count > 1 { return ["choose": seeing] }
        // An account that could not be asked (offline) might see it: open where the person is; the page says what it can.
        var unknown = false
        for task in asked.values { if case .unknown = await task.value { unknown = true } }
        if unknown, let current { return ["id": current] }
        return ["none": true]
    }
}

/// TavyaAccounts: the same interface as the desktop app's and Android's, so the
/// console draws one switcher (web/app.js, its profile menu):
///
///   list() → {here, active, adding, accounts: [{id, name, email, image?, forMe?, signedOut?}], canAdd, addHint?}
///   use({id, path?}) · add() · cancelAdd() · remove({id})
///   here({id, name, email, image?}) → {use?} · here({}): this page is signed out
///   route({path, as?}) → {id} | {choose: [ids]} | {none: true}
///   event 'accounts'
///
/// The phone keeps one WebView: showing another account replaces the bridge,
/// whose new WebView opens that account's data store (TavyaBridgeViewController).
@objc(TavyaAccountsPlugin)
public class TavyaAccountsPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "TavyaAccountsPlugin"
    public let jsName = "TavyaAccounts"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "list", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "use", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "add", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancelAdd", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "remove", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "here", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "route", returnType: CAPPluginReturnPromise)
    ]

    private let accounts = AccountsStore.shared
    /// The slot of this page (its WebView's data store).
    private var slot = DeviceToken.defaultSlot
    private var observer: NSObjectProtocol?

    override public func load() {
        slot = AccountsStore.front
        observer = NotificationCenter.default.addObserver(forName: AccountsStore.changed, object: nil, queue: .main) { [weak self] _ in
            guard let self else { return }
            self.notifyListeners("accounts", data: self.state())
        }
    }

    deinit { if let observer { NotificationCenter.default.removeObserver(observer) } }

    private func state() -> [String: Any] {
        accounts.list(slot: slot, canAdd: AccountDataStores.supported, addHint: AccountDataStores.addHint)
    }

    private func changed() { NotificationCenter.default.post(name: AccountsStore.changed, object: nil) }

    @objc func list(_ call: CAPPluginCall) { call.resolve(state()) }

    @objc func here(_ call: CAPPluginCall) {
        let here: AccountsStore.Here
        do {
            here = try accounts.here(slot: slot, id: call.getString("id"), name: call.getString("name"), email: call.getString("email"), image: call.getString("image"))
        } catch let refused as AccountsStore.Invalid {
            return call.reject(refused.message, "invalid")
        } catch {
            return call.reject(error.localizedDescription, "invalid")
        }
        call.resolve(here.use.map { ["use": $0] } ?? [:])
        changed()
        Task { @MainActor in
            here.drop.forEach { Self.dropSlot($0) }
            // The same person signed in again: back to their own slot (this one was the new one, dropped).
            if here.use != nil { Self.show(path: nil) }
        }
    }

    @objc func use(_ call: CAPPluginCall) {
        let id = call.getString("id") ?? ""
        let path = call.getString("path")
        if let path, !path.hasPrefix("/") || path.hasPrefix("//") || path.hasPrefix("/\\") { return call.reject("Not a console page.", "invalid") }
        guard let target = accounts.slotOf(id) else { return call.reject("That account isn’t signed in here.", "invalid") }
        if target != DeviceToken.defaultSlot && !AccountDataStores.supported { return call.reject(AccountDataStores.addHint, "unavailable") }
        let adding = accounts.adding
        if adding != nil { _ = accounts.cancelAdd() }
        try? accounts.use(id)
        call.resolve()
        changed()
        let here = slot
        Task { @MainActor in
            if let adding, adding != target { Self.dropSlot(adding) }
            if target != here { Self.show(path: path) }
        }
    }

    @objc func add(_ call: CAPPluginCall) {
        guard AccountDataStores.supported else { return call.reject(AccountDataStores.addHint, "unavailable") }
        let adding = accounts.add()
        call.resolve()
        changed()
        if adding != slot { Task { @MainActor in Self.show(path: nil) } }
    }

    @objc func cancelAdd(_ call: CAPPluginCall) {
        let adding = accounts.cancelAdd()
        call.resolve()
        changed()
        guard let adding else { return }
        let shown = accounts.shown(), here = slot
        Task { @MainActor in
            if adding != shown { Self.dropSlot(adding) }
            if shown != here { Self.show(path: nil) }
        }
    }

    @objc func remove(_ call: CAPPluginCall) {
        guard let id = call.getString("id"), let gone = accounts.slotOf(id) else { return call.resolve() }
        _ = accounts.remove(id)
        call.resolve()
        changed()
        let here = slot
        Task { @MainActor in
            // This page's account: the next one signed in is shown (or the sign-in, on clean storage).
            if gone == here { Self.show(path: nil) }
            Self.dropSlot(gone)
        }
    }

    @objc func route(_ call: CAPPluginCall) {
        guard let path = call.getString("path"), path.hasPrefix("/"), !path.hasPrefix("//") else { return call.reject("Not a console page.", "invalid") }
        let named = call.getString("as")
        let current = accounts.accountOf(slot)
        let store = accounts
        Task {
            let answer = await LinkRouter.route(path: path, as: named, current: current, accounts: store.signedIn()) { account, link in
                guard let at = store.slotOf(account) else { return .cannot }
                let unreserved = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
                let encoded = link.addingPercentEncoding(withAllowedCharacters: unreserved) ?? ""
                do { return .sees(try await TavyaServer.forSlot(at).get("/api/user/link-access?path=\(encoded)")) }
                catch TavyaServerError.http(let status, _) where [401, 403, 404].contains(status) { return .cannot }
                // Signed out here (no device token for it), offline: unknown.
                catch { return .unknown }
            }
            call.resolve(answer)
        }
    }

    /// Replace the bridge with one on the account in front now (its WebView, its data store), opening `path` when given.
    @MainActor static func show(path: String?) {
        let windows = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows)
        guard let window = windows.first(where: { $0.rootViewController is CAPBridgeViewController }) else { return }
        PhoneContext.organizationId = nil
        TavyaLinks.bridgeGone()
        if let path {
            var link = URLComponents()
            link.scheme = "io.tavya.app"
            link.host = "open"
            link.queryItems = [URLQueryItem(name: "path", value: path)]
            if let url = link.url { TavyaLinks.open(url) }
        }
        // The page shown so far stops (its timers, its sockets) before the next one starts.
        let old = window.rootViewController as? CAPBridgeViewController
        old?.webView?.stopLoading()
        old?.webView?.loadHTMLString("", baseURL: nil)
        let next = TavyaBridgeViewController()
        UIView.transition(with: window, duration: 0.2, options: .transitionCrossDissolve, animations: { window.rootViewController = next })
    }

    /// Forget a slot here: its sign-in on tavya (session and device token, best effort), its device
    /// token, offline files and browser storage, and the camera backup if it was its. Its offline
    /// edits not yet sent stay on the phone, as when signing out.
    @MainActor static func dropSlot(_ gone: String) {
        let origin = TavyaServer.configuredOrigin()
        DispatchQueue.global(qos: .utility).async {
            // Under its lock: never while a refresh of it is half done.
            let refresh = DeviceToken.withLock(slot: gone) { () -> String? in
                let token = DeviceToken.read(slot: gone)
                DeviceToken.clear(slot: gone)
                return token
            }
            TavyaServer.drop(gone)
            revoke(origin: origin, refresh: refresh)
            try? FileManager.default.removeItem(at: TavyaOfflineFilesPlugin.slotFolder(gone).appendingPathComponent("offline-files", isDirectory: true))
            try? FileManager.default.removeItem(at: TavyaOfflineFilesPlugin.openFolder(gone))
            if CameraBackupService.shared.ownerSlot == gone { CameraBackupService.shared.reset() }
        }
        let store = AccountDataStores.store(for: gone)
        Task { @MainActor in
            let cookies = await store.httpCookieStore.allCookies()
            logout(origin: origin, cookies: cookies.filter { cookie in origin.host.map { cookie.domain.hasSuffix($0) } ?? false })
            if !(await AccountDataStores.clear(gone)) { AccountsStore.shared.dropLater(gone) }
        }
    }

    /// Data stores of accounts removed while their WebView was alive: deleted now that none is.
    @MainActor static func dropLeftovers(except shown: String) {
        let slots = AccountsStore.shared.toDrop().filter { $0 != shown }
        guard !slots.isEmpty else { return }
        Task { @MainActor in
            for slot in slots {
                if await AccountDataStores.clear(slot) { AccountsStore.shared.dropped(slot) }
            }
        }
    }

    private static func logout(origin: URL, cookies: [HTTPCookie]) {
        guard !cookies.isEmpty, let url = URL(string: "/api/logout", relativeTo: origin) else { return }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.httpShouldHandleCookies = false
        for (name, value) in HTTPCookie.requestHeaderFields(with: cookies) { request.setValue(value, forHTTPHeaderField: name) }
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        var site = URLComponents()
        site.scheme = origin.scheme
        site.host = origin.host
        site.port = origin.port
        request.setValue(site.string, forHTTPHeaderField: "origin")
        request.httpBody = Data("{}".utf8)
        send(request)
    }

    private static func revoke(origin: URL, refresh: String?) {
        guard let refresh, let url = URL(string: "/oauth/revoke", relativeTo: origin) else { return }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "content-type")
        var form = URLComponents()
        form.queryItems = [URLQueryItem(name: "token", value: refresh), URLQueryItem(name: "token_type_hint", value: "refresh_token")]
        request.httpBody = form.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B").data(using: .utf8)
        send(request)
    }

    /// Best effort: offline, the session ends with its age and the token with its grant's.
    private static func send(_ request: URLRequest) {
        let session = URLSession(configuration: .ephemeral)
        session.dataTask(with: request).resume()
        session.finishTasksAndInvalidate()
    }
}
