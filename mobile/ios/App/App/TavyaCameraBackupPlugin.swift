import Capacitor
import Foundation
import Photos
import PhotosUI
import UIKit

/// TavyaCameraBackup (wiki features/project-files § Camera backup): the
/// console's handle on camera backup. The same JS interface as Android's
/// TavyaCameraBackupPlugin.java:
///
///   state({count?}) → {enabled, projectId, projectName, organizationId, owner, wifiOnly, videos, since, access, photos?, running, status}
///   configure({enabled?, projectId?, projectName?, organizationId?, owner?, wifiOnly?, videos?, since?}) → state
///   requestAccess() → state     chooseMore() → state (Limited: the system's picker)
///   runNow() → state            reset() → state            openSettings()
///   event 'state' → state
///
/// The runs are CameraBackupService's: in the foreground, on a photo taken,
/// and in the background (BGProcessingTask, background URLSession).
@objc(TavyaCameraBackupPlugin)
public class TavyaCameraBackupPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "TavyaCameraBackupPlugin"
    public let jsName = "TavyaCameraBackup"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "state", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "configure", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestAccess", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "chooseMore", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "runNow", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "reset", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openSettings", returnType: CAPPluginReturnPromise)
    ]

    private var listener: UUID?
    private let service = CameraBackupService.shared

    override public func load() {
        listener = service.listen { [weak self] status in
            guard let self else { return }
            self.notifyListeners("state", data: self.state(status: status), retainUntilConsumed: true)
        }
        if service.settings.enabled { service.runSoon(manual: false) }
    }

    deinit { if let listener { service.unlisten(listener) } }

    /// The backup belongs to another account here (wiki features/apps-multi-account):
    /// this account's console sees it off, can't change or reset it, and can turn
    /// on its own once the owner's is off.
    private var othersBackup: Bool { service.ownerSlot != AccountsStore.front }

    private func state(status: BackupStatus? = nil, count: Bool = false) -> [String: Any] {
        let others = othersBackup
        let settings = others ? BackupSettings() : service.settings
        var out = settings.json()
        let access = PhotoKitLibrary.currentAccess
        out["access"] = access.rawValue
        out["running"] = !others && service.running
        out["status"] = (others ? BackupStatus() : status ?? service.status).json()
        if count && (access == .granted || access == .limited) { out["photos"] = PhotoKitLibrary.count() }
        return out
    }

    @objc func state(_ call: CAPPluginCall) {
        let count = call.getBool("count") ?? false
        DispatchQueue.global(qos: .userInitiated).async { call.resolve(self.state(count: count)) }
    }

    @objc func configure(_ call: CAPPluginCall) {
        var settings = service.settings
        if othersBackup {
            if settings.enabled { return call.reject("Camera backup is on for another account here. Turn it off there first.", "conflict") }
            // Off: this account's from now on (the other's records of what it sent stay, per project).
            service.ownerSlot = AccountsStore.front
            settings.owner = nil
            settings.grant = CameraBackupService.currentGrant()
        }
        let before = settings.projectId
        let options = call.options ?? [:]
        if options["enabled"] != nil { settings.enabled = call.getBool("enabled") ?? false }
        if options["projectId"] != nil { settings.projectId = call.getString("projectId") }
        if options["projectName"] != nil { settings.projectName = call.getString("projectName") }
        if options["organizationId"] != nil { settings.organizationId = call.getString("organizationId") }
        if options["owner"] != nil { settings.owner = call.getString("owner") }
        if options["wifiOnly"] != nil { settings.wifiOnly = call.getBool("wifiOnly") ?? true }
        if options["videos"] != nil { settings.videos = call.getBool("videos") ?? true }
        if options["since"] != nil { settings.since = Int64(call.getDouble("since") ?? 0) }
        // Whose backup this is: the sign-in it was set up (or confirmed) under; a run under another one stops.
        if options["owner"] != nil { settings.grant = CameraBackupService.currentGrant() }
        service.settings = settings
        if settings.enabled {
            service.runSoon(manual: before != settings.projectId)
            service.scheduleBackground(soon: false)
        } else {
            service.cancelBackground()
        }
        call.resolve(state())
    }

    @objc func requestAccess(_ call: CAPPluginCall) {
        PHPhotoLibrary.requestAuthorization(for: .readWrite) { _ in
            if self.service.settings.enabled { self.service.runSoon(manual: true) }
            call.resolve(self.state(count: true))
        }
    }

    /// Limited access: the system's picker to choose more photos; denied: the app's Settings page.
    @objc func chooseMore(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard PhotoKitLibrary.currentAccess == .limited, let controller = self.bridge?.viewController else {
                if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
                call.resolve(self.state())
                return
            }
            PHPhotoLibrary.shared().presentLimitedLibraryPicker(from: controller) { _ in
                self.service.runSoon(manual: true)
                call.resolve(self.state(count: true))
            }
        }
    }

    @objc func runNow(_ call: CAPPluginCall) {
        service.runSoon(manual: true)
        call.resolve(state())
    }

    @objc func reset(_ call: CAPPluginCall) {
        if !othersBackup { service.reset() }
        call.resolve(state())
    }

    @objc func openSettings(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
            call.resolve()
        }
    }
}
