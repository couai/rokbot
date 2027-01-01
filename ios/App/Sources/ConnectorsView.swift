import AuthenticationServices
import RokBotCore
import SwiftUI

// MARK: - Unified Marketplace Entry Points

struct ConnectorsView: View {
    @Bindable var session: AppSessionViewModel
    var embeddedInNavigation: Bool = false
    var initialAgentId: String? = nil
    var onOpenComputers: (() -> Void)? = nil

    var body: some View {
        UnifiedMarketplaceView(
            session: session,
            embeddedInNavigation: embeddedInNavigation,
            initialAgentId: initialAgentId,
            initialChip: .all,
            onOpenComputers: onOpenComputers
        )
    }
}

enum MarketplaceChip: Hashable, Identifiable {
    case all
    case device
    case extensions
    case category(ConnectorCategory)

    var id: String {
        switch self {
        case .all: return "all"
        case .device: return "device"
        case .extensions: return "extensions"
        case .category(let cat): return "cat-\(cat.rawValue)"
        }
    }

    var title: String {
        switch self {
        case .all: return L10n.t("全部", "All")
        case .device: return L10n.t("设备与桌面", "Device")
        case .extensions: return L10n.t("扩展插件", "Extensions")
        case .category(let cat): return cat.title
        }
    }

    var icon: String {
        switch self {
        case .all: return "square.grid.2x2"
        case .device: return "desktopcomputer"
        case .extensions: return "puzzlepiece.extension"
        case .category(let cat): return cat.systemImage
        }
    }
}

enum MarketplaceRoute: Hashable {
    case yours
    case shelf(MarketplaceShelf)
}

struct MarketplaceShelf: Identifiable, Hashable {
    let id: String
    let title: String
    let subtitle: String?
    let entries: [MarketplaceShelfEntry]
}

enum MarketplaceShelfEntry: Identifiable, Hashable {
    case connector(ConnectorCatalogItem)
    case plugin(MarketplacePlugin)

    var id: String {
        switch self {
        case .connector(let c): return "conn:\(c.id)"
        case .plugin(let p): return "plug:\(p.id)"
        }
    }
}

enum ConnectorSheetTarget: Identifiable {
    case installed(InstalledConnector)
    case catalog(ConnectorCatalogItem)

    var id: String {
        switch self {
        case .installed(let c): return "inst:\(c.id)"
        case .catalog(let item): return "cat:\(item.id)"
        }
    }
}

struct UnifiedMarketplaceView: View {
    @Bindable var session: AppSessionViewModel
    var embeddedInNavigation: Bool = false
    var initialAgentId: String? = nil
    var initialChip: MarketplaceChip = .all
    var onOpenComputers: (() -> Void)? = nil

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme

    @State private var vm: ConnectorsViewModel
    @State private var plugins: [MarketplacePlugin] = []
    @State private var searchQuery: String = ""
    @State private var selectedChip: MarketplaceChip = .all
    @State private var routePath: [MarketplaceRoute] = []
    @State private var showYoursPush: Bool = false
    @State private var activeShelfPush: MarketplaceShelf? = nil

    @State private var activeConnectorSheet: ConnectorSheetTarget? = nil
    @State private var configuringPlugin: MarketplacePlugin? = nil
    @State private var showCustomMCPSheet = false
    @State private var showImportAppSheet = false
    @State private var showCustomStudio = false
    @State private var uninstallingPlugin: MarketplacePlugin? = nil
    @State private var isUninstallingPlugin = false
    @State private var webPanel: PluginPresentedWebPanel? = nil
    @State private var busyPluginId: String? = nil

    @State private var offlineLoadError: String? = nil
    @State private var botPermissions: BotToolPermissions? = nil
    @State private var customPermissionConnectorIds: Set<String> = []
    @State private var oauthFallbackNotice: String? = nil
    @State private var oauthPresenter = OAuthWebSessionPresenter()

    init(
        session: AppSessionViewModel,
        embeddedInNavigation: Bool = false,
        initialAgentId: String? = nil,
        initialChip: MarketplaceChip = .all,
        onOpenComputers: (() -> Void)? = nil
    ) {
        self.session = session
        self.embeddedInNavigation = embeddedInNavigation
        self.initialAgentId = initialAgentId
        self.initialChip = initialChip
        self.onOpenComputers = onOpenComputers
        _vm = State(initialValue: ConnectorsViewModel(session: session))
        _selectedChip = State(initialValue: initialChip)
    }

    private func navigateToComputers() {
        if let onOpenComputers {
            onOpenComputers()
        } else {
            dismiss()
            session.settingsDeepLinkAnchor = "computers"
            session.isSettingsPresented = true
        }
    }

    private var visiblePlugins: [MarketplacePlugin] {
        plugins.filter { $0.id != "cua-driver" && !$0.id.hasPrefix("mcp-") }
    }

    private var needsAuthConnectors: [InstalledConnector] {
        vm.installed.filter { Self.connectorNeedsAuth($0) }
    }

    private var yoursCount: Int {
        vm.installed.count + visiblePlugins.filter(\.installed).count
    }

    static func connectorNeedsAuth(_ conn: InstalledConnector) -> Bool {
        let s = conn.status.lowercased()
        if s == "needs_auth" || s == "needs-auth" || s == "auth_required" || s == "unauthorized" || s == "error" {
            return true
        }
        if let err = conn.error, !err.isEmpty { return true }
        if conn.kind.lowercased().contains("oauth") && conn.accounts.isEmpty {
            return true
        }
        return false
    }

    private func reloadAll() async {
        offlineLoadError = nil
        do {
            _ = try await session.http.getConnectors()
        } catch {
            offlineLoadError = error.localizedDescription
        }
        await vm.loadAll()
        if let fetchedPlugins = try? await session.http.getPluginMarketplace() {
            plugins = fetchedPlugins
        }

        var customIds: Set<String> = []
        if let aid = initialAgentId, !aid.isEmpty,
           let perms = try? await session.http.getBotToolPermissions(agentId: aid) {
            botPermissions = perms
            for (cid, level) in perms.connectors where level != perms.defaultLevel {
                customIds.insert(cid.lowercased())
            }
        }
        for conn in vm.installed where !conn.disabledTools.isEmpty || conn.tools.contains(where: { !$0.enabled }) {
            customIds.insert(conn.id.lowercased())
        }
        customPermissionConnectorIds = customIds
    }

    private var previewShelves: [MarketplaceShelf] {
        let appCatalog = vm.catalog.filter { $0.category != .local }
        let localCatalog = vm.catalog.filter { $0.category == .local }
        var shelves: [MarketplaceShelf] = []

        // 1. For You: mix top official apps and featured plugins
        var forYou: [MarketplaceShelfEntry] = appCatalog.prefix(4).map { .connector($0) }
        if !visiblePlugins.isEmpty {
            forYou.append(contentsOf: visiblePlugins.prefix(2).map { .plugin($0) })
        }
        let forYouConnectorIds = Set(appCatalog.prefix(3).map(\.id))
        if !forYou.isEmpty {
            shelves.append(MarketplaceShelf(
                id: "for-you",
                title: L10n.t("为你推荐", "For You"),
                subtitle: L10n.t("常用应用与效率工具", "Recommended apps & tools"),
                entries: forYou
            ))
        }

        // 2. Team / Collaboration: prioritize communication connectors before office tools
        let commTeam = appCatalog.filter { $0.category == .comm }
        let officeTeam = appCatalog.filter { $0.category == .office }
        let teamApps = commTeam + officeTeam
        if !teamApps.isEmpty {
            shelves.append(MarketplaceShelf(
                id: "team",
                title: L10n.t("团队协作", "Team"),
                subtitle: nil,
                entries: teamApps.map { .connector($0) }
            ))
        }

        // 3. Featured: diversify beyond For You top items when enough official apps exist
        let allOfficial = appCatalog.filter(\.official)
        let distinctFeatured = allOfficial.filter { !forYouConnectorIds.contains($0.id) }
        let featuredApps = distinctFeatured.isEmpty ? allOfficial : (distinctFeatured + allOfficial.filter { forYouConnectorIds.contains($0.id) })
        if !featuredApps.isEmpty {
            shelves.append(MarketplaceShelf(
                id: "featured",
                title: L10n.t("精选集成", "Featured"),
                subtitle: nil,
                entries: featuredApps.map { .connector($0) }
            ))
        }

        // 4. Popular: start after Featured/For You overlap
        let popularCandidates = Array(appCatalog.dropFirst(4))
        let popularEntries: [MarketplaceShelfEntry] = (popularCandidates.isEmpty ? appCatalog : popularCandidates)
            .prefix(6)
            .map { .connector($0) }
        if !popularEntries.isEmpty {
            shelves.append(MarketplaceShelf(
                id: "popular",
                title: L10n.t("热门推荐", "Popular"),
                subtitle: nil,
                entries: popularEntries
            ))
        }

        // 5. Extensions & Plugins
        if !visiblePlugins.isEmpty {
            shelves.append(MarketplaceShelf(
                id: "extensions",
                title: L10n.t("扩展与主题插件", "Extensions & Plugins"),
                subtitle: nil,
                entries: visiblePlugins.map { .plugin($0) }
            ))
        }

        // 6. Local MCP & Dev
        let devAndLocal = appCatalog.filter { $0.category == .dev || $0.category == .data } + localCatalog
        if !devAndLocal.isEmpty {
            shelves.append(MarketplaceShelf(
                id: "dev-local",
                title: L10n.t("开发与本地 MCP", "Developer & Local MCP"),
                subtitle: nil,
                entries: devAndLocal.map { .connector($0) }
            ))
        }

        return shelves
    }

