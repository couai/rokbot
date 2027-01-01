import RokBotCore
import SwiftUI
import UIKit
import WebKit

struct VNCLaunchPayload: Identifiable {
    let id = UUID()
    let url: URL?
    let token: String?
    let interactive: Bool
    let agentId: String?
    let pairedOrigins: [URL]

    init(
        url: URL?,
        token: String?,
        interactive: Bool = false,
        agentId: String? = nil,
        pairedOrigins: [URL] = []
    ) {
        self.url = url
        self.token = token
        self.interactive = interactive
        self.agentId = agentId
        self.pairedOrigins = pairedOrigins
    }

    init(agentId: String, token: String? = nil, interactive: Bool = false) {
        self.url = nil
        self.token = token
        self.interactive = interactive
        self.agentId = agentId
        self.pairedOrigins = []
    }
}

/// Resolves a relative `/vnc/...` path (or full URL) against `baseURL`/`pairedOrigins` without altering
/// `%2F`/`%3F`/`%3D`/`%26` percent encoding, while enforcing origin pinning and VNC query parameters.
func resolveVncURL(
    baseURL: URL?,
    pairedOrigins: [URL]? = nil,
    path: String,
    viewOnly: Bool = true
) -> URL? {
    RokBotHTTPClient.resolveVncURL(
        baseURL: baseURL,
        pairedOrigins: pairedOrigins,
        path: path,
        viewOnly: viewOnly
    )
}

@MainActor
final class VNCLaunchContextCache {
    struct Entry {
        let agentId: String
        let agent: AgentSummary?
        let globalStyle: BotAvatarStyle
        let http: RokBotHTTPClient
        let pairedOrigins: [URL]
    }

    static let shared = VNCLaunchContextCache()
    private let maxEntries = 32
    private var entriesByKey: [String: Entry] = [:]
    private var accessOrder: [String] = []

    func store(url: URL, entry: Entry) {
        let key = Self.cacheKey(for: url)
        entriesByKey[key] = entry
        touchOrder(key)
        while entriesByKey.count > maxEntries, let oldest = accessOrder.first {
            accessOrder.removeFirst()
            entriesByKey.removeValue(forKey: oldest)
        }
    }

    func entry(for url: URL) -> Entry? {
        let key = Self.cacheKey(for: url)
        guard let entry = entriesByKey[key] else { return nil }
        touchOrder(key)
        return entry
    }

    func clearAll() {
        entriesByKey.removeAll()
        accessOrder.removeAll()
    }

    private func touchOrder(_ key: String) {
        accessOrder.removeAll { $0 == key }
        accessOrder.append(key)
    }

    private static func cacheKey(for url: URL) -> String {
        guard var comps = URLComponents(url: url, resolvingAgainstBaseURL: true) else {
            return url.absoluteString
        }
        comps.fragment = nil
        if let items = comps.queryItems {
            let volatileKeys: Set<String> = [
                "ticket", "token", "autoconnect", "reconnect", "resize", "view_only",
            ]
            let filtered = items
                .filter { !volatileKeys.contains($0.name.lowercased()) }
                .sorted { ($0.name, $0.value ?? "") < ($1.name, $1.value ?? "") }
            comps.queryItems = filtered.isEmpty ? nil : filtered
        }
        return comps.url?.absoluteString ?? url.absoluteString
    }
}

/// Ensures the bot's ForeverBox desktop is running (polling briefly if booting) before returning a VNC launch payload.
@MainActor
func ensureRunningVncURL(
    http: RokBotHTTPClient,
    agentId: String,
    interactive: Bool = false,
    ensureAction: (() async -> ForeverBoxStatus?)? = nil
) async -> VNCLaunchPayload? {
    let agentTask = Task { try? await http.getAgent(id: agentId) }
    let settingsTask = Task { try? await http.getHostSettings() }

    var status: ForeverBoxStatus?
    if let ensureAction {
        status = await ensureAction()
    } else {
        status = try? await http.ensureForeverBox(id: agentId)
    }
    guard var current = status else {
        agentTask.cancel()
        settingsTask.cancel()
        return nil
    }

    let startingStates: Set<String> = ["starting", "booting", "initializing"]
    var polls = 0
    while startingStates.contains(current.state.lowercased()), polls < 12 {
        try? await Task.sleep(nanoseconds: 1_500_000_000)
        if Task.isCancelled {
            agentTask.cancel()
            settingsTask.cancel()
            return nil
        }
        guard let next = try? await http.getForeverBoxStatus(id: agentId) else { break }
        current = next
        polls += 1
    }

    let pairedOrigins = await http.currentPairedOrigins()
    let baseURL = await http.currentBaseURL()
    guard current.state.lowercased() == "running",
          let path = current.vncUrl,
          let url = resolveVncURL(baseURL: baseURL, pairedOrigins: pairedOrigins, path: path, viewOnly: !interactive),
          await http.isPairedOriginURL(url) else {
        agentTask.cancel()
        settingsTask.cancel()
        return nil
    }
    let token = await http.currentToken()

    let store = try? PersistenceStore(databaseURL: PersistenceStore.defaultDatabaseURL())
    let storedStyle = await store?.loadGlobalAvatarStyle() ?? .orb
    let hostId = await store?.loadHostProfile()?.hostId
    let storedSnap = if let hostId { await store?.loadHomeSnapshot(hostId: hostId) } else { nil as HomeSnapshot? }
    let storedAgent = storedSnap?.agents.first(where: { $0.id == agentId })

    let fetchedAgent = await agentTask.value
    let fetchedSettings = await settingsTask.value

    VNCLaunchContextCache.shared.store(
        url: url,
        entry: VNCLaunchContextCache.Entry(
            agentId: agentId,
            agent: fetchedAgent ?? storedAgent,
            globalStyle: fetchedSettings?.defaultBotAvatarStyle ?? storedStyle,
            http: http,
            pairedOrigins: pairedOrigins
        )
    )
    return VNCLaunchPayload(
        url: url,
        token: token,
        interactive: interactive,
        agentId: agentId,
        pairedOrigins: pairedOrigins
    )
}

struct VNCWatchClickHalo: Identifiable, Equatable {
    let id = UUID()
    let point: VNCWatchClickPoint?
}

@MainActor
final class VNCWebController: ObservableObject {
    @Published var phase: String = "connecting"
    @Published var remoteWidth: Int = 1280
    @Published var remoteHeight: Int = 800
    @Published var interactive: Bool
    @Published var resizeMode: String = "scale"
    @Published var zoomScale: Double = 1.0
    @Published var pointerMode: String
    @Published var remoteClipboard: String = ""
    @Published var isLoading: Bool = true
    @Published var loadError: String? = nil
    @Published var reloadNonce: Int = 0
    @Published var modifiers = VNCModifierState()
    @Published var watchClickHalo: VNCWatchClickHalo? = nil
    @Published var watchPillPulse: Bool = false
    @Published var holdFrameImage: UIImage? = nil
    @Published var isReconnectingHoldFrame: Bool = false
    @Published var lastCopySelectionToken: Int = 0
    @Published var isFirstPaintReady: Bool = false
    @Published var isTeachRecording: Bool = false

    weak var webView: WKWebView?
    private var syncedOnConnect: Bool = false
    private var lastLiveSnapshot: UIImage? = nil
    private var hasEverConnected: Bool = false
    private var pendingCopySelection: Bool = false
    private static let pointerModeStorageKey = "rokbot.vncPointerMode"

    init(interactive: Bool = false) {
        self.interactive = interactive
        let saved = UserDefaults.standard.string(forKey: Self.pointerModeStorageKey)
        self.pointerMode = (saved == "direct" || saved == "trackpad") ? saved! : "trackpad"
    }

    func triggerReload() {
        loadError = nil
        isLoading = true
        phase = "connecting"
        syncedOnConnect = false
        isReconnectingHoldFrame = false
        holdFrameImage = nil
        reloadNonce += 1
    }

    func resetForTargetSwitch(interactive: Bool) {
        self.interactive = interactive
        self.loadError = nil
        self.isLoading = true
        self.phase = "connecting"
        self.syncedOnConnect = false
        self.hasEverConnected = false
        self.isReconnectingHoldFrame = false
        self.holdFrameImage = nil
        self.lastLiveSnapshot = nil
        self.modifiers.clearAll()
        self.reloadNonce += 1
    }

