import { execFileSync } from 'node:child_process';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '../src/events/bus.js';
import { AcpAgentConnection } from '../src/kernel/acp/client.js';
import { AcpAgentRegistry } from '../src/kernel/acp/registry.js';
import {
  quoteWinCmdArg,
  resolveAcpProfileEnv,
  resolveWinCmdShim,
  sanitizeAcpChildEnv,
} from '../src/kernel/acp/sandbox.js';
import { ChatHistory } from '../src/kernel/chat-history.js';
import type { RequestFingerprint } from '../src/kernel/context-observations.js';
import { planContext, type SentPrefixState } from '../src/kernel/context-planner.js';
import { CuaRelay } from '../src/kernel/cua-relay.js';
import { ContextCacheTracker, messageDigest } from '../src/kernel/engine/index.js';
import { safeJsonRequest } from '../src/kernel/engine/memory-providers/transport.js';
import { sortToolsDeterministically } from '../src/kernel/providers/canonical-json.js';
import type { ChatMessage, ToolSpec } from '../src/kernel/providers/types.js';
import type { ModelRouter } from '../src/kernel/router.js';
import { runMaxStepsWrapUp } from '../src/kernel/turn-wrap-up.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { HostDatabase } from '../src/storage/db.js';
import { upsertVaultSecret } from '../src/storage/vault.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function bootTestServer(opts?: { forceDemoLlm?: boolean }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w44-p2-'));
  const server = createHostServer({
    dataDir: dir,
    port: 0,
    forceDemoLlm: opts?.forceDemoLlm ?? true,
    boxMode: 'host',
    hostBoxWorkspaceDir: path.join(dir, 'workspace'),
  });
  await server.start(false);
  cleanups.push(async () => {
    server.kernel.backgroundJobs.shutdownAll();
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const adminUser = server.auth.setupFirstRun({
    username: 'admin',
    displayName: 'Admin',
    password: 'password123',
  });
  const sessionToken = server.auth.pair(
    {
      deviceName: 'Test Desk',
      platform: 'desktop',
      clientDeviceId: `desk-${Date.now()}`,
      username: 'admin',
      password: 'password123',
    },
    server.url,
  ).token;

  const loginRes = await fetch(`${server.url}/admin/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-rokbot-csrf': '1' },
    body: JSON.stringify({ username: 'admin', password: 'password123' }),
  });
  const adminCookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;
  const adminHeaders = {
    'content-type': 'application/json',
    cookie: adminCookie,
    'x-rokbot-csrf': '1',
  };

  return { dir, server, adminUser, sessionToken, adminHeaders };
}

describe('Wave 44F Host P2 Batch (Memory SSRF / ACP / CUA / KV Baseline)', () => {
  it('1a. safeJsonRequest runs SSRF DNS & redirect checks when fetchImpl wraps globalThis.fetch without lookupFn', async () => {
    const wrappedFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);

    // DNS resolves evil hostname to loopback -> blocked when allowLocalhost is false
    const lookupSpy = vi.spyOn(dns, 'lookup').mockImplementation(async () => [
      { address: '127.0.0.1', family: 4 },
    ] as never);

    await expect(
      safeJsonRequest({
        url: 'https://rebind.example.com/recall',
        method: 'GET',
        headers: {},
        allowLocalhost: false,
        fetchImpl: wrappedFetch,
      }),
    ).rejects.toThrow(/SSRF blocked/i);
    expect(lookupSpy).toHaveBeenCalled();

    // DNS resolves evil hostname to cloud metadata IP -> blocked even when allowLocalhost is true
    lookupSpy.mockResolvedValueOnce([{ address: '169.254.169.254', family: 4 }] as never);
    await expect(
      safeJsonRequest({
        url: 'https://meta.example.com/recall',
        method: 'GET',
        headers: {},
        allowLocalhost: true,
        fetchImpl: wrappedFetch,
      }),
    ).rejects.toThrow(/SSRF blocked/i);

    // Custom fetchImpl returning 302 redirect is rejected
    lookupSpy.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }] as never);
    const redirectFetch = vi.fn(async () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/' } }));
    await expect(
      safeJsonRequest({
        url: 'https://public.example.com/recall',
        method: 'GET',
        headers: {},
        allowLocalhost: false,
        fetchImpl: redirectFetch as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/redirect/i);

    // Mocked fetchImpl without lookupFn still passes when unmocked DNS fails with ENOTFOUND
    lookupSpy.mockRestore();
    const okMockFetch = vi.fn(async () => Response.json({ ok: true }));
    const okRes = await safeJsonRequest({
      url: 'https://nonexistent.invalid/recall',
      method: 'GET',
      headers: {},
      allowLocalhost: false,
      fetchImpl: okMockFetch as unknown as typeof fetch,
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.data).toEqual({ ok: true });
  });

  it('1b. PUT /admin/api/memory/config validates baseUrl and customEndpoints with SSRF rules', async () => {
    const { server, adminHeaders } = await bootTestServer();

    const invalidCustomUrls = [
      { recall: 'http://169.254.169.254/latest/meta-data' },
      { retain: 'http://10.0.0.8:8080/retain' },
      { health: 'ftp://evil.example.com/health' },
      { prefetch: 'file:///etc/passwd' },
      { forget: '//evil.example.com/forget' },
    ];
    for (const customEndpoints of invalidCustomUrls) {
      const res = await fetch(`${server.url}/admin/api/memory/config`, {
        method: 'PUT',
        headers: adminHeaders,
        body: JSON.stringify({
          externalProvider: {
            provider: 'http_custom',
            baseUrl: 'https://memory.example.com',
            allowLocalhost: true,
            customEndpoints,
          },
        }),
      });
      expect(res.status).toBe(400);
    }

    // Loopback customEndpoint rejected when allowLocalhost is false
    const localhostBlockedRes = await fetch(`${server.url}/admin/api/memory/config`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        externalProvider: {
          provider: 'http_custom',
          baseUrl: 'https://memory.example.com',
          allowLocalhost: false,
          customEndpoints: { recall: 'http://127.0.0.1:9000/recall' },
        },
      }),
    });
    expect(localhostBlockedRes.status).toBe(400);

    // Relative paths and valid public HTTPS endpoints succeed
    const validRes = await fetch(`${server.url}/admin/api/memory/config`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        externalProvider: {
          provider: 'http_custom',
          baseUrl: 'https://memory.example.com',
          allowLocalhost: false,
          customEndpoints: {
            health: '/health',
            recall: 'https://memory.example.com/v2/recall',
          },
        },
      }),
    });
    expect(validRes.status).toBe(200);
  });

  it('1c & 4a. Manual memory routes scrub vault plaintexts and call kernel.invalidateSentPrefixState when clearing prompt baselines', async () => {
    const { server, adminUser, sessionToken } = await bootTestServer();
    const authHeaders = {
      'content-type': 'application/json',
      authorization: `Bearer ${sessionToken}`,
    };

    upsertVaultSecret(server.db, {
      userId: adminUser.id,
      name: 'GLOBAL_SECRET',
      value: 'vault-global-secret-1111',
      scope: 'global',
    });
    upsertVaultSecret(server.db, {
      userId: adminUser.id,
      agentId: 'main',
      name: 'AGENT_SECRET',
      value: 'vault-agent-secret-2222',
      scope: 'agent',
    });

    const invalidateSpy = vi.spyOn(server.kernel, 'invalidateSentPrefixState');

    const seedBaseline = (key = 'main:main:parent:chat') => {
      server.db.upsertPromptBaseline({
        cacheKey: key,
        agentId: 'main',
        staticDigest: 'sd-1',
        pinnedSystemPrompt: 'sys',
        initialRuntimeDigest: 'rd-1',
        lastRuntimeSectionsJson: '[]',
        lastRuntimeDigest: 'rd-1',
      });
    };

    // PUT /local/memory scrubs global vault secret & invalidates prefix state
    seedBaseline();
    const putUserRes = await fetch(`${server.url}/local/memory`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ content: '- Global uses vault-global-secret-1111 for staging' }),
    });
    expect(putUserRes.status).toBe(200);
    expect(server.db.getUserMemory(adminUser.id).content).toBe('- Global uses [REDACTED_SECRET] for staging');
    expect(server.db.getPromptBaseline('main:main:parent:chat')).toBeNull();
    expect(invalidateSpy).toHaveBeenCalledWith('main');

    // POST /local/memory/items scrubs agent vault secret in content and title
    invalidateSpy.mockClear();
    const postItemRes = await fetch(`${server.url}/local/memory/items`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        scope: 'agent',
        agentId: 'main',
        title: 'Key vault-agent-secret-2222',
        content: 'Connects with vault-agent-secret-2222',
      }),
    });
    expect(postItemRes.status).toBe(201);
    const createdItem = ((await postItemRes.json()) as { item: { id: string; title: string; content: string } }).item;
    expect(createdItem.title).toBe('Key [REDACTED_SECRET]');
    expect(createdItem.content).toBe('Connects with [REDACTED_SECRET]');

    // PATCH /local/memory/items/:id scrubs vault secret & invalidates prefix state
    seedBaseline();
    invalidateSpy.mockClear();
    const patchItemRes = await fetch(`${server.url}/local/memory/items/${createdItem.id}`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ content: 'Updated with vault-global-secret-1111' }),
    });
    expect(patchItemRes.status).toBe(200);
    expect(server.db.getMemoryItemById(createdItem.id)?.content).toBe('Updated with [REDACTED_SECRET]');
    expect(server.db.getPromptBaseline('main:main:parent:chat')).toBeNull();
    expect(invalidateSpy).toHaveBeenCalledWith('main');

    // DELETE /local/memory/items/:id invalidates prefix state
    seedBaseline();
    invalidateSpy.mockClear();
    const delItemRes = await fetch(`${server.url}/local/memory/items/${createdItem.id}`, {
      method: 'DELETE',
      headers: authHeaders,
    });
    expect(delItemRes.status).toBe(200);
    expect(invalidateSpy).toHaveBeenCalledWith('main');

    // PUT /local/agents/:id/memory scrubs agent vault secret & invalidates prefix state
    seedBaseline();
    invalidateSpy.mockClear();
    const putAgentRes = await fetch(`${server.url}/local/agents/main/memory`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ content: '- Agent key is vault-agent-secret-2222' }),
    });
    expect(putAgentRes.status).toBe(200);
    expect(server.db.getAgentMemory('main').content).toBe('- Agent key is [REDACTED_SECRET]');
    expect(server.db.getPromptBaseline('main:main:parent:chat')).toBeNull();
    expect(invalidateSpy).toHaveBeenCalledWith('main');

    // PATCH /local/agents/:id/memory/settings invalidates prefix state when sharedMemoryAccess changes
    seedBaseline();
    invalidateSpy.mockClear();
    const patchPolicyRes = await fetch(`${server.url}/local/agents/main/memory/settings`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ sharedMemoryAccess: 'read_only' }),
    });
    expect(patchPolicyRes.status).toBe(200);
    expect(server.db.getPromptBaseline('main:main:parent:chat')).toBeNull();
    expect(invalidateSpy).toHaveBeenCalledWith('main');
  });

  it('2a. ACP sandbox filters blocked env & DYLD_/LD_ case-insensitively, hardens quoteWinCmdArg, and resolves .cmd shims directly', () => {
    const sanitized = sanitizeAcpChildEnv({
      PATH: '/usr/bin',
      rokbot_admin_password: 'secret',
      Boxd_Token: 'box-tok',
      ROKBOT_VAULT_MASTER_KEY: 'master',
      SAFE_VAR: 'ok',
    } as NodeJS.ProcessEnv);
    expect(sanitized.rokbot_admin_password).toBeUndefined();
    expect(sanitized.Boxd_Token).toBeUndefined();
    expect(sanitized.ROKBOT_VAULT_MASTER_KEY).toBeUndefined();
    expect(sanitized.SAFE_VAR).toBe('ok');

    const resolved = resolveAcpProfileEnv({
      confined: true,
      baseEnv: {
        PATH: '/usr/bin',
        dyld_insert_libraries: '/tmp/evil.dylib',
        ld_preload: '/tmp/evil.so',
        Gconv_Path: '/tmp/gconv',
        glibc_tunables: 'foo=bar',
      } as NodeJS.ProcessEnv,
      profileEnv: {
        rokbot_vault_key: 'should-block',
        NORMAL_ENV: 'hello',
      },
    });
    expect(resolved.env.rokbot_vault_key).toBeUndefined();
    expect(resolved.env.dyld_insert_libraries).toBeUndefined();
    expect(resolved.env.ld_preload).toBeUndefined();
    expect(resolved.env.Gconv_Path).toBeUndefined();
    expect(resolved.env.glibc_tunables).toBeUndefined();
    expect(resolved.env.NORMAL_ENV).toBe('hello');

    // quoteWinCmdArg rejects unsafe cmd.exe metacharacters and safely quotes shell operators & trailing backslashes
    expect(() => quoteWinCmdArg('%COMSPEC%')).toThrow(/Unsafe argument/i);
    expect(() => quoteWinCmdArg('!SECRET!')).toThrow(/Unsafe argument/i);
    expect(() => quoteWinCmdArg('line1\nline2')).toThrow(/Unsafe argument/i);
    expect(() => quoteWinCmdArg('line1\rline2')).toThrow(/Unsafe argument/i);
    expect(() => quoteWinCmdArg('a"b')).toThrow(/Unsafe argument/i);
    expect(quoteWinCmdArg('')).toBe('""');
    expect(quoteWinCmdArg('plain-arg')).toBe('plain-arg');
    expect(quoteWinCmdArg('a & b | c < d > e ^ f (g)')).toBe('"a & b | c < d > e ^ f (g)"');
    expect(quoteWinCmdArg('C:\\my dir\\')).toBe('"C:\\my dir\\\\"');

    // resolveWinCmdShim resolves npm-style .cmd shim directly to [nodeExe, scriptPath]
    const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-win-shim-'));
    cleanups.push(() => fs.rmSync(shimDir, { recursive: true, force: true }));
    const scriptRel = path.join('node_modules', 'demo-acp', 'cli.js');
    fs.mkdirSync(path.join(shimDir, 'node_modules', 'demo-acp'), { recursive: true });
    fs.writeFileSync(path.join(shimDir, scriptRel), 'console.log("ok");\n');
    const cmdPath = path.join(shimDir, 'demo-acp.cmd');
    fs.writeFileSync(
      cmdPath,
      `@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\demo-acp\\cli.js" %*\r\n`,
    );
    const direct = resolveWinCmdShim(cmdPath);
    expect(direct).not.toBeNull();
    expect(direct!.prefixArgs).toEqual([path.join(shimDir, scriptRel)]);
  });

  it('2b. AcpAgentRegistry.runProbe clears the probe timeout timer in finally', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-acp-probe-'));
    const db = new HostDatabase(dir);
    cleanups.push(() => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const registry = new AcpAgentRegistry(db);

    vi.spyOn(AcpAgentConnection.prototype, 'start').mockResolvedValue({
      protocolVersion: 1,
      agentCapabilities: {},
    });
    vi.spyOn(AcpAgentConnection.prototype, 'close').mockImplementation(() => {});
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');

    const res = await registry.probeSpec({ command: process.execPath }, { timeoutMs: 30_000 });
    expect(res.ok).toBe(true);
    expect(clearSpy).toHaveBeenCalled();
  });

  it('3a. CuaRelay.dispatchCommand cleans up timer, inflightByRequestId, and pendingByComputer on AbortSignal', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cua-abort-'));
    const db = new HostDatabase(dir);
    cleanups.push(() => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const relay = new CuaRelay(db);
    relay.registerComputer({ id: 'desk-1', label: 'Desk 1', platform: 'darwin', cuaEnabled: true, cuaReady: true });

    const internals = relay as unknown as {
      pendingByComputer: Map<string, unknown[]>;
      inflightByRequestId: Map<string, unknown>;
    };

    // Pre-aborted signal returns immediately without queuing
    const preAborted = new AbortController();
    preAborted.abort();
    const preRes = await relay.dispatchCommand('desk-1', 'cua_screenshot', {}, 15_000, { signal: preAborted.signal });
    expect(preRes.ok).toBe(false);
    expect(preRes.error).toBe('Aborted');
    expect(internals.inflightByRequestId.size).toBe(0);
    expect(internals.pendingByComputer.get('desk-1') ?? []).toHaveLength(0);

    // Mid-flight abort clears timer, inflightByRequestId, and pendingByComputer
    const ac = new AbortController();
    const pendingPromise = relay.dispatchCommand('desk-1', 'cua_click', { x: 10, y: 20 }, 30_000, {
      signal: ac.signal,
    });
    expect(internals.inflightByRequestId.size).toBe(1);
    expect(internals.pendingByComputer.get('desk-1')).toHaveLength(1);

    ac.abort();
    const abortedRes = await pendingPromise;
    expect(abortedRes.ok).toBe(false);
    expect(abortedRes.error).toBe('Aborted');
    expect(internals.inflightByRequestId.size).toBe(0);
    expect(internals.pendingByComputer.get('desk-1') ?? []).toHaveLength(0);
  });

  it('3b. shared-browser-sync CONTAINER_FALLBACK_PYTHON caps MiniWS._recv at 16 MiB and reports importedOrigins: 0', () => {
    const src = fs.readFileSync(
      path.join(process.cwd(), 'src/server/shared-browser-sync.ts'),
      'utf8',
    );
    const match = /const CONTAINER_FALLBACK_PYTHON = String\.raw`([\s\S]*?)`;/.exec(src);
    expect(match).not.toBeNull();
    const pyScript = match![1]!;
    expect(pyScript).toContain('MAX_WS_MESSAGE_BYTES = 16 * 1024 * 1024');
    expect(pyScript).toContain('"importedOrigins": 0');

    // Execute MiniWS._recv in Python against a local socket sending a 17 MiB frame header
    const pyTest = `
import socket, struct, threading, base64, hashlib

ns = {}
exec(${JSON.stringify(pyScript)}, ns)
assert ns["MAX_WS_MESSAGE_BYTES"] == 16 * 1024 * 1024

srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
srv.bind(("127.0.0.1", 0))
srv.listen(1)
port = srv.getsockname()[1]

def handle():
    conn, _ = srv.accept()
    req = conn.recv(4096).decode("ascii", errors="replace")
    key = ""
    for line in req.split("\\r\\n"):
        if line.lower().startswith("sec-websocket-key:"):
            key = line.split(":", 1)[1].strip()
    accept = base64.b64encode(hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()).decode()
    conn.sendall(f"HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: {accept}\\r\\n\\r\\n".encode())
    # Send frame header claiming 17 MiB payload (without sending 17 MiB)
    hdr = bytes([0x81, 127]) + struct.pack("!Q", 17 * 1024 * 1024)
    conn.sendall(hdr)
    conn.close()

t = threading.Thread(target=handle, daemon=True)
t.start()
ws = ns["MiniWS"](f"ws://127.0.0.1:{port}/devtools/page/1", timeout=3.0)
try:
    ws._recv()
    raise AssertionError("Expected MiniWS._recv to reject >16 MiB frame")
except RuntimeError as exc:
    assert "exceeds limit" in str(exc), str(exc)
finally:
    ws.close()
    srv.close()
print("MINIWS_OK")
`;
    const out = execFileSync('python3', ['-c', pyTest], { encoding: 'utf8', timeout: 10_000 });
    expect(out.trim()).toBe('MINIWS_OK');
  });

  it('4b. ChatHistory deterministically reconstructs volatile tail across DB reloads and emits delta for changed sections', async () => {
    const { server, adminUser } = await bootTestServer();
    server.db.setHostSettings(adminUser.id, 'admin', { userTimeZone: 'UTC' });
    const bot = server.db.getAgentRecord('main')!;
    const history = (server.kernel as unknown as { history: ChatHistory }).history;

    // Turn 1: baseline pinned with UTC timezone
    const turn1 = history.buildChatHistory('main', bot, {
      role: 'parent',
      userId: adminUser.id,
      pinSystemBaseline: true,
    });
    const turn1Tail = turn1.find((m) => m.role === 'system' && m.volatileTail === true);
    expect(turn1Tail).toBeDefined();
    expect(turn1Tail!.content).toContain('Time zone: UTC');

    // Simulate process restart / DB reload (clears in-memory pinnedRuntimeTails)
    (history as unknown as { pinnedRuntimeTails: Map<string, string | null> }).pinnedRuntimeTails.clear();

    // Turn 2 changes timezone to America/New_York -> messages[1] MUST stay byte-identical to Turn 1 (UTC),
    // and America/New_York MUST be emitted as an anchored runtime-context delta!
    server.db.setHostSettings(adminUser.id, 'admin', { userTimeZone: 'America/New_York' });
    server.db.appendTranscriptEntry('main', {
      id: 'u-turn2',
      kind: 'message',
      role: 'user',
      content: 'What time is it?',
      timestampMs: Date.now(),
    });
    const turn2 = history.buildChatHistory('main', bot, {
      role: 'parent',
      userId: adminUser.id,
      pinSystemBaseline: true,
    });

    const turn2Tail = turn2.find((m) => m.role === 'system' && m.volatileTail === true);
    expect(turn2Tail).toEqual(turn1Tail);
    expect(turn2Tail!.content).toContain('Time zone: UTC');
    expect(turn2Tail!.content).not.toContain('America/New_York');
    expect(turn2.some((m) => typeof m.content === 'string' && m.content.includes('<system-reminder>') && m.content.includes('America/New_York'))).toBe(true);
  });

  it('4c. runMaxStepsWrapUp commits lastRequestFingerprints consistently with tools: [] wire payload while preserving sentPrefixState.tools', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w44-wrapup-'));
    const db = new HostDatabase(dir);
    cleanups.push(() => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const bus = new EventBus();
    const now = Date.now();
    const user = {
      id: 'u1',
      username: 'admin',
      displayName: 'Admin',
      role: 'admin' as const,
      passwordHash: 'hash',
      avatarDataUrl: null,
      createdAtMs: now,
      updatedAtMs: now,
    };
    db.insertUser(user);
    const conv = {
      id: 'bot-1',
      ownerUserId: user.id,
      name: 'Bot',
      title: 'Bot',
      description: '',
      role: 'assistant',
      avatarPath: null,
      avatarVersion: 1,
      avatarShape: 'circle',
      avatarColor: '#000',
      isActive: true,
      isRunning: false,
      isComposingMessage: false,
      hasUnread: false,
      unreadCount: 0,
      lastViewedAtMs: 0,
      lastActivityAtMs: 0,
      awaitingUserResponse: null,
      activeProgress: null,
      notificationsEnabled: true,
      notifyOnUpdatesEnabled: true,
      isHiddenFromSidebar: false,
      origin: 'user',
      isGroup: false,
      voice: {},
      createdAtMs: now,
      updatedAtMs: now,
    };
    db.insertAgent(conv);

    const offeredTools: ToolSpec[] = [
      { name: 'ListNotes', description: 'List notes', parameters: { type: 'object', properties: {} } },
    ];
    const sysMsg: ChatMessage = { role: 'system', content: 'Sys' };
    const userMsg: ChatMessage = { role: 'user', content: 'Do task' };
    const basePlan = await planContext([sysMsg, userMsg], {
      previous: null,
      maxContextTokens: 128_000,
      isCold: () => false,
    });
    const localSentState: SentPrefixState = {
      ...basePlan.nextSentState,
      tools: offeredTools,
      providerId: 'p-mock',
      model: 'mock-model',
    };

    const prefixStore = new Map<string, SentPrefixState>([['bot-1:bot-1:chat', localSentState]]);
    const fingerprints = new Map<string, RequestFingerprint>();
    const candidate = {
      providerId: 'p-mock',
      profileId: 'prof-mock',
      model: 'mock-model',
      effort: 'medium',
      contextWindowTokens: 128_000,
      provider: { apiFormat: 'openai' },
    };

    const router = {
      resolveCandidates: () => [candidate],
      snapshotRoute: () => ({ orderedItems: [candidate] }),
      streamWithFallback: async function* () {
        yield { event: { type: 'text', delta: 'Done.' }, candidate };
        yield {
          event: {
            type: 'usage',
            usage: { input: 150, output: 10, cacheRead: 100, cacheWrite: 0, reasoning: 0 },
          },
          candidate,
        };
        yield { event: { type: 'done' }, candidate };
      },
    } as unknown as ModelRouter;

    const deps = {
      db,
      bus,
      router,
      contextCacheTracker: new ContextCacheTracker(),
      isAgentAlive: () => true,
      getSentPrefixState: (k: string) => prefixStore.get(k) ?? null,
      setSentPrefixState: (k: string, s: SentPrefixState) => prefixStore.set(k, s),
      setLastRequestFingerprint: (k: string, fp: RequestFingerprint) => fingerprints.set(k, fp),
      planRequestContext: async (
        _agentId: string,
        messages: ChatMessage[],
        previous: SentPrefixState | null,
        maxContextTokens: number,
        signal: AbortSignal,
        _scope: string,
        _retentionMs: number,
        compactionSeq: number,
      ) =>
        planContext(messages, {
          previous,
          maxContextTokens,
          signal,
          compactionSeq,
          isCold: () => false,
        }),
    };

    await runMaxStepsWrapUp(deps as never, {
      prefixCacheKey: 'bot-1:bot-1:chat',
      localSentState,
      preservedTools: offeredTools,
      speaker: conv,
      conversation: conv,
      userId: user.id,
      requestId: 'req-wrap',
      messages: [sysMsg, userMsg],
      signal: new AbortController().signal,
      streamingRepliesEnabled: false,
      scenario: undefined,
      routeSnapshot: deps.router.snapshotRoute('bot-1'),
      maxSteps: 2,
    });

    const committedSent = prefixStore.get('bot-1:bot-1:chat')!;
    const committedFp = fingerprints.get('bot-1:bot-1:chat')!;
    expect(committedSent.tools).toEqual(offeredTools);
    expect(committedFp).toBeDefined();
    expect(committedFp.toolsDigest).toBe(messageDigest(sortToolsDeterministically([], 'session')));
    expect(committedFp.messageDigests).toHaveLength(committedSent.messages.length);
    expect(committedFp.inputTokens).toBe(150);
    expect(committedFp.cacheActive).toBe(true);
  });
});
