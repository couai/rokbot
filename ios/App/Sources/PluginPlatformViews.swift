import RokBotCore
import SwiftUI
import UIKit
import WebKit

// MARK: - Helpers

enum PluginVisualHelper {
    static func sfSymbol(for icon: String?) -> String {
        switch (icon ?? "").lowercased() {
        case "palette": return "paintpalette.fill"
        case "sparkles": return "sparkles"
        case "wand": return "wand.and.stars"
        case "chart": return "chart.bar.xaxis"
        case "languages", "translate": return "character.book.closed.fill"
        case "download": return "arrow.down.doc.fill"
        case "webhook": return "bolt.fill"
        case "monitor": return "desktopcomputer"
        case "terminal", "code": return "chevron.left.forwardslash.chevron.right"
        case "bot": return "cpu"
        default: return "puzzlepiece.extension.fill"
        }
    }

    static func gradientColors(for pluginId: String, icon: String? = nil) -> [Color] {
        switch pluginId.lowercased() {
        case "coding-workbench", "coding-agents":
            return [Color(rokHex: "#1E293B"), Color(rokHex: "#0F172A")]
        case "markdown-exporter", "markdown-export":
            return [Color(rokHex: "#0EA5E9"), Color(rokHex: "#2563EB")]
        case "webhook-automator", "webhook":
            return [Color(rokHex: "#F59E0B"), Color(rokHex: "#EA580C")]
        case "agy-remote", "antigravity-remote":
            return [Color(rokHex: "#10B981"), Color(rokHex: "#4F46E5")]
        default:
            switch (icon ?? "").lowercased() {
            case "terminal", "code": return [Color(rokHex: "#1E293B"), Color(rokHex: "#0F172A")]
            case "download": return [Color(rokHex: "#0EA5E9"), Color(rokHex: "#2563EB")]
            case "webhook": return [Color(rokHex: "#F59E0B"), Color(rokHex: "#EA580C")]
            case "monitor": return [Color(rokHex: "#10B981"), Color(rokHex: "#0D9488")]
            default: return [Color(rokHex: "#6366F1"), Color(rokHex: "#4338CA")]
            }
        }
    }

    static func badgeSymbol(for pluginId: String, icon: String?) -> String {
        switch pluginId.lowercased() {
        case "coding-workbench", "coding-agents": return "terminal"
        case "markdown-exporter", "markdown-export": return "arrow.down.doc.fill"
        case "webhook-automator", "webhook": return "bolt.fill"
        case "agy-remote", "antigravity-remote": return "sparkles"
        default: return sfSymbol(for: icon)
        }
    }

    @MainActor
    static func accentColor(session: AppSessionViewModel, fallback: Color) -> Color {
        if let hex = session.pluginAccentHex, !hex.isEmpty {
            return Color(rokHex: hex)
        }
        return fallback
    }
}

private struct PluginPresentedWidget: Identifiable {
    let id = UUID().uuidString
    let pluginId: String
    let title: String
    let widget: PluginWidgetPayload
}

struct PluginPresentedWebPanel: Identifiable {
    let id = UUID().uuidString
    let title: String
    let url: URL
    let pairedOrigins: [URL]

    init(title: String, url: URL, pairedOrigins: [URL] = []) {
        self.title = title
        self.url = url
        self.pairedOrigins = pairedOrigins
    }
}

// MARK: - Declarative Native Plugin Slot Renderer

struct PluginSlotRenderer: View {
    let slot: String
    var agentId: String? = nil
    @Bindable var session: AppSessionViewModel
    var compact: Bool = false
    var onInsertText: ((String) -> Void)? = nil

    @Environment(\.colorScheme) private var scheme
    @State private var busyKey: String? = nil
    @State private var presentedWidget: PluginPresentedWidget? = nil
    @State private var presentedWebPanel: PluginPresentedWebPanel? = nil

    private var items: [PluginRuntimeSlotItem] {
        session.pluginRuntime?.slots[slot] ?? []
    }

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        let accent = PluginVisualHelper.accentColor(session: session, fallback: p.accent)

        if !items.isEmpty {
            Group {
                switch slot {
                case PluginSlotLocation.chatHeaderActions:
                    HStack(spacing: 6) {
                        ForEach(items) { item in
                            headerActionButton(item, palette: p, accent: accent)
                        }
                    }

                case PluginSlotLocation.chatComposerActions:
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(items) { item in
                                composerActionChip(item, palette: p, accent: accent)
                            }
                        }
                        .padding(.horizontal, 14)
                    }

                case PluginSlotLocation.chatBanner:
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(items) { item in
                                bannerItemView(item, palette: p, accent: accent)
                            }
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(p.bgCard)
                    .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                            .stroke(p.border, lineWidth: RokBotSize.border)
                    )
                    .shadow(color: p.shadowAmbient, radius: 6, y: 2)
                    .padding(.horizontal, 14)

