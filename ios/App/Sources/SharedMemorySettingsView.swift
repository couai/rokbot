import RokBotCore
import SwiftUI

/// Native Shared Long-Term Memory settings view (`/local/memory*`).
struct SharedMemorySettingsView: View {
    let session: AppSessionViewModel

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme

    enum MemoryTab: String, Hashable {
        case active
        case archive
    }

    @State private var tab: MemoryTab = .active
    @State private var doc = BotMemoryDocument()
    @State private var draftContent = ""
    @State private var loading = true
    @State private var saving = false
    @State private var dreaming = false
    @State private var addingItem = false
    @State private var newItemCategory = "profile"
    @State private var newItemContent = ""
    @State private var errorMessage: String? = nil
    @State private var toastMessage: String? = nil
    @State private var pendingDelete: BotMemoryItem? = nil

    private var tabOptions: [RokBotSegmentedTabOption<MemoryTab>] {
        let activeCount = doc.items.filter { $0.status == "active" }.count
        let archiveCount = doc.items.filter { $0.status != "active" }.count
        return [
            RokBotSegmentedTabOption(value: .active, label: L10n.t("活跃 (\(activeCount))", "Active (\(activeCount))")),
            RokBotSegmentedTabOption(value: .archive, label: L10n.t("归档 (\(archiveCount))", "Archive (\(archiveCount))")),
        ]
    }

    private var filteredItems: [BotMemoryItem] {
        switch tab {
        case .active:
            return doc.items.filter { $0.status == "active" }
        case .archive:
            return doc.items.filter { $0.status != "active" }
        }
    }

    private let categories: [(String, String, String)] = [
        ("profile", "画像", "Profile"),
        ("preference", "偏好", "Preference"),
        ("feedback", "纠偏", "Feedback"),
        ("project", "项目", "Project"),
        ("fact", "事实", "Fact"),
        ("reference", "参考", "Reference"),
    ]

    private func categoryLabel(_ raw: String) -> String {
        if let found = categories.first(where: { $0.0 == raw }) {
            return L10n.t(found.1, found.2)
        }
        return raw
    }

