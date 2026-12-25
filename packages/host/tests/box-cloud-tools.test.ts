import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { HostHttpClient } from '@rokbot/protocol';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { injectVncEmbedBridge, parseVncPath } from '../src/server/vnc.js';
import { uuid } from '../src/util/ids.js';

interface MockBoxdState {
  files: Map<string, Buffer>;
  dirs: Set<string>;
  execCalls: { cmd: string | string[]; cwd?: string; env?: Record<string, string> }[];
  guiCalls: { route: string; body?: unknown }[];
  forkDeletedIds: number[];
  healthy: boolean;
  windowAvailable: boolean;
  hangHealth: boolean;
}

async function startMockBoxd(opts: {
  token?: string;
  forkPort?: number;
  startForkServer?: boolean;
} = {}) {
  const token = opts.token ?? 'box-test-token-123';
  const state: MockBoxdState = {
    files: new Map<string, Buffer>([['/workspace/hello.txt', Buffer.from('hello world', 'utf8')]]),
    dirs: new Set<string>(['/workspace']),
    execCalls: [],
    guiCalls: [],
    forkDeletedIds: [],
    healthy: true,
    windowAvailable: true,
    hangHealth: false,
  };

  let forkServer: http.Server | null = null;
  let actualForkPort = opts.forkPort ?? 14099;

  if (opts.startForkServer) {
    forkServer = http.createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ protocol: 'rokbot-box/v1', ready: true, fork: { id: 1, port: actualForkPort } }));
        return;
      }
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401).end();
        return;
      }
      if (req.url === '/v1/exec' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'fork-exec-1',
            stdout: 'from-fork\n',
            stderr: '',
            stdoutBase64: false,
            stderrBase64: false,
            exitCode: 0,
            signal: null,
            timedOut: false,
            cancelled: false,
            truncated: false,
            durationMs: 1,
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => forkServer!.listen(0, '127.0.0.1', r));
    actualForkPort = (forkServer.address() as { port: number }).port;
  }

  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (u.pathname === '/health') {
      if (state.hangHealth) return; // intentionally hang to test timeout
      if (!state.healthy) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ready: false }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          protocol: 'rokbot-box/v1',
          ready: true,
          os: 'linux',
          arch: 'arm64',
          services: { window: { available: state.windowAvailable } },
        }),
      );
      return;
    }

    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401).end();
      return;
    }

    const readJsonBody = () =>
      new Promise<Record<string, unknown>>((resolve) => {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
        });
      });

    void (async () => {
      if (u.pathname === '/v1/exec' && req.method === 'POST') {
        const b = await readJsonBody();
        state.execCalls.push({
          cmd: b.cmd as string | string[],
          cwd: b.cwd as string | undefined,
          env: b.env as Record<string, string> | undefined,
        });
        const cmdStr = Array.isArray(b.cmd) ? b.cmd.join(' ') : String(b.cmd ?? '');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: `exec-${state.execCalls.length}`,
            stdout: `ran: ${cmdStr}\n`,
            stderr: '',
            stdoutBase64: false,
            stderrBase64: false,
            exitCode: 0,
            signal: null,
            timedOut: false,
            cancelled: false,
            truncated: false,
            durationMs: 4,
          }),
        );
        return;
      }

      if (u.pathname === '/v1/files/mkdir' && req.method === 'POST') {
        const b = await readJsonBody();
        state.dirs.add(String(b.path));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (u.pathname === '/v1/files/write' && req.method === 'POST') {
        const b = await readJsonBody();
        const filePath = String(b.path);
        const raw = Buffer.from(String(b.data ?? ''), 'base64');
        const sha = createHash('sha256').update(raw).digest('hex');
        expect(b.sha256).toBe(sha);
        state.files.set(filePath, raw);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ path: filePath, offset: 0, written: raw.length, size: raw.length, sha256: sha }));
        return;
      }

      if (u.pathname === '/v1/files/read' && req.method === 'POST') {
        const b = await readJsonBody();
        const filePath = String(b.path);
        const buf = state.files.get(filePath);
        if (!buf) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'not_found', message: 'file not found' } }));
          return;
        }
        const offset = Number(b.offset ?? 0);
        const length = Number(b.length ?? buf.length);
        const slice = buf.subarray(offset, offset + length);
        const sha = createHash('sha256').update(slice).digest('hex');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            path: filePath,
            offset,
            length: slice.length,
            size: buf.length,
            eof: offset + slice.length >= buf.length,
            data: slice.toString('base64'),
            sha256: sha,
          }),
        );
        return;
      }

      if (u.pathname === '/v1/files/list' && req.method === 'GET') {
        const dirPath = u.searchParams.get('path') || '/workspace';
        const prefix = dirPath.endsWith('/') ? dirPath : `${dirPath}/`;
        const entries = [...state.files.entries()]
          .filter(([k]) => k.startsWith(prefix))
          .map(([k, v]) => ({ name: k.slice(prefix.length), type: 'file', size: v.length, mode: '0644', mtimeMs: Date.now() }));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ path: dirPath, entries }));
        return;
      }

      if (u.pathname === '/v1/files/remove' && req.method === 'POST') {
        const b = await readJsonBody();
        state.files.delete(String(b.path));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (u.pathname === '/v1/screenshot' && req.method === 'GET') {
        // Minimal valid 1x1 PNG
        const png = Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
          'base64',
        );
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'x-screen-width': '1280',
          'x-screen-height': '800',
        });
        res.end(png);
        return;
      }

      if (u.pathname === '/v1/screen' && req.method === 'GET') {
        state.guiCalls.push({ route: u.pathname });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ display: ':1', width: 1280, height: 800 }));
        return;
      }

      if (u.pathname === '/v1/windows' && req.method === 'GET') {
        state.guiCalls.push({ route: u.pathname });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ windows: [{ id: '0x101', title: 'Chromium', focused: true }] }));
        return;
      }

      if (u.pathname.startsWith('/v1/windows/') && u.pathname.endsWith('/focus') && req.method === 'POST') {
        state.guiCalls.push({ route: u.pathname });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (
        u.pathname.startsWith('/v1/mouse/') ||
        u.pathname.startsWith('/v1/keyboard/')
      ) {
        const b = await readJsonBody();
        state.guiCalls.push({ route: u.pathname, body: b });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (u.pathname === '/v1/forks' && req.method === 'POST') {
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 1,
            name: 'fork-1',
            port: actualForkPort,
            display: ':11',
            vncToken: '11',
            cwd: '/home/box/forks/1',
            gui: true,
            createdAtMs: Date.now(),
          }),
        );
        return;
      }

      if (u.pathname.startsWith('/v1/forks/') && req.method === 'DELETE') {
        const id = Number(u.pathname.split('/').pop());
        state.forkDeletedIds.push(id);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      res.writeHead(404).end();
    })();
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    token,
    state,
    forkPort: actualForkPort,
    close: async () => {
      await new Promise<void>((r) => server.close(() => r()));
      if (forkServer) await new Promise<void>((r) => forkServer.close(() => r()));
    },
  };
}

