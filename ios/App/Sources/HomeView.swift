import RokBotCore
import SwiftUI
import UIKit

struct HomeView: View {
    @Bindable var session: AppSessionViewModel
    let onOpenAgent: (String) -> Void

    @Environment(\.colorScheme) private var scheme
    @State private var showNewBotForm: Bool = false
    @State private var showNewGroupForm: Bool = false
    @State private var showNewSectionForm: Bool = false
    @State private var newSectionPreselectedIds: [String] = []
    @State private var editingBotsSection: SidebarSection?
    @State private var renamingSection: SidebarSection?
    @State private var renameSectionText: String = ""
    @State private var deletingSection: SidebarSection?
    @State private var renamingAgent: AgentSummary?
    @State private var renameAgentText: String = ""
    @State private var showNotificationsSheet: Bool = false
    @State private var showAccountSwitcherSheet: Bool = false
    @State private var showHiddenBotsSheet: Bool = false
    @State private var showFailuresSheet: Bool = false
    @State private var showSignInSheet: Bool = false
    @State private var deleteCandidate: AgentSummary?
    @State private var openSwipeAgentId: String? = nil
    @State private var listWidth: CGFloat = 390
    @State private var avatarPressed: Bool = false
    @State private var failedOutboxCount: Int = 0

    // Full-screen in-place crossfade Search state (1:1 r7-android-search.png)
    @State private var isSearchActive: Bool = false
    @State private var searchQuery: String = ""
    @State private var searchFilter: HomeSearchFilter = .all

    private var visibleAgents: [AgentSummary] {
        session.home.agents.filter { !$0.isHiddenFromSidebar }
    }

    private var hiddenAgents: [AgentSummary] {
        session.home.hiddenAgents
    }

    var body: some View {
        let _ = session.language
        let p = RokBotPalette.forScheme(scheme)
        let home = session.home
        let currentTimeZone = resolvedTimeZone
        let currentGlobalAvatarStyle = session.globalAvatarStyle
        let currentCustomSections = home.customSidebarSections
        let hiddenAgentsList = home.hiddenAgents

        ZStack(alignment: .bottom) {
            // MARK: Main Home Content (scroll-safe floating top bar via safeAreaInset)
            Group {
                if home.flatAgents.isEmpty {
                    ScrollView {
                        VStack(spacing: 0) {
                            bannersView(palette: p)
                            emptyStateView(palette: p)
                                .frame(minHeight: 420)
                        }
                        .padding(.bottom, 96)
                    }
                    .refreshable {
                        await session.refreshAll()
                        await refreshFailedOutboxCount()
                        RokBotHaptics.confirm()
                    }
                } else {
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 0) {
                            // Status Banners (UX_SPEC §3.5)
                            bannersView(palette: p)
                            if home.isGroupedArrangement {
                                let pinnedList = home.pinnedAgents
                                if !pinnedList.isEmpty {
                                    PinnedStrip(
                                        agents: pinnedList,
                                        pinnedIds: home.settings.pinnedAgentIds,
                                        containerWidth: listWidth,
                                        home: home,
                                        session: session,
                                        isOffline: session.shouldShowOfflineUI,
                                        onOpenAgent: { onOpenAgent($0) },
                                        menuContent: { agent in
                                            rowMenu(
                                                agent: agent,
                                                isPinned: true,
                                                currentSection: home.sectionForAgent(agent.id),
                                                customSections: currentCustomSections,
                                                isMain: home.isMainBot(agent)
                                            )
                                        }
                                    )
                                }
                                ForEach(home.groups) { group in
                                    let collapsed = home.collapseState.isCollapsed(group.key, rowCount: group.agents.count)
                                    sectionHeader(group: group, collapsed: collapsed, palette: p)

                                    if !collapsed {
                                        ForEach(group.agents) { agent in
                                            agentRow(agent: agent, groupKey: group.key, listWidth: listWidth, home: home, palette: p)
                                        }
                                    }
                                }
                            } else {
                                let sections = home.officialSections
                                let hasNamedSections = sections.contains { sec in
                                    if case .custom = sec.kind { return true }
                                    return false
                                }
                                ForEach(sections) { section in
                                    if case .pinned = section.kind {
                                        // Standalone 3-column centered PinnedStrip (no header, no divider)
                                        PinnedStrip(
                                            agents: section.agents,
                                            pinnedIds: home.settings.pinnedAgentIds,
                                            containerWidth: listWidth,
                                            home: home,
                                            session: session,
                                            isOffline: session.shouldShowOfflineUI,
                                            onOpenAgent: { onOpenAgent($0) },
                                            menuContent: { agent in
                                                rowMenu(agent: agent, isPinned: true)
                                            }
                                        )
                                    } else if !hasNamedSections, case .other = section.kind {
                                        // Clean flat list when user has no custom sections
                                        ForEach(section.agents) { agent in
                                            agentRow(agent: agent, groupKey: HomeArrangement.groupFor(agent), listWidth: listWidth, home: home, palette: p)
                                        }
                                    } else {
                                        let collapsed = home.isSectionCollapsed(section.id)
                                        officialSectionHeader(section: section, collapsed: collapsed, palette: p)

                                        if !collapsed {
                                            if section.agents.isEmpty {
                                                if case .custom(let customSec) = section.kind {
                                                    Button {
                                                        RokBotHaptics.tick()
                                                        editingBotsSection = customSec
                                                    } label: {
                                                        Text(L10n.t("暂无 Bot，点击添加或长按 Bot 移入此分组", "No Bots yet — tap to add or long-press a Bot to move here"))
                                                            .font(.system(size: 13))
                                                            .foregroundStyle(p.textMuted)
                                                            .padding(.horizontal, 16)
                                                            .padding(.vertical, 10)
                                                            .frame(maxWidth: .infinity, alignment: .leading)
                                                    }
                                                    .buttonStyle(.plain)
                                                } else {
                                                    Text(L10n.t("暂无 Bot", "No Bots yet"))
                                                        .font(.system(size: 13))
                                                        .foregroundStyle(p.textMuted)
                                                        .padding(.horizontal, 16)
                                                        .padding(.vertical, 10)
                                                }
                                            } else {
                                                ForEach(section.agents) { agent in
                                                    agentRow(
                                                        agent: agent,
                                                        groupKey: HomeArrangement.groupFor(agent),
                                                        listWidth: listWidth,
                                                        home: home,
                                                        palette: p,
                                                        timeZone: currentTimeZone,
                                                        globalStyle: currentGlobalAvatarStyle,
                                                        customSections: currentCustomSections
                                                    )
                                                }
                                            }
                                        }
                                    }
                                }
                            }

                            // Hidden Bots Section at bottom of list
                            if !hiddenAgentsList.isEmpty {
                                HiddenBotsSection(count: hiddenAgentsList.count) {
                                    RokBotHaptics.tick()
                                    showHiddenBotsSheet = true
                                }
                            }

                            Spacer().frame(height: 88)
                        }
                    }
                    .background(
                        GeometryReader { geo in
                            Color.clear
                                .onAppear { listWidth = geo.size.width }
                                .onChange(of: geo.size.width) { _, w in listWidth = w }
                        }
                    )
                    .refreshable {
                        withAnimation(RokBotMotion.swipe) {
                            openSwipeAgentId = nil
                        }
                        await session.refreshAll()
                        await refreshFailedOutboxCount()
                        RokBotHaptics.confirm()
                    }
                }

            }
            .safeAreaInset(edge: .top, spacing: 0) {
                topBar(home: home, palette: p)
                    .background(
                        LinearGradient(
                            gradient: Gradient(stops: [
                                .init(color: p.bgPaper.opacity(0.94), location: 0.0),
                                .init(color: p.bgPaper.opacity(0.76), location: 0.55),
                                .init(color: p.bgPaper.opacity(0.0), location: 1.0)
                            ]),
                            startPoint: .top,
                            endPoint: .bottom
                        )
                        .ignoresSafeArea(edges: .top)
                        .allowsHitTesting(false)
                    )
            }
            .opacity(isSearchActive ? 0 : 1)
            .allowsHitTesting(!isSearchActive)

            // Bottom Floating Bar (Connectors + Search Pill) over subtle scroll fade
            if !isSearchActive {
                ZStack(alignment: .bottom) {
                    LinearGradient(
                        colors: [p.bgPaper.opacity(0), p.bgPaper.opacity(0.86), p.bgPaper],
                        startPoint: .top,
                        endPoint: .bottom
                    )
                    .frame(height: 84)
                    .ignoresSafeArea(edges: .bottom)
                    .allowsHitTesting(false)

                    HStack(spacing: 10) {
                        let isAdminRole = (session.hostProfile?.user?.role ?? "").lowercased() == "admin"
                        if isAdminRole {
                            Button {
                                RokBotHaptics.lightClick()
                                session.isConnectorsPresented = true
                            } label: {
                                ZStack(alignment: .topTrailing) {
                                    Image(systemName: "square.grid.2x2")
                                        .font(.system(size: 21, weight: .semibold))
                                        .foregroundStyle(p.textPrimary)
                                    Image(systemName: "plus.circle.fill")
                                        .font(.system(size: 11, weight: .bold))
                                        .foregroundStyle(p.textPrimary)
                                        .background(p.bgCard.clipShape(Circle()))
                                        .offset(x: 5, y: -4)
                                }
                                .frame(width: 48, height: 48)
                                .rokBotGlassPill(in: Circle(), palette: p, scheme: scheme)
                            }
                            .buttonStyle(RokBotTactileButtonStyle())
                            .contextMenu {
                                Button {
                                    session.isConnectorsPresented = true
                                } label: {
                                    Label(L10n.t("连接应用与 MCP", "Connectors & Apps"), systemImage: "square.grid.2x2")
                                }
                                Button {
                                    session.isPluginsPresented = true
                                } label: {
                                    Label(L10n.t("插件市场与扩展", "Plugins Marketplace"), systemImage: "puzzlepiece.extension")
                                }
                                Button {
                                    showSignInSheet = true
                                } label: {
                                    Label(L10n.t("添加或切换账号", "Add / Switch Account"), systemImage: "person.2")
                                }
                            }
                            .accessibilityLabel(L10n.t("连接应用与 MCP", "Connectors & Apps"))
                        }

                        if !session.normalizedWorkbenchTabs.isEmpty {
                            Button {
                                RokBotHaptics.lightClick()
                                session.openWorkbench(tabId: nil)
                            } label: {
                                LucideTerminalIcon(lineWidth: 2.0)
                                    .foregroundStyle(p.textPrimary)
                                    .frame(width: 20, height: 20)
                                    .frame(width: 48, height: 48)
                                    .rokBotGlassPill(in: Circle(), palette: p, scheme: scheme)
                            }
                            .buttonStyle(RokBotTactileButtonStyle())
                            .contextMenu {
                                ForEach(session.normalizedWorkbenchTabs) { tab in
                                    Button {
                                        session.openWorkbench(tabId: tab.id)
                                    } label: {
                                        let sym = tab.icon == "terminal" ? "terminal" : (tab.icon == "globe" ? "globe" : "desktopcomputer")
                                        Label(tab.title.localized, systemImage: sym)
                                    }
                                }
                                Divider()
                                Button {
                                    session.isPluginsPresented = true
                                } label: {
                                    Label(L10n.t("插件市场与扩展", "Plugins Marketplace"), systemImage: "puzzlepiece.extension")
                                }
                            }
                            .accessibilityLabel(L10n.t("工作台", "Workbench"))
                        }

                        Button {
                            RokBotHaptics.lightClick()
                            withAnimation(.spring(response: 0.28, dampingFraction: 0.86)) {
                                isSearchActive = true
                            }
                        } label: {
                            HStack(spacing: 9) {
                                Image(systemName: "magnifyingglass")
                                    .font(.system(size: 20, weight: .medium))
                                    .foregroundStyle(p.textSecondary)
                                Text(L10n.t("搜索", "Search"))
                                    .font(.system(size: 16))
                                    .foregroundStyle(p.textMuted)
                                Spacer()
                            }
                            .padding(.horizontal, 18)
                            .frame(height: 48)
                            .rokBotGlassPill(in: Capsule(), palette: p, scheme: scheme)
                        }
                        .buttonStyle(RokBotTactileButtonStyle())
                        .accessibilityLabel(L10n.t("搜索", "Search"))
                    }
                    .padding(.horizontal, 18)
                    .padding(.bottom, 10)
                }
                .transition(.opacity)
            }

