import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CredentialStore, type SafeCipher } from '../src/main/credential-store.js';
import { CuaDriver, CuaHostRelay, createNullSafeAdapter } from '../src/main/cua-driver.js';
import { HostBridge } from '../src/main/host-bridge.js';
import {
  computeLegacyMachineId,
  HOST_APPROVAL_PREFIX,
  LegacyHostComputerBridge,
} from '../src/main/legacy-host-computer.js';
import { LocalPermissionStore } from '../src/main/local-permissions.js';

const testCipher: SafeCipher = {
  isEncryptionAvailable: () => true,
  encryptString: (plain) => Buffer.from(`enc:${plain}`, 'utf8'),
  decryptString: (encrypted) => {
    const s = encrypted.toString('utf8');
    if (!s.startsWith('enc:')) throw new Error('bad cipher');
    return s.slice(4);
  },
};

function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() - start >= timeoutMs) {
        reject(new Error('waitFor timed out'));
        return;
      }
      setTimeout(tick, 15);
    };
    tick();
  });
}

interface MockLegacyHost {
  baseUrl: string;
  close: () => Promise<void>;
  capRequests: Array<{ url: string; origin?: string }>;
  execRequests: Array<{ origin?: string }>;
  capHelloFrames: Array<Record<string, unknown>>;
  execHelloFrames: Array<Record<string, unknown>>;
  capFrames: Array<Record<string, unknown>>;
  execFrames: Array<Record<string, unknown>>;
  getComputers: () => Array<{
    id: string;
    label: string;
    connected: boolean;
    platform: string;
    capabilities: string[];
  }>;
  sendCapFrame: (frame: Record<string, unknown>) => void;
  sendExecFrame: (frame: Record<string, unknown>) => void;
  waitForCapResult: (requestId: string) => Promise<Record<string, unknown>>;
  waitForPluginResult: (requestId: string) => Promise<Record<string, unknown>>;
  waitForExecFramesUntilClose: (requestId: string) => Promise<Array<Record<string, unknown>>>;
  waitForTransferReply: (requestId: string) => Promise<Record<string, unknown>>;
  waitForFileReply: (requestId: string) => Promise<Record<string, unknown>>;
  setHelloStatusOverride: (fn: (attempt: number, frame: Record<string, unknown>) => number | null) => void;
  isCapConnected: () => boolean;
  isExecConnected: () => boolean;
}

