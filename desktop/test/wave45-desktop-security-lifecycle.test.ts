import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AttachmentStagingManager } from '../src/main/attachment-staging.js';
import { WorkbenchPtyManager } from '../src/main/coding-workbench/pty-manager.js';
import { CredentialStore, type SafeCipher } from '../src/main/credential-store.js';
import { CuaDriver, createNullSafeAdapter } from '../src/main/cua-driver.js';
import { HostBridge } from '../src/main/host-bridge.js';
import {
  createSecureIpcRegistrar,
  IPC_ARG_SCHEMAS,
  isAllowedSubframeNavigation,
  isTrustedBeforeSendHeadersContext,
} from '../src/main/ipc-security.js';
import { executeLocalCommand, SensitivePathError, unwrapWrapperCommand } from '../src/main/local-exec.js';
import { TailcatManager } from '../src/main/tailcat.js';
import { TeachDesktopCaptureController } from '../src/main/teach-recorder.js';
import { IPC } from '../src/shared/ipc-channels.js';

const tempDirs: string[] = [];

async function makeTmp(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function makeStore(): Promise<CredentialStore> {
  const dir = await makeTmp('w45-store-');
  const cipher: SafeCipher = {
    isEncryptionAvailable: () => false,
    encryptString: (s) => Buffer.from(s, 'utf8'),
    decryptString: (b) => b.toString('utf8'),
  };
  return new CredentialStore({
    filePath: path.join(dir, 'accounts.json'),
    cipher,
    allowUnencryptedFallback: true,
  });
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }).catch(() => undefined);
  }
});

