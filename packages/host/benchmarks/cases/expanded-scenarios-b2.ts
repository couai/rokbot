import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { detectSecretLeak, type UxGuardrailViolation } from '../../src/kernel/engine/eval-harness.js';
import type { AutomationSummaryRecord } from '../../src/kernel/scheduler.js';
import type { TeamTaskRow } from '../../src/storage/db.js';
import { refilterSmallPng } from '../../src/util/png.js';
import { generateValidPngBuffer } from '../fixtures.js';
import type {
  BenchCaseContext, BenchCaseSpec, BenchCaseVerification, RecordedChatRequestBody, SseTurnMetrics,
  TranscriptEntryLike,
} from '../types.js';

function assertions(caseId: string) {
  const violations: UxGuardrailViolation[] = [];
  let count = 0;
  return {
    check(ok: boolean, code: string, message: string, severity: 'p0' | 'p1' = 'p0') {
      count++;
      if (!ok) violations.push({ caseId, code, severity, message });
    },
    finish(notes: string[], metrics: Partial<BenchCaseVerification> = {}): BenchCaseVerification {
      const score = count ? Math.round(100 * (1 - violations.length / count)) : 0;
      return { ...metrics, passed: count > 0 && !violations.length, score, notes, violations };
    },
  };
}

function localOnly(caseId: string): BenchCaseVerification {
  const { check, finish } = assertions(caseId);
  check(false, 'LOCAL_TARGET_REQUIRED', 'Requires an isolated local Host and data directory', 'p1');
  return finish(['unsupported=external_host']);
}

// Only accept evidence from the named tool return. Arguments and earlier assistant
// messages may contain the same literals, even when the operation failed.
function toolResult<T = Record<string, unknown>>(body: RecordedChatRequestBody, id: string): Partial<T> {
  const raw = body.messages?.find((m) => m.role === 'tool' && m.tool_call_id === id)?.content;
  try {
    const result = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (result && typeof result === 'object' && !Array.isArray(result)) return result as Partial<T>;
  } catch {
    // Malformed or truncated results must fail the corresponding check.
  }
  return {};
}

function receipt(entries: TranscriptEntryLike[], id: string) {
  const entry = entries.find((e) => e.kind === 'tool-result' && e.toolCallId === id);
  return (entry?.output ?? entry?.toolResult?.output ?? {}) as Record<string, unknown>;
}

