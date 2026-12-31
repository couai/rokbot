import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ComposioGatewayManager } from '../src/connectors/composio.js';
import { ConnectorsManager } from '../src/connectors/manager.js';
import { ConnectorAccounts } from '../src/connectors/manager/accounts.js';
import { McpTransport } from '../src/connectors/manager/mcp-transport.js';
import { executeDeclarativeHttpAction, executeNativeConnectorTool } from '../src/connectors/native-executors.js';
import { StdioMcpPool } from '../src/connectors/stdio-pool.js';
import type { FetchLike } from '../src/kernel/providers/types.js';
import { HostDatabase } from '../src/storage/db.js';
import type { DnsLookupFn } from '../src/util/ssrf.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function makeTempDb(prefix = 'rokbot-w23b-'): { db: HostDatabase; dir: string; adminId: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const db = new HostDatabase(dir);
  const now = Date.now();
  const adminId = 'admin-w23b';
  db.insertUser({
    id: adminId,
    username: 'admin',
    displayName: 'Admin',
    role: 'admin',
    passwordHash: 'hash',
    avatarDataUrl: null,
    createdAtMs: now,
    updatedAtMs: now,
  });
  cleanups.push(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { db, dir, adminId };
}

function makeAbortAwareHangFetch(opts?: { onRequest?: (url: string, init?: RequestInit) => void }): {
  fetchImpl: FetchLike;
  seenSignals: AbortSignal[];
  seenUrls: string[];
} {
  const seenSignals: AbortSignal[] = [];
  const seenUrls: string[] = [];
  const fetchImpl: FetchLike = (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    seenUrls.push(url);
    opts?.onRequest?.(url, init);
    const sig = init?.signal ?? undefined;
    if (sig) seenSignals.push(sig);
    return new Promise<Response>((_resolve, reject) => {
      if (sig?.aborted) {
        reject(sig.reason ?? new DOMException('Aborted', 'AbortError'));
        return;
      }
      sig?.addEventListener(
        'abort',
        () => {
          reject(sig.reason ?? new DOMException('Aborted', 'AbortError'));
        },
        { once: true },
      );
    });
  };
  return { fetchImpl, seenSignals, seenUrls };
}

function jsonRpcOk(id: unknown, result: unknown, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), {
    status: 200,
    headers: { 'Content-Type': 'application/json', ...(headers ?? {}) },
  });
}

function writeStdioMockServerScript(dir: string, initDelayMs = 0): string {
  const scriptPath = path.join(dir, 'mock-stdio-mcp.mjs');
  fs.writeFileSync(
    scriptPath,
    `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;
  if (msg.method === 'initialize') {
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1.0' } }
      }) + '\\n');
    }, ${initDelayMs});
    return;
  }
  if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { pid: process.pid, args: msg.params?.arguments ?? msg.params ?? {} }
    }) + '\\n');
    return;
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }) + '\\n');
});
`,
    'utf8',
  );
  return scriptPath;
}

const publicLookup: DnsLookupFn = async () => [{ address: '93.184.216.34', family: 4 }];

