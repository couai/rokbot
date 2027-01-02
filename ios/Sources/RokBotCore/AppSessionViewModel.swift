import Foundation
import Network
import SwiftUI
#if os(iOS) && canImport(AVFoundation)
import AVFoundation
#endif
#if canImport(WebKit)
import WebKit
#endif

// MARK: - Deep Link Router (API_CONTRACT §11)

public struct RokBotConnectUriParams: Sendable, Equatable {
    public var url: String?
    public var tailcat: String?
    public var username: String?
    public var password: String?
    public var token: String?
    public var auto: Bool
    public var tab: String?
    public var theme: AppAppearance?
    public var agentId: String?

    public init(
        url: String? = nil,
        tailcat: String? = nil,
        username: String? = nil,
        password: String? = nil,
        token: String? = nil,
        auto: Bool = false,
        tab: String? = nil,
        theme: AppAppearance? = nil,
        agentId: String? = nil
    ) {
        self.url = url
        self.tailcat = tailcat
        self.username = username
        self.password = password
        self.token = token
        self.auto = auto
        self.tab = tab
        self.theme = theme
        self.agentId = agentId
    }
}

public enum RokBotConnectQRParser {
    public static func parse(_ raw: String) -> RokBotConnectUriParams? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        // 1. rokbot://connect?... or rokbot-local://connect?...
        if let url = URL(string: trimmed), let params = RokBotDeepLink.parseConnectUri(url) {
            return params
        }

        let lower = trimmed.lowercased()

        // 2. Raw Tailcat link or node token
        if lower.hasPrefix("tailcat://connect/") || isRawTailcatToken(trimmed) {
            return RokBotConnectUriParams(url: nil, tailcat: trimmed)
        }

        // 3. Raw HTTP/HTTPS URL -> normalize to origin (strip /admin, /web, query, fragment)
        if lower.hasPrefix("http://") || lower.hasPrefix("https://"),
           let normalized = normalizeHttpOrigin(trimmed) {
            return RokBotConnectUriParams(url: normalized)
        }

        // 4. JSON payload { url|host|hostUrl, tailcat|tailcatLink, username|user, password, auto }
        if trimmed.hasPrefix("{"), trimmed.hasSuffix("}"),
           let data = trimmed.data(using: .utf8),
           let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
            func str(_ keys: [String]) -> String? {
                for key in keys {
                    if let val = obj[key] as? String {
                        let s = val.trimmingCharacters(in: .whitespacesAndNewlines)
                        if !s.isEmpty { return s }
                    }
                }
                return nil
            }
            let rawUrl = str(["url", "host", "hostUrl"])
            var normalizedUrl: String? = nil
            var tailcat = str(["tailcat", "tailcatLink"])
            if let rawUrl {
                let rl = rawUrl.lowercased()
                if rl.hasPrefix("http://") || rl.hasPrefix("https://") {
                    normalizedUrl = normalizeHttpOrigin(rawUrl)
                } else if rl.hasPrefix("tailcat://connect/") || isRawTailcatToken(rawUrl) {
                    if tailcat == nil { tailcat = rawUrl }
                }
            }
            guard normalizedUrl != nil || tailcat != nil else { return nil }
            let username = str(["username", "user"])
            let password = (obj["password"] as? String).flatMap { $0.isEmpty ? nil : $0 }
            let auto: Bool
            if let b = obj["auto"] as? Bool {
                auto = b
            } else if let n = obj["auto"] as? NSNumber {
                auto = n.intValue != 0
            } else if let s = obj["auto"] as? String {
                let sl = s.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                auto = sl == "1" || sl == "true" || sl == "yes"
            } else {
                auto = false
            }
            let theme: AppAppearance?
            switch str(["theme"])?.lowercased() {
            case "light": theme = .light
            case "dark": theme = .dark
            default: theme = nil
            }
            return RokBotConnectUriParams(
                url: normalizedUrl,
                tailcat: tailcat,
                username: username,
                password: password,
                auto: auto,
                theme: theme
            )
        }

        return nil
    }

    private static func isRawTailcatToken(_ value: String) -> Bool {
        guard value.hasPrefix("tc"), value.count >= 32 else { return false }
        return value.unicodeScalars.allSatisfy { scalar in
            CharacterSet.alphanumerics.contains(scalar) || scalar == "_" || scalar == "-"
        }
    }

    private static func normalizeHttpOrigin(_ raw: String) -> String? {
        guard var components = URLComponents(string: raw),
              let scheme = components.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              components.host != nil else {
            return nil
        }
        let path = components.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let lowerPath = path.lowercased()
        if path.isEmpty || lowerPath == "admin" || lowerPath.hasPrefix("admin/") || lowerPath == "web" || lowerPath.hasPrefix("web/") {
            components.path = ""
        } else {
            components.path = "/" + path.replacingOccurrences(of: "/+$", with: "", options: .regularExpression)
        }
        components.query = nil
        components.fragment = nil
        return components.string?.replacingOccurrences(of: "/+$", with: "", options: .regularExpression)
    }
}

public struct PluginPanelLaunchTarget: Identifiable, Sendable, Equatable {
    public let id: String
    public let pluginId: String
    public let conversationId: String?
    public let machineId: String?
    public let tabId: String?

    public init(
        pluginId: String,
        conversationId: String? = nil,
        machineId: String? = nil,
        tabId: String? = nil
    ) {
        self.id = "\(pluginId)-\(conversationId ?? "")-\(machineId ?? "")-\(tabId ?? "")"
        self.pluginId = pluginId
        self.conversationId = conversationId
        self.machineId = machineId
        self.tabId = tabId
    }
}

public enum RokBotDeepLink: Sendable, Equatable {
    case connect(RokBotConnectUriParams)
    case agent(id: String)
    case agentVoice(id: String)
    case incomingCall(agentId: String, callId: String, autoAccept: Bool)
    case plugin(pluginId: String, conversationId: String?, machineId: String?, tabId: String?)
    case settings(anchor: String, agentId: String?)
    case connectors
    case avatarStyle(agentId: String?)
    case home

    public static func parseConnectUri(_ url: URL) -> RokBotConnectUriParams? {
        guard let scheme = url.scheme?.lowercased(),
              scheme == "rokbot-local" || scheme == "rokbot" else {
            return nil
        }
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            return nil
        }
        let host = components.host?.lowercased() ?? ""
        let trimmedPath = components.path.trimmingCharacters(in: CharacterSet(charactersIn: "/")).lowercased()
        let isConnectRoute = (host == "connect" && trimmedPath.isEmpty) || (host.isEmpty && trimmedPath == "connect")
        guard isConnectRoute else { return nil }

        let items = components.queryItems ?? []
        func queryValue(_ name: String) -> String? {
            items.first(where: { $0.name.lowercased() == name })?.value?.trimmingCharacters(in: .whitespacesAndNewlines)
        }

        let rawTarget = queryValue("url")
        if let rawTarget, !rawTarget.isEmpty {
            let lowerTarget = rawTarget.lowercased()
            let isTailcatTarget = lowerTarget.hasPrefix("tailcat://connect/")
                || (rawTarget.hasPrefix("tc") && rawTarget.count > 30)
            if !isTailcatTarget {
                guard let targetURL = URL(string: rawTarget),
                      let targetScheme = targetURL.scheme?.lowercased(),
                      (targetScheme == "http" || targetScheme == "https"),
                      targetURL.host != nil else {
                    return nil
                }
            }
        }

        let tailcat = queryValue("tailcat").flatMap { $0.isEmpty ? nil : $0 }
        let username = queryValue("username").flatMap { $0.isEmpty ? nil : $0 }
        let password = queryValue("password").flatMap { $0.isEmpty ? nil : $0 }
        let token = queryValue("token").flatMap { $0.isEmpty ? nil : $0 }

        var auto = false
        if let autoItem = items.first(where: { $0.name.lowercased() == "auto" }) {
            let val = (autoItem.value ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if val.isEmpty || val == "1" || val == "true" || val == "yes" {
                auto = true
            }
        }

        let tab = queryValue("tab").flatMap { $0.isEmpty ? nil : $0.lowercased() }
        let agentId = queryValue("agentid").flatMap { $0.isEmpty ? nil : $0 }

        let theme: AppAppearance?
        switch queryValue("theme")?.lowercased() {
        case "light": theme = .light
        case "dark": theme = .dark
        default: theme = nil
        }

        // Allow tab/theme-only or tailcat-only deep links when url= is omitted,
        // while still rejecting bare links with no url, tailcat, tab, or theme.
        let normalizedUrl = (rawTarget?.isEmpty == false) ? rawTarget : nil
        if normalizedUrl == nil && tailcat == nil && tab == nil && theme == nil {
            return nil
        }

        return RokBotConnectUriParams(
            url: normalizedUrl,
            tailcat: tailcat,
            username: username,
            password: password,
            token: token,
            auto: auto,
            tab: tab,
            theme: theme,
            agentId: agentId
        )
    }

    public static func parse(_ url: URL) -> RokBotDeepLink? {
        if let connect = parseConnectUri(url) {
            return .connect(connect)
        }
        // Support relative plugin UI routes (e.g. /plugins/agy-remote/c/<id>, /plugin-ui/<id>, /local/plugins/<id>/ui)
        if url.scheme == nil {
            let path = url.path
            let rawSegs = path.split(separator: "/").map(String.init)
            var pluginId: String? = nil
            var subSegs: [String] = []
            if rawSegs.count >= 2 && (rawSegs[0] == "plugins" || rawSegs[0] == "plugin-ui") {
                pluginId = rawSegs[1]
                subSegs = Array(rawSegs.dropFirst(2))
            } else if rawSegs.count >= 4 && rawSegs[0] == "local" && rawSegs[1] == "plugins" && rawSegs[3] == "ui" {
                pluginId = rawSegs[2]
                subSegs = Array(rawSegs.dropFirst(4))
            }
            if let pid = pluginId?.trimmingCharacters(in: .whitespacesAndNewlines), !pid.isEmpty {
                let q = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems
                var convId = q?.first(where: { $0.name == "c" || $0.name == "conversationId" })?.value
                if convId == nil, let cIdx = subSegs.firstIndex(of: "c"), cIdx + 1 < subSegs.count {
                    convId = subSegs[cIdx + 1]
                }
                let machineId = q?.first(where: { $0.name == "machine" })?.value
                let tabId = q?.first(where: { $0.name == "tab" })?.value
                return .plugin(pluginId: pid, conversationId: convId, machineId: machineId, tabId: tabId)
            }
            return nil
        }
        guard let scheme = url.scheme?.lowercased(),
              scheme == "rokbot-local" || scheme == "rokbot" else {
            return nil
        }
        let host = url.host?.lowercased() ?? ""
        let comps = url.pathComponents.filter { $0 != "/" }
        let q = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems

        if host == "home" || (host.isEmpty && comps.first?.lowercased() == "home") {
            return .home
        }
        if host == "updates" || host == "update" {
            return .settings(anchor: "updates", agentId: nil)
        }
        if host == "connectors" || (host.isEmpty && comps.first?.lowercased() == "connectors") {
            return .connectors
        }
        if host == "avatar" || host == "avatar-style" {
            let aid = q?.first(where: { $0.name == "agentId" })?.value ?? comps.first
            return .avatarStyle(agentId: aid)
        }
        if host == "plugins" {
            let pluginId = comps.first?.trimmingCharacters(in: .whitespacesAndNewlines)
            if let pluginId, !pluginId.isEmpty {
                let convId = q?.first(where: { $0.name == "c" || $0.name == "conversationId" })?.value
                let machineId = q?.first(where: { $0.name == "machine" })?.value
                let tabId = q?.first(where: { $0.name == "tab" })?.value
                return .plugin(pluginId: pluginId, conversationId: convId, machineId: machineId, tabId: tabId)
            }
            return .settings(anchor: "plugins", agentId: nil)
        }
        if host == "agent", let id = comps.first, !id.isEmpty {
            let voiceVal = q?.first(where: { $0.name.lowercased() == "voice" })?.value?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let incomingCallId = q?.first(where: { $0.name.lowercased() == "incomingcallid" })?.value?.trimmingCharacters(in: .whitespacesAndNewlines)
            if let incomingCallId, !incomingCallId.isEmpty {
                // External URLs must never auto-accept an incoming call; auto-accept is reserved
                // exclusively for in-process verified UNUserNotificationCenter action tokens.
                return .incomingCall(agentId: id, callId: incomingCallId, autoAccept: false)
            }
            if voiceVal == "1" || voiceVal == "true" || voiceVal == "yes" {
                return .agentVoice(id: id)
            }
            return .agent(id: id)
        }
        if host == "settings" || comps.contains(where: { $0.lowercased() == "settings" }) {
            let settingsIdx = comps.firstIndex(where: { $0.lowercased() == "settings" })
            let afterSettings: String? = settingsIdx.flatMap { idx in
                let nextIdx = comps.index(after: idx)
                return nextIdx < comps.endIndex ? comps[nextIdx] : nil
            }
            let rawAnchor: String
            if host == "settings" {
                rawAnchor = comps.first ?? (q?.first(where: { $0.name == "id" })?.value ?? "")
            } else {
                rawAnchor = afterSettings ?? (q?.first(where: { $0.name == "id" })?.value ?? "")
            }
            let anchor = Self.canonicalSettingsAnchor(rawAnchor)
            let aid = q?.first(where: { $0.name == "agentId" })?.value
            return .settings(anchor: anchor, agentId: aid)
        }
        return nil
    }

    public static func canonicalSettingsAnchor(_ raw: String) -> String {
        switch raw.lowercased() {
        case "usage", "usage-and-billing", "usage-breakdown", "personal-usage", "plan", "billing":
            return "usage"
        case "model", "models":
            return "model"
        case "input-suggestions", "suggestions":
            return "input-suggestions"
        case "proactive-interaction", "proactive":
            return "proactive-interaction"
        case "migrate", "import-memory":
            return "migrate"
        case "updates", "update-status", "update-channel", "automatic-updates":
            return "updates"
        case "about":
            return "about"
        case "avatar-style":
            return "avatar-style"
        case "widget", "widgets", "widget-style":
            return "widget-style"
        case "computer", "computers", "remote-desktop", "bot-computer", "local-execution", "egress", "cua", "cua-driver", "desktop-control":
            return "computers"
        case "plugins", "coding-agents":
            return "plugins"
        case "coding-workbench":
            return "coding-workbench"
        case "notifications", "push":
            return "notifications"
        case "vault", "secrets", "vault-secrets":
            return "vault"
        case "memory", "shared-memory":
            return "memory"
        case "context":
            return "context"
        case "connection", "pairing":
            return "connection"
        case "diagnostics", "diagnostic":
            return "diagnostics"
        case "account", "profile":
            return "account"
        default:
            return raw.lowercased()
        }
    }
}

// MARK: - App Session Coordinator

@MainActor
@Observable
public final class AppSessionViewModel {
    public private(set) var hostProfile: HostProfile?
    public private(set) var isPaired: Bool = false
    public private(set) var isBootstrapping: Bool = true
    public private(set) var connectionState: SSEConnectionState = .disconnected
    public private(set) var routeMode: String?
    public private(set) var needsModel: Bool = false
    public private(set) var diskPressureWarning: String?
    public private(set) var profileDisplayName: String?
    public private(set) var profileAvatarDataUrl: String?
    public private(set) var notifications: [HostNotification] = []
    public private(set) var hasUnreadNotification: Bool = false
    public private(set) var unreadNotificationIds: Set<String> = []
    public private(set) var isSnapshotStale: Bool = false
    public private(set) var savedAccounts: [SavedAccount] = []
    public private(set) var pluginRuntime: PluginRuntimePayload?
    public private(set) var pluginAccentHex: String?
    public private(set) var modelSummary: ModelSummaryResponse?
    public private(set) var modelSummaryRevision: Int = 0
    public private(set) var activityInbox: [ActivityInboxItem] = []
    public private(set) var activityInboxRevision: Int = 0
    public private(set) var activeVoiceCallNudge: VoiceCallNudge?
    public private(set) var activeIncomingCall: IncomingVoiceCall?
    public private(set) var pendingIncomingCallId: String?
    public private(set) var availableAppUpdate: AppUpdateManifest?
    public var isAppUpdateDismissed: Bool = false
    public private(set) var isCheckingAppUpdate: Bool = false
    public private(set) var updatesConfigRevision: Int = 0
    private var lastUpdateCheckAt: Date?
    private(set) var sessionEpoch: UInt64 = 0
    private(set) var isSigningOut = false
    private(set) var isHandlingUnauthorized = false
    private var unauthorizedHandlingToken: UInt64 = 0
    private var transcriptTailCache: [String: [TranscriptEntry]] = [:]
    private var transcriptCacheRevision: Int = 0
    private var transcriptCacheEntryRevisions: [String: [String: Int]] = [:]
    private var tailPrefetchTimestamps: [String: Date] = [:]
    private var tailPrefetchInFlight: Set<String> = []
    private(set) var deferredRefreshTask: Task<Void, Never>?
    private var lastMarkReadSentAt: [String: Date] = [:]

    public var appearance: AppAppearance = .system
    public var language: AppLanguage = .system
    private var languageManuallySet: Bool = false

    public var effectiveLocaleCode: String {
        L10n.effectiveLocaleCode(for: language)
    }
    public var globalAvatarStyle: BotAvatarStyle = .orb
    public let widgetDeckSuiteName: String?
    private let mediaDiskCache: MediaDiskCache
    private let temporaryAttachmentDirectory: URL
    public var widgetStyle: WidgetStyleConfig
    public var lastUserTaskHints: [String: String] = [:]

    public func recordUserTaskHint(agentId: String, rawUserText: String) {
        guard !agentId.isEmpty else { return }
        if let hint = TaskDescriptionFormatter.summarizeUserPromptForTask(rawUserText, maxLen: 44) {
            lastUserTaskHints[agentId] = hint
        }
    }
    public var botColorInChat: Bool = false
    public var streamingReplies: Bool = false
    public var hapticsEnabled: Bool = true
    public private(set) var isForegroundScene: Bool = true
    public var onIncomingNotification: (@MainActor @Sendable (HostNotification) -> Void)?
    public var onCancelIncomingCallNotification: (@MainActor @Sendable (String) -> Void)?
    /// Injected by the iOS app target to wrap background SQLite WAL writes inside `beginBackgroundTask`.
    public var backgroundTaskRunner: (@MainActor (@escaping @Sendable (@escaping @Sendable () -> Void) -> Void) -> Void)?
    /// Called after Host notification settings are fetched (when `sound` or `playSound` fields are present).
    public var onHostNotificationSettingsLoaded: (@MainActor @Sendable (NotificationSettings) -> Void)?
    /// Injected by the iOS app target to trigger `WidgetCenter.shared.reloadTimelines(ofKind:)`.
    public var onWidgetDeckUpdated: (@MainActor @Sendable () -> Void)?
    /// Injectable `@MainActor` hook for deterministic unit testing of WebView data cleanup without spawning a WebContent process.
    @ObservationIgnored public var websiteDataCleanupHandler: (@MainActor () async -> Void)?
    /// Injectable `@MainActor` hook invoked on `signOut`, `switchAccount`, and paired host switches
    /// to clear app-target image/thumbnail/data-URL caches (`ChatAttachmentImageCache`, `VideoThumbnailCache`, `DataURLImageDecoder`).
    @ObservationIgnored public var mediaCacheCleanupHandler: (@MainActor () async -> Void)?
    /// Injectable `@MainActor` hook invoked at session boundaries (`signOut`, `switchAccount`, `login`, `performAutoConnect`)
    /// to clear pending Live Activity intent actions, end stale Live Activities, and re-bind notification/APNs state.
    @ObservationIgnored public var sessionBoundaryResetHandler: (@MainActor () async -> Void)?
    public private(set) var shouldShowOfflineUI: Bool = false
    public private(set) var isManualReconnecting: Bool = false
    public private(set) var lastReconnectError: String? = nil
    public static let foregroundOfflineGraceSeconds: TimeInterval = 8.0
    public var activeChatAgentId: String? {
        didSet {
            home.setActiveChatAgentId(activeChatAgentId)
            if let agentId = activeChatAgentId, !agentId.isEmpty {
                markNotificationsReadForAgent(agentId)
            }
        }
    }

