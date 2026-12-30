import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { createHostServer } from '../src/server/app.js';
import { TurnAttachments } from '../src/kernel/turn-attachments.js';
import { resolveTtsEndpointUrl } from '../src/server/voice-synthesis.js';
import { transcribeAudioDirect } from '../src/server/external-services/stt.js';
import { createOpenAiChatProvider } from '../src/kernel/providers/openai-chat.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  while (cleanups.length) {
    await cleanups.pop()!();
  }
});

function createTempHost(opts?: { forceDemoLlm?: boolean }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-mbp-host-'));
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const server = createHostServer({
    dataDir: dir,
    port: 0,
    forceDemoLlm: opts?.forceDemoLlm ?? true,
    boxMode: 'host',
    hostBoxWorkspaceDir: workspace,
  });
  cleanups.push(async () => {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const { id: userId } = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  server.db.setHostSettings(userId, 'admin', { localToolPermission: 'always' });
  return { dir, workspace, server, userId };
}

describe('MBP Host-mode real scenarios & edge fixes', () => {
  it('handles out-of-order uploadChunk requests and distinct equal-length Chinese filenames', async () => {
    const { workspace, server, userId } = createTempHost();
    await server.start(false);

    // Out-of-order chunk upload: tail chunk arrives first, head chunk arrives last
    const uploadId = 'ooo-upload-1';
    const fullPayload = Buffer.from('hello-part-1|hello-part-2-final', 'utf8');
    const mid = 12;
    const tailRes = server.attachments.uploadChunk({
      agentId: 'main',
      userId,
      uploadId,
      filename: '报告.txt',
      offset: mid,
      totalSize: fullPayload.length,
      bytesBase64: fullPayload.subarray(mid).toString('base64'),
    });
    expect(tailRes.committedPath).toBeUndefined();

    const headRes = server.attachments.uploadChunk({
      agentId: 'main',
      userId,
      uploadId,
      filename: '报告.txt',
      offset: 0,
      totalSize: fullPayload.length,
      bytesBase64: fullPayload.subarray(0, mid).toString('base64'),
    });
    expect(headRes.committedPath).toBeTruthy();
    expect(fs.readFileSync(headRes.committedPath!, 'utf8')).toBe(fullPayload.toString('utf8'));

    // Second equal-length Chinese file + duplicate ASCII report.txt collision guard
    const second = server.attachments.uploadSingle(
      'main',
      userId,
      '截图.txt',
      Buffer.from('second-file-content').toString('base64'),
    );
    const repA = server.attachments.uploadSingle('main', userId, 'report.txt', Buffer.from('ascii-A').toString('base64'));
    const repB = server.attachments.uploadSingle('main', userId, 'report.txt', Buffer.from('ascii-B').toString('base64'));
    const turnAtt = new TurnAttachments({
      db: server.db,
      boxManager: server.boxManager,
      attachments: server.attachments,
    });
    const synced = await turnAtt.syncTurnAttachmentsToBox('main', [
      { id: 'att-1', seq: 1, timestamp: new Date().toISOString(), kind: 'user-attachment', file_path: headRes.committedPath!, file_name: '报告.txt' },
      { id: 'att-2', seq: 2, timestamp: new Date().toISOString(), kind: 'user-attachment', file_path: second.path, file_name: '截图.txt' },
      { id: 'att-3', seq: 3, timestamp: new Date().toISOString(), kind: 'user-attachment', file_path: repA.path, file_name: 'report.txt' },
      { id: 'att-4', seq: 4, timestamp: new Date().toISOString(), kind: 'user-attachment', file_path: repB.path, file_name: 'report.txt' },
    ] as never);
    expect(synced).toHaveLength(4);
    expect(new Set(synced.map((s) => s.boxPath)).size).toBe(4);
    const byHost = new Map(synced.map((s) => [s.hostPath, s]));
    const client = server.boxManager.getClientForAgent('main')!;
    const read1 = await client.readFileChunk(byHost.get(headRes.committedPath!)!.boxPath, 0, 1024);
    const read2 = await client.readFileChunk(byHost.get(second.path)!.boxPath, 0, 1024);
    const readA = await client.readFileChunk(byHost.get(repA.path)!.boxPath, 0, 1024);
    const readB = await client.readFileChunk(byHost.get(repB.path)!.boxPath, 0, 1024);
    expect(Buffer.from(read1.data ?? '', 'base64').toString('utf8')).toBe(fullPayload.toString('utf8'));
    expect(Buffer.from(read2.data ?? '', 'base64').toString('utf8')).toBe('second-file-content');
    expect(Buffer.from(readA.data ?? '', 'base64').toString('utf8')).toBe('ascii-A');
    expect(Buffer.from(readB.data ?? '', 'base64').toString('utf8')).toBe('ascii-B');
    expect(fs.existsSync(workspace)).toBe(true);
  });

  it('allows send_file via canonical realpath when dataDir sits behind a symlink alias on any OS', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-alias-host-'));
    const realDataDir = path.join(baseDir, 'real-data');
    const aliasDataDir = path.join(baseDir, 'alias-data');
    const workspace = path.join(baseDir, 'workspace');
    fs.mkdirSync(realDataDir, { recursive: true });
    fs.mkdirSync(workspace, { recursive: true });
    fs.symlinkSync(realDataDir, aliasDataDir, 'dir');

    const server = createHostServer({
      dataDir: aliasDataDir,
      port: 0,
      forceDemoLlm: true,
      boxMode: 'host',
      hostBoxWorkspaceDir: workspace,
    });
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(baseDir, { recursive: true, force: true });
    });
    const { id: userId } = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    server.db.setHostSettings(userId, 'admin', { localToolPermission: 'always' });
    await server.start(false);

    const agentDir = path.join(server.db.agentsDir, 'main', 'attachments');
    fs.mkdirSync(agentDir, { recursive: true });
    const targetFile = path.join(agentDir, 'alias-test.bin');
    fs.writeFileSync(targetFile, 'canonical-payload');
    const canonicalPath = fs.realpathSync(targetFile);
    expect(canonicalPath.startsWith(fs.realpathSync(realDataDir))).toBe(true);

    const res = await server.kernel.tools.execute('main', userId, 'send_file', {
      path: canonicalPath,
      name: 'alias-test.bin',
    });
    expect(res.isError).toBeFalsy();
    expect((res.output as { ok?: boolean; sizeBytes?: number }).ok).toBe(true);
  });

  it('allows send_file on macOS canonical realpath inside agent storage while blocking cross-agent & symlinks', async () => {
    const { dir, server, userId } = createTempHost();
    await server.start(false);

    const agentDir = path.join(server.db.agentsDir, 'main', 'attachments');
    fs.mkdirSync(agentDir, { recursive: true });
    const targetFile = path.join(agentDir, 'canonical-test.bin');
    fs.writeFileSync(targetFile, 'canonical-payload');
    const canonicalPath = fs.realpathSync(targetFile);

    const res = await server.kernel.tools.execute('main', userId, 'send_file', {
      path: canonicalPath,
      name: 'canonical-test.bin',
    });
    expect(res.isError).toBeFalsy();
    expect((res.output as { ok?: boolean; sizeBytes?: number }).ok).toBe(true);
    expect((res.output as { sizeBytes?: number }).sizeBytes).toBe(17);

    // Cross-agent file still blocked
    const otherDir = path.join(server.db.agentsDir, 'other-bot', 'attachments');
    fs.mkdirSync(otherDir, { recursive: true });
    const otherFile = path.join(otherDir, 'secret.txt');
    fs.writeFileSync(otherFile, 'nope');
    const crossRes = await server.kernel.tools.execute('main', userId, 'send_file', {
      path: fs.realpathSync(otherFile),
    });
    expect(crossRes.isError).toBe(true);

    // Symlink inside agent storage still blocked
    const outsideFile = path.join(dir, 'outside.txt');
    fs.writeFileSync(outsideFile, 'outside');
    const linkPath = path.join(agentDir, 'evil-link.txt');
    fs.symlinkSync(outsideFile, linkPath);
    const linkRes = await server.kernel.tools.execute('main', userId, 'send_file', {
      path: linkPath,
    });
    expect(linkRes.isError).toBe(true);
  });

  it('guards TTS default endpoint outside Docker and supports mobile opus/3gpp STT MIME mapping', async () => {
    vi.stubEnv('VITEST', '');
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('ROKBOT_TTS_URL', '');
    vi.stubEnv('KUBERNETES_SERVICE_HOST', '');
    vi.stubEnv('ROKBOT_IN_DOCKER', '');
    if (!fs.existsSync('/.dockerenv')) {
      expect(resolveTtsEndpointUrl()).toBeNull();
    }
    vi.stubEnv('ROKBOT_IN_DOCKER', '1');
    expect(resolveTtsEndpointUrl()).toBe('http://host.docker.internal:5050/v1/audio/speech');

    let capturedFilename = '';
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const form = init?.body as FormData;
      const entry = form.get('file') as File | null;
      capturedFilename = entry?.name ?? '';
      return new Response(JSON.stringify({ text: '测试语音' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    const res = await transcribeAudioDirect(
      { enabled: true, endpoint: 'https://stt.example.com/v1/audio/transcriptions', apiKey: 'k', model: 'whisper-1' },
      { audio: Buffer.from('OggS'), mimeType: 'audio/opus', fetchImpl: fetchMock as never },
    );
    expect(res.ok).toBe(true);
    expect(capturedFilename).toBe('recording.opus');
    const res3gpp = await transcribeAudioDirect(
      { enabled: true, endpoint: 'https://stt.example.com/v1/audio/transcriptions', apiKey: 'k', model: 'whisper-1' },
      { audio: Buffer.from('3gp'), mimeType: 'audio/3gpp', fetchImpl: fetchMock as never },
    );
    expect(res3gpp.ok).toBe(true);
    expect(capturedFilename).toBe('recording.3gp');

    // HTTP /local/audio/transcriptions route preserves omitted-filename MIME extension mapping
    const seenFilenames: string[] = [];
    const sttSrv = http.createServer(async (req, resMock) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString('latin1');
      const m = /filename="([^"]+)"/.exec(raw);
      if (m) seenFilenames.push(m[1]!);
      resMock.writeHead(200, { 'Content-Type': 'application/json' });
      resMock.end(JSON.stringify({ text: 'ok' }));
    });
    await new Promise<void>((r) => sttSrv.listen(0, '127.0.0.1', () => r()));
    cleanups.push(() => new Promise<void>((r) => sttSrv.close(() => r())));
    const sttPort = (sttSrv.address() as { port: number }).port;

    const { server } = createTempHost();
    fs.writeFileSync(
      path.join(server.db.dataDir, 'speech.json'),
      JSON.stringify({ enabled: true, endpoint: `http://127.0.0.1:${sttPort}/v1/audio/transcriptions`, apiKey: 'k', model: 'whisper-1' }),
    );
    await server.start(false);
    const { token } = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'stt-mime-test' });
    for (const mimeType of ['audio/opus', 'audio/3gpp']) {
      const sttResp = await fetch(`${server.url}/local/audio/transcriptions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ audioBase64: Buffer.from('OggS').toString('base64'), mimeType }),
      });
      expect(sttResp.status).toBe(200);
    }
    expect(seenFilenames).toEqual(['recording.opus', 'recording.3gp']);
  });

  it('closes EndVoiceCall session promptly when no farewell audio is playing', async () => {
    const { server, userId } = createTempHost();
    await server.start(false);
    const { token } = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'mbp-test' });
    const sessRes = await fetch(`${server.url}/local/voice/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'main' }),
    });
    expect(sessRes.status).toBe(200);
    const sess = (await sessRes.json()) as { callId: string; websocketUrl: string; clientSecret: string };
    const ws = new WebSocket(sess.websocketUrl, [`xai-client-secret.${sess.clientSecret}`]);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

    const closed = new Promise<number>((resolve) => {
      ws.once('close', (code) => resolve(code));
    });
    const t0 = Date.now();
    const res = await server.kernel.tools.execute('main', userId, 'EndVoiceCall', {
      reason: 'done',
    });
    expect(res.isError).toBeFalsy();
    const code = await closed;
    const elapsed = Date.now() - t0;
    expect(code).toBe(1000);
    expect(elapsed).toBeLessThan(2000);
  });

  it('preserves ordered OpenAI chat tool calls and trailing extra_content metadata', async () => {
    const encoder = new TextEncoder();
    const sseBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              id: 'chat-1',
              choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_a', function: { name: 'box_read_file', arguments: '{"path":"a.ts"}' } }] }, finish_reason: null }],
            })}\n\n`,
          ),
        );
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              id: 'chat-1',
              choices: [{
                index: 0,
                delta: {
                  tool_calls: [
                    { index: 0, extra_content: { google: { thought_signature: 'sig-0' } } },
                    { index: 1, id: 'call_b', function: { name: 'box_read_file', arguments: '{"path":"b.ts"}' } },
                  ],
                },
                finish_reason: null,
              }],
            })}\n\n`,
          ),
        );
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              id: 'chat-1',
              choices: [{ index: 0, delta: {}, finish_reason: null }],
            })}\n\ndata: [DONE]\n\n`,
          ),
        );
        controller.close();
      },
    });
    const provider = createOpenAiChatProvider(
      { id: 'mock-oa', name: 'MockOA', apiFormat: 'openai', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k' },
      (async () => new Response(sseBody, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })) as never,
    );
    const seenCalls: Array<{ id: string; path: string; sig?: string }> = [];
    let stopReason: string | undefined;
    for await (const ev of provider.stream({ model: 'mock', messages: [{ role: 'user', content: 'hi' }] })) {
      if (ev.type === 'tool-call') {
        seenCalls.push({
          id: ev.call.id,
          path: String(ev.call.arguments.path),
          sig: (ev.call.extraContent as { google?: { thought_signature?: string } } | undefined)?.google?.thought_signature,
        });
      } else if (ev.type === 'done') {
        stopReason = ev.stopReason;
      }
    }
    expect(stopReason).toBe('tool_calls');
    expect(seenCalls).toEqual([
      { id: 'call_a', path: 'a.ts', sig: 'sig-0' },
      { id: 'call_b', path: 'b.ts', sig: undefined },
    ]);
  });

  it('returns verified workspacePath in ListAttachments without colliding and preserves supportsVision across partial config updates', async () => {
    const { server, userId } = createTempHost({ forceDemoLlm: false });
    await server.start(false);

    type ListedAttachmentsOutput = {
      attachments: Array<{ path: string; fileName: string; workspacePath?: string; workspaceSynced?: boolean }>;
      usageHint?: string;
    };
    const syncAttachments = (convId: string, tail: Array<Record<string, unknown>>) =>
      (server.kernel as unknown as { syncTurnAttachmentsToBox(agentId: string, entries: Array<Record<string, unknown>>): Promise<unknown> }).syncTurnAttachmentsToBox(
        convId,
        tail,
      );

    // Equal-size duplicate ASCII uploads via production kernel sync: overwrite invalidates the prior slot
    const dupA = server.attachments.uploadSingle('main', userId, 'report.txt', Buffer.from('equal-len-AAA', 'utf8').toString('base64'));
    const dupB = server.attachments.uploadSingle('main', userId, 'report.txt', Buffer.from('equal-len-BBB', 'utf8').toString('base64'));
    const syncedZh = server.attachments.uploadSingle('main', userId, '数据清单.txt', Buffer.from('item-1=42', 'utf8').toString('base64'));
    await syncAttachments('main', [
      { id: 'att-sync-dup', seq: 1, timestamp: new Date().toISOString(), kind: 'user-attachment', file_path: dupA.path, file_name: 'report.txt' },
      { id: 'att-sync-zh', seq: 2, timestamp: new Date().toISOString(), kind: 'user-attachment', file_path: syncedZh.path, file_name: '数据清单.txt' },
    ]);

    let listed = await server.kernel.tools.execute('main', userId, 'ListAttachments', { limit: 5 });
    expect(listed.isError).toBeFalsy();
    let out = listed.output as ListedAttachmentsOutput;
    expect(out.attachments.find((a) => a.path === dupA.path)?.workspaceSynced).toBe(true);
    expect(out.attachments.find((a) => a.path === dupB.path)?.workspaceSynced).toBe(false);
    expect(out.attachments.find((a) => a.path === dupB.path)?.workspacePath).toBeUndefined();
    const zhRow = out.attachments.find((a) => a.path === syncedZh.path);
    expect(zhRow?.workspaceSynced).toBe(true);
    expect(out.usageHint).toContain('workspacePath');

    // Now sync equal-size dupB (overwrites report.txt); dupA must no longer report workspaceSynced=true
    await syncAttachments('main', [
      { id: 'att-sync-dup-b', seq: 3, timestamp: new Date().toISOString(), kind: 'user-attachment', file_path: dupB.path, file_name: 'report.txt' },
    ]);
    listed = await server.kernel.tools.execute('main', userId, 'ListAttachments', { limit: 5 });
    out = listed.output as ListedAttachmentsOutput;
    expect(out.attachments.find((a) => a.path === dupB.path)?.workspaceSynced).toBe(true);
    expect(out.attachments.find((a) => a.path === dupA.path)?.workspaceSynced).toBe(false);

    // Re-syncing equal-size dupA (A -> B -> A) must invalidate prior syncMeta and re-upload A cleanly
    await syncAttachments('main', [
      { id: 'att-sync-dup-a2', seq: 4, timestamp: new Date().toISOString(), kind: 'user-attachment', file_path: dupA.path, file_name: 'report.txt' },
    ]);
    listed = await server.kernel.tools.execute('main', userId, 'ListAttachments', { limit: 5 });
    out = listed.output as ListedAttachmentsOutput;
    const reSyncedDupA = out.attachments.find((a) => a.path === dupA.path);
    expect(reSyncedDupA?.workspaceSynced).toBe(true);
    expect(out.attachments.find((a) => a.path === dupB.path)?.workspaceSynced).toBe(false);
    const readDupA = await server.kernel.tools.execute('main', userId, 'box_read_file', { path: reSyncedDupA!.workspacePath });
    expect(JSON.stringify(readDupA.output)).toContain('equal-len-AAA');

    // Equal-size workspace corruption or isolated worktree execution must invalidate workspaceSynced immediately
    const localClient = server.boxManager.getClientForAgent('main', userId) as unknown as { resolvePath(p: string): string } | null;
    expect(localClient).toBeTruthy();
    const fsModule = await import('node:fs');
    const syncedDiskPath = localClient!.resolvePath(reSyncedDupA!.workspacePath!);
    const originalDiskBuf = fsModule.readFileSync(syncedDiskPath);
    fsModule.writeFileSync(syncedDiskPath, 'equal-len-XXX', 'utf8');
    listed = await server.kernel.tools.execute('main', userId, 'ListAttachments', { limit: 5 });
    out = listed.output as ListedAttachmentsOutput;
    expect(out.attachments.find((a) => a.path === dupA.path)?.workspaceSynced).toBe(false);
    expect(out.attachments.find((a) => a.path === dupA.path)?.workspacePath).toBeUndefined();
    // Restore workspace bytes, verify isolatedWorktree omits workspaceSynced and skips false path hints
    fsModule.writeFileSync(syncedDiskPath, originalDiskBuf);
    listed = await server.kernel.tools.execute('main', userId, 'ListAttachments', { limit: 5 }, { isolatedWorktree: true });
    out = listed.output as ListedAttachmentsOutput;
    expect(out.attachments.every((a) => a.workspaceSynced === false && a.workspacePath === undefined)).toBe(true);

    // Box client error during lookup must degrade gracefully and preserve host attachments
    const origGetClient = server.boxManager.getClientForAgent.bind(server.boxManager);
    (server.boxManager as unknown as { getClientForAgent: (id: string, uid?: string) => unknown }).getClientForAgent = () => {
      throw new Error('workspace_unavailable');
    };
    listed = await server.kernel.tools.execute('main', userId, 'ListAttachments', { limit: 5 });
    expect(listed.isError).toBeFalsy();
    out = listed.output as ListedAttachmentsOutput;
    expect(out.attachments.length).toBeGreaterThan(0);
    expect(out.attachments.every((a) => a.workspaceSynced === false && a.workspacePath === undefined)).toBe(true);
    (server.boxManager as unknown as { getClientForAgent: typeof origGetClient }).getClientForAgent = origGetClient;

    // Late usageHint tool lookup failure must preserve host attachment listing without failing the tool call
    const origGetTools = server.kernel.tools.getToolsForAgent.bind(server.kernel.tools);
    (server.kernel.tools as unknown as { getToolsForAgent: (id: string, opts?: unknown) => unknown[] }).getToolsForAgent = () => {
      throw new Error('tool_catalog_unavailable');
    };
    listed = await server.kernel.tools.execute('main', userId, 'ListAttachments', { limit: 5 });
    expect(listed.isError).toBeFalsy();
    out = listed.output as ListedAttachmentsOutput;
    expect(out.attachments.find((a) => a.path === dupA.path)?.workspaceSynced).toBe(true);
    expect(out.usageHint).toBeUndefined();
    (server.kernel.tools as unknown as { getToolsForAgent: typeof origGetTools }).getToolsForAgent = origGetTools;

    // Box disabled must stop reporting cached workspacePath as synced
    const origBoxConfig = server.boxManager.getConfig();
    server.boxManager.updateConfig({ mode: 'none' });
    listed = await server.kernel.tools.execute('main', userId, 'ListAttachments', { limit: 5 });
    out = listed.output as ListedAttachmentsOutput;
    expect(out.attachments.every((a) => a.workspaceSynced === false && a.workspacePath === undefined)).toBe(true);
    expect(out.usageHint).toBeUndefined();
    server.boxManager.updateConfig(origBoxConfig);

    // Large >1 MiB cold fallback skips synchronous hashing when cache is absent, without crashing or falsely linking
    const bigAttachment = server.attachments.uploadSingle('main', userId, 'large.bin', Buffer.alloc(1_100_000, 0x61).toString('base64'));
    listed = await server.kernel.tools.execute('main', userId, 'ListAttachments', { limit: 5 });
    out = listed.output as ListedAttachmentsOutput;
    expect(out.attachments.find((a) => a.path === bigAttachment.path)?.workspaceSynced).toBe(false);

    const readViaBox = await server.kernel.tools.execute('main', userId, 'box_read_file', { path: zhRow!.workspacePath });
    expect(readViaBox.isError).toBeFalsy();
    expect(JSON.stringify(readViaBox.output)).toContain('item-1=42');

    // Genuine file-only workspace (box_write_file/box_edit_file, no box_exec) with >45 tools and ToolSearch denied preserves ## 12 & ## 14
    const bot = server.db.getAgentRecord('main')!;
    const catalogExtras = Array.from({ length: 48 }, (_, i) => ({ name: `extra_tool_${i}` }));
    const assembledNoSearch = server.kernel.prompts.assemble({
      role: 'parent',
      speaker: bot,
      conversation: bot,
      userId,
      boxMode: 'host',
      permittedTools: [
        { name: 'box_read_file' },
        { name: 'box_write_file' },
        { name: 'box_edit_file' },
        { name: 'CreateRoutine' },
        { name: 'emit_user_form' },
        ...catalogExtras,
      ],
    });
    expect(assembledNoSearch.prompt).not.toContain('## 11. Skills');
    expect(assembledNoSearch.prompt).toContain('## 12. Tasks & proactive routines');
    expect(assembledNoSearch.prompt).toContain('## 14. Decisions');

    // Normal large catalog: connector namesakes must not enable built-in delegation prose, while deferred browser & forms keep safety/decision rules
    const assembledLarge = server.kernel.prompts.assemble({
      role: 'parent',
      speaker: bot,
      conversation: bot,
      userId,
      boxMode: 'host',
      permittedTools: [
        { name: 'box_read_file' },
        { name: 'oasis_browse' },
        { name: 'emit_user_form' },
        { name: 'CreateRoutine' },
        { name: 'DispatchWorkerTask', source: 'connector' },
        ...catalogExtras,
      ],
    });
    expect(assembledLarge.prompt).not.toContain('## 16. Delegation');
    expect(assembledLarge.prompt).toContain('## Browser');
    expect(assembledLarge.prompt).toContain('## 12. Tasks & proactive routines');
    expect(assembledLarge.prompt).toContain('## 14. Decisions');

    // Explicit supportsVision blocks mismatched automation prefix sharing even when primary profile matches and automation failover is pinned
    server.router.updateConfig({
      version: 1,
      providers: [
        { id: 'p1', name: 'P1', apiFormat: 'openai', baseUrl: 'https://example.invalid/v1', apiKey: 'sk-test-1234567890' },
      ],
      profiles: [
        { id: 'prof-custom-vis', name: 'CustomVis', providerId: 'p1', model: 'custom-proprietary-v1', supportsVision: true, efforts: [], contextWindowTokens: 64000, summaryThresholdTokens: 48000 },
        { id: 'prof-no-vis', name: 'NoVis', providerId: 'p1', model: 'gpt-4o', supportsVision: false, efforts: [], contextWindowTokens: 64000, summaryThresholdTokens: 48000 },
        { id: 'prof-gpt4o-vis', name: 'Gpt4oVis', providerId: 'p1', model: 'gpt-4o', efforts: [], contextWindowTokens: 64000, summaryThresholdTokens: 48000 },
      ],
      defaultRoute: { profileId: 'prof-gpt4o-vis', effort: 'default', fallbacks: [{ profileId: 'prof-no-vis', effort: 'default' }] },
      botRoutes: {},
      botVoiceRoutes: {},
      scenarioRoutes: { automation: { profileId: 'prof-gpt4o-vis', effort: 'default', fallbacks: [] } },
    });
    (server.router as unknown as {
      pinnedCandidate: Map<string, { profileId: string; primaryProfileId: string; expiresAtMs: number }>;
    }).pinnedCandidate.set('main:automation', {
      profileId: 'prof-no-vis',
      primaryProfileId: 'prof-gpt4o-vis',
      expiresAtMs: Date.now() + 60_000,
    });
    const chatHistory = (server.kernel as unknown as {
      history: { canAutomationShareParentPrefix(convId: string, speaker: typeof bot, opts?: { userId?: string }): boolean };
    }).history;
    expect(chatHistory.canAutomationShareParentPrefix('main', bot, { userId })).toBe(false);

    server.router.updateConfig({
      version: 1,
      providers: [{ id: 'p1', name: 'P1', apiFormat: 'openai', baseUrl: 'https://example.invalid/v1', apiKey: 'sk-test-1234567890' }],
      profiles: [
        { id: 'prof-custom-vis', name: 'CustomVis', providerId: 'p1', model: 'custom-proprietary-v1', supportsVision: true, efforts: [], contextWindowTokens: 64000, summaryThresholdTokens: 48000 },
        { id: 'prof-no-vis', name: 'NoVis', providerId: 'p1', model: 'gpt-4o', supportsVision: false, efforts: [], contextWindowTokens: 64000, summaryThresholdTokens: 48000 },
      ],
      defaultRoute: { profileId: 'prof-custom-vis', effort: 'default', fallbacks: [{ profileId: 'prof-no-vis', effort: 'default' }] },
      botRoutes: {},
      botVoiceRoutes: {},
      scenarioRoutes: {},
    });
    // Simulate admin modal rename omitting supportsVision
    server.router.updateConfig({
      version: 1,
      providers: [{ id: 'p1', name: 'P1', apiFormat: 'openai', baseUrl: 'https://example.invalid/v1', apiKey: 'sk-test-1234567890' }],
      profiles: [
        { id: 'prof-custom-vis', name: 'RenamedVis', providerId: 'p1', model: 'custom-proprietary-v1', efforts: [], contextWindowTokens: 64000, summaryThresholdTokens: 48000 },
        { id: 'prof-no-vis', name: 'RenamedNoVis', providerId: 'p1', model: 'gpt-4o', efforts: [], contextWindowTokens: 64000, summaryThresholdTokens: 48000 },
      ],
      defaultRoute: { profileId: 'prof-custom-vis', effort: 'default', fallbacks: [{ profileId: 'prof-no-vis', effort: 'default' }] },
      botRoutes: {},
      botVoiceRoutes: {},
      scenarioRoutes: {},
    });
    const cands = server.router.resolveCandidates('main');
    expect(cands[0]?.supportsVision).toBe(true);
    expect(cands[0]?.visionCapability).toBe('supported');
    expect(cands[1]?.supportsVision).toBe(false);
    expect(cands[1]?.visionCapability).toBe('unsupported');

    // Switching model or providerId on the same profile id without supportsVision clears stale inheritance
    server.router.updateConfig({
      version: 1,
      providers: [{ id: 'p1', name: 'P1', apiFormat: 'openai', baseUrl: 'https://example.invalid/v1', apiKey: 'sk-test-1234567890' }],
      profiles: [
        { id: 'prof-custom-vis', name: 'SwitchedModel', providerId: 'p1', model: 'another-model-v2', efforts: [], contextWindowTokens: 64000, summaryThresholdTokens: 48000 },
        { id: 'prof-no-vis', name: 'RenamedNoVis', providerId: 'p1', model: 'gpt-4o', efforts: [], contextWindowTokens: 64000, summaryThresholdTokens: 48000 },
      ],
      defaultRoute: { profileId: 'prof-custom-vis', effort: 'default', fallbacks: [{ profileId: 'prof-no-vis', effort: 'default' }] },
      botRoutes: {},
      botVoiceRoutes: {},
      scenarioRoutes: {},
    });
    expect(server.db.getModelConfigRow().config.profiles[0]?.supportsVision).toBeUndefined();
    const switchedCands = server.router.resolveCandidates('main');
    expect(switchedCands[0]?.supportsVision).toBe(false);
    expect(switchedCands[0]?.visionCapability).toBe('unknown');

    // Real BoxdClient endpoint/fork switches & A -> B -> A cross-fork overwrites invalidate syncMeta properly
    const { BoxdClient } = await import('../src/box/client/boxd.js');
    const origResolveBox = server.boxManager.resolveBoxForAgent.bind(server.boxManager);
    const origDefaultEp = server.boxManager.getDefaultEndpoint.bind(server.boxManager);
    let remoteEndpointUrl = 'http://127.0.0.1:17001';
    let remoteForkId: string | undefined;
    const remoteWrites: Array<{ endpointUrl: string; forkId: string; path: string; text: string }> = [];
    const mockBoxFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const urlStr = String(input);
      if (urlStr.endsWith('/v1/files/write')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { path: string; data: string };
        remoteWrites.push({
          endpointUrl: remoteEndpointUrl,
          forkId: remoteForkId ?? '',
          path: body.path,
          text: Buffer.from(body.data, 'base64').toString('utf8'),
        });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ exists: false }), { status: 200 });
    }) as typeof fetch;
    (server.boxManager as unknown as { getDefaultEndpoint: () => unknown }).getDefaultEndpoint = () => ({
      execBaseUrl: 'http://127.0.0.1:17000',
      windowBaseUrl: 'http://127.0.0.1:17000',
      token: 't',
    });
    (server.boxManager as unknown as { resolveBoxForAgent: (id: string) => unknown }).resolveBoxForAgent = () => ({
      kind: 'remote',
      mode: 'dedicated',
      boxId: 'box-remote-1',
      endpoint: { execBaseUrl: 'http://127.0.0.1:17000', windowBaseUrl: 'http://127.0.0.1:17000', token: 't' },
    });
    (server.boxManager as unknown as { getClientForAgent: () => unknown }).getClientForAgent = () =>
      new BoxdClient(
        { execBaseUrl: remoteEndpointUrl, windowBaseUrl: remoteEndpointUrl, token: 't' },
        mockBoxFetch,
        remoteForkId,
      );

    // 1. Endpoint-only change (forkId omitted) forces re-upload and unverified remote copies report workspaceSynced=false
    await syncAttachments('main', [
      { id: 'att-remote-ep1', seq: 5, timestamp: new Date().toISOString(), kind: 'user-attachment', file_path: dupA.path, file_name: 'report.txt' },
    ]);
    listed = await server.kernel.tools.execute('main', userId, 'ListAttachments', { limit: 5 });
    out = listed.output as ListedAttachmentsOutput;
    expect(out.attachments.every((a) => a.workspaceSynced === false && a.workspacePath === undefined)).toBe(true);
    remoteEndpointUrl = 'http://127.0.0.1:17002';
    await syncAttachments('main', [
      { id: 'att-remote-ep2', seq: 6, timestamp: new Date().toISOString(), kind: 'user-attachment', file_path: dupA.path, file_name: 'report.txt' },
    ]);
    expect(remoteWrites.filter((w) => w.endpointUrl === 'http://127.0.0.1:17001')).toHaveLength(1);
    expect(remoteWrites.filter((w) => w.endpointUrl === 'http://127.0.0.1:17002')).toHaveLength(1);

    // 2. Fork-only change on shared endpoint with A -> B -> A overwrite re-uploads A on final round-trip
    remoteEndpointUrl = 'http://127.0.0.1:17003';
    remoteForkId = 'fork-1';
    await syncAttachments('main', [
      { id: 'att-fork-a1', seq: 7, timestamp: new Date().toISOString(), kind: 'user-attachment', file_path: dupA.path, file_name: 'report.txt' },
    ]);
    remoteForkId = 'fork-2';
    await syncAttachments('main', [
      { id: 'att-fork-b', seq: 8, timestamp: new Date().toISOString(), kind: 'user-attachment', file_path: dupB.path, file_name: 'report.txt' },
    ]);
    remoteForkId = 'fork-1';
    await syncAttachments('main', [
      { id: 'att-fork-a2', seq: 9, timestamp: new Date().toISOString(), kind: 'user-attachment', file_path: dupA.path, file_name: 'report.txt' },
    ]);
    const ep3Writes = remoteWrites.filter((w) => w.endpointUrl === 'http://127.0.0.1:17003');
    expect(ep3Writes.map((w) => `${w.forkId}:${w.text}`)).toEqual([
      'fork-1:equal-len-AAA',
      'fork-2:equal-len-BBB',
      'fork-1:equal-len-AAA',
    ]);

    (server.boxManager as unknown as { resolveBoxForAgent: typeof origResolveBox }).resolveBoxForAgent = origResolveBox;
    (server.boxManager as unknown as { getDefaultEndpoint: typeof origDefaultEp }).getDefaultEndpoint = origDefaultEp;
    (server.boxManager as unknown as { getClientForAgent: typeof origGetClient }).getClientForAgent = origGetClient;
  });
});