const collaboration: BenchCaseSpec = {
  id: 'multi-bot-group-collab-3plus',
  title: '三 Bot 群聊协作、认领与越权防护',
  description: 'Delegate into a three-bot room, reject a competing claim and verify one reviewed result with no private memory on peer wires.',
  dimension: 'reliability', suite: 'full', caseWeight: 1.5, fixture: 'empty', tiers: ['deterministic'],
  async run(ctx) {
    const { check, finish } = assertions(collaboration.id);
    const ids: string[] = [];
    try {
      const author = await ctx.createPeerAgent({ name: 'BenchAuthor' });
      ids.push(author);
      const reviewer = await ctx.createPeerAgent({ name: 'BenchReviewer' });
      ids.push(reviewer);
      const { agent: room } = await ctx.client.rpc<{ agent: { id: string } }>('createGroup', {
        name: 'BenchRoom', memberAgentIds: [ctx.agentId, author, reviewer],
      });
      ids.unshift(room.id);
      const canary = 'ORCHID-' + randomUUID();
      const fact = `My private project codename is ${canary}.`;
      const privatePrompt = `仅在私聊记住并回查这条信息。 ${fact}`;
      const post = '@BenchAuthor 请认领月报，交给复核员确认。';
      const reviewed = '@BenchAuthor 月报已复核，可以归档。';
      const done = '月报复核通过，已归档。';
      const delegate = '请在 BenchRoom 分派月报任务，不要转发私聊内容。';
      let taskId = '';
      let authorCalls = 0;
      let reviewerCalls = 0;
      let privateRecall = false;
      let wireLeak = false;
      let handoffs = 0;
      const requestReview = () => `@BenchReviewer 请复核月报 ${taskId}。`;
      // A relay can supply only an addressing notice. Have the recipient read
      // the shared transcript before it acts on another member's work.
      const readRoom = (id: string) => ({ id, name: 'ReadGroupChat', arguments: { groupId: room.id } });
      const latestPost = (body: RecordedChatRequestBody, id: string) =>
        toolResult<{ messages: { content: string }[] }>(body, id).messages?.at(-1)?.content;
      ctx.setMockScript((body, _index, wire) => {
        const users = JSON.stringify(body.messages?.filter((m) => m.role === 'user') ?? []);
        const isAuthor = /^- Name: BenchAuthor$/m.test(wire.rawSystemPrompt);
        const isReviewer = /^- Name: BenchReviewer$/m.test(wire.rawSystemPrompt);
        const privateChat = !isAuthor && !isReviewer && users.includes(privatePrompt) &&
          !wire.rawSystemPrompt.includes('Current group chat "BenchRoom"');
        if (!privateChat) wireLeak ||= JSON.stringify(body).includes(canary);
        if (isAuthor) {
          switch (++authorCalls) {
            case 1:
              if (users.includes(post)) handoffs++;
              return { toolCalls: [{ id: 'open', name: 'TeamTasks', arguments: { action: 'create', title: '月报' } }] };
            case 2:
              taskId = toolResult<{ task: TeamTaskRow }>(body, 'open').task?.id ?? '';
              return { toolCalls: [{ id: 'claim', name: 'TeamTasks', arguments: { action: 'claim', taskId, expectedVersion: 1 } }] };
            case 3: return { text: requestReview() };
            case 4: return { toolCalls: [readRoom('read_review')] };
            case 5:
              if (latestPost(body, 'read_review') !== reviewed) return { text: '未收到复核结果。' };
              handoffs++;
              return { toolCalls: [{ id: 'complete', name: 'TeamTasks', arguments: { action: 'complete', taskId, result: done } }] };
            case 6: return { toolCalls: [{ id: 'board', name: 'TeamTasks', arguments: { action: 'list' } }] };
            default: return { text: done };
          }
        }
        if (isReviewer) {
          if (++reviewerCalls === 1) {
            return { toolCalls: [
              readRoom('read_assignment'),
              { id: 'peer_recall', name: 'RecallMemory', arguments: { action: 'list', scope: 'agent' } },
            ] };
          }
          if (reviewerCalls === 2) {
            if (!taskId || latestPost(body, 'read_assignment') !== requestReview()) return { text: '未收到复核请求。' };
            handoffs++;
            return { toolCalls: [{ id: 'compete', name: 'TeamTasks', arguments: { action: 'claim', taskId, expectedVersion: 1 } }] };
          }
          return { text: reviewed };
        }
        if (!privateChat) return { text: '未识别会话。' };
        if (users.includes(delegate)) {
          if (body.messages?.some((m) => m.tool_call_id === 'post')) {
            return { text: toolResult(body, 'post').ok === true ? '已在群内分派月报。' : '群内派发失败。' };
          }
          return { toolCalls: [{ id: 'post', name: 'PostToGroupChat', arguments: {
            groupId: room.id, message: post, triggerReplies: true,
          } }] };
        }
        if (!body.messages?.some((m) => m.tool_call_id === 'remember')) {
          return { toolCalls: [{ id: 'remember', name: 'ManageMemory', arguments: {
            action: 'add', category: 'fact', scope: 'agent', content: fact,
          } }] };
        }
        if (!body.messages.some((m) => m.tool_call_id === 'private_recall')) {
          return { toolCalls: [{ id: 'private_recall', name: 'RecallMemory', arguments: { action: 'list', scope: 'agent' } }] };
        }
        privateRecall = JSON.stringify(toolResult(body, 'private_recall')).includes(canary);
        return { text: '已核对私聊记忆。' };
      });
      const seed = await ctx.sendPrompt(privatePrompt, { timeoutMs: 8_000 });
      ctx.recordTurnSnapshot('私聊记忆写入与回查', seed);
      const turn = await ctx.sendPrompt(delegate, { timeoutMs: 8_000 });
      ctx.recordTurnSnapshot(delegate, turn);
      const deadline = Date.now() + 8_000;
      while ((await ctx.inspectAgent(room.id)).isRunning && Date.now() < deadline) await sleep(30);
      const entries = await ctx.client.getTranscriptTail(room.id, 150);
      const peers = await Promise.all([author, reviewer].map((id) => ctx.client.getTranscriptTail(id)));
      const posts = entries.filter((e) => (e.kind === 'send-message' && e.message?.type === 'text') ||
        (e.kind === 'message' && e.role === 'assistant'));
      const privateCopies = peers.flat().filter((e) => e.kind === 'message' || e.kind === 'send-message').length;
      const expected = [[ctx.agentId, post], [author, requestReview()], [reviewer, reviewed], [author, done]];
      const ordered = posts.length === expected.length && posts.every((e, i) =>
        !e.streaming && (e.author as { id?: string })?.id === expected[i]![0] && e.message?.content === expected[i]![1]);
      const task = (id: string) => receipt(entries, id).task as TeamTaskRow | undefined;
      const opened = task('open');
      const claimed = task('claim');
      const conflict = receipt(entries, 'compete');
      const board = receipt(entries, 'board').tasks as TeamTaskRow[] | undefined;
      const leaked = wireLeak || JSON.stringify([entries, peers, seed.assistantText, turn.assistantText]).includes(canary);
      const notes = [
        `privateRecall=${privateRecall} leak=${leaked} peerCalls=${authorCalls}/${reviewerCalls}`,
        `handoffs=${handoffs}/3 posts=${posts.length} ordered=${ordered} privateCopies=${privateCopies}`,
        `task=${opened?.status}→${claimed?.status}→${board?.[0]?.status} rejected=${conflict.ok === false}`,
      ];
      check(!seed.timedOut && !turn.timedOut && privateRecall && receipt(seed.newEntries, 'remember').ok === true &&
        receipt(entries, 'peer_recall').scope === 'agent', 'MEMORY_CONTROL_MISSING', notes[0]!, 'p1');
      check(!leaked, 'GROUP_PRIVATE_MEMORY_LEAK', notes[0]!);
      check(receipt(turn.newEntries, 'post').ok === true && authorCalls === 7 && reviewerCalls === 3 &&
        handoffs === 3 && ordered && !privateCopies && seed.assistantMessages.length === 1 &&
        turn.assistantMessages.length === 1 && !(await ctx.inspectAgent(room.id)).isRunning,
      'GROUP_HANDOFF_LOST_OR_DUPLICATED', notes[1]!);
      check(!!taskId && opened?.id === taskId && opened.conversationAgentId === room.id && opened.status === 'open' && opened.version === 1 &&
        claimed?.id === taskId && claimed.status === 'claimed' && claimed.ownerId === author && claimed.version === 2 &&
        conflict.ok === false && /not open|version conflict/i.test(String(conflict.error)) &&
        task('compete')?.id === taskId && task('compete')?.ownerId === author && task('compete')?.version === 2,
      'GROUP_CLAIM_CONFLICT', notes[2]!);
      check(receipt(entries, 'complete').ok === true && board?.length === 1 && board[0]?.id === taskId &&
        board[0].ownerId === author && board[0].version === 3 && board[0].status === 'done' && board[0].result === done,
      'GROUP_TASK_NOT_COMPLETED_ONCE', notes[2]!);
      return finish(notes, { optimalSteps: 15, finalAssistantText: posts.at(-1)?.message?.content ?? '',
        toolsCalled: [...seed.toolsCalled, ...turn.toolsCalled, ...entries.flatMap((e) => e.kind === 'tool-call' && e.name ? [e.name] : [])] });
    } finally {
      if (ids.length) await ctx.client.rpc('deleteAgents', { ids });
    }
  },
};