async function startMockLegacyHost(): Promise<MockLegacyHost> {
  const capRequests: Array<{ url: string; origin?: string }> = [];
  const execRequests: Array<{ origin?: string }> = [];
  const capHelloFrames: Array<Record<string, unknown>> = [];
  const execHelloFrames: Array<Record<string, unknown>> = [];
  const capFrames: Array<Record<string, unknown>> = [];
  const execFrames: Array<Record<string, unknown>> = [];

  let capRes: http.ServerResponse | null = null;
  let execRes: http.ServerResponse | null = null;
  let capProviderId = '';
  let execProviderId = '';
  let capMachineId = '';
  let capPlatform = 'darwin';
  let capLabel = '';
  let execComputerId = '';
  let execLabel = '';
  let helloAttempt = 0;
  let helloStatusOverride: ((attempt: number, frame: Record<string, unknown>) => number | null) | null = null;

  const platformPrefix = (p: string) => (p === 'win32' ? 'win' : p === 'linux' ? 'linux' : 'mac');

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const auth = req.headers.authorization;
    if (url.pathname.startsWith('/desktop-capabilities/') || url.pathname.startsWith('/local-exec/')) {
      if (req.headers.origin !== undefined) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Origin rejected' }));
        return;
      }
      if (!auth?.startsWith('Bearer ')) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }
    }

    if (req.method === 'POST' && url.pathname === '/local/computers/register') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/getHostSettings') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ localToolPermission: 'ask' }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/desktop-capabilities/requests') {
      capRequests.push({ url: req.url ?? '', origin: req.headers.origin });
      capPlatform = url.searchParams.get('platform') ?? 'darwin';
      capProviderId = `cap-${crypto.randomUUID()}`;
      capMachineId = `${platformPrefix(capPlatform)}-dev-123`;
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-store',
      });
      capRes = res;
      res.write(`data: ${JSON.stringify({ kind: 'welcome', providerId: capProviderId, machineId: capMachineId })}\n\n`);
      res.once('close', () => {
        if (capRes === res) {
          capRes = null;
          capLabel = '';
        }
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/desktop-capabilities/responses') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        providerId?: string;
        frames?: Array<Record<string, unknown>>;
      };
      if (body.providerId !== capProviderId) {
        res.writeHead(409, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Provider session expired' }));
        return;
      }
      for (const frame of body.frames ?? []) {
        if (frame.kind === 'hello') {
          helloAttempt += 1;
          const override = helloStatusOverride?.(helloAttempt, frame);
          if (override !== null && override !== undefined) {
            res.writeHead(override, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: `Rejected hello (${override})` }));
            return;
          }
          capHelloFrames.push(frame);
          capLabel = String(frame.label ?? '');
        }
        capFrames.push(frame);
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/local-exec/requests') {
      execRequests.push({ origin: req.headers.origin });
      execProviderId = `exec-${crypto.randomUUID()}`;
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-store',
      });
      execRes = res;
      res.write(`data: ${JSON.stringify({ kind: 'welcome', providerId: execProviderId })}\n\n`);
      res.once('close', () => {
        if (execRes === res) {
          execRes = null;
          execComputerId = '';
        }
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/local-exec/responses') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        providerId?: string;
        frames?: Array<Record<string, unknown>>;
      };
      for (const frame of body.frames ?? []) {
        if (frame.kind === 'hello') {
          execHelloFrames.push(frame);
          execComputerId = String(frame.computerId ?? '');
          execLabel = String(frame.label ?? '');
        }
        execFrames.push(frame);
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    close: async () => {
      capRes?.destroy();
      execRes?.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
    capRequests,
    execRequests,
    capHelloFrames,
    execHelloFrames,
    capFrames,
    execFrames,
    getComputers: () => {
      const byId = new Map<
        string,
        { id: string; label: string; connected: boolean; platform: string; capabilities: string[] }
      >();
      if (execComputerId) {
        byId.set(execComputerId, {
          id: execComputerId,
          label: execLabel,
          connected: true,
          platform: execComputerId.startsWith('win-')
            ? 'win32'
            : execComputerId.startsWith('linux-')
              ? 'linux'
              : 'darwin',
          capabilities: ['exec', 'files'],
        });
      }
      if (capMachineId && capLabel) {
        const prev = byId.get(capMachineId);
        byId.set(capMachineId, {
          id: capMachineId,
          label: capLabel,
          connected: true,
          platform: capPlatform,
          capabilities: [...new Set([...(prev?.capabilities ?? []), 'gui'])],
        });
      }
      return [...byId.values()];
    },
    sendCapFrame: (frame) => {
      capRes?.write(`data: ${JSON.stringify(frame)}\n\n`);
    },
    sendExecFrame: (frame) => {
      execRes?.write(`data: ${JSON.stringify(frame)}\n\n`);
    },
    waitForCapResult: async (requestId) => {
      let found: Record<string, unknown> | undefined;
      await waitFor(() => {
        found = capFrames.find((f) => f.kind === 'result' && f.requestId === requestId);
        return Boolean(found);
      });
      return found!;
    },
    waitForPluginResult: async (requestId) => {
      let found: Record<string, unknown> | undefined;
      await waitFor(() => {
        found = capFrames.find((f) => f.kind === 'plugin_command_result' && f.requestId === requestId);
        return Boolean(found);
      });
      return found!;
    },
    waitForExecFramesUntilClose: async (requestId) => {
      await waitFor(() =>
        execFrames.some(
          (f) =>
            f.requestId === requestId &&
            f.kind === 'control' &&
            Boolean(
              (f.message as { streamClose?: unknown; throw?: unknown } | undefined)?.streamClose ||
                (f.message as { streamClose?: unknown; throw?: unknown } | undefined)?.throw,
            ),
        ),
      );
      return execFrames.filter((f) => f.requestId === requestId);
    },
    waitForTransferReply: async (requestId) => {
      let found: Record<string, unknown> | undefined;
      await waitFor(() => {
        found = execFrames.find(
          (f) =>
            f.requestId === requestId &&
            f.kind === 'client' &&
            (f.message as { rokbotFileTransfer?: boolean } | undefined)?.rokbotFileTransfer === true,
        );
        return Boolean(found);
      });
      return (found!.message ?? {}) as Record<string, unknown>;
    },
    waitForFileReply: async (requestId) => {
      let found: Record<string, unknown> | undefined;
      await waitFor(() => {
        found = execFrames.find(
          (f) => f.requestId === requestId && (f.kind === 'file' || f.kind === 'file-error'),
        );
        return Boolean(found);
      });
      return found!;
    },
    setHelloStatusOverride: (fn) => {
      helloStatusOverride = fn;
    },
    isCapConnected: () => Boolean(capRes && !capRes.destroyed),
    isExecConnected: () => Boolean(execRes && !execRes.destroyed),
  };
}

describe('LegacyHostComputerBridge & CuaHostRelay legacy fallback', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn().catch(() => undefined);
    }
  });

  async function setupEnv(gatewayUrl: string, opts?: { platform?: 'darwin' | 'win32' | 'linux' }) {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-legacy-comp-'));
    cleanups.push(() => fs.rm(tmpDir, { recursive: true, force: true }));
    const store = new CredentialStore({
      filePath: path.join(tmpDir, 'accounts.json'),
      cipher: testCipher,
    });
    await store.load();
    await store.upsertAccount({
      gatewayUrl,
      deviceId: 'dev-123',
      clientDeviceId: 'client-uuid-999',
      token: 'T'.repeat(43),
      label: 'Legacy Host',
      makeActive: true,
    });
    const permStore = new LocalPermissionStore({
      baseDir: path.join(tmpDir, 'local-exec'),
      defaultPermission: 'ask',
    });
    await permStore.load();
    const platform = opts?.platform ?? 'darwin';
    const driver = new CuaDriver({
      platform,
      adapter: createNullSafeAdapter(platform),
      machineId: 'client-uuid-999',
      permissionStore: permStore,
    });
    const hostBridge = new HostBridge({
      store,
      platform,
      clientDeviceId: 'client-uuid-999',
    });
    return { tmpDir, store, permStore, driver, hostBridge };
  }

  it('falls back from 404 /local/computers/register and merges both Legacy channels into one computer', async () => {
    const host = await startMockLegacyHost();
    cleanups.push(() => host.close());
    const env = await setupEnv(host.baseUrl, { platform: 'win32' });

    const relay = new CuaHostRelay({
      driver: env.driver,
      hostBridge: env.hostBridge,
      store: env.store,
      machineId: 'client-uuid-999',
      label: 'MyWinPC',
      permissionStore: env.permStore,
      userDataDir: env.tmpDir,
    });
    cleanups.push(async () => relay.stop());

    await relay.registerNow();
    await waitFor(() => host.capHelloFrames.length > 0 && host.execHelloFrames.length > 0);

    // No Origin header sent on either channel, and non-darwin passes ?platform=win32
    expect(host.capRequests[0]?.origin).toBeUndefined();
    expect(host.capRequests[0]?.url).toBe('/desktop-capabilities/requests?platform=win32');
    expect(host.execRequests[0]?.origin).toBeUndefined();

    // Both channels report identical Legacy machineId derived from account.deviceId
    expect(host.execHelloFrames[0]?.computerId).toBe(computeLegacyMachineId('win32', 'dev-123'));
    expect(host.execHelloFrames[0]?.computerId).toBe('win-dev-123');
    expect(host.execHelloFrames[0]?.variant).toBe('rokbot-chunked-v1');

    const computers = host.getComputers();
    expect(computers).toHaveLength(1);
    expect(computers[0]).toEqual({
      id: 'win-dev-123',
      label: 'MyWinPC',
      connected: true,
      platform: 'win32',
      capabilities: ['exec', 'files', 'gui'],
    });
  });

  it('performs 3-tier hello fallback (full -> pre-plugin -> legacy) on HTTP 400', async () => {
    const host = await startMockLegacyHost();
    cleanups.push(() => host.close());
    host.setHelloStatusOverride((attempt) => (attempt <= 2 ? 400 : null));

    const env = await setupEnv(host.baseUrl, { platform: 'darwin' });
    const bridge = new LegacyHostComputerBridge({
      driver: env.driver,
      hostBridge: env.hostBridge,
      permissionStore: env.permStore,
      userDataDir: env.tmpDir,
      label: 'FallbackMac',
      platform: 'darwin',
    });
    cleanups.push(async () => bridge.stop());
    bridge.start();

    await waitFor(() => host.capHelloFrames.length === 1);
    expect(host.capRequests[0]?.url).toBe('/desktop-capabilities/requests');
    const hello = host.capHelloFrames[0]!;
    expect(hello.plugins).toBeUndefined();
    const toolNames = (hello.tools as Array<{ name: string }>).map((t) => t.name);
    expect(toolNames).toContain('computer_screenshot');
    expect(toolNames.every((n) => n.startsWith('computer_'))).toBe(true);
  });

  it('executes CUA calls, enforces ask/approval replay/never policy, and handles plugin_command', async () => {
    const host = await startMockLegacyHost();
    cleanups.push(() => host.close());
    const env = await setupEnv(host.baseUrl, { platform: 'darwin' });
    const bridge = new LegacyHostComputerBridge({
      driver: env.driver,
      hostBridge: env.hostBridge,
      permissionStore: env.permStore,
      userDataDir: env.tmpDir,
      label: 'MacStudio',
      platform: 'darwin',
    });
    cleanups.push(async () => bridge.stop());
    bridge.start();
    await waitFor(() => host.capHelloFrames.length === 1);

    // 1. Screenshot (non-mutating) succeeds under permission=ask
    host.sendCapFrame({
      kind: 'call',
      requestId: 'shot-1',
      toolId: 'computer_screenshot',
      arguments: {},
    });
    const shotRes = await host.waitForCapResult('shot-1');
    const shotOutcome = shotRes.outcome as { status: string; outputJson: string };
    expect(shotOutcome.status).toBe('done');
    const parsedShot = JSON.parse(shotOutcome.outputJson) as {
      isError: boolean;
      content: Array<{ type: string; data?: string; mimeType?: string }>;
    };
    expect(parsedShot.isError).toBe(false);
    expect(parsedShot.content.some((c) => c.type === 'image' && Boolean(c.data))).toBe(true);

    // 2. Mutating click without approval returns ask
    host.sendCapFrame({
      kind: 'call',
      requestId: 'click-ask',
      toolId: 'computer_click',
      arguments: { coordinate: [100, 120] },
    });
    const askOutcome = (await host.waitForCapResult('click-ask')).outcome as { status: string };
    expect(askOutcome.status).toBe('ask');

    // 3. Click with Host approval token succeeds once, replay rejected
    const token = `${HOST_APPROVAL_PREFIX}one-shot-1`;
    host.sendCapFrame({
      kind: 'call',
      requestId: 'click-ok',
      toolId: 'cua_click',
      arguments: { x: 100, y: 120 },
      approvalId: token,
    });
    const okOutcome = (await host.waitForCapResult('click-ok')).outcome as { status: string };
    expect(okOutcome.status).toBe('done');

    host.sendCapFrame({
      kind: 'call',
      requestId: 'click-replay',
      toolId: 'cua_click',
      arguments: { x: 100, y: 120 },
      approvalId: token,
    });
    const replayOutcome = (await host.waitForCapResult('click-replay')).outcome as {
      status: string;
      error?: string;
    };
    expect(replayOutcome.status).toBe('failed');
    expect(replayOutcome.error).toMatch(/already used/i);

    // 4. permission=never blocks even read actions while keeping computer connected
    await env.permStore.setPermission('never');
    host.sendCapFrame({
      kind: 'call',
      requestId: 'shot-never',
      toolId: 'cua_screenshot',
      arguments: {},
    });
    const neverOutcome = (await host.waitForCapResult('shot-never')).outcome as { status: string };
    expect(neverOutcome.status).toBe('failed');
    expect(host.isCapConnected()).toBe(true);

    // 5. plugin_command for cua-driver & __host__
    host.sendCapFrame({
      kind: 'plugin_command',
      requestId: 'plg-1',
      pluginId: 'cua-driver',
      command: 'status',
      args: {},
    });
    const plgRes = await host.waitForPluginResult('plg-1');
    expect(plgRes.ok).toBe(true);
    expect((plgRes.data as { pluginId: string }).pluginId).toBe('cua-driver');

    host.sendCapFrame({
      kind: 'plugin_command',
      requestId: 'plg-host',
      pluginId: '__host__',
      command: 'list',
      args: {},
    });
    const hostPlgRes = await host.waitForPluginResult('plg-host');
    expect(hostPlgRes.ok).toBe(true);
  });

  it('handles local-exec shell/fs ops, chunked SHA-256 transfers, sensitive path blocks, and cancel', async () => {
    const host = await startMockLegacyHost();
    cleanups.push(() => host.close());
    const env = await setupEnv(host.baseUrl, { platform: 'darwin' });
    await env.permStore.setPermission('always');
    const localRoot = path.join(env.tmpDir, 'local-exec', 'workspace');

    const bridge = new LegacyHostComputerBridge({
      driver: env.driver,
      hostBridge: env.hostBridge,
      permissionStore: env.permStore,
      userDataDir: env.tmpDir,
      localRoot,
      label: 'ExecMac',
      platform: 'darwin',
    });
    cleanups.push(async () => bridge.stop());
    bridge.start();
    await waitFor(() => host.execHelloFrames.length === 1);

    // shellStreamArgs
    host.sendExecFrame({
      kind: 'exec',
      requestId: 'sh-1',
      serverMessage: { id: 1, shellStreamArgs: { command: 'echo hello-legacy', workingDirectory: localRoot } },
    });
    const shFrames = await host.waitForExecFramesUntilClose('sh-1');
    const stdoutText = shFrames
      .map((f) => (f.message as { shellStream?: { stdout?: { data?: string } } } | undefined)?.shellStream?.stdout?.data ?? '')
      .join('');
    expect(stdoutText).toContain('hello-legacy');
    expect(
      shFrames.some(
        (f) => (f.message as { shellStream?: { exit?: { code?: number } } } | undefined)?.shellStream?.exit?.code === 0,
      ),
    ).toBe(true);

    // writeArgs + readArgs + lsArgs + grepArgs + deleteArgs
    const targetFile = path.join(localRoot, 'note.txt');
    host.sendExecFrame({
      kind: 'exec',
      requestId: 'wr-1',
      serverMessage: { id: 2, writeArgs: { path: targetFile, fileText: 'alpha\nbeta-token\ngamma', confineToWorkspace: true } },
    });
    const wrFrames = await host.waitForExecFramesUntilClose('wr-1');
    expect((wrFrames[0]?.message as { writeResult?: { success?: { linesCreated?: number } } })?.writeResult?.success?.linesCreated).toBe(3);

    host.sendExecFrame({
      kind: 'exec',
      requestId: 'rd-1',
      serverMessage: { id: 3, readArgs: { path: targetFile, offset: 2, limit: 1 } },
    });
    const rdFrames = await host.waitForExecFramesUntilClose('rd-1');
    expect((rdFrames[0]?.message as { readResult?: { success?: { content?: string } } })?.readResult?.success?.content).toBe('beta-token');

    host.sendExecFrame({
      kind: 'exec',
      requestId: 'ls-1',
      serverMessage: { id: 4, lsArgs: { path: localRoot } },
    });
    const lsFrames = await host.waitForExecFramesUntilClose('ls-1');
    expect(
      ((lsFrames[0]?.message as { lsResult?: { success?: { directoryTreeRoot?: { childrenFiles?: Array<{ name: string }> } } } })
        ?.lsResult?.success?.directoryTreeRoot?.childrenFiles ?? []
      ).map((f) => f.name),
    ).toContain('note.txt');

    host.sendExecFrame({
      kind: 'exec',
      requestId: 'gr-1',
      serverMessage: { id: 5, grepArgs: { path: localRoot, pattern: 'beta-token', outputMode: 'content' } },
    });
    const grFrames = await host.waitForExecFramesUntilClose('gr-1');
    const grRes = (grFrames[0]?.message as {
      grepResult?: {
        success?: {
          workspaceResults?: Record<string, { content?: { matches?: Array<{ file: string }> } }>;
        };
      };
    })?.grepResult?.success?.workspaceResults?.[localRoot];
    expect(grRes?.content?.matches?.[0]?.file).toBe(targetFile);

    // ReDoS / unsafe grep regex must be rejected cleanly with grepResult.error
    host.sendExecFrame({
      kind: 'exec',
      requestId: 'gr-redos',
      serverMessage: { id: 6, grepArgs: { path: localRoot, pattern: '(a+)+$', outputMode: 'content' } },
    });
    const grRedosFrames = await host.waitForExecFramesUntilClose('gr-redos');
    const grRedosErr = (grRedosFrames[0]?.message as {
      grepResult?: { error?: { error?: string } };
    })?.grepResult?.error?.error;
    expect(grRedosErr).toMatch(/unsafe grep regex/i);

    // Chunked write + hash + read-chunk
    const payload = Buffer.from('chunked-transfer-verification-payload-0123456789');
    const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');
    host.sendExecFrame({
      kind: 'file-write-begin',
      requestId: 'fw-b',
      transferId: 'tx-1',
      path: path.join(localRoot, 'bin.dat'),
      totalSize: payload.length,
    });
    expect((await host.waitForTransferReply('fw-b')).ok).toBe(true);

    host.sendExecFrame({
      kind: 'file-write-chunk',
      requestId: 'fw-c',
      transferId: 'tx-1',
      offset: 0,
      bytesBase64: payload.toString('base64'),
    });
    expect((await host.waitForTransferReply('fw-c')).written).toBe(payload.length);

    host.sendExecFrame({
      kind: 'file-write-commit',
      requestId: 'fw-end',
      transferId: 'tx-1',
      expectedBytes: payload.length,
      expectedSha256: expectedSha,
    });
    const commitReply = await host.waitForTransferReply('fw-end');
    expect(commitReply.ok).toBe(true);
    expect(commitReply.sha256).toBe(expectedSha);

    host.sendExecFrame({
      kind: 'file-read-chunk',
      requestId: 'fr-1',
      transferId: 'dl-1',
      path: path.join(localRoot, 'bin.dat'),
      offset: 0,
      length: 1024,
    });
    const readChunkReply = await host.waitForTransferReply('fr-1');
    expect(readChunkReply.eof).toBe(true);
    expect(Buffer.from(String(readChunkReply.bytesBase64), 'base64').toString('utf8')).toBe(payload.toString('utf8'));

    // Sensitive path refusal & write-outside-workspace refusal
    host.sendExecFrame({
      kind: 'download',
      requestId: 'dl-ssh',
      path: path.join(os.homedir(), '.ssh', 'id_rsa'),
    });
    const sshErr = await host.waitForFileReply('dl-ssh');
    expect(sshErr.kind).toBe('file-error');

    host.sendExecFrame({
      kind: 'upload',
      requestId: 'ul-out',
      path: path.join(env.tmpDir, 'escape.txt'),
      bytesBase64: Buffer.from('nope').toString('base64'),
    });
    const outErr = await host.waitForFileReply('ul-out');
    expect(outErr.kind).toBe('file-error');

    // deleteArgs
    host.sendExecFrame({
      kind: 'exec',
      requestId: 'del-1',
      serverMessage: { id: 6, deleteArgs: { path: targetFile } },
    });
    const delFrames = await host.waitForExecFramesUntilClose('del-1');
    expect((delFrames[0]?.message as { deleteResult?: { success?: { deletedFile?: boolean } } })?.deleteResult?.success?.deletedFile).toBe(true);

    // Cancel in-flight shell command
    host.sendExecFrame({
      kind: 'exec',
      requestId: 'sh-cancel',
      serverMessage: { id: 7, shellStreamArgs: { command: 'sleep 10', workingDirectory: localRoot } },
    });
    await new Promise((r) => setTimeout(r, 80));
    host.sendExecFrame({ kind: 'cancel', requestId: 'sh-cancel' });
    const cancelledFrames = await host.waitForExecFramesUntilClose('sh-cancel');
    expect(
      cancelledFrames.some(
        (f) => (f.message as { shellStream?: { exit?: { aborted?: boolean } } } | undefined)?.shellStream?.exit?.aborted === true,
      ),
    ).toBe(true);
  });

  it('stops Legacy SSE streams when switching to a Native Host and falls back from broken Tailcat to direct URL', async () => {
    const legacyHost = await startMockLegacyHost();
    cleanups.push(() => legacyHost.close());

    // Start a minimal Native Host mock returning 200 on /local/computers/register
    let nativeRegistered = 0;
    const nativeServer = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/local/computers/register') {
        nativeRegistered += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => nativeServer.listen(0, '127.0.0.1', resolve));
    const nativePort = (nativeServer.address() as { port: number }).port;
    const nativeBaseUrl = `http://127.0.0.1:${nativePort}`;
    cleanups.push(() => new Promise<void>((resolve) => nativeServer.close(() => resolve())));

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-legacy-switch-'));
    cleanups.push(() => fs.rm(tmpDir, { recursive: true, force: true }));
    const store = new CredentialStore({ filePath: path.join(tmpDir, 'accounts.json'), cipher: testCipher });
    await store.load();
    const legacyAcc = await store.upsertAccount({
      gatewayUrl: legacyHost.baseUrl,
      deviceId: 'dev-123',
      clientDeviceId: 'cid-1',
      token: 'T'.repeat(43),
      label: 'Legacy',
      preferTailcat: true,
      makeActive: true,
    });
    const nativeAcc = await store.upsertAccount({
      gatewayUrl: nativeBaseUrl,
      deviceId: 'dev-native',
      clientDeviceId: 'cid-1',
      token: 'N'.repeat(43),
      label: 'Native',
      makeActive: false,
    });

    const hostBridge = new HostBridge({
      store,
      platform: 'darwin',
      clientDeviceId: 'cid-1',
      // Simulate an unreachable Tailcat loopback port to verify fallback to direct gatewayUrl.
      getTailcatBaseUrl: () => 'http://127.0.0.1:1',
    });
    const driver = new CuaDriver({ platform: 'darwin', adapter: createNullSafeAdapter('darwin') });
    const relay = new CuaHostRelay({
      driver,
      hostBridge,
      store,
      machineId: 'cid-1',
      userDataDir: tmpDir,
    });
    cleanups.push(async () => relay.stop());

    await relay.registerNow();
    await waitFor(() => legacyHost.isCapConnected() && legacyHost.isExecConnected());
    expect(relay.getEffectiveMachineId(legacyAcc)).toBe('mac-dev-123');

    // Switch to Native Host -> Legacy SSE streams must close cleanly
    await store.switchActive(nativeAcc.id);
    relay.reconnect();
    await waitFor(() => nativeRegistered > 0);
    await waitFor(() => !legacyHost.isCapConnected() && !legacyHost.isExecConnected());
    expect(relay.getEffectiveMachineId(nativeAcc)).toBe('cid-1');
  });
});
