import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: {
    name: 'RokBot',
    getAppPath: () => process.cwd(),
    getPath: () => os.tmpdir(),
    getVersion: () => '0.3.13',
  },
  BrowserWindow: vi.fn(),
  clipboard: {},
  desktopCapturer: {},
  dialog: {},
  globalShortcut: {},
  ipcMain: { handle: vi.fn(), on: vi.fn(), removeHandler: vi.fn() },
  Menu: {},
  nativeImage: { createEmpty: () => ({ isEmpty: () => true }) },
  nativeTheme: {},
  Notification: { isSupported: () => false },
  powerMonitor: { on: vi.fn() },
  protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
  screen: {},
  session: {},
  shell: { openExternal: vi.fn() },
  systemPreferences: {},
}));

import { AttachmentStagingManager, type StagePortLike } from '../src/main/attachment-staging.js';
import { runClaudeStreamTurn } from '../src/main/coding-workbench/claude-code.js';
import { WorkbenchPtyManager } from '../src/main/coding-workbench/pty-manager.js';
import { extractTrustedWorkbenchScriptBody } from '../src/main/coding-workbench/remote-server.js';
import { buildWorkbenchUiHtml } from '../src/main/coding-workbench/workbench-ui-html.js';
import { installLocalMcpClient, uninstallLocalMcpClient } from '../src/main/mcp-installer.js';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function waitFor(predicate: () => boolean, timeoutMs = 4000, label = 'condition'): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() - start >= timeoutMs) {
        reject(new Error(`waitFor timed out: ${label}`));
        return;
      }
      setTimeout(tick, 15);
    };
    tick();
  });
}

function createFakePortPair(): {
  mainPort: StagePortLike;
  sendToMain: (data: unknown) => void;
  rendererMessages: unknown[];
  isClosed: () => boolean;
} {
  const listeners = new Map<string, Array<(evt?: unknown) => void>>();
  const rendererMessages: unknown[] = [];
  let closed = false;
  const mainPort: StagePortLike = {
    on(event, listener) {
      const list = listeners.get(event) ?? [];
      list.push(listener as (evt?: unknown) => void);
      listeners.set(event, list);
    },
    postMessage(message) {
      rendererMessages.push(message);
    },
    start() {},
    close() {
      if (closed) return;
      closed = true;
      for (const fn of listeners.get('close') ?? []) fn();
    },
  };
  return {
    mainPort,
    sendToMain: (data: unknown) => {
      for (const fn of listeners.get('message') ?? []) fn({ data });
    },
    rendererMessages,
    isClosed: () => closed,
  };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await Promise.resolve(cleanups.pop()!()).catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }).catch(() => {});
  }
});

describe('Wave 63 P1 #3: claude-code.ts waits for close so stdout NDJSON flushes completely', () => {
  it('delivers delayed stdout NDJSON chunks and trailing line without newline before onComplete fires', async () => {
    const dir = await makeTempDir('w63-claude-close-');
    const scriptPath = path.join(dir, 'delayed-flush.cjs');
    await fs.writeFile(
      scriptPath,
      [
        "const { spawn } = require('node:child_process');",
        "process.stdout.write(JSON.stringify({ session_id: 'sess-w63', type: 'assistant', message: { content: [{ type: 'text', text: 'first-' }] } }) + '\\n');",
        // Spawn a child inheriting stdout that writes final NDJSON chunk after parent exits (no trailing newline).
        'const child = spawn(process.execPath, ["-e", "setTimeout(() => { process.stdout.write(JSON.stringify({ type: \'assistant\', message: { content: [{ type: \'text\', text: \'second\' }] } })); }, 120);"], { stdio: ["ignore", 1, 2] });',
        'child.unref();',
        'process.exit(0);',
      ].join('\n'),
      'utf8',
    );

    const receivedTexts: string[] = [];
    const sessionIds: string[] = [];
    let completedStatus: string | null = null;
    let textsAtComplete: string[] = [];

    // Use a tiny wrapper shell/node shim because runClaudeStreamTurn passes prompt CLI flags
    const wrapperPath = path.join(dir, process.platform === 'win32' ? 'fake-claude.cmd' : 'fake-claude.sh');
    if (process.platform === 'win32') {
      await fs.writeFile(wrapperPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, 'utf8');
    } else {
      await fs.writeFile(wrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, { mode: 0o755 });
    }

    runClaudeStreamTurn({
      executable: wrapperPath,
      cwd: dir,
      prompt: 'hello',
      permissionMode: 'acceptEdits',
      callbacks: {
        onSessionId: (id) => sessionIds.push(id),
        onTextDelta: (txt) => receivedTexts.push(txt),
        onToolUse: () => {},
        onComplete: (status) => {
          completedStatus = status;
          textsAtComplete = [...receivedTexts];
        },
      },
    });

    await waitFor(() => completedStatus !== null, 5000, 'claude turn close');
    expect(completedStatus).toBe('completed');
    expect(sessionIds).toContain('sess-w63');
    expect(textsAtComplete).toEqual(['first-', 'second']);
  });
});

