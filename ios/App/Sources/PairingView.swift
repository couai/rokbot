import AVFoundation
import CoreImage
import Network
import RokBotCore
import SwiftUI
import UIKit

// MARK: - Host Sign-In View (Account-Only Login — ZERO Connection Check)

struct PairingView: View {
    @Bindable var session: AppSessionViewModel
    var isModal: Bool = false
    var startInLoginForm: Bool = false
    var initialHostUrl: String? = nil
    var initialUsername: String? = nil
    var onDismissModal: (() -> Void)? = nil

    @Environment(\.colorScheme) private var scheme
    @Environment(\.dismiss) private var dismiss

    @State private var showWelcome: Bool = true
    @State private var showSignInForm: Bool = true
    @State private var isScanningLAN: Bool = false
    @State private var keepPreviousAccount: Bool = false
    @State private var hostURL: String = "http://127.0.0.1:18990"
    @State private var scannedTailcatLink: String? = nil
    @State private var username: String = "admin"
    @State private var password: String = ""
    @State private var showPassword: Bool = false
    @State private var isTailcat: Bool = true
    @State private var isConnecting: Bool = false
    @State private var errorText: String? = nil
    @State private var showQRScanner: Bool = false
    @FocusState private var focusedField: LoginField?
    @State private var discoveredHosts: [DiscoveredLanHost] = []

    private enum LoginField {
        case host, username, password
    }
    @State private var logoState: RokBotLogoState = .idle

    // Multi-account state
    @State private var pendingSwitchAccount: SavedAccount? = nil
    @State private var isSwitchingAccount: Bool = false
    @State private var renamingAccount: SavedAccount? = nil
    @State private var renameDraft: String = ""
    @State private var removingAccount: SavedAccount? = nil
    @State private var showDisconnectConfirm: Bool = false
    @State private var showChangePassword: Bool = false

    @State private var lanScanner = LanHostScanner()

    init(
        session: AppSessionViewModel,
        isModal: Bool = false,
        startInLoginForm: Bool = false,
        initialHostUrl: String? = nil,
        initialUsername: String? = nil,
        onDismissModal: (() -> Void)? = nil
    ) {
        self.session = session
        self.isModal = isModal
        self.startInLoginForm = startInLoginForm
        self.initialHostUrl = initialHostUrl
        self.initialUsername = initialUsername
        self.onDismissModal = onDismissModal
        _showWelcome = State(initialValue: !session.isPaired && !isModal && !startInLoginForm && session.pendingConnectParams == nil)
        _showSignInForm = State(initialValue: !session.isPaired || startInLoginForm)
        _keepPreviousAccount = State(initialValue: session.isPaired && startInLoginForm)
        if let initialHostUrl, !initialHostUrl.isEmpty {
            _hostURL = State(initialValue: initialHostUrl)
        } else if let existingUrl = session.hostProfile?.gatewayUrl, !existingUrl.isEmpty {
            _hostURL = State(initialValue: existingUrl)
        }
        if let initialUsername {
            _username = State(initialValue: initialUsername)
        } else if session.isPaired && startInLoginForm {
            _username = State(initialValue: "")
        }
    }