                default:
                    VStack(alignment: .leading, spacing: 10) {
                        ForEach(items) { item in
                            defaultSlotCard(item, palette: p, accent: accent)
                        }
                    }
                }
            }
            .sheet(item: $presentedWidget) { modal in
                PluginActionResultSheet(
                    title: modal.title,
                    widget: modal.widget,
                    accent: accent,
                    onTriggerAction: { actionId, payload in
                        await triggerAction(
                            pluginId: modal.pluginId,
                            slotDefId: nil,
                            actionId: actionId,
                            payload: payload
                        )
                    },
                    onInsertText: onInsertText,
                    onCopyToast: {
                        session.showToast(L10n.t("已复制到剪贴板", "Copied to clipboard"))
                    }
                )
            }
            .sheet(item: $presentedWebPanel) { panel in
                PluginSandboxedPanelSheet(title: panel.title, url: panel.url, pairedOrigins: panel.pairedOrigins)
            }
        }
    }

    @ViewBuilder
    private func headerActionButton(_ item: PluginRuntimeSlotItem, palette p: RokBotPalette, accent: Color) -> some View {
        let busy = busyKey == item.id
        Button {
            Task {
                await triggerAction(
                    pluginId: item.pluginId,
                    slotDefId: item.slotDefId,
                    actionId: item.actionId,
                    payload: nil
                )
            }
        } label: {
            HStack(spacing: 4) {
                if busy {
                    ProgressView().scaleEffect(0.65)
                } else {
                    Image(systemName: PluginVisualHelper.sfSymbol(for: item.icon))
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(accent)
                }
                if !compact {
                    Text(item.title.localized)
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(p.textPrimary)
                        .lineLimit(1)
                }
            }
            .frame(minWidth: compact ? RokBotSize.circleButton : nil, minHeight: RokBotSize.circleButton, maxHeight: RokBotSize.circleButton)
            .padding(.horizontal, compact ? 0 : 10)
            .background(p.isDark ? Color(rokHex: "#1F1F1F").opacity(0.94) : Color.white.opacity(0.95))
            .clipShape(Capsule())
            .overlay(Capsule().stroke(p.borderSubtle, lineWidth: RokBotSize.border))
            .shadow(color: p.shadowAmbient, radius: 6, y: 2)
        }
        .buttonStyle(.plain)
        .disabled(busy)
        .accessibilityLabel(item.title.localized)
    }

    @ViewBuilder
    private func composerActionChip(_ item: PluginRuntimeSlotItem, palette p: RokBotPalette, accent: Color) -> some View {
        let busy = busyKey == item.id
        Button {
            Task {
                await triggerAction(
                    pluginId: item.pluginId,
                    slotDefId: item.slotDefId,
                    actionId: item.actionId,
                    payload: nil
                )
            }
        } label: {
            HStack(spacing: 5) {
                if busy {
                    ProgressView().scaleEffect(0.65)
                } else {
                    Image(systemName: PluginVisualHelper.sfSymbol(for: item.icon))
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(accent)
                }
                Text(item.title.localized)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(p.textPrimary)
                    .lineLimit(1)
            }
            .padding(.horizontal, 11)
            .frame(height: 30)
            .background(p.bgCard)
            .clipShape(Capsule())
            .overlay(Capsule().stroke(p.border, lineWidth: 1))
        }
        .buttonStyle(.plain)
        .disabled(busy)
    }

    @ViewBuilder
    private func bannerItemView(_ item: PluginRuntimeSlotItem, palette p: RokBotPalette, accent: Color) -> some View {
        if item.kind == "widget", let widget = item.widget {
            PluginWidgetCard(
                title: item.title.localized,
                pluginName: item.pluginName.localized,
                icon: item.icon,
                widget: widget,
                accent: accent,
                onTriggerAction: { actionId, payload in
                    await triggerAction(
                        pluginId: item.pluginId,
                        slotDefId: item.slotDefId,
                        actionId: actionId,
                        payload: payload
                    )
                },
                onInsertText: onInsertText,
                onCopyToast: { session.showToast(L10n.t("已复制", "Copied")) }
            )
            .frame(minWidth: 260)
        } else {
            let busy = busyKey == item.id
            Button {
                guard let actionId = item.actionId else { return }
                Task {
                    await triggerAction(
                        pluginId: item.pluginId,
                        slotDefId: item.slotDefId,
                        actionId: actionId,
                        payload: nil
                    )
                }
            } label: {
                HStack(spacing: 6) {
                    if busy {
                        ProgressView().scaleEffect(0.65)
                    } else {
                        Image(systemName: PluginVisualHelper.sfSymbol(for: item.icon))
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(accent)
                    }
                    Text(item.title.localized)
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(p.textPrimary)
                    if let badge = item.badgeText {
                        Text(badge.localized)
                            .font(.system(size: 11, weight: .bold))
                            .foregroundStyle(accent)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(accent.opacity(0.14))
                            .clipShape(Capsule())
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(p.bgSurface2)
                .clipShape(Capsule())
                .overlay(Capsule().stroke(accent.opacity(0.35), lineWidth: 1))
            }
            .buttonStyle(.plain)
            .disabled(busy)
        }
    }

    @ViewBuilder
    private func defaultSlotCard(_ item: PluginRuntimeSlotItem, palette p: RokBotPalette, accent: Color) -> some View {
        if item.kind == "widget", let widget = item.widget {
            PluginWidgetCard(
                title: item.title.localized,
                pluginName: item.pluginName.localized,
                icon: item.icon,
                widget: widget,
                accent: accent,
                onTriggerAction: { actionId, payload in
                    await triggerAction(
                        pluginId: item.pluginId,
                        slotDefId: item.slotDefId,
                        actionId: actionId,
                        payload: payload
                    )
                },
                onInsertText: onInsertText,
                onCopyToast: { session.showToast(L10n.t("已复制", "Copied")) }
            )
        } else {
            Button {
                guard let actionId = item.actionId else { return }
                Task {
                    await triggerAction(
                        pluginId: item.pluginId,
                        slotDefId: item.slotDefId,
                        actionId: actionId,
                        payload: nil
                    )
                }
            } label: {
                HStack(spacing: 10) {
                    Image(systemName: PluginVisualHelper.sfSymbol(for: item.icon))
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(accent)
                    Text(item.title.localized)
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(p.textPrimary)
                    Spacer()
                    if let badge = item.badgeText {
                        Text(badge.localized)
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(accent)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(accent.opacity(0.12))
                            .clipShape(Capsule())
                    }
                    ChevronGlyph()
                }
                .padding(14)
                .background(p.bgCard)
                .clipShape(RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous).stroke(p.border, lineWidth: RokBotSize.border))
            }
            .buttonStyle(.plain)
        }
    }

    private func triggerAction(
        pluginId: String,
        slotDefId: String?,
        actionId: String?,
        payload: [String: JSONValue]?
    ) async {
        let key = "\(pluginId):\(slotDefId ?? actionId ?? "")"
        busyKey = key
        defer { busyKey = nil }
        RokBotHaptics.tick()
        do {
            let res = try await session.executePluginAction(
                pluginId: pluginId,
                actionId: actionId,
                slotId: slotDefId,
                agentId: agentId,
                payload: payload
            )
            if let insert = res.insertText, !insert.isEmpty {
                onInsertText?(insert)
            }
            if let widget = res.widget {
                presentedWidget = PluginPresentedWidget(
                    pluginId: pluginId,
                    title: widgetTitle(widget) ?? pluginId,
                    widget: widget
                )
            }
            if let panelUrlStr = res.openPanelUrl, !panelUrlStr.isEmpty {
                let pairedOrigins = await session.http.currentPairedOrigins()
                let baseURL = await session.http.currentBaseURL()
                if let ticketInfo = try? await session.http.issuePluginUiTicket(pluginId: pluginId),
                   let fullUrl = RokBotHTTPClient.resolvePairedHostURL(ticketInfo.url, pairedOrigins: pairedOrigins, relativeTo: baseURL) {
                    presentedWebPanel = PluginPresentedWebPanel(title: pluginId, url: fullUrl, pairedOrigins: pairedOrigins)
                } else if let fullUrl = RokBotHTTPClient.resolvePairedHostURL(panelUrlStr, pairedOrigins: pairedOrigins, relativeTo: baseURL) {
                    presentedWebPanel = PluginPresentedWebPanel(title: pluginId, url: fullUrl, pairedOrigins: pairedOrigins)
                } else {
                    session.showToast(L10n.t("插件面板地址未通过安全校验", "Plugin panel URL blocked by origin policy"))
                }
            }
        } catch {
            RokBotHaptics.reject()
            session.showToast(error.localizedDescription)
        }
    }

    private func widgetTitle(_ widget: PluginWidgetPayload) -> String? {
        switch widget {
        case .statGrid(let t, _): return t?.localized
        case .kvList(let t, _): return t?.localized
        case .progress(let l, _, _, _, _): return l.localized
        case .tabs: return L10n.t("插件视图", "Plugin View")
        case .markdown(let t, _): return t?.localized
        case .form(let t, _, _, _): return t?.localized
        case .buttonRow(let t, _): return t?.localized
        }
    }
}

