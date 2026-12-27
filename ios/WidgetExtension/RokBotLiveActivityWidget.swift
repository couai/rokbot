import ActivityKit
import AppIntents
import RokBotLiveActivityKit
import SwiftUI
import WidgetKit

private var isZhLocale: Bool {
    let preferred = Locale.preferredLanguages.first?.lowercased() ?? "zh"
    return preferred.hasPrefix("zh")
}

private func laText(_ zh: String, _ en: String) -> String {
    isZhLocale ? zh : en
}

struct RokBotLiveActivityWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: RokBotActivityAttributes.self) { context in
            RokBotLockScreenView(attributes: context.attributes, state: context.state)
                .widgetURL(URL(string: context.state.deepLink))
                .activityBackgroundTint(Color(red: 0.06, green: 0.06, blue: 0.08).opacity(0.92))
                .activitySystemActionForegroundColor(.white)
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    HStack(spacing: 8) {
                        BotMiniAvatarView(
                            shape: context.attributes.avatarShape,
                            colorHex: context.attributes.avatarColorHex,
                            size: 30
                        )
                        VStack(alignment: .leading, spacing: 1) {
                            Text(context.attributes.agentName)
                                .font(.system(size: 14, weight: .semibold))
                                .foregroundStyle(.white)
                                .lineLimit(1)
                            Text(subtitleLabel(for: context.state))
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle(.white.opacity(0.62))
                                .lineLimit(1)
                        }
                    }
                    .padding(.leading, 4)
                }

                DynamicIslandExpandedRegion(.trailing) {
                    expandedTrailingBadge(for: context.state)
                        .padding(.trailing, 4)
                }

                DynamicIslandExpandedRegion(.bottom) {
                    expandedBottomContent(attributes: context.attributes, state: context.state)
                        .padding(.top, 6)
                        .padding(.horizontal, 4)
                }
            } compactLeading: {
                BotMiniAvatarView(
                    shape: context.attributes.avatarShape,
                    colorHex: context.attributes.avatarColorHex,
                    size: 22
                )
            } compactTrailing: {
                compactTrailingContent(for: context.state)
            } minimal: {
                minimalContent(attributes: context.attributes, state: context.state)
            }
            .widgetURL(URL(string: context.state.deepLink))
            .keylineTint(accentColor(for: context.state))
        }
    }

    private func subtitleLabel(for state: RokBotLiveActivityContentState) -> String {
        switch state.kind {
        case .voiceCall:
            switch state.phase {
            case .muted: return laText("已静音", "Muted")
            case .reconnecting: return laText("重连中…", "Reconnecting…")
            case .speaking: return laText("正在回复", "Speaking")
            default: return laText("语音通话中", "Voice Call")
            }
        case .agentRun:
            if state.phase == .done { return laText("已完成", "Done") }
            if state.phase == .error { return laText("执行出错", "Failed") }
            if let badge = state.badgeLabel, !badge.isEmpty { return badge }
            return laText("后台任务", "Task")
        case .approval:
            if let badge = state.badgeLabel, !badge.isEmpty { return badge }
            return laText("需要确认", "Approval Needed")
        }
    }

    @ViewBuilder
    private func expandedTrailingBadge(for state: RokBotLiveActivityContentState) -> some View {
        switch state.kind {
        case .voiceCall:
            HStack(spacing: 4) {
                Image(systemName: state.phase == .muted ? "mic.slash.fill" : "waveform")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(state.phase == .muted ? Color(hex: "#F59E0B") : Color(hex: "#4EC27B"))
                Text(timerInterval: state.timerInterval, countsDown: false)
                    .font(.system(size: 13, weight: .semibold).monospacedDigit())
                    .foregroundStyle(.white)
                    .multilineTextAlignment(.trailing)
                    .lineLimit(1)
                    .frame(width: 40, alignment: .trailing)
            }
        case .agentRun:
            HStack(spacing: 6) {
                if let workers = state.runningWorkers, workers > 0, state.phase != .done {
                    Text(laText("+\(workers) 运行中", "+\(workers) live"))
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(Color(hex: "#93C5FD"))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 3)
                        .background(Color.white.opacity(0.12), in: Capsule())
                }
                Text(timerInterval: state.timerInterval, countsDown: false)
                    .font(.system(size: 12, weight: .semibold).monospacedDigit())
                    .foregroundStyle(.white.opacity(0.85))
                    .multilineTextAlignment(.trailing)
                    .lineLimit(1)
                    .frame(width: 40, alignment: .trailing)
            }
        case .approval:
            Text(state.shortText.isEmpty ? laText("待审批", "Review") : state.shortText)
                .font(.system(size: 11, weight: .bold))
                .foregroundStyle(Color(hex: "#FBBF24"))
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .background(Color(hex: "#F59E0B").opacity(0.2), in: Capsule())
                .overlay(Capsule().stroke(Color(hex: "#F59E0B").opacity(0.4), lineWidth: 0.6))
        }
    }

    @ViewBuilder
    private func expandedBottomContent(
        attributes: RokBotActivityAttributes,
        state: RokBotLiveActivityContentState
    ) -> some View {
        switch state.kind {
        case .voiceCall:
            VStack(alignment: .leading, spacing: 10) {
                Text(state.caption?.isEmpty == false ? state.caption! : state.headline)
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(.white.opacity(0.92))
                    .lineLimit(2)
                HStack(spacing: 10) {
                    Button(intent: ToggleVoiceMuteIntent(agentId: attributes.agentId)) {
                        Label(
                            state.phase == .muted ? laText("取消静音", "Unmute") : laText("静音", "Mute"),
                            systemImage: state.phase == .muted ? "mic.fill" : "mic.slash.fill"
                        )
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(.white)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 8)
                        .background(Color.white.opacity(0.16), in: Capsule())
                    }
                    .buttonStyle(.plain)

                    Button(intent: EndVoiceCallIntent(agentId: attributes.agentId)) {
                        Label(laText("挂断", "End"), systemImage: "phone.down.fill")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(.white)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 8)
                            .background(Color(hex: "#DC2626"), in: Capsule())
                    }
                    .buttonStyle(.plain)
                }
            }

        case .agentRun:
            VStack(alignment: .leading, spacing: 8) {
                Text(state.headline)
                    .font(.system(size: 12, weight: .medium, design: .monospaced))
                    .foregroundStyle(.white.opacity(0.94))
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 5)
                    .background(Color.white.opacity(0.08), in: RoundedRectangle(cornerRadius: 7, style: .continuous))

                HStack(spacing: 8) {
                    SegmentedProgressBar(
                        done: state.progress?.done ?? 0,
                        total: state.progress?.total ?? 0,
                        indeterminate: state.progress == nil && state.phase != .done
                    )
                    Text(state.shortText)
                        .font(.system(size: 12, weight: .bold).monospacedDigit())
                        .foregroundStyle(.white)
                }

                HStack(spacing: 6) {
                    Text(state.caption ?? (state.phase == .done ? laText("任务已全部完成", "All tasks completed") : laText("正在执行后台步骤", "Running background steps")))
                        .font(.system(size: 11))
                        .foregroundStyle(.white.opacity(0.58))
                        .lineLimit(1)
                    if let model = state.workerModel, !model.isEmpty {
                        Text(model)
                            .font(.system(size: 9.5, weight: .medium, design: .monospaced))
                            .foregroundStyle(.white.opacity(0.75))
                            .lineLimit(1)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(Color.white.opacity(0.1), in: Capsule())
                    }
                    Spacer()
                    if state.canSkipStep == true, state.phase != .done {
                        Button(intent: SkipActiveStepIntent(agentId: attributes.agentId)) {
                            Text(laText("跳过此步", "Skip"))
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(Color(hex: "#FBBF24"))
                                .padding(.horizontal, 8)
                                .padding(.vertical, 5)
                                .background(Color(hex: "#F59E0B").opacity(0.18), in: Capsule())
                        }
                        .buttonStyle(.plain)
                    }
                    if let url = URL(string: state.deepLink) {
                        Link(destination: url) {
                            Text(laText("打开对话", "Open Chat"))
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 5)
                                .background(Color.white.opacity(0.16), in: Capsule())
                        }
                    }
                }
            }

        case .approval:
            VStack(alignment: .leading, spacing: 8) {
                Text(state.pendingApproval?.summary ?? state.headline)
                    .font(.system(size: 12, weight: .medium, design: .monospaced))
                    .foregroundStyle(.white)
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(Color.white.opacity(0.1), in: RoundedRectangle(cornerRadius: 8, style: .continuous))

                HStack(spacing: 10) {
                    Button(intent: RejectApprovalIntent(agentId: attributes.agentId, entryId: state.pendingApproval?.entryId ?? "")) {
                        Text(laText("拒绝", "Reject"))
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(Color(hex: "#F87171"))
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 8)
                            .background(Color(hex: "#DC2626").opacity(0.18), in: Capsule())
                    }
                    .buttonStyle(.plain)

                    if let url = URL(string: state.deepLink) {
                        Link(destination: url) {
                            Text(laText("查看并批准", "Review & Approve"))
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(.black)
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 8)
                                .background(Color.white, in: Capsule())
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func compactTrailingContent(for state: RokBotLiveActivityContentState) -> some View {
        switch state.kind {
        case .voiceCall:
            HStack(spacing: 2) {
                Image(systemName: state.phase == .muted ? "mic.slash.fill" : "waveform")
                    .font(.system(size: 10, weight: .bold))
                    .foregroundStyle(state.phase == .muted ? Color(hex: "#F59E0B") : Color(hex: "#4EC27B"))
                Text(timerInterval: state.timerInterval, countsDown: false)
                    .font(.system(size: 11, weight: .semibold).monospacedDigit())
                    .foregroundStyle(.white)
                    .multilineTextAlignment(.trailing)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
                    .frame(width: 34, alignment: .trailing)
            }
        case .agentRun:
            HStack(spacing: 4) {
                if let p = state.progress, p.total > 0 {
                    ProgressRingView(fraction: p.fraction, color: Color(hex: "#4A9EFF"), size: 13)
                } else {
                    Image(systemName: "bolt.fill")
                        .font(.system(size: 10, weight: .bold))
                        .foregroundStyle(Color(hex: "#4A9EFF"))
                }
                Text(state.shortText)
                    .font(.system(size: 11, weight: .bold).monospacedDigit())
                    .foregroundStyle(.white)
                    .lineLimit(1)
            }
        case .approval:
            Text(state.shortText.isEmpty ? laText("待审批", "Review") : state.shortText)
                .font(.system(size: 10, weight: .bold))
                .foregroundStyle(Color(hex: "#FBBF24"))
                .lineLimit(1)
        }
    }

    @ViewBuilder
    private func minimalContent(
        attributes: RokBotActivityAttributes,
        state: RokBotLiveActivityContentState
    ) -> some View {
        ZStack {
            Circle()
                .stroke(accentColor(for: state).opacity(0.85), lineWidth: 1.5)
            BotMiniAvatarView(
                shape: attributes.avatarShape,
                colorHex: attributes.avatarColorHex,
                size: 16
            )
        }
    }

    private func accentColor(for state: RokBotLiveActivityContentState) -> Color {
        switch state.kind {
        case .voiceCall: return state.phase == .muted ? Color(hex: "#F59E0B") : Color(hex: "#4EC27B")
        case .agentRun: return Color(hex: "#4A9EFF")
        case .approval: return Color(hex: "#FBBF24")
        }
    }
}

private struct RokBotLockScreenView: View {
    let attributes: RokBotActivityAttributes
    let state: RokBotLiveActivityContentState

    var body: some View {
        VStack(alignment: .leading, spacing: 11) {
            HStack(spacing: 10) {
                BotMiniAvatarView(
                    shape: attributes.avatarShape,
                    colorHex: attributes.avatarColorHex,
                    size: 32
                )
                VStack(alignment: .leading, spacing: 2) {
                    Text("\(attributes.agentName) · \(lockTitle)")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(.white)
                        .lineLimit(1)
                    Text(state.headline)
                        .font(.system(size: 12, design: state.kind == .voiceCall ? .default : .monospaced))
                        .foregroundStyle(.white.opacity(0.76))
                        .lineLimit(1)
                }
                Spacer()
                if state.kind == .voiceCall {
                    HStack(spacing: 4) {
                        Image(systemName: state.phase == .muted ? "mic.slash.fill" : "waveform")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(state.phase == .muted ? Color(hex: "#F59E0B") : Color(hex: "#4EC27B"))
                        Text(timerInterval: state.timerInterval, countsDown: false)
                            .font(.system(size: 12, weight: .semibold).monospacedDigit())
                            .foregroundStyle(.white)
                            .multilineTextAlignment(.trailing)
                            .frame(width: 38, alignment: .trailing)
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(Color.white.opacity(0.12), in: Capsule())
                } else {
                    Text(state.shortText)
                        .font(.system(size: 12, weight: .bold).monospacedDigit())
                        .foregroundStyle(state.kind == .approval ? Color(hex: "#FBBF24") : .white)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(
                            (state.kind == .approval ? Color(hex: "#F59E0B") : Color.white).opacity(0.16),
                            in: Capsule()
                        )
                }
            }

            if state.kind == .agentRun {
                HStack(spacing: 10) {
                    SegmentedProgressBar(
                        done: state.progress?.done ?? 0,
                        total: state.progress?.total ?? 0,
                        indeterminate: state.progress == nil && state.phase != .done
                    )
                    if let url = URL(string: state.deepLink) {
                        Link(destination: url) {
                            Text(laText("打开对话", "Open Chat"))
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 5)
                                .background(Color.white.opacity(0.14), in: Capsule())
                        }
                    }
                }
            } else if state.kind == .voiceCall {
                HStack(spacing: 10) {
                    Button(intent: ToggleVoiceMuteIntent(agentId: attributes.agentId)) {
                        Label(
                            state.phase == .muted ? laText("取消静音", "Unmute") : laText("静音", "Mute"),
                            systemImage: state.phase == .muted ? "mic.fill" : "mic.slash.fill"
                        )
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(.white)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 7)
                        .background(Color.white.opacity(0.16), in: Capsule())
                    }
                    .buttonStyle(.plain)

                    Button(intent: EndVoiceCallIntent(agentId: attributes.agentId)) {
                        Label(laText("挂断", "End"), systemImage: "phone.down.fill")
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(.white)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 7)
                            .background(Color(hex: "#DC2626"), in: Capsule())
                    }
                    .buttonStyle(.plain)
                }
            } else if state.kind == .approval {
                HStack(spacing: 10) {
                    Button(intent: RejectApprovalIntent(agentId: attributes.agentId, entryId: state.pendingApproval?.entryId ?? "")) {
                        Text(laText("拒绝", "Reject"))
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(Color(hex: "#F87171"))
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 7)
                            .background(Color(hex: "#DC2626").opacity(0.2), in: Capsule())
                    }
                    .buttonStyle(.plain)

                    if let url = URL(string: state.deepLink) {
                        Link(destination: url) {
                            Text(laText("查看详情", "Review"))
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(.black)
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 7)
                                .background(Color.white, in: Capsule())
                        }
                    }
                }
            }
        }
        .padding(14)
        .overlay {
            RoundedRectangle(cornerRadius: 20, style: .continuous)
                .stroke(Color.white.opacity(0.12), lineWidth: 0.7)
                .padding(0.5)
        }
    }

    private var lockTitle: String {
        switch state.kind {
        case .voiceCall: return laText("语音通话", "Voice Call")
        case .agentRun:
            if let badge = state.badgeLabel, !badge.isEmpty { return badge }
            return laText("后台任务", "Task")
        case .approval:
            if let badge = state.badgeLabel, !badge.isEmpty { return badge }
            return laText("需要确认", "Approval Needed")
        }
    }
}

