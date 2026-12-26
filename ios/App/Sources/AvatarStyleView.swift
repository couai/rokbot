import RokBotCore
import SwiftUI

struct AvatarStyleView: View {
    @Bindable var session: AppSessionViewModel
    var targetAgentId: String? = nil

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme

    @State private var selectedStyle: BotAvatarStyle = .orb
    @State private var selectedShape: BotAvatarShapeKind = .blob
    @State private var selectedColorId: String = "blue"
    @State private var isSaving: Bool = false

    private let stageBots: [(shape: BotAvatarShapeKind, hex: String)] = [
        (.blob, "#1084FE"),
        (.cloud, "#9159FE"),
        (.hex, "#FF6700"),
        (.heart, "#FF309B"),
    ]

    // 20 canonical organic shapes in 4 x 5 layout
    private static let shapeRows: [[BotAvatarShapeKind]] = stride(from: 0, to: BotAvatarShapeKind.pickerShapes.count, by: 5).map {
        Array(BotAvatarShapeKind.pickerShapes[$0..<min($0 + 5, BotAvatarShapeKind.pickerShapes.count)])
    }

    // 12 canonical color swatches in 2 x 6 layout
    private static let colorRows: [[AvatarColorSwatch]] = [
        Array(AvatarHelpers.allPalette.prefix(6)),
        Array(AvatarHelpers.allPalette.dropFirst(6).prefix(6)),
    ]

    private var targetAgent: AgentSummary? {
        guard let targetAgentId else { return nil }
        return session.home.agent(for: targetAgentId)
    }

    private var selectedSwatch: AvatarColorSwatch {
        AvatarHelpers.swatch(for: selectedColorId)
            ?? AvatarHelpers.allPalette.first(where: { $0.id == "blue" })
            ?? AvatarHelpers.allPalette[0]
    }

    private var selectedAccentHex: String {
        scheme == .dark ? selectedSwatch.darkHex : selectedSwatch.hex
    }