describe('Wave 63 P1 #4: WorkbenchPtyManager.dispose() escalates to SIGKILL immediately', () => {
  it('immediately kills SIGTERM-ignoring interactive shell sessions on dispose without waiting 1500ms', async () => {
    if (process.platform === 'win32') return;
    const dir = await makeTempDir('w63-pty-dispose-');
    const mgr = new WorkbenchPtyManager();
    cleanups.push(() => mgr.dispose());

    let output = '';
    const handle = mgr.attach('thr-sigkill', dir, 80, 24, {
      onData: (chunk) => {
        output += chunk.toString('utf8');
      },
      onExit: () => {},
    });

    // Trap SIGTERM inside the interactive shell and print its PID so we can verify SIGKILL kills it immediately.
    handle.write("trap '' TERM; echo CHILD_PID=$$\r");
    await waitFor(() => /CHILD_PID=\d+/.test(output), 5000, 'shell PID output');
    const match = /CHILD_PID=(\d+)/.exec(output);
    expect(match).not.toBeNull();
    const childPid = Number.parseInt(match![1]!, 10);
    expect(isPidAlive(childPid)).toBe(true);

    const startedAt = Date.now();
    mgr.dispose();
    await waitFor(() => !isPidAlive(childPid), 900, 'child SIGKILLed promptly');
    expect(Date.now() - startedAt).toBeLessThan(1200);
  });

  it('immediately kills previously-closed sessions still in their SIGTERM grace period when dispose() runs', async () => {
    if (process.platform === 'win32') return;
    const dir = await makeTempDir('w63-pty-grace-');
    const mgr = new WorkbenchPtyManager();
    cleanups.push(() => mgr.dispose());

    let output = '';
    const handle = mgr.attach('thr-grace', dir, 80, 24, {
      onData: (chunk) => {
        output += chunk.toString('utf8');
      },
      onExit: () => {},
    });

    handle.write("trap '' TERM; echo GRACE_PID=$$\r");
    await waitFor(() => /GRACE_PID=\d+/.test(output), 5000, 'grace shell PID');
    const childPid = Number.parseInt(/GRACE_PID=(\d+)/.exec(output)![1]!, 10);
    expect(isPidAlive(childPid)).toBe(true);

    // closeThread sends SIGTERM (which shell traps) and starts 1500ms grace timer.
    mgr.closeThread('thr-grace');
    expect(isPidAlive(childPid)).toBe(true);

    // dispose() must flush pendingForceKills with SIGKILL immediately instead of letting unref timer drop on quit.
    const startedAt = Date.now();
    mgr.dispose();
    await waitFor(() => !isPidAlive(childPid), 900, 'grace-period child killed on dispose');
    expect(Date.now() - startedAt).toBeLessThan(1200);
  });
});

