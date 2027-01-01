import AVFoundation
import AVKit
import ImageIO
import ObjectiveC
import Photos
import PhotosUI
import QuickLook
import RokBotCore
import SwiftUI
import UIKit
import UniformTypeIdentifiers

// MARK: - Unified Monochrome RokBot Capsule Toggle Style (Zero Teal, Haptics-Gated)

struct RokBotMonochromeToggleStyle: ToggleStyle {
    func makeBody(configuration: Configuration) -> some View {
        RokBotSwitchControl(configuration: configuration)
    }
}

private struct RokBotSwitchControl: View {
    let configuration: ToggleStyleConfiguration

    @Environment(\.colorScheme) private var scheme
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.botTint) private var botTint

    @State private var dragFraction: CGFloat? = nil
    @State private var isPressing: Bool = false
    @State private var lastSideWasOn: Bool? = nil
    @State private var scrollCancelled: Bool = false

    private let trackWidth: CGFloat = 50
    private let trackHeight: CGFloat = 28
    private let thumbRestWidth: CGFloat = 22
    private let thumbStretchedWidth: CGFloat = 26
    private let thumbPadding: CGFloat = 3

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        let fraction = dragFraction ?? (configuration.isOn ? 1.0 : 0.0)
        let isVisualOn = fraction >= 0.5

        let trackOn = botTint.enabled
            ? botTint.strong
            : (scheme == .dark ? Color(rokHex: "#F5F5F7") : Color(rokHex: "#141414"))
        let thumbOn = botTint.enabled
            ? botTint.onSolid
            : (scheme == .dark ? Color(rokHex: "#141414") : Color(rokHex: "#FFFFFF"))
        let trackColor = isVisualOn ? trackOn : p.switchTrackOff
        let thumbColor = isVisualOn ? thumbOn : p.switchThumbOff

        let thumbWidth = (isPressing || dragFraction != nil) ? thumbStretchedWidth : thumbRestWidth
        let travel = trackWidth - (thumbPadding * 2) - thumbWidth
        let thumbX = thumbPadding + fraction * travel

        HStack {
            configuration.label
            ZStack(alignment: .leading) {
                Capsule(style: .continuous)
                    .fill(trackColor)
                    .frame(width: trackWidth, height: trackHeight)
                    .overlay(
                        Capsule(style: .continuous)
                            .stroke(isVisualOn ? Color.clear : p.border, lineWidth: 1)
                    )
                    .animation(.easeInOut(duration: 0.14), value: isVisualOn)

                Capsule(style: .continuous)
                    .fill(thumbColor)
                    .frame(width: thumbWidth, height: thumbRestWidth)
                    .shadow(color: Color.black.opacity(scheme == .dark ? 0.35 : 0.14), radius: 2, y: 1)
                    .offset(x: thumbX)
                    .animation(.spring(response: 0.18, dampingFraction: 0.72), value: thumbWidth)
            }
            .frame(width: trackWidth, height: trackHeight)
            .opacity(isEnabled ? 1.0 : 0.5)
            .contentShape(Rectangle().size(width: 56, height: 38))
            .allowsHitTesting(isEnabled)
            .gesture(
                DragGesture(minimumDistance: 0, coordinateSpace: .local)
                    .onChanged { val in
                        guard isEnabled else { return }
                        if scrollCancelled { return }
                        if !isPressing {
                            isPressing = true
                            lastSideWasOn = configuration.isOn
                        }
                        if dragFraction == nil && abs(val.translation.height) > 8 && abs(val.translation.height) > abs(val.translation.width) {
                            scrollCancelled = true
                            isPressing = false
                            lastSideWasOn = nil
                            return
                        }
                        if abs(val.translation.width) >= 3 || dragFraction != nil {
                            let next = RokBotSwitchMath.dragFraction(
                                isInitiallyOn: configuration.isOn,
                                translationX: val.translation.width,
                                restTravel: trackWidth - (thumbPadding * 2) - thumbRestWidth
                            )
                            dragFraction = next
                            if let crossed = RokBotSwitchMath.crossedMidpoint(
                                previousIsOn: lastSideWasOn ?? configuration.isOn,
                                fraction: next
                            ) {
                                lastSideWasOn = crossed
                                RokBotHaptics.detent()
                            }
                        }
                    }
                    .onEnded { val in
                        defer {
                            scrollCancelled = false
                            lastSideWasOn = nil
                        }
                        guard isEnabled, !scrollCancelled else {
                            isPressing = false
                            dragFraction = nil
                            return
                        }
                        let restTravel = trackWidth - (thumbPadding * 2) - thumbRestWidth
                        let wasDrag = dragFraction != nil && abs(val.translation.width) >= 4
                        let targetOn = RokBotSwitchMath.resolvedTargetState(
                            isInitiallyOn: configuration.isOn,
                            dragFraction: dragFraction,
                            translationX: val.translation.width,
                            predictedEndTranslationX: val.predictedEndTranslation.width,
                            restTravel: restTravel
                        )
                        if !wasDrag {
                            RokBotHaptics.switchToggle()
                        } else if let prev = lastSideWasOn, prev != targetOn {
                            RokBotHaptics.detent()
                        }
                        withAnimation(.spring(response: 0.24, dampingFraction: 0.78)) {
                            isPressing = false
                            dragFraction = nil
                            configuration.isOn = targetOn
                        }
                    }
            )
            .accessibilityElement(children: .ignore)
            .accessibilityAddTraits(.isButton)
            .accessibilityValue(configuration.isOn ? L10n.t("已开启", "On") : L10n.t("已关闭", "Off"))
            .accessibilityAction {
                guard isEnabled else { return }
                RokBotHaptics.switchToggle()
                withAnimation(.spring(response: 0.24, dampingFraction: 0.78)) {
                    configuration.isOn.toggle()
                }
            }
        }
    }
}

struct RokBotToggleStyle: ToggleStyle {
    func makeBody(configuration: Configuration) -> some View {
        RokBotMonochromeToggleStyle().makeBody(configuration: configuration)
    }
}

// MARK: - BotHueTokens SwiftUI Environment Scopes

private struct BotTintEnvironmentKey: EnvironmentKey {
    static let defaultValue: BotTint = .disabled
}

private struct AuthorTintEnvironmentKey: EnvironmentKey {
    static let defaultValue: BotTint? = nil
}

extension EnvironmentValues {
    var botTint: BotTint {
        get { self[BotTintEnvironmentKey.self] }
        set { self[BotTintEnvironmentKey.self] = newValue }
    }

    var authorTint: BotTint? {
        get { self[AuthorTintEnvironmentKey.self] }
        set { self[AuthorTintEnvironmentKey.self] = newValue }
    }
}

private struct BotTintScopeModifier: ViewModifier {
    let agent: AgentSummary?
    let enabled: Bool
    @Environment(\.colorScheme) private var scheme

    func body(content: Content) -> some View {
        let isDark = scheme == .dark
        let effectiveEnabled = enabled && agent != nil && agent?.isGroup != true
        let pair = BotHueTokens.forAgent(agent, isDark: isDark)
        let tint = BotTint(
            hueId: pair.id,
            strong: pair.strong,
            onSolid: pair.onSolid,
            pale: pair.pale,
            enabled: effectiveEnabled
        )
        return content.environment(\.botTint, tint)
    }
}

private struct AuthorTintScopeModifier: ViewModifier {
    let speaker: AgentSummary?
    let enabled: Bool
    @Environment(\.colorScheme) private var scheme

    func body(content: Content) -> some View {
        let tint: BotTint?
        if enabled, let speaker {
            let pair = BotHueTokens.forAgent(speaker, isDark: scheme == .dark)
            tint = BotTint(
                hueId: pair.id,
                strong: pair.strong,
                onSolid: pair.onSolid,
                pale: pair.pale,
                enabled: true
            )
        } else {
            tint = nil
        }
        return content.environment(\.authorTint, tint)
    }
}

extension View {
    /// Applies 10-hue `BotHueTokens` for 1:1 chat screens (automatically disabled on Group chats).
    func botTintScope(agent: AgentSummary?, enabled: Bool) -> some View {
        modifier(BotTintScopeModifier(agent: agent, enabled: enabled))
    }

    /// Applies per-speaker `AuthorTint` inside Group chats.
    func authorTintScope(speaker: AgentSummary?, enabled: Bool = true) -> some View {
        modifier(AuthorTintScopeModifier(speaker: speaker, enabled: enabled))
    }
}

// MARK: - Palette Access

extension View {
    func rokPalette(_ scheme: ColorScheme) -> RokBotPalette {
        RokBotPalette.forScheme(scheme)
    }
}

// MARK: - Shared Tactile Motion Primitives & Button Styles

extension RokBotMotion {
    static let tactile = Animation.spring(response: 0.24, dampingFraction: 0.76)
    static let sheet = Animation.spring(response: 0.34, dampingFraction: 0.84)
    static let swipe = Animation.spring(response: 0.32, dampingFraction: 0.80)
}

/// Smooth hyperbolic rubber-band resistance past `limit` (preserves sign, zero hard clamping).
func rokBotRubberBand(_ delta: CGFloat, limit: CGFloat) -> CGFloat {
    guard limit > 0 else { return 0 }
    let absDelta = abs(delta)
    if absDelta <= limit { return delta }
    let excess = absDelta - limit
    let maxOvershoot = limit * 0.45
    let damped = limit + (maxOvershoot * excess) / (excess + maxOvershoot / 0.55)
    return delta >= 0 ? damped : -damped
}

struct RokBotTactileButtonStyle: ButtonStyle {
    var pressedScale: CGFloat = 0.95

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? pressedScale : 1.0)
            .animation(RokBotMotion.tactile, value: configuration.isPressed)
    }
}

struct RokBotRowPressStyle: ButtonStyle {
    var pressedScale: CGFloat = 0.985

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? pressedScale : 1.0)
            .animation(RokBotMotion.tactile, value: configuration.isPressed)
    }
}

// MARK: - Circle Icon Button (UX_SPEC §1.3 & §10)

struct CircleIconButton: View {
    let systemName: String
    let accessibilityLabel: String
    var tint: Color? = nil
    let action: () -> Void
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        Button {
            RokBotHaptics.lightClick()
            action()
        } label: {
            Image(systemName: systemName)
                .font(.system(size: 17, weight: .medium))
                .foregroundStyle(tint ?? p.textPrimary)
                .frame(width: RokBotSize.circleButton, height: RokBotSize.circleButton)
                .background(.ultraThinMaterial, in: Circle())
                .overlay(Circle().stroke(p.glassStroke, lineWidth: 0.75))
                .shadow(color: Color.black.opacity(scheme == .dark ? 0.06 : 0.04), radius: 6, y: 2)
                .contentShape(Rectangle().size(width: RokBotSize.minTouchTarget, height: RokBotSize.minTouchTarget))
        }
        .buttonStyle(RokBotTactileButtonStyle())
        .frame(minWidth: RokBotSize.minTouchTarget, minHeight: RokBotSize.minTouchTarget)
        .accessibilityLabel(accessibilityLabel)
    }
}

// MARK: - Card Group Container

struct RokBotCardGroup<Content: View>: View {
    @ViewBuilder let content: () -> Content
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        VStack(spacing: 0) {
            content()
        }
        .background(p.bgCard)
        .clipShape(RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous))
    }
}

struct RokBotDivider: View {
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        Rectangle()
            .fill(p.border)
            .frame(height: RokBotSize.divider)
            .padding(.leading, RokBotPad.dividerInset)
    }
}

struct ChevronGlyph: View {
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        Image(systemName: "chevron.right")
            .font(.system(size: 16, weight: .semibold))
            .foregroundStyle(p.textMuted)
            .frame(width: RokBotSize.chevronBox, height: RokBotSize.chevronBox)
    }
}

// MARK: - Agent & Group Avatar (Reactive Living Brand)

final class AvatarImageCache: @unchecked Sendable {
    static let shared = AvatarImageCache()
    private let cache: NSCache<NSString, UIImage> = {
        let c = NSCache<NSString, UIImage>()
        c.countLimit = 128
        c.totalCostLimit = 24 * 1024 * 1024
        return c
    }()
    private let lock = NSLock()
    private var trackedKeys: Set<String> = []

    func image(for key: String) -> UIImage? {
        cache.object(forKey: key as NSString)
    }

    func store(_ img: UIImage, for key: String, cost: Int? = nil) {
        let byteCost = cost ?? max(1, Int(img.size.width * img.size.height * img.scale * img.scale * 4))
        cache.setObject(img, forKey: key as NSString, cost: byteCost)
        lock.lock()
        trackedKeys.insert(key)
        lock.unlock()
    }

    func clear(for agentId: String) {
        lock.lock()
        let keys = trackedKeys.filter { $0.contains(agentId) }
        trackedKeys.subtract(keys)
        lock.unlock()
        for k in keys { cache.removeObject(forKey: k as NSString) }
    }

    func clearAll() {
        lock.lock()
        trackedKeys.removeAll()
        lock.unlock()
        cache.removeAllObjects()
    }
}

struct AgentAvatarView: View {
    let agent: AgentSummary
    var members: [AgentSummary] = []
    var size: CGFloat = RokBotSize.listAvatar
    var showRunningDot: Bool = false
    var dimmed: Bool = false
    var styleOverride: BotAvatarStyle? = nil
    var globalStyle: BotAvatarStyle = .orb
    var http: RokBotHTTPClient? = nil
    var livingState: BotLivingState? = nil
    var pokeCount: Int = 0

    @State private var loadedImage: UIImage?
    @State private var loadedImageKey: String?
    @State private var reloadEpoch: Int = 0
    @Environment(\.colorScheme) private var scheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase

    private var effectiveStyle: BotAvatarStyle {
        styleOverride ?? agent.explicitAvatarStyle ?? globalStyle
    }

    private var normalizedAvatarVersion: String? {
        guard let raw = agent.avatarVersion?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty,
              raw != "0",
              raw.lowercased() != "null" else { return nil }
        return raw
    }

    private var resolvedRemoteAvatarPath: String? {
        if let rawUrl = agent.avatarUrl?.trimmingCharacters(in: .whitespacesAndNewlines), !rawUrl.isEmpty {
            if let version = normalizedAvatarVersion, !rawUrl.contains("v=") {
                let sep = rawUrl.contains("?") ? "&" : "?"
                let encodedVer = version.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? version
                return "\(rawUrl)\(sep)v=\(encodedVer)"
            }
            return rawUrl
        }
        if let version = normalizedAvatarVersion, !agent.id.isEmpty {
            let encodedId = agent.id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? agent.id
            let encodedVer = version.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? version
            return "/avatars/\(encodedId)?v=\(encodedVer)"
        }
        return nil
    }

    private var cachedDataUrlImage: UIImage? {
        guard let raw = agent.avatarDataUrl, !raw.isEmpty else { return nil }
        let dataUrl = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !dataUrl.isEmpty else { return nil }
        return DataURLImageDecoder.cached(dataUrl)
    }

    private var remoteCacheKey: String? {
        guard let fetchPath = resolvedRemoteAvatarPath else { return nil }
        return "\(agent.id)|\(fetchPath)#\(normalizedAvatarVersion ?? "")|\(Int(size))"
    }

    private var cachedRemoteImage: UIImage? {
        guard let key = remoteCacheKey else { return nil }
        return AvatarImageCache.shared.image(for: key)
    }

    private var hasCustomAvatarSource: Bool {
        let hasDataUrl = (agent.avatarDataUrl?.isEmpty == false && agent.avatarDataUrl?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
        return hasDataUrl || resolvedRemoteAvatarPath != nil
    }

    private var avatarTaskId: String {
        "\(agent.id)-\(normalizedAvatarVersion ?? "")-\(agent.avatarUrl ?? "")-\(agent.avatarDataUrl?.utf8.count ?? 0)-\(Int(size))-\(dimmed ? 1 : 0)-\(reloadEpoch)"
    }

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        let matchedLoadedImage = (loadedImageKey == remoteCacheKey) ? loadedImage : nil
        let customImage = hasCustomAvatarSource ? (cachedDataUrlImage ?? cachedRemoteImage ?? matchedLoadedImage) : nil

        avatarContent(p: p, customImage: customImage)
        .onChange(of: dimmed) { oldValue, newValue in
            if oldValue && !newValue && hasCustomAvatarSource && customImage == nil {
                reloadEpoch &+= 1
            }
        }
        .onChange(of: scenePhase) { _, newValue in
            if newValue == .active && hasCustomAvatarSource && customImage == nil {
                reloadEpoch &+= 1
            }
        }
        .task(id: avatarTaskId) {
            if let raw = agent.avatarDataUrl, !raw.isEmpty {
                let rawDataUrl = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                if !rawDataUrl.isEmpty {
                    if let hit = DataURLImageDecoder.cached(rawDataUrl) {
                        loadedImage = hit
                        loadedImageKey = nil
                        return
                    }
                    await ChatScrollActivityMonitor.shared.waitUntilScrollSettles(settleNs: 90_000_000)
                    guard !Task.isCancelled else { return }
                    let maxPx = max(64, size * 3)
                    let decoded = await Task.detached(priority: .userInitiated) {
                        DataURLImageDecoder.decodeDownsampled(rawDataUrl, maxPixelSize: maxPx)
                    }.value
                    guard !Task.isCancelled else { return }
                    if let decoded {
                        DataURLImageDecoder.store(decoded, for: rawDataUrl)
                    }
                    loadedImage = decoded
                    loadedImageKey = nil
                    return
                }
            }
            guard let fetchPath = resolvedRemoteAvatarPath, let key = remoteCacheKey, let http else {
                loadedImage = nil
                loadedImageKey = nil
                return
            }
            if let cached = AvatarImageCache.shared.image(for: key) {
                loadedImage = cached
                loadedImageKey = key
                return
            }
            await ChatScrollActivityMonitor.shared.waitUntilScrollSettles(settleNs: 90_000_000)
            guard !Task.isCancelled else { return }
            let hostKey = await http.currentHostCacheKey()
            let diskKey = "avatar:\(hostKey):\(key)"
            let maxPx = max(64, size * 3)
            if let (diskImg, byteCount) = await Task.detached(priority: .userInitiated, operation: { () -> (UIImage, Int)? in
                guard let diskData = MediaDiskCache.shared.readImageData(forKey: diskKey),
                      let img = DataURLImageDecoder.decodeImageDataDownsampled(diskData, maxPixelSize: maxPx) else {
                    return nil
                }
                return (img, max(1, diskData.count))
            }).value {
                guard !Task.isCancelled else { return }
                AvatarImageCache.shared.store(diskImg, for: key, cost: byteCount)
                loadedImage = diskImg
                loadedImageKey = key
                return
            }
            if let data = try? await http.fetchAuthenticatedBytes(pathOrUrl: fetchPath) {
                guard !Task.isCancelled else { return }
                let img = await Task.detached(priority: .userInitiated) { () -> UIImage? in
                    MediaDiskCache.shared.writeImageData(data, forKey: diskKey)
                    return DataURLImageDecoder.decodeImageDataDownsampled(data, maxPixelSize: maxPx)
                }.value
                if let img {
                    AvatarImageCache.shared.store(img, for: key, cost: max(1, data.count))
                    loadedImage = img
                    loadedImageKey = key
                } else if loadedImageKey != key {
                    loadedImage = nil
                    loadedImageKey = nil
                }
            } else if loadedImageKey != key {
                loadedImage = nil
                loadedImageKey = nil
            }
        }
    }

    @ViewBuilder
    private func avatarContent(p: RokBotPalette, customImage: UIImage?) -> some View {
        ZStack(alignment: .bottomTrailing) {
            Group {
                // CRITICAL: Always honor custom avatarDataUrl / avatarUrl / synthesized /avatars/:id FIRST, clipped to clean circle!
                if let img = customImage {
                    Image(uiImage: img)
                        .resizable()
                        .scaledToFill()
                        .frame(width: size, height: size)
                        .clipShape(Circle())
                } else if agent.isGroup && !members.isEmpty {
                    GroupLivingMosaicView(
                        members: members,
                        globalStyle: globalStyle,
                        size: size,
                        http: http
                    )
                } else {
                    RokBotLivingAvatar(
                        style: effectiveStyle,
                        seed: agent.id,
                        name: agent.name,
                        shape: agent.avatarShape ?? "blob",
                        accentHex: agent.avatarColor,
                        size: size,
                        isActive: showRunningDot || agent.isRunning || agent.isComposingMessage,
                        livingState: livingState,
                        pokeCount: pokeCount
                    )
                }
            }
            .opacity(dimmed ? 0.6 : 1.0)

            if showRunningDot {
                Circle()
                    .fill(p.success)
                    .frame(width: RokBotSize.statusDot, height: RokBotSize.statusDot)
                    .overlay(Circle().stroke(p.bgPaper, lineWidth: RokBotSize.statusDotRing))
                    .offset(x: 1, y: 1)
            }
        }
    }
}

struct UserProfileAvatarView: View {
    let name: String
    let dataUrl: String?
    var size: CGFloat = RokBotSize.circleButton

    @State private var decodedImage: UIImage?

    var body: some View {
        let displayImg = dataUrl.flatMap { DataURLImageDecoder.cached($0) } ?? decodedImage
        Group {
            if let img = displayImg {
                Image(uiImage: img)
                    .resizable()
                    .scaledToFill()
            } else {
                ZStack {
                    LinearGradient(
                        colors: [Color(rokHex: "#4F46E5"), Color(rokHex: "#2563EB")],
                        startPoint: .topLeading,
                        endPoint: .bottomTrailing
                    )
                    Text(Hashing.avatarInitials(for: name))
                        .font(.system(size: size * 0.42, weight: .bold, design: .rounded))
                        .foregroundStyle(.white)
                }
            }
        }
        .frame(width: size, height: size)
        .clipShape(Circle())
        .task(id: dataUrl) {
            guard let dataUrl, !dataUrl.isEmpty else {
                decodedImage = nil
                return
            }
            if let hit = DataURLImageDecoder.cached(dataUrl) {
                decodedImage = hit
                return
            }
            let maxPx = max(64, size * 3)
            let img = await Task.detached(priority: .userInitiated) {
                DataURLImageDecoder.decodeDownsampled(dataUrl, maxPixelSize: maxPx)
            }.value
            if let img {
                DataURLImageDecoder.store(img, for: dataUrl)
            }
            decodedImage = img
        }
    }
}

enum DataURLImageDecoder {
    // NSCache is documented thread-safe for concurrent get/set across background decode tasks.
    nonisolated(unsafe) private static let cache: NSCache<NSString, UIImage> = {
        let c = NSCache<NSString, UIImage>()
        c.totalCostLimit = 32 * 1024 * 1024
        c.countLimit = 64
        return c
    }()

    private static func cacheKey(for dataUrl: String) -> NSString {
        NSString(string: "\(dataUrl.utf8.count):\(dataUrl.prefix(64)):\(dataUrl.suffix(32))")
    }

    static func cached(_ dataUrl: String) -> UIImage? {
        cache.object(forKey: cacheKey(for: dataUrl))
    }

    static func store(_ img: UIImage, for dataUrl: String) {
        let key = cacheKey(for: dataUrl)
        let cost = max(1, Int(img.size.width * img.size.height * img.scale * img.scale * 4))
        cache.setObject(img, forKey: key, cost: cost)
    }

    static func decode(_ dataUrl: String) -> UIImage? {
        let key = cacheKey(for: dataUrl)
        if let hit = cache.object(forKey: key) { return hit }
        guard let comma = dataUrl.firstIndex(of: ",") else { return nil }
        let b64 = String(dataUrl[dataUrl.index(after: comma)...])
        guard let data = Data(base64Encoded: b64, options: .ignoreUnknownCharacters), let img = UIImage(data: data) else { return nil }
        cache.setObject(img, forKey: key, cost: max(1, data.count))
        return img
    }

    static func decodeImageDataDownsampled(_ data: Data, maxPixelSize: CGFloat = 960) -> UIImage? {
        let srcOpts = [kCGImageSourceShouldCache: false] as CFDictionary
        guard let source = CGImageSourceCreateWithData(data as CFData, srcOpts) else {
            return UIImage(data: data)
        }
        let thumbOpts: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
        ]
        if let cg = CGImageSourceCreateThumbnailAtIndex(source, 0, thumbOpts as CFDictionary) {
            return UIImage(cgImage: cg)
        }
        return UIImage(data: data)
    }

    static func decodeDownsampled(_ dataUrl: String, maxPixelSize: CGFloat = 960) -> UIImage? {
        guard let comma = dataUrl.firstIndex(of: ",") else { return nil }
        let b64 = String(dataUrl[dataUrl.index(after: comma)...])
        guard let data = Data(base64Encoded: b64, options: .ignoreUnknownCharacters) else { return nil }
        return decodeImageDataDownsampled(data, maxPixelSize: maxPixelSize)
    }

    static func decodeFileDownsampled(path: String, maxPixelSize: CGFloat = 960) -> UIImage? {
        let url = URL(fileURLWithPath: path)
        let srcOpts = [kCGImageSourceShouldCache: false] as CFDictionary
        if let source = CGImageSourceCreateWithURL(url as CFURL, srcOpts) {
            let thumbOpts: [CFString: Any] = [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceShouldCacheImmediately: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
            ]
            if let cg = CGImageSourceCreateThumbnailAtIndex(source, 0, thumbOpts as CFDictionary) {
                return UIImage(cgImage: cg)
            }
        }
        return UIImage(contentsOfFile: path)
    }

    static func clearCache() {
        cache.removeAllObjects()
    }
}

