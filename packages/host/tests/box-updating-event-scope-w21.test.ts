import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import type { ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BoxManager } from '../src/box/client.js';
import {
  BoxUpdaterService,
  type DockerContainerInspect,
  type DockerRequestFn,
} from '../src/box/updater.js';
import { EventBus } from '../src/events/bus.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import type { HostUpdatesService } from '../src/server/updates.js';
import type { HostDatabase, UserRole } from '../src/storage/db.js';
import { HttpError } from '../src/util/http.js';

interface Frame {
  id: string;
  channel: string;
  payload: unknown;
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function setupBus() {
  const db = {
    getAgentRecord: vi.fn((agentId: string) => {
      if (agentId === 'alice-bot') return { ownerUserId: 'alice' };
      if (agentId === 'admin-bot') return { ownerUserId: 'admin-1' };
      return null;
    }),
    listOwnedAgentRecords: vi.fn((userId: string) => [{ id: `${userId}-bot` }]),
    toAgentSummary: ({ id }: { id: string }) => ({ id }),
    listTrays: (userId: string) => [{ userId }],
  };
  const bus = new EventBus(db as unknown as HostDatabase, { keepaliveMs: 60_000 });
  cleanups.push(() => bus.closeAll());

  function subscribe(opts: {
    userId?: string;
    role?: UserRole;
    channelsQuery?: string;
    lastEventId?: string;
  } = {}) {
    const frames: Frame[] = [];
    const events = new EventEmitter();
    const res = Object.assign(events, {
      writableLength: 0,
      writeHead() {},
      write(chunk: string) {
        const match = chunk.match(/^id: (\S+)\ndata: (.*)\n\n$/);
        if (match) frames.push({ id: match[1]!, ...JSON.parse(match[2]!) });
        return true;
      },
      end() {
        events.emit('close');
      },
      destroy: vi.fn(() => events.emit('close')),
    });
    bus.subscribeEvents({
      res: res as unknown as ServerResponse,
      userId: opts.userId ?? 'alice',
      role: opts.role ?? 'member',
      channelsQuery: opts.channelsQuery,
      lastEventId: opts.lastEventId,
      slimAvatars: false,
    });
    return { frames, close: () => res.end() };
  }

  return { bus, subscribe };
}

function parseSseFrames(raw: string): Frame[] {
  const out: Frame[] = [];
  for (const chunk of raw.split('\n\n')) {
    const lines = chunk.split('\n');
    let id = '';
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith('id: ')) id = line.slice(4).trim();
      else if (line.startsWith('data: ')) dataLines.push(line.slice(6));
    }
    if (dataLines.length > 0) {
      const parsed = JSON.parse(dataLines.join('\n')) as { channel: string; payload: unknown };
      out.push({ id, channel: parsed.channel, payload: parsed.payload });
    }
  }
  return out;
}

