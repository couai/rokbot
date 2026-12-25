import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PromptAssembler } from '../src/kernel/prompt-assembler.js';
import {
  AGY_MAX_IMAGES_PER_MESSAGE,
  AGY_MAX_IMAGE_BYTES,
  createAgyTask,
  detectAgyImageMime,
  getAgyConversationDetail,
  sendAgyMessage,
} from '../src/plugins/agy-remote-client.js';
import { BUILTIN_PLUGIN_MAP } from '../src/plugins/catalog.js';
import { getPluginEngine } from '../src/plugins/engine.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

// Minimal valid 1x1 PNG (67 bytes)
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const TINY_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
const TINY_WEBP = Buffer.concat([
  Buffer.from('RIFF', 'ascii'),
  Buffer.from([0x14, 0x00, 0x00, 0x00]),
  Buffer.from('WEBP', 'ascii'),
  Buffer.from('VP8 ', 'ascii'),
  Buffer.alloc(8),
]);
const TINY_GIF = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'latin1');
const TINY_SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="red"/></svg>', 'utf8');

interface RecordedCall {
  path: string;
  body: Record<string, unknown>;
}

async function startMockAgyHub(opts?: { failSendMessage?: boolean }) {
  const calls: RecordedCall[] = [];
  const server = http.createServer((req, res) => {
    const url = req.url ?? '/';
    if (url === '/__agy_health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, hubOnline: true, hubPid: 9999, runningCount: 0, caffeinate: { enabled: false }, version: 'test' }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      calls.push({ path: url, body });

      if (url.endsWith('/CreateConversation')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            conversation: {
              id: 'conv-img-1',
              metadata: { projectId: body.projectId || 'outside-of-project' },
              annotations: { title: body.title || 'Image Test' },
              state: { runState: body.prompt ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE' },
            },
          }),
        );
        return;
      }
      if (url.endsWith('/SendUserCascadeMessage')) {
        if (opts?.failSendMessage) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 'internal', message: 'simulated send failure' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({}));
        return;
      }
      if (url.endsWith('/DeleteConversation')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({}));
        return;
      }
      if (url.endsWith('/GetConversation')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'conv-img-1', annotations: { title: 'Image Test' }, state: { runState: 'RUN_STATE_IDLE' } }));
        return;
      }
      if (url.endsWith('/GetCascadeTrajectorySteps')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            steps: [
              {
                type: 'CORTEX_STEP_TYPE_USER_INPUT',
                userInput: {
                  items: [],
                  media: [{ mimeType: 'image/png', description: 'shot.png' }],
                },
              },
              {
                type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
                plannerResponse: { response: 'I see a red square.' },
              },
            ],
          }),
        );
        return;
      }
      if (url.endsWith('/ListProjects')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ projectIds: [] }));
        return;
      }
      if (url.endsWith('/GetAllCascadeTrajectories')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ trajectorySummaries: {} }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  return {
    baseUrl,
    calls,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('AGY Remote image input support', () => {
  let tmpDir: string;
  let server: HostServer;
  let adminUserId: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-agy-img-'));
    server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
    const setup = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    adminUserId = setup.id;
    await server.start(false);
  });

  afterEach(async () => {
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('detects supported image MIME types by magic bytes and rejects non-images', () => {
    expect(detectAgyImageMime(TINY_PNG, 'a.png')).toEqual({ ok: true, mimeType: 'image/png' });
    expect(detectAgyImageMime(TINY_JPEG, 'a.jpg')).toEqual({ ok: true, mimeType: 'image/jpeg' });
    expect(detectAgyImageMime(TINY_WEBP, 'a.webp')).toEqual({ ok: true, mimeType: 'image/webp' });
    expect(detectAgyImageMime(TINY_GIF, 'a.gif')).toEqual({ ok: true, mimeType: 'image/gif' });
    expect(detectAgyImageMime(TINY_SVG, 'a.svg')).toEqual({ ok: true, mimeType: 'image/svg+xml' });
    const spoofed = detectAgyImageMime(Buffer.from('%PDF-1.7 fake'), 'spoof.png');
    expect(spoofed.ok).toBe(false);
  });

  it('creates tasks with images via CreateConversation (no prompt) + SendUserCascadeMessage (with media) and cleans up on send error', async () => {
    const hub = await startMockAgyHub();
    try {
      // 1. Start task with image uses 2-step flow
      const created = await createAgyTask(hub.baseUrl, {
        prompt: 'Describe this image',
        title: 'Img Task',
        images: [{ mimeType: 'image/png', dataBase64: TINY_PNG.toString('base64'), fileName: 'demo.png', sizeBytes: TINY_PNG.length }],
      });
      expect(created.ok).toBe(true);
      expect(created.id).toBe('conv-img-1');
      expect(created.runState).toBe('RUN_STATE_RUNNING');
      expect(created.imageCount).toBe(1);

      const createCall = hub.calls.find((c) => c.path.endsWith('/CreateConversation'));
      const sendCall = hub.calls.find((c) => c.path.endsWith('/SendUserCascadeMessage'));
      expect(createCall?.body.prompt).toBeUndefined();
      expect(sendCall?.body).toEqual({
        cascadeId: 'conv-img-1',
        items: [{ text: 'Describe this image' }],
        media: [{ mimeType: 'image/png', inlineData: TINY_PNG.toString('base64'), description: 'demo.png' }],
      });

      // 2. Follow-up message with image-only (empty prompt) works
      hub.calls.length = 0;
      const sent = await sendAgyMessage(hub.baseUrl, {
        conversationId: 'conv-img-1',
        images: [{ mimeType: 'image/jpeg', dataBase64: TINY_JPEG.toString('base64'), fileName: 'second.jpg' }],
      });
      expect(sent.ok).toBe(true);
      expect(sent.imageCount).toBe(1);
      expect(hub.calls[0]?.body).toEqual({
        cascadeId: 'conv-img-1',
        items: [],
        media: [{ mimeType: 'image/jpeg', inlineData: TINY_JPEG.toString('base64'), description: 'second.jpg' }],
      });

      // 3. Rejects empty prompt AND no images
      await expect(sendAgyMessage(hub.baseUrl, { conversationId: 'conv-img-1', prompt: '   ' })).rejects.toThrow(/prompt or images/i);

      // 4. getAgyConversationDetail surfaces imageCount for image-only user steps
      const detail = await getAgyConversationDetail(hub.baseUrl, 'conv-img-1');
      expect(detail.messages[0]).toMatchObject({ role: 'user', imageCount: 1, text: '[image: shot.png]' });
    } finally {
      await hub.close();
    }

    // 5. Cleans up newly created empty conversation if SendUserCascadeMessage fails
    const failHub = await startMockAgyHub({ failSendMessage: true });
    try {
      await expect(
        createAgyTask(failHub.baseUrl, {
          prompt: 'fail test',
          images: [{ mimeType: 'image/png', dataBase64: TINY_PNG.toString('base64') }],
        }),
      ).rejects.toThrow(/simulated send failure/i);
      expect(failHub.calls.some((c) => c.path.endsWith('/DeleteConversation'))).toBe(true);
    } finally {
      await failHub.close();
    }
  });

  it('loads images from agent attachments, /workspace/attachments, /data/agents, and Box fallback with strict limits & security checks', async () => {
    const hub = await startMockAgyHub();
    try {
      const engine = getPluginEngine(server.db);
      engine.installPlugin({ pluginId: 'agy-remote', config: { upstreamUrl: hub.baseUrl } });

      const attDir = path.join(server.db.agentsDir, 'main', 'attachments');
      fs.mkdirSync(attDir, { recursive: true });
      const storedPng = path.join(attDir, '1700000000-abcd1234-photo.png');
      fs.writeFileSync(storedPng, TINY_PNG);
      server.db.db
        .prepare(
          `INSERT INTO attachments (id, agent_id, user_id, file_name, file_path, mime_type, size_bytes, sha256, created_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run('att-1', 'main', adminUserId, 'photo.png', storedPng, 'image/png', TINY_PNG.length, 'deadbeef', Date.now());

      const storedJpg = path.join(attDir, '1700000001-efgh5678-second.jpg');
      fs.writeFileSync(storedJpg, TINY_JPEG);

      // 1. start_task using /workspace/attachments/photo.png + direct agent attachment path
      const startRes = await engine.executeTool('main', adminUserId, 'plugin_agy_remote_start_task', {
        prompt: 'Analyze both images',
        images: ['/workspace/attachments/photo.png', storedJpg],
      });
      expect(startRes.isError).toBeFalsy();
      expect(startRes.output).toMatchObject({ ok: true, id: 'conv-img-1', imageCount: 2 });
      const sendCall = hub.calls.find((c) => c.path.endsWith('/SendUserCascadeMessage'));
      expect(sendCall?.body.media).toEqual([
        { mimeType: 'image/png', inlineData: TINY_PNG.toString('base64'), description: 'photo.png' },
        { mimeType: 'image/jpeg', inlineData: TINY_JPEG.toString('base64'), description: '1700000001-efgh5678-second.jpg' },
      ]);

      // 2. send_message using /data/agents/main/attachments/... and Box workspace fallback
      hub.calls.length = 0;
      const msgRes = await engine.executeTool(
        'main',
        adminUserId,
        'plugin_agy_remote_send_message',
        {
          conversationId: 'conv-img-1',
          prompt: 'Check follow-up chart',
          images: ['/data/agents/main/attachments/1700000000-abcd1234-photo.png', '/workspace/chart.webp'],
        },
        {
          conversationAgentId: 'main',
          readBoxFile: async (boxPath) => {
            if (boxPath === '/workspace/chart.webp') {
              return { ok: true, bytes: TINY_WEBP, fileName: 'chart.webp' };
            }
            return { ok: false, error: 'not found' };
          },
        },
      );
      expect(msgRes.isError).toBeFalsy();
      expect(msgRes.output).toMatchObject({ ok: true, conversationId: 'conv-img-1', imageCount: 2 });
      expect(hub.calls[0]?.body.media).toEqual([
        { mimeType: 'image/png', inlineData: TINY_PNG.toString('base64'), description: '1700000000-abcd1234-photo.png' },
        { mimeType: 'image/webp', inlineData: TINY_WEBP.toString('base64'), description: 'chart.webp' },
      ]);

      // 3. Security: rejects path traversal, cross-agent access, and symlinks
      const trav = await engine.executeTool('main', adminUserId, 'plugin_agy_remote_send_message', {
        conversationId: 'conv-img-1',
        images: ['/workspace/attachments/../../etc/passwd'],
      });
      expect(trav.isError).toBe(true);
      expect(String((trav.output as { error?: string }).error)).toMatch(/traversal/i);

      const otherAttDir = path.join(server.db.agentsDir, 'other-bot', 'attachments');
      fs.mkdirSync(otherAttDir, { recursive: true });
      const otherPng = path.join(otherAttDir, 'secret.png');
      fs.writeFileSync(otherPng, TINY_PNG);
      const idor = await engine.executeTool('main', adminUserId, 'plugin_agy_remote_send_message', {
        conversationId: 'conv-img-1',
        images: [otherPng],
      });
      expect(idor.isError).toBe(true);
      expect(String((idor.output as { error?: string }).error)).toMatch(/access denied/i);

      const linkPath = path.join(attDir, 'sym.png');
      fs.symlinkSync(storedPng, linkPath);
      const symRes = await engine.executeTool('main', adminUserId, 'plugin_agy_remote_send_message', {
        conversationId: 'conv-img-1',
        images: [linkPath],
      });
      expect(symRes.isError).toBe(true);
      expect(String((symRes.output as { error?: string }).error)).toMatch(/symlink/i);

      // 4. Validation: rejects non-image content, oversized single image (>10 MiB), and >8 images
      const fakePng = path.join(attDir, 'not-an-image.png');
      fs.writeFileSync(fakePng, 'plain text pretending to be png');
      const badFmt = await engine.executeTool('main', adminUserId, 'plugin_agy_remote_send_message', {
        conversationId: 'conv-img-1',
        images: [fakePng],
      });
      expect(badFmt.isError).toBe(true);
      expect(String((badFmt.output as { error?: string }).error)).toMatch(/unsupported|invalid image/i);

      const hugePng = path.join(attDir, 'huge.png');
      fs.writeFileSync(hugePng, Buffer.concat([TINY_PNG, Buffer.alloc(AGY_MAX_IMAGE_BYTES + 16)]));
      const tooBig = await engine.executeTool('main', adminUserId, 'plugin_agy_remote_send_message', {
        conversationId: 'conv-img-1',
        images: [hugePng],
      });
      expect(tooBig.isError).toBe(true);
      expect(String((tooBig.output as { error?: string }).error)).toMatch(/exceeds 10 MiB/i);

      const tooMany = await engine.executeTool('main', adminUserId, 'plugin_agy_remote_send_message', {
        conversationId: 'conv-img-1',
        images: Array.from({ length: AGY_MAX_IMAGES_PER_MESSAGE + 1 }, () => storedPng),
      });
      expect(tooMany.isError).toBe(true);
      expect(String((tooMany.output as { error?: string }).error)).toMatch(/too many images/i);

      // 5. Catalog schema & promptInstructions document image passing
      const manifest = BUILTIN_PLUGIN_MAP.get('agy-remote')!;
      const startTool = manifest.tools?.find((t) => t.name === 'plugin_agy_remote_start_task');
      const sendTool = manifest.tools?.find((t) => t.name === 'plugin_agy_remote_send_message');
      expect((startTool?.parameters as { properties?: Record<string, unknown> })?.properties?.images).toBeDefined();
      expect((sendTool?.parameters as { properties?: Record<string, unknown> })?.properties?.images).toBeDefined();

      const assembler = new PromptAssembler(server.db);
      const agent = server.db.listAgentRecordsForUser(adminUserId, 'admin')[0]!;
      const assembled = assembler.assemble({
        speaker: agent,
        conversation: agent,
        userId: adminUserId,
        role: 'parent',
        isGroup: false,
        boxAvailable: false,
        boxMode: 'none',
      });
      expect(assembled.prompt).toContain('images: string[]');
    } finally {
      await hub.close();
    }
  });
});
