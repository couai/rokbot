import RokBotCore
import SwiftUI
import UIKit

/// Native Encrypted Vault Secrets manager (`/local/secrets*`).
/// Revealed plaintext values live ONLY in ephemeral view state and are scrubbed on disappear.
struct VaultSecretsView: View {
    let session: AppSessionViewModel
    var initialAgentId: String? = nil
    var isPresentedAsSheet: Bool = false

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme

    enum VaultFilterTab: String, Hashable {
        case all
        case global
        case agent
    }

    enum VaultEditorTarget: Identifiable {
        case create
        case edit(VaultSecretItem)

        var id: String {
            switch self {
            case .create:
                return "create"
            case .edit(let item):
                return "edit-\(item.id)-\(item.updatedAtMs)"
            }
        }

        var existingItem: VaultSecretItem? {
            switch self {
            case .create: return nil
            case .edit(let item): return item
            }
        }
    }

    @State private var scopeFilter: VaultFilterTab
    @State private var secrets: [VaultSecretItem] = []
    @State private var loading = true
    @State private var errorMessage: String? = nil
    @State private var toastMessage: String? = nil
    @State private var revealingId: String? = nil
    @State private var revealedValues: [String: String] = [:]
    @State private var editorTarget: VaultEditorTarget? = nil
    @State private var pendingDelete: VaultSecretItem? = nil

