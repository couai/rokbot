import Foundation

// MARK: - Connectors & CUA ViewModel

@MainActor
@Observable
public final class ConnectorsViewModel {
    public private(set) var installed: [InstalledConnector] = []
    public private(set) var catalog: [ConnectorCatalogItem] = []
    public private(set) var cuaStatus: CuaDriverStatus = CuaDriverStatus(available: true, running: true)
    public private(set) var desktopComputers: [RegisteredDesktopComputer] = []
    public private(set) var healthResults: [String: ConnectorHealthResult] = [:]
    public private(set) var isLoading: Bool = false
    public private(set) var isMutating: Bool = false
    public private(set) var busyCatalogIds: Set<String> = []
    public private(set) var authorizingConnectorId: String? = nil
    public private(set) var errorMessage: String?

    public var selectedCategory: ConnectorCategory? = nil // nil = All
    public var searchQuery: String = ""

    private let session: AppSessionViewModel
    private let http: RokBotHTTPClient

    public init(session: AppSessionViewModel) {
        self.session = session
        self.http = session.http
        self.catalog = Self.defaultCatalog
    }

    public func loadAll() async {
        isLoading = true
        errorMessage = nil
        defer { isLoading = false }

        async let connTask = try? http.getConnectors()
        async let catTask = try? http.getConnectorsCatalog()
        async let compTask = try? http.getComputers()
        async let pluginsTask = try? http.getPlugins()

        let (connResp, catResp, compResp, pluginsResp) = await (connTask, catTask, compTask, pluginsTask)

        if let connResp {
            let list = connResp["connectors"]?.array ?? connResp["servers"]?.array ?? connResp.array ?? []
            self.installed = list.compactMap(InstalledConnector.init(json:))
            if let cuaJson = connResp["cua"] ?? connResp["cuaDriver"] {
                self.cuaStatus = CuaDriverStatus(json: cuaJson)
            }
        }

        if let catResp {
            let items = (catResp["items"]?.array ?? catResp["catalog"]?.array ?? catResp.array ?? [])
                .compactMap(ConnectorCatalogItem.init(json:))
            if !items.isEmpty {
                self.catalog = items
            }
        }

        if let compResp {
            let comps = (compResp["computers"]?.array ?? []).compactMap(RegisteredDesktopComputer.init(json:))
            self.desktopComputers = comps
            let enabled = compResp["computerControlEnabled"]?.bool ?? compResp["cuaPluginEnabled"]?.bool ?? true
            self.cuaStatus = CuaDriverStatus(
                available: true,
                running: enabled,
                platform: comps.first?.platform ?? "darwin",
                machineId: comps.first?.id,
                capabilities: ["cua", "cua-v2", "screen", "input", "accessibility"]
            )
        }

        // Legacy Host fallback only if /local/computers omitted computerControlEnabled
        if compResp?["computerControlEnabled"] == nil && compResp?["cuaPluginEnabled"] == nil,
           let pluginsResp,
           let machines = pluginsResp["machines"]?.array {
            for m in machines {
                if let cua = (m["plugins"]?.array ?? []).first(where: { $0["id"]?.text == "cua-driver" }) {
                    let enabled = cua["enabled"]?.bool ?? true
                    let available = cua["available"]?.bool ?? true
                    let running = cua["running"]?.bool ?? enabled
                    self.cuaStatus = CuaDriverStatus(
                        available: available,
                        running: running,
                        version: cua["version"]?.text,
                        platform: m["platform"]?.text ?? "darwin",
                        machineId: m["machineId"]?.text,
                        capabilities: ["cua", "screen", "input", "accessibility"]
                    )
                    break
                }
            }
        }
    }

    public var localPresets: [ConnectorCatalogItem] {
        catalog.filter { $0.category == .local }
    }

    public var filteredCatalogApps: [ConnectorCatalogItem] {
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return catalog.filter { item in
            if item.category == .local { return false }
            if let cat = selectedCategory, item.category != cat { return false }
            if !q.isEmpty {
                return item.name.lowercased().contains(q)
                    || item.description.lowercased().contains(q)
                    || item.tags.contains(where: { $0.lowercased().contains(q) })
            }
            return true
        }
    }

    public func isInstalled(_ catalogItem: ConnectorCatalogItem) -> InstalledConnector? {
        installed.first { $0.catalogId == catalogItem.id || $0.id == catalogItem.id }
    }

