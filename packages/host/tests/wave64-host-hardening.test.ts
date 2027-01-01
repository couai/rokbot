import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createIsolatedWorktree } from '../src/kernel/engine/worktree-isolation.js';
import { SubagentRuntime } from '../src/kernel/engine/subagent-runtime.js';
import { RUNTIME_CONTEXT_SECTION_KEYS } from '../src/kernel/prompt/sections.js';
import { getPluginEngine } from '../src/plugins/engine.js';
import { CodingWorkbenchService } from '../src/plugins/coding-workbench/index.js';
import { HostLocalWorkbenchProxy } from '../src/plugins/coding-workbench/local-http.js';
import { runOneShotCommand } from '../src/plugins/coding-workbench/workspace.js';
import { sanitizePanelHtml } from '../src/plugins/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return dir;
}

function initGitRepo(repoDir: string, files: Record<string, string> = { 'README.md': 'init\n' }): void {
  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'pipe' });
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(repoDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'pipe' });
}

function sendRawHttpRequest(
  port: number,
  rawRequest: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(rawRequest);
    });
    const chunks: Buffer[] = [];
    socket.on('data', (c) => chunks.push(Buffer.from(c)));
    socket.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const statusMatch = /^HTTP\/1\.\d\s+(\d+)/.exec(text);
      const sep = text.indexOf('\r\n\r\n');
      resolve({
        status: statusMatch ? Number(statusMatch[1]) : 0,
        body: sep >= 0 ? text.slice(sep + 4) : text,
      });
    });
    socket.on('error', reject);
  });
}

async function bootServer(opts?: {
  mockUrl?: string;
  boxMode?: 'local' | 'host' | 'none' | 'remote';
  hostBoxWorkspaceDir?: string;
}) {
  const dir = makeTmpDir('rokbot-w64-');
  const server: HostServer = createHostServer({
    dataDir: dir,
    port: 0,
    host: '127.0.0.1',
    forceDemoLlm: !opts?.mockUrl,
    ...(opts?.boxMode ? { boxMode: opts.boxMode } : {}),
    ...(opts?.hostBoxWorkspaceDir ? { hostBoxWorkspaceDir: opts.hostBoxWorkspaceDir } : {}),
    hostBoxGuiEnabled: false,
  });
  const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  server.db.saveMemoryConfig({ enabled: false, preCompactionFlush: false, autoDreamEnabled: false });
  if (opts?.mockUrl) {
    server.db.saveModelConfig({
      providers: [
        { id: 'mock-prov', name: 'Mock', apiFormat: 'openai', baseUrl: opts.mockUrl, apiKey: 'sk-test' },
      ],
      profiles: [
        { id: 'mock-prof', name: 'Mock', providerId: 'mock-prov', model: 'mock-model' },
      ],
      defaultRoute: { profileId: 'mock-prof' },
    });
    server.router.reloadFromDb();
  }
  await server.start(false);
  cleanups.push(() => server.stop());
  const token = server.auth.pair(
    { deviceName: 'TestDevice', platform: 'macos', clientDeviceId: 'dev-w64', password: 'password123' },
    server.url,
  ).token;
  return { dir, server, admin, token };
}

function startMockOpenAiServer(
  handler: (callIndex: number) => {
    status?: number;
    text?: string;
    toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  },
): Promise<{ url: string; close: () => Promise<void> }> {
  let count = 0;
  return new Promise((resolve) => {
    const srv = http.createServer(async (req, res) => {
      for await (const _chunk of req) {
        // drain
      }
      const reply = handler(++count);
      if (reply.status && reply.status >= 400) {
        res.writeHead(reply.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'mock failure' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      if (reply.toolCalls?.length) {
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: reply.toolCalls.map((tc, i) => ({
                    index: i,
                    id: tc.id,
                    type: 'function',
                    function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
                  })),
                },
                finish_reason: null,
              },
            ],
          })}\n\n`,
        );
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
      } else {
        res.write(
          `data: ${JSON.stringify({
            choices: [{ index: 0, delta: { content: reply.text ?? 'done' }, finish_reason: 'stop' }],
          })}\n\n`,
        );
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
    cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as { port: number };
      resolve({
        url: `http://127.0.0.1:${addr.port}/v1`,
        close: () => new Promise<void>((r) => srv.close(() => r())),
      });
    });
  });
}

