import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostCuaExecutor } from '../src/box/host-cua-driver.js';
import type { HostOsDriver } from '../src/box/host-os-drivers.js';
import {
  isTryCuaToolBlocked,
  isTryCuaToolReadOnly,
  TryCuaDriverClient,
} from '../src/box/trycua-driver-client.js';
import { isReadOnlyComputerDriverArgs } from '../src/kernel/computer-tools.js';
import { CUA_DRIVER_BACKGROUND_PLAYBOOK, PromptAssembler } from '../src/kernel/prompt-assembler.js';
import { createHostServer } from '../src/server/app.js';

function createFakeMcpSpawn(
  handler: (
    msg: Record<string, unknown>,
    args: string[],
    reply: (obj: Record<string, unknown>) => void,
  ) => void,
): typeof spawn {
  return ((_bin: string, args: string[]) => {
    const proc = new EventEmitter() as EventEmitter & {
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
      kill: () => boolean;
      killed: boolean;
    };
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.killed = false;
    proc.kill = () => {
      proc.killed = true;
      queueMicrotask(() => proc.emit('exit', 0, 'SIGTERM'));
      return true;
    };

    const reply = (obj: Record<string, unknown>) => {
      proc.stdout.write(`${JSON.stringify(obj)}\n`);
    };

    let buf = '';
    proc.stdin.on('data', (chunk) => {
      buf += String(chunk);
      let nl = buf.indexOf('\n');
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        nl = buf.indexOf('\n');
        if (!line) continue;
        handler(JSON.parse(line) as Record<string, unknown>, args, reply);
      }
    });
    return proc as unknown as ReturnType<typeof spawn>;
  }) as typeof spawn;
}

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeFakeOsDriver(withTryCua: boolean): HostOsDriver {
  return {
    platform: 'darwin',
    hasTryCuaDriver: withTryCua,
    getCapabilities: () => ({
      available: true,
      backend: 'macos',
      inputEngine: 'macos-cgevent',
      hasTryCuaDriver: withTryCua,
    }),
    ...(withTryCua
      ? {
          callTryCuaDriver: vi.fn(async (tool: string) => {
            if (tool === 'get_desktop_state') {
              return {
                ok: true,
                tool,
                text: 'desktop screenshot 400x300',
                structured: {
                  screenshot_width: 400,
                  screenshot_height: 300,
                  screen_width: 1600,
                  screen_height: 1200,
                },
                screenshotBase64:
                  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
                mimeType: 'image/png' as const,
                width: 400,
                height: 300,
                logicalWidth: 1600,
                logicalHeight: 1200,
              };
            }
            return { ok: true, tool, structured: { windows: [] } };
          }),
        }
      : {}),
    getDisplays: async () => [{ id: '1', name: 'Main', x: 0, y: 0, width: 1440, height: 900, scaleFactor: 2, isPrimary: true }],
    getPermissions: async () => ({ accessibility: 'granted', screenRecording: 'granted', platform: 'darwin', canPrompt: false }),
    screenshot: async () => ({
      bytes: Buffer.from(''),
      contentType: 'image/png',
      width: 1440,
      height: 900,
      logicalWidth: 1440,
      logicalHeight: 900,
      scaleFactor: 1,
      displayId: '1',
    }),
    listWindows: async () => [],
    getActiveWindow: async () => null,
    focusWindow: async () => true,
    launchApp: async () => ({ launched: true, appName: 'App' }),
    getUiTree: async () => ({ appName: '', windowTitle: '', nodes: [] }),
    executeInput: async () => ({}),
    openUrl: async (url) => ({ ok: true, url }),
    clipboardGet: async () => ({ text: '' }),
    clipboardSet: async () => ({ ok: true }),
  };
}

