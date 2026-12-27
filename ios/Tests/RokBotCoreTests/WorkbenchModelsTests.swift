import Foundation
@testable import RokBotCore
import XCTest

final class WorkbenchModelsTests: XCTestCase {
    func testNormalizedWorkbenchTabsFiltersDisabledAndSortsByOrder() throws {
        let raw = """
        {
          "ok": true,
          "plugins": [
            { "id": "agy-remote", "enabled": true },
            { "id": "coding-agents", "enabled": false }
          ],
          "workbenchTabs": [
            {
              "id": "coding-workbench",
              "pluginId": "coding-workbench",
              "title": { "zh": "编码工作台", "en": "Coding Workbench" },
              "renderMode": "native-component",
              "componentId": "coding-workbench",
              "order": 20
            },
            {
              "id": "agy-lan-ports",
              "pluginId": "agy-remote",
              "title": { "zh": "本地端口", "en": "Local Ports" },
              "renderMode": "ports-grid",
              "order": 30
            },
            {
              "id": "agy-remote",
              "pluginId": "agy-remote",
              "title": { "zh": "Antigravity 远程", "en": "Antigravity Remote" },
              "renderMode": "iframe",
              "entryUrl": "/plugins/agy-remote/",
              "order": 10
            }
          ]
        }
        """
        let json = try JSONValue.decode(Data(raw.utf8))
        let payload = PluginRuntimePayload(json: json)
        let tabs = payload.normalizedWorkbenchTabs
        XCTAssertEqual(tabs.map(\.id), ["agy-remote", "agy-lan-ports"])
        XCTAssertEqual(tabs[0].resolvedBasePath, "/plugins/agy-remote/")
    }

    func testNormalizedWorkbenchTabsLegacySynthesisOnlyForEnabled() throws {
        let rawEnabled = """
        {
          "ok": true,
          "plugins": [
            { "id": "coding-agents", "enabled": true },
            { "id": "agy-remote", "enabled": false }
          ]
        }
        """
        let enabledPayload = PluginRuntimePayload(json: try JSONValue.decode(Data(rawEnabled.utf8)))
        XCTAssertEqual(enabledPayload.normalizedWorkbenchTabs.map(\.id), ["coding-workbench"])

        let rawBoth = """
        {
          "ok": true,
          "plugins": [
            { "id": "agy-remote", "enabled": true },
            { "id": "coding-workbench", "enabled": true }
          ]
        }
        """
        let bothPayload = PluginRuntimePayload(json: try JSONValue.decode(Data(rawBoth.utf8)))
        XCTAssertEqual(bothPayload.normalizedWorkbenchTabs.map(\.id), ["agy-remote", "coding-workbench", "agy-lan-ports"])

        let rawNone = """
        { "ok": true, "plugins": [] }
        """
        let emptyPayload = PluginRuntimePayload(json: try JSONValue.decode(Data(rawNone.utf8)))
        XCTAssertTrue(emptyPayload.normalizedWorkbenchTabs.isEmpty)
    }

    func testWorkbenchSnapshotAndEventDecoding() throws {
        let snapRaw = """
        {
          "ok": true,
          "machineId": "mac-1",
          "engines": [
            { "id": "codex", "name": "Codex", "available": true, "models": [{ "id": "gpt-6.3", "name": "GPT 6.3", "isDefault": true }] }
          ],
          "projects": [
            { "id": "p1", "name": "rokbot", "path": "/Users/dev/rokbot", "isGitRepo": true, "branch": "main", "addedAt": 100 }
          ],
          "threads": [
            {
              "id": "t1",
              "projectId": "p1",
              "title": "Fix bug",
              "cwd": "/Users/dev/rokbot",
              "engine": "codex",
              "permissionMode": "acceptEdits",
              "status": "awaiting_approval",
              "items": [{ "id": "i1", "kind": "approval", "title": "Run cmd", "text": "npm test", "approvalId": "a1", "status": "pending", "createdAt": 200 }],
              "pendingApprovals": [{ "id": "a1", "threadId": "t1", "kind": "command", "title": "Run cmd", "detail": "npm test", "createdAt": 200 }],
              "createdAt": 150,
              "updatedAt": 200
            }
          ]
        }
        """
        let snap = WorkbenchSnapshot(json: try JSONValue.decode(Data(snapRaw.utf8)))
        XCTAssertEqual(snap.machineId, "mac-1")
        XCTAssertEqual(snap.engines.first?.models.first?.id, "gpt-6.3")
        XCTAssertEqual(snap.projects.first?.branch, "main")
        XCTAssertEqual(snap.threads.first?.pendingApprovals.first?.id, "a1")

        let evRaw = """
        { "type": "item_delta", "threadId": "t1", "itemId": "asst-1", "delta": "hello " }
        """
        let ev = try XCTUnwrap(WorkbenchEvent(json: try JSONValue.decode(Data(evRaw.utf8))))
        XCTAssertEqual(ev.type, "item_delta")
        XCTAssertEqual(ev.delta, "hello ")
    }
}
