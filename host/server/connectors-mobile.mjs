import { check } from "./security.mjs";
import { numericId } from "./connectors-store.mjs";
import { findOAuthApp, OAUTH_APPS } from "./oauth-app-catalog.mjs";

/** Directory cards keep the catalogue's numeric id so a client can add or connect them. */
function mobileDirectoryCard(service, entry) {
  const state = service.store.data.oauthApps.find(row => row.id === entry.id);
  return {
    id: numericId(entry.id),
    name: typeof entry.name === 'string' ? entry.name : entry.name.en,
    displayName: typeof entry.name === 'string' ? entry.name : entry.name.en,
    description: entry.reauthDescription?.en ?? '',
    status: 1,
    isPublished: false,
    isDeprecated: false,
    tags: [entry.category],
    curatedCategoryKeys: ['Host'],
    createdAt: String(state?.addedAt ?? 0),
    updatedAt: String(state?.updatedAt ?? 0),
    gitUrl: '',
    fullRef: entry.id,
    skills: [],
    subagents: [],
    hooks: [],
    rules: [],
    commands: [],
    mcpServers: [{ name: entry.id, description: entry.reauthDescription?.en ?? '' }],
    variables: entry.discovery || entry.builtinPending ? { type: 'object', properties: {} } : {
      type: 'object',
      properties: {
        secret: { type: 'string', title: 'OAuth Client ID', writeOnly: true },
        OAUTH_CLIENT_SECRET: { type: 'string', title: 'OAuth Client Secret', writeOnly: true },
      },
    },
  };
}
function directoryPluginCards(service) {
  return OAUTH_APPS.flatMap(app => app.entries).map(entry => mobileDirectoryCard(service, entry));
}

export const mobileConnectorMethods = new Set([
  "ListMarketplaces",
  "GetPluginDetails",
  "ListMarketplacePlugins",
  "ListPrivateMarketplacePlugins",
  "GetEffectiveUserPlugins",
  "InstallUserPlugin",
  "UpdateUserPlugin",
  "UpdateUserPluginVariables",
  "UpdateUserPluginInstall",
  "UninstallUserPlugin",
  "GetAvailableMcpServers",
  "ValidateMcpOAuthTokens",
  "ListSandMcpTools",
  "RenameMcpOAuthAccount",
  "DeleteMcpOAuthAccount",
  "CheckHttpMcpStatus",
  "CompleteMcpOAuth",
  "GetGrokBotMcpToolPermissions",
  "SetGrokBotMcpToolPermissions",
  "ListPublicGrokBotMarketplaceListings",
  "GetTeamPluginPopularity",
]);
const identifier = (row) => `host-${row.id}`;
export function mobilePlugin(row) {
  const secret = ["bearer", "api-key"].includes(row.auth.type);
  return {
    id: numericId(row.id),
    name: row.name,
    displayName: row.name,
    description: row.description,
    ...(row.iconDataUrl ? { logoUrl: row.iconDataUrl } : {}),
    status: 1,
    isPublished: false,
    isDeprecated: false,
    tags: [],
    curatedCategoryKeys: ["Host"],
    createdAt: String(row.updatedAt),
    updatedAt: String(row.updatedAt),
    gitUrl: "",
    fullRef: row.id,
    skills: row.bundledSkills ?? [],
    subagents: [],
    hooks: [],
    rules: [],
    commands: [],
    mcpServers: [{ name: row.name, description: row.description }],
    variables: {
      type: "object",
      properties: row.pluginFields?.length ? Object.fromEntries(row.pluginFields.map(field => [field.key, {
        type: 'string', title: field.name.en, writeOnly: field.secret,
      }])) : secret
        ? {
            secret: {
              type: "string",
              title: row.auth.type === "bearer" ? "Bearer Token" : "API Key",
              writeOnly: true,
            },
          }
        : {},
      required: row.pluginFields?.length ? row.pluginFields.filter(field => field.required && !row.pluginConfiguredKeys?.includes(field.key)).map(field => field.key) : secret && !row.credential ? ["secret"] : [],
    },
  };
}
const VALID_TOOL_PERMS = new Set([
  "UNSPECIFIED",
  "BLOCKED",
  "ALWAYS_ALLOW",
  "NEEDS_APPROVAL",
]);

function normalizePermissionValue(raw) {
  check(typeof raw === "string" && raw.length > 0, 400, "工具权限无效");
  const normalized = raw
    .trim()
    .toUpperCase()
    .replace(/^GROK_BOT_TOOL_PERMISSION_/, "");
  check(VALID_TOOL_PERMS.has(normalized), 400, "工具权限无效");
  return normalized;
}

function buildServerPolicyResponse(row) {
  const stored = row.toolPolicy ?? {};
  const tools = {};
  if (stored.tools && typeof stored.tools === "object") {
    for (const [k, v] of Object.entries(stored.tools)) {
      if (
        v === "GROK_BOT_TOOL_PERMISSION_ALWAYS_ALLOW" ||
        v === "GROK_BOT_TOOL_PERMISSION_NEEDS_APPROVAL"
      ) {
        tools[k] = v;
      }
    }
  }
  const policy = { tools };
  if (stored.reads) policy.reads = stored.reads;
  if (stored.writes) policy.writes = stored.writes;
  return {
    serverId: String(numericId(row.id)),
    disabledTools: [...(row.disabledTools ?? [])],
    policy,
  };
}