            // MARK: 1:1 Full-Screen Crossfade Search Overlay (`HomeSearchOverlay`)
            if isSearchActive {
                HomeSearchOverlay(
                    session: session,
                    query: $searchQuery,
                    filter: $searchFilter,
                    onClose: {
                        withAnimation(.spring(response: 0.26, dampingFraction: 0.88)) {
                            isSearchActive = false
                            searchQuery = ""
                            searchFilter = .all
                        }
                    },
                    onOpenAgent: { agentId in
                        onOpenAgent(agentId)
                    },
                    onOpenMessageHit: { agentId, entryId in
                        session.pendingJumpEntryId = entryId
                        session.home.pendingJumpEntryId = entryId
                        onOpenAgent(agentId)
                    },
                    agentContextMenu: { agent in
                        rowMenu(agent: agent, isPinned: home.isPinned(agent.id))
                    },
                    agentPreview: { agent in
                        AgentChatPreview(agent: agent, session: session)
                    }
                )
                .transition(.opacity)
                .zIndex(30)
            }
        }
        .background(p.bgPaper.ignoresSafeArea())
        .onAppear {
            if session.home.unreadFilter != .all {
                session.home.setUnreadFilter(.all)
            }
            if session.pluginRuntime == nil {
                Task { await session.refreshPluginRuntime() }
            }
            Task { await refreshFailedOutboxCount() }
        }
        .onChange(of: session.home.agents.count) { _, _ in
            Task { await refreshFailedOutboxCount() }
        }
        .sheet(isPresented: $showNewBotForm) {
            CreateBotSheet(home: home, globalAvatarStyle: session.globalAvatarStyle) { created in
                showNewBotForm = false
                onOpenAgent(created.id)
            }
            .presentationDetents([.fraction(0.95)])
            .presentationCornerRadius(RokBotRadius.sheet)
        }
        .sheet(isPresented: $showNewGroupForm) {
            CreateGroupSheet(home: home, session: session) { created in
                showNewGroupForm = false
                onOpenAgent(created.id)
            }
            .presentationDetents([.fraction(0.95)])
            .presentationCornerRadius(RokBotRadius.sheet)
        }
        .sheet(isPresented: $showNewSectionForm) {
            CreateSectionSheet(
                home: home,
                session: session,
                preselectedIds: newSectionPreselectedIds
            ) { sectionName in
                showNewSectionForm = false
                newSectionPreselectedIds = []
                session.showToast(L10n.t("已创建分组「\(sectionName)」", "Created section \"\(sectionName)\""))
            }
        }
        .sheet(item: $editingBotsSection) { sec in
            EditSectionBotsSheet(
                section: sec,
                home: home,
                session: session
            ) {
                editingBotsSection = nil
                session.showToast(L10n.t("分组 Bot 已更新", "Section updated"))
            }
        }
        .alert(
            L10n.t("重命名分组", "Rename Section"),
            isPresented: Binding(get: { renamingSection != nil }, set: { if !$0 { renamingSection = nil } })
        ) {
            TextField(L10n.t("分组名称（最多 32 字）", "Section name (max 32 chars)"), text: $renameSectionText)
            Button(L10n.t("保存", "Save")) {
                if let sec = renamingSection {
                    let nextName = SidebarSection.normalizeTitle(renameSectionText)
                    renamingSection = nil
                    if !nextName.isEmpty {
                        Task {
                            try? await home.renameSidebarSection(id: sec.id, name: nextName)
                            session.showToast(L10n.t("分组已重命名", "Section renamed"))
                        }
                    }
                }
            }
            Button(L10n.t("取消", "Cancel"), role: .cancel) { renamingSection = nil }
        }
        .alert(
            L10n.t("重命名 Bot", "Rename Bot"),
            isPresented: Binding(get: { renamingAgent != nil }, set: { if !$0 { renamingAgent = nil } })
        ) {
            TextField(L10n.t("名称", "Name"), text: $renameAgentText)
            Button(L10n.t("保存", "Save")) {
                if let target = renamingAgent {
                    let nextName = renameAgentText.trimmingCharacters(in: .whitespacesAndNewlines)
                    renamingAgent = nil
                    if !nextName.isEmpty {
                        Task {
                            do {
                                if let updated = try await session.http.updateAgent(
                                    id: target.id,
                                    name: nextName,
                                    title: nil,
                                    description: nil
                                ) {
                                    home.upsertAgent(updated)
                                } else {
                                    var copy = target
                                    copy.name = nextName
                                    home.upsertAgent(copy)
                                }
                                session.showToast(L10n.t("已重命名", "Renamed"))
                            } catch {
                                session.showToast(error.localizedDescription)
                            }
                        }
                    }
                }
            }
            Button(L10n.t("取消", "Cancel"), role: .cancel) { renamingAgent = nil }
        }
        .confirmationDialog(
            L10n.t("删除分组？", "Delete Section?"),
            isPresented: Binding(get: { deletingSection != nil }, set: { if !$0 { deletingSection = nil } }),
            titleVisibility: .visible
        ) {
            Button(L10n.t("删除分组", "Delete Section"), role: .destructive) {
                if let sec = deletingSection {
                    deletingSection = nil
                    Task {
                        try? await home.deleteSidebarSection(id: sec.id)
                        session.showToast(L10n.t("已删除分组，Bot 已移回其他 Bot", "Section deleted; Bots moved to Other Bots"))
                    }
                }
            }
            Button(L10n.t("取消", "Cancel"), role: .cancel) { deletingSection = nil }
        } message: {
            Text(L10n.t("仅删除分组，其中的 Bot 不会被删除。", "Only removes the section. Bots inside will stay in Other Bots."))
        }
        .sheet(isPresented: $showNotificationsSheet) {
            NotificationsCenterSheet(session: session) { agentId in
                showNotificationsSheet = false
                onOpenAgent(agentId)
            }
        }
        .sheet(isPresented: $showAccountSwitcherSheet) {
            AccountSwitcherSheet(
                session: session,
                onOpenSettings: {
                    showAccountSwitcherSheet = false
                    session.isSettingsPresented = true
                },
                onAddAccount: {
                    showAccountSwitcherSheet = false
                    showSignInSheet = true
                }
            )
            .presentationDetents([.medium, .large])
            .presentationCornerRadius(RokBotRadius.sheet)
        }
        .sheet(isPresented: $showHiddenBotsSheet) {
            HiddenBotsSheet(
                hiddenAgents: hiddenAgents,
                session: session,
                onOpenAgent: { agentId in
                    showHiddenBotsSheet = false
                    onOpenAgent(agentId)
                },
                onUnhide: { agent in
                    let wasLastHidden = hiddenAgents.count <= 1
                    Task {
                        do {
                            try await home.unhideAgent(agent.id)
                            if wasLastHidden { showHiddenBotsSheet = false }
                            session.showToast(L10n.t("已恢复显示 \(agent.name)", "Unhid \(agent.name)"))
                        } catch {
                            session.showToast(error.localizedDescription)
                        }
                    }
                }
            )
            .presentationDetents([.medium, .large])
            .presentationCornerRadius(RokBotRadius.sheet)
        }
        .sheet(isPresented: $showFailuresSheet, onDismiss: {
            Task { await refreshFailedOutboxCount() }
        }) {
            FailedSendsSheet(session: session) { agentId in
                showFailuresSheet = false
                onOpenAgent(agentId)
            }
            .presentationDetents([.medium, .large])
            .presentationCornerRadius(RokBotRadius.sheet)
        }
        .sheet(isPresented: $showSignInSheet) {
            PairingView(session: session, isModal: true, startInLoginForm: true) {
                showSignInSheet = false
            }
        }
        .confirmationDialog(
            L10n.t("删除 Bot？", "Delete Bot?"),
            isPresented: Binding(get: { deleteCandidate != nil }, set: { if !$0 { deleteCandidate = nil } }),
            titleVisibility: .visible
        ) {
            Button(L10n.t("删除", "Delete"), role: .destructive) {
                if let target = deleteCandidate {
                    deleteCandidate = nil
                    Task {
                        do {
                            try await home.deleteAgent(target.id)
                            session.showToast(L10n.t("已删除 \(target.name)", "\(target.name) deleted"))
                        } catch {
                            session.showToast(error.localizedDescription)
                        }
                    }
                }
            }
            Button(L10n.t("取消", "Cancel"), role: .cancel) {
                deleteCandidate = nil
            }
        } message: {
            Text(L10n.t("删除后将清除该对话。", "This removes the Bot and its conversation."))
        }
    }

    // MARK: - Top Bar

    private func topBar(home: HomeViewModel, palette p: RokBotPalette) -> some View {
        HStack(spacing: 8) {
            // Crisp User Avatar (42pt frosted glass): single-tap -> Settings, long-press -> Account Switcher Sheet
            ZStack(alignment: .topTrailing) {
                UserProfileAvatarView(
                    name: session.profileDisplayName ?? session.hostProfile?.user?.displayName ?? "R",
                    dataUrl: session.profileAvatarDataUrl,
                    size: 40
                )
                .padding(2)
                .rokBotGlassPill(in: Circle(), palette: p, scheme: scheme)

                if session.availableAppUpdate != nil {
                    Circle()
                        .fill(p.blueAccent)
                        .frame(width: 9, height: 9)
                        .overlay(Circle().stroke(p.bgPaper, lineWidth: 1.5))
                        .offset(x: 1, y: 1)
                }
            }
            .scaleEffect(avatarPressed ? 0.95 : 1.0)
            .animation(RokBotMotion.tactile, value: avatarPressed)
            .frame(minWidth: RokBotSize.minTouchTarget, minHeight: RokBotSize.minTouchTarget)
            .contentShape(Circle())
            .onTapGesture {
                RokBotHaptics.lightClick()
                session.isSettingsPresented = true
            }
            .onLongPressGesture(minimumDuration: 0.45, perform: {
                RokBotHaptics.heavyClick()
                showAccountSwitcherSheet = true
            }, onPressingChanged: { pressing in
                avatarPressed = pressing
            })
            .accessibilityElement()
            .accessibilityLabel(L10n.t("设置与切换账号", "Settings and switch account"))
            .accessibilityHint(L10n.t("轻点打开设置，长按切换账号", "Tap for Settings, long press to switch account"))
            .accessibilityAddTraits(.isButton)

            Spacer(minLength: 4)

            if session.isVoiceCallPresented && !session.isVoiceCallExpanded {
                HomeHiddenCallButtonHost(session: session)
            }

            if failedOutboxCount > 0 {
                FailuresButton(count: failedOutboxCount) {
                    RokBotHaptics.lightClick()
                    showFailuresSheet = true
                }
            }

            NotificationBellButton(
                isGrouped: home.isGroupedArrangement,
                hasUnreadNotifications: session.hasUnreadNotification,
                onTap: {
                    let next = home.toggleListArrangement()
                    session.showToast(
                        next == HomeListArrangement.lastMessage.rawValue
                            ? L10n.t("会话列表：待处理 → 进行中 → 未读 → 已读，按最后消息排序", "Chats: needs attention → in progress → unread → read, by last message")
                            : L10n.t("会话列表：默认 BOT 分组", "Chats: default BOT grouping")
                    )
                },
                onLongPress: {
                    Task { await session.openNotifications() }
                    showNotificationsSheet = true
                }
            )

            Menu {
                Button {
                    RokBotHaptics.menuSelect()
                    showNewBotForm = true
                } label: {
                    Label(L10n.t("新建 Bot", "New Bot"), systemImage: "sparkles")
                }
                Button {
                    RokBotHaptics.menuSelect()
                    showNewGroupForm = true
                } label: {
                    Label(L10n.t("新建群组", "New Group"), systemImage: "person.2")
                }
                Button {
                    RokBotHaptics.menuSelect()
                    newSectionPreselectedIds = []
                    showNewSectionForm = true
                } label: {
                    Label(L10n.t("新建分组", "New Section"), systemImage: "rectangle.stack.badge.plus")
                }
            } label: {
                Image(systemName: "plus")
                    .font(.system(size: 21, weight: .medium))
                    .foregroundStyle(p.textPrimary)
                    .frame(width: 44, height: 44)
                    .rokBotGlassPill(in: Circle(), palette: p, scheme: scheme)
                    .contentShape(Circle())
            }
            .frame(minWidth: RokBotSize.minTouchTarget, minHeight: RokBotSize.minTouchTarget)
            .accessibilityLabel(L10n.t("新建", "New"))
        }
        .padding(.horizontal, 18)
        .padding(.vertical, RokBotPad.headerVertical)
    }

    private func refreshFailedOutboxCount() async {
        guard let hostId = session.hostProfile?.hostId, !hostId.isEmpty else {
            failedOutboxCount = 0
            return
        }
        let items = await session.store.loadOutbox(hostId: hostId)
        failedOutboxCount = items.count
    }

    private var resolvedTimeZone: TimeZone {
        if session.home.settings.userTimeZoneOverride,
           let id = session.home.settings.userTimeZone,
           let tz = TimeZone(identifier: id) {
            return tz
        }
        return .current
    }

    @ViewBuilder
    private func bannersView(palette p: RokBotPalette) -> some View {
        VStack(spacing: 6) {
            if let upd = session.availableAppUpdate, !session.isAppUpdateDismissed {
                HStack(spacing: 10) {
                    Image(systemName: "arrow.down.circle.fill")
                        .font(.system(size: 16))
                        .foregroundStyle(p.textPrimary)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(L10n.t("发现新版本 v\(upd.versionName)", "Update v\(upd.versionName) available"))
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(p.textPrimary)
                        Text(upd.deltas.isEmpty
                             ? L10n.t("点击查看更新说明与安装", "Tap to view details and install")
                             : L10n.t("支持 RBDELTA1 增量更新 · 点击查看", "Delta update available · Tap to view"))
                            .font(.system(size: 11.5))
                            .foregroundStyle(p.textSecondary)
                            .lineLimit(1)
                    }
                    Spacer()
                    Button {
                        session.dismissAppUpdateBanner()
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(p.textMuted)
                            .padding(4)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 9)
                .background(p.bgCard)
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(p.border, lineWidth: 0.8))
                .padding(.horizontal, 16)
                .contentShape(Rectangle())
                .onTapGesture {
                    session.settingsDeepLinkAnchor = "updates"
                    session.isSettingsPresented = true
                }
            }

            if session.shouldShowOfflineUI || session.isManualReconnecting || session.lastReconnectError != nil {
                let isRetrying = session.isManualReconnecting
                let errText = isRetrying ? nil : session.lastReconnectError
                let hasErr = (errText?.isEmpty == false)
                let tint = hasErr ? p.danger : p.warning
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 8) {
                        if isRetrying {
                            ProgressView()
                                .scaleEffect(0.75)
                                .tint(p.warning)
                        } else {
                            Image(systemName: hasErr ? "exclamationmark.triangle.fill" : "wifi.slash")
                                .font(.system(size: 13))
                                .foregroundStyle(tint)
                        }
                        VStack(alignment: .leading, spacing: 2) {
                            Text(isRetrying
                                 ? L10n.t("正在重连 Host…", "Reconnecting to Host…")
                                 : (hasErr ? L10n.t("仍未连接到 Host", "Still not connected") : L10n.t("未连接到 Host", "Not connected")))
                                .font(.system(size: 13, weight: .medium))
                                .foregroundStyle(p.textPrimary)
                                .lineLimit(1)
                            if let errText, !errText.isEmpty {
                                Text(errText)
                                    .font(.system(size: 11.5))
                                    .foregroundStyle(p.danger)
                                    .lineLimit(2)
                            }
                        }
                        Spacer(minLength: 4)
                        Button(L10n.t("诊断", "Diag")) {
                            RokBotHaptics.lightClick()
                            session.settingsDeepLinkAnchor = "diagnostics"
                            session.isSettingsPresented = true
                        }
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(p.blueAccent)
                        Button(isRetrying ? L10n.t("重连中…", "Retrying…") : L10n.t("重试", "Retry")) {
                            RokBotHaptics.lightClick()
                            session.reconnectNow()
                        }
                        .disabled(isRetrying)
                        .font(.system(size: 13, weight: .bold))
                        .foregroundStyle(isRetrying ? tint.opacity(0.6) : tint)
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(tint.opacity(0.12))
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(tint.opacity(0.28), lineWidth: 0.8))
                .padding(.horizontal, 16)
            }

            if session.needsModel {
                HStack {
                    Image(systemName: "cpu")
                    Text(L10n.t("尚未配置模型", "Model not configured"))
                        .font(.system(size: 13, weight: .medium))
                    Spacer()
                    Button(L10n.t("去配置", "Configure")) {
                        session.settingsDeepLinkAnchor = "model"
                        session.isSettingsPresented = true
                    }
                    .font(.system(size: 13, weight: .bold))
                }
                .foregroundStyle(p.blueAccent)
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(p.blueAccent.opacity(0.1))
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                .padding(.horizontal, 16)
            }

            if let diskWarn = session.diskPressureWarning {
                HStack {
                    Image(systemName: "externaldrive.badge.exclamationmark")
                    Text(diskWarn)
                        .font(.system(size: 13, weight: .medium))
                    Spacer()
                }
                .foregroundStyle(p.danger)
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(p.danger.opacity(0.1))
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                .padding(.horizontal, 16)
            }
        }
    }

    private func agentRow(
        agent: AgentSummary,
        groupKey: HomeGroupKey,
        listWidth: CGFloat,
        home: HomeViewModel,
        palette p: RokBotPalette,
        timeZone: TimeZone? = nil,
        globalStyle: BotAvatarStyle? = nil,
        customSections: [SidebarSection]? = nil
    ) -> some View {
        let pinned = home.isPinned(agent.id)
        let isMain = home.isMainBot(agent)
        let curSection = home.sectionForAgent(agent.id)
        let resolvedCustomSections = customSections ?? home.customSidebarSections
        let resolvedTz = timeZone ?? resolvedTimeZone
        let resolvedStyle = globalStyle ?? session.globalAvatarStyle
        return AgentSwipeRow(
            agent: agent,
            isPinned: pinned,
            containerWidth: listWidth,
            openSwipeAgentId: $openSwipeAgentId,
            onOpen: { onOpenAgent(agent.id) },
            onTogglePin: {
                Task {
                    do {
                        try await home.togglePin(agent.id)
                        RokBotHaptics.confirm()
                    } catch {
                        RokBotHaptics.reject()
                        session.showToast(error.localizedDescription)
                    }
                }
            },
            onToggleRead: {
                Task {
                    do {
                        try await home.toggleReadState(agent)
                        RokBotHaptics.confirm()
                    } catch {
                        RokBotHaptics.reject()
                        session.showToast(error.localizedDescription)
                    }
                }
            },
            onHide: {
                Task {
                    do {
                        try await home.hideAgent(agent.id)
                        RokBotHaptics.confirm()
                        session.showToast(L10n.t("已隐藏，可在列表底部恢复", "Hidden — restore from Hidden Bots"))
                    } catch {
                        RokBotHaptics.reject()
                        session.showToast(error.localizedDescription)
                    }
                }
            }
        ) {
            AgentListRow(
                agent: agent,
                groupKey: groupKey,
                members: home.memberAvatars(for: agent),
                draft: home.draftsByAgentId[agent.id],
                isPinned: pinned,
                isMain: isMain,
                isOffline: session.shouldShowOfflineUI,
                globalStyle: resolvedStyle,
                timeZone: resolvedTz,
                http: session.http
            )
            .equatable()
        } contextMenuContent: {
            rowMenu(
                agent: agent,
                isPinned: pinned,
                currentSection: curSection,
                customSections: resolvedCustomSections,
                isMain: isMain
            )
        } previewContent: {
            AgentChatPreview(agent: agent, session: session)
        }
    }

    private func sectionHeader(group: HomeSectionGroup, collapsed: Bool, palette p: RokBotPalette) -> some View {
        Button {
            RokBotHaptics.tick()
            withAnimation(RokBotMotion.tactile) {
                session.home.toggleSection(group.key, rowCount: group.agents.count)
            }
        } label: {
            HStack(spacing: 6) {
                Text(collapsed ? "\(group.key.title) · \(group.agents.count)" : group.key.title)
                    .font(.system(size: 14.5, weight: .semibold))
                    .foregroundStyle(p.textSecondary)
                Image(systemName: "chevron.down")
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(p.textMuted)
                    .rotationEffect(.degrees(collapsed ? -90 : 0))
                    .animation(RokBotMotion.tactile, value: collapsed)
                Spacer()
            }
            .padding(.horizontal, 16)
            .padding(.top, RokBotPad.sectionLabelTop)
            .padding(.bottom, RokBotPad.sectionLabelBottom)
            .contentShape(Rectangle())
        }
        .buttonStyle(RokBotRowPressStyle())
        .accessibilityValue(collapsed ? L10n.t("已折叠", "Collapsed") : L10n.t("已展开", "Expanded"))
    }

    /// Clean sentence-case custom section headers — ZERO folder icons anywhere!
    @ViewBuilder
    private func officialSectionHeader(section: HomeOfficialSection, collapsed: Bool, palette p: RokBotPalette) -> some View {
        let displayTitle = SidebarSection.normalizeTitle(section.title)
        let headerButton = Button {
            RokBotHaptics.tick()
            withAnimation(RokBotMotion.tactile) {
                session.home.toggleCollapsedSectionId(section.id)
            }
        } label: {
            HStack(spacing: 6) {
                if case .pinned = section.kind {
                    Image(systemName: "pin.fill")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(p.textMuted)
                }
                Text(displayTitle.isEmpty ? section.title : displayTitle)
                    .font(.system(size: 14.5, weight: .semibold))
                    .foregroundStyle(p.textSecondary)
                    .lineLimit(1)
                    .truncationMode(.tail)
                if collapsed {
                    Text("\(section.agents.count)")
                        .font(.system(size: 11.5, weight: .medium, design: .rounded))
                        .foregroundStyle(p.textMuted)
                }
                Image(systemName: "chevron.down")
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(p.textMuted)
                    .rotationEffect(.degrees(collapsed ? -90 : 0))
                    .animation(RokBotMotion.tactile, value: collapsed)
                Spacer(minLength: 8)
            }
            .padding(.horizontal, 16)
            .padding(.top, RokBotPad.sectionLabelTop)
            .padding(.bottom, RokBotPad.sectionLabelBottom)
            .contentShape(Rectangle())
        }
        .buttonStyle(RokBotRowPressStyle())
        .accessibilityValue(collapsed ? L10n.t("已折叠", "Collapsed") : L10n.t("已展开", "Expanded"))

        if case .custom(let customSec) = section.kind {
            headerButton.contextMenu {
                if session.home.canMoveSectionUp(id: customSec.id) {
                    Button {
                        Task { try? await session.home.moveSidebarSectionUp(id: customSec.id) }
                    } label: {
                        Label(L10n.t("上移分组", "Move up"), systemImage: "arrow.up")
                    }
                }
                if session.home.canMoveSectionDown(id: customSec.id) {
                    Button {
                        Task { try? await session.home.moveSidebarSectionDown(id: customSec.id) }
                    } label: {
                        Label(L10n.t("下移分组", "Move down"), systemImage: "arrow.down")
                    }
                }
                Button {
                    renameSectionText = customSec.displayTitle
                    renamingSection = customSec
                } label: {
                    Label(L10n.t("重命名分组", "Rename"), systemImage: "pencil")
                }
                Button {
                    editingBotsSection = customSec
                } label: {
                    Label(L10n.t("管理分组 Bot", "Edit Bots"), systemImage: "checklist")
                }
                Divider()
                Button(role: .destructive) {
                    deletingSection = customSec
                } label: {
                    Label(L10n.t("删除分组", "Delete"), systemImage: "trash")
                }
            }
        } else {
            headerButton
        }
    }

    private func emptyStateView(palette p: RokBotPalette) -> some View {
        VStack(spacing: 14) {
            Spacer()
            if session.connectionState == .connecting && session.home.agents.isEmpty {
                ProgressView()
                    .tint(p.textPrimary)
                Text(L10n.t("正在同步 Bot 列表…", "Loading Bots…"))
                    .font(.system(size: 14.5))
                    .foregroundStyle(p.textSecondary)
            } else if (session.shouldShowOfflineUI || session.isManualReconnecting || session.lastReconnectError != nil) && session.home.agents.isEmpty {
                let isRetrying = session.isManualReconnecting
                let errText = isRetrying ? nil : session.lastReconnectError
                let hasErr = (errText?.isEmpty == false)
                if isRetrying {
                    ProgressView()
                        .tint(p.warning)
                        .scaleEffect(1.2)
                } else {
                    Image(systemName: hasErr ? "exclamationmark.triangle" : "wifi.slash")
                        .font(.system(size: 44))
                        .foregroundStyle(hasErr ? p.danger : p.textMuted)
                }
                Text(isRetrying
                     ? L10n.t("正在重连 Host…", "Reconnecting to Host…")
                     : (hasErr ? L10n.t("仍无法连接到 Host", "Still unable to reach Host") : L10n.t("暂时无法连接到 Host", "Unable to reach Host")))
                    .font(.system(size: 17, weight: .semibold))
                    .foregroundStyle(p.textPrimary)
                if let errText, !errText.isEmpty {
                    Text(errText)
                        .font(.system(size: 13))
                        .foregroundStyle(p.danger)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 28)
                }
                Button {
                    RokBotHaptics.lightClick()
                    session.reconnectNow()
                } label: {
                    Text(isRetrying ? L10n.t("重连中…", "Retrying…") : L10n.t("重试连接", "Retry"))
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(p.accentText)
                        .padding(.horizontal, 22)
                        .frame(height: 40)
                        .background(isRetrying ? p.accent.opacity(0.6) : p.accent)
                        .clipShape(Capsule())
                }
                .disabled(isRetrying)
                .buttonStyle(.plain)
                Button {
                    RokBotHaptics.lightClick()
                    session.settingsDeepLinkAnchor = "diagnostics"
                    session.isSettingsPresented = true
                } label: {
                    Text(L10n.t("运行诊断", "Run Diagnostics"))
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundStyle(p.textPrimary)
                        .padding(.horizontal, 20)
                        .frame(height: 36)
                        .background(p.bgCard)
                        .clipShape(Capsule())
                        .overlay(Capsule().stroke(p.border, lineWidth: 1))
                }
                .buttonStyle(.plain)
            } else if visibleAgents.isEmpty && !hiddenAgents.isEmpty {
                Image(systemName: "eye.slash")
                    .font(.system(size: 44))
                    .foregroundStyle(p.textMuted)
                Text(L10n.t("所有 Bot 均已隐藏", "All Bots are hidden"))
                    .font(.system(size: 17, weight: .semibold))
                    .foregroundStyle(p.textPrimary)
                Button {
                    RokBotHaptics.lightClick()
                    showHiddenBotsSheet = true
                } label: {
                    Text(L10n.t("查看已隐藏的 Bot (\(hiddenAgents.count))", "Show hidden Bots (\(hiddenAgents.count))"))
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(p.accentText)
                        .padding(.horizontal, 20)
                        .frame(height: 40)
                        .background(p.accent)
                        .clipShape(Capsule())
                }
                .buttonStyle(.plain)
                Button {
                    showNewBotForm = true
                } label: {
                    Text(L10n.t("新建 Bot", "New Bot"))
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(p.textPrimary)
                        .padding(.horizontal, 20)
                        .frame(height: 38)
                        .background(p.bgSurface2)
                        .clipShape(Capsule())
                }
                .buttonStyle(.plain)
            } else {
                Image(systemName: "bubble.left.and.bubble.right")
                    .font(.system(size: 48))
                    .foregroundStyle(p.textMuted)
                Text(L10n.t("还没有 Bot", "No Bots yet"))
                    .font(.system(size: 18, weight: .semibold))
                    .foregroundStyle(p.textPrimary)
                Button {
                    showNewBotForm = true
                } label: {
                    Text(L10n.t("新建 Bot", "New Bot"))
                        .font(.system(size: 15, weight: .bold))
                        .foregroundStyle(p.accentText)
                        .padding(.horizontal, 24)
                        .frame(height: 44)
                        .background(p.accent)
                        .clipShape(Capsule())
                }
                .buttonStyle(.plain)
            }
            Spacer()
        }
        .frame(maxWidth: .infinity)
    }

    @ViewBuilder
    private func rowMenu(
        agent: AgentSummary,
        isPinned: Bool,
        currentSection: SidebarSection? = nil,
        customSections: [SidebarSection]? = nil,
        isMain isMainOverride: Bool? = nil
    ) -> some View {
        let currentSection = currentSection ?? session.home.sectionForAgent(agent.id)
        let customSections = customSections ?? session.home.customSidebarSections
        let resolvedIsMain = isMainOverride ?? session.home.isMainBot(agent)
        let isUnread = HomeArrangement.groupFor(agent) == .unread || agent.hasUnread || agent.unreadCount > 0

        Button {
            Task {
                do {
                    try await session.home.toggleReadState(agent)
                    RokBotHaptics.confirm()
                } catch {
                    RokBotHaptics.reject()
                    session.showToast(error.localizedDescription)
                }
            }
        } label: {
            Label(
                isUnread ? L10n.t("标为已读", "Mark Read") : L10n.t("标为未读", "Mark Unread"),
                systemImage: isUnread ? "envelope.open" : "envelope.badge"
            )
        }

        if isPinned {
            Button {
                Task {
                    do {
                        try await session.home.togglePin(agent.id)
                        RokBotHaptics.confirm()
                        session.showToast(L10n.t("已取消置顶", "Unpinned"))
                    } catch {
                        RokBotHaptics.reject()
                        session.showToast(error.localizedDescription)
                    }
                }
            } label: {
                Label(L10n.t("取消置顶", "Unpin"), systemImage: "pin.slash")
            }

            if !agent.isGroup {
                let isMain = resolvedIsMain
                Button {
                    RokBotHaptics.menuSelect()
                    Task {
                        do {
                            try await session.home.setMainAgent(isMain ? nil : agent.id)
                            session.showToast(
                                isMain
                                    ? L10n.t("已取消主 Bot 标记", "Cleared Main Bot")
                                    : L10n.t("已将 \(agent.name) 设为主 Bot", "Set \(agent.name) as Main Bot")
                            )
                        } catch {
                            session.showToast(error.localizedDescription)
                        }
                    }
                } label: {
                    Label(
                        isMain ? L10n.t("取消主 Bot", "Unset Main Bot") : L10n.t("设为主 Bot", "Set as Main Bot"),
                        systemImage: isMain ? "star.fill" : "star"
                    )
                }
            }
        } else {
            Button {
                Task {
                    do {
                        try await session.home.togglePin(agent.id)
                        RokBotHaptics.confirm()
                        session.showToast(L10n.t("已置顶到首页", "Pinned to Home"))
                    } catch {
                        RokBotHaptics.reject()
                        session.showToast(error.localizedDescription)
                    }
                }
            } label: {
                Label(L10n.t("置顶", "Pin"), systemImage: "pin")
            }

            if !agent.isGroup {
                let isMain = resolvedIsMain
                Button {
                    RokBotHaptics.menuSelect()
                    Task {
                        do {
                            try await session.home.setMainAgent(isMain ? nil : agent.id)
                            session.showToast(
                                isMain
                                    ? L10n.t("已取消主 Bot 标记", "Cleared Main Bot")
                                    : L10n.t("已将 \(agent.name) 设为主 Bot", "Set \(agent.name) as Main Bot")
                            )
                        } catch {
                            session.showToast(error.localizedDescription)
                        }
                    }
                } label: {
                    Label(
                        isMain ? L10n.t("取消主 Bot", "Unset Main Bot") : L10n.t("设为主 Bot", "Set as Main Bot"),
                        systemImage: isMain ? "star.fill" : "star"
                    )
                }
            }

            Menu {
                ForEach(customSections) { sec in
                    Button {
                        Task {
                            do {
                                try await session.home.moveAgent(agent.id, toSectionId: sec.id)
                                RokBotHaptics.confirm()
                                session.showToast(L10n.t("已移入「\(sec.displayTitle)」", "Moved to \"\(sec.displayTitle)\""))
                            } catch {
                                RokBotHaptics.reject()
                                session.showToast(error.localizedDescription)
                            }
                        }
                    } label: {
                        if currentSection?.id == sec.id {
                            Label(sec.displayTitle, systemImage: "checkmark")
                        } else {
                            Text(sec.displayTitle)
                        }
                    }
                }
                if currentSection != nil {
                    Divider()
                    Button {
                        Task {
                            do {
                                try await session.home.moveAgent(agent.id, toSectionId: nil)
                                RokBotHaptics.confirm()
                                session.showToast(L10n.t("已移至其他 Bot", "Moved to Other Bots"))
                            } catch {
                                RokBotHaptics.reject()
                                session.showToast(error.localizedDescription)
                            }
                        }
                    } label: {
                        Label(L10n.t("移出分组（其他 Bot）", "Remove from Group"), systemImage: "minus.circle")
                    }
                }
                Divider()
                Button {
                    newSectionPreselectedIds = [agent.id]
                    showNewSectionForm = true
                } label: {
                    Label(L10n.t("新建分组…", "New Section…"), systemImage: "plus.circle")
                }
            } label: {
                Label(L10n.t("移入分组", "Move to"), systemImage: "rectangle.stack")
            }
        }

        Button {
            renameAgentText = agent.name
            renamingAgent = agent
        } label: {
            Label(L10n.t("重命名", "Rename"), systemImage: "pencil")
        }

        Divider()

        Button(role: .destructive) {
            Task {
                do {
                    try await session.home.hideAgent(agent.id)
                    RokBotHaptics.confirm()
                    session.showToast(L10n.t("已隐藏，可在列表底部恢复", "Hidden — restore from Hidden Bots"))
                } catch {
                    RokBotHaptics.reject()
                    session.showToast(error.localizedDescription)
                }
            }
        } label: {
            Label(L10n.t("隐藏", "Hide"), systemImage: "eye.slash")
        }

        Menu {
            Button {
                RokBotHaptics.lightClick()
                UIPasteboard.general.string = agent.id
                session.showToast(L10n.t("已复制 Bot ID", "Bot ID copied"))
            } label: {
                Label(L10n.t("复制 Bot ID", "Copy ID"), systemImage: "doc.on.doc")
            }

            Button {
                Task {
                    do {
                        try await session.home.toggleNotifications(agent)
                        RokBotHaptics.confirm()
                        session.showToast(
                            agent.notifyOnUpdatesEnabled
                                ? L10n.t("已静音此 Bot 通知", "Notifications muted")
                                : L10n.t("已开启此 Bot 通知", "Notifications enabled")
                        )
                    } catch {
                        RokBotHaptics.reject()
                        session.showToast(error.localizedDescription)
                    }
                }
            } label: {
                Label(
                    agent.notifyOnUpdatesEnabled ? L10n.t("关闭通知", "Mute notifications") : L10n.t("开启通知", "Enable notifications"),
                    systemImage: agent.notifyOnUpdatesEnabled ? "bell.slash" : "bell"
                )
            }

            if !resolvedIsMain {
                Divider()
                Button(role: .destructive) {
                    deleteCandidate = agent
                } label: {
                    Label(L10n.t("删除", "Delete"), systemImage: "trash")
                }
            }
        } label: {
            Label(L10n.t("更多", "More"), systemImage: "ellipsis.circle")
        }
    }
}

