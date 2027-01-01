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

    @Test("ActivityPopoverSnapshot drops done subagents, terminal plans, and stale verifications while preserving ACP workers")
    func filtersStaleActivityPopoverData() {
        let nowMs: Double = 2_000_000_000
        let ap = AgentActiveProgress(
            runningWorkers: 2,
            workersPreview: [
                AgentActiveProgressWorkerPreview(
                    id: "acp-1",
                    title: "Codex refactor",
                    activity: "Editing files",
                    model: "codex-mini",
                    steps: 4,
                    startedAtMs: nowMs - 15_000,
                    kind: "acp"
                )
            ]
        )
        let proj = SessionProjection(
            agentId: "bot-1",
            plan: SessionProjectionPlan(status: "approved", title: "Old plan"),
            goal: nil,
            touchedFilesCount: 2,
            lastVerificationPassed: true,
            lastVerificationAtMs: nowMs - 45 * 60 * 1000,
            activeSubagents: [
                SessionProjectionSubagent(id: "old-done", prompt: "Old done", status: "done", startedAtMs: nowMs - 300_000),
                SessionProjectionSubagent(id: "old-failed", prompt: "Old failed", status: "failed", startedAtMs: nowMs - 200_000),
                SessionProjectionSubagent(id: "live-sub", title: "Fresh audit", prompt: "Fresh prompt", status: "running", startedAtMs: nowMs - 10_000)
            ],
            backgroundJobs: [
                SessionProjectionBackgroundJob(jobId: "j-done", command: "echo done", status: "completed"),
                SessionProjectionBackgroundJob(jobId: "j-live", command: "swift test", status: "running", startedAtMs: nowMs - 8_000)
            ]
        )
        let resolved = ActivityPopoverSnapshot.resolve(activeProgress: ap, projection: proj, isRunning: false, nowMs: nowMs)
        #expect(resolved.workers.map(\.id) == ["live-sub", "acp-1"])
        #expect(resolved.workers[0].title == "Fresh audit")
        #expect(resolved.workers[1].kind == "acp")
        #expect(resolved.jobs.map(\.jobId) == ["j-live"])
        #expect(resolved.hasPlan == false)
        #expect(resolved.freshVerificationPassed == nil)

        let predatingProj = SessionProjection(
            agentId: "bot-1",
            plan: SessionProjectionPlan(status: "awaiting_approval", title: "New plan"),
            lastVerificationPassed: true,
            lastVerificationAtMs: nowMs - 120_000,
            activeSubagents: proj.activeSubagents,
            backgroundJobs: proj.backgroundJobs
        )
        let predating = ActivityPopoverSnapshot.resolve(activeProgress: ap, projection: predatingProj, isRunning: false, nowMs: nowMs)
        #expect(predating.hasPlan == true)
        #expect(predating.needsAttention == true)
        #expect(predating.freshVerificationPassed == nil)

        let freshProj = SessionProjection(
            agentId: "bot-1",
            lastVerificationPassed: true,
            lastVerificationAtMs: nowMs - 5_000,
            activeSubagents: proj.activeSubagents,
            backgroundJobs: proj.backgroundJobs
        )
        #expect(ActivityPopoverSnapshot.resolve(activeProgress: ap, projection: freshProj, isRunning: false, nowMs: nowMs).freshVerificationPassed == true)

        let untimestampedProj = SessionProjection(
            agentId: "bot-1",
            lastVerificationPassed: true,
            lastVerificationAtMs: nil,
            activeSubagents: proj.activeSubagents,
            backgroundJobs: proj.backgroundJobs
        )
        #expect(ActivityPopoverSnapshot.resolve(activeProgress: ap, projection: untimestampedProj, isRunning: false, nowMs: nowMs).freshVerificationPassed == true)

        #expect(ActivityPopoverSnapshot.formatCompactElapsed(seconds: 12) == "12s")
        #expect(ActivityPopoverSnapshot.formatCompactElapsed(seconds: 64) == "1m 04s")
        #expect(ActivityPopoverSnapshot.formatCompactElapsed(seconds: 120) == "2m")
        #expect(ActivityPopoverSnapshot.formatCompactElapsed(seconds: 3720) == "1h 02m")
    }

    @Test("TaskDescriptionFormatter never displays raw ssh or shell commands verbatim")
    func humanizesRawShellCommandsAndTruncatesLongText() {
        let rawSsh = "ssh -o ConnectTimeout=8 mbp 'cd ~/workspace/rokbot && ...'"
        let zhSsh = TaskDescriptionFormatter.humanizeTaskStep(rawSsh, isChinese: true)
        let enSsh = TaskDescriptionFormatter.humanizeTaskStep(rawSsh, isChinese: false)
        #expect(zhSsh == "正在远程主机执行命令（MBP）")
        #expect(enSsh == "Running remote command (MBP)")
        #expect(zhSsh != rawSsh)
        #expect(zhSsh?.contains("ConnectTimeout") == false)
        #expect(zhSsh?.contains("~/workspace") == false)

        let semantic = TaskDescriptionFormatter.resolveSemanticActivityLabel(toolName: "box_exec", rawStep: rawSsh, isChinese: true)
        #expect(semantic == "正在远程主机执行命令（MBP）")

        let waiting = TaskDescriptionFormatter.humanizeLiveStepDetail(rawSsh, toolName: "box_exec", stepTitle: zhSsh, isChinese: true)
        #expect(waiting == "等待远程主机 MBP 返回")

        for cmd in [
            "cd ~/workspace/rokbot && ls -la",
            "git status --short",
            "pnpm test --run",
            "npm run build",
            "bash -lc 'cat ~/.ssh/config | grep Host'"
        ] {
            let out = TaskDescriptionFormatter.humanizeTaskStep(cmd, isChinese: true)
            #expect(out != nil && out != cmd)
        }

        let longText = "这是一段非常非常长的自定义任务步骤描述文本用来验证超过四十个字符之后会被正确截断成省略号"
        let truncated = TaskDescriptionFormatter.humanizeTaskStep(longText, isChinese: true)
        #expect(truncated != nil && truncated!.hasSuffix("…") && truncated!.count <= 41)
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