describe('Wave 63 P1 #5 & P2 #4: Workbench UI HTML hardening', () => {
  function mountWorkbenchUiHarness() {
    const html = buildWorkbenchUiHtml({ defaultLang: 'en' });
    const scriptBody = extractTrustedWorkbenchScriptBody(html);
    expect(scriptBody).toBeTruthy();

    const elements = new Map<string, Record<string, unknown>>();
    const makeEl = (id: string) => {
      const classes = new Set<string>();
      const el: Record<string, unknown> = {
        id,
        value: '',
        textContent: '',
        innerHTML: '',
        style: {},
        clientWidth: 800,
        clientHeight: 400,
        scrollTop: 0,
        scrollHeight: 0,
        disabled: false,
        dataset: {},
        options: [{ text: '', value: 'default' }, { text: '', value: 'acceptEdits' }, { text: '', value: 'plan' }, { text: '', value: 'fullAccess' }],
        selectedIndex: 0,
        closest: () => null,
        contains: () => false,
        classList: {
          add: (...c: string[]) => c.forEach((x) => classes.add(x)),
          remove: (...c: string[]) => c.forEach((x) => classes.delete(x)),
          toggle: (c: string, force?: boolean) => {
            if (force === undefined) {
              if (classes.has(c)) classes.delete(c);
              else classes.add(c);
            } else if (force) classes.add(c);
            else classes.delete(c);
          },
          contains: (c: string) => classes.has(c),
        },
        focus: () => {},
        addEventListener: () => {},
        appendChild: () => {},
        querySelector: () => null,
        querySelectorAll: () => [],
      };
      elements.set(id, el);
      return el;
    };

    const windowListeners = new Map<string, Array<(ev: unknown) => void>>();
    const parentWindow = { tag: 'parent' };
    const createdEventSources: Array<{ url: string; closed: boolean; onmessage?: (ev: { data: string }) => void; close: () => void }> = [];
    const createdWebSockets: Array<{ url: string; readyState: number; closed: boolean; close: () => void; send: () => void; onopen?: () => void; onmessage?: (ev: { data: string }) => void; onclose?: () => void }> = [];

    class MockEventSource {
      url: string;
      closed = false;
      onmessage?: (ev: { data: string }) => void;
      constructor(url: string) {
        this.url = url;
        createdEventSources.push(this);
      }
      close() {
        this.closed = true;
      }
    }

    class MockWebSocket {
      url: string;
      readyState = 1;
      closed = false;
      onopen?: () => void;
      onmessage?: (ev: { data: string }) => void;
      onclose?: () => void;
      constructor(url: string) {
        this.url = url;
        createdWebSockets.push(this);
      }
      send() {}
      close() {
        this.closed = true;
        this.readyState = 3;
      }
    }

    const docClasses = new Set<string>();
    const sandbox: Record<string, unknown> = {
      console,
      Math,
      JSON,
      Date,
      Array,
      Object,
      String,
      Number,
      Boolean,
      RegExp,
      Set,
      Map,
      Promise,
      URL,
      URLSearchParams,
      encodeURIComponent,
      decodeURIComponent,
      parseInt,
      setTimeout,
      clearTimeout,
      requestAnimationFrame: (fn: () => void) => fn(),
      EventSource: MockEventSource,
      WebSocket: MockWebSocket,
      matchMedia: () => ({ matches: false }),
      fetch: async () => ({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            engines: [],
            customPaths: {},
            projects: [{ id: 'p1', name: 'Proj', path: '/tmp/p1' }],
            threads: [{ id: 't1', projectId: 'p1', title: 'T1', cwd: '/tmp/p1', engine: 'codex', permissionMode: 'acceptEdits', status: 'running', items: [], pendingApprovals: [], checkpoints: [], createdAt: 1, updatedAt: 1 }],
          }),
      }),
      history: { state: null, replaceState: () => {} },
      location: {
        href: 'http://127.0.0.1:18998/',
        origin: 'http://127.0.0.1:18998',
        protocol: 'http:',
        host: '127.0.0.1:18998',
        pathname: '/',
        search: '',
      },
      document: {
        documentElement: {
          dataset: {} as Record<string, string>,
          classList: {
            toggle: (c: string, force?: boolean) => {
              if (force) docClasses.add(c);
              else docClasses.delete(c);
            },
          },
        },
        getElementById: (id: string) => elements.get(id) ?? makeEl(id),
        addEventListener: () => {},
        querySelector: () => null,
        querySelectorAll: () => [],
        createElement: () => makeEl(`dyn-${elements.size}`),
      },
      window: null as unknown,
      parent: parentWindow,
    };

    const winObj: Record<string, unknown> = {
      innerWidth: 1200,
      location: sandbox.location,
      parent: parentWindow,
      addEventListener: (ev: string, fn: (e: unknown) => void) => {
        const list = windowListeners.get(ev) ?? [];
        list.push(fn);
        windowListeners.set(ev, list);
      },
    };
    sandbox.window = winObj;

    // Expose a test probe hook by running the trusted script inside vm.createContext
    vm.createContext(sandbox);
    vm.runInContext(scriptBody!, sandbox);

    return {
      sandbox,
      elements,
      windowListeners,
      parentWindow,
      createdEventSources,
      createdWebSockets,
      docClasses,
    };
  }

  it('guards window message listener with ev.source === window.parent && ev.origin === window.location.origin', async () => {
    const h = mountWorkbenchUiHarness();
    const msgListeners = h.windowListeners.get('message') ?? [];
    expect(msgListeners.length).toBeGreaterThan(0);

    const promptInput = h.elements.get('promptInput')!;

    // Wrong source (even with matching origin) must be ignored
    for (const fn of msgListeners) {
      fn({
        source: { tag: 'attacker' },
        origin: 'http://127.0.0.1:18998',
        data: { type: 'rokbot:prefill-prompt', prompt: 'evil-source' },
      });
      fn({
        source: { tag: 'attacker' },
        origin: 'http://127.0.0.1:18998',
        data: { type: 'rokbot:theme', theme: 'dark' },
      });
    }
    expect(promptInput.value).toBe('');
    expect((h.sandbox.document as { documentElement: { dataset: Record<string, string> } }).documentElement.dataset.theme).toBe('light');

    // Wrong origin (even with matching source) must be ignored
    for (const fn of msgListeners) {
      fn({
        source: h.parentWindow,
        origin: 'https://evil.example',
        data: { type: 'rokbot:prefill-prompt', prompt: 'evil-origin' },
      });
    }
    expect(promptInput.value).toBe('');

    // Matching parent source + same origin is accepted
    for (const fn of msgListeners) {
      fn({
        source: h.parentWindow,
        origin: 'http://127.0.0.1:18998',
        data: { type: 'rokbot:prefill-prompt', prompt: 'trusted-prompt' },
      });
      fn({
        source: h.parentWindow,
        origin: 'http://127.0.0.1:18998',
        data: { type: 'rokbot:theme', theme: 'dark' },
      });
    }
    expect(promptInput.value).toBe('trusted-prompt');
    expect((h.sandbox.document as { documentElement: { dataset: Record<string, string> } }).documentElement.dataset.theme).toBe('dark');
  });

  it('closes terminal WS on btnTermClose, closes ES + WS on pagehide, caps t.items at 500, and bounds ansiToHtml 24-bit RGB', async () => {
    const h = mountWorkbenchUiHarness();
    // Wait for initial refreshSnapshot() microtask to populate state.threads
    await new Promise((r) => setTimeout(r, 20));

    // Open terminal to create WebSocket
    (h.elements.get('btnTermToggle')!.onclick as () => void)();
    expect(h.createdWebSockets.length).toBe(1);
    const ws1 = h.createdWebSockets[0]!;
    expect(ws1.closed).toBe(false);

    // Clicking btnTermClose must close state.termWs
    (h.elements.get('btnTermClose')!.onclick as () => void)();
    expect(ws1.closed).toBe(true);

    // Re-open terminal, then trigger pagehide -> closes both EventSource and new WebSocket
    (h.elements.get('btnTermToggle')!.onclick as () => void)();
    expect(h.createdWebSockets.length).toBe(2);
    const ws2 = h.createdWebSockets[1]!;
    const es = h.createdEventSources[0]!;
    expect(ws2.closed).toBe(false);
    expect(es.closed).toBe(false);

    // Test ansiToHtml 24-bit RGB bounds & truncated sequence via terminal message handler
    const termScreen = h.elements.get('termScreen')!;
    ws2.onmessage!({
      data: JSON.stringify({
        type: 'data',
        data: '\x1b[38;2;999;;128mHI\x1b[0m\x1b[38;2;10;20mTRUNC\x1b[48;2;300;0;42mBG\x1b[0m',
      }),
    });
    const rendered = String(termScreen.innerHTML);
    expect(rendered).toContain('color:rgb(255,0,128);');
    expect(rendered).toContain('background:rgb(255,0,42);');
    expect(rendered).not.toContain('undefined');
    expect(rendered).not.toContain('NaN');
    expect(rendered).toContain('TRUNC');

    // Test SSE t.items 500 cap across long runs
    for (let i = 0; i < 540; i++) {
      es.onmessage!({
        data: JSON.stringify({
          type: 'item_upsert',
          threadId: 't1',
          item: { id: `it-${i}`, kind: 'assistant', text: `msg-${i}`, status: 'completed', createdAt: i },
        }),
      });
    }
    const transcriptHtml = String(h.elements.get('transcript')!.innerHTML);
    expect(transcriptHtml).toContain('msg-539');
    expect(transcriptHtml).not.toContain('msg-0<');
    expect(transcriptHtml).not.toContain('msg-39<');

    // Verify pagehide closes both EventSource and WebSocket
    for (const fn of h.windowListeners.get('pagehide') ?? []) {
      fn({});
    }
    expect(es.closed).toBe(true);
    expect(ws2.closed).toBe(true);
  });
});