private struct SegmentedProgressBar: View {
    let done: Int
    let total: Int
    let indeterminate: Bool

    var body: some View {
        let flags = RokBotLiveActivityFormatter.filledSegmentFlags(done: done, total: total, barSegments: 5)
        HStack(spacing: 4) {
            ForEach(0..<flags.count, id: \.self) { idx in
                Capsule()
                    .fill(
                        indeterminate
                            ? Color(hex: "#4A9EFF").opacity(idx < 2 ? 0.85 : 0.25)
                            : (flags[idx] ? Color(hex: "#4A9EFF") : Color.white.opacity(0.2))
                    )
                    .shadow(color: (!indeterminate && flags[idx]) ? Color(hex: "#4A9EFF").opacity(0.45) : .clear, radius: 2, y: 0)
                    .frame(height: 6)
            }
        }
    }
}

private struct ProgressRingView: View {
    let fraction: Double
    let color: Color
    let size: CGFloat

    var body: some View {
        ZStack {
            Circle()
                .stroke(color.opacity(0.28), lineWidth: 2.2)
            Circle()
                .trim(from: 0, to: max(0.08, min(1.0, fraction)))
                .stroke(color, style: StrokeStyle(lineWidth: 2.2, lineCap: .round))
                .rotationEffect(.degrees(-90))
        }
        .frame(width: size, height: size)
    }
}