    private var allChips: [MarketplaceChip] {
        var chips: [MarketplaceChip] = [.all, .device, .extensions]
        for cat in ConnectorCategory.filterTabs {
            chips.append(.category(cat))
        }
        chips.append(.category(.local))
        return chips
    }

    private var filteredSearchEntries: [MarketplaceShelfEntry] {
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let matchingConnectors = vm.catalog.filter { item in
            switch selectedChip {
            case .all:
                break
            case .device:
                if item.category != .local { return false }
            case .extensions:
                return false
            case .category(let cat):
                if item.category != cat { return false }
            }
            guard !q.isEmpty else { return true }
            return item.name.lowercased().contains(q)
                || item.description.lowercased().contains(q)
                || item.tags.contains(where: { $0.lowercased().contains(q) })
        }.map { MarketplaceShelfEntry.connector($0) }

        let matchingPlugins: [MarketplaceShelfEntry]
        if selectedChip == .all || selectedChip == .extensions {
            matchingPlugins = visiblePlugins.filter { plugin in
                guard !q.isEmpty else { return true }
                let hay = "\(plugin.id) \(plugin.name.zh) \(plugin.name.en) \(plugin.description.zh) \(plugin.description.en)".lowercased()
                return hay.contains(q)
            }.map { MarketplaceShelfEntry.plugin($0) }
        } else {
            matchingPlugins = []
        }

        return matchingConnectors + matchingPlugins
    }

    var body: some View {
        let _ = session.language
        let content = mainContent
        Group {
            if embeddedInNavigation {
                content
                    .navigationDestination(isPresented: $showYoursPush) {
                        yoursDestination
                            .enableInteractivePopGesture()
                    }
                    .navigationDestination(item: $activeShelfPush) { shelf in
                        shelfDestination(shelf)
                            .enableInteractivePopGesture()
                    }
            } else {
                NavigationStack(path: $routePath) {
                    content
                        .navigationDestination(for: MarketplaceRoute.self) { route in
                            switch route {
                            case .yours:
                                yoursDestination
                                    .enableInteractivePopGesture()
                            case .shelf(let shelf):
                                shelfDestination(shelf)
                                    .enableInteractivePopGesture()
                            }
                        }
                }
            }
        }
        .onDisappear {
            oauthPresenter.cancel()
        }
    }

