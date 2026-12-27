import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElectronPlatformAdapter, CuaDriver } from '../src/main/cua-driver.js';
import { LocalPermissionStore } from '../src/main/local-permissions.js';
import {
  isTryCuaToolBlocked,
  isTryCuaToolReadOnly,
  TryCuaDriverClient,
} from '../src/main/trycua-driver-client.js';

interface FakeSpawnRecord {
  bin: string;
  args: string[];
  killCount: number;
  requests: Array<Record<string, unknown>>;
}

function createFakeMcpSpawn(
  handler: (
    msg: Record<string, unknown>,
    args: string[],
    reply: (obj: Record<string, unknown>) => void,
    crash: (code?: number) => void,
  ) => void,
): { spawnImpl: typeof spawn; records: FakeSpawnRecord[] } {
  const records: FakeSpawnRecord[] = [];
  const spawnImpl = ((bin: string, args: string[]) => {
    const rec: FakeSpawnRecord = { bin, args: [...args], killCount: 0, requests: [] };
    records.push(rec);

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
      if (proc.killed) return true;
      proc.killed = true;
      rec.killCount += 1;
      queueMicrotask(() => proc.emit('exit', 0, 'SIGTERM'));
      return true;
    };

    const reply = (obj: Record<string, unknown>) => {
      proc.stdout.write(`${JSON.stringify(obj)}\n`);
    };
    const crash = (code = 1) => {
      proc.killed = true;
      proc.emit('exit', code, null);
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
        const msg = JSON.parse(line) as Record<string, unknown>;
        rec.requests.push(msg);
        handler(msg, rec.args, reply, crash);
      }
    });

    return proc as unknown as ReturnType<typeof spawn>;
  }) as typeof spawn;

  return { spawnImpl, records };
}

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('TryCuaDriverClient (desktop)', () => {
  it('classifies blocked and read-only tools accurately (including packed v0.87 tools)', () => {
    expect(isTryCuaToolBlocked('install_extension')).toBe(true);
    expect(isTryCuaToolBlocked('start_recording')).toBe(true);
    expect(isTryCuaToolBlocked('set_config')).toBe(true);
    expect(isTryCuaToolBlocked('list_windows')).toBe(false);

    expect(isTryCuaToolReadOnly('list_windows')).toBe(true);
    expect(isTryCuaToolReadOnly('get_window_state')).toBe(true);
    expect(isTryCuaToolReadOnly('click')).toBe(false);
    expect(isTryCuaToolReadOnly('run_steps')).toBe(false);

    expect(isTryCuaToolReadOnly('computer', {})).toBe(true);
    expect(isTryCuaToolReadOnly('computer', { actions: [{ type: 'click' }] })).toBe(false);
    expect(isTryCuaToolReadOnly('apps', {})).toBe(true);
    expect(isTryCuaToolReadOnly('apps', { launch: 'Calculator' })).toBe(false);
    expect(isTryCuaToolReadOnly('browser', { query: 'hello' })).toBe(true);
    expect(isTryCuaToolReadOnly('browser', { steps: [{ tab: 1 }] })).toBe(false);
  });

  it('handshakes, handles v0.87 packed-tool restart with --legacy-mcp, caches list_tools/describe_tool', async () => {
    const { spawnImpl, records } = createFakeMcpSpawn((msg, args, reply) => {
      if (msg.method === 'initialize') {
        reply({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: {} } });
      } else if (msg.method === 'tools/list') {
        if (!args.includes('--legacy-mcp')) {
          reply({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              tools: [
                { name: 'apps', description: 'Apps tool' },
                { name: 'computer', description: 'Computer tool' },
              ],
            },
          });
        } else {
          reply({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              tools: [
                { name: 'list_windows', description: 'List top-level windows\nMore details' },
                { name: 'run_steps', description: 'Batch steps', inputSchema: { type: 'object' } },
                { name: 'install_extension', description: 'AGPL extension' },
              ],
            },
          });
        }
      }
    });

    const client = new TryCuaDriverClient('/fake/cua-driver', { spawnImpl });
    try {
      const listRes = await client.callTool('list_tools', {});
      expect(listRes.ok).toBe(true);
      expect(records).toHaveLength(2);
      expect(records[0]!.args).toEqual(['mcp']);
      expect(records[1]!.args).toEqual(['mcp', '--legacy-mcp']);
      const toolNames = ((listRes.structured?.tools as Array<{ name: string }>) ?? []).map((t) => t.name);
      expect(toolNames).toEqual(['list_windows', 'run_steps']);
      expect(toolNames).not.toContain('install_extension');

      const descRes = await client.callTool('describe_tool', { name: 'run_steps' });
      expect(descRes.ok).toBe(true);
      expect((descRes.structured?.tool as { name: string }).name).toBe('run_steps');

      const blockedDesc = await client.callTool('describe_tool', { name: 'install_extension' });
      expect(blockedDesc.ok).toBe(false);
    } finally {
      client.dispose();
    }
  });

  it('extracts screenshots without leaking base64, injects max_image_dimension, rejects blocked tools, and auto-restarts after crash', async () => {
    let callCount = 0;
    let lastArgs: Record<string, unknown> | undefined;
    const { spawnImpl, records } = createFakeMcpSpawn((msg, _args, reply, crash) => {
      if (msg.method === 'initialize') {
        reply({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18' } });
      } else if (msg.method === 'tools/list') {
        reply({
          jsonrpc: '2.0',
          id: msg.id,
          result: { tools: [{ name: 'list_windows' }, { name: 'get_desktop_state' }] },
        });
      } else if (msg.method === 'tools/call') {
        callCount += 1;
        const params = msg.params as { name: string; arguments: Record<string, unknown> };
        lastArgs = params.arguments;
        if (callCount === 1) {
          reply({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              content: [
                { type: 'image', mimeType: 'image/png', data: 'QUJDREVGRw==' },
                { type: 'text', text: 'desktop screenshot 640x360 px' },
              ],
              structuredContent: {
                screenshot_width: 640,
                screenshot_height: 360,
                screen_width: 2560,
                screen_height: 1440,
                capture_id: 'cap-1',
                screenshotBase64: 'SHOULD_BE_STRIPPED',
              },
            },
          });
        } else if (callCount === 2) {
          crash(137);
        } else {
          reply({
            jsonrpc: '2.0',
            id: msg.id,
            result: { content: [{ type: 'text', text: 'recovered' }], structuredContent: { windows: [] } },
          });
        }
      }
    });

    const client = new TryCuaDriverClient('/fake/cua-driver', { spawnImpl });
    try {
      const blocked = await client.callTool('install_extension', { name: 'perception' });
      expect(blocked.ok).toBe(false);
      expect(blocked.error).toContain('blocked');

      const shot = await client.callTool('get_desktop_state', {});
      expect(shot.ok).toBe(true);
      expect(lastArgs?.max_image_dimension).toBe(1440);
      expect(shot.screenshotBase64).toBe('QUJDREVGRw==');
      expect(shot.mimeType).toBe('image/png');
      expect(shot.width).toBe(640);
      expect(shot.height).toBe(360);
      expect(shot.logicalWidth).toBe(2560);
      expect(shot.logicalHeight).toBe(1440);
      expect(shot.structured?.capture_id).toBe('cap-1');
      expect(shot.structured?.screenshotBase64).toBeUndefined();
      expect(shot.text).not.toContain('QUJDREVGRw==');

      await expect(client.callTool('list_windows', {})).rejects.toThrow(/exited/);

      const recovered = await client.callTool('list_windows', {});
      expect(recovered.ok).toBe(true);
      expect(recovered.text).toBe('recovered');
      expect(records).toHaveLength(2);
    } finally {
      client.dispose();
    }
  });

  it('aborts in-flight calls and disposes child on AbortSignal', async () => {
    const { spawnImpl, records } = createFakeMcpSpawn((msg, _args, reply) => {
      if (msg.method === 'initialize') {
        reply({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18' } });
      } else if (msg.method === 'tools/list') {
        reply({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'list_windows' }] } });
      }
      // Intentionally never reply to tools/call
    });

    const client = new TryCuaDriverClient('/fake/cua-driver', { spawnImpl });
    const ac = new AbortController();
    const pending = client.callTool('list_windows', {}, { signal: ac.signal });
    setTimeout(() => ac.abort(), 30);
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(records[0]!.killCount).toBeGreaterThanOrEqual(1);
    client.dispose();
  });
});