    init(
        session: AppSessionViewModel,
        initialAgentId: String? = nil,
        isPresentedAsSheet: Bool = false
    ) {
        self.session = session
        self.initialAgentId = initialAgentId
        self.isPresentedAsSheet = isPresentedAsSheet
        let hasAgent = !(initialAgentId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        _scopeFilter = State(initialValue: hasAgent ? .agent : .all)
    }

    private var filterOptions: [RokBotSegmentedTabOption<VaultFilterTab>] {
        [
            RokBotSegmentedTabOption(value: .all, label: L10n.t("全部", "All")),
            RokBotSegmentedTabOption(value: .global, label: L10n.t("全局", "Global")),
            RokBotSegmentedTabOption(value: .agent, label: L10n.t("指定 Bot", "Agent")),
        ]
    }

    private func resolveAgentName(_ id: String?) -> String {
        guard let id, !id.isEmpty else { return L10n.t("指定 Bot", "Agent") }
        return session.home.agent(for: id)?.name ?? id
    }

    var body: some View {
        let _ = session.language
        let p = RokBotPalette.forScheme(scheme)
        VStack(spacing: 0) {
            // Header
            HStack(spacing: 12) {
                CircleIconButton(
                    systemName: isPresentedAsSheet ? "xmark" : "chevron.left",
                    accessibilityLabel: isPresentedAsSheet ? L10n.t("关闭", "Close") : L10n.t("返回", "Back")
                ) {
                    dismiss()
                }
                VStack(alignment: .leading, spacing: 1) {
                    Text(L10n.t("密钥保险库", "Vault Secrets"))
                        .font(.system(size: RokBotType.headerTitleSize, weight: RokBotType.headerTitleWeight))
                        .foregroundStyle(p.textPrimary)
                    Text(L10n.t("端到端加密存储 · 明文仅临时内存显示", "Encrypted at rest · Memory-only reveal"))
                        .font(.system(size: 11.5))
                        .foregroundStyle(p.textMuted)
                        .lineLimit(1)
                }
                Spacer()
                CircleIconButton(
                    systemName: "plus",
                    accessibilityLabel: L10n.t("新增密钥", "Add Secret")
                ) {
                    RokBotHaptics.lightClick()
                    editorTarget = .create
                }
            }
            .padding(.horizontal, RokBotPad.headerHorizontal)
            .padding(.vertical, RokBotPad.headerVertical)

            VStack(spacing: 12) {
                RokBotSegmentedTabs(options: filterOptions, selection: $scopeFilter, isCompact: true)
                    .padding(.horizontal, 16)

                if let toastMessage {
                    HStack(spacing: 8) {
                        Image(systemName: "checkmark.circle.fill")
                            .font(.system(size: 13))
                            .foregroundStyle(p.textPrimary)
                        Text(toastMessage)
                            .font(.system(size: 12.5, weight: .medium))
                            .foregroundStyle(p.textPrimary)
                        Spacer()
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 9)
                    .background(p.bgCard)
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .stroke(p.border, lineWidth: 0.8)
                    )
                    .padding(.horizontal, 16)
                }

                if let errorMessage {
                    HStack(spacing: 10) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .foregroundStyle(p.danger)
                        Text(errorMessage)
                            .font(.system(size: 12.5))
                            .foregroundStyle(p.textPrimary)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        Button {
                            Task { await reload() }
                        } label: {
                            Text(L10n.t("重试", "Retry"))
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(p.textPrimary)
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(12)
                    .background(p.danger.opacity(scheme == .dark ? 0.18 : 0.09))
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .stroke(p.danger.opacity(0.35), lineWidth: 0.9)
                    )
                    .padding(.horizontal, 16)
                }

                Group {
                    if loading && secrets.isEmpty {
                        Spacer()
                        ProgressView()
                            .tint(p.textPrimary)
                        Spacer()
                    } else if secrets.isEmpty {
                        Spacer()
                        VStack(spacing: 10) {
                            Image(systemName: "key.fill")
                                .font(.system(size: 30))
                                .foregroundStyle(p.textMuted)
                            Text(L10n.t("暂无密钥条目", "No vault secrets stored"))
                                .font(.system(size: 14.5, weight: .medium))
                                .foregroundStyle(p.textSecondary)
                            Button {
                                RokBotHaptics.lightClick()
                                editorTarget = .create
                            } label: {
                                Text(L10n.t("新增密钥", "Add Secret"))
                                    .font(.system(size: 13.5, weight: .semibold))
                                    .foregroundStyle(p.accentText)
                                    .padding(.horizontal, 16)
                                    .padding(.vertical, 8)
                                    .background(p.accent)
                                    .clipShape(Capsule())
                            }
                            .buttonStyle(.plain)
                        }
                        .padding(.horizontal, 24)
                        Spacer()
                    } else {
                        ScrollView {
                            LazyVStack(spacing: 10) {
                                ForEach(secrets) { sec in
                                    secretCard(sec, palette: p)
                                }
                            }
                            .padding(.horizontal, 16)
                            .padding(.bottom, 28)
                        }
                        .refreshable {
                            await reload()
                        }
                    }
                }
            }
        }
        .background(p.bgSidebar.ignoresSafeArea())
        .navigationBarHidden(true)
        .task(id: scopeFilter) {
            await reload()
        }
        .onDisappear {
            revealedValues.removeAll()
        }
        .sheet(item: $editorTarget) { target in
            VaultSecretEditorSheet(
                session: session,
                existing: target.existingItem,
                initialAgentId: initialAgentId,
                cachedPlaintext: target.existingItem.flatMap { revealedValues[$0.id] }
            ) { saved in
                revealedValues.removeValue(forKey: saved.id)
                let msg = target.existingItem == nil
                    ? L10n.t("已保存保险库密钥", "Saved vault secret")
                    : L10n.t("已更新保险库密钥", "Updated vault secret")
                showToast(msg)
                Task { await reload() }
            }
        }
        .alert(
            L10n.t("删除密钥？", "Delete Secret?"),
            isPresented: Binding(
                get: { pendingDelete != nil },
                set: { if !$0 { pendingDelete = nil } }
            ),
            presenting: pendingDelete
        ) { target in
            Button(L10n.t("删除", "Delete"), role: .destructive) {
                Task { await deleteSecret(target) }
            }
            Button(L10n.t("取消", "Cancel"), role: .cancel) {}
        } message: { target in
            Text(L10n.t("将永久删除「\(target.name)」。", "\"\(target.name)\" will be permanently deleted."))
        }
    }

