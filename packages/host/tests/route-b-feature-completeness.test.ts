import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostHttpClient, parseRokBotInAppUri } from '@rokbot/protocol';
import { NotificationDecider } from '../../../desktop/src/main/notifications.js';
import { validateBrowserUrl } from '../src/kernel/box-browser.js';
import {
  formatEntriesForSummary,
  STRUCTURED_SUMMARY_SYSTEM_PROMPT,
} from '../src/kernel/engine/summarization-orchestrator.js';
import { getToolHints } from '../src/kernel/engine/tool-hints.js';
import { isLongTaskToolName } from '../src/kernel/kernel.js';
import { buildBasePromptForRole, buildRokBotAppUiDirective } from '../src/kernel/prompt-assembler.js';
import { registerBuiltinToolHints } from '../src/kernel/tools.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const servers: HostServer[] = [];
const mockServers: Array<{ close: () => Promise<void> }> = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  await Promise.allSettled(mockServers.splice(0).map((m) => m.close()));
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface MockReply {
  text?: string;
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  usage?: { prompt_tokens: number; completion_tokens: number };
}

function startMockOpenAi(
  handler: (
    body: { messages: Array<{ role: string; content: unknown }> },
    callIndex: number,
  ) => MockReply | Promise<MockReply>,
) {
  let count = 0;
  return new Promise<{
    url: string;
    calls: Array<{ messages: Array<{ role: string; content: unknown }> }>;
    close: () => Promise<void>;
  }>((resolve) => {
    const calls: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
    const srv = http.createServer(async (req, res) => {
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const ch of req) chunks.push(ch as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          messages: Array<{ role: string; content: unknown }>;
        };
        calls.push(body);
        const reply = await handler(body, ++count);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        if (reply.text) {
          res.write(
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: reply.text }, finish_reason: null }] })}\n\n`,
          );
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
        const usage = reply.usage ?? { prompt_tokens: 1500, completion_tokens: 30 };
        res.write(`data: ${JSON.stringify({ choices: [], usage })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as { port: number };
      const close = () => new Promise<void>((r) => srv.close(() => r()));
      mockServers.push({ close });
      resolve({ url: `http://127.0.0.1:${addr.port}/v1`, calls, close });
    });
  });
}

