import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  VoiceScreenTimeline,
  formatElapsedClock,
  parseQueryTimeHint,
  type SceneDigestResult,
} from '../src/kernel/engine/voice-screen-timeline.js';
import { HostServer } from '../src/server/app.js';

const cleanupPaths: string[] = [];
const servers: HostServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupPaths.push(dir);
  return dir;
}

function makeUniqueFrameBase64(seed: number, length = 1200): string {
  const buf = Buffer.alloc(length);
  for (let i = 0; i < length; i++) {
    buf[i] = (seed * 37 + i * 13) & 0xff;
  }
  return buf.toString('base64');
}

afterEach(async () => {
  for (const s of servers.splice(0)) {
    await s.stop().catch(() => undefined);
  }
  for (const p of cleanupPaths.splice(0)) {
    fs.rmSync(p, { recursive: true, force: true });
  }
});

describe('VoiceScreenTimeline (Watch-Along Continuous Screen Memory)', () => {
  it('formats elapsed clocks and parses relative/beginning/timestamp hints', () => {
    expect(formatElapsedClock(0)).toBe('00:00');
    expect(formatElapsedClock(75_000)).toBe('01:15');
    expect(formatElapsedClock(3_725_000)).toBe('01:02:05');

    const start = 1_000_000;
    const now = start + 30 * 60_000;
    expect(parseQueryTimeHint('开头那个红衣女人是谁', start, now)).toEqual({ mode: 'start' });
    expect(parseQueryTimeHint('刚才那个报错是什么', start, now).mode).toBe('recent');
    const rel = parseQueryTimeHint('20分钟前酒吧里说了啥', start, now);
    expect(rel.mode).toBe('around');
    if (rel.mode === 'around') {
      expect(rel.targetMs).toBe(now - 20 * 60_000);
    }
    const clock = parseQueryTimeHint('第12:30那里发生了什么', start, now);
    expect(clock.mode).toBe('around');
    if (clock.mode === 'around') {
      expect(clock.targetMs).toBe(start + (12 * 60 + 30) * 1000);
    }
  });

  it('deduplicates static frames, bounds RAM & disk FIFO archive, compacts chapters, recalls early scenes from disk, and cleans up on dispose', async () => {
    const archiveDir = path.join(os.tmpdir(), `rokbot-tl-test-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    let maxConcurrent = 0;
    let activeCalls = 0;
    const batchScripts: SceneDigestResult[] = [
      {
        summary: 'Opening scene in a neon bar: a woman in a red coat hands a silver key to Detective Chen.',
        subtitles: 'Keep this key until midnight.',
        entities: ['red coat woman', 'Detective Chen', 'silver key', 'bar'],
      },
      {
        summary: 'Rainy street chase after the bar meeting.',
        subtitles: 'Stop right there!',
        entities: ['Detective Chen', 'rainy street'],
      },
      {
        summary: 'Police precinct briefing room with a suspect board.',
        subtitles: 'Three suspects remain.',
        entities: ['precinct', 'suspect board'],
      },
      {
        summary: 'Harbor warehouse confrontation at dawn.',
        subtitles: 'The cargo leaves in ten minutes.',
        entities: ['harbor', 'warehouse'],
      },
      {
        summary: 'Rooftop helicopter escape sequence.',
        subtitles: 'Get to the chopper!',
        entities: ['rooftop', 'helicopter'],
      },
      {
        summary: 'Hospital hallway quiet aftermath.',
        subtitles: 'He will survive.',
        entities: ['hospital'],
      },
    ];
    let scriptIdx = 0;

    const tl = new VoiceScreenTimeline({
      callId: 'call-movie-1',
      archiveDir,
      maxHotKeyframes: 3,
      maxArchivedFrames: 6,
      batchFrameThreshold: 2,
      batchFlushIntervalMs: 60_000,
      chapterStride: 2,
      summarizeBatch: async () => {
        activeCalls += 1;
        maxConcurrent = Math.max(maxConcurrent, activeCalls);
        await new Promise((r) => setTimeout(r, 15));
        activeCalls -= 1;
        const item = batchScripts[scriptIdx] ?? { summary: `Scene ${scriptIdx + 1}` };
        scriptIdx += 1;
        return item;
      },
      compactChapter: async ({ entries, chapterIndex }) => {
        return `Chapter ${chapterIndex}: ${entries.map((e) => e.summary).join(' -> ')}`;
      },
    });

    try {
      const startMs = 1_000_000;
      // Duplicate frame check
      const dupImg = makeUniqueFrameBase64(1);
      expect(tl.ingestFrame({ mimeType: 'image/jpeg', base64: dupImg, capturedAtMs: startMs, seq: 1 }).accepted).toBe(true);
      expect(tl.ingestFrame({ mimeType: 'image/jpeg', base64: dupImg, capturedAtMs: startMs + 3_000, seq: 2 }).accepted).toBe(false);

      // Ingest 11 more distinct frames across 35 minutes (pairs of 2 trigger 6 batches & 3 chapters)
      for (let i = 2; i <= 12; i++) {
        const ts = startMs + (i - 1) * 180_000; // every 3 minutes
        tl.ingestFrame({
          mimeType: 'image/jpeg',
          base64: makeUniqueFrameBase64(i),
          note: 'app: "Netflix" Movie.mp4',
          capturedAtMs: ts,
          seq: i + 1,
        });
        if (i % 2 === 0) {
          await tl.flushPending(500);
        }
      }
      await tl.flushPending(500);

      expect(maxConcurrent).toBe(1); // strictly single-flight
      const stats = tl.getStats();
      expect(stats.hotKeyframes).toBe(3); // capped
      expect(stats.archivedFrames).toBeLessThanOrEqual(6); // FIFO capped
      expect(stats.scenes).toBe(6);
      expect(stats.chapters).toBe(3);
      expect(fs.existsSync(archiveDir)).toBe(true);

      // Recall opening scene by semantic + beginning hint
      const openingRecall = tl.buildRecallContext({
        query: '开头酒吧里那个拿银钥匙的人是谁',
        nowMs: startMs + 35 * 60_000,
        maxFrames: 2,
      });
      expect(openingRecall.chaptersText).toContain('Chapter 1');
      expect(openingRecall.chaptersText).toContain('silver key');
      expect(openingRecall.matchedScenesText).toContain('woman in a red coat');
      expect(openingRecall.matchedScenesText).toContain('Keep this key until midnight.');

      // Recall recent moment loads hot RAM keyframes
      const recentRecall = tl.buildRecallContext({
        query: '刚才发生了什么',
        nowMs: startMs + 33 * 60_000 + 5_000,
        maxFrames: 2,
        excludeLatestFrame: true,
      });
      expect(recentRecall.recalledFrames.length).toBeGreaterThanOrEqual(1);
      expect(recentRecall.recalledFrames[0]?.label).toContain('Recent frame');

      // Test clear() deletes archive dir immediately
      tl.clear();
      expect(tl.hasHistory()).toBe(false);
      expect(fs.existsSync(archiveDir)).toBe(false);

      // Re-ingest after clear() still works, and dispose() removes archive again
      tl.ingestFrame({ mimeType: 'image/jpeg', base64: makeUniqueFrameBase64(99), capturedAtMs: startMs + 40 * 60_000, seq: 99 });
      expect(fs.existsSync(archiveDir)).toBe(true);
      tl.dispose();
      expect(fs.existsSync(archiveDir)).toBe(false);
    } finally {
      tl.dispose();
      fs.rmSync(archiveDir, { recursive: true, force: true });
    }
  });

  it('integrates watch-along memory into streamVoiceTurn for multimodal history recall and text-only vision re-inspection', async () => {
    const server = new HostServer({ dataDir: makeTempDir('rokbot-watch-along-'), forceDemo: false });
    servers.push(server);
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    const bot =
      server.db.listAllAgentRecords()[0] ??
      server.db.createAgent({ ownerUserId: admin.id, name: 'CinemaBot' });

    const requests: Array<{ model: string; hasImages: boolean; imageCount: number; content: string }> = [];
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const parsed = JSON.parse(body) as {
          model: string;
          messages: Array<{ role: string; content: unknown }>;
        };
        const last = parsed.messages[parsed.messages.length - 1];
        const imgCount = Array.isArray(last?.content)
          ? last.content.filter((p) => (p as { type?: string }).type === 'image_url').length
          : 0;
        const contentStr = JSON.stringify(parsed.messages);
        requests.push({ model: parsed.model, hasImages: imgCount > 0, imageCount: imgCount, content: contentStr });

        let reply = 'ok';
        if (parsed.model === 'gpt-4o' && contentStr.includes('compact JSON')) {
          reply = JSON.stringify({
            summary: 'Opening bar scene: a woman in a red coat passes a brass key to Lin.',
            subtitles: 'Meet me at the pier at 9.',
            entities: ['red coat woman', 'Lin', 'brass key', 'bar'],
          });
        } else if (parsed.model === 'gpt-4o') {
          reply = '画面里她穿着红色大衣，手里拿着黄铜钥匙。';
        } else {
          reply = '开头酒吧里那位穿红色大衣的女人把黄铜钥匙交给了 Lin。';
        }

        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({
            id: 'c1',
            choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: 'stop' }],
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const addr = srv.address() as { port: number };
    const mockUrl = `http://127.0.0.1:${addr.port}/v1`;

    const tl = server.kernel.createVoiceScreenTimeline(bot.id, admin.id, 'call-e2e-movie');
    try {
      server.db.saveModelConfig(
        {
          version: 1,
          providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: mockUrl, apiKey: 'sk-test' }],
          profiles: [
            { id: 'prof-text-voice', name: 'TextVoice', providerId: 'p-mock', model: 'deepseek-chat' },
            { id: 'prof-vision-obs', name: 'VisionObs', providerId: 'p-mock', model: 'gpt-4o' },
          ],
          defaultRoute: { profileId: 'prof-vision-obs', effort: 'default', fallbacks: [] },
          botRoutes: {},
          botVoiceRoutes: {},
          scenarioRoutes: { voiceCall: { profileId: 'prof-text-voice', effort: 'default' } },
        },
        'ok',
        null,
      );

      // Ingest opening frames -> observer summarizes via gpt-4o
      const t0 = Date.now() - 25 * 60_000;
      for (let i = 0; i < 4; i++) {
        tl.ingestFrame({
          mimeType: 'image/jpeg',
          base64: makeUniqueFrameBase64(50 + i),
          note: 'app: "VLC" Movie.mp4',
          capturedAtMs: t0 + i * 4000,
          seq: i + 1,
        });
      }
      await tl.flushPending(3000);
      expect(tl.getStats().scenes).toBeGreaterThanOrEqual(1);

      // Ask a visual-detail question about the earlier opening scene on a text-only voice model
      const res = await server.kernel.streamVoiceTurn(
        bot.id,
        admin.id,
        '开头酒吧里那个女的穿什么颜色衣服？',
        () => {},
        undefined,
        [],
        {
          images: [{ mimeType: 'image/jpeg', base64: makeUniqueFrameBase64(99) }],
          note: 'app: "VLC" Movie.mp4',
          capturedAtMs: Date.now(),
          seq: 10,
          screenVisionActive: true,
          timeline: tl,
        },
      );

      expect(res.ok).toBe(true);
      const voiceReq = requests.find((r) => r.model === 'deepseek-chat');
      expect(voiceReq).toBeTruthy();
      expect(voiceReq?.content).toContain('Watch-along screen memory');
      expect(voiceReq?.content).toContain('Meet me at the pier at 9.');
      expect(voiceReq?.content).toContain('Visual re-inspection of recalled frames');
      // Verify the observer + vision re-inspection both received image payloads
      expect(requests.filter((r) => r.model === 'gpt-4o' && r.hasImages).length).toBeGreaterThanOrEqual(2);
    } finally {
      tl.dispose();
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});
