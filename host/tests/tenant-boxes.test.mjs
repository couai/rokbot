import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { TenantBoxManager, classifyDockerError, sharedUserUid } from "../deploy/tenant-box-manager.mjs";
import {
  BOX_QUOTA_PRESETS,
  PRIMARY_USER_ID,
  TenantStore,
  defaultTenantBoxSettings,
  normalizeTenantBoxSettings,
  validateBoxConfig,
  validateTenantBoxSettings,
} from "../server/tenants.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const HAS_SERVER_DEPS = existsSync(join(HERE, "../server/node_modules/ws"));

function fakeDocker() {
  const calls = [];
  const networks = new Set();
  const containers = new Map();
  const runner = async (args) => {
    calls.push([...args]);
    if (args[0] === "network" && args[1] === "inspect") {
      if (!networks.has(args[2])) throw new Error(`no such network: ${args[2]}`);
      return { stdout: "[]", stderr: "" };
    }
    if (args[0] === "network" && args[1] === "create") {
      networks.add(args[args.length - 1]);
      return { stdout: args[args.length - 1], stderr: "" };
    }
    if (args[0] === "network" && args[1] === "rm") {
      networks.delete(args[2]);
      return { stdout: args[2], stderr: "" };
    }
    if (args[0] === "run") {
      const name = args[args.indexOf("--name") + 1];
      containers.set(name, { args: [...args] });
      return { stdout: `cid-${name}`, stderr: "" };
    }
    if (args[0] === "rm") {
      const name = args[args.length - 1];
      containers.delete(name);
      return { stdout: name, stderr: "" };
    }
    if (args[0] === "exec") {
      return { stdout: "", stderr: "" };
    }
    return { stdout: "", stderr: "" };
  };
  return { calls, networks, containers, runner };
}

test("TenantStore persists per-user box quotas (2c4g default, 4c8g optional) and rejects custom images", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "rokbot-tenant-box-store-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  const store = await new TenantStore(dataDir).load();
  const def = store.boxConfigForUser("u_alice");
  assert.equal(def.preset, "standard");
  assert.equal(def.cpus, 2);
  assert.equal(def.memoryMb, 4096);
  assert.equal(def.onDemand, true);
  assert.equal(def.enabled, true);

  const upgraded = await store.setBoxConfigForUser("u_alice", { preset: "high", idleStopMinutes: 45 });
  assert.equal(upgraded.preset, "high");
  assert.equal(upgraded.cpus, 4);
  assert.equal(upgraded.memoryMb, 8192);
  assert.equal(upgraded.idleStopMinutes, 45);

  // Explicit cpus/memoryMb pair works for allowed tiers only.
  const backToStd = await store.setBoxConfigForUser("u_alice", { cpus: 2, memoryMb: 4096 });
  assert.equal(backToStd.preset, "standard");

  assert.throws(() => validateBoxConfig({ cpus: 8, memoryMb: 16384 }), (e) => e.status === 400);
  assert.throws(() => validateBoxConfig({ cpus: 2, memoryMb: 8192 }), (e) => e.status === 400);
  assert.throws(() => validateBoxConfig({ preset: "ultra" }), (e) => e.status === 400);
  assert.throws(() => validateBoxConfig({ image: "evil/custom:latest" }), (e) => e.status === 400);
  assert.throws(() => validateBoxConfig({ idleStopMinutes: 1 }), (e) => e.status === 400);

  await store.removeUserWorkspace("u_alice");
  assert.equal(store.allBoxConfigs().u_alice, undefined);
});

test("TenantBoxManager launches isolated on-demand per-user containers with unified image, isolated networks, and idle auto-stop", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "rokbot-tenant-box-mgr-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  const tenants = await new TenantStore(dataDir).load();
  await tenants.setBoxConfigForUser("u_bob", { preset: "high", idleStopMinutes: 10 });

  let clock = 1_700_000_000_000;
  const docker = fakeDocker();
  const manager = new TenantBoxManager({
    tenants,
    boxImage: "ghcr.io/rokbot/box:v2026.12",
    docker: docker.runner,
    now: () => clock,
  });

  // Non-resident by default: nothing started before demand.
  assert.equal(manager.statusForUser("u_alice").state, "stopped");
  assert.equal(manager.statusForUser("u_alice").resident, false);
  assert.equal(docker.calls.length, 0);

  // Concurrent ensureBox calls for the same user coalesce into one docker run.
  const [alice1, alice2] = await Promise.all([
    manager.ensureBox("u_alice"),
    manager.ensureBox("u_alice"),
  ]);
  assert.equal(alice1.state, "running");
  assert.equal(alice2.state, "running");
  assert.equal(docker.calls.filter((c) => c[0] === "run").length, 1);

  const bob = await manager.ensureBox("u_bob");
  assert.equal(bob.state, "running");
  assert.equal(bob.quota.cpus, 4);
  assert.equal(bob.quota.memoryMb, 8192);

  // Separate isolated Docker networks per user.
  assert.notEqual(alice1.networkName, bob.networkName);
  assert.ok(docker.networks.has(alice1.networkName));
  assert.ok(docker.networks.has(bob.networkName));

  // Verify exact docker run flags: unified Host image, --restart=no, isolated network & workspace, exact CPU/RAM.
  const aliceArgs = docker.containers.get(alice1.containerName).args;
  const bobArgs = docker.containers.get(bob.containerName).args;
  assert.equal(aliceArgs[aliceArgs.length - 1], "ghcr.io/rokbot/box:v2026.12");
  assert.equal(bobArgs[bobArgs.length - 1], "ghcr.io/rokbot/box:v2026.12");
  assert.ok(aliceArgs.includes("--restart=no"));
  assert.equal(aliceArgs[aliceArgs.indexOf("--network") + 1], alice1.networkName);
  assert.equal(bobArgs[bobArgs.indexOf("--network") + 1], bob.networkName);
  assert.equal(aliceArgs[aliceArgs.indexOf("--cpus") + 1], "2");
  assert.equal(aliceArgs[aliceArgs.indexOf("--memory") + 1], "4096m");
  assert.equal(bobArgs[bobArgs.indexOf("--cpus") + 1], "4");
  assert.equal(bobArgs[bobArgs.indexOf("--memory") + 1], "8192m");
  const aliceVol = aliceArgs[aliceArgs.indexOf("-v") + 1];
  const bobVol = bobArgs[bobArgs.indexOf("-v") + 1];
  assert.notEqual(aliceVol, bobVol);
  assert.ok(aliceVol.includes("u_alice"));
  assert.ok(bobVol.includes("u_bob"));

  // Idle auto-stop: advance 12 minutes -> Bob (10m timeout) stops, Alice (30m timeout) stays running.
  clock += 12 * 60_000;
  manager.touchBox("u_alice");
  const swept = await manager.sweepIdleBoxes();
  assert.deepEqual(swept, ["u_bob"]);
  assert.equal(manager.statusForUser("u_bob").state, "stopped");
  assert.equal(manager.statusForUser("u_alice").state, "running");

  // Disabling a user's box prevents on-demand launch.
  await tenants.setBoxConfigForUser("u_bob", { enabled: false });
  await assert.rejects(manager.ensureBox("u_bob"), (e) => e.status === 403);

  // Removing a user stops their container and deletes their isolated network.
  await manager.stopBox("u_alice", { removeNetwork: true });
  assert.equal(manager.statusForUser("u_alice").state, "stopped");
  assert.equal(docker.networks.has(alice1.networkName), false);
});

