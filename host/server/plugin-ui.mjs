import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHostMarketplace } from "./plugin-marketplace.mjs";
import {
  HttpError,
  check,
  cookie,
  jsonBody,
  originFor,
  secret,
  sendJson,
} from "./security.mjs";

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MACHINE_ID_RE = /^[^\s/\\]{1,160}$/;
const COMMAND_ROUTE_RE = /^\/local\/plugins\/([^/]+)\/([^/]+)\/command$/;
const STATIC_UI_RE = /^\/plugin-ui\/([a-z0-9][a-z0-9_-]{0,63})(\/.*)?$/;

const TICKET_TTL_MS = 15 * 60 * 1000;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_STORE_ENTRIES = 1024;
const HEARTBEAT_MS = 15_000;
const UI_COOKIE_NAME = "rokbot_plugin_ui";

export const PLUGIN_UI_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "frame-src 'self' http://localhost:* http://127.0.0.1:* https:",
  "frame-ancestors 'self'",
  "object-src 'none'",
  "base-uri 'none'",
].join("; ");

const STATIC_ASSETS = new Map([
  ["/", { file: "index.html", type: "text/html; charset=utf-8", fromPublic: false }],
  ["/index.html", { file: "index.html", type: "text/html; charset=utf-8", fromPublic: false }],
  ["/app.css", { file: "app.css", type: "text/css; charset=utf-8", fromPublic: false }],
  ["/app.js", { file: "app.js", type: "application/javascript; charset=utf-8", fromPublic: false }],
  ["/diff.js", { file: "diff.js", type: "application/javascript; charset=utf-8", fromPublic: false }],
  ["/terminal.js", { file: "terminal.js", type: "application/javascript; charset=utf-8", fromPublic: false }],
  ["/tokens.css", { file: "tokens.css", type: "text/css; charset=utf-8", fromPublic: true }],
]);

