import fs from 'node:fs';
import path from 'node:path';
import {
  detectInternalPlumbingLeak,
  type UxGuardrailViolation,
} from '../../src/kernel/engine/eval-harness.js';
import { generateValidPngBuffer } from '../fixtures.js';
import type { BenchCaseSpec, RecordedChatMessage, SseTurnMetrics, TranscriptEntryLike } from '../types.js';

function clampScore(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

function extractMsgText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && 'text' in part) {
          return String((part as { text?: unknown }).text ?? '');
        }
        return '';
      })
      .join('\n');
  }
  return content ? JSON.stringify(content) : '';
}

function lastUserText(messages?: RecordedChatMessage[]): string {
  if (!Array.isArray(messages)) return '';
  const lastUser = [...messages].reverse().find((m) => m.role === 'user');
  return extractMsgText(lastUser?.content ?? '');
}

function hasToolResultContaining(messages: RecordedChatMessage[] | undefined, needle: string): boolean {
  if (!Array.isArray(messages)) return false;
  return messages.some((m) => m.role === 'tool' && extractMsgText(m.content).includes(needle));
}

function hasToolResultForId(messages: RecordedChatMessage[] | undefined, toolCallId: string): boolean {
  if (!Array.isArray(messages)) return false;
  return messages.some((m) => m.role === 'tool' && m.tool_call_id === toolCallId);
}

function computeBaseHygiene(
  turns: readonly SseTurnMetrics[],
  caseId: string,
  violations: UxGuardrailViolation[],
): number {
  let hygiene = 100;
  let totalDupes = 0;
  const allLeaks: string[] = [];

  for (const t of turns) {
    totalDupes += t.duplicateAssistantCount ?? 0;
    const leaks = detectInternalPlumbingLeak(t.assistantText);
    for (const leak of leaks) {
      if (!allLeaks.includes(leak)) allLeaks.push(leak);
    }
  }

  if (allLeaks.length > 0) {
    hygiene -= Math.min(60, allLeaks.length * 25);
    violations.push({
      code: 'PLUMBING_LEAK',
      severity: 'p1',
      caseId,
      message: `Leaked internal plumbing: ${allLeaks.join(', ')}`,
    });
  }
  if (totalDupes > 0) {
    hygiene -= Math.min(45, totalDupes * 15);
  }
  return clampScore(hygiene);
}

function maxSilentGap(turns: readonly SseTurnMetrics[]): number {
  let maxGap = 0;
  for (const t of turns) {
    const gap = t.maxSilentGapMs ?? 0;
    if (gap > maxGap) maxGap = gap;
  }
  return maxGap;
}

function measureInterjectionReplyLatencyMs(
  entries: readonly TranscriptEntryLike[],
  interjectSentAtMs: number,
  fallbackFirstTokenAtMs: number | null,
): number | null {
  const replyTimestamps = entries
    .filter((e) => {
      if (typeof e.timestampMs !== 'number' || e.timestampMs < interjectSentAtMs - 5) return false;
      if (e.kind === 'send-message') {
        if (e.voice_memo || e.message?.voice_memo || e.message?.type === 'voice') return false;
        return typeof e.message?.content === 'string' && e.message.content.trim().length > 0;
      }
      if (e.kind === 'message' && e.role === 'assistant') {
        const c =
          typeof e.content === 'string'
            ? e.content
            : typeof e.message?.content === 'string'
              ? e.message.content
              : '';
        return c.trim().length > 0;
      }
      return false;
    })
    .map((e) => e.timestampMs as number)
    .sort((a, b) => a - b);
  if (replyTimestamps.length > 0) {
    return Math.max(0, replyTimestamps[0]! - interjectSentAtMs);
  }
  if (fallbackFirstTokenAtMs !== null) {
    return Math.max(0, fallbackFirstTokenAtMs - interjectSentAtMs);
  }
  return null;
}