    func setViewOnly(_ viewOnly: Bool) {
        interactive = !viewOnly
        execCommand(["rokbotVncCmd": "setViewOnly", "value": viewOnly])
        if !viewOnly {
            focus()
        } else {
            modifiers.clearAll()
        }
    }

    func setResizeMode(_ mode: String) {
        resizeMode = mode
        execCommand(["rokbotVncCmd": "setResizeMode", "mode": mode])
    }

    func setPointerMode(_ mode: String) {
        let normalized = mode == "trackpad" ? "trackpad" : "direct"
        pointerMode = normalized
        UserDefaults.standard.set(normalized, forKey: Self.pointerModeStorageKey)
        execCommand(["rokbotVncCmd": "setPointerMode", "mode": normalized])
    }

    func recenter() {
        execCommand(["rokbotVncCmd": "recenter"])
    }

    func setZoom(_ scale: Double) {
        let clamped = max(1.0, min(4.0, (scale * 100.0).rounded() / 100.0))
        zoomScale = clamped
        if clamped <= 1.0 {
            execCommand(["rokbotVncCmd": "resetZoom"])
        } else {
            execCommand(["rokbotVncCmd": "setZoom", "scale": clamped])
        }
    }

    func resetZoom() {
        zoomScale = 1.0
        execCommand(["rokbotVncCmd": "resetZoom"])
    }

    func sendClipboard(_ text: String) {
        execCommand(["rokbotVncCmd": "sendClipboard", "text": text])
    }

    func copySelection() {
        pendingCopySelection = true
        RokBotHaptics.tick()
        execCommand(["rokbotVncCmd": "copySelection"])
    }

    func pasteText(_ text: String) {
        guard !text.isEmpty else { return }
        RokBotHaptics.tick()
        execCommand(["rokbotVncCmd": "pasteText", "text": text])
    }

    func typeText(_ text: String) {
        guard !text.isEmpty else { return }
        if modifiers.hasActiveModifier, text.count == 1 {
            let mods = modifiers
            modifiers.clearAll()
            sendKey(
                key: text,
                code: nil,
                ctrl: mods.ctrl,
                alt: mods.alt,
                shift: false,
                meta: mods.meta
            )
            return
        }
        execCommand(["rokbotVncCmd": "typeText", "text": text])
    }

    func sendStripKey(key: String, code: String) {
        let mods = modifiers
        modifiers.clearAll()
        RokBotHaptics.tick()
        sendKey(
            key: key,
            code: code,
            ctrl: mods.ctrl,
            alt: mods.alt,
            shift: false,
            meta: mods.meta
        )
    }

    func sendKey(
        key: String,
        code: String? = nil,
        ctrl: Bool = false,
        alt: Bool = false,
        shift: Bool = false,
        meta: Bool = false
    ) {
        var payload: [String: Any] = [
            "rokbotVncCmd": "sendKey",
            "key": key,
            "ctrl": ctrl,
            "alt": alt,
            "shift": shift,
            "meta": meta,
        ]
        if let code {
            payload["code"] = code
        }
        execCommand(payload)
    }

    func focus() {
        execCommand(["rokbotVncCmd": "focus"])
    }

    func syncAfterLoad() {
        execCommand(["rokbotVncCmd": "setViewOnly", "value": !interactive])
        execCommand(["rokbotVncCmd": "setResizeMode", "mode": resizeMode])
        execCommand(["rokbotVncCmd": "setPointerMode", "mode": pointerMode])
        if interactive {
            focus()
        }
    }

    func captureLiveSnapshotIfReady() {
        guard let webView, hasEverConnected, !isReconnectingHoldFrame else { return }
        webView.takeSnapshot(with: nil) { [weak self] img, _ in
            guard let img else { return }
            Task { @MainActor [weak self] in
                self?.lastLiveSnapshot = img
            }
        }
    }

    func handleBridgeMessage(_ body: Any) {
        guard let msg = VNCBridgeMessage.parse(body) else { return }

        if let preset = msg.hapticPreset {
            RokBotHaptics.trigger(preset)
        }

        if let newPhase = msg.phase {
            let oldPhase = phase
            phase = newPhase
            if newPhase == "connected" || newPhase == "reconnected" {
                let firstConnect = !hasEverConnected || oldPhase != newPhase
                hasEverConnected = true
                isLoading = false
                loadError = nil
                isReconnectingHoldFrame = false
                holdFrameImage = nil
                if firstConnect && msg.hapticPreset == nil {
                    RokBotHaptics.confirm()
                }
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { [weak self] in
                    self?.probeFivePointFirstPaint()
                    self?.captureLiveSnapshotIfReady()
                }
            } else if newPhase == "reconnecting" || newPhase == "disconnected" {
                if hasEverConnected {
                    enterHoldFrameReconnectState()
                }
            } else if newPhase == "error" || newPhase == "failed" {
                if msg.hapticPreset == nil {
                    RokBotHaptics.reject()
                }
            }
        }

        if msg.holdFrame == true && hasEverConnected {
            enterHoldFrameReconnectState()
        } else if msg.holdFrame == false && (phase == "connected" || phase == "reconnected") {
            isReconnectingHoldFrame = false
            holdFrameImage = nil
        }

        if let w = msg.width, let h = msg.height {
            remoteWidth = w
            remoteHeight = h
        }
        if let z = msg.zoom {
            zoomScale = z
        }
        if let mode = msg.pointerMode, pointerMode != mode {
            pointerMode = mode
            UserDefaults.standard.set(mode, forKey: Self.pointerModeStorageKey)
        }
        if let remoteClip = msg.remoteClipboard {
            let changed = remoteClip != remoteClipboard
            remoteClipboard = remoteClip
            if (pendingCopySelection || msg.clipboardCopied) && !remoteClip.isEmpty {
                pendingCopySelection = false
                UIPasteboard.general.string = remoteClip
                lastCopySelectionToken += 1
                if msg.hapticPreset == nil {
                    RokBotHaptics.confirm()
                }
            } else if changed && msg.clipboardCopied && msg.hapticPreset == nil {
                RokBotHaptics.confirm()
            }
        }
        if msg.isWatchClick {
            if msg.hapticPreset == nil {
                RokBotHaptics.tick()
            }
            let halo = VNCWatchClickHalo(point: msg.watchClickPoint)
            watchClickHalo = halo
            watchPillPulse = true
            Task { [weak self] in
                try? await Task.sleep(nanoseconds: 650_000_000)
                guard let self else { return }
                if self.watchClickHalo?.id == halo.id {
                    self.watchClickHalo = nil
                }
                self.watchPillPulse = false
            }
        }
        if (phase == "connected" || phase == "reconnected") && !syncedOnConnect {
            syncedOnConnect = true
            if msg.viewOnly != !interactive {
                syncAfterLoad()
            }
        }
    }

    private func enterHoldFrameReconnectState() {
        isReconnectingHoldFrame = true
        if let cached = lastLiveSnapshot {
            holdFrameImage = cached
        }
        webView?.takeSnapshot(with: nil) { [weak self] img, _ in
            guard let img else { return }
            Task { @MainActor [weak self] in
                guard let self, self.isReconnectingHoldFrame else { return }
                self.lastLiveSnapshot = img
                self.holdFrameImage = img
            }
        }
    }

    func probeFivePointFirstPaint() {
        let js = """
        (function(){
          var c = document.querySelector('canvas');
          if (!c || !c.width || !c.height) return false;
          var ctx = c.getContext('2d');
          if (!ctx) return true;
          var pts = [[0.5,0.5],[0.2,0.25],[0.8,0.25],[0.2,0.75],[0.8,0.75]];
          var sigs = [];
          for (var i = 0; i < pts.length; i++) {
            var px = ctx.getImageData(Math.floor(c.width*pts[i][0]), Math.floor(c.height*pts[i][1]), 1, 1).data;
            sigs.push(px[0]+','+px[1]+','+px[2]+','+px[3]);
          }
          return new Set(sigs).size > 1;
        })();
        """
        webView?.evaluateJavaScript(js) { [weak self] res, _ in
            if let ok = res as? Bool, ok {
                Task { @MainActor [weak self] in
                    self?.isFirstPaintReady = true
                }
            }
        }
    }

    func toggleTeachRecording() {
        isTeachRecording.toggle()
        execCommand(["rokbotVncCmd": "setTeachRecording", "enabled": isTeachRecording])
    }