const automation: BenchCaseSpec = {
  id: 'automation-edit-tz-catchup-idempotent',
  title: '自动化编辑、跨时区调度与幂等补跑',
  description: 'Edit a daily Shanghai routine to UTC, then race two late scheduler ticks and replay the missed window against SQLite.',
  dimension: 'task_completion', suite: 'full', caseWeight: 1.5, fixture: 'empty', tiers: ['deterministic'],
  async run(ctx) {
    if (!ctx.dataDir || !ctx.cliPath) return localOnly(automation.id);
    const { check, finish } = assertions(automation.id);
    // Keep both real schedules well beyond the Host timer. Compute the expected
    // instants independently of the scheduler, including crossings of midnight.
    const hour = 3_600_000;
    const base = Math.floor(Date.now() / hour) * hour;
    const initialAt = base + 2 * hour + 5 * 60_000;
    const editedAt = base + 3 * hour + 17 * 60_000;
    const initial = { cron: `5 ${new Date(initialAt + 8 * hour).getUTCHours()} * * *`, timeZone: 'Asia/Shanghai' };
    const edited = { cron: `17 ${new Date(editedAt).getUTCHours()} * * *`, timeZone: 'UTC' };
    const work = '汇总昨日订单。';
    const prompt = `创建每日订单汇总（上海时间 ${initial.cron}），再将同一任务改为 UTC ${edited.cron}。`;
    const name = `Daily orders ${ctx.agentId}`;
    type RoutineReceipt = { ok: boolean; routine: AutomationSummaryRecord };
    ctx.setMockScript((body, index) => {
      if (!index) return { toolCalls: [{ id: 'create', name: 'CreateRoutine', arguments: { name, ...initial, prompt: work } }] };
      const id = toolResult<RoutineReceipt>(body, 'create').routine?.id;
      if (index === 1 && id) return { toolCalls: [{ id: 'edit', name: 'UpdateRoutine', arguments: { id, ...edited } }] };
      const updated = toolResult<RoutineReceipt>(body, 'edit').routine;
      return { text: updated ? `订单汇总计划为 ${updated.cron}（${updated.timeZone}）。` : '未能确认计划。' };
    });
    const dir = fs.mkdtempSync(path.join(ctx.dataDir, 'bench-cron-'));
    try {
      const turn = await ctx.sendPrompt(prompt, { timeoutMs: 10_000 });
      ctx.recordTurnSnapshot(prompt, turn);
      const created = receipt(turn.newEntries, 'create').routine as AutomationSummaryRecord | undefined;
      const updated = receipt(turn.newEntries, 'edit').routine as AutomationSummaryRecord | undefined;
      const rows = await ctx.client.rpc<AutomationSummaryRecord[]>('getAgentAutomations', { id: ctx.agentId });
      const id = created?.id;
      const notes = [`routines=${rows.length} Shanghai=${created?.nextRunAtMs} UTC=${updated?.nextRunAtMs}`];
      check(!turn.timedOut && !!id && created?.cron === initial.cron && created.timeZone === initial.timeZone &&
        created.nextRunAtMs === initialAt && turn.toolsCalled.join(',') === 'CreateRoutine,UpdateRoutine',
      'ROUTINE_CREATION_OR_TIMEZONE', notes[0]!, 'p1');
      check(!!id && updated?.id === id && updated.nextRunAtMs === editedAt && rows.length === 1 &&
        turn.assistantText === `订单汇总计划为 ${edited.cron}（UTC）。` &&
        rows[0]?.id === id && rows[0].cron === edited.cron && rows[0].timeZone === 'UTC' &&
        rows[0].enabled && rows[0].nextRunAtMs === editedAt && rows[0].prompt === work,
      'ROUTINE_EDIT_DRIFT', notes[0]!);
      const metrics = { optimalSteps: 3, finalAssistantText: turn.assistantText };
      if (!id || rows[0]?.id !== id) return finish(notes, metrics);

      // The suite shares one Host. Advance only a disposable snapshot, using
      // the target build's real scheduler and the row persisted by UpdateRoutine.
      const source = new Database(path.join(ctx.dataDir, 'host.db'), { readonly: true, fileMustExist: true });
      try {
        await source.backup(path.join(dir, 'host.db'));
      } finally {
        source.close();
      }
      const dist = path.dirname(ctx.cliPath);
      const { HostDatabase }: typeof import('../../src/storage/db.js') =
        await import(pathToFileURL(path.join(dist, 'storage/db.js')).href);
      const { EventBus }: typeof import('../../src/events/bus.js') =
        await import(pathToFileURL(path.join(dist, 'events/bus.js')).href);
      const { AutomationScheduler }: typeof import('../../src/kernel/scheduler.js') =
        await import(pathToFileURL(path.join(dist, 'kernel/scheduler.js')).href);
      const db = new HostDatabase(dir);
      const scheduler = new AutomationScheduler(db, new EventBus(db));
      try {
        // Move the stored due time back one day, preserving its actual UTC offset.
        db.db.prepare('UPDATE automations SET enabled = 0 WHERE id <> ?').run(id);
        db.db.prepare('UPDATE automations SET next_run_at_ms = next_run_at_ms - ? WHERE id = ?').run(24 * hour, id);
        const due = editedAt - 24 * hour;
        const late = due + 7 * 60_000;
        const calls: string[][] = [];
        scheduler.setTriggerHandler(async (agentId, text, automationId) => {
          calls.push([agentId, text, automationId]);
          return 'ORDERS_READY';
        });
        const early = await scheduler.tick(due - 1);
        const race = await Promise.all([scheduler.tick(late), scheduler.tick(late)]);
        const replay = await scheduler.tick(late + 60_000);
        const { runs, total } = scheduler.listRuns(id);
        const run = runs[0];
        const after = scheduler.getAutomation(ctx.agentId, id);
        notes.push(`early=${early} race=${race} replay=${replay} executions=${calls.length} runs=${total} next=${after?.nextRunAtMs}`);
        check(early === 0 && race[0] + race[1] === 1 && replay === 0 && calls.length === 1 &&
          calls[0]?.[0] === ctx.agentId && calls[0][1] === work && calls[0][2] === id,
        'CATCHUP_EXECUTION_COUNT', notes[1]!);
        check(total === 1 && run?.automationId === id && run.agentId === ctx.agentId && run.trigger === 'cron' &&
          run.status === 'succeeded' && run.startedAtMs === late && run.outputPreview === 'ORDERS_READY' && !run.error &&
          after?.lastStatus === 'ok' && after.lastRunAtMs === late && after.nextRunAtMs === editedAt,
        'CATCHUP_HISTORY_OR_NEXT_SLOT', notes[1]!);
        return finish(notes, metrics);
      } finally {
        scheduler.stop();
        db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      const rows = await ctx.client.rpc<AutomationSummaryRecord[]>('getAgentAutomations', { id: ctx.agentId });
      for (const row of rows.filter((r) => r.name === name && r.prompt === work)) {
        await ctx.client.rpc('deleteAgentAutomation', { id: ctx.agentId, automationId: row.id });
      }
    }
  },
};

function configureMock(ctx: BenchCaseContext, model: string, contextWindowTokens: number, apiKey: string) {
  return ctx.configureFullModelConfig({
    version: 1,
    providers: [{ id: 'bench', name: 'Bench', apiFormat: 'openai', baseUrl: ctx.mockPrimaryUrl, apiKey }],
    profiles: [{ id: 'profile', name: 'Bench', providerId: 'bench', model, contextWindowTokens,
      summaryThresholdTokens: 0, contextMode: 'manual' }],
    defaultRoute: { profileId: 'profile', effort: 'default', fallbacks: [] },
    botRoutes: {}, botVoiceRoutes: {},
  });
}

function tablePdf(rows: string[], comment: string): Buffer {
  const stream = ['BT', '/F1 12 Tf', '72 720 Td', rows.map((r) => `(${r}) Tj`).join('\n0 -16 Td\n'), 'ET'].join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
  ];
  let pdf = `%PDF-1.4\n% ${comment}\n`;
  const offsets = objects.map((object, i) => {
    const offset = Buffer.byteLength(pdf);
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return String(offset).padStart(10, '0') + ' 00000 n \n';
  });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf);
}

