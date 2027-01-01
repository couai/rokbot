import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { IncomingMessage } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { isLoopbackAdminRequest } from '../src/server/routes/admin/context.js';
import { syncMediaFilesFromAdminConfig } from '../src/server/routes/admin/media-helpers.js';
import { applyHostBundle } from '../src/server/updates/apply-host.js';
import { UpdateTransport } from '../src/server/updates/download.js';
import type { HostUpdatesConfig } from '../src/server/updates/types.js';
import { McpStore } from '../src/mcp/store.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function buildTarGz(entries: Array<{ name: string; content: Buffer | string }>): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const data = typeof entry.content === 'string' ? Buffer.from(entry.content, 'utf8') : entry.content;
    const hdr = Buffer.alloc(512, 0);
    Buffer.from(entry.name, 'utf8').copy(hdr, 0, 0, 100);
    Buffer.from('0000644\0', 'ascii').copy(hdr, 100);
    Buffer.from('0000000\0', 'ascii').copy(hdr, 108);
    Buffer.from('0000000\0', 'ascii').copy(hdr, 116);
    Buffer.from(data.length.toString(8).padStart(11, '0') + '\0', 'ascii').copy(hdr, 124);
    Buffer.from('00000000000\0', 'ascii').copy(hdr, 136);
    hdr.fill(0x20, 148, 156);
    hdr[156] = '0'.charCodeAt(0);
    Buffer.from('ustar\0', 'ascii').copy(hdr, 257);
    Buffer.from('00', 'ascii').copy(hdr, 263);
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += hdr[i]!;
    Buffer.from(sum.toString(8).padStart(6, '0') + '\0 ', 'ascii').copy(hdr, 148);
    blocks.push(hdr);
    if (data.length > 0) {
      const padLen = (512 - (data.length % 512)) % 512;
      blocks.push(data, Buffer.alloc(padLen, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}

async function bootHost() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w42-'));
  const server: HostServer = createHostServer({ dataDir: dir, port: 0, forceDemoLlm: true });
  const admin = server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
  const member = server.auth.createUser({ username: 'bob', displayName: 'Bob', password: 'password123', role: 'member' });
  await server.start(false);
  const adminLoginRes = await fetch(`${server.url}/admin/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
    body: JSON.stringify({ username: 'admin', password: 'password123' }),
  });
  const adminCookie = (adminLoginRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  cleanups.push(async () => {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, server, admin, member, adminCookie };
}

describe('Wave 42A: MCP, Admin routes, Updates, and CLI hardening', () => {
  it('[P0 #1] rejects untrusted HarmonyOS admin device tokens in MCP authenticateBearer', async () => {
    const { server, admin, member } = await bootHost();

    // Seed an untrusted HarmonyOS device for admin (e.g. legacy/unverified pairing)
    const adminUntrusted = server.auth.login(
      { deviceName: 'HarmonyPhone', platform: 'harmonyos', clientKind: 'harmonyos', username: admin.username, password: 'password123' },
      server.url,
    );
    const devRow = server.db.getDeviceById(adminUntrusted.deviceId)!;
    server.db.upsertDevice({ ...devRow, adminTrusted: false });

    expect(server.mcp.store.authenticateBearer(adminUntrusted.token)).toBeNull();
    const deniedRes = await fetch(`${server.url}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminUntrusted.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(deniedRes.status).toBe(401);

    // Trusted HarmonyOS admin device succeeds
    server.db.upsertDevice({ ...devRow, adminTrusted: true });
    expect(server.mcp.store.authenticateBearer(adminUntrusted.token)?.user.id).toBe(admin.id);

    // Non-admin member HarmonyOS device without adminTrusted still succeeds without admin scope
    const memberHarmony = server.auth.login(
      { deviceName: 'MemberHarmony', platform: 'harmonyos', clientKind: 'harmonyos', username: member.username, password: 'password123' },
      server.url,
    );
    const mAuth = server.mcp.store.authenticateBearer(memberHarmony.token);
    expect(mAuth?.user.id).toBe(member.id);
    expect(mAuth?.scopes.has('admin')).toBe(false);
  });

  it('[P0 #2] requires valid 64-hex sha256 on downloadVerifiedBundle and passes --ignore-scripts to npm install', async () => {
    const tarBuf = buildTarGz([
      { name: 'package.json', content: JSON.stringify({ name: '@rokbot/host', version: '2.0.0', dependencies: { chalk: '^5.0.0' } }) },
      { name: 'dist/cli.standalone.mjs', content: 'console.log("ok");\n' },
      { name: 'dist/doc-extract-worker.mjs', content: '// worker\n' },
    ]);
    const validSha = createHash('sha256').update(tarBuf).digest('hex');

    const transport = new UpdateTransport(
      () => ({
        enabled: true,
        upstreamBaseUrl: 'https://updates.example.com',
        platformUrls: {},
        track: 'stable',
        autoCheckEnabled: false,
        autoCheckIntervalMinutes: 60,
        autoPushEnabled: false,
        allowProxyDownload: true,
      }),
      {
        allowPrivateUpstream: true,
        lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      },
    );

    await expect(
      transport.downloadVerifiedBundle('host', {
        disabled: false,
        manifest: { version: '2.0.0', downloadUrl: 'https://updates.example.com/host.tar.gz' },
      }),
    ).rejects.toThrow(/missing valid sha256/i);

    await expect(
      transport.downloadVerifiedBundle('host', {
        disabled: false,
        manifest: { version: '2.0.0', downloadUrl: 'https://updates.example.com/host.tar.gz', sha256: 'not-a-sha' },
      }),
    ).rejects.toThrow(/missing valid sha256/i);

    // Verify applyHostBundle passes --ignore-scripts to npm install via fake npm binary in PATH
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w42-npm-'));
    const binDir = path.join(tmpDir, 'bin');
    const dataDir = path.join(tmpDir, 'data');
    const installDir = path.join(tmpDir, 'install');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(installDir, { recursive: true });
    fs.writeFileSync(path.join(installDir, 'package.json'), JSON.stringify({ name: '@rokbot/host', version: '1.0.0', dependencies: {} }));
    const argsLog = path.join(tmpDir, 'npm-args.txt');
    const fakeNpm = path.join(binDir, 'npm');
    fs.writeFileSync(fakeNpm, `#!/bin/sh\necho "$@" >> "${argsLog}"\nexit 0\n`, { mode: 0o755 });

    const prevPath = process.env.PATH;
    const prevVitest = process.env.VITEST;
    cleanups.push(() => {
      process.env.PATH = prevPath;
      if (prevVitest === undefined) delete process.env.VITEST;
      else process.env.VITEST = prevVitest;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    process.env.PATH = `${binDir}:${prevPath ?? ''}`;
    delete process.env.VITEST;

    const { server } = await bootHost();
    await applyHostBundle(
      dataDir,
      {
        version: '2.0.0',
        downloadUrl: 'https://updates.example.com/host.tar.gz',
        archiveBuf: tarBuf,
        actualSha: validSha,
      },
      { installDir, skipNpmInstall: false },
      { bus: server.bus, recordUpdate: () => {} },
    );

    const recordedArgs = fs.readFileSync(argsLog, 'utf8');
    expect(recordedArgs).toContain('--ignore-scripts');
  });

  it('[P0 #3] enforces DNS/SSRF validation for configuredOrigins, blocks redirects on fetchManifest, and pins lookup in openUpstreamStream', async () => {
    const cfg: HostUpdatesConfig = {
      enabled: true,
      upstreamBaseUrl: 'https://updates.evil.example',
      platformUrls: { android: 'https://updates.evil.example/android.json' },
      track: 'stable',
      autoCheckEnabled: false,
      autoCheckIntervalMinutes: 60,
      autoPushEnabled: false,
      allowProxyDownload: true,
    };

    // configuredOrigins must NOT skip DNS/SSRF check when allowPrivateUpstream=false
    const ssrfTransport = new UpdateTransport(() => cfg, {
      allowPrivateUpstream: false,
      lookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
    });
    await expect(
      ssrfTransport.fetchManifest('android', 'https://updates.evil.example/android.json'),
    ).rejects.toThrow(/private IP/i);

    const fakeRes = {
      writeHead: vi.fn(),
      end: vi.fn(),
      on: vi.fn(),
      headersSent: false,
    } as unknown as http.ServerResponse;
    await expect(
      ssrfTransport.proxyDownload(
        { method: 'GET', headers: {} } as IncomingMessage,
        fakeRes,
        'https://updates.evil.example/app.apk',
        new Map(),
      ),
    ).rejects.toThrow(/private IP/i);

    // fetchManifest enforces redirect: 'error'
    const redirectTransport = new UpdateTransport(() => cfg, {
      allowPrivateUpstream: false,
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: async (_input, init) => {
        expect(init?.redirect).toBe('error');
        return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/secret' } });
      },
    });
    await expect(
      redirectTransport.fetchManifest('android', 'https://updates.evil.example/android.json'),
    ).rejects.toThrow(/redirect/i);

    // proxyDownload passes pinned lookup into http(s).request
    let capturedLookup: ((host: string, opts: { all?: boolean }, cb: (...args: unknown[]) => void) => void) | undefined;
    let capturedAgent: unknown;
    const reqSpy = vi.spyOn(http, 'request').mockImplementation(((_url: unknown, options: unknown) => {
      const opts = options as { lookup?: typeof capturedLookup; agent?: unknown };
      capturedLookup = opts.lookup;
      capturedAgent = opts.agent;
      const fakeClientReq = new EventEmitterLike();
      queueMicrotask(() => {
        fakeClientReq.emit('error', new Error('mocked-stop'));
      });
      return fakeClientReq as unknown as http.ClientRequest;
    }) as typeof http.request);
    cleanups.push(() => reqSpy.mockRestore());

    const pinTransport = new UpdateTransport(
      () => ({ ...cfg, upstreamBaseUrl: 'http://updates.public.example', platformUrls: {} }),
      {
        allowPrivateUpstream: false,
        lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      },
    );
    await expect(
      pinTransport.proxyDownload(
        { method: 'GET', headers: {} } as IncomingMessage,
        fakeRes,
        'http://updates.public.example/app.apk',
        new Map(),
      ),
    ).rejects.toThrow('mocked-stop');
    expect(capturedAgent).toBe(false);
    expect(typeof capturedLookup).toBe('function');
    let resolvedAddr = '';
    capturedLookup!('updates.public.example', { all: false }, (_err, addr) => {
      resolvedAddr = String(addr);
    });
    expect(resolvedAddr).toBe('93.184.216.34');
  });

  it('[P0 #4 & P1 #8] redacts password in cli.ts --auto-init and wraps server.stop in finally inside runMigrateLegacyCli', () => {
    const cliSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/cli.ts'), 'utf8');
    expect(cliSrc).not.toContain('password=${pw}');
    expect(cliSrc).toContain('password=[REDACTED]');
    // Verify runMigrateLegacyCli has try ... finally { await server.stop() }
    const migrateIdx = cliSrc.indexOf('async function runMigrateLegacyCli');
    const waitIdx = cliSrc.indexOf('async function waitForHandoffPid');
    const migrateBody = cliSrc.slice(migrateIdx, waitIdx);
    expect(migrateBody).toMatch(/finally\s*\{\s*await server\.stop\(\)/);
  });

  it('[P1 #1 & #9] revokes sessions/mcp_tokens by default on password reset, throttles last_used_at_ms, and closes MCP SSE streams immediately', async () => {
    const { server, member, adminCookie } = await bootHost();
    const { token, record } = server.mcp.store.createToken(member.id, {
      name: 'SSE Client',
      clientKind: 'cursor',
      scopes: ['read'],
    });

    // Throttle last_used_at_ms updates within 60s
    const auth1 = server.mcp.store.authenticateBearer(token);
    expect(auth1?.tokenId).toBe(record.id);
    const firstRow = server.db.db.prepare('SELECT last_used_at_ms FROM mcp_tokens WHERE id = ?').get(record.id) as { last_used_at_ms: number };
    expect(firstRow.last_used_at_ms).toBeGreaterThan(0);

    await new Promise((r) => setTimeout(r, 20));
    server.mcp.store.authenticateBearer(token);
    const secondRow = server.db.db.prepare('SELECT last_used_at_ms FROM mcp_tokens WHERE id = ?').get(record.id) as { last_used_at_ms: number };
    expect(secondRow.last_used_at_ms).toBe(firstRow.last_used_at_ms);

    // Open an active MCP SSE stream + initialize session
    const initRes = await fetch(`${server.url}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    expect(initRes.status).toBe(200);
    const sessionId = initRes.headers.get('mcp-session-id')!;
    expect(sessionId).toBeTruthy();

    const sseRes = await fetch(`${server.url}/mcp`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}`, 'Mcp-Session-Id': sessionId },
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const firstChunk = await reader.read();
    expect(new TextDecoder().decode(firstChunk.value)).toContain('rokbot-mcp ready');

    // DELETE /local/mcp/tokens/:id immediately closes the active SSE stream
    const memberLogin = server.auth.login(
      { deviceName: 'BobDev', platform: 'desktop', username: member.username, password: 'password123' },
      server.url,
    );
    const delTokRes = await fetch(`${server.url}/local/mcp/tokens/${encodeURIComponent(record.id)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${memberLogin.token}` },
    });
    expect(delTokRes.status).toBe(200);
    const closedChunk = await Promise.race([
      reader.read(),
      new Promise<{ done: boolean }>((_, reject) => setTimeout(() => reject(new Error('SSE stream stayed open')), 1500)),
    ]);
    expect(closedChunk.done).toBe(true);

    // Mint another token for member, then reset member password WITHOUT specifying revokeSessions -> defaults to true
    const tok2 = server.mcp.store.createToken(member.id, { name: 'Token 2', scopes: ['read'] });
    const sse2 = await fetch(`${server.url}/mcp`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${tok2.token}` },
    });
    const reader2 = sse2.body!.getReader();
    await reader2.read();

    const pwRes = await fetch(`${server.url}/admin/api/users/${encodeURIComponent(member.id)}/password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie, 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ password: 'new-password-456' }),
    });
    expect(pwRes.status).toBe(200);
    const pwJson = (await pwRes.json()) as { revokedDevices: number };
    expect(pwJson.revokedDevices).toBe(1);

    // Token 2 is revoked in DB and SSE stream 2 closed immediately
    expect(server.mcp.store.authenticateBearer(tok2.token)).toBeNull();
    const closed2 = await Promise.race([
      reader2.read(),
      new Promise<{ done: boolean }>((_, reject) => setTimeout(() => reject(new Error('SSE stream 2 stayed open')), 1500)),
    ]);
    expect(closed2.done).toBe(true);
  });

  it('[P1 #2] deep-redacts nested connector credentials on backup export and makes restore/import transactional', async () => {
    const { server, adminCookie } = await bootHost();

    server.connectors.installConnector({
      id: 'custom-stdio-conn',
      name: 'Custom Stdio',
      kind: 'mcp-stdio',
      config: {
        command: 'npx',
        headers: {
          Authorization: 'Bearer super-secret-bearer',
          'X-Api-Key': 'secret-x-api-key',
          Cookie: 'sid=secret-cookie',
          'Content-Type': 'application/json',
        },
        env: {
          OPENAI_API_KEY: 'sk-env-secret',
          SERVICE_TOKEN: 'tok-env-secret',
          NODE_ENV: 'production',
        },
        auth: { username: 'svc', password: 'pw-nested-secret' },
        endpoints: [{ bearer: 'arr-secret', label: 'primary' }],
      },
    });

    server.connectors.installConnector({
      id: 'custom-http-conn',
      name: 'Custom HTTP',
      kind: 'http-api',
      url: 'https://api.example.com',
      config: {
        baseUrl: 'https://api.example.com',
        httpActions: {
          list_items: {
            method: 'GET',
            urlTemplate: 'https://api.example.com/items',
            headers: {
              Authorization: 'Bearer action-secret',
              Accept: 'application/json',
            },
          },
        },
      },
    });

    const expRes = await fetch(`${server.url}/admin/api/backup/export?includeCredentials=0`, {
      headers: { Cookie: adminCookie },
    });
    expect(expRes.status).toBe(200);
    const expText = await expRes.text();
    expect(expText).not.toContain('super-secret-bearer');
    expect(expText).not.toContain('secret-x-api-key');
    expect(expText).not.toContain('secret-cookie');
    expect(expText).not.toContain('sk-env-secret');
    expect(expText).not.toContain('tok-env-secret');
    expect(expText).not.toContain('pw-nested-secret');
    expect(expText).not.toContain('arr-secret');
    expect(expText).not.toContain('action-secret');

    const expJson = JSON.parse(expText) as {
      sections: { connectors: Array<{ id: string; config: Record<string, unknown> }> };
    };
    const stdioConn = expJson.sections.connectors.find((c) => c.id === 'custom-stdio-conn')!;
    expect((stdioConn.config.headers as Record<string, unknown>)['Content-Type']).toBe('application/json');
    expect((stdioConn.config.env as Record<string, unknown>).NODE_ENV).toBe('production');
    expect(stdioConn.config.auth).toBeUndefined();
    expect((stdioConn.config.endpoints as Array<Record<string, unknown>>)[0]).toEqual({ label: 'primary' });

    const httpConn = expJson.sections.connectors.find((c) => c.id === 'custom-http-conn')!;
    const actHeaders = ((httpConn.config.httpActions as Record<string, unknown>).list_items as Record<string, unknown>).headers as Record<string, unknown>;
    expect(actHeaders.Accept).toBe('application/json');
    expect(actHeaders.Authorization).toBeUndefined();

    // Transactional rollback on restore failure: if botToolPermissions throws mid-restore, new agent must NOT persist
    const setPermSpy = vi.spyOn(server.connectors, 'setBotToolPermissions').mockImplementationOnce(() => {
      throw new Error('simulated mid-restore failure');
    });
    cleanups.push(() => setPermSpy.mockRestore());

    const failRestore = await fetch(`${server.url}/admin/api/backup/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie, 'x-rokbot-csrf': '1' },
      body: JSON.stringify({
        sections: {
          agents: [{ id: 'bot-rollback-test', name: 'Rollback Bot' }],
          botToolPermissions: { 'bot-rollback-test': { allowAll: true } },
        },
      }),
    });
    expect(failRestore.status).toBeGreaterThanOrEqual(400);
    expect(server.db.getAgentRecord('bot-rollback-test')).toBeNull();
  });

  it('[P1 #3] checks RFC 7239 Forwarded and CF-Connecting-IP headers in isLoopbackAdminRequest', () => {
    const mkReq = (headers: Record<string, string>, remoteAddress = '127.0.0.1'): IncomingMessage =>
      ({
        socket: { remoteAddress },
        headers,
      }) as unknown as IncomingMessage;

    expect(isLoopbackAdminRequest(mkReq({}))).toBe(true);
    expect(isLoopbackAdminRequest(mkReq({ 'cf-connecting-ip': '203.0.113.9' }))).toBe(false);
    expect(isLoopbackAdminRequest(mkReq({ 'cf-connecting-ip': '127.0.0.1' }))).toBe(true);
    expect(isLoopbackAdminRequest(mkReq({ forwarded: 'for=198.51.100.2;proto=https' }))).toBe(false);
    expect(isLoopbackAdminRequest(mkReq({ forwarded: 'for="[2001:db8::1]:443"' }))).toBe(false);
    expect(isLoopbackAdminRequest(mkReq({ forwarded: 'for=unknown' }))).toBe(false);
    expect(isLoopbackAdminRequest(mkReq({ forwarded: 'proto=https' }))).toBe(false);
    expect(isLoopbackAdminRequest(mkReq({ forwarded: 'for=127.0.0.1:8080, for="[::1]:443"' }))).toBe(true);
  });

  it('[P1 #4] expires timed-out, aborted, and startup-orphaned pending questions and clears awaitingUserResponse', async () => {
    const { server, admin } = await bootHost();
    const agents = server.db.listAgentRecordsForUser(admin.id, 'admin');
    const mainAgent = agents[0]!;
    const { token } = server.mcp.store.createToken(admin.id, { name: 'HITL', scopes: ['read', 'notify'] });

    // 1. Timed-out rokbot_ask_user -> status='expired', awaitingUserResponse cleared
    const timeoutRes = await fetch(`${server.url}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'rokbot_ask_user',
          arguments: { agentId: mainAgent.id, question: 'Will timeout?', wait: true, timeoutSec: 1 },
        },
      }),
    });
    expect(timeoutRes.status).toBe(200);
    const timeoutJson = (await timeoutRes.json()) as {
      result?: { structuredContent?: { askId: string; status: string; timedOut: boolean } };
    };
    expect(timeoutJson.result?.structuredContent?.status).toBe('expired');
    expect(timeoutJson.result?.structuredContent?.timedOut).toBe(true);
    expect(server.mcp.store.getQuestion(admin.id, timeoutJson.result!.structuredContent!.askId)?.status).toBe('expired');
    expect(server.db.getAgentRecord(mainAgent.id)?.awaitingUserResponse).toBeNull();

    // 2. Client-aborted waitForQuestion -> status='expired', awaitingUserResponse cleared
    const entry = server.db.appendTranscriptEntry(mainAgent.id, {
      kind: 'send-message',
      id: 'mcp-abort-entry',
      message: { type: 'user-form', mcpAskId: 'ask_abort_1' },
      timestampMs: Date.now(),
    });
    server.mcp.store.createQuestion({
      id: 'ask_abort_1',
      userId: admin.id,
      agentId: mainAgent.id,
      entryId: String(entry.id),
      question: 'Aborted?',
      options: [],
    });
    server.db.updateAgentFields(mainAgent.id, {
      awaitingUserResponse: { type: 'user-form', entryId: String(entry.id) },
    });
    const ac = new AbortController();
    const waitP = server.mcp.store.waitForQuestion(admin.id, 'ask_abort_1', 30_000, ac.signal);
    ac.abort();
    const abortedRec = await waitP;
    expect(abortedRec?.status).toBe('expired');
    expect(server.db.getAgentRecord(mainAgent.id)?.awaitingUserResponse).toBeNull();

    // 3. Startup-orphaned pending question -> cleared by new McpStore(db)
    const orphanEntry = server.db.appendTranscriptEntry(mainAgent.id, {
      kind: 'send-message',
      id: 'mcp-orphan-entry',
      message: { type: 'user-form', mcpAskId: 'ask_orphan_1' },
      timestampMs: Date.now(),
    });
    server.mcp.store.createQuestion({
      id: 'ask_orphan_1',
      userId: admin.id,
      agentId: mainAgent.id,
      entryId: String(orphanEntry.id),
      question: 'Orphaned?',
      options: [],
    });
    server.db.updateAgentFields(mainAgent.id, {
      awaitingUserResponse: { type: 'user-form', entryId: String(orphanEntry.id) },
    });
    new McpStore(server.db, server.bus);
    expect(server.mcp.store.getQuestion(admin.id, 'ask_orphan_1')?.status).toBe('expired');
    expect(server.db.getAgentRecord(mainAgent.id)?.awaitingUserResponse).toBeNull();
  });

  it('[P1 #5] enforces atomic claimHandoff and completeHandoff without duplicate chat notes or notifications', async () => {
    const { server, admin } = await bootHost();
    const agents = server.db.listAgentRecordsForUser(admin.id, 'admin');
    const mainAgent = agents[0]!;
    const { token } = server.mcp.store.createToken(admin.id, { name: 'Handoff', scopes: ['read', 'handoff'] });

    const ho = server.mcp.store.buildHandoffFromAgent({
      userId: admin.id,
      userRole: 'admin',
      agentId: mainAgent.id,
      text: 'Atomic handoff test',
    });

    // First claim succeeds, second returns null
    const c1 = server.mcp.store.claimHandoff(admin.id, ho.id, 'worker-1');
    expect(c1?.status).toBe('claimed');
    expect(c1?.claimedBy).toBe('worker-1');
    const c2 = server.mcp.store.claimHandoff(admin.id, ho.id, 'worker-2');
    expect(c2).toBeNull();
    expect(server.mcp.store.getHandoff(admin.id, ho.id)?.claimedBy).toBe('worker-1');

    // First complete via MCP succeeds, second fails and does not append duplicate note/notification
    const rpcComplete = () =>
      fetch(`${server.url}/mcp`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'rokbot_handoff_complete',
            arguments: { handoffId: ho.id, summary: 'Done once' },
          },
        }),
      });
    const r1 = (await (await rpcComplete()).json()) as { result?: { isError?: boolean; structuredContent?: { postedEntryId?: string } } };
    expect(r1.result?.isError).toBeFalsy();
    expect(r1.result?.structuredContent?.postedEntryId).toBeTruthy();

    const r2 = (await (await rpcComplete()).json()) as { result?: { isError?: boolean } };
    expect(r2.result?.isError).toBe(true);

    const notifCount = (
      server.db.db.prepare("SELECT COUNT(*) as cnt FROM activity_inbox WHERE kind = 'mcp-handoff-done'").get() as { cnt: number }
    ).cnt;
    expect(notifCount).toBe(1);
  });

  it('[P1 #6] writes voice.json, speech.json, media.json, and web-services.json atomically', async () => {
    const { dir, server, adminCookie } = await bootHost();
    const renameSpy = vi.spyOn(fs, 'renameSync');
    cleanups.push(() => renameSpy.mockRestore());

    syncMediaFilesFromAdminConfig(dir, {
      stt: { enabled: true, provider: 'openai', endpoint: 'https://api.openai.com/v1/audio/transcriptions', model: 'whisper-1' },
      tts: { enabled: true, provider: 'openai', endpoint: 'https://api.openai.com/v1/audio/speech', model: 'tts-1', voice: 'alloy' },
      imageGen: { enabled: true, provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'dall-e-3' },
      webSearch: { enabled: true, provider: 'duckduckgo' },
    });

    const renamedTargets = renameSpy.mock.calls.map((c) => path.basename(String(c[1])));
    expect(renamedTargets).toEqual(expect.arrayContaining(['speech.json', 'voice.json', 'media.json', 'web-services.json']));

    const saveVoices = await fetch(`${server.url}/admin/api/media-config/voices/save`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie, 'x-rokbot-csrf': '1' },
      body: JSON.stringify({
        provider: 'openai',
        voices: [{ id: 'alloy', name: 'Alloy', referenceId: 'alloy' }],
      }),
    });
    expect(saveVoices.status).toBe(200);
    expect(fs.readdirSync(dir).filter((f) => f.includes('.rokbot-tmp-'))).toEqual([]);
  });

  it('[P1 #7 & #11] executes invite_tokens CRUD and device batch operations inside DB transactions', async () => {
    const { server, admin, adminCookie } = await bootHost();

    // Invite rollback when recordSecurityAudit throws mid-transaction
    const origAudit = server.db.recordSecurityAudit.bind(server.db);
    const auditSpy = vi.spyOn(server.db, 'recordSecurityAudit').mockImplementationOnce(() => {
      throw new Error('simulated audit failure');
    });
    const invFail = await fetch(`${server.url}/admin/api/invites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie, 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ label: 'Should Rollback' }),
    });
    expect(invFail.status).toBe(500);
    expect(server.db.getJsonScope<unknown[]>('invite_tokens', [])).toHaveLength(0);
    auditSpy.mockRestore();

    // Device deduplicate/cleanup/revoke-batch rollback on transaction error
    const dev1 = server.auth.login(
      { deviceName: 'DupDev', platform: 'desktop', username: admin.username, password: 'password123' },
      server.url,
    );
    const dev2 = server.auth.login(
      { deviceName: 'DupDev', platform: 'desktop', username: admin.username, password: 'password123' },
      server.url,
    );
    expect(server.db.listDevices(admin.id)).toHaveLength(2);

    const auditSpy2 = vi.spyOn(server.db, 'recordSecurityAudit').mockImplementationOnce(() => {
      throw new Error('simulated batch audit failure');
    });
    const batchFail = await fetch(`${server.url}/admin/api/devices/revoke-batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie, 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ ids: [dev1.deviceId, dev2.deviceId], remove: true }),
    });
    expect(batchFail.status).toBe(500);
    // Both devices must still exist because transaction rolled back
    expect(server.db.listDevices(admin.id)).toHaveLength(2);
    auditSpy2.mockRestore();
    void origAudit;
  });

  it('[P1 #10] reads attachments asynchronously via resolveAttachmentFileAsync + fs.promises.open in rokbot_attachment_read', async () => {
    const { server, admin } = await bootHost();
    const agents = server.db.listAgentRecordsForUser(admin.id, 'admin');
    const mainAgent = agents[0]!;
    const { token } = server.mcp.store.createToken(admin.id, { name: 'AttRead', scopes: ['read'] });

    const attDir = path.join(server.db.agentsDir, mainAgent.id, 'attachments');
    fs.mkdirSync(attDir, { recursive: true });
    fs.writeFileSync(path.join(attDir, 'async-note.txt'), 'A'.repeat(1024), 'utf8');

    const resolveSpy = vi.spyOn(server.attachments, 'resolveAttachmentFileAsync');
    const openSpy = vi.spyOn(fs.promises, 'open');
    cleanups.push(() => {
      resolveSpy.mockRestore();
      openSpy.mockRestore();
    });

    const res = await fetch(`${server.url}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'rokbot_attachment_read',
          arguments: { agentId: mainAgent.id, path: 'attachments/async-note.txt', maxBytes: 300 },
        },
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result?: { structuredContent?: { returnedAs?: string; truncated?: boolean; text?: string } };
    };
    expect(body.result?.structuredContent?.returnedAs).toBe('text');
    expect(body.result?.structuredContent?.truncated).toBe(true);
    expect(body.result?.structuredContent?.text).toHaveLength(300);
    expect(resolveSpy).toHaveBeenCalledTimes(1);
    expect(openSpy).toHaveBeenCalled();
  });
});

class EventEmitterLike {
  private readonly handlers = new Map<string, Array<(...args: unknown[]) => void>>();
  on(event: string, fn: (...args: unknown[]) => void) {
    const arr = this.handlers.get(event) ?? [];
    arr.push(fn);
    this.handlers.set(event, arr);
    return this;
  }
  emit(event: string, ...args: unknown[]) {
    for (const fn of this.handlers.get(event) ?? []) fn(...args);
  }
  end() {}
  destroy() {}
}