test("admin API exposes per-user box status, quota management, lifecycle controls, and cleanup on delete", {
  skip: HAS_SERVER_DEPS ? false : "host/server/node_modules not installed",
}, async (t) => {
  const { createSelfHostServer } = await import("../server/index.mjs");
  const dataDir = await mkdtemp(join(tmpdir(), "rokbot-tenant-box-http-"));
  const docker = fakeDocker();

  const core = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((done) => core.listen(0, "127.0.0.1", done));
  const coreUrl = `http://127.0.0.1:${core.address().port}`;

  const server = await createSelfHostServer({
    dataDir,
    hostDataDir: join(dataDir, "host-data"),
    hostUrl: coreUrl,
    vncUrl: coreUrl,
    forkVncUrl: coreUrl,
    internalToken: "t".repeat(40),
    boxImage: "rokbot-box:host-unified",
    boxDocker: docker.runner,
  });
  await server.start(0, "127.0.0.1", 0);
  const origin = `http://127.0.0.1:${server.server.address().port}`;
  t.after(async () => {
    await server.close();
    await new Promise((done) => core.close(done));
    await rm(dataDir, { recursive: true, force: true });
  });

  const headers = { "content-type": "application/json", "x-rokbot-csrf": "1", origin };
  const setup = await fetch(`${origin}/admin/api/setup`, {
    method: "POST",
    headers,
    body: JSON.stringify({ setupKey: server.auth.setupKey, password: "admin-password-123" }),
  });
  assert.equal(setup.status, 200);
  const cookie = setup.headers.get("set-cookie").split(";")[0];
  const adminReq = async (method, path, body) => {
    const res = await fetch(`${origin}${path}`, {
      method,
      headers: { ...headers, cookie },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, json: await res.json().catch(() => null) };
  };

  // Creating user with custom box image must be rejected before creating the user.
  const badCreate = await adminReq("POST", "/admin/api/users", {
    username: "badbox", password: "password-1234", role: "member", box: { image: "custom:latest" },
  });
  assert.equal(badCreate.status, 400);
  assert.equal(server.auth.users().some((u) => u.username === "badbox"), false);

  // Creating user with 4c8g preset succeeds and returns box metadata.
  const created = await adminReq("POST", "/admin/api/users", {
    username: "alice", displayName: "Alice", password: "alice-password-123", role: "member",
    box: { preset: "high" },
  });
  assert.equal(created.status, 201);
  assert.equal(created.json.user.box.quota.cpus, 4);
  assert.equal(created.json.user.box.quota.memoryMb, 8192);
  assert.equal(created.json.user.box.image, "rokbot-box:host-unified");
  assert.equal(created.json.user.box.state, "stopped");

  const list = await adminReq("GET", "/admin/api/users");
  assert.equal(list.status, 200);
  assert.equal(list.json.boxImage, "rokbot-box:host-unified");
  assert.equal(list.json.boxPresets.length, Object.keys(BOX_QUOTA_PRESETS).length);
  const aliceRow = list.json.users.find((u) => u.username === "alice");
  assert.equal(aliceRow.box.quota.preset, "high");

  // Admin can start, inspect, update quota, and stop user's on-demand box.
  const started = await adminReq("POST", `/admin/api/users/${aliceRow.id}/box/start`, {});
  assert.equal(started.status, 200);
  assert.equal(started.json.box.state, "running");
  assert.ok(docker.networks.has(started.json.box.networkName));

  const badImgPut = await adminReq("PUT", `/admin/api/users/${aliceRow.id}/box`, { image: "other:1" });
  assert.equal(badImgPut.status, 400);

  const updated = await adminReq("PUT", `/admin/api/users/${aliceRow.id}/box`, { preset: "standard", idleStopMinutes: 20 });
  assert.equal(updated.status, 200);
  assert.equal(updated.json.box.quota.cpus, 2);
  assert.equal(updated.json.box.quota.memoryMb, 4096);
  assert.equal(updated.json.box.quota.idleStopMinutes, 20);

  const stopped = await adminReq("POST", `/admin/api/users/${aliceRow.id}/box/stop`, {});
  assert.equal(stopped.status, 200);
  assert.equal(stopped.json.box.state, "stopped");
  assert.equal(docker.networks.has(started.json.box.networkName), false, "box/stop removes isolated Docker network");

  // Starting again recreates the network, and deleting user removes it too.
  const restarted = await adminReq("POST", `/admin/api/users/${aliceRow.id}/box/start`, {});
  assert.equal(restarted.status, 200);
  assert.ok(docker.networks.has(restarted.json.box.networkName));

  // Deleting user removes their isolated Docker network as well.
  const deleted = await adminReq("DELETE", `/admin/api/users/${aliceRow.id}`);
  assert.equal(deleted.status, 200);
  assert.equal(docker.networks.has(started.json.box.networkName), false);
});

test("box/start returns actionable 503 errors (never raw 500) when Docker CLI or socket is unavailable", {
  skip: HAS_SERVER_DEPS ? false : "host/server/node_modules not installed",
}, async (t) => {
  const { createSelfHostServer } = await import("../server/index.mjs");
  const cases = [
    {
      name: "ENOENT",
      err: Object.assign(new Error("spawn docker ENOENT"), { code: "ENOENT" }),
      expectMatch: /Docker CLI|ROKBOT_BOX_MANAGER_URL/,
    },
    {
      name: "EACCES",
      err: Object.assign(new Error("permission denied while trying to connect to the Docker daemon socket"), { stderr: "permission denied" }),
      expectMatch: /permission denied|\/var\/run\/docker\.sock/i,
    },
    {
      name: "daemon down",
      err: Object.assign(new Error("Cannot connect to the Docker daemon at unix:///var/run/docker.sock"), { stderr: "Cannot connect to the Docker daemon" }),
      expectMatch: /Docker 守护进程|\/var\/run\/docker\.sock/,
    },
  ];

  for (const scenario of cases) {
    const dataDir = await mkdtemp(join(tmpdir(), "rokbot-tenant-box-503-"));
    const core = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise((done) => core.listen(0, "127.0.0.1", done));
    const coreUrl = `http://127.0.0.1:${core.address().port}`;
    const failingDocker = async () => { throw scenario.err; };
    const server = await createSelfHostServer({
      dataDir,
      hostDataDir: join(dataDir, "host-data"),
      hostUrl: coreUrl,
      vncUrl: coreUrl,
      forkVncUrl: coreUrl,
      internalToken: "t".repeat(40),
      boxImage: "rokbot-box:host-unified",
      boxDocker: failingDocker,
    });
    await server.start(0, "127.0.0.1", 0);
    const origin = `http://127.0.0.1:${server.server.address().port}`;
    t.after(async () => {
      await server.close();
      await new Promise((done) => core.close(done));
      await rm(dataDir, { recursive: true, force: true });
    });

    const headers = { "content-type": "application/json", "x-rokbot-csrf": "1", origin };
    const setup = await fetch(`${origin}/admin/api/setup`, {
      method: "POST",
      headers,
      body: JSON.stringify({ setupKey: server.auth.setupKey, password: "admin-password-123" }),
    });
    const cookie = setup.headers.get("set-cookie").split(";")[0];

    const res = await fetch(`${origin}/admin/api/users/default/box/start`, {
      method: "POST",
      headers: { ...headers, cookie },
      body: "{}",
    });
    assert.equal(res.status, 503, `${scenario.name} must answer 503 instead of 500`);
    const body = await res.json();
    assert.match(body.error, scenario.expectMatch, scenario.name);

    const status = await (await fetch(`${origin}/admin/api/users/default/box`, { headers: { cookie } })).json();
    assert.equal(status.box.state, "error");
    assert.match(status.box.error, scenario.expectMatch);
  }
});

test("TenantBoxManager supports external box manager HTTP API (ROKBOT_BOX_MANAGER_URL)", {
  skip: HAS_SERVER_DEPS ? false : "host/server/node_modules not installed",
}, async (t) => {
  const { createSelfHostServer } = await import("../server/index.mjs");
  const dataDir = await mkdtemp(join(tmpdir(), "rokbot-tenant-box-remote-"));
  const requests = [];
  let failRemote = false;

  const core = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((done) => core.listen(0, "127.0.0.1", done));
  const coreUrl = `http://127.0.0.1:${core.address().port}`;

  const remoteManager = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      requests.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(raw || "{}") });
      if (req.headers.authorization !== "Bearer secret-mgr-token") {
        res.writeHead(401, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: "unauthorized" }));
      }
      if (failRemote) {
        res.writeHead(502, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: "backend overloaded" }));
      }
      if (req.url.endsWith("/start")) {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ endpoint: "http://10.0.0.42:6081", port: 6081 }));
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ stopped: true }));
    });
  });
  await new Promise((done) => remoteManager.listen(0, "127.0.0.1", done));
  const managerUrl = `http://127.0.0.1:${remoteManager.address().port}`;

  const server = await createSelfHostServer({
    dataDir,
    hostDataDir: join(dataDir, "host-data"),
    hostUrl: coreUrl,
    vncUrl: coreUrl,
    forkVncUrl: coreUrl,
    internalToken: "t".repeat(40),
    boxImage: "rokbot-box:remote-1",
    boxManagerUrl: managerUrl,
    boxManagerToken: "secret-mgr-token",
  });
  await server.start(0, "127.0.0.1", 0);
  const origin = `http://127.0.0.1:${server.server.address().port}`;
  t.after(async () => {
    await server.close();
    await new Promise((done) => remoteManager.close(done));
    await new Promise((done) => core.close(done));
    await rm(dataDir, { recursive: true, force: true });
  });

  const headers = { "content-type": "application/json", "x-rokbot-csrf": "1", origin };
  const setup = await fetch(`${origin}/admin/api/setup`, {
    method: "POST",
    headers,
    body: JSON.stringify({ setupKey: server.auth.setupKey, password: "admin-password-123" }),
  });
  const cookie = setup.headers.get("set-cookie").split(";")[0];

  const list = await (await fetch(`${origin}/admin/api/users`, { headers: { cookie } })).json();
  assert.equal(list.boxRuntime.mode, "remote");
  assert.equal(list.boxRuntime.available, true);

  const started = await (await fetch(`${origin}/admin/api/users/default/box/start`, {
    method: "POST",
    headers: { ...headers, cookie },
    body: "{}",
  })).json();
  assert.equal(started.box.mode, "remote");
  assert.equal(started.box.state, "running");
  assert.equal(started.box.endpoint, "http://10.0.0.42:6081");
  assert.equal(started.box.port, 6081);

  const stopped = await (await fetch(`${origin}/admin/api/users/default/box/stop`, {
    method: "POST",
    headers: { ...headers, cookie },
    body: "{}",
  })).json();
  assert.equal(stopped.box.state, "stopped");
  assert.equal(requests.length, 2);

  failRemote = true;
  const failed = await fetch(`${origin}/admin/api/users/default/box/start`, {
    method: "POST",
    headers: { ...headers, cookie },
    body: "{}",
  });
  assert.equal(failed.status, 503);
  const failBody = await failed.json();
  assert.match(failBody.error, /backend overloaded/);
});