    private func execCommand(_ payload: [String: Any]) {
        guard let webView,
              let data = try? JSONSerialization.data(withJSONObject: payload, options: []),
              let json = String(data: data, encoding: .utf8) else {
            return
        }
        let safeJson = json
            .replacingOccurrences(of: "\u{2028}", with: "\\u2028")
            .replacingOccurrences(of: "\u{2029}", with: "\\u2029")
        webView.evaluateJavaScript("window.__rokbotVncExec && window.__rokbotVncExec(\(safeJson));", completionHandler: nil)
    }
}

private enum VNCWakingPhase: Equatable {
    case idle
    case waking(state: String)
    case ready
    case failed(message: String)
}

private enum VNCPasteTarget {
    case clipboardOnly
    case pasteAtCursor
}

struct VNCWebViewSheet: View {
    let title: String
    let initialInteractive: Bool
    let explicitAgentId: String?
    var onHandBack: ((String) -> Void)? = nil

    @Environment(\.dismiss) private var dismiss
    @StateObject private var controller: VNCWebController
    @State private var activeURL: URL?
    @State private var activeToken: String?
    @State private var wakingPhase: VNCWakingPhase = .idle
    @State private var wakingNonce: Int = 0
    @State private var isRecovering: Bool = false
    @State private var showHelpSheet = false
    @State private var showPastePrompt = false
    @State private var pastePromptTarget: VNCPasteTarget = .clipboardOnly
    @State private var manualPasteText: String = ""
    @State private var keyboardActive = false
    @State private var feedbackToast: String? = nil
    @State private var resolvedAgentId: String?
    @State private var resolvedAgent: AgentSummary?
    @State private var resolvedGlobalStyle: BotAvatarStyle
    @State private var resolvedHTTP: RokBotHTTPClient?
    @State private var pairedOrigins: [URL]
    @State private var switcherBots: [AgentSummary] = []

    init(
        title: String,
        vncURL: URL,
        token: String?,
        interactive: Bool = false,
        agentId: String? = nil,
        pairedOrigins: [URL] = [],
        onHandBack: (() -> Void)? = nil
    ) {
        self.title = title
        self.initialInteractive = interactive
        self.explicitAgentId = agentId
        self.onHandBack = onHandBack.map { cb in { _ in cb() } }
        let cached = VNCLaunchContextCache.shared.entry(for: vncURL)
        _controller = StateObject(wrappedValue: VNCWebController(interactive: interactive))
        _activeURL = State(initialValue: vncURL)
        _activeToken = State(initialValue: token)
        _wakingPhase = State(initialValue: .ready)
        _resolvedAgentId = State(initialValue: agentId ?? cached?.agentId)
        _resolvedAgent = State(initialValue: cached?.agent)
        _resolvedGlobalStyle = State(initialValue: cached?.globalStyle ?? .orb)
        _resolvedHTTP = State(initialValue: cached?.http)
        _pairedOrigins = State(initialValue: !pairedOrigins.isEmpty ? pairedOrigins : (cached?.pairedOrigins ?? []))
    }

    init(
        title: String,
        payload: VNCLaunchPayload,
        http: RokBotHTTPClient,
        availableBots: [AgentSummary] = [],
        onHandBack: ((String) -> Void)? = nil
    ) {
        self.title = title
        self.initialInteractive = payload.interactive
        self.explicitAgentId = payload.agentId
        self.onHandBack = onHandBack
        let cached = payload.url.flatMap { VNCLaunchContextCache.shared.entry(for: $0) }
        _controller = StateObject(wrappedValue: VNCWebController(interactive: payload.interactive))
        _activeURL = State(initialValue: payload.url)
        _activeToken = State(initialValue: payload.token)
        _wakingPhase = State(initialValue: payload.url != nil ? .ready : .waking(state: "starting"))
        _resolvedAgentId = State(initialValue: payload.agentId ?? cached?.agentId)
        _resolvedAgent = State(initialValue: cached?.agent ?? availableBots.first(where: { $0.id == payload.agentId }))
        _resolvedGlobalStyle = State(initialValue: cached?.globalStyle ?? .orb)
        _resolvedHTTP = State(initialValue: http)
        _pairedOrigins = State(initialValue: !payload.pairedOrigins.isEmpty ? payload.pairedOrigins : (cached?.pairedOrigins ?? []))
        _switcherBots = State(initialValue: availableBots.filter { !$0.isGroup && !$0.isHiddenFromSidebar })
    }

    private var displayBotName: String {
        if let name = resolvedAgent?.name.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty {
            return name
        }
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty || trimmed == "noVNC" {
            return L10n.t("云电脑", "Cloud Computer")
        }
        return trimmed
    }

    private var hasActiveHandoff: Bool {
        initialInteractive && onHandBack != nil
    }

    private var isLive: Bool {
        activeURL != nil && controller.loadError == nil && !controller.isLoading && !controller.isReconnectingHoldFrame
    }

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()

            if let vncURL = activeURL, (!pairedOrigins.isEmpty || resolvedHTTP == nil) {
                VNCWebRepresentable(
                    url: vncURL,
                    bearerToken: activeToken,
                    pairedOrigins: pairedOrigins,
                    controller: controller
                )
                .ignoresSafeArea()
            } else {
                BoxScreensaver(
                    botName: displayBotName,
                    agent: resolvedAgent,
                    agentId: resolvedAgentId,
                    globalStyle: resolvedGlobalStyle,
                    http: resolvedHTTP,
                    wakingPhase: wakingPhase,
                    isRecovering: isRecovering,
                    onRetry: {
                        RokBotHaptics.tick()
                        wakingPhase = .waking(state: "starting")
                        wakingNonce += 1
                    },
                    onRecover: {
                        RokBotHaptics.heavyClick()
                        Task { await recoverDesktopBox() }
                    }
                )
            }

            // Hidden UIKeyInput bridge for native soft keyboard typing without obstructing the canvas
            RemoteKeyInputBridge(
                isActive: keyboardActive && controller.interactive,
                onInsertText: { text in
                    let mods = controller.modifiers
                    if text == "\n" {
                        controller.modifiers.clearAll()
                        controller.sendKey(key: "Enter", code: "Enter", ctrl: mods.ctrl, alt: mods.alt, meta: mods.meta)
                    } else {
                        controller.typeText(text)
                    }
                },
                onBackspace: {
                    let mods = controller.modifiers
                    controller.modifiers.clearAll()
                    controller.sendKey(key: "Backspace", code: "Backspace", ctrl: mods.ctrl, alt: mods.alt, meta: mods.meta)
                }
            )
            .frame(width: 1, height: 1)
            .opacity(0.01)
            .allowsHitTesting(false)

            // Tap ripple halo when tapping the canvas in Watch-only mode
            if let halo = controller.watchClickHalo {
                VNCWatchClickHaloOverlay(point: halo.point)
                    .id(halo.id)
                    .ignoresSafeArea()
                    .allowsHitTesting(false)
            }

            // Frozen holdFrame reconnect overlay when stream drops mid-session
            if activeURL != nil && controller.isReconnectingHoldFrame && controller.loadError == nil {
                holdFrameReconnectOverlay
            }