// MARK: - Declarative Widget Card & Body

struct PluginWidgetCard: View {
    let title: String
    let pluginName: String
    let icon: String?
    let widget: PluginWidgetPayload
    let accent: Color
    let onTriggerAction: (String, [String: JSONValue]?) async -> Void
    var onInsertText: ((String) -> Void)? = nil
    var onCopyToast: (() -> Void)? = nil

    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: PluginVisualHelper.sfSymbol(for: icon))
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(accent)
                Text(title)
                    .font(.system(size: 13.5, weight: .bold))
                    .foregroundStyle(p.textPrimary)
                Spacer()
                Text(pluginName)
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(p.textMuted)
            }

            PluginWidgetView(
                widget: widget,
                accent: accent,
                onTriggerAction: onTriggerAction,
                onInsertText: onInsertText,
                onCopyToast: onCopyToast
            )
        }
        .padding(14)
        .background(p.bgCard)
        .clipShape(RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous)
                .stroke(p.border, lineWidth: RokBotSize.border)
        )
    }
}

struct PluginWidgetView: View {
    let widget: PluginWidgetPayload
    let accent: Color
    let onTriggerAction: (String, [String: JSONValue]?) async -> Void
    var onInsertText: ((String) -> Void)? = nil
    var onCopyToast: (() -> Void)? = nil

