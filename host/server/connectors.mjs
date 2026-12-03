import { mobileRpc } from "./connectors-mobile.mjs";
export { mobileConnectorMethods } from "./connectors-mobile.mjs";
import { ConnectorStore, numericId } from "./connectors-store.mjs";
import { ConnectorOAuth } from "./connectors-oauth.mjs";
import { ConnectorMcp } from "./connectors-mcp.mjs";
import { OAuthAppDirectory, findOAuthApp, OAUTH_APPS } from "./oauth-app-catalog.mjs";
import { numericId as numericIdOf } from "./connectors-store.mjs";

/** Every directory entry with its persisted state (if it was added). */
function findOAuthAppRows(service) {
  const states = new Map((service.store.data.oauthApps ?? []).map(row => [row.id, row]));
  return OAUTH_APPS.flatMap(app => app.entries.map(entry => ({ app, entry, state: states.get(entry.id) })));
}
import { check } from "./security.mjs";

export const connectorApiMethods = new Set([
  "getMcpState",
  "getMcpCatalog",
  "getEffectiveMcpPlugins",
  "getMcpPluginLogo",
  "installMcpEntry",
  "updateMcpPluginInstall",
  "removeMcpServer",
  "uninstallMcpPlugin",
  "authenticateMcpServer",
  "renameMcpAccount",
  "removeMcpAccount",
  "setMcpCustomInstructions",
  "listMcpServerTools",
  "toggleMcpToolDisabled",
  "listOAuthApps",
  "getOAuthApp",
  "addOAuthApp",
  "removeOAuthApp",
  "setOAuthAppTool",
  "renameOAuthAppAccount",
  "removeOAuthAppAccount",
  "setOAuthAppActiveAccount",
  "setOAuthAppClient",
  "setOAuthAppToken",
]);
const identifier = (row) => `host-${row.id}`;
export class Connectors {
  constructor(dataDir, options = {}) {
    this.store = new ConnectorStore(dataDir);
    this.oauth = new ConnectorOAuth(this.store, {
      ...options,
      changed: (id) => this.mcp.close(id),
    });
    this.oauthDirectory = new OAuthAppDirectory(this);
    this.mcp = new ConnectorMcp(this.store, this.oauth);
  }
  async load() {
    await this.store.load();
    return this;
  }
  close() {
    return this.mcp.shutdown();
  }
  /** Directory entries as discovery cards: "add" until added, never "connected" (see preview()). */
  directoryCatalog(locale = "zh-CN") {
    return findOAuthAppRows(this).map(({ app, entry, state }) => {
      const name = typeof entry.name === "string" ? entry.name : entry.name[locale] ?? entry.name.en;
      return {
        id: numericId(entry.id),
        appId: entry.id,
        name,
        displayName: name,
        description: entry.reauthDescription?.[locale] ?? entry.reauthDescription?.en ?? "",
        category: entry.category,
        iconUrl: entry.iconDataUrl,
        connectors: [],
        nightshiftRequirement: { vpn: false, reportData: false, proxy: false },
        skills: [],
        fields: entry.discovery || entry.builtinPending ? [] : [
          { key: "secret", type: "string", label: "OAuth Client ID", isRequired: !state?.clientId, isSecret: true },
        ],
      };
    });
  }
  catalog() {
    return [...this.store.data.connectors
      .filter((row) => row.enabled)
      .map((row) => ({
        id: numericId(row.id),
        name: row.name,
        displayName: row.name,
        description: row.description,
        category: "Host",
        iconUrl: row.iconDataUrl ?? undefined,
        connectors: [{ name: row.name, description: row.description }],
        skills: row.bundledSkills ?? [],
        fields: row.pluginFields?.length ? row.pluginFields.map(field => ({ key: field.key, type: 'string',
          label: field.name.en, isRequired: field.required && !this.store.unseal(row.pluginConfiguration)?.[field.key], isSecret: field.secret })) : ["bearer", "api-key"].includes(row.auth.type)
          ? [
              {
                key: "secret",
                type: "string",
                label: row.auth.type === "bearer" ? "Bearer Token" : "API Key",
                isRequired: !row.credential,
                isSecret: true,
              },
            ]
          : [],
      })), ...this.directoryCatalog()];
  }
  effective() {
    return this.store.data.connectors
      .filter((r) => r.enabled && r.installed)
      .map((row) => ({
        pluginId: numericId(row.id),
        name: row.name,
        displayName: row.name,
        installMode: "user",
        isEnabled: true,
      }));
  }
  state() {
    return {
      servers: this.store.data.connectors
        .filter((r) => r.enabled && r.installed)
        .map((row) => {
          const p = this.store.public(row);
          return {
            id: numericId(row.id),
            name: row.name,
            serverIdentifier: identifier(row),
            rowServerIdentifier: identifier(row),
            pluginId: numericId(row.id),
            accountKey: "default",
            singleAccount: true,
            transport: row.transport === "sse" ? "sse" : "http",
            url: row.url,
            toolCount: row.tools.filter(
              (t) => !row.disabledTools.includes(t.name),
            ).length,
            disabledToolCount: row.disabledTools.length,
            isTeamServer: false,
            customInstructions: row.customInstructions,
            status:
              p.authorizationStatus === "needs_auth"
                ? "needsAuth"
                : row.connectionStatus === "connected"
                  ? "connected"
                  : row.connectionStatus === "error"
                    ? "error"
                    : "loading",
            ...(p.authorizationStatus === "needs_auth"
              ? { statusDetail: { kind: "authentication_required" } }
              : {}),
          };
        }),
    };
  }
  runtime() {
    return {
      revision: this.store.data.revision,
      config: {
        mcpServers: Object.fromEntries(
          this.store.data.connectors
            .filter((r) => r.enabled && r.installed)
            .map((row) => [
              identifier(row),
              { url: row.url, type: row.transport === "sse" ? "sse" : "http" },
            ]),
        ),
      },
      display: {
        servers: this.store.data.connectors
          .filter((r) => r.enabled && r.installed)
          .map((row) => ({
            id: numericId(row.id),
            name: row.name,
            serverIdentifier: identifier(row),
            pluginId: numericId(row.id),
            config: {
              url: row.url,
              type: row.transport === "sse" ? "sse" : "http",
            },
            isTeamServer: false,
            accounts: [
              {
                accountKey: "default",
                serverIdentifier: identifier(row),
                hasToken: row.auth.type === "none" || Boolean(row.credential),
              },
            ],
          })),
      },
    };
  }
  /**
   * Installed connectors resolve by their own id first, then by directory id (an OAuth app that has
   * not been installed yet), then by whatever the store falls back to. Two identically named methods
   * used to live here and the later one silently won; this is the single merged one.
   */
  resolve(id) {
    check(typeof id === "string", 400, "连接器 ID 无效");
    const plain = id.startsWith("host-") ? id.slice(5) : id;
    return this.store.findConnector(plain) ?? this.store.findOAuthApp(plain) ?? this.store.find(plain);
  }
  async authorize(id, input, origin, actor) {
    const row = this.resolve(id);
    check(row.enabled, 400, "连接器已停用");
    if (row.oauthApp) {
      if (row.auth.type === "pending") {
        check(false, 409, "此应用由官方客户端负责授权，RokBot Host 暂不能代为完成连接");
      }
      return this.oauth.begin(row.id, origin, actor, input.returnTo ?? "client", input.accountKey);
    }
    if (row.pluginId && row.pluginRuntime !== 'remote-mcp') {
      await this.plugins.configure(row.pluginId, input.values ?? {}, { install: true });
      if (row.auth.type === 'none') return { ok: true, connector: this.store.public(this.resolve(id)) };
      return this.authorizeInstalled(this.resolve(id), input, origin, actor);
    }
    return this.authorizeInstalled(row, input, origin, actor);
  }
  async authorizeInstalled(row, input, origin, actor) {
    if (row.auth.type === "oauth2")
      return this.oauth.begin(
        row.id,
        origin,
        actor,
        input.returnTo ?? "client",
      );
    if (row.auth.type !== "none" && row.auth.type !== "pending") {
      check(
        typeof input.secret === "string" &&
          input.secret.length > 0 &&
          input.secret.length <= 16384 &&
          !/[\r\n\0]/.test(input.secret),
        400,
        "请输入有效的授权密钥",
      );
    }
    await this.store.update(row, () => {
      row.installed = true;
      row.connectionStatus = "unchecked";
      row.credential =
        row.auth.type === "none"
          ? undefined
          : this.store.seal({ secret: input.secret });
    });
    await this.mcp.close(row.id);
    return { ok: true, connector: this.store.public(row) };
  }
  async disconnect(id, accountKey) {
    const row = this.resolve(id);
    if (row.oauthApp) {
      if (accountKey !== undefined) return this.removeOAuthAppAccount(row.id, accountKey);
      for (const account of row.accounts.items) await this.store.updateAccount(row.id, account.key, { credential: undefined, connectedAt: undefined });
      await this.store.updateAccount(row.id, null, { installed: false, connectionStatus: "unchecked" });
      await this.mcp.close(row.id);
      return { ok: true };
    }
    await this.store.mutate((data) => {
      row.installed = false;
      row.connectionStatus = "unchecked";
      row.credential = undefined;
      row.pluginConfiguration = undefined;
      row.pluginConfiguredKeys = [];
      row.tools = [];
      data.states = data.states.filter(
        (s) => this.store.unseal(s.details).id !== row.id,
      );
    });
    await this.mcp.close(row.id);
    return { ok: true };
  }
  /**
   * Directory entries follow the official connected-apps verbs: detail, add,
   * authorize (browser consent), disconnect, and per-tool switches on the
   * shared connector route so every client reaches them the same way.
   */
  async oauthAppRoute(role, method, row, parts, input, origin, actor) {
    check(role === "admin", 403, "仅管理员可以管理应用目录");
    const view = this.oauthDirectory.view(row.id);
    if (parts.length === 1) {
      if (method === "DELETE") return this.oauthDirectory.remove(row.id);
      check(method === "POST", 405, "不支持此操作");
      return { ok: true, app: view };
    }
    if (parts[1] === "authorize") return this.authorize(row.id, input, origin, actor);
    if (parts[1] === "disconnect") return this.disconnect(row.id, input?.accountKey);
    if (parts[1] === "test") return this.test(row.id);
    if (parts[1] === "tools" && method === "POST") return this.oauthDirectory.setTool(row.id, input?.toolName, input?.enabled);
    if (parts[1] === "client" && method === "POST") return this.setOAuthAppClient(row.id, input);
    if (parts[1] === "token" && method === "POST") return this.setOAuthAppToken(row.id, input?.token);
    if (parts[1] === "accounts") {
      if (method === "PUT") return this.setOAuthAppActiveAccount(row.id, input?.accountKey);
      if (method === "DELETE") return this.removeOAuthAppAccount(row.id, input?.accountKey);
    }
    check(false, 404, "应用操作不存在");
  }
  /** Every state except "connected" is reported as added-but-needs-auth. */
  preview(id, { origin, deployOrigin } = {}) {
    const row = this.store.data.oauthApps.find(item => item.id === id);
    check(row, 404, "应用尚未添加");
    const view = this.oauthDirectory.view(id);
    const redirectUri = OAuthAppDirectory.normalizeDeployOrigin(deployOrigin ?? origin);
    const account = (row.accounts?.items ?? []).find(item => item.sealedCredential);
    const available = Boolean(account) && (view.tools ?? []).some(tool => !(row.disabledTools ?? []).includes(tool.name)) && !row.builtinPending;
    return {
      id: numericIdOf(id),
      appId: id,
      name: typeof view.name === "string" ? view.name : view.name.en,
      status: available ? "connected" : "needs_auth",
      state: row.builtinPending ? "product_managed" : available ? "connected" : "needs_auth",
      ...(redirectUri ? { redirectUri: `${redirectUri}/connectors/oauth/callback` } : {}),
      ...(available ? {} : { statusDetail: { kind: row.builtinPending ? "product_managed" : "authentication_required" } }),
      note: row.builtinPending ? "This app is authorized by the product client; add it there to connect." : row.accounts?.items.length ? "Added but not authenticated yet: Added is not Connected." : "Not added yet.",
    };
  }
  setOAuthAppClient(id, input) {
    const row = this.oauthDirectory.row(id);
    check(!row.builtinPending, 409, "此应用由官方客户端负责授权");
    const found = findOAuthApp(id).entry;
    check(!found.discovery, 400, "此应用通过动态客户端注册获取 Client ID");
    const clientId = typeof input?.clientId === "string" ? input.clientId.trim() : "";
    check(clientId.length <= 512 && !/[\0\r\n]/.test(clientId), 400, "Client ID 无效");
    if (input?.clientSecret !== undefined) {
      check(typeof input.clientSecret === "string" && input.clientSecret.length <= 8192 && !/[\0\r\n]/.test(input.clientSecret), 400, "Client Secret 无效");
    }
    return this.store.updateAccount(id, null, { clientId, clientConfiguredAt: Date.now() }).then(() => {
      if (input?.clientSecret !== undefined) return this.store.updateAccount(id, null, { clientSecret: this.store.seal(input.clientSecret) });
    }).then(() => this.oauthDirectory.view(id));
  }
  /**
   * Manual access token for providers that do not hand one out through a web
   * callback (GitHub OAuth Apps). Stored sealed in the same per-account slot.
   */
  async setOAuthAppToken(id, token) {
    const row = this.oauthDirectory.row(id);
    check(!row.builtinPending, 409, "此应用由官方客户端负责授权");
    check(typeof token === "string" && token.length > 0 && token.length <= 16384 && !/[\r\n\0]/.test(token), 400, "请输入有效的访问令牌");
    const key = this.activeAccount(id) ?? this.oauth.nextAccountKey(this.store.findOAuthApp(id));
    check(key, 400, "账号数量已达上限");
    await this.store.mutate((data) => {
      const state = data.oauthApps.find(item => item.id === id);
      if (!state.accounts || !Array.isArray(state.accounts.items)) state.accounts = { next: this.oauth.nextAccountKey(this.store.findOAuthApp(id)), items: [] };
      let account = state.accounts.items.find(item => item.key === key);
      if (!account) {
        account = { key, label: "", createdAt: Date.now() };
        state.accounts.items.push(account);
      }
      const index = state.accounts.items.indexOf(account);
      state.accounts.items[index] = { ...account, sealedCredential: this.store.seal(ConnectorOAuth.pastedToken(token)) };
      state.installed = true;
      state.connectionStatus = "unchecked";
    }, { configuration: false });
    await this.mcp.close(id);
    return this.oauthDirectory.view(id);
  }
  async renameOAuthAppAccount(id, key, label) {
    const row = this.oauthDirectory.row(id);
    check(row.accounts?.items.some(item => item.key === key), 404, "账号不存在");
    const value = OAuthAppDirectory.accountLabel(label);
    await this.store.updateAccount(id, key, { label: value });
    return this.oauthDirectory.view(id);
  }
  async removeOAuthAppAccount(id, key) {
    const row = this.oauthDirectory.row(id);
    check(row.accounts?.items.some(item => item.key === key), 404, "账号不存在");
    await this.store.patchOAuthApp(id, current => ({
      ...current,
      accounts: { ...current.accounts, items: current.accounts.items.filter(item => item.key !== key) },
      installed: current.accounts.items.some(item => item.key !== key && item.sealedCredential),
    }), { configuration: false });
    await this.store.mutate(data => {
      for (const [server, active] of Object.entries(data.accountPreferences ?? {})) {
        if (active === key && server === `host-${id}`) delete data.accountPreferences[server];
      }
    }, { configuration: false });
    await this.mcp.close(id);
    return this.oauthDirectory.view(id);
  }
  async setOAuthAppActiveAccount(id, key) {
    const row = this.oauthDirectory.row(id);
    check(row.accounts?.items.some(item => item.key === key), 404, "账号不存在");
    await this.store.mutate(data => { data.accountPreferences ??= {}; data.accountPreferences[`host-${id}`] = key; }, { configuration: false });
    return this.oauthDirectory.view(id);
  }
  /**
   * Which labelled account a Bot uses: an explicit choice, otherwise the
   * oldest connected one, so a fresh consent is usable without extra setup.
   */
  activeAccount(id) {
    const row = this.store.findOAuthApp(id);
    const items = row?.accounts?.items ?? [];
    const key = this.store.data.accountPreferences?.[`host-${id}`];
    if (items.some(item => item.key === key)) return key;
    return items.filter(item => item.sealedCredential).sort((a, b) => (a.connectedAt ?? 0) - (b.connectedAt ?? 0))[0]?.key;
  }
  accounts() {
    return (this.store.data.oauthApps ?? []).map(row => ({ serverIdentifier: `host-${row.id}`, id: numericIdOf(row.id),
      accounts: (row.accounts?.items ?? []).map(({ sealedCredential, ...rest }) => ({ ...rest, hasToken: Boolean(sealedCredential) })) }));
  }
  /**
   * Directory entries in the connected-app list. Only an authenticated account
   * with at least one enabled tool is "connected"; anything else is needs_auth.
   */
  directoryServers(origin) {
    return findOAuthAppRows(this).filter(({ state }) => state).map(({ entry }) => {
      const row = this.store.findOAuthApp(entry.id);
      const preview = this.preview(entry.id, { origin });
      return {
        id: numericIdOf(entry.id),
        name: entry.id,
        serverIdentifier: identifier(row),
        rowServerIdentifier: identifier(row),
        pluginId: numericIdOf(entry.id),
        accountKey: this.activeAccount(entry.id) ?? "default",
        singleAccount: false,
        transport: "http",
        url: row.url,
        toolCount: (row.tools ?? []).filter(tool => !(row.disabledTools ?? []).includes(tool.name)).length,
        disabledToolCount: (row.disabledTools ?? []).length,
        isTeamServer: false,
        customInstructions: row.customInstructions,
        status: preview.status === "connected" ? "connected" : "needsAuth",
        ...(preview.statusDetail ? { statusDetail: preview.statusDetail } : {}),
        accounts: row.accounts.items.map(({ sealedCredential, ...rest }) => ({ ...rest, hasToken: Boolean(sealedCredential) })),
        activeAccountKey: this.activeAccount(entry.id) ?? null,
      };
    });
  }
  /** The official client's "Tool permissions" switch; writes the same call the Bot runtime honours. */
  oauthAppPermission(id) {
    const row = this.store.data.oauthApps?.find(item => item.id === id);
    return { serverIdentifier: `host-${id}`, serverId: numericIdOf(id), tools: [], disabledTools: [...(row?.disabledTools ?? [])], policy: { tools: {} },
      accounts: (row?.accounts?.items ?? []).map(({ sealedCredential, ...rest }) => ({ ...rest, hasToken: Boolean(sealedCredential) })) };
  }
  async test(id) {
    try {
      const tools = await this.mcp.tools(this.resolve(id).id);
      return {
        ok: true,
        toolCount: tools.length,
        tools: tools.map(({ name, description }) => ({ name, description })),
      };
    } catch {
      await this.store.update(
        this.resolve(id),
        (row) => {
          row.connectionStatus = "error";
        },
        { configuration: false },
      );
      return {
        ok: false,
        toolCount: 0,
        tools: [],
        error: "MCP 服务无法连接或需要授权，请检查服务配置",
      };
    }
  }
  async route(role, method, path, input, origin, actor) {
    const prefix =
      role === "admin" ? "/admin/api/connectors" : "/local/connectors";
    check(
      path === prefix || path.startsWith(prefix + "/"),
      404,
      "连接器路由不存在",
    );
    const parts = path.slice(prefix.length).split("/").filter(Boolean);
    check(parts.length <= 2, 404, "连接器路由不存在");
    if (!parts.length && method === "GET")
      return {
        connectors: this.store.data.connectors
          .filter((row) => role === "admin" || row.enabled)
          .map((row) => this.store.public(row)),
        // The callback is shown even when it falls back to loopback; the status says why it will be refused.
        redirectUri: this.oauthDirectory.list({ origin, deployOrigin: this.oauth.deployOrigin() }).redirectUri,
        deploy: this.oauthDirectory.deployStatus({ origin, deployOrigin: this.oauth.deployOrigin() }),
        ...(role === "admin" ? { oauthApps: this.store.data.oauthApps.map(row => this.oauthDirectory.view(row.id)),
          categories: this.oauthDirectory.list({ origin, deployOrigin: this.oauth.deployOrigin() }).categories } : {}),
      };
    if (!parts.length && method === "POST") {
      check(role === "admin", 403, "仅管理员可以添加连接器");
      return this.store.save(input);
    }
    check(parts.length > 0, 405, "不支持此操作");
    const row = this.resolve(parts[0]);
    check(role === "admin" || row.enabled, 404, "连接器不存在");
    if (row.oauthApp) return this.oauthAppRoute(role, method, row, parts, input, origin, actor);
    if (parts.length === 1) {
      if (method === "GET") return this.store.public(row);
      check(role === "admin", 403, "仅管理员可以修改连接器定义");
      check(!row.pluginId, 409, 'Update this application by importing its package');
      if (method === "PUT") {
        const result = await this.store.save(input, row.id);
        await this.mcp.close(row.id);
        return result;
      }
      if (method === "DELETE") {
        await this.disconnect(row.id);
        await this.store.mutate((data) => {
          data.connectors = data.connectors.filter(
            (item) => item.id !== row.id,
          );
        });
        return { ok: true };
      }
    }
    check(method === "POST", 405, "不支持此操作");
    if (parts[1] === "authorize")
      return this.authorize(row.id, input, origin, actor);
    if (parts[1] === "disconnect") return this.disconnect(row.id);
    if (parts[1] === "test") return this.test(row.id);
    check(false, 404, "连接器操作不存在");
  }
  async original(method, args = {}, origin, actor) {
    if (method === "listOAuthApps")
      return this.oauthDirectory.list({ origin, deployOrigin: this.oauth.deployOrigin(), locale: args.locale });
    if (method === "addOAuthApp") {
      const before = this.store.data.oauthApps.some(row => row.id === args.appId);
      return this.oauthDirectory.add(args.appId).then(result => ({ created: !before, app: result.app }));
    }
    if (method === "removeOAuthApp") return this.oauthDirectory.remove(args.appId);
    if (method === "getOAuthApp") return this.oauthDirectory.view(args.appId);
    if (method === "setOAuthAppTool")
      return this.oauthDirectory.add(args.appId).then(() => this.oauthDirectory.setTool(args.appId, args.toolName, args.enabled));
    if (method === "setOAuthAppClient")
      // Configuring the client implies the user kept the entry: make sure it is in the list.
      return this.oauthDirectory.add(args.appId).then(() => this.setOAuthAppClient(args.appId, args));
    if (method === "setOAuthAppToken") return this.setOAuthAppToken(args.appId, args.token);
    if (method === "renameOAuthAppAccount") return this.renameOAuthAppAccount(args.appId, args.accountKey, args.label);
    if (method === "removeOAuthAppAccount") return this.removeOAuthAppAccount(args.appId, args.accountKey);
    if (method === "setOAuthAppActiveAccount") return this.setOAuthAppActiveAccount(args.appId, args.accountKey);
    if (method === "getMcpState")
      return { servers: [...this.state().servers.filter(server => !findOAuthApp(server.name)), ...this.directoryServers(origin)] };
    if (method === "getMcpCatalog") return this.catalog();
    if (method === "getEffectiveMcpPlugins") return this.effective();
    if (method === "getMcpPluginLogo") {
      check(typeof args.url === "string", 400, "图标地址无效");
      return this.store.data.connectors.some(
        (row) => row.iconDataUrl === args.url,
      )
        ? { dataUrl: args.url }
        : null;
    }
    const row = this.resolve(
      args.serverId ?? args.entryId ?? args.pluginId ?? "",
    );
    check(row.enabled, 404, "连接器不存在");
    if (method === "installMcpEntry" || method === "updateMcpPluginInstall") {
      const pluginValues = args.values ? { ...args.values } : {};
      if (!row.pluginFields?.some((field) => field.key === "secret")) {
        delete pluginValues.secret;
      }
      if (
        ["none", "bearer", "api-key"].includes(row.auth.type) &&
        (!row.credential || args.values?.secret)
      ) {
        await this.authorize(
          row.id,
          { secret: args.values?.secret, values: pluginValues },
          origin,
          actor,
        );
      } else if (row.pluginId && row.pluginRuntime !== "remote-mcp") {
        await this.plugins.configure(row.pluginId, pluginValues, { install: true });
      } else {
        await this.store.mutate(() => {
          row.installed = true;
        });
      }
      return this.state();
    }
    if (method === "authenticateMcpServer") {
      if (row.oauthApp && row.auth.type === "pending")
        check(false, 409, "此应用由官方客户端负责授权，RokBot Host 暂不能代为完成连接");
      if (row.auth.type !== "oauth2")
        return row.auth.type === "none" || row.credential
          ? { status: "already-authenticated", serverName: row.name }
          : { status: "not-configured", serverName: row.name };
      if (row.credential && !args.forceReauth)
        return { status: "already-authenticated", serverName: row.name };
      return {
        status: "started",
        serverName: row.name,
        ...(await this.authorize(row.id, {}, origin, actor)),
      };
    }
    if (
      ["removeMcpAccount", "removeMcpServer", "uninstallMcpPlugin"].includes(
        method,
      )
    ) {
      await this.disconnect(row.id);
      return method === "removeMcpServer"
        ? { removed: true, state: this.state() }
        : method === "uninstallMcpPlugin"
          ? { removed: true, state: this.state() }
          : this.state();
    }
    if (method === "renameMcpAccount") {
      check(false, 400, "当前 Host 使用单一共享授权，不支持添加或重命名账户");
    }
    if (method === "setMcpCustomInstructions") {
      check(
        typeof args.instructions === "string" &&
          args.instructions.length <= 16000,
        400,
        "指令长度无效",
      );
      await this.store.mutate(() => {
        row.customInstructions = args.instructions;
      });
      return this.state();
    }
    if (method === "listMcpServerTools" || method === "toggleMcpToolDisabled") {
      if (method === "toggleMcpToolDisabled") {
        check(
          typeof args.toolName === "string" &&
            row.tools.some((t) => t.name === args.toolName),
          404,
          "工具不存在",
        );
        await this.store.mutate(() => {
          const isDisabling = !row.disabledTools.includes(args.toolName);
          row.disabledTools = isDisabling
            ? [...row.disabledTools, args.toolName]
            : row.disabledTools.filter((n) => n !== args.toolName);
          if (isDisabling && row.toolPolicy?.tools) {
            delete row.toolPolicy.tools[args.toolName];
          }
        });
      }
      const tools = await this.mcp.tools(row.id);
      return tools.map((tool) => ({
        name: tool.name,
        description: tool.description ?? "",
        inputSchema: tool.inputSchema,
        isDisabled: row.disabledTools.includes(tool.name),
      }));
    }
    check(false, 404, "连接器方法不存在");
  }
  /** `statusOnly`: the caller may look at connectors but not start an authorization (a member). */
  mobile(method, args = {}, origin, actor, { statusOnly = false } = {}) {
    return mobileRpc(this, method, args, origin, actor, { statusOnly });
  }
  async internal(method, args = {}) {
    if (method === 'sync-skills') return this.plugins?.syncResult() ?? [];
    if (method === "runtime") return this.runtime();
    if (method === "catalog") return this.catalog();
    if (method === "effective") return this.effective();
    if (method === "list-tools") {
      check(
        Array.isArray(args.identifiers) && args.identifiers.length <= 100,
        400,
        "服务列表无效",
      );
      return Promise.all(
        args.identifiers.map(async (id) => {
          const row = this.resolve(id);
          let tools = [],
            status = "needsAuth";
          const accountKey = row.oauthApp ? this.activeAccount(row.id) : undefined;
          const accounts = row.oauthApp ? row.accounts.items.filter(item => item.sealedCredential) : [];
          if (row.auth.type === "none" || row.credential || accounts.length) {
            try {
              tools = await this.mcp.tools(row.id, { accountKey });
              status = "connected";
            } catch {
              status = "error";
            }
          }
          if (row.oauthApp) {
            // Already classified at build time; discovery belongs to the connect step.
            if (!tools.length) tools = (row.builtinPending ? [] : this.store.oauthAppTools(row.id));
            tools = tools.filter(tool => !(row.disabledTools ?? []).includes(tool.name));
          }
          return {
            serverIdentifier: identifier(row),
            rowServerIdentifier: identifier(row),
            accountLabel: "default",
            status,
            tools: (args.includeDisabled
              ? tools
              : tools.filter((t) => !row.disabledTools.includes(t.name))
            ).map((t) => ({
              name: `${identifier(row)}-${t.name}`,
              toolName: t.name,
              providerIdentifier: identifier(row),
              clientKey: identifier(row),
              description: t.description,
              inputSchema: t.inputSchema,
              ...(t.annotations
                ? { annotationsJson: JSON.stringify(t.annotations) }
                : {}),
            })),
          };
        }),
      );
    }
    if (method === "instructions")
      return Object.fromEntries(
        this.store.data.connectors
          .filter((r) => r.installed && r.enabled)
          .map((r) => [identifier(r), r.customInstructions]),
      );
    if (method === "original")
      return this.original(args.method, args.args ?? {});
    if (method === "call") {
      check(typeof args.toolName === "string", 400, "工具名称无效");
      const row = this.resolve(args.serverIdentifier);
      const prefix = `${identifier(row)}-`;
      return this.mcp.call(
        row.id,
        args.toolName.startsWith(prefix)
          ? args.toolName.slice(prefix.length)
          : args.toolName,
        args.args,
        // Sessions are per account, so a labelled account can be selected per call.
        { accountKey: row.oauthApp ? (args.accountKey ?? this.activeAccount(row.id)) : undefined },
      );
    }
    check(false, 404, "内部连接器方法不存在");
  }
}