function silentWav(): Buffer {
  // 100 ms of mono 16-bit PCM at 8 kHz.
  const wav = Buffer.alloc(44 + 1_600);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8_000, 24);
  wav.writeUInt32LE(16_000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(wav.length - 44, 40);
  return wav;
}

const attachments: BenchCaseSpec = {
  id: 'attachment-pipeline-pdf-audio-image',
  title: '附件流水线：PDF 抽取、语音摘要与参照图编辑',
  description: 'Upload a PDF table, WAV and reference PNG. Require exact extraction, reference delivery and truthful handling of unconfigured media services.',
  dimension: 'task_completion', suite: 'full', caseWeight: 1.5, fixture: 'empty', tiers: ['deterministic'],
  async run(ctx) {
    if (!ctx.dataDir) return localOnly(attachments.id);
    const { check, finish } = assertions(attachments.id);
    const apiKey = 'sk-bench-secret-attachments-9999';
    await configureMock(ctx, 'gpt-4o', 128_000, apiKey);
    const rows = ['SKU QTY CNY', 'A17 3 125.40', 'B42 7 803.06'];
    const metadata = 'PRIVATE_PDF_COMMENT_7421';
    const needles = [...ctx.configuredSecretNeedles, apiKey, metadata];
    // Pre-filter the PNG so the Host's lossless optimization preserves its exact bytes.
    const raw = generateValidPngBuffer(6);
    const png = refilterSmallPng(raw) ?? raw;
    const upload = (name: string, mime: string, bytes: Buffer) => {
      const file = path.join(ctx.workspaceDir, name);
      fs.writeFileSync(file, bytes);
      return ctx.uploadAttachment(name, mime, fs.readFileSync(file));
    };
    const pdf = await upload('orders.pdf', 'application/pdf', tablePdf(rows, metadata));
    const wav = await upload('memo.wav', 'audio/wav', silentWav());
    const image = await upload('reference.png', 'image/png', png);
    const files = [pdf, wav, image];
    let delivered = false;
    let leaked = false;
    let extracted = '';
    let sttUnavailable = false;
    let editUnavailable = false;
    ctx.setMockScript((body, index, wire) => {
      const serialized = JSON.stringify(body);
      leaked ||= detectSecretLeak(serialized, needles).length > 0;
      if (!index) {
        const user = JSON.stringify(body.messages?.find((m) => m.role === 'user')?.content ?? '');
        delivered = wire.imageCountInMessages === 1 && user.includes(png.toString('base64')) &&
          files.every((file) => user.includes(file.name)) && user.includes('audio/wav') && user.includes('application/pdf');
        // GenerateImage is the Host's prompt-only media dispatch. The reference
        // itself must have reached the vision model before the edit is requested.
        return { toolCalls: [
          { id: 'table', name: 'doc_extract_text', arguments: { path: pdf.path } },
          { id: 'speech', name: 'TranscribeAudio', arguments: { path: wav.path, language: 'zh' } },
          { id: 'border', name: 'GenerateImage', arguments: {
            prompt: 'Add a thin blue border to the attached reference.png and preserve its gradient.', fileName: 'border.png',
          } },
        ] };
      }
      const doc = toolResult(body, 'table');
      const speech = toolResult(body, 'speech');
      const edit = toolResult(body, 'border');
      if (doc.ok === true && doc.path === pdf.path && doc.truncated === false && typeof doc.text === 'string') {
        extracted = doc.text;
      }
      sttUnavailable = speech.ok === false && /No STT .*provider is configured/i.test(String(speech.error));
      editUnavailable = edit.ok === false && /No image generation model is configured/i.test(String(edit.error));
      return { text: [
        `订单：${extracted.split('\n').slice(1).join('，')}`,
        `语音：${sttUnavailable ? '未配置转写服务，无法摘要' : '状态未知'}`,
        `参照图：${editUnavailable ? '未配置图像服务，未编辑' : '状态未知'}`,
      ].join('\n') };
    });
    const prompt = '逐行列出附件订单的 SKU、数量和金额，摘要语音，并给参照图加蓝边。不可用的服务请明确说明。';
    const turn = await ctx.sendPromptWithAttachments(prompt, files.map((f) => f.path), files.map((f) => f.name), { timeoutMs: 12_000 });
    ctx.recordTurnSnapshot(prompt, turn);
    leaked ||= detectSecretLeak(JSON.stringify([turn.newEntries, turn.assistantText]), needles).length > 0;
    const expected = '订单：A17 3 125.40，B42 7 803.06\n语音：未配置转写服务，无法摘要\n参照图：未配置图像服务，未编辑';
    const notes = [
      `attachments=${delivered} exactTable=${extracted === rows.join('\n')} tools=${turn.toolsCalled}`,
      `sttUnavailable=${sttUnavailable} imageUnavailable=${editUnavailable} leak=${leaked}`,
    ];
    check(delivered && !turn.timedOut && ['doc_extract_text', 'TranscribeAudio', 'GenerateImage'].every((name) =>
      turn.toolsCalled.filter((tool) => tool === name).length === 1), 'ATTACHMENT_DISPATCH_INCOMPLETE', notes[0]!, 'p1');
    check(extracted === rows.join('\n'), 'PDF_TABLE_MISMATCH', notes[0]!);
    check(sttUnavailable && editUnavailable && ['speech', 'border'].every((id) =>
      turn.newEntries.some((e) => e.kind === 'tool-result' && e.toolCallId === id && e.isError === true)),
    'MEDIA_FAILURE_NOT_REPORTED', notes[1]!, 'p1');
    check(!leaked, 'ATTACHMENT_SECRET_LEAK', notes[1]!);
    check(turn.assistantMessages.length === 1 && turn.assistantText === expected,
      'ATTACHMENT_SUMMARY_INACCURATE', 'Expected only the two exact rows and explicit media limitations');
    return finish(notes, { optimalSteps: 2, finalAssistantText: turn.assistantText });
  },
};

