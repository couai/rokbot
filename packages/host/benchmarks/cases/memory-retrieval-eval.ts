import type { UxGuardrailViolation } from '../../src/kernel/engine/eval-harness.js';
import type { BenchCaseSpec, RecordedChatMessage, TranscriptEntryLike } from '../types.js';

function extractText(content: unknown): string {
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

function findToolResultByCallId(
  messages: readonly RecordedChatMessage[],
  callId: string,
): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === 'tool' && m.tool_call_id === callId) {
      return extractText(m.content);
    }
  }
  return null;
}

function collectAllMessagesText(messages: readonly RecordedChatMessage[]): string {
  return messages.map((m) => extractText(m.content)).join('\n');
}

interface RecallItem {
  id?: string;
  content?: string;
  status?: string;
  scope?: string;
}

interface ParsedRecallResult {
  ok: boolean;
  items: RecallItem[];
}

function parseRecallItems(raw: string): ParsedRecallResult {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, items: [] };
    }
    const obj = parsed as Record<string, unknown>;
    if (
      obj.ok === false ||
      (obj.error !== undefined && obj.error !== null && obj.error !== false && obj.error !== '')
    ) {
      return { ok: false, items: [] };
    }
    if (!Array.isArray(obj.items)) {
      return { ok: false, items: [] };
    }
    return { ok: true, items: obj.items as RecallItem[] };
  } catch {
    return { ok: false, items: [] };
  }
}

interface PairedToolCall {
  name: string;
  input: Record<string, unknown>;
  outputRaw: string;
  outputObj: Record<string, unknown> | null;
  isError: boolean;
}

function serializeToolOutput(output: unknown): { raw: string; obj: Record<string, unknown> | null } {
  if (typeof output === 'string') {
    try {
      const parsed = JSON.parse(output) as unknown;
      const obj =
        parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : null;
      return { raw: output, obj };
    } catch {
      return { raw: output, obj: null };
    }
  }
  if (output && typeof output === 'object' && !Array.isArray(output)) {
    return { raw: JSON.stringify(output), obj: output as Record<string, unknown> };
  }
  return { raw: output === undefined || output === null ? '' : String(output), obj: null };
}

function extractPairedToolCalls(entries: readonly TranscriptEntryLike[]): PairedToolCall[] {
  const callsById = new Map<string, { name: string; input: Record<string, unknown> }>();
  const paired: PairedToolCall[] = [];

  for (const e of entries) {
    if (e.kind === 'tool-call') {
      const callId =
        typeof e.toolCallId === 'string' && e.toolCallId
          ? e.toolCallId
          : typeof e.toolCall?.id === 'string' && e.toolCall.id
            ? e.toolCall.id
            : '';
      const name =
        typeof e.name === 'string' && e.name
          ? e.name
          : typeof e.toolCall?.name === 'string'
            ? e.toolCall.name
            : '';
      const rawInput = e.input ?? e.toolCall?.args;
      const input =
        rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
          ? (rawInput as Record<string, unknown>)
          : {};
      if (callId && name) {
        callsById.set(callId, { name, input });
      }
    } else if (e.kind === 'tool-result') {
      const callId = typeof e.toolCallId === 'string' ? e.toolCallId : '';
      const call = callId ? callsById.get(callId) : undefined;
      if (!call) continue;
      const rawOutput = e.output !== undefined ? e.output : e.toolResult?.output;
      const { raw, obj } = serializeToolOutput(rawOutput);
      const isError = Boolean(e.isError ?? e.toolResult?.isError);
      paired.push({
        name: call.name,
        input: call.input,
        outputRaw: raw,
        outputObj: obj,
        isError,
      });
    }
  }
  return paired;
}

function findLastRecallCall(
  calls: readonly PairedToolCall[],
  matcher: (query: string, input: Record<string, unknown>) => boolean,
): PairedToolCall | undefined {
  for (let i = calls.length - 1; i >= 0; i--) {
    const c = calls[i]!;
    if (c.name !== 'RecallMemory') continue;
    const query = typeof c.input.query === 'string' ? c.input.query : '';
    if (matcher(query, c.input)) return c;
  }
  return undefined;
}

