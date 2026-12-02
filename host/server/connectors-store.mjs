import {
  randomBytes,
  createCipheriv,
  createDecipheriv,
  createHash,
} from "node:crypto";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { check } from "./security.mjs";
import { readJson, writePrivate } from "./storage.mjs";
import { oauthAppDefinitions, OAUTH_PROVIDERS } from "./oauth-app-catalog.mjs";

// Directory entries are not standalone connectors: they are listed by
// OAuthAppDirectory and resolved through oauthAppDefinitions.
const OAUTH_APP_IDS = new Set(oauthAppDefinitions.flatMap(app => app.entries.map(entry => String(entry.id))));
const accountKey = value => {
  check(typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,31}$/.test(value), 400, "账号标识无效");
  return value;
};
export const isOAuthAppId = id => typeof id === "string" && OAUTH_APP_IDS.has(id);
const emptyAccounts = () => ({ next: 1, items: [] });
const sealAccounts = (seal, accounts) => ({
  next: accounts?.next ?? 1,
  items: (accounts?.items ?? []).map(({ credential, ...rest }) => ({ ...rest, credential: credential === undefined ? undefined : seal(credential) })),
});
const unsealAccounts = (unseal, sealed) => ({
  next: sealed?.next ?? 1,
  items: (sealed?.items ?? []).map(({ credential, ...rest }) => ({ ...rest, credential: credential === undefined ? undefined : unseal(credential) })),
});

export const connectorId = (value) => {
  check(
    typeof value === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(value),
    400,
    "连接器 ID 格式无效",
  );
  return value;
};
export const numericId = (id) =>
  (
    BigInt(
      `0x${createHash("sha256").update(`host-connector:${id}`).digest("hex").slice(0, 7)}`,
    ) + 1n
  ).toString();
