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
});