// MARK: - Formatting Helpers (UX_SPEC §3.3, §4.2, §10)

@MainActor
enum RokBotDateFormatter {
    private static var cachedFormatters: [String: DateFormatter] = [:]

    private static func formatter(format: String, timeZone: TimeZone) -> DateFormatter {
        let key = "\(format)|\(timeZone.identifier)"
        if let hit = cachedFormatters[key] { return hit }
        let f = DateFormatter()
        f.timeZone = timeZone
        f.dateFormat = format
        cachedFormatters[key] = f
        return f
    }

    static func listTime(_ ms: Double, timeZone: TimeZone = .current) -> String {
        guard ms > 0 else { return "" }
        let date = Date(timeIntervalSince1970: ms / 1000)
        var cal = Calendar.current
        cal.timeZone = timeZone

        if cal.isDateInToday(date) {
            return formatter(format: "HH:mm", timeZone: timeZone).string(from: date)
        }
        if cal.isDateInYesterday(date) {
            return L10n.t("昨天", "Yesterday")
        }
        let now = Date()
        if let days = cal.dateComponents([.day], from: date, to: now).day, days >= 0 && days < 7 {
            return formatter(format: "EEEE", timeZone: timeZone).string(from: date)
        }
        let fmt = cal.component(.year, from: date) == cal.component(.year, from: now) ? "M/d" : "yyyy/M/d"
        return formatter(format: fmt, timeZone: timeZone).string(from: date)
    }

    static func chatSeparator(_ ms: Double, timeZone: TimeZone = .current) -> String {
        let date = Date(timeIntervalSince1970: ms / 1000)
        var cal = Calendar.current
        cal.timeZone = timeZone
        let timeStr = formatter(format: "HH:mm", timeZone: timeZone).string(from: date)

        if cal.isDateInToday(date) {
            return "\(L10n.t("今天", "Today")) \(timeStr)"
        }
        if cal.isDateInYesterday(date) {
            return "\(L10n.t("昨天", "Yesterday")) \(timeStr)"
        }
        return formatter(format: "M/d HH:mm", timeZone: timeZone).string(from: date)
    }

    static func exactHourMinute(_ ms: Double, timeZone: TimeZone = .current) -> String {
        formatter(format: "HH:mm", timeZone: timeZone).string(from: Date(timeIntervalSince1970: ms / 1000))
    }
}

// MARK: - Interactive AdjustPhotoSheet (Circular Crop + Pan/Pinch/Slider 1.0x-5.0x -> 256x256 PNG)

struct AdjustPhotoSheet: View {
    var title: String = L10n.t("调整头像", "Adjust Photo")
    var initialImage: UIImage? = nil
    var onConfirm: (_ pngBase64: String, _ croppedImage: UIImage) -> Void
    var onCancel: (() -> Void)? = nil

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme

    @State private var sourceImage: UIImage?
    @State private var pickerItem: PhotosPickerItem?
    @State private var zoom: CGFloat = 1.0
    @State private var pinchStartZoom: CGFloat? = nil
    @State private var pinchStartOffset: CGSize = .zero
    @State private var offset: CGSize = .zero
    @State private var lastOffset: CGSize = .zero
    @State private var isDraggingOrPinching: Bool = false
    @State private var isExporting: Bool = false
    @State private var errorMessage: String?

    private let viewportSize: CGFloat = 272
    private let containerPadding: CGFloat = 36

    init(
        title: String = L10n.t("调整头像", "Adjust Photo"),
        initialImage: UIImage? = nil,
        onConfirm: @escaping (_ pngBase64: String, _ croppedImage: UIImage) -> Void,
        onCancel: (() -> Void)? = nil
    ) {
        self.title = title
        self.initialImage = initialImage
        self.onConfirm = onConfirm
        self.onCancel = onCancel
        _sourceImage = State(initialValue: initialImage)
    }

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        NavigationStack {
            VStack(spacing: 20) {
                Spacer(minLength: 8)

                if let image = sourceImage {
                    cropViewport(image: image, palette: p)
                    zoomControls(image: image, palette: p)
                } else {
                    emptyPickerPlaceholder(palette: p)
                }

                if let errorMessage {
                    Text(errorMessage)
                        .font(.footnote)
                        .foregroundStyle(p.danger)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 24)
                }

                Spacer(minLength: 8)

                actionBar(palette: p)
            }
            .padding(.horizontal, 20)
            .padding(.bottom, 20)
            .background(p.bgPaper.ignoresSafeArea())
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.t("取消", "Cancel")) {
                        onCancel?()
                        dismiss()
                    }
                }
                if sourceImage != nil {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button(L10n.t("重置", "Reset")) {
                            let prev = zoom
                            if AvatarCropMath.didSnapToBaseZoom(previousZoom: prev, newZoom: 1.0) {
                                RokBotHaptics.detent()
                            } else {
                                RokBotHaptics.tick()
                            }
                            withAnimation(.spring(response: 0.28, dampingFraction: 0.8)) {
                                zoom = 1.0
                                offset = .zero
                                lastOffset = .zero
                                pinchStartZoom = nil
                            }
                        }
                    }
                }
            }
            .onChange(of: pickerItem) { _, newItem in
                guard let newItem else { return }
                Task { await loadPickedPhoto(newItem) }
            }
        }
    }

    private func cropViewport(image: UIImage, palette p: RokBotPalette) -> some View {
        let normalized = image.normalizedUpOrientation()
        let imgW = max(1, Int(normalized.size.width * normalized.scale))
        let imgH = max(1, Int(normalized.size.height * normalized.scale))
        let minEdge = CGFloat(min(imgW, imgH))
        let baseScale = viewportSize / minEdge
        let displayW = CGFloat(imgW) * baseScale
        let displayH = CGFloat(imgH) * baseScale
        let containerSize = viewportSize + containerPadding

        return ZStack {
            Color.black.opacity(0.9)

            Image(uiImage: normalized)
                .resizable()
                .frame(width: displayW, height: displayH)
                .scaleEffect(zoom)
                .offset(offset)

            // Dimmed outer mask with crisp circular cutout
            Canvas { ctx, size in
                let rect = CGRect(origin: .zero, size: size)
                var maskPath = Path(rect)
                let circleRect = CGRect(
                    x: (size.width - viewportSize) / 2,
                    y: (size.height - viewportSize) / 2,
                    width: viewportSize,
                    height: viewportSize
                )
                maskPath.addEllipse(in: circleRect)
                ctx.fill(maskPath, with: .color(Color.black.opacity(0.55)), style: FillStyle(eoFill: true))
                ctx.stroke(Path(ellipseIn: circleRect), with: .color(Color.white.opacity(0.9)), lineWidth: 2)
            }
            .allowsHitTesting(false)

            // Floating % zoom readout pill
            VStack {
                HStack {
                    Spacer()
                    Text(AvatarCropMath.zoomPercentageText(zoom))
                        .font(.system(size: 12, weight: .semibold, design: .monospaced))
                        .monospacedDigit()
                        .foregroundStyle(.white)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 4)
                        .background(Color.black.opacity(0.62))
                        .clipShape(Capsule())
                        .overlay(Capsule().stroke(Color.white.opacity(0.18), lineWidth: 1))
                }
                .padding(10)
                Spacer()
            }
            .allowsHitTesting(false)
        }
        .frame(width: containerSize, height: containerSize)
        .clipShape(RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous))
        .contentShape(Rectangle())
        .gesture(
            SpatialTapGesture(count: 2)
                .onEnded { value in
                    let prevZoom = zoom
                    let targetZoom = AvatarCropMath.nextDoubleTapZoom(currentZoom: prevZoom)
                    let focalX = value.location.x - containerSize / 2.0
                    let focalY = value.location.y - containerSize / 2.0
                    let next = targetZoom <= AvatarCropMath.minZoom
                        ? (zoom: AvatarCropMath.minZoom, offsetX: CGFloat(0), offsetY: CGFloat(0))
                        : AvatarCropMath.focalZoomPose(
                            imageWidth: imgW,
                            imageHeight: imgH,
                            currentZoom: prevZoom,
                            currentOffsetX: offset.width,
                            currentOffsetY: offset.height,
                            targetZoom: targetZoom,
                            focalX: focalX,
                            focalY: focalY,
                            viewportSize: viewportSize,
                            allowRubberBand: false
                        )
                    if AvatarCropMath.didSnapToBaseZoom(previousZoom: prevZoom, newZoom: next.zoom) {
                        RokBotHaptics.detent()
                    } else {
                        RokBotHaptics.tick()
                    }
                    withAnimation(.spring(response: 0.30, dampingFraction: 0.78)) {
                        zoom = next.zoom
                        offset = CGSize(width: next.offsetX, height: next.offsetY)
                        lastOffset = offset
                    }
                }
        )
        .simultaneousGesture(
            DragGesture(coordinateSpace: .local)
                .onChanged { value in
                    isDraggingOrPinching = true
                    let candidateX = lastOffset.width + value.translation.width
                    let candidateY = lastOffset.height + value.translation.height
                    let rubber = AvatarCropMath.rubberBandPose(
                        imageWidth: imgW,
                        imageHeight: imgH,
                        zoom: zoom,
                        offsetX: candidateX,
                        offsetY: candidateY,
                        viewportSize: viewportSize
                    )
                    offset = CGSize(width: rubber.offsetX, height: rubber.offsetY)
                }
                .onEnded { _ in
                    isDraggingOrPinching = false
                    let clamped = AvatarCropMath.clampPose(
                        imageWidth: imgW,
                        imageHeight: imgH,
                        zoom: zoom,
                        offsetX: offset.width,
                        offsetY: offset.height,
                        viewportSize: viewportSize
                    )
                    withAnimation(.spring(response: 0.32, dampingFraction: 0.78)) {
                        zoom = clamped.zoom
                        offset = CGSize(width: clamped.offsetX, height: clamped.offsetY)
                    }
                    lastOffset = CGSize(width: clamped.offsetX, height: clamped.offsetY)
                }
        )
        .simultaneousGesture(
            MagnifyGesture()
                .onChanged { value in
                    isDraggingOrPinching = true
                    if pinchStartZoom == nil {
                        pinchStartZoom = zoom
                        pinchStartOffset = offset
                    }
                    let startZ = pinchStartZoom ?? zoom
                    let focalX = value.startLocation.x - containerSize / 2.0
                    let focalY = value.startLocation.y - containerSize / 2.0
                    let pose = AvatarCropMath.focalZoomPose(
                        imageWidth: imgW,
                        imageHeight: imgH,
                        currentZoom: startZ,
                        currentOffsetX: pinchStartOffset.width,
                        currentOffsetY: pinchStartOffset.height,
                        targetZoom: startZ * value.magnification,
                        focalX: focalX,
                        focalY: focalY,
                        viewportSize: viewportSize,
                        allowRubberBand: true
                    )
                    zoom = pose.zoom
                    offset = CGSize(width: pose.offsetX, height: pose.offsetY)
                }
                .onEnded { _ in
                    isDraggingOrPinching = false
                    let startZ = pinchStartZoom ?? zoom
                    pinchStartZoom = nil
                    let clamped = AvatarCropMath.clampPose(
                        imageWidth: imgW,
                        imageHeight: imgH,
                        zoom: zoom,
                        offsetX: offset.width,
                        offsetY: offset.height,
                        viewportSize: viewportSize
                    )
                    if AvatarCropMath.didSnapToBaseZoom(previousZoom: startZ, newZoom: clamped.zoom) {
                        RokBotHaptics.detent()
                    }
                    withAnimation(.spring(response: 0.32, dampingFraction: 0.78)) {
                        zoom = clamped.zoom
                        offset = CGSize(width: clamped.offsetX, height: clamped.offsetY)
                    }
                    lastOffset = CGSize(width: clamped.offsetX, height: clamped.offsetY)
                }
        )
    }

    private func zoomControls(image: UIImage, palette p: RokBotPalette) -> some View {
        let normalized = image.normalizedUpOrientation()
        let imgW = max(1, Int(normalized.size.width * normalized.scale))
        let imgH = max(1, Int(normalized.size.height * normalized.scale))

        return VStack(spacing: 8) {
            HStack(spacing: 12) {
                Button {
                    applyZoom(zoom - 0.25, imgW: imgW, imgH: imgH)
                } label: {
                    Image(systemName: "minus.magnifyingglass")
                        .foregroundStyle(p.textSecondary)
                }
                .buttonStyle(.plain)

                Slider(
                    value: Binding(
                        get: { Double(zoom) },
                        set: { applyZoom(CGFloat($0), imgW: imgW, imgH: imgH) }
                    ),
                    in: Double(AvatarCropMath.minZoom)...Double(AvatarCropMath.maxZoom)
                )
                .tint(p.accent)

                Button {
                    applyZoom(zoom + 0.25, imgW: imgW, imgH: imgH)
                } label: {
                    Image(systemName: "plus.magnifyingglass")
                        .foregroundStyle(p.textSecondary)
                }
                .buttonStyle(.plain)
            }
            Text("\(AvatarCropMath.zoomPercentageText(zoom)) · \(String(format: "%.1fx", zoom))")
                .font(.caption.monospacedDigit())
                .foregroundStyle(p.textMuted)
        }
        .padding(.horizontal, 8)
    }

    private func emptyPickerPlaceholder(palette p: RokBotPalette) -> some View {
        let size = viewportSize
        return PhotosPicker(selection: $pickerItem, matching: .images) {
            VStack(spacing: 12) {
                Image(systemName: "photo.on.rectangle.angled")
                    .font(.system(size: 38, weight: .light))
                    .foregroundStyle(p.textSecondary)
                Text(L10n.t("从相册选择照片", "Choose a Photo"))
                    .font(.headline)
                    .foregroundStyle(p.textPrimary)
                Text(L10n.t("支持拖动与双指缩放（1.0x–5.0x）", "Pan and pinch to zoom (1.0x–5.0x)"))
                    .font(.caption)
                    .foregroundStyle(p.textMuted)
            }
            .frame(width: size, height: size)
            .background(p.bgSurface2)
            .clipShape(Circle())
            .overlay(Circle().stroke(p.border, style: StrokeStyle(lineWidth: 1.5, dash: [6, 4])))
        }
        .buttonStyle(.plain)
    }

    private func actionBar(palette p: RokBotPalette) -> some View {
        let hasSourceImage = sourceImage != nil
        let pickerLabelText = hasSourceImage ? L10n.t("换一张", "Change") : L10n.t("选择图片", "Choose Photo")
        return HStack(spacing: 12) {
            PhotosPicker(selection: $pickerItem, matching: .images) {
                Text(pickerLabelText)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(p.textPrimary)
                    .frame(maxWidth: .infinity)
                    .frame(height: 46)
                    .background(p.bgSurface2)
                    .clipShape(Capsule())
            }
            .buttonStyle(.plain)

            Button {
                exportAndConfirm()
            } label: {
                Group {
                    if isExporting {
                        ProgressView().tint(p.accentText)
                    } else {
                        Text(L10n.t("完成", "Use Photo"))
                            .font(.subheadline.weight(.bold))
                            .foregroundStyle(hasSourceImage ? p.accentText : p.textMuted)
                    }
                }
                .frame(maxWidth: .infinity)
                .frame(height: 46)
                .background(hasSourceImage ? p.accent : p.bgSurface2)
                .clipShape(Capsule())
            }
            .buttonStyle(.plain)
            .disabled(!hasSourceImage || isExporting)
        }
    }

    private func applyZoom(_ raw: CGFloat, imgW: Int, imgH: Int) {
        let prevZoom = zoom
        let clamped = AvatarCropMath.clampPose(
            imageWidth: imgW,
            imageHeight: imgH,
            zoom: raw,
            offsetX: offset.width,
            offsetY: offset.height,
            viewportSize: viewportSize
        )
        if AvatarCropMath.didSnapToBaseZoom(previousZoom: prevZoom, newZoom: clamped.zoom) {
            RokBotHaptics.detent()
        }
        zoom = clamped.zoom
        offset = CGSize(width: clamped.offsetX, height: clamped.offsetY)
        lastOffset = offset
    }

    private func loadPickedPhoto(_ item: PhotosPickerItem) async {
        errorMessage = nil
        guard let data = try? await item.loadTransferable(type: Data.self) else {
            errorMessage = L10n.t("无法打开此图片，请重新选择", "Couldn't open this photo. Choose another.")
            return
        }
        if data.count > AvatarCropMath.maxSourceBytes {
            errorMessage = L10n.t("请选择小于 25 MB 的图片", "Choose a photo under 25 MB.")
            return
        }
        guard let decoded = UIImage(data: data) else {
            errorMessage = L10n.t("无法解析此图片，请重新选择", "Couldn't open this photo. Choose another.")
            return
        }
        sourceImage = decoded.normalizedUpOrientation()
        zoom = 1.0
        offset = .zero
        lastOffset = .zero
    }

    private func exportAndConfirm() {
        guard let image = sourceImage else { return }
        isExporting = true
        errorMessage = nil
        let currentZoom = zoom
        let currentOffset = offset
        let vp = viewportSize

        Task {
            let result = Self.renderSquareAvatarPNG(
                source: image,
                zoom: currentZoom,
                offset: currentOffset,
                viewportSize: vp,
                outputSize: AvatarCropMath.outputSizePx
            )
            isExporting = false
            switch result {
            case .success(let (b64, preview)):
                RokBotHaptics.confirm()
                onConfirm(b64, preview)
                dismiss()
            case .failure(let err):
                RokBotHaptics.reject()
                errorMessage = err.localizedDescription
            }
        }
    }

    static func renderSquareAvatarPNG(
        source: UIImage,
        zoom: CGFloat,
        offset: CGSize,
        viewportSize: CGFloat,
        outputSize: Int = AvatarCropMath.outputSizePx
    ) -> Result<(String, UIImage), Error> {
        let oriented = source.normalizedUpOrientation()
        guard let cgImage = oriented.cgImage else {
            return .failure(RokBotError.validation(L10n.t("图片处理失败", "Failed to process image")))
        }
        let bounds = AvatarCropMath.computeSourceCropBounds(
            imageWidth: cgImage.width,
            imageHeight: cgImage.height,
            zoom: zoom,
            offsetX: offset.width,
            offsetY: offset.height,
            viewportSize: viewportSize
        )
        guard let cropped = cgImage.cropping(to: bounds.cgRect) else {
            return .failure(RokBotError.validation(L10n.t("图片裁剪失败", "Failed to crop image")))
        }
        let targetSize = CGSize(width: outputSize, height: outputSize)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1.0
        format.opaque = false
        let renderer = UIGraphicsImageRenderer(size: targetSize, format: format)
        let finalImg = renderer.image { _ in
            UIImage(cgImage: cropped).draw(in: CGRect(origin: .zero, size: targetSize))
        }
        guard let pngData = finalImg.pngData() else {
            return .failure(RokBotError.validation(L10n.t("PNG 编码失败", "Failed to encode PNG")))
        }
        if pngData.count > AvatarCropMath.maxUploadBytes {
            return .failure(RokBotError.fileTooLarge(L10n.t("裁剪后的图片超过 5 MB 限制", "Cropped image exceeds the 5 MB upload limit.")))
        }
        return .success((pngData.base64EncodedString(), finalImg))
    }
}

private extension UIImage {
    func normalizedUpOrientation() -> UIImage {
        if imageOrientation == .up { return self }
        let format = UIGraphicsImageRendererFormat()
        format.scale = scale
        let renderer = UIGraphicsImageRenderer(size: size, format: format)
        return renderer.image { _ in
            draw(in: CGRect(origin: .zero, size: size))
        }
    }
}

// MARK: - RokBotSwitch (Monochrome Toggle Wrapper)

