import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createPluginUi, PLUGIN_UI_CSP } from "../server/plugin-ui.mjs";
import { DeviceConnections } from "../server/proxy.mjs";
import { HttpError, sendJson } from "../server/security.mjs";

function startPluginUiTestServer(t, { machines = [], events = [], onCommand } = {}) {
  const listeners = new Set();
  const connections = new DeviceConnections();

  const desktopCapabilities = {
    listPlugins() {
      return machines;
    },
    recentPluginEvents({ limit = 50 } = {}) {
      return events.slice(-limit);
    },
    subscribePluginEvents(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    async sendPluginCommand(payload) {
      if (!onCommand) return { echoed: payload };
      return onCommand(payload);
    },
  };

  const authenticateDevice = (request, web = false) => {
    if (!web && request.headers.authorization === "Bearer valid-device-token-0123456789abcdef") {
      return { id: "dev-1", userId: "user-1", role: "admin" };
    }
    throw new HttpError(401, "Unauthorized");
  };

  const pluginUi = createPluginUi({
    desktopCapabilities,
    authenticateDevice,
    connections,
  });

  const server = createServer(async (request, response) => {
    const origin = `http://${request.headers.host ?? "127.0.0.1"}`;
    request.rokbotOrigin = origin;
    const url = new URL(request.url, origin);
    try {
      const handled = await pluginUi(request, response, url.pathname, url, false);
      if (!handled) sendJson(response, 404, { error: "Not found" });
    } catch (error) {
      if (response.headersSent) return response.destroy();
      sendJson(response, error.status ?? 500, { error: error.message });
    }
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const base = `http://127.0.0.1:${server.address().port}`;
      t.after(() => {
        pluginUi.close();
        connections.close();
        server.closeAllConnections?.();
        server.close();
      });
      resolve({
        base,
        connections,
        emitPluginEvent(ev) {
          for (const fn of listeners) fn(ev);
        },
      });
    });
  });
}

async function connectSse(url, headers = {}) {
  const controller = new AbortController();
  const response = await fetch(url, { headers, signal: controller.signal });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const nextEvent = async () => {
    while (true) {
      const sep = buffer.indexOf("\n\n");
      if (sep >= 0) {
        const block = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        if (!block.trim() || block.startsWith(":")) continue;
        let event = "message";
        let data = "";
        for (const line of block.split("\n")) {
          if (line.startsWith("event: ")) event = line.slice(7);
          else if (line.startsWith("data: ")) data += line.slice(6);
        }
        return { event, data: data ? JSON.parse(data) : null };
      }
      const { value, done } = await reader.read();
      if (done) throw new Error("SSE closed");
      buffer += decoder.decode(value, { stream: true });
    }
  };

  return { controller, nextEvent, response };
}

test("unauthenticated access to plugin-ui and plugin APIs returns 401", async (t) => {
  const { base } = await startPluginUiTestServer(t);

  const ticketRes = await fetch(`${base}/local/plugins/ui-ticket`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pluginId: "coding-agents" }),
  });
  assert.equal(ticketRes.status, 401);

  const listRes = await fetch(`${base}/local/plugins`);
  assert.equal(listRes.status, 401);

  const cmdRes = await fetch(`${base}/local/plugins/mac-1/coding-agents/command`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ command: "sessions.list", args: {} }),
  });
  assert.equal(cmdRes.status, 401);

  const sseRes = await fetch(`${base}/local/plugins/events`);
  assert.equal(sseRes.status, 401);

  const uiRes = await fetch(`${base}/plugin-ui/coding-agents/`);
  assert.equal(uiRes.status, 401);

  const badTicketRes = await fetch(`${base}/plugin-ui/coding-agents/?ticket=invalid-ticket`, {
    redirect: "manual",
  });
  assert.equal(badTicketRes.status, 401);
});

