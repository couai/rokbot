import Foundation

// MARK: - HTTP Transport & Client (API_CONTRACT §§1-3)

public protocol HTTPTransport: Sendable {
    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse)
    func download(for request: URLRequest, to destinationURL: URL) async throws -> HTTPURLResponse
    func resetConnections()
}

public extension HTTPTransport {
    func resetConnections() {}

    func download(for request: URLRequest, to destinationURL: URL) async throws -> HTTPURLResponse {
        let (data, response) = try await data(for: request)
        if (200...299).contains(response.statusCode) {
            let dir = destinationURL.deletingLastPathComponent()
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            try data.write(to: destinationURL, options: .atomic)
        }
        return response
    }
}

public final class RedirectSanitizingSessionDelegate: NSObject, URLSessionTaskDelegate, Sendable {
    public static let shared = RedirectSanitizingSessionDelegate()

    private nonisolated static func normalizedHost(_ rawHost: String?) -> String? {
        guard var host = rawHost?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              !host.isEmpty else {
            return nil
        }
        if host.hasPrefix("[") && host.hasSuffix("]") && host.count >= 2 {
            host = String(host.dropFirst().dropLast())
        }
        if let zoneIdx = host.firstIndex(of: "%") {
            host = String(host[..<zoneIdx])
        }
        while host.hasSuffix(".") {
            host.removeLast()
        }
        return host.isEmpty ? nil : host
    }

    private nonisolated static func isLoopbackIPv4(_ addr: in_addr) -> Bool {
        let octets = withUnsafeBytes(of: addr.s_addr) { Array($0) }
        return octets.count == 4 && octets[0] == 127
    }

    private nonisolated static func isLinkLocalIPv4(_ addr: in_addr) -> Bool {
        let octets = withUnsafeBytes(of: addr.s_addr) { Array($0) }
        return octets.count == 4 && octets[0] == 169 && octets[1] == 254
    }

    private nonisolated static func isPrivateOrReservedIPv4(_ addr: in_addr) -> Bool {
        let octets = withUnsafeBytes(of: addr.s_addr) { Array($0) }
        guard octets.count == 4 else { return false }
        let b0 = octets[0]
        let b1 = octets[1]
        if b0 == 0 || b0 == 10 { return true }
        if b0 == 100 && b1 >= 64 && b1 <= 127 { return true }
        if b0 == 172 && b1 >= 16 && b1 <= 31 { return true }
        if b0 == 192 && b1 == 168 { return true }
        if b0 >= 224 { return true }
        return false
    }

    private nonisolated static func parseIPv4(_ host: String) -> in_addr? {
        var addr = in_addr()
        guard inet_pton(AF_INET, host, &addr) == 1 || inet_aton(host, &addr) != 0 else { return nil }
        return addr
    }

    private nonisolated static func parseIPv6(_ host: String) -> in6_addr? {
        var addr = in6_addr()
        guard inet_pton(AF_INET6, host, &addr) == 1 else { return nil }
        return addr
    }

    private nonisolated static func isIPv4Mapped(_ bytes: [UInt8]) -> in_addr? {
        guard bytes.count == 16 else { return nil }
        let isMapped = bytes[0..<10].allSatisfy({ $0 == 0 }) && bytes[10] == 0xff && bytes[11] == 0xff
        let isCompatible = bytes[0..<12].allSatisfy({ $0 == 0 })
        guard isMapped || isCompatible else {
            return nil
        }
        var v4 = in_addr()
        withUnsafeMutableBytes(of: &v4.s_addr) { dst in
            dst[0] = bytes[12]
            dst[1] = bytes[13]
            dst[2] = bytes[14]
            dst[3] = bytes[15]
        }
        return v4
    }

    public nonisolated static func isLoopbackHost(_ rawHost: String?) -> Bool {
        guard let host = normalizedHost(rawHost) else { return false }
        if host == "localhost" || host.hasSuffix(".localhost") {
            return true
        }
        if let v4 = parseIPv4(host) {
            return isLoopbackIPv4(v4)
        }
        if let v6 = parseIPv6(host) {
            let bytes = withUnsafeBytes(of: v6) { Array($0) }
            guard bytes.count == 16 else { return false }
            if bytes[0..<15].allSatisfy({ $0 == 0 }) && bytes[15] == 1 {
                return true
            }
            if let mapped = isIPv4Mapped(bytes) {
                return isLoopbackIPv4(mapped)
            }
        }
        return false
    }

    public nonisolated static func isLinkLocalOrMetadataHost(_ rawHost: String?) -> Bool {
        guard let host = normalizedHost(rawHost) else { return false }
        if let v4 = parseIPv4(host) {
            return isLinkLocalIPv4(v4)
        }
        if let v6 = parseIPv6(host) {
            let bytes = withUnsafeBytes(of: v6) { Array($0) }
            guard bytes.count == 16 else { return false }
            if bytes[0] == 0xfe && (bytes[1] & 0xc0) == 0x80 {
                return true
            }
            if let mapped = isIPv4Mapped(bytes) {
                return isLinkLocalIPv4(mapped)
            }
        }
        return false
    }

    public nonisolated static func isPrivateOrReservedNetworkHost(_ rawHost: String?) -> Bool {
        guard let host = normalizedHost(rawHost) else { return false }
        if host.hasSuffix(".local")
            || host.hasSuffix(".internal")
            || host.hasSuffix(".lan")
            || host.hasSuffix(".home.arpa") {
            return true
        }
        if let v4 = parseIPv4(host) {
            return isPrivateOrReservedIPv4(v4)
        }
        if let v6 = parseIPv6(host) {
            let bytes = withUnsafeBytes(of: v6) { Array($0) }
            guard bytes.count == 16 else { return false }
            // Unspecified ::
            if bytes.allSatisfy({ $0 == 0 }) {
                return true
            }
            // ULA fc00::/7
            if (bytes[0] & 0xfe) == 0xfc {
                return true
            }
            // Multicast ff00::/8
            if bytes[0] == 0xff {
                return true
            }
            if let mapped = isIPv4Mapped(bytes) {
                return isPrivateOrReservedIPv4(mapped)
            }
        }
        return false
    }

    public static func sanitizedRedirectRequest(
        for task: URLSessionTask,
        response: HTTPURLResponse,
        newRequest request: URLRequest
    ) -> URLRequest? {
        guard let toURL = request.url,
              let toScheme = toURL.scheme?.lowercased(),
              (toScheme == "http" || toScheme == "https"),
              let toHost = toURL.host, !toHost.isEmpty else {
            return nil
        }
        let fromURL = task.currentRequest?.url ?? response.url ?? task.originalRequest?.url
        if let fromURL, RokBotHTTPClient.urlsMatchOrigin(fromURL, toURL) {
            return request
        }
        if let fromURL,
           fromURL.scheme?.lowercased() == "https",
           toScheme == "http" {
            return nil
        }
        let fromIsLoopback = fromURL.map { isLoopbackHost($0.host) } ?? false
        let fromIsLinkLocal = fromURL.map { isLinkLocalOrMetadataHost($0.host) } ?? false
        let fromIsPrivateOrReserved = fromURL.map {
            isLoopbackHost($0.host) || isLinkLocalOrMetadataHost($0.host) || isPrivateOrReservedNetworkHost($0.host)
        } ?? false
        if isLoopbackHost(toHost) && !fromIsLoopback {
            return nil
        }
        if isLinkLocalOrMetadataHost(toHost) && !fromIsLinkLocal {
            return nil
        }
        if isPrivateOrReservedNetworkHost(toHost) && !fromIsPrivateOrReserved {
            return nil
        }
        var sanitized = request
        RokBotHTTPClient.stripSensitiveAuthHeaders(from: &sanitized)
        return sanitized
    }

    public func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(Self.sanitizedRedirectRequest(for: task, response: response, newRequest: request))
    }
}

public final class URLSessionTransport: HTTPTransport, @unchecked Sendable {
    private let lock = NSLock()
    private let ownsSession: Bool
    private let sessionConfiguration: URLSessionConfiguration?
    private let redirectDelegate = RedirectSanitizingSessionDelegate()
    private var session: URLSession

    private static func makeDefaultSession(
        configuration: URLSessionConfiguration? = nil,
        delegate: URLSessionDelegate
    ) -> URLSession {
        let cfg: URLSessionConfiguration
        if let configuration {
            cfg = configuration
        } else {
            cfg = URLSessionConfiguration.default
            cfg.httpMaximumConnectionsPerHost = 12
            cfg.timeoutIntervalForRequest = 10
            cfg.timeoutIntervalForResource = 60
            cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
            cfg.httpShouldSetCookies = false
            cfg.httpCookieAcceptPolicy = .never
            cfg.waitsForConnectivity = false
        }
        return URLSession(configuration: cfg, delegate: delegate, delegateQueue: nil)
    }

    public init(session: URLSession? = nil) {
        if let session {
            self.session = session
            self.ownsSession = false
            self.sessionConfiguration = nil
        } else {
            self.sessionConfiguration = nil
            self.session = Self.makeDefaultSession(delegate: redirectDelegate)
            self.ownsSession = true
        }
    }

    public init(configuration: URLSessionConfiguration) {
        self.sessionConfiguration = configuration
        self.session = Self.makeDefaultSession(configuration: configuration, delegate: redirectDelegate)
        self.ownsSession = true
    }

    deinit {
        if ownsSession {
            session.finishTasksAndInvalidate()
        }
    }

    private func currentSession() -> URLSession {
        lock.lock()
        defer { lock.unlock() }
        return session
    }

    public func resetConnections() {
        guard ownsSession else { return }
        let old: URLSession
        lock.lock()
        old = session
        session = Self.makeDefaultSession(configuration: sessionConfiguration, delegate: redirectDelegate)
        lock.unlock()
        old.invalidateAndCancel()
    }

    public func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let activeSession = currentSession()
        let taskDelegate: (any URLSessionTaskDelegate)? = activeSession.delegate == nil ? redirectDelegate : nil
        let (data, response) = try await activeSession.data(for: request, delegate: taskDelegate)
        guard let http = response as? HTTPURLResponse else {
            throw RokBotError.invalidResponse("Non-HTTP response")
        }
        return (data, http)
    }

    public func download(for request: URLRequest, to destinationURL: URL) async throws -> HTTPURLResponse {
        let activeSession = currentSession()
        let taskDelegate: (any URLSessionTaskDelegate)? = activeSession.delegate == nil ? redirectDelegate : nil
        let (tempURL, response) = try await activeSession.download(for: request, delegate: taskDelegate)
        guard let http = response as? HTTPURLResponse else {
            try? FileManager.default.removeItem(at: tempURL)
            throw RokBotError.invalidResponse("Non-HTTP response")
        }
        guard (200...299).contains(http.statusCode) else {
            try? FileManager.default.removeItem(at: tempURL)
            return http
        }
        let fm = FileManager.default
        let dir = destinationURL.deletingLastPathComponent()
        do {
            try fm.createDirectory(at: dir, withIntermediateDirectories: true)
            if fm.fileExists(atPath: destinationURL.path) {
                try? fm.removeItem(at: destinationURL)
            }
            try fm.moveItem(at: tempURL, to: destinationURL)
        } catch {
            try? fm.removeItem(at: tempURL)
            throw error
        }
        return http
    }
}

public struct HealthStatus: Sendable, Equatable {
    public var ok: Bool
    public var initialized: Bool
    public var route: String? // "direct" | "relay"
}

public struct ConnectStatus: Sendable, Equatable {
    public var deviceId: String
    public var deviceName: String
    public var platform: String
    public var connected: Bool
    public var needsModel: Bool
    public var brand: String
    public var lastSeenAt: Double
    public var tailcat: TailcatClientSummary?

    public init(
        deviceId: String,
        deviceName: String,
        platform: String,
        connected: Bool,
        needsModel: Bool,
        brand: String,
        lastSeenAt: Double,
        tailcat: TailcatClientSummary? = nil
    ) {
        self.deviceId = deviceId
        self.deviceName = deviceName
        self.platform = platform
        self.connected = connected
        self.needsModel = needsModel
        self.brand = brand
        self.lastSeenAt = lastSeenAt
        self.tailcat = tailcat
    }
}

public struct TranscriptPage: Sendable {
    public var entries: [TranscriptEntry]
    public var nextBeforeSeq: Double?
    public var threadCounts: [String: Int]
    public var windowReachesBoundary: Bool

    public init(
        entries: [TranscriptEntry],
        nextBeforeSeq: Double? = nil,
        threadCounts: [String: Int] = [:],
        windowReachesBoundary: Bool? = nil
    ) {
        self.entries = entries
        self.nextBeforeSeq = nextBeforeSeq
        self.threadCounts = threadCounts
        self.windowReachesBoundary = windowReachesBoundary ?? (nextBeforeSeq == nil)
    }
}

