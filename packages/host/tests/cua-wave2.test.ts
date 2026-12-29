import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { HostCuaExecutor } from '../src/box/host-cua-driver.js';
import { compactUiTree, type HostOsDriver } from '../src/box/host-os-drivers.js';
import { execBoxCuaTool } from '../src/kernel/tools/exec-box-cua.js';
import { createHostServer } from '../src/server/app.js';
import { sha256Hex } from '../src/util/ids.js';

describe('CUA UI tree compaction', () => {
  it('keeps AX, UIA and AT-SPI controls, explicit actions, labels and original targeting metadata', () => {
    const controls = [
      { role: 'AXButton', id: 8, width: 0, height: 0, cx: 65, cy: 22 },
      { role: 'ControlType.Edit' }, { role: 'AXTextField' }, { role: 'input' },
      { role: 'AXLink' }, { role: 'ControlType.Hyperlink' }, { role: 'menu item' },
      { role: 'AXMenuBar' }, { role: 'ControlType.TabItem' }, { role: 'page tab' },
      { role: 'menuitemcheckbox' }, { role: 'menuitemradio' }, { role: 'custom', actionable: true },
      { role: 'check box', value: false }, { role: 'AXSlider', value: 0 },
      { role: 'AXGroup', actions: ['AXPress'] }, { role: 'custom', focusable: true },
      { role: 'AXStaticText', value: 'Message', width: 0 }, { role: 'label', label: 'Status' },
    ];
    const nodes = [
      { role: 'AXGroup', title: '   ', width: 10, height: 20 },
      { role: 'ControlType.Pane', title: 'invisible', width: 0 },
      { role: 'image', description: 'icon', height: -5 },
      { role: 'separator' }, { role: 'AXStaticText', value: '  ' },
      ...controls,
    ];
    const input = { appName: 'Notes', windowTitle: '编辑', nodes };
    const original = structuredClone(input);
    const result = compactUiTree(input);
    expect(result.tree).toEqual({ ...input, nodes: controls });
    expect(result.rawNodeCount).toBe(nodes.length);
    expect(result.prunedNodes).toBe(5);
    expect(result.rawNodeBytes).toBe(Buffer.byteLength(JSON.stringify(nodes)));
    expect(result.compactNodeBytes).toBe(Buffer.byteLength(JSON.stringify(controls)));
    expect(input).toEqual(original);
  });

  it('deduplicates normalized fields, safely caps unicode text and preserves children of empty containers', () => {
    const result = compactUiTree({ nodes: [
      { role: 'AXGroup', children: [
        { role: 'AXButton', title: '  Save  \n as ', description: 'Save as', value: ' Save as ', id: 9 },
        { role: 'text', value: '123456😀' + 'x'.repeat(2_000) },
        { role: 'AXGroup' },
      ] },
    ] }, { maxTextLength: 8 });
    expect(result.tree.nodes).toEqual([
      { role: 'AXButton', title: 'Save as', id: 9 },
      { role: 'text', value: '123456…' },
    ]);
    expect(result).toMatchObject({ rawNodeCount: 4, prunedNodes: 2 });
  });

  it('exposes byte and node counts beside a direct tree and an otherwise unchanged observation tree', async () => {
    const tree = { appName: 'Editor', windowTitle: 'Test', nodes: [
      { role: 'AXGroup' }, { role: 'textbox', title: '  搜索  ', description: '搜索' },
    ] };
    const driver = {
      getDisplays: async () => [],
      getActiveWindow: async () => null,
      getUiTree: vi.fn(async () => tree),
      screenshot: async () => ({
        bytes: Buffer.alloc(12), contentType: 'image/png', displayId: 'A',
        width: 1, height: 1, logicalWidth: 1, logicalHeight: 1, scaleFactor: 1,
      }),
    } satisfies Partial<HostOsDriver>;
    const executor = new HostCuaExecutor({ osDriver: driver as unknown as HostOsDriver });
    const nodes = [{ role: 'textbox', title: '搜索' }];
    const metrics = {
      rawNodeCount: 2, prunedNodes: 1,
      rawNodeBytes: Buffer.byteLength(JSON.stringify(tree.nodes)),
      compactNodeBytes: Buffer.byteLength(JSON.stringify(nodes)),
    };
    expect(await executor.execute('cua_ui_tree', {})).toMatchObject({ ok: true, ...metrics, nodes });
    const observed = await executor.execute('computer_observe', { includeUiTree: true });
    expect(observed).toMatchObject({ ok: true, ...metrics });
    expect(observed.uiTree).toEqual({ ...tree, nodes });
    expect(await executor.execute('computer_observe', {})).not.toHaveProperty('rawNodeCount');
    expect(driver.getUiTree).toHaveBeenCalledTimes(2);
  });

  it('compacts paired desktop observations without duplicating the raw tree in metadata', async () => {
    const dataDir = fs.mkdtempSync(path.join(process.cwd(), '.cua-ui-tree-'));
    const server = createHostServer({ dataDir, port: 0, forceDemoLlm: true });
    onTestFinished(async () => {
      await server.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });
    const relay = server.cuaRelay;
    const { id } = relay.registerComputer({ id: 'paired-desktop' });
    const pending = relay.dispatchCommand(id, 'cua_observe', { includeUiTree: true });
    const [command] = relay.pullPending(id);
    const uiTree = { windowTitle: 'Desktop', nodes: [{ role: 'AXGroup' }, { role: 'AXButton' }] };
    relay.submitResult(id, command!.requestId, { uiTree, metadata: { uiTree, screen: 1 } });
    const result = await pending;
    expect(result.uiTree).toEqual({ windowTitle: 'Desktop', nodes: [{ role: 'AXButton' }] });
    expect(result.metadata).toEqual({ screen: 1 });
    expect(result).toMatchObject({ rawNodeCount: 2, prunedNodes: 1 });
  });
});

