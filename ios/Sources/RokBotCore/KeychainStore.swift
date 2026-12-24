import Foundation
import Security

/// Secure credential store abstraction so Keychain calls can be unit-tested cleanly.
public protocol SecretStore: Sendable {
    func saveSecret(_ value: String, forAccount account: String) throws
    func loadSecret(forAccount account: String) throws -> String?
    func deleteSecret(forAccount account: String) throws
}

public final class KeychainStore: SecretStore, @unchecked Sendable {
    private let service: String

    public init(service: String = "dev.rokbot.app.credentials") {
        self.service = service
    }

    private func fallbackKey(forAccount account: String) -> String {
        "rokbot.fallback.secret.\(service).\(account)"
    }

    public func saveSecret(_ value: String, forAccount account: String) throws {
        let data = Data(value.utf8)
        let query: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: service,
            kSecAttrAccount: account,
        ]
        let deleteStatus = SecItemDelete(query as CFDictionary)
        if deleteStatus == errSecMissingEntitlement {
            UserDefaults.standard.set(value, forKey: fallbackKey(forAccount: account))
            return
        }

        var insert = query
        insert[kSecValueData] = data
        insert[kSecAttrAccessible] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly

        let status = SecItemAdd(insert as CFDictionary, nil)
        if status == errSecMissingEntitlement {
            UserDefaults.standard.set(value, forKey: fallbackKey(forAccount: account))
            return
        }
        guard status == errSecSuccess else {
            throw RokBotError.validation("Keychain write failed (\(status))")
        }
        UserDefaults.standard.removeObject(forKey: fallbackKey(forAccount: account))
    }

    public func loadSecret(forAccount account: String) throws -> String? {
        let query: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: service,
            kSecAttrAccount: account,
            kSecReturnData: true,
            kSecMatchLimit: kSecMatchLimitOne,
        ]
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecMissingEntitlement {
            return UserDefaults.standard.string(forKey: fallbackKey(forAccount: account))
        }
        if status == errSecItemNotFound {
            return nil
        }
        guard status == errSecSuccess, let data = result as? Data, let str = String(data: data, encoding: .utf8) else {
            throw RokBotError.validation("Keychain read failed (\(status))")
        }
        return str
    }

    public func deleteSecret(forAccount account: String) throws {
        let query: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: service,
            kSecAttrAccount: account,
        ]
        let status = SecItemDelete(query as CFDictionary)
        if status == errSecMissingEntitlement {
            UserDefaults.standard.removeObject(forKey: fallbackKey(forAccount: account))
            return
        }
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw RokBotError.validation("Keychain delete failed (\(status))")
        }
        UserDefaults.standard.removeObject(forKey: fallbackKey(forAccount: account))
    }
}

public final class InMemorySecretStore: SecretStore, @unchecked Sendable {
    private let lock = NSLock()
    private var storage: [String: String] = [:]

    public init() {}

    public func saveSecret(_ value: String, forAccount account: String) throws {
        lock.lock()
        storage[account] = value
        lock.unlock()
    }

    public func loadSecret(forAccount account: String) throws -> String? {
        lock.lock()
        defer { lock.unlock() }
        return storage[account]
    }

    public func deleteSecret(forAccount account: String) throws {
        lock.lock()
        storage.removeValue(forKey: account)
        lock.unlock()
    }
}