            // Center Loading / Unreachable state when URL is loaded
            if activeURL != nil && controller.isLoading && controller.loadError == nil && !controller.isReconnectingHoldFrame {
                VStack(spacing: 12) {
                    ProgressView()
                        .tint(.white)
                    Text(L10n.t("正在连接桌面…", "Connecting desktop…"))
                        .font(.system(size: 14))
                        .foregroundStyle(Color.white.opacity(0.75))
                }
                .allowsHitTesting(false)
            } else if activeURL != nil && controller.loadError != nil {
                VStack(spacing: 14) {
                    Text(L10n.t("无法连接 \(displayBotName) 的屏幕", "Can't reach \(displayBotName)'s screen"))
                        .font(.system(size: 15))
                        .foregroundStyle(Color.white.opacity(0.9))
                        .multilineTextAlignment(.center)
                    HStack(spacing: 12) {
                        Button {
                            RokBotHaptics.tick()
                            controller.triggerReload()
                        } label: {
                            Text(L10n.t("重试", "Retry"))
                                .font(.system(size: 14, weight: .semibold))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 22)
                                .padding(.vertical, 9)
                                .background(Color.white.opacity(0.15))
                                .clipShape(Capsule())
                                .overlay(Capsule().stroke(Color.white.opacity(0.22), lineWidth: 0.75))
                        }
                        .buttonStyle(.plain)

                        if resolvedAgentId != nil && resolvedHTTP != nil {
                            Button {
                                RokBotHaptics.heavyClick()
                                Task { await recoverDesktopBox() }
                            } label: {
                                Text(L10n.t("恢复桌面", "Recover"))
                                    .font(.system(size: 14, weight: .semibold))
                                    .foregroundStyle(.white)
                                    .padding(.horizontal, 20)
                                    .padding(.vertical, 9)
                                    .background(Color.orange.opacity(0.28))
                                    .clipShape(Capsule())
                                    .overlay(Capsule().stroke(Color.orange.opacity(0.55), lineWidth: 0.75))
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
                .padding(.horizontal, 28)
            }

            // Minimal Floating SandHeader + Bottom Key Strip + DesktopActionBar
            VStack(spacing: 0) {
                sandHeader

                Spacer()

                if let feedbackToast {
                    Text(feedbackToast)
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 7)
                        .background(Color(white: 0.16, opacity: 0.92))
                        .clipShape(Capsule())
                        .padding(.bottom, 10)
                        .transition(.opacity)
                }

                if activeURL != nil && controller.loadError == nil {
                    if controller.interactive && keyboardActive {
                        vncKeyStrip
                            .transition(.move(edge: .bottom).combined(with: .opacity))
                    }
                    desktopActionBar
                }
            }
            .animation(.spring(response: 0.28, dampingFraction: 0.85), value: keyboardActive)
        }
        .preferredColorScheme(.dark)
        .task(id: "\(resolvedAgentId ?? "")-\(wakingNonce)") {
            await refreshAvatarContext()
            if activeURL == nil {
                await runWakingFlow()
            }
        }
        .onChange(of: controller.lastCopySelectionToken) { _, _ in
            showToast(L10n.t("已复制选中内容到手机", "Copied selection to phone"))
        }
        .sheet(isPresented: $showHelpSheet) {
            usingComputerHelpSheet
        }
        .alert(
            pastePromptTarget == .pasteAtCursor ? L10n.t("粘贴到光标处", "Paste at cursor") : L10n.t("从手机粘贴", "Paste from phone"),
            isPresented: $showPastePrompt
        ) {
            TextField(L10n.t("输入或粘贴文本", "Type or paste text"), text: $manualPasteText)
            Button(L10n.t("粘贴", "Paste")) {
                if !manualPasteText.isEmpty {
                    if pastePromptTarget == .pasteAtCursor {
                        controller.pasteText(manualPasteText)
                    } else {
                        controller.sendClipboard(manualPasteText)
                    }
                    showToast(L10n.t("已粘贴到云电脑", "Pasted to computer"))
                }
                manualPasteText = ""
            }
            Button(L10n.t("取消", "Cancel"), role: .cancel) {
                manualPasteText = ""
            }
        }
    }

    private var holdFrameReconnectOverlay: some View {
        ZStack {
            if let img = controller.holdFrameImage {
                Image(uiImage: img)
                    .resizable()
                    .scaledToFill()
                    .ignoresSafeArea()
                    .blur(radius: 3)
                    .overlay(Color.black.opacity(0.45).ignoresSafeArea())
            } else {
                Color.black.opacity(0.62).ignoresSafeArea()
            }

            HStack(spacing: 10) {
                ProgressView()
                    .scaleEffect(0.85)
                    .tint(.white)
                Text(L10n.t("正在重连桌面…", "Reconnecting desktop…"))
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(.white)
                Button {
                    RokBotHaptics.tick()
                    controller.triggerReload()
                } label: {
                    Text(L10n.t("重试", "Retry"))
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 11)
                        .padding(.vertical, 5)
                        .background(Color.white.opacity(0.18))
                        .clipShape(Capsule())
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .background(Color(white: 0.14, opacity: 0.90))
            .clipShape(Capsule())
            .overlay(Capsule().stroke(Color.white.opacity(0.22), lineWidth: 0.8))
            .shadow(color: .black.opacity(0.45), radius: 12, y: 4)
        }
        .transition(.opacity)
    }

    private var sandHeader: some View {
        HStack(spacing: 12) {
            Button {
                keyboardActive = false
                dismiss()
            } label: {
                Image(systemName: "chevron.left")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(.white)
                    .frame(width: 38, height: 38)
                    .background(Color.white.opacity(0.15))
                    .clipShape(Circle())
                    .overlay(Circle().stroke(Color.white.opacity(0.18), lineWidth: 0.75))
            }
            .buttonStyle(.plain)
            .accessibilityLabel(L10n.t("返回", "Back"))

            if switcherBots.count > 1 && resolvedHTTP != nil {
                Menu {
                    ForEach(switcherBots) { bot in
                        let isCurrent = bot.id == resolvedAgentId
                        Button {
                            guard !isCurrent else { return }
                            RokBotHaptics.tick()
                            switchToBotComputer(bot)
                        } label: {
                            HStack {
                                Text(bot.name)
                                if isCurrent {
                                    Image(systemName: "checkmark")
                                }
                            }
                        }
                    }
                } label: {
                    HStack(spacing: 8) {
                        headerAvatar
                        Text(displayBotName)
                            .font(.system(size: 16, weight: .semibold))
                            .foregroundStyle(.white)
                            .lineLimit(1)
                        Image(systemName: "chevron.down")
                            .font(.system(size: 11.5, weight: .bold))
                            .foregroundStyle(.white.opacity(0.75))
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(Color.white.opacity(0.12))
                    .clipShape(Capsule())
                    .overlay(Capsule().stroke(Color.white.opacity(0.16), lineWidth: 0.75))
                }
                .accessibilityLabel(L10n.t("切换 Bot 云电脑", "Switch Bot computer"))
            } else {
                HStack(spacing: 9) {
                    headerAvatar
                    Text(displayBotName)
                        .font(.system(size: 16, weight: .semibold))
                        .foregroundStyle(.white)
                        .lineLimit(1)
                }
            }

            Spacer(minLength: 8)

            // Right: [?] only in Watch/Loading/Error; [⋯] + [?] in Control mode
            HStack(spacing: 10) {
                if isLive && controller.interactive {
                    Menu {
                        Button {
                            let next = controller.pointerMode == "trackpad" ? "direct" : "trackpad"
                            controller.setPointerMode(next)
                        } label: {
                            Label(
                                controller.pointerMode == "trackpad"
                                    ? L10n.t("关闭触控板模式", "Trackpad mode: On")
                                    : L10n.t("开启触控板模式", "Trackpad mode: Off"),
                                systemImage: controller.pointerMode == "trackpad"
                                    ? "checkmark.circle.fill"
                                    : "rectangle.and.hand.point.up.left"
                            )
                        }

                        if controller.pointerMode == "trackpad" {
                            Button {
                                controller.recenter()
                                showToast(L10n.t("指针已回中", "Pointer recentered"))
                            } label: {
                                Label(L10n.t("指针回中", "Recenter pointer"), systemImage: "scope")
                            }
                        }

                        if controller.zoomScale > 1.05 {
                            Button {
                                controller.resetZoom()
                            } label: {
                                Label(
                                    L10n.t("重置缩放 (\(Int((controller.zoomScale * 100).rounded()))%)", "Reset zoom (\(Int((controller.zoomScale * 100).rounded()))%)"),
                                    systemImage: "arrow.counterclockwise"
                                )
                            }
                        }

                        Divider()

                        Button {
                            RokBotHaptics.tick()
                            controller.toggleTeachRecording()
                            showToast(
                                controller.isTeachRecording
                                    ? L10n.t("已开启示教录制", "Teach recording started")
                                    : L10n.t("已停止示教录制", "Teach recording stopped")
                            )
                        } label: {
                            Label(
                                controller.isTeachRecording
                                    ? L10n.t("停止示教录制", "Stop teach recording")
                                    : L10n.t("开启示教录制", "Start teach recording"),
                                systemImage: controller.isTeachRecording ? "record.circle.fill" : "record.circle"
                            )
                        }
                    } label: {
                        Image(systemName: "ellipsis")
                            .font(.system(size: 15, weight: .bold))
                            .foregroundStyle(.white)
                            .frame(width: 38, height: 38)
                            .background(controller.isTeachRecording ? Color.red.opacity(0.65) : Color.white.opacity(0.15))
                            .clipShape(Circle())
                            .overlay(Circle().stroke(Color.white.opacity(0.18), lineWidth: 0.75))
                    }
                    .accessibilityLabel(L10n.t("电脑操作", "Computer actions"))
                }

                Button {
                    showHelpSheet = true
                } label: {
                    Image(systemName: "questionmark")
                        .font(.system(size: 15, weight: .bold))
                        .foregroundStyle(.white)
                        .frame(width: 38, height: 38)
                        .background(Color.white.opacity(0.15))
                        .clipShape(Circle())
                        .overlay(Circle().stroke(Color.white.opacity(0.18), lineWidth: 0.75))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(L10n.t("使用电脑说明", "How to use the computer"))
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 10)
        .padding(.bottom, 8)
    }

    private var vncKeyStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 7) {
                stripActionKey("Esc") {
                    controller.sendStripKey(key: "Escape", code: "Escape")
                }
                stripActionKey("Tab") {
                    controller.sendStripKey(key: "Tab", code: "Tab")
                }

                stripModifierKey("Ctrl", active: controller.modifiers.ctrl) {
                    RokBotHaptics.tick()
                    controller.modifiers.ctrl.toggle()
                }
                stripModifierKey("Alt", active: controller.modifiers.alt) {
                    RokBotHaptics.tick()
                    controller.modifiers.alt.toggle()
                }
                stripModifierKey("Cmd", active: controller.modifiers.meta) {
                    RokBotHaptics.tick()
                    controller.modifiers.meta.toggle()
                }

                stripActionKey("←", accessibility: "Arrow Left") {
                    controller.sendStripKey(key: "ArrowLeft", code: "ArrowLeft")
                }
                stripActionKey("↑", accessibility: "Arrow Up") {
                    controller.sendStripKey(key: "ArrowUp", code: "ArrowUp")
                }
                stripActionKey("↓", accessibility: "Arrow Down") {
                    controller.sendStripKey(key: "ArrowDown", code: "ArrowDown")
                }
                stripActionKey("→", accessibility: "Arrow Right") {
                    controller.sendStripKey(key: "ArrowRight", code: "ArrowRight")
                }
                stripActionKey("Del", accessibility: "Delete") {
                    controller.sendStripKey(key: "Delete", code: "Delete")
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 6)
        }
        .background(Color.black.opacity(0.35))
    }

    private func stripActionKey(_ label: String, accessibility: String? = nil, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(label)
                .font(.system(size: 12.5, weight: .semibold, design: .monospaced))
                .foregroundStyle(.white)
                .padding(.horizontal, 12)
                .frame(height: 32)
                .background(Color(white: 0.18, opacity: 0.94))
                .clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).stroke(Color.white.opacity(0.22), lineWidth: 0.75))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(accessibility ?? label)
    }

