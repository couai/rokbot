import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BoxManager } from '../src/box/client.js';
import {
  BoxUpdaterService,
  buildRecreatedContainerConfig,
  type DockerContainerInspect,
  type DockerImageConfig,
  type DockerRequestFn,
} from '../src/box/updater.js';
import { EventBus } from '../src/events/bus.js';
import type { HostUpdatesService } from '../src/server/updates.js';
import { HostDatabase } from '../src/storage/db.js';
import { HttpError } from '../src/util/http.js';

const OLD_DIGEST = 'sha256:1111111111111111111111111111111111111111111111111111111111111111';
const NEW_DIGEST = 'sha256:2222222222222222222222222222222222222222222222222222222222222222';
const TARGET_IMAGE = 'ghcr.io/rokbot/rokbot-box:latest';
const OLD_CONTAINER_ID = 'abcdef1234567890fedcba0987654321abcdef1234567890fedcba0987654321';

interface MockContainerRecord {
  id: string;
  name: string;
  image: string;
  imageId: string;
  running: boolean;
  config: DockerContainerInspect['Config'];
  hostConfig: Record<string, unknown>;
  networks: Record<string, Record<string, unknown>>;
}

interface MockDockerHarnessOptions {
  oldContainerConfig?: DockerContainerInspect['Config'];
  oldImageConfig?: DockerImageConfig | null;
  oldImageInspectStatus?: number;
  renameOldStatus?: number;
  createBehavior?: 'ok' | 'http_400' | 'timeout_after_create';
  startNewStatus?: number;
  deleteBackupStatus?: number;
  rollbackDeleteStatus?: number;
  rollbackRenameStatus?: number;
  rollbackStartStatus?: number;
}

