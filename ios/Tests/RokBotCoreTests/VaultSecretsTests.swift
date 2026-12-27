import Foundation
import Testing
@testable import RokBotCore

@Suite("Vault Secrets API, Deep Link & Search Tests")
struct VaultSecretsTests {
    @Test("VaultSecretItem parses global and agent secrets with nullable envVarName")
    func parsesVaultSecretItem() {
        let globalJson: JSONValue = [
            "id": "sec-1",
            "name": "GH_TOKEN",
            "scope": "global",
            "agentId": .null,
            "envVarName": "GITHUB_TOKEN",
            "description": "Personal token",
            "hasValue": true,
            "maskedPreview": "ghp_***",
            "createdAtMs": 100,
            "updatedAtMs": 200,
        ]
        let g = VaultSecretItem(json: globalJson)
        #expect(g?.id == "sec-1")
        #expect(g?.name == "GH_TOKEN")
        #expect(g?.scope == .global)
        #expect(g?.agentId == nil)
        #expect(g?.envVarName == "GITHUB_TOKEN")
        #expect(g?.description == "Personal token")
        #expect(g?.maskedPreview == "ghp_***")

        let agentJson: JSONValue = [
            "id": "sec-2",
            "name": "BOT_KEY",
            "scope": "agent",
            "agentId": "bot-1",
            "envVarName": .null,
        ]
        let a = VaultSecretItem(json: agentJson)
        #expect(a?.scope == .agent)
        #expect(a?.agentId == "bot-1")
        #expect(a?.envVarName == nil)
        #expect(a?.hasValue == true)
    }

    @Test("RokBotHTTPClient supports Vault CRUD and repeatable PATCH edits")
    func vaultCrudAndRepeatableEdit() async throws {
        let transport = MockTransport { req in
            let method = req.httpMethod ?? "GET"
            let path = req.url?.path ?? ""
            if method == "GET", path == "/local/secrets" {
                let data = Data(#"{"ok":true,"secrets":[{"id":"sec-1","name":"GH_TOKEN","scope":"agent","agentId":"bot-1","envVarName":"GITHUB_TOKEN","description":"","hasValue":true,"createdAtMs":1,"updatedAtMs":1}]}"#.utf8)
                return (200, [:], data)
            }
            if method == "POST", path == "/local/secrets" {
                let data = Data(#"{"ok":true,"secret":{"id":"sec-1","name":"GH_TOKEN","scope":"agent","agentId":"bot-1","envVarName":"GITHUB_TOKEN","description":"d1","hasValue":true,"createdAtMs":1,"updatedAtMs":1}}"#.utf8)
                return (201, [:], data)
            }
            if method == "POST", path == "/local/secrets/sec-1/reveal" {
                let data = Data(#"{"ok":true,"secret":{"id":"sec-1","name":"GH_TOKEN","scope":"agent","agentId":"bot-1","hasValue":true,"createdAtMs":1,"updatedAtMs":1},"value":"ghp_secret123"}"#.utf8)
                return (200, [:], data)
            }
            if method == "PATCH", path == "/local/secrets/sec-1" {
                let data = Data(#"{"ok":true,"secret":{"id":"sec-1","name":"GH_V2","scope":"global","agentId":null,"envVarName":"NEW_ENV","description":"Note","hasValue":true,"createdAtMs":1,"updatedAtMs":2}}"#.utf8)
                return (200, [:], data)
            }
            if method == "DELETE", path == "/local/secrets/sec-1" {
                return (200, [:], Data(#"{"ok":true,"id":"sec-1"}"#.utf8))
            }
            return (404, [:], Data("{}".utf8))
        }
        let client = RokBotHTTPClient(
            baseURL: URL(string: "http://127.0.0.1:18990"),
            token: "tok-vault",
            transport: transport
        )

        let listed = try await client.listVaultSecrets(scope: .agent, agentId: "bot-1")
        #expect(listed.count == 1)
        #expect(transport.recordedRequests.last?.url?.query?.contains("scope=agent") == true)
        #expect(transport.recordedRequests.last?.url?.query?.contains("agentId=bot-1") == true)

        let created = try await client.createVaultSecret(
            name: "GH_TOKEN",
            value: "ghp_secret123",
            scope: .agent,
            agentId: "bot-1",
            envVarName: "GITHUB_TOKEN",
            description: "d1"
        )
        #expect(created.id == "sec-1")
        #expect(transport.recordedRequests.last?.httpMethod == "POST")

        let revealed = try await client.revealVaultSecret(id: "sec-1")
        #expect(revealed.value == "ghp_secret123")
        #expect(transport.recordedRequests.last?.url?.path == "/local/secrets/sec-1/reveal")

        // First edit: clear envVarName, keep secret value unchanged (no "value" key)
        _ = try await client.updateVaultSecret(
            id: "sec-1",
            name: "GH_V2",
            clearEnvVarName: true,
            description: "Note"
        )
        let patch1Req = transport.recordedRequests.last
        #expect(patch1Req?.httpMethod == "PATCH")
        let patch1Body = try JSONValue.decode(patch1Req?.httpBody ?? Data())
        #expect(patch1Body["name"]?.text == "GH_V2")
        #expect(patch1Body["envVarName"]?.isNull == true)
        #expect(patch1Body["value"] == nil)

        // Second edit: rotate value and switch to global (agentId: null)
        _ = try await client.updateVaultSecret(
            id: "sec-1",
            value: "new-val",
            scope: .global,
            envVarName: "NEW_ENV"
        )
        let patch2Req = transport.recordedRequests.last
        #expect(patch2Req?.httpMethod == "PATCH")
        let patch2Body = try JSONValue.decode(patch2Req?.httpBody ?? Data())
        #expect(patch2Body["scope"]?.text == "global")
        #expect(patch2Body["agentId"]?.isNull == true)
        #expect(patch2Body["value"]?.text == "new-val")
        #expect(patch2Body["envVarName"]?.text == "NEW_ENV")

        try await client.deleteVaultSecret(id: "sec-1")
        #expect(transport.recordedRequests.last?.httpMethod == "DELETE")
    }

    @Test("Deep link and settings search resolve Vault Secrets for both admin and member")
    func deepLinkAndSearch() {
        #expect(RokBotDeepLink.parse(URL(string: "rokbot://app/v1/settings/vault")!) == .settings(anchor: "vault", agentId: nil))
        #expect(RokBotDeepLink.parse(URL(string: "rokbot://app/v1/settings?id=secrets")!) == .settings(anchor: "vault", agentId: nil))

        for isAdmin in [true, false] {
            #expect(SearchScoring.rankSettings(query: "miyao", isAdmin: isAdmin, isZh: true).contains { $0.id == "vault" })
            #expect(SearchScoring.rankSettings(query: "vault", isAdmin: isAdmin, isZh: false).contains { $0.id == "vault" })
            #expect(SearchScoring.rankSettings(query: "bianji", isAdmin: isAdmin, isZh: true).contains { $0.id == "vault" })
        }
    }
}
