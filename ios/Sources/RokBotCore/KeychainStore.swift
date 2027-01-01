import Foundation
import Security

/// Secure credential store abstraction so Keychain calls can be unit-tested cleanly.
public protocol SecretStore: Sendable {
    func saveSecret(_ value: String, forAccount account: String) throws
    func loadSecret(forAccount account: String) throws -> String?
    func deleteSecret(forAccount account: String) throws
}

package struct KeychainOperations: Sendable {
    let add: @Sendable (CFDictionary, UnsafeMutablePointer<CFTypeRef?>?) -> OSStatus
    let update: @Sendable (CFDictionary, CFDictionary) -> OSStatus
    let copyMatching: @Sendable (CFDictionary, UnsafeMutablePointer<CFTypeRef?>?) -> OSStatus
    let delete: @Sendable (CFDictionary) -> OSStatus

    init(
        add: @escaping @Sendable (CFDictionary, UnsafeMutablePointer<CFTypeRef?>?) -> OSStatus,
        update: @escaping @Sendable (CFDictionary, CFDictionary) -> OSStatus = { SecItemUpdate($0, $1) },
        copyMatching: @escaping @Sendable (CFDictionary, UnsafeMutablePointer<CFTypeRef?>?) -> OSStatus,
        delete: @escaping @Sendable (CFDictionary) -> OSStatus
    ) {
        self.add = add
        self.update = update
        self.copyMatching = copyMatching
        self.delete = delete
    }

    static let system = KeychainOperations(
        add: { SecItemAdd($0, $1) },
        update: { SecItemUpdate($0, $1) },
        copyMatching: { SecItemCopyMatching($0, $1) },
        delete: { SecItemDelete($0) }
    )
}

public final class KeychainStore: SecretStore, @unchecked Sendable {
    private let service: String
    private let ops: KeychainOperations
    private let fallbackDefaults: UserDefaults

    package static var allowsPlaintextFallback: Bool {
        #if targetEnvironment(simulator)
        true
        #else
        false
        #endif
    }

    public convenience init(service: String = "dev.rokbot.app.credentials") {
        self.init(service: service, ops: .system, fallbackDefaults: .standard)
    }

    package init(
        service: String = "dev.rokbot.app.credentials",
        ops: KeychainOperations,
        fallbackDefaults: UserDefaults = .standard
    ) {
        self.service = service
        self.ops = ops
        self.fallbackDefaults = fallbackDefaults
    }

    package func fallbackKey(forAccount account: String) -> String {
        "rokbot.fallback.secret.\(service).\(account)"
    }

    public func saveSecret(_ value: String, forAccount account: String) throws {
        let data = Data(value.utf8)
        let query: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: service,
            kSecAttrAccount: account,
        ]
        var insert = query
        insert[kSecValueData] = data
        insert[kSecAttrAccessible] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly

        var status = ops.add(insert as CFDictionary, nil)
        if status == errSecDuplicateItem {
            let attributesToUpdate: [CFString: Any] = [
                kSecValueData: data,
                kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
            ]
            status = ops.update(query as CFDictionary, attributesToUpdate as CFDictionary)
        }
        #if targetEnvironment(simulator)
        if status == errSecMissingEntitlement {
            fallbackDefaults.set(value, forKey: fallbackKey(forAccount: account))
            return
        }
        #endif
        guard status == errSecSuccess else {
            throw RokBotError.validation("Keychain write failed (\(status))")
        }
        fallbackDefaults.removeObject(forKey: fallbackKey(forAccount: account))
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
        let status = ops.copyMatching(query as CFDictionary, &result)
        #if targetEnvironment(simulator)
        if status == errSecMissingEntitlement {
            return fallbackDefaults.string(forKey: fallbackKey(forAccount: account))
        }
        #endif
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
        let status = ops.delete(query as CFDictionary)
        #if targetEnvironment(simulator)
        if status == errSecMissingEntitlement {
            fallbackDefaults.removeObject(forKey: fallbackKey(forAccount: account))
            return
        }
        #endif
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw RokBotError.validation("Keychain delete failed (\(status))")
        }
        fallbackDefaults.removeObject(forKey: fallbackKey(forAccount: account))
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