test("compose templates forward ROKBOT_BOX_IMAGE into the host container environment", () => {
  const imagesCompose = readFileSync(join(HERE, "../release/docker-compose.images.yml"), "utf8");
  const sourceCompose = readFileSync(join(HERE, "../release/compose.yaml"), "utf8");
  const hostSection = (text) => text.split(/\n  box:/)[0];
  assert.match(hostSection(imagesCompose), /^\s+ROKBOT_BOX_IMAGE:\s+\$\{ROKBOT_BOX_IMAGE:-/m);
  assert.match(hostSection(sourceCompose), /^\s+ROKBOT_BOX_IMAGE:\s+\$\{ROKBOT_BOX_IMAGE:-/m);
});

test("tenantBox settings validate all three modes, backfill legacy stores, and persist safely under concurrency", async (t) => {
  const defaults = defaultTenantBoxSettings();
  assert.equal(defaults.mode, "per-user");
  assert.equal(defaults.perUser.defaultPreset, "standard");
  assert.equal(defaults.perUser.maxRunning, 8);
  assert.equal(defaults.advanced.provider, "local-docker");

  // Legacy missing / null / malformed tenantBox objects fall back safely to per-user.
  assert.deepEqual(normalizeTenantBoxSettings(undefined), defaults);
  assert.deepEqual(normalizeTenantBoxSettings(null), defaults);
  assert.equal(normalizeTenantBoxSettings({ mode: "bogus" }).mode, "per-user");

  // Validation checks across modes & bounds.
  assert.throws(() => validateTenantBoxSettings({ mode: "invalid" }), (e) => e.status === 400);
  assert.throws(() => validateTenantBoxSettings({ shared: { cpuLimit: 0.1 } }), (e) => e.status === 400);
  assert.throws(() => validateTenantBoxSettings({ shared: { cpuLimit: 128 } }), (e) => e.status === 400);
  assert.throws(() => validateTenantBoxSettings({ shared: { memoryMb: 256 } }), (e) => e.status === 400);
  assert.throws(() => validateTenantBoxSettings({ shared: { memoryMb: 4096.5 } }), (e) => e.status === 400);
  assert.throws(() => validateTenantBoxSettings({ shared: { image: "bad image!" } }), (e) => e.status === 400);
  assert.throws(() => validateTenantBoxSettings({ perUser: { defaultPreset: "ultra" } }), (e) => e.status === 400);
  assert.throws(() => validateTenantBoxSettings({ perUser: { maxRunning: 0 } }), (e) => e.status === 400);
  assert.throws(
    () => validateTenantBoxSettings({ mode: "advanced", advanced: { provider: "external", externalUrl: null } }),
    (e) => e.status === 400,
  );
  assert.throws(
    () => validateTenantBoxSettings({ mode: "advanced", advanced: { provider: "external", externalUrl: "ftp://box.local" } }),
    (e) => e.status === 400,
  );
  assert.throws(
    () => validateTenantBoxSettings({ advanced: { perUserOverrides: { "../bad": "high" } } }),
    (e) => e.status === 400,
  );
  assert.throws(
    () => validateTenantBoxSettings({ advanced: { perUserOverrides: { u_alice: "ultra" } } }),
    (e) => e.status === 400,
  );
  assert.throws(
    () => validateTenantBoxSettings({ advanced: { perUserOverrides: { u_alice: { unknown: 1 } } } }),
    (e) => e.status === 400,
  );

  const advValid = validateTenantBoxSettings({
    mode: "advanced",
    advanced: {
      provider: "external",
      externalUrl: "https://boxes.internal:9443/",
      pool: { maxContainers: 12, defaultPreset: "high" },
      perUserOverrides: {
        u_alice: "high",
        u_bob: { preset: "standard", dedicatedHost: "http://bob-box.internal:9000/" },
      },
    },
  });
  assert.equal(advValid.mode, "advanced");
  assert.equal(advValid.advanced.externalUrl, "https://boxes.internal:9443");
  assert.equal(advValid.advanced.perUserOverrides.u_alice, "high");
  assert.deepEqual(advValid.advanced.perUserOverrides.u_bob, {
    preset: "standard",
    dedicatedHost: "http://bob-box.internal:9000",
  });

  // Legacy tenants.json without tenantBox field backfills per-user on load without crashing.
  const dataDir = await mkdtemp(join(tmpdir(), "rokbot-tenant-legacy-cfg-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  await writeFile(
    join(dataDir, "tenants.json"),
    JSON.stringify({
      version: 1,
      defaultTenantId: "default",
      primaryUserId: "default",
      botOwners: {},
      userBoxes: {},
      userSettings: {},
      migration: { version: 1, status: "completed" },
    }),
  );

  const store = await new TenantStore(dataDir).load();
  assert.equal(store.tenantBoxSettings().mode, "per-user");
  const diskBefore = JSON.parse(await readFile(join(dataDir, "tenants.json"), "utf8"));
  assert.equal(diskBefore.tenantBox.mode, "per-user");

  // Concurrent & idempotent saves never corrupt tenants.json.
  await Promise.all([
    store.setTenantBoxSettings({ mode: "shared", shared: { cpuLimit: 6, memoryMb: 12288, idleStopMinutes: 90 } }),
    store.setTenantBoxSettings({ perUser: { defaultPreset: "high", maxRunning: 4 } }),
  ]);
  const reloaded = await new TenantStore(dataDir).load();
  assert.equal(reloaded.tenantBoxSettings().mode, "shared");
  assert.equal(reloaded.tenantBoxSettings().shared.cpuLimit, 6);
  assert.equal(reloaded.tenantBoxSettings().perUser.defaultPreset, "high");
  assert.equal(reloaded.boxConfigForUser("u_fresh").preset, "high");
});

test("shared mode runs one container for multiple users with POSIX 0700 per-UID directories and cleans up on mode switch", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "rokbot-tenant-shared-mode-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  const tenants = await new TenantStore(dataDir).load();
  await tenants.setTenantBoxSettings({
    mode: "shared",
    shared: {
      image: "rokbot-box:shared-v1",
      cpuLimit: 4,
      memoryMb: 8192,
      idleStopMinutes: 45,
    },
  });

  let clock = 1_700_000_000_000;
  const docker = fakeDocker();
  const manager = new TenantBoxManager({
    tenants,
    boxImage: "rokbot-box:default",
    docker: docker.runner,
    now: () => clock,
  });

  // Concurrent ensureBox for alice & bob spawns only ONE shared container.
  const [alice, bob] = await Promise.all([
    manager.ensureBox("u_alice"),
    manager.ensureBox("u_bob"),
  ]);
  assert.equal(alice.effectiveMode, "shared");
  assert.equal(bob.effectiveMode, "shared");
  assert.equal(alice.shared, true);
  assert.equal(alice.containerName, "rokbot-tenant-box-shared");
  assert.equal(bob.containerName, "rokbot-tenant-box-shared");
  assert.equal(alice.workdir, "/data/users/u_alice");
  assert.equal(bob.workdir, "/data/users/u_bob");
  assert.notEqual(alice.isolation.uid, bob.isolation.uid);
  assert.equal(alice.isolation.uid, sharedUserUid("u_alice"));
  assert.equal(docker.calls.filter((c) => c[0] === "run").length, 1);

  const sharedArgs = docker.containers.get("rokbot-tenant-box-shared").args;
  assert.equal(sharedArgs[sharedArgs.indexOf("--cpus") + 1], "4");
  assert.equal(sharedArgs[sharedArgs.indexOf("--memory") + 1], "8192m");
  assert.ok(sharedArgs.includes("rokbot-tenant-box-shared-data:/data/users"));
  assert.equal(sharedArgs[sharedArgs.length - 1], "rokbot-box:shared-v1");

  const execCalls = docker.calls.filter((c) => c[0] === "exec");
  assert.equal(execCalls.length, 2);
  assert.ok(execCalls.some((c) => c.includes("/data/users/u_alice") && c.includes(String(alice.isolation.uid))));
  assert.ok(execCalls.some((c) => c.includes("/data/users/u_bob") && c.includes(String(bob.isolation.uid))));

  // Deleting/clearing one user in shared mode cleans their dir without stopping the shared container.
  await manager.stopBox("u_bob", { userOnly: true });
  assert.equal(manager.statusForUser("u_alice").state, "running");
  assert.ok(docker.containers.has("rokbot-tenant-box-shared"));

  // Idle sweep stops the single shared container once.
  clock += 46 * 60_000;
  const swept = await manager.sweepIdleBoxes();
  assert.deepEqual(swept, ["shared"]);
  assert.equal(manager.statusForUser("u_alice").state, "stopped");

  // Re-launch in shared, then switch to per-user: shared container & network are cleaned up.
  await manager.ensureBox("u_alice");
  assert.ok(docker.containers.has("rokbot-tenant-box-shared"));
  assert.ok(docker.networks.has("rokbot-tenant-net-shared"));
  const prev1 = tenants.tenantBoxSettings();
  const next1 = await tenants.setTenantBoxSettings({ mode: "per-user" });
  const t1 = await manager.applySettings(next1, prev1);
  assert.equal(t1.modeChanged, true);
  assert.ok(t1.stoppedContainers.includes("rokbot-tenant-box-shared"));
  assert.ok(t1.removedNetworks.includes("rokbot-tenant-net-shared"));
  assert.equal(docker.containers.has("rokbot-tenant-box-shared"), false);
  assert.equal(docker.networks.has("rokbot-tenant-net-shared"), false);

  // Launch two per-user boxes, then switch to shared: all per-user containers & networks are stopped/removed.
  const u1 = await manager.ensureBox("u_alice");
  const u2 = await manager.ensureBox("u_bob");
  assert.equal(docker.containers.size, 2);
  const prev2 = tenants.tenantBoxSettings();
  const next2 = await tenants.setTenantBoxSettings({ mode: "shared" });
  const t2 = await manager.applySettings(next2, prev2);
  assert.equal(t2.modeChanged, true);
  assert.equal(t2.stoppedContainers.length, 2);
  assert.equal(t2.removedNetworks.length, 2);
  assert.equal(docker.containers.size, 0);
  assert.equal(docker.networks.has(u1.networkName), false);
  assert.equal(docker.networks.has(u2.networkName), false);
});

test("admin API /admin/api/tenant-settings persists mode, switches live without restart, and surfaces effectiveMode in /admin/api/users", {
  skip: HAS_SERVER_DEPS ? false : "host/server/node_modules not installed",
}, async (t) => {
  const { createSelfHostServer } = await import("../server/index.mjs");
  const dataDir = await mkdtemp(join(tmpdir(), "rokbot-tenant-settings-http-"));
  const docker = fakeDocker();

  const core = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((done) => core.listen(0, "127.0.0.1", done));
  const coreUrl = `http://127.0.0.1:${core.address().port}`;

  const server = await createSelfHostServer({
    dataDir,
    hostDataDir: join(dataDir, "host-data"),
    hostUrl: coreUrl,
    vncUrl: coreUrl,
    forkVncUrl: coreUrl,
    internalToken: "t".repeat(40),
    boxImage: "rokbot-box:host-unified",
    boxDocker: docker.runner,
  });
  await server.start(0, "127.0.0.1", 0);
  const origin = `http://127.0.0.1:${server.server.address().port}`;
  t.after(async () => {
    await server.close();
    await new Promise((done) => core.close(done));
    await rm(dataDir, { recursive: true, force: true });
  });

  const headers = { "content-type": "application/json", "x-rokbot-csrf": "1", origin };
  assert.equal((await fetch(`${origin}/admin/api/tenant-settings`)).status, 401);

  const setup = await fetch(`${origin}/admin/api/setup`, {
    method: "POST",
    headers,
    body: JSON.stringify({ setupKey: server.auth.setupKey, password: "admin-password-123" }),
  });
  assert.equal(setup.status, 200);
  const cookie = setup.headers.get("set-cookie").split(";")[0];
  const adminReq = async (method, path, body) => {
    const res = await fetch(`${origin}${path}`, {
      method,
      headers: { ...headers, cookie },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, json: await res.json().catch(() => null) };
  };

  const initial = await adminReq("GET", "/admin/api/tenant-settings");
  assert.equal(initial.status, 200);
  assert.equal(initial.json.tenantBox.mode, "per-user");

  const created = await adminReq("POST", "/admin/api/users", {
    username: "alice", password: "alice-password-123", role: "member",
  });
  assert.equal(created.status, 201);
  const aliceId = created.json.user.id;

  // Start alice in per-user mode, then switch to shared via PUT /admin/api/tenant-settings.
  const started = await adminReq("POST", `/admin/api/users/${aliceId}/box/start`, {});
  assert.equal(started.status, 200);
  assert.equal(started.json.box.effectiveMode, "per-user");
  assert.equal(docker.containers.size, 1);

  const badPut = await adminReq("PUT", "/admin/api/tenant-settings", { mode: "unknown" });
  assert.equal(badPut.status, 400);

  const switched = await adminReq("PUT", "/admin/api/tenant-settings", {
    mode: "shared",
    shared: { cpuLimit: 2, memoryMb: 4096, idleStopMinutes: 30 },
  });
  assert.equal(switched.status, 200);
  assert.equal(switched.json.tenantBox.mode, "shared");
  assert.equal(switched.json.transition.modeChanged, true);
  assert.equal(switched.json.transition.stoppedContainers.length, 1);
  assert.equal(docker.containers.size, 0);

  const usersList = await adminReq("GET", "/admin/api/users");
  assert.equal(usersList.status, 200);
  assert.equal(usersList.json.boxMode, "shared");
  assert.equal(usersList.json.tenantBox.mode, "shared");
  assert.equal(usersList.json.users[0].box.effectiveMode, "shared");
  assert.equal(usersList.json.boxRuntime.available, true);
});

test("advanced mode supports local-docker + perUserOverrides (preset & dedicatedHost), external provider, and FIFO capacity queueing", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "rokbot-tenant-adv-mode-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  const remoteEvents = [];
  let failExternal = false;
  const mockExternal = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      remoteEvents.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization || "",
        body,
      });
      if (failExternal) {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "remote box daemon down" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          endpoint: `http://10.8.0.50:19001`,
          port: 19001,
          containerName: `ext-${body.userId}`,
          networkName: `ext-net-${body.userId}`,
        }),
      );
    });
  });
  await new Promise((done) => mockExternal.listen(0, "127.0.0.1", done));
  const externalOrigin = `http://127.0.0.1:${mockExternal.address().port}`;

  const dedicatedEvents = [];
  const mockDedicated = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      dedicatedEvents.push({ url: req.url, body });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ endpoint: "http://10.9.0.9:19099", port: 19099 }));
    });
  });
  await new Promise((done) => mockDedicated.listen(0, "127.0.0.1", done));
  const dedicatedOrigin = `http://127.0.0.1:${mockDedicated.address().port}`;
  t.after(async () => {
    await new Promise((done) => mockExternal.close(done));
    await new Promise((done) => mockDedicated.close(done));
  });

  const tenants = await new TenantStore(dataDir).load();
  await tenants.setTenantBoxSettings({
    mode: "advanced",
    advanced: {
      provider: "local-docker",
      externalUrl: null,
      pool: { maxContainers: 2, defaultPreset: "standard" },
      perUserOverrides: {
        u_bob: "high",
        u_vip: { preset: "high", dedicatedHost: dedicatedOrigin },
      },
    },
  });

  const docker = fakeDocker();
  const manager = new TenantBoxManager({
    tenants,
    boxImage: "rokbot-box:adv",
    docker: docker.runner,
    managerToken: "secret-mgr-token",
  });

  // u_vip routes to dedicatedHost and does NOT consume a local pool slot.
  const vip = await manager.ensureBox("u_vip");
  assert.equal(vip.effectiveMode, "advanced");
  assert.equal(vip.provider, "dedicated-host");
  assert.equal(vip.dedicatedHost, dedicatedOrigin);
  assert.equal(vip.endpoint, "http://10.9.0.9:19099");
  assert.equal(vip.quota.preset, "high");
  assert.equal(manager.activePoolCount(), 0);
  assert.equal(dedicatedEvents.length, 1);

  // Fill local pool (maxContainers = 2) with u_alice (standard) & u_bob (overridden to high).
  const alice = await manager.ensureBox("u_alice");
  const bob = await manager.ensureBox("u_bob");
  assert.equal(alice.state, "running");
  assert.equal(alice.quota.cpus, 2);
  assert.equal(bob.state, "running");
  assert.equal(bob.provider, "local-docker");
  assert.equal(bob.quota.preset, "high");
  assert.equal(bob.quota.cpus, 4);
  assert.equal(bob.quota.memoryMb, 8192);
  assert.equal(manager.activePoolCount(), 2);

  // 3rd & 4th users enter queued state with clear FIFO positions.
  const carolQueued = await manager.ensureBox("u_carol");
  assert.equal(carolQueued.state, "queued");
  assert.equal(carolQueued.queue.position, 1);
  assert.equal(carolQueued.queue.totalQueued, 1);
  assert.equal(carolQueued.queue.maxContainers, 2);

  const daveWaitPromise = manager.ensureBox("u_dave", { wait: true });
  const daveQueued = manager.statusForUser("u_dave");
  assert.equal(daveQueued.state, "queued");
  assert.equal(daveQueued.queue.position, 2);
  assert.equal(manager.summary().queuedCount, 2);

  // Stopping u_alice automatically promotes u_carol (FIFO position 1), while u_dave moves to position 1.
  await manager.stopBox("u_alice", { removeNetwork: true });
  assert.equal(manager.statusForUser("u_carol").state, "running");
  assert.equal(manager.statusForUser("u_dave").state, "queued");
  assert.equal(manager.statusForUser("u_dave").queue.position, 1);

  // Stopping u_bob promotes u_dave and resolves daveWaitPromise.
  await manager.stopBox("u_bob", { removeNetwork: true });
  const daveRunning = await daveWaitPromise;
  assert.equal(daveRunning.state, "running");
  assert.equal(manager.summary().queuedCount, 0);

  // Switching advanced.provider to external cleans up old local containers and routes to externalOrigin.
  const prev = tenants.tenantBoxSettings();
  const nextExt = await tenants.setTenantBoxSettings({
    mode: "advanced",
    advanced: {
      provider: "external",
      externalUrl: externalOrigin,
      pool: { maxContainers: 4, defaultPreset: "standard" },
      perUserOverrides: { u_bob: "high" },
    },
  });
  const tr = await manager.applySettings(nextExt, prev);
  assert.ok(tr.stoppedContainers.length >= 2);
  assert.equal((await manager.probeAvailability()).provider, "external");
  assert.equal((await manager.probeAvailability()).available, true);

  const aliceExt = await manager.ensureBox("u_alice");
  assert.equal(aliceExt.provider, "external");
  assert.equal(aliceExt.endpoint, "http://10.8.0.50:19001");
  assert.equal(aliceExt.port, 19001);
  assert.equal(remoteEvents[0].auth, "Bearer secret-mgr-token");
  assert.equal(remoteEvents[0].url, "/boxes/u_alice/start");

  // External 502 error translates cleanly to 503 tenant-box-unavailable.
  failExternal = true;
  await assert.rejects(
    manager.ensureBox("u_bob"),
    (e) => e.status === 503 && e.appCode === "tenant-box-unavailable",
  );
  failExternal = false;
  await manager.stopBox("u_alice", { removeNetwork: true });
});