    var body: some View {
        let _ = session.language
        let p = RokBotPalette.forScheme(scheme)
        ZStack {
            p.bgPaper.ignoresSafeArea()
            RadialGradient(
                colors: [
                    Color(rokHex: "#1084FE").opacity(scheme == .dark ? 0.14 : 0.08),
                    Color(rokHex: "#06B6D4").opacity(scheme == .dark ? 0.08 : 0.04),
                    Color.clear,
                ],
                center: .top,
                startRadius: 20,
                endRadius: 460
            )
            .ignoresSafeArea()

            if showWelcome && !session.isPaired && !isModal {
                WelcomeView(session: session) {
                    withAnimation(.spring(response: 0.42, dampingFraction: 0.86)) {
                        showWelcome = false
                    }
                }
                .transition(.asymmetric(
                    insertion: .opacity.combined(with: .move(edge: .leading)),
                    removal: .opacity.combined(with: .move(edge: .leading))
                ))
            } else {
                ScrollView {
                    VStack(spacing: 16) {
                        // Top bar: Optional Back/Close + Language + Theme
                        HStack {
                            if isModal {
                                CircleIconButton(systemName: "chevron.left", accessibilityLabel: L10n.t("返回", "Back")) {
                                    if let onDismissModal { onDismissModal() } else { dismiss() }
                                }
                            } else if session.isPaired && showSignInForm {
                                CircleIconButton(systemName: "chevron.left", accessibilityLabel: L10n.t("返回", "Back")) {
                                    keepPreviousAccount = false
                                    showSignInForm = false
                                }
                            } else if !session.isPaired {
                                CircleIconButton(systemName: "chevron.left", accessibilityLabel: L10n.t("返回", "Back")) {
                                    withAnimation(.spring(response: 0.42, dampingFraction: 0.86)) {
                                        showWelcome = true
                                    }
                                }
                            }
                            Spacer()
                            Menu {
                                Button {
                                    RokBotHaptics.tick()
                                    session.setLanguage(.system)
                                } label: {
                                    HStack {
                                        Text(L10n.t("跟随系统", "System"))
                                        if session.language == .system {
                                            Image(systemName: "checkmark")
                                        }
                                    }
                                }
                                Divider()
                                ForEach(AppLanguage.supportedLanguages) { lang in
                                    Button {
                                        RokBotHaptics.tick()
                                        session.setLanguage(lang)
                                    } label: {
                                        HStack {
                                            Text(lang.nativeName == lang.englishName ? lang.nativeName : "\(lang.nativeName) (\(lang.englishName))")
                                            if session.language == lang {
                                                Image(systemName: "checkmark")
                                            }
                                        }
                                    }
                                }
                            } label: {
                                HStack(spacing: 5) {
                                    Image(systemName: "globe")
                                        .font(.system(size: 13, weight: .medium))
                                    Text(session.language == .system ? L10n.t("跟随系统", "System") : session.language.nativeName)
                                        .font(.system(size: 13, weight: .semibold))
                                        .lineLimit(1)
                                }
                                .foregroundStyle(p.textPrimary)
                                .padding(.horizontal, 12)
                                .frame(height: 36)
                                .background(p.bgCard)
                                .clipShape(Capsule())
                                .overlay(Capsule().stroke(p.border, lineWidth: RokBotSize.border))
                            }

                            CircleIconButton(
                                systemName: scheme == .dark ? "moon.fill" : "sun.max",
                                accessibilityLabel: L10n.t("切换主题", "Toggle theme")
                            ) {
                                session.setAppearance(scheme == .dark ? .light : .dark)
                            }
                        }

                        if session.isPaired && !showSignInForm {
                            connectedDiagnosticsCard(palette: p)
                                .frame(maxWidth: 460)
                        } else {
                            signInFormCard(palette: p)
                                .frame(maxWidth: 460)
                        }

                        if !session.savedAccounts.isEmpty {
                            savedAccountsSection(palette: p)
                                .frame(maxWidth: 460)
                        }

                        Button {
                            session.isAboutOnlyPresented = true
                        } label: {
                            Text(L10n.t("关于 RokBot", "About RokBot"))
                                .font(.system(size: 13))
                                .foregroundStyle(p.textSecondary)
                        }
                        .buttonStyle(.plain)
                        .padding(.top, 4)
                    }
                    .padding(.horizontal, 18)
                    .padding(.vertical, 16)
                }
                .scrollDismissesKeyboard(.interactively)
                .transition(.asymmetric(
                    insertion: .opacity.combined(with: .move(edge: .trailing)),
                    removal: .opacity.combined(with: .move(edge: .trailing))
                ))
            }
        }
        .onAppear {
            applyPendingDeepLink()
            if session.isPaired {
                Task { await session.syncCurrentAccountToStore() }
            }
        }
        .onDisappear {
            isScanningLAN = false
            lanScanner.stop()
        }
        .onChange(of: session.pendingConnectParams) { _, _ in
            applyPendingDeepLink()
        }
        .sheet(isPresented: $session.isAboutOnlyPresented) {
            NavigationStack {
                AboutSettingsView(session: session)
            }
        }
        .sheet(isPresented: $showChangePassword) {
            ChangePasswordSheet(session: session)
        }
        .fullScreenCover(isPresented: $showQRScanner) {
            QRCodeScannerSheet(
                onScanned: { raw in
                    showQRScanner = false
                    handleScannedOrPastedConnectPayload(raw, fromQR: true)
                },
                onCancel: {
                    showQRScanner = false
                }
            )
        }
        .alert(
            L10n.t("切换账号？", "Switch account?"),
            isPresented: Binding(get: { pendingSwitchAccount != nil }, set: { if !$0 && !isSwitchingAccount { pendingSwitchAccount = nil } })
        ) {
            Button(L10n.t("切换", "Switch")) {
                if let entry = pendingSwitchAccount {
                    Task { await switchToAccount(entry) }
                }
            }
            .disabled(isSwitchingAccount)
            Button(L10n.t("取消", "Cancel"), role: .cancel) {
                pendingSwitchAccount = nil
            }
        } message: {
            if let entry = pendingSwitchAccount {
                Text(L10n.t(
                    "将切换到「\(entry.effectiveTitle)」（\(entry.metaLine)）。当前账号凭证将保留在已保存列表中。",
                    "Switch to \"\(entry.effectiveTitle)\" (\(entry.metaLine))? Your current account stays saved."
                ))
            }
        }
        .sheet(item: $renamingAccount) { entry in
            NavigationStack {
                VStack(alignment: .leading, spacing: 12) {
                    TextField(
                        L10n.t("留空则恢复默认名称", "Leave blank to use default name"),
                        text: Binding(
                            get: { renameDraft },
                            set: { renameDraft = String($0.prefix(60)) }
                        )
                    )
                    .font(.system(size: 15))
                    .padding(12)
                    .background(p.bgCard)
                    .clipShape(RoundedRectangle(cornerRadius: RokBotRadius.input, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: RokBotRadius.input, style: .continuous).stroke(p.border, lineWidth: 1))

                    Spacer()
                }
                .padding(16)
                .background(p.bgPaper.ignoresSafeArea())
                .navigationTitle(L10n.t("重命名账号", "Rename Account"))
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button(L10n.t("取消", "Cancel")) { renamingAccount = nil }
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        Button(L10n.t("保存", "Save")) {
                            let label = renameDraft
                            let id = entry.id
                            renamingAccount = nil
                            Task {
                                await session.renameSavedAccount(id: id, label: label)
                                RokBotHaptics.confirm()
                                session.showToast(L10n.t("已更新名称", "Name updated"))
                            }
                        }
                    }
                }
            }
            .presentationDetents([.height(210)])
        }
        .alert(
            L10n.t("移除已保存账号？", "Remove saved account?"),
            isPresented: Binding(get: { removingAccount != nil }, set: { if !$0 { removingAccount = nil } })
        ) {
            Button(L10n.t("移除", "Remove"), role: .destructive) {
                if let entry = removingAccount {
                    removingAccount = nil
                    Task {
                        await session.removeSavedAccount(id: entry.id)
                        RokBotHaptics.confirm()
                        session.showToast(L10n.t("已移除", "Removed"))
                    }
                }
            }
            Button(L10n.t("取消", "Cancel"), role: .cancel) {
                removingAccount = nil
            }
        } message: {
            if let entry = removingAccount {
                Text(L10n.t(
                    "将从本设备移除「\(entry.effectiveTitle)」的本地登录凭证。",
                    "Removes the locally saved credentials for \"\(entry.effectiveTitle)\" from this device."
                ))
            }
        }
        .alert(L10n.t("退出当前设备会话？", "Disconnect this device?"), isPresented: $showDisconnectConfirm) {
            Button(L10n.t("退出连接", "Disconnect"), role: .destructive) {
                Task {
                    await session.signOut(revokeOnHost: false)
                    showSignInForm = true
                }
            }
            Button(L10n.t("取消", "Cancel"), role: .cancel) {}
        } message: {
            Text(L10n.t("将清除当前活跃会话，已保存的其他账号仍可一键切换。", "Clears the active session. Saved accounts remain available to switch back."))
        }
    }

    // MARK: - Connected Diagnostics Card

    private func connectedDiagnosticsCard(palette p: RokBotPalette) -> some View {
        let displayName = session.profileDisplayName
            ?? session.hostProfile?.user?.displayName
            ?? session.hostProfile?.user?.username
            ?? "RokBot Host"
        let role = session.hostProfile?.user?.role ?? ""
        let user = session.hostProfile?.user?.username ?? ""
        let gateway = session.hostProfile?.gatewayUrl ?? ""
        let deviceId = session.hostProfile?.deviceId ?? ""

        return RokBotCardGroup {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 12) {
                    RokBotLivingLogo(state: .idle, size: 42)
                    VStack(alignment: .leading, spacing: 3) {
                        HStack(spacing: 6) {
                            Text(displayName)
                                .font(.system(size: 18, weight: .bold))
                                .foregroundStyle(p.textPrimary)
                                .lineLimit(1)
                            if !role.isEmpty {
                                let isAdmin = role.lowercased() == "admin"
                                Text(isAdmin ? L10n.t("管理员", "Admin") : L10n.t("成员", "Member"))
                                    .font(.system(size: 10.5, weight: .semibold))
                                    .foregroundStyle(p.textPrimary)
                                    .padding(.horizontal, 7)
                                    .padding(.vertical, 2)
                                    .background(isAdmin ? p.accent.opacity(0.12) : p.bgSurface2)
                                    .clipShape(Capsule())
                                    .overlay(Capsule().stroke(p.border, lineWidth: 0.8))
                            }
                        }
                        let meta = [user.isEmpty ? nil : "@\(user)", gateway.isEmpty ? nil : gateway, session.routeMode?.uppercased()].compactMap { $0 }.joined(separator: " · ")
                        Text(meta)
                            .font(.system(size: 13))
                            .foregroundStyle(p.textSecondary)
                            .lineLimit(1)
                    }
                    Spacer()
                }
                if !deviceId.isEmpty {
                    Text("\(L10n.t("设备 ID：", "Device ID: "))\(deviceId)")
                        .font(.system(size: 12, design: .monospaced))
                        .foregroundStyle(p.textMuted)
                }
            }
            .padding(16)

            RokBotDivider()

            cardActionRow(
                icon: "person.badge.plus",
                title: L10n.t("登录其他账号", "Sign in another account"),
                subtitle: L10n.t("保留当前账号，随时一键切换", "Keep current account saved for quick switching"),
                palette: p
            ) {
                keepPreviousAccount = true
                username = ""
                password = ""
                errorText = nil
                logoState = .idle
                showSignInForm = true
            }

            RokBotDivider()

            cardActionRow(
                icon: "key",
                title: L10n.t("修改密码", "Change Password"),
                palette: p
            ) {
                showChangePassword = true
            }

            RokBotDivider()

            cardActionRow(
                icon: "pencil",
                title: L10n.t("编辑 Host 连接", "Edit Host Connection"),
                palette: p
            ) {
                keepPreviousAccount = false
                if let url = session.hostProfile?.gatewayUrl { hostURL = url }
                if let u = session.hostProfile?.user?.username { username = u }
                password = ""
                errorText = nil
                showSignInForm = true
            }

            RokBotDivider()

            Button {
                showDisconnectConfirm = true
            } label: {
                HStack(spacing: 12) {
                    Image(systemName: "link.badge.plus")
                        .font(.system(size: 16))
                        .foregroundStyle(p.danger)
                        .frame(width: 24)
                    Text(L10n.t("断开当前连接", "Disconnect"))
                        .font(.system(size: RokBotType.navRowSize, weight: .medium))
                        .foregroundStyle(p.danger)
                    Spacer()
                }
                .padding(.horizontal, 16)
                .frame(minHeight: RokBotSize.rowMin)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
    }

    private func cardActionRow(
        icon: String,
        title: String,
        subtitle: String? = nil,
        palette p: RokBotPalette,
        action: @escaping () -> Void
    ) -> some View {
        Button {
            RokBotHaptics.lightClick()
            action()
        } label: {
            HStack(spacing: 12) {
                Image(systemName: icon)
                    .font(.system(size: 16))
                    .foregroundStyle(p.textPrimary)
                    .frame(width: 24)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(.system(size: RokBotType.navRowSize))
                        .foregroundStyle(p.textPrimary)
                    if let subtitle {
                        Text(subtitle)
                            .font(.system(size: 12.5))
                            .foregroundStyle(p.textSecondary)
                    }
                }
                Spacer()
                ChevronGlyph()
            }
            .padding(.horizontal, 16)
            .padding(.vertical, subtitle == nil ? 0 : 10)
            .frame(minHeight: RokBotSize.rowMin)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    // MARK: - Saved Accounts Section

    private func savedAccountsSection(palette p: RokBotPalette) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(L10n.t("已保存的账号与连接", "Saved Accounts & Connections"))
                    .font(.system(size: RokBotType.sectionLabelSize, weight: RokBotType.sectionLabelWeight))
                    .foregroundStyle(p.textSecondary)
                Spacer()
                if !showSignInForm {
                    Button {
                        RokBotHaptics.lightClick()
                        keepPreviousAccount = true
                        username = ""
                        password = ""
                        errorText = nil
                        logoState = .idle
                        showSignInForm = true
                    } label: {
                        Label(L10n.t("添加账号", "Add account"), systemImage: "plus")
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(p.blueAccent)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 6)

            RokBotCardGroup {
                ForEach(Array(session.savedAccounts.enumerated()), id: \.element.id) { idx, entry in
                    if idx > 0 { RokBotDivider() }
                    let active = session.isCurrentAccount(entry)
                    HStack(spacing: 10) {
                        Button {
                            guard !active, !isSwitchingAccount else { return }
                            RokBotHaptics.tick()
                            pendingSwitchAccount = entry
                        } label: {
                            HStack(spacing: 12) {
                                Image(systemName: active ? "checkmark.circle.fill" : "server.rack")
                                    .font(.system(size: 18))
                                    .foregroundStyle(active ? p.textPrimary : p.textSecondary)
                                    .frame(width: 24)

                                VStack(alignment: .leading, spacing: 2) {
                                    HStack(spacing: 6) {
                                        Text(entry.effectiveTitle)
                                            .font(.system(size: 15, weight: .semibold))
                                            .foregroundStyle(p.textPrimary)
                                            .lineLimit(1)
                                        if active {
                                            Text(L10n.t("当前", "Active"))
                                                .font(.system(size: 10.5, weight: .semibold))
                                                .foregroundStyle(p.textPrimary)
                                                .padding(.horizontal, 7)
                                                .padding(.vertical, 2)
                                                .background(p.accent.opacity(0.12))
                                                .clipShape(Capsule())
                                                .overlay(Capsule().stroke(p.border, lineWidth: 0.8))
                                        }
                                    }
                                    Text(entry.metaLine)
                                        .font(.system(size: 12.5))
                                        .foregroundStyle(p.textSecondary)
                                        .lineLimit(1)
                                }
                                Spacer()
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(active || isSwitchingAccount)

                        Button {
                            RokBotHaptics.lightClick()
                            renameDraft = entry.effectiveTitle
                            renamingAccount = entry
                        } label: {
                            Image(systemName: "pencil")
                                .font(.system(size: 15))
                                .foregroundStyle(p.textSecondary)
                                .frame(width: 36, height: 36)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(L10n.t("重命名", "Rename"))

                        if !active {
                            Button {
                                RokBotHaptics.lightClick()
                                removingAccount = entry
                            } label: {
                                Image(systemName: "trash")
                                    .font(.system(size: 15))
                                    .foregroundStyle(p.danger)
                                    .frame(width: 36, height: 36)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(L10n.t("移除账号", "Remove account"))
                        }
                    }
                    .padding(.leading, 14)
                    .padding(.trailing, 6)
                    .padding(.vertical, 10)
                }
            }
        }
    }

    // MARK: - Account Sign-In Form Card (Pure Host URL + Username + Password)

    private func signInFormCard(palette p: RokBotPalette) -> some View {
        VStack(alignment: .leading, spacing: 18) {
            if keepPreviousAccount && session.isPaired {
                HStack(spacing: 8) {
                    Image(systemName: "person.badge.plus")
                        .foregroundStyle(p.blueAccent)
                    Text(L10n.t("正在添加其他账号，当前账号凭证将保留。", "Adding another account — your current account stays saved."))
                        .font(.system(size: 12.5))
                        .foregroundStyle(p.textSecondary)
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(p.bgSurface2)
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            }

            VStack(spacing: 10) {
                RokBotLivingLogo(state: logoState, size: 80)

                Text(L10n.t("Host 账号登录", "Host Sign-In"))
                    .font(.system(size: 24, weight: .bold, design: .rounded))
                    .foregroundStyle(p.textPrimary)

                Text(L10n.t(
                    "使用管理员或成员账号密码登录 Host",
                    "Account Sign-In · Username & password for your RokBot Host"
                ))
                .font(.system(size: 14))
                .foregroundStyle(p.textSecondary)
                .multilineTextAlignment(.center)
            }
            .frame(maxWidth: .infinity)
            .padding(.top, 4)

            // Host URL (ZERO /health probe)
            VStack(alignment: .leading, spacing: 8) {
                Text(L10n.t("Host 地址", "Host address"))
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(p.textSecondary)

                HStack(spacing: 8) {
                    Image(systemName: "server.rack")
                        .font(.system(size: 14))
                        .foregroundStyle(p.textSecondary)
                    TextField(L10n.t("https://host.example.com 或 tailcat://...", "https://host.example.com or tailcat://..."), text: $hostURL)
                        .focused($focusedField, equals: .host)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                        .font(.system(size: 14, design: .monospaced))
                        .foregroundStyle(p.textPrimary)

                    Button {
                        RokBotHaptics.tick()
                        showQRScanner = true
                    } label: {
                        Image(systemName: "qrcode.viewfinder")
                            .font(.system(size: 15, weight: .medium))
                            .foregroundStyle(p.textSecondary)
                            .frame(width: 30, height: 30)
                            .background(p.bgCard)
                            .clipShape(Circle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(L10n.t("扫码连接", "Scan QR"))

                    Button {
                        pasteMagicLinkOrHost()
                    } label: {
                        Image(systemName: "doc.on.clipboard")
                            .font(.system(size: 14, weight: .medium))
                            .foregroundStyle(p.textSecondary)
                            .frame(width: 30, height: 30)
                            .background(p.bgCard)
                            .clipShape(Circle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(L10n.t("粘贴地址或连接链接", "Paste URL or connect link"))
                }
                .padding(.horizontal, 12)
                .frame(height: 46)
                .background(p.bgSurface2)
                .clipShape(RoundedRectangle(cornerRadius: RokBotRadius.input, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: RokBotRadius.input, style: .continuous)
                        .stroke(p.borderSubtle, lineWidth: 1)
                )

                // User-initiated QR scan + LAN scan + Link paste chips (no auto LAN probe / no /health check)
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        quickChip(icon: "qrcode.viewfinder", title: L10n.t("扫码连接", "Scan QR"), palette: p) {
                            showQRScanner = true
                        }
                        quickChip(icon: "link", title: L10n.t("粘贴链接", "Paste link"), palette: p) {
                            pasteMagicLinkOrHost()
                        }
                        quickChip(
                            icon: isScanningLAN ? "stop.circle" : "bonjour",
                            title: isScanningLAN ? L10n.t("停止扫描", "Stop scan") : L10n.t("扫描局域网", "Scan LAN"),
                            palette: p
                        ) {
                            if isScanningLAN {
                                isScanningLAN = false
                                lanScanner.stop()
                            } else {
                                isScanningLAN = true
                                lanScanner.start { hosts in
                                    discoveredHosts = hosts
                                }
                            }
                        }
                        ForEach(discoveredHosts) { host in
                            quickChip(icon: "bonjour", title: host.displayName, palette: p) {
                                hostURL = host.urlString
                            }
                        }
                    }
                }
            }

            // Username + Password Credentials
            VStack(alignment: .leading, spacing: 10) {
                Text(L10n.t("账号", "Username"))
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(p.textSecondary)
                HStack(spacing: 8) {
                    Image(systemName: "person")
                        .font(.system(size: 14))
                        .foregroundStyle(p.textSecondary)
                    TextField(L10n.t("admin 或成员用户名", "admin or member username"), text: $username)
                        .focused($focusedField, equals: .username)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .font(.system(size: 15))
                        .foregroundStyle(p.textPrimary)
                }
                .padding(.horizontal, 14)
                .frame(height: 46)
                .background(p.bgSurface2)
                .clipShape(RoundedRectangle(cornerRadius: RokBotRadius.input, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: RokBotRadius.input, style: .continuous)
                        .stroke(p.borderSubtle, lineWidth: 1)
                )

                Text(L10n.t("密码", "Password"))
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(p.textSecondary)
                HStack(spacing: 8) {
                    Image(systemName: "lock")
                        .font(.system(size: 14))
                        .foregroundStyle(p.textSecondary)
                    Group {
                        if showPassword {
                            TextField("••••••••", text: $password)
                                .focused($focusedField, equals: .password)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                        } else {
                            SecureField("••••••••", text: $password)
                                .focused($focusedField, equals: .password)
                        }
                    }
                    .font(.system(size: 15))
                    .foregroundStyle(p.textPrimary)
                    .onSubmit {
                        if canSubmit {
                            Task { await signIn() }
                        }
                    }

                    Button {
                        showPassword.toggle()
                    } label: {
                        Image(systemName: showPassword ? "eye.slash" : "eye")
                            .font(.system(size: 14))
                            .foregroundStyle(p.textSecondary)
                            .frame(width: 30, height: 30)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(showPassword ? L10n.t("隐藏密码", "Hide password") : L10n.t("显示密码", "Show password"))
                }
                .padding(.horizontal, 14)
                .frame(height: 46)
                .background(p.bgSurface2)
                .clipShape(RoundedRectangle(cornerRadius: RokBotRadius.input, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: RokBotRadius.input, style: .continuous)
                        .stroke(p.borderSubtle, lineWidth: 1)
                )
            }

            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(L10n.t("尝试 Tailcat 连接", "Try Tailcat connection"))
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundStyle(p.textPrimary)
                    Text(L10n.t("优先加密直连，不可用时自动回退", "Prefers encrypted tunnel with auto-fallback"))
                        .font(.system(size: 11.5))
                        .foregroundStyle(p.textMuted)
                }
                Spacer(minLength: 8)
                Toggle("", isOn: $isTailcat)
                    .labelsHidden()
                    .toggleStyle(RokBotMonochromeToggleStyle())
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .background(p.bgSurface2.opacity(0.75))
            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .stroke(p.borderSubtle, lineWidth: 1)
            )

            if let errorText {
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.system(size: 13))
                    Text(errorText)
                        .font(.system(size: 13))
                }
                .foregroundStyle(p.danger)
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(p.danger.opacity(0.1))
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            }

            // Primary Sign In CTA
            Button {
                Task { await signIn() }
            } label: {
                HStack(spacing: 8) {
                    if isConnecting {
                        ProgressView().tint(canSubmit ? p.accentText : p.textPrimary)
                    } else {
                        Image(systemName: "arrow.right.circle.fill")
                            .font(.system(size: 17))
                    }
                    Text(isConnecting ? L10n.t("正在登录…", "Signing in…") : L10n.t("登录", "Sign In"))
                        .font(.system(size: 16, weight: .bold))
                }
                .foregroundStyle(canSubmit ? p.accentText : p.textPrimary.opacity(0.72))
                .frame(maxWidth: .infinity)
                .frame(height: 50)
                .background(canSubmit ? p.accent : p.border)
                .clipShape(Capsule())
                .overlay(
                    Capsule().stroke(canSubmit ? Color.clear : p.textMuted.opacity(0.35), lineWidth: 1)
                )
            }
            .buttonStyle(LoginCTAButtonStyle())
            .disabled(!canSubmit || isConnecting)
        }
        .padding(22)
        .background(
            RoundedRectangle(cornerRadius: 24, style: .continuous)
                .fill(p.bgCard)
                .shadow(color: p.shadowAmbient, radius: 18, y: 8)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 24, style: .continuous)
                .stroke(p.border, lineWidth: 1)
        )
    }

    private func quickChip(icon: String, title: String, palette p: RokBotPalette, action: @escaping () -> Void) -> some View {
        Button {
            RokBotHaptics.tick()
            action()
        } label: {
            HStack(spacing: 5) {
                Image(systemName: icon)
                    .font(.system(size: 11, weight: .semibold))
                Text(title)
                    .font(.system(size: 12, weight: .medium))
            }
            .foregroundStyle(p.textPrimary)
            .padding(.horizontal, 11)
            .frame(height: 30)
            .background(p.bgSurface2)
            .clipShape(Capsule())
            .overlay(Capsule().stroke(p.borderSubtle, lineWidth: 1))
        }
        .buttonStyle(.plain)
    }

    private var canSubmit: Bool {
        let hasURL = !hostURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let hasUser = !username.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return hasURL && hasUser && !password.isEmpty
    }

    private func applyPendingDeepLink() {
        if let params = session.pendingConnectParams {
            applyConnectParams(params)
        }
    }

    private func applyConnectParams(_ params: RokBotConnectUriParams) {
        showWelcome = false
        if let url = params.url, !url.isEmpty {
            hostURL = url
            showSignInForm = true
        }
        if let tc = params.tailcat, !tc.isEmpty {
            scannedTailcatLink = tc
            isTailcat = true
        }
        if let user = params.username, !user.isEmpty {
            username = user
            showSignInForm = true
        }
        if let pass = params.password, !pass.isEmpty {
            password = pass
        }
    }

    private func pasteMagicLinkOrHost() {
        guard let raw = UIPasteboard.general.string?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else {
            return
        }
        handleScannedOrPastedConnectPayload(raw, fromQR: false)
    }

    private func handleScannedOrPastedConnectPayload(_ raw: String, fromQR: Bool) {
        guard let params = RokBotConnectQRParser.parse(raw) else {
            if fromQR {
                RokBotHaptics.reject()
                session.showToast(L10n.t("未识别到有效的 RokBot 连接二维码", "Unrecognized RokBot QR code"))
            } else {
                hostURL = raw
            }
            return
        }

        let trimmedUrl = params.url?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let lowerUrl = trimmedUrl.lowercased()
        let isHttpUrl = !trimmedUrl.isEmpty && (lowerUrl.hasPrefix("http://") || lowerUrl.hasPrefix("https://"))

        if isHttpUrl {
            applyConnectParams(params)
            errorText = nil
            logoState = .idle
            RokBotHaptics.confirm()
            session.showToast(L10n.t("已填入 Host 连接信息", "Host connection details filled"))
            if params.auto && (params.password != nil || params.token != nil) {
                Task { await session.performAutoConnect(params) }
            } else if !username.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && password.isEmpty {
                focusedField = .password
            } else if username.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                focusedField = .username
            }
        } else if let tc = params.tailcat, !tc.isEmpty {
            if TailcatRuntimeRegistry.current().isAvailable {
                hostURL = tc
                scannedTailcatLink = tc
                isTailcat = true
                showSignInForm = true
                errorText = nil
                logoState = .idle
                RokBotHaptics.confirm()
                session.showToast(L10n.t("已填入 Tailcat 连接信息", "Tailcat connection details filled"))
                if params.auto && (params.password != nil || params.token != nil) {
                    Task { await session.performAutoConnect(params) }
                } else if !username.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && password.isEmpty {
                    focusedField = .password
                } else if username.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    focusedField = .username
                }
            } else {
                RokBotHaptics.reject()
                errorText = L10n.t(
                    "检测到纯 Tailcat 二维码，当前构建未内置 Tailcat 运行时，请扫描 Host「扫码连接」二维码或填写 HTTP/HTTPS 地址。",
                    "Detected a Tailcat-only QR code. This build does not bundle the Tailcat runtime; please scan the Host Connect QR or enter an HTTP(S) Host URL."
                )
            }
        } else if fromQR {
            RokBotHaptics.reject()
            session.showToast(L10n.t("未识别到有效的 RokBot 连接二维码", "Unrecognized RokBot QR code"))
        } else {
            hostURL = raw
        }
    }

    private func switchToAccount(_ entry: SavedAccount) async {
        isSwitchingAccount = true
        defer {
            isSwitchingAccount = false
            pendingSwitchAccount = nil
        }

        let ok = await session.switchAccount(entry)
        if !ok {
            hostURL = entry.hostUrl
            username = entry.username
            password = ""
            showSignInForm = true
            RokBotHaptics.reject()
            session.showToast(L10n.t("该账号需重新输入密码登录", "Please re-enter password for this account"))
            return
        }

        RokBotHaptics.confirm()
        session.showToast(L10n.t("已切换到 \(entry.effectiveTitle)", "Switched to \(entry.effectiveTitle)"))
        showSignInForm = false
        if isModal {
            if let onDismissModal { onDismissModal() } else { dismiss() }
        }
    }

    private func signIn() async {
        errorText = nil
        isConnecting = true
        logoState = .connecting
        defer { isConnecting = false }

        do {
            try await session.login(
                hostURLString: hostURL,
                username: username,
                password: password,
                preferTailcat: isTailcat,
                explicitTailcatLink: scannedTailcatLink
            )
            keepPreviousAccount = false
            showSignInForm = false
            logoState = .success
            RokBotHaptics.confirm()
            if isModal {
                if let onDismissModal { onDismissModal() } else { dismiss() }
            }
        } catch {
            logoState = .error
            errorText = error.localizedDescription
            RokBotHaptics.reject()
        }
    }
}