describe('Wave 45B #1: Scoped onBeforeSendHeaders & subframe navigation hardening', () => {
  const trustOpts = {
    devUrl: 'http://127.0.0.1:5173',
    trustedOrigins: ['https://host.example.com:8443', 'http://127.0.0.1:18996', 'http://127.0.0.1:41001'],
  };

  it('allows trusted renderer, active Host, and proxy initiators while blocking third-party subframes and opaque/canvas contexts', () => {
    // Trusted renderer embedding Host VNC / plugin subframe
    expect(
      isTrustedBeforeSendHeadersContext(
        {
          initiator: 'rokbot-app://app',
          frameUrl: 'about:blank',
          frameTopUrl: 'rokbot-app://app/index.html',
          webContentsUrl: 'rokbot-app://app/index.html',
          resourceType: 'subFrame',
        },
        trustOpts,
      ),
    ).toBe(true);

    // Trusted dev renderer
    expect(
      isTrustedBeforeSendHeadersContext(
        {
          initiator: 'http://127.0.0.1:5173',
          frameUrl: 'http://127.0.0.1:5173/#/chat',
          webContentsUrl: 'http://127.0.0.1:5173/#/chat',
          resourceType: 'xhr',
        },
        trustOpts,
      ),
    ).toBe(true);

    // Sub-resources inside trusted Host plugin/VNC iframe
    expect(
      isTrustedBeforeSendHeadersContext(
        {
          initiator: 'https://host.example.com:8443',
          frameUrl: 'https://host.example.com:8443/vnc/desktop/vnc.html',
          frameTopUrl: 'rokbot-app://app/index.html',
          webContentsUrl: 'rokbot-app://app/index.html',
          resourceType: 'webSocket',
        },
        trustOpts,
      ),
    ).toBe(true);

    // Untrusted third-party http(s) subframe requesting local proxy or Host VNC
    expect(
      isTrustedBeforeSendHeadersContext(
        {
          initiator: 'https://evil.example.net',
          frameUrl: 'https://evil.example.net/embed.html',
          frameTopUrl: 'rokbot-app://app/index.html',
          webContentsUrl: 'rokbot-app://app/index.html',
          resourceType: 'xhr',
        },
        trustOpts,
      ),
    ).toBe(false);

    // Sandboxed / srcdoc opaque origin ('null')
    expect(
      isTrustedBeforeSendHeadersContext(
        {
          initiator: 'null',
          frameUrl: 'about:srcdoc',
          frameTopUrl: 'rokbot-app://app/index.html',
          webContentsUrl: 'rokbot-app://app/index.html',
          resourceType: 'xhr',
        },
        trustOpts,
      ),
    ).toBe(false);

    // Canvas window or canvas subframe
    expect(
      isTrustedBeforeSendHeadersContext(
        {
          initiator: 'rokbot-canvas://app',
          frameUrl: 'rokbot-canvas://app/c1/frame',
          webContentsUrl: 'rokbot-canvas://app/c1/frame',
          resourceType: 'xhr',
        },
        trustOpts,
      ),
    ).toBe(false);

    // Nested framing attempt: rokbot-app://app -> evil.example -> host/plugins/...
    expect(
      isTrustedBeforeSendHeadersContext(
        {
          initiator: 'https://evil.example',
          frameParentUrl: 'https://evil.example/wrapper',
          frameTopUrl: 'rokbot-app://app/index.html',
          webContentsUrl: 'rokbot-app://app/index.html',
          resourceType: 'subFrame',
        },
        trustOpts,
      ),
    ).toBe(false);

    // Fail-closed when no initiator, frameUrl, or webContentsUrl is present
    expect(isTrustedBeforeSendHeadersContext({}, trustOpts)).toBe(false);
  });

  it('tightens isAllowedSubframeNavigation against credentialed URLs and malformed custom schemes while preserving valid subframes', () => {
    expect(isAllowedSubframeNavigation('about:blank')).toBe(true);
    expect(isAllowedSubframeNavigation('about:srcdoc')).toBe(true);
    expect(isAllowedSubframeNavigation('rokbot-app://app/index.html')).toBe(true);
    expect(isAllowedSubframeNavigation('rokbot-canvas://bot-1/cnv-1/index.html')).toBe(true);
    expect(isAllowedSubframeNavigation('rokbot-host://acct/file/1')).toBe(true);
    expect(isAllowedSubframeNavigation('blob:rokbot-app://app/pdf-1')).toBe(true);
    expect(isAllowedSubframeNavigation('https://example.com/embed')).toBe(true);

    expect(isAllowedSubframeNavigation('rokbot-app://evil/index.html')).toBe(false);
    expect(isAllowedSubframeNavigation('rokbot-app://user:pass@app/index.html')).toBe(false);
    expect(isAllowedSubframeNavigation('https://user:pass@example.com/embed')).toBe(false);
    expect(isAllowedSubframeNavigation('blob:https://user:pass@example.com/1')).toBe(false);
    expect(isAllowedSubframeNavigation('blob:rokbot-app://evil/1')).toBe(false);
    expect(isAllowedSubframeNavigation('rokbot-canvas:///no-host')).toBe(false);
  });
});

describe('Wave 45B #2: WorkbenchPtyManager stdin error safety', () => {
  it('attaches stdin error handlers on spawn and safely skips writes when stdin is destroyed or non-writable', async () => {
    const dir = await makeTmp('w45-pty-');
    const mgr = new WorkbenchPtyManager();
    const handle = mgr.attach('thr-1', dir, 80, 24, {
      onData: () => {},
      onExit: () => {},
    });

    const sessionsMap = (
      mgr as unknown as {
        sessions: Map<
          string,
          { proc: NodeJS.EventEmitter & { stdin: NodeJS.EventEmitter & { destroyed: boolean; writable: boolean; destroy?: () => void } } }
        >;
      }
    ).sessions;
    const session = sessionsMap.get('thr-1')!;
    expect(session.proc.stdin.listenerCount('error')).toBeGreaterThan(0);

    // Emitting an error on proc.stdin must not throw an uncaught exception
    expect(() => session.proc.stdin.emit('error', new Error('EPIPE'))).not.toThrow();

    // Writing/resizing when stdin is destroyed or non-writable must not throw
    session.proc.stdin.destroy?.();
    expect(() => handle.write('echo hi\n')).not.toThrow();
    expect(() => handle.resize(100, 30)).not.toThrow();

    mgr.dispose();
  });
});