function pruneAndCap(map, now = Date.now()) {
  for (const [key, entry] of map) {
    if (!entry || entry.expiresAt <= now) map.delete(key);
  }
  while (map.size >= MAX_STORE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function normalizeDevice(found) {
  if (!found || typeof found !== "object") return null;
  const deviceId = found.deviceId ?? found.id;
  if (!deviceId || typeof deviceId !== "string") return null;
  return {
    deviceId,
    userId: found.userId ?? null,
    role: found.role ?? "admin",
  };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isHttpsOrigin(request) {
  if (String(request.rokbotOrigin ?? "").startsWith("https:")) return true;
  const proto = String(request.headers["x-forwarded-proto"] ?? "").split(",")[0].trim().toLowerCase();
  return proto === "https";
}

function mapPluginCommandError(error) {
  if (error instanceof HttpError) return error;
  const message = typeof error?.message === "string" ? error.message : "插件命令执行失败";
  const status = typeof error?.status === "number" ? error.status : null;
  if (status === 504 || error?.code === "ETIMEDOUT" || /timed?\s*out|timeout/i.test(message)) {
    return new HttpError(504, message);
  }
  if (status === 404 || /plugin.*not found|unknown plugin|no such plugin|未找到插件/i.test(message)) {
    return new HttpError(404, message);
  }
  if (status === 409 || /disconnected|offline|not connected|unavailable|未连接|已断开/i.test(message)) {
    return new HttpError(409, message);
  }
  if (status) {
    return new HttpError(status, message);
  }
  return new HttpError(502, message);
}

function applyUiSecurityHeaders(response, extra = {}) {
  response.setHeader("content-security-policy", PLUGIN_UI_CSP);
  response.setHeader("x-content-type-options", "nosniff");
  response.setHeader("referrer-policy", "no-referrer");
  response.setHeader("x-frame-options", "SAMEORIGIN");
  response.setHeader("cache-control", "no-store");
  for (const [key, value] of Object.entries(extra)) {
    response.setHeader(key, value);
  }
}

/**
 * Creates the host HTTP route handler for plugin UI tickets, plugin command/SSE endpoints,
 * and static coding-agents workbench assets.
 */
export function createPluginUi({
  desktopCapabilities,
  authenticateDevice,
  connections,
  dataDir = null,
  marketplaceAllowLocalHttp = false,
  marketplaceFetch = globalThis.fetch,
  publicDir = fileURLToPath(new URL("./public/", import.meta.url)),
} = {}) {
  const pluginUiDir = fileURLToPath(new URL("./plugin-ui/", import.meta.url));
  const tickets = new Map();
  const sessions = new Map();
  const activeSseCleanup = new Set();
  let marketplacePromise = null;
  const getMarketplace = () => {
    if (!marketplacePromise) {
      marketplacePromise = createHostMarketplace({
        dataDir,
        allowLocalHttp: marketplaceAllowLocalHttp,
        fetchImpl: marketplaceFetch,
      });
    }
    return marketplacePromise;
  };

  function verifyDeviceCredential(request, web, { csrfCheck = false } = {}) {
    check(typeof authenticateDevice === "function", 500, "认证服务未配置");
    const found = normalizeDevice(authenticateDevice(request, web));
    check(found, 401, "设备凭证无效，请重新配对");
    if (csrfCheck && web && request.headers["x-rokbot-web"] !== "1") {
      verifyCookieOrigin(request);
    }
    return found;
  }

  function readUiSession(request) {
    const token = cookie(request, UI_COOKIE_NAME);
    if (!token) return null;
    const now = Date.now();
    const session = sessions.get(token);
    if (!session || session.expiresAt <= now) {
      if (session) sessions.delete(token);
      return null;
    }
    return { ...session, token };
  }

  function verifyCookieOrigin(request) {
    const secFetchSite = String(request.headers["sec-fetch-site"] ?? "").trim().toLowerCase();
    check(secFetchSite !== "cross-site", 403, "禁止跨站调用插件接口");
    const reqOrigin = request.headers.origin;
    if (reqOrigin !== undefined) {
      const expected = originFor(request, request.rokbotOrigin);
      check(reqOrigin === expected, 403, "请求来源不匹配");
    }
  }

  function authenticateUiOrDevice(request, web, { pluginId = null, csrfCheck = false } = {}) {
    if (!web && request.headers.authorization !== undefined) {
      return verifyDeviceCredential(request, false);
    }
    if (web && request.headers["x-rokbot-web"] === "1") {
      return verifyDeviceCredential(request, true);
    }
    const uiSession = readUiSession(request);
    if (uiSession) {
      if (pluginId && uiSession.pluginId && uiSession.pluginId !== pluginId) {
        throw new HttpError(403, "会话无权访问该插件");
      }
      if (csrfCheck) verifyCookieOrigin(request);
      return uiSession;
    }
    return verifyDeviceCredential(request, web, { csrfCheck });
  }

  async function handleUiTicket(request, response, web) {
    check(request.method === "POST", 405, "Method not allowed");
    const device = verifyDeviceCredential(request, web);
    const body = await jsonBody(request, 64 * 1024);
    const pluginId = body.pluginId;
    check(
      typeof pluginId === "string" && PLUGIN_ID_RE.test(pluginId),
      400,
      "无效的插件 ID",
    );
    const now = Date.now();
    pruneAndCap(tickets, now);
    const ticket = secret();
    const expiresAt = now + TICKET_TTL_MS;
    tickets.set(ticket, {
      deviceId: device.deviceId,
      userId: device.userId,
      role: device.role,
      pluginId,
      expiresAt,
    });
    sendJson(response, 200, {
      ok: true,
      ticket,
      url: `/plugin-ui/${pluginId}/?ticket=${ticket}`,
      expiresAt,
    });
    return true;
  }

  function handleListPlugins(request, response, web) {
    check(request.method === "GET", 405, "Method not allowed");
    const auth = authenticateUiOrDevice(request, web);
    const machines = desktopCapabilities?.listPlugins?.({ userId: auth.userId }) ?? [];
    sendJson(response, 200, { ok: true, machines });
    return true;
  }

  async function handlePluginCommand(request, response, match, web) {
    check(request.method === "POST", 405, "Method not allowed");
    let machineId;
    let pluginId;
    try {
      machineId = decodeURIComponent(match[1]);
      pluginId = decodeURIComponent(match[2]);
    } catch {
      throw new HttpError(400, "无效的插件路径参数");
    }
    check(MACHINE_ID_RE.test(machineId), 400, "无效的设备 ID");
    check(PLUGIN_ID_RE.test(pluginId), 400, "无效的插件 ID");
    const auth = authenticateUiOrDevice(request, web, { pluginId, csrfCheck: true });

    const body = await jsonBody(request, 2 * 1024 * 1024);
    const command = typeof body.command === "string" ? body.command.trim() : "";
    check(command.length > 0 && command.length <= 160, 400, "插件命令不能为空");
    check(
      body.args === undefined || isPlainObject(body.args),
      400,
      "插件命令参数必须为 JSON 对象",
    );
    check(
      typeof desktopCapabilities?.sendPluginCommand === "function",
      503,
      "插件命令通道不可用",
    );

    let data;
    try {
      data = await desktopCapabilities.sendPluginCommand({
        machineId,
        pluginId,
        command,
        args: body.args ?? {},
        userId: auth.userId,
      });
    } catch (error) {
      throw mapPluginCommandError(error);
    }
    sendJson(response, 200, { ok: true, data });
    return true;
  }

  function handlePluginEvents(request, response, web) {
    check(request.method === "GET", 405, "Method not allowed");
    const auth = authenticateUiOrDevice(request, web);
    response.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
    });
    connections?.track?.(auth.deviceId, response);

    const machines = desktopCapabilities?.listPlugins?.({ userId: auth.userId }) ?? [];
    const events = desktopCapabilities?.recentPluginEvents?.({ limit: 50, userId: auth.userId }) ?? [];
    response.write(`event: snapshot\ndata: ${JSON.stringify({ machines, events })}\n\n`);

    const unsubscribe = desktopCapabilities?.subscribePluginEvents?.((event) => {
      if (response.destroyed || response.writableEnded) return;
      if (auth.userId && event?.userId && event.userId !== auth.userId) return;
      response.write(`event: plugin_event\ndata: ${JSON.stringify(event)}\n\n`);
    }, { userId: auth.userId });

    const heartbeat = setInterval(() => {
      if (response.destroyed || response.writableEnded) return;
      response.write(": heartbeat\n\n");
    }, HEARTBEAT_MS);
    heartbeat.unref?.();

    const cleanup = ({ destroy = false } = {}) => {
      clearInterval(heartbeat);
      if (typeof unsubscribe === "function") unsubscribe();
      activeSseCleanup.delete(cleanup);
      if (destroy && !response.destroyed) response.destroy();
    };
    activeSseCleanup.add(cleanup);
    response.once("close", () => cleanup({ destroy: false }));
    return true;
  }

  function resolveTargetMachineId(explicitMachineId, userId = null) {
    const machines = desktopCapabilities?.listPlugins?.({ userId }) ?? [];
    if (typeof explicitMachineId === "string" && explicitMachineId.trim()) {
      const target = explicitMachineId.trim();
      check(MACHINE_ID_RE.test(target), 400, "无效的设备 ID");
      return target;
    }
    const first = machines[0]?.machineId;
    check(typeof first === "string" && first.length > 0, 409, "当前没有在线的桌面插件宿主机");
    return first;
  }

  async function handleMarketplaceSearch(request, response, url, web) {
    check(request.method === "GET", 405, "Method not allowed");
    const auth = authenticateUiOrDevice(request, web);
    const marketplace = await getMarketplace();
    const machines = desktopCapabilities?.listPlugins?.({ userId: auth.userId }) ?? [];
    const data = await marketplace.search({
      q: url.searchParams.get("q") ?? "",
      category: url.searchParams.get("category") ?? "all",
      tag: url.searchParams.get("tag") ?? "",
      source: url.searchParams.get("source") ?? "all",
      machines,
    });
    sendJson(response, 200, { ok: true, ...data });
    return true;
  }

  async function handleMarketplaceRegistries(request, response, path, web) {
    const marketplace = await getMarketplace();
    if (request.method === "GET") {
      authenticateUiOrDevice(request, web);
      sendJson(response, 200, { ok: true, registries: await marketplace.listRegistries() });
      return true;
    }
    if (request.method === "POST") {
      authenticateUiOrDevice(request, web, { csrfCheck: true });
      const body = await jsonBody(request, 64 * 1024);
      if (path.endsWith("/remove")) {
        const res = await marketplace.removeRegistry(body.url);
        sendJson(response, 200, res);
        return true;
      }
      try {
        const res = await marketplace.addRegistry({ url: body.url, name: body.name });
        sendJson(response, 200, res);
      } catch (err) {
        throw new HttpError(400, err?.message || "无效的插件源 URL");
      }
      return true;
    }
    if (request.method === "DELETE") {
      authenticateUiOrDevice(request, web, { csrfCheck: true });
      const body = await jsonBody(request, 64 * 1024);
      const res = await marketplace.removeRegistry(body.url);
      sendJson(response, 200, res);
      return true;
    }
    throw new HttpError(405, "Method not allowed");
  }

  async function handleMarketplaceMutation(request, response, action, web) {
    check(request.method === "POST", 405, "Method not allowed");
    const auth = authenticateUiOrDevice(request, web, { csrfCheck: true });
    check(typeof desktopCapabilities?.sendPluginCommand === "function", 503, "插件命令通道不可用");
    const body = await jsonBody(request, 2 * 1024 * 1024);
    const machineId = resolveTargetMachineId(body.machineId, auth.userId);

    let command;
    let args;
    if (action === "install") {
      const marketplace = await getMarketplace();
      let bundle;
      try {
        bundle = await marketplace.resolveBundle({
          pluginId: body.pluginId,
          registryUrl: body.registryUrl,
          inlineBundle: body.bundle,
        });
      } catch (err) {
        throw mapPluginCommandError(new HttpError(400, err?.message || "无法解析插件安装包"));
      }
      command = "plugin.install";
      args = bundle;
    } else if (action === "uninstall") {
      check(typeof body.pluginId === "string" && PLUGIN_ID_RE.test(body.pluginId), 400, "无效的插件 ID");
      command = "plugin.uninstall";
      args = { pluginId: body.pluginId };
    } else if (action === "toggle") {
      check(typeof body.pluginId === "string" && PLUGIN_ID_RE.test(body.pluginId), 400, "无效的插件 ID");
      command = "plugin.toggle";
      args = { pluginId: body.pluginId, enabled: body.enabled === true };
    } else {
      throw new HttpError(404, "Unknown marketplace action");
    }

    let data;
    try {
      data = await desktopCapabilities.sendPluginCommand({
        machineId,
        pluginId: "__host__",
        command,
        args,
        userId: auth.userId,
      });
    } catch (error) {
      throw mapPluginCommandError(error);
    }
    sendJson(response, 200, { ok: true, data });
    return true;
  }

  async function handleStaticUi(request, response, match, url, web) {
    check(["GET", "HEAD"].includes(request.method), 405, "Method not allowed");
    const pluginId = match[1];
    const restPath = match[2] ?? "/";

    if (url.searchParams.has("ticket")) {
      const ticketToken = url.searchParams.get("ticket") ?? "";
      const now = Date.now();
      const entry = tickets.get(ticketToken);
      tickets.delete(ticketToken);
      check(
        entry && entry.expiresAt > now && entry.pluginId === pluginId,
        401,
        "UI 访问票据无效或已过期",
      );
      if (pluginId !== "coding-agents") {
        const machines = desktopCapabilities?.listPlugins?.({ userId: entry.userId }) ?? [];
        const existsOnDesktop = machines.some(m => Array.isArray(m.plugins) && m.plugins.some(p => p.id === pluginId && p.ui));
        check(existsOnDesktop, 404, "插件界面不存在");
      }

      pruneAndCap(sessions, now);
      const sessionId = secret();
      sessions.set(sessionId, {
        deviceId: entry.deviceId,
        userId: entry.userId,
        role: entry.role,
        pluginId,
        expiresAt: now + SESSION_TTL_MS,
      });

      const nextParams = new URLSearchParams(url.searchParams);
      nextParams.delete("ticket");
      const query = nextParams.toString();
      const cleanPath = restPath === "" ? `/plugin-ui/${pluginId}/` : url.pathname;
      const location = `${cleanPath}${query ? `?${query}` : ""}`;
      const secure = isHttpsOrigin(request) ? "; Secure" : "";

      applyUiSecurityHeaders(response, {
        "set-cookie": `${UI_COOKIE_NAME}=${sessionId}; HttpOnly; SameSite=Strict; Path=/${secure}`,
        location,
      });
      response.writeHead(302);
      response.end();
      return true;
    }

    const auth = authenticateUiOrDevice(request, web);

    if (pluginId === "coding-agents") {
      authenticateUiOrDevice(request, web, { pluginId });
      const asset = STATIC_ASSETS.get(restPath);
      check(asset, 404, "插件界面资源不存在");
      const filePath = asset.fromPublic
        ? join(publicDir, asset.file)
        : join(pluginUiDir, pluginId, asset.file);
      const content = await readFile(filePath);

      applyUiSecurityHeaders(response, {
        "content-type": asset.type,
        "content-length": content.length,
      });
      response.writeHead(200);
      response.end(request.method === "HEAD" ? undefined : content);
      return true;
    }

    const machines = desktopCapabilities?.listPlugins?.({ userId: auth.userId }) ?? [];
    const hostMachine = machines.find(m => Array.isArray(m.plugins) && m.plugins.some(p => p.id === pluginId && p.ui));
    check(hostMachine, 404, "插件界面不存在");
    authenticateUiOrDevice(request, web, { pluginId });

    if (restPath === "/tokens.css") {
      const content = await readFile(join(publicDir, "tokens.css"));
      applyUiSecurityHeaders(response, {
        "content-type": "text/css; charset=utf-8",
        "content-length": content.length,
      });
      response.writeHead(200);
      response.end(request.method === "HEAD" ? undefined : content);
      return true;
    }
    check(typeof desktopCapabilities?.sendPluginCommand === "function", 503, "插件命令通道不可用");

    let asset;
    try {
      asset = await desktopCapabilities.sendPluginCommand({
        machineId: hostMachine.machineId,
        pluginId: "__host__",
        command: "plugin.ui.asset",
        args: { pluginId, assetPath: restPath === "" ? "/" : restPath },
        userId: auth.userId,
      });
    } catch (error) {
      throw mapPluginCommandError(error);
    }
    check(asset && typeof asset.contentBase64 === "string", 404, "插件界面资源不存在");
    const content = Buffer.from(asset.contentBase64, "base64");
    applyUiSecurityHeaders(response, {
      "content-type": asset.contentType || "application/octet-stream",
      "content-length": content.length,
    });
    response.writeHead(200);
    response.end(request.method === "HEAD" ? undefined : content);
    return true;
  }

  async function route(request, response, pathArg, urlArg, optionsOrWeb = false) {
    const baseOrigin = request.rokbotOrigin || `http://${request.headers.host ?? "localhost"}`;
    const url = urlArg instanceof URL ? urlArg : new URL(request.url, baseOrigin);
    const path = pathArg ?? url.pathname;
    const web = typeof optionsOrWeb === "boolean" ? optionsOrWeb : Boolean(optionsOrWeb?.web);

    if (path === "/local/plugins/ui-ticket") {
      return handleUiTicket(request, response, web);
    }
    if (path === "/local/plugins") {
      return handleListPlugins(request, response, web);
    }
    if (path === "/local/plugins/marketplace") {
      return handleMarketplaceSearch(request, response, url, web);
    }
    if (path === "/local/plugins/marketplace/registries" || path === "/local/plugins/marketplace/registries/remove") {
      return handleMarketplaceRegistries(request, response, path, web);
    }
    if (path === "/local/plugins/marketplace/install") {
      return handleMarketplaceMutation(request, response, "install", web);
    }
    if (path === "/local/plugins/marketplace/uninstall") {
      return handleMarketplaceMutation(request, response, "uninstall", web);
    }
    if (path === "/local/plugins/marketplace/toggle") {
      return handleMarketplaceMutation(request, response, "toggle", web);
    }
    if (path === "/local/plugins/events") {
      return handlePluginEvents(request, response, web);
    }
    const cmdMatch = COMMAND_ROUTE_RE.exec(path);
    if (cmdMatch) {
      return handlePluginCommand(request, response, cmdMatch, web);
    }
    const staticMatch = STATIC_UI_RE.exec(path);
    if (staticMatch) {
      return handleStaticUi(request, response, staticMatch, url, web);
    }
    return false;
  }

  function close() {
    for (const cleanup of [...activeSseCleanup]) {
      cleanup({ destroy: true });
    }
    tickets.clear();
    sessions.clear();
  }

  route.route = route;
  route.close = close;
  return route;
}