describe('CuaDriver + trycua-driver integration (desktop)', () => {
  it('merges capabilities, bypasses ask approval for read-only calls, and blocks mutating calls without approval', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-trycua-perm-'));
    tempDirs.push(dir);
    const permStore = new LocalPermissionStore({ baseDir: dir });
    await permStore.setPermission('ask');

    const callMock = vi.fn(async (tool: string) => ({
      ok: true,
      tool,
      structured: tool === 'list_windows' ? { windows: [{ window_id: 1, app_name: 'Notes', title: 'Hi' }] } : {},
    }));

    const driver = new CuaDriver({
      platform: 'darwin',
      permissionStore: permStore,
      adapter: {
        platform: 'darwin',
        engine: 'trycua-driver',
        capabilities: ['trycua-driver', 'background-cua'],
        getDisplays: () => [{ id: '1', width: 1440, height: 900, scaleFactor: 2, x: 0, y: 0, isPrimary: true }],
        getPermissions: () => ({ accessibility: 'granted', screenRecording: 'granted', canPrompt: true }),
        openPermissionSettings: async () => false,
        captureScreen: async () => ({ base64: '', width: 1440, height: 900, mimeType: 'image/png' }),
        getActiveWindow: async () => null,
        listWindows: async () => [],
        focusWindow: async () => true,
        launchApp: async () => ({ launched: true }),
        getUiTree: async () => ({ appName: '', windowTitle: '', nodes: [] }),
        mouseMove: async () => {},
        mouseClick: async () => {},
        mouseDrag: async () => {},
        mouseScroll: async () => {},
        typeText: async () => {},
        hotkey: async () => {},
        clipboardRead: async () => '',
        clipboardWrite: async () => {},
        callTryCuaDriver: callMock,
      },
    });

    const status = await driver.getStatus();
    expect(status.capabilities).toContain('trycua-driver');
    expect(status.capabilities).toContain('background-cua');

    const readRes = await driver.executeCommand('cua_driver_call', { tool: 'list_windows', args: {} });
    expect(readRes.ok).toBe(true);
    expect(callMock).toHaveBeenCalledWith('list_windows', {}, expect.any(Object));

    await expect(
      driver.executeCommand('cua_driver_call', { tool: 'click', args: { element_token: 's1:2' } }),
    ).rejects.toThrow(/approval/i);

    await expect(
      driver.executeCommand('cua_driver_call', { tool: 'install_extension', args: { name: 'perception' } }),
    ).rejects.toThrow(/blocked/i);

    await permStore.setPermission('never');
    await expect(
      driver.executeCommand('cua_driver_call', { tool: 'list_windows', args: {} }),
    ).rejects.toThrow(/permission=never/i);

    await permStore.setPermission('ask');
    await driver.emergencyStop('test');
    await expect(
      driver.executeCommand('cua_driver_call', { tool: 'list_windows', args: {} }),
    ).rejects.toThrow(/emergency stop/i);
  });

  it('delegates listWindows, launchApp, focusWindow, and getPermissions to tryCuaClient with graceful fallback', async () => {
    let failNext = false;
    const fakeClient = {
      callTool: vi.fn(async (tool: string) => {
        if (failNext) throw new Error('boom');
        if (tool === 'check_permissions') {
          return { ok: true, tool, structured: { accessibility: true, screen_recording: true } };
        }
        if (tool === 'list_windows') {
          return {
            ok: true,
            tool,
            structured: {
              windows: [
                {
                  window_id: 42,
                  pid: 999,
                  app_name: 'Calculator',
                  title: 'Calculator',
                  bounds: { x: 10, y: 20, width: 300, height: 400 },
                  is_on_screen: true,
                  z_index: 0,
                },
              ],
            },
          };
        }
        if (tool === 'launch_app') {
          return { ok: true, tool, structured: { pid: 1234 } };
        }
        if (tool === 'bring_to_front') {
          return { ok: true, tool, structured: {} };
        }
        return { ok: true, tool };
      }),
      dispose: vi.fn(),
    } as unknown as TryCuaDriverClient;

    const osExecRunner = vi.fn(async () => ({ stdout: 'Finder\tHome\n', stderr: '' }));
    const adapter = createElectronPlatformAdapter({
      platform: 'darwin',
      screen: {
        getAllDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2 }],
        getPrimaryDisplay: () => ({ id: 1 }),
      },
      systemPreferences: {
        getMediaAccessStatus: () => 'denied',
        isTrustedAccessibilityClient: () => false,
      },
      clipboard: { readText: () => '', writeText: () => {} },
      shell: { openExternal: async () => {} },
      osExecRunner,
      tryCuaClient: fakeClient,
    });

    expect(adapter.engine).toBe('trycua-driver');
    expect(adapter.capabilities).toEqual(['trycua-driver', 'background-cua']);

    const perms = await adapter.getPermissions();
    expect(perms.accessibility).toBe('granted');
    expect(perms.screenRecording).toBe('granted');

    const wins = await adapter.listWindows();
    expect(wins).toHaveLength(1);
    expect(wins[0]!.id).toBe('42');
    expect(wins[0]!.appName).toBe('Calculator');
    expect(wins[0]!.pid).toBe(999);

    const launched = await adapter.launchApp({ appName: 'Calculator' });
    expect(launched).toEqual({ launched: true, appName: 'Calculator', pid: 1234 });

    expect(await adapter.focusWindow({ appName: 'Calculator' })).toBe(true);

    // Verify graceful fallback when trycua client fails (use linux adapter so no real osascript runs)
    failNext = true;
    const linuxAdapter = createElectronPlatformAdapter({
      platform: 'linux',
      screen: {
        getAllDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 1 }],
        getPrimaryDisplay: () => ({ id: 1 }),
      },
      clipboard: { readText: () => '', writeText: () => {} },
      shell: { openExternal: async () => {} },
      osExecRunner,
      tryCuaClient: fakeClient,
    });
    const fallbackWins = await linuxAdapter.listWindows();
    expect(Array.isArray(fallbackWins)).toBe(true);
    expect(fakeClient.callTool).toHaveBeenCalledWith('list_windows', {}, expect.any(Object));

    adapter.dispose?.();
    expect((fakeClient.dispose as unknown as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
  });
});