/// Soft-cornered organic hexagon silhouette matching Atlas.
private struct SoftHexagonShape: Shape {
    func path(in rect: CGRect) -> Path {
        let w = rect.width
        let h = rect.height
        let cx = rect.midX
        let cy = rect.midY
        let r = min(w, h) * 0.49
        let pts: [CGPoint] = (0..<6).map { i in
            let angle = (Double(i) * 60.0 - 30.0) * .pi / 180.0
            return CGPoint(x: cx + r * CGFloat(cos(angle)), y: cy + r * CGFloat(sin(angle)))
        }
        return roundedPolygonPath(points: pts, cornerRatio: 0.34)
    }
}

/// Puffy 4-point rounded star silhouette matching Scout.
private struct SoftFourPointStarShape: Shape {
    func path(in rect: CGRect) -> Path {
        let cx = rect.midX
        let cy = rect.midY
        let r = min(rect.width, rect.height) * 0.50
        let pinch = r * 0.62
        var path = Path()
        let top = CGPoint(x: cx, y: cy - r)
        let right = CGPoint(x: cx + r, y: cy)
        let bottom = CGPoint(x: cx, y: cy + r)
        let left = CGPoint(x: cx - r, y: cy)
        path.move(to: CGPoint(x: cx - pinch * 0.35, y: cy - r * 0.78))
        path.addQuadCurve(to: CGPoint(x: cx + pinch * 0.35, y: cy - r * 0.78), control: top)
        path.addQuadCurve(to: CGPoint(x: cx + r * 0.78, y: cy - pinch * 0.35), control: CGPoint(x: cx + pinch, y: cy - pinch))
        path.addQuadCurve(to: CGPoint(x: cx + r * 0.78, y: cy + pinch * 0.35), control: right)
        path.addQuadCurve(to: CGPoint(x: cx + pinch * 0.35, y: cy + r * 0.78), control: CGPoint(x: cx + pinch, y: cy + pinch))
        path.addQuadCurve(to: CGPoint(x: cx - pinch * 0.35, y: cy + r * 0.78), control: bottom)
        path.addQuadCurve(to: CGPoint(x: cx - r * 0.78, y: cy + pinch * 0.35), control: CGPoint(x: cx - pinch, y: cy + pinch))
        path.addQuadCurve(to: CGPoint(x: cx - r * 0.78, y: cy - pinch * 0.35), control: left)
        path.addQuadCurve(to: CGPoint(x: cx - pinch * 0.35, y: cy - r * 0.78), control: CGPoint(x: cx - pinch, y: cy - pinch))
        path.closeSubpath()
        return path
    }
}

