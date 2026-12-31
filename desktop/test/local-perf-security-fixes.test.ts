import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runClaudeStreamTurn } from '../src/main/coding-workbench/claude-code.js';
import { buildWorkbenchUiHtml } from '../src/main/coding-workbench/workbench-ui-html.js';
import { openPathInApp } from '../src/main/coding-workbench/workspace.js';
import { CredentialStore, type SafeCipher } from '../src/main/credential-store.js';
import { HostBridge } from '../src/main/host-bridge.js';
import { compileSafeGrepRegex, MAX_GREP_PATTERN_LENGTH } from '../src/main/legacy-host-computer.js';
import { decodeHtmlEntities } from '../src/main/link-preview.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function makeBridgeWithAccount(): Promise<{ bridge: HostBridge; dir: string }> {
  const dir = await makeTempDir('rokbot-voice-guard-');
  const cipher: SafeCipher = {
    isEncryptionAvailable: () => false,
    encryptString: (s) => Buffer.from(s, 'utf8'),
    decryptString: (b) => b.toString('utf8'),
  };
  const store = new CredentialStore({
    filePath: path.join(dir, 'accounts.json'),
    cipher,
    allowUnencryptedFallback: true,
  });
  await store.upsertAccount({
    gatewayUrl: 'https://host.example.com:8443',
    deviceId: 'dev-1',
    clientDeviceId: 'cli-1',
    token: 'T'.repeat(43),
    label: 'Cloud Host',
  });
  const bridge = new HostBridge({
    store,
    platform: 'darwin',
    clientDeviceId: 'cli-1',
  });
  return { bridge, dir };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('Desktop security and local-perf fixes', () => {
  it('Fix 1: openPathInApp spawns cmd.exe directly with /K and cwd on win32 without shell string interpolation', async () => {
    const calls: Array<{ command: string; args: readonly string[]; opts: Record<string, unknown> }> = [];
    const mockSpawn = ((command: string, args: readonly string[], opts: Record<string, unknown>) => {
      calls.push({ command, args, opts });
      return { unref: vi.fn() };
    }) as unknown as typeof import('node:child_process').spawn;

    await openPathInApp('C:\\Users\\dev\\R&D', 'terminal', {
      platform: 'win32',
      spawnFn: mockSpawn,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.command).toBe('cmd.exe');
    expect(calls[0]!.args).toEqual(['/K']);
    expect(calls[0]!.opts).toMatchObject({
      cwd: 'C:\\Users\\dev\\R&D',
      detached: true,
      stdio: 'ignore',
    });

    await expect(
      openPathInApp('C:\\Users\\dev\\" & calc.exe & "', 'terminal', { platform: 'win32', spawnFn: mockSpawn }),
    ).rejects.toThrow(/Invalid target path/);
    await expect(
      openPathInApp('/tmp/bad\nrm -rf /', 'terminal', { platform: 'win32', spawnFn: mockSpawn }),
    ).rejects.toThrow(/Invalid target path/);
    await expect(
      openPathInApp('/tmp/bad\0null', 'terminal', { platform: 'darwin', spawnFn: mockSpawn }),
    ).rejects.toThrow(/Invalid target path/);
  });

  it('Fix 2: resolveVoiceWsUrl restricts pathnames strictly to valid voice WS routes', async () => {
    const { bridge } = await makeBridgeWithAccount();
    try {
      const allowedUrls = [
        'wss://host.example.com:8443/local/voice/realtime',
        'wss://host.example.com:8443/local/voice/realtime?agentId=main',
        'ws://127.0.0.1:18990/local/voice/ws',
        '/ws/voice',
        '/voice/ws?token=abc',
        '/voice',
      ];
      for (const candidate of allowedUrls) {
        const proxied = await bridge.resolveVoiceWsUrl(candidate);
        expect(proxied).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/voice-proxy\/[a-f0-9]{48}$/);
      }

      const rejectedUrls = [
        '/vnc/desktop/websockify?ticket=t-1',
        'wss://host.example.com:8443/vnc/desktop/websockify',
        '/plugin-ui/some-plugin/ws',
        '/plugins/agy-remote/tunnel',
        '/local/plugins/coding-workbench/tunnel',
        '/api/listAgents',
        '/local/voice/../vnc/desktop',
        '/local/voice/%2e%2e/vnc/desktop',
        '//evil.com/local/voice/realtime',
        '/local/voice/realtime\\..\\vnc',
      ];
      for (const bad of rejectedUrls) {
        await expect(bridge.resolveVoiceWsUrl(bad)).rejects.toThrow(/Invalid voice WebSocket/);
      }
    } finally {
      bridge.disposeVoiceProxy();
    }
  });

  it('Fix 3: decodeHtmlEntities clamps out-of-range and surrogate numeric entities safely', () => {
    expect(decodeHtmlEntities('A&#65; &#x1F600; &amp; &quot;hi&quot;')).toBe('AA 😀 & "hi"');
    expect(decodeHtmlEntities('&#0; &#x0; &#999999999; &#x110000; &#xD800; &#57343; &#x99999999999999999999;')).toBe(
      '\uFFFD \uFFFD \uFFFD \uFFFD \uFFFD \uFFFD \uFFFD',
    );
  });

  it('Fix 4: runClaudeStreamTurn enforces bounded 16 MiB stdout line buffer without OOM and recovers after newline', async () => {
    const dir = await makeTempDir('rokbot-claude-buf-');
    const jsPath = path.join(dir, 'fake-claude-oversize.cjs');
    await fs.writeFile(
      jsPath,
      [
        'const chunk = "x".repeat(1024 * 1024);',
        'for (let i = 0; i < 17; i += 1) process.stdout.write(chunk);',
        'process.stdout.write("\\n");',
        'process.stdout.write(JSON.stringify({ session_id: "sess-bounded", type: "assistant", message: { content: [{ type: "text", text: "recovered-ok" }] } }) + "\\n");',
      ].join('\n'),
      'utf8',
    );
    const wrapperPath = path.join(dir, process.platform === 'win32' ? 'fake-claude.cmd' : 'fake-claude.sh');
    if (process.platform === 'win32') {
      await fs.writeFile(wrapperPath, `@echo off\r\n"${process.execPath}" "${jsPath}"\r\n`, 'utf8');
    } else {
      await fs.writeFile(wrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}"\n`, 'utf8');
      await fs.chmod(wrapperPath, 0o755);
    }

    const deltas: string[] = [];
    let sessionId = '';
    const result = await new Promise<{ status: string; error?: string }>((resolve) => {
      runClaudeStreamTurn({
        executable: wrapperPath,
        cwd: dir,
        prompt: 'ignore',
        permissionMode: 'acceptEdits',
        callbacks: {
          onTextDelta: (t) => deltas.push(t),
          onToolUse: () => {},
          onSessionId: (id) => {
            sessionId = id;
          },
          onComplete: (status, error) => resolve({ status, error }),
        },
      });
    });

    expect(result.status).toBe('completed');
    expect(sessionId).toBe('sess-bounded');
    expect(deltas.join('')).toBe('recovered-ok');
  });

  it('Fix 5: compileSafeGrepRegex allows normal patterns and rejects ReDoS/oversized/backref patterns', () => {
    expect(compileSafeGrepRegex('beta-token', false).test('x beta-token y')).toBe(true);
    expect(compileSafeGrepRegex('foo|bar', true).test('BAR')).toBe(true);
    expect(compileSafeGrepRegex('(foo|bar)', false).test('bar')).toBe(true);
    expect(compileSafeGrepRegex('import\\s+.*\\s+from\\s+[\'"]', false).test('import x from "y"')).toBe(true);
    expect(compileSafeGrepRegex('\\b[a-z0-9_-]{1,32}\\b', false).test('abc_123')).toBe(true);

    const unsafePatterns = [
      '(a+)+$',
      '([a-zA-Z]+)*',
      '(a|aa)+',
      '(.*a){5}',
      '((a?)b+)+',
      '(a)\\1+',
      'a{1,5000}',
      'a'.repeat(MAX_GREP_PATTERN_LENGTH + 1),
    ];
    for (const pat of unsafePatterns) {
      expect(() => compileSafeGrepRegex(pat, false)).toThrow();
    }
    expect(() => compileSafeGrepRegex('[unclosed', false)).toThrow();
  });

  it('Fix 6: workbench-ui-html patches active streaming item via rAF without rebuilding #transcript.innerHTML on item_delta', async () => {
    const html = buildWorkbenchUiHtml({ initialThreadId: 'thr-1', defaultLang: 'en' });
    const match = /<script>([\s\S]*?)<\/script>/.exec(html);
    expect(match?.[1]).toBeTruthy();
    const scriptSource = match![1]!;
    expect(() => new Function(scriptSource)).not.toThrow();

    let transcriptInnerHtmlWrites = 0;
    let transcriptInnerHtmlValue = '';

    class MockElement {
      tagName: string;
      children: MockElement[] = [];
      attrs = new Map<string, string>();
      style: Record<string, string> = {};
      classList = {
        add: () => {},
        remove: () => {},
        toggle: () => {},
      };
      options: Array<{ value: string; text: string }> = [
        { value: 'default', text: '' },
        { value: 'acceptEdits', text: '' },
        { value: 'plan', text: '' },
        { value: 'fullAccess', text: '' },
      ];
      dataset: Record<string, string> = {};
      value = '';
      scrollTop = 0;
      clientHeight = 400;
      scrollHeight = 500;
      private _innerHtml = '';
      textContent = '';
      preChild: MockElement | null = null;

      constructor(tagName = 'div') {
        this.tagName = tagName;
      }

      get innerHTML(): string {
        return this._innerHtml;
      }

      set innerHTML(val: string) {
        if (this.attrs.get('id') === 'transcript') {
          transcriptInnerHtmlWrites += 1;
          transcriptInnerHtmlValue = val;
          this.children = [];
          // Parse top-level data-item-id nodes into MockElement children
          const re = /<(div|details)\b([^>]*)>([\s\S]*?)<\/\1>/g;
          let m: RegExpExecArray | null;
          while ((m = re.exec(val)) !== null) {
            const child = new MockElement(m[1]!);
            const idMatch = /data-item-id="([^"]*)"/.exec(m[2]!);
            if (idMatch?.[1]) child.setAttribute('data-item-id', idMatch[1]);
            child._innerHtml = m[3]!;
            if (m[1] === 'details') {
              const pre = new MockElement('pre');
              child.preChild = pre;
            }
            this.children.push(child);
          }
        }
        this._innerHtml = val;
      }

      setAttribute(k: string, v: string): void {
        this.attrs.set(k, v);
      }

      getAttribute(k: string): string | null {
        return this.attrs.get(k) ?? null;
      }

      appendChild(child: MockElement): void {
        this.children.push(child);
      }

      querySelector(sel: string): MockElement | null {
        if (sel === '.empty' && this._innerHtml.includes('class="empty"')) return new MockElement('div');
        if (sel === 'pre') return this.preChild;
        return null;
      }

      querySelectorAll(): MockElement[] {
        return [];
      }

      addEventListener(): void {}

      replaceWith(next: MockElement): void {
        void next;
      }
    }

    const elements = new Map<string, MockElement>();
    const getEl = (id: string): MockElement => {
      let el = elements.get(id);
      if (!el) {
        el = new MockElement('div');
        el.setAttribute('id', id);
        elements.set(id, el);
      }
      return el;
    };

    const rafQueue: Array<() => void> = [];
    let eventSourceInstance: { onmessage?: (ev: { data: string }) => void } | null = null;

    const snapshotPayload = {
      engines: [{ id: 'codex', name: 'Codex', available: true, models: [] }],
      customPaths: {},
      projects: [{ id: 'p1', name: 'Proj', path: '/tmp/p1' }],
      threads: [
        {
          id: 'thr-1',
          projectId: 'p1',
          title: 'Thread 1',
          status: 'running',
          engine: 'codex',
          permissionMode: 'acceptEdits',
          pendingApprovals: [],
          checkpoints: [],
          items: [
            { id: 'user-1', kind: 'user', text: 'hi' },
            { id: 'reason-1', kind: 'reasoning', text: 'thinking' },
            { id: 'asst-1', kind: 'assistant', text: 'Hello' },
          ],
        },
      ],
    };

    const sandbox: Record<string, unknown> = {
      location: { href: 'http://127.0.0.1:1234/', pathname: '/', search: '', hash: '', protocol: 'http:', host: '127.0.0.1:1234' },
      history: { state: null, replaceState: () => {} },
      navigator: { language: 'en-US' },
      document: {
        documentElement: { setAttribute: () => {}, dataset: {}, classList: { toggle: () => {} } },
        body: new MockElement('body'),
        getElementById: (id: string) => getEl(id),
        createElement: (tag: string) => new MockElement(tag),
        querySelectorAll: () => [],
        addEventListener: () => {},
      },
      window: {
        innerWidth: 1200,
        addEventListener: () => {},
        matchMedia: () => ({ matches: false, addEventListener: () => {} }),
      },
      matchMedia: () => ({ matches: false, addEventListener: () => {} }),
      localStorage: { getItem: () => null, setItem: () => {} },
      fetch: async (url: string) => {
        if (url.includes('/api/snapshot')) {
          return { ok: true, status: 200, text: async () => JSON.stringify(snapshotPayload) };
        }
        return { ok: true, status: 200, text: async () => JSON.stringify({ files: [] }) };
      },
      EventSource: class {
        onmessage?: (ev: { data: string }) => void;
        constructor() {
          eventSourceInstance = this;
        }
      },
      requestAnimationFrame: (cb: () => void) => {
        rafQueue.push(cb);
        return rafQueue.length;
      },
      setTimeout,
      clearTimeout,
      URL,
      URLSearchParams,
      Map,
      Set,
      Array,
      Object,
      JSON,
      Date,
      String,
      Number,
      Boolean,
      Math,
      RegExp,
      Error,
      Promise,
      encodeURIComponent,
      decodeURIComponent,
      confirm: () => true,
    };
    sandbox.window = Object.assign(sandbox.window as object, {
      document: sandbox.document,
      requestAnimationFrame: sandbox.requestAnimationFrame,
    });

    vm.runInNewContext(scriptSource, sandbox);
    // Wait for initial refreshSnapshot microtasks
    await new Promise((r) => setTimeout(r, 20));

    const transcriptEl = getEl('transcript');
    expect(transcriptInnerHtmlWrites).toBe(1);
    expect(transcriptInnerHtmlValue).toContain('data-item-id="asst-1"');
    const originalUserNode = transcriptEl.children[0];
    const originalReasonNode = transcriptEl.children[1];
    const originalAsstNode = transcriptEl.children[2];
    expect(originalReasonNode?.getAttribute('data-item-id')).toBe('reason-1');
    expect(originalAsstNode?.getAttribute('data-item-id')).toBe('asst-1');

    // Fire multiple item_delta SSE tokens across reasoning and assistant items
    const writesBeforeDeltas = transcriptInnerHtmlWrites;
    eventSourceInstance!.onmessage!({
      data: JSON.stringify({ type: 'item_delta', threadId: 'thr-1', itemId: 'reason-1', delta: ' hard' }),
    });
    eventSourceInstance!.onmessage!({
      data: JSON.stringify({ type: 'item_delta', threadId: 'thr-1', itemId: 'asst-1', delta: ' world' }),
    });
    eventSourceInstance!.onmessage!({
      data: JSON.stringify({ type: 'item_delta', threadId: 'thr-1', itemId: 'asst-1', delta: '!' }),
    });

    // Coalesced into a single rAF callback, and zero full #transcript.innerHTML rebuilds
    expect(rafQueue).toHaveLength(1);
    expect(transcriptInnerHtmlWrites).toBe(writesBeforeDeltas);

    // Flush rAF: patches only the active streaming DOM nodes
    rafQueue.shift()!();
    expect(transcriptInnerHtmlWrites).toBe(writesBeforeDeltas);
    expect(transcriptEl.children[0]).toBe(originalUserNode);
    expect(transcriptEl.children[1]).toBe(originalReasonNode);
    expect(transcriptEl.children[2]).toBe(originalAsstNode);
    expect(originalReasonNode!.preChild?.textContent).toBe('thinking hard');
    expect(originalAsstNode!.innerHTML).toContain('Hello world!');
  });
});
