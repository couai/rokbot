import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_USER_MODEL_POLICY,
  DEFAULT_USER_PERMISSIONS,
  PRIMARY_USER_ID,
  TenantStore,
  readAgentUserPolicySync,
  validateUserModelPolicy,
  validateUserPermissions,
  validateUserPolicy,
} from "../server/tenants.mjs";
import { CanvasStore } from "../server/canvas-store.mjs";
import { Models } from "../server/models.mjs";
import {
  modelRouteForAgent,
  modelRouteForScenario,
  validateModelRouting,
} from "../runtime/model-routing.mjs";
import { createModelRouter } from "../runtime/model-router.mjs";
import { createInference } from "../runtime/host-extensions.mjs";
import {
  createLiveModelRouting,
  createModelChangeController,
  effectiveRoute,
  planModelChange,
  routeSummary,
} from "../runtime/model-change.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const HAS_SERVER_DEPS = existsSync(join(HERE, "../server/node_modules/ws"));
const skip = HAS_SERVER_DEPS ? false : "host/server/node_modules not installed";

const AGENT_ADMIN = "11111111-1111-4111-8111-111111111111";
const AGENT_BOB_1 = "22222222-2222-4222-8222-222222222222";
const AGENT_BOB_2 = "33333333-3333-4333-8333-333333333333";
const GROUP_BOB = "44444444-4444-4444-8444-444444444444";
const TEMPLATE_BOB = "55555555-5555-4555-8555-555555555555";
const DUP_BOB = "66666666-6666-4666-8666-666666666666";

class HarnessError extends Error {}
const library = {
  PrivacyMode: { NO_STORAGE: "no-storage" },
  ConnectError: HarnessError,
  ActionRequiredError: HarnessError,
  NonRetriableError: HarnessError,
  Code: { ResourceExhausted: 8, Unavailable: 14, Internal: 13 },
};

const routingFixture = () =>
  validateModelRouting({
    version: 1,
    providers: [
      { id: "p1", name: "Provider 1", apiFormat: "openai", baseUrl: "https://p1.example/v1", apiKey: "sk-key-1" },
      { id: "p2", name: "Provider 2", apiFormat: "openai", baseUrl: "https://p2.example/v1", apiKey: "sk-key-2" },
    ],
    profiles: [
      { id: "pa", name: "Profile A", providerId: "p1", model: "model-a", efforts: ["low", "high"], contextWindowTokens: 64_000 },
      { id: "pb", name: "Profile B", providerId: "p2", model: "model-b", efforts: ["medium", "high"], contextWindowTokens: 64_000 },
      { id: "pc", name: "Profile C", providerId: "p2", model: "model-c", efforts: [], contextWindowTokens: 64_000 },
    ],
    defaultRoute: {
      profileId: "pa",
      effort: "low",
      fallbacks: [{ profileId: "pb", effort: "high" }, { profileId: "pc", effort: "default" }],
    },
    botRoutes: {
      bot_pinned: { profileId: "pc", effort: "default", fallbacks: [{ profileId: "pa", effort: "low" }] },
    },
    adaptiveRouting: {
      enabled: true,
      classifierModel: "jev-latest",
      tiers: {
        simple: { profileId: "pa", effort: "low" },
        medium: { profileId: "pa", effort: "high" },
        complex: { profileId: "pc", effort: "default" },
      },
    },
  });