function fixture(changeAt = Infinity) {
  const first = Buffer.alloc(512 * 1024, 32);
  const second = Buffer.alloc(first.length, 192);
  const driver = {
    getDisplays: async () => [],
    getActiveWindow: async () => null,
    executeInput: vi.fn(async () => ({})),
    screenshot: vi.fn(async ({ displayId = 'main' }: { displayId?: string } = {}) => ({
      bytes: performance.now() >= changeAt ? second : first,
      contentType: 'image/png', displayId,
      width: 800, height: 600, logicalWidth: 800, logicalHeight: 600, scaleFactor: 1,
    })),
  } satisfies Partial<HostOsDriver>;
  return { driver, first, second, executor: new HostCuaExecutor({ osDriver: driver as unknown as HostOsDriver }) };
}

describe('CUA conditional transport', () => {
  it('encodes full default and mismatched responses, skipping the encoder only on a matching hash', async () => {
    const { executor, first } = fixture();
    const base64 = first.toString('base64');
    expect(base64).toHaveLength(699_052);
    const encode = vi.spyOn(first, 'toString');
    const initial = await executor.execute('cua_screenshot');
    expect(initial.screenshotBase64).toBe(base64);
    expect(initial.screenHash).toBe(sha256Hex(first).slice(0, 16));
    encode.mockClear();
    const repeated = await executor.execute('computer_observe', { ifNoneMatchHash: initial.screenHash });
    expect(repeated).toMatchObject({ ok: true, screenUnchanged: true, screenHash: initial.screenHash, width: 800 });
    expect(repeated).not.toHaveProperty('screenshotBase64');
    expect(encode).not.toHaveBeenCalled();
    expect((await executor.execute('cua_screenshot')).screenshotBase64).toBe(base64);
    const miss = await executor.execute('cua_screenshot', { ifNoneMatchHash: 'stale' });
    expect(miss.screenshotBase64).toBe(base64);
    expect(miss).not.toHaveProperty('screenUnchanged');
    expect(encode).toHaveBeenCalledTimes(2);
  });

  it('reuses only scoped local attachments and recovers deleted files without encoding or repeating input', async () => {
    const dataDir = fs.mkdtempSync(path.join(process.cwd(), '.cua-wave2-'));
    const server = createHostServer({ dataDir, port: 0, forceDemoLlm: true });
    onTestFinished(async () => {
      await server.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });
    const userId = server.auth.setupFirstRun({ password: 'password123' }).id;
    const { executor, first, driver } = fixture();
    const encode = vi.spyOn(first, 'toString');
    server.cuaRelay.setHostCuaProvider({
      isAvailable: () => true,
      getComputerDescriptor: () => null,
      execute: executor.execute.bind(executor),
    });
    const save = vi.spyOn(server.kernel.tools, 'saveImageAttachment');
    const run = (agent = 'main', displayId?: string, computerId?: string) =>
      execBoxCuaTool(server.kernel.tools, agent, userId, 'main', 'computer_act', {
        action: 'click', x: 2, y: 2, settleMs: 0, displayId, computerId, shareToChat: true,
      });
    const initial = (await run())!;
    const file = initial.imageAttachment!.path;
    const repeated = (await run('main', 'main', 'host-local'))!;
    expect(repeated.output).toMatchObject({ screenUnchanged: true, attachmentPath: file, attachedToVision: true });
    expect(repeated.visionAttachments).toEqual(initial.visionAttachments);
    expect(save).toHaveBeenCalledOnce();
    expect((await run('other'))!.output).not.toHaveProperty('screenUnchanged');
    expect((await run('main', 'other'))!.output).not.toHaveProperty('screenUnchanged');
    fs.unlinkSync(file);
    const replaced = (await run())!;
    expect(replaced.imageAttachment!.path).not.toBe(file);
    expect(fs.readFileSync(replaced.imageAttachment!.path).equals(first)).toBe(true);
    expect(save).toHaveBeenCalledTimes(4);
    expect(driver.executeInput).toHaveBeenCalledTimes(5);
    expect(driver.screenshot).toHaveBeenCalledTimes(5);
    expect(encode).not.toHaveBeenCalledWith('base64');
  });
});