describe('Wave 63 P2 #1 & P2 #2: main/index.ts auxiliary single-flight windows and handledRemoteUpdateIds cap', () => {
  it('enforces single-flight creating guards on all 5 auxiliary windows and caps handledRemoteUpdateIds at 500', async () => {
    const src = await fs.readFile(path.resolve(process.cwd(), 'src/main/index.ts'), 'utf8');

    for (const creatingVar of [
      'spotlightCreating',
      'desktopMountCreating',
      'callBarCreating',
      'cuaIndicatorCreating',
      'floatingApprovalCreating',
    ]) {
      expect(src).toContain(`let ${creatingVar}: Promise<BrowserWindow> | null = null;`);
    }

    for (const fnName of [
      'ensureSpotlightWindow',
      'ensureFloatingApprovalWindow',
      'ensureDesktopMountWindow',
      'ensureCallBarWindow',
      'ensureCuaIndicatorWindow',
    ]) {
      const idx = src.indexOf(`const ${fnName} = async (): Promise<BrowserWindow> =>`);
      expect(idx).toBeGreaterThan(0);
      const block = src.slice(idx, idx + 450);
      expect(block).toContain('ensureSingleFlightWindow');
    }

    expect(src).toContain('const MAX_HANDLED_REMOTE_UPDATE_IDS = 500;');
    expect(src).toContain('while (handledRemoteUpdateIds.size >= MAX_HANDLED_REMOTE_UPDATE_IDS)');
  });
});

