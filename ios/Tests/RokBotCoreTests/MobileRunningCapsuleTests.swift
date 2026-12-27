import Foundation
import Testing
@testable import RokBotCore

@Suite("Mobile Running Grouping & Task Capsule")
struct MobileRunningCapsuleTests {
    @Test("AgentActiveProgress decodes workersPreview and classifies background-worker Bot as running")
    func decodesWorkersPreviewAndClassifiesRunning() {
        let json: JSONValue = [
            "id": "487ddb8b-a062-4bc0-b9b6-814f301db95f",
            "name": "rokbot",
            "isRunning": false,
            "isComposingMessage": false,
            "activeProgress": [
                "title": "在 MacBook Pro 上统计代码量",
                "summary": "在 MacBook Pro 上统计代码量",
                "currentStep": "连接远程主机",
                "phase": "working",
                "kind": "workers",
                "lane": "worker",
                "workerModel": "auto/deepseek-v4.1-flash",
                "done": 44,
                "total": 44,
                "open": 0,
                "blocked": 0,
                "runningWorkers": 1,
                "workersPreview": [
                    [
                        "id": "sub-66bb5771-0",
                        "title": "统计 MBP 代码量",
                        "activity": "连接远程主机",
                        "model": "auto/deepseek-v4.1-flash",
                        "steps": 7,
                        "startedAtMs": 1_798_410_920_783,
                        "kind": "subagent"
                    ]
                ]
            ]
        ]

        let agent = AgentSummary(json: json)!
        #expect(agent.isRunning == false)
        #expect(agent.activeProgress?.runningWorkers == 1)
        #expect(agent.activeProgress?.workersPreview.count == 1)
        #expect(agent.activeProgress?.workersPreview.first?.activity == "连接远程主机")
        #expect(agent.activeProgress?.workersPreview.first?.steps == 7)
        #expect(agent.hasActiveBackgroundWork == true)
        #expect(HomeArrangement.groupFor(agent) == .running)
    }

    @Test("Pending action still overrides background worker running classification")
    func pendingOverridesBackgroundWorkerRunning() {
        var agent = AgentSummary(id: "rokbot", name: "rokbot")
        agent.activeProgress = AgentActiveProgress(
            currentStep: "连接远程主机",
            phase: "working",
            kind: "workers",
            lane: "worker",
            runningWorkers: 1
        )
        #expect(HomeArrangement.groupFor(agent) == .running)

        agent.pendingAction = PendingAction(kind: .approval, since: 1_000, entryId: "e1")
        #expect(HomeArrangement.groupFor(agent) == .pending)
    }

    @Test("HomeViewModel.updateAgentActiveProgress transitions agent between read and running")
    @MainActor
    func homeViewModelUpdatesActiveProgressInPlace() throws {
        let http = RokBotHTTPClient()
        let store = try PersistenceStore()
        let vm = HomeViewModel(http: http, store: store)
        let idle = AgentSummary(id: "b1", name: "Bot 1")
        vm.replaceRoster([idle])
        #expect(HomeArrangement.groupFor(vm.agent(for: "b1")!) == .read)

        let workerProg = AgentActiveProgress(
            currentStep: "连接远程主机",
            phase: "working",
            kind: "workers",
            lane: "worker",
            workersPreview: [
                AgentActiveProgressWorkerPreview(id: "sub-1", activity: "连接远程主机", steps: 3)
            ]
        )
        vm.updateAgentActiveProgress(agentId: "b1", progress: workerProg)
        #expect(vm.agent(for: "b1")?.hasActiveBackgroundWork == true)
        #expect(HomeArrangement.groupFor(vm.agent(for: "b1")!) == .running)

        vm.updateAgentActiveProgress(agentId: "b1", progress: nil)
        #expect(vm.agent(for: "b1")?.hasActiveBackgroundWork == false)
        #expect(HomeArrangement.groupFor(vm.agent(for: "b1")!) == .read)
    }

    @Test("ChatViewModel.syncActiveProgressFromAgent updates activeBackgroundTasks")
    @MainActor
    func chatViewModelSyncsBackgroundTasks() {
        let session = AppSessionViewModel()
        let chat = ChatViewModel(agentId: "b1", session: session)
        #expect(chat.activeBackgroundTasks == 0)

        chat.syncActiveProgressFromAgent(
            AgentActiveProgress(
                currentStep: "连接远程主机",
                phase: "working",
                kind: "workers",
                lane: "worker",
                done: 44,
                total: 44,
                runningWorkers: 1
            )
        )
        #expect(chat.activeBackgroundTasks >= 1)

        chat.syncActiveProgressFromAgent(nil)
        #expect(chat.activeBackgroundTasks == 0)
    }

    @Test("SessionProjection decodes projection envelope with plan, goal, subagents, jobs, and workingState")
    func decodesSessionProjectionEnvelope() {
        let json: JSONValue = [
            "ok": true,
            "projection": [
                "version": 1,
                "agentId": "rokbot",
                "status": ["isRunning": false],
                "plan": ["status": "awaiting_approval", "title": "Fix UX"],
                "goal": ["status": "active", "objective": "Ship 0.3.1", "roundsCompleted": 2, "maxRounds": 5],
                "workingState": [
                    "touchedFiles": ["a.swift", "b.kt"],
                    "verifications": [["passed": true]]
                ],
                "activeSubagents": [
                    ["id": "sub-1", "prompt": "Count LOC", "status": "running", "stepsCompleted": 4]
                ],
                "backgroundJobs": [
                    ["jobId": "job-1", "command": "swift test", "status": "running"]
                ]
            ]
        ]
        let proj = SessionProjection(json: json)
        #expect(proj != nil)
        #expect(proj?.agentId == "rokbot")
        #expect(proj?.plan?.status == "awaiting_approval")
        #expect(proj?.goal?.roundsCompleted == 2)
        #expect(proj?.touchedFilesCount == 2)
        #expect(proj?.lastVerificationPassed == true)
        #expect(proj?.activeSubagents.count == 1)
        #expect(proj?.backgroundJobs.first?.jobId == "job-1")
    }

    @Test("RokBotDeepLink parses relative /plugins/agy-remote/c/<id> routes")
    func parsesRelativePluginDeepLink() {
        let url = URL(string: "/plugins/agy-remote/c/94e2d042-6c1a-43b6-89ac-b7a47e7764d1?machine=mbp")!
        let parsed = RokBotDeepLink.parse(url)
        #expect(
            parsed == .plugin(
                pluginId: "agy-remote",
                conversationId: "94e2d042-6c1a-43b6-89ac-b7a47e7764d1",
                machineId: "mbp",
                tabId: nil
            )
        )
    }
}
