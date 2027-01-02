import AVFoundation
import AVKit
import ImageIO
import Photos
import PhotosUI
import QuickLook
import RokBotCore
import SwiftUI
import UIKit
import UniformTypeIdentifiers

struct ChatView: View {
    let agentId: String
    @Bindable var session: AppSessionViewModel
    let onBack: () -> Void
    let onOpenDetail: (String) -> Void

    private var agent: AgentSummary? { session.home.agent(for: agentId) }

    var body: some View {
        ChatContentView(
            agentId: agentId,
            session: session,
            onBack: onBack,
            onOpenDetail: onOpenDetail
        )
        .botTintScope(agent: agent, enabled: session.botColorInChat)
    }
}

// MARK: - Inline Chat Find Match Model

private struct ChatFindMatch: Equatable {
    let entryId: String
    let occurrenceInEntry: Int
    let isRemoteOlder: Bool
}

private struct BottomDockHeightKey: PreferenceKey {
    static let defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
        value = max(value, nextValue())
    }
}

private final class SettledEntryTracker {
    var ids: Set<String> = []
    var hasSeeded: Bool = false
}

private enum ActivityLivingState: Equatable {
    case spawning
    case thinking
    case working
    case typing
    case needsYou
    case turnFailed
}

private struct IdentifiableString: Identifiable, Hashable {
    let id: String
}

private final class RowFrameRegistry {
    var frames: [String: CGRect] = [:]
}

private final class ScrollMetricsBox {
    var distanceFromBottom: CGFloat = 0
    var lastStreamScrollNs: UInt64 = 0
    var isUserDragging: Bool = false
    var isUserInteracting: Bool = false
}

@MainActor
@Observable
private final class ChatScrollHUDState {
    var showJumpToBottom: Bool = false
}

private struct RowBotVisualIdentity: Equatable {
    let id: String
    let name: String
    let avatarUrl: String?
    let avatarVersion: String?
    let avatarColor: String?
    let avatarShape: String?
    let avatarDataUrlCount: Int
    let explicitAvatarStyle: BotAvatarStyle?

    init(from agent: AgentSummary) {
        self.id = agent.id
        self.name = agent.name
        self.avatarUrl = agent.avatarUrl
        self.avatarVersion = agent.avatarVersion
        self.avatarColor = agent.avatarColor
        self.avatarShape = agent.avatarShape
        self.avatarDataUrlCount = agent.avatarDataUrl?.count ?? 0
        self.explicitAvatarStyle = agent.explicitAvatarStyle
    }
}

private struct PreparedRenderRow<Item> {
    let item: Item
    let prevEntry: TranscriptEntry?
    let nextEntry: TranscriptEntry?
    let quotedEntry: TranscriptEntry?
    let authorAgent: AgentSummary?
    let showTs: Bool
    let timestampLabel: String?
    let firstInRun: Bool
    let lastInRun: Bool
    let showGroupAuthor: Bool
}

private final class RenderItemsCacheBox<Item> {
    var signature: Int = 0
    var entriesRevision: Int = -1
    var knownBotsRev: Int = -1
    var hasValue: Bool = false
    var items: [PreparedRenderRow<Item>] = []
    var pendingApprovals: [TranscriptEntry] = []
    var rowInputsKey: Int = 0
    var rowInputsById: [String: ChatRenderRowInput] = [:]
    var rowInputs: [ChatRenderRowInput] = []
}

private final class FindMatchesCacheBox {
    var showFindBar: Bool = false
    var query: String = ""
    var entriesRevision: Int = -1
    var searchHitsCount: Int = -1
    var matches: [ChatFindMatch] = []
}

private struct ChatBottomScrollAnchorModifier: ViewModifier {
    func body(content: Content) -> some View {
        if #available(iOS 18.4, *) {
            content
                .defaultScrollAnchor(.bottom, for: .initialOffset)
        } else {
            content.defaultScrollAnchor(.bottom)
        }
    }
}

private struct ChatJumpToBottomPill: View {
    let scrollHUD: ChatScrollHUDState
    let unreadBelowCount: Int
    let isMultiSelectMode: Bool
    let measuredBottomDockHeight: CGFloat
    let hasFloatingComposerOverlay: Bool
    let palette: RokBotPalette
    let scheme: ColorScheme
    let onJumpUnread: () -> Void
    let onJumpBottom: () -> Void

    var body: some View {
        if !isMultiSelectMode && (unreadBelowCount > 0 || scrollHUD.showJumpToBottom) {
            HStack(spacing: 8) {
                if unreadBelowCount > 0 {
                    Button {
                        RokBotHaptics.lightClick()
                        onJumpUnread()
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "arrow.down")
                                .font(.system(size: 13, weight: .bold))
                            Text(L10n.t("\(unreadBelowCount) 条新消息", "\(unreadBelowCount) new"))
                                .font(.system(size: 12.5, weight: .semibold))
                                .monospacedDigit()
                        }
                        .foregroundStyle(palette.accentText)
                        .padding(.horizontal, 12)
                        .frame(height: 32)
                        .background(palette.blueAccent)
                        .clipShape(Capsule())
                        .shadow(color: Color.black.opacity(0.14), radius: 6, y: 2)
                    }
                    .buttonStyle(RokBotTactileButtonStyle())
                    .transition(.scale(scale: 0.9).combined(with: .opacity))
                }

                Button {
                    RokBotHaptics.lightClick()
                    onJumpBottom()
                } label: {
                    Image(systemName: "arrow.down")
                        .font(.system(size: 17, weight: .semibold))
                        .foregroundStyle(palette.textPrimary)
                        .frame(width: 36, height: 36)
                        .rokBotGlassPill(in: Circle(), palette: palette, scheme: scheme)
                        .frame(width: 42, height: 42)
                        .contentShape(Circle())
                }
                .buttonStyle(RokBotTactileButtonStyle())
            }
            .padding(
                .bottom,
                ChatTranscriptLayoutRules.computeJumpFabBottomPadding(
                    measuredDockHeight: measuredBottomDockHeight,
                    hasFloatingOverlay: hasFloatingComposerOverlay
                )
            )
            .animation(.easeOut(duration: RokBotMotion.suggestionBarFade), value: hasFloatingComposerOverlay)
            .transition(.scale(scale: 0.9).combined(with: .opacity))
        }
    }
}

private struct ChatJumpToUnreadPill: View {
    let scrollHUD: ChatScrollHUDState
    let isPinnedToBottom: Bool
    let anchorVisible: Bool
    let palette: RokBotPalette
    let onTap: () -> Void

    var body: some View {
        let show = anchorVisible && (isPinnedToBottom || scrollHUD.showJumpToBottom)
        Group {
            if show {
                Button {
                    RokBotHaptics.lightClick()
                    onTap()
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "arrow.up")
                            .font(.system(size: 12.5, weight: .bold))
                        Text(L10n.t("跳到未读消息", "Jump to unread"))
                            .font(.system(size: 13, weight: .semibold))
                    }
                    .foregroundStyle(palette.accentText)
                    .padding(.horizontal, 14)
                    .frame(height: 34)
                    .background(palette.accent)
                    .clipShape(Capsule())
                    .shadow(color: Color.black.opacity(0.16), radius: 6, y: 2)
                }
                .buttonStyle(RokBotTactileButtonStyle())
                .padding(.top, 8)
                .transition(.scale(scale: 0.92).combined(with: .opacity))
                .accessibilityLabel(L10n.t("跳到未读消息", "Jump to unread"))
            }
        }
        .animation(.spring(response: 0.28, dampingFraction: 0.84), value: show)
    }
}

private struct ChatHeaderCallTimerPill: View {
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

private struct DictationBarHost: View {
    let vm: ChatViewModel
    let isHoldMode: Bool
    let isLockedMode: Bool
    let dragTranslation: CGSize
    let accentColor: Color
    let onAccentColor: Color
    let palette: RokBotPalette
    let onCancel: () -> Void
    let onSend: () -> Void

    var body: some View {
        DictationPillBar(
            level: vm.audioHelper.recordingLevel,
            durationSec: vm.audioHelper.recordingDurationSec,
            isPaused: vm.audioHelper.isDictationPaused,
            isTranscribing: vm.isTranscribingDictation,
            isHoldMode: isHoldMode,
            isLockedMode: isLockedMode,
            dragTranslation: dragTranslation,
            accentColor: accentColor,
            onAccentColor: onAccentColor,
            palette: palette,
            onTogglePause: {
                RokBotHaptics.tick()
                if vm.audioHelper.isDictationPaused {
                    vm.audioHelper.resumeDictationRecording()
                } else {
                    vm.audioHelper.pauseDictationRecording()
                }
            },
            onCancel: onCancel,
            onSend: onSend
        )
    }
}

private struct RokBotListScrollingKey: EnvironmentKey {
    static let defaultValue: Bool = false
}

extension EnvironmentValues {
    var rokBotListScrolling: Bool {
        get { self[RokBotListScrollingKey.self] }
        set { self[RokBotListScrollingKey.self] = newValue }
    }
}

private struct TrackTranscriptScrollPhaseModifier: ViewModifier {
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

// MARK: - Reference-Type Chat State & Controller (keeps SwiftUI value frames minimal)

private enum TranscriptRenderItem: Identifiable, Equatable {
    case single(TranscriptEntry)
    case approvalStack(id: String, entries: [TranscriptEntry])
    case cuaMedia(id: String, entry: TranscriptEntry, attachments: [AttachmentRef])

    var id: String {
        switch self {
        case .single(let e): return e.id
        case .approvalStack(let id, _): return id
        case .cuaMedia(let id, _, _): return id
        }
    }

    var representativeEntry: TranscriptEntry {
        switch self {
        case .single(let e): return e
        case .approvalStack(_, let list): return list[0]
        case .cuaMedia(_, let e, _): return e
        }
    }
}

private struct ComposerSuggestionChip: Identifiable {
    enum Kind { case phrase, ai, frequent, localMatch }
    let id: String
    let text: String
    let kind: Kind
}

private enum TrailingComposerMode: Equatable {
    case edit(canSave: Bool)
    case sendAndStop(canSend: Bool)
    case send(canSend: Bool)
    case stop
    case dictation
}

struct FullscreenVideoPresentation: Identifiable {
    let id = UUID()
    let att: AttachmentRef
    let agentId: String
}

@MainActor
@Observable
private final class ChatPresentationState {
    var showPhotosPicker = false
    var showCameraPicker = false
    var selectedPhotoItems: [PhotosPickerItem] = []
    var showFileImporter = false
    var previewQueuedAttachment: ComposerAttachment? = nil
    var showTaskProgressCard = false
    var showActivityProgressPopover = false
    var sessionProjection: SessionProjection? = nil
    var activityActionBusy: String? = nil
    var showStartFreshConfirm = false
    var showDeleteConfirm = false
    var singleDeleteCandidate: TranscriptEntry? = nil
    var selectTextContent: String? = nil
    var activeVoiceReceipt: VoiceCallReceipt? = nil
    var memberQuickMenuAgent: AgentSummary? = nil
    var vncPayload: VNCLaunchPayload? = nil
    var isOpeningVNC = false
    var showContextSheet = false
    var lightboxSession: LightboxSessionState? = nil
    var fullscreenVideo: FullscreenVideoPresentation? = nil
    var exchangePeerAgentId: IdentifiableString? = nil
    var showMicDeniedAlert = false
    var fullScreenReaderEntry: TranscriptEntry? = nil
    var showMultiSelectForwardSheet = false
    var activeApprovalDetail: NormalisedApproval? = nil
    var tappedCanvasRef: CanvasLinkExtractor.CanvasRef? = nil
}

@MainActor
@Observable
private final class ChatUIState {
    var editingEntry: TranscriptEntry? = nil
    @inline(never) var isEditingMessage: Bool { editingEntry != nil }
    @inline(never) var editingEntryId: String? { editingEntry?.id }
    @inline(never) var editingEntryContent: String? { editingEntry?.content }
    var timestampPeekOffset: CGFloat = 0
    var measuredBottomDockHeight: CGFloat = 76
    var isPinnedToBottom: Bool = true
    var forceScrollTrigger: Int = 0
    var overlayEntryId: String? = nil
    var overlayTarget: ChatLongPressTarget? = nil
    var overlaySourceFrame: CGRect? = nil
    var liftedHiddenEntryId: String? = nil
    var liftedHiddenTargetKey: String? = nil
    var pasteboardHasImages: Bool = false
    var autoJumpedUnreadId: String? = nil
    var userScrolledSinceOpen: Bool = false
    var jumpTargetId: String? = nil
    var jumpPulseDelayNs: UInt64 = 0
    var highlightedEntryId: String? = nil
    var showInTranscriptActivity: Bool = false
    var activityLivingState: ActivityLivingState = .working
    var activityDisplayTool: String? = nil
    var activityStartedAt: Date = Date()
    var activityStepChangedAt: Date = .distantPast
    var headerFinishedHold: Bool = false
    var showFindBar: Bool = false
    var findQuery: String = ""
    var findMatchIndex: Int = 0
    var isFindingRemote: Bool = false
    var suggestionSettings = SuggestionSettings()
    var suppressSuggestionsUntilRefocus: Bool = false
    var showSuggestionSkeletons: Bool = false
    var dismissedMatchDraft: String? = nil
    var undoSuggestionSnapshot: (previous: String, filled: String)? = nil
    var removedSuggestionTexts: Set<String> = []
    var previewSuggestionChip: ComposerSuggestionChip? = nil
    var isHoldDictating: Bool = false
    var isDictationLocked: Bool = false
    var dictationDragTranslation: CGSize = .zero
    var dictationCancelHapticFired: Bool = false
    var dictationLockHapticFired: Bool = false
    var holdOverlayDragPoint: CGPoint? = nil
    var holdOverlayEndedNonce: Int = 0
    var composerTextFieldWidth: CGFloat = 240
    var composerCaretOffset: Int = 0
    var composerCaretRequestRevision: Int = 0
    var composerHasMarkedText: Bool = false
    var composerMeasuredHeight: CGFloat = 36
    var isComposerExpanded: Bool = false
    var isTableDragActive: Bool = false
    var isMediaDragActive: Bool = false
    var swipeReplyEntryId: String? = nil
    var swipeReplyOffset: CGFloat = 0
    var unreadDividerVisible: Bool = false
    var seenUnreadAnchorKey: String? = nil
    var bottomSafeInset: CGFloat = 0
    var composerFocused: Bool = false

    @ObservationIgnored let scrollMetricsBox = ScrollMetricsBox()
    @ObservationIgnored let scrollHUD = ChatScrollHUDState()
    @ObservationIgnored let renderItemsCache = RenderItemsCacheBox<TranscriptRenderItem>()
    @ObservationIgnored let findMatchesCache = FindMatchesCacheBox()
    @ObservationIgnored let rowFrameRegistry = RowFrameRegistry()
    @ObservationIgnored let settledTracker = SettledEntryTracker()
    @ObservationIgnored let gestureCoordinator = ChatGestureCoordinator()
    @ObservationIgnored var jumpHighlightTask: Task<Void, Never>? = nil
    @ObservationIgnored var activityGraceTask: Task<Void, Never>? = nil
    @ObservationIgnored var activityToolDebounceTask: Task<Void, Never>? = nil
    @ObservationIgnored var headerFinishedTask: Task<Void, Never>? = nil
}

@MainActor
private final class TranscriptRowActionHandler {
    static let noop = TranscriptRowActionHandler(controller: nil)

    private weak var controller: ChatScreenController?
    private var latestPendingApprovals: [TranscriptEntry] = []

    init(controller: ChatScreenController?) {
        self.controller = controller
    }

    func updatePendingApprovals(_ list: [TranscriptEntry]) {
        latestPendingApprovals = list
    }

    func entranceAnimated(entryId: String) {
        controller?.ui.settledTracker.ids.insert(entryId)
    }

    func toggleSelect(_ entry: TranscriptEntry) {
        controller?.vm.toggleSelect(entry)
    }

    func quote(_ entry: TranscriptEntry) {
        guard let c = controller else { return }
        c.vm.quoteEntry(entry)
        c.ui.composerFocused = true
    }

    func tapReplyQuote(_ targetId: String) {
        guard let c = controller else { return }
        Task { await c.jumpToEntryId(targetId) }
    }

    func doubleTapHeart(_ entry: TranscriptEntry) {
        guard let c = controller, entry.localSendStatus == nil else { return }
        RokBotHaptics.emojiPop()
        Task { await c.vm.toggleReaction(entryId: entry.id, emoji: "❤️") }
    }

    func tapMemberAvatar(_ member: AgentSummary) {
        guard let c = controller else { return }
        RokBotHaptics.lightClick()
        c.presentations.memberQuickMenuAgent = member
    }

    func tapBotChip(_ bot: AgentSummary) {
        controller?.session.activeChatAgentId = bot.id
    }

    func openDeepLink(_ url: URL) {
        controller?.session.handleMarkdownDeepLink(url)
    }

    func tableDragActive(_ active: Bool) {
        controller?.ui.isTableDragActive = active
    }

    func mediaDragActive(_ active: Bool) {
        controller?.ui.isMediaDragActive = active
    }

    func openExchange(_ peerId: String) {
        controller?.presentations.exchangePeerAgentId = IdentifiableString(id: peerId)
    }

    func openVoiceReceipt(_ receipt: VoiceCallReceipt) {
        controller?.presentations.activeVoiceReceipt = receipt
    }

    func toggleReaction(entryId: String, emoji: String) {
        guard let c = controller else { return }
        Task { await c.vm.toggleReaction(entryId: entryId, emoji: emoji) }
    }

    func longPress(entryId: String) {
        guard let c = controller else { return }
        let target = ChatLongPressTarget.text(entryId: entryId)
        c.ui.holdOverlayDragPoint = nil
        c.ui.overlaySourceFrame = c.ui.rowFrameRegistry.frames[entryId]
        c.ui.liftedHiddenEntryId = nil
        c.ui.liftedHiddenTargetKey = target.targetKey
        withAnimation(.spring(response: 0.36, dampingFraction: 0.82)) {
            c.ui.overlayTarget = target
            c.ui.overlayEntryId = entryId
        }
    }

    func holdDragChanged(_ pt: CGPoint) {
        controller?.ui.holdOverlayDragPoint = pt
    }

    func holdDragEnded() {
        guard let c = controller else { return }
        c.ui.holdOverlayDragPoint = nil
        c.ui.holdOverlayEndedNonce += 1
    }

    func retryFailed(_ entry: TranscriptEntry) {
        guard let c = controller else { return }
        Task { await c.vm.retryFailedEntry(entry) }
    }

    func cancelSending(_ entry: TranscriptEntry) {
        guard let c = controller else { return }
        Task { await c.vm.cancelSendingEntry(entry) }
    }

    func resolveApproval(_ entry: TranscriptEntry, decision: String) async -> Bool {
        guard let c = controller else { return false }
        return await c.vm.resolveApproval(entry, decision: decision)
    }

    func resolveAllApprovals(decision: String) async {
        guard let c = controller else { return }
        await c.vm.resolveAllApprovals(latestPendingApprovals, decision: decision)
    }

    func expireApproval(entryId: String) {
        guard let c = controller else { return }
        withAnimation(.easeOut(duration: 0.26)) {
            c.vm.expireApproval(entryId: entryId)
        }
    }

    func openApprovalDetail(_ apr: NormalisedApproval) {
        controller?.presentations.activeApprovalDetail = apr
    }

    func respondWidget(_ entry: TranscriptEntry, value: String) async -> Bool {
        guard let c = controller else { return false }
        return await c.vm.respondWidget(entry, value: value)
    }

    func dismissWidget(_ entry: TranscriptEntry) async -> Bool {
        guard let c = controller else { return false }
        return await c.vm.dismissWidget(entry)
    }

    func submitForm(_ entry: TranscriptEntry, values: [String: String]) async -> Bool {
        guard let c = controller else { return false }
        return await c.vm.submitForm(entry, values: values)
    }

    func takeOverComputer() {
        guard let c = controller else { return }
        Task { await c.openComputerVNC(interactive: true) }
    }

    func openImage(entryId: String, attachment: AttachmentRef, tappedImage: UIImage, cardAttachments: [AttachmentRef]? = nil) {
        controller?.openImageLightbox(entryId: entryId, attachment: attachment, tappedImage: tappedImage, cardAttachments: cardAttachments)
    }

    func copyUrlToast() {
        controller?.session.showToast(L10n.t("已复制链接", "Link copied"))
    }
}

@MainActor
@Observable
private final class ChatScreenController {
    static let unreadUpperMiddleAnchor = UnitPoint(x: 0.5, y: 0.28)

    @ObservationIgnored let agentId: String
    @ObservationIgnored let session: AppSessionViewModel
    @ObservationIgnored let onBack: () -> Void
    @ObservationIgnored let onOpenDetail: (String) -> Void
    @ObservationIgnored let ui = ChatUIState()
    @ObservationIgnored let presentations = ChatPresentationState()
    @ObservationIgnored lazy var rowActions = TranscriptRowActionHandler(controller: self)

    var vm: ChatViewModel

    init(
        agentId: String,
        session: AppSessionViewModel,
        onBack: @escaping () -> Void,
        onOpenDetail: @escaping (String) -> Void
    ) {
        self.agentId = agentId
        self.session = session
        self.onBack = onBack
        self.onOpenDetail = onOpenDetail
        self.vm = ChatViewModel(agentId: agentId, session: session)
    }

    var agent: AgentSummary? { session.home.agent(for: agentId) }
    @inline(never) var lastEntryId: String? { vm.entries.last?.id }

    var otherUnreadCount: Int {
        session.home.agents.filter {
            !$0.isHiddenFromSidebar && $0.id != agentId && HomeArrangement.matchesUnreadFilter($0, filter: .unread)
        }.count
    }

    var resolvedActiveProgress: AgentActiveProgress? {
        vm.activeProgress ?? agent?.activeProgress
    }

    var isAgentActiveRunning: Bool {
        vm.isRunning || (agent?.isRunning ?? false) || (agent?.isComposingMessage ?? false)
    }

    var hasActiveBackgroundWorkers: Bool {
        guard let prog = resolvedActiveProgress else { return false }
        if max(0, prog.runningWorkers) + max(0, prog.runningJobs) > 0 { return true }
        if !prog.workersPreview.isEmpty { return true }
        if prog.phase?.lowercased() == "working",
           prog.lane?.lowercased() == "worker" || prog.kind?.lowercased() == "workers" {
            return true
        }
        return false
    }

    var headerBotLivingState: BotLivingState {
        if isAgentActiveRunning {
            if vm.isStreamingAssistantText { return .streaming }
            if let tool = vm.activeToolName?.lowercased(), !tool.isEmpty {
                if tool.contains("search") || tool.contains("grep") || tool.contains("fetch") || tool.contains("web") {
                    return .searching
                }
                return .thinking
            }
            if agent?.pendingAction != nil || agent?.awaitingUserResponse == true {
                return .waiting
            }
            return .thinking
        }
        if ui.headerFinishedHold { return .finished }
        return .idle
    }

    var shouldShowTaskCapsule: Bool {
        if vm.activeBackgroundTasks > 0 || hasActiveBackgroundWorkers { return true }
        if let prog = resolvedActiveProgress {
            if prog.pendingApprovals > 0 || prog.planStatus == "awaiting_approval" || prog.goalStatus == "blocked" || prog.goalStatus == "active" {
                return true
            }
            if prog.open > 0 || prog.blocked > 0 || prog.phase == "background" || prog.phase == "scheduled" {
                return true
            }
        }
        return false
    }

    var currentUnreadAnchorKey: String? {
        guard let firstNewId = vm.firstNewEntryId else { return nil }
        return "\(agentId)::\(firstNewId)"
    }

    var canShowJumpToUnreadAnchor: Bool {
        guard let anchorKey = currentUnreadAnchorKey,
              ui.seenUnreadAnchorKey != anchorKey,
              !ui.unreadDividerVisible,
              !vm.isMultiSelectMode,
              !ui.showFindBar else {
            return false
        }
        return true
    }

    var resolvedTaskHeadline: String {
        let prog = resolvedActiveProgress
        let fallbackHint = session.lastUserTaskHints[agentId]
        let formatted = TaskDescriptionFormatter.formatProgressHeadlineAndDetail(
            progress: prog,
            fallbackUserTask: fallbackHint,
            isRunning: isAgentActiveRunning,
            isChinese: L10n.isChinese
        )
        if !formatted.headline.isEmpty {
            return formatted.headline
        }
        if let txt = TaskDescriptionFormatter.cleanNaturalTaskText(vm.taskProgressText, isChinese: L10n.isChinese) {
            return txt
        }
        return L10n.t("正在处理你的请求", "Working on your request")
    }

    var resolvedTaskSubtitle: String {
        if let prog = resolvedActiveProgress {
            if prog.planStatus == "awaiting_approval" {
                return L10n.t("待你确认 · 计划评审", "Needs you · Plan review")
            }
            if prog.pendingApprovals > 0 {
                return L10n.t("待确认 (\(prog.pendingApprovals))", "Needs approval (\(prog.pendingApprovals))")
            }
            if prog.goalStatus == "blocked" {
                return L10n.t("任务受阻", "Goal blocked")
            }
            let bgTotal = max(0, prog.runningWorkers) + max(0, prog.runningJobs)
            if prog.lane == "worker" || (bgTotal > 0 && !isAgentActiveRunning) {
                return L10n.t("后台处理中 · 主聊可用", "Background · Chat ready")
            }
            if bgTotal > 0 && isAgentActiveRunning {
                return L10n.t("多路并行处理", "Main + Background")
            }
            if let maxR = prog.goalMaxRounds, maxR > 0, prog.goalStatus == "active" {
                return L10n.t("推进目标", "Working on goal")
            }
            if TaskDescriptionFormatter.hasGenuineOpenTaskRatio(done: prog.done, total: prog.total, open: TaskDescriptionFormatter.effectiveOpenCount(for: prog)) {
                return "\(prog.done)/\(prog.total) · \(isAgentActiveRunning ? L10n.t("处理中", "Working") : L10n.t("任务进度", "Progress"))"
            }
        }
        if isAgentActiveRunning {
            return "• \(L10n.t("处理中", "Working"))"
        }
        return L10n.t("任务进度", "Task progress")
    }

    var isInteractivePopEnabled: Bool {
        ui.overlayEntryId == nil
            && !(session.isVoiceCallPresented && session.isVoiceCallExpanded)
            && presentations.lightboxSession == nil
            && !ui.showFindBar
            && !presentations.showTaskProgressCard
            && !ui.isHoldDictating
            && !ui.isTableDragActive
            && !ui.isMediaDragActive
    }

    var effectiveGhostCompletion: String {
        guard !ui.composerHasMarkedText else { return "" }
        return vm.ghostCompletion ?? ""
    }

    var activeMentionTrigger: (prefix: String, query: String)? {
        guard let result = BotMentionBoundaryHelper.activeMentionQuery(in: vm.composerText, caretUTF16Offset: ui.composerCaretOffset) else {
            return nil
        }
        return ("@", result.query)
    }

    var activeSlashQuery: String? {
        let trimmed = vm.composerText.trimmingCharacters(in: .whitespaces)
        guard trimmed.hasPrefix("/"), !trimmed.contains(" "), !trimmed.contains("\n") else { return nil }
        return String(trimmed.dropFirst()).lowercased()
    }

    var emptyModeChips: [ComposerSuggestionChip] {
        guard ui.suggestionSettings.enabled else { return [] }
        var out: [ComposerSuggestionChip] = []
        var seen = Set<String>()

        let phrasesFromVM = vm.suggestions.filter { $0.kind == "phrase" || $0.kind == "quick_phrase" }.map(\.text)
        let phrasesFromSettings = ui.suggestionSettings.quickPhrases.map(\.text)
        for raw in (phrasesFromVM.isEmpty ? phrasesFromSettings : phrasesFromVM) {
            let clean = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if !clean.isEmpty && seen.insert(clean).inserted {
                out.append(.init(id: "p-\(clean)", text: clean, kind: .phrase))
            }
        }

        if !isAgentActiveRunning && ui.suggestionSettings.aiEnabled {
            var count = 0
            for chip in vm.suggestions where chip.kind != "phrase" && chip.kind != "quick_phrase" {
                let clean = chip.text.trimmingCharacters(in: .whitespacesAndNewlines)
                if clean.isEmpty || GhostCompletionHelper.isAssistantOfferPhrase(clean) { continue }
                if seen.insert(clean).inserted {
                    out.append(.init(id: "ai-\(clean)", text: clean, kind: chip.kind == "frequent" ? .frequent : .ai))
                    count += 1
                    if count >= 3 { break }
                }
            }
        }
        return out.filter { !ui.removedSuggestionTexts.contains($0.text) }
    }

    var localMatchChips: [ComposerSuggestionChip] {
        guard ui.suggestionSettings.enabled, ui.suggestionSettings.localCompletionEnabled else { return [] }
        guard !ui.composerHasMarkedText else { return [] }
        if ui.undoSuggestionSnapshot?.filled == vm.composerText, !vm.composerText.isEmpty { return [] }
        let q = vm.composerText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty, effectiveGhostCompletion.isEmpty else { return [] }
        var pool: [String] = []
        var seen = Set<String>()
        for s in ui.suggestionSettings.quickPhrases.map(\.text) + vm.completionCandidates + vm.suggestions.map(\.text) {
            let clean = s.trimmingCharacters(in: .whitespacesAndNewlines)
            if !clean.isEmpty && seen.insert(clean).inserted { pool.append(clean) }
        }
        let lowerQ = q.lowercased()
        var prefix: [String] = []
        var substr: [String] = []
        var fuzzy: [String] = []
        for cand in pool {
            let lowerC = cand.lowercased()
            if lowerC == lowerQ || ui.removedSuggestionTexts.contains(cand) { continue }
            if lowerC.hasPrefix(lowerQ) { prefix.append(cand) }
            else if lowerC.contains(lowerQ) { substr.append(cand) }
            else if isOrderedFuzzyMatch(query: lowerQ, target: lowerC) { fuzzy.append(cand) }
        }
        return (prefix + substr + fuzzy).prefix(3).map {
            ComposerSuggestionChip(id: "lm-\($0)", text: $0, kind: .localMatch)
        }
    }

    var isShowingFilledSuggestion: Bool {
        guard let snap = ui.undoSuggestionSnapshot else { return false }
        return !vm.composerText.isEmpty && snap.filled == vm.composerText
    }

    var hasFloatingComposerOverlay: Bool {
        let showGhost = !effectiveGhostCompletion.isEmpty && !ui.isEditingMessage
        let showStrip = !ui.isEditingMessage && shouldShowSuggestionsStrip
        return activeMentionTrigger != nil || activeSlashQuery != nil || showGhost || showStrip
    }

    var shouldShowSuggestionsStrip: Bool {
        guard ui.composerFocused, !ui.suppressSuggestionsUntilRefocus, activeMentionTrigger == nil, activeSlashQuery == nil else { return false }
        if isShowingFilledSuggestion || vm.composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let showShimmer = ui.showSuggestionSkeletons && ui.suggestionSettings.aiEnabled && !isAgentActiveRunning && !vm.entries.isEmpty
            return !vm.isSuggestionsDismissed && ui.suggestionSettings.enabled && (!emptyModeChips.isEmpty || showShimmer)
        }
        return vm.composerText != ui.dismissedMatchDraft && !localMatchChips.isEmpty
    }

    func handleSuggestionChipTap(_ chip: ComposerSuggestionChip) {
        if chip.kind == .phrase {
            RokBotHaptics.lightClick()
            sendSuggestionChipDirectly(chip)
        } else {
            RokBotHaptics.tick()
            fillSuggestionChip(chip)
        }
    }

    func fillSuggestionChip(_ chip: ComposerSuggestionChip) {
        ui.previewSuggestionChip = nil
        let cur = vm.composerText
        let undoBase = (ui.undoSuggestionSnapshot?.filled == cur) ? (ui.undoSuggestionSnapshot?.previous ?? cur) : cur
        ui.undoSuggestionSnapshot = (previous: undoBase, filled: chip.text)
        if chip.kind != .localMatch && chip.kind != .phrase {
            if let matched = vm.suggestions.first(where: { $0.text.trimmingCharacters(in: .whitespacesAndNewlines) == chip.text }) {
                vm.tapSuggestion(matched)
            } else {
                vm.composerText = chip.text
            }
        } else {
            vm.composerText = chip.text
        }
        ui.composerCaretOffset = (chip.text as NSString).length
        ui.composerCaretRequestRevision &+= 1
        ui.composerFocused = true
    }

    func sendSuggestionChipDirectly(_ chip: ComposerSuggestionChip) {
        ui.previewSuggestionChip = nil
        ui.undoSuggestionSnapshot = nil
        ui.suppressSuggestionsUntilRefocus = true
        if chip.kind != .localMatch && chip.kind != .phrase {
            if let matched = vm.suggestions.first(where: { $0.text.trimmingCharacters(in: .whitespacesAndNewlines) == chip.text }) {
                vm.tapSuggestion(matched)
            } else {
                vm.composerText = chip.text
            }
        } else {
            vm.composerText = chip.text
        }
        sendAndScrollToBottom()
    }

    func undoFilledSuggestion() {
        guard let snap = ui.undoSuggestionSnapshot else { return }
        ui.undoSuggestionSnapshot = nil
        vm.composerText = snap.previous
        ui.composerCaretOffset = (snap.previous as NSString).length
        ui.composerCaretRequestRevision &+= 1
        ui.composerFocused = true
    }

    func removeSingleSuggestionChip(_ chip: ComposerSuggestionChip) {
        if ui.previewSuggestionChip?.text == chip.text {
            ui.previewSuggestionChip = nil
        }
        ui.removedSuggestionTexts.insert(chip.text)
        if ui.undoSuggestionSnapshot?.filled == chip.text {
            ui.undoSuggestionSnapshot = nil
        }
        if chip.kind != .localMatch {
            let shown = emptyModeChips.map(\.text)
            vm.dismissSingleSuggestion(chip.text, shown: shown)
        }
    }

    func refreshSuggestionsBatch() {
        ui.previewSuggestionChip = nil
        ui.removedSuggestionTexts.removeAll()
        let exclude = vm.suggestions
            .filter { $0.kind != "phrase" && $0.kind != "quick_phrase" }
            .map(\.text)
        Task {
            await vm.loadSuggestionsIfNeeded(force: true, isPrefetch: false, refresh: true, excludeSuggestions: exclude)
        }
    }

    var isComposerTextSingleLine: Bool {
        let text = vm.composerText
        guard !text.contains("\n"), !text.isEmpty else { return !text.contains("\n") }
        let width = (text as NSString).size(withAttributes: [.font: UIFont.systemFont(ofSize: RokBotType.inputSize)]).width
        return width + 18 < max(80, ui.composerTextFieldWidth)
    }

    var findMatches: [ChatFindMatch] {
        let q = ui.findQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard ui.showFindBar, !q.isEmpty else { return [] }
        let cache = ui.findMatchesCache
        if cache.showFindBar == ui.showFindBar
            && cache.query == q
            && cache.entriesRevision == vm.entriesRevision
            && cache.searchHitsCount == vm.searchHits.count {
            return cache.matches
        }
        var localMatches: [ChatFindMatch] = []
        var localIds = Set<String>()
        for entry in vm.visibleEntries {
            localIds.insert(entry.id)
            let searchable = searchableText(for: entry)
            guard !searchable.isEmpty else { continue }
            var searchStart = searchable.startIndex
            var occ = 0
            while searchStart < searchable.endIndex,
                  let range = searchable.range(of: q, options: [.caseInsensitive, .diacriticInsensitive], range: searchStart..<searchable.endIndex) {
                localMatches.append(ChatFindMatch(entryId: entry.id, occurrenceInEntry: occ, isRemoteOlder: false))
                occ += 1
                searchStart = range.upperBound
            }
        }
        var out = Array(localMatches.reversed())
        var seenRemote = Set<String>()
        for hit in vm.searchHits {
            guard let eid = hit.entryId, !eid.isEmpty, !localIds.contains(eid), seenRemote.insert(eid).inserted else { continue }
            out.append(ChatFindMatch(entryId: eid, occurrenceInEntry: 0, isRemoteOlder: true))
        }
        cache.showFindBar = ui.showFindBar
        cache.query = q
        cache.entriesRevision = vm.entriesRevision
        cache.searchHitsCount = vm.searchHits.count
        cache.matches = out
        return out
    }

    var activeFindMatch: ChatFindMatch? {
        guard !findMatches.isEmpty else { return nil }
        let idx = min(max(0, ui.findMatchIndex), findMatches.count - 1)
        return findMatches[idx]
    }

    static func computeKnownBotsHash(_ bots: [AgentSummary]) -> Int {
        var hasher = Hasher()
        hasher.combine(bots.count)
        for b in bots {
            hasher.combine(b.id)
            hasher.combine(b.avatarUrl ?? "")
            hasher.combine(b.avatarVersion ?? "")
            hasher.combine(b.avatarDataUrl?.count ?? 0)
        }
        return hasher.finalize()
    }

    func cuaAttachments(for entry: TranscriptEntry, seenCallIds: inout Set<String>) -> [AttachmentRef] {
        var found: [AttachmentRef] = []
        var seenKeys = Set<String>()

        func appendIfNew(_ att: AttachmentRef) {
            let key = att.path ?? att.dataUrl ?? att.id
            guard seenKeys.insert(key).inserted else { return }
            found.append(att)
        }

        for att in entry.attachments where attachmentKindResolved(att) == "image" {
            appendIfNew(att)
        }
        if entry.kind == "tool-call", let callId = entry.toolCallId, !callId.isEmpty {
            seenCallIds.insert(callId)
            if let res = vm.toolResultsByCallId[callId] {
                for att in res.attachments where attachmentKindResolved(att) == "image" {
                    appendIfNew(att)
                }
                if let out = res.toolOutput, out.contains("data:image/") {
                    appendIfNew(AttachmentRef(
                        kind: "image",
                        name: "\(entry.toolName ?? "cua").png",
                        dataUrl: out.trimmingCharacters(in: .whitespacesAndNewlines)
                    ))
                }
            }
        } else if entry.kind == "tool-result" {
            if let callId = entry.toolCallId, seenCallIds.contains(callId) {
                return []
            }
            if let out = entry.toolOutput, out.contains("data:image/") {
                appendIfNew(AttachmentRef(
                    kind: "image",
                    name: "\(entry.toolName ?? "cua").png",
                    dataUrl: out.trimmingCharacters(in: .whitespacesAndNewlines)
                ))
            }
        }
        return found
    }

    func cachedRenderItems(from entries: [TranscriptEntry]) -> (items: [PreparedRenderRow<TranscriptRenderItem>], pendingApprovals: [TranscriptEntry]) {
        let rev = vm.entriesRevision
        let botsRev = session.home.visibleBotsAppearanceVersion
        if ui.renderItemsCache.hasValue
            && ui.renderItemsCache.entriesRevision == rev
            && ui.renderItemsCache.knownBotsRev == botsRev {
            rowActions.updatePendingApprovals(ui.renderItemsCache.pendingApprovals)
            return (ui.renderItemsCache.items, ui.renderItemsCache.pendingApprovals)
        }
        let rawItems = buildRenderItems(from: entries)
        let knownBots = session.home.cachedVisibleBotsSnapshot()
        var botsById: [String: AgentSummary] = [:]
        var botsByName: [String: AgentSummary] = [:]
        botsById.reserveCapacity(knownBots.count)
        botsByName.reserveCapacity(knownBots.count)
        for bot in knownBots {
            botsById[bot.id] = bot
            if botsByName[bot.name] == nil {
                botsByName[bot.name] = bot
            }
        }
        let cal = Calendar.current
        var prepared: [PreparedRenderRow<TranscriptRenderItem>] = []
        prepared.reserveCapacity(rawItems.count)
        for index in rawItems.indices {
            let item = rawItems[index]
            let rep = item.representativeEntry
            let prev = index > 0 ? rawItems[index - 1].representativeEntry : nil
            let next = index + 1 < rawItems.count ? rawItems[index + 1].representativeEntry : nil
            let showTs = shouldShowTimestamp(entry: rep, previous: prev, calendar: cal)
            let tsLabel = showTs ? RokBotDateFormatter.chatSeparator(rep.timestampMs) : nil
            let firstInRun = showTs || !isSameSenderRun(rep, prev)
            let lastInRun = (next.map { shouldShowTimestamp(entry: $0, previous: rep, calendar: cal) } ?? true) || !isSameSenderRun(rep, next)
            let showGroupAuthor = shouldShowGroupAuthor(entry: rep, previous: prev)
            let quotedEntry = rep.replyTo.flatMap { vm.entry(withId: $0) }
            let authorAgent = rep.author.flatMap { botsById[$0.id] ?? session.home.agent(for: $0.id) }
                ?? rep.senderName.flatMap { name in
                    botsByName[name] ?? session.home.agents.first { $0.name == name }
                }
            prepared.append(
                PreparedRenderRow(
                    item: item,
                    prevEntry: prev,
                    nextEntry: next,
                    quotedEntry: quotedEntry,
                    authorAgent: authorAgent,
                    showTs: showTs,
                    timestampLabel: tsLabel,
                    firstInRun: firstInRun,
                    lastInRun: lastInRun,
                    showGroupAuthor: showGroupAuthor
                )
            )
        }
        let pending = entries.filter { $0.kind == "approval" && $0.approval?.status == .pending }
        ui.renderItemsCache.entriesRevision = rev
        ui.renderItemsCache.knownBotsRev = botsRev
        ui.renderItemsCache.signature = rev
        ui.renderItemsCache.items = prepared
        ui.renderItemsCache.pendingApprovals = pending
        ui.renderItemsCache.hasValue = true
        rowActions.updatePendingApprovals(pending)
        return (prepared, pending)
    }

    func cachedRowInputs(
        preparedItems: [PreparedRenderRow<TranscriptRenderItem>],
        agentSnapshot: AgentSummary?,
        knownBots: [AgentSummary],
        knownBotsHash: Int,
        pendingApprovalsCount: Int,
        queuedDividerId: String?
    ) -> [ChatRenderRowInput] {
        var hasher = Hasher()
        hasher.combine(vm.entriesRevision)
        hasher.combine(knownBotsHash)
        hasher.combine(pendingApprovalsCount)
        hasher.combine(queuedDividerId ?? "")
        hasher.combine(agentSnapshot?.id ?? "")
        hasher.combine(agentSnapshot?.isGroup ?? false)
        hasher.combine(agentSnapshot?.avatarUrl ?? "")
        hasher.combine(agentSnapshot?.avatarVersion ?? "")
        hasher.combine(agentSnapshot?.avatarColor ?? "")
        let key = hasher.finalize()
        if ui.renderItemsCache.rowInputsKey == key && ui.renderItemsCache.rowInputs.count == preparedItems.count {
            return ui.renderItemsCache.rowInputs
        }
        var nextById: [String: ChatRenderRowInput] = [:]
        nextById.reserveCapacity(preparedItems.count)
        var out: [ChatRenderRowInput] = []
        out.reserveCapacity(preparedItems.count)
        let prevById = ui.renderItemsCache.rowInputsById
        for prepared in preparedItems {
            let itemId = prepared.item.id
            let rowInput: ChatRenderRowInput
            if let existing = prevById[itemId],
               existing.renderItem == prepared.item,
               existing.showTs == prepared.showTs,
               existing.firstInRun == prepared.firstInRun,
               existing.lastInRun == prepared.lastInRun,
               existing.showGroupAuthor == prepared.showGroupAuthor,
               existing.quotedEntry == prepared.quotedEntry,
               existing.authorAgent == prepared.authorAgent,
               existing.knownBotsHash == knownBotsHash,
               existing.pendingApprovalsCount == pendingApprovalsCount,
               existing.queuedDividerId == queuedDividerId,
               existing.agentSnapshot == agentSnapshot {
                rowInput = existing
            } else {
                rowInput = ChatRenderRowInput(
                    prepared: prepared,
                    agentSnapshot: agentSnapshot,
                    knownBots: knownBots,
                    knownBotsHash: knownBotsHash,
                    pendingApprovalsCount: pendingApprovalsCount,
                    queuedDividerId: queuedDividerId
                )
            }
            nextById[itemId] = rowInput
            out.append(rowInput)
        }
        ui.renderItemsCache.rowInputsKey = key
        ui.renderItemsCache.rowInputsById = nextById
        ui.renderItemsCache.rowInputs = out
        return out
    }

    func buildRenderItems(from entries: [TranscriptEntry]) -> [TranscriptRenderItem] {
        var out: [TranscriptRenderItem] = []
        var seenCuaCallIds = Set<String>()
        var lastMergedImageTs: Double? = nil
        var i = 0
        while i < entries.count {
            let current = entries[i]
            if current.kind == "tool-call" || current.kind == "tool-result" {
                let mediaAtts = cuaAttachments(for: current, seenCallIds: &seenCuaCallIds)
                if !mediaAtts.isEmpty {
                    out.append(.cuaMedia(id: "cua-\(current.id)", entry: current, attachments: mediaAtts))
                    lastMergedImageTs = nil
                }
                i += 1
            } else if current.kind == "approval", current.approval?.status == .pending {
                var j = i + 1
                while j < entries.count, entries[j].kind == "approval", entries[j].approval?.status == .pending {
                    j += 1
                }
                let slice = Array(entries[i..<j])
                if slice.count >= 2 {
                    out.append(.approvalStack(id: "apstack-\(slice[0].id)", entries: slice))
                } else {
                    out.append(.single(current))
                }
                lastMergedImageTs = nil
                i = j
            } else {
                if case .single(let prev) = out.last,
                   TranscriptNormaliser.canMergeImageEntries(prev, current, lastTimestampMs: lastMergedImageTs ?? prev.timestampMs) {
                    out[out.count - 1] = .single(TranscriptNormaliser.mergedImageEntry(prev, appending: current))
                    lastMergedImageTs = current.timestampMs
                } else {
                    out.append(.single(current))
                    lastMergedImageTs = TranscriptNormaliser.isMergeableImageEntry(current) ? current.timestampMs : nil
                }
                i += 1
            }
        }
        return out
    }

    func searchableText(for entry: TranscriptEntry) -> String {
        if let receipt = entry.voiceCallReceipt {
            return ([receipt.summary ?? ""] + receipt.turns.map(\.text)).joined(separator: "\n")
        }
        if let apr = entry.approval {
            return [apr.title, apr.subtitle ?? "", apr.detail ?? ""].joined(separator: "\n")
        }
        if let form = entry.form {
            return form.prompt
        }
        let captions = entry.attachments.compactMap { $0.caption?.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        if !entry.attachments.isEmpty && (entry.content ?? "").isEmpty {
            return (captions + entry.attachments.map(\.name)).joined(separator: "\n")
        }
        if !captions.isEmpty {
            return ([entry.content ?? ""] + captions).joined(separator: "\n")
        }
        return entry.content ?? ""
    }

    func shouldShowTimestamp(entry: TranscriptEntry, previous: TranscriptEntry?, calendar: Calendar = Calendar.current) -> Bool {
        guard let previous else { return true }
        let d1 = Date(timeIntervalSince1970: previous.timestampMs / 1000)
        let d2 = Date(timeIntervalSince1970: entry.timestampMs / 1000)
        if !calendar.isDate(d1, inSameDayAs: d2) { return true }
        return (entry.timestampMs - previous.timestampMs) > 5 * 60 * 1000
    }

    func isSameSenderRun(_ a: TranscriptEntry, _ b: TranscriptEntry?) -> Bool {
        guard let b else { return false }
        let aIsUser = a.role == "user" || a.kind == "user-attachment"
        let bIsUser = b.role == "user" || b.kind == "user-attachment"
        if aIsUser != bIsUser { return false }
        if a.author?.id != b.author?.id { return false }
        return true
    }

    func shouldShowGroupAuthor(entry: TranscriptEntry, previous: TranscriptEntry?) -> Bool {
        guard let authorId = entry.author?.id else { return false }
        return previous?.author?.id != authorId
    }

    func isOrderedFuzzyMatch(query: String, target: String) -> Bool {
        guard query.count >= 2, query.count < target.count else { return false }
        var qi = query.startIndex
        for ch in target {
            if ch == query[qi] {
                qi = query.index(after: qi)
                if qi == query.endIndex { return true }
            }
        }
        return false
    }

    func loadOlderPreservingPosition(proxy: ScrollViewProxy) async {
        guard !vm.windowReachesBoundary, !vm.isLoadingOlder, !vm.isLoadingInitial else { return }
        let prevIds = Set(vm.visibleEntries.map(\.id))
        let anchorId = vm.visibleEntries.first?.id
        await vm.loadOlderPage()
        let addedTexts = vm.visibleEntries.compactMap { entry -> String? in
            guard !prevIds.contains(entry.id), !entry.isStreaming, entry.role != "user" else { return nil }
            return entry.content
        }
        if !addedTexts.isEmpty {
            let isDark = UITraitCollection.current.userInterfaceStyle == .dark
            let isChinese = L10n.isChinese
            Task.detached(priority: .utility) {
                MarkdownInlineAttributedBuilder.prewarm(
                    texts: addedTexts,
                    isDark: isDark,
                    fontSize: 16.5,
                    isChinese: isChinese,
                    maxItems: 40
                )
            }
        }
        if let anchorId,
           vm.visibleEntries.first?.id != anchorId,
           vm.visibleEntries.contains(where: { $0.id == anchorId }) {
            var tx = Transaction()
            tx.disablesAnimations = true
            withTransaction(tx) {
                proxy.scrollTo(anchorId, anchor: .top)
            }
        }
    }

    func resolvedScrollTargetId(for entryId: String) -> String {
        let renderItems = buildRenderItems(from: vm.visibleEntries)
        for item in renderItems {
            switch item {
            case .single(let e):
                if e.id == entryId || e.mergedEntryIds?.contains(entryId) == true { return e.id }
            case .cuaMedia(let id, let e, _):
                if e.id == entryId { return id }
            case .approvalStack(_, let list):
                if list.contains(where: { $0.id == entryId }) { return list[0].id }
            }
        }
        return entryId
    }

    func performUnreadAutoJump(unreadId: String, proxy: ScrollViewProxy) {
        ui.autoJumpedUnreadId = unreadId
        ui.seenUnreadAnchorKey = "\(agentId)::\(unreadId)"
        ui.isPinnedToBottom = false
        vm.isReaderPinnedToBottom = false
        let fallbackId = resolvedScrollTargetId(for: unreadId)
        proxy.scrollTo("unread-divider", anchor: Self.unreadUpperMiddleAnchor)
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            if !self.ui.userScrolledSinceOpen && self.ui.autoJumpedUnreadId == unreadId {
                proxy.scrollTo(fallbackId, anchor: Self.unreadUpperMiddleAnchor)
                proxy.scrollTo("unread-divider", anchor: Self.unreadUpperMiddleAnchor)
            }
        }
    }

    func handleJumpTargetChange(_ target: String?, proxy: ScrollViewProxy) {
        guard let target else { return }
        if target == "unread-divider" {
            let fallbackId = vm.firstNewEntryId.map { resolvedScrollTargetId(for: $0) }
            ui.isPinnedToBottom = false
            vm.isReaderPinnedToBottom = false
            withAnimation(.easeInOut(duration: 0.35)) {
                if let fallbackId {
                    proxy.scrollTo(fallbackId, anchor: Self.unreadUpperMiddleAnchor)
                }
                proxy.scrollTo("unread-divider", anchor: Self.unreadUpperMiddleAnchor)
            }
            ui.jumpTargetId = nil
            return
        }
        let scrollId = resolvedScrollTargetId(for: target)
        let pulseDelay = ui.jumpPulseDelayNs
        ui.jumpPulseDelayNs = 0
        ui.isPinnedToBottom = false
        vm.isReaderPinnedToBottom = false
        withAnimation(.easeInOut(duration: 0.42)) {
            proxy.scrollTo(scrollId, anchor: .center)
        }
        ui.jumpTargetId = nil
        ui.jumpHighlightTask?.cancel()
        ui.jumpHighlightTask = Task { [weak self] in
            if pulseDelay > 0 {
                try? await Task.sleep(nanoseconds: pulseDelay)
                guard !Task.isCancelled else { return }
                withAnimation(.easeOut(duration: 0.20)) {
                    proxy.scrollTo(scrollId, anchor: .center)
                }
            }
            withAnimation(.spring(response: 0.28, dampingFraction: 0.65)) {
                self?.ui.highlightedEntryId = target
            }
            try? await Task.sleep(nanoseconds: 1_800_000_000)
            guard !Task.isCancelled else { return }
            withAnimation(.easeOut(duration: 0.4)) {
                if self?.ui.highlightedEntryId == target { self?.ui.highlightedEntryId = nil }
            }
        }
    }

    func jumpToEntryId(_ eid: String, expectedAgentId: String? = nil, pushStartedAt: Date? = nil) async {
        let targetAgent = expectedAgentId ?? agentId
        guard !Task.isCancelled, !vm.isLoading, vm.agentId == agentId, agentId == targetAgent else { return }
        if !vm.visibleEntries.contains(where: { $0.id == eid }) {
            var pages = 0
            while !vm.visibleEntries.contains(where: { $0.id == eid }), vm.nextBeforeSeq != nil, pages < 12 {
                guard !Task.isCancelled, vm.agentId == agentId, agentId == targetAgent else { return }
                await vm.loadOlderPage()
                pages += 1
            }
            try? await Task.sleep(nanoseconds: 120_000_000)
        }
        guard !Task.isCancelled, !vm.isLoading, vm.agentId == agentId, agentId == targetAgent else { return }
        if vm.visibleEntries.contains(where: { $0.id == eid }) {
            if let pushStartedAt {
                let pushSettleSeconds = 0.35
                let elapsed = Date().timeIntervalSince(pushStartedAt)
                let remainingPushNs = UInt64(max(0, pushSettleSeconds - elapsed) * 1_000_000_000)
                ui.jumpPulseDelayNs = remainingPushNs + 280_000_000
            } else {
                ui.jumpPulseDelayNs = 0
            }
            ui.jumpTargetId = eid
        } else {
            session.showToast(L10n.t("未找到该消息", "Message not found"))
        }
    }

    func stepFind(delta: Int) {
        let matches = findMatches
        guard !matches.isEmpty else { return }
        let next = (ui.findMatchIndex + delta + matches.count) % matches.count
        ui.findMatchIndex = next
        let target = matches[next]
        Task { await jumpToFindMatch(target) }
    }

    func jumpToFindMatch(_ match: ChatFindMatch) async {
        await jumpToEntryId(match.entryId)
    }

    func runFindQueryTask() async {
        guard ui.showFindBar else { return }
        let trimmed = ui.findQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        ui.findMatchIndex = 0
        if trimmed.isEmpty {
            vm.searchQuery = ""
            await vm.searchInChat()
            return
        }
        try? await Task.sleep(nanoseconds: 250_000_000)
        guard !Task.isCancelled else { return }
        ui.isFindingRemote = true
        vm.searchQuery = trimmed
        await vm.searchInChat()
        ui.isFindingRemote = false
        if let first = findMatches.first {
            await jumpToFindMatch(first)
        }
    }

    func handleSelectedPhotoItems(_ items: [PhotosPickerItem]) {
        guard !items.isEmpty else { return }
        Task {
            for item in items {
                if let picked = try? await item.loadTransferable(type: PickedMediaTransferable.self) {
                    let resolvedType = item.supportedContentTypes.first(where: {
                        $0.conforms(to: .movie) || $0.conforms(to: .video) || $0.conforms(to: .image)
                    }) ?? item.supportedContentTypes.first
                    let ext = resolvedType?.preferredFilenameExtension ?? picked.filenameExtension
                    let mime = resolvedType?.preferredMIMEType ?? picked.mimeType
                    let prefix = mime.hasPrefix("video/") ? "video" : "photo"
                    let name = "\(prefix)-\(UUID().uuidString.prefix(6)).\(ext)"
                    vm.addAttachment(fileURL: picked.fileURL, filename: name, mimeType: mime, copyToTemp: false)
                } else if let data = try? await item.loadTransferable(type: Data.self) {
                    let resolvedType = item.supportedContentTypes.first
                    let ext = resolvedType?.preferredFilenameExtension ?? "jpg"
                    let mime = resolvedType?.preferredMIMEType ?? "image/jpeg"
                    let prefix = mime.hasPrefix("video/") ? "video" : "photo"
                    let name = "\(prefix)-\(UUID().uuidString.prefix(6)).\(ext)"
                    vm.addAttachment(data: data, filename: name, mimeType: mime)
                }
            }
            presentations.selectedPhotoItems = []
        }
    }

    func openImageLightbox(
        entryId: String,
        attachment: AttachmentRef,
        tappedImage: UIImage,
        cardAttachments: [AttachmentRef]? = nil
    ) {
        let scopeAtts: [AttachmentRef]
        if let cardAttachments {
            scopeAtts = cardAttachments.filter { attachmentKindResolved($0) == "image" }
        } else if let entry = vm.visibleEntries.first(where: { $0.id == entryId }) {
            scopeAtts = entry.attachments.filter { attachmentKindResolved($0) == "image" }
        } else {
            scopeAtts = [attachment]
        }

        var collected: [LightboxImageItem] = []
        var initialIdx = 0
        let hostKey = session.http.currentHostCacheKeySync()
        for att in scopeAtts {
            let itemId = "\(att.sourceEntryId ?? entryId):\(att.id)"
            let isTapped = (att.id == attachment.id)
            if isTapped {
                initialIdx = collected.count
            }
            let captionText = att.caption?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            collected.append(
                LightboxImageItem(
                    id: itemId,
                    entryId: att.sourceEntryId ?? entryId,
                    attachment: att,
                    displayName: captionText.isEmpty ? LightboxImageItem.cleanDisplayName(from: att.name) : captionText,
                    initialImage: isTapped
                        ? tappedImage
                        : ChatAttachmentImageCache.shared.bestImage(agentId: agentId, attachment: att, hostKey: hostKey)
                )
            )
        }
        if collected.isEmpty {
            collected.append(
                LightboxImageItem(
                    id: "\(entryId):\(attachment.id)",
                    entryId: entryId,
                    attachment: attachment,
                    displayName: LightboxImageItem.cleanDisplayName(from: attachment.name),
                    initialImage: tappedImage
                )
            )
            initialIdx = 0
        }
        presentations.lightboxSession = LightboxSessionState(items: collected, initialIndex: initialIdx)
    }

    func forwardLightboxImage(image: UIImage, item: LightboxImageItem, to target: AgentSummary) async {
        guard let data = image.jpegData(compressionQuality: 0.92) ?? image.pngData() else {
            session.showToast(L10n.t("无法导出图片", "Unable to export image"))
            return
        }
        let filename = item.attachment.name.isEmpty ? "\(item.displayName).jpg" : item.attachment.name
        do {
            let committedPath = try await session.http.uploadAttachmentChunked(
                agentId: target.id,
                filename: filename,
                data: data,
                useBinaryFastPath: true
            )
            _ = try await session.http.sendPrompt(
                agentId: target.id,
                clientNonce: UUID().uuidString.lowercased(),
                prompt: "",
                attachmentPaths: [committedPath],
                attachmentNames: [filename]
            )
            RokBotHaptics.confirm()
            session.showToast(L10n.t("已转发给 \(target.name)", "Forwarded to \(target.name)"))
        } catch {
            RokBotHaptics.reject()
            session.showToast(error.localizedDescription)
        }
    }

    func deleteSingleMessageWithoutMultiSelect(_ entry: TranscriptEntry) async {
        if entry.localSendStatus != nil {
            await vm.discardFailedEntry(entry)
            return
        }
        do {
            _ = try await session.http.deleteMessages(agentId: agentId, ids: [entry.id])
            await vm.loadInitialWindow()
            session.showToast(L10n.t("已删除消息", "Message deleted"))
        } catch {
            session.showToast(error.localizedDescription)
        }
    }

    func handleFileImporterResult(_ result: Result<[URL], Error>) {
        guard case .success(let urls) = result else { return }
        for url in urls {
            let mime = mimeTypeForFilename(url.lastPathComponent)
            vm.addAttachment(fileURL: url, filename: url.lastPathComponent, mimeType: mime, copyToTemp: true, securityScoped: true)
        }
    }

    func runAgentAppearTask() async {
        let pushStartedAt = Date()
        if vm.agentId != agentId {
            ui.jumpHighlightTask?.cancel()
            ui.jumpTargetId = nil
            ui.jumpPulseDelayNs = 0
            ui.highlightedEntryId = nil
            ui.unreadDividerVisible = false
            ui.autoJumpedUnreadId = nil
            ui.userScrolledSinceOpen = false
            vm.onDisappear()
            VoiceMemoPlaybackCoordinator.shared.stopIfAgent(vm.agentId)
            vm = ChatViewModel(agentId: agentId, session: session)
        }
        await vm.onAppear()
        guard !Task.isCancelled, vm.agentId == agentId else { return }
        let initialTexts = vm.visibleEntries.suffix(60).compactMap { entry -> String? in
            guard !entry.isStreaming, entry.role != "user" else { return nil }
            return entry.content
        }
        if !initialTexts.isEmpty {
            let isDark = UITraitCollection.current.userInterfaceStyle == .dark
            let isChinese = L10n.isChinese
            Task.detached(priority: .utility) {
                MarkdownInlineAttributedBuilder.prewarm(
                    texts: initialTexts,
                    isDark: isDark,
                    fontSize: 16.5,
                    isChinese: isChinese,
                    maxItems: 40
                )
            }
        }
        if !vm.isLoading && vm.agentId == agentId,
           let pending = vm.consumePendingJumpEntryId(for: agentId) {
            ui.isPinnedToBottom = false
            vm.isReaderPinnedToBottom = false
            await jumpToEntryId(pending, expectedAgentId: agentId, pushStartedAt: pushStartedAt)
        }
        if let fetched = try? await session.http.fetchSuggestionSettings() {
            guard !Task.isCancelled, vm.agentId == agentId else { return }
            ui.suggestionSettings = fetched
            vm.suggestionSettings = fetched
        }
        await session.refreshPluginRuntime(agentId: agentId)
    }

    func insertMention(_ replacement: String) {
        RokBotHaptics.tick()
        let text = vm.composerText
        let utf16 = text.utf16
        let safeCaret = max(0, min(ui.composerCaretOffset, utf16.count))
        if let match = BotMentionBoundaryHelper.activeMentionQuery(in: text, caretUTF16Offset: safeCaret),
           let swiftRange = Range(match.replacementRangeUTF16, in: text) {
            let inserted = "\(replacement) "
            var updated = text
            updated.replaceSubrange(swiftRange, with: inserted)
            vm.composerText = updated
            ui.composerCaretOffset = match.replacementRangeUTF16.location + inserted.utf16.count
            ui.composerCaretRequestRevision &+= 1
            ui.composerFocused = true
            return
        }
        if let idx = text.lastIndex(where: { $0 == " " || $0 == "\n" }) {
            let head = String(text[...idx])
            let updated = "\(head)\(replacement) "
            vm.composerText = updated
            ui.composerCaretOffset = updated.utf16.count
        } else {
            let updated = "\(replacement) "
            vm.composerText = updated
            ui.composerCaretOffset = updated.utf16.count
        }
        ui.composerCaretRequestRevision &+= 1
        ui.composerFocused = true
    }

    func insertPluginText(_ text: String) {
        let trimmed = vm.composerText.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty || trimmed.hasPrefix("/") {
            vm.composerText = text
        } else {
            vm.composerText = "\(vm.composerText) \(text)"
        }
        ui.composerFocused = true
    }

    func pasteImageFromClipboard() {
        if let img = UIPasteboard.general.image,
           let data = img.jpegData(compressionQuality: 0.88) ?? img.pngData() {
            RokBotHaptics.confirm()
            let name = "paste-\(UUID().uuidString.prefix(6)).jpg"
            vm.addAttachment(data: data, filename: name, mimeType: "image/jpeg")
        } else {
            RokBotHaptics.reject()
            session.showToast(L10n.t("剪贴板中没有图片", "No image in clipboard"))
        }
    }

    func startDictationWithPermissionCheck() {
        Task {
            do {
                try await vm.audioHelper.requestAndStartDictationRecording()
                guard vm.audioHelper.isRecording else { return }
                vm.startDictationStreaming()
                RokBotHaptics.lightClick()
            } catch DictationError.permissionDenied {
                RokBotHaptics.reject()
                presentations.showMicDeniedAlert = true
            } catch {
                RokBotHaptics.reject()
                session.showToast(error.localizedDescription)
            }
        }
    }

    func sendAndScrollToBottom() {
        let trimmedCmd = vm.composerText.trimmingCharacters(in: .whitespacesAndNewlines)
        if vm.attachments.isEmpty && vm.quote == nil {
            if trimmedCmd == "/call" && agent?.isGroup != true {
                vm.composerText = ""
                session.startVoiceCall(agentId: agentId)
                return
            }
            if trimmedCmd == "/compact" {
                vm.composerText = ""
                Task {
                    do {
                        let res = try await session.http.compactContext(agentId: agentId, force: true)
                        let msg = res["message"]?.text
                        session.showToast(msg?.isEmpty == false ? msg! : L10n.t("已压缩上下文", "Context compacted"))
                        await vm.loadInitialWindow()
                    } catch {
                        session.showToast(L10n.t("压缩失败: \(error.localizedDescription)", "Compaction failed: \(error.localizedDescription)"))
                    }
                }
                return
            }
        }
        ui.forceScrollTrigger += 1
        Task { await vm.sendMessage() }
    }

    func recomputeActivityPacing() {
        ui.activityGraceTask?.cancel()
        ui.activityToolDebounceTask?.cancel()

        let exitAnim = Animation.timingCurve(0.22, 1.0, 0.36, 1.0, duration: 0.26)

        if (!isAgentActiveRunning && !hasActiveBackgroundWorkers) || vm.tailUserMessageFailed {
            withAnimation(exitAnim) {
                ui.showInTranscriptActivity = false
            }
            ui.activityDisplayTool = nil
            ui.activityStepChangedAt = .distantPast
            return
        }

        if ui.activityStartedAt == .distantPast || (!ui.showInTranscriptActivity && ui.activityDisplayTool == nil && !vm.isStreamingAssistantText) {
            ui.activityStartedAt = Date()
        }

        if !isAgentActiveRunning && hasActiveBackgroundWorkers {
            ui.activityDisplayTool = nil
            ui.activityLivingState = .working
            if !ui.showInTranscriptActivity {
                ui.activityStepChangedAt = Date()
                withAnimation(.spring(response: 0.34, dampingFraction: 0.72)) {
                    ui.showInTranscriptActivity = true
                }
            }
            return
        }

        if let tool = vm.activeToolName, !tool.isEmpty {
            if ui.activityDisplayTool == tool {
                ui.activityLivingState = .working
                if !ui.showInTranscriptActivity {
                    withAnimation(.spring(response: 0.34, dampingFraction: 0.72)) {
                        ui.showInTranscriptActivity = true
                    }
                }
                return
            }

            let elapsedSinceStep = Date().timeIntervalSince(ui.activityStepChangedAt)
            if ui.showInTranscriptActivity && ui.activityStepChangedAt != .distantPast && elapsedSinceStep < 0.8 {
                let remainingNs = UInt64(max(0, (0.8 - elapsedSinceStep)) * 1_000_000_000)
                ui.activityToolDebounceTask = Task { [weak self] in
                    try? await Task.sleep(nanoseconds: remainingNs)
                    guard let self, !Task.isCancelled, self.isAgentActiveRunning, !self.vm.isStreamingAssistantText else { return }
                    self.ui.activityDisplayTool = tool
                    self.ui.activityStepChangedAt = Date()
                    self.ui.activityLivingState = .working
                }
                return
            }

            ui.activityDisplayTool = tool
            ui.activityStepChangedAt = Date()
            ui.activityLivingState = .working
            withAnimation(.spring(response: 0.34, dampingFraction: 0.72)) {
                ui.showInTranscriptActivity = true
            }
            return
        }

        if ui.activityDisplayTool != nil {
            let elapsedSinceStep = Date().timeIntervalSince(ui.activityStepChangedAt)
            let remainingNs = UInt64(max(0, 0.8 - elapsedSinceStep) * 1_000_000_000)
            ui.activityToolDebounceTask = Task { [weak self] in
                if remainingNs > 0 {
                    try? await Task.sleep(nanoseconds: remainingNs)
                }
                guard let self, !Task.isCancelled else { return }
                self.ui.activityDisplayTool = nil
                self.ui.activityStepChangedAt = Date()
                self.ui.activityLivingState = self.vm.isThinkingActive ? .thinking : .working
            }
            return
        }

        if vm.isStreamingAssistantText {
            ui.activityLivingState = .typing
            withAnimation(exitAnim) {
                ui.showInTranscriptActivity = false
            }
            return
        }

        if vm.isThinkingActive {
            ui.activityLivingState = .thinking
            if ui.showInTranscriptActivity { return }
            ui.activityGraceTask = Task { [weak self] in
                try? await Task.sleep(nanoseconds: 2_500_000_000)
                guard let self, !Task.isCancelled, self.isAgentActiveRunning, !self.vm.isStreamingAssistantText else { return }
                self.ui.activityStepChangedAt = Date()
                withAnimation(.spring(response: 0.34, dampingFraction: 0.72)) {
                    self.ui.showInTranscriptActivity = true
                }
            }
            return
        }

        ui.activityLivingState = .working
        if ui.showInTranscriptActivity { return }
        ui.activityGraceTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 5_000_000_000)
            guard let self, !Task.isCancelled, self.isAgentActiveRunning, !self.vm.isStreamingAssistantText else { return }
            self.ui.activityStepChangedAt = Date()
            withAnimation(.spring(response: 0.34, dampingFraction: 0.72)) {
                self.ui.showInTranscriptActivity = true
            }
        }
    }

    func openComputerVNC(interactive: Bool = false) async {
        guard !presentations.isOpeningVNC else { return }
        presentations.isOpeningVNC = true
        defer { presentations.isOpeningVNC = false }
        presentations.vncPayload = VNCLaunchPayload(agentId: agentId, interactive: interactive)
    }

    func syncVoiceMemoPlaylist() {
        let currentAgentId = vm.agentId
        let http = session.http
        let items: [VoiceMemoPlaybackSource] = vm.visibleEntries.compactMap { entry in
            guard entry.voiceMemo else { return nil }
            let audioAtt = entry.attachments.first(where: { attachmentKindResolved($0) == "audio" })
            let memoId = VoiceMemoPlaybackSource.makeMemoId(
                agentId: currentAgentId,
                entryId: entry.id,
                att: audioAtt,
                fallback: entry.id
            )
            return VoiceMemoPlaybackSource(
                memoId: memoId,
                agentId: currentAgentId,
                entryId: entry.id,
                att: audioAtt,
                isUser: entry.role == "user",
                fallbackTranscript: entry.content,
                http: http
            )
        }
        VoiceMemoPlaybackCoordinator.shared.updatePlaylist(agentId: currentAgentId, items: items)
    }

    func handleDisappear() {
        ui.headerFinishedTask?.cancel()
        ui.jumpHighlightTask?.cancel()
        ui.activityGraceTask?.cancel()
        ui.activityToolDebounceTask?.cancel()
        VoiceMemoPlaybackCoordinator.shared.stopIfAgent(agentId)
        vm.onDisappear()
    }
}

// MARK: - Thin ChatContentView Shell (tiny value-type footprint)

private struct ChatContentView: View {
    let agentId: String
    @Bindable var session: AppSessionViewModel
    @State private var controller: ChatScreenController
    @Environment(\.colorScheme) private var scheme

    init(agentId: String, session: AppSessionViewModel, onBack: @escaping () -> Void, onOpenDetail: @escaping (String) -> Void) {
        self.agentId = agentId
        self.session = session
        _controller = State(initialValue: ChatScreenController(agentId: agentId, session: session, onBack: onBack, onOpenDetail: onOpenDetail))
    }

    var body: some View {
        let _ = session.language
        let p = RokBotPalette.forScheme(scheme)
        VStack(spacing: 0) {
            if controller.vm.isMultiSelectMode {
                ChatMultiSelectHeaderView(controller: controller)
            }
            ZStack(alignment: .top) {
                ZStack(alignment: .bottom) {
                    ChatTranscriptScrollView(controller: controller)
                    ChatBottomDockHostView(controller: controller)
                    ChatFloatingOverlaysHostView(controller: controller)
                    ChatJumpToBottomHostView(controller: controller)
                    ChatProgressPopoversHostView(controller: controller)
                }
                ChatTopBarHostView(controller: controller)
            }
        }
        .background(p.bgPaper.ignoresSafeArea())
        .background {
            ZStack {
                ChatSafeAreaReaderView(ui: controller.ui)
                ChatLifecycleHostView(controller: controller)
                ChatActivityLifecycleHostView(controller: controller)
                ChatPrimaryPresentationsHostView(controller: controller, presentations: controller.presentations)
                ChatSecondaryPresentationsHostView(controller: controller, presentations: controller.presentations)
                ChatDialogsHostView(controller: controller, presentations: controller.presentations)
            }
        }
        .overlay {
            ChatMessageOverlayHostView(controller: controller)
        }
        .navigationBarBackButtonHidden(true)
        .enableInteractivePopGesture(enabled: controller.isInteractivePopEnabled)
    }
}

// MARK: - Sibling Lifecycle, Presentation & Dialog Hosts

private struct ChatSafeAreaReaderView: View {
    let ui: ChatUIState

    var body: some View {
        GeometryReader { geo in
            Color.clear
                .onAppear { ui.bottomSafeInset = geo.safeAreaInsets.bottom }
                .onChange(of: geo.safeAreaInsets.bottom) { _, next in ui.bottomSafeInset = next }
        }
    }
}

private struct ChatLifecycleHostView: View {
    let controller: ChatScreenController
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        let ui = controller.ui
        let vm = controller.vm
        let session = controller.session
        Color.clear
            .onAppear {
                ui.pasteboardHasImages = UIPasteboard.general.hasImages
                vm.streamingRepliesEnabled = session.streamingReplies
                if session.pendingChatSearchAgentId == controller.agentId {
                    session.pendingChatSearchAgentId = nil
                    ui.showFindBar = true
                }
            }
            .onReceive(NotificationCenter.default.publisher(for: UIPasteboard.changedNotification)) { _ in
                ui.pasteboardHasImages = UIPasteboard.general.hasImages
            }
            .onReceive(NotificationCenter.default.publisher(for: UIApplication.willEnterForegroundNotification)) { _ in
                ui.pasteboardHasImages = UIPasteboard.general.hasImages
            }
            .onReceive(NotificationCenter.default.publisher(for: .rokbotOpenCanvasLink)) { note in
                if let cid = note.object as? String, !cid.isEmpty {
                    controller.presentations.tappedCanvasRef = CanvasLinkExtractor.CanvasRef(
                        id: "id:\(cid)",
                        canvasId: cid,
                        publicToken: nil,
                        title: "Canvas",
                        inlineHTML: nil
                    )
                }
            }
            .onReceive(NotificationCenter.default.publisher(for: .rokbotSuggestionSettingsDidUpdate)) { note in
                if let updated = note.object as? SuggestionSettings {
                    ui.suggestionSettings = updated
                    vm.suggestionSettings = updated
                }
            }
            .onChange(of: vm.suggestionSettings.displayStyle) { _, newStyle in
                if ui.suggestionSettings.displayStyle != newStyle {
                    ui.suggestionSettings.displayStyle = newStyle
                }
            }
            .task(id: controller.agentId) {
                let client = session.http
                InlineLinkFaviconStore.shared.hostFaviconFetcher = { url in
                    try? await client.getLinkPreview(url: url, cacheOnly: false).preview?.faviconDataUrl
                }
                await controller.runAgentAppearTask()
            }
            .task(id: "\(ui.showFindBar)|\(ui.findQuery)") {
                await controller.runFindQueryTask()
            }
            .task(id: vm.isSuggestionsLoading && ui.composerFocused && !controller.isAgentActiveRunning && !vm.entries.isEmpty) {
                let loading = vm.isSuggestionsLoading && ui.composerFocused && !controller.isAgentActiveRunning && !vm.entries.isEmpty
                if loading {
                    try? await Task.sleep(nanoseconds: 140_000_000)
                    guard !Task.isCancelled else { return }
                    ui.showSuggestionSkeletons = true
                } else {
                    ui.showSuggestionSkeletons = false
                }
            }
            .onChange(of: session.streamingReplies) { _, enabled in
                controller.vm.streamingRepliesEnabled = enabled
            }
            .onChange(of: session.pendingChatSearchAgentId) { _, targetId in
                if targetId == controller.agentId {
                    session.pendingChatSearchAgentId = nil
                    ui.showFindBar = true
                }
            }
            .onChange(of: scenePhase) { oldPhase, newPhase in
                if oldPhase != .active && newPhase == .active {
                    Task { await controller.vm.refreshTailOnResume() }
                }
            }
            .onDisappear {
                controller.handleDisappear()
            }
    }
}

private struct ChatActivityLifecycleHostView: View {
    let controller: ChatScreenController

    var body: some View {
        let ui = controller.ui
        let vm = controller.vm
        let prog = controller.resolvedActiveProgress
        let voiceMemoSig = vm.visibleEntries
            .filter { $0.voiceMemo }
            .map { entry in
                let a = entry.attachments.first(where: { attachmentKindResolved($0) == "audio" })
                return "\(entry.id):\(a?.path ?? ""):\(a?.audioStatus ?? ""):\(a?.liveStreamUrl ?? "")"
            }
            .joined(separator: "|")
        Color.clear
            .onAppear {
                controller.syncVoiceMemoPlaylist()
            }
            .onChange(of: voiceMemoSig) { _, _ in
                controller.syncVoiceMemoPlaylist()
            }
            .onChange(of: controller.isAgentActiveRunning) { wasRunning, nowRunning in
                controller.recomputeActivityPacing()
                ui.headerFinishedTask?.cancel()
                if nowRunning {
                    ui.headerFinishedHold = false
                } else if wasRunning {
                    ui.suppressSuggestionsUntilRefocus = false
                    if !vm.tailUserMessageFailed {
                        ui.headerFinishedHold = true
                        ui.headerFinishedTask = Task {
                            try? await Task.sleep(nanoseconds: 8_000_000_000)
                            guard !Task.isCancelled else { return }
                            ui.headerFinishedHold = false
                        }
                    }
                }
            }
            .onChange(of: vm.visibleEntries.count) { _, _ in
                if !ui.settledTracker.hasSeeded && !vm.isLoadingInitial {
                    ui.settledTracker.ids = Set(vm.visibleEntries.map(\.id))
                    ui.settledTracker.hasSeeded = true
                } else if vm.isLoadingOlder {
                    ui.settledTracker.ids.formUnion(vm.visibleEntries.map(\.id))
                }
            }
            .onChange(of: vm.isLoadingInitial) { _, loading in
                if !loading && !ui.settledTracker.hasSeeded {
                    ui.settledTracker.ids = Set(vm.visibleEntries.map(\.id))
                    ui.settledTracker.hasSeeded = true
                }
            }
            .onChange(of: vm.isLoadingOlder) { wasLoading, nowLoading in
                if wasLoading && !nowLoading {
                    ui.settledTracker.ids.formUnion(vm.visibleEntries.map(\.id))
                }
            }
            .onChange(of: vm.activeToolName) { _, _ in
                controller.recomputeActivityPacing()
            }
            .onChange(of: vm.isThinkingActive) { _, _ in
                controller.recomputeActivityPacing()
            }
            .onChange(of: vm.isStreamingAssistantText) { _, _ in
                controller.recomputeActivityPacing()
            }
            .onChange(of: prog?.runningWorkers) { _, _ in
                controller.recomputeActivityPacing()
            }
            .onChange(of: prog?.runningJobs) { _, _ in
                controller.recomputeActivityPacing()
            }
            .onChange(of: controller.agent?.activeProgress) { _, nextProgress in
                vm.syncActiveProgressFromAgent(nextProgress)
                controller.recomputeActivityPacing()
            }
            .onChange(of: ui.composerFocused) { _, focused in
                ui.suppressSuggestionsUntilRefocus = false
                if focused {
                    let isDraftEmpty = vm.composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    if isDraftEmpty, !controller.isAgentActiveRunning, !vm.isSuggestionsDismissed, ui.suggestionSettings.enabled {
                        let needsAI = ui.suggestionSettings.aiEnabled && !vm.entries.isEmpty && !vm.hasDisplayableAISuggestions
                        if vm.suggestions.isEmpty || needsAI {
                            Task { await vm.loadSuggestionsIfNeeded(force: false) }
                        }
                    }
                }
            }
            .onChange(of: controller.lastEntryId) { _, _ in
                ui.suppressSuggestionsUntilRefocus = false
            }
            .onChange(of: vm.quote?.entryId) { _, _ in
                ui.suppressSuggestionsUntilRefocus = false
                if !controller.isAgentActiveRunning {
                    Task { await vm.loadSuggestionsIfNeeded(force: false, isPrefetch: !ui.composerFocused) }
                }
            }
            .onChange(of: vm.composerText) { _, next in
                if ui.dismissedMatchDraft != nil && next != ui.dismissedMatchDraft {
                    ui.dismissedMatchDraft = nil
                }
            }
            .onChange(of: ui.editingEntryId) { _, nextId in
                vm.isEditingMessage = (nextId != nil)
            }
    }
}

private struct ChatPrimaryPresentationsHostView: View {
    let controller: ChatScreenController
    @Bindable var presentations: ChatPresentationState

    var body: some View {
        let vm = controller.vm
        let session = controller.session
        Color.clear
            .photosPicker(
                isPresented: $presentations.showPhotosPicker,
                selection: $presentations.selectedPhotoItems,
                maxSelectionCount: 6,
                matching: .any(of: [.images, .videos])
            )
            .onChange(of: presentations.selectedPhotoItems) { _, items in
                controller.handleSelectedPhotoItems(items)
            }
            .fileImporter(
                isPresented: $presentations.showFileImporter,
                allowedContentTypes: [.item],
                allowsMultipleSelection: true
            ) { result in
                controller.handleFileImporterResult(result)
            }
            .sheet(item: $presentations.exchangePeerAgentId) { peer in
                AgentExchangeSheet(
                    agentId: controller.agentId,
                    peerAgentId: peer.id,
                    session: session,
                    onOpenPeerChat: { targetId in
                        presentations.exchangePeerAgentId = nil
                        session.activeChatAgentId = targetId
                    }
                )
            }
            .sheet(item: $presentations.tappedCanvasRef) { canvasRef in
                CanvasInteractiveSheet(
                    title: canvasRef.title,
                    initialHTML: canvasRef.inlineHTML,
                    ref: canvasRef,
                    http: session.http
                )
            }
            .sheet(item: $presentations.previewQueuedAttachment) { att in
                QueuedAttachmentPreviewSheet(att: att)
            }
            .sheet(isPresented: $presentations.showContextSheet) {
                ContextInspectorSheet(agentId: controller.agentId, session: session)
            }
            .sheet(item: $presentations.activeVoiceReceipt) { receipt in
                VoiceCallTranscriptSheet(
                    agentId: controller.agentId,
                    agentName: controller.agent?.name ?? controller.agentId,
                    receipt: receipt,
                    session: session,
                    voiceId: vm.voiceCall.selectedVoiceId,
                    speed: vm.voiceCall.selectedSpeed
                )
                .presentationDetents([.medium, .large])
                .presentationCornerRadius(RokBotRadius.sheet)
            }
            .fullScreenCover(isPresented: $presentations.showCameraPicker) {
                CameraCapturePicker(
                    onPicked: { img in
                        presentations.showCameraPicker = false
                        if let jpeg = img.jpegData(compressionQuality: 0.88) {
                            let name = "camera-\(UUID().uuidString.prefix(6)).jpg"
                            vm.addAttachment(data: jpeg, filename: name, mimeType: "image/jpeg")
                        }
                    },
                    onCancel: {
                        presentations.showCameraPicker = false
                    }
                )
                .ignoresSafeArea()
            }
    }
}

private struct ChatSecondaryPresentationsHostView: View {
    let controller: ChatScreenController
    @Bindable var presentations: ChatPresentationState

    var body: some View {
        let vm = controller.vm
        let session = controller.session
        Color.clear
            .fullScreenCover(item: $presentations.vncPayload) { payload in
                VNCWebViewSheet(
                    title: controller.agent?.name ?? L10n.t("Bot 电脑", "Bot computer"),
                    payload: payload,
                    http: session.http,
                    availableBots: session.home.agents.filter { !$0.isGroup && !$0.isHiddenFromSidebar },
                    onHandBack: { targetAgentId in
                        Task {
                            try? await session.http.handBackForeverBox(id: targetAgentId)
                            session.showToast(L10n.t("已交还控制权", "Control handed back"))
                        }
                    }
                )
            }
            .sheet(isPresented: Binding(get: { presentations.selectTextContent != nil }, set: { if !$0 { presentations.selectTextContent = nil } })) {
                if let txt = presentations.selectTextContent {
                    SelectMessageTextSheet(text: txt)
                }
            }
            .sheet(item: $presentations.fullScreenReaderEntry) { readerEntry in
                FullScreenMessageReaderSheet(
                    entry: readerEntry,
                    knownBots: session.home.agents.filter { !$0.isHiddenFromSidebar },
                    onTapBot: { bot in
                        presentations.fullScreenReaderEntry = nil
                        session.activeChatAgentId = bot.id
                    },
                    onOpenDeepLink: { url in
                        presentations.fullScreenReaderEntry = nil
                        session.handleMarkdownDeepLink(url)
                    },
                    onReadAloud: {
                        Task { await vm.readAloud(readerEntry.content ?? "") }
                    }
                )
            }
            .sheet(item: $presentations.activeApprovalDetail) { apr in
                ApprovalDetailSheet(approval: apr)
                    .presentationDetents([.medium, .large])
                    .presentationCornerRadius(RokBotRadius.sheet)
            }
            .sheet(isPresented: $presentations.showMultiSelectForwardSheet) {
                MultiSelectForwardTargetSheet(
                    agents: session.home.agents.filter { !$0.isHiddenFromSidebar && $0.id != controller.agentId },
                    globalStyle: session.globalAvatarStyle,
                    http: session.http,
                    memberAvatars: { session.home.memberAvatars(for: $0) }
                ) { target in
                    presentations.showMultiSelectForwardSheet = false
                    Task {
                        await vm.forwardSelectedMessages(to: target)
                        RokBotHaptics.confirm()
                    }
                }
                .presentationDetents([.medium, .large])
                .presentationCornerRadius(RokBotRadius.sheet)
            }
            .fullScreenCover(item: $presentations.lightboxSession) { lbSession in
                ZoomableLightboxView(
                    items: lbSession.items,
                    initialIndex: lbSession.initialIndex,
                    sourceAgentId: controller.agentId,
                    agents: session.home.agents.filter { !$0.isHiddenFromSidebar },
                    globalStyle: session.globalAvatarStyle,
                    http: session.http,
                    memberAvatars: { session.home.memberAvatars(for: $0) },
                    onSaveStatus: { saved in
                        session.showToast(
                            saved
                                ? L10n.t("已保存到相册", "Saved to Photos")
                                : L10n.t("保存失败，请检查相册权限", "Failed to save to Photos")
                        )
                    },
                    onSaveMessage: { message in
                        session.showToast(message)
                    },
                    onForwardImage: { targetAgent, item, image in
                        Task {
                            await controller.forwardLightboxImage(image: image, item: item, to: targetAgent)
                        }
                    },
                    onSendReply: { item, replyText in
                        presentations.lightboxSession = nil
                        if let targetEntry = vm.entry(withId: item.entryId) {
                            vm.quoteEntry(targetEntry)
                            vm.composerText = replyText
                        } else {
                            vm.composerText = "[\(item.displayName)] \(replyText)"
                        }
                        controller.sendAndScrollToBottom()
                    },
                    onStartVoiceCall: controller.agent?.isGroup != true ? {
                        presentations.lightboxSession = nil
                        session.startVoiceCall(agentId: controller.agentId)
                    } : nil,
                    onDismiss: { presentations.lightboxSession = nil }
                )
                .presentationBackground(.clear)
            }
            .fullScreenCover(item: $presentations.fullscreenVideo) { videoItem in
                FullscreenVideoPlayerView(
                    att: videoItem.att,
                    agentId: videoItem.agentId,
                    http: session.http,
                    initialSpec: nil,
                    onDismiss: { presentations.fullscreenVideo = nil }
                )
                .presentationBackground(.clear)
            }
    }
}

private struct ChatDialogsHostView: View {
    let controller: ChatScreenController
    @Bindable var presentations: ChatPresentationState

    var body: some View {
        let vm = controller.vm
        Color.clear
            .alert(L10n.t("需要麦克风权限", "Microphone Access Required"), isPresented: $presentations.showMicDeniedAlert) {
                Button(L10n.t("打开设置", "Open Settings")) {
                    if let url = URL(string: UIApplication.openSettingsURLString) {
                        UIApplication.shared.open(url)
                    }
                }
                Button(L10n.t("取消", "Cancel"), role: .cancel) {}
            } message: {
                Text(L10n.t("请在 iOS 设置中允许 RokBot 使用麦克风以进行语音输入。", "Please allow microphone access in iOS Settings to use voice dictation."))
            }
            .confirmationDialog(
                presentations.memberQuickMenuAgent?.name ?? "Bot",
                isPresented: Binding(get: { presentations.memberQuickMenuAgent != nil }, set: { if !$0 { presentations.memberQuickMenuAgent = nil } }),
                titleVisibility: .visible
            ) {
                if let member = presentations.memberQuickMenuAgent {
                    Button(L10n.t("@提及 \(member.name)", "@Mention \(member.name)")) {
                        let token = "@\(member.name) "
                        if !vm.composerText.contains(token) {
                            vm.composerText = vm.composerText.isEmpty ? token : "\(vm.composerText) \(token)"
                        }
                        presentations.memberQuickMenuAgent = nil
                        controller.ui.composerFocused = true
                    }
                    Button(L10n.t("打开单聊", "Open 1:1 Chat")) {
                        let id = member.id
                        presentations.memberQuickMenuAgent = nil
                        controller.session.openAgent(id)
                    }
                    Button(L10n.t("查看 Bot 详情", "Bot Details")) {
                        let id = member.id
                        presentations.memberQuickMenuAgent = nil
                        controller.onOpenDetail(id)
                    }
                    Button(L10n.t("取消", "Cancel"), role: .cancel) {
                        presentations.memberQuickMenuAgent = nil
                    }
                }
            }
            .confirmationDialog(
                L10n.t("开始新对话？", "Start fresh conversation?"),
                isPresented: $presentations.showStartFreshConfirm,
                titleVisibility: .visible
            ) {
                Button(L10n.t("开始新对话", "Start fresh"), role: .destructive) {
                    Task { await vm.startFreshConversation() }
                }
                Button(L10n.t("取消", "Cancel"), role: .cancel) {}
            }
            .confirmationDialog(
                L10n.t("删除 \(vm.selectedIds.count) 条消息？仅从本会话记录中移除，Bot 的记忆不受影响。",
                       "Delete \(vm.selectedIds.count) messages? They are removed from this conversation history only."),
                isPresented: $presentations.showDeleteConfirm,
                titleVisibility: .visible
            ) {
                Button(L10n.t("删除", "Delete"), role: .destructive) {
                    Task { await vm.deleteSelectedMessages() }
                }
                Button(L10n.t("取消", "Cancel"), role: .cancel) {}
            }
            .confirmationDialog(
                L10n.t("删除此消息？", "Delete this message?"),
                isPresented: Binding(get: { presentations.singleDeleteCandidate != nil }, set: { if !$0 { presentations.singleDeleteCandidate = nil } }),
                titleVisibility: .visible
            ) {
                Button(L10n.t("删除", "Delete"), role: .destructive) {
                    if let target = presentations.singleDeleteCandidate {
                        presentations.singleDeleteCandidate = nil
                        Task { await controller.deleteSingleMessageWithoutMultiSelect(target) }
                    }
                }
                Button(L10n.t("取消", "Cancel"), role: .cancel) {
                    presentations.singleDeleteCandidate = nil
                }
            } message: {
                if let target = presentations.singleDeleteCandidate {
                    let preview = TranscriptNormaliser.stripMarkdownForPreview(target.content ?? target.attachments.first?.name ?? "")
                    Text(preview.isEmpty
                         ? L10n.t("仅从本会话记录中移除，Bot 的记忆不受影响。", "Removed from this conversation history only.")
                         : "「\(String(preview.prefix(80)))」")
                }
            }
    }
}

// MARK: - Transcript Scroll & Render Item Subviews

private struct ChatTranscriptActivitySlotView: View {
    let controller: ChatScreenController
    let palette: RokBotPalette
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        let vm = controller.vm
        let ui = controller.ui
        let presentations = controller.presentations
        if !vm.isMultiSelectMode && ui.showInTranscriptActivity && !vm.isStreamingAssistantText && !vm.tailUserMessageFailed {
            let isActivityOccluded = scenePhase != .active
                || ui.overlayEntryId != nil
                || presentations.lightboxSession != nil
                || presentations.showTaskProgressCard
                || presentations.showActivityProgressPopover
                || presentations.showContextSheet
                || presentations.fullScreenReaderEntry != nil
                || presentations.exchangePeerAgentId != nil
                || presentations.activeApprovalDetail != nil
                || presentations.activeVoiceReceipt != nil
            ActiveThinkingStatusRow(
                agent: controller.agent,
                agentId: controller.agentId,
                members: controller.agent.map { controller.session.home.memberAvatars(for: $0) } ?? [],
                globalStyle: controller.session.globalAvatarStyle,
                http: controller.session.http,
                livingState: ui.activityLivingState,
                isRunning: controller.isAgentActiveRunning,
                toolName: ui.activityDisplayTool,
                activeProgress: controller.resolvedActiveProgress,
                startedAt: ui.activityStartedAt,
                isOccluded: isActivityOccluded,
                palette: palette,
                onTap: {
                    withAnimation(.spring(response: 0.25, dampingFraction: 0.85)) {
                        presentations.showTaskProgressCard = false
                        presentations.showActivityProgressPopover.toggle()
                    }
                }
            )
            .padding(.top, 10)
            .transition(
                .asymmetric(
                    insertion: .scale(scale: 0.72, anchor: .leading)
                        .combined(with: .opacity)
                        .animation(.spring(response: 0.34, dampingFraction: 0.72)),
                    removal: .opacity.animation(.timingCurve(0.22, 1.0, 0.36, 1.0, duration: 0.26))
                )
            )
            .id("in-transcript-activity")
        }
    }
}

private struct ChatTranscriptTailSpacerView: View {
    let controller: ChatScreenController

    var body: some View {
        Color.clear
            .frame(
                height: ChatTranscriptLayoutRules.computeTranscriptTailHeight(
                    measuredDockHeight: controller.ui.measuredBottomDockHeight,
                    isMultiSelect: controller.vm.isMultiSelectMode,
                    hasFloatingOverlay: controller.hasFloatingComposerOverlay,
                    showActivityIndicator: controller.ui.showInTranscriptActivity
                )
            )
            .id("transcript-tail")
    }
}

private struct ChatTranscriptScrollView: View {
    let controller: ChatScreenController
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        let vm = controller.vm
        let ui = controller.ui
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(spacing: 0) {
                    if !vm.isMultiSelectMode {
                        Color.clear.frame(height: 74)
                    }
                    if !vm.windowReachesBoundary, vm.nextBeforeSeq != nil {
                        HStack {
                            Spacer()
                            if vm.isLoadingOlder {
                                ProgressView()
                            } else if vm.olderLoadError != nil {
                                Button(L10n.t("加载更早记录失败 · 点击重试", "Failed to load older · Tap to retry")) {
                                    Task { await controller.loadOlderPreservingPosition(proxy: proxy) }
                                }
                                .font(.system(size: 13))
                                .foregroundStyle(p.textSecondary)
                            } else {
                                Button(L10n.t("加载更早消息", "Load older")) {
                                    Task { await controller.loadOlderPreservingPosition(proxy: proxy) }
                                }
                                .font(.system(size: 13))
                                .foregroundStyle(p.textSecondary)
                            }
                            Spacer()
                        }
                        .padding(.vertical, 8)
                        .onAppear {
                            if ui.userScrolledSinceOpen && !vm.isLoadingInitial && vm.olderLoadError == nil {
                                Task { await controller.loadOlderPreservingPosition(proxy: proxy) }
                            }
                        }
                    }

                    if vm.isLoadingInitial && vm.visibleEntries.isEmpty {
                        ProgressView()
                            .padding(.top, 60)
                    }

                    let _ = controller.session.home.visibleBotsAppearanceVersion
                    let cachedRender = controller.cachedRenderItems(from: vm.visibleEntries)
                    let renderItems = cachedRender.items
                    let agentSnapshot = controller.agent
                    let knownBots = controller.session.home.cachedVisibleBotsSnapshot()
                    let knownBotsRev = controller.session.home.visibleBotsAppearanceVersion
                    let pendingApprovals = cachedRender.pendingApprovals
                    let queuedDividerId = vm.queuedDividerEntryId
                    let rowInputs = controller.cachedRowInputs(
                        preparedItems: renderItems,
                        agentSnapshot: agentSnapshot,
                        knownBots: knownBots,
                        knownBotsHash: knownBotsRev,
                        pendingApprovalsCount: pendingApprovals.count,
                        queuedDividerId: queuedDividerId
                    )

                    ForEach(rowInputs, id: \.itemId) { rowInput in
                        ChatRenderItemRowView(
                            controller: controller,
                            input: rowInput
                        )
                    }

                    ChatTranscriptActivitySlotView(controller: controller, palette: p)
                    ChatTranscriptTailSpacerView(controller: controller)
                }
                .padding(.horizontal, 14)
                .padding(.top, 10)
                .padding(.bottom, 12)
                .background(
                    ChatTranscriptGestureBridge(
                        coordinator: ui.gestureCoordinator,
                        onScrollDragChanged: { dragging, dy in
                            ui.scrollMetricsBox.isUserDragging = dragging
                            if dragging {
                                ui.scrollMetricsBox.isUserInteracting = true
                            }
                            if dragging && dy > 4 {
                                ui.userScrolledSinceOpen = true
                                ui.isPinnedToBottom = false
                                vm.isReaderPinnedToBottom = false
                            }
                        },
                        onScrollPositionChanged: { isScrolledPast, isSettledAtBottom, isInteracting in
                            ui.scrollMetricsBox.distanceFromBottom = isSettledAtBottom ? 0 : (isScrolledPast ? 260 : 80)
                            ui.scrollMetricsBox.isUserInteracting = isInteracting
                            if isScrolledPast {
                                ui.isPinnedToBottom = false
                                vm.isReaderPinnedToBottom = false
                            } else if isSettledAtBottom {
                                ui.isPinnedToBottom = true
                                vm.isReaderPinnedToBottom = true
                                if ui.userScrolledSinceOpen, let key = controller.currentUnreadAnchorKey {
                                    ui.seenUnreadAnchorKey = key
                                }
                                vm.resetUnreadBelow()
                            }
                            if ui.scrollHUD.showJumpToBottom != isScrolledPast {
                                withAnimation(.easeOut(duration: 0.16)) {
                                    ui.scrollHUD.showJumpToBottom = isScrolledPast
                                }
                            }
                        },
                        onSwipeReplyChanged: { entryId, dampedX in
                            ui.swipeReplyEntryId = entryId
                            ui.swipeReplyOffset = dampedX
                        },
                        onSwipeReplyEnded: { entryId, reached in
                            if reached, let targetEntry = vm.entry(withId: entryId) {
                                vm.quoteEntry(targetEntry)
                                ui.composerFocused = true
                            }
                            withAnimation(.spring(response: 0.28, dampingFraction: 0.78)) {
                                ui.swipeReplyOffset = 0
                                ui.swipeReplyEntryId = nil
                            }
                        },
                        onTimestampPeekChanged: { nextOffset in
                            if nextOffset == 0 {
                                withAnimation(.spring(response: 0.28, dampingFraction: 0.84)) {
                                    ui.timestampPeekOffset = 0
                                }
                            } else {
                                ui.timestampPeekOffset = nextOffset
                            }
                        },
                        onLongPress: { target, frame in
                            ui.rowFrameRegistry.frames[target.entryId] = frame
                            ui.overlaySourceFrame = frame
                            ui.holdOverlayDragPoint = nil
                            ui.liftedHiddenEntryId = nil
                            ui.liftedHiddenTargetKey = target.targetKey
                            withAnimation(.spring(response: 0.36, dampingFraction: 0.82)) {
                                ui.overlayTarget = target
                                ui.overlayEntryId = target.entryId
                            }
                        },
                        onHoldDragChanged: { pt in
                            ui.holdOverlayDragPoint = pt
                        },
                        onHoldDragEnded: {
                            ui.holdOverlayDragPoint = nil
                            ui.holdOverlayEndedNonce += 1
                        }
                    )
                )
            }
            .coordinateSpace(name: "chat-scroll")
            .modifier(ChatBottomScrollAnchorModifier())
            .scrollDismissesKeyboard(.interactively)
            .background(ChatScrollSyncObserverView(controller: controller, proxy: proxy))
        }
    }
}

private struct ChatScrollSyncObserverView: View {
    let controller: ChatScreenController
    let proxy: ScrollViewProxy

    var body: some View {
        let ui = controller.ui
        let vm = controller.vm
        Color.clear
            .onChange(of: ui.overlayEntryId) { _, next in
                ui.gestureCoordinator.isOverlayActive = (next != nil)
            }
            .onChange(of: vm.isMultiSelectMode) { _, next in
                ui.gestureCoordinator.isMultiSelectMode = next
            }
            .onChange(of: ui.isTableDragActive) { _, next in
                ui.gestureCoordinator.isTableDragActive = next
            }
            .onChange(of: ui.isMediaDragActive) { _, next in
                ui.gestureCoordinator.isMediaDragActive = next
            }
            .onChange(of: ui.jumpTargetId) { _, target in
                controller.handleJumpTargetChange(target, proxy: proxy)
            }
            .onChange(of: vm.firstNewEntryId) { _, unreadId in
                if let unreadId,
                   !ui.userScrolledSinceOpen,
                   vm.pendingJumpEntryId == nil,
                   ui.jumpTargetId == nil,
                   ui.autoJumpedUnreadId != unreadId {
                    controller.performUnreadAutoJump(unreadId: unreadId, proxy: proxy)
                }
            }
            .onChange(of: vm.visibleEntries.last?.id) { _, _ in
                if let unreadId = vm.firstNewEntryId,
                   !ui.userScrolledSinceOpen,
                   ui.autoJumpedUnreadId != unreadId,
                   vm.pendingJumpEntryId == nil,
                   ui.jumpTargetId == nil {
                    controller.performUnreadAutoJump(unreadId: unreadId, proxy: proxy)
                } else if ui.isPinnedToBottom && !ui.scrollMetricsBox.isUserDragging && !ui.scrollMetricsBox.isUserInteracting && !vm.isLoadingOlder && !ui.showFindBar && ui.highlightedEntryId == nil {
                    proxy.scrollTo("transcript-tail", anchor: .bottom)
                }
            }
            .onChange(of: vm.bottomStreamingLength) { _, _ in
                if ui.isPinnedToBottom && !ui.scrollMetricsBox.isUserDragging && !ui.scrollMetricsBox.isUserInteracting && !vm.isLoadingOlder && !ui.showFindBar && ui.highlightedEntryId == nil {
                    let nowNs = DispatchTime.now().uptimeNanoseconds
                    if nowNs &- ui.scrollMetricsBox.lastStreamScrollNs >= 150_000_000 {
                        ui.scrollMetricsBox.lastStreamScrollNs = nowNs
                        var tx = Transaction()
                        tx.disablesAnimations = true
                        withTransaction(tx) {
                            proxy.scrollTo("transcript-tail", anchor: .bottom)
                        }
                    }
                }
            }
            .onChange(of: ui.showInTranscriptActivity) { _, visible in
                if !visible {
                    controller.presentations.showActivityProgressPopover = false
                }
                if ui.isPinnedToBottom && !ui.scrollMetricsBox.isUserDragging && !ui.scrollMetricsBox.isUserInteracting && !vm.isLoadingOlder && !ui.showFindBar && ui.highlightedEntryId == nil {
                    proxy.scrollTo("transcript-tail", anchor: .bottom)
                }
            }
            .onChange(of: ui.measuredBottomDockHeight) { _, _ in
                if ui.isPinnedToBottom && !ui.scrollMetricsBox.isUserDragging && !ui.scrollMetricsBox.isUserInteracting && !vm.isLoadingOlder && !ui.showFindBar && ui.highlightedEntryId == nil {
                    proxy.scrollTo("transcript-tail", anchor: .bottom)
                }
            }
            .onChange(of: ui.composerFocused) { _, focused in
                if focused && ui.isPinnedToBottom {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) {
                        proxy.scrollTo("transcript-tail", anchor: .bottom)
                    }
                }
            }
            .onChange(of: ui.forceScrollTrigger) { _, _ in
                ui.isPinnedToBottom = true
                vm.isReaderPinnedToBottom = true
                vm.resetUnreadBelow()
                withAnimation(.easeOut(duration: 0.2)) {
                    proxy.scrollTo("transcript-tail", anchor: .bottom)
                }
            }
    }
}

private final class ChatRenderRowInput {
    let renderItem: TranscriptRenderItem
    let prevEntry: TranscriptEntry?
    let nextEntry: TranscriptEntry?
    let quotedEntry: TranscriptEntry?
    let authorAgent: AgentSummary?
    let agentSnapshot: AgentSummary?
    let showTs: Bool
    let timestampLabel: String?
    let firstInRun: Bool
    let lastInRun: Bool
    let showGroupAuthor: Bool
    let knownBots: [AgentSummary]
    let knownBotsHash: Int
    let pendingApprovalsCount: Int
    let queuedDividerId: String?
    let entryId: String
    let timestampMs: Double
    let hasPrevEntry: Bool
    let itemId: String

    init(
        prepared: PreparedRenderRow<TranscriptRenderItem>,
        agentSnapshot: AgentSummary?,
        knownBots: [AgentSummary],
        knownBotsHash: Int,
        pendingApprovalsCount: Int,
        queuedDividerId: String?
    ) {
        self.renderItem = prepared.item
        self.prevEntry = prepared.prevEntry
        self.nextEntry = prepared.nextEntry
        self.quotedEntry = prepared.quotedEntry
        self.authorAgent = prepared.authorAgent
        self.agentSnapshot = agentSnapshot
        self.showTs = prepared.showTs
        self.timestampLabel = prepared.timestampLabel
        self.firstInRun = prepared.firstInRun
        self.lastInRun = prepared.lastInRun
        self.showGroupAuthor = prepared.showGroupAuthor
        self.knownBots = knownBots
        self.knownBotsHash = knownBotsHash
        self.pendingApprovalsCount = pendingApprovalsCount
        self.queuedDividerId = queuedDividerId
        let rep = prepared.item.representativeEntry
        self.entryId = rep.id
        self.timestampMs = rep.timestampMs
        self.hasPrevEntry = (prepared.prevEntry != nil)
        self.itemId = prepared.item.id
    }
}

private struct ChatRenderItemRowView: View {
    let controller: ChatScreenController
    let input: ChatRenderRowInput
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        let vm = controller.vm
        let ui = controller.ui

        Group {
            if input.showTs, let label = input.timestampLabel {
                Text(label)
                    .font(.system(size: 13.5))
                    .foregroundStyle(p.textMuted)
                    .padding(.top, input.hasPrevEntry ? 22 : 8)
                    .padding(.bottom, 16)
            } else {
                Spacer().frame(height: input.firstInRun ? 20 : 12)
            }

            if vm.firstNewEntryId == input.entryId {
                ChatUnreadDividerView()
                    .id("unread-divider")
                    .padding(.vertical, 8)
                    .onAppear {
                        ui.unreadDividerVisible = true
                        ui.seenUnreadAnchorKey = "\(controller.agentId)::\(input.entryId)"
                    }
                    .onDisappear { ui.unreadDividerVisible = false }
            }

            if input.queuedDividerId == input.entryId {
                ChatQueuedDividerView()
                    .padding(.vertical, 6)
            }

            ChatRenderItemSwitchView(
                controller: controller,
                input: input,
                firstInRun: input.firstInRun,
                lastInRun: input.lastInRun
            )
        }
    }
}

private struct ChatRenderItemSwitchView: View {
    let controller: ChatScreenController
    let input: ChatRenderRowInput
    let firstInRun: Bool
    let lastInRun: Bool

    var body: some View {
        switch input.renderItem {
        case .cuaMedia:
            ChatCuaMediaRowView(controller: controller, input: input)
        case .approvalStack:
            ChatApprovalStackRowView(controller: controller, input: input)
        case .single:
            ChatSingleTranscriptRowView(
                controller: controller,
                input: input,
                firstInRun: firstInRun,
                lastInRun: lastInRun
            )
        }
    }
}

private struct ChatCuaMediaRowView: View {
    let controller: ChatScreenController
    let input: ChatRenderRowInput
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        if case .cuaMedia(_, let cuaEntry, let cuaAtts) = input.renderItem {
            let p = RokBotPalette.forScheme(scheme)
            let ui = controller.ui
            HStack {
                AttachmentBubbleList(
                    attachments: cuaAtts,
                    agentId: controller.agentId,
                    entryId: cuaEntry.id,
                    isUser: false,
                    isMediaOnlyEntry: true,
                    http: controller.session.http,
                    palette: p,
                    gestureCoordinator: ui.gestureCoordinator,
                    liftedHiddenTargetKey: ui.overlayEntryId == cuaEntry.id ? ui.liftedHiddenTargetKey : nil,
                    onMediaDragActive: { active in
                        ui.isMediaDragActive = active
                    },
                    onOpenImage: { att, img in
                        controller.openImageLightbox(entryId: cuaEntry.id, attachment: att, tappedImage: img, cardAttachments: cuaAtts)
                    }
                )
                Spacer(minLength: 36)
            }
            .padding(.leading, (input.agentSnapshot?.isGroup ?? false) ? 36 : 0)
            .id(input.itemId)
        }
    }
}

private struct ChatApprovalStackRowView: View {
    let controller: ChatScreenController
    let input: ChatRenderRowInput
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        if case .approvalStack(_, let stackEntries) = input.renderItem {
            let p = RokBotPalette.forScheme(scheme)
            let vm = controller.vm
            ApprovalStackCard(
                entries: stackEntries,
                resolvingIds: vm.resolvingApprovalIds,
                errorsByEntryId: vm.approvalErrorByEntryId,
                palette: p,
                onResolve: { target, decision in
                    await vm.resolveApproval(target, decision: decision)
                },
                onResolveAll: { decision in
                    await vm.resolveAllApprovals(stackEntries, decision: decision)
                },
                onSubmitSecret: { target, secret in
                    await vm.submitSecret(target, value: secret)
                },
                onExpire: { targetId in
                    withAnimation(.easeOut(duration: 0.26)) {
                        vm.expireApproval(entryId: targetId)
                    }
                },
                onOpenDetail: { apr in
                    controller.presentations.activeApprovalDetail = apr
                }
            )
            .id(stackEntries[0].id)
        }
    }
}

private struct ChatRowHighlightWrapper<Content: View>: View {
    let ui: ChatUIState
    let entryId: String
    let isUserSide: Bool
    let content: Content
    @Environment(\.colorScheme) private var scheme
    @Environment(\.botTint) private var botTint

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        let isHighlighted = (ui.highlightedEntryId == entryId)
        content
            .scaleEffect(isHighlighted ? 1.02 : 1.0, anchor: isUserSide ? .trailing : .leading)
            .animation(.spring(response: 0.28, dampingFraction: 0.65), value: isHighlighted)
            .background(
                RoundedRectangle(cornerRadius: RokBotRadius.bubble, style: .continuous)
                    .fill((botTint.enabled ? botTint.strong : p.textPrimary).opacity(isHighlighted ? (botTint.enabled ? 0.16 : 0.08) : 0))
                    .padding(-4)
            )
            .animation(.easeInOut(duration: 0.24), value: isHighlighted)
    }
}

private struct ChatRowSwipeReplyWrapper<Content: View>: View {
    let ui: ChatUIState
    let entryId: String
    let content: Content
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let swipeX = (ui.swipeReplyEntryId == entryId) ? ui.swipeReplyOffset : 0
        ZStack(alignment: .leading) {
            if swipeX > 2 {
                let p = RokBotPalette.forScheme(scheme)
                let progress = min(1.0, max(0.0, (swipeX - 6.0) / 28.0))
                let reached = swipeX >= 34.0
                Circle()
                    .fill(reached ? p.blueAccent : p.bgSurface2)
                    .frame(width: 28, height: 28)
                    .overlay(
                        Image(systemName: "arrowshape.turn.up.left.fill")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(reached ? Color.white : p.textSecondary)
                    )
                    .scaleEffect(reached ? 1.08 : (0.45 + 0.55 * progress))
                    .opacity(progress)
                    .padding(.leading, 4)
                    .animation(.spring(response: 0.22, dampingFraction: 0.72), value: reached)
            }
            content
                .offset(x: swipeX)
        }
    }
}

private struct ChatRowTimestampPeekWrapper<Content: View>: View {
    let ui: ChatUIState
    let timestampMs: Double
    let content: Content
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let peekOffset = ui.timestampPeekOffset
        ZStack(alignment: .trailing) {
            if peekOffset < -4 {
                let p = RokBotPalette.forScheme(scheme)
                Text(RokBotDateFormatter.exactHourMinute(timestampMs))
                    .font(.system(size: 12))
                    .monospacedDigit()
                    .foregroundStyle(p.textMuted)
                    .padding(.trailing, 4)
            }
            content
                .offset(x: peekOffset)
        }
    }
}

private struct ChatRowLiftOpacityWrapper<Content: View>: View {
    let ui: ChatUIState
    let entryId: String
    let content: Content

    var body: some View {
        content
            .opacity(ui.liftedHiddenEntryId == entryId ? 0 : 1)
    }
}

private struct ChatSingleTranscriptRowView: View {
    let controller: ChatScreenController
    let input: ChatRenderRowInput
    let firstInRun: Bool
    let lastInRun: Bool

    @inline(never)
    private func makeRowPayload() -> TranscriptRowPayload {
        let vm = controller.vm
        let ui = controller.ui
        let entry = input.renderItem.representativeEntry
        let isGroup = input.agentSnapshot?.isGroup ?? false
        let activeMatch = ui.showFindBar ? controller.activeFindMatch : nil

        let matchesOverlayRow = ui.overlayEntryId == entry.id
            || (ui.overlayEntryId.map { entry.mergedEntryIds?.contains($0) == true } ?? false)
        return TranscriptRowPayload(
            entry: entry,
            agent: input.agentSnapshot,
            authorAgent: input.authorAgent,
            quotedEntry: input.quotedEntry,
            knownBots: input.knownBots,
            knownBotsHash: input.knownBotsHash,
            globalStyle: controller.session.globalAvatarStyle,
            isGroup: isGroup,
            isFirstInRun: firstInRun,
            isLastInRun: lastInRun,
            showGroupAuthor: input.showGroupAuthor,
            toolResult: entry.kind == "tool-call" ? entry.toolCallId.flatMap { vm.toolResultsByCallId[$0] } : nil,
            pendingApprovalsCount: input.pendingApprovalsCount,
            isResolvingApproval: entry.kind == "approval" ? vm.resolvingApprovalIds.contains(entry.id) : false,
            approvalError: entry.kind == "approval" ? vm.approvalErrorByEntryId[entry.id] : nil,
            isMultiSelect: vm.isMultiSelectMode,
            isSelected: vm.isMultiSelectMode ? vm.selectedIds.contains(entry.id) : false,
            gestureCoordinator: ui.gestureCoordinator,
            findQuery: ui.showFindBar ? ui.findQuery : "",
            isActiveFindEntry: activeMatch?.entryId == entry.id,
            activeFindOccurrence: activeMatch?.entryId == entry.id ? activeMatch?.occurrenceInEntry ?? 0 : 0,
            animateEntrance: ui.settledTracker.hasSeeded && !ui.settledTracker.ids.contains(entry.id),
            vm: vm,
            http: controller.session.http,
            myReactorId: vm.myReactorId,
            liftedHiddenTargetKey: matchesOverlayRow ? ui.liftedHiddenTargetKey : nil,
            actions: controller.rowActions
        )
    }

    var body: some View {
        let entry = input.renderItem.representativeEntry
        let isUserSide = entry.role == "user" || entry.kind == "user-attachment"
        let rowContent = TranscriptRowView(data: makeRowPayload()).equatable()
        let highlighted = ChatRowHighlightWrapper(
            ui: controller.ui,
            entryId: input.entryId,
            isUserSide: isUserSide,
            content: rowContent
        )
        let swiped = ChatRowSwipeReplyWrapper(
            ui: controller.ui,
            entryId: input.entryId,
            content: highlighted
        )
        let peeked = ChatRowTimestampPeekWrapper(
            ui: controller.ui,
            timestampMs: input.timestampMs,
            content: swiped
        )
        ChatRowLiftOpacityWrapper(
            ui: controller.ui,
            entryId: input.entryId,
            content: peeked
        )
        .id(input.entryId)
    }
}

private struct ChatUnreadDividerView: View {
    @Environment(\.colorScheme) private var scheme
    @Environment(\.botTint) private var botTint

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        let color = botTint.enabled ? botTint.strong : p.blueAccent
        HStack(spacing: 10) {
            Rectangle().fill(color.opacity(0.6)).frame(height: 1)
            Text(L10n.t("新消息", "NEW"))
                .font(.system(size: 11, weight: .bold))
                .foregroundStyle(color)
            Rectangle().fill(color.opacity(0.6)).frame(height: 1)
        }
        .padding(.vertical, 6)
    }
}

private struct ChatQueuedDividerView: View {
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        HStack(spacing: 10) {
            Rectangle().fill(p.warning.opacity(0.45)).frame(height: 1)
            Text(L10n.t("排队中", "QUEUED"))
                .font(.system(size: 10.5, weight: .bold))
                .foregroundStyle(p.warning)
            Rectangle().fill(p.warning.opacity(0.45)).frame(height: 1)
        }
        .padding(.vertical, 4)
    }
}

// MARK: - Top Bar, Jump Pills, Progress Popovers & Message Overlay Hosts

private struct ChatMultiSelectHeaderView: View {
    let controller: ChatScreenController
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        let vm = controller.vm
        HStack(spacing: 12) {
            CircleIconButton(systemName: "xmark", accessibilityLabel: L10n.t("取消多选", "Cancel selection")) {
                vm.exitMultiSelect()
            }
            Text(L10n.t("已选 \(vm.selectedIds.count) 条", "\(vm.selectedIds.count) selected"))
                .font(.system(size: 17, weight: .bold))
                .foregroundStyle(p.textPrimary)
            Spacer()
            Button(L10n.t("全选", "Select all")) {
                vm.selectAllDeletable()
            }
            .font(.system(size: 15, weight: .medium))
            .foregroundStyle(p.blueAccent)

            CircleIconButton(systemName: "trash", accessibilityLabel: L10n.t("删除", "Delete"), tint: p.danger) {
                controller.presentations.showDeleteConfirm = true
            }
            .disabled(vm.selectedIds.isEmpty)
        }
        .padding(.horizontal, RokBotPad.headerHorizontal)
        .padding(.vertical, RokBotPad.headerVertical)
    }
}

private struct ChatJumpToUnreadHostView: View {
    let controller: ChatScreenController
    let palette: RokBotPalette

    var body: some View {
        let ui = controller.ui
        let vm = controller.vm
        ChatJumpToUnreadPill(
            scrollHUD: ui.scrollHUD,
            isPinnedToBottom: ui.isPinnedToBottom,
            anchorVisible: controller.canShowJumpToUnreadAnchor && vm.firstNewEntryId != nil,
            palette: palette
        ) {
            if let targetId = vm.firstNewEntryId {
                ui.seenUnreadAnchorKey = "\(controller.agentId)::\(targetId)"
                ui.isPinnedToBottom = false
                vm.isReaderPinnedToBottom = false
                ui.jumpTargetId = "unread-divider"
                ui.autoJumpedUnreadId = targetId
            }
        }
    }
}

private struct ChatTopBarHostView: View {
    let controller: ChatScreenController
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        let ui = controller.ui
        let vm = controller.vm
        let session = controller.session
        if !vm.isMultiSelectMode {
            VStack(spacing: 0) {
                ChatHeaderBarView(controller: controller, palette: p, scheme: scheme)
                    .padding(.bottom, 12)
                    .background(
                        LinearGradient(
                            gradient: Gradient(stops: [
                                .init(color: p.bgPaper.opacity(0.98), location: 0.0),
                                .init(color: p.bgPaper.opacity(0.92), location: 0.56),
                                .init(color: p.bgPaper.opacity(0.56), location: 0.80),
                                .init(color: p.bgPaper.opacity(0.0), location: 1.0)
                            ]),
                            startPoint: .top,
                            endPoint: .bottom
                        )
                        .ignoresSafeArea(edges: .top)
                        .allowsHitTesting(false)
                    )

                if let nudge = session.activeVoiceCallNudge,
                   !(session.voiceCall.isCallActive && (session.voiceCallAgentId == nudge.agentId || session.voiceCall.activeAgentId == nudge.agentId || (nudge.callId != nil && session.voiceCall.activeCallId == nudge.callId))) {
                    ChatVoiceCallNudgeBannerView(nudge: nudge, session: session, palette: p)
                        .padding(.horizontal, 14)
                        .padding(.top, 4)
                        .transition(.move(edge: .top).combined(with: .opacity))
                }

                if ui.showFindBar {
                    ChatFindBar(
                        query: Binding(get: { ui.findQuery }, set: { ui.findQuery = $0 }),
                        currentIndex: ui.findMatchIndex,
                        totalMatches: controller.findMatches.count,
                        isSearchingOlder: ui.isFindingRemote,
                        onStepPrevious: { controller.stepFind(delta: 1) },
                        onStepNext: { controller.stepFind(delta: -1) },
                        onClose: {
                            ui.showFindBar = false
                            ui.findQuery = ""
                            ui.findMatchIndex = 0
                        }
                    )
                }

                ChatJumpToUnreadHostView(controller: controller, palette: p)
            }
            .zIndex(15)
        }
    }
}

private struct ChatHeaderBarView: View {
    let controller: ChatScreenController
    let palette: RokBotPalette
    private var p: RokBotPalette { palette }
    let scheme: ColorScheme

    var body: some View {
        let controlH: CGFloat = 46
        let agent = controller.agent
        let session = controller.session
        let otherUnread = controller.otherUnreadCount
        HStack(spacing: 8) {
            Button {
                RokBotHaptics.lightClick()
                controller.onBack()
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "chevron.left")
                        .font(.system(size: 22, weight: .semibold))
                        .foregroundStyle(p.textPrimary)
                    if otherUnread > 0 {
                        Text("\(otherUnread)")
                            .font(.system(size: 12.5, weight: .bold).monospacedDigit())
                            .foregroundStyle(p.accentText)
                            .padding(.horizontal, 6)
                            .frame(minWidth: 24, minHeight: 24)
                            .background(p.accent)
                            .clipShape(Capsule())
                    }
                }
                .padding(.horizontal, otherUnread > 0 ? 11 : 0)
                .frame(minWidth: controlH, minHeight: controlH)
                .rokBotGlassPill(in: Capsule(), palette: p, scheme: scheme)
            }
            .buttonStyle(RokBotTactileButtonStyle())
            .accessibilityLabel(L10n.t("返回", "Back"))

            Spacer(minLength: 4)

            HStack(spacing: 8) {
                Button {
                    controller.onOpenDetail(controller.agentId)
                } label: {
                    HStack(spacing: 8) {
                        if let agent {
                            AgentAvatarView(
                                agent: agent,
                                members: session.home.memberAvatars(for: agent),
                                size: 32,
                                showRunningDot: controller.isAgentActiveRunning,
                                globalStyle: session.globalAvatarStyle,
                                http: session.http,
                                livingState: controller.headerBotLivingState
                            )
                        }
                        VStack(alignment: .leading, spacing: 0) {
                            Text(agent?.name ?? controller.agentId)
                                .font(.system(size: 17, weight: .semibold))
                                .foregroundStyle(p.textPrimary)
                                .lineLimit(1)
                            if let agent, agent.isGroup {
                                let count = max(agent.memberIds.count, session.home.groupMembers(for: agent).count)
                                Text(L10n.t("\(count) 位成员", "\(count) members"))
                                    .font(.system(size: 11))
                                    .foregroundStyle(p.textSecondary)
                                    .lineLimit(1)
                            }
                        }
                    }
                    .padding(.leading, 7)
                    .padding(.trailing, 16)
                    .frame(height: controlH)
                    .rokBotGlassPill(in: Capsule(), palette: p, scheme: scheme)
                }
                .buttonStyle(RokBotTactileButtonStyle())

                if controller.shouldShowTaskCapsule {
                    ChatTaskProgressCapsuleButton(controller: controller, palette: p, scheme: scheme)
                        .transition(.scale(scale: 0.92).combined(with: .opacity))
                }
            }

            Spacer(minLength: 4)

            PluginSlotRenderer(
                slot: PluginSlotLocation.chatHeaderActions,
                agentId: controller.agentId,
                session: session,
                compact: true,
                onInsertText: { controller.insertPluginText($0) }
            )

            if session.isVoiceCallPresented && !session.isVoiceCallExpanded {
                ChatHeaderCallTimerPill(session: session)
            } else if agent?.isGroup != true {
                let isCallingThisBot = session.isVoiceCallPresented && session.voiceCallAgentId == controller.agentId
                Button {
                    RokBotHaptics.lightClick()
                    session.startVoiceCall(agentId: controller.agentId)
                } label: {
                    Image(systemName: "phone.fill")
                        .font(.system(size: 21, weight: .medium))
                        .foregroundStyle(isCallingThisBot ? .white : p.textPrimary)
                        .frame(width: controlH, height: controlH)
                        .background {
                            if isCallingThisBot {
                                Circle().fill(Color(rokHex: "#15803D"))
                            }
                        }
                        .rokBotGlassPill(in: Circle(), palette: p, scheme: scheme)
                }
                .buttonStyle(RokBotTactileButtonStyle())
                .frame(minWidth: controlH, minHeight: controlH)
                .accessibilityLabel(L10n.t("语音通话", "Voice call"))
            }
        }
        .padding(.horizontal, RokBotPad.headerHorizontal)
        .padding(.vertical, 8)
    }
}

private struct ChatTaskProgressCapsuleButton: View {
    let controller: ChatScreenController
    let palette: RokBotPalette
    private var p: RokBotPalette { palette }
    let scheme: ColorScheme

    var body: some View {
        let presentations = controller.presentations
        Button {
            RokBotHaptics.tick()
            withAnimation(.spring(response: 0.28, dampingFraction: 0.8)) {
                presentations.showActivityProgressPopover = false
                presentations.showTaskProgressCard.toggle()
            }
        } label: {
            HStack(spacing: 6) {
                if controller.isAgentActiveRunning || controller.hasActiveBackgroundWorkers {
                    ProgressView()
                        .scaleEffect(0.72)
                        .tint(p.textPrimary)
                        .frame(width: 14, height: 14)
                } else {
                    Image(systemName: "checkmark.circle.fill")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(p.success)
                }
                VStack(alignment: .leading, spacing: 0) {
                    Text(controller.resolvedTaskHeadline)
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(p.textPrimary)
                        .lineLimit(1)
                    Text(controller.resolvedTaskSubtitle)
                        .font(.system(size: 10, weight: .medium))
                        .foregroundStyle(p.textSecondary)
                        .lineLimit(1)
                }
                Image(systemName: "chevron.down")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(p.textMuted)
                    .rotationEffect(.degrees(presentations.showTaskProgressCard ? 180 : 0))
            }
            .padding(.horizontal, 10)
            .frame(height: 46)
            .frame(maxWidth: 148)
            .rokBotGlassPill(in: Capsule(), palette: p, scheme: scheme)
        }
        .buttonStyle(RokBotTactileButtonStyle())
        .accessibilityLabel(L10n.t("任务进度", "Task progress"))
    }
}

private struct ChatVoiceCallNudgeBannerView: View {
    let nudge: VoiceCallNudge
    let session: AppSessionViewModel
    let palette: RokBotPalette
    private var p: RokBotPalette { palette }

    var body: some View {
        let targetName = session.home.agent(for: nudge.agentId)?.name ?? nudge.agentId
        let bannerText = (nudge.label?.isEmpty == false)
            ? nudge.label!
            : L10n.t("加入与 \(targetName) 的语音通话", "Join Voice Call with \(targetName)")

        HStack(spacing: 10) {
            Image(systemName: "phone.wave.2.fill")
                .font(.system(size: 13.5, weight: .semibold))
                .foregroundStyle(.white)
                .frame(width: 28, height: 28)
                .background(p.blueAccent)
                .clipShape(Circle())

            VStack(alignment: .leading, spacing: 1) {
                Text(bannerText)
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(p.textPrimary)
                    .lineLimit(1)
                if let reason = nudge.reason, !reason.isEmpty {
                    Text(reason)
                        .font(.system(size: 11))
                        .foregroundStyle(p.textSecondary)
                        .lineLimit(1)
                }
            }

            Spacer(minLength: 4)

            Button {
                RokBotHaptics.confirm()
                withAnimation(.spring(response: 0.32, dampingFraction: 0.82)) {
                    session.joinVoiceCallFromNudge(nudge)
                }
            } label: {
                Text(L10n.t("加入语音通话", "Join Voice Call"))
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 11)
                    .padding(.vertical, 6)
                    .background(p.blueAccent)
                    .clipShape(Capsule())
            }
            .buttonStyle(.plain)

            Button {
                RokBotHaptics.tick()
                withAnimation(.spring(response: 0.28, dampingFraction: 0.84)) {
                    session.dismissVoiceCallNudge()
                }
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(p.textMuted)
                    .frame(width: 24, height: 24)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(L10n.t("忽略提示", "Dismiss"))
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(p.isDark ? Color(rokHex: "#1F1F1F").opacity(0.94) : Color.white.opacity(0.95), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(p.blueAccent.opacity(0.32), lineWidth: 1)
        )
        .shadow(color: Color.black.opacity(0.10), radius: 8, y: 3)
        .animation(.spring(response: 0.34, dampingFraction: 0.82), value: session.activeVoiceCallNudge?.id)
    }
}

private struct ChatJumpToBottomHostView: View {
    let controller: ChatScreenController
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        let vm = controller.vm
        let ui = controller.ui
        ChatJumpToBottomPill(
            scrollHUD: ui.scrollHUD,
            unreadBelowCount: vm.unreadBelowCount,
            isMultiSelectMode: vm.isMultiSelectMode,
            measuredBottomDockHeight: ui.measuredBottomDockHeight,
            hasFloatingComposerOverlay: controller.hasFloatingComposerOverlay,
            palette: p,
            scheme: scheme,
            onJumpUnread: {
                if let firstId = vm.firstArrivalEntryId,
                   vm.visibleEntries.contains(where: { $0.id == firstId }) {
                    ui.jumpTargetId = firstId
                    vm.resetUnreadBelow()
                } else {
                    vm.resetUnreadBelow()
                    ui.forceScrollTrigger += 1
                }
            },
            onJumpBottom: {
                ui.forceScrollTrigger += 1
            }
        )
        .zIndex(14)
    }
}

private struct ChatProgressPopoversHostView: View {
    let controller: ChatScreenController
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        let presentations = controller.presentations
        Group {
            if presentations.showTaskProgressCard && controller.shouldShowTaskCapsule {
                Color.black.opacity(0.001)
                    .ignoresSafeArea()
                    .onTapGesture {
                        withAnimation(.spring(response: 0.25, dampingFraction: 0.85)) {
                            presentations.showTaskProgressCard = false
                        }
                    }
                    .overlay(alignment: .topTrailing) {
                        ChatTaskProgressCardView(controller: controller, palette: p, showControlActions: true)
                            .padding(.top, 60)
                            .padding(.trailing, 14)
                    }
                    .transition(.opacity.combined(with: .move(edge: .top)))
                    .zIndex(20)
            }

            if presentations.showActivityProgressPopover && controller.ui.showInTranscriptActivity {
                ChatActivityProgressOverlayView(controller: controller, palette: p)
                    .zIndex(20)
            }
        }
        .onChange(of: controller.isAgentActiveRunning) { _, running in
            if !running && !controller.hasActiveBackgroundWorkers && !presentations.showActivityProgressPopover {
                presentations.sessionProjection = nil
            }
        }
        .onChange(of: presentations.showActivityProgressPopover) { _, open in
            if !open && !controller.isAgentActiveRunning && !controller.hasActiveBackgroundWorkers {
                presentations.sessionProjection = nil
            }
        }
    }
}

private struct LivePulseBeaconView: View {
    let color: Color
    var coreSize: CGFloat = 6
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var pulsing = false

    var body: some View {
        ZStack {
            if !reduceMotion {
                Circle()
                    .fill(color)
                    .frame(width: coreSize, height: coreSize)
                    .scaleEffect(pulsing ? 2.15 : 1.0)
                    .opacity(pulsing ? 0.0 : 0.45)
                    .animation(
                        .easeOut(duration: 1.4).repeatForever(autoreverses: false),
                        value: pulsing
                    )
            }
            Circle()
                .fill(color)
                .frame(width: coreSize, height: coreSize)
        }
        .frame(width: coreSize * 2, height: coreSize * 2)
        .onAppear {
            if !reduceMotion { pulsing = true }
        }
    }
}

private struct ChatActivityProgressOverlayView: View {
    let controller: ChatScreenController
    let palette: RokBotPalette
    private var p: RokBotPalette { palette }
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var dragOffsetY: CGFloat = 0

    private var scrimDragFactor: Double {
        let progress = min(1.0, max(0.0, Double(dragOffsetY) / 180.0))
        return 1.0 - progress * 0.72
    }

    private var cardDragScale: CGFloat {
        let progress = min(0.04, max(0.0, dragOffsetY / 1600.0))
        return 1.0 - progress
    }

    private func dismissPopover() {
        RokBotHaptics.tick()
        withAnimation(reduceMotion ? .easeOut(duration: 0.12) : .spring(response: 0.22, dampingFraction: 0.86)) {
            dragOffsetY = 0
            controller.presentations.showActivityProgressPopover = false
        }
    }

    var body: some View {
        let presentations = controller.presentations
        ZStack(alignment: .bottom) {
            Color.black
                .opacity((p.isDark ? 0.32 : 0.10) * scrimDragFactor)
                .ignoresSafeArea()
                .onTapGesture { dismissPopover() }
                .transition(.opacity)

            ChatActivityProgressPopoverView(
                controller: controller,
                palette: p,
                onClose: { dismissPopover() }
            )
            .padding(.horizontal, 12)
            .padding(.bottom, controller.ui.measuredBottomDockHeight + 8)
            .offset(y: dragOffsetY)
            .scaleEffect(cardDragScale, anchor: .bottomLeading)
            .gesture(
                DragGesture(minimumDistance: 6, coordinateSpace: .local)
                    .onChanged { value in
                        guard !reduceMotion else { return }
                        let dy = value.translation.height
                        if dy >= 0 {
                            dragOffsetY = dy
                        } else {
                            dragOffsetY = -min(10, sqrt(abs(dy)) * 2.2)
                        }
                    }
                    .onEnded { value in
                        guard !reduceMotion else { return }
                        if value.translation.height > 50 || value.predictedEndTranslation.height > 110 {
                            dismissPopover()
                        } else {
                            withAnimation(.spring(response: 0.26, dampingFraction: 0.74)) {
                                dragOffsetY = 0
                            }
                        }
                    }
            )
            .transition(
                reduceMotion
                    ? .opacity
                    : .asymmetric(
                        insertion: .scale(scale: 0.90, anchor: .bottomLeading)
                            .combined(with: .opacity)
                            .combined(with: .offset(y: 12)),
                        removal: .scale(scale: 0.93, anchor: .bottomLeading)
                            .combined(with: .opacity)
                            .combined(with: .offset(y: 8))
                    )
            )
            .task(id: "\(controller.agentId)-\(presentations.showActivityProgressPopover)") {
                while !Task.isCancelled && presentations.showActivityProgressPopover {
                    if let proj = await controller.session.http.getSessionProjection(agentId: controller.agentId) {
                        presentations.sessionProjection = proj
                        if !controller.isAgentActiveRunning && !controller.hasActiveBackgroundWorkers && !proj.isRunning {
                            break
                        }
                    } else if !controller.isAgentActiveRunning && !controller.hasActiveBackgroundWorkers {
                        break
                    }
                    try? await Task.sleep(nanoseconds: 3_000_000_000)
                }
            }
        }
    }
}

private struct ChatActivityProgressPopoverView: View {
    let controller: ChatScreenController
    let palette: RokBotPalette
    var onClose: () -> Void = {}
    private var p: RokBotPalette { palette }

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1.0)) { context in
            let nowMs = context.date.timeIntervalSince1970 * 1000
            let ap = controller.resolvedActiveProgress
            let proj = controller.presentations.sessionProjection
            let snapshot = ActivityPopoverSnapshot.resolve(
                activeProgress: ap,
                projection: proj,
                isRunning: controller.isAgentActiveRunning,
                nowMs: nowMs,
                fallbackTaskLabel: L10n.t("后台任务", "Background task")
            )
            let hasMainStep = controller.isAgentActiveRunning && (controller.ui.activityDisplayTool != nil || ap?.liveStepIndex != nil)
            let planAwaitingApproval = snapshot.hasPlan && snapshot.planStatus == "awaiting_approval"
            let hasAnySection = hasMainStep || !snapshot.workers.isEmpty || !snapshot.jobs.isEmpty || snapshot.hasPlan || snapshot.hasGoal
            let showBgLabel = hasMainStep || snapshot.hasPlan
            let showBgCount = hasMainStep || snapshot.needsAttention
            let insetWellBg = p.bgSurface2.opacity(p.isDark ? 0.52 : 0.70)
            let badgeBg = snapshot.needsAttention
                ? p.warning.opacity(p.isDark ? 0.22 : 0.14)
                : p.blueAccent.opacity(p.isDark ? 0.20 : 0.11)
            let badgeFg = snapshot.needsAttention ? p.warning : p.blueAccent
            let badgeLabel: String = {
                if planAwaitingApproval { return L10n.t("待确认", "Review") }
                if snapshot.goalStatus == "blocked" { return L10n.t("受阻", "Blocked") }
                if snapshot.activeBgCount > 0 {
                    return L10n.t("\(snapshot.activeBgCount) 个运行中", "\(snapshot.activeBgCount) active")
                }
                return L10n.t("进行中", "Live")
            }()
            let headerElapsed: String? = snapshot.earliestStartedAtMs.flatMap { start in
                nowMs >= start ? ActivityPopoverSnapshot.formatCompactElapsed(seconds: Int((nowMs - start) / 1000)) : nil
            }
            let avatarLivingState: BotLivingState = snapshot.needsAttention ? .waiting : .thinking

            VStack(alignment: .leading, spacing: 8) {
                Capsule()
                    .fill(p.border.opacity(0.75))
                    .frame(width: 28, height: 3)
                    .frame(maxWidth: .infinity)

                // Compact header row
                HStack(spacing: 6) {
                    if let agent = controller.agent {
                        AgentAvatarView(
                            agent: agent,
                            members: controller.session.home.memberAvatars(for: agent),
                            size: 20,
                            showRunningDot: false,
                            globalStyle: controller.session.globalAvatarStyle,
                            http: controller.session.http,
                            livingState: avatarLivingState
                        )
                    } else {
                        RokBotLivingAvatar(
                            style: controller.session.globalAvatarStyle,
                            seed: controller.agentId,
                            name: controller.agentId,
                            shape: "blob",
                            accentHex: nil,
                            size: 20,
                            isActive: true,
                            livingState: avatarLivingState
                        )
                    }
                    Text(L10n.t("任务进展", "Task Progress"))
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(p.textPrimary)
                        .lineLimit(1)
                    Text(badgeLabel)
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(badgeFg)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1.5)
                        .background(badgeBg, in: Capsule())
                    Spacer(minLength: 4)
                    if let headerElapsed {
                        Text(headerElapsed)
                            .font(.system(size: 11, design: .monospaced))
                            .monospacedDigit()
                            .foregroundStyle(p.textMuted)
                    }
                    Button(action: onClose) {
                        Image(systemName: "xmark")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(p.textSecondary)
                            .frame(width: 22, height: 22)
                            .background(p.bgSurface2, in: Circle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(L10n.t("关闭", "Close"))
                }

                // Scrollable compact body
                ScrollView(.vertical, showsIndicators: false) {
                    VStack(alignment: .leading, spacing: 7) {
                        if planAwaitingApproval {
                            ChatActivityPlanGoalView(
                                controller: controller,
                                hasPlan: true,
                                planStatus: snapshot.planStatus,
                                planTitle: snapshot.planTitle,
                                hasGoal: false,
                                goalStatus: nil,
                                goalObjective: nil,
                                goalRound: 0,
                                goalMaxRounds: nil,
                                palette: p
                            )
                        }

                        if hasMainStep {
                            let stepTitle: String = {
                                if let step = TaskDescriptionFormatter.humanizeTaskStep(ap?.currentStep, isChinese: L10n.isChinese), !step.isEmpty {
                                    return step
                                }
                                if let semantic = TaskDescriptionFormatter.resolveSemanticActivityLabel(
                                    toolName: controller.ui.activityDisplayTool ?? ap?.liveStepToolName,
                                    rawStep: ap?.liveStepDetail,
                                    isChinese: L10n.isChinese
                                ) {
                                    return semantic
                                }
                                return L10n.t("执行中", "Running")
                            }()
                            let stepDetail = TaskDescriptionFormatter.humanizeLiveStepDetail(
                                ap?.liveStepDetail,
                                toolName: controller.ui.activityDisplayTool ?? ap?.liveStepToolName,
                                stepTitle: stepTitle,
                                isChinese: L10n.isChinese
                            )
                            VStack(alignment: .leading, spacing: 2) {
                                HStack(spacing: 6) {
                                    LivePulseBeaconView(color: p.blueAccent)
                                    Text(L10n.t("主线程", "Main"))
                                        .font(.system(size: 10.5, weight: .semibold))
                                        .foregroundStyle(p.blueAccent)
                                    Text("·")
                                        .font(.system(size: 10.5))
                                        .foregroundStyle(p.textMuted)
                                    Text(stepTitle)
                                        .font(.system(size: 12.5, weight: .medium))
                                        .foregroundStyle(p.textPrimary)
                                        .lineLimit(1)
                                    Spacer(minLength: 4)
                                    if let started = ap?.liveStepStartedAtMs, started > 0, nowMs >= started {
                                        Text(ActivityPopoverSnapshot.formatCompactElapsed(seconds: Int((nowMs - started) / 1000)))
                                            .font(.system(size: 11, design: .monospaced))
                                            .monospacedDigit()
                                            .foregroundStyle(p.textMuted)
                                    }
                                }
                                if let detail = stepDetail, !detail.isEmpty {
                                    Text(detail)
                                        .font(.system(size: 11))
                                        .foregroundStyle(p.textSecondary)
                                        .lineLimit(1)
                                        .padding(.leading, 18)
                                }
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 8)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(insetWellBg, in: RoundedRectangle(cornerRadius: 13, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: 13, style: .continuous).stroke(p.borderSubtle, lineWidth: 0.6))
                        }

                        if !snapshot.workers.isEmpty || !snapshot.jobs.isEmpty {
                            VStack(alignment: .leading, spacing: 4) {
                                if showBgLabel {
                                    HStack {
                                        Text(L10n.t("后台任务", "Background Tasks"))
                                            .font(.system(size: 10.5, weight: .semibold))
                                            .foregroundStyle(p.textMuted)
                                        Spacer(minLength: 4)
                                        if showBgCount {
                                            Text(L10n.t("\(snapshot.activeBgCount) 个运行中", "\(snapshot.activeBgCount) running"))
                                                .font(.system(size: 10, design: .monospaced))
                                                .monospacedDigit()
                                                .foregroundStyle(p.textMuted)
                                        }
                                    }
                                    .padding(.horizontal, 2)
                                }

                                // Single unified grouped list container
                                VStack(spacing: 0) {
                                    ForEach(Array(snapshot.workers.enumerated()), id: \.element.id) { idx, worker in
                                        let isAcp = worker.kind.lowercased() == "acp"
                                        let dotColor: Color = isAcp ? p.semanticPurple : p.blueAccent
                                        let elapsedText: String? = worker.startedAtMs.flatMap {
                                            $0 > 0 && nowMs >= $0 ? ActivityPopoverSnapshot.formatCompactElapsed(seconds: Int((nowMs - $0) / 1000)) : nil
                                        }
                                        let safeWorkerTitle = TaskDescriptionFormatter.looksLikeCommandOrCode(worker.title)
                                            ? (TaskDescriptionFormatter.humanizeTaskStep(worker.title, isChinese: L10n.isChinese) ?? L10n.t("后台任务", "Background task"))
                                            : worker.title
                                        let metaLine: String = {
                                            var parts: [String] = []
                                            if let rawAct = worker.activity,
                                               let act = TaskDescriptionFormatter.humanizeTaskStep(rawAct, isChinese: L10n.isChinese),
                                               !act.isEmpty,
                                               act.lowercased() != safeWorkerTitle.lowercased() {
                                                parts.append(act)
                                            }
                                            if let model = worker.model, !model.isEmpty {
                                                parts.append(model)
                                            }
                                            if let steps = worker.steps, steps > 0 {
                                                parts.append(L10n.t("\(steps) 步", "\(steps) steps"))
                                            }
                                            return parts.joined(separator: " · ")
                                        }()
                                        if idx > 0 {
                                            Rectangle()
                                                .fill(p.borderSubtle)
                                                .frame(height: 0.5)
                                                .padding(.leading, 28)
                                                .padding(.trailing, 10)
                                        }
                                        VStack(alignment: .leading, spacing: 2) {
                                            HStack(spacing: 6) {
                                                LivePulseBeaconView(color: dotColor)
                                                Text(safeWorkerTitle)
                                                    .font(.system(size: 12.5, weight: .medium))
                                                    .foregroundStyle(p.textPrimary)
                                                    .lineLimit(1)
                                                if isAcp {
                                                    Text("ACP")
                                                        .font(.system(size: 9.5, weight: .semibold))
                                                        .foregroundStyle(p.semanticPurple)
                                                        .padding(.horizontal, 4.5)
                                                        .padding(.vertical, 1)
                                                        .background(p.semanticPurple.opacity(p.isDark ? 0.22 : 0.12), in: RoundedRectangle(cornerRadius: 4, style: .continuous))
                                                }
                                                Spacer(minLength: 4)
                                                if let elapsedText {
                                                    Text(elapsedText)
                                                        .font(.system(size: 11, design: .monospaced))
                                                        .monospacedDigit()
                                                        .foregroundStyle(p.textMuted)
                                                }
                                            }
                                            if !metaLine.isEmpty {
                                                Text(metaLine)
                                                    .font(.system(size: 11))
                                                    .foregroundStyle(p.textSecondary)
                                                    .lineLimit(1)
                                                    .truncationMode(.tail)
                                                    .padding(.leading, 18)
                                            }
                                        }
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 7.5)
                                    }

                                    ForEach(Array(snapshot.jobs.enumerated()), id: \.element.id) { idx, job in
                                        let jobElapsed: String? = job.startedAtMs.flatMap {
                                            $0 > 0 && nowMs >= $0 ? ActivityPopoverSnapshot.formatCompactElapsed(seconds: Int((nowMs - $0) / 1000)) : nil
                                        }
                                        let jobTitle = TaskDescriptionFormatter.humanizeTaskStep(job.label ?? job.command, isChinese: L10n.isChinese)
                                            ?? L10n.t("正在后台执行命令", "Running background command")
                                        let jobWaiting = job.waitingFor.flatMap { $0.isEmpty ? nil : $0 }
                                            ?? TaskDescriptionFormatter.humanizeLiveStepDetail(
                                                job.command,
                                                toolName: "box_exec",
                                                stepTitle: jobTitle,
                                                isChinese: L10n.isChinese
                                            )
                                        if idx > 0 || !snapshot.workers.isEmpty {
                                            Rectangle()
                                                .fill(p.borderSubtle)
                                                .frame(height: 0.5)
                                                .padding(.leading, 28)
                                                .padding(.trailing, 10)
                                        }
                                        VStack(alignment: .leading, spacing: 2) {
                                            HStack(spacing: 6) {
                                                LivePulseBeaconView(color: p.blueAccent)
                                                Image(systemName: "terminal")
                                                    .font(.system(size: 10.5))
                                                    .foregroundStyle(p.textMuted)
                                                Text(jobTitle)
                                                    .font(.system(size: 12, weight: .medium))
                                                    .foregroundStyle(p.textPrimary)
                                                    .lineLimit(1)
                                                Spacer(minLength: 4)
                                                if let jobElapsed {
                                                    Text(jobElapsed)
                                                        .font(.system(size: 11, design: .monospaced))
                                                        .monospacedDigit()
                                                        .foregroundStyle(p.textMuted)
                                                }
                                            }
                                            if let jobWaiting, !jobWaiting.isEmpty, jobWaiting != jobTitle {
                                                Text(jobWaiting)
                                                    .font(.system(size: 11))
                                                    .foregroundStyle(p.textSecondary)
                                                    .lineLimit(1)
                                                    .padding(.leading, 18)
                                            }
                                        }
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 7.5)
                                    }
                                }
                                .background(insetWellBg, in: RoundedRectangle(cornerRadius: 13, style: .continuous))
                                .overlay(RoundedRectangle(cornerRadius: 13, style: .continuous).stroke(p.borderSubtle, lineWidth: 0.6))
                            }
                        }

                        if (snapshot.hasPlan && !planAwaitingApproval) || snapshot.hasGoal {
                            ChatActivityPlanGoalView(
                                controller: controller,
                                hasPlan: snapshot.hasPlan && !planAwaitingApproval,
                                planStatus: snapshot.planStatus,
                                planTitle: snapshot.planTitle,
                                hasGoal: snapshot.hasGoal,
                                goalStatus: snapshot.goalStatus,
                                goalObjective: snapshot.goalObjective,
                                goalRound: snapshot.goalRound,
                                goalMaxRounds: snapshot.goalMaxRounds,
                                palette: p
                            )
                        }

                        if !hasAnySection {
                            HStack(spacing: 6) {
                                LivePulseBeaconView(color: p.blueAccent)
                                Text(
                                    TaskDescriptionFormatter.humanizeTaskStep(ap?.currentStep ?? ap?.title, isChinese: L10n.isChinese)
                                        ?? L10n.t("正在思考并组织回复…", "Working on it…")
                                )
                                    .font(.system(size: 12))
                                    .foregroundStyle(p.textSecondary)
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 8)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(insetWellBg, in: RoundedRectangle(cornerRadius: 13, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: 13, style: .continuous).stroke(p.borderSubtle, lineWidth: 0.6))
                        }
                    }
                }
                .frame(maxHeight: 420)
                .fixedSize(horizontal: false, vertical: true)

                if snapshot.touchedFilesCount > 0 || snapshot.freshVerificationPassed != nil {
                    Rectangle().fill(p.borderSubtle).frame(height: 0.5)
                    HStack(spacing: 6) {
                        if snapshot.touchedFilesCount > 0 {
                            Text(L10n.t("\(snapshot.touchedFilesCount) 个改动文件", "\(snapshot.touchedFilesCount) file(s)"))
                                .font(.system(size: 11))
                                .foregroundStyle(p.textMuted)
                        }
                        if snapshot.touchedFilesCount > 0 && snapshot.freshVerificationPassed != nil {
                            Text("·")
                                .font(.system(size: 11))
                                .foregroundStyle(p.textMuted)
                        }
                        if let passed = snapshot.freshVerificationPassed {
                            Text(passed ? L10n.t("✓ 验证通过", "✓ Verified") : L10n.t("✕ 验证失败", "✕ Check failed"))
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(passed ? p.success : p.danger)
                        }
                    }
                    .padding(.horizontal, 2)
                }
            }
            .padding(.horizontal, 12)
            .padding(.top, 6)
            .padding(.bottom, 10)
            .frame(maxWidth: 420)
            .background(p.bgCard)
            .clipShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 20, style: .continuous)
                    .stroke(p.isDark ? p.hairlineStrong : p.hairlineRing, lineWidth: 0.8)
            )
            .shadow(color: Color.black.opacity(p.isDark ? 0.38 : 0.11), radius: 20, y: 6)
            .animation(.spring(response: 0.28, dampingFraction: 0.84), value: snapshot.activeBgCount)
            .animation(.spring(response: 0.28, dampingFraction: 0.84), value: snapshot.hasPlan)
            .animation(.spring(response: 0.28, dampingFraction: 0.84), value: snapshot.hasGoal)
        }
    }
}

private struct ChatActivityPlanGoalView: View {
    let controller: ChatScreenController
    let hasPlan: Bool
    let planStatus: String?
    let planTitle: String?
    let hasGoal: Bool
    let goalStatus: String?
    let goalObjective: String?
    let goalRound: Int
    let goalMaxRounds: Int?
    let palette: RokBotPalette
    private var p: RokBotPalette { palette }

    var body: some View {
        let presentations = controller.presentations
        let insetWellBg = p.bgSurface2.opacity(p.isDark ? 0.52 : 0.70)
        VStack(alignment: .leading, spacing: 7) {
            if hasPlan {
                let isAwaiting = planStatus == "awaiting_approval"
                HStack(spacing: 6) {
                    if isAwaiting {
                        LivePulseBeaconView(color: p.warning)
                    }
                    Text(planTitle ?? L10n.t("执行计划", "Plan"))
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(p.textPrimary)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    if isAwaiting {
                        Button {
                            RokBotHaptics.tick()
                            Task {
                                presentations.activityActionBusy = "plan-approve"
                                _ = await controller.session.http.resolvePlanMode(agentId: controller.agentId, decision: "approve")
                                if let proj = await controller.session.http.getSessionProjection(agentId: controller.agentId) {
                                    presentations.sessionProjection = proj
                                }
                                presentations.activityActionBusy = nil
                            }
                        } label: {
                            Text(L10n.t("批准", "Approve"))
                                .font(.system(size: 10.5, weight: .semibold))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 9)
                                .padding(.vertical, 3)
                                .background(p.blueAccent, in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .disabled(presentations.activityActionBusy == "plan-approve")

                        Button {
                            RokBotHaptics.tick()
                            Task {
                                presentations.activityActionBusy = "plan-reject"
                                _ = await controller.session.http.resolvePlanMode(agentId: controller.agentId, decision: "reject")
                                if let proj = await controller.session.http.getSessionProjection(agentId: controller.agentId) {
                                    presentations.sessionProjection = proj
                                }
                                presentations.activityActionBusy = nil
                            }
                        } label: {
                            Text(L10n.t("驳回", "Reject"))
                                .font(.system(size: 10.5, weight: .medium))
                                .foregroundStyle(p.textSecondary)
                                .padding(.horizontal, 9)
                                .padding(.vertical, 3)
                                .background(p.bgCard, in: Capsule())
                                .overlay(Capsule().stroke(p.borderSubtle, lineWidth: 0.6))
                        }
                        .buttonStyle(.plain)
                        .disabled(presentations.activityActionBusy == "plan-reject")
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .background(isAwaiting ? p.warning.opacity(p.isDark ? 0.16 : 0.10) : insetWellBg, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .stroke(isAwaiting ? p.warning.opacity(0.28) : p.borderSubtle, lineWidth: 0.6)
                )
            }

            if hasGoal {
                let isGoalActive = goalStatus == "active"
                let action = isGoalActive ? "pause" : "resume"
                let hasRatio = (goalMaxRounds ?? 0) > 0
                let ratio = hasRatio ? min(1.0, max(0.0, Double(goalRound) / Double(goalMaxRounds!))) : nil
                VStack(alignment: .leading, spacing: 5) {
                    HStack(spacing: 6) {
                        Image(systemName: "flag.fill")
                            .font(.system(size: 10.5))
                            .foregroundStyle(p.blueAccent)
                        Text(goalMaxRounds.map { $0 > 0 ? "\(goalObjective ?? L10n.t("长期目标", "Goal"))  \(goalRound)/\($0)" : (goalObjective ?? L10n.t("长期目标", "Goal")) } ?? (goalObjective ?? L10n.t("长期目标", "Goal")))
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(p.textPrimary)
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        Button {
                            RokBotHaptics.tick()
                            Task {
                                presentations.activityActionBusy = "goal-\(action)"
                                _ = await controller.session.http.controlAgentGoal(agentId: controller.agentId, action: action)
                                if let proj = await controller.session.http.getSessionProjection(agentId: controller.agentId) {
                                    presentations.sessionProjection = proj
                                }
                                presentations.activityActionBusy = nil
                            }
                        } label: {
                            Text(isGoalActive ? L10n.t("暂停", "Pause") : L10n.t("恢复", "Resume"))
                                .font(.system(size: 10.5, weight: .medium))
                                .foregroundStyle(isGoalActive ? p.textPrimary : p.blueAccent)
                                .padding(.horizontal, 9)
                                .padding(.vertical, 3)
                                .background(isGoalActive ? p.bgCard : p.blueAccent.opacity(0.14), in: Capsule())
                                .overlay(
                                    Capsule()
                                        .stroke(isGoalActive ? p.borderSubtle : Color.clear, lineWidth: 0.6)
                                )
                        }
                        .buttonStyle(.plain)
                        .disabled(presentations.activityActionBusy == "goal-\(action)")
                    }
                    if let ratio {
                        GeometryReader { geo in
                            ZStack(alignment: .leading) {
                                Capsule().fill(p.bgCard)
                                Capsule().fill(p.blueAccent).frame(width: geo.size.width * ratio)
                            }
                        }
                        .frame(height: 2.5)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .background(insetWellBg, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(p.borderSubtle, lineWidth: 0.6))
            }
        }
    }
}

private struct ChatTaskProgressCardView: View {
    let controller: ChatScreenController
    let palette: RokBotPalette
    private var p: RokBotPalette { palette }
    let showControlActions: Bool
    @Environment(\.botTint) private var botTint

    var body: some View {
        let progress = controller.resolvedActiveProgress
        let hasBg = controller.hasActiveBackgroundWorkers
        let isRunning = controller.isAgentActiveRunning
        let isEffectivelyActive = isRunning || hasBg
        let hasOpenRatio = (progress?.total ?? 0) > 0 && (!hasBg || (progress?.done ?? 0) < (progress?.total ?? 0))
        let fraction: Double? = (hasBg && !hasOpenRatio) ? nil : progress?.progressFraction
        let steps = progress?.steps ?? []
        let previewWorkers = progress?.workersPreview ?? []

        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                if isEffectivelyActive {
                    ProgressView()
                        .scaleEffect(0.75)
                        .tint(p.textPrimary)
                } else {
                    Image(systemName: "checkmark.circle.fill")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(p.success)
                }
                Text(showControlActions ? (progress?.cardTitle ?? controller.resolvedTaskHeadline) : controller.resolvedTaskHeadline)
                    .font(.system(size: 14, weight: .bold))
                    .foregroundStyle(p.textPrimary)
                    .lineLimit(2)
                Spacer(minLength: 4)
                Button {
                    withAnimation(.spring(response: 0.25, dampingFraction: 0.85)) {
                        if showControlActions {
                            controller.presentations.showTaskProgressCard = false
                        } else {
                            controller.presentations.showActivityProgressPopover = false
                        }
                    }
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(p.textSecondary)
                        .frame(width: 26, height: 26)
                        .background(p.bgSurface2)
                        .clipShape(Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(L10n.t("关闭", "Close"))
            }

            if let fraction {
                GeometryReader { geo in
                    ZStack(alignment: .leading) {
                        Capsule().fill(p.bgSurface2)
                        Capsule()
                            .fill(botTint.enabled ? botTint.strong : p.accent)
                            .frame(width: max(6, geo.size.width * fraction))
                    }
                }
                .frame(height: 3)
            } else {
                Capsule()
                    .fill(p.borderSubtle)
                    .frame(height: 1)
            }

            if !steps.isEmpty {
                VStack(spacing: 6) {
                    ForEach(steps.prefix(6)) { step in
                        HStack(alignment: .top, spacing: 8) {
                            Group {
                                if step.isDone {
                                    Image(systemName: "checkmark.circle.fill")
                                        .foregroundStyle(p.textPrimary)
                                } else if step.isActive {
                                    ProgressView()
                                        .scaleEffect(0.62)
                                        .tint(p.blueAccent)
                                } else if step.isFailed {
                                    Image(systemName: "xmark.circle.fill")
                                        .foregroundStyle(p.danger)
                                } else {
                                    Image(systemName: "circle.dashed")
                                        .foregroundStyle(p.textMuted)
                                }
                            }
                            .font(.system(size: 14))
                            .frame(width: 18, height: 18)

                            VStack(alignment: .leading, spacing: 2) {
                                Text(step.title)
                                    .font(.system(size: 13, weight: .medium))
                                    .foregroundStyle(p.textPrimary)
                                    .lineLimit(2)
                                if let detail = step.detail, !detail.isEmpty {
                                    Text(detail)
                                        .font(.system(size: 11))
                                        .foregroundStyle(p.textSecondary)
                                        .lineLimit(1)
                                }
                            }
                            Spacer(minLength: 0)
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)
                        .background(p.bgSurface2)
                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                    }
                }
            } else if !previewWorkers.isEmpty {
                VStack(spacing: 6) {
                    ForEach(previewWorkers.prefix(3)) { worker in
                        let wTitle = worker.activity.flatMap({ $0.isEmpty ? nil : $0 })
                            ?? worker.title.flatMap({ $0.isEmpty ? nil : $0 })
                            ?? L10n.t("后台执行中", "Running in background")
                        HStack(alignment: .top, spacing: 8) {
                            Circle()
                                .fill(p.textPrimary)
                                .frame(width: 6, height: 6)
                                .padding(.top, 5)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(wTitle)
                                    .font(.system(size: 12.5, weight: .medium))
                                    .foregroundStyle(p.textPrimary)
                                    .lineLimit(2)
                                if let wSteps = worker.steps, wSteps > 0 {
                                    Text(L10n.t("第 \(wSteps) 步", "Step \(wSteps)"))
                                        .font(.system(size: 11))
                                        .foregroundStyle(p.textSecondary)
                                }
                            }
                            Spacer(minLength: 0)
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)
                        .background(p.bgSurface2)
                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                    }
                }
            } else {
                HStack(spacing: 8) {
                    MiniProgressOrb(size: 16)
                    Text(progress?.summary ?? controller.vm.taskProgressText ?? L10n.t("正在处理当前请求并推进子步骤…", "Executing active run steps…"))
                        .font(.system(size: 12.5))
                        .foregroundStyle(p.textSecondary)
                        .lineLimit(3)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(p.bgSurface2)
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            }

            HStack(spacing: 10) {
                if showControlActions, let agent = controller.agent {
                    Button {
                        RokBotHaptics.tick()
                        Task { try? await controller.session.home.toggleNotifications(agent) }
                    } label: {
                        Image(systemName: agent.notifyOnUpdatesEnabled ? "bell.fill" : "bell")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(agent.notifyOnUpdatesEnabled ? p.accentText : p.textPrimary)
                            .frame(width: 30, height: 30)
                            .background(agent.notifyOnUpdatesEnabled ? p.accent : p.bgSurface2)
                            .clipShape(Circle())
                    }
                    .buttonStyle(.plain)
                }

                if showControlActions, isRunning, controller.resolvedActiveProgress?.liveStepIndex != nil {
                    Button {
                        RokBotHaptics.tick()
                        Task { await controller.vm.skipActiveStep() }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "forward.end.fill").font(.system(size: 10))
                            Text(L10n.t("跳过此步", "Skip")).font(.system(size: 12, weight: .semibold))
                        }
                        .foregroundStyle(p.textPrimary)
                        .padding(.horizontal, 10)
                        .frame(height: 30)
                        .background(p.bgSurface2)
                        .clipShape(Capsule())
                    }
                    .buttonStyle(.plain)
                }

                if showControlActions, isRunning {
                    Button {
                        RokBotHaptics.heavyClick()
                        controller.presentations.showTaskProgressCard = false
                        Task { await controller.vm.stopRun() }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "stop.fill").font(.system(size: 10))
                            Text(L10n.t("停止", "Stop")).font(.system(size: 12, weight: .semibold))
                        }
                        .foregroundStyle(p.danger)
                        .padding(.horizontal, 10)
                        .frame(height: 30)
                        .background(p.danger.opacity(0.12))
                        .clipShape(Capsule())
                    }
                    .buttonStyle(.plain)
                }

                Spacer()

                if let fraction {
                    Text("\(Int(round(fraction * 100)))%")
                        .font(.system(size: 12, weight: .semibold, design: .monospaced))
                        .foregroundStyle(p.textSecondary)
                } else if isEffectivelyActive {
                    Text(L10n.t("进行中", "Running"))
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(p.textSecondary)
                }
            }
        }
        .padding(14)
        .frame(width: 296)
        .background(p.bgCard)
        .clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).stroke(p.border, lineWidth: 1))
        .shadow(color: p.shadowAmbient.opacity(1.6), radius: 14, y: 6)
    }
}

private struct ChatMessageOverlayHostView: View {
    let controller: ChatScreenController
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let vm = controller.vm
        let ui = controller.ui
        let presentations = controller.presentations
        let session = controller.session
        if let overlayTarget = ui.overlayTarget ?? ui.overlayEntryId.map({ ChatLongPressTarget.text(entryId: $0) }),
           let entry = vm.entry(withId: overlayTarget.entryId) {
            let text = entry.content?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let deletable = TranscriptNormaliser.isDeletable(entry)
            let isUser = entry.role == "user" || entry.kind == "user-attachment"
            let failed = entry.localSendStatus == .failed
            let pending = entry.localSendStatus == .sending
            let speakerAgent = entry.author.flatMap { session.home.agent(for: $0.id) }
                ?? entry.senderName.flatMap { name in session.home.agents.first { $0.name == name } }
            let isGroup = controller.agent?.isGroup ?? false
            let quotedEntry = entry.replyTo.flatMap { vm.entry(withId: $0) }
            let knownBots = session.home.agents.filter { !$0.isHiddenFromSidebar }

            let dismissOverlay = {
                ui.holdOverlayDragPoint = nil
                ui.overlayTarget = nil
                ui.overlayEntryId = nil
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) {
                    if ui.overlayEntryId == nil && ui.overlayTarget == nil {
                        ui.liftedHiddenEntryId = nil
                        ui.liftedHiddenTargetKey = nil
                    }
                }
            }

            if case .media(_, let mediaAtt, let isMediaOnly) = overlayTarget {
                let isVideo = attachmentKindResolved(mediaAtt) == "video"
                let mediaLabel = mediaAtt.name
                let mediaQuotePrefix = isVideo ? L10n.t("[视频]", "[Video]") : L10n.t("[图片]", "[Image]")

                MessageActionOverlay(
                    entry: entry,
                    myReactorId: vm.myReactorId,
                    actions: MessageOverlayActions(
                        canViewImage: !isVideo,
                        canPlayVideo: isVideo,
                        canCopyImage: !isVideo,
                        canSaveMedia: true,
                        canShareMedia: true,
                        canReply: deletable && !failed && !pending,
                        canMarkUnread: false,
                        canBranchThread: false,
                        canCopy: false,
                        canSelectText: false,
                        canOpenFullScreen: false,
                        canReadAloud: false,
                        canEdit: false,
                        canRegenerate: false,
                        canResend: false,
                        canCancelSend: false,
                        canSelect: deletable && !failed && !pending,
                        canDelete: isMediaOnly && deletable && !failed && !pending,
                        canReact: isMediaOnly && entry.localSendStatus == nil,
                        onViewImage: {
                            Task {
                                let hostKey = session.http.currentHostCacheKeySync()
                                let loaded = await loadLightboxAttachmentImage(att: mediaAtt, agentId: controller.agentId, http: session.http)
                                if let img = loaded ?? ChatAttachmentImageCache.shared.bestImage(agentId: controller.agentId, attachment: mediaAtt, hostKey: hostKey) {
                                    let mergedCardAtts: [AttachmentRef] = {
                                        for item in controller.buildRenderItems(from: vm.visibleEntries) {
                                            if case .single(let e) = item,
                                               e.id == entry.id || e.mergedEntryIds?.contains(entry.id) == true {
                                                return e.attachments
                                            }
                                        }
                                        return entry.attachments
                                    }()
                                    controller.openImageLightbox(entryId: entry.id, attachment: mediaAtt, tappedImage: img, cardAttachments: mergedCardAtts)
                                }
                            }
                        },
                        onPlayVideo: {
                            presentations.fullscreenVideo = FullscreenVideoPresentation(att: mediaAtt, agentId: controller.agentId)
                        },
                        onCopyImage: {
                            Task {
                                let hostKey = session.http.currentHostCacheKeySync()
                                if let img = await loadLightboxAttachmentImage(att: mediaAtt, agentId: controller.agentId, http: session.http)
                                    ?? ChatAttachmentImageCache.shared.bestImage(agentId: controller.agentId, attachment: mediaAtt, hostKey: hostKey) {
                                    UIPasteboard.general.image = img
                                    RokBotHaptics.confirm()
                                    session.showToast(L10n.t("已复制图片", "Image copied"))
                                } else {
                                    RokBotHaptics.reject()
                                    session.showToast(L10n.t("复制图片失败", "Failed to copy image"))
                                }
                            }
                        },
                        onSaveMedia: {
                            Task {
                                if isVideo {
                                    guard let dest = await downloadAttachmentVideoToFile(att: mediaAtt, agentId: controller.agentId, http: session.http) else {
                                        session.showToast(L10n.t("无法下载视频", "Unable to download video"))
                                        return
                                    }
                                    let auth = await PHPhotoLibrary.requestAuthorization(for: .addOnly)
                                    guard auth == .authorized || auth == .limited else {
                                        session.showToast(L10n.t("请允许访问相册", "Photos permission required"))
                                        return
                                    }
                                    do {
                                        try await PHPhotoLibrary.shared().performChanges {
                                            PHAssetChangeRequest.creationRequestForAssetFromVideo(atFileURL: dest)
                                        }
                                        RokBotHaptics.confirm()
                                        session.showToast(L10n.t("已保存到相册", "Saved to Photos"))
                                    } catch {
                                        RokBotHaptics.reject()
                                        session.showToast(L10n.t("保存失败", "Failed to save"))
                                    }
                                } else {
                                    let hostKey = session.http.currentHostCacheKeySync()
                                    guard let img = await loadLightboxAttachmentImage(att: mediaAtt, agentId: controller.agentId, http: session.http)
                                        ?? ChatAttachmentImageCache.shared.bestImage(agentId: controller.agentId, attachment: mediaAtt, hostKey: hostKey) else {
                                        session.showToast(L10n.t("保存失败", "Failed to save"))
                                        return
                                    }
                                    let auth = await PHPhotoLibrary.requestAuthorization(for: .addOnly)
                                    guard auth == .authorized || auth == .limited else {
                                        session.showToast(L10n.t("请允许访问相册", "Photos permission required"))
                                        return
                                    }
                                    do {
                                        try await PHPhotoLibrary.shared().performChanges {
                                            PHAssetChangeRequest.creationRequestForAsset(from: img)
                                        }
                                        RokBotHaptics.confirm()
                                        session.showToast(L10n.t("已保存到相册", "Saved to Photos"))
                                    } catch {
                                        RokBotHaptics.reject()
                                        session.showToast(L10n.t("保存失败", "Failed to save"))
                                    }
                                }
                            }
                        },
                        onShareMedia: {
                            Task {
                                let hostKey = session.http.currentHostCacheKeySync()
                                var items: [Any] = []
                                if isVideo {
                                    if let dest = await downloadAttachmentVideoToFile(att: mediaAtt, agentId: controller.agentId, http: session.http) {
                                        items.append(dest)
                                    }
                                } else if let img = await loadLightboxAttachmentImage(att: mediaAtt, agentId: controller.agentId, http: session.http)
                                    ?? ChatAttachmentImageCache.shared.bestImage(agentId: controller.agentId, attachment: mediaAtt, hostKey: hostKey) {
                                    items.append(img)
                                }
                                guard !items.isEmpty else {
                                    session.showToast(L10n.t("无法准备分享内容", "Unable to share"))
                                    return
                                }
                                let av = UIActivityViewController(activityItems: items, applicationActivities: nil)
                                if let scene = UIApplication.shared.connectedScenes.first(where: { $0.activationState == .foregroundActive }) as? UIWindowScene,
                                   let root = scene.windows.first(where: { $0.isKeyWindow })?.rootViewController {
                                    var top = root
                                    while let presented = top.presentedViewController { top = presented }
                                    top.present(av, animated: true)
                                }
                            }
                        },
                        onReact: { emoji in Task { await vm.toggleReaction(entryId: entry.id, emoji: emoji) } },
                        onReply: {
                            vm.quote = DraftQuote(entryId: entry.id, excerpt: "\(mediaQuotePrefix) \(mediaLabel)")
                            ui.composerFocused = true
                        },
                        onMarkUnread: {},
                        onBranchThread: {},
                        onCopy: {},
                        onSelectText: {},
                        onOpenFullScreen: {},
                        onReadAloud: {},
                        onEdit: {},
                        onRegenerate: {},
                        onResend: {},
                        onCancelSend: {},
                        onSelect: { vm.enterMultiSelect(initialId: entry.id) },
                        onDelete: {
                            presentations.singleDeleteCandidate = entry
                        }
                    ),
                    sourceFrame: ui.overlaySourceFrame ?? ui.rowFrameRegistry.frames[entry.id],
                    holdDragLocation: ui.holdOverlayDragPoint,
                    holdEndedNonce: ui.holdOverlayEndedNonce,
                    onDismiss: dismissOverlay
                ) {
                    Group {
                        if isVideo {
                            let cacheKey = VideoThumbnailCache.cacheKey(
                                hostKey: session.http.currentHostCacheKeySync(),
                                agentId: controller.agentId,
                                attachment: mediaAtt
                            )
                            let thumb = VideoThumbnailCache.shared.memoryImage(for: cacheKey)
                            let ratio: CGFloat = {
                                if let w = mediaAtt.width, let h = mediaAtt.height, w > 0, h > 0 {
                                    return min(1.85, max(0.55, CGFloat(w) / CGFloat(h)))
                                }
                                if let known = VideoThumbnailCache.shared.aspectRatio(for: cacheKey), known > 0 {
                                    return min(1.85, max(0.55, known))
                                }
                                return 16.0 / 9.0
                            }()
                            VideoPosterCardBody(
                                thumbnail: thumb,
                                durationSeconds: mediaAtt.durationMs.map { $0 / 1000.0 },
                                aspectRatio: ratio,
                                palette: RokBotPalette.forScheme(scheme)
                            )
                            .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                        } else {
                            RemoteAttachmentImage(
                                att: mediaAtt,
                                agentId: controller.agentId,
                                http: session.http,
                                palette: RokBotPalette.forScheme(scheme),
                                onOpenImage: { _ in }
                            )
                        }
                    }
                    .allowsHitTesting(false)
                }
                .transition(.opacity)
                .zIndex(50)
            } else if case .caption(_, let captionText) = overlayTarget {
                MessageActionOverlay(
                    entry: entry,
                    myReactorId: vm.myReactorId,
                    actions: MessageOverlayActions(
                        canReply: deletable && !failed && !pending,
                        canMarkUnread: false,
                        canBranchThread: false,
                        canCopy: !captionText.isEmpty,
                        canSelectText: !captionText.isEmpty,
                        canOpenFullScreen: false,
                        canReadAloud: !isUser && !captionText.isEmpty,
                        canEdit: false,
                        canRegenerate: false,
                        canResend: false,
                        canCancelSend: false,
                        canSelect: deletable && !failed && !pending,
                        canDelete: deletable && !failed && !pending,
                        canReact: entry.localSendStatus == nil,
                        onReact: { emoji in Task { await vm.toggleReaction(entryId: entry.id, emoji: emoji) } },
                        onReply: {
                            vm.quote = DraftQuote(entryId: entry.id, excerpt: String(captionText.prefix(140)))
                            ui.composerFocused = true
                        },
                        onMarkUnread: {},
                        onBranchThread: {},
                        onCopy: {
                            UIPasteboard.general.string = captionText
                            session.showToast(L10n.t("已复制", "Copied"))
                        },
                        onSelectText: {
                            presentations.selectTextContent = captionText
                        },
                        onOpenFullScreen: {},
                        onReadAloud: { Task { await vm.readAloud(captionText) } },
                        onEdit: {},
                        onRegenerate: {},
                        onResend: {},
                        onCancelSend: {},
                        onSelect: { vm.enterMultiSelect(initialId: entry.id) },
                        onDelete: {
                            presentations.singleDeleteCandidate = entry
                        }
                    ),
                    sourceFrame: ui.overlaySourceFrame ?? ui.rowFrameRegistry.frames[entry.id],
                    holdDragLocation: ui.holdOverlayDragPoint,
                    holdEndedNonce: ui.holdOverlayEndedNonce,
                    onDismiss: dismissOverlay
                ) {
                    MediaCaptionBelowView(
                        text: captionText,
                        entryId: entry.id,
                        isUser: isUser,
                        palette: RokBotPalette.forScheme(scheme)
                    )
                    .allowsHitTesting(false)
                }
                .transition(.opacity)
                .zIndex(50)
            } else {
                MessageActionOverlay(
                    entry: entry,
                    myReactorId: vm.myReactorId,
                    actions: MessageOverlayActions(
                        canReply: deletable && !failed && !pending,
                        canMarkUnread: entry.localSendStatus == nil,
                        canBranchThread: entry.localSendStatus == nil && deletable && controller.agent?.isGroup != true,
                        canCopy: !text.isEmpty,
                        canSelectText: !text.isEmpty,
                        canOpenFullScreen: !text.isEmpty,
                        canReadAloud: !isUser && !text.isEmpty,
                        canEdit: isUser && !text.isEmpty && entry.localSendStatus == nil,
                        canRegenerate: !isUser && entry.localSendStatus == nil && deletable,
                        canResend: failed,
                        canCancelSend: failed || pending,
                        canSelect: deletable && !failed && !pending,
                        canDelete: deletable && !failed && !pending,
                        canReact: entry.localSendStatus == nil,
                        onReact: { emoji in Task { await vm.toggleReaction(entryId: entry.id, emoji: emoji) } },
                        onReply: {
                            vm.quoteEntry(entry)
                            ui.composerFocused = true
                        },
                        onMarkUnread: {
                            Task { await vm.markAsUnread(from: entry) }
                        },
                        onBranchThread: {
                            Task {
                                if let branched = await vm.branchConversation(toEntryId: entry.id) {
                                    session.openAgent(branched.id)
                                }
                            }
                        },
                        onCopy: {
                            UIPasteboard.general.string = entry.content ?? ""
                            session.showToast(L10n.t("已复制", "Copied"))
                        },
                        onSelectText: {
                            presentations.selectTextContent = entry.content ?? ""
                        },
                        onOpenFullScreen: {
                            presentations.fullScreenReaderEntry = entry
                        },
                        onReadAloud: { Task { await vm.readAloud(entry.content ?? "") } },
                        onEdit: {
                            ui.editingEntry = entry
                            vm.composerText = entry.content ?? ""
                            ui.composerFocused = true
                        },
                        onRegenerate: {
                            Task { _ = await vm.regenerateMessage(entryId: entry.id) }
                        },
                        onResend: { Task { await vm.retryFailedEntry(entry) } },
                        onCancelSend: { Task { await vm.cancelFailedEntry(entry) } },
                        onSelect: { vm.enterMultiSelect(initialId: entry.id) },
                        onDelete: {
                            presentations.singleDeleteCandidate = entry
                        }
                    ),
                    sourceFrame: ui.overlaySourceFrame ?? ui.rowFrameRegistry.frames[entry.id],
                    holdDragLocation: ui.holdOverlayDragPoint,
                    holdEndedNonce: ui.holdOverlayEndedNonce,
                    onDismiss: dismissOverlay
                ) {
                    TranscriptRowView(
                        data: TranscriptRowPayload(
                            entry: entry,
                            agent: controller.agent,
                            authorAgent: speakerAgent,
                            quotedEntry: quotedEntry,
                            knownBots: knownBots,
                            knownBotsHash: ChatScreenController.computeKnownBotsHash(knownBots),
                            globalStyle: session.globalAvatarStyle,
                            isGroup: isGroup,
                            isFirstInRun: true,
                            isLastInRun: true,
                            showGroupAuthor: isGroup && entry.role != "user",
                            toolResult: entry.toolCallId.flatMap { vm.toolResultsByCallId[$0] },
                            pendingApprovalsCount: 0,
                            isResolvingApproval: false,
                            approvalError: nil,
                            isMultiSelect: false,
                            isSelected: false,
                            findQuery: "",
                            isActiveFindEntry: false,
                            activeFindOccurrence: 0,
                            animateEntrance: false,
                            vm: vm,
                            http: session.http,
                            myReactorId: vm.myReactorId,
                            hideMediaInPreview: true,
                            actions: .noop
                        )
                    )
                    .allowsHitTesting(false)
                }
                .transition(.opacity)
                .zIndex(50)
            }
        }
    }
}

// MARK: - Floating Composer Overlays

private struct ChatFloatingOverlaysHostView: View {
    let controller: ChatScreenController
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        if !controller.vm.isMultiSelectMode {
            let p = RokBotPalette.forScheme(scheme)
            let ui = controller.ui
            let overlayTransition = AnyTransition.opacity.combined(with: .offset(y: 3))
            let ghost = controller.effectiveGhostCompletion
            let showGhostPill = !ghost.isEmpty && !ui.isEditingMessage

            VStack(spacing: 4) {
                if let trigger = controller.activeMentionTrigger {
                    ChatMentionPopupView(controller: controller, query: trigger.query, palette: p)
                        .transition(overlayTransition)
                } else if let slashQuery = controller.activeSlashQuery {
                    ChatSlashCommandPopupView(controller: controller, query: slashQuery, palette: p)
                        .transition(overlayTransition)
                }

                if showGhostPill {
                    ChatGhostAcceptPillView(controller: controller, ghost: ghost, palette: p)
                        .transition(overlayTransition)
                }

                if !ui.isEditingMessage {
                    ChatSuggestionsStripView(controller: controller, palette: p)
                        .transition(overlayTransition)
                }
            }
            .animation(.easeOut(duration: RokBotMotion.suggestionBarFade), value: controller.shouldShowSuggestionsStrip)
            .animation(.easeOut(duration: RokBotMotion.suggestionBarFade), value: showGhostPill)
            .animation(.easeOut(duration: RokBotMotion.suggestionBarFade), value: controller.activeMentionTrigger?.query)
            .animation(.easeOut(duration: RokBotMotion.suggestionBarFade), value: controller.activeSlashQuery)
            .padding(.bottom, ui.measuredBottomDockHeight + 4)
            .allowsHitTesting(controller.hasFloatingComposerOverlay)
            .zIndex(13)
        }
    }
}

private struct ChatMentionPopupView: View {
    let controller: ChatScreenController
    let query: String
    let palette: RokBotPalette
    private var p: RokBotPalette { palette }

    var body: some View {
        let session = controller.session
        let isGroup = controller.agent?.isGroup == true
        let groupMembers: [AgentSummary] = {
            guard isGroup, let agent = controller.agent else { return [] }
            return session.home.groupMembers(for: agent)
        }()
        let memberIdSet = Set(groupMembers.map(\.id))
        let scopedCandidates: [AgentSummary] = isGroup
            ? groupMembers
            : session.home.agents.filter { !$0.isGroup && !$0.isHiddenFromSidebar }
        let filtered = scopedCandidates.filter {
            query.isEmpty || $0.name.localizedCaseInsensitiveContains(query) || $0.id.localizedCaseInsensitiveContains(query)
        }
        let showEveryone = isGroup && groupMembers.count >= 2 && (query.isEmpty || "everyone".localizedCaseInsensitiveContains(query) || "所有人".contains(query))

        if showEveryone || !filtered.isEmpty {
            VStack(spacing: 0) {
                if showEveryone {
                    Button {
                        controller.insertMention("@everyone")
                    } label: {
                        HStack(spacing: 10) {
                            Image(systemName: "person.3.fill")
                                .font(.system(size: 13))
                                .foregroundStyle(p.textSecondary)
                                .frame(width: 28, height: 28)
                                .background(p.bgSurface2)
                                .clipShape(Circle())
                            Text("everyone")
                                .font(.system(size: 15, weight: .medium))
                                .foregroundStyle(p.textPrimary)
                            Spacer()
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }

                ForEach(filtered.prefix(6)) { candidate in
                    Rectangle().fill(p.border.opacity(0.65)).frame(height: 0.6).padding(.leading, 52)
                    Button {
                        controller.insertMention("@\(candidate.name)")
                    } label: {
                        HStack(spacing: 10) {
                            AgentAvatarView(
                                agent: candidate,
                                size: 28,
                                globalStyle: session.globalAvatarStyle,
                                http: session.http
                            )
                            Text(candidate.name)
                                .font(.system(size: 15, weight: .medium))
                                .foregroundStyle(p.textPrimary)
                                .lineLimit(1)
                            if memberIdSet.contains(candidate.id) {
                                Text(L10n.t("成员", "Member"))
                                    .font(.system(size: 11, weight: .semibold))
                                    .foregroundStyle(p.blueAccent)
                                    .padding(.horizontal, 7)
                                    .padding(.vertical, 2)
                                    .background(p.blueAccent.opacity(0.12))
                                    .clipShape(Capsule())
                            }
                            if !candidate.title.isEmpty {
                                Text(candidate.title)
                                    .font(.system(size: 12))
                                    .foregroundStyle(p.textMuted)
                                    .lineLimit(1)
                            }
                            Spacer(minLength: 4)
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 9)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
            .background(p.bgCard)
            .clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).stroke(p.border, lineWidth: RokBotSize.border))
            .shadow(color: p.shadowAmbient, radius: 10, y: 4)
            .padding(.horizontal, 12)
            .padding(.bottom, 6)
        }
    }
}

private struct ChatSlashCommandPopupView: View {
    let controller: ChatScreenController
    let query: String
    let palette: RokBotPalette
    private var p: RokBotPalette { palette }

    var body: some View {
        let session = controller.session
        let vm = controller.vm
        let builtIn: [(id: String, command: String, title: String, desc: String)] = {
            var list: [(id: String, command: String, title: String, desc: String)] = []
            if controller.agent?.isGroup != true {
                list.append(("builtin-call", "/call", L10n.t("发起语音通话", "Start voice call"), L10n.t("与当前 Bot 开启实时语音通话", "Start a live voice call with this Bot")))
            }
            list.append(("builtin-compact", "/compact", L10n.t("压缩上下文", "Compact context"), L10n.t("将历史对话压缩为摘要以释放窗口空间", "Summarize older turns to free context space")))
            return list.filter {
                query.isEmpty
                    || $0.command.lowercased().contains(query)
                    || $0.title.lowercased().contains(query)
            }
        }()
        let cmds = (session.pluginRuntime?.slashCommands ?? []).filter {
            query.isEmpty
                || $0.command.lowercased().contains(query)
                || $0.title.localized.lowercased().contains(query)
        }
        if !builtIn.isEmpty || !cmds.isEmpty {
            VStack(spacing: 0) {
                ForEach(Array(builtIn.enumerated()), id: \.element.id) { idx, item in
                    if idx > 0 {
                        Rectangle().fill(p.border.opacity(0.65)).frame(height: 0.6).padding(.leading, 14)
                    }
                    Button {
                        RokBotHaptics.tick()
                        vm.composerText = ""
                        if item.command == "/call" {
                            session.startVoiceCall(agentId: controller.agentId)
                        } else if item.command == "/compact" {
                            Task {
                                do {
                                    let res = try await session.http.compactContext(agentId: controller.agentId, force: true)
                                    let msg = res["message"]?.text
                                    session.showToast(msg?.isEmpty == false ? msg! : L10n.t("已压缩上下文", "Context compacted"))
                                    await vm.loadInitialWindow()
                                } catch {
                                    session.showToast(L10n.t("压缩失败: \(error.localizedDescription)", "Compaction failed: \(error.localizedDescription)"))
                                }
                            }
                        }
                    } label: {
                        HStack(spacing: 10) {
                            Text(item.command)
                                .font(.system(size: 13.5, weight: .bold, design: .monospaced))
                                .foregroundStyle(p.textPrimary)
                            VStack(alignment: .leading, spacing: 1) {
                                Text(item.title)
                                    .font(.system(size: 14, weight: .medium))
                                    .foregroundStyle(p.textPrimary)
                                Text(item.desc)
                                    .font(.system(size: 11.5))
                                    .foregroundStyle(p.textSecondary)
                                    .lineLimit(1)
                            }
                            Spacer()
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 9)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
                ForEach(Array(cmds.prefix(6).enumerated()), id: \.element.id) { idx, cmd in
                    if !builtIn.isEmpty || idx > 0 {
                        Rectangle().fill(p.border.opacity(0.65)).frame(height: 0.6).padding(.leading, 14)
                    }
                    Button {
                        RokBotHaptics.tick()
                        if let insert = cmd.insertText, !insert.isEmpty {
                            vm.composerText = insert
                            controller.ui.composerFocused = true
                        } else if let actionId = cmd.actionId {
                            vm.composerText = ""
                            Task {
                                if let res = try? await session.executePluginAction(
                                    pluginId: cmd.pluginId,
                                    actionId: actionId,
                                    agentId: controller.agentId
                                ), let insert = res.insertText {
                                    controller.insertPluginText(insert)
                                }
                            }
                        } else {
                            vm.composerText = "\(cmd.command) "
                            controller.ui.composerFocused = true
                        }
                    } label: {
                        HStack(spacing: 10) {
                            Text(cmd.command)
                                .font(.system(size: 13.5, weight: .bold, design: .monospaced))
                                .foregroundStyle(PluginVisualHelper.accentColor(session: session, fallback: p.blueAccent))
                            VStack(alignment: .leading, spacing: 1) {
                                Text(cmd.title.localized)
                                    .font(.system(size: 14, weight: .medium))
                                    .foregroundStyle(p.textPrimary)
                                Text(cmd.description.localized)
                                    .font(.system(size: 11.5))
                                    .foregroundStyle(p.textSecondary)
                                    .lineLimit(1)
                            }
                            Spacer()
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 9)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
            .background(p.bgCard)
            .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(p.border, lineWidth: RokBotSize.border))
            .shadow(color: p.shadowAmbient, radius: 10, y: 4)
            .padding(.horizontal, 12)
            .padding(.bottom, 6)
        }
    }
}

private struct ChatGhostAcceptPillView: View {
    let controller: ChatScreenController
    let ghost: String
    let palette: RokBotPalette
    private var p: RokBotPalette { palette }
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        HStack(spacing: 6) {
            Button {
                RokBotHaptics.tick()
                controller.vm.acceptGhostCompletion()
            } label: {
                HStack(spacing: 6) {
                    Text(L10n.t("⇥ 补全", "⇥ Accept"))
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(p.blueAccent)
                    Text(ghost.trimmingCharacters(in: .whitespacesAndNewlines))
                        .font(.system(size: 12))
                        .foregroundStyle(p.textSecondary)
                        .lineLimit(1)
                }
                .padding(.horizontal, 11)
                .padding(.vertical, 5)
                .background(scheme == .dark ? Color(rokHex: "#1E293B") : Color(rokHex: "#EFF6FF"))
                .clipShape(Capsule())
                .overlay(Capsule().stroke(p.blueAccent.opacity(0.4), lineWidth: 1))
            }
            .buttonStyle(.plain)

            Button {
                RokBotHaptics.tick()
                controller.vm.dismissGhostCompletion()
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(p.textMuted)
                    .frame(width: 22, height: 22)
                    .background(p.bgCard)
                    .clipShape(Circle())
            }
            .buttonStyle(.plain)

            Spacer(minLength: 0)
        }
        .padding(.horizontal, 14)
    }
}

private struct ChatSuggestionsStripView: View {
    let controller: ChatScreenController
    let palette: RokBotPalette
    private var p: RokBotPalette { palette }
    @State private var stripSwipeOffsetY: CGFloat = 0

    var body: some View {
        if controller.shouldShowSuggestionsStrip {
            let vm = controller.vm
            let ui = controller.ui
            let isTypingMode = !controller.isShowingFilledSuggestion && !vm.composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            let chips = isTypingMode ? controller.localMatchChips : controller.emptyModeChips
            let showShimmer = !isTypingMode && (ui.showSuggestionSkeletons || vm.isSuggestionsLoading) && ui.suggestionSettings.aiEnabled && !controller.isAgentActiveRunning && !vm.entries.isEmpty
            let isPopoverMode = ui.suggestionSettings.displayStyle == "popover"

            if !isPopoverMode {
                VStack(alignment: .leading, spacing: 6) {
                    if let previewChip = ui.previewSuggestionChip {
                        ChatSuggestionFullPreviewCard(
                            controller: controller,
                            chip: previewChip,
                            palette: p,
                            onClose: { ui.previewSuggestionChip = nil }
                        )
                    }

                    HStack(spacing: 4) {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 6) {
                                if showShimmer && chips.isEmpty {
                                    ForEach([CGFloat(84), CGFloat(112), CGFloat(68)], id: \.self) { w in
                                        Capsule()
                                            .fill(p.bgSurface2)
                                            .frame(width: w, height: 28)
                                            .opacity(0.65)
                                    }
                                } else {
                                    ForEach(chips) { chip in
                                        ChatSuggestionStripPillView(
                                            controller: controller,
                                            chip: chip,
                                            palette: p
                                        )
                                    }
                                    if !isTypingMode && !chips.isEmpty {
                                        Button {
                                            RokBotHaptics.tick()
                                            controller.refreshSuggestionsBatch()
                                        } label: {
                                            HStack(spacing: 3) {
                                                Image(systemName: "arrow.clockwise")
                                                    .font(.system(size: 11, weight: .medium))
                                                Text(L10n.t("换一批", "Refresh"))
                                                    .font(.system(size: 11.5, weight: .medium))
                                            }
                                            .foregroundStyle(p.textMuted)
                                            .padding(.horizontal, 8)
                                            .frame(height: 28)
                                            .contentShape(Rectangle())
                                        }
                                        .buttonStyle(.plain)
                                        .disabled(vm.isSuggestionsLoading)
                                    }
                                }
                            }
                            .padding(.leading, 12)
                            .padding(.trailing, 4)
                        }

                        HStack(spacing: 4) {
                            if ui.undoSuggestionSnapshot != nil {
                                Button {
                                    RokBotHaptics.tick()
                                    controller.undoFilledSuggestion()
                                } label: {
                                    HStack(spacing: 3) {
                                        Image(systemName: "arrow.uturn.backward")
                                            .font(.system(size: 10.5, weight: .semibold))
                                        Text(L10n.t("撤销", "Undo"))
                                            .font(.system(size: 11, weight: .medium))
                                    }
                                    .foregroundStyle(p.textSecondary)
                                    .padding(.horizontal, 8)
                                    .frame(height: 24)
                                    .background(p.bgCard)
                                    .clipShape(Capsule())
                                    .overlay(Capsule().stroke(p.border, lineWidth: RokBotSize.border))
                                }
                                .buttonStyle(.plain)
                            }
                            Button {
                                RokBotHaptics.tick()
                                ui.previewSuggestionChip = nil
                                if isTypingMode {
                                    ui.dismissedMatchDraft = vm.composerText
                                } else {
                                    ui.suppressSuggestionsUntilRefocus = true
                                    vm.dismissSuggestions()
                                }
                            } label: {
                                Image(systemName: "xmark")
                                    .font(.system(size: 11.5, weight: .medium))
                                    .foregroundStyle(p.textMuted.opacity(0.78))
                                    .frame(width: 24, height: 24)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(L10n.t("关闭建议", "Dismiss suggestions"))
                        }
                        .padding(.trailing, 10)
                    }
                }
                .frame(minHeight: 36)
                .offset(y: stripSwipeOffsetY)
                .opacity(Double(max(0.45, 1.0 - stripSwipeOffsetY / 48.0)))
                .simultaneousGesture(
                    DragGesture(minimumDistance: 10)
                        .onChanged { val in
                            if val.translation.height > 6 && val.translation.height > abs(val.translation.width) * 1.4 {
                                stripSwipeOffsetY = min(30, val.translation.height - 6)
                            }
                        }
                        .onEnded { val in
                            if val.translation.height > 24 && val.translation.height > abs(val.translation.width) * 1.4 {
                                RokBotHaptics.tick()
                                ui.previewSuggestionChip = nil
                                if isTypingMode {
                                    ui.dismissedMatchDraft = vm.composerText
                                } else {
                                    ui.suppressSuggestionsUntilRefocus = true
                                    vm.dismissSuggestions()
                                }
                            }
                            withAnimation(.spring(response: 0.22, dampingFraction: 0.85)) {
                                stripSwipeOffsetY = 0
                            }
                        }
                )
            } else {
                let optionsListContent = VStack(spacing: 2) {
                if showShimmer && chips.isEmpty {
                    ForEach([CGFloat(0.78), CGFloat(0.60), CGFloat(0.84)], id: \.self) { frac in
                        GeometryReader { geo in
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .fill(p.bgSurface2)
                                .frame(width: geo.size.width * frac, height: 26)
                                .opacity(0.65)
                        }
                        .frame(height: 28)
                        .padding(.horizontal, 6)
                    }
                } else {
                    ForEach(chips) { chip in
                        ChatSuggestionSelectRowView(controller: controller, chip: chip, palette: p)
                    }
                }
            }
            .padding(4)

            VStack(spacing: 0) {
                // Slim micro-header (swipe down to dismiss)
                HStack(spacing: 6) {
                    Text(isTypingMode ? L10n.t("匹配建议", "Matches") : L10n.t("智能建议", "Suggestions"))
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(p.textMuted)
                    Spacer(minLength: 0)
                    if ui.undoSuggestionSnapshot != nil {
                        Button {
                            RokBotHaptics.tick()
                            controller.undoFilledSuggestion()
                        } label: {
                            HStack(spacing: 3) {
                                Image(systemName: "arrow.uturn.backward")
                                    .font(.system(size: 10.5, weight: .semibold))
                                Text(L10n.t("撤销", "Undo"))
                                    .font(.system(size: 11, weight: .medium))
                            }
                            .foregroundStyle(p.textSecondary)
                            .padding(.horizontal, 6)
                            .frame(height: 22)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                    if !isTypingMode && !chips.isEmpty {
                        Button {
                            RokBotHaptics.tick()
                            controller.refreshSuggestionsBatch()
                        } label: {
                            Image(systemName: "arrow.clockwise")
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle(p.textMuted)
                                .frame(width: 24, height: 22)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(vm.isSuggestionsLoading)
                        .accessibilityLabel(L10n.t("换一批建议", "Refresh suggestions"))
                    }
                    Button {
                        RokBotHaptics.tick()
                        if isTypingMode {
                            ui.dismissedMatchDraft = vm.composerText
                        } else {
                            ui.suppressSuggestionsUntilRefocus = true
                            vm.dismissSuggestions()
                        }
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(p.textMuted)
                            .frame(width: 24, height: 22)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(L10n.t("关闭建议", "Dismiss suggestions"))
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .contentShape(Rectangle())
                .simultaneousGesture(
                    DragGesture(minimumDistance: 10)
                        .onChanged { val in
                            if val.translation.height > 6 && val.translation.height > abs(val.translation.width) * 1.4 {
                                stripSwipeOffsetY = min(30, val.translation.height - 6)
                            }
                        }
                        .onEnded { val in
                            if val.translation.height > 24 && val.translation.height > abs(val.translation.width) * 1.4 {
                                RokBotHaptics.tick()
                                if isTypingMode {
                                    ui.dismissedMatchDraft = vm.composerText
                                } else {
                                    ui.suppressSuggestionsUntilRefocus = true
                                    vm.dismissSuggestions()
                                }
                            }
                            withAnimation(.spring(response: 0.22, dampingFraction: 0.85)) {
                                stripSwipeOffsetY = 0
                            }
                        }
                )

                Rectangle()
                    .fill(p.border.opacity(0.45))
                    .frame(height: 0.5)

                ViewThatFits(in: .vertical) {
                    optionsListContent
                    ScrollView(.vertical, showsIndicators: false) {
                        optionsListContent
                    }
                    .frame(maxHeight: 216)
                }
            }
            .background(p.bgCard.opacity(0.97))
            .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .stroke(p.border.opacity(0.85), lineWidth: RokBotSize.border)
            )
            .shadow(color: p.shadowAmbient.opacity(0.75), radius: 8, y: 2)
            .offset(y: stripSwipeOffsetY)
            .opacity(Double(max(0.45, 1.0 - stripSwipeOffsetY / 48.0)))
            .padding(.horizontal, 12)
            .padding(.bottom, 4)
            }
        }
    }
}

private struct ChatSuggestionSelectRowView: View {
    let controller: ChatScreenController
    let chip: ComposerSuggestionChip
    let palette: RokBotPalette
    private var p: RokBotPalette { palette }
    @State private var swipeLeftOffsetX: CGFloat = 0

    var body: some View {
        let vm = controller.vm
        let ui = controller.ui
        let isFilled = ui.undoSuggestionSnapshot?.filled == chip.text && vm.composerText == chip.text
        let iconName: String? = {
            if isFilled { return "checkmark" }
            switch chip.kind {
            case .phrase: return "bolt"
            case .ai: return "sparkles"
            case .frequent: return "clock.arrow.circlepath"
            case .localMatch: return nil
            }
        }()

        HStack(alignment: .top, spacing: 8) {
            Button {
                controller.handleSuggestionChipTap(chip)
            } label: {
                HStack(alignment: .top, spacing: 7) {
                    if let iconName {
                        Image(systemName: iconName)
                            .font(.system(size: 11.5, weight: .medium))
                            .foregroundStyle((isFilled || chip.kind == .phrase) ? p.blueAccent : p.textMuted)
                            .padding(.top, 3)
                    }
                    Text(chip.text)
                        .font(.system(size: 13.5, weight: isFilled ? .medium : .regular))
                        .foregroundStyle(p.textPrimary)
                        .lineLimit(nil)
                        .fixedSize(horizontal: false, vertical: true)
                        .multilineTextAlignment(.leading)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            HStack(spacing: 2) {
                if chip.kind != .phrase {
                    Button {
                        RokBotHaptics.lightClick()
                        controller.sendSuggestionChipDirectly(chip)
                    } label: {
                        Image(systemName: "arrow.up")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(p.textMuted.opacity(0.75))
                            .frame(width: 24, height: 24)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(L10n.t("直接发送", "Send directly"))
                }

                Button {
                    RokBotHaptics.tick()
                    controller.removeSingleSuggestionChip(chip)
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(p.textMuted.opacity(0.65))
                        .frame(width: 24, height: 24)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(L10n.t("移除此建议", "Remove suggestion"))
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 7)
        .background(isFilled ? p.blueAccent.opacity(0.12) : Color.clear)
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        .offset(x: swipeLeftOffsetX)
        .opacity(Double(max(0.35, 1.0 + swipeLeftOffsetX / 52.0)))
        .simultaneousGesture(
            DragGesture(minimumDistance: 12)
                .onChanged { val in
                    let left = -val.translation.width
                    if left > 8 && left > abs(val.translation.height) * 1.4 {
                        swipeLeftOffsetX = -min(48, left - 8)
                    }
                }
                .onEnded { val in
                    let left = -val.translation.width
                    if left > 34 && abs(val.translation.width) > abs(val.translation.height) * 1.4 {
                        RokBotHaptics.tick()
                        controller.removeSingleSuggestionChip(chip)
                    }
                    withAnimation(.spring(response: 0.2, dampingFraction: 0.85)) {
                        swipeLeftOffsetX = 0
                    }
                }
        )
    }
}

private struct ChatSuggestionStripPillView: View {
    let controller: ChatScreenController
    let chip: ComposerSuggestionChip
    let palette: RokBotPalette
    private var p: RokBotPalette { palette }
    @State private var swipeUpOffsetY: CGFloat = 0

    var body: some View {
        let vm = controller.vm
        let ui = controller.ui
        let isFilled = ui.undoSuggestionSnapshot?.filled == chip.text && vm.composerText == chip.text
        let isPreviewing = ui.previewSuggestionChip?.text == chip.text
        HStack(alignment: .center, spacing: 5) {
            if isFilled {
                Image(systemName: "checkmark")
                    .font(.system(size: 10.5, weight: .semibold))
                    .foregroundStyle(p.blueAccent)
            } else if chip.kind == .phrase {
                Image(systemName: "bolt")
                    .font(.system(size: 10.5, weight: .medium))
                    .foregroundStyle(p.blueAccent)
            } else if chip.kind == .ai {
                Image(systemName: "sparkles")
                    .font(.system(size: 10.5, weight: .medium))
                    .foregroundStyle(p.textMuted)
            }
            Text(chip.text)
                .font(.system(size: 12.5, weight: .medium))
                .foregroundStyle(p.textPrimary)
                .lineLimit(1)
        }
        .padding(.horizontal, 11)
        .frame(height: 28)
        .frame(maxWidth: 240, alignment: .leading)
        .background((isFilled || isPreviewing) ? p.blueAccent.opacity(0.14) : p.bgCard)
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke((isFilled || isPreviewing) ? p.blueAccent.opacity(0.6) : p.border, lineWidth: RokBotSize.border)
        )
        .contentShape(Rectangle())
        .onTapGesture {
            if isFilled {
                RokBotHaptics.tick()
                controller.undoFilledSuggestion()
            } else {
                controller.handleSuggestionChipTap(chip)
            }
        }
        .onLongPressGesture(minimumDuration: 0.42) {
            RokBotHaptics.tick()
            ui.previewSuggestionChip = chip
        }
        .offset(y: swipeUpOffsetY)
        .opacity(Double(max(0.35, 1.0 + swipeUpOffsetY / 44.0)))
        .simultaneousGesture(
            DragGesture(minimumDistance: 12)
                .onChanged { val in
                    let up = -val.translation.height
                    if up > 8 && up > abs(val.translation.width) * 1.4 {
                        swipeUpOffsetY = -min(40, up - 8)
                    }
                }
                .onEnded { val in
                    let up = -val.translation.height
                    if up > 32 && abs(val.translation.height) > abs(val.translation.width) * 1.4 {
                        RokBotHaptics.tick()
                        controller.removeSingleSuggestionChip(chip)
                    }
                    withAnimation(.spring(response: 0.2, dampingFraction: 0.85)) {
                        swipeUpOffsetY = 0
                    }
                }
        )
    }
}

private struct ChatSuggestionFullPreviewCard: View {
    let controller: ChatScreenController
    let chip: ComposerSuggestionChip
    let palette: RokBotPalette
    let onClose: () -> Void
    private var p: RokBotPalette { palette }

    private var kindLabel: String {
        switch chip.kind {
        case .phrase: return L10n.t("快捷短语 · 点击即发送", "Quick phrase · sends on tap")
        case .frequent: return L10n.t("常用回复 · 点击填入编辑", "Frequent · fills input")
        case .localMatch: return L10n.t("匹配建议 · 点击填入编辑", "Match · fills input")
        case .ai: return L10n.t("智能建议 · 点击填入编辑", "AI suggestion · fills input")
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Text(kindLabel)
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(p.textMuted)
                Spacer(minLength: 0)
                Button {
                    onClose()
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(p.textMuted)
                        .frame(width: 22, height: 22)
                }
                .buttonStyle(.plain)
            }

            ScrollView(.vertical, showsIndicators: false) {
                Text(chip.text)
                    .font(.system(size: 13.5))
                    .foregroundStyle(p.textPrimary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .textSelection(.enabled)
            }
            .frame(maxHeight: 160)

            HStack(spacing: 8) {
                Spacer(minLength: 0)
                Button {
                    RokBotHaptics.tick()
                    controller.removeSingleSuggestionChip(chip)
                } label: {
                    Label(L10n.t("移除", "Remove"), systemImage: "trash")
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(p.textMuted)
                        .padding(.horizontal, 10)
                        .frame(height: 28)
                        .background(p.bgSurface2)
                        .clipShape(Capsule())
                }
                .buttonStyle(.plain)

                if chip.kind != .phrase {
                    Button {
                        RokBotHaptics.tick()
                        controller.fillSuggestionChip(chip)
                    } label: {
                        Label(L10n.t("填入编辑", "Fill input"), systemImage: "checkmark")
                            .font(.system(size: 11.5, weight: .medium))
                            .foregroundStyle(p.textPrimary)
                            .padding(.horizontal, 10)
                            .frame(height: 28)
                            .background(p.bgSurface2)
                            .clipShape(Capsule())
                    }
                    .buttonStyle(.plain)
                }

                Button {
                    RokBotHaptics.lightClick()
                    controller.sendSuggestionChipDirectly(chip)
                } label: {
                    Label(L10n.t("立即发送", "Send now"), systemImage: "arrow.up")
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 12)
                        .frame(height: 28)
                        .background(p.blueAccent)
                        .clipShape(Capsule())
                }
                .buttonStyle(.plain)
            }
        }
        .padding(12)
        .background(p.bgCard.opacity(0.98))
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(p.border.opacity(0.9), lineWidth: RokBotSize.border)
        )
        .shadow(color: p.shadowAmbient.opacity(0.85), radius: 8, y: 2)
        .padding(.horizontal, 12)
    }
}

// MARK: - Bottom Composer Dock & Split Subviews

private struct ChatBottomDockHostView: View {
    let controller: ChatScreenController
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        let vm = controller.vm
        let ui = controller.ui
        let session = controller.session
        VStack(spacing: 0) {
            if !vm.isMultiSelectMode && (vm.isLoadingTTS || vm.audioHelper.isPlayingTTS || vm.audioHelper.isTTSPaused) {
                ReadAloudMiniBar(
                    isLoading: vm.isLoadingTTS,
                    isPlaying: vm.audioHelper.isPlayingTTS,
                    label: vm.audioHelper.ttsLabel,
                    palette: p,
                    onTogglePause: {
                        RokBotHaptics.tick()
                        vm.pauseOrResumeReadAloud()
                    },
                    onStop: {
                        RokBotHaptics.lightClick()
                        vm.stopReadAloud()
                    }
                )
                .transition(.opacity.combined(with: .offset(y: 3)))
            }

            if !vm.isMultiSelectMode && (session.shouldShowOfflineUI || session.isManualReconnecting || session.lastReconnectError != nil) {
                OfflineConnectionBanner(
                    state: session.connectionState,
                    isManualReconnecting: session.isManualReconnecting,
                    lastError: session.lastReconnectError,
                    palette: p,
                    onRetry: {
                        RokBotHaptics.lightClick()
                        session.reconnectNow()
                    },
                    onOpenDiagnostics: {
                        RokBotHaptics.lightClick()
                        session.settingsDeepLinkAnchor = "diagnostics"
                        session.isSettingsPresented = true
                    }
                )
                .transition(.opacity.combined(with: .offset(y: 3)))
            }

            if !vm.isMultiSelectMode && vm.failedOutboxCount > 0 {
                FailedSendsBanner(
                    count: vm.failedOutboxCount,
                    firstError: vm.failedOutboxItems.first?.lastError,
                    onJump: {
                        if let firstFailed = vm.visibleEntries.first(where: { $0.localSendStatus == .failed }) {
                            ui.jumpTargetId = firstFailed.id
                        }
                    },
                    onRetryAll: {
                        RokBotHaptics.tick()
                        Task { await vm.retryAllFailedEntries() }
                    },
                    onDiscardAll: {
                        RokBotHaptics.tick()
                        Task {
                            let failed = vm.entries.filter { $0.localSendStatus == .failed }
                            for f in failed { await vm.discardFailedEntry(f) }
                        }
                    }
                )
            }

            if !vm.isMultiSelectMode {
                ChatComposerBarView(controller: controller, palette: p)
                    .padding(.bottom, ui.composerFocused ? 2 : max(0, ui.bottomSafeInset > 14 ? 0 : 4))
                    .background(
                        LinearGradient(
                            gradient: Gradient(stops: [
                                .init(color: p.bgPaper.opacity(0.0), location: 0.0),
                                .init(color: p.bgPaper.opacity(scheme == .dark ? 0.58 : 0.62), location: 0.18),
                                .init(color: p.bgPaper.opacity(scheme == .dark ? 0.88 : 0.90), location: 0.46),
                                .init(color: p.bgPaper.opacity(scheme == .dark ? 0.97 : 0.98), location: 0.74),
                                .init(color: p.bgPaper, location: 1.0)
                            ]),
                            startPoint: .top,
                            endPoint: .bottom
                        )
                        .ignoresSafeArea(edges: .bottom)
                        .allowsHitTesting(false)
                    )
            } else {
                ChatMultiSelectPillView(controller: controller, palette: p, scheme: scheme)
                    .padding(.bottom, 10)
                    .transition(.opacity.combined(with: .offset(y: 6)))
            }
        }
        .background(
            GeometryReader { dockGeo in
                Color.clear.preference(key: BottomDockHeightKey.self, value: dockGeo.size.height)
            }
        )
        .onPreferenceChange(BottomDockHeightKey.self) { nextH in
            let clamped = max(56, nextH)
            if abs(clamped - ui.measuredBottomDockHeight) > 1 {
                ui.measuredBottomDockHeight = clamped
            }
        }
        .zIndex(12)
    }
}

private struct ChatMultiSelectPillView: View {
    let controller: ChatScreenController
    let palette: RokBotPalette
    private var p: RokBotPalette { palette }
    let scheme: ColorScheme

    var body: some View {
        let vm = controller.vm
        let hasSel = !vm.selectedIds.isEmpty
        HStack(spacing: 6) {
            Button {
                RokBotHaptics.lightClick()
                let copied = vm.copySelectedMessagesText()
                if !copied.isEmpty {
                    UIPasteboard.general.string = copied
                    controller.session.showToast(L10n.t("已复制 \(vm.selectedIds.count) 条消息", "Copied \(vm.selectedIds.count) messages"))
                }
                vm.exitMultiSelect()
            } label: {
                Label(L10n.t("复制", "Copy"), systemImage: "doc.on.doc")
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(hasSel ? p.textPrimary : p.textMuted)
                    .padding(.horizontal, 14)
                    .frame(height: 38)
            }
            .buttonStyle(.plain)
            .disabled(!hasSel)

            Rectangle().fill(p.border).frame(width: 0.7, height: 20)

            Button {
                RokBotHaptics.lightClick()
                controller.presentations.showMultiSelectForwardSheet = true
            } label: {
                Label(L10n.t("转发", "Forward"), systemImage: "arrowshape.turn.up.right")
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(hasSel ? p.textPrimary : p.textMuted)
                    .padding(.horizontal, 14)
                    .frame(height: 38)
            }
            .buttonStyle(.plain)
            .disabled(!hasSel)

            Rectangle().fill(p.border).frame(width: 0.7, height: 20)

            Button {
                RokBotHaptics.tick()
                controller.presentations.showDeleteConfirm = true
            } label: {
                Label(L10n.t("删除", "Delete"), systemImage: "trash")
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(hasSel ? p.danger : p.textMuted)
                    .padding(.horizontal, 14)
                    .frame(height: 38)
            }
            .buttonStyle(.plain)
            .disabled(!hasSel)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 5)
        .background(scheme == .dark ? Color(rokHex: "#1F1F1F").opacity(0.94) : Color.white.opacity(0.95), in: Capsule())
        .overlay(Capsule().stroke(p.glassStroke, lineWidth: 0.75))
        .shadow(color: Color.black.opacity(scheme == .dark ? 0.20 : 0.10), radius: 14, y: 4)
    }
}

private struct ChatComposerBarView: View {
    let controller: ChatScreenController
    let palette: RokBotPalette
    private var p: RokBotPalette { palette }
    @Environment(\.botTint) private var botTint

    var body: some View {
        let ui = controller.ui
        let vm = controller.vm
        let accent = botTint.enabled ? botTint.strong : p.blueAccent
        let isDictationActive = vm.audioHelper.isRecording || vm.isTranscribingDictation

        VStack(spacing: 6) {
            ChatComposerBannersView(controller: controller, accent: accent, palette: p)

            if !ui.isEditingMessage {
                PluginSlotRenderer(
                    slot: PluginSlotLocation.chatComposerActions,
                    agentId: controller.agentId,
                    session: controller.session,
                    compact: true,
                    onInsertText: { controller.insertPluginText($0) }
                )
            }

            ZStack(alignment: .bottom) {
                ChatComposerInputPillView(controller: controller, accent: accent, isDictationActive: isDictationActive, palette: p)

                if isDictationActive {
                    DictationBarHost(
                        vm: vm,
                        isHoldMode: ui.isHoldDictating,
                        isLockedMode: ui.isDictationLocked || !ui.isHoldDictating,
                        dragTranslation: ui.dictationDragTranslation,
                        accentColor: accent,
                        onAccentColor: botTint.enabled ? botTint.onSolid : p.accentText,
                        palette: p,
                        onCancel: {
                            RokBotHaptics.tick()
                            ui.isHoldDictating = false
                            ui.isDictationLocked = false
                            ui.dictationDragTranslation = .zero
                            vm.cancelDictation()
                        },
                        onSend: {
                            RokBotHaptics.confirm()
                            ui.isHoldDictating = false
                            ui.isDictationLocked = false
                            ui.dictationDragTranslation = .zero
                            Task {
                                await vm.stopDictationAndTranscribe(autoSend: true)
                                ui.forceScrollTrigger += 1
                            }
                        }
                    )
                    .padding(.horizontal, 12)
                    .padding(.bottom, 8)
                    .allowsHitTesting(!ui.isHoldDictating)
                    .transition(.opacity.animation(.easeOut(duration: 0.16)))
                }
            }
        }
    }
}

private struct ChatComposerBannersView: View {
    let controller: ChatScreenController
    let accent: Color
    let palette: RokBotPalette
    @Environment(\.botTint) private var botTint
    private var p: RokBotPalette { palette }

    var body: some View {
        let ui = controller.ui
        let vm = controller.vm
        VStack(spacing: 6) {
            if ui.isEditingMessage {
                let editingContent = ui.editingEntryContent ?? ""
                HStack(spacing: 8) {
                    RoundedRectangle(cornerRadius: 2)
                        .fill(accent)
                        .frame(width: 3, height: 28)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(L10n.t("正在编辑消息", "Editing message"))
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(accent)
                        Text(TranscriptNormaliser.stripMarkdownForPreview(editingContent))
                            .font(.system(size: 12.5))
                            .foregroundStyle(p.textSecondary)
                            .lineLimit(1)
                    }
                    Spacer()
                    Button {
                        ui.editingEntry = nil
                        vm.composerText = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .foregroundStyle(p.textMuted)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(p.bgSurface2)
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                .padding(.horizontal, 12)
            }

            if let q = vm.quote, !ui.isEditingMessage {
                let cleanedExcerpt = TranscriptNormaliser.stripMarkdownForPreview(q.excerpt)
                let displayExcerpt = !cleanedExcerpt.isEmpty
                    ? cleanedExcerpt
                    : (!q.excerpt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                        ? q.excerpt
                        : L10n.t("引用了更早的消息", "Quoted earlier message"))
                let quotedTarget = vm.entry(withId: q.entryId)
                let authorLabel: String? = {
                    guard let target = quotedTarget else { return nil }
                    if target.role == "user" {
                        return L10n.t("你", "You")
                    }
                    let rawName = target.author?.name ?? target.senderName
                    if let n = rawName, !n.isEmpty { return n }
                    return controller.agent?.name.isEmpty == false ? controller.agent?.name : nil
                }()
                let iconColor = botTint.enabled ? botTint.strong : p.textMuted

                HStack(spacing: 6) {
                    Button {
                        RokBotHaptics.tick()
                        Task { await controller.jumpToEntryId(q.entryId) }
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "arrowshape.turn.up.left")
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle(iconColor)
                            if let authorLabel, !authorLabel.isEmpty {
                                Text("\(authorLabel):")
                                    .font(.system(size: 12, weight: .medium))
                                    .foregroundStyle(p.textSecondary)
                                    .fixedSize(horizontal: true, vertical: false)
                            }
                            Text(displayExcerpt)
                                .font(.system(size: 12))
                                .foregroundStyle(p.textMuted)
                                .lineLimit(1)
                                .truncationMode(.tail)
                            Spacer(minLength: 0)
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)

                    Button {
                        vm.clearQuote()
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(p.textMuted)
                            .frame(width: 24, height: 24)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(RokBotTactileButtonStyle())
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 2)
            }

            if !vm.attachments.isEmpty && !ui.isEditingMessage {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 10) {
                        ForEach(vm.attachments) { att in
                            ZStack(alignment: .topTrailing) {
                                QueuedComposerAttachmentThumb(
                                    att: att,
                                    palette: p,
                                    onTapPreview: {
                                        RokBotHaptics.lightClick()
                                        controller.presentations.previewQueuedAttachment = att
                                    },
                                    onRetry: {
                                        RokBotHaptics.lightClick()
                                        vm.retryAttachment(id: att.id)
                                    }
                                )

                                Button {
                                    vm.removeAttachment(id: att.id)
                                } label: {
                                    Image(systemName: "xmark.circle.fill")
                                        .font(.system(size: 16))
                                        .foregroundStyle(p.textPrimary)
                                        .background(p.bgCard.clipShape(Circle()))
                                }
                                .buttonStyle(RokBotTactileButtonStyle())
                                .offset(x: 4, y: -4)
                            }
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.top, 4)
                }
            }
        }
    }
}

private struct ChatComposerInputPillView: View {
    let controller: ChatScreenController
    let accent: Color
    let isDictationActive: Bool
    let palette: RokBotPalette
    private var p: RokBotPalette { palette }

    var body: some View {
        let ui = controller.ui
        let presentations = controller.presentations
        let agent = controller.agent

        HStack(alignment: .bottom, spacing: 8) {
            if !ui.isEditingMessage {
                Menu {
                    Button {
                        RokBotHaptics.lightClick()
                        presentations.showPhotosPicker = true
                    } label: {
                        Label(L10n.t("照片或视频", "Photo or video"), systemImage: "photo.on.rectangle")
                    }

                    Button {
                        RokBotHaptics.lightClick()
                        if UIImagePickerController.isSourceTypeAvailable(.camera) {
                            presentations.showCameraPicker = true
                        } else {
                            controller.session.showToast(L10n.t("当前设备不支持相机", "Camera unavailable on this device"))
                        }
                    } label: {
                        Label(L10n.t("拍照", "Take photo"), systemImage: "camera")
                    }

                    Button {
                        RokBotHaptics.lightClick()
                        presentations.showFileImporter = true
                    } label: {
                        Label(L10n.t("选择文件", "Choose file"), systemImage: "doc")
                    }

                    if ui.pasteboardHasImages {
                        Button {
                            controller.pasteImageFromClipboard()
                        } label: {
                            Label(L10n.t("粘贴图片", "Paste image"), systemImage: "doc.on.clipboard")
                        }
                    }
                } label: {
                    Image(systemName: "plus")
                        .font(.system(size: 20, weight: .medium))
                        .foregroundStyle(p.textPrimary)
                        .frame(width: 38, height: 38)
                        .background(p.bgSurface2)
                        .clipShape(Circle())
                }
                .buttonStyle(RokBotTactileButtonStyle())
                .accessibilityLabel(L10n.t("添加附件", "Add attachment"))
            }

            ChatComposerEditorView(controller: controller, accent: accent, agent: agent, palette: p)

            ChatComposerTrailingButtonView(controller: controller, palette: p)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .frame(minHeight: 50)
        .background(p.bgCard)
        .clipShape(RoundedRectangle(cornerRadius: 25, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 25, style: .continuous).stroke(p.glassStroke, lineWidth: 0.75))
        .shadow(color: p.shadowAmbient, radius: 6, y: 2)
        .padding(.horizontal, 12)
        .padding(.bottom, 8)
        .opacity(isDictationActive ? 0 : 1)
        .allowsHitTesting(!isDictationActive || ui.isHoldDictating)
        .contextMenu {
            if ui.pasteboardHasImages {
                Button {
                    controller.pasteImageFromClipboard()
                } label: {
                    Label(L10n.t("粘贴图片", "Paste image"), systemImage: "doc.on.clipboard")
                }
            }
        }
    }
}

private struct ChatComposerEditorView: View {
    let controller: ChatScreenController
    let accent: Color
    let agent: AgentSummary?
    let palette: RokBotPalette
    private var p: RokBotPalette { palette }

    var body: some View {
        let ui = controller.ui
        let vm = controller.vm
        let ghost = controller.effectiveGhostCompletion
        let placeholderText: String = {
            if ui.isEditingMessage {
                return L10n.t("编辑消息…", "Edit message…")
            } else if agent?.isGroup == true {
                return L10n.t("向 \(agent?.name ?? "群组") 发消息 · @ 提及成员", "Message \(agent?.name ?? "Group") · @ to mention")
            } else {
                return L10n.t("向 \(agent?.name ?? "Bot") 提问", "Ask \(agent?.name ?? "Bot")")
            }
        }()
        let showExpandToggle = ui.isComposerExpanded || ui.composerMeasuredHeight >= 76 || vm.composerText.filter({ $0 == "\n" }).count >= 3

        ZStack(alignment: .topTrailing) {
            ZStack(alignment: .leading) {
                if vm.composerText.isEmpty && !ui.composerHasMarkedText {
                    Text(placeholderText)
                        .font(.system(size: 17))
                        .foregroundStyle(p.textMuted.opacity(0.75))
                        .padding(.vertical, 8)
                        .padding(.leading, 1)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .allowsHitTesting(false)
                }

                MentionAwareComposerTextView(
                    text: vm.composerText,
                    editorIdentity: ObjectIdentifier(vm),
                    externalTextRevision: vm.composerExternalRevision,
                    caretRequestRevision: ui.composerCaretRequestRevision,
                    caretUTF16Offset: Binding(get: { ui.composerCaretOffset }, set: { ui.composerCaretOffset = $0 }),
                    hasMarkedText: Binding(get: { ui.composerHasMarkedText }, set: { ui.composerHasMarkedText = $0 }),
                    isFocused: Binding(get: { ui.composerFocused }, set: { ui.composerFocused = $0 }),
                    measuredHeight: Binding(get: { ui.composerMeasuredHeight }, set: { ui.composerMeasuredHeight = $0 }),
                    maxVisibleLines: ui.isComposerExpanded ? 10 : 4,
                    accentColor: UIColor(accent),
                    textColor: UIColor(p.textPrimary),
                    onTextChangeFromEditor: { vm.updateComposerTextFromEditor($0) },
                    onTabAcceptGhost: {
                        guard !controller.effectiveGhostCompletion.isEmpty else { return false }
                        vm.acceptGhostCompletion()
                        return true
                    }
                )
                .frame(height: max(36, ui.composerMeasuredHeight))
                .padding(.trailing, showExpandToggle ? 26 : 0)
                .background(
                    GeometryReader { geo in
                        Color.clear
                            .onAppear { ui.composerTextFieldWidth = geo.size.width }
                            .onChange(of: geo.size.width) { _, w in ui.composerTextFieldWidth = w }
                    }
                )
                .simultaneousGesture(
                    TapGesture().onEnded {
                        if ui.composerFocused {
                            ui.suppressSuggestionsUntilRefocus = false
                            let isDraftEmpty = vm.composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                            if isDraftEmpty, !controller.isAgentActiveRunning, !vm.isSuggestionsDismissed, ui.suggestionSettings.enabled {
                                let needsAI = ui.suggestionSettings.aiEnabled && !vm.entries.isEmpty && !vm.hasDisplayableAISuggestions
                                if vm.suggestions.isEmpty || needsAI {
                                    Task { await vm.loadSuggestionsIfNeeded(force: false) }
                                }
                            }
                        }
                    }
                )
                .simultaneousGesture(
                    DragGesture(minimumDistance: 20).onEnded { val in
                        if val.translation.width > 36, !controller.effectiveGhostCompletion.isEmpty {
                            RokBotHaptics.tick()
                            vm.acceptGhostCompletion()
                        }
                    }
                )

                if !ghost.isEmpty && controller.isComposerTextSingleLine && !ui.isEditingMessage {
                    HStack(spacing: 0) {
                        Text(vm.composerText)
                            .font(.system(size: RokBotType.inputSize))
                            .foregroundStyle(.clear)
                            .lineLimit(1)
                            .allowsHitTesting(false)
                        Text(ghost)
                            .font(.system(size: RokBotType.inputSize))
                            .foregroundStyle(p.textMuted.opacity(0.6))
                            .lineLimit(1)
                            .truncationMode(.tail)
                            .contentShape(Rectangle())
                            .onTapGesture {
                                RokBotHaptics.lightClick()
                                vm.acceptGhostCompletion()
                            }
                        Spacer(minLength: 0)
                            .allowsHitTesting(false)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .clipped()
                    .padding(.vertical, 8)
                    .padding(.trailing, showExpandToggle ? 26 : 0)
                }
            }

            if showExpandToggle {
                Button {
                    RokBotHaptics.tick()
                    withAnimation(.spring(response: 0.24, dampingFraction: 0.85)) {
                        ui.isComposerExpanded.toggle()
                    }
                } label: {
                    Image(systemName: ui.isComposerExpanded ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right")
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(p.textMuted)
                        .frame(width: 24, height: 24)
                        .background(p.bgSurface2.opacity(0.85))
                        .clipShape(Circle())
                }
                .buttonStyle(.plain)
                .padding(.top, 4)
                .accessibilityLabel(ui.isComposerExpanded ? L10n.t("收起输入框", "Collapse editor") : L10n.t("展开输入框", "Expand editor"))
            }
        }
    }
}

private struct ChatComposerTrailingButtonView: View {
    let controller: ChatScreenController
    let palette: RokBotPalette
    private var p: RokBotPalette { palette }
    @Environment(\.botTint) private var botTint

    var body: some View {
        let ui = controller.ui
        let vm = controller.vm
        let session = controller.session
        let sendBg = botTint.enabled ? botTint.strong : p.accent
        let sendInk = botTint.enabled ? botTint.onSolid : p.accentText
        let trimmed = vm.composerText.trimmingCharacters(in: .whitespacesAndNewlines)
        let hasContent = !trimmed.isEmpty || !vm.attachments.isEmpty

        let mode: TrailingComposerMode = {
            if ui.isEditingMessage { return .edit(canSave: !trimmed.isEmpty) }
            if hasContent && vm.isRunning { return .sendAndStop(canSend: vm.canSend) }
            if hasContent { return .send(canSend: vm.canSend) }
            if vm.isRunning { return .stop }
            return .dictation
        }()

        HStack(spacing: 6) {
            if ui.isEditingMessage {
                Button {
                    RokBotHaptics.confirm()
                    guard let entryId = ui.editingEntryId else { return }
                    let updatedText = trimmed
                    ui.editingEntry = nil
                    vm.composerText = ""
                    Task { _ = await vm.editMessage(entryId: entryId, content: updatedText, rerun: true) }
                } label: {
                    Image(systemName: "checkmark")
                        .font(.system(size: 16, weight: .bold))
                        .foregroundStyle(sendInk)
                        .frame(width: 36, height: 36)
                        .background(trimmed.isEmpty ? p.textMuted.opacity(0.4) : sendBg)
                        .clipShape(Circle())
                }
                .buttonStyle(RokBotTactileButtonStyle())
                .disabled(trimmed.isEmpty)
                .accessibilityLabel(L10n.t("保存编辑", "Save edit"))
                .transition(.scale(scale: 0.78).combined(with: .opacity))
            } else if hasContent {
                if vm.isRunning {
                    Button {
                        RokBotHaptics.heavyClick()
                        Task { await vm.stopRun() }
                    } label: {
                        Image(systemName: "stop.fill")
                            .font(.system(size: 12.5, weight: .semibold))
                            .foregroundStyle(p.textPrimary)
                            .frame(width: 36, height: 36)
                            .background(p.bgSurface2)
                            .clipShape(Circle())
                    }
                    .buttonStyle(RokBotTactileButtonStyle())
                    .accessibilityLabel(L10n.t("停止", "Stop"))
                    .transition(.scale(scale: 0.78).combined(with: .opacity))
                }

                Button {
                    RokBotHaptics.lightClick()
                    vm.dismissGhostCompletion(rememberDraft: false)
                    let text = trimmed
                    if session.isVoiceCallPresented && session.voiceCallAgentId == controller.agentId && vm.voiceCall.isReadyForTurns && vm.attachments.isEmpty && vm.quote == nil && !text.isEmpty {
                        vm.voiceCall.sendVoiceTextTurn(text)
                        vm.composerText = ""
                    } else {
                        controller.sendAndScrollToBottom()
                    }
                } label: {
                    Image(systemName: "arrow.up")
                        .font(.system(size: 16, weight: .bold))
                        .foregroundStyle(sendInk)
                        .frame(width: 36, height: 36)
                        .background(vm.canSend ? sendBg : p.textMuted.opacity(0.4))
                        .clipShape(Circle())
                }
                .buttonStyle(RokBotTactileButtonStyle())
                .disabled(!vm.canSend)
                .accessibilityLabel(vm.isRunning ? L10n.t("排队发送", "Queue message") : L10n.t("发送", "Send"))
                .transition(.scale(scale: 0.78).combined(with: .opacity))
            } else if vm.isRunning {
                Button {
                    RokBotHaptics.heavyClick()
                    Task { await vm.stopRun() }
                } label: {
                    Image(systemName: "stop.fill")
                        .font(.system(size: 14, weight: .bold))
                        .foregroundStyle(sendInk)
                        .frame(width: 36, height: 36)
                        .background(sendBg)
                        .clipShape(Circle())
                }
                .buttonStyle(RokBotTactileButtonStyle())
                .accessibilityLabel(L10n.t("停止", "Stop"))
                .transition(.scale(scale: 0.78).combined(with: .opacity))
            } else {
                Button {
                    ui.isHoldDictating = false
                    ui.isDictationLocked = true
                    ui.dictationDragTranslation = .zero
                    controller.startDictationWithPermissionCheck()
                } label: {
                    Image(systemName: "mic")
                        .font(.system(size: 16, weight: .medium))
                        .foregroundStyle(p.textPrimary)
                        .frame(width: 36, height: 36)
                        .background(p.bgSurface2)
                        .clipShape(Circle())
                }
                .buttonStyle(RokBotTactileButtonStyle())
                .simultaneousGesture(
                    LongPressGesture(minimumDuration: 0.20)
                        .sequenced(before: DragGesture(minimumDistance: 0, coordinateSpace: .global))
                        .onChanged { value in
                            switch value {
                            case .second(true, let drag):
                                if !ui.isHoldDictating && !ui.isDictationLocked {
                                    ui.isHoldDictating = true
                                    ui.isDictationLocked = false
                                    ui.dictationDragTranslation = .zero
                                    ui.dictationCancelHapticFired = false
                                    ui.dictationLockHapticFired = false
                                    controller.startDictationWithPermissionCheck()
                                }
                                if let drag, ui.isHoldDictating {
                                    ui.dictationDragTranslation = drag.translation
                                    if drag.translation.width <= -50 {
                                        if !ui.dictationCancelHapticFired {
                                            ui.dictationCancelHapticFired = true
                                            RokBotHaptics.reject()
                                        }
                                    } else if drag.translation.width > -40 {
                                        ui.dictationCancelHapticFired = false
                                    }

                                    if drag.translation.height <= -50 && drag.translation.width > -45 && !ui.isDictationLocked {
                                        ui.isDictationLocked = true
                                        ui.isHoldDictating = false
                                        ui.dictationDragTranslation = .zero
                                        if !ui.dictationLockHapticFired {
                                            ui.dictationLockHapticFired = true
                                            RokBotHaptics.confirm()
                                        }
                                    }
                                }
                            default:
                                break
                            }
                        }
                        .onEnded { value in
                            if ui.isDictationLocked {
                                ui.isHoldDictating = false
                                ui.dictationDragTranslation = .zero
                                return
                            }
                            guard ui.isHoldDictating else { return }
                            let translation: CGSize
                            if case .second(true, let drag?) = value {
                                translation = drag.translation
                            } else {
                                translation = ui.dictationDragTranslation
                            }
                            ui.isHoldDictating = false
                            ui.dictationDragTranslation = .zero
                            if translation.width <= -50 {
                                RokBotHaptics.reject()
                                vm.cancelDictation()
                            } else {
                                RokBotHaptics.lightClick()
                                Task { await vm.stopDictationAndTranscribe(autoSend: false) }
                            }
                        }
                )
                .accessibilityLabel(L10n.t("语音输入", "Voice dictation"))
                .transition(.scale(scale: 0.78).combined(with: .opacity))
            }
        }
        .animation(.spring(response: 0.26, dampingFraction: 0.82), value: mode)
    }
}

// MARK: - Inline Docked ChatFindBar (1:1 Android ChatFindBar)

private struct ChatFindBar: View {
    @Binding var query: String
    let currentIndex: Int
    let totalMatches: Int
    let isSearchingOlder: Bool
    let onStepPrevious: () -> Void
    let onStepNext: () -> Void
    let onClose: () -> Void

    @Environment(\.colorScheme) private var scheme
    @Environment(\.botTint) private var botTint
    @FocusState private var isFocused: Bool

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        let accent = botTint.enabled ? botTint.strong : p.blueAccent
        let canStep = totalMatches > 0

        HStack(spacing: 6) {
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 14))
                    .foregroundStyle(p.textMuted)
                TextField(L10n.t("查找聊天记录…", "Find in chat…"), text: $query)
                    .font(.system(size: 14))
                    .foregroundStyle(p.textPrimary)
                    .focused($isFocused)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.search)
                    .onSubmit {
                        if canStep { onStepPrevious() }
                    }

                if isSearchingOlder {
                    ProgressView().scaleEffect(0.65).tint(p.textMuted)
                }

                if !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    let ordinal = totalMatches > 0 ? currentIndex + 1 : 0
                    Text("\(ordinal)/\(totalMatches)")
                        .font(.system(size: 12, weight: .medium).monospacedDigit())
                        .foregroundStyle(totalMatches == 0 && !isSearchingOlder ? p.danger : p.textMuted)

                    Button {
                        query = ""
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 9, weight: .bold))
                            .foregroundStyle(p.textSecondary)
                            .frame(width: 18, height: 18)
                            .background(p.bgSurface2)
                            .clipShape(Circle())
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 10)
            .frame(height: 36)
            .background(p.bgCard)
            .clipShape(Capsule())
            .overlay(Capsule().stroke(p.border, lineWidth: RokBotSize.border))

            Button {
                RokBotHaptics.tick()
                onStepPrevious()
            } label: {
                Image(systemName: "chevron.up")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(canStep ? p.textPrimary : p.textMuted.opacity(0.4))
                    .frame(width: 32, height: 32)
                    .background(p.bgCard)
                    .clipShape(Circle())
                    .overlay(Circle().stroke(p.border, lineWidth: RokBotSize.border))
            }
            .buttonStyle(.plain)
            .disabled(!canStep)
            .accessibilityLabel(L10n.t("上一条匹配", "Previous match"))

            Button {
                RokBotHaptics.tick()
                onStepNext()
            } label: {
                Image(systemName: "chevron.down")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(canStep ? p.textPrimary : p.textMuted.opacity(0.4))
                    .frame(width: 32, height: 32)
                    .background(p.bgCard)
                    .clipShape(Circle())
                    .overlay(Circle().stroke(p.border, lineWidth: RokBotSize.border))
            }
            .buttonStyle(.plain)
            .disabled(!canStep)
            .accessibilityLabel(L10n.t("下一条匹配", "Next match"))

            Button {
                RokBotHaptics.tick()
                isFocused = false
                onClose()
            } label: {
                Text(L10n.t("完成", "Done"))
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(accent)
                    .padding(.horizontal, 4)
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 7)
        .background(p.bgHeader)
        .overlay(alignment: .bottom) {
            Rectangle().fill(p.border).frame(height: RokBotSize.divider)
        }
        .onAppear {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) {
                isFocused = true
            }
        }
    }
}

// MARK: - Sticky Failed-Sends Banner above Composer

private struct FailedSendsBanner: View {
    let count: Int
    let firstError: String?
    let onJump: () -> Void
    let onRetryAll: () -> Void
    let onDiscardAll: () -> Void

    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        HStack(spacing: 8) {
            Button(action: onJump) {
                HStack(spacing: 6) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.system(size: 13))
                    VStack(alignment: .leading, spacing: 1) {
                        Text(L10n.t("\(count) 条消息发送失败", "\(count) failed to send"))
                            .font(.system(size: 12.5, weight: .semibold))
                        if let firstError, !firstError.isEmpty {
                            Text(firstError)
                                .font(.system(size: 11))
                                .lineLimit(1)
                                .opacity(0.85)
                        }
                    }
                }
                .foregroundStyle(p.danger)
            }
            .buttonStyle(.plain)

            Spacer(minLength: 4)

            Button(L10n.t("全部重试", "Retry all"), action: onRetryAll)
                .font(.system(size: 12, weight: .bold))
                .foregroundStyle(p.blueAccent)
                .buttonStyle(.plain)

            Button(L10n.t("丢弃", "Discard"), action: onDiscardAll)
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(p.danger)
                .buttonStyle(.plain)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(p.danger.opacity(0.10))
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(p.danger.opacity(0.3), lineWidth: 1))
        .padding(.horizontal, 12)
        .padding(.bottom, 6)
    }
}

private struct OfflineConnectionBanner: View {
    let state: SSEConnectionState
    var isManualReconnecting: Bool = false
    var lastError: String? = nil
    let palette: RokBotPalette
    let onRetry: () -> Void
    var onOpenDiagnostics: (() -> Void)? = nil

    var body: some View {
        let isReconnecting = isManualReconnecting || (state == .connecting)
        let errText = isManualReconnecting ? nil : lastError
        let hasErr = (errText?.isEmpty == false)
        let tint = hasErr ? palette.danger : palette.warning
        HStack(spacing: 8) {
            if isReconnecting {
                ProgressView()
                    .scaleEffect(0.72)
                    .tint(palette.warning)
            } else {
                Image(systemName: hasErr ? "exclamationmark.triangle.fill" : "wifi.slash")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(tint)
            }
            VStack(alignment: .leading, spacing: 1.5) {
                Text(isReconnecting
                     ? L10n.t("正在重新连接…", "Reconnecting…")
                     : (hasErr
                        ? L10n.t("仍未连接到 Host", "Still not connected")
                        : L10n.t("连接已断开，消息将在恢复后同步", "Offline · Reconnect to sync")))
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundStyle(palette.textPrimary)
                    .lineLimit(1)
                if let errText, !errText.isEmpty {
                    Text(errText)
                        .font(.system(size: 11))
                        .foregroundStyle(palette.danger)
                        .lineLimit(2)
                }
            }
            Spacer(minLength: 4)
            if let onOpenDiagnostics {
                Button(L10n.t("诊断", "Diag"), action: onOpenDiagnostics)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(palette.blueAccent)
                    .buttonStyle(.plain)
            }
            Button(isManualReconnecting ? L10n.t("重连中…", "Retrying…") : L10n.t("重试", "Retry"), action: onRetry)
                .disabled(isManualReconnecting)
                .font(.system(size: 12, weight: .bold))
                .foregroundStyle(isManualReconnecting ? tint.opacity(0.6) : palette.blueAccent)
                .buttonStyle(.plain)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(tint.opacity(0.10))
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(tint.opacity(0.3), lineWidth: 1))
        .padding(.horizontal, 12)
        .padding(.bottom, 6)
    }
}

private struct ReadAloudMiniBar: View {
    let isLoading: Bool
    let isPlaying: Bool
    let label: String?
    let palette: RokBotPalette
    let onTogglePause: () -> Void
    let onStop: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            if isLoading {
                ProgressView()
                    .scaleEffect(0.75)
                    .tint(palette.blueAccent)
            } else {
                Image(systemName: isPlaying ? "speaker.wave.2.fill" : "speaker.wave.2")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(palette.blueAccent)
            }

            VStack(alignment: .leading, spacing: 1) {
                Text(isLoading
                     ? L10n.t("正在合成语音…", "Synthesizing audio…")
                     : (isPlaying ? L10n.t("正在朗读", "Reading aloud") : L10n.t("已暂停朗读", "Paused")))
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(palette.blueAccent)
                if let label, !label.isEmpty {
                    Text(label)
                        .font(.system(size: 12))
                        .foregroundStyle(palette.textSecondary)
                        .lineLimit(1)
                }
            }

            Spacer(minLength: 4)

            if !isLoading {
                Button(action: onTogglePause) {
                    Image(systemName: isPlaying ? "pause.fill" : "play.fill")
                        .font(.system(size: 13, weight: .bold))
                        .foregroundStyle(palette.textPrimary)
                        .frame(width: 30, height: 30)
                        .background(palette.bgSurface2)
                        .clipShape(Circle())
                }
                .buttonStyle(RokBotTactileButtonStyle())
                .accessibilityLabel(isPlaying ? L10n.t("暂停", "Pause") : L10n.t("继续", "Resume"))
            }

            Button(action: onStop) {
                Image(systemName: "xmark")
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(palette.textSecondary)
                    .frame(width: 30, height: 30)
                    .background(palette.bgSurface2)
                    .clipShape(Circle())
            }
            .buttonStyle(RokBotTactileButtonStyle())
            .accessibilityLabel(L10n.t("停止朗读", "Stop reading aloud"))
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 7)
        .background(palette.bgCard)
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(palette.border, lineWidth: 1))
        .shadow(color: palette.shadowAmbient, radius: 4, y: 2)
        .padding(.horizontal, 12)
        .padding(.bottom, 6)
    }
}

private struct DictationPillBar: View {
    let level: Float
    let durationSec: TimeInterval
    let isPaused: Bool
    let isTranscribing: Bool
    let isHoldMode: Bool
    let isLockedMode: Bool
    let dragTranslation: CGSize
    let accentColor: Color
    let onAccentColor: Color
    let palette: RokBotPalette
    let onTogglePause: () -> Void
    let onCancel: () -> Void
    let onSend: () -> Void

    @State private var history: [Float] = Array(repeating: 0.14, count: 24)
    @State private var dotPulse = false

    private var isCancellingGesture: Bool {
        isHoldMode && dragTranslation.width <= -50
    }

    private var isLockHoverGesture: Bool {
        isHoldMode && dragTranslation.height <= -32 && dragTranslation.width > -45
    }

    var body: some View {
        HStack(spacing: 10) {
            if !isTranscribing {
                Button(action: onCancel) {
                    Image(systemName: isLockedMode ? "trash" : "xmark")
                        .font(.system(size: 13.5, weight: .bold))
                        .foregroundStyle(isCancellingGesture ? .white : (isLockedMode ? palette.danger : palette.textSecondary))
                        .frame(width: 34, height: 34)
                        .background(isCancellingGesture ? palette.danger : (isLockedMode ? palette.danger.opacity(0.12) : palette.bgSurface2))
                        .clipShape(Circle())
                }
                .buttonStyle(RokBotTactileButtonStyle())
                .accessibilityLabel(L10n.t("删除录音", "Delete recording"))
            } else {
                ProgressView()
                    .scaleEffect(0.78)
                    .frame(width: 34, height: 34)
            }

            VStack(alignment: .leading, spacing: 2) {
                if isTranscribing {
                    Text(L10n.t("正在识别语音…", "Transcribing…"))
                        .font(.system(size: 13.5, weight: .medium))
                        .foregroundStyle(palette.textSecondary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                } else {
                    HStack(spacing: 7) {
                        Circle()
                            .fill(isPaused ? palette.textMuted : palette.danger)
                            .frame(width: 8, height: 8)
                            .scaleEffect(isPaused ? 1.0 : (dotPulse ? 1.18 : 0.78))
                            .opacity(isPaused ? 0.6 : (dotPulse ? 1.0 : 0.45))

                        HStack(spacing: 2.5) {
                            ForEach(Array(history.enumerated()), id: \.offset) { _, val in
                                Capsule(style: .continuous)
                                    .fill(isCancellingGesture ? palette.danger : (isPaused ? palette.textMuted : accentColor))
                                    .frame(width: 2.5, height: max(4, CGFloat(isPaused ? 0.14 : val) * 20))
                            }
                        }
                    }
                    .frame(height: 22)
                    .frame(maxWidth: .infinity, alignment: .leading)

                    if isHoldMode && !isLockedMode {
                        Text(
                            isCancellingGesture
                            ? L10n.t("松开取消", "Release to cancel")
                            : (isLockHoverGesture
                               ? L10n.t("继续上滑锁定免提", "Slide up to lock hands-free")
                               : L10n.t("← 左滑取消 · ↑ 上滑锁定", "← Slide to cancel · ↑ Slide up to lock"))
                        )
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(isCancellingGesture ? palette.danger : (isLockHoverGesture ? accentColor : palette.textMuted))
                    }
                }
            }

            Text(formatShortClock(durationSec))
                .font(.system(size: 12, weight: .semibold, design: .monospaced))
                .monospacedDigit()
                .foregroundStyle(isCancellingGesture ? palette.danger : palette.textSecondary)

            if !isTranscribing && isLockedMode {
                Button(action: onTogglePause) {
                    Image(systemName: isPaused ? "play.fill" : "pause.fill")
                        .font(.system(size: 13, weight: .bold))
                        .foregroundStyle(palette.textPrimary)
                        .frame(width: 34, height: 34)
                        .background(palette.bgSurface2)
                        .clipShape(Circle())
                }
                .buttonStyle(RokBotTactileButtonStyle())
                .accessibilityLabel(isPaused ? L10n.t("继续录音", "Resume recording") : L10n.t("暂停录音", "Pause recording"))

                Button(action: onSend) {
                    Image(systemName: "arrow.up")
                        .font(.system(size: 15, weight: .bold))
                        .foregroundStyle(onAccentColor)
                        .frame(width: 36, height: 36)
                        .background(accentColor)
                        .clipShape(Circle())
                }
                .buttonStyle(RokBotTactileButtonStyle())
                .accessibilityLabel(L10n.t("发送语音", "Send recording"))
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .frame(minHeight: 50)
        .background(
            ZStack {
                palette.bgCard
                if isCancellingGesture {
                    LinearGradient(
                        colors: [palette.danger.opacity(0.24), palette.danger.opacity(0.08)],
                        startPoint: .leading,
                        endPoint: .trailing
                    )
                }
            }
        )
        .clipShape(RoundedRectangle(cornerRadius: 25, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 25, style: .continuous)
                .stroke(isCancellingGesture ? palette.danger.opacity(0.75) : palette.glassStroke, lineWidth: isCancellingGesture ? 1.2 : 0.9)
        )
        .shadow(color: palette.shadowAmbient, radius: 6, y: 2)
        .onAppear {
            withAnimation(.easeInOut(duration: 0.72).repeatForever(autoreverses: true)) {
                dotPulse = true
            }
        }
        .onChange(of: level) { _, newLevel in
            guard !isPaused else { return }
            var next = history
            if !next.isEmpty { next.removeFirst() }
            next.append(max(0.12, newLevel))
            history = next
        }
    }
}

private struct MentionAwareComposerTextView: UIViewRepresentable {
    let text: String
    let editorIdentity: ObjectIdentifier
    let externalTextRevision: Int
    let caretRequestRevision: Int
    @Binding var caretUTF16Offset: Int
    @Binding var hasMarkedText: Bool
    @Binding var isFocused: Bool
    @Binding var measuredHeight: CGFloat
    let maxVisibleLines: Int
    let accentColor: UIColor
    let textColor: UIColor
    let onTextChangeFromEditor: (String) -> Void
    let onTabAcceptGhost: () -> Bool

    func makeCoordinator() -> Coordinator {
        Coordinator(self)
    }

    func makeUIView(context: Context) -> ComposerUITextView {
        let tv = ComposerUITextView()
        tv.delegate = context.coordinator
        tv.onTabAcceptGhost = onTabAcceptGhost
        tv.backgroundColor = .clear
        tv.textContainerInset = UIEdgeInsets(top: 8, left: 0, bottom: 8, right: 0)
        tv.textContainer.lineFragmentPadding = 0
        let baseFont = UIFont.systemFont(ofSize: RokBotType.inputSize)
        let boldFont = UIFont.systemFont(ofSize: RokBotType.inputSize, weight: .semibold)
        tv.font = baseFont
        tv.textColor = textColor
        tv.tintColor = accentColor
        tv.typingAttributes = [.font: baseFont, .foregroundColor: textColor]
        tv.isScrollEnabled = false
        tv.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        tv.setContentHuggingPriority(.defaultLow, for: .horizontal)

        context.coordinator.isSyncingFromSwiftUI = true
        defer { context.coordinator.isSyncingFromSwiftUI = false }

        let action = context.coordinator.syncTracker.evaluateUpdate(
            editorIdentity: editorIdentity,
            externalTextRevision: externalTextRevision,
            caretRequestRevision: caretRequestRevision,
            incomingText: text,
            requestedCaretUTF16Offset: caretUTF16Offset
        )
        if !text.isEmpty {
            tv.text = text
            ComposerTextHighlighter.applyAttributesIfNeeded(
                to: tv,
                accentColor: accentColor,
                textColor: textColor,
                baseFont: baseFont,
                boldFont: boldFont
            )
            if action.shouldUpdateCaret {
                ComposerTextSelectionHelper.setCaretIfNeeded(tv, utf16Offset: action.targetCaretUTF16Offset)
            }
        }
        context.coordinator.lastAccentColor = accentColor
        context.coordinator.lastTextColor = textColor
        context.coordinator.lastMaxVisibleLines = maxVisibleLines
        context.coordinator.lastMeasuredText = text
        return tv
    }

    func updateUIView(_ uiView: ComposerUITextView, context: Context) {
        let coordinator = context.coordinator
        coordinator.parent = self
        uiView.onTabAcceptGhost = onTabAcceptGhost
        uiView.tintColor = accentColor

        let baseFont = UIFont.systemFont(ofSize: RokBotType.inputSize)
        let boldFont = UIFont.systemFont(ofSize: RokBotType.inputSize, weight: .semibold)

        if uiView.markedTextRange == nil && hasMarkedText {
            DispatchQueue.main.async {
                if uiView.markedTextRange == nil && hasMarkedText {
                    hasMarkedText = false
                }
            }
        }

        let syncAction = coordinator.syncTracker.evaluateUpdate(
            editorIdentity: editorIdentity,
            externalTextRevision: externalTextRevision,
            caretRequestRevision: caretRequestRevision,
            incomingText: text,
            requestedCaretUTF16Offset: caretUTF16Offset
        )

        if syncAction.shouldReplaceText || syncAction.shouldUpdateCaret {
            coordinator.isSyncingFromSwiftUI = true
            defer { coordinator.isSyncingFromSwiftUI = false }

            if syncAction.shouldReplaceText {
                if uiView.markedTextRange != nil {
                    uiView.unmarkText()
                }
                if (uiView.text ?? "") != text {
                    uiView.text = text
                }
                ComposerTextHighlighter.applyAttributesIfNeeded(
                    to: uiView,
                    accentColor: accentColor,
                    textColor: textColor,
                    baseFont: baseFont,
                    boldFont: boldFont
                )
                if uiView.markedTextRange == nil && hasMarkedText {
                    DispatchQueue.main.async {
                        if uiView.markedTextRange == nil && hasMarkedText {
                            hasMarkedText = false
                        }
                    }
                }
            }

            if syncAction.shouldUpdateCaret && uiView.markedTextRange == nil {
                ComposerTextSelectionHelper.setCaretIfNeeded(uiView, utf16Offset: syncAction.targetCaretUTF16Offset)
                let liveCaret = ComposerTextSelectionHelper.currentCaretUTF16Offset(in: uiView)
                if caretUTF16Offset != liveCaret {
                    DispatchQueue.main.async {
                        if uiView.markedTextRange == nil {
                            caretUTF16Offset = ComposerTextSelectionHelper.currentCaretUTF16Offset(in: uiView)
                        }
                    }
                }
            }
        } else if uiView.markedTextRange == nil {
            let colorsChanged = !ComposerTextHighlighter.colorsEqual(
                coordinator.lastAccentColor,
                accentColor,
                traitCollection: uiView.traitCollection
            ) || !ComposerTextHighlighter.colorsEqual(
                coordinator.lastTextColor,
                textColor,
                traitCollection: uiView.traitCollection
            )
            if colorsChanged {
                ComposerTextHighlighter.applyAttributesIfNeeded(
                    to: uiView,
                    accentColor: accentColor,
                    textColor: textColor,
                    baseFont: baseFont,
                    boldFont: boldFont
                )
            }
        }
        coordinator.lastAccentColor = accentColor
        coordinator.lastTextColor = textColor

        let maxLinesChanged = coordinator.lastMaxVisibleLines != maxVisibleLines
        coordinator.lastMaxVisibleLines = maxVisibleLines

        if isFocused && !uiView.isFirstResponder {
            DispatchQueue.main.async {
                guard self.isFocused, !uiView.isFirstResponder, uiView.window != nil else { return }
                uiView.becomeFirstResponder()
            }
        } else if !isFocused && uiView.isFirstResponder {
            DispatchQueue.main.async {
                guard !self.isFocused, uiView.isFirstResponder else { return }
                uiView.resignFirstResponder()
            }
        }

        let liveText = uiView.text ?? ""
        let currentWidth = uiView.bounds.width
        let needsMeasure = coordinator.lastMeasuredText != liveText
            || abs(coordinator.lastMeasuredWidth - currentWidth) > 0.5
            || maxLinesChanged
        if needsMeasure {
            coordinator.lastMeasuredText = liveText
            coordinator.lastMeasuredWidth = currentWidth
            DispatchQueue.main.async {
                recomputeHeight(uiView)
            }
        }
    }

    private func recomputeHeight(_ uiView: UITextView) {
        let width = max(120, uiView.bounds.width > 10 ? uiView.bounds.width : 240)
        let fitting = uiView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height
        let lineHeight = UIFont.systemFont(ofSize: RokBotType.inputSize).lineHeight
        let insets = uiView.textContainerInset.top + uiView.textContainerInset.bottom
        let maxHeight = lineHeight * CGFloat(max(1, maxVisibleLines)) + insets
        let target = max(36, min(fitting, maxHeight))
        uiView.isScrollEnabled = fitting > maxHeight + 1
        if abs(measuredHeight - target) > 0.5 {
            measuredHeight = target
        }
    }

    final class ComposerUITextView: UITextView {
        var onTabAcceptGhost: (() -> Bool)?

        override var keyCommands: [UIKeyCommand]? {
            [
                UIKeyCommand(input: "\t", modifierFlags: [], action: #selector(handleTabKey))
            ]
        }

        @objc private func handleTabKey() {
            _ = onTabAcceptGhost?()
        }
    }

    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: MentionAwareComposerTextView
        var syncTracker = ComposerExternalSyncTracker()
        var isSyncingFromSwiftUI: Bool = false
        var selectionSyncToken: UInt64 = 0
        var lastMaxVisibleLines: Int = 4
        var lastMeasuredText: String = "\u{0}"
        var lastMeasuredWidth: CGFloat = -1
        var lastAccentColor: UIColor?
        var lastTextColor: UIColor?

        init(_ parent: MentionAwareComposerTextView) {
            self.parent = parent
            self.lastMaxVisibleLines = parent.maxVisibleLines
        }

        func textViewDidBeginEditing(_ textView: UITextView) {
            if !parent.isFocused {
                parent.isFocused = true
            }
        }

        func textViewDidEndEditing(_ textView: UITextView) {
            selectionSyncToken &+= 1
            if parent.hasMarkedText {
                parent.hasMarkedText = false
            }
            if parent.isFocused {
                parent.isFocused = false
            }
        }

        func textViewDidChange(_ textView: UITextView) {
            guard !isSyncingFromSwiftUI else { return }
            selectionSyncToken &+= 1

            let composing = textView.markedTextRange != nil
            if parent.hasMarkedText != composing {
                parent.hasMarkedText = composing
            }

            let liveCaret = ComposerTextSelectionHelper.currentCaretUTF16Offset(in: textView)
            if parent.caretUTF16Offset != liveCaret {
                parent.caretUTF16Offset = liveCaret
            }

            let current = textView.text ?? ""
            lastMeasuredText = current
            lastMeasuredWidth = textView.bounds.width

            guard !composing else {
                parent.recomputeHeight(textView)
                return
            }

            parent.onTextChangeFromEditor(current)

            let baseFont = UIFont.systemFont(ofSize: RokBotType.inputSize)
            let boldFont = UIFont.systemFont(ofSize: RokBotType.inputSize, weight: .semibold)
            ComposerTextHighlighter.applyAttributesIfNeeded(
                to: textView,
                accentColor: parent.accentColor,
                textColor: parent.textColor,
                baseFont: baseFont,
                boldFont: boldFont
            )
            parent.recomputeHeight(textView)
        }

        func textViewDidChangeSelection(_ textView: UITextView) {
            guard !isSyncingFromSwiftUI else { return }
            selectionSyncToken &+= 1
            let token = selectionSyncToken
            DispatchQueue.main.async { [weak self, weak textView] in
                guard let self, let textView, self.selectionSyncToken == token else { return }
                let liveComposing = textView.markedTextRange != nil
                if self.parent.hasMarkedText != liveComposing {
                    self.parent.hasMarkedText = liveComposing
                }
                let liveCaret = ComposerTextSelectionHelper.currentCaretUTF16Offset(in: textView)
                if self.parent.caretUTF16Offset != liveCaret {
                    self.parent.caretUTF16Offset = liveCaret
                }
            }
        }
    }
}

private struct FullScreenMessageReaderSheet: View {
    let entry: TranscriptEntry
    let knownBots: [AgentSummary]
    let onTapBot: (AgentSummary) -> Void
    let onOpenDeepLink: (URL) -> Void
    let onReadAloud: () -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme
    @State private var copied = false

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        NavigationStack {
            ScrollView {
                MarkdownRenderer(
                    text: entry.content ?? "",
                    textColor: p.textPrimary,
                    accentColor: p.blueAccent,
                    surfaceColor: p.bgSurface2,
                    borderColor: p.border,
                    knownBots: knownBots,
                    onTapBotMention: onTapBot,
                    onOpenDeepLink: onOpenDeepLink
                )
                .padding(18)
            }
            .background(p.bgPaper.ignoresSafeArea())
            .navigationTitle(L10n.t("全屏阅读", "Message Reader"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.t("关闭", "Close")) { dismiss() }
                }
                ToolbarItemGroup(placement: .topBarTrailing) {
                    if entry.role != "user" {
                        Button {
                            RokBotHaptics.lightClick()
                            onReadAloud()
                        } label: {
                            Image(systemName: "speaker.wave.2")
                        }
                    }
                    Button {
                        RokBotHaptics.confirm()
                        UIPasteboard.general.string = entry.content ?? ""
                        copied = true
                    } label: {
                        Image(systemName: copied ? "checkmark" : "doc.on.doc")
                    }
                }
            }
        }
    }
}

private struct MultiSelectForwardTargetSheet: View {
    let agents: [AgentSummary]
    let globalStyle: BotAvatarStyle
    let http: RokBotHTTPClient
    let memberAvatars: (AgentSummary) -> [AgentSummary]
    let onPick: (AgentSummary) -> Void

    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                ForEach(agents) { target in
                    Button {
                        RokBotHaptics.lightClick()
                        onPick(target)
                    } label: {
                        HStack(spacing: 12) {
                            AgentAvatarView(
                                agent: target,
                                members: memberAvatars(target),
                                size: 40,
                                globalStyle: globalStyle,
                                http: http
                            )
                            VStack(alignment: .leading, spacing: 2) {
                                Text(target.name)
                                    .font(.system(size: 16, weight: .semibold))
                                    .foregroundStyle(.primary)
                                if !target.title.isEmpty {
                                    Text(target.title)
                                        .font(.system(size: 13))
                                        .foregroundStyle(.secondary)
                                        .lineLimit(1)
                                }
                            }
                        }
                        .padding(.vertical, 4)
                    }
                }
            }
            .navigationTitle(L10n.t("转发给…", "Forward to…"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.t("取消", "Cancel")) { dismiss() }
                }
            }
        }
    }
}

// MARK: - In-Transcript Bottom-Left Living Bot Activity Row (28pt mark + 25+ semantic shimmer labels + elapsed timer)

private struct ActiveThinkingStatusRow: View {
    let agent: AgentSummary?
    let agentId: String
    let members: [AgentSummary]
    let globalStyle: BotAvatarStyle
    let http: RokBotHTTPClient
    let livingState: ActivityLivingState
    var isRunning: Bool = true
    let toolName: String?
    var activeProgress: AgentActiveProgress? = nil
    let startedAt: Date
    let isOccluded: Bool
    let palette: RokBotPalette
    var onTap: (() -> Void)? = nil

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var pokeScale: CGFloat = 1.0
    @State private var pokeBounceNonce: Int = 0
    @State private var markArrived: Bool = false

    private static let genericWorkingLabelsZh = [
        "正在一点点推进…",
        "正在整理思路…",
        "正在处理你的请求…",
        "马上就好…",
    ]
    private static let genericWorkingLabelsEn = [
        "Chipping away…",
        "Working on it…",
        "Putting pieces together…",
        "Almost there…",
    ]
    private static let thinkingLabelsZh = [
        "正在深度思考…",
        "正在推演方案…",
        "正在权衡细节…",
    ]
    private static let thinkingLabelsEn = [
        "Thinking deeply…",
        "Reasoning through options…",
        "Weighing details…",
    ]

    private func semanticLabel(elapsedSeconds: Int) -> String {
        switch livingState {
        case .turnFailed:
            return L10n.t("这一轮遇到了一点问题", "Turn ran into an issue")
        case .needsYou:
            return L10n.t("等待你的确认…", "Needs your input…")
        case .typing:
            return L10n.t("正在输入回复…", "Typing reply…")
        default:
            break
        }
        if !isRunning, let prog = activeProgress,
           max(prog.runningWorkers + prog.runningJobs, prog.workersPreview.count) > 0 {
            if let raw = prog.workersPreview.first?.activity.flatMap({ $0.isEmpty ? nil : $0 })
                ?? prog.currentStep.flatMap({ $0.isEmpty ? nil : $0 }),
               let humanized = TaskDescriptionFormatter.humanizeTaskStep(raw, isChinese: L10n.isChinese) {
                let clean = humanized.trimmingCharacters(in: .whitespacesAndNewlines)
                    .trimmingCharacters(in: CharacterSet(charactersIn: "…."))
                if !clean.isEmpty {
                    if L10n.isChinese && !clean.hasPrefix("正在") && !clean.hasPrefix("在") && !clean.hasPrefix("等待") {
                        return "正在\(clean)…"
                    }
                    return "\(clean)…"
                }
            }
            return L10n.t("正在处理中…", "Working on it…")
        }
        if let raw = toolName?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !raw.isEmpty {
            // 25+ semantic tool shimmer labels
            if raw.contains("web_search") || raw.contains("search_web") || raw == "search" {
                return L10n.t("正在检索网页…", "Searching the web…")
            }
            if raw.contains("fetch") || raw.contains("read_url") || raw.contains("webpage") || raw.contains("crawl") {
                return L10n.t("正在阅读网页…", "Reading webpage…")
            }
            if raw.contains("browser") || raw.contains("navigate") || raw.contains("playwright") {
                return L10n.t("正在操作浏览器…", "Using browser…")
            }
            if raw.contains("read_file") || raw.contains("view_file") || raw.contains("cat") {
                return L10n.t("正在读取文件…", "Reading file…")
            }
            if raw.contains("write_file") || raw.contains("create_file") {
                return L10n.t("正在写入文件…", "Writing file…")
            }
            if raw.contains("edit_file") || raw.contains("replace") || raw.contains("patch") {
                return L10n.t("正在修改文件…", "Editing file…")
            }
            if raw.contains("list_dir") || raw.contains("find_by") || raw.contains("glob") || raw.contains("ls") {
                return L10n.t("正在浏览目录…", "Listing files…")
            }
            if raw.contains("grep") || raw.contains("ripgrep") || raw.contains("search_code") {
                return L10n.t("正在搜索代码…", "Searching code…")
            }
            if raw.contains("organize") || raw.contains("move_file") || raw.contains("rename") {
                return L10n.t("正在整理文件…", "Organizing files…")
            }
            if raw.contains("shell") || raw.contains("bash") || raw.contains("exec") || raw.contains("run_command") || raw.contains("terminal") {
                return L10n.t("正在运行命令…", "Running command…")
            }
            if raw.contains("python") || raw.contains("node") || raw.contains("code_eval") || raw.contains("sandbox") {
                return L10n.t("正在执行代码…", "Executing code…")
            }
            if raw.contains("computer_observe") || raw.contains("cua_screenshot") || raw.contains("screenshot") {
                return L10n.t("正在查看屏幕…", "Capturing screen…")
            }
            if raw.contains("computer_zoom") || raw.contains("cua_zoom") {
                return L10n.t("正在放大查看细节…", "Zooming screen region…")
            }
            if raw.contains("cua_ui_tree") || raw.contains("accessibility") {
                return L10n.t("正在读取界面结构…", "Inspecting UI tree…")
            }
            if raw.contains("computer_act") || raw.contains("computer_window") || raw.contains("computer_displays") || raw.contains("computer_permissions") || raw.contains("cua_click") || raw.contains("cua_type") || raw.contains("cua_hotkey") || raw.contains("cua_scroll") || raw.contains("cua_") {
                return L10n.t("正在操控桌面…", "Controlling desktop…")
            }
            if raw.contains("image") || raw.contains("dall") || raw.contains("avatar") {
                return L10n.t("正在生成图片…", "Generating image…")
            }
            if raw.contains("video") {
                return L10n.t("正在生成视频…", "Generating video…")
            }
            if raw.contains("speech") || raw.contains("tts") || raw.contains("audio") || raw.contains("transcribe") {
                return L10n.t("正在处理语音…", "Processing audio…")
            }
            if raw.contains("message_agent") || raw.contains("delegate") || raw.contains("spawn") || raw.contains("subagent") {
                return L10n.t("正在联系其他 Bot…", "Coordinating with Bot…")
            }
            if raw.contains("memory") || raw.contains("recall") {
                return L10n.t("正在检索记忆…", "Recalling memory…")
            }
            if raw.contains("sql") || raw.contains("db") || raw.contains("query") {
                return L10n.t("正在查询数据…", "Querying database…")
            }
            if raw.contains("git") {
                return L10n.t("正在检查 Git 状态…", "Inspecting Git…")
            }
            if raw.contains("canvas") {
                return L10n.t("正在生成画布…", "Building canvas…")
            }
            if raw.contains("calendar") || raw.contains("schedule") || raw.contains("automation") || raw.contains("routine") {
                return L10n.t("正在安排日程任务…", "Scheduling task…")
            }
            if raw.contains("mail") || raw.contains("email") || raw.contains("gmail") {
                return L10n.t("正在处理邮件…", "Handling email…")
            }
            if raw.contains("emit_widget") || raw.contains("emit_user_form") {
                return L10n.t("正在准备确认卡片…", "Preparing prompt card…")
            }
            if raw.contains("mcp") || raw.contains("connector") {
                return L10n.t("正在调用连接器…", "Calling connector…")
            }
            // Fall back to curated semantic status copy rather than exposing raw tool identifiers
        }

        switch livingState {
        case .spawning:
            return L10n.t("正在启动…", "Starting up…")
        case .thinking:
            let pool = L10n.isChinese ? Self.thinkingLabelsZh : Self.thinkingLabelsEn
            return pool[(elapsedSeconds / 4) % pool.count]
        case .typing:
            return L10n.t("正在输入…", "Typing…")
        case .needsYou:
            return L10n.t("等待你的确认…", "Waiting for you…")
        case .turnFailed:
            return L10n.t("运行遇到问题", "Run failed")
        case .working:
            if let prog = activeProgress,
               let raw = prog.workersPreview.first?.activity.flatMap({ $0.isEmpty ? nil : $0 })
                   ?? prog.currentStep.flatMap({ $0.isEmpty ? nil : $0 }),
               let humanized = TaskDescriptionFormatter.humanizeTaskStep(raw, isChinese: L10n.isChinese) {
                let clean = humanized.trimmingCharacters(in: .whitespacesAndNewlines)
                    .trimmingCharacters(in: CharacterSet(charactersIn: "…."))
                if !clean.isEmpty {
                    if L10n.isChinese && !clean.hasPrefix("正在") && !clean.hasPrefix("在") && !clean.hasPrefix("等待") {
                        return "正在\(clean)"
                    }
                    return clean
                }
            }
            let pool = L10n.isChinese ? Self.genericWorkingLabelsZh : Self.genericWorkingLabelsEn
            return pool[(elapsedSeconds / 5) % pool.count]
        }
    }

    private var stateBadgeDotColor: Color? {
        switch livingState {
        case .needsYou: return palette.warning
        case .turnFailed: return palette.danger
        default: return nil
        }
    }

    private var mappedBotLivingState: BotLivingState {
        switch livingState {
        case .spawning: return .spawning
        case .thinking: return .thinking
        case .typing: return .streaming
        case .needsYou: return .waiting
        case .turnFailed: return .idle
        case .working:
            if let raw = toolName?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
               raw.contains("search") || raw.contains("grep") || raw.contains("fetch") || raw.contains("web") {
                return .searching
            }
            return .thinking
        }
    }

    var body: some View {
        Button {
            RokBotHaptics.tick()
            pokeBounceNonce += 1
            withAnimation(.spring(response: 0.24, dampingFraction: 0.45)) {
                pokeScale = 1.18
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.16) {
                withAnimation(.spring(response: 0.30, dampingFraction: 0.62)) {
                    pokeScale = 1.0
                }
            }
            onTap?()
        } label: {
            HStack(spacing: 12) {
                ZStack(alignment: .bottomTrailing) {
                    if let agent, (agent.avatarDataUrl?.isEmpty == false || agent.avatarUrl?.isEmpty == false || (agent.avatarVersion.map { let v = $0.trimmingCharacters(in: .whitespacesAndNewlines); return !v.isEmpty && v != "0" && v.lowercased() != "null" } ?? false) || agent.isGroup) {
                        AgentAvatarView(
                            agent: agent,
                            members: members,
                            size: 28,
                            showRunningDot: false,
                            globalStyle: globalStyle,
                            http: http,
                            livingState: mappedBotLivingState,
                            pokeCount: pokeBounceNonce
                        )
                    } else {
                        RokBotLivingAvatar(
                            style: agent?.explicitAvatarStyle ?? globalStyle,
                            seed: agent?.id ?? agentId,
                            name: agent?.name ?? agentId,
                            shape: agent?.avatarShape ?? "blob",
                            accentHex: agent?.avatarColor,
                            size: 28,
                            isActive: !isOccluded && livingState != .turnFailed,
                            livingState: mappedBotLivingState,
                            pokeCount: pokeBounceNonce
                        )
                    }
                    if let dotColor = stateBadgeDotColor {
                        Circle()
                            .fill(dotColor)
                            .frame(width: 8, height: 8)
                            .overlay(Circle().stroke(palette.bgPaper, lineWidth: 1.5))
                    }
                }
                .scaleEffect(markArrived ? pokeScale : 0.68)
                .opacity(markArrived ? 1.0 : 0.0)
                .onAppear {
                    withAnimation(.spring(response: 0.34, dampingFraction: 0.72)) {
                        markArrived = true
                    }
                }

                TimelineView(.periodic(from: startedAt, by: 1.0)) { timeline in
                    let elapsed = max(0, Int(timeline.date.timeIntervalSince(startedAt)))
                    let label = semanticLabel(elapsedSeconds: elapsed)

                    HStack(spacing: 6) {
                        if reduceMotion || isOccluded {
                            Text(label)
                                .font(.system(size: 14, weight: .medium))
                                .foregroundStyle(palette.textSecondary)
                                .lineLimit(1)
                        } else {
                            GPUShimmerLabel(
                                text: label,
                                font: .system(size: 14, weight: .medium),
                                baseColor: palette.textSecondary.opacity(0.62),
                                highlightColor: palette.textPrimary.opacity(0.95)
                            )
                        }
                        if let elapsedLabel = ActiveThinkingFormatter.formatElapsed(elapsed) {
                            Text("· \(elapsedLabel)")
                                .font(.system(size: 12.5, weight: .regular, design: .monospaced))
                                .monospacedDigit()
                                .foregroundStyle(palette.textMuted)
                        }
                    }
                }

                Spacer(minLength: 24)
            }
            .padding(.vertical, 4)
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

// MARK: - Link Preview LRU Cache & CardView (`Rich` / `Compact` / `LoadPrompt`)

@MainActor
final class LinkPreviewMemoryCache {
    static let shared = LinkPreviewMemoryCache()
    private struct CacheEntry {
        let data: LinkPreviewData?
        let savedAt: Date
        let failed: Bool
    }
    private var entries: [String: CacheEntry] = [:]
    private var order: [String] = []
    private let maxEntries = 256
    private let ttl: TimeInterval = 24 * 60 * 60

    func get(_ url: String) -> (found: Bool, failed: Bool, data: LinkPreviewData?) {
        guard let entry = entries[url] else { return (false, false, nil) }
        if Date().timeIntervalSince(entry.savedAt) > ttl {
            entries.removeValue(forKey: url)
            order.removeAll { $0 == url }
            return (false, false, nil)
        }
        return (true, entry.failed, entry.data)
    }

    func putSuccess(_ url: String, data: LinkPreviewData) {
        insert(url, entry: CacheEntry(data: data, savedAt: Date(), failed: false))
    }

    func putFailure(_ url: String) {
        insert(url, entry: CacheEntry(data: nil, savedAt: Date(), failed: true))
    }

    func invalidate(_ url: String) {
        entries.removeValue(forKey: url)
        order.removeAll { $0 == url }
    }

    func clearAll() {
        entries.removeAll()
        order.removeAll()
    }

    private func insert(_ url: String, entry: CacheEntry) {
        entries[url] = entry
        order.removeAll { $0 == url }
        order.append(url)
        while order.count > maxEntries {
            let oldest = order.removeFirst()
            entries.removeValue(forKey: oldest)
        }
    }
}

private struct GPUShimmerLabel: View {
    let text: String
    let font: Font
    let baseColor: Color
    let highlightColor: Color

    @State private var shimmerPhase: CGFloat = -1.0

    var body: some View {
        Text(text)
            .font(font)
            .foregroundStyle(baseColor)
            .lineLimit(1)
            .overlay(
                Text(text)
                    .font(font)
                    .foregroundStyle(highlightColor)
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

private enum LinkPreviewExtractor {
    private static let fencedRegex = try? NSRegularExpression(pattern: #"(?s)(```.*?```|~~~.*?~~~)"#)
    private static let loneLinkRegex = try? NSRegularExpression(pattern: #"^\[[^\]\n]+\]\((https?://[^\s<>()]+)\)[.,;:!?。，！？]?$"#, options: [.caseInsensitive])
    private static let bareRegex = try? NSRegularExpression(pattern: #"^(https?://[^\s<>"'`]+)[.,;:!?。，！？]?$"#, options: [.caseInsensitive])
    private static let angleRegex = try? NSRegularExpression(pattern: #"^<(https?://[^\s<>]+)>[.,;:!?。，！？]?$"#, options: [.caseInsensitive])
    private static let selfLinkRegex = try? NSRegularExpression(pattern: #"^\[(https?://[^\s\]<>]+)\]\((https?://[^\s<>()]+)\)[.,;:!?。，！？]?$"#, options: [.caseInsensitive])

    private final class UrlListBox: NSObject {
        let source: String
        let urls: [String]
        init(_ source: String, _ urls: [String]) {
            self.source = source
            self.urls = urls
        }
    }

    nonisolated(unsafe) private static let extractionCache: NSCache<NSString, UrlListBox> = {
        let c = NSCache<NSString, UrlListBox>()
        c.countLimit = 256
        return c
    }()

    static func extractUrls(from raw: String, maxCount: Int = 3) -> [String] {
        guard raw.contains("http://") || raw.contains("https://") else { return [] }
        let canCache = raw.count <= 64_000
        let cacheKey: NSString? = canCache
            ? "\(maxCount)|\(raw.count):\(MarkdownBlockParser.fastHash64(raw))" as NSString
            : nil
        if let cacheKey, let hit = extractionCache.object(forKey: cacheKey), hit.source == raw {
            return hit.urls
        }
        var stripped = raw
        if let fenced = Self.fencedRegex {
            stripped = fenced.stringByReplacingMatches(in: stripped, range: NSRange(stripped.startIndex..., in: stripped), withTemplate: " ")
        }
        func isAllowed(_ candidate: String) -> Bool {
            guard candidate.count >= 10,
                  let url = URL(string: candidate),
                  let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
                  let host = url.host?.lowercased(), !host.isEmpty else { return false }
            if host == "localhost" || host == "127.0.0.1" || host == "::1" || host.hasPrefix("10.") || host.hasPrefix("192.168.") || host.hasPrefix("169.254.") {
                return false
            }
            let lowerPath = url.path.lowercased()
            if lowerPath.contains("/canvas/") || lowerPath.contains("/canvases/") { return false }
            let mediaExts = [".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".mp4", ".mov", ".webm", ".mp3", ".wav"]
            if mediaExts.contains(where: { lowerPath.hasSuffix($0) }) { return false }
            return true
        }
        var out: [String] = []
        var seen = Set<String>()
        let trimChars = CharacterSet(charactersIn: ".,;:!?)]}。，！？")
        let whole = stripped.trimmingCharacters(in: .whitespacesAndNewlines)
        if let loneRe = Self.loneLinkRegex,
           let match = loneRe.firstMatch(in: whole, range: NSRange(whole.startIndex..., in: whole)),
           let r = Range(match.range(at: 1), in: whole) {
            let cleaned = String(whole[r]).trimmingCharacters(in: trimChars)
            let result = isAllowed(cleaned) ? [cleaned] : []
            if let cacheKey { extractionCache.setObject(UrlListBox(raw, result), forKey: cacheKey) }
            return result
        }
        let bareRe = Self.bareRegex
        let angleRe = Self.angleRegex
        let selfRe = Self.selfLinkRegex
        for rawLine in stripped.components(separatedBy: .newlines) {
            let line = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !line.isEmpty else { continue }
            let ns = line as NSString
            let range = NSRange(location: 0, length: ns.length)
            var candidate: String?
            if let m = bareRe?.firstMatch(in: line, range: range) {
                candidate = ns.substring(with: m.range(at: 1))
            } else if let m = angleRe?.firstMatch(in: line, range: range) {
                candidate = ns.substring(with: m.range(at: 1))
            } else if let m = selfRe?.firstMatch(in: line, range: range),
                      ns.substring(with: m.range(at: 1)) == ns.substring(with: m.range(at: 2)) {
                candidate = ns.substring(with: m.range(at: 2))
            }
            if let cleaned = candidate?.trimmingCharacters(in: trimChars), isAllowed(cleaned), seen.insert(cleaned).inserted {
                out.append(cleaned)
                if out.count >= maxCount { break }
            }
        }
        if let cacheKey {
            extractionCache.setObject(UrlListBox(raw, out), forKey: cacheKey)
        }
        return out
    }
}

enum LinkHeroDataURLCache {
    @MainActor private static let cache: NSCache<NSString, UIImage> = {
        let c = NSCache<NSString, UIImage>()
        c.countLimit = 64
        c.totalCostLimit = 24 * 1024 * 1024
        return c
    }()

    @MainActor static func clearAll() {
        cache.removeAllObjects()
    }

    @MainActor static func cached(_ raw: String) -> UIImage? {
        cache.object(forKey: "\(raw.count):\(MarkdownBlockParser.fastHash64(raw))" as NSString)
    }

    @MainActor static func store(_ img: UIImage, for raw: String) {
        let cost = max(1, Int(img.size.width * img.size.height * img.scale * img.scale * 4))
        cache.setObject(img, forKey: "\(raw.count):\(MarkdownBlockParser.fastHash64(raw))" as NSString, cost: cost)
    }

    static func decodeDownsampledAsync(_ raw: String, maxPixelSize: CGFloat = 720) async -> UIImage? {
        if let hit = await MainActor.run(body: { cached(raw) }) {
            return hit
        }
        let decoded = await Task.detached(priority: .utility) {
            DataURLImageDecoder.decodeDownsampled(raw, maxPixelSize: maxPixelSize)
        }.value
        if let decoded {
            await MainActor.run {
                store(decoded, for: raw)
            }
        }
        return decoded
    }

    @MainActor static func decode(_ raw: String) -> UIImage? {
        if let hit = cached(raw) {
            return hit
        }
        guard let img = DataURLImageDecoder.decodeDownsampled(raw, maxPixelSize: 720) else { return nil }
        store(img, for: raw)
        return img
    }
}

private struct LinkPreviewCardView: View {
    let url: String
    let vm: ChatViewModel
    let onCopyUrl: () -> Void
    var fallbackToCompactUrl: Bool = false

    @Environment(\.colorScheme) private var scheme
    @Environment(\.openURL) private var openURL

    private enum LoadState { case idle, loading, loaded(LinkPreviewData), failed }
    @State private var loadState: LoadState

    init(
        url: String,
        vm: ChatViewModel,
        onCopyUrl: @escaping () -> Void,
        fallbackToCompactUrl: Bool = false
    ) {
        self.url = url
        self.vm = vm
        self.onCopyUrl = onCopyUrl
        self.fallbackToCompactUrl = fallbackToCompactUrl
        let cached = LinkPreviewMemoryCache.shared.get(url)
        if cached.found {
            if !cached.failed, let data = cached.data {
                _loadState = State(initialValue: .loaded(data))
            } else {
                _loadState = State(initialValue: .failed)
            }
        } else {
            _loadState = State(initialValue: .idle)
        }
    }

    private var hostname: String {
        if let host = URL(string: url)?.host {
            return host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
        }
        return url
    }

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        Group {
            switch loadState {
            case .loaded(let data):
                let targetUrl = !data.canonicalUrl.isEmpty ? data.canonicalUrl : (!data.url.isEmpty ? data.url : url)
                if let imgUrl = data.imageDataUrl, !imgUrl.isEmpty {
                    richOrCompactFace(data: data, heroRef: imgUrl, targetUrl: targetUrl, palette: p)
                } else {
                    compactFace(data: data, targetUrl: targetUrl, palette: p)
                }
            case .loading:
                loadPromptFace(loading: true, palette: p)
            case .failed:
                if fallbackToCompactUrl {
                    loadPromptFace(loading: false, palette: p)
                }
            case .idle:
                EmptyView()
            }
        }
        .task(id: url) {
            let cached = LinkPreviewMemoryCache.shared.get(url)
            if cached.found {
                if !cached.failed, let data = cached.data {
                    loadState = .loaded(data)
                } else {
                    loadState = .failed
                }
                return
            }
            await ChatScrollActivityMonitor.shared.waitUntilScrollSettles(settleNs: 150_000_000)
            guard !Task.isCancelled else { return }
            await fetch(force: false)
        }
    }

    @ViewBuilder
    private func richOrCompactFace(data: LinkPreviewData, heroRef: String, targetUrl: String, palette p: RokBotPalette) -> some View {
        if let hero = LinkHeroDataURLCache.cached(heroRef) {
            richFace(data: data, hero: hero, targetUrl: targetUrl, palette: p)
        } else if heroRef.hasPrefix("data:") || heroRef.hasPrefix("https://") || heroRef.hasPrefix("http://") {
            LinkRemoteAssetImage(raw: heroRef) { img in
                richFace(data: data, hero: img, targetUrl: targetUrl, palette: p)
            }
        } else {
            compactFace(data: data, targetUrl: targetUrl, palette: p)
        }
    }

    private func fetch(force: Bool) async {
        if force { LinkPreviewMemoryCache.shared.invalidate(url) }
        loadState = .loading
        if let data = await vm.fetchLinkPreview(url: url, cacheOnly: false),
           !data.title.isEmpty || !data.description.isEmpty || !(data.imageDataUrl?.isEmpty ?? true) {
            LinkPreviewMemoryCache.shared.putSuccess(url, data: data)
            InlineLinkFaviconStore.shared.seed(urlString: data.canonicalUrl.isEmpty ? url : data.canonicalUrl, rawFavicon: data.faviconDataUrl)
            loadState = .loaded(data)
        } else {
            LinkPreviewMemoryCache.shared.putFailure(url)
            loadState = .failed
        }
    }

    private func openTarget(_ raw: String) {
        if let safe = ChatViewModel.safeExternalOpenURL(URL(string: raw)) {
            openURL(safe)
        }
    }

    private func richFace(data: LinkPreviewData, hero: UIImage?, targetUrl: String, palette p: RokBotPalette) -> some View {
        let site = !data.siteName.isEmpty ? data.siteName : (!data.hostname.isEmpty ? data.hostname : hostname)
        return Button {
            openTarget(targetUrl)
        } label: {
            VStack(alignment: .leading, spacing: 0) {
                Group {
                    if let hero {
                        Image(uiImage: hero)
                            .resizable()
                            .scaledToFill()
                    } else {
                        Rectangle().fill(p.bgSurface2)
                    }
                }
                .frame(maxWidth: .infinity)
                .frame(height: 132)
                .clipped()
                .background(p.bgSurface2)

                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        LinkFaviconTile(raw: data.faviconDataUrl, size: 15, cornerRadius: 4, palette: p, fallbackPageUrl: targetUrl)
                        Text(site)
                            .font(.system(size: 11.5))
                            .foregroundStyle(p.textMuted)
                            .lineLimit(1)
                        Spacer()
                    }
                    if !data.title.isEmpty {
                        Text(data.title)
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(p.textPrimary)
                            .lineLimit(2)
                    }
                    if !data.description.isEmpty {
                        Text(data.description)
                            .font(.system(size: 12.5))
                            .foregroundStyle(p.textSecondary)
                            .lineLimit(2)
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
            }
            .background(p.bgCard)
            .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(p.border, lineWidth: RokBotSize.border))
        }
        .buttonStyle(LinkCardPressStyle())
    }

    private func compactFace(data: LinkPreviewData, targetUrl: String, palette p: RokBotPalette) -> some View {
        let site = !data.siteName.isEmpty ? data.siteName : (!data.hostname.isEmpty ? data.hostname : hostname)
        return Button {
            openTarget(targetUrl)
        } label: {
            HStack(spacing: 11) {
                LinkFaviconTile(raw: data.faviconDataUrl, size: 44, cornerRadius: 10, palette: p, fallbackPageUrl: targetUrl)
                VStack(alignment: .leading, spacing: 2) {
                    Text(data.title.isEmpty ? site : data.title)
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundStyle(p.textPrimary)
                        .lineLimit(2)
                    if !data.description.isEmpty {
                        Text(data.description)
                            .font(.system(size: 12))
                            .foregroundStyle(p.textSecondary)
                            .lineLimit(2)
                    }
                    Text(site)
                        .font(.system(size: 11.5))
                        .foregroundStyle(p.textMuted)
                        .lineLimit(1)
                }
                Spacer(minLength: 4)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .background(p.bgCard)
            .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(p.border, lineWidth: RokBotSize.border))
        }
        .buttonStyle(LinkCardPressStyle())
    }

    private func loadPromptFace(loading: Bool, palette p: RokBotPalette) -> some View {
        Button {
            if case .failed = loadState {
                Task { await fetch(force: true) }
            } else {
                openTarget(url)
            }
        } label: {
            HStack(spacing: 8) {
                if loading {
                    ProgressView().scaleEffect(0.68).tint(p.textMuted)
                } else {
                    Image(systemName: "link")
                        .font(.system(size: 13))
                        .foregroundStyle(p.textSecondary)
                }
                Text(hostname)
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundStyle(p.textPrimary)
                    .lineLimit(1)
                Spacer(minLength: 4)
                Text(loading ? L10n.t("加载预览…", "Loading…") : L10n.t("打开链接", "Open"))
                    .font(.system(size: 11.5))
                    .foregroundStyle(p.textMuted)
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 8)
            .background(p.bgCard)
            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(p.border, lineWidth: RokBotSize.border))
        }
        .buttonStyle(LinkCardPressStyle())
    }
}

private struct LinkCardPressStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(configuration.isPressed ? 0.70 : 1.0)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

// MARK: - Transcript Row & Special Cards

private final class TranscriptRowPayload: @unchecked Sendable {
    let entry: TranscriptEntry
    let agent: AgentSummary?
    let agentIdentity: RowBotVisualIdentity?
    let authorAgent: AgentSummary?
    let authorIdentity: RowBotVisualIdentity?
    let quotedEntry: TranscriptEntry?
    let knownBots: [AgentSummary]
    let knownBotsHash: Int
    let globalStyle: BotAvatarStyle
    let isGroup: Bool
    let isFirstInRun: Bool
    let isLastInRun: Bool
    let showGroupAuthor: Bool
    let toolResult: TranscriptEntry?
    let pendingApprovalsCount: Int
    let isResolvingApproval: Bool
    let approvalError: String?
    let isMultiSelect: Bool
    let isSelected: Bool
    let gestureCoordinator: ChatGestureCoordinator?
    let findQuery: String
    let isActiveFindEntry: Bool
    let activeFindOccurrence: Int
    let animateEntrance: Bool
    let vm: ChatViewModel
    let http: RokBotHTTPClient
    let myReactorId: String
    let liftedHiddenTargetKey: String?
    let hideMediaInPreview: Bool
    let actions: TranscriptRowActionHandler

    init(
        entry: TranscriptEntry,
        agent: AgentSummary?,
        authorAgent: AgentSummary?,
        quotedEntry: TranscriptEntry?,
        knownBots: [AgentSummary],
        knownBotsHash: Int,
        globalStyle: BotAvatarStyle,
        isGroup: Bool,
        isFirstInRun: Bool,
        isLastInRun: Bool,
        showGroupAuthor: Bool,
        toolResult: TranscriptEntry?,
        pendingApprovalsCount: Int,
        isResolvingApproval: Bool,
        approvalError: String?,
        isMultiSelect: Bool,
        isSelected: Bool,
        gestureCoordinator: ChatGestureCoordinator? = nil,
        findQuery: String,
        isActiveFindEntry: Bool,
        activeFindOccurrence: Int,
        animateEntrance: Bool,
        vm: ChatViewModel,
        http: RokBotHTTPClient,
        myReactorId: String,
        liftedHiddenTargetKey: String? = nil,
        hideMediaInPreview: Bool = false,
        actions: TranscriptRowActionHandler
    ) {
        self.entry = entry
        self.agent = agent
        self.agentIdentity = agent.map { RowBotVisualIdentity(from: $0) }
        self.authorAgent = authorAgent
        self.authorIdentity = authorAgent.map { RowBotVisualIdentity(from: $0) }
        self.quotedEntry = quotedEntry
        self.knownBots = knownBots
        self.knownBotsHash = knownBotsHash
        self.globalStyle = globalStyle
        self.isGroup = isGroup
        self.isFirstInRun = isFirstInRun
        self.isLastInRun = isLastInRun
        self.showGroupAuthor = showGroupAuthor
        self.toolResult = toolResult
        self.pendingApprovalsCount = pendingApprovalsCount
        self.isResolvingApproval = isResolvingApproval
        self.approvalError = approvalError
        self.isMultiSelect = isMultiSelect
        self.isSelected = isSelected
        self.gestureCoordinator = gestureCoordinator
        self.findQuery = findQuery
        self.isActiveFindEntry = isActiveFindEntry
        self.activeFindOccurrence = activeFindOccurrence
        self.animateEntrance = animateEntrance
        self.vm = vm
        self.http = http
        self.myReactorId = myReactorId
        self.liftedHiddenTargetKey = liftedHiddenTargetKey
        self.hideMediaInPreview = hideMediaInPreview
        self.actions = actions
    }
}

private struct TranscriptRowView: View, Equatable {
    @inline(never) nonisolated private static func entryEquals(_ a: TranscriptEntry, _ b: TranscriptEntry) -> Bool {
        if a.id != b.id
            || a.kind != b.kind
            || a.role != b.role
            || a.seq != b.seq
            || a.timestampMs != b.timestampMs
            || a.content != b.content
            || a.isStreaming != b.isStreaming
            || a.editedAtMs != b.editedAtMs
            || a.localSendStatus != b.localSendStatus
            || a.voiceMemo != b.voiceMemo
            || a.replyTo != b.replyTo
            || a.senderName != b.senderName
            || a.author != b.author
            || a.fromAgent != b.fromAgent
            || a.toAgent != b.toAgent
            || a.turnStatus != b.turnStatus
            || a.turnError != b.turnError
            || a.handoffReason != b.handoffReason
            || a.handoffPreviewDataUrl != b.handoffPreviewDataUrl
            || a.attachments != b.attachments
            || a.reactions != b.reactions
            || a.approval != b.approval
            || a.form != b.form
            || a.routineSuggestion != b.routineSuggestion
            || a.voiceCallReceipt != b.voiceCallReceipt {
            return false
        }
        if a.kind == "form" || a.kind == "render-card" || a.kind == "approval" {
            return a.raw == b.raw
        }
        return true
    }
    @inline(never) nonisolated private static func agentsEqual(_ a: TranscriptRowPayload, _ b: TranscriptRowPayload) -> Bool {
        a.agentIdentity == b.agentIdentity && a.authorIdentity == b.authorIdentity
    }
    @inline(never) nonisolated private static func optEntriesEqual(_ a: TranscriptRowPayload, _ b: TranscriptRowPayload) -> Bool {
        let qEq: Bool = {
            switch (a.quotedEntry, b.quotedEntry) {
            case (nil, nil): return true
            case let (qa?, qb?): return entryEquals(qa, qb)
            default: return false
            }
        }()
        let tEq: Bool = {
            switch (a.toolResult, b.toolResult) {
            case (nil, nil): return true
            case let (ta?, tb?): return entryEquals(ta, tb)
            default: return false
            }
        }()
        return qEq && tEq
    }

    nonisolated static func == (lhs: TranscriptRowView, rhs: TranscriptRowView) -> Bool {
        if lhs.data === rhs.data { return true }
        return lhs.data.knownBotsHash == rhs.data.knownBotsHash
            && lhs.data.globalStyle == rhs.data.globalStyle
            && lhs.data.isGroup == rhs.data.isGroup
            && lhs.data.isFirstInRun == rhs.data.isFirstInRun
            && lhs.data.isLastInRun == rhs.data.isLastInRun
            && lhs.data.showGroupAuthor == rhs.data.showGroupAuthor
            && lhs.data.pendingApprovalsCount == rhs.data.pendingApprovalsCount
            && lhs.data.isResolvingApproval == rhs.data.isResolvingApproval
            && lhs.data.approvalError == rhs.data.approvalError
            && lhs.data.isMultiSelect == rhs.data.isMultiSelect
            && lhs.data.isSelected == rhs.data.isSelected
            && lhs.data.findQuery == rhs.data.findQuery
            && lhs.data.isActiveFindEntry == rhs.data.isActiveFindEntry
            && lhs.data.activeFindOccurrence == rhs.data.activeFindOccurrence
            && lhs.data.animateEntrance == rhs.data.animateEntrance
            && lhs.data.myReactorId == rhs.data.myReactorId
            && lhs.data.liftedHiddenTargetKey == rhs.data.liftedHiddenTargetKey
            && lhs.data.hideMediaInPreview == rhs.data.hideMediaInPreview
            && entryEquals(lhs.data.entry, rhs.data.entry)
            && agentsEqual(lhs.data, rhs.data)
            && optEntriesEqual(lhs.data, rhs.data)
    }

    let data: TranscriptRowPayload

    @Environment(\.colorScheme) private var scheme
    @State private var entranceAppeared: Bool = true
    @State private var didCheckEntrance = false

    private var isMessageLike: Bool {
        guard data.entry.localSendStatus == nil || data.entry.localSendStatus == .failed || data.entry.localSendStatus == .sending else { return false }
        switch data.entry.kind {
        case "message", "send-message", "agent-message":
            return !(data.entry.content ?? "").isEmpty || !data.entry.attachments.isEmpty
        case "user-attachment":
            return true
        default:
            return false
        }
    }

    private var isUserSide: Bool { data.entry.role == "user" || data.entry.kind == "user-attachment" }
    private var deletable: Bool { TranscriptNormaliser.isDeletable(data.entry) }

    var body: some View {
        HStack(spacing: 10) {
            if data.isMultiSelect {
                let p = RokBotPalette.forScheme(scheme)
                Image(systemName: data.isSelected ? "checkmark.circle.fill" : "circle")
                    .font(.system(size: 22))
                    .foregroundStyle(deletable ? (data.isSelected ? p.blueAccent : p.textMuted) : p.textMuted.opacity(0.3))
                    .opacity(deletable ? 1.0 : 0.4)
            }

            VStack(alignment: isUserSide ? .trailing : .leading, spacing: 4) {
                if let peerId = data.entry.fromAgent ?? data.entry.toAgent, !peerId.isEmpty {
                    AgentCommEventRow(
                        peerId: peerId,
                        isIncoming: data.entry.fromAgent != nil,
                        data: data,
                        onTap: {
                            RokBotHaptics.lightClick()
                            data.actions.openExchange(peerId)
                        }
                    )
                }

                TranscriptRowContentView(
                    data: data,
                    isMessageLike: isMessageLike
                )

                if isMessageLike, !data.entry.reactions.isEmpty {
                    ReactionPillsRow(
                        summaries: data.entry.reactionSummaries,
                        myReactorId: data.myReactorId,
                        alignTrailing: isUserSide,
                        onToggle: { emoji in data.actions.toggleReaction(entryId: data.entry.id, emoji: emoji) }
                    )
                    .padding(.horizontal, 4)
                }
            }
        }
        .background {
            if let gestureCoordinator = data.gestureCoordinator {
                ChatRowAnchorView(
                    coordinator: gestureCoordinator,
                    entryId: data.entry.id,
                    isMessageLike: isMessageLike,
                    deletable: deletable
                )
            }
        }
        .overlay {
            if data.isMultiSelect {
                Color.clear
                    .contentShape(Rectangle())
                    .onTapGesture {
                        data.actions.toggleSelect(data.entry)
                    }
            }
        }
        .offset(y: (data.animateEntrance && !didCheckEntrance) ? 12 : (entranceAppeared ? 0 : 12))
        .opacity((data.animateEntrance && !didCheckEntrance) ? 0 : (entranceAppeared ? 1 : 0))
        .onAppear {
            guard data.animateEntrance, !didCheckEntrance else { return }
            didCheckEntrance = true
            entranceAppeared = false
            withAnimation(.timingCurve(0.22, 1.0, 0.36, 1.0, duration: 0.26)) {
                entranceAppeared = true
            }
            data.actions.entranceAnimated(entryId: data.entry.id)
        }
    }
}

private struct TranscriptRowContentView: View {
    @MainActor static let linkDetector = try? NSDataDetector(types: NSTextCheckingResult.CheckingType.link.rawValue)

    private final class UserBubbleAttrBox: NSObject {
        let source: String
        let value: AttributedString
        init(source: String, value: AttributedString) {
            self.source = source
            self.value = value
        }
    }

    @MainActor private static let userBubbleAttrCache: NSCache<NSString, UserBubbleAttrBox> = {
        let c = NSCache<NSString, UserBubbleAttrBox>()
        c.countLimit = 256
        return c
    }()

    let data: TranscriptRowPayload
    let isMessageLike: Bool

    @Environment(\.colorScheme) private var scheme
    @Environment(\.botTint) private var botTint

    private var resolvedAuthorTint: BotTint? {
        guard data.isGroup, let speaker = data.authorAgent else { return nil }
        let pair = BotHueTokens.forAgent(speaker, isDark: scheme == .dark)
        return BotTint(hueId: pair.id, strong: pair.strong, onSolid: pair.onSolid, pale: pair.pale, enabled: true)
    }

    private var p: RokBotPalette { RokBotPalette.forScheme(scheme) }
    @inline(__always) private var entry: TranscriptEntry { data.entry }
    @inline(__always) private var agent: AgentSummary? { data.agent }
    @inline(__always) private var authorAgent: AgentSummary? { data.authorAgent }
    @inline(__always) private var quotedEntry: TranscriptEntry? { data.quotedEntry }
    @inline(__always) private var knownBots: [AgentSummary] { data.knownBots }
    @inline(__always) private var globalStyle: BotAvatarStyle { data.globalStyle }
    @inline(__always) private var isGroup: Bool { data.isGroup }
    @inline(__always) private var isFirstInRun: Bool { data.isFirstInRun }
    @inline(__always) private var isLastInRun: Bool { data.isLastInRun }
    @inline(__always) private var showGroupAuthor: Bool { data.showGroupAuthor }
    @inline(__always) private var toolResult: TranscriptEntry? { data.toolResult }
    @inline(__always) private var pendingApprovalsCount: Int { data.pendingApprovalsCount }
    @inline(__always) private var isResolvingApproval: Bool { data.isResolvingApproval }
    @inline(__always) private var approvalError: String? { data.approvalError }
    @inline(__always) private var gestureCoordinator: ChatGestureCoordinator? { data.gestureCoordinator }
    @inline(__always) private var findQuery: String { data.findQuery }
    @inline(__always) private var isActiveFindEntry: Bool { data.isActiveFindEntry }
    @inline(__always) private var activeFindOccurrence: Int { data.activeFindOccurrence }
    @inline(__always) private var vm: ChatViewModel { data.vm }
    @inline(__always) private var http: RokBotHTTPClient { data.http }
    @inline(__always) private var actions: TranscriptRowActionHandler { data.actions }

    private var userBubbleShape: UnevenRoundedRectangle {
        UnevenRoundedRectangle(
            topLeadingRadius: 20,
            bottomLeadingRadius: 20,
            bottomTrailingRadius: isLastInRun ? 20 : 8,
            topTrailingRadius: isFirstInRun ? 20 : 8,
            style: .continuous
        )
    }

    private var assistantBubbleShape: UnevenRoundedRectangle {
        UnevenRoundedRectangle(
            topLeadingRadius: isFirstInRun ? 20 : 8,
            bottomLeadingRadius: isLastInRun ? 20 : 8,
            bottomTrailingRadius: 20,
            topTrailingRadius: 20,
            style: .continuous
        )
    }

    var body: some View {
        if let receipt = entry.voiceCallReceipt {
            VoiceCallReceiptCard(receipt: receipt) {
                actions.openVoiceReceipt(receipt)
            }
        } else {
            switch entry.kind {
            case "reasoning":
                ReasoningCard(entry: entry, palette: p)
            case "tool-call":
                ToolCallCard(
                    entry: entry,
                    result: toolResult,
                    agentId: vm.agentId,
                    http: http,
                    palette: p,
                    onOpenImage: { att, img in actions.openImage(entryId: entry.id, attachment: att, tappedImage: img) }
                )
            case "approval":
                if let apr = entry.approval {
                    ApprovalCard(
                        approval: apr,
                        pendingCount: pendingApprovalsCount,
                        isBusy: isResolvingApproval,
                        inlineError: approvalError,
                        palette: p,
                        onResolve: { decision in await actions.resolveApproval(entry, decision: decision) },
                        onResolveAll: { decision in await actions.resolveAllApprovals(decision: decision) },
                        onSubmitSecret: { secret in await vm.submitSecret(entry, value: secret) },
                        onExpire: { actions.expireApproval(entryId: entry.id) },
                        onOpenDetail: { actions.openApprovalDetail(apr) }
                    )
                }
            case "form":
                if let form = entry.form {
                    InteractiveFormCard(
                        entryId: entry.id,
                        form: form,
                        raw: entry.raw,
                        vm: vm,
                        palette: p,
                        onRespondWidget: { val in await actions.respondWidget(entry, value: val) },
                        onDismiss: { await actions.dismissWidget(entry) },
                        onSubmitForm: { vals in await actions.submitForm(entry, values: vals) }
                    )
                }
            case "routine-suggestion":
                if let suggestion = entry.routineSuggestion {
                    RoutineSuggestionCard(
                        suggestion: suggestion,
                        palette: p,
                        onAccept: { await vm.acceptRoutineSuggestion(entry) },
                        onDismiss: { await vm.dismissRoutineSuggestion(entry) }
                    )
                }
            case "handoff":
                BoxHandoffCard(
                    reason: entry.handoffReason ?? L10n.t("接管电脑", "Take over computer"),
                    previewDataUrl: entry.handoffPreviewDataUrl,
                    palette: p,
                    onTap: { actions.takeOverComputer() }
                )
            case "subagent":
                AgentCommChip(
                    entry: entry,
                    knownBots: knownBots,
                    globalStyle: globalStyle,
                    http: http,
                    palette: p,
                    onOpenExchange: { peerId in actions.openExchange(peerId) }
                )
            case "context-compaction":
                HStack(spacing: 10) {
                    Rectangle().fill(p.border).frame(height: 1)
                    Text(L10n.t("上下文已压缩", "Context compacted"))
                        .font(.system(size: 12))
                        .foregroundStyle(p.textMuted)
                    Rectangle().fill(p.border).frame(height: 1)
                }
                .padding(.vertical, 6)
            case "turn-ended":
                if entry.turnStatus == "error" {
                    HStack(spacing: 6) {
                        Image(systemName: "exclamationmark.triangle.fill")
                        Text(entry.turnError ?? L10n.t("生成出错", "Run error"))
                    }
                    .font(.system(size: 13))
                    .foregroundStyle(p.danger)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(p.danger.opacity(0.1))
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                }
            case "user-attachment":
                let allUserImagesOrVideos = entry.attachments.allSatisfy {
                    let k = attachmentKindResolved($0)
                    return k == "image" || k == "video"
                }
                HStack {
                    Spacer(minLength: 44)
                    AttachmentBubbleList(
                        attachments: entry.attachments,
                        agentId: vm.agentId,
                        entryId: entry.id,
                        isUser: true,
                        isVoiceMemoMessage: entry.voiceMemo,
                        isMediaOnlyEntry: allUserImagesOrVideos && !entry.voiceMemo,
                        http: http,
                        palette: p,
                        fallbackTranscript: entry.voiceMemo ? entry.content : nil,
                        onLongPress: isMessageLike ? { actions.longPress(entryId: entry.id) } : nil,
                        gestureCoordinator: gestureCoordinator,
                        liftedHiddenTargetKey: data.liftedHiddenTargetKey,
                        onMediaDragActive: { active in actions.mediaDragActive(active) },
                        onOpenImage: { att, img in actions.openImage(entryId: entry.id, attachment: att, tappedImage: img, cardAttachments: entry.attachments) }
                    )
                }
            default:
                messageBubble
            }
        }
    }

    @ViewBuilder
    private func replyToQuotePill(replyId: String, isUser: Bool) -> some View {
        let cleanedText: String = {
            guard let q = quotedEntry else { return "" }
            return TranscriptNormaliser.stripMarkdownForPreview(q.content ?? "")
        }()
        let firstAtt = quotedEntry?.attachments.first
        let attKind = firstAtt.map { attachmentKindResolved($0) }
        let hostKey = http.currentHostCacheKeySync()
        let cachedThumb: UIImage? = (attKind == "image")
            ? firstAtt.flatMap { ChatAttachmentImageCache.shared.bestImage(agentId: vm.agentId, attachment: $0, hostKey: hostKey) }
            : nil
        let mediaSymbol: String? = {
            guard cachedThumb == nil, cleanedText.isEmpty, let attKind else { return nil }
            switch attKind {
            case "image": return "photo"
            case "video": return "video"
            case "audio": return "waveform"
            default: return "paperclip"
            }
        }()
        let excerpt: String = {
            if !cleanedText.isEmpty { return cleanedText }
            if let att = firstAtt {
                let name = att.name.trimmingCharacters(in: .whitespacesAndNewlines)
                if !name.isEmpty { return name }
                switch attKind {
                case "image": return L10n.t("图片", "Image")
                case "video": return L10n.t("视频", "Video")
                case "audio": return L10n.t("语音消息", "Voice message")
                default: return L10n.t("文件", "File")
                }
            }
            return L10n.t("引用了更早的消息", "Quoted earlier message")
        }()
        let authorLabel: String? = {
            guard let q = quotedEntry else { return nil }
            let quotedIsUser = q.role == "user"
            if isGroup {
                if quotedIsUser { return L10n.t("你", "You") }
                if let aid = q.author?.id, let live = knownBots.first(where: { $0.id == aid })?.name, !live.isEmpty {
                    return live
                }
                return q.author?.name ?? q.senderName
            }
            return (!isUser && quotedIsUser && !cleanedText.isEmpty) ? L10n.t("你", "You") : nil
        }()
        let iconColor: Color = isUser
            ? p.textMuted
            : (resolvedAuthorTint?.strong ?? (botTint.enabled ? botTint.strong : p.textMuted))

        Button {
            RokBotHaptics.tick()
            actions.tapReplyQuote(replyId)
        } label: {
            HStack(spacing: 5) {
                if !isUser {
                    Image(systemName: "arrowshape.turn.up.left")
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(iconColor)
                }
                if let thumb = cachedThumb {
                    Image(uiImage: thumb)
                        .resizable()
                        .scaledToFill()
                        .frame(width: 15, height: 15)
                        .clipShape(RoundedRectangle(cornerRadius: 4, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 4, style: .continuous)
                                .stroke(p.hairlineRing, lineWidth: 0.5)
                        )
                } else if let mediaSymbol {
                    Image(systemName: mediaSymbol)
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(p.textMuted)
                }
                if let authorLabel, !authorLabel.isEmpty {
                    Text(authorLabel)
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(p.textSecondary)
                        .fixedSize(horizontal: true, vertical: false)
                    Text("·")
                        .font(.system(size: 12))
                        .foregroundStyle(p.textMuted)
                        .fixedSize(horizontal: true, vertical: false)
                }
                Text(excerpt)
                    .font(.system(size: 12))
                    .foregroundStyle(p.textMuted)
                    .lineLimit(1)
                    .truncationMode(.tail)
                if isUser {
                    Image(systemName: "arrowshape.turn.up.left")
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(iconColor)
                        .scaleEffect(x: -1, y: 1)
                }
            }
            .padding(.horizontal, 4)
            .padding(.vertical, 2)
            .frame(maxWidth: 270, alignment: isUser ? .trailing : .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(RokBotTactileButtonStyle())
    }

    @ViewBuilder
    private func linkPreviewsSection(for text: String) -> some View {
        if !entry.isStreaming {
            let urls = LinkPreviewExtractor.extractUrls(from: text, maxCount: 3)
            if !urls.isEmpty {
                let isLone = urls.count == 1 && text.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: urls[0], with: "").replacingOccurrences(of: "<>", with: "").trimmingCharacters(in: CharacterSet(charactersIn: "[]().,;:!?。，！？ \n\t")).isEmpty
                VStack(spacing: 6) {
                    ForEach(urls, id: \.self) { url in
                        LinkPreviewCardView(url: url, vm: vm, onCopyUrl: { actions.copyUrlToast() }, fallbackToCompactUrl: isLone)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func userBubbleTextView(_ raw: String, userInk: Color) -> some View {
        let baseAttr: AttributedString = {
            let q = findQuery.trimmingCharacters(in: .whitespacesAndNewlines)
            let botsKey = data.knownBotsHash
            let cacheKey: NSString? = (!isActiveFindEntry && raw.count <= 2000)
                ? "\(p.isDark ? 1 : 0)|\(botsKey)|\(q)|\(raw.count):\(MarkdownBlockParser.fastHash64(raw))" as NSString
                : nil
            if let cacheKey, let hit = Self.userBubbleAttrCache.object(forKey: cacheKey), hit.source == raw {
                return hit.value
            }
            var a = AttributedString(raw)
            a.foregroundColor = userInk
            if raw.contains("://") || raw.contains("www."), let detector = Self.linkDetector {
                let ns = raw as NSString
                let matches = detector.matches(in: raw, range: NSRange(location: 0, length: ns.length))
                for match in matches {
                    guard let url = match.url,
                          let strRange = Range(match.range, in: raw),
                          let attrRange = Range(strRange, in: a) else { continue }
                    a[attrRange].link = url
                    a[attrRange].underlineStyle = .single
                    a[attrRange].foregroundColor = userInk
                }
            }
            if !knownBots.isEmpty && raw.contains("@") {
                a = InlineBotMentionHelper.applyBotMentions(to: a, knownBots: knownBots, isDark: p.isDark)
            }
            if !q.isEmpty {
                a = RokBotFindHighlightHelper.apply(
                    to: a,
                    query: q,
                    isActiveEntry: isActiveFindEntry,
                    activeOccurrence: activeFindOccurrence
                )
            }
            if let cacheKey {
                Self.userBubbleAttrCache.setObject(UserBubbleAttrBox(source: raw, value: a), forKey: cacheKey)
            }
            return a
        }()

        Text(baseAttr)
            .font(.system(size: 17.5))
            .lineSpacing(5)
            .foregroundStyle(userInk)
            .environment(\.openURL, OpenURLAction { url in
                if url.scheme == InlineBotMentionHelper.scheme,
                   let host = url.host?.removingPercentEncoding,
                   let bot = knownBots.first(where: { $0.id == host }) {
                    RokBotHaptics.lightClick()
                    actions.tapBotChip(bot)
                    return .handled
                }
                if let canvasId = CanvasLinkExtractor.extractCanvasId(from: url) {
                    RokBotHaptics.lightClick()
                    NotificationCenter.default.post(name: .rokbotOpenCanvasLink, object: canvasId)
                    return .handled
                }
                if let scheme = url.scheme?.lowercased(),
                   scheme == "rokbot" || scheme == "rokbot-local" {
                    RokBotHaptics.lightClick()
                    actions.openDeepLink(url)
                    return .handled
                }
                if let safe = ChatViewModel.safeExternalOpenURL(url) {
                    return .systemAction(safe)
                }
                return .discarded
            })
    }

    @ViewBuilder
    private func assistantProseAndTables(text: String, mdAccent: Color) -> some View {
        let isCacheable = !entry.isStreaming
        let segments = MarkdownBlockParser.segmentBlocks(from: text, cacheable: isCacheable)
        if segments.isEmpty && entry.isStreaming {
            MarkdownRenderer(
                text: text,
                textColor: p.assistantBubbleText,
                accentColor: mdAccent,
                surfaceColor: p.bgSurface2,
                borderColor: p.border,
                findQuery: findQuery,
                isActiveFindEntry: isActiveFindEntry,
                activeFindOccurrence: activeFindOccurrence,
                knownBots: knownBots,
                wrapContentWidth: true,
                onTapBotMention: { bot in actions.tapBotChip(bot) },
                onOpenDeepLink: { url in actions.openDeepLink(url) },
                onTableDragActive: { active in actions.tableDragActive(active) },
                cacheable: false
            )
            .padding(.horizontal, 15)
            .padding(.vertical, 11)
            .background(p.assistantBubble)
            .clipShape(assistantBubbleShape)
        } else {
            ForEach(Array(segments.enumerated()), id: \.offset) { idx, seg in
                let segCacheable = isCacheable || (idx < segments.count - 1)
                switch seg {
                case .prose(_, let blocks):
                    MarkdownRenderer(
                        text: text,
                        preparsedBlocks: blocks,
                        textColor: p.assistantBubbleText,
                        accentColor: mdAccent,
                        surfaceColor: p.bgSurface2,
                        borderColor: p.border,
                        findQuery: findQuery,
                        isActiveFindEntry: isActiveFindEntry,
                        activeFindOccurrence: activeFindOccurrence,
                        knownBots: knownBots,
                        wrapContentWidth: true,
                        onTapBotMention: { bot in actions.tapBotChip(bot) },
                        onOpenDeepLink: { url in actions.openDeepLink(url) },
                        onTableDragActive: { active in actions.tableDragActive(active) },
                        cacheable: segCacheable
                    )
                    .padding(.horizontal, 15)
                    .padding(.vertical, 11)
                    .background(p.assistantBubble)
                    .clipShape(assistantBubbleShape)
                case .table(_, let headers, let alignments, let rows):
                    StandaloneMarkdownTableCard(
                        headers: headers,
                        alignments: alignments,
                        rows: rows,
                        textColor: p.assistantBubbleText,
                        accentColor: mdAccent,
                        palette: p,
                        findQuery: findQuery,
                        isActiveFindEntry: isActiveFindEntry,
                        activeFindOccurrence: activeFindOccurrence,
                        onTableDragActive: { active in actions.tableDragActive(active) }
                    )
                }
            }
        }
    }

    @ViewBuilder
    private func canvasPreviewSection(for text: String) -> some View {
        if !entry.isStreaming {
            RichCardRouter(text: text, raw: entry.raw, palette: p, http: http, agentId: vm.agentId)
            let canvasRefs = CanvasLinkExtractor.extractRefs(from: text, raw: entry.raw)
            if !canvasRefs.isEmpty {
                ForEach(canvasRefs) { ref in
                    CanvasPreviewCard(ref: ref, http: http, palette: p)
                        .padding(.top, 2)
                }
            }
        }
    }

    @ViewBuilder
    private var messageBubble: some View {
        let isUser = entry.role == "user"
        let text = entry.content ?? ""
        let userBg = botTint.enabled ? botTint.strong : p.userBubble
        let userInk = botTint.enabled ? botTint.onSolid : p.userBubbleText
        let mdAccent = botTint.enabled ? botTint.strong : p.blueAccent
        let imageAtts = entry.attachments.filter { attachmentKindResolved($0) == "image" }
        let nonImageAtts = entry.attachments.filter { attachmentKindResolved($0) != "image" }
        let nonVideoAtts = nonImageAtts.filter { attachmentKindResolved($0) != "video" }
        let hasTextBubble = entry.voiceMemo || !text.isEmpty
        let textTargetKey = "text:\(entry.id)"
        let isTextHidden = data.liftedHiddenTargetKey == textTargetKey

        if isUser {
            HStack {
                Spacer(minLength: 44)
                VStack(alignment: .trailing, spacing: 8) {
                    if let rid = entry.replyTo, !rid.isEmpty {
                        replyToQuotePill(replyId: rid, isUser: true)
                            .padding(.bottom, -4)
                    }

                    if entry.voiceMemo {
                        let audioAtt = nonImageAtts.first(where: { attachmentKindResolved($0) == "audio" })
                        let otherAtts = nonImageAtts.filter { attachmentKindResolved($0) != "audio" }
                        let otherFiltered = data.hideMediaInPreview ? otherAtts.filter { attachmentKindResolved($0) != "video" } : otherAtts
                        VoiceMemoPellet(
                            att: audioAtt,
                            agentId: vm.agentId,
                            entryId: entry.id,
                            isUser: true,
                            http: http,
                            palette: p,
                            fallbackTranscript: text,
                            onLongPress: isMessageLike ? { actions.longPress(entryId: entry.id) } : nil
                        )
                        if !otherFiltered.isEmpty {
                            AttachmentBubbleList(
                                attachments: otherFiltered,
                                agentId: vm.agentId,
                                entryId: entry.id,
                                isUser: true,
                                isVoiceMemoMessage: false,
                                isMediaOnlyEntry: !hasTextBubble,
                                http: http,
                                palette: p,
                                onLongPress: isMessageLike ? { actions.longPress(entryId: entry.id) } : nil,
                                gestureCoordinator: gestureCoordinator,
                                liftedHiddenTargetKey: data.liftedHiddenTargetKey,
                                onOpenImage: { att, img in actions.openImage(entryId: entry.id, attachment: att, tappedImage: img) }
                            )
                        }
                    } else {
                        let shownNonImageAtts = data.hideMediaInPreview ? nonVideoAtts : nonImageAtts
                        if !shownNonImageAtts.isEmpty {
                            AttachmentBubbleList(
                                attachments: shownNonImageAtts,
                                agentId: vm.agentId,
                                entryId: entry.id,
                                isUser: true,
                                isVoiceMemoMessage: false,
                                isMediaOnlyEntry: !hasTextBubble,
                                http: http,
                                palette: p,
                                fallbackTranscript: nil,
                                onLongPress: isMessageLike ? { actions.longPress(entryId: entry.id) } : nil,
                                gestureCoordinator: gestureCoordinator,
                                liftedHiddenTargetKey: data.liftedHiddenTargetKey,
                                onOpenImage: { att, img in actions.openImage(entryId: entry.id, attachment: att, tappedImage: img) }
                            )
                        }

                        if !text.isEmpty {
                            userBubbleTextView(text, userInk: userInk)
                                .padding(.horizontal, 15)
                                .padding(.vertical, 10)
                                .background(userBg)
                                .clipShape(userBubbleShape)
                                .background {
                                    if let gestureCoordinator, isMessageLike, !data.hideMediaInPreview {
                                        ChatLongPressTargetAnchorView(
                                            coordinator: gestureCoordinator,
                                            target: .text(entryId: entry.id),
                                            priority: 0
                                        )
                                    }
                                }
                                .opacity(isTextHidden ? 0 : 1)
                        }
                    }

                    if !data.hideMediaInPreview && !imageAtts.isEmpty {
                        AttachmentBubbleList(
                            attachments: imageAtts,
                            agentId: vm.agentId,
                            entryId: entry.id,
                            isUser: true,
                            isMediaOnlyEntry: !hasTextBubble,
                            http: http,
                            palette: p,
                            gestureCoordinator: gestureCoordinator,
                            liftedHiddenTargetKey: data.liftedHiddenTargetKey,
                            onMediaDragActive: { active in actions.mediaDragActive(active) },
                            onOpenImage: { att, img in actions.openImage(entryId: entry.id, attachment: att, tappedImage: img, cardAttachments: imageAtts) }
                        )
                        .padding(.top, text.isEmpty ? 0 : 2)
                    }

                    if entry.editedAtMs != nil {
                        Text(L10n.t("已编辑", "Edited"))
                            .font(.system(size: 10.5))
                            .foregroundStyle(p.textMuted)
                    }
                    linkPreviewsSection(for: text)
                    if entry.localSendStatus == .failed {
                        Button { actions.retryFailed(entry) } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "exclamationmark.triangle.fill")
                                Text(L10n.t("点按重试", "Tap to retry"))
                            }
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(p.danger)
                        }
                    }
                }
            }
        } else if isGroup {
            HStack {
                VStack(alignment: .leading, spacing: 4) {
                    if showGroupAuthor, let speakerName = authorAgent?.name ?? entry.author?.name ?? entry.senderName, !speakerName.isEmpty {
                        let headerContent = HStack(spacing: 6) {
                            if let authorAgent {
                                AgentAvatarView(
                                    agent: authorAgent,
                                    size: 20,
                                    showRunningDot: false,
                                    globalStyle: globalStyle,
                                    http: http,
                                    livingState: .idle
                                )
                            } else if let author = entry.author {
                                RokBotLivingAvatar(
                                    style: globalStyle,
                                    seed: author.id,
                                    name: speakerName,
                                    size: 20
                                )
                            }
                            Text(speakerName)
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(resolvedAuthorTint?.strong ?? p.textSecondary)
                        }
                        .padding(.leading, 2)
                        if let authorAgent {
                            Button {
                                actions.tapMemberAvatar(authorAgent)
                            } label: {
                                headerContent
                            }
                            .buttonStyle(.plain)
                        } else {
                            headerContent
                        }
                    }
                    if let rid = entry.replyTo, !rid.isEmpty {
                        replyToQuotePill(replyId: rid, isUser: false)
                    }
                    if entry.voiceMemo {
                        let audioAtt = nonImageAtts.first(where: { attachmentKindResolved($0) == "audio" })
                        let otherAtts = nonImageAtts.filter { attachmentKindResolved($0) != "audio" }
                        let otherFiltered = data.hideMediaInPreview ? otherAtts.filter { attachmentKindResolved($0) != "video" } : otherAtts
                        VoiceMemoPellet(
                            att: audioAtt,
                            agentId: vm.agentId,
                            entryId: entry.id,
                            isUser: false,
                            http: http,
                            palette: p,
                            fallbackTranscript: text,
                            onLongPress: isMessageLike ? { actions.longPress(entryId: entry.id) } : nil
                        )
                        if !otherFiltered.isEmpty {
                            AttachmentBubbleList(
                                attachments: otherFiltered,
                                agentId: vm.agentId,
                                entryId: entry.id,
                                isUser: false,
                                isVoiceMemoMessage: false,
                                isMediaOnlyEntry: !hasTextBubble,
                                http: http,
                                palette: p,
                                onLongPress: isMessageLike ? { actions.longPress(entryId: entry.id) } : nil,
                                gestureCoordinator: gestureCoordinator,
                                liftedHiddenTargetKey: data.liftedHiddenTargetKey,
                                onOpenImage: { att, img in actions.openImage(entryId: entry.id, attachment: att, tappedImage: img) }
                            )
                        }
                    } else {
                        let shownNonImageAtts = data.hideMediaInPreview ? nonVideoAtts : nonImageAtts
                        if !shownNonImageAtts.isEmpty {
                            AttachmentBubbleList(
                                attachments: shownNonImageAtts,
                                agentId: vm.agentId,
                                entryId: entry.id,
                                isUser: false,
                                isVoiceMemoMessage: false,
                                isMediaOnlyEntry: !hasTextBubble,
                                http: http,
                                palette: p,
                                fallbackTranscript: nil,
                                onLongPress: isMessageLike ? { actions.longPress(entryId: entry.id) } : nil,
                                gestureCoordinator: gestureCoordinator,
                                liftedHiddenTargetKey: data.liftedHiddenTargetKey,
                                onOpenImage: { att, img in actions.openImage(entryId: entry.id, attachment: att, tappedImage: img) }
                            )
                        }
                        if !text.isEmpty {
                            VStack(alignment: .leading, spacing: 6) {
                                assistantProseAndTables(text: text, mdAccent: resolvedAuthorTint?.strong ?? p.blueAccent)
                            }
                            .background {
                                if let gestureCoordinator, isMessageLike, !data.hideMediaInPreview {
                                    ChatLongPressTargetAnchorView(
                                        coordinator: gestureCoordinator,
                                        target: .text(entryId: entry.id),
                                        priority: 0
                                    )
                                }
                            }
                            .opacity(isTextHidden ? 0 : 1)
                        }
                    }
                    if !data.hideMediaInPreview && !imageAtts.isEmpty {
                        AttachmentBubbleList(
                            attachments: imageAtts,
                            agentId: vm.agentId,
                            entryId: entry.id,
                            isUser: false,
                            isMediaOnlyEntry: !hasTextBubble,
                            http: http,
                            palette: p,
                            gestureCoordinator: gestureCoordinator,
                            liftedHiddenTargetKey: data.liftedHiddenTargetKey,
                            onMediaDragActive: { active in actions.mediaDragActive(active) },
                            onOpenImage: { att, img in actions.openImage(entryId: entry.id, attachment: att, tappedImage: img, cardAttachments: imageAtts) }
                        )
                        .padding(.top, 2)
                    }
                    linkPreviewsSection(for: text)
                    canvasPreviewSection(for: text)
                }
                Spacer(minLength: 44)
            }
        } else {
            HStack {
                VStack(alignment: .leading, spacing: 4) {
                    if let rid = entry.replyTo, !rid.isEmpty {
                        replyToQuotePill(replyId: rid, isUser: false)
                    }
                    if entry.voiceMemo {
                        let audioAtt = nonImageAtts.first(where: { attachmentKindResolved($0) == "audio" })
                        let otherAtts = nonImageAtts.filter { attachmentKindResolved($0) != "audio" }
                        let otherFiltered = data.hideMediaInPreview ? otherAtts.filter { attachmentKindResolved($0) != "video" } : otherAtts
                        VoiceMemoPellet(
                            att: audioAtt,
                            agentId: vm.agentId,
                            entryId: entry.id,
                            isUser: false,
                            http: http,
                            palette: p,
                            fallbackTranscript: text,
                            onLongPress: isMessageLike ? { actions.longPress(entryId: entry.id) } : nil
                        )
                        if !otherFiltered.isEmpty {
                            AttachmentBubbleList(
                                attachments: otherFiltered,
                                agentId: vm.agentId,
                                entryId: entry.id,
                                isUser: false,
                                isVoiceMemoMessage: false,
                                isMediaOnlyEntry: !hasTextBubble,
                                http: http,
                                palette: p,
                                onLongPress: isMessageLike ? { actions.longPress(entryId: entry.id) } : nil,
                                gestureCoordinator: gestureCoordinator,
                                liftedHiddenTargetKey: data.liftedHiddenTargetKey,
                                onOpenImage: { att, img in actions.openImage(entryId: entry.id, attachment: att, tappedImage: img) }
                            )
                        }
                    } else {
                        let shownNonImageAtts = data.hideMediaInPreview ? nonVideoAtts : nonImageAtts
                        if !shownNonImageAtts.isEmpty {
                            AttachmentBubbleList(
                                attachments: shownNonImageAtts,
                                agentId: vm.agentId,
                                entryId: entry.id,
                                isUser: false,
                                isVoiceMemoMessage: false,
                                isMediaOnlyEntry: !hasTextBubble,
                                http: http,
                                palette: p,
                                fallbackTranscript: nil,
                                onLongPress: isMessageLike ? { actions.longPress(entryId: entry.id) } : nil,
                                gestureCoordinator: gestureCoordinator,
                                liftedHiddenTargetKey: data.liftedHiddenTargetKey,
                                onOpenImage: { att, img in actions.openImage(entryId: entry.id, attachment: att, tappedImage: img) }
                            )
                        }
                        if !text.isEmpty {
                            VStack(alignment: .leading, spacing: 6) {
                                assistantProseAndTables(text: text, mdAccent: mdAccent)
                            }
                            .background {
                                if let gestureCoordinator, isMessageLike, !data.hideMediaInPreview {
                                    ChatLongPressTargetAnchorView(
                                        coordinator: gestureCoordinator,
                                        target: .text(entryId: entry.id),
                                        priority: 0
                                    )
                                }
                            }
                            .opacity(isTextHidden ? 0 : 1)
                        }
                    }
                    if !data.hideMediaInPreview && !imageAtts.isEmpty {
                        AttachmentBubbleList(
                            attachments: imageAtts,
                            agentId: vm.agentId,
                            entryId: entry.id,
                            isUser: false,
                            isMediaOnlyEntry: !hasTextBubble,
                            http: http,
                            palette: p,
                            gestureCoordinator: gestureCoordinator,
                            liftedHiddenTargetKey: data.liftedHiddenTargetKey,
                            onMediaDragActive: { active in actions.mediaDragActive(active) },
                            onOpenImage: { att, img in actions.openImage(entryId: entry.id, attachment: att, tappedImage: img, cardAttachments: imageAtts) }
                        )
                        .padding(.top, 2)
                    }
                    linkPreviewsSection(for: text)
                    canvasPreviewSection(for: text)
                }
                Spacer(minLength: 44)
            }
        }
    }
}

// MARK: - Subviews: Reasoning, Tool, Approval, Form, Attachments

private struct AgentCommEventRow: View {
    let peerId: String
    let isIncoming: Bool
    let data: TranscriptRowPayload
    let onTap: () -> Void
    @Environment(\.colorScheme) private var scheme

    private var stackBots: [AgentSummary] {
        var result: [AgentSummary] = []
        var seen = Set<String>()
        let candidates: [AgentSummary?] = [
            data.knownBots.first(where: { $0.id == peerId }),
            data.authorAgent,
            data.agent
        ]
        for bot in candidates.compactMap({ $0 }) {
            guard seen.insert(bot.id).inserted else { continue }
            result.append(bot)
            if result.count >= 3 { break }
        }
        return result
    }

    var body: some View {
        let palette = RokBotPalette.forScheme(scheme)
        let knownBots = data.knownBots
        let globalStyle = data.globalStyle
        let http = data.http
        let peerBot = knownBots.first(where: { $0.id == peerId })
        let peerName = peerBot?.name ?? peerId
        let label = isIncoming
            ? L10n.t("消息来自 \(peerName)", "From \(peerName)")
            : L10n.t("已联系 \(peerName)", "Messaged \(peerName)")
        let avatars = stackBots

        HStack {
            Spacer(minLength: 0)
            Button(action: onTap) {
                HStack(spacing: 6) {
                    HStack(spacing: -5) {
                        if avatars.isEmpty {
                            RokBotLivingAvatar(
                                style: globalStyle,
                                seed: peerId,
                                name: peerName,
                                size: 18
                            )
                            .overlay(Circle().stroke(palette.bgPaper, lineWidth: 1.5))
                        } else {
                            ForEach(avatars) { bot in
                                AgentAvatarView(
                                    agent: bot,
                                    size: 18,
                                    showRunningDot: false,
                                    globalStyle: globalStyle,
                                    http: http,
                                    livingState: .idle
                                )
                                .overlay(Circle().stroke(palette.bgPaper, lineWidth: 1.5))
                            }
                        }
                    }

                    Text(label)
                        .font(.system(size: 13))
                        .foregroundStyle(palette.textSecondary)
                        .lineLimit(1)
                }
                .padding(.vertical, 3)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            Spacer(minLength: 0)
        }
        .padding(.bottom, 2)
    }
}

private struct ReasoningCard: View {
    let entry: TranscriptEntry
    let palette: RokBotPalette
    private var p: RokBotPalette { palette }
    @Environment(\.botTint) private var botTint
    @State private var expanded = false
    @State private var pulseActive = false

    var body: some View {
        let accent = botTint.enabled ? botTint.strong : p.blueAccent
        let durLabel = formatReasoningDuration(ms: entry.durationMs)
        VStack(alignment: .leading, spacing: 6) {
            Button {
                RokBotHaptics.tick()
                withAnimation(.spring(response: 0.30, dampingFraction: 0.82)) {
                    expanded.toggle()
                }
            } label: {
                HStack(spacing: 7) {
                    Image(systemName: "brain.head.profile")
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(entry.isStreaming ? accent : p.textSecondary)
                        .opacity(entry.isStreaming ? (pulseActive ? 0.55 : 1.0) : 1.0)
                    Text(entry.isStreaming
                         ? L10n.t("思考中…", "Thinking…")
                         : L10n.t("已思考 \(durLabel)", "Thought for \(durLabel)"))
                        .font(.system(size: 13, weight: .semibold))
                        .monospacedDigit()
                    if entry.isStreaming {
                        Circle()
                            .fill(accent)
                            .frame(width: 6, height: 6)
                            .scaleEffect(pulseActive ? 1.35 : 0.8)
                            .opacity(pulseActive ? 0.45 : 1.0)
                    }
                    Image(systemName: "chevron.down")
                        .font(.system(size: 11, weight: .semibold))
                        .rotationEffect(.degrees(expanded ? 180 : 0))
                }
                .foregroundStyle(p.textSecondary)
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
                .background(p.toolBubble)
                .clipShape(Capsule())
                .overlay(Capsule().stroke(p.border.opacity(0.6), lineWidth: 0.7))
            }
            .buttonStyle(.plain)
            .onAppear {
                if entry.isStreaming {
                    withAnimation(.easeInOut(duration: 0.9).repeatForever(autoreverses: true)) {
                        pulseActive = true
                    }
                }
            }
            .onChange(of: entry.isStreaming) { _, streaming in
                if streaming {
                    withAnimation(.easeInOut(duration: 0.9).repeatForever(autoreverses: true)) {
                        pulseActive = true
                    }
                } else {
                    withAnimation(.easeOut(duration: 0.2)) {
                        pulseActive = false
                    }
                }
            }

            if expanded, let text = entry.content, !text.isEmpty {
                MarkdownRenderer(
                    text: text,
                    textColor: p.textSecondary,
                    accentColor: accent,
                    surfaceColor: p.bgSurface2,
                    borderColor: p.border
                )
                .padding(12)
                .background(p.toolBubble)
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .stroke(p.border.opacity(0.6), lineWidth: 0.7)
                )
                .transition(.opacity.combined(with: .move(edge: .top)))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct ToolGroupCard: View {
    let entries: [TranscriptEntry]
    let toolResultsByCallId: [String: TranscriptEntry]
    let agentId: String
    let http: RokBotHTTPClient
    let palette: RokBotPalette
    let onOpenImage: (AttachmentRef, UIImage) -> Void

    @State private var expanded = false

    private var hasRunning: Bool {
        entries.contains { e in
            let res = e.toolCallId.flatMap { toolResultsByCallId[$0] }
            return res == nil && (e.toolStatus ?? "running") == "running"
        }
    }

    private var hasError: Bool {
        entries.contains { e in
            (e.toolCallId.flatMap { toolResultsByCallId[$0] }?.toolIsError) == true
        }
    }

    private var headlineText: String {
        if hasRunning, let active = entries.last(where: { ($0.toolCallId.flatMap { toolResultsByCallId[$0] }) == nil })?.toolName {
            return L10n.t("正在调用 \(active) (\(entries.count))", "Running \(active) (\(entries.count))")
        }
        return L10n.t("已调用 \(entries.count) 个工具", "Used \(entries.count) tools")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button {
                RokBotHaptics.tick()
                withAnimation(.spring(response: 0.28, dampingFraction: 0.82)) {
                    expanded.toggle()
                }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "wrench.and.screwdriver")
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(palette.textSecondary)
                    Text(headlineText)
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(palette.textPrimary)
                        .lineLimit(1)
                    if hasRunning {
                        ProgressView().scaleEffect(0.72)
                    } else {
                        Image(systemName: hasError ? "xmark.circle.fill" : "checkmark.circle.fill")
                            .font(.system(size: 12.5))
                            .foregroundStyle(hasError ? palette.danger : palette.success)
                    }
                    Image(systemName: "chevron.down")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(palette.textMuted)
                        .rotationEffect(.degrees(expanded ? 180 : 0))
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
                .background(palette.toolBubble)
                .clipShape(Capsule())
                .overlay(Capsule().stroke(palette.border.opacity(0.6), lineWidth: 0.7))
            }
            .buttonStyle(.plain)

            if expanded {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(entries) { entry in
                        ToolCallCard(
                            entry: entry,
                            result: entry.toolCallId.flatMap { toolResultsByCallId[$0] },
                            agentId: agentId,
                            http: http,
                            palette: palette,
                            onOpenImage: onOpenImage
                        )
                    }
                }
                .transition(.opacity.combined(with: .move(edge: .top)))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct ToolCallCard: View {
    let entry: TranscriptEntry
    let result: TranscriptEntry?
    let agentId: String
    let http: RokBotHTTPClient
    let palette: RokBotPalette
    private var p: RokBotPalette { palette }
    let onOpenImage: (AttachmentRef, UIImage) -> Void

    @State private var expanded = false
    @State private var copiedJson = false
    @State private var copiedCommand = false
    @State private var copiedOutput = false

    private var extractedCommand: String? {
        if let cmd = entry.toolInput?["command"]?.text ?? entry.toolInput?["cmd"]?.text,
           !cmd.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return cmd
        }
        return nil
    }

    private var extractedExitCode: Int? {
        guard let raw = result?.toolOutput?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else { return nil }
        if raw.hasPrefix("{"),
           let data = raw.data(using: .utf8),
           let json = try? JSONValue.decode(data) {
            if let code = json["exitCode"]?.int ?? json["exit_code"]?.int {
                return code
            }
        }
        return nil
    }

    private var formattedInputJSON: String? {
        guard let inp = entry.toolInput,
              let data = try? inp.encoded(),
              let str = String(data: data, encoding: .utf8) else { return nil }
        return str
    }

    private var cuaScreenshotAttachment: AttachmentRef? {
        if let imgAtt = result?.attachments.first(where: { attachmentKindResolved($0) == "image" }) {
            return imgAtt
        }
        if let imgAtt = entry.attachments.first(where: { attachmentKindResolved($0) == "image" }) {
            return imgAtt
        }
        if let out = result?.toolOutput, out.contains("data:image/") {
            return AttachmentRef(kind: "image", name: "\(entry.toolName ?? "cua").png", dataUrl: out.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        return nil
    }

    var body: some View {
        let isError = result?.toolIsError ?? false
        let status = result != nil ? (isError ? "error" : "done") : (entry.toolStatus ?? "running")
        let exitCode = extractedExitCode

        VStack(alignment: .leading, spacing: 8) {
            Button {
                RokBotHaptics.tick()
                withAnimation(.easeInOut(duration: RokBotMotion.durFast)) {
                    expanded.toggle()
                }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: (entry.toolName ?? "").lowercased().contains("cua") ? "desktopcomputer" : "wrench.and.screwdriver")
                        .font(.system(size: 13))
                        .foregroundStyle(p.textSecondary)
                    Text(entry.toolName ?? "tool")
                        .font(.system(size: 13, weight: .semibold, design: .monospaced))
                        .foregroundStyle(p.textPrimary)
                    if let exitCode {
                        let zero = exitCode == 0
                        Text("exit \(exitCode)")
                            .font(.system(size: 10.5, weight: .bold, design: .monospaced))
                            .foregroundStyle(zero ? p.success : p.danger)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background((zero ? p.success : p.danger).opacity(0.14))
                            .clipShape(Capsule())
                    }
                    Spacer()
                    if status == "running" {
                        ProgressView().scaleEffect(0.75)
                    } else {
                        Image(systemName: isError ? "xmark.circle.fill" : "checkmark.circle.fill")
                            .font(.system(size: 13))
                            .foregroundStyle(isError ? p.danger : p.success)
                    }
                    Image(systemName: "chevron.down")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(p.textMuted)
                        .rotationEffect(.degrees(expanded ? 180 : 0))
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(p.toolBubble)
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            }
            .buttonStyle(.plain)

            if let cuaAtt = cuaScreenshotAttachment {
                RemoteAttachmentImage(att: cuaAtt, agentId: agentId, http: http, palette: p) { img in
                    onOpenImage(cuaAtt, img)
                }
            }

            if expanded {
                VStack(alignment: .leading, spacing: 6) {
                    if let cmd = extractedCommand {
                        VStack(alignment: .leading, spacing: 4) {
                            HStack {
                                Text(L10n.t("命令", "Command"))
                                    .font(.system(size: 10.5, weight: .semibold))
                                    .foregroundStyle(p.textMuted)
                                Spacer()
                                Button {
                                    RokBotHaptics.tick()
                                    UIPasteboard.general.string = cmd
                                    copiedCommand = true
                                    Task {
                                        try? await Task.sleep(nanoseconds: 1_400_000_000)
                                        await MainActor.run { copiedCommand = false }
                                    }
                                } label: {
                                    Label(copiedCommand ? L10n.t("已复制", "Copied") : L10n.t("复制命令", "Copy command"), systemImage: copiedCommand ? "checkmark" : "doc.on.doc")
                                        .font(.system(size: 10.5, weight: .semibold))
                                        .foregroundStyle(copiedCommand ? p.success : p.textSecondary)
                                }
                                .buttonStyle(.plain)
                            }
                            Text(cmd)
                                .font(.system(size: 12, design: .monospaced))
                                .foregroundStyle(p.textPrimary)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .padding(10)
                        .background(p.bgSurface2)
                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                    }

                    if let jsonStr = formattedInputJSON {
                        ZStack(alignment: .topTrailing) {
                            Text(jsonStr)
                                .font(.system(size: 12, design: .monospaced))
                                .foregroundStyle(p.textSecondary)
                                .padding(10)
                                .padding(.trailing, 30)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(p.bgSurface2)
                                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))

                            Button {
                                RokBotHaptics.tick()
                                UIPasteboard.general.string = jsonStr
                                copiedJson = true
                                Task {
                                    try? await Task.sleep(nanoseconds: 1_400_000_000)
                                    await MainActor.run { copiedJson = false }
                                }
                            } label: {
                                Image(systemName: copiedJson ? "checkmark" : "doc.on.doc")
                                    .font(.system(size: 11.5, weight: .semibold))
                                    .foregroundStyle(copiedJson ? p.success : p.textSecondary)
                                    .frame(width: 28, height: 28)
                            }
                            .buttonStyle(.plain)
                            .padding(4)
                            .accessibilityLabel(L10n.t("复制 JSON", "Copy JSON"))
                        }
                    }
                    if let out = result?.toolOutput, !out.hasPrefix("data:image/") {
                        ZStack(alignment: .topTrailing) {
                            Text(out)
                                .font(.system(size: 12, design: .monospaced))
                                .foregroundStyle(isError ? p.danger : p.textPrimary)
                                .padding(10)
                                .padding(.trailing, 30)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(p.bgSurface2)
                                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))

                            Button {
                                RokBotHaptics.tick()
                                UIPasteboard.general.string = out
                                copiedOutput = true
                                Task {
                                    try? await Task.sleep(nanoseconds: 1_400_000_000)
                                    await MainActor.run { copiedOutput = false }
                                }
                            } label: {
                                Image(systemName: copiedOutput ? "checkmark" : "doc.on.doc")
                                    .font(.system(size: 11.5, weight: .semibold))
                                    .foregroundStyle(copiedOutput ? p.success : p.textSecondary)
                                    .frame(width: 28, height: 28)
                            }
                            .buttonStyle(.plain)
                            .padding(4)
                            .accessibilityLabel(L10n.t("复制输出", "Copy output"))
                        }
                    }
                }
            }
        }
    }
}

private struct ApprovalCard: View {
    let approval: NormalisedApproval
    var pendingCount: Int = 1
    var isBusy: Bool = false
    var inlineError: String? = nil
    let palette: RokBotPalette
    private var p: RokBotPalette { palette }
    let onResolve: (String) async -> Bool
    var onResolveAll: ((String) async -> Void)? = nil
    var onSubmitSecret: ((String) async -> Bool)? = nil
    let onExpire: () -> Void
    let onOpenDetail: () -> Void

    @State private var remainingSec: Int = 0
    @State private var pendingAction: String? = nil
    @State private var copiedDetail = false
    @State private var secretInput: String = ""

    private var isCredentialRequest: Bool {
        approval.approvalType.lowercased() == "credential-request"
    }

    private var answerLocked: Bool {
        isBusy || pendingAction != nil
    }

    private var sourceSpec: (icon: String, label: String, isCaution: Bool) {
        let t = approval.approvalType.lowercased()
        let tool = (approval.toolName ?? "").lowercased()
        if t == "connector-grant" {
            return ("link.badge.plus", L10n.t("连接器授权", "Connector"), false)
        }
        if t == "x-money-challenge" || t == "virtual-card-approval" {
            return ("creditcard", L10n.t("支付确认", "Payment"), true)
        }
        if t == "credential-request" {
            return ("key.fill", L10n.t("凭据请求", "Credentials"), true)
        }
        if t == "publish-approval" {
            return ("paperplane.fill", L10n.t("发布确认", "Publish"), true)
        }
        if tool.contains("shell") || tool.contains("bash") || tool.contains("exec") || tool.contains("terminal") {
            return ("terminal", L10n.t("终端命令", "Terminal"), true)
        }
        if tool.contains("write") || tool.contains("edit") || tool.contains("delete") || tool.contains("file") {
            return ("doc.text", L10n.t("文件操作", "Files"), tool.contains("delete"))
        }
        return ("desktopcomputer", L10n.t("电脑", "Computer"), approval.reason != nil)
    }

    var body: some View {
        Group {
            if approval.status != .pending {
                CardSettledRow(
                    approval: approval,
                    sourceIcon: sourceSpec.icon,
                    palette: p,
                    onTap: onOpenDetail
                )
                .transition(.opacity.combined(with: .scale(scale: 0.96)))
            } else {
                activeApprovalView
                    .transition(.opacity)
            }
        }
        .animation(.easeOut(duration: 0.26), value: approval.status)
        .task(id: "\(approval.status.rawValue)|\(approval.expiresAtMs ?? 0)") {
            guard approval.status == .pending, let exp = approval.expiresAtMs else { return }
            while !Task.isCancelled {
                let left = Int(((exp - Date().timeIntervalSince1970 * 1000) / 1000).rounded(.down))
                remainingSec = max(0, left)
                if left <= 0 {
                    onExpire()
                    break
                }
                try? await Task.sleep(nanoseconds: 1_000_000_000)
            }
        }
    }

    private var activeApprovalView: some View {
        let src = sourceSpec
        let codeDetail = approval.detail ?? approval.command

        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: src.icon)
                    .font(.system(size: 13))
                    .foregroundStyle(p.textSecondary)
                    .frame(width: 24, height: 24)
                    .background(p.bgSurface2)
                    .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                Text(src.label)
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(p.textPrimary)
                if let workerSrc = approval.source, workerSrc.kind == "worker" {
                    let workerLabel = (workerSrc.workerName?.isEmpty == false ? workerSrc.workerName : nil)
                        ?? (workerSrc.subagentType?.isEmpty == false ? workerSrc.subagentType : nil)
                        ?? "worker"
                    Text(L10n.t("后台任务: \(workerLabel)", "Worker: \(workerLabel)"))
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(p.textSecondary)
                        .lineLimit(1)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(p.bgSurface2)
                        .clipShape(Capsule())
                }
                Spacer()
                if remainingSec > 0 {
                    Text("\(remainingSec / 60):\(String(format: "%02d", remainingSec % 60))")
                        .font(.system(size: 12, design: .monospaced))
                        .monospacedDigit()
                        .foregroundStyle(remainingSec <= 15 ? p.danger : p.warning)
                }
            }

            Text(approval.title)
                .font(.system(size: 17, weight: .bold))
                .foregroundStyle(p.textPrimary)

            if let sub = approval.subtitle, !sub.isEmpty {
                Text(sub)
                    .font(.system(size: 14))
                    .foregroundStyle(p.textSecondary)
            }

            if src.isCaution || (approval.reason?.isEmpty == false) {
                HStack(alignment: .top, spacing: 6) {
                    Image(systemName: "exclamationmark.shield.fill")
                        .font(.system(size: 12.5))
                        .foregroundStyle(p.warning)
                        .padding(.top, 1)
                    Text(approval.reason?.isEmpty == false
                         ? approval.reason!
                         : L10n.t("此操作将修改系统或外部状态，请确认后继续。", "This action may modify system or external state. Review before allowing."))
                        .font(.system(size: 12.5))
                        .foregroundStyle(p.warning)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(p.warning.opacity(0.10))
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            }

            if let detail = codeDetail, !detail.isEmpty {
                ZStack(alignment: .topTrailing) {
                    Text(detail)
                        .font(.system(size: 13, design: .monospaced))
                        .foregroundStyle(p.textPrimary)
                        .padding(10)
                        .padding(.trailing, 28)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(p.bgSurface2)
                        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))

                    Button {
                        RokBotHaptics.confirm()
                        UIPasteboard.general.string = detail
                        copiedDetail = true
                        Task {
                            try? await Task.sleep(nanoseconds: 1_400_000_000)
                            await MainActor.run { copiedDetail = false }
                        }
                    } label: {
                        Image(systemName: copiedDetail ? "checkmark" : "doc.on.doc")
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(copiedDetail ? p.success : p.textSecondary)
                            .frame(width: 28, height: 28)
                    }
                    .buttonStyle(.plain)
                    .padding(4)
                    .accessibilityLabel(L10n.t("复制详情", "Copy detail"))
                }
            }

            if isCredentialRequest {
                VStack(alignment: .leading, spacing: 8) {
                    SecureField(
                        L10n.t("输入凭据或密钥…", "Enter secret or credential…"),
                        text: $secretInput
                    )
                    .font(.system(size: 14.5))
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                    .background(p.bgSurface2)
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(p.border, lineWidth: 0.8))

                    HStack(spacing: 8) {
                        Spacer()
                        Button {
                            triggerDecision("deny")
                        } label: {
                            HStack(spacing: 6) {
                                if pendingAction == "deny" { ProgressView().scaleEffect(0.72) }
                                Text(L10n.t("拒绝", "Deny"))
                                    .font(.system(size: 14, weight: .semibold))
                            }
                            .foregroundStyle(p.textPrimary)
                            .padding(.horizontal, 16)
                            .frame(height: 36)
                            .background(p.bgSurface2)
                            .clipShape(Capsule())
                            .overlay(Capsule().stroke(p.border, lineWidth: 0.8))
                        }
                        .buttonStyle(RokBotTactileButtonStyle())
                        .disabled(answerLocked)

                        Button {
                            submitSecretValue()
                        } label: {
                            let trimmedSecret = secretInput.trimmingCharacters(in: .whitespacesAndNewlines)
                            HStack(spacing: 6) {
                                if pendingAction == "secret" {
                                    ProgressView().scaleEffect(0.72).tint(p.accentText)
                                }
                                Text(L10n.t("提交凭据", "Submit"))
                                    .font(.system(size: 14, weight: .bold))
                            }
                            .foregroundStyle(p.accentText)
                            .padding(.horizontal, 18)
                            .frame(height: 36)
                            .background(trimmedSecret.isEmpty ? p.textMuted.opacity(0.4) : p.accent)
                            .clipShape(Capsule())
                        }
                        .buttonStyle(RokBotTactileButtonStyle())
                        .disabled(answerLocked || secretInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }
            } else {
                HStack(spacing: 8) {
                    Spacer()

                    // Ghost Deny button
                    Button {
                        triggerDecision("deny")
                    } label: {
                        HStack(spacing: 6) {
                            if pendingAction == "deny" {
                                ProgressView().scaleEffect(0.72)
                            }
                            Text(L10n.t("拒绝", "Deny"))
                                .font(.system(size: 14, weight: .semibold))
                        }
                        .foregroundStyle(p.textPrimary)
                        .padding(.horizontal, 16)
                        .frame(height: 36)
                        .background(p.bgSurface2)
                        .clipShape(Capsule())
                        .overlay(Capsule().stroke(p.border, lineWidth: 0.8))
                    }
                    .buttonStyle(RokBotTactileButtonStyle())
                    .disabled(answerLocked)
                    .opacity(answerLocked && pendingAction != "deny" ? 0.45 : 1.0)

                    // Joined CardSplitAction pill (Allow once + ▾ Menu)
                    CardSplitAction(
                        primaryTitle: L10n.t("允许一次", "Allow once"),
                        isBusy: pendingAction == "allow-once" || pendingAction == "always" || pendingAction == "allow-all",
                        disabled: answerLocked,
                        dimmed: answerLocked && pendingAction == "deny",
                        pendingCount: pendingCount,
                        palette: p,
                        onPrimary: { triggerDecision("allow-once") },
                        onAlways: { triggerDecision("always") },
                        onAllowAll: {
                            guard !answerLocked else { return }
                            RokBotHaptics.confirm()
                            pendingAction = "allow-all"
                            Task {
                                await onResolveAll?("allow-once")
                                pendingAction = nil
                            }
                        }
                    )
                }
            }

            if let inlineError, !inlineError.isEmpty {
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.system(size: 12))
                        .foregroundStyle(p.danger)
                    Text(inlineError)
                        .font(.system(size: 12))
                        .foregroundStyle(p.danger)
                        .lineLimit(2)
                    Spacer()
                    Button(L10n.t("重试", "Retry")) {
                        triggerDecision("allow-once")
                    }
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(p.blueAccent)
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .background(p.danger.opacity(0.10))
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            }
        }
        .padding(16)
        .background(p.bgCard)
        .clipShape(RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous).stroke(p.border, lineWidth: 1))
    }

    private func triggerDecision(_ decision: String) {
        guard !answerLocked else { return }
        if decision == "deny" {
            RokBotHaptics.reject()
        } else {
            RokBotHaptics.confirm()
        }
        pendingAction = decision
        Task {
            let ok = await onResolve(decision)
            if !ok {
                RokBotHaptics.reject()
            }
            pendingAction = nil
        }
    }

    private func submitSecretValue() {
        let trimmed = secretInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !answerLocked, !trimmed.isEmpty else { return }
        RokBotHaptics.confirm()
        pendingAction = "secret"
        Task {
            let ok = await (onSubmitSecret?(trimmed) ?? false)
            if !ok { RokBotHaptics.reject() }
            pendingAction = nil
        }
    }
}

private struct CardSplitAction: View {
    let primaryTitle: String
    let isBusy: Bool
    let disabled: Bool
    let dimmed: Bool
    let pendingCount: Int
    let palette: RokBotPalette
    let onPrimary: () -> Void
    let onAlways: () -> Void
    let onAllowAll: () -> Void

    var body: some View {
        HStack(spacing: 0) {
            Button(action: onPrimary) {
                HStack(spacing: 6) {
                    if isBusy {
                        ProgressView()
                            .scaleEffect(0.72)
                            .tint(palette.accentText)
                    }
                    Text(primaryTitle)
                        .font(.system(size: 14, weight: .bold))
                }
                .foregroundStyle(palette.accentText)
                .padding(.leading, 15)
                .padding(.trailing, 10)
                .frame(height: 36)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(disabled)

            Rectangle()
                .fill(palette.accentText.opacity(0.26))
                .frame(width: 1, height: 18)

            Menu {
                Button {
                    RokBotHaptics.tick()
                    onPrimary()
                } label: {
                    Text(L10n.t("允许一次", "Allow once"))
                    Text(L10n.t("仅批准本次请求", "Approve this request only"))
                }

                Button {
                    RokBotHaptics.tick()
                    onAlways()
                } label: {
                    Text(L10n.t("始终允许 (24小时)", "Allow always (24h)"))
                    Text(L10n.t("24小时内自动批准同类操作", "Auto-approve similar actions for 24h"))
                }

                if pendingCount > 1 {
                    Button {
                        RokBotHaptics.tick()
                        onAllowAll()
                    } label: {
                        Text(L10n.t("全部允许 (\(pendingCount))", "Allow all \(pendingCount)"))
                        Text(L10n.t("批准当前所有待处理请求", "Approve all pending requests"))
                    }
                }
            } label: {
                Image(systemName: "chevron.down")
                    .font(.system(size: 11.5, weight: .bold))
                    .foregroundStyle(palette.accentText)
                    .frame(width: 30, height: 36)
                    .contentShape(Rectangle())
            }
            .disabled(disabled)
        }
        .background(palette.accent)
        .clipShape(Capsule())
        .opacity(dimmed ? 0.45 : 1.0)
    }
}

private struct CardSettledRow: View {
    let approval: NormalisedApproval
    let sourceIcon: String
    let palette: RokBotPalette
    let onTap: () -> Void

    private var statusInfo: (icon: String, label: String, color: Color) {
        switch approval.status {
        case .approved:
            return ("checkmark.circle.fill", L10n.t("已允许", "Allowed"), palette.success)
        case .alwaysAllowed:
            return ("checkmark.shield.fill", L10n.t("已始终允许", "Always allowed"), palette.success)
        case .denied:
            return ("xmark.circle.fill", L10n.t("已拒绝", "Denied"), palette.danger)
        case .expired:
            return ("clock.badge.xmark", L10n.t("已过期", "Expired"), palette.textMuted)
        case .pending:
            return ("clock", L10n.t("待处理", "Pending"), palette.warning)
        }
    }

    var body: some View {
        let info = statusInfo
        Button {
            RokBotHaptics.lightClick()
            onTap()
        } label: {
            HStack(spacing: 8) {
                Image(systemName: info.icon)
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(info.color)

                Image(systemName: sourceIcon)
                    .font(.system(size: 11.5))
                    .foregroundStyle(palette.textSecondary)

                Text(approval.title)
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(palette.textPrimary)
                    .lineLimit(1)

                Text("· \(info.label)")
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundStyle(info.color)
                    .lineLimit(1)

                Spacer(minLength: 4)

                Image(systemName: "chevron.right")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(palette.textMuted)
            }
            .padding(.horizontal, 13)
            .padding(.vertical, 10)
            .background(palette.bgCard)
            .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(palette.border, lineWidth: 1))
        }
        .buttonStyle(RokBotRowPressStyle())
    }
}

private struct ApprovalDetailSheet: View {
    let approval: NormalisedApproval
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme
    @State private var copied = false

    private var localizedStatusLabel: String {
        switch approval.status {
        case .approved: return L10n.t("已允许", "Allowed")
        case .alwaysAllowed: return L10n.t("已始终允许", "Always allowed")
        case .denied: return L10n.t("已拒绝", "Denied")
        case .expired: return L10n.t("已过期", "Expired")
        case .pending: return L10n.t("待处理", "Pending")
        }
    }

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Text(approval.title)
                        .font(.system(size: 19, weight: .bold))
                        .foregroundStyle(p.textPrimary)

                    if let sub = approval.subtitle, !sub.isEmpty {
                        Text(sub)
                            .font(.system(size: 14.5))
                            .foregroundStyle(p.textSecondary)
                    }

                    if let workerSrc = approval.source, workerSrc.kind == "worker" {
                        let workerLabel = (workerSrc.workerName?.isEmpty == false ? workerSrc.workerName : nil)
                            ?? (workerSrc.subagentType?.isEmpty == false ? workerSrc.subagentType : nil)
                            ?? "worker"
                        VStack(alignment: .leading, spacing: 4) {
                            Text(L10n.t("来源 Worker: \(workerLabel)", "Source Worker: \(workerLabel)"))
                                .font(.system(size: 12.5, weight: .semibold))
                                .foregroundStyle(p.textSecondary)
                            if let summary = workerSrc.taskSummary, !summary.isEmpty {
                                Text(summary)
                                    .font(.system(size: 13.5))
                                    .foregroundStyle(p.textPrimary)
                            }
                        }
                        .padding(12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(p.bgSurface2)
                        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    }

                    HStack(spacing: 8) {
                        Text(L10n.t("类型", "Type"))
                            .font(.system(size: 12.5, weight: .semibold))
                            .foregroundStyle(p.textMuted)
                        Text(approval.approvalType)
                            .font(.system(size: 12.5, design: .monospaced))
                            .foregroundStyle(p.textPrimary)
                        Spacer()
                        Text(localizedStatusLabel)
                            .font(.system(size: 12.5, weight: .semibold))
                            .foregroundStyle(approval.status == .denied || approval.status == .expired ? p.danger : p.success)
                    }
                    .padding(12)
                    .background(p.bgSurface2)
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))

                    if let reason = approval.reason, !reason.isEmpty {
                        Text(reason)
                            .font(.system(size: 13.5))
                            .foregroundStyle(p.warning)
                            .padding(12)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(p.warning.opacity(0.10))
                            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    }

                    if let detail = approval.detail ?? approval.command, !detail.isEmpty {
                        VStack(alignment: .leading, spacing: 6) {
                            HStack {
                                Text(L10n.t("命令 / 详情", "Command / Detail"))
                                    .font(.system(size: 12, weight: .semibold))
                                    .foregroundStyle(p.textMuted)
                                Spacer()
                                Button {
                                    RokBotHaptics.confirm()
                                    UIPasteboard.general.string = detail
                                    copied = true
                                } label: {
                                    Label(copied ? L10n.t("已复制", "Copied") : L10n.t("复制", "Copy"),
                                          systemImage: copied ? "checkmark" : "doc.on.doc")
                                        .font(.system(size: 12, weight: .semibold))
                                }
                            }
                            Text(detail)
                                .font(.system(size: 13, design: .monospaced))
                                .foregroundStyle(p.textPrimary)
                                .textSelection(.enabled)
                                .padding(12)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(p.bgSurface2)
                                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                        }
                    }
                }
                .padding(18)
            }
            .background(p.bgPaper.ignoresSafeArea())
            .navigationTitle(L10n.t("权限详情", "Approval Details"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.t("关闭", "Close")) { dismiss() }
                }
            }
        }
    }
}

private struct ApprovalStackCard: View {
    let entries: [TranscriptEntry]
    let resolvingIds: Set<String>
    let errorsByEntryId: [String: String]
    let palette: RokBotPalette
    let onResolve: (TranscriptEntry, String) async -> Bool
    let onResolveAll: (String) async -> Void
    var onSubmitSecret: ((TranscriptEntry, String) async -> Bool)? = nil
    let onExpire: (String) -> Void
    let onOpenDetail: (NormalisedApproval) -> Void

    @State private var activeIndex: Int = 0

    private var allSettled: Bool {
        !entries.isEmpty && entries.allSatisfy { ($0.approval?.status ?? .pending) != .pending }
    }

    private var settledSummaryLabel: String {
        let allowed = entries.filter {
            $0.approval?.status == .approved || $0.approval?.status == .alwaysAllowed
        }.count
        let denied = entries.filter { $0.approval?.status == .denied }.count
        if denied == 0 {
            return L10n.t("已允许 \(allowed) 项请求", "Allowed \(allowed) requests")
        }
        if allowed == 0 {
            return L10n.t("已拒绝 \(denied) 项请求", "Denied \(denied) requests")
        }
        return L10n.t("已处理 \(entries.count) 项请求（\(allowed) 允许 · \(denied) 拒绝）", "Resolved \(entries.count) requests (\(allowed) allowed · \(denied) denied)")
    }

    var body: some View {
        let clamped = min(max(0, activeIndex), max(0, entries.count - 1))
        let current = entries[clamped]

        if allSettled {
            Button {
                if let apr = current.approval {
                    RokBotHaptics.lightClick()
                    onOpenDetail(apr)
                }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "checkmark.seal.fill")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(palette.success)
                    Text(settledSummaryLabel)
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundStyle(palette.textPrimary)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    Image(systemName: "chevron.right")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(palette.textMuted)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(palette.bgCard)
                .clipShape(Capsule())
                .overlay(Capsule().stroke(palette.border, lineWidth: 1))
            }
            .buttonStyle(RokBotRowPressStyle())
        } else {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Text(L10n.t("\(entries.count) 项待处理确认", "\(entries.count) pending approvals"))
                    .font(.system(size: 12.5, weight: .bold))
                    .foregroundStyle(palette.textSecondary)
                Spacer()
                if entries.count > 1 {
                    HStack(spacing: 6) {
                        Button {
                            RokBotHaptics.tick()
                            withAnimation(.spring(response: 0.25, dampingFraction: 0.82)) {
                                activeIndex = max(0, clamped - 1)
                            }
                        } label: {
                            Image(systemName: "chevron.left")
                                .font(.system(size: 11, weight: .bold))
                                .foregroundStyle(clamped > 0 ? palette.textPrimary : palette.textMuted.opacity(0.4))
                        }
                        .buttonStyle(.plain)
                        .disabled(clamped == 0)

                        Text("\(clamped + 1)/\(entries.count)")
                            .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                            .monospacedDigit()
                            .foregroundStyle(palette.textSecondary)

                        Button {
                            RokBotHaptics.tick()
                            withAnimation(.spring(response: 0.25, dampingFraction: 0.82)) {
                                activeIndex = min(entries.count - 1, clamped + 1)
                            }
                        } label: {
                            Image(systemName: "chevron.right")
                                .font(.system(size: 11, weight: .bold))
                                .foregroundStyle(clamped < entries.count - 1 ? palette.textPrimary : palette.textMuted.opacity(0.4))
                        }
                        .buttonStyle(.plain)
                        .disabled(clamped >= entries.count - 1)
                    }
                }
            }
            .padding(.horizontal, 4)

            if let apr = current.approval {
                ZStack(alignment: .bottom) {
                    if entries.count > 1 {
                        RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous)
                            .fill(palette.bgSurface2)
                            .overlay(RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous).stroke(palette.border.opacity(0.7), lineWidth: 0.8))
                            .frame(height: 24)
                            .padding(.horizontal, 10)
                            .offset(y: 6)
                    }

                    ApprovalCard(
                        approval: apr,
                        pendingCount: entries.count,
                        isBusy: resolvingIds.contains(current.id),
                        inlineError: errorsByEntryId[current.id],
                        palette: palette,
                        onResolve: { decision in await onResolve(current, decision) },
                        onResolveAll: onResolveAll,
                        onSubmitSecret: { secret in await (onSubmitSecret?(current, secret) ?? false) },
                        onExpire: { onExpire(current.id) },
                        onOpenDetail: { onOpenDetail(apr) }
                    )
                }
                .padding(.bottom, entries.count > 1 ? 6 : 0)
            }
        }
        }
    }
}

private struct InteractiveFormCard: View {
    let entryId: String
    let form: NormalisedForm
    let raw: JSONValue
    @Bindable var vm: ChatViewModel
    let palette: RokBotPalette
    private var p: RokBotPalette { palette }
    let onRespondWidget: (String) async -> Bool
    let onDismiss: () async -> Bool
    let onSubmitForm: ([String: String]) async -> Bool

    @Environment(\.botTint) private var botTint
    @State private var fieldValues: [String: String] = [:]
    @State private var multiFieldSelections: [String: [String]] = [:]
    @State private var stepIndex: Int = 0
    @State private var stepSelections: [Int: [String]] = [:]
    @State private var stepCustomInputs: [Int: String] = [:]
    @State private var settledBrowseIndex: Int = 0
    @State private var isSettledExpanded: Bool = false
    @State private var isSubmitting = false
    @State private var validationError: String?

    private var accentColor: Color {
        botTint.enabled ? botTint.strong : p.blueAccent
    }

    private var onAccentColor: Color {
        botTint.enabled ? botTint.onSolid : p.accentText
    }

    private var inlineError: String? {
        vm.formErrorByEntryId[entryId]
    }

    private struct StepOptionItem: Identifiable {
        let id: String
        let label: String
        let value: String
        let description: String?
    }

    private struct StepSpec {
        let prompt: String
        let helpText: String?
        let options: [StepOptionItem]
        let multiSelect: Bool
        let allowCustom: Bool
    }

    private var wireContainer: JSONValue? {
        if let msg = raw["message"] {
            return form.formType == "widget" ? (msg["widget"] ?? msg) : (msg["form"] ?? msg)
        }
        return raw
    }

    private var steps: [StepSpec]? {
        if form.steps.count >= 2 {
            return form.steps.map { st in
                StepSpec(
                    prompt: st.prompt,
                    helpText: st.helpText,
                    options: st.options.map { StepOptionItem(id: $0.id, label: $0.label, value: $0.value, description: $0.description) },
                    multiSelect: st.multiSelect,
                    allowCustom: st.allowCustom
                )
            }
        }
        guard let arr = wireContainer?["steps"]?.array, arr.count >= 2 else { return nil }
        return arr.enumerated().map { sIdx, item in
            let prompt = item["prompt"]?.text ?? item["title"]?.text ?? ""
            let rawOpts: [JSONValue] = item["options"]?.array ?? []
            let opts: [StepOptionItem] = rawOpts.enumerated().compactMap { oIdx, o in
                if let str = o.string {
                    return StepOptionItem(id: "\(sIdx)-\(oIdx)-\(str)", label: str, value: str, description: nil)
                }
                let lbl = o["label"]?.text ?? o["title"]?.text ?? o["value"]?.text
                let val = o["value"]?.text ?? o["id"]?.text ?? lbl
                guard let lbl, let val else { return nil }
                return StepOptionItem(id: o["id"]?.text ?? "\(sIdx)-\(oIdx)-\(val)", label: lbl, value: val, description: o["description"]?.text)
            }
            return StepSpec(
                prompt: prompt,
                helpText: item["helpText"]?.text,
                options: opts,
                multiSelect: item["multiSelect"]?.bool ?? false,
                allowCustom: item["allowCustom"]?.bool ?? false
            )
        }
    }

    private var rootMultiSelect: Bool {
        form.multiSelect || (wireContainer?["multiSelect"]?.bool ?? raw["multiSelect"]?.bool ?? false)
    }

    private var rootAllowCustom: Bool {
        form.allowCustom || (wireContainer?["allowCustom"]?.bool ?? raw["allowCustom"]?.bool ?? false)
    }

    private func fieldMetadata(for field: FormFieldDescriptor, index: Int) -> JSONValue? {
        guard let arr = wireContainer?["fields"]?.array else { return nil }
        return arr.first(where: { ($0["id"]?.text ?? $0["name"]?.text) == field.id }) ?? (arr.indices.contains(index) ? arr[index] : nil)
    }

    private func syncDraftToStore() {
        vm.formDrafts[entryId] = FormDraftState(
            stepIndex: stepIndex,
            stepSelections: stepSelections,
            stepCustomInputs: stepCustomInputs,
            fieldValues: fieldValues,
            multiFieldSelections: multiFieldSelections
        )
    }

    private func restoreDraftIfPresent() {
        guard let draft = vm.formDrafts[entryId] else { return }
        stepIndex = draft.stepIndex
        stepSelections = draft.stepSelections
        stepCustomInputs = draft.stepCustomInputs
        fieldValues = draft.fieldValues
        multiFieldSelections = draft.multiFieldSelections
    }

    private func matchedKeycapLetters(for valueText: String?, in options: [FormOptionDescriptor]) -> [String] {
        guard let valueText, !valueText.isEmpty else { return [] }
        let parts = valueText
            .components(separatedBy: CharacterSet(charactersIn: "\n,"))
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        var letters: [String] = []
        var seen = Set<String>()
        for part in parts {
            if let idx = options.firstIndex(where: { $0.value == part || $0.label == part }) {
                let letter = String(UnicodeScalar(65 + (idx % 26))!)
                if seen.insert(letter).inserted {
                    letters.append(letter)
                }
            }
        }
        if letters.isEmpty {
            let clean = valueText.trimmingCharacters(in: .whitespacesAndNewlines)
            if let idx = options.firstIndex(where: { $0.value == clean || $0.label == clean }) {
                letters.append(String(UnicodeScalar(65 + (idx % 26))!))
            }
        }
        return letters
    }

    var body: some View {
        Group {
            if form.resolved {
                resolvedReceiptView
                    .transition(.opacity.combined(with: .scale(scale: 0.97)))
            } else {
                activeFormView
                    .transition(.opacity)
            }
        }
        .clipped()
        .animation(.easeOut(duration: 0.26), value: form.resolved)
        .animation(.spring(response: 0.30, dampingFraction: 0.82), value: stepIndex)
        .animation(.spring(response: 0.28, dampingFraction: 0.82), value: isSettledExpanded)
        .onAppear { restoreDraftIfPresent() }
    }

    private var resolvedReceiptView: some View {
        let summary = form.dismissed
            ? L10n.t("已跳过", "Dismissed")
            : (form.valueText?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
                ? form.valueText!
                : L10n.t("已提交", "Submitted"))
        let titleText = form.title?.isEmpty == false ? form.title! : (form.prompt.isEmpty ? L10n.t("已回答", "Answered") : form.prompt)
        let keycapLetters = form.dismissed ? [] : matchedKeycapLetters(for: form.valueText, in: form.options)
        let settledSteps = steps
        let settledSections: [(prompt: String, answer: String)] = {
            guard let settledSteps else { return [] }
            let blocks = summary.components(separatedBy: "\n\n")
            return settledSteps.enumerated().map { idx, st in
                if blocks.indices.contains(idx) {
                    let lines = blocks[idx].components(separatedBy: "\n")
                    let ans = lines.dropFirst().joined(separator: "\n")
                    return (st.prompt, ans.isEmpty ? blocks[idx] : ans)
                }
                return (st.prompt, "—")
            }
        }()

        return VStack(alignment: .leading, spacing: 8) {
            Button {
                if !settledSections.isEmpty {
                    RokBotHaptics.tick()
                    withAnimation(.spring(response: 0.28, dampingFraction: 0.82)) {
                        isSettledExpanded.toggle()
                    }
                }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: form.dismissed ? "minus.circle.fill" : "checkmark.circle.fill")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(form.dismissed ? p.textMuted : p.success)

                    if !keycapLetters.isEmpty {
                        HStack(spacing: 4) {
                            ForEach(keycapLetters, id: \.self) { letter in
                                Text(letter)
                                    .font(.system(size: 11.5, weight: .bold, design: .rounded))
                                    .foregroundStyle(onAccentColor)
                                    .frame(width: 22, height: 22)
                                    .background(accentColor)
                                    .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                            }
                        }
                    }

                    Text(titleText)
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundStyle(p.textPrimary)
                        .lineLimit(1)

                    Text("· \(summary.replacingOccurrences(of: "\n", with: " "))")
                        .font(.system(size: 12.5))
                        .foregroundStyle(p.textSecondary)
                        .lineLimit(1)

                    if !settledSections.isEmpty {
                        Spacer(minLength: 4)
                        Image(systemName: "chevron.down")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(p.textMuted)
                            .rotationEffect(.degrees(isSettledExpanded ? 180 : 0))
                    }
                }
            }
            .buttonStyle(.plain)

            // Browsable settled stepper for resolved multi-step forms
            if isSettledExpanded && !settledSections.isEmpty {
                let idx = min(max(0, settledBrowseIndex), settledSections.count - 1)
                let cur = settledSections[idx]
                let stepOpts: [FormOptionDescriptor] = settledSteps?[idx].options.map {
                    FormOptionDescriptor(id: $0.id, label: $0.label, value: $0.value, description: $0.description)
                } ?? []
                let stepKeycaps = matchedKeycapLetters(for: cur.answer, in: stepOpts)

                VStack(alignment: .leading, spacing: 8) {
                    RokBotDivider()
                    HStack {
                        Text(cur.prompt)
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(p.textPrimary)
                        Spacer()
                        HStack(spacing: 8) {
                            Button {
                                RokBotHaptics.tick()
                                settledBrowseIndex = max(0, idx - 1)
                            } label: {
                                Image(systemName: "chevron.left")
                                    .font(.system(size: 11, weight: .bold))
                                    .foregroundStyle(idx > 0 ? p.textPrimary : p.textMuted.opacity(0.4))
                            }
                            .buttonStyle(.plain)
                            .disabled(idx == 0)

                            Text("\(idx + 1) / \(settledSections.count)")
                                .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                                .monospacedDigit()
                                .foregroundStyle(p.textSecondary)

                            Button {
                                RokBotHaptics.tick()
                                settledBrowseIndex = min(settledSections.count - 1, idx + 1)
                            } label: {
                                Image(systemName: "chevron.right")
                                    .font(.system(size: 11, weight: .bold))
                                    .foregroundStyle(idx < settledSections.count - 1 ? p.textPrimary : p.textMuted.opacity(0.4))
                            }
                            .buttonStyle(.plain)
                            .disabled(idx >= settledSections.count - 1)
                        }
                    }

                    HStack(spacing: 8) {
                        if !stepKeycaps.isEmpty {
                            HStack(spacing: 4) {
                                ForEach(stepKeycaps, id: \.self) { letter in
                                    Text(letter)
                                        .font(.system(size: 11, weight: .bold, design: .rounded))
                                        .foregroundStyle(onAccentColor)
                                        .frame(width: 20, height: 20)
                                        .background(accentColor)
                                        .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
                                }
                            }
                        }
                        Text(cur.answer)
                            .font(.system(size: 13.5))
                            .foregroundStyle(p.textSecondary)
                    }
                }
                .padding(.top, 2)
            }
        }
        .padding(.horizontal, 13)
        .padding(.vertical, 9)
        .background(p.bgCard)
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(p.border, lineWidth: 1)
        )
    }

    private var activeFormView: some View {
        let activeSteps = steps
        let activeIdx = activeSteps.map { min(stepIndex, $0.count - 1) } ?? 0
        let currentStep = activeSteps?[activeIdx] ?? StepSpec(
            prompt: form.prompt,
            helpText: form.helpText,
            options: form.options.map { StepOptionItem(id: $0.id, label: $0.label, value: $0.value, description: $0.description) },
            multiSelect: rootMultiSelect,
            allowCustom: rootAllowCustom || (form.fields.isEmpty && form.options.isEmpty)
        )
        let isWidgetCard = form.fields.isEmpty && (form.formType == "widget" || !currentStep.options.isEmpty || activeSteps != nil)
        let selectedValues = stepSelections[activeIdx] ?? []
        let customText = stepCustomInputs[activeIdx] ?? ""

        return VStack(alignment: .leading, spacing: 12) {
            // Header
            HStack(alignment: .top, spacing: 8) {
                VStack(alignment: .leading, spacing: 3) {
                    if let title = form.title, !title.isEmpty {
                        Text(title)
                            .font(.system(size: 16, weight: .bold))
                            .foregroundStyle(p.textPrimary)
                    }
                    let heading = form.prompt.isEmpty ? (form.title == nil ? L10n.t("请确认", "Question") : "") : form.prompt
                    if !heading.isEmpty && (activeSteps == nil || heading != currentStep.prompt) {
                        Text(heading)
                            .font(.system(size: form.title == nil ? 16 : 14.5, weight: form.title == nil ? .bold : .medium))
                            .foregroundStyle(p.textPrimary)
                    }
                    if let desc = form.description ?? currentStep.helpText, !desc.isEmpty {
                        Text(desc)
                            .font(.system(size: 13))
                            .foregroundStyle(p.textSecondary)
                    }
                }

                Spacer(minLength: 4)

                Button {
                    RokBotHaptics.tick()
                    isSubmitting = true
                    Task {
                        let ok = await onDismiss()
                        if !ok { isSubmitting = false }
                    }
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(p.textMuted)
                        .frame(width: 26, height: 26)
                        .background(p.bgSurface2)
                        .clipShape(Circle())
                }
                .buttonStyle(.plain)
                .disabled(isSubmitting)
            }

            // Widget / Choice Cards
            if isWidgetCard {
                if let activeSteps {
                    VStack(alignment: .leading, spacing: 6) {
                        HStack {
                            Text(currentStep.prompt)
                                .font(.system(size: 14, weight: .semibold))
                                .foregroundStyle(p.textPrimary)
                            Spacer()
                            Text("\(activeIdx + 1) / \(activeSteps.count)")
                                .font(.system(size: 12, weight: .semibold, design: .monospaced))
                                .monospacedDigit()
                                .foregroundStyle(p.textMuted)
                        }
                        if activeSteps.count > 1 {
                            StepDots(count: activeSteps.count, currentIndex: activeIdx, accentColor: accentColor, palette: p)
                        }
                    }
                }

                if !currentStep.options.isEmpty {
                    VStack(spacing: 4) {
                        ForEach(Array(currentStep.options.enumerated()), id: \.element.id) { idx, opt in
                            let letter = String(UnicodeScalar(65 + (idx % 26))!)
                            let isSelected = currentStep.multiSelect && selectedValues.contains(opt.value)
                            Button {
                                RokBotHaptics.tick()
                                validationError = nil
                                if currentStep.multiSelect {
                                    var list = selectedValues
                                    if let pos = list.firstIndex(of: opt.value) {
                                        list.remove(at: pos)
                                    } else {
                                        list.append(opt.value)
                                    }
                                    withAnimation(.spring(response: 0.28, dampingFraction: 0.8)) {
                                        stepSelections[activeIdx] = list
                                    }
                                    syncDraftToStore()
                                } else {
                                    commitWidgetStep(answers: [opt.value], steps: activeSteps, activeIdx: activeIdx)
                                }
                            } label: {
                                HStack(alignment: .top, spacing: 12) {
                                    Text(letter)
                                        .font(.system(size: 12.5, weight: .medium, design: .rounded))
                                        .foregroundStyle(isSelected ? onAccentColor : p.textMuted)
                                        .frame(width: 26, height: 26)
                                        .background(isSelected ? accentColor : p.bgSurface2.opacity(0.72))
                                        .clipShape(Circle())
                                        .overlay(
                                            Circle()
                                                .stroke(isSelected ? accentColor : p.borderSubtle, lineWidth: 0.8)
                                        )

                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(opt.label)
                                            .font(.system(size: 15.5, weight: isSelected ? .medium : .regular))
                                            .foregroundStyle(p.textPrimary)
                                            .multilineTextAlignment(.leading)
                                        if let desc = opt.description, !desc.isEmpty {
                                            Text(desc)
                                                .font(.system(size: 12.5))
                                                .foregroundStyle(p.textSecondary)
                                        }
                                    }

                                    Spacer(minLength: 4)

                                    if isSelected {
                                        Image(systemName: "checkmark.circle.fill")
                                            .font(.system(size: 16))
                                            .foregroundStyle(accentColor)
                                            .padding(.top, 4)
                                    }
                                }
                                .padding(.horizontal, 4)
                                .padding(.vertical, 6)
                                .background(isSelected ? accentColor.opacity(0.10) : Color.clear)
                                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                            }
                            .buttonStyle(InteractiveFormOptionPressStyle())
                            .disabled(isSubmitting)
                        }
                    }
                }

                if currentStep.allowCustom {
                    TextField(
                        L10n.t("输入回答…", "Type your reply…"),
                        text: Binding(
                            get: { stepCustomInputs[activeIdx] ?? "" },
                            set: {
                                validationError = nil
                                stepCustomInputs[activeIdx] = $0
                                syncDraftToStore()
                            }
                        )
                    )
                    .font(.system(size: 14.5))
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                    .background(p.bgSurface2)
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(p.border, lineWidth: 0.8))
                }

                // Per-step Back / Submit footer (Skip is in the top-right × button)
                let showBackBtn = activeSteps != nil && activeIdx > 0
                let showSubmitBtn = currentStep.allowCustom || currentStep.multiSelect
                let hasAnswers = !selectedValues.isEmpty || !customText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                if showBackBtn || showSubmitBtn {
                HStack(spacing: 8) {
                    if showBackBtn {
                        Button {
                            RokBotHaptics.tick()
                            validationError = nil
                            withAnimation(.spring(response: 0.28, dampingFraction: 0.82)) {
                                stepIndex = max(0, activeIdx - 1)
                            }
                            syncDraftToStore()
                        } label: {
                            Text(L10n.t("上一步", "Back"))
                                .font(.system(size: 13.5, weight: .medium))
                                .foregroundStyle(p.textPrimary)
                                .padding(.horizontal, 14)
                                .frame(height: 36)
                                .background(p.bgSurface2)
                                .clipShape(Capsule())
                        }
                        .buttonStyle(.plain)
                    }

                    Spacer()

                    if showSubmitBtn {
                        Button {
                            if let hint = ChatViewModel.validateWidgetAnswers(
                                selectedValues: selectedValues,
                                customInput: customText
                            ) {
                                RokBotHaptics.reject()
                                withAnimation(.spring(response: 0.25, dampingFraction: 0.85)) {
                                    validationError = hint
                                }
                                return
                            }
                            validationError = nil
                            var parts: [String] = currentStep.multiSelect ? selectedValues : []
                            let trimmedCustom = customText.trimmingCharacters(in: .whitespacesAndNewlines)
                            if !trimmedCustom.isEmpty { parts.append(trimmedCustom) }
                            commitWidgetStep(answers: parts, steps: activeSteps, activeIdx: activeIdx)
                        } label: {
                            Text(activeSteps != nil && activeIdx < (activeSteps?.count ?? 1) - 1
                                 ? L10n.t("下一步", "Next")
                                 : L10n.t("提交", "Submit"))
                                .font(.system(size: 14, weight: .bold))
                                .foregroundStyle(onAccentColor)
                                .padding(.horizontal, 18)
                                .frame(height: 36)
                                .background(hasAnswers ? accentColor : p.textMuted.opacity(0.4))
                                .clipShape(Capsule())
                        }
                        .buttonStyle(.plain)
                        .disabled(isSubmitting)
                    }
                }
                }
            }

            // Structured Multi-Field Form
            if !form.fields.isEmpty {
                VStack(alignment: .leading, spacing: 12) {
                    ForEach(Array(form.fields.enumerated()), id: \.element.id) { fIdx, f in
                        let meta = fieldMetadata(for: f, index: fIdx)
                        let placeholder = meta?["placeholder"]?.text ?? f.label
                        let fieldType = f.type.lowercased()

                        VStack(alignment: .leading, spacing: 6) {
                            HStack(spacing: 3) {
                                Text(f.label)
                                    .font(.system(size: 12.5, weight: .semibold))
                                    .foregroundStyle(p.textSecondary)
                                if f.required {
                                    Text("*")
                                        .font(.system(size: 12.5, weight: .bold))
                                        .foregroundStyle(p.danger)
                                }
                            }

                            if fieldType == "boolean" || fieldType == "switch" || fieldType == "toggle" {
                                RokBotSwitch(
                                    label: placeholder == f.label ? L10n.t("启用", "Enable") : placeholder,
                                    isOn: Binding(
                                        get: {
                                            let rawVal = (fieldValues[f.id] ?? meta?["defaultValue"]?.text ?? "false").lowercased()
                                            return rawVal == "true" || rawVal == "1" || rawVal == "yes"
                                        },
                                        set: {
                                            validationError = nil
                                            fieldValues[f.id] = $0 ? "true" : "false"
                                            syncDraftToStore()
                                        }
                                    )
                                )
                                .padding(.horizontal, 12)
                                .padding(.vertical, 8)
                                .background(p.bgSurface2)
                                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                            } else if fieldType == "slider" || fieldType == "range" || (fieldType == "number" && (meta?["min"]?.double != nil || meta?["max"]?.double != nil)) {
                                let minVal = meta?["min"]?.double ?? 0
                                let maxVal = meta?["max"]?.double ?? 100
                                let stepVal = meta?["step"]?.double ?? 1
                                let curDouble = Double(fieldValues[f.id] ?? meta?["defaultValue"]?.text ?? "") ?? minVal

                                VStack(spacing: 6) {
                                    HStack {
                                        Slider(
                                            value: Binding(
                                                get: { min(max(curDouble, minVal), maxVal) },
                                                set: { newVal in
                                                    validationError = nil
                                                    let snapped = stepVal > 0 ? (newVal / stepVal).rounded() * stepVal : newVal
                                                    fieldValues[f.id] = stepVal >= 1 ? String(Int(snapped.rounded())) : String(format: "%.2f", snapped)
                                                    syncDraftToStore()
                                                }
                                            ),
                                            in: minVal...maxVal
                                        )
                                        .tint(accentColor)

                                        Text(fieldValues[f.id] ?? (stepVal >= 1 ? "\(Int(curDouble))" : String(format: "%.1f", curDouble)))
                                            .font(.system(size: 13, weight: .semibold, design: .monospaced))
                                            .monospacedDigit()
                                            .foregroundStyle(p.textPrimary)
                                            .frame(minWidth: 42, alignment: .trailing)
                                    }
                                    .padding(.horizontal, 12)
                                    .padding(.vertical, 8)
                                    .background(p.bgSurface2)
                                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                                }
                            } else if (fieldType == "select" || fieldType == "multiselect") && !f.options.isEmpty {
                                let isMulti = fieldType == "multiselect"
                                VStack(spacing: 6) {
                                    ForEach(Array(f.options.enumerated()), id: \.offset) { oIdx, optLabel in
                                        let letter = String(UnicodeScalar(65 + (oIdx % 26))!)
                                        let selected: Bool = isMulti
                                            ? (multiFieldSelections[f.id] ?? []).contains(optLabel)
                                            : (fieldValues[f.id] == optLabel)
                                        Button {
                                            RokBotHaptics.tick()
                                            validationError = nil
                                            if isMulti {
                                                var list = multiFieldSelections[f.id] ?? []
                                                if let pos = list.firstIndex(of: optLabel) { list.remove(at: pos) } else { list.append(optLabel) }
                                                multiFieldSelections[f.id] = list
                                                fieldValues[f.id] = list.joined(separator: ", ")
                                            } else {
                                                fieldValues[f.id] = optLabel
                                            }
                                            syncDraftToStore()
                                        } label: {
                                            HStack(spacing: 10) {
                                                Text(letter)
                                                    .font(.system(size: 11.5, weight: .bold, design: .rounded))
                                                    .foregroundStyle(selected ? onAccentColor : p.textSecondary)
                                                    .frame(width: 24, height: 24)
                                                    .background(selected ? accentColor : p.bgCard)
                                                    .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                                                Text(optLabel)
                                                    .font(.system(size: 14, weight: .medium))
                                                    .foregroundStyle(p.textPrimary)
                                                Spacer()
                                                if selected {
                                                    Image(systemName: "checkmark")
                                                        .font(.system(size: 12, weight: .bold))
                                                        .foregroundStyle(accentColor)
                                                }
                                            }
                                            .padding(.horizontal, 10)
                                            .padding(.vertical, 8)
                                            .background(selected ? accentColor.opacity(0.10) : p.bgSurface2)
                                            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                                            .overlay(
                                                RoundedRectangle(cornerRadius: 10, style: .continuous)
                                                    .stroke(selected ? accentColor.opacity(0.6) : Color.clear, lineWidth: 1)
                                            )
                                        }
                                        .buttonStyle(InteractiveFormOptionPressStyle())
                                    }
                                }
                            } else if fieldType == "textarea" {
                                TextField(
                                    placeholder,
                                    text: Binding(
                                        get: { fieldValues[f.id] ?? "" },
                                        set: {
                                            validationError = nil
                                            fieldValues[f.id] = $0
                                            syncDraftToStore()
                                        }
                                    ),
                                    axis: .vertical
                                )
                                .lineLimit(3...6)
                                .font(.system(size: 14.5))
                                .padding(10)
                                .background(p.bgSurface2)
                                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                                .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(p.border, lineWidth: 0.8))
                            } else if fieldType == "secret" || fieldType == "password" {
                                SecureField(
                                    placeholder,
                                    text: Binding(
                                        get: { fieldValues[f.id] ?? "" },
                                        set: {
                                            validationError = nil
                                            fieldValues[f.id] = $0
                                            syncDraftToStore()
                                        }
                                    )
                                )
                                .font(.system(size: 14.5))
                                .padding(10)
                                .background(p.bgSurface2)
                                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                                .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(p.border, lineWidth: 0.8))
                            } else {
                                TextField(
                                    placeholder,
                                    text: Binding(
                                        get: { fieldValues[f.id] ?? "" },
                                        set: {
                                            validationError = nil
                                            fieldValues[f.id] = $0
                                            syncDraftToStore()
                                        }
                                    )
                                )
                                .keyboardType(fieldType == "number" ? .decimalPad : .default)
                                .font(.system(size: 14.5))
                                .padding(10)
                                .background(p.bgSurface2)
                                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                                .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(p.border, lineWidth: 0.8))
                            }
                        }
                    }

                    HStack(spacing: 10) {
                        Spacer()
                        Button {
                            RokBotHaptics.tick()
                            validationError = nil
                            isSubmitting = true
                            Task {
                                let ok = await onDismiss()
                                if !ok { isSubmitting = false }
                            }
                        } label: {
                            Text(L10n.t("跳过", "Skip"))
                                .font(.system(size: 14, weight: .medium))
                                .foregroundStyle(p.textSecondary)
                                .padding(.horizontal, 16)
                                .frame(height: 38)
                                .background(p.bgSurface2)
                                .clipShape(Capsule())
                        }
                        .buttonStyle(.plain)
                        .disabled(isSubmitting)

                        Button {
                            submitStructuredForm()
                        } label: {
                            Text(L10n.t("提交", "Submit"))
                                .font(.system(size: 14, weight: .bold))
                                .foregroundStyle(onAccentColor)
                                .padding(.horizontal, 20)
                                .frame(height: 38)
                                .background(canSubmitStructuredForm ? accentColor : p.textMuted.opacity(0.4))
                                .clipShape(Capsule())
                        }
                        .buttonStyle(.plain)
                        .disabled(isSubmitting)
                    }
                    .padding(.top, 2)
                }
            }

            PrivacyNote(palette: p)

            if let validationError, !validationError.isEmpty {
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.circle.fill")
                        .font(.system(size: 12.5))
                        .foregroundStyle(Color.orange)
                    Text(validationError)
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(Color.orange)
                    Spacer()
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(Color.orange.opacity(0.10))
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            }

            // Inline error & "Try again" retry
            if let inlineError, !inlineError.isEmpty {
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.system(size: 12.5))
                        .foregroundStyle(p.danger)
                    Text(inlineError)
                        .font(.system(size: 12.5))
                        .foregroundStyle(p.danger)
                        .lineLimit(2)
                    Spacer()
                    Button(L10n.t("重试", "Try again")) {
                        RokBotHaptics.lightClick()
                        if !form.fields.isEmpty {
                            submitStructuredForm()
                        } else if let activeSteps {
                            let merged = activeSteps.enumerated().map { idx, st in
                                let promptLine = st.prompt.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression).trimmingCharacters(in: .whitespacesAndNewlines)
                                let ans = (stepSelections[idx] ?? []).joined(separator: "\n")
                                return "\(promptLine)\n\(ans)"
                            }.joined(separator: "\n\n")
                            isSubmitting = true
                            Task {
                                let ok = await onRespondWidget(merged)
                                if !ok { isSubmitting = false }
                            }
                        } else {
                            let fallbackAns = (stepSelections[0] ?? []).joined(separator: "\n")
                            if !fallbackAns.isEmpty {
                                isSubmitting = true
                                Task {
                                    let ok = await onRespondWidget(fallbackAns)
                                    if !ok { isSubmitting = false }
                                }
                            }
                        }
                    }
                    .font(.system(size: 12.5, weight: .bold))
                    .foregroundStyle(p.blueAccent)
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(p.danger.opacity(0.10))
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            }
        }
        .padding(16)
        .background(p.bgCard)
        .clipShape(RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous).stroke(p.border, lineWidth: 1))
        .shadow(color: p.isDark ? .clear : p.shadowAmbient, radius: 5, y: 2)
    }

    private func submitStructuredForm() {
        var finalVals = fieldValues
        for (fIdx, f) in form.fields.enumerated() {
            let t = f.type.lowercased()
            if (t == "boolean" || t == "switch" || t == "toggle") && finalVals[f.id] == nil {
                finalVals[f.id] = fieldMetadata(for: f, index: fIdx)?["defaultValue"]?.text ?? "false"
            }
        }
        if let hint = ChatViewModel.validateRequiredFormFields(form.fields, values: finalVals) {
            RokBotHaptics.reject()
            withAnimation(.spring(response: 0.25, dampingFraction: 0.85)) {
                validationError = hint
            }
            return
        }
        validationError = nil
        RokBotHaptics.confirm()
        isSubmitting = true
        Task {
            let ok = await onSubmitForm(finalVals)
            if !ok { isSubmitting = false }
        }
    }

    private var canSubmitStructuredForm: Bool {
        for f in form.fields where f.required {
            let t = f.type.lowercased()
            if t == "boolean" || t == "switch" || t == "toggle" { continue }
            let val = (fieldValues[f.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if val.isEmpty { return false }
        }
        return true
    }

    private func commitWidgetStep(answers: [String], steps: [StepSpec]?, activeIdx: Int) {
        validationError = nil
        let cleaned = answers.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        guard !cleaned.isEmpty else { return }
        var nextMap = stepSelections
        nextMap[activeIdx] = cleaned
        stepSelections = nextMap
        syncDraftToStore()

        guard let steps else {
            RokBotHaptics.confirm()
            isSubmitting = true
            Task {
                let ok = await onRespondWidget(cleaned.joined(separator: "\n"))
                if !ok { isSubmitting = false }
            }
            return
        }
        if activeIdx < steps.count - 1 {
            withAnimation(.spring(response: 0.30, dampingFraction: 0.82)) {
                stepIndex = activeIdx + 1
            }
            syncDraftToStore()
            return
        }
        let merged = steps.enumerated().map { idx, st in
            let promptLine = st.prompt.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression).trimmingCharacters(in: .whitespacesAndNewlines)
            let ans = (nextMap[idx] ?? []).joined(separator: "\n")
            return "\(promptLine)\n\(ans)"
        }.joined(separator: "\n\n")
        RokBotHaptics.confirm()
        isSubmitting = true
        Task {
            let ok = await onRespondWidget(merged)
            if !ok { isSubmitting = false }
        }
    }
}

// MARK: - Agent Exchange Sheet (Inter-Bot Attribution Drill-Down)

private struct ExchangeScrollBottomObserver: UIViewRepresentable {
    let onScrolledPastChanged: (Bool) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onScrolledPastChanged: onScrolledPastChanged)
    }

    func makeUIView(context: Context) -> HostView {
        let view = HostView()
        view.isUserInteractionEnabled = false
        view.backgroundColor = .clear
        view.coordinator = context.coordinator
        return view
    }

    func updateUIView(_ uiView: HostView, context: Context) {
        context.coordinator.onScrolledPastChanged = onScrolledPastChanged
        uiView.coordinator = context.coordinator
        uiView.attachIfNeeded()
    }

    static func dismantleUIView(_ uiView: HostView, coordinator: Coordinator) {
        coordinator.detach()
    }

    @MainActor
    final class Coordinator: NSObject {
        var onScrolledPastChanged: (Bool) -> Void
        private weak var attachedScrollView: UIScrollView?
        private var kvoTokens: [NSKeyValueObservation] = []
        private var lastScrolledPast: Bool?

        var isAttached: Bool {
            attachedScrollView != nil
        }

        init(onScrolledPastChanged: @escaping (Bool) -> Void) {
            self.onScrolledPastChanged = onScrolledPastChanged
        }

        func attach(to scrollView: UIScrollView) {
            guard attachedScrollView !== scrollView else { return }
            detach()
            attachedScrollView = scrollView

            let dispatchMetrics: @Sendable (UIScrollView) -> Void = { [weak self] sv in
                if Thread.isMainThread {
                    MainActor.assumeIsolated {
                        self?.emitIfNeeded(for: sv)
                    }
                } else {
                    DispatchQueue.main.async { [weak self, weak sv] in
                        guard let self, let sv else { return }
                        self.emitIfNeeded(for: sv)
                    }
                }
            }
            kvoTokens = [
                scrollView.observe(\.contentOffset, options: [.new]) { sv, _ in
                    dispatchMetrics(sv)
                },
                scrollView.observe(\.contentSize, options: [.new]) { sv, _ in
                    dispatchMetrics(sv)
                },
                scrollView.observe(\.bounds, options: [.new]) { sv, _ in
                    dispatchMetrics(sv)
                }
            ]
            emitIfNeeded(for: scrollView)
        }

        private func emitIfNeeded(for sv: UIScrollView) {
            let isScrolledPast = ChatTranscriptLayoutRules.shouldShowJumpToBottom(
                contentHeight: sv.contentSize.height,
                viewportHeight: sv.bounds.height,
                contentOffsetY: sv.contentOffset.y,
                bottomInset: sv.adjustedContentInset.bottom
            )
            if isScrolledPast == lastScrolledPast {
                return
            }
            lastScrolledPast = isScrolledPast
            onScrolledPastChanged(isScrolledPast)
        }

        func detach() {
            kvoTokens.forEach { $0.invalidate() }
            kvoTokens.removeAll()
            attachedScrollView = nil
            lastScrolledPast = nil
        }
    }

    final class HostView: UIView {
        weak var coordinator: Coordinator?

        override func didMoveToWindow() {
            super.didMoveToWindow()
            if window == nil {
                coordinator?.detach()
            } else {
                attachIfNeeded()
                if coordinator?.isAttached != true {
                    DispatchQueue.main.async { [weak self] in
                        guard let self, self.window != nil, self.coordinator?.isAttached != true else { return }
                        self.attachIfNeeded()
                    }
                }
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
            guard window != nil else { return }
            if coordinator?.isAttached == true { return }
            var cursor = superview
            while let node = cursor {
                if let sv = node as? UIScrollView {
                    coordinator?.attach(to: sv)
                    return
                }
                cursor = node.superview
            }
            if let parent = superview {
                for sibling in parent.subviews {
                    if let sv = Self.findScrollView(in: sibling) {
                        coordinator?.attach(to: sv)
                        return
                    }
                }
            }
        }

        private static func findScrollView(in view: UIView) -> UIScrollView? {
            if let sv = view as? UIScrollView { return sv }
            for child in view.subviews {
                if let found = findScrollView(in: child) { return found }
            }
            return nil
        }
    }
}

private struct AgentExchangeSheet: View {
    let agentId: String
    let peerAgentId: String
    @Bindable var session: AppSessionViewModel
    let onOpenPeerChat: (String) -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme

    @State private var entries: [TranscriptEntry] = []
    @State private var isLoading = true
    @State private var showDelayedSpinner = false
    @State private var errorMessage: String? = nil
    @State private var showJumpToBottom = false
    @State private var didInitialScroll = false

    private var peerAgent: AgentSummary? { session.home.agent(for: peerAgentId) }
    private var currentAgent: AgentSummary? { session.home.agent(for: agentId) }

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        NavigationStack {
            VStack(spacing: 0) {
                Group {
                    if isLoading && entries.isEmpty {
                        if showDelayedSpinner {
                            ProgressView()
                                .frame(maxWidth: .infinity, maxHeight: .infinity)
                        } else {
                            Color.clear
                                .frame(maxWidth: .infinity, maxHeight: .infinity)
                        }
                    } else if let errorMessage, entries.isEmpty {
                        VStack(spacing: 12) {
                            Text(errorMessage)
                                .font(.system(size: 13.5))
                                .foregroundStyle(p.danger)
                                .multilineTextAlignment(.center)
                            Button(L10n.t("重试", "Try again")) {
                                Task { await loadExchange() }
                            }
                            .buttonStyle(.bordered)
                        }
                        .padding(24)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                    } else if entries.isEmpty {
                        ContentUnavailableView(
                            L10n.t("暂无协作消息", "No exchange messages"),
                            systemImage: "bubble.left.and.bubble.right"
                        )
                    } else {
                        ScrollViewReader { proxy in
                            ZStack(alignment: .bottom) {
                                ScrollView {
                                    LazyVStack(alignment: .leading, spacing: 10) {
                                        ForEach(entries) { item in
                                            let isFromPeer = item.fromAgent == peerAgentId || item.author?.id == peerAgentId
                                            let senderName = isFromPeer ? (peerAgent?.name ?? peerAgentId) : (currentAgent?.name ?? agentId)
                                            VStack(alignment: isFromPeer ? .leading : .trailing, spacing: 3) {
                                                Text(senderName)
                                                    .font(.system(size: 11.5, weight: .semibold))
                                                    .foregroundStyle(p.textSecondary)
                                                Text(item.content ?? "")
                                                    .font(.system(size: 15))
                                                    .foregroundStyle(p.textPrimary)
                                                    .padding(.horizontal, 12)
                                                    .padding(.vertical, 8)
                                                    .background(isFromPeer ? p.assistantBubble : p.bgSurface2)
                                                    .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                                            }
                                            .frame(maxWidth: .infinity, alignment: isFromPeer ? .leading : .trailing)
                                        }
                                        Color.clear
                                            .frame(height: 1)
                                            .id("exchange-tail")
                                    }
                                    .padding(16)
                                    .background(
                                        ExchangeScrollBottomObserver { isScrolledPast in
                                            if showJumpToBottom != isScrolledPast {
                                                withAnimation(.easeOut(duration: 0.16)) {
                                                    showJumpToBottom = isScrolledPast
                                                }
                                            }
                                        }
                                    )
                                }
                                .modifier(ChatBottomScrollAnchorModifier())
                                .onAppear {
                                    if !didInitialScroll && !entries.isEmpty {
                                        didInitialScroll = true
                                        proxy.scrollTo("exchange-tail", anchor: .bottom)
                                    }
                                }
                                .onChange(of: entries.last?.id) { _, _ in
                                    if !didInitialScroll && !entries.isEmpty {
                                        didInitialScroll = true
                                        proxy.scrollTo("exchange-tail", anchor: .bottom)
                                    }
                                }

                                if showJumpToBottom {
                                    Button {
                                        RokBotHaptics.lightClick()
                                        withAnimation(.easeOut(duration: 0.2)) {
                                            proxy.scrollTo("exchange-tail", anchor: .bottom)
                                        }
                                    } label: {
                                        Image(systemName: "arrow.down")
                                            .font(.system(size: 17, weight: .semibold))
                                            .foregroundStyle(p.textPrimary)
                                            .frame(width: 36, height: 36)
                                            .rokBotGlassPill(in: Circle(), palette: p, scheme: scheme)
                                            .frame(width: 42, height: 42)
                                            .contentShape(Circle())
                                    }
                                    .buttonStyle(RokBotTactileButtonStyle())
                                    .accessibilityLabel(L10n.t("回到底部", "Jump to bottom"))
                                    .padding(.bottom, 10)
                                    .transition(.scale(scale: 0.9).combined(with: .opacity))
                                }
                            }
                        }
                    }
                }

                Divider().overlay(p.borderSubtle)
                HStack(spacing: 6) {
                    Image(systemName: "lock.fill")
                        .font(.system(size: 11))
                        .foregroundStyle(p.textMuted)
                    Text(L10n.t("只读协作记录 · 点击右上角打开完整对话", "Read-only exchange log · Tap Open Chat for full thread"))
                        .font(.system(size: 12))
                        .foregroundStyle(p.textMuted)
                        .lineLimit(1)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 10)
                .frame(maxWidth: .infinity)
                .background(p.bgSurface2.opacity(0.55))
            }
            .background(p.bgPaper.ignoresSafeArea())
            .navigationTitle(peerAgent?.name ?? peerAgentId)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.t("关闭", "Close")) { dismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button(L10n.t("打开对话", "Open Chat")) {
                        onOpenPeerChat(peerAgentId)
                    }
                }
            }
            .task { await loadExchange() }
        }
        .presentationDetents([.medium, .large])
        .presentationCornerRadius(RokBotRadius.sheet)
    }

    private func loadExchange() async {
        isLoading = true
        showDelayedSpinner = false
        errorMessage = nil
        let delayTask = Task {
            try? await Task.sleep(nanoseconds: 300_000_000)
            guard !Task.isCancelled else { return }
            showDelayedSpinner = true
        }
        defer {
            delayTask.cancel()
            isLoading = false
        }
        do {
            let raw = try await session.http.getAgentExchange(id: agentId, peerAgentId: peerAgentId, limit: 60)
            entries = raw.compactMap { TranscriptNormaliser.normalise($0) }
            if entries.isEmpty {
                showJumpToBottom = false
                didInitialScroll = false
            }
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}

private struct BoxHandoffCard: View {
    let reason: String
    var previewDataUrl: String? = nil
    let palette: RokBotPalette
    private var p: RokBotPalette { palette }
    let onTap: () -> Void

    @State private var previewImage: UIImage? = nil

    var body: some View {
        let displayImg = previewImage ?? previewDataUrl.flatMap { LinkHeroDataURLCache.cached($0) }
        VStack(alignment: .leading, spacing: 10) {
            if let displayImg {
                Image(uiImage: displayImg)
                    .resizable()
                    .scaledToFill()
                    .frame(maxWidth: .infinity)
                    .frame(height: 140)
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .stroke(p.borderSubtle, lineWidth: 0.75)
                    )
            } else if previewDataUrl != nil {
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(p.bgSurface2)
                    .frame(maxWidth: .infinity)
                    .frame(height: 140)
            }

            HStack(spacing: 12) {
                Image(systemName: "desktopcomputer")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(p.warning)
                Text(reason)
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(p.textPrimary)
                Spacer()
                Button(L10n.t("接管电脑", "Take over")) {
                    RokBotHaptics.lightClick()
                    onTap()
                }
                .font(.system(size: 13, weight: .bold))
                .foregroundStyle(p.accentText)
                .padding(.horizontal, 12)
                .frame(height: 32)
                .background(p.accent)
                .clipShape(Capsule())
            }
        }
        .padding(14)
        .background(p.bgCard)
        .clipShape(RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous).stroke(p.border, lineWidth: 1))
        .task(id: previewDataUrl) {
            guard let url = previewDataUrl, !url.isEmpty else { return }
            if LinkHeroDataURLCache.cached(url) != nil { return }
            await ChatScrollActivityMonitor.shared.waitUntilScrollSettles(settleNs: 120_000_000)
            guard !Task.isCancelled else { return }
            if let img = await LinkHeroDataURLCache.decodeDownsampledAsync(url, maxPixelSize: 720) {
                previewImage = img
            }
        }
    }
}

private struct RoutineSuggestionCard: View {
    let suggestion: NormalisedRoutineSuggestion
    let palette: RokBotPalette
    let onAccept: () async -> Bool
    let onDismiss: () async -> Bool

    @Environment(\.botTint) private var botTint
    @State private var isBusy = false

    private var accentColor: Color {
        botTint.enabled ? botTint.strong : palette.accent
    }

    private var onAccentColor: Color {
        botTint.enabled ? botTint.onSolid : palette.accentText
    }

    var body: some View {
        if suggestion.accepted || suggestion.dismissed {
            HStack(spacing: 8) {
                Image(systemName: suggestion.accepted ? "checkmark.circle.fill" : "minus.circle.fill")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(suggestion.accepted ? palette.success : palette.textMuted)
                Text(suggestion.name)
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(palette.textPrimary)
                    .lineLimit(1)
                Text("· \(suggestion.accepted ? L10n.t("已启用定时任务", "Routine enabled") : L10n.t("已忽略", "Dismissed"))")
                    .font(.system(size: 12.5))
                    .foregroundStyle(palette.textSecondary)
                Spacer(minLength: 4)
            }
            .padding(.horizontal, 13)
            .padding(.vertical, 10)
            .background(palette.bgCard)
            .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(palette.border, lineWidth: 1))
        } else {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    Image(systemName: "clock.arrow.circlepath")
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundStyle(accentColor)
                        .frame(width: 26, height: 26)
                        .background(accentColor.opacity(0.12))
                        .clipShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
                    VStack(alignment: .leading, spacing: 1) {
                        Text(L10n.t("建议定时任务", "Suggested Routine"))
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(palette.textMuted)
                        Text(suggestion.name)
                            .font(.system(size: 15, weight: .bold))
                            .foregroundStyle(palette.textPrimary)
                            .lineLimit(2)
                    }
                    Spacer()
                }

                HStack(spacing: 6) {
                    Image(systemName: "calendar.badge.clock")
                        .font(.system(size: 11.5))
                        .foregroundStyle(palette.textSecondary)
                    Text(suggestion.cron)
                        .font(.system(size: 12, design: .monospaced))
                        .foregroundStyle(palette.textSecondary)
                }
                .padding(.horizontal, 9)
                .padding(.vertical, 5)
                .background(palette.bgSurface2)
                .clipShape(Capsule())

                if !suggestion.prompt.isEmpty {
                    Text(suggestion.prompt)
                        .font(.system(size: 13.5))
                        .foregroundStyle(palette.textSecondary)
                        .lineLimit(4)
                }

                HStack(spacing: 8) {
                    Spacer()
                    Button {
                        guard !isBusy else { return }
                        RokBotHaptics.tick()
                        isBusy = true
                        Task {
                            _ = await onDismiss()
                            isBusy = false
                        }
                    } label: {
                        Text(L10n.t("忽略", "Dismiss"))
                            .font(.system(size: 13.5, weight: .semibold))
                            .foregroundStyle(palette.textSecondary)
                            .padding(.horizontal, 14)
                            .frame(height: 36)
                            .background(palette.bgSurface2)
                            .clipShape(Capsule())
                    }
                    .buttonStyle(RokBotTactileButtonStyle())
                    .disabled(isBusy)

                    Button {
                        guard !isBusy else { return }
                        RokBotHaptics.confirm()
                        isBusy = true
                        Task {
                            _ = await onAccept()
                            isBusy = false
                        }
                    } label: {
                        HStack(spacing: 6) {
                            if isBusy { ProgressView().scaleEffect(0.72).tint(onAccentColor) }
                            Text(L10n.t("创建任务", "Create routine"))
                                .font(.system(size: 13.5, weight: .bold))
                        }
                        .foregroundStyle(onAccentColor)
                        .padding(.horizontal, 16)
                        .frame(height: 36)
                        .background(accentColor)
                        .clipShape(Capsule())
                    }
                    .buttonStyle(RokBotTactileButtonStyle())
                    .disabled(isBusy)
                }
            }
            .padding(14)
            .background(palette.bgCard)
            .clipShape(RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous).stroke(palette.border, lineWidth: 1))
        }
    }
}

private struct StepDots: View {
    let count: Int
    let currentIndex: Int
    let accentColor: Color
    let palette: RokBotPalette

    var body: some View {
        HStack(spacing: 5) {
            ForEach(0..<count, id: \.self) { idx in
                let isCurrent = idx == currentIndex
                let isCompleted = idx < currentIndex
                Capsule(style: .continuous)
                    .fill(isCurrent ? accentColor : (isCompleted ? accentColor.opacity(0.45) : palette.textMuted.opacity(0.28)))
                    .frame(width: isCurrent ? 16 : 6, height: 5)
            }
            Spacer(minLength: 0)
        }
    }
}

private struct PrivacyNote: View {
    let palette: RokBotPalette

    var body: some View {
        HStack(spacing: 5) {
            Image(systemName: "lock.fill")
                .font(.system(size: 10))
                .foregroundStyle(palette.textMuted)
            Text(L10n.t("你的回答仅用于当前对话上下文", "Your reply is only shared in this conversation"))
                .font(.system(size: 11.5))
                .foregroundStyle(palette.textMuted)
        }
        .padding(.top, 2)
    }
}

@MainActor
enum LinkRemoteAssetCache {
    static let shared: NSCache<NSString, UIImage> = {
        let c = NSCache<NSString, UIImage>()
        c.countLimit = 80
        c.totalCostLimit = 24 * 1024 * 1024
        return c
    }()

    static func clearAll() {
        shared.removeAllObjects()
    }
}

private struct LinkRemoteAssetImage<Content: View>: View {
    let raw: String
    @ViewBuilder let content: (UIImage?) -> Content

    @State private var loadedAsset: (raw: String, image: UIImage)? = nil
    @State private var settled = false

    var body: some View {
        let currentImage = loadedAsset?.raw == raw ? loadedAsset?.image : nil
        let display = currentImage ?? LinkHeroDataURLCache.cached(raw) ?? LinkRemoteAssetCache.shared.object(forKey: raw as NSString)
        content(display)
            .task(id: raw) {
                loadedAsset = nil
                settled = false
                if raw.hasPrefix("data:") {
                    if LinkHeroDataURLCache.cached(raw) != nil {
                        settled = true
                        return
                    }
                    await ChatScrollActivityMonitor.shared.waitUntilScrollSettles(settleNs: 120_000_000)
                    guard !Task.isCancelled else { return }
                    if let decoded = await LinkHeroDataURLCache.decodeDownsampledAsync(raw, maxPixelSize: 720) {
                        loadedAsset = (raw, decoded)
                    }
                    settled = true
                    return
                }
                if LinkRemoteAssetCache.shared.object(forKey: raw as NSString) != nil {
                    settled = true
                    return
                }
                await ChatScrollActivityMonitor.shared.waitUntilScrollSettles(settleNs: 120_000_000)
                guard !Task.isCancelled else { return }
                guard let url = URL(string: raw),
                      ChatViewModel.isAllowedLinkPreviewURL(url) else {
                    settled = true
                    return
                }
                if let (data, _, _) = await ChatViewModel.fetchLinkPreviewImageData(
                    url: url,
                    maxBytes: ChatViewModel.linkPreviewImageMaxBytes
                ),
                   !Task.isCancelled {
                    let loaded = await Task.detached(priority: .utility) { () -> UIImage? in
                        let sourceOpts: [CFString: Any] = [kCGImageSourceShouldCache: false]
                        let thumbOpts: [CFString: Any] = [
                            kCGImageSourceCreateThumbnailFromImageAlways: true,
                            kCGImageSourceShouldCacheImmediately: true,
                            kCGImageSourceCreateThumbnailWithTransform: true,
                            kCGImageSourceThumbnailMaxPixelSize: 720,
                        ]
                        if let src = CGImageSourceCreateWithData(data as CFData, sourceOpts as CFDictionary),
                           let cg = CGImageSourceCreateThumbnailAtIndex(src, 0, thumbOpts as CFDictionary) {
                            return UIImage(cgImage: cg)
                        }
                        return UIImage(data: data)
                    }.value
                    if let loaded, !Task.isCancelled {
                        let cost = max(1, Int(loaded.size.width * loaded.size.height * loaded.scale * loaded.scale * 4))
                        LinkRemoteAssetCache.shared.setObject(loaded, forKey: raw as NSString, cost: cost)
                        loadedAsset = (raw, loaded)
                    }
                }
                settled = true
            }
    }
}

private struct LinkFaviconTile: View {
    let raw: String?
    let size: CGFloat
    let cornerRadius: CGFloat
    let palette: RokBotPalette
    var fallbackPageUrl: String? = nil

    @State private var fallbackIcon: UIImage? = nil

    var body: some View {
        let store = InlineLinkFaviconStore.shared
        let cachedFallback = fallbackIcon ?? fallbackPageUrl.flatMap { store.cachedIcon(for: $0) }
        Group {
            if let raw, !raw.isEmpty {
                LinkRemoteAssetImage(raw: raw) { img in
                    if let img {
                        Image(uiImage: img)
                            .resizable()
                            .scaledToFill()
                            .frame(width: size, height: size)
                            .clipShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
                    } else if let cachedFallback {
                        Image(uiImage: cachedFallback)
                            .resizable()
                            .scaledToFill()
                            .frame(width: size, height: size)
                            .clipShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
                    } else {
                        fallbackGlyph
                    }
                }
            } else if let cachedFallback {
                Image(uiImage: cachedFallback)
                    .resizable()
                    .scaledToFill()
                    .frame(width: size, height: size)
                    .clipShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
            } else {
                fallbackGlyph
            }
        }
        .task(id: "\(raw ?? "")|\(fallbackPageUrl ?? "")") {
            guard let pageStr = fallbackPageUrl,
                  let pageUrl = URL(string: pageStr) else { return }
            if let cached = store.cachedIcon(for: pageUrl) {
                fallbackIcon = cached
                return
            }
            await ChatScrollActivityMonitor.shared.waitUntilScrollSettles(settleNs: 120_000_000)
            guard !Task.isCancelled else { return }
            if await store.prefetchAndNotify(urls: [pageUrl]) {
                fallbackIcon = store.cachedIcon(for: pageUrl)
            }
        }
    }

    private var fallbackGlyph: some View {
        Image(systemName: "link")
            .font(.system(size: max(11, size * 0.42)))
            .foregroundStyle(palette.textSecondary)
            .frame(width: size, height: size)
            .background(palette.bgSurface2)
            .clipShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
    }
}

private struct InteractiveFormOptionPressStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(configuration.isPressed ? 0.70 : 1.0)
            .scaleEffect(configuration.isPressed ? 0.985 : 1.0)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

private struct AgentCommChip: View {
    let entry: TranscriptEntry
    let knownBots: [AgentSummary]
    let globalStyle: BotAvatarStyle
    let http: RokBotHTTPClient
    let palette: RokBotPalette
    let onOpenExchange: (String) -> Void

    private var p: RokBotPalette { palette }
    @State private var expanded = false
    @State private var pulse = false

    private var peerId: String? {
        if let sid = entry.subagentId, !sid.isEmpty { return sid }
        if let from = entry.fromAgent, !from.isEmpty { return from }
        if let to = entry.toAgent, !to.isEmpty { return to }
        return nil
    }

    private var peerBot: AgentSummary? {
        guard let peerId else { return nil }
        return knownBots.first(where: { $0.id == peerId || $0.name == entry.subagentName })
    }

    private var isRunning: Bool {
        let s = (entry.subagentStatus ?? "running").lowercased()
        return s == "running" || s == "pending" || s == "active"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button {
                RokBotHaptics.tick()
                if let peerId, !peerId.isEmpty {
                    onOpenExchange(peerId)
                } else {
                    withAnimation(.spring(response: 0.28, dampingFraction: 0.82)) {
                        expanded.toggle()
                    }
                }
            } label: {
                HStack(spacing: 8) {
                    ZStack(alignment: .bottomTrailing) {
                        if let peerBot {
                            AgentAvatarView(
                                agent: peerBot,
                                size: 20,
                                globalStyle: globalStyle,
                                http: http
                            )
                        } else {
                            Image(systemName: "person.2.wave.2.fill")
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(p.blueAccent)
                        }
                        if isRunning {
                            Circle()
                                .fill(p.blueAccent)
                                .frame(width: 7, height: 7)
                                .scaleEffect(pulse ? 1.35 : 0.85)
                                .opacity(pulse ? 0.5 : 1.0)
                                .overlay(Circle().stroke(p.toolBubble, lineWidth: 1))
                        }
                    }

                    Text(entry.subagentName ?? peerBot?.name ?? L10n.t("协作代理", "Subagent"))
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(p.textPrimary)
                        .lineLimit(1)

                    Text(isRunning ? L10n.t("协作中", "Active") : (entry.subagentStatus ?? L10n.t("已完成", "Done")))
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(isRunning ? p.blueAccent : p.textSecondary)

                    Image(systemName: peerId != nil ? "chevron.right" : "chevron.down")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(p.textMuted)
                        .rotationEffect(.degrees(peerId == nil && expanded ? 180 : 0))
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
                .background(p.toolBubble)
                .clipShape(Capsule())
                .overlay(Capsule().stroke(p.border.opacity(0.65), lineWidth: 0.75))
            }
            .buttonStyle(RokBotRowPressStyle())
            .onAppear {
                if isRunning {
                    withAnimation(.easeInOut(duration: 0.9).repeatForever(autoreverses: true)) {
                        pulse = true
                    }
                }
            }

            if expanded, let s = entry.subagentSummary, !s.isEmpty {
                Text(s)
                    .font(.system(size: 13))
                    .foregroundStyle(p.textSecondary)
                    .padding(10)
                    .background(p.toolBubble)
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .transition(.opacity.combined(with: .move(edge: .top)))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct PickedMediaTransferable: Transferable {
    let fileURL: URL
    let filenameExtension: String
    let mimeType: String

    static func loadBoundedLibraryUpload(from item: PhotosPickerItem) async throws -> (name: String, data: Data) {
        guard let picked = try? await item.loadTransferable(type: PickedMediaTransferable.self) else {
            throw LibraryUploadLimit.ReadError.unreadableFile
        }
        let resolvedType = item.supportedContentTypes.first(where: {
            $0.conforms(to: .movie) || $0.conforms(to: .video) || $0.conforms(to: .image)
        }) ?? item.supportedContentTypes.first
        let ext = resolvedType?.preferredFilenameExtension ?? picked.filenameExtension
        let name = "media-\(Int(Date().timeIntervalSince1970)).\(ext)"
        let data = try await LibraryUploadLimit.readBoundedFileOffMain(
            at: picked.fileURL,
            securityScoped: false,
            deleteTempFileOnFinish: true
        )
        return (name, data)
    }

    static func loadBoundedLibraryUpload(fromSecurityScopedURL url: URL) async throws -> (name: String, data: Data) {
        let data = try await LibraryUploadLimit.readBoundedFileOffMain(
            at: url,
            securityScoped: true,
            deleteTempFileOnFinish: false
        )
        return (url.lastPathComponent, data)
    }

    private static func copyToTempFile(_ received: ReceivedTransferredFile, ext: String) throws -> URL {
        let dest = FileManager.default.temporaryDirectory
            .appendingPathComponent("picked-\(UUID().uuidString).\(ext)")
        try FileManager.default.copyItem(at: received.file, to: dest)
        return dest
    }

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .movie) { received in
            let url = try copyToTempFile(received, ext: "mp4")
            return PickedMediaTransferable(fileURL: url, filenameExtension: "mp4", mimeType: "video/mp4")
        }
        FileRepresentation(importedContentType: .mpeg4Movie) { received in
            let url = try copyToTempFile(received, ext: "mp4")
            return PickedMediaTransferable(fileURL: url, filenameExtension: "mp4", mimeType: "video/mp4")
        }
        FileRepresentation(importedContentType: .quickTimeMovie) { received in
            let url = try copyToTempFile(received, ext: "mov")
            return PickedMediaTransferable(fileURL: url, filenameExtension: "mov", mimeType: "video/quicktime")
        }
        FileRepresentation(importedContentType: .png) { received in
            let url = try copyToTempFile(received, ext: "png")
            return PickedMediaTransferable(fileURL: url, filenameExtension: "png", mimeType: "image/png")
        }
        FileRepresentation(importedContentType: .gif) { received in
            let url = try copyToTempFile(received, ext: "gif")
            return PickedMediaTransferable(fileURL: url, filenameExtension: "gif", mimeType: "image/gif")
        }
        FileRepresentation(importedContentType: .image) { received in
            let url = try copyToTempFile(received, ext: "jpg")
            return PickedMediaTransferable(fileURL: url, filenameExtension: "jpg", mimeType: "image/jpeg")
        }
    }
}

private func mimeTypeForFilename(_ name: String) -> String {
    let ext = URL(fileURLWithPath: name).pathExtension.lowercased()
    if !ext.isEmpty, let ut = UTType(filenameExtension: ext), let mime = ut.preferredMIMEType {
        return mime
    }
    switch ext {
    case "mp4", "m4v": return "video/mp4"
    case "mov": return "video/quicktime"
    case "webm": return "video/webm"
    case "mp3": return "audio/mpeg"
    case "m4a": return "audio/mp4"
    case "wav": return "audio/wav"
    case "ogg": return "audio/ogg"
    case "aac": return "audio/aac"
    case "png": return "image/png"
    case "jpg", "jpeg": return "image/jpeg"
    case "webp": return "image/webp"
    case "gif": return "image/gif"
    case "pdf": return "application/pdf"
    case "md", "markdown": return "text/markdown"
    case "txt", "log": return "text/plain"
    case "json": return "application/json"
    case "zip": return "application/zip"
    default: return "application/octet-stream"
    }
}

private func attachmentKindResolved(_ att: AttachmentRef) -> String {
    if att.kind == "image" || att.kind == "video" || att.kind == "audio" {
        return att.kind
    }
    let mime = (att.mimeType ?? "").lowercased()
    if mime.hasPrefix("image/") { return "image" }
    if mime.hasPrefix("video/") { return "video" }
    if mime.hasPrefix("audio/") { return "audio" }
    let lower = att.name.lowercased()
    if lower.hasSuffix(".png") || lower.hasSuffix(".jpg") || lower.hasSuffix(".jpeg") || lower.hasSuffix(".webp") || lower.hasSuffix(".gif") {
        return "image"
    }
    if lower.hasSuffix(".mp4") || lower.hasSuffix(".mov") || lower.hasSuffix(".webm") || lower.hasSuffix(".m4v") || lower.hasSuffix(".mkv") {
        return "video"
    }
    if lower.hasSuffix(".mp3") || lower.hasSuffix(".m4a") || lower.hasSuffix(".wav") || lower.hasSuffix(".ogg") || lower.hasSuffix(".aac") {
        return "audio"
    }
    return "file"
}

private struct QueuedComposerAttachmentThumb: View {
    let att: ComposerAttachment
    let palette: RokBotPalette
    var onTapPreview: (() -> Void)? = nil
    var onRetry: (() -> Void)? = nil

    @State private var thumb: UIImage?
    @State private var videoDurationSec: Double? = nil

    private var isImage: Bool {
        att.mimeType.lowercased().hasPrefix("image/")
    }

    private var isVideo: Bool {
        att.mimeType.lowercased().hasPrefix("video/")
    }

    var body: some View {
        Button {
            if att.error != nil {
                onRetry?()
            } else {
                onTapPreview?()
            }
        } label: {
            ZStack {
                if let thumb {
                    Image(uiImage: thumb)
                        .resizable()
                        .scaledToFill()
                        .frame(width: 88, height: 88)
                        .clipped()
                    if isVideo {
                        Circle()
                            .fill(Color.black.opacity(0.52))
                            .frame(width: 30, height: 30)
                            .overlay(
                                Image(systemName: "play.fill")
                                    .font(.system(size: 12, weight: .bold))
                                    .foregroundStyle(.white)
                                    .offset(x: 1)
                            )
                    }
                    if isVideo, let videoDurationSec, videoDurationSec > 0 {
                        VStack {
                            Spacer()
                            HStack {
                                Spacer(minLength: 0)
                                VideoDurationPill(seconds: videoDurationSec, compact: true)
                            }
                            .padding(5)
                        }
                    }
                } else if isImage || isVideo {
                    VStack(spacing: 6) {
                        Image(systemName: isVideo ? "video.fill" : "photo")
                            .font(.system(size: 24))
                            .foregroundStyle(palette.textPrimary)
                        Text(att.name)
                            .font(.system(size: 10.5))
                            .lineLimit(1)
                            .truncationMode(.middle)
                            .foregroundStyle(palette.textSecondary)
                    }
                    .padding(8)
                } else {
                    VStack(spacing: 6) {
                        FileKindIcon(filename: att.name, mimeType: att.mimeType, size: 42)
                        Text(att.name)
                            .font(.system(size: 10.5, weight: .medium))
                            .lineLimit(1)
                            .truncationMode(.middle)
                            .foregroundStyle(palette.textSecondary)
                    }
                    .padding(.horizontal, 6)
                    .padding(.vertical, 6)
                }
            }
            .frame(width: 88, height: 88)
            .background(palette.bgSurface2)
            .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .stroke(palette.borderSubtle, lineWidth: 1)
            )
            .overlay(
                Group {
                    if att.error != nil {
                        ZStack {
                            Color.black.opacity(0.62)
                                .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                            VStack(spacing: 3) {
                                Image(systemName: "arrow.clockwise.circle.fill")
                                    .font(.system(size: 20, weight: .semibold))
                                    .foregroundStyle(palette.danger)
                                Text(L10n.t("重试", "Retry"))
                                    .font(.system(size: 10, weight: .bold))
                                    .foregroundStyle(.white)
                            }
                        }
                    } else if !att.isUploaded {
                        ZStack {
                            Color.black.opacity(0.32)
                                .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                            ProgressView(value: att.progress)
                                .progressViewStyle(.circular)
                                .tint(.white)
                        }
                    }
                }
            )
        }
        .buttonStyle(.plain)
        .accessibilityLabel(att.error != nil ? L10n.t("重试上传", "Retry upload") : L10n.t("预览 \(att.name)", "Preview \(att.name)"))
        .task(id: att.localPath) {
            guard !att.localPath.isEmpty else { return }
            if isImage {
                let path = att.localPath
                let img = await Task.detached(priority: .userInitiated) {
                    DataURLImageDecoder.decodeFileDownsampled(path: path, maxPixelSize: 320)
                }.value
                if !Task.isCancelled, let img {
                    thumb = img
                }
            } else if isVideo {
                let url = URL(fileURLWithPath: att.localPath)
                let key = "queued|\(att.localPath)"
                if let cached = VideoThumbnailCache.shared.image(for: key) {
                    thumb = cached
                } else if let poster = await generateVideoPosterThumbnail(url: url, headers: [:]) {
                    VideoThumbnailCache.shared.setImage(poster, for: key)
                    thumb = poster
                }
                let asset = AVURLAsset(url: url)
                if let loaded = try? await asset.load(.duration), loaded.seconds.isFinite, loaded.seconds > 0 {
                    videoDurationSec = loaded.seconds
                }
            }
        }
    }
}

private struct QueuedAttachmentPreviewSheet: View {
    let att: ComposerAttachment
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme
    @State private var loadedImage: UIImage?
    @State private var loadFailed = false

    var body: some View {
        let url = URL(fileURLWithPath: att.localPath)
        let mime = att.mimeType.lowercased()
        if mime.hasPrefix("image/") {
            NavigationStack {
                ZStack {
                    Color.black.ignoresSafeArea()
                    if let img = loadedImage {
                        Image(uiImage: img)
                            .resizable()
                            .scaledToFit()
                            .padding(12)
                    } else if loadFailed {
                        VStack(spacing: 8) {
                            Image(systemName: "photo.badge.exclamationmark")
                                .font(.system(size: 28))
                                .foregroundStyle(.white.opacity(0.75))
                            Text(L10n.t("无法解析此图片", "Could not decode image"))
                                .font(.subheadline)
                                .foregroundStyle(.white.opacity(0.75))
                        }
                    } else {
                        ProgressView().tint(.white)
                    }
                }
                .task(id: att.localPath) {
                    loadedImage = nil
                    loadFailed = false
                    let path = att.localPath
                    let img = await Task.detached(priority: .userInitiated) {
                        DataURLImageDecoder.decodeFileDownsampled(path: path, maxPixelSize: 4096)
                    }.value
                    if !Task.isCancelled {
                        loadedImage = img
                        loadFailed = (img == nil)
                    }
                }
                .navigationTitle(att.name)
                .navigationBarTitleDisplayMode(.inline)
                .toolbarColorScheme(.dark, for: .navigationBar)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button(L10n.t("关闭", "Close")) { dismiss() }
                    }
                }
            }
        } else if mime.hasPrefix("video/") {
            FullscreenVideoPlayerView(
                att: AttachmentRef(kind: "video", path: att.localPath, name: att.name, mimeType: att.mimeType),
                agentId: "",
                http: RokBotHTTPClient(),
                initialSpec: (url: url, headers: [:]),
                onDismiss: { dismiss() }
            )
        } else {
            FilePreviewSheet(
                filename: att.name,
                mimeType: att.mimeType,
                sizeBytes: nil,
                fileURL: url
            )
        }
    }
}

private struct LightboxImageItem: Identifiable, Equatable {
    let id: String
    let entryId: String
    let attachment: AttachmentRef
    let displayName: String
    var initialImage: UIImage?

    static func cleanDisplayName(from raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "Image" }
        let url = URL(fileURLWithPath: trimmed)
        let ext = url.pathExtension.lowercased()
        if ["png", "jpg", "jpeg", "webp", "gif", "heic", "heif"].contains(ext) {
            let base = url.deletingPathExtension().lastPathComponent
            if !base.isEmpty { return base }
        }
        return trimmed
    }

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.id == rhs.id && lhs.entryId == rhs.entryId && lhs.displayName == rhs.displayName
    }
}

private struct LightboxSessionState: Identifiable {
    let id = UUID()
    let items: [LightboxImageItem]
    let initialIndex: Int
}

private struct ZoomableLightboxView: View {
    let items: [LightboxImageItem]
    let initialIndex: Int
    let sourceAgentId: String
    let agents: [AgentSummary]
    let globalStyle: BotAvatarStyle
    let http: RokBotHTTPClient
    let memberAvatars: (AgentSummary) -> [AgentSummary]
    let onSaveStatus: (Bool) -> Void
    let onSaveMessage: ((String) -> Void)?
    let onForwardImage: (AgentSummary, LightboxImageItem, UIImage) -> Void
    let onSendReply: (LightboxImageItem, String) -> Void
    var onStartVoiceCall: (() -> Void)? = nil
    let onDismiss: () -> Void

    @State private var currentIndex: Int
    @State private var loadedImages: [String: UIImage] = [:]
    @State private var fullResLoadedIds: Set<String> = []
    @State private var showChrome = true
    @State private var showMoreMenu = false
    @State private var isSelectingMultiple = false
    @State private var selectedItemIds: Set<String> = []
    @State private var isBatchSaving = false
    @State private var batchProgressText: String? = nil
    @State private var showForwardSheet = false
    @State private var showCaptionEditor = false
    @State private var captionDraft = ""
    @State private var editedCaptions: [String: String] = [:]
    @State private var replyText = ""
    @State private var isPageZoomed = false
    @State private var dismissDragY: CGFloat = 0
    @State private var isDraggingToDismiss = false
    @FocusState private var replyFocused: Bool

    init(
        items: [LightboxImageItem],
        initialIndex: Int,
        sourceAgentId: String,
        agents: [AgentSummary],
        globalStyle: BotAvatarStyle,
        http: RokBotHTTPClient,
        memberAvatars: @escaping (AgentSummary) -> [AgentSummary],
        onSaveStatus: @escaping (Bool) -> Void,
        onSaveMessage: ((String) -> Void)? = nil,
        onForwardImage: @escaping (AgentSummary, LightboxImageItem, UIImage) -> Void,
        onSendReply: @escaping (LightboxImageItem, String) -> Void,
        onStartVoiceCall: (() -> Void)? = nil,
        onDismiss: @escaping () -> Void
    ) {
        self.items = items
        self.initialIndex = initialIndex
        self.sourceAgentId = sourceAgentId
        self.agents = agents
        self.globalStyle = globalStyle
        self.http = http
        self.memberAvatars = memberAvatars
        self.onSaveStatus = onSaveStatus
        self.onSaveMessage = onSaveMessage
        self.onForwardImage = onForwardImage
        self.onSendReply = onSendReply
        self.onStartVoiceCall = onStartVoiceCall
        self.onDismiss = onDismiss
        let clamped = min(max(0, initialIndex), max(0, items.count - 1))
        _currentIndex = State(initialValue: clamped)
        var initialMap: [String: UIImage] = [:]
        var initialFullIds: Set<String> = []
        let hostKey = http.currentHostCacheKeySync()
        for item in items {
            if let full = ChatAttachmentImageCache.shared.fullImage(agentId: sourceAgentId, attachment: item.attachment, hostKey: hostKey) {
                initialMap[item.id] = full
                initialFullIds.insert(item.id)
            } else if let img = item.initialImage ?? ChatAttachmentImageCache.shared.bestImage(agentId: sourceAgentId, attachment: item.attachment, hostKey: hostKey) {
                initialMap[item.id] = img
            }
        }
        _loadedImages = State(initialValue: initialMap)
        _fullResLoadedIds = State(initialValue: initialFullIds)
    }

    private var activeItem: LightboxImageItem? {
        guard !items.isEmpty else { return nil }
        let idx = min(max(0, currentIndex), items.count - 1)
        return items[idx]
    }

    private var activeImage: UIImage? {
        guard let activeItem else { return nil }
        return loadedImages[activeItem.id] ?? activeItem.initialImage
    }

    private func resolvedDisplayName(for item: LightboxImageItem) -> String {
        if let edited = editedCaptions[item.id]?.trimmingCharacters(in: .whitespacesAndNewlines), !edited.isEmpty {
            return edited
        }
        return item.displayName
    }

    var body: some View {
        let backdropOpacity = 1.0 - 0.85 * min(1.0, abs(dismissDragY) / 280.0)
        ZStack {
            Color.black.opacity(backdropOpacity).ignoresSafeArea()

            if !items.isEmpty {
                TabView(selection: $currentIndex) {
                    ForEach(Array(items.enumerated()), id: \.element.id) { idx, item in
                        LightboxZoomablePage(
                            item: item,
                            image: loadedImages[item.id] ?? item.initialImage,
                            isFullResLoaded: fullResLoadedIds.contains(item.id),
                            agentId: sourceAgentId,
                            http: http,
                            dismissDragY: idx == currentIndex ? dismissDragY : 0,
                            onLoaded: { img, isFull in
                                loadedImages[item.id] = img
                                if isFull {
                                    fullResLoadedIds.insert(item.id)
                                }
                            },
                            onZoomChanged: { zoomed in
                                if idx == currentIndex {
                                    isPageZoomed = zoomed
                                }
                            },
                            onSingleTap: {
                                if showMoreMenu {
                                    withAnimation(.easeOut(duration: 0.14)) {
                                        showMoreMenu = false
                                    }
                                } else {
                                    withAnimation(.easeInOut(duration: 0.18)) {
                                        showChrome.toggle()
                                    }
                                }
                            },
                            onDismissDragChanged: { translationY in
                                guard idx == currentIndex else { return }
                                if !isDraggingToDismiss {
                                    isDraggingToDismiss = true
                                }
                                dismissDragY = translationY
                            },
                            onDismissDragEnded: { translationY, predictedY in
                                guard idx == currentIndex else { return }
                                if abs(translationY) > 130 || abs(predictedY) > 260 {
                                    RokBotHaptics.lightClick()
                                    let exitY: CGFloat = translationY >= 0 ? 540 : -540
                                    withAnimation(.easeOut(duration: 0.18)) {
                                        dismissDragY = exitY
                                    }
                                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.14) {
                                        onDismiss()
                                    }
                                } else {
                                    withAnimation(RokBotMotion.sheet) {
                                        dismissDragY = 0
                                        isDraggingToDismiss = false
                                    }
                                }
                            }
                        )
                        .tag(idx)
                    }
                }
                .tabViewStyle(.page(indexDisplayMode: .never))
                .scrollDisabled(isPageZoomed || isDraggingToDismiss)
                .onChange(of: currentIndex) { _, _ in
                    isPageZoomed = false
                    showMoreMenu = false
                    dismissDragY = 0
                    isDraggingToDismiss = false
                }
            }

            if showMoreMenu {
                Color.black.opacity(0.001)
                    .ignoresSafeArea()
                    .onTapGesture {
                        withAnimation(.easeOut(duration: 0.14)) {
                            showMoreMenu = false
                        }
                    }
                    .zIndex(8)
            }

            if showChrome && !isDraggingToDismiss {
                VStack(spacing: 0) {
                    // Top bar: [X] --- [Pencil] --- [...]
                    ZStack(alignment: .topTrailing) {
                        HStack {
                            HStack(spacing: 8) {
                                Button(action: onDismiss) {
                                    Image(systemName: "xmark")
                                        .font(.system(size: 16, weight: .semibold))
                                        .foregroundStyle(.white)
                                        .frame(width: 42, height: 42)
                                        .background(Color.white.opacity(0.16))
                                        .clipShape(Circle())
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel(L10n.t("关闭", "Close"))

                                if let counterLabel = ChatViewModel.lightboxCounterLabel(
                                    currentIndex: currentIndex,
                                    totalCount: items.count
                                ) {
                                    Text(counterLabel)
                                        .font(.system(size: 12.5, weight: .semibold, design: .monospaced))
                                        .monospacedDigit()
                                        .foregroundStyle(.white)
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 6)
                                        .background(.ultraThinMaterial, in: Capsule())
                                        .accessibilityLabel(counterLabel)
                                }
                            }

                            Spacer()

                            Button {
                                RokBotHaptics.tick()
                                if let activeItem {
                                    captionDraft = resolvedDisplayName(for: activeItem)
                                    showCaptionEditor = true
                                } else {
                                    replyFocused = true
                                }
                            } label: {
                                Image(systemName: "pencil")
                                    .font(.system(size: 16, weight: .medium))
                                    .foregroundStyle(.white)
                                    .frame(width: 42, height: 42)
                                    .background(Color.white.opacity(0.16))
                                    .clipShape(Circle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(L10n.t("编辑说明", "Edit caption"))

                            Spacer()

                            if items.count > 1 {
                                Button {
                                    RokBotHaptics.tick()
                                    if isSelectingMultiple {
                                        isSelectingMultiple = false
                                        selectedItemIds.removeAll()
                                    } else {
                                        isSelectingMultiple = true
                                        if let activeItem {
                                            selectedItemIds = [activeItem.id]
                                        }
                                    }
                                } label: {
                                    Text(isSelectingMultiple ? L10n.t("完成", "Done") : L10n.t("多选", "Select"))
                                        .font(.system(size: 13, weight: .semibold))
                                        .foregroundStyle(isSelectingMultiple ? Color.black : Color.white)
                                        .padding(.horizontal, 12)
                                        .frame(height: 36)
                                        .background(isSelectingMultiple ? Color.white : Color.white.opacity(0.16))
                                        .clipShape(Capsule())
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel(isSelectingMultiple ? L10n.t("完成", "Done") : L10n.t("多选", "Select"))
                            }

                            Button {
                                RokBotHaptics.tick()
                                withAnimation(.spring(response: 0.22, dampingFraction: 0.86)) {
                                    showMoreMenu.toggle()
                                }
                            } label: {
                                Image(systemName: "ellipsis")
                                    .font(.system(size: 17, weight: .semibold))
                                    .foregroundStyle(.white)
                                    .frame(width: 42, height: 42)
                                    .background(Color.white.opacity(0.16))
                                    .clipShape(Circle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(L10n.t("更多", "More"))
                        }
                        .padding(.horizontal, 16)
                        .padding(.top, 10)

                        if showMoreMenu {
                            moreDropdownMenu
                                .padding(.top, 60)
                                .padding(.trailing, 16)
                                .transition(.scale(scale: 0.92, anchor: .topTrailing).combined(with: .opacity))
                        }
                    }

                    Spacer()

                    // Bottom stack: image title + optional 48pt thumbnail strip (>1 item only) + dark composer pill
                    if let activeItem {
                        let shownName = resolvedDisplayName(for: activeItem)
                        VStack(spacing: 12) {
                            Text(shownName)
                                .font(.system(size: 14.5, weight: .medium))
                                .foregroundStyle(.white.opacity(0.92))
                                .multilineTextAlignment(.center)
                                .lineLimit(3)
                                .padding(.horizontal, 24)

                            if isBatchSaving && !isSelectingMultiple, let progress = batchProgressText {
                                HStack(spacing: 8) {
                                    ProgressView()
                                        .scaleEffect(0.75)
                                        .tint(.white)
                                    Text(L10n.t("正在保存 \(progress)…", "Saving \(progress)…"))
                                        .font(.system(size: 12.5, weight: .medium))
                                        .monospacedDigit()
                                        .foregroundStyle(.white)
                                }
                                .padding(.horizontal, 14)
                                .padding(.vertical, 7)
                                .background(.ultraThinMaterial, in: Capsule())
                            }

                            if items.count > 1 && isSelectingMultiple {
                                let allSelected = selectedItemIds.count >= items.count
                                HStack(spacing: 10) {
                                    Button {
                                        RokBotHaptics.tick()
                                        if allSelected {
                                            selectedItemIds.removeAll()
                                        } else {
                                            selectedItemIds = Set(items.map(\.id))
                                        }
                                    } label: {
                                        Text(allSelected ? L10n.t("取消全选", "Clear") : L10n.t("全选", "Select all"))
                                            .font(.system(size: 12.5, weight: .medium))
                                            .foregroundStyle(.white)
                                    }
                                    .buttonStyle(.plain)

                                    Text(L10n.t("已选 \(selectedItemIds.count)/\(items.count)", "\(selectedItemIds.count)/\(items.count)"))
                                        .font(.system(size: 12.5, weight: .medium))
                                        .monospacedDigit()
                                        .foregroundStyle(.white.opacity(0.78))

                                    Button {
                                        RokBotHaptics.confirm()
                                        let targets = items.filter { selectedItemIds.contains($0.id) }
                                        saveMultipleItemsToPhotoLibrary(targets)
                                    } label: {
                                        Text(isBatchSaving
                                            ? L10n.t("保存中…", "Saving…")
                                            : L10n.t("保存 (\(selectedItemIds.count))", "Save (\(selectedItemIds.count))"))
                                            .font(.system(size: 12.5, weight: .semibold))
                                            .foregroundStyle(.black)
                                            .padding(.horizontal, 12)
                                            .padding(.vertical, 6)
                                            .background(selectedItemIds.isEmpty || isBatchSaving ? Color.white.opacity(0.35) : Color.white)
                                            .clipShape(Capsule())
                                    }
                                    .buttonStyle(.plain)
                                    .disabled(selectedItemIds.isEmpty || isBatchSaving)
                                }
                                .padding(.horizontal, 12)
                                .padding(.vertical, 7)
                                .background(.ultraThinMaterial, in: Capsule())
                            }

                            if items.count > 1 {
                                ScrollViewReader { thumbProxy in
                                    ScrollView(.horizontal, showsIndicators: false) {
                                        HStack(spacing: 8) {
                                            ForEach(Array(items.enumerated()), id: \.element.id) { idx, thumbItem in
                                                let isSelected = idx == currentIndex
                                                let isBatchChecked = isSelectingMultiple && selectedItemIds.contains(thumbItem.id)
                                                Button {
                                                    RokBotHaptics.tick()
                                                    if isSelectingMultiple {
                                                        if selectedItemIds.contains(thumbItem.id) {
                                                            selectedItemIds.remove(thumbItem.id)
                                                        } else {
                                                            selectedItemIds.insert(thumbItem.id)
                                                        }
                                                    }
                                                    withAnimation(.spring(response: 0.25, dampingFraction: 0.86)) {
                                                        currentIndex = idx
                                                    }
                                                } label: {
                                                    ZStack(alignment: .topTrailing) {
                                                        LightboxThumbnailCell(
                                                            item: thumbItem,
                                                            image: loadedImages[thumbItem.id] ?? thumbItem.initialImage,
                                                            isSelected: isSelected || isBatchChecked,
                                                            agentId: sourceAgentId,
                                                            http: http
                                                        ) { img, isFull in
                                                            loadedImages[thumbItem.id] = img
                                                            if isFull {
                                                                fullResLoadedIds.insert(thumbItem.id)
                                                            }
                                                        }
                                                        if isSelectingMultiple {
                                                            Image(systemName: isBatchChecked ? "checkmark.circle.fill" : "circle")
                                                                .font(.system(size: 16, weight: .semibold))
                                                                .foregroundStyle(Color.white)
                                                                .background(
                                                                    Circle().fill(isBatchChecked ? Color(white: 0.16) : Color.black.opacity(0.45))
                                                                )
                                                                .padding(2)
                                                        }
                                                    }
                                                }
                                                .buttonStyle(.plain)
                                                .id(idx)
                                            }
                                        }
                                        .padding(.horizontal, 20)
                                        .frame(minWidth: UIScreen.main.bounds.width)
                                    }
                                    .onAppear {
                                        thumbProxy.scrollTo(currentIndex, anchor: .center)
                                    }
                                    .onChange(of: currentIndex) { _, next in
                                        withAnimation(.easeOut(duration: 0.2)) {
                                            thumbProxy.scrollTo(next, anchor: .center)
                                        }
                                    }
                                }
                            }

                            // Bottom dark composer pill: "Message about \"<name>\"" + [Send ↑]
                            let trimmedReply = replyText.trimmingCharacters(in: .whitespacesAndNewlines)
                            HStack(spacing: 8) {
                                ZStack(alignment: .leading) {
                                    if replyText.isEmpty {
                                        Text(L10n.t(
                                            "关于「\(shownName)」发消息",
                                            "Message about \"\(shownName)\""
                                        ))
                                        .font(.system(size: 15))
                                        .foregroundStyle(Color.white.opacity(0.45))
                                        .lineLimit(1)
                                        .allowsHitTesting(false)
                                    }
                                    TextField("", text: $replyText)
                                        .font(.system(size: 15))
                                        .foregroundStyle(.white)
                                        .tint(.white)
                                        .focused($replyFocused)
                                        .submitLabel(.send)
                                        .onSubmit {
                                            submitReply(for: activeItem)
                                        }
                                }
                                .padding(.leading, 16)

                                if trimmedReply.isEmpty, let onStartVoiceCall {
                                    Button {
                                        RokBotHaptics.lightClick()
                                        onStartVoiceCall()
                                    } label: {
                                        Image(systemName: "phone.fill")
                                            .font(.system(size: 14, weight: .semibold))
                                            .foregroundStyle(Color.black)
                                            .frame(width: 34, height: 34)
                                            .background(Color.white)
                                            .clipShape(Circle())
                                    }
                                    .buttonStyle(.plain)
                                    .padding(.trailing, 5)
                                    .accessibilityLabel(L10n.t("语音通话", "Voice call"))
                                } else {
                                    Button {
                                        submitReply(for: activeItem)
                                    } label: {
                                        Image(systemName: "arrow.up")
                                            .font(.system(size: 15, weight: .bold))
                                            .foregroundStyle(trimmedReply.isEmpty ? Color.white.opacity(0.45) : Color.black)
                                            .frame(width: 34, height: 34)
                                            .background(trimmedReply.isEmpty ? Color.white.opacity(0.16) : Color.white)
                                            .clipShape(Circle())
                                    }
                                    .buttonStyle(.plain)
                                    .disabled(trimmedReply.isEmpty)
                                    .padding(.trailing, 5)
                                    .accessibilityLabel(L10n.t("发送", "Send"))
                                }
                            }
                            .frame(height: 44)
                            .background(Color(rokHex: "#1C1C1E"))
                            .clipShape(Capsule())
                            .overlay(
                                Capsule()
                                    .stroke(Color.white.opacity(0.14), lineWidth: 1)
                            )
                            .padding(.horizontal, 16)
                            .padding(.bottom, 12)
                        }
                        .padding(.top, 12)
                        .background(
                            LinearGradient(
                                colors: [Color.black.opacity(0), Color.black.opacity(0.82), Color.black],
                                startPoint: .top,
                                endPoint: .bottom
                            )
                            .allowsHitTesting(false)
                        )
                    }
                }
                .zIndex(10)
            }
        }
        .animation(.easeOut(duration: 0.14), value: isDraggingToDismiss)
        .task(id: items.map(\.id)) {
            await preloadGalleryItemsPrioritized()
        }
        .sheet(isPresented: $showForwardSheet) {
            forwardTargetSheet
        }
        .alert(L10n.t("编辑说明", "Edit caption"), isPresented: $showCaptionEditor) {
            TextField(L10n.t("图片说明…", "Caption…"), text: $captionDraft)
            Button(L10n.t("取消", "Cancel"), role: .cancel) {}
            Button(L10n.t("保存", "Save")) {
                if let activeItem {
                    editedCaptions[activeItem.id] = captionDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                }
            }
        }
    }

    private var moreDropdownMenu: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                RokBotHaptics.confirm()
                showMoreMenu = false
                if let currentImg = activeImage {
                    UIPasteboard.general.image = currentImg
                }
            } label: {
                HStack(spacing: 12) {
                    Image(systemName: "doc.on.doc")
                        .font(.system(size: 15, weight: .medium))
                        .frame(width: 20)
                    Text(L10n.t("复制图片", "Copy Image"))
                        .font(.system(size: 16, weight: .regular))
                    Spacer()
                }
                .foregroundStyle(Color(rokHex: "#141414"))
                .padding(.horizontal, 16)
                .frame(height: 48)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            Divider().opacity(0.35)

            Button {
                RokBotHaptics.lightClick()
                showMoreMenu = false
                if activeImage != nil {
                    showForwardSheet = true
                }
            } label: {
                HStack(spacing: 12) {
                    Image(systemName: "arrowshape.turn.up.right")
                        .font(.system(size: 15, weight: .medium))
                        .frame(width: 20)
                    Text(L10n.t("转发", "Forward"))
                        .font(.system(size: 16, weight: .regular))
                    Spacer()
                }
                .foregroundStyle(Color(rokHex: "#141414"))
                .padding(.horizontal, 16)
                .frame(height: 48)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            Divider().opacity(0.35)

            if let currentImg = activeImage, let activeItem {
                ShareLink(
                    item: Image(uiImage: currentImg),
                    preview: SharePreview(activeItem.displayName, image: Image(uiImage: currentImg))
                ) {
                    HStack(spacing: 12) {
                        Image(systemName: "square.and.arrow.up")
                            .font(.system(size: 15, weight: .medium))
                            .frame(width: 20)
                        Text(L10n.t("分享", "Share"))
                            .font(.system(size: 16, weight: .regular))
                        Spacer()
                    }
                    .foregroundStyle(Color(rokHex: "#141414"))
                    .padding(.horizontal, 16)
                    .frame(height: 48)
                    .contentShape(Rectangle())
                }
                .simultaneousGesture(TapGesture().onEnded {
                    showMoreMenu = false
                })

                Divider().opacity(0.35)
            }

            Button {
                RokBotHaptics.lightClick()
                showMoreMenu = false
                if let currentImg = activeImage {
                    saveImageToPhotoLibrary(currentImg)
                }
            } label: {
                HStack(spacing: 12) {
                    Image(systemName: "square.and.arrow.down")
                        .font(.system(size: 15, weight: .medium))
                        .frame(width: 20)
                    Text(L10n.t("保存", "Save"))
                        .font(.system(size: 16, weight: .regular))
                    Spacer()
                }
                .foregroundStyle(Color(rokHex: "#141414"))
                .padding(.horizontal, 16)
                .frame(height: 48)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if items.count > 1 {
                Divider().opacity(0.35)

                Button {
                    RokBotHaptics.lightClick()
                    showMoreMenu = false
                    saveMultipleItemsToPhotoLibrary(items)
                } label: {
                    HStack(spacing: 12) {
                        Image(systemName: "arrow.down.to.line.compact")
                            .font(.system(size: 15, weight: .medium))
                            .frame(width: 20)
                        Text(L10n.t("保存全部 (\(items.count))", "Save All (\(items.count))"))
                            .font(.system(size: 16, weight: .regular))
                        Spacer()
                    }
                    .foregroundStyle(Color(rokHex: "#141414"))
                    .padding(.horizontal, 16)
                    .frame(height: 48)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                Divider().opacity(0.35)

                Button {
                    RokBotHaptics.tick()
                    showMoreMenu = false
                    isSelectingMultiple = true
                    if let activeItem {
                        selectedItemIds = [activeItem.id]
                    }
                } label: {
                    HStack(spacing: 12) {
                        Image(systemName: "checkmark.circle")
                            .font(.system(size: 15, weight: .medium))
                            .frame(width: 20)
                        Text(L10n.t("多选保存", "Select to Save"))
                            .font(.system(size: 16, weight: .regular))
                        Spacer()
                    }
                    .foregroundStyle(Color(rokHex: "#141414"))
                    .padding(.horizontal, 16)
                    .frame(height: 48)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
        .frame(width: 196)
        .background(Color.white)
        .clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
        .shadow(color: Color.black.opacity(0.32), radius: 18, y: 8)
    }

    private var forwardTargetSheet: some View {
        NavigationStack {
            List {
                ForEach(agents) { target in
                    Button {
                        showForwardSheet = false
                        if let activeItem, let img = activeImage {
                            onForwardImage(target, activeItem, img)
                        }
                    } label: {
                        HStack(spacing: 12) {
                            AgentAvatarView(
                                agent: target,
                                members: memberAvatars(target),
                                size: 40,
                                globalStyle: globalStyle,
                                http: http
                            )
                            VStack(alignment: .leading, spacing: 2) {
                                Text(target.name)
                                    .font(.system(size: 16, weight: .semibold))
                                    .foregroundStyle(.primary)
                                if !target.title.isEmpty {
                                    Text(target.title)
                                        .font(.system(size: 13))
                                        .foregroundStyle(.secondary)
                                        .lineLimit(1)
                                }
                            }
                        }
                        .padding(.vertical, 4)
                    }
                }
            }
            .navigationTitle(L10n.t("转发图片给…", "Forward image to…"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.t("取消", "Cancel")) {
                        showForwardSheet = false
                    }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }

    private func submitReply(for item: LightboxImageItem) {
        let trimmed = replyText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        RokBotHaptics.confirm()
        replyText = ""
        replyFocused = false
        onSendReply(item, trimmed)
    }

    private func saveImageToPhotoLibrary(_ img: UIImage) {
        PHPhotoLibrary.requestAuthorization(for: .addOnly) { status in
            guard status == .authorized || status == .limited else {
                DispatchQueue.main.async { onSaveStatus(false) }
                return
            }
            PHPhotoLibrary.shared().performChanges({
                PHAssetChangeRequest.creationRequestForAsset(from: img)
            }) { success, _ in
                DispatchQueue.main.async { onSaveStatus(success) }
            }
        }
    }

    private func preloadGalleryItemsPrioritized() async {
        guard !items.isEmpty else { return }
        let start = min(max(0, currentIndex), items.count - 1)
        var ordered: [LightboxImageItem] = []
        var seen: Set<String> = []
        func push(_ idx: Int) {
            guard idx >= 0, idx < items.count else { return }
            let item = items[idx]
            if seen.insert(item.id).inserted {
                ordered.append(item)
            }
        }
        push(start)
        for delta in 1...items.count {
            push(start - delta)
            push(start + delta)
        }
        let pending = ordered.filter { !fullResLoadedIds.contains($0.id) }
        guard !pending.isEmpty else { return }
        let agentIdCopy = sourceAgentId
        let httpClient = http
        let maxConcurrent = 3
        await withTaskGroup(of: (String, UIImage, Bool)?.self) { group in
            var nextIdx = 0
            func enqueueNext() {
                while nextIdx < pending.count {
                    let target = pending[nextIdx]
                    nextIdx += 1
                    group.addTask {
                        let hostKey = httpClient.currentHostCacheKeySync()
                        if let cachedFull = ChatAttachmentImageCache.shared.fullImage(agentId: agentIdCopy, attachment: target.attachment, hostKey: hostKey) {
                            return (target.id, cachedFull, true)
                        }
                        if let decoded = await loadLightboxAttachmentImage(att: target.attachment, agentId: agentIdCopy, http: httpClient) {
                            let isFull = ChatAttachmentImageCache.shared.fullImage(agentId: agentIdCopy, attachment: target.attachment, hostKey: hostKey) != nil
                            return (target.id, decoded, isFull)
                        }
                        return nil
                    }
                    return
                }
            }
            for _ in 0..<min(maxConcurrent, pending.count) {
                enqueueNext()
            }
            for await result in group {
                if let (id, img, isFull) = result {
                    await MainActor.run {
                        if isFull || loadedImages[id] == nil {
                            loadedImages[id] = img
                        }
                        if isFull {
                            fullResLoadedIds.insert(id)
                        }
                    }
                }
                if !Task.isCancelled {
                    enqueueNext()
                }
            }
        }
    }

    private func saveMultipleItemsToPhotoLibrary(_ targets: [LightboxImageItem]) {
        guard !targets.isEmpty, !isBatchSaving else { return }
        isBatchSaving = true
        batchProgressText = "1/\(targets.count)"
        Task {
            defer {
                DispatchQueue.main.async {
                    self.isBatchSaving = false
                    self.batchProgressText = nil
                    if self.isSelectingMultiple {
                        self.isSelectingMultiple = false
                        self.selectedItemIds.removeAll()
                    }
                }
            }
            let status = await PHPhotoLibrary.requestAuthorization(for: .addOnly)
            guard status == .authorized || status == .limited else {
                await MainActor.run { onSaveStatus(false) }
                return
            }
            var imagesToSave: [UIImage] = []
            let hostKey = http.currentHostCacheKeySync()
            for (pos, item) in targets.enumerated() {
                await MainActor.run {
                    batchProgressText = "\(pos + 1)/\(targets.count)"
                }
                if let full = ChatAttachmentImageCache.shared.fullImage(agentId: sourceAgentId, attachment: item.attachment, hostKey: hostKey) {
                    imagesToSave.append(full)
                    await MainActor.run {
                        loadedImages[item.id] = full
                        fullResLoadedIds.insert(item.id)
                    }
                } else if let decoded = await loadLightboxAttachmentImage(att: item.attachment, agentId: sourceAgentId, http: http) {
                    let isFull = ChatAttachmentImageCache.shared.fullImage(agentId: sourceAgentId, attachment: item.attachment, hostKey: hostKey) != nil
                    imagesToSave.append(decoded)
                    await MainActor.run {
                        loadedImages[item.id] = decoded
                        if isFull {
                            fullResLoadedIds.insert(item.id)
                        }
                    }
                } else if let fallback = loadedImages[item.id] ?? item.initialImage ?? ChatAttachmentImageCache.shared.bestImage(agentId: sourceAgentId, attachment: item.attachment, hostKey: hostKey) {
                    imagesToSave.append(fallback)
                }
            }
            guard !imagesToSave.isEmpty else {
                await MainActor.run { onSaveStatus(false) }
                return
            }
            let ok = await withCheckedContinuation { (cont: CheckedContinuation<Bool, Never>) in
                PHPhotoLibrary.shared().performChanges({
                    for img in imagesToSave {
                        PHAssetChangeRequest.creationRequestForAsset(from: img)
                    }
                }) { success, _ in
                    cont.resume(returning: success)
                }
            }
            await MainActor.run {
                if ok, let onSaveMessage {
                    onSaveMessage(
                        L10n.t(
                            "已保存 \(imagesToSave.count)/\(targets.count) 张到相册",
                            "Saved \(imagesToSave.count)/\(targets.count) to Photos"
                        )
                    )
                } else {
                    onSaveStatus(ok)
                }
            }
        }
    }
}

private struct LightboxZoomablePage: View {
    let item: LightboxImageItem
    let image: UIImage?
    let isFullResLoaded: Bool
    let agentId: String
    let http: RokBotHTTPClient
    let dismissDragY: CGFloat
    let onLoaded: (UIImage, Bool) -> Void
    let onZoomChanged: (Bool) -> Void
    let onSingleTap: () -> Void
    let onDismissDragChanged: (CGFloat) -> Void
    let onDismissDragEnded: (CGFloat, CGFloat) -> Void

    @State private var scale: CGFloat = 1.0
    @State private var steadyScale: CGFloat = 1.0
    @State private var offset: CGSize = .zero
    @State private var steadyOffset: CGSize = .zero
    @State private var dragAxis: LightboxDragAxis? = nil

    private enum LightboxDragAxis {
        case vertical
        case horizontal
    }

    private func fittedDisplaySize(for image: UIImage, in pageSize: CGSize) -> CGSize {
        guard image.size.width > 0, image.size.height > 0, pageSize.width > 0, pageSize.height > 0 else {
            return pageSize
        }
        let s = min(pageSize.width / image.size.width, pageSize.height / image.size.height)
        return CGSize(width: image.size.width * s, height: image.size.height * s)
    }

    var body: some View {
        GeometryReader { pageGeo in
            let pageSize = pageGeo.size
            ZStack {
                if let image {
                    let dismissFraction = min(1.0, abs(dismissDragY) / 260.0)
                    let dismissScale = 1.0 - 0.16 * dismissFraction
                    LightboxZoomableScrollView(
                        image: image,
                        onZoomChanged: { zoomed in
                            onZoomChanged(zoomed)
                        },
                        onSingleTap: onSingleTap,
                        onDismissDragChanged: onDismissDragChanged,
                        onDismissDragEnded: onDismissDragEnded
                    )
                    .scaleEffect(dismissScale)
                    .offset(y: dismissDragY)
                } else {
                    ProgressView()
                        .tint(.white)
                }
            }
            .frame(width: pageSize.width, height: pageSize.height)
        }
        .task(id: item.id) {
            if isFullResLoaded && image != nil { return }
            if let decoded = await loadLightboxAttachmentImage(att: item.attachment, agentId: agentId, http: http) {
                let hostKey = http.currentHostCacheKeySync()
                let isFull = ChatAttachmentImageCache.shared.fullImage(agentId: agentId, attachment: item.attachment, hostKey: hostKey) != nil
                onLoaded(decoded, isFull)
            }
        }
    }
}

private struct LightboxThumbnailCell: View {
    let item: LightboxImageItem
    let image: UIImage?
    let isSelected: Bool
    let agentId: String
    let http: RokBotHTTPClient
    let onLoaded: (UIImage, Bool) -> Void

    var body: some View {
        ZStack {
            if let image {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFill()
                    .frame(width: 48, height: 48)
                    .clipped()
            } else {
                Color.white.opacity(0.14)
                    .overlay(ProgressView().scaleEffect(0.6).tint(.white))
            }
        }
        .frame(width: 48, height: 48)
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .stroke(isSelected ? Color.white : Color.white.opacity(0.22), lineWidth: isSelected ? 2 : 1)
        )
        .task(id: item.id) {
            if image != nil { return }
            if let decoded = await loadLightboxAttachmentImage(att: item.attachment, agentId: agentId, http: http) {
                let hostKey = http.currentHostCacheKeySync()
                let isFull = ChatAttachmentImageCache.shared.fullImage(agentId: agentId, attachment: item.attachment, hostKey: hostKey) != nil
                onLoaded(decoded, isFull)
            }
        }
    }
}

private func loadLightboxAttachmentImage(
    att: AttachmentRef,
    agentId: String,
    http: RokBotHTTPClient
) async -> UIImage? {
    let hostKey = await http.currentHostCacheKey()
    if let cachedFull = ChatAttachmentImageCache.shared.fullImage(agentId: agentId, attachment: att, hostKey: hostKey) {
        return cachedFull
    }
    if let diskFull = await ChatAttachmentImageCache.shared.loadFullImage(agentId: agentId, attachment: att, hostKey: hostKey) {
        return diskFull
    }
    if let urlStr = att.dataUrl {
        let decoded = await Task.detached(priority: .utility) {
            DataURLImageDecoder.decode(urlStr)
        }.value
        if let img = decoded {
            ChatAttachmentImageCache.shared.storeFull(img, agentId: agentId, attachment: att, hostKey: hostKey)
            return img
        }
    }
    if let path = att.path, !path.isEmpty {
        let fullDiskKey = MediaDiskCache.stableKey(hostKey: hostKey, agentId: agentId, path: path, variant: "full")
        let diskImg = await Task.detached(priority: .utility) { () -> UIImage? in
            guard let diskData = MediaDiskCache.shared.readImageData(forKey: fullDiskKey) else { return nil }
            return ChatAttachmentImageCache.decodeDownsampled(data: diskData, maxPixelSize: 4096)
        }.value
        if let diskImg {
            ChatAttachmentImageCache.shared.storeFull(diskImg, agentId: agentId, attachment: att, hostKey: hostKey)
            return diskImg
        }
    }
    if let spec = await resolveAttachmentStreamRequest(att: att, agentId: agentId, http: http) {
        if let loaded = await ProgressiveImageLoader.load(url: spec.url, headers: spec.headers, maxPixelSize: 4096, http: http) {
            let img = loaded.image
            ChatAttachmentImageCache.shared.storeFull(img, agentId: agentId, attachment: att, hostKey: hostKey, rawData: loaded.rawData)
            if let path = att.path, !path.isEmpty {
                let fullDiskKey = MediaDiskCache.stableKey(hostKey: hostKey, agentId: agentId, path: path, variant: "full")
                let rawData = loaded.rawData
                DispatchQueue.global(qos: .utility).async {
                    MediaDiskCache.shared.writeImageData(rawData, forKey: fullDiskKey)
                }
            }
            return img
        }
    }
    if let path = att.path, !path.isEmpty {
        var candidates: [String] = [path]
        if path.lowercased().hasPrefix("file://"),
           let fileUrl = URL(string: path),
           !fileUrl.path.isEmpty,
           fileUrl.path != path {
            candidates.append(fileUrl.path)
        }
        for candidate in candidates {
            if let dataUrl = try? await http.readAttachmentImage(path: candidate, agentId: agentId) {
                let decoded = await Task.detached(priority: .utility) {
                    DataURLImageDecoder.decode(dataUrl)
                }.value
                if let img = decoded {
                    ChatAttachmentImageCache.shared.storeFull(img, agentId: agentId, attachment: att, hostKey: hostKey)
                    let fullDiskKey = MediaDiskCache.stableKey(hostKey: hostKey, agentId: agentId, path: path, variant: "full")
                    DispatchQueue.global(qos: .utility).async {
                        if let jpeg = img.jpegData(compressionQuality: 0.92) {
                            MediaDiskCache.shared.writeImageData(jpeg, forKey: fullDiskKey)
                        }
                    }
                    return img
                }
            }
        }
    }
    if let memBest = ChatAttachmentImageCache.shared.bestImage(agentId: agentId, attachment: att, hostKey: hostKey) {
        return memBest
    }
    return await ChatAttachmentImageCache.shared.loadBestImage(agentId: agentId, attachment: att, hostKey: hostKey)
}

private struct MediaCaptionBelowView: View {
    let text: String
    let entryId: String
    let isUser: Bool
    let palette: RokBotPalette
    var gestureCoordinator: ChatGestureCoordinator? = nil
    var liftedHiddenTargetKey: String? = nil

    var body: some View {
        let target = ChatLongPressTarget.caption(entryId: entryId, text: text)
        let isHidden = liftedHiddenTargetKey == target.targetKey
        Text(text)
            .font(.system(size: 13))
            .foregroundStyle(palette.textSecondary)
            .multilineTextAlignment(isUser ? .trailing : .leading)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 11)
            .padding(.vertical, 7)
            .background(palette.bgSurface2)
            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            .frame(maxWidth: 260, alignment: isUser ? .trailing : .leading)
            .background {
                if let gestureCoordinator {
                    ChatLongPressTargetAnchorView(
                        coordinator: gestureCoordinator,
                        target: target,
                        priority: 0
                    )
                }
            }
            .opacity(isHidden ? 0 : 1)
    }
}

private struct AttachmentBubbleList: View {
    let attachments: [AttachmentRef]
    let agentId: String
    var entryId: String? = nil
    let isUser: Bool
    var isVoiceMemoMessage: Bool = false
    var isMediaOnlyEntry: Bool = false
    let http: RokBotHTTPClient
    let palette: RokBotPalette
    private var p: RokBotPalette { palette }
    var fallbackTranscript: String? = nil
    var onLongPress: (() -> Void)? = nil
    var gestureCoordinator: ChatGestureCoordinator? = nil
    var liftedHiddenTargetKey: String? = nil
    var onMediaDragActive: ((Bool) -> Void)? = nil
    let onOpenImage: (AttachmentRef, UIImage) -> Void

    var body: some View {
        let imageAtts = attachments.filter { attachmentKindResolved($0) == "image" }
        let nonImageAtts = attachments.filter { attachmentKindResolved($0) != "image" }

        VStack(alignment: isUser ? .trailing : .leading, spacing: 6) {
            ForEach(nonImageAtts) { att in
                let kind = attachmentKindResolved(att)
                if kind == "video" {
                    let attEntryId = att.sourceEntryId ?? entryId
                    VStack(alignment: isUser ? .trailing : .leading, spacing: 6) {
                        VideoAttachmentBubbleView(
                            att: att,
                            agentId: agentId,
                            entryId: attEntryId,
                            isUser: isUser,
                            isMediaOnlyEntry: isMediaOnlyEntry,
                            http: http,
                            palette: p,
                            gestureCoordinator: gestureCoordinator,
                            liftedHiddenTargetKey: liftedHiddenTargetKey
                        )
                        if let cap = att.caption?.trimmingCharacters(in: .whitespacesAndNewlines),
                           !cap.isEmpty,
                           let capEntryId = attEntryId {
                            MediaCaptionBelowView(
                                text: cap,
                                entryId: capEntryId,
                                isUser: isUser,
                                palette: p,
                                gestureCoordinator: gestureCoordinator,
                                liftedHiddenTargetKey: liftedHiddenTargetKey
                            )
                        }
                    }
                } else if kind == "audio" && isVoiceMemoMessage {
                    VoiceMemoPellet(
                        att: att,
                        agentId: agentId,
                        entryId: entryId,
                        isUser: isUser,
                        http: http,
                        palette: p,
                        fallbackTranscript: fallbackTranscript,
                        onLongPress: onLongPress
                    )
                } else {
                    FileAttachmentCard(
                        att: att,
                        agentId: agentId,
                        isUser: isUser,
                        http: http,
                        palette: p,
                        fallbackTranscript: fallbackTranscript
                    )
                }
            }

            if imageAtts.count == 1, let single = imageAtts.first {
                let singleEntryId = single.sourceEntryId ?? entryId
                VStack(alignment: isUser ? .trailing : .leading, spacing: 6) {
                    RemoteAttachmentImage(
                        att: single,
                        agentId: agentId,
                        entryId: singleEntryId,
                        isMediaOnlyEntry: isMediaOnlyEntry,
                        http: http,
                        palette: p,
                        gestureCoordinator: gestureCoordinator,
                        liftedHiddenTargetKey: liftedHiddenTargetKey
                    ) { img in
                        onOpenImage(single, img)
                    }
                    if let cap = single.caption?.trimmingCharacters(in: .whitespacesAndNewlines),
                       !cap.isEmpty,
                       let capEntryId = singleEntryId {
                        MediaCaptionBelowView(
                            text: cap,
                            entryId: capEntryId,
                            isUser: isUser,
                            palette: p,
                            gestureCoordinator: gestureCoordinator,
                            liftedHiddenTargetKey: liftedHiddenTargetKey
                        )
                    }
                }
            } else if imageAtts.count == 2 {
                ImagePairPile(
                    attachments: imageAtts,
                    agentId: agentId,
                    entryId: entryId,
                    isUser: isUser,
                    isMediaOnlyEntry: isMediaOnlyEntry,
                    http: http,
                    palette: p,
                    gestureCoordinator: gestureCoordinator,
                    liftedHiddenTargetKey: liftedHiddenTargetKey,
                    onOpenImage: onOpenImage
                )
            } else if imageAtts.count >= 3 {
                ImageFanPile(
                    attachments: imageAtts,
                    agentId: agentId,
                    entryId: entryId,
                    isUser: isUser,
                    isMediaOnlyEntry: isMediaOnlyEntry,
                    http: http,
                    palette: p,
                    gestureCoordinator: gestureCoordinator,
                    liftedHiddenTargetKey: liftedHiddenTargetKey,
                    onMediaDragActive: onMediaDragActive,
                    onOpenImage: onOpenImage
                )
            }
        }
    }
}

private struct ImagePairPile: View {
    let attachments: [AttachmentRef]
    let agentId: String
    var entryId: String? = nil
    let isUser: Bool
    var isMediaOnlyEntry: Bool = false
    let http: RokBotHTTPClient
    let palette: RokBotPalette
    var gestureCoordinator: ChatGestureCoordinator? = nil
    var liftedHiddenTargetKey: String? = nil
    let onOpenImage: (AttachmentRef, UIImage) -> Void

    var body: some View {
        let pair = Array(attachments.prefix(2))
        let c0 = pair.indices.contains(0) ? (pair[0].caption?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "") : ""
        let c1 = pair.indices.contains(1) ? (pair[1].caption?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "") : ""
        let mergedCaption: (text: String, entryId: String?)? = {
            if c0.isEmpty && c1.isEmpty { return nil }
            if !c0.isEmpty && c1.isEmpty { return (c0, pair[0].sourceEntryId ?? entryId) }
            if c0.isEmpty && !c1.isEmpty { return (c1, pair[1].sourceEntryId ?? entryId) }
            if c0 == c1 { return (c0, pair[0].sourceEntryId ?? entryId) }
            return ("1 · \(c0)\n2 · \(c1)", pair[0].sourceEntryId ?? entryId)
        }()

        VStack(alignment: isUser ? .trailing : .leading, spacing: 6) {
            HStack(spacing: 6) {
                ForEach(pair) { att in
                    RemoteAttachmentImage(
                        att: att,
                        agentId: agentId,
                        entryId: att.sourceEntryId ?? entryId,
                        isMediaOnlyEntry: isMediaOnlyEntry,
                        http: http,
                        palette: palette,
                        maxSize: 132,
                        gestureCoordinator: gestureCoordinator,
                        liftedHiddenTargetKey: liftedHiddenTargetKey
                    ) { img in
                        onOpenImage(att, img)
                    }
                    .overlay(
                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                            .stroke(palette.borderSubtle, lineWidth: 0.75)
                    )
                }
            }
            if let info = mergedCaption, let capEntryId = info.entryId {
                MediaCaptionBelowView(
                    text: info.text,
                    entryId: capEntryId,
                    isUser: isUser,
                    palette: palette,
                    gestureCoordinator: gestureCoordinator,
                    liftedHiddenTargetKey: liftedHiddenTargetKey
                )
            }
        }
    }
}

private struct ImageFanPile: View {
    let attachments: [AttachmentRef]
    let agentId: String
    var entryId: String? = nil
    let isUser: Bool
    var isMediaOnlyEntry: Bool = false
    let http: RokBotHTTPClient
    let palette: RokBotPalette
    var gestureCoordinator: ChatGestureCoordinator? = nil
    var liftedHiddenTargetKey: String? = nil
    var onMediaDragActive: ((Bool) -> Void)? = nil
    let onOpenImage: (AttachmentRef, UIImage) -> Void

    private enum FanDragAxis {
        case horizontal
        case vertical
    }

    @State private var frontIndex: Int = 0
    @State private var dragX: CGFloat = 0
    @State private var fanAxisLock: FanDragAxis? = nil
    @State private var showStackGrid = false

    var body: some View {
        let count = attachments.count
        let visibleDepth = min(3, count)
        let lean: CGFloat = isUser ? -1.0 : 1.0
        let activeAtt = count > 0 ? attachments[frontIndex % count] : nil
        let activeCaption = activeAtt?.caption?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

        VStack(alignment: isUser ? .trailing : .leading, spacing: 6) {
            ZStack(alignment: .topTrailing) {
                ZStack {
                    ForEach((0..<visibleDepth).reversed(), id: \.self) { slot in
                        let idx = (frontIndex + slot) % count
                        let att = attachments[idx]
                        let isTop = (slot == 0)
                        let angle: Double = isTop ? Double(dragX / 24.0) : (Double(lean) * Double(slot) * 5.0)
                        let shiftX: CGFloat = isTop ? dragX : (lean * CGFloat(slot) * 16.0)
                        let shiftY: CGFloat = CGFloat(slot) * 10.0

                        RemoteAttachmentImage(
                            att: att,
                            agentId: agentId,
                            entryId: isTop ? (att.sourceEntryId ?? entryId) : nil,
                            isMediaOnlyEntry: isMediaOnlyEntry,
                            http: http,
                            palette: palette,
                            maxSize: 540,
                            fixedSize: CGSize(width: 200, height: 280),
                            gestureCoordinator: isTop ? gestureCoordinator : nil,
                            liftedHiddenTargetKey: isTop ? liftedHiddenTargetKey : nil,
                            disableInternalTap: true
                        ) { img in
                            if isTop {
                                onOpenImage(att, img)
                            } else {
                                RokBotHaptics.tick()
                                withAnimation(.spring(response: 0.30, dampingFraction: 0.78)) {
                                    frontIndex = idx
                                }
                            }
                        }
                        .overlay(
                            RoundedRectangle(cornerRadius: 16, style: .continuous)
                                .stroke(palette.bgPaper, lineWidth: 2)
                        )
                        .shadow(color: Color.black.opacity(0.16), radius: 10, y: 4)
                        .scaleEffect(1.0 - CGFloat(slot) * 0.035)
                        .rotationEffect(.degrees(angle))
                        .offset(x: shiftX, y: shiftY)
                        .zIndex(Double(visibleDepth - slot))
                    }
                }
                .frame(width: 200, height: 280)
                .overlay {
                    HorizontalMediaSwipeOverlay(
                        coordinator: gestureCoordinator,
                        onDragChanged: { tx in
                            onMediaDragActive?(true)
                            dragX = tx * 0.85
                        },
                        onDragEnded: { tx, vx in
                            onMediaDragActive?(false)
                            if abs(tx) > 42 || abs(vx) > 260 {
                                RokBotHaptics.tick()
                                let step = tx < 0 ? 1 : (count - 1)
                                withAnimation(.spring(response: 0.30, dampingFraction: 0.78)) {
                                    frontIndex = (frontIndex + step) % count
                                    dragX = 0
                                }
                            } else {
                                withAnimation(.spring(response: 0.28, dampingFraction: 0.78)) {
                                    dragX = 0
                                }
                            }
                        },
                        onTapAt: { _ in
                            let idx = frontIndex % count
                            let att = attachments[idx]
                            let hostKey = http.currentHostCacheKeySync()
                            if let cached = ChatAttachmentImageCache.shared.bestImage(agentId: agentId, attachment: att, hostKey: hostKey) {
                                onOpenImage(att, cached)
                            } else {
                                Task {
                                    if let diskBest = await ChatAttachmentImageCache.shared.loadBestImage(agentId: agentId, attachment: att, hostKey: hostKey) {
                                        onOpenImage(att, diskBest)
                                    } else {
                                        showStackGrid = true
                                    }
                                }
                            }
                        }
                    )
                }

                Button {
                    RokBotHaptics.lightClick()
                    showStackGrid = true
                } label: {
                    Text("\((frontIndex % count) + 1) / \(count)")
                        .font(.system(size: 11.5, weight: .bold, design: .monospaced))
                        .monospacedDigit()
                        .foregroundStyle(.white)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 4)
                        .background(Color.black.opacity(0.68))
                        .clipShape(Capsule())
                }
                .buttonStyle(.plain)
                .padding(10)
                .zIndex(10)
                .accessibilityLabel(L10n.t("查看全部 \(count) 张图片", "View all \(count) images"))
            }
            .padding(.horizontal, 20)
            .padding(.top, 8)
            .padding(.bottom, 24)

            if !activeCaption.isEmpty, let capEntryId = activeAtt?.sourceEntryId ?? entryId {
                MediaCaptionBelowView(
                    text: activeCaption,
                    entryId: capEntryId,
                    isUser: isUser,
                    palette: palette,
                    gestureCoordinator: gestureCoordinator,
                    liftedHiddenTargetKey: liftedHiddenTargetKey
                )
                .padding(.horizontal, 20)
            }
        }
        .sheet(isPresented: $showStackGrid) {
            ImageStackGridScreen(
                attachments: attachments,
                agentId: agentId,
                http: http,
                palette: palette,
                onSelectImage: { att, img in
                    showStackGrid = false
                    onOpenImage(att, img)
                }
            )
            .presentationDetents([.medium, .large])
            .presentationCornerRadius(RokBotRadius.sheet)
        }
    }
}

private struct ImageStackGridScreen: View {
    let attachments: [AttachmentRef]
    let agentId: String
    let http: RokBotHTTPClient
    let palette: RokBotPalette
    let onSelectImage: (AttachmentRef, UIImage) -> Void

    @Environment(\.dismiss) private var dismiss

    var body: some View {
        let hasAnyCaption = attachments.contains { !($0.caption?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true) }
        NavigationStack {
            ScrollView {
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 110), spacing: 8)], spacing: 10) {
                    ForEach(attachments) { att in
                        let cap = att.caption?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                        VStack(alignment: .leading, spacing: 4) {
                            RemoteAttachmentImage(
                                att: att,
                                agentId: agentId,
                                http: http,
                                palette: palette,
                                fixedSize: CGSize(width: 120, height: 120)
                            ) { img in
                                onSelectImage(att, img)
                            }
                            if hasAnyCaption && !cap.isEmpty {
                                Text(cap)
                                    .font(.system(size: 11.5))
                                    .foregroundStyle(palette.textSecondary)
                                    .lineLimit(2)
                                    .frame(width: 120, alignment: .leading)
                            }
                        }
                    }
                }
                .padding(14)
            }
            .background(palette.bgPaper.ignoresSafeArea())
            .navigationTitle(L10n.t("共 \(attachments.count) 张图片", "\(attachments.count) Images"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.t("关闭", "Close")) { dismiss() }
                }
            }
        }
    }
}

@MainActor
final class VideoThumbnailCache {
    static let shared = VideoThumbnailCache()
    private let cache = NSCache<NSString, UIImage>()
    private var ratios: [String: CGFloat] = [:]

    static func cacheKey(hostKey: String, agentId: String, attachment: AttachmentRef) -> String {
        MediaDiskCache.videoThumbnailCacheKey(
            hostKey: hostKey,
            agentId: agentId,
            pathOrId: attachment.path ?? attachment.id,
            name: attachment.name
        )
    }

    func clearAll() {
        cache.removeAllObjects()
        ratios.removeAll()
    }

    func memoryImage(for key: String) -> UIImage? {
        cache.object(forKey: key as NSString)
    }

    func aspectRatio(for key: String) -> CGFloat? {
        ratios[key]
    }

    func image(for key: String) -> UIImage? {
        if let mem = cache.object(forKey: key as NSString) {
            return mem
        }
        if let diskData = MediaDiskCache.shared.readPosterData(forKey: key),
           let diskImg = UIImage(data: diskData) {
            cache.setObject(diskImg, forKey: key as NSString)
            if diskImg.size.width > 0 && diskImg.size.height > 0 {
                ratios[key] = diskImg.size.width / diskImg.size.height
            }
            return diskImg
        }
        return nil
    }

    func loadImage(for key: String) async -> UIImage? {
        if let mem = cache.object(forKey: key as NSString) {
            return mem
        }
        let diskImg = await Task.detached(priority: .userInitiated) { () -> UIImage? in
            guard let diskData = MediaDiskCache.shared.readPosterData(forKey: key) else { return nil }
            return UIImage(data: diskData)
        }.value
        if let diskImg {
            cache.setObject(diskImg, forKey: key as NSString)
            if diskImg.size.width > 0 && diskImg.size.height > 0 {
                ratios[key] = diskImg.size.width / diskImg.size.height
            }
        }
        return diskImg
    }

    func setImage(_ image: UIImage, for key: String) {
        cache.setObject(image, forKey: key as NSString)
        if image.size.width > 0 && image.size.height > 0 {
            ratios[key] = image.size.width / image.size.height
        }
        DispatchQueue.global(qos: .utility).async {
            if let jpeg = image.jpegData(compressionQuality: 0.82) {
                MediaDiskCache.shared.writePosterData(jpeg, forKey: key)
            }
        }
    }
}

private func generateVideoPosterThumbnail(asset: AVAsset) async -> UIImage? {
    let generator = AVAssetImageGenerator(asset: asset)
    generator.appliesPreferredTrackTransform = true
    generator.maximumSize = CGSize(width: 640, height: 640)
    generator.requestedTimeToleranceBefore = .positiveInfinity
    generator.requestedTimeToleranceAfter = .positiveInfinity

    for time in [CMTime(seconds: 0.1, preferredTimescale: 600), CMTime.zero] {
        if Task.isCancelled { return nil }
        if let result = try? await generator.image(at: time) {
            return UIImage(cgImage: result.image)
        }
    }
    return nil
}

private func generateVideoPosterThumbnail(url: URL, headers: [String: String]) async -> UIImage? {
    let options: [String: Any] = headers.isEmpty ? [:] : ["AVURLAssetHTTPHeaderFieldsKey": headers]
    let asset = AVURLAsset(url: url, options: options)
    return await generateVideoPosterThumbnail(asset: asset)
}

private struct VideoPlayPressedKey: EnvironmentKey {
    static let defaultValue: Bool = false
}

private extension EnvironmentValues {
    var videoPlayPressed: Bool {
        get { self[VideoPlayPressedKey.self] }
        set { self[VideoPlayPressedKey.self] = newValue }
    }
}

private struct VideoAttachmentBubbleView: View {
    let att: AttachmentRef
    let agentId: String
    var entryId: String? = nil
    let isUser: Bool
    var isMediaOnlyEntry: Bool = false
    let http: RokBotHTTPClient
    let palette: RokBotPalette
    var gestureCoordinator: ChatGestureCoordinator? = nil
    var liftedHiddenTargetKey: String? = nil

    @Environment(\.rokBotListScrolling) private var isListScrolling
    @State private var thumbnail: UIImage?
    @State private var durationSeconds: Double? = nil
    @State private var showFullscreen = false
    @State private var streamSpec: (url: URL, headers: [String: String])? = nil
    @State private var isPressed = false

    private var cacheKey: String {
        VideoThumbnailCache.cacheKey(
            hostKey: http.currentHostCacheKeySync(),
            agentId: agentId,
            attachment: att
        )
    }

    private var mediaTargetKey: String? {
        entryId.map { ChatLongPressTarget.media(entryId: $0, attachment: att, isMediaOnlyEntry: isMediaOnlyEntry).targetKey }
    }

    private var aspectRatio: CGFloat {
        if let w = att.width, let h = att.height, w > 0, h > 0 {
            return min(1.85, max(0.55, CGFloat(w) / CGFloat(h)))
        }
        if let img = thumbnail ?? VideoThumbnailCache.shared.memoryImage(for: cacheKey), img.size.width > 0, img.size.height > 0 {
            return min(1.85, max(0.55, img.size.width / img.size.height))
        }
        if let known = VideoThumbnailCache.shared.aspectRatio(for: cacheKey), known > 0 {
            return min(1.85, max(0.55, known))
        }
        return 16.0 / 9.0
    }

    var body: some View {
        let effectiveThumb = thumbnail ?? VideoThumbnailCache.shared.memoryImage(for: cacheKey)
        VideoPosterCardBody(
            thumbnail: effectiveThumb,
            durationSeconds: durationSeconds ?? (att.durationMs.map { $0 / 1000.0 }),
            aspectRatio: aspectRatio,
            palette: palette
        )
        .scaleEffect(isPressed ? 0.94 : 1.0)
        .opacity(isPressed ? 0.92 : 1.0)
        .environment(\.videoPlayPressed, isPressed)
        .animation(.easeOut(duration: 0.12), value: isPressed)
        .overlay {
            MediaTapOverlay(
                coordinator: gestureCoordinator,
                isEnabled: true,
                onPressedChanged: { isPressed = $0 }
            ) {
                RokBotHaptics.lightClick()
                showFullscreen = true
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isButton)
        .accessibilityAction {
            RokBotHaptics.lightClick()
            showFullscreen = true
        }
        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(palette.border, lineWidth: 1))
        .background {
            if let gestureCoordinator, let entryId {
                ChatLongPressTargetAnchorView(
                    coordinator: gestureCoordinator,
                    target: .media(entryId: entryId, attachment: att, isMediaOnlyEntry: isMediaOnlyEntry),
                    priority: 1
                )
            }
        }
        .opacity(mediaTargetKey != nil && liftedHiddenTargetKey == mediaTargetKey ? 0 : 1)
        .task(id: cacheKey) {
            let memThumb = VideoThumbnailCache.shared.memoryImage(for: cacheKey)
            let knownDuration = durationSeconds ?? att.durationMs.map { $0 / 1000.0 }
            if memThumb != nil && knownDuration != nil {
                return
            }
            if memThumb == nil {
                await ChatScrollActivityMonitor.shared.waitUntilScrollSettles(settleNs: 140_000_000)
                if Task.isCancelled { return }
                if let diskCached = await VideoThumbnailCache.shared.loadImage(for: cacheKey) {
                    thumbnail = diskCached
                }
            }
            if (thumbnail ?? memThumb) != nil && knownDuration != nil {
                return
            }
            await ChatScrollActivityMonitor.shared.waitUntilScrollSettles(settleNs: 140_000_000)
            if Task.isCancelled { return }
            let spec = await resolveAttachmentStreamRequest(att: att, agentId: agentId, http: http)
            streamSpec = spec
            if (thumbnail ?? memThumb) == nil || durationSeconds == nil {
                guard let asset = await makeCachedStreamingAVAsset(
                    att: att,
                    agentId: agentId,
                    http: http,
                    streamSpec: spec
                ) else { return }
                if (thumbnail ?? memThumb) == nil, let generated = await generateVideoPosterThumbnail(asset: asset) {
                    VideoThumbnailCache.shared.setImage(generated, for: cacheKey)
                    thumbnail = generated
                }
                if durationSeconds == nil,
                   let loaded = try? await asset.load(.duration),
                   loaded.seconds.isFinite, loaded.seconds > 0 {
                    durationSeconds = loaded.seconds
                }
            }
        }
        .fullScreenCover(isPresented: $showFullscreen) {
            FullscreenVideoPlayerView(
                att: att,
                agentId: agentId,
                http: http,
                initialSpec: streamSpec,
                onDismiss: { showFullscreen = false }
            )
            .presentationBackground(.clear)
        }
    }
}

private struct VideoPosterCardBody: View {
    let thumbnail: UIImage?
    let durationSeconds: Double?
    let aspectRatio: CGFloat
    let palette: RokBotPalette

    @Environment(\.videoPlayPressed) private var isPressed

    var body: some View {
        ZStack {
            palette.bgSurface2
            if let thumbnail {
                Image(uiImage: thumbnail)
                    .resizable()
                    .scaledToFit()
            } else {
                Color.black.opacity(0.72)
            }

            // 56pt play circle with 0.45 -> 0.65 opacity on press
            Circle()
                .fill(Color.black.opacity(isPressed ? 0.65 : 0.45))
                .frame(width: 56, height: 56)
                .overlay(Circle().stroke(Color.white.opacity(0.35), lineWidth: 1))
                .overlay(
                    Image(systemName: "play.fill")
                        .font(.system(size: 21, weight: .semibold))
                        .foregroundStyle(.white)
                        .offset(x: 1.5)
                )
                .shadow(color: Color.black.opacity(0.28), radius: 8, y: 2)

            // Bottom-left VideoDurationPill
            VStack {
                Spacer()
                HStack {
                    if let sec = durationSeconds, sec > 0 {
                        VideoDurationPill(seconds: sec)
                    }
                    Spacer(minLength: 0)
                }
                .padding(8)
            }
        }
        .frame(maxWidth: 268, maxHeight: 320)
        .aspectRatio(aspectRatio, contentMode: .fit)
    }
}

private struct VideoDurationPill: View {
    let seconds: Double
    var compact: Bool = false

    var body: some View {
        HStack(spacing: 4) {
            Image(systemName: "video.fill")
                .font(.system(size: compact ? 8.5 : 9.5, weight: .bold))
            Text(formatShortClock(seconds))
                .font(.system(size: compact ? 10 : 11, weight: .semibold, design: .monospaced))
                .monospacedDigit()
        }
        .foregroundStyle(.white)
        .padding(.horizontal, compact ? 6 : 8)
        .padding(.vertical, compact ? 2.5 : 4)
        .background(Color.black.opacity(0.65))
        .clipShape(Capsule())
    }
}

private struct FullscreenVideoPlayerView: View {
    let att: AttachmentRef
    let agentId: String
    let http: RokBotHTTPClient
    let initialSpec: (url: URL, headers: [String: String])?
    let onDismiss: () -> Void

    @State private var player: AVPlayer?
    @State private var dismissDragY: CGFloat = 0
    @State private var isDragging = false
    @State private var videoZoom: CGFloat = 1.0
    @State private var resetZoomNonce: Int = 0
    @State private var localShareURL: URL?
    @State private var isPreparingShare = false
    @State private var isLocalFile = false
    @State private var isSaving = false
    @State private var statusMessage: String?

    @State private var showControls = true
    @State private var isPlaying = true
    @State private var isMuted = false
    @State private var playbackRate: Float = 1.0
    @State private var currentTime: Double = 0
    @State private var duration: Double = 0
    @State private var isScrubbing = false
    @State private var wasPlayingBeforeScrub = false
    @State private var pendingSeekTarget: Double? = nil
    @State private var seekToken: Int = 0
    @State private var lastLiveSeekNs: UInt64 = 0
    @State private var timeObserver: Any? = nil

    var body: some View {
        let backdropOpacity = 1.0 - 0.85 * min(1.0, abs(dismissDragY) / 280.0)
        let dismissScale = 1.0 - 0.14 * min(1.0, abs(dismissDragY) / 260.0)

        ZStack {
            Color.black.opacity(backdropOpacity).ignoresSafeArea()

            if let player {
                ZoomableVideoPlayerView(
                    player: player,
                    resetZoomNonce: resetZoomNonce,
                    onZoomScaleChanged: { nextZoom in
                        videoZoom = nextZoom
                    },
                    onSingleTap: {
                        withAnimation(.easeInOut(duration: 0.18)) {
                            showControls.toggle()
                        }
                    },
                    onDismissDragChanged: { ty in
                        isDragging = true
                        dismissDragY = ty
                    },
                    onDismissDragEnded: { ty, vy in
                        if abs(ty) > 130 || abs(vy) > 650 {
                            RokBotHaptics.lightClick()
                            withAnimation(.easeOut(duration: 0.16)) {
                                dismissDragY = ty >= 0 ? 540 : -540
                            }
                            DispatchQueue.main.asyncAfter(deadline: .now() + 0.14) {
                                onDismiss()
                            }
                        } else {
                            withAnimation(RokBotMotion.sheet) {
                                dismissDragY = 0
                                isDragging = false
                            }
                        }
                    }
                )
                .clipShape(RoundedRectangle(cornerRadius: isDragging && videoZoom <= 1.05 ? 18 : 0, style: .continuous))
                .scaleEffect(dismissScale)
                .offset(y: dismissDragY)
                .ignoresSafeArea()
            } else {
                ProgressView()
                    .tint(.white)
            }

            if showControls && !isDragging {
                VStack {
                    HStack {
                        Button {
                            RokBotHaptics.lightClick()
                            onDismiss()
                        } label: {
                            Image(systemName: "xmark")
                                .font(.system(size: 16, weight: .bold))
                                .foregroundStyle(.white)
                                .frame(width: 42, height: 42)
                                .background(Color.white.opacity(0.16))
                                .clipShape(Circle())
                        }
                        .buttonStyle(.plain)

                        Spacer()

                        if videoZoom > 1.05 {
                            Button {
                                RokBotHaptics.tick()
                                resetZoomNonce += 1
                            } label: {
                                Text("\(String(format: "%.1f", videoZoom))× · \(L10n.t("重置", "Reset"))")
                                    .font(.system(size: 12.5, weight: .semibold).monospacedDigit())
                                    .foregroundStyle(.white)
                                    .padding(.horizontal, 12)
                                    .frame(height: 34)
                                    .background(Color.black.opacity(0.55))
                                    .clipShape(Capsule())
                                    .overlay(Capsule().stroke(Color.white.opacity(0.24), lineWidth: 0.8))
                            }
                            .buttonStyle(.plain)
                            Spacer()
                        }

                        HStack(spacing: 10) {
                            if let localShareURL {
                                ShareLink(item: localShareURL) {
                                    Image(systemName: "square.and.arrow.up")
                                        .font(.system(size: 15, weight: .semibold))
                                        .foregroundStyle(.white)
                                        .frame(width: 42, height: 42)
                                        .background(Color.white.opacity(0.16))
                                        .clipShape(Circle())
                                }
                            } else {
                                Button {
                                    RokBotHaptics.lightClick()
                                    Task { await prepareAndShareVideo() }
                                } label: {
                                    Group {
                                        if isPreparingShare {
                                            ProgressView().scaleEffect(0.7).tint(.white)
                                        } else {
                                            Image(systemName: "square.and.arrow.up")
                                                .font(.system(size: 15, weight: .semibold))
                                                .foregroundStyle(.white)
                                        }
                                    }
                                    .frame(width: 42, height: 42)
                                    .background(Color.white.opacity(0.16))
                                    .clipShape(Circle())
                                }
                                .buttonStyle(.plain)
                                .disabled(isPreparingShare)
                            }

                            Button {
                                RokBotHaptics.lightClick()
                                Task { await saveVideoToPhotos() }
                            } label: {
                                Group {
                                    if isSaving {
                                        ProgressView().scaleEffect(0.7).tint(.white)
                                    } else {
                                        Image(systemName: "square.and.arrow.down")
                                            .font(.system(size: 15, weight: .semibold))
                                            .foregroundStyle(.white)
                                    }
                                }
                                .frame(width: 42, height: 42)
                                .background(Color.white.opacity(0.16))
                                .clipShape(Circle())
                            }
                            .buttonStyle(.plain)
                            .disabled(isSaving)
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.top, 12)

                    if let statusMessage {
                        Text(statusMessage)
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 14)
                            .padding(.vertical, 7)
                            .background(Color.black.opacity(0.72))
                            .clipShape(Capsule())
                            .padding(.top, 8)
                    }

                    Spacer()

                    if let player {
                        ViewerVideoControls(
                            isPlaying: isPlaying,
                            isMuted: isMuted,
                            playbackRate: playbackRate,
                            currentTime: $currentTime,
                            duration: duration,
                            isScrubbing: $isScrubbing,
                            onTogglePlay: {
                                RokBotHaptics.tick()
                                if isPlaying {
                                    player.pause()
                                    isPlaying = false
                                } else {
                                    if duration > 0 && currentTime >= duration - 0.15 {
                                        performSeek(to: 0, accurate: true, resumeIfNeeded: false)
                                    }
                                    player.playImmediately(atRate: playbackRate)
                                    isPlaying = true
                                }
                            },
                            onScrubStarted: {
                                wasPlayingBeforeScrub = isPlaying
                                if isPlaying {
                                    player.pause()
                                }
                            },
                            onScrubChanged: { sec in
                                let nowNs = DispatchTime.now().uptimeNanoseconds
                                if nowNs &- lastLiveSeekNs >= 100_000_000 {
                                    lastLiveSeekNs = nowNs
                                    performSeek(to: sec, accurate: false, resumeIfNeeded: false)
                                }
                            },
                            onSeekEnded: { sec in
                                performSeek(to: sec, accurate: true, resumeIfNeeded: true)
                            },
                            onToggleMute: {
                                RokBotHaptics.tick()
                                isMuted.toggle()
                                player.isMuted = isMuted
                            },
                            onCycleSpeed: {
                                RokBotHaptics.tick()
                                let next: Float = abs(playbackRate - 1.0) < 0.05 ? 1.5 : (abs(playbackRate - 1.5) < 0.05 ? 2.0 : 1.0)
                                playbackRate = next
                                if isPlaying {
                                    player.rate = next
                                }
                            }
                        )
                        .padding(.horizontal, 16)
                        .padding(.bottom, 18)
                    }
                }
            }
        }
        .task {
            let spec: (url: URL, headers: [String: String])?
            if let initialSpec {
                spec = initialSpec
            } else {
                spec = await resolveAttachmentStreamRequest(att: att, agentId: agentId, http: http)
            }
            guard let p = await makeCachedStreamingAVPlayer(
                att: att,
                agentId: agentId,
                http: http,
                streamSpec: spec
            ) else { return }
            player = p
            if let urlAsset = p.currentItem?.asset as? AVURLAsset, urlAsset.url.isFileURL {
                isLocalFile = true
                localShareURL = urlAsset.url
            }
            if let item = p.currentItem,
               let loaded = try? await item.asset.load(.duration),
               loaded.seconds.isFinite, loaded.seconds > 0 {
                duration = loaded.seconds
            }
            let obs = p.addPeriodicTimeObserver(forInterval: CMTime(seconds: 0.1, preferredTimescale: 600), queue: .main) { time in
                Task { @MainActor in
                    if !isScrubbing && pendingSeekTarget == nil {
                        currentTime = time.seconds.isFinite ? max(0, time.seconds) : 0
                    }
                    if let d = p.currentItem?.duration.seconds, d.isFinite, d > 0 {
                        duration = d
                        if !isScrubbing && pendingSeekTarget == nil && currentTime >= d - 0.08 && isPlaying {
                            p.pause()
                            isPlaying = false
                        }
                    }
                }
            }
            timeObserver = obs
            p.playImmediately(atRate: playbackRate)
            isPlaying = true

            // Only reuse already-completed local disk cache; never compete with playback by downloading eagerly.
            if localShareURL == nil {
                let hostKey = await http.currentHostCacheKey()
                let rawExt = (att.name as NSString).pathExtension.lowercased()
                let ext = ["mp4", "m4v", "mov", "webm", "mkv", "avi"].contains(rawExt) ? rawExt : "mp4"
                if let rawPath = att.path, !rawPath.isEmpty {
                    let videoCacheKey = MediaDiskCache.stableKey(hostKey: hostKey, agentId: agentId, path: rawPath, variant: "video")
                    if let completed = MediaDiskCache.shared.completedVideoFileURL(forKey: videoCacheKey, fileExtension: ext) {
                        localShareURL = completed
                        isLocalFile = true
                    }
                } else if let spec, spec.url.isFileURL {
                    localShareURL = spec.url
                    isLocalFile = true
                }
            }
        }
        .onDisappear {
            if let timeObserver, let player {
                player.removeTimeObserver(timeObserver)
            }
            timeObserver = nil
            player?.pause()
            player = nil
        }
    }

    private func performSeek(to sec: Double, accurate: Bool, resumeIfNeeded: Bool) {
        guard let player else { return }
        let clamped = min(max(0, sec), max(0, duration))
        currentTime = clamped
        pendingSeekTarget = clamped
        seekToken += 1
        let myToken = seekToken
        let tolSeconds: Double = accurate ? (isLocalFile ? 0.0 : 0.15) : 0.5
        let tol = tolSeconds == 0.0 ? CMTime.zero : CMTime(seconds: tolSeconds, preferredTimescale: 600)
        let targetTime = CMTime(seconds: clamped, preferredTimescale: 600)
        player.seek(to: targetTime, toleranceBefore: tol, toleranceAfter: tol) { _ in
            Task { @MainActor in
                guard seekToken == myToken else { return }
                pendingSeekTarget = nil
                if resumeIfNeeded && wasPlayingBeforeScrub {
                    player.playImmediately(atRate: playbackRate)
                    isPlaying = true
                }
            }
        }
        Task { @MainActor in
            try? await Task.sleep(nanoseconds: 2_500_000_000)
            guard seekToken == myToken, pendingSeekTarget != nil else { return }
            pendingSeekTarget = nil
            if resumeIfNeeded && wasPlayingBeforeScrub {
                player.playImmediately(atRate: playbackRate)
                isPlaying = true
            }
        }
    }

    private func prepareAndShareVideo() async {
        isPreparingShare = true
        defer { isPreparingShare = false }
        var fileURL = localShareURL
        if fileURL == nil {
            let resolvedSpec: (url: URL, headers: [String: String])?
            if let initialSpec {
                resolvedSpec = initialSpec
            } else {
                resolvedSpec = await resolveAttachmentStreamRequest(att: att, agentId: agentId, http: http, download: true)
            }
            if let spec = resolvedSpec {
                fileURL = await downloadVideoFile(spec: spec)
            }
        }
        guard let url = fileURL else {
            statusMessage = L10n.t("无法准备分享视频", "Unable to prepare video")
            return
        }
        localShareURL = url
        let av = UIActivityViewController(activityItems: [url], applicationActivities: nil)
        if let scene = UIApplication.shared.connectedScenes.first(where: { $0.activationState == .foregroundActive }) as? UIWindowScene,
           let root = scene.windows.first(where: { $0.isKeyWindow })?.rootViewController {
            var top = root
            while let presented = top.presentedViewController { top = presented }
            top.present(av, animated: true)
        }
    }

    private func downloadVideoFile(spec: (url: URL, headers: [String: String])) async -> URL? {
        if spec.url.isFileURL {
            return spec.url
        }
        return await downloadAttachmentVideoToFile(att: att, agentId: agentId, http: http, resolvedSpec: spec)
    }

    nonisolated private static func performSaveVideoToPhotos(fileURL: URL) async throws {
        try await PHPhotoLibrary.shared().performChanges {
            PHAssetChangeRequest.creationRequestForAssetFromVideo(atFileURL: fileURL)
        }
    }

    private func saveVideoToPhotos() async {
        isSaving = true
        defer { isSaving = false }
        var fileURL = localShareURL
        if fileURL == nil {
            let resolvedSpec: (url: URL, headers: [String: String])?
            if let initialSpec {
                resolvedSpec = initialSpec
            } else {
                resolvedSpec = await resolveAttachmentStreamRequest(att: att, agentId: agentId, http: http, download: true)
            }
            if let spec = resolvedSpec {
                fileURL = await downloadVideoFile(spec: spec)
            }
        }
        guard let url = fileURL else {
            statusMessage = L10n.t("无法下载视频", "Unable to download video")
            return
        }
        let auth = await PHPhotoLibrary.requestAuthorization(for: .addOnly)
        guard auth == .authorized || auth == .limited else {
            statusMessage = L10n.t("请允许访问相册", "Photos permission required")
            return
        }
        do {
            try await Self.performSaveVideoToPhotos(fileURL: url)
            RokBotHaptics.confirm()
            statusMessage = L10n.t("已保存到相册", "Saved to Photos")
        } catch {
            RokBotHaptics.reject()
            statusMessage = L10n.t("保存失败", "Failed to save")
        }
    }
}

@MainActor
private func downloadAttachmentVideoToFile(
    att: AttachmentRef,
    agentId: String,
    http: RokBotHTTPClient,
    resolvedSpec: (url: URL, headers: [String: String])? = nil
) async -> URL? {
    let hostKey = await http.currentHostCacheKey()
    let rawExt = (att.name as NSString).pathExtension.lowercased()
    let ext = ["mp4", "m4v", "mov", "webm", "mkv", "avi"].contains(rawExt) ? rawExt : "mp4"
    if let rawPath = att.path, !rawPath.isEmpty {
        let videoCacheKey = MediaDiskCache.stableKey(hostKey: hostKey, agentId: agentId, path: rawPath, variant: "video")
        if let completed = MediaDiskCache.shared.completedVideoFileURL(forKey: videoCacheKey, fileExtension: ext) {
            return completed
        }
    }
    let rawSafeName = att.name.replacingOccurrences(of: "/", with: "_")
    let safeName = (rawSafeName.isEmpty || rawSafeName == "." || rawSafeName == "..") ? "video.\(ext)" : rawSafeName
    let sizePart = att.sizeBytes.map(String.init) ?? ""
    let digest = MediaDiskCache.sha256Hex("vid|\(hostKey)|\(agentId)|\(MediaDiskCache.normalizePath(att.path ?? safeName))|\(sizePart)")
    let dest = FileManager.default.temporaryDirectory.appendingPathComponent(
        TemporaryAttachmentCachePruner.managedVideoTempFilename(digest: digest, name: safeName)
    )
    if let attrs = try? FileManager.default.attributesOfItem(atPath: dest.path),
       let size = (attrs[.size] as? NSNumber)?.int64Value,
       size > 0 {
        TemporaryAttachmentCachePruner.touch(dest)
        TemporaryAttachmentCachePruner.schedulePruneIfNeeded(excluding: [dest])
        return dest
    }
    let spec: (url: URL, headers: [String: String])?
    if let resolvedSpec {
        spec = resolvedSpec
    } else {
        spec = await resolveAttachmentStreamRequest(att: att, agentId: agentId, http: http, download: true)
    }
    if let spec {
        if spec.url.isFileURL {
            return spec.url
        }
        if let res = try? await http.downloadURLToTempFile(url: spec.url, headers: spec.headers, destinationURL: dest, timeout: 120),
           (200...299).contains(res.statusCode) {
            TemporaryAttachmentCachePruner.schedulePruneIfNeeded(excluding: [res.url])
            return res.url
        }
    }
    if let rawPath = att.path, !rawPath.isEmpty,
       let fallbackURL = try? await http.downloadAttachmentToTempFile(
           agentId: agentId,
           path: rawPath,
           filenameHint: safeName,
           sizeBytes: att.sizeBytes
       ) {
        TemporaryAttachmentCachePruner.schedulePruneIfNeeded(excluding: [fallbackURL])
        return fallbackURL
    }
    return nil
}

private struct PlayerLayerView: UIViewRepresentable {
    let player: AVPlayer

    final class LayerHostView: UIView {
        override static var layerClass: AnyClass { AVPlayerLayer.self }
        var playerLayer: AVPlayerLayer { layer as! AVPlayerLayer }
    }

    func makeUIView(context: Context) -> LayerHostView {
        let v = LayerHostView()
        v.backgroundColor = .clear
        v.playerLayer.videoGravity = .resizeAspect
        v.playerLayer.player = player
        return v
    }

    func updateUIView(_ uiView: LayerHostView, context: Context) {
        if uiView.playerLayer.player !== player {
            uiView.playerLayer.player = player
        }
    }
}

private struct ViewerVideoControls: View {
    let isPlaying: Bool
    let isMuted: Bool
    let playbackRate: Float
    @Binding var currentTime: Double
    let duration: Double
    @Binding var isScrubbing: Bool
    let onTogglePlay: () -> Void
    let onScrubStarted: () -> Void
    let onScrubChanged: (Double) -> Void
    let onSeekEnded: (Double) -> Void
    let onToggleMute: () -> Void
    let onCycleSpeed: () -> Void

    private var speedLabel: String {
        if abs(playbackRate - 1.5) < 0.05 { return "1.5×" }
        if abs(playbackRate - 2.0) < 0.05 { return "2×" }
        return "1×"
    }

    var body: some View {
        let safeDur = max(0.1, duration)
        let clampedTime = min(max(0, currentTime), safeDur)
        let fraction = CGFloat(clampedTime / safeDur)
        let remaining = max(0, duration - clampedTime)

        VStack(spacing: 10) {
            HStack(spacing: 10) {
                Text(formatShortClock(clampedTime))
                    .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                    .monospacedDigit()
                    .foregroundStyle(.white.opacity(0.9))
                    .frame(minWidth: 38, alignment: .leading)

                GeometryReader { geo in
                    let w = max(1, geo.size.width)
                    let thumbSize: CGFloat = isScrubbing ? 16 : 12
                    let knobX = min(max(thumbSize / 2, w * fraction), w - thumbSize / 2)

                    ZStack(alignment: .leading) {
                        Capsule()
                            .fill(Color.white.opacity(0.28))
                            .frame(height: 4)
                        Capsule()
                            .fill(Color.white)
                            .frame(width: max(0, w * fraction), height: 4)
                        Circle()
                            .fill(Color.white)
                            .frame(width: thumbSize, height: thumbSize)
                            .shadow(color: Color.black.opacity(0.35), radius: 3, y: 1)
                            .position(x: knobX, y: geo.size.height / 2)
                        if isScrubbing {
                            Text("\(formatShortClock(clampedTime)) / \(formatShortClock(duration))")
                                .font(.system(size: 11, weight: .bold, design: .monospaced))
                                .monospacedDigit()
                                .foregroundStyle(.white)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3)
                                .background(Color.black.opacity(0.82), in: Capsule())
                                .position(x: min(max(44, knobX), max(44, w - 44)), y: -12)
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .contentShape(Rectangle())
                    .gesture(
                        DragGesture(minimumDistance: 0)
                            .onChanged { value in
                                if !isScrubbing {
                                    isScrubbing = true
                                    onScrubStarted()
                                }
                                let nextFrac = min(1.0, max(0.0, value.location.x / w))
                                let target = Double(nextFrac) * safeDur
                                currentTime = target
                                onScrubChanged(target)
                            }
                            .onEnded { value in
                                let nextFrac = min(1.0, max(0.0, value.location.x / w))
                                let target = Double(nextFrac) * safeDur
                                currentTime = target
                                isScrubbing = false
                                onSeekEnded(target)
                            }
                    )
                }
                .frame(height: 36)

                Text("-\(formatShortClock(remaining))")
                    .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                    .monospacedDigit()
                    .foregroundStyle(.white.opacity(0.78))
                    .frame(minWidth: 44, alignment: .trailing)
            }

            HStack(spacing: 16) {
                Button(action: onToggleMute) {
                    Image(systemName: isMuted ? "speaker.slash.fill" : "speaker.wave.2.fill")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(.white)
                        .frame(width: 36, height: 36)
                        .background(Color.white.opacity(0.14))
                        .clipShape(Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(isMuted ? L10n.t("取消静音", "Unmute") : L10n.t("静音", "Mute"))

                Spacer()

                Button(action: onTogglePlay) {
                    Image(systemName: isPlaying ? "pause.fill" : "play.fill")
                        .font(.system(size: 18, weight: .bold))
                        .foregroundStyle(.black)
                        .frame(width: 48, height: 48)
                        .background(Color.white)
                        .clipShape(Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(isPlaying ? L10n.t("暂停", "Pause") : L10n.t("播放", "Play"))

                Spacer()

                Button(action: onCycleSpeed) {
                    Text(speedLabel)
                        .font(.system(size: 12.5, weight: .bold, design: .monospaced))
                        .monospacedDigit()
                        .foregroundStyle(.white)
                        .padding(.horizontal, 11)
                        .frame(height: 36)
                        .background(Color.white.opacity(0.14))
                        .clipShape(Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(L10n.t("播放倍速 \(speedLabel)", "Playback speed \(speedLabel)"))
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .background(Color(rokHex: "#1C1C1E").opacity(0.88))
        .clipShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 20, style: .continuous)
                .stroke(Color.white.opacity(0.14), lineWidth: 0.8)
        )
    }
}

final class ChatAttachmentImageCache: @unchecked Sendable {
    static let shared = ChatAttachmentImageCache()
    private let cache: NSCache<NSString, UIImage> = {
        let c = NSCache<NSString, UIImage>()
        c.totalCostLimit = 64 * 1024 * 1024
        c.countLimit = 80
        return c
    }()
    private let bestCache: NSCache<NSString, UIImage> = {
        let c = NSCache<NSString, UIImage>()
        c.totalCostLimit = 48 * 1024 * 1024
        c.countLimit = 80
        return c
    }()
    private let fullCache: NSCache<NSString, UIImage> = {
        let c = NSCache<NSString, UIImage>()
        c.totalCostLimit = 96 * 1024 * 1024
        c.countLimit = 48
        return c
    }()
    private let dimsLock = NSLock()
    private var knownDimensions: [String: CGSize] = [:]
    private var dimsPersistScheduled = false
    private var dimsClearGeneration: UInt64 = 0

    private init() {
        hydratePersistedDimensionsAsync()
    }

    private func hydratePersistedDimensionsAsync() {
        dimsLock.lock()
        let startGen = dimsClearGeneration
        dimsLock.unlock()
        DispatchQueue.global(qos: .utility).async { [weak self] in
            let loaded = Self.loadPersistedDimensions()
            guard let self, !loaded.isEmpty else { return }
            self.dimsLock.lock()
            defer { self.dimsLock.unlock() }
            guard self.dimsClearGeneration == startGen else { return }
            for (k, v) in loaded where self.knownDimensions[k] == nil {
                self.knownDimensions[k] = v
            }
        }
    }

    func clearAll() {
        cache.removeAllObjects()
        bestCache.removeAllObjects()
        fullCache.removeAllObjects()
        dimsLock.lock()
        dimsClearGeneration &+= 1
        knownDimensions.removeAll()
        dimsPersistScheduled = false
        dimsLock.unlock()
        DispatchQueue.global(qos: .utility).async {
            if let url = Self.dimensionsFileURL {
                try? FileManager.default.removeItem(at: url)
            }
        }
    }

    private static var dimensionsFileURL: URL? {
        FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first?
            .appendingPathComponent("rokbot-image-dims.json")
    }

    private static func loadPersistedDimensions() -> [String: CGSize] {
        guard let url = dimensionsFileURL,
              let data = try? Data(contentsOf: url),
              let raw = try? JSONDecoder().decode([String: [Double]].self, from: data) else {
            return [:]
        }
        var out: [String: CGSize] = [:]
        out.reserveCapacity(raw.count)
        for (k, v) in raw where v.count == 2 && v[0] > 0 && v[1] > 0 {
            out[k] = CGSize(width: v[0], height: v[1])
        }
        return out
    }

    private func schedulePersistDimensions() {
        dimsLock.lock()
        if dimsPersistScheduled {
            dimsLock.unlock()
            return
        }
        dimsPersistScheduled = true
        let scheduledGen = dimsClearGeneration
        dimsLock.unlock()
        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 1.5) { [weak self] in
            guard let self else { return }
            self.dimsLock.lock()
            self.dimsPersistScheduled = false
            guard self.dimsClearGeneration == scheduledGen else {
                self.dimsLock.unlock()
                return
            }
            if self.knownDimensions.count > 512 {
                let dropCount = self.knownDimensions.count - 512
                for key in self.knownDimensions.keys.prefix(dropCount) {
                    self.knownDimensions.removeValue(forKey: key)
                }
            }
            var encoded: [String: [Double]] = [:]
            encoded.reserveCapacity(self.knownDimensions.count)
            for (k, s) in self.knownDimensions {
                encoded[k] = [Double(s.width), Double(s.height)]
            }
            self.dimsLock.unlock()
            if let url = Self.dimensionsFileURL,
               let data = try? JSONEncoder().encode(encoded) {
                try? data.write(to: url, options: .atomic)
            }
        }
    }

    private func recordDimensions(of image: UIImage, forKey key: String) {
        guard image.size.width > 0 && image.size.height > 0 else { return }
        dimsLock.lock()
        let prev = knownDimensions[key]
        let changed = prev == nil || abs((prev?.width ?? 0) - image.size.width) > 1 || abs((prev?.height ?? 0) - image.size.height) > 1
        knownDimensions[key] = image.size
        dimsLock.unlock()
        if changed {
            schedulePersistDimensions()
        }
    }

    func dimensions(forKey key: String) -> CGSize? {
        dimsLock.lock()
        defer { dimsLock.unlock() }
        return knownDimensions[key]
    }

    static func canonicalKey(agentId: String, attachment: AttachmentRef, hostKey: String) -> String {
        MediaDiskCache.canonicalImageKey(
            hostKey: hostKey,
            agentId: agentId,
            path: attachment.path,
            name: attachment.name,
            sizeBytes: attachment.sizeBytes,
            dataUrlLength: attachment.dataUrl?.count
        )
    }

    private static func pixelCost(_ image: UIImage) -> Int {
        let area = Int(image.size.width * image.size.height * image.scale * image.scale)
        return max(1, area * 4)
    }

    private static func pixelArea(_ image: UIImage) -> CGFloat {
        image.size.width * image.scale * image.size.height * image.scale
    }

    func memoryImage(forKey key: String) -> UIImage? {
        cache.object(forKey: key as NSString)
    }

    func memoryBestImage(agentId: String, attachment: AttachmentRef, hostKey: String) -> UIImage? {
        let key = Self.canonicalKey(agentId: agentId, attachment: attachment, hostKey: hostKey)
        return fullCache.object(forKey: key as NSString) ?? bestCache.object(forKey: key as NSString)
    }

    func loadImage(forKey key: String, maxPixelSize: CGFloat = 960) async -> UIImage? {
        if let mem = cache.object(forKey: key as NSString) {
            return mem
        }
        let img = await Task.detached(priority: .utility) { () -> UIImage? in
            guard let data = MediaDiskCache.shared.readImageData(forKey: key) else { return nil }
            return Self.decodeDownsampled(data: data, maxPixelSize: maxPixelSize)
        }.value
        if let img {
            cache.setObject(img, forKey: key as NSString, cost: Self.pixelCost(img))
            recordDimensions(of: img, forKey: key)
        }
        return img
    }

    func loadBestImage(agentId: String, attachment: AttachmentRef, hostKey: String, maxPixelSize: CGFloat = 960) async -> UIImage? {
        let key = Self.canonicalKey(agentId: agentId, attachment: attachment, hostKey: hostKey)
        if let hit = fullCache.object(forKey: key as NSString) ?? bestCache.object(forKey: key as NSString) {
            return hit
        }
        let img = await Task.detached(priority: .utility) { () -> UIImage? in
            guard let data = MediaDiskCache.shared.readImageData(forKey: "best|\(key)") else { return nil }
            return Self.decodeDownsampled(data: data, maxPixelSize: maxPixelSize)
        }.value
        if let img {
            bestCache.setObject(img, forKey: key as NSString, cost: Self.pixelCost(img))
            recordDimensions(of: img, forKey: key)
        }
        return img
    }

    func loadFullImage(agentId: String, attachment: AttachmentRef, hostKey: String, maxPixelSize: CGFloat = 4096) async -> UIImage? {
        let key = Self.canonicalKey(agentId: agentId, attachment: attachment, hostKey: hostKey)
        if let hit = fullCache.object(forKey: key as NSString) {
            return hit
        }
        let img = await Task.detached(priority: .utility) { () -> UIImage? in
            guard let data = MediaDiskCache.shared.readImageData(forKey: "full|\(key)") else { return nil }
            return Self.decodeDownsampled(data: data, maxPixelSize: maxPixelSize)
        }.value
        if let img {
            let cost = Self.pixelCost(img)
            fullCache.setObject(img, forKey: key as NSString, cost: cost)
            bestCache.setObject(img, forKey: key as NSString, cost: cost)
            recordDimensions(of: img, forKey: key)
        }
        return img
    }

    func image(forKey key: String) -> UIImage? {
        cache.object(forKey: key as NSString)
    }

    func store(_ image: UIImage, forKey key: String, rawData: Data? = nil) {
        cache.setObject(image, forKey: key as NSString, cost: Self.pixelCost(image))
        recordDimensions(of: image, forKey: key)
        DispatchQueue.global(qos: .utility).async {
            if let data = rawData ?? image.jpegData(compressionQuality: 0.85) {
                MediaDiskCache.shared.writeImageData(data, forKey: key)
            }
        }
    }

    func bestImage(agentId: String, attachment: AttachmentRef, hostKey: String) -> UIImage? {
        let key = Self.canonicalKey(agentId: agentId, attachment: attachment, hostKey: hostKey)
        return fullCache.object(forKey: key as NSString) ?? bestCache.object(forKey: key as NSString)
    }

    func fullImage(agentId: String, attachment: AttachmentRef, hostKey: String) -> UIImage? {
        let key = Self.canonicalKey(agentId: agentId, attachment: attachment, hostKey: hostKey)
        return fullCache.object(forKey: key as NSString)
    }

    func storeBest(_ image: UIImage, agentId: String, attachment: AttachmentRef, hostKey: String, rawData: Data? = nil) {
        let key = Self.canonicalKey(agentId: agentId, attachment: attachment, hostKey: hostKey)
        if let existing = bestCache.object(forKey: key as NSString),
           Self.pixelArea(existing) > Self.pixelArea(image) {
            return
        }
        bestCache.setObject(image, forKey: key as NSString, cost: Self.pixelCost(image))
        recordDimensions(of: image, forKey: key)
        DispatchQueue.global(qos: .utility).async {
            if let data = rawData ?? image.jpegData(compressionQuality: 0.85) {
                MediaDiskCache.shared.writeImageData(data, forKey: "best|\(key)")
            }
        }
    }

    func storeFull(_ image: UIImage, agentId: String, attachment: AttachmentRef, hostKey: String, rawData: Data? = nil) {
        let key = Self.canonicalKey(agentId: agentId, attachment: attachment, hostKey: hostKey)
        let cost = Self.pixelCost(image)
        fullCache.setObject(image, forKey: key as NSString, cost: cost)
        bestCache.setObject(image, forKey: key as NSString, cost: cost)
        recordDimensions(of: image, forKey: key)
        DispatchQueue.global(qos: .utility).async {
            if let data = rawData ?? image.jpegData(compressionQuality: 0.92) {
                MediaDiskCache.shared.writeImageData(data, forKey: "full|\(key)")
                MediaDiskCache.shared.writeImageData(data, forKey: "best|\(key)")
            }
        }
    }

    static func decodeDownsampled(data: Data, maxPixelSize: CGFloat = 960) -> UIImage? {
        let sourceOpts = [kCGImageSourceShouldCache: false] as CFDictionary
        guard let source = CGImageSourceCreateWithData(data as CFData, sourceOpts) else {
            return UIImage(data: data)
        }
        let thumbOpts: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
        ]
        guard let cgImg = CGImageSourceCreateThumbnailAtIndex(source, 0, thumbOpts as CFDictionary) else {
            return UIImage(data: data)
        }
        return UIImage(cgImage: cgImg)
    }
}

private struct RemoteAttachmentImage: View {
    let att: AttachmentRef
    let agentId: String
    var entryId: String? = nil
    var isMediaOnlyEntry: Bool = false
    let http: RokBotHTTPClient
    let palette: RokBotPalette
    var maxSize: CGFloat? = nil
    var fixedSize: CGSize? = nil
    var gestureCoordinator: ChatGestureCoordinator? = nil
    var liftedHiddenTargetKey: String? = nil
    var disableInternalTap: Bool = false
    private var p: RokBotPalette { palette }
    let onOpenImage: (UIImage) -> Void

    private var mediaTargetKey: String? {
        entryId.map { ChatLongPressTarget.media(entryId: $0, attachment: att, isMediaOnlyEntry: isMediaOnlyEntry).targetKey }
    }

    @Environment(\.rokBotListScrolling) private var isListScrolling
    @State private var image: UIImage?
    @State private var loadFailed = false
    @State private var retryNonce = 0

    private var targetSize: CGSize {
        if let fixedSize { return fixedSize }
        let isPad = UIDevice.current.userInterfaceIdiom == .pad
        let hostKey = http.currentHostCacheKeySync()
        let known = ChatAttachmentImageCache.shared.dimensions(forKey: cacheKey)
            ?? ChatAttachmentImageCache.shared.dimensions(
                forKey: ChatAttachmentImageCache.canonicalKey(agentId: agentId, attachment: att, hostKey: hostKey)
            )
        let w = att.width ?? image.map { Int($0.size.width.rounded()) } ?? known.map { Int($0.width.rounded()) }
        let h = att.height ?? image.map { Int($0.size.height.rounded()) } ?? known.map { Int($0.height.rounded()) }
        var box = ImageSizing.boxSize(width: w, height: h, isPad: isPad)
        if let maxSize, max(box.width, box.height) > maxSize {
            let ratio = maxSize / max(box.width, box.height)
            box = CGSize(width: (box.width * ratio).rounded(), height: (box.height * ratio).rounded())
        }
        return box
    }

    private var cacheKey: String {
        let hostKey = MediaDiskCache.normalizedHostKey(http.currentHostCacheKeySync())
        let sizePart = att.sizeBytes.map(String.init) ?? ""
        if let path = att.path, !path.isEmpty {
            return "\(hostKey)|\(agentId)|\(path)|\(sizePart)|\(Int(maxSize ?? 960))"
        }
        return "\(hostKey)|inline|\(agentId)|\(att.name)|\(att.dataUrl?.count ?? 0)"
    }

    var body: some View {
        let box = targetSize
        let hostKey = http.currentHostCacheKeySync()
        let cachedHit = image
            ?? ChatAttachmentImageCache.shared.memoryImage(forKey: cacheKey)
            ?? ChatAttachmentImageCache.shared.memoryBestImage(agentId: agentId, attachment: att, hostKey: hostKey)
        ZStack {
            if let displayImg = cachedHit {
                Image(uiImage: displayImg)
                    .resizable()
                    .scaledToFill()
                    .frame(width: box.width, height: box.height)
                    .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                    .accessibilityElement(children: .combine)
                    .accessibilityAddTraits(.isButton)
                    .accessibilityAction {
                        onOpenImage(displayImg)
                    }
            } else if loadFailed {
                VStack(spacing: 6) {
                    Image(systemName: "photo.badge.exclamationmark")
                        .font(.system(size: 22))
                        .foregroundStyle(p.textMuted)
                    Text(L10n.t("图片不可用 · 点按重试", "Media unavailable · Tap to retry"))
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(p.textSecondary)
                        .multilineTextAlignment(.center)
                }
                .padding(12)
                .frame(width: box.width, height: box.height)
                .background(p.bgSurface2)
                .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(p.border, lineWidth: 1))
                .accessibilityElement(children: .combine)
                .accessibilityAddTraits(.isButton)
                .accessibilityAction {
                    RokBotHaptics.lightClick()
                    loadFailed = false
                    retryNonce += 1
                }
            } else {
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .fill(p.bgSurface2)
                    .frame(width: box.width, height: box.height)
            }
        }
        .overlay {
            if !disableInternalTap && (cachedHit != nil || loadFailed) {
                MediaTapOverlay(
                    coordinator: gestureCoordinator,
                    isEnabled: true
                ) {
                    if let displayImg = cachedHit {
                        onOpenImage(displayImg)
                    } else if loadFailed {
                        RokBotHaptics.lightClick()
                        loadFailed = false
                        retryNonce += 1
                    }
                }
            }
        }
        .background {
            if let gestureCoordinator, let entryId {
                ChatLongPressTargetAnchorView(
                    coordinator: gestureCoordinator,
                    target: .media(entryId: entryId, attachment: att, isMediaOnlyEntry: isMediaOnlyEntry),
                    priority: 1
                )
            }
        }
        .opacity(mediaTargetKey != nil && liftedHiddenTargetKey == mediaTargetKey ? 0 : 1)
        .task(id: "\(att.path ?? att.name)|\(retryNonce)") {
            loadFailed = false
            let key = cacheKey
            let hostKey = http.currentHostCacheKeySync()
            let decodePx: CGFloat = {
                if let maxSize {
                    return min(960, max(260, maxSize * 2.0))
                }
                if let fixedSize {
                    return min(960, max(320, max(fixedSize.width, fixedSize.height) * 2.0))
                }
                return 720
            }()
            if retryNonce == 0 {
                if (ChatAttachmentImageCache.shared.memoryImage(forKey: key)
                    ?? ChatAttachmentImageCache.shared.memoryBestImage(agentId: agentId, attachment: att, hostKey: hostKey)) != nil {
                    return
                }
                await ChatScrollActivityMonitor.shared.waitUntilScrollSettles(settleNs: 120_000_000)
                if Task.isCancelled { return }
                if let diskCached = await ChatAttachmentImageCache.shared.loadImage(forKey: key, maxPixelSize: decodePx) {
                    image = diskCached
                    return
                }
                if let diskBest = await ChatAttachmentImageCache.shared.loadBestImage(agentId: agentId, attachment: att, hostKey: hostKey, maxPixelSize: decodePx) {
                    image = diskBest
                    return
                }
            }
            if let urlStr = att.dataUrl {
                let decoded = await Task.detached(priority: .userInitiated) {
                    DataURLImageDecoder.decodeDownsampled(urlStr, maxPixelSize: decodePx)
                }.value
                if let img = decoded {
                    ChatAttachmentImageCache.shared.store(img, forKey: key)
                    image = img
                    return
                }
            }
            if let spec = await resolveAttachmentStreamRequest(att: att, agentId: agentId, http: http, maxWidth: Int(decodePx)) {
                let loaded = await ProgressiveImageLoader.load(
                    url: spec.url,
                    headers: spec.headers,
                    maxPixelSize: decodePx,
                    http: http,
                    onProgressiveUpdate: nil
                )
                if let loaded {
                    ChatAttachmentImageCache.shared.store(loaded.image, forKey: key, rawData: loaded.rawData)
                    ChatAttachmentImageCache.shared.storeBest(loaded.image, agentId: agentId, attachment: att, hostKey: hostKey, rawData: loaded.rawData)
                    image = loaded.image
                    return
                }
            }
            if let path = att.path, let dataUrl = try? await http.readAttachmentImage(path: path, agentId: agentId) {
                let decoded = await Task.detached(priority: .userInitiated) {
                    DataURLImageDecoder.decodeDownsampled(dataUrl, maxPixelSize: decodePx)
                }.value
                if let img = decoded {
                    ChatAttachmentImageCache.shared.store(img, forKey: key)
                    image = img
                    return
                }
            }
            loadFailed = true
        }
    }
}

struct ContextInspectorSheet: View {
    let agentId: String
    var agentName: String = ""
    let session: AppSessionViewModel

    var body: some View {
        ContextInspectorView(
            agentId: agentId,
            agentName: agentName.isEmpty ? (session.home.agent(for: agentId)?.name ?? agentId) : agentName,
            session: session
        )
    }
}
