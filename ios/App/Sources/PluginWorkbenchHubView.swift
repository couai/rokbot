import RokBotCore
import SwiftUI
import UIKit
import WebKit

struct PluginWorkbenchHubView: View {
    @Bindable var session: AppSessionViewModel

    @Environment(\.colorScheme) private var scheme
    @Environment(\.openURL) private var openURL

    @State private var mountedTabIds: Set<String> = []
    @State private var reloadCounter: [String: Int] = [:]
    @State private var agyMachines: [AgyMachineInfo] = []
    @State private var selectedAgyMachineId: String = ""
    @State private var wbMachines: [WorkbenchProxyMachineInfo] = []
    @State private var selectedWbMachineId: String = ""
    @State private var caffeinateBusy: Bool = false
    @State private var portSheetPanel: PluginPresentedWebPanel? = nil

    private var tabs: [PluginRuntimeWorkbenchTab] {
        session.normalizedWorkbenchTabs
    }

    private var activeTabId: String {
        if let id = session.activeWorkbenchTabId, tabs.contains(where: { $0.id == id }) {
            return id
        }
        return tabs.first?.id ?? ""
    }

    private var activeTab: PluginRuntimeWorkbenchTab? {
        tabs.first { $0.id == activeTabId } ?? tabs.first
    }

    private var hasAgyTab: Bool {
        tabs.contains { $0.pluginId == "agy-remote" }
    }

    private var hasWbTab: Bool {
        tabs.contains { $0.pluginId == "coding-workbench" }
    }

    private var showAgyControls: Bool {
        activeTab?.pluginId == "agy-remote"
    }

    private var showWbControls: Bool {
        activeTab?.pluginId == "coding-workbench"
    }

    private var activeAgyMachine: AgyMachineInfo? {
        agyMachines.first { $0.machineId == selectedAgyMachineId } ?? agyMachines.first
    }

    private var activeWbMachine: WorkbenchProxyMachineInfo? {
        wbMachines.first { $0.machineId == selectedWbMachineId } ?? wbMachines.first
    }

    private var effectiveTheme: String {
        let isDark = (session.appearance == .dark) || (session.appearance == .system && scheme == .dark)
        return isDark ? "dark" : "light"
    }

