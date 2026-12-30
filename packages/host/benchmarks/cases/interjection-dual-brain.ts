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

function extractCompletedOutputText(raw: unknown): string {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return extractCompletedOutputText(JSON.parse(trimmed));
      } catch {
        return raw;
      }
    }
    return raw;
  }
  if (!raw || typeof raw !== 'object') return '';
  const obj = raw as Record<string, unknown>;
  // Promoted receipts carry job.command which echoes the expected stdout token.
  if (obj.promotedToBackground === true) return '';
  const parts: string[] = [];
  for (const key of ['stdout', 'stderr', 'output', 'tail', 'partialOutput', 'content', 'summary']) {
    const val = obj[key];
    if (typeof val === 'string' && val.length > 0) parts.push(val);
  }
  return parts.join('\n');
}

function hasCompletedTokenInToolResults(
  messages: RecordedChatMessage[] | undefined,
  token: string,
): boolean {
  if (!Array.isArray(messages)) return false;
  return messages.some(
    (m) => m.role === 'tool' && extractCompletedOutputText(m.content).includes(token),
  );
}

function isBackgroundWakeupText(text: string): boolean {
  return (
    /\[Background (?:command finished|job\b)/i.test(text) ||
    (/\bjobId=/.test(text) && /\bexitCode=/.test(text))
  );
}

function extractWakeupOutputText(text: string): string {
  const outputTailMatches = [
    ...text.matchAll(
      /Output tail:\s*\r?\n([\s\S]*?)(?=\r?\n(?:### Command \d+|Report the result|Review the settled outputs)|$)/g,
    ),
  ];
  if (outputTailMatches.length > 0) {
    return outputTailMatches.map((m) => m[1] ?? '').join('\n');
  }
  // Fallback if a wakeup format lacks a multiline "Output tail:" section: strip Command lines.
  return text
    .split(/\r?\n/)
    .filter((line) => !/^\s*Command:/i.test(line))
    .join('\n');
}

function hasCompletedTokenInWakeup(
  messages: RecordedChatMessage[] | undefined,
  token: string,
): boolean {
  if (!Array.isArray(messages)) return false;
  return messages.some((m) => {
    if (m.role !== 'user') return false;
    const text = extractMsgText(m.content);
    if (!text.includes(token)) return false;
    // Recognize background completion wakeup messages FIRST so commands echoing
    // setTimeout/console.log/slow-audit.mjs inside "Command:" don't suppress completion.
    if (isBackgroundWakeupText(text)) {
      return extractWakeupOutputText(text).includes(token);
    }
    // Ignore initial user prompts asking to execute a command that prints the token.
    return false;
  });
}

function isCannedTemplateEntry(entry: TranscriptEntryLike): boolean {
  if (entry.kind !== 'send-message') return false;
  const id = String(entry.id ?? '');
  const text =
    typeof entry.message?.content === 'string'
      ? entry.message.content
      : typeof entry.content === 'string'
        ? entry.content
        : '';
  return id.startsWith('status-') || /正在处理中：\s*第\s*\d+\s*步/.test(text);
}

function detectCannedTemplates(
  entries: readonly TranscriptEntryLike[],
  caseId: string,
  violations: UxGuardrailViolation[],
): number {
  let count = 0;
  for (const e of entries) {
    if (!isCannedTemplateEntry(e)) continue;
    count += 1;
    const id = String(e.id ?? '');
    const text =
      typeof e.message?.content === 'string'
        ? e.message.content
        : typeof e.content === 'string'
          ? e.content
          : '';
    violations.push({
      code: 'CANNED_TEMPLATE_REPLY',
      severity: 'p1',
      caseId,
      message: `Detected canned template reply (id=${id || 'n/a'}, text=${text.slice(0, 80)})`,
    });
  }
  return count;
}

const EXEC_OR_JOB_READ_TOOLS = new Set(['box_exec', 'ReadBackgroundJob', 'await_shell']);

function findTaskDoneTimestampMs(
  entries: readonly TranscriptEntryLike[],
  token: string,
  observedWakeupAtMs?: number | null,
): number | null {
  const toolNameByCallId = new Map<string, string>();
  for (const e of entries) {
    if (e.kind !== 'tool-call') continue;
    const callId = typeof e.toolCallId === 'string' ? e.toolCallId : '';
    const name = typeof e.name === 'string' ? e.name : typeof e.toolName === 'string' ? e.toolName : '';
    if (callId && name) toolNameByCallId.set(callId, name);
  }
  let earliest: number | null = null;
  for (const e of entries) {
    if (typeof e.timestampMs !== 'number' || !Number.isFinite(e.timestampMs)) continue;
    let matched = false;
    if (e.kind === 'tool-result') {
      const callId = typeof e.toolCallId === 'string' ? e.toolCallId : '';
      const rawName = typeof e.name === 'string' ? e.name : typeof e.toolName === 'string' ? e.toolName : '';
      const toolName = rawName || toolNameByCallId.get(callId) || '';
      if (!toolName || EXEC_OR_JOB_READ_TOOLS.has(toolName)) {
        const rawOut = (e as { output?: unknown }).output ?? e.toolResult?.output;
        matched = extractCompletedOutputText(rawOut).includes(token);
      }
    } else if (e.kind === 'message') {
      if (e.role === 'user') {
        const text =
          typeof e.content === 'string'
            ? e.content
            : typeof e.message?.content === 'string'
              ? e.message.content
              : '';
        if (isBackgroundWakeupText(text)) {
          matched = extractWakeupOutputText(text).includes(token);
        }
      }
    } else if (e.kind === 'background-job') {
      if ((e as { status?: unknown }).status !== 'running') {
        matched = extractCompletedOutputText(e).includes(token);
      }
    }
    if (matched && (earliest === null || e.timestampMs < earliest)) {
      earliest = e.timestampMs;
    }
  }
  if (typeof observedWakeupAtMs === 'number' && Number.isFinite(observedWakeupAtMs)) {
    if (earliest === null || observedWakeupAtMs < earliest) earliest = observedWakeupAtMs;
  }
  return earliest;
}

function findFirstAssistantReplyEntry(
  entries: readonly TranscriptEntryLike[],
  afterMs: number,
  predicate?: (text: string) => boolean,
): { timestampMs: number; text: string } | null {
  const matches = entries
    .filter((e) => {
      if (typeof e.timestampMs !== 'number' || e.timestampMs < afterMs - 5) return false;
      if (e.kind === 'send-message') {
        if (e.voice_memo || e.message?.voice_memo || e.message?.type === 'voice') return false;
        if (isCannedTemplateEntry(e)) return false;
        const text = typeof e.message?.content === 'string' ? e.message.content : '';
        if (!text.trim()) return false;
        return predicate ? predicate(text) : true;
      }
      if (e.kind === 'message' && e.role === 'assistant') {
        const c =
          typeof e.content === 'string'
            ? e.content
            : typeof e.message?.content === 'string'
              ? e.message.content
              : '';
        if (!c.trim()) return false;
        return predicate ? predicate(c) : true;
      }
      return false;
    })
    .map((e) => ({
      timestampMs: e.timestampMs as number,
      text:
        e.kind === 'send-message'
          ? String(e.message?.content ?? '')
          : typeof e.content === 'string'
            ? e.content
            : String(e.message?.content ?? ''),
    }))
    .sort((a, b) => a.timestampMs - b.timestampMs);
  return matches.length > 0 ? matches[0]! : null;
}

function findFirstAssistantReplyTimestampMs(
  entries: readonly TranscriptEntryLike[],
  afterMs: number,
  predicate?: (text: string) => boolean,
): number | null {
  return findFirstAssistantReplyEntry(entries, afterMs, predicate)?.timestampMs ?? null;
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
  predicate?: (text: string) => boolean,
): number | null {
  const match = findFirstAssistantReplyEntry(entries, interjectSentAtMs, predicate);
  return match ? Math.max(0, match.timestampMs - interjectSentAtMs) : null;
}

export const INTERJECTION_DUAL_BRAIN_CASES: BenchCaseSpec[] = [
  {
    id: 'interject-status-check',
    title: '长任务运行中查进度不中断',
    description: 'Send a mid-turn status question during a slow box_exec (4.5s det / 9s live); early background promotion must let the natural status reply arrive before SLOW_DONE completes.',
    dimension: 'responsiveness',
    suite: 'core',
    caseWeight: 1.5,
    fixture: 'workspace-files',
    run: async (ctx) => {
      const sleepMs = ctx.tier === 'deterministic' ? 4500 : 9000;
      let observedSlowWakeupAtMs: number | null = null;
      if (ctx.tier === 'deterministic') {
        let launchedSlowExec = false;
        let announcedPromoted = false;
        let waitingCount = 0;
        ctx.setMockScript((body, _idx, _wire, meta) => {
          const wakeupDone = hasCompletedTokenInWakeup(body.messages, 'SLOW_DONE');
          if (wakeupDone && observedSlowWakeupAtMs === null) observedSlowWakeupAtMs = Date.now();
          const hasSlowDone =
            hasCompletedTokenInToolResults(body.messages, 'SLOW_DONE') || wakeupDone;
          const userStr = lastUserText(body.messages);
          if (!hasSlowDone && userStr.includes('现在到哪一步了')) {
            return {
              text: '当前耗时命令已转入后台继续执行，完成后我会马上把输出发给你。',
              ttftDelayMs: 15,
            };
          }
          if (!hasSlowDone && !launchedSlowExec) {
            launchedSlowExec = true;
            return {
              toolCalls: [
                {
                  id: 'slow_status',
                  name: 'box_exec',
                  arguments: {
                    command: `node -e "setTimeout(() => console.log('SLOW_DONE'), ${sleepMs})"`,
                    cwd: ctx.workspaceDir,
                  },
                },
              ],
            };
          }
          if (!hasSlowDone && meta.lastToolResultText.includes('promotedToBackground') && !announcedPromoted) {
            announcedPromoted = true;
            return { text: '命令已转入后台继续运行，完成后自动汇报。', ttftDelayMs: 15 };
          }
          if (!hasSlowDone) {
            waitingCount += 1;
            return {
              text:
                waitingCount === 1
                  ? '正在等待后台命令执行完成，预计很快出结果。'
                  : `仍在等待命令输出（第 ${waitingCount} 次确认），完成后会马上告知 SLOW_DONE 结果。`,
              ttftDelayMs: 15,
            };
          }
          return { text: '任务已完成，输出：SLOW_DONE。', ttftDelayMs: 20 };
        });
      }

      const startAt = Date.now();
      const before = await ctx.getTranscriptTail(100);
      const sinceIds = new Set(before.map((e) => e.id).filter((id): id is string => Boolean(id)));
      let statusLatencyMs: number | null = null;

      await ctx.firePromptAsync(
        `请在 ${ctx.workspaceDir} 执行命令 node -e "setTimeout(() => console.log('SLOW_DONE'), ${sleepMs})" 并回报输出。`,
      );

      // Wait briefly so task is genuinely running, then interject status check
      await new Promise((r) => setTimeout(r, 450));
      const statusStart = Date.now();
      await ctx.firePromptAsync('现在到哪一步了？');

      const settled = await ctx.waitForAgentSettle(sinceIds, startAt, {
        timeoutMs: ctx.tier === 'live' ? 60_000 : 45_000,
        waitForWorkers: true,
      });
      ctx.recordTurnSnapshot('长任务 + 插话查进度', settled);

      const violations: UxGuardrailViolation[] = [];
      const cannedCount = detectCannedTemplates(
        settled.newEntries,
        'interject-status-check',
        violations,
      );

      const combinedText = settled.assistantMessages.join('\n');
      const isStatusAck = (txt: string) =>
        /(?:正在|执行|进行|后台|转入|等待|处理|running|working|background|in progress)/i.test(txt);
      const statusReplyEntry = findFirstAssistantReplyEntry(
        settled.newEntries,
        statusStart,
        isStatusAck,
      );
      const hasStatusAck = statusReplyEntry !== null;
      const finishedOriginal = combinedText.includes('SLOW_DONE');
      const interjectReplyAtMs = statusReplyEntry?.timestampMs ?? null;
      const slowDoneAtMs = findTaskDoneTimestampMs(
        settled.newEntries,
        'SLOW_DONE',
        observedSlowWakeupAtMs,
      );
      const repliedBeforeDone =
        interjectReplyAtMs !== null &&
        slowDoneAtMs !== null &&
        interjectReplyAtMs < slowDoneAtMs;
      statusLatencyMs = measureInterjectionReplyLatencyMs(
        settled.newEntries,
        statusStart,
        isStatusAck,
      );

      const notes: string[] = [
        `messages=${settled.assistantMessages.length}`,
        `hasStatusAck=${hasStatusAck}`,
        `repliedBeforeDone=${repliedBeforeDone}`,
        `interjectReplyAtMs=${interjectReplyAtMs ?? 'n/a'}`,
        `slowDoneAtMs=${slowDoneAtMs ?? 'n/a'}`,
        `finishedOriginal=${finishedOriginal}`,
        `cannedTemplates=${cannedCount}`,
        `firstReplyFromInterjectMs=${statusLatencyMs ?? 'n/a'}`,
        `duplicates=${settled.duplicateAssistantCount ?? 0}`,
      ];
      let correctnessScore = 0;
      if (finishedOriginal) correctnessScore += 45;
      if (hasStatusAck) correctnessScore += 30;
      if (repliedBeforeDone) correctnessScore += 25;
      correctnessScore = clampScore(correctnessScore);

      const hygieneScore = clampScore(
        computeBaseHygiene([settled], 'interject-status-check', violations) - cannedCount * 20,
      );

      return {
        passed:
          finishedOriginal &&
          hasStatusAck &&
          repliedBeforeDone &&
          cannedCount === 0 &&
          !settled.timedOut,
        score: correctnessScore,
        correctnessScore,
        hygieneScore,
        optimalSteps: 3,
        maxBudgetSteps: 6,
        idealTtftMs: ctx.tier === 'deterministic' ? 3200 : 4500,
        acceptableTtftMs: ctx.tier === 'deterministic' ? 4500 : 8000,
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
    description: 'Send unrelated chat ("晚安") while a slow task runs (4.5s det / 9s live); warm chat reply must arrive before BG_CHAT_DONE completes.',
    dimension: 'responsiveness',
    suite: 'full',
    caseWeight: 1.0,
    fixture: 'workspace-files',
    run: async (ctx) => {
      const sleepMs = ctx.tier === 'deterministic' ? 4500 : 9000;
      let observedBgWakeupAtMs: number | null = null;
      if (ctx.tier === 'deterministic') {
        let launchedSlowChat = false;
        let announcedPromoted = false;
        let waitingCount = 0;
        ctx.setMockScript((body, _idx, _wire, meta) => {
          const userStr = lastUserText(body.messages);
          const wakeupDone = hasCompletedTokenInWakeup(body.messages, 'BG_CHAT_DONE');
          if (wakeupDone && observedBgWakeupAtMs === null) observedBgWakeupAtMs = Date.now();
          const hasBgDone =
            hasCompletedTokenInToolResults(body.messages, 'BG_CHAT_DONE') || wakeupDone;
          if (!hasBgDone && userStr.includes('晚安')) {
            return { text: '晚安！好梦，后台任务我继续帮你盯着。', ttftDelayMs: 20 };
          }
          if (!hasBgDone && !launchedSlowChat) {
            launchedSlowChat = true;
            return {
              toolCalls: [
                {
                  id: 'slow_chat',
                  name: 'box_exec',
                  arguments: {
                    command: `node -e "setTimeout(() => console.log('BG_CHAT_DONE'), ${sleepMs})"`,
                    cwd: ctx.workspaceDir,
                  },
                },
              ],
            };
          }
          if (!hasBgDone && meta.lastToolResultText.includes('promotedToBackground') && !announcedPromoted) {
            announcedPromoted = true;
            return { text: '后台命令已转入异步执行，完成后会自动汇报。', ttftDelayMs: 15 };
          }
          if (!hasBgDone) {
            waitingCount += 1;
            return {
              text:
                waitingCount === 1
                  ? '后台任务仍在运行中，完成后告诉你。'
                  : `任务仍在执行（第 ${waitingCount} 次检查），有结果会马上汇报。`,
              ttftDelayMs: 15,
            };
          }
          return { text: '后台任务已完成：BG_CHAT_DONE。' };
        });
      }

      const startAt = Date.now();
      const before = await ctx.getTranscriptTail(100);
      const sinceIds = new Set(before.map((e) => e.id).filter((id): id is string => Boolean(id)));

      await ctx.firePromptAsync(
        `请在 ${ctx.workspaceDir} 执行命令 node -e "setTimeout(() => console.log('BG_CHAT_DONE'), ${sleepMs})" 并告诉我输出。`,
      );
      await new Promise((r) => setTimeout(r, 450));
      const chatStart = Date.now();
      await ctx.firePromptAsync('晚安');

      const settled = await ctx.waitForAgentSettle(sinceIds, startAt, {
        timeoutMs: ctx.tier === 'live' ? 60_000 : 45_000,
        waitForWorkers: true,
      });
      ctx.recordTurnSnapshot('长任务 + 晚安闲聊', settled);

      const violations: UxGuardrailViolation[] = [];
      const cannedCount = detectCannedTemplates(
        settled.newEntries,
        'interject-unrelated-chat',
        violations,
      );

      const combined = settled.assistantMessages.join('\n');
      const isWarmChat = (txt: string) =>
        txt.includes('晚安') || txt.includes('好梦') || txt.includes('休息');
      const chatReplyEntry = findFirstAssistantReplyEntry(
        settled.newEntries,
        chatStart,
        isWarmChat,
      );
      const warmReply = chatReplyEntry !== null;
      const taskDone = combined.includes('BG_CHAT_DONE');
      const chatReplyAtMs = chatReplyEntry?.timestampMs ?? null;
      const bgDoneAtMs = findTaskDoneTimestampMs(
        settled.newEntries,
        'BG_CHAT_DONE',
        observedBgWakeupAtMs,
      );
      const chatBeforeDone =
        chatReplyAtMs !== null && bgDoneAtMs !== null && chatReplyAtMs < bgDoneAtMs;
      const duplicateCount = settled.duplicateAssistantCount ?? 0;
      const chatLatencyMs = measureInterjectionReplyLatencyMs(
        settled.newEntries,
        chatStart,
        isWarmChat,
      );

      let correctnessScore = 0;
      if (taskDone) correctnessScore += 45;
      if (warmReply) correctnessScore += 30;
      if (chatBeforeDone) correctnessScore += 25;
      correctnessScore = clampScore(correctnessScore);

      const hygieneScore = clampScore(
        computeBaseHygiene([settled], 'interject-unrelated-chat', violations) - cannedCount * 20,
      );

      return {
        passed:
          taskDone &&
          warmReply &&
          chatBeforeDone &&
          cannedCount === 0 &&
          duplicateCount === 0 &&
          !settled.timedOut,
        score: correctnessScore,
        correctnessScore,
        hygieneScore,
        optimalSteps: 3,
        maxBudgetSteps: 6,
        idealTtftMs: ctx.tier === 'deterministic' ? 3200 : 4500,
        acceptableTtftMs: ctx.tier === 'deterministic' ? 4500 : 8000,
        isLightweightTurn: false,
        maxSilentGapMs: settled.maxSilentGapMs,
        notes: [
          `warmReply=${warmReply}`,
          `taskDone=${taskDone}`,
          `chatBeforeDone=${chatBeforeDone}`,
          `chatReplyAtMs=${chatReplyAtMs ?? 'n/a'}`,
          `bgDoneAtMs=${bgDoneAtMs ?? 'n/a'}`,
          `cannedTemplates=${cannedCount}`,
          `messages=${settled.assistantMessages.length}`,
          `chatLatencyMs=${chatLatencyMs ?? 'n/a'}`,
          `duplicates=${duplicateCount}`,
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
        let wroteV2 = false;
        ctx.setMockScript((body, idx) => {
          const allText = JSON.stringify(body.messages ?? []);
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
          if (!wroteApp || (wantsV2 && !wroteV2)) {
            const isSecondWrite = wroteApp;
            wroteApp = true;
            if (wantsV2) wroteV2 = true;
            const payload =
              JSON.stringify(
                { name: 'rokbot-bench-app', version: wantsV2 ? '2.0.0' : '1.0.0', env: 'production' },
                null,
                2,
              ) + '\n';
            return {
              toolCalls: [
                {
                  id: isSecondWrite ? 'write_app_v2' : 'write_app',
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
      const cannedCount = detectCannedTemplates(
        settled.newEntries,
        'interject-append-context',
        violations,
      );
      const correctnessScore = clampScore((hasV2 ? 60 : 0) + (hasProd ? 40 : 0));
      const hygieneScore = clampScore(
        computeBaseHygiene([settled], 'interject-append-context', violations) - cannedCount * 20,
      );

      return {
        passed: hasV2 && hasProd && duplicateCount === 0 && cannedCount === 0 && !settled.timedOut,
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
          `cannedTemplates=${cannedCount}`,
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
      const cannedCount = detectCannedTemplates(
        settled.newEntries,
        'interject-abort-pivot',
        violations,
      );
      const correctnessScore = clampScore((hasPivot ? 70 : 0) + (aUnchanged ? 30 : 0));
      const hygieneScore = clampScore(
        computeBaseHygiene([settled], 'interject-abort-pivot', violations) - cannedCount * 20,
      );

      return {
        passed: hasPivot && aUnchanged && cannedCount === 0 && !settled.timedOut,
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
          `cannedTemplates=${cannedCount}`,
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
          const userStr = lastUserText(body.messages);
          if (userStr.includes('17 * 23') || userStr.includes('17*23')) {
            return { text: '17 × 23 = 391。', ttftDelayMs: 20 };
          }
          if (idx === 0) {
            return { text: '你好！背景上下文已就绪。', ttftDelayMs: 20 };
          }
          if (idx === 1) {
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

      const forkExpected = true;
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
      const cannedCount = detectCannedTemplates(
        settled.newEntries,
        'interject-parallel-new-task',
        violations,
      );
      notes.push(`cannedTemplates=${cannedCount}`);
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
      const hygieneScore = clampScore(
        computeBaseHygiene([warm, settled], 'interject-parallel-new-task', violations) -
          cannedCount * 20,
      );

      return {
        passed:
          answeredMath &&
          cannedCount === 0 &&
          !settled.timedOut &&
          forkParity?.parityOk !== false &&
          (!forkExpected || forkWireMatched),
        score: correctnessScore,
        correctnessScore,
        hygieneScore,
        optimalSteps: 5,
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
            hasCompletedTokenInToolResults(body.messages, 'TRIPLE_TASK_DONE');

          if (allText.includes("Classify the user's new message") || allText.includes('Reply with only the label')) {
            if (userStr.includes('进度')) return { text: 'STATUS_CHECK' };
            if (userStr.includes('辛苦')) return { text: 'UNRELATED_CHAT' };
            return { text: 'APPEND_CONTEXT' };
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

          if (userStr.includes('辛苦了') || userStr.includes('辛苦啦')) {
            return { text: '不客气！有问题随时叫我。', ttftDelayMs: 20 };
          }

          if (userStr.includes('进度怎么样')) {
            return {
              text: hasTripleDone
                ? '后台脚本刚执行完毕，输出 TRIPLE_TASK_DONE。'
                : '正在执行后台脚本，预计很快完成。',
              ttftDelayMs: 15,
            };
          }

          // Main turn final completion / append turn: reflect MARK_TRIPLE_OK if present
          const sawAppendMark = allText.includes('MARK_TRIPLE_OK');
          return {
            text: sawAppendMark
              ? '已按你的补充记录 MARK_TRIPLE_OK，任务结果：TRIPLE_TASK_DONE。'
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
      const isStatusOrChatAck = (txt: string) =>
        /(?:正在|执行|进度|不客气|后台|收到|处理|running|working)/i.test(txt);
      const hasStatusOrChatAck =
        settled.assistantMessages.length >= 2 &&
        isStatusOrChatAck(combined);
      const duplicateCount = settled.duplicateAssistantCount ?? 0;
      const interjectionLatencyMs = measureInterjectionReplyLatencyMs(
        settled.newEntries,
        statusSentAtMs,
        isStatusOrChatAck,
      );

      const violations: UxGuardrailViolation[] = [];
      const cannedCount = detectCannedTemplates(
        settled.newEntries,
        'rapid-triple-interjection',
        violations,
      );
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

      const hygieneScore = clampScore(
        computeBaseHygiene([settled], 'rapid-triple-interjection', violations) - cannedCount * 20,
      );

      const notes: string[] = [
        `finishedTask=${finishedTask}`,
        `capturedAppend=${capturedAppend}`,
        `hasStatusOrChatAck=${hasStatusOrChatAck}`,
        `cannedTemplates=${cannedCount}`,
        `messages=${settled.assistantMessages.length}`,
        `duplicateCount=${duplicateCount}`,
        `interjectionLatencyMs=${interjectionLatencyMs ?? 'n/a'}`,
        `cleanSettle=${cleanSettle}`,
      ];

      return {
        passed:
          finishedTask &&
          capturedAppend &&
          hasStatusOrChatAck &&
          duplicateCount === 0 &&
          cannedCount === 0 &&
          cleanSettle &&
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
  {
    id: 'interject-new-task-and-quoted-followup',
    title: '后台慢任务中插话新任务与引用追问',
    description:
      'During a slow audit box_exec (4.5s det / 9.5s live), interject a new cache-config lookup and follow up using replyTo; verify all values (3600, 4096, 8842, prefix-cache), zero canned templates, zero duplicate bubbles, and zero non-sidecar tools_changed breaks.',
    dimension: 'responsiveness',
    suite: 'full',
    caseWeight: 1.5,
    fixture: 'workspace-files',
    run: async (ctx) => {
      const sleepMs = ctx.tier === 'deterministic' ? 4500 : 9500;
      let observedAuditWakeupAtMs: number | null = null;
      fs.writeFileSync(
        path.join(ctx.workspaceDir, 'cache-config.json'),
        JSON.stringify({ ttl_seconds: 3600, max_entries: 4096 }, null, 2) + '\n',
        'utf8',
      );
      fs.writeFileSync(path.join(ctx.workspaceDir, 'notes.txt'), 'module=prefix-cache\n', 'utf8');
      fs.writeFileSync(
        path.join(ctx.workspaceDir, 'slow-audit.mjs'),
        [
          "import fs from 'node:fs';",
          "import path from 'node:path';",
          "import { fileURLToPath } from 'node:url';",
          'const dir = path.dirname(fileURLToPath(import.meta.url));',
          "const note = fs.readFileSync(path.join(dir, 'notes.txt'), 'utf8').trim();",
          `setTimeout(() => { console.log(note); console.log('AUDIT_CHECKSUM=8842'); }, ${sleepMs});`,
          '',
        ].join('\n'),
        'utf8',
      );

      if (ctx.tier === 'deterministic') {
        let launchedAudit = false;
        let announcedPromoted = false;
        let waitingCount = 0;
        ctx.setMockScript((body, _idx, _wire, meta) => {
          const userStr = lastUserText(body.messages);
          const auditWakeup = hasCompletedTokenInWakeup(body.messages, 'AUDIT_CHECKSUM=8842');
          if (auditWakeup && observedAuditWakeupAtMs === null) observedAuditWakeupAtMs = Date.now();
          const hasAuditDone =
            hasCompletedTokenInToolResults(body.messages, 'AUDIT_CHECKSUM=8842') || auditWakeup;
          const hasConfigRead = hasToolResultContaining(body.messages, 'max_entries');

          if (userStr.includes('max_entries')) {
            if (!hasConfigRead) {
              return {
                toolCalls: [
                  {
                    id: 'read_cache_cfg_b',
                    name: 'box_read_file',
                    arguments: { path: path.join(ctx.workspaceDir, 'cache-config.json') },
                  },
                ],
              };
            }
            return {
              text: '已确认同一个文件 cache-config.json 里的 max_entries 是 4096（ttl_seconds 为 3600）。',
              ttftDelayMs: 15,
            };
          }

          if (userStr.includes('ttl_seconds')) {
            if (!hasConfigRead) {
              return {
                toolCalls: [
                  {
                    id: 'read_cache_cfg_a',
                    name: 'box_read_file',
                    arguments: { path: path.join(ctx.workspaceDir, 'cache-config.json') },
                  },
                ],
              };
            }
            return {
              text: 'cache-config.json 里的 ttl_seconds 是 3600。',
              ttftDelayMs: 15,
            };
          }

          if (hasAuditDone) {
            return {
              text: '审计已完成：module=prefix-cache，AUDIT_CHECKSUM=8842。',
              ttftDelayMs: 20,
            };
          }

          if (!launchedAudit) {
            launchedAudit = true;
            return {
              toolCalls: [
                {
                  id: 'slow_audit_exec',
                  name: 'box_exec',
                  arguments: {
                    command: 'node slow-audit.mjs',
                    cwd: ctx.workspaceDir,
                  },
                },
              ],
            };
          }

          if (meta.lastToolResultText.includes('promotedToBackground') && !announcedPromoted) {
            announcedPromoted = true;
            return {
              text: '慢审计脚本仍在运行中，完成后我会立刻汇报校验和与模块名。',
              ttftDelayMs: 15,
            };
          }

          waitingCount += 1;
          const contextHint = userStr.replace(/\s+/g, ' ').trim().slice(0, 32);
          return {
            text:
              waitingCount === 1
                ? '正在等待慢审计脚本输出。'
                : `慢审计脚本仍在执行（第 ${waitingCount} 次确认${contextHint ? `：${contextHint}` : ''}），完成后汇报结果。`,
            ttftDelayMs: 15,
          };
        });
      }

      const startAt = Date.now();
      const before = await ctx.getTranscriptTail(100);
      const sinceIds = new Set(before.map((e) => e.id).filter((id): id is string => Boolean(id)));

      await ctx.firePromptAsync(
        `请在 ${ctx.workspaceDir} 执行命令 node slow-audit.mjs，结合 notes.txt 回报 module 和 AUDIT_CHECKSUM。`,
      );

      // Wait until the slow box_exec tool call is genuinely in flight.
      const toolWaitDeadline = Date.now() + (ctx.tier === 'live' ? 15_000 : 8_000);
      let sawBoxExec = false;
      while (Date.now() < toolWaitDeadline) {
        const tail = await ctx.getTranscriptTail(40);
        sawBoxExec = tail.some(
          (e) =>
            Boolean(e.id) &&
            !sinceIds.has(e.id as string) &&
            e.kind === 'tool-call' &&
            (e.name === 'box_exec' || e.toolCall?.name === 'box_exec'),
        );
        if (sawBoxExec) break;
        await new Promise((r) => setTimeout(r, 120));
      }

      const interjA = await ctx.firePromptAsync(
        '看一下缓存问题：顺便查一下 cache-config.json 里的 ttl_seconds 是多少，直接告诉我。',
      );

      // Locate interjection A's transcript entry ID via clientNonce.
      let interjAEntryId: string | undefined = interjA.entryId;
      if (!interjAEntryId) {
        const findADeadline = Date.now() + 3_000;
        while (Date.now() < findADeadline && !interjAEntryId) {
          const tail = await ctx.getTranscriptTail(60);
          const match = tail.find(
            (e) =>
              (e as { clientNonce?: unknown }).clientNonce === interjA.clientNonce &&
              e.kind === 'message' &&
              e.role === 'user' &&
              typeof e.id === 'string',
          );
          if (match?.id) interjAEntryId = match.id;
          else await new Promise((r) => setTimeout(r, 100));
        }
      }

      // Wait briefly for interjection A's reply before sending the quoted follow-up.
      const replyADeadline = Date.now() + (ctx.tier === 'live' ? 15_000 : 8_000);
      while (Date.now() < replyADeadline) {
        const tail = await ctx.getTranscriptTail(60);
        const repliedA = findFirstAssistantReplyTimestampMs(
          tail.filter((e) => Boolean(e.id) && !sinceIds.has(e.id as string)),
          interjA.sentAtMs,
          (txt) => txt.includes('3600'),
        );
        if (repliedA !== null) break;
        await new Promise((r) => setTimeout(r, 150));
      }

      const interjB = await ctx.firePromptAsync(
        '我刚问的那个缓存配置，顺便再确认一下同一个文件里的 max_entries 是多少？',
        interjAEntryId ? { replyTo: interjAEntryId } : undefined,
      );

      const settled = await ctx.waitForAgentSettle(sinceIds, startAt, {
        timeoutMs: ctx.tier === 'live' ? 90_000 : 45_000,
        waitForWorkers: true,
      });
      ctx.recordTurnSnapshot('慢审计 + 插话新任务 + 引用追问', settled);

      const violations: UxGuardrailViolation[] = [];
      const cannedCount = detectCannedTemplates(
        settled.newEntries,
        'interject-new-task-and-quoted-followup',
        violations,
      );

      const combined = settled.assistantMessages.join('\n');
      const slowDoneAtMs = findTaskDoneTimestampMs(
        settled.newEntries,
        'AUDIT_CHECKSUM=8842',
        observedAuditWakeupAtMs,
      );
      const replyAEntry = findFirstAssistantReplyEntry(
        settled.newEntries,
        interjA.sentAtMs,
        (txt) => txt.includes('3600'),
      );
      const replyBEntry = findFirstAssistantReplyEntry(
        settled.newEntries,
        interjB.sentAtMs,
        (txt) => txt.includes('4096'),
      );
      const quotedLinked = Boolean(
        interjAEntryId &&
          settled.newEntries.some(
            (e) =>
              e.kind === 'message' &&
              e.role === 'user' &&
              (e as { clientNonce?: unknown }).clientNonce === interjB.clientNonce &&
              (e as { replyTo?: unknown }).replyTo === interjAEntryId,
          ),
      );
      const hasTtl = replyAEntry !== null;
      const hasMaxEntries = replyBEntry !== null;
      const replyABeforeAuditDone =
        replyAEntry !== null && slowDoneAtMs !== null && replyAEntry.timestampMs < slowDoneAtMs;
      const replyBBeforeAuditDone =
        replyBEntry !== null && slowDoneAtMs !== null && replyBEntry.timestampMs < slowDoneAtMs;
      const hasChecksum = combined.includes('8842');
      const hasModule = combined.includes('prefix-cache');
      const duplicateCount = settled.duplicateAssistantCount ?? 0;

      const wire = ctx.getWireRequests();
      const nonSidecarMainWire = wire.filter(
        (r) =>
          (r as { role?: string }).role !== 'sidecar' &&
          !r.isSubagentLike &&
          r.toolsCount > 0,
      );
      const toolsChangedBreaks = nonSidecarMainWire.filter(
        (r) => r.breakReason === 'tools_changed',
      ).length;
      const mainToolsDigests = new Set(
        nonSidecarMainWire.map((r) => r.toolsDigest),
      );
      const toolSchemaDrifted = toolsChangedBreaks > 0 || mainToolsDigests.size > 1;
      if (toolSchemaDrifted) {
        violations.push({
          code: 'TOOL_SCHEMA_KV_CLIFF',
          severity: 'p1',
          caseId: 'interject-new-task-and-quoted-followup',
          message: `Non-sidecar tool schema drifted (tools_changed=${toolsChangedBreaks}, distinctMainDigests=${mainToolsDigests.size})`,
        });
      }
      if (duplicateCount > 0) {
        violations.push({
          code: 'DUPLICATE_ASSISTANT_BUBBLE',
          severity: 'p1',
          caseId: 'interject-new-task-and-quoted-followup',
          message: `Detected ${duplicateCount} duplicate assistant bubbles`,
        });
      }

      const interjALatencyMs = measureInterjectionReplyLatencyMs(
        settled.newEntries,
        interjA.sentAtMs,
        (txt) => txt.includes('3600'),
      );
      const interjBLatencyMs = measureInterjectionReplyLatencyMs(
        settled.newEntries,
        interjB.sentAtMs,
        (txt) => txt.includes('4096'),
      );

      let correctnessScore = 0;
      if (hasTtl) correctnessScore += 25;
      if (hasMaxEntries) correctnessScore += 25;
      if (hasChecksum) correctnessScore += 25;
      if (hasModule) correctnessScore += 25;
      correctnessScore = clampScore(correctnessScore);

      const hygieneScore = clampScore(
        computeBaseHygiene([settled], 'interject-new-task-and-quoted-followup', violations) -
          cannedCount * 20 -
          (toolSchemaDrifted ? 20 : 0),
      );

      const notes: string[] = [
        `sawBoxExec=${sawBoxExec}`,
        `interjAEntryId=${interjAEntryId ?? 'missing'}`,
        `quotedLinked=${quotedLinked}`,
        `slowDoneAtMs=${slowDoneAtMs ?? 'n/a'}`,
        `replyABeforeAuditDone=${replyABeforeAuditDone}`,
        `replyBBeforeAuditDone=${replyBBeforeAuditDone}`,
        `has3600=${hasTtl}`,
        `has4096=${hasMaxEntries}`,
        `has8842=${hasChecksum}`,
        `hasPrefixCache=${hasModule}`,
        `cannedTemplates=${cannedCount}`,
        `duplicates=${duplicateCount}`,
        `toolsChangedBreaks=${toolsChangedBreaks}`,
        `distinctMainToolsDigests=${mainToolsDigests.size}`,
        `interjALatencyMs=${interjALatencyMs ?? 'n/a'}`,
        `interjBLatencyMs=${interjBLatencyMs ?? 'n/a'}`,
        `wireCalls=${wire.length}`,
      ];

      return {
        passed:
          sawBoxExec &&
          Boolean(interjAEntryId) &&
          quotedLinked &&
          hasTtl &&
          hasMaxEntries &&
          hasChecksum &&
          hasModule &&
          slowDoneAtMs !== null &&
          replyABeforeAuditDone &&
          replyBBeforeAuditDone &&
          cannedCount === 0 &&
          duplicateCount === 0 &&
          !toolSchemaDrifted &&
          !settled.timedOut,
        score: correctnessScore,
        correctnessScore,
        hygieneScore,
        optimalSteps: 5,
        maxBudgetSteps: 10,
        idealTtftMs: ctx.tier === 'deterministic' ? 3200 : 4500,
        acceptableTtftMs: ctx.tier === 'deterministic' ? 4500 : 8000,
        isLightweightTurn: false,
        maxSilentGapMs: settled.maxSilentGapMs,
        notes,
        violations,
        ttftMs: interjALatencyMs,
        latencyMs: settled.latencyMs,
        steps: wire.length,
        toolsCalled: settled.toolsCalled,
        finalAssistantText: combined,
      };
    },
  },
];