    @ViewBuilder
    private var mainContent: some View {
        let p = RokBotPalette.forScheme(scheme)
        let accent = PluginVisualHelper.accentColor(session: session, fallback: p.accent)

        VStack(spacing: 0) {
            if !embeddedInNavigation {
                HStack(spacing: 10) {
                    CircleIconButton(systemName: "xmark", accessibilityLabel: L10n.t("关闭", "Close")) {
                        dismiss()
                    }
                    Spacer()
                    Text(L10n.t("应用与插件市场", "Marketplace"))
                        .font(.system(size: RokBotType.headerTitleSize, weight: RokBotType.headerTitleWeight))
                        .foregroundStyle(p.textPrimary)
                    Spacer()
                    yoursPillButton(palette: p)
                }
                .padding(.horizontal, RokBotPad.headerHorizontal)
                .padding(.vertical, RokBotPad.headerVertical)
            }

            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    // Search Bar
                    HStack(spacing: 8) {
                        Image(systemName: "magnifyingglass")
                            .font(.system(size: 14))
                            .foregroundStyle(p.textMuted)
                        TextField(
                            L10n.t("搜索应用、MCP、桌面工具或插件…", "Search apps, MCP, device tools or plugins…"),
                            text: $searchQuery
                        )
                        .font(.system(size: 15))
                        .foregroundStyle(p.textPrimary)
                        if !searchQuery.isEmpty {
                            Button { searchQuery = "" } label: {
                                Image(systemName: "xmark.circle.fill")
                                    .foregroundStyle(p.textMuted)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 12)
                    .frame(height: 42)
                    .background(p.bgSurface2)
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))

                    // Horizontal Chips (All / Device / Extensions + categories)
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(allChips) { chip in
                                let selected = selectedChip == chip
                                Button {
                                    RokBotHaptics.tick()
                                    withAnimation(RokBotMotion.tactile) {
                                        selectedChip = chip
                                    }
                                } label: {
                                    HStack(spacing: 5) {
                                        Image(systemName: chip.icon)
                                            .font(.system(size: 11, weight: .semibold))
                                        Text(chip.title)
                                            .font(.system(size: 12.5, weight: selected ? .bold : .medium))
                                    }
                                    .foregroundStyle(selected ? p.accentText : p.textPrimary)
                                    .padding(.horizontal, 12)
                                    .frame(height: 32)
                                    .background(selected ? p.accent : p.bgCard)
                                    .clipShape(Capsule())
                                    .overlay(Capsule().stroke(selected ? Color.clear : p.border, lineWidth: 1))
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }

                    if let offlineErr = offlineLoadError {
                        offlineBanner(offlineErr, palette: p)
                    }

                    if let err = vm.errorMessage {
                        Text(err)
                            .font(.system(size: 13))
                            .foregroundStyle(p.danger)
                            .padding(12)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(p.danger.opacity(0.1))
                            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    }

                    if !searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || selectedChip != .all {
                        if selectedChip == .device && searchQuery.isEmpty {
                            nativeComputersLinkCard(palette: p)
                        }
                        if selectedChip == .extensions && searchQuery.isEmpty {
                            PluginSlotRenderer(
                                slot: PluginSlotLocation.settingsPanel,
                                session: session,
                                onInsertText: { txt in
                                    UIPasteboard.general.string = txt
                                    session.showToast(L10n.t("已复制模板到剪贴板", "Template copied to clipboard"))
                                }
                            )
                        }

                        if filteredSearchEntries.isEmpty {
                            ContentUnavailableView(
                                L10n.t("没有匹配的结果", "No matching items"),
                                systemImage: "magnifyingglass"
                            )
                            .padding(.top, 20)
                        } else {
                            RokBotCardGroup {
                                ForEach(Array(filteredSearchEntries.enumerated()), id: \.element.id) { idx, entry in
                                    if idx > 0 { RokBotDivider() }
                                    marketplaceEntryRow(entry, palette: p, accent: accent)
                                }
                            }
                        }
                    } else {
                        // All Default View: 4-row Preview Shelves
                        ForEach(previewShelves) { shelf in
                            shelfPreviewSection(shelf, palette: p, accent: accent)
                        }
                    }
                }
                .padding(.horizontal, 16)
                .padding(.top, 6)
                .padding(.bottom, 32)
            }
            .refreshable {
                await reloadAll()
            }
        }
        .background(p.bgPaper.ignoresSafeArea())
        .navigationTitle(embeddedInNavigation ? L10n.t("应用与插件市场", "Marketplace") : "")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if embeddedInNavigation {
                ToolbarItem(placement: .topBarTrailing) {
                    yoursPillButton(palette: p)
                }
            }
        }
        .task { await reloadAll() }
        .sheet(item: $activeConnectorSheet) { target in
            ConnectorSheet(target: target, vm: vm)
        }
        .sheet(item: $configuringPlugin) { plugin in
            PluginConfigSheet(plugin: plugin, session: session, accent: accent) {
                Task {
                    await session.refreshPluginRuntime()
                    await reloadAll()
                }
            }
        }
        .sheet(isPresented: $showCustomMCPSheet) {
            CustomMCPSheet(vm: vm)
        }
        .sheet(isPresented: $showImportAppSheet) {
            ImportRokBotAppSheet(vm: vm)
        }
        .sheet(isPresented: $showCustomStudio) {
            CustomPluginStudioSheet(session: session) {
                Task {
                    await session.refreshPluginRuntime()
                    await reloadAll()
                }
            }
        }
        .sheet(item: $webPanel) { panel in
            PluginSandboxedPanelSheet(title: panel.title, url: panel.url, pairedOrigins: panel.pairedOrigins)
        }
    }

    private var yoursDestination: some View {
        PluginsYoursView(
            session: session,
            vm: vm,
            plugins: visiblePlugins,
            botPermissions: botPermissions,
            customPermissionConnectorIds: customPermissionConnectorIds,
            onOpenConnector: { conn in
                activeConnectorSheet = .installed(conn)
            },
            onOpenPluginConfig: { plugin in
                configuringPlugin = plugin
            },
            onOpenPluginPanel: { plugin in
                Task { await openPluginUi(plugin) }
            },
            onOpenComputers: { navigateToComputers() },
            onReload: { await reloadAll() }
        )
    }

    private func shelfDestination(_ shelf: MarketplaceShelf) -> some View {
        MarketplaceShelfView(
            shelf: shelf,
            vm: vm,
            session: session,
            busyPluginId: busyPluginId,
            onTapConnector: { item in
                if let installed = vm.isInstalled(item) {
                    activeConnectorSheet = .installed(installed)
                } else {
                    activeConnectorSheet = .catalog(item)
                }
            },
            onInlineConnectorAction: { item in
                Task { await inlineConnectOrInstallConnector(item) }
            },
            onInstallPlugin: { plugin in
                Task { await installPlugin(plugin) }
            },
            onTogglePlugin: { plugin, enabled in
                Task { await togglePlugin(plugin, enabled: enabled) }
            },
            onConfigurePlugin: { plugin in
                configuringPlugin = plugin
            }
        )
    }

    private func yoursPillButton(palette p: RokBotPalette) -> some View {
        Button {
            RokBotHaptics.lightClick()
            if embeddedInNavigation {
                showYoursPush = true
            } else {
                routePath.append(.yours)
            }
        } label: {
            HStack(spacing: 5) {
                if !needsAuthConnectors.isEmpty {
                    Circle()
                        .fill(p.warning)
                        .frame(width: 7, height: 7)
                }
                Text(L10n.t("已安装", "Yours"))
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(p.textPrimary)
                if yoursCount > 0 {
                    Text("\(yoursCount)")
                        .font(.system(size: 11.5, weight: .bold).monospacedDigit())
                        .foregroundStyle(p.textSecondary)
                }
            }
            .padding(.horizontal, 12)
            .frame(height: 34)
            .background(p.bgCard)
            .clipShape(Capsule())
            .overlay(Capsule().stroke(p.border, lineWidth: RokBotSize.border))
        }
        .buttonStyle(RokBotTactileButtonStyle())
    }

    private func nativeComputersLinkCard(palette p: RokBotPalette) -> some View {
        Button {
            RokBotHaptics.lightClick()
            navigateToComputers()
        } label: {
            HStack(spacing: 12) {
                ZStack {
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .fill(Color(rokHex: "#06B6D4").opacity(scheme == .dark ? 0.22 : 0.14))
                        .frame(width: 46, height: 46)
                    Image(systemName: "desktopcomputer")
                        .font(.system(size: 20, weight: .semibold))
                        .foregroundStyle(Color(rokHex: "#06B6D4"))
                }

                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(L10n.t("电脑与桌面控制（内置）", "Computers & Desktop Control (Built-in)"))
                            .font(.system(size: 14.5, weight: .bold))
                            .foregroundStyle(p.textPrimary)
                            .lineLimit(1)
                        Text(vm.cuaStatus.running ? L10n.t("已就绪", "Active") : L10n.t("已暂停", "Paused"))
                            .font(.system(size: 10, weight: .bold))
                            .foregroundStyle(vm.cuaStatus.running ? p.success : p.textMuted)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background((vm.cuaStatus.running ? p.success : p.textMuted).opacity(0.14))
                            .clipShape(Capsule())
                    }
                    Text("\(vm.desktopComputers.filter(\.connected).count) " + L10n.t("台在线 · 已内化为系统能力 · 前往「设置 → 电脑」管理与急停", "online · Built-in capability · Manage in Settings → Computers"))
                        .font(.system(size: 12))
                        .foregroundStyle(p.textSecondary)
                        .lineLimit(2)
                }

                Spacer(minLength: 4)

                Image(systemName: "chevron.right")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(p.textMuted)
            }
            .padding(14)
            .background(p.bgCard)
            .clipShape(RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous)
                    .stroke(p.border, lineWidth: RokBotSize.border)
            )
        }
        .buttonStyle(.plain)
    }

    private func shelfPreviewSection(_ shelf: MarketplaceShelf, palette p: RokBotPalette, accent: Color) -> some View {
        let previewRows = Array(shelf.entries.prefix(6))
        return VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text(shelf.title)
                    .font(.system(size: 15, weight: .bold))
                    .foregroundStyle(p.textPrimary)
                Spacer()
                if shelf.entries.count > 4 {
                    Button {
                        RokBotHaptics.lightClick()
                        if embeddedInNavigation {
                            activeShelfPush = shelf
                        } else {
                            routePath.append(.shelf(shelf))
                        }
                    } label: {
                        HStack(spacing: 3) {
                            Text(L10n.t("查看全部", "View all"))
                                .font(.system(size: 13, weight: .medium))
                            Image(systemName: "chevron.right")
                                .font(.system(size: 11, weight: .semibold))
                        }
                        .foregroundStyle(p.textSecondary)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 4)

            ScrollView(.horizontal, showsIndicators: false) {
                LazyHStack(spacing: 10) {
                    ForEach(previewRows) { entry in
                        marketplaceShelfCard(entry, palette: p, accent: accent)
                            .frame(width: 236)
                    }
                }
                .scrollTargetLayout()
                .padding(.horizontal, 2)
            }
            .scrollTargetBehavior(.viewAligned)
        }
    }

    @ViewBuilder
    private func marketplaceShelfCard(_ entry: MarketplaceShelfEntry, palette p: RokBotPalette, accent: Color) -> some View {
        VStack(spacing: 0) {
            marketplaceEntryRow(entry, palette: p, accent: accent)
        }
        .background(p.bgCard)
        .clipShape(RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous)
                .stroke(p.border, lineWidth: RokBotSize.border)
        )
    }

    @ViewBuilder
    private func marketplaceEntryRow(_ entry: MarketplaceShelfEntry, palette p: RokBotPalette, accent: Color) -> some View {
        switch entry {
        case .connector(let item):
            let installed = vm.isInstalled(item)
            let isBusy = vm.busyCatalogIds.contains(item.id) || vm.authorizingConnectorId == item.id
            MarketplaceConnectorRow(
                item: item,
                installed: installed,
                busy: isBusy,
                palette: p,
                onTap: {
                    if let installed {
                        activeConnectorSheet = .installed(installed)
                    } else {
                        activeConnectorSheet = .catalog(item)
                    }
                },
                onInlineAction: {
                    Task { await inlineConnectOrInstallConnector(item) }
                }
            )
        case .plugin(let plugin):
            MarketplacePluginRow(
                plugin: plugin,
                busy: busyPluginId == plugin.id,
                palette: p,
                accent: accent,
                onInstall: { Task { await installPlugin(plugin) } },
                onToggle: { enabled in Task { await togglePlugin(plugin, enabled: enabled) } },
                onConfigure: { configuringPlugin = plugin }
            )
        }
    }

    private func offlineBanner(_ offlineErr: String, palette p: RokBotPalette) -> some View {
        HStack(spacing: 10) {
            Image(systemName: "icloud.slash")
                .font(.system(size: 18))
                .foregroundStyle(p.danger)
            VStack(alignment: .leading, spacing: 2) {
                Text(L10n.t("无法连接 Host", "Host unreachable"))
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(p.textPrimary)
                Text(offlineErr)
                    .font(.system(size: 12))
                    .foregroundStyle(p.textSecondary)
                    .lineLimit(2)
            }
            Spacer()
            Button {
                RokBotHaptics.lightClick()
                Task { await reloadAll() }
            } label: {
                Text(L10n.t("重试", "Retry"))
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(p.accentText)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 7)
                    .background(p.accent)
                    .clipShape(Capsule())
            }
            .buttonStyle(.plain)
        }
        .padding(14)
        .background(p.danger.opacity(scheme == .dark ? 0.16 : 0.08))
        .clipShape(RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous)
                .stroke(p.danger.opacity(0.35), lineWidth: 1)
        )
    }

    private func inlineConnectOrInstallConnector(_ item: ConnectorCatalogItem) async {
        if let installed = vm.isInstalled(item) {
            activeConnectorSheet = .installed(installed)
            return
        }
        if item.authType == "oauth" {
            await vm.installFromCatalog(item)
            let start = await vm.beginOAuthAuthorization(connectorId: item.id)
            if let urlStr = start?.authorizationUrl,
               let authURL = URL(string: urlStr),
               !(start?.requiresManualConfig ?? true) {
                let callbackURL = await oauthPresenter.authenticate(url: authURL, callbackScheme: RokBotOAuthCallbackParser.callbackScheme)
                if let callbackURL {
                    let ok = await vm.completeOAuthCallback(callbackURL, connectorId: item.id)
                    if ok {
                        RokBotHaptics.confirm()
                    } else {
                        RokBotHaptics.reject()
                    }
                }
            } else {
                // Graceful fallback to manual config inside ConnectorSheet
                if let installed = vm.isInstalled(item) {
                    activeConnectorSheet = .installed(installed)
                } else {
                    activeConnectorSheet = .catalog(item)
                }
                if let msg = start?.message, !msg.isEmpty {
                    session.showToast(msg)
                }
            }
        } else if item.authType == "none" {
            await vm.installFromCatalog(item)
            RokBotHaptics.confirm()
        } else {
            activeConnectorSheet = .catalog(item)
        }
    }

    private func installPlugin(_ plugin: MarketplacePlugin) async {
        busyPluginId = plugin.id
        defer { busyPluginId = nil }
        do {
            try await session.http.installPlugin(machineId: nil, pluginId: plugin.id)
            RokBotHaptics.confirm()
            session.showToast(L10n.t("已安装 \(plugin.name.localized)", "Installed \(plugin.name.localized)"))
            await session.refreshPluginRuntime()
            await reloadAll()
        } catch {
            RokBotHaptics.reject()
            session.showToast(error.localizedDescription)
        }
    }

    private func togglePlugin(_ plugin: MarketplacePlugin, enabled: Bool) async {
        busyPluginId = plugin.id
        defer { busyPluginId = nil }
        do {
            try await session.http.togglePlugin(machineId: plugin.machineId, pluginId: plugin.id, enabled: enabled)
            RokBotHaptics.tick()
            await session.refreshPluginRuntime()
            await reloadAll()
        } catch {
            RokBotHaptics.reject()
            session.showToast(error.localizedDescription)
        }
    }

    private func openPluginUi(_ plugin: MarketplacePlugin) async {
        do {
            let ticket = try await session.http.issuePluginUiTicket(pluginId: plugin.id)
            let pairedOrigins = await session.http.pairedOriginURLs()
            if let url = await session.http.resolvePairedOriginURL(pathOrUrl: ticket.url) {
                webPanel = PluginPresentedWebPanel(
                    title: plugin.name.localized,
                    url: url,
                    pairedOrigins: pairedOrigins
                )
            } else {
                session.showToast(L10n.t("插件面板地址未通过安全校验", "Plugin panel URL blocked by origin policy"))
            }
        } catch {
            session.showToast(error.localizedDescription)
        }
    }
}

