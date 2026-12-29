import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HostLocalBoxClient } from '../src/box/host-local-box.js';
import { CompactionHistory } from '../src/kernel/compaction-history.js';
import { ContextObservations } from '../src/kernel/context-observations.js';
import type { SentPrefixState } from '../src/kernel/context-planner.js';
import { ContextCacheTracker } from '../src/kernel/engine/context-cache-tracker.js';
import { optimizeMessageImages, resetImageCache } from '../src/kernel/engine/image-context.js';
import type { TurnLifecycle } from '../src/kernel/turn-lifecycle.js';
import { HostServer } from '../src/server/app.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  resetImageCache();
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function setup() {
  const dataDir = fs.mkdtempSync(path.join(process.cwd(), '.bounded-caches-'));
  const server = new HostServer({
    dataDir, port: 0, forceDemoLlm: true, boxMode: 'host',
    hostBoxGuiEnabled: false, hostBoxFullFs: false, hostBoxWorkspaceDir: path.join(dataDir, 'workspace'),
  });
  cleanups.push(async () => {
    try {
      await server.stop();
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
  const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  const auth = {
    user: server.db.getUserById(admin.id)!, hasAdminStepUp: true, tokenId: 'test',
    deviceId: 'test', scopes: [], expiresAtMs: Date.now() + 60_000,
  };
  const rpc = (method: string, args: Record<string, unknown>) =>
    server.rpc.dispatch(method, args, auth, { headers: {} } as never);
  const clients = (server.boxManager as unknown as { hostClients: Map<string, HostLocalBoxClient> }).hostClients;
  const client = (id: string) => server.boxManager.getClientForAgent(id) as HostLocalBoxClient;
  const kernel = server.kernel as unknown as {
    turns: TurnLifecycle;
    compactTimestamps: CompactionHistory;
    sentPrefixStates: Map<string, SentPrefixState>;
    setSentPrefixState(key: string, state: SentPrefixState): void;
  };
  const router = server.router as unknown as {
    pinnedCandidate: Map<string, { expiresAtMs: number }>;
    routePinUsers: Map<string, unknown>;
  };
  return { server, rpc, clients, client, kernel, router };
}

describe('bounded runtime caches', () => {
  it('retains compactions in flight, charges once per operation, and expires old windows', async () => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const history = new CompactionHistory((id) => id === 'turn');
    const charge = (id: string) => history.run(id, async (_, record) => record());
    const gate = Promise.withResolvers<void>();
    const pending = history.run('pending', async (_, record) => { record(); await gate.promise; });
    await charge('pending');
    await charge('turn');
    for (let i = 0; i < 100; i++) await charge(String(i));
    expect(history.size).toBe(32);
    expect(history.has('0')).toBe(false);
    expect(history.has('turn')).toBe(true);
    expect(history.get('pending')).toHaveLength(2);
    gate.resolve();
    await pending;
    for (let i = 0; i < 4; i++) await charge('pending');
    await expect(charge('pending')).rejects.toMatchObject({ status: 429 });
    now += 10 * 60_000;
    await charge('pending');
    expect(history.get('pending')).toEqual([now]);
    expect(history.has('99')).toBe(false);
    await history.run('no-op', async () => undefined);
    expect(history.has('no-op')).toBe(false);
  });

  it('cleans up the actual reset and delete RPCs, preserving unrelated agents and ordinary compaction limits', async () => {
    const { server, rpc, clients, client, kernel } = setup();
    const { id } = (await rpc('createAgent', { name: 'Disposable', kickstart: false }) as { agent: { id: string } }).agent;
    client('main');
    const disposable = client(id);
    const dispose = vi.fn();
    disposable.getOsDriver().dispose = dispose;
    await server.kernel.compactContext(id);
    server.kernel.invalidateSentPrefixState(id);
    expect(kernel.compactTimestamps.get(id)).toHaveLength(1);
    await rpc('startFreshConversation', { id });
    expect(kernel.compactTimestamps.has(id)).toBe(false);
    await server.kernel.compactContext(id);
    expect(kernel.compactTimestamps.get(id)).toHaveLength(1);
    expect(await rpc('deleteAgents', { ids: [id] })).toMatchObject({ deletedIds: [id] });
    expect(kernel.compactTimestamps.has(id)).toBe(false);
    expect(clients.has(id)).toBe(false);
    expect(clients.has('main')).toBe(true);
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('releases every owned agent when deleting an account cascades through SQLite', async () => {
    const { server, clients, client, kernel } = setup();
    await server.start(false);
    const login = await fetch(`${server.url}/admin/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ username: 'admin', password: 'password123' }),
    });
    expect(login.status).toBe(200);
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    const user = server.auth.createUser({ username: 'second', password: 'password123', role: 'admin' });
    const owned = server.db.listOwnedAgentRecords(user.id)[0]!;
    server.db.insertAgent({ ...owned, id: 'second-assistant', isActive: false });
    const ids = [owned.id, 'second-assistant'];
    client('main');
    for (const id of ids) {
      server.boxManager.getClientForAgent(id, user.id);
      await server.kernel.compactContext(id);
      expect(clients.has(id)).toBe(true);
      expect(kernel.compactTimestamps.has(id)).toBe(true);
    }
    const deleted = await fetch(`${server.url}/admin/api/users/${user.id}`, {
      method: 'DELETE', headers: { Cookie: cookie, 'x-rokbot-csrf': '1' },
    });
    expect(deleted.status).toBe(200);
    for (const id of ids) {
      expect(server.db.getAgentRecord(id)).toBeNull();
      expect(clients.has(id)).toBe(false);
      expect(kernel.compactTimestamps.has(id)).toBe(false);
    }
    expect(clients.has('main')).toBe(true);
  });

  it('evicts idle clients by recency and TTL while keeping a live driver reachable until release', async () => {
    const { clients, client, server } = setup();
    const active = client('active');
    const gate = Promise.withResolvers<{ text: string }>();
    const driver = active.getOsDriver();
    const dispose = vi.fn();
    driver.dispose = dispose;
    vi.spyOn(driver, 'clipboardGet').mockReturnValue(gate.promise);
    const pending = active.clipboardGet();
    const recent = client('recent');
    const stale = client('stale');
    const disposeStale = vi.fn();
    stale.getOsDriver().dispose = disposeStale;
    for (let i = 0; i < 100; i++) {
      expect(client('recent')).toBe(recent);
      client('agent-' + i);
    }
    expect(clients.size).toBe(16);
    expect(clients.get('active')).toBe(active);
    expect(disposeStale).toHaveBeenCalledOnce();
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 10 * 60_000);
    client('new');
    expect([...clients.keys()]).toEqual(['active', 'new']);
    server.boxManager.releaseHostClient('active');
    expect(clients.has('active')).toBe(false);
    expect(dispose).not.toHaveBeenCalled();
    gate.resolve({ text: 'done' });
    await expect(pending).resolves.toEqual({ text: 'done' });
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('holds a multi-step operation through an idle gap and disposes each retired driver once', async () => {
    const { client, clients, server } = setup();
    const main = client('main');
    const driver = main.getOsDriver();
    const dispose = vi.fn();
    driver.dispose = dispose;
    vi.spyOn(driver, 'clipboardGet').mockResolvedValue({ text: 'alive' });
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const operation = server.kernel.tools.withBoxClientRetry('main', undefined, async (current) => {
      await current.clipboardGet();
      entered.resolve();
      await resume.promise;
      return current.clipboardGet();
    });
    await entered.promise;
    for (let i = 0; i < 20; i++) client('other-' + i);
    expect(clients.get('main')).toBe(main);
    server.boxManager.setBotBinding('main', 'host');
    expect(dispose).not.toHaveBeenCalled();
    resume.resolve();
    await expect(operation).resolves.toEqual({ missing: false, value: { text: 'alive' } });
    expect(dispose).toHaveBeenCalledOnce();
    expect(() => main.getOsDriver()).toThrow(/released/);
    const fresh = client('main');
    expect(fresh).not.toBe(main);
    const disposeFresh = vi.fn();
    fresh.getOsDriver().dispose = disposeFresh;
    server.boxManager.releaseAllHostClients();
    expect(clients.size).toBe(0);
    expect(disposeFresh).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('starts concurrent tool calls even when client acquisition spans a full cache turnover', async () => {
    const { server, clients } = setup();
    const main = server.db.getAgentRecord('main')!;
    const ids = Array.from({ length: 24 }, (_, i) => 'concurrent-' + i);
    for (const id of ids) server.db.insertAgent({ ...main, id, name: id, isActive: false });
    const results = await Promise.all(ids.map((id) =>
      server.kernel.tools.withBoxClientRetry(id, main.ownerUserId, async (box) => {
        await Promise.resolve();
        return (await box.health()).ready;
      })));
    expect(results.every((result) => !result.missing && result.value === true)).toBe(true);
    expect(clients.size).toBeLessThanOrEqual(16);
  });

  it('keeps running commands cancellable through client churn', async () => {
    const { client } = setup();
    const active = client('main');
    const job = active.exec({ id: 'long', cmd: [process.execPath, '-e', 'setTimeout(() => {}, 10000)'] });
    try {
      for (let i = 0; i < 20; i++) client('agent-' + i);
      expect(client('main')).toBe(active);
      await client('main').cancelExec('long', 'KILL');
      await expect(job).resolves.toMatchObject({ cancelled: true });
    } finally {
      if (active.busy) await active.cancelExec('long', 'KILL');
      await job;
    }
  });

  it('keeps live turn prefixes under pressure and releases their protection at settlement', async () => {
    const { kernel } = setup();
    const gate = Promise.withResolvers<void>();
    const turn = kernel.turns.enqueue('main', () => gate.promise, () => {});
    await Promise.resolve();
    const state: SentPrefixState = { sourceHashes: [], messages: [], rebuiltTokens: 0, appends: 0 };
    const key = 'main:main:chat';
    kernel.setSentPrefixState(key, state);
    try {
      for (let i = 0; i < 100; i++) kernel.setSentPrefixState(`${i}:${i}:chat`, state);
      expect(kernel.sentPrefixStates.size).toBe(64);
      expect(kernel.sentPrefixStates.get(key)).toBe(state);
    } finally {
      gate.resolve();
      await turn;
      await kernel.turns.drain('main');
    }
    kernel.setSentPrefixState('new:new:chat', state);
    expect(kernel.sentPrefixStates.has(key)).toBe(false);
  });

  it('trims overflow after all protected conversations settle, without needing another turn', async () => {
    const { kernel } = setup();
    const gate = Promise.withResolvers<void>();
    const state: SentPrefixState = { sourceHashes: [], messages: [], rebuiltTokens: 0, appends: 0 };
    const ids = Array.from({ length: 70 }, (_, i) => 'active-' + i);
    const turns = ids.map((id) => kernel.turns.enqueue(id, () => gate.promise, () => {}));
    try {
      for (const id of ids) {
        kernel.setSentPrefixState(`${id}:${id}:chat`, state);
        await kernel.compactTimestamps.run(id, async (_, record) => record());
      }
      expect(kernel.sentPrefixStates.size).toBe(70);
      expect(kernel.compactTimestamps.size).toBe(70);
    } finally {
      gate.resolve();
      await Promise.all(turns);
      await Promise.all(ids.map((id) => kernel.turns.drain(id)));
    }
    expect(kernel.sentPrefixStates.size).toBe(64);
    expect(kernel.compactTimestamps.size).toBe(32);
  });

  it('bounds completed worker diagnostics while preserving in-flight usage until settlement', () => {
    const workers = new ContextObservations().lastObservedWorkerContext;
    const usage = {
      inputTokens: 10, cacheReadTokens: 1, cacheWriteTokens: 0, outputTokens: 2,
      contextWindowTokens: 100, model: 'demo', providerId: 'demo', observedAtMs: 0, inFlight: false,
    };
    workers.set('running', { ...usage, inFlight: true });
    for (let i = 0; i < 500; i++) workers.set('worker-' + i, usage);
    expect(workers.size).toBe(256);
    expect(workers.has('worker-0')).toBe(false);
    expect(workers.get('running')?.inFlight).toBe(true);
    workers.set('running', usage);
    for (let i = 0; i < 300; i++) workers.set('new-' + i, { ...usage, inFlight: true });
    expect(workers.has('running')).toBe(false);
    expect(workers.size).toBe(300);
    for (let i = 0; i < 300; i++) workers.set('new-' + i, usage);
    expect(workers.size).toBe(256);
  });

  it('bounds successful route pins and fences late provider completions after a reset', async () => {
    const { server, router } = setup();
    const candidate = server.router.resolveCandidates('main')[0]!;
    vi.spyOn(server.router, 'resolveCandidates').mockReturnValue([{
      ...candidate,
      provider: {
        id: 'mock', apiFormat: 'demo',
        async *stream() { yield { type: 'done', stopReason: 'stop' } as const; },
      },
    }]);
    const stream = (id: string) => server.router.streamWithFallback(id, { messages: [] });
    const finish = async (id: string) => {
      for await (const _ of stream(id)) { /* drain through success */ }
    };
    await finish('main');
    const active = stream('main');
    await active.next();
    for (let i = 0; i < 300; i++) await finish('agent-' + i);
    expect(router.pinnedCandidate.size).toBe(256);
    expect(router.pinnedCandidate.has('main:chat')).toBe(true);
    expect(router.pinnedCandidate.has('agent-0:chat')).toBe(false);
    server.router.clearAgentPins('main');
    await active.next();
    expect(router.pinnedCandidate.has('main:chat')).toBe(false);
    expect(router.routePinUsers.size).toBe(0);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5 * 60_000);
    await finish('new');
    expect([...router.pinnedCandidate.keys()]).toEqual(['new:chat']);
  });

  it('bounds digest metadata and evicts the least recently read compressed image', async () => {
    const tracker = new ContextCacheTracker();
    for (let i = 0; i < 300; i++) tracker.record({ prefixMessages: [i] });
    expect(tracker.size).toBe(256);
    expect(tracker.predict({ prefixMessages: [0], retentionMs: 60_000 })).toBe('likely-cold');
    expect(tracker.predict({ prefixMessages: [299], retentionMs: 60_000 })).toBe('likely-warm');

    const compressImage = vi.fn(async () => ({ bytes: Buffer.from('ok'), mimeType: 'image/jpeg' }));
    const read = (i: number) => optimizeMessageImages([{
      role: 'user', content: 'image',
      images: [{ base64: Buffer.from('unique-image-' + i).toString('base64'), mimeType: 'image/jpeg' }],
    }], { enabled: true, compressCurrentTurn: true, minCompressBytes: 1, compressImage });
    for (let i = 0; i < 256; i++) await read(i);
    await read(0);
    await read(256);
    await read(0);
    expect(compressImage).toHaveBeenCalledTimes(257);
    await read(1);
    expect(compressImage).toHaveBeenCalledTimes(258);
  });
});