// MARK: - Cleanroom LAN Bonjour Discovery Helper

private struct DiscoveredLanHost: Identifiable, Hashable {
    var id: String
    var displayName: String
    var urlString: String
}

@MainActor
private final class LanHostScanner {
    private var browser: NWBrowser?

    func start(onUpdate: @escaping @MainActor ([DiscoveredLanHost]) -> Void) {
        stop()
        let params = NWParameters.tcp
        let browser = NWBrowser(for: .bonjour(type: "_rokbot._tcp", domain: nil), using: params)
        browser.browseResultsChangedHandler = { results, _ in
            let mapped: [DiscoveredLanHost] = results.compactMap { res in
                guard case .service(let name, _, _, _) = res.endpoint else { return nil }
                return DiscoveredLanHost(
                    id: name,
                    displayName: name,
                    urlString: "http://\(name).local:18990"
                )
            }
            Task { @MainActor in
                onUpdate(mapped)
            }
        }
        browser.start(queue: DispatchQueue(label: "dev.rokbot.lan-discovery"))
        self.browser = browser
    }

    func stop() {
        browser?.cancel()
        browser = nil
    }
}

private struct LoginCTAButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? 0.985 : 1.0)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

// MARK: - QR Code Scanner Sheet (Camera + Gallery Fallback + Torch)