    private func stripModifierKey(_ label: String, active: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(label)
                .font(.system(size: 12.5, weight: .semibold, design: .monospaced))
                .foregroundStyle(active ? Color.black : .white)
                .padding(.horizontal, 12)
                .frame(height: 32)
                .background(active ? Color.white : Color(white: 0.18, opacity: 0.94))
                .clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).stroke(active ? Color.white : Color.white.opacity(0.22), lineWidth: 0.75))
        }
        .buttonStyle(.plain)
    }

    private var desktopActionBar: some View {
        HStack(spacing: 10) {
            Button {
                RokBotHaptics.tick()
                controller.resetZoom()
                showToast(L10n.t("已重置为适配大小 (100%)", "Fit / 100% zoom"))
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "arrow.up.left.and.arrow.down.right")
                        .font(.system(size: 11.5, weight: .semibold))
                    Text(
                        controller.zoomScale > 1.05
                            ? "\(Int((controller.zoomScale * 100).rounded()))% · \(L10n.t("适配", "Fit"))"
                            : L10n.t("适配 / 100%", "Fit / 100%")
                    )
                    .font(.system(size: 12.5, weight: .semibold))
                    .monospacedDigit()
                }
                .foregroundStyle(.white)
                .padding(.horizontal, 12)
                .frame(height: 38)
                .background(Color(white: 0.16, opacity: 0.92))
                .clipShape(Capsule())
                .overlay(Capsule().stroke(Color.white.opacity(0.22), lineWidth: 0.75))
            }
            .buttonStyle(.plain)
            .accessibilityLabel(L10n.t("适配 / 100% 缩放", "Fit / 100%"))

            if !controller.interactive {
                Button {
                    RokBotHaptics.tick()
                    controller.setViewOnly(false)
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "eye")
                            .font(.system(size: 13, weight: .semibold))
                        Text(L10n.t("仅观看 · 取得控制权", "Watch only · Take control"))
                            .font(.system(size: 13.5, weight: .semibold))
                    }
                    .foregroundStyle(.white)
                    .padding(.horizontal, 16)
                    .frame(height: 38)
                    .background(controller.watchPillPulse ? Color.white.opacity(0.92) : Color(white: 0.16, opacity: 0.92))
                    .foregroundStyle(controller.watchPillPulse ? Color.black : Color.white)
                    .clipShape(Capsule())
                    .overlay(
                        Capsule().stroke(
                            controller.watchPillPulse ? Color.white : Color.white.opacity(0.22),
                            lineWidth: controller.watchPillPulse ? 1.5 : 0.75
                        )
                    )
                    .scaleEffect(controller.watchPillPulse ? 1.05 : 1.0)
                    .animation(.spring(response: 0.25, dampingFraction: 0.7), value: controller.watchPillPulse)
                }
                .buttonStyle(.plain)
            } else {
                Menu {
                    Button {
                        controller.copySelection()
                    } label: {
                        Label(L10n.t("复制选中内容 (Ctrl+C)", "Copy selection (Ctrl+C)"), systemImage: "selection.pin.in.out")
                    }

                    Button {
                        let text = UIPasteboard.general.string ?? ""
                        if text.isEmpty {
                            manualPasteText = ""
                            pastePromptTarget = .pasteAtCursor
                            showPastePrompt = true
                        } else {
                            controller.pasteText(text)
                            showToast(L10n.t("已粘贴到云电脑", "Pasted to computer"))
                        }
                    } label: {
                        Label(L10n.t("粘贴到光标处 (Ctrl+V)", "Paste at cursor (Ctrl+V)"), systemImage: "doc.on.clipboard.fill")
                    }

                    Divider()

                    Button {
                        if controller.remoteClipboard.isEmpty {
                            showToast(L10n.t("云电脑剪贴板为空", "Remote clipboard is empty"))
                        } else {
                            UIPasteboard.general.string = controller.remoteClipboard
                            RokBotHaptics.confirm()
                            showToast(L10n.t("已复制到手机", "Copied to phone"))
                        }
                    } label: {
                        Label(L10n.t("同步云剪贴板到手机", "Copy remote clipboard"), systemImage: "doc.on.doc")
                    }

                    Button {
                        let text = UIPasteboard.general.string ?? ""
                        if text.isEmpty {
                            manualPasteText = ""
                            pastePromptTarget = .clipboardOnly
                            showPastePrompt = true
                        } else {
                            controller.sendClipboard(text)
                            showToast(L10n.t("已同步到云电脑剪贴板", "Synced to remote clipboard"))
                        }
                    } label: {
                        Label(L10n.t("同步手机剪贴板", "Sync phone clipboard"), systemImage: "doc.on.clipboard")
                    }
                } label: {
                    Image(systemName: "doc.on.clipboard")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 14)
                        .frame(height: 38)
                        .background(Color(white: 0.16, opacity: 0.92))
                        .clipShape(Capsule())
                        .overlay(Capsule().stroke(Color.white.opacity(0.20), lineWidth: 0.75))
                }
                .accessibilityLabel(L10n.t("剪贴板", "Clipboard"))

                Button {
                    keyboardActive = false
                    if hasActiveHandoff {
                        controller.setViewOnly(true)
                        if let aid = resolvedAgentId ?? explicitAgentId {
                            onHandBack?(aid)
                        }
                        dismiss()
                    } else {
                        controller.setViewOnly(true)
                    }
                } label: {
                    Text(hasActiveHandoff ? L10n.t("我完成了", "I'm done") : L10n.t("停止", "Stop"))
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundStyle(hasActiveHandoff ? Color(red: 0x14 / 255.0, green: 0x14 / 255.0, blue: 0x14 / 255.0) : .white)
                        .padding(.horizontal, 16)
                        .frame(height: 38)
                        .background(hasActiveHandoff ? Color.white : Color(white: 0.16, opacity: 0.92))
                        .clipShape(Capsule())
                        .overlay(Capsule().stroke(hasActiveHandoff ? Color.white : Color.white.opacity(0.20), lineWidth: 0.75))
                }
                .buttonStyle(.plain)

                Button {
                    RokBotHaptics.tick()
                    keyboardActive.toggle()
                } label: {
                    Image(systemName: "keyboard")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(keyboardActive ? Color.black : Color.white)
                        .padding(.horizontal, 14)
                        .frame(height: 38)
                        .background(keyboardActive ? Color.white : Color(white: 0.16, opacity: 0.92))
                        .clipShape(Capsule())
                        .overlay(Capsule().stroke(keyboardActive ? Color.white : Color.white.opacity(0.20), lineWidth: 0.75))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(L10n.t("键盘", "Keyboard"))
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.top, 14)
        .padding(.bottom, 12)
        .background(
            LinearGradient(
                colors: [Color.black.opacity(0.52), Color.black.opacity(0.0)],
                startPoint: .bottom,
                endPoint: .top
            )
            .ignoresSafeArea(edges: .bottom)
        )
    }

    @ViewBuilder
    private var headerAvatar: some View {
        if let agent = resolvedAgent {
            AgentAvatarView(
                agent: agent,
                size: 26,
                globalStyle: resolvedGlobalStyle,
                http: resolvedHTTP
            )
        } else {
            let aid = resolvedAgentId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let fallbackSeed = aid.isEmpty ? "" : aid
            let fallbackAccent = (aid.isEmpty || aid == "main") ? "#1084FE" : nil
            RokBotLivingAvatar(
                style: resolvedGlobalStyle,
                seed: fallbackSeed,
                name: displayBotName,
                shape: "blob",
                accentHex: fallbackAccent,
                size: 26,
                isActive: true
            )
        }
    }

    private func switchToBotComputer(_ bot: AgentSummary) {
        keyboardActive = false
        resolvedAgentId = bot.id
        resolvedAgent = bot
        activeURL = nil
        wakingPhase = .waking(state: "starting")
        controller.resetForTargetSwitch(interactive: initialInteractive)
        wakingNonce += 1
    }

    @MainActor
    private func runWakingFlow() async {
        guard let http = resolvedHTTP, let aid = resolvedAgentId, !aid.isEmpty else {
            wakingPhase = .failed(message: L10n.t("缺少云电脑实例信息", "Missing computer info"))
            return
        }

        wakingPhase = .waking(state: "starting")
        guard let initialStatus = try? await http.ensureForeverBox(id: aid) else {
            wakingPhase = .failed(message: L10n.t("无法唤醒 \(displayBotName) 的云电脑", "Failed to wake \(displayBotName)'s computer"))
            return
        }
        var current = initialStatus
        wakingPhase = .waking(state: current.state)

        let startingStates: Set<String> = ["starting", "booting", "initializing", "stopped"]
        var polls = 0
        while startingStates.contains(current.state.lowercased()), polls < 12 {
            try? await Task.sleep(nanoseconds: 1_500_000_000)
            guard !Task.isCancelled else { return }
            guard let next = try? await http.getForeverBoxStatus(id: aid) else { break }
            current = next
            wakingPhase = .waking(state: current.state)
            polls += 1
        }

        guard !Task.isCancelled else { return }
        let currentOrigins = await http.currentPairedOrigins()
        let baseURL = await http.currentBaseURL()
        if current.state.lowercased() == "running",
           let path = current.vncUrl,
           let url = resolveVncURL(baseURL: baseURL, pairedOrigins: currentOrigins, path: path, viewOnly: !controller.interactive),
           await http.isPairedOriginURL(url) {
            let token = await http.currentToken()
            VNCLaunchContextCache.shared.store(
                url: url,
                entry: VNCLaunchContextCache.Entry(
                    agentId: aid,
                    agent: resolvedAgent,
                    globalStyle: resolvedGlobalStyle,
                    http: http,
                    pairedOrigins: currentOrigins
                )
            )
            pairedOrigins = currentOrigins
            activeToken = token
            activeURL = url
            wakingPhase = .ready
        } else {
            RokBotHaptics.reject()
            wakingPhase = .failed(message: L10n.t("云电脑暂未就绪 (\(current.state))", "Computer not ready (\(current.state))"))
        }
    }

    @MainActor
    private func recoverDesktopBox() async {
        guard !isRecovering, let http = resolvedHTTP, let aid = resolvedAgentId, !aid.isEmpty else { return }
        isRecovering = true
        activeURL = nil
        wakingPhase = .waking(state: "recovering")
        defer { isRecovering = false }

        _ = try? await http.recoverForeverBox(id: aid)
        wakingNonce += 1
    }

    @MainActor
    private func refreshAvatarContext() async {
        if let vncURL = activeURL, let cached = VNCLaunchContextCache.shared.entry(for: vncURL) {
            if resolvedAgentId == nil { resolvedAgentId = cached.agentId }
            if resolvedAgent == nil { resolvedAgent = cached.agent }
            if resolvedHTTP == nil { resolvedHTTP = cached.http }
            resolvedGlobalStyle = cached.globalStyle
        }

        if let store = try? PersistenceStore(databaseURL: PersistenceStore.defaultDatabaseURL()) {
            resolvedGlobalStyle = await store.loadGlobalAvatarStyle()
            if let hostId = await store.loadHostProfile()?.hostId,
               let snap = await store.loadHomeSnapshot(hostId: hostId) {
                if switcherBots.isEmpty {
                    switcherBots = snap.agents.filter { !$0.isGroup && !$0.isHiddenFromSidebar }
                }
                if resolvedAgent == nil {
                    let matched: AgentSummary?
                    if let aid = resolvedAgentId, !aid.isEmpty {
                        matched = snap.agents.first(where: { $0.id == aid })
                    } else {
                        let trimmedTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
                        if !trimmedTitle.isEmpty && trimmedTitle != "noVNC" {
                            matched = snap.agents.first(where: { $0.name == trimmedTitle })
                        } else {
                            matched = nil
                        }
                    }
                    if let matched {
                        resolvedAgent = matched
                        if resolvedAgentId == nil { resolvedAgentId = matched.id }
                    }
                }
            }
        }

        if let http = resolvedHTTP {
            pairedOrigins = await http.currentPairedOrigins()
            let targetAgentId = resolvedAgentId
            async let settingsTask = try? http.getHostSettings()
            async let agentsListTask = try? http.listAgents()
            if let settings = await settingsTask {
                resolvedGlobalStyle = settings.defaultBotAvatarStyle
            }
            if let list = await agentsListTask {
                let visible = list.filter { !$0.isGroup && !$0.isHiddenFromSidebar }
                if !visible.isEmpty {
                    switcherBots = visible
                }
                if let aid = targetAgentId, let fresh = visible.first(where: { $0.id == aid }) ?? list.first(where: { $0.id == aid }) {
                    resolvedAgent = fresh
                }
            }
        }
    }

    private func showToast(_ message: String) {
        withAnimation(.easeInOut(duration: 0.18)) {
            feedbackToast = message
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.8) {
            withAnimation(.easeInOut(duration: 0.18)) {
                if feedbackToast == message {
                    feedbackToast = nil
                }
            }
        }
    }

    private var usingComputerHelpSheet: some View {
        NavigationStack {
            List {
                Section(L10n.t("操作方式", "Moving around")) {
                    helpRow(
                        icon: "eye",
                        title: L10n.t("接管控制", "Take control"),
                        detail: L10n.t("默认处于观看模式，点击底部「取得控制权」即可点击与输入；Bot 请求协助时将自动进入控制模式。",
                                       "You start out watching. Tap Take control in the bottom bar to click and type. When the Bot asks for help, you start in control.")
                    )
                    helpRow(
                        icon: "arrow.up.arrow.down",
                        title: L10n.t("滚动", "Scroll"),
                        detail: L10n.t("双指滑动即可滚动。", "Drag with two fingers.")
                    )
                    helpRow(
                        icon: "cursorarrow.click",
                        title: L10n.t("点击与拖拽", "Click and drag"),
                        detail: L10n.t("轻点即可点击所指位置，单指拖动即可拖拽。", "Tap to click where you tapped. One finger drags.")
                    )
                    helpRow(
                        icon: "list.bullet",
                        title: L10n.t("右键点击", "Right-click"),
                        detail: L10n.t("双指轻点，或长按触发右键。", "Tap with two fingers, or press and hold.")
                    )
                    helpRow(
                        icon: "plus.magnifyingglass",
                        title: L10n.t("双指缩放", "Zoom in"),
                        detail: L10n.t("双指捏合放大画面；放大后双指滑动变为平移画布。",
                                       "Pinch to zoom. Zoomed in, two fingers pan instead of scrolling.")
                    )
                }

                Section(L10n.t("输入与剪贴板", "Typing and the clipboard")) {
                    helpRow(
                        icon: "keyboard",
                        title: L10n.t("键盘", "Keyboard"),
                        detail: L10n.t("点击底部栏中的键盘按钮即可输入。", "Tap the keyboard button in the bottom bar.")
                    )
                    helpRow(
                        icon: "doc.on.clipboard",
                        title: L10n.t("复制和粘贴", "Copy and paste"),
                        detail: L10n.t("点击底部栏中的剪贴板按钮可使用「复制到手机」和「从手机粘贴」。",
                                       "Tap the clipboard button in the bottom bar for Copy to phone and Paste from phone.")
                    )
                }

                Section(L10n.t("使用指针更顺手时", "When a pointer is easier")) {
                    helpRow(
                        icon: "dot.square",
                        title: L10n.t("触控板模式", "Trackpad mode"),
                        detail: L10n.t("在 ⋯ 菜单中开启。单指移动指针，轻点点击，双击并按住拖拽；指针偏移时可点击指针回中。",
                                       "Turn on from the ⋯ menu. Your finger moves the pointer; tap to click there, double-tap and hold to drag. Recenter pointer if it drifts.")
                    )
                    if hasActiveHandoff {
                        helpRow(
                            icon: "arrow.uturn.left",
                            title: L10n.t("我完成了", "I'm done"),
                            detail: L10n.t("Bot 等待你操作时点击「我完成了」交还控制权；直接返回会让它继续等待。",
                                           "Tap I'm done when the Bot is waiting. Going back leaves it waiting.")
                        )
                    }
                }
            }
            .navigationTitle(L10n.t("使用电脑说明", "Using the computer"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button {
                        showHelpSheet = false
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 13, weight: .semibold))
                    }
                    .accessibilityLabel(L10n.t("关闭", "Close"))
                }
            }
        }
        .preferredColorScheme(.light)
        .presentationDetents([.medium, .large])
    }

    private func helpRow(icon: String, title: String, detail: String) -> some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: icon)
                .font(.system(size: 16))
                .foregroundStyle(.secondary)
                .frame(width: 24)
                .padding(.top, 2)
            VStack(alignment: .leading, spacing: 3) {
                Text(title)
                    .font(.system(size: 15, weight: .semibold))
                Text(detail)
                    .font(.system(size: 13))
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.vertical, 3)
    }
}