    func syncActiveChatReadDebounced(agentId: String, force: Bool = false) {
        guard !agentId.isEmpty, isPaired else { return }
        let now = Date()
        if !force, let prev = lastMarkReadSentAt[agentId], now.timeIntervalSince(prev) < 0.5 {
            return
        }
        lastMarkReadSentAt[agentId] = now
        let httpRef = http
        Task {
            try? await httpRef.markAgentRead(id: agentId)
            try? await httpRef.markAgentViewed(id: agentId)
        }
    }
    public var pendingJumpEntryId: String?
    public var pendingChatSearchAgentId: String?
    public var isSettingsPresented: Bool = false
    public var settingsDeepLinkAnchor: String?
    public var settingsDeepLinkDestination: String?
    public var isAboutOnlyPresented: Bool = false
    public var isConnectorsPresented: Bool = false
    public var isPluginsPresented: Bool = false
    public var isWorkbenchPresented: Bool = false
    public var activeWorkbenchTabId: String? = nil
    public var workbenchLaunchParams: WorkbenchLaunchParams? = nil
    public var pendingPluginPanel: PluginPanelLaunchTarget? = nil

    public var normalizedWorkbenchTabs: [PluginRuntimeWorkbenchTab] {
        pluginRuntime?.normalizedWorkbenchTabs ?? []
    }

    public func openWorkbench(tabId: String? = nil, params: WorkbenchLaunchParams? = nil) {
        isSettingsPresented = false
        isConnectorsPresented = false
        isPluginsPresented = false
        let tabs = normalizedWorkbenchTabs
        if let tabId, tabs.contains(where: { $0.id == tabId }) {
            activeWorkbenchTabId = tabId
        } else if let paramsTab = params?.tabId, tabs.contains(where: { $0.id == paramsTab }) {
            activeWorkbenchTabId = paramsTab
        } else {
            activeWorkbenchTabId = tabs.first?.id ?? tabId
        }
        workbenchLaunchParams = params
        isWorkbenchPresented = true
    }

    public func closeWorkbench() {
        isWorkbenchPresented = false
        workbenchLaunchParams = nil
    }
    public var isAvatarStylePresented: Bool = false
    public var isAddAccountPresented: Bool = false
    public var showOnboarding: Bool = false
    public var avatarStyleTargetAgentId: String?
    public var pendingConnectParams: RokBotConnectUriParams?
    public var pendingConnectConfirmation: RokBotConnectUriParams?
    public var isAutoPairing: Bool = false
    public var toastMessage: String?

    // App-wide Voice Call state (persists across Home / Chat / Settings navigation)
    public var voiceCallAgentId: String?
    public var isVoiceCallPresented: Bool = false
    public var isVoiceCallExpanded: Bool = true
    public var voiceCallFeedbackAgentId: String?
    public var voiceCallFeedbackReceipt: VoiceCallReceipt?
    public private(set) var pendingOptimisticVoiceReceiptsByAgent: [String: [VoiceCallReceipt]] = [:]
    private var activeVoiceReceiptToken: UUID?
    private var isUpdatingVoiceReceiptViaToken = false
    public var onOptimisticVoiceReceiptCreated: (@MainActor (String, VoiceCallReceipt) -> Void)? {
        didSet {
            if !isUpdatingVoiceReceiptViaToken {
                activeVoiceReceiptToken = nil
            }
        }
    }

    public let http: RokBotHTTPClient
    public let secrets: any SecretStore
    public let store: PersistenceStore
    public let home: HomeViewModel
    public let voiceCall: VoiceCallEngine
    public let tailcat: TailcatTunnelManager
    public var isTailcatActive: Bool = false

    public static let longBackgroundThresholdSeconds: TimeInterval = 30
    public static let socketResetBackgroundThresholdSeconds: TimeInterval = 5

    public static func shouldResetSocketsOnResume(backgroundedAt: Date?, now: Date = Date()) -> Bool {
        guard let backgroundedAt else { return false }
        return now.timeIntervalSince(backgroundedAt) >= socketResetBackgroundThresholdSeconds
    }

    private var mainSSE: SSEStreamClient?
    private var notifSSE: SSEStreamClient?
    private var pathMonitor: NWPathMonitor?
    private var lastNetworkSignature: NetworkPathSignature?
    private final class AudioRouteObserverBox: @unchecked Sendable {
        private let lock = NSLock()
        private var observer: NSObjectProtocol?

        var isActive: Bool {
            lock.withLock { observer != nil }
        }

        func set(_ newObserver: NSObjectProtocol?) {
            let old = lock.withLock { () -> NSObjectProtocol? in
                let prev = observer
                observer = newObserver
                return prev
            }
            if let old {
                NotificationCenter.default.removeObserver(old)
            }
        }

        func clear() {
            set(nil)
        }
    }

    private let audioRouteObserverBox = AudioRouteObserverBox()
    private var audioRouteRefreshTask: Task<Void, Never>?
    private var lastObservedWidgetContext: String?
    private(set) var scenePhaseTask: Task<Void, Never>?
    private(set) var offlineGraceTask: Task<Void, Never>?
    private(set) var snapshotSaveTask: Task<Void, Never>?
    private(set) var foregroundRetryTask: Task<Void, Never>?
    private var lastSyncedHostLocaleKey: String?
    private var backgroundedAt: Date?
    private var pendingLastEventIds: [String: (hostId: String, id: String)] = [:]
    private var lastEventIdFlushTask: Task<Void, Never>?
    private struct ActiveOutboxPass {
        let id: UUID
        let task: Task<Void, Never>
        let ignoreBackoff: Bool
        let generationAtStart: UInt64
    }

    @MainActor
    private final class OutboxAsyncGate {
        private var isLocked = false
        private var waiters: [CheckedContinuation<Void, Never>] = []

        func withLock<T>(_ operation: @MainActor () async throws -> T) async rethrows -> T {
            await acquire()
            defer { release() }
            return try await operation()
        }

        private func acquire() async {
            if !isLocked {
                isLocked = true
                return
            }
            await withCheckedContinuation { continuation in
                waiters.append(continuation)
            }
        }

        private func release() {
            if !waiters.isEmpty {
                let next = waiters.removeFirst()
                next.resume()
            } else {
                isLocked = false
            }
        }
    }

    private var outboxTask: Task<Void, Never>?
    private var activeOutboxPass: ActiveOutboxPass?
    private let outboxStoreGate = OutboxAsyncGate()
    private var outboxMutationGeneration: UInt64 = 0
    private var activeChatListenerToken: UUID?
    private var activeTranscriptListener: (@MainActor (HostSSEEvent) -> Void)?
    private var activeExtrasListener: (@MainActor (HostSSEEvent) -> Void)?
    private var activeTranscriptRefreshTail: (@MainActor () -> Void)?
    private var activeOutboxFlushedListener: (@MainActor (String, String, String) -> Void)?
    private var mainSSEConnectedOnce = false
    private var notificationWatermark = NotificationReadWatermark()
    private var bootstrapTask: Task<Void, Never>?

    public init(
        http: RokBotHTTPClient? = nil,
        secrets: (any SecretStore)? = nil,
        store: PersistenceStore? = nil,
        tailcatRuntime: (any TailcatNativeRuntime)? = nil,
        widgetDeckSuiteName: String? = WidgetDeckSharedStore.appGroupId,
        mediaDiskCache: MediaDiskCache = .shared,
        temporaryAttachmentDirectory: URL = FileManager.default.temporaryDirectory
    ) {
        let resolvedHTTP = http ?? RokBotHTTPClient()
        let resolvedSecrets = secrets ?? KeychainStore()
        let resolvedStore: PersistenceStore = store ?? PersistenceStore.makeDefault()
        self.http = resolvedHTTP
        self.secrets = resolvedSecrets
        self.store = resolvedStore
        self.widgetDeckSuiteName = widgetDeckSuiteName
        self.mediaDiskCache = mediaDiskCache
        self.temporaryAttachmentDirectory = temporaryAttachmentDirectory
        self.widgetStyle = WidgetDeckSharedStore.loadStyle(suiteName: widgetDeckSuiteName)
        self.tailcat = TailcatTunnelManager(runtime: tailcatRuntime, secrets: resolvedSecrets)
        self.home = HomeViewModel(http: resolvedHTTP, store: resolvedStore)
        self.voiceCall = VoiceCallEngine(http: resolvedHTTP, store: resolvedStore)

        self.bootstrapTask = Task<Void, Never> { [weak self] in
            guard let self else { return }
            await self.runBootstrap()
        }
    }

    deinit {
        audioRouteObserverBox.clear()
    }

    public func bootstrap() async {
        if let existing = bootstrapTask {
            await existing.value
            return
        }
        let task = Task<Void, Never> { [weak self] in
            guard let self else { return }
            await self.runBootstrap()
        }
        bootstrapTask = task
        await task.value
    }

    private func runBootstrap() async {
        defer {
            isBootstrapping = false
            bootstrapTask = nil
        }
        appearance = await store.loadAppearance()
        let savedLanguage = await store.loadLanguage()
        if !languageManuallySet {
            language = savedLanguage
            L10n.language = savedLanguage
        }
        globalAvatarStyle = await store.loadGlobalAvatarStyle()
        hapticsEnabled = await store.loadHapticsEnabled()
        botColorInChat = await store.loadBotColorInChat()
        streamingReplies = await store.loadStreamingReplies()
        RokBotHaptics.isEnabled = hapticsEnabled

        let bootEpoch = sessionEpoch
        await installHTTPUnauthorizedHandler(forEpoch: bootEpoch)
        await http.setTailcatFailureHandler { [weak self] in
            await MainActor.run {
                self?.handleTailcatTransportFailure()
            }
        }

        self.savedAccounts = await store.loadSavedAccounts()
        guard sessionEpoch == bootEpoch else { return }

        if let savedHost = await store.loadHostProfile(),
           sessionEpoch == bootEpoch,
           let token = try? secrets.loadSecret(forAccount: savedHost.hostId),
           !token.isEmpty {
            let isTcGateway = TailcatTunnelManager.looksLikeTailcatInput(savedHost.gatewayUrl)
            let directURL: URL? = {
                guard !isTcGateway,
                      let url = URL(string: savedHost.gatewayUrl),
                      let scheme = url.scheme?.lowercased(),
                      scheme == "http" || scheme == "https",
                      let host = url.host, !host.isEmpty else {
                    return nil
                }
                return url
            }()
            let savedTcLink = TailcatTunnelManager.normalizeLink(savedHost.tailcatLink ?? (isTcGateway ? savedHost.gatewayUrl : ""))
            if directURL == nil && savedTcLink == nil {
                self.isBootstrapping = false
                return
            }
            self.hostProfile = savedHost
            self.isPaired = true
            self.isBootstrapping = false
            voiceCall.configure(hostId: savedHost.hostId)
            if let directURL {
                await http.configureDualPath(directBaseURL: directURL, tailcatBaseURL: nil, token: token)
                await syncCurrentAccountToStore(token: token)
                await evaluateOnboardingStatus(for: savedHost)
                await loadCachedHome(hostId: savedHost.hostId)
                await startStreams(profile: savedHost, baseURL: directURL, token: token)
                await refreshAll()
                if savedHost.preferTailcat, let tc = savedTcLink, await tailcat.isRuntimeAvailable() {
                    scheduleTailcatActivation(link: tc, directURL: directURL, token: token, epoch: sessionEpoch)
                }
            } else if let tc = savedTcLink, await tailcat.isRuntimeAvailable() {
                if let started = try? await tailcat.startAndProbe(link: tc, timeoutSeconds: 10, probe: { [http] u in
                    await http.probeHealth(baseURL: u)
                }) {
                    guard sessionEpoch == bootEpoch else {
                        await tailcat.stop()
                        return
                    }
                    await http.configureDualPath(directBaseURL: nil, tailcatBaseURL: started.localURL, token: token)
                    self.isTailcatActive = true
                    self.routeMode = await tailcat.routeLabel(hasConfiguredLink: true, preferTailcat: true)
                    await syncCurrentAccountToStore(token: token)
                    await evaluateOnboardingStatus(for: savedHost)
                    await loadCachedHome(hostId: savedHost.hostId)
                    await startStreams(profile: savedHost, baseURL: started.localURL, token: token)
                    await refreshAll()
                }
            }
            startNetworkMonitor()
            startAudioRouteMonitoring()
            Task { [weak self] in
                await self?.checkAppUpdates(force: false)
            }
        } else {
            self.isBootstrapping = false
        }
    }

    public func setAppearance(_ newAppearance: AppAppearance) {
        appearance = newAppearance
        Task { try? await store.saveAppearance(newAppearance) }
    }

    public func setLanguage(_ newLanguage: AppLanguage) {
        languageManuallySet = true
        language = newLanguage
        L10n.language = newLanguage
        Task { try? await store.saveLanguage(newLanguage) }
        if isPaired {
            let effective = L10n.effectiveLocaleCode(for: newLanguage)
            lastSyncedHostLocaleKey = "\(hostProfile?.hostId ?? ""):\(effective)"
            Task { _ = try? await http.setHostSettings(["osLocale": .string(effective)]) }
        }
    }

    public func setGlobalAvatarStyle(_ style: BotAvatarStyle) {
        globalAvatarStyle = style
        Task {
            try? await store.saveGlobalAvatarStyle(style)
            _ = try? await http.setHostSettings(["defaultBotAvatarStyle": .string(style.rawValue)])
        }
    }

    public func setWidgetStyle(_ config: WidgetStyleConfig) {
        widgetStyle = config
        WidgetDeckSharedStore.saveStyle(config, suiteName: widgetDeckSuiteName)
        onWidgetDeckUpdated?()
    }

    public func setHapticsEnabled(_ enabled: Bool) {
        hapticsEnabled = enabled
        RokBotHaptics.isEnabled = enabled
        Task {
            try? await store.saveHapticsEnabled(enabled)
            if let updated = try? await http.setHostSettings(["hapticFeedbackEnabled": .bool(enabled)]) {
                home.updateSettings(updated)
            }
        }
    }

    public func setBotColorInChat(_ enabled: Bool) {
        botColorInChat = enabled
        Task {
            try? await store.saveBotColorInChat(enabled)
            if let updated = try? await http.setHostSettings(["botColorInChatEnabled": .bool(enabled)]) {
                home.updateSettings(updated)
            }
        }
    }

    public func setStreamingReplies(_ enabled: Bool) {
        streamingReplies = enabled
        Task {
            try? await store.saveStreamingReplies(enabled)
            if let updated = try? await http.setHostSettings(["streamingReplies": .bool(enabled)]) {
                home.updateSettings(updated)
            }
        }
    }

    public func openAgent(_ agentId: String, jumpToEntryId: String? = nil) {
        pendingJumpEntryId = jumpToEntryId
        home.pendingJumpEntryId = jumpToEntryId
        isSettingsPresented = false
        isConnectorsPresented = false
        isAvatarStylePresented = false
        activeChatAgentId = agentId
    }

    public func consumePendingJumpEntryId() -> String? {
        let id = pendingJumpEntryId ?? home.consumePendingJumpEntryId()
        pendingJumpEntryId = nil
        return id
    }

    public func updateCachedProfile(displayName: String?, avatarDataUrl: String?) {
        if let displayName { self.profileDisplayName = displayName }
        self.profileAvatarDataUrl = avatarDataUrl
    }

    public func setAgentAvatarStyle(agentId: String, style: BotAvatarStyle) async throws {
        if let updated = try await http.patchAgentAvatarStyle(id: agentId, style: style) {
            home.upsertAgent(updated)
        } else if var local = home.agent(for: agentId) {
            local.avatarStyle = style
            local.explicitAvatarStyle = style
            home.upsertAgent(local)
        }
    }

    public func resolvedAvatarStyle(for agent: AgentSummary) -> BotAvatarStyle {
        agent.explicitAvatarStyle ?? globalAvatarStyle
    }

    // MARK: - Sign In & Multi-Account

    public static func savedAccountTokenKey(for accountId: String) -> String {
        "saved-account:\(accountId)"
    }

    public func isCurrentAccount(_ account: SavedAccount) -> Bool {
        guard isPaired, let currentUrl = hostProfile?.gatewayUrl else { return false }
        let currentUser = hostProfile?.user?.username ?? ""
        return SavedAccount.makeId(hostUrl: currentUrl, username: currentUser) == account.id
    }

    public nonisolated static func resolveCanonicalOrigin(enteredURL: URL, reportedGatewayURL: String?) -> URL {
        func unwrapHost(_ host: String?) -> String {
            guard var h = host?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !h.isEmpty else {
                return ""
            }
            while h.hasSuffix(".") {
                h.removeLast()
            }
            if h.hasPrefix("[") && h.hasSuffix("]") && h.count >= 2 {
                h.removeFirst()
                h.removeLast()
            }
            return h
        }
        func isLoopbackHost(_ host: String?) -> Bool {
            let h = unwrapHost(host)
            return h == "127.0.0.1" || h == "localhost" || h == "::1"
        }
        func isPrivateOrLoopbackIpv4(_ a: Int, _ b: Int) -> Bool {
            if a == 0 || a == 10 || a == 127 { return true }
            if a == 169 && b == 254 { return true }
            if a == 172 && b >= 16 && b <= 31 { return true }
            if a == 192 && b == 168 { return true }
            if a == 100 && b >= 64 && b <= 127 { return true }
            return false
        }
        func parseIpv4Octets(_ raw: String) -> (Int, Int, Int, Int)? {
            let parts = raw.split(separator: ".", omittingEmptySubsequences: false)
            guard parts.count == 4 else { return nil }
            var vals: [Int] = []
            vals.reserveCapacity(4)
            for part in parts {
                guard !part.isEmpty, part.count <= 3,
                      part.unicodeScalars.allSatisfy({ $0.value >= 48 && $0.value <= 57 }),
                      let v = Int(part), v >= 0, v <= 255 else {
                    return nil
                }
                vals.append(v)
            }
            return (vals[0], vals[1], vals[2], vals[3])
        }
        func isHexSegment(_ s: Substring) -> Bool {
            !s.isEmpty && s.count <= 4 && s.unicodeScalars.allSatisfy {
                ($0.value >= 48 && $0.value <= 57) || ($0.value >= 97 && $0.value <= 102)
            }
        }
        func isPrivateOrLoopbackHost(_ host: String?) -> Bool {
            let h = unwrapHost(host)
            guard !h.isEmpty else { return false }
            if h == "localhost" || h.hasSuffix(".localhost") || h == "::1" || h == "0.0.0.0" || h == "::"
                || h.hasSuffix(".local") || h.hasSuffix(".internal") || h.hasSuffix(".lan") {
                return true
            }
            if let v4 = parseIpv4Octets(h) {
                return isPrivateOrLoopbackIpv4(v4.0, v4.1)
            }
            if h.hasPrefix("::ffff:") {
                let tail = String(h.dropFirst("::ffff:".count))
                if let mappedV4 = parseIpv4Octets(tail) {
                    return isPrivateOrLoopbackIpv4(mappedV4.0, mappedV4.1)
                }
                let hexParts = tail.split(separator: ":", omittingEmptySubsequences: false)
                if hexParts.count == 2, isHexSegment(hexParts[0]), isHexSegment(hexParts[1]),
                   let hi = UInt16(hexParts[0], radix: 16) {
                    return isPrivateOrLoopbackIpv4(Int((hi >> 8) & 0xff), Int(hi & 0xff))
                }
            }
            if h.contains(":") {
                if let colonIdx = h.firstIndex(of: ":") {
                    let first = h[..<colonIdx]
                    if first.count >= 2 && first.count <= 4 && first.allSatisfy({
                        let v = $0.asciiValue ?? 0
                        return (v >= 48 && v <= 57) || (v >= 97 && v <= 102)
                    }) {
                        if first.hasPrefix("fc") || first.hasPrefix("fd") { return true }
                        if first.hasPrefix("fe8") || first.hasPrefix("fe9") || first.hasPrefix("fea") || first.hasPrefix("feb") {
                            return true
                        }
                    }
                }
                return false
            }
            // Single-label internal hostnames (e.g. Docker service name `http://rokbot:18990`).
            return !h.contains(".")
        }
        func strippingTrailingSlash(_ u: URL) -> URL {
            var s = u.absoluteString
            while s.hasSuffix("/") {
                s.removeLast()
            }
            return URL(string: s) ?? u
        }

        let fallback = strippingTrailingSlash(enteredURL)
        guard let raw = reportedGatewayURL?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty,
              let reported = URL(string: raw),
              let scheme = reported.scheme?.lowercased(),
              (scheme == "http" || scheme == "https"),
              reported.host != nil else {
            return fallback
        }
        let repLoopback = isLoopbackHost(reported.host)
        let entLoopback = isLoopbackHost(enteredURL.host)
        let repPrivate = isPrivateOrLoopbackHost(reported.host)
        let entPrivate = isPrivateOrLoopbackHost(enteredURL.host)
        let sameHost = unwrapHost(reported.host) == unwrapHost(enteredURL.host)
        if repLoopback && !entLoopback {
            return fallback
        }
        if repPrivate && !entPrivate {
            return fallback
        }
        if repPrivate && !entLoopback && !sameHost {
            return fallback
        }
        if enteredURL.scheme?.lowercased() == "https" && scheme == "http" {
            return fallback
        }
        return strippingTrailingSlash(reported)
    }