    @Environment(\.colorScheme) private var scheme
    @State private var selectedTabId: String = ""
    @State private var stringValues: [String: String] = [:]
    @State private var boolValues: [String: Bool] = [:]
    @State private var isSubmitting: Bool = false

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        switch widget {
        case .statGrid(let title, let items):
            VStack(alignment: .leading, spacing: 8) {
                if let title {
                    Text(title.localized)
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(p.textSecondary)
                }
                LazyVGrid(columns: [GridItem(.flexible(), spacing: 8), GridItem(.flexible(), spacing: 8)], spacing: 8) {
                    ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                        let toneColor: Color = switch item.tone {
                        case "accent": accent
                        case "success": p.success
                        case "warn": p.warning
                        default: p.textPrimary
                        }
                        VStack(alignment: .leading, spacing: 3) {
                            Text(item.label.localized)
                                .font(.system(size: 11.5))
                                .foregroundStyle(p.textSecondary)
                                .lineLimit(1)
                            HStack(alignment: .firstTextBaseline, spacing: 5) {
                                Text(item.value)
                                    .font(.system(size: 18, weight: .bold, design: .rounded))
                                    .foregroundStyle(toneColor)
                                if let delta = item.delta, !delta.isEmpty {
                                    Text(delta)
                                        .font(.system(size: 11, weight: .semibold))
                                        .foregroundStyle(p.textMuted)
                                }
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(10)
                        .background(p.bgSurface2)
                        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    }
                }
            }

        case .kvList(let title, let items):
            VStack(alignment: .leading, spacing: 8) {
                if let title {
                    Text(title.localized)
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(p.textSecondary)
                }
                VStack(spacing: 0) {
                    ForEach(Array(items.enumerated()), id: \.offset) { idx, item in
                        if idx > 0 { RokBotDivider() }
                        HStack(alignment: .top, spacing: 10) {
                            Text(item.key.localized)
                                .font(.system(size: 13))
                                .foregroundStyle(p.textSecondary)
                            Spacer(minLength: 8)
                            Text(item.value)
                                .font(.system(size: 13, weight: .medium))
                                .foregroundStyle(p.textPrimary)
                                .multilineTextAlignment(.trailing)
                                .textSelection(.enabled)
                        }
                        .padding(.vertical, 8)
                    }
                }
                .padding(.horizontal, 10)
                .background(p.bgSurface2)
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            }

        case .progress(let label, let value, let maxVal, let unit, let hint):
            let ratio = min(1.0, max(0.0, value / max(0.0001, maxVal)))
            VStack(alignment: .leading, spacing: 6) {
                HStack {
                    Text(label.localized)
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(p.textPrimary)
                    Spacer()
                    let valStr = value.rounded() == value ? "\(Int(value))" : String(format: "%.1f", value)
                    let maxStr = maxVal.rounded() == maxVal ? "\(Int(maxVal))" : String(format: "%.1f", maxVal)
                    Text("\(valStr)/\(maxStr)\(unit.map { " \($0)" } ?? "")")
                        .font(.system(size: 12.5, weight: .semibold, design: .monospaced))
                        .foregroundStyle(accent)
                }
                GeometryReader { geo in
                    ZStack(alignment: .leading) {
                        Capsule().fill(p.bgSurface2).frame(height: 6)
                        Capsule()
                            .fill(accent)
                            .frame(width: max(6, geo.size.width * ratio), height: 6)
                    }
                }
                .frame(height: 6)
                if let hint {
                    Text(hint.localized)
                        .font(.system(size: 11.5))
                        .foregroundStyle(p.textSecondary)
                }
            }

        case .tabs(let defaultId, let tabs):
            if !tabs.isEmpty {
                let effectiveId = selectedTabId.isEmpty ? (defaultId ?? tabs[0].id) : selectedTabId
                VStack(alignment: .leading, spacing: 10) {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(tabs) { tab in
                                let active = tab.id == effectiveId
                                Button {
                                    RokBotHaptics.tick()
                                    selectedTabId = tab.id
                                } label: {
                                    Text(tab.label.localized)
                                        .font(.system(size: 12.5, weight: .semibold))
                                        .foregroundStyle(active ? p.accentText : p.textPrimary)
                                        .padding(.horizontal, 12)
                                        .padding(.vertical, 6)
                                        .background(active ? accent : p.bgSurface2)
                                        .clipShape(Capsule())
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                    if let current = tabs.first(where: { $0.id == effectiveId }) ?? tabs.first {
                        PluginWidgetView(
                            widget: current.body,
                            accent: accent,
                            onTriggerAction: onTriggerAction,
                            onInsertText: onInsertText,
                            onCopyToast: onCopyToast
                        )
                    }
                }
            }

        case .markdown(let title, let content):
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    if let title {
                        Text(title.localized)
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(p.textSecondary)
                    }
                    Spacer()
                    Button {
                        UIPasteboard.general.string = content
                        RokBotHaptics.confirm()
                        onCopyToast?()
                    } label: {
                        Label(L10n.t("复制", "Copy"), systemImage: "doc.on.doc")
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(accent)
                    }
                    .buttonStyle(.plain)
                }
                MarkdownRenderer(
                    text: content,
                    textColor: p.textPrimary,
                    accentColor: accent,
                    surfaceColor: p.bgSurface2,
                    borderColor: p.border
                )
            }

        case .form(let title, let actionId, let submitLabel, let fields):
            VStack(alignment: .leading, spacing: 10) {
                if let title {
                    Text(title.localized)
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(p.textSecondary)
                }
                ForEach(fields) { field in
                    formFieldRow(field, palette: p, accent: accent)
                }
                Button {
                    guard !isSubmitting else { return }
                    isSubmitting = true
                    var payload: [String: JSONValue] = [:]
                    for field in fields {
                        if field.type == "boolean" {
                            let val = boolValues[field.key] ?? (field.defaultValue?.bool ?? false)
                            payload[field.key] = .bool(val)
                        } else if field.type == "number" {
                            let raw = stringValues[field.key] ?? field.defaultValue?.string ?? ""
                            if let num = Double(raw) { payload[field.key] = .number(num) }
                        } else {
                            let raw = stringValues[field.key] ?? field.defaultValue?.text ?? field.options.first ?? ""
                            payload[field.key] = .string(raw)
                        }
                    }
                    Task {
                        defer { isSubmitting = false }
                        await onTriggerAction(actionId, payload)
                    }
                } label: {
                    HStack {
                        if isSubmitting { ProgressView().tint(p.accentText) }
                        Text(submitLabel?.localized ?? L10n.t("提交", "Submit"))
                            .font(.system(size: 14, weight: .semibold))
                    }
                    .foregroundStyle(p.accentText)
                    .frame(maxWidth: .infinity)
                    .frame(height: 42)
                    .background(accent)
                    .clipShape(Capsule())
                }
                .buttonStyle(.plain)
                .disabled(isSubmitting)
            }
            .onAppear {
                for field in fields {
                    if field.type == "boolean" {
                        if boolValues[field.key] == nil {
                            boolValues[field.key] = field.defaultValue?.bool ?? false
                        }
                    } else if stringValues[field.key] == nil {
                        stringValues[field.key] = field.defaultValue?.text ?? field.options.first ?? ""
                    }
                }
            }

        case .buttonRow(let title, let buttons):
            VStack(alignment: .leading, spacing: 8) {
                if let title {
                    Text(title.localized)
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(p.textSecondary)
                }
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 120), spacing: 8)], spacing: 8) {
                    ForEach(buttons) { btn in
                        let bg: Color = switch btn.style {
                        case "primary": accent
                        case "danger": p.danger
                        default: p.bgSurface2
                        }
                        let fg: Color = (btn.style == "primary" || btn.style == "danger") ? .white : p.textPrimary
                        Button {
                            Task {
                                if let text = btn.insertText, !text.isEmpty, let onInsertText {
                                    onInsertText(text)
                                }
                                await onTriggerAction(btn.actionId, btn.payload.isEmpty ? nil : btn.payload)
                            }
                        } label: {
                            Text(btn.label.localized)
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(fg)
                                .lineLimit(1)
                                .frame(maxWidth: .infinity)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 9)
                                .background(bg)
                                .clipShape(RoundedRectangle(cornerRadius: 11, style: .continuous))
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func formFieldRow(_ field: PluginFormField, palette p: RokBotPalette, accent: Color) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(field.label.localized)
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(p.textSecondary)

            if field.type == "boolean" {
                Toggle(isOn: Binding(
                    get: { boolValues[field.key] ?? (field.defaultValue?.bool ?? false) },
                    set: { boolValues[field.key] = $0 }
                )) {
                    Text(field.label.localized)
                        .font(.system(size: 14))
                        .foregroundStyle(p.textPrimary)
                }
                .toggleStyle(RokBotMonochromeToggleStyle())
            } else if field.type == "select", !field.options.isEmpty {
                RokBotDropdownSelect(
                    title: field.label.localized,
                    selection: Binding(
                        get: { stringValues[field.key] ?? field.defaultValue?.text ?? field.options.first ?? "" },
                        set: { stringValues[field.key] = $0 }
                    ),
                    options: field.options.map { RokBotDropdownOption(value: $0, label: $0) }
                )
            } else {
                TextField(
                    field.placeholder ?? field.label.localized,
                    text: Binding(
                        get: { stringValues[field.key] ?? "" },
                        set: { stringValues[field.key] = $0 }
                    )
                )
                .keyboardType(field.type == "number" ? .decimalPad : .default)
                .font(.system(size: 14))
                .foregroundStyle(p.textPrimary)
                .padding(.horizontal, 12)
                .frame(height: 40)
                .background(p.bgSurface2)
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            }
        }
    }
}

