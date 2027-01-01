import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockWriteText, mockBuildFromTemplate, mockPopup, mockFromWebContents } = vi.hoisted(() => ({
  mockWriteText: vi.fn(),
  mockBuildFromTemplate: vi.fn((template: unknown[]) => ({
    template,
    popup: mockPopup,
  })),
  mockPopup: vi.fn(),
  mockFromWebContents: vi.fn(() => undefined),
}));

vi.mock('electron', () => ({
  app: {
    name: 'RokBot',
    getAppPath: () => process.cwd(),
    getPath: () => os.tmpdir(),
    getVersion: () => '0.3.13',
  },
  BrowserWindow: {
    fromWebContents: mockFromWebContents,
  },
  Menu: {
    buildFromTemplate: mockBuildFromTemplate,
  },
  clipboard: {
    writeText: mockWriteText,
  },
}));

import { CodingWorkbenchService, type WorkbenchEvent } from '../src/main/coding-workbench/index.js';
import { EmbeddedWorkbenchHttpServer } from '../src/main/coding-workbench/remote-server.js';
import {
  attachWebContentsContextMenu,
  showProgrammaticContextMenu,
} from '../src/main/context-menu.js';
import { DesktopRuntimeSettingsStore } from '../src/main/desktop-settings.js';
import { LiveScreenVisionController } from '../src/main/live-vision.js';