// MARK: - 72pt Marketplace Rows

private struct MarketplaceConnectorRow: View {
    let item: ConnectorCatalogItem
    let installed: InstalledConnector?
    var busy: Bool = false
    let palette: RokBotPalette
    let onTap: () -> Void
    var onInlineAction: (() -> Void)? = nil

    var body: some View {
        HStack(spacing: 10) {
            Button {
                RokBotHaptics.lightClick()
                onTap()
            } label: {
                HStack(spacing: 10) {
                    BrandLogoTile(id: item.id, name: item.name, size: 36)

                    VStack(alignment: .leading, spacing: 1.5) {
                        HStack(spacing: 5) {
                            Text(item.name)
                                .font(.system(size: 14, weight: .semibold))
                                .foregroundStyle(palette.textPrimary)
                                .lineLimit(1)
                                .layoutPriority(1)
                            Text(item.category.title)
                                .font(.system(size: 9.5, weight: .medium))
                                .foregroundStyle(palette.textSecondary)
                                .lineLimit(1)
                                .padding(.horizontal, 5)
                                .padding(.vertical, 1.5)
                                .background(palette.bgSurface2)
                                .clipShape(Capsule())
                        }
                        Text(item.description)
                            .font(.system(size: 11.5))
                            .foregroundStyle(palette.textSecondary)
                            .lineLimit(2)
                    }
                    Spacer(minLength: 4)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            Button {
                RokBotHaptics.lightClick()
                if let onInlineAction {
                    onInlineAction()
                } else {
                    onTap()
                }
            } label: {
                Group {
                    if installed != nil {
                        Text(L10n.t("管理", "Manage"))
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(palette.textPrimary)
                            .padding(.horizontal, 10)
                            .frame(height: 26)
                            .background(palette.bgSurface2)
                            .clipShape(Capsule())
                    } else {
                        HStack(spacing: 4) {
                            if busy {
                                ProgressView()
                                    .scaleEffect(0.65)
                                    .tint(palette.accentText)
                            }
                            Text(item.authType == "oauth" ? L10n.t("连接", "Connect") : L10n.t("安装", "Install"))
                                .font(.system(size: 11.5, weight: .bold))
                        }
                        .foregroundStyle(palette.accentText)
                        .padding(.horizontal, 10)
                        .frame(height: 26)
                        .background(palette.accent)
                        .clipShape(Capsule())
                    }
                }
            }
            .buttonStyle(.plain)
            .disabled(busy)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .frame(minHeight: 54)
    }
}

private struct MarketplacePluginRow: View {
    let plugin: MarketplacePlugin
    let busy: Bool
    let palette: RokBotPalette
    let accent: Color
    let onInstall: () -> Void
    let onToggle: (Bool) -> Void
    let onConfigure: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            BrandLogoTile(id: plugin.id, name: plugin.name.localized, size: 36)

            VStack(alignment: .leading, spacing: 1.5) {
                HStack(spacing: 5) {
                    Text(plugin.name.localized)
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(palette.textPrimary)
                        .lineLimit(1)
                        .layoutPriority(1)
                    Text("v\(plugin.version)")
                        .font(.system(size: 9.5, design: .monospaced))
                        .foregroundStyle(palette.textMuted)
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                }
                Text(plugin.description.localized)
                    .font(.system(size: 11.5))
                    .foregroundStyle(palette.textSecondary)
                    .lineLimit(2)
            }

            Spacer(minLength: 4)

            if plugin.installed {
                if !plugin.configSchema.isEmpty {
                    Button(action: onConfigure) {
                        Text(L10n.t("配置", "Config"))
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(palette.textPrimary)
                            .padding(.horizontal, 9)
                            .frame(height: 26)
                            .background(palette.bgSurface2)
                            .clipShape(Capsule())
                    }
                    .buttonStyle(.plain)
                }
                Toggle("", isOn: Binding(get: { plugin.enabled }, set: onToggle))
                    .labelsHidden()
                    .toggleStyle(RokBotMonochromeToggleStyle())
                    .disabled(busy)
            } else {
                Button(action: onInstall) {
                    HStack(spacing: 4) {
                        if busy { ProgressView().scaleEffect(0.65).tint(palette.accentText) }
                        Text(L10n.t("安装", "Install"))
                            .font(.system(size: 11.5, weight: .bold))
                    }
                    .foregroundStyle(palette.accentText)
                    .padding(.horizontal, 10)
                    .frame(height: 26)
                    .background(palette.accent)
                    .clipShape(Capsule())
                }
                .buttonStyle(.plain)
                .disabled(busy)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .frame(minHeight: 54)
    }
}

// MARK: - MarketplaceShelfView ("View all >")

private struct MarketplaceShelfView: View {
    let shelf: MarketplaceShelf
    @Bindable var vm: ConnectorsViewModel
    @Bindable var session: AppSessionViewModel
    let busyPluginId: String?
    let onTapConnector: (ConnectorCatalogItem) -> Void
    let onInlineConnectorAction: (ConnectorCatalogItem) -> Void
    let onInstallPlugin: (MarketplacePlugin) -> Void
    let onTogglePlugin: (MarketplacePlugin, Bool) -> Void
    let onConfigurePlugin: (MarketplacePlugin) -> Void

    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        let accent = PluginVisualHelper.accentColor(session: session, fallback: p.accent)
        ScrollView {
            RokBotCardGroup {
                ForEach(Array(shelf.entries.enumerated()), id: \.element.id) { idx, entry in
                    if idx > 0 { RokBotDivider() }
                    switch entry {
                    case .connector(let item):
                        MarketplaceConnectorRow(
                            item: item,
                            installed: vm.isInstalled(item),
                            busy: vm.busyCatalogIds.contains(item.id) || vm.authorizingConnectorId == item.id,
                            palette: p,
                            onTap: { onTapConnector(item) },
                            onInlineAction: { onInlineConnectorAction(item) }
                        )
                    case .plugin(let plugin):
                        MarketplacePluginRow(
                            plugin: plugin,
                            busy: busyPluginId == plugin.id,
                            palette: p,
                            accent: accent,
                            onInstall: { onInstallPlugin(plugin) },
                            onToggle: { onTogglePlugin(plugin, $0) },
                            onConfigure: { onConfigurePlugin(plugin) }
                        )
                    }
                }
            }
            .padding(16)
        }
        .background(p.bgPaper.ignoresSafeArea())
        .navigationTitle(shelf.title)
        .navigationBarTitleDisplayMode(.inline)
    }
}

// MARK: - 5-Section PluginsYoursView

private struct PluginsYoursView: View {
    @Bindable var session: AppSessionViewModel
    @Bindable var vm: ConnectorsViewModel
    let plugins: [MarketplacePlugin]
    let botPermissions: BotToolPermissions?
    let customPermissionConnectorIds: Set<String>
    let onOpenConnector: (InstalledConnector) -> Void
    let onOpenPluginConfig: (MarketplacePlugin) -> Void
    let onOpenPluginPanel: (MarketplacePlugin) -> Void
    let onOpenComputers: () -> Void
    let onReload: () async -> Void

    @Environment(\.colorScheme) private var scheme
    @State private var showCustomMCPSheet = false
    @State private var showImportAppSheet = false
    @State private var showCustomStudio = false
    @State private var uninstallingPlugin: MarketplacePlugin? = nil
    @State private var isUninstallingPlugin = false

    private var needsAuthConnectors: [InstalledConnector] {
        vm.installed.filter { UnifiedMarketplaceView.connectorNeedsAuth($0) && $0.enabled }
    }

    private var connectedAppsAndMCP: [InstalledConnector] {
        vm.installed.filter { $0.enabled && !UnifiedMarketplaceView.connectorNeedsAuth($0) }
    }

    private var installedExtensions: [MarketplacePlugin] {
        plugins.filter { $0.installed && $0.enabled }
    }

    private var disabledConnectors: [InstalledConnector] {
        vm.installed.filter { !$0.enabled }
    }

    private var disabledPlugins: [MarketplacePlugin] {
        plugins.filter { $0.installed && !$0.enabled }
    }

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        let accent = PluginVisualHelper.accentColor(session: session, fallback: p.accent)

        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                // Section 1: Needs auth (FIRST!)
                if !needsAuthConnectors.isEmpty {
                    yoursHeader(L10n.t("需要授权", "Needs auth"), count: needsAuthConnectors.count, tint: p.warning, palette: p)
                    RokBotCardGroup {
                        ForEach(Array(needsAuthConnectors.enumerated()), id: \.element.id) { idx, conn in
                            if idx > 0 { RokBotDivider() }
                            connectorYoursRow(conn, badge: L10n.t("需要授权", "Needs auth"), badgeColor: p.warning, palette: p)
                        }
                    }
                }

                // Section 2: Connected Apps & MCP
                yoursHeader(L10n.t("已连接应用与 MCP", "Connected Apps & MCP"), count: connectedAppsAndMCP.count, palette: p)
                if connectedAppsAndMCP.isEmpty {
                    emptyHint(L10n.t("暂未连接外部应用或 MCP", "No connected apps or MCP servers"), palette: p)
                } else {
                    RokBotCardGroup {
                        ForEach(Array(connectedAppsAndMCP.enumerated()), id: \.element.id) { idx, conn in
                            if idx > 0 { RokBotDivider() }
                            connectorYoursRow(conn, badge: customPermissionBadge(for: conn), badgeColor: p.warning, palette: p)
                        }
                    }
                }

                // Section 3: Built-in Computers & Desktop Control
                yoursHeader(L10n.t("电脑与桌面控制（内置）", "Computers & Desktop Control (Built-in)"), count: vm.desktopComputers.count, palette: p)
                RokBotCardGroup {
                    Button {
                        RokBotHaptics.lightClick()
                        onOpenComputers()
                    } label: {
                        HStack(spacing: 12) {
                            ZStack {
                                RoundedRectangle(cornerRadius: 11, style: .continuous)
                                    .fill(Color(rokHex: "#06B6D4").opacity(scheme == .dark ? 0.22 : 0.14))
                                    .frame(width: 40, height: 40)
                                Image(systemName: "desktopcomputer")
                                    .font(.system(size: 18, weight: .semibold))
                                    .foregroundStyle(Color(rokHex: "#06B6D4"))
                            }
                            VStack(alignment: .leading, spacing: 2) {
                                Text(L10n.t("管理电脑、权限与急停", "Manage Computers, Permissions & Stop"))
                                    .font(.system(size: 14.5, weight: .semibold))
                                    .foregroundStyle(p.textPrimary)
                                Text("\(vm.desktopComputers.filter(\.connected).count) " + L10n.t("台桌面在线 · 前往「设置 → 电脑」", "desktops online · Settings → Computers"))
                                    .font(.system(size: 12))
                                    .foregroundStyle(p.textSecondary)
                            }
                            Spacer()
                            Text(vm.cuaStatus.running ? L10n.t("已就绪", "Active") : L10n.t("已暂停", "Paused"))
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(vm.cuaStatus.running ? p.success : p.textMuted)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3)
                                .background((vm.cuaStatus.running ? p.success : p.textMuted).opacity(0.14))
                                .clipShape(Capsule())
                            Image(systemName: "chevron.right")
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(p.textMuted)
                        }
                        .padding(14)
                    }
                    .buttonStyle(.plain)

                    ForEach(vm.desktopComputers) { comp in
                        RokBotDivider()
                        HStack(spacing: 10) {
                            Circle()
                                .fill(comp.connected ? p.success : p.textMuted)
                                .frame(width: 8, height: 8)
                            Text(comp.label)
                                .font(.system(size: 14, weight: .medium))
                                .foregroundStyle(p.textPrimary)
                            Spacer()
                            Text(comp.platform)
                                .font(.system(size: 12))
                                .foregroundStyle(p.textSecondary)
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                    }
                }

                // Section 4: Installed Extensions & Custom
                HStack {
                    yoursHeader(L10n.t("已安装扩展与自定义", "Installed Extensions & Custom"), count: installedExtensions.count, palette: p)
                    Spacer()
                    Menu {
                        Button { showCustomMCPSheet = true } label: {
                            Label(L10n.t("添加自定义 MCP", "Add Custom MCP"), systemImage: "plus.circle")
                        }
                        Button { showImportAppSheet = true } label: {
                            Label(L10n.t("导入 rokbot-app", "Import rokbot-app"), systemImage: "square.and.arrow.down")
                        }
                        Button { showCustomStudio = true } label: {
                            Label(L10n.t("自定义插件工坊", "Plugin JSON Studio"), systemImage: "curlybraces")
                        }
                    } label: {
                        Image(systemName: "plus.circle.fill")
                            .font(.system(size: 20))
                            .foregroundStyle(p.textPrimary)
                    }
                }

                if installedExtensions.isEmpty {
                    emptyHint(L10n.t("暂无已启用的扩展插件", "No enabled extensions installed"), palette: p)
                } else {
                    RokBotCardGroup {
                        ForEach(Array(installedExtensions.enumerated()), id: \.element.id) { idx, plugin in
                            if idx > 0 { RokBotDivider() }
                            pluginYoursRow(plugin, accent: accent, palette: p)
                        }
                    }
                }

                // Section 5: Admin-disabled / Paused
                if !disabledConnectors.isEmpty || !disabledPlugins.isEmpty {
                    yoursHeader(
                        L10n.t("已停用 / 管理员禁用", "Admin-disabled"),
                        count: disabledConnectors.count + disabledPlugins.count,
                        palette: p
                    )
                    RokBotCardGroup {
                        ForEach(Array(disabledConnectors.enumerated()), id: \.element.id) { idx, conn in
                            if idx > 0 { RokBotDivider() }
                            connectorYoursRow(conn, badge: L10n.t("已停用", "Disabled"), badgeColor: p.textMuted, palette: p)
                        }
                        ForEach(Array(disabledPlugins.enumerated()), id: \.element.id) { idx, plugin in
                            if idx > 0 || !disabledConnectors.isEmpty { RokBotDivider() }
                            pluginYoursRow(plugin, accent: accent, palette: p)
                        }
                    }
                }
            }
            .padding(16)
        }
        .background(p.bgPaper.ignoresSafeArea())
        .navigationTitle(L10n.t("已安装", "Yours"))
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await onReload() }
        .sheet(isPresented: $showCustomMCPSheet) {
            CustomMCPSheet(vm: vm)
        }
        .sheet(isPresented: $showImportAppSheet) {
            ImportRokBotAppSheet(vm: vm)
        }
        .sheet(isPresented: $showCustomStudio) {
            CustomPluginStudioSheet(session: session) {
                Task {
                    await session.refreshPluginRuntime()
                    await onReload()
                }
            }
        }
        .alert(
            L10n.t("卸载插件？", "Uninstall plugin?"),
            isPresented: Binding(get: { uninstallingPlugin != nil }, set: { if !$0 { uninstallingPlugin = nil } })
        ) {
            Button(L10n.t("卸载", "Uninstall"), role: .destructive) {
                if let plugin = uninstallingPlugin {
                    uninstallingPlugin = nil
                    Task {
                        isUninstallingPlugin = true
                        defer { isUninstallingPlugin = false }
                        do {
                            try await session.http.uninstallPlugin(machineId: nil, pluginId: plugin.id)
                            RokBotHaptics.confirm()
                            session.showToast(L10n.t("已卸载 \(plugin.name.localized)", "Uninstalled \(plugin.name.localized)"))
                            await session.refreshPluginRuntime()
                            await onReload()
                        } catch {
                            RokBotHaptics.reject()
                            session.showToast(error.localizedDescription)
                        }
                    }
                }
            }
            Button(L10n.t("取消", "Cancel"), role: .cancel) { uninstallingPlugin = nil }
        } message: {
            if let plugin = uninstallingPlugin {
                Text(L10n.t("确定从 Host 卸载「\(plugin.name.localized)」吗？", "Are you sure you want to uninstall \"\(plugin.name.localized)\"?"))
            }
        }
    }

    private func yoursHeader(_ title: String, count: Int, tint: Color? = nil, palette p: RokBotPalette) -> some View {
        HStack(spacing: 6) {
            Text(title)
                .font(.system(size: RokBotType.sectionLabelSize, weight: RokBotType.sectionLabelWeight))
                .foregroundStyle(tint ?? p.textSecondary)
            Text("(\(count))")
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(p.textMuted)
        }
        .padding(.leading, 4)
    }

    private func emptyHint(_ text: String, palette p: RokBotPalette) -> some View {
        Text(text)
            .font(.system(size: 13.5))
            .foregroundStyle(p.textMuted)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(14)
            .background(p.bgCard)
            .clipShape(RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous).stroke(p.border, lineWidth: RokBotSize.border))
    }

    private func customPermissionBadge(for conn: InstalledConnector) -> String? {
        if let perms = botPermissions, let level = perms.connectors[conn.id], level != perms.defaultLevel {
            return "\(L10n.t("自定义", "Custom")) · \(level.label)"
        }
        if !conn.disabledTools.isEmpty {
            return L10n.t("\(conn.disabledTools.count) 工具禁用", "\(conn.disabledTools.count) off")
        }
        if customPermissionConnectorIds.contains(conn.id.lowercased()) {
            return L10n.t("自定义权限", "Custom")
        }
        return nil
    }

    private func connectorYoursRow(_ conn: InstalledConnector, badge: String?, badgeColor: Color, palette p: RokBotPalette) -> some View {
        Button {
            RokBotHaptics.lightClick()
            onOpenConnector(conn)
        } label: {
            HStack(spacing: 12) {
                BrandLogoTile(id: conn.catalogId ?? conn.id, name: conn.name, size: 38)

                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(conn.name)
                            .font(.system(size: 15, weight: .semibold))
                            .foregroundStyle(p.textPrimary)
                        if let badge {
                            Text(badge)
                                .font(.system(size: 10.5, weight: .semibold))
                                .foregroundStyle(badgeColor)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 2)
                                .background(badgeColor.opacity(0.14))
                                .clipShape(Capsule())
                        }
                    }
                    Text(conn.url ?? conn.command ?? conn.kind)
                        .font(.system(size: 12, design: .monospaced))
                        .foregroundStyle(p.textSecondary)
                        .lineLimit(1)
                }

                Spacer()
                ChevronGlyph()
            }
            .padding(.horizontal, 14)
            .frame(minHeight: 68)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func pluginYoursRow(_ plugin: MarketplacePlugin, accent: Color, palette p: RokBotPalette) -> some View {
        HStack(spacing: 12) {
            BrandLogoTile(id: plugin.id, name: plugin.name.localized, size: 38)

            VStack(alignment: .leading, spacing: 2) {
                Text(plugin.name.localized)
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(p.textPrimary)
                Text(plugin.description.localized)
                    .font(.system(size: 12))
                    .foregroundStyle(p.textSecondary)
                    .lineLimit(1)
            }

            Spacer()

            if !plugin.configSchema.isEmpty {
                Button(L10n.t("配置", "Config")) {
                    onOpenPluginConfig(plugin)
                }
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(p.textPrimary)
                .padding(.horizontal, 10)
                .frame(height: 28)
                .background(p.bgSurface2)
                .clipShape(Capsule())
                .buttonStyle(.plain)
            }
            if plugin.hasUi && plugin.enabled {
                Button(L10n.t("面板", "Panel")) {
                    onOpenPluginPanel(plugin)
                }
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(accent)
                .padding(.horizontal, 10)
                .frame(height: 28)
                .background(accent.opacity(0.12))
                .clipShape(Capsule())
                .buttonStyle(.plain)
            }
            if !plugin.builtin {
                Button {
                    RokBotHaptics.lightClick()
                    uninstallingPlugin = plugin
                } label: {
                    Image(systemName: "trash")
                        .font(.system(size: 13))
                        .foregroundStyle(p.danger)
                        .frame(width: 28, height: 28)
                        .background(p.danger.opacity(0.1))
                        .clipShape(Circle())
                }
                .buttonStyle(.plain)
                .disabled(isUninstallingPlugin)
            }
            Toggle("", isOn: Binding(
                get: { plugin.enabled },
                set: { val in
                    Task {
                        try? await session.http.togglePlugin(machineId: plugin.machineId, pluginId: plugin.id, enabled: val)
                        await session.refreshPluginRuntime()
                        await onReload()
                    }
                }
            ))
            .labelsHidden()
            .toggleStyle(RokBotMonochromeToggleStyle())
        }
        .padding(.horizontal, 14)
        .frame(minHeight: 68)
    }
}

