import { randomBytes, createHash } from "node:crypto";
import { check } from "./security.mjs";
import { findOAuthApp as lookupOAuthApp } from "./oauth-app-catalog.mjs";

const digest = (value) =>
  createHash("sha256").update(value).digest("base64url");
const tokenString = (value) =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= 16384 &&
  !/[\r\n\0]/.test(value);
const callbackPath = "/connectors/oauth/callback";
const accountCounter = accounts => Math.max(1, ...(Array.isArray(accounts?.items) ? accounts.items : [])
  .map(item => Number(String(item.key ?? "").replace(/^a/, "")) || 0)) + 1;
const knownClients = new Map();

export class ConnectorOAuth {
  constructor(
    store,
    { fetcher = fetch, actorActive = () => true, changed = () => {}, deployOrigin = null } = {},
  ) {
    this.store = store;
    this.fetch = fetcher;
    this.actorActive = actorActive;
    this.changed = changed;
    this.deployOrigin = typeof deployOrigin === "function" ? deployOrigin : () => deployOrigin;
    this.refreshes = new Map();
  }
  /** Deployment domain first; a request origin only when it is not loopback. */
  baseOrigin(origin) {
    const deploy = this.deployOrigin();
    if (deploy) return deploy;
    const candidate = String(origin ?? "");
    if (!candidate || /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(candidate)) {
      check(false, 400, "请先配置部署域名（ROKBOT_PUBLIC_URL）后再连接应用");
    }
    return new URL(candidate).origin;
  }
  redirectUri(origin) {
    return new URL(callbackPath, this.baseOrigin(origin)).href;
  }
  /** Authorization server metadata (RFC 8414 / RFC 9728) for OAuth 2.1 servers. */
  async discover(serverUrl) {
    const cached = knownClients.get(serverUrl);
    if (cached && cached.expires > Date.now()) return cached.value;
    if (knownClients.size > 200) knownClients.clear();
    const resource = new URL(serverUrl), candidates = [];
    if (resource.pathname && resource.pathname !== "/")
      candidates.push(new URL(`/.well-known/oauth-protected-resource${resource.pathname}`, resource));
    candidates.push(new URL("/.well-known/oauth-protected-resource", resource));
    let issuer = resource.origin;
    for (const url of candidates) {
      try {
        const response = await this.fetch(url, { headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(10_000) });
        if (!response.ok) continue;
        const meta = JSON.parse((await response.text()).slice(0, 64_000));
        if (Array.isArray(meta.authorization_servers) && typeof meta.authorization_servers[0] === "string") {
          issuer = new URL(meta.authorization_servers[0]).origin;
          break;
        }
      } catch { continue; }
    }
    const url = new URL("/.well-known/oauth-authorization-server", issuer);
    let document;
    try {
      const response = await this.fetch(url, { headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(10_000) });
      check(response.ok, 502, "授权服务元数据不可用");
      document = JSON.parse((await response.text()).slice(0, 64_000));
    } catch {
      check(false, 502, "授权服务元数据不可用");
    }
    check(typeof document.authorization_endpoint === "string" && typeof document.token_endpoint === "string", 502, "授权服务元数据不完整");
    const registration_endpoint = typeof document.registration_endpoint === "string" ? document.registration_endpoint : null;
    const value = { authorizationUrl: document.authorization_endpoint, tokenUrl: document.token_endpoint, registrationUrl: registration_endpoint };
    knownClients.set(serverUrl, { value, expires: Date.now() + 3600_000 });
    return value;
  }
  /** OAuth 2.1 clients typically register themselves; the result stays in the local store. */
  async registerClient(row, redirectUri) {
    check(row.auth.registrationUrl, 400, "此服务不支持动态客户端注册，请填写 Client ID");
    let response;
    try {
      response = await this.fetch(row.auth.registrationUrl, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_name: "RokBot Host", redirect_uris: [redirectUri],
          grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }),
        redirect: "error", signal: AbortSignal.timeout(15_000) });
    } catch {
      check(false, 502, "授权服务连接失败或超时");
    }
    check(response.ok, 502, `客户端注册失败 HTTP ${response.status}`);
    const body = JSON.parse((await response.text()).slice(0, 64_000));
    check(typeof body.client_id === "string" && body.client_id.length <= 512, 502, "客户端注册未返回 Client ID");
    if (row.oauthApp) await this.store.updateAccount(row.id, null, { clientId: body.client_id, clientRegisteredAt: Date.now() });
    return body.client_id;
  }
  async begin(id, origin, actor, returnTo = "client", accountKey) {
    const row = this.store.find(id);
    check(
      row.enabled && row.auth.type === "oauth2",
      400,
      "此连接器未配置 OAuth",
    );
    check(
      actor && ["admin", "client"].includes(returnTo),
      400,
      "授权上下文无效",
    );
    if (row.oauthApp) {
      check(row.accounts.items.length < 10, 400, "每个应用最多连接 10 个账号");
      check(accountKey === undefined || typeof accountKey === "string", 400, "账号标识无效");
      check(accountKey === undefined || /^[a-z0-9][a-z0-9-]{0,31}$/.test(accountKey), 400, "账号标识无效");
    }
    // Without a deployment domain there is no callback to register, so fail before any network call.
    const callbackOrigin = this.baseOrigin(origin);
    let auth = row.auth;
    if (auth.discovery) {
      const metadata = await this.discover(row.url);
      auth = { ...auth, authorizationUrl: metadata.authorizationUrl, tokenUrl: metadata.tokenUrl, registrationUrl: metadata.registrationUrl };
    }
    const redirectUri = new URL(callbackPath, callbackOrigin).href;
    check(auth.clientId && auth.clientId !== "unconfigured" || Boolean(auth.registrationUrl), 400, "请先配置应用的 OAuth Client ID");
    if (!auth.clientId || auth.clientId === "unconfigured") {
      auth = { ...auth, clientId: await this.registerClient({ ...row, auth }, redirectUri) };
    }
    const state = randomBytes(32).toString("base64url"),
      verifier = randomBytes(48).toString("base64url"),
      expiresAt = Date.now() + 10 * 60_000;
    const scopes = this.scopesFor(row);
    await this.store.mutate(
      (data) => {
        data.states = data.states.filter((s) => s.expiresAt > Date.now());
        check(data.states.length < 100, 429, "未完成授权过多");
        data.states.push({
          hash: digest(state),
          expiresAt,
          details: this.store.seal({
            id: row.id,
            verifier,
            redirectUri,
            actor,
            returnTo,
            configRevision: row.updatedAt,
            ...(row.oauthApp ? { accountKey, authorizationUrl: auth.authorizationUrl, tokenUrl: auth.tokenUrl } : {}),
          }),
        });
      },
      { configuration: false },
    );
    const url = new URL(auth.authorizationUrl);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", auth.clientId);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", digest(verifier));
    url.searchParams.set("code_challenge_method", "S256");
    for (const [key, value] of Object.entries(auth.authorizationParams ?? {})) url.searchParams.set(key, value);
    if (scopes.length) url.searchParams.set("scope", scopes.join(" "));
    if (auth.resource) url.searchParams.set("resource", auth.resource);
    return { authorizationUrl: url.href, stateId: state, redirectUri, expiresAt };
  }
  /**
   * Directory entries ask for read scopes only. Write scopes are added once the
   * user enables a tool that needs them, so a first connect stays read-only.
   */
  scopesFor(row) {
    if (!row.oauthApp) return row.auth.scopes ?? [];
    if (row.builtinPending) return row.auth.scopes ?? [];
    const definition = lookupOAuthApp(row.id)?.entry;
    if (!definition) return row.auth.scopes ?? [];
    // Tools are known before the first consent, so the switch state is the source of truth.
    const enabled = new Set((definition.tools ?? []).map(tool => tool.name).filter(name => !(row.disabledTools ?? []).includes(name)));
    const wantsWrite = (definition.tools ?? []).some(tool => tool.tier === "write" && enabled.has(tool.name));
    const scopes = [...(definition.readScopes ?? [])];
    if (wantsWrite) for (const scope of definition.writeScopes ?? []) if (!scopes.includes(scope)) scopes.push(scope);
    return scopes;
  }  
  async exchange(row, params, tokenUrl = row.auth.tokenUrl) {
    const body = new URLSearchParams({
      ...params,
      client_id: row.auth.clientId,
    });
    const secret = this.store.unseal(row.clientSecret);
    if (secret) body.set("client_secret", secret);
    if (row.auth.resource) body.set("resource", row.auth.resource);
    let response;
    try {
      response = await this.fetch(tokenUrl, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      check(false, 502, "授权服务连接失败或超时");
    }
    check(response.ok, 502, `授权服务返回 HTTP ${response.status}`);
    const raw = await response.text();
    check(raw.length <= 64_000, 502, "授权响应过大");
    let result;
    try {
      result = JSON.parse(raw);
    } catch {
      check(false, 502, "授权服务响应格式无效");
    }
    check(
      tokenString(result.access_token) &&
        String(result.token_type).toLowerCase() === "bearer",
      502,
      "授权服务未返回 Bearer 凭证",
    );
    check(
      result.refresh_token === undefined || tokenString(result.refresh_token),
      502,
      "刷新凭证无效",
    );
    const seconds =
      result.expires_in === undefined ? 3600 : Number(result.expires_in);
    check(
      Number.isFinite(seconds) && seconds > 0 && seconds <= 365 * 86400,
      502,
      "凭证有效期无效",
    );
    return {
      accessToken: result.access_token,
      refreshToken: result.refresh_token,
      expiresAt: Date.now() + seconds * 1000,
    };
  }
  /** Token-endpoint response for a token pasted by the user (providers without web OAuth). */
  static pastedToken(token, expiresInDays = 365) {
    check(tokenString(token), 400, "请输入有效的访问令牌");
    return { accessToken: token, expiresAt: Date.now() + expiresInDays * 86_400_000 };
  }
  async complete(query) {
    const state = query.get("state");
    check(
      typeof state === "string" && /^[A-Za-z0-9_-]{43}$/.test(state),
      400,
      "OAuth state 无效",
    );
    let detail, expiresAt;
    await this.store.mutate(
      (data) => {
        const index = data.states.findIndex((s) => s.hash === digest(state));
        check(index >= 0, 400, "授权状态不存在或已使用");
        const [stored] = data.states.splice(index, 1);
        expiresAt = stored.expiresAt;
        detail = this.store.unseal(stored.details);
      },
      { configuration: false },
    );
    check(expiresAt > Date.now(), 400, "授权已过期");
    check(await this.actorActive(detail.actor), 403, "发起授权的会话已撤销");
    const row = this.store.find(detail.id);
    check(
      row.updatedAt === detail.configRevision,
      409,
      "连接器配置已改变，请重新授权",
    );
    if (query.has("error")) return { ok: false, returnTo: detail.returnTo };
    if (row.auth.issuer)
      check(
        query.get("iss") === row.auth.issuer,
        400,
        "授权服务 Issuer 不匹配",
      );
    const code = query.get("code");
    check(tokenString(code), 400, "授权码无效");
    const tokens = await this.exchange(row, {
      grant_type: "authorization_code",
      code,
      redirect_uri: detail.redirectUri,
      code_verifier: detail.verifier,
    });
    if (row.oauthApp) {
      const key = detail.accountKey ?? this.nextAccountKey(row);
      let created = false;
      await this.store.mutate((data) => {
        const state = data.oauthApps.find(item => item.id === row.id);
        check(state, 404, "应用尚未添加");
        if (!state.accounts || !Array.isArray(state.accounts.items)) state.accounts = { next: accountCounter(state.accounts), items: [] };
        let account = key ? state.accounts.items.find(item => item.key === key) : undefined;
        if (!account) {
          account = { key: key ?? `a${state.accounts.next++}`, label: "", sealedCredential: undefined, createdAt: Date.now() };
          state.accounts.items.push(account);
          created = true;
        }
        account.sealedCredential = this.store.seal(tokens);
        account.connectedAt = Date.now();
        account.accountPending = undefined;
        account.lastError = undefined;
        state.installed = true;
        state.connectionStatus = "unchecked";
      }, { configuration: false });
      await this.changed(row.id);
      return { ok: true, returnTo: detail.returnTo, accountKey: key, created };
    }
    await this.store.mutate(() => {
      check(this.store.find(row.id) === row, 409, "连接器配置已改变");
      row.credential = this.store.seal(tokens);
      row.installed = true;
    });
    await this.changed(row.id);
    return { ok: true, returnTo: detail.returnTo };
  }
  nextAccountKey(row) {
    for (let index = 1; index <= 10; index++) if (!(row.accounts?.items ?? []).some(item => item.key === `a${index}`)) return `a${index}`;
    return null;
  }
  /** Tokens live per directory account; a refresh writes back to the same account. */
  async refreshAccount(row, key, credential) {
    const guard = `${row.id}:${key}`;
    if (!this.refreshes.has(guard)) {
      const task = (async () => {
        check(credential.refreshToken, 401, "连接器授权已过期，请重新授权");
        let next;
        try {
          next = await this.exchange(row, { grant_type: "refresh_token", refresh_token: credential.refreshToken });
        } catch {
          await this.store.updateAccount(row.id, key, { credential: undefined, lastError: "refresh-failed" });
          throw new Error("连接器授权刷新失败，请重新授权");
        }
        next.refreshToken ??= credential.refreshToken;
        await this.store.updateAccount(row.id, key, { credential: next }, { configuration: false });
        return next;
      })().finally(() => this.refreshes.delete(guard));
      this.refreshes.set(guard, task);
    }
    return this.refreshes.get(guard);
  }
  async headers(row, accountKey) {
    if (row.auth.type === "none") return {};
    if (row.oauthApp) {
      const account = accountKey ? row.accounts.items.find(item => item.key === accountKey) : row.accounts.items.find(item => item.sealedCredential);
      check(account?.sealedCredential, 401, "连接器需要授权");
      let credential = this.store.accountCredential(account);
      if (credential.expiresAt < Date.now() + 30_000) credential = await this.refreshAccount(row, account.key, credential);
      return { authorization: `Bearer ${credential.accessToken}` };
    }
    let credential = this.store.unseal(row.credential);
    check(credential, 401, "连接器需要授权");
    if (
      row.auth.type === "oauth2" &&
      credential.expiresAt < Date.now() + 30_000
    ) {
      if (!this.refreshes.has(row.id)) {
        const task = (async () => {
          check(credential.refreshToken, 401, "连接器授权已过期，请重新授权");
          let next;
          try {
            next = await this.exchange(row, {
              grant_type: "refresh_token",
              refresh_token: credential.refreshToken,
            });
          } catch {
            await this.store.update(row, () => {
              row.credential = undefined;
            });
            throw new Error("连接器授权刷新失败，请重新授权");
          }
          next.refreshToken ??= credential.refreshToken;
          await this.store.mutate(
            () => {
              check(this.store.find(row.id) === row, 409, "连接器配置已改变");
              row.credential = this.store.seal(next);
            },
            { configuration: false },
          );
          return next;
        })().finally(() => this.refreshes.delete(row.id));
        this.refreshes.set(row.id, task);
      }
      credential = await this.refreshes.get(row.id);
    }
    return row.auth.type === "api-key"
      ? { [row.auth.headerName]: credential.secret }
      : {
          authorization: `Bearer ${row.auth.type === "oauth2" ? credential.accessToken : credential.secret}`,
        };
  }
}