describe('trycua-driver integration (host)', () => {
  it('parity client supports list_tools, image extraction, and blocks install_extension', async () => {
    expect(isTryCuaToolBlocked('install_extension')).toBe(true);
    expect(isTryCuaToolReadOnly('list_windows')).toBe(true);
    expect(isReadOnlyComputerDriverArgs({ tool: 'get_window_state', args: { pid: 1 } })).toBe(true);
    expect(isReadOnlyComputerDriverArgs({ tool: 'run_steps', args: { steps: [] } })).toBe(false);

    const client = new TryCuaDriverClient('/fake/cua-driver', {
      spawnImpl: createFakeMcpSpawn((msg, _args, reply) => {
        if (msg.method === 'initialize') {
          reply({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18' } });
        } else if (msg.method === 'tools/list') {
          reply({
            jsonrpc: '2.0',
            id: msg.id,
            result: { tools: [{ name: 'list_windows' }, { name: 'install_extension' }] },
          });
        } else if (msg.method === 'tools/call') {
          reply({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              content: [{ type: 'image', mimeType: 'image/png', data: 'AAAA' }],
              structuredContent: { screenshot_width: 10, screenshot_height: 10 },
            },
          });
        }
      }),
    });
    try {
      const blocked = await client.callTool('install_extension', {});
      expect(blocked.ok).toBe(false);
      const list = await client.listTools();
      expect(list.map((t) => t.name)).toEqual(['list_windows']);
      const res = await client.callTool('list_windows', {});
      expect(res.ok).toBe(true);
      expect(res.screenshotBase64).toBe('AAAA');
    } finally {
      client.dispose();
    }
  });

  it('compacts structured AX arrays while preserving opaque driver output and image sanitization', async () => {
    const structuredContent = {
      ui_tree: [{ role: 'AXGroup' }, { role: 'AXButton', id: 3, title: '   Save  ' }] as unknown,
      screenshotBase64: 'duplicate', screen_width: 1440,
    };
    const client = new TryCuaDriverClient('/fake/cua-driver', {
      spawnImpl: createFakeMcpSpawn((msg, _args, reply) => {
        if (msg.id === undefined) return;
        const result = msg.method === 'tools/call' ? { structuredContent } : { tools: [{ name: 'get_window_state' }] };
        reply({ jsonrpc: '2.0', id: msg.id, result });
      }),
    });
    try {
      const res = await client.callTool('get_window_state', {});
      expect(res.structured).toMatchObject({
        ui_tree: [{ role: 'AXButton', id: 3, title: 'Save' }], rawNodeCount: 2, prunedNodes: 1,
      });
      expect(res.structured).not.toHaveProperty('screenshotBase64');
      structuredContent.ui_tree = 'opaque AX representation';
      const opaque = await client.callTool('get_window_state', {});
      expect(opaque.structured).toEqual({ ui_tree: 'opaque AX representation', screen_width: 1440 });
    } finally {
      client.dispose();
    }
  });

  it('HostCuaExecutor executes cua_driver_call and rejects blocked tools', async () => {
    const executor = new HostCuaExecutor({ osDriver: makeFakeOsDriver(true) });
    expect(executor.hasTryCuaDriver()).toBe(true);

    const shot = await executor.execute('computer_driver', { tool: 'get_desktop_state', args: {} });
    expect(shot.ok).toBe(true);
    expect(shot.screenshotBase64).toBeTruthy();

    const blocked = await executor.execute('cua_driver_call', { tool: 'install_extension' });
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toContain('blocked');

    const unavailable = new HostCuaExecutor({ osDriver: makeFakeOsDriver(false) });
    expect(unavailable.hasTryCuaDriver()).toBe(false);
    const missing = await unavailable.execute('computer_driver', { tool: 'list_windows' });
    expect(missing.ok).toBe(false);
    expect(missing.error).toContain('not installed');
  });

  it('gates computer_driver tool spec by capability, attaches vision frames, and injects playbook conditionally', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-host-trycua-'));
    tempDirs.push(dir);
    const server = createHostServer({ dataDir: dir, port: 0, forceDemoLlm: true });
    const setup = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    const userId = setup.id;
    const executor = new HostCuaExecutor({ osDriver: makeFakeOsDriver(true) });

    let advertiseTryCua = false;
    server.cuaRelay.setHostCuaProvider({
      isAvailable: () => true,
      getComputerDescriptor: () => ({
        id: 'host-local',
        label: 'Host',
        hostname: 'mac',
        platform: 'darwin',
        arch: 'arm64',
        connected: true,
        online: true,
        cuaEnabled: true,
        cuaReady: true,
        capabilities: advertiseTryCua
          ? ['cua', 'cua-v2', 'trycua-driver', 'background-cua']
          : ['cua', 'cua-v2'],
        displays: [],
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
    });

    try {
      const agent = server.db.getAgentRecord('main')!;
      expect(server.cuaRelay.hasCapability('trycua-driver', userId, 'admin')).toBe(false);
      expect(
        server.kernel.tools.getToolsForAgent('main', { userId }).some((s) => s.name === 'computer_driver'),
      ).toBe(false);

      advertiseTryCua = true;
      expect(server.cuaRelay.hasCapability('trycua-driver', userId, 'admin')).toBe(true);
      expect(
        server.kernel.tools.getToolsForAgent('main', { userId }).some((s) => s.name === 'computer_driver'),
      ).toBe(true);

      const execRes = await server.kernel.tools.execute(
        'main',
        userId,
        'computer_driver',
        { computerId: 'host-local', tool: 'get_desktop_state', args: {} },
        { conversationAgentId: 'main', hostApproved: true },
      );
      expect(execRes.isError).toBe(false);
      expect(execRes.visionAttachments).toHaveLength(1);
      const out = execRes.output as Record<string, unknown>;
      expect(out.attachedToVision).toBe(true);
      expect(out.screenshotBase64).toBeUndefined();
      expect(out.dataUrl).toBeUndefined();

      const assembler = new PromptAssembler(server.db);
      const withoutPlaybook = assembler.assemble({
        role: 'parent',
        speaker: agent,
        conversation: agent,
        userId,
        tryCuaDriverAvailable: false,
      });
      expect(withoutPlaybook.prompt).not.toContain(CUA_DRIVER_BACKGROUND_PLAYBOOK);

      const withPlaybook = assembler.assemble({
        role: 'parent',
        speaker: agent,
        conversation: agent,
        userId,
        tryCuaDriverAvailable: true,
      });
      expect(withPlaybook.prompt).toContain(CUA_DRIVER_BACKGROUND_PLAYBOOK);
    } finally {
      await server.stop();
    }
  });
});
