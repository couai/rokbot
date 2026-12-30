import { describe, expect, it, vi } from 'vitest';
import { CuaHostRelay } from '../src/main/cua-driver.js';

describe('Desktop CuaHostRelay plugin channel', () => {
  it('registers pluginTools and executes polled plugin_command via pluginHost even when CUA is disabled', async () => {
    const requests: Array<{ method: string; path: string; body?: unknown }> = [];
    let pollStep = 0;

    const fakeHostBridge = {
      request: vi.fn(async (req: { method: string; path: string; body?: unknown }) => {
        requests.push(req);
        if (req.path === '/local/computers/register') {
          return { status: 201, body: { ok: true } };
        }
        if (req.path.includes('/cua/pending')) {
          pollStep += 1;
          if (pollStep === 1) {
            return {
              status: 200,
              body: {
                commands: [
                  {
                    requestId: 'plg-123',
                    action: 'plugin_command',
                    args: { pluginId: 'local-notes', command: 'tool', tool: 'ping', input: { msg: 'hello' } },
                  },
                ],
              },
            };
          }
          return { status: 200, body: { commands: [] } };
        }
        return { status: 200, body: { ok: true } };
      }),
      rpc: vi.fn(async () => ({})),
    };

    const fakePluginHost = {
      reload: vi.fn(async () => []),
      listPublic: vi.fn(() => [
        {
          id: 'local-notes',
          version: '1.0.0',
          name: { en: 'Local Notes', zh: '本地笔记' },
          description: { en: 'Notes', zh: '笔记' },
          slot: 'settings.panel',
          tools: [
            {
              name: 'ping',
              namespacedName: 'plg_local_notes_ping',
              description: 'Ping local plugin',
              inputSchema: { type: 'object', properties: { msg: { type: 'string' } } },
              readOnlyHint: true,
            },
          ],
          actions: [],
        },
      ]),
      callTool: vi.fn(async (_pid: string, tool: string, input: unknown) => ({ echoed: tool, input })),
      runAction: vi.fn(async () => ({ ok: true })),
    };

    const fakeDriver = {
      getStatus: vi.fn(async () => ({
        enabled: false,
        emergencyStopped: false,
        platform: 'darwin',
        displays: [],
        permissions: { accessibility: 'granted', screenRecording: 'granted', canPrompt: true },
        capabilities: [],
      })),
      getPlatform: () => 'darwin',
      isEnabled: () => false,
      isEmergencyStopped: () => false,
      executeCommand: vi.fn(async () => ({ ok: true, action: 'noop', durationMs: 1 })),
    };

    const relay = new CuaHostRelay({
      driver: fakeDriver as any,
      hostBridge: fakeHostBridge as any,
      store: { getActiveAccount: async () => ({ id: 'acc-1', deviceId: 'dev-1' }) } as any,
      pluginHost: fakePluginHost as any,
      machineId: 'desk-test-1',
      label: 'Test Mac',
      longPollMs: 0,
      enableLegacyBridge: false,
    });

    await relay.registerNow();
    const regReq = requests.find((r) => r.path === '/local/computers/register');
    expect(regReq).toBeTruthy();
    const regBody = regReq!.body as { pluginTools: Array<{ namespacedName: string; readOnlyHint: boolean }> };
    expect(regBody.pluginTools).toHaveLength(1);
    expect(regBody.pluginTools[0]?.namespacedName).toBe('plg_local_notes_ping');
    expect(regBody.pluginTools[0]?.readOnlyHint).toBe(true);

    // Execute polled plugin_command while CUA is disabled
    await relay.pollOnce();
    expect(fakePluginHost.callTool).toHaveBeenCalledWith('local-notes', 'ping', { msg: 'hello' });
    const resultReq = requests.find((r) => r.path.includes('/cua/result'));
    expect(resultReq).toBeTruthy();
    expect(resultReq?.body).toMatchObject({
      requestId: 'plg-123',
      ok: true,
      action: 'plugin_command',
      result: { data: { echoed: 'ping', input: { msg: 'hello' } } },
    });
  });
});