private struct QRCodeScannerSheet: View {
    let onScanned: (String) -> Void
    let onCancel: () -> Void

    @State private var torchOn: Bool = false
    @State private var cameraState: CameraScanState = .checking
    @State private var showPhotoPicker: Bool = false
    @State private var galleryError: String? = nil

    enum CameraScanState: Equatable {
        case checking
        case ready
        case denied
        case unavailable
    }

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()

            if cameraState == .ready || cameraState == .checking {
                CameraQRPreviewRepresentable(
                    torchOn: $torchOn,
                    onStateChange: { newState in
                        cameraState = newState
                    },
                    onScanned: { code in
                        RokBotHaptics.confirm()
                        onScanned(code)
                    }
                )
                .ignoresSafeArea()
            }

            if cameraState == .ready {
                QRViewfinderOverlay()
                    .ignoresSafeArea()
                    .allowsHitTesting(false)

                VStack(spacing: 14) {
                    Spacer()
                    Text(L10n.t("将取景框对准 Host 页面二维码", "Align the Host QR code within the frame"))
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(.white)
                        .multilineTextAlignment(.center)
                    if let galleryError {
                        Text(galleryError)
                            .font(.system(size: 13))
                            .foregroundStyle(Color(rokHex: "#FF8A80"))
                    }
                    Button {
                        showPhotoPicker = true
                    } label: {
                        HStack(spacing: 8) {
                            Image(systemName: "photo.on.rectangle")
                                .font(.system(size: 15, weight: .semibold))
                            Text(L10n.t("从相册选择二维码", "Choose QR from library"))
                                .font(.system(size: 14, weight: .semibold))
                        }
                        .foregroundStyle(.white)
                        .padding(.horizontal, 20)
                        .frame(height: 42)
                        .background(Color.white.opacity(0.18))
                        .clipShape(Capsule())
                        .overlay(Capsule().stroke(Color.white.opacity(0.28), lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                    .padding(.bottom, 40)
                }
                .padding(.horizontal, 24)
            } else if cameraState == .denied || cameraState == .unavailable {
                VStack(spacing: 14) {
                    ZStack {
                        Circle()
                            .fill(Color.white.opacity(0.12))
                            .frame(width: 68, height: 68)
                        Image(systemName: cameraState == .denied ? "camera.fill" : "qrcode.viewfinder")
                            .font(.system(size: 28))
                            .foregroundStyle(.white)
                    }
                    Text(
                        cameraState == .denied
                            ? L10n.t("需要相机权限以扫描二维码", "Camera permission required")
                            : L10n.t("当前设备不支持相机扫码", "Camera unavailable on this device")
                    )
                    .font(.system(size: 17, weight: .bold))
                    .foregroundStyle(.white)
                    .multilineTextAlignment(.center)

                    Text(L10n.t("也可以直接从相册中选择 Host 连接二维码图片。", "You can also choose a Host QR code image from your photo library."))
                        .font(.system(size: 13.5))
                        .foregroundStyle(Color.white.opacity(0.72))
                        .multilineTextAlignment(.center)

                    if let galleryError {
                        Text(galleryError)
                            .font(.system(size: 13))
                            .foregroundStyle(Color(rokHex: "#FF8A80"))
                    }

                    if cameraState == .denied {
                        Button {
                            if let url = URL(string: UIApplication.openSettingsURLString) {
                                UIApplication.shared.open(url)
                            }
                        } label: {
                            Text(L10n.t("前往系统设置授权", "Open Settings"))
                                .font(.system(size: 15, weight: .semibold))
                                .foregroundStyle(.black)
                                .frame(maxWidth: .infinity)
                                .frame(height: 46)
                                .background(.white)
                                .clipShape(Capsule())
                        }
                        .buttonStyle(.plain)
                    }

                    Button {
                        showPhotoPicker = true
                    } label: {
                        HStack(spacing: 8) {
                            Image(systemName: "photo.on.rectangle")
                                .font(.system(size: 15, weight: .semibold))
                            Text(L10n.t("从相册选择二维码", "Choose QR from library"))
                                .font(.system(size: 15, weight: .semibold))
                        }
                        .foregroundStyle(cameraState == .denied ? .white : .black)
                        .frame(maxWidth: .infinity)
                        .frame(height: 46)
                        .background(cameraState == .denied ? Color.white.opacity(0.14) : Color.white)
                        .clipShape(Capsule())
                        .overlay(
                            Capsule().stroke(Color.white.opacity(0.28), lineWidth: cameraState == .denied ? 1 : 0)
                        )
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 28)
            }

            // Top bar: Close & Torch
            VStack {
                HStack {
                    Button {
                        onCancel()
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 16, weight: .semibold))
                            .foregroundStyle(.white)
                            .frame(width: 40, height: 40)
                            .background(Color.black.opacity(0.45))
                            .clipShape(Circle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(L10n.t("关闭", "Close"))

                    Spacer()

                    if cameraState == .ready {
                        Button {
                            torchOn.toggle()
                        } label: {
                            Image(systemName: torchOn ? "flashlight.on.fill" : "flashlight.off.fill")
                                .font(.system(size: 16, weight: .semibold))
                                .foregroundStyle(.white)
                                .frame(width: 40, height: 40)
                                .background(Color.black.opacity(0.45))
                                .clipShape(Circle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(L10n.t("闪光灯", "Torch"))
                    }
                }
                .padding(.horizontal, 16)
                .padding(.top, 12)
                Spacer()
            }
        }
        .sheet(isPresented: $showPhotoPicker) {
            QRPhotoLibraryPicker(
                onImagePicked: { image in
                    showPhotoPicker = false
                    if let payload = decodeQRCode(from: image) {
                        RokBotHaptics.confirm()
                        onScanned(payload)
                    } else {
                        RokBotHaptics.reject()
                        galleryError = L10n.t("图片中未识别到二维码", "No QR code found in image")
                    }
                },
                onCancel: {
                    showPhotoPicker = false
                }
            )
        }
    }

    private func decodeQRCode(from image: UIImage) -> String? {
        guard let ciImage = CIImage(image: image) else { return nil }
        let detector = CIDetector(
            ofType: CIDetectorTypeQRCode,
            context: nil,
            options: [CIDetectorAccuracy: CIDetectorAccuracyHigh]
        )
        let features = detector?.features(in: ciImage) ?? []
        for feature in features {
            if let qr = feature as? CIQRCodeFeature,
               let msg = qr.messageString?.trimmingCharacters(in: .whitespacesAndNewlines),
               !msg.isEmpty {
                return msg
            }
        }
        return nil
    }
}

private struct QRViewfinderOverlay: View {
    var body: some View {
        GeometryReader { geo in
            let side = min(geo.size.width, geo.size.height) * 0.66
            let rect = CGRect(
                x: (geo.size.width - side) / 2,
                y: (geo.size.height - side) / 2 - 24,
                width: side,
                height: side
            )
            ZStack {
                Path { path in
                    path.addRect(CGRect(origin: .zero, size: geo.size))
                    path.addRoundedRect(in: rect, cornerSize: CGSize(width: 22, height: 22))
                }
                .fill(Color.black.opacity(0.56), style: FillStyle(eoFill: true))

                RoundedRectangle(cornerRadius: 22, style: .continuous)
                    .stroke(Color.white.opacity(0.85), lineWidth: 2.5)
                    .frame(width: rect.width, height: rect.height)
                    .position(x: rect.midX, y: rect.midY)
            }
        }
    }
}

private struct CameraQRPreviewRepresentable: UIViewControllerRepresentable {
    @Binding var torchOn: Bool
    let onStateChange: (QRCodeScannerSheet.CameraScanState) -> Void
    let onScanned: (String) -> Void

    func makeUIViewController(context: Context) -> CameraQRViewController {
        let vc = CameraQRViewController()
        vc.onStateChange = onStateChange
        vc.onScanned = onScanned
        return vc
    }

    func updateUIViewController(_ uiViewController: CameraQRViewController, context: Context) {
        uiViewController.setTorch(torchOn)
    }
}

@MainActor
private final class CameraQRViewController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    var onStateChange: ((QRCodeScannerSheet.CameraScanState) -> Void)?
    var onScanned: ((String) -> Void)?

    private let session = AVCaptureSession()
    private let sessionQueue = DispatchQueue(label: "dev.rokbot.qr-scanner")
    private var previewLayer: AVCaptureVideoPreviewLayer?
    private var activeDevice: AVCaptureDevice?
    private var hasFired = false
    private var isConfigured = false

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        checkPermissionAndStart()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        previewLayer?.frame = view.bounds
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        setTorch(false)
        let cap = session
        sessionQueue.async {
            if cap.isRunning {
                cap.stopRunning()
            }
        }
    }

    func setTorch(_ on: Bool) {
        guard let device = activeDevice, device.hasTorch else { return }
        do {
            try device.lockForConfiguration()
            device.torchMode = on ? .on : .off
            device.unlockForConfiguration()
        } catch {
            // ignore torch lock error
        }
    }

    private func checkPermissionAndStart() {
        guard AVCaptureDevice.default(for: .video) != nil else {
            onStateChange?(.unavailable)
            return
        }
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized:
            configureSession()
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .video) { [weak self] granted in
                Task { @MainActor in
                    guard let self else { return }
                    if granted {
                        self.configureSession()
                    } else {
                        self.onStateChange?(.denied)
                    }
                }
            }
        default:
            onStateChange?(.denied)
        }
    }

