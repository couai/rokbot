import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HOST_LOCAL_COMPUTER_ID, HostCuaExecutor } from '../src/box/host-cua-driver.js';
import type { HostOsDriver, HostScreenshotOutput } from '../src/box/host-os-drivers.js';
import {
  NATIVE_COMPUTER_TOOL_NAMES,
  resolveNormalizedCoordinates,
} from '../src/kernel/computer-tools.js';
import { isLongTaskToolName } from '../src/kernel/kernel.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

function makeMockDriver(): {
  driver: HostOsDriver;
  executeInput: ReturnType<typeof vi.fn>;
  screenshot: ReturnType<typeof vi.fn>;
  getUiTree: ReturnType<typeof vi.fn>;
  axPress: ReturnType<typeof vi.fn>;
  cropAndScaleImage: ReturnType<typeof vi.fn>;
} {
  const shot: HostScreenshotOutput = {
    bytes: Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de', 'hex'),
    contentType: 'image/png',
    width: 1440,
    height: 900,
    logicalWidth: 1440,
    logicalHeight: 900,
    scaleFactor: 2,
    displayId: 'display-1',
  };
  let shotSeq = 0;
  const screenshot = vi.fn(async (opts?: { format?: 'png' | 'jpeg'; quality?: number }) => ({
    ...shot,
    contentType: opts?.format === 'jpeg' ? 'image/jpeg' : 'image/png',
    bytes: Buffer.concat([shot.bytes, Buffer.from(`-${++shotSeq}`)]),
  }));
  const executeInput = vi.fn(async () => ({ method: 'mock' }));
  const getUiTree = vi.fn(async () => ({
    appName: 'Finder',
    windowTitle: 'Desktop',
    nodes: [{ role: 'AXButton', title: 'OK', x: 100, y: 200, width: 60, height: 24 }],
  }));
  const axPress = vi.fn(async () => ({ ok: true, pressed: true, role: 'AXButton', title: 'OK' }));
  const cropAndScaleImage = vi.fn(async (bytes: Buffer) => ({
    bytes,
    contentType: 'image/png',
    width: 1024,
    height: 640,
    cropApplied: true,
  }));

  const driver: HostOsDriver = {
    platform: 'darwin',
    getCapabilities: () => ({
      available: true,
      backend: 'macos',
      inputEngine: 'macos-cgevent',
    }),
    getDisplays: async () => [
      { id: 'display-1', name: 'Main', x: 0, y: 0, width: 1440, height: 900, scaleFactor: 2, isPrimary: true },
    ],
    getPermissions: async () => ({
      accessibility: 'granted',
      screenRecording: 'granted',
      platform: 'darwin',
      canPrompt: true,
    }),
    screenshot,
    listWindows: async () => [{ id: 'w1', title: 'Desktop', appName: 'Finder', x: 0, y: 0, width: 1440, height: 900, focused: true }],
    getActiveWindow: async () => ({ id: 'w1', title: 'Desktop', appName: 'Finder', x: 0, y: 0, width: 1440, height: 900, focused: true }),
    focusWindow: async () => true,
    launchApp: async (opts) => ({ launched: true, appName: opts.appName ?? 'App' }),
    getUiTree,
    axPress,
    cropAndScaleImage,
    executeInput,
    openUrl: async (url) => ({ ok: true, url }),
    clipboardGet: async () => ({ text: 'copied' }),
    clipboardSet: async () => ({ ok: true }),
  };
  return { driver, executeInput, screenshot, getUiTree, axPress, cropAndScaleImage };
}

