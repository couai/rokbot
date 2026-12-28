import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { BoxdClient, type BoxClientLike } from '../src/box/client.js';
import {
  computeHostScreenBufferDiffRatio,
  computeHostScreenByteDiffRatio,
  HostCuaExecutor,
} from '../src/box/host-cua-driver.js';
import type { HostOsDriver } from '../src/box/host-os-drivers.js';
import { CuaRelay } from '../src/kernel/cua-relay.js';
import { execBoxCuaTool } from '../src/kernel/tools/exec-box-cua.js';
import { createHostServer } from '../src/server/app.js';
import { HostDatabase } from '../src/storage/db.js';
import { sha256Hex } from '../src/util/ids.js';
import { makeDemoPng } from '../src/util/png.js';

function testHost() {
  const dataDir = fs.mkdtempSync(path.join(process.cwd(), '.cua-frames-'));
  const server = createHostServer({ dataDir, port: 0, forceDemoLlm: true });
  onTestFinished(async () => {
    await server.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const userId = server.auth.setupFirstRun({ password: 'password123' }).id;
  return { server, userId, tools: server.kernel.tools };
}

function boxDriver() {
  const shot = { bytes: makeDemoPng(32, 24), contentType: 'image/png', width: 32, height: 24 };
  const screenshot = vi.fn(async () => shot);
  const windowAction = vi.fn(async () => ({ ok: true }));
  const client = { screenshot, windowAction } as unknown as BoxClientLike;
  return { client, shot, screenshot, windowAction };
}

describe('Box and CUA vision attachments', () => {
  it('reuses the last saved frame, scopes by owner, recovers deleted files and respects screen takeover', async () => {
    const { server, tools, userId } = testHost();
    const { client, shot, windowAction, screenshot } = boxDriver();
    const save = vi.spyOn(tools, 'saveImageAttachment');
    const move = { action: 'move', x: 1, y: 2, captureAfter: true };
    const run = (owner = userId) => tools.executeBoxGuiAction(client, move, 'main', owner);
    const first = await run();
    const file = first.visionAttachments![0]!.path;
    const hash = sha256Hex(shot.bytes).slice(0, 16);
    expect(first.output).toMatchObject({ screenHash: hash, attachmentPath: file });
    expect(first.output).not.toHaveProperty('screenUnchanged');
    const repeated = await tools.executeBoxGuiAction(client, { actions: [move] }, 'main', userId);
    expect(repeated.output).toMatchObject({ attachmentPath: file, screenHash: hash, screenUnchanged: true });
    expect(repeated.visionAttachments).toEqual(first.visionAttachments);
    expect(save).toHaveBeenCalledOnce();
    expect(server.db.db.prepare('SELECT count(*) FROM attachments').pluck().get()).toBe(1);

    // A shared attachment is still needed if a new model context lacks the image.
    const kernel = server.kernel;
    const frames = kernel['collectVisionFrames'](repeated);
    const prior = kernel['buildVisionObservationMessage'](frames, [])!;
    expect(prior).toMatchObject({ images: [{ base64: shot.bytes.toString('base64') }] });
    expect(kernel['buildVisionObservationMessage'](frames, [prior])).toBeUndefined();
    expect(kernel['buildVisionObservationMessage']([...frames, ...frames], [])).toMatchObject({
      images: [{ base64: shot.bytes.toString('base64') }],
    });

    expect((await run('other-user')).visionAttachments![0]!.path).not.toBe(file);
    fs.unlinkSync(file);
    const replaced = await run();
    expect(replaced.visionAttachments![0]!.path).not.toBe(file);
    expect(save).toHaveBeenCalledTimes(3);
    shot.bytes = makeDemoPng(33, 24);
    expect((await run()).output).not.toHaveProperty('screenUnchanged');
    expect(save).toHaveBeenCalledTimes(4);
    server.boxManager.setScreenSeat('main', 'user');
    expect(await run()).toMatchObject({ isError: true, output: { error: expect.stringContaining('screenSeat=user') } });
    expect(windowAction).toHaveBeenCalledTimes(5);
    expect(screenshot).toHaveBeenCalledTimes(5);
  });

  it('keeps the native observation share policy and isolates cached images by agent and display', async () => {
    const { server, tools, userId } = testHost();
    const bytes = makeDemoPng(24, 16);
    const save = vi.spyOn(tools, 'saveImageAttachment');
    vi.spyOn(server.cuaRelay, 'dispatchCommand').mockImplementation(async (_id, action, args) => ({
      ok: true, action, screenshotBase64: bytes.toString('base64'), mimeType: 'image/png',
      displayId: args?.displayId, width: 24, height: 16, screenUnchanged: true, screenHash: 'untrusted',
    }));
    const observe = (agentId: string, displayId: string, shareToChat = false) =>
      execBoxCuaTool(tools, agentId, userId, 'main', 'computer_observe', { displayId, shareToChat });
    const first = (await observe('main', 'a'))!;
    expect(first.output).not.toHaveProperty('screenUnchanged');
    expect(first.output).not.toHaveProperty('screenshotBase64');
    expect(first.imageAttachment).toBeUndefined();
    const again = (await observe('main', 'a', true))!;
    expect(again.output).toMatchObject({
      screenHash: sha256Hex(bytes).slice(0, 16), screenUnchanged: true, sharedToChat: true,
    });
    expect(again.imageAttachment?.path).toBe(first.visionAttachments![0]!.path);
    expect((await observe('main', 'b'))!.output).not.toHaveProperty('screenUnchanged');
    expect((await observe('another', 'a'))!.output).not.toHaveProperty('screenUnchanged');
    expect(save).toHaveBeenCalledTimes(3);
  });

  it('settles local layout changes once and honors explicit delays even after move and wait', async () => {
    const { tools } = testHost();
    const { client, screenshot } = boxDriver();
    vi.useFakeTimers();
    try {
      for (const [action, explicit, total] of [
        ['move', undefined, 0], ['wait', undefined, 10], ['click', undefined, 120],
        ['click', 0, 0], ['move', 38, 38], ['wait', 38, 48],
      ] as const) {
        for (const batch of [false, true]) {
          const step = { action, durationMs: 10 };
          const args = { ...(batch ? { actions: [step] } : step), captureAfter: true, settleMs: explicit };
          const start = Date.now();
          const result = tools.executeBoxGuiAction(client, args);
          await vi.runAllTimersAsync();
          expect((await result).isError).toBeFalsy();
          expect(Date.now() - start).toBe(total);
        }
      }
      expect(screenshot).toHaveBeenCalledTimes(12);
    } finally {
      vi.useRealTimers();
    }
  });

  it('budgets the boxd batch settle from its last operation and strips inline image copies', async () => {
    const { tools, userId } = testHost();
    const remote = new BoxdClient({ execBaseUrl: '', windowBaseUrl: '', token: '' });
    const screenshotBase64 = makeDemoPng(16, 16).toString('base64');
    const dispatch = vi.spyOn(remote, 'windowAction').mockResolvedValue({
      ok: true, screenshotBase64, dataUrl: 'data:image/png;base64,' + screenshotBase64, mimeType: 'image/png',
    });
    for (const [action, explicit, expected] of [
      ['click', undefined, 120], ['move', undefined, 0], ['wait', undefined, 0], ['move', 17, 17],
    ] as const) {
      const result = await tools.executeBoxGuiAction(remote, {
        actions: [{ action: 'move' }, { action }], settleMs: explicit,
      }, 'main', userId);
      expect(dispatch).toHaveBeenLastCalledWith('/v1/gui/batch', expect.objectContaining({ settleMs: expected }));
      expect(result.output).not.toHaveProperty('screenshotBase64');
      expect(result.output).not.toHaveProperty('dataUrl');
      expect(result.visionAttachments).toHaveLength(1);
    }
  });
});

describe('CUA relay heartbeats', () => {
  it('throttles both paths per computer while preserving exact online TTL and distinct metadata', async () => {
    const dir = fs.mkdtempSync(path.join(process.cwd(), '.cua-relay-'));
    const db = new HostDatabase(dir);
    onTestFinished(() => {
      vi.restoreAllMocks();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(100_000);
    const relay = new CuaRelay(db);
    for (const id of ['a', 'b']) relay.registerComputer({ id });
    db.db.exec(`
      CREATE TEMP TABLE touches (id TEXT, stamp INTEGER);
      CREATE TEMP TRIGGER heartbeat AFTER UPDATE OF last_seen_at_ms ON registered_computers
        BEGIN INSERT INTO touches VALUES (NEW.id, NEW.last_seen_at_ms); END;
    `);
    const touches = () => db.db.prepare('SELECT * FROM touches ORDER BY rowid').all();
    const screenshotBase64 = 'YWJj';
    const dataUrl = 'data:image/png;base64,' + screenshotBase64;
    for (let i = 0; i < 32; i++) {
      clock.mockReturnValue(100_000 + i * 100);
      const task = relay.dispatchCommand('a', 'cua_observe');
      const [command] = relay.pullPending('a');
      expect(relay.submitResult('b', command!.requestId, {})).toEqual({ ok: true, matched: false });
      expect(relay.submitResult('a', command!.requestId, {
        screenshotBase64, dataUrl, metadata: { screenshotBase64, dataUrl, index: i },
      }).matched).toBe(true);
      const result = await task;
      expect(result.screenshotBase64).toBe(screenshotBase64);
      expect(result.metadata).toEqual({ index: i });
      expect(result).not.toHaveProperty('dataUrl');
    }
    expect(touches()).toEqual([]);
    clock.mockReturnValue(105_001);
    relay.submitResult('a', 'unmatched', {});
    relay.pullPending('a');
    relay.pullPending('b');
    expect(touches()).toEqual([{ id: 'a', stamp: 105_001 }, { id: 'b', stamp: 105_001 }]);
    clock.mockReturnValue(109_999);
    relay.pullPending('a');
    expect(touches()).toHaveLength(2);
    expect(relay.getComputer('a')?.lastSeenAtMs).toBe(109_999);
    db.db.prepare('UPDATE registered_computers SET connected = 0 WHERE id = ?').run('b');
    expect(relay.getComputer('b')?.connected).toBe(false);
    relay.pullPending('b');
    expect(relay.getComputer('b')?.online).toBe(true);
    expect(touches()).toHaveLength(3);
    clock.mockReturnValue(204_998);
    expect(relay.getComputer('a')?.online).toBe(true);
    clock.mockReturnValue(204_999);
    expect(relay.getComputer('a')?.online).toBe(false);
  });
});

describe('Host CUA frame reuse and latency', () => {
  afterEach(() => { vi.useRealTimers(); });

  function mockHostDriver() {
    let frame = 0;
    const driver = {
      getDisplays: vi.fn(async () => [
        { id: 'A', name: 'main', isPrimary: true, x: 0, y: 0, width: 100, height: 100, scaleFactor: 1 },
      ]),
      getActiveWindow: vi.fn(async () => null),
      getUiTree: vi.fn(async () => ({ appName: 'test', windowTitle: 'test', nodes: [] })),
      executeInput: vi.fn(async () => { frame += 32; return {}; }),
      screenshot: vi.fn(async (opts: Parameters<HostOsDriver['screenshot']>[0] = {}) => ({
        bytes: Buffer.alloc(64, frame),
        contentType: `image/${opts.format}`,
        displayId: opts.displayId ?? 'A',
        width: 100, height: 100, logicalWidth: 100, logicalHeight: 100, scaleFactor: 1,
      })),
      cropAndScaleImage: vi.fn(async (bytes: Buffer, contentType: string) => ({
        bytes, contentType, width: 10, height: 10, cropApplied: true,
      })),
    } satisfies Partial<HostOsDriver>;
    return { driver, executor: new HostCuaExecutor({ osDriver: driver as unknown as HostOsDriver }) };
  }

  const click = { action: 'click', x: 1, y: 1, expectChange: true };

  it('preserves the legacy size and sampled-byte thresholds without a base64 round trip', () => {
    const dark = Buffer.alloc(32);
    const half = Buffer.alloc(32, 8).fill(9, 16);
    for (const [a, b, ratio] of [
      [dark, half, 0.5], [dark, Buffer.alloc(16), 0.55], [dark, Buffer.alloc(0), 1],
      [Buffer.alloc(0), Buffer.alloc(0), 0], [dark, Buffer.from(dark), 0],
    ] as const) {
      expect(computeHostScreenBufferDiffRatio(a, b)).toBe(ratio);
      expect(computeHostScreenByteDiffRatio(a.toString('base64'), b.toString('base64'))).toBe(ratio);
    }
    expect(computeHostScreenBufferDiffRatio(dark, half, 9, 16)).toBe(0);
  });

  it.each(['computer_act', 'cua_batch'])('%s reuses adjacent probes and returns the final encoded frame', async (action) => {
    const { executor, driver } = mockHostDriver();
    const steps = Array.from({ length: 3 }, () => ({ tool: 'cua_click', args: { x: 1, y: 1 }, expectChange: true }));
    const encoding = { format: 'png', quality: 87 };
    const result = await executor.execute(action, {
      ...(action === 'cua_batch' ? { steps } : { actions: [click, click, click] }),
      ...encoding, settleMs: 0,
    });
    const final = Buffer.alloc(64, 96);
    const screenHash = sha256Hex(final).slice(0, 16);
    expect(result).toMatchObject({
      ok: true, stoppedReason: 'completed', completedSteps: 3, mimeType: 'image/png',
      screenshotBase64: final.toString('base64'), screenHash,
    });
    expect(driver.screenshot).toHaveBeenCalledTimes(4);
    for (const [options] of driver.screenshot.mock.calls) expect(options).toMatchObject(encoding);
    expect(await executor.execute('computer_observe', encoding)).toMatchObject({ screenHash, screenUnchanged: true });
    expect((await executor.execute('cua_screenshot', { displayId: 'B' })).screenUnchanged).toBeUndefined();
    expect(driver.screenshot).toHaveBeenLastCalledWith(expect.objectContaining({ format: 'jpeg', quality: 80 }));
  });

  it('invalidates stale probes across unchecked actions and different displays', async () => {
    const { executor, driver } = mockHostDriver();
    await executor.execute('computer_act', {
      settleMs: 0,
      actions: [{ ...click, displayId: 'A' }, { ...click, expectChange: false },
        { ...click, displayId: 'A' }, { ...click, displayId: 'B' }],
    });
    expect(driver.screenshot.mock.calls.map(([o]) => o?.displayId)).toEqual(['A', 'A', 'A', 'A', 'B', 'B']);
  });

  it('bounds per-display history and forces a new probe after a transient capture failure', async () => {
    const { executor, driver } = mockHostDriver();
    for (let i = 0; i <= 16; i++) await executor.execute('cua_screenshot', { displayId: String(i) });
    expect((await executor.execute('cua_screenshot', { displayId: '16' })).screenUnchanged).toBe(true);
    expect((await executor.execute('cua_screenshot', { displayId: '0' })).screenUnchanged).toBeUndefined();
    driver.screenshot.mockClear();
    const capture = driver.screenshot.getMockImplementation()!;
    driver.screenshot.mockImplementationOnce(capture).mockRejectedValueOnce(new Error('capture unavailable'));
    const result = await executor.execute('computer_act', { actions: [click, click], settleMs: 0 });
    expect(result).toMatchObject({ ok: true, completedSteps: 2, steps: [{ ok: true }, { changed: true }] });
    expect(driver.screenshot).toHaveBeenCalledTimes(4);
  });

  it('stops on the first unchanged frame without another capture, and passes JPEG through zoom', async () => {
    const { executor, driver } = mockHostDriver();
    driver.executeInput.mockResolvedValueOnce({});
    const result = await executor.execute('computer_act', { actions: [click, click], settleMs: 0 });
    expect(result).toMatchObject({ stoppedReason: 'no_visible_change', stoppedAtStep: 0, completedSteps: 1 });
    expect(driver.screenshot).toHaveBeenCalledTimes(2);
    await executor.execute('computer_zoom', { x: 0, y: 0, width: 10, height: 10, format: 'jpeg', quality: 91 });
    expect(driver.screenshot).toHaveBeenLastCalledWith(expect.objectContaining({ format: 'jpeg', quality: 91 }));
    expect(driver.cropAndScaleImage.mock.calls[0]?.[1]).toBe('image/jpeg');
  });

  it('overlaps observe probes, caches displays for five seconds and tolerates optional probe errors', async () => {
    vi.useFakeTimers();
    const { executor, driver } = mockHostDriver();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const capture = driver.screenshot.getMockImplementation()!;
    driver.screenshot.mockImplementationOnce(async (options) => { await gate; return capture(options); });
    driver.getActiveWindow.mockImplementationOnce(async () => { await gate; return null; });
    const pending = executor.execute('computer_observe', { includeUiTree: true });
    await Promise.resolve();
    expect(driver.screenshot).toHaveBeenCalledOnce();
    expect(driver.getActiveWindow).toHaveBeenCalledOnce();
    expect(driver.getUiTree).toHaveBeenCalledOnce();
    release();
    expect(await pending).toMatchObject({ ok: true, uiTree: { appName: 'test' } });
    await vi.advanceTimersByTimeAsync(4_999);
    await executor.execute('computer_observe');
    expect(driver.getUiTree).toHaveBeenCalledOnce();
    expect(driver.getDisplays).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(2);
    driver.getActiveWindow.mockRejectedValueOnce(new Error('window unavailable'));
    driver.getUiTree.mockRejectedValueOnce(new Error('tree unavailable'));
    expect(await executor.execute('computer_observe', { includeUiTree: true })).toMatchObject({
      ok: true, activeWindow: null, uiTree: { nodes: [] },
    });
    expect(driver.getDisplays).toHaveBeenCalledTimes(2);
    await executor.execute('computer_observe');
    expect(driver.getDisplays).toHaveBeenCalledTimes(3);
  });

  it.each(['computer_act', 'cua_batch'])('%s applies one adaptive or explicit settle before capture', async (action) => {
    vi.useFakeTimers();
    const { executor } = mockHostDriver();
    for (const [tool, settleMs, delayMs, duration] of [
      ['move', undefined, undefined, 0], ['wait', undefined, undefined, 5], ['click', undefined, undefined, 150],
      ['move', 27, undefined, 27], ['wait', 27, undefined, 32], ['click', 0, undefined, 0], ['click', undefined, 17, 17],
      ['click', 27, 0, 27], ['click', 27, 7, 27], ['click', 27, 37, 37],
    ] as const) {
      const args = { x: 1, y: 1, durationMs: 5 };
      const pending = executor.execute(action, { settleMs, ...(action === 'cua_batch'
        ? { steps: [{ tool, args, delayMs }] } : { action: tool, ...args, delayMs }) });
      await vi.advanceTimersByTimeAsync(500);
      expect(await pending).toMatchObject({ ok: true, durationMs: duration });
    }
  });

  it('cancels a batch settle immediately and keeps emergency and hotkey guards active', async () => {
    vi.useFakeTimers();
    const { executor, driver } = mockHostDriver();
    const pending = executor.execute('cua_batch', {
      steps: [{ tool: 'cua_click', args: { x: 1, y: 1 }, delayMs: 5000 }, { tool: 'cua_click', args: { x: 2, y: 2 } }],
    });
    await vi.advanceTimersByTimeAsync(1);
    executor.emergencyStop();
    expect(await pending).toMatchObject({ ok: false, stoppedReason: 'aborted', durationMs: 1 });
    expect(driver.screenshot).not.toHaveBeenCalled();
    expect((await executor.execute('computer_act', click)).ok).toBe(false);
    executor.resetEmergencyStop();
    const blocked = await executor.execute('computer_act', { action: 'hotkey', keys: ['cmd', 'q'], captureAfter: false });
    expect(blocked).toMatchObject({ ok: false, stoppedReason: 'step_error' });
    expect(driver.executeInput).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});