describe('CUA adaptive change polling', () => {
  afterEach(() => { vi.useRealTimers(); });
  const click = { action: 'click', x: 1, y: 1, expectChange: true };
  const step = { tool: 'cua_click', args: { x: 1, y: 1 }, expectChange: true };

  it.each(['cua_act', 'cua_batch'])('%s captures at 40, 120 and 150 ms and stops at the first visible change', async (action) => {
    for (const [changeAt, durationMs, shots] of [[1, 40, 2], [55, 120, 3], [145, 150, 4], [Infinity, 150, 4]] as const) {
      vi.useFakeTimers();
      const { executor, driver, first, second } = fixture(changeAt);
      const changed = changeAt !== Infinity;
      const pending = executor.execute(action, action === 'cua_act'
        ? { actions: changed ? [click] : [click, click] }
        : { steps: changed ? [step] : [step, step] });
      await vi.advanceTimersByTimeAsync(200);
      const result = await pending;
      expect(result).toMatchObject({
        ok: true, stoppedReason: changed ? 'completed' : 'no_visible_change', durationMs,
        completedSteps: 1, steps: [{ changed }],
      });
      expect(result.screenHash).toBe(sha256Hex(changed ? second : first).slice(0, 16));
      expect(driver.screenshot).toHaveBeenCalledTimes(shots);
      expect(driver.executeInput).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
    }
  });

  it.each([[0, 0, 0], [17, undefined, 17], [150, 91, 91], [37, 180, 180], [120, 6_000, 5_000]])(
    'honors the settle budget %s and explicit delay %s', async (settleMs, delayMs, expected) => {
      vi.useFakeTimers();
      const { executor, driver } = fixture(1);
      const pending = executor.execute('computer_act', { ...click, settleMs, delayMs });
      await vi.advanceTimersByTimeAsync(5_001);
      expect(await pending).toMatchObject({ ok: true, durationMs: expected });
      expect(driver.screenshot).toHaveBeenCalledTimes(2);
    },
  );

  it('aborts between polls without a final screenshot or subsequent input', async () => {
    vi.useFakeTimers();
    const { executor, driver } = fixture();
    const controller = new AbortController();
    const pending = executor.execute('cua_batch', { steps: [step, step] }, 15_000, { signal: controller.signal });
    await vi.advanceTimersByTimeAsync(52);
    controller.abort();
    const result = await pending;
    expect(result).toMatchObject({ ok: false, durationMs: 52, stoppedReason: 'aborted', stoppedAtStep: 0 });
    expect(result).not.toHaveProperty('screenshotBase64');
    expect(driver.screenshot).toHaveBeenCalledTimes(2);
    expect(driver.executeInput).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not wait for an in-flight OS probe to resolve after emergency stop', async () => {
    vi.useFakeTimers();
    const { executor, driver } = fixture();
    const capture = driver.screenshot.getMockImplementation()!;
    driver.screenshot.mockImplementationOnce(capture).mockImplementationOnce(() => new Promise(() => {}));
    const pending = executor.execute('cua_act', { actions: [click, click] });
    await vi.advanceTimersByTimeAsync(41);
    expect(driver.screenshot).toHaveBeenCalledTimes(2);
    executor.emergencyStop();
    expect(await pending).toMatchObject({ ok: false, durationMs: 41, stoppedReason: 'aborted', stoppedAtStep: 0 });
    expect(driver.executeInput).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});