function createMockDockerHarness(options: MockDockerHarnessOptions = {}) {
  const containers = new Map<string, MockContainerRecord>();
  const oldContainer: MockContainerRecord = {
    id: OLD_CONTAINER_ID,
    name: 'rokbot-box',
    image: TARGET_IMAGE,
    imageId: 'sha256:oldimg',
    running: true,
    config: options.oldContainerConfig ?? {
      Image: TARGET_IMAGE,
      Hostname: OLD_CONTAINER_ID.slice(0, 12),
      Env: [
        'BOXD_IMAGE_VERSION=0.1.18',
        'BOXD_IMAGE_DIGEST=sha256:stale',
        'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        'TZ=UTC',
        'BOXD_TOKEN=secret-abc',
        'BOXD_FS_ROOTS=/workspace,/extra',
      ],
      Cmd: ['/usr/local/bin/boxd'],
      Entrypoint: ['/entrypoint.sh', '--custom'],
    },
    hostConfig: { Binds: ['rokbot_workspace:/workspace'], ShmSize: 1073741824 },
    networks: { rokbot_net: { Aliases: ['box'] } },
  };
  containers.set(oldContainer.id, oldContainer);

  const oldImageConfig: DockerImageConfig | null =
    options.oldImageConfig === undefined
      ? {
          Env: [
            'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
            'TZ=UTC',
            'BOXD_FS_ROOTS=/workspace',
            'BOXD_IMAGE_VERSION=0.1.18',
          ],
          Cmd: ['/usr/local/bin/boxd'],
          Entrypoint: ['/entrypoint.sh'],
        }
      : options.oldImageConfig;

  const ops: string[] = [];
  let lastCreateBody: Record<string, unknown> | null = null;
  let renameCount = 0;

  const findByIdOrName = (ref: string): MockContainerRecord | undefined => {
    const decoded = decodeURIComponent(ref);
    const direct = containers.get(decoded);
    if (direct) return direct;
    for (const c of containers.values()) {
      if (c.name === decoded) return c;
    }
    return undefined;
  };

  const dockerRequestFn: DockerRequestFn = async (method, apiPath, reqOpts) => {
    const u = new URL(apiPath, 'http://docker.local');
    ops.push(`${method} ${u.pathname}${u.search}`);

    if (method === 'GET' && u.pathname === '/_ping') {
      return { status: 200, text: 'OK' };
    }
    if (method === 'GET' && u.pathname === '/containers/json') {
      const list = Array.from(containers.values()).map((c) => ({
        Id: c.id,
        Names: [`/${c.name}`],
        Image: c.image,
        ImageID: c.imageId,
        State: c.running ? 'running' : 'exited',
      }));
      return { status: 200, text: JSON.stringify(list) };
    }
    if (method === 'POST' && u.pathname === '/images/create') {
      return { status: 200, text: `${JSON.stringify({ status: 'Downloaded newer image' })}\n` };
    }
    if (method === 'GET' && u.pathname.startsWith('/images/') && u.pathname.endsWith('/json')) {
      const imgRef = decodeURIComponent(u.pathname.slice('/images/'.length, -'/json'.length));
      if (imgRef === 'sha256:newimg') {
        return {
          status: 200,
          text: JSON.stringify({
            Id: 'sha256:newimg',
            RepoDigests: [`ghcr.io/rokbot/rokbot-box@${NEW_DIGEST}`],
          }),
        };
      }
      if (imgRef === 'sha256:oldimg') {
        const status = options.oldImageInspectStatus ?? 200;
        if (status >= 400) {
          return { status, text: JSON.stringify({ message: 'image not found' }) };
        }
        return {
          status: 200,
          text: JSON.stringify({
            Id: 'sha256:oldimg',
            RepoDigests: [`ghcr.io/rokbot/rokbot-box@${OLD_DIGEST}`],
            ...(oldImageConfig ? { Config: oldImageConfig } : {}),
          }),
        };
      }
      return { status: 404, text: JSON.stringify({ message: 'no such image' }) };
    }

    if (method === 'POST' && u.pathname === '/containers/create') {
      const reqName = u.searchParams.get('name') ?? '';
      if (Array.from(containers.values()).some((c) => c.name === reqName)) {
        return { status: 409, text: JSON.stringify({ message: `Conflict. Name /${reqName} is already in use.` }) };
      }
      lastCreateBody = (reqOpts?.body ?? null) as Record<string, unknown> | null;
      if (options.createBehavior === 'http_400') {
        return { status: 400, text: JSON.stringify({ message: 'bad container config' }) };
      }
      const created: MockContainerRecord = {
        id: 'ctr-new',
        name: reqName,
        image: TARGET_IMAGE,
        imageId: 'sha256:newimg',
        running: false,
        config: lastCreateBody as DockerContainerInspect['Config'],
        hostConfig: {},
        networks: {},
      };
      containers.set(created.id, created);
      if (options.createBehavior === 'timeout_after_create') {
        throw new Error('Docker Engine API timeout: POST /containers/create');
      }
      return { status: 201, text: JSON.stringify({ Id: created.id }) };
    }

    const inspectMatch = /^\/containers\/([^/]+)\/json$/.exec(u.pathname);
    if (method === 'GET' && inspectMatch) {
      const ctr = findByIdOrName(inspectMatch[1]!);
      if (!ctr) return { status: 404, text: JSON.stringify({ message: 'No such container' }) };
      return {
        status: 200,
        text: JSON.stringify({
          Id: ctr.id,
          Name: `/${ctr.name}`,
          Image: ctr.imageId,
          State: { Running: ctr.running },
          Config: ctr.config,
          HostConfig: ctr.hostConfig,
          NetworkSettings: { Networks: ctr.networks },
        }),
      };
    }

    const stopMatch = /^\/containers\/([^/]+)\/stop$/.exec(u.pathname);
    if (method === 'POST' && stopMatch) {
      const ctr = findByIdOrName(stopMatch[1]!);
      if (!ctr) return { status: 404, text: '' };
      ctr.running = false;
      return { status: 204, text: '' };
    }

    const renameMatch = /^\/containers\/([^/]+)\/rename$/.exec(u.pathname);
    if (method === 'POST' && renameMatch) {
      const ctr = findByIdOrName(renameMatch[1]!);
      const nextName = u.searchParams.get('name') ?? '';
      if (!ctr) return { status: 404, text: JSON.stringify({ message: 'No such container' }) };
      renameCount += 1;
      const isInitialRename = renameCount === 1;
      if (isInitialRename && options.renameOldStatus !== undefined) {
        return { status: options.renameOldStatus, text: JSON.stringify({ message: 'rename failed' }) };
      }
      if (!isInitialRename && options.rollbackRenameStatus !== undefined) {
        return { status: options.rollbackRenameStatus, text: JSON.stringify({ message: 'restore rename failed' }) };
      }
      for (const other of containers.values()) {
        if (other.id !== ctr.id && other.name === nextName) {
          return { status: 409, text: JSON.stringify({ message: `Conflict: /${nextName} is in use` }) };
        }
      }
      ctr.name = nextName;
      return { status: 204, text: '' };
    }

    const startMatch = /^\/containers\/([^/]+)\/start$/.exec(u.pathname);
    if (method === 'POST' && startMatch) {
      const ctr = findByIdOrName(startMatch[1]!);
      if (!ctr) return { status: 404, text: JSON.stringify({ message: 'No such container' }) };
      if (ctr.id === 'ctr-new' && options.startNewStatus !== undefined) {
        return { status: options.startNewStatus, text: JSON.stringify({ message: 'start failed' }) };
      }
      if (ctr.id === OLD_CONTAINER_ID && options.rollbackStartStatus !== undefined) {
        if (options.rollbackStartStatus === 304) {
          ctr.running = true;
        }
        return { status: options.rollbackStartStatus, text: '' };
      }
      ctr.running = true;
      return { status: 204, text: '' };
    }

    const deleteMatch = /^\/containers\/([^/]+)$/.exec(u.pathname);
    if (method === 'DELETE' && deleteMatch) {
      const ref = decodeURIComponent(deleteMatch[1]!);
      const ctr = findByIdOrName(ref);
      if (ctr?.id === OLD_CONTAINER_ID && options.deleteBackupStatus !== undefined) {
        return { status: options.deleteBackupStatus, text: JSON.stringify({ message: 'delete backup failed' }) };
      }
      if (ctr?.id !== OLD_CONTAINER_ID && options.rollbackDeleteStatus !== undefined) {
        return { status: options.rollbackDeleteStatus, text: JSON.stringify({ message: 'rollback delete failed' }) };
      }
      if (!ctr) {
        return { status: 404, text: JSON.stringify({ message: 'No such container' }) };
      }
      containers.delete(ctr.id);
      return { status: 204, text: '' };
    }

    return { status: 404, text: '' };
  };

  return {
    dockerRequestFn,
    containers,
    ops,
    getLastCreateBody: () => lastCreateBody,
  };
}