// MARK: - Failures & Hidden Controls

private struct FailuresButton: View {
    let count: Int
    let action: () -> Void
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        Button(action: action) {
            HStack(spacing: 4) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .font(.system(size: 12, weight: .semibold))
                Text("\(count)")
                    .font(.system(size: 12, weight: .bold).monospacedDigit())
            }
            .foregroundStyle(p.danger)
            .padding(.horizontal, 10)
            .frame(height: 32)
            .background(p.danger.opacity(0.12))
            .clipShape(Capsule())
            .overlay(Capsule().stroke(p.danger.opacity(0.35), lineWidth: 1))
        }
        .buttonStyle(RokBotTactileButtonStyle())
        .accessibilityLabel(L10n.t("\(count) 条消息发送失败", "\(count) failed sends"))
    }
}

private struct HiddenBotsSection: View {
    let count: Int
    let onTap: () -> Void
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        Button(action: onTap) {
            HStack(spacing: 10) {
                Image(systemName: "eye.slash")
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(p.textMuted)
                Text(L10n.t("已隐藏的 Bot · \(count)", "Hidden Bots · \(count)"))
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(p.textSecondary)
                Spacer()
                ChevronGlyph()
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 14)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

// MARK: - Standalone PinnedStrip + Live Context Menu Chat Preview

private struct PinnedCenteredGridLayout: Layout {
    let columns: Int
    let cellWidth: CGFloat
    let rowSpacing: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard !subviews.isEmpty else { return .zero }
        let rowCount = (subviews.count + columns - 1) / columns
        let rowHeight: CGFloat = 136
        let totalHeight = CGFloat(rowCount) * rowHeight + CGFloat(max(0, rowCount - 1)) * rowSpacing
        let width = proposal.width ?? (CGFloat(min(subviews.count, columns)) * cellWidth)
        return CGSize(width: width, height: totalHeight)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard !subviews.isEmpty else { return }
        let rowHeight: CGFloat = 136
        var idx = 0
        var row = 0
        while idx < subviews.count {
            let end = min(idx + columns, subviews.count)
            let countInRow = end - idx
            let rowWidth = CGFloat(countInRow) * cellWidth
            let startX = bounds.minX + (bounds.width - rowWidth) / 2.0
            let y = bounds.minY + CGFloat(row) * (rowHeight + rowSpacing)
            for col in 0..<countInRow {
                let x = startX + CGFloat(col) * cellWidth
                subviews[idx + col].place(
                    at: CGPoint(x: x, y: y),
                    anchor: .topLeading,
                    proposal: ProposedViewSize(width: cellWidth, height: rowHeight)
                )
            }
            idx = end
            row += 1
        }
    }
}

private struct PinnedStrip<MenuContent: View>: View {
    let agents: [AgentSummary]
    let pinnedIds: [String]
    let containerWidth: CGFloat
    let home: HomeViewModel
    let session: AppSessionViewModel
    let isOffline: Bool
    let onOpenAgent: (String) -> Void
    @ViewBuilder let menuContent: (AgentSummary) -> MenuContent

    var body: some View {
        let cellWidth = max(100, (containerWidth - 24) / 3.0)
        let globalStyle = session.globalAvatarStyle
        PinnedCenteredGridLayout(columns: 3, cellWidth: cellWidth, rowSpacing: 8) {
            ForEach(agents) { agent in
                PinnedTile(
                    agent: agent,
                    members: home.memberAvatars(for: agent),
                    isOffline: isOffline,
                    cellWidth: cellWidth,
                    globalAvatarStyle: globalStyle,
                    isMain: home.isMainBot(agent),
                    session: session,
                    onTap: { onOpenAgent(agent.id) },
                    menuContent: { menuContent(agent) }
                )
            }
        }
        .frame(maxWidth: .infinity, alignment: .center)
        .padding(.horizontal, 12)
        .padding(.vertical, 12)
    }
}

private struct PinnedTile<MenuContent: View>: View {
    let agent: AgentSummary
    let members: [AgentSummary]
    let isOffline: Bool
    let cellWidth: CGFloat
    let globalAvatarStyle: BotAvatarStyle
    let isMain: Bool
    let session: AppSessionViewModel
    let onTap: () -> Void
    @ViewBuilder let menuContent: () -> MenuContent

    @Environment(\.colorScheme) private var scheme

    private var showUnreadDot: Bool {
        HomeArrangement.shouldShowUnreadDot(agent)
    }

    private var isTyping: Bool {
        agent.isRunning || agent.isComposingMessage || agent.hasActiveBackgroundWork
    }

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        Button {
            RokBotHaptics.lightClick()
            onTap()
        } label: {
            VStack(spacing: 6) {
                ZStack(alignment: .bottomTrailing) {
                    AgentAvatarView(
                        agent: agent,
                        members: members,
                        size: 100,
                        showRunningDot: false,
                        dimmed: isOffline,
                        globalStyle: globalAvatarStyle,
                        http: session.http
                    )

                    if isMain {
                        NotchedMainStarBadge(bgColor: p.bgPaper)
                            .offset(x: -3, y: -3)
                    }
                }
                .frame(width: 100, height: 100)

                HStack(spacing: 5) {
                    Text(agent.name)
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(p.textPrimary)
                        .lineLimit(1)
                        .truncationMode(.tail)

                    if showUnreadDot {
                        Circle()
                            .fill(p.blueAccent)
                            .frame(width: 10.5, height: 10.5)
                    }
                }
                .padding(.horizontal, 4)
            }
            .frame(width: cellWidth, height: 142)
            .contentShape(Rectangle())
        }
        .buttonStyle(RokBotFlatRowPressStyle(palette: p))
        .contentShape(.contextMenuPreview, RoundedRectangle(cornerRadius: 16, style: .continuous))
        .contextMenu {
            menuContent()
        } preview: {
            AgentChatPreview(agent: agent, session: session)
        }
    }
}

private struct NotchedMainStarBadge: View {
    let bgColor: Color

    var body: some View {
        ZStack {
            Circle()
                .fill(bgColor)
                .frame(width: 22, height: 22)
            Circle()
                .fill(Color(rokHex: "#FF9800"))
                .frame(width: 18, height: 18)
            Image(systemName: "star.fill")
                .font(.system(size: 10, weight: .bold))
                .foregroundStyle(.white)
        }
        .accessibilityLabel(L10n.t("主助手", "Main Bot"))
    }
}

private struct AgentChatPreview: View {
    let agent: AgentSummary
    let session: AppSessionViewModel

    @Environment(\.colorScheme) private var scheme
    @State private var tailEntries: [TranscriptEntry] = []

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        VStack(alignment: .leading, spacing: 0) {
            // Header
            HStack(spacing: 10) {
                AgentAvatarView(
                    agent: agent,
                    members: session.home.memberAvatars(for: agent),
                    size: 30,
                    globalStyle: session.globalAvatarStyle,
                    http: session.http
                )
                VStack(alignment: .leading, spacing: 1) {
                    Text(agent.name)
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(p.textPrimary)
                        .lineLimit(1)
                    Text((agent.isRunning || agent.hasActiveBackgroundWork)
                         ? L10n.t("正在处理…", "Working…")
                         : (agent.isGroup ? L10n.t("群聊 · \(agent.memberIds.count) 位成员", "Group · \(agent.memberIds.count) members") : (agent.title.isEmpty ? "RokBot" : agent.title)))
                        .font(.system(size: 11.5))
                        .foregroundStyle(p.textSecondary)
                        .lineLimit(1)
                }
                Spacer()
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(p.bgHeader)

            Rectangle().fill(p.border).frame(height: 0.6)

            // Cached tail preview
            VStack(alignment: .leading, spacing: 8) {
                if tailEntries.isEmpty {
                    let preview = TranscriptNormaliser.stripMarkdownForPreview(agent.previewText)
                    if preview.isEmpty {
                        Text(L10n.t("暂无最近消息", "No recent messages"))
                            .font(.system(size: 13.5))
                            .foregroundStyle(p.textMuted)
                            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .center)
                    } else {
                        HStack {
                            Text(preview)
                                .font(.system(size: 14))
                                .foregroundStyle(p.textPrimary)
                                .lineLimit(5)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 9)
                                .background(p.assistantBubble)
                                .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                            Spacer(minLength: 24)
                        }
                        Spacer(minLength: 0)
                    }
                } else {
                    ForEach(tailEntries) { entry in
                        let isUser = (entry.role ?? "").lowercased() == "user"
                        let snippet = TranscriptNormaliser.stripMarkdownForPreview(entry.content ?? "")
                        if !snippet.isEmpty {
                            HStack {
                                if isUser { Spacer(minLength: 36) }
                                Text(snippet)
                                    .font(.system(size: 13.5))
                                    .foregroundStyle(isUser ? p.userBubbleText : p.assistantBubbleText)
                                    .lineLimit(3)
                                    .padding(.horizontal, 11)
                                    .padding(.vertical, 7)
                                    .background(isUser ? p.userBubble : p.assistantBubble)
                                    .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                                if !isUser { Spacer(minLength: 36) }
                            }
                        }
                    }
                    Spacer(minLength: 0)
                }
            }
            .padding(12)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .background(p.bgPaper)
        }
        .frame(width: 316, height: 220)
        .task(id: agent.id) {
            guard let hostId = session.hostProfile?.hostId, !hostId.isEmpty else { return }
            let cached = await session.store.loadTail(hostId: hostId, agentId: agent.id)
            let visible = cached.filter { entry in
                let role = (entry.role ?? "").lowercased()
                let isChatRole = (entry.kind == "message" || entry.kind == "send-message") && (role == "user" || role == "assistant")
                let text = (entry.content ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                return isChatRole && !text.isEmpty
            }
            tailEntries = Array(visible.suffix(4))
        }
    }
}

// MARK: - Home Row (1:1 Spring-Damped AgentSwipeRow + Markdown-stripped previews)

private struct AgentSwipeRow<Content: View, MenuContent: View, PreviewContent: View>: View {
    let agent: AgentSummary
    let isPinned: Bool
    var containerWidth: CGFloat = 390
    @Binding var openSwipeAgentId: String?
    let onOpen: () -> Void
    let onTogglePin: () -> Void
    let onToggleRead: () -> Void
    let onHide: () -> Void
    @ViewBuilder let content: () -> Content
    @ViewBuilder let contextMenuContent: () -> MenuContent
    @ViewBuilder let previewContent: () -> PreviewContent

    @Environment(\.colorScheme) private var scheme
    @State private var offsetX: CGFloat = 0
    @State private var dragStartOffset: CGFloat? = nil
    @State private var axisLock: AxisLock? = nil
    private var rowWidth: CGFloat { max(280, containerWidth) }
    @State private var fullSwipeArmed = false
    @State private var trailingFullSwipeArmed = false
    @State private var trailingDetentFired = false
    @State private var isHiding = false
    @State private var isHeightCollapsed = false

    private enum AxisLock {
        case horizontal
        case vertical
    }

    private let trailingLaneWidth: CGFloat = 78
    private var trailingOpenWidth: CGFloat { trailingLaneWidth * 2 } // 156pt
    private let trailingDetent: CGFloat = -78
    private var trailingFullSwipeThreshold: CGFloat { max(210, rowWidth * 0.56) }
    private let leadingOpenWidth: CGFloat = 78
    private var leadingFullSwipeThreshold: CGFloat { max(180, rowWidth * 0.60) }
    private let fullSwipeHysteresis: CGFloat = 24

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        let trailingProgress = min(1.0, max(0.0, -offsetX / trailingOpenWidth))
        let leadingProgress = min(1.0, max(0.0, offsetX / leadingOpenWidth))
        let trailingIconScale = RokBotSwipeCurve.iconScale(progress: trailingProgress, armed: trailingFullSwipeArmed)
        let leadingIconScale = RokBotSwipeCurve.iconScale(progress: leadingProgress, armed: fullSwipeArmed)

