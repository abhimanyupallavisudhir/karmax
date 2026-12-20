import Capacitor
import UIKit
import WebKit

/// The app's Capacitor bridge. Registers the plugins that live in this app
/// target rather than in an npm package (Main.storyboard and SceneDelegate
/// both use this class).
///
/// Each one shows one account (wiki features/apps-multi-account): its WebView
/// opens the website data store of the account in front (AccountsStore), and
/// switching account replaces the bridge (TavyaAccountsPlugin.show).
class TavyaBridgeViewController: CAPBridgeViewController {
    /// The account slot this bridge's WebView keeps its storage in.
    private lazy var slot: String = AccountDataStores.supported ? AccountsStore.shared.shown() : DeviceToken.defaultSlot
    /// Kept here: the notification router holds its handler weakly.
    private var pushFilter: AccountPushFilter?

    override func webViewConfiguration(for instanceConfiguration: InstanceConfiguration) -> WKWebViewConfiguration {
        let configuration = super.webViewConfiguration(for: instanceConfiguration)
        AccountsStore.current = slot
        // The default slot keeps WKWebsiteDataStore.default() (and Capacitor's cookie observer), as the
        // one-account app did; another account's store is its own (no observer: the shared cookie jar is one).
        if slot != DeviceToken.defaultSlot { configuration.websiteDataStore = AccountDataStores.store(for: slot) }
        return configuration
    }

    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(TavyaSignInPlugin())
        bridge?.registerPluginInstance(SpeechRecognitionPlugin())
        bridge?.registerPluginInstance(TavyaPhonePlugin())
        bridge?.registerPluginInstance(TavyaOfflineFilesPlugin())
        bridge?.registerPluginInstance(TavyaCameraBackupPlugin())
        bridge?.registerPluginInstance(TavyaAccountsPlugin())
        // Notifications for an account no longer signed in here are not shown in front (the push plugin set its handler as it loaded).
        if let router = bridge?.notificationRouter, let inner = router.pushNotificationHandler, !(inner is AccountPushFilter) {
            let filter = AccountPushFilter(inner)
            pushFilter = filter
            router.pushNotificationHandler = filter
        }
        // Data stores of accounts removed while their WebView was alive.
        TavyaAccountsPlugin.dropLeftovers(except: slot)
        // Links an App Intent made while the app was starting (or a switch of account asked to open).
        TavyaLinks.bridgeReady()
    }
}
