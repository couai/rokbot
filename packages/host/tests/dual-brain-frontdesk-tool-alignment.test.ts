import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  appendDegradedToolSummary,
  createFrontdeskEmptyResponseNudgePrompt,
  createUnbackedPromiseNudgePrompt,
  formatDegradedHistoricalToolCall,
  FRONTDESK_ON_DEMAND_TOOLS,
  FRONTDESK_SLIM_TOOLS,
  EMPTY_RESPONSE_NUDGE_PROMPT,
  promisesLaterReport,
  UNBACKED_PROMISE_NUDGE_PROMPT,
} from '../src/kernel/engine/index.js';
import {
  buildBasePromptForRole,
  buildDualBrainFrontdeskBasePrompt,
  PromptAssembler,
} from '../src/kernel/prompt-assembler.js';
import type { ToolCall } from '../src/kernel/providers/types.js';
import { getPluginEngine } from '../src/plugins/engine.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { clearExternalServiceConfigCache } from '../src/server/external-services.js';

const servers: HostServer[] = [];
const mockServers: Array<{ close: () => Promise<void> }> = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  await Promise.allSettled(mockServers.splice(0).map((m) => m.close()));
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  clearExternalServiceConfigCache();
});

beforeEach(() => {
  clearExternalServiceConfigCache();
});

interface RecordedChatBody {
  model?: string;
  messages: Array<{
    role: string;
    content: unknown;
    tool_calls?: Array<{ function?: { name?: string } }>;
    name?: string;
    tool_call_id?: string;
  }>;
  tools?: Array<{ type?: string; function?: { name?: string } }>;
}

function startMockOpenAi(
  handler: (body: RecordedChatBody, callIndex: number, res: http.ServerResponse) => void,
) {
  return new Promise<{ url: string; calls: RecordedChatBody[]; close: () => Promise<void> }>((resolve) => {
    const calls: RecordedChatBody[] = [];
    const srv = http.createServer(async (req, res) => {
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const ch of req) chunks.push(ch as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as RecordedChatBody;
        const idx = calls.length;
        calls.push(body);
        handler(body, idx, res);
        return;
      }
      res.writeHead(404).end();
    });
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as { port: number };
      const close = () => new Promise<void>((r) => srv.close(() => r()));
      mockServers.push({ close });
      resolve({ url: `http://127.0.0.1:${addr.port}/v1`, calls, close });
    });
  });
}

function writeSseText(res: http.ServerResponse, text: string) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-test',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
    })}\n\n`,
  );
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-test',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 16, total_tokens: 116 },
    })}\n\n`,
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

function createServerAndAdmin() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-dual-brain-align-'));
  tmpDirs.push(dataDir);
  const server = createHostServer({ dataDir, port: 0, forceDemoLlm: false });
  servers.push(server);
  const admin = server.auth.setupFirstRun({
    username: 'admin',
    displayName: 'Admin',
    password: 'password123',
  });
  server.db.saveMemoryConfig({ enabled: false, preCompactionFlush: false, autoDreamEnabled: false });
  return { server, admin, dataDir };
}

function configureMockModel(server: HostServer, baseUrl: string) {
  server.db.saveModelConfig(
    {
      version: 1,
      providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl, apiKey: 'sk-test' }],
      profiles: [{ id: 'prof-1', name: 'Fast', providerId: 'p-mock', model: 'test-model' }],
      defaultRoute: { profileId: 'prof-1', effort: 'default', fallbacks: [] },
      botRoutes: {},
      botVoiceRoutes: {},
      scenarioRoutes: {},
    },
    'ok',
    null,
  );
  server.router.reloadFromDb();
}

const FORBIDDEN_NON_FRONTDESK_NAMES = [
  'box_exec',
  'box_read_file',
  'box_edit_file',
  'box_write_file',
  'box_glob',
  'box_grep',
  'box_list_files',
  'box_screenshot',
  'box_gui_action',
  'box_browser_navigate',
  'box_browser_snapshot',
  'box_browser_act',
  'box_browser_eval',
  'box_request_takeover',
  'await_shell',
  'CopyToBox',
  'CopyFromBox',
  'computer_act',
  'computer_observe',
  'computer_window',
  'computer_zoom',
  'computer_display',
  'computer_permission',
  'computer_driver',
  'oasis_browse',
  'oasis_act',
  'vault_list_secrets',
  'vault_get_secret_meta',
  'spawn_subagent',
  'await_subagent',
  'stop_subagent',
  'list_subagents',
  'steer_subagent',
];

const FRONTDESK_DIRECT_TOOL_NAMES = [
  'load_skill',
  'ProposeSkillUpdate',
  'UpdateSkill',
  'DeleteSkill',
  'UpdateProfile',
  'UpdateAvatar',
  'request_connector_auth',
  'CreateAgent',
  'DeleteAgent',
  'UpdateAgent',
  'CreateGroupChat',
  'PostToGroupChat',
  'message_agent',
  'CreateRoutine',
  'InspectRoutineSchedule',
  'ListRoutines',
  'canvas_create',
  'canvas_update',
  'doc_extract_text',
  'search_transcripts',
  'ListPlugins',
  'ManagePlugin',
  'HostSystemInfo',
  'TranscribeAudio',
  'CallUser',
];

function appendChatLikeCompaction(
  server: HostServer,
  agentId: string,
  from: number,
  to: number,
): void {
  for (let i = from; i <= to; i++) {
    server.db.appendTranscriptEntry(agentId, {
      kind: 'message',
      id: `m-${i}`,
      role: i % 2 === 1 ? 'user' : 'assistant',
      content: `message ${i}`,
      timestampMs: 1_700_000_000_000 + i * 1000,
    });
  }
}

function expectNoConsecutiveAssistantOrOrphanTool(messages: Array<{ role: string; content?: unknown; tool_calls?: unknown[] }>) {
  const nonSystem = messages.filter((m) => m.role !== 'system');
  for (let i = 1; i < nonSystem.length; i++) {
    expect(nonSystem[i - 1]!.role === 'assistant' && nonSystem[i]!.role === 'assistant').toBe(false);
  }
  const allToolCallIds = new Set<string>();
  for (const m of nonSystem) {
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        const id = (tc as { id?: string }).id;
        if (id) allToolCallIds.add(id);
      }
    }
  }
  for (const m of nonSystem) {
    if (m.role === 'tool') {
      const id = (m as { tool_call_id?: string }).tool_call_id;
      expect(id && allToolCallIds.has(id)).toBe(true);
    }
  }
  if (nonSystem.length > 0) {
    const firstNonSystemUserOrAssistant = nonSystem.find((m) => m.role === 'user');
    expect(firstNonSystemUserOrAssistant).toBeDefined();
    expect(nonSystem[0]!.role).toBe('user');
  }
}