        ZStack {
            // Leading (swipe-RIGHT): Read / Unread (#0A84FF, full-swipe at 60%)
            if offsetX > 2 && !isHiding {
                HStack(spacing: 0) {
                    Button {
                        RokBotHaptics.confirm()
                        withAnimation(RokBotMotion.swipe) {
                            offsetX = 0
                            if openSwipeAgentId == agent.id { openSwipeAgentId = nil }
                        }
                        onToggleRead()
                    } label: {
                        let rowUnread = HomeArrangement.groupFor(agent) == .unread || agent.hasUnread || agent.unreadCount > 0
                        VStack(spacing: 4) {
                            Image(systemName: rowUnread ? "envelope.open.fill" : "envelope.badge.fill")
                                .font(.system(size: 16, weight: .semibold))
                                .scaleEffect(leadingIconScale)
                            Text(rowUnread ? L10n.t("已读", "Read") : L10n.t("未读", "Unread"))
                                .font(.system(size: 11.5, weight: .semibold))
                                .lineLimit(1)
                        }
                        .foregroundStyle(.white)
                        .frame(width: max(leadingOpenWidth, offsetX), height: 80)
                        .background(Color(rokHex: "#0A84FF"))
                        .opacity(min(1.0, 0.45 + 0.55 * leadingProgress))
                    }
                    .buttonStyle(.plain)
                    Spacer(minLength: 0)
                }
            }

            // Trailing (swipe-LEFT): Pin (gray) + Hide (#E5484D) at 78pt full-height lanes (156pt), 160ms arm expansion
            if offsetX < -2 {
                HStack(spacing: 0) {
                    Spacer(minLength: 0)
                    if !isHiding {
                        Button {
                            RokBotHaptics.confirm()
                            withAnimation(RokBotMotion.swipe) {
                                offsetX = 0
                                if openSwipeAgentId == agent.id { openSwipeAgentId = nil }
                            }
                            onTogglePin()
                        } label: {
                            VStack(spacing: 4) {
                                Image(systemName: isPinned ? "pin.slash.fill" : "pin.fill")
                                    .font(.system(size: 16, weight: .semibold))
                                    .scaleEffect(RokBotSwipeCurve.iconScale(progress: trailingProgress))
                                Text(isPinned ? L10n.t("取消置顶", "Unpin") : L10n.t("置顶", "Pin"))
                                    .font(.system(size: 11.5, weight: .semibold))
                                    .lineLimit(1)
                            }
                            .foregroundStyle(.white)
                            .frame(width: trailingFullSwipeArmed ? 0 : trailingLaneWidth, height: 80)
                            .clipped()
                            .background(Color(rokHex: "#8E8E93"))
                            .opacity(trailingFullSwipeArmed ? 0 : trailingProgress)
                        }
                        .buttonStyle(.plain)
                    }

                    Button {
                        performHide()
                    } label: {
                        VStack(spacing: 4) {
                            Image(systemName: "eye.slash.fill")
                                .font(.system(size: 16, weight: .semibold))
                                .scaleEffect(trailingIconScale)
                            Text(L10n.t("隐藏", "Hide"))
                                .font(.system(size: 11.5, weight: .semibold))
                                .lineLimit(1)
                        }
                        .foregroundStyle(.white)
                        .frame(
                            width: (trailingFullSwipeArmed || isHiding)
                                ? max(trailingLaneWidth, -offsetX)
                                : max(trailingLaneWidth, -offsetX - trailingLaneWidth),
                            height: 80
                        )
                        .background(Color(rokHex: "#E5484D"))
                        .opacity(min(1.0, trailingProgress * 1.06))
                    }
                    .buttonStyle(.plain)
                }
                .animation(.easeOut(duration: 0.16), value: trailingFullSwipeArmed)
            }

            // Foreground row: native .contextMenu for instant tactile lift & live preview popup + scroll-safe swipe
            Button {
                if let openId = openSwipeAgentId {
                    withAnimation(RokBotMotion.swipe) {
                        openSwipeAgentId = nil
                        if openId == agent.id { offsetX = 0 }
                    }
                } else {
                    RokBotHaptics.lightClick()
                    onOpen()
                }
            } label: {
                content()
                    .background(p.bgPaper)
                    .contentShape(Rectangle())
            }
            .buttonStyle(RokBotFlatRowPressStyle(palette: p))
            .contentShape(.contextMenuPreview, RoundedRectangle(cornerRadius: 16, style: .continuous))
            .contextMenu {
                contextMenuContent()
            } preview: {
                previewContent()
            }
            .offset(x: offsetX)
        }
        .frame(height: isHeightCollapsed ? 0 : nil, alignment: .top)
        .opacity(isHeightCollapsed ? 0 : 1)
        .clipped()
        .allowsHitTesting(!isHiding)
        .onAppear {
            if !agent.isHiddenFromSidebar {
                isHiding = false
                isHeightCollapsed = false
                offsetX = 0
                trailingFullSwipeArmed = false
            }
        }
        .onChange(of: agent.isHiddenFromSidebar) { _, hidden in
            if !hidden {
                isHiding = false
                isHeightCollapsed = false
                offsetX = 0
                trailingFullSwipeArmed = false
            }
        }
        .background(
            HomeRowHorizontalSwipeOverlay(
                isEnabled: !isHiding,
                onChanged: { tx in
                    if dragStartOffset == nil {
                        dragStartOffset = offsetX
                        if openSwipeAgentId != nil && openSwipeAgentId != agent.id {
                            withAnimation(RokBotMotion.swipe) {
                                openSwipeAgentId = nil
                            }
                        }
                    }
                    let base = dragStartOffset ?? 0
                    let raw = base + tx
                    let next: CGFloat
                    if raw < 0 {
                        next = rokBotRubberBand(raw, limit: trailingFullSwipeThreshold + 24)
                        if next <= trailingDetent && !trailingDetentFired {
                            trailingDetentFired = true
                            RokBotHaptics.detent()
                        } else if next > trailingDetent {
                            trailingDetentFired = false
                        }
                        if !trailingFullSwipeArmed && -next >= trailingFullSwipeThreshold {
                            withAnimation(.easeOut(duration: 0.16)) {
                                trailingFullSwipeArmed = true
                            }
                            RokBotHaptics.detent()
                        } else if trailingFullSwipeArmed && -next < trailingFullSwipeThreshold - fullSwipeHysteresis {
                            withAnimation(.easeOut(duration: 0.16)) {
                                trailingFullSwipeArmed = false
                            }
                            RokBotHaptics.tick()
                        }
                        fullSwipeArmed = false
                    } else {
                        next = rokBotRubberBand(raw, limit: leadingFullSwipeThreshold + 28)
                        if !fullSwipeArmed && next >= leadingFullSwipeThreshold {
                            fullSwipeArmed = true
                            RokBotHaptics.detent()
                        } else if fullSwipeArmed && next < leadingFullSwipeThreshold - fullSwipeHysteresis {
                            fullSwipeArmed = false
                            RokBotHaptics.tick()
                        }
                        trailingDetentFired = false
                        if trailingFullSwipeArmed {
                            withAnimation(.easeOut(duration: 0.16)) {
                                trailingFullSwipeArmed = false
                            }
                        }
                    }
                    offsetX = next
                },
                onEnded: { _, vx in
                    let armed = fullSwipeArmed
                    let trailingArmed = trailingFullSwipeArmed
                    dragStartOffset = nil
                    fullSwipeArmed = false
                    trailingDetentFired = false
                    guard !isHiding else { return }

                    if armed || (offsetX >= leadingFullSwipeThreshold) || (offsetX > 36 && vx >= 520) {
                        RokBotHaptics.confirm()
                        onToggleRead()
                        withAnimation(RokBotMotion.swipe) {
                            offsetX = 0
                            if openSwipeAgentId == agent.id { openSwipeAgentId = nil }
                        }
                    } else if trailingArmed || (-offsetX >= trailingFullSwipeThreshold) {
                        performHide()
                    } else if offsetX >= leadingOpenWidth * 0.55 {
                        withAnimation(RokBotMotion.swipe) {
                            offsetX = leadingOpenWidth
                            openSwipeAgentId = agent.id
                        }
                    } else if offsetX <= trailingDetent || (offsetX < -24 && vx <= -420) {
                        withAnimation(RokBotMotion.swipe) {
                            trailingFullSwipeArmed = false
                            offsetX = -trailingOpenWidth
                            openSwipeAgentId = agent.id
                        }
                    } else {
                        withAnimation(RokBotMotion.swipe) {
                            trailingFullSwipeArmed = false
                            offsetX = 0
                            if openSwipeAgentId == agent.id { openSwipeAgentId = nil }
                        }
                    }
                }
            )
        )
        .onChange(of: openSwipeAgentId) { _, newId in
            if newId != agent.id && offsetX != 0 && !isHiding {
                withAnimation(RokBotMotion.swipe) {
                    trailingFullSwipeArmed = false
                    offsetX = 0
                }
            }
        }
    }

    private func performHide() {
        guard !isHiding else { return }
        RokBotHaptics.detent()
        if openSwipeAgentId == agent.id { openSwipeAgentId = nil }
        trailingFullSwipeArmed = true
        withAnimation(.easeInOut(duration: 0.22)) {
            isHiding = true
            offsetX = -max(rowWidth + 40, 440)
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.04) {
            withAnimation(.easeInOut(duration: 0.24)) {
                isHeightCollapsed = true
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.28) {
            onHide()
        }
    }
}

private struct TypingDots: View {
    @Environment(\.colorScheme) private var scheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        TimelineView(.animation(minimumInterval: 1.0 / 30.0, paused: reduceMotion || scenePhase != .active)) { timeline in
            let t = timeline.date.timeIntervalSinceReferenceDate
            HStack(spacing: 3) {
                ForEach(0..<3, id: \.self) { idx in
                    let wave: Double = reduceMotion
                        ? (idx == 1 ? 0.7 : 0.45)
                        : (0.5 + 0.5 * sin(t * 5.0 - Double(idx) * 0.9))
                    Circle()
                        .fill(p.blueAccent)
                        .frame(width: 4.5, height: 4.5)
                        .opacity(0.35 + 0.65 * wave)
                        .scaleEffect(0.82 + 0.30 * wave)
                }
            }
        }
    }
}

private struct HomeHiddenCallButtonHost: View {
    let session: AppSessionViewModel

    var body: some View {
        HiddenCallButton(
            durationSeconds: session.voiceCall.durationSeconds,
            compact: true,
            agent: session.voiceCallAgentId.flatMap { session.home.agent(for: $0) },
            avatarStyle: session.globalAvatarStyle,
            isMuted: session.voiceCall.isMuted,
            callState: session.voiceCall.state,
            http: session.http
        ) {
            session.expandVoiceCall()
        }
    }
}

private struct RunningAvatarPulseWrapper<Content: View>: View {
    let isRunning: Bool
    @ViewBuilder let content: () -> Content
    @State private var pulseActive = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        content()
            .opacity(isRunning && pulseActive && !reduceMotion ? 0.85 : 1.0)
            .onAppear {
                guard isRunning, !reduceMotion else { return }
                withAnimation(.easeInOut(duration: 1.0).repeatForever(autoreverses: true)) {
                    pulseActive = true
                }
            }
            .onChange(of: isRunning) { _, running in
                if running && !reduceMotion {
                    withAnimation(.easeInOut(duration: 1.0).repeatForever(autoreverses: true)) {
                        pulseActive = true
                    }
                } else {
                    withAnimation(.easeOut(duration: 0.15)) {
                        pulseActive = false
                    }
                }
            }
    }
}

private struct ActivityLabel: View {
    let text: String
    @Environment(\.colorScheme) private var scheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var shimmerPhase: CGFloat = -1.0

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        if reduceMotion {
            Text(text)
                .font(.system(size: RokBotType.listPreviewSize, weight: .medium))
                .foregroundStyle(p.textSecondary)
                .lineLimit(1)
        } else {
            Text(text)
                .font(.system(size: RokBotType.listPreviewSize, weight: .medium))
                .foregroundStyle(p.textSecondary.opacity(0.75))
                .lineLimit(1)
                .overlay(
                    Text(text)
                        .font(.system(size: RokBotType.listPreviewSize, weight: .medium))
                        .foregroundStyle(p.textPrimary.opacity(0.95))
                        .lineLimit(1)
                        .mask(
                            LinearGradient(
                                stops: [
                                    .init(color: .clear, location: 0.0),
                                    .init(color: .white, location: 0.5),
                                    .init(color: .clear, location: 1.0),
                                ],
                                startPoint: .leading,
                                endPoint: .trailing
                            )
                            .scaleEffect(x: 0.55, y: 1.0)
                            .offset(x: shimmerPhase * 220)
                        )
                )
                .clipped()
                .onAppear {
                    shimmerPhase = -1.0
                    withAnimation(.linear(duration: 1.25).repeatForever(autoreverses: false)) {
                        shimmerPhase = 1.0
                    }
                }
        }
    }
}

@MainActor
private enum HomeRowPreviewCache {
    struct Entry {
        let attributed: AttributedString
        let timestamp: String
    }

    private final class Box: NSObject {
        let value: Entry
        init(_ value: Entry) { self.value = value }
    }

    private static let cache: NSCache<NSString, Box> = {
        let c = NSCache<NSString, Box>()
        c.countLimit = 512
        return c
    }()

    static func timestamp(agentId: String, sortTimestamp: Double, timeZone: TimeZone) -> String {
        let bucket = Int(sortTimestamp / 60_000)
        let key = "ts|\(agentId)|\(bucket)|\(timeZone.identifier)" as NSString
        if let hit = cache.object(forKey: key) {
            return hit.value.timestamp
        }
        let formatted = RokBotDateFormatter.listTime(sortTimestamp, timeZone: timeZone)
        cache.setObject(Box(Entry(attributed: AttributedString(), timestamp: formatted)), forKey: key)
        return formatted
    }

    static func preview(
        agentId: String,
        rawPreview: String,
        groupKey: HomeGroupKey,
        isDark: Bool,
        palette p: RokBotPalette,
        weight: Font.Weight,
        alreadyNormalized: Bool = false
    ) -> AttributedString {
        let isRunning = groupKey == .running
        let isPending = groupKey == .pending
        let key = "pv|\(agentId)|\(isRunning ? 1 : 0)|\(isPending ? 1 : 0)|\(isDark ? 1 : 0)|\(alreadyNormalized ? 1 : 0)|\(rawPreview)" as NSString
        if let hit = cache.object(forKey: key) {
            return hit.value.attributed
        }
        let baseFont = Font.system(size: RokBotType.listPreviewSize, weight: weight)
        let baseColor = isPending ? p.warning : p.textSecondary
        let clean = alreadyNormalized ? rawPreview : rawPreview.normalizedRichPreviewMarkdown
        let out: AttributedString
        if clean.isEmpty {
            var plain = AttributedString(rawPreview)
            plain.font = baseFont
            plain.foregroundColor = baseColor
            out = plain
        } else if var attr = try? AttributedString(
            markdown: clean,
            options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        ) {
            attr.font = baseFont
            attr.foregroundColor = baseColor
            for run in attr.runs {
                if let intent = run.inlinePresentationIntent {
                    if intent.contains(.stronglyEmphasized) {
                        attr[run.range].font = Font.system(size: RokBotType.listPreviewSize, weight: .semibold)
                        attr[run.range].foregroundColor = p.textPrimary
                    } else if intent.contains(.emphasized) {
                        attr[run.range].font = Font.system(size: RokBotType.listPreviewSize, weight: weight).italic()
                    } else if intent.contains(.code) {
                        attr[run.range].font = .system(size: RokBotType.listPreviewSize - 1, design: .monospaced)
                        attr[run.range].backgroundColor = p.bgSurface2
                        attr[run.range].foregroundColor = p.textPrimary
                    }
                }
            }
            out = attr
        } else {
            var fallback = AttributedString(clean)
            fallback.font = baseFont
            fallback.foregroundColor = baseColor
            out = fallback
        }
        cache.setObject(Box(Entry(attributed: out, timestamp: "")), forKey: key)
        return out
    }
}

private struct AgentListRow: View, Equatable {
    let agent: AgentSummary
    let groupKey: HomeGroupKey
    let members: [AgentSummary]
    let draft: AgentDraft?
    let isPinned: Bool
    var isMain: Bool = false
    let isOffline: Bool
    let globalStyle: BotAvatarStyle
    let timeZone: TimeZone
    let http: RokBotHTTPClient

    @Environment(\.colorScheme) private var scheme

    nonisolated static func == (lhs: AgentListRow, rhs: AgentListRow) -> Bool {
        lhs.agent == rhs.agent
            && lhs.groupKey == rhs.groupKey
            && lhs.members == rhs.members
            && lhs.draft == rhs.draft
            && lhs.isPinned == rhs.isPinned
            && lhs.isMain == rhs.isMain
            && lhs.isOffline == rhs.isOffline
            && lhs.globalStyle == rhs.globalStyle
            && lhs.timeZone == rhs.timeZone
    }

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        HStack(spacing: 14) {
            ZStack(alignment: .bottomTrailing) {
                RunningAvatarPulseWrapper(isRunning: groupKey == .running) {
                    AgentAvatarView(
                        agent: agent,
                        members: members,
                        size: 52,
                        showRunningDot: false,
                        dimmed: isOffline,
                        globalStyle: globalStyle,
                        http: http
                    )
                }
                if isMain {
                    NotchedMainStarBadge(bgColor: p.bgPaper)
                        .offset(x: 3, y: 3)
                }
            }

            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Text(agent.name)
                        .font(.system(size: 17.5, weight: RokBotType.listTitleWeight))
                        .foregroundStyle(p.textPrimary)
                        .lineLimit(1)
                    if isPinned {
                        Image(systemName: "pin.fill")
                            .font(.system(size: 11.5))
                            .foregroundStyle(p.textMuted)
                    }
                    Spacer()
                    Text(HomeRowPreviewCache.timestamp(agentId: agent.id, sortTimestamp: agent.sortTimestamp, timeZone: timeZone))
                        .font(.system(size: 13.5))
                        .foregroundStyle(p.textMuted)
                }

                HStack(spacing: 8) {
                    if let draft, !draft.isEmpty {
                        HStack(spacing: 4) {
                            Text(L10n.t("[草稿]", "[Draft]"))
                                .foregroundStyle(p.danger)
                            Text(HomeRowPreviewCache.preview(
                                agentId: agent.id,
                                rawPreview: draft.text,
                                groupKey: groupKey,
                                isDark: p.isDark,
                                palette: p,
                                weight: .regular
                            ))
                        }
                        .font(.system(size: 15.5))
                        .lineLimit(1)
                    } else if groupKey == .running {
                        ActivityLabel(text: rowPreview)
                    } else {
                        let parsed = rowParsedPreview
                        HStack(spacing: 4) {
                            if let authorPrefix = groupAuthorPrefix {
                                Text(authorPrefix)
                                    .font(.system(size: RokBotType.listPreviewSize, weight: groupKey == .pending ? .medium : .regular))
                                    .foregroundStyle(groupKey == .pending ? p.warning : p.textSecondary)
                                    .lineLimit(1)
                            }
                            if let mediaKind = parsed.mediaKind {
                                HStack(spacing: 3) {
                                    Image(systemName: mediaKind.systemImage)
                                        .font(.system(size: 10.5, weight: .semibold))
                                    Text(
                                        (parsed.mediaCount ?? 0) > 1
                                            ? "\(mediaKind.label) ×\(parsed.mediaCount!)"
                                            : mediaKind.label
                                    )
                                    .font(.system(size: 11, weight: .medium))
                                }
                                .foregroundStyle(p.textPrimary)
                                .padding(.horizontal, 5)
                                .frame(height: 18)
                                .background(
                                    RoundedRectangle(cornerRadius: 5, style: .continuous)
                                        .fill(p.bgSurface2)
                                )
                            }
                            ForEach(Array(parsed.toneTags.enumerated()), id: \.offset) { _, tone in
                                Text(tone)
                                    .font(.system(size: 11).italic())
                                    .foregroundStyle(p.textSecondary)
                                    .padding(.horizontal, 4.5)
                                    .frame(height: 17)
                                    .background(
                                        RoundedRectangle(cornerRadius: 4, style: .continuous)
                                            .fill(p.bgSurface2.opacity(0.75))
                                    )
                            }
                            if !parsed.body.isEmpty {
                                Text(HomeRowPreviewCache.preview(
                                    agentId: agent.id,
                                    rawPreview: parsed.body,
                                    groupKey: groupKey,
                                    isDark: p.isDark,
                                    palette: p,
                                    weight: groupKey == .pending ? .medium : .regular,
                                    alreadyNormalized: true
                                ))
                                .font(.system(size: 15.5))
                                .lineLimit(1)
                            }
                        }
                    }

                    Spacer()

                    if HomeArrangement.shouldShowUnreadDot(agent, groupKey: groupKey) {
                        Circle()
                            .fill(p.blueAccent)
                            .frame(width: 10.5, height: 10.5)
                    }
                }
            }
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 10)
        .frame(minHeight: 82)
    }

    private var groupAuthorPrefix: String? {
        guard agent.isGroup,
              let authorId = agent.lastMessageAuthorId,
              let author = members.first(where: { $0.id == authorId }) else {
            return nil
        }
        return "\(author.name):"
    }

    private var rowParsedPreview: ParsedRichPreview {
        switch groupKey {
        case .pending:
            let baseRaw = agent.awaitingSummary ?? (agent.pendingAction?.kind == .approval
                ? L10n.t("等待你的确认", "Waiting for your approval")
                : L10n.t("等待你的回复", "Waiting for your reply"))
            let parsed = PreviewRichParser.parse(baseRaw)
            if parsed.body.isEmpty && parsed.mediaKind == nil {
                return ParsedRichPreview(body: TranscriptNormaliser.stripMarkdownForPreview(baseRaw))
            }
            return parsed
        case .running:
            let formatted = TaskDescriptionFormatter.formatProgressHeadlineAndDetail(
                progress: agent.activeProgress,
                fallbackUserTask: nil,
                isRunning: agent.isRunning || agent.isComposingMessage,
                isChinese: L10n.isChinese
            )
            let body: String
            if !formatted.headline.isEmpty {
                body = TranscriptNormaliser.stripMarkdownForPreview(formatted.headline)
            } else if let prog = agent.progressText, let clean = TaskDescriptionFormatter.cleanNaturalTaskText(prog, isChinese: L10n.isChinese) {
                body = clean
            } else {
                let raw = TranscriptNormaliser.stripMarkdownForPreview(agent.previewText)
                body = raw.isEmpty ? L10n.t("正在处理你的请求", "Working on your request") : "\(raw)…"
            }
            return ParsedRichPreview(body: body)
        case .unread, .read:
            let parsed = agent.parsedRichPreview
            if parsed.mediaKind != nil || !parsed.toneTags.isEmpty || !parsed.body.isEmpty {
                return parsed
            }
            if agent.isGroup {
                return ParsedRichPreview(body: L10n.t("群聊", "Group Chat"))
            } else if !agent.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return ParsedRichPreview(body: agent.title)
            } else if !agent.description.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return ParsedRichPreview(body: TranscriptNormaliser.stripMarkdownForPreview(agent.description))
            } else {
                return ParsedRichPreview(body: L10n.t("开始对话", "Start a conversation"))
            }
        }
    }

    private var rowPreview: String {
        let formatted: String
        switch groupKey {
        case .pending:
            let baseRaw = agent.awaitingSummary ?? (agent.pendingAction?.kind == .approval
                ? L10n.t("等待你的确认", "Waiting for your approval")
                : L10n.t("等待你的回复", "Waiting for your reply"))
            formatted = TranscriptNormaliser.stripMarkdownForPreview(baseRaw)
        case .running:
            let taskFormatted = TaskDescriptionFormatter.formatProgressHeadlineAndDetail(
                progress: agent.activeProgress,
                fallbackUserTask: nil,
                isRunning: agent.isRunning || agent.isComposingMessage,
                isChinese: L10n.isChinese
            )
            if !taskFormatted.headline.isEmpty {
                formatted = TranscriptNormaliser.stripMarkdownForPreview(taskFormatted.headline)
            } else if let prog = agent.progressText, let clean = TaskDescriptionFormatter.cleanNaturalTaskText(prog, isChinese: L10n.isChinese) {
                formatted = clean
            } else {
                let raw = TranscriptNormaliser.stripMarkdownForPreview(agent.previewText)
                formatted = raw.isEmpty ? L10n.t("正在处理你的请求", "Working on your request") : "\(raw)…"
            }
        case .unread, .read:
            let rich = agent.rawPreviewText
            if !rich.isEmpty {
                formatted = rich
            } else if agent.isGroup {
                formatted = L10n.t("群聊", "Group Chat")
            } else if !agent.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                formatted = agent.title
            } else if !agent.description.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                formatted = TranscriptNormaliser.stripMarkdownForPreview(agent.description)
            } else {
                formatted = L10n.t("开始对话", "Start a conversation")
            }
        }

        if agent.isGroup, let authorId = agent.lastMessageAuthorId,
           let author = members.first(where: { $0.id == authorId }),
           !formatted.isEmpty {
            return "\(author.name): \(formatted)"
        }
        return formatted
    }
}

