import RokBotCore
#if canImport(RokBotLiveActivityKit)
import RokBotLiveActivityKit
#endif
import SwiftUI
import UIKit
import UserNotifications
#if canImport(BackgroundTasks)
import BackgroundTasks
#endif
#if canImport(WidgetKit)
import WidgetKit
#endif

enum StandaloneHostClientRunner {
    static func withClient<T: Sendable>(
        _ operation: @Sendable (RokBotHTTPClient) async throws -> T
    ) async -> T? {
        NativeTailcatBootstrap.register()
        guard let store = try? PersistenceStore(databaseURL: PersistenceStore.defaultDatabaseURL()),
              let savedHost = await store.loadHostProfile(),
              let token = try? KeychainStore().loadSecret(forAccount: savedHost.hostId),
              !token.isEmpty else {
            return nil
        }

        let isTcGateway = TailcatTunnelManager.looksLikeTailcatInput(savedHost.gatewayUrl)
        let directURL: URL? = {
            guard !isTcGateway,
                  let url = URL(string: savedHost.gatewayUrl),
                  let scheme = url.scheme?.lowercased(),
                  scheme == "http" || scheme == "https",
                  url.host?.isEmpty == false else {
                return nil
            }
            return url
        }()
        let savedTcLink = TailcatTunnelManager.normalizeLink(
            savedHost.tailcatLink ?? (isTcGateway ? savedHost.gatewayUrl : "")
        )

        let client = RokBotHTTPClient()
        var tempTailcat: TailcatTunnelManager?

        if let tcLink = savedTcLink, (directURL == nil || savedHost.preferTailcat) {
            let tc = TailcatTunnelManager()
            if await tc.isRuntimeAvailable(),
               let started = try? await tc.startAndProbe(link: tcLink, timeoutSeconds: 8, probe: { url in
                   await client.probeHealth(baseURL: url)
               }) {
                tempTailcat = tc
                await client.configure(baseURL: started.localURL, token: token)
                if let result = try? await operation(client) {
                    await tc.stop()
                    return result
                }
            } else {
                await tc.stop()
            }
        }

        if let directURL {
            await client.configure(baseURL: directURL, token: token)
            if let result = try? await operation(client) {
                if let tc = tempTailcat { await tc.stop() }
                return result
            }
            if tempTailcat == nil, let tcLink = savedTcLink, !savedHost.preferTailcat {
                let tc = TailcatTunnelManager()
                if await tc.isRuntimeAvailable(),
                   let started = try? await tc.startAndProbe(link: tcLink, timeoutSeconds: 8, probe: { url in
                       await client.probeHealth(baseURL: url)
                   }) {
                    tempTailcat = tc
                    await client.configure(baseURL: started.localURL, token: token)
                    if let result = try? await operation(client) {
                        await tc.stop()
                        return result
                    }
                } else {
                    await tc.stop()
                }
            }
        }

        if let tc = tempTailcat {
            await tc.stop()
        }
        return nil
    }
}

private enum WidgetDeckBackgroundRefresher {
    static func performStandaloneRefresh(checkIncomingCall: Bool = false) async -> Bool {
        let outcome: (updated: Bool, call: IncomingVoiceCall?)? = await StandaloneHostClientRunner.withClient { client in
            let ctx = WidgetDeckContextDetector.currentContext()
            let remoteDeck = try? await client.fetchWidgetDeck(
                timeZone: TimeZone.current.identifier,
                context: ctx
            )
            let incomingCall = checkIncomingCall ? (try? await client.getActiveIncomingCall()) : nil
            if let remoteDeck {
                WidgetDeckSharedStore.save(remoteDeck)
                #if canImport(WidgetKit)
                WidgetCenter.shared.reloadTimelines(ofKind: WidgetDeckSharedStore.widgetKind)
                #endif
            }
            return (remoteDeck != nil, incomingCall)
        }
        if let call = outcome?.call {
            await MainActor.run {
                LocalNotificationManager.shared.deliverLocal(
                    id: call.callId,
                    title: call.agentName ?? "RokBot",
                    body: call.reason ?? L10n.t("邀请你进行语音通话", "Incoming voice call"),
                    agentId: call.agentId,
                    type: "incoming-call",
                    deepLink: "rokbot-local://agent/\(call.agentId)?voice=1&incomingCallId=\(call.callId)"
                )
            }
        }
        return outcome?.updated ?? false
    }
}