describe('Native CUA v2 internalization & SOTA computer_* tools', () => {
  let tmpDir: string;
  let server: HostServer;
  let token: string;
  let userId: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-native-cua-v2-'));
    server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
    const setup = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);
    const paired = server.auth.pair(
      { deviceName: 'Desktop', platform: 'desktop', clientDeviceId: 'desk-v2', password: 'password123' },
      server.url,
    );
    token = paired.token;
    userId = setup.id;
  });

  afterEach(async () => {
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('registers the 6 first-class native computer_* tools (not plg_cua_driver_*) and toggles via /local/computers/cua/settings', async () => {
    const tools = server.kernel.tools.getToolsForAgent('main', { userId });
    const names = new Set(tools.map((t) => t.name));
    for (const nativeName of NATIVE_COMPUTER_TOOL_NAMES) {
      expect(names.has(nativeName)).toBe(true);
    }
    expect(tools.some((t) => t.name.startsWith('plg_cua_driver_'))).toBe(false);
    expect(isLongTaskToolName('computer_act')).toBe(true);
    expect(isLongTaskToolName('plg_cua_driver_screenshot')).toBe(true);

    // Disable globally via native endpoint
    const offRes = await fetch(`${server.url}/local/computers/cua/settings`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    expect(offRes.status).toBe(200);
    expect(((await offRes.json()) as { enabled: boolean }).enabled).toBe(false);

    const toolsWhenOff = server.kernel.tools.getToolsForAgent('main', { userId });
    expect(toolsWhenOff.some((t) => t.name === 'computer_observe')).toBe(false);

    // Legacy toggle endpoint still works transparently
    const onRes = await fetch(`${server.url}/local/plugins/marketplace/toggle`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pluginId: 'cua-driver', enabled: true }),
    });
    expect(onRes.status).toBe(200);
    expect(onRes.headers.get('X-RokBot-Deprecated')).toContain('/local/computers/cua/settings');
    expect(server.cuaRelay.isComputerControlEnabled()).toBe(true);
  });

  it('supports computer_observe, computer_zoom (normalized 0-999 + full-screen note), computer_act batch, ax_press, and emergency stop', async () => {
    const mock = makeMockDriver();
    const executor = new HostCuaExecutor({ osDriver: mock.driver });
    server.cuaRelay.setHostCuaProvider({
      isAvailable: () => true,
      getComputerDescriptor: () => ({
        id: HOST_LOCAL_COMPUTER_ID,
        label: 'Host Local',
        platform: 'darwin',
        connected: true,
        online: true,
        cuaEnabled: true,
        cuaReady: !executor.isEmergencyStopped(),
        capabilities: ['cua', 'cua-v2', 'screen', 'input', 'accessibility', 'host-local'],
        displays: [{ id: 'display-1', name: 'Main', x: 0, y: 0, width: 1440, height: 900, scaleFactor: 2, isPrimary: true }],
        permissions: { accessibility: 'granted', screenRecording: 'granted', platform: 'darwin', canPrompt: true },
        tools: [],
        appVersion: null,
        updateChannel: null,
        updateState: 'idle',
        updateProgress: 0,
        latestVersion: null,
        updateError: null,
        updateUpdatedAtMs: null,
        lastSeenAtMs: Date.now(),
      }),
      execute: (action, args, timeoutMs) => executor.execute(action, args, timeoutMs),
      emergencyStop: (reason) => executor.emergencyStop(reason),
      resetEmergencyStop: () => executor.resetEmergencyStop(),
    });

    // 1. Coordinate conversion helper
    expect(
      resolveNormalizedCoordinates(500, 500, 'normalized', { x: 0, y: 0, width: 1440, height: 900 }),
    ).toEqual({ x: 720, y: 450 });

    // 2. computer_observe with UI tree
    const obs = await server.kernel.tools.execute(
      'main',
      userId,
      'computer_observe',
      { computerId: HOST_LOCAL_COMPUTER_ID, includeUiTree: true, shareToChat: false },
    );
    expect(obs.isError).toBe(false);
    expect(obs.visionAttachments?.length).toBe(1);
    expect(mock.getUiTree).toHaveBeenCalledTimes(1);

    // 3. computer_zoom with normalized coords + full-screen coordinate reminder
    const zoom = await server.kernel.tools.execute(
      'main',
      userId,
      'computer_zoom',
      { computerId: HOST_LOCAL_COMPUTER_ID, x: 500, y: 500, width: 200, height: 200, coordinateSpace: 'normalized' },
    );
    expect(zoom.isError).toBe(false);
    expect(mock.cropAndScaleImage).toHaveBeenCalledTimes(1);
    expect(zoom.visionAttachments?.[0]?.observationNote).toContain('FULL-SCREEN');

    // 4. computer_act with batch actions, normalized coords, intent, and ax_press
    const act = await server.kernel.tools.execute(
      'main',
      userId,
      'computer_act',
      {
        computerId: HOST_LOCAL_COMPUTER_ID,
        coordinateSpace: 'normalized',
        actions: [
          { action: 'click', x: 500, y: 500, intent: 'Click center button' },
          { action: 'ax_press', role: 'AXButton', title: 'OK', intent: 'Press OK via AX' },
        ],
      },
    );
    expect(act.isError).toBe(false);
    expect(mock.executeInput).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'mouseClick', x: 720, y: 450 }),
    );
    expect(mock.axPress).toHaveBeenCalledWith(
      expect.objectContaining({ role: 'AXButton', title: 'OK' }),
    );

    // 5. safetyDecision: 'require_confirmation' always forces user approval
    const review = server.kernel.tools.checkAutoReview('main', userId, 'computer_act', {
      computerId: HOST_LOCAL_COMPUTER_ID,
      actions: [{ action: 'click', x: 10, y: 10, safetyDecision: 'require_confirmation' }],
    });
    expect(review.required).toBe(true);
    expect(review.reason).toContain('safetyDecision');

    // 6. Emergency stop via HTTP endpoint blocks actions until reset
    const stopRes = await fetch(`${server.url}/local/computers/${HOST_LOCAL_COMPUTER_ID}/cua/stop`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'test-stop' }),
    });
    expect(stopRes.status).toBe(200);
    const blocked = await executor.execute('cua_click', { x: 10, y: 10 });
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toContain('emergency stop');

    const resetRes = await fetch(`${server.url}/local/computers/${HOST_LOCAL_COMPUTER_ID}/cua/reset-stop`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(resetRes.status).toBe(200);
    const recovered = await executor.execute('cua_click', { x: 10, y: 10 });
    expect(recovered.ok).toBe(true);
  });

  it('transparently translates native computer_act onto legacy desktop computers without cua-v2 capability', async () => {
    server.cuaRelay.registerComputer(
      {
        id: 'legacy-mac',
        label: 'Legacy Mac',
        platform: 'darwin',
        cuaEnabled: true,
        cuaReady: true,
        capabilities: ['cua', 'screen', 'input'],
        displays: [{ id: 'd1', name: 'Main', x: 0, y: 0, width: 1000, height: 1000, scaleFactor: 1, isPrimary: true }],
      },
      userId,
    );

    const execPromise = server.kernel.tools.execute(
      'main',
      userId,
      'computer_act',
      {
        computerId: 'legacy-mac',
        coordinateSpace: 'normalized',
        actions: [{ action: 'click', x: 500, y: 250 }],
      },
    );

    await new Promise((r) => setTimeout(r, 30));
    const pending = server.cuaRelay.pullPending('legacy-mac');
    expect(pending).toHaveLength(1);
    expect(pending[0]!.action).toBe('cua_click');
    expect(pending[0]!.args.x).toBe(500);
    expect(pending[0]!.args.y).toBe(250);

    server.cuaRelay.submitResult('legacy-mac', pending[0]!.requestId, { ok: true, action: 'cua_click' });
    const out = await execPromise;
    expect(out.isError).toBe(false);
  });

  it('strips dataUrl from CuaRelay/ToolRunner outputs, wakes long-poll pending immediately, caches displays across cua_act steps, and exposes computerUse scenario', async () => {
    const { ScenarioKeySchema } = await import('@rokbot/protocol');
    expect(ScenarioKeySchema.options).toContain('computerUse');

    // 1. Register a v2 desktop and verify HTTP long-poll wakes immediately (<300ms) when command is dispatched
    server.cuaRelay.registerComputer(
      {
        id: 'lp-desk',
        label: 'LP Desk',
        platform: 'darwin',
        cuaEnabled: true,
        cuaReady: true,
        capabilities: ['cua', 'cua-v2', 'screen', 'input'],
        displays: [{ id: 'd1', name: 'Main', x: 0, y: 0, width: 1440, height: 900, scaleFactor: 1, isPrimary: true }],
      },
      userId,
    );

    const t0 = Date.now();
    const pollPromise = fetch(`${server.url}/local/computers/lp-desk/cua/pending?waitMs=5000`, {
      headers: { Authorization: `Bearer ${token}` },
    }).then((r) => r.json() as Promise<{ commands: Array<{ requestId: string }> }>);

    await new Promise((r) => setTimeout(r, 40));
    const execPromise = server.kernel.tools.execute('main', userId, 'computer_observe', {
      computerId: 'lp-desk',
      shareToChat: false,
    });
    const polled = await pollPromise;
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(polled.commands).toHaveLength(1);

    const tinyPng = Buffer.from(
      '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de',
      'hex',
    ).toString('base64');
    server.cuaRelay.submitResult('lp-desk', polled.commands[0]!.requestId, {
      ok: true,
      action: 'cua_observe',
      screenshotBase64: tinyPng,
      dataUrl: `data:image/png;base64,${tinyPng}`,
      mimeType: 'image/png',
      width: 1440,
      height: 900,
    });
    const obsOut = await execPromise;
    expect(obsOut.isError).toBe(false);
    expect((obsOut.output as Record<string, unknown>).screenshotBase64).toBeUndefined();
    expect((obsOut.output as Record<string, unknown>).dataUrl).toBeUndefined();

    // 2. HostCuaExecutor caches getDisplays() once across multi-step cua_act
    const mock = makeMockDriver();
    const getDisplaysSpy = vi.spyOn(mock.driver, 'getDisplays');
    const executor = new HostCuaExecutor({ osDriver: mock.driver });
    const actRes = await executor.execute('cua_act', {
      coordinateSpace: 'normalized',
      settleMs: 0,
      actions: [
        { action: 'click', x: 100, y: 100 },
        { action: 'click', x: 200, y: 200 },
        { action: 'scroll', x: 300, y: 300, direction: 'down', amount: 2 },
      ],
    });
    expect(actRes.ok).toBe(true);
    expect(actRes.mimeType).toBe('image/jpeg');
    expect(mock.screenshot).toHaveBeenCalledWith(
      expect.objectContaining({ format: 'jpeg', quality: 80 }),
    );
    expect(getDisplaysSpy).toHaveBeenCalledTimes(1);
    expect(mock.executeInput).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'mouseScroll', deltaX: 0, deltaY: -240 }),
    );

    // 3. PromptAssembler includes CUA playbook across remote and none box modes
    const speaker = server.db.getAgentRecord('main')!;
    const remotePrompt = server.kernel.prompts.assemble({
      role: 'parent',
      speaker,
      conversation: speaker,
      userId,
      boxMode: 'remote',
      boxAvailable: true,
    });
    expect(remotePrompt.prompt).toContain('Fast & accurate desktop control (CUA playbook)');
    const nonePrompt = server.kernel.prompts.assemble({
      role: 'parent',
      speaker,
      conversation: speaker,
      userId,
      boxMode: 'none',
    });
    expect(nonePrompt.prompt).toContain('Fast & accurate desktop control (CUA playbook)');

    // 4. box_gui_action batch actions[] executes steps and attaches post-action vision screenshot
    const mockBoxClient = {
      screenInfo: async () => ({ display: ':1', width: 1000, height: 1000 }),
      windowAction: vi.fn(async () => ({ ok: true })),
      screenshot: vi.fn(async (format: 'png' | 'jpeg' = 'jpeg') => ({
        bytes: Buffer.from(tinyPng, 'base64'),
        contentType: format === 'jpeg' ? 'image/jpeg' : 'image/png',
        width: 1000,
        height: 1000,
        logicalWidth: 1000,
        logicalHeight: 1000,
        scaleFactor: 1,
      })),
    };
    const ensureSpy = vi
      .spyOn(server.kernel.tools as unknown as { ensureBoxClient: () => Promise<unknown> }, 'ensureBoxClient')
      .mockResolvedValue(mockBoxClient);
    try {
      const batchRes = await server.kernel.tools.execute('main', userId, 'box_gui_action', {
        coordinateSpace: 'normalized',
        settleMs: 0,
        actions: [
          { action: 'click', x: 500, y: 250 },
          { action: 'type', text: 'rokbot' },
        ],
      });
      expect(batchRes.isError).toBe(false);
      expect(mockBoxClient.windowAction).toHaveBeenCalledWith(
        '/v1/mouse/click',
        expect.objectContaining({ x: 500, y: 250 }),
      );
      expect(mockBoxClient.windowAction).toHaveBeenCalledWith(
        '/v1/keyboard/type',
        expect.objectContaining({ text: 'rokbot' }),
      );
      expect(mockBoxClient.screenshot).toHaveBeenCalledWith('jpeg', 80, 1);
      expect(batchRes.visionAttachments).toHaveLength(1);
    } finally {
      ensureSpy.mockRestore();
    }
  });
});
