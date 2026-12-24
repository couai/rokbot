import Foundation
import Testing
@testable import RokBotCore

@Suite("Phase B v0.1.12 Cleanroom Parity Contracts")
struct PhaseBParityTests {
    @Test("RokBotHaptics.detent fires .detent preset when enabled and respects hapticsEnabled gate")
    @MainActor
    func detentHapticGating() {
        let suiteName = "rokbot.test.detent.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        let previousDefaults = RokBotHaptics.defaults
        RokBotHaptics.defaults = defaults
        defer {
            RokBotHaptics.defaults = previousDefaults
            RokBotHaptics.resetDiagnostics()
            defaults.removePersistentDomain(forName: suiteName)
        }

        RokBotHaptics.resetDiagnostics()
        RokBotHaptics.isEnabled = true
        RokBotHaptics.detent()
        #expect(RokBotHaptics.lastTriggeredPreset == .detent)
        #expect(RokBotHaptics.triggerCount == 1)

        RokBotHaptics.isEnabled = false
        RokBotHaptics.detent()
        #expect(RokBotHaptics.triggerCount == 1)
    }

    @Test("RokBotSwipeCurve follows [0.4, 0.86, 1.0] scale curve and armed pop")
    func swipeIconScaleCurve() {
        #expect(abs(RokBotSwipeCurve.iconScale(progress: 0.0) - 0.4) < 0.0001)
        #expect(abs(RokBotSwipeCurve.iconScale(progress: 0.5) - 0.86) < 0.0001)
        #expect(abs(RokBotSwipeCurve.iconScale(progress: 1.0) - 1.0) < 0.0001)
        #expect(abs(RokBotSwipeCurve.iconScale(progress: 1.0, armed: true) - 1.12) < 0.0001)
    }

    @Test("RokBotSwitchMath tracks drag fraction 0...1, 0.5 midpoint detent crossing, and spring snap target")
    func switchDragAndSnapMath() {
        #expect(RokBotSwitchMath.dragFraction(isInitiallyOn: false, translationX: 0) == 0.0)
        #expect(RokBotSwitchMath.dragFraction(isInitiallyOn: false, translationX: 11) == 0.5)
        #expect(RokBotSwitchMath.dragFraction(isInitiallyOn: false, translationX: 40) == 1.0)
        #expect(RokBotSwitchMath.dragFraction(isInitiallyOn: true, translationX: -11) == 0.5)
        #expect(RokBotSwitchMath.dragFraction(isInitiallyOn: true, translationX: -40) == 0.0)

        #expect(RokBotSwitchMath.crossedMidpoint(previousIsOn: false, fraction: 0.49) == nil)
        #expect(RokBotSwitchMath.crossedMidpoint(previousIsOn: false, fraction: 0.50) == true)
        #expect(RokBotSwitchMath.crossedMidpoint(previousIsOn: true, fraction: 0.49) == false)

        // Tap toggles state
        #expect(RokBotSwitchMath.resolvedTargetState(
            isInitiallyOn: false,
            dragFraction: 0.05,
            translationX: 1,
            predictedEndTranslationX: 1
        ) == true)

        // Drag past midpoint snaps ON
        #expect(RokBotSwitchMath.resolvedTargetState(
            isInitiallyOn: false,
            dragFraction: 0.65,
            translationX: 14,
            predictedEndTranslationX: 14
        ) == true)

        // Quick flick past midpoint snaps ON even from low current fraction
        #expect(RokBotSwitchMath.resolvedTargetState(
            isInitiallyOn: false,
            dragFraction: 0.25,
            translationX: 5.5,
            predictedEndTranslationX: 25
        ) == true)
    }

    @Test("RokBotAvatarCollapseMath syncs GPU scale collapse restSize -> 64pt for any keyboard height")
    func avatarCollapseMath() {
        #expect(RokBotAvatarCollapseMath.keyboardProgress(forKeyboardHeight: 0) == 0.0)
        #expect(RokBotAvatarCollapseMath.keyboardProgress(forKeyboardHeight: 55) == 1.0)
        #expect(RokBotAvatarCollapseMath.keyboardProgress(forKeyboardHeight: 336) == 1.0)

        #expect(abs(RokBotAvatarCollapseMath.scaleFactor(restSize: 168, collapsedSize: 64, progress: 0) - 1.0) < 0.0001)
        #expect(abs(RokBotAvatarCollapseMath.scaleFactor(restSize: 168, collapsedSize: 64, progress: 1) - (64.0 / 168.0)) < 0.0001)
        #expect(abs(RokBotAvatarCollapseMath.containerHeight(restSize: 168, collapsedSize: 64, progress: 1) - 64.0) < 0.0001)

        #expect(abs(RokBotAvatarCollapseMath.scaleFactor(restSize: 96, collapsedSize: 64, progress: 1) - (64.0 / 96.0)) < 0.0001)
        #expect(abs(RokBotAvatarCollapseMath.containerHeight(restSize: 96, collapsedSize: 64, progress: 1) - 64.0) < 0.0001)
    }

    @Test("HomeViewModel.hideAgent hides bot from visible lists while preserving it for Hidden Bots restoration")
    @MainActor
    func hideAgentPreservesHiddenRecord() async throws {
        let transport = MockTransport { req in
            if req.url?.path == "/api/setAgentHiddenFromSidebar" {
                return (200, [:], Data(#"{"ok":true}"#.utf8))
            }
            return (200, [:], Data("{}".utf8))
        }
        let client = RokBotHTTPClient(
            baseURL: URL(string: "http://127.0.0.1:18990"),
            token: String(repeating: "h", count: 32),
            transport: transport
        )
        let store = try PersistenceStore(databaseURL: nil)
        let suiteName = "rokbot.test.hide.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let vm = HomeViewModel(http: client, store: store, userDefaults: defaults)
        await vm.configure(hostId: "host-hide")
        await vm.applyFreshData(
            agents: [
                AgentSummary(id: "main", name: "Main"),
                AgentSummary(id: "helper-1", name: "Helper"),
            ],
            settings: HostSettings()
        )
        #expect(vm.flatAgents.map(\.id).contains("helper-1"))

        try await vm.hideAgent("helper-1")
        #expect(!vm.flatAgents.map(\.id).contains("helper-1"))
        #expect(vm.agents.first(where: { $0.id == "helper-1" })?.isHiddenFromSidebar == true)
    }
}