    private func configureSession() {
        guard !isConfigured else { return }
        guard let device = AVCaptureDevice.default(for: .video) else {
            onStateChange?(.unavailable)
            return
        }
        do {
            let input = try AVCaptureDeviceInput(device: device)
            let output = AVCaptureMetadataOutput()
            session.beginConfiguration()
            guard session.canAddInput(input), session.canAddOutput(output) else {
                session.commitConfiguration()
                onStateChange?(.unavailable)
                return
            }
            session.addInput(input)
            session.addOutput(output)
            output.setMetadataObjectsDelegate(self, queue: DispatchQueue.main)
            if output.availableMetadataObjectTypes.contains(.qr) {
                output.metadataObjectTypes = [.qr]
            } else {
                session.commitConfiguration()
                onStateChange?(.unavailable)
                return
            }
            session.commitConfiguration()

            activeDevice = device
            let layer = AVCaptureVideoPreviewLayer(session: session)
            layer.videoGravity = .resizeAspectFill
            layer.frame = view.bounds
            view.layer.addSublayer(layer)
            previewLayer = layer
            isConfigured = true
            onStateChange?(.ready)

            let cap = session
            sessionQueue.async {
                cap.startRunning()
            }
        } catch {
            onStateChange?(.unavailable)
        }
    }