// MARK: - Action Result & Sandboxed UI Sheets

private struct PluginActionResultSheet: View {
    let title: String
    let widget: PluginWidgetPayload
    let accent: Color
    let onTriggerAction: (String, [String: JSONValue]?) async -> Void
    var onInsertText: ((String) -> Void)? = nil
    var onCopyToast: (() -> Void)? = nil

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        NavigationStack {
            ScrollView {
                PluginWidgetView(
                    widget: widget,
                    accent: accent,
                    onTriggerAction: { aid, payload in
                        await onTriggerAction(aid, payload)
                    },
                    onInsertText: { txt in
                        onInsertText?(txt)
                        dismiss()
                    },
                    onCopyToast: onCopyToast
                )
                .padding(16)
            }
            .background(p.bgPaper.ignoresSafeArea())
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.t("关闭", "Close")) { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}

struct PluginDeepLinkPanelLoaderView: View {
    let target: PluginPanelLaunchTarget
    @Bindable var session: AppSessionViewModel
    var onDismiss: () -> Void

    @Environment(\.colorScheme) private var scheme
    @State private var resolvedURL: URL? = nil
    @State private var pairedOrigins: [URL] = []
    @State private var errorText: String? = nil

    var body: some View {
        let title = target.pluginId == "agy-remote"
            ? "Antigravity Remote"
            : target.pluginId == "coding-workbench"
                ? L10n.t("编码工作台", "Coding Workbench")
                : target.pluginId
        Group {
            if let url = resolvedURL {
                PluginSandboxedPanelSheet(title: title, url: url, pairedOrigins: pairedOrigins)
            } else {
                NavigationStack {
                    VStack(spacing: 12) {
                        if let errorText {
                            Text(errorText)
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                                .multilineTextAlignment(.center)
                                .padding(.horizontal, 24)
                            Button(L10n.t("重试", "Retry")) {
                                Task { await load() }
                            }
                            .buttonStyle(.borderedProminent)
                        } else {
                            ProgressView()
                            Text(L10n.t("正在连接插件面板…", "Opening plugin panel…"))
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .navigationTitle(title)
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button(L10n.t("关闭", "Close")) { onDismiss() }
                        }
                    }
                }
            }
        }
        .task { await load() }
    }

