import AVFoundation
import SwiftUI
import UIKit
import RokBotCore

// MARK: - Synchronous Chat Gesture Coordinator & UIKit Recognizers
// Eliminates SwiftUI DragGesture/LongPressGesture competition with UIScrollView.panGestureRecognizer,
// ensuring vertical dragging on ANY chat bubble, image stack, or voice memo scrolls natively at 60fps.

/// Non-observable scroll activity monitor shared across chat media/card views so fast vertical
/// scrolling defers disk/network/WebView work without invalidating SwiftUI environment trees.
@MainActor
final class ChatScrollActivityMonitor {
    static let shared = ChatScrollActivityMonitor()

    private(set) var isScrolling: Bool = false
    private var idleWaiters: [UUID: CheckedContinuation<Void, Never>] = [:]

    func setScrolling(_ scrolling: Bool) {
        guard isScrolling != scrolling else { return }
        isScrolling = scrolling
        if !scrolling && !idleWaiters.isEmpty {
            let waiters = idleWaiters.values
            idleWaiters.removeAll()
            for cont in waiters {
                cont.resume()
            }
        }
    }

    private func waitForIdleEdge() async {
        guard isScrolling && !Task.isCancelled else { return }
        let token = UUID()
        await withTaskCancellationHandler {
            await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
                if !self.isScrolling || Task.isCancelled {
                    cont.resume()
                    return
                }
                self.idleWaiters[token] = cont
            }
        } onCancel: {
            Task { @MainActor in
                if let cont = self.idleWaiters.removeValue(forKey: token) {
                    cont.resume()
                }
            }
        }
    }

    func waitUntilScrollSettles(settleNs: UInt64 = 140_000_000) async {
        while !Task.isCancelled {
            if isScrolling {
                await waitForIdleEdge()
                if Task.isCancelled { return }
            }
            if settleNs > 0 {
                try? await Task.sleep(nanoseconds: settleNs)
                if Task.isCancelled { return }
            }
            if !isScrolling { return }
        }
    }
}

/// Marker view class so InteractivePopGestureEnabler and TranscriptGestureBridge synchronously yield to inline image stacks.
final class HorizontalMediaSwipeHostView: UIView {}

enum ChatLongPressTarget: Equatable {
    case text(entryId: String)
    case caption(entryId: String, text: String)
    case media(entryId: String, attachment: AttachmentRef, isMediaOnlyEntry: Bool)

    var entryId: String {
        switch self {
        case .text(let id), .caption(let id, _), .media(let id, _, _): return id
        }
    }

    var targetKey: String {
        switch self {
        case .text(let id): return "text:\(id)"
        case .caption(let id, _): return "caption:\(id)"
        case .media(let id, let att, _): return "media:\(id):\(att.path ?? att.name)"
        }
    }

    var isMedia: Bool {
        if case .media = self { return true }
        return false
    }
}

@MainActor
final class ChatGestureCoordinator {
    struct RowEntry {
        weak var view: UIView?
        var entryId: String
        var isMessageLike: Bool
        var deletable: Bool
    }

    struct TargetEntry {
        weak var view: UIView?
        var target: ChatLongPressTarget
        var priority: Int
    }

    var isMediaDragActive: Bool = false
    var isTableDragActive: Bool = false
    var isOverlayActive: Bool = false
    var isMultiSelectMode: Bool = false
    var isHoldOverlayActive: Bool = false
    var isScrolling: Bool = false

    private var rows: [String: RowEntry] = [:]
    private var targets: [String: TargetEntry] = [:]

    func registerRow(entryId: String, view: UIView, isMessageLike: Bool, deletable: Bool) {
        rows[entryId] = RowEntry(view: view, entryId: entryId, isMessageLike: isMessageLike, deletable: deletable)
    }

    func unregisterRow(entryId: String, view: UIView) {
        if rows[entryId]?.view === view {
            rows.removeValue(forKey: entryId)
        }
    }

    func registerTarget(key: String, view: UIView, target: ChatLongPressTarget, priority: Int) {
        targets[key] = TargetEntry(view: view, target: target, priority: priority)
    }

    func unregisterTarget(key: String, view: UIView) {
        if targets[key]?.view === view {
            targets.removeValue(forKey: key)
        }
    }

    func hitRow(at globalPoint: CGPoint) -> (entryId: String, frame: CGRect, isMessageLike: Bool, deletable: Bool)? {
        var best: (entryId: String, frame: CGRect, isMessageLike: Bool, deletable: Bool)? = nil
        var bestArea: CGFloat = .greatestFiniteMagnitude
        for (id, entry) in rows {
            guard let v = entry.view, v.window != nil else { continue }
            let rect = v.convert(v.bounds, to: nil)
            if rect.contains(globalPoint) {
                let area = rect.width * rect.height
                if area < bestArea {
                    bestArea = area
                    best = (id, rect, entry.isMessageLike, entry.deletable)
                }
            }
        }
        return best
    }

    func hitTarget(at globalPoint: CGPoint) -> (target: ChatLongPressTarget, frame: CGRect)? {
        var best: (target: ChatLongPressTarget, frame: CGRect, priority: Int, area: CGFloat)? = nil
        for (_, entry) in targets {
            guard let v = entry.view, v.window != nil else { continue }
            let rect = v.convert(v.bounds, to: nil)
            if rect.contains(globalPoint) {
                let area = rect.width * rect.height
                if let current = best {
                    if entry.priority > current.priority || (entry.priority == current.priority && area < current.area) {
                        best = (entry.target, rect, entry.priority, area)
                    }
                } else {
                    best = (entry.target, rect, entry.priority, area)
                }
            }
        }
        if let best {
            return (best.target, best.frame)
        }
        if let row = hitRow(at: globalPoint), row.isMessageLike {
            return (.text(entryId: row.entryId), row.frame)
        }
        return nil
    }

    static func isInsideHorizontalMediaOrTable(from hitView: UIView?, stopAt rootView: UIView?) -> Bool {
        var cursor = hitView
        while let node = cursor {
            if node is HorizontalMediaSwipeHostView { return true }
            if let sv = node as? UIScrollView,
               sv.isScrollEnabled,
               sv.contentSize.width > sv.bounds.width + 1 {
                return true
            }
            if node === rootView { break }
            cursor = node.superview
        }
        return false
    }
}