    @ViewBuilder
    private func secretCard(_ sec: VaultSecretItem, palette p: RokBotPalette) -> some View {
        let revealed = revealedValues[sec.id]
        let scopeLabel = sec.scope == .agent
            ? resolveAgentName(sec.agentId)
            : L10n.t("全局", "Global")

        VStack(alignment: .leading, spacing: 9) {
            HStack(alignment: .top, spacing: 8) {
                VStack(alignment: .leading, spacing: 5) {
                    Text(sec.name)
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(p.textPrimary)
                        .lineLimit(1)
                    HStack(spacing: 6) {
                        Text(scopeLabel)
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(p.textSecondary)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 2)
                            .background(p.bgSurface2)
                            .clipShape(Capsule())
                        if let env = sec.envVarName, !env.isEmpty {
                            Text("$\(env)")
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle(p.textSecondary)
                                .lineLimit(1)
                        }
                    }
                }
                Spacer(minLength: 4)
                HStack(spacing: 2) {
                    Button {
                        toggleReveal(sec)
                    } label: {
                        Group {
                            if revealingId == sec.id {
                                ProgressView()
                                    .controlSize(.small)
                                    .tint(p.textSecondary)
                            } else {
                                Image(systemName: revealed != nil ? "eye.slash" : "eye")
                                    .font(.system(size: 15))
                                    .foregroundStyle(p.textSecondary)
                            }
                        }
                        .frame(width: 34, height: 34)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(revealed != nil ? L10n.t("隐藏密钥", "Hide secret") : L10n.t("查看密钥", "Reveal secret"))

                    Button {
                        RokBotHaptics.lightClick()
                        editorTarget = .edit(sec)
                    } label: {
                        Image(systemName: "pencil")
                            .font(.system(size: 15))
                            .foregroundStyle(p.textSecondary)
                            .frame(width: 34, height: 34)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(L10n.t("编辑密钥", "Edit secret"))

                    Button {
                        RokBotHaptics.lightClick()
                        pendingDelete = sec
                    } label: {
                        Image(systemName: "trash")
                            .font(.system(size: 14.5))
                            .foregroundStyle(p.danger)
                            .frame(width: 34, height: 34)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(L10n.t("删除密钥", "Delete secret"))
                }
            }

            if !sec.description.isEmpty {
                Text(sec.description)
                    .font(.system(size: 12.5))
                    .foregroundStyle(p.textSecondary)
                    .lineLimit(2)
            }

            HStack(spacing: 8) {
                Text(revealed ?? sec.maskedPreview ?? "••••••••••••••••")
                    .font(.system(size: 12.5, design: .monospaced))
                    .foregroundStyle(p.textPrimary)
                    .lineLimit(revealed != nil ? 3 : 1)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)

                if let revealed {
                    Button {
                        RokBotSensitiveClipboard.copySecret(revealed)
                        RokBotHaptics.confirm()
                        showToast(L10n.t("已复制密钥", "Copied secret"))
                    } label: {
                        Image(systemName: "doc.on.doc")
                            .font(.system(size: 13.5))
                            .foregroundStyle(p.textPrimary)
                            .frame(width: 28, height: 28)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(L10n.t("复制密钥", "Copy secret"))
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(p.bgSurface2)
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        .padding(14)
        .background(p.bgCard)
        .clipShape(RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous)
                .stroke(p.border, lineWidth: 0.8)
        )
    }

    private func reload() async {
        loading = true
        errorMessage = nil
        let apiScope: VaultSecretScope? = {
            switch scopeFilter {
            case .all: return nil
            case .global: return .global
            case .agent: return .agent
            }
        }()
        do {
            secrets = try await session.http.listVaultSecrets(scope: apiScope, agentId: initialAgentId)
        } catch {
            errorMessage = error.localizedDescription
        }
        loading = false
    }

    private func toggleReveal(_ sec: VaultSecretItem) {
        if revealedValues[sec.id] != nil {
            revealedValues.removeValue(forKey: sec.id)
            return
        }
        guard revealingId == nil else { return }
        revealingId = sec.id
        Task {
            do {
                let res = try await session.http.revealVaultSecret(id: sec.id)
                RokBotHaptics.tick()
                revealedValues[sec.id] = res.value
            } catch {
                RokBotHaptics.reject()
                errorMessage = error.localizedDescription
            }
            revealingId = nil
        }
    }

    private func deleteSecret(_ target: VaultSecretItem) async {
        do {
            try await session.http.deleteVaultSecret(id: target.id)
            revealedValues.removeValue(forKey: target.id)
            secrets.removeAll { $0.id == target.id }
            RokBotHaptics.heavyClick()
            showToast(L10n.t("已删除密钥", "Secret deleted"))
        } catch {
            RokBotHaptics.reject()
            errorMessage = error.localizedDescription
        }
    }

    private func showToast(_ text: String) {
        toastMessage = text
        Task {
            try? await Task.sleep(nanoseconds: 2_200_000_000)
            if toastMessage == text {
                toastMessage = nil
            }
        }
    }
}

private struct VaultSecretEditorSheet: View {
    let session: AppSessionViewModel
    let existing: VaultSecretItem?
    let initialAgentId: String?
    let cachedPlaintext: String?
    let onSaved: (VaultSecretItem) -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme

    @State private var name: String
    @State private var value: String = ""
    @State private var showValue: Bool = false
    @State private var loadingCurrentValue: Bool = false
    @State private var scope: VaultSecretScope
    @State private var targetAgentId: String
    @State private var envVarName: String
    @State private var description: String
    @State private var saving: Bool = false
    @State private var errorMessage: String? = nil

    init(
        session: AppSessionViewModel,
        existing: VaultSecretItem?,
        initialAgentId: String?,
        cachedPlaintext: String?,
        onSaved: @escaping (VaultSecretItem) -> Void
    ) {
        self.session = session
        self.existing = existing
        self.initialAgentId = initialAgentId
        self.cachedPlaintext = cachedPlaintext
        self.onSaved = onSaved

        let selectableBots = session.home.agents.filter { !$0.isGroup }
        let initialScope: VaultSecretScope = existing?.scope ?? (
            !(initialAgentId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true) ? .agent : .global
        )
        let fallbackAgent = existing?.agentId
            ?? initialAgentId?.trimmingCharacters(in: .whitespacesAndNewlines)
            ?? selectableBots.first?.id
            ?? ""

        _name = State(initialValue: existing?.name ?? "")
        _scope = State(initialValue: initialScope)
        _targetAgentId = State(initialValue: fallbackAgent)
        _envVarName = State(initialValue: existing?.envVarName ?? "")
        _description = State(initialValue: existing?.description ?? "")
    }

    private var selectableBots: [AgentSummary] {
        session.home.agents.filter { !$0.isGroup }
    }

    private var scopeOptions: [RokBotSegmentedTabOption<VaultSecretScope>] {
        [
            RokBotSegmentedTabOption(value: .global, label: L10n.t("全局", "Global")),
            RokBotSegmentedTabOption(value: .agent, label: L10n.t("指定 Bot", "Agent")),
        ]
    }

    private var canSave: Bool {
        guard !saving else { return false }
        guard !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        if existing == nil && value.isEmpty { return false }
        if scope == .agent && targetAgentId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return false }
        return true
    }

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if let errorMessage {
                        Text(errorMessage)
                            .font(.system(size: 12.5))
                            .foregroundStyle(p.danger)
                            .padding(12)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(p.danger.opacity(scheme == .dark ? 0.18 : 0.09))
                            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    }

                    // Name
                    fieldBlock(title: L10n.t("名称 *", "Name *"), palette: p) {
                        TextField(L10n.t("如 GitHub Token", "e.g. GitHub Token"), text: $name)
                            .font(.system(size: 15))
                            .foregroundStyle(p.textPrimary)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                    }

                    // Secret value
                    VStack(alignment: .leading, spacing: 6) {
                        HStack {
                            Text(
                                existing == nil
                                    ? L10n.t("密钥值 *", "Secret Value *")
                                    : L10n.t("新密钥值（留空保持不变）", "New Value (leave blank to keep)")
                            )
                            .font(.system(size: 12.5, weight: .medium))
                            .foregroundStyle(p.textSecondary)

                            Spacer()

                            if existing != nil {
                                Button {
                                    loadCurrentValue()
                                } label: {
                                    HStack(spacing: 4) {
                                        if loadingCurrentValue {
                                            ProgressView()
                                                .controlSize(.mini)
                                                .tint(p.textPrimary)
                                        }
                                        Text(
                                            loadingCurrentValue
                                                ? L10n.t("载入中…", "Loading…")
                                                : L10n.t("载入当前值", "Load current value")
                                        )
                                        .font(.system(size: 12, weight: .medium))
                                        .foregroundStyle(p.textPrimary)
                                    }
                                }
                                .buttonStyle(.plain)
                                .disabled(loadingCurrentValue)
                            }
                        }

                        HStack(spacing: 8) {
                            Group {
                                if showValue {
                                    TextField(
                                        existing == nil
                                            ? L10n.t("服务端加密存储", "Encrypted at rest")
                                            : L10n.t("留空则保留原密钥值", "Leave blank to keep current value"),
                                        text: $value
                                    )
                                } else {
                                    SecureField(
                                        existing == nil
                                            ? L10n.t("服务端加密存储", "Encrypted at rest")
                                            : L10n.t("留空则保留原密钥值", "Leave blank to keep current value"),
                                        text: $value
                                    )
                                }
                            }
                            .font(.system(size: 14, design: .monospaced))
                            .foregroundStyle(p.textPrimary)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()

                            Button {
                                showValue.toggle()
                            } label: {
                                Image(systemName: showValue ? "eye.slash" : "eye")
                                    .font(.system(size: 14.5))
                                    .foregroundStyle(p.textSecondary)
                                    .frame(width: 28, height: 28)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(showValue ? L10n.t("隐藏密钥值", "Hide value") : L10n.t("显示密钥值", "Show value"))
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .background(p.bgCard)
                        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .stroke(p.border, lineWidth: 0.8)
                        )
                    }

                    // Scope
                    VStack(alignment: .leading, spacing: 6) {
                        Text(L10n.t("作用域", "Scope"))
                            .font(.system(size: 12.5, weight: .medium))
                            .foregroundStyle(p.textSecondary)
                        RokBotSegmentedTabs(options: scopeOptions, selection: $scope, isCompact: true)
                    }

                    // Bot Picker (when scope == .agent)
                    if scope == .agent {
                        fieldBlock(title: L10n.t("指定 Bot *", "Target Bot *"), palette: p) {
                            if !selectableBots.isEmpty {
                                Picker(L10n.t("选择 Bot", "Select Bot"), selection: $targetAgentId) {
                                    ForEach(selectableBots) { bot in
                                        Text(bot.name).tag(bot.id)
                                    }
                                    if !targetAgentId.isEmpty && !selectableBots.contains(where: { $0.id == targetAgentId }) {
                                        Text(targetAgentId).tag(targetAgentId)
                                    }
                                }
                                .pickerStyle(.menu)
                                .tint(p.textPrimary)
                                .frame(maxWidth: .infinity, alignment: .leading)
                            } else {
                                TextField("Bot ID", text: $targetAgentId)
                                    .font(.system(size: 14, design: .monospaced))
                                    .foregroundStyle(p.textPrimary)
                                    .textInputAutocapitalization(.never)
                                    .autocorrectionDisabled()
                            }
                        }
                    }

                    // Env var name
                    fieldBlock(title: L10n.t("环境变量名（可选）", "Env Var Name (optional)"), palette: p) {
                        TextField("OPENAI_API_KEY", text: $envVarName)
                            .font(.system(size: 14, design: .monospaced))
                            .foregroundStyle(p.textPrimary)
                            .textInputAutocapitalization(.characters)
                            .autocorrectionDisabled()
                    }

                    // Description
                    fieldBlock(title: L10n.t("备注说明（可选）", "Description (optional)"), palette: p) {
                        TextField(L10n.t("用途备注", "Usage note"), text: $description)
                            .font(.system(size: 15))
                            .foregroundStyle(p.textPrimary)
                    }
                }
                .padding(16)
            }
            .background(p.bgSidebar.ignoresSafeArea())
            .navigationTitle(existing == nil ? L10n.t("新增密钥", "New Secret") : L10n.t("编辑密钥", "Edit Secret"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.t("取消", "Cancel")) {
                        dismiss()
                    }
                    .disabled(saving)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(saving ? L10n.t("保存中…", "Saving…") : (existing == nil ? L10n.t("保存", "Save") : L10n.t("保存修改", "Save"))) {
                        Task { await save() }
                    }
                    .fontWeight(.semibold)
                    .disabled(!canSave)
                }
            }
            .onChange(of: scope) { _, nextScope in
                if nextScope == .agent && targetAgentId.isEmpty {
                    targetAgentId = selectableBots.first?.id ?? ""
                }
            }
        }
    }

    @ViewBuilder
    private func fieldBlock<Content: View>(
        title: String,
        palette p: RokBotPalette,
        @ViewBuilder content: () -> Content
    ) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title)
                .font(.system(size: 12.5, weight: .medium))
                .foregroundStyle(p.textSecondary)
            content()
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(p.bgCard)
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .stroke(p.border, lineWidth: 0.8)
                )
        }
    }

    private func loadCurrentValue() {
        guard let existing, !loadingCurrentValue else { return }
        if let cachedPlaintext {
            value = cachedPlaintext
            showValue = true
            return
        }
        loadingCurrentValue = true
        errorMessage = nil
        Task {
            do {
                let res = try await session.http.revealVaultSecret(id: existing.id)
                value = res.value
                showValue = true
            } catch {
                errorMessage = error.localizedDescription
            }
            loadingCurrentValue = false
        }
    }

    private func save() async {
        guard canSave else { return }
        saving = true
        errorMessage = nil
        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedEnv = envVarName.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedDesc = description.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedAgent = targetAgentId.trimmingCharacters(in: .whitespacesAndNewlines)
        do {
            let saved: VaultSecretItem
            if let existing {
                saved = try await session.http.updateVaultSecret(
                    id: existing.id,
                    name: trimmedName,
                    value: value.isEmpty ? nil : value,
                    scope: scope,
                    agentId: scope == .agent ? trimmedAgent : nil,
                    clearAgentId: scope == .global,
                    envVarName: trimmedEnv.isEmpty ? nil : trimmedEnv,
                    clearEnvVarName: trimmedEnv.isEmpty,
                    description: trimmedDesc
                )
            } else {
                saved = try await session.http.createVaultSecret(
                    name: trimmedName,
                    value: value,
                    scope: scope,
                    agentId: scope == .agent ? trimmedAgent : nil,
                    envVarName: trimmedEnv.isEmpty ? nil : trimmedEnv,
                    description: trimmedDesc
                )
            }
            RokBotHaptics.confirm()
            onSaved(saved)
            dismiss()
        } catch {
            RokBotHaptics.reject()
            errorMessage = error.localizedDescription
        }
        saving = false
    }
}
