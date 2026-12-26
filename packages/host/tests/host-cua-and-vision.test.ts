import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  HOST_LOCAL_COMPUTER_ID,
  HostCuaExecutor,
} from '../src/box/host-cua-driver.js';
import { HostLocalBoxClient } from '../src/box/host-local-box.js';
import {
  assertSafeHotkey,
  buildLinuxWaylandCommand,
  buildLinuxXdotoolCommand,
  buildMacCgEventScript,
  buildWindowsSendInputScript,
  createHostOsDriver,
  detectHostGuiCapabilities,
  type HostExecRunner,
  type HostOsDriver,
} from '../src/box/host-os-drivers.js';
import { CUA_DRIVER_TOOLS } from '../src/connectors/catalog.js';
import { TOOL_SCREENSHOT_OBSERVATION_PREFIX } from '../src/kernel/engine/image-context.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { makeDemoPng } from '../src/util/png.js';

function createMockOsDriver(overrides: Partial<HostOsDriver> = {}): {
  driver: HostOsDriver;
  calls: Array<{ method: string; args: unknown[] }>;
} {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const samplePng = makeDemoPng(320, 180);
  let clipboard = 'initial';
  const driver: HostOsDriver = {
    platform: 'darwin',
    getCapabilities: (guiEnabled = true) => ({
      available: guiEnabled,
      backend: guiEnabled ? 'macos' : 'disabled',
      display: ':0',
      inputEngine: guiEnabled ? 'macos-cgevent' : 'none',
    }),
    getDisplays: async () => [
      {
        id: 'display-1',
        name: 'Built-in Retina',
        x: 0,
        y: 0,
        width: 1440,
        height: 900,
        scaleFactor: 2,
        isPrimary: true,
      },
    ],
    getPermissions: async () => ({
      accessibility: 'granted',
      screenRecording: 'granted',
      platform: 'darwin',
      canPrompt: true,
    }),
    screenshot: async (opts) => {
      calls.push({ method: 'screenshot', args: [opts] });
      return {
        bytes: samplePng,
        contentType: opts?.format === 'jpeg' ? 'image/jpeg' : 'image/png',
        width: 320,
        height: 180,
        logicalWidth: 1440,
        logicalHeight: 900,
        scaleFactor: 2,
        displayId: 'display-1',
      };
    },
    listWindows: async () => [
      { id: 'Finder', appName: 'Finder', title: 'Desktop', x: 0, y: 0, width: 800, height: 600, focused: true },
    ],
    getActiveWindow: async () => ({
      id: 'Finder',
      appName: 'Finder',
      title: 'Desktop',
      x: 0,
      y: 0,
      width: 800,
      height: 600,
      focused: true,
    }),
    focusWindow: async (opts) => {
      calls.push({ method: 'focusWindow', args: [opts] });
      return true;
    },
    launchApp: async (opts) => {
      calls.push({ method: 'launchApp', args: [opts] });
      return { launched: true, appName: opts.appName || opts.path || '' };
    },
    getUiTree: async (opts) => {
      calls.push({ method: 'getUiTree', args: [opts] });
      return { appName: 'Finder', windowTitle: 'Desktop', nodes: [{ role: 'AXButton', title: 'OK', x: 10, y: 20, width: 60, height: 24 }] };
    },
    executeInput: async (action, opts) => {
      calls.push({ method: 'executeInput', args: [action, opts] });
      return { method: 'macos-cgevent' };
    },
    openUrl: async (url) => {
      calls.push({ method: 'openUrl', args: [url] });
      return { ok: true, url };
    },
    clipboardGet: async () => ({ text: clipboard }),
    clipboardSet: async (text) => {
      clipboard = text;
      calls.push({ method: 'clipboardSet', args: [text] });
      return { ok: true };
    },
    ...overrides,
  };
  return { driver, calls };
}

