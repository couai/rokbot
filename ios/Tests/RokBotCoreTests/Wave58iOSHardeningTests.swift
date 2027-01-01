import Foundation
import os
import Testing
@testable import RokBotCore

private final class Wave58MockTransport: HTTPTransport, @unchecked Sendable {
    private let handler: @Sendable (URLRequest) async throws -> (Int, Data)
    private let recordedRequests = OSAllocatedUnfairLock<[URLRequest]>(initialState: [])

    init(_ handler: @escaping @Sendable (URLRequest) async throws -> (Int, Data)) {
        self.handler = handler
    }

    var requests: [URLRequest] {
        recordedRequests.withLock { $0 }
    }

    func clearRequests() {
        recordedRequests.withLock { $0.removeAll() }
    }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        recordedRequests.withLock { $0.append(request) }
        let (status, data) = try await handler(request)
        let response = HTTPURLResponse(
            url: request.url ?? URL(string: "https://host-a.rokbot-unit-test.invalid")!,
            statusCode: status,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"]
        )!
        return (data, response)
    }
}

@Suite("Wave 58: iOS Plugin Panel Paired Origins & rokbot-app Import Hardening", .serialized)
struct Wave58iOSHardeningTests {

    @MainActor
    private func makeSession(
        transport: Wave58MockTransport
    ) async throws -> AppSessionViewModel {
        let http = RokBotHTTPClient(
            baseURL: URL(string: "https://host-a.rokbot-unit-test.invalid"),
            token: "tok-w58",
            transport: transport
        )
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(
            http: http,
            secrets: InMemorySecretStore(),
            store: store
        )
        let clock = ContinuousClock()
        let deadline = clock.now + .seconds(5)
        while session.isBootstrapping && clock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(!session.isBootstrapping)
        return session
    }

    @Test("pairedOriginURLs() populates dual-path paired origins so plugin panel WebViews permit paired panels and block external origins")
    func pairedOriginURLsAllowsPluginPanelsAndBlocksExternalOrigins() async throws {
        let unconfigured = RokBotHTTPClient()
        #expect(await unconfigured.pairedOriginURLs().isEmpty)

        let primary = URL(string: "https://host-a.rokbot-unit-test.invalid:8443")!
        let tailcat = URL(string: "http://127.0.0.1:41995")!
        let client = RokBotHTTPClient()
        await client.configureDualPath(
            directBaseURL: primary,
            tailcatBaseURL: tailcat,
            token: "tok-w58"
        )

        let pairedOrigins = await client.pairedOriginURLs()
        let currentOrigins = await client.currentPairedOrigins()
        #expect(pairedOrigins == currentOrigins)
        #expect(pairedOrigins.count == 2)

        // Relative plugin UI ticket URL resolves against active base and passes WebView navigation check.
        let relativePanelURL = try #require(
            await client.resolvePairedOriginURL(pathOrUrl: "/plugin-ui/demo-plugin/?ticket=t123")
        )
        #expect(RokBotHTTPClient.isAllowedWebViewNavigation(url: relativePanelURL, pairedOrigins: pairedOrigins))

