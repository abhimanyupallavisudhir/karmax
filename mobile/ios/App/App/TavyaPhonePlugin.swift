import Capacitor
import Foundation
import UserNotifications

/// The phone's own surfaces, for the console (web/app.js `// ── the phone apps`;
/// wiki features/phone-apps § Entry points). Same methods as Android's.
///
///   takeShare() → {share: {id, text, files: [{name, type, size}]} | null}
///   readShareFile({id, index, offset, length}) → {data: base64, eof}
///   finishShare({id})
///   setContext({organizationId|null, forMe}) — the organization Siri asks in
///   assistant() → {available: false}: iOS has no assistant role (Siri asks tavya through App Shortcuts)
///   pushFeatures() → {answers}: this build shows an ask's answers as notification buttons
///   setAnswerCategories({categories: [{id, actions: [{id, label, destructive?}]}]}) — the server's fixed answer sets
///     (src/domain/ask-answers.ts NOTIFICATION_CATEGORIES), registered ahead as iOS needs: a push names one (`aps.category`)
@objc(TavyaPhonePlugin)
public class TavyaPhonePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "TavyaPhonePlugin"
    public let jsName = "TavyaPhone"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "takeShare", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "readShareFile", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "finishShare", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setContext", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "assistant", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openAssistantSettings", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pushFeatures", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setAnswerCategories", returnType: CAPPluginReturnPromise)
    ]

    static let maxChunkBytes = 1024 * 1024

    @objc func takeShare(_ call: CAPPluginCall) {
        guard let share = ShareInbox.oldest() else { return call.resolve(["share": NSNull()]) }
        let files: [[String: Any]] = share.files.map { file -> [String: Any] in ["name": file.name, "type": file.type, "size": file.size] }
        let shared: [String: Any] = ["id": share.id, "text": share.text, "files": files]
        call.resolve(["share": shared])
    }

    @objc func readShareFile(_ call: CAPPluginCall) {
        do {
            guard let id = call.getString("id") else { throw CocoaError(.fileNoSuchFile) }
            let dir = try ShareInbox.folder(id)
            let share = try JSONDecoder().decode(ShareInbox.Share.self, from: Data(contentsOf: dir.appendingPathComponent("share.json")))
            let index = call.getInt("index") ?? -1
            guard share.files.indices.contains(index), let stored = share.files[index].file else { throw CocoaError(.fileNoSuchFile) }
            let handle = try FileHandle(forReadingFrom: dir.appendingPathComponent(stored))
            defer { try? handle.close() }
            let size = try handle.seekToEnd()
            let offset = UInt64(max(0, call.getDouble("offset") ?? 0))
            let from = min(offset, size)
            try handle.seek(toOffset: from)
            let length = max(0, min(call.getInt("length") ?? Self.maxChunkBytes, Self.maxChunkBytes))
            let chunk = try handle.read(upToCount: length) ?? Data()
            call.resolve(["data": chunk.base64EncodedString(), "eof": from + UInt64(chunk.count) >= size])
        } catch {
            call.reject("That shared file is gone", "unavailable")
        }
    }

    @objc func finishShare(_ call: CAPPluginCall) {
        guard let id = call.getString("id"), (try? ShareInbox.finish(id)) != nil else { return call.reject("No such share", "unavailable") }
        call.resolve()
    }

    @objc func setContext(_ call: CAPPluginCall) {
        PhoneContext.organizationId = call.getString("organizationId").flatMap { $0.isEmpty ? nil : $0 }
        // The front account's For me, for the account menu's counts (wiki features/apps-multi-account).
        if PhoneContext.organizationId != nil, let forMe = call.getInt("forMe") { AccountsStore.shared.setForMe(slot: AccountsStore.front, forMe) }
        call.resolve()
    }

    @objc func assistant(_ call: CAPPluginCall) {
        call.resolve(["available": false, "held": false])
    }

    @objc func openAssistantSettings(_ call: CAPPluginCall) {
        call.reject("iPhone has no assistant app setting; ask Siri “Ask tavya”", "unavailable")
    }

    @objc func pushFeatures(_ call: CAPPluginCall) {
        call.resolve(["answers": true])
    }

    /// An ask's answers as its notification's buttons (#1852, wiki features/push-and-voice § Answers in a notification).
    /// Every button opens the app (`.foreground`, so the phone is unlocked first; `.authenticationRequired` says so
    /// outright), whose console — the person's own browser session, the only thing that decides (#1816) — gives the
    /// answer it names (`pushNotificationActionPerformed`'s `actionId`). A refusal shows as destructive.
    @objc func setAnswerCategories(_ call: CAPPluginCall) {
        guard let list = call.getArray("categories") as? [[String: Any]] else { return call.reject("categories is required") }
        let categories = Set(list.compactMap { entry -> UNNotificationCategory? in
            guard let id = entry["id"] as? String, id.hasPrefix("tavya."), let actions = entry["actions"] as? [[String: Any]] else { return nil }
            let buttons = actions.prefix(3).compactMap { action -> UNNotificationAction? in
                guard let answer = action["id"] as? String, let label = action["label"] as? String,
                      !answer.isEmpty, !label.isEmpty, label.count <= 40 else { return nil }
                var options: UNNotificationActionOptions = [.foreground, .authenticationRequired]
                if action["destructive"] as? Bool == true { options.insert(.destructive) }
                return UNNotificationAction(identifier: answer, title: label, options: options)
            }
            return buttons.isEmpty ? nil : UNNotificationCategory(identifier: id, actions: buttons, intentIdentifiers: [], options: [])
        })
        UNUserNotificationCenter.current().setNotificationCategories(categories)
        call.resolve()
    }
}

/// The organization the person last used in the app: where Siri asks and reads For me.
/// The account in front's: a switch of account forgets it until the new console says.
enum PhoneContext {
    static var organizationId: String? {
        get { TavyaShared.defaults.string(forKey: "organizationId") }
        set { TavyaShared.defaults.set(newValue, forKey: "organizationId") }
    }
}

/// Links into the console from native code (App Intents that open the app):
/// handed to Capacitor's App plugin, which passes them to the page as
/// `appUrlOpen` (web/app.js openAppLink), keeping them until the page listens.
/// Before the bridge exists (the app is starting), they wait here.
@MainActor
enum TavyaLinks {
    private static var pending: [URL] = []
    private static var ready = false

    static func open(_ url: URL) {
        if ready { post(url) } else { pending.append(url) }
    }

    /// The bridge is being replaced (another account is shown): links wait for the next one.
    static func bridgeGone() { ready = false }

    /// The bridge and its plugins are loaded (TavyaBridgeViewController).
    static func bridgeReady() {
        ready = true
        pending.forEach(post)
        pending.removeAll()
    }

    private static func post(_ url: URL) {
        let opened: [String: Any] = ["url": url as NSURL, "options": [String: Any]()]
        NotificationCenter.default.post(name: .capacitorOpenURL, object: opened)
    }
}
