import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OAuthPkceManager } from '../src/connectors/oauth.js';
import { EventBus } from '../src/events/bus.js';
import type { FetchLike } from '../src/kernel/providers/types.js';
import { AgyRemoteEventBridge } from '../src/plugins/agy-remote/event-bridge.js';
import { handleAgyRemoteHttp } from '../src/plugins/agy-remote/http-proxy.js';
import { handleAgyRemoteUpgrade } from '../src/plugins/agy-remote/ws-proxy.js';
import { getPluginEngine } from '../src/plugins/engine.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { serveAvatar } from '../src/server/app/media.js';
import { setAgentAvatarBytes, setAvatarStyle, setAgentInstructions, updateAgent } from '../src/server/rpc/agents.js';
import { clearConversationHistory, rollBackConversation, startFreshConversation } from '../src/server/rpc/conversations.js';
import {
  DOC_EXTRACT_WORKER_THRESHOLD_BYTES,
  extractDocumentText,
  extractDocumentTextAsync,
} from '../src/util/doc-extract.js';
import { buildZipBuffer } from '../src/util/zip.js';

const PNG_1X1_A = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const PNG_1X1_B = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

const PUBLIC_DNS = async () => [{ address: '93.184.216.34' }];

describe('Wave 49-H2: Async avatars, serveAvatar ETag cache, AttachmentService & worker doc-extract, OAuth & agy-remote hardening', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function bootServer(fetchImpl?: FetchLike) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w49-'));
    const server: HostServer = createHostServer({
      dataDir,
      port: 0,
      forceDemoLlm: true,
      fetchImpl,
      linkPreviewLookupFn: PUBLIC_DNS,
      boxMode: 'host',
      hostBoxGuiEnabled: false,
      hostBoxWorkspaceDir: path.join(dataDir, 'workspace'),
    });
    const admin = server.auth.setupFirstRun({
      username: 'admin',
      displayName: 'Admin',
      password: 'admin-password-123',
    });
    const member = server.auth.createUser({
      username: 'member1',
      displayName: 'Member One',
      password: 'member-password-123',
      role: 'member',
    });
    await server.start(false);
    const adminSession = server.auth.login(
      { username: 'admin', password: 'admin-password-123', deviceName: 'AdminDesk', platform: 'desktop' },
      server.url,
    );
    const memberSession = server.auth.login(
      { username: 'member1', password: 'member-password-123', deviceName: 'MemberDesk', platform: 'desktop' },
      server.url,
    );

    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    return {
      dataDir,
      server,
      admin,
      adminToken: adminSession.token,
      member,
      memberToken: memberSession.token,
    };
  }

  it('1. rpc/agents and rpc/conversations async handlers use toAgentSummaryAsync instead of sync readFileSync', async () => {
    const { server, admin } = await bootServer();
    const stubKernel = {
      interruptAgentRun: vi.fn(),
      resetAgentRuntime: vi.fn(),
      invalidateSentPrefixState: vi.fn(),
      suppressOnboarding: vi.fn(),
      scheduleOnboarding: vi.fn(),
    };
    const deps = { db: server.db, auth: server.auth, bus: server.bus, kernel: stubKernel } as never;
    const auth = { user: admin, device: null, via: 'bearer', hasAdminStepUp: false } as never;

    const toSummarySyncSpy = vi.spyOn(server.db, 'toAgentSummary');
    const toSummaryAsyncSpy = vi.spyOn(server.db, 'toAgentSummaryAsync');

    const avatarRes = (await setAgentAvatarBytes({
      deps,
      method: 'setAgentAvatarBytes',
      args: { id: 'main', pngBase64: PNG_1X1_A.toString('base64') },
      auth,
      req: {} as never,
      slim: false,
    })) as { avatarDataUrl: string | null; avatarVersion: number };
    expect(avatarRes.avatarDataUrl).toContain('data:image/png;base64,');
    expect(toSummaryAsyncSpy).toHaveBeenCalledTimes(1);
    expect(toSummarySyncSpy).not.toHaveBeenCalled();

    await updateAgent({
      deps,
      method: 'updateAgent',
      args: { id: 'main', profile: { title: 'Updated Title' } },
      auth,
      req: {} as never,
      slim: false,
    });
    await setAvatarStyle({
      deps,
      method: 'agents.setAvatarStyle',
      args: { id: 'main', avatarStyle: 'organic' },
      auth,
      req: {} as never,
      slim: false,
    });
    await setAgentInstructions({
      deps,
      method: 'setAgentInstructions',
      args: { id: 'main', instructions: 'Be helpful.' },
      auth,
      req: {} as never,
      slim: false,
    });
    const e1 = server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'm1',
      role: 'user',
      content: 'hi',
      timestampMs: Date.now(),
    });
    server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'm2',
      role: 'assistant',
      content: 'hello',
      timestampMs: Date.now() + 1,
    });
    await rollBackConversation({
      deps,
      method: 'rollBackConversation',
      args: { id: 'main', toEntryId: e1.id, rollbackFiles: false },
      auth,
      req: {} as never,
      slim: false,
    });
    await startFreshConversation({
      deps,
      method: 'startFreshConversation',
      args: { id: 'main' },
      auth,
      req: {} as never,
      slim: false,
    });
    await clearConversationHistory({
      deps,
      method: 'clearConversationHistory',
      args: { id: 'main' },
      auth,
      req: {} as never,
      slim: false,
    });

    expect(toSummarySyncSpy).not.toHaveBeenCalled();
    expect(toSummaryAsyncSpy).toHaveBeenCalledTimes(7);

    // EventBus.publishAgentsSnapshot keeps synchronous delivery for existing callers
    const bus = new EventBus(server.db);
    cleanups.push(() => bus.closeAll());
    expect(() => bus.publishAgentsSnapshot(admin.id)).not.toThrow();
  });

  it('2. serveAvatar validates cached ETag against rec.avatarVersion on same-size/same-mtime overwrites', async () => {
    const { server, admin } = await bootServer();
    expect(PNG_1X1_A.length).toBe(PNG_1X1_B.length);

    const deps = { db: server.db, auth: server.auth, bus: server.bus, kernel: server.kernel } as never;
    const auth = { user: admin, device: null, via: 'bearer', hasAdminStepUp: false } as never;

    await setAgentAvatarBytes({
      deps,
      method: 'setAgentAvatarBytes',
      args: { id: 'main', pngBase64: PNG_1X1_A.toString('base64') },
      auth,
      req: {} as never,
      slim: false,
    });

    const rec1 = server.db.getAgentRecord('main')!;
    const avatarPath = rec1.avatarPath!;
    const fixedTime = new Date(1_700_000_000_000);
    fs.utimesSync(avatarPath, fixedTime, fixedTime);

    const fetchAvatar = async (version: number, extraHeaders: Record<string, string> = {}) => {
      const sig = server.db.signAvatarUrl('main', version);
      const url = new URL(`${server.url}/avatars/main?v=${version}&sig=${encodeURIComponent(sig)}`);
      const chunks: Buffer[] = [];
      let status = 0;
      let headers: Record<string, string | string[] | undefined> = {};
      await new Promise<void>((resolve) => {
        const res = {
          headersSent: false,
          writableEnded: false,
          destroyed: false,
          writeHead(code: number, hdrs: Record<string, string>) {
            status = code;
            headers = hdrs;
            this.headersSent = true;
            return this;
          },
          write(chunk: Buffer | string) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            return true;
          },
          end(chunk?: Buffer | string) {
            if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            this.writableEnded = true;
            resolve();
            return this;
          },
        } as unknown as http.ServerResponse;
        const req = { headers: extraHeaders } as unknown as http.IncomingMessage;
        void serveAvatar(
          {
            req,
            res,
            url,
            method: 'GET',
            services: server as unknown as Parameters<typeof serveAvatar>[0]['services'],
            publicOrigin: server.url,
            webDistDir: '',
          },
          'main',
        );
      });
      return { status, headers, body: Buffer.concat(chunks) };
    };

    const res1 = await fetchAvatar(rec1.avatarVersion);
    expect(res1.status).toBe(200);
    expect(res1.headers.ETag).toBe(`"av-${rec1.avatarVersion}"`);
    expect(res1.body.equals(PNG_1X1_A)).toBe(true);

    // Overwrite with exact same byte length & force identical mtime to simulate coarse filesystem mtime
    fs.writeFileSync(avatarPath, PNG_1X1_B);
    fs.utimesSync(avatarPath, fixedTime, fixedTime);
    const rec2 = server.db.updateAgentFields('main', { avatarVersion: rec1.avatarVersion + 1 })!;

    const res2 = await fetchAvatar(rec2.avatarVersion);
    expect(res2.status).toBe(200);
    expect(res2.headers.ETag).toBe(`"av-${rec2.avatarVersion}"`);
    expect(res2.body.equals(PNG_1X1_B)).toBe(true);

    const res304 = await fetchAvatar(rec2.avatarVersion, { 'if-none-match': `"av-${rec2.avatarVersion}"` });
    expect(res304.status).toBe(304);
  });

  it('3a. AttachmentService invalidates resolved caches on library save/delete and preserves active uploads in gcStaleUploadsAsync', async () => {
    const { server } = await bootServer();
    const att = server.attachments;

    // Library save -> readTextAsync -> overwrite -> readTextAsync -> delete -> 404
    await att.saveLibraryFileAsync('main', 'guide.txt', Buffer.from('alpha-v1').toString('base64'));
    const r1 = await att.readTextAsync('main', 'library/guide.txt');
    expect(r1.text).toBe('alpha-v1');

    await att.saveLibraryFileAsync('main', 'guide.txt', Buffer.from('omega-v2').toString('base64'));
    const r2 = await att.readTextAsync('main', 'library/guide.txt');
    expect(r2.text).toBe('omega-v2');

    // Sync save/delete also invalidate caches
    att.saveLibraryFile('main', 'guide.txt', Buffer.from('gamma-v3').toString('base64'));
    const r3 = await att.readTextAsync('main', 'library/guide.txt');
    expect(r3.text).toBe('gamma-v3');

    await att.deleteLibraryFileAsync('main', 'guide.txt');
    await expect(att.readTextAsync('main', 'library/guide.txt')).rejects.toMatchObject({ status: 404 });

    att.saveLibraryFile('main', 'guide2.txt', Buffer.from('delta').toString('base64'));
    expect((await att.readTextAsync('main', 'library/guide2.txt')).text).toBe('delta');
    att.deleteLibraryFile('main', 'guide2.txt');
    await expect(att.readTextAsync('main', 'library/guide2.txt')).rejects.toMatchObject({ status: 404 });

    // gcStaleUploadsAsync skips active locked upload stems while deleting unlocked stale ones
    const activeDoneKey = 'u1:main:active-up';
    const staleDoneKey = 'u1:main:stale-up';
    const stagingRoot = path.join(path.dirname(server.db.agentsDir), '.uploads');
    fs.mkdirSync(stagingRoot, { recursive: true });
    const getPaths = (att as unknown as {
      getStagingPaths: (u: string, a: string, id: string) => { metaPath: string; partPath: string };
    }).getStagingPaths.bind(att);
    const activePaths = getPaths('u1', 'main', 'active-up');
    const stalePaths = getPaths('u1', 'main', 'stale-up');

    fs.writeFileSync(activePaths.metaPath, JSON.stringify({ userId: 'u1', agentId: 'main' }));
    fs.writeFileSync(activePaths.partPath, Buffer.from('abc'));
    fs.writeFileSync(stalePaths.metaPath, JSON.stringify({ userId: 'u1', agentId: 'main' }));
    fs.writeFileSync(stalePaths.partPath, Buffer.from('xyz'));

    const twoDaysAgo = new Date(Date.now() - 48 * 3600_000);
    fs.utimesSync(activePaths.metaPath, twoDaysAgo, twoDaysAgo);
    fs.utimesSync(activePaths.partPath, twoDaysAgo, twoDaysAgo);
    fs.utimesSync(stalePaths.metaPath, twoDaysAgo, twoDaysAgo);
    fs.utimesSync(stalePaths.partPath, twoDaysAgo, twoDaysAgo);

    const internal = att as unknown as {
      uploadLocks: Map<string, Promise<void>>;
      lastUploadGcMs: number;
      gcStaleUploadsAsync: (excludeStem?: string) => Promise<void>;
    };
    internal.uploadLocks.set(activeDoneKey, Promise.resolve());
    internal.lastUploadGcMs = 0;
    await internal.gcStaleUploadsAsync();
    internal.uploadLocks.delete(activeDoneKey);

    expect(fs.existsSync(activePaths.metaPath)).toBe(true);
    expect(fs.existsSync(activePaths.partPath)).toBe(true);
    expect(fs.existsSync(stalePaths.metaPath)).toBe(false);
    expect(fs.existsSync(stalePaths.partPath)).toBe(false);
    void staleDoneKey;
  });

  it('3b. getCachedPlainText reuses 8KB+ cached entries for smaller maxBytes reads without thrashing', async () => {
    const { server } = await bootServer();
    const att = server.attachments;
    const payload = 'A'.repeat(20 * 1024);
    await att.saveLibraryFileAsync('main', 'big.txt', Buffer.from(payload).toString('base64'));

    const r16k = await att.readTextAsync('main', 'library/big.txt', 16384);
    expect(r16k.kind).toBe('text');
    expect(r16k.text.length).toBe(16384);
    expect(r16k.truncated).toBe(true);

    const openSpy = vi.spyOn(fs.promises, 'open');
    const r4k = await att.readTextAsync('main', 'library/big.txt', 4096);
    expect(r4k.kind).toBe('text');
    expect(r4k.text.length).toBe(4096);
    expect(r4k.truncated).toBe(true);
    expect(openSpy).not.toHaveBeenCalled();

    // Subsequent 16KB read still hits cache without re-opening disk file
    const r16kAgain = await att.readTextAsync('main', 'library/big.txt', 16384);
    expect(r16kAgain.text.length).toBe(16384);
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('3c. extractDocumentTextAsync offloads >256KiB documents to a bounded worker thread cleanly', async () => {
    const { server } = await bootServer();
    // Build a >256 KiB .docx buffer (with incompressible media payload so ZIP > 256 KiB)
    const paragraphs: string[] = [];
    for (let i = 0; i < 200; i++) {
      paragraphs.push(`<w:p><w:r><w:t>Line ${i}: RokBot Worker Extraction Payload</w:t></w:r></w:p>`);
    }
    const docXml = `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs.join('')}</w:body></w:document>`;
    const largeDocx = buildZipBuffer([
      { name: 'word/document.xml', data: docXml },
      { name: 'word/media/payload.bin', data: crypto.randomBytes(280 * 1024) },
    ]);
    expect(largeDocx.length).toBeGreaterThan(DOC_EXTRACT_WORKER_THRESHOLD_BYTES);

    const syncRes = extractDocumentText(largeDocx, 'large-report.docx');
    const asyncRes = await extractDocumentTextAsync(largeDocx, 'large-report.docx');
    expect(asyncRes).toEqual(syncRes);
    expect(asyncRes?.kind).toBe('text');
    expect(asyncRes?.text).toContain('Line 0: RokBot Worker Extraction Payload');

    // Compiled dist/util/doc-extract.js worker execution matches identically
    const distDocExtract = await import('../dist/util/doc-extract.js');
    const distAsyncRes = await distDocExtract.extractDocumentTextAsync(largeDocx, 'large-report.docx');
    expect(distAsyncRes).toEqual(syncRes);

    // Also verify AttachmentService.readTextAsync extracts >256KiB docx cleanly
    const attDir = path.join(server.db.agentsDir, 'main', 'attachments');
    fs.mkdirSync(attDir, { recursive: true });
    const docxPath = path.join(attDir, 'large-report.docx');
    fs.writeFileSync(docxPath, largeDocx);
    const readRes = await server.attachments.readTextAsync('main', 'attachments/large-report.docx', 8192);
    expect(readRes.kind).toBe('text');
    expect(readRes.text).toContain('Line 0: RokBot Worker Extraction Payload');
    expect(readRes.bytes).toBe(largeDocx.length);
  });

  it('4. OAuth hardens cross-user callback state, invalid token JSON, expires_in, non-demo refresh, and DCR LRU bound', async () => {
    let tokenMode: 'html' | 'bad-exp' | 'ok' = 'html';
    let dcrSeq = 0;
    const mockFetch: FetchLike = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://mcp.dcr.example/mcp') {
        return new Response('Unauthorized', { status: 401 });
      }
      if (url.includes('/.well-known/oauth-protected-resource')) {
        return new Response('', { status: 404 });
      }
      if (url.includes('/.well-known/oauth-authorization-server')) {
        return Response.json({
          authorization_endpoint: 'https://auth.dcr.example/authorize',
          token_endpoint: 'https://auth.dcr.example/token',
          registration_endpoint: 'https://auth.dcr.example/register',
        });
      }
      if (url === 'https://auth.dcr.example/register') {
        dcrSeq += 1;
        return Response.json({ client_id: `dcr-cid-${dcrSeq}`, token_endpoint_auth_method: 'none' });
      }
      if (url === 'https://auth.example.com/token') {
        if (tokenMode === 'html') {
          return new Response('<html><body>Bad Gateway</body></html>', {
            status: 200,
            headers: { 'Content-Type': 'text/html' },
          });
        }
        if (tokenMode === 'bad-exp') {
          return Response.json({ access_token: 'tok-bad-exp', expires_in: -10 });
        }
        return Response.json({ access_token: 'tok-good', refresh_token: 'ref-good', expires_in: 3600 });
      }
      return new Response('not found', { status: 404 });
    };

    const { server, admin, adminToken, member, memberToken } = await bootServer(mockFetch);
    server.connectors.installConnector({
      id: 'shared-oauth',
      name: 'Shared OAuth',
      kind: 'oauth',
      ownerUserId: null,
      sharedWithMembers: true,
    });

    // Cross-user POST /local/oauth/callback rejection preserves owner's pending state
    const startRes = await fetch(`${server.url}/local/oauth/start`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        connectorId: 'shared-oauth',
        authorizeUrl: 'https://auth.example.com/authorize',
        tokenUrl: 'https://auth.example.com/token',
        clientId: 'cid-1',
      }),
    });
    expect(startRes.status).toBe(200);
    const { state } = (await startRes.json()) as { state: string };

    const hijackRes = await fetch(`${server.url}/local/oauth/callback`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ state, code: 'stolen-code' }),
    });
    expect(hijackRes.status).toBe(403);

    // Owner can still complete callback (now test HTML 200 OK response -> clean 400 + error state, not 500)
    tokenMode = 'html';
    const htmlCbRes = await fetch(`${server.url}/local/oauth/callback`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ state, code: 'code-1' }),
    });
    expect(htmlCbRes.status).toBe(400);
    expect(server.oauth.getStateStatus(state, admin.id)?.status).toBe('error');

    // Invalid expires_in <= 0 falls back to +3600_000 (not already-expired)
    tokenMode = 'bad-exp';
    const st2 = server.oauth.startAuthorization({
      userId: admin.id,
      connectorId: 'shared-oauth',
      authorizeUrl: 'https://auth.example.com/authorize',
      tokenUrl: 'https://auth.example.com/token',
      clientId: 'cid-1',
      redirectUri: `${server.url}/oauth/callback`,
    });
    const beforeCb = Date.now();
    const cb2 = await server.oauth.completeCallback({
      state: st2.state,
      code: 'code-2',
      expectedUserId: admin.id,
    });
    const acctRow = server.db.db
      .prepare('SELECT expires_at_ms FROM connector_accounts WHERE id = ?')
      .get(cb2.accountId) as { expires_at_ms: number };
    expect(acctRow.expires_at_ms).toBeGreaterThanOrEqual(beforeCb + 3500_000);

    // Non-demo account missing tokenUrl/clientId rejects on refreshAccountToken
    const nonDemoMissing = server.connectors.addAccount('shared-oauth', {
      label: 'Incomplete Real Account',
      accessToken: 'real-tok',
      refreshToken: 'real-ref',
      ownerUserId: member.id,
    });
    await expect(
      server.oauth.refreshAccountToken({
        userId: member.id,
        connectorId: 'shared-oauth',
        accountId: nonDemoMissing.id,
      }),
    ).rejects.toMatchObject({ status: 400 });

    // Demo account still allows synthetic refresh
    const demoAcct = server.connectors.addAccount('shared-oauth', {
      label: 'Demo Account',
      demo: true,
      refreshToken: 'demo-ref',
      ownerUserId: member.id,
    });
    const demoRefresh = await server.oauth.refreshAccountToken({
      userId: member.id,
      connectorId: 'shared-oauth',
      accountId: demoAcct.id,
    });
    expect(demoRefresh.ok).toBe(true);

    // DCR client cache is bounded to 128 LRU entries
    const oauthDcr = new OAuthPkceManager(server.db, server.connectors, mockFetch, PUBLIC_DNS);
    for (let i = 0; i < 140; i++) {
      const disc = await oauthDcr.discoverAndRegisterMcpOAuth({
        connectorId: `mcp-${i}`,
        endpointUrl: 'https://mcp.dcr.example/mcp',
        redirectUri: `${server.url}/oauth/callback`,
      });
      expect(disc.ok).toBe(true);
    }
    const storedDcr = server.db.getJsonScope<Record<string, unknown>>('connector_dcr_clients', {});
    expect(Object.keys(storedDcr).length).toBe(128);
    expect(storedDcr[`mcp-0::${server.url}/oauth/callback`]).toBeUndefined();
    expect(storedDcr[`mcp-139::${server.url}/oauth/callback`]).toBeDefined();
  });

  it('5a. ws-proxy aborts on destroyed socket after async auth and enforces 10s connect timeout', async () => {
    const { server, adminToken } = await bootServer();
    await fetch(`${server.url}/local/plugins/marketplace/install`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pluginId: 'agy-remote' }),
    });
    await fetch(`${server.url}/local/plugins/agy-remote/config`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ upstreamUrl: 'http://127.0.0.1:59999' }),
    });

    const engine = getPluginEngine(server.db, { bus: server.bus });
    const connectSpy = vi.spyOn(net, 'connect');

    // Socket destroyed during async authenticate -> no net.connect call
    const deadSock = new PassThrough() as unknown as net.Socket;
    (deadSock as unknown as { destroyed: boolean; destroy: () => void }).destroyed = false;
    deadSock.destroy = vi.fn(() => {
      (deadSock as unknown as { destroyed: boolean }).destroyed = true;
      return deadSock;
    });
    const handledDead = await handleAgyRemoteUpgrade(
      { headers: { host: '127.0.0.1', origin: server.url }, url: '/plugins/agy-remote/ws' } as http.IncomingMessage,
      deadSock,
      Buffer.alloc(0),
      new URL(`${server.url}/plugins/agy-remote/ws`),
      {
        db: server.db,
        engine,
        bus: server.bus,
        authenticate: async () => {
          (deadSock as unknown as { destroyed: boolean }).destroyed = true;
          return {
            user: server.db.getUserByUsername('admin')!,
            device: null,
            via: 'bearer',
            hasAdminStepUp: false,
          };
        },
      },
    );
    expect(handledDead).toBe(true);
    expect(connectSpy).not.toHaveBeenCalled();

    // Connect timeout destroys both client and backend sockets cleanly
    vi.useFakeTimers();
    const fakeBackend = new PassThrough() as unknown as net.Socket;
    (fakeBackend as unknown as { destroyed: boolean }).destroyed = false;
    fakeBackend.destroy = vi.fn(() => {
      (fakeBackend as unknown as { destroyed: boolean }).destroyed = true;
      return fakeBackend;
    });
    connectSpy.mockImplementation((() => fakeBackend) as unknown as typeof net.connect);

    const liveSock = new PassThrough() as unknown as net.Socket;
    (liveSock as unknown as { destroyed: boolean }).destroyed = false;
    liveSock.destroy = vi.fn(() => {
      (liveSock as unknown as { destroyed: boolean }).destroyed = true;
      return liveSock;
    });

    const handledTimeout = await handleAgyRemoteUpgrade(
      { headers: { host: '127.0.0.1', origin: server.url }, url: '/plugins/agy-remote/ws' } as http.IncomingMessage,
      liveSock,
      Buffer.alloc(0),
      new URL(`${server.url}/plugins/agy-remote/ws`),
      {
        db: server.db,
        engine,
        bus: server.bus,
        authenticate: () => ({
          user: server.db.getUserByUsername('admin')!,
          device: null,
          via: 'bearer',
          hasAdminStepUp: false,
        }),
      },
    );
    expect(handledTimeout).toBe(true);
    expect(connectSpy).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(10_000);
    expect(fakeBackend.destroy).toHaveBeenCalled();
    expect(liveSock.destroy).toHaveBeenCalled();
  });

  it('5b. http-proxy emits SameSite=None; Secure for HTTPS or loopback cross-origin iframe hints, keeping plain HTTP Lax', async () => {
    const mockUpstream = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => mockUpstream.listen(0, '127.0.0.1', resolve));
    const upPort = (mockUpstream.address() as { port: number }).port;
    cleanups.push(() => new Promise<void>((resolve) => mockUpstream.close(() => resolve())));

    const { server, admin, adminToken } = await bootServer();
    await fetch(`${server.url}/local/plugins/marketplace/install`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pluginId: 'agy-remote' }),
    });
    await fetch(`${server.url}/local/plugins/agy-remote/config`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ upstreamUrl: `http://127.0.0.1:${upPort}` }),
    });

    const invokeProxy = async (headers: Record<string, string>, remoteAddress = '127.0.0.1') => {
      let capturedSetCookies: string[] = [];
      const req = Object.assign(new PassThrough(), {
        method: 'GET',
        url: '/plugins/agy-remote/__agy_health?machine=m1',
        headers,
        socket: { remoteAddress, encrypted: false },
      }) as unknown as http.IncomingMessage;
      req.end();
      const res = Object.assign(new PassThrough(), {
        headersSent: false,
        removeHeader: vi.fn(),
        writeHead(_status: number, hdrs: Record<string, string | string[]>) {
          const sc = hdrs['Set-Cookie'] ?? hdrs['set-cookie'];
          capturedSetCookies = Array.isArray(sc) ? sc : sc ? [sc] : [];
          this.headersSent = true;
          return this;
        },
      }) as unknown as http.ServerResponse;
      await handleAgyRemoteHttp(
        req,
        res,
        new URL('http://127.0.0.1/plugins/agy-remote/__agy_health?machine=m1'),
        { user: admin, device: null, via: 'bearer', hasAdminStepUp: false },
        { db: server.db, engine: getPluginEngine(server.db, { bus: server.bus }), bus: server.bus },
      );
      return capturedSetCookies;
    };

    // HTTPS via trusted loopback proxy -> SameSite=None; Secure
    const httpsCookies = await invokeProxy({
      host: 'host.example.ts.net',
      'x-forwarded-proto': 'https',
    });
    expect(httpsCookies).toHaveLength(2);
    for (const c of httpsCookies) {
      expect(c).toContain('HttpOnly');
      expect(c).toContain('Path=/plugins/agy-remote');
      expect(c).toContain('SameSite=None; Secure');
    }

    // Loopback HTTP with cross-origin iframe hint -> SameSite=None; Secure
    const iframeCookies = await invokeProxy({
      host: '127.0.0.1:18990',
      'sec-fetch-dest': 'iframe',
      'sec-fetch-site': 'cross-site',
    });
    expect(iframeCookies).toHaveLength(2);
    for (const c of iframeCookies) {
      expect(c).toContain('SameSite=None; Secure');
    }

    // Plain loopback HTTP (no iframe hint) -> SameSite=Lax (no Secure)
    const plainLoopbackCookies = await invokeProxy({
      host: '127.0.0.1:18990',
    });
    expect(plainLoopbackCookies).toHaveLength(2);
    for (const c of plainLoopbackCookies) {
      expect(c).toContain('SameSite=Lax');
      expect(c).not.toContain('Secure');
    }
  });

  it('5c. event-bridge bounds convMetaCache, projectsCache, and warnLastAt and prunes stale entries', () => {
    const { server } = bootServerSync();
    const bridge = new AgyRemoteEventBridge(server.db, server.bus, getPluginEngine(server.db, { bus: server.bus }));
    const internal = bridge as unknown as {
      convMetaCache: Map<string, { ts: number }>;
      projectsCache: Map<string, { ts: number; projects: unknown[] }>;
      warnLastAt: Map<string, number>;
      setConvMetaCache: (k: string, e: { ts: number }, now: number) => void;
      setProjectsCache: (k: string, p: unknown[], now: number) => void;
      warnThrottled: (k: string, msg: string) => void;
      pruneCaches: (now: number) => void;
    };

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const now = Date.now();
    for (let i = 0; i < 600; i++) {
      internal.setConvMetaCache(`t::c-${i}`, { ts: now }, now);
    }
    expect(internal.convMetaCache.size).toBeLessThanOrEqual(512);
    expect(internal.convMetaCache.has('t::c-0')).toBe(false);
    expect(internal.convMetaCache.has('t::c-599')).toBe(true);

    for (let i = 0; i < 80; i++) {
      internal.setProjectsCache(`t-${i}`, [], now);
    }
    expect(internal.projectsCache.size).toBeLessThanOrEqual(64);
    expect(internal.projectsCache.has('t-0')).toBe(false);
    expect(internal.projectsCache.has('t-79')).toBe(true);

    for (let i = 0; i < 300; i++) {
      internal.warnThrottled(`warn-${i}`, 'bounded test warning');
    }
    expect(internal.warnLastAt.size).toBeLessThanOrEqual(256);
    expect(internal.warnLastAt.has('warn-0')).toBe(false);
    expect(internal.warnLastAt.has('warn-299')).toBe(true);
    expect(warnSpy).toHaveBeenCalled();

    internal.pruneCaches(now + 20 * 60_000);
    expect(internal.convMetaCache.size).toBe(0);
    expect(internal.projectsCache.size).toBe(0);
    expect(internal.warnLastAt.size).toBe(0);

    function bootServerSync() {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w49-eb-'));
      const srv = createHostServer({ dataDir: dir, port: 0, forceDemoLlm: true });
      cleanups.push(async () => {
        await srv.stop();
        fs.rmSync(dir, { recursive: true, force: true });
      });
      return { server: srv };
    }
  });
});
