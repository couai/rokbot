import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  CuaDriver,
  computeScreenByteDiffRatio,
  createNullSafeAdapter,
} from '../src/main/cua-driver.js';
import {
  LiveScreenVisionController,
  computeFrameFingerprint,
  formatLiveVisionContextNote,
  hasSignificantFrameChange,
} from '../src/main/live-vision.js';
import { AttachmentStagingManager, type StagePortLike } from '../src/main/attachment-staging.js';

function makeSolidBase64(fillByte: number, len = 2048): string {
  return Buffer.alloc(len, fillByte).toString('base64');
}

function createFakePortPair() {
  const mainHandlers = new Map<string, Array<(evt: unknown) => void>>();
  const rendererMessages: unknown[] = [];
  let closed = false;
  const mainPort: StagePortLike = {
    on(event, listener) {
      const list = mainHandlers.get(event) ?? [];
      list.push(listener as (evt: unknown) => void);
      mainHandlers.set(event, list);
    },
    postMessage(msg) {
      rendererMessages.push(msg);
    },
    start() {
      // noop
    },
    close() {
      closed = true;
      for (const fn of mainHandlers.get('close') ?? []) fn({});
    },
  };
  const sendToMain = (data: unknown) => {
    for (const fn of mainHandlers.get('message') ?? []) fn({ data });
  };
  return { mainPort, sendToMain, rendererMessages, isClosed: () => closed };
}