// MARK: - Unified ConnectorSheet (SandSheetHero + Fields + Accounts + Tools + Remove)

private struct ConnectorSheet: View {
    let target: ConnectorSheetTarget
    @Bindable var vm: ConnectorsViewModel

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme

    @State private var accountLabel = ""
    @State private var token = ""
    @State private var endpointURL = ""
    @State private var instructions = ""
    @State private var isWorking = false
    @State private var isAuthorizingOAuth = false
    @State private var oauthManualFallbackNote: String? = nil
    @State private var showRemoveConfirm = false
    @State private var oauthPresenter = OAuthWebSessionPresenter()

    private var catalogItem: ConnectorCatalogItem? {
        switch target {
        case .catalog(let item): return item
        case .installed(let conn):
            return vm.catalog.first { $0.id == conn.catalogId || $0.id == conn.id }
        }
    }

    private var liveInstalled: InstalledConnector? {
        switch target {
        case .installed(let conn):
            return vm.installed.first(where: { $0.id == conn.id }) ?? conn
        case .catalog(let item):
            return vm.isInstalled(item)
        }
    }

    private var displayName: String {
        liveInstalled?.name ?? catalogItem?.name ?? "Connector"
    }

    private var displayDescription: String {
        catalogItem?.description ?? (liveInstalled?.url ?? liveInstalled?.command ?? liveInstalled?.kind ?? "")
    }