    var body: some View {
        let _ = session.language
        let p = RokBotPalette.forScheme(scheme)
        VStack(spacing: 0) {
            // Top bar
            HStack {
                CircleIconButton(systemName: "chevron.left", accessibilityLabel: L10n.t("返回", "Back")) {
                    dismiss()
                }
                Spacer()
                Text(targetAgent != nil
                     ? "\(targetAgent?.name ?? "Bot") · \(L10n.t("外观样式", "Appearance"))"
                     : L10n.t("Bot 图标样式", "Bot Icon Style"))
                    .font(.system(size: RokBotType.headerTitleSize, weight: RokBotType.headerTitleWeight))
                    .foregroundStyle(p.textPrimary)
                    .lineLimit(1)
                Spacer()
                Button {
                    Task { await saveSelection() }
                } label: {
                    Text(isSaving ? L10n.t("保存中", "Saving") : L10n.t("应用", "Apply"))
                        .font(.system(size: 14, weight: .bold))
                        .foregroundStyle(p.accentText)
                        .padding(.horizontal, 14)
                        .frame(height: 36)
                        .background(p.accent)
                        .clipShape(Capsule())
                }
                .buttonStyle(.plain)
                .disabled(isSaving)
            }
            .padding(.horizontal, RokBotPad.headerHorizontal)
            .padding(.vertical, RokBotPad.headerVertical)

            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    // Live Preview Stage: 4-Bot showcase for Global Default Style, single hero for per-Bot
                    RokBotCardGroup {
                        VStack(spacing: 14) {
                            if let agent = targetAgent {
                                RokBotLivingAvatar(
                                    style: selectedStyle,
                                    seed: agent.id,
                                    name: agent.name,
                                    shape: selectedShape.rawValue,
                                    accentHex: selectedAccentHex,
                                    size: 88,
                                    isActive: true
                                )
                                .padding(.top, 6)
                            } else {
                                HStack(spacing: 14) {
                                    ForEach(Array(stageBots.enumerated()), id: \.offset) { idx, item in
                                        RokBotLivingAvatar(
                                            style: selectedStyle,
                                            seed: "\(selectedStyle.rawValue)-\(item.shape.rawValue)-\(idx)",
                                            name: "RokBot",
                                            shape: idx == 0 ? selectedShape.rawValue : item.shape.rawValue,
                                            accentHex: idx == 0 ? selectedAccentHex : item.hex,
                                            size: 56,
                                            isActive: idx == 0
                                        )
                                        .shadow(color: Color.black.opacity(scheme == .dark ? 0.18 : 0.06), radius: 4, y: 2)
                                    }
                                }
                                .frame(maxWidth: .infinity)
                                .padding(.top, 6)
                            }

                            VStack(spacing: 4) {
                                HStack(spacing: 6) {
                                    Text(L10n.isChinese ? selectedStyle.nameZh : selectedStyle.nameEn)
                                        .font(.system(size: 18, weight: .bold))
                                        .foregroundStyle(p.textPrimary)
                                    if selectedStyle.isDefault {
                                        Text(L10n.t("默认", "Default"))
                                            .font(.system(size: 11, weight: .bold))
                                            .foregroundStyle(p.accentText)
                                            .padding(.horizontal, 8)
                                            .padding(.vertical, 3)
                                            .background(p.accent)
                                            .clipShape(Capsule())
                                    }
                                }
                                Text(L10n.isChinese ? selectedStyle.subtitleZh : selectedStyle.subtitleEn)
                                    .font(.system(size: 13))
                                    .foregroundStyle(p.textSecondary)
                                    .multilineTextAlignment(.center)
                            }
                        }
                        .padding(16)
                    }

                    // 5 Canonical Living Styles (`orb` #1 official default!)
                    VStack(alignment: .leading, spacing: 8) {
                        Text(L10n.t("Bot 图标样式", "Bot Icon Styles"))
                            .font(.system(size: RokBotType.sectionLabelSize, weight: RokBotType.sectionLabelWeight))
                            .foregroundStyle(p.textSecondary)
                            .padding(.leading, 4)

                        RokBotCardGroup {
                            ForEach(Array(RokBotAvatarStyles.all.enumerated()), id: \.element.id) { idx, style in
                                if idx > 0 {
                                    RokBotDivider()
                                }
                                styleRow(style: style, palette: p)
                            }
                        }
                    }

                    // 14 Canonical Organic Shapes + 12 Canonical Color Swatches
                    VStack(alignment: .leading, spacing: 8) {
                        Text(targetAgent != nil
                             ? L10n.t("轮廓与配色", "Shape & Color")
                             : L10n.t("轮廓与配色预览", "Shape & Color Preview"))
                            .font(.system(size: RokBotType.sectionLabelSize, weight: RokBotType.sectionLabelWeight))
                            .foregroundStyle(p.textSecondary)
                            .padding(.leading, 4)

                        RokBotCardGroup {
                            VStack(spacing: 16) {
                                // 14 Organic Shapes in 4 + 5 + 5 grid
                                VStack(spacing: 10) {
                                    ForEach(Array(Self.shapeRows.enumerated()), id: \.offset) { _, row in
                                        HStack(spacing: 12) {
                                            ForEach(row) { shapeKind in
                                                let active = selectedShape == shapeKind
                                                Button {
                                                    RokBotHaptics.tick()
                                                    withAnimation(.spring(response: 0.25, dampingFraction: 0.8)) {
                                                        selectedShape = shapeKind
                                                    }
                                                } label: {
                                                    RokBotLivingAvatar(
                                                        style: selectedStyle,
                                                        seed: "style-shape-\(shapeKind.rawValue)",
                                                        name: shapeKind.label,
                                                        shape: shapeKind.rawValue,
                                                        accentHex: selectedAccentHex,
                                                        size: 36,
                                                        isActive: false
                                                    )
                                                    .frame(width: 48, height: 48)
                                                    .overlay(
                                                        RoundedRectangle(cornerRadius: 15, style: .continuous)
                                                            .stroke(active ? p.textMuted.opacity(0.65) : Color.clear, lineWidth: 2)
                                                    )
                                                }
                                                .buttonStyle(.plain)
                                                .accessibilityLabel(shapeKind.label)
                                            }
                                        }
                                        .frame(maxWidth: .infinity)
                                    }
                                }

                                Rectangle()
                                    .fill(p.border)
                                    .frame(height: RokBotSize.divider)

                                // 12 Canonical Color Swatches in 2 x 6 grid
                                VStack(spacing: 10) {
                                    ForEach(Array(Self.colorRows.enumerated()), id: \.offset) { _, row in
                                        HStack {
                                            ForEach(Array(row.enumerated()), id: \.element.id) { idx, swatch in
                                                if idx > 0 { Spacer(minLength: 0) }
                                                swatchCell(swatch: swatch, palette: p)
                                            }
                                        }
                                    }
                                }
                            }
                            .padding(14)
                        }
                    }
                }
                .padding(.horizontal, 16)
                .padding(.bottom, 32)
            }
        }
        .background(p.bgPaper.ignoresSafeArea())
        .navigationBarBackButtonHidden(true)
        .enableInteractivePopGesture()
        .onAppear {
            if let agent = targetAgent {
                selectedStyle = session.resolvedAvatarStyle(for: agent)
                selectedShape = BotAvatarShapeKind.from(agent.avatarShape)
                selectedColorId = AvatarHelpers.canonicalColorId(agent.avatarColor) ?? "blue"
            } else {
                selectedStyle = session.globalAvatarStyle
                selectedShape = .blob
                selectedColorId = "blue"
            }
        }
    }

    private func swatchCell(swatch: AvatarColorSwatch, palette p: RokBotPalette) -> some View {
        let selected = selectedColorId == swatch.id
        let fill = scheme == .dark ? swatch.darkColor : swatch.color
        let isLightFill = (swatch.id == "yellow") || (swatch.id == "black" && scheme == .dark)
        let checkTint: Color = isLightFill ? .black : .white

        return Button {
            RokBotHaptics.tick()
            selectedColorId = swatch.id
        } label: {
            ZStack {
                if selected {
                    Circle()
                        .stroke(p.textMuted.opacity(0.72), lineWidth: 2)
                        .frame(width: 38, height: 38)
                }
                Circle()
                    .fill(fill)
                    .frame(width: 28, height: 28)
                    .overlay(
                        Circle().stroke(
                            (swatch.id == "black" && scheme == .dark) ? p.border : Color.clear,
                            lineWidth: 1
                        )
                    )
                if selected {
                    Image(systemName: "checkmark")
                        .font(.system(size: 13, weight: .bold))
                        .foregroundStyle(checkTint)
                }
            }
            .frame(width: 44, height: 44)
            .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(L10n.isChinese ? swatch.labelZh : swatch.labelEn)
    }

    private func styleRowPreview(_ style: BotAvatarStyle) -> (shape: String, hex: String) {
        switch style {
        case .orb: return ("blob", "#06B6D4")
        case .chassis: return ("heart", "#FF309B")
        case .antenna: return ("cloud", "#9159FE")
        case .visor: return ("hex", "#FF6700")
        case .pixel: return ("star", "#00C972")
        case .official: return ("blob", "#1084FE")
        }
    }

    private func styleRow(style: BotAvatarStyle, palette p: RokBotPalette) -> some View {
        let isSelected = selectedStyle == style
        let preview = styleRowPreview(style)
        return Button {
            RokBotHaptics.tick()
            withAnimation(.spring(response: 0.25, dampingFraction: 0.8)) {
                selectedStyle = style
            }
        } label: {
            HStack(spacing: 14) {
                RokBotLivingAvatar(
                    style: style,
                    seed: targetAgent?.id ?? style.rawValue,
                    name: targetAgent?.name ?? "RokBot",
                    shape: targetAgent != nil ? selectedShape.rawValue : preview.shape,
                    accentHex: targetAgent != nil ? selectedAccentHex : preview.hex,
                    size: 46,
                    isActive: isSelected
                )

                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(L10n.isChinese ? style.nameZh : style.nameEn)
                            .font(.system(size: 16, weight: .semibold))
                            .foregroundStyle(p.textPrimary)
                        if style.isDefault {
                            Text(L10n.t("默认", "Default"))
                                .font(.system(size: 10.5, weight: .semibold))
                                .foregroundStyle(p.textSecondary)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 2)
                                .background(p.bgSurface2)
                                .clipShape(Capsule())
                        }
                    }
                    Text(L10n.isChinese ? style.subtitleZh : style.subtitleEn)
                        .font(.system(size: 13))
                        .foregroundStyle(p.textSecondary)
                        .lineLimit(2)
                }

                Spacer()

                if isSelected {
                    Image(systemName: "checkmark")
                        .font(.system(size: 16, weight: .bold))
                        .foregroundStyle(p.accent)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
            .background(isSelected ? p.bgSurface2.opacity(0.45) : Color.clear)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func saveSelection() async {
        isSaving = true
        defer { isSaving = false }
        if let agentId = targetAgentId {
            do {
                let hasPhoto = (targetAgent?.avatarUrl?.isEmpty == false)
                    || (targetAgent?.avatarDataUrl?.isEmpty == false)
                    || (targetAgent?.avatarVersion.map { let v = $0.trimmingCharacters(in: .whitespacesAndNewlines); return !v.isEmpty && v != "0" && v.lowercased() != "null" } ?? false)
                if let updated = try await session.http.patchAgentAppearance(
                    id: agentId,
                    avatarStyle: selectedStyle,
                    avatarShape: selectedShape.rawValue,
                    avatarColor: selectedColorId
                ) {
                    session.home.upsertAgent(updated)
                } else if var existing = session.home.agent(for: agentId) {
                    existing.avatarStyle = selectedStyle
                    existing.explicitAvatarStyle = selectedStyle
                    existing.avatarShape = selectedShape.rawValue
                    existing.avatarColor = selectedColorId
                    session.home.upsertAgent(existing)
                }
                if hasPhoto {
                    await AvatarImageCache.shared.clear(for: agentId)
                    _ = try? await session.http.setAgentAvatarBytes(id: agentId, pngBase64: "")
                }
                RokBotHaptics.confirm()
                session.showToast(L10n.t("已更新 Bot 外观样式", "Bot appearance updated"))
                dismiss()
            } catch {
                RokBotHaptics.reject()
                session.showToast(L10n.t("外观保存失败：\(error.localizedDescription)", "Couldn't save appearance: \(error.localizedDescription)"))
            }
        } else {
            session.setGlobalAvatarStyle(selectedStyle)
            RokBotHaptics.confirm()
            session.showToast(L10n.t("已更新默认图标样式", "Default icon style updated"))
            dismiss()
        }
    }
}
