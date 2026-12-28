import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_TIMEOUT_MS } from '../src/box/host-local-box.js';
import { detectHostSecretScanCommand } from '../src/box/os-sandbox.js';
import {
  ExplorationBudgetTracker,
  formatLiveStatusReply,
  isCancelOrRedirectToolMessage,
  isStatusCheckMessage,
  summarizeToolDetail,
} from '../src/kernel/engine/index.js';
import { KERNEL_TOOL_SPECS } from '../src/kernel/tools.js';
import { HostServer } from '../src/server/app.js';
import { clearExternalServiceConfigCache } from '../src/server/external-services.js';

function createMockOpenAi(
  handler: (body: Record<string, unknown>, callIndex: number) => {
    text?: string;
    toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  },
) {
  let idx = 0;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const reply = handler(parsed, idx++);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (reply.text) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply.text } }] })}\n\n`);
      }
      if (reply.toolCalls) {
        reply.toolCalls.forEach((tc, i) => {
          res.write(
            `data: ${JSON.stringify({
              choices: [{
                delta: {
                  tool_calls: [{
                    index: i,
                    id: tc.id,
                    type: 'function',
                    function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
                  }],
                },
              }],
            })}\n\n`,
          );
        });
      }
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: reply.toolCalls?.length ? 'tool_calls' : 'stop' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  return new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({
        url: `http://127.0.0.1:${addr.port}/v1`,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

async function bootServer(baseUrl: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-fix-turn-'));
  const wsDir = path.join(dir, 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });
  const server = new HostServer({
    dataDir: dir,
    host: '127.0.0.1',
    port: 0,
    forceDemoLlm: false,
    boxMode: 'host',
    hostBoxWorkspaceDir: wsDir,
  });
  await server.start();
  const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  server.db.saveModelConfig({
    providers: [{ id: 'p-test', name: 'Test', apiFormat: 'openai', baseUrl, apiKey: 'k-test' }],
    profiles: [{ id: 'prof-test', name: 'Mock', providerId: 'p-test', model: 'mock-gpt', contextWindowTokens: 128_000 }],
    defaultRoute: { profileId: 'prof-test' },
  });
  server.router.reloadFromDb();
  return { server, dir, wsDir, userId: admin.id };
}