test("classifyDockerError and probeAvailability surface actionable 503 when Docker CLI is missing", async () => {
  const err = new Error("spawn docker ENOENT");
  err.code = "ENOENT";
  const info = classifyDockerError(err, "rokbot-box:test");
  assert.equal(info.status, 503);
  assert.equal(info.reasonCode, "docker-cli-missing");
  assert.equal(info.expectedInContainer, true);
  assert.match(info.message, /正常安全默认状态/);
  assert.match(info.message, /docker-compose\.images\.yml/);
  assert.match(info.message, /ROKBOT_BOX_MANAGER_URL/);
  assert.match(info.message, /源码模式/);
  assert.match(info.remediation, /WITH_DOCKER_CLI=1/);
  assert.match(info.remediation, /ROKBOT_BOX_MANAGER_URL/);

  const permInfo = classifyDockerError(new Error("permission denied while trying to connect to the Docker daemon socket"));
  assert.equal(permInfo.reasonCode, "docker-socket-permission");
  assert.equal(permInfo.expectedInContainer, false);

  const daemonInfo = classifyDockerError(new Error("Cannot connect to the Docker daemon at unix:///var/run/docker.sock"));
  assert.equal(daemonInfo.reasonCode, "docker-daemon-unreachable");
  assert.equal(daemonInfo.expectedInContainer, false);

  const imgInfo = classifyDockerError(new Error("No such image: rokbot-box:missing"), "rokbot-box:missing");
  assert.equal(imgInfo.reasonCode, "box-image-missing");
  assert.equal(imgInfo.expectedInContainer, false);

  const manager = new TenantBoxManager({
    tenants: null,
    boxImage: "rokbot-box:test",
    managerUrl: "",
    docker: async () => {
      throw err;
    },
  });
  // Using custom docker runner bypasses probe cache unless we test classify directly or clear flag;
  // verify ensureBox translates ENOENT to 503 with appCode tenant-box-unavailable.
  await assert.rejects(
    manager.ensureBox("u_alice"),
    (e) => e.status === 503 && e.appCode === "tenant-box-unavailable",
  );
});