    nonisolated func metadataOutput(
        _ output: AVCaptureMetadataOutput,
        didOutput metadataObjects: [AVMetadataObject],
        from connection: AVCaptureConnection
    ) {
        guard let first = metadataObjects.first as? AVMetadataMachineReadableCodeObject,
              let value = first.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
              !value.isEmpty else {
            return
        }
        Task { @MainActor [weak self] in
            guard let self, !self.hasFired else { return }
            self.hasFired = true
            let cap = self.session
            self.sessionQueue.async {
                if cap.isRunning {
                    cap.stopRunning()
                }
            }
            self.onScanned?(value)
        }
    }
}

private struct QRPhotoLibraryPicker: UIViewControllerRepresentable {
    let onImagePicked: (UIImage) -> Void
    let onCancel: () -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onImagePicked: onImagePicked, onCancel: onCancel)
    }

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .photoLibrary
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ uiViewController: UIImagePickerController, context: Context) {}

    final class Coordinator: NSObject, UINavigationControllerDelegate, UIImagePickerControllerDelegate {
        let onImagePicked: (UIImage) -> Void
        let onCancel: () -> Void

        init(onImagePicked: @escaping (UIImage) -> Void, onCancel: @escaping () -> Void) {
            self.onImagePicked = onImagePicked
            self.onCancel = onCancel
        }

        func imagePickerController(
            _ picker: UIImagePickerController,
            didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]
        ) {
            if let img = info[.originalImage] as? UIImage {
                onImagePicked(img)
            } else {
                onCancel()
            }
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
            onCancel()
        }
    }
}