    public func login(
        hostURLString: String,
        username: String,
        password: String,
        preferTailcat: Bool = true,
        explicitTailcatLink: String? = nil
    ) async throws {
        var trimmed = hostURLString.trimmingCharacters(in: .whitespacesAndNewlines)
        let isTailcatEntry = TailcatTunnelManager.looksLikeTailcatInput(trimmed)
        let validatedTailcat: String?
        let validatedHTTPURL: URL?

        if isTailcatEntry {
            guard await tailcat.isRuntimeAvailable() else {
                throw RokBotError.invalidURL(
                    L10n.t(
                        "当前 iOS 版本暂未内置 Tailcat 运行时，请填写 HTTP/HTTPS Host 地址。",
                        "This iOS build does not bundle the Tailcat runtime yet. Please enter an HTTP(S) Host URL."
                    )
                )
            }
            guard let normalizedTc = TailcatTunnelManager.normalizeLink(trimmed) else {
                throw RokBotError.invalidURL(L10n.t("请输入有效的 Tailcat 链接", "Enter a valid Tailcat link"))
            }
            validatedTailcat = normalizedTc
            validatedHTTPURL = nil
        } else {
            if !trimmed.contains("://") {
                trimmed = "http://\(trimmed)"
            }
            while trimmed.hasSuffix("/") {
                trimmed.removeLast()
            }
            guard let url = URL(string: trimmed), url.host != nil else {
                throw RokBotError.invalidURL(L10n.t("请输入有效的 Host 地址", "Enter a valid Host URL"))
            }
            validatedTailcat = nil
            validatedHTTPURL = url
        }

        UserDefaults.standard.set(preferTailcat, forKey: "rokbot.preferTailcat")

        let wasPaired = isPaired
        let previousHostId = hostProfile?.hostId
        if wasPaired {
            await syncCurrentAccountToStore()
        }

        let loginEpoch = invalidateSessionLifecycle(bumpEpoch: true)
        http.resetConnectionsSync()
        await stopStreams()
        await tailcat.stop()
        isTailcatActive = false
        if wasPaired {
            await clearWebViewCookiesAndStorage()
            await clearMediaAndAttachmentCaches()
            resetSessionVolatileCaches()
        } else {
            HTTPCookieStorage.shared.removeCookies(since: .distantPast)
        }
        guard sessionEpoch == loginEpoch else {
            throw CancellationError()
        }
        await installHTTPUnauthorizedHandler(forEpoch: loginEpoch)

        let clientId = getOrCreateInstallId()
        let deviceName = currentDeviceName()
        let req = PairRequest(
            deviceName: deviceName,
            clientDeviceId: clientId,
            username: username.isEmpty ? "admin" : username,
            password: password
        )

        if let normalizedTc = validatedTailcat {
            guard let started = try await tailcat.startAndProbe(link: normalizedTc, timeoutSeconds: 12, probe: { [http] u in
                await http.probeHealth(baseURL: u)
            }) else {
                throw RokBotError.network(
                    L10n.t("无法通过 Tailcat 连接到 Host，请检查链接或稍后重试。", "Unable to reach Host over Tailcat. Check the link and try again.")
                )
            }
            let resp: PairResponse
            do {
                resp = try await http.login(hostURL: started.localURL, request: req)
            } catch {
                await tailcat.stop()
                throw error
            }
            let fallbackHTTP: URL? = {
                let raw = resp.gatewayUrl.trimmingCharacters(in: .whitespacesAndNewlines)
                guard let u = URL(string: raw),
                      let scheme = u.scheme?.lowercased(),
                      (scheme == "http" || scheme == "https"),
                      let host = u.host?.lowercased(),
                      host != "127.0.0.1", host != "localhost", host != "::1", host != "[::1]" else {
                    return nil
                }
                return u
            }()
            let profile = HostProfile(
                gatewayUrl: fallbackHTTP?.absoluteString ?? normalizedTc,
                deviceId: resp.deviceId,
                user: resp.user,
                tailcatLink: normalizedTc,
                preferTailcat: true
            )
            try secrets.saveSecret(resp.token, forAccount: profile.hostId)
            try await store.saveHostProfile(profile)
            if wasPaired || (previousHostId != nil && previousHostId != profile.hostId) {
                home.reset()
                resetSessionVolatileCaches()
            }
            self.hostProfile = profile
            self.isPaired = true
            self.isTailcatActive = true
            self.routeMode = await tailcat.routeLabel(hasConfiguredLink: true, preferTailcat: true)
            self.profileDisplayName = resp.user?.displayName ?? resp.user?.username
            self.profileAvatarDataUrl = nil
            await http.setTailcatFailureHandler { [weak self] in
                await MainActor.run {
                    self?.handleTailcatTransportFailure()
                }
            }
            await http.configureDualPath(directBaseURL: fallbackHTTP, tailcatBaseURL: started.localURL, token: resp.token)
            voiceCall.configure(hostId: profile.hostId)
            await syncCurrentAccountToStore(token: resp.token)
            await evaluateOnboardingStatus(for: profile)
            notificationWatermark = await store.loadNotificationWatermark(hostId: profile.hostId)
            await home.configure(hostId: profile.hostId)
            await sessionBoundaryResetHandler?()
            await startStreams(profile: profile, baseURL: started.localURL, token: resp.token)
            await refreshAll()
            startNetworkMonitor()
            startAudioRouteMonitoring()
            return
        }

        guard let url = validatedHTTPURL else { return }

        let resp = try await http.login(hostURL: url, request: req)
        let canonicalOrigin = Self.resolveCanonicalOrigin(enteredURL: url, reportedGatewayURL: resp.gatewayUrl)
        let rawTailcat = resp.tailcatLink ?? resp.tailcat?.link ?? explicitTailcatLink ?? ""
        let discoveredTailcat = TailcatTunnelManager.normalizeLink(rawTailcat)
        let profile = HostProfile(
            gatewayUrl: canonicalOrigin.absoluteString,
            deviceId: resp.deviceId,
            user: resp.user,
            tailcatLink: discoveredTailcat,
            preferTailcat: preferTailcat
        )

        try secrets.saveSecret(resp.token, forAccount: profile.hostId)
        try await store.saveHostProfile(profile)

        if wasPaired || (previousHostId != nil && previousHostId != profile.hostId) {
            home.reset()
            resetSessionVolatileCaches()
        }
        self.hostProfile = profile
        self.isPaired = true
        self.isTailcatActive = false
        self.profileDisplayName = resp.user?.displayName ?? resp.user?.username
        self.profileAvatarDataUrl = nil
        await http.setTailcatFailureHandler { [weak self] in
            await MainActor.run {
                self?.handleTailcatTransportFailure()
            }
        }
        await http.configureDualPath(directBaseURL: canonicalOrigin, tailcatBaseURL: nil, token: resp.token)
        voiceCall.configure(hostId: profile.hostId)
        await syncCurrentAccountToStore(token: resp.token)
        await evaluateOnboardingStatus(for: profile)
        notificationWatermark = await store.loadNotificationWatermark(hostId: profile.hostId)
        await home.configure(hostId: profile.hostId)
        await sessionBoundaryResetHandler?()
        await startStreams(profile: profile, baseURL: canonicalOrigin, token: resp.token)
        await refreshAll()
        if preferTailcat, let tc = discoveredTailcat, await tailcat.isRuntimeAvailable() {
            scheduleTailcatActivation(link: tc, directURL: canonicalOrigin, token: resp.token, epoch: loginEpoch)
        }
        startNetworkMonitor()
        startAudioRouteMonitoring()
    }

    @discardableResult
    public func switchAccount(_ account: SavedAccount) async -> Bool {
        await syncCurrentAccountToStore()

        let tokenKey = Self.savedAccountTokenKey(for: account.id)
        guard let token = try? secrets.loadSecret(forAccount: tokenKey),
              !token.isEmpty else {
            return false
        }

        let isTcGateway = TailcatTunnelManager.looksLikeTailcatInput(account.hostUrl)
        let directURL: URL? = {
            guard !isTcGateway,
                  let url = URL(string: account.hostUrl),
                  let scheme = url.scheme?.lowercased(),
                  (scheme == "http" || scheme == "https"),
                  let host = url.host, !host.isEmpty else {
                return nil
            }
            return url
        }()
        let savedTcLink = TailcatTunnelManager.normalizeLink(account.tailcatLink ?? "")
            ?? (isTcGateway ? TailcatTunnelManager.normalizeLink(account.hostUrl) : nil)

        guard directURL != nil || savedTcLink != nil else {
            return false
        }

        let switchEpoch = invalidateSessionLifecycle(bumpEpoch: true)
        WidgetDeckSharedStore.save(.unpaired(), suiteName: widgetDeckSuiteName)
        onWidgetDeckUpdated?()
        http.resetConnectionsSync()
        await stopStreams()
        await tailcat.stop()
        isTailcatActive = false
        await clearWebViewCookiesAndStorage()
        await clearMediaAndAttachmentCaches()
        guard sessionEpoch == switchEpoch else {
            return false
        }
        await installHTTPUnauthorizedHandler(forEpoch: switchEpoch)
        await http.setTailcatFailureHandler { [weak self] in
            await MainActor.run {
                self?.handleTailcatTransportFailure()
            }
        }
        endVoiceCall(showFeedbackIfTurns: false)
        activeChatAgentId = nil
        pendingJumpEntryId = nil
        isSettingsPresented = false
        isConnectorsPresented = false
        isPluginsPresented = false
        isWorkbenchPresented = false
        activeWorkbenchTabId = nil
        workbenchLaunchParams = nil
        isAvatarStylePresented = false
        let deviceId = account.deviceId.isEmpty ? getOrCreateInstallId() : account.deviceId
        let user = PairUser(
            id: nil,
            username: account.username.isEmpty ? nil : account.username,
            displayName: account.displayName.isEmpty ? nil : account.displayName,
            role: account.role.isEmpty ? nil : account.role
        )
        let gatewayUrlString = directURL?.absoluteString ?? savedTcLink ?? account.hostUrl
        let profile = HostProfile(
            gatewayUrl: gatewayUrlString,
            deviceId: deviceId,
            user: user,
            tailcatLink: savedTcLink ?? account.tailcatLink,
            preferTailcat: directURL == nil ? true : account.preferTailcat
        )

        home.reset()
        await home.configure(hostId: profile.hostId)
        notifications = []
        unreadNotificationIds = []
        hasUnreadNotification = false
        notificationWatermark = NotificationReadWatermark()
        needsModel = false
        diskPressureWarning = nil
        pluginRuntime = nil
        pluginAccentHex = nil
        modelSummary = nil
        modelSummaryRevision += 1
        activityInbox = []
        activityInboxRevision += 1
        activeVoiceCallNudge = nil
        activeIncomingCall = nil
        pendingIncomingCallId = nil
        resetSessionVolatileCaches()

        try? secrets.saveSecret(token, forAccount: profile.hostId)
        try? await store.saveHostProfile(profile)

        self.hostProfile = profile
        self.isPaired = true
        self.profileDisplayName = account.displayName.isEmpty ? account.username : account.displayName
        self.profileAvatarDataUrl = account.avatarDataUrl

        voiceCall.configure(hostId: profile.hostId)
        if let directURL {
            await http.configureDualPath(directBaseURL: directURL, tailcatBaseURL: nil, token: token)
            await sessionBoundaryResetHandler?()
            await loadCachedHome(hostId: profile.hostId)
            await startStreams(profile: profile, baseURL: directURL, token: token)
            await refreshAll()
            if profile.preferTailcat, let tc = savedTcLink, await tailcat.isRuntimeAvailable() {
                scheduleTailcatActivation(link: tc, directURL: directURL, token: token, epoch: switchEpoch)
            }
        } else if let tc = savedTcLink {
            await http.configureDualPath(directBaseURL: nil, tailcatBaseURL: nil, token: token)
            if await tailcat.isRuntimeAvailable(),
               let started = try? await tailcat.startAndProbe(link: tc, timeoutSeconds: 10, probe: { [http] u in
                   await http.probeHealth(baseURL: u)
               }) {
                guard sessionEpoch == switchEpoch else {
                    await tailcat.stop()
                    return false
                }
                await http.configureDualPath(directBaseURL: nil, tailcatBaseURL: started.localURL, token: token)
                self.isTailcatActive = true
                self.routeMode = await tailcat.routeLabel(hasConfiguredLink: true, preferTailcat: true)
                await sessionBoundaryResetHandler?()
                await loadCachedHome(hostId: profile.hostId)
                await startStreams(profile: profile, baseURL: started.localURL, token: token)
                await refreshAll()
            } else {
                await sessionBoundaryResetHandler?()
                await loadCachedHome(hostId: profile.hostId)
            }
        }
        await syncCurrentAccountToStore(token: token)
        startNetworkMonitor()
        startAudioRouteMonitoring()
        return true
    }

    public func syncCurrentAccountToStore(token overrideToken: String? = nil) async {
        guard let profile = hostProfile else { return }
        let token: String?
        if let overrideToken {
            token = overrideToken
        } else {
            token = await http.currentToken()
        }
        let user = profile.user?.username ?? ""
        let disp = profileDisplayName ?? profile.user?.displayName ?? user
        let role = profile.user?.role ?? ""
        let accountId = SavedAccount.makeId(hostUrl: profile.gatewayUrl, username: user)

        var list = await store.loadSavedAccounts()
        let existing = list.first(where: { $0.id == accountId })
        list.removeAll { $0.id == accountId }
        let entry = SavedAccount(
            id: accountId,
            hostUrl: profile.gatewayUrl,
            username: user,
            displayName: disp,
            customLabel: existing?.customLabel ?? "",
            role: role,
            deviceId: profile.deviceId,
            avatarDataUrl: profileAvatarDataUrl ?? existing?.avatarDataUrl,
            updatedAtMs: Date().timeIntervalSince1970 * 1000,
            tailcatLink: profile.tailcatLink ?? existing?.tailcatLink,
            preferTailcat: profile.preferTailcat
        )
        list.insert(entry, at: 0)
        self.savedAccounts = list
        try? await store.saveSavedAccounts(list)
        if let token, !token.isEmpty {
            try? secrets.saveSecret(token, forAccount: Self.savedAccountTokenKey(for: accountId))
        }
    }

    public func renameSavedAccount(id: String, label: String) async {
        var list = await store.loadSavedAccounts()
        if let idx = list.firstIndex(where: { $0.id == id }) {
            list[idx].customLabel = label.trimmingCharacters(in: .whitespacesAndNewlines)
            self.savedAccounts = list
            try? await store.saveSavedAccounts(list)
        }
    }

    public func removeSavedAccount(id: String) async {
        var list = await store.loadSavedAccounts()
        let removed = list.first(where: { $0.id == id })
        list.removeAll { $0.id == id }
        self.savedAccounts = list
        try? await store.saveSavedAccounts(list)
        try? secrets.deleteSecret(forAccount: Self.savedAccountTokenKey(for: id))
        await store.purgeHostData(hostId: id)
        if let removed {
            let deviceId = removed.deviceId.isEmpty ? getOrCreateInstallId() : removed.deviceId
            let user = PairUser(
                id: nil,
                username: removed.username.isEmpty ? nil : removed.username,
                displayName: removed.displayName.isEmpty ? nil : removed.displayName,
                role: removed.role.isEmpty ? nil : removed.role
            )
            let profile = HostProfile(gatewayUrl: removed.hostUrl, deviceId: deviceId, user: user)
            await store.purgeHostData(hostId: profile.hostId)
            try? secrets.deleteSecret(forAccount: profile.hostId)
        }
    }

    public func signOut(revokeOnHost: Bool = false) async {
        guard !isSigningOut else { return }
        isSigningOut = true
        defer { isSigningOut = false }

        let signOutEpoch = invalidateSessionLifecycle(bumpEpoch: true)
        if revokeOnHost {
            try? await http.revokeThisDevice()
        }
        http.resetConnectionsSync()
        await stopStreams()
        await tailcat.stop()
        isTailcatActive = false
        await clearWebViewCookiesAndStorage()
        await clearMediaAndAttachmentCaches()
        pathMonitor?.cancel()
        pathMonitor = nil
        lastNetworkSignature = nil
        endVoiceCall(showFeedbackIfTurns: false)
        if let profile = hostProfile {
            if revokeOnHost {
                let accountId = SavedAccount.makeId(hostUrl: profile.gatewayUrl, username: profile.user?.username ?? "")
                await removeSavedAccount(id: accountId)
            }
            try? secrets.deleteSecret(forAccount: profile.hostId)
            await store.purgeHostData(hostId: profile.hostId)
        }
        try? await store.saveHostProfile(nil)
        await installHTTPUnauthorizedHandler(forEpoch: signOutEpoch)
        await http.configure(baseURL: nil, token: nil)
        hostProfile = nil
        isPaired = false
        shouldShowOfflineUI = false
        isManualReconnecting = false
        lastReconnectError = nil
        activeChatAgentId = nil
        isSettingsPresented = false
        isConnectorsPresented = false
        isPluginsPresented = false
        isWorkbenchPresented = false
        activeWorkbenchTabId = nil
        workbenchLaunchParams = nil
        showOnboarding = false
        pluginRuntime = nil
        pluginAccentHex = nil
        modelSummary = nil
        modelSummaryRevision += 1
        activityInbox = []
        activityInboxRevision += 1
        activeVoiceCallNudge = nil
        activeIncomingCall = nil
        pendingIncomingCallId = nil
        resetSessionVolatileCaches()
        home.reset()
        notifications = []
        WidgetDeckSharedStore.save(.unpaired(), suiteName: widgetDeckSuiteName)
        onWidgetDeckUpdated?()
        unreadNotificationIds = []
        hasUnreadNotification = false
        notificationWatermark = NotificationReadWatermark()
        needsModel = false
        diskPressureWarning = nil
        await sessionBoundaryResetHandler?()
    }

    // MARK: - Onboarding & Plugin Runtime

    private func evaluateOnboardingStatus(for profile: HostProfile) async {
        // Do not auto-present blocking OnboardingOverlay on launch/login; keep replayable on demand from Settings -> About.
        _ = profile
        showOnboarding = false
    }

    public func completeOnboarding() {
        showOnboarding = false
        let key: String
        if let profile = hostProfile {
            key = SavedAccount.makeId(hostUrl: profile.gatewayUrl, username: profile.user?.username ?? "")
        } else {
            key = "default"
        }
        Task {
            try? await store.setCompletedOnboarding(true, accountKey: key)
        }
    }

    public func replayOnboarding() {
        isSettingsPresented = false
        isConnectorsPresented = false
        isPluginsPresented = false
        isWorkbenchPresented = false
        activeWorkbenchTabId = nil
        workbenchLaunchParams = nil
        showOnboarding = true
    }

    public func refreshPluginRuntime(agentId: String? = nil) async {
        guard isPaired else { return }
        let targetAgent = agentId ?? activeChatAgentId ?? "main"
        if let runtime = try? await http.getPluginRuntime(agentId: targetAgent) {
            self.pluginRuntime = runtime
            self.pluginAccentHex = runtime.resolvedAccentHex
        }
    }

    public func executePluginAction(
        pluginId: String,
        actionId: String? = nil,
        slotId: String? = nil,
        agentId: String? = nil,
        payload: [String: JSONValue]? = nil
    ) async throws -> PluginActionResult {
        let res = try await http.executePluginAction(
            pluginId: pluginId,
            actionId: actionId,
            slotId: slotId,
            agentId: agentId ?? activeChatAgentId ?? "main",
            payload: payload
        )
        if let toast = res.toast {
            showToast(toast.localized)
        }
        await refreshPluginRuntime(agentId: agentId)
        return res
    }