test("tenants policy validators, store persistence, mirror sync, and readAgentUserPolicySync", async (t) => {
  assert.deepEqual(validateUserPermissions({}), DEFAULT_USER_PERMISSIONS);
  assert.deepEqual(validateUserModelPolicy({}), DEFAULT_USER_MODEL_POLICY);
  assert.deepEqual(validateUserPolicy({}), {
    permissions: DEFAULT_USER_PERMISSIONS,
    model: DEFAULT_USER_MODEL_POLICY,
  });

  // Normalize empty allowedProfileIds array to null and deduplicate
  assert.equal(validateUserModelPolicy({ allowedProfileIds: [] }).allowedProfileIds, null);
  assert.deepEqual(
    validateUserModelPolicy({ profileId: "pb", effort: "high", allowedProfileIds: ["pb", "pa", "pb"] }),
    { profileId: "pb", effort: "high", allowedProfileIds: ["pb", "pa"] },
  );

  // Validation errors
  assert.throws(() => validateUserPermissions({ virtualComputer: "yes" }), (e) => e.status === 400);
  assert.throws(() => validateUserPermissions({ maxBots: 0 }), (e) => e.status === 400);
  assert.throws(() => validateUserPermissions({ maxBots: 201 }), (e) => e.status === 400);
  assert.throws(() => validateUserPermissions({ maxBots: 1.5 }), (e) => e.status === 400);
  assert.throws(() => validateUserPermissions({ maxBots: true }), (e) => e.status === 400);
  assert.throws(() => validateUserModelPolicy({ effort: "ultra" }), (e) => e.status === 400);
  assert.throws(() => validateUserModelPolicy({ profileId: "../bad" }), (e) => e.status === 400);
  assert.throws(() => validateUserModelPolicy({ allowedProfileIds: "pa" }), (e) => e.status === 400);
  assert.throws(() => validateUserModelPolicy({ allowedProfileIds: ["../bad"] }), (e) => e.status === 400);

  const dataDir = await mkdtemp(join(tmpdir(), "rokbot-policy-store-"));
  const hostDataDir = join(dataDir, "host-data");
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  assert.equal(readAgentUserPolicySync(hostDataDir, AGENT_BOB_1), null, "null when mirror absent");

  const store = await new TenantStore(dataDir, { hostDataDir }).load();
  await store.assignAgentOwner(AGENT_BOB_1, "u_bob");
  await store.setPolicyForUser("u_bob", {
    permissions: { virtualComputer: false, maxBots: 3, allowModelSwitch: true },
    model: { profileId: "pb", effort: "medium", allowedProfileIds: ["pa", "pb"] },
  });

  const mirror = JSON.parse(await readFile(join(hostDataDir, "tenants", "bot-owners.json"), "utf8"));
  assert.equal(mirror.userPolicies.u_bob.permissions.virtualComputer, false);
  assert.equal(mirror.userPolicies.u_bob.permissions.maxBots, 3);
  assert.equal(mirror.userPolicies.u_bob.model.profileId, "pb");

  const readBob = readAgentUserPolicySync(hostDataDir, AGENT_BOB_1);
  assert.equal(readBob.ownerId, "u_bob");
  assert.equal(readBob.isPrimary, false);
  assert.equal(readBob.permissions.virtualComputer, false);
  assert.equal(readBob.permissions.maxBots, 3);
  assert.equal(readBob.permissions.allowModelSwitch, true);
  assert.equal(readBob.model.profileId, "pb");
  assert.deepEqual(readBob.model.allowedProfileIds, ["pa", "pb"]);

  const readAdmin = readAgentUserPolicySync(hostDataDir, AGENT_ADMIN);
  assert.equal(readAdmin.ownerId, PRIMARY_USER_ID);
  assert.equal(readAdmin.isPrimary, true);
  assert.deepEqual(readAdmin.permissions, DEFAULT_USER_PERMISSIONS);

  await store.removeUserWorkspace("u_bob");
  const mirrorAfter = JSON.parse(await readFile(join(hostDataDir, "tenants", "bot-owners.json"), "utf8"));
  assert.equal(mirrorAfter.userPolicies.u_bob, undefined);
});

