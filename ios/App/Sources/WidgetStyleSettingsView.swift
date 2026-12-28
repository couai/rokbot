import RokBotCore
import SwiftUI
#if canImport(WidgetKit)
import WidgetKit
#endif

struct WidgetStyleSettingsView: View {
    @Bindable var session: AppSessionViewModel
    @Environment(\.colorScheme) private var scheme
    @Environment(\.scenePhase) private var scenePhase

    private enum PreviewSize: String, CaseIterable, Identifiable {
        case medium
        case small
        var id: String { rawValue }
        var labelZh: String { self == .medium ? "4×2 智能焦点" : "2×2 四格墙" }
        var labelEn: String { self == .medium ? "4×2 Focus" : "2×2 Grid" }
    }

    @State private var previewSize: PreviewSize = .medium
    @State private var previewDarkBackdrop: Bool = false
    @State private var previewRotationStep: Int = 0
    @State private var installedWidgetCount: Int = 0
    @State private var installedSummary: String = ""
    @State private var showAddGuideSheet: Bool = false
    @State private var syncedFlash: Bool = false

    private var isZh: Bool {
        let code = session.effectiveLocaleCode.lowercased()
        return code.hasPrefix("zh")
    }

    private var style: WidgetStyleConfig { session.widgetStyle }

    private var effectivePreviewDark: Bool {
        switch style.colorMode {
        case .light: return false
        case .dark: return true
        case .system: return previewDarkBackdrop
        }
    }

    private var basePreviewSnapshot: WidgetDeckSnapshot {
        if let stored = WidgetDeckSharedStore.load(), stored.isPaired, stored.items.count >= 2 {
            return stored
        }
        let local = WidgetDeckLocalBuilder.build(
            agents: session.home.agents,
            pinnedIds: session.home.settings.pinnedAgentIds,
            isPaired: session.isPaired,
            userTaskHints: session.lastUserTaskHints
        )
        if local.isPaired && local.items.count >= 2 {
            return local
        }
        return WidgetStylePalette.samplePreviewSnapshot(isChinese: isZh)
    }

    private var previewSnapshot: WidgetDeckSnapshot {
        let base = basePreviewSnapshot
        if base.items.count >= 2, base.items[0].tier != .attention {
            return base.withRotation(offset: previewRotationStep, manual: true)
        }
        return base
    }

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        let snap = previewSnapshot
        let hero = snap.hero ?? WidgetStylePalette.samplePreviewSnapshot(isChinese: isZh).hero!
        let pal = WidgetStylePalette.resolveForScheme(
            style: style,
            heroColorKey: hero.avatarColor,
            forceDark: effectivePreviewDark
        )

        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                // 1. Live Home Screen Preview Stage
                previewStage(snapshot: snap, hero: hero, palette: pal, appPalette: p)