    @discardableResult
    func invalidateSessionLifecycle(bumpEpoch: Bool) -> UInt64 {
        if bumpEpoch {
            sessionEpoch &+= 1
            isHandlingUnauthorized = false
        }
        foregroundRetryTask?.cancel()
        foregroundRetryTask = nil
        deferredRefreshTask?.cancel()
        deferredRefreshTask = nil
        scenePhaseTask?.cancel()
        scenePhaseTask = nil
        offlineGraceTask?.cancel()
        offlineGraceTask = nil
        snapshotSaveTask?.cancel()
        snapshotSaveTask = nil
        audioRouteRefreshTask?.cancel()
        audioRouteRefreshTask = nil
        outboxTask?.cancel()
        outboxTask = nil
        activeOutboxPass?.task.cancel()
        activeOutboxPass = nil
        lastEventIdFlushTask?.cancel()
        lastEventIdFlushTask = nil
        isManualReconnecting = false
        return sessionEpoch
    }

    private func installHTTPUnauthorizedHandler(forEpoch epoch: UInt64) async {
        await http.setUnauthorizedHandler { [weak self] in
            await MainActor.run {
                self?.handleUnauthorized(expectedEpoch: epoch)
            }
        }
    }

    func handleUnauthorized(expectedEpoch: UInt64? = nil) {
        if let expectedEpoch, expectedEpoch != sessionEpoch {
            return
        }
        guard isPaired, !isSigningOut, !isHandlingUnauthorized else {
            return
        }
        isHandlingUnauthorized = true
        unauthorizedHandlingToken &+= 1
        let token = unauthorizedHandlingToken
        let capturedEpoch = expectedEpoch ?? sessionEpoch
        Task { @MainActor [weak self] in
            guard let self else { return }
            defer {
                if self.unauthorizedHandlingToken == token {
                    self.isHandlingUnauthorized = false
                }
            }
            guard self.sessionEpoch == capturedEpoch,
                  self.isPaired,
                  !self.isSigningOut else {
                return
            }
            await self.signOut(revokeOnHost: false)
            self.showToast(L10n.t("登录凭据已失效，请重新登录", "Session expired, please sign in again"))
        }
    }

    // MARK: - Refresh & Lifecycle

    public func cachedTranscriptTail(for agentId: String) -> [TranscriptEntry]? {
        guard let list = transcriptTailCache[agentId], !list.isEmpty else { return nil }
        return list
    }

    public func updateTranscriptTailCache(agentId: String, entries: [TranscriptEntry], maxEntries: Int = 80) {
        let cleaned = entries.filter { !$0.id.hasPrefix("local-") }
        guard !cleaned.isEmpty else { return }
        let capped = cleaned.count > maxEntries ? Array(cleaned.suffix(maxEntries)) : cleaned
        transcriptTailCache[agentId] = capped
    }

    func mergeTranscriptEventIntoCache(_ event: HostSSEEvent, maxEntries: Int = 80) {
        let payload = event.payload
        guard let agentId = payload["agentId"]?.text ?? payload["activeAgentId"]?.text, !agentId.isEmpty else {
            return
        }
        let type = (payload["type"]?.text ?? "").lowercased()
        let hostId = hostProfile?.hostId ?? ""
        var updated: [TranscriptEntry]?

        switch type {
        case "snapshot":
            if let arr = payload["entries"]?.array {
                let parsed = arr.compactMap { TranscriptNormaliser.normalise($0) }.filter { !$0.id.hasPrefix("local-") }
                let capped = parsed.count > maxEntries ? Array(parsed.suffix(maxEntries)) : parsed
                transcriptTailCache[agentId] = capped
                updated = capped
            }
        case "removed":
            let ids = Set((payload["entryIds"]?.array ?? payload["ids"]?.array ?? []).compactMap(\.text))
            if !ids.isEmpty, var existing = transcriptTailCache[agentId] {
                existing.removeAll { ids.contains($0.id) }
                transcriptTailCache[agentId] = existing
                updated = existing
            }
        case "appended", "updated":
            guard let entryJson = payload["entry"],
                  let entry = TranscriptNormaliser.normalise(entryJson),
                  !entry.id.hasPrefix("local-") else {
                return
            }
            if entry.isStreaming {
                // Fast path for live streaming deltas: update in-place without O(n log n) sorting or disk SQLite writes.
                if var list = transcriptTailCache[agentId],
                   let idx = list.firstIndex(where: { $0.id == entry.id }) {
                    list[idx] = entry
                    transcriptTailCache[agentId] = list
                    return
                }
                var list = transcriptTailCache[agentId] ?? []
                list.append(entry)
                if list.count > maxEntries {
                    list = Array(list.suffix(maxEntries))
                }
                transcriptTailCache[agentId] = list
                transcriptCacheRevision += 1
                transcriptCacheEntryRevisions[agentId, default: [:]][entry.id] = transcriptCacheRevision
                return
            }
            var list = (transcriptTailCache[agentId] ?? []).filter { !$0.id.hasPrefix("local-") }
            if let idx = list.firstIndex(where: { $0.id == entry.id }) {
                list[idx] = entry
            } else {
                list.append(entry)
            }
            list.sort { lhs, rhs in
                let ls = lhs.seq ?? .infinity
                let rs = rhs.seq ?? .infinity
                if ls != rs { return ls < rs }
                return lhs.timestampMs < rhs.timestampMs
            }
            if list.count > maxEntries {
                list = Array(list.suffix(maxEntries))
            }
            transcriptTailCache[agentId] = list
            transcriptCacheRevision += 1
            transcriptCacheEntryRevisions[agentId, default: [:]][entry.id] = transcriptCacheRevision
            updated = list
        default:
            break
        }

        if let updated, !hostId.isEmpty {
            let storeRef = store
            Task.detached(priority: .utility) {
                try? await storeRef.saveTail(updated, hostId: hostId, agentId: agentId)
            }
        }
    }

    private func applyOutboxAdmittedEntries(agentId: String, entries: [TranscriptEntry]) {
        if entries.isEmpty {
            if agentId == activeChatAgentId {
                activeTranscriptRefreshTail?()
            }
            return
        }
        for entry in entries {
            let rawEntry: JSONValue
            if case .object(let obj) = entry.raw, !obj.isEmpty {
                rawEntry = entry.raw
            } else {
                rawEntry = (try? JSONValue.encode(entry)) ?? entry.raw
            }
            let payload = JSONValue.object([
                "type": .string("appended"),
                "agentId": .string(agentId),
                "entry": rawEntry,
            ])
            let event = HostSSEEvent(id: nil, event: "message", channel: "transcript", payload: payload, rawData: "")
            mergeTranscriptEventIntoCache(event)
            if agentId == activeChatAgentId {
                activeTranscriptListener?(event)
            }
        }
    }

    private func prefetchAgentTailReadOnlyIfStale(agent: AgentSummary) {
        let agentId = agent.id
        guard !agentId.isEmpty, agentId != activeChatAgentId, isPaired else { return }
        let cached = transcriptTailCache[agentId] ?? []
        let lastMsgAt = agent.lastMessageAt ?? 0
        let newestCachedTs = cached.map(\.timestampMs).max() ?? 0
        let isStale = agent.hasUnread
            || agent.unreadCount > 0
            || (lastMsgAt > 0 && (cached.isEmpty || lastMsgAt > newestCachedTs + 1000))
        guard isStale else { return }
        let now = Date()
        if let prev = tailPrefetchTimestamps[agentId], now.timeIntervalSince(prev) < 4 {
            return
        }
        guard tailPrefetchInFlight.insert(agentId).inserted else { return }
        tailPrefetchTimestamps[agentId] = now
        let reqEpoch = sessionEpoch
        let hostId = hostProfile?.hostId ?? ""
        Task { [weak self] in
            guard let self else { return }
            defer { self.tailPrefetchInFlight.remove(agentId) }
            let fetchStartRev = self.transcriptCacheRevision
            guard let page = try? await self.http.getAgentTranscriptWindow(id: agentId, limit: 30),
                  !page.entries.isEmpty,
                  self.sessionEpoch == reqEpoch else { return }
            let merged = ChatViewModel.mergeRefreshedWindow(
                existing: self.transcriptTailCache[agentId] ?? [],
                fresh: page.entries,
                existingNextBeforeSeq: nil,
                freshNextBeforeSeq: page.nextBeforeSeq,
                fetchStartRevision: fetchStartRev,
                entryRevisions: self.transcriptCacheEntryRevisions[agentId] ?? [:]
            ).entries
            self.updateTranscriptTailCache(agentId: agentId, entries: merged)
            if !hostId.isEmpty, let cachedTail = self.transcriptTailCache[agentId] {
                let storeRef = self.store
                Task.detached(priority: .utility) {
                    try? await storeRef.saveTail(cachedTail, hostId: hostId, agentId: agentId)
                }
            }
        }
    }

    public func refreshAll() async {
        guard isPaired else { return }
        let reqEpoch = sessionEpoch
        do {
            // Phase 1 (critical): fetch roster first; secondary status/settings timeouts must not drop agents.
            async let agentsTask = http.listAgents()
            async let statusTask = try? http.getConnectStatus()
            async let settingsTask = try? http.getHostSettings()

            let agents = try await agentsTask
            let status = await statusTask
            let settings = await settingsTask
            guard reqEpoch == sessionEpoch else { return }
            foregroundRetryTask?.cancel()
            foregroundRetryTask = nil
            if let status {
                self.needsModel = status.needsModel
                await self.syncTailcatFromStatus(status)
            }
            if self.isTailcatActive {
                self.routeMode = await self.tailcat.routeLabel(
                    hasConfiguredLink: self.hostProfile?.tailcatLink != nil,
                    preferTailcat: self.hostProfile?.preferTailcat ?? true
                )
            } else {
                self.routeMode = await http.lastRouteHeader ?? self.routeMode
            }
            self.isSnapshotStale = false
            self.markConnectionHealthy()
            if let settings {
                self.globalAvatarStyle = settings.defaultBotAvatarStyle
                try? await store.saveGlobalAvatarStyle(settings.defaultBotAvatarStyle)
                if let hostHaptics = settings.raw["hapticFeedbackEnabled"]?.bool {
                    self.hapticsEnabled = hostHaptics
                    RokBotHaptics.isEnabled = hostHaptics
                    try? await store.saveHapticsEnabled(hostHaptics)
                }
                if let hostBotColor = settings.raw["botColorInChatEnabled"]?.bool {
                    self.botColorInChat = hostBotColor
                    try? await store.saveBotColorInChat(hostBotColor)
                }
                if let hostStreaming = settings.raw["streamingReplies"]?.bool {
                    self.streamingReplies = hostStreaming
                    try? await store.saveStreamingReplies(hostStreaming)
                }
                let interimMainId = settings.raw["mainAgentId"]?.text
                await home.applyFreshData(agents: agents, settings: settings, mainAgentId: interimMainId)
                let effective = self.effectiveLocaleCode
                let syncKey = "\(self.hostProfile?.hostId ?? ""):\(effective)"
                if settings.raw["osLocale"]?.text != effective, self.lastSyncedHostLocaleKey != syncKey {
                    self.lastSyncedHostLocaleKey = syncKey
                    Task { _ = try? await self.http.setHostSettings(["osLocale": .string(effective)]) }
                }
            } else {
                await home.applyFreshData(agents: agents, settings: home.settings, mainAgentId: home.mainAgentId)
            }
            scheduleSnapshotSave()

            if activeChatAgentId == nil {
                let topUnread = agents
                    .filter { $0.hasUnread || $0.unreadCount > 0 }
                    .sorted { ($0.lastMessageAt ?? 0) > ($1.lastMessageAt ?? 0) }
                    .prefix(2)
                for ag in topUnread {
                    prefetchAgentTailReadOnlyIfStale(agent: ag)
                }
            }

            // Phase 2 (deferred): secondary metadata loaded asynchronously without blocking chat opening.
            deferredRefreshTask?.cancel()
            deferredRefreshTask = Task { [weak self] in
                try? await Task.sleep(nanoseconds: 180_000_000)
                guard let self, !Task.isCancelled, self.sessionEpoch == reqEpoch, self.isPaired else { return }
                async let profileTask = try? self.http.getProfile()
                async let notifsTask = try? self.http.getNotifications()
                async let mainAgentTask = try? self.http.getMainAgentId()
                async let notifSettingsTask = try? self.http.fetchNotificationSettings()

                let (prof, notifs, fetchedMainId, fetchedNotifSettings) = await (profileTask, notifsTask, mainAgentTask, notifSettingsTask)
                guard !Task.isCancelled, self.sessionEpoch == reqEpoch else { return }
                if let fetchedNotifSettings {
                    self.onHostNotificationSettingsLoaded?(fetchedNotifSettings)
                }
                if let prof {
                    let unwrapped = prof["profile"] ?? prof
                    let resolvedDisplay = unwrapped["displayName"]?.text?.trimmingCharacters(in: .whitespacesAndNewlines)
                    let resolvedUsername = unwrapped["username"]?.text?.trimmingCharacters(in: .whitespacesAndNewlines)
                    let resolvedRole = unwrapped["role"]?.text?.trimmingCharacters(in: .whitespacesAndNewlines)
                    self.profileDisplayName = (resolvedDisplay?.isEmpty == false ? resolvedDisplay : nil)
                        ?? self.hostProfile?.user?.displayName
                    self.profileAvatarDataUrl = unwrapped["avatarDataUrl"]?.text
                    if var hp = self.hostProfile {
                        let prevUser = hp.user
                        hp.user = PairUser(
                            id: unwrapped["id"]?.text ?? prevUser?.id,
                            username: (resolvedUsername?.isEmpty == false ? resolvedUsername : nil) ?? prevUser?.username,
                            displayName: self.profileDisplayName ?? prevUser?.displayName,
                            role: (resolvedRole?.isEmpty == false ? resolvedRole : nil) ?? prevUser?.role
                        )
                        self.hostProfile = hp
                        try? await self.store.saveHostProfile(hp)
                    }
                } else {
                    self.profileDisplayName = self.hostProfile?.user?.displayName
                }
                if let notifs {
                    self.notifications = notifs
                    for n in notifs where n.read != true && !self.isNotificationWatermarked(n) {
                        self.unreadNotificationIds.insert(n.id)
                    }
                    self.pruneUnreadAgainstWatermark()
                }
                if let fetchedMainId, fetchedMainId != self.home.mainAgentId {
                    await self.home.applyFreshData(agents: self.home.agents, settings: self.home.settings, mainAgentId: fetchedMainId)
                }
                await self.syncCurrentAccountToStore()
                await self.refreshPluginRuntime()
                await self.loadModelSummary()
                await self.loadActivityInbox()
                self.scheduleSnapshotSave()
                await self.processOutboxQueue(ignoreBackoff: true)
            }
        } catch {
            // Keep cached snapshot on failure and retry quickly if still foreground.
            if isForegroundScene, isPaired, reqEpoch == sessionEpoch {
                scheduleForegroundRefreshRetry()
            }
        }
    }