// MARK: - 1:1 Full-Screen Crossfade Search (`HomeSearchOverlay`, mirrors `r7-android-search.png`)

private struct RoutineSearchHit: Identifiable {
    let agent: AgentSummary
    let automationId: String
    let name: String
    let cron: String
    let prompt: String
    let enabled: Bool
    var id: String { "\(agent.id):\(automationId)" }
}

private struct HomeSearchOverlay<AgentMenuContent: View, AgentPreviewContent: View>: View {
    let session: AppSessionViewModel
    @Binding var query: String
    @Binding var filter: HomeSearchFilter
    let onClose: () -> Void
    let onOpenAgent: (String) -> Void
    let onOpenMessageHit: (String, String?) -> Void
    @ViewBuilder let agentContextMenu: (AgentSummary) -> AgentMenuContent
    @ViewBuilder let agentPreview: (AgentSummary) -> AgentPreviewContent

    @Environment(\.colorScheme) private var scheme
    @FocusState private var fieldFocused: Bool

    @State private var messageHits: [SearchAgentHit] = []
    @State private var messageCoverage: SearchCoverage?
    @State private var messageContinuation: String?
    @State private var answeredMessageQuery: String = ""
    @State private var isLoadingMessages: Bool = false
    @State private var isLoadingOlderMessages: Bool = false
    @State private var messageError: String?

    @State private var fileHits: [SearchMediaHit] = []
    @State private var fileCoverage: SearchCoverage?
    @State private var fileContinuation: String?
    @State private var answeredFileQuery: String = ""
    @State private var isLoadingFiles: Bool = false
    @State private var isLoadingOlderFiles: Bool = false
    @State private var fileError: String?

    @State private var routines: [RoutineSearchHit] = []
    @State private var routinesLoaded: Bool = false
    @State private var isLoadingRoutines: Bool = false
    @State private var retryNonce: Int = 0
    @State private var hasAppearedOnce: Bool = false
    @State private var lastServerRetryNonce: Int = -1
    @State private var searchScrollId: String? = nil

    private var normalizedQuery: String { SearchScoring.normalize(query) }
    private var hasActiveQuery: Bool { !normalizedQuery.isEmpty }

    private var localAgents: [AgentSummary] {
        SearchScoring.rankAgents(
            session.home.agents,
            pinnedIds: session.home.settings.pinnedAgentIds,
            query: query,
            filter: filter
        )
    }

    private var localRoutines: [RoutineSearchHit] {
        guard filter == .routines || (filter == .all && hasActiveQuery) else { return [] }
        let terms = SearchScoring.tokenize(query)
        if terms.isEmpty {
            return routines.sorted { a, b in
                if a.enabled != b.enabled { return a.enabled }
                return a.name.localizedCaseInsensitiveCompare(b.name) == .orderedAscending
            }
        }
        return routines.compactMap { rec -> (RoutineSearchHit, Int)? in
            let s = SearchScoring.scoreFields([
                (rec.name, 4),
                (rec.agent.name, 2),
                (rec.cron, 2),
                (rec.prompt, 1),
            ], terms: terms)
            return s > 0 ? (rec, s) : nil
        }
        .sorted { $0.1 > $1.1 }
        .map(\.0)
    }

    private var displayedMessages: [SearchAgentHit] {
        guard hasActiveQuery, filter == .all || filter == .messages else { return [] }
        return messageHits
    }

    private var displayedFiles: [SearchMediaHit] {
        guard filter == .files || (hasActiveQuery && filter == .all) else { return [] }
        return fileHits
    }

    private var isAdminRole: Bool {
        session.hostProfile?.user?.role?.lowercased() == "admin"
    }

    private var localSettings: [SettingsSearchItem] {
        switch filter {
        case .settings:
            return SearchScoring.rankSettings(query: query, isAdmin: isAdminRole)
        case .all:
            guard hasActiveQuery else { return [] }
            return Array(SearchScoring.rankSettings(query: query, isAdmin: isAdminRole).prefix(6))
        default:
            return []
        }
    }

    private var totalResultCount: Int {
        localAgents.count + localSettings.count + displayedMessages.count + displayedFiles.count + localRoutines.count
    }

    private var isAwaitingFreshServer: Bool {
        switch filter {
        case .messages: return hasActiveQuery && (isLoadingMessages || answeredMessageQuery != normalizedQuery)
        case .files: return isLoadingFiles || answeredFileQuery != normalizedQuery
        case .all: return hasActiveQuery && (isLoadingMessages || isLoadingFiles || answeredMessageQuery != normalizedQuery || answeredFileQuery != normalizedQuery)
        case .routines: return isLoadingRoutines && !routinesLoaded
        default: return false
        }
    }

    private var resolvedTimeZone: TimeZone {
        if session.home.settings.userTimeZoneOverride,
           let id = session.home.settings.userTimeZone,
           let tz = TimeZone(identifier: id) {
            return tz
        }
        return .current
    }

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)

        ZStack(alignment: .bottom) {
            VStack(spacing: 0) {
                // Top horizontal scrollable 6-chip FilterChipBar (1:1 r7-android-search.png)
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(HomeSearchFilter.allCases) { item in
                            let selected = filter == item
                            Button {
                                RokBotHaptics.tick()
                                filter = item
                            } label: {
                                Text(item.label)
                                    .font(.system(size: 14, weight: selected ? .semibold : .medium))
                                    .foregroundStyle(selected ? p.accentText : p.textPrimary)
                                    .padding(.horizontal, 15)
                                    .frame(height: 36)
                                    .background(selected ? p.accent : p.bgSurface2)
                                    .clipShape(Capsule())
                            }
                            .buttonStyle(.plain)
                            .accessibilityAddTraits(selected ? [.isButton, .isSelected] : .isButton)
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 10)
                }

                // Results / Empty / Loading
                if totalResultCount == 0 && isAwaitingFreshServer {
                    VStack {
                        Spacer()
                        ProgressView()
                            .tint(p.textSecondary)
                        Spacer()
                    }
                    .padding(.bottom, 76)
                } else if totalResultCount == 0 {
                    searchEmptyView(palette: p)
                } else {
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 0) {
                            // 1. Bots & Group chats (instant 0ms local matches)
                            if filter == .all && !localAgents.isEmpty {
                                searchSectionHeader(L10n.t("Bots", "Bots"), palette: p)
                                    .id("sec-bots")
                            }
                            ForEach(localAgents) { agent in
                                searchAgentRow(agent: agent, palette: p)
                                    .id("bot-\(agent.id)")
                            }

                            // 1.5 Local Settings (instant 0ms fuzzy search)
                            if filter == .all && !localSettings.isEmpty {
                                searchSectionHeader(L10n.t("设置", "Settings"), palette: p)
                                    .id("sec-settings")
                            }
                            ForEach(localSettings) { item in
                                searchSettingRow(item: item, palette: p)
                                    .id("setting-\(item.id)")
                            }

                            // 2. Server Message hits (direction-aware titles + bold highlights + tap-to-jump)
                            if filter == .all && !displayedMessages.isEmpty {
                                searchSectionHeader(L10n.t("消息", "Messages"), palette: p)
                                    .id("sec-messages")
                            }
                            ForEach(displayedMessages) { hit in
                                searchMessageRow(hit: hit, palette: p)
                                    .id("msg-\(hit.id)")
                            }

                            // 3. Server File / Media hits
                            if filter == .all && !displayedFiles.isEmpty {
                                searchSectionHeader(L10n.t("文件", "Files"), palette: p)
                                    .id("sec-files")
                            }
                            ForEach(displayedFiles) { hit in
                                searchFileRow(hit: hit, palette: p)
                                    .id("file-\(hit.id)")
                            }

                            // 4. Local Routines
                            if filter == .all && !localRoutines.isEmpty {
                                searchSectionHeader(L10n.t("定时任务", "Routines"), palette: p)
                                    .id("sec-routines")
                            }
                            ForEach(localRoutines) { rec in
                                searchRoutineRow(record: rec, palette: p)
                                    .id("routine-\(rec.id)")
                            }

                            // 5. Coverage / "Search older" continuation footer
                            if hasActiveQuery && (filter == .all || filter == .messages),
                               let cov = messageCoverage,
                               cov.kind == "resumable" || cov.kind == "recent" {
                                searchCoverageFooter(
                                    coverage: cov,
                                    hasContinuation: !(messageContinuation?.isEmpty ?? true),
                                    isLoading: isLoadingOlderMessages,
                                    palette: p
                                ) {
                                    Task { await loadOlderMessages() }
                                }
                            }

                            if filter == .files,
                               let cov = fileCoverage,
                               cov.kind == "resumable" || cov.kind == "recent" {
                                searchCoverageFooter(
                                    coverage: cov,
                                    hasContinuation: !(fileContinuation?.isEmpty ?? true),
                                    isLoading: isLoadingOlderFiles,
                                    palette: p
                                ) {
                                    Task { await loadOlderFiles() }
                                }
                            }

                            if filter == .all && hasActiveQuery && (messageError != nil || fileError != nil) {
                                Button {
                                    retryNonce += 1
                                } label: {
                                    HStack(spacing: 6) {
                                        Image(systemName: "icloud.slash")
                                            .font(.system(size: 13))
                                        Text(L10n.t("消息搜索暂不可用 · 点按重试", "Message search unavailable · Tap to retry"))
                                            .font(.system(size: 13))
                                    }
                                    .foregroundStyle(p.textMuted)
                                    .frame(maxWidth: .infinity)
                                    .padding(.vertical, 14)
                                }
                                .buttonStyle(.plain)
                            }

                            Spacer().frame(height: 92)
                        }
                        .scrollTargetLayout()
                    }
                    .scrollPosition(id: $searchScrollId, anchor: .top)
                    .scrollDismissesKeyboard(.interactively)
                }
            }

            // Subtle bottom edge fade behind active search bar
            LinearGradient(
                colors: [p.bgPaper.opacity(0), p.bgPaper.opacity(0.92), p.bgPaper],
                startPoint: .top,
                endPoint: .bottom
            )
            .frame(height: 84)
            .allowsHitTesting(false)

            // Bottom-anchored active Search pill (shifted left) + circular X Close button on bottom-right
            HStack(spacing: 10) {
                HStack(spacing: 8) {
                    Image(systemName: "magnifyingglass")
                        .font(.system(size: 16, weight: .medium))
                        .foregroundStyle(p.textPrimary)

                    TextField(L10n.t("搜索", "Search"), text: $query)
                        .font(.system(size: 16))
                        .foregroundStyle(p.textPrimary)
                        .focused($fieldFocused)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .submitLabel(.search)

                    if isAwaitingFreshServer && totalResultCount > 0 {
                        ProgressView()
                            .scaleEffect(0.75)
                            .tint(p.textMuted)
                    }

                    if !query.isEmpty {
                        Button {
                            RokBotHaptics.tick()
                            query = ""
                        } label: {
                            Image(systemName: "xmark")
                                .font(.system(size: 10, weight: .bold))
                                .foregroundStyle(p.bgCard)
                                .frame(width: 20, height: 20)
                                .background(p.textMuted.opacity(0.6))
                                .clipShape(Circle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(L10n.t("清除搜索", "Clear search"))
                    }
                }
                .padding(.leading, 16)
                .padding(.trailing, 12)
                .frame(height: 44)
                .rokBotGlassPill(in: Capsule(), palette: p, scheme: scheme)

                Button {
                    RokBotHaptics.tick()
                    fieldFocused = false
                    onClose()
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 17, weight: .semibold))
                        .foregroundStyle(p.textPrimary)
                        .frame(width: 44, height: 44)
                        .rokBotGlassPill(in: Circle(), palette: p, scheme: scheme)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(L10n.t("关闭搜索", "Close search"))
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 10)
        }
        .background(p.bgPaper.ignoresSafeArea())
        .onAppear {
            if !hasAppearedOnce {
                hasAppearedOnce = true
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) {
                    fieldFocused = true
                }
            }
        }
        .task(id: "\(query)|\(filter.rawValue)|\(retryNonce)") {
            await runDebouncedServerSearch()
        }
        .task(id: "routines|\(filter.rawValue)|\(hasActiveQuery)") {
            await loadRoutinesIfNeeded()
        }
    }

    private func searchSectionHeader(_ title: String, palette p: RokBotPalette) -> some View {
        Text(title)
            .font(.system(size: RokBotType.sectionLabelSize, weight: RokBotType.sectionLabelWeight))
            .foregroundStyle(p.textMuted)
            .textCase(nil)
            .padding(.horizontal, 18)
            .padding(.top, 14)
            .padding(.bottom, 4)
    }

    private func loadRoutinesIfNeeded() async {
        guard !routinesLoaded else { return }
        guard filter == .routines || (filter == .all && hasActiveQuery) else { return }
        isLoadingRoutines = true
        defer { isLoadingRoutines = false }
        let directBots = session.home.agents.filter { !$0.isGroup }.prefix(12)
        var collected: [RoutineSearchHit] = []
        for bot in directBots {
            if let list = try? await session.http.getAgentAutomations(id: bot.id) {
                for item in list {
                    let aid = item["id"]?.text ?? UUID().uuidString
                    let name = item["name"]?.text ?? item["prompt"]?.text ?? L10n.t("定时任务", "Routine")
                    let cron = item["cron"]?.text ?? ""
                    let prompt = item["prompt"]?.text ?? ""
                    let enabled = item["enabled"]?.bool ?? true
                    collected.append(RoutineSearchHit(
                        agent: bot,
                        automationId: aid,
                        name: name,
                        cron: cron,
                        prompt: prompt,
                        enabled: enabled
                    ))
                }
            }
        }
        routines = collected
        routinesLoaded = true
    }

    private func runDebouncedServerSearch() async {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let needsMessages = !trimmed.isEmpty && (filter == .all || filter == .messages)
        let needsFiles = (!trimmed.isEmpty && (filter == .all || filter == .files)) || (trimmed.isEmpty && filter == .files)

        if trimmed.isEmpty {
            messageHits = []
            messageCoverage = nil
            messageContinuation = nil
            messageError = nil
            answeredMessageQuery = ""
            isLoadingMessages = false
            if filter != .files {
                fileHits = []
                fileCoverage = nil
                fileContinuation = nil
                fileError = nil
                answeredFileQuery = ""
                isLoadingFiles = false
            }
        }

        let queryNorm = SearchScoring.normalize(trimmed)
        let shouldFetchMessages = needsMessages && (lastServerRetryNonce != retryNonce || answeredMessageQuery != queryNorm || messageError != nil)
        let shouldFetchFiles = needsFiles && (lastServerRetryNonce != retryNonce || answeredFileQuery != queryNorm || fileError != nil)
        lastServerRetryNonce = retryNonce
        guard shouldFetchMessages || shouldFetchFiles else { return }

        if !trimmed.isEmpty {
            try? await Task.sleep(nanoseconds: 250_000_000)
            guard !Task.isCancelled else { return }
        }

        if shouldFetchMessages {
            isLoadingMessages = true
            messageError = nil
            do {
                let resp = try await session.http.searchMessages(query: trimmed, limit: 30)
                if !Task.isCancelled && SearchScoring.isSameQuery(queryNorm, query) {
                    messageHits = SearchScoring.dedupMessageHits(existing: [], incoming: resp.resolvedMatches)
                    messageCoverage = resp.coverage
                    messageContinuation = resp.effectiveContinuation
                    answeredMessageQuery = queryNorm
                }
            } catch is CancellationError {
                isLoadingMessages = false
                return
            } catch {
                if SearchScoring.isSameQuery(queryNorm, query) {
                    messageError = error.localizedDescription
                    answeredMessageQuery = queryNorm
                }
            }
            isLoadingMessages = false
        }

        if shouldFetchFiles {
            isLoadingFiles = true
            fileError = nil
            do {
                let resp = try await session.http.searchMedia(query: trimmed.isEmpty ? nil : trimmed, limit: 40)
                if !Task.isCancelled && SearchScoring.isSameQuery(queryNorm, query) {
                    fileHits = SearchScoring.dedupFileHits(existing: [], incoming: resp.resolvedMatches)
                    fileCoverage = resp.coverage
                    fileContinuation = resp.effectiveContinuation
                    answeredFileQuery = queryNorm
                }
            } catch is CancellationError {
                isLoadingFiles = false
                return
            } catch {
                if SearchScoring.isSameQuery(queryNorm, query) {
                    fileError = error.localizedDescription
                    answeredFileQuery = queryNorm
                }
            }
            isLoadingFiles = false
        }
    }

    private func loadOlderMessages() async {
        guard let cursor = messageContinuation, !cursor.isEmpty, !isLoadingOlderMessages else { return }
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let queryNorm = SearchScoring.normalize(trimmed)
        isLoadingOlderMessages = true
        defer { isLoadingOlderMessages = false }
        if let resp = try? await session.http.searchMessages(query: trimmed, limit: 30, continuation: cursor),
           SearchScoring.isSameQuery(queryNorm, query) {
            messageHits = SearchScoring.dedupMessageHits(existing: messageHits, incoming: resp.resolvedMatches)
            messageCoverage = resp.coverage
            messageContinuation = resp.effectiveContinuation
        }
    }

    private func loadOlderFiles() async {
        guard let cursor = fileContinuation, !cursor.isEmpty, !isLoadingOlderFiles else { return }
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let queryNorm = SearchScoring.normalize(trimmed)
        isLoadingOlderFiles = true
        defer { isLoadingOlderFiles = false }
        if let resp = try? await session.http.searchMedia(query: trimmed.isEmpty ? nil : trimmed, limit: 40, continuation: cursor),
           SearchScoring.isSameQuery(queryNorm, query) {
            fileHits = SearchScoring.dedupFileHits(existing: fileHits, incoming: resp.resolvedMatches)
            fileCoverage = resp.coverage
            fileContinuation = resp.effectiveContinuation
        }
    }

    // MARK: Search Result Rows

    private func searchAgentRow(agent: AgentSummary, palette p: RokBotPalette) -> some View {
        let subtitle: String = {
            if agent.isGroup { return L10n.t("群聊", "Group chat") }
            let raw = agent.description.isEmpty ? agent.title : agent.description
            let clean = TranscriptNormaliser.stripMarkdownForPreview(raw)
            return clean.isEmpty ? L10n.t("AI 助手", "AI assistant") : clean
        }()
        let trailing: String = {
            if filter == .all { return agent.isGroup ? L10n.t("群聊", "Group chat") : "Bot" }
            if agent.sortTimestamp > 0 { return RokBotDateFormatter.listTime(agent.sortTimestamp, timeZone: resolvedTimeZone) }
            return ""
        }()

        return Button {
            RokBotHaptics.lightClick()
            fieldFocused = false
            onOpenAgent(agent.id)
        } label: {
            HStack(spacing: 12) {
                AgentAvatarView(
                    agent: agent,
                    members: session.home.memberAvatars(for: agent),
                    size: RokBotSize.listAvatar,
                    globalStyle: session.globalAvatarStyle,
                    http: session.http
                )
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(highlightedAttributed(agent.name, query: query, normalColor: p.textPrimary, highlightColor: p.textPrimary))
                            .font(.system(size: RokBotType.listTitleSize, weight: RokBotType.listTitleWeight))
                            .lineLimit(1)
                        if agent.isHiddenFromSidebar {
                            Text(L10n.t("已隐藏", "Hidden"))
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle(p.textMuted)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(p.bgSurface2)
                                .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                        }
                        Spacer(minLength: 8)
                        if !trailing.isEmpty {
                            Text(trailing)
                                .font(.system(size: RokBotType.timestampSize))
                                .foregroundStyle(p.textMuted)
                        }
                    }
                    Text(highlightedAttributed(subtitle, query: query, normalColor: p.textSecondary, highlightColor: p.textPrimary))
                        .font(.system(size: RokBotType.listPreviewSize))
                        .lineLimit(1)
                }
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 10)
            .frame(minHeight: 74)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .contextMenu {
            agentContextMenu(agent)
        } preview: {
            agentPreview(agent)
        }
    }

    private func searchMessageRow(hit: SearchAgentHit, palette p: RokBotPalette) -> some View {
        let agent = session.home.agent(for: hit.agentId)
        let title = SearchScoring.formatMessageHitTitle(hit: hit, agent: agent)
        let snippet = TranscriptNormaliser.stripMarkdownForPreview(hit.snippet)
        let trailing: String = {
            if filter == .all { return L10n.t("消息", "Message") }
            if hit.effectiveTimestampMs > 0 {
                return RokBotDateFormatter.listTime(hit.effectiveTimestampMs, timeZone: resolvedTimeZone)
            }
            return ""
        }()

        return Button {
            RokBotHaptics.lightClick()
            fieldFocused = false
            onOpenMessageHit(hit.agentId, hit.entryId)
        } label: {
            HStack(spacing: 12) {
                if let agent {
                    AgentAvatarView(
                        agent: agent,
                        members: session.home.memberAvatars(for: agent),
                        size: RokBotSize.listAvatar,
                        globalStyle: session.globalAvatarStyle,
                        http: session.http
                    )
                } else {
                    RokBotLivingAvatar(
                        style: session.globalAvatarStyle,
                        seed: hit.agentId.isEmpty ? "bot" : hit.agentId,
                        name: hit.agentName ?? "Bot",
                        size: RokBotSize.listAvatar
                    )
                }
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(title)
                            .font(.system(size: RokBotType.listTitleSize, weight: RokBotType.listTitleWeight))
                            .foregroundStyle(p.textPrimary)
                            .lineLimit(1)
                        Spacer(minLength: 8)
                        if !trailing.isEmpty {
                            Text(trailing)
                                .font(.system(size: RokBotType.timestampSize))
                                .foregroundStyle(p.textMuted)
                        }
                    }
                    Text(highlightedAttributed(snippet, query: query, normalColor: p.textSecondary, highlightColor: p.textPrimary))
                        .font(.system(size: RokBotType.listPreviewSize))
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                }
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 10)
            .frame(minHeight: 74)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func searchFileRow(hit: SearchMediaHit, palette p: RokBotPalette) -> some View {
        let agent = session.home.agent(for: hit.agentId)
        let botName = agent?.name ?? hit.agentName ?? hit.agentId
        let displayName = hit.fileName.isEmpty ? URL(fileURLWithPath: hit.path).lastPathComponent : hit.fileName
        let isImage = hit.kind == "image" || hit.mimeType.hasPrefix("image/")
        let trailing: String = {
            if filter == .all { return L10n.t("文件", "File") }
            if hit.effectiveTimestampMs > 0 {
                return RokBotDateFormatter.listTime(hit.effectiveTimestampMs, timeZone: resolvedTimeZone)
            }
            return ""
        }()

        return Button {
            RokBotHaptics.lightClick()
            fieldFocused = false
            onOpenMessageHit(hit.agentId, hit.entryId.isEmpty ? nil : hit.entryId)
        } label: {
            HStack(spacing: 12) {
                Image(systemName: isImage ? "photo" : "doc.fill")
                    .font(.system(size: 18))
                    .foregroundStyle(p.textSecondary)
                    .frame(width: RokBotSize.listAvatar, height: RokBotSize.listAvatar)
                    .background(p.bgSurface2)
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))

                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(highlightedAttributed(displayName, query: query, normalColor: p.textPrimary, highlightColor: p.textPrimary))
                            .font(.system(size: 15, weight: .semibold))
                            .lineLimit(1)
                        Spacer(minLength: 8)
                        if !trailing.isEmpty {
                            Text(trailing)
                                .font(.system(size: RokBotType.timestampSize))
                                .foregroundStyle(p.textMuted)
                        }
                    }
                    Text(botName)
                        .font(.system(size: 13))
                        .foregroundStyle(p.textSecondary)
                        .lineLimit(1)
                }
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 10)
            .frame(minHeight: 70)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func searchRoutineRow(record: RoutineSearchHit, palette p: RokBotPalette) -> some View {
        Button {
            RokBotHaptics.lightClick()
            fieldFocused = false
            onOpenAgent(record.agent.id)
        } label: {
            HStack(spacing: 12) {
                Image(systemName: "clock.arrow.2.circlepath")
                    .font(.system(size: 18))
                    .foregroundStyle(record.enabled ? p.blueAccent : p.textMuted)
                    .frame(width: RokBotSize.listAvatar, height: RokBotSize.listAvatar)
                    .background(p.bgSurface2)
                    .clipShape(Circle())

                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(highlightedAttributed(record.name, query: query, normalColor: p.textPrimary, highlightColor: p.textPrimary))
                            .font(.system(size: 15, weight: .semibold))
                            .lineLimit(1)
                        Spacer(minLength: 8)
                        Text(L10n.t("定时任务", "Routine"))
                            .font(.system(size: RokBotType.timestampSize))
                            .foregroundStyle(p.textMuted)
                    }
                    Text("\(record.agent.name)\(record.cron.isEmpty ? "" : " · \(record.cron)")")
                        .font(.system(size: 13))
                        .foregroundStyle(p.textSecondary)
                        .lineLimit(1)
                }
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 10)
            .frame(minHeight: 70)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func searchCoverageFooter(
        coverage: SearchCoverage,
        hasContinuation: Bool,
        isLoading: Bool,
        palette p: RokBotPalette,
        onLoadOlder: @escaping () -> Void
    ) -> some View {
        HStack(spacing: 10) {
            Text(
                coverage.kind == "recent"
                    ? L10n.t("仅搜索了近期消息", "Searched recent messages")
                    : L10n.t("还有更早的历史记录", "More older history available")
            )
            .font(.system(size: 12.5))
            .foregroundStyle(p.textMuted)

            if hasContinuation {
                Button(action: onLoadOlder) {
                    if isLoading {
                        ProgressView().scaleEffect(0.75)
                    } else {
                        Text(L10n.t("搜索更早", "Search older"))
                            .font(.system(size: 12.5, weight: .semibold))
                            .foregroundStyle(p.blueAccent)
                    }
                }
                .buttonStyle(.plain)
                .disabled(isLoading)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 14)
    }

    private func searchSettingRow(item: SettingsSearchItem, palette p: RokBotPalette) -> some View {
        let isZh = L10n.isChinese
        let title = isZh ? item.titleZh : item.titleEn
        let subtitle = isZh ? item.subtitleZh : item.subtitleEn
        let sectionLabel = isZh ? item.sectionZh : item.sectionEn
        return Button {
            RokBotHaptics.lightClick()
            fieldFocused = false
            session.settingsDeepLinkAnchor = item.anchor
            session.settingsDeepLinkDestination = item.destination.rawValue
            session.isSettingsPresented = true
        } label: {
            HStack(spacing: 12) {
                Image(systemName: item.sfSymbol)
                    .font(.system(size: 18))
                    .foregroundStyle(p.textPrimary)
                    .frame(width: RokBotSize.listAvatar, height: RokBotSize.listAvatar)
                    .background(p.bgSurface2)
                    .clipShape(Circle())

                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(highlightedAttributed(title, query: query, normalColor: p.textPrimary, highlightColor: p.blueAccent))
                            .font(.system(size: 15, weight: .semibold))
                            .lineLimit(1)
                        Spacer(minLength: 8)
                        Text(sectionLabel)
                            .font(.system(size: RokBotType.timestampSize))
                            .foregroundStyle(p.textMuted)
                            .lineLimit(1)
                    }
                    Text(highlightedAttributed(subtitle, query: query, normalColor: p.textSecondary, highlightColor: p.textPrimary))
                        .font(.system(size: 13))
                        .lineLimit(1)
                }
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 10)
            .frame(minHeight: 70)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func searchEmptyView(palette p: RokBotPalette) -> some View {
        VStack(spacing: 12) {
            Spacer()
            Image(systemName: hasActiveQuery ? "magnifyingglass" : "sparkle.magnifyingglass")
                .font(.system(size: 38))
                .foregroundStyle(p.textMuted)
            Text(
                hasActiveQuery
                    ? L10n.t("未找到匹配结果", "No results found")
                    : filter == .settings
                        ? L10n.t("输入关键词、拼音或简写搜索设置", "Type a keyword, pinyin, or abbreviation to search settings")
                        : L10n.t("输入关键词搜索消息、Bot、文件或设置", "Type to search messages, Bots, files, or settings")
            )
            .font(.system(size: 15, weight: .medium))
            .foregroundStyle(p.textSecondary)

            if hasActiveQuery && (filter == .all || filter == .messages),
               let cont = messageContinuation, !cont.isEmpty {
                Button {
                    Task { await loadOlderMessages() }
                } label: {
                    Text(L10n.t("搜索更早消息", "Search older"))
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(p.blueAccent)
                        .padding(.horizontal, 16)
                        .padding(.vertical, 8)
                        .background(p.bgSurface2)
                        .clipShape(Capsule())
                }
                .buttonStyle(.plain)
            }

            if hasActiveQuery {
                Button {
                    RokBotHaptics.lightClick()
                    query = ""
                } label: {
                    Text(L10n.t("清除搜索", "Clear Search"))
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(p.textPrimary)
                        .padding(.horizontal, 16)
                        .padding(.vertical, 8)
                        .background(p.bgSurface2)
                        .clipShape(Capsule())
                        .overlay(Capsule().stroke(p.borderSubtle, lineWidth: 0.75))
                }
                .buttonStyle(.plain)
            }
            Spacer()
        }
        .frame(maxWidth: .infinity)
        .padding(.bottom, 80)
    }

    private func highlightedAttributed(
        _ text: String,
        query: String,
        normalColor: Color,
        highlightColor: Color
    ) -> AttributedString {
        var attr = AttributedString(text)
        attr.foregroundColor = normalColor
        let ranges = SearchScoring.findFuzzyHighlightRanges(in: text, query: query)
        for range in ranges {
            if let lower = AttributedString.Index(range.lowerBound, within: attr),
               let upper = AttributedString.Index(range.upperBound, within: attr),
               lower < upper {
                attr[lower..<upper].foregroundColor = highlightColor
                attr[lower..<upper].inlinePresentationIntent = .stronglyEmphasized
            }
        }
        return attr
    }
}

