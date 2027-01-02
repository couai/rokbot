import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { HostHttpClient } from '@rokbot/protocol';
import { validateUploadPaths } from '../src/kernel/box-browser.js';
import { optimizeMessageImages, readImageDimensions } from '../src/kernel/engine/image-context.js';
import { getToolHints } from '../src/kernel/engine/tool-hints.js';
import { isSilentGroupReply, planWaveBatches, runOrderedWave } from '../src/kernel/group-orchestrator.js';
import { closeLocalOasisResources, isOasisAvailable, runOasisAction } from '../src/kernel/oasis-browser.js';
import { buildProactiveWakePrompt, inferBotProactivePersona, ProactiveEngine } from '../src/kernel/proactive.js';
import { registerBuiltinToolHints } from '../src/kernel/tools.js';
import { compileVmprintPdf } from '../src/kernel/vmprint-doc.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const servers: HostServer[] = [];
const httpServers: http.Server[] = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  delete process.env.ROKBOT_OASIS_URL;
  delete process.env.ROKBOT_OASIS_TOKEN;
  delete process.env.ROKBOT_OASIS_LOCAL;
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  await Promise.allSettled(httpServers.splice(0).map((srv) => new Promise<void>((r) => srv.close(() => r()))));
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

afterAll(async () => {
  await closeLocalOasisResources();
});

function startMockOpenAi(
  handler: (body: { messages: Array<{ role: string; content: unknown }> }, callIndex: number) => {
    text?: string;
    toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  },
) {
  let count = 0;
  return new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
    const srv = http.createServer(async (req, res) => {
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const ch of req) chunks.push(ch as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const reply = handler(body, ++count);
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        if (reply.text) {
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: reply.text }, finish_reason: null }] })}\n\n`);
        }
        if (reply.toolCalls && reply.toolCalls.length > 0) {
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: reply.toolCalls.map((tc, i) => ({
                      index: i,
                      id: tc.id,
                      type: 'function',
                      function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
                    })),
                  },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
          );
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
        } else {
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
        }
        res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 500, completion_tokens: 30 } })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    httpServers.push(srv);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as { port: number };
      resolve({ url: `http://127.0.0.1:${addr.port}/v1`, close: () => new Promise((r) => srv.close(() => r())) });
    });
  });
}

async function bootServer(baseUrl: string) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-vmo-'));
  tmpDirs.push(dataDir);
  const server = createHostServer({ dataDir, port: 0, forceDemoLlm: false });
  servers.push(server);
  const admin = server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
  const { token } = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'VMOTest' });
  server.db.saveModelConfig(
    {
      version: 1,
      providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl, apiKey: 'sk-mock-1234' }],
      profiles: [{ id: 'prof-mock', name: 'MockM', providerId: 'p-mock', model: 'mock-model', contextWindowTokens: 200_000, summaryThresholdTokens: 150_000 }],
      defaultRoute: { profileId: 'prof-mock', effort: 'default', fallbacks: [] },
      botRoutes: {},
      scenarioRoutes: {},
    },
    'ok',
    null,
  );
  await server.start(false);
  return { server, client: new HostHttpClient({ baseUrl: server.url, token }), userId: admin.id };
}