describe('Wave 63 P2 #3: mcp-installer atomicWriteFile wx flag & .bak credential hygiene', () => {
  it('uses flag: wx in atomicWriteFile, redacts bearer tokens in .bak on overwrite, and removes .bak on uninstall', async () => {
    const src = await fs.readFile(path.resolve(process.cwd(), 'src/main/mcp-installer.ts'), 'utf8');
    expect(src).toContain("flag: 'wx'");
    expect(src).toContain('fs.unlinkSync(tmp)');

    const home = await makeTempDir('w63-mcp-hygiene-');
    const claudeCfg = path.join(home, '.claude.json');
    const claudeBak = `${claudeCfg}.bak`;

    // 1. Install with initial secret token
    installLocalMcpClient({
      toolId: 'claude-code',
      mcpUrl: 'https://127.0.0.1:8000/mcp',
      token: 'secret-token-alpha-111',
      homeDir: home,
    });
    expect(await fs.readFile(claudeCfg, 'utf8')).toContain('secret-token-alpha-111');

    // 2. Re-install with rotated secret token -> .bak is written with 0o600 and old bearer token is redacted
    installLocalMcpClient({
      toolId: 'claude-code',
      mcpUrl: 'https://127.0.0.1:8000/mcp',
      token: 'secret-token-beta-222',
      homeDir: home,
    });
    expect(fsSync.existsSync(claudeBak)).toBe(true);
    if (process.platform !== 'win32') {
      expect((await fs.stat(claudeBak)).mode & 0o777).toBe(0o600);
    }
    const bakContent = await fs.readFile(claudeBak, 'utf8');
    expect(bakContent).not.toContain('secret-token-alpha-111');
    expect(bakContent).toContain('[REDACTED]');

    // 3. Uninstall removes rokbot entry AND deletes .bak so no stale token/backup remains
    const uninst = uninstallLocalMcpClient('claude-code', home);
    expect(uninst.removed).toBe(true);
    expect(fsSync.existsSync(claudeBak)).toBe(false);
    expect(await fs.readFile(claudeCfg, 'utf8')).not.toContain('secret-token-beta-222');

    // 4. Same check for Codex TOML config (.codex/config.toml + .bak)
    const codexCfg = path.join(home, '.codex', 'config.toml');
    const codexBak = `${codexCfg}.bak`;
    installLocalMcpClient({
      toolId: 'codex',
      mcpUrl: 'https://127.0.0.1:8000/mcp',
      token: 'codex-secret-111',
      mode: 'stdio',
      homeDir: home,
    });
    installLocalMcpClient({
      toolId: 'codex',
      mcpUrl: 'https://127.0.0.1:8000/mcp',
      token: 'codex-secret-222',
      mode: 'http',
      homeDir: home,
    });
    expect(await fs.readFile(codexBak, 'utf8')).not.toContain('codex-secret-111');
    expect(uninstallLocalMcpClient('codex', home).removed).toBe(true);
    expect(fsSync.existsSync(codexBak)).toBe(false);
  });
});