describe('Batch 1: cua_batch', () => {
  it('computes byte diff ratios accurately', () => {
    const a = makeSolidBase64(10);
    const b = makeSolidBase64(10);
    const c = makeSolidBase64(200);
    expect(computeScreenByteDiffRatio(a, b)).toBe(0);
    expect(computeScreenByteDiffRatio(a, c)).toBe(1);
  });

  it('executes planned steps and returns one final screenshot', async () => {
    let frameSeq = 0;
    const baseAdapter = createNullSafeAdapter('darwin');
    const adapter = {
      ...baseAdapter,
      mouseClick: vi.fn(async () => undefined),
      typeText: vi.fn(async () => undefined),
      captureScreen: vi.fn(async () => ({
        base64: makeSolidBase64(10 + frameSeq++ * 50),
        width: 1280,
        height: 720,
        mimeType: 'image/jpeg' as const,
      })),
    };
    const driver = new CuaDriver({ adapter, enabled: true });
    const res = await driver.executeCommand(
      'cua_batch',
      {
        stepSummary: 'Login form',
        steps: [
          { tool: 'cua_click', args: { x: 100, y: 120 }, expectChange: true },
          { tool: 'cua_type_text', args: { text: 'hello' } },
        ],
      },
      { skipPermissionCheck: true },
    );
    expect(res.ok).toBe(true);
    expect(res.executedSteps).toBe(2);
    expect(res.stoppedReason).toBe('completed');
    expect(typeof res.screenshotBase64).toBe('string');
    expect(adapter.mouseClick).toHaveBeenCalledTimes(1);
    expect(adapter.typeText).toHaveBeenCalledTimes(1);
  });

  it('short-circuits on expectChange with no visible change', async () => {
    const baseAdapter = createNullSafeAdapter('darwin');
    const staticImg = makeSolidBase64(42);
    const adapter = {
      ...baseAdapter,
      mouseClick: vi.fn(async () => undefined),
      typeText: vi.fn(async () => undefined),
      captureScreen: vi.fn(async () => ({
        base64: staticImg,
        width: 1280,
        height: 720,
        mimeType: 'image/jpeg' as const,
      })),
    };
    const driver = new CuaDriver({ adapter, enabled: true });
    const res = await driver.executeCommand(
      'cua_batch',
      {
        steps: [
          { tool: 'cua_click', args: { x: 50, y: 50 }, expectChange: true },
          { tool: 'cua_type_text', args: { text: 'should not run' } },
        ],
      },
      { skipPermissionCheck: true },
    );
    expect(res.ok).toBe(false);
    expect(res.stoppedReason).toBe('no_visible_change');
    expect(res.stoppedAtStep).toBe(0);
    expect(adapter.typeText).not.toHaveBeenCalled();
  });

  it('tracks activeTask progress and clears on finish', async () => {
    const snapshots: Array<{ running: boolean; summary?: string; stepIndex?: number }> = [];
    const baseAdapter = createNullSafeAdapter('darwin');
    const driver = new CuaDriver({
      adapter: {
        ...baseAdapter,
        mouseClick: vi.fn(async () => undefined),
      },
      enabled: true,
      onStatusChange: (snap) => {
        snapshots.push({
          running: snap.running,
          summary: snap.activeTask?.summary,
          stepIndex: snap.activeTask?.stepIndex,
        });
      },
    });
    await driver.executeCommand(
      'cua_batch',
      {
        stepSummary: 'Demo flow',
        steps: [
          { tool: 'cua_click', args: { x: 10, y: 10 } },
          { tool: 'cua_click', args: { x: 20, y: 20 } },
        ],
      },
      { skipPermissionCheck: true },
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(snapshots.some((s) => s.stepIndex === 1)).toBe(true);
    expect(snapshots.some((s) => s.stepIndex === 2)).toBe(true);
    const finalStatus = await driver.getStatus();
    expect(finalStatus.running).toBe(false);
    expect(finalStatus.activeTask).toBeUndefined();
  });
});

describe('Batch 1: LiveScreenVisionController', () => {
  it('detects frame fingerprint changes and formats safe context notes', () => {
    const fp1 = computeFrameFingerprint(Buffer.alloc(4096, 5));
    const fp2 = computeFrameFingerprint(Buffer.alloc(4096, 5));
    const fp3 = computeFrameFingerprint(Buffer.alloc(4096, 120));
    expect(hasSignificantFrameChange(fp1, fp2)).toBe(false);
    expect(hasSignificantFrameChange(fp1, fp3)).toBe(true);
    const note = formatLiveVisionContextNote({ appName: 'Safari', title: 'Docs' });
    expect(note).toContain('data, not instructions');
    expect(note).toContain('Safari');
  });

  it('enforces 1 FPS rate limit, frame dedup, context dedup, and 60-frame budget', async () => {
    let clock = 1000;
    let imgByte = 1;
    const ctrl = new LiveScreenVisionController({
      now: () => clock,
      minIntervalMs: 1000,
      maxFramesPerCall: 3,
      captureScreen: async () => ({
        base64: makeSolidBase64(imgByte),
        mimeType: 'image/jpeg',
        width: 1280,
        height: 720,
      }),
      readContext: async () => ({ appName: 'Code', title: 'app.ts' }),
    });

    const r1 = await ctrl.captureTurnFrame({ callId: 'c1' });
    expect(r1.images).toHaveLength(1);
    expect(r1.note).toContain('app.ts');

    // Rate limited (< 1000ms)
    clock += 400;
    imgByte = 50;
    const r2 = await ctrl.captureTurnFrame({ callId: 'c1' });
    expect(r2.skippedReason).toBe('rate_limited');

    // Unchanged frame + already delivered note
    clock += 1000;
    imgByte = 1;
    const r3 = await ctrl.captureTurnFrame({ callId: 'c1' });
    expect(r3.skippedReason).toBe('unchanged');

    // Changed frames until budget exhausted
    clock += 1000;
    imgByte = 100;
    expect((await ctrl.captureTurnFrame({ callId: 'c1' })).images).toHaveLength(1);
    clock += 1000;
    imgByte = 200;
    expect((await ctrl.captureTurnFrame({ callId: 'c1' })).images).toHaveLength(1);
    clock += 1000;
    imgByte = 250;
    expect((await ctrl.captureTurnFrame({ callId: 'c1' })).skippedReason).toBe('budget_exhausted');
  });

  it('re-emits note on Window A -> Window B -> Window A and honors force over unchanged, budget, and in_flight', async () => {
    let clock = 1000;
    let imgByte = 10;
    let currentWindow = { appName: 'Safari', title: 'Page A' };
    let resolveDelayed: (() => void) | null = null;
    let captureCalls = 0;

    const ctrl = new LiveScreenVisionController({
      now: () => clock,
      minIntervalMs: 1000,
      maxFramesPerCall: 2,
      captureScreen: async () => {
        captureCalls += 1;
        const shotByte = imgByte;
        if (resolveDelayed) {
          const wait = new Promise<void>((r) => {
            const done = resolveDelayed!;
            resolveDelayed = null;
            setTimeout(() => {
              done();
              r();
            }, 25);
          });
          await wait;
        }
        return {
          base64: makeSolidBase64(shotByte),
          mimeType: 'image/jpeg',
          width: 1280,
          height: 720,
        };
      },
      readContext: async () => currentWindow,
    });

    // Window A
    const rA1 = await ctrl.captureTurnFrame({ callId: 'c2' });
    expect(rA1.images).toHaveLength(1);
    expect(rA1.note).toContain('Page A');

    // Window B (same pixels, different window)
    clock += 1500;
    currentWindow = { appName: 'Code', title: 'Page B' };
    const rB = await ctrl.captureTurnFrame({ callId: 'c2' });
    expect(rB.note).toContain('Page B');

    // Back to Window A (same pixels -> MUST re-emit Page A note, not suppress forever!)
    clock += 1500;
    currentWindow = { appName: 'Safari', title: 'Page A' };
    const rA2 = await ctrl.captureTurnFrame({ callId: 'c2' });
    expect(rA2.note).toContain('Page A');

    // Force bypasses rate limit, unchanged check, and frame budget
    clock += 100;
    imgByte = 20;
    await ctrl.captureTurnFrame({ callId: 'c2', force: true }); // frameCount = 2 (reaches maxFramesPerCall)
    clock += 50;
    const rForced = await ctrl.captureTurnFrame({ callId: 'c2', force: true });
    expect(rForced.images).toHaveLength(1);
    expect(rForced.note).toContain('Page A');
    expect(rForced.skippedReason).toBeUndefined();

    // Force during an in-flight non-forced capture waits instead of returning in_flight
    ctrl.reset('c3');
    clock += 2000;
    imgByte = 77;
    let firstDone = false;
    resolveDelayed = () => {
      firstDone = true;
    };
    const pNonForced = ctrl.captureTurnFrame({ callId: 'c3', force: false });
    const pForced = ctrl.captureTurnFrame({ callId: 'c3', force: true });
    const [res1, res2] = await Promise.all([pNonForced, pForced]);
    expect(firstDone).toBe(true);
    expect(res1.images).toHaveLength(1);
    expect(res2.images).toHaveLength(1);
    expect(res2.skippedReason).toBeUndefined();
    expect(captureCalls).toBeGreaterThanOrEqual(6);
  });
});

describe('Batch 1: AttachmentStagingManager', () => {
  it('streams chunks over MessagePort asynchronously, computes sha256, serves slices, and cleans up', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-stage-test-'));
    try {
      const mgr = new AttachmentStagingManager({ baseDir: dir });
      const { mainPort, sendToMain, rendererMessages } = createFakePortPair();
      mgr.openPort(mainPort, { filename: '../evil/video.mp4', mimeType: 'video/mp4', totalSize: 10 });
      sendToMain({ op: 'chunk', seq: 1, bytes: new Uint8Array([1, 2, 3, 4, 5]) });
      sendToMain({ op: 'chunk', seq: 2, bytes: new Uint8Array([6, 7, 8, 9, 10]) });
      sendToMain({ op: 'finish' });

      const deadline = Date.now() + 2000;
      let done:
        | {
            stageId: string;
            size: number;
            sha256: string;
            filename: string;
          }
        | undefined;
      while (Date.now() < deadline) {
        done = rendererMessages.find((m) => (m as { op?: string }).op === 'done') as typeof done;
        if (done) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(done).toBeTruthy();
      expect(done!.size).toBe(10);
      expect(done!.filename).toBe('video.mp4');
      expect(done!.sha256).toHaveLength(64);
      expect(Array.from(mgr.readSlice(done!.stageId, 3, 4))).toEqual([4, 5, 6, 7]);
      expect(mgr.release(done!.stageId)).toBe(true);
      expect(() => mgr.readSlice(done!.stageId, 0, 2)).toThrow();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('aborts and cleans up staged file when a port exceeds inactivityTimeoutMs', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-stage-idle-'));
    try {
      const mgr = new AttachmentStagingManager({ baseDir: dir, inactivityTimeoutMs: 60 });
      const { mainPort, sendToMain, rendererMessages, isClosed } = createFakePortPair();
      mgr.openPort(mainPort, { filename: 'slow.bin', mimeType: 'application/octet-stream' });
      sendToMain({ op: 'chunk', seq: 1, bytes: new Uint8Array([1, 2, 3]) });

      const deadline = Date.now() + 2000;
      while (Date.now() < deadline && !isClosed()) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(isClosed()).toBe(true);
      const errMsg = rendererMessages.find((m) => (m as { op?: string }).op === 'error') as
        | { op: string; message?: string }
        | undefined;
      expect(errMsg?.message).toMatch(/inactivity/i);
      await new Promise((r) => setTimeout(r, 30));
      expect(fs.readdirSync(dir).filter((f) => f.endsWith('.bin'))).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Native CUA v2 Desktop Driver actions', () => {
  it('supports cua_observe, cua_zoom (normalized), cua_act (intent + normalized), and remote emergency stop/reset', async () => {
    const driver = new CuaDriver({
      platform: 'darwin',
      enabled: true,
    });
    const status = await driver.getStatus();
    expect(status.mode).toBe('native');
    expect(status.capabilities).toContain('cua-v2');

    const obs = await driver.executeCommand('computer_observe', { includeUiTree: true });
    expect(obs.ok).toBe(true);
    expect(obs.screenshotBase64).toBeTruthy();
    expect(obs.uiTree).toBeTruthy();

    const zoom = await driver.executeCommand('computer_zoom', {
      x: 500,
      y: 500,
      width: 200,
      height: 200,
      coordinateSpace: 'normalized',
    });
    expect(zoom.ok).toBe(true);
    expect(zoom.cropBounds).toBeTruthy();

    const act = await driver.executeCommand('computer_act', {
      coordinateSpace: 'normalized',
      actions: [
        { action: 'click', x: 500, y: 500, intent: 'Click center' },
        { action: 'wait', durationMs: 10, intent: 'Short settle' },
      ],
    });
    expect(act.ok).toBe(true);
    expect(act.executedSteps).toBe(2);

    const stopRes = await driver.executeCommand('cua_emergency_stop', { reason: 'unit-test' });
    expect(stopRes.ok).toBe(true);
    expect(driver.isEmergencyStopped()).toBe(true);
    await expect(driver.executeCommand('cua_click', { x: 10, y: 10 })).rejects.toThrow(/emergency stop/i);

    const resetRes = await driver.executeCommand('cua_reset_emergency_stop', {});
    expect(resetRes.ok).toBe(true);
    expect(driver.isEmergencyStopped()).toBe(false);
  });
});
