import http from 'node:http';
import { once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DesktopAgyRemoteService } from '../../../desktop/src/main/agy-remote.js';
import { createAgyRuntimeContext, handleAgyRemoteHttp } from '../src/plugins/agy-remote.js';
import { handlePluginRoutes } from '../src/plugins/routes.js';
import { executeAgyExtendedTool } from '../src/plugins/engine/agy-tools.js';

vi.mock('../src/plugins/engine.js', () => ({
  getPluginEngine: () => ({ getInstalled: () => ({ enabled: true, config: {} }), getTriggerEngine: () => undefined }),
  redactPluginConfig: () => ({}),
}));

async function listen(server: http.Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as { port: number }).port;
}

// Exercise the real Desktop socket client, tunnel HTTP forwarding and local auth gate.
// Only the Hub, account and Tailcat publisher/forwarder are fixtures.
describe('AGY RPC over a paired desktop tunnel', () => {
  let desktop: DesktopAgyRemoteService;
  let runtime: ReturnType<typeof createAgyRuntimeContext>;
  let gateway: http.Server;
  let hub: http.Server;
  let gatewayUrl: string;
  let seen: string[];
  const invoke = (name: string, args = {}, userId = 'owner') => executeAgyExtendedTool({
    db: { getUserById: () => ({ role: 'member' }) } as never,
    getRuntime: () => runtime, getTriggers: () => undefined, loadImages: async () => [],
    updateConfig: () => { throw new Error('unexpected config mutation'); }, redactPluginConfig: () => ({}),
  }, { config: { upstreamUrl: 'auto' } } as never, 'bot', userId, `plugin_agy_remote_${name}`, args);

  beforeEach(async () => {
    seen = [];
    const responses: Record<string, unknown> = {
      ListProjects: { projectIds: ['proj'] }, ReadProjects: { projects: [{ id: 'proj', name: 'Example' }] },
      ListConversations: { conversations: [{ id: 'conv' }] }, GetAllCascadeTrajectories: {},
      CreateConversation: { conversation: { id: 'conv' } }, SendUserCascadeMessage: {},
    };
    hub = http.createServer((req, res) => {
      req.resume();
      const method = req.url!.split('/').pop()!;
      seen.push(method);
      const authorized = req.headers['x-codeium-csrf-token'] === 'fixture-csrf' &&
        !req.headers['x-rokbot-local-token'] && !req.headers.cookie && !req.headers.authorization;
      res.writeHead(!authorized ? 401 : method in responses ? 200 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify(responses[method] ?? {}));
    });
    const httpPort = await listen(hub);
    runtime = createAgyRuntimeContext();
    gateway = http.createServer((req, res) => {
      const auth = req.headers.authorization === 'Bearer fixture' ? { user: { id: 'owner', role: 'member' }, via: 'bearer' } : null;
      if (req.url === '/local/plugins/agy-remote/overview' && auth) {
        void handlePluginRoutes(req, res, new URL(req.url, gatewayUrl), auth as never, { agyRuntime: runtime } as never);
        return;
      }
      void handleAgyRemoteHttp(req, res, new URL(req.url!, gatewayUrl), auth as never, {
        runtime, db: { getJsonScope: () => 's'.repeat(40) } as never,
        engine: { getInstalled: () => ({ enabled: true, config: {} }) } as never,
      } as never);
    });
    gateway.on('upgrade', (req, socket, head) => {
      if (req.headers.authorization !== 'Bearer fixture') return socket.destroy();
      runtime.tunnelHub.handleDesktopUpgrade(req, socket, head, new URL(req.url!, gatewayUrl), { user: { id: 'owner' } } as never);
    });
    gatewayUrl = `http://127.0.0.1:${await listen(gateway)}`;
    desktop = new DesktopAgyRemoteService({ stateDir: '.', machineId: 'fixture-desktop',
      getAccount: async () => ({ gatewayUrl, token: 'fixture' }) });
    vi.spyOn(desktop.proxy, 'getHub').mockReturnValue({ pid: process.pid, httpPort, csrfToken: 'fixture-csrf', file: '', mtimeMs: 0 });
    vi.spyOn(desktop.tailcatServe, 'start').mockResolvedValue(null);
    vi.spyOn(desktop.tailcatServe, 'getStatus').mockReturnValue({ state: 'running', link: `tailcat://connect/tc${'x'.repeat(40)}` });
    vi.spyOn(runtime.tailcatForwarder, 'isAvailable').mockReturnValue(true);
    vi.spyOn(runtime.tailcatForwarder, 'resolve').mockImplementation(async () => desktop.proxy.url);
    await desktop.start();
    await vi.waitFor(() => expect(runtime.tunnelHub.getSession('owner')?.info.tailcatLink).toBeTruthy(), { timeout: 3000 });
  });

  afterEach(async () => {
    await desktop?.stop();
    runtime?.tunnelHub.closeAll();
    for (const server of [gateway, hub]) {
      server?.closeAllConnections();
      server?.close();
    }
    vi.restoreAllMocks();
  });

  it.each([
    ['projects', {}, { projects: [{ id: 'proj' }] }],
    ['conversations', {}, { conversations: [{ id: 'conv' }] }],
    ['start_task', { projectId: 'proj', prompt: 'fixture', notifyOnDone: false }, { id: 'conv' }],
    ['send_message', { conversationId: 'conv', prompt: 'fixture', notifyOnDone: false }, { conversationId: 'conv' }],
  ] as const)('routes %s over the paired tunnel instead of direct Tailcat HTTP', async (name, args, expected) => {
    const result = await invoke(name, args);
    expect(result.isError, JSON.stringify(result.output)).not.toBe(true);
    expect(result.output).toMatchObject({ ok: true, ...expected });
    expect(runtime.tailcatForwarder.resolve).not.toHaveBeenCalled();
  });

  it('creates and sends exactly once through the same desktop, including project lookup', async () => {
    expect((await invoke('start_task', { projectName: 'Example', prompt: 'fixture', notifyOnDone: false })).output)
      .toMatchObject({ ok: true, id: 'conv' });
    expect((await invoke('send_message', { conversationId: 'conv', prompt: 'fixture', notifyOnDone: false })).output)
      .toMatchObject({ ok: true, conversationId: 'conv' });
    expect(seen.filter(name => /CreateConversation|SendUserCascadeMessage/.test(name)))
      .toEqual(['CreateConversation', 'SendUserCascadeMessage']);
    expect(runtime.tailcatForwarder.resolve).not.toHaveBeenCalled();
  });

  it('uses the authenticated tunnel for overview projects as well as health', async () => {
    const result = await fetch(`${gatewayUrl}/local/plugins/agy-remote/overview`, {
      headers: { authorization: 'Bearer fixture' },
    });
    expect(await result.json()).toMatchObject({ health: { hubOnline: true, transport: 'tunnel' }, projects: [{ id: 'proj' }] });
    expect(runtime.tailcatForwarder.resolve).not.toHaveBeenCalled();
  });

  it('requires authorization at both boundaries and keeps UI RPC scoped to the owner', async () => {
    const rpc = '/product.v1.ConversationService/ListConversations';
    const ui = `${gatewayUrl}/plugins/agy-remote${rpc}?machine=fixture-desktop`;
    const opts = { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } };
    expect((await fetch(`${desktop.proxy.url}${rpc}`, opts)).status).toBe(401);
    expect((await fetch(ui, opts)).status).toBe(401);
    expect((await invoke('projects', {}, 'other')).isError).toBe(true);
    expect(seen).toEqual([]);
    const result = await fetch(ui, { ...opts, headers: { ...opts.headers, authorization: 'Bearer fixture', cookie: 'test=fixture' } });
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ conversations: [{ id: 'conv' }] });
  });
});