                // Size Switcher
                HStack(spacing: 8) {
                    ForEach(PreviewSize.allCases) { sz in
                        let active = previewSize == sz
                        Button {
                            RokBotHaptics.tick()
                            withAnimation(.easeInOut(duration: 0.18)) {
                                previewSize = sz
                            }
                        } label: {
                            Text(isZh ? sz.labelZh : sz.labelEn)
                                .font(.system(size: 13, weight: active ? .semibold : .medium))
                                .foregroundStyle(active ? p.accentText : p.textPrimary)
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 9)
                                .background(active ? p.accent : p.bgCard, in: Capsule())
                                .overlay(
                                    Capsule().stroke(active ? Color.clear : p.border, lineWidth: 0.8)
                                )
                        }
                        .buttonStyle(.plain)
                    }
                }

                // 2. Quick Add to Home Screen Card
                quickAddCard(palette: p)

                // 3. Surface Style Preset Cards
                sectionTitle(L10n.t("卡片风格", "Card Style"), palette: p)
                HStack(spacing: 10) {
                    ForEach(WidgetSurfaceStyle.allCases) { preset in
                        surfacePresetCard(preset, heroColorKey: hero.avatarColor, palette: p)
                    }
                }

                // 4. Color Mode & Layout Density
                sectionTitle(L10n.t("明暗与密度", "Appearance & Density"), palette: p)
                RokBotCardGroup {
                    VStack(alignment: .leading, spacing: 12) {
                        Text(L10n.t("明暗模式", "Color Mode"))
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(p.textSecondary)
                        HStack(spacing: 8) {
                            ForEach(WidgetColorMode.allCases) { mode in
                                segmentedPill(
                                    label: isZh ? mode.displayNameZh : mode.displayNameEn,
                                    selected: style.colorMode == mode,
                                    palette: p
                                ) {
                                    var next = style
                                    next.colorMode = mode
                                    updateStyle(next)
                                }
                            }
                        }

                        Text(L10n.t("排版密度", "Layout Density"))
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(p.textSecondary)
                        HStack(spacing: 8) {
                            ForEach(WidgetDensity.allCases) { d in
                                segmentedPill(
                                    label: isZh ? d.displayNameZh : d.displayNameEn,
                                    selected: style.density == d,
                                    palette: p
                                ) {
                                    var next = style
                                    next.density = d
                                    updateStyle(next)
                                }
                            }
                        }
                    }
                    .padding(14)
                }

                // 5. Display & Behavior Toggles
                sectionTitle(L10n.t("内容与智能行为", "Content & Smart Behavior"), palette: p)
                RokBotCardGroup {
                    toggleRow(
                        title: L10n.t("显示快捷语音按钮", "Show Voice Button"),
                        subtitle: L10n.t("在 4×2 卡片右侧保留一键语音入口", "Keep quick voice call button on 4×2 widget"),
                        isOn: Binding(
                            get: { style.showVoiceButton },
                            set: { val in
                                var next = style
                                next.showVoiceButton = val
                                updateStyle(next)
                            }
                        ),
                        palette: p
                    )
                    RokBotDivider()
                    toggleRow(
                        title: L10n.t("显示消息预览", "Show Message Preview"),
                        subtitle: L10n.t("隐藏后仅展示 Bot 名称与实时状态", "Hide snippet text for an ultra-minimal look"),
                        isOn: Binding(
                            get: { style.showPreview },
                            set: { val in
                                var next = style
                                next.showPreview = val
                                updateStyle(next)
                            }
                        ),
                        palette: p
                    )
                    RokBotDivider()
                    toggleRow(
                        title: L10n.t("自动轮换焦点卡片", "Auto-Rotate Focus Card"),
                        subtitle: L10n.t("多任务并行或空闲时自动轮换，也可轻触卡片指示点手动切换", "Rotates top Bots when multitasking or idle; tap dots on widget to switch anytime"),
                        isOn: Binding(
                            get: { style.autoRotate },
                            set: { val in
                                var next = style
                                next.autoRotate = val
                                updateStyle(next)
                            }
                        ),
                        palette: p
                    )
                }
            }
            .padding(16)
        }
        .background(p.bgPaper.ignoresSafeArea())
        .navigationTitle(L10n.t("桌面小卡片", "Home Screen Widgets"))
        .navigationBarTitleDisplayMode(.inline)
        .onAppear {
            previewDarkBackdrop = (scheme == .dark)
            refreshInstalledWidgets()
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active {
                refreshInstalledWidgets()
            }
        }
        .sheet(isPresented: $showAddGuideSheet) {
            addGuideSheet(palette: p)
                .presentationDetents([.medium])
                .presentationCornerRadius(RokBotRadius.sheet)
        }
    }

    // MARK: - Preview Stage

    @ViewBuilder
    private func previewStage(
        snapshot: WidgetDeckSnapshot,
        hero: WidgetDeckItem,
        palette pal: WidgetStyleHexPalette,
        appPalette p: RokBotPalette
    ) -> some View {
        let gradientColors: [Color] = effectivePreviewDark
            ? [Color(hex: "#141826"), Color(hex: "#23283D"), Color(hex: "#0E111A")]
            : [Color(hex: "#DDE7FA"), Color(hex: "#EAEEFA"), Color(hex: "#CFDCEF")]

        VStack(spacing: 14) {
            HStack {
                Text(isZh ? "12月28日 周一" : "Mon, Dec 28")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(effectivePreviewDark ? Color.white.opacity(0.85) : Color(hex: "#1E293B").opacity(0.80))
                Spacer()
                if style.colorMode == .system {
                    Button {
                        RokBotHaptics.tick()
                        withAnimation(.easeInOut(duration: 0.2)) {
                            previewDarkBackdrop.toggle()
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: effectivePreviewDark ? "moon.fill" : "sun.max.fill")
                                .font(.system(size: 11))
                            Text(effectivePreviewDark ? L10n.t("深色预览", "Dark") : L10n.t("浅色预览", "Light"))
                                .font(.system(size: 11, weight: .medium))
                        }
                        .foregroundStyle(effectivePreviewDark ? .white : Color(hex: "#1E293B"))
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(effectivePreviewDark ? Color.white.opacity(0.18) : Color.white.opacity(0.55), in: Capsule())
                    }
                    .buttonStyle(.plain)
                } else {
                    Text(isZh ? style.colorMode.displayNameZh : style.colorMode.displayNameEn)
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(effectivePreviewDark ? Color.white.opacity(0.65) : Color(hex: "#1E293B").opacity(0.65))
                }
            }

            Group {
                if previewSize == .medium {
                    previewMediumWidget(snapshot: snapshot, hero: hero, quickJump: snapshot.quickJump, palette: pal)
                } else {
                    previewSmallWidget(items: Array(snapshot.items.prefix(4)), palette: pal)
                }
            }
            .frame(maxWidth: .infinity, minHeight: 162, alignment: .center)
        }
        .padding(16)
        .background(
            LinearGradient(colors: gradientColors, startPoint: .topLeading, endPoint: .bottomTrailing),
            in: RoundedRectangle(cornerRadius: 24, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 24, style: .continuous)
                .stroke(p.border, lineWidth: 0.8)
        )
    }

    @ViewBuilder
    private func previewMediumWidget(
        snapshot: WidgetDeckSnapshot,
        hero: WidgetDeckItem,
        quickJump: [WidgetDeckItem],
        palette pal: WidgetStyleHexPalette
    ) -> some View {
        let isCompact = style.isCompact
        let cardBg = Color(hex: pal.cardBgHex)
        let tileBg = Color(hex: pal.tileBgHex)
        let textPrimary = Color(hex: pal.textPrimaryHex)
        let textSecondary = Color(hex: pal.textSecondaryHex)
        let hairline = Color(hex: pal.hairlineHex).opacity(pal.hairlineAlpha)

        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .center, spacing: isCompact ? 10 : 12) {
                PreviewOrganicAvatar(
                    shapeKey: hero.avatarShape,
                    colorKey: hero.avatarColor,
                    statusKind: hero.statusKind,
                    size: isCompact ? 40 : 46,
                    ringColor: cardBg,
                    isDark: pal.isDark
                )

                VStack(alignment: .leading, spacing: isCompact ? 2 : 4) {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(hero.name)
                            .font(.system(size: isCompact ? 15 : 16, weight: .semibold))
                            .foregroundStyle(textPrimary)
                            .lineLimit(1)
                        Text(hero.displayReason(isChinese: isZh))
                            .font(.system(size: 11.5, weight: .medium))
                            .foregroundStyle(statusColor(hero.statusKind, palette: pal))
                            .lineLimit(1)
                    }
                    if style.showPreview {
                        Text(hero.displayPreview(isChinese: isZh))
                            .font(.system(size: isCompact ? 12 : 13))
                            .foregroundStyle(textSecondary)
                            .lineLimit(isCompact ? 1 : 2)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                if snapshot.items.count >= 2, snapshot.items.first?.tier != .attention {
                    let total = min(3, snapshot.items.count)
                    Button {
                        RokBotHaptics.tick()
                        withAnimation(.easeInOut(duration: 0.18)) {
                            previewRotationStep = (previewRotationStep + 1) % total
                        }
                    } label: {
                        HStack(spacing: 3) {
                            ForEach(0..<total, id: \.self) { idx in
                                Capsule()
                                    .fill(idx == snapshot.rotationIndex ? textPrimary : Color(hex: pal.textMutedHex).opacity(0.6))
                                    .frame(width: idx == snapshot.rotationIndex ? 10 : 4, height: 4)
                            }
                            Text("›")
                                .font(.system(size: 10, weight: .bold))
                                .foregroundStyle(textSecondary)
                        }
                        .padding(.horizontal, 7)
                        .padding(.vertical, 5)
                        .background(tileBg, in: Capsule())
                    }
                    .buttonStyle(.plain)
                }

                if style.showVoiceButton && hero.voiceEnabled {
                    Image(systemName: "mic.fill")
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundStyle(textPrimary)
                        .frame(width: isCompact ? 30 : 32, height: isCompact ? 30 : 32)
                        .background(tileBg, in: Circle())
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)

            if !quickJump.isEmpty {
                Rectangle()
                    .fill(hairline)
                    .frame(height: 0.5)
                    .padding(.vertical, isCompact ? 7 : 10)

                HStack(spacing: isCompact ? 6 : 8) {
                    ForEach(quickJump.prefix(3)) { item in
                        HStack(spacing: 6) {
                            PreviewOrganicAvatar(
                                shapeKey: item.avatarShape,
                                colorKey: item.avatarColor,
                                statusKind: item.statusKind,
                                size: isCompact ? 20 : 22,
                                ringColor: cardBg,
                                isDark: pal.isDark
                            )
                            Text(item.name)
                                .font(.system(size: isCompact ? 12 : 12.5, weight: .medium))
                                .foregroundStyle(textPrimary)
                                .lineLimit(1)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
            }
        }
        .padding(.horizontal, isCompact ? 12 : 16)
        .padding(.vertical, isCompact ? 10 : 14)
        .frame(maxWidth: .infinity, minHeight: isCompact ? 132 : 154)
        .background(cardBg, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 22, style: .continuous)
                .stroke(Color(hex: pal.borderHex).opacity(pal.borderAlpha), lineWidth: 0.8)
        )
        .animation(.easeInOut(duration: 0.18), value: style)
    }

    @ViewBuilder
    private func previewSmallWidget(
        items: [WidgetDeckItem],
        palette pal: WidgetStyleHexPalette
    ) -> some View {
        let isCompact = style.isCompact
        let gap: CGFloat = isCompact ? 6 : 8
        let cardBg = Color(hex: pal.cardBgHex)
        let tileBg = Color(hex: pal.tileBgHex)
        let textPrimary = Color(hex: pal.textPrimaryHex)
        let textMuted = Color(hex: pal.textMutedHex)
        let topRow = Array(items.prefix(2))
        let bottomRow = Array(items.dropFirst(2).prefix(2))

        VStack(spacing: gap) {
            ForEach([topRow, bottomRow].filter { !$0.isEmpty }.indices, id: \.self) { rowIdx in
                let rowItems = rowIdx == 0 ? topRow : bottomRow
                HStack(spacing: gap) {
                    ForEach(rowItems) { item in
                        VStack(spacing: isCompact ? 2 : 3) {
                            PreviewOrganicAvatar(
                                shapeKey: item.avatarShape,
                                colorKey: item.avatarColor,
                                statusKind: item.statusKind,
                                size: isCompact ? 28 : 32,
                                ringColor: tileBg,
                                isDark: pal.isDark
                            )
                            Text(item.name)
                                .font(.system(size: isCompact ? 11 : 11.5, weight: .medium))
                                .foregroundStyle(textPrimary)
                                .lineLimit(1)
                            Text(compactLabel(item))
                                .font(.system(size: 9.5))
                                .foregroundStyle(item.statusKind == .idle ? textMuted : statusColor(item.statusKind, palette: pal))
                                .lineLimit(1)
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .background(tileBg, in: RoundedRectangle(cornerRadius: isCompact ? 12 : 14, style: .continuous))
                    }
                    if rowItems.count == 1 {
                        Spacer(minLength: 0).frame(maxWidth: .infinity)
                    }
                }
            }
        }
        .padding(isCompact ? 8 : 10)
        .frame(width: 158, height: isCompact ? 148 : 158)
        .background(cardBg, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 22, style: .continuous)
                .stroke(Color(hex: pal.borderHex).opacity(pal.borderAlpha), lineWidth: 0.8)
        )
        .animation(.easeInOut(duration: 0.18), value: style)
    }

    // MARK: - Quick Add Card & Guide Sheet

    @ViewBuilder
    private func quickAddCard(palette p: RokBotPalette) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                Image(systemName: "square.grid.2x2.fill")
                    .font(.system(size: 16))
                    .foregroundStyle(p.textPrimary)
                    .frame(width: 34, height: 34)
                    .background(p.bgSurface2, in: Circle())
                VStack(alignment: .leading, spacing: 2) {
                    Text(
                        installedWidgetCount > 0
                            ? L10n.t("主屏已添加 \(installedWidgetCount) 张", "\(installedWidgetCount) on Home Screen")
                            : L10n.t("尚未添加到主屏", "Not added yet")
                    )
                    .font(.system(size: 14.5, weight: .semibold))
                    .foregroundStyle(p.textPrimary)
                    Text(
                        installedSummary.isEmpty
                            ? L10n.t("修改样式后自动同步到主屏小组件", "Style changes sync automatically to widgets")
                            : installedSummary
                    )
                    .font(.system(size: 12))
                    .foregroundStyle(p.textSecondary)
                }
                Spacer()
            }

            Button {
                RokBotHaptics.lightClick()
                WidgetDeckSharedStore.saveStyle(style)
                session.onWidgetDeckUpdated?()
                showAddGuideSheet = true
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "plus.app.fill")
                        .font(.system(size: 15))
                    Text(
                        installedWidgetCount > 0
                            ? L10n.t("添加更多 / 查看指引", "Add More / Guide")
                            : L10n.t("快速添加到主屏", "Add to Home Screen")
                    )
                    .font(.system(size: 14, weight: .semibold))
                }
                .foregroundStyle(p.accentText)
                .frame(maxWidth: .infinity)
                .frame(height: 42)
                .background(p.accent, in: Capsule())
            }
            .buttonStyle(.plain)
        }
        .padding(14)
        .background(p.bgCard, in: RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous)
                .stroke(p.border, lineWidth: 0.8)
        )
    }

    @ViewBuilder
    private func addGuideSheet(palette p: RokBotPalette) -> some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack {
                Text(L10n.t("添加到主屏", "Add to Home Screen"))
                    .font(.system(size: 19, weight: .bold))
                    .foregroundStyle(p.textPrimary)
                Spacer()
                Button {
                    showAddGuideSheet = false
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.system(size: 22))
                        .foregroundStyle(p.textMuted)
                }
                .buttonStyle(.plain)
            }

            Text(
                L10n.t(
                    "iOS 要求由用户长按桌面完成添加，只需 3 步即可放上「\(previewSize.labelZh)」：",
                    "iOS requires placing widgets from your Home Screen. Add the \(previewSize.labelEn) widget in 3 steps:"
                )
            )
            .font(.system(size: 13.5))
            .foregroundStyle(p.textSecondary)

            VStack(alignment: .leading, spacing: 12) {
                guideStep(1, L10n.t("返回主屏，长按空白处直到图标开始晃动", "Go to Home Screen and touch & hold an empty area"), palette: p)
                guideStep(2, L10n.t("轻点左上角「编辑 / +」→ 添加小组件 → 搜索「RokBot」", "Tap Edit / + in the top-left corner, then search for RokBot"), palette: p)
                guideStep(
                    3,
                    L10n.t(
                        "滑动选择「\(previewSize.labelZh)」并点击「添加小组件」",
                        "Swipe to \(previewSize.labelEn) and tap Add Widget"
                    ),
                    palette: p
                )
            }

            Spacer(minLength: 4)

            Button {
                RokBotHaptics.confirm()
                WidgetDeckSharedStore.saveStyle(style)
                session.onWidgetDeckUpdated?()
                #if canImport(WidgetKit)
                WidgetCenter.shared.reloadTimelines(ofKind: WidgetDeckSharedStore.widgetKind)
                #endif
                syncedFlash = true
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
                    syncedFlash = false
                }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: syncedFlash ? "checkmark.circle.fill" : "arrow.triangle.2.circlepath")
                    Text(
                        syncedFlash
                            ? L10n.t("已同步样式到小组件库", "Synced to Widget Gallery")
                            : L10n.t("立即同步当前样式", "Sync Style Now")
                    )
                    .font(.system(size: 14, weight: .semibold))
                }
                .foregroundStyle(p.accentText)
                .frame(maxWidth: .infinity)
                .frame(height: 44)
                .background(p.accent, in: Capsule())
            }
            .buttonStyle(.plain)
        }
        .padding(20)
        .background(p.bgPaper.ignoresSafeArea())
    }

    // MARK: - Controls

    @ViewBuilder
    private func surfacePresetCard(_ preset: WidgetSurfaceStyle, heroColorKey: String, palette p: RokBotPalette) -> some View {
        let selected = style.surfaceStyle == preset
        let presetPal = WidgetStylePalette.resolveForScheme(
            style: WidgetStyleConfig(surfaceStyle: preset, colorMode: style.colorMode),
            heroColorKey: heroColorKey,
            forceDark: effectivePreviewDark
        )
        let accentHex = WidgetStylePalette.resolveAccentHex(heroColorKey: heroColorKey, isDark: effectivePreviewDark)

        Button {
            var next = style
            next.surfaceStyle = preset
            updateStyle(next)
        } label: {
            VStack(spacing: 8) {
                HStack(spacing: 4) {
                    Circle()
                        .fill(Color(hex: accentHex))
                        .frame(width: 16, height: 16)
                    VStack(alignment: .leading, spacing: 3) {
                        RoundedRectangle(cornerRadius: 2)
                            .fill(Color(hex: presetPal.textPrimaryHex).opacity(0.75))
                            .frame(width: 34, height: 5)
                        RoundedRectangle(cornerRadius: 2)
                            .fill(Color(hex: presetPal.tileBgHex))
                            .frame(width: 46, height: 5)
                    }
                }
                .frame(maxWidth: .infinity)
                .frame(height: 44)
                .padding(.horizontal, 6)
                .background(Color(hex: presetPal.cardBgHex), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .stroke(Color(hex: presetPal.borderHex).opacity(presetPal.borderAlpha), lineWidth: 0.8)
                )

                Text(isZh ? preset.displayNameZh : preset.displayNameEn)
                    .font(.system(size: 12, weight: selected ? .semibold : .medium))
                    .foregroundStyle(p.textPrimary)
                    .lineLimit(1)
            }
            .padding(10)
            .frame(maxWidth: .infinity)
            .background(p.bgCard, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .stroke(selected ? p.textPrimary : p.border, lineWidth: selected ? 2 : 0.8)
            )
        }
        .buttonStyle(.plain)
    }

    private func segmentedPill(label: String, selected: Bool, palette p: RokBotPalette, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(label)
                .font(.system(size: 12.5, weight: selected ? .semibold : .medium))
                .foregroundStyle(selected ? p.bgCard : p.textPrimary)
                .frame(maxWidth: .infinity)
                .padding(.vertical, 8)
                .background(selected ? p.textPrimary : p.bgSurface2, in: RoundedRectangle(cornerRadius: RokBotRadius.input, style: .continuous))
        }
        .buttonStyle(.plain)
    }

    private func toggleRow(title: String, subtitle: String, isOn: Binding<Bool>, palette p: RokBotPalette) -> some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.system(size: RokBotType.navRowSize))
                    .foregroundStyle(p.textPrimary)
                Text(subtitle)
                    .font(.system(size: 12.5))
                    .foregroundStyle(p.textSecondary)
            }
            Spacer()
            Toggle("", isOn: isOn)
                .labelsHidden()
                .toggleStyle(RokBotMonochromeToggleStyle())
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }

    private func guideStep(_ num: Int, _ text: String, palette p: RokBotPalette) -> some View {
        HStack(alignment: .center, spacing: 12) {
            Text("\(num)")
                .font(.system(size: 13, weight: .bold))
                .foregroundStyle(p.textPrimary)
                .frame(width: 26, height: 26)
                .background(p.bgSurface2, in: Circle())
            Text(text)
                .font(.system(size: 14))
                .foregroundStyle(p.textPrimary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func sectionTitle(_ title: String, palette p: RokBotPalette) -> some View {
        Text(title)
            .font(.system(size: RokBotType.sectionLabelSize, weight: RokBotType.sectionLabelWeight))
            .foregroundStyle(p.textSecondary)
            .padding(.leading, 6)
    }

    private func updateStyle(_ next: WidgetStyleConfig) {
        RokBotHaptics.tick()
        withAnimation(.easeInOut(duration: 0.18)) {
            session.setWidgetStyle(next)
        }
    }

    private func refreshInstalledWidgets() {
        #if canImport(WidgetKit)
        WidgetCenter.shared.getCurrentConfigurations { result in
            if case .success(let infos) = result {
                let matching = infos.filter { $0.kind == WidgetDeckSharedStore.widgetKind }
                let hasMed = matching.contains { $0.family == .systemMedium }
                let hasSmall = matching.contains { $0.family == .systemSmall }
                var parts: [String] = []
                if hasMed { parts.append("4×2") }
                if hasSmall { parts.append("2×2") }
                Task { @MainActor in
                    installedWidgetCount = matching.count
                    installedSummary = parts.isEmpty
                        ? ""
                        : L10n.t("包含 \(parts.joined(separator: " / ")) · 样式实时同步", "Includes \(parts.joined(separator: " / ")) · live sync enabled")
                }
            }
        }
        #endif
    }

    private func compactLabel(_ item: WidgetDeckItem) -> String {
        item.compactStatusLabel(isChinese: isZh)
    }

    private func statusColor(_ status: WidgetDeckStatusKind, palette pal: WidgetStyleHexPalette) -> Color {
        switch status {
        case .pending: return Color(hex: pal.pendingHex)
        case .running: return Color(hex: pal.runningHex)
        case .unread: return Color(hex: pal.unreadHex)
        case .idle: return Color(hex: pal.textMutedHex)
        }
    }
}

// MARK: - Lightweight Preview Avatar (mirrors RokBotSmartWidget)

private struct PreviewOrganicAvatar: View {
    let shapeKey: String
    let colorKey: String
    let statusKind: WidgetDeckStatusKind
    let size: CGFloat
    let ringColor: Color
    let isDark: Bool

    private var fillHex: String {
        let canonical = AvatarHelpers.canonicalColorId(colorKey) ?? "blue"
        if let swatch = AvatarHelpers.allPalette.first(where: { $0.id == canonical }) {
            return isDark ? swatch.darkHex : swatch.hex
        }
        return isDark ? "#2A92FE" : "#1084FE"
    }

    private var eyeColor: Color {
        let canonical = AvatarHelpers.canonicalColorId(colorKey) ?? "blue"
        return (isDark && canonical == "black") ? Color(hex: "#141414") : .white
    }

    private var dotColor: Color? {
        switch statusKind {
        case .pending: return isDark ? Color(hex: "#FBBF24") : Color(hex: "#D97706")
        case .running: return isDark ? Color(hex: "#4ADE80") : Color(hex: "#16A34A")
        case .unread: return isDark ? Color(hex: "#60A5FA") : Color(hex: "#2563EB")
        case .idle: return nil
        }
    }

    var body: some View {
        let dotSize = max(7, size * 0.24)
        ZStack(alignment: .bottomTrailing) {
            ZStack {
                PreviewOrganicSvgShape(shapeKey: shapeKey).fill(Color(hex: fillHex))
                HStack(spacing: size * 0.14) {
                    Capsule().fill(eyeColor).frame(width: max(2.2, size * 0.115), height: max(5.2, size * 0.25))
                    Capsule().fill(eyeColor).frame(width: max(2.2, size * 0.115), height: max(5.2, size * 0.25))
                }
                .offset(y: -size * 0.03)
            }
            .frame(width: size, height: size)

            if let dotColor {
                Circle()
                    .fill(dotColor)
                    .frame(width: dotSize, height: dotSize)
                    .overlay(Circle().stroke(ringColor, lineWidth: max(1.5, size * 0.045)))
                    .offset(x: 1, y: 1)
            }
        }
        .frame(width: size, height: size)
    }
}

private struct PreviewOrganicSvgShape: Shape {
    let shapeKey: String

    func path(in rect: CGRect) -> Path {
        let key = RokBotAvatarShapeCatalog.normalizeShapeKey(shapeKey)
        let d = RokBotAvatarShapeCatalog.svgPaths[key] ?? RokBotAvatarShapeCatalog.svgPaths["blob"] ?? ""
        guard !d.isEmpty else { return Path(ellipseIn: rect) }
        var path = Path()
        let chars = Array(d)
        let n = chars.count
        var i = 0
        var cmd: Character = "M"
        func skipSep() { while i < n && (chars[i] == " " || chars[i] == "," || chars[i] == "\n" || chars[i] == "\t") { i += 1 } }
        func nextNum() -> CGFloat {
            skipSep()
            let start = i
            if i < n && (chars[i] == "-" || chars[i] == "+") { i += 1 }
            while i < n && (chars[i].isNumber || chars[i] == ".") { i += 1 }
            return CGFloat(Double(String(chars[start..<i])) ?? 0)
        }
        while i < n {
            skipSep()
            guard i < n else { break }
            let ch = chars[i]
            if ch.isLetter {
                cmd = ch
                i += 1
                if cmd == "Z" || cmd == "z" { path.closeSubpath() }
                continue
            }
            switch cmd {
            case "M":
                let x = nextNum(), y = nextNum()
                path.move(to: CGPoint(x: x, y: y))
                cmd = "L"
            case "L":
                let x = nextNum(), y = nextNum()
                path.addLine(to: CGPoint(x: x, y: y))
            case "C":
                let x1 = nextNum(), y1 = nextNum()
                let x2 = nextNum(), y2 = nextNum()
                let x = nextNum(), y = nextNum()
                path.addCurve(to: CGPoint(x: x, y: y), control1: CGPoint(x: x1, y: y1), control2: CGPoint(x: x2, y: y2))
            case "Q":
                let x1 = nextNum(), y1 = nextNum()
                let x = nextNum(), y = nextNum()
                path.addQuadCurve(to: CGPoint(x: x, y: y), control: CGPoint(x: x1, y: y1))
            default:
                i += 1
            }
        }
        var t = CGAffineTransform(translationX: rect.minX, y: rect.minY)
        t = t.scaledBy(x: rect.width / 100.0, y: rect.height / 100.0)
        return path.applying(t)
    }
}

private extension Color {
    init(hex: String) {
        let cleaned = hex.trimmingCharacters(in: CharacterSet.alphanumerics.inverted)
        var int: UInt64 = 0
        Scanner(string: cleaned).scanHexInt64(&int)
        self.init(
            red: Double((int >> 16) & 0xFF) / 255.0,
            green: Double((int >> 8) & 0xFF) / 255.0,
            blue: Double(int & 0xFF) / 255.0
        )
    }
}