const cleanupDbs: HostDatabase[] = [];
const cleanupDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  while (cleanupDbs.length > 0) {
    cleanupDbs.pop()?.close();
  }
  while (cleanupDirs.length > 0) {
    fs.rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

function createUpdaterFixture(opts: {
  dockerOptions?: MockDockerHarnessOptions;
  healthOk?: boolean;
}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-box-updater-'));
  cleanupDirs.push(tmpDir);
  const db = new HostDatabase(tmpDir);
  cleanupDbs.push(db);
  const bus = new EventBus(db);
  const publishedEvents: Array<{ channel: string; payload: Record<string, unknown> }> = [];
  const origPublish = bus.publish.bind(bus);
  vi.spyOn(bus, 'publish').mockImplementation((channel, payload, eventOpts) => {
    if (channel === 'box-updating' && payload && typeof payload === 'object') {
      publishedEvents.push({ channel, payload: payload as Record<string, unknown> });
    }
    return origPublish(channel, payload, eventOpts);
  });

  const boxManager = {
    getConfig: () => ({ mode: 'none' }),
    getDefaultEndpoint: () => null,
  } as unknown as BoxManager;
  const updates = {
    getCachedManifest: () => null,
  } as unknown as HostUpdatesService;

  const docker = createMockDockerHarness(opts.dockerOptions);
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('/v2/rokbot/rokbot-box/manifests/latest')) {
      return new Response('', {
        status: 200,
        headers: { 'docker-content-digest': NEW_DIGEST },
      });
    }
    return new Response('not found', { status: 404 });
  };

  const updater = new BoxUpdaterService(db, bus, boxManager, updates, {
    fetchImpl: mockFetch,
    dockerRequestFn: docker.dockerRequestFn,
    healthTimeoutMs: 100,
    healthCheckFn: async () => ({ ok: opts.healthOk ?? true, version: '0.2.0' }),
  });

  return { db, bus, docker, updater, publishedEvents };
}

