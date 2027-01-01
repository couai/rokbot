import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BoxClientLike } from '../src/box/client.js';
import type { SentPrefixState } from '../src/kernel/context-planner.js';
import { execBoxCuaTool } from '../src/kernel/tools/exec-box-cua.js';
import { execPdfBrowserPluginsTool } from '../src/kernel/tools/exec-pdf-browser-plugins.js';
import type { ToolRunnerAccess } from '../src/kernel/tools/types.js';
import { getPluginEngine } from '../src/plugins/engine.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { ensureR14SchemaAndIndexes } from '../src/storage/db/bootstrap.js';
import { upsertVaultSecret } from '../src/storage/vault.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function setupHost(opts?: { forceDemoLlm?: boolean }) {
  const dir = makeTempDir('rokbot-w56-');
  const wsDir = path.join(dir, 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });
  const server = createHostServer({
    dataDir: dir,
    port: 0,
    forceDemoLlm: opts?.forceDemoLlm ?? true,
    boxMode: 'host',
    hostBoxWorkspaceDir: wsDir,
    hostBoxGuiEnabled: false,
  });
  cleanups.push(() => server.stop().catch(() => undefined));
  await server.start(false);
  const admin = server.auth.setupFirstRun({
    username: 'admin',
    displayName: 'Admin',
    password: 'admin-password-1',
  });
  const login = server.auth.login(
    {
      deviceName: 'TestDev',
      platform: 'desktop',
      clientDeviceId: 'dev-w56-1',
      username: 'admin',
      password: 'admin-password-1',
    },
    server.url,
  );
  const mainAgent = server.db.getAgentRecord('main')!;
  return { server, admin, token: login.token, dir, wsDir, mainAgent };
}