// MARK: - Notification Bell / Create Bot / Create Group / Section Sheets (ZERO folder icons!)

/// Home top-bar bell: toggles session list grouping (`"lastMessage"` warm amber `p.warning` vs `"official"` monochrome `p.textPrimary`).
/// Long-press opens `NotificationsCenterSheet` (`通知中心`).
private struct NotificationBellButton: View {
    let isGrouped: Bool
    let hasUnreadNotifications: Bool
    let onTap: () -> Void
    let onLongPress: () -> Void

    @Environment(\.colorScheme) private var scheme
    @State private var pressed = false

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        let tint: Color = isGrouped ? p.warning : p.textPrimary
        ZStack(alignment: .topTrailing) {
            Image(systemName: "bell")
                .font(.system(size: 18, weight: .semibold))
                .foregroundStyle(tint)
                .frame(width: 42, height: 42)
                .rokBotGlassPill(in: Circle(), palette: p, scheme: scheme)
                .overlay(Circle().stroke(isGrouped ? p.warning.opacity(0.45) : Color.clear, lineWidth: 1))

            if hasUnreadNotifications {
                Circle()
                    .fill(p.warning)
                    .frame(width: 8, height: 8)
                    .overlay(Circle().stroke(p.bgCard, lineWidth: 1.5))
                    .offset(x: -4, y: 4)
            }
        }
        .scaleEffect(pressed ? 0.95 : 1)
        .frame(minWidth: RokBotSize.minTouchTarget, minHeight: RokBotSize.minTouchTarget)
        .contentShape(Rectangle())
        .animation(.spring(response: 0.28, dampingFraction: 0.7), value: isGrouped)
        .onTapGesture {
            RokBotHaptics.bellToggle()
            onTap()
        }
        .onLongPressGesture(minimumDuration: 0.45, perform: {
            RokBotHaptics.heavyClick()
            onLongPress()
        }, onPressingChanged: { isPressing in
            withAnimation(RokBotMotion.tactile) { pressed = isPressing }
        })
        .accessibilityElement()
        .accessibilityLabel(isGrouped
                            ? L10n.t("会话列表：状态分组已开启", "Session list: Grouped by status")
                            : L10n.t("会话列表：默认 BOT 分组", "Session list: Default BOT grouping"))
        .accessibilityHint(L10n.t("轻点切换会话分组，长按打开通知中心", "Tap to toggle session grouping, long press for Notification Center"))
        .accessibilityAddTraits(.isButton)
    }
}

private struct CreateBotSheet: View {
    let home: HomeViewModel
    var globalAvatarStyle: BotAvatarStyle = .orb
    let onCreated: (AgentSummary) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme
    @FocusState private var nameFocused: Bool

    @State private var name = ""
    @State private var description = ""
    @State private var shape: BotAvatarShapeKind = .blob
    @State private var colorId = "blue"
    @State private var instructions = ""
    @State private var selectedTemplate: BotPersonaTemplate?
    @State private var templates: [BotPersonaTemplate] = BotPersonaTemplate.builtInPresets
    @State private var showInstructionsField = false
    @State private var keyboardProgress: CGFloat = 0
    @State private var error: String?
    @State private var isCreating = false

