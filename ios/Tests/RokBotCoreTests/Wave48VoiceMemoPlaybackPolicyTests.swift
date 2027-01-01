import Testing
@testable import RokBotCore

@Suite("Wave 48: VoiceMemoPlaybackPolicy")
struct Wave48VoiceMemoPlaybackPolicyTests {

    @Test("Preserves waiting-for-synthesis state when ensurePlayerLoaded returns nil while waiting on the same memo")
    func skipsDeactivateWhenWaitingForSameMemo() {
        #expect(
            VoiceMemoPlaybackPolicy.shouldDeactivateAfterLoadFailure(
                memoId: "memo-2",
                waitingForSynthesisMemoId: "memo-2"
            ) == false
        )
    }

    @Test("Deactivates memo when load fails without entering waiting-for-synthesis state")
    func deactivatesWhenNotWaitingOrDifferentMemo() {
        #expect(
            VoiceMemoPlaybackPolicy.shouldDeactivateAfterLoadFailure(
                memoId: "memo-2",
                waitingForSynthesisMemoId: nil
            ) == true
        )
        #expect(
            VoiceMemoPlaybackPolicy.shouldDeactivateAfterLoadFailure(
                memoId: "memo-2",
                waitingForSynthesisMemoId: "memo-1"
            ) == true
        )
    }
}