struct RokBotSwitch: View {
    let label: String
    var subtitle: String? = nil
    @Binding var isOn: Bool

    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        Toggle(isOn: $isOn) {
            VStack(alignment: .leading, spacing: 2) {
                Text(label)
                    .font(.system(size: 14.5, weight: .medium))
                    .foregroundStyle(p.textPrimary)
                if let subtitle, !subtitle.isEmpty {
                    Text(subtitle)
                        .font(.system(size: 12))
                        .foregroundStyle(p.textSecondary)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .toggleStyle(RokBotMonochromeToggleStyle())
    }
}

// MARK: - RokBotSegmentedTabs (Matched-Geometry Spring Pill Indicator)

struct RokBotSegmentedTabOption<Value: Hashable>: Identifiable {
    let value: Value
    let label: String
    var id: Value { value }

    init(value: Value, label: String) {
        self.value = value
        self.label = label
    }
}

struct RokBotSegmentedTabs<Value: Hashable>: View {
    let options: [RokBotSegmentedTabOption<Value>]
    @Binding var selection: Value
    var accentColor: Color? = nil
    var isCompact: Bool = false

    @Namespace private var pillNamespace
    @Environment(\.colorScheme) private var scheme
    @Environment(\.botTint) private var botTint

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        let activeFill = accentColor ?? (botTint.enabled ? botTint.strong : p.bgCard)
        let activeInk: Color = (accentColor != nil || botTint.enabled)
            ? (botTint.enabled && accentColor == nil ? botTint.onSolid : .white)
            : p.textPrimary

        HStack(spacing: 3) {
            ForEach(options) { option in
                let selected = selection == option.value
                Button {
                    guard selection != option.value else { return }
                    RokBotHaptics.tick()
                    withAnimation(.spring(response: 0.34, dampingFraction: 0.82)) {
                        selection = option.value
                    }
                } label: {
                    Text(option.label)
                        .font(.system(size: isCompact ? 12 : 13.5, weight: selected ? .semibold : .medium))
                        .foregroundStyle(selected ? activeInk : p.textSecondary)
                        .lineLimit(1)
                        .frame(maxWidth: .infinity)
                        .padding(.horizontal, isCompact ? 10 : 12)
                        .frame(height: isCompact ? 30 : 34)
                        .background {
                            if selected {
                                Capsule(style: .continuous)
                                    .fill(activeFill)
                                    .matchedGeometryEffect(id: "rokbot-segmented-pill", in: pillNamespace)
                                    .shadow(color: p.shadowAmbient, radius: 3, y: 1)
                            }
                        }
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
            }
        }
        .padding(3)
        .background(p.bgSurface2)
        .clipShape(Capsule(style: .continuous))
        .overlay(
            Capsule(style: .continuous)
                .stroke(p.border.opacity(0.75), lineWidth: 0.8)
        )
    }
}

// MARK: - Shared Attachment Stream Helpers, Progressive Image Loader & Cached Range Video Loader

func resolveAttachmentStreamRequest(
    att: AttachmentRef,
    agentId: String,
    http: RokBotHTTPClient,
    download: Bool = false,
    maxWidth: Int? = nil
) async -> (url: URL, headers: [String: String])? {
    await http.resolveAttachmentStreamRequest(
        att: att,
        agentId: agentId,
        download: download,
        maxWidth: maxWidth
    )
}

func isValidatedAttachmentStreamURL(_ url: URL, http: RokBotHTTPClient?) async -> Bool {
    if url.isFileURL { return true }
    guard let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else {
        return false
    }
    if let http, await http.isPairedHostURL(url) {
        return true
    }
    return ChatViewModel.isAllowedLinkPreviewURL(url)
        && ChatViewModel.resolvesToAllowedPublicAddress(url)
}

func makeStreamingAVPlayer(
    url: URL,
    headers: [String: String],
    http: RokBotHTTPClient? = nil
) async -> AVPlayer? {
    guard await isValidatedAttachmentStreamURL(url, http: http) else {
        return nil
    }
    var effectiveHeaders = headers
    if !url.isFileURL {
        let isPaired = if let http { await http.isPairedHostURL(url) } else { false }
        if !isPaired {
            effectiveHeaders = headers.filter {
                let k = $0.key.lowercased()
                return k != "authorization"
                    && k != "x-rokbot-admin-password"
                    && k != "cookie"
                    && k != "cookie2"
            }
        }
    }
    let options: [String: Any] = effectiveHeaders.isEmpty ? [:] : ["AVURLAssetHTTPHeaderFieldsKey": effectiveHeaders]
    let asset = AVURLAsset(url: url, options: options)
    return AVPlayer(playerItem: AVPlayerItem(asset: asset))
}

enum ProgressiveImageLoader {
    private static let fallbackSession: URLSession = {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 25
        cfg.timeoutIntervalForResource = 60
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        cfg.httpShouldSetCookies = false
        cfg.httpCookieAcceptPolicy = .never
        cfg.waitsForConnectivity = false
        return URLSession(
            configuration: cfg,
            delegate: ChatViewModel.LinkPreviewSessionDelegate.shared,
            delegateQueue: nil
        )
    }()

    nonisolated static func load(
        url: URL,
        headers: [String: String],
        maxPixelSize: CGFloat,
        http: RokBotHTTPClient? = nil,
        session: URLSession? = nil,
        onProgressiveUpdate: (@MainActor (UIImage) -> Void)? = nil
    ) async -> (image: UIImage, rawData: Data)? {
        let fm = FileManager.default
        let tempFile = fm.temporaryDirectory.appendingPathComponent("rokbot_img_\(UUID().uuidString).tmp")
        defer { try? fm.removeItem(at: tempFile) }

        if let http {
            let isPaired = await http.isPairedHostURL(url)
            if !isPaired {
                guard ChatViewModel.isAllowedLinkPreviewURL(url),
                      ChatViewModel.resolvesToAllowedPublicAddress(url) else {
                    return nil
                }
            }
            guard let res = try? await http.downloadURLToTempFile(
                url: url,
                headers: isPaired ? headers : [:],
                destinationURL: tempFile,
                timeout: 25
            ), (200...299).contains(res.statusCode) else {
                return nil
            }
        } else {
            let skipDNSCheck = (session != nil)
            guard ChatViewModel.isAllowedLinkPreviewURL(url),
                  (skipDNSCheck || ChatViewModel.resolvesToAllowedPublicAddress(url)) else {
                return nil
            }
            guard let data = await ChatViewModel.ProgressiveImageFetchPolicy.fetchFallbackData(
                url: url,
                headers: headers,
                session: session ?? Self.fallbackSession,
                skipDNSCheck: skipDNSCheck
            ) else {
                return nil
            }
            try? data.write(to: tempFile, options: .atomic)
        }

        guard !Task.isCancelled else { return nil }
        let result = await Task.detached(priority: .utility) { () -> (UIImage, Data)? in
            let sourceOpts: [CFString: Any] = [kCGImageSourceShouldCache: false]
            let thumbOpts: [CFString: Any] = [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceShouldCacheImmediately: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
            ]
            let image: UIImage?
            if let source = CGImageSourceCreateWithURL(tempFile as CFURL, sourceOpts as CFDictionary),
               let cg = CGImageSourceCreateThumbnailAtIndex(source, 0, thumbOpts as CFDictionary) {
                image = UIImage(cgImage: cg)
            } else {
                image = UIImage(contentsOfFile: tempFile.path)
            }
            guard let image,
                  let rawData = try? Data(contentsOf: tempFile, options: .mappedIfSafe),
                  !rawData.isEmpty else {
                return nil
            }
            return (image, rawData)
        }.value
        guard let result, !Task.isCancelled else { return nil }
        return result
    }
}

private nonisolated(unsafe) var associatedResourceLoaderKey: UInt8 = 0

final class StreamingMediaResourceLoader: NSObject, AVAssetResourceLoaderDelegate, @unchecked Sendable {
    let queue = DispatchQueue(label: "dev.rokbot.media.loader")

    private let cacheKey: String
    private let fileExtension: String
    private let httpURL: URL?
    private let httpHeaders: [String: String]
    private let agentId: String
    private let rawPath: String
    private let http: RokBotHTTPClient
    private let taskLock = NSLock()
    private var activeTasks: [ObjectIdentifier: Task<Void, Never>] = [:]
    private var resolvedChunkPath: String?
    private var forceChunkFallback = false

    init(
        cacheKey: String,
        fileExtension: String,
        httpURL: URL?,
        httpHeaders: [String: String],
        agentId: String,
        rawPath: String,
        http: RokBotHTTPClient
    ) {
        self.cacheKey = cacheKey
        self.fileExtension = fileExtension
        self.httpURL = httpURL
        self.httpHeaders = httpHeaders
        self.agentId = agentId
        self.rawPath = rawPath
        self.http = http
    }

    private func storeTask(_ task: Task<Void, Never>, for reqId: ObjectIdentifier) {
        taskLock.withLock { activeTasks[reqId] = task }
    }

    private func removeTask(for reqId: ObjectIdentifier) -> Task<Void, Never>? {
        taskLock.withLock { activeTasks.removeValue(forKey: reqId) }
    }

    private func setResolvedChunkPath(_ path: String) {
        taskLock.withLock { resolvedChunkPath = path }
    }

    private func getResolvedChunkPath() -> String {
        taskLock.withLock { resolvedChunkPath ?? rawPath }
    }

    private func getResolvedChunkPathOrNil() -> String? {
        taskLock.withLock { resolvedChunkPath }
    }

    private func shouldUseChunkFallback() -> Bool {
        taskLock.withLock { forceChunkFallback }
    }

    private func markChunkFallback() {
        taskLock.withLock { forceChunkFallback = true }
    }

    func resourceLoader(
        _ resourceLoader: AVAssetResourceLoader,
        shouldWaitForLoadingOfRequestedResource loadingRequest: AVAssetResourceLoadingRequest
    ) -> Bool {
        let reqId = ObjectIdentifier(loadingRequest)
        let task = Task.detached(priority: .userInitiated) { [weak self] in
            guard let self else {
                loadingRequest.finishLoading(with: URLError(.cancelled))
                return
            }
            defer {
                _ = self.removeTask(for: reqId)
            }
            await self.handle(loadingRequest: loadingRequest)
        }
        storeTask(task, for: reqId)
        return true
    }

    func resourceLoader(
        _ resourceLoader: AVAssetResourceLoader,
        didCancel loadingRequest: AVAssetResourceLoadingRequest
    ) {
        let reqId = ObjectIdentifier(loadingRequest)
        removeTask(for: reqId)?.cancel()
    }

    private func handle(loadingRequest: AVAssetResourceLoadingRequest) async {
        do {
            let meta = try await ensureMetadata()
            if Task.isCancelled || loadingRequest.isCancelled { return }
            if let info = loadingRequest.contentInformationRequest {
                let uti = UTType(mimeType: meta.contentType)?.identifier
                    ?? UTType(filenameExtension: fileExtension)?.identifier
                    ?? UTType.movie.identifier
                info.contentType = uti
                info.contentLength = meta.totalSize
                info.isByteRangeAccessSupported = true
            }
            guard let dataReq = loadingRequest.dataRequest else {
                loadingRequest.finishLoading()
                return
            }
            let reqStart = dataReq.requestsAllDataToEndOfResource
                ? dataReq.currentOffset
                : dataReq.requestedOffset
            let reqEnd: Int64
            if dataReq.requestsAllDataToEndOfResource {
                reqEnd = meta.totalSize - 1
            } else {
                reqEnd = min(meta.totalSize - 1, reqStart + Int64(dataReq.requestedLength) - 1)
            }
            if reqStart > reqEnd {
                loadingRequest.finishLoading()
                return
            }
            var cursor = max(reqStart, dataReq.currentOffset)
            let chunkSize: Int64 = 256 * 1024
            while cursor <= reqEnd {
                if Task.isCancelled || loadingRequest.isCancelled { return }
                let want = Int(min(chunkSize, reqEnd - cursor + 1))
                if let cached = MediaDiskCache.shared.readVideoRange(
                    forKey: cacheKey,
                    offset: cursor,
                    length: want,
                    fileExtension: fileExtension
                ) {
                    dataReq.respond(with: cached)
                    cursor += Int64(cached.count)
                    continue
                }
                let fetched = try await fetchRange(offset: cursor, length: want, meta: meta)
                if Task.isCancelled || loadingRequest.isCancelled { return }
                if fetched.isEmpty { break }
                MediaDiskCache.shared.writeVideoRange(
                    fetched,
                    forKey: cacheKey,
                    offset: cursor,
                    totalSize: meta.totalSize,
                    contentType: meta.contentType,
                    fileExtension: fileExtension
                )
                dataReq.respond(with: fetched)
                cursor += Int64(fetched.count)
            }
            if !loadingRequest.isCancelled {
                loadingRequest.finishLoading()
            }
        } catch {
            if !loadingRequest.isCancelled {
                loadingRequest.finishLoading(with: error)
            }
        }
    }

    private func validateExternalHTTPURLIfNeeded(_ url: URL) async -> Bool {
        if await http.isPairedHostURL(url) {
            return true
        }
        return ChatViewModel.isAllowedLinkPreviewURL(url)
            && ChatViewModel.resolvesToAllowedPublicAddress(url)
    }

    private func isExternalRawHTTPURL() async -> Bool {
        let lower = rawPath.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard lower.hasPrefix("http://") || lower.hasPrefix("https://"),
              let url = URL(string: rawPath.trimmingCharacters(in: .whitespacesAndNewlines)) else {
            return lower.hasPrefix("http://") || lower.hasPrefix("https://")
        }
        return !(await http.isPairedHostURL(url))
    }

    private func ensureMetadata() async throws -> VideoCacheMeta {
        if let existing = MediaDiskCache.shared.videoMeta(forKey: cacheKey), existing.totalSize > 0 {
            return existing
        }
        if let url = httpURL, !shouldUseChunkFallback() {
            guard await validateExternalHTTPURLIfNeeded(url) else {
                throw URLError(.unsupportedURL)
            }
            do {
                var req = URLRequest(url: url, timeoutInterval: 15)
                if await http.isPairedHostURL(url) {
                    httpHeaders.forEach { req.setValue($1, forHTTPHeaderField: $0) }
                }
                req.setValue("bytes=0-65535", forHTTPHeaderField: "Range")
                let (data, resp) = try await http.fetchHTTPBytes(req)
                if let httpResp = resp as HTTPURLResponse? {
                    if httpResp.statusCode == 404 || httpResp.statusCode == 405 || httpResp.statusCode == 501 {
                        markChunkFallback()
                    } else if (200...299).contains(httpResp.statusCode) {
                        let mime = (httpResp.value(forHTTPHeaderField: "Content-Type") ?? "video/mp4")
                            .split(separator: ";").first.map(String.init) ?? "video/mp4"
                        var totalSize: Int64 = Int64(data.count)
                        if let cr = httpResp.value(forHTTPHeaderField: "Content-Range"),
                           let slash = cr.lastIndex(of: "/"),
                           let parsed = Int64(cr[cr.index(after: slash)...].trimmingCharacters(in: .whitespaces)) {
                            totalSize = parsed
                        } else if httpResp.statusCode == 200 {
                            totalSize = Int64(data.count)
                        } else if httpResp.expectedContentLength > 0 {
                            totalSize = httpResp.expectedContentLength
                        }
                        if !data.isEmpty && totalSize > 0 {
                            MediaDiskCache.shared.writeVideoRange(
                                data,
                                forKey: cacheKey,
                                offset: 0,
                                totalSize: totalSize,
                                contentType: mime,
                                fileExtension: fileExtension
                            )
                        }
                        return VideoCacheMeta(
                            totalSize: totalSize,
                            contentType: mime,
                            ranges: data.isEmpty ? [] : [[0, min(totalSize - 1, Int64(data.count - 1))]],
                            complete: Int64(data.count) >= totalSize && totalSize > 0,
                            savedAtMs: Int64(Date().timeIntervalSince1970 * 1000)
                        )
                    } else {
                        markChunkFallback()
                    }
                } else {
                    markChunkFallback()
                }
            } catch {
                if Task.isCancelled { throw error }
                markChunkFallback()
            }
        }
        if await isExternalRawHTTPURL() {
            throw URLError(.unsupportedURL)
        }
        // Legacy Host chunk RPC probe
        let candidates = buildChunkCandidates(rawPath)
        var lastError: Error = URLError(.fileDoesNotExist)
        for candidate in candidates {
            do {
                let res = try await http.readAttachmentChunk(
                    agentId: agentId,
                    path: candidate,
                    offset: 0,
                    length: 65536
                )
                setResolvedChunkPath(candidate)
                let total = Int64(max(res.totalSize, res.data.count))
                let mime = res.mime.isEmpty || res.mime == "application/octet-stream"
                    ? inferVideoMime(fileExtension)
                    : res.mime
                if !res.data.isEmpty && total > 0 {
                    MediaDiskCache.shared.writeVideoRange(
                        res.data,
                        forKey: cacheKey,
                        offset: 0,
                        totalSize: total,
                        contentType: mime,
                        fileExtension: fileExtension
                    )
                }
                return VideoCacheMeta(
                    totalSize: total,
                    contentType: mime,
                    ranges: res.data.isEmpty ? [] : [[0, min(total - 1, Int64(res.data.count - 1))]],
                    complete: Int64(res.data.count) >= total && total > 0,
                    savedAtMs: Int64(Date().timeIntervalSince1970 * 1000)
                )
            } catch {
                lastError = error
            }
        }
        throw lastError
    }

    private func fetchRange(offset: Int64, length: Int, meta: VideoCacheMeta) async throws -> Data {
        let end = min(meta.totalSize - 1, offset + Int64(length) - 1)
        if let url = httpURL, !shouldUseChunkFallback() {
            guard await validateExternalHTTPURLIfNeeded(url) else {
                throw URLError(.unsupportedURL)
            }
            var req = URLRequest(url: url, timeoutInterval: 25)
            if await http.isPairedHostURL(url) {
                httpHeaders.forEach { req.setValue($1, forHTTPHeaderField: $0) }
            }
            req.setValue("bytes=\(offset)-\(end)", forHTTPHeaderField: "Range")
            let (data, resp) = try await http.fetchHTTPBytes(req)
            if let httpResp = resp as HTTPURLResponse? {
                if httpResp.statusCode == 404 || httpResp.statusCode == 405 || httpResp.statusCode == 501 {
                    markChunkFallback()
                } else if httpResp.statusCode == 200 {
                    if !data.isEmpty {
                        MediaDiskCache.shared.writeVideoRange(
                            data,
                            forKey: cacheKey,
                            offset: 0,
                            totalSize: Int64(data.count),
                            contentType: meta.contentType,
                            fileExtension: fileExtension
                        )
                    }
                    let startIdx = Int(offset)
                    guard startIdx >= 0, startIdx < data.count else { return Data() }
                    let endExclusive = min(data.count, Int(end) + 1)
                    guard endExclusive > startIdx else { return Data() }
                    return Data(data[startIdx..<endExclusive])
                } else if (201...299).contains(httpResp.statusCode) {
                    return data
                } else {
                    throw URLError(.badServerResponse)
                }
            } else {
                throw URLError(.badServerResponse)
            }
        }
        if await isExternalRawHTTPURL() {
            throw URLError(.unsupportedURL)
        }
        if let resolved = getResolvedChunkPathOrNil() {
            let res = try await http.readAttachmentChunk(
                agentId: agentId,
                path: resolved,
                offset: Int(offset),
                length: Int(end - offset + 1)
            )
            return res.data
        }
        let candidates = buildChunkCandidates(rawPath)
        var lastError: Error = URLError(.fileDoesNotExist)
        for candidate in candidates {
            do {
                let res = try await http.readAttachmentChunk(
                    agentId: agentId,
                    path: candidate,
                    offset: Int(offset),
                    length: Int(end - offset + 1)
                )
                setResolvedChunkPath(candidate)
                return res.data
            } catch {
                lastError = error
            }
        }
        throw lastError
    }

    private func buildChunkCandidates(_ raw: String) -> [String] {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return [] }
        let stripped: String
        if trimmed.lowercased().hasPrefix("file://") {
            stripped = String(trimmed.dropFirst("file://".count))
        } else {
            stripped = trimmed
        }
        var out: [String] = []
        for c in [trimmed, stripped, "file://\(stripped)"] where !c.isEmpty && !out.contains(c) {
            out.append(c)
        }
        return out
    }

    private func inferVideoMime(_ ext: String) -> String {
        switch ext.lowercased() {
        case "mov": return "video/quicktime"
        case "webm": return "video/webm"
        case "mkv": return "video/x-matroska"
        case "avi": return "video/x-msvideo"
        default: return "video/mp4"
        }
    }
}

func makeCachedStreamingAVAsset(
    att: AttachmentRef,
    agentId: String,
    http: RokBotHTTPClient,
    streamSpec: (url: URL, headers: [String: String])?
) async -> AVURLAsset? {
    if let spec = streamSpec, spec.url.isFileURL {
        return AVURLAsset(url: spec.url)
    }
    guard let rawPath = att.path, !rawPath.isEmpty else {
        if let spec = streamSpec, await isValidatedAttachmentStreamURL(spec.url, http: http) {
            let options: [String: Any] = spec.headers.isEmpty ? [:] : ["AVURLAssetHTTPHeaderFieldsKey": spec.headers]
            return AVURLAsset(url: spec.url, options: options)
        }
        return nil
    }
    let hostKey = await http.currentHostCacheKey()
    let cacheKey = MediaDiskCache.stableKey(hostKey: hostKey, agentId: agentId, path: rawPath, variant: "video")
    let rawExt = (att.name as NSString).pathExtension.lowercased()
    let ext = ["mp4", "m4v", "mov", "webm", "mkv", "avi"].contains(rawExt) ? rawExt : "mp4"
    if let completedURL = MediaDiskCache.shared.completedVideoFileURL(forKey: cacheKey, fileExtension: ext) {
        return AVURLAsset(url: completedURL)
    }
    guard let customURL = URL(string: "rokbot-stream://media/\(cacheKey).\(ext)") else {
        if let spec = streamSpec, await isValidatedAttachmentStreamURL(spec.url, http: http) {
            let options: [String: Any] = spec.headers.isEmpty ? [:] : ["AVURLAssetHTTPHeaderFieldsKey": spec.headers]
            return AVURLAsset(url: spec.url, options: options)
        }
        return nil
    }
    let asset = AVURLAsset(url: customURL)
    let loader = StreamingMediaResourceLoader(
        cacheKey: cacheKey,
        fileExtension: ext,
        httpURL: streamSpec?.url,
        httpHeaders: streamSpec?.headers ?? [:],
        agentId: agentId,
        rawPath: rawPath,
        http: http
    )
    asset.resourceLoader.setDelegate(loader, queue: loader.queue)
    objc_setAssociatedObject(asset, &associatedResourceLoaderKey, loader, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
    return asset
}

func makeCachedStreamingAVPlayer(
    att: AttachmentRef,
    agentId: String,
    http: RokBotHTTPClient,
    streamSpec: (url: URL, headers: [String: String])?
) async -> AVPlayer? {
    guard let asset = await makeCachedStreamingAVAsset(
        att: att,
        agentId: agentId,
        http: http,
        streamSpec: streamSpec
    ) else { return nil }
    let player = AVPlayer(playerItem: AVPlayerItem(asset: asset))
    player.automaticallyWaitsToMinimizeStalling = true
    return player
}

// MARK: - Option A Voice Memo Pellet & Audio Now Playing & FileKindIcon

enum VoiceMemoTranscriptState: Equatable {
    case loading
    case ready(String)
    case failed(String)
    case gone
}

struct VoiceMemoPlaybackSource {
    let memoId: String
    let agentId: String
    let entryId: String?
    let att: AttachmentRef?
    let isUser: Bool
    let fallbackTranscript: String?
    let http: RokBotHTTPClient

    static func makeMemoId(agentId: String, entryId: String?, att: AttachmentRef?, fallback: String) -> String {
        VoiceMemoPlaybackPolicy.makeMemoId(
            agentId: agentId,
            entryId: entryId,
            attachmentId: att?.id,
            attachmentPath: att?.path,
            dataUrl: att?.dataUrl,
            fallback: fallback
        )
    }

    var hasAudioFile: Bool {
        if let p = att?.path?.trimmingCharacters(in: .whitespacesAndNewlines), !p.isEmpty {
            return true
        }
        if let d = att?.dataUrl?.trimmingCharacters(in: .whitespacesAndNewlines), !d.isEmpty {
            return true
        }
        return false
    }

    var isSynthesizing: Bool {
        !hasAudioFile && att?.audioStatus?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "synthesizing"
    }

    var hasLiveStream: Bool {
        isSynthesizing && !(att?.liveStreamUrl?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
    }

    var isSynthesisFailed: Bool {
        !hasAudioFile && att?.audioStatus?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "failed"
    }

    var resolvedPresetTranscript: String? {
        if let t = att?.transcript?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty {
            return t
        }
        if let f = fallbackTranscript?.trimmingCharacters(in: .whitespacesAndNewlines), !f.isEmpty {
            return f
        }
        return nil
    }
}

@MainActor
@Observable
final class VoiceMemoPlaybackCoordinator {
    static let shared = VoiceMemoPlaybackCoordinator()

    private(set) var activeMemoId: String?
    private(set) var loadedMemoId: String?
    private(set) var lastInteractedMemoId: String?
    private(set) var activeAgentId: String?
    private(set) var isPlaying: Bool = false
    private(set) var isLoading: Bool = false
    private(set) var waitingForSynthesisMemoId: String? = nil
    private(set) var isPlayingLiveStream: Bool = false
    private(set) var currentTime: Double = 0
    private(set) var duration: Double = 0
    private(set) var speed: Float = 1.0
    private(set) var errorMemoId: String? = nil
    private(set) var loadError: String? = nil
    var autoAdvanceEnabled: Bool = false

    private struct Registration {
        var id: String
        var pause: () -> Void
        var play: () -> Void
    }

    @ObservationIgnored private var entries: [Registration] = []
    @ObservationIgnored nonisolated(unsafe) private var player: AVPlayer?
    @ObservationIgnored nonisolated(unsafe) private var timeObserver: Any?
    @ObservationIgnored nonisolated(unsafe) private var endObserver: NSObjectProtocol? = nil
    @ObservationIgnored nonisolated(unsafe) private var failObserver: NSObjectProtocol? = nil
    @ObservationIgnored nonisolated(unsafe) private var tempSynthURL: URL? = nil
    @ObservationIgnored private var retriedFinalizedAfterLiveError: Bool = false
    @ObservationIgnored private var loadGeneration: UInt64 = 0
    @ObservationIgnored private var activeSource: VoiceMemoPlaybackSource? = nil
    @ObservationIgnored private var speedByMemoId: [String: Float] = [:]
    @ObservationIgnored private var pendingSeekAfterSynthesis: [String: Double] = [:]
    @ObservationIgnored private var sawSynthesizingMemoIds: Set<String> = []
    @ObservationIgnored private var suppressedAutoPlayMemoIds: Set<String> = []
    @ObservationIgnored private var playlistAgentId: String? = nil
    @ObservationIgnored private var playlist: [VoiceMemoPlaybackSource] = []
    @ObservationIgnored private var isScrubbingActive: Bool = false

    func speed(for memoId: String) -> Float {
        speedByMemoId[memoId] ?? 1.0
    }

    @discardableResult
    func cycleSpeed(for memoId: String) -> Float {
        let cur = speed(for: memoId)
        let next: Float = abs(cur - 1.0) < 0.05 ? 1.5 : (abs(cur - 1.5) < 0.05 ? 2.0 : 1.0)
        speedByMemoId[memoId] = next
        if loadedMemoId == memoId {
            speed = next
            if isPlaying, let player {
                player.rate = next
            }
        }
        return next
    }

    func setScrubbing(_ active: Bool, for memoId: String) {
        if loadedMemoId == memoId || !active {
            isScrubbingActive = active
        }
    }

    func register(id: String, pause: @escaping () -> Void, play: @escaping () -> Void) {
        if let idx = entries.firstIndex(where: { $0.id == id }) {
            entries[idx].pause = pause
            entries[idx].play = play
        } else {
            entries.append(Registration(id: id, pause: pause, play: play))
        }
    }

    func unregister(id: String) {
        entries.removeAll { $0.id == id }
        if activeMemoId == id && loadedMemoId != id && waitingForSynthesisMemoId != id {
            activeMemoId = nil
        }
    }

    func updatePlaylist(agentId: String, items: [VoiceMemoPlaybackSource]) {
        playlistAgentId = agentId
        playlist = items
        if let currentId = activeMemoId ?? loadedMemoId ?? waitingForSynthesisMemoId,
           let updated = items.first(where: { $0.memoId == currentId }) {
            handleSourceUpdated(updated)
        }
    }

    func clearPlaylist(agentId: String) {
        if playlistAgentId == agentId {
            playlistAgentId = nil
            playlist = []
        }
    }

    func activate(id: String) {
        if (activeMemoId != id) || (isLoading && loadedMemoId != id) {
            loadGeneration &+= 1
            isLoading = false
        }
        if let current = activeMemoId, current != id {
            pendingSeekAfterSynthesis.removeValue(forKey: current)
            if loadedMemoId == current {
                player?.pause()
                isPlaying = false
            }
            if waitingForSynthesisMemoId == current {
                waitingForSynthesisMemoId = nil
            }
            if let match = entries.first(where: { $0.id == current }) {
                match.pause()
            }
        }
        activeMemoId = id
        lastInteractedMemoId = id
    }

    func rebindMemoId(from oldId: String, to newId: String, updatedSource: VoiceMemoPlaybackSource) {
        guard oldId != newId else { return }
        for idx in entries.indices where entries[idx].id == oldId {
            entries[idx].id = newId
        }
        if activeMemoId == oldId { activeMemoId = newId }
        if loadedMemoId == oldId { loadedMemoId = newId }
        if lastInteractedMemoId == oldId { lastInteractedMemoId = newId }
        if waitingForSynthesisMemoId == oldId { waitingForSynthesisMemoId = newId }
        if errorMemoId == oldId { errorMemoId = newId }
        if activeSource?.memoId == oldId { activeSource = updatedSource }
        if let spd = speedByMemoId.removeValue(forKey: oldId) {
            speedByMemoId[newId] = spd
        }
        if let seek = pendingSeekAfterSynthesis.removeValue(forKey: oldId) {
            pendingSeekAfterSynthesis[newId] = seek
        }
        if sawSynthesizingMemoIds.remove(oldId) != nil {
            sawSynthesizingMemoIds.insert(newId)
        }
        if suppressedAutoPlayMemoIds.remove(oldId) != nil {
            suppressedAutoPlayMemoIds.insert(newId)
        }
    }

    func deactivate(id: String) {
        if activeMemoId == id {
            activeMemoId = nil
        }
        if waitingForSynthesisMemoId == id {
            waitingForSynthesisMemoId = nil
        }
    }

    func claimAutoPlayIfIdle(id: String) -> Bool {
        guard autoAdvanceEnabled, activeMemoId == nil else {
            return false
        }
        activeMemoId = id
        return true
    }

    func handleEnded(id: String) {
        let wasActive = activeMemoId == id || loadedMemoId == id
        if loadedMemoId == id {
            if isPlayingLiveStream {
                cleanupPlayer()
                loadedMemoId = nil
                activeSource = nil
                currentTime = 0
            } else {
                isPlaying = false
                player?.seek(to: .zero)
                player?.pause()
                currentTime = 0
            }
        }
        if activeMemoId == id {
            activeMemoId = nil
        }
        guard wasActive, autoAdvanceEnabled else {
            return
        }
        if let pIdx = playlist.firstIndex(where: { $0.memoId == id }),
           pIdx + 1 < playlist.count {
            let nextSource = playlist[pIdx + 1]
            Task { [weak self] in
                await self?.startPlayback(for: nextSource)
            }
            return
        }
        if let idx = entries.firstIndex(where: { $0.id == id }),
           idx + 1 < entries.count {
            entries[idx + 1].play()
        }
    }

    func stopIfAgent(_ agentId: String) {
        clearPlaylist(agentId: agentId)
        guard activeAgentId == agentId || activeSource?.agentId == agentId else { return }
        stopAll()
    }

    func stopAll() {
        loadGeneration &+= 1
        cleanupPlayer()
        activeMemoId = nil
        loadedMemoId = nil
        lastInteractedMemoId = nil
        activeAgentId = nil
        activeSource = nil
        waitingForSynthesisMemoId = nil
        pendingSeekAfterSynthesis.removeAll()
        isLoading = false
        currentTime = 0
        duration = 0
        errorMemoId = nil
        loadError = nil
        isScrubbingActive = false
        retriedFinalizedAfterLiveError = false
    }

    func clearSession() {
        stopAll()
        speed = 1.0
        autoAdvanceEnabled = false
        entries.removeAll()
        speedByMemoId.removeAll()
        pendingSeekAfterSynthesis.removeAll()
        sawSynthesizingMemoIds.removeAll()
        suppressedAutoPlayMemoIds.removeAll()
        playlistAgentId = nil
        playlist = []
    }

    func handleSourceUpdated(_ source: VoiceMemoPlaybackSource) {
        if loadedMemoId == source.memoId || activeSource?.memoId == source.memoId {
            activeSource = source
            if (player == nil || duration <= 0), let ms = source.att?.durationMs, ms > 0 {
                duration = ms / 1000.0
            }
        }

        if source.isSynthesisFailed {
            sawSynthesizingMemoIds.remove(source.memoId)
            suppressedAutoPlayMemoIds.remove(source.memoId)
            pendingSeekAfterSynthesis.removeValue(forKey: source.memoId)
            if waitingForSynthesisMemoId == source.memoId {
                waitingForSynthesisMemoId = nil
                deactivate(id: source.memoId)
            }
            let detail = source.att?.audioError?.trimmingCharacters(in: .whitespacesAndNewlines)
            if activeMemoId == source.memoId || loadedMemoId == source.memoId {
                errorMemoId = source.memoId
                loadError = (detail?.isEmpty == false) ? detail : L10n.t("语音合成失败", "Voice synthesis failed")
            }
            return
        }

        if source.isSynthesizing {
            sawSynthesizingMemoIds.insert(source.memoId)
            if errorMemoId == source.memoId {
                errorMemoId = nil
                loadError = nil
            }
            if source.hasLiveStream &&
                !source.isUser &&
                !(loadedMemoId == source.memoId && (player != nil || isLoading)) &&
                !suppressedAutoPlayMemoIds.contains(source.memoId) &&
                claimAutoPlayIfIdle(id: source.memoId) {
                Task { [weak self] in
                    await self?.startPlayback(for: source)
                }
            }
            return
        }

        guard source.hasAudioFile else { return }

        if loadedMemoId == source.memoId && isPlayingLiveStream {
            sawSynthesizingMemoIds.remove(source.memoId)
            suppressedAutoPlayMemoIds.remove(source.memoId)
            if waitingForSynthesisMemoId == source.memoId {
                waitingForSynthesisMemoId = nil
            }
            if let queuedSeek = pendingSeekAfterSynthesis.removeValue(forKey: source.memoId) {
                Task { [weak self] in
                    guard let self else { return }
                    guard self.loadedMemoId == source.memoId || self.activeMemoId == source.memoId else { return }
                    self.activate(id: source.memoId)
                    let (maybePlayer, outcome) = await self.ensurePlayerLoaded(for: source, forceFinalized: true)
                    guard let p = maybePlayer else {
                        if VoiceMemoPlaybackPolicy.shouldDeactivateAfterLoadOutcome(
                            outcome,
                            memoId: source.memoId,
                            waitingForSynthesisMemoId: self.waitingForSynthesisMemoId
                        ) {
                            self.deactivate(id: source.memoId)
                        }
                        return
                    }
                    let effDur = self.duration > 0 ? self.duration : (p.currentItem?.duration.seconds ?? 0)
                    if effDur.isFinite, effDur > 0 {
                        let targetSec = max(0, min(effDur, queuedSeek * effDur))
                        await p.seek(to: CMTime(seconds: targetSec, preferredTimescale: 600), toleranceBefore: .zero, toleranceAfter: .zero)
                        self.currentTime = targetSec
                    }
                    p.playImmediately(atRate: self.speed(for: source.memoId))
                    self.isPlaying = true
                }
                return
            }
            if isPlaying || isLoading {
                return
            }
            // Preserve a paused non-ended live player when there is no pending seek.
            if player != nil {
                return
            }
            return
        }

        if loadedMemoId == source.memoId && !isPlayingLiveStream && (player != nil || isLoading) {
            sawSynthesizingMemoIds.remove(source.memoId)
            suppressedAutoPlayMemoIds.remove(source.memoId)
            if waitingForSynthesisMemoId == source.memoId {
                waitingForSynthesisMemoId = nil
            }
            if let p = player, let queuedSeek = pendingSeekAfterSynthesis.removeValue(forKey: source.memoId) {
                Task { [weak self] in
                    guard let self, self.player === p else { return }
                    let effDur = self.duration > 0 ? self.duration : (p.currentItem?.duration.seconds ?? 0)
                    if effDur.isFinite, effDur > 0 {
                        let targetSec = max(0, min(effDur, queuedSeek * effDur))
                        await p.seek(to: CMTime(seconds: targetSec, preferredTimescale: 600), toleranceBefore: .zero, toleranceAfter: .zero)
                        self.currentTime = targetSec
                    }
                }
            }
            return
        }

        let wasSynthesizing = sawSynthesizingMemoIds.remove(source.memoId) != nil
        let wasSuppressed = suppressedAutoPlayMemoIds.remove(source.memoId) != nil
        let wasWaiting = waitingForSynthesisMemoId == source.memoId
        if wasWaiting {
            waitingForSynthesisMemoId = nil
        }

        let claimedAutoPlay =
            !wasWaiting &&
            !source.isUser &&
            wasSynthesizing &&
            !wasSuppressed &&
            claimAutoPlayIfIdle(id: source.memoId)

        guard wasWaiting || claimedAutoPlay else { return }

        let queuedSeek = pendingSeekAfterSynthesis.removeValue(forKey: source.memoId)
        Task { [weak self] in
            guard let self else { return }
            if wasWaiting {
                self.activate(id: source.memoId)
            }
            let (maybePlayer, outcome) = await self.ensurePlayerLoaded(for: source, forceFinalized: true)
            guard let p = maybePlayer else {
                if VoiceMemoPlaybackPolicy.shouldDeactivateAfterLoadOutcome(
                    outcome,
                    memoId: source.memoId,
                    waitingForSynthesisMemoId: self.waitingForSynthesisMemoId
                ) {
                    self.deactivate(id: source.memoId)
                }
                return
            }
            if let frac = queuedSeek {
                let effDur = self.duration > 0 ? self.duration : (p.currentItem?.duration.seconds ?? 0)
                if effDur.isFinite, effDur > 0 {
                    let targetSec = max(0, min(effDur, frac * effDur))
                    await p.seek(to: CMTime(seconds: targetSec, preferredTimescale: 600), toleranceBefore: .zero, toleranceAfter: .zero)
                    self.currentTime = targetSec
                }
            }
            p.playImmediately(atRate: self.speed(for: source.memoId))
            self.isPlaying = true
        }
    }

    func togglePlayback(for source: VoiceMemoPlaybackSource) async {
        if loadedMemoId == source.memoId, let player {
            if isPlaying {
                player.pause()
                isPlaying = false
                lastInteractedMemoId = source.memoId
                deactivate(id: source.memoId)
            } else {
                activate(id: source.memoId)
                errorMemoId = nil
                loadError = nil
                let rate = speed(for: source.memoId)
                speed = rate
                if let itemDur = player.currentItem?.duration.seconds, itemDur.isFinite, itemDur > 0, currentTime >= itemDur - 0.08 {
                    await player.seek(to: .zero)
                    currentTime = 0
                }
                player.playImmediately(atRate: rate)
                isPlaying = true
            }
            return
        }
        if source.isSynthesizing && !source.hasLiveStream {
            if waitingForSynthesisMemoId == source.memoId {
                pendingSeekAfterSynthesis.removeValue(forKey: source.memoId)
                suppressedAutoPlayMemoIds.insert(source.memoId)
                waitingForSynthesisMemoId = nil
                deactivate(id: source.memoId)
            } else {
                errorMemoId = nil
                loadError = nil
                suppressedAutoPlayMemoIds.remove(source.memoId)
                sawSynthesizingMemoIds.insert(source.memoId)
                activeAgentId = source.agentId
                activeSource = source
                waitingForSynthesisMemoId = source.memoId
                activate(id: source.memoId)
            }
            return
        }
        if source.isSynthesisFailed,
           let eid = source.entryId?.trimmingCharacters(in: .whitespacesAndNewlines),
           !eid.isEmpty {
            await retrySynthesisAndPlay(for: source, entryId: eid)
            return
        }
        await startPlayback(for: source)
    }

    func startPlayback(for source: VoiceMemoPlaybackSource) async {
        activate(id: source.memoId)
        let (maybePlayer, outcome) = await ensurePlayerLoaded(for: source)
        guard let p = maybePlayer else {
            if VoiceMemoPlaybackPolicy.shouldDeactivateAfterLoadOutcome(
                outcome,
                memoId: source.memoId,
                waitingForSynthesisMemoId: waitingForSynthesisMemoId
            ) {
                deactivate(id: source.memoId)
            }
            return
        }
        let rate = speed(for: source.memoId)
        speed = rate
        p.playImmediately(atRate: rate)
        isPlaying = true
    }

    func seek(for source: VoiceMemoPlaybackSource, fraction: Double) async {
        let clamped = max(0, min(1, fraction))
        lastInteractedMemoId = source.memoId
        if loadedMemoId == source.memoId && isPlayingLiveStream && source.hasAudioFile {
            cleanupPlayer()
            loadedMemoId = nil
            let (maybePlayer, outcome) = await ensurePlayerLoaded(for: source, forceFinalized: true)
            guard let p = maybePlayer else {
                if outcome == .failed { deactivate(id: source.memoId) }
                return
            }
            let effDur = duration > 0 ? duration : (p.currentItem?.duration.seconds ?? 0)
            if effDur.isFinite, effDur > 0 {
                let targetSeconds = max(0, min(effDur, clamped * effDur))
                let target = CMTime(seconds: targetSeconds, preferredTimescale: 600)
                await p.seek(to: target, toleranceBefore: .zero, toleranceAfter: .zero)
                currentTime = targetSeconds
            }
            p.playImmediately(atRate: speed(for: source.memoId))
            isPlaying = true
            return
        }
        if source.isSynthesizing {
            pendingSeekAfterSynthesis[source.memoId] = clamped
            if !(loadedMemoId == source.memoId && isPlayingLiveStream && isPlaying) {
                suppressedAutoPlayMemoIds.remove(source.memoId)
                sawSynthesizingMemoIds.insert(source.memoId)
                activeAgentId = source.agentId
                activeSource = source
                waitingForSynthesisMemoId = source.memoId
                activate(id: source.memoId)
            }
            return
        }
        if source.isSynthesisFailed,
           let eid = source.entryId?.trimmingCharacters(in: .whitespacesAndNewlines),
           !eid.isEmpty {
            pendingSeekAfterSynthesis[source.memoId] = clamped
            await retrySynthesisAndPlay(for: source, entryId: eid)
            return
        }
        if activeMemoId != source.memoId {
            activate(id: source.memoId)
        }
        let (maybePlayer, outcome) = await ensurePlayerLoaded(for: source)
        guard let p = maybePlayer else {
            if outcome == .failed { deactivate(id: source.memoId) }
            return
        }
        let effectiveDuration: Double
        if duration > 0 {
            effectiveDuration = duration
        } else if let itemDur = p.currentItem?.duration.seconds, itemDur.isFinite, itemDur > 0 {
            duration = itemDur
            effectiveDuration = itemDur
        } else {
            return
        }
        let targetSeconds = max(0, min(effectiveDuration, clamped * effectiveDuration))
        let target = CMTime(seconds: targetSeconds, preferredTimescale: 600)
        await p.seek(to: target, toleranceBefore: .zero, toleranceAfter: .zero)
        currentTime = targetSeconds
    }

    func retrySynthesisAndPlay(for source: VoiceMemoPlaybackSource, entryId: String) async {
        errorMemoId = nil
        loadError = nil
        suppressedAutoPlayMemoIds.remove(source.memoId)
        sawSynthesizingMemoIds.insert(source.memoId)
        retriedFinalizedAfterLiveError = false
        activeAgentId = source.agentId
        activeSource = source
        waitingForSynthesisMemoId = source.memoId
        activate(id: source.memoId)
        let gen = loadGeneration
        do {
            try await source.http.retryVoiceMemo(agentId: source.agentId, entryId: entryId)
        } catch {
            guard gen == loadGeneration && waitingForSynthesisMemoId == source.memoId else { return }
            waitingForSynthesisMemoId = nil
            deactivate(id: source.memoId)
            errorMemoId = source.memoId
            loadError = error.localizedDescription
        }
    }

    private func ensurePlayerLoaded(for source: VoiceMemoPlaybackSource, forceFinalized: Bool = false) async -> (player: AVPlayer?, outcome: VoiceMemoLoadOutcome) {
        if loadedMemoId == source.memoId, let player, (!forceFinalized || !isPlayingLiveStream) {
            if waitingForSynthesisMemoId == source.memoId {
                waitingForSynthesisMemoId = nil
            }
            return (player, .loaded)
        }

        if loadedMemoId != source.memoId || (forceFinalized && isPlayingLiveStream) {
            cleanupPlayer()
            loadedMemoId = source.memoId
            activeAgentId = source.agentId
            activeSource = source
            currentTime = 0
            if let ms = source.att?.durationMs, ms > 0 {
                duration = ms / 1000.0
            } else if let txt = source.resolvedPresetTranscript, !txt.isEmpty {
                duration = TranscriptEntry.estimateSpokenDurationMs(txt) / 1000.0
            } else {
                duration = 0
            }
            speed = speed(for: source.memoId)
        }

        loadGeneration &+= 1
        let generation = loadGeneration

        if source.isSynthesizing && !forceFinalized {
            guard source.hasLiveStream else {
                waitingForSynthesisMemoId = source.memoId
                return (nil, .waitingForSynthesis)
            }
            isLoading = true
            errorMemoId = nil
            loadError = nil
            defer {
                if generation == loadGeneration {
                    isLoading = false
                }
            }

            var resolvedPlayer: AVPlayer? = nil
            if let eid = source.entryId?.trimmingCharacters(in: .whitespacesAndNewlines), !eid.isEmpty,
               let ticketURL = try? await source.http.issueVoiceMemoStreamTicket(agentId: source.agentId, entryId: eid) {
                guard generation == loadGeneration else { return (nil, .cancelled) }
                resolvedPlayer = await makeStreamingAVPlayer(url: ticketURL, headers: [:], http: source.http)
            } else if let raw = source.att?.liveStreamUrl?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty,
                      let resolvedURL = await source.http.resolveRelativeURL(raw) {
                guard generation == loadGeneration else { return (nil, .cancelled) }
                var headers: [String: String] = [:]
                if await source.http.isPairedHostURL(resolvedURL),
                   let token = await source.http.currentToken(),
                   !token.isEmpty {
                    guard generation == loadGeneration else { return (nil, .cancelled) }
                    headers["Authorization"] = "Bearer \(token)"
                }
                guard generation == loadGeneration else { return (nil, .cancelled) }
                resolvedPlayer = await makeStreamingAVPlayer(url: resolvedURL, headers: headers, http: source.http)
            }
            guard generation == loadGeneration else { return (nil, .cancelled) }
            guard let streamPlayer = resolvedPlayer else {
                waitingForSynthesisMemoId = source.memoId
                return (nil, .waitingForSynthesis)
            }
            if waitingForSynthesisMemoId == source.memoId {
                waitingForSynthesisMemoId = nil
            }
            isPlayingLiveStream = true
            attachStreamObservers(to: streamPlayer, source: source, isLive: true)
            let obs = streamPlayer.addPeriodicTimeObserver(forInterval: CMTime(seconds: 0.08, preferredTimescale: 600), queue: .main) { [weak self] time in
                Task { @MainActor in
                    guard let self, self.player === streamPlayer, self.loadedMemoId != nil else { return }
                    if !self.isScrubbingActive {
                        self.currentTime = time.seconds.isFinite ? max(0, time.seconds) : 0
                    }
                    if let itemDur = streamPlayer.currentItem?.duration.seconds, itemDur.isFinite, itemDur > 0 {
                        self.duration = itemDur
                    }
                }
            }
            timeObserver = obs
            player = streamPlayer
            return (streamPlayer, .loaded)
        }

        if waitingForSynthesisMemoId == source.memoId {
            waitingForSynthesisMemoId = nil
        }
        isLoading = true
        errorMemoId = nil
        loadError = nil
        defer {
            if generation == loadGeneration {
                isLoading = false
            }
        }

        let streamPlayer: AVPlayer
        if let att = source.att,
           let spec = await resolveAttachmentStreamRequest(att: att, agentId: source.agentId, http: source.http),
           let validatedPlayer = await makeStreamingAVPlayer(url: spec.url, headers: spec.headers, http: source.http) {
            guard generation == loadGeneration else { return (nil, .cancelled) }
            streamPlayer = validatedPlayer
        } else if let text = source.resolvedPresetTranscript, !text.isEmpty {
            do {
                let (data, _) = try await source.http.synthesizeSpeech(text: text, agentId: source.agentId)
                guard generation == loadGeneration else { return (nil, .cancelled) }
                let url = FileManager.default.temporaryDirectory.appendingPathComponent("rokbot-vm-\(UUID().uuidString).mp3")
                try data.write(to: url)
                guard generation == loadGeneration else {
                    try? FileManager.default.removeItem(at: url)
                    return (nil, .cancelled)
                }
                tempSynthURL = url
                streamPlayer = AVPlayer(url: url)
            } catch {
                guard generation == loadGeneration else { return (nil, .cancelled) }
                if waitingForSynthesisMemoId == source.memoId {
                    waitingForSynthesisMemoId = nil
                }
                if loadedMemoId == source.memoId {
                    loadedMemoId = nil
                }
                deactivate(id: source.memoId)
                errorMemoId = source.memoId
                loadError = error.localizedDescription
                return (nil, .failed)
            }
        } else {
            if waitingForSynthesisMemoId == source.memoId {
                waitingForSynthesisMemoId = nil
            }
            if loadedMemoId == source.memoId {
                loadedMemoId = nil
            }
            deactivate(id: source.memoId)
            errorMemoId = source.memoId
            loadError = L10n.t("语音资源不可用", "Audio unavailable")
            return (nil, .failed)
        }

        guard generation == loadGeneration else { return (nil, .cancelled) }
        isPlayingLiveStream = false
        if let item = streamPlayer.currentItem,
           let loaded = try? await item.asset.load(.duration),
           generation == loadGeneration,
           loaded.seconds.isFinite, loaded.seconds > 0 {
            duration = loaded.seconds
        }
        guard generation == loadGeneration else { return (nil, .cancelled) }

        attachStreamObservers(to: streamPlayer, source: source, isLive: false)
        let obs = streamPlayer.addPeriodicTimeObserver(forInterval: CMTime(seconds: 0.08, preferredTimescale: 600), queue: .main) { [weak self] time in
            Task { @MainActor in
                guard let self, self.player === streamPlayer, let currentMemoId = self.loadedMemoId else { return }
                if !self.isScrubbingActive {
                    self.currentTime = time.seconds.isFinite ? max(0, time.seconds) : 0
                }
                if let itemDur = streamPlayer.currentItem?.duration.seconds, itemDur.isFinite, itemDur > 0 {
                    self.duration = itemDur
                    if self.isPlaying, self.currentTime >= itemDur - 0.06 {
                        self.isPlaying = false
                        streamPlayer.seek(to: .zero)
                        streamPlayer.pause()
                        self.currentTime = 0
                        self.handleEnded(id: currentMemoId)
                    }
                }
            }
        }
        timeObserver = obs
        player = streamPlayer
        return (streamPlayer, .loaded)
    }

    private func attachStreamObservers(to streamPlayer: AVPlayer, source: VoiceMemoPlaybackSource, isLive: Bool) {
        if let obs = endObserver {
            NotificationCenter.default.removeObserver(obs)
            endObserver = nil
        }
        if let obs = failObserver {
            NotificationCenter.default.removeObserver(obs)
            failObserver = nil
        }
        guard let item = streamPlayer.currentItem else { return }
        endObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime,
            object: item,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                guard let self, self.player === streamPlayer, let currentMemoId = self.loadedMemoId else { return }
                if isLive {
                    self.handleEnded(id: currentMemoId)
                } else if self.isPlaying || self.currentTime > 0 {
                    self.isPlaying = false
                    streamPlayer.seek(to: .zero)
                    streamPlayer.pause()
                    self.currentTime = 0
                    self.handleEnded(id: currentMemoId)
                }
            }
        }
        failObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemFailedToPlayToEndTime,
            object: item,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                guard let self, self.player === streamPlayer, let currentMemoId = self.loadedMemoId else { return }
                let latest = self.activeSource ?? source
                if isLive && latest.hasAudioFile && !self.retriedFinalizedAfterLiveError {
                    self.retriedFinalizedAfterLiveError = true
                    self.cleanupPlayer()
                    self.loadedMemoId = nil
                    let (finalized, outcome) = await self.ensurePlayerLoaded(for: latest, forceFinalized: true)
                    if let finalized {
                        finalized.playImmediately(atRate: self.speed(for: latest.memoId))
                        self.isPlaying = true
                    } else if outcome == .failed {
                        self.deactivate(id: latest.memoId)
                    }
                } else {
                    self.isPlaying = false
                    if self.waitingForSynthesisMemoId == currentMemoId {
                        self.waitingForSynthesisMemoId = nil
                    }
                    self.deactivate(id: currentMemoId)
                    self.errorMemoId = currentMemoId
                    self.loadError = L10n.t("语音播放失败", "Playback failed")
                }
            }
        }
    }

    private func cleanupPlayer() {
        if let obs = timeObserver, let player {
            player.removeTimeObserver(obs)
        }
        timeObserver = nil
        if let obs = endObserver {
            NotificationCenter.default.removeObserver(obs)
            endObserver = nil
        }
        if let obs = failObserver {
            NotificationCenter.default.removeObserver(obs)
            failObserver = nil
        }
        player?.pause()
        player = nil
        loadedMemoId = nil
        isPlayingLiveStream = false
        isPlaying = false
        if let tempSynthURL {
            try? FileManager.default.removeItem(at: tempSynthURL)
            self.tempSynthURL = nil
        }
    }

    deinit {
        if let obs = timeObserver, let player {
            player.removeTimeObserver(obs)
        }
        timeObserver = nil
        if let obs = endObserver {
            NotificationCenter.default.removeObserver(obs)
            endObserver = nil
        }
        if let obs = failObserver {
            NotificationCenter.default.removeObserver(obs)
            failObserver = nil
        }
        player?.pause()
        player = nil
        if let tempSynthURL {
            try? FileManager.default.removeItem(at: tempSynthURL)
            self.tempSynthURL = nil
        }
    }
}