test("HTTP POST /box/start returns 202 when queued and promotes on /box/stop", {
  skip: HAS_SERVER_DEPS ? false : "host/server/node_modules not installed",
}, async (t) => {
  const { createSelfHostServer } = await import("../server/index.mjs");
  const dataDir = await mkdtemp(join(tmpdir(), "rokbot-tenant-queue-http-"));
  const docker = fakeDocker();

  const core = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((done) => core.listen(0, "127.0.0.1", done));
  const coreUrl = `http://127.0.0.1:${core.address().port}`;

  const server = await createSelfHostServer({
    dataDir,
    hostDataDir: join(dataDir, "host-data"),
    hostUrl: coreUrl,
    vncUrl: coreUrl,
    forkVncUrl: coreUrl,
    internalToken: "t".repeat(40),
    boxImage: "rokbot-box:queue-http",
    boxDocker: docker.runner,
  });
  await server.start(0, "127.0.0.1", 0);
  const origin = `http://127.0.0.1:${server.server.address().port}`;
  t.after(async () => {
    await server.close();
    await new Promise((done) => core.close(done));
    await rm(dataDir, { recursive: true, force: true });
  });

  const headers = { "content-type": "application/json", "x-rokbot-csrf": "1", origin };
  const setup = await fetch(`${origin}/admin/api/setup`, {
    method: "POST",
    headers,
    body: JSON.stringify({ setupKey: server.auth.setupKey, password: "admin-password-123" }),
  });
  const cookie = setup.headers.get("set-cookie").split(";")[0];
  const adminReq = async (method, path, body) => {
    const res = await fetch(`${origin}${path}`, {
      method,
      headers: { ...headers, cookie },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, json: await res.json().catch(() => null) };
  };

  await adminReq("PUT", "/admin/api/tenant-settings", {
    mode: "advanced",
    advanced: { provider: "local-docker", pool: { maxContainers: 1, defaultPreset: "standard" } },
  });
  const u1 = (await adminReq("POST", "/admin/api/users", { username: "uone", password: "password-1234" })).json.user.id;
  const u2 = (await adminReq("POST", "/admin/api/users", { username: "utwo", password: "password-1234" })).json.user.id;

  const r1 = await adminReq("POST", `/admin/api/users/${u1}/box/start`, {});
  assert.equal(r1.status, 200);
  assert.equal(r1.json.box.state, "running");

  const r2 = await adminReq("POST", `/admin/api/users/${u2}/box/start`, {});
  assert.equal(r2.status, 202);
  assert.equal(r2.json.box.state, "queued");
  assert.equal(r2.json.box.queue.position, 1);

  const stop1 = await adminReq("POST", `/admin/api/users/${u1}/box/stop`, {});
  assert.equal(stop1.status, 200);
  const check2 = await adminReq("GET", `/admin/api/users/${u2}/box`);
  assert.equal(check2.status, 200);
  assert.equal(check2.json.box.state, "running");
});

test("PUT /admin/api/tenant-settings allows advanced.provider=external via ROKBOT_BOX_MANAGER_URL fallback and rejects when both are missing", {
  skip: HAS_SERVER_DEPS ? false : "host/server/node_modules not installed",
}, async (t) => {
  const { createSelfHostServer } = await import("../server/index.mjs");
  const prevRokbot = process.env.ROKBOT_BOX_MANAGER_URL;
  const prevGrokbot = process.env.GROKBOT_BOX_MANAGER_URL;
  t.after(() => {
    if (prevRokbot === undefined) delete process.env.ROKBOT_BOX_MANAGER_URL;
    else process.env.ROKBOT_BOX_MANAGER_URL = prevRokbot;
    if (prevGrokbot === undefined) delete process.env.GROKBOT_BOX_MANAGER_URL;
    else process.env.GROKBOT_BOX_MANAGER_URL = prevGrokbot;
  });

  const boot = async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "rokbot-tenant-ext-env-"));
    const core = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise((done) => core.listen(0, "127.0.0.1", done));
    const coreUrl = `http://127.0.0.1:${core.address().port}`;
    const server = await createSelfHostServer({
      dataDir,
      hostDataDir: join(dataDir, "host-data"),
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
    const headers = { "content-type": "application/json", "x-rokbot-csrf": "1", origin };
    const setup = await fetch(`${origin}/admin/api/setup`, {
      method: "POST",
      headers,
      body: JSON.stringify({ setupKey: server.auth.setupKey, password: "admin-password-123" }),
    });
    const cookie = setup.headers.get("set-cookie").split(";")[0];
    const adminReq = async (method, path, body) => {
      const res = await fetch(`${origin}${path}`, {
        method,
        headers: { ...headers, cookie },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, json: await res.json().catch(() => null) };
    };
    return { adminReq };
  };

  // Neither externalUrl nor ROKBOT_BOX_MANAGER_URL -> 400.
  delete process.env.ROKBOT_BOX_MANAGER_URL;
  delete process.env.GROKBOT_BOX_MANAGER_URL;
  const noEnv = await boot();
  const missingBoth = await noEnv.adminReq("PUT", "/admin/api/tenant-settings", {
    mode: "advanced",
    advanced: { provider: "external", externalUrl: null },
  });
  assert.equal(missingBoth.status, 400);
  const missingErr = typeof missingBoth.json?.error === "object" ? missingBoth.json.error.error : missingBoth.json?.error;
  assert.match(missingErr, /必须配置 externalUrl 或设置 ROKBOT_BOX_MANAGER_URL/);

  // Only ROKBOT_BOX_MANAGER_URL set -> 200.
  process.env.ROKBOT_BOX_MANAGER_URL = "http://127.0.0.1:19090";
  const withEnv = await boot();
  const allowed = await withEnv.adminReq("PUT", "/admin/api/tenant-settings", {
    mode: "advanced",
    advanced: { provider: "external", externalUrl: null },
  });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.json.tenantBox.mode, "advanced");
  assert.equal(allowed.json.tenantBox.advanced.provider, "external");
  assert.equal(allowed.json.tenantBox.advanced.externalUrl, null);
  assert.equal(allowed.json.boxRuntime.available, true);
  assert.equal(allowed.json.boxRuntime.managerUrl, "http://127.0.0.1:19090");

  const fetched = await withEnv.adminReq("GET", "/admin/api/tenant-settings");
  assert.equal(fetched.status, 200);
  assert.equal(fetched.json.tenantBox.advanced.provider, "external");
});