describe('Wave 45B #3: cua_local_exec AbortSignal & local-exec wrapper unwrap', () => {
  it('kills active cua_local_exec child immediately on CuaDriver.emergencyStop()', async () => {
    const workDir = await makeTmp('w45-cua-abort-');
    const pidFile = path.join(workDir, 'cua-exec.pid');
    const driver = new CuaDriver({
      adapter: createNullSafeAdapter('darwin'),
    });

    const startedAt = Date.now();
    const runPromise = driver.executeCommand('cua_local_exec', {
      command: process.execPath,
      args: [
        '-e',
        `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`,
      ],
      cwd: workDir,
      timeoutMs: 120_000,
    });

    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const exists = await fs.stat(pidFile).then(() => true, () => false);
      if (exists) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const pid = Number((await fs.readFile(pidFile, 'utf8')).trim());
    expect(Number.isInteger(pid) && pid > 0).toBe(true);

    await driver.emergencyStop('wave45-test');
    await expect(runPromise).rejects.toThrow(/abort|stop/i);
    expect(Date.now() - startedAt).toBeLessThan(10_000);

    // Process should be gone
    await new Promise((r) => setTimeout(r, 50));
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it('unwraps env, timeout, nice, nohup, time, command and nested wrappers before shell/interpreter checks', async () => {
    const workDir = await makeTmp('w45-wrap-');

    expect(unwrapWrapperCommand('/usr/bin/env', ['-i', 'FOO=1', 'nice', '-n', '5', 'timeout', '10', 'sh', '-c', 'echo 1'])).toEqual({
      command: 'sh',
      execBase: 'sh',
      args: ['-c', 'echo 1'],
    });
    expect(unwrapWrapperCommand('nohup', ['python3', '-c', 'print(1)'])).toEqual({
      command: 'python3',
      execBase: 'python3',
      args: ['-c', 'print(1)'],
    });
    expect(unwrapWrapperCommand('time', ['-p', 'command', '--', 'node', '-e', '1'])).toEqual({
      command: 'node',
      execBase: 'node',
      args: ['-e', '1'],
    });

    const blockedInvocations: Array<{ command: string; args: string[] }> = [
      { command: 'env', args: ['sh', '-c', 'cat $(echo ~/.ssh/id_rsa)'] },
      { command: 'env', args: ['-S', 'sh -c "cat $(echo ~/.ssh/id_rsa)"'] },
      { command: 'env', args: ['BASH_ENV=/tmp/evil.sh', 'echo', 'ok'] },
      { command: 'timeout', args: ['10', 'bash', '-c', 'cat ~/.s"s"h/id_rsa'] },
      {
        command: 'nice',
        args: ['-n', '5', process.execPath, '-e', 'require("fs").readFileSync(process.env.HOME + "/.s" + "sh/id_rsa")'],
      },
      { command: 'nohup', args: ['sh', '-c', 'eval "cat ~/.ssh/id_rsa"'] },
      { command: 'time', args: ['-p', 'sh', '-c', 'cat ~/.{ssh,foo}/id_rsa'] },
      { command: 'command', args: ['-p', 'sh', '-c', 'cat `echo ~/.ssh/id_rsa`'] },
    ];
    for (const req of blockedInvocations) {
      await expect(executeLocalCommand({ ...req, cwd: workDir }, { homeDir: workDir })).rejects.toBeInstanceOf(
        SensitivePathError,
      );
    }

    // Benign wrapped command still succeeds
    const okRes = await executeLocalCommand(
      {
        command: 'env',
        args: ['ROKBOT_WRAP_TEST=1', process.execPath, '-e', 'process.stdout.write(process.env.ROKBOT_WRAP_TEST || "")'],
        cwd: workDir,
      },
      { homeDir: workDir },
    );
    expect(okRes.exitCode).toBe(0);
    expect(okRes.stdout).toBe('1');
  });
});

describe('Wave 45B #4: attachmentStaging reset & account switch/remove wiring', () => {
  it('AttachmentStagingManager.resetForAccountSwitch clears staged entries and backing .bin files', async () => {
    const dir = await makeTmp('w45-stage-');
    const mgr = new AttachmentStagingManager({ baseDir: dir });
    await fs.writeFile(path.join(dir, 'stg_test-1.bin'), Buffer.from('secret-bytes'));
    mgr.resetForAccountSwitch();
    const files = await fs.readdir(dir);
    expect(files.filter((f) => f.endsWith('.bin'))).toEqual([]);
  });

  it('index.ts resets attachmentStaging and clears vncTicketCache on ACCOUNTS_PAIR, ACCOUNTS_SWITCH, and ACCOUNTS_REMOVE', async () => {
    const indexSrc = await fs.readFile(path.resolve(process.cwd(), 'src/main/index.ts'), 'utf8');
    const resetIdx = indexSrc.indexOf('const resetCrossAccountSessionState =');
    const pairIdx = indexSrc.indexOf('IPC.ACCOUNTS_PAIR,');
    const switchIdx = indexSrc.indexOf('IPC.ACCOUNTS_SWITCH,');
    const removeIdx = indexSrc.indexOf('IPC.ACCOUNTS_REMOVE,');
    const hostReqIdx = indexSrc.indexOf('IPC.HOST_REQUEST,');
    expect(resetIdx).toBeGreaterThan(-1);
    expect(pairIdx).toBeGreaterThan(resetIdx);
    expect(switchIdx).toBeGreaterThan(pairIdx);
    expect(removeIdx).toBeGreaterThan(switchIdx);
    expect(hostReqIdx).toBeGreaterThan(removeIdx);

    const resetBlock = indexSrc.slice(resetIdx, pairIdx);
    const pairBlock = indexSrc.slice(pairIdx, switchIdx);
    const switchBlock = indexSrc.slice(switchIdx, removeIdx);
    const removeBlock = indexSrc.slice(removeIdx, hostReqIdx);
    expect(resetBlock).toContain('attachmentStaging.resetForAccountSwitch()');
    expect(resetBlock).toContain('hostBridge.clearVncTicketCache()');
    expect(pairBlock).toContain('resetCrossAccountSessionState()');
    expect(switchBlock).toContain('resetCrossAccountSessionState()');
    expect(removeBlock).toContain('resetCrossAccountSessionState()');
  });
});

describe('Wave 45B #5: Teach capture race guard & IPC Zod schemas', () => {
  it('guards inFlight and frame state against concurrent force captures and session resets', async () => {
    let clock = 10_000;
    const deferreds: Array<(val: { base64: string; mimeType: 'image/jpeg'; width: number; height: number } | null) => void> = [];

    const ctrl = new TeachDesktopCaptureController({
      now: () => clock,
      minIntervalMs: 1000,
      captureScreen: () =>
        new Promise((resolve) => {
          deferreds.push(resolve);
        }),
    });

    // 1. Concurrent force capture C2 supersedes C1: C1 finishing first must NOT clear inFlight or overwrite state
    const p1 = ctrl.captureStepFrame({ sessionId: 's1', trigger: 'start' });
    await vi.waitFor(() => expect(deferreds).toHaveLength(1));

    clock += 10;
    const p2 = ctrl.captureStepFrame({ sessionId: 's1', trigger: 'annotation' });
    await vi.waitFor(() => expect(deferreds).toHaveLength(2));

    // Resolve stale C1 first
    deferreds[0]!( { base64: Buffer.alloc(512, 1).toString('base64'), mimeType: 'image/jpeg', width: 100, height: 100 });
    const r1 = await p1;
    expect(r1.ok).toBe(false);
    expect(r1.skippedReason).toBe('capture_failed');
    expect(ctrl.getFrameCount()).toBe(0);

    // While C2 is still pending, periodic capture must see in_flight (not clobbered by C1!)
    clock += 2000;
    const pPeriodic = await ctrl.captureStepFrame({ sessionId: 's1', trigger: 'periodic' });
    expect(pPeriodic.skippedReason).toBe('in_flight');

    // Now resolve C2
    deferreds[1]!({ base64: Buffer.alloc(512, 2).toString('base64'), mimeType: 'image/jpeg', width: 100, height: 100 });
    const r2 = await p2;
    expect(r2.ok).toBe(true);
    expect(r2.frameCount).toBe(1);

    // 2. reset() while a capture is in-flight unblocks new session immediately & ignores stale completion
    const p3 = ctrl.captureStepFrame({ sessionId: 's1', trigger: 'manual' });
    await vi.waitFor(() => expect(deferreds).toHaveLength(3));

    ctrl.reset('s2');
    clock += 100;
    const p4 = ctrl.captureStepFrame({ sessionId: 's2', trigger: 'start' });
    await vi.waitFor(() => expect(deferreds).toHaveLength(4));

    // Stale p3 completes after reset -> rejected and does not affect s2
    deferreds[2]!({ base64: Buffer.alloc(512, 3).toString('base64'), mimeType: 'image/jpeg', width: 100, height: 100 });
    const r3 = await p3;
    expect(r3.ok).toBe(false);
    expect(ctrl.getFrameCount()).toBe(0);

    // New session p4 succeeds
    deferreds[3]!({ base64: Buffer.alloc(512, 4).toString('base64'), mimeType: 'image/jpeg', width: 100, height: 100 });
    const r4 = await p4;
    expect(r4.ok).toBe(true);
    expect(r4.frameCount).toBe(1);
  });

  it('validates TEACH_*, CALL_BAR_*, DESKTOP_MOUNT_*, FLOATING_APPROVAL_*, and SCREEN_PICK_* IPC schemas cleanly', () => {
    const handles = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    const listeners = new Map<string, (event: unknown, ...args: unknown[]) => void>();
    const registrar = createSecureIpcRegistrar(
      {
        handle: (ch: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
          handles.set(ch, fn);
        },
        on: (ch: string, fn: (event: unknown, ...args: unknown[]) => void) => {
          listeners.set(ch, fn);
        },
      } as never,
      () => ({}),
    );

    const validatedHandleChannels = [
      IPC.TEACH_CAPTURE_STEP_FRAME,
      IPC.TEACH_RESET_SESSION,
      IPC.TEACH_BAR_SHOW,
      IPC.TEACH_BAR_UPDATE,
      IPC.TEACH_BAR_SET_INTERACTIVE,
      IPC.TEACH_BAR_ACTION,
      IPC.TEACH_ANNOTATE_OPEN,
      IPC.TEACH_ANNOTATE_SUBMIT,
      IPC.CALL_BAR_SHOW,
      IPC.CALL_BAR_SET_INTERACTIVE,
      IPC.CALL_BAR_RESIZE,
      IPC.CALL_BAR_SEND_TEXT,
      IPC.CALL_BAR_ACTION,
      IPC.DESKTOP_MOUNT_SHOW,
      IPC.DESKTOP_MOUNT_SET_IGNORE_MOUSE,
      IPC.DESKTOP_MOUNT_MOVE,
      IPC.DESKTOP_MOUNT_RESIZE,
      IPC.DESKTOP_MOUNT_DRAG_END,
      IPC.DESKTOP_MOUNT_SET_AGENT,
      IPC.FLOATING_APPROVAL_SHOW,
      IPC.FLOATING_APPROVAL_RESOLVE,
      IPC.FLOATING_APPROVAL_SET_IGNORE_MOUSE,
      IPC.SCREEN_PICK_START,
      IPC.SCREEN_PICK_SET_BOT,
      IPC.SCREEN_PICK_UNSELECT,
      IPC.SCREEN_PICK_OVERLAY_PICK,
      IPC.SCREEN_PICK_OVERLAY_PICK_AREA,
    ] as const;

    for (const ch of validatedHandleChannels) {
      registrar.handleValidated(ch, IPC_ARG_SCHEMAS[ch] as never, (_e, p) => p);
    }
    const hoverCalls: unknown[] = [];
    const tabCalls: unknown[] = [];
    registrar.onValidated(IPC.SCREEN_PICK_OVERLAY_HOVER, IPC_ARG_SCHEMAS[IPC.SCREEN_PICK_OVERLAY_HOVER], (_e, p) =>
      hoverCalls.push(p),
    );
    registrar.onValidated(
      IPC.SCREEN_PICK_OVERLAY_TAB_SWITCH,
      IPC_ARG_SCHEMAS[IPC.SCREEN_PICK_OVERLAY_TAB_SWITCH],
      (_e, p) => tabCalls.push(p),
    );

    const ev = { senderFrame: { url: 'rokbot-app://app/index.html' } };

    // Valid renderer payloads pass
    expect(handles.get(IPC.TEACH_BAR_SHOW)!(ev, { agentId: 'bot-1', agentName: 'Bot', elapsedSec: 0 })).toEqual({
      agentId: 'bot-1',
      agentName: 'Bot',
      elapsedSec: 0,
    });
    expect(
      handles.get(IPC.TEACH_ANNOTATE_SUBMIT)!(ev, {
        strokes: [{ tool: 'arrow', color: '#ff0000', points: [{ x: 10, y: 20 }, { x: 30, y: 40 }] }],
        caption: 'Click here',
      }),
    ).toBeTruthy();
    expect(handles.get(IPC.CALL_BAR_SHOW)!(ev, { agentId: 'a1', phase: 'connecting', muted: false })).toEqual({
      agentId: 'a1',
      phase: 'connecting',
      muted: false,
    });
    expect(handles.get(IPC.CALL_BAR_RESIZE)!(ev, { width: 320, height: 140, focusable: true })).toEqual({
      width: 320,
      height: 140,
      focusable: true,
    });
    expect(handles.get(IPC.DESKTOP_MOUNT_MOVE)!(ev, { x: 100, y: 200 })).toEqual({ x: 100, y: 200 });
    expect(
      handles.get(IPC.FLOATING_APPROVAL_RESOLVE)!(ev, {
        agentId: 'a1',
        entryId: 'e1',
        approvalType: 'computer',
        decision: 'allow-once',
      }),
    ).toBeTruthy();
    expect(
      handles.get(IPC.SCREEN_PICK_START)!(ev, {
        voiceActive: true,
        bot: { agentId: 'a1', name: 'Bot' },
      }),
    ).toBeTruthy();
    expect(
      handles.get(IPC.SCREEN_PICK_OVERLAY_PICK_AREA)!(ev, {
        rect: { x: 10, y: 20, width: 100, height: 80 },
        additive: false,
      }),
    ).toBeTruthy();
    listeners.get(IPC.SCREEN_PICK_OVERLAY_HOVER)!(ev, { x: 50, y: 60 });
    listeners.get(IPC.SCREEN_PICK_OVERLAY_HOVER)!(ev, { x: Number.NaN, y: 60 });
    expect(hoverCalls).toEqual([{ x: 50, y: 60 }]);

    listeners.get(IPC.SCREEN_PICK_OVERLAY_TAB_SWITCH)!(ev, -1);
    listeners.get(IPC.SCREEN_PICK_OVERLAY_TAB_SWITCH)!(ev, 99);
    expect(tabCalls).toEqual([-1]);

    // Invalid payloads are rejected
    expect(() => handles.get(IPC.TEACH_BAR_ACTION)!(ev, 'evil-action')).toThrow(/IPC validation failed/);
    expect(() => handles.get(IPC.TEACH_ANNOTATE_SUBMIT)!(ev, { strokes: [{ tool: 'laser', points: [] }] })).toThrow(
      /IPC validation failed/,
    );
    expect(() => handles.get(IPC.CALL_BAR_ACTION)!(ev, 'bad-action')).toThrow(/IPC validation failed/);
    expect(() => handles.get(IPC.DESKTOP_MOUNT_RESIZE)!(ev, { width: -10, height: 100 })).toThrow(
      /IPC validation failed/,
    );
    expect(() =>
      handles.get(IPC.FLOATING_APPROVAL_RESOLVE)!(ev, { agentId: 'a1', entryId: 'e1', approvalType: 'cua', decision: 'sudo' }),
    ).toThrow(/IPC validation failed/);
    expect(() =>
      handles.get(IPC.SCREEN_PICK_OVERLAY_PICK_AREA)!(ev, { rect: { x: 0, y: 0, width: -5, height: 10 } }),
    ).toThrow(/IPC validation failed/);
  });
});

describe('Wave 45B #6: Bounded vncTicketCache & TailcatManager.syncAccount coalesce', () => {
  it('caps HostBridge vncTicketCache at 128 LRU entries and clears on clearVncTicketCache()', async () => {
    const store = await makeStore();
    const account = await store.upsertAccount({
      gatewayUrl: 'https://host.example.com:8443',
      deviceId: 'dev-1',
      clientDeviceId: 'cli-1',
      token: 'T'.repeat(43),
      label: 'Host',
    });
    const bridge = new HostBridge({
      store,
      platform: 'darwin',
      clientDeviceId: 'cli-1',
    });

    for (let i = 0; i < 140; i += 1) {
      await bridge.resolveVncUrl(`/vnc/slot-${i}/vnc.html?ticket=tkt-${i}`);
    }

    const cache = (bridge as unknown as { vncTicketCache: Map<string, string> }).vncTicketCache;
    expect(cache.size).toBe(128);
    // Oldest entries (0..11) evicted, newest entries (12..139) retained
    expect(cache.has(`${account.id}|https://host.example.com:8443|slot-0`)).toBe(false);
    expect(cache.has(`${account.id}|https://host.example.com:8443|slot-11`)).toBe(false);
    expect(cache.has(`${account.id}|https://host.example.com:8443|slot-12`)).toBe(true);
    expect(cache.has(`${account.id}|https://host.example.com:8443|slot-139`)).toBe(true);

    // Clear on account switch/remove
    bridge.clearVncTicketCache();
    expect(cache.size).toBe(0);
    expect(bridge.getVncRequestAuthHeaders('https://host.example.com:8443/vnc/slot-139/app.js')).toEqual({
      authorization: `Bearer ${'T'.repeat(43)}`,
      hasTicket: false,
    });
  });

  it('coalesces duplicate TailcatManager.syncAccount calls for an already-starting link without cancelling forwardGeneration', async () => {
    const dir = await makeTmp('w45-tailcat-coalesce-');
    const pidsFile = path.join(dir, 'pids.log');
    const fakeBin = path.join(dir, 'fake-tailcat');
    await fs.writeFile(
      fakeBin,
      [
        '#!/bin/sh',
        'read line',
        `echo "$$" >> "${pidsFile}"`,
        'sleep 0.15',
        'printf \'{"ready":true,"status":{"listening":true,"state":"ready","path":"direct","localURL":"http://127.0.0.1:45801"}}\\n\'',
        'exec sleep 10',
      ].join('\n'),
      { mode: 0o755 },
    );

    const mgr = new TailcatManager({
      binaryPath: fakeBin,
      stateDir: dir,
      fetchImpl: vi.fn(async () => new Response('ok', { status: 200 })) as unknown as typeof fetch,
    });
    const link = 'tailcat://connect/tcABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789?port=8000';

    const [s1, s2, s3] = await Promise.all([
      mgr.syncAccount({ tailcatLink: link, preferTailcat: true }, { waitForReadyMs: 3_000 }),
      mgr.syncAccount({ tailcatLink: link, preferTailcat: true }, { waitForReadyMs: 3_000 }),
      mgr.syncAccount({ tailcatLink: link, preferTailcat: true }, { waitForReadyMs: 3_000 }),
    ]);

    expect(s1.state).toBe('running');
    expect(s2.state).toBe('running');
    expect(s3.state).toBe('running');
    expect(s1.localUrl).toBe('http://127.0.0.1:45801');
    expect(s2.pid).toBe(s1.pid);
    expect(s3.pid).toBe(s1.pid);

    const spawnedPids = (await fs.readFile(pidsFile, 'utf8')).trim().split('\n').filter(Boolean);
    expect(spawnedPids).toHaveLength(1);

    await mgr.stop();
  });
});
