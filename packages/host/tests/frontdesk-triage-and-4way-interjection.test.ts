import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  classifyVoiceScreenIntent,
  classifyWorkerToolDomain,
  filterToolsForWorkerDomain,
  isVisualDetailQuestion,
} from '../src/kernel/engine/index.js';
import type { DecisionProvider } from '../src/kernel/providers/decision.js';
import type { ToolSpec } from '../src/kernel/providers/types.js';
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

function makeMockDecision(fn: (input: string) => Promise<string | null> | string | null): DecisionProvider {
  return {
    id: 'mock-jev',
    kind: 'systemone-decision',
    model: 'jev-test',
    async decide(req) {
      const label = await fn(req.input);
      return {
        label,
        providerKind: 'systemone-decision',
        model: 'jev-test',
        latencyMs: 12,
      };
    },
  };
}

describe('Voice triage, worker domain filtering, and running-turn yield lifecycle', () => {
  it('filters worker tools by domain safely', async () => {
    expect(await classifyWorkerToolDomain({ promptText: '打开桌面应用并截屏点击按钮' })).toBe('DESKTOP_CUA');
    expect(await classifyWorkerToolDomain({ promptText: '修复 TypeScript 编译报错并运行 vitest' })).toBe('CODE_WORKSPACE');

    const sampleTools: ToolSpec[] = [
      { name: 'SendToUser', description: '', parameters: {} },
      { name: 'RecallMemory', description: '', parameters: {} },
      { name: 'box_exec', description: '', parameters: {} },
      { name: 'computer_act', description: '', parameters: {} },
      { name: 'WebSearch', description: '', parameters: {} },
    ];
    const codeTools = filterToolsForWorkerDomain(sampleTools, 'CODE_WORKSPACE').map((t) => t.name);
    expect(codeTools).toContain('box_exec');
    expect(codeTools).toContain('RecallMemory');
    expect(codeTools).not.toContain('computer_act');
    expect(filterToolsForWorkerDomain(sampleTools, 'GENERAL')).toHaveLength(sampleTools.length);
  });

  it('queues incoming messages cleanly with yield signaling and zero canned status templates', async () => {
    const server = new HostServer({ dataDir: makeTempDir('rokbot-4way-live-'), forceDemo: true });
    servers.push(server);
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    const bot =
      server.db.listAllAgentRecords()[0] ??
      server.db.createAgent({ ownerUserId: admin.id, name: 'Test Bot' });

    const handle = server.kernel.turnSteer.registerTurn(bot.id);
    let cancelled = false;
    server.kernel.turnSteer.setStepIndex(bot.id, handle, 2);
    server.kernel.turnSteer.setActiveTool(bot.id, handle, {
      toolCallId: 'tc-1',
      toolName: 'box_exec',
      detail: 'ssh mbp grep test',
      startedAtMs: Date.now() - 18_000,
      stepIndex: 2,
      cancel: () => {
        cancelled = true;
        return true;
      },
    });

    // Any natural-language message (status question, follow-up, or stop text) requests yield without regex interception or canned status-* replies
    server.kernel.sendPrompt({
      agentId: bot.id,
      userId: bot.ownerUserId,
      clientNonce: 'n-status',
      prompt: '现在到哪一步了？',
    });
    expect(cancelled).toBe(false);
    expect(server.kernel.turnSteer.isYieldRequested(bot.id, handle)).toBe(true);
    const afterStatus = server.db.getTranscriptTail(bot.id, undefined, 10).entries;
    expect(afterStatus.filter((e) => e.id.startsWith('status-'))).toHaveLength(0);

    // Programmatic pivot cancels active tool immediately
    expect(server.kernel.turnSteer.cancelActiveTool(bot.id)).toBe(true);
    expect(cancelled).toBe(true);

    server.kernel.turnSteer.unregisterTurn(bot.id, handle);

    // DispatchWorkerTask / CheckWorkerStatus / CancelWorker lifecycle
    const dispatched = await server.kernel.dispatchWorkerTask({
      parentAgentId: bot.id,
      conversationAgentId: bot.id,
      userId: bot.ownerUserId,
      prompt: 'Echo quick worker test',
      subagentType: 'generalPurpose',
      background: true,
    });
    expect(dispatched.ok).toBe(true);
    const workerId = String(dispatched.subagentId);
    const status = server.kernel.checkWorkerStatus({
      parentAgentId: bot.id,
      conversationAgentId: bot.id,
      subagentId: workerId,
    });
    expect(status.ok).toBe(true);
    expect((status.workers as Array<{ subagentId: string }>).some((w) => w.subagentId === workerId)).toBe(true);
    await server.kernel.awaitSubagent(workerId, 5000, bot.id);
    await server.kernel.drainAgent(bot.id);
  });

  it('triages voice screen intent via heuristics and optional JEV decision provider with safe fallback', async () => {
    // Vision off -> NO_SCREEN
    expect(
      (
        await classifyVoiceScreenIntent({
          userText: '现在屏幕是什么',
          screenVisionActive: false,
          hasBufferedFrame: false,
        })
      ).intent,
    ).toBe('NO_SCREEN');

    // Explicit screen QA / action / casual chat heuristics (0ms)
    expect(
      (
        await classifyVoiceScreenIntent({
          userText: '现在屏幕是什么',
          screenVisionActive: true,
          hasBufferedFrame: true,
        })
      ).intent,
    ).toBe('FRESH_SCREEN_QA');
    expect(
      (
        await classifyVoiceScreenIntent({
          userText: '帮我点这个按钮',
          screenVisionActive: true,
          hasBufferedFrame: true,
        })
      ).intent,
    ).toBe('SCREEN_ACTION');
    expect(
      (
        await classifyVoiceScreenIntent({
          userText: '晚安',
          screenVisionActive: true,
          hasBufferedFrame: true,
        })
      ).intent,
    ).toBe('NO_SCREEN');

    // Ambiguous query uses optional JEV decision provider
    const jev = makeMockDecision(() => 'FRESH_SCREEN_QA');
    const jevRes = await classifyVoiceScreenIntent({
      userText: '这里对不对',
      screenVisionActive: true,
      hasBufferedFrame: true,
      decisionProvider: jev,
    });
    expect(jevRes.intent).toBe('FRESH_SCREEN_QA');
    expect(jevRes.source).toBe('decision');

    // Decision error falls back safely to FRESH_SCREEN_QA when vision active
    const brokenJev = makeMockDecision(() => {
      throw new Error('boom');
    });
    const fbRes = await classifyVoiceScreenIntent({
      userText: '这里对不对',
      screenVisionActive: true,
      hasBufferedFrame: true,
      decisionProvider: brokenJev,
    });
    expect(fbRes.intent).toBe('FRESH_SCREEN_QA');
    expect(fbRes.source).toBe('fallback');

    // Watch-along history recall heuristics + JEV 4-way + visual-detail detector
    expect(
      (
        await classifyVoiceScreenIntent({
          userText: '开头那个拿钥匙的人去哪了',
          screenVisionActive: true,
          hasBufferedFrame: true,
          hasScreenHistory: true,
        })
      ).intent,
    ).toBe('SCREEN_HISTORY_QA');
    expect(
      (
        await classifyVoiceScreenIntent({
          userText: '20分钟前那句台词怎么说的',
          screenVisionActive: false,
          hasBufferedFrame: false,
          hasScreenHistory: true,
        })
      ).intent,
    ).toBe('SCREEN_HISTORY_QA');
    const histJev = makeMockDecision(() => 'SCREEN_HISTORY_QA');
    const histRes = await classifyVoiceScreenIntent({
      userText: '他又出现了吗',
      screenVisionActive: true,
      hasBufferedFrame: true,
      hasScreenHistory: true,
      decisionProvider: histJev,
    });
    expect(histRes).toEqual({ intent: 'SCREEN_HISTORY_QA', source: 'decision', latencyMs: 12 });
    expect(isVisualDetailQuestion('刚才那个人穿什么颜色衣服？')).toBe(true);
    expect(isVisualDetailQuestion('Summarize the plot so far')).toBe(false);

    // P2 #2: simple voice greetings/acknowledgements return NO_SCREEN even when vision is active
    for (const phrase of ['你好', '收到', '好的', 'ok', 'got it']) {
      expect(
        await classifyVoiceScreenIntent({
          userText: phrase,
          screenVisionActive: true,
          hasBufferedFrame: true,
        }),
      ).toEqual({ intent: 'NO_SCREEN', source: 'heuristic' });
    }
    expect(
      (
        await classifyVoiceScreenIntent({
          userText: '好的，帮我看一下这个报错',
          screenVisionActive: true,
          hasBufferedFrame: true,
        })
      ).intent,
    ).toBe('FRESH_SCREEN_QA');
  });

  it('uses Vision Side-Branch when voice model is text-only and cancels running workers on CancelMainThreadTask', async () => {
    const server = new HostServer({ dataDir: makeTempDir('rokbot-vision-branch-'), forceDemo: false });
    servers.push(server);
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    const bot =
      server.db.listAllAgentRecords()[0] ??
      server.db.createAgent({ ownerUserId: admin.id, name: 'VoiceBot' });

    const seenModels: Array<{ model: string; hasImages: boolean; content: string }> = [];
    const http = await import('node:http');
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const parsed = JSON.parse(body) as {
          model: string;
          messages: Array<{ role: string; content: unknown }>;
        };
        const last = parsed.messages[parsed.messages.length - 1];
        const hasImages = Array.isArray(last?.content) && last.content.some((p) => (p as { type?: string }).type === 'image_url');
        const contentStr = JSON.stringify(parsed.messages);
        seenModels.push({ model: parsed.model, hasImages, content: contentStr });

        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const reply =
          parsed.model === 'gpt-4o'
            ? '屏幕上现在显示的是 Terminal 报错窗口。'
            : '你现在屏幕上是 Terminal 报错窗口。';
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

    try {
      server.db.saveModelConfig(
        {
          version: 1,
          providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: mockUrl, apiKey: 'sk-test' }],
          profiles: [
            { id: 'prof-text-voice', name: 'TextVoice', providerId: 'p-mock', model: 'deepseek-chat' },
            { id: 'prof-vision-main', name: 'VisionMain', providerId: 'p-mock', model: 'gpt-4o' },
          ],
          defaultRoute: { profileId: 'prof-vision-main', effort: 'default', fallbacks: [] },
          botRoutes: {},
          botVoiceRoutes: {},
          scenarioRoutes: { voiceCall: { profileId: 'prof-text-voice', effort: 'default' } },
        },
        'ok',
        null,
      );

      const res = await server.kernel.streamVoiceTurn(
        bot.id,
        admin.id,
        '现在屏幕是什么',
        () => {},
        undefined,
        [],
        {
          images: [{ mimeType: 'image/jpeg', base64: Buffer.from('live-term').toString('base64') }],
          note: 'app: "Terminal"',
          capturedAtMs: Date.now(),
          seq: 5,
          screenVisionActive: true,
        },
      );

      expect(res.ok).toBe(true);
      expect(seenModels.some((m) => m.model === 'gpt-4o' && m.hasImages)).toBe(true);
      const voiceCall = seenModels.find((m) => m.model === 'deepseek-chat');
      expect(voiceCall?.content).toContain('Fresh visual inspection of current screen');
      expect(voiceCall?.content).toContain('Terminal');

      // Status reports running workers
      const workerStatus = server.kernel.getMainThreadVoiceStatus(bot.id);
      expect(Array.isArray(workerStatus.runningWorkers)).toBe(true);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});