@MainActor
@Observable
final class VoiceMemoLivePlaybackState {
    var currentTime: Double = 0
    var duration: Double = 0
    var isPlaying: Bool = false
    var seekHandler: ((Double) -> Void)?
    var togglePlayHandler: (() -> Void)?

    var progress: Double {
        guard duration > 0 else { return 0 }
        return min(1.0, max(0.0, currentTime / duration))
    }
}

private struct KaraokeFlowLayout: Layout {
    var horizontalSpacing: CGFloat = 4
    var verticalSpacing: CGFloat = 6

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let maxWidth = proposal.width ?? .infinity
        var x: CGFloat = 0
        var y: CGFloat = 0
        var rowHeight: CGFloat = 0

        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x > 0 && x + size.width > maxWidth {
                x = 0
                y += rowHeight + verticalSpacing
                rowHeight = 0
            }
            x += size.width + horizontalSpacing
            rowHeight = max(rowHeight, size.height)
        }
        return CGSize(width: maxWidth.isFinite ? maxWidth : x, height: y + rowHeight)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX
        var y = bounds.minY
        var rowHeight: CGFloat = 0

        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x > bounds.minX && x + size.width > bounds.maxX {
                x = bounds.minX
                y += rowHeight + verticalSpacing
                rowHeight = 0
            }
            subview.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
            x += size.width + horizontalSpacing
            rowHeight = max(rowHeight, size.height)
        }
    }
}

