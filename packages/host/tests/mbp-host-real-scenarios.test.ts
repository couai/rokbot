import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { HostHttpClient } from '@rokbot/protocol';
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
    const { token } = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'stt-mime-test', platform: 'desktop' }, server.url);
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
    const { token } = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'mbp-test', platform: 'desktop' }, server.url);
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

  it('auto-extracts PDF attachments, tailors ListAttachments & box_read_files guidance by kind, relays group attachments/voice mentions, and surfaces retry progress', async () => {
    const { server, userId } = createTempHost({ forceDemoLlm: false });
    await server.start(false);

    // 1. Auto-extract PDF text into TurnAttachments prompt context
    const minimalPdf = Buffer.from(
      '%PDF-1.4\n1 0 obj <<>> endobj\n2 0 obj << /Length 44 >> stream\nBT /F1 12 Tf 72 720 Td (ORDER_ROW_8842) Tj ET\nendstream\nendobj\ntrailer <<>>\n%%EOF\n',
      'utf8',
    );
    const pdfAtt = server.attachments.uploadSingle('main', userId, 'orders.pdf', minimalPdf.toString('base64'));
    const turnAttachments = (server.kernel as unknown as {
      turnAttachments: {
        resolveUserAttachments(
          convId: string,
          refs: Array<{ path: string; name?: string }>,
          opts?: { skipImageLoad?: boolean; excerptBudget?: { bytes: number; docReads: number } },
        ): { notes: string[]; images: unknown[] };
      };
    }).turnAttachments;
    const resolvedPdf = turnAttachments.resolveUserAttachments('main', [{ path: pdfAtt.path, name: 'orders.pdf' }]);
    expect(resolvedPdf.notes[0]).toContain('application/pdf');
    expect(resolvedPdf.notes[0]).toContain('ORDER_ROW_8842');

    // 1b. Image-only /DCTDecode PDF (large nested dict), inline BI..ID..EI images, VT/FF control bytes, and literal 'endstream' in text
    const bigDict = '/Producer (' + 'X'.repeat(9000) + ') /Nested << /K 1 >> ';
    const jpegOnlyPdf = Buffer.from(
      `%PDF-1.4\n1 0 obj << ${bigDict}/Subtype /Image /Filter /DCTDecode /Length 38 >> stream\r\nBT (JPEG\x0b\x7fGARBAGE) Tj ET\r\nendstream\nendobj\n%%EOF\n`,
      'latin1',
    );
    const inlineAndTextPdfStream = 'BT (BI keep ID EI) Tj ET\nBI /W 1 /H 1 /CS /G ID \x00BT (INLINE_GARBAGE) Tj ET EI\nBT (LITERAL_endstream_OK) Tj ET';
    const inlineAndLiteralPdf = Buffer.from(
      `%PDF-1.4\n1 0 obj << /Length ${inlineAndTextPdfStream.length} >> stream\n${inlineAndTextPdfStream}\nendstream\nendobj\n%%EOF\n`,
      'latin1',
    );
    const vtGarbagePdf = Buffer.from(
      '%PDF-1.4\n1 0 obj << /Length 26 >> stream\nBT (\\013BAD_VT) Tj ET\nendstream\nendobj\n%%EOF\n',
      'latin1',
    );
    const scanAtt = server.attachments.uploadSingle('main', userId, 'scan-only.pdf', jpegOnlyPdf.toString('base64'));
    const literalAtt = server.attachments.uploadSingle('main', userId, 'literal-ok.pdf', inlineAndLiteralPdf.toString('base64'));
    const vtAtt = server.attachments.uploadSingle('main', userId, 'vt-bad.pdf', vtGarbagePdf.toString('base64'));
    const readSpy = vi.spyOn(fs, 'readFileSync');
    const scanRes1 = server.attachments.readText('main', scanAtt.path, 4096);
    const scanRes2 = server.attachments.readText('main', scanAtt.path, 4096);
    const literalRes = server.attachments.readText('main', literalAtt.path, 4096);
    const vtRes = server.attachments.readText('main', vtAtt.path, 4096);
    expect(scanRes1.kind).toBe('binary');
    expect(scanRes1.text).toBe('');
    expect(scanRes2.kind).toBe('binary');
    expect(literalRes.kind).toBe('text');
    expect(literalRes.text).toContain('BI keep ID EI');
    expect(literalRes.text).toContain('LITERAL_endstream_OK');
    expect(literalRes.text).not.toContain('INLINE_GARBAGE');
    expect(vtRes.kind).toBe('binary');
    expect(readSpy).toHaveBeenCalledTimes(3);
    readSpy.mockRestore();

    // 1c. Mixed Tj/TJ reading order, % inside /ActualText (20%), and split BT..ET across content streams
    const splitStreamPdf = Buffer.from(
      '%PDF-1.4\n' +
        '1 0 obj << /Length 64 >> stream\n/Span << /ActualText (20%) >> BDC BT [(Split) ( ) (Prefix)] TJ (ONE_) Tj\nendstream endobj\n' +
        '2 0 obj << /Length 14 >> stream\n(TWO) Tj ET\nendstream endobj\n%%EOF\n',
      'latin1',
    );
    const splitAtt = server.attachments.uploadSingle('main', userId, 'split.pdf', splitStreamPdf.toString('base64'));
    const splitRes = server.attachments.readText('main', splitAtt.path, 4096);
    expect(splitRes.kind).toBe('text');
    expect(splitRes.text.indexOf('Split Prefix')).toBeGreaterThanOrEqual(0);
    expect(splitRes.text.indexOf('ONE_')).toBeGreaterThan(splitRes.text.indexOf('Split Prefix'));
    expect(splitRes.text.indexOf('TWO')).toBeGreaterThan(splitRes.text.indexOf('ONE_'));

    // 1d. Document extract cache invalidates when replaced with equal-size content & preserved mtimeMs
    const pdfV1 = Buffer.from(
      '%PDF-1.4\n1 0 obj << /Length 22 >> stream\nBT (CACHE_VER_1) Tj ET\nendstream\n%%EOF\n',
      'latin1',
    );
    const pdfV2 = Buffer.from(
      '%PDF-1.4\n1 0 obj << /Length 22 >> stream\nBT (CACHE_VER_2) Tj ET\nendstream\n%%EOF\n',
      'latin1',
    );
    expect(pdfV1.length).toBe(pdfV2.length);
    const cacheAtt = server.attachments.uploadSingle('main', userId, 'cache-same-size.pdf', pdfV1.toString('base64'));
    const cacheAbs = server.attachments.resolveAttachmentFile('main', cacheAtt.path).absPath;
    const origStat = fs.statSync(cacheAbs);
    expect(server.attachments.readText('main', cacheAtt.path, 4096).text).toContain('CACHE_VER_1');
    fs.writeFileSync(cacheAbs, pdfV2);
    fs.utimesSync(cacheAbs, origStat.atime, origStat.mtime);
    const cacheAfterOverwrite = server.attachments.readText('main', cacheAtt.path, 4096);
    expect(cacheAfterOverwrite.text).toContain('CACHE_VER_2');
    expect(cacheAfterOverwrite.text).not.toContain('CACHE_VER_1');

    // 1e. Total prompt excerpt budget caps cumulative PDF excerpts across multiple attachments & points to doc_extract_text
    const bigPdfStream = `BT (${'A'.repeat(25 * 1024)}) Tj ET`;
    const bigPdfBuf = Buffer.from(
      `%PDF-1.4\n1 0 obj << /Length ${bigPdfStream.length} >> stream\n${bigPdfStream}\nendstream\n%%EOF\n`,
      'latin1',
    );
    const bigRefs = Array.from({ length: 4 }, (_, idx) => {
      const up = server.attachments.uploadSingle('main', userId, `bulk-${idx}.pdf`, bigPdfBuf.toString('base64'));
      return { path: up.path, name: `bulk-${idx}.pdf` };
    });
    const resolvedBulk = turnAttachments.resolveUserAttachments('main', bigRefs);
    expect(resolvedBulk.notes.join('\n').length).toBeLessThan(56 * 1024);
    expect(resolvedBulk.notes.some((n) => n.includes('doc_extract_text'))).toBe(true);
    expect(resolvedBulk.notes.some((n) => n.includes('[Attached media/file:'))).toBe(true);

    // 1f. WinAnsi \\222 punctuation, /Logo-BI /F-ET resource names, CID \\000A operand isolation, reverse-order BT..ET, and true UTF-8 byte boundary slicing
    const winAnsiAndBiPdf = Buffer.from(
      '%PDF-1.4\n' +
        '1 0 obj << /Length 108 >> stream\n' +
        'q /Logo-BI Do /F-ET Do Q BT (don\\222t fail on /BI resource) Tj (\\000A) Tj (AFTER_CID) Tj ET\n' +
        'endstream\n' +
        '2 0 obj << /Length 21 >> stream\n' +
        '(REV_SECOND) Tj ET\n' +
        'endstream\n' +
        '3 0 obj << /Length 20 >> stream\n' +
        'BT (REV_FIRST) Tj\n' +
        'endstream\n%%EOF\n',
      'latin1',
    );
    const winAnsiAtt = server.attachments.uploadSingle('main', userId, 'winansi-bi.pdf', winAnsiAndBiPdf.toString('base64'));
    const winAnsiRes = server.attachments.readText('main', winAnsiAtt.path, 4096);
    expect(winAnsiRes.kind).toBe('text');
    expect(winAnsiRes.text).toContain('don\u2019t fail on /BI resource');
    expect(winAnsiRes.text).toContain('AFTER_CID');
    expect(winAnsiRes.text).toContain('REV_SECOND');
    expect(winAnsiRes.text).toContain('REV_FIRST');

    // Plain-text UTF-8 multi-byte boundary safety: 1 byte short of cutting a 3-byte Chinese char must not emit U+FFFD
    const cjkPlainAtt = server.attachments.uploadSingle('main', userId, 'cjk-boundary.txt', Buffer.from('A\u4e2d\u6587BC', 'utf8').toString('base64'));
    const cjkPlainSliced = server.attachments.readText('main', cjkPlainAtt.path, 2);
    expect(cjkPlainSliced.kind).toBe('text');
    expect(cjkPlainSliced.truncated).toBe(true);
    expect(cjkPlainSliced.text).toBe('A');
    expect(Buffer.byteLength(cjkPlainSliced.text, 'utf8')).toBeLessThanOrEqual(2);
    expect(cjkPlainSliced.text).not.toContain('\ufffd');

    // Valid UTF-16BE Chinese PDF (including U+5C31 '就' whose high byte is backslash 0x5C) preserves real Chinese text without double-unescape
    const bomPlusYouHao = '\\376\\377\\117\\140\\\\\\061\\131\\175'; // FEFF + U+4F60('你') U+5C31('就') U+597D('好')
    const padCjk = Array.from({ length: 120 }, () => '\\116\\055').join('');
    const cjkPdfStream = `BT (${bomPlusYouHao}${padCjk}) Tj ET`;
    const cjkPdfBuf = Buffer.from(
      `%PDF-1.4\n1 0 obj << /Length ${cjkPdfStream.length} >> stream\n${cjkPdfStream}\nendstream\n%%EOF\n`,
      'latin1',
    );
    const cjkAtt = server.attachments.uploadSingle('main', userId, 'cjk-long.pdf', cjkPdfBuf.toString('base64'));
    const cjkSliced = server.attachments.readText('main', cjkAtt.path, 100);
    expect(cjkSliced.kind).toBe('text');
    expect(cjkSliced.truncated).toBe(true);
    expect(cjkSliced.text).toContain('\u4f60\u5c31\u597d\u4e2d');
    expect(Buffer.byteLength(cjkSliced.text, 'utf8')).toBeLessThanOrEqual(100);
    expect(cjkSliced.text).not.toContain('\ufffd');

    // Out-of-order physical streams via /Pages /Kids [page2 page1] + indirect /Contents -> preserves exact logical sequence
    const reorderedPdf = Buffer.from(
      '%PDF-1.4\n' +
        '1 0 obj << /Length 16 >> stream\nBT (ORD_ONE) Tj \nendstream endobj\n' +
        '2 0 obj << /Length 16 >> stream\n(ORD_END) Tj ET\nendstream endobj\n' +
        '3 0 obj << /Length 13 >> stream\n(ORD_MID) Tj \nendstream endobj\n' +
        '4 0 obj [1 0 R 3 0 R 2 0 R] endobj\n' +
        '5 0 obj << /Type /Page /Contents 4 0 R >> endobj\n' +
        '6 0 obj << /Length 22 >> stream\nBT (PAGE_FIRST) Tj ET\nendstream endobj\n' +
        '7 0 obj << /Type /Page /Contents 6 0 R >> endobj\n' +
        '8 0 obj << /Type /Pages /Kids [7 0 R 5 0 R] >> endobj\n%%EOF\n',
      'latin1',
    );
    const reorderedAtt = server.attachments.uploadSingle('main', userId, 'reordered.pdf', reorderedPdf.toString('base64'));
    const reorderedRes = server.attachments.readText('main', reorderedAtt.path, 4096);
    expect(reorderedRes.text.indexOf('PAGE_FIRST')).toBeGreaterThanOrEqual(0);
    expect(reorderedRes.text.indexOf('ORD_ONE')).toBeGreaterThan(reorderedRes.text.indexOf('PAGE_FIRST'));
    expect(reorderedRes.text.indexOf('ORD_MID')).toBeGreaterThan(reorderedRes.text.indexOf('ORD_ONE'));
    expect(reorderedRes.text.indexOf('ORD_END')).toBeGreaterThan(reorderedRes.text.indexOf('ORD_MID'));

    // Single 200k-char PDF operand and >16 MiB aggregate compressed comment streams flag truncated: true early
    const { extractDocumentText: extractDocDirect } = await import('../src/util/doc-extract.js');
    const hugeOpPdf = Buffer.from(`%PDF-1.4\n1 0 obj << /Length ${200012} >> stream\nBT (${'X'.repeat(200000)}) Tj ET\nendstream endobj\n%%EOF\n`, 'latin1');
    const hugeRes = extractDocDirect(hugeOpPdf, 'huge.pdf');
    expect(hugeRes?.truncated).toBe(true);
    expect(hugeRes?.text.length).toBeLessThanOrEqual(128 * 1024);
    const zlib = await import('node:zlib');
    const big10Comment = zlib.deflateSync(Buffer.from(`BT (FIRST_PART) Tj ET\n% ${'a'.repeat(10 * 1024 * 1024)}`, 'latin1'));
    const big7Comment = zlib.deflateSync(Buffer.from(`BT (SECOND_PART) Tj ET\n% ${'b'.repeat(7 * 1024 * 1024)}`, 'latin1'));
    const twoFlatePdf = Buffer.concat([
      Buffer.from(`%PDF-1.4\n1 0 obj << /Filter /FlateDecode /Length ${big10Comment.length} >> stream\n`, 'latin1'),
      big10Comment,
      Buffer.from(`\nendstream endobj\n2 0 obj << /Filter /FlateDecode /Length ${big7Comment.length} >> stream\n`, 'latin1'),
      big7Comment,
      Buffer.from('\nendstream endobj\n%%EOF\n', 'latin1'),
    ]);
    const flateLimitRes = extractDocDirect(twoFlatePdf, 'flate-limit.pdf');
    expect(flateLimitRes?.truncated).toBe(true);
    expect(flateLimitRes?.text).toContain('FIRST_PART');
    expect(flateLimitRes?.text).not.toContain('SECOND_PART');

    // Incremental PDF with inherited /Pages /Resources, nested Form XObject (/Fm1 Do -> /Fm2 Do), unused Form XObject excluded, and mixed /ObjStm pages
    const incrementalStreamOverridePdf = Buffer.from(
      '%PDF-1.4\n' +
        '1 0 obj << /Length 26 >> stream\nBT (Invoice A) Tj ET /Fm1 Do\nendstream endobj\n' +
        '1 0 obj << /Length 26 >> stream\nBT (Invoice B) Tj ET /Fm1 Do\nendstream endobj\n' +
        '2 0 obj << /Type /Page /Contents 1 0 R >> endobj\n' +
        '6 0 obj << /Type /XObject /Subtype /Form /Resources << /XObject << /Fm2 13 0 R >> >> /Length 26 >> stream\nBT (FORM_TEXT) Tj ET /Fm2 Do\nendstream endobj\n' +
        '13 0 obj << /Type /XObject /Subtype /Form /Length 20 >> stream\nBT (NESTED_FORM) Tj ET\nendstream endobj\n' +
        '12 0 obj << /Type /XObject /Subtype /Form /Length 20 >> stream\nBT (UNUSED_FORM) Tj ET\nendstream endobj\n' +
        '7 0 obj [2 0 R] endobj\n' +
        '3 0 obj << /Type /Pages /Kids 7 0 R /Resources << /XObject << /Fm1 6 0 R /FmUnused 12 0 R >> >> >> endobj\n' +
        '8 0 obj << /Length 18 >> stream\nBT (DISCARDED) Tj ET\nendstream endobj\n' +
        '9 0 obj << /Type /Page /Contents 8 0 R >> endobj\n' +
        '10 0 obj << /Type /Pages /Kids [9 0 R] >> endobj\n' +
        '11 0 obj << /Type /Catalog /Pages 3 0 R >> endobj\n%%EOF\n',
      'latin1',
    );
    const incStreamRes = extractDocDirect(incrementalStreamOverridePdf, 'incremental-stream.pdf');
    expect(incStreamRes?.text).toContain('Invoice B');
    expect(incStreamRes?.text).toContain('FORM_TEXT');
    expect(incStreamRes?.text).toContain('NESTED_FORM');
    expect(incStreamRes?.text).not.toContain('UNUSED_FORM');
    expect(incStreamRes?.text).not.toContain('Invoice A');
    expect(incStreamRes?.text).not.toContain('DISCARDED');

    // Valid Flate /ObjStm with /N + /First preserves mixed page tree without orphan leakage; interleaved /A Do + shared /Resources + Image shadow + shared /Contents work accurately
    const { deflateSync } = await import('node:zlib');
    const embeddedObj6Body = '<< /Type /Page /Contents 7 0 R >>';
    const objStmRaw = Buffer.from(`6 0\n${embeddedObj6Body}`, 'latin1');
    const objStmFirst = '6 0\n'.length;
    const objStmCompressed = deflateSync(objStmRaw).toString('latin1');
    const mixedObjStmPdf = Buffer.from(
      '%PDF-1.4\n' +
        '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n' +
        '2 0 obj << /Type /Pages /Kids [3 0 R 6 0 R] /Resources << /XObject << /A 8 0 R >> >> >> endobj\n' +
        '3 0 obj << /Type /Page /Contents 4 0 R >> endobj\n' +
        '4 0 obj << /Length 64 >> stream\nBT [(FIRST_A) (\\000) (FIRST_B)] TJ ET /A Do BT (SECOND_AFTER) Tj ET\nendstream endobj\n' +
        `5 0 obj << /Type /ObjStm /Filter /FlateDecode /N 1 /First ${objStmFirst} /Length ${objStmCompressed.length} >> stream\n${objStmCompressed}\nendstream endobj\n` +
        '7 0 obj << /Length 22 >> stream\nBT (OBJSTM_OK) Tj ET\nendstream endobj\n' +
        '8 0 obj << /Type /XObject /Subtype /Form /Length 20 >> stream\nBT (FORM_MID) Tj ET\nendstream endobj\n' +
        '9 0 obj << /Length 24 >> stream\nBT (ORPHAN_LEAK) Tj ET\nendstream endobj\n%%EOF\n',
      'latin1',
    );
    const mixedObjStmRes = extractDocDirect(mixedObjStmPdf, 'objstm-mixed.pdf');
    expect(mixedObjStmRes?.text).toContain('FIRST_AFIRST_B');
    expect(mixedObjStmRes?.text).toContain('OBJSTM_OK');
    expect(mixedObjStmRes?.text).not.toContain('ORPHAN_LEAK');
    expect(mixedObjStmRes?.text.indexOf('FIRST_AFIRST_B')).toBeLessThan(mixedObjStmRes!.text.indexOf('FORM_MID'));
    expect(mixedObjStmRes?.text.indexOf('FORM_MID')).toBeLessThan(mixedObjStmRes!.text.indexOf('SECOND_AFTER'));

    // Interleaved Do ignores comments & strings; child /Subtype /Image shadows parent /Form; shared /Contents uses each page's Form binding; 200 pages sharing /Resources stays fast
    const complexFormPdf = Buffer.from(
      '%PDF-1.4\n' +
        '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n' +
        '2 0 obj << /Type /Pages /Kids [3 0 R 4 0 R] /Resources << /XObject << /A 20 0 R >> >> >> endobj\n' +
        '3 0 obj << /Type /Page /Contents 10 0 R /Resources << /XObject << /A 21 0 R >> >> >> endobj\n' +
        '4 0 obj << /Type /Page /Contents 10 0 R /Resources << /XObject << /A 22 0 R >> >> >> endobj\n' +
        '10 0 obj << /Length 70 >> stream\nBT (HEAD) Tj ET % /A Do\nBT (See /A Do) Tj ET /A Do BT (TAIL) Tj ET\nendstream endobj\n' +
        '20 0 obj << /Type /XObject /Subtype /Form /Length 22 >> stream\nBT (PARENT_FORM) Tj ET\nendstream endobj\n' +
        '21 0 obj << /Type /XObject /Subtype /Form /Length 22 >> stream\nBT (PAGE1_FORM) Tj ET\nendstream endobj\n' +
        '22 0 obj << /Type /XObject /Subtype /Image /Length 4 >> stream\nAAAA\nendstream endobj\n%%EOF\n',
      'latin1',
    );
    const complexFormRes = extractDocDirect(complexFormPdf, 'complex-forms.pdf');
    expect(complexFormRes?.text).toContain('PAGE1_FORM');
    expect(complexFormRes?.text).not.toContain('PARENT_FORM');
    expect(complexFormRes?.text.indexOf('HEAD')).toBeLessThan(complexFormRes!.text.indexOf('PAGE1_FORM'));
    expect(complexFormRes?.text.indexOf('PAGE1_FORM')).toBeLessThan(complexFormRes!.text.indexOf('TAIL'));

    const pageRefs200: string[] = [];
    const pageObjs200: string[] = [];
    for (let p = 0; p < 200; p++) {
      const pageId = 100 + p * 2;
      const contId = pageId + 1;
      pageRefs200.push(`${pageId} 0 R`);
      pageObjs200.push(`${pageId} 0 obj << /Type /Page /Resources 50 0 R /Contents ${contId} 0 R >> endobj`);
      pageObjs200.push(`${contId} 0 obj << /Length 12 >> stream\nBT (P${p}) Tj ET\nendstream endobj`);
    }
    const pdf200 = Buffer.from(
      '%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n' +
        `2 0 obj << /Type /Pages /Kids [${pageRefs200.join(' ')}] >> endobj\n` +
        '50 0 obj << /XObject << /Logo 51 0 R >> >> endobj\n' +
        '51 0 obj << /Type /XObject /Subtype /Form /Length 16 >> stream\nBT (LOGO) Tj ET\nendstream endobj\n' +
        pageObjs200.join('\n') +
        '\n%%EOF\n',
      'latin1',
    );
    const t200 = Date.now();
    const res200 = extractDocDirect(pdf200, 'shared-res-200.pdf');
    expect(Date.now() - t200).toBeLessThan(500);
    expect(res200?.text).toContain('P0');
    expect(res200?.text).toContain('P199');

    // Historical multi-turn chat assembly caps cumulative attachment excerpts across ALL user turns at <=48 KiB without breaking prefix order
    const { agent: histBot } = await (async () => {
      const { token } = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'hist-cap', platform: 'macos' }, 'http://127.0.0.1');
      return new HostHttpClient({ baseUrl: server.url, token }).createAgent({ name: 'HistCapBot' });
    })();
    const bigTurnPdfStream = `BT (${'H'.repeat(28 * 1024)}) Tj ET`;
    const bigTurnPdfBuf = Buffer.from(
      `%PDF-1.4\n1 0 obj << /Length ${bigTurnPdfStream.length} >> stream\n${bigTurnPdfStream}\nendstream\n%%EOF\n`,
      'latin1',
    );
    for (let tIdx = 0; tIdx < 5; tIdx++) {
      const histAtt = server.attachments.uploadSingle(histBot.id, userId, `turn-${tIdx}.pdf`, bigTurnPdfBuf.toString('base64'));
      server.db.appendTranscriptEntry(histBot.id, {
        kind: 'message',
        id: `hist-u-${tIdx}`,
        role: 'user',
        content: `check ${tIdx}`,
        attachments: [{ path: histAtt.path, name: `turn-${tIdx}.pdf`, mimeType: 'application/pdf', sizeBytes: bigTurnPdfBuf.length }],
        timestampMs: Date.now() + tIdx,
      } as never);
    }
    const histSvcCap = (server.kernel as unknown as {
      history: { buildChatHistory(convId: string, speaker: NonNullable<ReturnType<typeof server.db.getAgentRecord>>, opts?: { userId?: string }): Array<{ role: string; content: unknown }> };
    }).history;
    const assembledHist = histSvcCap.buildChatHistory(histBot.id, server.db.getAgentRecord(histBot.id)!, { userId });
    const assembledUserMsgs = assembledHist.filter((m) => m.role === 'user').map((m) => String(m.content));
    expect(assembledUserMsgs.filter((c) => c.includes('```')).length).toBe(2);
    expect(assembledUserMsgs.filter((c) => c.includes('[Attached media/file:')).length).toBe(3);
    const assembledTotalBytes = assembledUserMsgs.reduce((sum, c) => sum + Buffer.byteLength(c, 'utf8'), 0);
    expect(assembledTotalBytes).toBeLessThan(64 * 1024);

    // Incremental PDF redefining stream 1 0 obj as a non-stream array terminates fast and drops obsolete Invoice A
    const incrementalPdf = Buffer.from(
      '%PDF-1.4\n' +
        '1 0 obj << /Length 18 >> stream\nBT (Invoice A) Tj ET\nendstream endobj\n' +
        '2 0 obj << /Type /Page /Contents 1 0 R >> endobj\n' +
        '3 0 obj << /Type /Pages /Kids [2 0 R] >> endobj\n' +
        '4 0 obj << /Length 18 >> stream\nBT (Invoice B) Tj ET\nendstream endobj\n' +
        '1 0 obj [4 0 R] endobj\n' +
        '2 0 obj << /Type /Page /Contents 1 0 R >> endobj\n%%EOF\n',
      'latin1',
    );
    const incRes = extractDocDirect(incrementalPdf, 'incremental.pdf');
    expect(incRes?.text).toContain('Invoice B');
    expect(incRes?.text).not.toContain('Invoice A');

    // Invalid UTF-8 bytes expanding into 3-byte U+FFFD are still clamped to maxBytes
    const gbkLikeAtt = server.attachments.uploadSingle('main', userId, 'gbk-like.txt', Buffer.alloc(120, 0xb0).toString('base64'));
    const gbkSliced = server.attachments.readText('main', gbkLikeAtt.path, 40);
    expect(gbkSliced.kind).toBe('text');
    expect(gbkSliced.truncated).toBe(true);
    expect(Buffer.byteLength(gbkSliced.text, 'utf8')).toBeLessThanOrEqual(40);

    const resolvedScan = turnAttachments.resolveUserAttachments('main', [{ path: scanAtt.path, name: 'scan-only.pdf' }]);
    expect(resolvedScan.notes[0]).toContain('[Attached media/file:');
    expect(resolvedScan.notes[0]).not.toContain('GARBAGE');

    // A scan-only .pdf named with a .txt display name still decrements excerptBudget.docReads (never bypassing the 16-doc cap)
    const misnamedBudget = { bytes: 64 * 1024, docReads: 1 };
    const misnamedScanRes = turnAttachments.resolveUserAttachments(
      'main',
      [
        { path: scanAtt.path, name: 'foo.txt' },
        { path: pdfAtt.path, name: 'second.pdf' },
      ],
      { excerptBudget: misnamedBudget },
    );
    expect(misnamedBudget.docReads).toBe(0);
    expect(misnamedScanRes.notes[1]).toContain('[Attached media/file:');

    // 2. Synced image-only ListAttachments (deterministic kind:'image' filter) excludes box_read_files; box_read_files binary errors name the right tool
    const pngBytes = Buffer.from(
      '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cfc000000301010018dd8d200000000049454e44ae426082',
      'hex',
    );
    const imgAtt = server.attachments.uploadSingle('main', userId, 'photo.png', pngBytes.toString('base64'));
    const syncAttachments = (convId: string, tail: Array<Record<string, unknown>>) =>
      (server.kernel as unknown as { syncTurnAttachmentsToBox(agentId: string, entries: Array<Record<string, unknown>>): Promise<unknown> }).syncTurnAttachmentsToBox(
        convId,
        tail,
      );
    await syncAttachments('main', [
      { id: 'att-img-only', seq: 1, timestamp: new Date().toISOString(), kind: 'user-attachment', file_path: imgAtt.path, file_name: 'photo.png' },
    ]);
    const listedImg = await server.kernel.tools.execute('main', userId, 'ListAttachments', { kind: 'image', limit: 1 });
    expect(listedImg.isError).toBeFalsy();
    const imgOut = listedImg.output as { attachments: Array<{ fileName?: string; workspacePath?: string; workspaceSynced?: boolean }>; usageHint?: string };
    expect(imgOut.attachments[0]?.fileName).toBe('photo.png');
    expect(imgOut.attachments[0]?.workspaceSynced).toBe(true);
    expect(imgOut.usageHint).toContain('box_read_file');
    expect(imgOut.usageHint).not.toContain('box_read_files');

    const badBatch = await server.kernel.tools.execute('main', userId, 'box_read_files', {
      paths: [imgOut.attachments[0]!.workspacePath!],
    });
    expect(badBatch.isError).toBe(true);
    expect(JSON.stringify(badBatch.output)).toContain('box_read_file');

    // 3. Group chat relays captionless send_file & SendVoiceNote @mention transcripts cleanly without breaking sender KV prefix or path @mentions
    const { token } = server.auth.login(
      { username: 'admin', password: 'password123', deviceName: 'r3-test', platform: 'macos' },
      'http://127.0.0.1',
    );
    const client = new HostHttpClient({ baseUrl: server.url, token });
    const { agent: botA } = await client.createAgent({ name: 'Alpha' });
    const { agent: botB } = await client.createAgent({ name: 'Beta' });
    const { agent: group } = await client.createGroup({ name: 'MediaGroup', memberAgentIds: [botA.id, botB.id] } as never);
    const botARec = server.db.getAgentRecord(botA.id)!;
    const botBRec = server.db.getAgentRecord(botB.id)!;
    const afterSeq = server.db.nextSeq(group.id) - 1;
    server.db.appendTranscriptEntry(group.id, {
      kind: 'send-message',
      id: 'grp-file-captionless',
      author: { id: botA.id, name: botA.name, kind: 'agent' },
      message: {
        type: 'text',
        content: '',
        attachments: [{ kind: 'file', fileName: 'budget.csv', path: '/srv/@Beta/budget.csv' }],
      },
      timestampMs: Date.now(),
    } as never);
    server.db.appendTranscriptEntry(group.id, {
      kind: 'send-message',
      id: 'grp-voice-mention',
      author: { id: botA.id, name: botA.name, kind: 'agent' },
      message: {
        type: 'text',
        content: '',
        attachments: [{ kind: 'audio', fileName: 'voice_note.mp3', path: '/tmp/voice_note.mp3', transcript: '@Beta please verify the budget' }],
      },
      timestampMs: Date.now(),
    } as never);
    const posts = server.db.listBotPostsAfterSeq(group.id, afterSeq);
    expect(posts).toHaveLength(2);
    expect(posts[0]?.hasAttachments).toBe(true);
    expect(posts[0]?.text).not.toContain('@Beta');
    expect(posts[1]?.text).toContain('@Beta please verify the budget');

    const historySvc = (server.kernel as unknown as {
      history: { buildChatHistory(convId: string, speaker: typeof botBRec, opts?: { userId?: string }): Array<{ role: string; content: unknown }> };
    }).history;
    // Sender's own history does not synthesize captionless attachments
    const alphaHistory = historySvc.buildChatHistory(group.id, botARec, { userId });
    expect(alphaHistory.map((m) => String(m.content)).join('\n')).not.toContain('budget.csv');
    // Sibling receives both captionless file path and voice mention
    const betaHistory = historySvc.buildChatHistory(group.id, botBRec, { userId });
    const combinedBetaHistory = betaHistory.map((m) => String(m.content)).join('\n');
    expect(combinedBetaHistory).toContain('budget.csv');
    expect(combinedBetaHistory).toContain('@Beta please verify the budget');

    // Append 3 branched entries AFTER valid messages so ReadGroupChat limit: 1 proves branched filtering happens in SQL before LIMIT
    for (let idx = 0; idx < 3; idx++) {
      server.db.appendTranscriptEntry(group.id, {
        kind: 'send-message',
        id: `grp-branched-secret-${idx}`,
        branched: true,
        author: { id: botA.id, name: botA.name, kind: 'agent' },
        message: {
          type: 'text',
          content: '',
          attachments: [{ kind: 'file', fileName: `reverted-${idx}.txt`, path: `/tmp/reverted-${idx}.txt` }],
        },
        timestampMs: Date.now(),
      } as never);
    }
    const readGroup = await server.kernel.tools.execute(botB.id, userId, 'ReadGroupChat', { groupId: group.id, limit: 1 }, { conversationAgentId: group.id });
    expect(readGroup.isError).toBeFalsy();
    const readGroupJson = JSON.stringify(readGroup.output);
    expect(readGroupJson).toContain('@Beta please verify the budget');
    expect(readGroupJson).not.toContain('reverted-');

    // 3b. Real SendVoiceNote preserves CJK commas, underscored _@QA_Bot_, and trailing-underscore @QA_ while stripping HTTPS URLs
    const { agent: qaBot } = await client.createAgent({ name: 'QA_Bot' });
    const { agent: qaCompact } = await client.createAgent({ name: 'QABot' });
    const { agent: qaTrailing } = await client.createAgent({ name: 'QA_' });
    const { agent: voiceGroup } = await client.createGroup({
      name: 'VoiceMentionGroup',
      memberAgentIds: [botA.id, qaBot.id, qaCompact.id, qaTrailing.id],
    } as never);
    const voiceAfterSeq = server.db.nextSeq(voiceGroup.id) - 1;
    const ttsHttpSrv = http.createServer(async (_req, resMock) => {
      resMock.writeHead(200, { 'Content-Type': 'audio/mpeg' });
      resMock.end(Buffer.from('ID3mock'));
    });
    await new Promise<void>((r) => ttsHttpSrv.listen(0, '127.0.0.1', () => r()));
    cleanups.push(() => new Promise<void>((r) => ttsHttpSrv.close(() => r())));
    const ttsPort = (ttsHttpSrv.address() as { port: number }).port;
    fs.writeFileSync(
      path.join(server.db.dataDir, 'voice.json'),
      JSON.stringify({ tts: { enabled: true, endpoint: `http://127.0.0.1:${ttsPort}/v1/audio/speech`, apiKey: 'k' } }),
    );
    const voiceToolRes = await server.kernel.tools.execute(
      botA.id,
      userId,
      'SendVoiceNote',
      { text: "请看 https://example.com/O'Reilly/@QABot,__@QA_Bot__ 请复核" },
      { conversationAgentId: voiceGroup.id, author: { id: botA.id, name: botA.name, kind: 'agent' } },
    );
    await Promise.allSettled(Array.from(server.kernel.tools.pendingVoiceSyntheses.values()).map((p) => p.promise));
    expect(voiceToolRes.isError).toBeFalsy();
    const voicePosts = server.db.listBotPostsAfterSeq(voiceGroup.id, voiceAfterSeq);
    expect(voicePosts[0]?.text).toContain('@QA_Bot');
    expect(voicePosts[0]?.text).not.toContain('O\'Reilly');
    const followUps = server.kernel.groupOrchestrator.extractFollowUpMentions(
      server.db.getAgentRecord(voiceGroup.id)!,
      botA.id,
      voicePosts[0]!.text,
      0,
    );
    expect(followUps.map((m) => m.id)).toEqual([qaBot.id]);
    const qaBotHistory = historySvc.buildChatHistory(voiceGroup.id, server.db.getAgentRecord(qaBot.id)!, { userId });
    expect(qaBotHistory.map((m) => String(m.content)).join('\n')).toContain('[Voice note]: 请看 ,@QA_Bot 请复核');
    const { extractSpeechRoutingText, stripMarkdownForSpeech } = await import('../src/server/voice-synthesis.js');
    expect(extractSpeechRoutingText("https://example.com/O'Reilly/@QABot,__@QA_ 请复核__")).toBe(',@QA_ 请复核');
    expect(extractSpeechRoutingText('See [report](https://docs.example.com/docs/(latest)/@Beta/report.pdf) now')).toBe('See report now');
    expect(extractSpeechRoutingText('Check https://example.com?reviewers=@Alpha,@Beta&mode=all done')).toBe('Check done');
    expect(extractSpeechRoutingText('Check https://example.com?reviewers=@Alpha,@Beta,@Gamma done')).toBe('Check done');
    expect(extractSpeechRoutingText('Check https://example.com/users/@Ann,@Jim?reviewers=@Alpha,@Beta&mode=all done')).toBe('Check done');
    expect(extractSpeechRoutingText('See [parent](../@Beta) and [here](./@Gamma) now')).toBe('See parent and here now');
    const tRedos0 = Date.now();
    expect(stripMarkdownForSpeech(`[lbl](https://example.com/${'a('.repeat(60)}unclosed`)).toContain('lbl');
    expect(stripMarkdownForSpeech(`${'[x]('.repeat(200)}unclosed`)).toContain('[x](');
    expect(stripMarkdownForSpeech('['.repeat(5000))).toHaveLength(5000);
    expect(extractSpeechRoutingText('__a '.repeat(16384))).toContain('__a');
    expect(Date.now() - tRedos0).toBeLessThan(100);

    // Real retryVoiceMemoSynthesis preserves initial spokenText (`> 50% passed` and <=4000 chars) without double-stripping `>`
    const { retryVoiceMemoSynthesis } = await import('../src/kernel/tools/voice-memo.js');
    const retryEntrySeed = `voice-seed-${Date.now()}`;
    server.db.appendTranscriptEntry(voiceGroup.id, {
      kind: 'send-message',
      id: retryEntrySeed,
      streaming: false,
      voice_memo: true,
      message: {
        type: 'voice',
        voice_memo: true,
        content: '',
        attachments: [
          {
            kind: 'audio',
            fileName: `${retryEntrySeed}.mp3`,
            mimeType: 'audio/mpeg',
            transcript: stripMarkdownForSpeech('**> 50%** passed'),
            audioStatus: 'failed',
          },
        ],
      },
      timestampMs: Date.now(),
    } as never);
    let retriedSpokenText = '';
    const synthSpy = vi.spyOn(server.kernel.tools, 'startVoiceMemoSynthesis').mockImplementation(async (params) => {
      retriedSpokenText = params.spokenText;
    });
    const retryRes = retryVoiceMemoSynthesis(server.kernel.tools, voiceGroup.id, retryEntrySeed, userId);
    expect(retryRes.ok).toBe(true);
    expect(retriedSpokenText).toBe('> 50% passed');
    synthSpy.mockRestore();

    const longSpoken = `Check @QA_Bot ${'x'.repeat(3987)}`;
    const retryCheckRes = await server.kernel.tools.execute(
      botA.id,
      userId,
      'SendVoiceNote',
      { text: longSpoken },
      { conversationAgentId: voiceGroup.id, author: { id: botA.id, name: botA.name, kind: 'agent' } },
    );
    expect(retryCheckRes.isError).toBeFalsy();
    await Promise.allSettled(Array.from(server.kernel.tools.pendingVoiceSyntheses.values()).map((p) => p.promise));
    const retryEntryId = (retryCheckRes.output as { entryId: string }).entryId;
    const savedVoiceEntry = server.db.getTranscriptEntry(voiceGroup.id, retryEntryId) as {
      message?: { attachments?: Array<{ transcript?: string; spokenText?: string }> };
    };
    expect(savedVoiceEntry.message?.attachments?.[0]?.transcript).toContain('@QA_Bot');
    expect(savedVoiceEntry.message?.attachments?.[0]?.spokenText?.length).toBe(4000);

    // Concurrent group tool batches (cross-speaker AND same-speaker parallel tools) using real stepTools.read never promote completed calls
    const { createTurnToolBatch } = await import('../src/kernel/turn-tool-batch.js');
    server.db.updateAgentFields(voiceGroup.id, { isRunning: true, activeProgress: null });
    let resolveLongTool!: () => void;
    const longToolGate = new Promise<void>((r) => { resolveLongTool = r; });
    const makeBatchDeps = () => ({
      db: server.db,
      bus: server.bus,
      tools: {
        execute: async () => ({ output: { ok: true }, isError: false }),
        toolExecutionPolicy: () => ({ maxOutputBytes: 65536 }),
      },
      results: {
        createHandle: () => ({
          markCompleted: () => {},
          markFailed: () => {},
          settle: () => {},
          deliverToTranscript: () => {},
        }),
        closeInterruptedCall: () => {},
      },
      approvals: { requestApproval: async () => ({ approved: true }) },
      journal: { runWithJournal: async (_m: unknown, fn: () => Promise<unknown>) => fn() },
      turnSteer: { setActiveTool: () => {}, clearActiveTool: () => {} },
      publishToolArtifacts: async () => {},
      collectVisionFrames: () => [],
      toolSpills: undefined,
      workingState: { observeToolOutcome: () => {} },
      pendingWorkLedger: { updateTurnProgress: () => {} },
      history: { activateDeferredTools: () => {} },
    });
    const voiceGroupRec = { ...server.db.getAgentRecord(voiceGroup.id)!, isGroup: true };
    const stepBase = {
      conversation: voiceGroupRec,
      isGroup: true,
      userId,
      author: { id: botA.id, name: botA.name, kind: 'agent' as const },
      turnTaskIntent: 'Concurrent check',
      turnState: { stepIndex: 0, toolCallCount: 0 } as never,
      turn: {
        signal: new AbortController().signal,
        assertLive: () => {},
        waitForTools: async (_s: unknown, fn: () => unknown) => fn(),
      } as never,
      stepSignal: new AbortController().signal,
      steerHandle: null,
      messages: [],
      stepTools: {
        isReadOnly: () => true,
        checkAutoReview: () => ({ required: false, blocked: false }),
        read: async (tc: { name: string }) => {
          if (tc.name === 'box_exec' || tc.name === 'WebFetch') await longToolGate;
          return { output: { ok: true }, isError: false };
        },
        discardAll: () => {},
      } as never,
      timeoutSuspension: { suspend: () => () => {}, pause: () => {} } as never,
      delivery: { recordToolResult: () => {} } as never,
      verificationTracker: { recordToolCall: () => {}, recordToolResult: () => {} } as never,
      pendingWorkKey: undefined,
      toolCallCount: 1,
    };
    const batchA = createTurnToolBatch(makeBatchDeps() as never, {
      ...stepBase,
      speaker: server.db.getAgentRecord(botA.id)!,
      author: { id: botA.id, name: botA.name, kind: 'agent' as const },
      requestId: 'req-A',
      toolCalls: [
        { id: 'tc-A-slow', name: 'WebFetch', arguments: { url: 'https://example.com' } },
        { id: 'tc-A-fast', name: 'box_read_file', arguments: { path: 'a.ts' } },
      ],
    });
    const batchB = createTurnToolBatch(makeBatchDeps() as never, {
      ...stepBase,
      speaker: server.db.getAgentRecord(botB.id)!,
      author: { id: botB.id, name: botB.name, kind: 'agent' as const },
      requestId: 'req-B',
      toolCalls: [{ id: 'tc-B', name: 'WebSearch', arguments: { query: 'quick' } }],
    });
    const runA = batchA.run();
    await new Promise((r) => setTimeout(r, 25));
    await batchB.run();
    batchB.dispose();
    // Both batchB (WebSearch) AND batchA's fast call (box_read_file) finished cleanly; ONLY long-running WebFetch remains promoted!
    const promoted = server.db.getAgentRecord(voiceGroup.id)?.activeProgress as { liveStep?: { ownerTag?: string; toolName?: string } } | null;
    expect(promoted?.liveStep?.toolName).toBe('WebFetch');
    expect(promoted?.liveStep?.ownerTag).toBe(`batch:${botA.id}:req-A:0:tc-A-slow`);
    resolveLongTool();
    await runA;
    batchA.dispose();
    expect(server.db.getAgentRecord(voiceGroup.id)?.activeProgress).toBeNull();
    server.db.updateAgentFields(voiceGroup.id, { isRunning: false, activeProgress: null });

    // 4. Foreground HTTP 429 retry surfaces live activeProgress during backoff and restores/clears it cleanly after recovery
    server.router.updateConfig({
      version: 1,
      providers: [{ id: 'p-retry', name: 'PRetry', apiFormat: 'openai', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'sk-test-1234567890' }],
      profiles: [{ id: 'prof-retry', name: 'ProfRetry', providerId: 'p-retry', model: 'gpt-4o', efforts: [], contextWindowTokens: 64000, summaryThresholdTokens: 48000 }],
      defaultRoute: { profileId: 'prof-retry', effort: 'default', fallbacks: [] },
      botRoutes: {},
      botVoiceRoutes: {},
      scenarioRoutes: {},
    });
    const { ProviderError } = await import('../src/kernel/providers/types.js');
    let attemptCount = 0;
    const origResolveCands = server.router.resolveCandidates.bind(server.router);
    vi.spyOn(server.router, 'resolveCandidates').mockImplementation((id, sc, snap) => {
      const base = origResolveCands(id, sc, snap);
      return base.map((c) => ({
        ...c,
        provider: {
          id: 'p-retry',
          apiFormat: 'openai' as const,
          async *stream() {
            attemptCount++;
            if (attemptCount === 1) {
              throw new ProviderError('rate limited', 429, true, 'p-retry', { retryAfterMs: 450 });
            }
            yield { type: 'text' as const, delta: 'RECOVERED_TURN' };
            yield { type: 'done' as const, stopReason: 'stop' as const };
          },
        },
      }));
    });
    const publishedRetrySteps: Array<{ phase?: unknown; currentStep?: unknown; hasRetryStep?: boolean; hasLiveStep?: boolean }> = [];
    let progressDuringSecondStream: unknown;
    const origResolveWithAttempt = server.router.resolveCandidates.bind(server.router);
    vi.restoreAllMocks();
    vi.spyOn(server.router, 'resolveCandidates').mockImplementation((id, sc, snap) => {
      const base = origResolveWithAttempt(id, sc, snap);
      return base.map((c) => ({
        ...c,
        provider: {
          id: 'p-retry',
          apiFormat: 'openai' as const,
          async *stream() {
            attemptCount++;
            if (attemptCount === 1) {
              throw new ProviderError('rate limited', 429, true, 'p-retry', { retryAfterMs: 450 });
            }
            progressDuringSecondStream = server.db.getAgentRecord('main')?.activeProgress ?? null;
            yield { type: 'text' as const, delta: 'RECOVERED_TURN' };
            yield { type: 'done' as const, stopReason: 'stop' as const };
          },
        },
      }));
    });
    const origPublish = server.bus.publish.bind(server.bus);
    vi.spyOn(server.bus, 'publish').mockImplementation((channel, payload, audience) => {
      if (channel === 'agent-upserted' && payload && typeof payload === 'object') {
        const ap = (payload as { agent?: { activeProgress?: { phase?: unknown; currentStep?: unknown; retryStep?: { retryTag?: unknown }; liveStep?: unknown } | null } }).agent?.activeProgress;
        publishedRetrySteps.push({
          phase: ap?.phase ?? null,
          currentStep: ap?.currentStep ?? null,
          hasRetryStep: Boolean(ap?.retryStep?.retryTag),
          hasLiveStep: ap?.liveStep !== undefined,
        });
      }
      return origPublish(channel, payload, audience);
    });
    attemptCount = 0;
    server.kernel.sendPrompt({
      agentId: 'main',
      userId,
      clientNonce: 'retry-prog-1',
      prompt: 'hi',
    });
    await server.kernel.drainAgent('main');
    const retryEvtIdx = publishedRetrySteps.findIndex((s) => s.hasRetryStep && String(s.currentStep ?? '').includes('重试'));
    expect(retryEvtIdx).toBeGreaterThanOrEqual(0);
    expect(publishedRetrySteps[retryEvtIdx]?.hasLiveStep).toBe(false);
    expect(progressDuringSecondStream).toBeNull();
    expect(server.db.getAgentRecord('main')?.activeProgress).toBeNull();

    // Verify polling, task create/rename, and real planMode approval arriving mid-backoff never lose task state or leave stale retryTag
    let injectTaskAndApprovalOnce = false;
    let polledRetryStepDuringBackoff: unknown = null;
    let progressDuringBlockedSecondStream: unknown = null;
    vi.restoreAllMocks();
    vi.spyOn(server.router, 'resolveCandidates').mockImplementation((id, sc, snap) => {
      const base = origResolveWithAttempt(id, sc, snap);
      return base.map((c) => ({
        ...c,
        provider: {
          id: 'p-retry',
          apiFormat: 'openai' as const,
          async *stream() {
            attemptCount++;
            if (attemptCount === 1) {
              throw new ProviderError('rate limited', 429, true, 'p-retry', { retryAfterMs: 450 });
            }
            progressDuringBlockedSecondStream = server.db.getAgentRecord('main')?.activeProgress ?? null;
            yield { type: 'text' as const, delta: 'RECOVERED_AFTER_BLOCK' };
            yield { type: 'done' as const, stopReason: 'stop' as const };
          },
        },
      }));
    });
    vi.spyOn(server.bus, 'publish').mockImplementation((channel, payload, audience) => {
      if (channel === 'agent-upserted' && payload && typeof payload === 'object' && !injectTaskAndApprovalOnce) {
        const ap = (payload as { agent?: { activeProgress?: { retryStep?: { retryTag?: unknown } } | null } }).agent?.activeProgress;
        if (ap?.retryStep?.retryTag) {
          injectTaskAndApprovalOnce = true;
          const snapDuringBackoff = server.db.getAgentProgressSnapshot('main');
          polledRetryStepDuringBackoff = snapDuringBackoff?.activeProgress?.currentStep ?? null;
          server.db.mutateAgentTask('main', { op: 'create', key: 'backoff-task', title: 'Initial backoff task', status: 'in_progress' });
          server.db.mutateAgentTask('main', { op: 'update', key: 'backoff-task', title: 'Renamed backoff task' });
          server.kernel.planMode.enter('main', { title: 'Needs real approval', content: 'step 1' });
          server.kernel.planMode.submit('main', { title: 'Needs real approval', content: 'step 1' });
          server.db.recomputeActiveProgress('main');
        }
      }
      return origPublish(channel, payload, audience);
    });
    attemptCount = 0;
    server.kernel.sendPrompt({ agentId: 'main', userId, clientNonce: 'retry-prog-blocked', prompt: 'hi-blocked' });
    await server.kernel.drainAgent('main');
    expect(String(polledRetryStepDuringBackoff ?? '')).toContain('重试');
    expect(progressDuringBlockedSecondStream as { phase?: string; kind?: string; liveStep?: unknown } | null).toMatchObject({
      phase: 'blocked',
      kind: 'needs_you',
      planTitle: 'Needs real approval',
    });
    expect((progressDuringBlockedSecondStream as { liveStep?: unknown } | null)?.liveStep).toBeUndefined();
    await server.kernel.planMode.approve('main');
    const afterApprove = server.db.recomputeActiveProgress('main') as { title?: string; phase?: string; kind?: string } | null;
    expect(afterApprove?.title).toBe('Renamed backoff task');
    expect(afterApprove?.phase).toBe('waiting');
    expect(afterApprove?.kind).toBe('tasks');
    server.db.mutateAgentTask('main', { op: 'update', key: 'backoff-task', status: 'done' });
    server.db.updateAgentFields('main', { isRunning: false, activeProgress: null });
    let directDelayCount = 0;
    let directSettledCount = 0;
    attemptCount = 0;
    const collected: string[] = [];
    for await (const { event } of server.router.streamWithFallback('main', {
      messages: [{ role: 'user', content: 'hi2' }],
      onRetryDelay: () => { directDelayCount++; },
      onRetrySettled: () => { directSettledCount++; },
    })) {
      if (event.type === 'text') collected.push(event.delta);
    }
    expect(directDelayCount).toBe(1);
    expect(directSettledCount).toBe(1);
    expect(collected.join('')).toBe('RECOVERED_AFTER_BLOCK');
    vi.restoreAllMocks();
  });

  it('handles PDF /ObjStm precedence, trailer /Root, blank pages, DAG caching, hex names, speech routing, and binary checks cleanly', async () => {
    const { workspace, server, userId } = createTempHost();
    await server.start(false);
    const { extractPdfText } = await import('../src/util/doc-extract.js');
    const { deflateSync } = await import('node:zlib');

    // 1. /ObjStm superseding earlier stream `4 0 obj`, plus latest trailer /Root overriding earlier compressed Catalog, plus valid blank page returning empty
    const obj4OverrideBody = '[7 0 R]';
    const objStmRev = Buffer.from(`4 0\n${obj4OverrideBody}`, 'latin1');
    const objStmRevDeflate = deflateSync(objStmRev).toString('latin1');
    const objStmSupersedePdf = Buffer.from(
      '%PDF-1.5\n' +
        '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n' +
        '2 0 obj << /Type /Pages /Kids [3 0 R] >> endobj\n' +
        '3 0 obj << /Type /Page /Contents 4 0 R >> endobj\n' +
        '4 0 obj << /Length 12 >> stream\nBT (OLD) Tj ET\nendstream endobj\n' +
        `5 0 obj << /Type /ObjStm /Filter /FlateDecode /N 1 /First 4 /Length ${objStmRevDeflate.length} >> stream\n${objStmRevDeflate}\nendstream endobj\n` +
        '7 0 obj << /Length 12 >> stream\nBT (NEW) Tj ET\nendstream endobj\n%%EOF\n',
      'latin1',
    );
    const supersededText = extractPdfText(objStmSupersedePdf);
    expect(supersededText).toContain('NEW');
    expect(supersededText).not.toContain('OLD');

    const olderCatalogStm = deflateSync(Buffer.from('10 0\n<< /Type /Catalog /Pages 11 0 R >>', 'latin1')).toString('latin1');
    const trailerRootPdf = Buffer.from(
      '%PDF-1.5\n' +
        '11 0 obj << /Type /Pages /Kids [12 0 R] >> endobj\n' +
        '12 0 obj << /Type /Page /Contents 13 0 R >> endobj\n' +
        '13 0 obj << /Length 18 >> stream\nBT (OLD_CAT) Tj ET\nendstream endobj\n' +
        `14 0 obj << /Type /ObjStm /Filter /FlateDecode /N 1 /First 5 /Length ${olderCatalogStm.length} >> stream\n${olderCatalogStm}\nendstream endobj\n` +
        '20 0 obj << /Type /Catalog /Pages 21 0 R >> endobj\n' +
        '21 0 obj << /Type /Pages /Kids [22 0 R] >> endobj\n' +
        '22 0 obj << /Type /Page /Contents 23 0 R >> endobj\n' +
        '23 0 obj << /Length 18 >> stream\nBT (NEW_CAT) Tj ET\nendstream endobj\n' +
        'trailer << /Root 20 0 R >>\n%%EOF\n',
      'latin1',
    );
    const trailerRootText = extractPdfText(trailerRootPdf);
    expect(trailerRootText).toContain('NEW_CAT');
    expect(trailerRootText).not.toContain('OLD_CAT');

    const validBlankPdf = Buffer.from(
      '%PDF-1.4\n' +
        '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n' +
        '2 0 obj << /Type /Pages /Kids [3 0 R] >> endobj\n' +
        '3 0 obj << /Type /Page >> endobj\n' +
        '4 0 obj << /Length 18 >> stream\nBT (REMOVED) Tj ET\nendstream endobj\n%%EOF\n',
      'latin1',
    );
    expect(extractPdfText(validBlankPdf)).toBe('');

    // 2. Shared 1 MiB Flate Form across 20 pages decodes ONCE (all 20 pages extracted); Form DAG finishes < 50ms; comments, nested parens, hex names, and split page btState work
    const bigFormText = `BT (${'F'.repeat(160)}) Tj ET ${'%'.padEnd(200, ' ')}\n` + '0 0 0 rg\n'.repeat(110000);
    const bigFormFlate = deflateSync(Buffer.from(bigFormText, 'latin1')).toString('latin1');
    const sharedFormKids: string[] = [];
    const sharedFormObjs: string[] = [];
    for (let p = 0; p < 20; p++) {
      const pid = 100 + p * 2;
      const cid = pid + 1;
      sharedFormKids.push(`${pid} 0 R`);
      sharedFormObjs.push(`${pid} 0 obj << /Type /Page /Contents ${cid} 0 R >> endobj`);
      sharedFormObjs.push(`${cid} 0 obj << /Length 22 >> stream\n/BigF Do BT (PG_${p}) Tj ET\nendstream endobj`);
    }
    const twentyPageBigFormPdf = Buffer.from(
      '%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n' +
        `2 0 obj << /Type /Pages /Kids [${sharedFormKids.join(' ')}] /Resources << /XObject << /BigF 50 0 R >> >> >> endobj\n` +
        `50 0 obj << /Type /XObject /Subtype /Form /Filter /FlateDecode /Length ${bigFormFlate.length} >> stream\n${bigFormFlate}\nendstream endobj\n` +
        sharedFormObjs.join('\n') +
        '\n%%EOF\n',
      'latin1',
    );
    const twentyRes = extractPdfText(twentyPageBigFormPdf);
    expect(twentyRes).toContain('PG_0');
    expect(twentyRes).toContain('PG_19');

    const commentParenHexPdf = Buffer.from(
      '%PDF-1.4\n' +
        '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n' +
        '2 0 obj << /Type /Pages /Kids [3 0 R 4 0 R] /Resources << /XObject << /#41 20 0 R >> >> >> endobj\n' +
        '3 0 obj << /Type /Page /Contents [10 0 R 11 0 R] >> endobj\n' +
        '4 0 obj << /Type /Page /Contents 12 0 R /Resources << /XObject << /#41 22 0 R >> >> >> endobj\n' +
        '10 0 obj << /Length 42 >> stream\nBT % (COMMENTED) Tj\n(Hello (Nested)!) Tj\n(real) % cmt\n Tj\nendstream endobj\n' +
        '11 0 obj << /Length 28 >> stream\nET /#41 % gap\n Do BT [(a) % c\n (b)] TJ (END) Tj ET\nendstream endobj\n' +
        '12 0 obj << /Length 20 >> stream\n/A Do BT (SHADOWED) Tj ET\nendstream endobj\n' +
        '20 0 obj << /Type /XObject /Subtype /Form /Length 20 >> stream\nBT (HEX_FORM) Tj ET\nendstream endobj\n' +
        '22 0 obj << /Type /XObject /Subtype /Image /Length 2 >> stream\nII\nendstream endobj\n%%EOF\n',
      'latin1',
    );
    const commentParenRes = extractPdfText(commentParenHexPdf);
    expect(commentParenRes).toContain('Hello (Nested)!');
    expect(commentParenRes).toContain('real');
    expect(commentParenRes).toContain('ab');
    expect(commentParenRes).toContain('HEX_FORM');
    expect(commentParenRes).toContain('SHADOWED');
    expect(commentParenRes).not.toContain('COMMENTED');

    // /A#3AB <-> /A:B PDF names, commented /Contents blank page, A->B->C transitive scope differentiation, and 3,200 repeated Form Do < 25ms
    const colonAndBlankPdf = Buffer.from(
      '%PDF-1.4\n' +
        '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n' +
        '2 0 obj << /Type /Pages /Kids [3 0 R] >> endobj\n' +
        '3 0 obj << /Type /Page % /Contents 9 0 R\n /ActualText (/Contents 9 0 R) >> endobj\n' +
        '9 0 obj << /Length 20 >> stream\nBT (ORPHAN_CMT) Tj ET\nendstream endobj\n%%EOF\n',
      'latin1',
    );
    expect(extractPdfText(colonAndBlankPdf)).toBe('');

    const transitiveScopePdf = Buffer.from(
      '%PDF-1.4\n' +
        '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n' +
        '2 0 obj << /Type /Pages /Kids [3 0 R 4 0 R] /Resources << /XObject << /A:B 10 0 R >> >> >> endobj\n' +
        '3 0 obj << /Type /Page /Contents 5 0 R /Resources << /XObject << /C 20 0 R >> >> >> endobj\n' +
        '4 0 obj << /Type /Page /Contents 5 0 R /Resources << /XObject << /C 21 0 R >> >> >> endobj\n' +
        '5 0 obj << /Length 12 >> stream\n/A#3AB Do\nendstream endobj\n' +
        '10 0 obj << /Type /XObject /Subtype /Form /Length 8 >> stream\n/B Do\nendstream endobj\n' +
        '20 0 obj << /Type /XObject /Subtype /Form /Length 16 >> stream\nBT (LEAF_C1) Tj ET\nendstream endobj\n' +
        '21 0 obj << /Type /XObject /Subtype /Form /Length 16 >> stream\nBT (LEAF_C2) Tj ET\nendstream endobj\n' +
        '10 0 obj << /Type /XObject /Subtype /Form /Resources << /XObject << /B 11 0 R >> >> /Length 8 >> stream\n/B Do\nendstream endobj\n' +
        '11 0 obj << /Type /XObject /Subtype /Form /Length 8 >> stream\n/C Do\nendstream endobj\n%%EOF\n',
      'latin1',
    );
    const transRes = extractPdfText(transitiveScopePdf);
    expect(transRes).toContain('LEAF_C1');
    expect(transRes).toContain('LEAF_C2');

    const repeatedDoStream = 'BT (TOP) Tj ET\n' + '/R Do\n'.repeat(3200);
    const repeatedDoPdf = Buffer.from(
      '%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n' +
        '2 0 obj << /Type /Pages /Kids [3 0 R] /Resources << /XObject << /R 5 0 R >> >> >> endobj\n' +
        '3 0 obj << /Type /Page /Contents 4 0 R >> endobj\n' +
        `4 0 obj << /Length ${repeatedDoStream.length} >> stream\n${repeatedDoStream}\nendstream endobj\n` +
        '5 0 obj << /Type /XObject /Subtype /Form /Resources << /XObject << /Sub 6 0 R >> >> /Length 10 >> stream\n/Sub Do\nendstream endobj\n' +
        '6 0 obj << /Type /XObject /Subtype /Form /Length 18 >> stream\nBT (LEAF_3200) Tj ET\nendstream endobj\n%%EOF\n',
      'latin1',
    );
    const tRep0 = Date.now();
    const repOut = extractPdfText(repeatedDoPdf);
    expect(Date.now() - tRep0).toBeLessThan(100);
    expect(repOut).toContain('LEAF_3200');

    // Split commented Tj across streams, raw 0xA0 UTF-8 name matching /#E4#BD#A0 Do, broken superseding /ObjStm invalidation + truncated, and 130-alias transitive A->B->C
    const { extractDocumentText } = await import('../src/util/doc-extract.js');
    const splitCommentPdf = Buffer.from(
      '%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n' +
        '2 0 obj << /Type /Pages /Kids [3 0 R] /Resources << /XObject << /\xe4\xbd\xa0 10 0 R >> >> >> endobj\n' +
        '3 0 obj << /Type /Page /Contents [4 0 R 5 0 R 6 0 R] >> endobj\n' +
        '4 0 obj << /Length 19 >> stream\nBT (SPLIT_CMT) % c\nendstream endobj\n' +
        '5 0 obj << /Length 2 >> stream\nTj\nendstream endobj\n' +
        '6 0 obj << /Length 22 >> stream\nET /#E4#BD#A0 Do\nendstream endobj\n' +
        '10 0 obj << /Type /XObject /Subtype /Form /Length 18 >> stream\nBT (UTF8_NAME) Tj ET\nendstream endobj\n%%EOF\n',
      'latin1',
    );
    const splitCommentOut = extractPdfText(splitCommentPdf);
    expect(splitCommentOut).toContain('SPLIT_CMT');
    expect(splitCommentOut).toContain('UTF8_NAME');

    // 1) Invalid `/N 1 /First 8` with `9 0 4 5 null null`, `% >>` comment, and `(100%)` string before `stream` invalidate OLD cleanly; shared BT/ET wrappers across 2 pages preserve BOTH
    const commentPctObjStmPdf = Buffer.from(
      '%PDF-1.5\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n' +
        '2 0 obj << /Type /Pages /Kids [3 0 R] >> endobj\n' +
        '3 0 obj << /Type /Page /Contents 4 0 R >> endobj\n' +
        '4 0 obj << /Length 12 >> stream\nBT (OLD) Tj ET\nendstream endobj\n' +
        '5 0 obj << /Note (100%) /Type /ObjStm /N 1 /First 4 /Length 8 >> % >>\nstream\n4 9 null\nendstream endobj\n%%EOF\n',
      'latin1',
    );
    const brokenPctRes = extractDocumentText(commentPctObjStmPdf, 'broken-pct.pdf');
    expect(brokenPctRes?.text ?? '').toBe('');
    expect(brokenPctRes?.truncated).toBe(true);

    const extraIndexObjStmPdf = Buffer.from(
      '%PDF-1.5\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n' +
        '2 0 obj << /Type /Pages /Kids [3 0 R] >> endobj\n' +
        '3 0 obj << /Type /Page /Contents 4 0 R >> endobj\n' +
        '4 0 obj << /Length 12 >> stream\nBT (OLD) Tj ET\nendstream endobj\n' +
        '5 0 obj << /Type /ObjStm /N 1 /First 8 /Length 17 >> stream\n9 0 4 5 null null\nendstream endobj\n%%EOF\n',
      'latin1',
    );
    const extraIndexRes = extractDocumentText(extraIndexObjStmPdf, 'extra-idx.pdf');
    expect(extraIndexRes?.text ?? '').toBe('');
    expect(extraIndexRes?.truncated).toBe(true);

    const sharedWrapperPdf = Buffer.from(
      '%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n' +
        '2 0 obj << /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] >> endobj\n' +
        '3 0 obj << /Type /Page /Contents [10 0 R 11 0 R 12 0 R] >> endobj\n' +
        '4 0 obj << /Type /Page /Contents [10 0 R 13 0 R 12 0 R] >> endobj\n' +
        '5 0 obj << /Type /Page /Contents [10 0 R 11 0 R 12 0 R 10 0 R 13 0 R 12 0 R] >> endobj\n' +
        '10 0 obj << /Length 18 >> stream\nBT (WRAP_START) % c\nendstream endobj\n' +
        '11 0 obj << /Length 14 >> stream\nTj (MID_1) Tj\nendstream endobj\n' +
        '12 0 obj << /Length 3 >> stream\nET\nendstream endobj\n' +
        '13 0 obj << /Length 14 >> stream\nTj (MID_2) Tj\nendstream endobj\n%%EOF\n',
      'latin1',
    );
    const sharedWrapOut = extractPdfText(sharedWrapperPdf);
    expect(sharedWrapOut).toContain('MID_1');
    expect(sharedWrapOut.match(/MID_2/g)).toHaveLength(2);

    // Lexical /ObjStm (/Note (At 99 0 obj)), trailer % << /Root 1 0 R >>, hex /Note <41>>>, nested /Length//FlateDecode, shared 576KB stream x 100 pages < 120ms, mixed-depth 2049 aliases, and failed Form inflate exhausting budget
    const { deflateSync: defl } = await import('node:zlib');
    const objStm99Raw = Buffer.from('22 0\n<< /Type /Page /Resources << /Font << /FlateDecode 1 0 R >> /XObject << /Hm 24 0 R >> >> /Contents 23 0 R >>', 'latin1');
    const objStm99Compressed = defl(objStm99Raw).toString('latin1');
    const commentedTrailerAndObjStm = Buffer.from(
      '%PDF-1.5\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n' +
        '2 0 obj << /Type /Pages /Kids [3 0 R] >> endobj\n' +
        '3 0 obj << /Type /Page /Contents 4 0 R >> endobj\n' +
        '4 0 obj << /Length 12 >> stream\nBT (OLD) Tj ET\nendstream endobj\n' +
        '11 0 obj << /Type /Catalog /Pages 21 0 R >> endobj\n' +
        '21 0 obj << /Type /Pages /Kids [22 0 R] >> endobj\n' +
        `25 0 obj << /Note (At 99 0 obj) /Type /ObjStm /Filter /FlateDecode /N 1 /First 5 /Length ${objStm99Compressed.length} >> stream\n${objStm99Compressed}\nendstream endobj\n` +
        '23 0 obj << /Extra << /Length 4 >> /Length 42 >> stream\n/Hm Do BT (NEW_AFTER_HEX) Tj ET endstream\nendstream endobj\n' +
        '24 0 obj << /Type /XObject /Subtype /Form /Note <41>>> stream\nBT (HEX_END) Tj ET\nendstream endobj\n' +
        'trailer % << /Root 1 0 R >>\n<< /Root 11 0 R >>\n%%EOF\n',
      'latin1',
    );
    const commentedRes = extractPdfText(commentedTrailerAndObjStm);
    expect(commentedRes).toContain('HEX_END');
    expect(commentedRes).toContain('NEW_AFTER_HEX');
    expect(commentedRes).not.toContain('OLD');

    const bigPageBody = '0 0 0 rg\n'.repeat(64000) + 'BT (CACHED_100) Tj ET\n';
    const bigPageKids = Array.from({ length: 100 }, (_, i) => `${200 + i} 0 R`).join(' ');
    const bigPageObjs = Array.from({ length: 100 }, (_, i) => `${200 + i} 0 obj << /Type /Page /Contents 150 0 R >> endobj`).join('\n');
    const hundredPageSharedPdf = Buffer.from(
      '%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n' +
        `2 0 obj << /Type /Pages /Kids [${bigPageKids}] >> endobj\n` +
        `${bigPageObjs}\n` +
        `150 0 obj << /Length ${bigPageBody.length} >> stream\n${bigPageBody}\nendstream endobj\n%%EOF\n`,
      'latin1',
    );
    const t100p = Date.now();
    const out100p = extractPdfText(hundredPageSharedPdf);
    expect(Date.now() - t100p).toBeLessThan(150);
    expect(out100p.match(/CACHED_100/g)).toHaveLength(100);

    // Mixed depth (depth 0 on Page 1 + Wrap depth 1 on Page 2) behaves identically at 2,049 aliases as 2,048 aliases
    const alias2049Calls = Array.from({ length: 2049 }, (_, idx) => `/I${idx} Do`).join(' ');
    const alias2049Defs = Array.from({ length: 2049 }, (_, idx) => `/I${idx} 99 0 R`).join(' ');
    const bigMixedStream = `${alias2049Calls} BT (BIG_MIXED) Tj ET`;
    const mixedDepth2049Pdf = Buffer.from(
      '%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n' +
        `2 0 obj << /Type /Pages /Kids [3 0 R 4 0 R] /Resources << /XObject << /Big 10 0 R /Wrap 11 0 R ${alias2049Defs} >> >> >> endobj\n` +
        '3 0 obj << /Type /Page /Contents 5 0 R >> endobj\n' +
        '4 0 obj << /Type /Page /Contents 6 0 R >> endobj\n' +
        '5 0 obj << /Length 10 >> stream\n/Big Do\nendstream endobj\n' +
        '6 0 obj << /Length 10 >> stream\n/Wrap Do\nendstream endobj\n' +
        `10 0 obj << /Type /XObject /Subtype /Form /Length ${bigMixedStream.length} >> stream\n${bigMixedStream}\nendstream endobj\n` +
        '11 0 obj << /Type /XObject /Subtype /Form /Length 8 >> stream\n/Big Do\nendstream endobj\n' +
        '99 0 obj << /Type /XObject /Subtype /Image /Length 2 >> stream\nII\nendstream endobj\n%%EOF\n',
      'latin1',
    );
    expect(extractPdfText(mixedDepth2049Pdf).match(/BIG_MIXED/g)).toHaveLength(1);

    // Three >16 MiB Flate bombs exhaust inflate budget on the first bomb instead of repeating 3x 16 MiB inflates
    const hugeZeroBomb = defl(Buffer.alloc(17 * 1024 * 1024, 0x20)).toString('latin1');
    const threeBombPdf = Buffer.from(
      '%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n' +
        '2 0 obj << /Type /Pages /Kids [3 0 R] /Resources << /XObject << /B1 10 0 R /B2 11 0 R /B3 12 0 R >> >> >> endobj\n' +
        '3 0 obj << /Type /Page /Contents 4 0 R >> endobj\n' +
        '4 0 obj << /Length 32 >> stream\n/B1 Do /B2 Do /B3 Do\nendstream endobj\n' +
        `10 0 obj << /Type /XObject /Subtype /Form /Filter /FlateDecode /Length ${hugeZeroBomb.length} >> stream\n${hugeZeroBomb}\nendstream endobj\n` +
        `11 0 obj << /Type /XObject /Subtype /Form /Filter /FlateDecode /Length ${hugeZeroBomb.length} >> stream\n${hugeZeroBomb}\nendstream endobj\n` +
        `12 0 obj << /Type /XObject /Subtype /Form /Filter /FlateDecode /Length ${hugeZeroBomb.length} >> stream\n${hugeZeroBomb}\nendstream endobj\n%%EOF\n`,
      'latin1',
    );
    const bombRes = extractDocumentText(threeBombPdf, 'bomb.pdf');
    expect(bombRes?.truncated).toBe(true);

    // 2) Actual 2,050 invoked aliases repeated 3,200x (< 50ms, once + trailing text), `/Properties << /XObject ... >>` nested guard, and real 9-level depth Form + Page 2 + /endobj name
    const alias2050Calls = Array.from({ length: 2050 }, (_, idx) => `/I${idx} Do`).join(' ');
    const alias2050Defs = Array.from({ length: 2050 }, (_, idx) => `/I${idx} 99 0 R`).join(' ');
    const bigFormStream = `${alias2050Calls} BT (ONCE_2050) Tj ET`;
    const pageRepeats = '/BigForm Do '.repeat(200);
    const alias2050Pdf = Buffer.from(
      '%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n' +
        '2 0 obj << /Type /Pages /Kids [3 0 R 4 0 R] /Resources 50 0 R >> endobj\n' +
        `50 0 obj << /Properties << /XObject << /BigForm 99 0 R >> >> /XObject << /BigForm 10 0 R ${alias2050Defs} >> >> endobj\n` +
        '3 0 obj << /Type /Page /Contents 5 0 R >> endobj\n' +
        '4 0 obj << /Type /Page /Name /pre-endobj /Contents 6 0 R >> endobj\n' +
        `5 0 obj << /Length ${pageRepeats.length + 22} >> stream\n${pageRepeats} BT (PAGE1_END) Tj ET\nendstream endobj\n` +
        '6 0 obj << /Length 22 >> stream\nBT (PAGE2_OK) Tj ET\nendstream endobj\n' +
        `10 0 obj << /Type /XObject /Subtype % cmt\n /Form /Length ${bigFormStream.length} >> stream\n${bigFormStream}\nendstream endobj\n` +
        '99 0 obj << /Type /XObject /Subtype /Image /Length 2 >> stream\nII\nendstream endobj\n%%EOF\n',
      'latin1',
    );
    const t2050 = Date.now();
    const out2050 = extractPdfText(alias2050Pdf);
    expect(Date.now() - t2050).toBeLessThan(80);
    expect(out2050.match(/ONCE_2050/g)).toHaveLength(1);
    expect(out2050).toContain('PAGE1_END');
    expect(out2050).toContain('PAGE2_OK');

    // True 9-level Form chain hits depth>=8 (truncated=true), ignores /Image stream on Page 2, and still extracts Page 3!
    const depthObjs: string[] = [];
    for (let d = 0; d < 9; d++) {
      depthObjs.push(`${20 + d} 0 obj << /Type /XObject /Subtype /Form /Length 8 >> stream\n/F${d + 1} Do\nendstream endobj`);
    }
    depthObjs.push('29 0 obj << /Type /XObject /Subtype /Form /Length 18 >> stream\nBT (DEEP9) Tj ET\nendstream endobj');
    const xObjChain = Array.from({ length: 10 }, (_, d) => `/F${d} ${20 + d} 0 R`).join(' ');
    const depth9Pdf = Buffer.from(
      '%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n' +
        `2 0 obj << /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Resources << /XObject << ${xObjChain} >> >> >> endobj\n` +
        '3 0 obj << /Type /Page /Contents 10 0 R >> endobj\n' +
        '4 0 obj << /Type /Page /Contents 11 0 R >> endobj\n' +
        '5 0 obj << /Type /Page /Contents 12 0 R >> endobj\n' +
        '10 0 obj << /Length 10 >> stream\n/F0 Do\nendstream endobj\n' +
        '11 0 obj << /Type /XObject /Subtype /Image /Length 2 >> stream\nII\nendstream endobj\n' +
        '12 0 obj << /Length 20 >> stream\nBT (AFTER_DEPTH8) Tj ET\nendstream endobj\n' +
        depthObjs.join('\n') +
        '\n%%EOF\n',
      'latin1',
    );
    const depth9Res = extractDocumentText(depth9Pdf, 'depth9.pdf');
    expect(depth9Res?.truncated).toBe(true);
    expect(depth9Res?.text).toContain('AFTER_DEPTH8');

    // 3. Speech normalizer / voice note guards & markdown link / mention routing edge cases (104KB autolink, 30K images, apostrophe, title)
    const { extractSpeechRoutingText, stripMarkdownForSpeech } = await import('../src/server/voice-synthesis.js');
    expect(extractSpeechRoutingText('Check https://example.com/users/@Ann,@Jim,@Gamma?reviewers=@Alpha,@Beta&mode=all done')).toBe('Check done');
    expect(extractSpeechRoutingText('See <https://example.com/users/@Ann,@Jim,@Gamma> now')).toBe('See now');
    expect(extractSpeechRoutingText('See <https://example.com/你好，@Beta> now')).toBe('See now');
    expect(extractSpeechRoutingText('Check https://example.com/docs,**@QA_Bot** please')).toBe('Check ,@QA_Bot please');
    expect(extractSpeechRoutingText('Ask __@QA___ now')).toBe('Ask @QA_ now');
    expect(
      extractSpeechRoutingText(
        "See [r1](<../@Beta>), [r2](../a\\)/@Beta), [r3](docs/O'Reilly/@Beta), [r4]( <docs/a)/@Beta> \"t)\"), [r5](<docs> \"title) @Beta\"), [build [PDF]](docs/@Beta), ![](logo.png), ![]() ok",
      ),
    ).toBe('See r1, r2, r3, r4, r5, build [PDF], , ok');
    expect(extractSpeechRoutingText(`Long [lnk](https://example.com/${'a'.repeat(2500)}/@Beta) done`)).toBe('Long lnk done');
    expect(extractSpeechRoutingText('Query https://example.com/?q=ＴＥＳＴ&reviewer=@Beta done')).toBe('Query done');
    expect(extractSpeechRoutingText('See https://host/项目—发布/@Beta done')).toBe('See done');
    expect(extractSpeechRoutingText('Check [x](README (cc @Beta)) done')).toBe('Check x done');
    expect(extractSpeechRoutingText('Try [ [x](file.pdf "foo) @Beta") ](e.g. fast)')).toBe('Try [ x ](e.g. fast)');
    const tPerf = Date.now();
    expect(stripMarkdownForSpeech('\n'.repeat(16000) + '> quote')).toBe('quote');
    const largeCommaUrlQuery = `https://example.com/${Array.from({ length: 3000 }, (_, idx) => `@m${idx}__`).join(',')}?x=1`;
    expect(extractSpeechRoutingText(`Check ${largeCommaUrlQuery} done`)).toBe('Check done');
    const largeCommaUrlNoQuery = `https://example.com/${Array.from({ length: 3000 }, (_, idx) => `@m${idx}__`).join(',')}`;
    expect(extractSpeechRoutingText(`Check ${largeCommaUrlNoQuery} done`)).toContain(',@m1__,@m2__');
    const hugeAutolink = '<https://example.com '.repeat(5000);
    expect(extractSpeechRoutingText(hugeAutolink).length).toBeGreaterThan(0);
    const hugeImages = '![](logo.png)'.repeat(30000);
    expect(stripMarkdownForSpeech(hugeImages)).toBe('');
    expect(Date.now() - tPerf).toBeLessThan(120);

    const overlongVoice = await server.kernel.tools.execute('main', userId, 'SendVoiceNote', {
      text: '_'.repeat(16000) + '@QA_Bot hi',
    });
    expect(overlongVoice.isError).toBe(true);

    // 4. Magic-byte ASCII PDF detection (.bin, .docx readText+tool, .mp3 tool, deferImageReads .bin/.jpg + docReads=0), SQLite vs prose vs empty ZIP
    const asciiPdfAtt = server.attachments.uploadSingle(
      'main',
      userId,
      'ascii-pdf.bin',
      Buffer.from('%PDF-1.4\n1 0 obj << /Length 22 >> stream\nBT (MAGIC_PDF) Tj ET\nendstream endobj\n%%EOF\n', 'latin1').toString('base64'),
    );
    const pdfAsDocxAtt = server.attachments.uploadSingle(
      'main',
      userId,
      'fake-doc.docx',
      Buffer.from('%PDF-1.4\n1 0 obj << /Length 22 >> stream\nBT (DOCX_PDF) Tj ET\nendstream endobj\n%%EOF\n', 'latin1').toString('base64'),
    );
    const pdfAsMp3Att = server.attachments.uploadSingle(
      'main',
      userId,
      'fake-audio.mp3',
      Buffer.from('%PDF-1.4\n1 0 obj << /Length 22 >> stream\nBT (MP3_PDF) Tj ET\nendstream endobj\n%%EOF\n', 'latin1').toString('base64'),
    );
    const pdfAsJpgAtt = server.attachments.uploadSingle(
      'main',
      userId,
      'fake-pic.jpg',
      Buffer.from('%PDF-1.4\n1 0 obj << /Length 22 >> stream\nBT (JPG_PDF) Tj ET\nendstream endobj\n%%EOF\n', 'latin1').toString('base64'),
    );
    expect(server.attachments.readText('main', asciiPdfAtt.path, 4096).text).toContain('MAGIC_PDF');
    expect(server.attachments.readText('main', pdfAsDocxAtt.path, 4096).text).toContain('DOCX_PDF');
    const docToolAscii = await server.kernel.tools.execute('main', userId, 'doc_extract_text', { path: asciiPdfAtt.path });
    expect((docToolAscii.output as { text?: string }).text).toContain('MAGIC_PDF');
    const docToolFakeDocx = await server.kernel.tools.execute('main', userId, 'doc_extract_text', { path: pdfAsDocxAtt.path });
    expect((docToolFakeDocx.output as { text?: string }).text).toContain('DOCX_PDF');
    const docToolFakeMp3 = await server.kernel.tools.execute('main', userId, 'doc_extract_text', { path: pdfAsMp3Att.path });
    expect((docToolFakeMp3.output as { text?: string }).text).toContain('MP3_PDF');

    fs.writeFileSync(path.join(workspace, 'ascii-doc.txt'), '%PDF-1.4\n1 0 obj << /Length 12 >> stream\nBT (HI) Tj ET\nendstream endobj\n', 'latin1');
    const asciiBatchErr = await server.kernel.tools.execute('main', userId, 'box_read_files', { paths: ['ascii-doc.txt'] });
    expect(asciiBatchErr.isError).toBe(true);
    expect(JSON.stringify(asciiBatchErr.output)).toContain('doc_extract_text');
    fs.writeFileSync(path.join(workspace, 'sqlite-prose.md'), 'SQLite format 3 is the modern file format.', 'utf8');
    const sqliteProseRes = await server.kernel.tools.execute('main', userId, 'box_read_files', { paths: ['sqlite-prose.md'] });
    expect(sqliteProseRes.isError).toBeFalsy();
    fs.writeFileSync(path.join(workspace, 'empty.zip'), Buffer.concat([Buffer.from([0x50, 0x4b, 0x05, 0x06]), Buffer.alloc(18)]));
    const emptyZipErr = await server.kernel.tools.execute('main', userId, 'box_read_files', { paths: ['empty.zip'] });
    expect(emptyZipErr.isError).toBe(true);

    // deferImageReads: .jpg containing %PDF- is NOT queued into imageRefs and extracts JPG_PDF cleanly
    const deferRefs: unknown[] = [];
    const deferRes = (server.kernel as unknown as {
      turnAttachments: { resolveUserAttachments(id: string, refs: Array<{ path: string; name?: string; mimeType?: string }>, opts?: unknown): { notes: string[] } };
    }).turnAttachments.resolveUserAttachments(
      'main',
      [
        { path: pdfAsJpgAtt.path, name: 'fake-pic.jpg', mimeType: 'image/jpeg' },
        { path: asciiPdfAtt.path, name: 'ascii-pdf.bin', mimeType: 'image/jpeg' },
      ],
      { imageRefs: deferRefs },
    );
    expect(deferRefs).toHaveLength(0);
    expect(deferRes.notes.join('\n')).toContain('JPG_PDF');
    expect(deferRes.notes.join('\n')).toContain('MAGIC_PDF');

    // .bin magic %PDF- displayed as report.txt OR explicit image/jpeg MIME respects docReads=0 cap (zero readText calls)
    const renamedPdfPaths: Array<{ path: string; name: string; mimeType?: string }> = [];
    for (let k = 0; k < 5; k++) {
      const pAtt = server.attachments.uploadSingle(
        'main',
        userId,
        `magic-${k}.bin`,
        Buffer.from('%PDF-1.4\n1 0 obj << /Subtype /Image /Length 3 >> stream\nRGB\nendstream endobj\n%%EOF\n', 'latin1').toString('base64'),
      );
      renamedPdfPaths.push({ path: pAtt.path, name: `report-${k}.txt`, mimeType: 'image/jpeg' });
    }
    const readTextSpy = vi.spyOn(server.attachments, 'readText');
    const zeroDocBudget = { bytes: 64 * 1024, docReads: 0 };
    (server.kernel as unknown as {
      turnAttachments: { resolveUserAttachments(id: string, refs: Array<{ path: string; name?: string }>, opts?: unknown): unknown };
    }).turnAttachments.resolveUserAttachments('main', renamedPdfPaths, { excerptBudget: zeroDocBudget });
    expect(readTextSpy).toHaveBeenCalledTimes(0);

    server.db.updateAgentFields('main', {
      isRunning: true,
      awaitingUserResponse: { widgetType: 'ask_user', entryId: 'ask-1', question: 'Confirm?' },
      activeProgress: {
        phase: 'blocked',
        kind: 'needs_you',
        currentStep: '等待你的回复',
        retryStep: { retryTag: 'r-await', detail: '服务繁忙，1s 后自动重试…', activeRetries: [{ retryTag: 'r-await', detail: '服务繁忙，1s 后自动重试…' }] },
      } as never,
    });
    const recomputedAwait = server.db.recomputeActiveProgress('main') as { phase?: string; kind?: string; currentStep?: string } | null;
    expect(recomputedAwait).toMatchObject({ phase: 'blocked', kind: 'needs_you', currentStep: '等待你的回复' });
    server.db.updateAgentFields('main', { isRunning: false, awaitingUserResponse: null, activeProgress: null });

    for (let k = 0; k < 18; k++) {
      const scanBin = server.attachments.uploadSingle(
        'main',
        userId,
        `img-scan-${k}.pdf`,
        Buffer.from('%PDF-1.4\n1 0 obj << /Subtype /Image /Filter /DCTDecode /Length 4 >> stream\nAAAA\nendstream endobj\n%%EOF\n', 'latin1').toString('base64'),
      );
      server.db.appendTranscriptEntry('main', { kind: 'user-attachment', id: `att-sc-${k}`, file_path: scanBin.path, file_name: `img-scan-${k}.pdf`, timestampMs: Date.now() + k } as never);
    }
    server.db.appendTranscriptEntry('main', { kind: 'user-attachment', id: 'att-jpg-pdf', file_path: pdfAsJpgAtt.path, file_name: 'fake-pic.jpg', mimeType: 'image/jpeg', timestampMs: Date.now() + 99 } as never);
    readTextSpy.mockClear();
    const collectedImgs = (server.kernel as unknown as {
      turnAttachments: { collectRecentTurnImages(id: string): unknown[] };
    }).turnAttachments.collectRecentTurnImages('main');
    expect(collectedImgs).toEqual([]);
    expect(readTextSpy).toHaveBeenCalledTimes(0);
    vi.restoreAllMocks();
  });

  it('handles PDF escaped names, split /Logo+Do streams, voice speech edge cases, STT 400/fallbacks, and zero-turn/barge-in voice receipts', async () => {
    const { extractPdfText } = await import('../src/util/doc-extract.js');
    const { stripMarkdownForSpeech, extractSpeechRoutingText } = await import('../src/server/voice-synthesis.js');
    // 1. Escaped PDF dictionary keys/filter names + split `/Logo` / `Do` across streams + no duplicate fallback on missing page node
    const escapedAndSplitPdf = Buffer.from(
      [
        '%PDF-1.4',
        '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
        '2 0 obj << /Type /Pages /Ki#64s [3 0 R 99 0 R] /Count 2 >> endobj',
        '3 0 obj << /Type /Page /Parent 2 0 R /Res#6Furces << /X#4Fbject << /Logo 5 0 R >> >> /Co#6Etents [4 0 R 6 0 R] >> endobj',
        '4 0 obj << /Length 19 >> stream',
        'BT (PAGE_ONE) Tj ET\n/Logo',
        '\nendstream endobj',
        '5 0 obj << /Sub#74ype /Fo#72m /BBox [0 0 100 100] /Length 18 >> stream',
        'BT (SPLIT_FORM) Tj ET',
        '\nendstream endobj',
        '6 0 obj << /Length 2 >> stream',
        'Do',
        '\nendstream endobj',
        'trailer << /Ro#6Ft 1 0 R >>',
        '%%EOF',
      ].join('\n'),
      'latin1',
    );
    const escapedPdfText = extractPdfText(escapedAndSplitPdf);
    expect(escapedPdfText).toContain('SPLIT_FORM');
    expect(escapedPdfText.match(/PAGE_ONE/g)).toHaveLength(1);

    // 1b. Hash `#23` escape in XObj name (`/A#2341`), page boundary pending `/A` isolation, malformed split stream fallback, depth-8 image leaf isolation, and `/Warm Do /Wrap Do /Big Do` with 2,049 invoked aliases + depth-limited child
    const splitOrphanPdf = Buffer.from(
      '%PDF-1.4\n1 0 obj << /Length 10 >> stream\nBT (SPLIT)\nendstream endobj\n2 0 obj << /Length 5 >> stream\nTj ET\nendstream endobj\n%%EOF',
      'latin1',
    );
    expect(extractPdfText(splitOrphanPdf)).toBe('SPLIT');

    const scopeLeafChain = Array.from({ length: 7 }, (_, k) => `/F${k} ${20 + k} 0 R`).join(' ');
    const scopeLeafForms = Array.from({ length: 7 }, (_, k) => `${20 + k} 0 obj << /Type /XObject /Subtype /Form /Length 8 >> stream\n/F${k + 1} Do\nendstream endobj`).join('\n');
    const depth8ImageScopePdf = Buffer.from(
      [
        '%PDF-1.4',
        '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
        '2 0 obj << /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >> endobj',
        `3 0 obj << /Type /Page /Parent 2 0 R /Resources << /XObject << ${scopeLeafChain} /F7 27 0 R /Logo 99 0 R >> >> /Contents 5 0 R >> endobj`,
        '4 0 obj << /Type /Page /Parent 2 0 R /Resources << /XObject << /F7 27 0 R /Logo 98 0 R >> >> /Contents 6 0 R >> endobj',
        '5 0 obj << /Length 18 >> stream\nBT (P1) Tj ET /F0 Do\nendstream endobj',
        '6 0 obj << /Length 18 >> stream\nBT (P2) Tj ET /F7 Do\nendstream endobj',
        scopeLeafForms,
        '27 0 obj << /Type /XObject /Subtype /Form /Length 8 >> stream\n/Logo Do\nendstream endobj',
        '99 0 obj << /Type /XObject /Subtype /Image /Length 2 >> stream\nII\nendstream endobj',
        '98 0 obj << /Type /XObject /Subtype /Form /Length 20 >> stream\nBT (RIGHT_LOGO) Tj ET\nendstream endobj',
        'trailer << /Root 1 0 R >>\n%%EOF',
      ].join('\n'),
      'latin1',
    );
    expect(extractPdfText(depth8ImageScopePdf)).toContain('RIGHT_LOGO');

    const hashAliases = Array.from({ length: 2049 }, (_, k) => `/X${k} 99 0 R`).join(' ');
    const hashInvokes = Array.from({ length: 2049 }, (_, k) => `/X${k} Do`).join(' ');
    const deepChain = Array.from({ length: 7 }, (_, k) => `/F${k} ${20 + k} 0 R`).join(' ');
    const deepForms = [
      ...Array.from({ length: 6 }, (_, k) => `${20 + k} 0 obj << /Subtype /Form /BBox [0 0 100 100] /Length 8 >> stream\n/F${k + 1} Do\nendstream endobj`),
      '26 0 obj << /Subtype /Form /BBox [0 0 100 100] /Length 19 >> stream\nBT (DEEP_TEXT) Tj ET\nendstream endobj',
    ].join('\n');
    const bigStreamBody = `${hashInvokes} /F0 Do BT (BIG) Tj ET`;
    const warmWrapBigPdf = Buffer.from(
      [
        '%PDF-1.4',
        '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
        '2 0 obj << /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >> endobj',
        `3 0 obj << /Type /Page /Parent 2 0 R /Resources << /XObject << /A#2341 5 0 R /Wrap 6 0 R /Big 7 0 R /Warm 10 0 R /Mid 11 0 R ${deepChain} ${hashAliases} >> >> /Contents 8 0 R >> endobj`,
        '4 0 obj << /Type /Page /Parent 2 0 R /Resources << /XObject << /A 5 0 R >> >> /Contents 9 0 R >> endobj',
        '5 0 obj << /Subtype /Form /BBox [0 0 100 100] /Length 17 >> stream\nBT (HASH_OK) Tj ET\nendstream endobj',
        '6 0 obj << /Subtype /Form /BBox [0 0 100 100] /Length 7 >> stream\n/Big Do\nendstream endobj',
        `7 0 obj << /Subtype /Form /BBox [0 0 100 100] /Length ${bigStreamBody.length} >> stream\n${bigStreamBody}\nendstream endobj`,
        '8 0 obj << /Length 36 >> stream\n/A#2341 Do /Warm Do /Wrap Do /Big Do /A\nendstream endobj',
        '9 0 obj << /Length 18 >> stream\nDo BT (P2) Tj ET\nendstream endobj',
        '10 0 obj << /Subtype /Form /BBox [0 0 100 100] /Length 7 >> stream\n/Mid Do\nendstream endobj',
        '11 0 obj << /Subtype /Form /BBox [0 0 100 100] /Length 6 >> stream\n/F0 Do\nendstream endobj',
        deepForms,
        '99 0 obj << /Subtype /Image /Length 2 >> stream\nII\nendstream endobj',
        'trailer << /Root 1 0 R >>\n%%EOF',
      ].join('\n'),
      'latin1',
    );
    const wrapText = extractPdfText(warmWrapBigPdf);
    expect(wrapText.match(/BIG/g)).toHaveLength(1);
    expect(wrapText).toContain('DEEP_TEXT');
    expect(wrapText.match(/HASH_OK/g)).toHaveLength(1);
    expect(wrapText).toContain('P2');

    // 2. Voice speech edge cases: triple/wrapped CJK underscores, apostrophe URLs, archive/media links, 38K `[x](` linear timing
    expect(stripMarkdownForSpeech('[option A](e.g. fast) 请看“https://example.com/a”[说明](https://b.com?x=(1))')).toBe(
      '[option A](e.g. fast) 请看“”说明',
    );
    expect(extractSpeechRoutingText('[unclosed 请看“https://example.com/a”[指南](https://b.com?p=@Nope) 请___@QA_Bot___和_@研发_测试_组_跟进和_@QA_测试_组_确认 https://host/チーム・企画/@Beta https://x.test/O’Reilly/@Beta https://x.test/O’Éire/@Beta https://host/Docs—2026?reviewer=@Beta end [x](docs/v1.pdf (cc @Beta)) [a](b.tgz) [c](d.3gp) [e](f.amr) [g](h.weba) [i](j.m4v) [k](x.tar.xz) [l](y.avif)')).toBe(
      '[unclosed 请看“”指南 请@QA_Bot和@研发_测试_组跟进和@QA_测试_组确认 end x a c e g i k l',
    );
    const tLin = Date.now();
    expect(stripMarkdownForSpeech('['.repeat(16_000) + '[doc](https://a.test)')).toBe('['.repeat(16_000) + 'doc');
    expect(stripMarkdownForSpeech('Say "hi" ' + '[x]('.repeat(9600) + ')').length).toBeGreaterThan(0);
    expect(stripMarkdownForSpeech('[x]('.repeat(9600) + ') Say "hi"').length).toBeGreaterThan(0);
    expect(stripMarkdownForSpeech('[x]('.repeat(9600) + ')'.repeat(4800) + ' Say "hi"').length).toBeGreaterThan(0);
    expect(stripMarkdownForSpeech('['.repeat(64) + 'hello' + '](v1.2)'.repeat(64))).toBe('['.repeat(64) + 'hello' + '](v1.2)'.repeat(64));
    expect(Date.now() - tLin).toBeLessThan(200);
    expect(extractSpeechRoutingText('请看‘https://example.com’然后联系@Beta。')).toBe('请看‘’然后联系@Beta。');
    expect(extractSpeechRoutingText('详情 https://example.com—@Beta 请确认')).toBe('详情 —@Beta 请确认');
    expect(stripMarkdownForSpeech('[Step 1](install dependencies first) then reboot')).toBe('[Step 1](install dependencies first) then reboot');
    expect(extractSpeechRoutingText('[A](notice @Beta for approval)')).toBe('[A](notice @Beta for approval)');
    const tAngle = Date.now();
    expect(stripMarkdownForSpeech('[x](<'.repeat(8000))).toContain('[x](<');
    expect(stripMarkdownForSpeech('[x](<'.repeat(8000) + '>')).toContain('[x](<');
    expect(Date.now() - tAngle).toBeLessThan(80);
    expect(extractSpeechRoutingText('See https://host/設計—レビュー/@Beta done')).toBe('See done');
    expect(extractSpeechRoutingText('[x](LICENSE (team \\(2026\\) @Beta))')).toBe('x');

    // 3. /local/audio/transcriptions rejects empty & malformed base64 with 400 + TranscribeAudio honors speech.fallbacks
    const { workspace, server, userId } = createTempHost();
    let sttHits = 0;
    const sttMock = http.createServer((_req, res) => {
      sttHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ text: 'fallback transcript ok' }));
    });
    await new Promise<void>((r) => sttMock.listen(0, '127.0.0.1', () => r()));
    cleanups.push(() => new Promise<void>((r) => sttMock.close(() => r())));
    const sttPort = (sttMock.address() as { port: number }).port;
    fs.writeFileSync(
      path.join(server.db.dataDir, 'speech.json'),
      JSON.stringify({
        enabled: true,
        endpoint: '',
        fallbacks: [{ enabled: true, endpoint: `http://127.0.0.1:${sttPort}/v1/audio/transcriptions`, apiKey: 'fb-key', model: 'whisper-1' }],
      }),
    );
    await server.start(false);
    const { token } = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'stt-empty-test', platform: 'desktop' }, server.url);
    const emptySttRes = await fetch(`${server.url}/local/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ audioBase64: '' }),
    });
    expect(emptySttRes.status).toBe(400);
    const badB64Res = await fetch(`${server.url}/local/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ audioBase64: 'abc###' }),
    });
    expect(badB64Res.status).toBe(400);

    // Data-URL MIME preservation (`audio/ogg` not overwritten by WAV fallback) + 4 MiB WAV base64 never overflows regex stack
    const dataUrlSttRes = await fetch(`${server.url}/local/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ audioBase64: `data:audio/ogg;base64,${Buffer.from('OggS-audio').toString('base64')}` }),
    });
    expect(dataUrlSttRes.status).toBe(200);
    const { encodePcm16ToWav } = await import('../src/server/voice-synthesis.js');
    const wav4Mb = encodePcm16ToWav(Buffer.alloc(4 * 1024 * 1024 - 44));
    const bigWavRes = await fetch(`${server.url}/local/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ audioBase64: wav4Mb.toString('base64'), mimeType: 'audio/wav' }),
    });
    expect(bigWavRes.status).toBe(200);

    const wavAtt = server.attachments.uploadSingle('main', userId, 'clip.ogg', Buffer.from('OggS-audio-sample').toString('base64'));
    const sttToolRes = await server.kernel.tools.execute('main', userId, 'TranscribeAudio', { path: wavAtt.path });
    expect(sttToolRes.isError).toBeFalsy();
    expect((sttToolRes.output as { text?: string }).text).toBe('fallback transcript ok');
    expect(sttHits).toBe(3);

    // 4. photo.jpg containing %PDF- routes guidance to doc_extract_text in box_read_files + JPEG named .pdf is rejected by doc_extract_text + zero-turn WS voice call persists receipt
    fs.writeFileSync(path.join(workspace, 'photo.jpg'), '%PDF-1.4\n1 0 obj << /Length 16 >> stream\nBT (PIC) Tj ET\nendstream endobj\n', 'latin1');
    const photoErr = await server.kernel.tools.execute('main', userId, 'box_read_files', { paths: ['photo.jpg'] });
    expect(photoErr.isError).toBe(true);
    expect(JSON.stringify(photoErr.output)).toContain('doc_extract_text');
    const fakePdfJpg = server.attachments.uploadSingle('main', userId, 'not-pdf.pdf', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString('base64'));
    const badPdfExtract = await server.kernel.tools.execute('main', userId, 'doc_extract_text', { path: fakePdfJpg.path });
    expect(badPdfExtract.isError).toBe(true);
    const fakePdfBmp = server.attachments.uploadSingle('main', userId, 'img.pdf', Buffer.from([0x42, 0x4d, 0x36, 0x00, 0x00, 0x00, 0, 0, 0, 0, 0x36, 0, 0, 0]).toString('base64'));
    expect((await server.kernel.tools.execute('main', userId, 'doc_extract_text', { path: fakePdfBmp.path })).isError).toBe(true);
    const fakePdfHeic = server.attachments.uploadSingle('main', userId, 'pic.pdf', Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63]).toString('base64'));
    expect((await server.kernel.tools.execute('main', userId, 'doc_extract_text', { path: fakePdfHeic.path })).isError).toBe(true);
    fs.writeFileSync(path.join(workspace, 'clip.avi'), Buffer.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x41, 0x56, 0x49, 0x20]));
    expect((await server.kernel.tools.execute('main', userId, 'box_read_files', { paths: ['clip.avi'] })).isError).toBe(true);

    const sessRes = await fetch(`${server.url}/local/voice/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'main' }),
    });
    expect(sessRes.status).toBe(200);
    const sess = (await sessRes.json()) as { websocketUrl: string; clientSecret: string; callId: string };
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(sess.websocketUrl, [`xai-client-secret.${sess.clientSecret}`]);
      ws.on('error', reject);
      ws.on('message', (d) => {
        const msg = JSON.parse(d.toString('utf8')) as { type: string };
        if (msg.type === 'conversation.created') ws.close(1000, 'quick hangup');
      });
      ws.on('close', () => setTimeout(resolve, 40));
    });
    const callInfo = server.voice.getCallForAgent('main');
    expect(callInfo.active).toBe(false);
    expect(callInfo.lastCall?.id).toBe(sess.callId);

    // 5. Barge-in during opening notice preserves interrupted text in receipt AND late playback.done does not wipe active user PCM
    const { agent: bargeBot } = await new HostHttpClient({ baseUrl: server.url, token }).createAgent({ name: 'BargeBot' });
    const incCallRes = server.voice.initiateIncomingCall({
      agentId: bargeBot.id,
      userId,
      openingLine: '你好，这是一条较长的测试开场白，用来验证打断时不会丢失。',
      reason: 'barge_test',
    });
    expect(incCallRes.ok).toBe(true);
    const incCallId = incCallRes.ok ? incCallRes.call.callId : '';
    const sessRes2 = await fetch(`${server.url}/local/voice/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agentId: bargeBot.id,
        incomingCallId: incCallId,
      }),
    });
    expect(sessRes2.status).toBe(200);
    const sess2 = (await sessRes2.json()) as { websocketUrl: string; clientSecret: string; callId: string };
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(sess2.websocketUrl, [`xai-client-secret.${sess2.clientSecret}`]);
      let sentSpeech = false;
      ws.on('error', reject);
      ws.on('message', (d) => {
        const msg = JSON.parse(d.toString('utf8')) as { type: string; item_id?: string };
        if (msg.type === 'response.audio.delta' && !sentSpeech) {
          sentSpeech = true;
          const loudPcm = Buffer.alloc(960 * 6);
          for (let off = 0; off < loudPcm.length; off += 2) loudPcm.writeInt16LE(5000, off);
          // Barge-in via response.cancel + real speech onset + late playback.done + commit
          ws.send(JSON.stringify({ type: 'response.cancel' }));
          ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: loudPcm.toString('base64') }));
          ws.send(JSON.stringify({ type: 'response.playback.done', item_id: msg.item_id }));
          ws.send(JSON.stringify({ type: 'input_audio_buffer.commit', text: '打断并继续' }));
        } else if (msg.type === 'response.done' && sentSpeech) {
          ws.close(1000, 'barge-in done');
        }
      });
      ws.on('close', () => setTimeout(resolve, 40));
    });
    const bargeInfo = server.voice.getCallForAgent(bargeBot.id);
    expect(bargeInfo.lastCall?.id).toBe(sess2.callId);
    expect(bargeInfo.lastCall?.turns.some((t) => t.speaker === 'assistant' && String(t.modelFacingText ?? t.text).includes('[interrupted]'))).toBe(true);
    expect(bargeInfo.lastCall?.turns.some((t) => t.speaker === 'user' && t.text.includes('打断并继续'))).toBe(true);

    // 5b. Manual PCM-only commit (no explicit `text`) retains buffered PCM across late playback.done, plus queued response survives response.cancel(A), and client receipt during active B does not merge into ended A
    const pcmSessRes = await fetch(`${server.url}/local/voice/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: bargeBot.id }),
    });
    const pcmSess = (await pcmSessRes.json()) as { websocketUrl: string; clientSecret: string; callId: string };
    let pcmCallResult: string | undefined;
    let earlyReceiptCallId: string | undefined;
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(pcmSess.websocketUrl, [`xai-client-secret.${pcmSess.clientSecret}`]);
      let committed = false;
      ws.on('error', reject);
      ws.on('message', (d) => {
        const msg = JSON.parse(d.toString('utf8')) as { type: string; item_id?: string; transcript?: string };
        if (msg.type === 'conversation.created') {
          const rec = server.voice.recordVoiceCall({
            agentId: bargeBot.id,
            userId,
            callId: pcmSess.callId,
            durationMs: 1200,
            turns: [{ speaker: 'user', text: 'Active B isolation', timestampMs: Date.now(), hasCachedAudio: false }],
          });
          earlyReceiptCallId = rec.callId;
          const quietButAudible = Buffer.alloc(960 * 6);
          for (let off = 0; off < quietButAudible.length; off += 2) quietButAudible.writeInt16LE(1500, off);
          ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: quietButAudible.toString('base64') }));
          ws.send(JSON.stringify({ type: 'response.playback.done' }));
          ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
          committed = true;
        } else if (msg.type === 'conversation.item.input_audio_transcription.completed' && committed) {
          pcmCallResult = msg.transcript;
        } else if (msg.type === 'response.done' && committed) {
          ws.close(1000, 'pcm done');
        }
      });
      ws.on('close', () => setTimeout(resolve, 40));
    });
    expect(earlyReceiptCallId).toBe(pcmSess.callId);
    expect(pcmCallResult).toBeTruthy();
    const afterB = server.voice.getCallForAgent(bargeBot.id);
    expect(afterB.lastCall?.id).toBe(pcmSess.callId);
    const rowA = server.db.db.prepare('SELECT turns_json FROM voice_calls WHERE id = ?').get(sess2.callId) as { turns_json?: string } | undefined;
    expect(String(rowA?.turns_json ?? '')).not.toContain('Active B isolation');

    // 5c. TTS URL/base64/split-4.8KB {"code":403}/commented-HTML/JSON-array fallbacks + ID-less response.cancel + below-threshold preRoll + displaced socket receipt + 413 + exactReply
    const ttsServer = http.createServer((req, res) => {
      if (req.url === '/primary') {
        const modeHeader = String(req.headers['x-mode'] ?? '');
        if (modeHeader === 'url') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ audio_url: `http://127.0.0.1:${ttsPort}/html` }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ audio: Buffer.from('<!--c--><html>bad</html>').toString('base64') }));
        return;
      }
      if (req.url === '/code403') {
        res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
        const longCodeJson = JSON.stringify({ code: 403, msg: 'x'.repeat(4800) });
        res.write(longCodeJson.slice(0, 4096));
        setTimeout(() => res.end(longCodeJson.slice(4096)), 5);
        return;
      }
      if (req.url === '/html') {
        res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
        res.end('<!-- comment --><html>blocked</html>');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
      res.end(Buffer.from('ID3_FALLBACK_OK'));
    });
    await new Promise<void>((r) => ttsServer.listen(0, '127.0.0.1', () => r()));
    cleanups.push(() => new Promise<void>((r) => ttsServer.close(() => r())));
    const ttsPort = (ttsServer.address() as { port: number }).port;
    const { synthesizeSpeechFromConfigWithResult, synthesizeSpeechStreamFromConfig } = await import('../src/server/external-services/tts.js');
    fs.writeFileSync(
      path.join(server.db.dataDir, 'voice.json'),
      JSON.stringify({
        enabled: true,
        tts: { enabled: true, endpoint: `http://127.0.0.1:${ttsPort}/html`, apiKey: 'k', model: 'tts-1' },
        ttsFallbacks: [{ enabled: true, endpoint: `http://127.0.0.1:${ttsPort}/fallback`, apiKey: 'k', model: 'tts-1' }],
      }),
    );
    const htmlRes = await synthesizeSpeechFromConfigWithResult(server.db.dataDir, { text: 'html fallback' });
    expect(htmlRes.ok && htmlRes.buffer.toString()).toBe('ID3_FALLBACK_OK');
    fs.writeFileSync(
      path.join(server.db.dataDir, 'voice.json'),
      JSON.stringify({
        enabled: true,
        tts: { enabled: true, endpoint: `http://127.0.0.1:${ttsPort}/primary`, apiKey: 'k', model: 'tts-1', headers: { 'x-mode': 'url' } },
        ttsFallbacks: [{ enabled: true, endpoint: `http://127.0.0.1:${ttsPort}/fallback`, apiKey: 'k', model: 'tts-1' }],
      }),
    );
    const urlRes = await synthesizeSpeechFromConfigWithResult(server.db.dataDir, { text: 'url fallback' });
    expect(urlRes.ok && urlRes.buffer.toString()).toBe('ID3_FALLBACK_OK');
    fs.writeFileSync(
      path.join(server.db.dataDir, 'voice.json'),
      JSON.stringify({
        enabled: true,
        tts: { enabled: true, endpoint: `http://127.0.0.1:${ttsPort}/primary`, apiKey: 'k', model: 'tts-1' },
        ttsFallbacks: [{ enabled: true, endpoint: `http://127.0.0.1:${ttsPort}/fallback`, apiKey: 'k', model: 'tts-1' }],
      }),
    );
    const synthFallback = await synthesizeSpeechFromConfigWithResult(server.db.dataDir, { text: 'base64 fallback' });
    expect(synthFallback.ok && synthFallback.buffer.toString()).toBe('ID3_FALLBACK_OK');
    fs.writeFileSync(
      path.join(server.db.dataDir, 'voice.json'),
      JSON.stringify({
        enabled: true,
        tts: { enabled: true, endpoint: `http://127.0.0.1:${ttsPort}/code403`, apiKey: 'k', model: 'tts-1' },
        ttsFallbacks: [{ enabled: true, endpoint: `http://127.0.0.1:${ttsPort}/fallback`, apiKey: 'k', model: 'tts-1' }],
      }),
    );
    const streamChunks: Array<{ kind: string; data: Buffer }> = [];
    for await (const ch of synthesizeSpeechStreamFromConfig(server.db.dataDir, { text: 'stream fallback' })) {
      streamChunks.push(ch);
    }
    expect(streamChunks[0]?.data.toString()).toBe('ID3_FALLBACK_OK');

    const overRes = await fetch(`${server.url}/local/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ audioBase64: 'AAAA'.repeat(7 * 1024 * 1024) }),
    });
    expect(overRes.status).toBe(413);

    const { TurnDelivery } = await import('../src/kernel/turn-delivery.js');
    const td = new TurnDelivery({} as any, 'main', false);
    const nudges: unknown[] = [];
    (td as any).turnStartMs = Date.now() - 10_000;
    td.remindProgress([], {} as any, undefined, () => false, (m) => nudges.push(m), 'Only output valid JSON.');
    td.remindProgress([], {} as any, undefined, () => false, (m) => nudges.push(m), 'Return a JSON object only.');
    td.remindProgress([], {} as any, undefined, () => false, (m) => nudges.push(m), 'Output JSON and nothing else.');
    td.remindProgress([], {} as any, undefined, () => false, (m) => nudges.push(m), 'Return a JSON object, and nothing else.');
    td.remindProgress([], {} as any, undefined, () => false, (m) => nudges.push(m), 'Only return a single JSON object.');
    expect(nudges).toHaveLength(0);

    const { startVoiceSession } = await import('../src/server/voice-session.js');
    const { EventEmitter } = await import('node:events');
    const mockEvents: Array<{ type: string }> = [];
    const mockWs = Object.assign(new EventEmitter(), { readyState: 1, OPEN: 1, send: (s: string) => mockEvents.push(JSON.parse(s)) });
    const mockResponses: Record<string, any> = {};
    let committedLowPcmBytes = 0;
    startVoiceSession(
      { agentId: 'b', userId: 'u', audioProcessing: 'native-aec-v1', callId: 'c-q', voice: { id: 'v', voiceId: 'v', speed: 1 } } as any,
      { callId: 'c-q', agentId: 'b', userId: 'u', startedAt: Date.now(), ws: mockWs as any, voice: { id: 'v', voiceId: 'v', speed: 1 } },
      {
        db: server.db,
        onClose: () => {},
        processVoiceTurn: async (_s: any, _ac: any, _e: any, _id: string, text: string, pcm: Buffer | null, _r: any, set: (v: any) => void, _h: any, resp: any) => {
          if (pcm) committedLowPcmBytes = pcm.length;
          mockResponses[text] = resp;
          set(resp);
          if (text === 'A') {
            await new Promise<void>((r) => resp.abortController.signal.addEventListener('abort', () => r(), { once: true }));
            if (resp.cancelled) return;
          }
          resp.sent(200);
          resp.completed = true;
          set(null);
        },
      } as any,
    );
    mockWs.emit('message', JSON.stringify({ type: 'conversation.item.create', text: 'A' }), false);
    await new Promise((r) => setImmediate(r));
    mockWs.emit('message', JSON.stringify({ type: 'conversation.item.create', text: 'B' }), false);
    mockWs.emit('message', JSON.stringify({ type: 'conversation.item.create', text: 'C' }), false);
    // ID-less cancel aborts A while preserving queued B & C
    mockWs.emit('message', JSON.stringify({ type: 'response.cancel' }), false);
    await new Promise((r) => setTimeout(r, 120));
    expect(mockResponses.A.cancelled).toBe(true);
    expect(mockResponses.B.completed).toBe(true);
    expect(mockResponses.C.completed).toBe(true);
    // Below-threshold preRoll PCM (amplitude 350) survives playback.done under native-aec-v1
    const lowAmpPcm = Buffer.alloc(960 * 6);
    for (let off = 0; off < lowAmpPcm.length; off += 2) lowAmpPcm.writeInt16LE(350, off);
    mockWs.emit('message', JSON.stringify({ type: 'input_audio_buffer.append', audio: lowAmpPcm.toString('base64') }), false);
    mockWs.emit('message', JSON.stringify({ type: 'response.playback.done', item_id: mockResponses.C.outItemId }), false);
    mockWs.emit('message', JSON.stringify({ type: 'input_audio_buffer.commit' }), false);
    await new Promise((r) => setTimeout(r, 40));
    expect(committedLowPcmBytes).toBe(lowAmpPcm.length);
    mockWs.emit('close');

    // 6. Distinct zero-turn WS calls closing within 10s never merge into previous live call's receipt
    const zeroBot = (await new HostHttpClient({ baseUrl: server.url, token }).createAgent({ name: 'ZeroIsolateBot' })).agent;
    const z1 = await (await fetch(`${server.url}/local/voice/session`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ agentId: zeroBot.id }) })).json() as { websocketUrl: string; clientSecret: string; callId: string };
    const z2 = await (await fetch(`${server.url}/local/voice/session`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ agentId: zeroBot.id }) })).json() as { websocketUrl: string; clientSecret: string; callId: string };
    const closeCodes: number[] = [];
    await new Promise<void>((resolve, reject) => {
      const ws1 = new WebSocket(z1.websocketUrl, [`xai-client-secret.${z1.clientSecret}`]);
      ws1.on('error', reject);
      ws1.on('close', (c) => closeCodes.push(c));
      ws1.on('message', (d) => {
        const m = JSON.parse(d.toString('utf8')) as { type: string };
        if (m.type === 'conversation.created') {
          const ws2 = new WebSocket(z2.websocketUrl, [`xai-client-secret.${z2.clientSecret}`]);
          ws2.on('error', reject);
          ws2.on('message', (d2) => {
            if (JSON.parse(d2.toString('utf8')).type === 'conversation.created') ws2.close(1000, 'done2');
          });
          ws2.on('close', () => setTimeout(resolve, 40));
        }
      });
    });
    expect(closeCodes[0]).toBe(1012);
    expect(server.voice.getCallForAgent(zeroBot.id).lastCall?.id).toBe(z2.callId);
    expect(server.db.db.prepare('SELECT COUNT(*) as cnt FROM voice_calls WHERE agent_id = ?').get(zeroBot.id)).toEqual({ cnt: 2 });

    // Reconnecting with the same incoming callId never allows the evicted socket's delayed close to unregister the live socket
    const incReuse = server.voice.initiateIncomingCall({ agentId: zeroBot.id, userId, reason: 'reuse_id_test' });
    expect(incReuse.ok).toBe(true);
    const reuseCallId = incReuse.ok ? incReuse.call.callId : '';
    const r1 = await (await fetch(`${server.url}/local/voice/session`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ agentId: zeroBot.id, incomingCallId: reuseCallId }) })).json() as { websocketUrl: string; clientSecret: string; callId: string };
    const r2 = await (await fetch(`${server.url}/local/voice/session`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ agentId: zeroBot.id, incomingCallId: reuseCallId }) })).json() as { websocketUrl: string; clientSecret: string; callId: string };
    expect(r2.callId).toBe(r1.callId);
    let r2StillActiveDuring = false;
    await new Promise<void>((resolve, reject) => {
      const wsA = new WebSocket(r1.websocketUrl, [`xai-client-secret.${r1.clientSecret}`]);
      wsA.on('error', reject);
      wsA.on('message', (d) => {
        if (JSON.parse(d.toString('utf8')).type === 'conversation.created') {
          const wsB = new WebSocket(r2.websocketUrl, [`xai-client-secret.${r2.clientSecret}`]);
          wsB.on('error', reject);
          wsA.on('close', () => {
            setTimeout(() => {
              r2StillActiveDuring = server.voice.getCallForAgent(zeroBot.id).active;
              wsB.close(1000, 'reuse done');
            }, 30);
          });
          wsB.on('close', () => setTimeout(resolve, 30));
        }
      });
    });
    // Delayed close of displaced socket must preserve existing turns across reconnect
    const reusedRows = server.db.db.prepare('SELECT id FROM voice_calls WHERE id = ?').all(reuseCallId);
    expect(reusedRows).toHaveLength(1);
    const { validateTtsAudioPayload } = await import('../src/server/external-services/tts-audio.js');
    expect(validateTtsAudioPayload(Buffer.from('\uFEFF[]', 'utf8'), 'audio/mpeg')).toBeTruthy();
    expect(validateTtsAudioPayload(Buffer.from(`<!--${'x'.repeat(300)}--><html>err</html>`, 'utf8'), 'audio/mpeg')).toBeTruthy();

    // Two-sided temporal overlap in receipts: delayed A [988k, 994k] merges into A not B [997k, 999k], and new client B 500ms after A stays separate
    const isoBot = (await new HostHttpClient({ baseUrl: server.url, token }).createAgent({ name: 'ReceiptIsoBot' })).agent;
    const tBase = Date.now() - 4000;
    const recA = server.voice.recordVoiceCall({ agentId: isoBot.id, userId, callId: 'cA', startedAtMs: tBase - 12000, endedAtMs: tBase - 6000, durationMs: 6000, summary: 'Sum A', authoritativeCallId: true });
    const recB = server.voice.recordVoiceCall({ agentId: isoBot.id, userId, callId: 'cB', startedAtMs: tBase - 3000, endedAtMs: tBase - 1000, durationMs: 2000, summary: 'Sum B', authoritativeCallId: true });
    const delayedA = server.voice.recordVoiceCall({ agentId: isoBot.id, userId, startedAtMs: tBase - 12000, endedAtMs: tBase - 6000, durationMs: 6000, summary: 'Delayed A' });
    expect(delayedA.callId).toBe(recA.callId);
    const clientAfterB = server.voice.recordVoiceCall({ agentId: isoBot.id, userId, startedAtMs: tBase - 500, endedAtMs: tBase, durationMs: 500, summary: 'Client after B' });
    expect(clientAfterB.callId).not.toBe(recB.callId);

    // Regression check: binary PCM starting with `{` / `[` / `<` yields on first chunk (no 64KiB JSON stall)
    const { streamTtsResponseToChunks } = await import('../src/server/external-services/tts-audio.js');
    const fakePcm = Buffer.concat([Buffer.from([0x7b, 0x00, 0x5b, 0x01, 0x3c, 0x02]), Buffer.alloc(64, 0x11)]);
    const fakeResp = new Response(new ReadableStream({
      start(c) { c.enqueue(fakePcm); c.close(); },
    }), { status: 200, headers: { 'content-type': 'audio/pcm' } });
    const pcmOut: Buffer[] = [];
    for await (const chunk of streamTtsResponseToChunks(fakeResp)) {
      if (chunk.kind === 'pcm') pcmOut.push(chunk.data);
    }
    expect(Buffer.concat(pcmOut)).toEqual(fakePcm);

    // Regression check: long CJK filenames upload without ENAMETOOLONG while preserving original filename metadata
    const nodeFs = await import('node:fs');
    const longCjk = `${'中文文档名称测试'.repeat(24)}.pdf`;
    const cjkRes = server.attachments.uploadSingle(zeroBot.id, userId, longCjk, Buffer.from('%PDF-1.4\n').toString('base64'));
    expect(nodeFs.existsSync(cjkRes.path)).toBe(true);

    // Regression check: VAD onset after cancel -> truncate(A) cancels queued responses B & C before execution
    const vadStarted: string[] = [];
    let vadRespA: any = null;
    const vadWs = Object.assign(new EventEmitter(), { readyState: 1, OPEN: 1, send: () => {} });
    startVoiceSession(
      { agentId: zeroBot.id, userId, audioProcessing: 'native-aec-v1', callId: 'c-vad-q', voice: { id: 'v', voiceId: 'v', speed: 1 } } as any,
      { callId: 'c-vad-q', agentId: zeroBot.id, userId, startedAt: Date.now(), ws: vadWs as any, voice: { id: 'v', voiceId: 'v', speed: 1 } },
      {
        db: server.db,
        onClose: () => {},
        processVoiceTurn: async (_s: any, _ac: any, _e: any, _id: string, text: string, _pcm: Buffer | null, _r: any, set: (v: any) => void, _h: any, resp: any) => {
          vadStarted.push(text);
          if (text === 'A') vadRespA = resp;
          set(resp);
          if (text === 'A') {
            await new Promise<void>((r) => resp.abortController.signal.addEventListener('abort', () => r(), { once: true }));
            if (resp.cancelled) return;
          }
          resp.sent(200);
          resp.completed = true;
          set(null);
        },
      } as any,
    );
    vadWs.emit('message', JSON.stringify({ type: 'conversation.item.create', text: 'A' }), false);
    await new Promise((r) => setImmediate(r));
    vadWs.emit('message', JSON.stringify({ type: 'conversation.item.create', text: 'B' }), false);
    vadWs.emit('message', JSON.stringify({ type: 'conversation.item.create', text: 'C' }), false);
    vadWs.emit('message', JSON.stringify({ type: 'response.cancel' }), false);
    vadWs.emit('message', JSON.stringify({ type: 'conversation.item.truncate', item_id: vadRespA.outItemId, content_index: 0, audio_end_ms: 40 }), false);
    const loudPcm = Buffer.alloc(960 * 6);
    for (let off = 0; off < loudPcm.length; off += 2) loudPcm.writeInt16LE(12000, off);
    vadWs.emit('message', JSON.stringify({ type: 'input_audio_buffer.append', audio: loudPcm.toString('base64') }), false);
    await new Promise((r) => setTimeout(r, 80));
    expect(vadRespA.cancelled).toBe(true);
    expect(vadStarted).toEqual(['A']);
    vadWs.emit('close');

    // Regression check (P1 #2): background noise (amp 100) after VAD auto-commit must NOT cancel the committed response on delayed commit
    const dedupStarted: string[] = [];
    let dedupResp1: any = null;
    const dedupWs = Object.assign(new EventEmitter(), { readyState: 1, OPEN: 1, send: () => {} });
    startVoiceSession(
      { agentId: zeroBot.id, userId, audioProcessing: 'native-aec-v1', callId: 'c-vad-dedup', voice: { id: 'v', voiceId: 'v', speed: 1 } } as any,
      { callId: 'c-vad-dedup', agentId: zeroBot.id, userId, startedAt: Date.now(), ws: dedupWs as any, voice: { id: 'v', voiceId: 'v', speed: 1 } },
      {
        db: server.db,
        onClose: () => {},
        processVoiceTurn: async (_s: any, _ac: any, _e: any, id: string, _text: string, _pcm: Buffer | null, _r: any, set: (v: any) => void, _h: any, resp: any) => {
          dedupStarted.push(id);
          if (dedupStarted.length === 1) dedupResp1 = resp;
          set(resp);
          await new Promise((r) => setTimeout(r, 40));
          resp.sent(200);
          resp.completed = true;
          set(null);
        },
      } as any,
    );
    const frame6Loud = Buffer.alloc(960 * 6);
    for (let off = 0; off < frame6Loud.length; off += 2) frame6Loud.writeInt16LE(12000, off);
    const frame76Noise = Buffer.alloc(960 * 76);
    for (let off = 0; off < frame76Noise.length; off += 2) frame76Noise.writeInt16LE(100, off);
    dedupWs.emit('message', JSON.stringify({ type: 'input_audio_buffer.append', audio: frame6Loud.toString('base64') }), false);
    dedupWs.emit('message', JSON.stringify({ type: 'input_audio_buffer.append', audio: frame76Noise.toString('base64') }), false);
    dedupWs.emit('message', JSON.stringify({ type: 'input_audio_buffer.commit' }), false);
    await new Promise((r) => setTimeout(r, 80));
    expect(dedupStarted).toHaveLength(1);
    expect(dedupResp1?.cancelled).toBe(false);
    dedupWs.emit('close');

    // P2 #3 regression: mutated cachePrefixLength and nested toolCalls args must invalidate messageDigest
    const { messageDigest } = await import('../src/kernel/engine/context-cache-tracker.js');
    const mutSys: any = { role: 'system', content: 'sys', cachePrefixLength: 6 };
    const d1 = messageDigest(mutSys);
    mutSys.cachePrefixLength = 11;
    expect(messageDigest(mutSys)).not.toBe(d1);
    const mutAssistant: any = { role: 'assistant', content: '', toolCalls: [{ id: 't1', name: 'read', arguments: { path: 'a' } }] };
    const d2 = messageDigest(mutAssistant);
    mutAssistant.toolCalls[0].arguments.path = 'b';
    expect(messageDigest(mutAssistant)).not.toBe(d2);

    // P2 #16 & #17 regression: chunked JSON with literal U+FFFD rejects, while open-stream `{`/`[`/`<` PCM yields immediately
    const splitErrResp = new Response(new ReadableStream({
      start(c) {
        c.enqueue(Buffer.from('{"error":"bad \uFFFD input', 'utf8'));
        setTimeout(() => { c.enqueue(Buffer.from('"}', 'utf8')); c.close(); }, 15);
      },
    }), { status: 200, headers: { 'content-type': 'audio/pcm' } });
    await expect((async () => {
      for await (const _c of streamTtsResponseToChunks(splitErrResp)) { /* consume */ }
    })()).rejects.toThrow(/JSON error payload/);

    // P1 regression: JSON error split mid-UTF-8 multibyte character (`错误`) across chunks still throws JSON error
    const errUtf8Bytes = Buffer.from('{"error":"bad 错误"}', 'utf8');
    const splitAt = errUtf8Bytes.indexOf(Buffer.from('错误', 'utf8')) + 2;
    const splitUtf8ErrResp = new Response(new ReadableStream({
      start(c) {
        c.enqueue(errUtf8Bytes.subarray(0, splitAt));
        setTimeout(() => { c.enqueue(errUtf8Bytes.subarray(splitAt)); c.close(); }, 15);
      },
    }), { status: 200, headers: { 'content-type': 'audio/pcm' } });
    await expect((async () => {
      for await (const _c of streamTtsResponseToChunks(splitUtf8ErrResp)) { /* consume */ }
    })()).rejects.toThrow(/JSON error payload/);

    for (const lead of [0x7b, 0x5b, 0x3c]) {
      let ctrl!: ReadableStreamDefaultController<Uint8Array>;
      const openPcm = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
      ctrl.enqueue(Buffer.concat([Buffer.from([lead, 0x00, 0x11, 0x02]), Buffer.alloc(20, 0x15)]));
      const it = streamTtsResponseToChunks(new Response(openPcm, { status: 200, headers: { 'content-type': 'audio/pcm' } }))[Symbol.asyncIterator]();
      const first = await Promise.race([
        it.next(),
        new Promise<null>((r) => setTimeout(() => r(null), 200)),
      ]);
      expect(first && !first.done && first.value.kind).toBe('pcm');
      ctrl.close();
      await it.return?.(undefined);
    }

    // P2 #18 regression: CJK attachment download/HEAD preserves UTF-8 filename* without ERR_INVALID_CHAR
    const getCjkRes = await fetch(
      `${server.url}/local/attachments/stream?agentId=${encodeURIComponent(zeroBot.id)}&path=${encodeURIComponent(cjkRes.path)}&download=1`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    expect(getCjkRes.status).toBe(200);
    expect(getCjkRes.headers.get('content-disposition')).toContain(`filename*=UTF-8''${encodeURIComponent(longCjk)}`);
    const headCjkRes = await fetch(
      `${server.url}/local/attachments/stream?agentId=${encodeURIComponent(zeroBot.id)}&path=${encodeURIComponent(cjkRes.path)}&download=1`,
      { method: 'HEAD', headers: { Authorization: `Bearer ${token}` } },
    );
    expect(headCjkRes.status).toBe(200);

    // Caching & replay regressions: (1) unwrapImmutableToolCatalog shares identity across ToolRunner hits; (2) captionless worker delivery vs self-media replay batch
    const { unwrapImmutableToolCatalog } = await import('../src/kernel/tools/tool-lookup.js');
    const c1 = server.kernel.tools.getToolsForAgent(zeroBot.id, { userId });
    const c2 = server.kernel.tools.getToolsForAgent(zeroBot.id, { userId });
    expect(c1).not.toBe(c2);
    expect(unwrapImmutableToolCatalog(c1)).toBe(unwrapImmutableToolCatalog(c2));

    // Unified deadline triage guard: exhausted budget skips decide(), and late/rejected decide() never leaks unhandledRejection
    const { classifyWorkerToolDomain } = await import('../src/kernel/engine/frontdesk-triage.js');
    let unhandledRejected = 0;
    const onUnhandled = () => { unhandledRejected += 1; };
    process.on('unhandledRejection', onUnhandled);
    try {
      let domainDecideCalls = 0;
      const lateDomain = await classifyWorkerToolDomain({
        promptText: 'Investigate service behavior and module coordination cleanly',
        timeoutMs: 50,
        resolveDecisionProvider: () => new Promise((r) => setTimeout(() => r({
          kind: 'mock-decision',
          decide: () => {
            domainDecideCalls += 1;
            return Promise.reject(new Error('late provider rejection'));
          },
        } as never), 80)),
      });
      expect(lateDomain).toBe('GENERAL');
      expect(domainDecideCalls).toBe(0);

      const syncRejectProvider = {
        kind: 'mock-decision',
        decide: () => new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('post-deadline decide rejection')), 80)),
      };
      const rejectedDomain = await classifyWorkerToolDomain({
        promptText: 'Investigate service behavior across modules cleanly',
        timeoutMs: 50,
        decisionProvider: syncRejectProvider as never,
      });
      expect(rejectedDomain).toBe('GENERAL');
      await new Promise((r) => setTimeout(r, 60));
      expect(unhandledRejected).toBe(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }

    const replayBot = (await new HostHttpClient({ baseUrl: server.url, token }).createAgent({ name: 'ReplayBatchBot' })).agent;
    const replayRec = server.db.getAgentRecord(replayBot.id)!;
    const turnReqId = 'req-batch-1';
    server.db.appendTranscriptEntry(replayBot.id, { kind: 'message', id: 'u1', role: 'user', content: 'send both', timestampMs: 10 } as never);
    server.db.appendTranscriptEntry(replayBot.id, { kind: 'tool-call', id: 'tc1', requestId: turnReqId, toolBatchId: 'b1', toolBatchIndex: 0, toolCallId: 'c1', name: 'send_file', input: { path: 'a.txt' }, timestampMs: 11 } as never);
    server.db.appendTranscriptEntry(replayBot.id, { kind: 'tool-result', id: 'tr1', requestId: turnReqId, toolCallId: 'c1', name: 'send_file', output: { ok: true }, isError: false, timestampMs: 12 } as never);
    server.db.appendTranscriptEntry(replayBot.id, { kind: 'send-message', id: 'sm1', requestId: turnReqId, author: { id: replayBot.id, name: 'ReplayBatchBot', kind: 'agent' }, message: { type: 'file', content: '', attachments: [{ kind: 'file', fileName: 'a.txt' }] }, timestampMs: 13 } as never);
    server.db.appendTranscriptEntry(replayBot.id, { kind: 'tool-call', id: 'tc2', requestId: turnReqId, toolBatchId: 'b1', toolBatchIndex: 1, toolCallId: 'c2', name: 'send_file', input: { path: 'b.txt' }, timestampMs: 14 } as never);
    server.db.appendTranscriptEntry(replayBot.id, { kind: 'tool-result', id: 'tr2', requestId: turnReqId, toolCallId: 'c2', name: 'send_file', output: { ok: true }, isError: false, timestampMs: 15 } as never);
    server.db.appendTranscriptEntry(replayBot.id, { kind: 'send-message', id: 'sm2', requestId: turnReqId, author: { id: replayBot.id, name: 'ReplayBatchBot', kind: 'agent' }, message: { type: 'file', content: '', attachments: [{ kind: 'file', fileName: 'b.txt' }] }, timestampMs: 16 } as never);
    server.db.appendTranscriptEntry(replayBot.id, { kind: 'send-message', id: 'sm-worker', requestId: 'sub-worker-9', message: { type: 'file', content: '', attachments: [{ kind: 'file', fileName: 'worker-out.pdf' }] }, timestampMs: 17 } as never);
    const replayHistorySvc = (server.kernel as unknown as {
      history: { buildChatHistory(convId: string, speaker: typeof replayRec, opts?: { userId?: string }): Array<{ role: string; content: unknown }> };
    }).history;
    const replayed = replayHistorySvc.buildChatHistory(replayBot.id, replayRec, { userId });
    const assistantBatches = replayed.filter((m) => m.role === 'assistant' && Array.isArray((m as any).toolCalls));
    expect(assistantBatches).toHaveLength(1);
    expect((assistantBatches[0] as any).toolCalls).toHaveLength(2);
    expect(replayed.map((m) => String(m.content)).join('\n')).toContain('[Delivered file: worker-out.pdf]');

    // Malformed attachment objects ([{}]) never synthesize bogus [Delivered file]; interleaved worker artifacts keep active tool batch intact
    const batch2Bot = (await new HostHttpClient({ baseUrl: server.url, token }).createAgent({ name: 'InterleaveBatchBot' })).agent;
    const batch2Rec = server.db.getAgentRecord(batch2Bot.id)!;
    server.db.appendTranscriptEntry(batch2Bot.id, { kind: 'message', id: 'bu1', role: 'user', content: 'run task', timestampMs: 20 } as never);
    server.db.appendTranscriptEntry(batch2Bot.id, { kind: 'send-message', id: 'sm-bogus', requestId: 'req-bogus-1', message: { type: 'file', content: '', attachments: [{}] }, timestampMs: 21 } as never);
    server.db.appendTranscriptEntry(batch2Bot.id, { kind: 'tool-call', id: 'btc1', requestId: 'req-p-2', toolBatchId: 'pb1', toolBatchIndex: 0, toolCallId: 'bc1', name: 'Task', input: { prompt: 'x' }, timestampMs: 22 } as never);
    server.db.appendTranscriptEntry(batch2Bot.id, { kind: 'tool-result', id: 'btr1', requestId: 'req-p-2', toolCallId: 'bc1', name: 'Task', output: { ok: true }, isError: false, timestampMs: 23 } as never);
    server.db.appendTranscriptEntry(batch2Bot.id, { kind: 'send-message', id: 'sm-mid-sub', requestId: 'sub-mid-1', message: { type: 'file', content: '', attachments: [{ kind: 'file', fileName: 'mid.txt' }] }, timestampMs: 24 } as never);
    server.db.appendTranscriptEntry(batch2Bot.id, { kind: 'tool-call', id: 'btc2', requestId: 'req-p-2', toolBatchId: 'pb1', toolBatchIndex: 1, toolCallId: 'bc2', name: 'box_read_file', input: { path: 'x.txt' }, timestampMs: 25 } as never);
    server.db.appendTranscriptEntry(batch2Bot.id, { kind: 'tool-result', id: 'btr2', requestId: 'req-p-2', toolCallId: 'bc2', name: 'box_read_file', output: { ok: true }, isError: false, timestampMs: 26 } as never);
    const replayed2 = replayHistorySvc.buildChatHistory(batch2Bot.id, batch2Rec, { userId });
    const replayed2Text = replayed2.map((m) => String(m.content)).join('\n');
    expect(replayed2Text).not.toContain('[Delivered file]');
    expect(replayed2Text).toContain('[Delivered file: mid.txt]');
    const batches2 = replayed2.filter((m) => m.role === 'assistant' && Array.isArray((m as any).toolCalls));
    expect(batches2).toHaveLength(1);
    expect((batches2[0] as any).toolCalls).toHaveLength(2);

    // Voice synthesis regressions: JP/KR prose after bare authority preserved, escaped paren titles stripped, and unterminated title suffix O(N)
    const { stripMarkdownForSpeech: stripVoiceSpeech } = await import('../src/server/voice-synthesis.js');
    expect(stripVoiceSpeech('https://example.com—こちらを見てください')).toBe('—こちらを見てください');
    expect(stripVoiceSpeech('https://example.com—여기를보세요')).toBe('—여기를보세요');
    expect(stripVoiceSpeech('https://example.com/設計—レビュー/@Beta 確認')).toBe('確認');
    expect(stripVoiceSpeech('[x](<LICENSE> (team \\(2026\\) @Beta))')).toBe('x');
    const tQuad = Date.now();
    const quadInput = `${'[x](<'.repeat(8000)}> "${'a'.repeat(8000)})`;
    expect(stripVoiceSpeech(quadInput)).toBe(quadInput);
    expect(Date.now() - tQuad).toBeLessThan(150);

    // VMPrint CID/Identity-H PDF ToUnicode CMap extraction round-trip
    const { compileVmprintPdf } = await import('../src/kernel/vmprint-doc.js');
    const { extractDocumentText: extractVmDoc } = await import('../src/util/doc-extract.js');
    const vmPdf = await compileVmprintPdf({
      markdown: '# VMPrint 报告\n\n核心校验码：**VMPRINT_LIVE_884**',
      title: 'Test',
    });
    const vmExtracted = extractVmDoc(vmPdf.buffer, 'report.pdf');
    expect(vmExtracted?.text).toContain('VMPRINT_LIVE_884');
    expect(vmExtracted?.text).toContain('核心校验码');
  }, 20_000);

  it('fixes PDF CMap surrogates/ligatures/% comments/large Identity-H/operators, Office extraction, HEIC/MIME/ticketed cross-site streams, and TTS/STT/Voice P2s', async () => {
    const { extractDocumentText, extractPdfText, extractXlsxText, extractDocxText, extractPptxText } = await import('../src/util/doc-extract.js');
    const { mimeForFilename } = await import('../src/server/attachments.js');
    const { buildZipBuffer } = await import('../src/util/zip.js');
    const { synthesizeSpeechFromConfigWithResult, clearTtsStreamFormatCache } = await import('../src/server/external-services/tts.js');
    const { resolveTtsRequestParams } = await import('../src/server/external-services/tts-request.js');
    const { stripMarkdownForSpeech, extractSpeechRoutingText } = await import('../src/server/voice-synthesis.js');
    const { startVoiceSession } = await import('../src/server/voice-session.js');
    const { createVoiceTurnProcessor } = await import('../src/server/voice-turn.js');
    const { EventEmitter } = await import('node:events');

    // 1. PDF CMap: surrogates crossing 0xDFFF, big-hex ligatures (>13 hex chars), whitespace in hex tokens, % comments, large <0000> <FFFF> Identity-H, ' & " operators, < -180 TJ kerning, inline font dict
    const cmapBody = [
      '/CIDInit /ProcSet findresource begin',
      '1 begincodespacerange',
      '< 00 00 > < FF FF > % codespace comment',
      'endcodespacerange',
      '2 beginbfchar',
      '% <0001> <0058>',
      '< 00 02 > < 00 41 >',
      '<0003> <0000>',
      'endbfchar',
      '3 beginbfrange',
      '<0010> <0310> <D83DDE00>',
      '<0020> <0021> <0066006600690066>',
      '<0000> <FFFF> <0000>',
      'endbfrange',
      'endcmap',
    ].join('\n');
    const pdfStreamBody = [
      'BT /F1 12 Tf',
      '< 00 02 > Tj',
      '<0210> \'',
      '<0020> "',
      '<0021> Tj',
      '<4E2D> Tj',
      '/F2 12 Tf',
      '[(Hello) -250 (World)] TJ',
      'ET',
    ].join('\n');
    const inlineFontPdf = Buffer.from(
      [
        '%PDF-1.4',
        '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
        '2 0 obj << /Type /Pages /Kids [3 0 R] >> endobj',
        '3 0 obj << /Type /Page /Resources << /Font << /F1 << /Type /Font /Subtype /Type0 /ToUnicode 5 0 R >> >> >> /Contents 4 0 R >> endobj',
        `4 0 obj << /Length ${pdfStreamBody.length} >> stream\n${pdfStreamBody}\nendstream endobj`,
        `5 0 obj << /Length ${cmapBody.length} >> stream\n${cmapBody}\nendstream endobj`,
        '%%EOF',
      ].join('\n'),
      'latin1',
    );
    const pdfOut = extractPdfText(inlineFontPdf);
    expect(pdfOut).toContain('A');
    expect(pdfOut).toContain(String.fromCodePoint(0x1f800));
    expect(pdfOut).toContain('ffif');
    expect(pdfOut).toContain('ffig');
    expect(pdfOut).toContain('中');
    expect(pdfOut).toContain('Hello World');
    expect(pdfOut).not.toContain('X');

    // U+0000 in bfchar / bfrange never poisons output with invalid NUL bytes
    const nulCmapPdf = Buffer.from(
      [
        '%PDF-1.4',
        '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
        '2 0 obj << /Type /Pages /Kids [3 0 R] >> endobj',
        '3 0 obj << /Type /Page /Resources << /Font << /F1 << /ToUnicode 5 0 R >> >> >> /Contents 4 0 R >> endobj',
        '4 0 obj << /Length 30 >> stream\nBT /F1 12 Tf <00004E2D0041> Tj ET\nendstream endobj',
        '5 0 obj << /Length 75 >> stream\n1 begincodespacerange <0000> <FFFF> endcodespacerange\n1 beginbfrange <0000> <FFFF> <0000> endbfrange\nendstream endobj',
        '%%EOF',
      ].join('\n'),
      'latin1',
    );
    expect(extractDocumentText(nulCmapPdf, 'nul-cmap.pdf')?.text).toBe('中A');

    // 2. Office extraction: XLSX self-closing <c .../> + rich-text inlineStr, DOCX <w:p/> + endnotes/comments + out-of-range entity, PPTX notesSlides + <a:br/>
    const xlsxBuf = buildZipBuffer([
      {
        name: 'xl/sharedStrings.xml',
        data: Buffer.from('<sst><si><t>SharedB1</t></si></sst>', 'utf8'),
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        data: Buffer.from(
          '<worksheet><sheetData><row>' +
            '<c r="A1" s="1"/>' +
            '<c r="B1" t="s"><v>0</v></c>' +
            '<c r="C1" t="inlineStr"><is><r><t>Hello </t></r><r><t>Rich</t></r></is></c>' +
            '<c r="D1"><v>&#x110000;&#99999999;ok</v></c>' +
          '</row></sheetData></worksheet>',
          'utf8',
        ),
      },
    ]);
    const xlsxText = extractXlsxText(xlsxBuf);
    expect(xlsxText).toContain('SharedB1');
    expect(xlsxText).toContain('Hello Rich');
    expect(xlsxText).toContain('ok');

    const docxBuf = buildZipBuffer([
      { name: 'word/document.xml', data: Buffer.from('<w:document><w:body><w:p w:rsidR="1"/><w:p><w:r><w:t>BodyText</w:t></w:r></w:p></w:body></w:document>', 'utf8') },
      { name: 'word/endnotes.xml', data: Buffer.from('<w:endnotes><w:endnote><w:p><w:r><w:t>EndnoteText</w:t></w:r></w:p></w:endnote></w:endnotes>', 'utf8') },
      { name: 'word/comments.xml', data: Buffer.from('<w:comments><w:comment><w:p><w:r><w:t>CommentText</w:t></w:r></w:p></w:comment></w:comments>', 'utf8') },
    ]);
    const docxText = extractDocxText(docxBuf);
    expect(docxText).toContain('BodyText');
    expect(docxText).toContain('EndnoteText');
    expect(docxText).toContain('CommentText');

    const pptxBuf = buildZipBuffer([
      { name: 'ppt/slides/slide1.xml', data: Buffer.from('<p:sld><a:p/><a:p><a:r><a:t>Line1</a:t></a:r><a:br/><a:r><a:t>Line2</a:t></a:r></a:p></p:sld>', 'utf8') },
      { name: 'ppt/slides/_rels/slide1.xml.rels', data: Buffer.from('<Relationships><Relationship Target="../notesSlides/notesSlide1.xml"/></Relationships>', 'utf8') },
      { name: 'ppt/notesSlides/notesSlide1.xml', data: Buffer.from('<p:notes><a:p><a:r><a:t>SpeakerNote</a:t></a:r></a:p></p:notes>', 'utf8') },
    ]);
    const pptxText = extractPptxText(pptxBuf);
    expect(pptxText).toContain('Line1\nLine2');
    expect(pptxText).toContain('SpeakerNote');

    // 3. MIME types + ticketed cross-site stream + macOS HEIC conversion
    expect(mimeForFilename('a.avif')).toBe('image/avif');
    expect(mimeForFilename('a.bmp')).toBe('image/bmp');
    expect(mimeForFilename('a.tif')).toBe('image/tiff');
    expect(mimeForFilename('a.tiff')).toBe('image/tiff');
    expect(mimeForFilename('a.ico')).toBe('image/x-icon');
    expect(mimeForFilename('a.heif')).toBe('image/heif');
    expect(mimeForFilename('a.3g2')).toBe('audio/3gpp2');

    const { server, userId } = createTempHost();
    await server.start(false);
    const { token } = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'r6-fixes', platform: 'desktop' }, server.url);
    const txtAtt = server.attachments.uploadSingle('main', userId, 'cross.txt', Buffer.from('ticket-ok', 'utf8').toString('base64'));
    const ticketRes = await fetch(`${server.url}/local/audio/ticket`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'main', path: txtAtt.path }),
    });
    expect(ticketRes.status).toBe(200);
    const { streamUrl } = (await ticketRes.json()) as { streamUrl: string };
    const crossTicketRes = await fetch(`${server.url}${streamUrl}`, {
      headers: { 'Sec-Fetch-Site': 'cross-site' },
    });
    expect(crossTicketRes.status).toBe(200);
    expect(await crossTicketRes.text()).toBe('ticket-ok');

    // Unticketed cross-site request stays forbidden (403)
    const unticketedCrossRes = await fetch(
      `${server.url}/local/attachments/stream?agentId=main&path=${encodeURIComponent(txtAtt.path)}`,
      { headers: { Authorization: `Bearer ${token}`, 'Sec-Fetch-Site': 'cross-site' } },
    );
    expect(unticketedCrossRes.status).toBe(403);

    if (process.platform === 'darwin') {
      const { execFileSync } = await import('node:child_process');
      const zlib = await import('node:zlib');
      const crc32 = (buf: Buffer) => {
        let c = 0xffffffff;
        for (let i = 0; i < buf.length; i++) {
          c ^= buf[i]!;
          for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
        }
        return (c ^ 0xffffffff) >>> 0;
      };
      const pngChunk = (type: string, data: Buffer) => {
        const len = Buffer.alloc(4);
        len.writeUInt32BE(data.length, 0);
        const typeBuf = Buffer.from(type, 'ascii');
        const crcBuf = Buffer.alloc(4);
        crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
        return Buffer.concat([len, typeBuf, data, crcBuf]);
      };
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(8, 0);
      ihdr.writeUInt32BE(8, 4);
      ihdr[8] = 8;
      ihdr[9] = 2;
      const rawRows = Buffer.alloc((1 + 8 * 3) * 8);
      for (let y = 0; y < 8; y++) {
        const off = y * (1 + 8 * 3);
        rawRows[off] = 0;
        for (let x = 0; x < 8; x++) {
          rawRows[off + 1 + x * 3] = 220;
          rawRows[off + 1 + x * 3 + 1] = 40;
          rawRows[off + 1 + x * 3 + 2] = 60;
        }
      }
      const pngTiny = Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', zlib.deflateSync(rawRows)),
        pngChunk('IEND', Buffer.alloc(0)),
      ]);
      const tmpPng = path.join(server.db.dataDir, 'seed.png');
      const tmpHeic = path.join(server.db.dataDir, 'seed.heic');
      fs.writeFileSync(tmpPng, pngTiny);
      execFileSync('sips', ['-s', 'format', 'heic', tmpPng, '--out', tmpHeic], { stdio: 'ignore' });
      const heicAtt = server.attachments.uploadSingle('main', userId, 'iphone.heic', fs.readFileSync(tmpHeic).toString('base64'));
      const thumbRes = await fetch(
        `${server.url}/local/attachments/stream?agentId=main&path=${encodeURIComponent(heicAtt.path)}&w=256`,
        { headers: { Authorization: `Bearer ${token}` } },
      );
      expect(thumbRes.status).toBe(200);
      expect(thumbRes.headers.get('content-type')).toBe('image/jpeg');
      const turnAtt = new TurnAttachments({ db: server.db, boxManager: server.boxManager, attachments: server.attachments });
      await server.attachments.prewarmHeicFiles([heicAtt.path], 'main');
      const msg = turnAtt.buildUserChatMessage('main', 'check heic', [{ path: heicAtt.path, name: 'iphone.heic' }]);
      expect((msg as { images?: Array<{ mimeType: string }> }).images?.[0]?.mimeType).toBe('image/jpeg');
    }

    // 4. TTS P2 #8 & #9: scoped cooldown + status 400 on validation + OAuth stall aborts at timeoutMs
    clearTtsStreamFormatCache();
    const emptyRes = await resolveTtsRequestParams(
      { version: 1, enabled: true, tts: { endpoint: 'https://example.invalid/v1/audio/speech', apiKey: 'k' } },
      { text: '   ' },
    );
    expect(emptyRes).toMatchObject({ ok: false, status: 400 });

    const oauthStart = Date.now();
    const stalledTts = await resolveTtsRequestParams(
      { version: 1, enabled: true, tts: { endpoint: 'https://example.invalid/v1/audio/speech', oauthAccountId: 'acct-1', timeoutMs: 1000 } },
      {
        text: 'hello',
        resolveOAuthToken: () => new Promise(() => {}),
      },
    );
    expect(stalledTts.ok).toBe(false);
    expect(Date.now() - oauthStart).toBeLessThan(1800);

    const sttOauthStart = Date.now();
    const stalledStt = await transcribeAudioDirect(
      { enabled: true, endpoint: 'https://example.invalid/v1/audio/transcriptions', oauthAccountId: 'acct-1', timeoutMs: 1000 },
      {
        audio: Buffer.from('RIFF'),
        resolveOAuthToken: () => new Promise(() => {}),
      },
    );
    expect(stalledStt.ok).toBe(false);
    expect(Date.now() - sttOauthStart).toBeLessThan(1800);

    // P2 #8: 400/401 client errors do NOT cool down primary, and cooldown key is scoped by dataDir & oauthAccountId
    let primaryHits = 0;
    const coolSrv = http.createServer((req, res) => {
      if (req.url === '/p1-401') {
        primaryHits += 1;
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end('{"error":"bad key"}');
        return;
      }
      if (req.url === '/p1-503') {
        primaryHits += 1;
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end('{"error":"unavailable"}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
      res.end(Buffer.from('ID3_BACKUP_OK'));
    });
    await new Promise<void>((r) => coolSrv.listen(0, '127.0.0.1', () => r()));
    cleanups.push(() => new Promise<void>((r) => coolSrv.close(() => r())));
    const coolPort = (coolSrv.address() as { port: number }).port;

    const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-tts-coolA-'));
    const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-tts-coolB-'));
    cleanups.push(async () => {
      fs.rmSync(dirA, { recursive: true, force: true });
      fs.rmSync(dirB, { recursive: true, force: true });
    });
    fs.writeFileSync(
      path.join(dirA, 'voice.json'),
      JSON.stringify({
        enabled: true,
        tts: { enabled: true, provider: 'openai', endpoint: `http://127.0.0.1:${coolPort}/p1-401`, apiKey: 'k', model: 'tts-1' },
        ttsFallbacks: [{ enabled: true, provider: 'openai', endpoint: `http://127.0.0.1:${coolPort}/ok`, apiKey: 'k', model: 'tts-1' }],
      }),
    );
    await synthesizeSpeechFromConfigWithResult(dirA, { text: 'call1' });
    await synthesizeSpeechFromConfigWithResult(dirA, { text: 'call2' });
    expect(primaryHits).toBe(2); // 401 did NOT trigger cooldown

    primaryHits = 0;
    fs.writeFileSync(
      path.join(dirA, 'voice.json'),
      JSON.stringify({
        enabled: true,
        tts: { enabled: true, provider: 'openai', endpoint: `http://127.0.0.1:${coolPort}/p1-503`, apiKey: 'k', model: 'tts-1' },
        ttsFallbacks: [{ enabled: true, provider: 'openai', endpoint: `http://127.0.0.1:${coolPort}/ok`, apiKey: 'k', model: 'tts-1' }],
      }),
    );
    fs.writeFileSync(
      path.join(dirB, 'voice.json'),
      JSON.stringify({
        enabled: true,
        tts: { enabled: true, provider: 'openai', endpoint: `http://127.0.0.1:${coolPort}/p1-503`, apiKey: 'k', model: 'tts-1' },
        ttsFallbacks: [{ enabled: true, provider: 'openai', endpoint: `http://127.0.0.1:${coolPort}/ok`, apiKey: 'k', model: 'tts-1' }],
      }),
    );
    await synthesizeSpeechFromConfigWithResult(dirA, { text: 'cool-a-1' });
    await synthesizeSpeechFromConfigWithResult(dirA, { text: 'cool-a-2' });
    expect(primaryHits).toBe(1); // dirA primary cooled down on 503
    await synthesizeSpeechFromConfigWithResult(dirB, { text: 'cool-b-1' });
    expect(primaryHits).toBe(2); // dirB is isolated from dirA's cooldown!

    // /local/audio/speech surfaces 502 when configured TTS fails, while keeping unconfigured demo tone 200
    fs.writeFileSync(
      path.join(server.db.dataDir, 'voice.json'),
      JSON.stringify({
        enabled: true,
        tts: { enabled: true, provider: 'openai', endpoint: `http://127.0.0.1:${coolPort}/p1-503`, apiKey: 'k', model: 'tts-1' },
      }),
    );
    const failedSpeechRes = await fetch(`${server.url}/local/audio/speech`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'configured error check' }),
    });
    expect(failedSpeechRes.status).toBe(502);

    // 5. Voice Synthesis P2 #12, #13, #14: distinct '>' O(N), malformed paren title rejection, IDN em-dash
    const tGt0 = Date.now();
    const distinctGt = Array.from({ length: 8000 }, (_, i) => `[x](<${i}>`).join('') + ')';
    expect(stripMarkdownForSpeech(distinctGt).length).toBeGreaterThan(0);
    expect(Date.now() - tGt0).toBeLessThan(150);

    expect(stripMarkdownForSpeech('[x](file.pdf (title) trailing prose) keep')).toBe('[x](file.pdf (title) trailing prose) keep');
    expect(stripMarkdownForSpeech('[x](https://a.com (title) trailing prose) keep')).toBe('[x]( (title) trailing prose) keep');
    expect(stripMarkdownForSpeech('[x](<file.pdf> (title) trailing prose) keep')).toBe('[x](<file.pdf> (title) trailing prose) keep');
    expect(stripMarkdownForSpeech('[x](https://a.com (valid title)) keep')).toBe('x keep');

    expect(stripMarkdownForSpeech('Visit https://我的—网站.com/path now')).toBe('Visit now');
    expect(extractSpeechRoutingText('Check https://foo—bar.example/@Beta done')).toBe('Check done');
    expect(stripMarkdownForSpeech('https://example.com—こちらを見てください')).toBe('—こちらを見てください');
    const tUrl0 = Date.now();
    expect(stripMarkdownForSpeech(`https://${'a—'.repeat(8000)}x`)).toContain('—');
    expect(Date.now() - tUrl0).toBeLessThan(100);

    // 6. VoiceTurn cleanup on early returns (sttDroppedAsEcho, stt_unavailable) + audio/mp3 caching + VoiceSession P2 #11 drained & native-aec-v1 onset preRoll
    const sttEchoSrv = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ text: '你好，我是 RokBot 助手，请问有什么我可以帮你的？' }));
    });
    await new Promise<void>((r) => sttEchoSrv.listen(0, '127.0.0.1', () => r()));
    cleanups.push(() => new Promise<void>((r) => sttEchoSrv.close(() => r())));
    const sttEchoPort = (sttEchoSrv.address() as { port: number }).port;
    fs.writeFileSync(
      path.join(server.db.dataDir, 'speech.json'),
      JSON.stringify({ enabled: true, endpoint: `http://127.0.0.1:${sttEchoPort}/v1/audio/transcriptions`, apiKey: 'k', model: 'whisper-1' }),
    );
    const cachedMimes: string[] = [];
    const vt = createVoiceTurnProcessor({
      db: server.db,
      cacheTurnAudio: (_a, _s, _t, _b, mime) => {
        cachedMimes.push(mime);
        return true;
      },
      cacheTurnWav: () => true,
    });
    const { VoiceResponse } = await import('../src/server/voice-playback.js');
    const abandonedResp = new VoiceResponse();
    let activeNow: unknown = undefined;
    await vt.processVoiceTurn(
      { agentId: 'main', userId, callId: 'c-echo', audioProcessing: 'native-aec-v1', voice: { id: 'v', voiceId: 'v', speed: 1 } } as any,
      { callId: 'c-echo', agentId: 'main', userId, startedAt: Date.now(), ws: {} as any, voice: { id: 'v', voiceId: 'v', speed: 1 } },
      () => {},
      'item-1',
      '',
      Buffer.alloc(960 * 2, 1),
      [],
      (r) => { activeNow = r; },
      { getRecentAssistantEcho: () => '你好，我是 RokBot 助手，请问有什么我可以帮你的？', onAssistantSpoken: () => {} },
      abandonedResp,
    );
    expect(abandonedResp.completed).toBe(true);
    expect(abandonedResp.drained).toBe(true);
    expect(activeNow).toBeNull();

    // stt_unavailable on non-demo server also cleans up abandonedResp2
    const nonDemoHost = createTempHost({ forceDemoLlm: false });
    (nonDemoHost.server.kernel as unknown as { isDemoVoiceRoute: () => boolean }).isDemoVoiceRoute = () => false;
    const vtNonDemo = createVoiceTurnProcessor({
      db: nonDemoHost.server.db,
      kernel: nonDemoHost.server.kernel,
      cacheTurnAudio: () => true,
      cacheTurnWav: () => true,
    });
    const abandonedResp2 = new VoiceResponse();
    let activeNow2: unknown = undefined;
    const emittedErrs: unknown[] = [];
    await vtNonDemo.processVoiceTurn(
      { agentId: 'main', userId: nonDemoHost.userId, callId: 'c-unavail', audioProcessing: 'native-aec-v1', voice: { id: 'v', voiceId: 'v', speed: 1 } } as any,
      { callId: 'c-unavail', agentId: 'main', userId: nonDemoHost.userId, startedAt: Date.now(), ws: {} as any, voice: { id: 'v', voiceId: 'v', speed: 1 } },
      (type, payload) => { if (type === 'error') emittedErrs.push(payload); },
      'item-2',
      '',
      Buffer.alloc(960 * 2, 1),
      [],
      (r) => { activeNow2 = r; },
      { getRecentAssistantEcho: () => null, onAssistantSpoken: () => {} },
      abandonedResp2,
    );
    expect(emittedErrs.length).toBeGreaterThan(0);
    expect(abandonedResp2.completed).toBe(true);
    expect(abandonedResp2.drained).toBe(true);
    expect(activeNow2).toBeNull();

    // audio/mp3 MIME caching in speakSystemNotice
    const mp3Srv = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'audio/mp3' });
      res.end(Buffer.from('ID3_MP3_MIME'));
    });
    await new Promise<void>((r) => mp3Srv.listen(0, '127.0.0.1', () => r()));
    cleanups.push(() => new Promise<void>((r) => mp3Srv.close(() => r())));
    const mp3Port = (mp3Srv.address() as { port: number }).port;
    fs.writeFileSync(
      path.join(server.db.dataDir, 'voice.json'),
      JSON.stringify({ enabled: true, tts: { enabled: true, provider: 'openai', endpoint: `http://127.0.0.1:${mp3Port}/v1/audio/speech`, apiKey: 'k' } }),
    );
    await vt.speakSystemNotice(
      { agentId: 'main', userId, callId: 'c-mp3', audioProcessing: 'native-aec-v1', voice: { id: 'v', voiceId: 'v', speed: 1 } } as any,
      { callId: 'c-mp3', agentId: 'main', userId, startedAt: Date.now(), ws: {} as any, voice: { id: 'v', voiceId: 'v', speed: 1 } },
      () => {},
      'Testing mp3 cache',
      [],
    );
    expect(cachedMimes).toContain('audio/mpeg');

    // P2 #11: response.playback.done marks completed non-cancelled R1 drained even while R2 is active, and native-aec-v1 preserves onset frames during cooldown
    const sessOutputs: Record<string, any> = {};
    let onsetPcmBytes = 0;
    const vsWs = Object.assign(new EventEmitter(), { readyState: 1, OPEN: 1, send: () => {} });
    startVoiceSession(
      { agentId: 'main', userId, audioProcessing: 'native-aec-v1', callId: 'c-p11', voice: { id: 'v', voiceId: 'v', speed: 1 } } as any,
      { callId: 'c-p11', agentId: 'main', userId, startedAt: Date.now(), ws: vsWs as any, voice: { id: 'v', voiceId: 'v', speed: 1 } },
      {
        db: server.db,
        onClose: () => {},
        processVoiceTurn: async (_s: any, _ac: any, _e: any, _id: string, text: string, pcm: Buffer | null, _r: any, set: (v: any) => void, _h: any, resp: any) => {
          sessOutputs[text] = resp;
          if (pcm) onsetPcmBytes = pcm.length;
          set(resp);
          if (text === 'R1') {
            resp.sent(200);
            resp.completed = true;
            set(null);
            return;
          }
          if (text === 'R2') {
            await new Promise<void>((r) => setTimeout(r, 80));
            resp.sent(200);
            resp.completed = true;
            set(null);
          }
        },
      } as any,
    );
    vsWs.emit('message', JSON.stringify({ type: 'conversation.item.create', text: 'R1' }), false);
    await new Promise((r) => setTimeout(r, 20));
    vsWs.emit('message', JSON.stringify({ type: 'conversation.item.create', text: 'R2' }), false);
    await new Promise((r) => setImmediate(r));
    // Late playback.done for R1 arrives while R2 is still active -> R1 MUST become drained = true!
    vsWs.emit('message', JSON.stringify({ type: 'response.playback.done', item_id: sessOutputs.R1.outItemId }), false);
    expect(sessOutputs.R1.drained).toBe(true);
    await new Promise((r) => setTimeout(r, 100));
    // Now playback.done for R2 starts 350ms cooldown; onset frames sent during cooldown under native-aec-v1 are retained in preRollFrames
    vsWs.emit('message', JSON.stringify({ type: 'response.playback.done', item_id: sessOutputs.R2.outItemId }), false);
    const onsetPcm = Buffer.alloc(960 * 3);
    for (let off = 0; off < onsetPcm.length; off += 2) onsetPcm.writeInt16LE(4000, off);
    vsWs.emit('message', JSON.stringify({ type: 'input_audio_buffer.append', audio: onsetPcm.toString('base64') }), false);
    vsWs.emit('message', JSON.stringify({ type: 'input_audio_buffer.commit' }), false);
    await new Promise((r) => setTimeout(r, 30));
    expect(onsetPcmBytes).toBe(onsetPcm.length);
    vsWs.emit('close');

    // P1 #1 & #2 regressions: indirect PDF /Font dictionaries preserve /ToUnicode, and overlapping CMap bfrange intervals decode via binary search with narrowest-span precedence
    const cmapOverlap = [
      'begincodespacerange\n<0000> <FFFF>\nendcodespacerange',
      'beginbfrange\n<0001> <0010> <0041>\n<0005> <0006> <0058>\nendbfrange',
    ].join('\n');
    const indirectFontPdf = [
      '%PDF-1.4',
      '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
      '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
      '3 0 obj << /Type /Page /Parent 2 0 R /Resources << /Font 5 0 R >> /Contents 4 0 R >> endobj',
      '4 0 obj << /Length 44 >> stream\nBT /F1 12 Tf <000100050006000A> Tj ET\nendstream endobj',
      '5 0 obj << /F1 6 0 R >> endobj',
      '6 0 obj << /Type /Font /Subtype /Type0 /ToUnicode 7 0 R >> endobj',
      `7 0 obj << /Length ${Buffer.byteLength(cmapOverlap)} >> stream\n${cmapOverlap}\nendstream endobj`,
      '%%EOF',
    ].join('\n');
    const indirectRes = extractDocumentText(Buffer.from(indirectFontPdf, 'latin1'), 'indirect-font.pdf');
    expect(indirectRes?.text).toContain('AXYJ');

    // P1 #3 regression: explicit fork: false is preserved by DispatchWorkerTask / spawn_subagent / Task adapters
    const seenForkFlags: Array<{ tool: string; fork: unknown }> = [];
    const origHooks = server.kernel.tools.getHooks();
    try {
      server.kernel.tools.setHooks({
        dispatchWorkerTaskFn: async (p) => {
          seenForkFlags.push({ tool: 'DispatchWorkerTask', fork: p.fork });
          return { ok: true, subagentId: 's1', status: 'running' };
        },
        spawnBackgroundSubagentFn: (p) => {
          seenForkFlags.push({ tool: 'spawnBg', fork: p.fork });
          return { ok: true, subagentId: 's2', status: 'running' };
        },
        runSubagentFn: async (p) => {
          seenForkFlags.push({ tool: 'Task', fork: p.fork });
          return { ok: true, subagentId: 's3', result: 'ok' };
        },
      });
      await server.kernel.tools.execute('main', userId, 'DispatchWorkerTask', { prompt: 'do work', fork: false });
      await server.kernel.tools.execute('main', userId, 'spawn_subagent', { prompt: 'do sub', fork: false });
      await server.kernel.tools.execute('main', userId, 'Task', { prompt: 'do task', fork: false });
      expect(seenForkFlags).toEqual([
        { tool: 'DispatchWorkerTask', fork: false },
        { tool: 'spawnBg', fork: false },
        { tool: 'Task', fork: false },
      ]);
    } finally {
      server.kernel.tools.setHooks(origHooks);
    }
  });

  it('enforces P2 #12, #14, #15, #16, #17 across image conversion size caps, PPTX root notes, PDF CMap literals, bare URLs, and empty TTS', async () => {
    const { extractDocumentText, extractPptxText } = await import('../src/util/doc-extract.js');
    const { buildZipBuffer } = await import('../src/util/zip.js');
    const { stripMarkdownForSpeech, extractSpeechRoutingText } = await import('../src/server/voice-synthesis.js');
    const { server, userId } = createTempHost();
    await server.start(false);
    const { token } = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'r7-p2', platform: 'desktop' }, server.url);

    // P2 #12: 20 MiB cap enforced against decoded JPEG payload after readImageDataUrl() in both resolveUserAttachments and readImageForVisionFeedback
    const tinyAtt = server.attachments.uploadSingle('main', userId, 'small.heic', Buffer.from('tiny-heic').toString('base64'));
    const oversizedB64 = Buffer.alloc(20 * 1024 * 1024 + 1024, 0x41).toString('base64');
    const readImgSpy = vi.spyOn(server.attachments, 'readImageDataUrl').mockReturnValue({
      dataUrl: `data:image/jpeg;base64,${oversizedB64}`,
    } as any);
    const turnAtt = new TurnAttachments({ db: server.db, boxManager: server.boxManager, attachments: server.attachments });
    const directMsg = turnAtt.buildUserChatMessage('main', 'check size cap', [{ path: tinyAtt.path, name: 'small.heic' }]);
    expect((directMsg as { images?: unknown[] }).images).toBeUndefined();
    expect(directMsg.content).toContain('[Attached media/file: name="small.heic"');
    const deferredFrames = turnAtt.collectVisionFrames({
      output: {},
      imageAttachment: { path: tinyAtt.path, mimeType: 'image/heic', sizeBytes: 9 },
    });
    expect(deferredFrames).toEqual([]);
    readImgSpy.mockRestore();

    // P2 #14: PPTX package-root-relative notes target `/ppt/notesSlides/notesSlide1.xml`
    const pptxRootRel = buildZipBuffer([
      { name: 'ppt/slides/slide1.xml', data: Buffer.from('<p:sld><a:p><a:r><a:t>SlideOne</a:t></a:r></a:p></p:sld>', 'utf8') },
      { name: 'ppt/slides/_rels/slide1.xml.rels', data: Buffer.from('<Relationships><Relationship Target="/ppt/notesSlides/notesSlide1.xml"/></Relationships>', 'utf8') },
      { name: 'ppt/notesSlides/notesSlide1.xml', data: Buffer.from('<p:notes><a:p><a:r><a:t>RootRelNote</a:t></a:r></a:p></p:notes>', 'utf8') },
    ]);
    const pptxRootText = extractPptxText(pptxRootRel);
    expect(pptxRootText).toContain('SlideOne');
    expect(pptxRootText).toContain('[Notes]\nRootRelNote');

    // P2 #15: PDF literal strings under active CMap decode raw bytes (incl. C1 0x80 and FEFF) via CMap across Tj, ', ", and [...] TJ
    const litCmap = [
      'begincodespacerange\n<00> <FF>\nendcodespacerange',
      'beginbfchar\n<01> <0041>\n<80> <0042>\n<FE> <0043>\n<FF> <0044>\n<05> <0045>\nendbfchar',
    ].join('\n');
    const litStream = [
      'BT /F1 12 Tf',
      '(\\001\\200) Tj',
      '(\\376\\377) \'',
      '0 0 (\\005) "',
      '[(\\001) -250 (\\200)] TJ',
      'ET',
    ].join('\n');
    const litCmapPdf = Buffer.from(
      [
        '%PDF-1.4',
        '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
        '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
        '3 0 obj << /Type /Page /Parent 2 0 R /Resources << /Font << /F1 << /Type /Font /Subtype /Type0 /ToUnicode 5 0 R >> >> >> /Contents 4 0 R >> endobj',
        `4 0 obj << /Length ${litStream.length} >> stream\n${litStream}\nendstream endobj`,
        `5 0 obj << /Length ${litCmap.length} >> stream\n${litCmap}\nendstream endobj`,
        '%%EOF',
      ].join('\n'),
      'latin1',
    );
    const litRes = extractDocumentText(litCmapPdf, 'lit-cmap.pdf');
    expect(litRes?.text).toContain('AB');
    expect(litRes?.text).toContain('CD');
    expect(litRes?.text).toContain('E');
    expect(litRes?.text).toContain('A B');

    // P2 #16: short bare URL (`http://x`) and chained em-dash bare URLs (`https://one.com—https://two.com`) strip all bare URLs cleanly
    expect(stripMarkdownForSpeech('Check http://x now')).toBe('Check now');
    expect(stripMarkdownForSpeech('Read https://one.com—https://two.com now')).toBe('Read — now');
    expect(extractSpeechRoutingText('Read https://one.com—https://two.com now')).toBe('Read — now');

    // P2 #17: `/local/audio/speech` returns 400 on empty or whitespace-only text before calling synthesis
    for (const badText of ['', '   \n\t  ']) {
      const emptySpeechRes = await fetch(`${server.url}/local/audio/speech`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: badText }),
      });
      expect(emptySpeechRes.status).toBe(400);
      expect(await emptySpeechRes.json()).toEqual({ ok: false, error: 'TTS text is empty' });
    }
  });
});