test("runtime per-user model routing precedence, graceful fallback, and ProposeModelChange gating", async (t) => {
  const routing = routingFixture();

  // Precedence: bot > user > default
  const botRoute = modelRouteForAgent(routing, "bot_pinned", { userRoute: { profileId: "pb", effort: "high" } });
  assert.equal(botRoute.routeSource, "bot");
  assert.equal(botRoute.profileId, "pc");

  const userRoute = modelRouteForAgent(routing, "bot_user", { userRoute: { profileId: "pb", effort: "medium" } });
  assert.equal(userRoute.routeSource, "user");
  assert.equal(userRoute.profileId, "pb");
  assert.equal(userRoute.effort, "medium");
  assert.deepEqual(userRoute.fallbacks.map((f) => f.profileId), ["pc"], "inherits default fallbacks excluding self");

  // Invalid effort on userRoute degrades to 'default'
  const userBadEffort = modelRouteForAgent(routing, "bot_user", { userRoute: { profileId: "pb", effort: "xhigh" } });
  assert.equal(userBadEffort.routeSource, "user");
  assert.equal(userBadEffort.effort, "default");

  // Deleted profile in userRoute gracefully falls back to defaultRoute without throwing
  const deletedUserProfile = modelRouteForAgent(routing, "bot_user", { userRoute: { profileId: "deleted_prof", effort: "high" } });
  assert.equal(deletedUserProfile.routeSource, "default");
  assert.equal(deletedUserProfile.profileId, "pa");

  // Scenario forwarding
  const scenarioRoute = modelRouteForScenario(routing, "suggestions", { agentId: "bot_user", userRoute: { profileId: "pb", effort: "high" } });
  assert.equal(scenarioRoute.routeSource, "user");
  assert.equal(scenarioRoute.profileId, "pb");

  // createModelRouter treats routeSource === 'user' like 'bot', overriding global adaptiveRouting
  const router = createModelRouter({ modelRouting: routing }, {
    agentId: "bot_user",
    userRoute: { profileId: "pb", effort: "medium" },
    fetchImpl: async () => { throw new Error("classifier should not be called for user route"); },
  });
  const selected = await router({});
  assert.equal(selected.profileId, "pb");
  assert.equal(selected.model, "model-b");

  // createInference integrates with bot-owners.json mirror end-to-end
  const dataDir = await mkdtemp(join(tmpdir(), "rokbot-runtime-user-model-"));
  const hostDataDir = join(dataDir, "host-data");
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const store = await new TenantStore(dataDir, { hostDataDir }).load();
  await store.assignAgentOwner(AGENT_ADMIN, PRIMARY_USER_ID);
  await store.assignAgentOwner(AGENT_BOB_1, "u_bob");
  await store.setPolicyForUser("u_bob", {
    permissions: { allowModelSwitch: true },
    model: { profileId: "pb", effort: "medium", allowedProfileIds: ["pa", "pb"] },
  });

  const nonAdaptive = routingFixture();
  nonAdaptive.adaptiveRouting.enabled = false;
  const requests = [];
  const inference = createInference(
    {
      modelRouting: nonAdaptive,
      dataDirectory: dataDir,
      hostDataDir,
      usageDirectory: join(dataDir, "usage"),
      routingDirectory: join(dataDir, "routing"),
    },
    library,
    {},
    {
      fetchImpl: async (_url, options) => {
        const body = JSON.parse(options.body);
        requests.push(body.model);
        return new Response(`data: ${JSON.stringify({ model: body.model, choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
      },
    },
  );
  const runTurn = async (agentId) => {
    const session = inference.port.createSession(() => {}, { agentId });
    const res = session.getExecutor([{ role: "user", content: "hi" }]).stream({}, "turn", []);
    await Array.fromAsync(res.fullStream);
    await res.response;
  };
  await runTurn(AGENT_BOB_1);
  await runTurn(AGENT_ADMIN);
  assert.deepEqual(requests, ["model-b", "model-a"]);

  // effectiveRoute & routeSummary handle scope: 'user'
  assert.equal(effectiveRoute(nonAdaptive, AGENT_BOB_1, { userRoute: { profileId: "pb", effort: "medium" } }).scope, "user");
  assert.equal(routeSummary(nonAdaptive, AGENT_BOB_1, { userRoute: { profileId: "pb", effort: "medium" } }).scope, "user");
  assert.equal(inference.liveModelRouting.summary(AGENT_BOB_1).scope, "user");
  assert.equal(inference.liveModelRouting.summary(AGENT_BOB_1).primary.profileId, "pb");

  // ProposeModelChange / createModelChangeController gating
  const modelFile = join(dataDir, "model.env");
  await new Models(dataDir, { filename: modelFile }).save(nonAdaptive);

  const controller = createModelChangeController({
    dataDir,
    hostDataDir,
    liveRouting: inference.liveModelRouting,
    openModels: () => new Models(dataDir, { filename: modelFile }),
  });
  controller.markConfirmationChannel(true);

  // Member with allowModelSwitch: false is refused
  await store.setPolicyForUser("u_bob", { permissions: { allowModelSwitch: false } });
  await assert.rejects(
    () => controller.plan(AGENT_BOB_1, { primary: "model-a" }, { typedText: "model-a" }),
    /Your administrator has not enabled in-chat model switching for this account\./,
  );
  assert.throws(
    () => planModelChange(nonAdaptive, AGENT_BOB_1, { primary: "model-a" }, {
      typedText: "model-a",
      userPolicy: readAgentUserPolicySync(hostDataDir, AGENT_BOB_1),
    }),
    /Your administrator has not enabled in-chat model switching for this account\./,
  );

  // Re-enable allowModelSwitch with allowedProfileIds: ['pa', 'pb']
  await store.setPolicyForUser("u_bob", {
    permissions: { allowModelSwitch: true },
    model: { profileId: "pb", effort: "medium", allowedProfileIds: ["pa", "pb"] },
  });

  // Outside allowlist -> refused
  await assert.rejects(
    () => controller.plan(AGENT_BOB_1, { primary: "model-c" }, { typedText: "model-c" }),
    /not in the allowed models/,
  );

  // Inside allowlist -> allowed, forces scope: 'bot', never mutates global defaultRoute
  const plan = await controller.plan(AGENT_BOB_1, { primary: "model-a" }, { typedText: "model-a" });
  assert.equal(plan.scope, "bot");
  assert.equal(plan.before.profileId, "pb");
  assert.equal(plan.after.profileId, "pa");

  const { nonce } = controller.propose(plan);
  const resolved = await controller.resolve({ nonce, agentId: AGENT_BOB_1, values: { confirm: "true" } });
  assert.equal(resolved.applied, true);

  const savedRouting = (await new Models(dataDir, { filename: modelFile }).current()).routing;
  assert.equal(savedRouting.defaultRoute.profileId, "pa", "global defaultRoute stays intact");
  assert.equal(savedRouting.botRoutes[AGENT_BOB_1].profileId, "pa", "member switch writes botRoutes[agentId]");

  // Rollback works on bot scope too
  const rbPlan = await controller.plan(AGENT_BOB_1, { action: "rollback" }, { typedText: "rollback" });
  assert.equal(rbPlan.scope, "bot");
  const { nonce: rbNonce } = controller.propose(rbPlan);
  const rbResolved = await controller.resolve({ nonce: rbNonce, agentId: AGENT_BOB_1, values: { confirm: "true" } });
  assert.equal(rbResolved.applied, true);
  const rolledBack = (await new Models(dataDir, { filename: modelFile }).current()).routing;
  assert.equal(rolledBack.botRoutes[AGENT_BOB_1].profileId, "pb");
});

test("HTTP gateway enforces fine-grained permissions, VNC ticket revocation, and Admin/Local policy APIs", { skip }, async (t) => {
  const { createSelfHostServer } = await import("../server/index.mjs");
  const dataDir = await mkdtemp(join(tmpdir(), "rokbot-perms-http-"));
  const hostDataDir = join(dataDir, "host-data");
  await mkdir(join(hostDataDir, "agents", AGENT_ADMIN), { recursive: true });

  const modelFile = join(dataDir, "model.env");
  await new Models(dataDir, { filename: modelFile }).save({
    version: 1,
    providers: [{ id: "p1", name: "P1", apiFormat: "openai", baseUrl: "https://p1.example/v1", apiKey: "sk-test-1234" }],
    profiles: [
      { id: "pa", name: "Model A", providerId: "p1", model: "model-a", efforts: [], contextWindowTokens: 64_000 },
      { id: "pb", name: "Model B", providerId: "p1", model: "model-b", efforts: [], contextWindowTokens: 64_000 },
    ],
    defaultRoute: { profileId: "pa", effort: "default", fallbacks: [] },
    botRoutes: {},
  });

  const sseClients = new Set();
  let createSeq = 0;
  const createdIds = [AGENT_BOB_1, AGENT_BOB_2, GROUP_BOB, TEMPLATE_BOB, DUP_BOB];
  const core = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const urlPath = (req.url || "").split("?")[0];
    if (req.method === "GET" && urlPath === "/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(": ok\n\n");
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
      return;
    }
    if (req.method === "GET" && urlPath.startsWith("/vnc.html")) {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end("<html>vnc</html>");
    }
    const method = urlPath.replace(/^\/api\//, "");
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") : {};
    const reply = (value) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (method === "listAgents") {
      return reply([{ id: AGENT_ADMIN, name: "Admin Bot" }, { id: AGENT_BOB_1, name: "Bob Bot 1" }]);
    }
    if (["createAgent", "createGroup", "duplicateAgent", "createAgentFromTemplate"].includes(method)) {
      const nextId = createdIds[createSeq++] ?? randomUUID();
      return reply({ agent: { id: nextId, name: body.name || "Bot" }, id: nextId });
    }
    if (method === "deleteAgents") {
      return reply({ deletedIds: body.ids ?? [] });
    }
    if (method === "getForeverBoxStatus" || method === "ensureForeverBox") {
      return reply({
        agentId: body.id || body.agentId || AGENT_BOB_1,
        status: "running",
        vncUrl: "http://127.0.0.1:6081/vnc.html?path=websockify?token=2",
      });
    }
    if (method === "getAgentAutomations") {
      return reply([{ id: "auto-1", trigger: { type: "webhook" }, name: "A1", isEnabled: true, createdAt: "2026-01-01" }]);
    }
    return reply({ ok: true, method });
  });
  await new Promise((done) => core.listen(0, "127.0.0.1", done));
  const coreUrl = `http://127.0.0.1:${core.address().port}`;

  const prevBoxHost = process.env.ROKBOT_BOX_HOST;
  process.env.ROKBOT_BOX_HOST = "127.0.0.1";
  const server = await createSelfHostServer({
    dataDir,
    hostDataDir,
    modelFile,
    hostUrl: coreUrl,
    vncUrl: coreUrl,
    forkVncUrl: coreUrl,
    internalToken: "t".repeat(40),
  });
  await server.start(0, "127.0.0.1", 0);
  const origin = `http://127.0.0.1:${server.server.address().port}`;
  t.after(async () => {
    if (prevBoxHost === undefined) delete process.env.ROKBOT_BOX_HOST;
    else process.env.ROKBOT_BOX_HOST = prevBoxHost;
    for (const c of sseClients) c.destroy();
    await server.close();
    await new Promise((done) => core.close(done));
    await rm(dataDir, { recursive: true, force: true });
  });

  const consoleHeaders = { "content-type": "application/json", "x-rokbot-csrf": "1", origin };
  const setup = await fetch(`${origin}/admin/api/setup`, {
    method: "POST",
    headers: consoleHeaders,
    body: JSON.stringify({ setupKey: server.auth.setupKey, password: "admin-password-123" }),
  });
  assert.equal(setup.status, 200);
  const adminCookie = setup.headers.get("set-cookie").split(";")[0];

  const adminReq = async (method, path, body) => {
    const res = await fetch(`${origin}${path}`, {
      method,
      headers: {
        cookie: adminCookie,
        ...(method !== "GET" ? { "x-rokbot-csrf": "1", origin } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, json: await res.json().catch(() => null) };
  };

  // POST /admin/api/users accepts optional policy and returns it on user
  const createBob = await adminReq("POST", "/admin/api/users", {
    username: "bob",
    password: "bob-password-123",
    role: "member",
    policy: {
      permissions: { maxBots: 2 },
      model: { profileId: "pb", allowedProfileIds: ["pa", "pb"] },
    },
  });
  assert.equal(createBob.status, 201);
  assert.equal(createBob.json.user.policy.permissions.maxBots, 2);
  assert.equal(createBob.json.user.policy.model.profileId, "pb");
  const bobId = createBob.json.user.id;

  // GET /admin/api/users returns policy per user + modelProfiles + defaultModelProfileId
  const usersList = await adminReq("GET", "/admin/api/users");
  assert.equal(usersList.status, 200);
  assert.equal(usersList.json.defaultModelProfileId, "pa");
  assert.deepEqual(usersList.json.modelProfiles.map((p) => p.id), ["pa", "pb"]);
  const listedBob = usersList.json.users.find((u) => u.id === bobId);
  assert.equal(listedBob.policy.permissions.maxBots, 2);

  // Pair devices for admin and bob
  const pair = async (userId, deviceName) => {
    const k = await adminReq("POST", "/admin/api/pairing-keys", { userId });
    const res = await fetch(`${origin}/connect/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pairingKey: k.json.pairingKey, deviceName, platform: "desktop" }),
    });
    return (await res.json()).token;
  };
  const adminToken = await pair(PRIMARY_USER_ID, "Admin Mac");
  const bobToken = await pair(bobId, "Bob Mac");

  const rpc = async (method, token, body = {}) => {
    const res = await fetch(`${origin}/api/${method}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json().catch(() => null) };
  };

  // GET /local/status reports permissions & modelPolicy
  const bobStatus = await (await fetch(`${origin}/local/status`, { headers: { authorization: `Bearer ${bobToken}` } })).json();
  assert.equal(bobStatus.permissions.maxBots, 2);
  assert.equal(bobStatus.permissions.virtualComputer, true);
  assert.equal(bobStatus.permissions.allowModelSwitch, false);
  assert.deepEqual(bobStatus.modelPolicy, { profileId: "pb", effort: "default", allowedProfileIds: ["pa", "pb"] });

  const adminStatus = await (await fetch(`${origin}/local/status`, { headers: { authorization: `Bearer ${adminToken}` } })).json();
  assert.equal(adminStatus.permissions.allowModelSwitch, true);
  assert.equal(adminStatus.permissions.virtualComputer, true);

  // Create 1st bot (succeeds) and test virtual computer + ticket issuance + SSE
  const c1 = await rpc("createAgent", bobToken, { name: "Bob 1" });
  assert.equal(c1.status, 200);
  const boxStatus = await rpc("ensureForeverBox", bobToken, { id: AGENT_BOB_1 });
  assert.equal(boxStatus.status, 200);
  const vncUrl = new URL(boxStatus.json.vncUrl);
  const ticket = vncUrl.searchParams.get("ticket");
  assert.ok(ticket, "ticket issued in ensureForeverBox reply");

  // Ticket works while virtualComputer is enabled
  const vncOk = await fetch(`${origin}${vncUrl.pathname}?ticket=${encodeURIComponent(ticket)}`);
  assert.equal(vncOk.status, 200);

  // Open SSE stream for Bob before disabling virtualComputer
  const abortSse = new AbortController();
  const sseRes = await fetch(`${origin}/events`, {
    headers: { authorization: `Bearer ${bobToken}` },
    signal: abortSse.signal,
  });
  assert.equal(sseRes.status, 200);
  const sseReader = sseRes.body.getReader();

  // Disable virtualComputer via PUT /admin/api/users/:id/policy -> revokes active VNC tickets
  const putPolicy = await adminReq("PUT", `/admin/api/users/${bobId}/policy`, {
    permissions: { virtualComputer: false },
  });
  assert.equal(putPolicy.status, 200);
  assert.equal(putPolicy.json.policy.permissions.virtualComputer, false);

  const getPolicy = await adminReq("GET", `/admin/api/users/${bobId}/policy`);
  assert.equal(getPolicy.status, 200);
  assert.equal(getPolicy.json.policy.permissions.virtualComputer, false);

  // Previously issued ticket was revoked (401) and bearer VNC request is 403
  const vncTicketAfter = await fetch(`${origin}${vncUrl.pathname}?ticket=${encodeURIComponent(ticket)}`);
  assert.equal(vncTicketAfter.status, 401);
  const vncBearerAfter = await fetch(`${origin}${vncUrl.pathname}`, {
    headers: { authorization: `Bearer ${bobToken}` },
  });
  assert.equal(vncBearerAfter.status, 403);

  // RPCs gated with 403
  for (const method of ["getForeverBoxStatus", "ensureForeverBox", "handBackForeverBox"]) {
    assert.equal((await rpc(method, bobToken, { id: AGENT_BOB_1 })).status, 403);
  }

  // forever-box SSE frame is dropped while normal transcript frame is delivered
  for (const client of sseClients) {
    client.write(`data: ${JSON.stringify({ channel: "forever-box", payload: { status: "secret-box" } })}\n\n`);
    client.write(`data: ${JSON.stringify({ channel: "transcript", payload: { type: "appended", agentId: AGENT_BOB_1, entry: { text: "marker-ok" } } })}\n\n`);
  }
  const decoder = new TextDecoder();
  let sseText = "";
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && !sseText.includes("marker-ok")) {
    const step = await Promise.race([sseReader.read(), new Promise((r) => setTimeout(() => r({ done: true }), 400))]);
    if (step.done || !step.value) break;
    sseText += decoder.decode(step.value, { stream: true });
  }
  abortSse.abort();
  assert.ok(sseText.includes("marker-ok"));
  assert.ok(!sseText.includes("secret-box"));

  // maxBots quota enforcement: currently 1 bot, maxBots=2 -> 2nd succeeds, 3rd fails 403
  assert.equal((await rpc("createAgent", bobToken, { name: "Bob 2" })).status, 200);
  for (const [method, body] of [
    ["createAgent", { name: "Bob 3" }],
    ["createGroup", { name: "Group", memberAgentIds: [AGENT_BOB_1] }],
    ["duplicateAgent", { id: AGENT_BOB_1 }],
    ["createAgentFromTemplate", { agentId: AGENT_BOB_1, shareId: "s", name: "T" }],
  ]) {
    assert.equal((await rpc(method, bobToken, body)).status, 403, `${method} blocked at maxBots`);
  }

  // Deleting a bot frees quota; createBots: false blocks creation even below quota
  assert.equal((await rpc("deleteAgents", bobToken, { ids: [AGENT_BOB_2] })).status, 200);
  await adminReq("PATCH", `/admin/api/users/${bobId}`, {
    policy: { permissions: { createBots: false } },
  });
  assert.equal((await rpc("createAgent", bobToken, { name: "Blocked" })).status, 403);

  // automations: false blocks all 9 automation RPCs
  await adminReq("PUT", `/admin/api/users/${bobId}/policy`, {
    permissions: { automations: false },
  });
  for (const method of [
    "createAgentAutomation",
    "updateAgentAutomation",
    "deleteAgentAutomation",
    "setAgentAutomationEnabled",
    "runAgentAutomationNow",
    "rerunAutomationFromCard",
    "acceptAutomationSuggestion",
    "getAutomationWebhookCredential",
    "runAutomationWebhook",
  ]) {
    assert.equal((await rpc(method, bobToken, { id: AGENT_BOB_1 })).status, 403, `${method} blocked`);
  }

  // voice: false blocks HTTP voice/audio routes and voice RPCs
  await adminReq("PUT", `/admin/api/users/${bobId}/policy`, {
    permissions: { voice: false },
  });
  for (const [method, path, body] of [
    ["GET", "/local/voice/status", undefined],
    ["POST", "/local/voice/session", { agentId: AGENT_BOB_1 }],
    ["GET", "/local/voice/options", undefined],
    ["PUT", "/local/voice/preference", { agentId: AGENT_BOB_1, voice: { id: "" } }],
    ["POST", "/local/audio/transcriptions", {}],
    ["POST", "/local/audio/speech", { agentId: AGENT_BOB_1, text: "hi" }],
  ]) {
    const res = await fetch(`${origin}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${bobToken}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    assert.equal(res.status, 403, `${method} ${path} blocked`);
  }
  for (const [method, body] of [
    ["transcribeAudio", {}],
    ["previewVoice", {}],
    ["recordVoiceCall", { record: { agentId: AGENT_BOB_1 } }],
    ["setVoiceCallPresence", { id: AGENT_BOB_1 }],
    ["getVoiceCall", { id: AGENT_BOB_1 }],
    ["nudgeVoiceCall", { id: AGENT_BOB_1 }],
    ["readVoiceCallSentMessages", { id: AGENT_BOB_1 }],
  ]) {
    assert.equal((await rpc(method, bobToken, body)).status, 403, `${method} blocked`);
  }

  // sharing: false blocks making canvas public and regenerating public link, allows setting private
  const canvasStore = new CanvasStore(dataDir, { compile: async (src) => ({ ok: true, code: src }) });
  const createdCanvas = await canvasStore.write({
    agentId: AGENT_BOB_1,
    title: "Bob Canvas",
    source: "export default function App() { return null; }",
  });
  assert.equal(createdCanvas.ok, true);
  const canvas = createdCanvas.meta;
  await adminReq("PUT", `/admin/api/users/${bobId}/policy`, {
    permissions: { sharing: false },
  });
  const pubRes = await fetch(`${origin}/local/canvases/${canvas.id}/visibility`, {
    method: "POST",
    headers: { authorization: `Bearer ${bobToken}`, "content-type": "application/json" },
    body: JSON.stringify({ visibility: "public" }),
  });
  assert.equal(pubRes.status, 403);
  const privRes = await fetch(`${origin}/local/canvases/${canvas.id}/visibility`, {
    method: "POST",
    headers: { authorization: `Bearer ${bobToken}`, "content-type": "application/json" },
    body: JSON.stringify({ visibility: "private" }),
  });
  assert.equal(privRes.status, 200);
  const linkRes = await fetch(`${origin}/local/canvases/${canvas.id}/link`, {
    method: "POST",
    headers: { authorization: `Bearer ${bobToken}`, "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(linkRes.status, 403);

  // Admin is never restricted by member permissions
  assert.equal((await rpc("getForeverBoxStatus", adminToken, { id: AGENT_ADMIN })).status, 200);
  assert.equal((await rpc("createAgent", adminToken, { name: "Admin Extra" })).status, 200);
});

test("member allowModelSwitch and admin promotion enable scoped and Host model configuration cleanly", async (t) => {
  const { createSelfHostServer } = await import("../server/index.mjs");
  const { Models } = await import("../server/models.mjs");
  const dataDir = await mkdtemp(join(tmpdir(), "rokbot-member-model-"));
  const hostDataDir = join(dataDir, "host-data");
  await mkdir(join(hostDataDir, "agents", AGENT_ADMIN), { recursive: true });
  await mkdir(join(hostDataDir, "agents", AGENT_BOB_1), { recursive: true });

  const modelFile = join(dataDir, "model.env");
  await new Models(dataDir, { filename: modelFile }).save({
    version: 1,
    providers: [{ id: "p1", name: "P1", apiFormat: "openai", baseUrl: "https://p1.example/v1", apiKey: "sk-host-secret-9999" }],
    profiles: [
      { id: "pa", name: "Model A", providerId: "p1", model: "model-a", efforts: ["low", "high"], contextWindowTokens: 64_000 },
      { id: "pb", name: "Model B", providerId: "p1", model: "model-b", efforts: ["medium"], contextWindowTokens: 64_000 },
      { id: "pc", name: "Model C", providerId: "p1", model: "model-c", efforts: [], contextWindowTokens: 64_000 },
    ],
    defaultRoute: { profileId: "pa", effort: "low", fallbacks: [] },
    botRoutes: {
      [AGENT_ADMIN]: { profileId: "pc", effort: "default" },
    },
  });

  const core = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const urlPath = (req.url || "").split("?")[0];
    if (req.method === "GET" && urlPath === "/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      return res.end(": ok\n\n");
    }
    res.writeHead(200, { "content-type": "application/json" });
    if (urlPath.endsWith("/listAgents")) {
      return res.end(JSON.stringify([{ id: AGENT_ADMIN, name: "Admin Bot" }, { id: AGENT_BOB_1, name: "Bob Bot 1" }]));
    }
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((done) => core.listen(0, "127.0.0.1", done));
  const coreUrl = `http://127.0.0.1:${core.address().port}`;

  const server = await createSelfHostServer({
    dataDir,
    hostDataDir,
    modelFile,
    hostUrl: coreUrl,
    vncUrl: coreUrl,
    forkVncUrl: coreUrl,
    internalToken: "t".repeat(40),
  });
  await server.start(0, "127.0.0.1", 0);
  const origin = `http://127.0.0.1:${server.server.address().port}`;
  t.after(async () => {
    await server.close();
    await new Promise((done) => core.close(done));
    await rm(dataDir, { recursive: true, force: true });
  });

  const setup = await fetch(`${origin}/admin/api/setup`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-rokbot-csrf": "1", origin },
    body: JSON.stringify({ setupKey: server.auth.setupKey, password: "admin-password-123" }),
  });
  assert.equal(setup.status, 200);
  const adminCookie = setup.headers.get("set-cookie").split(";")[0];

  const createBob = await fetch(`${origin}/admin/api/users`, {
    method: "POST",
    headers: { cookie: adminCookie, "content-type": "application/json", "x-rokbot-csrf": "1", origin },
    body: JSON.stringify({
      username: "bob",
      password: "bob-password-123",
      role: "member",
      policy: {
        permissions: { allowModelSwitch: true },
        model: { profileId: "pa", allowedProfileIds: ["pa", "pb"] },
      },
    }),
  });
  assert.equal(createBob.status, 201);
  const bobId = (await createBob.json()).user.id;
  await server.tenants.assignAgentOwner(AGENT_ADMIN, PRIMARY_USER_ID);
  await server.tenants.assignAgentOwner(AGENT_BOB_1, bobId);

  // Pair Bob via username + password (pairedWith = "user-password")
  const pairBob = await fetch(`${origin}/connect/pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "bob", password: "bob-password-123", deviceName: "Bob Desktop", platform: "desktop" }),
  });
  assert.equal(pairBob.status, 201);
  const bobToken = (await pairBob.json()).token;

  // 1) Member with allowModelSwitch=true sees modelConfigScope="member" and scoped /local/model
  const bobStatus = await fetch(`${origin}/local/status`, {
    headers: { authorization: `Bearer ${bobToken}` },
  }).then((r) => r.json());
  assert.equal(bobStatus.role, "member");
  assert.equal(bobStatus.canConfigureModel, true);
  assert.equal(bobStatus.modelConfigScope, "member");

  const bobModelGet = await fetch(`${origin}/local/model`, {
    headers: { authorization: `Bearer ${bobToken}` },
  });
  assert.equal(bobModelGet.status, 200);
  const bobModelJson = await bobModelGet.json();
  assert.equal(bobModelJson.scope, "member");
  assert.equal(bobModelJson.canConfigureModel, true);
  assert.deepEqual(bobModelJson.config.providers, [{ id: "p1", name: "P1" }], "member receives only provider id and display name without secrets");
  assert.equal(bobModelJson.config.providers[0].apiKey, undefined);
  assert.deepEqual(bobModelJson.config.profiles.map((p) => p.id), ["pa", "pb"]);
  assert.equal(bobModelJson.config.botRoutes[AGENT_ADMIN], undefined, "member must not see admin bot routes");
  assert.equal(bobModelJson.userModelPolicy.profileId, "pa");

  // 2) Member can save userDefaultRoute and own Bot route without mutating Host-wide config
  const bobModelPutOk = await fetch(`${origin}/local/model`, {
    method: "PUT",
    headers: { authorization: `Bearer ${bobToken}`, "content-type": "application/json" },
    body: JSON.stringify({
      userDefaultRoute: { profileId: "pb", effort: "medium" },
      botRoutes: { [AGENT_BOB_1]: { profileId: "pa", effort: "high" } },
    }),
  });
  assert.equal(bobModelPutOk.status, 200);
  const savedUserPolicy = server.tenants.policyForUser(bobId);
  assert.equal(savedUserPolicy.model.profileId, "pb");
  assert.equal(savedUserPolicy.model.effort, "medium");
  const hostAfterMemberPut = await server.models.current();
  assert.equal(hostAfterMemberPut.routing.defaultRoute.profileId, "pa", "Host defaultRoute must remain unchanged");
  assert.equal(hostAfterMemberPut.routing.botRoutes[AGENT_ADMIN].profileId, "pc", "Admin bot route must remain unchanged");
  assert.equal(hostAfterMemberPut.routing.botRoutes[AGENT_BOB_1].profileId, "pa");

  // 3) Member is blocked from disallowed profile or another user's Bot
  const bobBadProfile = await fetch(`${origin}/local/model`, {
    method: "PUT",
    headers: { authorization: `Bearer ${bobToken}`, "content-type": "application/json" },
    body: JSON.stringify({ userDefaultRoute: { profileId: "pc", effort: "default" }, botRoutes: {} }),
  });
  assert.equal(bobBadProfile.status, 403);
  const bobBadAgent = await fetch(`${origin}/local/model`, {
    method: "PUT",
    headers: { authorization: `Bearer ${bobToken}`, "content-type": "application/json" },
    body: JSON.stringify({ botRoutes: { [AGENT_ADMIN]: { profileId: "pa", effort: "low" } } }),
  });
  assert.equal(bobBadAgent.status, 403);

  // 4) Promote Bob to admin: existing user-password device immediately gains host model privileges
  // and step-up verification accepts Bob's own password
  const promoteRes = await fetch(`${origin}/admin/api/users/${bobId}`, {
    method: "PATCH",
    headers: { cookie: adminCookie, "content-type": "application/json", "x-rokbot-csrf": "1", origin },
    body: JSON.stringify({ role: "admin" }),
  });
  assert.equal(promoteRes.status, 200);
  const promotedUser = (await promoteRes.json()).user;
  assert.equal(promotedUser.role, "admin");
  assert.equal(promotedUser.policy.permissions.allowModelSwitch, true);

  const promotedStatus = await fetch(`${origin}/local/status`, {
    headers: { authorization: `Bearer ${bobToken}` },
  }).then((r) => r.json());
  assert.equal(promotedStatus.role, "admin");
  assert.equal(promotedStatus.isAdmin, true);
  assert.equal(promotedStatus.canConfigureModel, true);
  assert.equal(promotedStatus.modelConfigScope, "host");

  const promotedModelGet = await fetch(`${origin}/local/model`, {
    headers: { authorization: `Bearer ${bobToken}` },
  });
  assert.equal(promotedModelGet.status, 200);
  const promotedModelJson = await promotedModelGet.json();
  assert.equal(promotedModelJson.scope, "host");
  assert.equal(promotedModelJson.config.providers.length, 1);

  // Also test step-up verification for a newly paired pairing-key device belonging to promoted admin
  const pkRes = await fetch(`${origin}/admin/api/pairing-keys`, {
    method: "POST",
    headers: { cookie: adminCookie, "content-type": "application/json", "x-rokbot-csrf": "1", origin },
    body: JSON.stringify({ userId: bobId }),
  });
  const { pairingKey } = await pkRes.json();
  const pairBobKey = await fetch(`${origin}/connect/pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pairingKey, deviceName: "Bob Key Device", platform: "desktop" }),
  });
  const bobKeyToken = (await pairBobKey.json()).token;
  assert.equal((await fetch(`${origin}/local/model`, {
    headers: { authorization: `Bearer ${bobKeyToken}`, "x-rokbot-admin-password": "bob-password-123" },
  })).status, 200);
});