function makeFakeWavBuffer(): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + 1600, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(32000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(1600, 40);
  return Buffer.concat([header, Buffer.alloc(1600)]);
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  clearExternalServiceConfigCache();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe('turn responsiveness, SendVoiceNote summary delivery, convergence guard & secret scan protection', () => {
  it('returns latencyMs from SendVoiceNote, delivers distinct post-voice text summary, and suppresses verbatim voice echo', async () => {
    let step = 0;
    const mock = await createMockOpenAi(() => {
      step += 1;
      if (step === 1) {
        return { toolCalls: [{ id: 'vc-1', name: 'SendVoiceNote', arguments: { text: '你好，这是一条语音测试。' } }] };
      }
      if (step === 2) {
        return { text: '测试报告：端到端 TTS 合成耗时约 1.2s。' };
      }
      if (step === 3) {
        return { toolCalls: [{ id: 'vc-2', name: 'SendVoiceNote', arguments: { text: '完全一样的回声测试' } }] };
      }
      if (step === 4) {
        return { text: '完全一样的回声测试' };
      }
      if (step === 5) {
        return { toolCalls: [{ id: 'vc-3', name: 'SendVoiceNote', arguments: { text: '[轻快]第二条来了' } }] };
      }
      if (step === 6) {
        return { text: '[Voice note]: [轻快]第二条来了' };
      }
      if (step === 7) {
        return { toolCalls: [{ id: 'vc-4', name: 'SendVoiceNote', arguments: { text: '[温柔]晚安啦' } }] };
      }
      if (step === 8) {
        return { text: '[Voice note]: "晚安啦"' };
      }
      if (step === 9) {
        return { toolCalls: [{ id: 'vc-5', name: 'SendVoiceNote', arguments: { text: '准备好了' } }] };
      }
      return { text: '[Voice note]:' };
    });
    cleanups.push(mock.close);

    const { server, dir, userId } = await bootServer(mock.url);
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    server.db.setHostSettings(userId, 'admin', { localToolPermission: 'always' });
    server.connectors.setBotToolPermissions('main', { connectors: { box: 'allow' }, tools: { box_exec: 'allow' } });

    fs.writeFileSync(
      path.join(dir, 'voice.json'),
      JSON.stringify({
        enabled: true,
        tts: { enabled: true, provider: 'openai', endpoint: 'https://tts.example.test/v1/audio/speech', apiKey: 'test-key', model: 'mock-tts', voice: 'alloy' },
      }),
    );
    clearExternalServiceConfigCache();
    server.kernel.tools.setHooks({
      fetchImpl: (async () => {
        await new Promise((r) => setTimeout(r, 15));
        return new Response(makeFakeWavBuffer(), { status: 200, headers: { 'content-type': 'audio/wav' } });
      }) as typeof fetch,
    });

    // Direct tool call returns immediately with status='synthesizing' and records synthesisLatencyMs once complete
    const directRes = await server.kernel.tools.execute('main', userId, 'SendVoiceNote', { text: '测量延迟' });
    expect(directRes.isError).toBeFalsy();
    const directOut = directRes.output as { entryId: string; status: string };
    expect(directOut.status).toBe('synthesizing');
    await server.kernel.tools.waitForVoiceSynthesis('main', directOut.entryId);
    const patchedDirect = server.db.getTranscriptEntry('main', directOut.entryId) as {
      message?: { attachments?: Array<{ audioStatus?: string; synthesisLatencyMs?: number }> };
    };
    expect(patchedDirect.message?.attachments?.[0]?.audioStatus).toBe('ready');
    expect(patchedDirect.message?.attachments?.[0]?.synthesisLatencyMs).toBeGreaterThanOrEqual(10);

    // Turn 1: SendVoiceNote followed by distinct text summary MUST deliver the summary
    step = 0;
    await server.kernel.executeTurn('main', userId, '测试语音并给我总结');
    const entries1 = server.db.getTranscriptTail('main', undefined, 50).entries;
    const summaryDelivered = entries1.some(
      (e) =>
        e.kind === 'send-message' &&
        String((e as { message?: { content?: string } }).message?.content ?? '').includes('测试报告'),
    );
    expect(summaryDelivered).toBe(true);

    // Turn 2: Exact verbatim echo of spoken text is still suppressed
    step = 2;
    await server.kernel.executeTurn('main', userId, '只发语音');
    const entries2 = server.db.getTranscriptTail('main', undefined, 50).entries;
    const echoDelivered = entries2.some(
      (e) =>
        e.kind === 'send-message' &&
        (e as { message?: { type?: string; content?: string } }).message?.type === 'text' &&
        (e as { message?: { content?: string } }).message?.content === '完全一样的回声测试',
    );
    expect(echoDelivered).toBe(false);

    // Turn 3: "[Voice note]: [轻快]..." echo mimicry is suppressed
    step = 4;
    await server.kernel.executeTurn('main', userId, '再发一条语音');
    const entries3 = server.db.getTranscriptTail('main', undefined, 50).entries;
    const prefixedEcho = entries3.some(
      (e) =>
        e.kind === 'send-message' &&
        (e as { message?: { type?: string; content?: string } }).message?.type === 'text' &&
        String((e as { message?: { content?: string } }).message?.content ?? '').includes('第二条来了'),
    );
    expect(prefixedEcho).toBe(false);

    // Turn 4: Quoted wrapper + stripped prosody tag echo is suppressed
    step = 6;
    await server.kernel.executeTurn('main', userId, '说晚安');
    const entries4 = server.db.getTranscriptTail('main', undefined, 50).entries;
    const quotedEcho = entries4.some(
      (e) =>
        e.kind === 'send-message' &&
        (e as { message?: { type?: string; content?: string } }).message?.type === 'text' &&
        String((e as { message?: { content?: string } }).message?.content ?? '').includes('晚安啦'),
    );
    expect(quotedEcho).toBe(false);

    // Turn 5: Bare "[Voice note]:" marker echo is suppressed
    step = 8;
    await server.kernel.executeTurn('main', userId, '发准备好了');
    const entries5 = server.db.getTranscriptTail('main', undefined, 50).entries;
    const barePrefixEcho = entries5.some(
      (e) =>
        e.kind === 'send-message' &&
        (e as { message?: { type?: string; content?: string } }).message?.type === 'text' &&
        String((e as { message?: { content?: string } }).message?.content ?? '').trim() === '[Voice note]:',
    );
    expect(barePrefixEcho).toBe(false);
  });

  it('replies instantly to mid-turn status checks and immediately cancels hanging box_exec on stop/redirect', async () => {
    let call = 0;
    let sawCancelResult = false;
    const mock = await createMockOpenAi((body) => {
      call += 1;
      if (call === 1) {
        return { toolCalls: [{ id: 'exec-hang', name: 'box_exec', arguments: { command: 'sleep 30', timeoutMs: 25_000 } }] };
      }
      const toolMsgs = (body.messages as Array<{ role: string; content?: string }>).filter((m) => m.role === 'tool');
      sawCancelResult = toolMsgs.some((m) => String(m.content ?? '').includes('cancelledByUserSteer'));
      return { text: '已停止扫描并改为直接测试。' };
    });
    cleanups.push(mock.close);

    const { server, dir, userId } = await bootServer(mock.url);
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    server.db.setHostSettings(userId, 'admin', { localToolPermission: 'always' });
    server.connectors.setBotToolPermissions('main', { connectors: { box: 'allow' }, tools: { box_exec: 'allow' } });

    const startedAt = Date.now();
    const turnPromise = server.kernel.executeTurn('main', userId, '帮我查一下延迟');

    // Wait until box_exec is registered as the active tool
    for (let i = 0; i < 40; i++) {
      if (server.kernel.turnSteer.getTurnSnapshot('main')?.activeTool?.toolName === 'box_exec') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(server.kernel.turnSteer.getTurnSnapshot('main')?.activeTool?.toolName).toBe('box_exec');

    // 1. Instant non-blocking status reply (zero LLM call, does NOT cancel sleep)
    server.kernel.sendPrompt({ agentId: 'main', userId, prompt: '现在到哪一步了？', clientNonce: 'nonce-status-1' });
    const afterStatus = server.db.getTranscriptTail('main', undefined, 30).entries;
    const statusMsgs = afterStatus.filter((e) => e.kind === 'send-message' && e.id.startsWith('status-'));
    expect(statusMsgs).toHaveLength(1);
    expect(statusMsgs[0]).toMatchObject({ message: { content: expect.stringContaining('正在执行命令') } });
    expect(JSON.stringify(statusMsgs[0])).not.toMatch(/box_exec|sleep 30|exec-hang/);
    expect(call).toBe(1);
    expect(server.kernel.turnSteer.getTurnSnapshot('main')?.activeTool?.toolName).toBe('box_exec');

    // 2. Explicit stop/redirect immediately interrupts the hanging sleep 30
    server.kernel.sendPrompt({ agentId: 'main', userId, prompt: '停，换方式', clientNonce: 'nonce-stop-1' });
    await turnPromise;
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(sawCancelResult).toBe(true);

    const finalEntries = server.db.getTranscriptTail('main', undefined, 40).entries;
    expect(
      finalEntries.some(
        (e) =>
          e.kind === 'send-message' &&
          String((e as { message?: { content?: string } }).message?.content ?? '').includes('已停止扫描并改为直接测试'),
      ),
    ).toBe(true);
  });

  it('recognizes short progress checks in both languages without swallowing tasks or redirects', () => {
    for (const prompt of [
      '现在到哪一步了？', '目前进展如何', '做到哪了', '跑得怎么样', '做到第几步了？', '请问，现在进行到哪一步了？', '进度怎么样？',
      'how far along', 'How far along are you?', 'what step are you on', 'Status update, please.', 'Any updates?',
    ]) expect(isStatusCheckMessage(prompt), prompt).toBe(true);
    for (const prompt of [
      '现在到哪一步了？顺便修改超时', '停止执行', '停一下，改成查进度', '帮我查一下小王的进度', '测试新的进度条',
      'status update for task B', 'update the status page', 'stop and send a status update', 'how far along is the build?',
      'what step are you on?\nCancel that', 'status update and run tests',
    ]) expect(isStatusCheckMessage(prompt), prompt).toBe(false);
  });

  it.each([
    ['box_read_file', '正在读取文件', 'Reading file'],
    ['box_apply_patch', '正在修改代码', 'Editing file'],
    ['box_browser_open', '正在操作浏览器', 'Using browser'],
    ['unknown_private_tool', '正在执行操作', 'Running action'],
  ])('uses fixed public vocabulary for %s despite untrusted activity metadata', (toolName, zh, en) => {
    const snapshot = {
      stepIndex: 2,
      turnElapsedMs: 10_000,
      activeTool: {
        toolName, toolCallId: 'tc-112233', label: 'box_exec · run SECRET', detail: 'cat /private/data.csv',
        startedAtMs: 0, elapsedMs: 8_000, stepIndex: 2,
      },
    };
    for (const [prompt, label] of [['目前进展如何', zh], ['what step are you on?', en]] as const) {
      const status = formatLiveStatusReply(snapshot, prompt);
      expect(status).toContain(label);
      expect(status).not.toContain(toolName);
      expect(status).not.toMatch(/112233|box_exec|SECRET|private|data.csv/);
    }
  });

  it('classifies status/cancel phrases, triggers ExplorationBudgetTracker reminders, and blocks credential-scanning commands', () => {
    expect(isStatusCheckMessage('进展如何')).toBe(true);
    expect(isStatusCheckMessage('status?')).toBe(true);
    expect(isStatusCheckMessage('帮我检查一下进展如何并顺便改一下脚本里的日志输出格式和超时时间配置')).toBe(false);

    expect(isCancelOrRedirectToolMessage('停')).toBe(true);
    expect(isCancelOrRedirectToolMessage('别扫了，直接测')).toBe(true);
    expect(isCancelOrRedirectToolMessage('stop searching')).toBe(true);
    expect(isCancelOrRedirectToolMessage('帮我写一篇关于停止内耗的短文')).toBe(false);

    expect(summarizeToolDetail('box_exec', { command: 'curl -H "Authorization: Bearer sk-1234567890abcdef" https://x' })).not.toContain('sk-1234567890');
    const formatted = formatLiveStatusReply(
      {
        stepIndex: 12,
        turnElapsedMs: 45_000,
        activeTool: { toolCallId: 't1', toolName: 'box_exec', detail: 'ssh mbp ...', startedAtMs: 0, elapsedMs: 25_000, stepIndex: 12 },
      },
      '进展如何',
    );
    expect(formatted).toContain('第 12 步');
    expect(formatted).toContain('正在执行命令');
    expect(formatted).not.toMatch(/box_exec|ssh|mbp|换方式/);
    expect(formatted).toContain('25 秒');

    // ExplorationBudgetTracker
    const tracker = new ExplorationBudgetTracker();
    for (let i = 1; i <= 9; i++) {
      tracker.recordToolStep(['box_exec']);
      expect(tracker.maybeGetConvergenceReminder()).toBeNull();
    }
    tracker.recordToolStep(['box_exec']);
    expect(tracker.maybeGetConvergenceReminder()).toContain('Convergence notice');
    expect(tracker.maybeGetConvergenceReminder()).toBeNull();
    for (let i = 11; i <= 18; i++) {
      tracker.recordToolStep(['box_read_file']);
    }
    expect(tracker.maybeGetConvergenceReminder()).toContain('Convergence alert');
    tracker.recordToolStep(['SendVoiceNote']);
    expect(tracker.getCount()).toBe(0);

    // Host secret scan protection
    expect(detectHostSecretScanCommand('grep -rIl "sk-or-v1-" /Users/hongfaqiu').blocked).toBe(true);
    expect(detectHostSecretScanCommand('cat /Volumes/ORICO/rokbot-host/data/vault.key').blocked).toBe(true);
    expect(detectHostSecretScanCommand('sqlite3 host.db "SELECT auth_json FROM connectors"').blocked).toBe(true);
    expect(detectHostSecretScanCommand('grep -rn "apiKey" src/').blocked).toBe(false);
    expect(detectHostSecretScanCommand('git status && ls -la').blocked).toBe(false);
  });

  it('enforces 45s default box_exec timeout, preserves activeProgress.liveStep while running, returns GenerateImage latencyMs, and warns at remainingSteps <= 5', async () => {
    expect(DEFAULT_TIMEOUT_MS).toBe(45_000);
    const boxExecSpec = KERNEL_TOOL_SPECS.find((s) => s.name === 'box_exec');
    expect(boxExecSpec?.description).toContain('45s');
    expect(boxExecSpec?.description).toMatch(/grep -r/);
    expect(boxExecSpec?.description).toMatch(/timeout/);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-fix-pacing-'));
    const wsDir = path.join(dir, 'workspace');
    fs.mkdirSync(wsDir, { recursive: true });
    const server = new HostServer({
      dataDir: dir,
      host: '127.0.0.1',
      port: 0,
      forceDemoLlm: true,
      boxMode: 'host',
      hostBoxWorkspaceDir: wsDir,
    });
    await server.start();
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });

    // Hold the real save long enough to detect a timer stopped before PNG persistence.
    const tools = server.kernel.tools;
    const save = tools.saveImageAttachment.bind(tools);
    const persistence = vi.spyOn(tools, 'saveImageAttachment').mockImplementationOnce(async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return save(...args);
    });
    const imgRes = await server.kernel.tools.execute('main', admin.id, 'GenerateImage', { prompt: 'blue sky' });
    expect(persistence).toHaveBeenCalledOnce();
    persistence.mockRestore();
    expect(imgRes.isError).toBeFalsy();
    expect(imgRes.output).toMatchObject({ source: 'fallback-procedural' });
    expect((imgRes.output as { latencyMs: number }).latencyMs).toBeGreaterThanOrEqual(25);
    expect((imgRes.output as { latencyMs?: number }).latencyMs).toBeGreaterThanOrEqual(1);

    // activeProgress.liveStep is preserved while isRunning=true even with zero tracked tasks
    const runningRec = server.db.updateAgentFields('main', {
      isRunning: true,
      activeProgress: {
        phase: 'working',
        title: '第 2 步 · box_exec',
        summary: 'box_exec: ls -la',
        liveStep: { stepIndex: 2, toolName: 'box_exec', detail: 'ls -la', startedAtMs: Date.now() },
      },
    })!;
    expect(server.db.toAgentSummary(runningRec, false).activeProgress).toMatchObject({
      phase: 'working',
      liveStep: { stepIndex: 2, toolName: 'box_exec' },
    });
    const stoppedRec = server.db.updateAgentFields('main', { isRunning: false })!;
    expect(server.db.toAgentSummary(stoppedRec, false).activeProgress).toBeNull();
  });

  it('triggers step budget warning at remainingSteps <= 5', async () => {
    const prevMax = process.env.ROKBOT_MAX_STEPS;
    process.env.ROKBOT_MAX_STEPS = '8';
    cleanups.push(() => {
      if (prevMax === undefined) delete process.env.ROKBOT_MAX_STEPS;
      else process.env.ROKBOT_MAX_STEPS = prevMax;
    });

    let call = 0;
    let sawWarning = false;
    const mock = await createMockOpenAi((body) => {
      call += 1;
      const msgs = body.messages as Array<{ role: string; content?: string }>;
      if (msgs.some((m) => String(m.content ?? '').includes('Step budget warning: only 5 tool step(s) remain'))) {
        sawWarning = true;
        return { text: 'wrapping up cleanly now' };
      }
      if (call <= 4) {
        return { toolCalls: [{ id: `t-${call}`, name: 'box_exec', arguments: { command: `echo step-${call}` } }] };
      }
      return { text: 'done' };
    });
    cleanups.push(mock.close);

    const { server, dir, userId } = await bootServer(mock.url);
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    server.db.setHostSettings(userId, 'admin', { localToolPermission: 'always' });
    server.connectors.setBotToolPermissions('main', { connectors: { box: 'allow' }, tools: { box_exec: 'allow' } });

    await server.kernel.executeTurn('main', userId, 'run steps');
    expect(sawWarning).toBe(true);
    expect(call).toBeLessThanOrEqual(5);
  });
});