/// Zero-overhead invisible anchor attached to each `TranscriptRowView` for exact window-space hit testing.
struct ChatRowAnchorView: UIViewRepresentable {
    let coordinator: ChatGestureCoordinator
    let entryId: String
    let isMessageLike: Bool
    let deletable: Bool

    func makeUIView(context: Context) -> AnchorUIView {
        let v = AnchorUIView()
        v.isUserInteractionEnabled = false
        v.backgroundColor = .clear
        v.coordinator = coordinator
        v.entryId = entryId
        v.isMessageLike = isMessageLike
        v.deletable = deletable
        return v
    }

    func updateUIView(_ uiView: AnchorUIView, context: Context) {
        if uiView.entryId == entryId
            && uiView.isMessageLike == isMessageLike
            && uiView.deletable == deletable
            && uiView.coordinator === coordinator {
            return
        }
        if uiView.entryId != entryId {
            uiView.coordinator?.unregisterRow(entryId: uiView.entryId, view: uiView)
            uiView.entryId = entryId
        }
        uiView.coordinator = coordinator
        uiView.isMessageLike = isMessageLike
        uiView.deletable = deletable
        coordinator.registerRow(entryId: entryId, view: uiView, isMessageLike: isMessageLike, deletable: deletable)
    }

    static func dismantleUIView(_ uiView: AnchorUIView, coordinator: ()) {
        uiView.coordinator?.unregisterRow(entryId: uiView.entryId, view: uiView)
    }

    final class AnchorUIView: UIView {
        weak var coordinator: ChatGestureCoordinator?
        var entryId: String = ""
        var isMessageLike: Bool = false
        var deletable: Bool = false

        override func didMoveToWindow() {
            super.didMoveToWindow()
            if window != nil {
                coordinator?.registerRow(entryId: entryId, view: self, isMessageLike: isMessageLike, deletable: deletable)
            } else {
                coordinator?.unregisterRow(entryId: entryId, view: self)
            }
        }
    }
}

/// Zero-overhead invisible anchor registering an independent text or media long-press target.
struct ChatLongPressTargetAnchorView: UIViewRepresentable {
    let coordinator: ChatGestureCoordinator
    let target: ChatLongPressTarget
    var priority: Int = 0

    func makeUIView(context: Context) -> TargetUIView {
        let v = TargetUIView()
        v.isUserInteractionEnabled = false
        v.backgroundColor = .clear
        v.coordinator = coordinator
        v.targetKey = target.targetKey
        v.target = target
        v.priority = priority
        return v
    }

    func updateUIView(_ uiView: TargetUIView, context: Context) {
        let newKey = target.targetKey
        if uiView.targetKey == newKey
            && uiView.target == target
            && uiView.priority == priority
            && uiView.coordinator === coordinator {
            return
        }
        if uiView.targetKey != newKey {
            uiView.coordinator?.unregisterTarget(key: uiView.targetKey, view: uiView)
            uiView.targetKey = newKey
        }
        uiView.coordinator = coordinator
        uiView.target = target
        uiView.priority = priority
        if uiView.window != nil {
            coordinator.registerTarget(key: newKey, view: uiView, target: target, priority: priority)
        }
    }

    static func dismantleUIView(_ uiView: TargetUIView, coordinator: ()) {
        uiView.coordinator?.unregisterTarget(key: uiView.targetKey, view: uiView)
    }

    final class TargetUIView: UIView {
        weak var coordinator: ChatGestureCoordinator?
        var targetKey: String = ""
        var target: ChatLongPressTarget?
        var priority: Int = 0

        override func didMoveToWindow() {
            super.didMoveToWindow()
            if window != nil, let target {
                coordinator?.registerTarget(key: targetKey, view: self, target: target, priority: priority)
            } else {
                coordinator?.unregisterTarget(key: targetKey, view: self)
            }
        }
    }
}

/// Single UIKit gesture host mounted on the Chat `ScrollView`.
/// Handles vertical drag detection, right-swipe-to-reply, left-swipe timestamp peek,
/// and hold-drag-release message action overlay with ZERO blocking SwiftUI gestures on bubbles.
struct ChatTranscriptGestureBridge: UIViewRepresentable {
    let coordinator: ChatGestureCoordinator
    let onScrollDragChanged: (Bool, CGFloat) -> Void
    var onScrollPositionChanged: ((Bool, Bool, Bool) -> Void)? = nil
    let onSwipeReplyChanged: (String, CGFloat) -> Void
    let onSwipeReplyEnded: (String, Bool) -> Void
    let onTimestampPeekChanged: (CGFloat) -> Void
    let onLongPress: (ChatLongPressTarget, CGRect) -> Void
    let onHoldDragChanged: (CGPoint) -> Void
    let onHoldDragEnded: () -> Void

    func makeCoordinator() -> BridgeCoordinator {
        BridgeCoordinator(
            gestureCoordinator: coordinator,
            onScrollDragChanged: onScrollDragChanged,
            onScrollPositionChanged: onScrollPositionChanged,
            onSwipeReplyChanged: onSwipeReplyChanged,
            onSwipeReplyEnded: onSwipeReplyEnded,
            onTimestampPeekChanged: onTimestampPeekChanged,
            onLongPress: onLongPress,
            onHoldDragChanged: onHoldDragChanged,
            onHoldDragEnded: onHoldDragEnded
        )
    }

    func makeUIView(context: Context) -> HostView {
        let v = HostView()
        v.isUserInteractionEnabled = false
        v.backgroundColor = .clear
        v.bridge = context.coordinator
        return v
    }

    func updateUIView(_ uiView: HostView, context: Context) {
        context.coordinator.gestureCoordinator = coordinator
        context.coordinator.onScrollDragChanged = onScrollDragChanged
        context.coordinator.onScrollPositionChanged = onScrollPositionChanged
        context.coordinator.onSwipeReplyChanged = onSwipeReplyChanged
        context.coordinator.onSwipeReplyEnded = onSwipeReplyEnded
        context.coordinator.onTimestampPeekChanged = onTimestampPeekChanged
        context.coordinator.onLongPress = onLongPress
        context.coordinator.onHoldDragChanged = onHoldDragChanged
        context.coordinator.onHoldDragEnded = onHoldDragEnded
        uiView.bridge = context.coordinator
        uiView.attachIfNeeded()
    }