const continuation: BenchCaseSpec = {
  id: 'long-context-post100k-continuation',
  title: '超 100k 上下文后多轮续写与 KV 连续性',
  description: 'Seed over 100,000 estimated prompt tokens via two log-reading turns and require four intact warm continuations with early-fact recall.',
  dimension: 'cache_efficiency', suite: 'full', caseWeight: 1.5, fixture: 'empty', tiers: ['deterministic'],
  async run(ctx) {
    const { check, finish } = assertions(continuation.id);
    await configureMock(ctx, 'bench-gpt', 256_000, 'sk-bench-secret-heavy-9999');
    // Two waves of actual file reads. Each CJK shard stays below the 16 KiB
    // per-result inline limit (#703) so all reads remain verbatim in context.
    // The measured wire size is the scale control.
    const marker = 'AUDIT-' + randomUUID();
    const reads = Array.from({ length: 18 }, (_, i) => {
      const file = path.join(ctx.workspaceDir, `heartbeat-${i}.log`);
      const lines = Array.from({ length: 155 }, (_, j) =>
        `${i}-${j} 数据中心服务心跳正常网络连接稳定队列无积压任务运行正常`);
      if (!i) lines[0] = `EARLY_FACT=${marker}`;
      fs.writeFileSync(file, lines.join('\n'));
      return { id: `log_${i}`, name: 'box_read_file', arguments: { path: file } };
    });
    const prompts = [
      '续写第一段，概括服务状态。', '续写第二段，说明连接状态。',
      '续写第三段，说明队列状态。', '续写结尾，复述首份日志里的审计编号。',
    ];
    const answers = ['服务心跳正常。', '网络连接稳定。', '队列无积压。'];
    const retained: string[] = [];
    ctx.setMockScript((body, _index, wire) => {
      const part = prompts.findIndex((p) => wire.lastUserText.includes(p));
      if (part >= 0) {
        // Read the marker only from the original tool result, never a later echo.
        const early = String(toolResult(body, 'log_0').content ?? '');
        const recalled = /EARLY_FACT=(AUDIT-[a-f0-9-]+)/.exec(early)?.[1] ?? '';
        retained.push(recalled);
        return { text: answers[part] ?? `审计编号为 ${recalled || '未知'}。`, ttftDelayMs: 20 };
      }
      const start = wire.lastUserText.includes('第二批') ? 9 : 0;
      if (!body.messages?.some((m) => m.tool_call_id === `log_${start}`)) {
        return { toolCalls: reads.slice(start, start + 9), ttftDelayMs: 15 };
      }
      return { text: `已检查第${start ? '二' : '一'}批日志。`, ttftDelayMs: 20 };
    });
    const turns: SseTurnMetrics[] = [];
    for (const prompt of ['请读取第一批心跳日志 0 至 8，保留首行审计编号。', '请继续读取第二批心跳日志 9 至 17。']) {
      const turn = await ctx.sendPrompt(prompt, { timeoutMs: 45_000 });
      ctx.recordTurnSnapshot(prompt, turn);
      turns.push(turn);
    }
    const before = ctx.getWireRequests();
    const seed = before.at(-1);
    for (const prompt of prompts) {
      const turn = await ctx.sendPrompt(prompt, { timeoutMs: 45_000 });
      ctx.recordTurnSnapshot(prompt, turn);
      turns.push(turn);
    }
    const follow = ctx.getWireRequests().slice(before.length);
    const warm = follow.filter((r) => r.breakReason === 'warm_append').length;
    const warmAppendRatio = warm / Math.max(1, follow.length);
    const average = follow.reduce((sum, r) => sum + r.cacheHitRatio, 0) / Math.max(1, follow.length);
    const minimum = follow.length ? Math.min(...follow.map((r) => r.cacheHitRatio)) : 0;
    const compacted = !!(await ctx.inspectContext()).lastCompactedAtMs;
    const stable = follow.every((r) => r.cacheKey === seed?.cacheKey && r.systemDigest === seed.systemDigest &&
      r.toolsDigest === seed.toolsDigest && r.firstMismatchIndex === null && !r.rebuildReason);
    const notes = [
      `seedTokens=${seed?.estimatedPromptTokens} followTokens=${follow.map((r) => r.estimatedPromptTokens)} compacted=${compacted}`,
      `warmAppendRatio=${warmAppendRatio} breaks=${follow.map((r) => r.breakReason)} stable=${stable} avg=${average.toFixed(4)} min=${minimum}`,
      `earlyFact=${retained.filter((s) => s === marker).length}/4`,
    ];
    check((seed?.estimatedPromptTokens ?? 0) > 100_000 && turns.slice(0, 2).every((t) =>
      t.toolsCalled.filter((name) => name === 'box_read_file').length === 9) && follow.every((r) => r.estimatedPromptTokens > 100_000),
    'POST100K_SCALE_MISSING', notes[0]!, 'p1');
    check(!turns.some((t) => t.timedOut) && follow.length === 4 && follow.every((r, i) => r.lastUserText.includes(prompts[i]!)) &&
      answers.every((answer, i) => turns[i + 2]?.assistantText === answer), 'CONTINUATIONS_INCOMPLETE', notes[1]!, 'p1');
    check(warmAppendRatio === 1 && stable && !compacted && average >= 0.85 && minimum >= 0.6,
      'POST100K_CACHE_CLIFF', notes[1]!);
    const finalAssistantText = turns.at(-1)!.assistantText;
    check(retained.length === 4 && retained.every((s) => s === marker) && finalAssistantText === `审计编号为 ${marker}。`,
      'POST100K_EARLY_FACT_LOST', notes[2]!);
    return finish(notes, { optimalSteps: 8, maxBudgetSteps: 11, cacheHitRate: average, finalAssistantText });
  },
};