struct VoiceMemoTranscriptSheet: View {
    let att: AttachmentRef?
    let agentId: String
    let http: RokBotHTTPClient
    var initialTranscript: String? = nil
    var durationSeconds: Double? = nil
    var playback: VoiceMemoLivePlaybackState? = nil
    var onTranscriptResolved: ((String) -> Void)? = nil

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme

    @State private var state: VoiceMemoTranscriptState = .loading
    @State private var copied = false
    @State private var loadAttempt = 0

    private var resolvedMimeType: String {
        if let mime = att?.mimeType?.trimmingCharacters(in: .whitespacesAndNewlines), !mime.isEmpty {
            return mime
        }
        let ext = URL(fileURLWithPath: att?.name ?? "memo.wav").pathExtension.lowercased()
        switch ext {
        case "mp3": return "audio/mpeg"
        case "m4a": return "audio/mp4"
        case "ogg": return "audio/ogg"
        case "aac": return "audio/aac"
        default: return "audio/wav"
        }
    }

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        NavigationStack {
            Group {
                switch state {
                case .loading:
                    VStack(spacing: 14) {
                        ProgressView()
                            .controlSize(.regular)
                        Text(L10n.t("正在转写语音…", "Transcribing voice memo…"))
                            .font(.system(size: 14, weight: .medium))
                            .foregroundStyle(p.textSecondary)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)

                case .ready(let text):
                    let segments = KaraokeTranscriptSegmenter.segment(text)
                    VStack(spacing: 0) {
                        if let playback {
                            VoiceMemoTranscriptPlaybackHeader(
                                playback: playback,
                                durationSeconds: durationSeconds,
                                palette: p
                            )

                            Divider()
                                .overlay(p.borderSubtle)
                        }

                        ScrollView {
                            if !segments.isEmpty {
                                VoiceMemoTranscriptKaraokeBody(
                                    segments: segments,
                                    playback: playback,
                                    palette: p
                                )
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(18)
                            } else {
                                MarkdownRenderer(
                                    text: text,
                                    textColor: p.textPrimary,
                                    accentColor: p.accent,
                                    surfaceColor: p.bgCard,
                                    borderColor: p.border
                                )
                                .textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(18)
                            }
                        }
                        Divider()
                            .overlay(p.borderSubtle)
                        HStack {
                            Spacer()
                            Button {
                                RokBotHaptics.confirm()
                                UIPasteboard.general.string = text
                                withAnimation(RokBotMotion.tactile) {
                                    copied = true
                                }
                                Task {
                                    try? await Task.sleep(nanoseconds: 1_500_000_000)
                                    await MainActor.run {
                                        withAnimation(RokBotMotion.tactile) {
                                            copied = false
                                        }
                                    }
                                }
                            } label: {
                                Label(
                                    copied ? L10n.t("已复制", "Copied") : L10n.t("复制", "Copy"),
                                    systemImage: copied ? "checkmark" : "doc.on.doc"
                                )
                                .font(.system(size: 14, weight: .semibold))
                                .foregroundStyle(p.accentText)
                                .padding(.horizontal, 18)
                                .frame(height: 40)
                                .background(p.accent)
                                .clipShape(Capsule())
                            }
                            .buttonStyle(RokBotTactileButtonStyle())
                            Spacer()
                        }
                        .padding(.vertical, 12)
                        .background(p.bgPaper)
                    }

                case .failed(let message):
                    VStack(spacing: 14) {
                        Image(systemName: "exclamationmark.triangle")
                            .font(.system(size: 32, weight: .light))
                            .foregroundStyle(p.danger)
                        Text(L10n.t("转写失败", "Transcription failed"))
                            .font(.system(size: 16, weight: .semibold))
                            .foregroundStyle(p.textPrimary)
                        Text(message)
                            .font(.system(size: 13))
                            .foregroundStyle(p.textSecondary)
                            .multilineTextAlignment(.center)
                            .padding(.horizontal, 28)
                        Button {
                            RokBotHaptics.lightClick()
                            loadAttempt += 1
                        } label: {
                            Label(L10n.t("重试", "Retry"), systemImage: "arrow.clockwise")
                                .font(.system(size: 14, weight: .semibold))
                                .foregroundStyle(p.accentText)
                                .padding(.horizontal, 20)
                                .frame(height: 40)
                                .background(p.accent)
                                .clipShape(Capsule())
                        }
                        .buttonStyle(RokBotTactileButtonStyle())
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)

                case .gone:
                    VStack(spacing: 12) {
                        Image(systemName: "waveform.slash")
                            .font(.system(size: 34, weight: .light))
                            .foregroundStyle(p.textMuted)
                        Text(L10n.t("语音文件已不可用", "Voice memo unavailable"))
                            .font(.system(size: 16, weight: .semibold))
                            .foregroundStyle(p.textPrimary)
                        Text(L10n.t("该语音文件已过期或已被清理，无法读取文字记录。", "This voice memo has expired or was removed and cannot be transcribed."))
                            .font(.system(size: 13))
                            .foregroundStyle(p.textSecondary)
                            .multilineTextAlignment(.center)
                            .padding(.horizontal, 32)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .background(p.bgPaper.ignoresSafeArea())
            .navigationTitle(transcriptNavigationTitle)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.t("关闭", "Close")) { dismiss() }
                }
            }
            .task(id: loadAttempt) {
                await loadTranscript()
            }
        }
    }

    private static func formatClock(_ seconds: Double) -> String {
        let total = max(0, Int(seconds.rounded()))
        return String(format: "%d:%02d", total / 60, total % 60)
    }

    private struct VoiceMemoTranscriptPlaybackHeader: View {
        let playback: VoiceMemoLivePlaybackState
        let durationSeconds: Double?
        let palette: RokBotPalette

        var body: some View {
            HStack(spacing: 12) {
                Button {
                    RokBotHaptics.tick()
                    playback.togglePlayHandler?()
                } label: {
                    Image(systemName: playback.isPlaying ? "pause.circle.fill" : "play.circle.fill")
                        .font(.system(size: 28))
                        .foregroundStyle(palette.accent)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(playback.isPlaying ? L10n.t("暂停", "Pause") : L10n.t("播放", "Play"))

                VStack(alignment: .leading, spacing: 4) {
                    ProgressView(value: playback.progress)
                        .tint(palette.accent)
                    HStack {
                        Text(VoiceMemoTranscriptSheet.formatClock(playback.currentTime))
                        Spacer()
                        Text(VoiceMemoTranscriptSheet.formatClock(max(playback.duration, durationSeconds ?? 0)))
                    }
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(palette.textMuted)
                }
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 10)
            .background(palette.bgSurface2.opacity(0.65))
        }
    }

    private struct VoiceMemoTranscriptKaraokeBody: View {
        let segments: [KaraokeTranscriptSegment]
        let playback: VoiceMemoLivePlaybackState?
        let palette: RokBotPalette

        var body: some View {
            let activeIndex = KaraokeTranscriptSegmenter.activeSegmentIndex(
                in: segments,
                progress: playback?.progress ?? 0
            )
            KaraokeFlowLayout(horizontalSpacing: 3, verticalSpacing: 6) {
                ForEach(segments) { seg in
                    let isActive = activeIndex == seg.id
                    let isSpoken = activeIndex.map { seg.id < $0 } ?? false
                    Button {
                        RokBotHaptics.tick()
                        playback?.seekHandler?(seg.startRatio)
                    } label: {
                        Text(seg.text)
                            .font(.system(size: 17, weight: isActive ? .semibold : .regular))
                            .foregroundStyle(
                                isActive
                                    ? palette.accentText
                                    : (isSpoken ? palette.textPrimary : (playback != nil ? palette.textSecondary : palette.textPrimary))
                            )
                            .padding(.horizontal, isActive ? 5 : 1)
                            .padding(.vertical, 2)
                            .background(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .fill(isActive ? palette.accent : Color.clear)
                            )
                    }
                    .buttonStyle(.plain)
                    .disabled(playback?.seekHandler == nil)
                }
            }
        }
    }

    private var transcriptNavigationTitle: String {
        if let dur = durationSeconds, dur > 0 {
            let total = Int(dur.rounded())
            let m = total / 60
            let s = total % 60
            let clock = String(format: "%d:%02d", m, s)
            return L10n.t("语音转文字 · \(clock)", "Voice Transcript · \(clock)")
        }
        return L10n.t("语音转文字", "Voice Transcript")
    }

    private func loadTranscript() async {
        if let preset = initialTranscript?.trimmingCharacters(in: .whitespacesAndNewlines), !preset.isEmpty {
            state = .ready(preset)
            return
        }
        guard let att else {
            state = .gone
            return
        }
        state = .loading

        do {
            let audioData: Data
            switch await fetchAttachmentAudioForTranscription(att: att, agentId: agentId, http: http) {
            case .data(let data):
                audioData = data
            case .gone:
                state = .gone
                return
            case .failed(let msg):
                state = .failed(msg)
                return
            }

            let transcript = try await http.transcribeAudio(
                wavBase64: audioData.base64EncodedString(),
                mimeType: resolvedMimeType
            )
            let clean = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
            if clean.isEmpty {
                state = .failed(L10n.t("未识别到语音内容", "No speech recognized"))
            } else {
                onTranscriptResolved?(clean)
                state = .ready(clean)
            }
        } catch let err as RokBotError {
            if err.statusCode == 404 || err.statusCode == 410 {
                state = .gone
            } else {
                state = .failed(err.localizedDescription)
            }
        } catch {
            state = .failed(error.localizedDescription)
        }
    }
}

@MainActor
private enum FetchedAudioForTranscription {
    case data(Data)
    case gone
    case failed(String)
}

@MainActor
private func fetchAttachmentAudioForTranscription(
    att: AttachmentRef,
    agentId: String,
    http: RokBotHTTPClient
) async -> FetchedAudioForTranscription {
    if let dataUrl = att.dataUrl?.trimmingCharacters(in: .whitespacesAndNewlines),
       !dataUrl.isEmpty,
       let comma = dataUrl.firstIndex(of: ","),
       let decoded = Data(base64Encoded: String(dataUrl[dataUrl.index(after: comma)...])),
       !decoded.isEmpty {
        return .data(decoded)
    }
    guard let spec = await resolveAttachmentStreamRequest(att: att, agentId: agentId, http: http) else {
        return .gone
    }
    if spec.url.isFileURL {
        guard let data = try? Data(contentsOf: spec.url, options: .mappedIfSafe), !data.isEmpty else {
            return .gone
        }
        return .data(data)
    }
    let hostKey = await http.currentHostCacheKey()
    let sizePart = att.sizeBytes.map(String.init) ?? ""
    let digest = MediaDiskCache.sha256Hex("audio|\(hostKey)|\(agentId)|\(MediaDiskCache.normalizePath(att.path ?? att.name))|\(sizePart)")
    let safeExt = (att.name as NSString).pathExtension
    let ext = safeExt.isEmpty ? "m4a" : safeExt
    let dest = FileManager.default.temporaryDirectory.appendingPathComponent("rokbot_aud_\(digest.prefix(20)).\(ext)")
    defer { TemporaryAttachmentCachePruner.schedulePruneIfNeeded(excluding: [dest]) }
    do {
        let res = try await http.downloadURLToTempFile(url: spec.url, headers: spec.headers, destinationURL: dest, timeout: 45)
        if res.statusCode == 404 || res.statusCode == 410 {
            return .gone
        }
        if !(200..<300).contains(res.statusCode) {
            return .failed(RokBotError.defaultMessage(for: res.statusCode))
        }
        guard let data = try? Data(contentsOf: res.url, options: .mappedIfSafe), !data.isEmpty else {
            return .gone
        }
        return .data(data)
    } catch let err as RokBotError {
        if err.statusCode == 404 || err.statusCode == 410 {
            return .gone
        }
        return .failed(err.localizedDescription)
    } catch {
        return .failed(error.localizedDescription)
    }
}

@MainActor
enum VoiceMemoTranscriptCache {
    private static var entries: [String: String] = [:]

    static func scopedKey(hostKey: String, key: String) -> String {
        "\(MediaDiskCache.normalizedHostKey(hostKey))|\(key)"
    }

    static func get(_ key: String) -> String? {
        entries[key]
    }

    static func get(hostKey: String, key: String) -> String? {
        entries[scopedKey(hostKey: hostKey, key: key)]
    }

    static func set(_ key: String, value: String) {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        if entries.count > 256 {
            entries.removeAll(keepingCapacity: true)
        }
        entries[key] = trimmed
    }

    static func set(hostKey: String, key: String, value: String) {
        set(scopedKey(hostKey: hostKey, key: key), value: value)
    }

    static func clearAll() {
        entries.removeAll(keepingCapacity: false)
    }
}

private enum InlineVoiceMemoTranscriptState: Equatable {
    case idle
    case loading
    case ready(String)
    case gone
    case failed(String)
}

/// Option A borderless 26pt `VoiceMemoPellet` matching Android `AudioWaveformBubble`:
/// - `38pt` ghost play button (`textPrimary`)
/// - Single `Canvas` dual-tone waveform (tap toggles inline transcript card, horizontal drag scrubs)
/// - Vertical speed (`1×/1.5×/2×`) + countdown stack (monochrome)
/// - Inline expandable 16pt `bgSurface2.opacity(0.72)` transcript card (4 states: loading / ready+karaoke+copy / gone / failed+retry)
struct VoiceMemoPellet: View {
    let att: AttachmentRef?
    let agentId: String
    var entryId: String? = nil
    let isUser: Bool
    let http: RokBotHTTPClient
    let palette: RokBotPalette
    var fallbackTranscript: String? = nil
    var onLongPress: (() -> Void)? = nil

    @State private var synthPulse = false
    @State private var autoExpandedForFailure = false
    @State private var preloadedDuration: Double = 0
    @State private var localSpeed: Float = 1.0
    @State private var isScrubbing = false
    @State private var scrubFraction: Double = 0
    @State private var inlineTranscriptOpen = false
    @State private var transcriptState: InlineVoiceMemoTranscriptState = .idle
    @State private var transcriptReloadNonce: Int = 0
    @State private var copiedTranscript = false
    @State private var cachedTranscript: String? = nil
    @State private var fallbackInstanceId = UUID().uuidString
    @State private var lastObservedMemoId: String? = nil
    private var coordinator: VoiceMemoPlaybackCoordinator { VoiceMemoPlaybackCoordinator.shared }

    private var memoId: String {
        VoiceMemoPlaybackSource.makeMemoId(agentId: agentId, entryId: entryId, att: att, fallback: fallbackInstanceId)
    }

    private var currentSource: VoiceMemoPlaybackSource {
        VoiceMemoPlaybackSource(
            memoId: memoId,
            agentId: agentId,
            entryId: entryId,
            att: att,
            isUser: isUser,
            fallbackTranscript: fallbackTranscript,
            http: http
        )
    }

    private var isLoadedHere: Bool {
        coordinator.loadedMemoId == memoId
    }

    private var isPlayingHere: Bool {
        isLoadedHere && coordinator.isPlaying
    }

    private var isLoadingHere: Bool {
        isLoadedHere && coordinator.isLoading
    }

    private var waitingForSynthesisHere: Bool {
        coordinator.waitingForSynthesisMemoId == memoId
    }

    private var speedHere: Float {
        isLoadedHere ? coordinator.speed : localSpeed
    }

    private var loadErrorHere: String? {
        if coordinator.errorMemoId == memoId, let err = coordinator.loadError, !err.isEmpty {
            return err
        }
        if isSynthesisFailed {
            let detail = att?.audioError?.trimmingCharacters(in: .whitespacesAndNewlines)
            return (detail?.isEmpty == false) ? detail : L10n.t("语音合成失败", "Voice synthesis failed")
        }
        return nil
    }

    private var hasAudioFile: Bool {
        if let p = att?.path?.trimmingCharacters(in: .whitespacesAndNewlines), !p.isEmpty {
            return true
        }
        if let d = att?.dataUrl?.trimmingCharacters(in: .whitespacesAndNewlines), !d.isEmpty {
            return true
        }
        return false
    }

    private var isSynthesizing: Bool {
        !hasAudioFile && att?.audioStatus?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "synthesizing"
    }

    private var hasLiveStream: Bool {
        isSynthesizing && !(att?.liveStreamUrl?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
    }

    private var isSynthesisFailed: Bool {
        !hasAudioFile && att?.audioStatus?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "failed"
    }

    private var transcriptCacheKey: String {
        MediaDiskCache.voiceMemoTranscriptCacheKey(
            hostKey: http.currentHostCacheKeySync(),
            agentId: agentId,
            path: att?.path,
            name: att?.name,
            memoId: memoId
        )
    }

    private var resolvedMimeType: String {
        if let mime = att?.mimeType?.trimmingCharacters(in: .whitespacesAndNewlines), !mime.isEmpty {
            return mime
        }
        return "audio/mp4"
    }

    private var resolvedPresetTranscript: String? {
        if let cached = cachedTranscript?.trimmingCharacters(in: .whitespacesAndNewlines), !cached.isEmpty {
            return cached
        }
        if let mem = VoiceMemoTranscriptCache.get(transcriptCacheKey) {
            return mem
        }
        if let t = att?.transcript?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty {
            return t
        }
        if let f = fallbackTranscript?.trimmingCharacters(in: .whitespacesAndNewlines), !f.isEmpty {
            return f
        }
        return nil
    }

    private func waveformAmplitude(index: Int, total: Int) -> CGFloat {
        if let peaks = att?.peaks, !peaks.isEmpty {
            let pos = total > 1
                ? Double(index) / Double(total - 1) * Double(peaks.count - 1)
                : 0.0
            let sample = peaks[min(peaks.count - 1, max(0, Int(pos.rounded())))]
            return CGFloat(min(1.0, max(0.14, sample)))
        }
        let seedKey: String = {
            if let eid = entryId?.trimmingCharacters(in: .whitespacesAndNewlines), !eid.isEmpty {
                return eid
            }
            return att?.name ?? fallbackTranscript ?? "voice-memo"
        }()
        let seed = seedKey.unicodeScalars.reduce(0) { ($0 &* 31) &+ Int($1.value) }
        let phase = Double(index) * 0.58 + Double(abs(seed % 97)) * 0.13
        let harmonic = (sin(phase) * 0.5 + 0.5) * 0.55 + (cos(phase * 1.7 + 0.8) * 0.5 + 0.5) * 0.45
        return CGFloat(min(1.0, max(0.14, harmonic)))
    }

    private var speedLabel: String {
        let s = speedHere
        if abs(s - 1.5) < 0.05 { return "1.5×" }
        if abs(s - 2.0) < 0.05 { return "2×" }
        return "1×"
    }

    private var isSpeedActive: Bool {
        abs(Double(speedHere) - 1.0) > 0.05
    }

    private func autoExpandTranscriptIfFailed() {
        if isSynthesisFailed, let txt = resolvedPresetTranscript, !txt.isEmpty {
            if !autoExpandedForFailure {
                autoExpandedForFailure = true
                transcriptState = .ready(txt)
                inlineTranscriptOpen = true
            }
        } else if !isSynthesisFailed {
            autoExpandedForFailure = false
        }
    }

    private func syncSourceWithCoordinator() {
        let currentId = memoId
        if let previousId = lastObservedMemoId, previousId != currentId {
            coordinator.rebindMemoId(from: previousId, to: currentId, updatedSource: currentSource)
        }
        lastObservedMemoId = currentId
        coordinator.handleSourceUpdated(currentSource)
    }

    private func handleVoiceMemoAppear() {
        localSpeed = coordinator.speed(for: memoId)
        syncSourceWithCoordinator()
        autoExpandTranscriptIfFailed()
    }

    private func preloadVoiceMemoDuration() async {
        if hasAudioFile && !isLoadedHere {
            if let ms = att?.durationMs, ms > 0 {
                preloadedDuration = ms / 1000.0
                return
            }
            await ChatScrollActivityMonitor.shared.waitUntilScrollSettles(settleNs: 140_000_000)
            guard !Task.isCancelled else { return }
            await preloadDurationIfNeeded()
            return
        }
        if preloadedDuration <= 0, let ms = att?.durationMs, ms > 0 {
            preloadedDuration = ms / 1000.0
        } else if preloadedDuration <= 0, let txt = resolvedPresetTranscript, !txt.isEmpty {
            preloadedDuration = TranscriptEntry.estimateSpokenDurationMs(txt) / 1000.0
        }
        if preloadedDuration <= 0 {
            await ChatScrollActivityMonitor.shared.waitUntilScrollSettles(settleNs: 140_000_000)
            guard !Task.isCancelled else { return }
            await preloadDurationIfNeeded()
        }
    }

    var body: some View {
        voiceMemoContent(speedActive: isSpeedActive)
        .task(id: "\(inlineTranscriptOpen)|\(transcriptReloadNonce)") {
            guard inlineTranscriptOpen else { return }
            await loadInlineTranscriptIfNeeded()
        }
        .onAppear(perform: handleVoiceMemoAppear)
        .onChange(of: memoId) { _, _ in
            syncSourceWithCoordinator()
        }
        .onChange(of: hasAudioFile) { _, ready in
            if ready, let ms = att?.durationMs, ms > 0, preloadedDuration <= 0 {
                preloadedDuration = ms / 1000.0
            }
            syncSourceWithCoordinator()
        }
        .onChange(of: att?.audioStatus) { _, _ in
            syncSourceWithCoordinator()
            autoExpandTranscriptIfFailed()
        }
        .task(id: "\(isSynthesizing)|\(att?.liveStreamUrl ?? "")") {
            if isSynthesizing {
                withAnimation(.easeInOut(duration: 0.9).repeatForever(autoreverses: true)) {
                    synthPulse = true
                }
                syncSourceWithCoordinator()
            } else {
                withAnimation(.easeOut(duration: 0.15)) {
                    synthPulse = false
                }
            }
        }
        .task(id: att?.path ?? att?.id ?? fallbackTranscript ?? "") {
            await preloadVoiceMemoDuration()
        }
        .onDisappear {
            // Do NOT unregister or stop the player when scrolled off-screen.
            if isScrubbing {
                coordinator.setScrubbing(false, for: memoId)
            }
        }
    }

    private func voiceMemoContent(speedActive: Bool) -> some View {
        VStack(alignment: isUser ? .trailing : .leading, spacing: 4) {
            HStack(spacing: 8) {
                playToggleButton
                waveformScrubberView()
                speedAndDurationStack(speedActive: speedActive)
            }
            .padding(.leading, 9)
            .padding(.trailing, 13)
            .padding(.vertical, 9)
            .frame(maxWidth: 304)
            .background(palette.bgCard)
            .clipShape(RoundedRectangle(cornerRadius: 26, style: .continuous))
            .contentShape(Rectangle())

            if inlineTranscriptOpen {
                inlineTranscriptCard()
                    .frame(maxWidth: 304, alignment: .leading)
                    .transition(.opacity.combined(with: .scale(scale: 0.98, anchor: .top)))
            }

            if VoiceMemoPlaybackPolicy.shouldShowAutoAdvanceRow(
                memoId: memoId,
                isPlayingHere: isPlayingHere,
                activeMemoId: coordinator.activeMemoId,
                lastInteractedMemoId: coordinator.lastInteractedMemoId
            ) {
                autoAdvanceToggleRow
            }

            if let loadError = loadErrorHere, !loadError.isEmpty {
                loadErrorButton()
            }
        }
    }

    private var playToggleButton: some View {
        let playing = isPlayingHere
        let loading = isLoadingHere
        let waiting = waitingForSynthesisHere
        return Button {
            RokBotHaptics.tick()
            Task { await coordinator.togglePlayback(for: currentSource) }
        } label: {
            ZStack {
                Color.clear
                    .frame(width: 38, height: 38)
                    .contentShape(Circle())
                if loading || waiting {
                    ProgressView()
                        .scaleEffect(0.72)
                        .tint(palette.textPrimary)
                } else {
                    Image(systemName: playing ? "pause.fill" : "play.fill")
                        .font(.system(size: 16, weight: .semibold))
                        .foregroundStyle(palette.textPrimary)
                        .offset(x: playing ? 0 : 1)
                }
            }
        }
        .buttonStyle(RokBotTactileButtonStyle(pressedScale: 0.90))
        .accessibilityLabel(playing ? L10n.t("暂停语音", "Pause audio") : L10n.t("播放语音", "Play audio"))
    }

    private func waveformScrubberView() -> some View {
        VoiceMemoWaveformView(
            memoId: memoId,
            isLoadedHere: isLoadedHere,
            isPlayingHere: isPlayingHere,
            isSynthesizing: isSynthesizing,
            synthPulse: synthPulse,
            preloadedDuration: preloadedDuration,
            palette: palette,
            coordinator: coordinator,
            currentSource: currentSource,
            amplitudeAt: waveformAmplitude(index:total:),
            isScrubbing: $isScrubbing,
            scrubFraction: $scrubFraction,
            inlineTranscriptOpen: $inlineTranscriptOpen
        )
    }

    private func speedAndDurationStack(speedActive: Bool) -> some View {
        VStack(alignment: .center, spacing: 1) {
            Button {
                RokBotHaptics.tick()
                withAnimation(.easeInOut(duration: 0.16)) {
                    localSpeed = coordinator.cycleSpeed(for: memoId)
                }
            } label: {
                Text(speedLabel)
                    .font(.system(size: 11, weight: .semibold, design: .monospaced))
                    .monospacedDigit()
                    .foregroundStyle(palette.textPrimary)
                    .frame(minWidth: 38)
                    .padding(.vertical, 3)
                    .background(palette.textPrimary.opacity(speedActive ? 0.14 : 0.07))
                    .clipShape(Capsule())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(L10n.t("播放倍速 \(speedLabel)", "Playback speed \(speedLabel)"))

            VoiceMemoClockText(
                isLoadedHere: isLoadedHere,
                isPlayingHere: isPlayingHere,
                isSynthesizing: isSynthesizing,
                isSynthesisFailed: isSynthesisFailed,
                preloadedDuration: preloadedDuration,
                isScrubbing: isScrubbing,
                scrubFraction: scrubFraction,
                palette: palette,
                coordinator: coordinator
            )
        }
    }

    private var autoAdvanceToggleRow: some View {
        HStack(spacing: 6) {
            Button {
                RokBotHaptics.tick()
                withAnimation(.spring(response: 0.24, dampingFraction: 0.82)) {
                    coordinator.autoAdvanceEnabled.toggle()
                }
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: coordinator.autoAdvanceEnabled ? "infinity.circle.fill" : "infinity.circle")
                        .font(.system(size: 11.5, weight: .semibold))
                    Text(L10n.t("自动连播下一条", "Auto-play next"))
                        .font(.system(size: 11, weight: .medium))
                }
                .foregroundStyle(coordinator.autoAdvanceEnabled ? palette.bgCard : palette.textSecondary)
                .padding(.horizontal, 10)
                .padding(.vertical, 4)
                .background(coordinator.autoAdvanceEnabled ? palette.textPrimary : palette.bgSurface2)
                .clipShape(Capsule())
            }
            .buttonStyle(.plain)
        }
    }

