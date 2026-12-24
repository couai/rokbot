import RokBotCore
import SwiftUI

struct AccountSwitcherSheet: View {
    @Bindable var session: AppSessionViewModel
    var onOpenSettings: (() -> Void)? = nil
    var onOpenAccountProfile: (() -> Void)? = nil
    var onAddAccount: (() -> Void)? = nil

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme

    @State private var isSwitching: Bool = false
    @State private var switchingAccountId: String? = nil
    @State private var showAddAccountPairing: Bool = false
    @State private var prefillHostUrl: String? = nil
    @State private var prefillUsername: String? = nil
    @State private var renamingAccount: SavedAccount? = nil
    @State private var renameDraft: String = ""
    @State private var removingAccount: SavedAccount? = nil
    @State private var showSignOutConfirm: Bool = false

    private var activeDisplayName: String {
        session.profileDisplayName
            ?? session.hostProfile?.user?.displayName
            ?? session.hostProfile?.user?.username
            ?? "RokBot"
    }

    private var activeSubtitle: String {
        let user = session.hostProfile?.user?.username ?? ""
        let host = session.hostProfile?.gatewayUrl ?? ""
        return [user.isEmpty ? nil : "@\(user)", host.isEmpty ? nil : host]
            .compactMap { $0 }
            .joined(separator: " · ")
    }

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    // Active Account Header Card
                    if session.isPaired {
                        RokBotCardGroup {
                            HStack(spacing: 12) {
                                UserProfileAvatarView(
                                    name: activeDisplayName,
                                    dataUrl: session.profileAvatarDataUrl,
                                    size: 46
                                )
                                .overlay(Circle().stroke(p.border, lineWidth: 1))

                                VStack(alignment: .leading, spacing: 3) {
                                    HStack(spacing: 6) {
                                        Text(activeDisplayName)
                                            .font(.system(size: 16, weight: .bold))
                                            .foregroundStyle(p.textPrimary)
                                            .lineLimit(1)
                                        Text(L10n.t("当前", "Active"))
                                            .font(.system(size: 10.5, weight: .semibold))
                                            .foregroundStyle(p.success)
                                            .padding(.horizontal, 7)
                                            .padding(.vertical, 2)
                                            .background(p.success.opacity(0.14))
                                            .clipShape(Capsule())
                                    }
                                    Text(activeSubtitle)
                                        .font(.system(size: 12.5))
                                        .foregroundStyle(p.textSecondary)
                                        .lineLimit(1)
                                }

                                Spacer()

                                if let onOpenAccountProfile {
                                    Button {
                                        RokBotHaptics.lightClick()
                                        dismiss()
                                        onOpenAccountProfile()
                                    } label: {
                                        Text(L10n.t("资料", "Profile"))
                                            .font(.system(size: 12.5, weight: .semibold))
                                            .foregroundStyle(p.textPrimary)
                                            .padding(.horizontal, 12)
                                            .padding(.vertical, 6)
                                            .background(p.bgSurface2)
                                            .clipShape(Capsule())
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                            .padding(14)
                        }
                    }

                    // Saved Accounts List (1-tap switch)
                    VStack(alignment: .leading, spacing: 8) {
                        Text(L10n.t("已保存账号", "Saved Accounts"))
                            .font(.system(size: RokBotType.sectionLabelSize, weight: RokBotType.sectionLabelWeight))
                            .foregroundStyle(p.textSecondary)
                            .padding(.horizontal, 4)

                        if session.savedAccounts.isEmpty {
                            RokBotCardGroup {
                                HStack {
                                    Text(L10n.t("暂无其他已保存账号", "No saved accounts yet"))
                                        .font(.system(size: 14))
                                        .foregroundStyle(p.textSecondary)
                                    Spacer()
                                }
                                .padding(14)
                            }
                        } else {
                            RokBotCardGroup {
                                ForEach(Array(session.savedAccounts.enumerated()), id: \.element.id) { idx, entry in
                                    if idx > 0 { RokBotDivider() }
                                    accountRow(entry, palette: p)
                                }
                            }
                        }
                    }

                    // Quick Actions: + Add Account, Settings, Sign Out
                    RokBotCardGroup {
                        Button {
                            RokBotHaptics.lightClick()
                            openAddAccount()
                        } label: {
                            HStack(spacing: 12) {
                                Image(systemName: "person.badge.plus")
                                    .font(.system(size: 16))
                                    .foregroundStyle(p.textPrimary)
                                    .frame(width: 24)
                                Text(L10n.t("+ 添加账号", "+ Add Account"))
                                    .font(.system(size: 15, weight: .semibold))
                                    .foregroundStyle(p.textPrimary)
                                Spacer()
                                ChevronGlyph()
                            }
                            .padding(.horizontal, 14)
                            .frame(minHeight: RokBotSize.rowMin)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)

                        if let onOpenSettings {
                            RokBotDivider()
                            Button {
                                RokBotHaptics.lightClick()
                                dismiss()
                                onOpenSettings()
                            } label: {
                                HStack(spacing: 12) {
                                    Image(systemName: "gearshape")
                                        .font(.system(size: 16))
                                        .foregroundStyle(p.textPrimary)
                                        .frame(width: 24)
                                    Text(L10n.t("系统设置", "Settings"))
                                        .font(.system(size: 15, weight: .medium))
                                        .foregroundStyle(p.textPrimary)
                                    Spacer()
                                    ChevronGlyph()
                                }
                                .padding(.horizontal, 14)
                                .frame(minHeight: RokBotSize.rowMin)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }

                        if session.isPaired {
                            RokBotDivider()
                            Button {
                                RokBotHaptics.heavyClick()
                                showSignOutConfirm = true
                            } label: {
                                HStack(spacing: 12) {
                                    Image(systemName: "rectangle.portrait.and.arrow.right")
                                        .font(.system(size: 16))
                                        .foregroundStyle(p.danger)
                                        .frame(width: 24)
                                    Text(L10n.t("退出当前账号", "Sign Out"))
                                        .font(.system(size: 15, weight: .medium))
                                        .foregroundStyle(p.danger)
                                    Spacer()
                                }
                                .padding(.horizontal, 14)
                                .frame(minHeight: RokBotSize.rowMin)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(RokBotRowPressStyle())
                        }
                    }
                }
                .padding(16)
            }
            .background(p.bgPaper.ignoresSafeArea())
            .navigationTitle(L10n.t("账号切换", "Accounts"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.t("关闭", "Close")) { dismiss() }
                }
            }
            .sheet(isPresented: $showAddAccountPairing) {
                PairingView(
                    session: session,
                    isModal: true,
                    startInLoginForm: true,
                    initialHostUrl: prefillHostUrl,
                    initialUsername: prefillUsername
                ) {
                    showAddAccountPairing = false
                    prefillHostUrl = nil
                    prefillUsername = nil
                    dismiss()
                }
            }
            .sheet(item: $renamingAccount) { entry in
                NavigationStack {
                    VStack(alignment: .leading, spacing: 12) {
                        TextField(
                            L10n.t("留空则恢复默认名称", "Leave blank for default name"),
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
                    .navigationTitle(L10n.t("备注名称", "Account Label"))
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
                                }
                            }
                        }
                    }
                }
                .presentationDetents([.height(200)])
            }
            .alert(
                L10n.t("移除已保存账号？", "Remove saved account?"),
                isPresented: Binding(get: { removingAccount != nil }, set: { if !$0 { removingAccount = nil } })
            ) {
                Button(L10n.t("移除", "Remove"), role: .destructive) {
                    if let entry = removingAccount {
                        removingAccount = nil
                        Task {
                            let removingActive = session.isCurrentAccount(entry)
                            await session.removeSavedAccount(id: entry.id)
                            if removingActive {
                                await session.signOut(revokeOnHost: false)
                                dismiss()
                            } else {
                                RokBotHaptics.confirm()
                                session.showToast(L10n.t("已移除账号", "Account removed"))
                            }
                        }
                    }
                }
                Button(L10n.t("取消", "Cancel"), role: .cancel) { removingAccount = nil }
            } message: {
                if let entry = removingAccount {
                    Text(L10n.t(
                        "将从本设备移除「\(entry.effectiveTitle)」的本地登录凭证。",
                        "Removes locally saved credentials for \"\(entry.effectiveTitle)\" from this device."
                    ))
                }
            }
            .alert(L10n.t("退出当前账号？", "Sign out of current account?"), isPresented: $showSignOutConfirm) {
                Button(L10n.t("退出登录", "Sign Out"), role: .destructive) {
                    RokBotHaptics.confirm()
                    Task {
                        await session.signOut(revokeOnHost: false)
                        dismiss()
                    }
                }
                Button(L10n.t("取消", "Cancel"), role: .cancel) {}
            } message: {
                Text(L10n.t(
                    "将退出当前会话，其他已保存账号仍保留在设备中。",
                    "Ends the active session while keeping other saved accounts on this device."
                ))
            }
        }
    }

    @ViewBuilder
    private func accountRow(_ entry: SavedAccount, palette p: RokBotPalette) -> some View {
        let active = session.isCurrentAccount(entry)
        let busyThis = switchingAccountId == entry.id

        HStack(spacing: 10) {
            Button {
                guard !active, !isSwitching else { return }
                Task { await performSwitch(to: entry) }
            } label: {
                HStack(spacing: 12) {
                    UserProfileAvatarView(
                        name: entry.effectiveTitle,
                        dataUrl: entry.avatarDataUrl,
                        size: 36
                    )

                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 6) {
                            Text(entry.effectiveTitle)
                                .font(.system(size: 15, weight: .semibold))
                                .foregroundStyle(p.textPrimary)
                                .lineLimit(1)
                            if active {
                                Text(L10n.t("当前", "Active"))
                                    .font(.system(size: 10, weight: .bold))
                                    .foregroundStyle(p.success)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(p.success.opacity(0.14))
                                    .clipShape(Capsule())
                            } else if !entry.role.isEmpty {
                                Text(entry.role.lowercased() == "admin" ? L10n.t("管理员", "Admin") : L10n.t("成员", "Member"))
                                    .font(.system(size: 10, weight: .medium))
                                    .foregroundStyle(p.textSecondary)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(p.bgSurface2)
                                    .clipShape(Capsule())
                            }
                        }
                        Text(entry.metaLine)
                            .font(.system(size: 12))
                            .foregroundStyle(p.textSecondary)
                            .lineLimit(1)
                    }

                    Spacer()

                    if busyThis {
                        ProgressView()
                            .scaleEffect(0.85)
                    } else if active {
                        Image(systemName: "checkmark.circle.fill")
                            .font(.system(size: 18))
                            .foregroundStyle(p.success)
                    } else {
                        Text(L10n.t("切换", "Switch"))
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(p.textPrimary)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(p.bgSurface2)
                            .clipShape(Capsule())
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(RokBotRowPressStyle())
            .disabled(active || isSwitching)

            Menu {
                Button {
                    RokBotHaptics.lightClick()
                    renameDraft = entry.effectiveTitle
                    renamingAccount = entry
                } label: {
                    Label(L10n.t("修改备注", "Rename"), systemImage: "pencil")
                }
                Button(role: .destructive) {
                    RokBotHaptics.heavyClick()
                    removingAccount = entry
                } label: {
                    Label(L10n.t("移除账号", "Remove"), systemImage: "trash")
                }
            } label: {
                Image(systemName: "ellipsis")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(p.textSecondary)
                    .frame(width: 32, height: 32)
            }
            .accessibilityLabel(L10n.t("更多操作", "More actions"))
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
    }

    private func openAddAccount() {
        if let onAddAccount {
            dismiss()
            onAddAccount()
        } else {
            prefillHostUrl = session.hostProfile?.gatewayUrl
            prefillUsername = nil
            showAddAccountPairing = true
        }
    }

    private func performSwitch(to entry: SavedAccount) async {
        RokBotHaptics.tick()
        isSwitching = true
        switchingAccountId = entry.id
        defer {
            isSwitching = false
            switchingAccountId = nil
        }

        let switched = await session.switchAccount(entry)
        if switched {
            RokBotHaptics.confirm()
            session.showToast(L10n.t("已切换到 \(entry.effectiveTitle)", "Switched to \(entry.effectiveTitle)"))
            dismiss()
        } else {
            RokBotHaptics.reject()
            prefillHostUrl = entry.hostUrl
            prefillUsername = entry.username
            showAddAccountPairing = true
            session.showToast(L10n.t("该账号凭证已失效，请重新输入密码", "Credentials expired — please sign in again"))
        }
    }
}