test("ui-ticket exchanges once for rokbot_plugin_ui cookie and serves workbench assets with strict CSP", async (t) => {
  const { base } = await startPluginUiTestServer(t);
  const authHeader = { authorization: "Bearer valid-device-token-0123456789abcdef" };

  // Invalid pluginId rejected with 400
  const invalidRes = await fetch(`${base}/local/plugins/ui-ticket`, {
    method: "POST",
    headers: { ...authHeader, "content-type": "application/json" },
    body: JSON.stringify({ pluginId: "../etc" }),
  });
  assert.equal(invalidRes.status, 400);

  // Issue ticket
  const ticketRes = await fetch(`${base}/local/plugins/ui-ticket`, {
    method: "POST",
    headers: { ...authHeader, "content-type": "application/json" },
    body: JSON.stringify({ pluginId: "coding-agents" }),
  });
  assert.equal(ticketRes.status, 200);
  const ticketJson = await ticketRes.json();
  assert.equal(ticketJson.ok, true);
  assert.ok(ticketJson.ticket);
  assert.equal(ticketJson.url, `/plugin-ui/coding-agents/?ticket=${ticketJson.ticket}`);
  assert.ok(ticketJson.expiresAt > Date.now());

  // Exchange ticket -> 302 redirect setting HttpOnly SameSite=Strict Path=/ cookie, preserving ?theme=dark
  const exchangeRes = await fetch(`${base}${ticketJson.url}&theme=dark`, {
    redirect: "manual",
  });
  assert.equal(exchangeRes.status, 302);
  assert.equal(exchangeRes.headers.get("location"), "/plugin-ui/coding-agents/?theme=dark");
  const setCookie = exchangeRes.headers.get("set-cookie");
  assert.ok(setCookie);
  assert.match(setCookie, /^rokbot_plugin_ui=[^;]+; HttpOnly; SameSite=Strict; Path=\//);
  const uiCookie = setCookie.split(";")[0];

  // Single-use ticket cannot be reused
  const reuseRes = await fetch(`${base}${ticketJson.url}`, { redirect: "manual" });
  assert.equal(reuseRes.status, 401);

  // Fetch static workbench assets using cookie
  for (const [assetPath, expectedType, snippet] of [
    ["/plugin-ui/coding-agents/", "text/html; charset=utf-8", "wb-workspace"],
    ["/plugin-ui/coding-agents/app.css", "text/css; charset=utf-8", "--orca-shell-frame"],
    ["/plugin-ui/coding-agents/app.js", "application/javascript; charset=utf-8", "sessions.approve"],
    ["/plugin-ui/coding-agents/diff.js", "application/javascript; charset=utf-8", "renderDiffPanel"],
    ["/plugin-ui/coding-agents/terminal.js", "application/javascript; charset=utf-8", "renderTerminalPanel"],
    ["/plugin-ui/coding-agents/tokens.css", "text/css; charset=utf-8", "--sand-text-primary"],
  ]) {
    const res = await fetch(`${base}${assetPath}`, {
      headers: { cookie: uiCookie },
    });
    assert.equal(res.status, 200, `${assetPath} should return 200`);
    assert.equal(res.headers.get("content-type"), expectedType);
    assert.equal(res.headers.get("content-security-policy"), PLUGIN_UI_CSP);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    const text = await res.text();
    assert.ok(text.includes(snippet), `${assetPath} should contain ${snippet}`);
  }

  // Unknown plugin returns 404
  const unknownUi = await fetch(`${base}/plugin-ui/unknown-plugin/`, {
    headers: { cookie: uiCookie },
  });
  assert.equal(unknownUi.status, 404);
});

test("GET /local/plugins and POST /local/plugins/:machineId/:pluginId/command work with cookie and Bearer, and map errors", async (t) => {
  const machines = [
    {
      machineId: "mac-dev-1",
      label: "MacBook Pro",
      platform: "darwin",
      plugins: [{ id: "coding-agents", name: "Coding Agents" }],
    },
  ];
  const { base } = await startPluginUiTestServer(t, {
    machines,
    onCommand: async ({ machineId, pluginId, command, args }) => {
      if (command === "fail.disconnected") {
        const err = new Error("Machine disconnected");
        err.status = 409;
        throw err;
      }
      if (command === "fail.notfound") {
        throw new Error("Plugin not found on machine");
      }
      if (command === "fail.timeout") {
        throw new Error("Command timed out after 30s");
      }
      return { machineId, pluginId, command, args };
    },
  });

  const authHeader = { authorization: "Bearer valid-device-token-0123456789abcdef" };

  // Mint UI cookie
  const ticketRes = await fetch(`${base}/local/plugins/ui-ticket`, {
    method: "POST",
    headers: { ...authHeader, "content-type": "application/json" },
    body: JSON.stringify({ pluginId: "coding-agents" }),
  });
  const { url } = await ticketRes.json();
  const exchangeRes = await fetch(`${base}${url}`, { redirect: "manual" });
  const uiCookie = exchangeRes.headers.get("set-cookie").split(";")[0];

  // GET /local/plugins via Bearer
  const listBearer = await fetch(`${base}/local/plugins`, { headers: authHeader });
  assert.equal(listBearer.status, 200);
  assert.deepEqual(await listBearer.json(), { ok: true, machines });

  // GET /local/plugins via Cookie
  const listCookie = await fetch(`${base}/local/plugins`, { headers: { cookie: uiCookie } });
  assert.equal(listCookie.status, 200);
  assert.deepEqual(await listCookie.json(), { ok: true, machines });

  // POST command via Bearer
  const cmdBearer = await fetch(`${base}/local/plugins/mac-dev-1/coding-agents/command`, {
    method: "POST",
    headers: { ...authHeader, "content-type": "application/json" },
    body: JSON.stringify({ command: "sessions.list", args: { limit: 10 } }),
  });
  assert.equal(cmdBearer.status, 200);
  assert.deepEqual(await cmdBearer.json(), {
    ok: true,
    data: { machineId: "mac-dev-1", pluginId: "coding-agents", command: "sessions.list", args: { limit: 10 } },
  });

  // POST command via Cookie
  const cmdCookie = await fetch(`${base}/local/plugins/mac-dev-1/coding-agents/command`, {
    method: "POST",
    headers: { cookie: uiCookie, origin: base, "content-type": "application/json" },
    body: JSON.stringify({ command: "sessions.approve", args: { sessionId: "s1", approvalId: "a1", decision: "allow" } }),
  });
  assert.equal(cmdCookie.status, 200);
  const cmdCookieJson = await cmdCookie.json();
  assert.equal(cmdCookieJson.ok, true);
  assert.equal(cmdCookieJson.data.command, "sessions.approve");

  // Cross-site POST with cookie is rejected with 403
  const crossSite = await fetch(`${base}/local/plugins/mac-dev-1/coding-agents/command`, {
    method: "POST",
    headers: { cookie: uiCookie, "sec-fetch-site": "cross-site", "content-type": "application/json" },
    body: JSON.stringify({ command: "sessions.list", args: {} }),
  });
  assert.equal(crossSite.status, 403);

  // Error mappings: 409, 404, 504
  for (const [command, expectedStatus] of [
    ["fail.disconnected", 409],
    ["fail.notfound", 404],
    ["fail.timeout", 504],
  ]) {
    const errRes = await fetch(`${base}/local/plugins/mac-dev-1/coding-agents/command`, {
      method: "POST",
      headers: { ...authHeader, "content-type": "application/json" },
      body: JSON.stringify({ command, args: {} }),
    });
    assert.equal(errRes.status, expectedStatus);
  }
});

test("GET /local/plugins/events streams snapshot and live plugin_event frames with cookie and Bearer", async (t) => {
  const machines = [{ machineId: "mac-1", label: "Studio", plugins: [{ id: "coding-agents" }] }];
  const initialEvents = [{ machineId: "mac-1", pluginId: "coding-agents", type: "session_created", sessionId: "s-1" }];
  const { base, connections, emitPluginEvent } = await startPluginUiTestServer(t, {
    machines,
    events: initialEvents,
  });

  const authHeader = { authorization: "Bearer valid-device-token-0123456789abcdef" };
  const ticketRes = await fetch(`${base}/local/plugins/ui-ticket`, {
    method: "POST",
    headers: { ...authHeader, "content-type": "application/json" },
    body: JSON.stringify({ pluginId: "coding-agents" }),
  });
  const { url } = await ticketRes.json();
  const exchangeRes = await fetch(`${base}${url}`, { redirect: "manual" });
  const uiCookie = exchangeRes.headers.get("set-cookie").split(";")[0];

  const sseCookie = await connectSse(`${base}/local/plugins/events`, { cookie: uiCookie });
  t.after(() => sseCookie.controller.abort());

  assert.equal(sseCookie.response.headers.get("content-type"), "text/event-stream; charset=utf-8");
  assert.equal(sseCookie.response.headers.get("cache-control"), "no-store");

  const snap = await sseCookie.nextEvent();
  assert.equal(snap.event, "snapshot");
  assert.deepEqual(snap.data, { machines, events: initialEvents });

  assert.equal(connections.devices.get("dev-1")?.size, 1);

  const liveEvent = {
    machineId: "mac-1",
    pluginId: "coding-agents",
    type: "assistant_message",
    sessionId: "s-1",
    text: "Done!",
  };
  emitPluginEvent(liveEvent);

  const streamed = await sseCookie.nextEvent();
  assert.equal(streamed.event, "plugin_event");
  assert.deepEqual(streamed.data, liveEvent);

  // Also verify Bearer auth works for SSE
  const sseBearer = await connectSse(`${base}/local/plugins/events`, authHeader);
  t.after(() => sseBearer.controller.abort());
  const snap2 = await sseBearer.nextEvent();
  assert.equal(snap2.event, "snapshot");
  assert.equal(snap2.data.machines.length, 1);
});


test("coding-agents workbench UI contains zero native <select> elements and uses custom pickers", async () => {
  const { readFile } = await import("node:fs/promises");
  const { fileURLToPath } = await import("node:url");
  const uiDir = fileURLToPath(new URL("../server/plugin-ui/coding-agents/", import.meta.url));
  for (const name of ["index.html", "app.js", "diff.js", "terminal.js"]) {
    const src = await readFile(uiDir + name, "utf8");
    assert.equal(/<\s*select\b/i.test(src), false, `${name} must not declare <select>`);
    assert.equal(/createElement\(\s*['"]select['"]\s*\)/i.test(src), false, `${name} must not create <select> dynamically`);
  }
  const appSrc = await readFile(uiDir + "app.js", "utf8");
  const cssSrc = await readFile(uiDir + "app.css", "utf8");
  assert.ok(appSrc.includes("params.get('embed')"));
  assert.ok(cssSrc.includes('data-embed="android"'));
  assert.ok(appSrc.includes("files.attach"));
  assert.ok(appSrc.includes("getModelsForEngine"));
  assert.ok(appSrc.includes("parseApprovalDisplay"));
  assert.ok(appSrc.includes("appendTimelineGroupedEvents"));
  assert.equal(appSrc.includes("gemini-3.1-pro"), false, "stale hardcoded model catalog must stay removed");
});

test("marketplace search, custom registry add/remove, install/uninstall, generic /plugin-ui/, and 2 MB command payload", async (t) => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");

  const dataDir = await mkdtemp(path.join(tmpdir(), "rokbot-pui-mkt-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  const received = [];
  const machines = [
    {
      machineId: "mac-mkt-1",
      label: "Mac Mini",
      platform: "darwin",
      plugins: [
        { id: "coding-agents", name: "Coding Agents", hasUi: true },
        { id: "hello-world", name: "Hello World", ui: { path: "/plugin-ui/hello-world/" } },
      ],
    },
  ];
  const connections = new DeviceConnections();
  const pluginUi = createPluginUi({
    dataDir,
    desktopCapabilities: {
      listPlugins: () => machines,
      recentPluginEvents: () => [],
      subscribePluginEvents: () => () => {},
      async sendPluginCommand(payload) {
        received.push(payload);
        if (payload.pluginId === "__host__" && payload.command === "plugin.ui.asset") {
          return {
            contentType: "text/html; charset=utf-8",
            contentBase64: Buffer.from("<h1>Hello Plugin UI</h1>", "utf8").toString("base64"),
          };
        }
        return { ok: true, size: JSON.stringify(payload.args || {}).length };
      },
    },
    authenticateDevice: (request) => {
      if (request.headers.authorization === "Bearer valid-device-token-0123456789abcdef") {
        return { id: "dev-1", userId: "user-1", role: "admin" };
      }
      throw new HttpError(401, "Unauthorized");
    },
    connections,
  });

  const server = createServer(async (request, response) => {
    const origin = `http://${request.headers.host ?? "127.0.0.1"}`;
    request.rokbotOrigin = origin;
    const url = new URL(request.url, origin);
    try {
      const handled = await pluginUi(request, response, url.pathname, url, false);
      if (!handled) sendJson(response, 404, { error: "Not found" });
    } catch (error) {
      if (response.headersSent) return response.destroy();
      sendJson(response, error.status ?? 500, { error: error.message });
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => {
    pluginUi.close();
    connections.close();
    server.closeAllConnections?.();
    server.close();
  });

  const auth = { authorization: "Bearer valid-device-token-0123456789abcdef" };

  // Marketplace search
  const mktRes = await fetch(`${base}/local/plugins/marketplace?q=hello`, { headers: auth });
  assert.equal(mktRes.status, 200);
  const mktData = await mktRes.json();
  assert.ok(mktData.items.some((p) => p.id === "hello-world"));

  // SSRF / non-HTTPS registry rejection + valid HTTPS add & remove
  const badReg = await fetch(`${base}/local/plugins/marketplace/registries`, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({ url: "http://127.0.0.1:8080/index.json" }),
  });
  assert.equal(badReg.status, 400);

  const addReg = await fetch(`${base}/local/plugins/marketplace/registries`, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({ url: "https://plugins.example.com/registry.json", name: "Community" }),
  });
  assert.equal(addReg.status, 200);
  const addRegJson = await addReg.json();
  assert.ok(addRegJson.registries.some((r) => r.url === "https://plugins.example.com/registry.json"));

  const rmReg = await fetch(`${base}/local/plugins/marketplace/registries/remove`, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({ url: "https://plugins.example.com/registry.json" }),
  });
  assert.equal(rmReg.status, 200);
  const rmRegJson = await rmReg.json();
  assert.equal(rmRegJson.registries.some((r) => r.url === "https://plugins.example.com/registry.json"), false);

  // Install & uninstall route forwarding to __host__
  const instRes = await fetch(`${base}/local/plugins/marketplace/install`, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({ machineId: "mac-mkt-1", pluginId: "hello-world" }),
  });
  assert.equal(instRes.status, 200);
  assert.ok(received.some((c) => c.pluginId === "__host__" && c.command === "plugin.install"));

  const uninstRes = await fetch(`${base}/local/plugins/marketplace/uninstall`, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({ machineId: "mac-mkt-1", pluginId: "hello-world" }),
  });
  assert.equal(uninstRes.status, 200);
  assert.ok(received.some((c) => c.pluginId === "__host__" && c.command === "plugin.uninstall"));

  // Generic /plugin-ui/<third-party>/ proxying via __host__ plugin.ui.asset
  const customUiRes = await fetch(`${base}/plugin-ui/hello-world/`, { headers: auth });
  assert.equal(customUiRes.status, 200);
  assert.equal(customUiRes.headers.get("content-security-policy"), PLUGIN_UI_CSP);
  assert.equal(await customUiRes.text(), "<h1>Hello Plugin UI</h1>");

  // 2 MB command payload for coding-agents attachments (~600 KB base64)
  const bigData = "A".repeat(600 * 1024);
  const attachRes = await fetch(`${base}/local/plugins/mac-mkt-1/coding-agents/command`, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({
      command: "files.attach",
      args: { sessionId: "s-1", name: "shot.png", mimeType: "image/png", dataBase64: bigData },
    }),
  });
  assert.equal(attachRes.status, 200);
});