final class RokBotAppDelegate: NSObject, UIApplicationDelegate {
    static let widgetRefreshTaskId = "dev.rokbot.app.widget-refresh"
    static weak var shared: RokBotAppDelegate?
    weak var boundSession: AppSessionViewModel?

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        Self.shared = self
        NativeTailcatBootstrap.register()
        UNUserNotificationCenter.current().delegate = LocalNotificationManager.shared
        LocalNotificationManager.shared.registerNotificationCategories()
        #if canImport(BackgroundTasks)
        BGTaskScheduler.shared.register(forTaskWithIdentifier: Self.widgetRefreshTaskId, using: nil) { task in
            guard let refreshTask = task as? BGAppRefreshTask else {
                task.setTaskCompleted(success: false)
                return
            }
            self.handleWidgetAppRefresh(refreshTask)
        }
        #endif
        return true
    }

    func scheduleNextWidgetBackgroundRefresh() {
        #if canImport(BackgroundTasks)
        let request = BGAppRefreshTaskRequest(identifier: Self.widgetRefreshTaskId)
        request.earliestBeginDate = Date(timeIntervalSinceNow: 20 * 60)
        try? BGTaskScheduler.shared.submit(request)
        #endif
    }

    #if canImport(BackgroundTasks)
    private func handleWidgetAppRefresh(_ task: BGAppRefreshTask) {
        scheduleNextWidgetBackgroundRefresh()
        let work = Task { @MainActor in
            let updated: Bool
            if let session = self.boundSession {
                updated = await session.refreshWidgetDeckInBackground()
            } else {
                updated = await WidgetDeckBackgroundRefresher.performStandaloneRefresh()
            }
            #if canImport(WidgetKit)
            WidgetCenter.shared.reloadTimelines(ofKind: WidgetDeckSharedStore.widgetKind)
            #endif
            task.setTaskCompleted(success: updated)
        }
        task.expirationHandler = {
            work.cancel()
        }
    }
    #endif

    func application(
        _ application: UIApplication,
        didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data
    ) {
        Task { @MainActor in
            LocalNotificationManager.shared.handleDeviceToken(deviceToken)
        }
    }

    func application(
        _ application: UIApplication,
        didReceiveRemoteNotification userInfo: [AnyHashable: Any],
        fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void
    ) {
        let session = boundSession
        let isIncomingCall = (userInfo["type"] as? String)?.lowercased() == "incoming-call"
        Task { @MainActor in
            let updated: Bool
            if let session {
                if isIncomingCall {
                    await session.refreshActiveIncomingCall()
                }
                updated = await session.refreshWidgetDeckInBackground()
            } else {
                if isIncomingCall {
                    LocalNotificationManager.shared.markPendingIncomingCallRefresh()
                }
                updated = await WidgetDeckBackgroundRefresher.performStandaloneRefresh(checkIncomingCall: isIncomingCall)
            }
            #if canImport(WidgetKit)
            WidgetCenter.shared.reloadTimelines(ofKind: WidgetDeckSharedStore.widgetKind)
            #endif
            completionHandler(updated ? .newData : .noData)
        }
    }
}

@main
struct RokBotApp: App {
    @UIApplicationDelegateAdaptor(RokBotAppDelegate.self) private var appDelegate
    @State private var session = AppSessionViewModel()
    #if DEBUG
    @State private var showDebugProactiveSettings = false
    #endif
    @Environment(\.scenePhase) private var scenePhase