    private var symbolName: String {
        if let item = catalogItem {
            return resolvedConnectorSymbol(iconName: item.iconName, id: item.id, category: item.category)
        }
        if let conn = liveInstalled {
            return resolvedConnectorSymbol(iconName: nil, id: conn.catalogId ?? conn.id, category: conn.category)
        }
        return "square.grid.2x2"
    }

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    // SandSheetHero
                    VStack(spacing: 10) {
                        Image(systemName: symbolName)
                            .font(.system(size: 26, weight: .semibold))
                            .foregroundStyle(p.textPrimary)
                            .frame(width: 64, height: 64)
                            .background(p.bgSurface2)
                            .clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous))

                        Text(displayName)
                            .font(.system(size: 20, weight: .bold))
                            .foregroundStyle(p.textPrimary)

                        if !displayDescription.isEmpty {
                            Text(displayDescription)
                                .font(.system(size: 13.5))
                                .foregroundStyle(p.textSecondary)
                                .multilineTextAlignment(.center)
                                .padding(.horizontal, 12)
                        }

                        if let conn = liveInstalled {
                            HStack(spacing: 8) {
                                Circle()
                                    .fill(conn.enabled ? (UnifiedMarketplaceView.connectorNeedsAuth(conn) ? p.warning : p.success) : p.textMuted)
                                    .frame(width: 8, height: 8)
                                Text(conn.status)
                                    .font(.system(size: 12, weight: .medium))
                                    .foregroundStyle(p.textSecondary)
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 4)
                            .background(p.bgSurface2)
                            .clipShape(Capsule())
                        }
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 12)

                    if let conn = liveInstalled {
                        // Enable / Health Check
                        RokBotCardGroup {
                            HStack {
                                Text(L10n.t("启用连接器", "Enabled"))
                                    .font(.system(size: 15, weight: .medium))
                                Spacer()
                                Toggle("", isOn: Binding(
                                    get: { conn.enabled },
                                    set: { val in Task { await vm.toggleConnector(conn, enabled: val) } }
                                ))
                                .labelsHidden()
                                .toggleStyle(RokBotMonochromeToggleStyle())
                            }
                            .padding(.horizontal, 14)
                            .frame(minHeight: 50)

                            RokBotDivider()

                            HStack {
                                Text(L10n.t("健康检查", "Health Check"))
                                    .font(.system(size: 15))
                                Spacer()
                                if let res = vm.healthResults[conn.id] {
                                    Text(res.ok ? "\(Int(res.latencyMs ?? 0)) ms" : (res.error ?? res.status))
                                        .font(.system(size: 12, design: .monospaced))
                                        .foregroundStyle(res.ok ? p.success : p.danger)
                                }
                                Button(L10n.t("测试", "Test")) {
                                    Task { await vm.testConnection(connectorId: conn.id) }
                                }
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(p.textPrimary)
                            }
                            .padding(.horizontal, 14)
                            .frame(minHeight: 50)
                        }
                    }

                    // Fields (Endpoint + OAuth Account)
                    if (catalogItem?.authType ?? "oauth") != "none" || liveInstalled != nil {
                        VStack(alignment: .leading, spacing: 8) {
                            Text(L10n.t("账号与授权", "Accounts & Auth"))
                                .font(.system(size: 12.5, weight: .bold))
                                .foregroundStyle(p.textSecondary)
                                .padding(.leading, 4)

                            RokBotCardGroup {
                                if let conn = liveInstalled {
                                    ForEach(conn.accounts) { acc in
                                        HStack {
                                            VStack(alignment: .leading, spacing: 2) {
                                                Text(acc.displayLabel)
                                                    .font(.system(size: 14.5, weight: .medium))
                                                    .foregroundStyle(p.textPrimary)
                                                Text(acc.status)
                                                    .font(.system(size: 12))
                                                    .foregroundStyle(p.textSecondary)
                                            }
                                            Spacer()
                                            Button(role: .destructive) {
                                                Task { await vm.removeAccount(connectorId: conn.id, accountId: acc.id) }
                                            } label: {
                                                Image(systemName: "trash")
                                                    .foregroundStyle(p.danger)
                                            }
                                        }
                                        .padding(.horizontal, 14)
                                        .padding(.vertical, 10)
                                        RokBotDivider()
                                    }
                                }

                                VStack(spacing: 10) {
                                    TextField(L10n.t("账号标签（如：工作邮箱）", "Account label (optional)"), text: $accountLabel)
                                        .font(.system(size: 14.5))
                                        .padding(.horizontal, 12)
                                        .frame(height: 40)
                                        .background(p.bgSurface2)
                                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))

                                    SecureField(L10n.t("Token / API Key（可选）", "Token / API Key (optional)"), text: $token)
                                        .font(.system(size: 14.5))
                                        .padding(.horizontal, 12)
                                        .frame(height: 40)
                                        .background(p.bgSurface2)
                                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))

                                    if catalogItem?.transport == "http" || catalogItem?.transport == "sse" {
                                        TextField(L10n.t("服务端点 URL（可选）", "Endpoint URL (optional)"), text: $endpointURL)
                                            .textInputAutocapitalization(.never)
                                            .autocorrectionDisabled()
                                            .font(.system(size: 14.5))
                                            .padding(.horizontal, 12)
                                            .frame(height: 40)
                                            .background(p.bgSurface2)
                                            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                                    }

                                    if let conn = liveInstalled {
                                        if catalogItem?.authType == "oauth" || conn.kind.lowercased().contains("oauth") {
                                            Button {
                                                Task { await runSheetOAuth(connectorId: conn.id) }
                                            } label: {
                                                HStack(spacing: 6) {
                                                    if isAuthorizingOAuth {
                                                        ProgressView().scaleEffect(0.75).tint(p.accentText)
                                                    } else {
                                                        Image(systemName: "safari")
                                                    }
                                                    Text(L10n.t("授权", "Authorize"))
                                                        .font(.system(size: 13, weight: .semibold))
                                                }
                                                .foregroundStyle(p.textPrimary)
                                                .padding(.horizontal, 16)
                                                .frame(height: 32)
                                                .background(p.bgSurface2)
                                                .overlay(Capsule().stroke(p.border, lineWidth: 1))
                                                .clipShape(Capsule())
                                            }
                                            .buttonStyle(.plain)
                                            .disabled(isAuthorizingOAuth)
                                        }

                                        if let note = oauthManualFallbackNote {
                                            Text(note)
                                                .font(.system(size: 12))
                                                .foregroundStyle(p.warning)
                                                .frame(maxWidth: .infinity, alignment: .leading)
                                        }

                                        Button {
                                            Task {
                                                await vm.connectOAuthAccount(
                                                    connectorId: conn.id,
                                                    label: accountLabel.isEmpty ? nil : accountLabel,
                                                    token: token.isEmpty ? nil : token
                                                )
                                                accountLabel = ""
                                                token = ""
                                            }
                                        } label: {
                                            Text(L10n.t("手动绑定账号 / Token", "Bind Account / Token"))
                                                .font(.system(size: 14, weight: .semibold))
                                                .foregroundStyle(p.textPrimary)
                                                .frame(maxWidth: .infinity)
                                                .frame(height: 40)
                                                .background(p.bgSurface2)
                                                .clipShape(Capsule())
                                        }
                                        .buttonStyle(.plain)
                                    }
                                }
                                .padding(14)
                            }
                        }
                    }

                    // Tool Permissions
                    if let conn = liveInstalled, !conn.tools.isEmpty {
                        VStack(alignment: .leading, spacing: 8) {
                            Text(L10n.t("工具权限", "Tool Permissions"))
                                .font(.system(size: 12.5, weight: .bold))
                                .foregroundStyle(p.textSecondary)
                                .padding(.leading, 4)
                            RokBotCardGroup {
                                ForEach(Array(conn.tools.enumerated()), id: \.element.id) { idx, tool in
                                    if idx > 0 { RokBotDivider() }
                                    let isDisabled = conn.disabledTools.contains(tool.name)
                                    Toggle(isOn: Binding(
                                        get: { !isDisabled && tool.enabled },
                                        set: { enabled in
                                            Task { await vm.toggleTool(connectorId: conn.id, toolName: tool.name, disabled: !enabled) }
                                        }
                                    )) {
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(tool.name)
                                                .font(.system(size: 13.5, design: .monospaced))
                                                .foregroundStyle(p.textPrimary)
                                            if !tool.description.isEmpty {
                                                Text(tool.description)
                                                    .font(.system(size: 12))
                                                    .foregroundStyle(p.textSecondary)
                                                    .lineLimit(2)
                                            }
                                        }
                                    }
                                    .toggleStyle(RokBotMonochromeToggleStyle())
                                    .padding(.horizontal, 14)
                                    .padding(.vertical, 10)
                                }
                            }
                        }
                    }

                    // Custom Instructions
                    VStack(alignment: .leading, spacing: 8) {
                        Text(L10n.t("自定义指令", "Custom Instructions"))
                            .font(.system(size: 12.5, weight: .bold))
                            .foregroundStyle(p.textSecondary)
                            .padding(.leading, 4)
                        TextEditor(text: $instructions)
                            .scrollContentBackground(.hidden)
                            .font(.system(size: 14))
                            .padding(10)
                            .frame(minHeight: 90)
                            .background(p.bgCard)
                            .clipShape(RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous).stroke(p.border, lineWidth: RokBotSize.border))
                    }

                    // Primary & Remove Actions
                    if let conn = liveInstalled {
                        Button {
                            Task {
                                isWorking = true
                                await vm.updateInstructions(connectorId: conn.id, instructions: instructions)
                                isWorking = false
                                dismiss()
                            }
                        } label: {
                            Text(L10n.t("保存设置", "Save Settings"))
                                .font(.system(size: 15, weight: .bold))
                                .foregroundStyle(p.accentText)
                                .frame(maxWidth: .infinity)
                                .frame(height: 46)
                                .background(p.accent)
                                .clipShape(Capsule())
                        }
                        .buttonStyle(.plain)
                        .disabled(isWorking)

                        Button(role: .destructive) {
                            RokBotHaptics.lightClick()
                            showRemoveConfirm = true
                        } label: {
                            Text(L10n.t("移除连接器", "Remove Connector"))
                                .font(.system(size: 15, weight: .semibold))
                                .foregroundStyle(p.danger)
                                .frame(maxWidth: .infinity)
                                .frame(height: 44)
                                .background(p.danger.opacity(0.1))
                                .clipShape(Capsule())
                        }
                        .buttonStyle(.plain)
                    } else if let item = catalogItem {
                        Button {
                            Task {
                                isWorking = true
                                await vm.installFromCatalog(
                                    item,
                                    customURL: endpointURL.isEmpty ? nil : endpointURL,
                                    instructions: instructions.isEmpty ? nil : instructions
                                )
                                if item.authType == "oauth" && token.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                                    isWorking = false
                                    await runSheetOAuth(connectorId: item.id)
                                    if oauthManualFallbackNote == nil {
                                        dismiss()
                                    }
                                    return
                                }
                                if item.authType != "none" {
                                    await vm.connectOAuthAccount(
                                        connectorId: item.id,
                                        label: accountLabel.isEmpty ? nil : accountLabel,
                                        token: token.isEmpty ? nil : token
                                    )
                                }
                                isWorking = false
                                dismiss()
                            }
                        } label: {
                            HStack(spacing: 8) {
                                if isWorking { ProgressView().tint(p.accentText) }
                                Text(item.authType == "oauth" ? L10n.t("安装并连接", "Install & Connect") : L10n.t("安装", "Install"))
                                    .font(.system(size: 15, weight: .bold))
                            }
                            .foregroundStyle(p.accentText)
                            .frame(maxWidth: .infinity)
                            .frame(height: 46)
                            .background(p.accent)
                            .clipShape(Capsule())
                        }
                        .buttonStyle(.plain)
                        .disabled(isWorking)
                    }
                }
                .padding(16)
            }
            .background(p.bgPaper.ignoresSafeArea())
            .navigationTitle(displayName)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.t("关闭", "Close")) { dismiss() }
                }
            }
            .onAppear {
                instructions = liveInstalled?.customInstructions ?? ""
                endpointURL = liveInstalled?.url ?? catalogItem?.endpointUrl ?? ""
            }
            .onDisappear {
                oauthPresenter.cancel()
            }
            .alert(L10n.t("移除连接器？", "Uninstall connector?"), isPresented: $showRemoveConfirm) {
                Button(L10n.t("移除", "Remove"), role: .destructive) {
                    if let conn = liveInstalled {
                        Task {
                            await vm.removeConnector(id: conn.id)
                            RokBotHaptics.confirm()
                            dismiss()
                        }
                    }
                }
                Button(L10n.t("取消", "Cancel"), role: .cancel) {}
            } message: {
                Text(L10n.t(
                    "确定移除「\(displayName)」并断开其本地授权凭证吗？",
                    "Are you sure you want to remove \"\(displayName)\" and disconnect its credentials?"
                ))
            }
        }
        .presentationDetents([.fraction(0.95)])
        .presentationCornerRadius(RokBotRadius.sheet)
    }

    private func runSheetOAuth(connectorId: String) async {
        isAuthorizingOAuth = true
        oauthManualFallbackNote = nil
        defer { isAuthorizingOAuth = false }
        let start = await vm.beginOAuthAuthorization(
            connectorId: connectorId,
            accountKey: accountLabel.isEmpty ? nil : accountLabel
        )
        if let urlStr = start?.authorizationUrl,
           let authURL = URL(string: urlStr),
           !(start?.requiresManualConfig ?? true) {
            if let callbackURL = await oauthPresenter.authenticate(
                url: authURL,
                callbackScheme: RokBotOAuthCallbackParser.callbackScheme
            ) {
                let ok = await vm.completeOAuthCallback(callbackURL, connectorId: connectorId)
                if ok {
                    RokBotHaptics.confirm()
                } else {
                    RokBotHaptics.reject()
                }
            }
        } else {
            let reason = start?.message ?? L10n.t(
                "Host 未配置该应用的自动 OAuth，请在下方填写 Token / API Key 手动连接。",
                "Host returned manual configuration mode; enter a Token or API Key below to connect."
            )
            oauthManualFallbackNote = reason
        }
    }
}