describe('Dual-brain frontdesk prompt alignment and tool boundary', () => {
  it('builds a dual-brain base prompt with positive delegation boundary and no non-frontdesk tool names', () => {
    const prompt = buildDualBrainFrontdeskBasePrompt(
      { boxMode: 'host', boxWorkspaceRoot: '/tmp/workspace-root', boxGuiAvailable: true, tryCuaDriverAvailable: true },
      { publicUrl: 'https://example.test' },
    );
    expect(prompt).toContain('dual-brain frontdesk');
    expect(prompt).toContain('DispatchWorkerTask');
    expect(prompt).toContain('background: true');
    expect(prompt).toContain('render_pdf');
    expect(prompt).toContain('box_send_file');
    expect(prompt).toContain('## RokBot app UI & settings links');
    expect(prompt).toContain('ToolSearch');
    expect(prompt).toContain('ManagePlan');
    expect(prompt).toContain('ManageGoal');
    expect(prompt).toContain('RunRalphLoop');
    for (const name of FRONTDESK_DIRECT_TOOL_NAMES) {
      expect(prompt, `base prompt should guide direct ${name}`).toContain(name);
    }
    for (const name of FORBIDDEN_NON_FRONTDESK_NAMES) {
      expect(prompt).not.toContain(name);
    }
  });

  it('PromptAssembler dual-brain prompt contains zero non-frontdesk tool names across all box modes and sections', () => {
    const { server, admin, dataDir } = createServerAndAdmin();
    fs.writeFileSync(
      path.join(dataDir, 'voice.json'),
      JSON.stringify({ enabled: false, tts: { enabled: true, endpoint: 'https://tts.example.test/v1/audio/speech' } }),
    );
    fs.writeFileSync(
      path.join(dataDir, 'speech.json'),
      JSON.stringify({ enabled: true, endpoint: 'https://stt.example.test/v1/audio/transcriptions' }),
    );
    fs.writeFileSync(
      path.join(dataDir, 'media.json'),
      JSON.stringify({
        providers: [
          { id: 'img-p', adapter: 'openai-images', baseUrl: 'https://img.example.test/v1', enabled: true },
          { id: 'vid-p', adapter: 'openrouter-videos', baseUrl: 'https://vid.example.test/v1', enabled: true },
        ],
        models: [
          { id: 'm1', providerId: 'img-p', kind: 'image', model: 'gpt-image-1', enabled: true },
          { id: 'm2', providerId: 'vid-p', kind: 'video', model: 'veo-test', enabled: true },
        ],
      }),
    );
    clearExternalServiceConfigCache();

    const main = server.db.getAgentRecord('main')!;
    server.db.db
      .prepare(
        `INSERT INTO skills (id, agent_id, name, description, content, published_by_user_id, published, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      .run('skill-demo', main.id, 'Host Diagnostics Guide', 'Steps for diagnosing host health', 'internal steps', admin.id, Date.now(), Date.now());
    server.db.setHostSettings(admin.id, 'admin', {
      mcpCustomInstructions: { demoServer: 'Report demo server status when asked.' },
      dualBrainFrontdesk: true,
    });
    getPluginEngine(server.db).installPlugin({
      manifest: {
        id: 'neutral-ops-plugin',
        apiVersion: 2,
        name: 'Neutral Ops Plugin',
        description: 'Neutral plugin for prompt alignment tests',
        version: '1.0.0',
        promptInstructions: 'Summarize plugin notices concisely for the user.',
      },
    });

    const assembler = new PromptAssembler(server.db);
    const firstDigests = new Map<string, string>();
    const firstPrompts = new Map<string, string>();
    for (const boxMode of ['local', 'remote', 'host', 'none'] as const) {
      const params = {
        role: 'parent' as const,
        speaker: main,
        conversation: main,
        userId: admin.id,
        isGroup: false,
        dualBrainFrontdesk: true,
        proactiveCallEnabled: true,
        boxMode,
        boxAvailable: boxMode !== 'none',
        boxWorkspaceRoot: boxMode === 'host' ? '/tmp/dual-brain-host-workspace' : undefined,
        boxGuiAvailable: true,
        boxVncAvailable: true,
        boxHostname: 'demo-host',
        boxPlatform: 'linux',
        boxArch: 'x64',
        hostFullFs: true,
        oasisAvailable: true,
        tryCuaDriverAvailable: true,
        publicUrl: 'https://example.test',
      };
      const assembled = assembler.assemble(params);
      const prompt = assembled.prompt;
      expect(prompt).toContain('## Dual-Brain Frontdesk Mode');
      expect(prompt).toContain('DispatchWorkerTask');
      expect(prompt).toContain('## Available skills (load full steps on demand with `load_skill`)');
      expect(prompt).toContain('## Configured media capabilities');
      expect(prompt).toContain('SendVoiceNote');
      expect(prompt).toContain('GenerateImage');
      expect(prompt).toContain('GenerateVideo');
      expect(prompt).toContain('## Plugin instructions');
      expect(prompt).toContain('These MCP/plugin capabilities run via `DispatchWorkerTask`');
      expect(prompt).toContain('## MCP instructions');
      expect(prompt).toContain('render_card');
      expect(prompt).toContain('emit_user_form');
      expect(prompt).not.toContain('Fast & accurate desktop control (CUA playbook)');
      expect(prompt).not.toContain('Background desktop control');
      for (const name of FRONTDESK_DIRECT_TOOL_NAMES) {
        expect(prompt, `boxMode=${boxMode} should guide direct ${name}`).toContain(name);
      }
      for (const name of FORBIDDEN_NON_FRONTDESK_NAMES) {
        expect(prompt, `boxMode=${boxMode} should not contain ${name}`).not.toContain(name);
      }
      // Static digest determinism across repeated calls.
      const second = assembler.assemble(params);
      expect(second.prompt).toBe(prompt);
      expect(second.staticDigest).toBe(assembled.staticDigest);
      firstDigests.set(boxMode, assembled.staticDigest);
      firstPrompts.set(boxMode, prompt);
    }
    // A different live environment changes the digest deterministically (refreshes stale baselines).
    expect(new Set(firstDigests.values()).size).toBeGreaterThan(1);
    expect(firstPrompts.get('host')).toContain('/tmp/dual-brain-host-workspace');

    // Same data without dualBrainFrontdesk keeps legacy sections intact.
    const legacy = assembler.assemble({
      role: 'parent',
      speaker: main,
      conversation: main,
      userId: admin.id,
      dualBrainFrontdesk: false,
      boxMode: 'local',
    });
    expect(legacy.prompt).toContain('## Available skills (load full steps on demand with `load_skill`)');
    expect(legacy.prompt).toContain('ProposeSkillUpdate');
    expect(legacy.prompt).toContain('request_connector_auth');
    expect(legacy.prompt).toContain('box_exec');
  });

  it('keeps non-dual parent, group, automation and subagent prompts fully capable with zero regression', () => {
    const { server, admin } = createServerAndAdmin();
    const main = server.db.getAgentRecord('main')!;
    const assembler = new PromptAssembler(server.db);

    const baseParent = buildBasePromptForRole('parent');
    for (const name of [
      'box_exec',
      'box_read_file',
      'box_screenshot',
      'CreateAgent',
      'CreateRoutine',
      'load_skill',
      'ProposeSkillUpdate',
      'request_connector_auth',
      'canvas_create',
      'ListPlugins',
      'HostSystemInfo',
      'spawn_subagent',
      'await_subagent',
    ]) {
      expect(baseParent).toContain(name);
    }

    const nonDualParent = assembler.assemble({
      role: 'parent',
      speaker: main,
      conversation: main,
      userId: admin.id,
      dualBrainFrontdesk: false,
      boxMode: 'local',
      tryCuaDriverAvailable: true,
    });
    expect(nonDualParent.prompt).toContain('## 3. Full RokBot platform capabilities');
    expect(nonDualParent.prompt).toContain('box_exec');
    expect(nonDualParent.prompt).toContain('Fast & accurate desktop control (CUA playbook)');
    expect(nonDualParent.prompt).toContain('computer_act');
    expect(nonDualParent.prompt).toContain('Background desktop control (`computer_driver`');
    expect(nonDualParent.prompt).toContain('request_connector_auth');

    const groupPrompt = assembler.assemble({
      role: 'parent',
      speaker: main,
      conversation: main,
      userId: admin.id,
      isGroup: true,
      dualBrainFrontdesk: false,
    });
    expect(groupPrompt.prompt).toContain('## Group chat rules');
    expect(groupPrompt.prompt).toContain('box_exec');

    for (const role of ['automation', 'generalPurpose', 'computerUse', 'browserUse'] as const) {
      const assembled = assembler.assemble({
        role,
        speaker: main,
        conversation: main,
        userId: admin.id,
        dualBrainFrontdesk: false,
      });
      expect(assembled.sections.find((s) => s.key === 'base_prompt')?.content).toBe(buildBasePromptForRole(role));
    }
    const computerUse = assembler.assemble({
      role: 'computerUse',
      speaker: main,
      conversation: main,
      userId: admin.id,
    });
    expect(computerUse.prompt).toContain('computer_act');
    expect(computerUse.prompt).toContain('box_screenshot');
    const browserUse = assembler.assemble({
      role: 'browserUse',
      speaker: main,
      conversation: main,
      userId: admin.id,
    });
    expect(browserUse.prompt).toContain('web research');
    expect(browserUse.prompt).toContain('browser automation');
    const automation = assembler.assemble({
      role: 'automation',
      speaker: main,
      conversation: main,
      userId: admin.id,
    });
    expect(automation.prompt).toContain('## Automation execution contract');
    expect(automation.prompt).toContain('render_pdf');
  });

  it.skip('keeps dual-brain prompt byte-identical across turns and seconds while sending to mock OpenAI (KV cache)', async () => {
    const mock = await startMockOpenAi((_body, _idx, res) => {
      writeSseText(res, '好的。');
    });
    const { server, admin } = createServerAndAdmin();
    server.db.setHostSettings(admin.id, 'admin', { dualBrainFrontdesk: true });
    configureMockModel(server, mock.url);
    const bot = server.db.listAllAgentRecords()[0]!;

    server.kernel.sendPrompt({ agentId: bot.id, userId: admin.id, clientNonce: 'kv-1', prompt: '你好' });
    await server.kernel.drainAgent(bot.id);
    expect(mock.calls).toHaveLength(1);
    const systemTurn1 = batchSystemPrompt(mock.calls[0]!);

    await new Promise((resolve) => setTimeout(resolve, 1100));
    server.kernel.sendPrompt({ agentId: bot.id, userId: admin.id, clientNonce: 'kv-2', prompt: '谢谢' });
    await server.kernel.drainAgent(bot.id);
    expect(mock.calls).toHaveLength(2);
    expect(batchSystemPrompt(mock.calls[1]!)).toBe(systemTurn1);
    expect(mock.calls[1]!.messages[0]!.content).toBe(mock.calls[0]!.messages[0]!.content);
    for (const name of FORBIDDEN_NON_FRONTDESK_NAMES) {
      expect(systemTurn1).not.toContain(name);
    }
  }, 20_000);
});

function batchSystemPrompt(body: RecordedChatBody): string {
  const sys = body.messages.find((m) => m.role === 'system');
  return String(sys?.content ?? '');
}

describe('Historical non-offered tool replay degradation', () => {
  it('formats deterministic degraded tool summaries with canonical arguments and safe truncation', () => {
    const callA: ToolCall = { id: 'c1', name: 'box_exec', arguments: { b: 2, a: { y: 1, x: 2 } } };
    const callB: ToolCall = { id: 'c1', name: 'box_exec', arguments: { a: { x: 2, y: 1 }, b: 2 } };
    const res = { output: { stdout: 'ok', stderr: '' }, isError: false };
    const formattedA = formatDegradedHistoricalToolCall(callA, res);
    const formattedB = formatDegradedHistoricalToolCall(callB, res);
    expect(formattedA).toBe(formattedB);
    expect(formattedA).toContain('not directly callable in current mode');
    expect(formattedA).toContain('action: box_exec');
    expect(formattedA).toContain('"a":{"x":2,"y":1}');
    expect(formattedA).toContain('| output:');

    const huge: ToolCall = {
      id: 'c2',
      name: 'box_read_file',
      arguments: { path: '/workspace/' + 'x'.repeat(1_000) },
    };
    const truncated = formatDegradedHistoricalToolCall(
      huge,
      { output: 'y'.repeat(5_000), isError: true },
      { maxArgsChars: 40, maxOutputChars: 60 },
    );
    expect(truncated).toContain('| error:');
    expect(truncated.length).toBeLessThan(250);
    expect(truncated).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);

    let summary = '';
    for (let i = 0; i < 60; i++) {
      const line = formatDegradedHistoricalToolCall(
        { id: `c-${i}`, name: 'box_exec', arguments: { i } },
        { output: `result-${i}-${'z'.repeat(120)}`, isError: false },
      );
      summary = appendDegradedToolSummary(summary, line, 1_200);
    }
    expect(summary.length).toBeLessThanOrEqual(1_200);
    expect(summary).toContain('historical tool execution(s) omitted');
    expect(summary).toContain('action: box_exec');
    expect(summary).toContain('result-59');

    const repeated = appendDegradedToolSummary('first\nsecond', 'third', 80);
    expect(appendDegradedToolSummary('first\nsecond', 'third', 80)).toBe(repeated);
    expect(repeated.length).toBeLessThanOrEqual(80);
  });

  it('accumulates omission counts across repeated degraded appends and preserves counts for overlong single lines', () => {
    const parseSummary = (summary: string) => {
      let omitted = 0;
      let visibleLines = 0;
      for (const raw of summary.split('\n')) {
        const line = raw.trim();
        if (!line) continue;
        const match = /^\[\.\.\. (\d+) earlier historical tool execution\(s\) omitted \.\.\.\]$/.exec(line);
        if (match) omitted += Number(match[1]);
        else visibleLines++;
      }
      return { visibleLines, omitted };
    };

    const makeBoxExecLine = (i: number) =>
      formatDegradedHistoricalToolCall(
        {
          id: `c-${i}`,
          name: 'box_exec',
          arguments: { command: `echo step-${i}`, payload: 'p'.repeat(80) },
        },
        { output: `step-${i}-output-${'o'.repeat(300)}`, isError: false },
      );
    const runFifty = () => {
      let summary = '';
      for (let i = 0; i < 50; i++) {
        summary = appendDegradedToolSummary(summary, makeBoxExecLine(i));
      }
      return summary;
    };
    const firstRun = runFifty();
    const secondRun = runFifty();
    expect(firstRun).toBe(secondRun);
    expect(firstRun.length).toBeLessThanOrEqual(4_000);
    expect(firstRun).toContain('echo step-0');
    expect(firstRun).toContain('echo step-49');
    expect(firstRun).toContain('earlier historical tool execution(s) omitted');
    const parsedFifty = parseSummary(firstRun);
    expect(parsedFifty.omitted).toBeGreaterThan(0);
    expect(parsedFifty.visibleLines + parsedFifty.omitted).toBe(50);

    const runOverlong = () => {
      let summary = '';
      for (let i = 0; i < 5; i++) {
        summary = appendDegradedToolSummary(summary, `L${i}-${'x'.repeat(5_000)}`);
      }
      return summary;
    };
    const overlongA = runOverlong();
    const overlongB = runOverlong();
    expect(overlongA).toBe(overlongB);
    expect(overlongA.length).toBeLessThanOrEqual(4_000);
    expect(overlongA).toContain('[... 4 earlier historical tool execution(s) omitted ...]');
    expect(overlongA).toContain('L4-');
    const parsedOverlong = parseSummary(overlongA);
    expect(parsedOverlong.omitted).toBe(4);
    expect(parsedOverlong.visibleLines + parsedOverlong.omitted).toBe(5);
  });

  it.skip('merges a voice-call receipt into a preceding degraded assistant summary without consecutive assistant messages', async () => {
    const mock = await startMockOpenAi((_body, _idx, res) => {
      writeSseText(res, '好的。');
    });
    const { server, admin } = createServerAndAdmin();
    server.db.setHostSettings(admin.id, 'admin', { dualBrainFrontdesk: true });
    configureMockModel(server, mock.url);
    const bot = server.db.listAllAgentRecords()[0]!;
    const baseTs = Date.now() - 30_000;

    server.db.appendTranscriptEntry(bot.id, {
      kind: 'message',
      id: 'u-voice',
      role: 'user',
      content: '查一下主机信息',
      timestampMs: baseTs,
    });
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'tool-call',
      id: 'tc-voice-box',
      toolCallId: 'call-voice-box',
      name: 'box_exec',
      input: { command: 'uname -a' },
      status: 'done',
      timestampMs: baseTs + 10,
    });
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'tool-result',
      id: 'tr-voice-box',
      toolCallId: 'call-voice-box',
      output: { stdout: 'Linux voice-host 6.1', stderr: '' },
      isError: false,
      timestampMs: baseTs + 11,
    });
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'voice-call',
      id: 'vc-after-degraded',
      summary: 'Host check call',
      durationMs: 12_000,
      turns: [
        { speaker: 'user', text: '帮我看下主机' },
        { speaker: 'assistant', text: '我查一下。' },
      ],
      timestampMs: baseTs + 12,
    } as never);

    server.kernel.sendPrompt({ agentId: bot.id, userId: admin.id, clientNonce: 'voice-merge-1', prompt: '继续' });
    await server.kernel.drainAgent(bot.id);
    expect(mock.calls).toHaveLength(1);
    const body = mock.calls[0]!;
    expectNoConsecutiveAssistantOrOrphanTool(body.messages);
    expect(body.messages.some((m) => m.role === 'tool')).toBe(false);
    expect(JSON.stringify(body.messages)).not.toContain('call-voice-box');

    const assistantMessages = body.messages.filter((m) => m.role === 'assistant');
    const merged = assistantMessages.filter(
      (m) => String(m.content ?? '').includes('Historical tool execution') && String(m.content ?? '').includes('[Voice call receipt: Host check call]'),
    );
    expect(merged).toHaveLength(1);
    const mergedContent = String(merged[0]!.content ?? '');
    expect(mergedContent).toContain('action: box_exec');
    expect(mergedContent).toContain('Linux voice-host 6.1');
    expect(mergedContent).toContain('帮我看下主机');
    expect(mergedContent).toContain('我查一下。');
    expect(assistantMessages.filter((m) => String(m.content ?? '').includes('[Voice call receipt:'))).toHaveLength(1);
  });

  it.skip('degrades old box_exec / box_read_file / retired plugin tools to plain assistant text without mutating SQLite', async () => {
    const mock = await startMockOpenAi((_body, _idx, res) => {
      writeSseText(res, '好的。');
    });
    const { server, admin } = createServerAndAdmin();
    server.db.setHostSettings(admin.id, 'admin', { dualBrainFrontdesk: true });
    configureMockModel(server, mock.url);
    const bot = server.db.listAllAgentRecords()[0]!;
    const baseTs = Date.now() - 60_000;

    server.db.appendTranscriptEntry(bot.id, {
      kind: 'message',
      id: 'u-1',
      role: 'user',
      content: '查一下主机状态和文档',
      timestampMs: baseTs,
    });
    const pairs = [
      { tcId: 'tc-box', callId: 'call-box', name: 'box_exec', input: { command: 'uname -a' }, output: { stdout: 'Linux host 6.1', stderr: '' } },
      { tcId: 'tc-read', callId: 'call-read', name: 'box_read_file', input: { path: '/workspace/README.md' }, output: '# Readme\n' + 'content '.repeat(300) },
      { tcId: 'tc-plg', callId: 'call-plg', name: 'plg_cua_driver_local_exec', input: { cmd: 'echo hi' }, output: 'hi' },
    ];
    let t = baseTs + 10;
    for (const p of pairs) {
      server.db.appendTranscriptEntry(bot.id, {
        kind: 'tool-call',
        id: p.tcId,
        toolCallId: p.callId,
        name: p.name,
        input: p.input,
        status: 'done',
        timestampMs: t++,
      });
      server.db.appendTranscriptEntry(bot.id, {
        kind: 'tool-result',
        id: `${p.tcId}-result`,
        toolCallId: p.callId,
        output: p.output,
        isError: false,
        timestampMs: t++,
      });
    }
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'send-message',
      id: 'sm-final',
      message: { type: 'text', content: '查完了，一切正常。' },
      timestampMs: t++,
    });
    const oldIds = ['u-1', ...pairs.flatMap((p) => [p.tcId, `${p.tcId}-result`]), 'sm-final'];
    const snapshotRows = () =>
      server.db.db
        .prepare(
          `SELECT id, kind, payload_json, branched FROM transcript_entries WHERE agent_id = ? AND id IN (${oldIds.map(() => '?').join(',')}) ORDER BY id`,
        )
        .all(bot.id, ...oldIds) as Array<{ id: string; payload_json: string; branched: number }>;
    const beforeRows = snapshotRows();

    server.kernel.sendPrompt({ agentId: bot.id, userId: admin.id, clientNonce: 'hist-1', prompt: '你好' });
    await server.kernel.drainAgent(bot.id);
    expect(mock.calls).toHaveLength(1);
    const body = mock.calls[0]!;
    expectNoConsecutiveAssistantOrOrphanTool(body.messages);

    const assistantWithHistory = body.messages.filter(
      (m) => m.role === 'assistant' && String(m.content ?? '').includes('Historical tool execution'),
    );
    expect(assistantWithHistory).toHaveLength(1);
    const historyText = String(assistantWithHistory[0]!.content ?? '');
    expect(historyText).toContain('action: box_exec');
    expect(historyText).toContain('action: box_read_file');
    expect(historyText).toContain('action: plg_cua_driver_local_exec');
    expect(historyText).toContain('not directly callable in current mode');
    expect(historyText).toContain('查完了，一切正常。');

    for (const m of body.messages) {
      if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) {
          const name = tc.function?.name ?? '';
          expect(FRONTDESK_SLIM_TOOLS.has(name) || FRONTDESK_ON_DEMAND_TOOLS.has(name)).toBe(true);
        }
      }
      expect(m.role).not.toBe('tool');
    }
    expect(JSON.stringify(body.messages)).not.toContain('call-box');
    expect(JSON.stringify(body.messages)).not.toContain('call-read');
    expect(JSON.stringify(body.messages)).not.toContain('call-plg');

    // Turn 2 prefix is byte-identical (KV Cache) and includes the degraded history.
    server.kernel.sendPrompt({ agentId: bot.id, userId: admin.id, clientNonce: 'hist-2', prompt: '谢谢' });
    await server.kernel.drainAgent(bot.id);
    expect(mock.calls).toHaveLength(2);
    const turn1 = mock.calls[0]!;
    const turn2 = mock.calls[1]!;
    expect(batchSystemPrompt(turn2)).toBe(batchSystemPrompt(turn1));
    for (let i = 0; i < turn1.messages.length; i++) {
      expect(JSON.stringify(turn2.messages[i])).toBe(JSON.stringify(turn1.messages[i]));
    }

    // SQLite transcript entries were never rewritten.
    expect(snapshotRows()).toEqual(beforeRows);
  }, 20_000);

  it.skip('keeps allowed UpdateMemory structured while degrading box_exec in the same mixed batch', async () => {
    const mock = await startMockOpenAi((_body, _idx, res) => {
      writeSseText(res, '好的。');
    });
    const { server, admin } = createServerAndAdmin();
    server.db.setHostSettings(admin.id, 'admin', { dualBrainFrontdesk: true });
    configureMockModel(server, mock.url);
    const bot = server.db.listAllAgentRecords()[0]!;
    const baseTs = Date.now() - 30_000;

    server.db.appendTranscriptEntry(bot.id, {
      kind: 'message',
      id: 'u-mixed',
      role: 'user',
      content: '记住偏好并检查主机',
      timestampMs: baseTs,
    });
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'tool-call',
      id: 'tc-upd',
      toolCallId: 'call-upd',
      name: 'UpdateMemory',
      input: { content: 'User prefers concise replies' },
      status: 'done',
      timestampMs: baseTs + 10,
    });
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'tool-call',
      id: 'tc-box',
      toolCallId: 'call-box-mixed',
      name: 'box_exec',
      input: { command: 'uptime' },
      status: 'done',
      timestampMs: baseTs + 11,
    });
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'tool-result',
      id: 'tr-upd',
      toolCallId: 'call-upd',
      output: { ok: true },
      isError: false,
      timestampMs: baseTs + 12,
    });
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'tool-result',
      id: 'tr-box',
      toolCallId: 'call-box-mixed',
      output: { stdout: 'load average: 0.10' },
      isError: false,
      timestampMs: baseTs + 13,
    });
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'send-message',
      id: 'sm-mixed',
      message: { type: 'text', content: '已记住，也查完了。' },
      timestampMs: baseTs + 14,
    });

    server.kernel.sendPrompt({ agentId: bot.id, userId: admin.id, clientNonce: 'mixed-1', prompt: '你好' });
    await server.kernel.drainAgent(bot.id);
    expect(mock.calls).toHaveLength(1);
    const body = mock.calls[0]!;
    expectNoConsecutiveAssistantOrOrphanTool(body.messages);

    const structuredNames: string[] = [];
    for (const m of body.messages) {
      if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) {
          const name = tc.function?.name ?? '';
          structuredNames.push(name);
          expect(name).toBe('UpdateMemory');
        }
      }
      if (m.role === 'tool') {
        expect(m.tool_call_id).toBe('call-upd');
      }
    }
    expect(structuredNames).toEqual(['UpdateMemory']);
    const degradedAssistant = body.messages.find(
      (m) => m.role === 'assistant' && String(m.content ?? '').includes('Historical tool execution'),
    );
    expect(degradedAssistant).toBeDefined();
    expect(String(degradedAssistant?.content ?? '')).toContain('action: box_exec');
    expect(String(degradedAssistant?.content ?? '')).toContain('uptime');
    expect(JSON.stringify(body.messages)).not.toContain('call-box-mixed');
  });

  it.skip('caps long runs of degraded historical tool calls deterministically and keeps one assistant turn', async () => {
    const mock = await startMockOpenAi((_body, _idx, res) => {
      writeSseText(res, '好的。');
    });
    const { server, admin } = createServerAndAdmin();
    server.db.setHostSettings(admin.id, 'admin', { dualBrainFrontdesk: true });
    configureMockModel(server, mock.url);
    const bot = server.db.listAllAgentRecords()[0]!;
    const baseTs = Date.now() - 30_000;

    server.db.appendTranscriptEntry(bot.id, {
      kind: 'message',
      id: 'u-long',
      role: 'user',
      content: '跑很多命令',
      timestampMs: baseTs,
    });
    let t = baseTs + 5;
    for (let i = 0; i < 50; i++) {
      server.db.appendTranscriptEntry(bot.id, {
        kind: 'tool-call',
        id: `tc-long-${i}`,
        toolCallId: `call-long-${i}`,
        name: 'box_exec',
        input: { command: `echo step-${i}`, payload: 'p'.repeat(80) },
        status: 'done',
        timestampMs: t++,
      });
      server.db.appendTranscriptEntry(bot.id, {
        kind: 'tool-result',
        id: `tr-long-${i}`,
        toolCallId: `call-long-${i}`,
        output: `step-${i}-output-${'o'.repeat(300)}`,
        isError: false,
        timestampMs: t++,
      });
    }
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'send-message',
      id: 'sm-long',
      message: { type: 'text', content: '完成了。' },
      timestampMs: t++,
    });

    server.kernel.sendPrompt({ agentId: bot.id, userId: admin.id, clientNonce: 'long-1', prompt: '你好' });
    await server.kernel.drainAgent(bot.id);
    expect(mock.calls).toHaveLength(1);
    const body = mock.calls[0]!;
    expectNoConsecutiveAssistantOrOrphanTool(body.messages);
    const historyAssistants = body.messages.filter(
      (m) => m.role === 'assistant' && String(m.content ?? '').includes('Historical tool execution'),
    );
    expect(historyAssistants.length).toBe(1);
    const text = String(historyAssistants[0]!.content ?? '');
    expect(text.length).toBeLessThanOrEqual(4_100);
    expect(text).toContain('historical tool execution(s) omitted');
    expect(text).toContain('step-49');
    expect(text).toContain('完成了。');
  });

  it.skip('preserves long assistant prose and blank lines when degraded tool summaries exceed the total cap', async () => {
    const mock = await startMockOpenAi((_body, _idx, res) => {
      writeSseText(res, '好的。');
    });
    const { server, admin } = createServerAndAdmin();
    server.db.setHostSettings(admin.id, 'admin', { dualBrainFrontdesk: true });
    configureMockModel(server, mock.url);
    const bot = server.db.listAllAgentRecords()[0]!;
    const baseTs = Date.now() - 30_000;

    const proseBlock = [
      '# 诊断报告',
      '第一段：' + '甲'.repeat(1800),
      '',
      '第二段：' + '乙'.repeat(1800),
      '',
      '结尾标记：KEEP-PROSE-TAIL-472',
    ].join('\n');
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'message',
      id: 'u-prose-cap',
      role: 'user',
      content: '汇总诊断结果',
      timestampMs: baseTs,
    });
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'send-message',
      id: 'sm-prose-cap',
      message: { type: 'text', content: proseBlock },
      timestampMs: baseTs + 1,
    });
    let t = baseTs + 5;
    for (let i = 0; i < 40; i++) {
      const callId = `call-prose-${i}`;
      server.db.appendTranscriptEntry(bot.id, {
        kind: 'tool-call',
        id: `tc-prose-${i}`,
        toolCallId: callId,
        name: 'box_exec',
        input: { command: `echo step-${i}`, payload: 'p'.repeat(80) },
        status: 'done',
        timestampMs: t++,
      });
      server.db.appendTranscriptEntry(bot.id, {
        kind: 'tool-result',
        id: `tr-prose-${i}`,
        toolCallId: callId,
        output: `step-${i}-output-${'o'.repeat(300)}`,
        isError: false,
        timestampMs: t++,
      });
    }
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'send-message',
      id: 'sm-prose-tail',
      message: { type: 'text', content: '尾注：TAIL-NOTE-472' },
      timestampMs: t++,
    });

    server.kernel.sendPrompt({ agentId: bot.id, userId: admin.id, clientNonce: 'prose-cap-1', prompt: '你好' });
    await server.kernel.drainAgent(bot.id);
    expect(mock.calls).toHaveLength(1);
    const body = mock.calls[0]!;
    expectNoConsecutiveAssistantOrOrphanTool(body.messages);
    const assistant = body.messages.find(
      (m) => m.role === 'assistant' && String(m.content ?? '').includes('KEEP-PROSE-TAIL-472'),
    );
    expect(assistant).toBeDefined();
    const content = String(assistant!.content ?? '');
    expect(content).toContain(proseBlock);
    expect(content).toContain('TAIL-NOTE-472');
    expect(content).toContain('action: box_exec');
    expect(content).toContain('historical tool execution(s) omitted');
    expect(content.indexOf('KEEP-PROSE-TAIL-472')).toBeLessThan(content.indexOf('Historical tool execution'));
  });

  it.skip('keeps a leading assistant message that has normal prose plus degraded historical tools', async () => {
    const mock = await startMockOpenAi((_body, _idx, res) => {
      writeSseText(res, '好的。');
    });
    const { server, admin } = createServerAndAdmin();
    server.db.setHostSettings(admin.id, 'admin', { dualBrainFrontdesk: true });
    configureMockModel(server, mock.url);
    const bot = server.db.listAllAgentRecords()[0]!;
    const baseTs = Date.now() - 30_000;

    server.db.appendTranscriptEntry(bot.id, {
      kind: 'send-message',
      id: 'sm-leading-prose',
      message: { type: 'text', content: 'LEADING-ASSISTANT-PROSE-472' },
      timestampMs: baseTs,
    });
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'tool-call',
      id: 'tc-leading-box',
      toolCallId: 'call-leading-box',
      name: 'box_exec',
      input: { command: 'uname -a' },
      status: 'done',
      timestampMs: baseTs + 5,
    });
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'tool-result',
      id: 'tr-leading-box',
      toolCallId: 'call-leading-box',
      output: { stdout: 'Linux leading-host 6.1', stderr: '' },
      isError: false,
      timestampMs: baseTs + 6,
    });
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'message',
      id: 'u-after-leading',
      role: 'user',
      content: '继续',
      timestampMs: baseTs + 10,
    });

    server.kernel.sendPrompt({ agentId: bot.id, userId: admin.id, clientNonce: 'leading-prose-1', prompt: '下一步' });
    await server.kernel.drainAgent(bot.id);
    expect(mock.calls).toHaveLength(1);
    const body = mock.calls[0]!;
    const leadingAssistant = body.messages.find(
      (m) => m.role === 'assistant' && String(m.content ?? '').includes('LEADING-ASSISTANT-PROSE-472'),
    );
    expect(leadingAssistant).toBeDefined();
    expect(String(leadingAssistant!.content ?? '')).toContain('action: box_exec');
    expect(body.messages.some((m) => m.role === 'tool')).toBe(false);
    expect(JSON.stringify(body.messages)).not.toContain('call-leading-box');
  });

  it.skip('preserves chronological order for prose -> degraded historical tool -> follow-up prose', async () => {
    const mock = await startMockOpenAi((_body, _idx, res) => {
      writeSseText(res, 'OK');
    });
    const { server, admin } = createServerAndAdmin();
    server.db.setHostSettings(admin.id, 'admin', { dualBrainFrontdesk: true });
    configureMockModel(server, mock.url);
    const bot = server.db.listAllAgentRecords()[0]!;
    const baseTs = Date.now() - 40_000;

    server.db.appendTranscriptEntry(bot.id, {
      kind: 'message',
      id: 'u-order-1',
      role: 'user',
      content: '检查一下主机',
      timestampMs: baseTs,
    });
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'send-message',
      id: 'sm-order-before',
      message: { type: 'text', content: 'PROSE-BEFORE-TOOL' },
      timestampMs: baseTs + 1,
    });
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'tool-call',
      id: 'tc-order-box',
      toolCallId: 'call-order-box',
      name: 'box_exec',
      input: { command: 'whoami' },
      status: 'done',
      timestampMs: baseTs + 2,
    });
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'tool-result',
      id: 'tr-order-box',
      toolCallId: 'call-order-box',
      output: { stdout: 'rokbot', stderr: '' },
      isError: false,
      timestampMs: baseTs + 3,
    });
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'send-message',
      id: 'sm-order-after',
      message: { type: 'text', content: 'PROSE-AFTER-TOOL' },
      timestampMs: baseTs + 4,
    });
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'message',
      id: 'u-order-2',
      role: 'user',
      content: '收到',
      timestampMs: baseTs + 5,
    });

    server.kernel.sendPrompt({ agentId: bot.id, userId: admin.id, clientNonce: 'order-check-1', prompt: '继续' });
    await server.kernel.drainAgent(bot.id);
    const body = mock.calls[0]!;
    const merged = body.messages.find(
      (m) => m.role === 'assistant' && String(m.content ?? '').includes('PROSE-BEFORE-TOOL'),
    );
    expect(merged).toBeDefined();
    const text = String(merged!.content ?? '');
    const beforeIdx = text.indexOf('PROSE-BEFORE-TOOL');
    const toolIdx = text.indexOf('Historical tool execution');
    const afterIdx = text.indexOf('PROSE-AFTER-TOOL');
    expect(beforeIdx).toBeGreaterThanOrEqual(0);
    expect(toolIdx).toBeGreaterThan(beforeIdx);
    expect(afterIdx).toBeGreaterThan(toolIdx);
  });
});

describe('Dual-brain empty response retry and unbacked promise nudges', () => {
  it.skip('retries strict-gateway empty replies with an offered-tool + DispatchWorkerTask reminder', async () => {
    const mock = await startMockOpenAi((_body, idx, res) => {
      if (idx === 0) {
        writeSseText(res, '');
        return;
      }
      writeSseText(res, '主机状态正常。');
    });
    const { server, admin } = createServerAndAdmin();
    server.db.setHostSettings(admin.id, 'admin', { dualBrainFrontdesk: true });
    configureMockModel(server, mock.url);
    server.db.setJsonScope(`proactive_defaults:${admin.id}`, { proactiveCallEnabled: true });
    const bot = server.db.listAllAgentRecords()[0]!;

    server.kernel.sendPrompt({ agentId: bot.id, userId: admin.id, clientNonce: 'empty-1', prompt: '帮我看一下主机状态' });
    await server.kernel.drainAgent(bot.id);
    expect(mock.calls).toHaveLength(2);
    const firstTools = (mock.calls[0]!.tools ?? [])
      .map((t) => t.function?.name ?? '')
      .filter(Boolean);
    expect(firstTools).toContain('DispatchWorkerTask');
    for (const name of firstTools) {
      expect(FRONTDESK_SLIM_TOOLS.has(name) || FRONTDESK_ON_DEMAND_TOOLS.has(name)).toBe(true);
    }
    // #471 keeps everyday lightweight tools always-on in the frontdesk schema and moves
    // low-frequency admin tools to ToolSearch/on-demand.
    for (const directName of ['load_skill', 'canvas_create', 'CreateRoutine', 'TranscribeAudio', 'CallUser']) {
      expect(firstTools, `frontdesk offered tools should include ${directName}`).toContain(directName);
      expect(FRONTDESK_SLIM_TOOLS.has(directName)).toBe(true);
    }
    for (const onDemandName of ['CreateAgent', 'UpdateAgent', 'DeleteAgent', 'ManageGroupMembers', 'UpdateSkill', 'DeleteSkill', 'ListPlugins', 'canvas_list', 'canvas_delete']) {
      expect(firstTools, `frontdesk on-demand tool ${onDemandName} should not be always-on`).not.toContain(onDemandName);
      expect(FRONTDESK_ON_DEMAND_TOOLS.has(onDemandName)).toBe(true);
    }
    const retryMessages = mock.calls[1]!.messages;
    const last = retryMessages[retryMessages.length - 1]!;
    expect(last.role).toBe('user');
    const nudge = String(last.content ?? '');
    expect(nudge).toContain('no visible reply and no valid tool call');
    expect(nudge).toContain('DispatchWorkerTask');
    expect(nudge).toContain('background: true');
    expect(nudge).toContain('currently available list');
    expect(nudge).toContain('CallUser');
    expect(nudge).toContain('CreateAgent');
    expect(nudge).not.toContain('box_exec');
  }, 20_000);

  it.skip('pulls back an unbacked promise in dual-brain mode with DispatchWorkerTask guidance', async () => {
    const kickoff = '稍后告诉你结果';
    expect(promisesLaterReport(kickoff)).toBe(true);
    const mock = await startMockOpenAi((_body, idx, res) => {
      if (idx === 0) {
        writeSseText(res, kickoff);
        return;
      }
      writeSseText(res, '已经确认，工作子线程结束后会自动回收。');
    });
    const { server, admin } = createServerAndAdmin();
    server.db.setHostSettings(admin.id, 'admin', { dualBrainFrontdesk: true });
    configureMockModel(server, mock.url);
    const bot = server.db.listAllAgentRecords()[0]!;

    server.kernel.sendPrompt({
      agentId: bot.id,
      userId: admin.id,
      clientNonce: 'promise-1',
      prompt: '主机里工作子线程上下文是怎么回收的？',
    });
    await server.kernel.drainAgent(bot.id);
    expect(mock.calls).toHaveLength(2);
    const secondMessages = mock.calls[1]!.messages;
    const hasKickoffAssistant = secondMessages.some(
      (m) => m.role === 'assistant' && String(m.content ?? '').includes(kickoff),
    );
    expect(hasKickoffAssistant).toBe(true);
    const last = secondMessages[secondMessages.length - 1]!;
    expect(last.role).toBe('user');
    const nudge = String(last.content ?? '');
    expect(nudge).toContain('Follow-up check');
    expect(nudge).toContain('DispatchWorkerTask');
    expect(nudge).toContain('background: true');
    expect(nudge).toContain('SendToUser');
  }, 20_000);

  it.skip('also triggers the dual-brain nudge for original English follow-up promise phrasing', async () => {
    const kickoff = "I'll get back to you once it finishes.";
    expect(promisesLaterReport(kickoff)).toBe(true);
    const mock = await startMockOpenAi((_body, idx, res) => {
      if (idx === 0) {
        writeSseText(res, kickoff);
        return;
      }
      writeSseText(res, 'All done.');
    });
    const { server, admin } = createServerAndAdmin();
    server.db.setHostSettings(admin.id, 'admin', { dualBrainFrontdesk: true });
    configureMockModel(server, mock.url);
    const bot = server.db.listAllAgentRecords()[0]!;

    server.kernel.sendPrompt({ agentId: bot.id, userId: admin.id, clientNonce: 'promise-en-1', prompt: 'Check the host' });
    await server.kernel.drainAgent(bot.id);
    expect(mock.calls).toHaveLength(2);
    const last = mock.calls[1]!.messages[mock.calls[1]!.messages.length - 1]!;
    expect(last.role).toBe('user');
    const nudge = String(last.content ?? '');
    expect(nudge).toContain('Follow-up check');
    expect(nudge).toContain('DispatchWorkerTask');
    expect(nudge).toContain('background: true');
  }, 20_000);

  it('keeps compatibility exports and dual-brain prompt builders', () => {
    expect(EMPTY_RESPONSE_NUDGE_PROMPT).toBe(
      '<system_reminder>Please continue. Respond to the user or make tool calls.</system_reminder>',
    );
    expect(UNBACKED_PROMISE_NUDGE_PROMPT).toContain('[Follow-up check]');
    const emptyDual = createFrontdeskEmptyResponseNudgePrompt(['box_exec', 'SendToUser', 'SendToUser', 'alpha']);
    expect(emptyDual).toContain('Only call tools from the currently available list: SendToUser, alpha, box_exec.');
    expect(emptyDual).toContain('DispatchWorkerTask');
    const many = createFrontdeskEmptyResponseNudgePrompt(Array.from({ length: 55 }, (_, i) => `tool_${String(i).padStart(2, '0')}`));
    expect(many).toContain('... (55 total)');
    expect(createUnbackedPromiseNudgePrompt({ dualBrainFrontdesk: false })).toBe(UNBACKED_PROMISE_NUDGE_PROMPT);
    const dualNudge = createUnbackedPromiseNudgePrompt({
      dualBrainFrontdesk: true,
      offeredToolNames: ['DispatchWorkerTask', 'SendToUser'],
    });
    expect(dualNudge).toContain('DispatchWorkerTask');
    expect(dualNudge).toContain('background: true');
    expect(dualNudge).toContain('DispatchWorkerTask, SendToUser');
  });
});

describe('markBranchedFromSeq preserves context-compaction checkpoints older than rollback point', () => {
  it('keeps compaction active when compactedThroughSeq < minSeq', () => {
    const { server } = createServerAndAdmin();
    const bot = server.db.listAllAgentRecords()[0]!;
    appendChatLikeCompaction(server, bot.id, 1, 20);
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'context-compaction',
      id: 'cmp-old-range',
      summary: '[Auto-compacted]',
      isSummary: true,
      compactedCount: 10,
      compactedThroughSeq: 10,
      timestampMs: Date.now(),
    });
    const branched = server.db.markBranchedFromSeq(bot.id, 12);
    expect(branched).not.toContain('cmp-old-range');
    expect(Boolean((server.db.getTranscriptEntry(bot.id, 'cmp-old-range') as { branched?: boolean } | null)?.branched)).toBe(false);
    expect(server.db.getLatestActiveCompaction(bot.id)?.id).toBe('cmp-old-range');
    for (let i = 12; i <= 20; i++) {
      expect(Boolean((server.db.getTranscriptEntry(bot.id, `m-${i}`) as { branched?: boolean } | null)?.branched)).toBe(true);
    }
  });

  it('still branches compaction when compactedThroughSeq >= minSeq or absent (manual full compaction)', () => {
    const { server } = createServerAndAdmin();
    const bot = server.db.listAllAgentRecords()[0]!;
    appendChatLikeCompaction(server, bot.id, 1, 20);
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'context-compaction',
      id: 'cmp-overlapping',
      summary: '[Auto-compacted]',
      isSummary: true,
      compactedThroughSeq: 15,
      timestampMs: Date.now(),
    });
    const branched = server.db.markBranchedFromSeq(bot.id, 12);
    expect(branched).toContain('cmp-overlapping');
    expect(Boolean((server.db.getTranscriptEntry(bot.id, 'cmp-overlapping') as { branched?: boolean } | null)?.branched)).toBe(true);
    expect(server.db.getLatestActiveCompaction(bot.id)).toBeNull();

    appendChatLikeCompaction(server, bot.id, 21, 30);
    server.db.appendTranscriptEntry(bot.id, {
      kind: 'context-compaction',
      id: 'cmp-manual',
      summary: '[Manual summary]',
      isSummary: true,
      compactedEntriesCount: 12,
      timestampMs: Date.now(),
    });
    const branched2 = server.db.markBranchedFromSeq(bot.id, 22);
    expect(branched2).toContain('cmp-manual');
    expect(Boolean((server.db.getTranscriptEntry(bot.id, 'cmp-manual') as { branched?: boolean } | null)?.branched)).toBe(true);
  });

  it('keeps compaction when regenerating/editing/rolling back to messages after compactedThroughSeq, and branches on older ones', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-dual-brain-branch-'));
    tmpDirs.push(dataDir);
    const server = createHostServer({ dataDir, port: 0, forceDemoLlm: true });
    servers.push(server);
    server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);
    const admin = server.db.getUserByUsername('admin')!;
    const rpcCtx = {
      user: server.db.getUserById(admin.id)!,
      hasAdminStepUp: true,
      tokenId: 'test',
      deviceId: 'test',
      scopes: [] as string[],
      expiresAtMs: Date.now() + 60_000,
    };
    const dispatch = (method: string, args: Record<string, unknown>) =>
      server.rpc.dispatch(method, args, rpcCtx, { headers: {} } as never) as Promise<Record<string, unknown>>;
    const createBot = async (name: string) =>
      ((await dispatch('createAgent', { name, kickstart: false })).agent as { id: string }).id;
    const addCompaction = (agentId: string, id: string, through: number) => {
      server.db.appendTranscriptEntry(agentId, {
        kind: 'context-compaction',
        id,
        summary: '[Auto-compacted]',
        isSummary: true,
        compactedThroughSeq: through,
        timestampMs: Date.now(),
      });
    };
    const isBranched = (agentId: string, entryId: string) =>
      Boolean((server.db.getTranscriptEntry(agentId, entryId) as { branched?: boolean } | null)?.branched);

    // regenerate on seq > compactedThroughSeq (14 > 10) keeps compaction active
    const regenNewer = await createBot('RegenNewer');
    appendChatLikeCompaction(server, regenNewer, 1, 20);
    addCompaction(regenNewer, 'cmp-regen-newer', 10);
    const regenRes = await dispatch('regenerateMessage', { agentId: regenNewer, entryId: 'm-14' });
    expect(regenRes.ok).toBe(true);
    await server.kernel.drainAgent(regenNewer);
    expect(isBranched(regenNewer, 'cmp-regen-newer')).toBe(false);
    expect(server.db.getLatestActiveCompaction(regenNewer)?.id).toBe('cmp-regen-newer');

    // editMessage(rerun) on seq > compactedThroughSeq (13 > 10) keeps compaction active
    const editNewer = await createBot('EditNewer');
    appendChatLikeCompaction(server, editNewer, 1, 20);
    addCompaction(editNewer, 'cmp-edit-newer', 10);
    const editRes = await dispatch('editMessage', {
      agentId: editNewer,
      entryId: 'm-13',
      content: 'edited question',
      rerun: true,
    });
    expect(editRes.ok).toBe(true);
    await server.kernel.drainAgent(editNewer);
    expect(isBranched(editNewer, 'cmp-edit-newer')).toBe(false);
    expect(server.db.getLatestActiveCompaction(editNewer)?.id).toBe('cmp-edit-newer');

    // rollBack after compactedThroughSeq keeps compaction active
    const rollbackNewer = await createBot('RollbackNewer');
    appendChatLikeCompaction(server, rollbackNewer, 1, 20);
    addCompaction(rollbackNewer, 'cmp-rollback-newer', 10);
    const rollbackRes = await dispatch('rollBackConversation', { id: rollbackNewer, toEntryId: 'm-12' });
    expect(rollbackRes.ok).toBe(true);
    expect(isBranched(rollbackNewer, 'cmp-rollback-newer')).toBe(false);
    expect(server.db.getLatestActiveCompaction(rollbackNewer)?.id).toBe('cmp-rollback-newer');

    // editMessage hitting compactedThroughSeq === editedSeq branches the stale compaction so the
    // edited message is not skipped by buildChatHistory's compaction boundary.
    const editBoundary = await createBot('EditBoundary');
    appendChatLikeCompaction(server, editBoundary, 1, 20);
    const boundarySeq = Number(
      (server.db.getTranscriptEntry(editBoundary, 'm-13') as { seq?: number } | null)?.seq,
    );
    expect(Number.isFinite(boundarySeq)).toBe(true);
    addCompaction(editBoundary, 'cmp-edit-boundary', boundarySeq);
    const editBoundaryRes = await dispatch('editMessage', {
      agentId: editBoundary,
      entryId: 'm-13',
      content: 'edited exactly at compaction boundary',
      rerun: true,
    });
    expect(editBoundaryRes.ok).toBe(true);
    await server.kernel.drainAgent(editBoundary);
    expect(isBranched(editBoundary, 'cmp-edit-boundary')).toBe(true);
    expect(server.db.getLatestActiveCompaction(editBoundary)).toBeNull();

    // regenerate / edit on seq <= compactedThroughSeq (via sequence 5 <= 15) still branches compaction
    const regenOlder = await createBot('RegenOlder');
    appendChatLikeCompaction(server, regenOlder, 1, 20);
    addCompaction(regenOlder, 'cmp-regen-older', 15);
    const regenOlderRes = await dispatch('regenerateMessage', { agentId: regenOlder, entryId: 'm-5' });
    expect(regenOlderRes.ok).toBe(true);
    await server.kernel.drainAgent(regenOlder);
    expect(isBranched(regenOlder, 'cmp-regen-older')).toBe(true);

    const editOlder = await createBot('EditOlder');
    appendChatLikeCompaction(server, editOlder, 1, 20);
    addCompaction(editOlder, 'cmp-edit-older', 15);
    const editOlderRes = await dispatch('editMessage', {
      agentId: editOlder,
      entryId: 'm-9',
      content: 'edited old question',
      rerun: true,
    });
    expect(editOlderRes.ok).toBe(true);
    await server.kernel.drainAgent(editOlder);
    expect(isBranched(editOlder, 'cmp-edit-older')).toBe(true);
  }, 30_000);
});
