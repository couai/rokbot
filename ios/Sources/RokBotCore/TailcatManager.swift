import Foundation

// MARK: - Tailcat Native Runtime Contract & Lifecycle Manager

public struct TailcatTunnelStatus: Sendable, Codable, Equatable {
    public var listening: Bool
    public var accepted: UInt64?
    public var forwarded: UInt64?
    public var state: String
    public var path: String
    public var localURL: String?
    public var link: String?
    public var publicKey: String?
    public var error: String?

    public init(
        listening: Bool = false,
        accepted: UInt64? = nil,
        forwarded: UInt64? = nil,
        state: String = "connecting",
        path: String = "unknown",
        localURL: String? = nil,
        link: String? = nil,
        publicKey: String? = nil,
        error: String? = nil
    ) {
        self.listening = listening
        self.accepted = accepted
        self.forwarded = forwarded
        self.state = state
        self.path = path
        self.localURL = localURL
        self.link = link
        self.publicKey = publicKey
        self.error = error
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.listening = (try c.decodeIfPresent(Bool.self, forKey: .listening)) ?? false
        self.accepted = try c.decodeIfPresent(UInt64.self, forKey: .accepted)
        self.forwarded = try c.decodeIfPresent(UInt64.self, forKey: .forwarded)
        self.state = (try c.decodeIfPresent(String.self, forKey: .state)) ?? "connecting"
        self.path = (try c.decodeIfPresent(String.self, forKey: .path)) ?? "unknown"
        self.localURL = try c.decodeIfPresent(String.self, forKey: .localURL)
        self.link = try c.decodeIfPresent(String.self, forKey: .link)
        self.publicKey = try c.decodeIfPresent(String.self, forKey: .publicKey)
        self.error = try c.decodeIfPresent(String.self, forKey: .error)
    }
}

public protocol TailcatNativeRuntime: Sendable {
    var isAvailable: Bool { get }
    func generateIdentityJSON() -> String?
    func startTunnel(configJSON: String) -> (handle: Int32, status: TailcatTunnelStatus?, error: String?)
    func tunnelStatus(handle: Int32) -> TailcatTunnelStatus?
    func stopTunnel(handle: Int32)
}

public struct UnavailableTailcatRuntime: TailcatNativeRuntime {
    public init() {}
    public var isAvailable: Bool { false }
    public func generateIdentityJSON() -> String? { nil }
    public func startTunnel(configJSON: String) -> (handle: Int32, status: TailcatTunnelStatus?, error: String?) {
        (0, nil, "Tailcat runtime unavailable")
    }
    public func tunnelStatus(handle: Int32) -> TailcatTunnelStatus? { nil }
    public func stopTunnel(handle: Int32) {}
}

public enum TailcatRuntimeRegistry {
    private static let lock = NSLock()
    nonisolated(unsafe) private static var registered: any TailcatNativeRuntime = UnavailableTailcatRuntime()

    public static func register(_ runtime: any TailcatNativeRuntime) {
        lock.lock()
        registered = runtime
        lock.unlock()
    }

    public static func current() -> any TailcatNativeRuntime {
        lock.lock()
        defer { lock.unlock() }
        return registered
    }
}