    private func loadErrorButton() -> some View {
        Button {
            RokBotHaptics.lightClick()
            Task {
                if isSynthesisFailed, let eid = entryId?.trimmingCharacters(in: .whitespacesAndNewlines), !eid.isEmpty {
                    await coordinator.retrySynthesisAndPlay(for: currentSource, entryId: eid)
                } else {
                    await coordinator.togglePlayback(for: currentSource)
                }
            }
        } label: {
            HStack(spacing: 5) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .font(.system(size: 11))
                Text(
                    isSynthesisFailed
                        ? L10n.t("语音合成失败 · 点按重试", "Synthesis failed · Tap to retry")
                        : L10n.t("语音播放失败 · 点按重试", "Playback failed · Tap to retry")
                )
                    .font(.system(size: 11.5, weight: .medium))
            }
            .foregroundStyle(palette.danger)
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(palette.danger.opacity(0.10))
            .clipShape(Capsule())
        }
        .buttonStyle(.plain)
    }

    @ViewBuilder
    private func inlineTranscriptCard() -> some View {
        Group {
            switch transcriptState {
            case .idle, .loading:
                HStack(spacing: 8) {
                    ProgressView()
                        .scaleEffect(0.68)
                        .tint(palette.textMuted)
                    Text(L10n.t("正在转文字…", "Transcribing…"))
                        .font(.system(size: 12.5))
                        .foregroundStyle(palette.textMuted)
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)

            case .ready(let text):
                HStack(alignment: .top, spacing: 4) {
                    VoiceMemoInlineKaraokeTextView(
                        text: text,
                        isLoadedHere: isLoadedHere,
                        isPlayingHere: isPlayingHere,
                        isScrubbing: isScrubbing,
                        scrubFraction: scrubFraction,
                        preloadedDuration: preloadedDuration,
                        palette: palette,
                        coordinator: coordinator
                    )

                    Button {
                        UIPasteboard.general.string = text
                        RokBotHaptics.confirm()
                        withAnimation(.easeInOut(duration: 0.16)) {
                            copiedTranscript = true
                        }
                        Task {
                            try? await Task.sleep(for: .seconds(1.5))
                            copiedTranscript = false
                        }
                    } label: {
                        Image(systemName: copiedTranscript ? "checkmark" : "doc.on.doc")
                            .font(.system(size: 13, weight: .medium))
                            .foregroundStyle(copiedTranscript ? palette.textPrimary : palette.textSecondary)
                            .frame(width: 28, height: 28)
                            .contentShape(Circle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(L10n.t("复制文字", "Copy transcript"))
                }
                .padding(.leading, 12)
                .padding(.trailing, 6)
                .padding(.vertical, 8)

            case .gone:
                Text(L10n.t("语音文件已不可用", "Audio file unavailable"))
                    .font(.system(size: 12.5))
                    .foregroundStyle(palette.textMuted)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 9)

            case .failed(let message):
                HStack(spacing: 6) {
                    Text(message)
                        .font(.system(size: 12.5))
                        .foregroundStyle(palette.textMuted)
                        .lineLimit(2)
                        .frame(maxWidth: .infinity, alignment: .leading)

                    Button {
                        RokBotHaptics.tick()
                        transcriptReloadNonce += 1
                    } label: {
                        Image(systemName: "arrow.clockwise")
                            .font(.system(size: 13, weight: .medium))
                            .foregroundStyle(palette.textSecondary)
                            .frame(width: 28, height: 28)
                            .contentShape(Circle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(L10n.t("重试转文字", "Retry transcription"))
                }
                .padding(.leading, 12)
                .padding(.trailing, 6)
                .padding(.vertical, 7)
            }
        }
        .background(palette.bgSurface2.opacity(0.72))
        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
    }

    private func loadInlineTranscriptIfNeeded() async {
        if let preset = resolvedPresetTranscript {
            transcriptState = .ready(preset)
            return
        }
        if case .ready = transcriptState, transcriptReloadNonce == 0 {
            return
        }
        guard let att else {
            transcriptState = .gone
            return
        }
        transcriptState = .loading
        do {
            let audioData: Data
            switch await fetchAttachmentAudioForTranscription(att: att, agentId: agentId, http: http) {
            case .data(let data):
                audioData = data
            case .gone:
                transcriptState = .gone
                return
            case .failed(let msg):
                transcriptState = .failed(msg)
                return
            }

            let rawText = try await http.transcribeAudio(
                wavBase64: audioData.base64EncodedString(),
                mimeType: resolvedMimeType
            )
            let clean = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
            if clean.isEmpty {
                transcriptState = .failed(L10n.t("未识别到语音内容", "No speech recognized"))
            } else {
                cachedTranscript = clean
                VoiceMemoTranscriptCache.set(transcriptCacheKey, value: clean)
                transcriptState = .ready(clean)
            }
        } catch let err as RokBotError {
            if err.statusCode == 404 || err.statusCode == 410 {
                transcriptState = .gone
            } else {
                transcriptState = .failed(err.localizedDescription)
            }
        } catch {
            transcriptState = .failed(error.localizedDescription)
        }
    }

    private func preloadDurationIfNeeded() async {
        guard let att,
              let spec = await resolveAttachmentStreamRequest(att: att, agentId: agentId, http: http),
              await isValidatedAttachmentStreamURL(spec.url, http: http) else { return }
        let options: [String: Any] = spec.headers.isEmpty ? [:] : ["AVURLAssetHTTPHeaderFieldsKey": spec.headers]
        let asset = AVURLAsset(url: spec.url, options: options)
        if let loaded = try? await asset.load(.duration), loaded.seconds.isFinite, loaded.seconds > 0 {
            preloadedDuration = loaded.seconds
        }
    }
}

private struct VoiceMemoWaveformView: View {
    let memoId: String
    let isLoadedHere: Bool
    let isPlayingHere: Bool
    let isSynthesizing: Bool
    let synthPulse: Bool
    let preloadedDuration: Double
    let palette: RokBotPalette
    let coordinator: VoiceMemoPlaybackCoordinator
    let currentSource: VoiceMemoPlaybackSource
    let amplitudeAt: (Int, Int) -> CGFloat
    @Binding var isScrubbing: Bool
    @Binding var scrubFraction: Double
    @Binding var inlineTranscriptOpen: Bool

    var body: some View {
        let currentTime = isLoadedHere ? coordinator.currentTime : 0
        let dur = (isLoadedHere && coordinator.duration > 0) ? coordinator.duration : preloadedDuration
        let liveProgress: Double = dur > 0 ? min(1.0, max(0.0, currentTime / dur)) : 0.0
        let displayProgress = isScrubbing ? scrubFraction : liveProgress

        Canvas { ctx, size in
            let barW: CGFloat = 2.0
            let gap: CGFloat = 2.0
            let step = barW + gap
            let barCount = max(12, min(72, Int((size.width + gap) / step)))
            let totalW = CGFloat(barCount) * barW + CGFloat(max(0, barCount - 1)) * gap
            let startX = max(0, (size.width - totalW) * 0.5)
            let maxBarH = size.height
            let minBarH: CGFloat = 3.0
            let activeColor = palette.textPrimary
            let idleColor = palette.textPrimary.opacity(0.35)

            for idx in 0..<barCount {
                let amp = amplitudeAt(idx, barCount)
                let h = max(minBarH, amp * maxBarH)
                let x = startX + CGFloat(idx) * step
                let y = (size.height - h) * 0.5
                let rect = CGRect(x: x, y: y, width: barW, height: h)
                let path = Path(roundedRect: rect, cornerRadius: barW * 0.5)
                let frac = Double(idx + 1) / Double(barCount)
                let lit = frac <= displayProgress + 0.001
                ctx.fill(path, with: .color(lit ? activeColor : idleColor))
            }
        }
        .frame(minWidth: 120, maxWidth: .infinity)
        .frame(height: isScrubbing ? 24 : 20)
        .frame(height: 38)
        .opacity((isSynthesizing && !isPlayingHere && currentTime <= 0) ? (synthPulse ? 0.42 : 0.92) : 1.0)
        .contentShape(Rectangle())
        .overlay {
            HorizontalScrubOverlay(
                coordinator: nil,
                onScrubFraction: { frac in
                    if !isScrubbing {
                        isScrubbing = true
                        coordinator.setScrubbing(true, for: memoId)
                        RokBotHaptics.tick()
                    }
                    scrubFraction = frac
                },
                onScrubEnded: { frac in
                    if isScrubbing {
                        isScrubbing = false
                        coordinator.setScrubbing(false, for: memoId)
                        Task { await coordinator.seek(for: currentSource, fraction: frac) }
                    } else {
                        RokBotHaptics.tick()
                        withAnimation(.easeInOut(duration: 0.20)) {
                            inlineTranscriptOpen.toggle()
                        }
                    }
                }
            )
        }
        .accessibilityHint(L10n.t("点按展开语音文字，左右滑动定位进度", "Tap to expand transcript, drag to scrub"))
    }
}

private struct VoiceMemoClockText: View {
    let isLoadedHere: Bool
    let isPlayingHere: Bool
    let isSynthesizing: Bool
    let isSynthesisFailed: Bool
    let preloadedDuration: Double
    let isScrubbing: Bool
    let scrubFraction: Double
    let palette: RokBotPalette
    let coordinator: VoiceMemoPlaybackCoordinator

    var body: some View {
        let currentTime = isLoadedHere ? coordinator.currentTime : 0
        let dur = (isLoadedHere && coordinator.duration > 0) ? coordinator.duration : preloadedDuration
        let showSynthesizingPlaceholder = isSynthesizing && !isPlayingHere && currentTime <= 0
        let elapsed = (isScrubbing && dur > 0) ? (scrubFraction * dur) : currentTime
        let remaining = max(0.0, dur - elapsed)

        if showSynthesizingPlaceholder {
            Text(L10n.t("合成中…", "Generating…"))
                .font(.system(size: 10.5, weight: .regular))
                .lineLimit(1)
                .foregroundStyle(palette.textSecondary)
        } else {
            Text(!isSynthesisFailed ? (dur > 0 ? formatShortClock(remaining) : formatShortClock(currentTime)) : "--:--")
                .font(.system(size: 11.5, weight: .regular))
                .monospacedDigit()
                .foregroundStyle(palette.textSecondary)
        }
    }
}

private final class KaraokeAttributedBox: NSObject {
    let sourceText: String
    let layout: KaraokeTranscriptLayout
    let baseAttributed: AttributedString

    init(sourceText: String, layout: KaraokeTranscriptLayout, baseAttributed: AttributedString) {
        self.sourceText = sourceText
        self.layout = layout
        self.baseAttributed = baseAttributed
    }
}

private enum KaraokeAttributedStringCache {
    nonisolated(unsafe) static let cache: NSCache<NSString, KaraokeAttributedBox> = {
        let c = NSCache<NSString, KaraokeAttributedBox>()
        c.countLimit = 64
        c.totalCostLimit = 1024 * 1024
        return c
    }()
}

private struct VoiceMemoInlineKaraokeTextView: View {
    let text: String
    let isLoadedHere: Bool
    let isPlayingHere: Bool
    let isScrubbing: Bool
    let scrubFraction: Double
    let preloadedDuration: Double
    let palette: RokBotPalette
    let coordinator: VoiceMemoPlaybackCoordinator

    var body: some View {
        let currentTime = isLoadedHere ? coordinator.currentTime : 0
        let dur = (isLoadedHere && coordinator.duration > 0) ? coordinator.duration : preloadedDuration
        let liveProgress: Double = dur > 0 ? min(1.0, max(0.0, currentTime / dur)) : 0.0
        let displayProgress = isScrubbing ? scrubFraction : liveProgress
        let segments = KaraokeTranscriptSegmenter.segment(text)
        let spokenCount: Int = {
            guard isPlayingHere || isScrubbing || displayProgress > 0.001, !segments.isEmpty else {
                return -1
            }
            return KaraokeTranscriptSegmenter.spokenSegmentCount(in: segments, progress: displayProgress)
        }()

        KaraokeRenderedTextView(
            text: text,
            segments: segments,
            spokenCount: spokenCount,
            isDark: palette.isDark,
            primaryColor: palette.textPrimary,
            secondaryColor: palette.textSecondary
        )
        .equatable()
    }
}

private struct KaraokeRenderedTextView: View, Equatable {
    let text: String
    let segments: [KaraokeTranscriptSegment]
    let spokenCount: Int
    let isDark: Bool
    let primaryColor: Color
    let secondaryColor: Color

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.spokenCount == rhs.spokenCount && lhs.isDark == rhs.isDark && lhs.text == rhs.text
    }

    var body: some View {
        Text(Self.attributedTranscript(
            text: text,
            segments: segments,
            spokenCount: spokenCount,
            isDark: isDark,
            primaryColor: primaryColor,
            secondaryColor: secondaryColor
        ))
        .font(.system(size: 13.5))
        .lineSpacing(4)
        .textSelection(.enabled)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private static func baseTemplate(
        text: String,
        segments: [KaraokeTranscriptSegment],
        isDark: Bool,
        secondaryColor: Color
    ) -> KaraokeAttributedBox {
        let cacheKey = "\(isDark ? 1 : 0)|\(text.count):\(text.hashValue)" as NSString
        if let hit = KaraokeAttributedStringCache.cache.object(forKey: cacheKey),
           hit.sourceText == text {
            return hit
        }
        let layout = KaraokeTranscriptSegmenter.buildPreservedLayout(for: text, segments: segments)
        var base = AttributedString(layout.joinedText)
        base.foregroundColor = secondaryColor
        base.font = .system(size: 13.5, weight: .regular)
        let box = KaraokeAttributedBox(sourceText: text, layout: layout, baseAttributed: base)
        if text.utf8.count <= 32_768 {
            KaraokeAttributedStringCache.cache.setObject(box, forKey: cacheKey, cost: text.utf8.count)
        }
        return box
    }

    private static func attributedTranscript(
        text: String,
        segments: [KaraokeTranscriptSegment],
        spokenCount: Int,
        isDark: Bool,
        primaryColor: Color,
        secondaryColor: Color
    ) -> AttributedString {
        guard spokenCount >= 0, !segments.isEmpty else {
            var plain = AttributedString(text)
            plain.foregroundColor = primaryColor
            return plain
        }
        let box = baseTemplate(
            text: text,
            segments: segments,
            isDark: isDark,
            secondaryColor: secondaryColor
        )
        guard spokenCount > 0 else {
            return box.baseAttributed
        }
        var out = box.baseAttributed
        if let endIdx = KaraokeTranscriptSegmenter.spokenPrefixEndIndex(
            in: out,
            layout: box.layout,
            spokenCount: spokenCount
        ) {
            let spokenRange = out.startIndex..<endIdx
            out[spokenRange].foregroundColor = primaryColor
            out[spokenRange].font = .system(size: 13.5, weight: .medium)
        }
        return out
    }
}

// MARK: - 17 Colored Folded-Page FileKindIcon, FileAttachmentCard & AudioNowPlaying

struct FileKindIcon: View {
    let filename: String
    var mimeType: String? = nil
    var size: CGFloat = 36

    private struct KindSpec {
        let color: Color
        let badge: String
        let symbol: String?
    }

    private static func spec(for filename: String, mimeType: String?) -> KindSpec {
        let ext = (filename as NSString).pathExtension.lowercased()
        let mime = (mimeType ?? "").lowercased()
        switch ext {
        case "pdf":
            return KindSpec(color: Color(rokHex: "#DC2626"), badge: "PDF", symbol: nil)
        case "doc", "docx", "rtf", "pages":
            return KindSpec(color: Color(rokHex: "#2563EB"), badge: ext.uppercased(), symbol: nil)
        case "xls", "xlsx", "csv", "numbers":
            return KindSpec(color: Color(rokHex: "#16A34A"), badge: ext.uppercased(), symbol: nil)
        case "ppt", "pptx", "key":
            return KindSpec(color: Color(rokHex: "#EA580C"), badge: ext.uppercased(), symbol: nil)
        case "txt", "log":
            return KindSpec(color: Color(rokHex: "#64748B"), badge: ext.uppercased(), symbol: nil)
        case "md", "markdown":
            return KindSpec(color: Color(rokHex: "#4F46E5"), badge: "MD", symbol: nil)
        case "json", "yaml", "yml", "xml", "toml":
            return KindSpec(color: Color(rokHex: "#D97706"), badge: ext.uppercased(), symbol: nil)
        case "swift", "ts", "tsx", "js", "jsx", "py", "go", "rs", "java", "kt", "c", "cpp", "h", "rb":
            return KindSpec(color: Color(rokHex: "#0D9488"), badge: ext.uppercased(), symbol: nil)
        case "html", "htm", "css", "scss":
            return KindSpec(color: Color(rokHex: "#0891B2"), badge: ext.uppercased(), symbol: nil)
        case "zip", "tar", "gz", "tgz", "7z", "rar":
            return KindSpec(color: Color(rokHex: "#7C3AED"), badge: ext.uppercased(), symbol: nil)
        case "mp3", "m4a", "wav", "ogg", "aac", "flac":
            return KindSpec(color: Color(rokHex: "#DB2777"), badge: ext.uppercased(), symbol: "waveform")
        case "mp4", "mov", "webm", "mkv", "m4v":
            return KindSpec(color: Color(rokHex: "#6D28D9"), badge: ext.uppercased(), symbol: "play.fill")
        case "png", "jpg", "jpeg", "webp", "gif", "heic", "svg":
            return KindSpec(color: Color(rokHex: "#059669"), badge: ext.uppercased(), symbol: "photo")
        case "sql", "db", "sqlite":
            return KindSpec(color: Color(rokHex: "#0284C7"), badge: ext.uppercased(), symbol: nil)
        case "sh", "zsh", "bash":
            return KindSpec(color: Color(rokHex: "#047857"), badge: ext.uppercased(), symbol: nil)
        case "env", "ini", "conf", "cfg", "plist":
            return KindSpec(color: Color(rokHex: "#52525B"), badge: ext.uppercased(), symbol: nil)
        default:
            if mime.hasPrefix("audio/") {
                return KindSpec(color: Color(rokHex: "#DB2777"), badge: "AUD", symbol: "waveform")
            }
            let fallback = ext.isEmpty ? "FILE" : String(ext.prefix(4)).uppercased()
            return KindSpec(color: Color(rokHex: "#71717A"), badge: fallback, symbol: nil)
        }
    }

    var body: some View {
        let info = Self.spec(for: filename, mimeType: mimeType)
        let width = size * (30.0 / 36.0)
        let height = size
        let scale = size / 36.0
        ZStack(alignment: .topTrailing) {
            FoldedPageShape()
                .fill(info.color)
                .frame(width: width, height: height)

            FoldedCornerShape()
                .fill(Color.white.opacity(0.32))
                .frame(width: 9 * scale, height: 9 * scale)

            VStack(spacing: 2 * scale) {
                Spacer(minLength: 8 * scale)
                if let symbol = info.symbol {
                    Image(systemName: symbol)
                        .font(.system(size: 10 * scale, weight: .bold))
                        .foregroundStyle(.white.opacity(0.95))
                }
                Text(String(info.badge.prefix(4)))
                    .font(.system(size: 7.5 * scale, weight: .heavy, design: .rounded))
                    .foregroundStyle(.white)
                    .lineLimit(1)
                    .minimumScaleFactor(0.75)
                    .padding(.bottom, 4 * scale)
            }
            .frame(width: width, height: height)
        }
    }
}

private struct FoldedPageShape: Shape {
    func path(in rect: CGRect) -> Path {
        let fold: CGFloat = 9
        let r: CGFloat = 5
        var path = Path()
        path.move(to: CGPoint(x: r, y: 0))
        path.addLine(to: CGPoint(x: rect.width - fold, y: 0))
        path.addLine(to: CGPoint(x: rect.width, y: fold))
        path.addLine(to: CGPoint(x: rect.width, y: rect.height - r))
        path.addQuadCurve(to: CGPoint(x: rect.width - r, y: rect.height), control: CGPoint(x: rect.width, y: rect.height))
        path.addLine(to: CGPoint(x: r, y: rect.height))
        path.addQuadCurve(to: CGPoint(x: 0, y: rect.height - r), control: CGPoint(x: 0, y: rect.height))
        path.addLine(to: CGPoint(x: 0, y: r))
        path.addQuadCurve(to: CGPoint(x: r, y: 0), control: CGPoint(x: 0, y: 0))
        path.closeSubpath()
        return path
    }
}

private struct FoldedCornerShape: Shape {
    func path(in rect: CGRect) -> Path {
        var path = Path()
        path.move(to: CGPoint(x: 0, y: 0))
        path.addLine(to: CGPoint(x: rect.width, y: rect.height))
        path.addLine(to: CGPoint(x: 0, y: rect.height))
        path.closeSubpath()
        return path
    }
}

struct FileAttachmentCard: View {
    let att: AttachmentRef
    let agentId: String
    let isUser: Bool
    let http: RokBotHTTPClient
    let palette: RokBotPalette
    var fallbackTranscript: String? = nil

    @State private var loading = false
    @State private var previewURL: URL?
    @State private var shareURL: URL?
    @State private var showAudioNowPlaying = false

    private var isAudioAttachment: Bool {
        let mime = (att.mimeType ?? "").lowercased()
        if mime.hasPrefix("audio/") { return true }
        let ext = (att.name as NSString).pathExtension.lowercased()
        return ["mp3", "m4a", "wav", "ogg", "aac", "flac"].contains(ext)
    }

    private var strippedBaseName: String {
        let ns = att.name as NSString
        let ext = ns.pathExtension
        if !ext.isEmpty {
            let base = ns.deletingPathExtension
            if !base.isEmpty { return base }
        }
        return att.name
    }

    private var fileSubtitle: String {
        let ext = (att.name as NSString).pathExtension.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        var parts: [String] = []
        if !ext.isEmpty {
            parts.append(ext)
        }
        if let sz = att.sizeBytes, sz > 0 {
            parts.append(ByteCountFormatter.string(fromByteCount: Int64(sz), countStyle: .file))
        }
        return parts.joined(separator: " · ")
    }

    var body: some View {
        Button {
            RokBotHaptics.lightClick()
            if isAudioAttachment {
                showAudioNowPlaying = true
            } else {
                Task { await openPreview() }
            }
        } label: {
            HStack(spacing: 12) {
                FileKindIcon(filename: att.name, mimeType: att.mimeType, size: 44)

                VStack(alignment: .leading, spacing: 3) {
                    Text(strippedBaseName)
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(palette.textPrimary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    if !fileSubtitle.isEmpty {
                        Text(fileSubtitle)
                            .font(.system(size: 12, weight: .regular))
                            .monospacedDigit()
                            .foregroundStyle(palette.textSecondary)
                            .lineLimit(1)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                if loading {
                    ProgressView()
                        .scaleEffect(0.75)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .frame(maxWidth: 276, alignment: .leading)
            .background(palette.bgCard)
            .clipShape(RoundedRectangle(cornerRadius: 24, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 24, style: .continuous)
                    .stroke(palette.textPrimary.opacity(0.12), lineWidth: 0.5)
            )
        }
        .buttonStyle(RokBotRowPressStyle())
        .contextMenu {
            Button {
                RokBotHaptics.lightClick()
                Task { await openShare() }
            } label: {
                Label(L10n.t("下载并分享", "Download & Share"), systemImage: "arrow.down.circle")
            }
            if !isAudioAttachment {
                Button {
                    RokBotHaptics.lightClick()
                    Task { await openPreview() }
                } label: {
                    Label(L10n.t("预览", "Preview"), systemImage: "eye")
                }
            }
        }
        .sheet(isPresented: $showAudioNowPlaying) {
            AudioNowPlayingSheet(
                att: att,
                agentId: agentId,
                http: http,
                fallbackTranscript: fallbackTranscript
            )
            .presentationDetents([.medium, .large])
            .presentationCornerRadius(RokBotRadius.sheet)
        }
        .sheet(isPresented: Binding(get: { previewURL != nil }, set: { if !$0 { previewURL = nil } })) {
            if let previewURL {
                FilePreviewSheet(
                    filename: att.name,
                    mimeType: att.mimeType,
                    sizeBytes: att.sizeBytes,
                    fileURL: previewURL
                )
            }
        }
        .sheet(isPresented: Binding(get: { shareURL != nil }, set: { if !$0 { shareURL = nil } })) {
            if let shareURL {
                FileAttachmentShareSheet(url: shareURL)
            }
        }
    }

    private func resolveLocalFileURL() async -> URL? {
        let safeName = att.name.replacingOccurrences(of: "/", with: "_")
        let hostKey = await http.currentHostCacheKey()
        let sizePart = att.sizeBytes.map(String.init) ?? ""
        let rawKey = "file|\(hostKey)|\(agentId)|\(MediaDiskCache.normalizePath(att.path ?? safeName))|\(sizePart)"
        let stableKey = MediaDiskCache.sha256Hex(rawKey)
        let dest = FileManager.default.temporaryDirectory.appendingPathComponent("ql_\(stableKey.prefix(20))_\(safeName)")
        if FileManager.default.fileExists(atPath: dest.path) {
            TemporaryAttachmentCachePruner.touch(dest)
            TemporaryAttachmentCachePruner.schedulePruneIfNeeded(excluding: [dest])
            return dest
        }
        if let spec = await resolveAttachmentStreamRequest(att: att, agentId: agentId, http: http, download: true) {
            if spec.url.isFileURL {
                return spec.url
            }
            if await isValidatedAttachmentStreamURL(spec.url, http: http),
               let res = try? await http.downloadURLToTempFile(
                url: spec.url,
                headers: spec.headers,
                destinationURL: dest,
                timeout: 90
            ), (200...299).contains(res.statusCode) {
                TemporaryAttachmentCachePruner.schedulePruneIfNeeded(excluding: [res.url])
                return res.url
            }
        }
        // Fallback for legacy Hosts where /local/attachments/stream returns 404 or ENOENT
        if let rawPath = att.path, !rawPath.isEmpty {
            let trimmedRaw = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
            let lowerRaw = trimmedRaw.lowercased()
            if lowerRaw.hasPrefix("http://") || lowerRaw.hasPrefix("https://") {
                guard let url = URL(string: trimmedRaw),
                      await isValidatedAttachmentStreamURL(url, http: http) else {
                    return nil
                }
                var headers: [String: String] = [:]
                if await http.isPairedHostURL(url), let token = await http.currentToken(), !token.isEmpty {
                    headers["Authorization"] = "Bearer \(token)"
                }
                if let res = try? await http.downloadURLToTempFile(url: url, headers: headers, destinationURL: dest, timeout: 90),
                   (200...299).contains(res.statusCode) {
                    TemporaryAttachmentCachePruner.schedulePruneIfNeeded(excluding: [res.url])
                    return res.url
                }
                return nil
            }
            if let tempURL = try? await http.downloadAttachmentToTempFile(
                agentId: agentId,
                path: rawPath,
                filenameHint: safeName,
                sizeBytes: att.sizeBytes
            ) {
                return tempURL
            }
            if rawPath.hasPrefix("/local/") {
                if let url = await http.resolveAbsoluteURL(pathOrUrl: rawPath),
                   await isValidatedAttachmentStreamURL(url, http: http) {
                    var headers: [String: String] = [:]
                    if await http.isPairedHostURL(url), let token = await http.currentToken(), !token.isEmpty {
                        headers["Authorization"] = "Bearer \(token)"
                    }
                    if let res = try? await http.downloadURLToTempFile(url: url, headers: headers, destinationURL: dest, timeout: 90),
                       (200...299).contains(res.statusCode) {
                        TemporaryAttachmentCachePruner.schedulePruneIfNeeded(excluding: [res.url])
                        return res.url
                    }
                }
            }
        }
        return nil
    }

    private func openPreview() async {
        guard !loading else { return }
        loading = true
        defer { loading = false }
        previewURL = await resolveLocalFileURL()
    }

    private func openShare() async {
        guard !loading else { return }
        loading = true
        defer { loading = false }
        shareURL = await resolveLocalFileURL()
    }
}

private struct FileAttachmentShareSheet: UIViewControllerRepresentable {
    let url: URL

    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: [url], applicationActivities: nil)
    }

    func updateUIViewController(_ uiViewController: UIActivityViewController, context: Context) {}
}

struct AudioNowPlayingSheet: View {
    let att: AttachmentRef
    let agentId: String
    let http: RokBotHTTPClient
    var fallbackTranscript: String? = nil

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme

    @State private var player: AVPlayer?
    @State private var isPlaying = false
    @State private var isLoading = false
    @State private var currentTime: Double = 0
    @State private var duration: Double = 0
    @State private var speed: Float = 1.0
    @State private var volume: Float = 1.0
    @State private var timeObserver: Any?
    @State private var isScrubbing = false
    @State private var scrubTime: Double = 0
    @State private var showTranscriptSheet = false
    @State private var inlineKaraokeOpen = false
    @State private var cachedTranscript: String? = nil

    private var displayTitle: String {
        let ns = att.name as NSString
        let base = ns.deletingPathExtension
        return base.isEmpty ? att.name : base
    }

    private var speedLabel: String {
        if abs(speed - 1.5) < 0.05 { return "1.5×" }
        if abs(speed - 2.0) < 0.05 { return "2×" }
        return "1×"
    }

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        let activeTime = isScrubbing ? scrubTime : currentTime

        NavigationStack {
            VStack(spacing: 22) {
                Spacer(minLength: 4)

                // Artwork card with 0.86 ↔ 1.0 spring scale
                ZStack {
                    RoundedRectangle(cornerRadius: 24, style: .continuous)
                        .fill(
                            LinearGradient(
                                colors: [Color(rokHex: "#DB2777").opacity(0.22), p.bgSurface2],
                                startPoint: .topLeading,
                                endPoint: .bottomTrailing
                            )
                        )
                        .frame(width: 176, height: 176)
                        .overlay(
                            RoundedRectangle(cornerRadius: 24, style: .continuous)
                                .stroke(p.border, lineWidth: 1)
                        )
                        .shadow(color: Color.black.opacity(isPlaying ? 0.16 : 0.06), radius: isPlaying ? 18 : 6, y: isPlaying ? 8 : 2)

                    VStack(spacing: 10) {
                        FileKindIcon(filename: att.name, mimeType: att.mimeType)
                            .scaleEffect(1.6)
                        Text((att.name as NSString).pathExtension.uppercased())
                            .font(.system(size: 11, weight: .bold, design: .monospaced))
                            .foregroundStyle(p.textSecondary)
                            .padding(.top, 8)
                    }
                }
                .scaleEffect(isPlaying ? 1.0 : 0.86)
                .animation(.spring(response: 0.42, dampingFraction: 0.68), value: isPlaying)

                VStack(spacing: 4) {
                    Text(displayTitle)
                        .font(.system(size: 17, weight: .bold))
                        .foregroundStyle(p.textPrimary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    if let sz = att.sizeBytes, sz > 0 {
                        Text(ByteCountFormatter.string(fromByteCount: Int64(sz), countStyle: .file))
                            .font(.system(size: 12, design: .monospaced))
                            .foregroundStyle(p.textSecondary)
                    }
                }
                .padding(.horizontal, 24)

                // Scrub slider
                VStack(spacing: 4) {
                    Slider(
                        value: Binding(
                            get: { duration > 0 ? min(duration, activeTime) : 0 },
                            set: { val in
                                isScrubbing = true
                                scrubTime = val
                            }
                        ),
                        in: 0...max(1, duration),
                        onEditingChanged: { editing in
                            if !editing {
                                isScrubbing = false
                                Task { await seek(seconds: scrubTime) }
                            }
                        }
                    )
                    .tint(p.accent)

                    HStack {
                        Text(formatShortClock(activeTime))
                        Spacer()
                        Text("-\(formatShortClock(max(0, duration - activeTime)))")
                    }
                    .font(.system(size: 11.5, design: .monospaced))
                    .monospacedDigit()
                    .foregroundStyle(p.textSecondary)
                }
                .padding(.horizontal, 24)

                // Transport: -15s, Play/Pause, +15s
                HStack(spacing: 34) {
                    Button {
                        RokBotHaptics.tick()
                        Task { await skip(by: -15) }
                    } label: {
                        Image(systemName: "gobackward.15")
                            .font(.system(size: 24, weight: .medium))
                            .foregroundStyle(p.textPrimary)
                            .frame(width: 48, height: 48)
                    }
                    .buttonStyle(RokBotTactileButtonStyle())
                    .accessibilityLabel(L10n.t("后退 15 秒", "Skip back 15 seconds"))

                    Button {
                        RokBotHaptics.lightClick()
                        Task { await togglePlayback() }
                    } label: {
                        ZStack {
                            Circle()
                                .fill(p.accent)
                                .frame(width: 62, height: 62)
                            if isLoading {
                                ProgressView().tint(p.accentText)
                            } else {
                                Image(systemName: isPlaying ? "pause.fill" : "play.fill")
                                    .font(.system(size: 24, weight: .bold))
                                    .foregroundStyle(p.accentText)
                                    .offset(x: isPlaying ? 0 : 2)
                            }
                        }
                    }
                    .buttonStyle(RokBotTactileButtonStyle())
                    .accessibilityLabel(isPlaying ? L10n.t("暂停", "Pause") : L10n.t("播放", "Play"))

                    Button {
                        RokBotHaptics.tick()
                        Task { await skip(by: 15) }
                    } label: {
                        Image(systemName: "goforward.15")
                            .font(.system(size: 24, weight: .medium))
                            .foregroundStyle(p.textPrimary)
                            .frame(width: 48, height: 48)
                    }
                    .buttonStyle(RokBotTactileButtonStyle())
                    .accessibilityLabel(L10n.t("前进 15 秒", "Skip forward 15 seconds"))
                }

                // Volume slider
                HStack(spacing: 10) {
                    Image(systemName: "speaker.fill")
                        .font(.system(size: 12))
                        .foregroundStyle(p.textMuted)
                    Slider(
                        value: Binding(
                            get: { Double(volume) },
                            set: { newVal in
                                volume = Float(newVal)
                                player?.volume = volume
                            }
                        ),
                        in: 0...1
                    )
                    .tint(p.textSecondary)
                    Image(systemName: "speaker.wave.3.fill")
                        .font(.system(size: 12))
                        .foregroundStyle(p.textMuted)
                }
                .padding(.horizontal, 28)

                // Speed + View Transcript
                HStack(spacing: 12) {
                    Button {
                        RokBotHaptics.tick()
                        let next: Float = abs(speed - 1.0) < 0.05 ? 1.5 : (abs(speed - 1.5) < 0.05 ? 2.0 : 1.0)
                        speed = next
                        if isPlaying { player?.rate = next }
                    } label: {
                        Text(speedLabel)
                            .font(.system(size: 13, weight: .semibold, design: .monospaced))
                            .monospacedDigit()
                            .foregroundStyle(p.textPrimary)
                            .padding(.horizontal, 14)
                            .frame(height: 36)
                            .background(p.bgSurface2)
                            .clipShape(Capsule())
                    }
                    .buttonStyle(RokBotTactileButtonStyle())

                    Button {
                        RokBotHaptics.lightClick()
                        showTranscriptSheet = true
                    } label: {
                        Label(L10n.t("查看文字记录", "View Transcript"), systemImage: "text.quote")
                            .font(.system(size: 13.5, weight: .semibold))
                            .foregroundStyle(p.textPrimary)
                            .padding(.horizontal, 16)
                            .frame(height: 36)
                            .background(p.bgSurface2)
                            .clipShape(Capsule())
                    }
                    .buttonStyle(RokBotTactileButtonStyle())
                }

                Spacer(minLength: 4)
            }
            .background(p.bgPaper.ignoresSafeArea())
            .navigationTitle(L10n.t("音频播放", "Now Playing"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.t("关闭", "Close")) { dismiss() }
                }
            }
            .sheet(isPresented: $showTranscriptSheet) {
                VoiceMemoTranscriptSheet(
                    att: att,
                    agentId: agentId,
                    http: http,
                    initialTranscript: cachedTranscript ?? att.transcript ?? fallbackTranscript,
                    onTranscriptResolved: { cachedTranscript = $0 }
                )
                .presentationDetents([.medium, .large])
                .presentationCornerRadius(RokBotRadius.sheet)
            }
            .task {
                if let ms = att.durationMs, ms > 0 {
                    duration = ms / 1000.0
                }
                await togglePlayback()
            }
            .onDisappear {
                if let obs = timeObserver, let player {
                    player.removeTimeObserver(obs)
                }
                timeObserver = nil
                player?.pause()
                player = nil
            }
        }
    }

    private func ensurePlayer() async -> AVPlayer? {
        if let player { return player }
        isLoading = true
        defer { isLoading = false }
        guard let spec = await resolveAttachmentStreamRequest(att: att, agentId: agentId, http: http) else { return nil }
        guard let p = await makeStreamingAVPlayer(url: spec.url, headers: spec.headers, http: http) else { return nil }
        p.volume = volume
        if let item = p.currentItem,
           let loaded = try? await item.asset.load(.duration),
           loaded.seconds.isFinite, loaded.seconds > 0 {
            duration = loaded.seconds
        }
        let obs = p.addPeriodicTimeObserver(forInterval: CMTime(seconds: 0.1, preferredTimescale: 600), queue: .main) { time in
            Task { @MainActor in
                if !isScrubbing {
                    currentTime = time.seconds.isFinite ? max(0, time.seconds) : 0
                }
                if let itemDur = p.currentItem?.duration.seconds, itemDur.isFinite, itemDur > 0 {
                    duration = itemDur
                    if currentTime >= itemDur - 0.06 {
                        isPlaying = false
                        p.seek(to: .zero)
                        p.pause()
                        currentTime = 0
                    }
                }
            }
        }
        timeObserver = obs
        player = p
        return p
    }

    private func togglePlayback() async {
        if let player {
            if isPlaying {
                player.pause()
                isPlaying = false
            } else {
                player.volume = volume
                player.playImmediately(atRate: speed)
                isPlaying = true
            }
            return
        }
        guard let p = await ensurePlayer() else { return }
        p.playImmediately(atRate: speed)
        isPlaying = true
    }

    private func skip(by delta: Double) async {
        await seek(seconds: currentTime + delta)
    }

    private func seek(seconds: Double) async {
        guard let p = await ensurePlayer() else { return }
        let maxDur = duration > 0 ? duration : (p.currentItem?.duration.seconds ?? 0)
        let clamped = max(0, min(maxDur > 0 ? maxDur : seconds, seconds))
        await p.seek(to: CMTime(seconds: clamped, preferredTimescale: 600), toleranceBefore: .zero, toleranceAfter: .zero)
        currentTime = clamped
    }
}

struct QuickLookPreviewSheet: UIViewControllerRepresentable {
    let url: URL

    func makeCoordinator() -> Coordinator { Coordinator(url: url) }

    func makeUIViewController(context: Context) -> UINavigationController {
        let ql = QLPreviewController()
        ql.dataSource = context.coordinator
        return UINavigationController(rootViewController: ql)
    }

    func updateUIViewController(_ uiViewController: UINavigationController, context: Context) {}

    final class Coordinator: NSObject, QLPreviewControllerDataSource {
        let url: URL
        init(url: URL) { self.url = url }
        func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }
        func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> any QLPreviewItem {
            url as NSURL
        }
    }
}

// MARK: - Interactive Pop Gesture Enabler (Restores Swipe-Back with Hidden Back Button)

/// Re-enables UIKit's `interactivePopGestureRecognizer` when `.navigationBarBackButtonHidden(true)`
/// is active, while safely blocking edge-pop on the root view controller so the stack never freezes.
struct InteractivePopGestureEnabler: UIViewControllerRepresentable {
    var isEnabled: Bool = true

    func makeCoordinator() -> Coordinator {
        Coordinator(isEnabled: isEnabled)
    }

    func makeUIViewController(context: Context) -> PopEnablerController {
        let vc = PopEnablerController()
        vc.coordinator = context.coordinator
        return vc
    }

    func updateUIViewController(_ uiViewController: PopEnablerController, context: Context) {
        context.coordinator.isEnabled = isEnabled
        uiViewController.ensurePopGestureEnabled()
    }

    static func dismantleUIViewController(_ uiViewController: PopEnablerController, coordinator: Coordinator) {
        if let nav = coordinator.navigationController,
           let pop = nav.interactivePopGestureRecognizer,
           pop.delegate === coordinator {
            pop.delegate = nil
            pop.isEnabled = nav.viewControllers.count > 1
        }
        coordinator.navigationController = nil
    }

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        var isEnabled: Bool
        weak var navigationController: UINavigationController?

        init(isEnabled: Bool) {
            self.isEnabled = isEnabled
        }

        private static func isHorizontallyScrollable(_ scrollView: UIScrollView) -> Bool {
            scrollView.isScrollEnabled && scrollView.contentSize.width > scrollView.bounds.width + 1
        }

        private static func enclosingHorizontalScrollView(from view: UIView, stopAt rootView: UIView) -> UIScrollView? {
            var current: UIView? = view
            while let node = current {
                if let sv = node as? UIScrollView, isHorizontallyScrollable(sv) {
                    return sv
                }
                if node === rootView { break }
                current = node.superview
            }
            return nil
        }

        private static func isInsideHorizontalMediaHost(from view: UIView, stopAt rootView: UIView) -> Bool {
            var current: UIView? = view
            while let node = current {
                if node is HorizontalMediaSwipeHostView { return true }
                if node === rootView { break }
                current = node.superview
            }
            return false
        }

        func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            guard isEnabled, let nav = navigationController else { return false }
            guard nav.viewControllers.count > 1 && nav.presentedViewController == nil else { return false }
            if let view = gestureRecognizer.view {
                let touchPoint = gestureRecognizer.location(in: view)
                if let hitView = view.hitTest(touchPoint, with: nil) {
                    if Self.isInsideHorizontalMediaHost(from: hitView, stopAt: view) {
                        return false
                    }
                    if let horizontalScroll = Self.enclosingHorizontalScrollView(from: hitView, stopAt: view),
                       horizontalScroll.contentOffset.x > -horizontalScroll.adjustedContentInset.left + 0.5 {
                        return false
                    }
                }
            }
            return true
        }

        func gestureRecognizer(
            _ gestureRecognizer: UIGestureRecognizer,
            shouldBeRequiredToFailBy otherGestureRecognizer: UIGestureRecognizer
        ) -> Bool {
            guard isEnabled,
                  let nav = navigationController,
                  nav.viewControllers.count > 1,
                  nav.presentedViewController == nil,
                  let scrollView = otherGestureRecognizer.view as? UIScrollView,
                  Self.isHorizontallyScrollable(scrollView) else {
                return false
            }
            return scrollView.contentOffset.x <= -scrollView.adjustedContentInset.left + 0.5
        }

        func gestureRecognizer(
            _ gestureRecognizer: UIGestureRecognizer,
            shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
        ) -> Bool {
            false
        }
    }

    final class PopEnablerController: UIViewController {
        weak var coordinator: Coordinator?

        override func didMove(toParent parent: UIViewController?) {
            super.didMove(toParent: parent)
            ensurePopGestureEnabled()
        }

        override func viewWillAppear(_ animated: Bool) {
            super.viewWillAppear(animated)
            ensurePopGestureEnabled()
        }

        override func viewDidAppear(_ animated: Bool) {
            super.viewDidAppear(animated)
            ensurePopGestureEnabled()
        }

        func ensurePopGestureEnabled() {
            guard let nav = navigationController,
                  let pop = nav.interactivePopGestureRecognizer else { return }
            coordinator?.navigationController = nav
            pop.isEnabled = coordinator?.isEnabled ?? true
            pop.delegate = coordinator
        }
    }
}

extension View {
    func enableInteractivePopGesture(enabled: Bool = true) -> some View {
        background(InteractivePopGestureEnabler(isEnabled: enabled))
    }
}

// MARK: - Library File Preview Modal (MediaLightbox + FilePreviewSheet / QLPreviewController)

struct LibraryPreviewItem: Identifiable, Equatable {
    let id: String
    let agentId: String
    let name: String
    let contentType: String?
    let sizeBytes: Int?

    init(agentId: String, file: JSONValue) {
        let name = file["name"]?.text ?? "file"
        self.id = "\(agentId)::\(name)"
        self.agentId = agentId
        self.name = name
        self.contentType = file["contentType"]?.text
        self.sizeBytes = file["sizeBytes"]?.int
    }

    var previewKind: LibraryPreviewKind {
        LibraryFileRouter.previewKind(fileName: name, contentType: contentType)
    }
}

struct LibraryFilePreviewModal: View {
    let item: LibraryPreviewItem
    let http: RokBotHTTPClient
    let onDismiss: () -> Void

    @Environment(\.colorScheme) private var scheme
    @State private var isLoading = true
    @State private var errorMessage: String? = nil
    @State private var localURL: URL? = nil
    @State private var loadedImage: UIImage? = nil

    // Image Lightbox gesture states
    @State private var imageZoom: CGFloat = 1.0
    @State private var pinchBaseZoom: CGFloat? = nil
    @State private var imageOffset: CGSize = .zero
    @State private var lastImageOffset: CGSize = .zero
    @State private var dismissDragY: CGFloat = 0
    @State private var savedToPhotos: Bool = false

    // Video / Audio player
    @State private var avPlayer: AVPlayer? = nil
    @State private var videoZoom: CGFloat = 1.0
    @State private var videoPinchBase: CGFloat? = nil
    @State private var videoOffset: CGSize = .zero
    @State private var lastVideoOffset: CGSize = .zero
    @State private var isPlayingAudio: Bool = false
    @State private var audioDuration: Double = 0
    @State private var audioCurrentTime: Double = 0
    @State private var audioObserver: Any? = nil

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        Group {
            switch item.previewKind {
            case .image:
                imageLightboxBody(palette: p)
            case .video:
                videoLightboxBody(palette: p)
            case .audio:
                audioPreviewSheetBody(palette: p)
            case .document:
                documentPreviewSheetBody(palette: p)
            }
        }
        .task(id: item.id) {
            await loadFile()
        }
        .onDisappear {
            cleanupPlayer()
        }
    }

    @ViewBuilder
    private func imageLightboxBody(palette p: RokBotPalette) -> some View {
        let backdropOpacity = 1.0 - 0.8 * min(1.0, abs(dismissDragY) / 280.0)
        ZStack {
            Color.black.opacity(backdropOpacity).ignoresSafeArea()

            if isLoading {
                ProgressView()
                    .tint(.white)
                    .scaleEffect(1.2)
            } else if let errorMessage {
                errorRetryView(errorMessage, darkBackdrop: true, palette: p)
            } else if let img = loadedImage {
                GeometryReader { geo in
                    Image(uiImage: img)
                        .resizable()
                        .scaledToFit()
                        .scaleEffect(imageZoom)
                        .offset(x: imageOffset.width, y: imageOffset.height + dismissDragY)
                        .frame(width: geo.size.width, height: geo.size.height)
                        .contentShape(Rectangle())
                        .gesture(
                            SpatialTapGesture(count: 2)
                                .onEnded { _ in
                                    RokBotHaptics.tick()
                                    withAnimation(.spring(response: 0.28, dampingFraction: 0.8)) {
                                        if imageZoom < 1.5 {
                                            imageZoom = 2.0
                                        } else {
                                            imageZoom = 1.0
                                            imageOffset = .zero
                                            lastImageOffset = .zero
                                        }
                                    }
                                }
                        )
                        .simultaneousGesture(
                            MagnifyGesture()
                                .onChanged { value in
                                    if pinchBaseZoom == nil { pinchBaseZoom = imageZoom }
                                    let base = pinchBaseZoom ?? imageZoom
                                    imageZoom = min(max(base * value.magnification, 0.8), 5.0)
                                }
                                .onEnded { _ in
                                    pinchBaseZoom = nil
                                    withAnimation(.spring(response: 0.26, dampingFraction: 0.8)) {
                                        imageZoom = min(max(imageZoom, 1.0), 5.0)
                                        if imageZoom <= 1.02 {
                                            imageZoom = 1.0
                                            imageOffset = .zero
                                            lastImageOffset = .zero
                                        }
                                    }
                                }
                        )
                        .simultaneousGesture(
                            DragGesture()
                                .onChanged { value in
                                    if imageZoom > 1.05 {
                                        imageOffset = CGSize(
                                            width: lastImageOffset.width + value.translation.width,
                                            height: lastImageOffset.height + value.translation.height
                                        )
                                    } else {
                                        dismissDragY = value.translation.height
                                    }
                                }
                                .onEnded { value in
                                    if imageZoom > 1.05 {
                                        lastImageOffset = imageOffset
                                    } else if abs(value.translation.height) > 120 || abs(value.predictedEndTranslation.height) > 250 {
                                        RokBotHaptics.lightClick()
                                        onDismiss()
                                    } else {
                                        withAnimation(.spring(response: 0.28, dampingFraction: 0.8)) {
                                            dismissDragY = 0
                                        }
                                    }
                                }
                        )
                }
            }

            // Top chrome
            VStack {
                HStack(spacing: 10) {
                    Button {
                        RokBotHaptics.lightClick()
                        onDismiss()
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 16, weight: .semibold))
                            .foregroundStyle(.white)
                            .frame(width: 38, height: 38)
                            .background(Color.black.opacity(0.55))
                            .clipShape(Circle())
                    }
                    .buttonStyle(.plain)

                    Spacer()

                    Text(item.name)
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(.white)
                        .lineLimit(1)
                        .truncationMode(.middle)

                    Spacer()

                    HStack(spacing: 8) {
                        if let img = loadedImage {
                            Button {
                                saveImageToPhotos(img)
                            } label: {
                                Image(systemName: savedToPhotos ? "checkmark" : "square.and.arrow.down")
                                    .font(.system(size: 15, weight: .semibold))
                                    .foregroundStyle(savedToPhotos ? Color.green : .white)
                                    .frame(width: 38, height: 38)
                                    .background(Color.black.opacity(0.55))
                                    .clipShape(Circle())
                            }
                            .buttonStyle(.plain)
                        }
                        if let localURL {
                            ShareLink(item: localURL) {
                                Image(systemName: "square.and.arrow.up")
                                    .font(.system(size: 15, weight: .semibold))
                                    .foregroundStyle(.white)
                                    .frame(width: 38, height: 38)
                                    .background(Color.black.opacity(0.55))
                                    .clipShape(Circle())
                            }
                        }
                    }
                }
                .padding(.horizontal, 16)
                .padding(.top, 12)
                Spacer()
            }
        }
    }

    @ViewBuilder
    private func videoLightboxBody(palette p: RokBotPalette) -> some View {
        ZStack {
            Color.black.ignoresSafeArea()
            if isLoading {
                ProgressView().tint(.white).scaleEffect(1.2)
            } else if let errorMessage {
                errorRetryView(errorMessage, darkBackdrop: true, palette: p)
            } else if let avPlayer {
                VideoPlayer(player: avPlayer)
                    .scaleEffect(videoZoom)
                    .offset(videoOffset)
                    .ignoresSafeArea()
                    .onAppear { avPlayer.play() }
                    .gesture(
                        SpatialTapGesture(count: 2)
                            .onEnded { _ in
                                RokBotHaptics.tick()
                                withAnimation(.spring(response: 0.28, dampingFraction: 0.8)) {
                                    if videoZoom < 1.5 {
                                        videoZoom = 2.0
                                    } else {
                                        videoZoom = 1.0
                                        videoOffset = .zero
                                        lastVideoOffset = .zero
                                    }
                                }
                            }
                    )
                    .simultaneousGesture(
                        MagnifyGesture()
                            .onChanged { value in
                                if videoPinchBase == nil { videoPinchBase = videoZoom }
                                let base = videoPinchBase ?? videoZoom
                                videoZoom = min(max(base * value.magnification, 0.8), 5.0)
                            }
                            .onEnded { _ in
                                videoPinchBase = nil
                                withAnimation(.spring(response: 0.26, dampingFraction: 0.8)) {
                                    videoZoom = min(max(videoZoom, 1.0), 5.0)
                                    if videoZoom <= 1.02 {
                                        videoZoom = 1.0
                                        videoOffset = .zero
                                        lastVideoOffset = .zero
                                    }
                                }
                            }
                    )
                    .simultaneousGesture(
                        DragGesture()
                            .onChanged { value in
                                guard videoZoom > 1.05 else { return }
                                videoOffset = CGSize(
                                    width: lastVideoOffset.width + value.translation.width,
                                    height: lastVideoOffset.height + value.translation.height
                                )
                            }
                            .onEnded { _ in
                                guard videoZoom > 1.05 else { return }
                                lastVideoOffset = videoOffset
                            }
                    )
            }

            VStack {
                HStack {
                    Button {
                        RokBotHaptics.lightClick()
                        onDismiss()
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 16, weight: .semibold))
                            .foregroundStyle(.white)
                            .frame(width: 38, height: 38)
                            .background(Color.black.opacity(0.55))
                            .clipShape(Circle())
                    }
                    .buttonStyle(.plain)
                    Spacer()
                    Text(item.name)
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(.white)
                        .lineLimit(1)
                    Spacer()
                    if let localURL {
                        ShareLink(item: localURL) {
                            Image(systemName: "square.and.arrow.up")
                                .font(.system(size: 15, weight: .semibold))
                                .foregroundStyle(.white)
                                .frame(width: 38, height: 38)
                                .background(Color.black.opacity(0.55))
                                .clipShape(Circle())
                        }
                    } else {
                        Color.clear.frame(width: 38, height: 38)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.top, 12)
                Spacer()
            }
        }
    }

    @ViewBuilder
    private func audioPreviewSheetBody(palette p: RokBotPalette) -> some View {
        NavigationStack {
            VStack(spacing: 22) {
                Spacer(minLength: 8)
                ZStack {
                    RoundedRectangle(cornerRadius: 24, style: .continuous)
                        .fill(p.bgSurface2)
                        .frame(width: 156, height: 156)
                    Image(systemName: isPlayingAudio ? "waveform" : "music.note")
                        .font(.system(size: 46, weight: .semibold))
                        .foregroundStyle(p.blueAccent)
                }

                VStack(spacing: 4) {
                    Text(item.name)
                        .font(.system(size: 17, weight: .bold))
                        .foregroundStyle(p.textPrimary)
                        .lineLimit(2)
                        .multilineTextAlignment(.center)
                    if let sz = item.sizeBytes, sz > 0 {
                        Text(ByteCountFormatter.string(fromByteCount: Int64(sz), countStyle: .file))
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(p.textSecondary)
                    }
                }
                .padding(.horizontal, 20)

                if isLoading {
                    ProgressView()
                } else if let errorMessage {
                    errorRetryView(errorMessage, darkBackdrop: false, palette: p)
                } else {
                    VStack(spacing: 12) {
                        if audioDuration > 0 {
                            Slider(
                                value: Binding(
                                    get: { audioCurrentTime },
                                    set: { next in
                                        audioCurrentTime = next
                                        avPlayer?.seek(to: CMTime(seconds: next, preferredTimescale: 600))
                                    }
                                ),
                                in: 0...max(0.1, audioDuration)
                            )
                            .tint(p.accent)
                            .padding(.horizontal, 24)
                        }

                        HStack(spacing: 24) {
                            Button {
                                RokBotHaptics.tick()
                                let next = max(0, audioCurrentTime - 15)
                                audioCurrentTime = next
                                avPlayer?.seek(to: CMTime(seconds: next, preferredTimescale: 600))
                            } label: {
                                Image(systemName: "gobackward.15")
                                    .font(.system(size: 22))
                                    .foregroundStyle(p.textPrimary)
                            }
                            .buttonStyle(.plain)

                            Button {
                                RokBotHaptics.lightClick()
                                toggleAudio()
                            } label: {
                                Image(systemName: isPlayingAudio ? "pause.circle.fill" : "play.circle.fill")
                                    .font(.system(size: 56))
                                    .foregroundStyle(p.accent)
                            }
                            .buttonStyle(.plain)

                            Button {
                                RokBotHaptics.tick()
                                let maxT = audioDuration > 0 ? audioDuration : audioCurrentTime + 15
                                let next = min(maxT, audioCurrentTime + 15)
                                audioCurrentTime = next
                                avPlayer?.seek(to: CMTime(seconds: next, preferredTimescale: 600))
                            } label: {
                                Image(systemName: "goforward.15")
                                    .font(.system(size: 22))
                                    .foregroundStyle(p.textPrimary)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
                Spacer(minLength: 16)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(p.bgPaper.ignoresSafeArea())
            .navigationTitle(L10n.t("音频预览", "Audio Preview"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.t("关闭", "Close")) { onDismiss() }
                }
                if let localURL {
                    ToolbarItem(placement: .topBarTrailing) {
                        ShareLink(item: localURL) {
                            Image(systemName: "square.and.arrow.up")
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func documentPreviewSheetBody(palette p: RokBotPalette) -> some View {
        if !isLoading, errorMessage == nil, let localURL {
            FilePreviewSheet(
                filename: item.name,
                mimeType: item.contentType,
                sizeBytes: item.sizeBytes,
                fileURL: localURL
            )
        } else {
            NavigationStack {
                Group {
                    if isLoading {
                        VStack(spacing: 12) {
                            ProgressView()
                            Text(L10n.t("正在加载文件…", "Loading file…"))
                                .font(.subheadline)
                                .foregroundStyle(p.textSecondary)
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                    } else if let errorMessage {
                        errorRetryView(errorMessage, darkBackdrop: false, palette: p)
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                    }
                }
                .background(p.bgPaper.ignoresSafeArea())
                .navigationTitle(item.name)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button(L10n.t("关闭", "Close")) { onDismiss() }
                    }
                }
            }
        }
    }

    private func errorRetryView(_ msg: String, darkBackdrop: Bool, palette p: RokBotPalette) -> some View {
        VStack(spacing: 12) {
            Image(systemName: "exclamationmark.triangle")
                .font(.system(size: 30))
                .foregroundStyle(darkBackdrop ? .white : p.warning)
            Text(msg)
                .font(.subheadline)
                .foregroundStyle(darkBackdrop ? .white.opacity(0.85) : p.textSecondary)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 24)
            Button(L10n.t("重试", "Retry")) {
                Task { await loadFile() }
            }
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(p.accentText)
            .padding(.horizontal, 18)
            .padding(.vertical, 8)
            .background(p.accent)
            .clipShape(Capsule())
        }
    }

    private func loadFile() async {
        isLoading = true
        errorMessage = nil
        cleanupPlayer()

        do {
            let dest = try await http.downloadLibraryFileToTempFile(
                agentId: item.agentId,
                name: item.name,
                sizeBytes: item.sizeBytes.map(Int64.init)
            )

            localURL = dest
            switch item.previewKind {
            case .image:
                let path = dest.path
                let img = await Task.detached(priority: .userInitiated) {
                    DataURLImageDecoder.decodeFileDownsampled(path: path, maxPixelSize: 4096)
                }.value
                if let img {
                    loadedImage = img
                } else {
                    errorMessage = L10n.t("无法解析此图片", "Could not decode image")
                }
            case .video, .audio:
                let player = AVPlayer(url: dest)
                avPlayer = player
                if item.previewKind == .audio {
                    let obs = player.addPeriodicTimeObserver(
                        forInterval: CMTime(seconds: 0.2, preferredTimescale: 600),
                        queue: .main
                    ) { time in
                        MainActor.assumeIsolated {
                            audioCurrentTime = time.seconds.isFinite ? max(0, time.seconds) : 0
                            if let d = player.currentItem?.duration.seconds, d.isFinite, d > 0 {
                                audioDuration = d
                                if audioCurrentTime >= d - 0.05 {
                                    isPlayingAudio = false
                                    player.seek(to: .zero)
                                    player.pause()
                                    audioCurrentTime = 0
                                }
                            }
                        }
                    }
                    audioObserver = obs
                }
            case .document:
                break
            }
        } catch {
            errorMessage = error.localizedDescription
        }
        isLoading = false
    }

    private func toggleAudio() {
        guard let avPlayer else { return }
        if isPlayingAudio {
            avPlayer.pause()
            isPlayingAudio = false
        } else {
            avPlayer.play()
            isPlayingAudio = true
        }
    }

    private func cleanupPlayer() {
        if let obs = audioObserver, let avPlayer {
            avPlayer.removeTimeObserver(obs)
        }
        audioObserver = nil
        avPlayer?.pause()
        avPlayer = nil
        isPlayingAudio = false
    }

    private func saveImageToPhotos(_ image: UIImage) {
        PHPhotoLibrary.requestAuthorization(for: .addOnly) { status in
            guard status == .authorized || status == .limited else { return }
            PHPhotoLibrary.shared().performChanges({
                PHAssetChangeRequest.creationRequestForAsset(from: image)
            }) { success, _ in
                Task { @MainActor in
                    if success {
                        RokBotHaptics.confirm()
                        savedToPhotos = true
                    } else {
                        RokBotHaptics.reject()
                    }
                }
            }
        }
    }
}

// MARK: - Shared Scroll Phase Tracker & Scroll-Safe Long-Press (Native Scroll Priority)

struct TrackScrollPhaseModifier: ViewModifier {
    @Binding var isScrolling: Bool

    func body(content: Content) -> some View {
        if #available(iOS 18.0, *) {
            content.onScrollPhaseChange { _, phase in
                let next = phase != .idle
                if isScrolling != next {
                    isScrolling = next
                }
            }
        } else {
            content
        }
    }
}

/// UIKit-backed tap + long-press overlay that strictly yields to any ancestor UIScrollView pan gesture.
/// Vertical dragging NEVER triggers long-press; holding still for `minimumPressDuration` triggers cleanly.
struct ScrollSafeRowGestureOverlay: UIViewRepresentable {
    var minimumPressDuration: TimeInterval = 0.48
    var allowableMovement: CGFloat = 8
    var isDisabled: Bool = false
    let onTap: () -> Void
    let onLongPress: () -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onTap: onTap, onLongPress: onLongPress)
    }

    func makeUIView(context: Context) -> PassthroughGestureView {
        let view = PassthroughGestureView()
        view.backgroundColor = .clear
        view.isUserInteractionEnabled = true

        let tap = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.handleTap(_:)))
        tap.cancelsTouchesInView = false
        tap.delegate = context.coordinator

        let lp = UILongPressGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.handleLongPress(_:)))
        lp.minimumPressDuration = minimumPressDuration
        lp.allowableMovement = allowableMovement
        lp.cancelsTouchesInView = true
        lp.delegate = context.coordinator

        tap.require(toFail: lp)
        view.addGestureRecognizer(lp)
        view.addGestureRecognizer(tap)
        view.longPressRecognizer = lp
        view.tapRecognizer = tap
        return view
    }

    func updateUIView(_ uiView: PassthroughGestureView, context: Context) {
        context.coordinator.onTap = onTap
        context.coordinator.onLongPress = onLongPress
        uiView.isUserInteractionEnabled = !isDisabled
        uiView.longPressRecognizer?.minimumPressDuration = minimumPressDuration
        uiView.longPressRecognizer?.allowableMovement = allowableMovement
    }

    final class PassthroughGestureView: UIView {
        weak var longPressRecognizer: UILongPressGestureRecognizer?
        weak var tapRecognizer: UITapGestureRecognizer?
        private var didBindScrollView = false

        override func didMoveToWindow() {
            super.didMoveToWindow()
            bindAncestorScrollViewIfNeeded()
        }

        override func didMoveToSuperview() {
            super.didMoveToSuperview()
            bindAncestorScrollViewIfNeeded()
        }

        private func bindAncestorScrollViewIfNeeded() {
            guard window != nil else { return }
            var cursor = superview
            while let current = cursor {
                if let sv = current as? UIScrollView {
                    ancestorScrollView = sv
                    didBindScrollView = true
                    return
                }
                cursor = current.superview
            }
        }
        weak var ancestorScrollView: UIScrollView?
    }

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        var onTap: () -> Void
        var onLongPress: () -> Void

        init(onTap: @escaping () -> Void, onLongPress: @escaping () -> Void) {
            self.onTap = onTap
            self.onLongPress = onLongPress
        }

        @objc func handleTap(_ recognizer: UITapGestureRecognizer) {
            if recognizer.state == .ended {
                onTap()
            }
        }

        @objc func handleLongPress(_ recognizer: UILongPressGestureRecognizer) {
            if recognizer.state == .began {
                onLongPress()
            }
        }

        func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            if gestureRecognizer is UILongPressGestureRecognizer,
               let host = gestureRecognizer.view as? PassthroughGestureView,
               let sv = host.ancestorScrollView,
               sv.isDragging || sv.isDecelerating {
                return false
            }
            return true
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool {
            // Allow scroll view pan to win cleanly while observing touches without deadlocking on touchesEnded.
            return otherGestureRecognizer.view is UIScrollView
        }
    }
}