    private func scheduleForegroundRefreshRetry(attempt: Int = 0) {
        guard isPaired, isForegroundScene else { return }
        let delays: [UInt64] = [700_000_000, 1_500_000_000, 3_000_000_000, 5_000_000_000]
        guard attempt < delays.count else { return }
        foregroundRetryTask?.cancel()
        let delayNs = delays[attempt]
        let reqEpoch = sessionEpoch
        foregroundRetryTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: delayNs)
            guard let self, !Task.isCancelled, self.isForegroundScene, self.isPaired, self.sessionEpoch == reqEpoch else { return }
            if attempt >= 1 {
                await self.http.resetConnectionsForForegroundResume()
                guard !Task.isCancelled, self.isForegroundScene, self.isPaired, self.sessionEpoch == reqEpoch else { return }
                if self.connectionState != .connected {
                    await self.mainSSE?.resume(resetSession: true)
                    await self.notifSSE?.resume(resetSession: true)
                }
            }
            await self.refreshAll()
            guard !Task.isCancelled, self.isForegroundScene, self.isPaired, self.sessionEpoch == reqEpoch else { return }
            if self.isSnapshotStale && attempt + 1 < delays.count {
                self.scheduleForegroundRefreshRetry(attempt: attempt + 1)
            }
        }
    }

    private struct NetworkPathSignature: Equatable {
        let status: NWPath.Status
        let interfaces: [NWInterface.InterfaceType]
        let isExpensive: Bool
        let isConstrained: Bool

        init(path: NWPath) {
            self.status = path.status
            self.interfaces = path.availableInterfaces.map(\.type)
            self.isExpensive = path.isExpensive
            self.isConstrained = path.isConstrained
        }
    }

    public func evaluateOfflineGrace(state: SSEConnectionState, isStale: Bool, isForeground: Bool) {
        guard isPaired, !isSigningOut, isForeground else {
            offlineGraceTask?.cancel()
            offlineGraceTask = nil
            shouldShowOfflineUI = false
            return
        }
        if state == .connected {
            if !isManualReconnecting && lastReconnectError == nil {
                offlineGraceTask?.cancel()
                offlineGraceTask = nil
                shouldShowOfflineUI = false
            }
            return
        }
        if isManualReconnecting || lastReconnectError != nil {
            offlineGraceTask?.cancel()
            offlineGraceTask = nil
            shouldShowOfflineUI = true
            return
        }
        if !isStale && state == .connecting {
            offlineGraceTask?.cancel()
            offlineGraceTask = nil
            shouldShowOfflineUI = false
            return
        }
        if state == .paused {
            return
        }
        if offlineGraceTask == nil && !shouldShowOfflineUI {
            let graceNs = UInt64(Self.foregroundOfflineGraceSeconds * 1_000_000_000)
            let reqEpoch = sessionEpoch
            offlineGraceTask = Task { [weak self] in
                try? await Task.sleep(nanoseconds: graceNs)
                guard !Task.isCancelled, let self, self.sessionEpoch == reqEpoch, self.isPaired else { return }
                self.offlineGraceTask = nil
                if self.isForegroundScene && (self.connectionState != .connected || self.isSnapshotStale) {
                    self.shouldShowOfflineUI = true
                }
            }
        }
    }

    func markConnectionHealthy() {
        offlineGraceTask?.cancel()
        offlineGraceTask = nil
        isManualReconnecting = false
        lastReconnectError = nil
        shouldShowOfflineUI = false
    }

    public static func humanizeReconnectError(_ error: Error) -> String {
        if let rokErr = error as? RokBotError {
            if rokErr.statusCode == 401 || rokErr.statusCode == 403 {
                return L10n.t("登录凭证已失效，请重新登录", "Session expired, please sign in again")
            }
            if let code = rokErr.statusCode {
                return L10n.t("服务器返回 HTTP \(code)", "Host returned HTTP \(code)")
            }
            let msg = rokErr.localizedDescription.trimmingCharacters(in: .whitespacesAndNewlines)
            return msg.isEmpty ? L10n.t("无法连接到 Host", "Unable to reach Host") : String(msg.prefix(120))
        }
        if let urlErr = error as? URLError {
            switch urlErr.code {
            case .timedOut:
                return L10n.t("连接超时", "Connection timed out")
            case .cannotFindHost, .dnsLookupFailed:
                return L10n.t("域名解析失败", "DNS lookup failed")
            case .cannotConnectToHost:
                return L10n.t("服务器拒绝连接或不可达", "Connection refused or unreachable")
            case .notConnectedToInternet, .networkConnectionLost, .dataNotAllowed:
                return L10n.t("当前网络不可用", "Network unavailable")
            case .serverCertificateUntrusted, .serverCertificateHasBadDate, .serverCertificateNotYetValid, .secureConnectionFailed:
                return L10n.t("TLS/证书校验失败", "TLS handshake failed")
            default:
                break
            }
        }
        let msg = error.localizedDescription.trimmingCharacters(in: .whitespacesAndNewlines)
        return msg.isEmpty ? L10n.t("无法连接到 Host", "Unable to reach Host") : String(msg.prefix(120))
    }

    public func handleScenePhase(_ phase: ScenePhase) {
        guard isPaired else { return }
        scenePhaseTask?.cancel()
        scenePhaseTask = nil

        switch phase {
        case .active:
            let wasBackgrounded = backgroundedAt != nil
            let shouldResetSockets = wasBackgrounded
                || Self.shouldResetSocketsOnResume(backgroundedAt: backgroundedAt)
                || connectionState != .connected
            backgroundedAt = nil
            isForegroundScene = true
            evaluateOfflineGrace(state: connectionState, isStale: isSnapshotStale, isForeground: true)
            if shouldResetSockets {
                // Reset synchronously before launching async tasks so ChatView's onChange(scenePhase) uses fresh sockets.
                http.resetConnectionsSync()
            }
            let reqEpoch = sessionEpoch
            scenePhaseTask = Task { [weak self] in
                guard let self, !Task.isCancelled, self.isForegroundScene, self.sessionEpoch == reqEpoch else { return }
                var resetSSE = shouldResetSockets
                if !resetSSE {
                    let mainStale = await self.mainSSE?.isStale(maxIdleSeconds: 20) ?? true
                    if mainStale {
                        self.http.resetConnectionsSync()
                        resetSSE = true
                    }
                }
                let finalResetSSE = resetSSE
                guard !Task.isCancelled, self.isForegroundScene else { return }
                async let focusTask: Void = { _ = try? await self.http.setWindowFocused(true) }()
                async let incomingTask: Void = { await self.refreshActiveIncomingCall() }()
                async let mainTask: Void = { await self.mainSSE?.resume(resetSession: finalResetSSE) }()
                async let notifTask: Void = {
                    await self.notifSSE?.setExtraHeaders(["x-rokbot-foreground": "1"], reconnect: false)
                    await self.notifSSE?.resume(resetSession: finalResetSSE)
                }()
                await self.tailcat.resetRecoveryBackoff()
                if let profile = self.hostProfile,
                   profile.preferTailcat,
                   let tc = profile.tailcatLink,
                   !self.isTailcatActive,
                   let directURL = URL(string: profile.gatewayUrl),
                   let token = await self.http.currentToken(),
                   await self.tailcat.isRuntimeAvailable() {
                    self.scheduleTailcatActivation(link: tc, directURL: directURL, token: token, epoch: self.sessionEpoch)
                }
                await self.refreshAll()
                _ = await (focusTask, incomingTask, mainTask, notifTask)
            }
        case .background:
            isForegroundScene = false
            backgroundedAt = Date()
            foregroundRetryTask?.cancel()
            foregroundRetryTask = nil
            offlineGraceTask?.cancel()
            offlineGraceTask = nil
            shouldShowOfflineUI = false
            flushLastEventIdsNow()
            scenePhaseTask = Task { [weak self] in
                guard let self, !Task.isCancelled, !self.isForegroundScene else { return }
                // Pause both SSE streams immediately so iOS doesn't freeze a brand-new half-open socket.
                await self.mainSSE?.pause()
                guard !Task.isCancelled, !self.isForegroundScene else { return }
                await self.notifSSE?.pause()
                guard !Task.isCancelled, !self.isForegroundScene else { return }
                let httpClient = self.http
                self.runInBackgroundTask { onDone in
                    Task.detached(priority: .utility) {
                        _ = try? await httpClient.setWindowFocused(false)
                        onDone()
                    }
                }
            }
        default:
            break
        }
    }

    public func reconnectNow() {
        guard !isManualReconnecting else { return }
        scenePhaseTask?.cancel()
        scenePhaseTask = nil
        offlineGraceTask?.cancel()
        offlineGraceTask = nil
        isManualReconnecting = true
        lastReconnectError = nil
        shouldShowOfflineUI = true
        let reqEpoch = sessionEpoch
        scenePhaseTask = Task { [weak self] in
            guard let self, !Task.isCancelled, self.sessionEpoch == reqEpoch else { return }
            await self.http.resetConnectionsForForegroundResume()
            guard !Task.isCancelled, self.sessionEpoch == reqEpoch else { return }
            await self.mainSSE?.resume(resetSession: true)
            await self.notifSSE?.resume(resetSession: true)
            let baseURL = await self.http.currentBaseURL() ?? self.hostProfile.flatMap { URL(string: $0.gatewayUrl) }
            guard !Task.isCancelled, self.sessionEpoch == reqEpoch else { return }
            guard let targetURL = baseURL else {
                self.isManualReconnecting = false
                let reason = L10n.t("未配置 Host 地址", "No Host URL configured")
                self.lastReconnectError = reason
                self.shouldShowOfflineUI = true
                RokBotHaptics.reject()
                self.showToast(L10n.t("未连接到 Host：\(reason)", "Could not connect to Host: \(reason)"))
                return
            }
            do {
                _ = try await self.http.checkHealth(hostURL: targetURL)
            } catch {
                guard !Task.isCancelled, self.sessionEpoch == reqEpoch else {
                    self.isManualReconnecting = false
                    return
                }
                let reason = Self.humanizeReconnectError(error)
                self.isManualReconnecting = false
                self.lastReconnectError = reason
                self.shouldShowOfflineUI = true
                RokBotHaptics.reject()
                self.showToast(L10n.t("未连接到 Host：\(reason)", "Could not connect to Host: \(reason)"))
                return
            }
            guard !Task.isCancelled, self.sessionEpoch == reqEpoch else {
                self.isManualReconnecting = false
                return
            }
            await self.refreshAll()
            await self.processOutboxQueue(ignoreBackoff: true)
            guard !Task.isCancelled, self.sessionEpoch == reqEpoch else {
                self.isManualReconnecting = false
                return
            }
            self.isManualReconnecting = false
            self.lastReconnectError = nil
            self.markConnectionHealthy()
            RokBotHaptics.confirm()
            self.showToast(L10n.t("已重新连接到 Host", "Reconnected to Host"))
        }
    }

    public func openNotifications() async {
        if let list = try? await http.getNotifications() {
            self.notifications = list
            for n in list where n.read != true && !isNotificationWatermarked(n) {
                unreadNotificationIds.insert(n.id)
            }
            pruneUnreadAgainstWatermark()
        }
        markAllNotificationsRead()
    }

    /// Global notifications switch as last reported by the Host.
    public var notificationsEnabled: Bool { !home.settings.notificationsMuted }

    public var unreadNotificationCount: Int { unreadNotificationIds.count }

    public func isNotificationUnread(_ id: String) -> Bool { unreadNotificationIds.contains(id) }

    public func markNotificationRead(_ id: String) {
        unreadNotificationIds.remove(id)
        hasUnreadNotification = !unreadNotificationIds.isEmpty
        let ts = notifications.first(where: { $0.id == id })?.createdAtMs
        recordNotificationReadWatermark(ids: [id], maxTimestampMs: unreadNotificationIds.isEmpty ? max(ts ?? 0, Date().timeIntervalSince1970 * 1000) : ts)
        Task {
            try? await http.markNotificationRead(id: id)
        }
    }

    public func markAllNotificationsRead() {
        unreadNotificationIds.removeAll()
        hasUnreadNotification = false
        let maxNotifTs = notifications.compactMap(\.createdAtMs).max() ?? 0
        let nowMs = Date().timeIntervalSince1970 * 1000
        recordNotificationReadWatermark(ids: notifications.map(\.id), maxTimestampMs: max(maxNotifTs, nowMs))
        Task {
            try? await http.markAllNotificationsRead()
        }
    }

    public func markNotificationsReadForAgent(_ agentId: String) {
        let matching = notifications.filter { $0.agentId == agentId }
        let matchingIds = matching.map(\.id)
        if !matchingIds.isEmpty {
            unreadNotificationIds.subtract(matchingIds)
            hasUnreadNotification = !unreadNotificationIds.isEmpty
            let maxTs = matching.compactMap(\.createdAtMs).max()
            recordNotificationReadWatermark(ids: matchingIds, maxTimestampMs: maxTs)
        }
    }

    private func isNotificationWatermarked(_ notif: HostNotification) -> Bool {
        if notificationWatermark.readIds.contains(notif.id) {
            return true
        }
        if notificationWatermark.watermarkMs > 0, let ts = notif.createdAtMs, ts <= notificationWatermark.watermarkMs {
            return true
        }
        return false
    }

    private func pruneUnreadAgainstWatermark() {
        unreadNotificationIds = unreadNotificationIds.filter { id in
            if let notif = notifications.first(where: { $0.id == id }) {
                return !isNotificationWatermarked(notif)
            }
            return !notificationWatermark.readIds.contains(id)
        }
        hasUnreadNotification = !unreadNotificationIds.isEmpty
    }

    private func recordNotificationReadWatermark(ids: [String], maxTimestampMs: Double?) {
        var next = notificationWatermark
        if let ts = maxTimestampMs, ts > next.watermarkMs {
            next.watermarkMs = ts
        }
        if !ids.isEmpty {
            var seen = Set(next.readIds)
            for id in ids where !id.isEmpty && seen.insert(id).inserted {
                next.readIds.append(id)
            }
            if next.readIds.count > 200 {
                next.readIds = Array(next.readIds.suffix(200))
            }
        }
        notificationWatermark = next
        if let hostId = hostProfile?.hostId, !hostId.isEmpty {
            let snapshot = next
            Task { try? await store.saveNotificationWatermark(snapshot, hostId: hostId) }
        }
    }

    /// Master notifications switch (`HostSettings.notifications.isEnabled`), applied optimistically.
    public func setNotificationsEnabled(_ enabled: Bool) async {
        let previous = home.settings
        var raw = previous.raw.object ?? [:]
        var notif = raw["notifications"]?.object ?? [:]
        notif["isEnabled"] = .bool(enabled)
        raw["notifications"] = .object(notif)
        home.updateSettings(HostSettings(raw: .object(raw)))
        do {
            let updated = try await http.setHostSettings(["notifications": .object(["isEnabled": .bool(enabled)])])
            home.updateSettings(updated)
            showToast(enabled ? L10n.t("通知已开启", "Notifications on") : L10n.t("通知已静音", "Notifications muted"))
        } catch {
            home.updateSettings(previous)
            showToast(error.localizedDescription)
        }
    }

    public func clearAllNotifications() async {
        do {
            try await http.clearNotifications()
            notifications = []
            markAllNotificationsRead()
            showToast(L10n.t("已清空通知", "Notifications cleared"))
        } catch {
            showToast(error.localizedDescription)
        }
    }

    public func sendTestNotification() async {
        do {
            let res = try await http.sendTestPush()
            if res["delivered"]?.bool == false, let reason = res["reason"]?.text {
                showToast(reason)
            } else {
                showToast(L10n.t("测试通知已发送", "Test notification sent"))
            }
            if let list = try? await http.getNotifications() { notifications = list }
        } catch {
            showToast(error.localizedDescription)
        }
    }

    public static func parseMarkdownDeepLink(_ url: URL) -> RokBotDeepLink? {
        guard let target = RokBotDeepLink.parse(url) else { return nil }
        switch target {
        case .agent, .plugin, .settings, .home, .connectors, .avatarStyle:
            return target
        case .connect, .agentVoice, .incomingCall:
            return nil
        }
    }

    public func handleMarkdownDeepLink(_ url: URL) {
        guard Self.parseMarkdownDeepLink(url) != nil else { return }
        handleDeepLink(url)
    }

    public func confirmPendingConnect() async {
        guard let params = pendingConnectConfirmation ?? pendingConnectParams else { return }
        pendingConnectConfirmation = nil
        if let theme = params.theme {
            setAppearance(theme)
        }
        if params.auto && (params.password != nil || params.token != nil) && (params.url != nil || params.tailcat != nil) {
            await performAutoConnect(params)
        } else if isPaired {
            navigateForDeepLinkTab(params.tab, agentId: params.agentId)
            pendingConnectParams = nil
        }
    }

    public func cancelPendingConnect() {
        pendingConnectConfirmation = nil
        pendingConnectParams = nil
    }

    private struct VerifiedIncomingCallAcceptEntry {
        let agentId: String
        let callId: String
        let expiresAt: Date
    }

    private static let verifiedIncomingCallAcceptLock = NSLock()
    nonisolated(unsafe) private static var verifiedIncomingCallAcceptTokens: [String: VerifiedIncomingCallAcceptEntry] = [:]

    /// Issues a one-time in-process token authorizing auto-accept of `callId` for `agentId`
    /// when invoked by `UNUserNotificationCenter` notification-action delegates.
    public static func issueVerifiedIncomingCallAcceptToken(agentId: String, callId: String) -> String {
        let trimmedAgent = agentId.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedCall = callId.trimmingCharacters(in: .whitespacesAndNewlines)
        let token = UUID().uuidString
        let now = Date()
        verifiedIncomingCallAcceptLock.lock()
        defer { verifiedIncomingCallAcceptLock.unlock() }
        verifiedIncomingCallAcceptTokens = verifiedIncomingCallAcceptTokens.filter { $0.value.expiresAt > now }
        if verifiedIncomingCallAcceptTokens.count >= 32 {
            verifiedIncomingCallAcceptTokens.removeAll()
        }
        verifiedIncomingCallAcceptTokens[token] = VerifiedIncomingCallAcceptEntry(
            agentId: trimmedAgent,
            callId: trimmedCall,
            expiresAt: now.addingTimeInterval(60)
        )
        return token
    }

    private static func consumeVerifiedIncomingCallAcceptToken(
        _ token: String?,
        agentId: String,
        callId: String
    ) -> Bool {
        guard let token, !token.isEmpty else { return false }
        let now = Date()
        verifiedIncomingCallAcceptLock.lock()
        defer { verifiedIncomingCallAcceptLock.unlock() }
        guard let entry = verifiedIncomingCallAcceptTokens.removeValue(forKey: token) else {
            return false
        }
        return entry.expiresAt > now && entry.agentId == agentId && entry.callId == callId
    }

    public func handleDeepLink(_ url: URL, verifiedNotificationActionToken: String? = nil) {
        guard let target = RokBotDeepLink.parse(url) else { return }
        switch target {
        case .connect(let params):
            let hasConnectTarget = (params.url?.isEmpty == false)
                || (params.tailcat?.isEmpty == false)
                || (params.password?.isEmpty == false)
                || (params.token?.isEmpty == false)

            if hasConnectTarget {
                // Never silently pair, re-pair, or overwrite Keychain credentials / Host URL
                // (paired or unpaired); always require explicit user confirmation before
                // changing appearance, writing credentials, or auto-connecting.
                pendingConnectParams = params
                pendingConnectConfirmation = params
                return
            }

            if let theme = params.theme {
                setAppearance(theme)
            }
            if isPaired {
                navigateForDeepLinkTab(params.tab, agentId: params.agentId)
                return
            }
            pendingConnectParams = params
        case .home:
            guard isPaired else { return }
            isSettingsPresented = false
            isConnectorsPresented = false
            isAvatarStylePresented = false
            activeChatAgentId = nil
        case .connectors:
            guard isPaired else { return }
            isSettingsPresented = false
            isAvatarStylePresented = false
            isConnectorsPresented = true
        case .avatarStyle(let agentId):
            guard isPaired else { return }
            isSettingsPresented = false
            isConnectorsPresented = false
            avatarStyleTargetAgentId = agentId
            isAvatarStylePresented = true
        case .plugin(let pluginId, let conversationId, let machineId, let tabId):
            guard isPaired else { return }
            isSettingsPresented = false
            isConnectorsPresented = false
            isAvatarStylePresented = false
            let cid = pluginId == "coding-agents" ? "coding-workbench" : pluginId
            let matchedTab = normalizedWorkbenchTabs.first {
                ($0.id == tabId) || ($0.pluginId == cid) || ($0.id == cid)
            }
            if let matchedTab {
                openWorkbench(
                    tabId: matchedTab.id,
                    params: WorkbenchLaunchParams(
                        tabId: matchedTab.id,
                        machineId: machineId,
                        conversationId: conversationId
                    )
                )
            } else {
                pendingPluginPanel = PluginPanelLaunchTarget(
                    pluginId: pluginId,
                    conversationId: conversationId,
                    machineId: machineId,
                    tabId: tabId
                )
            }
        case .agent(let id):
            guard isPaired else { return }
            isSettingsPresented = false
            isConnectorsPresented = false
            isAvatarStylePresented = false
            if id.lowercased() == "agy-remote" {
                if normalizedWorkbenchTabs.contains(where: { $0.id == "agy-remote" || $0.pluginId == "agy-remote" }) {
                    openWorkbench(tabId: "agy-remote")
                } else {
                    pendingPluginPanel = PluginPanelLaunchTarget(pluginId: "agy-remote")
                }
            } else {
                activeChatAgentId = id
            }
        case .agentVoice(let id):
            guard isPaired else { return }
            isSettingsPresented = false
            isConnectorsPresented = false
            isAvatarStylePresented = false
            activeChatAgentId = id
            let target = home.agent(for: id)
            if target?.isGroup != true, !voiceCall.isCallActive {
                // External ?voice=1 deep links must require an explicit user tap instead of
                // immediately starting mic capture.
                activeVoiceCallNudge = VoiceCallNudge(
                    id: "deeplink-voice-\(id)",
                    agentId: id,
                    label: L10n.t("开启语音通话", "Start Voice Call")
                )
            }
        case .incomingCall(let agentId, let callId, _):
            guard isPaired else { return }
            isSettingsPresented = false
            isConnectorsPresented = false
            isAvatarStylePresented = false
            activeChatAgentId = agentId
            let isVerifiedAccept = Self.consumeVerifiedIncomingCallAcceptToken(
                verifiedNotificationActionToken,
                agentId: agentId,
                callId: callId
            )
            if isVerifiedAccept {
                onCancelIncomingCallNotification?(callId)
                if activeIncomingCall?.callId == callId {
                    activeIncomingCall = nil
                }
                Task { [weak self] in
                    guard let self else { return }
                    _ = try? await self.http.respondIncomingCall(callId: callId, action: "accept")
                }
                startVoiceCall(agentId: agentId, incomingCallId: callId)
            } else {
                // External deep links must never auto-accept or start mic capture; show
                // the incoming call confirmation UI and require explicit user tap.
                if activeIncomingCall == nil {
                    let agent = home.agent(for: agentId)
                    activeIncomingCall = IncomingVoiceCall(
                        callId: callId,
                        agentId: agentId,
                        agentName: agent?.name,
                        agentTitle: agent?.title,
                        avatarColor: agent?.avatarColor,
                        avatarShape: agent?.avatarShape,
                        avatarStyle: agent?.avatarStyle.rawValue,
                        avatarUrl: agent?.avatarUrl
                    )
                }
                Task { [weak self] in
                    await self?.refreshActiveIncomingCall()
                }
            }
        case .settings(let anchor, let agentId):
            if !isPaired {
                if anchor == "about" {
                    isAboutOnlyPresented = true
                }
                return
            }
            if anchor == "connectors" {
                isSettingsPresented = false
                isPluginsPresented = false
                isConnectorsPresented = true
                return
            }
            if anchor == "plugins" {
                isSettingsPresented = false
                isConnectorsPresented = false
                isPluginsPresented = true
                return
            }
            if anchor == "avatar-style" {
                isSettingsPresented = false
                avatarStyleTargetAgentId = agentId
                isAvatarStylePresented = true
                return
            }
            if anchor == "context", let agentId {
                activeChatAgentId = agentId
            }
            settingsDeepLinkAnchor = anchor
            isSettingsPresented = true
        }
    }

    public func performAutoConnect(_ params: RokBotConnectUriParams) async {
        isAutoPairing = true
        defer { isAutoPairing = false }
        do {
            guard let targetUrl = params.url ?? params.tailcat ?? hostProfile?.gatewayUrl else { return }
            if let password = params.password, !password.isEmpty {
                if !isPaired {
                    await clearWebViewCookiesAndStorage()
                }
                try await login(
                    hostURLString: targetUrl,
                    username: params.username ?? "admin",
                    password: password,
                    explicitTailcatLink: params.tailcat
                )
            } else if let token = params.token, !token.isEmpty {
                let wasPaired = isPaired
                let trimmedTarget = targetUrl.trimmingCharacters(in: .whitespacesAndNewlines)
                let isTailcatTarget = TailcatTunnelManager.looksLikeTailcatInput(trimmedTarget)
                    || URL(string: trimmedTarget)?.scheme?.lowercased() == "tailcat"
                if isTailcatTarget {
                    guard await tailcat.isRuntimeAvailable() else {
                        throw RokBotError.invalidURL(
                            L10n.t(
                                "当前 iOS 版本暂未内置 Tailcat 运行时，请填写 HTTP/HTTPS Host 地址。",
                                "This iOS build does not bundle the Tailcat runtime yet. Please enter an HTTP(S) Host URL."
                            )
                        )
                    }
                    guard let normalizedTc = TailcatTunnelManager.normalizeLink(trimmedTarget) else {
                        throw RokBotError.invalidURL(L10n.t("请输入有效的 Tailcat 链接", "Enter a valid Tailcat link"))
                    }
                    let nextEpoch = invalidateSessionLifecycle(bumpEpoch: true)
                    http.resetConnectionsSync()
                    await stopStreams()
                    await tailcat.stop()
                    isTailcatActive = false
                    await clearWebViewCookiesAndStorage()
                    if wasPaired {
                        await clearMediaAndAttachmentCaches()
                        resetSessionVolatileCaches()
                    }
                    guard sessionEpoch == nextEpoch else { return }
                    await installHTTPUnauthorizedHandler(forEpoch: nextEpoch)
                    guard let started = try await tailcat.startAndProbe(link: normalizedTc, timeoutSeconds: 12, probe: { [http] u in
                        await http.probeHealth(baseURL: u)
                    }) else {
                        throw RokBotError.network(
                            L10n.t("无法通过 Tailcat 连接到 Host，请检查链接或稍后重试。", "Unable to reach Host over Tailcat. Check the link and try again.")
                        )
                    }
                    let profile = HostProfile(
                        gatewayUrl: normalizedTc,
                        deviceId: getOrCreateInstallId(),
                        user: nil,
                        tailcatLink: normalizedTc,
                        preferTailcat: true
                    )
                    do {
                        try secrets.saveSecret(token, forAccount: profile.hostId)
                        try await store.saveHostProfile(profile)
                    } catch {
                        await tailcat.stop()
                        throw error
                    }
                    if wasPaired {
                        home.reset()
                    }
                    self.hostProfile = profile
                    self.isPaired = true
                    self.isTailcatActive = true
                    self.routeMode = await tailcat.routeLabel(hasConfiguredLink: true, preferTailcat: true)
                    await http.setTailcatFailureHandler { [weak self] in
                        await MainActor.run {
                            self?.handleTailcatTransportFailure()
                        }
                    }
                    await http.configureDualPath(directBaseURL: nil, tailcatBaseURL: started.localURL, token: token)
                    voiceCall.configure(hostId: profile.hostId)
                    await home.configure(hostId: profile.hostId)
                    await syncCurrentAccountToStore(token: token)
                    await evaluateOnboardingStatus(for: profile)
                    await sessionBoundaryResetHandler?()
                    await startStreams(profile: profile, baseURL: started.localURL, token: token)
                    await refreshAll()
                    startNetworkMonitor()
                    startAudioRouteMonitoring()
                } else if let baseURL = URL(string: trimmedTarget),
                          let scheme = baseURL.scheme?.lowercased(),
                          (scheme == "http" || scheme == "https"),
                          baseURL.host != nil {
                    let nextEpoch = invalidateSessionLifecycle(bumpEpoch: true)
                    http.resetConnectionsSync()
                    await stopStreams()
                    await tailcat.stop()
                    isTailcatActive = false
                    await clearWebViewCookiesAndStorage()
                    if wasPaired {
                        await clearMediaAndAttachmentCaches()
                        resetSessionVolatileCaches()
                    }
                    guard sessionEpoch == nextEpoch else { return }
                    await installHTTPUnauthorizedHandler(forEpoch: nextEpoch)
                    let discoveredTailcat = TailcatTunnelManager.normalizeLink(params.tailcat ?? "")
                    let preferTailcat = (UserDefaults.standard.object(forKey: "rokbot.preferTailcat") as? Bool) ?? true
                    let profile = HostProfile(
                        gatewayUrl: baseURL.absoluteString,
                        deviceId: getOrCreateInstallId(),
                        user: nil,
                        tailcatLink: discoveredTailcat,
                        preferTailcat: preferTailcat
                    )
                    try secrets.saveSecret(token, forAccount: profile.hostId)
                    try await store.saveHostProfile(profile)
                    if wasPaired {
                        home.reset()
                    }
                    self.hostProfile = profile
                    self.isPaired = true
                    await http.setTailcatFailureHandler { [weak self] in
                        await MainActor.run {
                            self?.handleTailcatTransportFailure()
                        }
                    }
                    await http.configureDualPath(directBaseURL: baseURL, tailcatBaseURL: nil, token: token)
                    voiceCall.configure(hostId: profile.hostId)
                    await home.configure(hostId: profile.hostId)
                    await syncCurrentAccountToStore(token: token)
                    await evaluateOnboardingStatus(for: profile)
                    await sessionBoundaryResetHandler?()
                    await startStreams(profile: profile, baseURL: baseURL, token: token)
                    await refreshAll()
                    if preferTailcat, let tc = discoveredTailcat, await tailcat.isRuntimeAvailable() {
                        scheduleTailcatActivation(link: tc, directURL: baseURL, token: token, epoch: nextEpoch)
                    }
                    startNetworkMonitor()
                    startAudioRouteMonitoring()
                } else {
                    return
                }
            } else {
                return
            }
            navigateForDeepLinkTab(params.tab, agentId: params.agentId)
            pendingConnectParams = nil
        } catch {
            showToast(error.localizedDescription)
        }
    }

    private func navigateForDeepLinkTab(_ tab: String?, agentId: String?) {
        guard isPaired else { return }
        isSettingsPresented = false
        isConnectorsPresented = false
        isAvatarStylePresented = false
        switch tab?.lowercased() {
        case "connectors":
            isConnectorsPresented = true
        case "avatar", "avatar-style":
            avatarStyleTargetAgentId = agentId
            isAvatarStylePresented = true
        case "settings":
            isSettingsPresented = true
        case "chat":
            if let agentId, !agentId.isEmpty {
                activeChatAgentId = agentId
            } else if let first = home.agents.first(where: { !$0.isHiddenFromSidebar }) {
                activeChatAgentId = first.id
            }
        default:
            activeChatAgentId = nil
        }
    }

    @discardableResult
    public func registerChatListeners(
        transcript: @escaping @MainActor (HostSSEEvent) -> Void,
        extras: @escaping @MainActor (HostSSEEvent) -> Void,
        refreshTail: (@MainActor () -> Void)? = nil,
        optimisticVoiceReceipt: (@MainActor (String, VoiceCallReceipt) -> Void)? = nil,
        outboxFlushed: (@MainActor (String, String, String) -> Void)? = nil
    ) -> UUID {
        let token = UUID()
        activeChatListenerToken = token
        activeTranscriptListener = transcript
        activeExtrasListener = extras
        activeTranscriptRefreshTail = refreshTail
        activeOutboxFlushedListener = outboxFlushed
        if let optimisticVoiceReceipt {
            activeVoiceReceiptToken = token
            isUpdatingVoiceReceiptViaToken = true
            onOptimisticVoiceReceiptCreated = optimisticVoiceReceipt
            isUpdatingVoiceReceiptViaToken = false
        }
        return token
    }

    public func clearChatListeners(token: UUID? = nil) {
        if let token {
            if activeChatListenerToken == token {
                activeChatListenerToken = nil
                activeTranscriptListener = nil
                activeExtrasListener = nil
                activeTranscriptRefreshTail = nil
                activeOutboxFlushedListener = nil
            }
            if activeVoiceReceiptToken == token {
                activeVoiceReceiptToken = nil
                isUpdatingVoiceReceiptViaToken = true
                onOptimisticVoiceReceiptCreated = nil
                isUpdatingVoiceReceiptViaToken = false
            }
            return
        }
        activeChatListenerToken = nil
        activeTranscriptListener = nil
        activeExtrasListener = nil
        activeTranscriptRefreshTail = nil
        activeOutboxFlushedListener = nil
        activeVoiceReceiptToken = nil
        isUpdatingVoiceReceiptViaToken = true
        onOptimisticVoiceReceiptCreated = nil
        isUpdatingVoiceReceiptViaToken = false
    }

    public func showToast(_ message: String) {
        toastMessage = message
        Task {
            try? await Task.sleep(nanoseconds: 2_800_000_000)
            if toastMessage == message {
                toastMessage = nil
            }
        }
    }

    // MARK: - App-Wide Voice Call Controls

    public func startVoiceCall(agentId: String, incomingCallId: String? = nil) {
        if activeVoiceCallNudge?.agentId == agentId {
            activeVoiceCallNudge = nil
        }
        if let incomingCallId, !incomingCallId.isEmpty {
            pendingIncomingCallId = incomingCallId
        }
        if let hostId = hostProfile?.hostId, !hostId.isEmpty {
            voiceCall.configure(hostId: hostId)
        }
        if isVoiceCallPresented, voiceCallAgentId == agentId {
            isVoiceCallExpanded = true
            return
        }
        if isVoiceCallPresented, voiceCallAgentId != agentId {
            endVoiceCall(showFeedbackIfTurns: false)
        }
        voiceCallAgentId = agentId
        isVoiceCallExpanded = true
        isVoiceCallPresented = true
    }

    public func consumePendingIncomingCallId() -> String? {
        defer { pendingIncomingCallId = nil }
        return pendingIncomingCallId
    }

    public func minimizeVoiceCall() {
        isVoiceCallExpanded = false
    }

    public func expandVoiceCall() {
        guard isVoiceCallPresented else { return }
        isVoiceCallExpanded = true
    }

    public func endVoiceCall(ending: String = "hung-up", showFeedbackIfTurns: Bool = true) {
        let targetAgentId = voiceCallAgentId ?? voiceCall.activeAgentId
        let hadTurns = !voiceCall.recordedTurns.isEmpty || !voiceCall.botTranscript.isEmpty || !voiceCall.userTranscript.isEmpty
        var receipt: VoiceCallReceipt?
        if voiceCall.isCallActive {
            receipt = voiceCall.stopCall(ending: ending, recordReceipt: false)
        } else {
            receipt = voiceCall.lastCompletedReceipt
        }
        isVoiceCallPresented = false
        isVoiceCallExpanded = true
        voiceCallAgentId = nil

        if let targetAgentId, let receipt, (receipt.durationMs > 0 || !receipt.turns.isEmpty) {
            pendingOptimisticVoiceReceiptsByAgent[targetAgentId, default: []].append(receipt)
            onOptimisticVoiceReceiptCreated?(targetAgentId, receipt)
        }

        // Post-call feedback sheet intentionally disabled per user preference.
        if false, showFeedbackIfTurns, hadTurns, let targetAgentId = targetAgentId {
            voiceCallFeedbackAgentId = targetAgentId
            voiceCallFeedbackReceipt = receipt
        }
    }

    public func consumeOptimisticVoiceReceipts(for agentId: String) -> [VoiceCallReceipt] {
        pendingOptimisticVoiceReceiptsByAgent.removeValue(forKey: agentId) ?? []
    }

    public func transferVoiceCall(toAgentId: String, reason: String? = nil, greeting: String? = nil) async -> Bool {
        let ok = await voiceCall.transferCall(toAgentId: toAgentId, reason: reason)
        if ok {
            voiceCallAgentId = toAgentId
            let targetName = home.agent(for: toAgentId)?.name ?? toAgentId
            let msg = (greeting?.isEmpty == false)
                ? greeting!
                : L10n.t("已转接通话至 \(targetName)", "Transferred call to \(targetName)")
            showToast(msg)
        }
        return ok
    }

    public func dismissVoiceCallFeedback() {
        voiceCallFeedbackReceipt = nil
        voiceCallFeedbackAgentId = nil
    }

    // MARK: - Outbox Retry Worker (UX_SPEC §9.3)

    public func enqueueOutbox(_ item: OutboxItem) async {
        guard let hostId = hostProfile?.hostId else { return }
        let entryEpoch = sessionEpoch
        await outboxStoreGate.withLock {
            guard self.sessionEpoch == entryEpoch, self.hostProfile?.hostId == hostId else { return }
            var list = await self.store.loadOutbox(hostId: hostId)
            if let idx = list.firstIndex(where: {
                $0.id == item.id || (!item.clientNonce.isEmpty && $0.clientNonce == item.clientNonce)
            }) {
                list[idx] = item
            } else {
                list.append(item)
            }
            self.outboxMutationGeneration &+= 1
            try? await self.store.saveOutbox(list, hostId: hostId)
        }
    }

    public func retryOutboxItem(id: String) async {
        guard let hostId = hostProfile?.hostId else { return }
        let entryEpoch = sessionEpoch
        await outboxStoreGate.withLock {
            guard self.sessionEpoch == entryEpoch, self.hostProfile?.hostId == hostId else { return }
            var list = await self.store.loadOutbox(hostId: hostId)
            if let idx = list.firstIndex(where: { $0.id == id }) {
                list[idx].isPermanentFailure = false
                list[idx].nextAttemptAtMs = 0
                list[idx].attempts = 0
                self.outboxMutationGeneration &+= 1
                try? await self.store.saveOutbox(list, hostId: hostId)
            }
        }
        await processOutboxQueue()
    }

    public func discardOutboxItem(id: String) async {
        guard let hostId = hostProfile?.hostId else { return }
        let entryEpoch = sessionEpoch
        await outboxStoreGate.withLock {
            guard self.sessionEpoch == entryEpoch, self.hostProfile?.hostId == hostId else { return }
            var list = await self.store.loadOutbox(hostId: hostId)
            list.removeAll { $0.id == id }
            try? await self.store.saveOutbox(list, hostId: hostId)
        }
    }

    public func processOutboxQueue(ignoreBackoff: Bool = false) async {
        guard isPaired, let hostId = hostProfile?.hostId else { return }
        let entryEpoch = sessionEpoch

        while true {
            guard !Task.isCancelled,
                  isPaired,
                  sessionEpoch == entryEpoch,
                  hostProfile?.hostId == hostId else {
                return
            }

            if let active = activeOutboxPass {
                await active.task.value
                let satisfiedIgnoreBackoff = !ignoreBackoff || active.ignoreBackoff
                let noMutationsDuringPass = active.generationAtStart == outboxMutationGeneration
                if satisfiedIgnoreBackoff && noMutationsDuringPass {
                    return
                }
                continue
            }

            let passId = UUID()
            let genAtStart = outboxMutationGeneration
            let task = Task { @MainActor [weak self] in
                guard let self else { return }
                defer {
                    if self.activeOutboxPass?.id == passId {
                        self.activeOutboxPass = nil
                        self.outboxTask = nil
                    }
                }
                await self.runOutboxProcessingPass(
                    ignoreBackoff: ignoreBackoff,
                    passEpoch: entryEpoch,
                    hostId: hostId
                )
            }
            activeOutboxPass = ActiveOutboxPass(
                id: passId,
                task: task,
                ignoreBackoff: ignoreBackoff,
                generationAtStart: genAtStart
            )
            outboxTask = task
            await task.value
            return
        }
    }

    private func runOutboxProcessingPass(
        ignoreBackoff: Bool,
        passEpoch: UInt64,
        hostId: String
    ) async {
        let candidateIds: [String] = await outboxStoreGate.withLock {
            guard !Task.isCancelled,
                  self.isPaired,
                  self.sessionEpoch == passEpoch,
                  self.hostProfile?.hostId == hostId else {
                return []
            }
            return await self.store.loadOutbox(hostId: hostId).map(\.id)
        }
        guard !candidateIds.isEmpty else { return }

        var blockedAgents: Set<String> = []

        for itemId in candidateIds {
            guard !Task.isCancelled,
                  isPaired,
                  sessionEpoch == passEpoch,
                  hostProfile?.hostId == hostId else {
                return
            }

            // Re-read each item under the store gate so concurrent discard/retry updates are honored.
            let currentItem: OutboxItem? = await outboxStoreGate.withLock {
                guard !Task.isCancelled,
                      self.isPaired,
                      self.sessionEpoch == passEpoch,
                      self.hostProfile?.hostId == hostId else {
                    return nil
                }
                return await self.store.loadOutbox(hostId: hostId).first(where: { $0.id == itemId })
            }
            guard var item = currentItem else {
                continue
            }

            let now = Date().timeIntervalSince1970 * 1000
            // FIFO per agent (`UX_SPEC` §9.3)
            if blockedAgents.contains(item.agentId) || item.isPermanentFailure || item.attempts >= 5 || (!ignoreBackoff && item.nextAttemptAtMs > now) {
                blockedAgents.insert(item.agentId)
                continue
            }

            do {
                var admittedEntries: [TranscriptEntry] = []
                let statusResult = try? await http.promptAcceptanceStatusWithResult(agentId: item.agentId, clientNonce: item.clientNonce)
                let alreadyAccepted = statusResult?.accepted ?? false
                if alreadyAccepted {
                    admittedEntries = statusResult?.entries ?? []
                } else {
                    // Finish pending uploads if any
                    var committedPaths = item.attachmentPaths
                    var committedNames = item.attachmentNames
                    for att in item.pendingUploads {
                        if let path = att.committedPath {
                            committedPaths.append(path)
                            committedNames.append(att.name)
                        } else {
                            let fileURL = URL(fileURLWithPath: att.localPath)
                            guard FileManager.default.fileExists(atPath: fileURL.path) else {
                                throw RokBotError.validation(L10n.t("本地附件文件不可用", "Local attachment file unavailable"))
                            }
                            let path = try await http.uploadAttachmentChunked(
                                agentId: item.agentId,
                                uploadId: att.uploadId,
                                filename: att.name,
                                fileURL: fileURL,
                                startOffset: att.uploadedOffset
                            )
                            committedPaths.append(path)
                            committedNames.append(att.name)
                        }
                    }
                    let result = try await http.sendPromptWithResult(
                        agentId: item.agentId,
                        clientNonce: item.clientNonce,
                        prompt: item.prompt,
                        attachmentPaths: committedPaths,
                        attachmentNames: committedNames,
                        replyTo: item.replyTo
                    )
                    admittedEntries = result.entries
                }

                guard !Task.isCancelled,
                      isPaired,
                      sessionEpoch == passEpoch,
                      hostProfile?.hostId == hostId else {
                    return
                }

                let wasStillPresent: Bool = await outboxStoreGate.withLock {
                    guard !Task.isCancelled,
                          self.isPaired,
                          self.sessionEpoch == passEpoch,
                          self.hostProfile?.hostId == hostId else {
                        return false
                    }
                    var list = await self.store.loadOutbox(hostId: hostId)
                    let existed = list.contains(where: { $0.id == item.id })
                    if existed {
                        list.removeAll { $0.id == item.id }
                        try? await self.store.saveOutbox(list, hostId: hostId)
                    }
                    return existed
                }
                if wasStillPresent {
                    applyOutboxAdmittedEntries(agentId: item.agentId, entries: admittedEntries)
                    if item.agentId == activeChatAgentId {
                        activeOutboxFlushedListener?(item.agentId, item.id, item.clientNonce)
                    }
                }
            } catch is CancellationError {
                return
            } catch {
                guard !Task.isCancelled,
                      isPaired,
                      sessionEpoch == passEpoch,
                      hostProfile?.hostId == hostId else {
                    return
                }
                item.lastError = error.localizedDescription
                item.attempts += 1
                if (error as? RokBotError)?.isPermanentSendFailure == true {
                    item.isPermanentFailure = true
                } else {
                    let failNow = Date().timeIntervalSince1970 * 1000
                    let backoffSec = min(60.0, pow(2.0, Double(item.attempts)))
                    item.nextAttemptAtMs = failNow + backoffSec * 1000
                }
                blockedAgents.insert(item.agentId)
                let updatedItem = item
                await outboxStoreGate.withLock {
                    guard !Task.isCancelled,
                          self.isPaired,
                          self.sessionEpoch == passEpoch,
                          self.hostProfile?.hostId == hostId else {
                        return
                    }
                    var list = await self.store.loadOutbox(hostId: hostId)
                    if let idx = list.firstIndex(where: { $0.id == updatedItem.id }) {
                        list[idx] = updatedItem
                        try? await self.store.saveOutbox(list, hostId: hostId)
                    }
                }
            }
        }
    }

    // MARK: - Private SSE & Cache

    private func loadCachedHome(hostId: String) async {
        notificationWatermark = await store.loadNotificationWatermark(hostId: hostId)
        await home.configure(hostId: hostId)
        if let snap = await store.loadHomeSnapshot(hostId: hostId) {
            self.isSnapshotStale = snap.isStale()
            self.profileDisplayName = snap.profileDisplayName ?? hostProfile?.user?.displayName
            await home.applyCachedSnapshot(snap)
        }
    }

    private func startStreams(profile: HostProfile, baseURL: URL, token: String) async {
        await stopStreams()
        let streamEpoch = sessionEpoch

        let lastMainId = await store.loadLastEventId(hostId: profile.hostId, stream: "main")
        // Subscribe to unfiltered /events so all channels (incl. app-update, notifications-read, voice-transfer, skills-review, main-agent) arrive.
        let main = SSEStreamClient(
            baseURL: baseURL,
            token: token,
            path: "/events",
            initialLastEventId: lastMainId
        )
        await main.setHandlers(
            onEvent: { [weak self] event in
                await self?.handleMainSSE(event)
            },
            onState: { [weak self] state in
                await MainActor.run {
                    self?.handleMainSSEConnectionState(state)
                }
            },
            onUnauthorized: { [weak self] in
                await MainActor.run { self?.handleUnauthorized(expectedEpoch: streamEpoch) }
            }
        )
        self.mainSSE = main
        await main.start()

        let lastNotifId = await store.loadLastEventId(hostId: profile.hostId, stream: "notifications")
        let notif = SSEStreamClient(
            baseURL: baseURL,
            token: token,
            path: "/notifications/events",
            extraHeaders: ["x-rokbot-foreground": "1"],
            initialLastEventId: lastNotifId
        )
        await notif.setHandlers(
            onEvent: { [weak self] event in
                await self?.handleNotificationSSE(event)
            },
            onState: { _ in },
            onUnauthorized: { [weak self] in
                await MainActor.run { self?.handleUnauthorized(expectedEpoch: streamEpoch) }
            }
        )
        self.notifSSE = notif
        await notif.start()
    }

    func handleMainSSEConnectionState(_ state: SSEConnectionState) {
        let wasConnected = connectionState == .connected
        let isReconnect = state == .connected && mainSSEConnectedOnce && !wasConnected
        connectionState = state
        if state == .connected {
            mainSSEConnectedOnce = true
            if isReconnect, activeChatAgentId != nil {
                activeTranscriptRefreshTail?()
            }
            markConnectionHealthy()
            Task { await self.processOutboxQueue(ignoreBackoff: true) }
            if isSnapshotStale {
                Task { await self.refreshAll() }
            }
        } else {
            evaluateOfflineGrace(
                state: state,
                isStale: isSnapshotStale,
                isForeground: isForegroundScene
            )
        }
    }

    private func stopStreams() async {
        flushLastEventIdsNow()
        await mainSSE?.stop()
        await notifSSE?.stop()
        mainSSE = nil
        notifSSE = nil
        mainSSEConnectedOnce = false
        connectionState = .disconnected
    }

    private func scheduleLastEventIdSave(stream: String, hostId: String, id: String) {
        pendingLastEventIds[stream] = (hostId: hostId, id: id)
        guard lastEventIdFlushTask == nil else { return }
        lastEventIdFlushTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 3_000_000_000)
            guard !Task.isCancelled else { return }
            self?.flushLastEventIdsNow()
        }
    }

    private func runInBackgroundTask(_ work: @escaping @Sendable (@escaping @Sendable () -> Void) -> Void) {
        if let runner = backgroundTaskRunner {
            runner(work)
        } else {
            work {}
        }
    }

    private func flushLastEventIdsNow() {
        lastEventIdFlushTask?.cancel()
        lastEventIdFlushTask = nil
        guard !pendingLastEventIds.isEmpty else { return }
        let batch = pendingLastEventIds
        pendingLastEventIds.removeAll()
        let storeRef = store
        runInBackgroundTask { onDone in
            Task.detached(priority: .utility) {
                for (stream, entry) in batch {
                    try? await storeRef.saveLastEventId(entry.id, hostId: entry.hostId, stream: stream)
                }
                onDone()
            }
        }
    }

    public static func parseDiskPressureWarning(_ payload: JSONValue) -> String? {
        guard !payload.isNull, let obj = payload.object else { return nil }
        if obj["active"]?.bool == false || obj["isLow"]?.bool == false { return nil }
        let level = (obj["level"]?.text ?? obj["severity"]?.text ?? obj["state"]?.text ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        guard level == "warn" || level == "warning" || level == "critical" else { return nil }
        let freeBytes = positiveDiskBytes(obj, keys: ["freeBytes", "availableBytes", "diskFreeBytes"])
            ?? positiveDiskBytes(obj, keys: ["freeMb", "availableMb"], multiplier: 1024 * 1024)
            ?? 0
        let totalBytes = positiveDiskBytes(obj, keys: ["totalBytes", "diskTotalBytes"])
            ?? positiveDiskBytes(obj, keys: ["totalMb"], multiplier: 1024 * 1024)
            ?? 0
        guard freeBytes > 0 || totalBytes > 0 else { return nil }
        let freeMb = Int64(freeBytes / (1024 * 1024))
        if level == "critical" {
            return freeMb > 0
                ? L10n.t("云端存储空间严重不足（剩余 \(freeMb) MB）", "Box disk space critically low (\(freeMb) MB free)")
                : L10n.t("云端存储空间严重不足", "Box disk space critically low")
        }
        return freeMb > 0
            ? L10n.t("云端存储空间偏低（剩余 \(freeMb) MB）", "Box disk space low (\(freeMb) MB free)")
            : L10n.t("云端存储空间偏低", "Box disk space low")
    }

    private static func positiveDiskBytes(_ obj: [String: JSONValue], keys: [String], multiplier: Double = 1) -> Double? {
        for key in keys {
            if let v = obj[key]?.double, v.isFinite, v > 0 {
                return v * multiplier
            }
        }
        return nil
    }

    func setPairedForTesting(_ paired: Bool) {
        isPaired = paired
    }

    func setHostProfileForTesting(_ profile: HostProfile?) {
        hostProfile = profile
    }

    func handleMainSSE(_ event: HostSSEEvent) async {
        if let id = event.id, let hostId = hostProfile?.hostId {
            scheduleLastEventIdSave(stream: "main", hostId: hostId, id: id)
        }

        switch event.channel {
        case "agents":
            if let arr = event.payload["agents"]?.array {
                let list = arr.compactMap(AgentSummary.init(json:))
                home.replaceRoster(list)
                scheduleSnapshotSave()
            }

        case "agent-upserted":
            if let agentJson = event.payload["agent"] ?? Optional(event.payload),
               let agent = AgentSummary(json: agentJson) {
                if agent.id == activeChatAgentId,
                   !home.isExplicitlyUnread(agent.id),
                   (agent.hasUnread || agent.unreadCount > 0 || (agent.lastMessageAt ?? 0) > agent.lastViewedAt) {
                    syncActiveChatReadDebounced(agentId: agent.id)
                }
                home.upsertAgent(agent)
                if agent.id != activeChatAgentId, (agent.hasUnread || agent.unreadCount > 0 || (agent.lastMessageAt ?? 0) > 0) {
                    prefetchAgentTailReadOnlyIfStale(agent: agent)
                }
                scheduleSnapshotSave()
            }

        case "agent-deleted":
            if let id = event.payload["id"]?.text {
                transcriptTailCache.removeValue(forKey: id)
                home.removeAgent(id: id)
                if let hostId = hostProfile?.hostId {
                    await outboxStoreGate.withLock {
                        await self.store.purgeAgentData(hostId: hostId, agentId: id)
                    }
                }
                if activeChatAgentId == id {
                    activeChatAgentId = nil
                }
                scheduleSnapshotSave()
            }

        case "host-settings":
            if event.payload["fields"] != nil {
                if let fields = event.payload["fields"]?.array,
                   fields.contains(where: { $0.text == "updates" }) {
                    updatesConfigRevision += 1
                }
                if let settings = try? await http.getHostSettings() {
                    home.updateSettings(settings)
                    scheduleSnapshotSave()
                }
            } else if event.payload["pinnedAgentIds"] != nil {
                home.updateSettings(HostSettings(raw: event.payload))
                scheduleSnapshotSave()
            }

        case "app-update":
            let targetPlat = (event.payload["platform"]?.text ?? "").lowercased()
            if targetPlat.isEmpty || targetPlat == "ios" || targetPlat == "all" {
                if let interim = AppUpdateManifest(json: event.payload, defaultPlatform: "ios") {
                    let curVer = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0.1.34"
                    let curBuild = Int(Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "34") ?? 34
                    if interim.isNewerThan(currentVersion: curVer, currentBuild: curBuild) {
                        availableAppUpdate = interim
                        isAppUpdateDismissed = false
                        showToast(L10n.t("发现新版本 v\(interim.versionName)", "Update v\(interim.versionName) available"))
                    }
                }
                Task { [weak self] in
                    await self?.checkAppUpdates(force: true)
                }
            }
            updatesConfigRevision += 1

        case "box-disk-pressure":
            diskPressureWarning = Self.parseDiskPressureWarning(event.payload)

        case "transcript":
            mergeTranscriptEventIntoCache(event)
            activeTranscriptListener?(event)

        case "reasoning":
            activeTranscriptListener?(event)

        case "task-progress":
            if let agentId = event.payload["agentId"]?.text, !agentId.isEmpty {
                let rawSnap = event.payload["snapshot"]
                let progressJSON = rawSnap?["activeProgress"] ?? rawSnap ?? event.payload["activeProgress"]
                let parsed = progressJSON.flatMap { $0.isNull ? nil : AgentActiveProgress(json: $0) }
                home.updateAgentActiveProgress(agentId: agentId, progress: parsed)
            }
            activeTranscriptListener?(event)

        case "notifications-read":
            unreadNotificationIds.removeAll()
            hasUnreadNotification = false

        case "voice-transfer":
            if let toAgentId = event.payload["toAgentId"]?.text, !toAgentId.isEmpty, isVoiceCallPresented {
                voiceCallAgentId = toAgentId
                let greeting = event.payload["handoffGreeting"]?.text
                showToast((greeting?.isEmpty == false) ? greeting! : L10n.t("已转接通话", "Call transferred"))
            }

        case "model-config":
            Task { [weak self] in
                await self?.loadModelSummary()
            }

        case "voice-call-nudge":
            handleVoiceCallNudge(event.payload)

        case "incoming-call":
            handleIncomingCallEvent(event.payload)

        case "activity-inbox":
            Task { [weak self] in
                await self?.loadActivityInbox()
            }

        default:
            activeExtrasListener?(event)
        }
    }

    // MARK: - Voice Call Nudge & Activity Inbox (Track D2 / D3)

    public var unreadActivityInboxCount: Int {
        activityInbox.filter(\.isUnread).count
    }

    public func handleVoiceCallNudge(_ payload: JSONValue) {
        guard let nudge = VoiceCallNudge(json: payload) else { return }
        if voiceCall.isCallActive {
            if voiceCallAgentId == nudge.agentId || voiceCall.activeAgentId == nudge.agentId {
                return
            }
            if let callId = nudge.callId, !callId.isEmpty, voiceCall.activeCallId == callId {
                return
            }
        }
        activeVoiceCallNudge = nudge
    }

    public func dismissVoiceCallNudge() {
        activeVoiceCallNudge = nil
    }

    public func joinVoiceCallFromNudge(_ nudge: VoiceCallNudge) {
        activeVoiceCallNudge = nil
        startVoiceCall(agentId: nudge.agentId)
    }

    // MARK: - Proactive Incoming Call Popup

    public func handleIncomingCallEvent(_ payload: JSONValue) {
        let action = payload["action"]?.text ?? ""
        let callId = payload["callId"]?.text ?? ""
        guard !callId.isEmpty else { return }
        if action == "ringing" {
            guard !voiceCall.isCallActive else { return }
            if let call = IncomingVoiceCall(json: payload) {
                activeIncomingCall = call
            }
        } else if action == "accepted" || action == "declined" || action == "missed" || action == "cancelled" {
            onCancelIncomingCallNotification?(callId)
            if activeIncomingCall?.callId == callId {
                activeIncomingCall = nil
            }
        }
    }

    public func refreshActiveIncomingCall() async {
        guard isPaired, !voiceCall.isCallActive else { return }
        if let call = try? await http.getActiveIncomingCall() {
            activeIncomingCall = call
        }
    }

    public func acceptIncomingCall(_ call: IncomingVoiceCall) {
        activeIncomingCall = nil
        onCancelIncomingCallNotification?(call.callId)
        Task { [weak self] in
            guard let self else { return }
            _ = try? await self.http.respondIncomingCall(callId: call.callId, action: "accept")
        }
        startVoiceCall(agentId: call.agentId, incomingCallId: call.callId)
    }

    public func declineIncomingCall(_ call: IncomingVoiceCall) {
        activeIncomingCall = nil
        onCancelIncomingCallNotification?(call.callId)
        Task { [weak self] in
            guard let self else { return }
            _ = try? await self.http.respondIncomingCall(callId: call.callId, action: "decline")
        }
    }

    #if DEBUG
    public func presentDebugIncomingCall(
        agentId: String? = nil,
        agentName: String? = nil,
        reason: String? = nil,
        urgent: Bool = false
    ) {
        let matched = (agentId.flatMap { home.agent(for: $0) }) ?? home.agents.first(where: { !$0.isGroup })
        let id = agentId?.isEmpty == false ? agentId! : (matched?.id ?? "nova")
        let name = agentName?.isEmpty == false ? agentName! : (matched?.name ?? "Nova")
        activeIncomingCall = IncomingVoiceCall(
            callId: "debug-\(UUID().uuidString.prefix(8))",
            agentId: id,
            agentName: name,
            agentTitle: matched?.title ?? L10n.t("AI 专属助理", "AI Assistant"),
            avatarColor: matched?.avatarColor ?? "#3B82F6",
            avatarShape: matched?.avatarShape ?? "orb",
            avatarStyle: matched?.avatarStyle.rawValue,
            avatarUrl: matched?.avatarUrl,
            reason: (reason?.isEmpty == false)
                ? reason
                : L10n.t("部署已完成，有个上线细节想和你快速确认一下", "Deployment is complete — quick detail to confirm with you"),
            urgent: urgent
        )
    }
    #endif

    public func loadActivityInbox(status: String? = nil, agentId: String? = nil, limit: Int = 50) async {
        guard isPaired else { return }
        if let items = try? await http.getActivityInbox(status: status, agentId: agentId, limit: limit) {
            activityInbox = items
            activityInboxRevision += 1
        }
    }

    public func markAllActivityInboxRead() async {
        do {
            try await http.markAllActivityInboxRead()
            let now = Date().timeIntervalSince1970 * 1000
            activityInbox = activityInbox.map { item in
                guard item.isUnread else { return item }
                var copy = item
                copy.status = "read"
                copy.readAtMs = now
                copy.updatedAtMs = now
                return copy
            }
            activityInboxRevision += 1
        } catch {
            showToast(error.localizedDescription)
        }
    }

    public func setActivityInboxState(id: String, state: String, resolution: String? = nil) async {
        do {
            let updated = try await http.setActivityInboxState(id: id, state: state, resolution: resolution)
            let now = Date().timeIntervalSince1970 * 1000
            if let idx = activityInbox.firstIndex(where: { $0.id == id }) {
                if let updated {
                    activityInbox[idx] = updated
                } else {
                    activityInbox[idx].status = state
                    activityInbox[idx].updatedAtMs = now
                    if state == "resolved" {
                        activityInbox[idx].resolvedAtMs = now
                    }
                }
            }
            activityInboxRevision += 1
        } catch {
            showToast(error.localizedDescription)
        }
    }

    public func rerunAutomationFromCard(automationId: String, agentId: String? = nil) async {
        do {
            _ = try await http.rerunAutomationFromCard(automationId: automationId, agentId: agentId)
            showToast(L10n.t("已触发重新运行", "Rerun started"))
            await loadActivityInbox()
        } catch {
            showToast(error.localizedDescription)
        }
    }

    // MARK: - Model Summary & Quick Routing (R1/R2)

    public func loadModelSummary() async {
        guard isPaired else { return }
        if let summary = try? await http.getModelSummary() {
            applyModelSummary(summary)
        }
    }

    public func applyModelSummary(_ summary: ModelSummaryResponse) {
        if summary.ok || !summary.profiles.isEmpty {
            modelSummary = summary
            modelSummaryRevision += 1
            needsModel = summary.profiles.isEmpty
        }
    }

    @discardableResult
    public func switchBotModelRoute(
        agentId: String,
        profileId: String?,
        effort: String? = nil
    ) async throws -> SetBotModelRouteResult {
        let result = try await http.setBotModelRoute(agentId: agentId, profileId: profileId, effort: effort)
        if var summary = modelSummary {
            if let route = result.route {
                summary.botRoutes[agentId] = route
            } else {
                summary.botRoutes.removeValue(forKey: agentId)
            }
            if !result.revision.isEmpty {
                summary.revision = result.revision
            }
            applyModelSummary(summary)
        } else {
            await loadModelSummary()
        }
        return result
    }

    @discardableResult
    public func switchBotVoiceModelRoute(
        agentId: String,
        profileId: String?,
        effort: String? = nil
    ) async throws -> SetBotVoiceModelRouteResult {
        let result = try await http.setBotVoiceModelRoute(agentId: agentId, profileId: profileId, effort: effort)
        if var summary = modelSummary {
            if let route = result.route {
                summary.botVoiceRoutes[agentId] = route
            } else {
                summary.botVoiceRoutes.removeValue(forKey: agentId)
            }
            if !result.revision.isEmpty {
                summary.revision = result.revision
            }
            applyModelSummary(summary)
        } else {
            await loadModelSummary()
        }
        return result
    }

    @discardableResult
    public func switchDefaultModelRoute(
        profileId: String?,
        effort: String? = nil
    ) async throws -> SetDefaultModelRouteResult {
        let result = try await http.setDefaultModelRoute(profileId: profileId, effort: effort)
        if var summary = modelSummary {
            summary.defaultRoute = result.defaultRoute
            if !result.revision.isEmpty {
                summary.revision = result.revision
            }
            applyModelSummary(summary)
        } else {
            await loadModelSummary()
        }
        return result
    }

    private func handleNotificationSSE(_ event: HostSSEEvent) async {
        if let notif = HostNotification(json: event.payload),
           notif.type.lowercased() == "incoming-call" {
            let action = event.payload["action"]?.text ?? "ringing"
            let callId = event.payload["callId"]?.text ?? ""
            if action == "ringing" {
                if !isForegroundScene {
                    onIncomingNotification?(notif)
                } else {
                    Task { [weak self] in
                        await self?.refreshActiveIncomingCall()
                    }
                }
            } else if !callId.isEmpty {
                onCancelIncomingCallNotification?(callId)
            }
            return
        }
        if let id = event.id, let hostId = hostProfile?.hostId {
            scheduleLastEventIdSave(stream: "notifications", hostId: hostId, id: id)
        }
        if let notif = HostNotification(json: event.payload) {
            if notif.type.lowercased() == "update" {
                Task { [weak self] in
                    await self?.checkAppUpdates(force: true)
                }
            }
            if !notifications.contains(where: { $0.id == notif.id }) {
                notifications.insert(notif, at: 0)
            }
            if activeChatAgentId == notif.agentId && notif.type != "test" {
                recordNotificationReadWatermark(ids: [notif.id], maxTimestampMs: notif.createdAtMs)
            } else if !isNotificationWatermarked(notif) {
                unreadNotificationIds.insert(notif.id)
                hasUnreadNotification = true
            }
            if notif.type == "test" || activeChatAgentId != notif.agentId || !isForegroundScene {
                onIncomingNotification?(notif)
            }
        }
    }

    // MARK: - App Updates & Push (R33)

    public func checkAppUpdates(force: Bool = false) async {
        if isCheckingAppUpdate { return }
        if !force, let last = lastUpdateCheckAt, Date().timeIntervalSince(last) < 6 * 3600 {
            return
        }
        isCheckingAppUpdate = true
        lastUpdateCheckAt = Date()
        defer { isCheckingAppUpdate = false }
        let curVer = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0.1.34"
        let curBuild = Int(Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "34") ?? 34
        if let manifest = try? await http.getUpdatesManifest(platform: "ios", refresh: force) {
            if manifest.isNewerThan(currentVersion: curVer, currentBuild: curBuild) {
                availableAppUpdate = manifest
                if force {
                    isAppUpdateDismissed = false
                }
            } else {
                availableAppUpdate = nil
            }
        }
    }

    public func dismissAppUpdateBanner() {
        isAppUpdateDismissed = true
    }

    private func scheduleSnapshotSave() {
        snapshotSaveTask?.cancel()
        let reqEpoch = sessionEpoch
        snapshotSaveTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 1_000_000_000)
            guard !Task.isCancelled,
                  let self,
                  self.sessionEpoch == reqEpoch,
                  self.isPaired,
                  let hostId = self.hostProfile?.hostId else { return }
            let snap = HomeSnapshot(
                agents: self.home.agents,
                pinnedAgentIds: self.home.settings.pinnedAgentIds,
                sidebarSections: self.home.settings.sidebarSections,
                profileDisplayName: self.profileDisplayName,
                profileAvatarUrl: self.profileAvatarDataUrl
            )
            try? await self.store.saveHomeSnapshot(snap, hostId: hostId)
            await self.syncWidgetDeckSnapshot()
        }
    }

    public func syncWidgetDeckSnapshot(contextOverride: String? = nil) async {
        guard isPaired else {
            lastObservedWidgetContext = nil
            WidgetDeckSharedStore.save(.unpaired(), suiteName: widgetDeckSuiteName)
            onWidgetDeckUpdated?()
            return
        }
        let ctx = contextOverride ?? WidgetDeckContextDetector.currentContext()
        lastObservedWidgetContext = ctx
        // 1. Immediately publish local smart deck so widgets update without waiting for network.
        let localDeck = WidgetDeckLocalBuilder.build(
            agents: home.agents,
            pinnedIds: home.settings.pinnedAgentIds,
            isPaired: true,
            context: ctx,
            userTaskHints: lastUserTaskHints
        )
        WidgetDeckSharedStore.save(localDeck, suiteName: widgetDeckSuiteName)
        onWidgetDeckUpdated?()

        // 2. Upgrade with Host-computed smart context deck (time habits, voice affinity, routines, audio/focus).
        if let remoteDeck = try? await http.fetchWidgetDeck(
            timeZone: TimeZone.current.identifier,
            context: ctx
        ) {
            WidgetDeckSharedStore.save(remoteDeck, suiteName: widgetDeckSuiteName)
            onWidgetDeckUpdated?()
        }
    }

    /// Lightweight refresh entry point for `BGAppRefreshTask` and silent remote pushes.
    @discardableResult
    public func refreshWidgetDeckInBackground() async -> Bool {
        let entryEpoch = sessionEpoch
        let enteredPaired = isPaired
        var startedBackgroundTailcat = false
        var pairedTransientTailcat = false
        var pairedDirectURL: URL?
        var pairedToken: String?

        func stopTransientTailcatIfNeeded() async {
            if pairedTransientTailcat {
                if !isForegroundScene || !isPaired || sessionEpoch != entryEpoch {
                    await tailcat.stop()
                    if isPaired && sessionEpoch == entryEpoch, let tok = pairedToken {
                        await http.configureDualPath(directBaseURL: pairedDirectURL, tailcatBaseURL: nil, token: tok)
                    }
                } else if isPaired && sessionEpoch == entryEpoch {
                    isTailcatActive = true
                    routeMode = await tailcat.routeLabel(hasConfiguredLink: true, preferTailcat: true)
                }
            } else if startedBackgroundTailcat && !isPaired && sessionEpoch == entryEpoch {
                await tailcat.stop()
            }
        }

        if !enteredPaired {
            guard let savedHost = await store.loadHostProfile(),
                  let token = try? secrets.loadSecret(forAccount: savedHost.hostId),
                  !token.isEmpty else {
                return false
            }
            guard !isPaired && sessionEpoch == entryEpoch else {
                return false
            }
            let isTcGateway = TailcatTunnelManager.looksLikeTailcatInput(savedHost.gatewayUrl)
            let directURL: URL? = {
                guard !isTcGateway,
                      let url = URL(string: savedHost.gatewayUrl),
                      let scheme = url.scheme?.lowercased(),
                      scheme == "http" || scheme == "https",
                      let host = url.host, !host.isEmpty else {
                    return nil
                }
                return url
            }()
            let savedTcLink = TailcatTunnelManager.normalizeLink(savedHost.tailcatLink ?? "")
                ?? (isTcGateway ? TailcatTunnelManager.normalizeLink(savedHost.gatewayUrl) : nil)

            if isTcGateway {
                guard let tc = savedTcLink,
                      await tailcat.isRuntimeAvailable(),
                      !isPaired && sessionEpoch == entryEpoch,
                      let started = try? await tailcat.startAndProbe(link: tc, timeoutSeconds: 10, probe: { [http] u in
                          await http.probeHealth(baseURL: u)
                      }) else {
                    return false
                }
                guard !isPaired && sessionEpoch == entryEpoch else {
                    if sessionEpoch == entryEpoch && !isTailcatActive {
                        await tailcat.stop()
                    }
                    return false
                }
                startedBackgroundTailcat = true
                await http.configureDualPath(directBaseURL: nil, tailcatBaseURL: started.localURL, token: token)
            } else if let directURL {
                if savedHost.preferTailcat,
                   let tc = savedTcLink,
                   await tailcat.isRuntimeAvailable(),
                   !isPaired && sessionEpoch == entryEpoch,
                   let started = try? await tailcat.startAndProbe(link: tc, timeoutSeconds: 10, probe: { [http] u in
                       await http.probeHealth(baseURL: u)
                   }) {
                    guard !isPaired && sessionEpoch == entryEpoch else {
                        if sessionEpoch == entryEpoch && !isTailcatActive {
                            await tailcat.stop()
                        }
                        return false
                    }
                    startedBackgroundTailcat = true
                    await http.configureDualPath(directBaseURL: directURL, tailcatBaseURL: started.localURL, token: token)
                } else {
                    guard !isPaired && sessionEpoch == entryEpoch else {
                        return false
                    }
                    await http.configureDualPath(directBaseURL: directURL, tailcatBaseURL: nil, token: token)
                }
            } else {
                return false
            }
        } else if let profile = hostProfile {
            let isTcGateway = TailcatTunnelManager.looksLikeTailcatInput(profile.gatewayUrl)
            let directURL: URL? = {
                guard !isTcGateway,
                      let url = URL(string: profile.gatewayUrl),
                      let scheme = url.scheme?.lowercased(),
                      scheme == "http" || scheme == "https",
                      let host = url.host, !host.isEmpty else {
                    return nil
                }
                return url
            }()
            let savedTcLink = TailcatTunnelManager.normalizeLink(profile.tailcatLink ?? "")
                ?? (isTcGateway ? TailcatTunnelManager.normalizeLink(profile.gatewayUrl) : nil)
            if (isTcGateway || profile.preferTailcat),
               let tc = savedTcLink,
               await tailcat.currentLocalURL() == nil {
                guard await tailcat.isRuntimeAvailable() else {
                    if isTcGateway { return false }
                    // Direct path still available below for preferTailcat profiles.
                    return await performPairedWidgetFetch(entryEpoch: entryEpoch, stopTransientTailcat: stopTransientTailcatIfNeeded)
                }
                let currentTok = await http.currentToken()
                let resolvedTok: String?
                if let currentTok, !currentTok.isEmpty {
                    resolvedTok = currentTok
                } else {
                    resolvedTok = try? secrets.loadSecret(forAccount: profile.hostId)
                }
                if let token = resolvedTok, !token.isEmpty {
                    if let started = try? await tailcat.startAndProbe(link: tc, timeoutSeconds: 10, probe: { [http] u in
                        await http.probeHealth(baseURL: u)
                    }) {
                        guard isPaired && sessionEpoch == entryEpoch else {
                            if sessionEpoch == entryEpoch {
                                await tailcat.stop()
                            }
                            return false
                        }
                        pairedTransientTailcat = true
                        pairedDirectURL = directURL
                        pairedToken = token
                        await http.configureDualPath(
                            directBaseURL: isTcGateway ? nil : directURL,
                            tailcatBaseURL: started.localURL,
                            token: token
                        )
                    } else if isTcGateway {
                        return false
                    }
                }
            }
        }
        let ok = await performPairedWidgetFetch(
            entryEpoch: entryEpoch,
            enteredPaired: enteredPaired,
            stopTransientTailcat: stopTransientTailcatIfNeeded
        )
        return ok
    }

    private func performPairedWidgetFetch(
        entryEpoch: UInt64,
        enteredPaired: Bool = true,
        stopTransientTailcat: () async -> Void
    ) async -> Bool {
        let ctx = WidgetDeckContextDetector.currentContext()
        lastObservedWidgetContext = ctx
        let remoteDeck = try? await http.fetchWidgetDeck(
            timeZone: TimeZone.current.identifier,
            context: ctx
        )
        await stopTransientTailcat()
        if !enteredPaired && (isPaired || sessionEpoch != entryEpoch) {
            return false
        }
        guard sessionEpoch == entryEpoch, let remoteDeck else {
            return false
        }
        WidgetDeckSharedStore.save(remoteDeck, suiteName: widgetDeckSuiteName)
        onWidgetDeckUpdated?()
        return true
    }

    public func startAudioRouteMonitoring() {
        #if os(iOS) && canImport(AVFoundation)
        guard !audioRouteObserverBox.isActive else { return }
        let observer = NotificationCenter.default.addObserver(
            forName: AVAudioSession.routeChangeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, self.isPaired else { return }
                self.audioRouteRefreshTask?.cancel()
                self.audioRouteRefreshTask = Task { @MainActor [weak self] in
                    try? await Task.sleep(nanoseconds: 600_000_000)
                    guard !Task.isCancelled, let self, self.isPaired else { return }
                    let nextCtx = WidgetDeckContextDetector.currentContext()
                    guard nextCtx != self.lastObservedWidgetContext else { return }
                    await self.syncWidgetDeckSnapshot(contextOverride: nextCtx)
                }
            }
        }
        audioRouteObserverBox.set(observer)
        #endif
    }

    private func startNetworkMonitor() {
        pathMonitor?.cancel()
        lastNetworkSignature = nil
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak self] path in
            let nextSig = NetworkPathSignature(path: path)
            Task { @MainActor [weak self] in
                guard let self else { return }
                let prevSig = self.lastNetworkSignature
                self.lastNetworkSignature = nextSig
                // Ignore the initial startup callback and identical-path churn.
                guard let prevSig, prevSig != nextSig else { return }
                guard nextSig.status == .satisfied else { return }
                let transitionedOnline = prevSig.status != .satisfied
                let interfaceChanged = prevSig.interfaces != nextSig.interfaces
                guard transitionedOnline || interfaceChanged else { return }
                guard self.isForegroundScene, self.isPaired else { return }
                await self.tailcat.resetRecoveryBackoff()
                if let profile = self.hostProfile,
                   profile.preferTailcat,
                   let tc = profile.tailcatLink,
                   !self.isTailcatActive,
                   let directURL = URL(string: profile.gatewayUrl),
                   let token = await self.http.currentToken(),
                   await self.tailcat.isRuntimeAvailable() {
                    self.scheduleTailcatActivation(link: tc, directURL: directURL, token: token, epoch: self.sessionEpoch)
                }
                await self.mainSSE?.reconnectNow()
                await self.notifSSE?.reconnectNow()
                await self.processOutboxQueue()
            }
        }
        monitor.start(queue: DispatchQueue(label: "dev.rokbot.network"))
        pathMonitor = monitor
    }

    // MARK: - Tailcat Dual-Path Sync, Failover & Recovery

    public func syncTailcatFromStatus(_ status: ConnectStatus) async {
        guard let tc = status.tailcat, var profile = hostProfile else { return }
        let rawLink = tc.link?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if tc.enabled, let normalized = TailcatTunnelManager.normalizeLink(rawLink) {
            let linkChanged = profile.tailcatLink != normalized
            if linkChanged {
                profile.tailcatLink = normalized
                self.hostProfile = profile
                try? await store.saveHostProfile(profile)
                await syncCurrentAccountToStore()
                await tailcat.resetRecoveryBackoff()
            }
            guard profile.preferTailcat,
                  await tailcat.isRuntimeAvailable(),
                  let directURL = URL(string: profile.gatewayUrl),
                  let token = await http.currentToken() else {
                return
            }
            let shouldRecover = await tailcat.shouldAttemptRecovery(hasConfiguredLink: true, preferTailcat: true)
            if linkChanged || shouldRecover {
                scheduleTailcatActivation(link: normalized, directURL: directURL, token: token, epoch: sessionEpoch)
            }
        } else if !tc.enabled && rawLink.isEmpty {
            let gwLower = profile.gatewayUrl.lowercased()
            let hasHttpFallback = gwLower.hasPrefix("http://") || gwLower.hasPrefix("https://")
            if hasHttpFallback, profile.tailcatLink != nil {
                profile.tailcatLink = nil
                self.hostProfile = profile
                try? await store.saveHostProfile(profile)
                await tailcat.stop()
                isTailcatActive = false
                if let directURL = URL(string: profile.gatewayUrl), let token = await http.currentToken() {
                    await http.configureDualPath(directBaseURL: directURL, tailcatBaseURL: nil, token: token)
                    await mainSSE?.updateCredentials(baseURL: directURL, token: token)
                    await notifSSE?.updateCredentials(baseURL: directURL, token: token)
                    await mainSSE?.resume(resetSession: true)
                    await notifSSE?.resume(resetSession: true)
                }
                routeMode = "direct"
            }
        }
    }

    private func handleTailcatTransportFailure() {
        guard isTailcatActive || (hostProfile?.tailcatLink != nil) else { return }
        isTailcatActive = false
        routeMode = "fallback"
        Task { [weak self] in
            guard let self else { return }
            await self.tailcat.markFallbackActive(cooldownSeconds: 20)
            if let directURL = await self.http.currentDirectBaseURL(),
               let token = await self.http.currentToken() {
                await self.mainSSE?.updateCredentials(baseURL: directURL, token: token)
                await self.notifSSE?.updateCredentials(baseURL: directURL, token: token)
                await self.mainSSE?.resume(resetSession: true)
                await self.notifSSE?.resume(resetSession: true)
            }
        }
    }

    package var onTailcatSSECredentialsUpdatedForTesting: (@MainActor () async -> Void)?

    private func scheduleTailcatActivation(link: String, directURL: URL, token: String, epoch: UInt64) {
        let expectedHostId = self.hostProfile?.hostId
        Task { [weak self] in
            guard let self else { return }
            let started: (localURL: URL, status: TailcatTunnelStatus?)?
            do {
                started = try await self.tailcat.startAndProbe(link: link, timeoutSeconds: 8, probe: { [http = self.http] u in
                    await http.probeHealth(baseURL: u)
                })
            } catch is CancellationError {
                return
            } catch {
                started = nil
            }
            guard let started else {
                await self.tailcat.markFallbackActive(cooldownSeconds: 20)
                return
            }
            guard self.sessionEpoch == epoch,
                  self.isPaired,
                  !self.isSigningOut,
                  let expectedHostId,
                  self.hostProfile?.hostId == expectedHostId,
                  self.isForegroundScene else {
                await self.tailcat.stop()
                return
            }
            await self.http.configureDualPath(directBaseURL: directURL, tailcatBaseURL: started.localURL, token: token)
            guard self.sessionEpoch == epoch,
                  self.isPaired,
                  !self.isSigningOut,
                  self.hostProfile?.hostId == expectedHostId,
                  self.isForegroundScene else {
                await self.tailcat.stop()
                if self.sessionEpoch == epoch,
                   self.isPaired,
                   !self.isSigningOut,
                   self.hostProfile?.hostId == expectedHostId {
                    await self.http.configureDualPath(directBaseURL: directURL, tailcatBaseURL: nil, token: token)
                }
                return
            }
            await self.mainSSE?.updateCredentials(baseURL: started.localURL, token: token)
            await self.notifSSE?.updateCredentials(baseURL: started.localURL, token: token)
            await onTailcatSSECredentialsUpdatedForTesting?()
            guard self.sessionEpoch == epoch,
                  self.isPaired,
                  !self.isSigningOut,
                  self.hostProfile?.hostId == expectedHostId,
                  self.isForegroundScene else {
                if self.sessionEpoch == epoch,
                   self.isPaired,
                   !self.isSigningOut,
                   self.hostProfile?.hostId == expectedHostId {
                    await self.http.configureDualPath(directBaseURL: directURL, tailcatBaseURL: nil, token: token)
                    await self.mainSSE?.updateCredentials(baseURL: directURL, token: token)
                    await self.notifSSE?.updateCredentials(baseURL: directURL, token: token)
                }
                await self.tailcat.stop()
                return
            }
            await self.mainSSE?.resume(resetSession: true)
            await self.notifSSE?.resume(resetSession: true)
            self.isTailcatActive = true
            self.routeMode = await self.tailcat.routeLabel(hasConfiguredLink: true, preferTailcat: true)
        }
    }

    private func getOrCreateInstallId() -> String {
        let key = "rokbot.install.deviceId"
        if let existing = UserDefaults.standard.string(forKey: key), !existing.isEmpty {
            return existing
        }
        let created = UUID().uuidString
        UserDefaults.standard.set(created, forKey: key)
        return created
    }

    private func clearWebViewCookiesAndStorage() async {
        HTTPCookieStorage.shared.removeCookies(since: .distantPast)
        if let handler = websiteDataCleanupHandler {
            await handler()
            return
        }
#if canImport(WebKit)
        await WKWebsiteDataStore.default().removeData(
            ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(),
            modifiedSince: .distantPast
        )
#endif
    }

    private func resetSessionVolatileCaches() {
        transcriptTailCache.removeAll()
        transcriptCacheEntryRevisions.removeAll()
        tailPrefetchTimestamps.removeAll()
        tailPrefetchInFlight.removeAll()
        lastUserTaskHints.removeAll()
        pendingOptimisticVoiceReceiptsByAgent.removeAll()
        availableAppUpdate = nil
        isAppUpdateDismissed = false
        lastUpdateCheckAt = nil
        lastSyncedHostLocaleKey = nil
        lastMarkReadSentAt.removeAll()
        ChatViewModel.clearSuggestionMemoryCache()
    }

    private func clearMediaAndAttachmentCaches() async {
        mediaDiskCache.clearAll()
        ChatViewModel.clearSuggestionMemoryCache()
        let tempDir = temporaryAttachmentDirectory
        await Task.detached(priority: .utility) {
            _ = TemporaryAttachmentCachePruner.clearAll(in: tempDir)
        }.value
        await mediaCacheCleanupHandler?()
    }

    var transcriptCacheEntryRevisionsForTesting: [String: [String: Int]] { transcriptCacheEntryRevisions }
    var lastSyncedHostLocaleKeyForTesting: String? { lastSyncedHostLocaleKey }

    package func sseStreamStatusForTesting() async -> (mainPaused: Bool?, mainBaseURL: URL?, notifPaused: Bool?, notifBaseURL: URL?) {
        let mainPaused = await mainSSE?.isPausedForTesting
        let mainBaseURL = await mainSSE?.baseURLForTesting
        let notifPaused = await notifSSE?.isPausedForTesting
        let notifBaseURL = await notifSSE?.baseURLForTesting
        return (mainPaused, mainBaseURL, notifPaused, notifBaseURL)
    }

    private func currentDeviceName() -> String {
#if os(iOS)
        return ProcessInfo.processInfo.hostName.isEmpty ? "iPhone" : ProcessInfo.processInfo.hostName
#else
        return Host.current().localizedName ?? "Apple Device"
#endif
    }
}