async function openSseStream(
  url: string,
  token: string,
  headers: Record<string, string> = {},
): Promise<{
  waitForText: (needle: string, timeoutMs?: number) => Promise<void>;
  getText: () => string;
  close: () => Promise<void>;
}> {
  const ac = new AbortController();
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}`, ...headers },
    signal: ac.signal,
  });
  if (!res.ok || !res.body) {
    throw new Error(`SSE connect failed with HTTP ${res.status}`);
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let text = '';
  const waiters = new Set<() => void>();

  const pump = (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        text += dec.decode(value, { stream: true });
        for (const notify of waiters) notify();
      }
    } catch {
      // Aborted on close
    }
  })();

  return {
    async waitForText(needle: string, timeoutMs = 3000): Promise<void> {
      if (text.includes(needle)) return;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(check);
          reject(new Error(`Timed out waiting for SSE text ${JSON.stringify(needle)} in:\n${text}`));
        }, timeoutMs);
        const check = () => {
          if (text.includes(needle)) {
            clearTimeout(timer);
            waiters.delete(check);
            resolve();
          }
        };
        waiters.add(check);
      });
    },
    getText: () => text,
    async close(): Promise<void> {
      ac.abort();
      await pump.catch(() => {});
    },
  };
}

function createMockDocker(opts: { failCreate?: boolean } = {}): DockerRequestFn {
  const oldId = 'abcdef1234567890fedcba0987654321abcdef1234567890fedcba0987654321';
  const targetImage = 'ghcr.io/rokbot/rokbot-box:v0.2.99-internal';
  const container: DockerContainerInspect = {
    Id: oldId,
    Name: '/rokbot-box',
    Image: 'sha256:oldimg123',
    Config: {
      Image: targetImage,
      Env: ['PATH=/usr/local/bin:/usr/bin', 'BOXD_IMAGE_VERSION=0.2.98'],
      Cmd: ['/usr/local/bin/boxd'],
    },
    HostConfig: {},
    NetworkSettings: { Networks: {} },
  };
  let curName = 'rokbot-box';
  return async (method, apiPath) => {
    const u = new URL(apiPath, 'http://docker.local');
    if (method === 'GET' && u.pathname === '/_ping') return { status: 200, text: 'OK' };
    if (method === 'GET' && u.pathname === '/containers/json') {
      return {
        status: 200,
        text: JSON.stringify([
          { Id: oldId, Names: [`/${curName}`], Image: targetImage, ImageID: 'sha256:oldimg123', State: 'running' },
        ]),
      };
    }
    if (method === 'GET' && u.pathname === `/containers/${oldId}/json`) {
      return { status: 200, text: JSON.stringify({ ...container, Name: `/${curName}` }) };
    }
    if (method === 'GET' && u.pathname === `/containers/ctr-new/json`) {
      return { status: 200, text: JSON.stringify({ Id: 'ctr-new', Name: '/rokbot-box', Image: 'sha256:newimg456' }) };
    }
    if (method === 'GET' && u.pathname.startsWith('/images/') && u.pathname.endsWith('/json')) {
      const id = decodeURIComponent(u.pathname.slice('/images/'.length, -'/json'.length));
      if (id === 'sha256:newimg456') {
        return {
          status: 200,
          text: JSON.stringify({
            Id: 'sha256:newimg456',
            RepoDigests: ['ghcr.io/rokbot/rokbot-box@sha256:2222222222222222222222222222222222222222222222222222222222222222'],
          }),
        };
      }
      return {
        status: 200,
        text: JSON.stringify({
          Id: 'sha256:oldimg123',
          RepoDigests: ['ghcr.io/rokbot/rokbot-box@sha256:1111111111111111111111111111111111111111111111111111111111111111'],
          Config: container.Config,
        }),
      };
    }
    if (method === 'POST' && u.pathname === '/images/create') {
      return { status: 200, text: `${JSON.stringify({ status: 'Downloaded newer image' })}\n` };
    }
    if (method === 'POST' && u.pathname === `/containers/${oldId}/stop`) return { status: 204, text: '' };
    if (method === 'POST' && u.pathname === `/containers/${oldId}/rename`) {
      curName = u.searchParams.get('name') || curName;
      return { status: 204, text: '' };
    }
    if (method === 'POST' && u.pathname === '/containers/create') {
      if (opts.failCreate) {
        return { status: 500, text: JSON.stringify({ message: 'internal registry secret token leak' }) };
      }
      return { status: 201, text: JSON.stringify({ Id: 'ctr-new' }) };
    }
    if (method === 'POST' && u.pathname.endsWith('/start')) return { status: 204, text: '' };
    if (method === 'DELETE') return { status: 204, text: '' };
    return { status: 404, text: '' };
  };
}

describe('W21E: box-updating SSE/EventBus admin-only scoping', () => {
  it('delivers box-updating live and replayed events only to admin subscribers, never to members', () => {
    const { bus, subscribe } = setupBus();

    const adminSub = subscribe({ userId: 'admin-1', role: 'admin' });
    const memberAllSub = subscribe({ userId: 'alice', role: 'member' });
    const memberExplicitSub = subscribe({
      userId: 'alice',
      role: 'member',
      channelsQuery: 'box-updating,transcript',
    });

    const memberAnchor = memberAllSub.frames.find((f) => f.channel === 'box-disk-pressure')!.id;
    const adminAnchor = adminSub.frames.find((f) => f.channel === 'box-disk-pressure')!.id;

    // Publish without explicit opts, with adminOnly: true, and even with a member ownerUserId
    const evt1 = bus.publish('box-updating', {
      phase: 'recreating',
      containerName: 'rokbot-box',
      targetImage: 'ghcr.io/rokbot/rokbot-box:v0.2.99',
    });
    const evt2 = bus.publish(
      'box-updating',
      {
        phase: 'updated',
        containerName: 'rokbot-box',
        targetImage: 'ghcr.io/rokbot/rokbot-box:v0.2.99',
        newImageId: 'sha256:newimg456',
      },
      { adminOnly: true },
    );
    const evt3 = bus.publish(
      'box-updating',
      {
        phase: 'rolled_back',
        containerName: 'rokbot-box',
        error: 'internal docker error',
      },
      { ownerUserId: 'alice' },
    );
    const memberTranscriptEvt = bus.publish(
      'transcript',
      { type: 'appended', agentId: 'alice-bot', text: 'hello alice' },
      { ownerUserId: 'alice', agentId: 'alice-bot' },
    );

    expect(adminSub.frames.filter((f) => f.channel === 'box-updating').map((f) => f.id)).toEqual([
      evt1,
      evt2,
      evt3,
    ]);
    expect(memberAllSub.frames.some((f) => f.channel === 'box-updating')).toBe(false);
    expect(memberExplicitSub.frames.some((f) => f.channel === 'box-updating')).toBe(false);
    expect(memberExplicitSub.frames.some((f) => f.id === memberTranscriptEvt)).toBe(true);

    // Replay from earlier anchor: member gets their transcript event, never box-updating
    const memberReplay = subscribe({
      userId: 'alice',
      role: 'member',
      lastEventId: memberAnchor,
    });
    expect(memberReplay.frames.some((f) => f.channel === 'box-updating')).toBe(false);
    expect(memberReplay.frames.some((f) => f.id === memberTranscriptEvt)).toBe(true);

    // Replay using a box-updating event ID as Last-Event-ID: member is rejected -> snapshot fallback
    const memberProbingCursor = subscribe({
      userId: 'alice',
      role: 'member',
      lastEventId: evt2,
    });
    expect(memberProbingCursor.frames.some((f) => f.channel === 'box-updating')).toBe(false);
    expect(memberProbingCursor.frames.map((f) => f.channel)).toEqual([
      'agents',
      'tray',
      'box-disk-pressure',
    ]);

    // Admin replay receives missed box-updating events from both connection anchor and evt1
    const adminReplay = subscribe({
      userId: 'admin-1',
      role: 'admin',
      lastEventId: adminAnchor,
    });
    expect(adminReplay.frames.filter((f) => f.channel === 'box-updating').map((f) => f.id)).toEqual([
      evt1,
      evt2,
      evt3,
    ]);
    const adminFromEvt1 = subscribe({
      userId: 'admin-1',
      role: 'admin',
      lastEventId: evt1,
      channelsQuery: 'box-updating',
    });
    expect(adminFromEvt1.frames.map((f) => f.id)).toEqual([evt2, evt3]);
  });

  it('enforces adminOnly: true option on generic EventBus channels', () => {
    const { bus, subscribe } = setupBus();
    const adminSub = subscribe({ userId: 'admin-1', role: 'admin' });
    const memberSub = subscribe({ userId: 'alice', role: 'member' });

    const secretId = bus.publish('host-settings', { fields: ['updates'], secret: 'internal' }, { adminOnly: true });

    expect(adminSub.frames.some((f) => f.id === secretId)).toBe(true);
    expect(memberSub.frames.some((f) => f.id === secretId)).toBe(false);
  });

  it('prevents BoxUpdaterService.applyBoxUpdate SSE payloads from leaking to member /events streams end-to-end', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w21-box-sse-'));
    const server: HostServer = createHostServer({
      dataDir: tmpDir,
      port: 0,
      forceDemoLlm: true,
      keepaliveMs: 60_000,
    });
    await server.start(false);
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    server.auth.setupFirstRun({
      username: 'admin',
      displayName: 'Boss',
      password: 'admin-password-123',
    });
    const member = server.auth.createUser({
      username: 'alice',
      displayName: 'Alice',
      password: 'alice-password-123',
      role: 'member',
    });
    const adminToken = server.auth.pair(
      {
        deviceName: 'Admin Desk',
        platform: 'desktop',
        clientDeviceId: 'adm-w21',
        username: 'admin',
        password: 'admin-password-123',
      },
      server.url,
    ).token;
    const memberToken = server.auth.pair(
      {
        deviceName: 'Alice Phone',
        platform: 'ios',
        clientDeviceId: 'ali-w21',
        username: 'alice',
        password: 'alice-password-123',
      },
      server.url,
    ).token;
    const memberAgentId = server.db.listOwnedAgentRecords(member.id)[0]!.id;

    const adminSse = await openSseStream(`${server.url}/events`, adminToken);
    const memberSse = await openSseStream(`${server.url}/events?channels=box-updating,transcript,box-disk-pressure`, memberToken);
    cleanups.push(() => adminSse.close());
    cleanups.push(() => memberSse.close());

    await adminSse.waitForText('"channel":"box-disk-pressure"');
    await memberSse.waitForText('"channel":"box-disk-pressure"');

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/manifests/')) {
        return new Response('', {
          status: 200,
          headers: {
            'docker-content-digest':
              'sha256:2222222222222222222222222222222222222222222222222222222222222222',
          },
        });
      }
      return new Response('not found', { status: 404 });
    };
    const boxManager = {
      getConfig: () => ({ mode: 'none' }),
      getDefaultEndpoint: () => null,
    } as unknown as BoxManager;
    const updates = {
      getCachedManifest: () => null,
    } as unknown as HostUpdatesService;

    const updaterOk = new BoxUpdaterService(server.db, server.bus, boxManager, updates, {
      fetchImpl: mockFetch,
      dockerSocketPath: '/var/run/docker.sock',
      dockerRequestFn: createMockDocker(),
      registryBaseOverride: 'https://registry.example.test',
      healthTimeoutMs: 100,
      healthCheckFn: async () => ({ ok: true, version: '0.2.99' }),
    });

    const result = await updaterOk.applyBoxUpdate({ image: 'ghcr.io/rokbot/rokbot-box:v0.2.99-internal' });
    expect(result.ok).toBe(true);

    // Trigger rollback failure path as well to verify error payloads stay admin-only
    const updaterFail = new BoxUpdaterService(server.db, server.bus, boxManager, updates, {
      fetchImpl: mockFetch,
      dockerSocketPath: '/var/run/docker.sock',
      dockerRequestFn: createMockDocker({ failCreate: true }),
      registryBaseOverride: 'https://registry.example.test',
      healthTimeoutMs: 100,
      healthCheckFn: async () => ({ ok: true, version: '0.2.99' }),
    });
    await expect(
      updaterFail.applyBoxUpdate({ image: 'ghcr.io/rokbot/rokbot-box:v0.2.99-internal' }),
    ).rejects.toBeInstanceOf(HttpError);

    // Emit a member-visible marker after box updates so we know member SSE stream flushed everything prior
    server.bus.publish(
      'transcript',
      { type: 'appended', agentId: memberAgentId, marker: 'after-box-update' },
      { ownerUserId: member.id, agentId: memberAgentId },
    );

    await adminSse.waitForText('"phase":"rolled_back"');
    await memberSse.waitForText('after-box-update');

    const adminFrames = parseSseFrames(adminSse.getText()).filter((f) => f.channel === 'box-updating');
    expect(adminFrames.map((f) => (f.payload as { phase?: string }).phase)).toEqual([
      'recreating',
      'updated',
      'recreating',
      'rolled_back',
    ]);
    expect(adminSse.getText()).toContain('ghcr.io/rokbot/rokbot-box:v0.2.99-internal');

    const memberText = memberSse.getText();
    expect(memberText).not.toContain('box-updating');
    expect(memberText).not.toContain('v0.2.99-internal');
    expect(memberText).not.toContain('sha256:newimg456');
    expect(memberText).not.toContain('internal registry secret token leak');
  });
});