@MainActor
private final class OAuthWebSessionPresenter: NSObject, ASWebAuthenticationPresentationContextProviding {
    private var activeSession: ASWebAuthenticationSession?
    private var activeSessionId: UUID?
    private var activeContinuation: CheckedContinuation<URL?, Never>?

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .flatMap(\.windows)
            .first(where: \.isKeyWindow) ?? ASPresentationAnchor()
    }

    func authenticate(url: URL, callbackScheme: String) async -> URL? {
        cancel()
        let sessionId = UUID()
        return await withCheckedContinuation { continuation in
            self.activeSessionId = sessionId
            self.activeContinuation = continuation
            let authSession = ASWebAuthenticationSession(url: url, callbackURLScheme: callbackScheme) { [weak self] callbackURL, _ in
                Task { @MainActor [weak self] in
                    guard let self, self.activeSessionId == sessionId else { return }
                    self.activeSession = nil
                    self.activeSessionId = nil
                    let cont = self.activeContinuation
                    self.activeContinuation = nil
                    cont?.resume(returning: callbackURL)
                }
            }
            authSession.presentationContextProvider = self
            authSession.prefersEphemeralWebBrowserSession = false
            self.activeSession = authSession
            if !authSession.start() {
                guard self.activeSessionId == sessionId else { return }
                self.activeSession = nil
                self.activeSessionId = nil
                let cont = self.activeContinuation
                self.activeContinuation = nil
                cont?.resume(returning: nil)
            }
        }
    }

    func cancel() {
        let session = activeSession
        activeSession = nil
        activeSessionId = nil
        let cont = activeContinuation
        activeContinuation = nil
        session?.cancel()
        cont?.resume(returning: nil)
    }
}