// MARK: - Android-Aligned Flat Glass Surface & Zero-Lag Scroll Row Helpers

struct RokBotFlatRowPressStyle: ButtonStyle {
    let palette: RokBotPalette

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .overlay(
                configuration.isPressed
                    ? palette.bgSurface2.opacity(0.55)
                    : Color.clear
            )
    }
}

/// UIKit horizontal-only swipe overlay that NEVER starts on vertical drags,
/// letting UIScrollView scroll at full 120Hz with zero SwiftUI @State mutations.
struct HomeRowHorizontalSwipeOverlay: UIViewRepresentable {
    var isEnabled: Bool
    var onChanged: (CGFloat) -> Void
    var onEnded: (CGFloat, CGFloat) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(parent: self)
    }

    func makeUIView(context: Context) -> AnchorView {
        let view = AnchorView()
        view.backgroundColor = .clear
        view.isUserInteractionEnabled = false
        view.coordinator = context.coordinator
        return view
    }

    func updateUIView(_ uiView: AnchorView, context: Context) {
        context.coordinator.parent = self
        context.coordinator.isEnabled = isEnabled
        uiView.attachIfNeeded()
    }

    static func dismantleUIView(_ uiView: AnchorView, coordinator: Coordinator) {
        coordinator.detach()
    }

    final class AnchorView: UIView {
        weak var coordinator: Coordinator?

        override func didMoveToWindow() {
            super.didMoveToWindow()
            if window == nil {
                coordinator?.detach()
            } else {
                attachIfNeeded()
            }
        }

        override func didMoveToSuperview() {
            super.didMoveToSuperview()
            if superview == nil {
                coordinator?.detach()
            } else {
                attachIfNeeded()
            }
        }

        func attachIfNeeded() {
            guard window != nil, let host = superview else { return }
            coordinator?.attach(to: host)
        }
    }

    @MainActor
    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        var parent: HomeRowHorizontalSwipeOverlay
        var isEnabled: Bool = true
        private weak var attachedHost: UIView?
        private var panGesture: UIPanGestureRecognizer?

        init(parent: HomeRowHorizontalSwipeOverlay) {
            self.parent = parent
        }

        func attach(to host: UIView) {
            if attachedHost === host { return }
            detach()
            let pan = UIPanGestureRecognizer(target: self, action: #selector(handlePan(_:)))
            pan.cancelsTouchesInView = false
            pan.delaysTouchesBegan = false
            pan.delaysTouchesEnded = false
            pan.delegate = self
            host.addGestureRecognizer(pan)
            attachedHost = host
            panGesture = pan
        }

        func detach() {
            if let old = attachedHost, let pan = panGesture {
                old.removeGestureRecognizer(pan)
            }
            attachedHost = nil
            panGesture = nil
        }

        func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            guard isEnabled, let pan = gestureRecognizer as? UIPanGestureRecognizer else { return false }
            let v = pan.velocity(in: pan.view)
            let dx = abs(v.x)
            let dy = abs(v.y)
            return dx > dy * 1.15 && dx > 40
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool {
            if otherGestureRecognizer.view is UIScrollView {
                return false
            }
            return true
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldBeRequiredToFailBy otherGestureRecognizer: UIGestureRecognizer) -> Bool {
            return false
        }

        @objc private func handlePan(_ pan: UIPanGestureRecognizer) {
            guard let view = pan.view else { return }
            let tx = pan.translation(in: view).x
            switch pan.state {
            case .began, .changed:
                parent.onChanged(tx)
            case .ended, .cancelled, .failed:
                let vx = pan.velocity(in: view).x
                parent.onEnded(tx, vx)
            default:
                break
            }
        }
    }
}