private struct RemoteKeyInputBridge: UIViewRepresentable {
    let isActive: Bool
    let onInsertText: (String) -> Void
    let onBackspace: () -> Void

    func makeUIView(context: Context) -> KeyCaptureView {
        let v = KeyCaptureView()
        v.onInsertText = onInsertText
        v.onBackspace = onBackspace
        return v
    }

    func updateUIView(_ uiView: KeyCaptureView, context: Context) {
        uiView.onInsertText = onInsertText
        uiView.onBackspace = onBackspace
        if isActive && !uiView.isFirstResponder {
            DispatchQueue.main.async {
                uiView.becomeFirstResponder()
            }
        } else if !isActive && uiView.isFirstResponder {
            DispatchQueue.main.async {
                uiView.resignFirstResponder()
            }
        }
    }

    final class KeyCaptureView: UIView, UIKeyInput {
        var onInsertText: ((String) -> Void)?
        var onBackspace: (() -> Void)?

        override var canBecomeFirstResponder: Bool { true }
        var hasText: Bool { true }

        func insertText(_ text: String) {
            onInsertText?(text)
        }

        func deleteBackward() {
            onBackspace?()
        }
    }
}

@MainActor
private final class WeakScriptMessageProxy: NSObject, WKScriptMessageHandler {
    weak var target: (any WKScriptMessageHandler)?