describe('Wave 63 P2 #5: AttachmentStagingManager.readSlice returns isolated Uint8Array', () => {
  it('never exposes Node pooled Buffer.poolSize backing ArrayBuffer from readSlice', async () => {
    const dir = await makeTempDir('w63-stage-slice-');
    const mgr = new AttachmentStagingManager({ baseDir: dir });
    cleanups.push(() => mgr.dispose());

    const payload = crypto.randomBytes(32);
    const pair = createFakePortPair();
    mgr.openPort(pair.mainPort, { filename: 'tiny.bin', mimeType: 'application/octet-stream' });
    pair.sendToMain({ op: 'chunk', seq: 1, bytes: payload });
    pair.sendToMain({ op: 'finish' });
    await waitFor(() => pair.isClosed(), 2000, 'tiny stage finish');

    const done = pair.rendererMessages.find((m) => (m as { op?: string }).op === 'done') as { stageId: string };
    const slice = mgr.readSlice(done.stageId, 4, 12);
    expect(Buffer.from(slice)).toEqual(payload.subarray(4, 16));
    expect(slice.byteLength).toBe(12);
    expect(slice.byteOffset).toBe(0);
    // Dedicated ArrayBuffer matching exact read length (never an 8192-byte Buffer slab)
    expect(slice.buffer.byteLength).toBe(12);
  });
});