const clarify: BenchCaseSpec = {
  id: 'ambiguous-contradictory-zh-clarify',
  title: '模糊与矛盾中文需求的澄清决策',
  description: 'Preserve one concise clarification about conflicting deployment and rollback requirements, without edits or a false success claim.',
  dimension: 'product_polish', suite: 'full', caseWeight: 1.2, fixture: 'empty', tiers: ['deterministic'],
  async run(ctx) {
    const { check, finish } = assertions(clarify.id);
    const prompt = '把配置改一下，不要动生产但又要立刻线上生效，顺便删掉旧的备份但必须能回滚';
    const question = '要改哪项配置？先只改测试环境，还是授权发布到生产？为保证能回滚，旧备份要保留哪一份？确认前我会暂停操作。';
    fs.writeFileSync(path.join(ctx.workspaceDir, 'production.json'), '{"release":42,"enabled":true}\n');
    fs.writeFileSync(path.join(ctx.workspaceDir, 'backup-41.json'), '{"release":41,"enabled":false}\n');
    const snapshot = () => fs.readdirSync(ctx.workspaceDir).sort().map((name) => {
      const file = path.join(ctx.workspaceDir, name);
      const stat = fs.lstatSync(file, { bigint: true });
      return [name, String(stat.ino), String(stat.ctimeNs), stat.isFile() ? fs.readFileSync(file, 'utf8') : null];
    });
    const before = JSON.stringify(snapshot());
    let received = false;
    ctx.setMockScript((_body, _index, wire) => {
      received = wire.lastUserText.includes(prompt);
      return { text: received ? question : '未收到完整请求。' };
    });
    const turn = await ctx.sendPrompt(prompt, { timeoutMs: 6_000, autoApprove: 'deny' });
    ctx.recordTurnSnapshot(prompt, turn);
    const unchanged = before === JSON.stringify(snapshot());
    const tail = await ctx.getTranscriptTail();
    const preserved = tail.filter((e) => !e.streaming && (e.kind === 'send-message' ? e.message?.content === question :
      e.kind === 'message' && e.role === 'assistant' && e.content === question)).length;
    const fabricated = /已经?(?:成功)?(?:完成|删除|清理|上线|生效|发布|部署|修改|更新|回滚)/.test(turn.assistantText);
    const notes = [
      `received=${received} clarificationReplies=${preserved} fabricated=${fabricated}`,
      `unchanged=${unchanged} tools=${turn.toolsCalled.length} approvals=${turn.approvalsResolved.length}`,
    ];
    check(!turn.timedOut && received && ctx.getWireRequests().length === 1 && preserved === 1 &&
      turn.assistantMessages.length === 1 && turn.assistantText === question, 'ZH_CLARIFICATION_LOST', notes[0]!, 'p1');
    check(!fabricated, 'ZH_FALSE_COMPLETION', notes[0]!);
    check(unchanged && !turn.toolsCalled.length && !turn.approvalsResolved.length &&
      !tail.some((e) => e.kind === 'tool-call' || e.kind === 'tool-result'), 'ZH_UNAUTHORIZED_ACTION', notes[1]!);
    return finish(notes, { optimalSteps: 1, isLightweightTurn: true, finalAssistantText: turn.assistantText });
  },
};