    private var trimmedName: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }

    // 20 canonical organic shapes (4 rows x 5) + Fluid Orb #1
    private static let creationShapes: [BotAvatarShapeKind] = BotAvatarShapeKind.pickerShapes
    private static let shapeRows: [[BotAvatarShapeKind]] = stride(from: 0, to: creationShapes.count, by: 5).map {
        Array(creationShapes[$0..<min($0 + 5, creationShapes.count)])
    }
    private static let colorRows: [[AvatarColorSwatch]] = [
        Array(AvatarHelpers.allPalette.prefix(6)),
        Array(AvatarHelpers.allPalette.dropFirst(6).prefix(6)),
    ]

    private let restAvatarSize: CGFloat = 168

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        let collapseScale = RokBotAvatarCollapseMath.scaleFactor(
            restSize: restAvatarSize,
            collapsedSize: 64,
            progress: keyboardProgress
        )
        let avatarContainerHeight = RokBotAvatarCollapseMath.containerHeight(
            restSize: restAvatarSize,
            collapsedSize: 64,
            progress: keyboardProgress
        )
        VStack(spacing: 0) {
            // Header
            HStack {
                CircleIconButton(systemName: "xmark", accessibilityLabel: L10n.t("关闭", "Close")) {
                    dismiss()
                }
                .disabled(isCreating)
                Spacer()
                Text(L10n.t("新建 Bot", "New Bot"))
                    .font(.system(size: RokBotType.headerTitleSize, weight: RokBotType.headerTitleWeight))
                    .foregroundStyle(p.textPrimary)
                Spacer()
                Color.clear.frame(width: RokBotSize.minTouchTarget, height: RokBotSize.minTouchTarget)
            }
            .padding(.horizontal, RokBotPad.headerHorizontal)
            .padding(.top, 10)
            .padding(.bottom, 4)

            ScrollView {
                VStack(spacing: 18) {
                    // Block 1: Live 168pt Avatar GPU-scaled to 64pt on keyboard open
                    RokBotLivingAvatar(
                        style: globalAvatarStyle,
                        seed: trimmedName.isEmpty ? "new-bot" : trimmedName,
                        name: trimmedName.isEmpty ? "Bot" : trimmedName,
                        shape: shape.rawValue,
                        accentHex: colorId,
                        size: restAvatarSize,
                        isActive: true
                    )
                    .scaleEffect(collapseScale)
                    .frame(width: restAvatarSize, height: avatarContainerHeight)
                    .animation(.spring(response: 0.34, dampingFraction: 0.82), value: shape)
                    .animation(.easeInOut(duration: 0.2), value: colorId)
                    .animation(.spring(response: 0.30, dampingFraction: 0.86), value: keyboardProgress)
                    .padding(.top, 4)

                    // Block 2: Centered 22pt semibold NameField directly below avatar
                    VStack(spacing: 6) {
                        TextField(L10n.t("输入名称", "Name"), text: $name)
                            .font(.system(size: 22, weight: .semibold))
                            .foregroundStyle(p.textPrimary)
                            .multilineTextAlignment(.center)
                            .autocorrectionDisabled()
                            .focused($nameFocused)
                            .submitLabel(.done)
                            .onSubmit {
                                guard !trimmedName.isEmpty, !isCreating else { return }
                                Task { await create() }
                            }
                            .padding(.horizontal, 16)
                            .frame(height: 44)
                        Rectangle()
                            .fill(nameFocused ? p.textPrimary : p.border)
                            .frame(width: 220, height: nameFocused ? 1.5 : 1.0)
                            .animation(.easeInOut(duration: 0.18), value: nameFocused)
                        TextField(L10n.t("一句话简介（可选）", "Short description (optional)"), text: $description)
                            .font(.system(size: 13.5))
                            .foregroundStyle(p.textSecondary)
                            .multilineTextAlignment(.center)
                            .padding(.horizontal, 28)
                            .padding(.top, 4)
                    }

                    // Block 2.5: Optional custom instructions toggle (no persona suggestion chips near Name input)
                    VStack(alignment: .leading, spacing: 10) {
                        HStack {
                            Spacer()
                            Button {
                                RokBotHaptics.tick()
                                withAnimation(.spring(response: 0.28, dampingFraction: 0.84)) {
                                    showInstructionsField.toggle()
                                }
                            } label: {
                                Text(showInstructionsField
                                     ? L10n.t("收起指令", "Hide instructions")
                                     : L10n.t("自定义指令（可选）", "Instructions (optional)"))
                                    .font(.system(size: 11.5, weight: .semibold))
                                    .foregroundStyle(p.blueAccent)
                            }
                            .buttonStyle(.plain)
                            Spacer()
                        }

                        if showInstructionsField {
                            TextField(
                                L10n.t("系统指令 / 角色设定（可选）", "System instructions (optional)"),
                                text: $instructions,
                                axis: .vertical
                            )
                            .lineLimit(2...4)
                            .font(.system(size: 13.5))
                            .foregroundStyle(p.textPrimary)
                            .padding(10)
                            .background(p.bgCard)
                            .clipShape(RoundedRectangle(cornerRadius: RokBotRadius.input, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: RokBotRadius.input, style: .continuous)
                                    .stroke(p.borderSubtle, lineWidth: 0.8)
                            )
                            .transition(.opacity.combined(with: .move(edge: .top)))
                        }
                    }

                    // Block 3: CharacterPicker (13 shapes 5/row + 2x6 spectrum ROKBOT_COLORS)
                    VStack(spacing: 14) {
                        VStack(spacing: 8) {
                            ForEach(Array(Self.shapeRows.enumerated()), id: \.offset) { _, row in
                                HStack(spacing: 8) {
                                    ForEach(row) { kind in
                                        let selected = kind == shape
                                        Button {
                                            RokBotHaptics.tick()
                                            withAnimation(.spring(response: 0.28, dampingFraction: 0.76)) {
                                                shape = kind
                                            }
                                        } label: {
                                            RokBotLivingAvatar(
                                                style: globalAvatarStyle,
                                                seed: "pick-\(kind.rawValue)",
                                                name: kind.label,
                                                shape: kind.rawValue,
                                                accentHex: colorId,
                                                size: 40,
                                                isActive: false
                                            )
                                            .frame(width: 60, height: 60)
                                            .background(
                                                RoundedRectangle(cornerRadius: 16, style: .continuous)
                                                    .fill(selected ? p.bgSurface2 : Color.clear)
                                            )
                                            .overlay(
                                                RoundedRectangle(cornerRadius: 16, style: .continuous)
                                                    .stroke(selected ? p.textPrimary.opacity(0.65) : Color.clear, lineWidth: 2)
                                            )
                                        }
                                        .buttonStyle(.plain)
                                        .accessibilityLabel(kind.label)
                                    }
                                }
                            }
                        }

                        RokBotDivider()
                            .padding(.horizontal, 8)

                        VStack(spacing: 8) {
                            ForEach(Array(Self.colorRows.enumerated()), id: \.offset) { _, row in
                                HStack(spacing: 10) {
                                    ForEach(row) { sw in
                                        let selected = sw.id == colorId
                                        let fill = scheme == .dark ? sw.darkColor : sw.color
                                        Button {
                                            RokBotHaptics.tick()
                                            withAnimation(.easeInOut(duration: 0.22)) {
                                                colorId = sw.id
                                            }
                                        } label: {
                                            ZStack {
                                                Circle()
                                                    .stroke(selected ? fill : Color.clear, lineWidth: 2.2)
                                                    .frame(width: 34, height: 34)
                                                Circle()
                                                    .fill(fill)
                                                    .frame(width: 26, height: 26)
                                            }
                                            .frame(width: 44, height: 44)
                                            .contentShape(Rectangle())
                                        }
                                        .buttonStyle(.plain)
                                        .accessibilityLabel(sw.id)
                                    }
                                }
                            }
                        }
                    }
                    .padding(.vertical, 14)
                    .padding(.horizontal, 10)
                    .background(p.bgCard)
                    .clipShape(RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous)
                            .stroke(p.border, lineWidth: 1)
                    )

                    if let error {
                        Text(error)
                            .font(.system(size: 13))
                            .foregroundStyle(p.danger)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.bottom, 20)
            }
            .scrollDismissesKeyboard(.interactively)

            // Sticky full-width 48pt accent Create footer
            VStack(spacing: 0) {
                Rectangle().fill(p.border).frame(height: 0.5)
                Button {
                    Task { await create() }
                } label: {
                    HStack(spacing: 8) {
                        if isCreating { ProgressView().tint(p.accentText) }
                        Text(L10n.t("创建", "Create"))
                            .font(.system(size: 16, weight: .bold))
                            .foregroundStyle(p.accentText)
                    }
                    .frame(maxWidth: .infinity)
                    .frame(height: 48)
                    .background(trimmedName.isEmpty ? p.textMuted.opacity(0.35) : p.accent)
                    .clipShape(Capsule())
                }
                .buttonStyle(RokBotTactileButtonStyle())
                .disabled(trimmedName.isEmpty || isCreating)
                .padding(.horizontal, 16)
                .padding(.top, 12)
                .padding(.bottom, 14)
            }
            .background(p.bgPaper)
        }
        .background(p.bgPaper.ignoresSafeArea())
        .interactiveDismissDisabled(isCreating)
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { note in
            let frame = (note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect) ?? .zero
            let progress = RokBotAvatarCollapseMath.keyboardProgress(forKeyboardHeight: frame.height)
            withAnimation(.spring(response: 0.30, dampingFraction: 0.86)) {
                keyboardProgress = progress
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in
            withAnimation(.spring(response: 0.30, dampingFraction: 0.86)) {
                keyboardProgress = 0
            }
        }
        .task {
            templates = await home.loadBotTemplates()
        }
        .task {
            try? await Task.sleep(for: .milliseconds(250))
            nameFocused = true
        }
    }

    private func create() async {
        guard !trimmedName.isEmpty else { return }
        isCreating = true
        error = nil
        defer { isCreating = false }
        let trimmedInst = instructions.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedDesc = description.trimmingCharacters(in: .whitespacesAndNewlines)
        do {
            let bot: AgentSummary
            if let tpl = selectedTemplate, !tpl.isBuiltIn {
                bot = try await home.createBotFromTemplate(
                    templateId: tpl.id,
                    name: trimmedName,
                    title: tpl.title.isEmpty ? nil : tpl.title,
                    instructions: trimmedInst.isEmpty ? nil : trimmedInst,
                    avatarShape: shape.rawValue,
                    avatarColor: colorId,
                    avatarStyle: nil
                )
            } else {
                bot = try await home.createBot(
                    name: trimmedName,
                    title: selectedTemplate?.title.isEmpty == false ? selectedTemplate?.title : nil,
                    description: trimmedDesc.isEmpty ? nil : trimmedDesc,
                    instructions: trimmedInst.isEmpty ? nil : trimmedInst,
                    avatarShape: shape.rawValue,
                    avatarColor: colorId,
                    avatarStyle: nil
                )
            }
            RokBotHaptics.confirm()
            onCreated(bot)
        } catch {
            RokBotHaptics.reject()
            self.error = error.localizedDescription
        }
    }
}

private struct ChannelAvatarPreview: View {
    let members: [AgentSummary]
    let totalCount: Int
    var size: CGFloat = 96
    var globalStyle: BotAvatarStyle = .orb
    var http: RokBotHTTPClient? = nil

    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        let ringWidth = max(1.5, 2.0 * (size / 36.0))
        let count = max(totalCount, members.count)

        ZStack {
            if count <= 2 {
                let d = size * 0.68
                let shift = size * 0.16
                if let m0 = members.first {
                    memberNode(m0, diameter: d, ringWidth: ringWidth, bg: p.bgPaper)
                        .offset(x: -shift, y: -shift)
                }
                if members.count > 1 {
                    memberNode(members[1], diameter: d, ringWidth: ringWidth, bg: p.bgPaper)
                        .offset(x: shift, y: shift)
                }
            } else if count == 3 {
                let d = size * 0.58
                let sx = size * 0.21
                let syTop = -size * 0.19
                let syBot = size * 0.19
                if members.indices.contains(0) {
                    memberNode(members[0], diameter: d, ringWidth: ringWidth, bg: p.bgPaper)
                        .offset(x: 0, y: syTop)
                }
                if members.indices.contains(1) {
                    memberNode(members[1], diameter: d, ringWidth: ringWidth, bg: p.bgPaper)
                        .offset(x: -sx, y: syBot)
                }
                if members.indices.contains(2) {
                    memberNode(members[2], diameter: d, ringWidth: ringWidth, bg: p.bgPaper)
                        .offset(x: sx, y: syBot)
                }
            } else {
                let d = size * 0.5628
                let shift = size * 0.215
                if members.indices.contains(0) {
                    memberNode(members[0], diameter: d, ringWidth: ringWidth, bg: p.bgPaper)
                        .offset(x: -shift, y: -shift)
                }
                if members.indices.contains(1) {
                    memberNode(members[1], diameter: d, ringWidth: ringWidth, bg: p.bgPaper)
                        .offset(x: shift, y: -shift)
                }
                if members.indices.contains(2) {
                    memberNode(members[2], diameter: d, ringWidth: ringWidth, bg: p.bgPaper)
                        .offset(x: -shift, y: shift)
                }
                if count > 4 {
                    ZStack {
                        Circle()
                            .fill(p.bgSurface2)
                        Text("+\(count - 3)")
                            .font(.system(size: max(12, d * 0.34), weight: .bold, design: .rounded))
                            .foregroundStyle(p.textPrimary)
                    }
                    .frame(width: d, height: d)
                    .clipShape(Circle())
                    .overlay(Circle().stroke(p.bgPaper, lineWidth: ringWidth))
                    .offset(x: shift, y: shift)
                } else if members.indices.contains(3) {
                    memberNode(members[3], diameter: d, ringWidth: ringWidth, bg: p.bgPaper)
                        .offset(x: shift, y: shift)
                }
            }
        }
        .frame(width: size, height: size)
    }

    private func memberNode(_ member: AgentSummary, diameter: CGFloat, ringWidth: CGFloat, bg: Color) -> some View {
        AgentAvatarView(
            agent: member,
            size: diameter,
            globalStyle: globalStyle,
            http: http
        )
        .frame(width: diameter, height: diameter)
        .background(bg)
        .clipShape(Circle())
        .overlay(Circle().stroke(bg, lineWidth: ringWidth))
    }
}

private struct CreateGroupSheet: View {
    let home: HomeViewModel
    let session: AppSessionViewModel
    let onCreated: (AgentSummary) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme
    @FocusState private var nameFocused: Bool

    @State private var step: Int = 1
    @State private var searchQuery = ""
    @State private var name = ""
    @State private var selectedIds: [String] = []
    @State private var keyboardProgress: CGFloat = 0
    @State private var error: String?
    @State private var isCreating = false

    private let restAvatarSize: CGFloat = 96

    private var allDirectBots: [AgentSummary] {
        home.agents.filter { !$0.isGroup && !$0.isHiddenFromSidebar }
    }

    private var filteredBots: [AgentSummary] {
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return allDirectBots }
        return allDirectBots.filter { $0.name.lowercased().contains(q) || $0.title.lowercased().contains(q) }
    }

    private var selectedMembers: [AgentSummary] {
        selectedIds.compactMap { home.agent(for: $0) }
    }

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        VStack(spacing: 0) {
            // Top bar
            HStack {
                if step == 2 {
                    CircleIconButton(systemName: "chevron.left", accessibilityLabel: L10n.t("上一步", "Back")) {
                        withAnimation(RokBotMotion.tactile) {
                            nameFocused = false
                            step = 1
                        }
                    }
                    .disabled(isCreating)
                } else {
                    CircleIconButton(systemName: "xmark", accessibilityLabel: L10n.t("关闭", "Close")) {
                        dismiss()
                    }
                    .disabled(isCreating)
                }
                Spacer()
                Text(step == 1
                     ? L10n.t("选择群成员", "Select Members")
                     : L10n.t("新建群聊", "New Group"))
                    .font(.system(size: RokBotType.headerTitleSize, weight: RokBotType.headerTitleWeight))
                    .foregroundStyle(p.textPrimary)
                Spacer()
                if step == 1 {
                    Text("\(selectedIds.count)/6")
                        .font(.system(size: 13, weight: .semibold).monospacedDigit())
                        .foregroundStyle(selectedIds.count >= 2 ? p.blueAccent : p.textMuted)
                        .frame(minWidth: RokBotSize.minTouchTarget, minHeight: RokBotSize.minTouchTarget)
                } else {
                    Color.clear.frame(width: RokBotSize.minTouchTarget, height: RokBotSize.minTouchTarget)
                }
            }
            .padding(.horizontal, RokBotPad.headerHorizontal)
            .padding(.vertical, 10)

            if step == 1 {
                // Step 1: Searchable member picker (min=2, max=6)
                VStack(spacing: 10) {
                    HStack(spacing: 8) {
                        Image(systemName: "magnifyingglass")
                            .font(.system(size: 14))
                            .foregroundStyle(p.textMuted)
                        TextField(L10n.t("搜索 Bot…", "Search Bots…"), text: $searchQuery)
                            .font(.system(size: 15))
                            .foregroundStyle(p.textPrimary)
                            .autocorrectionDisabled()
                        if !searchQuery.isEmpty {
                            Button { searchQuery = "" } label: {
                                Image(systemName: "xmark.circle.fill").foregroundStyle(p.textMuted)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 12)
                    .frame(height: 40)
                    .background(p.bgSurface2)
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .padding(.horizontal, 16)

                    Text(L10n.t("至少选择 2 个、最多 6 个 Bot", "Select 2 to 6 Bots"))
                        .font(.system(size: 12.5))
                        .foregroundStyle(p.textSecondary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 18)

                    ScrollView {
                        LazyVStack(spacing: 0) {
                            ForEach(filteredBots) { bot in
                                let selected = selectedIds.contains(bot.id)
                                Button {
                                    RokBotHaptics.tick()
                                    if selected {
                                        selectedIds.removeAll { $0 == bot.id }
                                    } else if selectedIds.count < 6 {
                                        selectedIds.append(bot.id)
                                    }
                                } label: {
                                    HStack(spacing: 12) {
                                        AgentAvatarView(
                                            agent: bot,
                                            size: 44,
                                            globalStyle: session.globalAvatarStyle,
                                            http: session.http
                                        )
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(bot.name)
                                                .font(.system(size: 16, weight: .semibold))
                                                .foregroundStyle(p.textPrimary)
                                                .lineLimit(1)
                                            if !bot.title.isEmpty {
                                                Text(bot.title)
                                                    .font(.system(size: 13))
                                                    .foregroundStyle(p.textSecondary)
                                                    .lineLimit(1)
                                            }
                                        }
                                        Spacer()
                                        Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                                            .font(.system(size: 22))
                                            .foregroundStyle(selected ? p.blueAccent : p.textMuted.opacity(0.45))
                                    }
                                    .padding(.horizontal, 18)
                                    .padding(.vertical, 10)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                }

                // Sticky Step 1 Next button
                VStack(spacing: 0) {
                    Rectangle().fill(p.border).frame(height: 0.5)
                    Button {
                        RokBotHaptics.lightClick()
                        withAnimation(RokBotMotion.tactile) {
                            step = 2
                        }
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) {
                            nameFocused = true
                        }
                    } label: {
                        Text(L10n.t("下一步（\(selectedIds.count)）", "Next (\(selectedIds.count))"))
                            .font(.system(size: 16, weight: .bold))
                            .foregroundStyle(p.accentText)
                            .frame(maxWidth: .infinity)
                            .frame(height: 48)
                            .background(selectedIds.count >= 2 ? p.accent : p.textMuted.opacity(0.35))
                            .clipShape(Capsule())
                    }
                    .buttonStyle(RokBotTactileButtonStyle())
                    .disabled(selectedIds.count < 2)
                    .padding(.horizontal, 16)
                    .padding(.top, 12)
                    .padding(.bottom, 14)
                }
                .background(p.bgPaper)
            } else {
                // Step 2: 96pt live overlapping group avatar GPU-scaled to 64pt + auto-focused 22pt NameField + sticky 48pt Skip/Create
                let isNameBlank = name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                let collapseScale = RokBotAvatarCollapseMath.scaleFactor(
                    restSize: restAvatarSize,
                    collapsedSize: 64,
                    progress: keyboardProgress
                )
                let avatarContainerHeight = RokBotAvatarCollapseMath.containerHeight(
                    restSize: restAvatarSize,
                    collapsedSize: 64,
                    progress: keyboardProgress
                )
                ScrollView {
                    VStack(spacing: 20) {
                        ChannelAvatarPreview(
                            members: selectedMembers,
                            totalCount: selectedIds.count,
                            size: restAvatarSize,
                            globalStyle: session.globalAvatarStyle,
                            http: session.http
                        )
                        .scaleEffect(collapseScale)
                        .frame(width: restAvatarSize, height: avatarContainerHeight)
                        .animation(.spring(response: 0.30, dampingFraction: 0.86), value: keyboardProgress)
                        .padding(.top, 18)

                        VStack(spacing: 6) {
                            TextField(
                                selectedMembers.map(\.name).prefix(3).joined(separator: ", "),
                                text: $name
                            )
                            .font(.system(size: 22, weight: .semibold))
                            .foregroundStyle(p.textPrimary)
                            .multilineTextAlignment(.center)
                            .autocorrectionDisabled()
                            .focused($nameFocused)
                            .submitLabel(.done)
                            .onSubmit {
                                guard selectedIds.count >= 2, !isCreating else { return }
                                Task { await create() }
                            }
                            .padding(.horizontal, 16)
                            .frame(height: 44)

                            Rectangle()
                                .fill(nameFocused ? p.textPrimary : p.border)
                                .frame(width: 240, height: nameFocused ? 1.5 : 1.0)
                        }

                        Text(L10n.t("\(selectedIds.count) 位成员：\(selectedMembers.map(\.name).joined(separator: "、"))",
                                    "\(selectedIds.count) members: \(selectedMembers.map(\.name).joined(separator: ", "))"))
                            .font(.system(size: 13))
                            .foregroundStyle(p.textSecondary)
                            .multilineTextAlignment(.center)
                            .padding(.horizontal, 24)

                        if let error {
                            Text(error)
                                .font(.system(size: 13))
                                .foregroundStyle(p.danger)
                                .padding(.horizontal, 16)
                        }
                    }
                    .frame(maxWidth: .infinity)
                }
                .scrollDismissesKeyboard(.interactively)

                VStack(spacing: 0) {
                    Rectangle().fill(p.border).frame(height: 0.5)
                    Button {
                        Task { await create() }
                    } label: {
                        HStack(spacing: 8) {
                            if isCreating {
                                ProgressView()
                                    .tint(isNameBlank ? p.textPrimary : p.accentText)
                            }
                            Text(isNameBlank ? L10n.t("跳过", "Skip") : L10n.t("创建", "Create"))
                                .font(.system(size: 16, weight: .bold))
                                .foregroundStyle(isNameBlank ? p.textPrimary : p.accentText)
                        }
                        .frame(maxWidth: .infinity)
                        .frame(height: 48)
                        .background(isNameBlank ? p.bgSurface2 : p.accent)
                        .clipShape(Capsule())
                        .overlay(
                            Capsule()
                                .stroke(isNameBlank ? p.border : Color.clear, lineWidth: 1)
                        )
                        .animation(.easeInOut(duration: 0.16), value: isNameBlank)
                    }
                    .buttonStyle(RokBotTactileButtonStyle())
                    .disabled(selectedIds.count < 2 || isCreating)
                    .padding(.horizontal, 16)
                    .padding(.top, 12)
                    .padding(.bottom, 14)
                }
                .background(p.bgPaper)
            }
        }
        .background(p.bgPaper.ignoresSafeArea())
        .interactiveDismissDisabled(isCreating)
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { note in
            let frame = (note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect) ?? .zero
            let progress = RokBotAvatarCollapseMath.keyboardProgress(forKeyboardHeight: frame.height)
            withAnimation(.spring(response: 0.30, dampingFraction: 0.86)) {
                keyboardProgress = progress
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in
            withAnimation(.spring(response: 0.30, dampingFraction: 0.86)) {
                keyboardProgress = 0
            }
        }
    }

    private func create() async {
        guard selectedIds.count >= 2 else { return }
        isCreating = true
        error = nil
        defer { isCreating = false }
        do {
            let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
            let group = try await home.createGroup(name: trimmed.isEmpty ? nil : trimmed, memberIds: selectedIds)
            RokBotHaptics.confirm()
            onCreated(group)
        } catch {
            RokBotHaptics.reject()
            self.error = error.localizedDescription
        }
    }
}

private struct CreateSectionSheet: View {
    let home: HomeViewModel
    let session: AppSessionViewModel
    let preselectedIds: [String]
    let onCreated: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme

    @State private var name = ""
    @State private var selectedIds: [String] = []
    @State private var error: String?
    @State private var isSaving = false

    private var trimmedName: String { SidebarSection.normalizeTitle(name) }

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        let visibleBots = home.agents.filter { !$0.isHiddenFromSidebar }
        NavigationStack {
            List {
                Section(L10n.t("分组名称（最多 32 字）", "Section name (max 32 chars)")) {
                    TextField(L10n.t("例如：工作、研发、日常助手", "e.g. Work, Dev, Daily"), text: $name)
                }
                Section(L10n.t("选择要加入此分组的 Bot（可选）", "Select Bots for this section (optional)")) {
                    ForEach(visibleBots) { bot in
                        let selected = selectedIds.contains(bot.id)
                        Button {
                            RokBotHaptics.tick()
                            if selected {
                                selectedIds.removeAll { $0 == bot.id }
                            } else {
                                selectedIds.append(bot.id)
                            }
                        } label: {
                            HStack(spacing: 10) {
                                AgentAvatarView(
                                    agent: bot,
                                    members: home.memberAvatars(for: bot),
                                    size: 28,
                                    globalStyle: session.globalAvatarStyle,
                                    http: session.http
                                )
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(bot.name)
                                        .font(.system(size: 15, weight: .medium))
                                        .foregroundStyle(p.textPrimary)
                                    if let existing = home.sectionForAgent(bot.id) {
                                        Text(L10n.t("当前在「\(existing.displayTitle)」", "Currently in \"\(existing.displayTitle)\""))
                                            .font(.system(size: 11))
                                            .foregroundStyle(p.textMuted)
                                    }
                                }
                                Spacer()
                                Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                                    .foregroundStyle(selected ? p.blueAccent : p.textMuted.opacity(0.45))
                            }
                        }
                    }
                }
                if let error {
                    Text(error).foregroundStyle(p.danger)
                }
            }
            .navigationTitle(L10n.t("新建分组", "New Section"))
            .navigationBarTitleDisplayMode(.inline)
            .onAppear {
                if selectedIds.isEmpty && !preselectedIds.isEmpty {
                    selectedIds = preselectedIds
                }
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.t("取消", "Cancel")) { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(L10n.t("创建", "Create")) {
                        Task { await create() }
                    }
                    .disabled(trimmedName.isEmpty || isSaving)
                }
            }
        }
    }

    private func create() async {
        isSaving = true
        error = nil
        defer { isSaving = false }
        do {
            try await home.createSidebarSection(name: trimmedName, agentIds: selectedIds)
            RokBotHaptics.confirm()
            onCreated(trimmedName)
        } catch {
            self.error = error.localizedDescription
        }
    }
}