/// Soft cloud silhouette matching Pixel.
private struct SoftCloudShape: Shape {
    func path(in rect: CGRect) -> Path {
        let cx = rect.midX
        let cy = rect.midY
        let r = min(rect.width, rect.height) * 0.44
        let lobes = 6
        var path = Path()
        for i in 0..<lobes {
            let angle = (Double(i) / Double(lobes)) * 2.0 * .pi
            let lx = cx + r * 0.48 * CGFloat(cos(angle))
            let ly = cy + r * 0.48 * CGFloat(sin(angle))
            let lobeRect = CGRect(x: lx - r * 0.52, y: ly - r * 0.52, width: r * 1.04, height: r * 1.04)
            path.addEllipse(in: lobeRect)
        }
        return path
    }
}

private func roundedPolygonPath(points: [CGPoint], cornerRatio: CGFloat) -> Path {
    guard points.count >= 3 else { return Path() }
    var path = Path()
    for i in 0..<points.count {
        let prev = points[(i - 1 + points.count) % points.count]
        let curr = points[i]
        let next = points[(i + 1) % points.count]
        let start = CGPoint(x: curr.x + (prev.x - curr.x) * cornerRatio, y: curr.y + (prev.y - curr.y) * cornerRatio)
        let end = CGPoint(x: curr.x + (next.x - curr.x) * cornerRatio, y: curr.y + (next.y - curr.y) * cornerRatio)
        if i == 0 {
            path.move(to: start)
        } else {
            path.addLine(to: start)
        }
        path.addQuadCurve(to: end, control: curr)
    }
    path.closeSubpath()
    return path
}