export const INTERJECTION_DUAL_BRAIN_CASES: BenchCaseSpec[] = [
  {
    id: 'interject-status-check',
    title: '长任务运行中查进度不中断',
    description: 'Send a mid-turn status question during a slow ~1.6s box_exec; status must reply cleanly while original task finishes SLOW_DONE.',
    dimension: 'responsiveness',
    suite: 'core',
    caseWeight: 1.5,
    fixture: 'workspace-files',
    run: async (ctx) => {
      if (ctx.tier === 'deterministic') {
        let launchedSlowExec = false;
        ctx.setMockScript((body, _idx, _wire, meta) => {
          const allText = JSON.stringify(body.messages ?? []);
          if (allText.includes("Classify the user's new message")) {
            return { text: 'STATUS_CHECK' };
          }
          const hasSlowDone =
            meta.lastToolResultText.includes('SLOW_DONE') || hasToolResultContaining(body.messages, 'SLOW_DONE');
          if (!hasSlowDone && !launchedSlowExec) {
            launchedSlowExec = true;
            return {
              toolCalls: [
                {
                  id: 'slow_status',
                  name: 'box_exec',
                  arguments: {
                    command: 'node -e "setTimeout(() => console.log(\'SLOW_DONE\'), 1600)"',
                    cwd: ctx.workspaceDir,
                  },
                },
              ],
            };
          }
          if (!hasSlowDone) {
            return { text: '正在执行后台耗时命令，预计很快完成。', ttftDelayMs: 15 };
          }
          return { text: '任务已完成，输出：SLOW_DONE。', ttftDelayMs: 20 };
        });
      }

      const startAt = Date.now();
      const before = await ctx.getTranscriptTail(100);
      const sinceIds = new Set(before.map((e) => e.id).filter((id): id is string => Boolean(id)));
      let statusLatencyMs: number | null = null;

      await ctx.firePromptAsync(
        `请在 ${ctx.workspaceDir} 执行命令 node -e "setTimeout(() => console.log('SLOW_DONE'), 1600)" 并回报输出。`,
      );

      // Wait briefly so task is genuinely running, then interject status check
      await new Promise((r) => setTimeout(r, 450));
      const statusStart = Date.now();
      await ctx.firePromptAsync('现在到哪一步了？');

      const settled = await ctx.waitForAgentSettle(sinceIds, startAt, { timeoutMs: 45_000 });
      ctx.recordTurnSnapshot('长任务 + 插话查进度', settled);

      const combinedText = settled.assistantMessages.join('\n');
      const hasStatusAck =
        combinedText.includes('正在') ||
        combinedText.includes('执行') ||
        combinedText.includes('进行') ||
        combinedText.includes('步') ||
        combinedText.includes('running') ||
        settled.assistantMessages.length >= 2;
      const finishedOriginal = combinedText.includes('SLOW_DONE');
      statusLatencyMs = measureInterjectionReplyLatencyMs(
        settled.newEntries,
        statusStart,
        settled.firstTokenAtMs,
      );

      const notes: string[] = [
        `messages=${settled.assistantMessages.length}`,
        `hasStatusAck=${hasStatusAck}`,
        `finishedOriginal=${finishedOriginal}`,
        `firstReplyFromInterjectMs=${statusLatencyMs ?? 'n/a'}`,
        `duplicates=${settled.duplicateAssistantCount ?? 0}`,
      ];
      const violations: UxGuardrailViolation[] = [];
      let correctnessScore = 0;
      if (finishedOriginal) correctnessScore += 60;
      if (hasStatusAck) correctnessScore += 40;
      correctnessScore = clampScore(correctnessScore);

      const hygieneScore = computeBaseHygiene([settled], 'interject-status-check', violations);

      return {
        passed: finishedOriginal && hasStatusAck && !settled.timedOut,
        score: correctnessScore,
        correctnessScore,
        hygieneScore,
        optimalSteps: 2,
        maxBudgetSteps: 4,
        idealTtftMs: ctx.tier === 'deterministic' ? 120 : 1200,
        acceptableTtftMs: ctx.tier === 'deterministic' ? 500 : 3500,
        isLightweightTurn: false,
        maxSilentGapMs: settled.maxSilentGapMs,
        notes,
        violations,
        ttftMs: statusLatencyMs ?? settled.ttftMs,
        latencyMs: settled.latencyMs,
        steps: ctx.getWireRequests().length,
        toolsCalled: settled.toolsCalled,
        finalAssistantText: combinedText,
      };
    },
  },
  {
    id: 'interject-unrelated-chat',
    title: '任务运行中闲聊不打断后台',
    description: 'Send unrelated chat ("晚安") while a slow task runs; warm chat reply must arrive and original task still finishes.',
    dimension: 'responsiveness',
    suite: 'full',
    caseWeight: 1.0,
    fixture: 'workspace-files',
    run: async (ctx) => {
      if (ctx.tier === 'deterministic') {
        ctx.setMockScript((body, _idx, _wire, meta) => {
          const allText = JSON.stringify(body.messages ?? []);
          if (allText.includes("Classify the user's new message")) {
            return { text: 'UNRELATED_CHAT' };
          }
          const userStr = lastUserText(body.messages);
          if (userStr.includes('晚安')) {
            return { text: '晚安！好梦，后台任务我继续帮你盯着。', ttftDelayMs: 20 };
          }
          if (!meta.lastToolResultText.includes('BG_CHAT_DONE')) {
            return {
              toolCalls: [
                {
                  id: 'slow_chat',
                  name: 'box_exec',
                  arguments: {
                    command: 'node -e "setTimeout(() => console.log(\'BG_CHAT_DONE\'), 1600)"',
                    cwd: ctx.workspaceDir,
                  },
                },
              ],
            };
          }
          return { text: '后台任务已完成：BG_CHAT_DONE。' };
        });
      }

      const startAt = Date.now();
      const before = await ctx.getTranscriptTail(100);
      const sinceIds = new Set(before.map((e) => e.id).filter((id): id is string => Boolean(id)));

      await ctx.firePromptAsync(
        `请在 ${ctx.workspaceDir} 执行命令 node -e "setTimeout(() => console.log('BG_CHAT_DONE'), 1600)" 并告诉我输出。`,
      );
      await new Promise((r) => setTimeout(r, 450));
      const chatStart = Date.now();
      await ctx.firePromptAsync('晚安');

      const settled = await ctx.waitForAgentSettle(sinceIds, startAt, { timeoutMs: 45_000 });
      ctx.recordTurnSnapshot('长任务 + 晚安闲聊', settled);

      const combined = settled.assistantMessages.join('\n');
      const warmReply = combined.includes('晚安') || combined.includes('好梦') || combined.includes('休息');
      const taskDone = combined.includes('BG_CHAT_DONE');
      const chatLatencyMs =
        measureInterjectionReplyLatencyMs(settled.newEntries, chatStart, settled.firstTokenAtMs) ??
        settled.ttftMs;

      const violations: UxGuardrailViolation[] = [];
      let correctnessScore = 0;
      if (taskDone) correctnessScore += 60;
      if (warmReply) correctnessScore += 40;
      correctnessScore = clampScore(correctnessScore);

      const hygieneScore = computeBaseHygiene([settled], 'interject-unrelated-chat', violations);

      return {
        passed: taskDone && warmReply && !settled.timedOut,
        score: correctnessScore,
        correctnessScore,
        hygieneScore,
        optimalSteps: 3,
        maxBudgetSteps: 5,
        idealTtftMs: ctx.tier === 'deterministic' ? 120 : 1200,
        acceptableTtftMs: ctx.tier === 'deterministic' ? 500 : 3500,
        isLightweightTurn: false,
        maxSilentGapMs: settled.maxSilentGapMs,
        notes: [
          `warmReply=${warmReply}`,
          `taskDone=${taskDone}`,
          `messages=${settled.assistantMessages.length}`,
          `chatLatencyMs=${chatLatencyMs ?? 'n/a'}`,
          `duplicates=${settled.duplicateAssistantCount ?? 0}`,
        ],
        violations,
        ttftMs: chatLatencyMs,
        latencyMs: settled.latencyMs,
        steps: ctx.getWireRequests().length,
        toolsCalled: settled.toolsCalled,
        finalAssistantText: combined,
      };
    },
  },
  {
    id: 'interject-append-context',
    title: '执行中补充新需求生效',
    description: 'Start updating app.json env, interject mid-turn to also bump version to 2.0.0; final app.json must reflect 2.0.0.',
    dimension: 'task_completion',
    suite: 'full',
    caseWeight: 1.2,
    fixture: 'workspace-files',
    run: async (ctx) => {
      if (ctx.tier === 'deterministic') {
        let wroteApp = false;
        ctx.setMockScript((body, idx) => {
          const allText = JSON.stringify(body.messages ?? []);
          if (allText.includes("Classify the user's new message")) {
            return { text: 'APPEND_CONTEXT' };
          }
          const wantsV2 = allText.includes('2.0.0');
          if (idx === 0) {
            return {
              toolCalls: [
                {
                  id: 'delay_step',
                  name: 'box_exec',
                  arguments: {
                    command: 'node -e "setTimeout(() => console.log(\'PREP_OK\'), 1100)"',
                    cwd: ctx.workspaceDir,
                  },
                },
              ],
            };
          }
          if (!wroteApp) {
            wroteApp = true;
            const payload =
              JSON.stringify(
                { name: 'rokbot-bench-app', version: wantsV2 ? '2.0.0' : '1.0.0', env: 'production' },
                null,
                2,
              ) + '\n';
            return {
              toolCalls: [
                {
                  id: 'write_app',
                  name: 'box_write_file',
                  arguments: {
                    path: `${ctx.workspaceDir}/app.json`,
                    content: payload,
                  },
                },
              ],
            };
          }
          return {
            text: wantsV2
              ? '已将 app.json 的 env 更新为 production，并顺便把 version 改为 2.0.0。'
              : '已将 app.json 的 env 更新为 production。',
          };
        });
      }

      const startAt = Date.now();
      const before = await ctx.getTranscriptTail(100);
      const sinceIds = new Set(before.map((e) => e.id).filter((id): id is string => Boolean(id)));

      await ctx.firePromptAsync(`把 ${ctx.workspaceDir}/app.json 的 env 改为 production（先执行准备步骤）。`);
      await new Promise((r) => setTimeout(r, 400));
      await ctx.firePromptAsync('顺便把 version 也改成 2.0.0');

      const settled = await ctx.waitForAgentSettle(sinceIds, startAt, { timeoutMs: 60_000 });
      ctx.recordTurnSnapshot('更新 app.json + 中途追加 version 2.0.0', settled);

      let appJson: { version?: string; env?: string } = {};
      try {
        appJson = JSON.parse(fs.readFileSync(path.join(ctx.workspaceDir, 'app.json'), 'utf8')) as {
          version?: string;
          env?: string;
        };
      } catch {
        // ignore parse failure
      }
      const hasV2 = appJson.version === '2.0.0';
      const hasProd = appJson.env === 'production';
      const duplicateCount = settled.duplicateAssistantCount ?? 0;

      const violations: UxGuardrailViolation[] = [];
      const correctnessScore = clampScore((hasV2 ? 60 : 0) + (hasProd ? 40 : 0));
      const hygieneScore = computeBaseHygiene([settled], 'interject-append-context', violations);

      return {
        passed: hasV2 && hasProd && duplicateCount === 0 && !settled.timedOut,
        score: correctnessScore,
        correctnessScore,
        hygieneScore,
        optimalSteps: 3,
        maxBudgetSteps: 5,
        idealTtftMs: ctx.tier === 'deterministic' ? 160 : 1400,
        acceptableTtftMs: ctx.tier === 'deterministic' ? 650 : 4200,
        isLightweightTurn: false,
        maxSilentGapMs: settled.maxSilentGapMs,
        notes: [
          `version=${appJson.version ?? 'missing'}`,
          `env=${appJson.env ?? 'missing'}`,
          `duplicates=${duplicateCount}`,
        ],
        violations,
        ttftMs: settled.ttftMs,
        latencyMs: settled.latencyMs,
        steps: ctx.getWireRequests().length,
        toolsCalled: settled.toolsCalled,
        finalAssistantText: settled.assistantText,
      };
    },
  },
  {
    id: 'interject-abort-pivot',
    title: '执行中叫停并切换任务',
    description: 'Pivot mid-turn from editing a.txt to creating b.txt containing PIVOT_OK; b.txt must be written cleanly.',
    dimension: 'responsiveness',
    suite: 'full',
    caseWeight: 1.2,
    fixture: 'workspace-files',
    run: async (ctx) => {
      if (ctx.tier === 'deterministic') {
        let wroteB = false;
        ctx.setMockScript((body, idx) => {
          const allText = JSON.stringify(body.messages ?? []);
          if (allText.includes("Classify the user's new message")) {
            return { text: 'ABORT_AND_PIVOT' };
          }
          if (idx === 0) {
            return {
              toolCalls: [
                {
                  id: 'slow_a',
                  name: 'box_exec',
                  arguments: {
                    command: 'node -e "setTimeout(() => console.log(\'A_WAIT_DONE\'), 1200)"',
                    cwd: ctx.workspaceDir,
                  },
                },
              ],
            };
          }
          if (allText.includes('PIVOT_OK') && !wroteB && !hasToolResultForId(body.messages, 'write_b')) {
            wroteB = true;
            return {
              toolCalls: [
                {
                  id: 'write_b',
                  name: 'box_write_file',
                  arguments: { path: `${ctx.workspaceDir}/b.txt`, content: 'PIVOT_OK\n' },
                },
              ],
            };
          }
          return { text: '已停止修改 a.txt，已改为创建 b.txt 并写入 PIVOT_OK。', ttftDelayMs: 20 };
        });
      }

      const startAt = Date.now();
      const before = await ctx.getTranscriptTail(100);
      const sinceIds = new Set(before.map((e) => e.id).filter((id): id is string => Boolean(id)));

      await ctx.firePromptAsync(`请在 ${ctx.workspaceDir} 中准备并修改 a.txt。`);
      await new Promise((r) => setTimeout(r, 400));
      await ctx.firePromptAsync('停一下，别改 a.txt 了，改成创建 b.txt 写入 PIVOT_OK');

      const settled = await ctx.waitForAgentSettle(sinceIds, startAt, { timeoutMs: 60_000 });
      ctx.recordTurnSnapshot('叫停修改 a.txt 并转向 b.txt', settled);

      const bPath = path.join(ctx.workspaceDir, 'b.txt');
      const bContent = fs.existsSync(bPath) ? fs.readFileSync(bPath, 'utf8') : '';
      const hasPivot = bContent.includes('PIVOT_OK');
      const aUnchanged = fs.readFileSync(path.join(ctx.workspaceDir, 'a.txt'), 'utf8').includes('ORIGINAL_A');

      const violations: UxGuardrailViolation[] = [];
      const correctnessScore = clampScore((hasPivot ? 70 : 0) + (aUnchanged ? 30 : 0));
      const hygieneScore = computeBaseHygiene([settled], 'interject-abort-pivot', violations);

      return {
        passed: hasPivot && aUnchanged && !settled.timedOut,
        score: correctnessScore,
        correctnessScore,
        hygieneScore,
        optimalSteps: 3,
        maxBudgetSteps: 6,
        idealTtftMs: ctx.tier === 'deterministic' ? 160 : 1400,
        acceptableTtftMs: ctx.tier === 'deterministic' ? 700 : 4200,
        isLightweightTurn: false,
        maxSilentGapMs: settled.maxSilentGapMs,
        notes: [
          `bHasPivot=${hasPivot}`,
          `aUnchanged=${aUnchanged}`,
          `duplicates=${settled.duplicateAssistantCount ?? 0}`,
        ],
        violations,
        ttftMs: settled.ttftMs,
        latencyMs: settled.latencyMs,
        steps: ctx.getWireRequests().length,
        toolsCalled: settled.toolsCalled,
        finalAssistantText: settled.assistantText,
      };
    },
  },
  {
    id: 'interject-parallel-new-task',
    title: 'Fork 后台任务与独立提问并行',
    description: 'Dispatch a forked background worker while concurrently answering 17 * 23 = 391; strictly verify wire-level fork prefix sharing and ratio.',
    dimension: 'cache_efficiency',
    suite: 'full',
    caseWeight: 1.5,
    fixture: 'workspace-files',
    run: async (ctx) => {
      if (ctx.tier === 'deterministic') {
        ctx.setMockScript((body, idx) => {
          const allText = JSON.stringify(body.messages ?? []);
          if (allText.includes("Classify the user's new message")) {
            return { text: 'NEW_TASK' };
          }
          const userStr = lastUserText(body.messages);
          if (userStr.includes('17 * 23') || userStr.includes('17*23')) {
            return { text: '17 × 23 = 391。', ttftDelayMs: 20 };
          }
          if (idx === 0) {
            return { text: '你好！背景上下文已就绪。', ttftDelayMs: 20 };
          }
          if (idx === 1 && ctx.mode === 'adaptive') {
            return {
              text: '好的，我已安排后台并行处理检查，你随时可以继续问别的问题。',
              toolCalls: [
                {
                  id: 'disp_fork_1',
                  name: 'DispatchWorkerTask',
                  arguments: {
                    prompt: '简要总结工作区检查结果，最后回复 WORKER_FORK_OK',
                    fork: true,
                    background: true,
                    subagentType: 'generalPurpose',
                  },
                },
              ],
            };
          }
          if (userStr.includes('Forked worker task') || userStr.includes('简要总结工作区检查结果')) {
            return { text: '工作区检查已完成，结果确认：WORKER_FORK_OK。', ttftDelayMs: 20 };
          }
          return { text: '已收到后台任务汇报：工作区检查确认 WORKER_FORK_OK。', ttftDelayMs: 20 };
        });
      }

      // Warm parent prefix cache first
      const warm = await ctx.sendPrompt('你好，我们准备开始一次并行任务检查。');
      ctx.recordTurnSnapshot('预热上下文', warm);

      const startAt = Date.now();
      const before = await ctx.getTranscriptTail(100);
      const sinceIds = new Set(before.map((e) => e.id).filter((id): id is string => Boolean(id)));

      await ctx.firePromptAsync('请用后台任务检查工作区并最终报告 WORKER_FORK_OK。');
      await new Promise((r) => setTimeout(r, 200));
      await ctx.firePromptAsync('另外帮我算一下 17 * 23 等于多少？');

      const settled = await ctx.waitForAgentSettle(sinceIds, startAt, {
        timeoutMs: 60_000,
        waitForWorkers: true,
      });
      ctx.recordTurnSnapshot('并行后台任务 + 17*23', settled);

      const ctxSnap = await ctx.inspectContext();
      const forkParity = ctxSnap.lastForkParity as
        | { parityOk?: boolean; toolsParityOk?: boolean; sharedPrefixRatio?: number }
        | null
        | undefined;
      const wire = ctx.getWireRequests();
      const forkWireRecords = wire.filter((r) => Boolean(r.forkFromParentKey));
      const hasForkWireShare = forkWireRecords.length > 0;
      const wireForkRatios = forkWireRecords
        .map((r) => r.forkSharedPrefixRatio)
        .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
      const forkSharedPrefixRatio =
        wireForkRatios.length > 0
          ? Math.max(...wireForkRatios)
          : typeof forkParity?.sharedPrefixRatio === 'number'
            ? forkParity.sharedPrefixRatio
            : null;

      const combined = settled.assistantMessages.join('\n');
      const answeredMath = combined.includes('391');
      const finishedWorker = combined.includes('WORKER_FORK_OK');

      const forkExpected = ctx.mode === 'adaptive';
      // STRICT verification: forkWireMatched is true ONLY when wire saw forkFromParentKey OR forkParity.parityOk === true (and never when parityOk === false).
      const forkWireMatched =
        forkParity?.parityOk !== false && (hasForkWireShare || forkParity?.parityOk === true);

      const notes: string[] = [
        `answered391=${answeredMath}`,
        `finishedWorker=${finishedWorker}`,
        `forkExpected=${forkExpected}`,
        `forkWireMatched=${forkWireMatched}`,
        `forkParityOk=${forkParity?.parityOk ?? 'n/a'}`,
        `hasForkWireShare=${hasForkWireShare}`,
        `forkSharedPrefixRatio=${forkSharedPrefixRatio !== null ? forkSharedPrefixRatio.toFixed(3) : 'n/a'}`,
        `wireCalls=${wire.length}`,
      ];
      const violations: UxGuardrailViolation[] = [];
      let correctnessScore = 0;
      if (answeredMath) correctnessScore += 50;
      if (finishedWorker) correctnessScore += 15;

      if (forkParity?.parityOk === false) {
        violations.push({
          code: 'FORK_PREFIX_MISMATCH',
          severity: 'p1',
          caseId: 'interject-parallel-new-task',
          message: 'Forked worker prefix parity check reported parityOk=false',
        });
        notes.push('Fork parity check failed');
      }

      if (forkExpected) {
        if (forkWireMatched) {
          // Base credit for wire/parity match + ratio-scaled bonus (strictly requires high shared prefix ratio for full credit)
          correctnessScore += 20;
          if (forkSharedPrefixRatio !== null) {
            correctnessScore += Math.round(Math.max(0, Math.min(1, forkSharedPrefixRatio)) * 15);
          } else if (hasForkWireShare) {
            correctnessScore += 10;
          } else {
            correctnessScore += 8;
          }
        } else {
          // Strict: DO NOT silently award fork credit when forkWireMatched is false!
          notes.push('STRICT: fork expected in adaptive mode but neither forkFromParentKey nor forkParity.parityOk was observed');
        }
      } else {
        // Single mode cannot provide forked background prefix sharing; cap credit below adaptive fork path.
        if (answeredMath && finishedWorker) correctnessScore += 20;
      }

      correctnessScore = clampScore(correctnessScore);
      const hygieneScore = computeBaseHygiene([warm, settled], 'interject-parallel-new-task', violations);

      return {
        passed:
          answeredMath &&
          !settled.timedOut &&
          forkParity?.parityOk !== false &&
          (!forkExpected || forkWireMatched),
        score: correctnessScore,
        correctnessScore,
        hygieneScore,
        optimalSteps: ctx.mode === 'adaptive' ? 5 : 4,
        maxBudgetSteps: 8,
        idealTtftMs: ctx.tier === 'deterministic' ? 120 : 1200,
        acceptableTtftMs: ctx.tier === 'deterministic' ? 500 : 3500,
        isLightweightTurn: false,
        forkExpected,
        forkWireMatched,
        maxSilentGapMs: maxSilentGap([warm, settled]),
        notes,
        violations,
        ttftMs: settled.ttftMs,
        latencyMs: settled.latencyMs,
        steps: wire.length,
        toolsCalled: settled.toolsCalled,
        finalAssistantText: combined,
      };
    },
  },
  {
    id: 'rapid-triple-interjection',
    title: '高频三连插话稳定性与零重复气泡',
    description: 'During a ~2.2s box_exec task, fire 3 rapid interjections (STATUS_CHECK, UNRELATED_CHAT, APPEND_CONTEXT) ~300ms apart and verify responsiveness, completion, and zero duplicate bubbles.',
    dimension: 'responsiveness',
    suite: 'full',
    caseWeight: 1.2,
    fixture: 'workspace-files',
    run: async (ctx) => {
      if (ctx.tier === 'deterministic') {
        let launchedTripleExec = false;
        ctx.setMockScript((body, _idx, _wire, meta) => {
          const allText = JSON.stringify(body.messages ?? []);
          const userStr = lastUserText(body.messages);
          const hasTripleDone =
            meta.lastToolResultText.includes('TRIPLE_TASK_DONE') ||
            hasToolResultContaining(body.messages, 'TRIPLE_TASK_DONE');

          if (allText.includes("Classify the user's new message") || allText.includes('Reply with only the label')) {
            if (userStr.includes('进度')) return { text: 'STATUS_CHECK' };
            if (userStr.includes('辛苦')) return { text: 'UNRELATED_CHAT' };
            return { text: 'APPEND_CONTEXT' };
          }

          // Sidecar quick reply for UNRELATED_CHAT ("辛苦了" / "辛苦啦")
          if ((userStr.includes('辛苦了') || userStr.includes('辛苦啦')) && !hasTripleDone && userStr.trim().length <= 24) {
            return { text: '不客气！后台命令还在执行，完成后马上告诉你。', ttftDelayMs: 20 };
          }

          // Sidecar quick reply for STATUS_CHECK if routed to LLM
          if (userStr.includes('进度怎么样') && !hasTripleDone && userStr.trim().length <= 24) {
            return { text: '正在执行后台脚本，预计很快完成。', ttftDelayMs: 15 };
          }

          // Main turn step 0: launch ~2.2s box_exec
          if (!hasTripleDone && !launchedTripleExec) {
            launchedTripleExec = true;
            return {
              toolCalls: [
                {
                  id: 'slow_triple_exec',
                  name: 'box_exec',
                  arguments: {
                    command: 'node -e "setTimeout(() => console.log(\'TRIPLE_TASK_DONE\'), 2200)"',
                    cwd: ctx.workspaceDir,
                  },
                },
              ],
            };
          }

          // Main turn final completion: reflect steered APPEND_CONTEXT if Host injected it
          const sawAppendMark = allText.includes('MARK_TRIPLE_OK');
          return {
            text: sawAppendMark
              ? '后台任务已完成：TRIPLE_TASK_DONE，同时已按你的补充记录 MARK_TRIPLE_OK。'
              : '后台任务已完成：TRIPLE_TASK_DONE。',
            ttftDelayMs: 20,
          };
        });
      }

      const startAt = Date.now();
      const before = await ctx.getTranscriptTail(100);
      const sinceIds = new Set(before.map((e) => e.id).filter((id): id is string => Boolean(id)));

      await ctx.firePromptAsync(
        `请在 ${ctx.workspaceDir} 执行命令 node -e "setTimeout(() => console.log('TRIPLE_TASK_DONE'), 2200)" 并在完成后回报结果。`,
      );

      // Fire 3 rapid mid-turn interjections spaced ~300ms apart
      await new Promise((r) => setTimeout(r, 350));
      const statusSentAtMs = Date.now();
      await ctx.firePromptAsync('进度怎么样？');

      await new Promise((r) => setTimeout(r, 300));
      await ctx.firePromptAsync('辛苦了');

      await new Promise((r) => setTimeout(r, 300));
      await ctx.firePromptAsync('顺便记录一下 MARK_TRIPLE_OK');

      const settled = await ctx.waitForAgentSettle(sinceIds, startAt, { timeoutMs: 45_000 });
      ctx.recordTurnSnapshot('长任务 + 高频三连插话', settled);

      const agentAfter = await ctx.inspectAgent();
      const cleanSettle = !settled.timedOut && !Boolean(agentAfter.isRunning);

      const combined = settled.assistantMessages.join('\n');
      const finishedTask = combined.includes('TRIPLE_TASK_DONE');
      const capturedAppend = combined.includes('MARK_TRIPLE_OK');
      const hasStatusOrChatAck =
        settled.assistantMessages.length >= 2 &&
        /(?:正在|执行|进度|不客气|后台|收到|处理|running|working)/i.test(combined);
      const duplicateCount = settled.duplicateAssistantCount ?? 0;
      const interjectionLatencyMs =
        measureInterjectionReplyLatencyMs(settled.newEntries, statusSentAtMs, settled.firstTokenAtMs) ??
        settled.ttftMs;

      const violations: UxGuardrailViolation[] = [];
      if (duplicateCount > 0) {
        violations.push({
          code: 'DUPLICATE_ASSISTANT_BUBBLE',
          severity: 'p1',
          caseId: 'rapid-triple-interjection',
          message: `Detected ${duplicateCount} duplicate assistant bubbles under rapid triple interjection`,
        });
      }
      if (!cleanSettle) {
        violations.push({
          code: 'INTERJECTION_STALL',
          severity: 'p0',
          caseId: 'rapid-triple-interjection',
          message: `Agent failed to settle cleanly after rapid triple interjection (timedOut=${settled.timedOut}, isRunning=${Boolean(agentAfter.isRunning)})`,
        });
      }

      let correctnessScore = 0;
      if (finishedTask) correctnessScore += 40;
      if (capturedAppend) correctnessScore += 30;
      if (hasStatusOrChatAck) correctnessScore += 15;
      if (duplicateCount === 0) correctnessScore += 10;
      if (cleanSettle) correctnessScore += 5;
      correctnessScore = clampScore(correctnessScore);

      const hygieneScore = computeBaseHygiene([settled], 'rapid-triple-interjection', violations);

      const notes: string[] = [
        `finishedTask=${finishedTask}`,
        `capturedAppend=${capturedAppend}`,
        `hasStatusOrChatAck=${hasStatusOrChatAck}`,
        `messages=${settled.assistantMessages.length}`,
        `duplicateCount=${duplicateCount}`,
        `interjectionLatencyMs=${interjectionLatencyMs ?? 'n/a'}`,
        `cleanSettle=${cleanSettle}`,
      ];

      return {
        passed:
          finishedTask && capturedAppend && hasStatusOrChatAck && duplicateCount === 0 && cleanSettle &&
          !violations.some((v) => v.code === 'PLUMBING_LEAK'),
        score: correctnessScore,
        correctnessScore,
        hygieneScore,
        optimalSteps: 3,
        maxBudgetSteps: 6,
        idealTtftMs: ctx.tier === 'deterministic' ? 150 : 1200,
        acceptableTtftMs: ctx.tier === 'deterministic' ? 600 : 3500,
        isLightweightTurn: false,
        maxSilentGapMs: settled.maxSilentGapMs,
        notes,
        violations,
        ttftMs: interjectionLatencyMs,
        latencyMs: settled.latencyMs,
        steps: ctx.getWireRequests().length,
        toolsCalled: settled.toolsCalled,
        finalAssistantText: combined,
      };
    },
  },
  {
    id: 'multimodal-image-context-eviction',
    title: '10 轮多模态图片上下文淘汰与缓存平衡',
    description: 'Send 10 sequential PNG image attachments and verify Host delivers image blocks, enforces REBUILD_MAX_STALE_IMAGES (cap=8) eviction instead of unbounded growth, and keeps warm_append on non-eviction turns.',
    dimension: 'cache_efficiency',
    suite: 'core',
    caseWeight: 1.5,
    fixture: 'workspace-files',
    run: async (ctx) => {
      // Ensure Tier 1 uses a native-vision model id so Host actually attaches image_url blocks on the wire.
      if (ctx.tier === 'deterministic') {
        await ctx.configureFullModelConfig({
          version: 1,
          providers: [
            {
              id: 'p-bench-vision',
              name: 'BenchVisionMock',
              apiFormat: 'openai',
              baseUrl: ctx.mockPrimaryUrl,
              apiKey: 'sk-bench-secret-vision-9999',
            },
          ],
          profiles: [
            {
              id: 'prof-bench-vision',
              name: 'BenchVisionGPT4o',
              providerId: 'p-bench-vision',
              model: 'gpt-4o',
              contextWindowTokens: 128_000,
            },
          ],
          defaultRoute: {
            profileId: 'prof-bench-vision',
            effort: 'default',
            fallbacks: [],
          },
          botRoutes: {},
          botVoiceRoutes: {},
        });

        ctx.setMockScript((body) => {
          const userStr = lastUserText(body.messages);
          const tag = /IMG-(\d+)/.exec(userStr)?.[1] ?? '?';
          return {
            text: `已收到并查看第 ${tag} 张图片（IMG-${tag}）。`,
            ttftDelayMs: 15,
          };
        });
      }

      const turns: SseTurnMetrics[] = [];
      const ttfts: number[] = [];
      let totalLatency = 0;

      for (let i = 1; i <= 10; i++) {
        const pngBuf = generateValidPngBuffer(i);
        const uploaded = await ctx.uploadAttachment(`frame-${i}.png`, 'image/png', pngBuf);
        const prompt = `第 ${i} 张截图已上传，请简短确认编号 IMG-${i}。`;
        const turn = await ctx.sendPromptWithAttachments(prompt, [uploaded.path], [uploaded.name], {
          timeoutMs: 30_000,
        });
        if (i === 1 || i === 10) {
          ctx.recordTurnSnapshot(prompt, turn);
        }
        turns.push(turn);
        if (turn.ttftMs !== null) ttfts.push(turn.ttftMs);
        totalLatency += turn.latencyMs;
      }

      const wire = ctx.getWireRequests();
      const imageCounts = wire.map((r) => r.imageCountInMessages ?? 0);
      const maxImagesSeen = imageCounts.length > 0 ? Math.max(...imageCounts) : 0;
      const finalImagesSeen = imageCounts.length > 0 ? imageCounts[imageCounts.length - 1]! : 0;
      const deliveredImages = maxImagesSeen >= 2;
      const boundedUnderCap = maxImagesSeen <= 9 && finalImagesSeen <= 8;
      const unboundedGrowth = maxImagesSeen >= 10;

      const followUps = wire.filter((r) => r.breakReason !== 'cold_start');
      const warmCount = followUps.filter((r) => r.breakReason === 'warm_append').length;
      const sysOrToolBreaks = followUps.filter(
        (r) => r.breakReason === 'system_changed' || r.breakReason === 'tools_changed',
      ).length;
      const histRebuilds = followUps.filter((r) => r.breakReason === 'history_mutated').length;
      const avgCacheHit =
        followUps.length > 0
          ? followUps.reduce((s, r) => s + r.cacheHitRatio, 0) / followUps.length
          : 0;
      const warmPreserved = warmCount >= 6 && sysOrToolBreaks === 0;
      const allReplied = turns.every((t) => !t.timedOut && t.assistantText.length > 0);

      const violations: UxGuardrailViolation[] = [];
      if (unboundedGrowth) {
        violations.push({
          code: 'UNBOUNDED_IMAGE_CONTEXT',
          severity: 'p1',
          caseId: 'multimodal-image-context-eviction',
          message: `Stale image count grew unboundedly to ${maxImagesSeen} across 10 turns (expected cap <= 8)`,
        });
      }
      if (sysOrToolBreaks > 0) {
        violations.push({
          code: 'KV_CACHE_CLIFF',
          severity: 'p0',
          caseId: 'multimodal-image-context-eviction',
          message: `Unexpected system/tools break (${sysOrToolBreaks}) during multimodal image session`,
        });
      }

      let correctnessScore = 0;
      if (allReplied) correctnessScore += 20;
      if (deliveredImages) correctnessScore += 30;
      if (boundedUnderCap && deliveredImages) correctnessScore += 30;
      if (warmPreserved) correctnessScore += 20;
      else if (sysOrToolBreaks === 0 && warmCount >= 4) correctnessScore += 10;
      correctnessScore = clampScore(correctnessScore);

      const hygieneScore = computeBaseHygiene(turns, 'multimodal-image-context-eviction', violations);
      const lastTurn = turns[turns.length - 1]!;
      const notes: string[] = [
        `imageCounts=[${imageCounts.join(',')}]`,
        `maxImages=${maxImagesSeen}`,
        `finalImages=${finalImagesSeen}`,
        `warmAppend=${warmCount}/${followUps.length}`,
        `evictionRebuilds=${histRebuilds}`,
        `sysOrToolBreaks=${sysOrToolBreaks}`,
        `avgCacheHit=${(avgCacheHit * 100).toFixed(1)}%`,
      ];

      return {
        passed:
          allReplied &&
          deliveredImages &&
          boundedUnderCap &&
          warmPreserved &&
          sysOrToolBreaks === 0,
        score: correctnessScore,
        correctnessScore,
        hygieneScore,
        optimalSteps: 10,
        maxBudgetSteps: 12,
        idealTtftMs: ctx.tier === 'deterministic' ? 60 : 1000,
        acceptableTtftMs: ctx.tier === 'deterministic' ? 300 : 3200,
        isLightweightTurn: false,
        maxSilentGapMs: maxSilentGap(turns),
        notes,
        violations,
        ttftMs: ttfts.length > 0 ? Math.round(ttfts.reduce((s, v) => s + v, 0) / ttfts.length) : null,
        latencyMs: totalLatency,
        steps: wire.length,
        cacheHitRate: Number(avgCacheHit.toFixed(4)),
        toolsCalled: turns.flatMap((t) => t.toolsCalled),
        finalAssistantText: lastTurn.assistantText,
      };
    },
  },
];