describe('Cross-platform Host OS Drivers (macOS / Windows / Linux X11 & Wayland)', () => {
  it('detects macOS without cliclick, Windows PowerShell, Linux X11, Linux Wayland, and headless', () => {
    const mac = detectHostGuiCapabilities(true, {
      platform: 'darwin',
      env: {},
      commandExists: (cmd) => cmd === 'screencapture' || cmd === 'osascript' || cmd === 'sips' || cmd === 'open',
    });
    expect(mac.available).toBe(true);
    expect(mac.backend).toBe('macos');
    expect(mac.inputEngine).toBe('macos-cgevent');
    expect(mac.hasCliclick).toBe(false);

    const win = detectHostGuiCapabilities(true, {
      platform: 'win32',
      env: {},
      commandExists: (cmd) => cmd === 'powershell',
    });
    expect(win.available).toBe(true);
    expect(win.backend).toBe('windows');
    expect(win.inputEngine).toBe('win32-sendinput');
    expect(win.powershellBin).toBe('powershell');

    const x11 = detectHostGuiCapabilities(true, {
      platform: 'linux',
      env: { DISPLAY: ':0' },
      commandExists: (cmd) => ['xdotool', 'import', 'wmctrl', 'xclip'].includes(cmd),
    });
    expect(x11.available).toBe(true);
    expect(x11.backend).toBe('x11');
    expect(x11.inputEngine).toBe('x11-xdotool');

    const wayland = detectHostGuiCapabilities(true, {
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0' },
      commandExists: (cmd) => ['grim', 'ydotool', 'wtype', 'wl-copy', 'wl-paste'].includes(cmd),
    });
    expect(wayland.available).toBe(true);
    expect(wayland.backend).toBe('wayland');
    expect(wayland.inputEngine).toBe('wayland-ydotool');
    expect(wayland.hasWlClipboard).toBe(true);

    const headless = detectHostGuiCapabilities(true, {
      platform: 'linux',
      env: {},
      commandExists: () => true,
    });
    expect(headless.available).toBe(false);
    expect(headless.backend).toBe('headless');

    const disabled = detectHostGuiCapabilities(false, {
      platform: 'darwin',
      env: {},
      commandExists: () => true,
    });
    expect(disabled.available).toBe(false);
    expect(disabled.backend).toBe('disabled');
  });

  it('builds safe native scripts for macOS CGEventPost, Windows DPI-aware SendInput, Linux X11 & Wayland', () => {
    const macMove = buildMacCgEventScript({ type: 'mouseMove', x: 100, y: 200 });
    expect(macMove).toContain('CGEventCreateMouseEvent');
    expect(macMove).toContain('CGPointMake(100, 200)');

    const macClick = buildMacCgEventScript({ type: 'mouseClick', x: 50, y: 60, button: 'right', clickCount: 2 });
    expect(macClick).toContain('kCGEventRightMouseDown');
    expect(macClick).toContain('i <= 2');

    const macDrag = buildMacCgEventScript({ type: 'mouseDrag', fromX: 1, fromY: 2, toX: 100, toY: 200, button: 'left', durationMs: 200 });
    expect(macDrag).toContain('kCGEventLeftMouseDragged');

    const macScroll = buildMacCgEventScript({ type: 'mouseScroll', x: 10, y: 20, deltaX: 5, deltaY: -120 });
    expect(macScroll).toContain('CGEventCreateScrollWheelEvent');

    const macType = buildMacCgEventScript({ type: 'typeText', text: '你好\nRokBot', delayMs: 5 });
    expect(macType).toContain('CGEventKeyboardSetUnicodeString');
    expect(macType).toContain(Buffer.from('你好\nRokBot', 'utf8').toString('base64'));

    const macHotkey = buildMacCgEventScript({ type: 'hotkey', keys: ['cmd', 'shift', 's'] });
    expect(macHotkey).toContain('kCGEventFlagMaskCommand');
    expect(macHotkey).toContain('kCGEventFlagMaskShift');

    const winType = buildWindowsSendInputScript({ type: 'typeText', text: '测试\tOK', delayMs: 0 });
    expect(winType).toContain('SetProcessDPIAware()');
    expect(winType).toContain('VK_RETURN');
    expect(winType).toContain('VK_TAB');
    expect(winType).toContain(Buffer.from('测试\tOK', 'utf8').toString('base64'));

    const x11Scroll = buildLinuxXdotoolCommand({ type: 'mouseScroll', x: 10, y: 20, deltaX: 0, deltaY: -120 });
    expect(x11Scroll.args).toEqual(['mousemove', '10', '20', 'click', '--repeat', '3', '4']);

    const x11Hotkey = buildLinuxXdotoolCommand({ type: 'hotkey', keys: ['cmd', 'shift', 'c'] });
    expect(x11Hotkey.args).toEqual(['key', '--clearmodifiers', 'Super_L+shift+c']);

    const wlClick = buildLinuxWaylandCommand(
      { type: 'mouseClick', x: 40, y: 80, button: 'left', clickCount: 2 },
      { hasYdotool: true, hasWtype: true },
    );
    expect(wlClick).toHaveLength(3);
    expect(wlClick[0]?.file).toBe('ydotool');
    expect(wlClick[1]?.args).toEqual(['click', '0xC0']);

    const wlType = buildLinuxWaylandCommand(
      { type: 'typeText', text: 'hello', delayMs: 0 },
      { hasYdotool: true, hasWtype: true },
    );
    expect(wlType[0]?.file).toBe('wtype');

    // Safety guards
    expect(() => buildMacCgEventScript({ type: 'mouseMove', x: 99_999, y: 0 })).toThrow(/bounds/i);
    expect(() => assertSafeHotkey(['cmd', 'q'])).toThrow(/dangerous hotkey/i);
    expect(() => assertSafeHotkey(['alt', 'f4'])).toThrow(/dangerous hotkey/i);
    expect(() => assertSafeHotkey(['ctrl', 'alt', 'del'])).toThrow(/dangerous hotkey/i);
    expect(() => assertSafeHotkey(['cmd', 'q'], true)).not.toThrow();
  });

  it('aligns macOS Retina 2x screenshots to logical coordinates via sips and handles Linux X11 Unicode via clipboard paste', async () => {
    const retinaPng = makeDemoPng(2880, 1800);
    const logicalPng = makeDemoPng(1440, 900);
    let readCount = 0;
    const macCalls: Array<{ file: string; args: string[] }> = [];
    const macRunner: HostExecRunner = async (file, args) => {
      macCalls.push({ file, args });
      if (file === 'osascript' && args.join(' ').includes('NSScreen')) {
        return {
          stdout: JSON.stringify([
            { id: 'display-1', name: 'Built-in', x: 0, y: 0, width: 1440, height: 900, scaleFactor: 2, isPrimary: true },
          ]),
          stderr: '',
        };
      }
      return { stdout: '', stderr: '' };
    };
    const macDriver = createHostOsDriver({
      platform: 'darwin',
      env: {},
      runner: macRunner,
      commandExists: (cmd) => ['screencapture', 'osascript', 'sips', 'open'].includes(cmd),
      readFile: () => (readCount++ === 0 ? retinaPng : logicalPng),
      rmFile: () => {},
    });
    const shot = await macDriver.screenshot({ format: 'jpeg', quality: 82, scale: 1 });
    expect(shot.width).toBe(1440);
    expect(shot.height).toBe(900);
    expect(shot.logicalWidth).toBe(1440);
    expect(shot.logicalHeight).toBe(900);
    expect(shot.scaleFactor).toBe(2);
    expect(macCalls.some((c) => c.file === 'screencapture' && c.args.includes('-R'))).toBe(true);
    expect(macCalls.some((c) => c.file === 'sips' && c.args.includes('-z') && c.args.includes('900') && c.args.includes('1440'))).toBe(true);

    // Linux X11 Unicode typeText clipboard round-trip
    const x11Calls: Array<{ file: string; args: string[]; input?: string }> = [];
    let clip = 'prev-clipboard';
    const x11Driver = createHostOsDriver({
      platform: 'linux',
      env: { DISPLAY: ':0' },
      clipboardPasteRestoreDelayMs: 0,
      commandExists: (cmd) => ['xdotool', 'import', 'xclip', 'wmctrl', 'xdg-open'].includes(cmd),
      runner: async (file, args, opts) => {
        x11Calls.push({ file, args, input: opts?.input });
        if (file === 'xclip' && args.includes('-o')) return { stdout: clip, stderr: '' };
        if (file === 'xclip' && args.includes('-i')) clip = opts?.input ?? '';
        return { stdout: '', stderr: '' };
      },
    });
    const typeRes = await x11Driver.executeInput({ type: 'typeText', text: '中文输入测试', delayMs: 0 });
    expect(typeRes.method).toBe('clipboard-paste');
    expect(clip).toBe('prev-clipboard');
    expect(x11Calls.some((c) => c.file === 'xdotool' && c.args.includes('ctrl+v'))).toBe(true);
  });
});