    init(target: any WKScriptMessageHandler) {
        self.target = target
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(userContentController, didReceive: message)
    }
}

struct VNCWebRepresentable: UIViewRepresentable {
    let url: URL
    let bearerToken: String?
    var pairedOrigins: [URL] = []
    @ObservedObject var controller: VNCWebController

    func makeCoordinator() -> Coordinator {
        Coordinator(controller: controller, pairedOrigins: pairedOrigins)
    }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        config.defaultWebpagePreferences.allowsContentJavaScript = true
        let proxy = WeakScriptMessageProxy(target: context.coordinator)
        config.userContentController.add(proxy, name: "rokbotVnc")
        let resizeGuardScript = WKUserScript(
            source: """
            (function() {
              try { delete window.VideoDecoder; } catch (_e) {}
              if (window.__rokbotResizeGuard) return;
              window.__rokbotResizeGuard = true;
              window.addEventListener('error', function(e) {
                var msg = e && e.message ? String(e.message) : '';
                if (msg.indexOf('ResizeObserver loop') !== -1) {
                  e.stopImmediatePropagation();
                  e.preventDefault();
                }
              }, true);
            })();
            """,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: false
        )
        config.userContentController.addUserScript(resizeGuardScript)

        let web = WKWebView(frame: .zero, configuration: config)
        web.isOpaque = false
        web.backgroundColor = .black
        web.scrollView.backgroundColor = .black
        web.allowsBackForwardNavigationGestures = false
        web.scrollView.bounces = false
        web.scrollView.bouncesZoom = false
        web.scrollView.isScrollEnabled = false
        web.scrollView.minimumZoomScale = 1.0
        web.scrollView.maximumZoomScale = 1.0
        web.navigationDelegate = context.coordinator
        web.uiDelegate = context.coordinator

        controller.webView = web
        context.coordinator.pairedOrigins = pairedOrigins
        context.coordinator.loadedURL = url
        context.coordinator.lastReloadNonce = controller.reloadNonce
        loadIfAllowed(webView: web)
        return web
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {
        controller.webView = uiView
        let coord = context.coordinator
        let originsChanged = coord.pairedOrigins != pairedOrigins
        coord.pairedOrigins = pairedOrigins
        if coord.lastReloadNonce != controller.reloadNonce || coord.loadedURL != url || originsChanged {
            coord.lastReloadNonce = controller.reloadNonce
            coord.loadedURL = url
            coord.httpErrorRecorded = false
            loadIfAllowed(webView: uiView)
        }
    }

    static func dismantleUIView(_ uiView: WKWebView, coordinator: Coordinator) {
        uiView.configuration.userContentController.removeScriptMessageHandler(forName: "rokbotVnc")
        uiView.navigationDelegate = nil
        uiView.uiDelegate = nil
        coordinator.controller?.webView = nil
    }

    private func loadIfAllowed(webView: WKWebView) {
        guard RokBotHTTPClient.isAllowedWebViewNavigation(url: url, pairedOrigins: pairedOrigins) else {
            controller.isLoading = false
            controller.loadError = L10n.t("桌面地址未通过安全校验", "Desktop URL blocked by origin policy")
            return
        }
        webView.load(makeRequest())
    }

    private func makeRequest() -> URLRequest {
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30)
        if RokBotHTTPClient.isPairedOriginURL(url, pairedOrigins: pairedOrigins),
           let bearerToken, !bearerToken.isEmpty {
            req.setValue("Bearer \(bearerToken)", forHTTPHeaderField: "Authorization")
        }
        return req
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
        weak var controller: VNCWebController?
        var pairedOrigins: [URL]
        var loadedURL: URL?
        var lastReloadNonce: Int = 0
        var httpErrorRecorded: Bool = false