    var body: some View {
        let _ = session.language
        let p = RokBotPalette.forScheme(scheme)
        VStack(spacing: 0) {
            // Header
            HStack(spacing: 12) {
                CircleIconButton(
                    systemName: "chevron.left",
                    accessibilityLabel: L10n.t("返回", "Back")
                ) {
                    dismiss()
                }
                VStack(alignment: .leading, spacing: 1) {
                    Text(L10n.t("共享长期记忆", "Shared Memory"))
                        .font(.system(size: RokBotType.headerTitleSize, weight: RokBotType.headerTitleWeight))
                        .foregroundStyle(p.textPrimary)
                    Text(L10n.t("跨 Bot 共享的用户画像与自动提炼事实", "Cross-Bot user profile & extracted facts"))
                        .font(.system(size: 11.5))
                        .foregroundStyle(p.textMuted)
                        .lineLimit(1)
                }
                Spacer()
                CircleIconButton(
                    systemName: dreaming ? "hourglass" : "sparkles",
                    accessibilityLabel: L10n.t("立即整理 (Auto Dream)", "Run Auto Dream")
                ) {
                    guard !dreaming else { return }
                    Task { await runDream() }
                }
                CircleIconButton(
                    systemName: "arrow.clockwise",
                    accessibilityLabel: L10n.t("刷新", "Refresh")
                ) {
                    Task { await load() }
                }
            }
            .padding(.horizontal, RokBotPad.headerHorizontal)
            .padding(.vertical, RokBotPad.headerVertical)

            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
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
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .background(p.bgSurface2)
                        .clipShape(RoundedRectangle(cornerRadius: 10))
                    }

                    if let errorMessage {
                        HStack(spacing: 8) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .font(.system(size: 13))
                                .foregroundStyle(p.danger)
                            Text(errorMessage)
                                .font(.system(size: 12.5))
                                .foregroundStyle(p.danger)
                            Spacer()
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .background(p.danger.opacity(0.1))
                        .clipShape(RoundedRectangle(cornerRadius: 10))
                    }

                    // Status pill
                    HStack(spacing: 8) {
                        Label(
                            doc.learnEnabled
                                ? L10n.t("自动提炼: 开", "Auto-extract: On")
                                : L10n.t("显式管理模式", "Explicit-first"),
                            systemImage: "brain.head.profile"
                        )
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(p.textSecondary)

                        Spacer()

                        if let used = doc.usedChars, let budget = doc.budgetChars, budget > 0 {
                            Text("\(used)/\(budget)")
                                .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                                .foregroundStyle((doc.usagePct ?? 0) >= 85 ? p.warning : p.textMuted)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 3)
                                .background(p.bgSurface2)
                                .clipShape(Capsule())
                        }

                        if let ext = doc.externalProviderKind, !ext.isEmpty, ext != "none" {
                            Text(doc.externalProviderLabel ?? ext.uppercased())
                                .font(.system(size: 10.5, weight: .semibold))
                                .foregroundStyle(p.textPrimary)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3)
                                .background(p.bgSurface2)
                                .clipShape(Capsule())
                        } else {
                            Text(L10n.t("核心记忆", "Core"))
                                .font(.system(size: 10.5, weight: .medium))
                                .foregroundStyle(p.textMuted)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3)
                                .background(p.bgSurface2)
                                .clipShape(Capsule())
                        }
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 9)
                    .background(p.bgCard)
                    .overlay(RoundedRectangle(cornerRadius: 12).stroke(p.border, lineWidth: 1))
                    .clipShape(RoundedRectangle(cornerRadius: 12))

                    // Manual Profile Markdown editor
                    VStack(alignment: .leading, spacing: 8) {
                        HStack {
                            Text(L10n.t("手动画像文档 (Markdown)", "Manual Profile (Markdown)"))
                                .font(.system(size: 13.5, weight: .semibold))
                                .foregroundStyle(p.textPrimary)
                            Spacer()
                            Button {
                                Task { await saveProfile() }
                            } label: {
                                Text(saving ? L10n.t("保存中…", "Saving…") : L10n.t("保存", "Save"))
                                    .font(.system(size: 12.5, weight: .semibold))
                                    .foregroundStyle(p.accentText)
                                    .padding(.horizontal, 12)
                                    .padding(.vertical, 6)
                                    .background(p.accent)
                                    .clipShape(Capsule())
                            }
                            .disabled(saving || loading || draftContent == doc.content)
                            .opacity((saving || loading || draftContent == doc.content) ? 0.5 : 1)
                        }

                        TextEditor(text: $draftContent)
                            .font(.system(size: 13.5, design: .monospaced))
                            .foregroundStyle(p.textPrimary)
                            .scrollContentBackground(.hidden)
                            .frame(minHeight: 120)
                            .padding(8)
                            .background(p.bgPaper)
                            .overlay(RoundedRectangle(cornerRadius: 10).stroke(p.border, lineWidth: 1))
                            .clipShape(RoundedRectangle(cornerRadius: 10))
                    }
                    .padding(12)
                    .background(p.bgCard)
                    .overlay(RoundedRectangle(cornerRadius: 14).stroke(p.border, lineWidth: 1))
                    .clipShape(RoundedRectangle(cornerRadius: 14))

                    // Structured items section
                    HStack {
                        Text(L10n.t("结构化记忆条目", "Structured Memories"))
                            .font(.system(size: 13.5, weight: .semibold))
                            .foregroundStyle(p.textPrimary)
                        Spacer()
                        Button {
                            withAnimation(.easeInOut(duration: 0.18)) {
                                addingItem.toggle()
                            }
                        } label: {
                            Label(
                                addingItem ? L10n.t("取消", "Cancel") : L10n.t("新增", "Add"),
                                systemImage: addingItem ? "xmark" : "plus"
                            )
                            .font(.system(size: 12.5, weight: .medium))
                            .foregroundStyle(p.textPrimary)
                        }
                    }

                    if addingItem {
                        VStack(alignment: .leading, spacing: 10) {
                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(spacing: 6) {
                                    ForEach(categories, id: \.0) { cat in
                                        let active = newItemCategory == cat.0
                                        Button {
                                            newItemCategory = cat.0
                                        } label: {
                                            Text(L10n.t(cat.1, cat.2))
                                                .font(.system(size: 12, weight: active ? .semibold : .medium))
                                                .foregroundStyle(active ? p.accentText : p.textSecondary)
                                                .padding(.horizontal, 10)
                                                .padding(.vertical, 5)
                                                .background(active ? p.accent : p.bgSurface2)
                                                .clipShape(Capsule())
                                        }
                                    }
                                }
                            }
                            TextField(
                                L10n.t("例如：我偏好简洁直接的中文回复", "e.g. Prefer concise direct replies"),
                                text: $newItemContent,
                                axis: .vertical
                            )
                            .lineLimit(2...4)
                            .font(.system(size: 13.5))
                            .foregroundStyle(p.textPrimary)
                            .padding(10)
                            .background(p.bgPaper)
                            .overlay(RoundedRectangle(cornerRadius: 10).stroke(p.border, lineWidth: 1))
                            .clipShape(RoundedRectangle(cornerRadius: 10))

                            HStack {
                                Spacer()
                                Button {
                                    Task { await addItem() }
                                } label: {
                                    Text(L10n.t("添加记忆", "Add Memory"))
                                        .font(.system(size: 12.5, weight: .semibold))
                                        .foregroundStyle(p.accentText)
                                        .padding(.horizontal, 14)
                                        .padding(.vertical, 7)
                                        .background(p.accent)
                                        .clipShape(Capsule())
                                }
                                .disabled(newItemContent.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                            }
                        }
                        .padding(12)
                        .background(p.bgCard)
                        .overlay(RoundedRectangle(cornerRadius: 14).stroke(p.border, lineWidth: 1))
                        .clipShape(RoundedRectangle(cornerRadius: 14))
                    }

                    RokBotSegmentedTabs(options: tabOptions, selection: $tab, isCompact: true)

                    if loading {
                        HStack {
                            Spacer()
                            ProgressView()
                                .padding(.vertical, 24)
                            Spacer()
                        }
                    } else if filteredItems.isEmpty {
                        Text(
                            tab == .active
                                ? L10n.t("暂无活跃记忆条目。可手动新增，或让 AI 通过 ManageMemory 维护。", "No active memory items yet. Add one manually or via chat.")
                                : L10n.t("暂无归档或已替代的记忆条目。", "No archived or superseded items.")
                        )
                        .font(.system(size: 13))
                        .foregroundStyle(p.textMuted)
                        .frame(maxWidth: .infinity, alignment: .center)
                        .padding(.vertical, 24)
                    } else {
                        VStack(spacing: 10) {
                            ForEach(filteredItems) { item in
                                memoryItemCard(item, palette: p)
                            }
                        }
                    }
                }
                .padding(.horizontal, 16)
                .padding(.bottom, 28)
            }
        }
        .background(p.bgPaper.ignoresSafeArea())
        .navigationBarHidden(true)
        .task {
            await load()
        }
        .confirmationDialog(
            L10n.t("删除此记忆条目？", "Delete this memory item?"),
            isPresented: Binding(
                get: { pendingDelete != nil },
                set: { if !$0 { pendingDelete = nil } }
            ),
            titleVisibility: .visible
        ) {
            Button(L10n.t("删除", "Delete"), role: .destructive) {
                if let target = pendingDelete {
                    pendingDelete = nil
                    Task { await deleteItem(target) }
                }
            }
            Button(L10n.t("取消", "Cancel"), role: .cancel) {
                pendingDelete = nil
            }
        }
    }

    @ViewBuilder
    private func memoryItemCard(_ item: BotMemoryItem, palette p: RokBotPalette) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Text(categoryLabel(item.category))
                    .font(.system(size: 10.5, weight: .semibold))
                    .foregroundStyle(p.textPrimary)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2.5)
                    .background(p.bgSurface2)
                    .clipShape(Capsule())

                Text("\(Int((item.confidence * 100).rounded()))%")
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(p.textMuted)

                if item.evidenceCount > 1 {
                    Text("×\(item.evidenceCount)")
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundStyle(p.textMuted)
                }

                if item.pinned {
                    Image(systemName: "pin.fill")
                        .font(.system(size: 10))
                        .foregroundStyle(p.textPrimary)
                }

                if item.status == "superseded" {
                    Text(L10n.t("已替代", "Superseded"))
                        .font(.system(size: 10, weight: .medium))
                        .foregroundStyle(p.textMuted)
                }

                Spacer()

                Button {
                    Task { await togglePin(item) }
                } label: {
                    Image(systemName: item.pinned ? "pin.slash" : "pin")
                        .font(.system(size: 12.5))
                        .foregroundStyle(p.textSecondary)
                        .padding(5)
                }

                Button {
                    Task { await toggleArchive(item) }
                } label: {
                    Image(systemName: item.status == "active" ? "archivebox" : "arrow.uturn.backward")
                        .font(.system(size: 12.5))
                        .foregroundStyle(p.textSecondary)
                        .padding(5)
                }

                Button {
                    pendingDelete = item
                } label: {
                    Image(systemName: "trash")
                        .font(.system(size: 12.5))
                        .foregroundStyle(p.danger)
                        .padding(5)
                }
            }

            Text(item.content)
                .font(.system(size: 13.5))
                .foregroundStyle(p.textPrimary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(12)
        .background(p.bgCard)
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(p.border, lineWidth: 1))
        .clipShape(RoundedRectangle(cornerRadius: 12))
    }

    private func showToast(_ msg: String) {
        toastMessage = msg
        Task {
            try? await Task.sleep(nanoseconds: 2_500_000_000)
            if toastMessage == msg {
                toastMessage = nil
            }
        }
    }

    private func load() async {
        loading = true
        errorMessage = nil
        do {
            let loaded = try await session.http.getUserMemory()
            doc = loaded
            draftContent = loaded.content
        } catch {
            errorMessage = error.localizedDescription
        }
        loading = false
    }

    private func saveProfile() async {
        saving = true
        errorMessage = nil
        do {
            let updated = try await session.http.putUserMemory(content: draftContent)
            doc = updated
            draftContent = updated.content
            RokBotHaptics.lightClick()
            showToast(L10n.t("共享记忆文档已保存", "Shared memory saved"))
        } catch {
            errorMessage = error.localizedDescription
        }
        saving = false
    }

    private func addItem() async {
        let trimmed = newItemContent.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        errorMessage = nil
        do {
            let created = try await session.http.createMemoryItem(
                scope: "user",
                category: newItemCategory,
                content: trimmed
            )
            doc.items.insert(created, at: 0)
            newItemContent = ""
            addingItem = false
            RokBotHaptics.lightClick()
            showToast(L10n.t("已添加记忆条目", "Memory item added"))
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func togglePin(_ item: BotMemoryItem) async {
        errorMessage = nil
        do {
            let updated = try await session.http.updateMemoryItem(id: item.id, pinned: !item.pinned)
            if let idx = doc.items.firstIndex(where: { $0.id == item.id }) {
                doc.items[idx] = updated
            }
            RokBotHaptics.lightClick()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func toggleArchive(_ item: BotMemoryItem) async {
        let nextStatus = item.status == "active" ? "archived" : "active"
        errorMessage = nil
        do {
            let updated = try await session.http.updateMemoryItem(id: item.id, status: nextStatus)
            if let idx = doc.items.firstIndex(where: { $0.id == item.id }) {
                doc.items[idx] = updated
            }
            RokBotHaptics.lightClick()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func deleteItem(_ item: BotMemoryItem) async {
        errorMessage = nil
        do {
            try await session.http.deleteMemoryItem(id: item.id)
            doc.items.removeAll { $0.id == item.id }
            RokBotHaptics.lightClick()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func runDream() async {
        dreaming = true
        errorMessage = nil
        do {
            let res = try await session.http.runMemoryDream()
            await load()
            RokBotHaptics.lightClick()
            showToast(
                L10n.t(
                    "Auto Dream 完成：合并 \(res.merged)，替代 \(res.superseded)，归档 \(res.archived)",
                    "Auto Dream done: \(res.merged) merged, \(res.superseded) superseded, \(res.archived) archived"
                )
            )
        } catch {
            errorMessage = error.localizedDescription
        }
        dreaming = false
    }
}