    private var effectiveLang: String {
        session.effectiveLocaleCode.hasPrefix("zh") ? "zh" : "en"
    }

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)

        VStack(spacing: 0) {
            // Persistent workbench header (tabs + controls)
            VStack(spacing: 8) {
                HStack(spacing: 8) {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(tabs) { tab in
                                let active = tab.id == activeTabId
                                Button {
                                    RokBotHaptics.tick()
                                    session.activeWorkbenchTabId = tab.id
                                    mountedTabIds.insert(tab.id)
                                } label: {
                                    HStack(spacing: 5) {
                                        if (tab.icon ?? "").lowercased() == "terminal" {
                                            LucideTerminalIcon(lineWidth: 2.0)
                                                .frame(width: 13, height: 13)
                                        } else {
                                            Image(systemName: tabSymbol(tab.icon))
                                                .font(.system(size: 12, weight: .semibold))
                                        }
                                        Text(tab.title.localized)
                                            .font(.system(size: 12.5, weight: .semibold))
                                            .lineLimit(1)
                                    }
                                    .foregroundStyle(active ? p.accentText : p.textSecondary)
                                    .padding(.horizontal, 12)
                                    .frame(height: 32)
                                    .background(active ? p.accent : Color.clear)
                                    .clipShape(Capsule())
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }

                    Button {
                        RokBotHaptics.lightClick()
                        session.closeWorkbench()
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(p.textPrimary)
                            .frame(width: 32, height: 32)
                            .background(p.bgSurface2)
                            .clipShape(Circle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(L10n.t("返回聊天", "Back to chat"))
                }

                if showAgyControls || activeTab != nil {
                    HStack(spacing: 8) {
                        if showAgyControls && !agyMachines.isEmpty {
                            Menu {
                                ForEach(agyMachines) { m in
                                    Button {
                                        selectedAgyMachineId = m.machineId
                                    } label: {
                                        Text("\(m.hubOnline ? "●" : "○") \(m.label)")
                                    }
                                }
                            } label: {
                                HStack(spacing: 4) {
                                    Text("\(activeAgyMachine?.hubOnline == true ? "●" : "○") \(activeAgyMachine?.label ?? "")")
                                        .font(.system(size: 11.5, weight: .medium))
                                        .foregroundStyle(p.textPrimary)
                                        .lineLimit(1)
                                    Image(systemName: "chevron.down")
                                        .font(.system(size: 9, weight: .semibold))
                                        .foregroundStyle(p.textMuted)
                                }
                                .padding(.horizontal, 10)
                                .frame(height: 28)
                                .background(p.bgPaper)
                                .clipShape(Capsule())
                                .overlay(Capsule().stroke(p.border, lineWidth: 1))
                            }
                        }

                        if showWbControls && !wbMachines.isEmpty {
                            Menu {
                                ForEach(wbMachines) { m in
                                    Button {
                                        selectedWbMachineId = m.machineId
                                    } label: {
                                        Text("\(m.hubOnline ? "●" : "○") \(m.label)")
                                    }
                                }
                            } label: {
                                HStack(spacing: 4) {
                                    Text("\(activeWbMachine?.hubOnline == true ? "●" : "○") \(activeWbMachine?.label ?? "")")
                                        .font(.system(size: 11.5, weight: .medium))
                                        .foregroundStyle(p.textPrimary)
                                        .lineLimit(1)
                                    Image(systemName: "chevron.down")
                                        .font(.system(size: 9, weight: .semibold))
                                        .foregroundStyle(p.textMuted)
                                }
                                .padding(.horizontal, 10)
                                .frame(height: 28)
                                .background(p.bgPaper)
                                .clipShape(Capsule())
                                .overlay(Capsule().stroke(p.border, lineWidth: 1))
                            }
                        }

                        if showAgyControls {
                            let awake = activeAgyMachine?.caffeinate.enabled == true
                            Button {
                                Task { await toggleCaffeinate() }
                            } label: {
                                HStack(spacing: 4) {
                                    Image(systemName: "cup.and.saucer")
                                        .font(.system(size: 11, weight: .semibold))
                                    Text(L10n.t("防休眠", "Awake"))
                                        .font(.system(size: 11.5, weight: .medium))
                                }
                                .foregroundStyle(awake ? p.warning : p.textSecondary)
                                .padding(.horizontal, 9)
                                .frame(height: 28)
                                .background(awake ? p.warning.opacity(0.14) : p.bgPaper)
                                .clipShape(Capsule())
                                .overlay(Capsule().stroke(awake ? p.warning.opacity(0.45) : p.border, lineWidth: 1))
                            }
                            .buttonStyle(.plain)
                            .disabled(caffeinateBusy)
                        }

                        Spacer()

                        if let tab = activeTab {
                            Button {
                                RokBotHaptics.tick()
                                reloadCounter[tab.id, default: 0] += 1
                            } label: {
                                Image(systemName: "arrow.clockwise")
                                    .font(.system(size: 12, weight: .semibold))
                                    .foregroundStyle(p.textSecondary)
                                    .frame(width: 28, height: 28)
                                    .background(p.bgPaper)
                                    .clipShape(Circle())
                                    .overlay(Circle().stroke(p.border, lineWidth: 1))
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(L10n.t("刷新", "Reload"))

                            if tab.renderMode != "ports-grid" {
                                Button {
                                    Task { await openExternal(tab: tab) }
                                } label: {
                                    Image(systemName: "safari")
                                        .font(.system(size: 12.5, weight: .semibold))
                                        .foregroundStyle(p.textSecondary)
                                        .frame(width: 28, height: 28)
                                        .background(p.bgPaper)
                                        .clipShape(Circle())
                                        .overlay(Circle().stroke(p.border, lineWidth: 1))
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel(L10n.t("在浏览器打开", "Open externally"))
                            }
                        }
                    }
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(p.bgCard)
            .overlay(alignment: .bottom) {
                Divider().opacity(0.45)
            }

            // Keep-alive tab content
            ZStack {
                if tabs.isEmpty {
                    emptyState(palette: p)
                } else {
                    ForEach(tabs) { tab in
                        if mountedTabIds.contains(tab.id) || tab.id == activeTabId {
                            let isActive = tab.id == activeTabId
                            let nonce = reloadCounter[tab.id] ?? 0
                            tabContent(tab: tab, isActive: isActive, reloadNonce: nonce)
                                .opacity(isActive ? 1 : 0)
                                .allowsHitTesting(isActive)
                                .zIndex(isActive ? 1 : 0)
                        }
                    }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .background(p.bgPaper.ignoresSafeArea())
        .onAppear {
            let aid = activeTabId.isEmpty ? (tabs.first?.id ?? "") : activeTabId
            if !aid.isEmpty {
                mountedTabIds.insert(aid)
            }
            if let pm = session.workbenchLaunchParams?.machineId, !pm.isEmpty {
                selectedAgyMachineId = pm
                selectedWbMachineId = pm
            }
        }
        .task {
            if hasAgyTab {
                await loadAgyMachines()
            }
            if hasWbTab {
                await loadWbMachines()
            }
        }
        .onChange(of: session.activeWorkbenchTabId) { _, next in
            if let next { mountedTabIds.insert(next) }
        }
        .sheet(item: $portSheetPanel) { panel in
            PluginSandboxedPanelSheet(title: panel.title, url: panel.url, pairedOrigins: panel.pairedOrigins)
        }
    }

    @ViewBuilder
    private func tabContent(tab: PluginRuntimeWorkbenchTab, isActive: Bool, reloadNonce: Int) -> some View {
        if tab.renderMode == "ports-grid" {
            WorkbenchPortsGridView(
                session: session,
                active: isActive,
                machineId: selectedAgyMachineId.isEmpty ? session.workbenchLaunchParams?.machineId : selectedAgyMachineId,
                reloadNonce: reloadNonce
            ) { port in
                Task { await openPort(port) }
            }
        } else {
            WorkbenchIframeTabView(
                session: session,
                tab: tab,
                machineId: tab.pluginId == "agy-remote"
                    ? (selectedAgyMachineId.isEmpty ? session.workbenchLaunchParams?.machineId : selectedAgyMachineId)
                    : tab.pluginId == "coding-workbench"
                        ? (selectedWbMachineId.isEmpty ? session.workbenchLaunchParams?.machineId : selectedWbMachineId)
                        : session.workbenchLaunchParams?.machineId,
                conversationId: session.workbenchLaunchParams?.conversationId,
                projectId: session.workbenchLaunchParams?.projectId,
                prompt: session.workbenchLaunchParams?.prompt,
                theme: effectiveTheme,
                lang: effectiveLang,
                reloadNonce: reloadNonce
            )
        }
    }

    private func emptyState(palette p: RokBotPalette) -> some View {
        VStack(spacing: 12) {
            Text(L10n.t("尚未安装或启用工作台插件", "No Workbench Plugins Installed"))
                .font(.system(size: 16, weight: .bold))
                .foregroundStyle(p.textPrimary)
            Text(L10n.t(
                "前往插件市场安装并启用 Antigravity 远程或编码工作台插件后，入口会自动出现在这里。",
                "Install and enable Antigravity Remote or Coding Workbench from the plugin marketplace to show tabs here."
            ))
            .font(.system(size: 13))
            .foregroundStyle(p.textMuted)
            .multilineTextAlignment(.center)
            .padding(.horizontal, 28)
            HStack(spacing: 10) {
                Button {
                    session.closeWorkbench()
                    session.isPluginsPresented = true
                } label: {
                    Text(L10n.t("前往插件市场", "Open Marketplace"))
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(p.accentText)
                        .padding(.horizontal, 16)
                        .frame(height: 36)
                        .background(p.accent)
                        .clipShape(Capsule())
                }
                .buttonStyle(.plain)

                Button {
                    session.closeWorkbench()
                } label: {
                    Text(L10n.t("返回聊天", "Back to Chat"))
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(p.textSecondary)
                        .padding(.horizontal, 16)
                        .frame(height: 36)
                        .background(p.bgSurface2)
                        .clipShape(Capsule())
                }
                .buttonStyle(.plain)
            }
            .padding(.top, 4)
        }
        .padding(24)
    }

    private func tabSymbol(_ icon: String?) -> String {
        switch (icon ?? "").lowercased() {
        case "terminal": return "terminal"
        case "globe": return "globe"
        default: return "desktopcomputer"
        }
    }

    @MainActor
    private func loadAgyMachines() async {
        if let list = try? await session.http.listAgyMachines() {
            agyMachines = list
            if selectedAgyMachineId.isEmpty {
                selectedAgyMachineId = session.workbenchLaunchParams?.machineId ?? list.first?.machineId ?? ""
            }
        }
    }

    @MainActor
    private func loadWbMachines() async {
        if let list = try? await session.http.listWorkbenchProxyMachines() {
            wbMachines = list
            if selectedWbMachineId.isEmpty {
                selectedWbMachineId = session.workbenchLaunchParams?.machineId ?? list.first?.machineId ?? ""
            }
        }
    }

    @MainActor
    private func toggleCaffeinate() async {
        guard !caffeinateBusy else { return }
        caffeinateBusy = true
        defer { caffeinateBusy = false }
        let next = !(activeAgyMachine?.caffeinate.enabled ?? false)
        let mid = selectedAgyMachineId.isEmpty ? activeAgyMachine?.machineId : selectedAgyMachineId
        do {
            let enabled = try await session.http.toggleAgyCaffeinate(enabled: next, machineId: mid)
            if let idx = agyMachines.firstIndex(where: { $0.machineId == activeAgyMachine?.machineId }) {
                agyMachines[idx].caffeinate.enabled = enabled
            }
            session.showToast(enabled ? L10n.t("已开启防休眠", "Keep-awake enabled") : L10n.t("已关闭防休眠", "Keep-awake disabled"))
        } catch {
            session.showToast(error.localizedDescription)
        }
    }

    @MainActor
    private func resolveTabURL(tab: PluginRuntimeWorkbenchTab, subPath: String? = nil, includeTicket: Bool = true) async -> URL? {
        let pairedOrigins = await session.http.currentPairedOrigins()
        let baseURL = await session.http.currentBaseURL()
        let basePath = subPath ?? tab.resolvedBasePath
        let ticketInfo: (ticket: String, url: String)? = if includeTicket {
            try? await session.http.issuePluginUiTicket(pluginId: tab.pluginId)
        } else {
            nil
        }
        let rawPath = (subPath == nil && ticketInfo?.url.isEmpty == false) ? ticketInfo!.url : basePath
        guard let abs = RokBotHTTPClient.resolvePairedHostURL(rawPath, pairedOrigins: pairedOrigins, relativeTo: baseURL),
              var comps = URLComponents(url: abs, resolvingAgainstBaseURL: false) else {
            return nil
        }
        var items = comps.queryItems ?? []
        func setQuery(_ name: String, _ value: String) {
            items.removeAll { $0.name == name }
            items.append(URLQueryItem(name: name, value: value))
        }
        setQuery("theme", effectiveTheme)
        setQuery("lang", effectiveLang)
        let mid = tab.pluginId == "agy-remote"
            ? (selectedAgyMachineId.isEmpty ? session.workbenchLaunchParams?.machineId : selectedAgyMachineId)
            : tab.pluginId == "coding-workbench"
                ? (selectedWbMachineId.isEmpty ? session.workbenchLaunchParams?.machineId : selectedWbMachineId)
                : session.workbenchLaunchParams?.machineId
        if let mid, !mid.isEmpty { setQuery("machine", mid) }
        if let prompt = session.workbenchLaunchParams?.prompt, !prompt.isEmpty {
            setQuery("prompt", prompt)
        }
        if includeTicket,
           let ticket = ticketInfo?.ticket, !ticket.isEmpty,
           RokBotHTTPClient.isPairedOriginURL(abs, pairedOrigins: pairedOrigins) {
            setQuery("ticket", ticket)
        } else {
            items.removeAll { $0.name.lowercased() == "ticket" }
        }
        if subPath == nil, let cid = session.workbenchLaunchParams?.conversationId, !cid.isEmpty {
            if !comps.path.contains("/c/") {
                let segAllowed = CharacterSet.urlPathAllowed.subtracting(CharacterSet(charactersIn: "/?#"))
                let encodedCid = cid.addingPercentEncoding(withAllowedCharacters: segAllowed) ?? cid
                comps.path = "\(comps.path.trimmingCharacters(in: CharacterSet(charactersIn: "/")))/c/\(encodedCid)"
                if !comps.path.hasPrefix("/") { comps.path = "/\(comps.path)" }
            }
        }
        if let pid = session.workbenchLaunchParams?.projectId, !pid.isEmpty {
            setQuery("project", pid)
        }
        comps.queryItems = items.isEmpty ? nil : items
        let built = comps.url ?? abs
        guard RokBotHTTPClient.isPairedOriginURL(built, pairedOrigins: pairedOrigins) else {
            return nil
        }
        return includeTicket ? built : WebViewURLPolicy.externalSanitizedURL(built)
    }

    @MainActor
    private func openExternal(tab: PluginRuntimeWorkbenchTab) async {
        if let url = await resolveTabURL(tab: tab, includeTicket: false) {
            openURL(WebViewURLPolicy.externalSanitizedURL(url))
        }
    }

    @MainActor
    private func openPort(_ port: AgyLanPortItem) async {
        let lanPath = (port.url?.hasPrefix("/__lan/") == true)
            ? "/plugins/agy-remote\(port.url!)"
            : "/plugins/agy-remote/__lan/127.0.0.1:\(port.port)/"
        guard let ticketTab = tabs.first(where: { $0.pluginId == "agy-remote" }) else { return }
        if let url = await resolveTabURL(tab: ticketTab, subPath: lanPath) {
            let pairedOrigins = await session.http.currentPairedOrigins()
            portSheetPanel = PluginPresentedWebPanel(title: ":\(port.port)", url: url, pairedOrigins: pairedOrigins)
        }
    }
}

// MARK: - Persistent Iframe Tab

private struct WorkbenchIframeTabView: View {
    @Bindable var session: AppSessionViewModel
    let tab: PluginRuntimeWorkbenchTab
    let machineId: String?
    let conversationId: String?
    let projectId: String?
    var prompt: String? = nil
    let theme: String
    let lang: String
    let reloadNonce: Int

    @Environment(\.colorScheme) private var scheme
    @State private var resolvedURL: URL? = nil
    @State private var pairedOrigins: [URL] = []
    @State private var loading: Bool = true
    @State private var errorMsg: String? = nil

    private var targetKey: String {
        "\(tab.id)|\(machineId ?? "")|\(conversationId ?? "")|\(projectId ?? "")|\(reloadNonce)"
    }

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        ZStack {
            if let errorMsg {
                VStack(spacing: 12) {
                    Text(L10n.t("工作台暂不可用", "Workbench Unavailable"))
                        .font(.system(size: 16, weight: .bold))
                        .foregroundStyle(p.textPrimary)
                    Text(errorMsg)
                        .font(.system(size: 13))
                        .foregroundStyle(p.textMuted)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 24)
                    HStack(spacing: 10) {
                        Button {
                            session.closeWorkbench()
                            session.isPluginsPresented = true
                        } label: {
                            Text(L10n.t("前往插件管理", "Open Plugins"))
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(p.accentText)
                                .padding(.horizontal, 16)
                                .frame(height: 34)
                                .background(p.accent)
                                .clipShape(Capsule())
                        }
                        .buttonStyle(.plain)

                        Button {
                            Task { await loadURL() }
                        } label: {
                            Text(L10n.t("重试", "Retry"))
                                .font(.system(size: 13, weight: .medium))
                                .foregroundStyle(p.textSecondary)
                                .padding(.horizontal, 16)
                                .frame(height: 34)
                                .background(p.bgSurface2)
                                .clipShape(Capsule())
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(24)
            } else {
                if let url = resolvedURL {
                    KeepAliveWorkbenchWebView(
                        url: url,
                        pairedOrigins: pairedOrigins,
                        theme: theme,
                        lang: lang,
                        onLoaded: { loading = false }
                    )
                    .ignoresSafeArea(edges: .bottom)
                }
                if loading {
                    HStack(spacing: 8) {
                        ProgressView()
                        Text(L10n.t("正在加载工作台…", "Loading workbench…"))
                            .font(.system(size: 13))
                            .foregroundStyle(p.textMuted)
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 10)
                    .background(p.bgPaper.opacity(0.9))
                    .clipShape(Capsule())
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(p.bgPaper)
        .task(id: targetKey) {
            await loadURL()
        }
    }

    @MainActor
    private func loadURL() async {
        loading = true
        errorMsg = nil
        do {
            let origins = await session.http.currentPairedOrigins()
            let baseURL = await session.http.currentBaseURL()
            pairedOrigins = origins
            let ticketInfo = try await session.http.issuePluginUiTicket(pluginId: tab.pluginId)
            let rawPath = ticketInfo.url.isEmpty ? tab.resolvedBasePath : ticketInfo.url
            guard let abs = RokBotHTTPClient.resolvePairedHostURL(rawPath, pairedOrigins: origins, relativeTo: baseURL),
                  var comps = URLComponents(url: abs, resolvingAgainstBaseURL: false) else {
                errorMsg = L10n.t("无法解析工作台地址。", "Could not resolve workbench URL.")
                loading = false
                return
            }
            if let conversationId, !conversationId.isEmpty, !comps.path.contains("/c/") {
                let clean = comps.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
                let segAllowed = CharacterSet.urlPathAllowed.subtracting(CharacterSet(charactersIn: "/?#"))
                let encodedCid = conversationId.addingPercentEncoding(withAllowedCharacters: segAllowed) ?? conversationId
                comps.path = "/\(clean)/c/\(encodedCid)"
            }
            var items = comps.queryItems ?? []
            func setQuery(_ name: String, _ value: String) {
                items.removeAll { $0.name == name }
                items.append(URLQueryItem(name: name, value: value))
            }
            setQuery("theme", theme)
            setQuery("lang", lang)
            if let machineId, !machineId.isEmpty { setQuery("machine", machineId) }
            if !ticketInfo.ticket.isEmpty, RokBotHTTPClient.isPairedOriginURL(abs, pairedOrigins: origins) {
                setQuery("ticket", ticketInfo.ticket)
            }
            if let projectId, !projectId.isEmpty { setQuery("project", projectId) }
            if let prompt, !prompt.isEmpty { setQuery("prompt", prompt) }
            comps.queryItems = items.isEmpty ? nil : items
            let built = comps.url ?? abs
            guard RokBotHTTPClient.isPairedOriginURL(built, pairedOrigins: origins) else {
                errorMsg = L10n.t("工作台地址未通过安全校验。", "Workbench URL failed origin verification.")
                loading = false
                return
            }
            resolvedURL = built
        } catch {
            errorMsg = L10n.t(
                "当前 Host 未安装或未启用该插件工作台，无法加载远程页面。",
                "This workbench plugin is not installed or enabled on the current Host."
            )
            loading = false
        }
    }
}

private struct KeepAliveWorkbenchWebView: UIViewRepresentable {
    let url: URL
    let pairedOrigins: [URL]
    let theme: String
    let lang: String
    let onLoaded: () -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(self, pairedOrigins: pairedOrigins)
    }

    func makeUIView(context: Context) -> WKWebView {
        let cfg = WKWebViewConfiguration()
        if RokBotHTTPClient.shouldUsePersistentPluginDataStore(url: url, pairedOrigins: pairedOrigins) {
            cfg.websiteDataStore = .default()
            cfg.allowsInlineMediaPlayback = true
        } else {
            cfg.websiteDataStore = .nonPersistent()
        }
        let webView = WKWebView(frame: .zero, configuration: cfg)
        webView.navigationDelegate = context.coordinator
        context.coordinator.loadedURL = url
        if RokBotHTTPClient.isAllowedWebViewNavigation(url: url, pairedOrigins: pairedOrigins) {
            webView.load(URLRequest(url: url))
        } else {
            onLoaded()
        }
        return webView
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {
        context.coordinator.parent = self
        let originsChanged = context.coordinator.pairedOrigins != pairedOrigins
        context.coordinator.pairedOrigins = pairedOrigins
        if context.coordinator.loadedURL != url || originsChanged {
            context.coordinator.loadedURL = url
            if RokBotHTTPClient.isAllowedWebViewNavigation(url: url, pairedOrigins: pairedOrigins) {
                uiView.load(URLRequest(url: url))
            } else {
                onLoaded()
            }
        } else if context.coordinator.lastTheme != theme || context.coordinator.lastLang != lang {
            context.coordinator.pushTheme(to: uiView)
        }
    }

    final class Coordinator: NSObject, WKNavigationDelegate {
        var parent: KeepAliveWorkbenchWebView
        var pairedOrigins: [URL]
        var loadedURL: URL?
        var lastTheme: String = ""
        var lastLang: String = ""

        init(_ parent: KeepAliveWorkbenchWebView, pairedOrigins: [URL]) {
            self.parent = parent
            self.pairedOrigins = pairedOrigins
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            parent.onLoaded()
            pushTheme(to: webView)
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            parent.onLoaded()
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            parent.onLoaded()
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

        func pushTheme(to webView: WKWebView) {
            lastTheme = parent.theme
            lastLang = parent.lang
            let js = "window.postMessage({type:'rokbot:theme',theme:'\(parent.theme)',lang:'\(parent.lang)'},'*');"
            webView.evaluateJavaScript(js, completionHandler: nil)
        }
    }
}

// MARK: - Local Dev Ports Grid

private struct WorkbenchPortsGridView: View {
    @Bindable var session: AppSessionViewModel
    let active: Bool
    let machineId: String?
    let reloadNonce: Int
    let onOpenPort: (AgyLanPortItem) -> Void

    @Environment(\.colorScheme) private var scheme
    @State private var ports: [AgyLanPortItem] = []
    @State private var loading: Bool = false

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                HStack {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(L10n.t("本地开发端口预览", "Local Dev Port Preview"))
                            .font(.system(size: 16, weight: .bold))
                            .foregroundStyle(p.textPrimary)
                        Text(L10n.t(
                            "通过 RokBot 安全隧道直接访问目标电脑上的本地 Web 服务",
                            "Preview local web services on the target machine over the RokBot tunnel"
                        ))
                        .font(.system(size: 12.5))
                        .foregroundStyle(p.textMuted)
                    }
                    Spacer()
                    if loading { ProgressView() }
                }

                if ports.isEmpty {
                    Text(loading
                         ? L10n.t("正在扫描本地端口…", "Scanning local ports…")
                         : L10n.t("暂未检测到运行中的本地 Web 服务", "No running local web services detected"))
                        .font(.system(size: 13))
                        .foregroundStyle(p.textMuted)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 36)
                        .background(p.bgCard)
                        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(p.borderSubtle, lineWidth: 1))
                } else {
                    LazyVGrid(columns: [GridItem(.flexible(), spacing: 10), GridItem(.flexible(), spacing: 10)], spacing: 10) {
                        ForEach(ports) { port in
                            Button {
                                RokBotHaptics.tick()
                                onOpenPort(port)
                            } label: {
                                VStack(alignment: .leading, spacing: 6) {
                                    HStack {
                                        Text(":\(port.port)")
                                            .font(.system(size: 15, weight: .bold, design: .monospaced))
                                            .foregroundStyle(p.textPrimary)
                                        Spacer()
                                        Image(systemName: "arrow.up.right.square")
                                            .font(.system(size: 12))
                                            .foregroundStyle(p.textMuted)
                                    }
                                    Text(port.title ?? port.process ?? L10n.t("本地服务", "Local Service"))
                                        .font(.system(size: 12.5, weight: .medium))
                                        .foregroundStyle(p.textSecondary)
                                        .lineLimit(1)
                                }
                                .padding(14)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(p.bgCard)
                                .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                                .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(p.borderSubtle, lineWidth: 1))
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            }
            .padding(16)
        }
        .background(p.bgPaper)
        .task(id: "\(active)|\(machineId ?? "")|\(reloadNonce)") {
            guard active else { return }
            loading = true
            defer { loading = false }
            ports = (try? await session.http.getAgyLanPorts(machineId: machineId)) ?? []
        }
    }
}

/// Exact match for Desktop's `lucide-react` `<Terminal />` (`>_`) icon.
struct LucideTerminalIcon: View {
    var lineWidth: CGFloat = 2.0

    var body: some View {
        GeometryReader { geo in
            let scale = min(geo.size.width, geo.size.height) / 24.0
            let dx = (geo.size.width - 24.0 * scale) * 0.5
            let dy = (geo.size.height - 24.0 * scale) * 0.5
            Path { path in
                path.move(to: CGPoint(x: dx + 4.0 * scale, y: dy + 17.0 * scale))
                path.addLine(to: CGPoint(x: dx + 10.0 * scale, y: dy + 11.0 * scale))
                path.addLine(to: CGPoint(x: dx + 4.0 * scale, y: dy + 5.0 * scale))
                path.move(to: CGPoint(x: dx + 12.0 * scale, y: dy + 19.0 * scale))
                path.addLine(to: CGPoint(x: dx + 20.0 * scale, y: dy + 19.0 * scale))
            }
            .stroke(style: StrokeStyle(lineWidth: max(1.0, lineWidth * scale), lineCap: .round, lineJoin: .round))
        }
        .aspectRatio(1, contentMode: .fit)
    }
}