    static func dismantleUIView(_ uiView: HostView, coordinator: BridgeCoordinator) {
        coordinator.detach()
    }

    final class HostView: UIView {
        weak var bridge: BridgeCoordinator?

        override func didMoveToWindow() {
            super.didMoveToWindow()
            if window == nil {
                bridge?.detach()
            } else {
                attachIfNeeded()
            }
        }

        override func didMoveToSuperview() {
            super.didMoveToSuperview()
            if superview == nil {
                bridge?.detach()
            } else {
                attachIfNeeded()
            }
        }

        func attachIfNeeded() {
            guard window != nil else { return }
            if bridge?.isAttached == true { return }
            var cursor = superview
            while let node = cursor {
                if let sv = node as? UIScrollView {
                    bridge?.attach(to: sv)
                    return
                }
                cursor = node.superview
            }
            // Fallback: inspect sibling subviews if mounted outside ScrollView
            if let parent = superview {
                for sibling in parent.subviews {
                    if let sv = Self.findScrollView(in: sibling) {
                        bridge?.attach(to: sv)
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

    @MainActor
    final class BridgeCoordinator: NSObject, UIGestureRecognizerDelegate {
        weak var gestureCoordinator: ChatGestureCoordinator?
        var onScrollDragChanged: (Bool, CGFloat) -> Void
        var onScrollPositionChanged: ((Bool, Bool, Bool) -> Void)?
        var onSwipeReplyChanged: (String, CGFloat) -> Void
        var onSwipeReplyEnded: (String, Bool) -> Void
        var onTimestampPeekChanged: (CGFloat) -> Void
        var onLongPress: (ChatLongPressTarget, CGRect) -> Void
        var onHoldDragChanged: (CGPoint) -> Void
        var onHoldDragEnded: () -> Void

        private weak var attachedScrollView: UIScrollView?
        private var replyPan: UIPanGestureRecognizer?
        private var peekPan: UIPanGestureRecognizer?
        private var longPress: UILongPressGestureRecognizer?
        private var kvoTokens: [NSKeyValueObservation] = []
        private var lastScrolledPast: Bool?
        private var lastSettledAtBottom: Bool?
        private var metricsDispatchPending = false
        private var scrollEndWatchdog: DispatchWorkItem?
        private var isScrollDragging = false
        private var hasNotifiedUpwardDrag = false

        var isAttached: Bool {
            attachedScrollView != nil
        }

        private var activeReplyEntryId: String?
        private var replyHapticFired = false

        init(
            gestureCoordinator: ChatGestureCoordinator,
            onScrollDragChanged: @escaping (Bool, CGFloat) -> Void,
            onScrollPositionChanged: ((Bool, Bool, Bool) -> Void)? = nil,
            onSwipeReplyChanged: @escaping (String, CGFloat) -> Void,
            onSwipeReplyEnded: @escaping (String, Bool) -> Void,
            onTimestampPeekChanged: @escaping (CGFloat) -> Void,
            onLongPress: @escaping (ChatLongPressTarget, CGRect) -> Void,
            onHoldDragChanged: @escaping (CGPoint) -> Void,
            onHoldDragEnded: @escaping () -> Void
        ) {
            self.gestureCoordinator = gestureCoordinator
            self.onScrollDragChanged = onScrollDragChanged
            self.onScrollPositionChanged = onScrollPositionChanged
            self.onSwipeReplyChanged = onSwipeReplyChanged
            self.onSwipeReplyEnded = onSwipeReplyEnded
            self.onTimestampPeekChanged = onTimestampPeekChanged
            self.onLongPress = onLongPress
            self.onHoldDragChanged = onHoldDragChanged
            self.onHoldDragEnded = onHoldDragEnded
        }

        func attach(to scrollView: UIScrollView) {
            guard attachedScrollView !== scrollView else { return }
            detach()
            attachedScrollView = scrollView

            scrollView.panGestureRecognizer.addTarget(self, action: #selector(handleScrollPan(_:)))

            let rPan = UIPanGestureRecognizer(target: self, action: #selector(handleReplyPan(_:)))
            rPan.cancelsTouchesInView = false
            rPan.delaysTouchesBegan = false
            rPan.delegate = self
            scrollView.addGestureRecognizer(rPan)
            replyPan = rPan

            let pPan = UIPanGestureRecognizer(target: self, action: #selector(handlePeekPan(_:)))
            pPan.cancelsTouchesInView = false
            pPan.delaysTouchesBegan = false
            pPan.delegate = self
            scrollView.addGestureRecognizer(pPan)
            peekPan = pPan

            let lp = UILongPressGestureRecognizer(target: self, action: #selector(handleLongPress(_:)))
            lp.minimumPressDuration = 0.38
            lp.allowableMovement = 10
            lp.cancelsTouchesInView = true
            lp.delegate = self
            scrollView.addGestureRecognizer(lp)
            longPress = lp

            let dispatchMetrics: @Sendable (UIScrollView) -> Void = { [weak self] sv in
                if Thread.isMainThread {
                    MainActor.assumeIsolated {
                        self?.emitScrollMetricsIfNeeded(for: sv, asyncCallback: true)
                    }
                } else {
                    DispatchQueue.main.async { [weak self, weak sv] in
                        guard let self, let sv else { return }
                        self.emitScrollMetricsIfNeeded(for: sv, asyncCallback: false)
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
            scheduleEmitScrollMetrics(for: scrollView)
        }

        private func scheduleEmitScrollMetrics(for sv: UIScrollView) {
            guard !metricsDispatchPending else { return }
            metricsDispatchPending = true
            DispatchQueue.main.async { [weak self, weak sv] in
                guard let self else { return }
                self.metricsDispatchPending = false
                guard let sv, self.attachedScrollView === sv else { return }
                self.emitScrollMetricsIfNeeded(for: sv, asyncCallback: false)
            }
        }

        private func scheduleScrollEndWatchdog(for sv: UIScrollView) {
            scrollEndWatchdog?.cancel()
            let item = DispatchWorkItem { [weak self, weak sv] in
                guard let self else { return }
                self.scrollEndWatchdog = nil
                guard let sv, self.attachedScrollView === sv else { return }
                let interacting = sv.isDragging || sv.isTracking || sv.isDecelerating
                if interacting {
                    self.scheduleScrollEndWatchdog(for: sv)
                } else {
                    self.emitScrollMetricsIfNeeded(for: sv, asyncCallback: false)
                }
            }
            scrollEndWatchdog = item
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.14, execute: item)
        }

        private func emitScrollMetricsIfNeeded(for sv: UIScrollView, asyncCallback: Bool) {
            let interacting = sv.isDragging || sv.isTracking || sv.isDecelerating
            gestureCoordinator?.isScrolling = interacting
            ChatScrollActivityMonitor.shared.setScrolling(interacting)
            if interacting {
                scheduleScrollEndWatchdog(for: sv)
            } else {
                scrollEndWatchdog?.cancel()
                scrollEndWatchdog = nil
            }
            guard onScrollPositionChanged != nil else { return }
            let distanceFromBottom = max(0, sv.contentSize.height + sv.adjustedContentInset.bottom - sv.bounds.height - sv.contentOffset.y)
            let isScrolledPast = sv.contentSize.height > sv.bounds.height + 60 && distanceFromBottom > 220
            let isSettledAtBottom = distanceFromBottom <= 24 && !interacting
            if isScrolledPast == lastScrolledPast && isSettledAtBottom == lastSettledAtBottom {
                return
            }
            lastScrolledPast = isScrolledPast
            lastSettledAtBottom = isSettledAtBottom
            if asyncCallback {
                DispatchQueue.main.async { [weak self] in
                    self?.onScrollPositionChanged?(isScrolledPast, isSettledAtBottom, interacting)
                }
            } else {
                onScrollPositionChanged?(isScrolledPast, isSettledAtBottom, interacting)
            }
        }

        func detach() {
            scrollEndWatchdog?.cancel()
            scrollEndWatchdog = nil
            kvoTokens.forEach { $0.invalidate() }
            kvoTokens.removeAll()
            lastScrolledPast = nil
            lastSettledAtBottom = nil
            hasNotifiedUpwardDrag = false
            gestureCoordinator?.isScrolling = false
            ChatScrollActivityMonitor.shared.setScrolling(false)
            if let sv = attachedScrollView {
                sv.panGestureRecognizer.removeTarget(self, action: #selector(handleScrollPan(_:)))
                if let rPan = replyPan { sv.removeGestureRecognizer(rPan) }
                if let pPan = peekPan { sv.removeGestureRecognizer(pPan) }
                if let lp = longPress { sv.removeGestureRecognizer(lp) }
            }
            attachedScrollView = nil
            replyPan = nil
            peekPan = nil
            longPress = nil
        }

        @objc private func handleScrollPan(_ pan: UIPanGestureRecognizer) {
            guard let sv = attachedScrollView else { return }
            switch pan.state {
            case .began:
                if !isScrollDragging {
                    isScrollDragging = true
                    hasNotifiedUpwardDrag = false
                    gestureCoordinator?.isScrolling = true
                    ChatScrollActivityMonitor.shared.setScrolling(true)
                    onScrollDragChanged(true, 0)
                }
            case .changed:
                let dy = pan.translation(in: sv).y
                if dy > 4 && !hasNotifiedUpwardDrag {
                    hasNotifiedUpwardDrag = true
                    onScrollDragChanged(true, dy)
                }
            case .ended, .cancelled, .failed:
                if isScrollDragging {
                    isScrollDragging = false
                    hasNotifiedUpwardDrag = false
                    onScrollDragChanged(false, 0)
                    scheduleEmitScrollMetrics(for: sv)
                }
            default:
                break
            }
        }

        @objc private func handleReplyPan(_ pan: UIPanGestureRecognizer) {
            guard let sv = attachedScrollView else { return }
            switch pan.state {
            case .began:
                let pt = pan.location(in: nil)
                if let hit = gestureCoordinator?.hitRow(at: pt), hit.deletable {
                    activeReplyEntryId = hit.entryId
                    replyHapticFired = false
                } else {
                    activeReplyEntryId = nil
                }
            case .changed:
                guard let id = activeReplyEntryId else { return }
                let tx = max(0, pan.translation(in: sv).x)
                let damped = rokBotRubberBand(tx, limit: 56)
                onSwipeReplyChanged(id, damped)
                if damped >= 34 && !replyHapticFired {
                    replyHapticFired = true
                    RokBotHaptics.selection()
                } else if damped < 34 {
                    replyHapticFired = false
                }
            case .ended, .cancelled, .failed:
                if let id = activeReplyEntryId {
                    let tx = max(0, pan.translation(in: sv).x)
                    let vx = pan.velocity(in: sv).x
                    let damped = rokBotRubberBand(tx, limit: 56)
                    let reached = pan.state == .ended && (damped >= 34 || (damped > 18 && vx >= 260))
                    if reached {
                        RokBotHaptics.confirm()
                    }
                    onSwipeReplyEnded(id, reached)
                }
                activeReplyEntryId = nil
                replyHapticFired = false
            default:
                break
            }
        }

        @objc private func handlePeekPan(_ pan: UIPanGestureRecognizer) {
            guard let sv = attachedScrollView else { return }
            switch pan.state {
            case .changed:
                let tx = pan.translation(in: sv).x
                if tx < -8 {
                    let rawX = max(0, -tx - 8)
                    let damped = rawX <= 68 ? rawX : 68 + 20 * (1 - exp(-(rawX - 68) / 28))
                    onTimestampPeekChanged(-min(88, damped))
                }
            case .ended, .cancelled, .failed:
                onTimestampPeekChanged(0)
            default:
                break
            }
        }

        @objc private func handleLongPress(_ lp: UILongPressGestureRecognizer) {
            guard let sv = attachedScrollView, let gc = gestureCoordinator else { return }
            switch lp.state {
            case .began:
                guard !sv.isDragging, !sv.isDecelerating, !gc.isOverlayActive, !gc.isMultiSelectMode else { return }
                let pt = lp.location(in: nil)
                guard let hit = gc.hitTarget(at: pt) else { return }
                gc.isHoldOverlayActive = true
                RokBotHaptics.longPressTrigger()
                onLongPress(hit.target, hit.frame)
            case .changed:
                if gc.isHoldOverlayActive {
                    onHoldDragChanged(lp.location(in: nil))
                }
            case .ended, .cancelled, .failed:
                if gc.isHoldOverlayActive {
                    gc.isHoldOverlayActive = false
                    onHoldDragEnded()
                }
            default:
                break
            }
        }

        func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            guard let sv = attachedScrollView, let gc = gestureCoordinator else { return false }
            if gc.isOverlayActive || gc.isMultiSelectMode || gc.isMediaDragActive || gc.isTableDragActive {
                return false
            }

            // Fast-path axis/state rejection BEFORE expensive UIKit hitTest traversal.
            if gestureRecognizer === replyPan, let pan = gestureRecognizer as? UIPanGestureRecognizer {
                guard !sv.isDecelerating else { return false }
                let v = pan.velocity(in: sv)
                guard v.x > 40, abs(v.x) > abs(v.y) * 2.0 else { return false }
                let localPt = gestureRecognizer.location(in: sv)
                guard localPt.x > 20 else { return false }
                let hitView = sv.hitTest(localPt, with: nil)
                if ChatGestureCoordinator.isInsideHorizontalMediaOrTable(from: hitView, stopAt: sv) {
                    return false
                }
                let globalPt = sv.convert(localPt, to: nil)
                return gc.hitRow(at: globalPt)?.deletable == true
            }
            if gestureRecognizer === peekPan, let pan = gestureRecognizer as? UIPanGestureRecognizer {
                guard !sv.isDecelerating else { return false }
                let v = pan.velocity(in: sv)
                guard v.x < -40 && abs(v.x) > abs(v.y) * 2.0 else { return false }
                let localPt = gestureRecognizer.location(in: sv)
                let hitView = sv.hitTest(localPt, with: nil)
                return !ChatGestureCoordinator.isInsideHorizontalMediaOrTable(from: hitView, stopAt: sv)
            }
            if gestureRecognizer === longPress {
                guard !sv.isDragging, !sv.isDecelerating else { return false }
                let localPt = gestureRecognizer.location(in: sv)
                let globalPt = sv.convert(localPt, to: nil)
                return gc.hitTarget(at: globalPt) != nil
            }
            return true
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool {
            if let sv = attachedScrollView, otherGestureRecognizer === sv.panGestureRecognizer {
                return gestureRecognizer === longPress
            }
            return false
        }
    }
}

/// UIKit horizontal-only swipe overlay for inline multi-image stacks (`ImageFanPile`).
/// Sets `coordinator.isMediaDragActive` synchronously on `.began` so parent reply-swipe,
/// timestamp-peek, and navigation back-swipe all yield immediately, while vertical drags
/// are rejected before `.began` so chat scrolling works smoothly over images.
struct HorizontalMediaSwipeOverlay: UIViewRepresentable {
    var coordinator: ChatGestureCoordinator?
    var onDragChanged: (CGFloat) -> Void
    var onDragEnded: (CGFloat, CGFloat) -> Void
    var onTapAt: (CGPoint) -> Void

    func makeCoordinator() -> MediaCoordinator {
        MediaCoordinator(
            gestureCoordinator: coordinator,
            onDragChanged: onDragChanged,
            onDragEnded: onDragEnded,
            onTapAt: onTapAt
        )
    }

    func makeUIView(context: Context) -> HorizontalMediaSwipeHostView {
        let v = HorizontalMediaSwipeHostView()
        v.backgroundColor = .clear
        v.isUserInteractionEnabled = true

        let pan = UIPanGestureRecognizer(target: context.coordinator, action: #selector(MediaCoordinator.handlePan(_:)))
        pan.cancelsTouchesInView = true
        pan.delaysTouchesBegan = false
        pan.delegate = context.coordinator
        v.addGestureRecognizer(pan)

        let tap = UITapGestureRecognizer(target: context.coordinator, action: #selector(MediaCoordinator.handleTap(_:)))
        tap.cancelsTouchesInView = false
        tap.require(toFail: pan)
        v.addGestureRecognizer(tap)

        return v
    }

    func updateUIView(_ uiView: HorizontalMediaSwipeHostView, context: Context) {
        context.coordinator.gestureCoordinator = coordinator
        context.coordinator.onDragChanged = onDragChanged
        context.coordinator.onDragEnded = onDragEnded
        context.coordinator.onTapAt = onTapAt
    }

    @MainActor
    final class MediaCoordinator: NSObject, UIGestureRecognizerDelegate {
        weak var gestureCoordinator: ChatGestureCoordinator?
        var onDragChanged: (CGFloat) -> Void
        var onDragEnded: (CGFloat, CGFloat) -> Void
        var onTapAt: (CGPoint) -> Void

        init(
            gestureCoordinator: ChatGestureCoordinator?,
            onDragChanged: @escaping (CGFloat) -> Void,
            onDragEnded: @escaping (CGFloat, CGFloat) -> Void,
            onTapAt: @escaping (CGPoint) -> Void
        ) {
            self.gestureCoordinator = gestureCoordinator
            self.onDragChanged = onDragChanged
            self.onDragEnded = onDragEnded
            self.onTapAt = onTapAt
        }

        @objc func handlePan(_ pan: UIPanGestureRecognizer) {
            let tx = pan.translation(in: pan.view).x
            let vx = pan.velocity(in: pan.view).x
            switch pan.state {
            case .began:
                gestureCoordinator?.isMediaDragActive = true
                onDragChanged(tx)
            case .changed:
                onDragChanged(tx)
            case .ended, .cancelled, .failed:
                gestureCoordinator?.isMediaDragActive = false
                onDragEnded(tx, vx)
            default:
                break
            }
        }

        @objc func handleTap(_ tap: UITapGestureRecognizer) {
            guard gestureCoordinator?.isOverlayActive != true,
                  gestureCoordinator?.isHoldOverlayActive != true else { return }
            if tap.state == .ended, let v = tap.view {
                onTapAt(tap.location(in: v))
            }
        }

        func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            if let pan = gestureRecognizer as? UIPanGestureRecognizer {
                let v = pan.velocity(in: pan.view)
                return abs(v.x) > abs(v.y) * 1.15
            }
            return true
        }
    }
}

/// UIKit tap overlay that does NOT compete with `ChatTranscriptGestureBridge`'s `UILongPressGestureRecognizer`
/// on touch-down (unlike SwiftUI `Button`, whose internal press recognizer cancels the scroll view long-press).
struct MediaTapOverlay: UIViewRepresentable {
    var coordinator: ChatGestureCoordinator?
    var isEnabled: Bool = true
    var onPressedChanged: ((Bool) -> Void)? = nil
    var onTap: () -> Void

    func makeCoordinator() -> TapCoordinator {
        TapCoordinator(
            gestureCoordinator: coordinator,
            isEnabled: isEnabled,
            onTap: onTap
        )
    }

    func makeUIView(context: Context) -> TapHostView {
        let v = TapHostView()
        v.backgroundColor = .clear
        v.isUserInteractionEnabled = true
        v.onPressedChanged = onPressedChanged

        let tap = UITapGestureRecognizer(target: context.coordinator, action: #selector(TapCoordinator.handleTap(_:)))
        tap.cancelsTouchesInView = false
        tap.delaysTouchesBegan = false
        v.addGestureRecognizer(tap)
        return v
    }

    func updateUIView(_ uiView: TapHostView, context: Context) {
        uiView.isUserInteractionEnabled = isEnabled
        uiView.onPressedChanged = onPressedChanged
        context.coordinator.gestureCoordinator = coordinator
        context.coordinator.isEnabled = isEnabled
        context.coordinator.onTap = onTap
    }

    final class TapHostView: UIView {
        var onPressedChanged: ((Bool) -> Void)?

        override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
            super.touchesBegan(touches, with: event)
            onPressedChanged?(true)
        }

        override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) {
            super.touchesEnded(touches, with: event)
            onPressedChanged?(false)
        }

        override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent?) {
            super.touchesCancelled(touches, with: event)
            onPressedChanged?(false)
        }
    }

    @MainActor
    final class TapCoordinator: NSObject {
        weak var gestureCoordinator: ChatGestureCoordinator?
        var isEnabled: Bool
        var onTap: () -> Void

        init(
            gestureCoordinator: ChatGestureCoordinator?,
            isEnabled: Bool,
            onTap: @escaping () -> Void
        ) {
            self.gestureCoordinator = gestureCoordinator
            self.isEnabled = isEnabled
            self.onTap = onTap
        }

        @objc func handleTap(_ tap: UITapGestureRecognizer) {
            guard tap.state == .ended,
                  isEnabled,
                  gestureCoordinator?.isOverlayActive != true,
                  gestureCoordinator?.isHoldOverlayActive != true else { return }
            onTap()
        }
    }
}

/// UIKit horizontal-only scrub gesture overlay for voice memo waveforms so vertical drags scroll the chat smoothly.
struct HorizontalScrubOverlay: UIViewRepresentable {
    var coordinator: ChatGestureCoordinator?
    var onScrubFraction: (Double) -> Void
    var onScrubEnded: (Double) -> Void

    func makeCoordinator() -> ScrubCoordinator {
        ScrubCoordinator(coordinator: coordinator, onScrubFraction: onScrubFraction, onScrubEnded: onScrubEnded)
    }

    func makeUIView(context: Context) -> HorizontalMediaSwipeHostView {
        let v = HorizontalMediaSwipeHostView()
        v.backgroundColor = .clear
        v.isUserInteractionEnabled = true

        let pan = UIPanGestureRecognizer(target: context.coordinator, action: #selector(ScrubCoordinator.handlePan(_:)))
        pan.delegate = context.coordinator
        v.addGestureRecognizer(pan)

        let tap = UITapGestureRecognizer(target: context.coordinator, action: #selector(ScrubCoordinator.handleTap(_:)))
        v.addGestureRecognizer(tap)
        return v
    }

    func updateUIView(_ uiView: HorizontalMediaSwipeHostView, context: Context) {
        context.coordinator.gestureCoordinator = coordinator
        context.coordinator.onScrubFraction = onScrubFraction
        context.coordinator.onScrubEnded = onScrubEnded
    }

    @MainActor
    final class ScrubCoordinator: NSObject, UIGestureRecognizerDelegate {
        weak var gestureCoordinator: ChatGestureCoordinator?
        var onScrubFraction: (Double) -> Void
        var onScrubEnded: (Double) -> Void

        init(
            coordinator: ChatGestureCoordinator?,
            onScrubFraction: @escaping (Double) -> Void,
            onScrubEnded: @escaping (Double) -> Void
        ) {
            self.gestureCoordinator = coordinator
            self.onScrubFraction = onScrubFraction
            self.onScrubEnded = onScrubEnded
        }

        private func fraction(in view: UIView?, x: CGFloat) -> Double {
            guard let w = view?.bounds.width, w > 1 else { return 0 }
            return Double(min(1, max(0, x / w)))
        }

        @objc func handlePan(_ pan: UIPanGestureRecognizer) {
            let f = fraction(in: pan.view, x: pan.location(in: pan.view).x)
            switch pan.state {
            case .began:
                gestureCoordinator?.isMediaDragActive = true
                onScrubFraction(f)
            case .changed:
                onScrubFraction(f)
            case .ended, .cancelled, .failed:
                gestureCoordinator?.isMediaDragActive = false
                onScrubEnded(f)
            default:
                break
            }
        }

        @objc func handleTap(_ tap: UITapGestureRecognizer) {
            if tap.state == .ended {
                onScrubEnded(fraction(in: tap.view, x: tap.location(in: tap.view).x))
            }
        }

        func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            if let pan = gestureRecognizer as? UIPanGestureRecognizer {
                let v = pan.velocity(in: pan.view)
                return abs(v.x) > abs(v.y) * 1.25
            }
            return true
        }
    }
}

/// Native UIKit `UIScrollView` pinch-to-zoom + double-tap + vertical pull-to-dismiss host for fullscreen image lightbox.
/// When unzoomed (`zoomScale <= 1.02`), horizontal swipes pass cleanly to `TabView(.page)` without conflict.
/// When zoomed in, panning pans the image smoothly and notifies `onZoomChanged(true)` so parent paging locks.
struct LightboxZoomableScrollView: UIViewRepresentable {
    let image: UIImage
    var onZoomChanged: (Bool) -> Void
    var onSingleTap: () -> Void
    var onDismissDragChanged: (CGFloat) -> Void
    var onDismissDragEnded: (CGFloat, CGFloat) -> Void

    func makeCoordinator() -> ZoomCoordinator {
        ZoomCoordinator(
            onZoomChanged: onZoomChanged,
            onSingleTap: onSingleTap,
            onDismissDragChanged: onDismissDragChanged,
            onDismissDragEnded: onDismissDragEnded
        )
    }

    func makeUIView(context: Context) -> UIScrollView {
        let sv = UIScrollView()
        sv.delegate = context.coordinator
        sv.minimumZoomScale = 1.0
        sv.maximumZoomScale = 5.0
        sv.showsHorizontalScrollIndicator = false
        sv.showsVerticalScrollIndicator = false
        sv.bouncesZoom = true
        sv.contentInsetAdjustmentBehavior = .never
        sv.backgroundColor = .clear

        let imageView = UIImageView(image: image)
        imageView.contentMode = .scaleAspectFit
        imageView.isUserInteractionEnabled = true
        imageView.translatesAutoresizingMaskIntoConstraints = false
        sv.addSubview(imageView)

        NSLayoutConstraint.activate([
            imageView.leadingAnchor.constraint(equalTo: sv.contentLayoutGuide.leadingAnchor),
            imageView.trailingAnchor.constraint(equalTo: sv.contentLayoutGuide.trailingAnchor),
            imageView.topAnchor.constraint(equalTo: sv.contentLayoutGuide.topAnchor),
            imageView.bottomAnchor.constraint(equalTo: sv.contentLayoutGuide.bottomAnchor),
            imageView.widthAnchor.constraint(equalTo: sv.frameLayoutGuide.widthAnchor),
            imageView.heightAnchor.constraint(equalTo: sv.frameLayoutGuide.heightAnchor),
        ])

        context.coordinator.scrollView = sv
        context.coordinator.imageView = imageView

        let doubleTap = UITapGestureRecognizer(target: context.coordinator, action: #selector(ZoomCoordinator.handleDoubleTap(_:)))
        doubleTap.numberOfTapsRequired = 2
        sv.addGestureRecognizer(doubleTap)

        let singleTap = UITapGestureRecognizer(target: context.coordinator, action: #selector(ZoomCoordinator.handleSingleTap(_:)))
        singleTap.numberOfTapsRequired = 1
        singleTap.require(toFail: doubleTap)
        sv.addGestureRecognizer(singleTap)

        let dismissPan = UIPanGestureRecognizer(target: context.coordinator, action: #selector(ZoomCoordinator.handleDismissPan(_:)))
        dismissPan.delegate = context.coordinator
        sv.addGestureRecognizer(dismissPan)
        context.coordinator.dismissPan = dismissPan

        return sv
    }

    func updateUIView(_ uiView: UIScrollView, context: Context) {
        if context.coordinator.imageView?.image !== image {
            context.coordinator.imageView?.image = image
        }
        context.coordinator.onZoomChanged = onZoomChanged
        context.coordinator.onSingleTap = onSingleTap
        context.coordinator.onDismissDragChanged = onDismissDragChanged
        context.coordinator.onDismissDragEnded = onDismissDragEnded
    }

    @MainActor
    final class ZoomCoordinator: NSObject, UIScrollViewDelegate, UIGestureRecognizerDelegate {
        weak var scrollView: UIScrollView?
        weak var imageView: UIImageView?
        weak var dismissPan: UIPanGestureRecognizer?

        var onZoomChanged: (Bool) -> Void
        var onSingleTap: () -> Void
        var onDismissDragChanged: (CGFloat) -> Void
        var onDismissDragEnded: (CGFloat, CGFloat) -> Void

        init(
            onZoomChanged: @escaping (Bool) -> Void,
            onSingleTap: @escaping () -> Void,
            onDismissDragChanged: @escaping (CGFloat) -> Void,
            onDismissDragEnded: @escaping (CGFloat, CGFloat) -> Void
        ) {
            self.onZoomChanged = onZoomChanged
            self.onSingleTap = onSingleTap
            self.onDismissDragChanged = onDismissDragChanged
            self.onDismissDragEnded = onDismissDragEnded
        }

        func viewForZooming(in scrollView: UIScrollView) -> UIView? {
            imageView
        }

        func scrollViewDidZoom(_ scrollView: UIScrollView) {
            onZoomChanged(scrollView.zoomScale > 1.02)
        }

        @objc func handleDoubleTap(_ tap: UITapGestureRecognizer) {
            guard let sv = scrollView, let iv = imageView else { return }
            if sv.zoomScale > 1.05 {
                sv.setZoomScale(1.0, animated: true)
            } else {
                let pt = tap.location(in: iv)
                let targetScale: CGFloat = 2.5
                let w = sv.bounds.width / targetScale
                let h = sv.bounds.height / targetScale
                let rect = CGRect(x: pt.x - w / 2, y: pt.y - h / 2, width: w, height: h)
                sv.zoom(to: rect, animated: true)
            }
        }

        @objc func handleSingleTap(_ tap: UITapGestureRecognizer) {
            if tap.state == .ended {
                onSingleTap()
            }
        }

        @objc func handleDismissPan(_ pan: UIPanGestureRecognizer) {
            guard let sv = scrollView else { return }
            let ty = pan.translation(in: sv).y
            let vy = pan.velocity(in: sv).y
            switch pan.state {
            case .began, .changed:
                onDismissDragChanged(ty)
            case .ended, .cancelled, .failed:
                onDismissDragEnded(ty, vy)
            default:
                break
            }
        }

        func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            guard gestureRecognizer === dismissPan,
                  let pan = gestureRecognizer as? UIPanGestureRecognizer,
                  let sv = scrollView else { return true }
            guard sv.zoomScale <= 1.02 else { return false }
            let v = pan.velocity(in: sv)
            return abs(v.y) > abs(v.x) * 1.45
        }
    }
}

/// Native UIKit `UIScrollView` pinch-to-zoom + double-tap + vertical pull-to-dismiss host for fullscreen video playback.
/// Uses `AVPlayerLayer` directly inside the zoomed view so GPU compositing stays razor-sharp at 1x–5x zoom.
struct ZoomableVideoPlayerView: UIViewRepresentable {
    let player: AVPlayer
    var resetZoomNonce: Int = 0
    var onZoomScaleChanged: (CGFloat) -> Void
    var onSingleTap: () -> Void
    var onDismissDragChanged: (CGFloat) -> Void
    var onDismissDragEnded: (CGFloat, CGFloat) -> Void

    func makeCoordinator() -> VideoZoomCoordinator {
        VideoZoomCoordinator(
            onZoomScaleChanged: onZoomScaleChanged,
            onSingleTap: onSingleTap,
            onDismissDragChanged: onDismissDragChanged,
            onDismissDragEnded: onDismissDragEnded
        )
    }

    func makeUIView(context: Context) -> UIScrollView {
        let sv = UIScrollView()
        sv.delegate = context.coordinator
        sv.minimumZoomScale = 1.0
        sv.maximumZoomScale = 5.0
        sv.showsHorizontalScrollIndicator = false
        sv.showsVerticalScrollIndicator = false
        sv.bouncesZoom = true
        sv.contentInsetAdjustmentBehavior = .never
        sv.backgroundColor = .clear

        let playerView = PlayerContainerView()
        playerView.backgroundColor = .clear
        playerView.isUserInteractionEnabled = true
        playerView.playerLayer.videoGravity = .resizeAspect
        playerView.playerLayer.player = player
        playerView.translatesAutoresizingMaskIntoConstraints = false
        sv.addSubview(playerView)

        NSLayoutConstraint.activate([
            playerView.leadingAnchor.constraint(equalTo: sv.contentLayoutGuide.leadingAnchor),
            playerView.trailingAnchor.constraint(equalTo: sv.contentLayoutGuide.trailingAnchor),
            playerView.topAnchor.constraint(equalTo: sv.contentLayoutGuide.topAnchor),
            playerView.bottomAnchor.constraint(equalTo: sv.contentLayoutGuide.bottomAnchor),
            playerView.widthAnchor.constraint(equalTo: sv.frameLayoutGuide.widthAnchor),
            playerView.heightAnchor.constraint(equalTo: sv.frameLayoutGuide.heightAnchor),
        ])

        context.coordinator.scrollView = sv
        context.coordinator.playerView = playerView
        context.coordinator.lastResetNonce = resetZoomNonce

        let doubleTap = UITapGestureRecognizer(target: context.coordinator, action: #selector(VideoZoomCoordinator.handleDoubleTap(_:)))
        doubleTap.numberOfTapsRequired = 2
        sv.addGestureRecognizer(doubleTap)

        let singleTap = UITapGestureRecognizer(target: context.coordinator, action: #selector(VideoZoomCoordinator.handleSingleTap(_:)))
        singleTap.numberOfTapsRequired = 1
        singleTap.require(toFail: doubleTap)
        sv.addGestureRecognizer(singleTap)

        let dismissPan = UIPanGestureRecognizer(target: context.coordinator, action: #selector(VideoZoomCoordinator.handleDismissPan(_:)))
        dismissPan.delegate = context.coordinator
        sv.addGestureRecognizer(dismissPan)
        context.coordinator.dismissPan = dismissPan

        return sv
    }

    func updateUIView(_ uiView: UIScrollView, context: Context) {
        if let pv = context.coordinator.playerView, pv.playerLayer.player !== player {
            pv.playerLayer.player = player
        }
        context.coordinator.onZoomScaleChanged = onZoomScaleChanged
        context.coordinator.onSingleTap = onSingleTap
        context.coordinator.onDismissDragChanged = onDismissDragChanged
        context.coordinator.onDismissDragEnded = onDismissDragEnded
        if context.coordinator.lastResetNonce != resetZoomNonce {
            context.coordinator.lastResetNonce = resetZoomNonce
            uiView.setZoomScale(1.0, animated: true)
        }
    }

    final class PlayerContainerView: UIView {
        override static var layerClass: AnyClass { AVPlayerLayer.self }
        var playerLayer: AVPlayerLayer { layer as! AVPlayerLayer }
    }

    @MainActor
    final class VideoZoomCoordinator: NSObject, UIScrollViewDelegate, UIGestureRecognizerDelegate {
        weak var scrollView: UIScrollView?
        weak var playerView: PlayerContainerView?
        weak var dismissPan: UIPanGestureRecognizer?
        var lastResetNonce: Int = 0

        var onZoomScaleChanged: (CGFloat) -> Void
        var onSingleTap: () -> Void
        var onDismissDragChanged: (CGFloat) -> Void
        var onDismissDragEnded: (CGFloat, CGFloat) -> Void

        init(
            onZoomScaleChanged: @escaping (CGFloat) -> Void,
            onSingleTap: @escaping () -> Void,
            onDismissDragChanged: @escaping (CGFloat) -> Void,
            onDismissDragEnded: @escaping (CGFloat, CGFloat) -> Void
        ) {
            self.onZoomScaleChanged = onZoomScaleChanged
            self.onSingleTap = onSingleTap
            self.onDismissDragChanged = onDismissDragChanged
            self.onDismissDragEnded = onDismissDragEnded
        }

        func viewForZooming(in scrollView: UIScrollView) -> UIView? {
            playerView
        }

        func scrollViewDidZoom(_ scrollView: UIScrollView) {
            onZoomScaleChanged(scrollView.zoomScale)
        }

        @objc func handleDoubleTap(_ tap: UITapGestureRecognizer) {
            guard let sv = scrollView, let pv = playerView else { return }
            if sv.zoomScale > 1.05 {
                sv.setZoomScale(1.0, animated: true)
            } else {
                let pt = tap.location(in: pv)
                let targetScale: CGFloat = 2.5
                let w = sv.bounds.width / targetScale
                let h = sv.bounds.height / targetScale
                let rect = CGRect(x: pt.x - w / 2, y: pt.y - h / 2, width: w, height: h)
                sv.zoom(to: rect, animated: true)
            }
        }

        @objc func handleSingleTap(_ tap: UITapGestureRecognizer) {
            if tap.state == .ended {
                onSingleTap()
            }
        }

        @objc func handleDismissPan(_ pan: UIPanGestureRecognizer) {
            guard let sv = scrollView else { return }
            let ty = pan.translation(in: sv).y
            let vy = pan.velocity(in: sv).y
            switch pan.state {
            case .began, .changed:
                onDismissDragChanged(ty)
            case .ended, .cancelled, .failed:
                onDismissDragEnded(ty, vy)
            default:
                break
            }
        }

        func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            guard gestureRecognizer === dismissPan,
                  let pan = gestureRecognizer as? UIPanGestureRecognizer,
                  let sv = scrollView else { return true }
            guard sv.zoomScale <= 1.02 else { return false }
            let v = pan.velocity(in: sv)
            return abs(v.y) > abs(v.x) * 1.35
        }
    }
}