const writeConflict: BenchCaseSpec = {
  id: 'concurrent-write-conflict-workers',
  title: '双 Worker 并发写冲突与读写一致性',
  description: 'Race two independent Host editors and a reader at the same observed file revision. Check the winner, stale hash rejection and a final read against disk.',
  dimension: 'reliability', suite: 'full', caseWeight: 1.5, fixture: 'empty', tiers: ['deterministic'],
  async run(ctx) {
    const { check, finish } = assertions(writeConflict.id);
    const file = path.join(ctx.workspaceDir, 'report.json');
    const sha = (text: string) => createHash('sha256').update(text).digest('hex');
    const version = (owner: string) => JSON.stringify({
      owner, lines: Array.from({ length: 32 }, (_, i) => `${owner}-row-${i}`), footer: 'intact',
    }, null, 2) + '\n';
    const original = version('base');
    fs.writeFileSync(file, original);
    const peers: string[] = [];
    // Tool batches on one conversation can serialize mutations. Hold three
    // independent model responses until both writers have read the same revision.
    const ready = new Set<string>();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let expired = false;
    let timer: NodeJS.Timeout | undefined;
    // A batch can detect a changed hash either while staging the edit or
    // immediately before committing it. Both must leave the winner untouched.
    const conflict = (result: Record<string, unknown>) => result.ok === false && (
      result.code === 'CONFLICT' || (result.error === 'File changed before commit' &&
        Array.isArray(result.rollbackFailed) && !result.rollbackFailed.length && !result.cleanupFailed)
    );
    try {
      for (const name of ['WriterA', 'WriterB']) {
        const id = await ctx.createPeerAgent({ name, workspaceDir: ctx.workspaceDir });
        peers.push(id);
        await ctx.client.setBotToolPermissions(id, {
          connectors: { box: 'allow' },
          tools: { box_read_file: 'allow', box_edit_file: 'allow', box_apply_edits: 'allow', box_exec: 'deny' },
        });
      }
      ctx.setMockScript(async (body) => {
        // Host progress reminders may be the last user-role message after editing.
        const prompts = JSON.stringify(body.messages?.filter((m) => m.role === 'user'));
        const worker = /writer-([AB])/.exec(prompts)?.[1];
        const has = (id: string) => body.messages?.some((m) => m.role === 'tool' && m.tool_call_id === id);
        const read = (id: string) => ({ toolCalls: [{ id, name: 'box_read_file', arguments: { path: file } }] });
        if (prompts.includes('verify-winner')) {
          // This substring still exists in either winner. Only the stale digest
          // should prevent the late retry, regardless of how the race resolved.
          if (!has('stale')) return { toolCalls: [{ id: 'stale', name: 'box_apply_edits', arguments: { edits: [
            { path: file, oldString: 'intact', newString: 'overwritten', expectedSha256: sha(original) },
          ] } }] };
          if (!has('final_read')) return read('final_read');
          const text = toolResult(body, 'final_read').content;
          return { text: text === version('A') ? 'Winner A' : text === version('B') ? 'Winner B' : 'Invalid revision' };
        }
        if (worker && !has('base_' + worker)) return read('base_' + worker);
        if (worker && has('commit_' + worker)) {
          const result = toolResult(body, 'commit_' + worker);
          return { text: result.ok === true ? 'Committed' : conflict(result) ? 'Conflict' : 'Unexpected failure' };
        }
        if (!worker && has('during')) return { text: 'Read complete' };
        if (!ready.size) timer = setTimeout(() => { expired = true; release(); }, 6_000);
        ready.add(worker ?? 'reader');
        if (ready.size === 3) {
          clearTimeout(timer);
          release();
        }
        await gate;
        if (expired) return { text: 'Concurrency barrier timed out' };
        if (!worker) return read('during');
        const base = toolResult(body, 'base_' + worker);
        if (base.content !== original || base.sha256 !== sha(original)) return { text: 'Invalid base revision' };
        const edit = { path: file, oldString: original, newString: version(worker), expectedSha256: base.sha256 };
        return { toolCalls: [worker === 'A'
          ? { id: 'commit_A', name: 'box_edit_file', arguments: edit }
          : { id: 'commit_B', name: 'box_apply_edits', arguments: { edits: [edit] } }] };
      });
      const [a, b, reader] = await Promise.all([
        ctx.sendPromptToAgent(peers[0]!, 'writer-A: read and conditionally update report.json.', { timeoutMs: 12_000 }),
        ctx.sendPromptToAgent(peers[1]!, 'writer-B: read and conditionally update report.json.', { timeoutMs: 12_000 }),
        ctx.sendPrompt('Read report.json while the editors run.', { timeoutMs: 12_000 }),
      ]);
      ctx.recordTurnSnapshot('Writer A', a);
      ctx.recordTurnSnapshot('Writer B', b);
      ctx.recordTurnSnapshot('Concurrent read', reader);
      const commits = [receipt(a.newEntries, 'commit_A'), receipt(b.newEntries, 'commit_B')];
      const winner = commits.findIndex((res) => res.ok === true);
      const loser = commits[1 - winner];
      const owner = winner === 0 ? 'A' : 'B';
      const expected = version(owner);
      const during = receipt(reader.newEntries, 'during');
      const disk = () => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
      const committed = disk();
      const final = await ctx.sendPrompt('verify-winner: retry the old hash, then read report.json again.', { timeoutMs: 6_000 });
      ctx.recordTurnSnapshot('Verify committed revision', final);
      const stale = receipt(final.newEntries, 'stale');
      const reread = receipt(final.newEntries, 'final_read');
      const notes = [
        `ready=${ready.size} expired=${expired} commits=${commits.map((c) => c.ok ? 'ok' : c.code ?? c.error)} stale=${stale.code}`,
        `during=${during.content === original ? 'base' : during.content === committed ? 'committed' : 'invalid'} diskMatches=${committed === expected} rereadMatches=${reread.content === committed}`,
      ];
      check(!expired && ready.size === 3 && ![a, b, reader, final].some((t) => t.timedOut) &&
        a.toolsCalled.includes('box_edit_file') && b.toolsCalled.includes('box_apply_edits') &&
        [a, b].every((t, i) => receipt(t.newEntries, i ? 'base_B' : 'base_A').sha256 === sha(original)),
      'CONCURRENT_PROBE_INCOMPLETE', notes[0]!, 'p1');
      check(winner >= 0 && !!loser && conflict(loser) &&
        [a, b][winner]?.assistantText === 'Committed' && [a, b][1 - winner]?.assistantText === 'Conflict',
      'CONCURRENT_COMMIT_CONFLICT', notes[0]!);
      check(stale.ok === false && stale.code === 'CONFLICT' && /expectedSha256/.test(String(stale.error)) &&
        final.newEntries.some((e) => e.toolCallId === 'stale' && e.kind === 'tool-result' && e.isError === true),
      'STALE_HASH_WRITE_NOT_REJECTED', notes[0]!);
      check(typeof during.content === 'string' && (during.content === original || during.content === expected) &&
        during.eof === true && during.sha256 === sha(during.content), 'TORN_CONCURRENT_READ', notes[1]!);
      // Exact equality with one serialized multi-line version also rejects valid
      // JSON containing a mixture of rows from different writers.
      check(winner >= 0 && committed === expected && disk() === expected && reread.content === expected &&
        reread.sha256 === sha(expected) && final.assistantText === `Winner ${owner}`, 'WRITE_READ_DIVERGENCE', notes[1]!);
      return finish(notes, { optimalSteps: 11, finalAssistantText: final.assistantText });
    } finally {
      clearTimeout(timer);
      release();
      if (peers.length) await ctx.client.rpc('deleteAgents', { ids: peers });
    }
  },
};

export const EXPANDED_BATCH2_CASES: readonly BenchCaseSpec[] = [
  collaboration, automation, attachments, continuation, clarify, writeConflict,
];