const text = (value, maximum, label) => {
  check(
    typeof value === "string" &&
      value.length <= maximum &&
      !/[\0\r\n]/.test(value),
    400,
    `${label}格式无效`,
  );
  return value.trim();
};
export function connectorUrl(value, label = "服务地址") {
  let url;
  try {
    url = new URL(text(value, 2048, label));
  } catch {
    check(false, 400, `${label}格式无效`);
  }
  check(
    ["http:", "https:"].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      ![
        "169.254.169.254",
        "metadata.google.internal",
        "100.100.100.200",
      ].includes(url.hostname),
    400,
    `${label}须为不含凭证或查询参数的 HTTP(S) 地址`,
  );
  return url.href;
}
export function validateConnector(input, previous) {
  check(
    input && typeof input === "object" && !Array.isArray(input),
    400,
    "连接器定义无效",
  );
  const id = connectorId(input.id ?? previous?.id);
  check(!previous || previous.id === id, 400, "连接器 ID 不能修改");
  const name = text(input.name, 100, "名称");
  check(name, 400, "名称不能为空");
  const description = input.description ?? "";
  check(
    typeof description === "string" &&
      description.length <= 2000 &&
      !description.includes("\0"),
    400,
    "说明格式无效",
  );
  const transport = input.transport ?? "streamable-http";
  check(["streamable-http", "sse"].includes(transport), 400, "传输类型无效");
  const url = connectorUrl(input.url);
  const auth = input.auth ?? { type: "none" };
  check(
    ["none", "bearer", "api-key", "oauth2", "pending"].includes(auth.type),
    400,
    "授权类型无效",
  );
  const nextAuth = { type: auth.type };
  if (auth.type === "api-key") {
    nextAuth.headerName = text(auth.headerName, 80, "API Key Header");
    check(
      /^[a-zA-Z][a-zA-Z0-9-]*$/.test(nextAuth.headerName) &&
        !/^(host|cookie|connection|content-length|content-type|accept|origin|proxy-.+|mcp-.+)$/i.test(
          nextAuth.headerName,
        ),
      400,
      "API Key Header 不可覆盖传输头",
    );
  }
  // OAuth 2.1 servers publish their endpoints through protected resource
  // metadata; the client learns them at connect time instead of storing them.
  const discovery = auth.discovery === true;
  check(!discovery || input.kind !== "oauth-app", 400, "目录应用由 Host 提供端点");
  nextAuth.discovery = discovery;
  if (auth.type === "oauth2" && !discovery) {
    nextAuth.authorizationUrl = connectorUrl(auth.authorizationUrl, "授权地址");
    nextAuth.tokenUrl = connectorUrl(auth.tokenUrl, "Token 地址");
    nextAuth.clientId = text(auth.clientId, 512, "Client ID");
    check(nextAuth.clientId || discovery, 400, "Client ID 不能为空");
    nextAuth.scopes = auth.scopes ?? [];
    check(
      Array.isArray(nextAuth.scopes) &&
        nextAuth.scopes.length <= 50 &&
        nextAuth.scopes.every(
          (s) =>
            typeof s === "string" &&
            /^[\x21\x23-\x5B\x5D-\x7E]{1,200}$/.test(s),
        ),
      400,
      "Scopes 格式无效",
    );
    if (auth.resource)
      nextAuth.resource = connectorUrl(auth.resource, "Resource");
    if (auth.issuer) nextAuth.issuer = connectorUrl(auth.issuer, "Issuer");
  }
  if (auth.type === "pending") {
    nextAuth.provider = text(auth.provider ?? "first-party", 80, "授权方式");
  }
  const iconDataUrl = input.iconDataUrl ?? null;
  check(
    iconDataUrl === null ||
      (typeof iconDataUrl === "string" &&
        iconDataUrl.length < 400_000 &&
        /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/.test(
          iconDataUrl,
        )),
    400,
    "图标须为 PNG/JPEG/WebP data URL",
  );
  return {
    id,
    name,
    description,
    transport,
    url,
    auth: nextAuth,
    enabled: input.enabled !== false,
    iconDataUrl,
    installed: previous?.installed ?? false,
    customInstructions: previous?.customInstructions ?? "",
    disabledTools: previous?.disabledTools ?? [],
    toolPolicy: previous?.toolPolicy
      ? structuredClone(previous.toolPolicy)
      : { tools: {} },
    credential:
      previous?.url === url &&
      JSON.stringify(previous.auth) === JSON.stringify(nextAuth)
        ? previous.credential
        : undefined,
    clientSecret: auth.type === "oauth2" ? previous?.clientSecret : undefined,
    updatedAt: Date.now(),
    tools: [],
    connectionStatus: "unchecked",
  };
}
export class ConnectorStore {
  constructor(dataDir) {
    this.directory = join(dataDir, "connectors");
    this.filename = join(this.directory, "catalog.json");
    this.tail = Promise.resolve();
  }
  async load() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const keyFile = join(this.directory, "encryption.key");
    try {
      this.key = await readFile(keyFile);
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
      this.key = randomBytes(32);
      try {
        await writeFile(keyFile, this.key, { flag: "wx", mode: 0o600 });
      } catch (e) {
        if (e.code !== "EEXIST") throw e;
        this.key = await readFile(keyFile);
      }
    }
    check(this.key.length === 32, 500, "连接器加密密钥无效");
    const data = await readJson(this.filename, {
      version: 1,
      revision: 0,
      connectors: [],
      states: [],
    });
    // Directory state keeps credentials sealed like every other connector.
    const migrated = (data.oauthApps ?? []).some(row => (row.accounts?.items ?? []).some(item => item.credential !== undefined));
    this.data = migrated ? { ...data, oauthApps: (data.oauthApps ?? []).map(row => ({ ...row,
      accounts: { ...row.accounts, items: (row.accounts?.items ?? []).map(({ credential, ...rest }) => ({
        ...rest, sealedCredential: credential === undefined ? undefined : this.seal(credential) })) } })) } : data;
    if (!Array.isArray(this.data.oauthApps)) this.data.oauthApps = [];
    if (!this.data.accountPreferences || typeof this.data.accountPreferences !== "object") this.data.accountPreferences = {};
    return this;
  }
  seal(value) {
    const iv = randomBytes(12),
      cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const bytes = Buffer.concat([
      cipher.update(JSON.stringify(value)),
      cipher.final(),
    ]);
    return {
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: bytes.toString("base64"),
    };
  }
  unseal(value) {
    if (!value) return null;
    const cipher = createDecipheriv(
      "aes-256-gcm",
      this.key,
      Buffer.from(value.iv, "base64"),
    );
    cipher.setAuthTag(Buffer.from(value.tag, "base64"));
    return JSON.parse(
      Buffer.concat([
        cipher.update(Buffer.from(value.data, "base64")),
        cipher.final(),
      ]),
    );
  }
  mutate(callback, { configuration = true } = {}) {
    const run = this.tail
      .catch(() => {})
      .then(async () => {
        const before = structuredClone(this.data);
        let result;
        try {
          const rows = this.data.oauthApps ?? [];
          this.data.oauthApps = rows.map(row => ({ ...row,
            accounts: row.accounts ? unsealAccounts(value => this.unseal(value), row.accounts) : row.accounts }));
          result = await callback(this.data);
          // Keep the row even when a callback removed its accounts, so `added` stays true.
          this.data.oauthApps = (this.data.oauthApps ?? []).map(row => ({ ...row,
            accounts: sealAccounts(value => this.seal(value), row.accounts) }));
          if (configuration) this.data.revision++;
          await writePrivate(
            this.filename,
            JSON.stringify(this.data, null, 2) + "\n",
          );
        } catch (error) {
          this.data = before;
          throw error;
        }
        await this.onChanged?.();
        return result;
      });
    this.tail = run;
    return run;
  }
  update(row, callback, options) {
    return this.mutate(() => {
      check(this.find(row.id) === row, 409, "连接器配置已改变，请重试");
      return callback(row);
    }, options);
  }
  find(id) {
    const row = this.findConnector(id) ?? this.findOAuthApp(id);
    check(row, 404, "连接器不存在");
    return row;
  }
  findConnector(id) {
    return this.data.connectors.find(
      (c) => c.id === id || numericId(c.id) === id,
    );
  }
  /** Directory entries are synthesised on demand; they are never connector rows. */
  findOAuthApp(id) {
    if (!isOAuthAppId(id)) return undefined;
    const row = this.data.oauthApps.find(item => item.id === id);
    if (!row) return undefined;
    const def = oauthAppDefinitions.flatMap(app => app.entries).find(entry => entry.id === id);
    const auth = row.builtinPending ? { type: "pending", provider: "first-party" }
      : def.discovery ? { type: "oauth2", discovery: true, clientId: row.clientId ?? "", scopes: row.scopes ?? [] }
        : this.oauthProviderAuth(def, row);
    return {
      id: row.id,
      name: typeof def.name === "string" ? def.name : def.name.en,
      description: def.reauthDescription?.en ?? "",
      transport: "streamable-http",
      url: def.server ?? "http://app.invalid/" + row.id,
      auth,
      enabled: true,
      iconDataUrl: def.iconDataUrl ?? null,
      installed: (row.accounts?.items ?? []).some(item => item.sealedCredential),
      customInstructions: row.customInstructions ?? "",
      disabledTools: row.disabledTools ?? [],
      toolPolicy: row.toolPolicy ?? { tools: {} },
      credential: undefined,
      clientSecret: undefined,
      updatedAt: row.updatedAt ?? row.addedAt ?? 0,
      tools: row.tools ?? [],
      connectionStatus: row.connectionStatus ?? "unchecked",
      oauthApp: true,
      accounts: structuredClone(row.accounts ?? emptyAccounts()),
    };
  }
  accounts(row) {
    return row.accounts ?? emptyAccounts();
  }
  /**
   * Directory rows are read outside a mutation, so edits go through an
   * updater that receives the store's current row instead of a stale copy.
   */
  async patchOAuthApp(id, update, options) {
    return this.mutate(data => {
      const index = data.oauthApps?.findIndex(item => item.id === id) ?? -1;
      check(index >= 0, 404, "应用尚未添加");
      const next = update(data.oauthApps[index]);
      data.oauthApps[index] = next;
      return next;
    }, options);
  }
  /** Store-level write for one directory account; credentials are sealed on the way in. */
  async updateAccount(id, key, patch, options) {
    return this.patchOAuthApp(id, row => {
      if (!row.accounts || !Array.isArray(row.accounts.items)) row.accounts = { next: 1, items: [] };
      if (key === null) {
        const next = { ...row };
        for (const [name, value] of Object.entries(patch)) if (name !== "credential") next[name] = value;
        return next;
      }
      const index = row.accounts.items.findIndex(item => item.key === key);
      check(index >= 0, 404, "账号不存在");
      const account = { ...row.accounts.items[index] };
      for (const [name, value] of Object.entries(patch)) {
        if (name === "credential") account.sealedCredential = value === undefined || value === null ? undefined : this.seal(value);
        else if (name === "sealedCredential") account.sealedCredential = value;
        else account[name] = value;
      }
      if (patch.credential !== undefined && patch.credential !== null) account.connectedAt = Date.now();
      const items = [...row.accounts.items];
      items[index] = account;
      return { ...row, accounts: { ...row.accounts, items } };
    }, options);
  }
  oauthProviderAuth(def, row) {
    const provider = OAUTH_PROVIDERS[def.provider];
    check(provider, 500, "应用目录缺少授权端点");
    return {
      type: "oauth2",
      authorizationUrl: provider.authorizationUrl,
      tokenUrl: provider.tokenUrl,
      authorizationParams: provider.authorizationParams,
      clientId: row.clientId ?? "unconfigured",
      scopes: row.scopes ?? [...(def.readScopes ?? [])],
    };
  }
  /** Directory entries without a consent round-trip still expose their declared tools. */
  oauthAppTools(id) {
    const row = this.data.oauthApps?.find(item => item.id === id);
    if (!row) return [];
    const def = oauthAppDefinitions.flatMap(app => app.entries).find(entry => entry.id === id);
    return (def?.tools ?? []).map(tool => ({
      name: tool.name,
      description: typeof tool.description === "string" ? tool.description : tool.description?.en ?? "",
      inputSchema: tool.inputSchema ?? { type: "object", properties: {} },
    }));
  }
  accountCredential(account) {
    return account?.sealedCredential ? this.unseal(account.sealedCredential) : null;
  }
  public(row) {
    const {
      credential,
      clientSecret,
      pluginConfiguration,
      disabledTools,
      toolPolicy,
      accounts,
      ...visible
    } = row;
    const token = this.unseal(credential);
    if (accounts) {
      const items = accounts.items.map(({ sealedCredential, ...rest }) => ({ ...rest,
        hasCredential: Boolean(sealedCredential), connected: Boolean(sealedCredential) }));
      const connected = items.filter(item => item.connected).length;
      return { ...visible, hasCredential: connected > 0, accounts: items,
        auth: { type: row.auth.type, hasClientSecret: Boolean(clientSecret), hasClientId: Boolean(row.auth.clientId) },
        authorizationStatus: !row.installed ? "disconnected" : connected ? "connected" : items.length ? "needs_auth" : "disconnected",
        connectedCount: connected,
        toolCount: (row.tools ?? []).length,
        enabledToolCount: (row.tools ?? []).filter(tool => !(row.disabledTools ?? []).includes(tool.name)).length,
        tools: row.tools ?? [] };
    }
    return {
      ...visible,
      hasCredential: Boolean(token),
      auth: { ...row.auth, hasClientSecret: Boolean(clientSecret) },
      authorizationStatus: !row.installed
        ? "disconnected"
        : row.auth.type === "none"
          ? "connected"
          : token
            ? "connected"
            : "needs_auth",
      toolCount: row.tools?.length ?? 0,
      tools: row.tools ?? [],
    };
  }
  async save(input, id) {
    return this.mutate((data) => {
      const previous = id ? this.find(id) : null;
      check(
        previous || data.connectors.length < 100,
        400,
        "连接器数量最多100个",
      );
      const row = validateConnector(input, previous);
      check(!isOAuthAppId(row.id) || previous?.oauthApp === true, 409, "该 ID 已被应用目录占用");
      check(
        previous ||
          !data.connectors.some(
            (c) => c.id === row.id || numericId(c.id) === numericId(row.id),
          ),
        409,
        "连接器 ID 已存在",
      );
      if ("clientSecret" in (input.auth ?? {})) {
        const secret = text(input.auth.clientSecret, 8192, "Client Secret");
        row.clientSecret = secret ? this.seal(secret) : undefined;
      }
      if (previous) data.connectors[data.connectors.indexOf(previous)] = row;
      else data.connectors.push(row);
      return this.public(row);
    });
  }
}
