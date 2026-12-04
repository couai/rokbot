import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildProactiveWakePrompt, inferBotProactivePersona, readBotPersonaInputs } from '../runtime/proactive-persona.mjs';
import {
  defaultProactiveSettings,
  isInsideQuietHours,
  readProactiveSettings,
  resolveEffectiveBotProactiveConfig,
  validateProactiveSettings,
  writeProactiveSettings,
} from '../server/proactive-settings.mjs';
import { createProactiveEngine } from '../runtime/proactive-engine.mjs';
import { createTasksProactiveApi } from '../server/tasks-proactive-api.mjs';

test('proactive-persona infers all 5 archetypes from profile/memory and respects overrides', async (t) => {
  const companion = inferBotProactivePersona({
    name: 'Mimi',
    description: '一个温柔贴心的日常陪伴搭子，像好朋友一样记住你的生活小事。',
  });
  assert.equal(companion.archetype, 'companion');
  assert.equal(companion.cadenceFactor, 0.85);

  const coach = inferBotProactivePersona({
    name: 'FitCoach',
    description: 'Your daily workout and study accountability coach for habit check-ins.',
  });
  assert.equal(coach.archetype, 'coach');

  const researcher = inferBotProactivePersona({
    name: 'AlphaBrief',
    description: '深度行业研究与新闻情报分析助手，关注市场趋势与竞品动态。',
  });
  assert.equal(researcher.archetype, 'researcher');

  const concise = inferBotProactivePersona({
    name: 'Translator',
    description: '极简冷静的翻译工具，不要废话，只回答核心结果。',
  });
  assert.equal(concise.archetype, 'concise');
  assert.equal(concise.cadenceFactor, 2.0);

  const overridden = inferBotProactivePersona({
    description: '一个温柔陪伴搭子',
    styleOverride: 'executive',
  });
  assert.equal(overridden.archetype, 'executive');
  assert.equal(overridden.source, 'override');

  const dir = await mkdtemp(join(tmpdir(), 'rokbot-persona-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'memory'), { recursive: true });
  await writeFile(join(dir, 'profile.json'), JSON.stringify({ name: 'Ada', title: 'Research Lead', description: 'Tracks AI papers' }));
  await writeFile(join(dir, 'memory', 'profile.md'), 'User prefers concise morning briefings.');
  const inputs = readBotPersonaInputs(dir);
  assert.equal(inputs.name, 'Ada');
  assert.match(inputs.memoryProfile, /morning briefings/);

  const prompt = buildProactiveWakePrompt({
    trigger: 'checkin',
    persona: companion,
    botName: 'Mimi',
    tasks: [],
    recentTranscript: ['User: 今天有点累'],
    idleMinutes: 130,
  });
  assert.match(prompt, /SILENCE-FIRST RULE/);
  assert.match(prompt, /companion/i);
});

test('proactive-settings validates, handles overnight quiet hours, and persists per tenant', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rokbot-proactive-cfg-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const defaults = defaultProactiveSettings();
  assert.equal(defaults.defaults.maxDailyPerBot, 3);

  const saved = await writeProactiveSettings(dir, {
    defaults: { enabled: true, mode: 'full', quietHours: { enabled: true, start: '22:30', end: '08:00' }, maxDailyPerBot: 4 },
    bots: { 'bot-1': { mode: 'task_only', styleOverride: 'coach', customHint: 'Ask about reading goal' } },
  }, 'member-alice');
  assert.equal(saved.defaults.maxDailyPerBot, 4);
  const loaded = await readProactiveSettings(dir, 'member-alice');
  assert.equal(loaded.bots['bot-1'].styleOverride, 'coach');

  const eff = resolveEffectiveBotProactiveConfig(loaded, 'bot-1');
  assert.equal(eff.mode, 'task_only');
  assert.equal(eff.maxDaily, 4);

  const lateNight = new Date('2026-12-04T23:15:00Z').getTime();
  const noon = new Date('2026-12-04T12:15:00Z').getTime();
  assert.equal(isInsideQuietHours({ enabled: true, start: '22:30', end: '08:00', timeZone: 'UTC' }, lateNight), true);
  assert.equal(isInsideQuietHours({ enabled: true, start: '22:30', end: '08:00', timeZone: 'UTC' }, noon), false);
  assert.throws(() => validateProactiveSettings({ bots: { 'bad/id': {} } }), /Bot ID 无效/);
});

test('createProactiveEngine enforces Silence-First, daily cap, unanswered backoff, and reset on user turn', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rokbot-proactive-eng-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'host-data', 'agents', 'bot-1'), { recursive: true });
  await writeFile(join(dir, 'host-data', 'agents', 'bot-1', 'profile.json'), JSON.stringify({
    name: 'Mimi',
    description: '温柔的陪伴朋友',
  }));

  await writeProactiveSettings(dir, {
    defaults: {
      enabled: true,
      mode: 'full',
      personaAdapt: true,
      quietHours: { enabled: false, start: '22:30', end: '08:00' },
      maxDailyPerBot: 2,
      minIntervalMinutes: 5,
      checkInIntervalMinutes: 10,
      milestoneReportMinutes: 5,
      backoffAfterUnanswered: 1,
    },
    bots: {},
  });

  let nowMs = new Date('2026-12-04T12:00:00Z').getTime();
  const transcript = [
    { id: 'u-1', kind: 'message', role: 'user', content: 'hi', timestampMs: nowMs - 20 * 60_000 },
  ];
  let wakeReplyMode = 'silent';
  let wakeCalls = 0;

  const engine = createProactiveEngine({
    tm: {
      roster: {
        listAgentsSync: () => [{ id: 'bot-1', name: 'Mimi', isRunning: false, isGroup: false, lastMessageAt: transcript[0].timestampMs }],
      },
      sessions: { store: { getAgentDir: () => join(dir, 'host-data', 'agents', 'bot-1') } },
    },
    library: {
      getSandRootDir: () => join(dir, 'host-data'),
      getSandAgentsRootDir: () => join(dir, 'host-data', 'agents'),
    },
    dataDir: dir,
    stateDir: dir,
    clock: { now: () => nowMs, setTimeout, clearTimeout },
    readTranscriptTail: async () => transcript,
    runWake: async (_agentId, _prompt, opts) => {
      wakeCalls++;
      assert.equal(opts.isProactiveCheckIn, true);
      assert.equal(opts.skipPlainTextNudge, true);
      if (wakeReplyMode === 'send') {
        transcript.push({ id: `b-${wakeCalls}`, kind: 'send-message', message: { type: 'text', content: '嘿，想起你之前提过的计划啦' }, timestampMs: nowMs });
      }
      return 'delivered';
    },
  });
  t.after(() => engine.dispose());

  // 1. Silence-first pass: does not consume daily cap or increment unansweredCount
  await engine.scanOnce();
  assert.equal(wakeCalls, 1);
  assert.equal(engine.getBotStatus('bot-1').state.dailySentCount, 0);
  assert.equal(engine.getBotStatus('bot-1').persona.archetype, 'companion');

  // 2. Sent pass: increments dailySentCount & triggers backoffAfterUnanswered=1
  nowMs += 20 * 60_000;
  wakeReplyMode = 'send';
  await engine.scanOnce();
  assert.equal(wakeCalls, 2);
  assert.equal(engine.getBotStatus('bot-1').state.dailySentCount, 1);
  assert.equal(engine.getBotStatus('bot-1').state.backedOff, true);

  // 3. Backed off: next idle scan skips waking
  nowMs += 30 * 60_000;
  await engine.scanOnce();
  assert.equal(wakeCalls, 2);

  // 4. User replies -> resets unansweredCount, manual trigger works
  engine.noteUserTurn('bot-1');
  assert.equal(engine.getBotStatus('bot-1').state.backedOff, false);
  const manual = await engine.triggerNow('bot-1');
  assert.equal(manual.decision, 'sent');
  assert.equal(engine.getHistory({ agentId: 'bot-1' }).length, 3);
});