describe('Wave 23B: Connectors lifecycle, shared initialize isolation, and AbortSignal propagation', () => {
  it('closes StdioMcpPool processes and HTTP sessions on updateConnector and deleteConnector', async () => {
    const { db, dir } = makeTempDb();
    const scriptPath = writeStdioMockServerScript(dir, 0);
    const manager = new ConnectorsManager(db);
    cleanups.push(() => manager.close());

    const clearSpy = vi.spyOn((manager as unknown as { mcp: McpTransport }).mcp, 'clearSessions');
    const closeStdioSpy = vi.spyOn(manager.stdioPool, 'close');

    manager.installConnector({
      id: 'stdio-lifecycle',
      name: 'Stdio Lifecycle',
      kind: 'stdio',
      config: { command: process.execPath, args: [scriptPath] },
      tools: [{ name: 'echo', description: 'Echo', inputSchema: { type: 'object' }, enabled: true }],
    });

    const first = await manager.executeTool('stdio-lifecycle', 'echo', { v: 1 });
    expect(first.isError).toBeFalsy();
    expect(manager.stdioPool.isRunning('stdio-lifecycle')).toBe(true);
    const pidBefore = (first.output as { pid: number }).pid;

    // Metadata-only update keeps warm stdio child alive
    manager.updateConnector('stdio-lifecycle', { name: 'Stdio Renamed', disabledTools: [] });
    expect(manager.stdioPool.isRunning('stdio-lifecycle')).toBe(true);
    expect(closeStdioSpy).not.toHaveBeenCalled();

    const stillWarm = await manager.executeTool('stdio-lifecycle', 'echo', { v: 2 });
    expect((stillWarm.output as { pid: number }).pid).toBe(pidBefore);

    // Updating config closes the warm stdio process
    manager.updateConnector('stdio-lifecycle', {
      config: { command: process.execPath, args: [scriptPath], env: { W23_TAG: '1' } },
    });
    expect(closeStdioSpy).toHaveBeenCalledWith('stdio-lifecycle');
    expect(manager.stdioPool.isRunning('stdio-lifecycle')).toBe(false);

    // Re-warm then disable -> closes stdio AND clears HTTP sessions
    const respawned = await manager.executeTool('stdio-lifecycle', 'echo', { v: 3 });
    expect((respawned.output as { pid: number }).pid).not.toBe(pidBefore);
    expect(manager.stdioPool.isRunning('stdio-lifecycle')).toBe(true);

    clearSpy.mockClear();
    closeStdioSpy.mockClear();
    manager.updateConnector('stdio-lifecycle', { enabled: false });
    expect(closeStdioSpy).toHaveBeenCalledWith('stdio-lifecycle');
    expect(clearSpy).toHaveBeenCalledWith('stdio-lifecycle');
    expect(manager.stdioPool.isRunning('stdio-lifecycle')).toBe(false);

    // Re-enable, re-warm, then switch kind away from stdio -> closes stdio AND clears HTTP sessions
    manager.updateConnector('stdio-lifecycle', { enabled: true });
    await manager.executeTool('stdio-lifecycle', 'echo', { v: 4 });
    expect(manager.stdioPool.isRunning('stdio-lifecycle')).toBe(true);

    clearSpy.mockClear();
    closeStdioSpy.mockClear();
    manager.updateConnector('stdio-lifecycle', { kind: 'mcp-http', url: 'https://mcp.example.com/rpc' });
    expect(closeStdioSpy).toHaveBeenCalledWith('stdio-lifecycle');
    expect(clearSpy).toHaveBeenCalledWith('stdio-lifecycle');
    expect(manager.stdioPool.isRunning('stdio-lifecycle')).toBe(false);

    // Switch back to stdio, re-warm, then deleteConnector -> closes stdio
    manager.updateConnector('stdio-lifecycle', { kind: 'stdio', config: { command: process.execPath, args: [scriptPath] } });
    await manager.executeTool('stdio-lifecycle', 'echo', { v: 5 });
    expect(manager.stdioPool.isRunning('stdio-lifecycle')).toBe(true);

    closeStdioSpy.mockClear();
    expect(manager.deleteConnector('stdio-lifecycle')).toBe(true);
    expect(closeStdioSpy).toHaveBeenCalledWith('stdio-lifecycle');
    expect(manager.stdioPool.isRunning('stdio-lifecycle')).toBe(false);

    // Deleting non-existent connector does not trigger extra close
    closeStdioSpy.mockClear();
    expect(manager.deleteConnector('nonexistent-id')).toBe(false);
    expect(closeStdioSpy).not.toHaveBeenCalled();
  });

  it('decouples shared HTTP MCP initialize from Caller A abort so Caller B succeeds with Mcp-Session-Id', async () => {
    const { db } = makeTempDb();
    let initCalls = 0;
    let initAborted = false;
    let releaseInit!: () => void;
    const initGate = new Promise<void>((r) => {
      releaseInit = r;
    });
    const toolSessionHeaders: Array<string | null> = [];

    const fetchImpl: FetchLike = async (_input, init) => {
      const rpc = JSON.parse(String(init?.body ?? '{}')) as { id: unknown; method: string; params?: unknown };
      if (rpc.method === 'initialize') {
        initCalls += 1;
        init?.signal?.addEventListener(
          'abort',
          () => {
            initAborted = true;
          },
          { once: true },
        );
        await initGate;
        return jsonRpcOk(rpc.id, { protocolVersion: '2025-06-18' }, { 'Mcp-Session-Id': 'sess-shared-1' });
      }
      const headers = new Headers(init?.headers);
      toolSessionHeaders.push(headers.get('mcp-session-id'));
      return jsonRpcOk(rpc.id, { ok: true, method: rpc.method });
    };

    const manager = new ConnectorsManager(db, { fetchImpl, lookupFn: publicLookup });
    cleanups.push(() => manager.close());
    manager.installConnector({
      id: 'shared-http-mcp',
      name: 'Shared HTTP MCP',
      kind: 'mcp-http',
      url: 'https://mcp.example.com/mcp',
      tools: [{ name: 'ping', description: 'Ping', inputSchema: { type: 'object' }, enabled: true }],
    });
    const transport = (manager as unknown as { mcp: McpTransport }).mcp;

    const acA = new AbortController();
    const callerAPromise = transport.jsonRpc('shared-http-mcp', 'https://mcp.example.com/mcp', 'tools/call', { name: 'ping' }, { signal: acA.signal });
    const callerBPromise = transport.jsonRpc('shared-http-mcp', 'https://mcp.example.com/mcp', 'tools/call', { name: 'ping' });

    // Let initialize start, then abort Caller A mid-initialize
    await Promise.resolve();
    await Promise.resolve();
    acA.abort();

    await expect(callerAPromise).rejects.toMatchObject({ name: 'AbortError' });
    expect(initAborted).toBe(false);

    releaseInit();
    await expect(callerBPromise).resolves.toEqual({ ok: true, method: 'tools/call' });
    expect(initCalls).toBe(1);
    expect(toolSessionHeaders).toEqual(['sess-shared-1']);
  });

  it('does not poison mcpSessionInitialized on initialize timeout or network/5xx error, only on success or unsupported method', async () => {
    const { db } = makeTempDb();
    let mode: 'hang' | 'network-err' | 'http-503' | 'unsupported-rpc' | 'http-501' | 'ok' = 'hang';
    const seenMethods: string[] = [];

    const fetchImpl: FetchLike = async (_input, init) => {
      const rpc = JSON.parse(String(init?.body ?? '{}')) as { id: unknown; method: string };
      seenMethods.push(rpc.method);
      if (rpc.method === 'initialize') {
        if (mode === 'hang') {
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new DOMException('Timed out', 'TimeoutError')), {
              once: true,
            });
          });
        }
        if (mode === 'network-err') {
          throw new TypeError('fetch failed: ECONNREFUSED');
        }
        if (mode === 'http-503') {
          return new Response('Service Unavailable', { status: 503 });
        }
        if (mode === 'unsupported-rpc') {
          return jsonRpcOk(rpc.id, undefined); // overwritten below
        }
        if (mode === 'http-501') {
          return new Response('Not Implemented', { status: 501 });
        }
        return jsonRpcOk(rpc.id, { protocolVersion: '2025-06-18' }, { 'Mcp-Session-Id': 'sess-recovered' });
      }
      return jsonRpcOk(rpc.id, { ok: true, method: rpc.method });
    };

    const transport = new McpTransport({
      db,
      fetchImpl: async (input, init) => {
        if (mode === 'unsupported-rpc') {
          const rpc = JSON.parse(String(init?.body ?? '{}')) as { id: unknown; method: string };
          if (rpc.method === 'initialize') {
            seenMethods.push(rpc.method);
            return new Response(
              JSON.stringify({ jsonrpc: '2.0', id: rpc.id, error: { code: -32601, message: 'Method not found' } }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
        }
        return fetchImpl(input, init);
      },
      lookupFn: publicLookup,
      stdioPool: new StdioMcpPool({}),
      accounts: new ConnectorAccounts(db, () => undefined, () => {}),
      emitConnectorsChanged: () => {},
    });

    // 1. Timeout on initialize must NOT poison mcpSessionInitialized
    mode = 'hang';
    await expect(
      transport.jsonRpc('c1', 'https://mcp.example.com/mcp', 'tools/call', {}, { timeoutMs: 80 }),
    ).rejects.toThrow();

    // 2. Network error on initialize must retry initialize and NOT poison mcpSessionInitialized
    mode = 'network-err';
    await expect(transport.jsonRpc('c1', 'https://mcp.example.com/mcp', 'tools/call', {})).rejects.toThrow(/ECONNREFUSED/);

    // 3. HTTP 503 on initialize must retry initialize and NOT poison mcpSessionInitialized
    mode = 'http-503';
    await expect(transport.jsonRpc('c1', 'https://mcp.example.com/mcp', 'tools/call', {})).rejects.toThrow(/503/);

    // 4. After transient failures, initialize STILL runs and succeeds
    mode = 'ok';
    await expect(transport.jsonRpc('c1', 'https://mcp.example.com/mcp', 'tools/call', {})).resolves.toEqual({
      ok: true,
      method: 'tools/call',
    });
    expect(seenMethods.filter((m) => m === 'initialize')).toHaveLength(4);

    // 5. True JSON-RPC -32601 unsupported initialize marks initialized once and proceeds to tools/call
    seenMethods.length = 0;
    mode = 'unsupported-rpc';
    await expect(transport.jsonRpc('c-stateless', 'https://mcp.example.com/mcp', 'tools/call', {})).resolves.toEqual({
      ok: true,
      method: 'tools/call',
    });
    await expect(transport.jsonRpc('c-stateless', 'https://mcp.example.com/mcp', 'tools/call', {})).resolves.toEqual({
      ok: true,
      method: 'tools/call',
    });
    expect(seenMethods.filter((m) => m === 'initialize')).toHaveLength(1);

    // 6. HTTP 501 Not Implemented on initialize marks initialized once and proceeds to tools/call
    seenMethods.length = 0;
    mode = 'http-501';
    await expect(transport.jsonRpc('c-501', 'https://mcp.example.com/mcp', 'tools/call', {})).resolves.toEqual({
      ok: true,
      method: 'tools/call',
    });
    await expect(transport.jsonRpc('c-501', 'https://mcp.example.com/mcp', 'tools/call', {})).resolves.toEqual({
      ok: true,
      method: 'tools/call',
    });
    expect(seenMethods.filter((m) => m === 'initialize')).toHaveLength(1);
  });

  it('decouples StdioMcpPool.ensureInitialized from Caller A abort without killing shared process or recording failure', async () => {
    const { dir } = makeTempDb();
    const scriptPath = writeStdioMockServerScript(dir, 140);
    const pool = new StdioMcpPool({ maxRestarts: 2, backoffBaseMs: 500 });
    cleanups.push(() => pool.shutdownAll());

    const cfg = { command: process.execPath, args: [scriptPath] };

    // Pre-aborted signal must not even spawn the process
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(pool.request('stdio-shared', cfg, 'tools/call', { q: 'pre' }, { signal: preAborted.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(pool.isRunning('stdio-shared')).toBe(false);

    // Concurrent Caller A (aborts mid-initialize) and Caller B (succeeds on same child process)
    const acA = new AbortController();
    const callerA = pool.request('stdio-shared', cfg, 'tools/call', { caller: 'A' }, { signal: acA.signal });
    const callerB = pool.request('stdio-shared', cfg, 'tools/call', { caller: 'B' });

    setTimeout(() => acA.abort(), 30);

    await expect(callerA).rejects.toMatchObject({ name: 'AbortError' });
    expect(pool.isRunning('stdio-shared')).toBe(true);

    const resB = (await callerB) as { pid: number; args: Record<string, unknown> };
    expect(resB.args).toEqual({ caller: 'B' });
    expect(pool.isRunning('stdio-shared')).toBe(true);

    // Verify no failure/restart backoff was recorded: a subsequent call reuses the exact same PID
    const resC = (await pool.request('stdio-shared', cfg, 'tools/call', { caller: 'C' })) as {
      pid: number;
      args: Record<string, unknown>;
    };
    expect(resC.pid).toBe(resB.pid);
    expect(resC.args).toEqual({ caller: 'C' });
  });

  it('propagates AbortSignal through ConnectorsManager.executeTool into executeDeclarativeHttpAction, executeNativeConnectorTool, and ComposioGatewayManager', async () => {
    const { db } = makeTempDb();
    const hang = makeAbortAwareHangFetch();
    const manager = new ConnectorsManager(db, { fetchImpl: hang.fetchImpl, lookupFn: publicLookup });
    const composio = new ComposioGatewayManager(db, hang.fetchImpl, publicLookup);
    composio.saveConfig({ apiKey: 'comp-secret-key', enabled: true, baseUrl: 'https://backend.composio.dev/api/v3.1' });
    manager.setRuntimeDeps({ composio });
    cleanups.push(() => manager.close());

    // 1. Declarative HTTP Action via ConnectorsManager.executeTool and directly
    manager.installConnector({
      id: 'decl-http',
      name: 'Declarative HTTP',
      kind: 'http-api',
      url: 'https://api.example.com',
      config: {
        httpActions: {
          ping_api: { method: 'GET', urlTemplate: '{{config.baseUrl}}/ping' },
        },
      },
      tools: [{ name: 'ping_api', description: 'Ping', inputSchema: { type: 'object' }, enabled: true }],
    });

    const acDecl = new AbortController();
    const declPromise = manager.executeTool('decl-http', 'ping_api', {}, undefined, acDecl.signal);
    setTimeout(() => acDecl.abort(), 20);
    const declRes = await declPromise;
    expect(declRes.isError).toBe(true);
    expect(hang.seenSignals.length).toBe(1);
    expect(hang.seenSignals[0]?.aborted).toBe(true);

    const acDeclDirect = new AbortController();
    const declDirectPromise = executeDeclarativeHttpAction({
      action: { method: 'GET', urlTemplate: 'https://api.example.com/ping' },
      args: {},
      config: {},
      token: 'secret-tok',
      fetchImpl: hang.fetchImpl,
      lookupFn: publicLookup,
      signal: acDeclDirect.signal,
    });
    setTimeout(() => acDeclDirect.abort(), 20);
    await expect(declDirectPromise).rejects.toMatchObject({ name: 'AbortError' });

    // 2. Native Connector Tool (Telegram + Feishu token/API) via ConnectorsManager.executeTool and directly
    manager.installConnector({
      id: 'telegram',
      name: 'Telegram',
      kind: 'oauth',
      tools: [{ name: 'telegram_get_me', description: 'Get me', inputSchema: { type: 'object' }, enabled: true }],
      account: {
        label: 'Bot',
        accessToken: '123456:SECRET_BOT_TOKEN',
      },
    });
    const acNative = new AbortController();
    const nativePromise = manager.executeTool('telegram', 'telegram_get_me', {}, undefined, acNative.signal);
    setTimeout(() => acNative.abort(), 20);
    const nativeRes = await nativePromise;
    expect(nativeRes.isError).toBe(true);
    expect(JSON.stringify(nativeRes.output)).not.toContain('SECRET_BOT_TOKEN');

    const acFeishuDirect = new AbortController();
    const feishuDirectPromise = executeNativeConnectorTool({
      presetId: 'feishu',
      toolName: 'feishu_list_chats',
      args: {},
      creds: { appId: 'cli_a', appSecret: 'feishu-secret-xyz' },
      token: '',
      fetchImpl: hang.fetchImpl,
      lookupFn: publicLookup,
      signal: acFeishuDirect.signal,
    });
    setTimeout(() => acFeishuDirect.abort(), 20);
    await expect(feishuDirectPromise).rejects.toMatchObject({ name: 'AbortError' });

    // 3. Composio Gateway Tool via ConnectorsManager.executeTool and directly
    manager.installConnector({
      id: 'composio-gh',
      name: 'Composio GitHub',
      kind: 'oauth',
      tools: [{ name: 'GITHUB_GET_USER', description: 'Get user', inputSchema: { type: 'object' }, enabled: true }],
      account: {
        label: 'Composio Account',
        authProvider: 'composio',
        externalAccountId: 'ext-1',
        accessToken: 'composio-acct',
      },
    });
    const acComp = new AbortController();
    const compPromise = manager.executeTool('composio-gh', 'GITHUB_GET_USER', {}, undefined, acComp.signal);
    setTimeout(() => acComp.abort(), 20);
    const compRes = await compPromise;
    expect(compRes.isError).toBe(true);

    const acCompDirect = new AbortController();
    const compDirectPromise = composio.executeTool({
      toolSlug: 'GITHUB_GET_USER',
      userId: 'u-1',
      args: {},
      signal: acCompDirect.signal,
    });
    setTimeout(() => acCompDirect.abort(), 20);
    await expect(compDirectPromise).rejects.toMatchObject({ name: 'AbortError' });
    expect(hang.seenSignals.every((s) => s.aborted)).toBe(true);
  });
});