private func resolvedConnectorSymbol(iconName: String?, id: String, category: ConnectorCategory) -> String {
    let lowerId = id.lowercased()
    let lowerIcon = (iconName ?? "").lowercased()
    if lowerId.contains("cua") || lowerIcon.contains("cua") { return "desktopcomputer" }
    if lowerId.contains("git") && !lowerId.contains("github") { return "arrow.triangle.branch" }
    if lowerId.contains("github") { return "chevron.left.forwardslash.chevron.right" }
    if lowerId.contains("sqlite") || lowerId.contains("postgres") || lowerId.contains("duckdb") || lowerIcon.contains("database") || lowerIcon.contains("cylinder") { return "cylinder.split.1x2" }
    if lowerId.contains("filesystem") || lowerId.contains("drive") || lowerIcon.contains("folder") { return "folder" }
    if lowerId.contains("fetch") || lowerIcon.contains("globe") { return "globe" }
    if lowerId.contains("mail") || lowerId.contains("gmail") { return "envelope" }
    if lowerId.contains("calendar") { return "calendar" }
    if lowerId.contains("docs") || lowerId.contains("notion") { return "doc.text" }
    if lowerId.contains("sheets") { return "tablecells" }
    if lowerId.contains("slack") || lowerId.contains("discord") || lowerId.contains("feishu") || lowerId.contains("telegram") { return "bubble.left.and.bubble.right" }
    if lowerId.contains("linear") || lowerId.contains("jira") { return "checklist" }
    if lowerId.contains("sentry") { return "ant" }
    if lowerId.contains("hubspot") || lowerId.contains("salesforce") { return "briefcase" }
    if lowerId.contains("stripe") { return "creditcard" }
    if lowerId.contains("figma") { return "paintbrush" }
    if let iconName, !iconName.isEmpty, UIImage(systemName: iconName) != nil {
        return iconName
    }
    return category.systemImage
}

private struct CustomMCPSheet: View {
    @Bindable var vm: ConnectorsViewModel
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var url = ""
    @State private var transport = "http"
    @State private var instructions = ""

    var body: some View {
        NavigationStack {
            Form {
                TextField(L10n.t("名称（如 My MCP）", "Name"), text: $name)
                TextField("https://mcp.example.com/sse", text: $url)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .keyboardType(.URL)
                RokBotDropdownSelect(
                    title: L10n.t("传输协议", "Transport"),
                    selection: $transport,
                    options: [
                        RokBotDropdownOption(value: "http", label: "Streamable HTTP"),
                        RokBotDropdownOption(value: "sse", label: "SSE"),
                    ]
                )
                Section(L10n.t("自定义指令（可选）", "Instructions (optional)")) {
                    TextEditor(text: $instructions).frame(minHeight: 80)
                }
            }
            .navigationTitle(L10n.t("添加自定义 MCP", "Custom HTTP/SSE MCP"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(L10n.t("取消", "Cancel")) { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button(L10n.t("添加", "Add")) {
                        Task {
                            await vm.addCustomMCP(name: name, url: url, transport: transport, instructions: instructions.isEmpty ? nil : instructions)
                            dismiss()
                        }
                    }
                    .disabled(name.trimmingCharacters(in: .whitespaces).isEmpty || url.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            }
        }
    }
}

private struct ImportRokBotAppSheet: View {
    @Bindable var vm: ConnectorsViewModel
    @Environment(\.dismiss) private var dismiss
    @State private var rawJson = ""
    @State private var parseError: String?
    @State private var isImporting = false

    var body: some View {
        NavigationStack {
            Form {
                Section(L10n.t("粘贴 rokbot-app manifest JSON", "Paste rokbot-app manifest JSON")) {
                    TextEditor(text: $rawJson)
                        .font(.system(size: 13, design: .monospaced))
                        .frame(minHeight: 180)
                }
                if let parseError {
                    Text(parseError).foregroundStyle(.red).font(.caption)
                }
            }
            .navigationTitle(L10n.t("导入 rokbot-app", "Import rokbot-app"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.t("取消", "Cancel")) { dismiss() }
                        .disabled(isImporting)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(isImporting ? L10n.t("导入中…", "Importing…") : L10n.t("导入", "Import")) {
                        guard let data = rawJson.data(using: .utf8),
                              let json = try? JSONValue.decode(data),
                              json.object != nil else {
                            parseError = L10n.t("JSON 格式无效", "Invalid JSON")
                            return
                        }
                        parseError = nil
                        isImporting = true
                        Task {
                            defer { isImporting = false }
                            do {
                                try await vm.importRokBotApp(json: json)
                                dismiss()
                            } catch {
                                parseError = error.localizedDescription
                            }
                        }
                    }
                    .disabled(isImporting || rawJson.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
    }
}

// MARK: - Per-Bot Tool & Connector Permissions Sheet (allow / ask / deny)

struct BotToolPermissionsSheet: View {
    @Bindable var vm: BotDetailViewModel
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme
    @State private var perms: BotToolPermissions

    init(vm: BotDetailViewModel) {
        self.vm = vm
        _perms = State(initialValue: vm.toolPermissions)
    }

    private let cuaTools = [
        "computer_observe", "computer_zoom", "computer_act", "computer_window", "computer_displays", "computer_permissions"
    ]

    private var customOverrideCount: Int {
        let toolOverrides = perms.tools.values.filter { $0 != perms.defaultLevel }.count
        let connOverrides = perms.connectors.values.filter { $0 != perms.defaultLevel }.count
        return toolOverrides + connOverrides
    }

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        NavigationStack {
            Form {
                Section(L10n.t("默认工具策略", "Default Tool Policy")) {
                    RokBotSegmentedTabs(
                        options: ToolPermissionLevel.allCases.map {
                            RokBotSegmentedTabOption(value: $0, label: $0.label)
                        },
                        selection: $perms.defaultLevel,
                        accentColor: p.textPrimary,
                        isCompact: true
                    )

                    if customOverrideCount > 0 {
                        HStack {
                            Text(L10n.t("已配置 \(customOverrideCount) 项自定义权限", "\(customOverrideCount) custom override(s)"))
                                .font(.caption)
                                .foregroundStyle(p.warning)
                            Spacer()
                            Button(L10n.t("重置", "Reset")) {
                                RokBotHaptics.tick()
                                perms.tools = [:]
                                perms.connectors = [:]
                            }
                            .font(.caption.weight(.semibold))
                        }
                    }
                }

                Section(L10n.t("CUA 桌面控制权限", "Desktop CUA Tools")) {
                    ForEach(cuaTools, id: \.self) { tool in
                        let effective = perms.tools[tool] ?? perms.defaultLevel
                        let isCustom = perms.tools[tool] != nil && perms.tools[tool] != perms.defaultLevel
                        HStack(spacing: 8) {
                            HStack(spacing: 6) {
                                Text(tool)
                                    .font(.system(size: 14, design: .monospaced))
                                if isCustom {
                                    Text(L10n.t("自定义", "Custom"))
                                        .font(.system(size: 10, weight: .bold))
                                        .foregroundStyle(p.warning)
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background(p.warning.opacity(0.14))
                                        .clipShape(Capsule())
                                }
                            }
                            Spacer()
                            RokBotDropdownSelect(
                                title: tool,
                                selection: Binding(
                                    get: { effective },
                                    set: { next in
                                        RokBotHaptics.tick()
                                        if next == perms.defaultLevel {
                                            perms.tools.removeValue(forKey: tool)
                                        } else {
                                            perms.tools[tool] = next
                                        }
                                    }
                                ),
                                options: ToolPermissionLevel.allCases.map {
                                    RokBotDropdownOption(value: $0, label: $0.label)
                                },
                                compact: true
                            )
                        }
                    }
                }

                if !vm.installedConnectors.isEmpty {
                    Section(L10n.t("连接器权限", "Connector Permissions")) {
                        ForEach(vm.installedConnectors) { conn in
                            let effective = perms.connectors[conn.id] ?? perms.defaultLevel
                            let isCustom = perms.connectors[conn.id] != nil && perms.connectors[conn.id] != perms.defaultLevel
                            HStack(spacing: 8) {
                                HStack(spacing: 6) {
                                    Text(conn.name)
                                    if isCustom {
                                        Text(L10n.t("自定义", "Custom"))
                                            .font(.system(size: 10, weight: .bold))
                                            .foregroundStyle(p.warning)
                                            .padding(.horizontal, 6)
                                            .padding(.vertical, 2)
                                            .background(p.warning.opacity(0.14))
                                            .clipShape(Capsule())
                                    }
                                }
                                Spacer()
                                RokBotDropdownSelect(
                                    title: conn.name,
                                    selection: Binding(
                                        get: { effective },
                                        set: { next in
                                            RokBotHaptics.tick()
                                            if next == perms.defaultLevel {
                                                perms.connectors.removeValue(forKey: conn.id)
                                            } else {
                                                perms.connectors[conn.id] = next
                                            }
                                        }
                                    ),
                                    options: ToolPermissionLevel.allCases.map {
                                        RokBotDropdownOption(value: $0, label: $0.label)
                                    },
                                    compact: true
                                )
                            }
                        }
                    }
                }
            }
            .navigationTitle(L10n.t("工具与权限", "Tools & Permissions"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(L10n.t("取消", "Cancel")) { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button(L10n.t("保存", "Save")) {
                        Task {
                            await vm.updateToolPermissions(perms)
                            RokBotHaptics.confirm()
                            dismiss()
                        }
                    }
                }
            }
        }
    }
}