test("PUT /admin/api/tenant-settings rejects unknown top-level and nested keys with 400 listing allowed keys", {
  skip: HAS_SERVER_DEPS ? false : "host/server/node_modules not installed",
}, async (t) => {
  const { createSelfHostServer } = await import("../server/index.mjs");
  const dataDir = await mkdtemp(join(tmpdir(), "rokbot-tenant-unknown-keys-"));
  const docker = fakeDocker();
  const core = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((done) => core.listen(0, "127.0.0.1", done));
  const coreUrl = `http://127.0.0.1:${core.address().port}`;
  const server = await createSelfHostServer({
    dataDir,
    hostDataDir: join(dataDir, "host-data"),
    hostUrl: coreUrl,
    vncUrl: coreUrl,
    forkVncUrl: coreUrl,
    internalToken: "t".repeat(40),
    boxImage: "rokbot-box:host-unified",
    boxDocker: docker.runner,
  });
  await server.start(0, "127.0.0.1", 0);
  const origin = `http://127.0.0.1:${server.server.address().port}`;
  t.after(async () => {
    await server.close();
    await new Promise((done) => core.close(done));
    await rm(dataDir, { recursive: true, force: true });
  });

  const headers = { "content-type": "application/json", "x-rokbot-csrf": "1", origin };
  const setup = await fetch(`${origin}/admin/api/setup`, {
    method: "POST",
    headers,
    body: JSON.stringify({ setupKey: server.auth.setupKey, password: "admin-password-123" }),
  });
  const cookie = setup.headers.get("set-cookie").split(";")[0];
  const putSettings = async (body) => {
    const res = await fetch(`${origin}/admin/api/tenant-settings`, {
      method: "PUT",
      headers: { ...headers, cookie },
      body: JSON.stringify(body),
    });
    const json = await res.json().catch(() => null);
    const error = typeof json?.error === "object" ? json.error.error : json?.error;
    return { status: res.status, error, json };
  };

  for (const payload of [{ maxRunning: -1 }, { bogus: 1 }]) {
    const res = await putSettings(payload);
    assert.equal(res.status, 400);
    assert.match(res.error, /mode.*shared.*perUser.*advanced/);
  }

  const badShared = await putSettings({ shared: { bogus: 1 } });
  assert.equal(badShared.status, 400);
  assert.match(badShared.error, /image.*cpuLimit.*memoryMb.*idleStopMinutes/);

  const badPerUser = await putSettings({ perUser: { bogus: 1 } });
  assert.equal(badPerUser.status, 400);
  assert.match(badPerUser.error, /defaultPreset.*maxRunning/);

  const badAdvanced = await putSettings({ advanced: { bogus: 1 } });
  assert.equal(badAdvanced.status, 400);
  assert.match(badAdvanced.error, /provider.*externalUrl.*pool.*perUserOverrides/);

  const badPool = await putSettings({ advanced: { pool: { bogus: 1 } } });
  assert.equal(badPool.status, 400);
  assert.match(badPool.error, /maxContainers.*defaultPreset/);

  const valid = await putSettings({
    mode: "per-user",
    shared: { image: "rokbot-box:custom", cpuLimit: 4, memoryMb: 8192, idleStopMinutes: 60 },
    perUser: { defaultPreset: "standard", maxRunning: 8 },
    advanced: {
      provider: "local-docker",
      externalUrl: null,
      pool: { maxContainers: 8, defaultPreset: "standard" },
      perUserOverrides: {},
    },
  });
  assert.equal(valid.status, 200);
  assert.equal(valid.json.tenantBox.mode, "per-user");
});