    @MainActor
    private func load() async {
        errorText = nil
        let origins = await session.http.currentPairedOrigins()
        let baseURL = await session.http.currentBaseURL()
        pairedOrigins = origins
        let isDark = (session.appearance == .dark) || (session.appearance == .system && scheme == .dark)
        let themeParam = isDark ? "dark" : "light"
        let basePath: String
        if target.pluginId == "agy-remote" || target.pluginId == "coding-workbench" {
            let prefix = target.pluginId == "coding-workbench" ? "/plugins/coding-workbench" : "/plugins/agy-remote"
            let segAllowed = CharacterSet.urlPathAllowed.subtracting(CharacterSet(charactersIn: "/?#"))
            if let conv = target.conversationId, !conv.isEmpty,
               let enc = conv.addingPercentEncoding(withAllowedCharacters: segAllowed) {
                basePath = "\(prefix)/c/\(enc)"
            } else {
                basePath = "\(prefix)/"
            }
        } else {
            let segAllowed = CharacterSet.urlPathAllowed.subtracting(CharacterSet(charactersIn: "/?#"))
            let encPlugin = target.pluginId.addingPercentEncoding(withAllowedCharacters: segAllowed) ?? target.pluginId
            basePath = "/plugin-ui/\(encPlugin)/"
        }

        let ticketInfo = try? await session.http.issuePluginUiTicket(pluginId: target.pluginId)
        let rawPath: String
        if let ticketInfo, !ticketInfo.url.isEmpty, (target.conversationId ?? "").isEmpty {
            rawPath = ticketInfo.url
        } else {
            rawPath = basePath
        }
        guard let abs = RokBotHTTPClient.resolvePairedHostURL(rawPath, pairedOrigins: origins, relativeTo: baseURL),
              var comps = URLComponents(url: abs, resolvingAgainstBaseURL: false) else {
            errorText = L10n.t("无法解析插件面板地址", "Unable to resolve plugin panel URL")
            return
        }
        var items = comps.queryItems ?? []
        if !items.contains(where: { $0.name == "theme" }) {
            items.append(URLQueryItem(name: "theme", value: themeParam))
        }
        if let ticket = ticketInfo?.ticket, !ticket.isEmpty,
           RokBotHTTPClient.isPairedOriginURL(abs, pairedOrigins: origins),
           !items.contains(where: { $0.name == "ticket" }) {
            items.append(URLQueryItem(name: "ticket", value: ticket))
        }
        if let machine = target.machineId, !machine.isEmpty, !items.contains(where: { $0.name == "machine" }) {
            items.append(URLQueryItem(name: "machine", value: machine))
        }
        comps.queryItems = items.isEmpty ? nil : items
        let built = comps.url ?? abs
        guard RokBotHTTPClient.isPairedOriginURL(built, pairedOrigins: origins) else {
            errorText = L10n.t("插件面板地址未通过安全校验", "Plugin panel URL failed origin verification")
            return
        }
        resolvedURL = built
    }
}

struct PluginSandboxedPanelSheet: View {
    let title: String
    let url: URL
    var pairedOrigins: [URL] = []
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            PluginSandboxedWebView(url: url, pairedOrigins: pairedOrigins)
                .ignoresSafeArea(edges: .bottom)
                .navigationTitle(title)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button(L10n.t("关闭", "Close")) { dismiss() }
                    }
                    ToolbarItem(placement: .primaryAction) {
                        Link(destination: WebViewURLPolicy.externalSanitizedURL(url)) {
                            Image(systemName: "safari")
                        }
                    }
                }
        }
    }
}