test('createTasksProactiveApi isolates multi-tenant bot access with 404', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rokbot-tp-api-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const api = createTasksProactiveApi({
    dataDir: dir,
    hostCall: async (_method, args) => {
      if (args.action === 'rokbot.task-progress.get') return { agentId: args.agentId, tasks: [] };
      return { ok: true, items: [] };
    },
    canAccessAgent: (userId, agentId) => userId === 'alice' && agentId === 'alice-bot',
    listAccessibleAgentIds: async (userId) => (userId === 'alice' ? ['alice-bot'] : []),
  });

  const runReq = async (path, userId) => {
    let statusCode = 0;
    let body = '';
    const res = {
      writeHead(code) { statusCode = code; },
      end(chunk) { body = String(chunk ?? ''); },
    };
    const req = { method: 'GET', url: path, headers: {} };
    try {
      await api.handleTasksAndProactive({ request: req, response: res, path, prefix: '/local', userId });
    } catch (err) {
      statusCode = err.statusCode ?? err.status ?? 500;
      body = err.message;
    }
    return { statusCode, body };
  };

  const ok = await runReq('/local/tasks/alice-bot', 'alice');
  assert.equal(ok.statusCode, 200);
  const denied = await runReq('/local/tasks/alice-bot', 'bob');
  assert.equal(denied.statusCode, 404);
});