public actor TailcatTunnelManager {
    public static let identitySecretAccount = "tailcat.identity.v1"

    private let runtimeOverride: (any TailcatNativeRuntime)?
    private let secrets: any SecretStore
    private var activeHandle: Int32?
    private var activeLink: String?
    private var activeLocalURL: URL?
    private var fallbackActive: Bool = false
    private var nextRecoveryAllowedAt: Date = .distantPast
    private var activationInFlight: Bool = false
    private var stopGeneration: UInt64 = 0

    public init(runtime: (any TailcatNativeRuntime)? = nil, secrets: any SecretStore = KeychainStore()) {
        self.runtimeOverride = runtime
        self.secrets = secrets
    }

    private func resolvedRuntime() -> any TailcatNativeRuntime {
        runtimeOverride ?? TailcatRuntimeRegistry.current()
    }

    public func isRuntimeAvailable() -> Bool {
        resolvedRuntime().isAvailable
    }

    public static func looksLikeTailcatInput(_ raw: String) -> Bool {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        if trimmed.lowercased().hasPrefix("tailcat://connect/") {
            return true
        }
        return isRawTailcatAddress(trimmed)
    }

    public static func normalizeLink(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if isRawTailcatAddress(trimmed) {
            return "tailcat://connect/\(trimmed)?port=8000"
        }
        guard let comps = URLComponents(string: trimmed),
              comps.scheme?.lowercased() == "tailcat",
              comps.host?.lowercased() == "connect",
              comps.user == nil,
              comps.password == nil,
              comps.fragment == nil,
              let queryItems = comps.queryItems,
              queryItems.count == 1,
              queryItems[0].name == "port",
              let portStr = queryItems[0].value,
              let port = Int(portStr),
              (1...65535).contains(port) else {
            return nil
        }
        var address = comps.path
        if address.hasPrefix("/") {
            address.removeFirst()
        }
        guard isRawTailcatAddress(address) else {
            return nil
        }
        return "tailcat://connect/\(address)?port=\(port)"
    }

    private static func isRawTailcatAddress(_ value: String) -> Bool {
        guard value.hasPrefix("tc"), value.count >= 32, value.count <= 16384 else {
            return false
        }
        return value.unicodeScalars.allSatisfy { scalar in
            (scalar.value >= 48 && scalar.value <= 57) // 0-9
                || (scalar.value >= 65 && scalar.value <= 90) // A-Z
                || (scalar.value >= 97 && scalar.value <= 122) // a-z
                || scalar == "_" || scalar == "-"
        }
    }

    public static func buildStartConfigJSON(link: String, identityJSON: String) -> String? {
        guard let normalized = normalizeLink(link),
              let idData = identityJSON.data(using: .utf8),
              let idObj = (try? JSONSerialization.jsonObject(with: idData)) as? [String: Any] else {
            return nil
        }
        let payload: [String: Any] = [
            "mode": "forward",
            "link": normalized,
            "identity": idObj,
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let str = String(data: data, encoding: .utf8) else {
            return nil
        }
        return str
    }

    private static func parseLocalLoopbackURL(_ raw: String?) -> URL? {
        guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              let comps = URLComponents(string: raw),
              comps.scheme?.lowercased() == "http",
              comps.host == "127.0.0.1",
              let port = comps.port,
              (1...65535).contains(port),
              let url = comps.url else {
            return nil
        }
        return url
    }

    private func loadOrCreateIdentityJSON(runtime: any TailcatNativeRuntime) -> String? {
        if let stored = try? secrets.loadSecret(forAccount: Self.identitySecretAccount),
           let data = stored.data(using: .utf8),
           ((try? JSONSerialization.jsonObject(with: data)) as? [String: Any]) != nil {
            return stored
        }
        guard let created = runtime.generateIdentityJSON(),
              let data = created.data(using: .utf8),
              ((try? JSONSerialization.jsonObject(with: data)) as? [String: Any]) != nil else {
            return nil
        }
        try? secrets.saveSecret(created, forAccount: Self.identitySecretAccount)
        return created
    }

    public func isFallbackActive() -> Bool {
        fallbackActive
    }

    public func currentLocalURL() -> URL? {
        activeLocalURL
    }

    public func currentLink() -> String? {
        activeLink
    }

    public func markFallbackActive(cooldownSeconds: TimeInterval = 20) {
        fallbackActive = true
        nextRecoveryAllowedAt = Date().addingTimeInterval(max(2, cooldownSeconds))
    }

    public func resetRecoveryBackoff() {
        nextRecoveryAllowedAt = .distantPast
    }

    public func shouldAttemptRecovery(hasConfiguredLink: Bool, preferTailcat: Bool) -> Bool {
        guard hasConfiguredLink, preferTailcat, isRuntimeAvailable(), !activationInFlight else {
            return false
        }
        if !fallbackActive && activeLocalURL != nil {
            return false
        }
        return Date() >= nextRecoveryAllowedAt
    }

    public func startAndProbe(
        link: String,
        timeoutSeconds: TimeInterval = 8,
        probe: @Sendable (URL) async -> Bool
    ) async throws -> (localURL: URL, status: TailcatTunnelStatus?)? {
        let entryStopGeneration = stopGeneration
        try Task.checkCancellation()

        let runtime = resolvedRuntime()
        guard runtime.isAvailable,
              let normalized = Self.normalizeLink(link) else {
            return nil
        }
        if activationInFlight {
            return nil
        }
        activationInFlight = true
        defer { activationInFlight = false }

        // Reuse healthy existing tunnel for the same link.
        if let existingURL = activeLocalURL,
           let existingHandle = activeHandle,
           activeLink == normalized {
            let status = runtime.tunnelStatus(handle: existingHandle)
            if status?.listening == true {
                let probeHealthy = await probe(existingURL)
                if stopGeneration != entryStopGeneration || Task.isCancelled {
                    throw CancellationError()
                }
                if probeHealthy {
                    fallbackActive = false
                    nextRecoveryAllowedAt = .distantPast
                    return (existingURL, status)
                }
            }
        }

        guard let identityJSON = loadOrCreateIdentityJSON(runtime: runtime),
              let configJSON = Self.buildStartConfigJSON(link: normalized, identityJSON: identityJSON) else {
            markFallbackActive(cooldownSeconds: 20)
            return nil
        }

        if stopGeneration != entryStopGeneration || Task.isCancelled {
            throw CancellationError()
        }

        let started = runtime.startTunnel(configJSON: configJSON)
        guard started.handle > 0,
              started.status?.listening == true,
              let localURL = Self.parseLocalLoopbackURL(started.status?.localURL) else {
            if started.handle > 0 {
                runtime.stopTunnel(handle: started.handle)
            }
            if stopGeneration != entryStopGeneration || Task.isCancelled {
                throw CancellationError()
            }
            markFallbackActive(cooldownSeconds: 20)
            return nil
        }

        if stopGeneration != entryStopGeneration || Task.isCancelled {
            runtime.stopTunnel(handle: started.handle)
            throw CancellationError()
        }

        let deadline = Date().addingTimeInterval(max(1.5, timeoutSeconds))
        var healthy = false
        var latestStatus = started.status
        while Date() < deadline {
            if stopGeneration != entryStopGeneration || Task.isCancelled {
                runtime.stopTunnel(handle: started.handle)
                throw CancellationError()
            }
            let probeHealthy = await probe(localURL)
            if stopGeneration != entryStopGeneration || Task.isCancelled {
                runtime.stopTunnel(handle: started.handle)
                throw CancellationError()
            }
            if probeHealthy {
                healthy = true
                latestStatus = runtime.tunnelStatus(handle: started.handle) ?? latestStatus
                break
            }
            let status = runtime.tunnelStatus(handle: started.handle)
            latestStatus = status ?? latestStatus
            if let err = status?.error, !err.isEmpty {
                break
            }
            if status?.listening == false {
                break
            }
            let remaining = deadline.timeIntervalSinceNow
            if remaining <= 0.1 { break }
            do {
                try await Task.sleep(nanoseconds: UInt64(min(0.4, remaining) * 1_000_000_000))
            } catch {
                runtime.stopTunnel(handle: started.handle)
                throw CancellationError()
            }
            if stopGeneration != entryStopGeneration || Task.isCancelled {
                runtime.stopTunnel(handle: started.handle)
                throw CancellationError()
            }
        }

        if stopGeneration != entryStopGeneration || Task.isCancelled {
            runtime.stopTunnel(handle: started.handle)
            throw CancellationError()
        }

        guard healthy else {
            runtime.stopTunnel(handle: started.handle)
            markFallbackActive(cooldownSeconds: 20)
            return nil
        }

        let previousHandle = activeHandle
        activeHandle = started.handle
        activeLink = normalized
        activeLocalURL = localURL
        fallbackActive = false
        nextRecoveryAllowedAt = .distantPast

        if let previousHandle, previousHandle != started.handle {
            runtime.stopTunnel(handle: previousHandle)
        }
        return (localURL, latestStatus)
    }

    public func stop() {
        stopGeneration &+= 1
        let runtime = resolvedRuntime()
        let old = activeHandle
        activeHandle = nil
        activeLink = nil
        activeLocalURL = nil
        fallbackActive = false
        nextRecoveryAllowedAt = .distantPast
        if let old {
            runtime.stopTunnel(handle: old)
        }
    }

    public func currentStatus() -> TailcatTunnelStatus? {
        guard let handle = activeHandle else { return nil }
        return resolvedRuntime().tunnelStatus(handle: handle)
    }

    public func routeLabel(hasConfiguredLink: Bool, preferTailcat: Bool) -> String {
        guard hasConfiguredLink, preferTailcat else { return "direct" }
        if fallbackActive { return "fallback" }
        guard let handle = activeHandle, activeLocalURL != nil else {
            return isRuntimeAvailable() ? "tailcat-connecting" : "direct"
        }
        let path = resolvedRuntime().tunnelStatus(handle: handle)?.path.lowercased() ?? "unknown"
        if path == "direct" { return "tailcat-direct" }
        if path == "relay" { return "tailcat-relay" }
        return "tailcat-connecting"
    }
}