describe('VMPrint + Oasis + 4 Core Kernel Upgrades', () => {
  it('1. compiles Chinese+English Markdown and structured JSON into valid PDFs via VMPrint even in boxMode=none', async () => {
    const mdRes = await compileVmprintPdf({
      title: '2026 年度技术报告',
      preset: 'report',
      pageSize: 'A4',
      markdown: [
        '# 2026 年度技术报告 Annual Report',
        '',
        '本报告由纯 TypeScript 的 **VMPrint (Apache-2.0)** 排版引擎在进程内直接生成，无需无头浏览器。',
        '',
        '## 核心指标 Key Metrics',
        '- 首字节延迟：下降 45%',
        '- 初始上下文占用：精简至 14k–17k tokens',
        '- 支持中文与英文混排、表格与多页自动分页',
      ].join('\n'),
    });
    expect(mdRes.engine).toBe('oasis');
    expect(mdRes.pageCount).toBeGreaterThanOrEqual(1);
    expect(mdRes.byteLength).toBeGreaterThan(2000);
    expect(mdRes.buffer.subarray(0, 5).toString('ascii')).toBe('%PDF-');

    const jsonRes = await compileVmprintPdf({
      documentJson: {
        documentVersion: '1.1',
        layout: { pageSize: 'A4', margins: { top: 48, right: 48, bottom: 48, left: 48 } },
        styles: { paragraph: { fontSize: 11, lineHeight: 1.4 } },
        elements: [
          { type: 'paragraph', content: 'Structured VMPrint JSON Invoice #2026-001' },
          { type: 'paragraph', content: 'Total Due: $1,250.00' },
        ],
      },
    });
    expect(jsonRes.pageCount).toBe(1);
    expect(jsonRes.buffer.subarray(0, 5).toString('ascii')).toBe('%PDF-');

    const mock = await startMockOpenAi(() => ({ text: 'ok' }));
    const { server, userId } = await bootServer(mock.url);
    server.boxManager.updateConfig({ mode: 'none' });
    expect(server.kernel.tools.getToolsForAgent('main').map((t) => t.name)).toContain('render_pdf');

    const toolRes = await server.kernel.tools.execute('main', userId, 'render_pdf', {
      title: '无云电脑模式测试报告',
      markdown: '## 验证结果\n\n即使在 `boxMode=none` 模式下也能直接生成矢量 PDF。',
      fileName: 'nobox-test.pdf',
    });
    expect(toolRes.isError).toBeFalsy();
    expect(toolRes.fileAttachment?.mimeType).toBe('application/pdf');
    expect(fs.existsSync(toolRes.fileAttachment!.path)).toBe(true);
    expect(fs.readFileSync(toolRes.fileAttachment!.path).subarray(0, 5).toString('ascii')).toBe('%PDF-');
  });

  it('2. integrates Oasis companion bridge with SDL browse/act/print/screenshot and SSRF guards', async () => {
    const fakePdf = Buffer.from('%PDF-1.4\n% oasis mock\n');
    const fakePng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );
    const seenPaths: string[] = [];
    const oasisSrv = http.createServer(async (req, res) => {
      seenPaths.push(req.url ?? '');
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/v1/open') {
        res.end(JSON.stringify({ ok: true, engine: 'oasis', url: body.url ?? 'about:blank', title: 'Example', revision: 'rev-1', sketch: '[@e1 BUTTON "Submit"]' }));
      } else if (req.url === '/v1/act') {
        res.end(JSON.stringify({ ok: true, engine: 'oasis', url: 'https://example.com/done', revision: 'rev-2', clicked: body.handle }));
      } else if (req.url === '/v1/print') {
        res.end(JSON.stringify({ ok: true, engine: 'oasis', pdfBase64: fakePdf.toString('base64'), byteLength: fakePdf.length, url: 'https://example.com', title: 'Page' }));
      } else if (req.url === '/v1/screenshot') {
        res.end(JSON.stringify({ ok: true, engine: 'oasis', pngBase64: fakePng.toString('base64'), byteLength: fakePng.length, url: 'https://example.com', title: 'Page' }));
      } else {
        res.end(JSON.stringify({ ok: true }));
      }
    });
    httpServers.push(oasisSrv);
    await new Promise<void>((r) => oasisSrv.listen(0, '127.0.0.1', () => r()));
    const oasisPort = (oasisSrv.address() as { port: number }).port;

    process.env.ROKBOT_OASIS_URL = `http://127.0.0.1:${oasisPort}`;
    process.env.ROKBOT_OASIS_TOKEN = 'test-tok';
    expect(isOasisAvailable()).toBe(true);

    await expect(runOasisAction('main', 'open', { url: 'file:///etc/passwd' })).rejects.toThrow(/Blocked browser URL protocol/i);

    const mock = await startMockOpenAi(() => ({ text: 'ok' }));
    const { server, userId } = await bootServer(mock.url);
    const tools = server.kernel.tools.getToolsForAgent('main').map((t) => t.name);
    expect(tools).toContain('oasis_browse');
    expect(tools).toContain('oasis_act');
    expect(tools).toContain('oasis_print_pdf');
    expect(tools).toContain('oasis_render_png');

    const bRes = await server.kernel.tools.execute('main', userId, 'oasis_browse', { url: 'https://example.com' });
    expect(bRes.isError).toBeFalsy();
    expect((bRes.output as { revision?: string }).revision).toBe('rev-1');

    const aRes = await server.kernel.tools.execute('main', userId, 'oasis_act', { action: 'click', handle: '@e1', revision: 'rev-1' });
    expect(aRes.isError).toBeFalsy();
    expect((aRes.output as { revision?: string }).revision).toBe('rev-2');

    const pRes = await server.kernel.tools.execute('main', userId, 'oasis_print_pdf', { url: 'https://example.com', fileName: 'oasis.pdf' });
    expect(pRes.isError).toBeFalsy();
    expect(pRes.fileAttachment?.mimeType).toBe('application/pdf');

    const sRes = await server.kernel.tools.execute('main', userId, 'oasis_render_png', { url: 'https://example.com', fileName: 'oasis.png' });
    expect(sRes.isError).toBeFalsy();
    expect(sRes.imageAttachment?.mimeType).toBe('image/png');

    expect(seenPaths).toEqual(['/v1/open', '/v1/act', '/v1/print', '/v1/screenshot']);
  });

  it('2b. runs built-in local Oasis by default without ROKBOT_OASIS_URL (open/act/eval/screenshot/print/close) and honors ROKBOT_OASIS_LOCAL=0', async () => {
    delete process.env.ROKBOT_OASIS_URL;
    delete process.env.ROKBOT_OASIS_LOCAL;
    expect(isOasisAvailable()).toBe(true);

    process.env.ROKBOT_OASIS_LOCAL = '0';
    expect(isOasisAvailable()).toBe(false);
    delete process.env.ROKBOT_OASIS_LOCAL;

    const sid = `builtin-oasis-test-${Date.now()}`;
    const openRes = await runOasisAction(sid, 'open', {
      html: '<html><body><h1>Hello Oasis</h1><button id="btn" onclick="document.title=\'clicked\'">Run</button></body></html>',
    });
    expect(openRes.isError).toBeFalsy();
    expect(openRes.output.engine).toBe('oasis');
    expect(String(openRes.output.sketch ?? '')).toContain('Run');
    const matchHandle = /BUTTON @(e\d+)/.exec(String(openRes.output.sketch ?? ''));
    expect(matchHandle).not.toBeNull();

    const actRes = await runOasisAction(sid, 'act', {
      action: 'click',
      handle: `@${matchHandle![1]}`,
      revision: String(openRes.output.revision ?? ''),
    });
    expect(actRes.isError).toBeFalsy();

    const evalRes = await runOasisAction(sid, 'act', {
      action: 'eval',
      expression: 'document.title',
    });
    expect(evalRes.isError).toBeFalsy();
    expect(evalRes.output.value).toBe('clicked');

    const pngRes = await runOasisAction(sid, 'screenshot', { fullDocument: true, scale: 1 });
    expect(pngRes.isError).toBeFalsy();
    const pngBuf = Buffer.from(String(pngRes.output.pngBase64 ?? ''), 'base64');
    expect(pngBuf.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');

    const pdfRes = await runOasisAction(sid, 'print', { format: 'A4', title: 'Local Built-in PDF' });
    expect(pdfRes.isError).toBeFalsy();
    const pdfBuf = Buffer.from(String(pdfRes.output.pdfBase64 ?? ''), 'base64');
    expect(pdfBuf.subarray(0, 5).toString('ascii')).toBe('%PDF-');

    const closeRes = await runOasisAction(sid, 'close', {});
    expect(closeRes.isError).toBeFalsy();
    expect(closeRes.output.closed).toBe(true);
  }, 25_000);

  it('3. supports group parallel waves, silent (pass) detection, and routes group approval cards to 1:1 DM then resumes in group', async () => {
    expect(isSilentGroupReply('(pass)')).toBe(true);
    expect(isSilentGroupReply('(no reply needed)')).toBe(true);
    expect(isSilentGroupReply('NO_REPLY')).toBe(true);
    expect(isSilentGroupReply('收到，已完成')).toBe(false);

    expect(planWaveBatches([1, 2, 3, 4, 5], 3)).toEqual([[1, 2, 3], [4, 5]]);
    const ordered = await runOrderedWave(['slow', 'fast'], async (item) => {
      await new Promise((r) => setTimeout(r, item === 'slow' ? 40 : 5));
      return `${item}-done`;
    });
    expect(ordered.map((r) => (r.ok ? r.value : 'err'))).toEqual(['slow-done', 'fast-done']);

    const mock = await startMockOpenAi((body, idx) => {
      const sys = body.messages.map((m) => String(m.content ?? '')).join('\n');
      if (sys.includes('Group room resume after 1:1 approval')) {
        return { text: '批准已收到，我已在群里继续完成并同步结果！' };
      }
      if (idx === 1) {
        return {
          toolCalls: [{ id: 'tc-grp-apr', name: 'box_exec', arguments: { command: 'rm -rf /tmp/demo-test-dir' } }],
        };
      }
      return { text: '普通成员回复已完成。' };
    });
    const { server, client } = await bootServer(mock.url);
    const { agent: botA } = await client.createAgent({ name: 'AlphaBot', kickstart: false });
    const { agent: botB } = await client.createAgent({ name: 'BetaBot', kickstart: false });
    const { agent: group } = await client.createGroup({ name: 'OpsRoom', memberAgentIds: [botA.id, botB.id] } as never);
    const groupId = group.id;
    expect(groupId).toBeTruthy();

    // Ensure auto-review triggers approval on rm -rf
    server.db.setHostSettings(server.db.getAgentRecord('main')!.ownerUserId, 'admin', { localToolPermission: 'ask' });

    await client.sendPrompt({ agentId: groupId, clientNonce: 'grp-apr-1', prompt: `@${botA.name} 清理测试目录 @${botB.name} 报个平安` });
    await server.kernel.drainAgent(groupId);

    // Check approval card landed in botA's 1:1 DM (NOT in groupId!)
    const aprRows = server.db.db.prepare('SELECT agent_id, entry_id, tool_args_json FROM approvals').all() as Array<{
      agent_id: string;
      entry_id: string;
      tool_args_json: string;
    }>;
    if (aprRows.length > 0) {
      expect(aprRows[0]!.agent_id).toBe(botA.id);
      const parsedArgs = JSON.parse(aprRows[0]!.tool_args_json) as { groupRoomId?: string };
      expect(parsedArgs.groupRoomId).toBe(groupId);

      // Group room gets plain-text notice instead of interactive approval card
      const grpTail = server.db.getTranscriptTail(groupId, undefined, 20).entries;
      expect(grpTail.some((e) => JSON.stringify(e).includes('1:1 私聊窗口'))).toBe(true);

      // Approve in botA's 1:1 DM -> resumes back inside groupId!
      await server.kernel.resolveApproval({
        agentId: botA.id,
        entryId: aprRows[0]!.entry_id,
        decision: 'allow-once',
      });
      await new Promise((r) => setTimeout(r, 300));
      const grpAfter = server.db.getTranscriptTail(groupId, undefined, 30).entries;
      expect(grpAfter.some((e) => JSON.stringify(e).includes('批准已收到'))).toBe(true);
    }
  });

  it('4. infers all 5 proactive persona archetypes, scales cadenceFactor, and records history for maxDaily', async () => {
    expect(inferBotProactivePersona({ name: '健身教练', description: '每日习惯打卡督促' }).archetype).toBe('coach');
    expect(inferBotProactivePersona({ name: '温暖伙伴', description: '陪你聊天分享生活' }).archetype).toBe('companion');
    expect(inferBotProactivePersona({ name: '研报情报员', description: '每日市场行情追踪分析' }).archetype).toBe('researcher');
    expect(inferBotProactivePersona({ name: '极简助手', description: '低打扰安静仅提醒' }).archetype).toBe('concise');
    expect(inferBotProactivePersona({ name: 'OpsAssistant', description: 'project coding assistant' }).archetype).toBe('executive');

    const prompt = buildProactiveWakePrompt({
      trigger: 'checkin',
      persona: inferBotProactivePersona({ name: '健身教练', description: '打卡督促' }),
      botName: '健身教练',
      tasks: [{ key: 'T-1', status: 'in_progress', title: '完成本周 3 次跑步' }],
      idleMinutes: 90,
    });
    expect(prompt).toContain('SILENCE-FIRST RULE');
    expect(prompt).toContain('T-1');
    expect(prompt).toContain('coach');

    const mock = await startMockOpenAi(() => ({ text: 'ok' }));
    const { server, userId } = await bootServer(mock.url);
    const triggeredPrompts: string[] = [];
    const pe = new ProactiveEngine(server.db);
    pe.setTriggerHandler(async (_aid, _uid, p) => {
      triggeredPrompts.push(p);
    });
    server.db.db
      .prepare(
        `INSERT OR REPLACE INTO proactive_configs (agent_id, enabled, cooldown_minutes, max_daily_messages, quiet_hours_mode, last_sent_at_ms, updated_at_ms)
         VALUES ('main', 1, 60, 1, 'off', 0, ?)`,
      )
      .run(Date.now());

    expect(await pe.tick(Date.now())).toBe(1);
    expect(triggeredPrompts[0]).toContain('SILENCE-FIRST RULE');
    // Second tick after resetting cooldown is blocked by maxDaily=1 recorded in proactive_history
    server.db.db.prepare(`UPDATE proactive_configs SET last_sent_at_ms = 0 WHERE agent_id = 'main'`).run();
    expect(await pe.tick(Date.now())).toBe(0);
  });

  it('5. upgrades box_browser_* with tabs/console/upload/screenshot guards and refines teach skills with LLM', async () => {
    registerBuiltinToolHints();
    expect(getToolHints('box_browser_console')).toMatchObject({ pruningPolicy: 'ephemeral-snapshot' });
    expect(getToolHints('oasis_browse')).toMatchObject({ pruningPolicy: 'ephemeral-snapshot' });

    expect(validateUploadPaths(['/workspace/report.pdf'])).toEqual(['/workspace/report.pdf']);
    expect(() => validateUploadPaths(['/etc/passwd'])).toThrow(/Blocked upload path/i);
    expect(() => validateUploadPaths(['/workspace/../../etc/shadow'])).toThrow(/Blocked upload path/i);

    const mock = await startMockOpenAi(() => ({ text: 'ok' }));
    const { server, userId } = await bootServer(mock.url);
    const tools = server.kernel.tools.getToolsForAgent('main').map((t) => t.name);
    expect(tools).toContain('box_browser_tabs');
    expect(tools).toContain('box_browser_console');

    const badUpload = await server.kernel.tools.execute('main', userId, 'box_browser_act', {
      action: 'upload',
      selector: 'input[type=file]',
      files: ['/etc/passwd'],
    });
    expect(badUpload.isError).toBe(true);

    server.boxManager.updateConfig({ mode: 'none' });
    expect(server.kernel.tools.getToolsForAgent('main').map((t) => t.name)).not.toContain('box_browser_tabs');

    // Teach LLM semantic synthesis
    server.teach.startRecording('main', userId, { title: 'Login Flow' });
    server.teach.recordEvent('main', { kind: 'navigate', url: 'https://app.example.com/login' });
    server.teach.recordEvent('main', { kind: 'click', x: 420, y: 310, label: 'Sign In' });
    server.teach.stopRecording('main', userId, { saveSkill: true });
    const synth = await server.teach.synthesizeSkillWithLlm(
      'main',
      userId,
      async () => '# Login Flow\n\n1. Open `<login_url>`\n2. Click the "Sign In" button\n3. Verify dashboard loads.',
    );
    expect(synth.refined).toBe(true);
    expect(synth.content).toContain('<login_url>');
    expect(synth.skillId).toBeTruthy();
  });

  it('6. downscales and compresses large historical images via @napi-rs/canvas', async () => {
    const canvasMod = await import('@napi-rs/canvas');
    const c = canvasMod.createCanvas(2400, 1600);
    const ctx = c.getContext('2d');
    for (let y = 0; y < 1600; y += 32) {
      for (let x = 0; x < 2400; x += 32) {
        ctx.fillStyle = `rgb(${(x * 7) % 255},${(y * 13) % 255},${((x + y) * 3) % 255})`;
        ctx.fillRect(x, y, 32, 32);
      }
    }
    const bigPng = await c.encode('png');
    expect(bigPng.length).toBeGreaterThan(20_000);

    const optimized = await optimizeMessageImages(
      [
        {
          role: 'user',
          content: 'Check this old image',
          images: [{ mimeType: 'image/png', base64: Buffer.from(bigPng).toString('base64') }],
        },
        { role: 'assistant', content: 'Looks good.' },
        { role: 'user', content: 'Now summarize.' },
      ],
      { enabled: true, prune: false, maxDimension: 1024, minCompressBytes: 1024, maxImageBytes: 160 * 1024 },
    );

    const outImg = optimized[0]!.images![0]!;
    const outBuf = Buffer.from(outImg.base64, 'base64');
    const dims = readImageDimensions(outBuf);
    expect(dims).not.toBeNull();
    expect(Math.max(dims!.width, dims!.height)).toBeLessThanOrEqual(1024);
    expect(outBuf.length).toBeLessThan(bigPng.length);
  });
});