private struct PluginSandboxedWebView: UIViewRepresentable {
    let url: URL
    let pairedOrigins: [URL]

    func makeCoordinator() -> Coordinator {
        Coordinator(pairedOrigins: pairedOrigins)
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
        }
        return webView
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {
        let originsChanged = context.coordinator.pairedOrigins != pairedOrigins
        context.coordinator.pairedOrigins = pairedOrigins
        if context.coordinator.loadedURL != url || originsChanged {
            context.coordinator.loadedURL = url
            if RokBotHTTPClient.isAllowedWebViewNavigation(url: url, pairedOrigins: pairedOrigins) {
                uiView.load(URLRequest(url: url))
            }
        }
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate {
        var pairedOrigins: [URL]
        var loadedURL: URL?

        init(pairedOrigins: [URL]) {
            self.pairedOrigins = pairedOrigins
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
    }
}

// MARK: - Unified Plugin Marketplace View

struct PluginMarketplaceView: View {
    @Bindable var session: AppSessionViewModel
    var embeddedInNavigation: Bool = false
    var onOpenComputers: (() -> Void)? = nil

    var body: some View {
        UnifiedMarketplaceView(
            session: session,
            embeddedInNavigation: embeddedInNavigation,
            initialChip: .all,
            onOpenComputers: onOpenComputers
        )
    }
}

private extension String {
    func includes(_ sub: String) -> Bool {
        range(of: sub) != nil
    }
}

// MARK: - Plugin Config Sheet

struct PluginConfigSheet: View {
    let plugin: MarketplacePlugin
    let session: AppSessionViewModel
    let accent: Color
    let onSaved: () -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme
    @State private var stringDrafts: [String: String] = [:]
    @State private var boolDrafts: [String: Bool] = [:]
    @State private var saving: Bool = false
    @State private var error: String? = nil

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        NavigationStack {
            Form {
                if let error {
                    Text(error).foregroundStyle(p.danger).font(.caption)
                }
                ForEach(plugin.configSchema) { field in
                    if field.type == "boolean" {
                        Toggle(field.label.localized, isOn: Binding(
                            get: { boolDrafts[field.key] ?? (field.defaultValue?.bool ?? false) },
                            set: { boolDrafts[field.key] = $0 }
                        ))
                        .toggleStyle(RokBotMonochromeToggleStyle())
                    } else if field.type == "select", !field.options.isEmpty {
                        RokBotDropdownSelect(
                            title: field.label.localized,
                            selection: Binding(
                                get: { stringDrafts[field.key] ?? field.defaultValue?.text ?? field.options.first ?? "" },
                                set: { stringDrafts[field.key] = $0 }
                            ),
                            options: field.options.map { RokBotDropdownOption(value: $0, label: $0) }
                        )
                    } else {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(field.label.localized).font(.caption).foregroundStyle(.secondary)
                            TextField(field.key, text: Binding(
                                get: { stringDrafts[field.key] ?? "" },
                                set: { stringDrafts[field.key] = $0 }
                            ))
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                        }
                    }
                }
            }
            .navigationTitle(plugin.name.localized)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.t("取消", "Cancel")) { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(L10n.t("保存", "Save")) {
                        Task { await save() }
                    }
                    .disabled(saving)
                }
            }
            .onAppear {
                for field in plugin.configSchema {
                    let cur = plugin.config[field.key] ?? field.defaultValue
                    if field.type == "boolean" {
                        boolDrafts[field.key] = cur?.bool ?? false
                    } else {
                        stringDrafts[field.key] = cur?.text ?? field.options.first ?? ""
                    }
                }
            }
        }
    }

    private func save() async {
        saving = true
        error = nil
        defer { saving = false }
        var patch: [String: JSONValue] = [:]
        for field in plugin.configSchema {
            if field.type == "boolean" {
                patch[field.key] = .bool(boolDrafts[field.key] ?? false)
            } else {
                patch[field.key] = .string(stringDrafts[field.key] ?? "")
            }
        }
        do {
            _ = try await session.http.updatePluginConfig(pluginId: plugin.id, config: patch)
            RokBotHaptics.confirm()
            session.showToast(L10n.t("插件配置已保存", "Plugin config saved"))
            onSaved()
            dismiss()
        } catch {
            RokBotHaptics.reject()
            self.error = error.localizedDescription
        }
    }
}