public actor RokBotHTTPClient {
    public static let defaultChunkSize = 512 * 1024 // 512 KiB (API_CONTRACT §2.3)
    public static let maxStandardUploadBytes = 25 * 1024 * 1024
    public static let maxVideoUploadBytes = 200 * 1024 * 1024
    public static let videoExtensions: Set<String> = ["mp4", "mov", "webm", "mkv", "avi", "m4v", "mpeg", "mpg", "ogv"]

    private let transport: any HTTPTransport
    private var baseURL: URL?
    private var directBaseURL: URL?
    private var tailcatBaseURL: URL?
    private var token: String?
    private var adminPassword: String?
    private var attachmentStreamSupportByOrigin: [String: Bool] = [:]
    private var binaryUploadSupportByOrigin: [String: Bool] = [:]
    private let hostCacheKeyLock = NSLock()
    nonisolated(unsafe) private var cachedHostKey: String = "default"
    private let streamSessionLock = NSLock()
    nonisolated(unsafe) private var streamSession: URLSession?
    var streamSessionFactoryForTesting: (@Sendable () -> URLSession)? = nil
    var externalAttachmentSessionForTesting: URLSession? = nil
    var maxWorkbenchSSEBufferBytesForTesting: Int? = nil
    var uploadRetryDelaysNsForTesting: [UInt64]? = nil
    public private(set) var lastRouteHeader: String?
    private var onUnauthorized: (@Sendable () async -> Void)?
    private var onTailcatFallback: (@Sendable () async -> Void)?

    public init(baseURL: URL? = nil, token: String? = nil, transport: any HTTPTransport = URLSessionTransport()) {
        self.baseURL = baseURL
        self.directBaseURL = baseURL
        self.token = token
        self.transport = transport
        self.cachedHostKey = Self.hostCacheKey(for: baseURL)
    }

    deinit {
        takeStreamSession()?.finishTasksAndInvalidate()
    }

    public func configure(baseURL: URL?, token: String?) {
        self.directBaseURL = baseURL
        self.tailcatBaseURL = nil
        self.baseURL = baseURL
        self.token = token
        syncCachedHostKey()
    }

    public func configureDualPath(directBaseURL: URL?, tailcatBaseURL: URL?, token: String?) {
        self.directBaseURL = directBaseURL
        self.tailcatBaseURL = tailcatBaseURL
        self.baseURL = tailcatBaseURL ?? directBaseURL
        self.token = token
        syncCachedHostKey()
    }

    public func setTailcatBaseURL(_ url: URL?) {
        self.tailcatBaseURL = url
        self.baseURL = url ?? directBaseURL
        syncCachedHostKey()
    }

    func setUploadRetryDelaysForTesting(_ delaysNs: [UInt64]?) {
        self.uploadRetryDelaysNsForTesting = delaysNs
    }

    func setStreamSessionFactoryForTesting(_ factory: (@Sendable () -> URLSession)?) {
        self.streamSessionFactoryForTesting = factory
        resetStreamSession()
    }

    func setExternalAttachmentSessionForTesting(_ session: URLSession?) {
        self.externalAttachmentSessionForTesting = session
    }

    func setMaxWorkbenchSSEBufferBytesForTesting(_ bytes: Int?) {
        self.maxWorkbenchSSEBufferBytesForTesting = bytes
    }

    public func setTailcatFailureHandler(_ handler: (@Sendable () async -> Void)?) {
        self.onTailcatFallback = handler
    }

    public func setAdminPassword(_ password: String?) {
        self.adminPassword = password
    }

    public func setUnauthorizedHandler(_ handler: @escaping @Sendable () async -> Void) {
        self.onUnauthorized = handler
    }

    public func currentBaseURL() -> URL? { baseURL }
    public func currentDirectBaseURL() -> URL? { directBaseURL }
    public func currentTailcatBaseURL() -> URL? { tailcatBaseURL }
    public func isUsingTailcat() -> Bool { tailcatBaseURL != nil && baseURL == tailcatBaseURL }
    public func currentToken() -> String? { token }

    /// Compares two HTTP(S) URLs by lowercased `(scheme, host, effectivePort)` and rejects embedded userinfo.
    public nonisolated static func urlsMatchOrigin(_ lhs: URL, _ rhs: URL) -> Bool {
        guard let lScheme = lhs.scheme?.lowercased(),
              let rScheme = rhs.scheme?.lowercased(),
              (lScheme == "http" || lScheme == "https"),
              lScheme == rScheme,
              let lHost = lhs.host?.lowercased(), !lHost.isEmpty,
              let rHost = rhs.host?.lowercased(), !rHost.isEmpty,
              lHost == rHost,
              lhs.user == nil, lhs.password == nil,
              rhs.user == nil, rhs.password == nil else {
            return false
        }
        return effectivePort(for: lhs, scheme: lScheme) == effectivePort(for: rhs, scheme: rScheme)
    }

    /// Compares two HTTP(S) or WS(S) URLs by normalized `(scheme, host, effectivePort)` without
    /// allowing `ws`/`http` to match `wss`/`https`, and rejects embedded userinfo.
    public nonisolated static func urlsMatchWebSocketOrigin(_ lhs: URL, _ rhs: URL) -> Bool {
        func normalizedSchemeAndPort(_ url: URL) -> (scheme: String, port: Int)? {
            guard let raw = url.scheme?.lowercased(),
                  url.user == nil, url.password == nil else {
                return nil
            }
            switch raw {
            case "http", "ws":
                return ("http", url.port ?? 80)
            case "https", "wss":
                return ("https", url.port ?? 443)
            default:
                return nil
            }
        }
        guard let l = normalizedSchemeAndPort(lhs),
              let r = normalizedSchemeAndPort(rhs),
              l.scheme == r.scheme,
              l.port == r.port,
              let lHost = lhs.host?.lowercased(), !lHost.isEmpty,
              let rHost = rhs.host?.lowercased(), !rHost.isEmpty,
              lHost == rHost else {
            return false
        }
        return true
    }

    private nonisolated static func effectivePort(for url: URL, scheme: String) -> Int? {
        if let port = url.port { return port }
        switch scheme {
        case "http": return 80
        case "https": return 443
        default: return nil
        }
    }

    /// Removes sensitive paired-host auth/session headers (`Authorization`, `x-rokbot-admin-password`, `Cookie`, `Cookie2`) case-insensitively.
    public nonisolated static func stripSensitiveAuthHeaders(from request: inout URLRequest) {
        guard let fields = request.allHTTPHeaderFields, !fields.isEmpty else { return }
        for key in fields.keys {
            let lower = key.lowercased()
            if lower == "authorization"
                || lower == "x-rokbot-admin-password"
                || lower == "cookie"
                || lower == "cookie2" {
                request.setValue(nil, forHTTPHeaderField: key)
            }
        }
    }

    /// Returns deduplicated paired Host origin URLs across active, direct, and Tailcat paths.
    public func currentPairedOrigins() -> [URL] {
        var origins: [URL] = []
        for candidate in [baseURL, directBaseURL, tailcatBaseURL].compactMap({ $0 }) {
            if !origins.contains(where: { Self.urlsMatchOrigin($0, candidate) }) {
                origins.append(candidate)
            }
        }
        return origins
    }

    /// Actor-isolated helper returning deduplicated paired Host origin URLs for WebView origin pinning.
    public func pairedOriginURLs() async -> [URL] {
        currentPairedOrigins()
    }

    /// Returns `true` only when `url` matches one of the configured paired Host origins (`baseURL`, `directBaseURL`, `tailcatBaseURL`).
    public func isPairedHostURL(_ url: URL) -> Bool {
        let origins = [baseURL, directBaseURL, tailcatBaseURL].compactMap { $0 }
        return origins.contains { Self.urlsMatchOrigin(url, $0) }
    }

    /// Shared alias matching `isPairedHostURL(_:)` for origin-pinning call sites.
    public func isPairedOriginURL(_ url: URL) -> Bool {
        isPairedHostURL(url)
    }

    /// Synchronous origin check against a pre-fetched list of paired Host origin URLs.
    public nonisolated static func isPairedOriginURL(_ url: URL, pairedOrigins: [URL]) -> Bool {
        pairedOrigins.contains { urlsMatchOrigin(url, $0) }
    }

    /// Checks whether a WKWebView navigation to `url` is allowed against the paired Host origins
    /// (allowing `about:blank` and denying any external or mismatched origin even when `pairedOrigins` is empty).
    public nonisolated static func isAllowedWebViewNavigation(url: URL?, pairedOrigins: [URL]) -> Bool {
        if pairedOrigins.isEmpty {
            return WebViewURLPolicy.isAllowedNavigation(url: url, pairedOrigin: nil)
        }
        return pairedOrigins.contains { WebViewURLPolicy.isAllowedNavigation(url: url, pairedOrigin: $0) }
    }

    /// Resolves a relative path or absolute URL only when it targets one of `pairedOrigins`.
    public nonisolated static func resolvePairedHostURL(
        _ rawPathOrURL: String,
        pairedOrigins: [URL],
        relativeTo base: URL? = nil
    ) -> URL? {
        let effectiveBase = base ?? pairedOrigins.first
        guard let resolved = resolveHTTPURL(rawPathOrURL, relativeTo: effectiveBase),
              isPairedOriginURL(resolved, pairedOrigins: pairedOrigins) else {
            return nil
        }
        return resolved
    }

    /// Actor-isolated convenience wrapper for resolving a paired-Host-only URL.
    public func resolvePairedOriginURL(pathOrUrl: String) -> URL? {
        Self.resolvePairedHostURL(pathOrUrl, pairedOrigins: currentPairedOrigins(), relativeTo: baseURL)
    }

    /// Returns `true` only when `url` matches one of `pairedOrigins` AND its standardized path is
    /// `/plugins/agy-remote`, `/plugins/coding-workbench`, or a subpath under either prefix.
    public nonisolated static func shouldUsePersistentPluginDataStore(url: URL, pairedOrigins: [URL]) -> Bool {
        guard isPairedOriginURL(url, pairedOrigins: pairedOrigins) else {
            return false
        }
        let normalizedPath = url.standardized.path
        return normalizedPath == "/plugins/agy-remote"
            || normalizedPath.hasPrefix("/plugins/agy-remote/")
            || normalizedPath == "/plugins/coding-workbench"
            || normalizedPath.hasPrefix("/plugins/coding-workbench/")
    }

    /// Resolves a VNC path or URL against `baseURL`/`pairedOrigins` while enforcing origin pinning,
    /// preserving `%2F`/`%3F`/`%3D`/`%26` percent encoding, and enforcing required VNC query flags.
    public nonisolated static func resolveVncURL(
        baseURL: URL?,
        pairedOrigins: [URL]? = nil,
        path: String,
        viewOnly: Bool = true
    ) -> URL? {
        let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              !trimmed.hasPrefix("//"),
              !trimmed.hasPrefix("\\\\") else {
            return nil
        }

        var effectiveOrigins: [URL] = []
        for candidate in (pairedOrigins ?? []) + [baseURL].compactMap({ $0 }) {
            if !effectiveOrigins.contains(where: { urlsMatchOrigin($0, candidate) }) {
                effectiveOrigins.append(candidate)
            }
        }
        guard !effectiveOrigins.isEmpty else { return nil }

        let resolved: URL?
        if let direct = URL(string: trimmed), let scheme = direct.scheme {
            let lowerScheme = scheme.lowercased()
            guard lowerScheme == "http" || lowerScheme == "https" else {
                return nil
            }
            resolved = direct
        } else {
            if let comps = URLComponents(string: trimmed), (comps.scheme != nil || comps.host != nil) {
                return nil
            }
            guard let anchorBase = baseURL ?? effectiveOrigins.first else {
                return nil
            }
            let normalized = trimmed.hasPrefix("/") ? trimmed : "/" + trimmed
            resolved = URL(string: normalized, relativeTo: anchorBase)?.absoluteURL
        }

        guard let url = resolved,
              isAllowedWebViewNavigation(url: url, pairedOrigins: effectiveOrigins),
              url.scheme?.lowercased() == "http" || url.scheme?.lowercased() == "https" else {
            return nil
        }

        let raw = url.absoluteString
        let isHttp = url.scheme?.lowercased() == "http"

        let fragParts = raw.split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false)
        let beforeFrag = String(fragParts[0])
        let fragment = fragParts.count > 1 ? "#" + String(fragParts[1]) : ""

        let queryParts = beforeFrag.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
        let basePart = String(queryParts[0])
        let rawQuery = queryParts.count > 1 ? String(queryParts[1]) : ""

        var keptParams: [String] = []
        if !rawQuery.isEmpty {
            for partSub in rawQuery.split(separator: "&", omittingEmptySubsequences: true) {
                let part = String(partSub)
                let eqIdx = part.firstIndex(of: "=")
                let key = eqIdx.map { String(part[..<$0]) } ?? part
                if key == "autoconnect" || key == "reconnect" || key == "resize" || key == "view_only" {
                    continue
                }
                if isHttp, key == "encrypt", let eqIdx {
                    let val = String(part[part.index(after: eqIdx)...]).lowercased()
                    if val == "1" || val == "true" {
                        keptParams.append("encrypt=0")
                        continue
                    }
                }
                keptParams.append(part)
            }
        }

        keptParams.append("autoconnect=true")
        keptParams.append("reconnect=true")
        keptParams.append("resize=scale")
        keptParams.append("view_only=\(viewOnly ? "true" : "false")")

        let rebuilt = basePart + "?" + keptParams.joined(separator: "&") + fragment
        guard let finalURL = URL(string: rebuilt) ?? Optional(url),
              isAllowedWebViewNavigation(url: finalURL, pairedOrigins: effectiveOrigins) else {
            return nil
        }
        return finalURL
    }

    private func authHeadersIfPaired(for url: URL) -> [String: String] {
        guard isPairedHostURL(url), let token, !token.isEmpty else { return [:] }
        return ["Authorization": "Bearer \(token)"]
    }

    public func probeHealth(baseURL: URL, timeout: TimeInterval = 4) async -> Bool {
        guard let req = try? buildRequest(base: baseURL, method: "GET", path: "/healthz", requiresAuth: false, timeout: timeout) else {
            return false
        }
        if let (_, resp) = try? await transport.data(for: req) {
            if (200...299).contains(resp.statusCode) { return true }
            if resp.statusCode == 404,
               let fallbackReq = try? buildRequest(base: baseURL, method: "GET", path: "/health", requiresAuth: false, timeout: timeout),
               let (_, fbResp) = try? await transport.data(for: fallbackReq) {
                return (200...299).contains(fbResp.statusCode)
            }
        }
        return false
    }

    public nonisolated static func hostCacheKey(for base: URL?) -> String {
        guard let base else { return "default" }
        let host = (base.host ?? "").lowercased()
        if host.isEmpty { return "default" }
        if host == "127.0.0.1" || host == "localhost" || host == "::1" {
            // Stable across ephemeral local Tailcat loopback port changes.
            return "tailcat-local"
        }
        let scheme = (base.scheme ?? "https").lowercased()
        return "\(scheme)://\(host)\(base.port.map { ":\($0)" } ?? "")"
    }

    private func syncCachedHostKey() {
        let next = Self.hostCacheKey(for: baseURL)
        hostCacheKeyLock.lock()
        cachedHostKey = next
        hostCacheKeyLock.unlock()
    }

    /// Port-independent host cache key so Tailcat dynamic loopback ports never invalidate cached media.
    public func currentHostCacheKey() -> String {
        Self.hostCacheKey(for: baseURL)
    }

    public nonisolated func currentHostCacheKeySync() -> String {
        hostCacheKeyLock.lock()
        defer { hostCacheKeyLock.unlock() }
        return cachedHostKey
    }

    private nonisolated func takeStreamSession() -> URLSession? {
        streamSessionLock.lock()
        defer { streamSessionLock.unlock() }
        let existing = streamSession
        streamSession = nil
        return existing
    }

    private nonisolated func resetStreamSession() {
        takeStreamSession()?.invalidateAndCancel()
    }

    private func currentOrCreateStreamSession() -> URLSession {
        let factory = streamSessionFactoryForTesting
        streamSessionLock.lock()
        defer { streamSessionLock.unlock() }
        if let existing = streamSession {
            return existing
        }
        let created: URLSession
        if let factory {
            created = factory()
        } else {
            let cfg = URLSessionConfiguration.default
            cfg.timeoutIntervalForRequest = 3600
            cfg.timeoutIntervalForResource = 0
            cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
            cfg.httpShouldSetCookies = false
            cfg.httpCookieAcceptPolicy = .never
            cfg.waitsForConnectivity = false
            created = URLSession(
                configuration: cfg,
                delegate: RedirectSanitizingSessionDelegate.shared,
                delegateQueue: nil
            )
        }
        streamSession = created
        return created
    }

    private func triggerUnauthorized() async {
        await onUnauthorized?()
    }

    nonisolated public func resetConnectionsSync() {
        transport.resetConnections()
        resetStreamSession()
    }

    public func resetConnectionsForForegroundResume() {
        transport.resetConnections()
        resetStreamSession()
    }

    /// Low-level request helper for network diagnostics. Never triggers unauthorized auto-signout hooks.
    public func diagnosticRawRequest(
        method: String,
        path: String,
        body: Data? = nil,
        contentType: String? = nil,
        timeout: TimeInterval = 5,
        requiresAuth: Bool = true
    ) async throws -> (Data, HTTPURLResponse) {
        var req = try buildRequest(
            method: method,
            path: path,
            body: body,
            requiresAuth: requiresAuth && (token?.isEmpty == false),
            timeout: timeout
        )
        if let contentType {
            req.setValue(contentType, forHTTPHeaderField: "Content-Type")
        }
        return try await transport.data(for: req)
    }

    // MARK: - Connection & Pairing (§1)

    public func checkHealth(hostURL: URL) async throws -> HealthStatus {
        let req = try buildRequest(base: hostURL, method: "GET", path: "/health", requiresAuth: false)
        let (data, http) = try await execute(req, suppressUnauthorizedHook: true)
        let json = try JSONValue.decode(data)
        let route = http.value(forHTTPHeaderField: "X-RokBot-Route")?.lowercased()
        if let route { lastRouteHeader = route }
        return HealthStatus(
            ok: json["ok"]?.bool ?? false,
            initialized: json["initialized"]?.bool ?? true,
            route: route
        )
    }

    public func login(hostURL: URL, request: PairRequest) async throws -> PairResponse {
        let body = try JSONEncoder().encode(request)
        let req = try buildRequest(base: hostURL, method: "POST", path: "/connect/login", body: body, requiresAuth: false)
        let data: Data
        do {
            (data, _) = try await execute(req, suppressUnauthorizedHook: true)
        } catch let err as RokBotError where err.statusCode == 404 {
            let fallbackReq = try buildRequest(base: hostURL, method: "POST", path: "/connect/pair", body: body, requiresAuth: false)
            (data, _) = try await execute(fallbackReq, suppressUnauthorizedHook: true)
        }
        return try JSONDecoder().decode(PairResponse.self, from: data)
    }

    public func pair(hostURL: URL, request: PairRequest) async throws -> PairResponse {
        try await login(hostURL: hostURL, request: request)
    }

    public func getConnectStatus() async throws -> ConnectStatus {
        let json = try await getJSON("/connect/status", timeout: 8, retryOnceOnTransportReset: true)
        var tailcatSummary: TailcatClientSummary?
        if let tc = json["tailcat"], case .object = tc {
            tailcatSummary = TailcatClientSummary(
                enabled: tc["enabled"]?.bool ?? false,
                link: tc["link"]?.text,
                state: tc["state"]?.text,
                external: tc["external"]?.bool
            )
        }
        return ConnectStatus(
            deviceId: json["deviceId"]?.string ?? "",
            deviceName: json["deviceName"]?.string ?? "",
            platform: json["platform"]?.string ?? "ios",
            connected: json["connected"]?.bool ?? true,
            needsModel: json["needsModel"]?.bool ?? false,
            brand: json["brand"]?.string ?? "RokBot",
            lastSeenAt: json["lastSeenAt"]?.double ?? 0,
            tailcat: tailcatSummary
        )
    }

    // MARK: - Gateway RPC: POST /api/<method> (§2)

    @discardableResult
    public func rpc(
        _ method: String,
        args: JSONValue = .object([:]),
        timeout: TimeInterval = 30,
        retryOnceOnTransportReset: Bool = false
    ) async throws -> JSONValue {
        let data = try args.encoded()
        let req = try buildRequest(method: "POST", path: "/api/\(method)", body: data, timeout: timeout)
        let (respData, _) = try await execute(req, retryOnceOnTransportReset: retryOnceOnTransportReset)
        return try JSONValue.decode(respData)
    }

    // MARK: - Roster & Agents

    public func listAgents() async throws -> [AgentSummary] {
        let json = try await rpc("listAgents", timeout: 8, retryOnceOnTransportReset: true)
        if let arr = json.array {
            return arr.compactMap(AgentSummary.init(json:))
        }
        if let arr = json["agents"]?.array {
            return arr.compactMap(AgentSummary.init(json:))
        }
        return []
    }

    public func getAgent(id: String) async throws -> AgentSummary? {
        let json = try await rpc("getAgent", args: .object(["id": .string(id)]))
        return AgentSummary(json: json)
    }

    public func getSessionProjection(agentId: String) async -> SessionProjection? {
        do {
            let json = try await rpc("getSessionProjection", args: .object(["agentId": .string(agentId)]), timeout: 10)
            return SessionProjection(json: json)
        } catch {
            return nil
        }
    }

    @discardableResult
    public func resolvePlanMode(agentId: String, decision: String, feedback: String = "") async -> Bool {
        var args: [String: JSONValue] = [
            "agentId": .string(agentId),
            "decision": .string(decision),
        ]
        if !feedback.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            args["feedback"] = .string(feedback)
        }
        do {
            _ = try await rpc("resolvePlanMode", args: .object(args), timeout: 12)
            return true
        } catch {
            return false
        }
    }

    @discardableResult
    public func controlAgentGoal(agentId: String, action: String) async -> Bool {
        do {
            _ = try await rpc("controlAgentGoal", args: .object([
                "agentId": .string(agentId),
                "action": .string(action),
            ]), timeout: 12)
            return true
        } catch {
            return false
        }
    }

    public func createAgent(name: String, title: String? = nil, description: String? = nil,
                            instructions: String? = nil,
                            avatarShape: String? = nil, avatarColor: String? = nil,
                            avatarStyle: String? = nil) async throws -> AgentSummary {
        var payload: [String: JSONValue] = [
            "name": .string(name),
            "title": .string(title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""),
            "description": .string(description?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""),
        ]
        if let avatarShape, !avatarShape.isEmpty { payload["avatarShape"] = .string(avatarShape) }
        if let avatarColor, !avatarColor.isEmpty { payload["avatarColor"] = .string(avatarColor) }
        if let avatarStyle, !avatarStyle.isEmpty { payload["avatarStyle"] = .string(avatarStyle) }
        if let instructions, !instructions.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            payload["instructions"] = .string(instructions)
        }
        let json = try await rpc("createAgent", args: .object(payload))
        guard let agent = AgentSummary(json: json["agent"] ?? json) else {
            throw RokBotError.invalidResponse("Missing agent in createAgent response")
        }
        return agent
    }

    public func listBotTemplates() async throws -> [BotPersonaTemplate] {
        let json = try await getJSON("/local/templates")
        let arr = json["templates"]?.array ?? json.array ?? []
        return arr.compactMap(BotPersonaTemplate.init(json:))
    }

    public func createAgentFromTemplate(
        templateId: String,
        name: String? = nil,
        title: String? = nil,
        instructions: String? = nil,
        avatarShape: String? = nil,
        avatarColor: String? = nil,
        avatarStyle: String? = nil
    ) async throws -> AgentSummary {
        var payload: [String: JSONValue] = ["templateId": .string(templateId)]
        if let name, !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            payload["name"] = .string(name)
        }
        if let title, !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            payload["title"] = .string(title)
        }
        if let instructions, !instructions.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            payload["instructions"] = .string(instructions)
        }
        if let avatarShape, !avatarShape.isEmpty { payload["avatarShape"] = .string(avatarShape) }
        if let avatarColor, !avatarColor.isEmpty { payload["avatarColor"] = .string(avatarColor) }
        if let avatarStyle, !avatarStyle.isEmpty { payload["avatarStyle"] = .string(avatarStyle) }
        let json = try await rpc("createAgentFromTemplate", args: .object(payload))
        guard let agent = AgentSummary(json: json["agent"] ?? json) else {
            throw RokBotError.invalidResponse("Missing agent in createAgentFromTemplate response")
        }
        return agent
    }

    public func markAllAgentsRead() async throws {
        _ = try await sendJSON("POST", path: "/local/agents/read-all", body: .object([:]))
    }

    public func createGroup(name: String?, memberAgentIds: [String]) async throws -> AgentSummary {
        var payload: [String: JSONValue] = ["memberAgentIds": .array(memberAgentIds.map(JSONValue.string))]
        if let name, !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            payload["name"] = .string(name)
        }
        let json = try await rpc("createGroup", args: .object(payload))
        guard let agent = AgentSummary(json: json["agent"] ?? json) else {
            throw RokBotError.invalidResponse("Missing agent in createGroup response")
        }
        return agent
    }

    public func setGroupMembers(id: String, memberAgentIds: [String]) async throws -> AgentSummary? {
        let json = try await rpc("setGroupMembers", args: .object([
            "id": .string(id),
            "memberAgentIds": .array(memberAgentIds.map(JSONValue.string)),
        ]))
        return AgentSummary(json: json["agent"] ?? json)
    }

    public func updateAgent(
        id: String,
        name: String?,
        title: String?,
        description: String?,
        avatarStyle: BotAvatarStyle? = nil,
        avatarShape: String? = nil,
        avatarColor: String? = nil
    ) async throws -> AgentSummary? {
        var profile: [String: JSONValue] = [:]
        if let name { profile["name"] = .string(name) }
        if let title { profile["title"] = .string(title) }
        if let description { profile["description"] = .string(description) }
        if let avatarStyle { profile["avatarStyle"] = .string(avatarStyle.rawValue) }
        if let avatarShape { profile["avatarShape"] = .string(avatarShape) }
        if let avatarColor { profile["avatarColor"] = .string(avatarColor) }
        var args: [String: JSONValue] = ["id": .string(id), "profile": .object(profile)]
        if let avatarStyle { args["avatarStyle"] = .string(avatarStyle.rawValue) }
        let json = try await rpc("updateAgent", args: .object(args))
        return AgentSummary(json: json["agent"] ?? json)
    }

    public func patchAgentAppearance(
        id: String,
        avatarStyle: BotAvatarStyle? = nil,
        avatarShape: String? = nil,
        avatarColor: String? = nil
    ) async throws -> AgentSummary? {
        var patch: [String: JSONValue] = [:]
        if let avatarStyle { patch["avatarStyle"] = .string(avatarStyle.rawValue) }
        if let avatarShape { patch["avatarShape"] = .string(avatarShape) }
        if let avatarColor { patch["avatarColor"] = .string(avatarColor) }
        do {
            let json = try await sendJSON("PATCH", path: "/local/agents/\(urlPathSegmentEscaped(id))", body: .object(patch), timeout: 15)
            return AgentSummary(json: json["agent"] ?? json)
        } catch {
            return try await updateAgent(
                id: id,
                name: nil,
                title: nil,
                description: nil,
                avatarStyle: avatarStyle,
                avatarShape: avatarShape,
                avatarColor: avatarColor
            )
        }
    }

    public func patchAgentAvatarStyle(id: String, style: BotAvatarStyle) async throws -> AgentSummary? {
        try await patchAgentAppearance(id: id, avatarStyle: style)
    }

    public func duplicateAgent(id: String) async throws -> AgentSummary? {
        let json = try await rpc("duplicateAgent", args: .object(["id": .string(id)]))
        return AgentSummary(json: json["agent"] ?? json)
    }

    public func deleteAgents(ids: [String]) async throws {
        let res = try await rpc("deleteAgents", args: .object(["ids": .array(ids.map(JSONValue.string))]), timeout: 60)
        let refused = res["refusedAgentIds"]?.array?.compactMap(\.text) ?? []
        let failed = res["failedAgentIds"]?.array?.compactMap(\.text) ?? []
        if ids.contains(where: { refused.contains($0) || failed.contains($0) }) {
            throw RokBotError.invalidResponse("Host refused or failed to delete bot")
        }
    }

    public func setAgentAvatarBytes(id: String, pngBase64: String) async throws -> AgentSummary? {
        let json = try await rpc("setAgentAvatarBytes", args: .object(["id": .string(id), "pngBase64": .string(pngBase64)]))
        return AgentSummary(json: json["agent"] ?? json)
    }

    public func markAgentRead(id: String) async throws {
        _ = try await rpc("markAgentRead", args: .object(["id": .string(id)]))
    }

    public func markAgentViewed(id: String) async throws {
        _ = try await rpc("markAgentViewed", args: .object(["id": .string(id)]))
    }

    public func setAgentUnread(id: String, unread: Bool) async throws {
        _ = try await rpc("setAgentUnread", args: .object([
            "id": .string(id),
            "isUnread": .bool(unread),
            "unread": .bool(unread),
        ]))
    }

    public func setAgentHiddenFromSidebar(id: String, hidden: Bool) async throws {
        _ = try await rpc("setAgentHiddenFromSidebar", args: .object([
            "id": .string(id),
            "isHidden": .bool(hidden),
            "hidden": .bool(hidden),
        ]))
    }

    public func setAgentNotifyOnUpdates(id: String, enabled: Bool) async throws {
        _ = try await rpc("setAgentNotifyOnUpdates", args: .object([
            "id": .string(id),
            "isEnabled": .bool(enabled),
            "enabled": .bool(enabled),
        ]))
    }

    public func searchAgentsResponse(
        query: String,
        limit: Int = 30,
        continuation: String? = nil
    ) async throws -> SearchAgentsResponse {
        var args: [String: JSONValue] = [
            "query": .string(query),
            "limit": .number(Double(limit)),
        ]
        if let continuation, !continuation.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            args["continuation"] = .string(continuation)
            args["cursor"] = .string(continuation)
        }
        let json = try await rpc("searchAgents", args: .object(args))
        return SearchAgentsResponse(json: json).normalized()
    }

    public func searchAgents(query: String, limit: Int = 30) async throws -> [SearchHit] {
        try await searchAgentsResponse(query: query, limit: limit).resolvedMatches
    }

    public func searchMessages(
        query: String,
        agentId: String? = nil,
        limit: Int = 30,
        continuation: String? = nil,
        includeBots: Bool = true
    ) async throws -> SearchAgentsResponse {
        var args: [String: JSONValue] = [
            "query": .string(query),
            "limit": .number(Double(limit)),
            "includeBots": .bool(includeBots),
        ]
        if let agentId, !agentId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            args["agentId"] = .string(agentId)
        }
        if let continuation, !continuation.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            args["continuation"] = .string(continuation)
            args["cursor"] = .string(continuation)
        }
        do {
            let json = try await rpc("searchMessages", args: .object(args))
            return SearchAgentsResponse(json: json).normalized()
        } catch let err as RokBotError where err.statusCode == 404 || err.statusCode == 405 || err.statusCode == 501
            || err.localizedDescription.localizedCaseInsensitiveContains("unknown gateway method")
            || err.localizedDescription.localizedCaseInsensitiveContains("unknown-method") {
            let json = try await rpc("searchAgents", args: .object(args))
            return SearchAgentsResponse(json: json).normalized()
        }
    }

    public func searchMedia(
        query: String? = nil,
        agentId: String? = nil,
        limit: Int = 40,
        continuation: String? = nil
    ) async throws -> SearchMediaResponse {
        var args: [String: JSONValue] = ["limit": .number(Double(limit))]
        if let query, !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            args["query"] = .string(query)
        }
        if let agentId, !agentId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            args["agentId"] = .string(agentId)
        }
        if let continuation, !continuation.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            args["continuation"] = .string(continuation)
            args["cursor"] = .string(continuation)
        }
        do {
            let json = try await rpc("searchMedia", args: .object(args))
            return SearchMediaResponse(json: json).normalized()
        } catch let err as RokBotError where err.statusCode == 404 || err.statusCode == 405 || err.statusCode == 501
            || err.localizedDescription.localizedCaseInsensitiveContains("unknown gateway method")
            || err.localizedDescription.localizedCaseInsensitiveContains("unknown-method") {
            return SearchMediaResponse(json: .object([:]))
        }
    }

    public func searchConversation(
        agentId: String,
        query: String,
        limit: Int,
        beforeSeq: Double? = nil
    ) async throws -> SearchConversationResponse {
        var args: [String: JSONValue] = [
            "agentId": .string(agentId),
            "query": .string(query),
            "limit": .number(Double(limit)),
        ]
        if let beforeSeq {
            args["beforeSeq"] = .number(beforeSeq)
        }
        let json = try await rpc("searchConversation", args: .object(args))
        return SearchConversationResponse(json: json).normalized()
    }

    public func searchConversation(agentId: String, query: String) async throws -> [SearchHit] {
        let resp = try await searchConversation(agentId: agentId, query: query, limit: 50, beforeSeq: nil)
        return resp.resolvedMatches.map { hit in
            SearchHit(
                agentId: agentId,
                entryId: hit.entryId.isEmpty ? nil : hit.entryId,
                snippet: hit.snippet,
                timestampMs: hit.effectiveTimestampMs,
                timestamp: hit.effectiveTimestampMs,
                role: hit.role,
                seq: hit.seq,
                agentName: hit.agentName,
                matchStart: hit.matchStart,
                matchEnd: hit.matchEnd
            )
        }
    }

    // MARK: - Transcript

    public func openAgentWindowed(id: String, beforeSeq: Double? = nil, limit: Int? = nil) async throws -> TranscriptPage {
        try await fetchWindowed(method: "openAgentWindowed", id: id, beforeSeq: beforeSeq, limit: limit)
    }

    public func getAgentTranscriptWindow(id: String, beforeSeq: Double? = nil, limit: Int? = nil) async throws -> TranscriptPage {
        try await fetchWindowed(method: "getAgentTranscriptWindow", id: id, beforeSeq: beforeSeq, limit: limit)
    }

    public func getAgentTranscriptTail(id: String, beforeSeq: Double? = nil, limit: Int? = nil) async throws -> TranscriptPage {
        try await fetchWindowed(method: "getAgentTranscriptTail", id: id, beforeSeq: beforeSeq, limit: limit)
    }

    private func fetchWindowed(method: String, id: String, beforeSeq: Double?, limit: Int?) async throws -> TranscriptPage {
        var args: [String: JSONValue] = ["id": .string(id)]
        if let beforeSeq { args["beforeSeq"] = .number(beforeSeq) }
        if let limit { args["limit"] = .number(Double(limit)) }
        let json: JSONValue
        do {
            json = try await rpc(method, args: .object(args), timeout: 10)
        } catch let err as RokBotError {
            if case .network = err {
                transport.resetConnections()
                try? await Task.sleep(nanoseconds: 150_000_000)
                json = try await rpc(method, args: .object(args), timeout: 15)
            } else {
                throw err
            }
        }
        let entries = (json["entries"]?.array ?? []).compactMap { TranscriptNormaliser.normalise($0) }
        var counts: [String: Int] = [:]
        if let rawCounts = json["threadCounts"]?.object {
            for (k, v) in rawCounts {
                if let n = v.int { counts[k] = n }
            }
        }
        let nextBeforeSeq = json["nextBeforeSeq"]?.double
        let reachesBoundary = json["windowReachesBoundary"]?.bool
            ?? json["reachesBoundary"]?.bool
            ?? (nextBeforeSeq == nil)
        return TranscriptPage(
            entries: entries,
            nextBeforeSeq: nextBeforeSeq,
            threadCounts: counts,
            windowReachesBoundary: reachesBoundary
        )
    }

    // MARK: - Send Pipeline (Idempotent on clientNonce, API_CONTRACT §2.3)

    public struct SendPromptResult: Sendable {
        public let accepted: Bool
        public let entries: [TranscriptEntry]

        public init(accepted: Bool, entries: [TranscriptEntry] = []) {
            self.accepted = accepted
            self.entries = entries
        }
    }

    private func decodeSendPromptResult(_ res: JSONValue, defaultAccepted: Bool = true) -> SendPromptResult {
        let accepted = res["accepted"]?.bool ?? defaultAccepted
        let entries = (res["entries"]?.array ?? []).compactMap { TranscriptNormaliser.normalise($0) }
        return SendPromptResult(accepted: accepted, entries: entries)
    }

    public func sendPromptWithResult(
        agentId: String,
        clientNonce: String,
        prompt: String,
        attachmentPaths: [String] = [],
        attachmentNames: [String] = [],
        replyTo: String? = nil
    ) async throws -> SendPromptResult {
        var args: [String: JSONValue] = [
            "agentId": .string(agentId),
            "clientNonce": .string(clientNonce),
            "prompt": .string(prompt),
        ]
        if !attachmentPaths.isEmpty {
            args["attachmentPaths"] = .array(attachmentPaths.map(JSONValue.string))
        }
        if !attachmentNames.isEmpty {
            args["attachmentNames"] = .array(attachmentNames.map(JSONValue.string))
        }
        if let replyTo, !replyTo.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            args["replyTo"] = .string(replyTo)
        }

        do {
            let res = try await rpc("sendPrompt", args: .object(args))
            return decodeSendPromptResult(res, defaultAccepted: true)
        } catch let err as RokBotError where !err.isPermanentSendFailure && !err.isUnauthorized {
            // Network/timeout ambiguity: check promptAcceptanceStatus before caller schedules a retry.
            if let alreadyAccepted = try? await promptAcceptanceStatusWithResult(agentId: agentId, clientNonce: clientNonce),
               alreadyAccepted.accepted {
                return alreadyAccepted
            }
            throw err
        }
    }

    public func sendPrompt(
        agentId: String,
        clientNonce: String,
        prompt: String,
        attachmentPaths: [String] = [],
        attachmentNames: [String] = [],
        replyTo: String? = nil
    ) async throws -> Bool {
        try await sendPromptWithResult(
            agentId: agentId,
            clientNonce: clientNonce,
            prompt: prompt,
            attachmentPaths: attachmentPaths,
            attachmentNames: attachmentNames,
            replyTo: replyTo
        ).accepted
    }

    public func promptAcceptanceStatusWithResult(
        agentId: String?,
        clientNonce: String
    ) async throws -> SendPromptResult {
        var args: [String: JSONValue] = ["clientNonce": .string(clientNonce)]
        if let agentId { args["agentId"] = .string(agentId) }
        do {
            let res = try await rpc("promptAcceptanceStatus", args: .object(args))
            return decodeSendPromptResult(res, defaultAccepted: false)
        } catch let err as RokBotError where err.statusCode == 404 {
            return SendPromptResult(accepted: false, entries: [])
        }
    }

    public func promptAcceptanceStatus(agentId: String?, clientNonce: String) async throws -> Bool {
        try await promptAcceptanceStatusWithResult(agentId: agentId, clientNonce: clientNonce).accepted
    }

    public func interruptAgentRun(id: String) async throws {
        _ = try await rpc("interruptAgentRun", args: .object(["id": .string(id)]))
    }

    public func cancelActiveTool(agentId: String) async throws {
        _ = try await rpc("cancelActiveTool", args: .object(["agentId": .string(agentId)]))
    }

    public func startFreshConversation(id: String) async throws {
        _ = try await rpc("startFreshConversation", args: .object(["id": .string(id)]))
    }

    public func editMessage(
        agentId: String,
        entryId: String,
        content: String,
        rerun: Bool = true
    ) async throws -> EditMessageResponse {
        let payload: JSONValue = .object([
            "agentId": .string(agentId),
            "entryId": .string(entryId),
            "content": .string(content),
            "rerun": .bool(rerun),
        ])
        do {
            let json = try await rpc("editMessage", args: payload)
            return EditMessageResponse(json: json)
        } catch let err as RokBotError where err.statusCode == 404 || err.statusCode == 501 {
            let json = try await sendJSON("POST", path: "/local/messages/edit", body: payload)
            return EditMessageResponse(json: json)
        }
    }

    public func regenerateMessage(
        agentId: String,
        entryId: String? = nil
    ) async throws -> RegenerateMessageResponse {
        var obj: [String: JSONValue] = ["agentId": .string(agentId)]
        if let entryId, !entryId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            obj["entryId"] = .string(entryId)
        }
        let payload: JSONValue = .object(obj)
        do {
            let json = try await rpc("regenerateMessage", args: payload)
            return RegenerateMessageResponse(json: json)
        } catch let err as RokBotError where err.statusCode == 404 || err.statusCode == 501 {
            let json = try await sendJSON("POST", path: "/local/messages/regenerate", body: payload)
            return RegenerateMessageResponse(json: json)
        }
    }

    public func branchConversation(
        agentId: String,
        toEntryId: String,
        name: String? = nil
    ) async throws -> BranchConversationResponse {
        var obj: [String: JSONValue] = [
            "id": .string(agentId),
            "agentId": .string(agentId),
            "toEntryId": .string(toEntryId),
        ]
        if let name, !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            obj["name"] = .string(name)
        }
        let payload: JSONValue = .object(obj)
        do {
            let json = try await rpc("branchConversation", args: payload)
            return BranchConversationResponse(json: json)
        } catch let err as RokBotError where err.statusCode == 404 || err.statusCode == 501 {
            let json = try await sendJSON("POST", path: "/local/conversations/branch", body: payload)
            return BranchConversationResponse(json: json)
        }
    }

    public func rollBackConversation(agentId: String, toEntryId: String) async throws {
        _ = try await rpc("rollBackConversation", args: .object([
            "id": .string(agentId),
            "toEntryId": .string(toEntryId),
        ]))
    }

    public func getLinkPreview(url: String, cacheOnly: Bool = false) async throws -> LinkPreviewResponse {
        var obj: [String: JSONValue] = ["url": .string(url)]
        if cacheOnly { obj["cacheOnly"] = .bool(true) }
        let json = try await sendJSON("POST", path: "/local/link-preview", body: .object(obj), timeout: 15)
        return LinkPreviewResponse(json: json)
    }

    public func voteFeedback(agentId: String, entryId: String, vote: String) async throws {
        _ = try await rpc("voteFeedback", args: .object([
            "agentId": .string(agentId),
            "entryId": .string(entryId),
            "vote": .string(vote),
        ]))
    }

    /// Toggles `emoji` for the current user on a transcript entry (API_CONTRACT `reactToMessage`).
    /// `reaction` is the contract key; `emoji` is sent alongside for hosts that read either.
    public func reactToMessage(agentId: String, entryId: String, emoji: String) async throws {
        _ = try await rpc("reactToMessage", args: .object([
            "agentId": .string(agentId),
            "entryId": .string(entryId),
            "reaction": .string(emoji),
            "emoji": .string(emoji),
        ]))
    }

    // MARK: - Approvals & Forms (§2.3)

    /// Builds the wire RPC method and dual-compatible payload (both legacy Host `requestId`/`resolution`
    /// and native Host `decision`) for any approval card type.
    public static func buildResolveApprovalRPC(
        agentId: String,
        entryId: String,
        approvalType: String,
        decision: String,
        requestId: String? = nil
    ) -> (method: String, args: JSONValue) {
        let trimmedReq = requestId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveRequestId = (trimmedReq?.isEmpty == false ? trimmedReq! : entryId)

        let method: String
        let mappedDecision: String
        let legacyResolution: String

        switch approvalType {
        case "local-tool-permission":
            method = "resolveLocalToolPermission"
            mappedDecision = decision == "allow" ? "allow-once" : decision
            switch decision {
            case "allow", "allow-once": legacyResolution = "allow-once"
            case "deny", "denied": legacyResolution = "deny"
            case "always": legacyResolution = "always"
            case "never": legacyResolution = "never"
            default: legacyResolution = "allow-once"
            }
        case "connector-grant":
            method = "resolveConnectorGrant"
            mappedDecision = decision == "allow" ? "allow-once" : decision
            switch decision {
            case "deny", "denied", "skipped": legacyResolution = "skipped"
            case "always", "always_this_bot": legacyResolution = "always_this_bot"
            case "always_all_team_bots": legacyResolution = "always_all_team_bots"
            default: legacyResolution = "allowed"
            }
        case "virtual-card-approval":
            method = "resolveVirtualCardApproval"
            mappedDecision = decision == "allow" ? "allow-once" : decision
            switch decision {
            case "deny", "denied": legacyResolution = "denied"
            case "failed": legacyResolution = "failed"
            case "expired": legacyResolution = "expired"
            default: legacyResolution = "approved"
            }
        case "credential-request":
            method = "resolveCredentialRequest"
            mappedDecision = decision
            legacyResolution = (decision == "deny" || decision == "denied") ? "denied" : "approved"
        default:
            method = "resolveAutoReviewApproval"
            mappedDecision = decision == "allow-once" ? "allow" : decision
            switch decision {
            case "deny", "denied": legacyResolution = "denied"
            case "always": legacyResolution = "always"
            default: legacyResolution = "approved"
            }
        }

        let args: JSONValue = .object([
            "agentId": .string(agentId),
            "entryId": .string(entryId),
            "requestId": .string(effectiveRequestId),
            "decision": .string(mappedDecision),
            "resolution": .string(legacyResolution),
        ])
        return (method, args)
    }

    /// Dispatches on `approvalType` to the exact wire RPC method.
    public func resolveApproval(
        agentId: String,
        entryId: String,
        approvalType: String,
        decision: String,
        requestId: String? = nil
    ) async throws {
        let built = Self.buildResolveApprovalRPC(
            agentId: agentId,
            entryId: entryId,
            approvalType: approvalType,
            decision: decision,
            requestId: requestId
        )
        _ = try await rpc(built.method, args: built.args)
    }

    public func respondToWidget(agentId: String, entryId: String, value: JSONValue) async throws {
        _ = try await rpc("respondToWidget", args: .object([
            "agentId": .string(agentId),
            "entryId": .string(entryId),
            "value": value,
        ]))
    }

    public func dismissWidget(agentId: String, entryId: String) async throws {
        _ = try await rpc("dismissWidget", args: .object([
            "agentId": .string(agentId),
            "entryId": .string(entryId),
        ]))
    }

    public func submitUserForm(agentId: String, entryId: String, values: [String: JSONValue]) async throws {
        _ = try await rpc("submitUserForm", args: .object([
            "agentId": .string(agentId),
            "entryId": .string(entryId),
            "values": .object(values),
        ]))
    }

    public func dismissUserForm(agentId: String, entryId: String) async throws {
        _ = try await rpc("dismissUserForm", args: .object([
            "agentId": .string(agentId),
            "entryId": .string(entryId),
        ]))
    }

    public func submitSecret(agentId: String, entryId: String, value: String) async throws {
        _ = try await rpc("submitSecret", args: .object([
            "agentId": .string(agentId),
            "entryId": .string(entryId),
            "value": .string(value),
        ]))
    }

    // MARK: - Chunked Attachment Upload & Readback (§2.3)

    public static func sanitizeFilename(_ raw: String) -> String {
        let cleaned = raw
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "\\", with: "_")
            .filter { !$0.isASCII || ($0.asciiValue ?? 32) >= 32 }
        let safe = (cleaned == "." || cleaned == ".." || cleaned.isEmpty) ? "attachment" : cleaned
        return String(safe.prefix(220))
    }

    public static func maxUploadBytes(for filename: String) -> Int {
        let ext = URL(fileURLWithPath: filename).pathExtension.lowercased()
        return videoExtensions.contains(ext) ? maxVideoUploadBytes : maxStandardUploadBytes
    }

    public static func validateUploadSize(filename: String, byteCount: Int) throws {
        try validateUploadSize(filename: filename, byteCount: Int64(byteCount))
    }

    public static func validateUploadSize(filename: String, byteCount: Int64) throws {
        if byteCount < 0 {
            throw RokBotError.invalidResponse("Invalid attachment size")
        }
        let limit = Int64(maxUploadBytes(for: filename))
        if byteCount > limit {
            let limitMB = max(1, limit / (1024 * 1024))
            throw RokBotError.fileTooLarge(
                L10n.t("文件过大，最大支持 \(limitMB) MB", "File exceeds the \(limitMB) MB upload limit")
            )
        }
    }

    private func originScopeKey() -> String {
        guard let base = baseURL else { return "default" }
        return base.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")).lowercased()
    }

    private static func isTransientUploadError(_ error: Error) -> Bool {
        if error is CancellationError { return false }
        guard let rokErr = error as? RokBotError else { return true }
        switch rokErr {
        case .cancelled, .unauthorized, .fileTooLarge, .validation, .invalidURL:
            return false
        case .httpStatus(let code, _):
            return code == 408 || code == 429 || (500...599).contains(code)
        case .network, .invalidResponse:
            return true
        }
    }

    private func uploadChunkBinaryFastPath(
        agentId: String,
        uploadId: String,
        filename: String,
        offset: Int64,
        totalSize: Int64,
        chunkData: Data
    ) async throws -> (committedPath: String?, fallbackToRPC: Bool) {
        let scopeKey = originScopeKey()
        guard let base = baseURL,
              var comps = URLComponents(url: base.appendingPathComponent("local/attachments/upload"), resolvingAgainstBaseURL: false) else {
            return (nil, true)
        }
        comps.queryItems = [
            URLQueryItem(name: "agentId", value: agentId),
            URLQueryItem(name: "uploadId", value: uploadId),
            URLQueryItem(name: "filename", value: filename),
            URLQueryItem(name: "offset", value: String(offset)),
            URLQueryItem(name: "totalSize", value: String(totalSize)),
        ]
        guard let url = comps.url else { return (nil, true) }
        var req = URLRequest(url: url, timeoutInterval: 90)
        req.httpMethod = "POST"
        req.httpBody = chunkData
        req.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        req.setValue("rokbot-ios/0.1", forHTTPHeaderField: "x-rokbot-client")
        if let token, !token.isEmpty {
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        } else {
            throw RokBotError.unauthorized("Missing bearer token")
        }

        do {
            let (data, _) = try await execute(req, retryOnceOnTransportReset: false)
            binaryUploadSupportByOrigin[scopeKey] = true
            let json = (try? JSONValue.decode(data)) ?? .object([:])
            return (json["committedPath"]?.text, false)
        } catch let err as RokBotError {
            if let code = err.statusCode, code == 404 || code == 405 || code == 501 {
                binaryUploadSupportByOrigin[scopeKey] = false
                return (nil, true)
            }
            throw err
        }
    }

    private func uploadSingleChunkWithRetry(
        agentId: String,
        uploadId: String,
        filename: String,
        offset: Int64,
        totalSize: Int64,
        chunkData: Data,
        useBinaryFastPath: Bool,
        maxRetries: Int = 3
    ) async throws -> String? {
        let scopeKey = originScopeKey()
        let delays = uploadRetryDelaysNsForTesting ?? [350_000_000, 700_000_000, 1_400_000_000]
        var attempt = 0
        while true {
            try Task.checkCancellation()
            do {
                if useBinaryFastPath && binaryUploadSupportByOrigin[scopeKey] != false {
                    let binaryRes = try await uploadChunkBinaryFastPath(
                        agentId: agentId,
                        uploadId: uploadId,
                        filename: filename,
                        offset: offset,
                        totalSize: totalSize,
                        chunkData: chunkData
                    )
                    if !binaryRes.fallbackToRPC {
                        return binaryRes.committedPath
                    }
                }
                let b64 = chunkData.base64EncodedString()
                let res = try await rpc("uploadAttachmentChunk", args: .object([
                    "agentId": .string(agentId),
                    "uploadId": .string(uploadId),
                    "filename": .string(filename),
                    "offset": .number(Double(offset)),
                    "totalSize": .number(Double(totalSize)),
                    "bytesBase64": .string(b64),
                ]), timeout: 60)
                return res["committedPath"]?.text
            } catch {
                guard attempt < maxRetries, Self.isTransientUploadError(error) else {
                    throw error
                }
                let delayNs = delays[min(attempt, max(0, delays.count - 1))]
                attempt += 1
                if delayNs > 0 {
                    try await Task.sleep(nanoseconds: delayNs)
                }
            }
        }
    }

    public func uploadAttachmentChunked(
        agentId: String,
        uploadId: String = UUID().uuidString,
        filename: String,
        data: Data,
        startOffset: Int = 0,
        chunkSize: Int = RokBotHTTPClient.defaultChunkSize,
        useBinaryFastPath: Bool = false,
        onProgress: (@Sendable (Double) async -> Void)? = nil
    ) async throws -> String {
        let safeName = Self.sanitizeFilename(filename)
        try Self.validateUploadSize(filename: safeName, byteCount: data.count)

        let totalSize = data.count
        if totalSize == 0 {
            let res = try await rpc("uploadAttachment", args: .object([
                "agentId": .string(agentId),
                "filename": .string(safeName),
                "bytesBase64": .string(""),
            ]))
            await onProgress?(1.0)
            return res["path"]?.text ?? ""
        }

        var offset = max(0, min(startOffset, totalSize))
        while offset < totalSize {
            let end = min(totalSize, offset + max(1024, chunkSize))
            let slice = data.subdata(in: offset..<end)
            let committed = try await uploadSingleChunkWithRetry(
                agentId: agentId,
                uploadId: uploadId,
                filename: safeName,
                offset: Int64(offset),
                totalSize: Int64(totalSize),
                chunkData: slice,
                useBinaryFastPath: useBinaryFastPath
            )
            offset = end
            await onProgress?(Double(offset) / Double(totalSize))
            if let committed {
                return committed
            }
        }
        throw RokBotError.invalidResponse("Upload completed without committedPath")
    }

    /// Streams an attachment from disk via `FileHandle` in bounded chunks without buffering the full file in RAM.
    public func uploadAttachmentChunked(
        agentId: String,
        uploadId: String = UUID().uuidString,
        filename: String,
        fileURL: URL,
        startOffset: Int = 0,
        chunkSize: Int = RokBotHTTPClient.defaultChunkSize,
        useBinaryFastPath: Bool = true,
        onProgress: (@Sendable (Double) async -> Void)? = nil
    ) async throws -> String {
        let safeName = Self.sanitizeFilename(filename)
        let attrs: [FileAttributeKey: Any]
        do {
            attrs = try FileManager.default.attributesOfItem(atPath: fileURL.path)
        } catch {
            throw RokBotError.validation(L10n.t("本地文件不可用", "Local file unavailable"))
        }
        let totalSize = (attrs[.size] as? NSNumber)?.int64Value ?? 0
        try Self.validateUploadSize(filename: safeName, byteCount: totalSize)

        if totalSize == 0 {
            let res = try await rpc("uploadAttachment", args: .object([
                "agentId": .string(agentId),
                "filename": .string(safeName),
                "bytesBase64": .string(""),
            ]))
            await onProgress?(1.0)
            return res["path"]?.text ?? ""
        }

        let handle: FileHandle
        do {
            handle = try FileHandle(forReadingFrom: fileURL)
        } catch {
            throw RokBotError.validation(L10n.t("本地文件不可用", "Local file unavailable"))
        }
        defer { try? handle.close() }

        let effectiveChunk = Int64(max(1024, chunkSize))
        var offset = max(Int64(0), min(Int64(startOffset), totalSize))
        while offset < totalSize {
            try Task.checkCancellation()
            let want = Int(min(effectiveChunk, totalSize - offset))
            try handle.seek(toOffset: UInt64(offset))
            guard let chunk = try handle.read(upToCount: want), !chunk.isEmpty else {
                break
            }
            let committed = try await uploadSingleChunkWithRetry(
                agentId: agentId,
                uploadId: uploadId,
                filename: safeName,
                offset: offset,
                totalSize: totalSize,
                chunkData: chunk,
                useBinaryFastPath: useBinaryFastPath
            )
            offset += Int64(chunk.count)
            await onProgress?(Double(offset) / Double(totalSize))
            if let committed {
                return committed
            }
        }
        throw RokBotError.invalidResponse("Upload completed without committedPath")
    }

    public func readAttachmentImage(path: String, agentId: String? = nil) async throws -> String? {
        var args: [String: JSONValue] = ["path": .string(path)]
        if let cleanAgent = agentId?.trimmingCharacters(in: .whitespacesAndNewlines), !cleanAgent.isEmpty {
            args["agentId"] = .string(cleanAgent)
        }
        let res = try await rpc("readAttachmentImage", args: .object(args))
        return res["dataUrl"]?.text
    }

    public func attachmentStreamURL(
        agentId: String,
        path: String,
        download: Bool = false,
        maxWidth: Int? = nil
    ) -> URL? {
        guard let base = baseURL else { return nil }
        var comps = URLComponents(url: base.appendingPathComponent("local/attachments/stream"), resolvingAgainstBaseURL: false)
        var items = [
            URLQueryItem(name: "agentId", value: agentId),
            URLQueryItem(name: "path", value: path),
        ]
        if download {
            items.append(URLQueryItem(name: "download", value: "1"))
        } else if let maxWidth, maxWidth >= 128 {
            items.append(URLQueryItem(name: "w", value: String(maxWidth)))
        }
        comps?.queryItems = items
        return comps?.url
    }

    public func supportsAttachmentStream(agentId: String, path: String) async -> Bool {
        guard let base = baseURL else { return false }
        let originKey = base.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        if let cached = attachmentStreamSupportByOrigin[originKey] {
            return cached
        }
        var comps = URLComponents(url: base.appendingPathComponent("local/attachments/stream"), resolvingAgainstBaseURL: false)
        comps?.queryItems = [
            URLQueryItem(name: "agentId", value: agentId),
            URLQueryItem(name: "path", value: path),
        ]
        guard let url = comps?.url else { return false }
        var req = URLRequest(url: url)
        req.httpMethod = "GET"
        req.timeoutInterval = 12
        req.setValue("bytes=0-0", forHTTPHeaderField: "Range")
        if let token, !token.isEmpty {
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        do {
            let (_, httpResp) = try await transport.data(for: req)
            if httpResp.statusCode == 404 || httpResp.statusCode == 405 || httpResp.statusCode == 501 {
                attachmentStreamSupportByOrigin[originKey] = false
                return false
            }
            if (200...299).contains(httpResp.statusCode) {
                attachmentStreamSupportByOrigin[originKey] = true
                return true
            }
        } catch {
            // Do not permanently cache transient network failures.
        }
        return false
    }

    public func readAttachmentChunk(
        agentId: String,
        path: String,
        offset: Int,
        length: Int = defaultChunkSize
    ) async throws -> (data: Data, totalSize: Int, mime: String) {
        let res = try await rpc("readAttachmentChunk", args: .object([
            "agentId": .string(agentId),
            "path": .string(path),
            "offset": .number(Double(offset)),
            "length": .number(Double(length)),
        ]), timeout: 45)
        let b64 = res["bytesBase64"]?.text ?? ""
        guard let decoded = Data(base64Encoded: b64) else {
            throw RokBotError.invalidResponse("Invalid base64 chunk")
        }
        let total = res["totalSize"]?.double.map { Int($0) } ?? decoded.count
        let mime = res["mime"]?.text ?? "application/octet-stream"
        return (decoded, total, mime)
    }

    private static let externalAttachmentSession: URLSession = {
        let cfg = ChatViewModel.ProgressiveImageFetchPolicy.makeFallbackSessionConfiguration()
        return URLSession(
            configuration: cfg,
            delegate: ChatViewModel.LinkPreviewSessionDelegate.shared,
            delegateQueue: nil
        )
    }()

    /// Validates whether an attachment URL is either a paired Host origin or a safe public external HTTP(S) URL.
    public func isAllowedAttachmentURL(_ url: URL) -> Bool {
        if isPairedHostURL(url) {
            return true
        }
        guard ChatViewModel.isAllowedLinkPreviewURL(url) else {
            return false
        }
        if !(transport is URLSessionTransport) && externalAttachmentSessionForTesting == nil {
            return true
        }
        return ChatViewModel.resolvesToAllowedPublicAddress(url)
    }

    private func activeExternalAttachmentSession() -> URLSession {
        externalAttachmentSessionForTesting ?? Self.externalAttachmentSession
    }

    private func fetchExternalData(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let session = activeExternalAttachmentSession()
        let taskDelegate: (any URLSessionTaskDelegate)? = session.delegate == nil
            ? ChatViewModel.LinkPreviewSessionDelegate.shared
            : nil
        let (data, response) = try await session.data(for: request, delegate: taskDelegate)
        guard let httpResp = response as? HTTPURLResponse else {
            throw RokBotError.invalidResponse("Non-HTTP response")
        }
        return (data, httpResp)
    }

    private func downloadExternalURL(_ request: URLRequest, to partURL: URL) async throws -> HTTPURLResponse {
        let session = activeExternalAttachmentSession()
        let taskDelegate: (any URLSessionTaskDelegate)? = session.delegate == nil
            ? ChatViewModel.LinkPreviewSessionDelegate.shared
            : nil
        let (tempURL, response) = try await session.download(for: request, delegate: taskDelegate)
        guard let httpResp = response as? HTTPURLResponse else {
            try? FileManager.default.removeItem(at: tempURL)
            throw RokBotError.invalidResponse("Non-HTTP response")
        }
        guard (200...299).contains(httpResp.statusCode) else {
            try? FileManager.default.removeItem(at: tempURL)
            return httpResp
        }
        let fm = FileManager.default
        let dir = partURL.deletingLastPathComponent()
        do {
            try fm.createDirectory(at: dir, withIntermediateDirectories: true)
            if fm.fileExists(atPath: partURL.path) {
                try? fm.removeItem(at: partURL)
            }
            try fm.moveItem(at: tempURL, to: partURL)
        } catch {
            try? fm.removeItem(at: tempURL)
            throw error
        }
        return httpResp
    }

    public func fetchHTTPBytes(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        var req = rewriteBaseIfNeeded(request)
        guard let effectiveURL = req.url else {
            throw RokBotError.invalidURL("Missing request URL")
        }
        if !isPairedHostURL(effectiveURL) {
            guard isAllowedAttachmentURL(effectiveURL) else {
                throw RokBotError.invalidURL("Blocked disallowed external URL")
            }
            Self.stripSensitiveAuthHeaders(from: &req)
            if transport is URLSessionTransport || externalAttachmentSessionForTesting != nil {
                return try await fetchExternalData(req)
            }
        }
        return try await transport.data(for: req)
    }

    public func downloadURLToTempFile(
        url: URL,
        headers: [String: String] = [:],
        destinationURL: URL,
        timeout: TimeInterval = 60
    ) async throws -> (url: URL, statusCode: Int, contentType: String?) {
        let fm = FileManager.default
        if fm.fileExists(atPath: destinationURL.path),
           let attrs = try? fm.attributesOfItem(atPath: destinationURL.path),
           let size = (attrs[.size] as? NSNumber)?.int64Value,
           size > 0 {
            TemporaryAttachmentCachePruner.touch(destinationURL)
            TemporaryAttachmentCachePruner.schedulePruneIfNeeded(excluding: [destinationURL])
            return (destinationURL, 200, nil)
        }
        var req = URLRequest(url: url, timeoutInterval: timeout)
        headers.forEach { req.setValue($1, forHTTPHeaderField: $0) }
        req = rewriteBaseIfNeeded(req)
        guard let effectiveURL = req.url else {
            throw RokBotError.invalidURL("Missing download URL")
        }
        let isExternal = !isPairedHostURL(effectiveURL)
        if isExternal {
            guard isAllowedAttachmentURL(effectiveURL) else {
                throw RokBotError.invalidURL("Blocked disallowed external URL")
            }
            Self.stripSensitiveAuthHeaders(from: &req)
        }
        let part = destinationURL.appendingPathExtension("part-\(UUID().uuidString.prefix(8))")
        defer { try? fm.removeItem(at: part) }
        let httpResp: HTTPURLResponse
        if isExternal && (transport is URLSessionTransport || externalAttachmentSessionForTesting != nil) {
            httpResp = try await downloadExternalURL(req, to: part)
        } else {
            httpResp = try await executeDownload(req, to: part)
        }
        let contentType = httpResp.value(forHTTPHeaderField: "Content-Type")
        guard (200...299).contains(httpResp.statusCode) else {
            return (destinationURL, httpResp.statusCode, contentType)
        }
        let attrs = try? fm.attributesOfItem(atPath: part.path)
        let size = (attrs?[.size] as? NSNumber)?.int64Value ?? 0
        guard size > 0 else {
            throw RokBotError.invalidResponse("Downloaded empty attachment")
        }
        let dir = destinationURL.deletingLastPathComponent()
        try fm.createDirectory(at: dir, withIntermediateDirectories: true)
        if fm.fileExists(atPath: destinationURL.path) {
            try? fm.removeItem(at: destinationURL)
        }
        try fm.moveItem(at: part, to: destinationURL)
        TemporaryAttachmentCachePruner.schedulePruneIfNeeded(excluding: [destinationURL])
        return (destinationURL, httpResp.statusCode, contentType)
    }

    private func rewriteBaseIfNeeded(_ request: URLRequest) -> URLRequest {
        guard let url = request.url,
              let tc = tailcatBaseURL,
              let active = baseURL,
              active != tc,
              let rewritten = rewrittenRequest(request, from: tc, to: active) else {
            return request
        }
        _ = url
        return rewritten
    }

    /// Resolves the HTTP(S) streaming/download request for an attachment, attaching the paired Host Bearer token
    /// only when the resulting URL targets a paired Host origin.
    public func resolveAttachmentStreamRequest(
        att: AttachmentRef,
        agentId: String,
        download: Bool = false,
        maxWidth: Int? = nil
    ) async -> (url: URL, headers: [String: String])? {
        guard let rawPath = att.path, !rawPath.isEmpty else { return nil }
        let trimmed = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let lower = trimmed.lowercased()
        if lower.hasPrefix("http://") || lower.hasPrefix("https://") {
            guard let direct = URL(string: trimmed), isAllowedAttachmentURL(direct) else {
                return nil
            }
            return (direct, authHeadersIfPaired(for: direct))
        }
        let kind = TranscriptNormaliser.inferAttachmentKind(mime: att.mimeType, filename: att.name)
        if !download && kind == "audio",
           let ticketed = try? await issueAudioStreamTicket(path: rawPath, agentId: agentId) {
            return (ticketed.url, [:])
        }
        let streamSupported = await supportsAttachmentStream(agentId: agentId, path: rawPath)
        if !streamSupported {
            if !download && kind == "video" {
                return nil
            }
            if let localFile = try? await downloadAttachmentToTempFile(
                agentId: agentId,
                path: rawPath,
                filenameHint: att.name,
                sizeBytes: att.sizeBytes
            ) {
                return (localFile, [:])
            }
            return nil
        }
        guard let url = attachmentStreamURL(
            agentId: agentId,
            path: rawPath,
            download: download,
            maxWidth: maxWidth
        ) else { return nil }
        return (url, authHeadersIfPaired(for: url))
    }

    public func downloadAttachmentToTempFile(
        agentId: String,
        path: String,
        filenameHint: String,
        sizeBytes: Int? = nil,
        mtimeMs: Int64? = nil
    ) async throws -> URL {
        let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalized = MediaDiskCache.normalizePath(trimmed)
        let rawName = filenameHint.isEmpty ? (normalized as NSString).lastPathComponent : filenameHint
        let safeName = rawName.replacingOccurrences(of: "[^A-Za-z0-9._-]", with: "_", options: .regularExpression)
        let finalName = safeName.isEmpty ? "media.mp4" : safeName
        let hostKey = currentHostCacheKey()
        let sizePart = sizeBytes.map(String.init) ?? ""
        let mtimePart = mtimeMs.map(String.init) ?? ""
        let digest = MediaDiskCache.sha256Hex("att|\(hostKey)|\(agentId)|\(normalized)|\(sizePart)|\(mtimePart)")
        let dest = FileManager.default.temporaryDirectory
            .appendingPathComponent("rokbot_att_\(digest.prefix(20))_\(finalName)")
        if let attrs = try? FileManager.default.attributesOfItem(atPath: dest.path),
           let size = attrs[.size] as? NSNumber,
           size.int64Value > 0 {
            TemporaryAttachmentCachePruner.touch(dest)
            TemporaryAttachmentCachePruner.schedulePruneIfNeeded(excluding: [dest])
            return dest
        }

        // Fast streaming path via transport.download(for:to:) when HTTP stream endpoint is supported or URL is direct HTTP(S).
        if trimmed.lowercased().hasPrefix("http://") || trimmed.lowercased().hasPrefix("https://") {
            guard let directURL = URL(string: trimmed), isAllowedAttachmentURL(directURL) else {
                throw RokBotError.invalidURL("Blocked disallowed attachment URL")
            }
            let headers = authHeadersIfPaired(for: directURL)
            if let res = try? await downloadURLToTempFile(url: directURL, headers: headers, destinationURL: dest, timeout: 90),
               (200...299).contains(res.statusCode) {
                return res.url
            }
            if !isPairedHostURL(directURL) {
                throw RokBotError.network("Failed to download external attachment")
            }
        } else if await supportsAttachmentStream(agentId: agentId, path: trimmed),
                  let streamURL = attachmentStreamURL(agentId: agentId, path: trimmed, download: true) {
            let headers = authHeadersIfPaired(for: streamURL)
            if let res = try? await downloadURLToTempFile(url: streamURL, headers: headers, destinationURL: dest, timeout: 90),
               (200...299).contains(res.statusCode) {
                return res.url
            }
        }

        var candidates: [String] = []
        for c in [trimmed, normalized, "file://\(normalized)"] where !c.isEmpty && !candidates.contains(c) {
            candidates.append(c)
        }
        let part = dest.appendingPathExtension("part")
        var lastError: Error = RokBotError.invalidResponse("Empty attachment")
        for candidate in candidates {
            try? FileManager.default.removeItem(at: part)
            FileManager.default.createFile(atPath: part.path, contents: nil)
            do {
                let handle = try FileHandle(forWritingTo: part)
                defer { try? handle.close() }
                var offset = 0
                while true {
                    let chunk = try await readAttachmentChunk(agentId: agentId, path: candidate, offset: offset)
                    if chunk.data.isEmpty { break }
                    try handle.write(contentsOf: chunk.data)
                    offset += chunk.data.count
                    if offset >= chunk.totalSize { break }
                }
                if offset > 0 {
                    try? FileManager.default.removeItem(at: dest)
                    try FileManager.default.moveItem(at: part, to: dest)
                    TemporaryAttachmentCachePruner.schedulePruneIfNeeded(excluding: [dest])
                    return dest
                }
            } catch {
                lastError = error
            }
            try? FileManager.default.removeItem(at: part)
        }
        throw lastError
    }

    public func issueAudioStreamTicket(path: String, agentId: String) async throws -> (url: URL, expiresAtMs: Double?)? {
        let json = try await sendJSON("POST", path: "/local/audio/ticket", body: .object([
            "agentId": .string(agentId),
            "path": .string(path),
        ]), timeout: 15)
        guard let streamPath = json["streamUrl"]?.text, !streamPath.isEmpty,
              let resolved = resolveRelativeURL(streamPath) else {
            return nil
        }
        return (resolved, json["exp"]?.double)
    }

    public nonisolated static func resolveHTTPURL(_ rawPathOrURL: String, relativeTo base: URL?) -> URL? {
        let trimmed = rawPathOrURL.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if trimmed.hasPrefix("//") || trimmed.hasPrefix("\\\\") {
            return nil
        }
        if let parsed = URL(string: trimmed), let scheme = parsed.scheme {
            let lowerScheme = scheme.lowercased()
            guard lowerScheme == "http" || lowerScheme == "https",
                  let host = parsed.host, !host.isEmpty else {
                return nil
            }
            if let comps = URLComponents(url: parsed, resolvingAgainstBaseURL: false) {
                guard let cScheme = comps.scheme?.lowercased(),
                      (cScheme == "http" || cScheme == "https"),
                      let cHost = comps.host, !cHost.isEmpty else {
                    return nil
                }
            }
            return parsed
        }
        if let comps = URLComponents(string: trimmed) {
            if comps.scheme != nil || comps.host != nil {
                return nil
            }
        }
        guard let base,
              let baseScheme = base.scheme?.lowercased(),
              (baseScheme == "http" || baseScheme == "https"),
              let resolved = URL(string: trimmed, relativeTo: base)?.absoluteURL,
              let resolvedScheme = resolved.scheme?.lowercased(),
              (resolvedScheme == "http" || resolvedScheme == "https"),
              let resolvedHost = resolved.host, !resolvedHost.isEmpty,
              Self.urlsMatchOrigin(resolved, base) else {
            return nil
        }
        return resolved
    }

    public func resolveRelativeURL(_ rawPath: String) -> URL? {
        Self.resolveHTTPURL(rawPath, relativeTo: baseURL)
    }

    public func issueVoiceMemoStreamTicket(agentId: String, entryId: String) async throws -> URL? {
        do {
            let json = try await sendJSON(
                "POST",
                path: "/local/voice/memo/ticket",
                body: .object([
                    "agentId": .string(agentId),
                    "entryId": .string(entryId),
                ]),
                timeout: 15
            )
            guard let streamPath = json["streamUrl"]?.text, !streamPath.isEmpty else {
                return nil
            }
            return resolveRelativeURL(streamPath)
        } catch let err as RokBotError {
            if case .httpStatus(let code, _) = err, code == 404 || code == 405 || code == 501 {
                return nil
            }
            throw err
        }
    }

    // MARK: - Host Settings, Computer, Automations (§2.3)

    public func getHostSettings() async throws -> HostSettings {
        HostSettings(raw: try await rpc("getHostSettings", timeout: 8, retryOnceOnTransportReset: true))
    }

    public func setHostSettings(_ partial: [String: JSONValue]) async throws -> HostSettings {
        HostSettings(raw: try await rpc("setHostSettings", args: .object(partial)))
    }

    public func getMainAgentId() async throws -> String? {
        let json = try await getJSON("/local/main-agent")
        let raw = json["mainAgentId"]?.text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return raw.isEmpty ? nil : raw
    }

    public func setMainAgentId(_ agentId: String?) async throws -> String? {
        let trimmed = agentId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let normalized = trimmed.isEmpty ? nil : trimmed
        do {
            let body: JSONValue = .object(["agentId": normalized.map(JSONValue.string) ?? .null])
            let json = try await sendJSON("PUT", path: "/local/main-agent", body: body, timeout: 20)
            let resolved = json["mainAgentId"]?.text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return resolved.isEmpty ? normalized : resolved
        } catch RokBotError.httpStatus(let code, _) where code == 404 || code == 405 || code == 501 {
            let updated = try await setHostSettings([
                "mainAgentId": normalized.map(JSONValue.string) ?? .null,
            ])
            let resolved = updated.mainAgentId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return resolved.isEmpty ? normalized : resolved
        }
    }

    public func getHostStatus() async throws -> JSONValue {
        try await rpc("getHostStatus")
    }

    public func setWindowFocused(_ focused: Bool) async throws {
        _ = try await rpc("setWindowFocused", args: .object(["focused": .bool(focused)]))
    }

    public func getForeverBoxStatus(id: String) async throws -> ForeverBoxStatus {
        ForeverBoxStatus(json: try await rpc("getForeverBoxStatus", args: .object(["id": .string(id)])))
    }

    public func ensureForeverBox(id: String) async throws -> ForeverBoxStatus {
        ForeverBoxStatus(json: try await rpc("ensureForeverBox", args: .object(["id": .string(id)]), timeout: 65))
    }

    public func handBackForeverBox(id: String) async throws {
        _ = try await rpc("handBackForeverBox", args: .object(["id": .string(id)]))
    }

    public func recoverForeverBox(id: String) async throws -> ForeverBoxStatus {
        try? await handBackForeverBox(id: id)
        return try await ensureForeverBox(id: id)
    }

    public func getAgentAutomations(id: String) async throws -> [JSONValue] {
        (try await rpc("getAgentAutomations", args: .object(["id": .string(id)]))).array ?? []
    }

    public func runAgentAutomationNow(id: String, automationId: String) async throws {
        _ = try await rpc("runAgentAutomationNow", args: .object(["id": .string(id), "automationId": .string(automationId)]))
    }

    public func setAgentAutomationEnabled(id: String, automationId: String, enabled: Bool) async throws {
        _ = try await rpc("setAgentAutomationEnabled", args: .object([
            "id": .string(id), "automationId": .string(automationId), "enabled": .bool(enabled)
        ]))
    }

    public func createAgentAutomation(
        id: String,
        name: String,
        prompt: String,
        cron: String,
        triggerType: String = "cron",
        enabled: Bool = true,
        timeZone: String? = nil,
        unattendedPolicy: String? = nil
    ) async throws -> JSONValue {
        var automation: [String: JSONValue] = [
            "name": .string(name),
            "triggerType": .string(triggerType),
            "cron": .string(triggerType == "cron" ? cron : ""),
            "prompt": .string(prompt),
            "enabled": .bool(enabled),
        ]
        if let timeZone, !timeZone.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            automation["timeZone"] = .string(timeZone)
        }
        if let unattendedPolicy, !unattendedPolicy.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            automation["unattendedPolicy"] = .string(unattendedPolicy.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        return try await rpc("createAgentAutomation", args: .object([
            "id": .string(id),
            "automation": .object(automation),
        ]))
    }

    public func updateAgentAutomation(
        id: String,
        automationId: String,
        name: String,
        prompt: String,
        cron: String,
        enabled: Bool,
        triggerType: String = "cron",
        timeZone: String? = nil,
        unattendedPolicy: String? = nil
    ) async throws {
        var automation: [String: JSONValue] = [
            "id": .string(automationId),
            "name": .string(name),
            "triggerType": .string(triggerType),
            "cron": .string(triggerType == "cron" ? cron : ""),
            "prompt": .string(prompt),
            "enabled": .bool(enabled),
        ]
        if let timeZone, !timeZone.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            automation["timeZone"] = .string(timeZone)
        }
        if let unattendedPolicy, !unattendedPolicy.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            automation["unattendedPolicy"] = .string(unattendedPolicy.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        _ = try await rpc("updateAgentAutomation", args: .object([
            "id": .string(id),
            "automation": .object(automation),
        ]))
    }

    public func getAutomationWebhookCredential(id: String, automationId: String) async throws -> JSONValue {
        try await rpc("getAutomationWebhookCredential", args: .object([
            "id": .string(id),
            "automationId": .string(automationId),
        ]))
    }

    public func getAutomationRuns(id: String, automationId: String, limit: Int = 10) async throws -> [RoutineRunRecord] {
        let clampedLimit = max(1, min(limit, 50))
        do {
            let res = try await rpc("getAgentAutomationRuns", args: .object([
                "id": .string(id),
                "automationId": .string(automationId),
                "limit": .number(Double(clampedLimit)),
            ]))
            let arr = res["runs"]?.array ?? res["items"]?.array ?? res.array ?? []
            return Array(arr.compactMap(RoutineRunRecord.init(json:)).prefix(clampedLimit))
        } catch let err as RokBotError where err.statusCode == 404 || err.statusCode == 405 || err.statusCode == 501 {
            do {
                let res = try await getJSON("/local/automations/\(urlPathSegmentEscaped(automationId))/runs?agentId=\(urlQueryValueEscaped(id))&limit=\(clampedLimit)")
                let arr = res["runs"]?.array ?? res["items"]?.array ?? res.array ?? []
                return Array(arr.compactMap(RoutineRunRecord.init(json:)).prefix(clampedLimit))
            } catch let inner as RokBotError where inner.statusCode == 404 || inner.statusCode == 405 || inner.statusCode == 501 {
                return []
            }
        }
    }

    public func getBotMemory(agentId: String) async throws -> BotMemoryDocument {
        do {
            let json = try await getJSON("/local/agents/\(urlPathSegmentEscaped(agentId))/memory")
            return BotMemoryDocument(json: json)
        } catch let err as RokBotError where err.statusCode == 404 || err.statusCode == 405 || err.statusCode == 501 {
            do {
                let json = try await getJSON("/local/memory/\(urlPathSegmentEscaped(agentId))")
                return BotMemoryDocument(json: json)
            } catch let inner as RokBotError where inner.statusCode == 404 || inner.statusCode == 405 || inner.statusCode == 501 {
                if let ctxJson = try? await getJSON("/local/context/\(urlPathSegmentEscaped(agentId))?includeItems=true&category=system") {
                    let items = ctxJson["items"]?.array ?? ctxJson["context"]?["items"]?.array ?? []
                    let sysText = items
                        .filter { ($0["category"]?.string ?? "system").lowercased() == "system" }
                        .compactMap { $0["content"]?.string ?? $0["text"]?.string }
                        .joined(separator: "\n\n")
                    let extracted = Self.extractMemoryFromSystemPrompt(sysText)
                    return BotMemoryDocument(content: extracted, items: [], updatedAtMs: nil, readOnly: true)
                }
                return BotMemoryDocument(content: "", items: [], updatedAtMs: nil, readOnly: true)
            }
        }
    }

    public static func extractMemoryFromSystemPrompt(_ systemText: String) -> String {
        guard !systemText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return "" }
        let nsText = systemText as NSString
        var found: [String] = []
        if let xmlRegex = try? NSRegularExpression(
            pattern: "<(memory|agent_memory|bot_memory|user_memory|long_term_memory)>([\\s\\S]*?)</\\1>",
            options: [.caseInsensitive]
        ) {
            let matches = xmlRegex.matches(in: systemText, range: NSRange(location: 0, length: nsText.length))
            for m in matches where m.numberOfRanges > 2 {
                let inner = nsText.substring(with: m.range(at: 2)).trimmingCharacters(in: .whitespacesAndNewlines)
                if !inner.isEmpty && !found.contains(inner) { found.append(inner) }
            }
            if !found.isEmpty { return found.joined(separator: "\n\n") }
        }
        if let hRegex = try? NSRegularExpression(
            pattern: "^(#{1,3})\\s*(?:Memory|Long[- ]term Memory|Agent Memory|Bot Memory|User Memory|记忆|长期记忆|持久记忆)\\b[^\\n]*$",
            options: [.caseInsensitive, .anchorsMatchLines]
        ) {
            let matches = hRegex.matches(in: systemText, range: NSRange(location: 0, length: nsText.length))
            for m in matches where m.numberOfRanges > 1 {
                let level = nsText.substring(with: m.range(at: 1)).count
                let start = m.range.location
                let after = start + m.range.length
                let restRange = NSRange(location: after, length: nsText.length - after)
                let end: Int
                if let nextRe = try? NSRegularExpression(pattern: "^#{1,\(level)}\\s+", options: [.anchorsMatchLines]),
                   let nextMatch = nextRe.firstMatch(in: systemText, range: restRange) {
                    end = nextMatch.range.location
                } else {
                    end = nsText.length
                }
                let chunk = nsText.substring(with: NSRange(location: start, length: end - start)).trimmingCharacters(in: .whitespacesAndNewlines)
                if !chunk.isEmpty && !found.contains(chunk) { found.append(chunk) }
            }
        }
        return found.joined(separator: "\n\n")
    }

    public func putBotMemory(agentId: String, content: String) async throws -> BotMemoryDocument {
        let body: JSONValue = .object([
            "agentId": .string(agentId),
            "content": .string(content),
        ])
        do {
            let json = try await sendJSON("PUT", path: "/local/agents/\(urlPathSegmentEscaped(agentId))/memory", body: body)
            var doc = BotMemoryDocument(json: json)
            if doc.content.isEmpty && !content.isEmpty {
                doc.content = content
            }
            return doc
        } catch let err as RokBotError where err.statusCode == 404 || err.statusCode == 405 || err.statusCode == 501 {
            let json = try await sendJSON("PUT", path: "/local/memory/\(urlPathSegmentEscaped(agentId))", body: body)
            var doc = BotMemoryDocument(json: json)
            if doc.content.isEmpty && !content.isEmpty {
                doc.content = content
            }
            return doc
        }
    }

    public func getAgentExchange(id: String, peerAgentId: String, limit: Int = 60) async throws -> [JSONValue] {
        do {
            let res = try await rpc("getAgentExchange", args: .object([
                "id": .string(id),
                "peerAgentId": .string(peerAgentId),
                "limit": .number(Double(limit)),
            ]))
            return res["entries"]?.array ?? res["items"]?.array ?? res["messages"]?.array ?? res.array ?? []
        } catch let err as RokBotError {
            let status = err.statusCode
            let isLegacyMissing = status == 400 || status == 404 || status == 405 || status == 501
                || err.localizedDescription.localizedCaseInsensitiveContains("unknown gateway method")
                || err.localizedDescription.localizedCaseInsensitiveContains("unknown-method")
            guard isLegacyMissing else { throw err }
            let fetchLimit = max(limit * 4, 200)
            let rawEntries: [JSONValue]
            if let tail = try? await rpc("getAgentTranscriptTail", args: .object([
                "id": .string(id),
                "limit": .number(Double(fetchLimit)),
            ])), let arr = tail["entries"]?.array, !arr.isEmpty {
                rawEntries = arr
            } else if let full = try? await rpc("getAgentTranscript", args: .object([
                "id": .string(id),
            ])) {
                rawEntries = full["entries"]?.array ?? full.array ?? []
            } else {
                rawEntries = []
            }
            func refId(_ value: JSONValue?) -> String? {
                if let s = value?.string?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty {
                    return s
                }
                if let objId = value?["id"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines), !objId.isEmpty {
                    return objId
                }
                return nil
            }
            let filtered = rawEntries.filter { entry in
                let kind = entry["kind"]?.string ?? ""
                guard kind == "message" || kind == "agent-message" || kind == "send-message" else { return false }
                let fromId = refId(entry["fromAgent"]) ?? refId(entry["message"]?["fromAgent"])
                let toId = refId(entry["toAgent"]) ?? refId(entry["message"]?["toAgent"])
                return fromId == peerAgentId || toId == peerAgentId
            }
            return Array(filtered.suffix(limit))
        }
    }

    public func deleteAgentAutomation(id: String, automationId: String) async throws {
        _ = try await rpc("deleteAgentAutomation", args: .object([
            "id": .string(id),
            "automationId": .string(automationId),
        ]))
    }

    // MARK: - Canvases

    public func listCanvases(agentId: String) async throws -> [CanvasItem] {
        let json = try await getJSON("/local/canvases?agentId=\(urlQueryValueEscaped(agentId))")
        return (json["canvases"]?.array ?? []).compactMap(CanvasItem.init(json:))
    }

    public func getCanvas(id: String) async throws -> CanvasItem? {
        let json = try await getJSON("/local/canvases/\(urlPathSegmentEscaped(id))")
        if let inner = json["canvas"] {
            return CanvasItem(json: inner)
        }
        return CanvasItem(json: json)
    }

    public func setCanvasVisibility(id: String, visibility: String) async throws -> CanvasItem {
        let json = try await sendJSON(
            "POST",
            path: "/local/canvases/\(urlPathSegmentEscaped(id))/visibility",
            body: .object(["visibility": .string(visibility)])
        )
        if let inner = json["canvas"], let item = CanvasItem(json: inner) {
            return item
        }
        if let item = CanvasItem(json: json) {
            return item
        }
        throw RokBotError.invalidResponse("Missing canvas in setCanvasVisibility response")
    }

    private nonisolated static let urlPathSegmentAllowed: CharacterSet = {
        var allowed = CharacterSet.urlPathAllowed
        allowed.remove(charactersIn: "/?#&=%+\\")
        allowed.subtract(CharacterSet.controlCharacters)
        return allowed
    }()

    private nonisolated static let urlQueryValueAllowed: CharacterSet = {
        var allowed = CharacterSet.urlQueryAllowed
        allowed.remove(charactersIn: "&=+#?/%")
        allowed.subtract(CharacterSet.controlCharacters)
        return allowed
    }()

    nonisolated static func urlPathSegmentEscaped(_ s: String) -> String {
        if s == "." { return "%2E" }
        if s == ".." { return "%2E%2E" }
        return s.addingPercentEncoding(withAllowedCharacters: urlPathSegmentAllowed) ?? s
    }

    nonisolated static func urlQueryValueEscaped(_ s: String) -> String {
        s.addingPercentEncoding(withAllowedCharacters: urlQueryValueAllowed) ?? s
    }

    private nonisolated static func validatedPathSegment(_ value: String, label: String) throws -> String {
        guard !value.isEmpty,
              !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              value != ".",
              !value.contains(".."),
              !value.contains("/"),
              !value.contains("\\"),
              !value.unicodeScalars.contains(where: { $0.value == 0 || CharacterSet.controlCharacters.contains($0) }),
              let escaped = value.addingPercentEncoding(withAllowedCharacters: urlPathSegmentAllowed),
              !escaped.isEmpty else {
            throw RokBotError.validation("Invalid \(label)")
        }
        return escaped
    }

    private func fetchCanvasHTML(path: String, requiresAuth: Bool) async throws -> String? {
        let req = try buildRequest(method: "GET", path: path, requiresAuth: requiresAuth)
        do {
            let (data, _) = try await execute(req)
            return String(data: data, encoding: .utf8)
        } catch let err as RokBotError {
            if case .httpStatus = err {
                return nil
            }
            throw err
        }
    }

    public func fetchCanvasFrameHTML(canvasId: String, theme: String = "light") async throws -> String? {
        let escapedId = try Self.validatedPathSegment(canvasId, label: "canvasId")
        let path = "/canvas/app/\(escapedId)/frame?theme=\(urlQueryValueEscaped(theme))"
        return try await fetchCanvasHTML(path: path, requiresAuth: true)
    }

    public func fetchPublicCanvasHTML(token: String, theme: String = "light") async throws -> String? {
        let escapedToken = try Self.validatedPathSegment(token, label: "token")
        let path = "/canvas/\(escapedToken)?theme=\(urlQueryValueEscaped(theme))"
        return try await fetchCanvasHTML(path: path, requiresAuth: false)
    }

    // MARK: - `/local/*` Routes (§3)

    public func getLocalStatus() async throws -> JSONValue { try await getJSON("/local/status") }

    public func fetchWidgetDeck(
        timeZone: String = TimeZone.current.identifier,
        context: String = "default",
        limit: Int = 6
    ) async throws -> WidgetDeckSnapshot? {
        let qTz = urlQueryValueEscaped(timeZone)
        let qCtx = urlQueryValueEscaped(context)
        let clampedLimit = max(1, min(12, limit))
        let json = try await getJSON("/local/widget/deck?tz=\(qTz)&ctx=\(qCtx)&limit=\(clampedLimit)")
        return WidgetDeckSnapshot(json: json)
    }

    public func getModelSummary() async throws -> ModelSummaryResponse {
        do {
            let json = try await getJSON("/local/model/summary")
            return ModelSummaryResponse(json: json)
        } catch let err as RokBotError where err.statusCode == 404 || err.statusCode == 405 || err.statusCode == 501 {
            do {
                let raw = try await getJSON("/local/model")
                return Self.synthesizeModelSummary(fromLegacy: raw)
            } catch let inner as RokBotError where inner.statusCode == 404 || inner.statusCode == 405 || inner.statusCode == 501 {
                return ModelSummaryResponse(ok: false, canEditDefaultRoute: false)
            }
        }
    }

    private static func synthesizeModelSummary(fromLegacy raw: JSONValue) -> ModelSummaryResponse {
        let cfg = raw["config"] ?? raw
        let providersArr = cfg["providers"]?.array ?? []
        let profilesArr = cfg["profiles"]?.array ?? []
        var providerById: [String: JSONValue] = [:]
        for p in providersArr {
            if let pid = p["id"]?.string, !pid.isEmpty {
                providerById[pid] = p
            }
        }
        var summaryProfiles: [ModelSummaryProfile] = []
        for p in profilesArr {
            guard let id = p["id"]?.string, !id.isEmpty else { continue }
            let providerId = p["providerId"]?.string ?? ""
            let model = p["model"]?.string ?? ""
            let name = p["name"]?.string.flatMap { $0.isEmpty ? nil : $0 } ?? (model.isEmpty ? id : model)
            let prov = providerById[providerId]
            let provNameRaw: String = prov?["name"]?.string ?? ""
            let provName: String = provNameRaw.isEmpty ? providerId : provNameRaw
            let authType: String = prov?["authType"]?.string ?? "api-key"
            let accountLabel: String? = prov?["accountLabel"]?.string
            let oauthStatus: String? = prov?["oauthStatus"]?.string
            let oauthExpiresAtMs: Double? = prov?["oauthExpiresAtMs"]?.double
            let efforts: [String] = p["efforts"]?.array?.compactMap { $0.string } ?? []
            let profileItem = ModelSummaryProfile(
                id: id,
                name: name,
                providerId: providerId,
                providerName: provName,
                model: model,
                authType: authType,
                efforts: efforts,
                accountLabel: accountLabel,
                oauthStatus: oauthStatus,
                oauthExpiresAtMs: oauthExpiresAtMs
            )
            summaryProfiles.append(profileItem)
        }
        let defaultRoute = cfg["defaultRoute"].flatMap { $0 == .null ? nil : ModelRoute(json: $0) }
        var botRoutes: [String: ModelRoute] = [:]
        if let br = cfg["botRoutes"]?.object {
            for (aid, rv) in br {
                if rv != .null {
                    botRoutes[aid] = ModelRoute(json: rv)
                }
            }
        }
        let voiceCallRoute = cfg["scenarioRoutes"]?["voiceCall"].flatMap { $0 == .null ? nil : ModelRoute(json: $0) }
        var botVoiceRoutes: [String: ModelRoute] = [:]
        if let bvr = cfg["botVoiceRoutes"]?.object {
            for (aid, rv) in bvr {
                if rv != .null {
                    botVoiceRoutes[aid] = ModelRoute(json: rv)
                }
            }
        }
        let rev = raw["reload"]?["revision"]?.string ?? "0"
        let canEdit = raw["canConfigureModel"]?.bool ?? false
        return ModelSummaryResponse(
            ok: raw["ok"]?.bool ?? true,
            revision: rev,
            defaultRoute: defaultRoute,
            botRoutes: botRoutes,
            voiceCallRoute: voiceCallRoute,
            botVoiceRoutes: botVoiceRoutes,
            profiles: summaryProfiles,
            canEditDefaultRoute: canEdit
        )
    }

    private static func coerceLegacyEffort(profileId: String, requested: String?, profiles: [JSONValue]) -> String {
        let valid = Set(
            profiles
                .first { $0["id"]?.string == profileId }?["efforts"]?.array?
                .compactMap { $0.string } ?? []
        )
        let trimmed = requested?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !trimmed.isEmpty && (trimmed == "default" || valid.isEmpty || valid.contains(trimmed)) {
            return trimmed
        }
        return "default"
    }

    public func setBotModelRoute(
        agentId: String,
        profileId: String?,
        effort: String? = nil
    ) async throws -> SetBotModelRouteResult {
        var body: [String: JSONValue] = [:]
        if let profileId, !profileId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            body["profileId"] = .string(profileId)
        } else {
            body["profileId"] = .null
        }
        if let effort, !effort.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            body["effort"] = .string(effort)
        }
        do {
            let json = try await sendJSON(
                "POST",
                path: "/local/agents/\(urlPathSegmentEscaped(agentId))/model",
                body: .object(body)
            )
            return SetBotModelRouteResult(json: json, fallbackAgentId: agentId)
        } catch let err as RokBotError where err.statusCode == 404 || err.statusCode == 405 || err.statusCode == 501 {
            let raw = try await getJSON("/local/model")
            var cfg = raw["config"]?.object ?? raw.object ?? [:]
            let profiles = cfg["profiles"]?.array ?? []
            var botRoutes = cfg["botRoutes"]?.object ?? [:]
            var nextRoute: ModelRoute? = nil
            if let pid = profileId?.trimmingCharacters(in: .whitespacesAndNewlines), !pid.isEmpty {
                let existing = botRoutes[agentId]?.object
                let eff = Self.coerceLegacyEffort(profileId: pid, requested: effort ?? existing?["effort"]?.string, profiles: profiles)
                let fallbacks = existing?["fallbacks"] ?? .array([])
                let routeVal: JSONValue = .object(["profileId": .string(pid), "effort": .string(eff), "fallbacks": fallbacks])
                botRoutes[agentId] = routeVal
                nextRoute = ModelRoute(json: routeVal)
            } else {
                botRoutes.removeValue(forKey: agentId)
            }
            let isMember = raw["scope"]?.string?.lowercased() == "member"
            let payload: JSONValue
            if isMember {
                payload = .object(["botRoutes": .object(botRoutes)])
            } else {
                cfg["botRoutes"] = .object(botRoutes)
                if raw["routingMigrated"]?.bool == true {
                    cfg["migrateLegacyRouting"] = .bool(true)
                }
                payload = .object(cfg)
            }
            let saved = try await sendJSON("PUT", path: "/local/model", body: payload, includeAdmin: !isMember)
            let rev = saved["reload"]?["revision"]?.string ?? raw["reload"]?["revision"]?.string ?? "0"
            return SetBotModelRouteResult(
                ok: true,
                agentId: agentId,
                applied: "next_turn",
                wasBusy: false,
                route: nextRoute,
                revision: rev
            )
        }
    }

    public func setBotVoiceModelRoute(
        agentId: String,
        profileId: String?,
        effort: String? = nil
    ) async throws -> SetBotVoiceModelRouteResult {
        var body: [String: JSONValue] = [:]
        if let profileId, !profileId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            body["profileId"] = .string(profileId)
        } else {
            body["profileId"] = .null
        }
        if let effort, !effort.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            body["effort"] = .string(effort)
        }
        do {
            let json = try await sendJSON(
                "POST",
                path: "/local/agents/\(urlPathSegmentEscaped(agentId))/voice-model",
                body: .object(body)
            )
            return SetBotVoiceModelRouteResult(json: json, fallbackAgentId: agentId)
        } catch let err as RokBotError where err.statusCode == 404 || err.statusCode == 405 || err.statusCode == 501 {
            let raw = try await getJSON("/local/model")
            var cfg = raw["config"]?.object ?? raw.object ?? [:]
            let profiles = cfg["profiles"]?.array ?? []
            var botVoiceRoutes = cfg["botVoiceRoutes"]?.object ?? [:]
            var nextRoute: ModelRoute? = nil
            if let pid = profileId?.trimmingCharacters(in: .whitespacesAndNewlines), !pid.isEmpty {
                let existing = botVoiceRoutes[agentId]?.object
                let eff = Self.coerceLegacyEffort(profileId: pid, requested: effort ?? existing?["effort"]?.string, profiles: profiles)
                let routeVal: JSONValue = .object(["profileId": .string(pid), "effort": .string(eff)])
                botVoiceRoutes[agentId] = routeVal
                nextRoute = ModelRoute(json: routeVal)
            } else {
                botVoiceRoutes.removeValue(forKey: agentId)
            }
            cfg["botVoiceRoutes"] = .object(botVoiceRoutes)
            if raw["routingMigrated"]?.bool == true {
                cfg["migrateLegacyRouting"] = .bool(true)
            }
            let saved = try await sendJSON("PUT", path: "/local/model", body: .object(cfg), includeAdmin: true)
            let rev = saved["reload"]?["revision"]?.string ?? raw["reload"]?["revision"]?.string ?? "0"
            return SetBotVoiceModelRouteResult(
                ok: true,
                agentId: agentId,
                route: nextRoute,
                revision: rev
            )
        }
    }

    public func setDefaultModelRoute(
        profileId: String?,
        effort: String? = nil
    ) async throws -> SetDefaultModelRouteResult {
        var body: [String: JSONValue] = [:]
        if let profileId, !profileId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            body["profileId"] = .string(profileId)
        } else {
            body["profileId"] = .null
        }
        if let effort, !effort.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            body["effort"] = .string(effort)
        }
        do {
            let json = try await sendJSON(
                "POST",
                path: "/local/model/default-route",
                body: .object(body),
                includeAdmin: true
            )
            return SetDefaultModelRouteResult(json: json)
        } catch let err as RokBotError where err.statusCode == 404 || err.statusCode == 405 || err.statusCode == 501 {
            let raw = try await getJSON("/local/model")
            var cfg = raw["config"]?.object ?? raw.object ?? [:]
            let profiles = cfg["profiles"]?.array ?? []
            var nextDefault: ModelRoute? = nil
            let nextDefaultVal: JSONValue
            if let pid = profileId?.trimmingCharacters(in: .whitespacesAndNewlines), !pid.isEmpty {
                let existing = cfg["defaultRoute"]?.object
                let eff = Self.coerceLegacyEffort(profileId: pid, requested: effort ?? existing?["effort"]?.string, profiles: profiles)
                let fallbacks = existing?["fallbacks"] ?? .array([])
                nextDefaultVal = .object(["profileId": .string(pid), "effort": .string(eff), "fallbacks": fallbacks])
                nextDefault = ModelRoute(json: nextDefaultVal)
            } else {
                nextDefaultVal = .null
            }
            let isMember = raw["scope"]?.string?.lowercased() == "member"
            let payload: JSONValue
            if isMember {
                payload = .object(["userDefaultRoute": nextDefaultVal])
            } else {
                cfg["defaultRoute"] = nextDefaultVal
                if raw["routingMigrated"]?.bool == true {
                    cfg["migrateLegacyRouting"] = .bool(true)
                }
                payload = .object(cfg)
            }
            let saved = try await sendJSON("PUT", path: "/local/model", body: payload, includeAdmin: !isMember)
            let rev = saved["reload"]?["revision"]?.string ?? raw["reload"]?["revision"]?.string ?? "0"
            return SetDefaultModelRouteResult(ok: true, defaultRoute: nextDefault, revision: rev)
        }
    }

    public func forceModelReload() async throws -> JSONValue {
        try await sendJSON("POST", path: "/local/model/reload/force", body: .object([:]), includeAdmin: true)
    }

    @discardableResult
    public func refreshModelOAuth(profileId: String? = nil, providerId: String? = nil) async throws -> JSONValue {
        var body: [String: JSONValue] = [:]
        if let profileId {
            let trimmed = profileId.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                body["profileId"] = .string(trimmed)
            }
        }
        if let providerId {
            let trimmed = providerId.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                body["providerId"] = .string(trimmed)
            }
        }
        return try await sendJSON("POST", path: "/local/model/oauth/refresh", body: .object(body), includeAdmin: true)
    }

    // MARK: - Cross-Device Per-Bot Draft Sync (Round 4 Track D4)

    public struct RemoteAgentDraft: Sendable, Equatable {
        public var agentId: String
        public var text: String
        public var replyTo: String?
        public var updatedAtMs: Double

        public init(agentId: String, text: String, replyTo: String? = nil, updatedAtMs: Double = 0) {
            self.agentId = agentId
            self.text = text
            self.replyTo = replyTo
            self.updatedAtMs = updatedAtMs
        }

        public init?(json: JSONValue, fallbackAgentId: String = "") {
            let draftObj = json["draft"]?.object != nil ? json["draft"]! : json
            guard let text = draftObj["text"]?.string else { return nil }
            self.init(
                agentId: draftObj["agentId"]?.text ?? fallbackAgentId,
                text: text,
                replyTo: draftObj["replyTo"]?.text,
                updatedAtMs: draftObj["updatedAtMs"]?.double ?? 0
            )
        }
    }

    public func getAgentDraft(agentId: String) async throws -> RemoteAgentDraft? {
        let json = try await getJSON("/local/agents/\(urlPathSegmentEscaped(agentId))/draft")
        return RemoteAgentDraft(json: json, fallbackAgentId: agentId)
    }

    @discardableResult
    public func saveAgentDraft(agentId: String, text: String, replyTo: String? = nil) async throws -> RemoteAgentDraft? {
        var body: [String: JSONValue] = ["text": .string(text)]
        if let replyTo, !replyTo.isEmpty {
            body["replyTo"] = .string(replyTo)
        } else {
            body["replyTo"] = .null
        }
        let json = try await sendJSON(
            "PUT",
            path: "/local/agents/\(urlPathSegmentEscaped(agentId))/draft",
            body: .object(body)
        )
        return RemoteAgentDraft(json: json, fallbackAgentId: agentId)
    }

    public func clearAgentDraft(agentId: String) async throws {
        _ = try await sendJSON(
            "DELETE",
            path: "/local/agents/\(urlPathSegmentEscaped(agentId))/draft",
            body: nil
        )
    }

    // MARK: - Activity Inbox & RerunFromCard (Track D3)

    public func getActivityInbox(
        status: String? = nil,
        agentId: String? = nil,
        limit: Int = 50
    ) async throws -> [ActivityInboxItem] {
        var queryItems: [String] = ["limit=\(max(1, min(200, limit)))"]
        if let status, !status.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            queryItems.append("status=\(urlQueryValueEscaped(status))")
        }
        if let agentId, !agentId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            queryItems.append("agentId=\(urlQueryValueEscaped(agentId))")
        }
        let path = "/local/activity-inbox?\(queryItems.joined(separator: "&"))"
        let json = try await getJSON(path)
        let rawItems = json["items"]?.array ?? json.array ?? []
        return rawItems.compactMap(ActivityInboxItem.init(json:))
    }

    public func markAllActivityInboxRead() async throws {
        _ = try await sendJSON("POST", path: "/local/activity-inbox/read-all", body: .object([:]))
    }

    @discardableResult
    public func setActivityInboxState(
        id: String,
        state: String,
        resolution: String? = nil
    ) async throws -> ActivityInboxItem? {
        var body: [String: JSONValue] = ["state": .string(state)]
        if let resolution, !resolution.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            body["resolution"] = .string(resolution)
        }
        let json = try await sendJSON(
            "POST",
            path: "/local/activity-inbox/\(urlPathSegmentEscaped(id))/state",
            body: .object(body)
        )
        if let itemJson = json["item"] {
            return ActivityInboxItem(json: itemJson)
        }
        return ActivityInboxItem(json: json)
    }

    @discardableResult
    public func rerunAutomationFromCard(
        automationId: String,
        agentId: String? = nil
    ) async throws -> JSONValue {
        var body: [String: JSONValue] = [:]
        if let agentId, !agentId.isEmpty {
            body["agentId"] = .string(agentId)
        }
        return try await sendJSON(
            "POST",
            path: "/local/automations/\(urlPathSegmentEscaped(automationId))/rerun",
            body: .object(body)
        )
    }

    public func getModelConfig() async throws -> JSONValue {
        do {
            return try await getJSON("/local/model", includeAdmin: true)
        } catch let err as RokBotError where err.statusCode == 404 || err.statusCode == 405 || err.statusCode == 501 {
            return .object(["ok": .bool(false), "configured": .bool(false), "canConfigureModel": .bool(false)])
        }
    }
    public func putModelConfig(_ config: JSONValue) async throws -> JSONValue { try await sendJSON("PUT", path: "/local/model", body: config, includeAdmin: true) }
    public func fetchModelCatalog(providerId: String? = nil) async throws -> JSONValue {
        var body: [String: JSONValue] = [:]
        if let providerId { body["providerId"] = .string(providerId) }
        return try await sendJSON("POST", path: "/local/model/catalog", body: .object(body), includeAdmin: true)
    }
    public func testModelConfig(profileId: String?) async throws -> JSONValue {
        var body: [String: JSONValue] = [:]
        if let profileId { body["profileId"] = .string(profileId) }
        return try await sendJSON("POST", path: "/local/model/test", body: .object(body), includeAdmin: true)
    }

    public func getFreeModelPresets() async throws -> [FreeModelPreset] {
        let json = try await getJSON("/local/models/presets")
        return (json["presets"]?.array ?? []).compactMap(FreeModelPreset.init(json:))
    }

    public func quickConnectModelPreset(
        presetId: String,
        apiKey: String?,
        baseUrl: String?,
        model: String?,
        setAsDefault: Bool
    ) async throws -> QuickConnectResponse {
        var body: [String: JSONValue] = [
            "presetId": .string(presetId),
            "setAsDefault": .bool(setAsDefault),
        ]
        if let apiKey, !apiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            body["apiKey"] = .string(apiKey.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        if let baseUrl, !baseUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            body["baseUrl"] = .string(baseUrl.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        if let model, !model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            body["model"] = .string(model.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        let json = try await sendJSON("POST", path: "/local/models/quick-connect", body: .object(body), includeAdmin: true)
        return QuickConnectResponse(json: json)
    }

    public func getContextInspection(
        agentId: String,
        includeItems: Bool = false,
        workerId: String? = nil
    ) async throws -> JSONValue {
        let q = includeItems ? "1" : "0"
        var path = "/local/context/\(urlPathSegmentEscaped(agentId))?includeItems=\(q)&category=all"
        if let workerId, !workerId.isEmpty {
            path += "&workerId=\(urlQueryValueEscaped(workerId))"
        }
        return try await getJSON(path)
    }

    public func compactContext(
        agentId: String,
        force: Bool = true,
        scope: String? = nil,
        resetIdleWorkers: Bool? = nil
    ) async throws -> JSONValue {
        var body: [String: JSONValue] = ["force": .bool(force)]
        if let scope, !scope.isEmpty {
            body["scope"] = .string(scope)
        }
        if let resetIdleWorkers {
            body["resetIdleWorkers"] = .bool(resetIdleWorkers)
        }
        return try await sendJSON(
            "POST",
            path: "/local/context/\(urlPathSegmentEscaped(agentId))/compact",
            body: .object(body),
            timeout: 300
        )
    }

    public func slimContext(agentId: String, keepRecentMessages: Int? = nil) async throws -> JSONValue {
        var payload: [String: JSONValue] = [:]
        if let keepRecentMessages {
            payload["keepRecentMessages"] = .number(Double(keepRecentMessages))
        }
        return try await sendJSON(
            "POST",
            path: "/local/context/\(urlPathSegmentEscaped(agentId))/slim",
            body: .object(payload),
            timeout: 300
        )
    }

    public func compactWorkerContext(agentId: String, subagentId: String? = nil) async throws -> JSONValue {
        let path: String
        if let subagentId, !subagentId.isEmpty {
            path = "/local/context/\(urlPathSegmentEscaped(agentId))/workers/\(urlPathSegmentEscaped(subagentId))/compact"
        } else {
            path = "/local/context/\(urlPathSegmentEscaped(agentId))/workers/compact"
        }
        return try await sendJSON(
            "POST",
            path: path,
            body: .object([:]),
            timeout: 180
        )
    }

    public func resetWorkerContext(agentId: String, subagentId: String? = nil) async throws -> JSONValue {
        let path: String
        if let subagentId, !subagentId.isEmpty {
            path = "/local/context/\(urlPathSegmentEscaped(agentId))/workers/\(urlPathSegmentEscaped(subagentId))/reset"
        } else {
            path = "/local/context/\(urlPathSegmentEscaped(agentId))/workers/reset"
        }
        return try await sendJSON(
            "POST",
            path: path,
            body: .object([:]),
            timeout: 60
        )
    }

    public func getProactiveSettings() async throws -> ProactiveSettingsBundle {
        let json = try await getJSON("/local/proactive/settings", retryOnceOnTransportReset: true)
        return ProactiveModelsParser.parseSettings(json)
    }

    public func updateProactiveSettings(_ settings: JSONValue) async throws -> ProactiveSettingsBundle {
        let json = try await sendJSON("PUT", path: "/local/proactive/settings", body: settings, timeout: 20)
        return ProactiveModelsParser.parseSettings(json)
    }

    public func getProactiveHistory(agentId: String? = nil, limit: Int = 25) async throws -> [ProactiveLogItem] {
        var path = "/local/proactive/history?limit=\(max(1, limit))"
        if let agentId, !agentId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            path += "&agentId=\(urlQueryValueEscaped(agentId.trimmingCharacters(in: .whitespacesAndNewlines)))"
        }
        let json = try await getJSON(path, retryOnceOnTransportReset: true)
        return ProactiveModelsParser.parseHistory(json)
    }

    public func triggerProactiveCheckIn(agentId: String, promptHint: String? = nil) async throws -> ProactiveTriggerResult {
        var body: [String: JSONValue] = [:]
        if let hint = promptHint?.trimmingCharacters(in: .whitespacesAndNewlines), !hint.isEmpty {
            body["promptHint"] = .string(hint)
        }
        let json = try await sendJSON(
            "POST",
            path: "/local/proactive/\(urlPathSegmentEscaped(agentId))/trigger",
            body: .object(body),
            timeout: 90
        )
        return ProactiveTriggerResult(
            decision: json["decision"]?.text ?? "silent",
            preview: json["preview"]?.text ?? ""
        )
    }

    public func getTasksOverview() async throws -> JSONValue {
        try await getJSON("/local/tasks/overview")
    }

    public func getAgentTaskProgress(agentId: String) async throws -> JSONValue {
        try await getJSON("/local/tasks/\(urlPathSegmentEscaped(agentId))")
    }

    public func nudgeAgentTask(agentId: String, message: String? = nil) async throws -> JSONValue {
        var body: [String: JSONValue] = [:]
        if let message = message?.trimmingCharacters(in: .whitespacesAndNewlines), !message.isEmpty {
            body["message"] = .string(message)
        }
        return try await sendJSON("POST", path: "/local/tasks/\(urlPathSegmentEscaped(agentId))/nudge", body: .object(body), timeout: 30)
    }

    public func fetchSuggestions(
        agentId: String,
        lastEntryId: String? = nil,
        locale: String? = nil,
        prefetch: Bool = false,
        quotes: [(String, String)] = [],
        refresh: Bool = false,
        excludeSuggestions: [String] = []
    ) async throws -> JSONValue {
        var body: [String: JSONValue] = ["agentId": .string(agentId)]
        if prefetch { body["prefetch"] = .bool(true) }
        if refresh { body["refresh"] = .bool(true) }
        if !excludeSuggestions.isEmpty {
            body["excludeSuggestions"] = .array(excludeSuggestions.map(JSONValue.string))
        }
        if let lastEntryId, !lastEntryId.isEmpty { body["lastEntryId"] = .string(lastEntryId) }
        if let locale, !locale.isEmpty { body["locale"] = .string(locale) }
        if !quotes.isEmpty {
            body["quotes"] = .array(quotes.map { id, text in
                .object(["id": .string(id), "text": .string(text)])
            })
        }
        return try await sendJSON("POST", path: "/local/suggestions", body: .object(body))
    }

    public func fetchCompletion(agentId: String, text: String) async throws -> String? {
        let res = try await sendJSON("POST", path: "/local/suggestions/complete", body: .object([
            "agentId": .string(agentId),
            "text": .string(text),
        ]))
        return res["completion"]?.text
    }

    public func postSuggestionFeedback(agentId: String, action: String, text: String, shown: [String]) async throws {
        _ = try await sendJSON("POST", path: "/local/suggestions/feedback", body: .object([
            "agentId": .string(agentId),
            "action": .string(action),
            "text": .string(text),
            "shown": .array(shown.map(JSONValue.string)),
        ]))
    }

    public func getSuggestionSettings() async throws -> JSONValue { try await getJSON("/local/suggestions/settings") }
    public func fetchSuggestionSettings() async throws -> SuggestionSettings {
        SuggestionSettings(json: try await getSuggestionSettings())
    }
    public func putSuggestionSettings(_ body: JSONValue) async throws -> JSONValue { try await sendJSON("PUT", path: "/local/suggestions/settings", body: body) }
    public func updateSuggestionSettings(
        enabled: Bool? = nil,
        aiEnabled: Bool? = nil,
        completionEnabled: Bool? = nil,
        learningEnabled: Bool? = nil,
        localCompletionEnabled: Bool? = nil,
        displayStyle: String? = nil
    ) async throws -> SuggestionSettings {
        var obj: [String: JSONValue] = [:]
        if let enabled { obj["enabled"] = .bool(enabled) }
        if let aiEnabled { obj["aiEnabled"] = .bool(aiEnabled) }
        if let completionEnabled { obj["completionEnabled"] = .bool(completionEnabled) }
        if let learningEnabled { obj["learningEnabled"] = .bool(learningEnabled) }
        if let localCompletionEnabled { obj["localCompletionEnabled"] = .bool(localCompletionEnabled) }
        if let displayStyle { obj["displayStyle"] = .string(displayStyle) }
        let json = try await putSuggestionSettings(.object(obj))
        return SuggestionSettings(json: json)
    }
    public func addQuickPhrase(text: String) async throws -> JSONValue { try await sendJSON("POST", path: "/local/suggestions/phrases", body: .object(["text": .string(text)])) }
    public func addQuickPhraseResponse(text: String) async throws -> QuickPhrasesResponse {
        QuickPhrasesResponse(json: try await addQuickPhrase(text: text))
    }
    public func updateQuickPhrase(id: String, text: String) async throws -> QuickPhrasesResponse {
        let json = try await sendJSON("PUT", path: "/local/suggestions/phrases/\(urlPathSegmentEscaped(id))", body: .object(["text": .string(text)]))
        return QuickPhrasesResponse(json: json)
    }
    public func deleteQuickPhrase(id: String) async throws -> JSONValue { try await sendJSON("DELETE", path: "/local/suggestions/phrases/\(urlPathSegmentEscaped(id))", body: nil) }
    public func deleteQuickPhraseResponse(id: String) async throws -> QuickPhrasesResponse {
        QuickPhrasesResponse(json: try await deleteQuickPhrase(id: id))
    }
    public func reorderQuickPhrases(ids: [String]) async throws -> QuickPhrasesResponse {
        let json = try await sendJSON("PUT", path: "/local/suggestions/phrases/reorder", body: .object([
            "ids": .array(ids.map(JSONValue.string))
        ]))
        return QuickPhrasesResponse(json: json)
    }
    public func clearSuggestionHabits() async throws {
        _ = try await sendJSON("DELETE", path: "/local/suggestions/habits", body: nil)
    }

    public func listDeletableMessages(agentId: String, limit: Int = 200) async throws -> [DeletableMessage] {
        let json = try await sendJSON("POST", path: "/local/messages/list", body: .object([
            "agentId": .string(agentId),
            "limit": .number(Double(limit)),
        ]))
        return (json["messages"]?.array ?? []).compactMap(DeletableMessage.init(json:))
    }

    public func deleteMessages(agentId: String, ids: [String]) async throws -> [String] {
        let json = try await sendJSON("POST", path: "/local/messages/delete", body: .object([
            "agentId": .string(agentId),
            "ids": .array(ids.map(JSONValue.string)),
        ]))
        return json["deletedIds"]?.array?.compactMap(\.string) ?? ids
    }

    public func listLibraryFiles(agentId: String) async throws -> [JSONValue] {
        (try await getJSON("/local/files?agentId=\(urlQueryValueEscaped(agentId))"))["files"]?.array ?? []
    }

    public func uploadLibraryFile(agentId: String, fileName: String, contentType: String?, data: Data) async throws -> JSONValue {
        let resolvedMime = (contentType?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
            ? contentType!
            : LibraryFileRouter.mimeType(for: fileName)
        let body: [String: JSONValue] = [
            "agentId": .string(agentId),
            "fileName": .string(fileName),
            "contentType": .string(resolvedMime),
            "base64": .string(data.base64EncodedString()),
        ]
        return try await sendJSON("POST", path: "/local/files", body: .object(body))
    }

    public func fetchLibraryFileContent(agentId: String, name: String) async throws -> (data: Data, contentType: String?) {
        let path = "/local/files/content?agentId=\(urlQueryValueEscaped(agentId))&name=\(urlQueryValueEscaped(name))"
        let req = try buildRequest(method: "GET", path: path, body: nil, timeout: 60)
        let (data, resp) = try await execute(req)
        return (data, resp.value(forHTTPHeaderField: "Content-Type"))
    }

    public func downloadLibraryFileToTempFile(
        agentId: String,
        name: String,
        sizeBytes: Int64? = nil,
        updatedAt: String? = nil
    ) async throws -> URL {
        let safeName = name.replacingOccurrences(of: "/", with: "_")
        let hostKey = currentHostCacheKey()
        let digest = MediaDiskCache.sha256Hex("lib|\(hostKey)|\(agentId)|\(name)|\(sizeBytes ?? -1)|\(updatedAt ?? "")")
        let dest = FileManager.default.temporaryDirectory
            .appendingPathComponent("rokbot_lib_\(digest.prefix(20))_\(safeName)")
        if let attrs = try? FileManager.default.attributesOfItem(atPath: dest.path),
           let size = (attrs[.size] as? NSNumber)?.int64Value,
           size > 0 {
            TemporaryAttachmentCachePruner.touch(dest)
            TemporaryAttachmentCachePruner.schedulePruneIfNeeded(excluding: [dest])
            return dest
        }
        let path = "/local/files/content?agentId=\(urlQueryValueEscaped(agentId))&name=\(urlQueryValueEscaped(name))"
        let req = try buildRequest(method: "GET", path: path, body: nil, timeout: 90)
        let part = dest.appendingPathExtension("part-\(UUID().uuidString.prefix(8))")
        defer { try? FileManager.default.removeItem(at: part) }
        let httpResp = try await executeDownload(req, to: part)
        guard (200...299).contains(httpResp.statusCode) else {
            throw RokBotError.httpStatus(httpResp.statusCode, RokBotError.defaultMessage(for: httpResp.statusCode))
        }
        let dir = dest.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        if FileManager.default.fileExists(atPath: dest.path) {
            try? FileManager.default.removeItem(at: dest)
        }
        try FileManager.default.moveItem(at: part, to: dest)
        TemporaryAttachmentCachePruner.schedulePruneIfNeeded(excluding: [dest])
        return dest
    }

    public func deleteLibraryFile(agentId: String, name: String) async throws {
        _ = try await sendJSON("DELETE", path: "/local/files", body: .object(["agentId": .string(agentId), "name": .string(name)]))
    }

    public func getPlugins() async throws -> JSONValue { try await getJSON("/local/plugins") }
    public func searchMarketplace(query: String = "") async throws -> JSONValue {
        try await getJSON("/local/plugins/marketplace?q=\(urlQueryValueEscaped(query))")
    }
    public func togglePlugin(machineId: String?, pluginId: String, enabled: Bool) async throws {
        var body: [String: JSONValue] = ["pluginId": .string(pluginId), "enabled": .bool(enabled)]
        if let machineId { body["machineId"] = .string(machineId) }
        _ = try await sendJSON("POST", path: "/local/plugins/marketplace/toggle", body: .object(body))
    }
    public func installPlugin(machineId: String?, pluginId: String) async throws {
        var body: [String: JSONValue] = ["pluginId": .string(pluginId)]
        if let machineId { body["machineId"] = .string(machineId) }
        _ = try await sendJSON("POST", path: "/local/plugins/marketplace/install", body: .object(body))
    }
    public func uninstallPlugin(machineId: String?, pluginId: String) async throws {
        var body: [String: JSONValue] = ["pluginId": .string(pluginId)]
        if let machineId { body["machineId"] = .string(machineId) }
        _ = try await sendJSON("POST", path: "/local/plugins/marketplace/uninstall", body: .object(body))
    }

    public func getPluginRuntime(agentId: String = "main") async throws -> PluginRuntimePayload {
        let json = try await getJSON("/local/plugins/runtime?agentId=\(urlQueryValueEscaped(agentId))")
        return PluginRuntimePayload(json: json)
    }

    public func getPluginMarketplace(query: String = "", category: String = "all") async throws -> [MarketplacePlugin] {
        let json = try await getJSON("/local/plugins/marketplace?q=\(urlQueryValueEscaped(query))&category=\(urlQueryValueEscaped(category))")
        let hiddenIds: Set<String> = [
            "hello-world",
            "workspace-notes",
            "quick-translate",
            "ui-aurora-theme",
            "prompt-studio",
            "workspace-metrics",
        ]
        // Legacy hosts omit `enabled` on marketplace items and may have stale marketplace caches;
        // merge live per-machine state and metadata from /local/plugins.
        var machineState: [String: (enabled: Bool, machineId: String?)] = [:]
        var machinePlugins: [String: MarketplacePlugin] = [:]
        if let pluginsJSON = try? await getJSON("/local/plugins") {
            for machine in pluginsJSON["machines"]?.array ?? [] {
                let mid = machine["machineId"]?.text
                for item in machine["plugins"]?.array ?? [] {
                    guard let pid = item["id"]?.text,
                          let enabled = item["enabled"]?.bool else { continue }
                    if hiddenIds.contains(pid) || pid.hasPrefix("mcp-") || pid == "cua-driver" { continue }
                    if let existing = machineState[pid] {
                        if !existing.enabled && enabled {
                            machineState[pid] = (enabled, mid)
                        }
                    } else {
                        machineState[pid] = (enabled, mid)
                    }
                    if machinePlugins[pid] == nil {
                        var syntheticObj = item.object ?? [:]
                        syntheticObj["installed"] = .bool(true)
                        syntheticObj["enabled"] = .bool(enabled)
                        if let mid { syntheticObj["machineId"] = .string(mid) }
                        if item["ui"]?.object != nil { syntheticObj["hasUi"] = .bool(true) }
                        if let built = MarketplacePlugin(json: .object(syntheticObj)) {
                            machinePlugins[pid] = built
                        }
                    }
                }
            }
        }
        var results = (json["items"]?.array ?? [])
            .compactMap(MarketplacePlugin.init(json:))
            .filter { !hiddenIds.contains($0.id) }
            .map { plugin in
                var p = plugin
                if let state = machineState[p.id] {
                    p.installed = true
                    p.enabled = state.enabled
                    p.machineId = state.machineId
                }
                if p.id == "coding-agents" {
                    p.name = PluginI18nText(zh: "编码工作台", en: "Coding Workbench")
                    p.description = PluginI18nText(
                        zh: "在本机并行驱动 Codex、Claude Code、Antigravity 编码会话：Git Worktree 隔离、实时流式输出、命令/文件改动审批、行级 Diff 与内置终端，可在手机端接力。",
                        en: "Run local Codex, Claude Code, and Antigravity coding sessions in parallel with Git Worktree isolation, live streaming, command/file approvals, inline diff review, built-in terminal, and mobile handoff."
                    )
                }
                return p
            }
        let existingIds = Set(results.map(\.id))
        for (pid, var synthetic) in machinePlugins where !existingIds.contains(pid) {
            if let state = machineState[pid] {
                synthetic.enabled = state.enabled
                synthetic.machineId = state.machineId
            }
            if pid == "coding-agents" {
                synthetic.name = PluginI18nText(zh: "编码工作台", en: "Coding Workbench")
                synthetic.description = PluginI18nText(
                    zh: "在本机并行驱动 Codex、Claude Code、Antigravity 编码会话：Git Worktree 隔离、实时流式输出、命令/文件改动审批、行级 Diff 与内置终端，可在手机端接力。",
                    en: "Run local Codex, Claude Code, and Antigravity coding sessions in parallel with Git Worktree isolation, live streaming, command/file approvals, inline diff review, built-in terminal, and mobile handoff."
                )
            }
            results.append(synthetic)
        }
        return results
    }

    public func createCustomPlugin(
        manifest: JSONValue,
        config: [String: JSONValue]? = nil,
        enabled: Bool = true
    ) async throws -> InstalledPluginInfo? {
        var body: [String: JSONValue] = [
            "manifest": manifest,
            "enabled": .bool(enabled),
        ]
        if let config { body["config"] = .object(config) }
        let json = try await sendJSON("POST", path: "/local/plugins/custom", body: .object(body))
        return json["plugin"].flatMap(InstalledPluginInfo.init(json:))
    }

    public func updatePluginConfig(pluginId: String, config: [String: JSONValue]) async throws -> JSONValue {
        try await sendJSON(
            "PATCH",
            path: "/local/plugins/\(urlPathSegmentEscaped(pluginId))/config",
            body: .object(["config": .object(config)])
        )
    }

    public func executePluginAction(
        pluginId: String,
        actionId: String? = nil,
        slotId: String? = nil,
        agentId: String? = nil,
        payload: [String: JSONValue]? = nil
    ) async throws -> PluginActionResult {
        var body: [String: JSONValue] = [:]
        if let actionId { body["actionId"] = .string(actionId) }
        if let slotId { body["slotId"] = .string(slotId) }
        if let agentId { body["agentId"] = .string(agentId) }
        if let payload { body["payload"] = .object(payload) }
        let json = try await sendJSON("POST", path: "/local/plugins/\(urlPathSegmentEscaped(pluginId))/action", body: .object(body))
        return PluginActionResult(json: json)
    }

    public func issuePluginUiTicket(pluginId: String) async throws -> (ticket: String, url: String) {
        let json = try await sendJSON("POST", path: "/local/plugins/ui-ticket", body: .object(["pluginId": .string(pluginId)]))
        return (json["ticket"]?.text ?? "", json["url"]?.text ?? "/plugin-ui/\(urlPathSegmentEscaped(pluginId))/")
    }

    // MARK: - AGY Remote & Coding Workbench

    public func listAgyMachines() async throws -> [AgyMachineInfo] {
        let json = try await getJSON("/local/plugins/agy-remote/machines")
        return (json["machines"]?.array ?? []).compactMap(AgyMachineInfo.init(json:))
    }

    public func getAgyLanPorts(machineId: String? = nil) async throws -> [AgyLanPortItem] {
        var payload: [String: JSONValue] = [:]
        if let machineId, !machineId.isEmpty { payload["machineId"] = .string(machineId) }
        let res = try await executePluginAction(
            pluginId: "agy-remote",
            actionId: "lan.ports",
            payload: payload.isEmpty ? nil : payload
        )
        return (res.data?["ports"]?.array ?? []).compactMap(AgyLanPortItem.init(json:))
    }

    public func toggleAgyCaffeinate(enabled: Bool, machineId: String? = nil) async throws -> Bool {
        var payload: [String: JSONValue] = ["enabled": .bool(enabled)]
        if let machineId, !machineId.isEmpty { payload["machineId"] = .string(machineId) }
        let res = try await executePluginAction(
            pluginId: "agy-remote",
            actionId: "caffeinate",
            payload: payload
        )
        return res.data?["enabled"]?.bool ?? enabled
    }

    public func listWorkbenchProxyMachines() async throws -> [WorkbenchProxyMachineInfo] {
        let json = try await getJSON("/local/plugins/coding-workbench/proxy-machines")
        return (json["machines"]?.array ?? []).compactMap(WorkbenchProxyMachineInfo.init(json:))
    }

    public func listWorkbenchMachines() async throws -> [WorkbenchMachineInfo] {
        let json = try await getJSON("/local/plugins/coding-workbench/machines")
        return (json["machines"]?.array ?? []).compactMap(WorkbenchMachineInfo.init(json:))
    }

    public func getWorkbenchSnapshot(machineId: String? = nil) async throws -> WorkbenchSnapshot {
        let qs = (machineId?.isEmpty == false) ? "?machineId=\(urlQueryValueEscaped(machineId!))" : ""
        let json = try await getJSON("/local/plugins/coding-workbench/snapshot\(qs)")
        return WorkbenchSnapshot(json: json)
    }

    public func detectWorkbenchEngines(machineId: String? = nil, force: Bool = true) async throws -> [WorkbenchEngineInfo] {
        var body: [String: JSONValue] = ["force": .bool(force)]
        if let machineId, !machineId.isEmpty { body["machineId"] = .string(machineId) }
        let json = try await sendJSON("POST", path: "/local/plugins/coding-workbench/detect-engines", body: .object(body))
        return (json["engines"]?.array ?? []).compactMap(WorkbenchEngineInfo.init(json:))
    }

    public func browseWorkbenchDirectory(path: String? = nil, machineId: String? = nil) async throws -> WorkbenchBrowseResult {
        var queryItems: [String] = []
        if let machineId, !machineId.isEmpty { queryItems.append("machineId=\(urlQueryValueEscaped(machineId))") }
        if let path, !path.isEmpty { queryItems.append("path=\(urlQueryValueEscaped(path))") }
        let qs = queryItems.isEmpty ? "" : "?\(queryItems.joined(separator: "&"))"
        let json = try await getJSON("/local/plugins/coding-workbench/browse\(qs)")
        return WorkbenchBrowseResult(json: json)
    }

    public func addWorkbenchProject(dirPath: String, machineId: String? = nil) async throws -> WorkbenchProject? {
        var body: [String: JSONValue] = ["dirPath": .string(dirPath)]
        if let machineId, !machineId.isEmpty { body["machineId"] = .string(machineId) }
        let json = try await sendJSON("POST", path: "/local/plugins/coding-workbench/projects", body: .object(body))
        return json["project"].flatMap(WorkbenchProject.init(json:))
    }

    public func removeWorkbenchProject(projectId: String, machineId: String? = nil) async throws {
        let qs = (machineId?.isEmpty == false) ? "?machineId=\(urlQueryValueEscaped(machineId!))" : ""
        _ = try await sendJSON("DELETE", path: "/local/plugins/coding-workbench/projects/\(urlPathSegmentEscaped(projectId))\(qs)", body: nil)
    }

    public func createWorkbenchThread(
        projectId: String,
        title: String? = nil,
        engine: String = "codex",
        model: String? = nil,
        effort: String? = nil,
        permissionMode: String = "acceptEdits",
        useWorktree: Bool = false,
        machineId: String? = nil
    ) async throws -> WorkbenchThread? {
        var body: [String: JSONValue] = [
            "projectId": .string(projectId),
            "engine": .string(engine),
            "permissionMode": .string(permissionMode),
            "useWorktree": .bool(useWorktree),
        ]
        if let title, !title.isEmpty { body["title"] = .string(title) }
        if let model, !model.isEmpty { body["model"] = .string(model) }
        if let effort, !effort.isEmpty { body["effort"] = .string(effort) }
        if let machineId, !machineId.isEmpty { body["machineId"] = .string(machineId) }
        let json = try await sendJSON("POST", path: "/local/plugins/coding-workbench/threads", body: .object(body))
        return json["thread"].flatMap(WorkbenchThread.init(json:))
    }

    public func deleteWorkbenchThread(threadId: String, machineId: String? = nil) async throws {
        let qs = (machineId?.isEmpty == false) ? "?machineId=\(urlQueryValueEscaped(machineId!))" : ""
        _ = try await sendJSON("DELETE", path: "/local/plugins/coding-workbench/threads/\(urlPathSegmentEscaped(threadId))\(qs)", body: nil)
    }

    public func sendWorkbenchTurn(
        threadId: String,
        prompt: String,
        engine: String,
        model: String? = nil,
        effort: String? = nil,
        permissionMode: String,
        machineId: String? = nil
    ) async throws {
        var body: [String: JSONValue] = [
            "prompt": .string(prompt),
            "engine": .string(engine),
            "permissionMode": .string(permissionMode),
        ]
        if let model, !model.isEmpty { body["model"] = .string(model) }
        if let effort, !effort.isEmpty { body["effort"] = .string(effort) }
        if let machineId, !machineId.isEmpty { body["machineId"] = .string(machineId) }
        _ = try await sendJSON(
            "POST",
            path: "/local/plugins/coding-workbench/threads/\(urlPathSegmentEscaped(threadId))/turn",
            body: .object(body)
        )
    }

    public func interruptWorkbenchThread(threadId: String, machineId: String? = nil) async throws {
        var body: [String: JSONValue] = [:]
        if let machineId, !machineId.isEmpty { body["machineId"] = .string(machineId) }
        _ = try await sendJSON(
            "POST",
            path: "/local/plugins/coding-workbench/threads/\(urlPathSegmentEscaped(threadId))/interrupt",
            body: .object(body)
        )
    }

    public func resolveWorkbenchApproval(
        approvalId: String,
        decision: String,
        machineId: String? = nil
    ) async throws -> Bool {
        var body: [String: JSONValue] = ["decision": .string(decision)]
        if let machineId, !machineId.isEmpty { body["machineId"] = .string(machineId) }
        let json = try await sendJSON(
            "POST",
            path: "/local/plugins/coding-workbench/approvals/\(urlPathSegmentEscaped(approvalId))",
            body: .object(body)
        )
        return json["resolved"]?.bool ?? false
    }

    public func getWorkbenchDiff(threadId: String, machineId: String? = nil) async throws -> [WorkbenchDiffFile] {
        let qs = (machineId?.isEmpty == false) ? "?machineId=\(urlQueryValueEscaped(machineId!))" : ""
        let json = try await getJSON("/local/plugins/coding-workbench/threads/\(urlPathSegmentEscaped(threadId))/diff\(qs)")
        return (json["diffs"]?.array ?? []).compactMap(WorkbenchDiffFile.init(json:))
    }

    public func discardWorkbenchFile(threadId: String, filePath: String, machineId: String? = nil) async throws -> [WorkbenchDiffFile] {
        var body: [String: JSONValue] = ["filePath": .string(filePath)]
        if let machineId, !machineId.isEmpty { body["machineId"] = .string(machineId) }
        let json = try await sendJSON(
            "POST",
            path: "/local/plugins/coding-workbench/threads/\(urlPathSegmentEscaped(threadId))/discard",
            body: .object(body)
        )
        return (json["diffs"]?.array ?? []).compactMap(WorkbenchDiffFile.init(json:))
    }

    public func commitWorkbench(threadId: String, message: String, machineId: String? = nil) async throws -> String {
        var body: [String: JSONValue] = ["message": .string(message)]
        if let machineId, !machineId.isEmpty { body["machineId"] = .string(machineId) }
        let json = try await sendJSON(
            "POST",
            path: "/local/plugins/coding-workbench/threads/\(urlPathSegmentEscaped(threadId))/commit",
            body: .object(body)
        )
        return json["commit"]?.text ?? ""
    }

    public func runWorkbenchCommand(threadId: String, command: String, machineId: String? = nil) async throws -> WorkbenchItem? {
        var body: [String: JSONValue] = ["command": .string(command)]
        if let machineId, !machineId.isEmpty { body["machineId"] = .string(machineId) }
        let json = try await sendJSON(
            "POST",
            path: "/local/plugins/coding-workbench/threads/\(urlPathSegmentEscaped(threadId))/command",
            body: .object(body)
        )
        return json["item"].flatMap(WorkbenchItem.init(json:))
    }

    public static let maxWorkbenchSSEBufferBytes = 16 * 1024 * 1024

    private func buildWorkbenchEventsRequest(machineId: String?) -> URLRequest? {
        guard let base = baseURL,
              let baseScheme = base.scheme?.lowercased(),
              (baseScheme == "http" || baseScheme == "https"),
              let baseHost = base.host, !baseHost.isEmpty else {
            return nil
        }
        let qs: String
        if let machineId, !machineId.isEmpty {
            qs = "?machineId=\(urlQueryValueEscaped(machineId))"
        } else {
            qs = ""
        }
        let pathWithQuery = "/local/plugins/coding-workbench/events\(qs)"
        guard let url = SSEStreamClient.buildStreamURL(baseURL: base, path: pathWithQuery),
              let scheme = url.scheme?.lowercased(),
              (scheme == "http" || scheme == "https"),
              let host = url.host, !host.isEmpty else {
            return nil
        }
        var req = URLRequest(url: url, timeoutInterval: 3600)
        req.httpMethod = "GET"
        req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        req.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
        req.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
        req.setValue("1", forHTTPHeaderField: "x-sand-slim-avatars")
        req.setValue("rokbot-ios/0.1", forHTTPHeaderField: "x-rokbot-client")
        if let token, !token.isEmpty, isPairedHostURL(url) {
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        return req
    }

    private nonisolated static func closeStreamBytes(_ bytes: URLSession.AsyncBytes) async {
        bytes.task.cancel()
        do {
            for try await _ in bytes {}
        } catch {
            // Expected NSURLErrorCancelled/CancellationError when closing early; draining releases Foundation's AsyncBytes task bridge so invalidateAndCancel() completes cleanly.
        }
    }

    public func streamWorkbenchEvents(machineId: String? = nil) -> AsyncStream<WorkbenchEvent> {
        return AsyncStream { continuation in
            let task = Task { [weak self] in
                guard let self else {
                    continuation.finish()
                    return
                }
                guard let req = await self.buildWorkbenchEventsRequest(machineId: machineId) else {
                    continuation.finish()
                    return
                }
                let activeSession = await self.currentOrCreateStreamSession()
                let maxBufferBytes = max(1, await self.maxWorkbenchSSEBufferBytesForTesting ?? Self.maxWorkbenchSSEBufferBytes)
                let taskDelegate: (any URLSessionTaskDelegate)? = (activeSession.delegate is RedirectSanitizingSessionDelegate)
                    ? nil
                    : RedirectSanitizingSessionDelegate.shared
                do {
                    let (bytes, response) = try await activeSession.bytes(for: req, delegate: taskDelegate)
                    var shouldTriggerUnauthorized = false
                    do {
                        if let httpRes = response as? HTTPURLResponse {
                            if httpRes.statusCode == 401 {
                                shouldTriggerUnauthorized = true
                            } else if (200..<300).contains(httpRes.statusCode) {
                                var parser = SSELineParser()
                                var lineBuffer = Data()
                                var frameBytes = 0

                                func emitIfWorkbench(_ frame: SSEFrame) {
                                    guard (frame.event == nil || frame.event == "workbench"),
                                          let data = frame.data.data(using: .utf8),
                                          let json = try? JSONValue.decode(data),
                                          let evJson = json["event"],
                                          let ev = WorkbenchEvent(json: evJson) else {
                                        return
                                    }
                                    continuation.yield(ev)
                                }

                                for try await byte in bytes {
                                    if Task.isCancelled { break }
                                    if byte == 0x0A {
                                        let line = String(data: lineBuffer, encoding: .utf8) ?? ""
                                        lineBuffer.removeAll(keepingCapacity: true)
                                        let stripped = line.hasSuffix("\r") ? String(line.dropLast()) : line
                                        if stripped.isEmpty {
                                            frameBytes = 0
                                        } else {
                                            frameBytes += stripped.utf8.count
                                            if frameBytes > maxBufferBytes {
                                                break
                                            }
                                        }
                                        if let frame = parser.feed(line: line) {
                                            frameBytes = 0
                                            emitIfWorkbench(frame)
                                        }
                                    } else {
                                        if lineBuffer.count >= maxBufferBytes {
                                            break
                                        }
                                        lineBuffer.append(byte)
                                    }
                                }

                                if !Task.isCancelled && !lineBuffer.isEmpty && lineBuffer.count <= maxBufferBytes,
                                   let tail = String(data: lineBuffer, encoding: .utf8),
                                   frameBytes + tail.utf8.count <= maxBufferBytes {
                                    if let frame = parser.feed(line: tail) {
                                        emitIfWorkbench(frame)
                                    }
                                    if let trailing = parser.flush() {
                                        emitIfWorkbench(trailing)
                                    }
                                } else if !Task.isCancelled && lineBuffer.isEmpty,
                                          let trailing = parser.flush() {
                                    emitIfWorkbench(trailing)
                                }
                            }
                        }
                    } catch {
                        await Self.closeStreamBytes(bytes)
                        throw error
                    }
                    await Self.closeStreamBytes(bytes)
                    if shouldTriggerUnauthorized {
                        await self.triggerUnauthorized()
                    }
                } catch {
                    // stream ended or cancelled
                }
                continuation.finish()
            }
            continuation.onTermination = { _ in
                task.cancel()
            }
        }
    }

    // MARK: - Webhooks (Round 16)

    public func listWebhooks(agentId: String? = nil) async throws -> [WebhookRecord] {
        let path: String
        if let agentId, !agentId.isEmpty {
            path = "/local/webhooks?agentId=\(urlQueryValueEscaped(agentId))"
        } else {
            path = "/local/webhooks"
        }
        let json = try await getJSON(path)
        return (json["webhooks"]?.array ?? []).compactMap(WebhookRecord.init(json:))
    }

    public func createWebhook(
        name: String,
        agentId: String?,
        direction: String,
        targetUrl: String?,
        events: [String],
        enabled: Bool = true
    ) async throws -> WebhookCreateResult {
        var body: [String: JSONValue] = [
            "name": .string(name),
            "direction": .string(direction),
            "events": .array(events.map(JSONValue.string)),
            "enabled": .bool(enabled),
        ]
        if let agentId, !agentId.isEmpty {
            body["agentId"] = .string(agentId)
        }
        if let targetUrl, !targetUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            body["targetUrl"] = .string(targetUrl.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        let json = try await sendJSON("POST", path: "/local/webhooks", body: .object(body))
        guard let result = WebhookCreateResult(json: json) else {
            throw RokBotError.invalidResponse("Malformed webhook response")
        }
        return result
    }

    public func updateWebhook(id: String, patch: [String: JSONValue]) async throws -> WebhookRecord? {
        let json = try await sendJSON("PATCH", path: "/local/webhooks/\(urlPathSegmentEscaped(id))", body: .object(patch))
        return json["webhook"].flatMap(WebhookRecord.init(json:))
    }

    public func deleteWebhook(id: String) async throws {
        _ = try await sendJSON("DELETE", path: "/local/webhooks/\(urlPathSegmentEscaped(id))", body: nil)
    }

    public func testWebhook(id: String) async throws -> WebhookDeliveryLog? {
        let json = try await sendJSON("POST", path: "/local/webhooks/\(urlPathSegmentEscaped(id))/test", body: .object([:]))
        return json["delivery"].flatMap(WebhookDeliveryLog.init(json:))
    }

    public func getWebhookLogs(id: String) async throws -> [WebhookDeliveryLog] {
        let json = try await getJSON("/local/webhooks/\(urlPathSegmentEscaped(id))/logs")
        return (json["logs"]?.array ?? []).compactMap(WebhookDeliveryLog.init(json:))
    }

    public func getConnectors() async throws -> JSONValue { try await getJSON("/local/connectors") }

    public func getConnectorsCatalog() async throws -> JSONValue {
        try await getJSON("/local/connectors/catalog")
    }

    public func installConnector(_ payload: [String: JSONValue]) async throws -> JSONValue {
        try await sendJSON("POST", path: "/local/connectors", body: .object(payload))
    }

    public func updateConnector(id: String, patch: [String: JSONValue]) async throws -> JSONValue {
        try await sendJSON("PATCH", path: "/local/connectors/\(urlPathSegmentEscaped(id))", body: .object(patch))
    }

    public func deleteConnector(id: String) async throws {
        _ = try await sendJSON("DELETE", path: "/local/connectors/\(urlPathSegmentEscaped(id))", body: nil)
    }

    public func testConnector(id: String) async throws -> ConnectorHealthResult {
        let json = try await sendJSON("POST", path: "/local/connectors/\(urlPathSegmentEscaped(id))/test", body: .object([:]))
        return ConnectorHealthResult(json: json, fallbackId: id)
    }

    public func toggleConnectorTool(connectorId: String, toolName: String, disabled: Bool) async throws {
        _ = try await sendJSON("POST", path: "/local/connectors/\(urlPathSegmentEscaped(connectorId))/tools/toggle", body: .object([
            "toolName": .string(toolName),
            "disabled": .bool(disabled),
        ]))
    }

    public func connectConnectorAccount(connectorId: String, label: String?, token: String?) async throws -> JSONValue {
        var body: [String: JSONValue] = [:]
        if let label, !label.isEmpty { body["label"] = .string(label) }
        if let token, !token.isEmpty { body["token"] = .string(token) }
        return try await sendJSON("POST", path: "/local/connectors/\(urlPathSegmentEscaped(connectorId))/accounts", body: .object(body))
    }

    public func authorizeConnector(
        id: String,
        returnTo: String = "client",
        accountKey: String? = nil,
        redirectUri: String? = nil
    ) async throws -> ConnectorOAuthStartResponse {
        var body: [String: JSONValue] = [
            "returnTo": .string(returnTo),
        ]
        if let accountKey, !accountKey.isEmpty {
            body["accountKey"] = .string(accountKey)
        }
        if let redirectUri, !redirectUri.isEmpty {
            body["redirectUri"] = .string(redirectUri)
        }
        let json = try await sendJSON("POST", path: "/local/connectors/\(urlPathSegmentEscaped(id))/authorize", body: .object(body))
        return ConnectorOAuthStartResponse(json: json)
    }

    public func completeConnectorOAuth(state: String, code: String) async throws {
        _ = try await rpc("completeMcpOAuth", args: .object([
            "stateId": .string(state),
            "authorizationCode": .string(code),
        ]))
    }

    public func removeConnectorAccount(connectorId: String, accountId: String) async throws {
        _ = try await sendJSON("DELETE", path: "/local/connectors/\(urlPathSegmentEscaped(connectorId))/accounts/\(urlPathSegmentEscaped(accountId))", body: nil)
    }

    public func importRokBotApp(json: JSONValue) async throws -> JSONValue {
        try await sendJSON("POST", path: "/local/connectors/import", body: json)
    }

    public func getBotToolPermissions(agentId: String) async throws -> BotToolPermissions {
        let json = try await getJSON("/local/agents/\(urlPathSegmentEscaped(agentId))/tool-permissions")
        return BotToolPermissions(json: json, fallbackAgentId: agentId)
    }

    public func putBotToolPermissions(agentId: String, permissions: BotToolPermissions) async throws -> BotToolPermissions {
        let json = try await sendJSON("PUT", path: "/local/agents/\(urlPathSegmentEscaped(agentId))/tool-permissions", body: permissions.toJSON())
        return BotToolPermissions(json: json, fallbackAgentId: agentId)
    }

    public func triggerCuaAction(computerId: String, action: [String: JSONValue]) async throws -> JSONValue {
        try await sendJSON("POST", path: "/local/computers/\(urlPathSegmentEscaped(computerId))/cua", body: .object(action))
    }

    public func setComputerControlEnabled(_ enabled: Bool) async throws -> JSONValue {
        try await sendJSON("PATCH", path: "/local/computers/cua/settings", body: .object(["enabled": .bool(enabled)]))
    }

    public func updateComputer(computerId: String, cuaEnabled: Bool? = nil, label: String? = nil) async throws -> JSONValue {
        var body: [String: JSONValue] = [:]
        if let cuaEnabled { body["cuaEnabled"] = .bool(cuaEnabled) }
        if let label { body["label"] = .string(label) }
        return try await sendJSON("PATCH", path: "/local/computers/\(urlPathSegmentEscaped(computerId))", body: .object(body))
    }

    public func emergencyStopComputer(computerId: String, reason: String = "ios") async throws -> JSONValue {
        try await sendJSON("POST", path: "/local/computers/\(urlPathSegmentEscaped(computerId))/cua/stop", body: .object(["reason": .string(reason)]))
    }

    public func resetComputerEmergencyStop(computerId: String) async throws -> JSONValue {
        try await sendJSON("POST", path: "/local/computers/\(urlPathSegmentEscaped(computerId))/cua/reset-stop", body: .object([:]))
    }

    public func getAgentSkills(agentId: String) async throws -> [JSONValue] {
        let json = try await getJSON("/local/agents/\(urlPathSegmentEscaped(agentId))/skills")
        return json["skills"]?.array ?? json.array ?? []
    }

    public func saveAgentSkill(agentId: String, skillId: String?, name: String, content: String) async throws -> JSONValue {
        var body: [String: JSONValue] = ["name": .string(name), "content": .string(content)]
        if let skillId { body["skillId"] = .string(skillId) }
        return try await sendJSON("POST", path: "/local/agents/\(urlPathSegmentEscaped(agentId))/skills", body: .object(body))
    }

    /// Deletes a skill. Tries the agent-scoped route first, then the flat `/local/skills/{id}` route.
    public func deleteAgentSkill(agentId: String, skillId: String) async throws {
        do {
            _ = try await sendJSON("DELETE", path: "/local/agents/\(urlPathSegmentEscaped(agentId))/skills/\(urlPathSegmentEscaped(skillId))", body: nil)
        } catch {
            _ = try await sendJSON("DELETE", path: "/local/skills/\(urlPathSegmentEscaped(skillId))", body: nil)
        }
    }

    public func getSkillRevisions(agentId: String, skillId: String) async throws -> [JSONValue] {
        let json = try await getJSON("/local/agents/\(urlPathSegmentEscaped(agentId))/skills/\(urlPathSegmentEscaped(skillId))/revisions")
        return json["revisions"]?.array ?? json.array ?? []
    }

    public func restoreSkillRevision(agentId: String, skillId: String, revisionId: String) async throws -> JSONValue {
        try await sendJSON("POST", path: "/local/agents/\(urlPathSegmentEscaped(agentId))/skills/\(urlPathSegmentEscaped(skillId))/restore", body: .object([
            "revisionId": .string(revisionId),
        ]))
    }

    public func getProfile() async throws -> JSONValue { try await getJSON("/local/profile") }
    public func fetchProfile() async throws -> ProfileResponse { ProfileResponse(json: try await getProfile()) }
    public func putProfile(displayName: String?, avatarDataUrl: String?) async throws -> JSONValue {
        var body: [String: JSONValue] = ["avatarDataUrl": avatarDataUrl.map(JSONValue.string) ?? .null]
        if let displayName { body["displayName"] = .string(displayName) }
        return try await sendJSON("PUT", path: "/local/profile", body: .object(body))
    }

    public func updateProfile(
        displayName: String? = nil,
        avatarDataUrl: String? = nil,
        includeAvatarNull: Bool = false
    ) async throws -> ProfileResponse {
        var body: [String: JSONValue] = [:]
        if let displayName { body["displayName"] = .string(displayName) }
        if let avatarDataUrl {
            body["avatarDataUrl"] = .string(avatarDataUrl)
        } else if includeAvatarNull {
            body["avatarDataUrl"] = .null
        }
        let json = try await sendJSON("PUT", path: "/local/profile", body: .object(body))
        return ProfileResponse(json: json)
    }

    public func deleteProfileAvatar() async throws -> ProfileResponse {
        do {
            let json = try await sendJSON("DELETE", path: "/local/profile/avatar", body: nil, timeout: 20)
            return ProfileResponse(json: json)
        } catch let err as RokBotError where err.statusCode == 404 || err.statusCode == 405 || err.statusCode == 501 {
            return try await updateProfile(displayName: nil, avatarDataUrl: nil, includeAvatarNull: true)
        }
    }

    public func changePassword(
        currentPassword: String,
        newPassword: String,
        revokeOtherDevices: Bool = false
    ) async throws -> ChangePasswordResponse {
        var body: [String: JSONValue] = [
            "currentPassword": .string(currentPassword),
            "newPassword": .string(newPassword),
        ]
        if revokeOtherDevices { body["revokeOtherDevices"] = .bool(true) }
        let json = try await sendJSON("POST", path: "/local/account/password", body: .object(body))
        return ChangePasswordResponse(json: json)
    }

    public func listMyDevices() async throws -> [DeviceInfo] {
        let json = try await getJSON("/local/devices")
        let arr = json.array ?? json["devices"]?.array ?? json["items"]?.array ?? []
        return arr.compactMap(DeviceInfo.init(json:))
    }

    public func revokeMyDevice(deviceId: String) async throws {
        _ = try await sendJSON("POST", path: "/local/devices/\(urlPathSegmentEscaped(deviceId))/revoke", body: .object([:]))
    }

    public func getUsage(period: String = "today", timeZone: String = TimeZone.current.identifier) async throws -> JSONValue {
        try await getJSON("/local/usage?timeZone=\(urlQueryValueEscaped(timeZone))&period=\(urlQueryValueEscaped(period))")
    }

    public func getUsageReport(
        range: String = "today",
        timeZone: String = TimeZone.current.identifier,
        scope: String = "self",
        agentId: String? = nil
    ) async throws -> JSONValue {
        var filters: [String: String] = [:]
        if let agentId, !agentId.isEmpty { filters["agent"] = agentId }
        return try await getUsageReportV2(
            range: range,
            from: nil,
            to: nil,
            timeZone: timeZone,
            scope: scope,
            filters: filters,
            offset: 0,
            limit: UsageReportV2.pageSize
        )
    }

    public func getUsageReportV2(
        range: String = "today",
        from: String? = nil,
        to: String? = nil,
        timeZone: String = TimeZone.current.identifier,
        scope: String = "self",
        filters: [String: String] = [:],
        offset: Int = 0,
        limit: Int = UsageReportV2.pageSize
    ) async throws -> JSONValue {
        let safeRange = range.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "today" : range.trimmingCharacters(in: .whitespacesAndNewlines)
        var path = "/local/usage/report?timeZone=\(urlQueryValueEscaped(timeZone))&range=\(urlQueryValueEscaped(safeRange))"
        if safeRange == "custom", let from, !from.isEmpty, let to, !to.isEmpty {
            path += "&from=\(urlQueryValueEscaped(from))&to=\(urlQueryValueEscaped(to))"
        }
        if !scope.isEmpty {
            path += "&scope=\(urlQueryValueEscaped(scope))"
        }
        for key in UsageReportV2.filterKeys {
            if let v = filters[key], !v.isEmpty {
                path += "&\(key)=\(urlQueryValueEscaped(v))"
            }
        }
        path += "&offset=\(max(0, offset))&limit=\(max(1, limit))"
        return try await getJSON(path)
    }

    public func getUsageReportCSV(
        range: String = "today",
        timeZone: String = TimeZone.current.identifier,
        scope: String = "self",
        agentId: String? = nil
    ) async throws -> String {
        var filters: [String: String] = [:]
        if let agentId, !agentId.isEmpty { filters["agent"] = agentId }
        return try await getUsageReportCSVV2(
            range: range,
            from: nil,
            to: nil,
            timeZone: timeZone,
            scope: scope,
            filters: filters
        )
    }

    public func getUsageReportCSVV2(
        range: String = "today",
        from: String? = nil,
        to: String? = nil,
        timeZone: String = TimeZone.current.identifier,
        scope: String = "self",
        filters: [String: String] = [:]
    ) async throws -> String {
        let safeRange = range.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "today" : range.trimmingCharacters(in: .whitespacesAndNewlines)
        var path = "/local/usage/report?timeZone=\(urlQueryValueEscaped(timeZone))&range=\(urlQueryValueEscaped(safeRange))"
        if safeRange == "custom", let from, !from.isEmpty, let to, !to.isEmpty {
            path += "&from=\(urlQueryValueEscaped(from))&to=\(urlQueryValueEscaped(to))"
        }
        if !scope.isEmpty {
            path += "&scope=\(urlQueryValueEscaped(scope))"
        }
        for key in UsageReportV2.filterKeys {
            if let v = filters[key], !v.isEmpty {
                path += "&\(key)=\(urlQueryValueEscaped(v))"
            }
        }
        path += "&export=csv"
        var req = try buildRequest(method: "GET", path: path, body: nil, timeout: 45)
        req.setValue("text/csv, application/json;q=0.9", forHTTPHeaderField: "Accept")
        let (data, _) = try await execute(req)
        if let parsed = try? JSONValue.decode(data), let wrapped = parsed["csv"]?.text {
            return wrapped
        }
        return String(data: data, encoding: .utf8) ?? ""
    }

    public func listSignedInDevices() async throws -> JSONValue {
        do {
            return try await getJSON("/local/devices")
        } catch let err as RokBotError where err.statusCode == 404 {
            return try await sendJSON("POST", path: "/api/listDevices", body: .object([:]))
        }
    }

    public func revokeSignedInDevice(deviceId: String) async throws {
        do {
            _ = try await sendJSON("POST", path: "/local/devices/\(urlPathSegmentEscaped(deviceId))/revoke", body: .object([:]))
        } catch let err as RokBotError where err.statusCode == 404 {
            _ = try await sendJSON("POST", path: "/api/revokeDevice", body: .object(["deviceId": .string(deviceId)]))
        }
    }

    public func getComputers() async throws -> JSONValue { try await getJSON("/local/computers") }

    public func getDeviceInfo() async throws -> JSONValue { try await getJSON("/local/device") }
    public func revokeThisDevice() async throws {
        _ = try await sendJSON("POST", path: "/local/device/revoke", body: .object([:]))
    }

    public func registerPushDevice(deviceToken: String, topic: String, sandbox: Bool) async throws -> JSONValue {
        let body: JSONValue = .object([
            "pushCapable": .bool(true),
            "locale": .string(L10n.effectiveLocaleCode),
            "push": .object([
                "provider": .string("apns"),
                "deviceToken": .string(deviceToken),
                "topic": .string(topic),
                "sandbox": .bool(sandbox),
            ]),
        ])
        return try await sendJSON("PUT", path: "/local/device", body: body)
    }

    public func getNotificationSettings() async throws -> JSONValue { try await getJSON("/local/notification-settings") }
    public func fetchNotificationSettings() async throws -> NotificationSettings {
        NotificationSettings(json: try await getNotificationSettings())
    }
    public func putNotificationSettings(frequency: String) async throws -> JSONValue {
        try await sendJSON("PUT", path: "/local/notification-settings", body: .object(["frequency": .string(frequency)]))
    }
    public func updateNotificationSettings(
        frequency: String? = nil,
        sound: String? = nil,
        playSound: Bool? = nil
    ) async throws -> NotificationSettings {
        var obj: [String: JSONValue] = [:]
        if let frequency, !frequency.isEmpty { obj["frequency"] = .string(frequency) }
        if let sound, !sound.isEmpty { obj["sound"] = .string(sound) }
        if let playSound { obj["playSound"] = .bool(playSound) }
        let json = try await sendJSON("PUT", path: "/local/notification-settings", body: .object(obj))
        return NotificationSettings(json: json)
    }

    public func getNotifications() async throws -> [HostNotification] {
        let json = try await getJSON("/notifications")
        return (json.array ?? []).compactMap(HostNotification.init(json:))
    }

    public func markNotificationRead(id: String) async throws {
        _ = try await sendJSON("POST", path: "/notifications/\(urlPathSegmentEscaped(id))/read", body: .object([:]))
    }

    public func markAllNotificationsRead() async throws {
        _ = try await sendJSON("POST", path: "/notifications/read-all", body: .object([:]))
    }

    public func clearNotifications() async throws {
        _ = try await sendJSON("DELETE", path: "/notifications", body: nil)
    }

    public func sendTestPush(agentId: String? = nil) async throws -> JSONValue {
        var body: [String: JSONValue] = ["bypassForeground": .bool(true)]
        if let agentId { body["agentId"] = .string(agentId) }
        return try await sendJSON("POST", path: "/local/device/push/test", body: .object(body))
    }

    public func transcribeAudio(wavBase64: String, mimeType: String = "audio/wav", language: String? = nil) async throws -> String {
        var body: [String: JSONValue] = ["audioBase64": .string(wavBase64), "mimeType": .string(mimeType)]
        if let language { body["language"] = .string(language) }
        let json = try await sendJSON("POST", path: "/local/audio/transcriptions", body: .object(body), timeout: 125)
        return json["text"]?.string ?? ""
    }

    public func synthesizeSpeech(text: String, agentId: String? = nil, voiceId: String? = nil) async throws -> (Data, String) {
        var body: [String: JSONValue] = ["text": .string(text)]
        if let agentId { body["agentId"] = .string(agentId) }
        if let voiceId { body["voiceId"] = .string(voiceId) }
        let req = try buildRequest(method: "POST", path: "/local/audio/speech", body: bodyEncoded(.object(body)), timeout: 45)
        let (data, http) = try await execute(req)
        let ct = http.value(forHTTPHeaderField: "Content-Type") ?? "audio/mpeg"
        return (data, ct)
    }

    public func createSpeechStreamURL(text: String, agentId: String? = nil, voiceId: String? = nil) async throws -> URL? {
        var body: [String: JSONValue] = ["text": .string(text)]
        if let agentId { body["agentId"] = .string(agentId) }
        if let voiceId { body["voiceId"] = .string(voiceId) }
        do {
            let json = try await sendJSON("POST", path: "/local/audio/speech/stream", body: .object(body), timeout: 30)
            let resp = AudioStreamTicketResponse(json: json)
            guard !resp.streamUrl.isEmpty else { return nil }
            return resolveRelativeURL(resp.streamUrl)
        } catch let err as RokBotError {
            if case .httpStatus(let code, _) = err, code == 404 || code == 405 || code == 501 {
                return nil
            }
            throw err
        }
    }

    public func createVoiceSession(
        agentId: String,
        voiceId: String? = nil,
        speed: Double? = nil,
        incomingCallId: String? = nil
    ) async throws -> JSONValue {
        var body: [String: JSONValue] = [
            "agentId": .string(agentId),
            "audioProcessing": .string("native-aec-v1"),
        ]
        let cleanVoiceId = voiceId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let validVoiceId = (cleanVoiceId?.isEmpty == false) ? cleanVoiceId : nil
        let validSpeed = speed.flatMap { (0.5...2.0).contains($0) ? $0 : nil }
        if validVoiceId != nil || validSpeed != nil {
            var voiceObj: [String: JSONValue] = [:]
            if let validVoiceId { voiceObj["id"] = .string(validVoiceId) }
            if let validSpeed { voiceObj["speed"] = .number(validSpeed) }
            body["voice"] = .object(voiceObj)
        }
        if let incomingCallId, !incomingCallId.isEmpty {
            body["incomingCallId"] = .string(incomingCallId)
        }
        return try await sendJSON("POST", path: "/local/voice/session", body: .object(body))
    }

    public func getActiveIncomingCall() async throws -> IncomingVoiceCall? {
        let json = try await getJSON("/local/voice/incoming")
        guard let callObj = json["call"], callObj.object != nil else { return nil }
        return IncomingVoiceCall(json: callObj)
    }

    @discardableResult
    public func respondIncomingCall(callId: String, action: String) async throws -> JSONValue {
        try await sendJSON(
            "POST",
            path: "/local/voice/incoming/\(urlPathSegmentEscaped(callId))/respond",
            body: .object(["action": .string(action)]),
            timeout: 15
        )
    }

    @discardableResult
    public func triggerProactiveCall(
        agentId: String,
        reason: String? = nil,
        openingLine: String? = nil,
        urgent: Bool = false,
        test: Bool = false
    ) async throws -> JSONValue {
        var body: [String: JSONValue] = ["test": .bool(test), "urgent": .bool(urgent)]
        if let reason, !reason.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            body["reason"] = .string(reason.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        if let openingLine, !openingLine.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            body["openingLine"] = .string(openingLine.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        return try await sendJSON(
            "POST",
            path: "/local/agents/\(urlPathSegmentEscaped(agentId))/proactive-call",
            body: .object(body),
            timeout: 20
        )
    }

    public func getVoiceOptions() async throws -> JSONValue { try await getJSON("/local/voice/options") }

    public func fetchVoiceOptions() async throws -> VoiceOptionsResponse {
        VoiceOptionsResponse(json: try await getVoiceOptions())
    }

    @discardableResult
    public func setVoicePreference(
        agentId: String,
        voiceId: String?,
        speed: Double?
    ) async throws -> VoicePreferenceResponse {
        let cleanId = voiceId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        var voice: [String: JSONValue] = ["id": .string(cleanId)]
        if let speed { voice["speed"] = .number(speed) }
        let json = try await sendJSON(
            "PUT",
            path: "/local/voice/preference",
            body: .object(["agentId": .string(agentId), "voice": .object(voice)]),
            timeout: 20
        )
        return VoicePreferenceResponse(json: json)
    }

    public func putVoicePreference(agentId: String, voiceId: String?, speed: Double?) async throws {
        _ = try await setVoicePreference(agentId: agentId, voiceId: voiceId, speed: speed)
    }

    public func replayVoiceTurn(
        agentId: String,
        speaker: String,
        text: String,
        voiceId: String? = nil,
        speed: Double? = nil,
        callId: String? = nil
    ) async throws -> VoiceReplayResponse {
        var body: [String: JSONValue] = [
            "agentId": .string(agentId),
            "speaker": .string(speaker),
            "text": .string(text.trimmingCharacters(in: .whitespacesAndNewlines)),
        ]
        if let callId, !callId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            body["callId"] = .string(callId)
        }
        let cleanVoiceId = voiceId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let validVoiceId = (cleanVoiceId?.isEmpty == false) ? cleanVoiceId : nil
        if validVoiceId != nil || speed != nil {
            var voiceObj: [String: JSONValue] = [:]
            if let validVoiceId { voiceObj["id"] = .string(validVoiceId) }
            if let speed { voiceObj["speed"] = .number(speed) }
            body["voice"] = .object(voiceObj)
        }
        let json = try await sendJSON("POST", path: "/local/voice/replay", body: .object(body), timeout: 60)
        return VoiceReplayResponse(json: json)
    }

    public func createVoiceReplayStream(
        agentId: String,
        speaker: String,
        text: String,
        voiceId: String? = nil,
        speed: Double? = nil,
        callId: String? = nil
    ) async throws -> (url: URL, response: AudioStreamTicketResponse)? {
        var body: [String: JSONValue] = [
            "agentId": .string(agentId),
            "speaker": .string(speaker),
            "text": .string(text.trimmingCharacters(in: .whitespacesAndNewlines)),
        ]
        if let callId, !callId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            body["callId"] = .string(callId)
        }
        let cleanVoiceId = voiceId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let validVoiceId = (cleanVoiceId?.isEmpty == false) ? cleanVoiceId : nil
        if validVoiceId != nil || speed != nil {
            var voiceObj: [String: JSONValue] = [:]
            if let validVoiceId { voiceObj["id"] = .string(validVoiceId) }
            if let speed { voiceObj["speed"] = .number(speed) }
            body["voice"] = .object(voiceObj)
        }
        do {
            let json = try await sendJSON("POST", path: "/local/voice/replay/stream", body: .object(body), timeout: 60)
            let resp = AudioStreamTicketResponse(json: json)
            guard !resp.streamUrl.isEmpty, let url = resolveRelativeURL(resp.streamUrl) else {
                return nil
            }
            return (url, resp)
        } catch let err as RokBotError {
            if case .httpStatus(let code, let msg) = err {
                if code == 404 {
                    let lower = msg.lowercased()
                    if lower.contains("cache_expired") || lower.contains("audio cache expired") || lower.contains("expired") {
                        throw err
                    }
                    return nil
                }
                if code == 405 || code == 501 {
                    return nil
                }
            }
            throw err
        }
    }

    public func retryVoiceMemo(agentId: String, entryId: String) async throws {
        _ = try await sendJSON(
            "POST",
            path: "/local/voice/memo/retry",
            body: .object([
                "agentId": .string(agentId),
                "entryId": .string(entryId),
            ]),
            timeout: 30
        )
    }

    public func recordVoiceCall(
        agentId: String,
        callId: String? = nil,
        startedAtMs: Double,
        endedAtMs: Double,
        durationMs: Double,
        turns: [VoiceCallTurn] = [],
        summary: String? = nil,
        ending: String? = nil
    ) async throws -> RecordVoiceCallResponse {
        var args: [String: JSONValue] = [
            "id": .string(agentId),
            "agentId": .string(agentId),
            "startedAtMs": .number(startedAtMs),
            "endedAtMs": .number(endedAtMs),
            "durationMs": .number(durationMs),
        ]
        if let callId, !callId.isEmpty { args["callId"] = .string(callId) }
        if let summary, !summary.isEmpty { args["summary"] = .string(summary) }
        if let ending, !ending.isEmpty { args["ending"] = .string(ending) }
        if !turns.isEmpty {
            args["turns"] = .array(turns.map { t in
                var obj: [String: JSONValue] = [
                    "speaker": .string(t.speaker),
                    "text": .string(t.text),
                    "atMs": .number(t.effectiveTimestampMs),
                    "timestampMs": .number(t.effectiveTimestampMs),
                ]
                if !t.id.isEmpty { obj["id"] = .string(t.id) }
                return .object(obj)
            })
        }
        let json = try await rpc("recordVoiceCall", args: .object(args))
        return RecordVoiceCallResponse(json: json)
    }

    public func transferVoiceCall(
        callId: String,
        fromAgentId: String,
        toAgentId: String,
        reason: String? = nil,
        turns: [VoiceCallTurn] = []
    ) async throws -> JSONValue {
        var body: [String: JSONValue] = [
            "callId": .string(callId),
            "fromAgentId": .string(fromAgentId),
            "toAgentId": .string(toAgentId),
        ]
        if let reason, !reason.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            body["reason"] = .string(reason.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        if !turns.isEmpty {
            body["turns"] = .array(turns.map { t in
                var obj: [String: JSONValue] = [
                    "speaker": .string(t.speaker),
                    "text": .string(t.text),
                    "atMs": .number(t.effectiveTimestampMs),
                ]
                if !t.id.isEmpty { obj["id"] = .string(t.id) }
                return .object(obj)
            })
        }
        return try await sendJSON("POST", path: "/local/voice/transfer", body: .object(body), timeout: 25)
    }

    public func submitVoiceCallFeedback(
        agentId: String,
        callId: String? = nil,
        rating: String,
        comment: String? = nil
    ) async throws {
        var body: [String: JSONValue] = [
            "agentId": .string(agentId),
            "rating": .string(rating),
        ]
        if let callId, !callId.isEmpty {
            body["callId"] = .string(callId)
        }
        let trimmedComment = comment?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let trimmedComment, !trimmedComment.isEmpty {
            body["comment"] = .string(trimmedComment)
        }
        _ = try await sendJSON("POST", path: "/local/voice/feedback", body: .object(body), timeout: 15)
    }

    public func generateAvatarResponse(prompt: String, agentId: String? = nil) async throws -> AvatarGenerateResponse {
        let trimmed = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        var body: [String: JSONValue] = [
            "subject": .string(trimmed),
            "prompt": .string(trimmed),
            "aspectRatio": .string("1:1"),
        ]
        if let agentId, !agentId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            body["agentId"] = .string(agentId)
        }
        let json = try await sendJSON("POST", path: "/local/avatar/generate", body: .object(body), timeout: 200)
        return AvatarGenerateResponse(json: json).normalized()
    }

    public func generateAvatar(prompt: String, agentId: String?) async throws -> String? {
        let resp = try await generateAvatarResponse(prompt: prompt, agentId: agentId)
        if let img = resp.resolvedImageBase64, !img.isEmpty {
            return img
        }
        if let errMsg = resp.errorMessage, !errMsg.isEmpty {
            throw RokBotError.httpStatus(resp.parsedError?.providerStatusCode ?? 500, errMsg)
        }
        return nil
    }

    public func fetchAuthenticatedBytes(pathOrUrl: String) async throws -> Data {
        let req = try buildRequest(method: "GET", path: pathOrUrl, body: nil, timeout: 12)
        // Do NOT reset the shared URLSession on individual avatar/media failures (prevents cancelling concurrent RPCs).
        let (data, _) = try await execute(req, retryOnceOnTransportReset: false)
        return data
    }

    public func getVoiceCall(agentId: String, callId: String) async throws -> VoiceCallRecord? {
        let json = try await rpc(
            "getVoiceCall",
            args: .object([
                "id": .string(agentId),
                "callId": .string(callId),
            ]),
            timeout: 15
        )
        return Self.parseGetVoiceCallResponse(json, callId: callId)
    }

    public static func parseGetVoiceCallResponse(_ json: JSONValue, callId: String) -> VoiceCallRecord? {
        if json.isNull { return nil }
        // Legacy Host returns direct SandVoiceCallRecord { callId, startedAtMs, endedAtMs, durationMs, ending, turns: [...] }
        if json["turns"]?.array != nil || json["callId"]?.text != nil {
            return VoiceCallRecord(json: json, fallbackId: callId)
        }
        // host-native returns { active, lastCall: { id, callId?, turns: [...] } | null }
        if let lastCall = json["lastCall"], lastCall.object != nil {
            let lastId = lastCall["callId"]?.text ?? lastCall["id"]?.text ?? ""
            if callId.isEmpty || lastId == callId {
                return VoiceCallRecord(json: lastCall, fallbackId: callId)
            }
        }
        if let callObj = json["call"], callObj.object != nil {
            return VoiceCallRecord(json: callObj, fallbackId: callId)
        }
        return nil
    }

    public func resolveAbsoluteURL(pathOrUrl: String) -> URL? {
        Self.resolveHTTPURL(pathOrUrl, relativeTo: baseURL)
    }

    // MARK: - Memory v2 (/local/memory*)

    public func getUserMemory() async throws -> BotMemoryDocument {
        let json = try await getJSON("/local/memory")
        return BotMemoryDocument(json: json)
    }

    public func putUserMemory(content: String) async throws -> BotMemoryDocument {
        let json = try await sendJSON("PUT", path: "/local/memory", body: .object(["content": .string(content)]))
        return BotMemoryDocument(json: json)
    }

    public func createMemoryItem(
        scope: String = "agent",
        agentId: String? = nil,
        category: String = "fact",
        content: String,
        pinned: Bool = false
    ) async throws -> BotMemoryItem {
        var body: [String: JSONValue] = [
            "scope": .string(scope),
            "category": .string(category),
            "content": .string(content),
            "pinned": .bool(pinned),
        ]
        if scope == "agent", let agentId, !agentId.isEmpty {
            body["agentId"] = .string(agentId)
        }
        let resp = try await sendJSON("POST", path: "/local/memory/items", body: .object(body))
        guard let item = BotMemoryItem(json: resp["item"] ?? resp) else {
            throw RokBotError.invalidResponse("Invalid memory item response")
        }
        return item
    }

    public func updateMemoryItem(
        id: String,
        category: String? = nil,
        status: String? = nil,
        content: String? = nil,
        pinned: Bool? = nil
    ) async throws -> BotMemoryItem {
        var body: [String: JSONValue] = [:]
        if let category { body["category"] = .string(category) }
        if let status { body["status"] = .string(status) }
        if let content { body["content"] = .string(content) }
        if let pinned { body["pinned"] = .bool(pinned) }
        let resp = try await sendJSON("PATCH", path: "/local/memory/items/\(urlPathSegmentEscaped(id))", body: .object(body))
        guard let item = BotMemoryItem(json: resp["item"] ?? resp) else {
            throw RokBotError.invalidResponse("Invalid memory item response")
        }
        return item
    }

    public func deleteMemoryItem(id: String) async throws {
        _ = try await sendJSON("DELETE", path: "/local/memory/items/\(urlPathSegmentEscaped(id))", body: nil)
    }

    public func extractAgentMemoryNow(agentId: String) async throws -> MemoryExtractResult {
        let resp = try await sendJSON("POST", path: "/local/agents/\(urlPathSegmentEscaped(agentId))/memory/extract", body: .object([:]))
        return MemoryExtractResult(json: resp)
    }

    public func setAgentMemoryLearnEnabled(agentId: String, learnEnabled: Bool) async throws -> Bool {
        let policy = try await updateAgentMemoryPolicy(agentId: agentId, learnEnabled: learnEnabled)
        return policy.learnEnabled
    }

    public func updateAgentMemoryPolicy(
        agentId: String,
        learnEnabled: Bool? = nil,
        sharedMemoryAccess: String? = nil,
        externalProviderEnabled: Bool? = nil
    ) async throws -> AgentMemoryPolicy {
        var obj: [String: JSONValue] = [:]
        if let learnEnabled { obj["learnEnabled"] = .bool(learnEnabled) }
        if let sharedMemoryAccess { obj["sharedMemoryAccess"] = .string(sharedMemoryAccess) }
        if let externalProviderEnabled { obj["externalProviderEnabled"] = .bool(externalProviderEnabled) }
        let resp = try await sendJSON(
            "PATCH",
            path: "/local/agents/\(urlPathSegmentEscaped(agentId))/memory/settings",
            body: .object(obj)
        )
        if let polJson = resp["policy"] {
            return AgentMemoryPolicy(json: polJson)
        }
        return AgentMemoryPolicy(
            learnEnabled: resp["learnEnabled"]?.bool ?? learnEnabled ?? false,
            sharedMemoryAccess: sharedMemoryAccess ?? "read_write",
            externalProviderEnabled: externalProviderEnabled ?? true
        )
    }

    public func runMemoryDream(agentId: String? = nil) async throws -> MemoryDreamResult {
        var body: [String: JSONValue] = ["force": .bool(true)]
        if let agentId, !agentId.isEmpty {
            body["agentId"] = .string(agentId)
        }
        let resp = try await sendJSON("POST", path: "/local/memory/dream", body: .object(body))
        return MemoryDreamResult(json: resp)
    }

    // MARK: - Vault Secrets (/local/secrets)

    public func listVaultSecrets(scope: VaultSecretScope? = nil, agentId: String? = nil) async throws -> [VaultSecretItem] {
        var params: [String] = []
        if let scope {
            params.append("scope=\(urlQueryValueEscaped(scope.rawValue))")
        }
        if let agentId {
            let trimmed = agentId.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                params.append("agentId=\(urlQueryValueEscaped(trimmed))")
            }
        }
        let q = params.isEmpty ? "" : "?\(params.joined(separator: "&"))"
        let resp = try await getJSON("/local/secrets\(q)")
        return (resp["secrets"]?.array ?? []).compactMap(VaultSecretItem.init(json:))
    }

    public func createVaultSecret(
        name: String,
        value: String,
        scope: VaultSecretScope = .global,
        agentId: String? = nil,
        envVarName: String? = nil,
        description: String = ""
    ) async throws -> VaultSecretItem {
        var body: [String: JSONValue] = [
            "name": .string(name.trimmingCharacters(in: .whitespacesAndNewlines)),
            "value": .string(value),
            "scope": .string(scope.rawValue),
        ]
        if scope == .agent, let agentId {
            let trimmed = agentId.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                body["agentId"] = .string(trimmed)
            }
        }
        if let envVarName {
            let trimmed = envVarName.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                body["envVarName"] = .string(trimmed)
            }
        }
        let trimmedDesc = description.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedDesc.isEmpty {
            body["description"] = .string(trimmedDesc)
        }
        let resp = try await sendJSON("POST", path: "/local/secrets", body: .object(body))
        guard let item = VaultSecretItem(json: resp["secret"] ?? resp) else {
            throw RokBotError.invalidResponse("Invalid vault secret response")
        }
        return item
    }

    public func updateVaultSecret(
        id: String,
        name: String? = nil,
        value: String? = nil,
        scope: VaultSecretScope? = nil,
        agentId: String? = nil,
        clearAgentId: Bool = false,
        envVarName: String? = nil,
        clearEnvVarName: Bool = false,
        description: String? = nil
    ) async throws -> VaultSecretItem {
        var body: [String: JSONValue] = [:]
        if let name {
            body["name"] = .string(name.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        if let value, !value.isEmpty {
            body["value"] = .string(value)
        }
        if let scope {
            body["scope"] = .string(scope.rawValue)
            if scope == .global {
                body["agentId"] = .null
            }
        }
        if clearAgentId {
            body["agentId"] = .null
        } else if let agentId {
            let trimmed = agentId.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                body["agentId"] = .string(trimmed)
            }
        }
        if clearEnvVarName {
            body["envVarName"] = .null
        } else if let envVarName {
            let trimmed = envVarName.trimmingCharacters(in: .whitespacesAndNewlines)
            body["envVarName"] = trimmed.isEmpty ? .null : .string(trimmed)
        }
        if let description {
            body["description"] = .string(description)
        }
        let resp = try await sendJSON("PATCH", path: "/local/secrets/\(urlPathSegmentEscaped(id))", body: .object(body))
        guard let item = VaultSecretItem(json: resp["secret"] ?? resp) else {
            throw RokBotError.invalidResponse("Invalid vault secret response")
        }
        return item
    }

    public func revealVaultSecret(id: String) async throws -> VaultSecretRevealResult {
        let resp = try await sendJSON("POST", path: "/local/secrets/\(urlPathSegmentEscaped(id))/reveal", body: .object([:]))
        let secret = resp["secret"].flatMap(VaultSecretItem.init(json:))
        return VaultSecretRevealResult(secret: secret, value: resp["value"]?.string ?? "")
    }

    public func deleteVaultSecret(id: String) async throws {
        _ = try await sendJSON("DELETE", path: "/local/secrets/\(urlPathSegmentEscaped(id))", body: nil)
    }

    // MARK: - Helpers

    public func getJSON(
        _ path: String,
        includeAdmin: Bool = false,
        timeout: TimeInterval = 30,
        retryOnceOnTransportReset: Bool = false
    ) async throws -> JSONValue {
        let req = try buildRequest(method: "GET", path: path, includeAdmin: includeAdmin, timeout: timeout)
        let (data, _) = try await execute(req, retryOnceOnTransportReset: retryOnceOnTransportReset)
        return try JSONValue.decode(data)
    }

    public func sendJSON(_ method: String, path: String, body: JSONValue?, includeAdmin: Bool = false, timeout: TimeInterval = 30) async throws -> JSONValue {
        let data = try body.map { try $0.encoded() }
        let req = try buildRequest(method: method, path: path, body: data, includeAdmin: includeAdmin, timeout: timeout)
        let (resp, _) = try await execute(req)
        return try JSONValue.decode(resp)
    }

    private func bodyEncoded(_ value: JSONValue) throws -> Data { try value.encoded() }

    private func urlPathSegmentEscaped(_ s: String) -> String {
        Self.urlPathSegmentEscaped(s)
    }

    private func urlQueryValueEscaped(_ s: String) -> String {
        Self.urlQueryValueEscaped(s)
    }

    private func buildRequest(
        base: URL? = nil,
        method: String,
        path: String,
        body: Data? = nil,
        requiresAuth: Bool = true,
        includeAdmin: Bool = false,
        timeout: TimeInterval = 30
    ) throws -> URLRequest {
        guard let effectiveBase = base ?? baseURL else {
            throw RokBotError.invalidURL("Host URL not configured")
        }
        guard let url = Self.resolveHTTPURL(path, relativeTo: effectiveBase) else {
            throw RokBotError.invalidURL(path)
        }
        var req = URLRequest(url: url, timeoutInterval: timeout)
        req.httpMethod = method
        req.setValue("1", forHTTPHeaderField: "x-sand-slim-avatars")
        req.setValue("rokbot-ios/0.1", forHTTPHeaderField: "x-rokbot-client")
        let sameOrigin = Self.urlsMatchOrigin(url, effectiveBase) || isPairedHostURL(url)
        if requiresAuth && sameOrigin {
            guard let token, !token.isEmpty else {
                throw RokBotError.unauthorized("Missing bearer token")
            }
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        if includeAdmin && sameOrigin, let adminPassword, !adminPassword.isEmpty {
            req.setValue(adminPassword, forHTTPHeaderField: "x-rokbot-admin-password")
        }
        if let body {
            req.httpBody = body
            req.setValue("application/json; charset=utf-8", forHTTPHeaderField: "Content-Type")
        }
        return req
    }

    func rewrittenRequestForTesting(_ request: URLRequest, from oldBase: URL, to newBase: URL) -> URLRequest? {
        rewrittenRequest(request, from: oldBase, to: newBase)
    }

    private func rewrittenRequest(_ request: URLRequest, from oldBase: URL, to newBase: URL) -> URLRequest? {
        guard let url = request.url,
              Self.urlsMatchOrigin(url, oldBase),
              var urlComps = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let newComps = URLComponents(url: newBase, resolvingAgainstBaseURL: false),
              let newScheme = newComps.scheme,
              let newHost = newComps.host else {
            return nil
        }
        urlComps.scheme = newScheme
        urlComps.host = newHost
        urlComps.port = newComps.port
        urlComps.user = nil
        urlComps.password = nil
        let basePath = newComps.percentEncodedPath.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let oldBasePath = URLComponents(url: oldBase, resolvingAgainstBaseURL: false)?
            .percentEncodedPath.trimmingCharacters(in: CharacterSet(charactersIn: "/")) ?? ""
        var relPath = urlComps.percentEncodedPath
        if !oldBasePath.isEmpty {
            let oldPrefix = "/" + oldBasePath
            if relPath == oldPrefix {
                relPath = ""
            } else if relPath.hasPrefix(oldPrefix + "/") {
                relPath = String(relPath.dropFirst(oldPrefix.count))
            }
        }
        if !basePath.isEmpty {
            if relPath.isEmpty {
                urlComps.percentEncodedPath = "/" + basePath
            } else if relPath.hasPrefix("/") {
                urlComps.percentEncodedPath = "/" + basePath + relPath
            } else {
                urlComps.percentEncodedPath = "/" + basePath + "/" + relPath
            }
        } else if !oldBasePath.isEmpty {
            if relPath.isEmpty {
                urlComps.percentEncodedPath = "/"
            } else if relPath.hasPrefix("/") {
                urlComps.percentEncodedPath = relPath
            } else {
                urlComps.percentEncodedPath = "/" + relPath
            }
        }
        guard let nextURL = urlComps.url else { return nil }
        var copy = request
        copy.url = nextURL
        return copy
    }

    private func executeDownload(
        _ request: URLRequest,
        to partURL: URL,
        suppressUnauthorizedHook: Bool = false
    ) async throws -> HTTPURLResponse {
        let activeTailcat = tailcatBaseURL
        let fallbackDirect = directBaseURL
        let http: HTTPURLResponse
        do {
            http = try await transport.download(for: request, to: partURL)
        } catch is CancellationError {
            throw RokBotError.cancelled
        } catch {
            if let tc = activeTailcat,
               let direct = fallbackDirect,
               direct != tc,
               let fallbackReq = rewrittenRequest(request, from: tc, to: direct) {
                self.tailcatBaseURL = nil
                self.baseURL = direct
                syncCachedHostKey()
                let handler = self.onTailcatFallback
                Task { await handler?() }
                let method = (request.httpMethod ?? "GET").uppercased()
                let isIdempotent = method == "GET" || method == "HEAD"
                let isConnectRefused = (error as? URLError)?.code == .cannotConnectToHost
                if isIdempotent || isConnectRefused {
                    try? FileManager.default.removeItem(at: partURL)
                    do {
                        let fbHttp = try await transport.download(for: fallbackReq, to: partURL)
                        return handleDownloadResponse(fbHttp, requestURL: fallbackReq.url, suppressUnauthorizedHook: suppressUnauthorizedHook)
                    } catch is CancellationError {
                        throw RokBotError.cancelled
                    } catch let fbErr {
                        throw RokBotError.network(fbErr.localizedDescription)
                    }
                }
            }
            throw RokBotError.network(error.localizedDescription)
        }
        return handleDownloadResponse(http, requestURL: request.url, suppressUnauthorizedHook: suppressUnauthorizedHook)
    }

    private func handleDownloadResponse(
        _ http: HTTPURLResponse,
        requestURL: URL?,
        suppressUnauthorizedHook: Bool
    ) -> HTTPURLResponse {
        if let route = http.value(forHTTPHeaderField: "X-RokBot-Route")?.lowercased() {
            lastRouteHeader = route
        }
        let isPairedTarget = requestURL.map { isPairedHostURL($0) } ?? false
        if http.statusCode == 401 && isPairedTarget && !suppressUnauthorizedHook {
            Task { await onUnauthorized?() }
        }
        return http
    }

    private func execute(
        _ request: URLRequest,
        suppressUnauthorizedHook: Bool = false,
        retryOnceOnTransportReset: Bool = false
    ) async throws -> (Data, HTTPURLResponse) {
        let activeTailcat = tailcatBaseURL
        let fallbackDirect = directBaseURL
        let data: Data
        let http: HTTPURLResponse
        do {
            (data, http) = try await transport.data(for: request)
        } catch is CancellationError {
            throw RokBotError.cancelled
        } catch {
            if let tc = activeTailcat,
               let direct = fallbackDirect,
               direct != tc,
               let fallbackReq = rewrittenRequest(request, from: tc, to: direct) {
                self.tailcatBaseURL = nil
                self.baseURL = direct
                syncCachedHostKey()
                let handler = self.onTailcatFallback
                Task { await handler?() }
                let method = (request.httpMethod ?? "GET").uppercased()
                let isIdempotent = method == "GET" || method == "HEAD"
                let isConnectRefused = (error as? URLError)?.code == .cannotConnectToHost
                if isIdempotent || isConnectRefused {
                    do {
                        let (fbData, fbHttp) = try await transport.data(for: fallbackReq)
                        return try handleHTTPResponse(data: fbData, http: fbHttp, suppressUnauthorizedHook: suppressUnauthorizedHook)
                    } catch is CancellationError {
                        throw RokBotError.cancelled
                    } catch let fbErr {
                        throw RokBotError.network(fbErr.localizedDescription)
                    }
                }
            }
            if retryOnceOnTransportReset {
                transport.resetConnections()
                do {
                    let (retryData, retryHttp) = try await transport.data(for: request)
                    return try handleHTTPResponse(data: retryData, http: retryHttp, suppressUnauthorizedHook: suppressUnauthorizedHook)
                } catch is CancellationError {
                    throw RokBotError.cancelled
                } catch let retryErr {
                    throw RokBotError.network(retryErr.localizedDescription)
                }
            }
            throw RokBotError.network(error.localizedDescription)
        }

        return try handleHTTPResponse(data: data, http: http, suppressUnauthorizedHook: suppressUnauthorizedHook)
    }

    private func handleHTTPResponse(
        data: Data,
        http: HTTPURLResponse,
        suppressUnauthorizedHook: Bool
    ) throws -> (Data, HTTPURLResponse) {
        if let route = http.value(forHTTPHeaderField: "X-RokBot-Route")?.lowercased() {
            lastRouteHeader = route
        }

        guard (200...299).contains(http.statusCode) else {
            let err = RokBotError.fromResponse(status: http.statusCode, data: data)
            if err.isUnauthorized && !suppressUnauthorizedHook {
                Task { await onUnauthorized?() }
            }
            throw err
        }
        return (data, http)
    }

    // MARK: - Updates & Configurable Host Update Backend (R33)

    public static let defaultCloudflareUpdatesBase = "https://updates.rokbot.cosfoc.com"

    public func getUpdatesManifest(platform: String = "ios", refresh: Bool = false) async throws -> AppUpdateManifest? {
        let slug = platform.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let query = refresh ? "?refresh=1" : ""
        var hostExplicitlyDisabled = false

        // 1. Prefer paired Host configured update backend.
        if baseURL != nil, let token, !token.isEmpty {
            do {
                let json = try await getJSON("/local/updates/\(urlPathSegmentEscaped(slug)).json\(query)")
                if json["disabled"]?.bool == true {
                    hostExplicitlyDisabled = true
                    return nil
                }
                if let parsed = AppUpdateManifest(json: json, defaultPlatform: slug) {
                    return parsed
                }
            } catch {
                // Fall back to CF domain when Host is older (404) or unreachable.
            }
        }

        if hostExplicitlyDisabled {
            return nil
        }

        // 2. Fallback to Cloudflare R2 update feed.
        guard let cfURL = URL(string: "\(Self.defaultCloudflareUpdatesBase)/\(urlPathSegmentEscaped(slug)).json\(refresh ? "?t=\(Int(Date().timeIntervalSince1970))" : "")") else {
            return nil
        }
        var req = URLRequest(url: cfURL, timeoutInterval: 15)
        req.httpMethod = "GET"
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        let (data, http) = try await transport.data(for: req)
        guard (200...299).contains(http.statusCode),
              let json = try? JSONValue.decode(data) else {
            return nil
        }
        return AppUpdateManifest(json: json, defaultPlatform: slug)
    }

    public func getUpdatesConfig() async throws -> HostUpdatesConfigResponse {
        let json = try await getJSON("/local/updates/config")
        return HostUpdatesConfigResponse(json: json)
    }

    public func updateUpdatesConfig(_ patch: [String: JSONValue]) async throws -> HostUpdatesConfigResponse {
        let json = try await sendJSON("PUT", path: "/local/updates/config", body: .object(patch), timeout: 15)
        return HostUpdatesConfigResponse(json: json)
    }

    public func syncUpdates(notify: Bool = false, platforms: [String]? = nil) async throws -> JSONValue {
        var body: [String: JSONValue] = ["notify": .bool(notify)]
        if let platforms {
            body["platforms"] = .array(platforms.map(JSONValue.string))
        }
        return try await sendJSON("POST", path: "/local/updates/sync", body: .object(body), timeout: 30)
    }

    public func notifyUpdates(platform: String = "all", force: Bool = true, locale: String? = nil) async throws -> JSONValue {
        var payload: [String: JSONValue] = ["platform": .string(platform), "force": .bool(force)]
        if let locale, !locale.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            payload["locale"] = .string(locale.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        return try await sendJSON(
            "POST",
            path: "/local/updates/notify",
            body: .object(payload),
            timeout: 20
        )
    }

    public func getUpdatesOverview(refresh: Bool = false) async throws -> AdminUpdatesOverviewModel {
        let qs = refresh ? "?refresh=1" : ""
        let json = try await getJSON("/local/updates/overview\(qs)")
        return AdminUpdatesOverviewModel(json: json)
    }

    public func applyHostUpdate() async throws -> JSONValue {
        return try await sendJSON("POST", path: "/local/updates/apply-host", body: .object([:]), timeout: 180)
    }

    public func applyWebUpdate() async throws -> JSONValue {
        return try await sendJSON("POST", path: "/local/updates/apply-web", body: .object([:]), timeout: 120)
    }

    public func applyComputerUpdate(computerId: String, targetVersion: String? = nil) async throws -> JSONValue {
        var body: [String: JSONValue] = ["autoRestart": .bool(true)]
        if let targetVersion, !targetVersion.isEmpty {
            body["targetVersion"] = .string(targetVersion)
        }
        return try await sendJSON(
            "POST",
            path: "/local/updates/computers/\(urlPathSegmentEscaped(computerId))/apply",
            body: .object(body),
            timeout: 30
        )
    }
}

public struct RemoteComponentUpdateInfo: Sendable, Equatable {
    public var currentVersion: String
    public var latestVersion: String?
    public var updateAvailable: Bool
    public var releaseNotes: String?
    public var releaseNotesZh: String?
    public var releaseNotesEn: String?
    public var releaseNotesByLocale: [String: String]?

    public init(json: JSONValue) {
        self.currentVersion = json["currentVersion"]?.text ?? "-"
        self.latestVersion = json["latestVersion"]?.text
        self.updateAvailable = json["updateAvailable"]?.bool ?? false
        self.releaseNotes = json["releaseNotes"]?.text
        self.releaseNotesZh = json["releaseNotesZh"]?.text
        self.releaseNotesEn = json["releaseNotesEn"]?.text
        self.releaseNotesByLocale = AppUpdateManifest.parseNotesByLocale(json["releaseNotesByLocale"])
    }

    public func localizedReleaseNotes(localeCode: String = L10n.effectiveLocaleCode) -> String? {
        AppUpdateManifest.resolveLocalizedReleaseNotes(
            localeCode: localeCode,
            releaseNotes: releaseNotes,
            releaseNotesZh: releaseNotesZh,
            releaseNotesEn: releaseNotesEn,
            releaseNotesByLocale: releaseNotesByLocale
        )
    }
}

public struct RemoteComputerUpdateTargetModel: Sendable, Equatable, Identifiable {
    public var id: String
    public var label: String
    public var platform: String
    public var online: Bool
    public var appVersion: String?
    public var latestVersion: String?
    public var updateAvailable: Bool
    public var updateState: String
    public var updateProgress: Int
    public var updateError: String?

    public init?(json: JSONValue) {
        guard let id = json["id"]?.text, !id.isEmpty else { return nil }
        self.id = id
        self.label = json["label"]?.text ?? json["hostname"]?.text ?? id
        self.platform = json["normalizedPlatform"]?.text ?? json["platform"]?.text ?? ""
        self.online = json["online"]?.bool ?? false
        self.appVersion = json["appVersion"]?.text
        self.latestVersion = json["latestVersion"]?.text
        self.updateAvailable = json["updateAvailable"]?.bool ?? false
        self.updateState = json["updateState"]?.text ?? "idle"
        self.updateProgress = json["updateProgress"]?.int ?? 0
        self.updateError = json["updateError"]?.text
    }
}

public struct AdminUpdatesOverviewModel: Sendable, Equatable {
    public var canEdit: Bool
    public var host: RemoteComponentUpdateInfo
    public var web: RemoteComponentUpdateInfo
    public var computers: [RemoteComputerUpdateTargetModel]

    public init(json: JSONValue) {
        self.canEdit = json["canEdit"]?.bool ?? false
        self.host = RemoteComponentUpdateInfo(json: json["host"] ?? .object([:]))
        self.web = RemoteComponentUpdateInfo(json: json["web"] ?? .object([:]))
        self.computers = (json["computers"]?.array ?? []).compactMap(RemoteComputerUpdateTargetModel.init(json:))
    }
}

public struct AppUpdateDelta: Sendable, Equatable, Identifiable {
    public var id: String { sha256.isEmpty ? url : sha256 }
    public var format: String
    public var fromVersionName: String?
    public var fromVersionCode: Int?
    public var fromSha256: String
    public var sha256: String
    public var size: Int64
    public var url: String

    public init?(json: JSONValue) {
        guard let url = json["url"]?.text, !url.isEmpty else { return nil }
        self.format = json["format"]?.text ?? "RBDELTA1"
        self.fromVersionName = json["fromVersionName"]?.text ?? json["fromVersion"]?.text
        self.fromVersionCode = json["fromVersionCode"]?.double.map(Int.init)
        self.fromSha256 = json["fromApkSha256"]?.text ?? json["fromSha256"]?.text ?? json["baseSha256"]?.text ?? ""
        self.sha256 = json["sha256"]?.text ?? ""
        self.size = Int64(json["size"]?.double ?? 0)
        self.url = url
    }
}

public struct AppUpdateManifest: Sendable, Equatable {
    public var platform: String
    public var versionName: String
    public var versionCode: Int?
    public var bundleId: String?
    public var teamId: String?
    public var provisioned: Bool
    public var notarized: Bool
    public var sha256: String?
    public var size: Int64
    public var downloadUrl: String?
    public var otaManifestUrl: String?
    public var itmsServicesUrl: String?
    public var releaseNotes: String?
    public var releaseNotesZh: String?
    public var releaseNotesEn: String?
    public var releaseNotesByLocale: [String: String]?
    public var publishedAt: String?
    public var deltas: [AppUpdateDelta]

    public init(
        platform: String,
        versionName: String,
        versionCode: Int? = nil,
        bundleId: String? = nil,
        teamId: String? = nil,
        provisioned: Bool = false,
        notarized: Bool = false,
        sha256: String? = nil,
        size: Int64 = 0,
        downloadUrl: String? = nil,
        otaManifestUrl: String? = nil,
        itmsServicesUrl: String? = nil,
        releaseNotes: String? = nil,
        releaseNotesZh: String? = nil,
        releaseNotesEn: String? = nil,
        releaseNotesByLocale: [String: String]? = nil,
        publishedAt: String? = nil,
        deltas: [AppUpdateDelta] = []
    ) {
        self.platform = platform
        self.versionName = versionName
        self.versionCode = versionCode
        self.bundleId = bundleId
        self.teamId = teamId
        self.provisioned = provisioned
        self.notarized = notarized
        self.sha256 = sha256
        self.size = size
        self.downloadUrl = downloadUrl
        self.otaManifestUrl = otaManifestUrl
        self.itmsServicesUrl = itmsServicesUrl
        self.releaseNotes = releaseNotes
        self.releaseNotesZh = releaseNotesZh
        self.releaseNotesEn = releaseNotesEn
        self.releaseNotesByLocale = releaseNotesByLocale
        self.publishedAt = publishedAt
        self.deltas = deltas
    }

    public init?(json: JSONValue, defaultPlatform: String = "ios") {
        let ver = json["versionName"]?.text ?? json["version"]?.text ?? ""
        let trimmed = ver.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        self.platform = json["platform"]?.text ?? defaultPlatform
        self.versionName = trimmed
        self.versionCode = json["versionCode"]?.double.map(Int.init)
        self.bundleId = json["bundleId"]?.text ?? json["packageName"]?.text
        self.teamId = json["teamId"]?.text
        self.provisioned = json["provisioned"]?.bool ?? false
        self.notarized = json["notarized"]?.bool ?? false
        self.sha256 = json["sha256"]?.text ?? json["apkSha256"]?.text
        self.size = Int64(json["size"]?.double ?? json["apkSize"]?.double ?? 0)
        self.downloadUrl = json["downloadUrl"]?.text ?? json["ipaUrl"]?.text ?? json["dmgUrl"]?.text ?? json["apkUrl"]?.text ?? json["url"]?.text
        self.otaManifestUrl = json["otaManifestUrl"]?.text
        self.itmsServicesUrl = json["itmsServicesUrl"]?.text
        self.releaseNotes = json["releaseNotes"]?.text ?? json["notes"]?.text
        self.releaseNotesZh = json["releaseNotesZh"]?.text
        self.releaseNotesEn = json["releaseNotesEn"]?.text
        self.releaseNotesByLocale = Self.parseNotesByLocale(json["releaseNotesByLocale"])
        self.publishedAt = json["publishedAt"]?.text ?? json["pubDate"]?.text
        self.deltas = (json["deltas"]?.array ?? []).compactMap(AppUpdateDelta.init(json:))
    }

    public func localizedReleaseNotes(localeCode: String = L10n.effectiveLocaleCode) -> String? {
        Self.resolveLocalizedReleaseNotes(
            localeCode: localeCode,
            releaseNotes: releaseNotes,
            releaseNotesZh: releaseNotesZh,
            releaseNotesEn: releaseNotesEn,
            releaseNotesByLocale: releaseNotesByLocale
        )
    }

    static func parseNotesByLocale(_ value: JSONValue?) -> [String: String]? {
        guard let obj = value?.object else { return nil }
        var out: [String: String] = [:]
        for (k, v) in obj {
            let key = k.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !key.isEmpty, key.count <= 32,
                  let text = v.text?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !text.isEmpty else { continue }
            out[key] = text
        }
        return out.isEmpty ? nil : out
    }

    public static func resolveLocalizedReleaseNotes(
        localeCode: String,
        releaseNotes: String?,
        releaseNotesZh: String?,
        releaseNotesEn: String?,
        releaseNotesByLocale: [String: String]?
    ) -> String? {
        let norm = AppLanguage.fromCode(localeCode)
        let normCode = (norm == .system ? "en" : norm.rawValue).lowercased()
        let primary = String(normCode.split(separator: "-", maxSplits: 1).first ?? "")
        let isZh = primary == "zh"

        var mapZh: String?
        var mapEn: String?
        if let map = releaseNotesByLocale, !map.isEmpty {
            var exactHit: String?
            var primaryHit: String?
            for (k, v) in map {
                let val = v.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !val.isEmpty else { continue }
                let nk = k.trimmingCharacters(in: .whitespacesAndNewlines)
                    .replacingOccurrences(of: "_", with: "-")
                    .lowercased()
                if nk == normCode { exactHit = val }
                if nk == primary { primaryHit = val }
                if nk == "zh-cn" || (nk == "zh" && mapZh == nil) { mapZh = val }
                if nk == "en" && mapEn == nil { mapEn = val }
            }
            if let exactHit { return exactHit }
            if let primaryHit { return primaryHit }
        }

        func cleanNonEmpty(_ value: String?) -> String? {
            guard let t = value?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty else {
                return nil
            }
            return t
        }
        let zh = cleanNonEmpty(releaseNotesZh) ?? mapZh
        let en = cleanNonEmpty(releaseNotesEn) ?? mapEn
        let base = cleanNonEmpty(releaseNotes)

        if isZh {
            return zh ?? base ?? en
        }
        return en ?? base ?? zh
    }

    /// Normalizes minor Markdown quirks found in release notes (for example accidental
    /// horizontal whitespace before a closing `**`, such as `- **标题 (#459) **: 说明`)
    /// while leaving fenced code blocks, inline backticks, and escaped characters intact.
    public static func normalizeReleaseNotesMarkdown(_ raw: String) -> String {
        let cleaned = raw
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else { return "" }

        let lines = cleaned.components(separatedBy: "\n")
        var out: [String] = []
        out.reserveCapacity(lines.count)
        var fenceChar: Character?
        var fenceLen = 0

        for line in lines {
            let trimmedStart = line.drop(while: { $0 == " " || $0 == "\t" })
            if fenceChar == nil {
                if let first = trimmedStart.first, first == "`" || first == "~" {
                    let len = trimmedStart.prefix(while: { $0 == first }).count
                    if len >= 3 {
                        fenceChar = first
                        fenceLen = len
                        out.append(line)
                        continue
                    }
                }
            } else if let ch = fenceChar {
                let prefix = String(repeating: String(ch), count: fenceLen)
                if trimmedStart.hasPrefix(prefix),
                   trimmedStart.allSatisfy({ $0 == ch || $0 == " " || $0 == "\t" }) {
                    fenceChar = nil
                    fenceLen = 0
                }
                out.append(line)
                continue
            }
            out.append(normalizeReleaseNotesLine(line))
        }
        return out.joined(separator: "\n")
    }

    private static func normalizeReleaseNotesLine(_ line: String) -> String {
        guard line.contains("**") else { return line }
        let chars = Array(line)
        let n = chars.count
        var out = ""
        out.reserveCapacity(n)
        var i = 0

        while i < n {
            let ch = chars[i]
            if ch == "\\", i + 1 < n {
                out.append(ch)
                out.append(chars[i + 1])
                i += 2
                continue
            }
            if ch == "`" {
                var endRun = i
                while endRun < n && chars[endRun] == "`" { endRun += 1 }
                let tickLen = endRun - i
                var j = endRun
                var matchStart = -1
                while j < n {
                    if chars[j] == "`" {
                        var k = j
                        while k < n && chars[k] == "`" { k += 1 }
                        if k - j == tickLen {
                            matchStart = j
                            break
                        }
                        j = k
                    } else {
                        j += 1
                    }
                }
                if matchStart >= 0 {
                    out.append(contentsOf: chars[i..<(matchStart + tickLen)])
                    i = matchStart + tickLen
                } else {
                    out.append(contentsOf: chars[i..<endRun])
                    i = endRun
                }
                continue
            }
            if ch == "*", i + 1 < n, chars[i + 1] == "*",
               (i + 2 >= n || chars[i + 2] != "*"),
               i + 2 < n, !chars[i + 2].isWhitespace {
                var j = i + 2
                var closeIdx = -1
                while j < n {
                    let c = chars[j]
                    if c == "\\", j + 1 < n {
                        j += 2
                        continue
                    }
                    if c == "`" {
                        var endRun = j
                        while endRun < n && chars[endRun] == "`" { endRun += 1 }
                        let tickLen = endRun - j
                        var p = endRun
                        var matched = false
                        while p < n {
                            if chars[p] == "`" {
                                var q = p
                                while q < n && chars[q] == "`" { q += 1 }
                                if q - p == tickLen {
                                    j = q
                                    matched = true
                                    break
                                }
                                p = q
                            } else {
                                p += 1
                            }
                        }
                        if !matched { j = endRun }
                        continue
                    }
                    if c == "*", j + 1 < n, chars[j + 1] == "*",
                       (j + 2 >= n || chars[j + 2] != "*") {
                        closeIdx = j
                        break
                    }
                    j += 1
                }
                if closeIdx > i + 2 {
                    var endTrim = closeIdx
                    while endTrim > i + 2 && (chars[endTrim - 1] == " " || chars[endTrim - 1] == "\t") {
                        endTrim -= 1
                    }
                    if endTrim > i + 2 {
                        out.append("**")
                        out.append(contentsOf: chars[(i + 2)..<endTrim])
                        out.append("**")
                    } else {
                        out.append(contentsOf: chars[i..<(closeIdx + 2)])
                    }
                    i = closeIdx + 2
                    continue
                }
                out.append("**")
                i += 2
                continue
            }
            out.append(ch)
            i += 1
        }
        return out
    }

    public static func compareSemver(_ a: String, _ b: String) -> Int {
        func parts(_ v: String) -> [Int] {
            let clean = v.trimmingCharacters(in: .whitespacesAndNewlines)
                .replacingOccurrences(of: "^v", with: "", options: [.regularExpression, .caseInsensitive])
                .split(separator: "-", maxSplits: 1).first.map(String.init) ?? v
            let nums = clean.split(separator: ".").map { Int($0) ?? 0 }
            return [nums.count > 0 ? nums[0] : 0, nums.count > 1 ? nums[1] : 0, nums.count > 2 ? nums[2] : 0]
        }
        let pa = parts(a), pb = parts(b)
        for i in 0..<3 {
            if pa[i] != pb[i] { return pa[i] > pb[i] ? 1 : -1 }
        }
        return 0
    }

    public func isNewerThan(currentVersion: String, currentBuild: Int) -> Bool {
        if let code = versionCode, code > 0, currentBuild > 0 {
            if code != currentBuild { return code > currentBuild }
        }
        return Self.compareSemver(versionName, currentVersion) > 0
    }
}

public struct HostUpdatesConfigModel: Sendable, Equatable {
    public var enabled: Bool
    public var upstreamBaseUrl: String
    public var track: String
    public var autoCheckEnabled: Bool
    public var autoCheckIntervalMinutes: Int
    public var autoPushEnabled: Bool
    public var allowProxyDownload: Bool

    public init(json: JSONValue) {
        self.enabled = json["enabled"]?.bool ?? true
        self.upstreamBaseUrl = json["upstreamBaseUrl"]?.text ?? RokBotHTTPClient.defaultCloudflareUpdatesBase
        self.track = json["track"]?.text == "beta" ? "beta" : "stable"
        self.autoCheckEnabled = json["autoCheckEnabled"]?.bool ?? true
        self.autoCheckIntervalMinutes = max(5, min(1440, Int(json["autoCheckIntervalMinutes"]?.double ?? 30)))
        self.autoPushEnabled = json["autoPushEnabled"]?.bool ?? true
        self.allowProxyDownload = json["allowProxyDownload"]?.bool ?? true
    }
}

public struct HostUpdatesPlatformStatusModel: Sendable, Equatable, Identifiable {
    public var id: String { platform }
    public var platform: String
    public var versionName: String?
    public var versionCode: Int?
    public var deltaCount: Int
    public var downloadUrl: String?
    public var lastError: String?

    public init(platform: String, json: JSONValue) {
        self.platform = platform
        self.versionName = json["versionName"]?.text
        self.versionCode = json["versionCode"]?.double.map(Int.init)
        self.deltaCount = Int(json["deltaCount"]?.double ?? 0)
        self.downloadUrl = json["downloadUrl"]?.text
        self.lastError = json["lastError"]?.text
    }
}

public struct HostUpdatesConfigResponse: Sendable, Equatable {
    public var canEdit: Bool
    public var config: HostUpdatesConfigModel
    public var platforms: [String: HostUpdatesPlatformStatusModel]

    public init(json: JSONValue) {
        self.canEdit = json["canEdit"]?.bool ?? false
        self.config = HostUpdatesConfigModel(json: json["config"] ?? .object([:]))
        var map: [String: HostUpdatesPlatformStatusModel] = [:]
        if let plats = json["status"]?["platforms"]?.object {
            for (k, v) in plats {
                map[k] = HostUpdatesPlatformStatusModel(platform: k, json: v)
            }
        }
        self.platforms = map
    }
}

/// Bounded TTL and total-byte pruner for cached attachment/preview temp files in `temporaryDirectory`.
public enum TemporaryAttachmentCachePruner {
    public static let managedPrefixes = ["rokbot_att_", "rokbot_lib_", "rokbot_aud_", "ql_"]
    public static let defaultMaxAgeSeconds: TimeInterval = 24 * 60 * 60
    public static let defaultMaxTotalBytes: Int64 = 128 * 1024 * 1024
    public static let defaultLowWaterBytes: Int64 = 96 * 1024 * 1024

    private static let stateLock = NSLock()
    nonisolated(unsafe) private static var lastPruneDate: Date? = nil
    nonisolated(unsafe) private static var isPruning: Bool = false
    private static let minPruneIntervalSeconds: TimeInterval = 30

    public static func isManagedTempFilename(_ filename: String) -> Bool {
        managedPrefixes.contains { filename.hasPrefix($0) }
    }

    /// Builds a managed temporary filename for downloaded attachment videos so `TemporaryAttachmentCachePruner`
    /// bounds their retention and size under the `rokbot_att_` prefix.
    public static func managedVideoTempFilename(digest: String, name: String) -> String {
        let trimmed = name.replacingOccurrences(of: "/", with: "_")
        let safeName = (trimmed.isEmpty || trimmed == "." || trimmed == "..") ? "video.mp4" : trimmed
        return "rokbot_att_vid_\(digest.prefix(20))_\(safeName)"
    }

    public static func touch(_ url: URL, at date: Date = Date()) {
        try? FileManager.default.setAttributes([.modificationDate: date], ofItemAtPath: url.path)
    }

    public static func schedulePruneIfNeeded(
        directory: URL = FileManager.default.temporaryDirectory,
        excluding: [URL] = []
    ) {
        let now = Date()
        let shouldStart: Bool = stateLock.withLock {
            if isPruning { return false }
            if let last = lastPruneDate, now.timeIntervalSince(last) < minPruneIntervalSeconds {
                return false
            }
            isPruning = true
            lastPruneDate = now
            return true
        }
        guard shouldStart else { return }
        let excludedSet = Set(excluding.map { $0.standardizedFileURL })
        Task.detached(priority: .utility) {
            defer {
                stateLock.withLock { isPruning = false }
            }
            _ = pruneNow(in: directory, now: now, excluding: excludedSet)
        }
    }

    @discardableResult
    public static func pruneNow(
        in directory: URL = FileManager.default.temporaryDirectory,
        maxAge: TimeInterval = defaultMaxAgeSeconds,
        maxTotalBytes: Int64 = defaultMaxTotalBytes,
        lowWaterBytes: Int64 = defaultLowWaterBytes,
        now: Date = Date(),
        excluding: Set<URL> = []
    ) -> Int {
        let fm = FileManager.default
        let keys: [URLResourceKey] = [
            .isRegularFileKey,
            .fileSizeKey,
            .contentModificationDateKey,
            .creationDateKey,
        ]
        guard let urls = try? fm.contentsOfDirectory(
            at: directory,
            includingPropertiesForKeys: keys,
            options: [.skipsHiddenFiles, .skipsSubdirectoryDescendants]
        ) else {
            return 0
        }

        let excludedPaths = Set(excluding.map { $0.standardizedFileURL.path })
        let effectiveLowWater = max(0, min(lowWaterBytes, maxTotalBytes))
        var removedCount = 0
        var survivors: [(url: URL, size: Int64, mtime: Date)] = []
        var totalBytes: Int64 = 0

        for url in urls {
            let name = url.lastPathComponent
            guard isManagedTempFilename(name) else { continue }
            let stdPath = url.standardizedFileURL.path
            if excludedPaths.contains(stdPath) { continue }
            guard let vals = try? url.resourceValues(forKeys: Set(keys)),
                  vals.isRegularFile == true else {
                continue
            }
            let size = Int64(vals.fileSize ?? 0)
            let mtime = vals.contentModificationDate ?? vals.creationDate ?? Date.distantPast
            let age = now.timeIntervalSince(mtime)

            // Leave very recent in-flight `.part` downloads alone unless stale (> 1h).
            if (name.hasSuffix(".part") || name.contains(".part-")) && age < 3600 {
                continue
            }

            if maxAge >= 0 && age > maxAge {
                if (try? fm.removeItem(at: url)) != nil {
                    removedCount += 1
                    continue
                }
            }

            survivors.append((url: url, size: size, mtime: mtime))
            totalBytes += size
        }

        if totalBytes > maxTotalBytes {
            survivors.sort { $0.mtime < $1.mtime }
            for entry in survivors {
                if totalBytes <= effectiveLowWater { break }
                if (try? fm.removeItem(at: entry.url)) != nil {
                    totalBytes -= entry.size
                    removedCount += 1
                }
            }
        }

        return removedCount
    }

    @discardableResult
    public static func clearAll(
        in directory: URL = FileManager.default.temporaryDirectory
    ) -> Int {
        stateLock.withLock {
            lastPruneDate = nil
        }
        let fm = FileManager.default
        let keys: [URLResourceKey] = [.isRegularFileKey]
        guard let urls = try? fm.contentsOfDirectory(
            at: directory,
            includingPropertiesForKeys: keys,
            options: [.skipsHiddenFiles, .skipsSubdirectoryDescendants]
        ) else {
            return 0
        }
        var removedCount = 0
        for url in urls {
            guard isManagedTempFilename(url.lastPathComponent) else { continue }
            guard let vals = try? url.resourceValues(forKeys: Set(keys)),
                  vals.isRegularFile == true else {
                continue
            }
            if (try? fm.removeItem(at: url)) != nil {
                removedCount += 1
            }
        }
        return removedCount
    }
}

public extension WebViewURLPolicy {
    /// Validates and sanitizes an external browser URL (e.g., Canvas "Open in Safari"):
    /// requires `http` or `https` with a non-empty host, rejects embedded userinfo,
    /// and strips any `ticket` query parameter before external handoff.
    static func safeExternalBrowserURL(_ url: URL?) -> URL? {
        guard let url,
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              url.user == nil,
              url.password == nil,
              let host = url.host?.trimmingCharacters(in: .whitespacesAndNewlines),
              !host.isEmpty else {
            return nil
        }
        if let comps = URLComponents(url: url, resolvingAgainstBaseURL: true),
           comps.user != nil || comps.password != nil || (comps.host?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true) {
            return nil
        }
        let sanitized = externalSanitizedURL(url)
        guard let sanitizedScheme = sanitized.scheme?.lowercased(),
              sanitizedScheme == "http" || sanitizedScheme == "https",
              sanitized.user == nil,
              sanitized.password == nil,
              let sanitizedHost = sanitized.host?.trimmingCharacters(in: .whitespacesAndNewlines),
              !sanitizedHost.isEmpty else {
            return nil
        }
        return sanitized
    }

    /// Validates an Apple OTA `itms-services://` manifest install URL:
    /// requires scheme `itms-services`, no userinfo, and a single valid `https` `url=` query parameter
    /// pointing to a non-userinfo host.
    static func safeITMSServicesURL(_ url: URL?) -> URL? {
        guard let url,
              url.scheme?.lowercased() == "itms-services",
              url.user == nil,
              url.password == nil,
              var comps = URLComponents(url: url, resolvingAgainstBaseURL: true),
              comps.user == nil,
              comps.password == nil,
              let items = comps.queryItems else {
            return nil
        }
        let urlItems = items.filter { $0.name.lowercased() == "url" }
        guard urlItems.count == 1,
              let rawManifest = urlItems[0].value?.trimmingCharacters(in: .whitespacesAndNewlines),
              !rawManifest.isEmpty,
              let manifestURL = URL(string: rawManifest),
              let safeManifest = safeExternalBrowserURL(manifestURL),
              safeManifest.scheme?.lowercased() == "https" else {
            return nil
        }
        if safeManifest.absoluteString != manifestURL.absoluteString {
            comps.queryItems = items.map { item in
                if item.name.lowercased() == "url" {
                    return URLQueryItem(name: item.name, value: safeManifest.absoluteString)
                }
                return item
            }
            return comps.url ?? url
        }
        return url
    }

    /// Validates the update target URL for `UpdatesSettingsView`.
    /// When `provisioned` is true and `itmsServicesUrl` is non-empty, it must pass `safeITMSServicesURL`
    /// (failing closed rather than falling back to `downloadUrl`). Otherwise validates `downloadUrl`
    /// with `safeExternalBrowserURL`.
    static func safeAppUpdateTargetURL(
        provisioned: Bool,
        itmsServicesUrl: String?,
        downloadUrl: String?
    ) -> URL? {
        if provisioned,
           let rawITMS = itmsServicesUrl?.trimmingCharacters(in: .whitespacesAndNewlines),
           !rawITMS.isEmpty {
            return safeITMSServicesURL(URL(string: rawITMS))
        }
        guard let rawDownload = downloadUrl?.trimmingCharacters(in: .whitespacesAndNewlines),
              !rawDownload.isEmpty else {
            return nil
        }
        return safeExternalBrowserURL(URL(string: rawDownload))
    }
}