describe('buildRecreatedContainerConfig', () => {
  it('strips baked BOXD_IMAGE_* vars and old image defaults while preserving user overrides', () => {
    const oldInsp: Pick<DockerContainerInspect, 'Id' | 'Config'> = {
      Id: OLD_CONTAINER_ID,
      Config: {
        Image: 'ghcr.io/rokbot/rokbot-box:0.1.18',
        Hostname: OLD_CONTAINER_ID.slice(0, 12),
        Env: [
          'BOXD_IMAGE_VERSION=0.1.18',
          'BOXD_IMAGE_DIGEST=sha256:olddigest',
          'BOXD_IMAGE_VERSION_CUSTOM=keep-me',
          'PATH=/usr/local/bin:/usr/bin',
          'TZ=UTC',
          'BOXD_FS_ROOTS=/workspace,/data',
          'BOXD_TOKEN=secret-xyz',
        ],
        Cmd: ['/usr/local/bin/boxd'],
        Entrypoint: ['/entrypoint.sh', '--custom'],
        Labels: { 'com.docker.compose.service': 'box' },
        WorkingDir: '/workspace',
      },
    };
    const oldImageConfig: DockerImageConfig = {
      Env: [
        'PATH=/usr/local/bin:/usr/bin',
        'TZ=UTC',
        'BOXD_FS_ROOTS=/workspace',
        'BOXD_IMAGE_VERSION=0.1.18',
      ],
      Cmd: ['/usr/local/bin/boxd'],
      Entrypoint: ['/entrypoint.sh'],
    };

    const next = buildRecreatedContainerConfig(oldInsp, TARGET_IMAGE, oldImageConfig);

    expect(next.Image).toBe(TARGET_IMAGE);
    expect(next.Env).toEqual([
      'BOXD_IMAGE_VERSION_CUSTOM=keep-me',
      'BOXD_FS_ROOTS=/workspace,/data',
      'BOXD_TOKEN=secret-xyz',
    ]);
    expect(next.Hostname).toBeUndefined();
    expect(next.Cmd).toBeUndefined();
    expect(next.Entrypoint).toEqual(['/entrypoint.sh', '--custom']);
    expect(next.Labels).toEqual({ 'com.docker.compose.service': 'box' });
    expect(next.WorkingDir).toBe('/workspace');
    // Original object must not be mutated.
    expect(oldInsp.Config?.Hostname).toBe(OLD_CONTAINER_ID.slice(0, 12));
  });

  it('strips BOXD_IMAGE_VERSION and BOXD_IMAGE_DIGEST even when oldImageConfig is unavailable', () => {
    const oldInsp: Pick<DockerContainerInspect, 'Id' | 'Config'> = {
      Id: OLD_CONTAINER_ID,
      Config: {
        Image: TARGET_IMAGE,
        Hostname: 'custom-box-host',
        Env: [
          'BOXD_IMAGE_VERSION=0.1.18',
          'BOXD_IMAGE_DIGEST=sha256:olddigest',
          'BOXD_TOKEN=secret-xyz',
        ],
        Cmd: ['/usr/local/bin/boxd', '--port', '8080'],
        Entrypoint: ['/entrypoint.sh'],
      },
    };

    const next = buildRecreatedContainerConfig(oldInsp, TARGET_IMAGE, null);

    expect(next.Env).toEqual(['BOXD_TOKEN=secret-xyz']);
    expect(next.Hostname).toBe('custom-box-host');
    expect(next.Cmd).toEqual(['/usr/local/bin/boxd', '--port', '8080']);
    expect(next.Entrypoint).toEqual(['/entrypoint.sh']);
  });

  it('omits Env completely when every inherited entry was baked or matched old image defaults', () => {
    const next = buildRecreatedContainerConfig(
      {
        Id: OLD_CONTAINER_ID,
        Config: {
          Env: ['BOXD_IMAGE_VERSION=0.1.18', 'BOXD_IMAGE_DIGEST=sha256:old', 'PATH=/usr/bin'],
          Entrypoint: ['/entrypoint.sh'],
        },
      },
      TARGET_IMAGE,
      {
        Env: ['PATH=/usr/bin'],
        Entrypoint: ['/entrypoint.sh'],
      },
    );

    expect('Env' in next).toBe(false);
    expect('Entrypoint' in next).toBe(false);
  });
});