export async function mobileRpc(service, method, args, origin, actor, { statusOnly = false } = {}) {
  check(mobileConnectorMethods.has(method), 404, "连接器方法不存在");
  const all = service.store.data.connectors.filter((row) => row.enabled);
  const installed = all.filter((row) => row.installed);
  if (method === "ListMarketplaces") return { marketplaces: [] };
  if (method === "ListPublicGrokBotMarketplaceListings")
    return {
      featuredListings: [],
      listings: [],
      allCategoriesOrder: [],
      nextPageToken: "",
    };
  if (method === "GetTeamPluginPopularity") return { counts: [] };
  if (method === "GetPluginDetails") {
    const id = String(args.pluginId);
    if (!service.store.data.connectors.some(row => row.id === id || numericId(row.id) === id)) {
      const entry = findOAuthApp(id)?.entry;
      check(entry, 404, "应用不存在");
      return { plugin: mobileDirectoryCard(service, entry) };
    }
    return { plugin: mobilePlugin(service.resolve(id)) };
  }
  if (method === "ListMarketplacePlugins")
    return { plugins: [...all.map(mobilePlugin), ...directoryPluginCards(service)], hasMore: false };
  if (method === "ListPrivateMarketplacePlugins")
    return { plugins: [], hasMore: false };
  if (method === "GetEffectiveUserPlugins")
    return {
      plugins: installed.map((row) => ({
        plugin: mobilePlugin(row),
        isEnabled: true,
        isTeamRequired: false,
        installMode: "EFFECTIVE_PLUGIN_INSTALL_MODE_USER",
        hasTeamConfiguredVariables: false,
        configuredVariableKeys:
          row.pluginFields?.length ? row.pluginConfiguredKeys ?? [] : row.credential && ["bearer", "api-key"].includes(row.auth.type)
            ? ["secret"]
            : [],
      })),
      marketplaces: [],
    };
  if (
    method === "InstallUserPlugin" ||
    method === "UpdateUserPlugin" ||
    method === "UpdateUserPluginVariables"
  ) {
    const target = service.resolve(String(args.pluginId));
    if (target.oauthApp) {
      // Adding a directory card is the same as installing it; connecting is a separate step.
      await service.oauthDirectory.add(target.id);
      const values = args.variables ?? {};
      if (findOAuthApp(target.id).entry.discovery) return {};
      const clientId = typeof values.secret === "string" ? values.secret
        : typeof values.OAUTH_CLIENT_ID === "string" ? values.OAUTH_CLIENT_ID : undefined;
      if (clientId) await service.setOAuthAppClient(target.id, { clientId, clientSecret: values.OAUTH_CLIENT_SECRET });
      return {};
    }
    await service.original(
      "installMcpEntry",
      { entryId: String(args.pluginId), values: args.variables ?? {} },
      origin,
      actor,
    );
    return {};
  }
  if (method === "UpdateUserPluginInstall") {
    await service.original(
      "updateMcpPluginInstall",
      { entryId: String(args.pluginId), values: args.variables ?? {} },
      origin,
      actor,
    );
    return {};
  }
  if (method === "UninstallUserPlugin") {
    await service.disconnect(String(args.pluginId));
    return {};
  }
  if (method === "GetAvailableMcpServers")
    return {
      servers: installed.map((row) => ({
        id: Number(numericId(row.id)),
        name: row.name,
        enabled: true,
        isTeamServer: false,
        type: row.transport === "sse" ? "sse" : "http",
        url: row.url,
        hasStaticCredentialHeaders:
          row.auth.type === "none" ||
          (["bearer", "api-key"].includes(row.auth.type) &&
            Boolean(row.credential)),
        args: [],
        pluginId: numericId(row.id),
        // Expose per-tool permission toggles in ConnectorToolPermissionsGroup (fn[36342] hides 'grok')
        // while keeping OAuth accounts suppressed for non-OAuth connectors via hasStaticCredentialHeaders.
        servedBy: "MCP_SERVED_BY_USER",
        serverIdentifier: identifier(row),
        userHasAccessToken: row.auth.type === "none" || Boolean(row.credential),
        isUnseen: false,
        isRequired: false,
        managedByTeamPluginPolicy: false,
        disabledByTeamAdminPolicy: false,
        accounts: [
          {
            accountKey: "default",
            serverIdentifier: identifier(row),
            userHasAccessToken:
              row.auth.type === "none" || Boolean(row.credential),
          },
        ],
      })),
    };
  if (method === "ListSandMcpTools")
    return {
      servers: await service.internal("list-tools", {
        identifiers: args.serverIdentifiers?.length
          ? args.serverIdentifiers
          : installed.map(identifier),
        includeDisabled: true,
      }),
    };
  if (method === "GetGrokBotMcpToolPermissions")
    return {
      servers: [...installed.map((row) => buildServerPolicyResponse(row)),
        ...(service.store.data.oauthApps ?? []).map(row => service.oauthAppPermission(row.id))],
    };
  if (method === "SetGrokBotMcpToolPermissions") {
    const row = service.resolve(String(args.serverId ?? ""));
    check(row.enabled, 404, "连接器不存在");
    if (row.oauthApp) {
      check(args.tools && typeof args.tools === "object" && !Array.isArray(args.tools), 400, "工具权限无效");
      for (const [name, rawPerm] of Object.entries(args.tools)) {
        const perm = normalizePermissionValue(rawPerm);
        if (perm === "BLOCKED") await service.oauthDirectory.setTool(row.id, name, false);
        else if (perm !== "UNSPECIFIED") await service.oauthDirectory.setTool(row.id, name, true);
      }
      return { server: service.oauthAppPermission(row.id) };
    }
    await service.store.update(
      row,
      () => {
        const disabled = new Set(row.disabledTools ?? []);
        const prevPolicy = row.toolPolicy ?? {};
        const nextPolicy = {
          tools: { ...(prevPolicy.tools ?? {}) },
          ...(prevPolicy.reads ? { reads: prevPolicy.reads } : {}),
          ...(prevPolicy.writes ? { writes: prevPolicy.writes } : {}),
        };
        if (args.tools !== undefined) {
          check(
            args.tools &&
              typeof args.tools === "object" &&
              !Array.isArray(args.tools),
            400,
            "工具权限无效",
          );
          for (const [name, rawPerm] of Object.entries(args.tools)) {
            check(typeof name === "string" && name.length > 0 && name.length <= 200, 400, "工具名称无效");
            const perm = normalizePermissionValue(rawPerm);
            delete nextPolicy.tools[name];
            if (perm === "BLOCKED") {
              disabled.add(name);
            } else if (perm === "UNSPECIFIED") {
              disabled.delete(name);
            } else {
              disabled.delete(name);
              nextPolicy.tools[name] = `GROK_BOT_TOOL_PERMISSION_${perm}`;
            }
          }
        }
        if (args.reads !== undefined) {
          const perm = normalizePermissionValue(args.reads);
          if (perm === "UNSPECIFIED") delete nextPolicy.reads;
          else nextPolicy.reads = `GROK_BOT_TOOL_PERMISSION_${perm}`;
        }
        if (args.writes !== undefined) {
          const perm = normalizePermissionValue(args.writes);
          if (perm === "UNSPECIFIED") delete nextPolicy.writes;
          else nextPolicy.writes = `GROK_BOT_TOOL_PERMISSION_${perm}`;
        }
        row.disabledTools = [...disabled];
        row.toolPolicy = nextPolicy;
      },
      { configuration: false },
    );
    return { server: buildServerPolicyResponse(row) };
  }
  if (method === "ValidateMcpOAuthTokens") {
    const targets =
      args.targets ??
      (args.serverUrls ?? []).map((serverUrl) => ({
        serverUrl,
        accountKey: "default",
      }));
    check(Array.isArray(targets) && targets.length <= 100, 400, "服务列表无效");
    return {
      results: targets.map((target) => ({
        serverUrl: target.serverUrl,
        accountKey: target.accountKey ?? "default",
        hasValidToken: installed.some(
          (row) =>
            row.url === target.serverUrl &&
            (row.auth.type === "none" || Boolean(row.credential)),
        ),
      })),
    };
  }
  if (method === "CheckHttpMcpStatus") {
    check(
      Array.isArray(args.serverIds) && args.serverIds.length <= 100,
      400,
      "服务列表无效",
    );
    return {
      statuses: await Promise.all(
        args.serverIds.map(async (id) => {
          const row = service.resolve(String(id)),
            hasToken = row.auth.type === "none" || Boolean(row.credential);
          let authUrl;
          // Starting an authorization configures the plugin and, once completed, replaces the
          // credential every user's Bots share. A status check by a member only reports.
          if (!statusOnly && row.auth.type === "oauth2" && (!hasToken || args.forceReauth))
            authUrl = (await service.authorize(row.id, {}, origin, actor))
              .authorizationUrl;
          return {
            id: Number(numericId(row.id)),
            isAvailable: true,
            requiresAuth: row.auth.type !== "none",
            hasValidToken: hasToken,
            ...(authUrl ? { authUrl } : {}),
          };
        }),
      ),
    };
  }
  if (method === "DeleteMcpOAuthAccount") {
    await service.disconnect(String(args.serverId));
    return {};
  }
  if (method === "RenameMcpOAuthAccount")
    check(false, 400, "此 Host 使用单一共享授权，不支持重命名账户");
  if (method === "CompleteMcpOAuth") {
    await service.oauth.complete(
      new URLSearchParams({
        state: args.stateId ?? "",
        code: args.authorizationCode ?? args.code ?? "",
      }),
    );
    return {};
  }
}