public enum LibraryUploadLimit {
    public static let maxFileBytes: Int = 20 * 1024 * 1024 // 20 MiB (fits within Host POST /local/files 28 MiB JSON/base64 cap)

    public enum ReadError: LocalizedError, Sendable, Equatable {
        case fileTooLarge(actualBytes: Int64, maxBytes: Int)
        case unreadableFile

        public var errorDescription: String? {
            switch self {
            case .fileTooLarge(_, let maxBytes):
                let mb = maxBytes / (1024 * 1024)
                return L10n.t("文件过大，最大支持 \(mb) MB", "File exceeds the \(mb) MB upload limit")
            case .unreadableFile:
                return L10n.t("无法读取所选文件", "Unable to read the selected file")
            }
        }
    }

    public static func validateFileSize(at url: URL, maxBytes: Int = maxFileBytes) throws -> Int64 {
        let resourceValues = try url.resourceValues(forKeys: [.fileSizeKey])
        if let fileSize = resourceValues.fileSize {
            let size64 = Int64(fileSize)
            if size64 > Int64(maxBytes) {
                throw ReadError.fileTooLarge(actualBytes: size64, maxBytes: maxBytes)
            }
            return size64
        }
        if let attrs = try? FileManager.default.attributesOfItem(atPath: url.path),
           let num = attrs[.size] as? NSNumber {
            let size64 = num.int64Value
            if size64 > Int64(maxBytes) {
                throw ReadError.fileTooLarge(actualBytes: size64, maxBytes: maxBytes)
            }
            return size64
        }
        return 0
    }

    public static func readBoundedFileOffMain(
        at url: URL,
        securityScoped: Bool = false,
        deleteTempFileOnFinish: Bool = false,
        maxBytes: Int = maxFileBytes
    ) async throws -> Data {
        try await Task.detached(priority: .userInitiated) {
            let accessGranted = securityScoped ? url.startAccessingSecurityScopedResource() : false
            defer {
                if accessGranted {
                    url.stopAccessingSecurityScopedResource()
                }
                if deleteTempFileOnFinish {
                    try? FileManager.default.removeItem(at: url)
                }
            }
            _ = try validateFileSize(at: url, maxBytes: maxBytes)
            let data = try Data(contentsOf: url)
            if data.count > maxBytes {
                throw ReadError.fileTooLarge(actualBytes: Int64(data.count), maxBytes: maxBytes)
            }
            return data
        }.value
    }
}