test("GET /admin/api/tenant-settings and /admin/api/users expose expectedInContainer on docker-cli-missing while /box/start keeps 503", {
  skip: HAS_SERVER_DEPS ? false : "host/server/node_modules not installed",
}, async (t) => {
  const { createSelfHostServer } = await import("../server/index.mjs");
  const dataDir = await mkdtemp(join(tmpdir(), "rokbot-tenant-cli-missing-http-"));
  const core = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((done) => core.listen(0, "127.0.0.1", done));
  const coreUrl = `http://127.0.0.1:${core.address().port}`;

  const enoentRunner = async () => {
    const err = new Error("spawn docker ENOENT");
    err.code = "ENOENT";
    throw err;
  };
  const server = await createSelfHostServer({
    dataDir,
    hostDataDir: join(dataDir, "host-data"),
    hostUrl: coreUrl,
    vncUrl: coreUrl,
    forkVncUrl: coreUrl,
    internalToken: "t".repeat(40),
    boxImage: "rokbot-box:host-unified",
    boxDocker: enoentRunner,
  });
  server.tenantBoxes.usingCustomDocker = false;
  server.tenantBoxes.probeCache = null;

  await server.start(0, "127.0.0.1", 0);
  const origin = `http://127.0.0.1:${server.server.address().port}`;
  t.after(async () => {
    await server.close();
    await new Promise((done) => core.close(done));
    await rm(dataDir, { recursive: true, force: true });
  });

  const headers = { "content-type": "application/json", "x-rokbot-csrf": "1", origin };
  const setup = await fetch(`${origin}/admin/api/setup`, {
    method: "POST",
    headers,
    body: JSON.stringify({ setupKey: server.auth.setupKey, password: "admin-password-123" }),
  });
  const cookie = setup.headers.get("set-cookie").split(";")[0];

  const settingsRes = await fetch(`${origin}/admin/api/tenant-settings`, {
    headers: { cookie },
  });
  assert.equal(settingsRes.status, 200);
  const settingsJson = await settingsRes.json();
  assert.equal(settingsJson.boxRuntime.available, false);
  assert.equal(settingsJson.boxRuntime.reasonCode, "docker-cli-missing");
  assert.equal(settingsJson.boxRuntime.expectedInContainer, true);
  assert.match(settingsJson.boxRuntime.message, /正常安全默认状态/);

  const usersRes = await fetch(`${origin}/admin/api/users`, {
    headers: { cookie },
  });
  assert.equal(usersRes.status, 200);
  const usersJson = await usersRes.json();
  assert.equal(usersJson.boxRuntime.reasonCode, "docker-cli-missing");
  assert.equal(usersJson.boxRuntime.expectedInContainer, true);

  const startRes = await fetch(`${origin}/admin/api/users/default/box/start`, {
    method: "POST",
    headers: { ...headers, cookie },
    body: JSON.stringify({}),
  });
  assert.equal(startRes.status, 503);
  const startJson = await startRes.json();
  assert.equal(startJson.code, "tenant-box-unavailable");
  assert.match(startJson.error, /正常安全默认状态/);
});

test("release templates keep Docker CLI and socket disabled by default with opt-in switches", () => {
  const dockerfile = readFileSync(join(HERE, "../release/Dockerfile.host"), "utf8");
  const buildScript = readFileSync(join(HERE, "../release/build-docker.py"), "utf8");
  const imagesCompose = readFileSync(join(HERE, "../release/docker-compose.images.yml"), "utf8");

  assert.match(dockerfile, /^ARG WITH_DOCKER_CLI=0$/m);
  assert.match(buildScript, /--with-docker-cli/);
  assert.match(buildScript, /WITH_DOCKER_CLI=/);

  // Default compose keeps socket and group_add commented out, with explicit security warning.
  assert.doesNotMatch(imagesCompose, /^\s*-\s*\/var\/run\/docker\.sock:/m);
  assert.doesNotMatch(imagesCompose, /^\s*group_add:/m);
  assert.match(imagesCompose, /# - \/var\/run\/docker\.sock:\/var\/run\/docker\.sock/);
  assert.match(imagesCompose, /# group_add:/);
  assert.match(imagesCompose, /ROKBOT_DOCKER_GID/);
});