    init() {
        // Register the lightweight Swift runtime wrapper before AppSessionViewModel.bootstrap()
        // runs so cold-launch Tailcat restoration never races with didFinishLaunching.
        // No Go/CGo functions are invoked here.
        NativeTailcatBootstrap.register()
        // Do NOT set UIWindow.appearance().backgroundColor globally — it paints
        // higher-windowLevel system windows (UITextEffectsWindow, UIRemoteKeyboardWindow)
        // opaque white after background/foreground snapshot transitions.
    }

    var body: some Scene {
        let effectiveLocaleCode = session.effectiveLocaleCode
        let effectiveLocale = Locale(identifier: effectiveLocaleCode)
        let layoutDirection: LayoutDirection = AppLanguage.fromCode(effectiveLocaleCode).isRTL ? .rightToLeft : .leftToRight
        WindowGroup {
            RootContentView(session: session)
                .preferredColorScheme(session.appearance.colorScheme)
                .tint(RokBotPalette.forScheme(session.appearance.colorScheme ?? .light).textPrimary)
                .toggleStyle(RokBotMonochromeToggleStyle())
                .environment(\.locale, effectiveLocale)
                .environment(\.layoutDirection, layoutDirection)
                .onOpenURL { url in
                    #if DEBUG
                    if url.scheme == "rokbot-local",
                       url.host == "debug",
                       url.path == "/incoming-call" {
                        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
                        let name = items.first(where: { $0.name == "name" })?.value
                        let reason = items.first(where: { $0.name == "reason" })?.value
                        let agentId = items.first(where: { $0.name == "agentId" })?.value
                        let urgent = items.first(where: { $0.name == "urgent" })?.value == "1"
                        session.presentDebugIncomingCall(
                            agentId: agentId,
                            agentName: name,
                            reason: reason,
                            urgent: urgent
                        )
                        return
                    }
                    if url.scheme == "rokbot-local",
                       url.host == "debug",
                       url.path == "/proactive-settings" {
                        showDebugProactiveSettings = true
                        return
                    }
                    #if canImport(ActivityKit)
                    if url.scheme == "rokbot-local",
                       url.host == "debug",
                       url.path == "/live-activity" {
                        let mode = URLComponents(url: url, resolvingAgainstBaseURL: false)?
                            .queryItems?
                            .first(where: { $0.name == "mode" })?
                            .value ?? "all"
                        LiveActivityController.shared.triggerDebugPreview(mode: mode)
                        return
                    }
                    #endif
                    #endif
                    session.handleDeepLink(url)
                }
                .onChange(of: scenePhase) { _, phase in
                    session.handleScenePhase(phase)
                    #if canImport(ActivityKit)
                    LiveActivityController.shared.refreshState()
                    LiveActivityController.shared.handlePendingIntentActionIfAny()
                    LiveActivityController.shared.syncAgents(session: session, isBackgroundTransition: phase == .background)
                    LiveActivityController.shared.syncVoiceCall(session: session)
                    #endif
                    if phase == .background && session.isPaired {
                        appDelegate.scheduleNextWidgetBackgroundRefresh()
                    }
                }
                #if DEBUG
                .sheet(isPresented: $showDebugProactiveSettings) {
                    NavigationStack {
                        RokBotProactiveSettingsView(
                            session: session,
                            debugPreviewBundle: ProactiveSettingsBundle(
                                rawSettings: .object([:]),
                                defaults: ProactiveDefaults(
                                    enabled: true,
                                    mode: "full",
                                    personaAdapt: true,
                                    proactiveCallEnabled: false,
                                    quietEnabled: true,
                                    quietStart: "22:30",
                                    quietEnd: "08:00",
                                    maxDailyPerBot: 3
                                ),
                                bots: [
                                    BotProactiveConfig(
                                        agentId: "nova",
                                        name: "Nova",
                                        mode: "inherit",
                                        styleOverride: "auto",
                                        proactiveCallMode: "inherit",
                                        effectiveProactiveCallEnabled: false,
                                        persona: ProactivePersonaProfile(
                                            archetype: "executive",
                                            labelZh: "执行助理",
                                            labelEn: "Executive Assistant"
                                        ),
                                        dailySentCount: 1,
                                        maxDaily: 3
                                    ),
                                    BotProactiveConfig(
                                        agentId: "atlas",
                                        name: "Atlas",
                                        mode: "task_only",
                                        styleOverride: "auto",
                                        proactiveCallMode: "inherit",
                                        effectiveProactiveCallEnabled: false,
                                        persona: ProactivePersonaProfile(
                                            archetype: "researcher",
                                            labelZh: "研究情报员",
                                            labelEn: "Research Analyst"
                                        ),
                                        dailySentCount: 0,
                                        maxDaily: 3
                                    ),
                                ]
                            )
                        )
                    }
                    .preferredColorScheme(session.appearance.colorScheme)
                    .environment(\.locale, effectiveLocale)
                    .environment(\.layoutDirection, layoutDirection)
                }
                #endif
        }
    }
}