const FAKE_CONCURRENT_CODEX_SCRIPT = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
let activeTurn = null;
let activeThread = null;
let shouldExitOnApproval = false;
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { userAgent: 'fake-codex/0.175.0' } });
    return;
  }
  if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
    activeThread = (msg.params && msg.params.threadId) || 'thr-' + process.pid;
    send({ id: msg.id, result: { thread: { id: activeThread } } });
    return;
  }
  if (msg.method === 'turn/start') {
    activeTurn = 'turn-' + process.pid;
    send({ id: msg.id, result: { turn: { id: activeTurn } } });
    send({ method: 'turn/started', params: { threadId: msg.params.threadId, turn: { id: activeTurn } } });
    const prompt = (msg.params.input && msg.params.input[0] && msg.params.input[0].text) || '';
    shouldExitOnApproval = prompt.includes('CRASH_AFTER_APPROVAL');
    // Numeric JSON-RPC ID 1 on every independent app-server subprocess
    send({
      id: 1,
      method: 'item/commandExecution/requestApproval',
      params: { command: ['echo', prompt], cwd: msg.params.cwd, reason: 'Run ' + prompt },
    });
    if (shouldExitOnApproval) {
      setTimeout(() => process.exit(1), 60);
    }
    return;
  }
  if (msg.id === 1) {
    const decision = msg.result && msg.result.decision;
    send({ method: 'item/completed', params: { item: { id: 'msg-app-' + process.pid, type: 'agentMessage', text: 'decision=' + decision } } });
    send({ method: 'turn/completed', params: { threadId: activeThread, turn: { id: activeTurn, status: 'completed' } } });
  }
});
`;

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 5000, label = 'condition'): Promise<T> {
  const start = Date.now();
  while (Date.now() < start + timeoutMs) {
    const val = fn();
    if (val !== undefined) return val;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`waitFor timed out: ${label}`);
}

describe('Wave 64 Desktop Hardening', () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    mockWriteText.mockClear();
    mockBuildFromTemplate.mockClear();
    mockPopup.mockClear();
    mockFromWebContents.mockClear();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }).catch(() => {});
    }
  });

  describe('P1 #1: Thread-scoped pendingApprovals keys and failThread/dispose cleanup', () => {
    it('prevents cross-thread approval ID collisions when concurrent Codex processes reuse numeric rpcId 1 and routes UI HTTP approvals cleanly', async () => {
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-w64-wb-data-'));
      const projDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-w64-wb-proj-'));
      tempDirs.push(dataDir, projDir);

      const scriptPath = path.join(dataDir, 'fake-codex-concurrent.cjs');
      await fs.writeFile(scriptPath, FAKE_CONCURRENT_CODEX_SCRIPT, 'utf8');

      const events: WorkbenchEvent[] = [];
      const service = new CodingWorkbenchService(dataDir, (ev) => events.push(ev), {
        codexExecutable: process.execPath,
        codexArgs: [scriptPath],
      });
      const srv = new EmbeddedWorkbenchHttpServer({ service, port: 0 });

      try {
        const baseUrl = await srv.start();
        const proj = await service.addProject(projDir);
        const threadA = await service.createThread({ projectId: proj.id, engine: 'codex', title: 'Thread A' });
        const threadB = await service.createThread({ projectId: proj.id, engine: 'codex', title: 'Thread B' });

        await Promise.all([
          service.sendTurn({ threadId: threadA.id, prompt: 'TASK_A' }),
          service.sendTurn({ threadId: threadB.id, prompt: 'TASK_B' }),
        ]);

        const evA = await waitFor(
          () => events.find((e) => e.type === 'approval_requested' && e.threadId === threadA.id),
          5000,
          'approval A',
        );
        const evB = await waitFor(
          () => events.find((e) => e.type === 'approval_requested' && e.threadId === threadB.id),
          5000,
          'approval B',
        );

        expect(evA.approval?.id).toBe(`${threadA.id}:1`);
        expect(evB.approval?.id).toBe(`${threadB.id}:1`);
        expect(evA.approval?.id).not.toBe(evB.approval?.id);

        // Resolve Thread B via the embedded HTTP API (same endpoint used by workbench-ui-html.ts)
        const resB = await fetch(`${baseUrl}/api/approvals/${encodeURIComponent(evB.approval!.id)}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-rokbot-local-token': srv.authToken,
          },
          body: JSON.stringify({ decision: 'accept' }),
        });
        expect(resB.status).toBe(200);

        await waitFor(
          () => events.find((e) => e.type === 'turn_completed' && e.threadId === threadB.id),
          5000,
          'thread B completed',
        );

        // Thread A must still be awaiting approval and unaffected by Thread B's resolution
        let snap = await service.getSnapshot();
        const snapA = snap.threads.find((t) => t.id === threadA.id);
        const snapB = snap.threads.find((t) => t.id === threadB.id);
        expect(snapA?.status).toBe('awaiting_approval');
        expect(snapA?.pendingApprovals.map((a) => a.id)).toEqual([`${threadA.id}:1`]);
        expect(snapB?.status).toBe('completed');
        expect(snapB?.items.some((i) => i.kind === 'assistant' && i.text === 'decision=accept')).toBe(true);

        // Now resolve Thread A with decline
        expect(service.resolveApproval(evA.approval!.id, 'decline')).toBe(true);
        await waitFor(
          () => events.find((e) => e.type === 'turn_completed' && e.threadId === threadA.id),
          5000,
          'thread A completed',
        );

        snap = await service.getSnapshot();
        const snapADone = snap.threads.find((t) => t.id === threadA.id);
        expect(snapADone?.status).toBe('completed');
        expect(snapADone?.pendingApprovals).toEqual([]);
        expect(snapADone?.items.some((i) => i.kind === 'assistant' && i.text === 'decision=decline')).toBe(true);
      } finally {
        await srv.stop();
        service.dispose();
      }
    });

    it('declines and clears pendingApprovals on failThread and on dispose', async () => {
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-w64-wb-fail-data-'));
      const projDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-w64-wb-fail-proj-'));
      tempDirs.push(dataDir, projDir);

      const scriptPath = path.join(dataDir, 'fake-codex-fail.cjs');
      await fs.writeFile(scriptPath, FAKE_CONCURRENT_CODEX_SCRIPT, 'utf8');

      const events: WorkbenchEvent[] = [];
      const service = new CodingWorkbenchService(dataDir, (ev) => events.push(ev), {
        codexExecutable: process.execPath,
        codexArgs: [scriptPath],
      });

      try {
        const proj = await service.addProject(projDir);
        const crashThread = await service.createThread({ projectId: proj.id, engine: 'codex', title: 'Crash Thread' });

        await service.sendTurn({ threadId: crashThread.id, prompt: 'CRASH_AFTER_APPROVAL' });
        const approvalEv = await waitFor(
          () => events.find((e) => e.type === 'approval_requested' && e.threadId === crashThread.id),
          5000,
          'crashThread approval_requested',
        );

        await waitFor(
          () => events.find((e) => e.type === 'turn_completed' && e.threadId === crashThread.id && e.status === 'failed'),
          5000,
          'crashThread failed',
        );

        const snap = await service.getSnapshot();
        const crashed = snap.threads.find((t) => t.id === crashThread.id);
        expect(crashed?.status).toBe('failed');
        expect(crashed?.pendingApprovals).toEqual([]);
        const approvalItem = crashed?.items.find((i) => i.approvalId === approvalEv.approval!.id);
        expect(approvalItem?.status).toBe('declined');
        expect(approvalItem?.approvalDecision).toBe('decline');
        expect(service.resolveApproval(approvalEv.approval!.id, 'accept')).toBe(false);
        expect(
          events.some(
            (e) =>
              e.type === 'approval_resolved' &&
              e.threadId === crashThread.id &&
              e.approvalId === approvalEv.approval!.id &&
              e.decision === 'decline',
          ),
        ).toBe(true);

        // Also verify dispose() resolves any in-flight pendingApprovals with decline and clears them
        const disposeThread = await service.createThread({
          projectId: proj.id,
          engine: 'codex',
          title: 'Dispose Thread',
        });
        events.length = 0;
        await service.sendTurn({ threadId: disposeThread.id, prompt: 'WAIT_FOR_DISPOSE' });
        const disposeApprovalEv = await waitFor(
          () => events.find((e) => e.type === 'approval_requested' && e.threadId === disposeThread.id),
          5000,
          'disposeThread approval_requested',
        );

        service.dispose();

        expect(
          events.some(
            (e) =>
              e.type === 'approval_resolved' &&
              e.threadId === disposeThread.id &&
              e.approvalId === disposeApprovalEv.approval!.id &&
              e.decision === 'decline',
          ),
        ).toBe(true);
        const snapAfterDispose = await service.getSnapshot();
        const disposedThread = snapAfterDispose.threads.find((t) => t.id === disposeThread.id);
        expect(disposedThread?.pendingApprovals).toEqual([]);
        expect(service.resolveApproval(disposeApprovalEv.approval!.id, 'accept')).toBe(false);
      } finally {
        service.dispose();
      }
    });
  });

  describe('P1 #2: DesktopRuntimeSettingsStore serialized persist() & randomized wx tmp', () => {
    it('serializes concurrent set* calls cleanly without tmp collisions or leftover tmp files', async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-w64-settings-'));
      tempDirs.push(dir);
      const filePath = path.join(dir, 'desktop-settings.json');
      const store = new DesktopRuntimeSettingsStore(filePath);

      const writeSpy = vi.spyOn(fs, 'writeFile');

      await Promise.all([
        store.setLanguage('zh-CN'),
        store.setOpenAtLogin(true),
        store.setTailcatEnabled(false),
        store.setSpellCheckEnabled(false),
        store.setHardwareAccelerationEnabled(false),
        store.setCuaIndicatorEnabled(false),
        store.setThemeSource('dark'),
        store.setCuaEmergencyStopShortcut('CommandOrControl+Shift+X'),
        store.setSpotlightPrefs({
          shortcut: 'Alt+Space',
          cursorFollow: true,
          autoPickOnShortcut: false,
          autoPickOnFloatingButton: true,
          holdPickKey: 'Meta',
        }),
      ]);

      expect(writeSpy).toHaveBeenCalled();
      const tmpPaths = new Set<string>();
      for (const call of writeSpy.mock.calls) {
        const [tmpPath, , options] = call as [string, string, { encoding?: string; mode?: number; flag?: string }];
        expect(tmpPath).toMatch(/desktop-settings\.json\.tmp-\d+-\d+-[0-9a-f]{8}$/);
        expect(options).toEqual({ encoding: 'utf8', mode: 0o600, flag: 'wx' });
        tmpPaths.add(tmpPath);
      }
      expect(tmpPaths.size).toBe(writeSpy.mock.calls.length);

      const entries = await fs.readdir(dir);
      expect(entries).toEqual(['desktop-settings.json']);

      const reloaded = new DesktopRuntimeSettingsStore(filePath);
      expect(reloaded.getLanguage()).toBe('zh-CN');
      expect(reloaded.getOpenAtLogin()).toBe(true);
      expect(reloaded.getTailcatEnabled()).toBe(false);
      expect(reloaded.get().spellCheckEnabled).toBe(false);
      expect(reloaded.get().hardwareAccelerationEnabled).toBe(false);
      expect(reloaded.get().cuaIndicatorEnabled).toBe(false);
      expect(reloaded.getThemeSource()).toBe('dark');
      expect(reloaded.getCuaEmergencyStopShortcut()).toBe('CommandOrControl+Shift+X');
      expect(reloaded.getSpotlightShortcut()).toBe('Alt+Space');
      expect(reloaded.getSpotlightCursorFollow()).toBe(true);
      expect(reloaded.getSpotlightAutoPickOnShortcut()).toBe(false);
      expect(reloaded.getSpotlightAutoPickOnFloatingButton()).toBe(true);
      expect(reloaded.getSpotlightHoldPickKey()).toBe('Meta');
    });

    it('unlinks failed tmp file and keeps persistChain healthy after a write/rename error', async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-w64-settings-err-'));
      tempDirs.push(dir);
      const filePath = path.join(dir, 'desktop-settings.json');
      const store = new DesktopRuntimeSettingsStore(filePath);

      const renameSpy = vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('simulated rename failure'));
      await expect(store.setOpenAtLogin(true)).rejects.toThrow('simulated rename failure');
      expect(renameSpy).toHaveBeenCalledTimes(1);
      renameSpy.mockRestore();

      // Failed tmp file must have been unlinked
      const entriesAfterErr = await fs.readdir(dir);
      expect(entriesAfterErr.filter((f) => f.includes('.tmp-'))).toEqual([]);

      // Subsequent persist() must succeed without chain poisoning
      await expect(store.setLanguage('en')).resolves.toBe('en');
      const reloaded = new DesktopRuntimeSettingsStore(filePath);
      expect(reloaded.getLanguage()).toBe('en');
      expect(reloaded.getOpenAtLogin()).toBe(true);
    });
  });

  describe('P2 #2: LiveScreenVisionController.reset() and epoch-guarded inFlight cleanup', () => {
    it('clears inFlight in reset() and prevents stale capture finally from clearing new call inFlight', async () => {
      let clock = 1000;
      const deferreds: Array<{ resolve: (val: { base64: string; mimeType: 'image/jpeg'; width: number; height: number }) => void }> = [];

      const ctrl = new LiveScreenVisionController({
        now: () => clock,
        minIntervalMs: 1000,
        captureScreen: () =>
          new Promise((resolve) => {
            deferreds.push({ resolve });
          }),
      });

      // Start call 1 (hangs in captureScreen)
      const call1Promise = ctrl.captureTurnFrame({ callId: 'call-1' });
      expect(deferreds).toHaveLength(1);

      // Reset to call-2 while call-1 is still in-flight
      ctrl.reset('call-2');

      // Start call 2 immediately — must NOT be skipped with in_flight
      const call2Promise = ctrl.captureTurnFrame({ callId: 'call-2' });
      expect(deferreds).toHaveLength(2);

      // Resolve stale call 1 while call 2 is still in-flight
      deferreds[0]!.resolve({
        base64: Buffer.alloc(64, 1).toString('base64'),
        mimeType: 'image/jpeg',
        width: 100,
        height: 100,
      });
      const call1Res = await call1Promise;
      expect(call1Res.skippedReason).toBe('capture_failed');

      // While call 2 is STILL in-flight, another non-forced call for call-2 MUST see in_flight
      const concurrentCall2 = await ctrl.captureTurnFrame({ callId: 'call-2' });
      expect(concurrentCall2.skippedReason).toBe('in_flight');

      // Now resolve call 2 and verify it succeeds and clears inFlight for subsequent turns
      deferreds[1]!.resolve({
        base64: Buffer.alloc(64, 9).toString('base64'),
        mimeType: 'image/jpeg',
        width: 100,
        height: 100,
      });
      const call2Res = await call2Promise;
      expect(call2Res.ok).toBe(true);
      expect(call2Res.images).toHaveLength(1);

      clock += 1500;
      const call3Promise = ctrl.captureTurnFrame({ callId: 'call-2' });
      expect(deferreds).toHaveLength(3);
      deferreds[2]!.resolve({
        base64: Buffer.alloc(64, 77).toString('base64'),
        mimeType: 'image/jpeg',
        width: 100,
        height: 100,
      });
      const call3Res = await call3Promise;
      expect(call3Res.images).toHaveLength(1);
    });
  });

  describe('P2 #4: Guard contents.isDestroyed() in context menu click handlers', () => {
    it('skips contents.* calls in attachWebContentsContextMenu click handlers when contents is destroyed', () => {
      let contextMenuHandler: ((ev: unknown, params: Record<string, unknown>) => void) | undefined;
      let destroyed = false;
      const replaceMisspelling = vi.fn();
      const reload = vi.fn();
      const inspectElement = vi.fn();
      const onReload = vi.fn();

      const fakeContents = {
        isDestroyed: () => destroyed,
        getURL: () => 'rokbot-app://app/index.html',
        replaceMisspelling,
        reload,
        inspectElement,
        on: vi.fn((event: string, cb: (ev: unknown, params: Record<string, unknown>) => void) => {
          if (event === 'context-menu') contextMenuHandler = cb;
        }),
      };

      // 1. Default reload (contents.reload) + spell + inspect
      attachWebContentsContextMenu(fakeContents as never, {
        allowInspect: true,
        onReload: () => {},
      });
      // Re-attach with no onReload so built-in contents.reload() branch is exercised too
      const listeners: Array<(ev: unknown, params: Record<string, unknown>) => void> = [];
      const fakeContentsBuiltIn = {
        isDestroyed: () => destroyed,
        getURL: () => 'rokbot-app://app/index.html',
        replaceMisspelling,
        reload,
        inspectElement,
        on: vi.fn((event: string, cb: (ev: unknown, params: Record<string, unknown>) => void) => {
          if (event === 'context-menu') listeners.push(cb);
        }),
      };
      attachWebContentsContextMenu(fakeContentsBuiltIn as never, {
        allowInspect: true,
        onReload: undefined,
      });
      // Trigger with onReload callback on fakeContents
      const fakeContentsWithCb = {
        isDestroyed: () => destroyed,
        getURL: () => 'rokbot-app://app/index.html',
        replaceMisspelling,
        reload,
        inspectElement,
        on: vi.fn((event: string, cb: (ev: unknown, params: Record<string, unknown>) => void) => {
          if (event === 'context-menu') contextMenuHandler = cb;
        }),
      };
      attachWebContentsContextMenu(fakeContentsWithCb as never, {
        allowInspect: true,
        onReload,
      });

      contextMenuHandler?.({}, {
        isEditable: true,
        misspelledWord: 'helo',
        dictionarySuggestions: ['hello'],
        selectionText: '',
        linkURL: '',
        x: 15,
        y: 25,
        frameURL: 'rokbot-app://app/index.html',
      });
      // Non-editable trigger to get reload + inspect
      contextMenuHandler?.({}, {
        isEditable: false,
        selectionText: '',
        linkURL: '',
        x: 30,
        y: 40,
        frameURL: 'rokbot-app://app/index.html',
      });

      const editableTemplate = mockBuildFromTemplate.mock.calls[0]![0] as Array<{
        label?: string;
        click?: () => void;
      }>;
      const nonEditableTemplate = mockBuildFromTemplate.mock.calls[1]![0] as Array<{
        label?: string;
        click?: () => void;
      }>;

      // Destroy contents BEFORE user clicks menu items
      destroyed = true;

      editableTemplate.find((i) => i.label === 'hello')?.click?.();
      editableTemplate.find((i) => i.label === 'Inspect Element')?.click?.();
      nonEditableTemplate.find((i) => i.label === 'Reload')?.click?.();
      nonEditableTemplate.find((i) => i.label === 'Inspect Element')?.click?.();

      expect(replaceMisspelling).not.toHaveBeenCalled();
      expect(onReload).not.toHaveBeenCalled();
      expect(reload).not.toHaveBeenCalled();
      expect(inspectElement).not.toHaveBeenCalled();

      // When not destroyed, clicks work as expected
      destroyed = false;
      editableTemplate.find((i) => i.label === 'hello')?.click?.();
      nonEditableTemplate.find((i) => i.label === 'Reload')?.click?.();
      nonEditableTemplate.find((i) => i.label === 'Inspect Element')?.click?.();

      expect(replaceMisspelling).toHaveBeenCalledWith('hello');
      expect(onReload).toHaveBeenCalledWith(fakeContentsWithCb);
      expect(inspectElement).toHaveBeenCalledWith(30, 40);
    });

    it('skips contents.* calls and resolves null in showProgrammaticContextMenu when contents is destroyed', async () => {
      let destroyed = false;
      const copy = vi.fn();
      const cut = vi.fn();
      const paste = vi.fn();
      const selectAll = vi.fn();
      const undo = vi.fn();
      const redo = vi.fn();
      const del = vi.fn();
      const reload = vi.fn();
      const inspectElement = vi.fn();

      const fakeContents = {
        isDestroyed: () => destroyed,
        copy,
        cut,
        paste,
        selectAll,
        undo,
        redo,
        delete: del,
        reload,
        inspectElement,
      };

      // Do not invoke menu.popup callback automatically so we verify click() settles the promise
      mockPopup.mockImplementation(() => {});

      const promiseDestroyed = showProgrammaticContextMenu(
        fakeContents as never,
        { isEditable: true, selectedText: 'abc', x: 10, y: 20 },
        { allowInspect: true },
      );

      const template1 = mockBuildFromTemplate.mock.calls[0]![0] as Array<{
        label?: string;
        click?: () => void;
      }>;
      destroyed = true;
      template1.find((i) => i.label === 'Copy')?.click?.();
      template1.find((i) => i.label === 'Inspect Element')?.click?.();
      await expect(promiseDestroyed).resolves.toBeNull();
      expect(copy).not.toHaveBeenCalled();
      expect(inspectElement).not.toHaveBeenCalled();

      // Also test Reload guard in showProgrammaticContextMenu
      mockBuildFromTemplate.mockClear();
      const promiseReloadDestroyed = showProgrammaticContextMenu(
        fakeContents as never,
        { isEditable: false, selectedText: '', x: 5, y: 5 },
        { allowInspect: true, onReload: () => reload() },
      );
      const template2 = mockBuildFromTemplate.mock.calls[0]![0] as Array<{
        label?: string;
        click?: () => void;
      }>;
      template2.find((i) => i.label === 'Reload')?.click?.();
      await expect(promiseReloadDestroyed).resolves.toBeNull();
      expect(reload).not.toHaveBeenCalled();

      // Non-destroyed click resolves to item id and invokes contents.copy()
      destroyed = false;
      mockBuildFromTemplate.mockClear();
      const promiseAlive = showProgrammaticContextMenu(
        fakeContents as never,
        { isEditable: true, selectedText: 'abc', x: 10, y: 20 },
        { allowInspect: true },
      );
      const template3 = mockBuildFromTemplate.mock.calls[0]![0] as Array<{
        label?: string;
        click?: () => void;
      }>;
      template3.find((i) => i.label === 'Copy')?.click?.();
      await expect(promiseAlive).resolves.toBe('copy');
      expect(copy).toHaveBeenCalledTimes(1);
    });
  });
});
