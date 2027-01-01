import Foundation

public enum VoiceMemoLoadOutcome: Equatable, Sendable {
    case loaded
    case waitingForSynthesis
    case failed
    case cancelled
}

/// Pure policy decisions for `VoiceMemoPlaybackCoordinator` so playback state transitions
/// can be unit-tested in `RokBotCoreTests` alongside `App`-layer `ThemeComponents`.
public enum VoiceMemoPlaybackPolicy {
    /// Returns `true` when `startPlayback(for:)` should call `deactivate(id:)` after
    /// `ensurePlayerLoaded(for:)` returns `nil`. When the load path entered the
    /// waiting-for-synthesis state for `memoId`, deactivation must be skipped so
    /// `waitingForSynthesisMemoId` and `activeMemoId` remain intact until synthesis finishes.
    public static func shouldDeactivateAfterLoadFailure(
        memoId: String,
        waitingForSynthesisMemoId: String?
    ) -> Bool {
        waitingForSynthesisMemoId != memoId
    }

    /// Evaluates whether a load outcome should deactivate `memoId`.
    /// `.failed` always deactivates so failed loads never remain spinning alongside `loadError`.
    public static func shouldDeactivateAfterLoadOutcome(
        _ outcome: VoiceMemoLoadOutcome,
        memoId: String,
        waitingForSynthesisMemoId: String?
    ) -> Bool {
        switch outcome {
        case .loaded, .waitingForSynthesis:
            return false
        case .failed:
            return true
        case .cancelled:
            return waitingForSynthesisMemoId != memoId
        }
    }

    /// Keeps `autoAdvanceToggleRow` visible on the last interacted memo even while paused.
    public static func shouldShowAutoAdvanceRow(
        memoId: String,
        isPlayingHere: Bool,
        activeMemoId: String?,
        lastInteractedMemoId: String?
    ) -> Bool {
        isPlayingHere || activeMemoId == memoId || lastInteractedMemoId == memoId
    }

    /// Computes a stable memo identifier preferring `entryId`, then attachment id/path/dataUrl, then `fallback`.
    public static func makeMemoId(
        agentId: String,
        entryId: String?,
        attachmentId: String?,
        attachmentPath: String?,
        dataUrl: String?,
        fallback: String
    ) -> String {
        if let eid = entryId?.trimmingCharacters(in: .whitespacesAndNewlines), !eid.isEmpty {
            return "\(agentId):\(eid)"
        }
        let suffix = [attachmentId, attachmentPath, dataUrl]
            .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .first(where: { !$0.isEmpty }) ?? fallback
        return "\(agentId):\(suffix)"
    }
}