        init(controller: VNCWebController, pairedOrigins: [URL]) {
            self.controller = controller
            self.pairedOrigins = pairedOrigins
        }

        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.name == "rokbotVnc" else { return }
            controller?.handleBridgeMessage(message.body)
        }

        func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
            httpErrorRecorded = false
            controller?.isLoading = true
            controller?.loadError = nil
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            controller?.isLoading = false
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak controller] in
                controller?.syncAfterLoad()
            }
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction,
            decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void
        ) {
            let allowed = RokBotHTTPClient.isAllowedWebViewNavigation(
                url: navigationAction.request.url,
                pairedOrigins: pairedOrigins
            )
            decisionHandler(allowed ? .allow : .cancel)
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationResponse: WKNavigationResponse,
            decisionHandler: @escaping @MainActor (WKNavigationResponsePolicy) -> Void
        ) {
            if navigationResponse.isForMainFrame,
               let http = navigationResponse.response as? HTTPURLResponse,
               http.statusCode >= 400 {
                httpErrorRecorded = true
                let code = http.statusCode
                controller?.isLoading = false
                controller?.loadError = L10n.t("桌面连接异常 (HTTP \(code))", "Desktop HTTP error (\(code))")
                decisionHandler(.cancel)
                return
            }
            decisionHandler(.allow)
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            handleError(error)
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            handleError(error)
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            controller?.isLoading = false
            controller?.loadError = L10n.t("桌面渲染进程已中断，请点击重试", "Desktop renderer stopped — tap Retry")
        }

        func webView(
            _ webView: WKWebView,
            runJavaScriptAlertPanelWithMessage message: String,
            initiatedByFrame frame: WKFrameInfo,
            completionHandler: @escaping @MainActor () -> Void
        ) {
            completionHandler()
        }

        private func handleError(_ error: Error) {
            let nsErr = error as NSError
            if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled {
                return
            }
            if httpErrorRecorded && nsErr.domain == "WebKitErrorDomain" && nsErr.code == 102 {
                return
            }
            controller?.isLoading = false
            controller?.loadError = error.localizedDescription
        }
    }
}

// MARK: - BoxScreensaver (Instant Cloud Computer Waking View)

private struct BoxScreensaver: View {
    let botName: String
    let agent: AgentSummary?
    let agentId: String?
    let globalStyle: BotAvatarStyle
    let http: RokBotHTTPClient?
    let wakingPhase: VNCWakingPhase
    let isRecovering: Bool
    let onRetry: () -> Void
    let onRecover: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase

    private var statusMessage: String {
        if isRecovering {
            return L10n.t("正在恢复云电脑桌面…", "Recovering cloud computer…")
        }
        switch wakingPhase {
        case .idle:
            return L10n.t("准备唤醒云电脑…", "Preparing cloud computer…")
        case .waking(let st):
            switch st.lowercased() {
            case "booting":
                return L10n.t("正在引导桌面系统…", "Booting desktop…")
            case "initializing":
                return L10n.t("正在初始化图形画面…", "Initializing display…")
            case "recovering":
                return L10n.t("正在恢复云电脑桌面…", "Recovering desktop…")
            default:
                return L10n.t("正在唤醒云电脑…", "Waking cloud computer…")
            }
        case .ready:
            return L10n.t("已就绪，正在连接画面…", "Ready — connecting display…")
        case .failed(let msg):
            return msg
        }
    }

    private var isFailed: Bool {
        if case .failed = wakingPhase { return true }
        return false
    }

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()

            TimelineView(.animation(minimumInterval: 1.0 / 30.0, paused: reduceMotion || scenePhase != .active)) { timeline in
                let t = reduceMotion ? 0.0 : timeline.date.timeIntervalSinceReferenceDate
                Canvas { ctx, size in
                    let step: CGFloat = 34
                    let driftX = CGFloat((t * 10.0).truncatingRemainder(dividingBy: Double(step)))
                    let driftY = CGFloat((t * 6.0).truncatingRemainder(dividingBy: Double(step)))
                    var grid = Path()
                    var x = -step + driftX
                    while x < size.width + step {
                        grid.move(to: CGPoint(x: x, y: 0))
                        grid.addLine(to: CGPoint(x: x, y: size.height))
                        x += step
                    }
                    var y = -step + driftY
                    while y < size.height + step {
                        grid.move(to: CGPoint(x: 0, y: y))
                        grid.addLine(to: CGPoint(x: size.width, y: y))
                        y += step
                    }
                    ctx.stroke(grid, with: .color(Color.white.opacity(0.05)), lineWidth: 0.75)

                    let center = CGPoint(x: size.width / 2, y: size.height / 2 - 20)
                    let pulse = 1.0 + 0.08 * sin(t * 2.1)
                    let glowRadius = 155.0 * pulse
                    ctx.fill(
                        Path(ellipseIn: CGRect(
                            x: center.x - glowRadius,
                            y: center.y - glowRadius,
                            width: glowRadius * 2,
                            height: glowRadius * 2
                        )),
                        with: .radialGradient(
                            Gradient(colors: [
                                (isFailed ? Color.red : Color(rokHex: "#38BDF8")).opacity(0.20),
                                Color.clear,
                            ]),
                            center: center,
                            startRadius: 12,
                            endRadius: glowRadius
                        )
                    )
                }
            }
            .ignoresSafeArea()

            VStack(spacing: 16) {
                ZStack {
                    RoundedRectangle(cornerRadius: 24, style: .continuous)
                        .fill(Color.white.opacity(0.07))
                        .frame(width: 96, height: 96)
                        .overlay(
                            RoundedRectangle(cornerRadius: 24, style: .continuous)
                                .stroke(Color.white.opacity(0.16), lineWidth: 1)
                        )

                    if let agent {
                        AgentAvatarView(
                            agent: agent,
                            size: 62,
                            globalStyle: globalStyle,
                            http: http
                        )
                    } else {
                        RokBotLivingLogo(state: isFailed ? .error : .connecting, size: 64)
                    }
                }

                Text(botName)
                    .font(.system(size: 18, weight: .semibold))
                    .foregroundStyle(.white)

                HStack(spacing: 8) {
                    if !isFailed {
                        ProgressView()
                            .scaleEffect(0.8)
                            .tint(.white)
                    } else {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .font(.system(size: 13))
                            .foregroundStyle(.orange)
                    }
                    Text(statusMessage)
                        .font(.system(size: 13.5, weight: .medium))
                        .foregroundStyle(isFailed ? Color.white.opacity(0.92) : Color.white.opacity(0.78))
                        .multilineTextAlignment(.center)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
                .background(Color.white.opacity(0.09))
                .clipShape(Capsule())
                .overlay(Capsule().stroke(Color.white.opacity(0.14), lineWidth: 0.75))

                if isFailed && !isRecovering {
                    HStack(spacing: 12) {
                        Button(action: onRetry) {
                            Label(L10n.t("重试", "Retry"), systemImage: "arrow.clockwise")
                                .font(.system(size: 14, weight: .semibold))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 18)
                                .padding(.vertical, 9)
                                .background(Color.white.opacity(0.16))
                                .clipShape(Capsule())
                                .overlay(Capsule().stroke(Color.white.opacity(0.24), lineWidth: 0.75))
                        }
                        .buttonStyle(.plain)

                        Button(action: onRecover) {
                            Label(L10n.t("恢复桌面", "Recover"), systemImage: "wrench.and.screwdriver")
                                .font(.system(size: 14, weight: .semibold))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 18)
                                .padding(.vertical, 9)
                                .background(Color.orange.opacity(0.28))
                                .clipShape(Capsule())
                                .overlay(Capsule().stroke(Color.orange.opacity(0.55), lineWidth: 0.75))
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(.top, 4)
                }
            }
            .padding(.horizontal, 28)
        }
    }
}

private struct VNCWatchClickHaloOverlay: View {
    let point: VNCWatchClickPoint?
    @State private var expanded = false

    var body: some View {
        GeometryReader { geo in
            let targetX: CGFloat = {
                guard let point else { return geo.size.width / 2 }
                if point.normalized {
                    return CGFloat(min(1, max(0, point.x))) * geo.size.width
                }
                return CGFloat(min(Double(geo.size.width), max(0, point.x)))
            }()
            let targetY: CGFloat = {
                guard let point else { return geo.size.height / 2 }
                if point.normalized {
                    return CGFloat(min(1, max(0, point.y))) * geo.size.height
                }
                return CGFloat(min(Double(geo.size.height), max(0, point.y)))
            }()

            ZStack {
                Circle()
                    .stroke(Color(rokHex: "#38BDF8").opacity(expanded ? 0.0 : 0.85), lineWidth: 2.5)
                    .frame(width: expanded ? 86 : 18, height: expanded ? 86 : 18)
                Circle()
                    .fill(Color.white.opacity(expanded ? 0.0 : 0.25))
                    .frame(width: expanded ? 48 : 10, height: expanded ? 48 : 10)
            }
            .position(x: targetX, y: targetY)
            .onAppear {
                withAnimation(.easeOut(duration: 0.55)) {
                    expanded = true
                }
            }
        }
    }
}
