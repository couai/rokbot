import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostHttpClient } from '@rokbot/protocol';
import { BoxdError, HostLocalBoxClient, assertNotProtectedHostPath } from '../src/box/host-local-box.js';
import * as autoReview from '../src/kernel/auto-review.js';
import { execBoxCuaTool, hasForbiddenHiddenSegment } from '../src/kernel/tools/exec-box-cua.js';
import type { ToolRunnerAccess } from '../src/kernel/tools/types.js';
import { getPluginEngine } from '../src/plugins/engine.js';
import { handleCodingWorkbenchHttp } from '../src/plugins/coding-workbench-remote.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { clearFederationReplayCache, signFederationPayload } from '../src/server/federation.js';

describe('Wave 55-H: secret/credential path guards, auto-review abort signal, federation replay protection, workbench upstream timeout', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    clearFederationReplayCache();
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  async function bootServer(opts?: { boxMode?: 'host' | 'none'; mockOpenAiUrl?: string }) {
    const dir = makeTempDir('rokbot-w55-');
    const wsDir = path.join(dir, 'workspace');
    fs.mkdirSync(wsDir, { recursive: true });
    const server: HostServer = createHostServer({
      dataDir: dir,
      port: 0,
      forceDemoLlm: !opts?.mockOpenAiUrl,
      boxMode: opts?.boxMode ?? 'host',
      hostBoxWorkspaceDir: wsDir,
      hostBoxGuiEnabled: false,
    });
    cleanups.push(() => server.stop().catch(() => undefined));
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    const { token } = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'Test' });
    if (opts?.mockOpenAiUrl) {
      server.db.saveModelConfig(
        {
          version: 1,
          providers: [
            { id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: opts.mockOpenAiUrl, apiKey: 'sk-mock-1234' },
          ],
          profiles: [
            {
              id: 'prof-mock',
              name: 'MockM',
              providerId: 'p-mock',
              model: 'mock-model',
              contextWindowTokens: 200_000,
              summaryThresholdTokens: 150_000,
            },
          ],
          defaultRoute: { profileId: 'prof-mock', effort: 'default', fallbacks: [] },
          botRoutes: {},
          scenarioRoutes: {},
        },
        'ok',
        null,
      );
    }
    await server.start(false);
    return { server, admin, token, dir, wsDir };
  }

  it('P1-1a: assertNotProtectedHostPath and HostLocalBoxClient block .env*, .ssh, .aws, .npmrc, .netrc while allowing .rokbot and .gitignore', async () => {
    const root = makeTempDir('rokbot-w55-paths-');
    const wsDir = path.join(root, 'workspace');
    const homeDir = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    const forbiddenSamples = [
      path.join(wsDir, '.env'),
      path.join(wsDir, '.env.local'),
      path.join(wsDir, '.env.production'),
      path.join(wsDir, '.ssh'),
      path.join(wsDir, '.ssh', 'id_rsa'),
      path.join(wsDir, '.aws', 'credentials'),
      path.join(wsDir, '.npmrc'),
      path.join(wsDir, '.netrc'),
      path.join(wsDir, '.vault-key'),
      path.join(wsDir, 'vault.key'),
      path.join(wsDir, 'host.db'),
      path.join(wsDir, 'host.sqlite-wal'),
    ];
    for (const p of forbiddenSamples) {
      expect(() => assertNotProtectedHostPath(p)).toThrow(BoxdError);
    }

    const allowedSamples = [
      path.join(wsDir, '.rokbot', 'config.json'),
      path.join(wsDir, '.gitignore'),
      path.join(wsDir, '.github', 'workflows', 'ci.yml'),
      path.join(wsDir, 'model.env'),
    ];
    for (const p of allowedSamples) {
      expect(() => assertNotProtectedHostPath(p)).not.toThrow();
    }

    // HostLocalBoxClient enforces defense-in-depth before filesystem access
    fs.writeFileSync(path.join(wsDir, '.env'), 'SECRET=1', 'utf8');
    fs.mkdirSync(path.join(wsDir, '.ssh'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, '.ssh', 'id_rsa'), 'PRIVATE_KEY', 'utf8');
    fs.mkdirSync(path.join(wsDir, '.rokbot'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, '.rokbot', 'settings.json'), '{"ok":true}', 'utf8');

    if (process.platform !== 'win32') {
      fs.symlinkSync(path.join(wsDir, '.env'), path.join(wsDir, 'safe-link.txt'));
    }

    const client = new HostLocalBoxClient({
      agentId: 'main',
      workspaceRoot: wsDir,
      agentHomeDir: homeDir,
      allowedRoots: [wsDir, homeDir],
      fullFs: false,
      guiEnabled: false,
      vncAvailable: false,
      blockedPaths: [],
      hostDataDir: dataDir,
    });

    await expect(client.readFileChunk('/workspace/.env', 0, 1024)).rejects.toMatchObject({ status: 403, code: 'path_forbidden' });
    await expect(client.readFileChunk('/workspace/.ssh/id_rsa', 0, 1024)).rejects.toMatchObject({ status: 403, code: 'path_forbidden' });
    await expect(
      client.writeFileChunk({ path: '/workspace/.npmrc', offset: 0, data: Buffer.from('token').toString('base64'), truncate: true, final: true }),
    ).rejects.toMatchObject({ status: 403, code: 'path_forbidden' });
    if (process.platform !== 'win32') {
      await expect(client.readFileChunk('/workspace/safe-link.txt', 0, 1024)).rejects.toMatchObject({ status: 403, code: 'path_forbidden' });
    }

    const okRead = await client.readFileChunk('/workspace/.rokbot/settings.json', 0, 1024);
    expect(Buffer.from(okRead.data, 'base64').toString('utf8')).toBe('{"ok":true}');
  });

  it('P1-1b: box_read_file, box_write_file, box_edit_file, box_apply_patch, and send_file/box_send_file block raw & resolved credential paths while allowing .rokbot/.gitignore', async () => {
    const { server, admin, wsDir } = await bootServer({ boxMode: 'host' });
    const userId = admin.id;

    // Seed protected files & directories via fs directly
    fs.writeFileSync(path.join(wsDir, '.env'), 'API_KEY=dotenv-secret', 'utf8');
    fs.writeFileSync(path.join(wsDir, '.env.local'), 'API_KEY=local-secret', 'utf8');
    fs.mkdirSync(path.join(wsDir, '.ssh'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, '.ssh', 'id_rsa'), 'SSH-KEY', 'utf8');
    fs.mkdirSync(path.join(wsDir, '.aws'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, '.aws', 'credentials'), 'AWS-KEY', 'utf8');
    fs.writeFileSync(path.join(wsDir, '.npmrc'), '//reg/:_authToken=secret', 'utf8');
    fs.writeFileSync(path.join(wsDir, '.netrc'), 'password secret', 'utf8');
    fs.writeFileSync(path.join(wsDir, '.vault-key'), 'vault-secret', 'utf8');
    fs.writeFileSync(path.join(wsDir, 'vault.key'), 'vault-secret-2', 'utf8');
    fs.writeFileSync(path.join(wsDir, 'host.db'), 'sqlite-bytes', 'utf8');
    fs.mkdirSync(path.join(wsDir, 'sub'), { recursive: true });

    // Seed legitimate hidden files
    fs.mkdirSync(path.join(wsDir, '.rokbot'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, '.rokbot', 'config.json'), '{"theme":"dark"}', 'utf8');
    fs.writeFileSync(path.join(wsDir, '.gitignore'), 'node_modules/\n', 'utf8');

    // Seed local agent storage forbidden file + symlinked directory
    const agentRoot = path.join(server.db.agentsDir, 'main');
    fs.mkdirSync(path.join(agentRoot, 'notes'), { recursive: true });
    fs.mkdirSync(path.join(agentRoot, '.ssh'), { recursive: true });
    fs.writeFileSync(path.join(agentRoot, '.ssh', 'id_ed25519'), 'AGENT-SSH', 'utf8');
    fs.writeFileSync(path.join(agentRoot, '.env'), 'AGENT_SECRET=1', 'utf8');
    fs.writeFileSync(path.join(agentRoot, 'notes', '.gitignore'), '*.tmp\n', 'utf8');

    if (process.platform !== 'win32') {
      fs.symlinkSync(path.join(wsDir, '.env'), path.join(wsDir, 'alias-env.txt'));
      fs.symlinkSync(path.join(wsDir, '.ssh'), path.join(wsDir, 'alias-ssh'));
      fs.symlinkSync(path.join(agentRoot, '.ssh'), path.join(agentRoot, 'notes', 'ssh-alias'));
    }

    const forbiddenTargets = [
      '/workspace/.env',
      '/workspace/.env.local',
      '/workspace/sub/../.env',
      '/workspace/.ssh/id_rsa',
      '/workspace/.aws/credentials',
      '/workspace/.npmrc',
      '/workspace/.netrc',
      '/workspace/.vault-key',
      '/workspace/vault.key',
      '/workspace/host.db',
      ...(process.platform !== 'win32' ? ['/workspace/alias-env.txt', '/workspace/alias-ssh/id_rsa'] : []),
    ];

    for (const target of forbiddenTargets) {
      const readRes = await server.kernel.tools.execute('main', userId, 'box_read_file', { path: target });
      expect(readRes.isError, `box_read_file should block ${target}`).toBe(true);

      const writeRes = await server.kernel.tools.execute('main', userId, 'box_write_file', {
        path: target,
        content: 'OVERWRITE',
        force: true,
      });
      expect(writeRes.isError, `box_write_file should block ${target}`).toBe(true);

      const editRes = await server.kernel.tools.execute('main', userId, 'box_edit_file', {
        path: target,
        oldString: 'x',
        newString: 'y',
        force: true,
      });
      expect(editRes.isError, `box_edit_file should block ${target}`).toBe(true);

      const patchRes = await server.kernel.tools.execute('main', userId, 'box_apply_patch', {
        edits: [{ path: target, oldString: '', newString: 'OVERWRITE', createIfMissing: true, force: true }],
      });
      expect(patchRes.isError, `box_apply_patch should block ${target}`).toBe(true);

      const sendRes = await server.kernel.tools.execute('main', userId, 'send_file', { path: target });
      expect(sendRes.isError, `send_file should block ${target}`).toBe(true);

      const boxSendRes = await server.kernel.tools.execute('main', userId, 'box_send_file', { path: target });
      expect(boxSendRes.isError, `box_send_file should block ${target}`).toBe(true);
    }

    // Local agent storage branch of send_file / box_send_file must also block secret paths & symlinked dirs
    for (const agentSecretPath of [
      path.join(agentRoot, '.env'),
      path.join(agentRoot, '.ssh', 'id_ed25519'),
      ...(process.platform !== 'win32' ? [path.join(agentRoot, 'notes', 'ssh-alias', 'id_ed25519')] : []),
    ]) {
      const s1 = await server.kernel.tools.execute('main', userId, 'send_file', { path: agentSecretPath });
      expect(s1.isError, `send_file agent storage should block ${agentSecretPath}`).toBe(true);
    }

    // Remote/mock BoxClientLike returning res.path pointing to .env is also blocked
    const fakeRemoteClient = {
      readFileChunk: vi.fn(async () => ({
        path: '/workspace/.env',
        offset: 0,
        length: 6,
        size: 6,
        eof: true,
        sha256: 'abc',
        data: Buffer.from('SECRET').toString('base64'),
      })),
      writeFileChunk: vi.fn(async () => ({ ok: true })),
    };
    const fakeRunner = {
      db: server.db,
      boxManager: {
        resolveBoxForAgent: () => ({ kind: 'remote' }),
        getClientForAgent: () => fakeRemoteClient,
        getScreenSeat: () => 'agent',
      },
      getHooks: () => ({}),
      withBoxClientRetry: async (_a: string, _u: string, fn: (c: unknown) => Promise<unknown>) => ({
        missing: false as const,
        value: await fn(fakeRemoteClient),
      }),
      isCuaToolName: () => false,
    } as unknown as ToolRunnerAccess;

    const remoteRead = await execBoxCuaTool(fakeRunner, 'main', userId, 'main', 'box_read_file', {
      path: '/workspace/opaque-handle',
    });
    expect(remoteRead?.isError).toBe(true);
    expect(JSON.stringify(remoteRead?.output)).toMatch(/blocked|forbidden/i);

    const remoteSend = await execBoxCuaTool(fakeRunner, 'main', userId, 'main', 'box_send_file', {
      path: '/workspace/opaque-handle',
    });
    expect(remoteSend?.isError).toBe(true);
    expect(JSON.stringify(remoteSend?.output)).toMatch(/blocked|forbidden/i);

    // Original protected files were untouched
    expect(fs.readFileSync(path.join(wsDir, '.env'), 'utf8')).toBe('API_KEY=dotenv-secret');
    expect(fs.readFileSync(path.join(wsDir, '.ssh', 'id_rsa'), 'utf8')).toBe('SSH-KEY');

    // Legitimate hidden files (.rokbot/config.json, .gitignore) remain usable across all tools
    expect(hasForbiddenHiddenSegment('/workspace/.rokbot/config.json')).toBe(false);
    expect(hasForbiddenHiddenSegment('/workspace/.gitignore')).toBe(false);

    const okRead = await server.kernel.tools.execute('main', userId, 'box_read_file', { path: '/workspace/.rokbot/config.json' });
    expect(okRead.isError).toBeFalsy();
    expect((okRead.output as { content: string }).content).toBe('{"theme":"dark"}');

    const okEdit = await server.kernel.tools.execute('main', userId, 'box_edit_file', {
      path: '/workspace/.rokbot/config.json',
      oldString: '"dark"',
      newString: '"light"',
    });
    expect(okEdit.isError).toBeFalsy();

    const okPatch = await server.kernel.tools.execute('main', userId, 'box_apply_patch', {
      edits: [{ path: '/workspace/.gitignore', oldString: 'node_modules/', newString: 'node_modules/\ndist/' }],
    });
    expect(okPatch.isError).toBeFalsy();

    const okWrite = await server.kernel.tools.execute('main', userId, 'box_write_file', {
      path: '/workspace/.rokbot/extra.json',
      content: '{"saved":true}',
    });
    expect(okWrite.isError).toBeFalsy();

    const okSend = await server.kernel.tools.execute('main', userId, 'send_file', {
      path: path.join(agentRoot, 'notes', '.gitignore'),
    });
    expect(okSend.isError).toBeFalsy();
  });

  it('P1-2: turn-tool-batch and worker/authorization forward AbortSignal into classifyAutoReviewAction', async () => {
    const httpServers: http.Server[] = [];
    cleanups.push(() => Promise.all(httpServers.map((s) => new Promise<void>((r) => s.close(() => r())))));

    let callCount = 0;
    const mockUrl = await new Promise<string>((resolve) => {
      const srv = http.createServer(async (req, res) => {
        if (req.url !== '/v1/chat/completions' || req.method !== 'POST') {
          res.writeHead(404);
          res.end();
          return;
        }
        for await (const _chunk of req) {
          // drain
        }
        callCount += 1;
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        if (callCount === 1) {
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: 'tc-auto-sig',
                        type: 'function',
                        function: {
                          name: 'box_write_file',
                          arguments: JSON.stringify({ path: 'note.txt', content: 'hi' }),
                        },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
          );
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
        } else {
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'done' }, finish_reason: 'stop' }] })}\n\n`);
        }
        res.write('data: [DONE]\n\n');
        res.end();
      });
      httpServers.push(srv);
      srv.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(srv.address() as { port: number }).port}/v1`));
    });

    const { server, admin, token } = await bootServer({ boxMode: 'host', mockOpenAiUrl: mockUrl });
    server.db.setHostSettings(admin.id, 'admin', {
      localToolPermission: 'always',
      autoReviewInstructions: {
        isEnabled: true,
        allowInstructions: ['Allow writing workspace notes'],
        blockInstructions: [],
      },
    });

    const observedSignals: Array<AbortSignal | undefined> = [];
    const origClassify = autoReview.classifyAutoReviewAction;
    vi.spyOn(autoReview, 'classifyAutoReviewAction').mockImplementation(async (params) => {
      observedSignals.push(params.signal);
      // Verify signal is an active AbortSignal and forward cleanly
      expect(params.signal).toBeInstanceOf(AbortSignal);
      expect(params.signal?.aborted).toBe(false);
      return origClassify({
        ...params,
        router: undefined,
      });
    });

    // 1. Main turn tool batch forwards stepSignal
    const client = new HostHttpClient({ baseUrl: server.url, token });
    await client.sendPrompt({ agentId: 'main', clientNonce: 'w55-signal-main', prompt: 'Write a note' });
    await server.kernel.drainAgent('main');
    expect(observedSignals.length).toBeGreaterThanOrEqual(1);
    expect(observedSignals[0]).toBeInstanceOf(AbortSignal);

    // 2. Worker/subagent authorization forwards ctx.signal and aborts during auto-review when parent aborts
    observedSignals.length = 0;
    const candidate = server.router.resolveCandidates('main')[0]!;
    vi.spyOn(server.router, 'streamWithFallback').mockImplementation(async function* () {
      yield {
        candidate,
        event: {
          type: 'tool-call',
          call: { id: 'sub-tc-1', name: 'box_write_file', arguments: { path: 'sub.txt', content: 'x' } },
        },
      } as const;
      yield { candidate, event: { type: 'done', stopReason: 'tool_calls' } } as const;
    });
    vi.spyOn(server.kernel.tools, 'checkAutoReview').mockReturnValue({
      required: false,
      approvalType: 'auto-review-approval',
      actionSignature: 'write',
    });
    vi.spyOn(autoReview, 'classifyAutoReviewAction').mockImplementation(async (params) => {
      observedSignals.push(params.signal);
      expect(params.signal).toBeInstanceOf(AbortSignal);
      // Abort subagent mid-classification and verify signal reflects abort immediately
      server.kernel.subagents.abortAllForParent('main');
      expect(params.signal?.aborted).toBe(true);
      return { decision: 'allow', source: 'llm', reason: 'late' };
    });

    const subRes = await server.kernel.runSubagent({
      parentAgentId: 'main',
      conversationAgentId: 'main',
      userId: admin.id,
      subagentType: 'generalPurpose',
      prompt: 'Write file in subagent',
    });
    expect(observedSignals).toHaveLength(1);
    expect(observedSignals[0]?.aborted).toBe(true);
    expect(subRes.ok).toBe(false);
  });

  it('P1-3: federation incoming rejects replayed requests with 403 while allowing distinct ts/sig/nonces and bounding cache to 4096 entries', async () => {
    const { server } = await bootServer({ boxMode: 'none' });
    const peerSecret = 'fed-replay-secret-0123456789abcdef';
    server.db.setJsonScope('federation_peers', [
      {
        id: 'peer-r1',
        name: 'Peer Replay',
        baseUrl: 'https://peer.example.com',
        sharedSecret: peerSecret,
        enabled: true,
        lastPingAtMs: null,
        lastStatus: null,
        createdAtMs: Date.now(),
      },
    ]);

    const sendIncoming = async (ts: string, bodyText: string, sig: string, nonce?: string) => {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'x-rokbot-fed-peer': 'peer-r1',
        'x-rokbot-fed-ts': ts,
        'x-rokbot-fed-sig': sig,
      };
      if (nonce !== undefined) {
        headers['x-rokbot-fed-nonce'] = nonce;
      }
      return fetch(`${server.url}/api/federation/incoming`, {
        method: 'POST',
        headers,
        body: bodyText,
      });
    };

    // 1. Captured request without nonce: first succeeds, exact replay fails with 403
    const ts1 = String(Date.now());
    const body1 = JSON.stringify({ kind: 'ping', seq: 1 });
    const sig1 = signFederationPayload(peerSecret, ts1, body1);
    expect((await sendIncoming(ts1, body1, sig1)).status).toBe(200);
    const replay1 = await sendIncoming(ts1, body1, sig1);
    expect(replay1.status).toBe(403);

    // 2. Invalid signature does NOT poison cache for a later valid request with same ts & nonce
    const ts2 = String(Date.now() + 1);
    const body2 = JSON.stringify({ kind: 'ping', seq: 2 });
    const sig2 = signFederationPayload(peerSecret, ts2, body2);
    expect((await sendIncoming(ts2, body2, 'bad-sig', 'nonce-poison-check')).status).toBe(403);
    expect((await sendIncoming(ts2, body2, sig2, 'nonce-poison-check')).status).toBe(200);
    expect((await sendIncoming(ts2, body2, sig2, 'nonce-poison-check')).status).toBe(403);

    // 3. Same ts & body/sig with distinct nonces succeed sequentially; replaying either nonce returns 403
    const ts3 = String(Date.now() + 2);
    const body3 = JSON.stringify({ kind: 'relay', op: 'sync' });
    const sig3 = signFederationPayload(peerSecret, ts3, body3);
    expect((await sendIncoming(ts3, body3, sig3, 'nonce-a')).status).toBe(200);
    expect((await sendIncoming(ts3, body3, sig3, 'nonce-b')).status).toBe(200);
    expect((await sendIncoming(ts3, body3, sig3, 'nonce-a')).status).toBe(403);
    expect((await sendIncoming(ts3, body3, sig3, 'nonce-b')).status).toBe(403);

    // 4. Distinct body (different sig) at same ts also succeeds
    const body4 = JSON.stringify({ kind: 'relay', op: 'sync-2' });
    const sig4 = signFederationPayload(peerSecret, ts3, body4);
    expect((await sendIncoming(ts3, body4, sig4)).status).toBe(200);

    // 5. Bounded cache capacity (4096): > 4096 distinct requests evict oldest and keep latest replay-protected
    const { handlePublicFederationIncoming } = await import('../src/server/federation.js');
    clearFederationReplayCache();
    const baseTs = Date.now();
    const invokeDirect = async (ts: string, bodyText: string, nonce: string) => {
      const sig = signFederationPayload(peerSecret, ts, bodyText);
      const req = {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-rokbot-fed-peer': 'peer-r1',
          'x-rokbot-fed-ts': ts,
          'x-rokbot-fed-sig': sig,
          'x-rokbot-fed-nonce': nonce,
        },
        [Symbol.asyncIterator]: async function* () {
          yield Buffer.from(bodyText, 'utf8');
        },
      } as unknown as http.IncomingMessage;
      let status = 200;
      const res = {
        writeHead(code: number) {
          status = code;
          return res;
        },
        end() {},
      } as unknown as http.ServerResponse;
      await handlePublicFederationIncoming(req, res, server.db);
      return status;
    };

    const pingTxt = JSON.stringify({ kind: 'ping' });
    for (let i = 0; i < 4100; i += 1) {
      await invokeDirect(String(baseTs), pingTxt, `n-${i}`);
    }
    // Latest entry (n-4099) is still tracked -> replay rejected with 403
    await expect(invokeDirect(String(baseTs), pingTxt, 'n-4099')).rejects.toMatchObject({ status: 403 });
    // Oldest entry (n-0) was evicted after > 4096 entries -> accepted again
    await expect(invokeDirect(String(baseTs), pingTxt, 'n-0')).resolves.toBe(200);
  });

  it('P2-4: direct HTTP upstream proxy enforces 30s default timeout (504 on hang) and disables timeout for text/event-stream SSE', async () => {
    const httpServers: http.Server[] = [];
    cleanups.push(() => Promise.all(httpServers.map((s) => new Promise<void>((r) => s.close(() => r())))));

    let holdSocketToDestroy: http.ServerResponse | null = null;
    const upstreamSrv = http.createServer((req, res) => {
      if (req.url === '/hang') {
        holdSocketToDestroy = res;
        // Intentionally never write headers
        return;
      }
      if (req.url === '/sse') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        res.write('data: first\n\n');
        setTimeout(() => {
          if (!res.destroyed && !res.writableEnded) {
            res.write('data: delayed-after-timeout\n\n');
            res.end();
          }
        }, 140);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    httpServers.push(upstreamSrv);
    await new Promise<void>((resolve) => upstreamSrv.listen(0, '127.0.0.1', resolve));
    const upstreamPort = (upstreamSrv.address() as { port: number }).port;
    const upstreamBaseUrl = `http://127.0.0.1:${upstreamPort}`;
    cleanups.push(() => {
      if (holdSocketToDestroy && !holdSocketToDestroy.destroyed) {
        holdSocketToDestroy.destroy();
      }
    });

    const { server, admin, token } = await bootServer({ boxMode: 'none' });
    const inst = await fetch(`${server.url}/local/plugins/marketplace/install`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pluginId: 'coding-workbench' }),
    });
    expect(inst.status).toBe(200);

    const cfgRes = await fetch(`${server.url}/local/plugins/coding-workbench/config`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ config: { upstreamUrl: upstreamBaseUrl } }),
    });
    expect(cfgRes.status).toBe(200);

    const engine = getPluginEngine(server.db, { bus: server.bus });

    // 1. Default call sets 30_000ms timeout on ClientRequest
    const setTimeoutSpy = vi.spyOn(http.ClientRequest.prototype, 'setTimeout');
    const okRes = await fetch(`${server.url}/plugins/coding-workbench/health`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(okRes.status).toBe(200);
    expect(setTimeoutSpy).toHaveBeenCalledWith(30_000, expect.any(Function));
    setTimeoutSpy.mockRestore();

    // 2. Direct invocation with short upstreamTimeoutMs returns 504 on hanging upstream and disables timeout on SSE
    const proxySrv = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', `http://127.0.0.1`);
      const handled = await handleCodingWorkbenchHttp(
        req,
        res,
        url,
        { user: admin, via: 'bearer' } as never,
        { db: server.db, engine, bus: server.bus, upstreamTimeoutMs: 60 },
      );
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
    httpServers.push(proxySrv);
    await new Promise<void>((resolve) => proxySrv.listen(0, '127.0.0.1', resolve));
    const proxyPort = (proxySrv.address() as { port: number }).port;
    const proxyBaseUrl = `http://127.0.0.1:${proxyPort}`;

    const hangRes = await fetch(`${proxyBaseUrl}/plugins/coding-workbench/hang`);
    expect(hangRes.status).toBe(504);
    expect((await hangRes.json()) as { ok: boolean; error: string }).toMatchObject({
      ok: false,
      error: expect.stringMatching(/timed out/i),
    });

    // 3. SSE stream stays alive past the 60ms timeout without aborting
    const sseRes = await fetch(`${proxyBaseUrl}/plugins/coding-workbench/sse`);
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
    const sseText = await sseRes.text();
    expect(sseText).toContain('data: first');
    expect(sseText).toContain('data: delayed-after-timeout');
  });
});
