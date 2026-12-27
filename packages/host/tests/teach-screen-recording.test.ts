import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { selectFramesForSynthesis, type TeachKeyframeRecord } from '../src/kernel/teach.js';
import { HostServer } from '../src/server/app.js';

const cleanupPaths: string[] = [];
const servers: HostServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupPaths.push(dir);
  return dir;
}

afterEach(async () => {
  for (const s of servers.splice(0)) {
    await s.stop().catch(() => undefined);
  }
  for (const p of cleanupPaths.splice(0)) {
    fs.rmSync(p, { recursive: true, force: true });
  }
});

describe('Teach by Screen Demonstration (Host)', () => {
  it('selectFramesForSynthesis preserves priority frames (annotations/picks) and caps evenly at maxFrames', () => {
    const frames: TeachKeyframeRecord[] = Array.from({ length: 30 }, (_, i) => ({
      seq: i + 1,
      id: `f-${i + 1}`,
      capturedAtMs: i * 2000,
      elapsedLabel: `00:${String(i * 2).padStart(2, '0')}`,
      mimeType: 'image/jpeg',
      filePath: `/tmp/f-${i + 1}.jpg`,
      sizeBytes: 100,
      trigger: i === 0 || i === 10 || i === 22 ? 'annotation' : 'periodic',
      priority: i === 0 || i === 10 || i === 22,
    }));

    const picked = selectFramesForSynthesis(frames, 12);
    expect(picked).toHaveLength(12);
    expect(picked.some((f) => f.seq === 1)).toBe(true);
    expect(picked.some((f) => f.seq === 11)).toBe(true);
    expect(picked.some((f) => f.seq === 23)).toBe(true);
    for (let i = 1; i < picked.length; i++) {
      expect(picked[i]!.seq).toBeGreaterThan(picked[i - 1]!.seq);
    }
  });

  it('supports multimodal frame + cursor + annotation + narration recording, synthesis, draft confirm, archive cleanup, and cancel', async () => {
    const seenRequests: Array<{ hasImages: boolean; content: string }> = [];
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const parsed = JSON.parse(body) as {
          messages: Array<{ role: string; content: unknown }>;
        };
        const last = parsed.messages[parsed.messages.length - 1];
        const hasImages =
          Array.isArray(last?.content) &&
          last.content.some((p) => (p as { type?: string }).type === 'image_url');
        seenRequests.push({ hasImages, content: JSON.stringify(parsed.messages) });

        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const payload = JSON.stringify({
          title: '导出周报 CSV',
          description: '打开周报后台并导出昨日 CSV 报告',
          skillMarkdown: '## 目标\n导出指定日期 `<date>` 的周报 CSV。\n\n## 步骤\n1. 点击右上角「Export CSV」按钮\n2. 选择日期 `<date>` 并确认下载。',
        });
        res.write(
          `data: ${JSON.stringify({
            id: 'c-teach',
            choices: [{ index: 0, delta: { role: 'assistant', content: payload }, finish_reason: 'stop' }],
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const addr = srv.address() as { port: number };
    const mockUrl = `http://127.0.0.1:${addr.port}/v1`;

    const server = new HostServer({ dataDir: makeTempDir('rokbot-teach-e2e-'), forceDemo: false });
    servers.push(server);
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    const session = server.auth.login({
      username: 'admin',
      password: 'password123',
      deviceName: 'Test Mac',
      platform: 'macos',
    });
    const token = session.token;
    await server.start();
    const baseUrl = `http://127.0.0.1:${server.port}`;

    const rpc = async (method: string, body: Record<string, unknown>) => {
      const r = await fetch(`${baseUrl}/api/${method}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
      });
      return { status: r.status, json: (await r.json()) as Record<string, unknown> };
    };

    try {
      server.db.saveModelConfig(
        {
          version: 1,
          providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: mockUrl, apiKey: 'sk-test' }],
          profiles: [{ id: 'prof-v', name: 'Vision', providerId: 'p-mock', model: 'gpt-4o' }],
          defaultRoute: { profileId: 'prof-v', effort: 'default', fallbacks: [] },
          botRoutes: {},
          botVoiceRoutes: {},
          scenarioRoutes: {},
        },
        'ok',
        null,
      );

      const started = await rpc('startTeachRecording', { agentId: 'main', title: '导出周报' });
      expect(started.status).toBe(200);
      const teachId = String(started.json.id);
      const expectedArchiveDir = path.join(os.tmpdir(), 'rokbot-teach-sessions', teachId);

      // Record an annotated frame with cursor & AX element
      const fakeJpg = `data:image/jpeg;base64,${Buffer.from('teach-frame-1').toString('base64')}`;
      const fRes = await rpc('recordTeachFrame', {
        agentId: 'main',
        imageBase64: fakeJpg,
        trigger: 'annotation',
        caption: '点这里导出 CSV',
        cursor: {
          x: 980,
          y: 120,
          nx: 765,
          ny: 166,
          displayWidth: 1280,
          displayHeight: 720,
          appName: 'Google Chrome',
          windowTitle: 'Weekly Dashboard',
          element: { role: 'AXButton', label: 'Export CSV' },
        },
        annotations: [
          { tool: 'arrow', color: '#EF4444', points: [{ x: 0.6, y: 0.3 }, { x: 0.76, y: 0.16 }] },
        ],
      });
      expect(fRes.status).toBe(200);
      expect(fRes.json.framesCount).toBe(1);
      expect(fRes.json.annotationsCount).toBe(1);
      expect(fs.existsSync(expectedArchiveDir)).toBe(true);

      // Record spoken narration text
      const nRes = await rpc('recordTeachNarration', {
        agentId: 'main',
        text: '先点右上角的导出按钮，日期选昨天。',
      });
      expect(nRes.status).toBe(200);
      expect(nRes.json.text).toContain('导出按钮');

      // Stop & synthesize draft (do NOT save yet)
      const stopRes = await rpc('stopTeachRecording', {
        agentId: 'main',
        saveSkill: false,
        synthesize: true,
      });
      expect(stopRes.status).toBe(200);
      expect(stopRes.json.synthesized).toBe(true);
      expect(stopRes.json.status).toBe('draft');
      // Ephemeral archive MUST be wiped immediately after synthesis!
      expect(fs.existsSync(expectedArchiveDir)).toBe(false);
      expect(seenRequests.some((r) => r.hasImages && r.content.includes('Export CSV') && r.content.includes('点这里导出 CSV'))).toBe(true);

      const draft = stopRes.json.draft as { title: string; content: string };
      expect(draft.title).toBe('导出周报 CSV');
      expect(draft.content).toContain('<date>');

      // Confirm draft saves into skills table
      const confirmRes = await rpc('confirmTeachSkillDraft', {
        agentId: 'main',
        title: '每日导出周报 CSV',
        content: `${draft.content}\n- 保存到本地 Downloads。`,
      });
      expect(confirmRes.status).toBe(200);
      const skillId = String(confirmRes.json.skillId);
      const row = server.db.db
        .prepare('SELECT id, name, author_type, content FROM skills WHERE id = ?')
        .get(skillId) as { id: string; name: string; author_type: string; content: string } | undefined;
      expect(row?.name).toBe('每日导出周报 CSV');
      expect(row?.author_type).toBe('teach');
      expect(row?.content).toContain('Downloads');

      // Start & cancel removes archive cleanly with 0 LLM calls
      const beforeCount = seenRequests.length;
      const started2 = await rpc('startTeachRecording', { agentId: 'main', title: 'Cancelled Flow' });
      const teachId2 = String(started2.json.id);
      const archiveDir2 = path.join(os.tmpdir(), 'rokbot-teach-sessions', teachId2);
      await rpc('recordTeachFrame', { agentId: 'main', imageBase64: fakeJpg, trigger: 'start' });
      expect(fs.existsSync(archiveDir2)).toBe(true);
      const cancelRes = await rpc('cancelTeachRecording', { agentId: 'main' });
      expect(cancelRes.status).toBe(200);
      expect(cancelRes.json.status).toBe('idle');
      expect(fs.existsSync(archiveDir2)).toBe(false);
      expect(seenRequests.length).toBe(beforeCount);

      void admin;
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});