        // Absolute plugin UI ticket URL targeting either paired origin is allowed.
        let directPanelURL = try #require(
            await client.resolvePairedOriginURL(pathOrUrl: "https://host-a.rokbot-unit-test.invalid:8443/plugins/agy-remote/c/1")
        )
        #expect(RokBotHTTPClient.isAllowedWebViewNavigation(url: directPanelURL, pairedOrigins: pairedOrigins))
        #expect(RokBotHTTPClient.isAllowedWebViewNavigation(url: URL(string: "about:blank"), pairedOrigins: pairedOrigins))

        // External, mismatched-port/scheme, userinfo-pivoted, and unpinned navigations are blocked.
        let evilURL = URL(string: "https://evil.example/plugin-ui/demo-plugin/?ticket=leak")!
        #expect(await client.resolvePairedOriginURL(pathOrUrl: evilURL.absoluteString) == nil)
        #expect(!RokBotHTTPClient.isAllowedWebViewNavigation(url: evilURL, pairedOrigins: pairedOrigins))
        #expect(!RokBotHTTPClient.isAllowedWebViewNavigation(
            url: URL(string: "http://host-a.rokbot-unit-test.invalid:8443/plugin-ui/demo-plugin/"),
            pairedOrigins: pairedOrigins
        ))
        #expect(!RokBotHTTPClient.isAllowedWebViewNavigation(
            url: URL(string: "https://attacker@host-a.rokbot-unit-test.invalid:8443/plugin-ui/demo-plugin/"),
            pairedOrigins: pairedOrigins
        ))
        #expect(!RokBotHTTPClient.isAllowedWebViewNavigation(url: directPanelURL, pairedOrigins: []))
    }

    @MainActor
    @Test("ConnectorsViewModel.importRokBotApp(json:) posts full manifest JSON to /local/connectors/import and reloads connectors")
    func importRokBotAppPostsFullManifestAndReloadsConnectors() async throws {
        let importedFlag = OSAllocatedUnfairLock<Bool>(initialState: false)
        let transport = Wave58MockTransport { req in
            let path = req.url?.path ?? ""
            let method = req.httpMethod ?? "GET"
            if path == "/local/connectors/import" && method == "POST" {
                importedFlag.withLock { $0 = true }
                return (200, Data(#"{"ok":true,"id":"custom-crm-app"}"#.utf8))
            }
            if path == "/local/connectors" && method == "GET" {
                let isImported = importedFlag.withLock { $0 }
                if isImported {
                    return (
                        200,
                        Data(#"{"connectors":[{"id":"custom-crm-app","name":"Custom CRM","kind":"mcp-http","category":"custom","enabled":true,"url":"https://crm.internal/mcp"}]}"#.utf8)
                    )
                }
                return (200, Data(#"{"connectors":[]}"#.utf8))
            }
            if path == "/local/connectors/catalog" {
                return (200, Data(#"{"items":[]}"#.utf8))
            }
            if path == "/local/computers" {
                return (200, Data(#"{"computers":[]}"#.utf8))
            }
            if path == "/local/plugins" {
                return (200, Data(#"{"machines":[]}"#.utf8))
            }
            return (200, Data(#"{"ok":true}"#.utf8))
        }

        let session = try await makeSession(transport: transport)
        let vm = ConnectorsViewModel(session: session)
        transport.clearRequests()

        let manifest: JSONValue = .object([
            "format": .string("rokbot-app"),
            "version": .number(1),
            "id": .string("custom-crm-app"),
            "name": .string("Custom CRM"),
            "description": .string("CRM connector manifest"),
            "kind": .string("mcp-http"),
            "url": .string("https://crm.internal/mcp"),
            "tools": .array([
                .object([
                    "name": .string("lookup_account"),
                    "description": .string("Lookup account by ID"),
                ])
            ]),
            "config": .object([
                "httpActions": .object([
                    "lookup_account": .object([
                        "method": .string("GET"),
                        "path": .string("/accounts/{{id}}"),
                    ])
                ])
            ]),
        ])

        try await vm.importRokBotApp(json: manifest)

        let requests = transport.requests
        let importReq = try #require(requests.first(where: { $0.url?.path == "/local/connectors/import" }))
        #expect(importReq.httpMethod == "POST")
        let bodyData = try #require(importReq.httpBody)
        let sentJSON = try JSONValue.decode(bodyData)
        #expect(sentJSON["format"]?.text == "rokbot-app")
        #expect(sentJSON["id"]?.text == "custom-crm-app")
        #expect(sentJSON["url"]?.text == "https://crm.internal/mcp")
        #expect(sentJSON["tools"]?.array?.count == 1)
        #expect(sentJSON["config"]?["httpActions"]?["lookup_account"]?["method"]?.text == "GET")

        // Verify loadAll() ran after import and refreshed installed connectors.
        #expect(requests.contains(where: { $0.url?.path == "/local/connectors" && $0.httpMethod == "GET" }))
        #expect(vm.installed.contains(where: { $0.id == "custom-crm-app" && $0.name == "Custom CRM" }))
        #expect(!vm.isMutating)
        #expect(vm.errorMessage == nil)
        #expect(session.toastMessage != nil)
    }

    @MainActor
    @Test("ConnectorsViewModel.importRokBotApp(json:) surfaces error and skips reload when /local/connectors/import fails")
    func importRokBotAppSurfacesErrorWithoutReloading() async throws {
        let transport = Wave58MockTransport { req in
            let path = req.url?.path ?? ""
            if path == "/local/connectors/import" {
                return (400, Data(#"{"error":"Invalid rokbot-app manifest"}"#.utf8))
            }
            return (200, Data(#"{"ok":true}"#.utf8))
        }

        let session = try await makeSession(transport: transport)
        let vm = ConnectorsViewModel(session: session)
        transport.clearRequests()

        let badManifest: JSONValue = .object([
            "id": .string("broken-app"),
            "name": .string("Broken App"),
        ])

        var caughtError: Error?
        do {
            try await vm.importRokBotApp(json: badManifest)
        } catch {
            caughtError = error
        }

        #expect(caughtError != nil)
        #expect(!vm.isMutating)
        let errorMessage = try #require(vm.errorMessage)
        #expect(!errorMessage.isEmpty)
        #expect(errorMessage.contains("Invalid rokbot-app manifest"))
        #expect(session.toastMessage == errorMessage)
        #expect(!transport.requests.contains(where: { $0.url?.path == "/local/connectors" }))
    }
}