describe('BoxUpdaterService commit point, rollback status checks, and config cleanup', () => {
  it('inspects old image config and sends cleaned container config on recreate', async () => {
    const { updater, docker, publishedEvents } = createUpdaterFixture({});

    const res = await updater.applyBoxUpdate();

    expect(res.ok).toBe(true);
    expect(res.rolledBack).toBe(false);
    expect(res.newDigest).toBe(NEW_DIGEST);

    const createBody = docker.getLastCreateBody();
    expect(createBody).not.toBeNull();
    expect(createBody?.Image).toBe(TARGET_IMAGE);
    expect(createBody?.Env).toEqual([
      'BOXD_TOKEN=secret-abc',
      'BOXD_FS_ROOTS=/workspace,/extra',
    ]);
    expect(createBody?.Hostname).toBeUndefined();
    expect(createBody?.Cmd).toBeUndefined();
    expect(createBody?.Entrypoint).toEqual(['/entrypoint.sh', '--custom']);
    expect((createBody?.HostConfig as { Binds?: string[] })?.Binds).toEqual(['rokbot_workspace:/workspace']);

    expect(docker.containers.has('ctr-new')).toBe(true);
    expect(docker.containers.get('ctr-new')?.running).toBe(true);
    expect(docker.containers.has(OLD_CONTAINER_ID)).toBe(false);
    expect(publishedEvents.map((e) => e.payload.phase)).toEqual(['recreating', 'updated']);
  });

  it('still strips baked BOXD_IMAGE_* vars when old image inspect returns 404', async () => {
    const { updater, docker } = createUpdaterFixture({
      dockerOptions: { oldImageInspectStatus: 404 },
    });

    const res = await updater.applyBoxUpdate();

    expect(res.ok).toBe(true);
    const createBody = docker.getLastCreateBody();
    expect(createBody?.Env).toEqual([
      'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      'TZ=UTC',
      'BOXD_TOKEN=secret-abc',
      'BOXD_FS_ROOTS=/workspace,/extra',
    ]);
    expect(createBody?.Hostname).toBeUndefined();
    expect(createBody?.Cmd).toEqual(['/usr/local/bin/boxd']);
  });

  it('never rolls back a healthy new container when saveState throws after backup deletion', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { db, updater, docker, publishedEvents } = createUpdaterFixture({});

    const origSetJsonScope = db.setJsonScope.bind(db);
    let stateWriteCount = 0;
    vi.spyOn(db, 'setJsonScope').mockImplementation((scope, value) => {
      if (scope === 'box_updater_state') {
        stateWriteCount += 1;
        // First write happens inside checkForUpdates; second write happens post-commit.
        if (stateWriteCount >= 2) {
          throw new Error('SQLITE_FULL: database or disk is full');
        }
      }
      return origSetJsonScope(scope, value);
    });

    const res = await updater.applyBoxUpdate();

    expect(res.ok).toBe(true);
    expect(res.rolledBack).toBe(false);
    expect(docker.containers.has('ctr-new')).toBe(true);
    expect(docker.containers.get('ctr-new')?.running).toBe(true);
    expect(docker.containers.has(OLD_CONTAINER_ID)).toBe(false);
    expect(docker.ops.some((op) => op.startsWith('DELETE /containers/ctr-new'))).toBe(false);
    expect(publishedEvents.map((e) => e.payload.phase)).toEqual(['recreating', 'updated']);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('failed to persist updater state'),
      expect.stringContaining('SQLITE_FULL'),
    );
  });

  it('never rolls back a healthy new container when bus.publish throws on updated event', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { bus, updater, docker } = createUpdaterFixture({});

    const phasesSeen: string[] = [];
    vi.spyOn(bus, 'publish').mockImplementation((channel, payload) => {
      if (channel === 'box-updating' && payload && typeof payload === 'object') {
        const phase = String((payload as { phase?: unknown }).phase ?? '');
        phasesSeen.push(phase);
        if (phase === 'updated') {
          throw new Error('SSE subscriber exploded');
        }
      }
      return { id: 'evt-1', seq: 1, channel, payload, createdAtMs: Date.now() };
    });

    const res = await updater.applyBoxUpdate();

    expect(res.ok).toBe(true);
    expect(docker.containers.has('ctr-new')).toBe(true);
    expect(docker.containers.get('ctr-new')?.running).toBe(true);
    expect(docker.ops.some((op) => op.startsWith('DELETE /containers/ctr-new'))).toBe(false);
    expect(phasesSeen).toEqual(['recreating', 'updated']);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('failed to publish box-updating event'),
      expect.stringContaining('SSE subscriber exploded'),
    );
  });

  it('logs a warning without rolling back when post-commit backup deletion returns non-2xx', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { updater, docker, publishedEvents } = createUpdaterFixture({
      dockerOptions: { deleteBackupStatus: 500 },
    });

    const res = await updater.applyBoxUpdate();

    expect(res.ok).toBe(true);
    expect(docker.containers.has('ctr-new')).toBe(true);
    expect(docker.containers.get('ctr-new')?.running).toBe(true);
    expect(docker.ops.some((op) => op.startsWith('DELETE /containers/ctr-new'))).toBe(false);
    expect(publishedEvents.map((e) => e.payload.phase)).toEqual(['recreating', 'updated']);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('HTTP 500'));
  });

  it('frees origName and rolls back cleanly when POST /containers/create times out after creating the container', async () => {
    const { updater, docker, publishedEvents } = createUpdaterFixture({
      dockerOptions: { createBehavior: 'timeout_after_create' },
    });

    await expect(updater.applyBoxUpdate()).rejects.toSatisfy((err: unknown) => {
      return err instanceof HttpError && err.status === 502 && /已自动回滚/.test(err.message);
    });

    expect(docker.ops).toContain('DELETE /containers/rokbot-box?force=1');
    expect(docker.containers.has('ctr-new')).toBe(false);
    expect(docker.containers.get(OLD_CONTAINER_ID)?.name).toBe('rokbot-box');
    expect(docker.containers.get(OLD_CONTAINER_ID)?.running).toBe(true);
    expect(publishedEvents.map((e) => e.payload.phase)).toEqual(['recreating', 'rolled_back']);
  });

  it('treats DELETE 404 and start 304 as valid rollback statuses when create fails before container creation', async () => {
    const { updater, docker, publishedEvents } = createUpdaterFixture({
      dockerOptions: {
        createBehavior: 'http_400',
        rollbackStartStatus: 304,
      },
    });

    await expect(updater.applyBoxUpdate()).rejects.toSatisfy((err: unknown) => {
      return err instanceof HttpError && err.status === 502 && /已自动回滚/.test(err.message);
    });

    expect(docker.ops).toContain('DELETE /containers/rokbot-box?force=1');
    expect(docker.containers.get(OLD_CONTAINER_ID)?.name).toBe('rokbot-box');
    expect(docker.containers.get(OLD_CONTAINER_ID)?.running).toBe(true);
    expect(publishedEvents.map((e) => e.payload.phase)).toEqual(['recreating', 'rolled_back']);
  });

  it('does NOT delete origName during rollback when renaming the old container to backup failed', async () => {
    const { updater, docker, publishedEvents } = createUpdaterFixture({
      dockerOptions: { renameOldStatus: 500 },
    });

    await expect(updater.applyBoxUpdate()).rejects.toSatisfy((err: unknown) => {
      return err instanceof HttpError && err.status === 502 && /已自动回滚/.test(err.message);
    });

    expect(docker.ops.some((op) => op.startsWith('DELETE /containers/'))).toBe(false);
    expect(docker.containers.has(OLD_CONTAINER_ID)).toBe(true);
    expect(docker.containers.get(OLD_CONTAINER_ID)?.name).toBe('rokbot-box');
    expect(docker.containers.get(OLD_CONTAINER_ID)?.running).toBe(true);
    expect(publishedEvents.map((e) => e.payload.phase)).toEqual(['recreating', 'rolled_back']);
  });

  it('emits rollback_failed instead of rolled_back when rollback DELETE fails and blocks restore rename', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { updater, publishedEvents } = createUpdaterFixture({
      healthOk: false,
      dockerOptions: { rollbackDeleteStatus: 500 },
    });

    await expect(updater.applyBoxUpdate()).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof HttpError &&
        err.status === 502 &&
        /自动回滚失败/.test(err.message) &&
        !/已自动回滚/.test(err.message) &&
        err.message.includes('HTTP 500') &&
        err.message.includes('HTTP 409')
      );
    });

    const phases = publishedEvents.map((e) => e.payload.phase);
    expect(phases).toEqual(['recreating', 'rollback_failed']);
    expect(publishedEvents[1]?.payload.backupContainerName).toMatch(/^rokbot-box-bak-/);
    expect(String(publishedEvents[1]?.payload.rollbackError)).toContain('HTTP 500');
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('rollback failed'));
  });

  it('emits rollback_failed instead of rolled_back when restoring start of backup container returns 500', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { updater, publishedEvents } = createUpdaterFixture({
      healthOk: false,
      dockerOptions: { rollbackStartStatus: 500 },
    });

    await expect(updater.applyBoxUpdate()).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof HttpError &&
        err.status === 502 &&
        /自动回滚失败/.test(err.message) &&
        !/已自动回滚/.test(err.message) &&
        err.message.includes('restore start')
      );
    });

    expect(publishedEvents.map((e) => e.payload.phase)).toEqual(['recreating', 'rollback_failed']);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('restore start'));
  });
});
