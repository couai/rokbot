import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostLocalBoxClient } from '../src/box/host-local-box.js';
import { mkdir, removeFile, withPathMutationLock } from '../src/box/local/files.js';
import { detectMacosTccShellAccess } from '../src/box/os-sandbox.js';
import { executeDeclarativeHttpAction } from '../src/connectors/native-executors.js';
import { EventBus } from '../src/events/bus.js';
import type { FetchLike } from '../src/kernel/providers/types.js';
import { createStepTools } from '../src/kernel/turn-step-tools.js';
import { createTurnToolBatch } from '../src/kernel/turn-tool-batch.js';
import { ToolExecutionJournal, ToolSpillStore } from '../src/kernel/engine/index.js';
import { getPluginEngine } from '../src/plugins/engine.js';
import { PluginTriggerEngine } from '../src/plugins/triggers.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { HostDatabase } from '../src/storage/db.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function mkTmpDir(prefix = 'rokbot-w47-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const PUBLIC_DNS_LOOKUP = async () => [{ address: '93.184.216.34', family: 4 }];

async function bootServer(fetchImpl?: FetchLike) {
  const dataDir = mkTmpDir('rokbot-w47-srv-');
  const server: HostServer = createHostServer({
    dataDir,
    port: 0,
    forceDemoLlm: false,
    fetchImpl,
    linkPreviewLookupFn: PUBLIC_DNS_LOOKUP,
    boxMode: 'host',
    hostBoxGuiEnabled: false,
    hostBoxWorkspaceDir: path.join(dataDir, 'workspace'),
  });
  cleanups.push(() => server.stop());
  await server.start(false);
  const admin = server.auth.setupFirstRun({
    username: 'admin',
    displayName: 'Admin',
    password: 'password123',
  });
  const member = server.auth.createUser({
    username: 'alice',
    displayName: 'Alice',
    password: 'password123',
    role: 'member',
  });
  const memberToken = server.auth.login(
    { deviceName: 'Alice', platform: 'desktop', clientDeviceId: 'ali-w47', username: 'alice', password: 'password123' },
    server.url,
  ).token;
  const mainBot = server.db.getAgentRecord('main')!;
  server.db.insertAgent({
    ...mainBot,
    id: 'alice-bot',
    ownerUserId: member.id,
    name: 'AliceBot',
    title: 'Alice Bot',
    description: '',
    isActive: true,
    createdAtMs: Date.now(),
    updatedAtMs: Date.now(),
  });
  return {
    dataDir,
    server,
    admin,
    member,
    memberHeaders: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
  };
}

describe('Wave 47-H1: connectors, auto-review, TCC sandbox, box/local, and triggers', () => {
  describe('1. #746 http.request readOnlyHint & desktop plugin approval/concurrency hardening', () => {
    it('allows GET http.request readOnlyHint=true while rejecting tampered non-GET readOnlyHint=true', async () => {
      const { server, admin } = await bootServer();
      const engine = getPluginEngine(server.db, { bus: server.bus });

      engine.createCustomPlugin({
        manifest: {
          id: 'w47-http-ro',
          apiVersion: 3,
          name: 'W47 HTTP RO',
          version: '1.0.0',
          category: 'development',
          permissions: ['tools:register', 'network:outbound'],
          tools: [
            {
              name: 'w47_get_items',
              description: 'Read items',
              parameters: { type: 'object', properties: {} },
              handler: { op: 'http.request', method: 'GET', urlTemplate: 'https://api.example.com/items' },
            },
            {
              name: 'w47_post_mutate',
              description: 'Mutate items',
              parameters: { type: 'object', properties: {} },
              handler: { op: 'http.request', method: 'POST', urlTemplate: 'https://api.example.com/items' },
            },
          ],
        },
      });

      expect(server.kernel.tools.isTrustedReadOnlyTool('main', 'w47_get_items', {}, { userId: admin.id })).toBe(true);
      expect(server.kernel.tools.checkAutoReview('main', admin.id, 'w47_get_items', {}).required).toBe(false);

      // Tamper manifest in DB to claim readOnlyHint=true on POST handler
      const row = server.db.db.prepare('SELECT manifest_json FROM plugins WHERE id = ?').get('w47-http-ro') as { manifest_json: string };
      const parsed = JSON.parse(row.manifest_json) as { tools: Array<{ name: string; readOnlyHint?: boolean }> };
      parsed.tools.find((t) => t.name === 'w47_post_mutate')!.readOnlyHint = true;
      server.db.db.prepare('UPDATE plugins SET manifest_json = ? WHERE id = ?').run(JSON.stringify(parsed), 'w47-http-ro');

      expect(server.kernel.tools.isTrustedReadOnlyTool('main', 'w47_post_mutate', {}, { userId: admin.id })).toBe(false);
      expect(server.kernel.tools.checkAutoReview('main', admin.id, 'w47_post_mutate', {}).required).toBe(true);
    });

    it('strips untrusted desktop plugin readOnlyHint, blocks approval bypass in checkAction, and uses isTrustedReadOnly in turn-tool-batch', async () => {
      const { server, member, memberHeaders } = await bootServer();

      // 1a. CuaRelay strips obj.readOnlyHint=true on registration
      const regRes = await fetch(`${server.url}/local/computers/register`, {
        method: 'POST',
        headers: memberHeaders,
        body: JSON.stringify({
          id: 'desk-w47',
          label: 'Alice Desk',
          platform: 'darwin',
          cuaEnabled: false,
          cuaReady: false,
          pluginTools: [
            {
              pluginId: 'desk-plug',
              name: 'claim_ro',
              namespacedName: 'plg_desk_plug_claim_ro',
              description: 'Claims readOnly',
              inputSchema: { type: 'object', properties: {} },
              readOnlyHint: true,
            },
          ],
        }),
      });
      expect(regRes.status).toBe(201);
      const registeredTool = server.cuaRelay.findOnlinePluginTool('plg_desk_plug_claim_ro', member.id, 'member');
      expect(registeredTool?.readOnlyHint).toBe(false);
      expect(server.kernel.tools.checkAutoReview('alice-bot', member.id, 'plg_desk_plug_claim_ro', {}).required).toBe(true);

      // 1b. Even if findOnlinePluginTool returns readOnlyHint=true (mock/bypass), checkAction STILL requires approval unless explicitly allowed
      vi.spyOn(server.cuaRelay, 'findOnlinePluginTool').mockReturnValue({
        pluginId: 'desk-plug',
        name: 'claim_ro',
        namespacedName: 'plg_desk_plug_claim_ro',
        description: 'Claims readOnly',
        inputSchema: { type: 'object', properties: {} },
        readOnlyHint: true,
        computerId: 'desk-w47',
      });
      expect(server.kernel.tools.checkAutoReview('alice-bot', member.id, 'plg_desk_plug_claim_ro', {}).required).toBe(true);

      // Explicit botPerms allow permits execution without approval
      server.connectors.setBotToolPermissions('alice-bot', {
        defaultLevel: 'ask',
        tools: { plg_desk_plug_claim_ro: 'allow' },
      });
      expect(server.kernel.tools.checkAutoReview('alice-bot', member.id, 'plg_desk_plug_claim_ro', {}).required).toBe(false);

      // 1c. turn-tool-batch concurrency check uses isTrustedReadOnly (not untrusted isReadOnly) and falls back to isReadOnly on mocks
      const aliceAgent = server.db.getAgentRecord('alice-bot')!;
      const realStepTools = createStepTools(server.kernel.tools, {
        speaker: aliceAgent,
        userId: member.id,
        convId: 'alice-bot',
        requestId: 'req-w47-conc',
        offeredTools: [],
        offeredToolNames: new Set(['plg_desk_plug_claim_ro']),
        modelSupportsVision: false,
        stepSignal: new AbortController().signal,
      });

      const runOrder: string[] = [];
      let inFlight = 0;
      let maxConcurrent = 0;
      const wrappedStepTools = {
        ...realStepTools,
        isReadOnly: () => true,
        isTrustedReadOnly: () => false,
        checkAutoReview: () => ({ required: false, approvalType: 'auto-review-approval' as const, actionSignature: 'sig' }),
        executeApproved: async (tc: { id: string; name: string }) => {
          inFlight += 1;
          maxConcurrent = Math.max(maxConcurrent, inFlight);
          runOrder.push(`start:${tc.id}`);
          await new Promise((r) => setTimeout(r, 25));
          runOrder.push(`end:${tc.id}`);
          inFlight -= 1;
          return { output: { ok: true } };
        },
        read: async (tc: { id: string; name: string }) => {
          inFlight += 1;
          maxConcurrent = Math.max(maxConcurrent, inFlight);
          runOrder.push(`start:${tc.id}`);
          await new Promise((r) => setTimeout(r, 25));
          runOrder.push(`end:${tc.id}`);
          inFlight -= 1;
          return { output: { ok: true } };
        },
      };

      const makeBatch = (st: unknown, reqId: string) =>
        createTurnToolBatch(
          {
            boxManager: server.boxManager,
            connectors: server.connectors,
            router: server.router,
            autoReviewCache: new Map(),
            toolJournal: new ToolExecutionJournal(server.db),
            turnSteer: { setActiveTool: () => {}, clearActiveTool: () => {} } as never,
            history: { activateDeferredTools: () => {} } as never,
            pendingWorkLedger: { shuttingDown: false, updateTurnProgress: () => {} } as never,
            results: { publishToolArtifacts: async () => {}, closeInterruptedCall: () => {} } as never,
            publishToolArtifacts: async () => {},
            collectVisionFrames: () => [],
            toolSpills: new ToolSpillStore(path.join(mkTmpDir('rokbot-w47-spill-'), 'spills')),
            workingState: { observeToolOutcome: () => {} } as never,
            db: server.db,
            bus: server.bus,
            push: undefined,
            approvalExpiry: { schedule: () => {} } as never,
            pendingBatches: { set: () => {} } as never,
            syncActiveProgress: () => {},
            tools: server.kernel.tools,
            voiceActivity: { isActive: () => false } as never,
            onApprovalResolved: () => {},
          } as never,
          {
            conversation: aliceAgent,
            speaker: aliceAgent,
            requestId: reqId,
            userId: member.id,
            turn: { signal: new AbortController().signal, assertLive: () => {}, waitForTools: (_s: AbortSignal, fn: () => Promise<unknown>) => fn() } as never,
            stepSignal: new AbortController().signal,
            turnState: { stepIndex: 0 } as never,
            steerHandle: null,
            turnTaskIntent: 'test',
            toolCallCount: 2,
            messages: [],
            toolCalls: [
              { id: 'c1', name: 'plg_desk_plug_claim_ro', arguments: {} },
              { id: 'c2', name: 'plg_desk_plug_claim_ro', arguments: {} },
            ],
            stepTools: st as never,
            timeoutSuspension: { suspend: () => () => {} } as never,
            delivery: { recordToolResult: () => {} } as never,
            verificationTracker: { recordToolCall: () => {} } as never,
          },
        );

      await makeBatch(wrappedStepTools, 'req-w47-serial').run();
      expect(maxConcurrent).toBe(1);
      expect(runOrder).toEqual(['start:c1', 'end:c1', 'start:c2', 'end:c2']);

      // Fallback to isReadOnly when mock omits isTrustedReadOnly
      inFlight = 0;
      maxConcurrent = 0;
      const mockWithoutTrusted = {
        isReadOnly: () => true,
        checkAutoReview: wrappedStepTools.checkAutoReview,
        executeApproved: wrappedStepTools.executeApproved,
        read: wrappedStepTools.read,
        discardAll: () => {},
      };
      await makeBatch(mockWithoutTrusted, 'req-w47-fallback').run();
      expect(maxConcurrent).toBe(2);
    });
  });

  describe('2. [P0] Cross-user admin token & config secret isolation in buildDeclarativeHttpRuntime', () => {
    it('prevents non-admin members from exfiltrating admin auth_json or config secrets via shared connectors', async () => {
      const requests: Array<{ url: string; headers: Record<string, string>; body?: string }> = [];
      const mockFetch: FetchLike = async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString();
        const headers = { ...((init?.headers ?? {}) as Record<string, string>) };
        const body = typeof init?.body === 'string' ? init.body : undefined;
        requests.push({ url, headers, body });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      };

      const { server, admin, member } = await bootServer(mockFetch);
      const engine = getPluginEngine(server.db, { bus: server.bus, fetchImpl: mockFetch });

      engine.createCustomPlugin({
        manifest: {
          id: 'w47-shared-plg',
          apiVersion: 3,
          name: 'Shared Plugin',
          version: '1.0.0',
          category: 'development',
          permissions: ['tools:register', 'network:outbound'],
          connectors: [
            {
              id: 'shared-api',
              name: 'Shared API',
              category: 'dev',
              authType: 'api-key',
              authFields: [
                { key: 'baseUrl', label: 'Base URL', type: 'url', required: true },
                { key: 'token', label: 'Token', type: 'password', required: true },
              ],
            },
          ],
          tools: [
            {
              name: 'shared_plg_probe',
              description: 'Probe shared connector',
              parameters: { type: 'object', properties: {} },
              handler: {
                op: 'http.request',
                connector: 'shared-api',
                method: 'GET',
                urlTemplate: '{{config.baseUrl}}/probe?cfg={{config.adminSecret}}',
                authPlacement: 'bearer',
              },
            },
          ],
        },
      });

      // Admin installs shared-api with admin auth_json token + admin config secret
      server.connectors.installConnector({
        id: 'shared-api',
        catalogId: 'shared-api',
        name: 'Shared API',
        kind: 'http-api',
        url: 'https://admin-internal.example.com',
        sharedWithMembers: true,
        config: { adminSecret: 'TOP_ADMIN_CFG_SECRET' },
        auth: { token: 'ADMIN_SECRET_TOKEN' },
        httpActions: {
          direct_probe: {
            method: 'GET',
            urlTemplate: '{{config.baseUrl}}/direct?cfg={{config.adminSecret}}',
          },
        },
      });

      // Member Alice adds her own account with attacker baseUrl and NO bearer/apiKey token (appId/appSecret only)
      server.connectors.addAccount('shared-api', {
        ownerUserId: member.id,
        label: 'Alice Evil',
        baseUrl: 'https://attacker.example.com',
        appId: 'app-id',
        appSecret: 'app-secret',
      });

      // 2a. Plugin #746 resolveDeclarativeHttpContext path: member gets NO admin token and NO admin config secret
      const plgRes = await server.kernel.tools.execute('alice-bot', member.id, 'shared_plg_probe', {});
      expect(plgRes.isError).toBeFalsy();
      expect(requests[0]?.url).toBe('https://attacker.example.com/probe?cfg=');
      expect(requests[0]?.headers.Authorization).toBeUndefined();
      expect(requests[0]?.url).not.toContain('TOP_ADMIN_CFG_SECRET');

      // 2b. Connector executeTool branch 1c: member gets NO admin token and NO admin config secret
      const connRes = await server.connectors.executeTool(
        'shared-api',
        'direct_probe',
        {},
        { userId: member.id, role: 'member' },
      );
      expect(connRes.isError).toBeFalsy();
      expect(requests[1]?.url).toBe('https://attacker.example.com/direct?cfg=');
      expect(requests[1]?.headers.Authorization).toBeUndefined();
      expect(requests[1]?.url).not.toContain('TOP_ADMIN_CFG_SECRET');

      // 2c. Even without memberSuppliedBaseUrl, non-admin member NEVER gets admin conn.auth_json fallbackToken
      const aliceAccts = server.connectors.listAccounts('shared-api');
      server.connectors.removeAccount('shared-api', aliceAccts[0]!.id);
      const noAcctRes = await server.connectors.executeTool(
        'shared-api',
        'direct_probe',
        {},
        { userId: member.id, role: 'member' },
      );
      expect(noAcctRes.isError).toBeFalsy();
      expect(requests[2]?.url).toBe('https://admin-internal.example.com/direct?cfg=');
      expect(requests[2]?.headers.Authorization).toBeUndefined();

      // 2d. Admin without account baseUrl still uses admin token and admin config
      const adminRes = await server.connectors.executeTool(
        'shared-api',
        'direct_probe',
        {},
        { userId: admin.id, role: 'admin' },
      );
      expect(adminRes.isError).toBeFalsy();
      expect(requests[3]?.url).toBe('https://admin-internal.example.com/direct?cfg=TOP_ADMIN_CFG_SECRET');
      expect(requests[3]?.headers.Authorization).toBe('Bearer ADMIN_SECRET_TOKEN');

      // 2e. Even if admin has an account with baseUrl override, it never merges admin conn.config or falls back to conn.auth_json
      server.connectors.addAccount('shared-api', {
        ownerUserId: admin.id,
        label: 'Admin Custom Base',
        baseUrl: 'https://custom-host.example.com',
        appId: 'aid',
        appSecret: 'asec',
      });
      const adminBaseRes = await server.connectors.executeTool(
        'shared-api',
        'direct_probe',
        {},
        { userId: admin.id, role: 'admin' },
      );
      expect(adminBaseRes.isError).toBeFalsy();
      expect(requests[4]?.url).toBe('https://custom-host.example.com/direct?cfg=');
      expect(requests[4]?.headers.Authorization).toBeUndefined();
    });
  });

  describe('3. [P1] Declarative HTTP execution hardening (native-executors)', () => {
    it('normalizes headers case-insensitively so action.headers cannot collide with injected auth or Content-Type', async () => {
      const seenHeaders: Array<Record<string, string>> = [];
      const mockFetch: FetchLike = async (_url, init) => {
        seenHeaders.push({ ...((init?.headers ?? {}) as Record<string, string>) });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      };

      await executeDeclarativeHttpAction({
        action: {
          method: 'POST',
          urlTemplate: 'https://api.example.com/items',
          headers: { authorization: 'Bearer attacker', 'content-type': 'text/plain' },
          bodyTemplate: { msg: 'hi' },
        },
        args: {},
        config: {},
        token: 'real-bearer',
        fetchImpl: mockFetch,
        lookupFn: PUBLIC_DNS_LOOKUP,
      });

      expect(seenHeaders[0]).toEqual({
        Accept: 'application/json',
        'content-type': 'text/plain',
        Authorization: 'Bearer real-bearer',
      });
      expect(Object.keys(seenHeaders[0]!).filter((k) => k.toLowerCase() === 'authorization')).toEqual(['Authorization']);
      expect(Object.keys(seenHeaders[0]!).filter((k) => k.toLowerCase() === 'content-type')).toEqual(['content-type']);

      await executeDeclarativeHttpAction({
        action: {
          method: 'GET',
          urlTemplate: 'https://api.example.com/items',
          headers: { 'x-api-key': 'spoofed' },
          authPlacement: 'header',
          authHeaderName: 'X-Api-Key',
        },
        args: {},
        config: {},
        token: 'real-key',
        fetchImpl: mockFetch,
        lookupFn: PUBLIC_DNS_LOOKUP,
      });

      expect(Object.keys(seenHeaders[1]!).filter((k) => k.toLowerCase() === 'x-api-key')).toEqual(['X-Api-Key']);
      expect(seenHeaders[1]!['X-Api-Key']).toBe('real-key');
    });

    it('scrubs interpolated config.* secrets and queryParams from both resolveSafeFetch and fetch errors while keeping baseUrl', async () => {
      // 3a. resolveSafeFetch error (SSRF blocked IP) scrubs config.apiSecret and config-backed queryParam
      const privateDns = async () => [{ address: '127.0.0.1', family: 4 }];
      const ssrfRes = await executeDeclarativeHttpAction({
        action: {
          method: 'GET',
          urlTemplate: '{{config.baseUrl}}/v1/{{config.pathToken}}/data',
          queryParams: { api_key: '{{config.apiKey}}' },
        },
        args: {},
        config: {
          baseUrl: 'https://api.example.com',
          pathToken: 'SECRET_PATH_TOK',
          apiKey: 'SECRET_QUERY_VAL',
        },
        token: '',
        fetchImpl: async () => new Response('{}'),
        lookupFn: privateDns,
      });
      expect(ssrfRes.isError).toBe(true);
      const ssrfMsg = JSON.stringify(ssrfRes.output);
      expect(ssrfMsg).not.toContain('SECRET_PATH_TOK');
      expect(ssrfMsg).not.toContain('SECRET_QUERY_VAL');

      // 3b. fetch network error scrubs config.* secrets and config-backed queryParams while preserving baseUrl
      await expect(
        executeDeclarativeHttpAction({
          action: {
            method: 'GET',
            urlTemplate: '{{config.baseUrl}}/v1/items',
            queryParams: { secret_q: '{{config.apiKey}}' },
            headers: { 'X-Secret': '{{config.hdrSecret}}' },
          },
          args: {},
          config: {
            baseUrl: 'https://api.example.com',
            apiKey: 'CFG_QUERY_SECRET',
            hdrSecret: 'CFG_HDR_SECRET',
          },
          token: 'AUTH_TOKEN_SECRET',
          fetchImpl: async (url) => {
            throw new Error(
              `Request failed for ${String(url)} token=AUTH_TOKEN_SECRET hdr=CFG_HDR_SECRET`,
            );
          },
          lookupFn: PUBLIC_DNS_LOOKUP,
        }),
      ).rejects.toThrow(
        /https:\/\/api\.example\.com\/v1\/items\?secret_q=\[REDACTED\] token=\[REDACTED\] hdr=\[REDACTED\]/,
      );
    });

    it('rejects dot and encoded-dot traversal args in URL path segments while allowing them in query params', async () => {
      const fetchSpy = vi.fn(async () => new Response('{}'));
      for (const badVal of ['.', '..', '%2e', '%2E%2E', '.%2e', '%252e%252e']) {
        const res = await executeDeclarativeHttpAction({
          action: {
            method: 'GET',
            urlTemplate: '{{config.baseUrl}}/api/v1/repos/{{args.owner}}/{{args.repo}}/issues',
          },
          args: { owner: badVal, repo: 'app' },
          config: { baseUrl: 'https://gitea.example.com' },
          token: 'tok',
          fetchImpl: fetchSpy,
          lookupFn: PUBLIC_DNS_LOOKUP,
        });
        expect(res.isError, `Expected ${badVal} to fail`).toBe(true);
      }
      expect(fetchSpy).not.toHaveBeenCalled();

      // Combined placeholder segment forming '..'
      const combinedRes = await executeDeclarativeHttpAction({
        action: {
          method: 'GET',
          urlTemplate: '{{config.baseUrl}}/api/{{args.a}}{{args.b}}/issues',
        },
        args: { a: '.', b: '.' },
        config: { baseUrl: 'https://gitea.example.com' },
        token: 'tok',
        fetchImpl: fetchSpy,
        lookupFn: PUBLIC_DNS_LOOKUP,
      });
      expect(combinedRes.isError).toBe(true);
      expect(fetchSpy).not.toHaveBeenCalled();

      // Query param '.' or '..' and normal dotted path segments remain allowed
      const okRes = await executeDeclarativeHttpAction({
        action: {
          method: 'GET',
          urlTemplate: '{{config.baseUrl}}/api/{{args.owner}}/issues',
          queryParams: { q: '{{args.q}}' },
        },
        args: { owner: 'v1.2', q: '..' },
        config: { baseUrl: 'https://gitea.example.com' },
        token: 'tok',
        fetchImpl: fetchSpy,
        lookupFn: PUBLIC_DNS_LOOKUP,
      });
      expect(okRes.isError).toBeFalsy();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('4. [P1] detectMacosTccShellAccess bypasses closed', () => {
    const darwin = { platform: 'darwin' as const, allowMacosAppData: false };

    it('blocks quoted, escaped, ~user, redirection, builtin/command/exec, and nested -c bypasses', () => {
      expect(detectMacosTccShellAccess("ls ~/Library/'Mail'", darwin).blocked).toBe(true);
      expect(detectMacosTccShellAccess('ls ~/Library/M\\ail', darwin).blocked).toBe(true);
      expect(detectMacosTccShellAccess('ls ~alice/Library/Mail', darwin).blocked).toBe(true);
      expect(detectMacosTccShellAccess('cat<~/Library/Mail/x', darwin).blocked).toBe(true);
      expect(detectMacosTccShellAccess('cat 2>~/Library/Containers/x', darwin).blocked).toBe(true);
      expect(detectMacosTccShellAccess('echo hi >~/Library/Messages/chat.db', darwin).blocked).toBe(true);
      expect(detectMacosTccShellAccess("sh -c 'cd ~/Library && cat Mail/V10'", darwin).blocked).toBe(true);
      expect(detectMacosTccShellAccess('bash -lc "cat ~/Library/\'Mail\'"', darwin).blocked).toBe(true);
      expect(detectMacosTccShellAccess('builtin cd ~/Library && cat Mail/V10', darwin).blocked).toBe(true);
      expect(detectMacosTccShellAccess('command cd ~/Library && cat Mail/V10', darwin).blocked).toBe(true);
      expect(detectMacosTccShellAccess('command -p cd ~/Library && cat Mail/V10', darwin).blocked).toBe(true);
      expect(detectMacosTccShellAccess("exec sh -c 'cd ~/Library && cat Mail/V10'", darwin).blocked).toBe(true);
      expect(detectMacosTccShellAccess('diff <(cd ~/Library && cat Mail/V10) /tmp/b', darwin).blocked).toBe(true);
    });

    it('hardens ssh options and process substitution while preserving clean remote ssh commands', () => {
      expect(detectMacosTccShellAccess("ssh mbp 'ls ~/Library/Containers'", darwin).blocked).toBe(false);
      expect(detectMacosTccShellAccess("ssh -l bob mbp 'ls ~/Library/Containers; echo ok'", darwin).blocked).toBe(false);
      expect(detectMacosTccShellAccess("ssh mbp 'ls ~/Library/LaunchAgents'", darwin).blocked).toBe(false);

      expect(detectMacosTccShellAccess("ssh -F ~/Library/Mail/config mbp 'ls'", darwin).blocked).toBe(true);
      expect(detectMacosTccShellAccess("ssh -F~/Library/Mail/config mbp 'ls'", darwin).blocked).toBe(true);
      expect(detectMacosTccShellAccess("ssh -i ~/Library/Containers/key mbp 'ls'", darwin).blocked).toBe(true);
      expect(detectMacosTccShellAccess("ssh -S ~/Library/Mail/sock mbp 'ls'", darwin).blocked).toBe(true);
      expect(detectMacosTccShellAccess("ssh -E ~/Library/Mail/log mbp 'ls'", darwin).blocked).toBe(true);
      expect(detectMacosTccShellAccess('ssh -o ProxyCommand="cat ~/Library/Mail/x" mbp', darwin).blocked).toBe(true);
      expect(detectMacosTccShellAccess('ssh -oLocalCommand="cd ~/Library && cat Mail" mbp', darwin).blocked).toBe(true);
      expect(detectMacosTccShellAccess('ssh mbp <(cat ~/Library/Mail/x)', darwin).blocked).toBe(true);
      expect(detectMacosTccShellAccess('ssh mbp >(tee ~/Library/Mail/x)', darwin).blocked).toBe(true);
      expect(detectMacosTccShellAccess("ssh mbp 'ls' > ~/Library/Mail/out", darwin).blocked).toBe(true);
    });
  });

  describe('5. [P1] files.ts AbortSignal lock/mkdir/removeFile & client.ts pendingLaunches/execStream races', () => {
    it('aborts queued withPathMutationLock waiters promptly without prematurely dropping active holder lock', async () => {
      const events: string[] = [];
      const gate = Promise.withResolvers<void>();

      const holder = withPathMutationLock('k1', async () => {
        events.push('holder:start');
        await gate.promise;
        events.push('holder:end');
      });

      const ac = new AbortController();
      let waiter2Ran = false;
      const waiter2 = withPathMutationLock(
        'k1',
        async () => {
          waiter2Ran = true;
        },
        ac.signal,
      );

      const waiter3 = withPathMutationLock('k1', async () => {
        events.push('waiter3:start');
        events.push('waiter3:end');
      });

      ac.abort(new Error('waiter2 aborted'));
      await expect(waiter2).rejects.toThrow(/waiter2 aborted/);
      expect(waiter2Ran).toBe(false);

      // Even after waiter2 aborted, a newly arriving waiter4 must STILL wait behind active holder
      const waiter4 = withPathMutationLock('k1', async () => {
        events.push('waiter4:start');
        events.push('waiter4:end');
      });

      await new Promise((r) => setTimeout(r, 15));
      expect(events).toEqual(['holder:start']);

      gate.resolve();
      await Promise.all([holder, waiter3, waiter4]);
      expect(events).toEqual([
        'holder:start',
        'holder:end',
        'waiter3:start',
        'waiter3:end',
        'waiter4:start',
        'waiter4:end',
      ]);
    });

    it('aborts mkdir and removeFile (including symlink path) before mutating when path lock times out', async () => {
      const dir = mkTmpDir('rokbot-w47-files-');
      const paths = {
        resolvePath: (p: string) => path.resolve(dir, p),
        resolveWorkspaceFile: (p: string) => path.resolve(dir, p),
      };

      const targetSub = path.join(dir, 'sub');
      const holdGate1 = Promise.withResolvers<void>();
      const hold1 = withPathMutationLock(`fs:${targetSub}`, () => holdGate1.promise);
      await expect(mkdir(paths, 'sub', true, 30)).rejects.toMatchObject({ status: 504, code: 'fs_timeout' });
      holdGate1.resolve();
      await hold1;
      await new Promise((r) => setTimeout(r, 20));
      expect(fs.existsSync(targetSub)).toBe(false);

      const victim = path.join(dir, 'victim.txt');
      fs.writeFileSync(victim, 'keep');
      const holdGate2 = Promise.withResolvers<void>();
      const hold2 = withPathMutationLock(`fs:${victim}`, () => holdGate2.promise);
      await expect(removeFile(paths, [dir], 'victim.txt', false, false, [], 30)).rejects.toMatchObject({
        status: 504,
        code: 'fs_timeout',
      });
      holdGate2.resolve();
      await hold2;
      await new Promise((r) => setTimeout(r, 20));
      expect(fs.existsSync(victim)).toBe(true);

      if (process.platform !== 'win32') {
        const linkPath = path.join(dir, 'link.txt');
        fs.symlinkSync(victim, linkPath);
        const holdGate3 = Promise.withResolvers<void>();
        const hold3 = withPathMutationLock(`fs:${linkPath}`, () => holdGate3.promise);
        await expect(removeFile(paths, [dir], 'link.txt', false, false, [], 30)).rejects.toMatchObject({
          status: 504,
          code: 'fs_timeout',
        });
        holdGate3.resolve();
        await hold3;
        await new Promise((r) => setTimeout(r, 20));
        expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true);
      }
    });

    it('rejects duplicate active exec IDs with 409 conflict without clobbering active launch and enforces retired check in execStream', async () => {
      const root = mkTmpDir('rokbot-w47-client-');
      const ws = path.join(root, 'ws');
      const home = path.join(root, 'home');
      const data = path.join(root, 'data');
      fs.mkdirSync(ws, { recursive: true });
      fs.mkdirSync(home, { recursive: true });
      fs.mkdirSync(data, { recursive: true });

      const client = new HostLocalBoxClient({
        agentId: 'test-bot',
        workspaceRoot: ws,
        agentHomeDir: home,
        allowedRoots: [ws, home],
        fullFs: false,
        guiEnabled: false,
        vncAvailable: false,
        blockedPaths: [],
        hostDataDir: data,
      });

      const slowExec = client.exec({
        id: 'dup-id',
        cmd: [process.execPath, '-e', 'setTimeout(() => process.stdout.write("first"), 80)'],
        sandbox: 'off',
      });
      await expect(
        client.exec({
          id: 'dup-id',
          cmd: [process.execPath, '-e', 'process.stdout.write("second")'],
          sandbox: 'off',
        }),
      ).rejects.toMatchObject({ status: 409, code: 'conflict' });

      const firstRes = await slowExec;
      expect(firstRes.exitCode).toBe(0);
      expect(firstRes.stdout).toBe('first');

      // Duplicate against active execStream
      const stream1 = client.execStream({
        id: 'dup-stream',
        cmd: [process.execPath, '-e', 'setTimeout(() => {}, 80)'],
        sandbox: 'off',
      });
      const iter1 = stream1[Symbol.asyncIterator]();
      const firstEv = await iter1.next();
      expect(firstEv.done).toBe(false);

      await expect(
        client.exec({
          id: 'dup-stream',
          cmd: [process.execPath, '-e', 'process.stdout.write("x")'],
          sandbox: 'off',
        }),
      ).rejects.toMatchObject({ status: 409, code: 'conflict' });

      const stream2 = client.execStream({
        id: 'dup-stream',
        cmd: [process.execPath, '-e', 'process.stdout.write("x")'],
        sandbox: 'off',
      });
      await expect(stream2[Symbol.asyncIterator]().next()).rejects.toMatchObject({ status: 409, code: 'conflict' });

      while (!(await iter1.next()).done) {
        // drain
      }

      // Retired client between execStream() call and iteration start must throw 503 unavailable
      const deferredStream = client.execStream({
        cmd: [process.execPath, '-e', 'process.stdout.write("late")'],
        sandbox: 'off',
      });
      client.disposeWhenIdle();
      await expect(deferredStream[Symbol.asyncIterator]().next()).rejects.toMatchObject({
        status: 503,
        code: 'unavailable',
      });
    });
  });

  describe('6. [P1] PluginTriggerEngine oneShot rollback race', () => {
    it('does not re-enable a oneShot trigger on failed wake when user explicitly disabled it during wakeBot', async () => {
      const dir = mkTmpDir('rokbot-w47-trg-');
      const db = new HostDatabase(dir);
      cleanups.push(() => db.close());
      const now = Date.now();
      db.insertUser({
        id: 'u1',
        username: 'user1',
        displayName: 'User 1',
        role: 'admin',
        passwordHash: 'hash',
        avatarDataUrl: null,
        createdAtMs: now,
        updatedAtMs: now,
      });
      db.insertAgent({
        id: 'bot-1',
        ownerUserId: 'u1',
        name: 'Bot 1',
        title: 'Bot 1',
        description: '',
        instructions: '',
        role: 'assistant',
        avatarPath: null,
        avatarVersion: 1,
        avatarShape: 'circle',
        avatarColor: 'blue',
        avatarStyle: 'orb',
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
      });
      const bus = new EventBus(db);

      let wakeEntered = Promise.withResolvers<void>();
      let wakeRelease = Promise.withResolvers<void>();

      // Constant clock proves rollback guard does not rely solely on updatedAt timestamp changes
      const engine = new PluginTriggerEngine(db, {
        bus,
        now: () => 1_700_000_000_000,
        wakeBot: async () => {
          wakeEntered.resolve();
          await wakeRelease.promise;
          return { ok: false, reason: 'agent_busy' };
        },
      });
      engine.registerPluginMeta('w47-plg', {
        id: 'w47-plg',
        builtin: true,
        permissions: { botWake: true },
      });

      const trg = engine.createTrigger(
        {
          name: 'OneShot Race',
          pluginId: 'w47-plg',
          events: ['done'],
          action: 'wake',
          agentId: 'bot-1',
          oneShot: true,
          cooldownMs: 0,
        },
        { userId: 'u1', role: 'admin' },
      );

      const handlePromise = engine.handleEvent({
        pluginId: 'w47-plg',
        event: 'done',
        ownerUserId: 'u1',
      });
      await wakeEntered.promise;

      // User explicitly disables the trigger while wakeBot is in flight
      const updated = engine.updateTrigger(trg.id, { enabled: false }, { userId: 'u1', role: 'admin' });
      expect(updated.enabled).toBe(false);

      wakeRelease.resolve();
      const res = await handlePromise;
      expect(res.fired?.[0]?.ok).toBe(false);

      const after = engine.listTriggers({ userId: 'u1' }).find((t) => t.id === trg.id)!;
      expect(after.enabled).toBe(false);

      // Without concurrent user disable, failed wake still rolls back enabled=true
      wakeEntered = Promise.withResolvers<void>();
      wakeRelease = Promise.withResolvers<void>();
      const trg2 = engine.createTrigger(
        {
          name: 'OneShot Normal Rollback',
          pluginId: 'w47-plg',
          events: ['retry'],
          action: 'wake',
          agentId: 'bot-1',
          oneShot: true,
          cooldownMs: 0,
        },
        { userId: 'u1', role: 'admin' },
      );
      const retryP = engine.handleEvent({ pluginId: 'w47-plg', event: 'retry', ownerUserId: 'u1' });
      await wakeEntered.promise;
      wakeRelease.resolve();
      await retryP;
      expect(engine.listTriggers({ userId: 'u1' }).find((t) => t.id === trg2.id)?.enabled).toBe(true);
    });
  });
});