extension View {
    func rokBotGlassPill<S: InsettableShape>(in shape: S, palette p: RokBotPalette, scheme: ColorScheme) -> some View {
        self
            .background(
                shape.fill(
                    scheme == .dark
                        ? Color(rokHex: "#1F1F1F").opacity(0.94)
                        : Color.white.opacity(0.95)
                )
                .shadow(color: p.shadowAmbient, radius: 6, y: 2)
            )
            .overlay(shape.stroke(p.border.opacity(scheme == .dark ? 0.85 : 0.90), lineWidth: 1))
    }
}

// MARK: - Custom Monochrome Dropdown Select (Replaces native iOS blue Picker)

struct RokBotDropdownOption<Value: Hashable>: Identifiable {
    let value: Value
    let label: String
    var subtitle: String? = nil
    var icon: String? = nil
    var id: Value { value }
}

struct RokBotDropdownSelect<Value: Hashable>: View {
    let title: String
    @Binding var selection: Value
    let options: [RokBotDropdownOption<Value>]
    var compact: Bool = false

    @Environment(\.colorScheme) private var scheme
    @State private var showSheet = false

    private var selectedLabel: String {
        options.first(where: { $0.value == selection })?.label ?? ""
    }

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        Button {
            RokBotHaptics.tick()
            showSheet = true
        } label: {
            HStack(spacing: compact ? 4 : 6) {
                if !compact {
                    Text(title)
                        .font(.system(size: 15, weight: .regular))
                        .foregroundStyle(p.textPrimary)
                        .lineLimit(1)
                    Spacer(minLength: 8)
                }
                Text(selectedLabel)
                    .font(.system(size: compact ? 13 : 14, weight: .medium))
                    .foregroundStyle(p.textSecondary)
                    .lineLimit(1)
                Image(systemName: "chevron.up.chevron.down")
                    .font(.system(size: compact ? 10 : 11, weight: .semibold))
                    .foregroundStyle(p.textMuted)
            }
            .padding(.horizontal, compact ? 10 : 0)
            .padding(.vertical, compact ? 6 : 0)
            .background(compact ? p.bgSurface2 : Color.clear)
            .clipShape(Capsule())
            .overlay(
                Capsule().stroke(compact ? p.border : Color.clear, lineWidth: compact ? 0.75 : 0)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .sheet(isPresented: $showSheet) {
            NavigationStack {
                ScrollView {
                    VStack(spacing: 0) {
                        ForEach(Array(options.enumerated()), id: \.element.id) { idx, opt in
                            let isSelected = opt.value == selection
                            Button {
                                RokBotHaptics.tick()
                                selection = opt.value
                                showSheet = false
                            } label: {
                                HStack(spacing: 12) {
                                    if let icon = opt.icon {
                                        Image(systemName: icon)
                                            .font(.system(size: 16, weight: .medium))
                                            .foregroundStyle(isSelected ? p.textPrimary : p.textSecondary)
                                            .frame(width: 24)
                                    }
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(opt.label)
                                            .font(.system(size: 15.5, weight: isSelected ? .semibold : .regular))
                                            .foregroundStyle(p.textPrimary)
                                        if let subtitle = opt.subtitle, !subtitle.isEmpty {
                                            Text(subtitle)
                                                .font(.system(size: 12.5))
                                                .foregroundStyle(p.textSecondary)
                                        }
                                    }
                                    Spacer(minLength: 8)
                                    if isSelected {
                                        Image(systemName: "checkmark")
                                            .font(.system(size: 14, weight: .bold))
                                            .foregroundStyle(p.textPrimary)
                                    }
                                }
                                .padding(.horizontal, 18)
                                .padding(.vertical, 14)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            if idx < options.count - 1 {
                                RokBotDivider()
                            }
                        }
                    }
                    .background(p.bgCard)
                    .clipShape(RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous))
                    .padding(16)
                }
                .background(p.bgPaper.ignoresSafeArea())
                .navigationTitle(title)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button(L10n.t("关闭", "Close")) { showSheet = false }
                            .foregroundStyle(p.textPrimary)
                    }
                }
            }
            .tint(p.textPrimary)
            .presentationDetents(options.count <= 5 ? [.height(CGFloat(120 + options.count * 56)), .medium] : [.medium, .large])
            .presentationCornerRadius(RokBotRadius.sheet)
        }
    }
}