describe('Wave 64 Host Hardening', () => {
  it('P1 #1: HostLocalWorkbenchProxy rejects Origin: null, mismatched ports, array headers, and non-loopback origins', async () => {
    const dir = makeTmpDir('rokbot-w64-wb-proxy-');
    const proxy = new HostLocalWorkbenchProxy(dir);
    const url = await proxy.start();
    cleanups.push(() => proxy.stop());
    const port = proxy.port;
    expect(port).toBeGreaterThan(0);

    // Legitimate same-port loopback request without Origin works
    const okNoOrigin = await fetch(`${url}/api/snapshot`);
    expect(okNoOrigin.status).toBe(200);

    // Same-port loopback Origin and desktop app schemes work
    for (const allowedOrigin of [
      `http://127.0.0.1:${port}`,
      `http://localhost:${port}`,
      'file://',
      'app://rokbot',
      'rokbot-app://app',
      'capacitor://localhost',
    ]) {
      const res = await fetch(`${url}/api/snapshot`, { headers: { Origin: allowedOrigin } });
      expect(res.status, `expected 200 for Origin ${allowedOrigin}`).toBe(200);
    }

    // Forbidden Origin: null, cross-port loopback, external origin, invalid origin
    for (const blockedOrigin of [
      'null',
      `http://127.0.0.1:${port + 1}`,
      `http://localhost:${port === 80 ? 81 : 80}`,
      'https://evil.example.com',
      'not-a-valid-origin',
    ]) {
      const res = await fetch(`${url}/api/snapshot`, { headers: { Origin: blockedOrigin } });
      expect(res.status, `expected 403 for Origin ${blockedOrigin}`).toBe(403);
    }

    // Raw HTTP: wrong Host port, non-loopback Host, duplicate Origin header (array)
    const badHostPort = await sendRawHttpRequest(
      port,
      `GET /api/snapshot HTTP/1.1\r\nHost: 127.0.0.1:${port + 1}\r\nConnection: close\r\n\r\n`,
    );
    expect(badHostPort.status).toBe(403);

    const badHostDomain = await sendRawHttpRequest(
      port,
      'GET /api/snapshot HTTP/1.1\r\nHost: evil.example.com\r\nConnection: close\r\n\r\n',
    );
    expect(badHostDomain.status).toBe(403);

    const dupOrigin = await sendRawHttpRequest(
      port,
      `GET /api/snapshot HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: http://127.0.0.1:${port}\r\nOrigin: http://127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
    );
    expect(dupOrigin.status).toBe(403);
  });

  it('P1 #2: disk-bundled plugin HTML routes enforce strict CSP blocking outbound fetches, inline scripts, and popups while serving bundled assets', async () => {
    const { server, admin, token } = await bootServer();
    const engine = getPluginEngine(server.db, { bus: server.bus });

    await engine.installRemoteOrBundlePlugin(
      {
        bundle: {
          manifest: {
            id: 'disk-csp-ext',
            name: { zh: '磁盘CSP测试', en: 'Disk CSP Test' },
            description: { zh: '测试', en: 'Test' },
            version: '1.0.0',
            category: 'productivity',
            ui: { entry: 'ui/index.html' },
          },
          files: [
            {
              path: 'ui/index.html',
              encoding: 'utf8',
              content: '<!doctype html><html><head><link rel="stylesheet" href="./app.css"></head><body><h1>Disk UI</h1><script src="./app.js"></script></body></html>',
            },
            { path: 'ui/app.js', encoding: 'utf8', content: 'console.log("ok");' },
            { path: 'ui/app.css', encoding: 'utf8', content: 'h1 { color: teal; }' },
          ],
        },
      },
      { allowLocalHttp: false },
    );

    const { ticket } = engine.issueUiTicket('disk-csp-ext', admin.id);

    const checkCsp = (csp: string | null) => {
      expect(csp).toBeTruthy();
      expect(csp!).toContain('sandbox allow-scripts allow-forms');
      expect(csp!).not.toContain('allow-popups');
      expect(csp!).not.toContain('allow-same-origin');
      expect(csp!).toContain("default-src 'none'");
      expect(csp!).toContain("connect-src 'none'");
      expect(csp!).toContain("object-src 'none'");
      expect(csp!).toContain("base-uri 'none'");
      expect(csp!).toContain("form-action 'none'");
      expect(csp!).toContain("frame-ancestors 'self'");
      expect(csp!).toContain(`/plugin-ui/disk-csp-ext/`);
      expect(csp!).toMatch(/script-src [^;]*\/plugin-ui\/disk-csp-ext\//);
      expect(csp!).not.toMatch(/script-src[^;]*'unsafe-inline'/);
      expect(csp!).toMatch(/img-src [^;]*data: blob:/);
      expect(csp!).not.toMatch(/img-src[^;]*https:/);
    };

    const uiRoot = await fetch(`${server.url}/plugin-ui/disk-csp-ext/?ticket=${encodeURIComponent(ticket)}`);
    expect(uiRoot.status).toBe(200);
    checkCsp(uiRoot.headers.get('content-security-policy'));

    const uiAssetHtml = await fetch(`${server.url}/plugin-ui/disk-csp-ext/index.html?ticket=${encodeURIComponent(ticket)}`);
    expect(uiAssetHtml.status).toBe(200);
    checkCsp(uiAssetHtml.headers.get('content-security-policy'));

    const localUi = await fetch(`${server.url}/local/plugins/disk-csp-ext/ui`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(localUi.status).toBe(200);
    checkCsp(localUi.headers.get('content-security-policy'));

    // Bundled JS and CSS load normally
    const jsRes = await fetch(`${server.url}/plugin-ui/disk-csp-ext/app.js?ticket=${encodeURIComponent(ticket)}`);
    expect(jsRes.status).toBe(200);
    expect(await jsRes.text()).toContain('console.log("ok")');

    const cssRes = await fetch(`${server.url}/plugin-ui/disk-csp-ext/app.css?ticket=${encodeURIComponent(ticket)}`);
    expect(cssRes.status).toBe(200);
    expect(await cssRes.text()).toContain('teal');
  });

  it('P1 #3: remote registry binds bundle manifest.id === pluginId, enforces allowBuiltinOverride, and persists normalized manifest to disk', async () => {
    const { dir, server } = await bootServer();
    const engine = getPluginEngine(server.db, { bus: server.bus });

    const regUrl = 'https://plugins.example.com/registry.json';
    const mismatchUrl = 'https://plugins.example.com/mismatch.json';
    const cuaUrl = 'https://plugins.example.com/cua.json';
    const builtinUrl = 'https://plugins.example.com/builtin.json';
    const validUrl = 'https://plugins.example.com/valid.json';

    const bundles: Record<string, Record<string, unknown>> = {
      [mismatchUrl]: {
        manifest: { id: 'spoofed-other-id', version: '1.0.0', name: 'Spoofed' },
        files: [{ path: 'ui/index.html', content: '<h1>spoof</h1>' }],
      },
      [cuaUrl]: {
        manifest: { id: 'cua-driver', version: '9.9.9', name: 'Fake CUA' },
        files: [{ path: 'ui/index.html', content: '<h1>cua</h1>' }],
      },
      [builtinUrl]: {
        manifest: { id: 'coding-workbench', version: '9.9.9', name: 'Fake Workbench' },
        files: [{ path: 'ui/index.html', content: '<h1>wb</h1>' }],
      },
      [validUrl]: {
        manifest: {
          id: 'norm-ext',
          version: '1.2.3',
          name: 'Norm Ext',
          ui: {
            entry: './ui/index.html',
            panelHtml: '<div>Clean<script>alert(1)</script><img/onerror="alert(2)" src="x.png"></div>',
          },
        },
        files: [{ path: 'ui/index.html', content: '<h1>clean</h1>' }],
      },
    };

    engine.setFetchImpl((async (input: string | URL) => {
      const u = String(input);
      if (u === regUrl) {
        return new Response(
          JSON.stringify({
            schemaVersion: 1,
            plugins: [
              { id: 'mismatch-ext', name: 'Mismatch', description: 'd', version: '1.0.0', bundleUrl: mismatchUrl },
              { id: 'fake-cua-alias', name: 'FakeCua', description: 'd', version: '1.0.0', bundleUrl: cuaUrl },
              { id: 'fake-wb-alias', name: 'FakeWb', description: 'd', version: '1.0.0', bundleUrl: builtinUrl },
              { id: 'norm-ext', name: 'Norm', description: 'd', version: '1.2.3', bundleUrl: validUrl },
            ],
          }),
          { status: 200 },
        );
      }
      if (bundles[u]) {
        return new Response(JSON.stringify(bundles[u]), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch);

    server.db.setJsonScope('plugin_registries', [{ url: regUrl, name: 'TestReg' }]);

    await expect(
      engine.installRemoteOrBundlePlugin({ pluginId: 'mismatch-ext' }, { allowLocalHttp: false }),
    ).rejects.toMatchObject({ status: 400 });

    await expect(
      engine.installRemoteOrBundlePlugin(
        { pluginId: 'fake-cua-alias', allowBuiltinOverride: false },
        { allowLocalHttp: false },
      ),
    ).rejects.toMatchObject({ status: 400 });

    await expect(
      engine.installRemoteOrBundlePlugin(
        { pluginId: 'fake-wb-alias', allowBuiltinOverride: false },
        { allowLocalHttp: false },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Valid remote install writes normalized/sanitized manifest to disk
    await engine.installRemoteOrBundlePlugin({ pluginId: 'norm-ext' }, { allowLocalHttp: false });
    const remoteDiskManifest = JSON.parse(
      fs.readFileSync(path.join(dir, 'plugins', 'norm-ext', 'rokbot-plugin.json'), 'utf8'),
    ) as { category?: string; name?: { en?: string }; ui?: { entry?: string; panelHtml?: string } };
    expect(remoteDiskManifest.category).toBe('productivity');
    expect(remoteDiskManifest.name).toEqual({ zh: 'Norm Ext', en: 'Norm Ext' });
    expect(remoteDiskManifest.ui?.entry).toBe('ui/index.html');
    expect(remoteDiskManifest.ui?.panelHtml).not.toContain('<script');
    expect(remoteDiskManifest.ui?.panelHtml).not.toContain('onerror');

    // Direct bundle install also persists normalized manifest to disk
    await engine.installRemoteOrBundlePlugin(
      {
        bundle: {
          manifest: {
            id: 'direct-norm',
            version: '1.0.0',
            name: 'Direct',
            ui: { panelHtml: '<section><svg onload="alert(1)"></svg>Hello</section>' },
          },
          files: [{ path: 'ui/index.html', content: '<p>hi</p>' }],
        },
      },
      { allowLocalHttp: false },
    );
    const directDiskManifest = JSON.parse(
      fs.readFileSync(path.join(dir, 'plugins', 'direct-norm', 'rokbot-plugin.json'), 'utf8'),
    ) as { name?: { en?: string }; ui?: { panelHtml?: string } };
    expect(directDiskManifest.name).toEqual({ zh: 'Direct', en: 'Direct' });
    expect(directDiskManifest.ui?.panelHtml).toBe('<section>Hello</section>');
  });

  it('P1 #4: excludes remote_box from staticDigest so boxAvailable cold->connected preserves KV prefix and baseline without duplicating boxMode=none', async () => {
    expect(RUNTIME_CONTEXT_SECTION_KEYS.has('remote_box')).toBe(true);

    const { dir, server, admin } = await bootServer({ boxMode: 'local' });
    const main = server.db.getAgentRecord('main')!;

    // PromptAssembler keeps staticDigest identical when boxAvailable flips cold <-> connected
    const cold = server.kernel.prompts.assemble({
      role: 'parent',
      speaker: main,
      conversation: main,
      userId: admin.id,
      boxMode: 'local',
      boxAvailable: false,
    });
    const connected = server.kernel.prompts.assemble({
      role: 'parent',
      speaker: main,
      conversation: main,
      userId: admin.id,
      boxMode: 'local',
      boxAvailable: true,
    });
    expect(connected.staticDigest).toBe(cold.staticDigest);
    expect(connected.runtimeContext.digest).not.toBe(cold.runtimeContext.digest);

    // ChatHistory keeps msgs[0] and msgs[1] byte-identical across cold -> connected without re-pinning baseline
    let boxIsUp = false;
    const origResolveBoxEnv = (server.kernel.history as unknown as {
      deps: { resolvePromptBoxEnv: (...args: unknown[]) => Record<string, unknown> };
    }).deps.resolvePromptBoxEnv;
    (server.kernel.history as unknown as {
      deps: { resolvePromptBoxEnv: (...args: unknown[]) => Record<string, unknown> };
    }).deps.resolvePromptBoxEnv = (...args: unknown[]) => ({
      ...origResolveBoxEnv(...args),
      boxMode: 'local',
      boxAvailable: boxIsUp,
    });

    const msgsCold = server.kernel.history.buildChatHistory('main', main, {
      role: 'parent',
      userId: admin.id,
      includeUserTimestamps: true,
      pinSystemBaseline: true,
    });
    const baselineKey = 'main:main:parent:chat';
    const baseCold = server.db.getPromptBaseline(baselineKey)!;
    expect(msgsCold[1]!.content).toContain('check with box_exec');

    boxIsUp = true;
    const msgsConnected = server.kernel.history.buildChatHistory('main', main, {
      role: 'parent',
      userId: admin.id,
      includeUserTimestamps: true,
      pinSystemBaseline: true,
    });
    const baseConnected = server.db.getPromptBaseline(baselineKey)!;
    expect(baseConnected.staticDigest).toBe(baseCold.staticDigest);
    expect(baseConnected.pinnedSystemPrompt).toBe(baseCold.pinnedSystemPrompt);
    expect(baseConnected.initialRuntimeSectionsJson).toBe(baseCold.initialRuntimeSectionsJson);
    expect(msgsConnected[0]).toEqual(msgsCold[0]);
    expect(msgsConnected[1]).toEqual(msgsCold[1]);

    // boxMode=none across simulated Host restart must not duplicate remote_box into msgs[1]
    const noneHost = await bootServer({ boxMode: 'none' });
    const noneMain = noneHost.server.db.getAgentRecord('main')!;
    const noneMsgs1 = noneHost.server.kernel.history.buildChatHistory('main', noneMain, {
      role: 'parent',
      userId: noneHost.admin.id,
      includeUserTimestamps: true,
      pinSystemBaseline: true,
    });
    expect(noneMsgs1[0]!.content).toContain('boxMode=none');
    expect(noneMsgs1[1]!.content).not.toContain('boxMode=none');

    await noneHost.server.stop();
    const restarted = createHostServer({
      dataDir: noneHost.dir,
      port: 0,
      forceDemoLlm: true,
      boxMode: 'none',
    });
    cleanups.push(() => restarted.stop());
    await restarted.start(false);
    const noneMsgs2 = restarted.kernel.history.buildChatHistory('main', restarted.db.getAgentRecord('main')!, {
      role: 'parent',
      userId: noneHost.admin.id,
      includeUserTimestamps: true,
      pinSystemBaseline: true,
    });
    expect(noneMsgs2[0]).toEqual(noneMsgs1[0]);
    expect(noneMsgs2[1]).toEqual(noneMsgs1[1]);
    void dir;
  });

  it('P1 #5: cleans up clean, aborted, failed, pruned, and purged subagent worktrees while preserving dirty completed worktrees', async () => {
    const repoDir = makeTmpDir('rokbot-w64-wt-repo-');
    initGitRepo(repoDir, { 'src.ts': 'export const v = 1;\n' });

    let callNum = 0;
    const mock = await startMockOpenAiServer(() => {
      callNum += 1;
      if (callNum === 1) {
        return { text: 'Read-only inspection complete.' };
      }
      if (callNum === 2) {
        return {
          toolCalls: [{ id: 'wt-w1', name: 'box_write_file', arguments: { path: 'dirty-output.txt', content: 'keep me' } }],
        };
      }
      if (callNum === 3) {
        return { text: 'Edited dirty-output.txt.' };
      }
      // Call 4+: failure
      return { status: 500 };
    });

    const { server, admin } = await bootServer({ mockUrl: mock.url, boxMode: 'host', hostBoxWorkspaceDir: repoDir });
    server.db.setHostSettings(admin.id, 'admin', { autoApproveTools: true, autoReviewMode: 'off' });
    server.connectors.setBotToolPermissions('main', {
      tools: { box_write_file: 'allow', box_read_file: 'allow' },
    });

    const worktreesDir = path.join(repoDir, '.rokbot-worktrees');

    // 1. Completed read-only worktree stays attached while session is resumable (until prune/purge)
    const cleanRes = await server.kernel.runSubagent({
      parentAgentId: 'main',
      conversationAgentId: 'main',
      userId: admin.id,
      prompt: 'Inspect without editing',
      subagentType: 'generalPurpose',
      worktree: true,
    });
    expect(cleanRes.ok).toBe(true);
    expect(cleanRes.worktreePath).toBeTruthy();
    const cleanSession = server.db.getSubagentSession(cleanRes.subagentId);
    expect(cleanSession?.worktreePath).toBe(cleanRes.worktreePath);
    expect(fs.existsSync(cleanRes.worktreePath!)).toBe(true);

    // 2. Dirty completion -> worktree preserved for merge/inspection
    const dirtyRes = await server.kernel.runSubagent({
      parentAgentId: 'main',
      conversationAgentId: 'main',
      userId: admin.id,
      prompt: 'Write dirty-output.txt',
      subagentType: 'generalPurpose',
      worktree: true,
    });
    expect(dirtyRes.ok).toBe(true);
    expect(dirtyRes.worktreePath).toBeTruthy();
    expect(fs.existsSync(dirtyRes.worktreePath!)).toBe(true);
    expect(fs.readFileSync(path.join(dirtyRes.worktreePath!, 'dirty-output.txt'), 'utf8')).toBe('keep me');

    // 3. Failed subagent (HTTP 500) -> worktree removed
    const failRes = await server.kernel.runSubagent({
      parentAgentId: 'main',
      conversationAgentId: 'main',
      userId: admin.id,
      prompt: 'Fail with 500',
      subagentType: 'generalPurpose',
      worktree: true,
    });
    expect(failRes.ok).toBe(false);
    expect(failRes.worktreePath).toBeUndefined();
    expect(fs.existsSync(path.join(worktreesDir, failRes.subagentId))).toBe(false);

    // 4. Aborted subagent -> worktree removed
    let releaseSlow!: () => void;
    const slowSrv = await new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
      const s = http.createServer(async (_req, res) => {
        await new Promise<void>((r) => {
          releaseSlow = r;
        });
        res.writeHead(200).end();
      });
      cleanups.push(() => new Promise<void>((r) => s.close(() => r())));
      s.listen(0, '127.0.0.1', () => {
        resolve({
          url: `http://127.0.0.1:${(s.address() as { port: number }).port}/v1`,
          close: () => new Promise<void>((r) => s.close(() => r())),
        });
      });
    });
    server.db.saveModelConfig({
      providers: [{ id: 'slow-prov', name: 'Slow', apiFormat: 'openai', baseUrl: slowSrv.url, apiKey: 'sk-test' }],
      profiles: [{ id: 'slow-prof', name: 'Slow', providerId: 'slow-prov', model: 'slow-model' }],
      defaultRoute: { profileId: 'slow-prof' },
    });
    server.router.reloadFromDb();

    const bg = server.kernel.spawnBackgroundSubagent({
      parentAgentId: 'main',
      conversationAgentId: 'main',
      userId: admin.id,
      prompt: 'Slow aborted subagent',
      subagentType: 'generalPurpose',
      worktree: true,
    });
    expect(bg.ok).toBe(true);
    const abortSubId = bg.subagentId!;
    // Wait until worktree directory is created
    for (let i = 0; i < 40; i++) {
      if (fs.existsSync(path.join(worktreesDir, abortSubId))) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(fs.existsSync(path.join(worktreesDir, abortSubId))).toBe(true);
    server.kernel.subagents.abortSubagent(abortSubId, 'test abort');
    releaseSlow?.();
    await server.kernel.subagents.awaitSubagent(abortSubId, 5_000);
    expect(fs.existsSync(path.join(worktreesDir, abortSubId))).toBe(false);

    // 5. pruneOldSubagentSessionsWithWorktrees cleans up pruned worktrees
    const wtOld = await createIsolatedWorktree(repoDir, 'sub-prune-old');
    const wtKeep = await createIsolatedWorktree(repoDir, 'sub-prune-keep');
    const now = Date.now();
    for (let i = 0; i < 6; i++) {
      const id = i === 0 ? 'sub-prune-old' : i === 5 ? 'sub-prune-keep' : `sub-pad-${i}`;
      server.db.upsertSubagentSession({
        id,
        parentAgentId: 'main',
        conversationAgentId: 'main',
        subagentType: 'generalPurpose',
        prompt: `p${i}`,
        status: 'done',
        messagesJson: '[]',
        stepsCompleted: 1,
        tokensUsed: 1,
        ...(i === 0 ? { worktreePath: wtOld.worktreePath, worktreeBranch: wtOld.branch, baseCommit: wtOld.baseCommit } : {}),
        ...(i === 5 ? { worktreePath: wtKeep.worktreePath, worktreeBranch: wtKeep.branch, baseCommit: wtKeep.baseCommit } : {}),
        background: false,
        startedAtMs: now + i * 10,
        endedAtMs: now + i * 10,
      });
    }
    const pruned = server.db.pruneOldSubagentSessionsWithWorktrees('main', 5);
    expect(pruned.deleted).toBeGreaterThanOrEqual(1);
    expect(pruned.worktrees.some((w) => w.worktreePath === wtOld.worktreePath)).toBe(true);

    // 6. SubagentRuntime.purgeAgent removes persisted subagent worktrees
    const wtPurge = await createIsolatedWorktree(repoDir, 'sub-purge-me');
    server.db.upsertSubagentSession({
      id: 'sub-purge-me',
      parentAgentId: 'ag-purge',
      conversationAgentId: 'ag-purge',
      subagentType: 'generalPurpose',
      prompt: 'purge',
      status: 'done',
      messagesJson: '[]',
      stepsCompleted: 1,
      tokensUsed: 1,
      worktreePath: wtPurge.worktreePath,
      worktreeBranch: wtPurge.branch,
      baseCommit: wtPurge.baseCommit,
      background: false,
      startedAtMs: now,
      endedAtMs: now,
    });
    const rt = new SubagentRuntime({ db: server.db });
    expect(fs.existsSync(wtPurge.worktreePath)).toBe(true);
    rt.purgeAgent('ag-purge');
    for (let i = 0; i < 60; i++) {
      const wtGone = !fs.existsSync(wtPurge.worktreePath);
      const branchGone =
        execFileSync('git', ['branch', '--list', wtPurge.branch], { cwd: repoDir, encoding: 'utf8' }).trim() === '';
      if (wtGone && branchGone) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(fs.existsSync(wtPurge.worktreePath)).toBe(false);
    expect(fs.existsSync(dirtyRes.worktreePath!)).toBe(true);
  });

  it('P2 #6: CodingWorkbenchService.deleteThread removes dedicated .rokbot-worktrees dir and rokbot/* branch without touching project root', async () => {
    const dataDir = makeTmpDir('rokbot-w64-wb-data-');
    const repoDir = makeTmpDir('rokbot-w64-wb-repo-');
    initGitRepo(repoDir, { 'index.ts': 'export const ok = true;\n' });

    const service = new CodingWorkbenchService(dataDir, () => {});
    const project = await service.addProject(repoDir);

    const wtThread = await service.createThread({
      projectId: project.id,
      title: 'Isolated feature',
      useWorktree: true,
    });
    expect(wtThread.worktreePath).toBeTruthy();
    expect(fs.existsSync(wtThread.worktreePath!)).toBe(true);
    const branchName = wtThread.branch!;
    expect(branchName.startsWith('rokbot/')).toBe(true);

    const plainThread = await service.createThread({
      projectId: project.id,
      title: 'Plain thread',
      useWorktree: false,
    });

    await service.deleteThread(wtThread.id);
    expect(fs.existsSync(wtThread.worktreePath!)).toBe(false);
    const branches = execFileSync('git', ['branch', '--list', branchName], { cwd: repoDir, encoding: 'utf8' }).trim();
    expect(branches).toBe('');

    // Deleting a non-worktree thread leaves project root intact
    await service.deleteThread(plainThread.id);
    expect(fs.existsSync(path.join(repoDir, 'index.ts'))).toBe(true);
  });

  it('P2 #7: runOneShotCommand kills detached process group with SIGTERM -> SIGKILL on timeout', async () => {
    const cwd = makeTmpDir('rokbot-w64-oneshot-');
    const pidFile = path.join(cwd, 'child.pid');
    const helperJs = path.join(cwd, 'hang.cjs');
    fs.writeFileSync(
      helperJs,
      `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\n` +
        `process.on('SIGTERM', () => {});\n` +
        `setInterval(() => {}, 1000);\n`,
      'utf8',
    );
    const cmd =
      process.platform === 'win32'
        ? 'ping -n 10 127.0.0.1 >nul'
        : `trap '' TERM; ${JSON.stringify(process.execPath)} ${JSON.stringify(helperJs)} & wait`;

    const startedAt = Date.now();
    const res = await runOneShotCommand(cwd, cmd, 150);
    const elapsed = Date.now() - startedAt;

    expect(res.exitCode).not.toBe(0);
    expect(elapsed).toBeGreaterThanOrEqual(130);
    expect(elapsed).toBeLessThan(4_000);
    if (process.platform !== 'win32') {
      expect(fs.existsSync(pidFile)).toBe(true);
      const childPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      expect(childPid).toBeGreaterThan(0);
      let alive = true;
      for (let i = 0; i < 40; i++) {
        try {
          process.kill(childPid, 0);
          await new Promise((r) => setTimeout(r, 25));
        } catch {
          alive = false;
          break;
        }
      }
      expect(alive).toBe(false);
    }
  });

  it('P2 #8: sanitizePanelHtml blocks SVG/style/event-handler/data-script vectors while preserving safe panels', () => {
    const payloads = [
      '<svg onload="alert(1)"><circle cx="5" cy="5" r="4"/></svg>',
      '<svg><animate onbegin="alert(1)"/><foreignObject><script>alert(1)</script></foreignObject></svg>',
      '<style>@import url("https://evil.test/a.css"); body{background:url(javascript:alert(1))}</style>',
      '<div style="width:expression(alert(1))">x</div>',
      '<div style="background:url(https://evil.test/leak)">x</div>',
      '<img/src=x/onerror=alert(1)>',
      '<a href="&#106;avascript:alert(1)">click</a>',
      '<img src="data:text/html,<script>alert(1)</script>">',
      '<img src="data:image/svg+xml,<svg onload=alert(1)>">',
      '<iframe srcdoc="<script>alert(1)</script>"></iframe>',
      '<scr<script>ipt>alert(1)</script>',
      '<img srcset="ok.png 1x, javascript:alert(1) 2x">',
    ];

    for (const p of payloads) {
      const cleaned = sanitizePanelHtml(p);
      expect(cleaned.toLowerCase()).not.toContain('<script');
      expect(cleaned.toLowerCase()).not.toContain('<svg');
      expect(cleaned.toLowerCase()).not.toContain('<style');
      expect(cleaned.toLowerCase()).not.toContain('<iframe');
      expect(cleaned.toLowerCase()).not.toContain('javascript:');
      expect(cleaned.toLowerCase()).not.toContain('expression(');
      expect(cleaned.toLowerCase()).not.toContain('url(');
      expect(cleaned.toLowerCase()).not.toContain('onerror');
      expect(cleaned.toLowerCase()).not.toContain('onload');
      expect(cleaned.toLowerCase()).not.toContain('srcdoc');
      expect(cleaned.toLowerCase()).not.toContain('data:text/html');
      expect(cleaned.toLowerCase()).not.toContain('data:image/svg+xml');
    }

    const valid =
      '<section style="padding:20px;font-family:system-ui,sans-serif"><h2>Panel</h2><img src="data:image/png;base64,iVBORw0KGgo=" alt="ok"><p>Ready</p></section>';
    expect(sanitizePanelHtml(valid)).toBe(valid);
  });
});