// MARK: - Custom Plugin JSON Studio

struct CustomPluginStudioSheet: View {
    let session: AppSessionViewModel
    let onCreated: () -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme

    @State private var jsonText: String = Self.bannerTemplate
    @State private var saving: Bool = false
    @State private var errorText: String? = nil

    static let bannerTemplate = """
{
  "id": "custom-focus-banner",
  "name": { "zh": "专注模式横幅", "en": "Focus Banner" },
  "description": { "zh": "在聊天顶部添加自定义快捷动作", "en": "Adds a custom quick banner in chat" },
  "version": "1.0.0",
  "category": "productivity",
  "icon": "sparkles",
  "ui": {
    "slots": [
      {
        "id": "focus-chat-banner",
        "slot": "chat.banner",
        "title": { "zh": "专注冲刺", "en": "Focus Sprint" },
        "kind": "badge",
        "icon": "sparkles",
        "badgeText": { "zh": "25m", "en": "25m" },
        "actionId": "ping"
      }
    ]
  }
}
"""

    static let slashTemplate = """
{
  "id": "custom-standup-cmd",
  "name": { "zh": "每日站会指令", "en": "Daily Standup" },
  "description": { "zh": "添加 /standup 斜杠命令快速插入站会模板", "en": "Adds /standup slash command" },
  "version": "1.0.0",
  "category": "productivity",
  "icon": "wand",
  "slashCommands": [
    {
      "command": "/standup",
      "title": { "zh": "每日站会", "en": "Daily Standup" },
      "description": { "zh": "插入昨日/今日/阻塞模板", "en": "Insert standup template" },
      "insertText": "Yesterday:\\n- \\nToday:\\n- \\nBlockers:\\n- None"
    }
  ]
}
"""

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        NavigationStack {
            VStack(alignment: .leading, spacing: 12) {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        Button(L10n.t("模板：聊天徽章", "Template: Chat Badge")) {
                            jsonText = Self.bannerTemplate
                        }
                        .buttonStyle(.bordered)

                        Button(L10n.t("模板：斜杠命令", "Template: Slash Command")) {
                            jsonText = Self.slashTemplate
                        }
                        .buttonStyle(.bordered)
                    }
                }

                Text(L10n.t("插件 Manifest JSON", "Plugin Manifest JSON"))
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(p.textSecondary)

                TextEditor(text: $jsonText)
                    .font(.system(size: 12.5, design: .monospaced))
                    .foregroundStyle(p.textPrimary)
                    .scrollContentBackground(.hidden)
                    .padding(10)
                    .background(p.bgSurface2)
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(p.border, lineWidth: 1))

                if let errorText {
                    Text(errorText)
                        .font(.system(size: 12.5))
                        .foregroundStyle(p.danger)
                }

                Button {
                    Task { await createPlugin() }
                } label: {
                    HStack(spacing: 8) {
                        if saving { ProgressView().tint(p.accentText) }
                        Text(saving ? L10n.t("正在创建…", "Creating…") : L10n.t("创建并安装", "Create & Install"))
                            .font(.system(size: 15, weight: .semibold))
                    }
                    .foregroundStyle(p.accentText)
                    .frame(maxWidth: .infinity)
                    .frame(height: 46)
                    .background(p.accent)
                    .clipShape(Capsule())
                }
                .buttonStyle(.plain)
                .disabled(saving)
            }
            .padding(16)
            .background(p.bgPaper.ignoresSafeArea())
            .navigationTitle(L10n.t("自定义插件工坊", "Plugin JSON Studio"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.t("关闭", "Close")) { dismiss() }
                }
            }
        }
    }

    private func createPlugin() async {
        errorText = nil
        guard let data = jsonText.data(using: .utf8),
              let manifest = try? JSONValue.decode(data) else {
            errorText = L10n.t("JSON 格式无效，请检查括号与引号", "Invalid JSON syntax")
            return
        }
        saving = true
        defer { saving = false }
        do {
            _ = try await session.http.createCustomPlugin(manifest: manifest, enabled: true)
            RokBotHaptics.confirm()
            session.showToast(L10n.t("自定义插件已创建并启用", "Custom plugin created & enabled"))
            onCreated()
            dismiss()
        } catch {
            RokBotHaptics.reject()
            errorText = error.localizedDescription
        }
    }
}
