// What a domain (one project in Finder) needs to sync: kept by the app in the shared keychain (the app
// group's access group, data-protection keychain), one item per domain, read here. The app writes it
// at Add to Finder and deletes it at Remove or sign-out (desktop/src/plugins/finder.cjs).

import Foundation
import Security

public struct DomainConfig: Codable, Equatable {
    /// tavya's address, e.g. https://tavya.io
    public var server: String
    public var projectId: String
    /// A Files-only personal token of this project (POST /api/user/tokens {files: true, projectIds}).
    public var token: String
    /// This Mac's name, as conflict copies say it.
    public var device: String

    public init(server: String, projectId: String, token: String, device: String) {
        self.server = server; self.projectId = projectId; self.token = token; self.device = device
    }
}

public enum Shared {
    /// The app group the app and the extension share (Info.plist's NSExtensionFileProviderDocumentGroup).
    public static let group = "group.io.tavya.sync"
    /// The keychain items' service; each item's account is its domain's identifier.
    public static let service = "io.tavya.finder"

    public static func decode(_ data: Data) -> DomainConfig? { try? JSONDecoder().decode(DomainConfig.self, from: data) }

    /// The domain's config from the shared keychain, or nil (removed, signed out, or never set).
    public static func config(domain: String) -> DomainConfig? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: domain,
            kSecAttrAccessGroup as String: group,
            kSecUseDataProtectionKeychain as String: true,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var result: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess, let data = result as? Data else { return nil }
        return decode(data)
    }

    /// Where the engine keeps a domain's state: the app group's container (the app deletes it with the domain).
    public static func stateDirectory(domain: String) -> URL {
        let base = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)
            ?? FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        let safe = domain.map { $0.isLetter || $0.isNumber || $0 == "_" || $0 == "-" ? $0 : "_" }
        return base.appendingPathComponent("sync", isDirectory: true).appendingPathComponent(String(safe), isDirectory: true)
    }
}