describe('Vision feedback decoupling, Subagent vision, HostCuaExecutor & Host Mode CUA routing', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setupHostWithMockLlm(opts: {
    boxMode?: 'host' | 'remote' | 'local' | 'none';
    hostBoxGuiEnabled?: boolean;
    llmHandler: (url: string, body: Record<string, unknown>, step: number) => Array<{ type: 'text'; delta: string } | { type: 'tool'; id: string; name: string; args: Record<string, unknown> }>;
  }) {
    const capturedRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
    let stepCounter = 0;

    const llmServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const url = req.url || '';
      capturedRequests.push({ url, body });
      const items = opts.llmHandler(url, body, stepCounter++);

      if (url === '/openai/chat/completions') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        let hasTool = false;
        let toolIdx = 0;
        for (const item of items) {
          if (item.type === 'text') {
            res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: item.delta } }] })}\n\n`);
          } else {
            hasTool = true;
            res.write(
              `data: ${JSON.stringify({
                choices: [
                  {
                    index: 0,
                    delta: {
                      tool_calls: [
                        {
                          index: toolIdx++,
                          id: item.id,
                          type: 'function',
                          function: { name: item.name, arguments: JSON.stringify(item.args) },
                        },
                      ],
                    },
                  },
                ],
              })}\n\n`,
            );
          }
        }
        res.write(
          `data: ${JSON.stringify({
            choices: [{ index: 0, delta: {}, finish_reason: hasTool ? 'tool_calls' : 'stop' }],
            usage: { prompt_tokens: 100, completion_tokens: 10 },
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      if (url === '/responses/responses') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        for (const item of items) {
          if (item.type === 'text') {
            res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: item.delta })}\n\n`);
          } else {
            res.write(
              `event: response.output_item.done\ndata: ${JSON.stringify({
                type: 'response.output_item.done',
                item: { type: 'function_call', call_id: item.id, name: item.name, arguments: JSON.stringify(item.args) },
              })}\n\n`,
            );
          }
        }
        res.write('event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":100,"output_tokens":10}}}\n\n');
        res.end();
        return;
      }

      if (url === '/anthropic/messages') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":100,"output_tokens":1}}}\n\n');
        let idx = 0;
        let hasTool = false;
        for (const item of items) {
          if (item.type === 'text') {
            res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: idx, content_block: { type: 'text', text: '' } })}\n\n`);
            res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: idx, delta: { type: 'text_delta', text: item.delta } })}\n\n`);
            res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: idx })}\n\n`);
          } else {
            hasTool = true;
            res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: idx, content_block: { type: 'tool_use', id: item.id, name: item.name, input: {} } })}\n\n`);
            res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: idx, delta: { type: 'input_json_delta', partial_json: JSON.stringify(item.args) } })}\n\n`);
            res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: idx })}\n\n`);
          }
          idx++;
        }
        res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: hasTool ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 10 } })}\n\n`);
        res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
        res.end();
        return;
      }

      res.writeHead(404).end();
    });

    await new Promise<void>((r) => llmServer.listen(0, '127.0.0.1', r));
    const llmPort = (llmServer.address() as { port: number }).port;
    cleanups.push(() => new Promise<void>((r) => llmServer.close(() => r())));

    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-vision-'));
    const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-vision-ws-'));
    const server: HostServer = createHostServer({
      dataDir,
      port: 0,
      forceDemoLlm: false,
      boxMode: opts.boxMode ?? 'host',
      hostBoxWorkspaceDir: wsDir,
      hostBoxGuiEnabled: opts.hostBoxGuiEnabled ?? true,
    });
    server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);
    const admin = server.db.getUserByUsername('admin')!;
    const paired = server.auth.pair(
      { deviceName: 'AdminDesk', platform: 'desktop', clientDeviceId: 'vis-admin', password: 'password123' },
      server.url,
    );

    const setFormat = (format: 'openai' | 'openai-responses' | 'anthropic') => {
      const baseUrls = {
        openai: `http://127.0.0.1:${llmPort}/openai`,
        'openai-responses': `http://127.0.0.1:${llmPort}/responses`,
        anthropic: `http://127.0.0.1:${llmPort}/anthropic`,
      };
      server.router.updateConfig(
        {
          version: 1,
          providers: [{ id: 'p-vis', name: 'MockVis', apiFormat: format, baseUrl: baseUrls[format], apiKey: 'sk-test' }],
          profiles: [{ id: 'prof-vis', name: 'VisProf', providerId: 'p-vis', model: 'vis-model' }],
          defaultRoute: { profileId: 'prof-vis', effort: 'default', fallbacks: [] },
          botRoutes: {},
          scenarioRoutes: {},
        },
        false,
      );
    };
    setFormat('openai');

    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
    });

    return {
      server,
      admin,
      token: paired.token,
      wsDir,
      capturedRequests,
      resetStep: () => {
        stepCounter = 0;
        capturedRequests.length = 0;
      },
      setFormat,
    };
  }

  it('forwards box_screenshot(shareToChat=false) into LLM visual context across OpenAI Chat, Responses, and Anthropic without posting a chat image bubble', async () => {
    const ctx = await setupHostWithMockLlm({
      llmHandler: (_url, _body, step) => {
        if (step === 0) return [{ type: 'tool', id: 'tc-shot-1', name: 'box_screenshot', args: { format: 'png' } }];
        return [{ type: 'text', delta: 'I saw the screenshot directly.' }];
      },
    });
    const mock = createMockOsDriver();
    const mockClient = new HostLocalBoxClient({
      agentId: 'main',
      workspaceRoot: ctx.wsDir,
      agentHomeDir: path.join(ctx.wsDir, 'home'),
      allowedRoots: [],
      fullFs: false,
      guiEnabled: true,
      vncAvailable: false,
      blockedPaths: [],
      hostDataDir: ctx.server.db.dataDir,
      osDriver: mock.driver,
    });
    // Replace main's cached hostClient with mock OS driver so no real OS capture runs
    (ctx.server.boxManager as unknown as { hostClients: Map<string, HostLocalBoxClient> }).hostClients.set('main', mockClient);
    ctx.server.db.setHostSettings(ctx.admin.id, 'admin', { localToolPermission: 'always', autoReviewMode: 'off' });

    for (const fmt of ['openai', 'openai-responses', 'anthropic'] as const) {
      ctx.setFormat(fmt);
      ctx.resetStep();
      ctx.server.kernel.sendPrompt({ agentId: 'main', userId: ctx.admin.id, clientNonce: `n-${fmt}`, prompt: 'Look at screen' });
      await ctx.server.kernel.drainAgent('main');

      expect(ctx.capturedRequests.length).toBeGreaterThanOrEqual(2);
      const secondReq = ctx.capturedRequests[1]!.body;
      const serialized = JSON.stringify(secondReq);
      expect(serialized).toContain(TOOL_SCREENSHOT_OBSERVATION_PREFIX);
      if (fmt === 'openai') {
        expect(serialized).toContain('"type":"image_url"');
      } else if (fmt === 'openai-responses') {
        expect(serialized).toContain('"type":"input_image"');
      } else {
        expect(serialized).toContain('"type":"image"');
      }
    }

    // No image chat bubbles should have been posted since shareToChat defaulted to false
    const tail = ctx.server.db.getTranscriptTail('main', undefined, 100).entries;
    const imageBubbles = tail.filter(
      (e) => e.kind === 'send-message' && (e as { message?: { type?: string } }).message?.type === 'image',
    );
    expect(imageBubbles).toHaveLength(0);
  });

  it('deduplicates vision frames when box_screenshot has shareToChat=true, and injects vision for cua_batch, box_read_file(PNG), and computerUse subagent', async () => {
    const ctx = await setupHostWithMockLlm({
      llmHandler: (_url, _body, step) => {
        if (step === 0) return [{ type: 'tool', id: 'tc-sub-1', name: 'box_screenshot', args: {} }];
        return [{ type: 'text', delta: 'Subagent saw screenshot.' }];
      },
    });
    const mock = createMockOsDriver();
    const mockClient = new HostLocalBoxClient({
      agentId: 'main',
      workspaceRoot: ctx.wsDir,
      agentHomeDir: path.join(ctx.wsDir, 'home'),
      allowedRoots: [],
      fullFs: false,
      guiEnabled: true,
      vncAvailable: false,
      blockedPaths: [],
      hostDataDir: ctx.server.db.dataDir,
      osDriver: mock.driver,
    });
    (ctx.server.boxManager as unknown as { hostClients: Map<string, HostLocalBoxClient> }).hostClients.set('main', mockClient);
    ctx.server.db.setHostSettings(ctx.admin.id, 'admin', { localToolPermission: 'always', autoReviewMode: 'off' });

    // 1. box_screenshot with shareToChat=true returns both imageAttachment and visionAttachments
    const shotTrue = await ctx.server.kernel.tools.execute('main', ctx.admin.id, 'box_screenshot', { shareToChat: true });
    expect(shotTrue.imageAttachment).toBeTruthy();
    expect(shotTrue.visionAttachments).toHaveLength(1);
    expect((shotTrue.output as { attachedToVision: boolean }).attachedToVision).toBe(true);

    // 2. box_read_file on real PNG attaches visionAttachments; on text returns UTF-8 text
    const pngPath = path.join(ctx.wsDir, 'pic.png');
    const txtPath = path.join(ctx.wsDir, 'hello.txt');
    fs.writeFileSync(pngPath, makeDemoPng(64, 48));
    fs.writeFileSync(txtPath, 'hello plain text');
    const pngRead = await ctx.server.kernel.tools.execute('main', ctx.admin.id, 'box_read_file', { path: '/workspace/pic.png' });
    expect(pngRead.visionAttachments).toHaveLength(1);
    expect((pngRead.output as { width: number; height: number; attachedToVision: boolean })).toMatchObject({
      width: 64,
      height: 48,
      attachedToVision: true,
    });
    const txtRead = await ctx.server.kernel.tools.execute('main', ctx.admin.id, 'box_read_file', { path: '/workspace/hello.txt' });
    expect(txtRead.visionAttachments).toBeUndefined();
    expect((txtRead.output as { content: string }).content).toBe('hello plain text');

    // 3. computerUse subagent receives multimodal vision observation
    ctx.resetStep();
    const subRes = await ctx.server.kernel.runSubagent({
      parentAgentId: 'main',
      conversationAgentId: 'main',
      userId: ctx.admin.id,
      prompt: 'Inspect the desktop screenshot',
      subagentType: 'computerUse',
      maxSteps: 4,
    });
    expect(subRes.ok).toBe(true);
    expect(ctx.capturedRequests.length).toBeGreaterThanOrEqual(2);
    const subReq2 = JSON.stringify(ctx.capturedRequests[1]!.body);
    expect(subReq2).toContain(TOOL_SCREENSHOT_OBSERVATION_PREFIX);
    expect(subReq2).toContain('"type":"image_url"');
  });

  it('wires HostCuaExecutor into CuaRelay as host-local, supports cua_batch & box_gui_action, enforces admin-only access, and updates Host prompt', async () => {
    const ctx = await setupHostWithMockLlm({
      llmHandler: () => [{ type: 'text', delta: 'ok' }],
    });
    const mock = createMockOsDriver();
    const mockExecutor = new HostCuaExecutor({
      osDriver: mock.driver,
      execFn: async () => ({
        id: 'x1',
        stdout: 'host-ok\n',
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
    });
    ctx.server.cuaRelay.setHostCuaProvider({
      isAvailable: () => ctx.server.boxManager.getMode() === 'host' && ctx.server.boxManager.getConfig().hostGuiEnabled,
      getComputerDescriptor: () => ({
        id: HOST_LOCAL_COMPUTER_ID,
        label: 'Test Mac Mini (Host)',
        hostname: 'macmini.local',
        platform: 'darwin',
        arch: 'arm64',
        connected: true,
        online: true,
        cuaEnabled: true,
        cuaReady: true,
        capabilities: ['cua', 'screen', 'input', 'accessibility', 'host-local'],
        displays: [],
        permissions: { accessibility: 'granted', screenRecording: 'granted', platform: 'darwin', canPrompt: true },
        tools: CUA_DRIVER_TOOLS,
        appVersion: null,
        updateChannel: null,
        updateState: 'idle',
        updateProgress: 0,
        latestVersion: null,
        updateError: null,
        updateUpdatedAtMs: null,
        lastSeenAtMs: Date.now(),
      }),
      execute: (action, args, timeoutMs) => mockExecutor.execute(action, args, timeoutMs),
    });

    const mockClient = new HostLocalBoxClient({
      agentId: 'main',
      workspaceRoot: ctx.wsDir,
      agentHomeDir: path.join(ctx.wsDir, 'home'),
      allowedRoots: [],
      fullFs: false,
      guiEnabled: true,
      vncAvailable: false,
      blockedPaths: [],
      hostDataDir: ctx.server.db.dataDir,
      osDriver: mock.driver,
    });
    (ctx.server.boxManager as unknown as { hostClients: Map<string, HostLocalBoxClient> }).hostClients.set('main', mockClient);
    ctx.server.db.setHostSettings(ctx.admin.id, 'admin', { localToolPermission: 'always', autoReviewMode: 'off' });

    // Implicit CUA call routes automatically to host-local when no external desktop is registered
    const shotRes = await ctx.server.kernel.tools.execute('main', ctx.admin.id, 'plg_cua_driver_cua_screenshot', {
      shareToChat: false,
    });
    expect(shotRes.isError).toBe(false);
    expect(shotRes.imageAttachment).toBeUndefined();
    expect(shotRes.visionAttachments).toHaveLength(1);

    // cua_batch runs steps, checks expectChange, and always attaches final screenshot to visionAttachments
    const batchRes = await ctx.server.kernel.tools.execute('main', ctx.admin.id, 'plg_cua_driver_cua_batch', {
      steps: [
        { tool: 'cua_click', args: { x: 100, y: 120 }, expectChange: true, delayMs: 0 },
        { tool: 'cua_type_text', args: { text: '你好' } },
      ],
    });
    expect(batchRes.imageAttachment).toBeUndefined();
    expect(batchRes.visionAttachments).toHaveLength(1);
    expect((batchRes.output as { stoppedReason: string }).stoppedReason).toBe('no_visible_change');

    // box_gui_action extended actions work via HostLocalBoxClient
    for (const [args, expectKey] of [
      [{ action: 'drag', fromX: 1, fromY: 2, toX: 30, toY: 40 }, 'ok'],
      [{ action: 'scroll', x: 10, y: 20, dx: 0, dy: -80 }, 'ok'],
      [{ action: 'hotkey', keys: ['cmd', 'c'] }, 'ok'],
      [{ action: 'active_window' }, 'window'],
      [{ action: 'ui_tree', maxDepth: 2, maxNodes: 20 }, 'nodes'],
      [{ action: 'launch_app', appName: 'Finder' }, 'launched'],
      [{ action: 'clipboard_write', text: 'hello' }, 'ok'],
      [{ action: 'clipboard_read' }, 'text'],
      [{ action: 'open_url', url: 'https://example.com' }, 'url'],
    ] as Array<[Record<string, unknown>, string]>) {
      const r = await ctx.server.kernel.tools.execute('main', ctx.admin.id, 'box_gui_action', args);
      expect(r.isError, JSON.stringify(args)).toBeFalsy();
      expect((r.output as Record<string, unknown>)[expectKey], JSON.stringify(args)).toBeDefined();
    }

    // Routes expose host-local to admin and block non-admin members with 403
    const compRes = await fetch(`${ctx.server.url}/local/computers`, {
      headers: { Authorization: `Bearer ${ctx.token}` },
    });
    const compJson = (await compRes.json()) as { computers: Array<{ id: string; cuaEnabled: boolean; cuaReady: boolean }> };
    expect(compJson.computers.find((c) => c.id === HOST_LOCAL_COMPUTER_ID)).toMatchObject({
      cuaEnabled: true,
      cuaReady: true,
    });

    const cuaHttp = await fetch(`${ctx.server.url}/local/computers/${HOST_LOCAL_COMPUTER_ID}/cua`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ctx.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'displays' }),
    });
    expect(cuaHttp.status).toBe(200);
    const cuaJson = (await cuaHttp.json()) as { ok: boolean; displays: Array<{ id: string }> };
    expect(cuaJson.ok).toBe(true);
    expect(cuaJson.displays[0]?.id).toBe('display-1');

    const plugHttp = await fetch(`${ctx.server.url}/local/plugins/${HOST_LOCAL_COMPUTER_ID}/cua-driver/command`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ctx.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: 'local_exec', args: { command: 'echo ok' } }),
    });
    expect(plugHttp.status).toBe(200);
    const plugJson = (await plugHttp.json()) as { ok: boolean; data: { result: { data: { stdout: string } } } };
    expect(plugJson.ok).toBe(true);
    expect(plugJson.data.result.data.stdout).toBe('host-ok\n');

    // Member cannot see or invoke host-local CUA
    ctx.server.auth.createUser({ username: 'bob', displayName: 'Bob', password: 'password123', role: 'member' });
    const memberPaired = ctx.server.auth.pair(
      { deviceName: 'BobDesk', platform: 'desktop', clientDeviceId: 'vis-bob', username: 'bob', password: 'password123' },
      ctx.server.url,
    );
    const bobList = await fetch(`${ctx.server.url}/local/computers`, {
      headers: { Authorization: `Bearer ${memberPaired.token}` },
    });
    const bobListJson = (await bobList.json()) as { computers: Array<{ id: string }> };
    expect(bobListJson.computers.some((c) => c.id === HOST_LOCAL_COMPUTER_ID)).toBe(false);

    const bobCua = await fetch(`${ctx.server.url}/local/computers/${HOST_LOCAL_COMPUTER_ID}/cua`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberPaired.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'displays' }),
    });
    expect(bobCua.status).toBe(403);

    const bobPlug = await fetch(`${ctx.server.url}/local/plugins/${HOST_LOCAL_COMPUTER_ID}/cua-driver/command`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberPaired.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: 'cua_displays' }),
    });
    expect(bobPlug.status).toBe(403);

    // Host mode prompt with GUI instructs direct vision & no ad-hoc OCR
    const mainAgent = ctx.server.db.getAgentRecord('main')!;
    const assembled = ctx.server.kernel.prompts.assemble({
      role: 'parent',
      speaker: mainAgent,
      conversation: mainAgent,
      userId: ctx.admin.id,
      boxMode: 'host',
      boxAvailable: true,
      boxGuiAvailable: true,
      boxWorkspaceRoot: ctx.wsDir,
    });
    expect(assembled.prompt).toContain('VNRecognizeTextRequest');
    expect(assembled.prompt).toContain('host-local');
    expect(assembled.prompt).toContain('automatically attached to your multimodal visual context');
  });
});
