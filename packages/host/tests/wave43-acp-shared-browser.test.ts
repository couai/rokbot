import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { resolveAcpBlockedPaths } from '../src/kernel/acp/sandbox.js';
import {
  removeSharedBrowserStoreForAgent,
  syncSharedBrowserOnHost,
} from '../src/server/shared-browser-sync.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const servers: HostServer[] = [];
const tmpDirs: string[] = [];
const extraPids: number[] = [];
const extraCleanups: Array<() => Promise<void> | void> = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

afterEach(async () => {
  while (extraCleanups.length > 0) {
    await extraCleanups.pop()!();
  }
  for (const pid of extraPids.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already dead
    }
  }
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function writeMockAcpAgent(dir: string): string {
  const scriptPath = path.join(dir, 'wave43-mock-acp.mjs');
  fs.writeFileSync(
    scriptPath,
    `import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let sessCounter = 0;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', async (line) => {
  const s = line.trim();
  if (!s) return;
  const msg = JSON.parse(s);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'Wave43Mock', version: '1.0.0' },
        agentCapabilities: { loadSession: true },
      },
    });
    return;
  }
  if (msg.method === 'session/new' || msg.method === 'session/load') {
    const sid = msg.method === 'session/load' && msg.params?.sessionId ? msg.params.sessionId : 'sess-' + (++sessCounter);
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid } });
    return;
  }
  if (msg.method === 'session/cancel') {
    return;
  }
  if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId;
    const text = msg.params.prompt?.[0]?.text || '';
    if (text.includes('DELAY:')) {
      const ms = Number(text.split('DELAY:')[1]) || 250;
      await new Promise((r) => setTimeout(r, ms));
    }
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: JSON.stringify({ pid: process.pid, cwd: process.cwd(), sid, text }) },
        },
      },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`,
  );
  return scriptPath;
}

async function bootAcpHost() {
  const prevBoxMode = process.env.ROKBOT_BOX_MODE;
  process.env.ROKBOT_BOX_MODE = 'host';
  const dataDir = makeTmpDir('rokbot-w43-acp-');
  const server = createHostServer({ dataDir, port: 0, forceDemoLlm: true });
  servers.push(server);
  await server.start(false);
  if (prevBoxMode === undefined) delete process.env.ROKBOT_BOX_MODE;
  else process.env.ROKBOT_BOX_MODE = prevBoxMode;

  const admin = server.auth.setupFirstRun({
    username: 'admin',
    displayName: 'Admin',
    password: 'password123',
  });
  const member = server.auth.createUser({
    username: 'member43',
    displayName: 'Member',
    password: 'password123',
    role: 'member',
  });
  const mainBot = server.db.getAgentRecord('main')!;
  server.db.insertAgent({
    ...mainBot,
    id: 'mem-bot-43',
    ownerUserId: member.id,
    name: 'MemberBot43',
    title: 'Member Bot 43',
    description: '',
    isActive: true,
    createdAtMs: Date.now(),
    updatedAtMs: Date.now(),
  });
  return { server, dataDir, admin, member };
}

describe('Wave 43B Host ACP & SharedBrowser P1 fixes', () => {
  it('P1 #1: enforces defaultAgentWorkspace when allowedCwds is unset and blocks sibling agents & runtime subdirs', async () => {
    const { server, dataDir, admin, member } = await bootAcpHost();
    const script = writeMockAcpAgent(dataDir);
    const outsideDir = makeTmpDir('rokbot-w43-outside-');
    const customAllowedDir = makeTmpDir('rokbot-w43-custom-');

    // Verify resolveAcpBlockedPaths covers runtime subdirs and sibling agents
    fs.mkdirSync(path.join(server.db.agentsDir, 'mem-bot-43', 'workspace'), { recursive: true });
    const blockedForMain = resolveAcpBlockedPaths(dataDir, {
      agentsDir: server.db.agentsDir,
      currentAgentId: 'main',
    });
    const realDataDir = fs.realpathSync(dataDir);
    expect(blockedForMain).toContain(path.join(realDataDir, 'vault'));
    expect(blockedForMain).toContain(path.join(realDataDir, 'sessions'));
    expect(blockedForMain).toContain(path.join(realDataDir, 'boxes'));
    expect(blockedForMain).toContain(path.join(realDataDir, 'uploads'));
    expect(blockedForMain).toContain(fs.realpathSync(path.join(server.db.agentsDir, 'mem-bot-43')));
    expect(blockedForMain).not.toContain(path.join(fs.realpathSync(server.db.agentsDir), 'main'));

    // Profile with unset allowedCwds and accessScope='all'
    server.kernel.acpRegistry.upsertProfile('unconfined-default', {
      name: 'Unconfined Default',
      command: process.execPath,
      args: [script],
      sandbox: 'none',
      accessScope: 'all',
      enabled: true,
      injectRokbotMcp: false,
      idleTtlMs: 0,
    });

    // 1. Omitted cwd defaults to agent's own workspace and succeeds
    const defaultRun = await server.kernel.tools.execute('mem-bot-43', member.id, 'acp_run', {
      profileId: 'unconfined-default',
      prompt: 'ok-default',
    });
    expect(defaultRun.isError).toBeFalsy();
    const expectedMemWs = fs.realpathSync(path.join(server.db.agentsDir, 'mem-bot-43', 'workspace'));
    expect((defaultRun.output as { run: { cwd: string } }).run.cwd).toBe(
      path.join(server.db.agentsDir, 'mem-bot-43', 'workspace'),
    );
    const parsedDefault = JSON.parse((defaultRun.output as { run: { resultText: string } }).run.resultText) as {
      cwd: string;
    };
    expect(parsedDefault.cwd).toBe(expectedMemWs);

    // 2. Non-admin caller AND admin LLM tool call cannot escape their own defaultAgentWorkspace when allowedCwds is unset
    const commonBadCwds = [
      outsideDir,
      dataDir,
      path.join(dataDir, 'vault'),
      path.join(dataDir, 'sessions'),
      path.join(dataDir, 'boxes'),
      path.join(dataDir, 'uploads'),
      path.join(server.db.agentsDir, 'nonexistent-sibling', 'workspace'),
    ];
    for (const badCwd of [...commonBadCwds, path.join(server.db.agentsDir, 'main', 'workspace')]) {
      const memDenied = await server.kernel.tools.execute('mem-bot-43', member.id, 'acp_run', {
        profileId: 'unconfined-default',
        prompt: 'escape',
        cwd: badCwd,
      });
      expect(memDenied.isError, `member should be denied cwd=${badCwd}`).toBe(true);
    }
    for (const badCwd of [...commonBadCwds, path.join(server.db.agentsDir, 'mem-bot-43', 'workspace')]) {
      const adminToolDenied = await server.kernel.tools.execute('main', admin.id, 'acp_run', {
        profileId: 'unconfined-default',
        prompt: 'escape',
        cwd: badCwd,
      });
      expect(adminToolDenied.isError, `admin tool should be denied cwd=${badCwd}`).toBe(true);
    }

    // 3. Symlink inside defaultAgentWorkspace pointing outside must be rejected
    const symEscape = path.join(server.db.agentsDir, 'mem-bot-43', 'workspace', 'sym-out');
    fs.symlinkSync(outsideDir, symEscape);
    const symRes = await server.kernel.tools.execute('mem-bot-43', member.id, 'acp_run', {
      profileId: 'unconfined-default',
      prompt: 'symlink escape',
      cwd: symEscape,
    });
    expect(symRes.isError).toBe(true);

    // 4. Explicit allowedCwds preserves intentional custom workflows while still blocking sibling agents & dataDir
    server.kernel.acpRegistry.upsertProfile('custom-scoped', {
      name: 'Custom Scoped',
      command: process.execPath,
      args: [script],
      sandbox: 'none',
      accessScope: 'admin',
      allowedCwds: [customAllowedDir],
      enabled: true,
      injectRokbotMcp: false,
      idleTtlMs: 0,
    });
    const customOk = await server.kernel.tools.execute('main', admin.id, 'acp_run', {
      profileId: 'custom-scoped',
      prompt: 'custom-ok',
      cwd: customAllowedDir,
    });
    expect(customOk.isError).toBeFalsy();

    // Even if profile allowedCwds were set broadly to agentsDir or dataDir, sibling/runtime guards still deny
    server.kernel.acpRegistry.upsertProfile('overbroad', {
      name: 'Overbroad',
      command: process.execPath,
      args: [script],
      sandbox: 'none',
      accessScope: 'admin',
      allowedCwds: [dataDir],
      enabled: true,
      injectRokbotMcp: false,
      idleTtlMs: 0,
    });
    for (const blockedCwd of [
      dataDir,
      path.join(dataDir, 'vault'),
      path.join(server.db.agentsDir, 'mem-bot-43', 'workspace'),
      path.join(server.db.agentsDir, 'future-bot', 'workspace'),
    ]) {
      const denied = await server.kernel.tools.execute('main', admin.id, 'acp_run', {
        profileId: 'overbroad',
        prompt: 'blocked',
        cwd: blockedCwd,
      });
      expect(denied.isError).toBe(true);
    }
  });

  it('P1 #2: prevents send()/cancel()/executePromptOnEntry races, rolls back failed send setup, and awaits settling cancel', async () => {
    const { server, dataDir, admin } = await bootAcpHost();
    const script = writeMockAcpAgent(dataDir);
    const runner = server.kernel.acpRunner;
    const ws = path.join(server.db.agentsDir, 'main', 'workspace');
    fs.mkdirSync(ws, { recursive: true });

    runner.registry.upsertProfile('race-mock', {
      name: 'Race Mock',
      command: process.execPath,
      args: [script],
      sandbox: 'none',
      accessScope: 'admin',
      allowedCwds: [ws],
      enabled: true,
      injectRokbotMcp: true,
      idleTtlMs: 0,
    });

    // Gate mcpConfigProvider so send() pauses before executePromptOnEntry
    let gateResolve: (() => void) | null = null;
    let failNextMcp = false;
    runner.setMcpConfigProvider(async () => {
      if (gateResolve) {
        await new Promise<void>((r) => {
          const prev = gateResolve;
          gateResolve = null;
          prev!();
          setTimeout(r, 40);
        });
      }
      if (failNextMcp) {
        throw new Error('mcp setup boom');
      }
      return null;
    });

    // Initial completed run
    const first = await runner.run({
      agentId: 'main',
      conversationAgentId: 'main',
      userId: admin.id,
      profileId: 'race-mock',
      prompt: 'turn-1',
      cwd: ws,
    });
    expect(first.status).toBe('completed');

    // 1. Concurrent send() during async connection setup rejects cleanly without clobbering or orphaning
    let setupStartedResolve!: () => void;
    const setupStarted = new Promise<void>((r) => {
      setupStartedResolve = r;
    });
    let releaseSetup!: () => void;
    const setupHold = new Promise<void>((r) => {
      releaseSetup = r;
    });
    runner.setMcpConfigProvider(async () => {
      setupStartedResolve();
      await setupHold;
      return null;
    });

    const pSend1 = runner.send({
      runId: first.id,
      agentId: 'main',
      userId: admin.id,
      prompt: 'turn-2',
    });
    await setupStarted;
    // DB must not be mutated yet during setup before createConnection settles
    const midRow = runner.status({ runId: first.id, agentId: 'main', userId: admin.id }).run!;
    expect(midRow.status).toBe('completed');

    // Second concurrent send() must reject immediately with conflict
    await expect(
      runner.send({
        runId: first.id,
        agentId: 'main',
        userId: admin.id,
        prompt: 'turn-2-conflict',
      }),
    ).rejects.toThrow(/still running/i);

    releaseSetup();
    const res2 = await pSend1;
    expect(res2.status).toBe('completed');
    expect(JSON.parse(res2.resultText).text).toBe('turn-2');

    // 2. Rollback if setup/connection creation fails before executePromptOnEntry
    const runnerAny = runner as unknown as {
      createConnection: (...args: unknown[]) => Promise<unknown>;
      active: Map<string, unknown>;
    };
    const origCreate = runnerAny.createConnection.bind(runner);
    runnerAny.createConnection = async () => {
      throw new Error('simulated connection failure');
    };
    await expect(
      runner.send({
        runId: first.id,
        agentId: 'main',
        userId: admin.id,
        prompt: 'turn-fail-setup',
      }),
    ).rejects.toThrow('simulated connection failure');
    runnerAny.createConnection = origCreate;
    expect(runnerAny.active.has(first.id)).toBe(false);
    // DB state was rolled back / preserved as completed (not stuck running)
    expect(runner.status({ runId: first.id, agentId: 'main', userId: admin.id }).run!.status).toBe('completed');

    // 3. cancel() followed immediately by send() awaits settling promise without clobbering
    runner.setMcpConfigProvider(async () => null);
    const slowBg = await runner.run({
      agentId: 'main',
      conversationAgentId: 'main',
      userId: admin.id,
      profileId: 'race-mock',
      prompt: 'DELAY:400',
      cwd: ws,
      background: true,
    });
    // Give child a moment to start promptTurn
    await new Promise((r) => setTimeout(r, 40));
    const cancelRes = runner.cancel({ runId: slowBg.id, agentId: 'main', userId: admin.id, reason: 'stop-now' });
    expect(cancelRes.status).toBe('cancelled');
    // Entry must remain in active map until executePromptOnEntry finally settles
    expect(runnerAny.active.has(slowBg.id)).toBe(true);

    // Immediately call send() before old promptTurn settles; it awaits settle and succeeds cleanly
    const resumed = await runner.send({
      runId: slowBg.id,
      agentId: 'main',
      userId: admin.id,
      prompt: 'after-cancel',
    });
    expect(resumed.status).toBe('completed');
    expect(JSON.parse(resumed.resultText).text).toBe('after-cancel');
    expect(runnerAny.active.has(slowBg.id)).toBe(false);
    expect(runner.status({ runId: slowBg.id, agentId: 'main', userId: admin.id }).run!.status).toBe('completed');

    // 4. cancel() while run() is still awaiting createConnection() aborts before spawning child
    let runSetupStarted!: () => void;
    const runSetupGate = new Promise<void>((r) => {
      runSetupStarted = r;
    });
    let releaseRunSetup!: () => void;
    const runSetupHold = new Promise<void>((r) => {
      releaseRunSetup = r;
    });
    runner.setMcpConfigProvider(async () => {
      runSetupStarted();
      await runSetupHold;
      return null;
    });
    const pendingRun = runner.run({
      agentId: 'main',
      conversationAgentId: 'main',
      userId: admin.id,
      profileId: 'race-mock',
      prompt: 'cancel-during-setup',
      cwd: ws,
    });
    await runSetupGate;
    const activeRunId = [...runnerAny.active.keys()][0]!;
    expect(runner.cancel({ runId: activeRunId, agentId: 'main', userId: admin.id, reason: 'early-cancel' }).status).toBe(
      'cancelled',
    );
    releaseRunSetup();
    const cancelledDuringSetup = await pendingRun;
    expect(cancelledDuringSetup.status).toBe('cancelled');
    expect(runnerAny.active.has(activeRunId)).toBe(false);
  });

  it('P1 #3: terminates timed-out Chromium processes in ensureHostCdpBrowser and cleans verified PIDs in removeSharedBrowserStoreForAgent', async () => {
    const dataDir = makeTmpDir('rokbot-w43-sb-proc-');
    const mockChrome = path.join(dataDir, 'mock-chrome.mjs');
    const pidFile = path.join(dataDir, 'spawned-pid.txt');
    // Mock chrome ignores SIGTERM to specifically exercise SIGTERM -> SIGKILL fallback
    fs.writeFileSync(
      mockChrome,
      `#!/usr/bin/env node
import fs from 'node:fs';
if (process.env.MOCK_PID_FILE) {
  fs.writeFileSync(process.env.MOCK_PID_FILE, String(process.pid));
}
if (process.env.IGNORE_SIGTERM === '1') {
  process.on('SIGTERM', () => {});
}
setInterval(() => {}, 1000);
`,
      { mode: 0o755 },
    );

    const prevChrome = process.env.ROKBOT_SHARED_BROWSER_CHROME_BIN;
    const prevPidFile = process.env.MOCK_PID_FILE;
    const prevIgnore = process.env.IGNORE_SIGTERM;
    process.env.ROKBOT_SHARED_BROWSER_CHROME_BIN = mockChrome;
    process.env.MOCK_PID_FILE = pidFile;
    process.env.IGNORE_SIGTERM = '1';
    extraCleanups.push(() => {
      if (prevChrome === undefined) delete process.env.ROKBOT_SHARED_BROWSER_CHROME_BIN;
      else process.env.ROKBOT_SHARED_BROWSER_CHROME_BIN = prevChrome;
      if (prevPidFile === undefined) delete process.env.MOCK_PID_FILE;
      else process.env.MOCK_PID_FILE = prevPidFile;
      if (prevIgnore === undefined) delete process.env.IGNORE_SIGTERM;
      else process.env.IGNORE_SIGTERM = prevIgnore;
    });

    // 1. ensureHostCdpBrowser times out because mock chrome never opens CDP, and MUST kill spawned PID
    const res = await syncSharedBrowserOnHost({
      action: 'import',
      hostDataDir: dataDir,
      agentId: 'bot-1',
      ownerUserId: 'user-1',
      allowedHosts: ['example.com'],
      cookies: [{ name: 'a', value: '1', domain: 'example.com', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' }],
      storage: [],
      guiAvailable: false,
      allowAutoLaunch: true,
      cdpStartupTimeoutMs: 350,
    });
    expect(res.mode).toBe('host-store');
    expect(res.cdpSynced).toBe(false);
    const spawnedPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    expect(spawnedPid).toBeGreaterThan(1);
    extraPids.push(spawnedPid);
    // Give OS a tiny moment to reap SIGKILL
    await new Promise((r) => setTimeout(r, 80));
    expect(isPidAlive(spawnedPid)).toBe(false);

    // 2. removeSharedBrowserStoreForAgent verifies ownership in cdp-port.json and terminates PID before deleting store dir
    const sbDirs = fs.readdirSync(path.join(dataDir, 'shared-browser'));
    expect(sbDirs).toHaveLength(1);
    const storeDir = path.join(dataDir, 'shared-browser', sbDirs[0]!);

    const aliveChild = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'], {
      stdio: 'ignore',
      detached: true,
    });
    aliveChild.unref();
    const childPid = aliveChild.pid!;
    extraPids.push(childPid);
    expect(isPidAlive(childPid)).toBe(true);

    // Mismatched ownerUserId must NOT kill the process
    const foreignDir = makeTmpDir('rokbot-w43-foreign-');
    await syncSharedBrowserOnHost({
      action: 'import',
      hostDataDir: foreignDir,
      agentId: 'bot-1',
      ownerUserId: 'user-1',
      allowedHosts: ['example.com'],
      cookies: [],
      storage: [],
      guiAvailable: false,
      allowAutoLaunch: false,
    });
    const foreignSub = fs.readdirSync(path.join(foreignDir, 'shared-browser'))[0]!;
    fs.writeFileSync(
      path.join(foreignDir, 'shared-browser', foreignSub, 'cdp-port.json'),
      JSON.stringify({ port: 9999, pid: childPid, ownerUserId: 'other-user', agentId: 'bot-1' }),
    );
    await removeSharedBrowserStoreForAgent(foreignDir, 'user-1', 'bot-1', { graceMs: 150 });
    expect(isPidAlive(childPid)).toBe(true);

    // Matching ownerUserId + agentId MUST terminate the spawned PID and remove storeDir
    fs.writeFileSync(
      path.join(storeDir, 'cdp-port.json'),
      JSON.stringify({ port: 9999, pid: childPid, ownerUserId: 'user-1', agentId: 'bot-1' }),
    );
    await removeSharedBrowserStoreForAgent(dataDir, 'user-1', 'bot-1', { graceMs: 150 });
    await new Promise((r) => setTimeout(r, 80));
    expect(isPidAlive(childPid)).toBe(false);
    expect(fs.existsSync(storeDir)).toBe(false);
  });

  it('P1 #4: serializes concurrent imports/removals per storeKey and keeps state.json consistent on CDP rollback', async () => {
    const dataDir = makeTmpDir('rokbot-w43-sb-conc-');

    // 1. Concurrent import burst (12 parallel calls) must not collide on writeJsonAtomic or lose cookies/origins
    const burst = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        syncSharedBrowserOnHost({
          action: 'import',
          hostDataDir: dataDir,
          agentId: 'main',
          ownerUserId: 'u-conc',
          allowedHosts: ['example.com'],
          cookies: [
            {
              name: `c_${i}`,
              value: `v_${i}`,
              domain: '.example.com',
              path: '/',
              secure: true,
              httpOnly: true,
              sameSite: 'Lax',
            },
          ],
          storage: [{ origin: `https://s${i}.example.com`, localStorage: { idx: String(i) } }],
          guiAvailable: false,
          allowAutoLaunch: false,
        }),
      ),
    );
    expect(burst.every((r) => r.ok)).toBe(true);
    const exported = await syncSharedBrowserOnHost({
      action: 'export',
      hostDataDir: dataDir,
      agentId: 'main',
      ownerUserId: 'u-conc',
      allowedHosts: ['example.com'],
      guiAvailable: false,
      allowAutoLaunch: false,
    });
    expect(exported.cookies).toHaveLength(12);
    expect(exported.storage).toHaveLength(12);

    // 2. CDP Rollback State Divergence: state.json must NOT be updated if Storage.setCookies fails
    const cdpDir = makeTmpDir('rokbot-w43-sb-rb-');
    const cdpCookies: Array<Record<string, unknown>> = [
      { name: 'SID', value: 'good-1', domain: '.example.com', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' },
    ];
    let failSet = false;
    let delaySetMs = 0;

    const httpSrv = http.createServer((req, res) => {
      if (req.url === '/json/version') {
        const addr = httpSrv.address() as { port: number };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${addr.port}/devtools/browser/w43` }));
        return;
      }
      res.writeHead(404).end();
    });
    const wss = new WebSocketServer({ server: httpSrv, path: '/devtools/browser/w43' });
    wss.on('connection', (ws) => {
      ws.on('message', async (raw) => {
        const msg = JSON.parse(String(raw)) as {
          id: number;
          method: string;
          params?: { cookies?: Array<Record<string, unknown>> };
        };
        if (msg.method === 'Storage.getCookies') {
          ws.send(JSON.stringify({ id: msg.id, result: { cookies: cdpCookies } }));
        } else if (msg.method === 'Storage.setCookies') {
          if (delaySetMs > 0) await new Promise((r) => setTimeout(r, delaySetMs));
          if (failSet) {
            failSet = false;
            ws.send(JSON.stringify({ id: msg.id, error: { message: 'setCookies rejected' } }));
            return;
          }
          for (const c of msg.params?.cookies ?? []) {
            const idx = cdpCookies.findIndex((x) => x.name === c.name && x.domain === c.domain && x.path === c.path);
            if (idx >= 0) cdpCookies[idx] = c;
            else cdpCookies.push(c);
          }
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
        }
      });
    });
    await new Promise<void>((r) => httpSrv.listen(0, '127.0.0.1', r));
    const cdpPort = (httpSrv.address() as { port: number }).port;
    extraCleanups.push(async () => {
      wss.close();
      await new Promise<void>((r) => httpSrv.close(() => r()));
    });

    // First import fails in CDP before any state.json exists -> state.json must NOT be written with failed payload
    failSet = true;
    const firstFail = await syncSharedBrowserOnHost({
      action: 'import',
      hostDataDir: cdpDir,
      agentId: 'main',
      ownerUserId: 'u-rb',
      allowedHosts: ['example.com'],
      cookies: [{ name: 'SID', value: 'bad-0', domain: '.example.com', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' }],
      storage: [{ origin: 'https://bad.example.com', localStorage: { k: 'v' } }],
      guiAvailable: false,
      allowAutoLaunch: false,
      cdpPortOverride: cdpPort,
    });
    expect(firstFail.cdpSynced).toBe(false);
    const rbExportAfterFirstFail = await syncSharedBrowserOnHost({
      action: 'export',
      hostDataDir: cdpDir,
      agentId: 'main',
      ownerUserId: 'u-rb',
      allowedHosts: ['example.com'],
      guiAvailable: false,
      allowAutoLaunch: false,
    });
    expect(rbExportAfterFirstFail.cookies).toEqual([]);
    expect(rbExportAfterFirstFail.storage).toEqual([]);

    // Valid import succeeds -> state.json has good-2 and good.example.com
    const goodImp = await syncSharedBrowserOnHost({
      action: 'import',
      hostDataDir: cdpDir,
      agentId: 'main',
      ownerUserId: 'u-rb',
      allowedHosts: ['example.com'],
      cookies: [{ name: 'SID', value: 'good-2', domain: '.example.com', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' }],
      storage: [{ origin: 'https://good.example.com', localStorage: { ok: '1' } }],
      guiAvailable: false,
      allowAutoLaunch: false,
      cdpPortOverride: cdpPort,
    });
    expect(goodImp.cdpSynced).toBe(true);

    // Subsequent failed import rolls back CDP AND leaves state.json at good-2 / good.example.com
    failSet = true;
    const secondFail = await syncSharedBrowserOnHost({
      action: 'import',
      hostDataDir: cdpDir,
      agentId: 'main',
      ownerUserId: 'u-rb',
      allowedHosts: ['example.com'],
      cookies: [{ name: 'SID', value: 'bad-3', domain: '.example.com', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' }],
      storage: [{ origin: 'https://evil.example.com', localStorage: { bad: '1' } }],
      guiAvailable: false,
      allowAutoLaunch: false,
      cdpPortOverride: cdpPort,
    });
    expect(secondFail.cdpSynced).toBe(false);
    expect(cdpCookies[0]?.value).toBe('good-2');

    // Export in host-store mode (no CDP) proves state.json was never polluted by bad-3 / evil.example.com
    const storeOnlyExport = await syncSharedBrowserOnHost({
      action: 'export',
      hostDataDir: cdpDir,
      agentId: 'main',
      ownerUserId: 'u-rb',
      allowedHosts: ['example.com'],
      guiAvailable: false,
      allowAutoLaunch: false,
    });
    expect(storeOnlyExport.cookies?.find((c) => c.name === 'SID')?.value).toBe('good-2');
    expect(storeOnlyExport.storage?.map((s) => s.origin)).toEqual(['https://good.example.com']);

    // 3. Concurrent slow import + removeSharedBrowserStoreForAgent must serialize cleanly so store dir ends up deleted
    delaySetMs = 120;
    const slowImport = syncSharedBrowserOnHost({
      action: 'import',
      hostDataDir: cdpDir,
      agentId: 'main',
      ownerUserId: 'u-rb',
      allowedHosts: ['example.com'],
      cookies: [{ name: 'SID', value: 'slow-4', domain: '.example.com', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' }],
      storage: [],
      guiAvailable: false,
      allowAutoLaunch: false,
      cdpPortOverride: cdpPort,
    });
    const removePromise = removeSharedBrowserStoreForAgent(cdpDir, 'u-rb', 'main');
    await Promise.all([slowImport, removePromise]);
    expect(fs.readdirSync(path.join(cdpDir, 'shared-browser'))).toEqual([]);
  });
});