describe('Cloud Computer box_* Tools, VncProxy WS/Assets, BoxManager Port Mapping & /local/computers', () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function createTestHost(extra: {
    boxExecUrl?: string;
    boxWindowUrl?: string;
    boxVncUrl?: string;
    boxDesktopVncUrl?: string;
    boxToken?: string;
  } = {}) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cloud-box-'));
    const host: HostServer = createHostServer({
      dataDir: tmpDir,
      port: 0,
      forceDemoLlm: false,
      ...extra,
    });
    host.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await host.start(false);
    const paired = host.auth.pair(
      { deviceName: 'Tester', platform: 'desktop', clientDeviceId: 'test-dev', password: 'password123' },
      host.url,
    );
    const client = new HostHttpClient({ baseUrl: host.url, token: paired.token });
    cleanups.push(async () => {
      await host.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    return { host, token: paired.token, client, adminUserId: paired.user.id };
  }

  it('executes all box_* Cloud Computer tools against mock boxd and supports virtual fallback when unconfigured', async () => {
    // 1. Unconfigured fallback
    const unconf = await createTestHost();
    const specNames = unconf.host.kernel.tools.getToolsForAgent('main').map((t) => t.name);
    for (const expected of [
      'box_exec',
      'box_read_file',
      'box_write_file',
      'box_list_files',
      'box_mkdir',
      'box_screenshot',
      'box_gui_action',
      'box_request_takeover',
    ]) {
      expect(specNames).toContain(expected);
    }

    const virtExec = await unconf.host.kernel.tools.execute('main', unconf.adminUserId, 'box_exec', {
      command: 'echo fallback',
    });
    expect(virtExec.isError).toBe(true);
    expect((virtExec.output as { error: string }).error).toBe('Cloud computer box is unavailable');

    for (const unconfTool of [
      { name: 'box_read_file', args: { path: '/workspace/a.txt' } },
      { name: 'box_write_file', args: { path: '/workspace/a.txt', content: 'hi' } },
      { name: 'box_list_files', args: { path: '/workspace' } },
      { name: 'box_mkdir', args: { path: '/workspace/sub' } },
      { name: 'box_screenshot', args: {} },
      { name: 'box_gui_action', args: { action: 'screen' } },
      { name: 'box_request_takeover', args: { reason: '2FA' } },
    ]) {
      const r = await unconf.host.kernel.tools.execute('main', unconf.adminUserId, unconfTool.name, unconfTool.args);
      expect(r.isError).toBe(true);
      expect((r.output as { error: string }).error).toBe(
        'Cloud computer (boxd) is not configured — set ROKBOT_BOX_EXEC_URL',
      );
    }

    // 2. Configured mock boxd
    const mock = await startMockBoxd();
    cleanups.push(mock.close);
    const { host, adminUserId } = await createTestHost({
      boxExecUrl: mock.baseUrl,
      boxWindowUrl: mock.baseUrl,
      boxVncUrl: 'http://127.0.0.1:16081',
      boxToken: mock.token,
    });

    const tools = host.kernel.tools;

    // Permission checks (default ask -> mutating requires approval, read-only allowed)
    expect(tools.checkAutoReview('main', adminUserId, 'box_exec', { command: 'ls' }).required).toBe(true);
    expect(tools.checkAutoReview('main', adminUserId, 'box_write_file', { path: '/workspace/a', content: 'x' }).required).toBe(true);
    expect(tools.checkAutoReview('main', adminUserId, 'box_mkdir', { path: '/workspace/d' }).required).toBe(true);
    expect(tools.checkAutoReview('main', adminUserId, 'box_gui_action', { action: 'click', x: 10, y: 20 }).required).toBe(true);
    expect(tools.checkAutoReview('main', adminUserId, 'box_read_file', { path: '/workspace/hello.txt' }).required).toBe(false);
    expect(tools.checkAutoReview('main', adminUserId, 'box_list_files', { path: '/workspace' }).required).toBe(false);
    expect(tools.checkAutoReview('main', adminUserId, 'box_screenshot', {}).required).toBe(false);
    expect(tools.checkAutoReview('main', adminUserId, 'box_gui_action', { action: 'screen' }).required).toBe(false);
    expect(tools.checkAutoReview('main', adminUserId, 'box_gui_action', { action: 'windows' }).required).toBe(false);

    // Permission never blocks mutating & read-only tools, always allows mutating
    host.db.setHostSettings(adminUserId, 'admin', { localToolPermission: 'never' });
    expect(tools.checkAutoReview('main', adminUserId, 'box_exec', { command: 'ls' }).blocked).toBe(true);
    expect(tools.checkAutoReview('main', adminUserId, 'box_screenshot', {}).blocked).toBe(true);
    host.db.setHostSettings(adminUserId, 'admin', { localToolPermission: 'always' });
    expect(tools.checkAutoReview('main', adminUserId, 'box_write_file', { path: '/workspace/a', content: 'x' }).required).toBe(false);

    // Real execution tests
    const execRes = await tools.execute('main', adminUserId, 'box_exec', { command: 'uname -a', cwd: '/workspace' });
    expect(execRes.isError).toBe(false);
    expect((execRes.output as { stdout: string }).stdout).toContain('ran: uname -a');

    const mkdirRes = await tools.execute('main', adminUserId, 'box_mkdir', { path: '/workspace/demo' });
    expect(mkdirRes.isError).toBeUndefined();
    expect(mock.state.dirs.has('/workspace/demo')).toBe(true);

    const writeRes = await tools.execute('main', adminUserId, 'box_write_file', {
      path: '/workspace/demo/note.txt',
      content: '你好云电脑',
    });
    expect((writeRes.output as { written: number }).written).toBe(Buffer.from('你好云电脑').length);

    const readRes = await tools.execute('main', adminUserId, 'box_read_file', { path: '/workspace/demo/note.txt' });
    expect((readRes.output as { content: string }).content).toBe('你好云电脑');

    const listRes = await tools.execute('main', adminUserId, 'box_list_files', { path: '/workspace/demo' });
    expect((listRes.output as { entries: { name: string }[] }).entries.map((e) => e.name)).toContain('note.txt');

    // Default screenshot inspects desktop without spamming chat; shareToChat=true attaches in chat
    const shotInternalRes = await tools.execute('main', adminUserId, 'box_screenshot', { format: 'png', scale: 1 });
    expect(shotInternalRes.imageAttachment).toBeUndefined();
    expect(fs.existsSync((shotInternalRes.output as { path: string }).path)).toBe(true);

    const shotRes = await tools.execute('main', adminUserId, 'box_screenshot', { format: 'png', scale: 1, shareToChat: true });
    expect(shotRes.imageAttachment).toBeTruthy();
    expect(shotRes.imageAttachment!.mimeType).toBe('image/png');
    expect(fs.existsSync(shotRes.imageAttachment!.path)).toBe(true);

    // send_file delivers non-image and image files from box to chat, and canvas_create returns UUID + canvasUrl
    const sendNoteRes = await tools.execute('main', adminUserId, 'send_file', { path: '/workspace/demo/note.txt', caption: 'Note' });
    expect((sendNoteRes as { fileAttachment?: { fileName: string; path: string } }).fileAttachment?.fileName).toBe('note.txt');
    expect(fs.existsSync((sendNoteRes as { fileAttachment: { path: string } }).fileAttachment.path)).toBe(true);

    const cnvRes = await tools.execute('main', adminUserId, 'canvas_create', { title: 'Weather', html: '<h1>OK</h1>' });
    const cnvOut = cnvRes.output as { id: string; canvasUrl: string; appUrl: string };
    expect(cnvOut.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(cnvOut.canvasUrl).toBe(`rokbot://app/v1/canvas/${cnvOut.id}`);
    expect(cnvOut.appUrl).toBe(`/canvas/app/${cnvOut.id}`);

    // GUI actions + open_url
    expect((await tools.execute('main', adminUserId, 'box_gui_action', { action: 'screen' })).output).toEqual({
      display: ':1',
      width: 1280,
      height: 800,
    });
    expect((await tools.execute('main', adminUserId, 'box_gui_action', { action: 'windows' })).output).toEqual({
      windows: [{ id: '0x101', title: 'Chromium', focused: true }],
    });
    await tools.execute('main', adminUserId, 'box_gui_action', { action: 'focus_window', windowId: '0x101' });
    await tools.execute('main', adminUserId, 'box_gui_action', { action: 'move', x: 100, y: 120 });
    await tools.execute('main', adminUserId, 'box_gui_action', { action: 'click', x: 100, y: 120, button: 'left' });
    await tools.execute('main', adminUserId, 'box_gui_action', { action: 'double_click', x: 100, y: 120 });
    await tools.execute('main', adminUserId, 'box_gui_action', { action: 'drag', fromX: 10, fromY: 20, toX: 300, toY: 400 });
    await tools.execute('main', adminUserId, 'box_gui_action', { action: 'scroll', x: 200, y: 200, dx: 0, dy: -3 });
    await tools.execute('main', adminUserId, 'box_gui_action', { action: 'type', text: 'hello' });
    await tools.execute('main', adminUserId, 'box_gui_action', { action: 'key', keys: ['Return'] });
    expect(mock.state.guiCalls.map((c) => c.route)).toEqual([
      '/v1/screen',
      '/v1/windows',
      '/v1/windows/0x101/focus',
      '/v1/mouse/move',
      '/v1/mouse/click',
      '/v1/mouse/double',
      '/v1/mouse/drag',
      '/v1/mouse/scroll',
      '/v1/keyboard/type',
      '/v1/keyboard/key',
    ]);

    const openUrlRes = await tools.execute('main', adminUserId, 'box_gui_action', {
      action: 'open_url',
      url: 'https://example.com/login',
    });
    expect(openUrlRes.isError).toBe(false);
    const lastExec = mock.state.execCalls[mock.state.execCalls.length - 1]!;
    expect(lastExec.env).toEqual({ DISPLAY: ':1' });
    expect(JSON.stringify(lastExec.cmd)).toContain('--no-sandbox');
    expect(JSON.stringify(lastExec.cmd)).toContain('--disable-dev-shm-usage');
    expect(JSON.stringify(lastExec.cmd)).toContain('https://example.com/login');

    // box_request_takeover via mock LLM turn appends handoff transcript card with vncUrl
    const llmServer = http.createServer((req, res) => {
      if (req.url === '/chat/completions') {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { messages: { role: string }[] };
          const hasToolMsg = body.messages.some((m) => m.role === 'tool');
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          if (!hasToolMsg) {
            res.write(
              `data: ${JSON.stringify({
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: 'call_takeover_1',
                          type: 'function',
                          function: {
                            name: 'box_request_takeover',
                            arguments: JSON.stringify({ reason: 'Please solve login CAPTCHA' }),
                          },
                        },
                      ],
                    },
                    finish_reason: 'tool_calls',
                  },
                ],
              })}\n\n`,
            );
          } else {
            res.write(
              `data: ${JSON.stringify({
                choices: [{ delta: { content: 'Waiting for you to take over.' }, finish_reason: 'stop' }],
              })}\n\n`,
            );
          }
          res.write('data: [DONE]\n\n');
          res.end();
        });
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => llmServer.listen(0, '127.0.0.1', r));
    const llmPort = (llmServer.address() as { port: number }).port;
    cleanups.push(() => new Promise<void>((r) => llmServer.close(() => r())));

    host.router.updateConfig(
      {
        version: 1,
        providers: [
          { id: 'p-box', name: 'MockLLM', apiFormat: 'openai', baseUrl: `http://127.0.0.1:${llmPort}`, apiKey: 'sk-test' },
        ],
        profiles: [{ id: 'prof-box', name: 'BoxLLM', providerId: 'p-box', model: 'gpt-test' }],
        defaultRoute: { profileId: 'prof-box', effort: 'default', fallbacks: [] },
        botRoutes: {},
        scenarioRoutes: {},
      },
      false,
    );

    host.kernel.sendPrompt({ agentId: 'main', userId: adminUserId, clientNonce: uuid(), prompt: 'open login and handoff' });
    await host.kernel.drainAgent('main');

    const tail = host.db.getTranscriptTail('main').entries;
    const handoffEntry = tail.find((e) => e.kind === 'handoff') as
      | { kind: 'handoff'; reason: string; vncUrl?: string; resolved?: boolean }
      | undefined;
    expect(handoffEntry).toBeTruthy();
    expect(handoffEntry!.reason).toBe('Please solve login CAPTCHA');
    expect(handoffEntry!.vncUrl).toContain('/vnc/desktop/vnc.html');
    expect(handoffEntry!.resolved).toBe(false);

    const status = await host.boxManager.getStatus('main');
    expect(status.handoff).toMatchObject({ reason: 'Please solve login CAPTCHA', active: true });
  });

  it('proxies VncProxy HTTP assets (.mjs/.woff2/.svg) and WebSocket handshakes for desktop and fork slots with Origin rewrite', async () => {
    const receivedDesktopUpgrades: { url: string; origin?: string; host?: string; proto?: string }[] = [];
    const receivedForkUpgrades: { url: string; origin?: string; host?: string; proto?: string }[] = [];

    const makeMockNoVncServer = (
      log: { url: string; origin?: string; host?: string; proto?: string }[],
      slotLabel: string,
    ) => {
      const srv = http.createServer((req, res) => {
        if (req.url?.startsWith('/vnc.html')) {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`<html>${slotLabel}</html>`);
          return;
        }
        if (req.url?.startsWith('/app/ui.mjs')) {
          res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
          res.end(`export const slot = "${slotLabel}";`);
          return;
        }
        if (req.url?.startsWith('/vendor/font.woff2')) {
          res.writeHead(200, { 'Content-Type': 'font/woff2' });
          res.end(Buffer.from('wOF2mock'));
          return;
        }
        if (req.url?.startsWith('/app/images/icon.svg')) {
          res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
          res.end('<svg/>');
          return;
        }
        res.writeHead(404).end();
      });

      const wss = new WebSocketServer({ noServer: true });
      srv.on('upgrade', (req, socket, head) => {
        log.push({
          url: req.url || '',
          origin: req.headers.origin,
          host: req.headers.host,
          proto: typeof req.headers['sec-websocket-protocol'] === 'string' ? req.headers['sec-websocket-protocol'] : undefined,
        });
        wss.handleUpgrade(req, socket, head, (ws) => {
          ws.send(`hello-${slotLabel}`);
          ws.on('message', (msg) => ws.send(`echo:${msg.toString()}`));
        });
      });

      return { srv, wss };
    };

    const desktopMock = makeMockNoVncServer(receivedDesktopUpgrades, 'desktop');
    const forkMock = makeMockNoVncServer(receivedForkUpgrades, 'fork');
    await new Promise<void>((r) => desktopMock.srv.listen(0, '127.0.0.1', r));
    await new Promise<void>((r) => forkMock.srv.listen(0, '127.0.0.1', r));
    const dPort = (desktopMock.srv.address() as { port: number }).port;
    const fPort = (forkMock.srv.address() as { port: number }).port;
    cleanups.push(async () => {
      desktopMock.wss.close();
      forkMock.wss.close();
      await new Promise<void>((r) => desktopMock.srv.close(() => r()));
      await new Promise<void>((r) => forkMock.srv.close(() => r()));
    });

    // Check VNC_ASSET_RE / parseVncPath
    expect(parseVncPath('/vnc/desktop/app/ui.mjs')).toEqual({ slot: 'desktop', asset: 'app/ui.mjs', isWs: false });
    expect(parseVncPath('/vnc/desktop/vendor/pako/lib/zlib/inflate.js')).toBeTruthy();
    expect(parseVncPath('/vnc/desktop/utils/websockify/foo.mjs')).toBeTruthy();
    expect(parseVncPath('/vnc/desktop/app/styles/base.css')).toBeTruthy();
    expect(parseVncPath('/vnc/desktop/app/fonts/orbitron.woff2')).toBeTruthy();
    expect(parseVncPath('/vnc/desktop/app/images/drag.svg')).toBeTruthy();
    expect(parseVncPath('/vnc/desktop/defaults.json')).toBeTruthy();
    expect(parseVncPath('/vnc/desktop/../etc/passwd')).toBeNull();
    expect(parseVncPath('/vnc/desktop/app/../../secret.js')).toBeNull();
    expect(parseVncPath('/vnc/desktop/app\\bad.js')).toBeNull();
    expect(parseVncPath('/vnc/desktop/app/bad%20file.js')).toBeNull();

    const { host } = await createTestHost({
      boxExecUrl: 'http://127.0.0.1:13370',
      boxVncUrl: `http://127.0.0.1:${fPort}`,
      boxDesktopVncUrl: `http://127.0.0.1:${dPort}`,
    });

    const desktopTicket = host.boxManager.issueVncTicket('main', 'desktop', '1');
    const forkTicket = host.boxManager.issueVncTicket('bot-2', 'fork', 'forktok99');

    // Static asset proxy checks
    const mjsRes = await fetch(`${host.url}/vnc/desktop/app/ui.mjs?ticket=${desktopTicket}`);
    expect(mjsRes.status).toBe(200);
    expect(await mjsRes.text()).toContain('slot = "desktop"');

    const woff2Res = await fetch(`${host.url}/vnc/fork/vendor/font.woff2?ticket=${forkTicket}`);
    expect(woff2Res.status).toBe(200);
    expect(woff2Res.headers.get('content-type')).toBe('font/woff2');

    const svgRes = await fetch(`${host.url}/vnc/desktop/app/images/icon.svg?ticket=${desktopTicket}`);
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers.get('content-type')).toContain('image/svg+xml');

    // Invalid ticket rejected on WS upgrade (403)
    await expect(
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`${host.url.replace('http', 'ws')}/vnc/desktop/websockify?ticket=bad-ticket`);
        ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
        ws.on('open', () => reject(new Error('should not open')));
        ws.on('error', () => {});
      }),
    ).resolves.toBe(403);

    // Desktop WS handshake: upstream path MUST be /websockify (NO token) & Origin rewritten to targetUrl.origin
    const desktopMsg = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`${host.url.replace('http', 'ws')}/vnc/desktop/websockify?ticket=${desktopTicket}`, ['binary'], {
        origin: 'capacitor://localhost',
      });
      ws.on('error', reject);
      ws.on('message', (data) => {
        const text = data.toString();
        if (text === 'hello-desktop') {
          ws.send('ping-d');
        } else {
          ws.close();
          resolve(text);
        }
      });
    });
    expect(desktopMsg).toBe('echo:ping-d');
    expect(receivedDesktopUpgrades[0]).toEqual({
      url: '/websockify',
      origin: `http://127.0.0.1:${dPort}`,
      host: `127.0.0.1:${dPort}`,
      proto: 'binary',
    });

    // Fork WS handshake: upstream path MUST include ?token=forktok99 & Origin rewritten
    const forkMsg = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`${host.url.replace('http', 'ws')}/vnc/fork/websockify?ticket=${forkTicket}`, ['binary'], {
        origin: 'file://',
      });
      ws.on('error', reject);
      ws.on('message', (data) => {
        const text = data.toString();
        if (text === 'hello-fork') {
          ws.send('ping-f');
        } else {
          ws.close();
          resolve(text);
        }
      });
    });
    expect(forkMsg).toBe('echo:ping-f');
    expect(receivedForkUpgrades[0]).toEqual({
      url: '/websockify?token=forktok99',
      origin: `http://127.0.0.1:${fPort}`,
      host: `127.0.0.1:${fPort}`,
      proto: 'binary',
    });
  });

  it('handles BoxManager port mapping (16081->16080 & ROKBOT_BOX_DESKTOP_VNC_URL), unreachable fork fallback, fast offline status, and /local/computers live status', async () => {
    // 1. Port mapping 16081 -> 16080
    const mappedHost = await createTestHost({
      boxExecUrl: 'http://127.0.0.1:13370',
      boxVncUrl: 'http://127.0.0.1:16081',
    });
    expect(mappedHost.host.boxManager.getRemoteVncOrigin('desktop')).toBe('http://127.0.0.1:16080');
    expect(mappedHost.host.boxManager.getRemoteVncOrigin('fork')).toBe('http://127.0.0.1:16081');

    // 2. ROKBOT_BOX_DESKTOP_VNC_URL override
    const prevDesktopVnc = process.env.ROKBOT_BOX_DESKTOP_VNC_URL;
    process.env.ROKBOT_BOX_DESKTOP_VNC_URL = 'http://box-native:6080';
    try {
      const envHost = await createTestHost({
        boxExecUrl: 'http://box-native:1337',
        boxVncUrl: 'http://box-native:6081',
      });
      expect(envHost.host.boxManager.getRemoteVncOrigin('desktop')).toBe('http://box-native:6080');
      expect(envHost.host.boxManager.getRemoteVncOrigin('fork')).toBe('http://box-native:6081');
    } finally {
      if (prevDesktopVnc === undefined) delete process.env.ROKBOT_BOX_DESKTOP_VNC_URL;
      else process.env.ROKBOT_BOX_DESKTOP_VNC_URL = prevDesktopVnc;
    }

    // 3. Unreachable fork port falls back cleanly to desktop slot and persists running state
    const closedPortProbe = http.createServer();
    await new Promise<void>((r) => closedPortProbe.listen(0, '127.0.0.1', r));
    const unreachablePort = (closedPortProbe.address() as { port: number }).port;
    await new Promise<void>((r) => closedPortProbe.close(() => r()));

    const mockUnreachableFork = await startMockBoxd({ forkPort: unreachablePort, startForkServer: false });
    cleanups.push(mockUnreachableFork.close);

    const fallbackHost = await createTestHost({
      boxExecUrl: mockUnreachableFork.baseUrl,
      boxWindowUrl: mockUnreachableFork.baseUrl,
      boxVncUrl: 'http://127.0.0.1:16081',
      boxToken: mockUnreachableFork.token,
    });
    fallbackHost.host.db.insertAgent({
      id: 'bot-alpha',
      ownerUserId: fallbackHost.adminUserId,
      name: 'Alpha',
      title: 'Alpha',
      description: '',
      role: 'assistant',
      avatarPath: null,
      avatarVersion: 0,
      avatarShape: 'circle',
      avatarColor: '#141414',
      avatarStyle: 'orb',
      isActive: true,
      isRunning: false,
      isComposingMessage: false,
      hasUnread: false,
      unreadCount: 0,
      lastViewedAtMs: 0,
      lastActivityAtMs: 0,
      awaitingUserResponse: null,
      activeProgress: null,
      notificationsEnabled: true,
      notifyOnUpdatesEnabled: true,
      isHiddenFromSidebar: false,
      origin: 'user',
      isGroup: false,
      voice: {},
      createdAtMs: Date.now(),
      updatedAtMs: Date.now(),
    });

    const alphaStatus = await fallbackHost.host.boxManager.ensureBox('bot-alpha');
    expect(alphaStatus.state).toBe('running');
    expect(alphaStatus.vncUrl).toContain('/vnc/desktop/vnc.html');
    expect(decodeURIComponent(alphaStatus.vncUrl)).not.toContain('&token=');
    expect(mockUnreachableFork.state.forkDeletedIds).toEqual([1]);

    // /local/computers reports live cuaReady when boxd is healthy
    const compOnlineRes = await fetch(`${fallbackHost.host.url}/local/computers`, {
      headers: { Authorization: `Bearer ${fallbackHost.token}` },
    });
    const compOnlineJson = (await compOnlineRes.json()) as {
      computers: { id: string; connected: boolean; cuaEnabled: boolean; cuaReady: boolean; platform: string }[];
    };
    const primaryOnline = compOnlineJson.computers.find((c) => c.id === 'boxd-primary')!;
    expect(primaryOnline).toBeTruthy();
    expect(primaryOnline.connected).toBe(true);
    expect(primaryOnline.cuaEnabled).toBe(true);
    expect(primaryOnline.cuaReady).toBe(true);
    expect(primaryOnline.platform).toBe('linux/arm64');

    // Offline / unhealthy boxd returns stopped/error fast and /local/computers reflects offline
    mockUnreachableFork.state.healthy = false;
    const offlineStatus = await fallbackHost.host.boxManager.getStatus('bot-alpha');
    expect(offlineStatus.state).toBe('error');

    const compOfflineRes = await fetch(`${fallbackHost.host.url}/local/computers`, {
      headers: { Authorization: `Bearer ${fallbackHost.token}` },
    });
    const compOfflineJson = (await compOfflineRes.json()) as {
      computers: { id: string; connected: boolean; cuaReady: boolean }[];
    };
    const primaryOffline = compOfflineJson.computers.find((c) => c.id === 'boxd-primary')!;
    expect(primaryOffline.connected).toBe(false);
    expect(primaryOffline.cuaReady).toBe(false);

    // 4. Reachable fork port uses fork slot and includes &token= in vncUrl
    const mockReachableFork = await startMockBoxd({ startForkServer: true });
    cleanups.push(mockReachableFork.close);
    const forkHost = await createTestHost({
      boxExecUrl: mockReachableFork.baseUrl,
      boxWindowUrl: mockReachableFork.baseUrl,
      boxVncUrl: 'http://127.0.0.1:16081',
      boxToken: mockReachableFork.token,
    });
    forkHost.host.db.insertAgent({
      id: 'bot-forked',
      ownerUserId: forkHost.adminUserId,
      name: 'Forked',
      title: 'Forked',
      description: '',
      role: 'assistant',
      avatarPath: null,
      avatarVersion: 0,
      avatarShape: 'circle',
      avatarColor: '#141414',
      avatarStyle: 'orb',
      isActive: true,
      isRunning: false,
      isComposingMessage: false,
      hasUnread: false,
      unreadCount: 0,
      lastViewedAtMs: 0,
      lastActivityAtMs: 0,
      awaitingUserResponse: null,
      activeProgress: null,
      notificationsEnabled: true,
      notifyOnUpdatesEnabled: true,
      isHiddenFromSidebar: false,
      origin: 'user',
      isGroup: false,
      voice: {},
      createdAtMs: Date.now(),
      updatedAtMs: Date.now(),
    });
    const forkEnsure = await forkHost.host.boxManager.ensureBox('bot-forked');
    expect(forkEnsure.state).toBe('running');
    expect(forkEnsure.vncUrl).toContain('/vnc/fork/vnc.html');
    expect(forkEnsure.vncUrl).toContain('autoconnect=true&resize=scale');
    expect(forkEnsure.windows[0]).toMatchObject({ windowIndex: 1, vncUrl: forkEnsure.vncUrl, width: 1280, height: 800 });
    expect(decodeURIComponent(forkEnsure.vncUrl)).toContain('&token=11');
    const forkGetStatus = await forkHost.host.boxManager.getStatus('bot-forked');
    expect(forkGetStatus.vncUrl).toContain('/vnc/fork/vnc.html');
    expect(forkGetStatus.vncUrl).toContain('autoconnect=true&resize=scale');
    expect(forkGetStatus.windows[0]).toMatchObject({ windowIndex: 1, vncUrl: forkGetStatus.vncUrl, width: 1280, height: 800 });
    expect(decodeURIComponent(forkGetStatus.vncUrl)).toContain('&token=11');
  });

  it('defaults buildVncUrl to autoconnect=true&resize=scale and injects chromeless CSS + JS bridge into proxied vnc.html without modifying static assets or raw=1', async () => {
    const mockServer = http.createServer((req, res) => {
      if (req.url?.startsWith('/vnc.html')) {
        const html = '<!DOCTYPE html><html><head><title>noVNC</title></head><body><div id="noVNC_container"></div></body></html>';
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': String(Buffer.byteLength(html, 'utf8')),
        });
        res.end(html);
        return;
      }
      if (req.url?.startsWith('/nohead.html')) {
        const html = '<html><body>plain-viewer</body></html>';
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
        return;
      }
      if (req.url?.startsWith('/app/ui.js')) {
        const js = 'export const keepUntouched = true;';
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Content-Length': String(Buffer.byteLength(js, 'utf8')),
        });
        res.end(js);
        return;
      }
      if (req.url?.startsWith('/app/styles/base.css')) {
        const css = 'body { color: #fff; }';
        res.writeHead(200, {
          'Content-Type': 'text/css; charset=utf-8',
          'Content-Length': String(Buffer.byteLength(css, 'utf8')),
        });
        res.end(css);
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((r) => mockServer.listen(0, '127.0.0.1', r));
    const port = (mockServer.address() as { port: number }).port;
    cleanups.push(() => new Promise<void>((r) => mockServer.close(() => r())));

    const { host } = await createTestHost({
      boxExecUrl: 'http://127.0.0.1:13370',
      boxDesktopVncUrl: `http://127.0.0.1:${port}`,
    });

    // 1. Default desktop status uses autoconnect=true&resize=scale and windows[0] width/height
    const desktopStatus = await host.boxManager.getStatus('main');
    expect(desktopStatus.vncUrl).toContain('/vnc/desktop/vnc.html');
    expect(desktopStatus.vncUrl).toContain('autoconnect=true&resize=scale');
    expect(desktopStatus.vncUrl).not.toContain('autoconnect=1');
    expect(desktopStatus.vncUrl).not.toContain('resize=remote');
    expect(desktopStatus.windows[0]).toEqual({
      windowIndex: 1,
      vncUrl: desktopStatus.vncUrl,
      width: 1280,
      height: 800,
    });

    const ticket = host.boxManager.issueVncTicket('main', 'desktop', '1');

    // 2. Proxied vnc.html injects style + bridge before </head> and updates Content-Length
    const vncHtmlRes = await fetch(`${host.url}/vnc/desktop/vnc.html?ticket=${ticket}&autoconnect=true&resize=scale&view_only=true`);
    expect(vncHtmlRes.status).toBe(200);
    const vncHtmlText = await vncHtmlRes.text();
    expect(Number(vncHtmlRes.headers.get('content-length'))).toBe(Buffer.byteLength(vncHtmlText, 'utf8'));
    expect(vncHtmlRes.headers.get('cache-control')).toBe('no-store');
    expect(vncHtmlText).toContain('<style id="rokbot-vnc-embed-style">');
    expect(vncHtmlText).toContain('<script id="rokbot-vnc-embed-bridge">');
    const bridgeIdx = vncHtmlText.indexOf('<script id="rokbot-vnc-embed-bridge">');
    const headCloseIdx = vncHtmlText.indexOf('</head>');
    expect(bridgeIdx).toBeGreaterThan(-1);
    expect(headCloseIdx).toBeGreaterThan(bridgeIdx);
    expect(vncHtmlText).toContain('window.__rokbotVncExec');
    expect(vncHtmlText).toContain('RokBotVncBridge');
    expect(vncHtmlText).toContain('webkit');
    expect(vncHtmlText).toContain('setViewOnly');
    expect(vncHtmlText).toContain('setResizeMode');
    expect(vncHtmlText).toContain('sendClipboard');
    expect(vncHtmlText).toContain('sendCtrlAltDel');
    expect(vncHtmlText).toContain('typeText');
    expect(vncHtmlText).toContain('sendKey');
    expect(vncHtmlText).toContain('getState');

    // 3. Fallback when upstream HTML lacks </head> prepends cleanly
    const noHeadRes = await fetch(`${host.url}/vnc/desktop/nohead.html?ticket=${ticket}`);
    expect(noHeadRes.status).toBe(200);
    const noHeadText = await noHeadRes.text();
    expect(Number(noHeadRes.headers.get('content-length'))).toBe(Buffer.byteLength(noHeadText, 'utf8'));
    expect(noHeadText.startsWith('<style id="rokbot-vnc-embed-style">')).toBe(true);
    expect(noHeadText).toContain('plain-viewer');

    // 4. ?raw=1 bypasses injection
    const rawHtmlRes = await fetch(`${host.url}/vnc/desktop/vnc.html?ticket=${ticket}&raw=1`);
    expect(rawHtmlRes.status).toBe(200);
    const rawHtmlText = await rawHtmlRes.text();
    expect(rawHtmlText).not.toContain('rokbot-vnc-embed-style');
    expect(rawHtmlText).not.toContain('rokbot-vnc-embed-bridge');
    expect(rawHtmlText).toBe(
      '<!DOCTYPE html><html><head><title>noVNC</title></head><body><div id="noVNC_container"></div></body></html>',
    );

    // 5. Static .js / .css assets stay unmodified
    const jsRes = await fetch(`${host.url}/vnc/desktop/app/ui.js?ticket=${ticket}`);
    expect(jsRes.status).toBe(200);
    expect(await jsRes.text()).toBe('export const keepUntouched = true;');

    const cssRes = await fetch(`${host.url}/vnc/desktop/app/styles/base.css?ticket=${ticket}`);
    expect(cssRes.status).toBe(200);
    expect(await cssRes.text()).toBe('body { color: #fff; }');

    // 6. Verify injected JS compiles and executes cleanly in a VM sandbox
    const scriptMatch = /<script id="rokbot-vnc-embed-bridge">([\s\S]*?)<\/script>/.exec(
      injectVncEmbedBridge('<html><head></head><body></body></html>'),
    );
    expect(scriptMatch).toBeTruthy();

    const dispatchedEvents: string[] = [];
    const postedParent: unknown[] = [];
    const androidStates: string[] = [];
    const iosStates: unknown[] = [];
    const elements = new Map<string, Record<string, unknown>>();
    const makeEl = (id: string, extra: Record<string, unknown> = {}) => {
      const el: Record<string, unknown> = {
        id,
        value: '',
        checked: false,
        width: 0,
        height: 0,
        clicked: 0,
        focused: 0,
        click() {
          this.clicked = Number(this.clicked) + 1;
        },
        focus() {
          this.focused = Number(this.focused) + 1;
        },
        dispatchEvent(evt: { type: string; key?: string; code?: string; ctrlKey?: boolean }) {
          dispatchedEvents.push(
            `${id}:${evt.type}${evt.key !== undefined ? `:${evt.key}:${evt.code ?? ''}:ctrl=${Boolean(evt.ctrlKey)}` : ''}`,
          );
          return true;
        },
        ...extra,
      };
      elements.set(id, el);
      return el;
    };
    const canvasEl = makeEl('canvas', { width: 1280, height: 800 });
    const voEl = makeEl('noVNC_setting_view_only', { checked: true });
    const rsEl = makeEl('noVNC_setting_resize', { value: 'scale' });
    const cbEl = makeEl('noVNC_clipboard_text', { value: '' });
    const cadEl = makeEl('noVNC_send_ctrl_alt_del_button');

    const classSet = new Set<string>(['noVNC_connected']);
    const attrs = new Map<string, string>();
    const msgListeners: ((e: { data: unknown }) => void)[] = [];

    const windowObj: Record<string, unknown> = {
      location: { search: '?autoconnect=true&resize=scale&view_only=true' },
      parent: {
        postMessage: (msg: unknown) => postedParent.push(msg),
      },
      RokBotVncBridge: {
        onState: (json: string) => androidStates.push(json),
      },
      webkit: {
        messageHandlers: {
          rokbotVnc: {
            postMessage: (msg: unknown) => iosStates.push(msg),
          },
        },
      },
      addEventListener: (type: string, fn: (e: { data: unknown }) => void) => {
        if (type === 'message') msgListeners.push(fn);
      },
      dispatchEvent: (evt: { type: string }) => {
        dispatchedEvents.push(`window:${evt.type}`);
        return true;
      },
    };
    windowObj.window = windowObj;

    const sandbox = {
      window: windowObj,
      document: {
        readyState: 'complete',
        documentElement: {
          classList: {
            contains: (c: string) => classSet.has(c),
          },
          setAttribute: (k: string, v: string) => attrs.set(k, v),
          getAttribute: (k: string) => attrs.get(k) ?? null,
        },
        body: {},
        getElementById: (id: string) => elements.get(id) ?? null,
        querySelector: (sel: string) => (sel.includes('canvas') ? canvasEl : null),
        addEventListener: () => {},
      },
      URLSearchParams,
      Event: class MockEvent {
        constructor(public type: string) {}
      },
      KeyboardEvent: class MockKeyboardEvent {
        key: string;
        code: string;
        ctrlKey: boolean;
        altKey: boolean;
        shiftKey: boolean;
        metaKey: boolean;
        constructor(public type: string, init: Record<string, unknown> = {}) {
          this.key = String(init.key ?? '');
          this.code = String(init.code ?? '');
          this.ctrlKey = Boolean(init.ctrlKey);
          this.altKey = Boolean(init.altKey);
          this.shiftKey = Boolean(init.shiftKey);
          this.metaKey = Boolean(init.metaKey);
        }
      },
      MutationObserver: class MockMutationObserver {
        observe() {}
      },
      ResizeObserver: class MockResizeObserver {
        observe() {}
      },
      setTimeout,
      requestAnimationFrame: undefined,
    };

    vm.runInNewContext(scriptMatch![1]!, sandbox);
    const exec = (windowObj.__rokbotVncExec as (cmd: Record<string, unknown>) => Record<string, unknown>);
    expect(typeof exec).toBe('function');
    expect(attrs.get('data-rokbot-fit')).toBe('scale');
    expect(exec({ rokbotVncCmd: 'getState' })).toEqual({
      rokbotVnc: 1,
      phase: 'connected',
      connected: true,
      credentialsRequired: false,
      width: 1280,
      height: 800,
      viewOnly: true,
      resizeMode: 'scale',
    });

    exec({ rokbotVncCmd: 'setViewOnly', value: false });
    expect(voEl.checked).toBe(false);
    expect(canvasEl.focused).toBeGreaterThan(0);

    exec({ rokbotVncCmd: 'setResizeMode', mode: 'off' });
    expect(attrs.get('data-rokbot-fit')).toBe('off');
    expect(rsEl.value).toBe('off');

    exec({ rokbotVncCmd: 'sendClipboard', text: 'hello linux' });
    expect(cbEl.value).toBe('hello linux');
    expect(dispatchedEvents).toContain('noVNC_clipboard_text:change');

    exec({ rokbotVncCmd: 'sendCtrlAltDel' });
    expect(cadEl.clicked).toBe(1);

    exec({ rokbotVncCmd: 'typeText', text: 'hi\n' });
    expect(dispatchedEvents).toContain('canvas:keydown:h::ctrl=false');
    expect(dispatchedEvents).toContain('canvas:keydown:i::ctrl=false');
    expect(dispatchedEvents).toContain('canvas:keydown:Enter:Enter:ctrl=false');

    exec({ rokbotVncCmd: 'sendKey', key: 'c', ctrl: true });
    expect(dispatchedEvents).toContain('canvas:keydown:Control:ControlLeft:ctrl=true');
    expect(dispatchedEvents).toContain('canvas:keydown:c:KeyC:ctrl=true');
    expect(dispatchedEvents).toContain('canvas:keyup:c:KeyC:ctrl=true');
    expect(dispatchedEvents).toContain('canvas:keyup:Control:ControlLeft:ctrl=true');

    // postMessage command listener
    msgListeners[0]!({ data: { rokbotVncCmd: 'setResizeMode', mode: 'scale' } });
    expect(attrs.get('data-rokbot-fit')).toBe('scale');
    expect(postedParent.length).toBeGreaterThan(0);
    expect(androidStates.length).toBeGreaterThan(0);
    expect(iosStates.length).toBeGreaterThan(0);
  });

  it('guards ResizeObserver loop errors in capture phase, observes only stage (never canvas) with rAF coalescing, and aligns Trackpad/Pinch constants', () => {
    const html = injectVncEmbedBridge('<html><head></head><body><div id="noVNC_container"></div></body></html>');
    const scriptMatch = /<script id="rokbot-vnc-embed-bridge">([\s\S]*?)<\/script>/.exec(html);
    expect(scriptMatch).toBeTruthy();
    const scriptBody = scriptMatch![1]!;

    // 1. Verify exact aligned Trackpad/Pinch constants & pinch gate
    expect(scriptBody).toContain('var MIN_ZOOM = 1.0;');
    expect(scriptBody).toContain('var MAX_ZOOM = 4.0;');
    expect(scriptBody).toContain('var MOVE_SENSITIVITY = 1.5;');
    expect(scriptBody).toContain('var SCROLL_SENSITIVITY = 2;');
    expect(scriptBody).toContain('var TAP_SLOP_PX = 8;');
    expect(scriptBody).toContain('var DOUBLE_TAP_MS = 300;');
    expect(scriptBody).toContain('var DOUBLE_TAP_SLOP_PX = 24;');
    expect(scriptBody).toContain('var PINCH_SLOP_PX = 12;');
    expect(scriptBody).toContain('var PINCH_DECISIVE_PX = 40;');
    expect(scriptBody).toContain('var PAN_SLOP_PX = 12;');
    expect(scriptBody).toContain('var PAN_OVERSCROLL = 0.5;');
    expect(scriptBody).toContain('spread > PINCH_DECISIVE_PX || (spread > PINCH_SLOP_PX && spread > travelled)');

    // 2. Verify runtime behavior in VM: capture error listener, non-canvas ResizeObserver, rAF + delta checks, pinch gate & overscroll
    let widthWrites = 0;
    let heightWrites = 0;
    let widthVal = '';
    let heightVal = '';
    const canvasStyle: Record<string, unknown> = {
      transform: '',
      transformOrigin: '',
      get width() {
        return widthVal;
      },
      set width(v: string) {
        widthWrites += 1;
        widthVal = v;
      },
      get height() {
        return heightVal;
      },
      set height(v: string) {
        heightWrites += 1;
        heightVal = v;
      },
    };
    const canvasEl: Record<string, unknown> = {
      id: 'canvas',
      width: 1280,
      height: 800,
      style: canvasStyle,
      parentElement: null as unknown,
      focus: () => {},
      dispatchEvent: () => true,
    };
    const stageEl = {
      id: 'noVNC_container',
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 700 }),
      contains: (t: unknown) => t === canvasEl,
    };
    canvasEl.parentElement = stageEl;

    const docEl = {
      classList: { contains: (c: string) => c === 'noVNC_connected' },
      setAttribute: () => {},
      getAttribute: () => null,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 700 }),
    };

    const observedTargets: unknown[] = [];
    const roCallbacks: (() => void)[] = [];
    const mutationCallbacks: (() => void)[] = [];
    const rafQueue: ((ts: number) => void)[] = [];
    const errorListeners: { fn: (e: Record<string, unknown>) => unknown; capture: boolean }[] = [];
    const docListeners: Record<string, ((e: Record<string, unknown>) => void)[]> = {};

    const windowObj: Record<string, unknown> = {
      innerWidth: 1000,
      innerHeight: 700,
      location: { search: '?autoconnect=true&resize=scale&pointer_mode=trackpad' },
      parent: { postMessage: () => {} },
      addEventListener: (type: string, fn: (e: Record<string, unknown>) => unknown, opts?: boolean | { capture?: boolean }) => {
        if (type === 'error') {
          const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
          errorListeners.push({ fn, capture });
        }
      },
      dispatchEvent: () => true,
    };
    windowObj.window = windowObj;

    const sandbox = {
      window: windowObj,
      document: {
        readyState: 'complete',
        documentElement: docEl,
        body: { appendChild: () => {} },
        createElement: () => ({ id: '', style: {}, innerHTML: '', appendChild: () => {} }),
        getElementById: (id: string) => (id === 'noVNC_container' ? stageEl : null),
        querySelector: (sel: string) => (sel.includes('canvas') ? canvasEl : null),
        addEventListener: (type: string, fn: (e: Record<string, unknown>) => void) => {
          (docListeners[type] ||= []).push(fn);
        },
      },
      URLSearchParams,
      Event: class MockEvent {
        constructor(public type: string) {}
      },
      MutationObserver: class MockMutationObserver {
        constructor(cb: () => void) {
          mutationCallbacks.push(cb);
        }
        observe() {}
      },
      ResizeObserver: class MockResizeObserver {
        constructor(cb: () => void) {
          roCallbacks.push(cb);
        }
        observe(target: unknown) {
          observedTargets.push(target);
        }
      },
      setTimeout,
      clearTimeout,
      requestAnimationFrame: (cb: (ts: number) => void) => {
        rafQueue.push(cb);
        return rafQueue.length;
      },
      cancelAnimationFrame: () => {},
    };

    vm.runInNewContext(scriptBody, sandbox);

    // Must register capture-phase error listener on window
    expect(errorListeners.length).toBeGreaterThanOrEqual(1);
    expect(errorListeners[0]!.capture).toBe(true);

    let roStopped = false;
    let roPrevented = false;
    errorListeners[0]!.fn({
      message: 'ResizeObserver loop completed with undelivered notifications.',
      stopImmediatePropagation: () => {
        roStopped = true;
      },
      preventDefault: () => {
        roPrevented = true;
      },
    });
    expect(roStopped).toBe(true);
    expect(roPrevented).toBe(true);

    let otherStopped = false;
    errorListeners[0]!.fn({
      message: 'TypeError: unrelated runtime error',
      stopImmediatePropagation: () => {
        otherStopped = true;
      },
      preventDefault: () => {},
    });
    expect(otherStopped).toBe(false);

    // ResizeObserver MUST observe only docEl, NEVER canvasEl (even after DOM mutations)
    for (const cb of mutationCallbacks) cb();
    expect(observedTargets).toContain(docEl);
    expect(observedTargets).not.toContain(canvasEl);

    // Flush initial rAF
    while (rafQueue.length > 0) rafQueue.shift()!(16);
    const initialW = widthWrites;
    const initialH = heightWrites;
    expect(initialW).toBe(1);
    expect(initialH).toBe(1);

    // Triggering ResizeObserver callback must NOT write style synchronously; after rAF at same size, delta check skips redundant writes
    roCallbacks[0]!();
    roCallbacks[0]!();
    expect(widthWrites).toBe(initialW);
    expect(rafQueue.length).toBe(1); // coalesced to single rAF
    rafQueue.shift()!(32);
    expect(widthWrites).toBe(initialW);
    expect(heightWrites).toBe(initialH);

    // Pinch gate: spread > 12 (PINCH_SLOP_PX) with travelled=0 engages pinch zoom (1.0 -> 1.5x)
    const mkEvt = (touches: { clientX: number; clientY: number }[]) => ({
      target: canvasEl,
      touches,
      preventDefault: () => {},
      stopImmediatePropagation: () => {},
    });
    docListeners.touchstart![0]!(
      mkEvt([
        { clientX: 400, clientY: 350 },
        { clientX: 600, clientY: 350 },
      ]),
    );
    docListeners.touchmove![0]!(
      mkEvt([
        { clientX: 350, clientY: 350 },
        { clientX: 650, clientY: 350 },
      ]),
    );
    const vncApi = windowObj.__rokbotVnc as { getState: () => { zoom: number } };
    expect(vncApi.getState().zoom).toBeCloseTo(1.5, 2);
  });

  it('auto-heals stale persisted fork rows across box_exec, getStatus, and coalesces concurrent ensureBox calls', async () => {
    const token = 'heal-token-123';
    let forkSeq = 0;
    let createForkCalls = 0;
    const forks = new Map<number, { id: number; name: string; port: number; server: http.Server }>();

    const spawnFork = async (name: string) => {
      forkSeq += 1;
      const id = forkSeq;
      let port = 0;
      const srv = http.createServer((req, res) => {
        if (req.url === '/health') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ protocol: 'rokbot-box/v1', ready: true, fork: { id, port } }));
          return;
        }
        if (req.url === '/v1/exec' && req.method === 'POST') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: `exec-${id}`,
              stdout: `recovered-fork-${id}\n`,
              stderr: '',
              stdoutBase64: false,
              stderrBase64: false,
              exitCode: 0,
              signal: null,
              timedOut: false,
              cancelled: false,
              truncated: false,
              durationMs: 1,
            }),
          );
          return;
        }
        res.writeHead(404).end();
      });
      await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
      port = (srv.address() as { port: number }).port;
      forks.set(id, { id, name, port, server: srv });
      return {
        id,
        name,
        port,
        display: `:${10 + id}`,
        vncToken: String(10 + id),
        cwd: `/home/box/forks/${id}`,
        gui: true,
        createdAtMs: Date.now(),
      };
    };

    const primary = http.createServer((req, res) => {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      if (u.pathname === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ protocol: 'rokbot-box/v1', ready: true, os: 'linux', arch: 'arm64' }));
        return;
      }
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401).end();
        return;
      }
      if (u.pathname === '/v1/forks' && req.method === 'GET') {
        const list = [...forks.values()].map((f) => ({
          id: f.id,
          name: f.name,
          port: f.port,
          display: `:${10 + f.id}`,
          vncToken: String(10 + f.id),
          cwd: `/home/box/forks/${f.id}`,
          gui: true,
          createdAtMs: Date.now(),
        }));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ forks: list }));
        return;
      }
      if (u.pathname === '/v1/forks' && req.method === 'POST') {
        createForkCalls += 1;
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { name?: string }) : {};
          void spawnFork(body.name || `fork-${forkSeq + 1}`).then((f) => {
            res.writeHead(201, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(f));
          });
        });
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => primary.listen(0, '127.0.0.1', r));
    const primaryPort = (primary.address() as { port: number }).port;
    const primaryUrl = `http://127.0.0.1:${primaryPort}`;
    cleanups.push(async () => {
      for (const f of forks.values()) {
        await new Promise<void>((r) => f.server.close(() => r()));
      }
      await new Promise<void>((r) => primary.close(() => r()));
    });

    const { host, adminUserId } = await createTestHost({
      boxExecUrl: primaryUrl,
      boxWindowUrl: primaryUrl,
      boxVncUrl: 'http://127.0.0.1:16081',
      boxToken: token,
    });
    host.db.insertAgent({
      id: 'bot-heal',
      ownerUserId: adminUserId,
      name: 'HealBot',
      title: 'HealBot',
      description: '',
      role: 'assistant',
      avatarPath: null,
      avatarVersion: 0,
      avatarShape: 'circle',
      avatarColor: '#141414',
      avatarStyle: 'orb',
      isActive: true,
      isRunning: false,
      isComposingMessage: false,
      hasUnread: false,
      unreadCount: 0,
      lastViewedAtMs: 0,
      lastActivityAtMs: 0,
      awaitingUserResponse: null,
      activeProgress: null,
      notificationsEnabled: true,
      notifyOnUpdatesEnabled: true,
      isHiddenFromSidebar: false,
      origin: 'user',
      isGroup: false,
      voice: {},
      createdAtMs: Date.now(),
      updatedAtMs: Date.now(),
    });

    // 1. Concurrent ensureBox calls coalesce into a single createFork call
    const [st1, st2] = await Promise.all([
      host.boxManager.ensureBox('bot-heal'),
      host.boxManager.ensureBox('bot-heal'),
    ]);
    expect(st1.state).toBe('running');
    expect(st2.state).toBe('running');
    expect(createForkCalls).toBe(1);

    // 2. Simulate boxd restart wiping fork 1 while boxes row still says running/fork_id=1
    const fork1 = forks.get(1)!;
    forks.delete(1);
    await new Promise<void>((r) => fork1.server.close(() => r()));

    // box_exec MUST transparently recover on transport error (EVEN with warm verifiedForks cache!)
    const execRes = await host.kernel.tools.execute('bot-heal', adminUserId, 'box_exec', { command: 'echo recovered' });
    expect(execRes.isError).toBe(false);
    expect((execRes.output as { stdout: string }).stdout).toContain('recovered-fork-2');
    expect(createForkCalls).toBe(2);

    // 3. Simulate another boxd restart wiping fork 2; getStatus() MUST self-heal when primary boxd is healthy
    const fork2 = forks.get(2)!;
    forks.delete(2);
    await new Promise<void>((r) => fork2.server.close(() => r()));

    const healedStatus = await host.boxManager.getStatus('bot-heal');
    expect(healedStatus.state).toBe('running');
    expect(healedStatus.vncUrl).toContain('/vnc/fork/vnc.html');
    expect(decodeURIComponent(healedStatus.vncUrl)).toContain('&token=13');
    expect(createForkCalls).toBe(3);
  });
});