    public func toggleCuaDriver(enabled: Bool) async {
        isMutating = true
        defer { isMutating = false }
        do {
            _ = try await http.setComputerControlEnabled(enabled)
        } catch {
            let machineId = cuaStatus.machineId ?? "local"
            try? await http.togglePlugin(machineId: machineId, pluginId: "cua-driver", enabled: enabled)
        }
        cuaStatus.running = enabled
        session.showToast(enabled ? L10n.t("已启用原生电脑控制", "Computer control enabled") : L10n.t("已暂停原生电脑控制", "Computer control paused"))
    }

    public func toggleComputerCua(computerId: String, enabled: Bool) async {
        isMutating = true
        defer { isMutating = false }
        _ = try? await http.updateComputer(computerId: computerId, cuaEnabled: enabled)
        await loadAll()
    }

    public func emergencyStopComputer(computerId: String) async {
        do {
            _ = try await http.emergencyStopComputer(computerId: computerId, reason: "ios")
            session.showToast(L10n.t("已发送急停指令", "Emergency stop sent"))
            await loadAll()
        } catch {
            session.showToast(error.localizedDescription)
        }
    }

    public func installFromCatalog(_ item: ConnectorCatalogItem, customURL: String? = nil, instructions: String? = nil) async {
        isMutating = true
        busyCatalogIds.insert(item.id)
        errorMessage = nil
        defer {
            isMutating = false
            busyCatalogIds.remove(item.id)
        }
        var payload: [String: JSONValue] = [
            "id": .string(item.id),
            "catalogId": .string(item.id),
            "name": .string(item.name),
            "kind": .string(item.transport == "stdio" ? "mcp-stdio" : (item.authType == "oauth" ? "oauth" : "mcp-http")),
            "category": .string(item.category.rawValue),
            "enabled": .bool(true),
        ]
        if let url = customURL ?? item.endpointUrl, !url.isEmpty {
            payload["url"] = .string(url)
        }
        if let cmd = item.command {
            payload["command"] = .string(cmd)
        }
        if !item.args.isEmpty {
            payload["args"] = .array(item.args.map(JSONValue.string))
        }
        if let instructions, !instructions.isEmpty {
            payload["customInstructions"] = .string(instructions)
        }
        do {
            _ = try await http.installConnector(payload)
            await loadAll()
            session.showToast(L10n.t("已安装 \(item.name)", "Installed \(item.name)"))
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    public func addCustomMCP(name: String, url: String, transport: String, instructions: String?) async {
        isMutating = true
        errorMessage = nil
        defer { isMutating = false }
        let cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanURL = url.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanName.isEmpty, !cleanURL.isEmpty else { return }

        var payload: [String: JSONValue] = [
            "name": .string(cleanName),
            "url": .string(cleanURL),
            "kind": .string(transport == "sse" ? "mcp-sse" : "mcp-http"),
            "category": .string("custom"),
            "enabled": .bool(true),
        ]
        if let instructions, !instructions.isEmpty {
            payload["customInstructions"] = .string(instructions)
        }
        do {
            _ = try await http.installConnector(payload)
            await loadAll()
            session.showToast(L10n.t("已添加连接器", "Connector added"))
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    public func importRokBotApp(json: JSONValue) async throws {
        isMutating = true
        errorMessage = nil
        defer { isMutating = false }
        do {
            _ = try await http.importRokBotApp(json: json)
            await loadAll()
            let appName = json["name"]?.text?.trimmingCharacters(in: .whitespacesAndNewlines)
            if let appName, !appName.isEmpty {
                session.showToast(L10n.t("已导入 \(appName)", "Imported \(appName)"))
            } else {
                session.showToast(L10n.t("已导入应用", "App imported"))
            }
        } catch {
            errorMessage = error.localizedDescription
            session.showToast(error.localizedDescription)
            throw error
        }
    }

    public func toggleConnector(_ connector: InstalledConnector, enabled: Bool) async {
        if let idx = installed.firstIndex(where: { $0.id == connector.id }) {
            installed[idx].enabled = enabled
        }
        _ = try? await http.updateConnector(id: connector.id, patch: ["enabled": .bool(enabled)])
        await loadAll()
    }

    public func updateInstructions(connectorId: String, instructions: String) async {
        _ = try? await http.updateConnector(id: connectorId, patch: ["customInstructions": .string(instructions)])
        await loadAll()
    }

    public func toggleTool(connectorId: String, toolName: String, disabled: Bool) async {
        try? await http.toggleConnectorTool(connectorId: connectorId, toolName: toolName, disabled: disabled)
        await loadAll()
    }

    public func testConnection(connectorId: String) async {
        do {
            let res = try await http.testConnector(id: connectorId)
            healthResults[connectorId] = res
            session.showToast(res.ok
                ? L10n.t("连接正常 (\(Int(res.latencyMs ?? 0)) ms)", "Connected (\(Int(res.latencyMs ?? 0)) ms)")
                : (res.error ?? L10n.t("连接测试失败", "Connection failed")))
        } catch {
            healthResults[connectorId] = ConnectorHealthResult(
                connectorId: connectorId,
                ok: false,
                status: "error",
                error: error.localizedDescription
            )
            session.showToast(error.localizedDescription)
        }
    }

    public func connectOAuthAccount(connectorId: String, label: String?, token: String?) async {
        do {
            _ = try await http.connectConnectorAccount(connectorId: connectorId, label: label, token: token)
            await loadAll()
            session.showToast(L10n.t("已绑定账号", "Account connected"))
        } catch {
            session.showToast(error.localizedDescription)
        }
    }

    public func beginOAuthAuthorization(
        connectorId: String,
        accountKey: String? = nil,
        redirectUri: String? = "rokbot://oauth/callback"
    ) async -> ConnectorOAuthStartResponse? {
        authorizingConnectorId = connectorId
        defer { authorizingConnectorId = nil }
        do {
            return try await http.authorizeConnector(
                id: connectorId,
                returnTo: "client",
                accountKey: accountKey,
                redirectUri: redirectUri
            )
        } catch {
            // Host may not have OAuth Client ID configured — return manual fallback descriptor.
            return ConnectorOAuthStartResponse(
                authorizationUrl: nil,
                stateId: nil,
                redirectUri: redirectUri,
                requiresManualConfig: true,
                message: error.localizedDescription
            )
        }
    }

    public func completeOAuthCallback(_ callbackURL: URL, connectorId: String) async -> Bool {
        let parsed = RokBotOAuthCallbackParser.parse(callbackURL)
        guard parsed.isSuccess else {
            if !parsed.isCancelled {
                session.showToast(parsed.errorDescription ?? parsed.error ?? L10n.t("授权未完成", "Authorization failed"))
            }
            return false
        }
        if let code = parsed.code, !code.isEmpty, let state = parsed.state, !state.isEmpty {
            do {
                try await http.completeConnectorOAuth(state: state, code: code)
            } catch {
                // Server callback may have already exchanged the token when using /connectors/oauth/callback.
            }
        }
        await loadAll()
        session.showToast(L10n.t("OAuth 授权成功", "Connected via OAuth"))
        return true
    }

    public func removeAccount(connectorId: String, accountId: String) async {
        try? await http.removeConnectorAccount(connectorId: connectorId, accountId: accountId)
        await loadAll()
    }

    public func removeConnector(id: String) async {
        try? await http.deleteConnector(id: id)
        installed.removeAll { $0.id == id }
        session.showToast(L10n.t("已移除连接器", "Connector removed"))
    }

    public func testCuaScreenshot() async {
        guard let comp = desktopComputers.first(where: { $0.cuaReady }) ?? desktopComputers.first else {
            session.showToast(L10n.t("暂无在线的桌面 CUA 设备", "No online desktop CUA device"))
            return
        }
        do {
            let res = try await http.triggerCuaAction(computerId: comp.id, action: ["action": .string("computer_observe")])
            let ok = res["ok"]?.bool ?? true
            session.showToast(ok ? L10n.t("电脑观测成功", "Computer observe succeeded") : L10n.t("电脑控制调用失败", "Computer control call failed"))
        } catch {
            session.showToast(error.localizedDescription)
        }
    }

    /// Cleanroom built-in catalog fallback (4 local MCP presets + 20 OAuth/App entries across all 7 categories).
    public static let defaultCatalog: [ConnectorCatalogItem] = [
        // 4 Local MCP presets
        ConnectorCatalogItem(id: "mcp-filesystem", name: "Filesystem MCP", description: "Sandboxed workspace read/write/search", category: .local, transport: "stdio", authType: "none", iconName: "folder", command: "rokbot-mcp-fs", official: true, tags: ["local", "files"]),
        ConnectorCatalogItem(id: "mcp-git", name: "Git MCP", description: "Repository status, log & diff inspection", category: .local, transport: "stdio", authType: "none", iconName: "arrow.triangle.branch", command: "rokbot-mcp-git", official: true, tags: ["local", "git"]),
        ConnectorCatalogItem(id: "mcp-sqlite", name: "SQLite MCP", description: "Read-only SQL queries & schema explorer", category: .local, transport: "stdio", authType: "none", iconName: "cylinder", command: "rokbot-mcp-sqlite", official: true, tags: ["local", "db"]),
        ConnectorCatalogItem(id: "mcp-fetch", name: "Fetch MCP", description: "SSRF-guarded HTTP & markdown web fetch", category: .local, transport: "stdio", authType: "none", iconName: "globe", command: "rokbot-mcp-fetch", official: true, tags: ["local", "http"]),

        // Office (8)
        ConnectorCatalogItem(id: "gmail", name: "Gmail", description: "Read, draft & search email threads", category: .office, transport: "oauth", authType: "oauth", iconName: "envelope", featured: true, official: true),
        ConnectorCatalogItem(id: "google-calendar", name: "Google Calendar", description: "Schedule meetings & check availability", category: .office, transport: "oauth", authType: "oauth", iconName: "calendar", official: true),
        ConnectorCatalogItem(id: "google-drive", name: "Google Drive", description: "Search & sync workspace files", category: .office, transport: "oauth", authType: "oauth", iconName: "externaldrive"),
        ConnectorCatalogItem(id: "google-docs", name: "Google Docs", description: "Read & draft collaborative documents", category: .office, transport: "oauth", authType: "oauth", iconName: "doc.richtext"),
        ConnectorCatalogItem(id: "google-sheets", name: "Google Sheets", description: "Query & update spreadsheet ranges", category: .office, transport: "oauth", authType: "oauth", iconName: "tablecells"),
        ConnectorCatalogItem(id: "outlook-mail", name: "Outlook Mail", description: "Microsoft 365 inbox & replies", category: .office, transport: "oauth", authType: "oauth", iconName: "mail.stack"),
        ConnectorCatalogItem(id: "outlook-calendar", name: "Outlook Calendar", description: "Enterprise calendar & invites", category: .office, transport: "oauth", authType: "oauth", iconName: "calendar.badge.clock"),
        ConnectorCatalogItem(id: "notion", name: "Notion", description: "Pages, databases & team wikis", category: .office, transport: "oauth", authType: "oauth", iconName: "doc.text.magnifyingglass", featured: true),

        // Comm (4)
        ConnectorCatalogItem(id: "slack", name: "Slack", description: "Channels, threads & DMs", category: .comm, transport: "oauth", authType: "oauth", iconName: "number", featured: true),
        ConnectorCatalogItem(id: "discord", name: "Discord", description: "Guild channels & bot webhooks", category: .comm, transport: "oauth", authType: "oauth", iconName: "headphones"),
        ConnectorCatalogItem(id: "telegram", name: "Telegram", description: "Bot messaging & notifications", category: .comm, transport: "oauth", authType: "bearer", iconName: "paperplane"),
        ConnectorCatalogItem(id: "feishu", name: "Feishu / Lark", description: "Docs, chats & approval workflows", category: .comm, transport: "oauth", authType: "oauth", iconName: "message"),

        // Dev (4)
        ConnectorCatalogItem(id: "github", name: "GitHub", description: "PRs, issues, actions & code search", category: .dev, transport: "oauth", authType: "oauth", iconName: "chevron.left.forwardslash.chevron.right", featured: true, official: true),
        ConnectorCatalogItem(id: "linear", name: "Linear", description: "Issues, cycles & roadmap triage", category: .dev, transport: "oauth", authType: "oauth", iconName: "checklist"),
        ConnectorCatalogItem(id: "jira", name: "Jira", description: "Sprint boards & ticket transitions", category: .dev, transport: "oauth", authType: "oauth", iconName: "ticket"),
        ConnectorCatalogItem(id: "sentry", name: "Sentry", description: "Crash traces & release health", category: .dev, transport: "oauth", authType: "bearer", iconName: "ant"),

        // Data (2)
        ConnectorCatalogItem(id: "postgres", name: "PostgreSQL", description: "Schema inspection & read queries", category: .data, transport: "http", authType: "api-key", iconName: "cylinder.split.1x2"),
        ConnectorCatalogItem(id: "duckdb", name: "DuckDB", description: "Analytical Parquet & CSV queries", category: .data, transport: "http", authType: "none", iconName: "tablecells.badge.ellipsis"),

        // Sales (2)
        ConnectorCatalogItem(id: "hubspot", name: "HubSpot", description: "CRM contacts, deals & pipelines", category: .sales, transport: "oauth", authType: "oauth", iconName: "person.crop.circle.badge.checkmark"),
        ConnectorCatalogItem(id: "salesforce", name: "Salesforce", description: "Accounts, leads & SOQL reports", category: .sales, transport: "oauth", authType: "oauth", iconName: "briefcase"),

        // Finance (1)
        ConnectorCatalogItem(id: "stripe", name: "Stripe", description: "Invoices, subscriptions & payouts", category: .finance, transport: "oauth", authType: "api-key", iconName: "creditcard"),

        // Design (1)
        ConnectorCatalogItem(id: "figma", name: "Figma", description: "Design tokens, frames & comments", category: .design, transport: "oauth", authType: "oauth", iconName: "paintbrush"),
    ]
}