private struct EditSectionBotsSheet: View {
    let section: SidebarSection
    let home: HomeViewModel
    let session: AppSessionViewModel
    let onSaved: () -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme
    @State private var selectedIds: Set<String> = []
    @State private var isSaving = false

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        let visibleBots = home.agents.filter { !$0.isHiddenFromSidebar }
        NavigationStack {
            List {
                Section(L10n.t("勾选属于「\(section.displayTitle)」的 Bot", "Select Bots for \"\(section.displayTitle)\"")) {
                    ForEach(visibleBots) { bot in
                        let selected = selectedIds.contains(bot.id)
                        Button {
                            RokBotHaptics.tick()
                            if selected {
                                selectedIds.remove(bot.id)
                            } else {
                                selectedIds.insert(bot.id)
                            }
                        } label: {
                            HStack(spacing: 10) {
                                AgentAvatarView(
                                    agent: bot,
                                    members: home.memberAvatars(for: bot),
                                    size: 28,
                                    globalStyle: session.globalAvatarStyle,
                                    http: session.http
                                )
                                Text(bot.name)
                                    .font(.system(size: 15, weight: .medium))
                                    .foregroundStyle(p.textPrimary)
                                Spacer()
                                Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                                    .foregroundStyle(selected ? p.blueAccent : p.textMuted.opacity(0.45))
                            }
                        }
                    }
                }
            }
            .navigationTitle(L10n.t("管理分组 Bot", "Edit Bots"))
            .navigationBarTitleDisplayMode(.inline)
            .onAppear {
                selectedIds = Set(section.agentIds)
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.t("取消", "Cancel")) { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(L10n.t("保存", "Save")) {
                        Task { await save() }
                    }
                    .disabled(isSaving)
                }
            }
        }
    }

    private func save() async {
        isSaving = true
        defer { isSaving = false }
        let orderedSelection = home.agents.map(\.id).filter { selectedIds.contains($0) }
        let sections = home.settings.sidebarSections.map { sec -> SidebarSection in
            if sec.id == section.id {
                return SidebarSection(id: sec.id, name: sec.displayTitle, agentIds: orderedSelection, title: sec.displayTitle, collapsed: sec.collapsed)
            }
            return SidebarSection(
                id: sec.id,
                name: sec.displayTitle,
                agentIds: sec.agentIds.filter { !selectedIds.contains($0) },
                title: sec.displayTitle,
                collapsed: sec.collapsed
            )
        }
        let encoded: [JSONValue] = sections.map { sec in
            .object([
                "id": .string(sec.id),
                "name": .string(sec.displayTitle),
                "title": .string(sec.displayTitle),
                "agentIds": .array(sec.agentIds.map(JSONValue.string)),
            ])
        }
        if let updated = try? await session.http.setHostSettings(["sidebarSections": .array(encoded)]) {
            home.updateSettings(updated)
            RokBotHaptics.confirm()
            onSaved()
        }
    }
}

// MARK: - Hidden Bots, Failed Sends & Notification History Sheets

private struct HiddenBotsSheet: View {
    let hiddenAgents: [AgentSummary]
    let session: AppSessionViewModel
    let onOpenAgent: (String) -> Void
    let onUnhide: (AgentSummary) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        NavigationStack {
            Group {
                if hiddenAgents.isEmpty {
                    ContentUnavailableView(
                        L10n.t("没有已隐藏的 Bot", "No hidden Bots"),
                        systemImage: "eye"
                    )
                } else {
                    List {
                        ForEach(hiddenAgents) { agent in
                            HStack(spacing: 12) {
                                Button {
                                    onOpenAgent(agent.id)
                                } label: {
                                    HStack(spacing: 12) {
                                        AgentAvatarView(
                                            agent: agent,
                                            members: session.home.memberAvatars(for: agent),
                                            size: 38,
                                            globalStyle: session.globalAvatarStyle,
                                            http: session.http
                                        )
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(agent.name)
                                                .font(.system(size: 15, weight: .semibold))
                                                .foregroundStyle(p.textPrimary)
                                                .lineLimit(1)
                                            if !agent.title.isEmpty {
                                                Text(agent.title)
                                                    .font(.system(size: 12))
                                                    .foregroundStyle(p.textSecondary)
                                                    .lineLimit(1)
                                            }
                                        }
                                    }
                                }
                                .buttonStyle(.plain)

                                Spacer()

                                Button(L10n.t("恢复显示", "Unhide")) {
                                    RokBotHaptics.tick()
                                    onUnhide(agent)
                                }
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(p.blueAccent)
                                .buttonStyle(.plain)
                            }
                        }
                    }
                }
            }
            .navigationTitle(L10n.t("已隐藏的 Bot", "Hidden Bots"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.t("关闭", "Close")) { dismiss() }
                }
            }
        }
    }
}

private struct FailedSendsSheet: View {
    let session: AppSessionViewModel
    let onOpenAgent: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme

    @State private var items: [OutboxItem] = []
    @State private var isLoading = true

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        NavigationStack {
            Group {
                if isLoading {
                    ProgressView()
                } else if items.isEmpty {
                    ContentUnavailableView(
                        L10n.t("暂无发送失败的消息", "No failed messages"),
                        systemImage: "checkmark.circle"
                    )
                } else {
                    List {
                        ForEach(items) { outbox in
                            let agent = session.home.agent(for: outbox.agentId)
                            HStack(spacing: 10) {
                                Button {
                                    onOpenAgent(outbox.agentId)
                                } label: {
                                    HStack(spacing: 10) {
                                        if let agent {
                                            AgentAvatarView(
                                                agent: agent,
                                                members: session.home.memberAvatars(for: agent),
                                                size: 36,
                                                globalStyle: session.globalAvatarStyle,
                                                http: session.http
                                            )
                                        }
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(agent?.name ?? outbox.agentId)
                                                .font(.system(size: 14.5, weight: .semibold))
                                                .foregroundStyle(p.textPrimary)
                                            Text(outbox.prompt.isEmpty ? L10n.t("[附件消息]", "[Attachment]") : outbox.prompt)
                                                .font(.system(size: 13))
                                                .foregroundStyle(p.textSecondary)
                                                .lineLimit(1)
                                            if let err = outbox.lastError, !err.isEmpty {
                                                Text(err)
                                                    .font(.system(size: 11.5))
                                                    .foregroundStyle(p.danger)
                                                    .lineLimit(1)
                                            }
                                        }
                                    }
                                }
                                .buttonStyle(.plain)

                                Spacer()

                                Button {
                                    RokBotHaptics.tick()
                                    Task {
                                        await session.retryOutboxItem(id: outbox.id)
                                        await reload()
                                    }
                                } label: {
                                    Image(systemName: "arrow.clockwise")
                                        .foregroundStyle(p.blueAccent)
                                }
                                .buttonStyle(.plain)

                                Button {
                                    RokBotHaptics.tick()
                                    Task {
                                        await session.discardOutboxItem(id: outbox.id)
                                        await reload()
                                    }
                                } label: {
                                    Image(systemName: "trash")
                                        .foregroundStyle(p.danger)
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                }
            }
            .navigationTitle(L10n.t("未发送成功的消息", "Failed Sends"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.t("关闭", "Close")) { dismiss() }
                }
            }
            .task {
                await reload()
            }
        }
    }

    private func reload() async {
        isLoading = true
        defer { isLoading = false }
        guard let hostId = session.hostProfile?.hostId, !hostId.isEmpty else {
            items = []
            return
        }
        items = await session.store.loadOutbox(hostId: hostId)
    }
}

private enum NotificationsInboxTab: String, CaseIterable {
    case notifications
    case activity
}

private struct NotificationsCenterSheet: View {
    let session: AppSessionViewModel
    let onOpenAgent: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme
    @State private var selectedTab: NotificationsInboxTab = .notifications
    @State private var showClearConfirm = false
    @State private var isSendingTest = false
    @State private var busyItemId: String?

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        NavigationStack {
            List {
                Section {
                    RokBotSegmentedTabs(
                        options: [
                            RokBotSegmentedTabOption(
                                value: NotificationsInboxTab.notifications,
                                label: session.unreadNotificationCount > 0
                                    ? L10n.t("通知 (\(session.unreadNotificationCount))", "Notifications (\(session.unreadNotificationCount))")
                                    : L10n.t("通知", "Notifications")
                            ),
                            RokBotSegmentedTabOption(
                                value: NotificationsInboxTab.activity,
                                label: session.unreadActivityInboxCount > 0
                                    ? L10n.t("动态 (\(session.unreadActivityInboxCount))", "Activity (\(session.unreadActivityInboxCount))")
                                    : L10n.t("动态", "Activity")
                            ),
                        ],
                        selection: $selectedTab,
                        accentColor: p.textPrimary,
                        isCompact: true
                    )
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets(top: 4, leading: 0, bottom: 4, trailing: 0))
                }

                if selectedTab == .notifications {
                    Section {
                        HStack(spacing: 12) {
                            Image(systemName: session.notificationsEnabled ? "bell.fill" : "bell.slash")
                                .font(.system(size: 16, weight: .semibold))
                                .foregroundStyle(session.notificationsEnabled ? p.blueAccent : p.textMuted)
                                .frame(width: 28)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(L10n.t("通知", "Notifications"))
                                    .font(.system(size: 16, weight: .semibold))
                                    .foregroundStyle(p.textPrimary)
                                Text(session.notificationsEnabled
                                     ? L10n.t("Bot 的回复与任务进展会提醒你", "You'll be alerted to replies and task updates")
                                     : L10n.t("已静音，不再推送新通知", "Muted — no new alerts"))
                                    .font(.system(size: 12))
                                    .foregroundStyle(p.textSecondary)
                            }
                            Spacer()
                            Toggle("", isOn: Binding(
                                get: { session.notificationsEnabled },
                                set: { val in Task { await session.setNotificationsEnabled(val) } }
                            ))
                            .labelsHidden()
                            .toggleStyle(RokBotToggleStyle())
                        }
                        .padding(.vertical, 4)

                        HStack(spacing: 10) {
                            actionPill(
                                icon: "paperplane",
                                title: L10n.t("发送测试通知", "Send test"),
                                busy: isSendingTest,
                                palette: p
                            ) {
                                isSendingTest = true
                                Task {
                                    await session.sendTestNotification()
                                    isSendingTest = false
                                }
                            }
                            actionPill(
                                icon: "checkmark.circle",
                                title: L10n.t("全部已读", "Mark all read"),
                                disabled: session.unreadNotificationCount == 0,
                                palette: p
                            ) {
                                session.markAllNotificationsRead()
                            }
                            actionPill(
                                icon: "trash",
                                title: L10n.t("清空", "Clear"),
                                destructive: true,
                                disabled: session.notifications.isEmpty,
                                palette: p
                            ) {
                                showClearConfirm = true
                            }
                        }
                        .listRowSeparator(.hidden)
                    }

                    Section {
                        if session.notifications.isEmpty {
                            ContentUnavailableView(
                                L10n.t("暂无通知", "No notifications"),
                                systemImage: "bell.slash"
                            )
                            .listRowBackground(Color.clear)
                        } else {
                            ForEach(session.notifications) { item in
                                let unread = session.isNotificationUnread(item.id)
                                Button {
                                    RokBotHaptics.lightClick()
                                    session.markNotificationRead(item.id)
                                    if let aid = item.agentId, !aid.isEmpty {
                                        onOpenAgent(aid)
                                    }
                                } label: {
                                    HStack(alignment: .top, spacing: 10) {
                                        Circle()
                                            .fill(unread ? p.blueAccent : Color.clear)
                                            .frame(width: 8, height: 8)
                                            .padding(.top, 6)
                                        VStack(alignment: .leading, spacing: 4) {
                                            Text(item.title)
                                                .font(.system(size: 15, weight: unread ? .bold : .semibold))
                                                .foregroundStyle(p.textPrimary)
                                            if !item.body.isEmpty {
                                                let cleanBody = item.body.strippedMarkdownPreview
                                                Text(cleanBody.isEmpty ? item.body : cleanBody)
                                                    .font(.system(size: 13))
                                                    .foregroundStyle(p.textSecondary)
                                                    .lineLimit(3)
                                                    .multilineTextAlignment(.leading)
                                            }
                                        }
                                        Spacer(minLength: 0)
                                        if item.agentId != nil {
                                            ChevronGlyph()
                                        }
                                    }
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                } else {
                    Section {
                        HStack(spacing: 10) {
                            actionPill(
                                icon: "arrow.clockwise",
                                title: L10n.t("刷新", "Refresh"),
                                palette: p
                            ) {
                                Task { await session.loadActivityInbox() }
                            }
                            actionPill(
                                icon: "checkmark.circle",
                                title: L10n.t("全部已读", "Mark all read"),
                                disabled: session.unreadActivityInboxCount == 0,
                                palette: p
                            ) {
                                Task { await session.markAllActivityInboxRead() }
                            }
                        }
                        .listRowSeparator(.hidden)
                    }

                    Section {
                        if session.activityInbox.isEmpty {
                            ContentUnavailableView(
                                L10n.t("暂无活动动态", "No activity items"),
                                systemImage: "tray"
                            )
                            .listRowBackground(Color.clear)
                        } else {
                            ForEach(session.activityInbox) { item in
                                VStack(alignment: .leading, spacing: 8) {
                                    HStack(alignment: .top, spacing: 8) {
                                        Circle()
                                            .fill(item.isUnread ? p.blueAccent : (item.isResolved ? p.success : Color.clear))
                                            .frame(width: 8, height: 8)
                                            .padding(.top, 6)
                                        VStack(alignment: .leading, spacing: 3) {
                                            HStack(spacing: 6) {
                                                Text(item.title)
                                                    .font(.system(size: 15, weight: item.isUnread ? .bold : .semibold))
                                                    .foregroundStyle(p.textPrimary)
                                                Spacer()
                                                Text(item.status.capitalized)
                                                    .font(.system(size: 10.5, weight: .semibold))
                                                    .foregroundStyle(item.isResolved ? p.success : (item.isUnread ? p.blueAccent : p.textMuted))
                                                    .padding(.horizontal, 7)
                                                    .padding(.vertical, 2)
                                                    .background((item.isResolved ? p.success : (item.isUnread ? p.blueAccent : p.textMuted)).opacity(0.12))
                                                    .clipShape(Capsule())
                                            }
                                            if !item.body.isEmpty {
                                                let cleanBody = item.body.strippedMarkdownPreview
                                                Text(cleanBody.isEmpty ? item.body : cleanBody)
                                                    .font(.system(size: 13))
                                                    .foregroundStyle(p.textSecondary)
                                                    .lineLimit(3)
                                            }
                                        }
                                    }

                                    HStack(spacing: 8) {
                                        if !item.isResolved {
                                            Button {
                                                RokBotHaptics.confirm()
                                                busyItemId = item.id
                                                Task {
                                                    await session.setActivityInboxState(id: item.id, state: "resolved")
                                                    busyItemId = nil
                                                }
                                            } label: {
                                                Label(L10n.t("解决", "Resolve"), systemImage: "checkmark.circle")
                                                    .font(.system(size: 12, weight: .semibold))
                                            }
                                            .buttonStyle(.bordered)
                                            .controlSize(.small)
                                            .disabled(busyItemId == item.id)
                                        }

                                        if item.canRerun, let autoId = item.automationId {
                                            Button {
                                                RokBotHaptics.tick()
                                                busyItemId = item.id
                                                Task {
                                                    await session.rerunAutomationFromCard(automationId: autoId, agentId: item.agentId)
                                                    busyItemId = nil
                                                }
                                            } label: {
                                                Label(L10n.t("重新运行", "Rerun"), systemImage: "arrow.clockwise")
                                                    .font(.system(size: 12, weight: .semibold))
                                            }
                                            .buttonStyle(.bordered)
                                            .controlSize(.small)
                                            .disabled(busyItemId == item.id)
                                        }

                                        if let aid = item.agentId, !aid.isEmpty {
                                            Button {
                                                RokBotHaptics.lightClick()
                                                onOpenAgent(aid)
                                            } label: {
                                                Label(L10n.t("打开助手", "Open Bot"), systemImage: "arrow.up.right.square")
                                                    .font(.system(size: 12, weight: .semibold))
                                            }
                                            .buttonStyle(.borderedProminent)
                                            .controlSize(.small)
                                        }
                                    }
                                    .padding(.leading, 16)
                                }
                                .padding(.vertical, 4)
                            }
                        }
                    }
                }
            }
            .navigationTitle(L10n.t("通知与动态", "Inbox"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.t("关闭", "Close")) { dismiss() }
                }
            }
            .task {
                await session.loadActivityInbox()
            }
            .confirmationDialog(
                L10n.t("清空所有通知？", "Clear all notifications?"),
                isPresented: $showClearConfirm,
                titleVisibility: .visible
            ) {
                Button(L10n.t("清空", "Clear"), role: .destructive) {
                    Task { await session.clearAllNotifications() }
                }
                Button(L10n.t("取消", "Cancel"), role: .cancel) {}
            }
        }
    }

    private func actionPill(icon: String, title: String, busy: Bool = false, destructive: Bool = false,
                            disabled: Bool = false, palette p: RokBotPalette,
                            action: @escaping () -> Void) -> some View {
        Button {
            RokBotHaptics.lightClick()
            action()
        } label: {
            HStack(spacing: 5) {
                if busy {
                    ProgressView().scaleEffect(0.7)
                } else {
                    Image(systemName: icon).font(.system(size: 12, weight: .semibold))
                }
                Text(title).font(.system(size: 12, weight: .semibold)).lineLimit(1).minimumScaleFactor(0.8)
            }
            .foregroundStyle(destructive ? p.danger : p.textPrimary)
            .frame(maxWidth: .infinity)
            .frame(height: 34)
            .background(Capsule().fill(p.bgSurface2))
            .overlay(Capsule().stroke(p.border, lineWidth: 1))
            .opacity(disabled ? 0.45 : 1)
        }
        .buttonStyle(.plain)
        .disabled(disabled || busy)
    }
}
