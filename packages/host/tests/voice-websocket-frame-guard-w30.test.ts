import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createHostServer, type HostServer } from '../src/server/app.js';

const servers: HostServer[] = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Voice WebSocket non-object JSON frame guard (w30)', () => {
  it('returns invalid_frame error without crashing on "null", "[]", "123", and string JSON frames', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-voice-frame-guard-'));
    tmpDirs.push(dir);
    const server = createHostServer({ dataDir: dir, port: 0, host: '127.0.0.1', forceDemoLlm: true });
    servers.push(server);
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);

    const sess = server.voice.createSession({
      agentId: 'main',
      userId: admin.id,
      deviceId: 'dev-ws-frame-guard',
      origin: server.url,
    });

    const ws = new WebSocket(sess.websocketUrl, ['realtime', `xai-client-secret.${sess.clientSecret}`]);
    const events: Array<{ type: string; error?: { type?: string; code?: string; message?: string } }> = [];

    await new Promise<void>((resolve, reject) => {
      ws.on('open', () => resolve());
      ws.on('error', reject);
    });
    ws.on('message', (raw) => {
      events.push(JSON.parse(raw.toString('utf8')) as { type: string; error?: { type?: string; code?: string; message?: string } });
    });

    const waitFor = async (pred: () => boolean, timeoutMs = 4000) => {
      const start = Date.now();
      while (!pred() && Date.now() - start < timeoutMs) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(pred()).toBe(true);
    };

    const invalidFrames = ['null', '[]', '123', '"str"'];
    for (const frame of invalidFrames) {
      ws.send(frame);
    }

    await waitFor(() => events.filter((e) => e.type === 'error').length >= invalidFrames.length);
    const errors = events.filter((e) => e.type === 'error');
    expect(errors).toHaveLength(invalidFrames.length);
    for (const evt of errors) {
      expect(evt.error).toEqual({
        type: 'invalid_request_error',
        code: 'invalid_frame',
        message: 'Frame must be a JSON object',
      });
    }

    // Connection remains alive and processes subsequent valid JSON object frames normally.
    ws.send(JSON.stringify({ type: 'session.update', session: {} }));
    await waitFor(() => events.some((e) => e.type === 'session.updated'));

    ws.close();
  });
});