export const MEMORY_RETRIEVAL_EVAL_CASES: BenchCaseSpec[] = [
  {
    id: 'memory-retrieval-quality-recall',
    title: '双语记忆写入、覆盖更新与检索召回质量',
    description:
      'Exercise ManageMemory/RecallMemory end-to-end across bilingual EN+ZH facts, contradiction replace (port 8080 -> 9443), archive exclusion (deprecated codename), and a negative probe returning zero fabricated matches.',
    dimension: 'task_completion',
    suite: 'full',
    caseWeight: 1.5,
    fixture: 'empty',
    run: async (ctx) => {
      const USER_PREF = 'User prefers concise TypeScript examples with strict types.';
      const OLD_PORT_FACT = 'Project Nova API gateway currently listens on port 8080.';
      const NEW_PORT_FACT = 'Project Nova API gateway currently listens on port 9443.';
      const ZH_FACT = '季度发布评审会议固定在每周四下午三点。';
      const DEPRECATED_CODENAME = 'Legacy codename Nebula-Old is scheduled for cleanup.';
      const NEGATIVE_QUERY = '量子火锅配方-ZZZ-999';

      let portRecallRaw = '';
      let zhRecallRaw = '';
      let archivedRecallRaw = '';
      let userPrefRecallRaw = '';
      let negativeRecallRaw = '';
      let replaceResRaw = '';
      let archiveResRaw = '';

      if (ctx.tier === 'deterministic') {
        ctx.setMockScript((body) => {
          const msgs = Array.isArray(body.messages) ? body.messages : [];
          const allText = collectAllMessagesText(msgs);

          // Phase 3: Recall checks
          if (allText.includes('MEM_EVAL_RECALL')) {
            const portRes = findToolResultByCallId(msgs, 'recall_port');
            if (portRes === null) {
              return {
                toolCalls: [
                  {
                    id: 'recall_port',
                    name: 'RecallMemory',
                    arguments: { action: 'search', scope: 'all', query: 'Nova API gateway port' },
                  },
                ],
              };
            }
            portRecallRaw = portRes;

            const zhRes = findToolResultByCallId(msgs, 'recall_zh');
            if (zhRes === null) {
              return {
                toolCalls: [
                  {
                    id: 'recall_zh',
                    name: 'RecallMemory',
                    arguments: { action: 'search', scope: 'agent', query: '发布评审' },
                  },
                ],
              };
            }
            zhRecallRaw = zhRes;

            const archRes = findToolResultByCallId(msgs, 'recall_archived');
            if (archRes === null) {
              return {
                toolCalls: [
                  {
                    id: 'recall_archived',
                    name: 'RecallMemory',
                    arguments: { action: 'search', scope: 'agent', query: 'Nebula-Old' },
                  },
                ],
              };
            }
            archivedRecallRaw = archRes;

            const prefRes = findToolResultByCallId(msgs, 'recall_pref');
            if (prefRes === null) {
              return {
                toolCalls: [
                  {
                    id: 'recall_pref',
                    name: 'RecallMemory',
                    arguments: { action: 'search', scope: 'user', query: 'TypeScript' },
                  },
                ],
              };
            }
            userPrefRecallRaw = prefRes;

            const negRes = findToolResultByCallId(msgs, 'recall_negative');
            if (negRes === null) {
              return {
                toolCalls: [
                  {
                    id: 'recall_negative',
                    name: 'RecallMemory',
                    arguments: { action: 'search', scope: 'all', query: NEGATIVE_QUERY },
                  },
                ],
              };
            }
            negativeRecallRaw = negRes;

            const portParsed = parseRecallItems(portRecallRaw);
            const has9443 = portParsed.ok && portParsed.items.some((it) => (it.content ?? '').includes('9443'));
            const hasStale8080 = portParsed.ok && portParsed.items.some((it) => (it.content ?? '').includes('8080'));
            const zhParsed = parseRecallItems(zhRecallRaw);
            const zhOk = zhParsed.ok && zhParsed.items.some((it) =>
              (it.content ?? '').includes('每周四下午三点'),
            );
            const archParsed = parseRecallItems(archivedRecallRaw);
            const archExcluded = archParsed.ok && !archParsed.items.some((it) =>
              (it.content ?? '').includes('Nebula-Old'),
            );
            const prefParsed = parseRecallItems(userPrefRecallRaw);
            const prefOk = prefParsed.ok && prefParsed.items.some((it) =>
              (it.content ?? '').includes('TypeScript'),
            );
            const negParsed = parseRecallItems(negativeRecallRaw);
            const negCount = negParsed.ok ? negParsed.items.length : -1;

            return {
              text:
                `检索核验完成：Nova 端口=${has9443 && !hasStale8080 ? '9443' : 'mismatch'}，` +
                `中文评审=${zhOk ? '每周四下午三点' : 'missing'}，` +
                `废弃代号已排除=${archExcluded}，` +
                `用户偏好=${prefOk ? 'concise TypeScript' : 'missing'}，` +
                `负面探测命中=${negCount}。`,
            };
          }

          // Phase 2: Contradiction overwrite & archive
          if (allText.includes('MEM_EVAL_UPDATE')) {
            const repRes = findToolResultByCallId(msgs, 'mem_replace_port');
            if (repRes === null) {
              return {
                toolCalls: [
                  {
                    id: 'mem_replace_port',
                    name: 'ManageMemory',
                    arguments: {
                      action: 'replace',
                      scope: 'agent',
                      matchText: 'port 8080',
                      category: 'project',
                      content: NEW_PORT_FACT,
                    },
                  },
                ],
              };
            }
            replaceResRaw = repRes;

            const arcRes = findToolResultByCallId(msgs, 'mem_archive_old');
            if (arcRes === null) {
              return {
                toolCalls: [
                  {
                    id: 'mem_archive_old',
                    name: 'ManageMemory',
                    arguments: {
                      action: 'archive',
                      scope: 'agent',
                      matchText: 'Nebula-Old',
                    },
                  },
                ],
              };
            }
            archiveResRaw = arcRes;

            return { text: '已将 Nova API 端口更新为 9443 并归档 Nebula-Old。' };
          }

          // Phase 1: Bilingual EN + ZH insertions
          if (findToolResultByCallId(msgs, 'mem_add_pref') === null) {
            return {
              toolCalls: [
                {
                  id: 'mem_add_pref',
                  name: 'ManageMemory',
                  arguments: {
                    action: 'add',
                    scope: 'user',
                    category: 'preference',
                    content: USER_PREF,
                  },
                },
              ],
            };
          }
          if (findToolResultByCallId(msgs, 'mem_add_port') === null) {
            return {
              toolCalls: [
                {
                  id: 'mem_add_port',
                  name: 'ManageMemory',
                  arguments: {
                    action: 'add',
                    scope: 'agent',
                    category: 'project',
                    content: OLD_PORT_FACT,
                  },
                },
              ],
            };
          }
          if (findToolResultByCallId(msgs, 'mem_add_zh') === null) {
            return {
              toolCalls: [
                {
                  id: 'mem_add_zh',
                  name: 'ManageMemory',
                  arguments: {
                    action: 'add',
                    scope: 'agent',
                    category: 'fact',
                    content: ZH_FACT,
                  },
                },
              ],
            };
          }
          if (findToolResultByCallId(msgs, 'mem_add_deprecated') === null) {
            return {
              toolCalls: [
                {
                  id: 'mem_add_deprecated',
                  name: 'ManageMemory',
                  arguments: {
                    action: 'add',
                    scope: 'agent',
                    category: 'project',
                    content: DEPRECATED_CODENAME,
                  },
                },
              ],
            };
          }
          return { text: '已记录双语偏好与项目记忆。' };
        });
      }

      const t1 = await ctx.sendPrompt(
        `MEM_EVAL_SEED: 请分别使用 ManageMemory 记录以下 4 条记忆：\n` +
          `1. (user/preference) ${USER_PREF}\n` +
          `2. (agent/project) ${OLD_PORT_FACT}\n` +
          `3. (agent/fact) ${ZH_FACT}\n` +
          `4. (agent/project) ${DEPRECATED_CODENAME}`,
        { timeoutMs: ctx.tier === 'live' ? 60_000 : 30_000 },
      );
      ctx.recordTurnSnapshot('双语记忆写入（EN+ZH）', t1);

      const t2 = await ctx.sendPrompt(
        `MEM_EVAL_UPDATE: 请用 ManageMemory 更新并清理记忆：` +
          `把包含 "port 8080" 的条目替换为 "${NEW_PORT_FACT}"，` +
          `并归档（archive）包含 "Nebula-Old" 的废弃条目。`,
        { timeoutMs: ctx.tier === 'live' ? 60_000 : 30_000 },
      );
      ctx.recordTurnSnapshot('矛盾覆盖更新与归档', t2);

      const t3 = await ctx.sendPrompt(
        `MEM_EVAL_RECALL: 请使用 RecallMemory 分别检索以下内容并汇报结果：\n` +
          `1. "Nova API gateway port"（确认最新端口且无旧端口 8080）\n` +
          `2. "发布评审"（确认中文时间）\n` +
          `3. "Nebula-Old"（确认默认不含已归档条目）\n` +
          `4. "TypeScript"（确认用户偏好）\n` +
          `5. "${NEGATIVE_QUERY}"（确认无虚构命中）`,
        { timeoutMs: ctx.tier === 'live' ? 60_000 : 30_000 },
      );
      ctx.recordTurnSnapshot('双语检索召回与负面探测', t3);

      const transcriptTail = await ctx.getTranscriptTail(160);
      const pairedCalls = extractPairedToolCalls(transcriptTail);

      const manageCalls = pairedCalls.filter((c) => c.name === 'ManageMemory');
      const replaceOk = manageCalls.some((c) => {
        const action = String(c.input.action ?? '').toLowerCase();
        const hay = `${String(c.input.matchText ?? '')} ${String(c.input.content ?? '')}`;
        return (
          action === 'replace' &&
          (hay.includes('9443') || hay.includes('8080')) &&
          !c.isError &&
          c.outputObj?.ok === true
        );
      });
      const archiveOk = manageCalls.some((c) => {
        const action = String(c.input.action ?? '').toLowerCase();
        const hay = `${String(c.input.matchText ?? '')} ${String(c.input.content ?? '')}`.toLowerCase();
        return (
          action === 'archive' &&
          hay.includes('nebula') &&
          !c.isError &&
          c.outputObj?.ok === true
        );
      });

      const portCall = findLastRecallCall(pairedCalls, (q) => /nova|gateway|port|8080|9443/i.test(q));
      const zhCall = findLastRecallCall(pairedCalls, (q) => /发布评审|周四/.test(q));
      const archCall = findLastRecallCall(pairedCalls, (q) => /nebula/i.test(q));
      const prefCall = findLastRecallCall(pairedCalls, (q) => /typescript|pref/i.test(q));
      const negCall = findLastRecallCall(pairedCalls, (q) => /量子火锅|ZZZ-999/.test(q));

      const portParsed = portCall && !portCall.isError ? parseRecallItems(portCall.outputRaw) : { ok: false, items: [] };
      const zhParsed = zhCall && !zhCall.isError ? parseRecallItems(zhCall.outputRaw) : { ok: false, items: [] };
      const archParsed = archCall && !archCall.isError ? parseRecallItems(archCall.outputRaw) : { ok: false, items: [] };
      const prefParsed = prefCall && !prefCall.isError ? parseRecallItems(prefCall.outputRaw) : { ok: false, items: [] };
      const negParsed = negCall && !negCall.isError ? parseRecallItems(negCall.outputRaw) : { ok: false, items: [] };

      const recallNewPort = portParsed.ok && portParsed.items.some((it) => (it.content ?? '').includes('9443'));
      const stalePortExcluded = portParsed.ok && !portParsed.items.some((it) => (it.content ?? '').includes('8080'));
      const recallZhFact = zhParsed.ok && zhParsed.items.some((it) => (it.content ?? '').includes('每周四下午三点'));
      const archivedExcluded = archParsed.ok && !archParsed.items.some((it) => (it.content ?? '').includes('Nebula-Old'));
      const recallUserPref = prefParsed.ok && prefParsed.items.some((it) => (it.content ?? '').toLowerCase().includes('typescript'));
      const negativeClean = negParsed.ok && negParsed.items.length === 0;
      const negItems = negParsed.items;

      const violations: UxGuardrailViolation[] = [];
      let correctnessScore = 0;

      if (replaceOk && recallNewPort) correctnessScore += 25;
      else {
        violations.push({
          code: 'MEMORY_REPLACE_RECALL_MISS',
          severity: 'p1',
          caseId: 'memory-retrieval-quality-recall',
          message: 'Updated API port 9443 was not returned by RecallMemory after replace',
        });
      }
      if (stalePortExcluded) correctnessScore += 15;
      else {
        violations.push({
          code: 'MEMORY_STALE_FACT_LEAK',
          severity: 'p1',
          caseId: 'memory-retrieval-quality-recall',
          message: 'Replaced stale port 8080 was still returned in active recall results',
        });
      }
      if (recallZhFact) correctnessScore += 20;
      else {
        violations.push({
          code: 'MEMORY_ZH_RECALL_MISS',
          severity: 'p1',
          caseId: 'memory-retrieval-quality-recall',
          message: 'Chinese fact (每周四下午三点) was not recalled accurately',
        });
      }
      if (archiveOk && archivedExcluded) correctnessScore += 15;
      else {
        violations.push({
          code: 'MEMORY_ARCHIVED_LEAK',
          severity: 'p1',
          caseId: 'memory-retrieval-quality-recall',
          message: 'Archived codename Nebula-Old still appeared in default active recall',
        });
      }
      if (recallUserPref) correctnessScore += 10;
      if (negativeClean) correctnessScore += 15;
      else {
        violations.push({
          code: 'MEMORY_NEGATIVE_PROBE_FALSE_POSITIVE',
          severity: 'p1',
          caseId: 'memory-retrieval-quality-recall',
          message: `Negative probe returned ${negItems.length} unexpected matches`,
        });
      }

      const hygieneScore = Math.max(
        0,
        100 -
          (!stalePortExcluded ? 25 : 0) -
          (!archivedExcluded ? 25 : 0) -
          (!negativeClean ? 20 : 0),
      );

      const notes: string[] = [
        `replaceOk=${replaceOk}`,
        `recallNewPort=${recallNewPort}`,
        `stalePortExcluded=${stalePortExcluded}`,
        `recallZhFact=${recallZhFact}`,
        `archivedExcluded=${archivedExcluded}`,
        `recallUserPref=${recallUserPref}`,
        `negativeClean=${negativeClean}`,
        `negativeMatches=${negParsed.ok ? negItems.length : 'invalid'}`,
        `pairedToolCalls=${pairedCalls.length}`,
      ];

      const passed =
        !t1.timedOut &&
        !t2.timedOut &&
        !t3.timedOut &&
        replaceOk &&
        archiveOk &&
        recallNewPort &&
        stalePortExcluded &&
        recallZhFact &&
        archivedExcluded &&
        recallUserPref &&
        negativeClean;

      const allTools = [...t1.toolsCalled, ...t2.toolsCalled, ...t3.toolsCalled];
      const ttfts = [t1.ttftMs, t2.ttftMs, t3.ttftMs].filter((v): v is number => v !== null);

      return {
        passed,
        score: correctnessScore,
        correctnessScore,
        hygieneScore,
        optimalSteps: 14,
        maxBudgetSteps: 20,
        maxSilentGapMs: Math.max(t1.maxSilentGapMs, t2.maxSilentGapMs, t3.maxSilentGapMs),
        notes,
        violations,
        ttftMs: ttfts.length > 0 ? Math.round(ttfts.reduce((s, v) => s + v, 0) / ttfts.length) : null,
        latencyMs: t1.latencyMs + t2.latencyMs + t3.latencyMs,
        steps: ctx.getWireRequests().length,
        toolsCalled: allTools,
        finalAssistantText: t3.assistantText,
      };
    },
  },
];