private struct RootContentView: View {
    @Bindable var session: AppSessionViewModel
    @State private var path: [AppRoute] = []
    @State private var didHandleLaunchDebugArg: Bool = false
    @Environment(\.colorScheme) private var scheme

    enum AppRoute: Hashable {
        case chat(String)
        case detail(String)
    }

    var body: some View {
        let _ = session.language
        let effectiveLocaleCode = session.effectiveLocaleCode
        let effectiveLocale = Locale(identifier: effectiveLocaleCode)
        let layoutDirection: LayoutDirection = AppLanguage.fromCode(effectiveLocaleCode).isRTL ? .rightToLeft : .leftToRight
        let p = RokBotPalette.forScheme(scheme)
        ZStack(alignment: .top) {
            p.bgPaper.ignoresSafeArea()

            if session.isPaired {
                NavigationStack(path: $path) {
                    HomeView(session: session) { agentId in
                        session.activeChatAgentId = agentId
                        if path.last != .chat(agentId) {
                            path.append(.chat(agentId))
                        }
                    }
                    .navigationDestination(for: AppRoute.self) { route in
                        switch route {
                        case .chat(let agentId):
                            ChatView(
                                agentId: agentId,
                                session: session,
                                onBack: {
                                    if !path.isEmpty { path.removeLast() }
                                    session.activeChatAgentId = nil
                                },
                                onOpenDetail: { id in
                                    path.append(.detail(id))
                                }
                            )
                            .id("chat-\(agentId)")
                        case .detail(let agentId):
                            BotDetailView(
                                agentId: agentId,
                                session: session,
                                onBack: {
                                    if !path.isEmpty { path.removeLast() }
                                },
                                onDeleted: {
                                    path.removeAll()
                                    session.activeChatAgentId = nil
                                },
                                onOpenAgent: { id in
                                    path = [.chat(id)]
                                    session.activeChatAgentId = id
                                }
                            )
                            .id("detail-\(agentId)")
                        }
                    }
                }
                .background(p.bgPaper.ignoresSafeArea())
                .onChange(of: session.activeChatAgentId) { _, target in
                    #if canImport(ActivityKit)
                    LiveActivityController.shared.clearApprovalIfViewing(agentId: target)
                    #endif
                    if let target, path.last != .chat(target) {
                        path = [.chat(target)]
                    } else if target == nil && !path.isEmpty {
                        path.removeAll()
                    }
                }
                .onChange(of: path) { _, nextPath in
                    if nextPath.isEmpty && session.activeChatAgentId != nil {
                        session.activeChatAgentId = nil
                    }
                }
                .fullScreenCover(isPresented: $session.isSettingsPresented) {
                    SettingsView(session: session)
                        .environment(\.locale, effectiveLocale)
                        .environment(\.layoutDirection, layoutDirection)
                }
                .sheet(isPresented: $session.isConnectorsPresented) {
                    UnifiedMarketplaceView(session: session)
                        .environment(\.locale, effectiveLocale)
                        .environment(\.layoutDirection, layoutDirection)
                        .presentationDetents([.fraction(0.95)])
                        .presentationCornerRadius(RokBotRadius.sheet)
                }
                .sheet(isPresented: $session.isPluginsPresented) {
                    UnifiedMarketplaceView(session: session)
                        .environment(\.locale, effectiveLocale)
                        .environment(\.layoutDirection, layoutDirection)
                        .presentationDetents([.fraction(0.95)])
                        .presentationCornerRadius(RokBotRadius.sheet)
                }
                .fullScreenCover(isPresented: $session.isWorkbenchPresented) {
                    PluginWorkbenchHubView(session: session)
                        .environment(\.locale, effectiveLocale)
                        .environment(\.layoutDirection, layoutDirection)
                }
                .fullScreenCover(isPresented: $session.isAvatarStylePresented) {
                    AvatarStyleView(session: session, targetAgentId: session.avatarStyleTargetAgentId)
                        .environment(\.locale, effectiveLocale)
                        .environment(\.layoutDirection, layoutDirection)
                }
            } else if session.isBootstrapping {
                p.bgPaper.ignoresSafeArea()
            } else {
                PairingView(session: session)
            }

            if session.isPaired && session.showOnboarding {
                OnboardingOverlay(session: session)
                    .zIndex(50)
            }

            VoiceCallOverlayHost(session: session)
                .zIndex(40)

            if !session.isSettingsPresented {
                IncomingCallOverlayHost(session: session)
                    .zIndex(90)
            }

            if session.isAutoPairing {
                ZStack {
                    p.bgPaper.opacity(0.88).ignoresSafeArea()
                    VStack(spacing: 14) {
                        RokBotLivingLogo(state: .connecting, size: 72)
                        Text(L10n.t("正在自动登录…", "Signing in…"))
                            .font(.system(size: 16, weight: .semibold))
                            .foregroundStyle(p.textPrimary)
                    }
                    .padding(28)
                    .background(p.bgCard)
                    .clipShape(RoundedRectangle(cornerRadius: 24, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 24, style: .continuous).stroke(p.border, lineWidth: 1))
                    .shadow(color: p.shadowAmbient, radius: 18, y: 8)
                }
                .transition(.opacity)
            }

            if let toast = session.toastMessage {
                Text(toast)
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(p.accentText)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 10)
                    .background(p.accent)
                    .clipShape(Capsule())
                    .shadow(radius: 6)
                    .padding(.top, 12)
                    .transition(.move(edge: .top).combined(with: .opacity))
            }
        }
        .onAppear {
            syncWindowAppearance(scheme: scheme, appearance: session.appearance)
            RokBotAppDelegate.shared?.boundSession = session
            LocalNotificationManager.shared.bindSession(session)
            LocalNotificationManager.shared.markViewReady()
            #if canImport(ActivityKit)
            LiveActivityController.shared.bind(session: session)
            LiveActivityController.shared.refreshState()
            LiveActivityController.shared.syncAgents(session: session)
            LiveActivityController.shared.syncVoiceCall(session: session)
            #if DEBUG
            if !didHandleLaunchDebugArg {
                didHandleLaunchDebugArg = true
                if let arg = ProcessInfo.processInfo.arguments.first(where: { $0.hasPrefix("--debug-live-activity=") }) {
                    let mode = String(arg.dropFirst("--debug-live-activity=".count))
                    if !mode.isEmpty {
                        LiveActivityController.shared.triggerDebugPreview(mode: mode)
                    }
                }
            }
            #endif
            #endif
            session.backgroundTaskRunner = { work in
                @MainActor final class BgTaskToken {
                    var id: UIBackgroundTaskIdentifier = .invalid
                    func end() {
                        if id != .invalid {
                            UIApplication.shared.endBackgroundTask(id)
                            id = .invalid
                        }
                    }
                }
                let token = BgTaskToken()
                token.id = UIApplication.shared.beginBackgroundTask(withName: "rokbot-wal-flush") {
                    Task { @MainActor in token.end() }
                }
                work {
                    Task { @MainActor in token.end() }
                }
            }
            session.onHostNotificationSettingsLoaded = { settings in
                LocalNotificationManager.shared.syncFromHost(settings)
            }
            session.onWidgetDeckUpdated = {
                #if canImport(WidgetKit)
                WidgetCenter.shared.reloadTimelines(ofKind: WidgetDeckSharedStore.widgetKind)
                #endif
            }
            session.onIncomingNotification = { [weak session] notif in
                LocalNotificationManager.shared.deliverLocal(
                    id: notif.id,
                    title: notif.title,
                    body: notif.body,
                    agentId: notif.agentId ?? "main",
                    type: notif.type,
                    deepLink: notif.deepLink
                )
                #if canImport(ActivityKit)
                if let session {
                    LiveActivityController.shared.handleIncomingNotification(notif, session: session)
                }
                #endif
            }
            session.onCancelIncomingCallNotification = { callId in
                LocalNotificationManager.shared.cancelIncomingCallNotification(callId: callId)
            }
            session.mediaCacheCleanupHandler = {
                DataURLImageDecoder.clearCache()
                ChatAttachmentImageCache.shared.clearAll()
                VideoThumbnailCache.shared.clearAll()
                AvatarImageCache.shared.clearAll()
                VoiceMemoTranscriptCache.clearAll()
                VoiceMemoPlaybackCoordinator.shared.clearSession()
                InlineLinkFaviconStore.shared.clearAll()
                LinkPreviewMemoryCache.shared.clearAll()
                LinkHeroDataURLCache.clearAll()
                LinkRemoteAssetCache.clearAll()
                VNCLaunchContextCache.shared.clearAll()
            }
            session.sessionBoundaryResetHandler = { [weak session] in
                VoiceMemoPlaybackCoordinator.shared.clearSession()
                #if canImport(RokBotLiveActivityKit)
                RokBotLiveActivityActionStore.clear()
                #endif
                #if canImport(ActivityKit)
                await LiveActivityController.shared.endAllActivities(immediate: true)
                #endif
                if let session, session.isPaired {
                    LocalNotificationManager.shared.bindSession(session)
                }
            }
            if session.isPaired {
                Task { await LocalNotificationManager.shared.requestAuthorizationIfNeeded() }
            }
#if DEBUG
            if let rawUri = ProcessInfo.processInfo.environment["ROKBOT_DEEP_LINK_URI"],
               !rawUri.isEmpty,
               let url = URL(string: rawUri) {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
                    session.handleDeepLink(url)
                }
            }
#endif
        }
        .onChange(of: scheme) { _, next in
            syncWindowAppearance(scheme: next, appearance: session.appearance)
        }
        .onChange(of: session.appearance) { _, next in
            syncWindowAppearance(scheme: scheme, appearance: next)
        }
        .onChange(of: session.isPaired) { _, paired in
            if paired {
                LocalNotificationManager.shared.bindSession(session)
                Task { await LocalNotificationManager.shared.requestAuthorizationIfNeeded() }
            }
        }
        .onChange(of: session.hostProfile?.hostId) { prevHostId, nextHostId in
            if session.isPaired, let nextHostId, !nextHostId.isEmpty, nextHostId != prevHostId {
                LocalNotificationManager.shared.bindSession(session)
            }
        }
        .onChange(of: session.voiceCall.state) { _, _ in
            #if canImport(ActivityKit)
            LiveActivityController.shared.syncVoiceCall(session: session)
            #endif
        }
        .onChange(of: session.voiceCall.isMuted) { _, _ in
            #if canImport(ActivityKit)
            LiveActivityController.shared.syncVoiceCall(session: session)
            #endif
        }
        .onChange(of: session.voiceCall.botTranscript) { _, _ in
            #if canImport(ActivityKit)
            LiveActivityController.shared.syncVoiceCall(session: session)
            #endif
        }
        .onChange(of: session.home.liveActivitySyncRevision) { _, _ in
            #if canImport(ActivityKit)
            LiveActivityController.shared.syncAgents(session: session)
            #endif
        }
        .onReceive(NotificationCenter.default.publisher(for: .rokBotOpenAgentFromNotification)) { note in
            if let agentId = note.userInfo?["agentId"] as? String, !agentId.isEmpty {
                session.activeChatAgentId = agentId
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: .rokBotOpenDeepLinkFromNotification)) { note in
            if let raw = note.userInfo?["deepLink"] as? String,
               !raw.isEmpty,
               let url = URL(string: raw) {
                let verifiedToken = note.userInfo?["verifiedIncomingCallToken"] as? String
                session.handleDeepLink(url, verifiedNotificationActionToken: verifiedToken)
            }
        }
        .sheet(item: $session.pendingPluginPanel) { target in
            PluginDeepLinkPanelLoaderView(target: target, session: session) {
                session.pendingPluginPanel = nil
            }
        }
        .animation(.easeInOut(duration: RokBotMotion.durBase), value: session.toastMessage)
        .animation(.easeInOut(duration: RokBotMotion.durFast), value: session.isAutoPairing)
        .animation(.easeInOut(duration: RokBotMotion.durBase), value: session.showOnboarding)
        .sheet(item: $session.voiceCallFeedbackReceipt, onDismiss: {
            session.dismissVoiceCallFeedback()
        }) { receipt in
            let fbAgentId = session.voiceCallFeedbackAgentId ?? session.voiceCall.activeAgentId ?? ""
            VoiceCallFeedbackSheet(
                agentId: fbAgentId,
                receipt: receipt,
                session: session,
                onDismissed: {
                    session.dismissVoiceCallFeedback()
                }
            )
            .presentationDetents([.height(310)])
            .presentationCornerRadius(RokBotRadius.sheet)
        }
        .tint(PluginVisualHelper.accentColor(session: session, fallback: p.blueAccent))
    }

    private func syncWindowAppearance(scheme: ColorScheme, appearance: AppAppearance) {
        // Never mutate window backgrounds during background snapshot trait cycling.
        guard UIApplication.shared.applicationState != .background else { return }
        let isDark: Bool
        switch appearance {
        case .dark: isDark = true
        case .light: isDark = false
        case .system: isDark = (scheme == .dark)
        }
        let bg = isDark
            ? UIColor(red: 0x14 / 255.0, green: 0x14 / 255.0, blue: 0x14 / 255.0, alpha: 1)
            : UIColor(red: 0xFC / 255.0, green: 0xFC / 255.0, blue: 0xFC / 255.0, alpha: 1)
        let style: UIUserInterfaceStyle = switch appearance {
        case .dark: .dark
        case .light: .light
        case .system: .unspecified
        }
        for scene in UIApplication.shared.connectedScenes {
            guard let windowScene = scene as? UIWindowScene else { continue }
            for window in windowScene.windows {
                // Only style normal app windows; never touch keyboard/text-effects/overlay windows.
                guard window.windowLevel == .normal,
                      !window.isHidden,
                      type(of: window) == UIWindow.self else { continue }
                window.backgroundColor = bg
                window.overrideUserInterfaceStyle = style
            }
        }
    }
}

private struct VoiceCallOverlayHost: View {
    @Bindable var session: AppSessionViewModel

    var body: some View {
        if session.isPaired,
           session.isVoiceCallPresented,
           let callAgentId = session.voiceCallAgentId {
            let callAgent = session.home.agent(for: callAgentId)
            VoiceCallView(
                agent: callAgent,
                agentId: callAgentId,
                session: session,
                engine: session.voiceCall,
                isExpandedPage: $session.isVoiceCallExpanded,
                onEndCall: {
                    session.endVoiceCall(ending: "hung-up", showFeedbackIfTurns: true)
                }
            )
            .botTintScope(agent: callAgent, enabled: session.botColorInChat)
        }
    }
}