async function startMockOpenAi(
  handler: (
    body: {
      messages?: Array<{ role: string; content: unknown; tool_call_id?: string }>;
      tools?: Array<{ type: string; function?: { name?: string } }>;
    },
    callIndex: number,
  ) => { text?: string; toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }> },
) {
  const bodies: Array<{
    messages?: Array<{ role: string; content: unknown; tool_call_id?: string }>;
    tools?: Array<{ type: string; function?: { name?: string } }>;
  }> = [];
  let idx = 0;
  const httpServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      bodies.push(body);
      const reply = handler(body, idx++);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (reply.toolCalls?.length) {
        const deltaCalls = reply.toolCalls.map((tc, i) => ({
          index: i,
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
        }));
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', tool_calls: deltaCalls }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
      } else {
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: reply.text ?? '' }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
      }
      res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const addr = httpServer.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}/v1`,
    bodies,
    close: () => new Promise<void>((resolve) => httpServer.close(() => resolve())),
  };
}

describe('Wave 56: KV-cache proactive/onboarding stability, box security/abort/scrubbing, SQLite indexes', () => {
  describe('P1: Proactive & Onboarding CallUser KV-cache prefix stability', () => {
    it('keeps staticDigest, prompt_baselines, media_capabilities, and CallUser listing invariant across interactive, proactive, and onboarding turns while injecting tail guard', async () => {
      const { server, admin, mainAgent } = await setupHost();

      const interactiveMsgs = server.kernel.buildChatHistory(mainAgent.id, mainAgent, {
        userId: admin.id,
        role: 'parent',
        pinSystemBaseline: true,
        includeUserTimestamps: true,
        injectedUserPrompt: 'Hello bot',
      });
      const baselineAfterInteractive = server.db.getPromptBaseline(`${mainAgent.id}:${mainAgent.id}:parent:chat`)!;
      expect(baselineAfterInteractive).toBeTruthy();
      expect(String(interactiveMsgs[0]?.content ?? '')).toContain('CallUser');

      const proactiveMsgs = server.kernel.buildChatHistory(mainAgent.id, mainAgent, {
        userId: admin.id,
        role: 'parent',
        proactiveTurn: true,
        pinSystemBaseline: true,
        includeUserTimestamps: true,
        injectedUserPrompt: 'Quiet proactive check-in',
      });
      const baselineAfterProactive = server.db.getPromptBaseline(`${mainAgent.id}:${mainAgent.id}:parent:chat`)!;
      expect(proactiveMsgs[0]).toEqual(interactiveMsgs[0]);
      expect(proactiveMsgs[1]).toEqual(interactiveMsgs[1]);
      expect(baselineAfterProactive.staticDigest).toBe(baselineAfterInteractive.staticDigest);
      expect(baselineAfterProactive.lastRuntimeDigest).toBe(baselineAfterInteractive.lastRuntimeDigest);
      expect(String(proactiveMsgs.at(-1)?.content ?? '')).toContain('<system-reminder>');
      expect(String(proactiveMsgs.at(-1)?.content ?? '')).toContain('CallUser');

      const onboardingMsgs = server.kernel.buildChatHistory(mainAgent.id, mainAgent, {
        userId: admin.id,
        isOnboarding: true,
        proactiveTurn: true,
        pinSystemBaseline: true,
        includeUserTimestamps: true,
        injectedUserPrompt: 'Onboarding kickstart',
      });
      const baselineAfterOnboarding = server.db.getPromptBaseline(`${mainAgent.id}:${mainAgent.id}:parent:chat`)!;
      expect(onboardingMsgs[0]).toEqual(interactiveMsgs[0]);
      expect(onboardingMsgs[1]).toEqual(interactiveMsgs[1]);
      expect(baselineAfterOnboarding.staticDigest).toBe(baselineAfterInteractive.staticDigest);
      expect(baselineAfterOnboarding.lastRuntimeDigest).toBe(baselineAfterInteractive.lastRuntimeDigest);
      expect(String(onboardingMsgs.at(-1)?.content ?? '')).toContain('<system-reminder>');
      expect(String(onboardingMsgs.at(-1)?.content ?? '')).toContain('CallUser');

      // Zero spurious runtime-context delta rows were appended
      const runtimeEntries = server.db
        .getActiveTranscriptAfterSeq(mainAgent.id, 0, 100)
        .filter((e) => e.kind === 'runtime-context');
      expect(runtimeEntries).toHaveLength(0);

      // Direct tool-lookup still respects { proactiveTurn: true }
      expect(
        server.kernel.tools.getToolsForAgent(mainAgent.id, { userId: admin.id, proactiveTurn: true }).some((t) => t.name === 'CallUser'),
      ).toBe(false);
      expect(
        server.kernel.tools.getToolsForAgent(mainAgent.id, { userId: admin.id }).some((t) => t.name === 'CallUser'),
      ).toBe(true);

      // When proactiveCallEnabled is turned ON globally, the disable tail reminder is omitted
      server.db.setJsonScope(`proactive_defaults:${admin.id}`, { proactiveCallEnabled: true });
      const proactiveEnabledMsgs = server.kernel.buildChatHistory(mainAgent.id, mainAgent, {
        userId: admin.id,
        role: 'parent',
        proactiveTurn: true,
        pinSystemBaseline: true,
        includeUserTimestamps: true,
        injectedUserPrompt: 'Proactive with calls enabled',
      });
      expect(String(proactiveEnabledMsgs.at(-1)?.content ?? '')).not.toContain('Proactive voice calls are disabled');
      expect(String(proactiveEnabledMsgs.at(-1)?.content ?? '')).not.toContain('主动来电已关闭');
    });

    it('E2E interactive <-> proactive <-> onboarding turns keep wire messages[0] and tools byte-identical, slice sentPrefixState, and block proactive CallUser at runtime', async () => {
      const mock = await startMockOpenAi((_body, idx) => {
        if (idx === 0) return { text: 'Welcome aboard!' };
        if (idx === 1) return { text: 'Hi there!' };
        if (idx === 2) {
          return {
            toolCalls: [{ id: 'tc-proactive-call', name: 'CallUser', arguments: { reason: 'Check in' } }],
          };
        }
        if (idx === 3) return { text: 'NO_REPLY' };
        return { text: 'Doing great!' };
      });
      cleanups.push(() => mock.close());

      const { server, admin } = await setupHost({ forceDemoLlm: false });
      server.db.saveMemoryConfig({
        enabled: false,
        preCompactionFlush: false,
        autoDreamEnabled: false,
      });
      server.db.saveModelConfig({
        providers: [{ id: 'mock-prov', name: 'Mock', apiFormat: 'openai', baseUrl: mock.url, apiKey: 'sk-mock' }],
        profiles: [{ id: 'mock-prof', name: 'Mock Profile', providerId: 'mock-prov', model: 'mock-model' }],
        defaultRoute: { profileId: 'mock-prof' },
      });
      server.router.reloadFromDb();

      // 1. Onboarding turn (via scheduleOnboarding so onboardingInFlight is set)
      server.kernel.scheduleOnboarding('main', admin.id, {
        force: true,
        prompt: 'Introduce yourself briefly.',
      });
      await server.kernel.drainAgent('main');

      // 2. Interactive user turn
      server.kernel.sendPrompt({
        agentId: 'main',
        userId: admin.id,
        clientNonce: 'w56-int-1',
        prompt: 'Hello!',
      });
      await server.kernel.drainAgent('main');

      // 3. Proactive hidden turn attempting CallUser
      await server.kernel.runHiddenTurn('main', admin.id, 'Routine proactive check-in.', {
        role: 'parent',
        proactiveTurn: true,
      });
      await server.kernel.drainAgent('main');

      // 4. Subsequent interactive user turn
      server.kernel.sendPrompt({
        agentId: 'main',
        userId: admin.id,
        clientNonce: 'w56-int-2',
        prompt: 'How are you?',
      });
      await server.kernel.drainAgent('main');

      expect(mock.bodies.length).toBeGreaterThanOrEqual(5);
      // System message & offered tools are byte-for-byte identical across onboarding (0), interactive (1), proactive (2), and interactive (4)
      expect(mock.bodies[1]?.messages?.[0]).toEqual(mock.bodies[0]?.messages?.[0]);
      expect(mock.bodies[2]?.messages?.[0]).toEqual(mock.bodies[1]?.messages?.[0]);
      expect(mock.bodies[4]?.messages?.[0]).toEqual(mock.bodies[1]?.messages?.[0]);
      expect(mock.bodies[1]?.tools).toEqual(mock.bodies[0]?.tools);
      expect(mock.bodies[2]?.tools).toEqual(mock.bodies[1]?.tools);
      expect(mock.bodies[4]?.tools).toEqual(mock.bodies[1]?.tools);
      expect((mock.bodies[1]?.tools ?? []).some((t) => t.function?.name === 'CallUser')).toBe(true);

      // Proactive turn (body 2) carries the tail guard in its ephemeral user tail message
      const proactiveTail = String(mock.bodies[2]?.messages?.at(-1)?.content ?? '');
      expect(proactiveTail).toContain('<system-reminder>');
      expect(proactiveTail).toContain('CallUser');

      // Runtime CallUser execution was blocked on the proactive turn (body 3 has tool result)
      const proactiveToolMsg = (mock.bodies[3]?.messages ?? []).find(
        (m) => m.role === 'tool' && m.tool_call_id === 'tc-proactive-call',
      );
      expect(String(proactiveToolMsg?.content ?? '')).toContain('Proactive Bot calls are disabled in settings');

      // Ephemeral onboarding/proactive prompts were NOT leaked into committed sentPrefixState or interactive turn 4
      const sentState = (
        server.kernel as unknown as { getSentPrefixState: (k: string) => SentPrefixState | null }
      ).getSentPrefixState('main:main:chat');
      expect(sentState).toBeTruthy();
      expect(
        sentState!.messages.some((m) => String(m.content ?? '').includes('Routine proactive check-in.')),
      ).toBe(false);
      expect(
        (mock.bodies[4]?.messages ?? []).some((m) => String(m.content ?? '').includes('Routine proactive check-in.')),
      ).toBe(false);
    });
  });

  describe('P2: box_read_file scrubbing/abort, box_glob/box_list_files hidden filter/abort, and readBoxFile guard', () => {
    it('box_read_file scrubs agent vault secret plaintexts, aborts at entry, and aborts before next chunk in image loop', async () => {
      const { server, admin, wsDir } = await setupHost();
      const secretVal = 'sk-vault-super-secret-token-w56';
      upsertVaultSecret(server.db, {
        userId: admin.id,
        name: 'W56_API_KEY',
        value: secretVal,
        scope: 'agent',
        agentId: 'main',
      });
      fs.writeFileSync(path.join(wsDir, 'notes.txt'), `token=${secretVal}\nok=true\n`, 'utf8');

      const readRes = await server.kernel.tools.execute('main', admin.id, 'box_read_file', {
        path: '/workspace/notes.txt',
      });
      expect(readRes.isError).toBeFalsy();
      const content = String((readRes.output as { content: string }).content);
      expect(content).not.toContain(secretVal);
      expect(content).toContain('ok=true');

      // Entry abort check
      const entryAc = new AbortController();
      entryAc.abort();
      await expect(
        server.kernel.tools.execute('main', admin.id, 'box_read_file', { path: '/workspace/notes.txt' }, { signal: entryAc.signal }),
      ).rejects.toMatchObject({ name: 'AbortError' });

      // Multi-chunk image abort check before second readFileChunk
      const loopAc = new AbortController();
      const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const readChunkSpy = vi.fn(async (_p: string, offset: number) => {
        if (offset === 0) {
          loopAc.abort();
          return {
            path: '/workspace/big.png',
            offset: 0,
            length: 1024 * 1024,
            size: 1500 * 1024,
            eof: false,
            sha256: 'img-sha',
            data: Buffer.concat([pngHeader, Buffer.alloc(1024 * 1024 - pngHeader.length)]).toString('base64'),
          };
        }
        return {
          path: '/workspace/big.png',
          offset,
          length: 100,
          size: 1500 * 1024,
          eof: true,
          sha256: 'img-sha',
          data: Buffer.alloc(100).toString('base64'),
        };
      });
      const fakeRunner = {
        db: server.db,
        boxManager: {
          resolveBoxForAgent: () => ({ kind: 'remote' }),
          getClientForAgent: () => ({ readFileChunk: readChunkSpy }),
          getScreenSeat: () => 'agent',
        },
        getHooks: () => ({}),
        withBoxClientRetry: async (_a: string, _u: string, fn: (c: BoxClientLike) => Promise<unknown>) => ({
          missing: false as const,
          value: await fn({ readFileChunk: readChunkSpy } as unknown as BoxClientLike),
        }),
        isCuaToolName: () => false,
      } as unknown as ToolRunnerAccess;

      await expect(
        execBoxCuaTool(fakeRunner, 'main', admin.id, 'main', 'box_read_file', { path: '/workspace/big.png' }, { signal: loopAc.signal }),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(readChunkSpy).toHaveBeenCalledTimes(1);
    });

    it('box_glob and box_list_files enforce forbidden hidden segment guards (local & remote) even with hidden=true while keeping .rokbot and .gitignore', async () => {
      const { server, admin, wsDir } = await setupHost();

      // Seed forbidden credential paths and benign hidden files
      fs.writeFileSync(path.join(wsDir, '.env'), 'SECRET=1', 'utf8');
      fs.writeFileSync(path.join(wsDir, '.env.production'), 'SECRET=2', 'utf8');
      fs.mkdirSync(path.join(wsDir, '.ssh'), { recursive: true });
      fs.writeFileSync(path.join(wsDir, '.ssh', 'id_rsa'), 'KEY', 'utf8');
      fs.mkdirSync(path.join(wsDir, '.aws'), { recursive: true });
      fs.writeFileSync(path.join(wsDir, '.aws', 'credentials'), 'AWS', 'utf8');
      fs.writeFileSync(path.join(wsDir, '.npmrc'), 'NPM', 'utf8');
      fs.writeFileSync(path.join(wsDir, '.netrc'), 'NETRC', 'utf8');
      fs.writeFileSync(path.join(wsDir, '.vault-key'), 'VK1', 'utf8');
      fs.writeFileSync(path.join(wsDir, 'vault.key'), 'VK2', 'utf8');
      fs.writeFileSync(path.join(wsDir, 'host.db'), 'DB1', 'utf8');
      fs.writeFileSync(path.join(wsDir, 'host.sqlite-wal'), 'DB2', 'utf8');

      fs.mkdirSync(path.join(wsDir, '.rokbot'), { recursive: true });
      fs.writeFileSync(path.join(wsDir, '.rokbot', 'config.json'), '{"ok":true}', 'utf8');
      fs.writeFileSync(path.join(wsDir, '.gitignore'), 'dist/\n', 'utf8');
      fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(wsDir, 'src', 'app.ts'), 'export const x = 1;\n', 'utf8');

      // Local box_glob with **/* excludes forbidden segments while keeping benign files
      const globAll = await server.kernel.tools.execute('main', admin.id, 'box_glob', {
        path: '/workspace',
        pattern: '**/*',
      });
      expect(globAll.isError).toBeFalsy();
      const allMatches = (globAll.output as { matches: string[] }).matches;
      expect(allMatches.some((m) => m.endsWith('.rokbot/config.json') || m.endsWith('.rokbot\\config.json'))).toBe(true);
      expect(allMatches.some((m) => m.endsWith('.gitignore'))).toBe(true);
      expect(allMatches.some((m) => m.endsWith('app.ts'))).toBe(true);
      for (const bad of ['.env', '.env.production', 'id_rsa', '.aws', '.npmrc', '.netrc', '.vault-key', 'vault.key', 'host.db', 'host.sqlite-wal']) {
        expect(allMatches.some((m) => m.includes(bad))).toBe(false);
      }

      // Direct forbidden rawBasePath / pattern / dirPath rejected
      for (const badGlobArgs of [
        { path: '/workspace/.ssh', pattern: '**/*' },
        { path: '/workspace', pattern: '.env' },
        { path: '/workspace', pattern: '.ssh/*' },
      ]) {
        const res = await server.kernel.tools.execute('main', admin.id, 'box_glob', badGlobArgs);
        expect(res.isError).toBe(true);
      }
      for (const badDir of ['/workspace/.ssh', '/workspace/.aws', '/workspace/src/../.ssh']) {
        const res = await server.kernel.tools.execute('main', admin.id, 'box_list_files', { path: badDir, hidden: true });
        expect(res.isError).toBe(true);
      }

      // Local box_list_files with hidden: true excludes forbidden entries and keeps .rokbot & .gitignore
      const listRes = await server.kernel.tools.execute('main', admin.id, 'box_list_files', {
        path: '/workspace',
        hidden: true,
      });
      expect(listRes.isError).toBeFalsy();
      const names = ((listRes.output as { entries: Array<{ name: string }> }).entries).map((e) => e.name);
      expect(names).toContain('.rokbot');
      expect(names).toContain('.gitignore');
      expect(names).toContain('src');
      for (const badName of ['.env', '.env.production', '.ssh', '.aws', '.npmrc', '.netrc', '.vault-key', 'vault.key', 'host.db', 'host.sqlite-wal']) {
        expect(names).not.toContain(badName);
      }

      // Remote box_glob & box_list_files defense-in-depth filtering + Python script check
      const remoteExec = vi.fn(async () => ({
        id: 'rem-glob',
        stdout: JSON.stringify([
          '/workspace/.env',
          '/workspace/.ssh/id_rsa',
          '/workspace/.aws/credentials',
          '/workspace/.npmrc',
          '/workspace/.netrc',
          '/workspace/.vault-key',
          '/workspace/vault.key',
          '/workspace/host.db',
          '/workspace/host.sqlite-shm',
          '/workspace/.rokbot/config.json',
          '/workspace/.gitignore',
          '/workspace/src/app.ts',
        ]),
        stderr: '',
        exitCode: 0,
        signal: null,
        timedOut: false,
        cancelled: false,
        truncated: false,
        durationMs: 1,
      }));
      const remoteList = vi.fn(async () => ({
        path: '/workspace',
        entries: [
          { name: '.env', type: 'file' },
          { name: '.env.local', type: 'file' },
          { name: '.ssh', type: 'dir' },
          { name: '.aws', type: 'dir' },
          { name: '.npmrc', type: 'file' },
          { name: '.netrc', type: 'file' },
          { name: '.vault-key', type: 'file' },
          { name: 'vault.key', type: 'file' },
          { name: 'host.db', type: 'file' },
          { name: 'host.sqlite-wal', type: 'file' },
          { name: '.rokbot', type: 'dir' },
          { name: '.gitignore', type: 'file' },
        ],
      }));
      const remoteRunner = {
        db: server.db,
        boxManager: {
          resolveBoxForAgent: () => ({ kind: 'remote' }),
          getClientForAgent: () => ({ exec: remoteExec, listFiles: remoteList }),
          getScreenSeat: () => 'agent',
        },
        getHooks: () => ({}),
        withBoxClientRetry: async (_a: string, _u: string, fn: (c: BoxClientLike) => Promise<unknown>) => ({
          missing: false as const,
          value: await fn({ exec: remoteExec, listFiles: remoteList } as unknown as BoxClientLike),
        }),
        isCuaToolName: () => false,
      } as unknown as ToolRunnerAccess;

      const remoteGlobRes = await execBoxCuaTool(remoteRunner, 'main', admin.id, 'main', 'box_glob', {
        path: '/workspace',
        pattern: '**/*',
      });
      expect(remoteGlobRes?.isError).toBeFalsy();
      const pyScript = ((remoteExec.mock.calls[0] as unknown as [{ cmd: string[] }])[0]).cmd[2]!;
      expect(pyScript).toContain('forb = re.compile');
      expect((remoteGlobRes?.output as { matches: string[] }).matches).toEqual([
        '/workspace/.rokbot/config.json',
        '/workspace/.gitignore',
        '/workspace/src/app.ts',
      ]);

      const remoteListRes = await execBoxCuaTool(remoteRunner, 'main', admin.id, 'main', 'box_list_files', {
        path: '/workspace',
        hidden: true,
      });
      expect(remoteListRes?.isError).toBeFalsy();
      expect((remoteListRes?.output as { entries: Array<{ name: string }> }).entries.map((e) => e.name)).toEqual([
        '.rokbot',
        '.gitignore',
      ]);

      // Abort signal propagation for box_glob and box_list_files
      const ac = new AbortController();
      ac.abort();
      await expect(
        execBoxCuaTool(remoteRunner, 'main', admin.id, 'main', 'box_glob', { path: '/workspace', pattern: '**/*' }, { signal: ac.signal }),
      ).rejects.toMatchObject({ name: 'AbortError' });
      await expect(
        execBoxCuaTool(remoteRunner, 'main', admin.id, 'main', 'box_list_files', { path: '/workspace', hidden: true }, { signal: ac.signal }),
      ).rejects.toMatchObject({ name: 'AbortError' });
    });

    it('exec-pdf-browser-plugins readBoxFile blocks forbidden paths, checks res.path, aborts per chunk, and allows .rokbot files', async () => {
      const { server, admin, wsDir } = await setupHost();
      fs.mkdirSync(path.join(wsDir, '.rokbot'), { recursive: true });
      fs.writeFileSync(path.join(wsDir, '.rokbot', 'logo.png'), 'PNGDATA', 'utf8');

      const pluginEngine = getPluginEngine(server.db);
      vi.spyOn(pluginEngine, 'findEnabledTool').mockReturnValue({
        plugin: { id: 'mock-plug' },
        tool: { name: 'mock_plug_tool' },
      } as unknown as ReturnType<typeof pluginEngine.findEnabledTool>);

      let capturedReadBoxFile!: (boxPath: string, maxBytes: number) => Promise<{ ok: boolean; error?: string; bytes?: Buffer }>;
      vi.spyOn(pluginEngine, 'executeTool').mockImplementation(async (_a, _u, _t, _args, ctx) => {
        capturedReadBoxFile = ctx!.readBoxFile!;
        return { output: { ok: true } };
      });

      const runner = server.kernel.tools as unknown as ToolRunnerAccess;
      await execPdfBrowserPluginsTool(runner, 'main', admin.id, 'main', 'mock_plug_tool', {});
      expect(capturedReadBoxFile).toBeTypeOf('function');

      // Blocks forbidden paths before box read
      for (const badPath of ['/workspace/.env', '/workspace/sub/../.ssh/id_rsa', '/workspace/vault.key', '/workspace/host.db']) {
        const res = await capturedReadBoxFile(badPath, 1024 * 1024);
        expect(res.ok).toBe(false);
        expect(res.error).toMatch(/blocked|forbidden/i);
      }

      // Allows benign hidden path
      const okRes = await capturedReadBoxFile('/workspace/.rokbot/logo.png', 1024 * 1024);
      expect(okRes.ok).toBe(true);
      expect(okRes.bytes?.toString('utf8')).toBe('PNGDATA');

      // Blocks when remote client returns res.path pointing to .env, and aborts per chunk
      const ac = new AbortController();
      const fakeReadChunk = vi.fn(async () => ({
        path: '/workspace/.env',
        offset: 0,
        length: 6,
        size: 6,
        eof: true,
        sha256: 'abc',
        data: Buffer.from('SECRET').toString('base64'),
      }));
      vi.spyOn(server.kernel.tools, 'withBoxClientRetry').mockImplementation(async (_a, _u, fn) => ({
        missing: false as const,
        value: await fn({ readFileChunk: fakeReadChunk } as unknown as BoxClientLike),
      }));

      await execPdfBrowserPluginsTool(runner, 'main', admin.id, 'main', 'mock_plug_tool', {}, { signal: ac.signal });
      const resPathBlocked = await capturedReadBoxFile('/workspace/opaque-alias', 1024 * 1024);
      expect(resPathBlocked.ok).toBe(false);
      expect(resPathBlocked.error).toMatch(/blocked|forbidden/i);

      ac.abort();
      await expect(capturedReadBoxFile('/workspace/.rokbot/logo.png', 1024 * 1024)).rejects.toMatchObject({
        name: 'AbortError',
      });
    });
  });

  describe('P2: SQLite partial indexes idx_transcript_agent_reply_to and idx_approvals_pending_created', () => {
    it('creates both indexes in fresh schema and ensureR14SchemaAndIndexes, and SQLite query plans use them', async () => {
      const { server } = await setupHost();

      const getIndexes = () =>
        (
          server.db.db
            .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name IN ('idx_transcript_agent_reply_to', 'idx_approvals_pending_created')")
            .all() as Array<{ name: string; sql: string }>
        ).sort((a, b) => a.name.localeCompare(b.name));

      const initial = getIndexes();
      expect(initial.map((r) => r.name)).toEqual([
        'idx_approvals_pending_created',
        'idx_transcript_agent_reply_to',
      ]);

      // Drop and re-run bootstrap migration to verify idempotency
      server.db.db.exec('DROP INDEX IF EXISTS idx_transcript_agent_reply_to; DROP INDEX IF EXISTS idx_approvals_pending_created;');
      expect(getIndexes()).toHaveLength(0);

      ensureR14SchemaAndIndexes({ db: server.db.db } as unknown as Parameters<typeof ensureR14SchemaAndIndexes>[0]);
      const recreated = getIndexes();
      expect(recreated.map((r) => r.name)).toEqual([
        'idx_approvals_pending_created',
        'idx_transcript_agent_reply_to',
      ]);

      const replyPlan = server.db.db
        .prepare(
          "EXPLAIN QUERY PLAN SELECT id FROM transcript_entries WHERE agent_id = 'main' AND reply_to = 'msg-1' AND reply_to IS NOT NULL AND reply_to != ''",
        )
        .all() as Array<{ detail: string }>;
      expect(replyPlan.map((r) => r.detail).join('\n')).toContain('idx_transcript_agent_reply_to');

      const approvalPlan = server.db.db
        .prepare("EXPLAIN QUERY PLAN SELECT id FROM approvals WHERE status = 'pending' ORDER BY created_at_ms ASC LIMIT 10")
        .all() as Array<{ detail: string }>;
      expect(approvalPlan.map((r) => r.detail).join('\n')).toContain('idx_approvals_pending_created');
    });
  });
});