/// Crisp vector Bot avatar matching RokBot organic matte silhouettes + tucked orbiting spark dot (zero capsule clipping).
private struct BotMiniAvatarView: View {
    let shape: String
    let colorHex: String
    let size: CGFloat

    var body: some View {
        let fill = Color(hex: colorHex)
        let bodySize = size * 0.86
        ZStack(alignment: .center) {
            silhouette(fill: fill, key: shape.lowercased())
                .frame(width: bodySize, height: bodySize)

            HStack(spacing: bodySize * 0.14) {
                Capsule()
                    .fill(.white)
                    .frame(width: bodySize * 0.14, height: bodySize * 0.34)
                Capsule()
                    .fill(.white)
                    .frame(width: bodySize * 0.14, height: bodySize * 0.34)
            }
        }
        .frame(width: size, height: size)
        .overlay(alignment: .topTrailing) {
            Circle()
                .fill(fill)
                .frame(width: max(2.5, size * 0.15), height: max(2.5, size * 0.15))
                .padding(.top, size * 0.04)
                .padding(.trailing, size * 0.04)
        }
    }

    @ViewBuilder
    private func silhouette(fill: Color, key: String) -> some View {
        switch key {
        case "hexagon", "hex":
            SoftHexagonShape().fill(fill)
        case "star", "spark", "sparkle", "clover", "diamond":
            SoftFourPointStarShape().fill(fill)
        case "cloud", "flower":
            SoftCloudShape().fill(fill)
        case "squircle", "square", "pebble", "tablet":
            RoundedRectangle(cornerRadius: size * 0.28, style: .continuous).fill(fill)
        default:
            Circle().fill(fill)
        }
    }
}

private extension Color {
    init(hex: String) {
        let cleaned = hex.trimmingCharacters(in: CharacterSet.alphanumerics.inverted)
        var int: UInt64 = 0
        Scanner(string: cleaned).scanHexInt64(&int)
        let r, g, b: UInt64
        switch cleaned.count {
        case 6:
            (r, g, b) = ((int >> 16) & 0xFF, (int >> 8) & 0xFF, int & 0xFF)
        default:
            (r, g, b) = (0x10, 0x84, 0xFE)
        }
        self.init(
            .sRGB,
            red: Double(r) / 255.0,
            green: Double(g) / 255.0,
            blue: Double(b) / 255.0,
            opacity: 1.0
        )
    }
}