async function bootServer(baseUrl: string) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-fc-'));
  tmpDirs.push(dataDir);
  const server = createHostServer({ dataDir, port: 0, forceDemoLlm: false });
  servers.push(server);
  const admin = server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
  const { token } = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'FCTest' });
  server.db.saveModelConfig(
    {
      version: 1,
      providers: [{ id: 'p-mock', name: 'MockProvider', apiFormat: 'openai', baseUrl, apiKey: 'sk-mock-key-1234' }],
      profiles: [
        {
          id: 'prof-mock',
          name: 'MockM',
          providerId: 'p-mock',
          model: 'mock-model',
          contextWindowTokens: 1_000_000,
          summaryThresholdTokens: 750_000,
        },
      ],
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

describe('Route B feature completeness', () => {
  it('parses all quick-jump deep link URIs including settings?id=, panels, modals, plugins, admin, and grokbot://', () => {
    expect(parseRokBotInAppUri('rokbot://app/v1/settings?id=model')).toEqual({ kind: 'settings', anchor: 'model' });
    expect(parseRokBotInAppUri('rokbot://app/v1/settings?id=usage')).toEqual({ kind: 'settings', anchor: 'usage' });
    expect(parseRokBotInAppUri('grokbot://app/v1/settings?id=model')).toEqual({ kind: 'settings', anchor: 'model' });
    expect(parseRokBotInAppUri('rokbot://app/v1/panel/skills')).toEqual({ kind: 'panel', tab: 'skills' });
    expect(parseRokBotInAppUri('rokbot://app/v1/panel/memory?agentId=main')).toEqual({
      kind: 'panel',
      tab: 'memory',
      agentId: 'main',
    });
    expect(parseRokBotInAppUri('rokbot://app/v1/tasks')).toEqual({ kind: 'modal', modal: 'tasks' });
    expect(parseRokBotInAppUri('rokbot://app/v1/templates')).toEqual({ kind: 'modal', modal: 'templates' });
    expect(parseRokBotInAppUri('rokbot://app/v1/plugins/coding-workbench')).toEqual({
      kind: 'plugin',
      pluginId: 'coding-workbench',
      query: {},
    });
    expect(parseRokBotInAppUri('rokbot://app/v1/connectors?tab=cua')).toEqual({ kind: 'connectors', tab: 'cua' });
    expect(parseRokBotInAppUri('rokbot://app/v1/admin/media')).toEqual({ kind: 'admin', page: 'media' });
    expect(parseRokBotInAppUri('rokbot://app/v1/admin/diagnostics/migrate')).toEqual({
      kind: 'admin',
      page: 'diagnostics',
      tab: 'migrate',
    });
  });

  it('emits ONLY links compatible with both legacy HEAD Desktop App and Web UI, with concrete publicUrl Admin links', async () => {
    const publicUrl = 'http://192.168.31.169:18990';
    const uiDirective = buildRokBotAppUiDirective(publicUrl);
    expect(uiDirective).toContain('rokbot://app/v1/settings/models');
    expect(uiDirective).toContain('rokbot://app/v1/settings/appearance');
    expect(uiDirective).toContain('sand-skill:list');
    expect(uiDirective).toContain('rokbot://app/v1/connectors?tab=catalog');
    expect(uiDirective).toContain('rokbot://app/v1/connectors?tab=cua');
    expect(uiDirective).toContain(`${publicUrl}/admin/#/media`);
    expect(uiDirective).toContain(`${publicUrl}/admin/#/models`);
    expect(uiDirective).toContain(`${publicUrl}/admin/#/execution`);
    expect(uiDirective).toContain(`${publicUrl}/admin/#/diagnostics/migrate`);

    // Legacy HEAD Desktop App parser rules (from git show HEAD:packages/protocol/src/deep-link.ts
    // and git show HEAD:packages/web-ui/src/components/chat/MarkdownContent.tsx)
    const headMapAnchorToSettingsSection = (anchor?: string) => {
      const a = (anchor ?? '').toLowerCase();
      if (a.includes('usage') || a === 'billing') return 'usage';
      if (a.includes('model')) return 'models';
      if (a.includes('suggestion')) return 'suggestions';
      if (a.includes('proactive')) return 'proactive';
      if (a.includes('computer')) return 'computers';
      if (a.includes('connector') || a.includes('plugin')) return 'connectors';
      if (a.includes('review')) return 'autoreview';
      if (a.includes('appearance') || a.includes('notification')) return 'appearance';
      if (a.includes('diagnostic')) return 'diagnostics';
      if (a.includes('update')) return 'updates';
      if (a === 'about') return 'about';
      return 'account';
    };

    const allowedSectionAnchors = new Set([
      'models',
      'usage',
      'appearance',
      'suggestions',
      'proactive',
      'computers',
      'connectors',
      'autoreview',
      'diagnostics',
      'updates',
      'about',
      'account',
    ]);

    // Check every recommended link outside the explicit "NEVER emit ..." rule line
    const recommendedText = uiDirective
      .split('\n')
      .filter((line) => !line.includes('NEVER emit') && !line.includes('NEVER use'))
      .join('\n');
    const rokbotUrls = Array.from(recommendedText.matchAll(/rokbot:\/\/[^\s`)\],]+/g)).map((m) => m[0]!);
    expect(rokbotUrls.length).toBeGreaterThanOrEqual(15);

    for (const raw of rokbotUrls) {
      // Skip template placeholder URLs that intentionally contain <...> when checking literal decode,
      // but substitute sample ids to verify exact HEAD & current parser support.
      const concrete = raw
        .replace('<agentId>', 'main')
        .replace('<canvasId>', 'cnv-12345')
        .replace('<section>', 'models');
      expect(concrete).not.toContain('/settings?id=');
      expect(concrete).not.toContain('/panel/');
      expect(concrete).not.toContain('/admin/');
      expect(concrete).not.toContain('/plugins/');

      // Must parse in current @rokbot/protocol parser (canvas/* is routed directly by canvasMatch regex in MarkdownContent.tsx)
      const isCanvasUrl = /^(?:rokbot|rokbot-local|sand):\/\/app\/v\d+\/canvas\/[A-Za-z0-9][A-Za-z0-9_-]{2,63}/i.test(
        concrete,
      );
      if (!isCanvasUrl) {
        const parsed = parseRokBotInAppUri(concrete);
        expect(parsed, `Failed current parser: ${concrete}`).not.toBeNull();
      }

      // Must parse in legacy HEAD Desktop App parser rules
      const u = new URL(concrete);
      const segs = u.pathname.split('/').map((s) => s.trim()).filter(Boolean);
      expect(u.hostname).toBe('app');
      expect(segs[0]).toBe('v1');
      const route = segs[1];
      const rest = segs.slice(2);
      expect(
        ['settings', 'connectors', 'computer', 'voice', 'search', 'canvas', 'agent'].includes(route!),
        `Route unsupported by HEAD Desktop App: ${concrete}`,
      ).toBe(true);
      if (route === 'settings') {
        const anchor = rest[0] || u.searchParams.get('tab') || u.searchParams.get('section') || undefined;
        expect(anchor && allowedSectionAnchors.has(anchor), `Bad settings anchor: ${concrete}`).toBe(true);
        const mapped = headMapAnchorToSettingsSection(anchor);
        if (anchor !== 'account') {
          expect(mapped, `Settings anchor unexpectedly fell back to account: ${concrete}`).not.toBe('account');
        }
        expect(mapped).toBe(anchor);
      }
    }

    const parentPrompt = buildBasePromptForRole('parent');
    expect(parentPrompt).toContain('SAME assistant message alongside your first tool call');
    expect(parentPrompt).toContain('## Browser');
    expect(parentPrompt).toContain('box_browser_navigate');
    expect(parentPrompt).toContain('draft-message');

    const prevPub = process.env.ROKBOT_PUBLIC_URL;
    process.env.ROKBOT_PUBLIC_URL = publicUrl;
    try {
      const mock = await startMockOpenAi(() => ({ text: 'ok' }));
      const { server, userId } = await bootServer(mock.url);
      const bot = server.db.getAgentRecord('main')!;
      const dmPrompt = server.kernel.prompts.assemble({
        role: 'parent',
        speaker: bot,
        conversation: bot,
        userId,
        isGroup: false,
        boxAvailable: true,
      }).prompt;
      const grpPrompt = server.kernel.prompts.assemble({
        role: 'parent',
        speaker: bot,
        conversation: bot,
        userId,
        isGroup: true,
        boxAvailable: true,
      }).prompt;
      expect(dmPrompt).toContain('load_skill({ skillId: "rokbot-app-ui" })');
      expect(dmPrompt).not.toContain(`${publicUrl}/admin/#/media`);
      const uiSkillRes = await server.kernel.tools.execute('main', userId, 'load_skill', {
        skillId: 'rokbot-app-ui',
      });
      expect(uiSkillRes.isError).toBeFalsy();
      const uiSkillOut = uiSkillRes.output as { ok?: boolean; readOnly?: boolean; builtin?: boolean; content?: string };
      expect(uiSkillOut.ok).toBe(true);
      expect(uiSkillOut.readOnly).toBe(true);
      expect(uiSkillOut.builtin).toBe(true);
      expect(uiSkillOut.content).toContain(`${publicUrl}/admin/#/media`);
      expect(uiSkillOut.content).toContain(`${publicUrl}/admin/#/models`);
      expect(dmPrompt).not.toContain('## Group chat rules');
      expect(grpPrompt).toContain('## Group chat rules');
      expect(grpPrompt).toContain('Privacy isolation');
      expect(grpPrompt).toContain('(no reply needed)');
    } finally {
      if (prevPub === undefined) delete process.env.ROKBOT_PUBLIC_URL;
      else process.env.ROKBOT_PUBLIC_URL = prevPub;
    }
  });

  it('deduplicates completed-turn reply notifications to exactly 1 sound on Desktop NotificationDecider regardless of stream order', async () => {
    const mock = await startMockOpenAi(() => ({ text: '回复已完成，只有一声提示音。' }));
    const { server, client } = await bootServer(mock.url);
    const { agent } = await client.createAgent({ name: 'SoundDedupeBot', kickstart: false });

    const upsertedEvents: Array<Record<string, unknown>> = [];
    const notifEvents: Array<Record<string, unknown>> = [];
    const origPublish = server.bus.publish.bind(server.bus);
    const origPublishNotif = server.bus.publishNotification.bind(server.bus);

    vi.spyOn(server.bus, 'publish').mockImplementation((channel, payload, opts) => {
      if (channel === 'agent-upserted' && payload && typeof payload === 'object') {
        upsertedEvents.push(payload as Record<string, unknown>);
      }
      return origPublish(channel, payload, opts);
    });
    vi.spyOn(server.bus, 'publishNotification').mockImplementation((userId, notif) => {
      notifEvents.push({ ...notif });
      return origPublishNotif(userId, notif);
    });

    await client.sendPrompt({ agentId: agent.id, clientNonce: 'snd-1', prompt: '你好' });
    await server.kernel.drainAgent(agent.id);

    const botNotifs = notifEvents.filter((n) => n.agentId === agent.id);
    expect(botNotifs).toHaveLength(1);
    const notifPayload = botNotifs[0]!;
    expect(notifPayload.type).toBe('reply');
    expect(notifPayload.kind).toBe('agent-done');
    expect(String(notifPayload.messageId)).toMatch(new RegExp(`^done:${agent.id}:\\d+$`));

    const botUpserts = upsertedEvents.filter((e) => {
      const ag = e.agent as { id?: string } | undefined;
      return ag?.id === agent.id;
    });
    expect(botUpserts.some((e) => Boolean((e.agent as { isRunning?: boolean }).isRunning))).toBe(true);
    expect(botUpserts.some((e) => !(e.agent as { isRunning?: boolean }).isRunning)).toBe(true);

    const initialAgents = [
      {
        id: agent.id,
        name: agent.name,
        isRunning: false,
        lastActivityAt: 0,
        lastViewedAt: 0,
        hasUnread: false,
        unreadCount: 0,
        isHiddenFromSidebar: false,
        notificationsEnabled: true,
      },
    ];
    const runningEvt = botUpserts.find((e) => Boolean((e.agent as { isRunning?: boolean }).isRunning))!;
    const doneEvt = [...botUpserts].reverse().find((e) => !(e.agent as { isRunning?: boolean }).isRunning)!;

    // Order 1: events stream (isRunning true->false) arrives BEFORE notifications stream
    const now1 = Date.now();
    const decider1 = new NotificationDecider({ nowFn: () => now1, isWindowFocusedFn: () => false });
    decider1.evaluateHostEvent('events', {
      id: 'init-1',
      channel: 'agents',
      event: 'agents',
      payload: { agents: initialAgents },
    });
    const d1 = [
      ...decider1.evaluateHostEvent('events', {
        id: 'run-1',
        channel: 'agent-upserted',
        event: 'agent-upserted',
        payload: runningEvt,
      }),
      ...decider1.evaluateHostEvent('events', {
        id: 'done-1',
        channel: 'agent-upserted',
        event: 'agent-upserted',
        payload: doneEvt,
      }),
      ...decider1.evaluateHostEvent('notifications', {
        id: String(notifPayload.id),
        channel: 'notification',
        event: 'notification',
        payload: notifPayload,
      }),
    ];
    expect(d1.filter((x) => x.playSound)).toHaveLength(1);

    // Order 2: notifications stream arrives BEFORE agent-upserted done event
    const now2 = Date.now();
    const decider2 = new NotificationDecider({ nowFn: () => now2, isWindowFocusedFn: () => false });
    decider2.evaluateHostEvent('events', {
      id: 'init-2',
      channel: 'agents',
      event: 'agents',
      payload: { agents: initialAgents },
    });
    const d2 = [
      ...decider2.evaluateHostEvent('events', {
        id: 'run-2',
        channel: 'agent-upserted',
        event: 'agent-upserted',
        payload: runningEvt,
      }),
      ...decider2.evaluateHostEvent('notifications', {
        id: String(notifPayload.id),
        channel: 'notification',
        event: 'notification',
        payload: notifPayload,
      }),
      ...decider2.evaluateHostEvent('events', {
        id: 'done-2',
        channel: 'agent-upserted',
        event: 'agent-upserted',
        payload: doneEvt,
      }),
    ];
    expect(d2.filter((x) => x.playSound)).toHaveLength(1);
  });

  it('registers builtin tool hints and box_browser_* tools with URL protocol & boxMode=none guards', async () => {
    registerBuiltinToolHints();
    expect(getToolHints('box_screenshot')).toMatchObject({
      pruningPolicy: 'ephemeral-snapshot',
      imagePolicy: 'high-res-ui',
    });
    expect(getToolHints('box_browser_snapshot')).toMatchObject({ pruningPolicy: 'ephemeral-snapshot' });
    expect(getToolHints('RecallMemory')).toMatchObject({ pruningPolicy: 'keep' });

    expect(validateBrowserUrl('https://example.com')).toBe('https://example.com/');
    expect(validateBrowserUrl('about:blank')).toBe('about:blank');
    expect(() => validateBrowserUrl('file:///etc/passwd')).toThrow(/Blocked browser URL protocol/i);
    expect(() => validateBrowserUrl('javascript:alert(1)')).toThrow(/Blocked browser URL protocol/i);

    const mock = await startMockOpenAi(() => ({ text: 'ok' }));
    const { server, userId } = await bootServer(mock.url);
    const toolNames = server.kernel.tools.getToolsForAgent('main').map((t) => t.name);
    expect(toolNames).toContain('box_browser_navigate');
    expect(toolNames).toContain('box_browser_snapshot');
    expect(toolNames).toContain('box_browser_act');
    expect(toolNames).toContain('box_browser_eval');

    const badNav = await server.kernel.tools.execute('main', userId, 'box_browser_navigate', {
      url: 'file:///etc/passwd',
    });
    expect(badNav.isError).toBe(true);

    // Disable box mode -> browser tools excluded and rejected
    server.boxManager.updateConfig({ mode: 'none' });
    const noBoxTools = server.kernel.tools.getToolsForAgent('main').map((t) => t.name);
    expect(noBoxTools).not.toContain('box_browser_navigate');
    const noBoxRes = await server.kernel.tools.execute('main', userId, 'box_browser_snapshot', {});
    expect(noBoxRes.isError).toBe(true);
  });

  it('uses 7-section lossless summary prompt, preserves tool-result details, and supports async auto-compaction', async () => {
    expect(STRUCTURED_SUMMARY_SYSTEM_PROMPT).toContain('Standing User Rules & Preferences');
    expect(STRUCTURED_SUMMARY_SYSTEM_PROMPT).toContain('Agreed Decisions & Rejected Options');
    expect(STRUCTURED_SUMMARY_SYSTEM_PROMPT).toContain('Exact Facts, Accounts, Paths & IDs');
    expect(STRUCTURED_SUMMARY_SYSTEM_PROMPT).toContain('Recent Dated State & Open Tasks');
    expect(STRUCTURED_SUMMARY_SYSTEM_PROMPT).toContain('Key User Requests');
    expect(STRUCTURED_SUMMARY_SYSTEM_PROMPT).toContain('Work Done & Deliverables');
    expect(STRUCTURED_SUMMARY_SYSTEM_PROMPT).toContain('Current Work & Next Step');

    const formatted = formatEntriesForSummary([
      { kind: 'message', role: 'user', content: 'Deploy service to port 18990' },
      { kind: 'tool-result', output: { ok: true, id: 'bot-xyz-123', path: '/workspace/report.pdf' } },
      { kind: 'render-card', cardType: 'finance-quote', title: 'AAPL' },
    ]);
    expect(formatted).toContain('bot-xyz-123');
    expect(formatted).toContain('/workspace/report.pdf');
    expect(formatted).toContain('render-card: finance-quote (AAPL)');

    const mock = await startMockOpenAi(() => ({ text: 'ok' }));
    const { server, userId } = await bootServer(mock.url);
    for (let i = 0; i < 20; i++) {
      server.db.appendTranscriptEntry('main', {
        id: `msg-${i}`,
        kind: 'message',
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `Turn ${i} context detail /workspace/file-${i}.ts`,
        timestampMs: Date.now() + i,
      });
    }
    const cmp = await server.kernel.compactor.compactIfNeededAsync({
      agentId: 'main',
      ownerUserId: userId,
      estimatedTokens: 100_000,
      summaryThresholdTokens: 50_000,
      keepRecentEntries: 8,
      useLlm: true,
      streamSummaryFn: async () => '## Standing User Rules & Preferences\nKeep replies concise.',
    });
    expect(cmp.compacted).toBe(true);
    expect(cmp.entryCountRetained).toBe(8);
    const tail = server.db.getTranscriptTail('main', undefined, 50).entries;
    const summaryEntry = tail.find((e) => e.id === cmp.summaryEntryId) as { summary?: string } | undefined;
    expect(summaryEntry?.summary).toContain('Standing User Rules & Preferences');
  });

  it('nudges with kickoff <system_reminder> immediately after a silent long-task tool step', async () => {
    expect(isLongTaskToolName('box_browser_navigate')).toBe(true);
    expect(isLongTaskToolName('box_exec')).toBe(true);
    expect(isLongTaskToolName('plg_cua_driver_screenshot')).toBe(true);
    expect(isLongTaskToolName('RecallMemory')).toBe(false);

    const mock = await startMockOpenAi(async (_body, idx) => {
      if (idx === 1) {
        return {
          toolCalls: [{ id: 'tc-1', name: 'box_browser_navigate', arguments: { url: 'file:///blocked' } }],
        };
      }
      return { text: '已经检查完毕，该地址被安全策略拦截了。' };
    });
    const { server, client } = await bootServer(mock.url);
    const { agent } = await client.createAgent({ name: 'KickoffTestBot' });
    server.connectors.setBotToolPermissions(agent.id, {
      mode: 'custom',
      tools: { box_browser_navigate: 'allow' },
    });
    await client.sendPrompt({ agentId: agent.id, clientNonce: 'kick-1', prompt: '打开网页看看' });
    await server.kernel.drainAgent(agent.id);

    expect(mock.calls.length).toBeGreaterThanOrEqual(2);
    const secondCallMsgs = mock.calls[1]!.messages.map((m) => String(m.content ?? '')).join('\n');
    expect(secondCallMsgs).toContain('<system_reminder>');
    expect(secondCallMsgs).toContain('你已开始执行工具');
  });
});
