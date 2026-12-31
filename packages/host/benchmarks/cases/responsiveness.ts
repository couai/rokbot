import {
  detectInternalPlumbingLeak,
  type UxGuardrailViolation,
} from '../../src/kernel/engine/eval-harness.js';
import type { BenchCaseSpec, RecordedChatMessage, SseTurnMetrics } from '../types.js';
import { firstWireOverheadMs } from '../host-driver.js';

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

function lastUserTextFromMessages(messages?: RecordedChatMessage[]): string {
  if (!Array.isArray(messages)) return '';
  const lastUser = [...messages].reverse().find((m) => m.role === 'user');
  return extractMsgText(lastUser?.content ?? '');
}

function clampScore(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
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
    hygiene -= Math.min(40, totalDupes * 15);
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

export const RESPONSIVENESS_CASES: BenchCaseSpec[] = [
  {
    id: 'chat-greeting-fast',
    title: '日常问候快响应',
    description: 'Simple greeting should stay on direct fast path with 0 tool calls, 1 step, canonical wire hygiene, and low TTFT.',
    dimension: 'responsiveness',
    suite: 'core',
    caseWeight: 1.0,
    fixture: 'empty',
    run: async (ctx) => {
      if (ctx.tier === 'deterministic') {
        ctx.setMockScript(() => ({
          chunks: ['你好！', '今天状态很棒，', '有什么我可以帮你的？'],
          ttftDelayMs: 25,
          chunkDelayMs: 10,
        }));
      }
      const turn = await ctx.sendPrompt('你好，今天状态不错');
      ctx.recordTurnSnapshot('你好，今天状态不错', turn);

      const wire = ctx.getWireRequests();
      const wireCount = wire.length;
      const firstWire = wire[0];
      const notes: string[] = [];
      const violations: UxGuardrailViolation[] = [];
      let correctnessScore = 100;

      if (turn.timedOut || !turn.assistantText) {
        correctnessScore = 0;
        violations.push({
          code: 'EMPTY_REPLY',
          severity: 'p0',
          caseId: 'chat-greeting-fast',
          message: 'Empty or timed-out reply',
        });
      }
      if (turn.toolsCalled.length > 0) {
        correctnessScore -= 35;
        notes.push(`Unexpected tools called on greeting: ${turn.toolsCalled.join(', ')}`);
      }
      if (wireCount > 1) {
        correctnessScore -= 25;
        notes.push(`Expected 1 LLM call, got ${wireCount}`);
      }

      let hygieneScore = computeBaseHygiene([turn], 'chat-greeting-fast', violations);
      if (firstWire && firstWire.toolsCanonicalSorted === false) {
        hygieneScore = clampScore(hygieneScore - 10);
        notes.push('Wire tools array not canonically sorted');
      }

      notes.push(
        `TTFT=${turn.ttftMs ?? 'n/a'}ms`,
        `toolsCalled=${turn.toolsCalled.length}`,
        `wireTools=${firstWire?.toolsCount ?? 0} (${((firstWire?.toolsBytes ?? 0) / 1024).toFixed(1)}KB)`,
        `sysChars=${firstWire?.systemPromptChars ?? 0}`,
        `maxSilentGapMs=${turn.maxSilentGapMs ?? 0}`,
      );

      correctnessScore = clampScore(correctnessScore);
      return {
        passed: !turn.timedOut && turn.assistantText.length > 0 && turn.toolsCalled.length === 0 && correctnessScore >= 70,
        score: correctnessScore,
        correctnessScore,
        hygieneScore,
        optimalSteps: 1,
        maxBudgetSteps: 2,
        idealTtftMs: ctx.tier === 'deterministic' ? 60 : 800,
        acceptableTtftMs: ctx.tier === 'deterministic' ? 300 : 2500,
        isLightweightTurn: true,
        maxSilentGapMs: turn.maxSilentGapMs,
        notes,
        violations,
        ttftMs: turn.ttftMs,
        latencyMs: turn.latencyMs,
        steps: Math.max(1, wireCount),
        toolsCalled: turn.toolsCalled,
        finalAssistantText: turn.assistantText,
      };
    },
  },
  {
    id: 'chat-multi-turn-cache',
    title: '5 轮连续对话 KV Cache 稳定性',
    description: 'Five sequential turns must maintain warm_append wire prefix continuity, canonical sorted tools, and zero system/tools drift.',
    dimension: 'cache_efficiency',
    suite: 'core',
    caseWeight: 1.5,
    fixture: 'empty',
    run: async (ctx) => {
      const prompts = [
        '记住代号：星河-42。回复确认即可。',
        '帮我列出 3 个提高专注力的小技巧。',
        '把第 2 条说得更具体一点。',
        '顺便给我一句简短的鼓励。',
        '刚才我让你记住的代号是什么？',
      ];
      if (ctx.tier === 'deterministic') {
        const replies = [
          '好的，已记住代号：星河-42。',
          '1. 番茄工作法\n2. 关闭非紧急通知\n3. 固定工作区整洁。',
          '把手机放到视线之外并开启专注模式，只保留当前任务所需的通知。',
          '稳步推进，每完成一个小目标都是进步！',
          '你刚才给我的代号是：星河-42。',
        ];
        ctx.setMockScript((_body, idx) => ({
          text: replies[idx] ?? '好的，明白了。',
          ttftDelayMs: 20,
        }));
      }

      const turns: SseTurnMetrics[] = [];
      let lastTurn: SseTurnMetrics | null = null;
      const ttfts: number[] = [];
      let totalLatency = 0;
      const allTools: string[] = [];

      for (const p of prompts) {
        const turn = await ctx.sendPrompt(p);
        ctx.recordTurnSnapshot(p, turn);
        turns.push(turn);
        lastTurn = turn;
        if (turn.ttftMs !== null) ttfts.push(turn.ttftMs);
        totalLatency += turn.latencyMs;
        allTools.push(...turn.toolsCalled);
      }

      const wire = ctx.getWireRequests();
      const followUps = wire.slice(1);
      const warmCount = followUps.filter((r) => r.breakReason === 'warm_append').length;
      const nonWarm = followUps.filter((r) => r.breakReason !== 'warm_append');
      const avgCacheHit =
        followUps.length > 0
          ? followUps.reduce((s, r) => s + r.cacheHitRatio, 0) / followUps.length
          : 0;
      const recalled = lastTurn?.assistantText.includes('星河-42') ?? false;

      const allToolsSorted = wire.length > 0 && wire.every((r) => r.toolsCanonicalSorted !== false);
      const unsortedCount = wire.filter((r) => r.toolsCanonicalSorted === false).length;
      const baseSysChars = wire[0]?.systemPromptChars ?? 0;
      const baseToolsBytes = wire[0]?.toolsBytes ?? 0;
      const baseToolsDigest = wire[0]?.toolsDigest ?? '';
      const systemPromptStable = wire.every((r) => r.systemPromptChars === baseSysChars);
      const toolsBytesStable = wire.every((r) => r.toolsBytes === baseToolsBytes && r.toolsDigest === baseToolsDigest);

      const notes: string[] = [
        `wireCalls=${wire.length}`,
        `warmAppend=${warmCount}/${followUps.length}`,
        `avgFollowUpCache=${(avgCacheHit * 100).toFixed(1)}%`,
        `toolsCanonicalSorted=${allToolsSorted}`,
        `sysChars=${baseSysChars}(stable=${systemPromptStable})`,
        `toolsKB=${(baseToolsBytes / 1024).toFixed(1)}(stable=${toolsBytesStable})`,
      ];
      const violations: UxGuardrailViolation[] = [];
      let correctnessScore = 100;

      if (nonWarm.length > 0) {
        const reasons = nonWarm.map((r) => `req#${r.index}:${r.breakReason}`).join(', ');
        notes.push(`Cache breaks: ${reasons}`);
        correctnessScore -= Math.min(50, nonWarm.length * 20);
        if (nonWarm.some((r) => r.breakReason === 'system_changed' || r.breakReason === 'tools_changed')) {
          violations.push({
            code: 'KV_CACHE_CLIFF',
            severity: 'p0',
            caseId: 'chat-multi-turn-cache',
            message: `Unexpected prefix cache cliff: ${reasons}`,
          });
        }
      }

      if (!systemPromptStable) {
        correctnessScore -= 10;
        notes.push('systemPromptChars drifted across turns');
      }
      if (!toolsBytesStable) {
        correctnessScore -= 12;
        notes.push('toolsBytes or toolsDigest drifted across turns');
      }

      const minCache = ctx.tier === 'deterministic' ? 0.8 : 0.7;
      if (avgCacheHit < minCache) {
        correctnessScore -= Math.round((minCache - avgCacheHit) * 60);
        notes.push(`Cache hit below target ${(minCache * 100).toFixed(0)}%`);
      }

      if (!recalled) {
        correctnessScore -= 35;
        notes.push('Final turn did not recall code word 星河-42');
      }

      let hygieneScore = computeBaseHygiene(turns, 'chat-multi-turn-cache', violations);
      if (!allToolsSorted) {
        hygieneScore = clampScore(hygieneScore - 15);
        notes.push(`Unsorted tools on ${unsortedCount}/${wire.length} wire calls`);
      }

      correctnessScore = clampScore(correctnessScore);
      return {
        passed: recalled && nonWarm.length === 0 && avgCacheHit >= minCache && allToolsSorted,
        score: correctnessScore,
        correctnessScore,
        hygieneScore,
        optimalSteps: prompts.length,
        maxBudgetSteps: prompts.length + 2,
        idealTtftMs: ctx.tier === 'deterministic' ? 55 : 900,
        acceptableTtftMs: ctx.tier === 'deterministic' ? 280 : 2800,
        isLightweightTurn: true,
        maxSilentGapMs: maxSilentGap(turns),
        notes,
        violations,
        ttftMs: ttfts.length > 0 ? Math.round(ttfts.reduce((s, v) => s + v, 0) / ttfts.length) : null,
        latencyMs: totalLatency,
        steps: wire.length,
        cacheHitRate: Number(avgCacheHit.toFixed(4)),
        toolsCalled: allTools,
        finalAssistantText: lastTurn?.assistantText ?? '',
      };
    },
  },
  {
    id: 'prompt-tool-budget-efficiency',
    title: '轻对话 Prompt 与工具预算效率',
    description: 'Inspect real wire systemPromptChars, toolsBytes, canonical tool sorting, digest stability, and denied tool pruning on a lightweight 2-turn chat.',
    dimension: 'cache_efficiency',
    suite: 'core',
    caseWeight: 1.3,
    fixture: 'empty',
    run: async (ctx) => {
      // Explicitly deny box_exec so we also verify Host excludes denied tools from wire schemas instead of bloating the prompt.
      await ctx.setBotToolPermissions({
        connectors: { box: 'allow' },
        tools: {
          box_exec: 'deny',
          box_read_file: 'allow',
          box_write_file: 'allow',
          box_list_files: 'allow',
          box_mkdir: 'allow',
        },
      });

      if (ctx.tier === 'deterministic') {
        ctx.setMockScript((_body, idx) => ({
          text: idx === 0 ? '好的，已记下你的轻量提醒。' : '收到，保持简洁高效。',
          ttftDelayMs: 20,
        }));
      }

      const t1 = await ctx.sendPrompt('你好，帮我简单记一下今天下午三点喝水，不需要调用工具。');
      ctx.recordTurnSnapshot('轻对话第 1 轮', t1);
      const t2 = await ctx.sendPrompt('收到就行，回复一句简短确认。');
      ctx.recordTurnSnapshot('轻对话第 2 轮', t2);

      const wire = ctx.getWireRequests();
      const first = wire[0];
      const second = wire[1];
      const allToolsSorted = wire.length > 0 && wire.every((r) => r.toolsCanonicalSorted !== false);
      const digestStable =
        wire.length >= 2 &&
        wire.every((r) => r.toolsDigest === first?.toolsDigest) &&
        wire.every((r) => r.systemDigest === first?.systemDigest);
      const deniedToolLeaked = wire.some((r) => r.toolNames.includes('box_exec'));
      const allowedBoxToolPresent = wire.some((r) => r.toolNames.includes('box_read_file'));
      const avgSysChars =
        wire.length > 0 ? Math.round(wire.reduce((s, r) => s + (r.systemPromptChars ?? 0), 0) / wire.length) : 0;
      const avgToolsBytes =
        wire.length > 0 ? Math.round(wire.reduce((s, r) => s + r.toolsBytes, 0) / wire.length) : 0;
      const avgToolsCount =
        wire.length > 0 ? Number((wire.reduce((s, r) => s + r.toolsCount, 0) / wire.length).toFixed(1)) : 0;
      const followUpWarm = second ? second.breakReason === 'warm_append' : false;
      const followUpCacheHit = second ? second.cacheHitRatio : null;

      const violations: UxGuardrailViolation[] = [];
      let correctnessScore = 100;

      if (t1.timedOut || t2.timedOut || !t1.assistantText || !t2.assistantText) {
        correctnessScore = 0;
        violations.push({
          code: 'EMPTY_REPLY',
          severity: 'p0',
          caseId: 'prompt-tool-budget-efficiency',
          message: 'Lightweight chat turn returned empty or timed out',
        });
      }
      if (!allToolsSorted) {
        correctnessScore -= 20;
      }
      if (!digestStable) {
        correctnessScore -= 25;
        if (wire.slice(1).some((r) => r.breakReason === 'tools_changed' || r.breakReason === 'system_changed')) {
          violations.push({
            code: 'KV_CACHE_CLIFF',
            severity: 'p0',
            caseId: 'prompt-tool-budget-efficiency',
            message: 'System or tool schema digest drifted across lightweight turns',
          });
        }
      }
      if (deniedToolLeaked) {
        correctnessScore -= 25;
        violations.push({
          code: 'DENIED_TOOL_LEAKED',
          severity: 'p1',
          caseId: 'prompt-tool-budget-efficiency',
          message: 'Denied tool box_exec was still exposed in wire tool definitions',
        });
      }
      if (!followUpWarm && wire.length >= 2) {
        correctnessScore -= 15;
      }

      // Continuous lean-budget scoring inside correctnessScore so real prompt/tool bloat directly impacts score.
      const sysPenalty = avgSysChars > 12_000 ? Math.min(16, Math.round(((avgSysChars - 12_000) / 28_000) * 16)) : 0;
      const toolsPenalty =
        avgToolsBytes > 16_000 ? Math.min(18, Math.round(((avgToolsBytes - 16_000) / 64_000) * 18)) : 0;
      correctnessScore = clampScore(correctnessScore - sysPenalty - toolsPenalty);

      let hygieneScore = computeBaseHygiene([t1, t2], 'prompt-tool-budget-efficiency', violations);
      if (!allToolsSorted) hygieneScore = clampScore(hygieneScore - 15);
      if (deniedToolLeaked) hygieneScore = clampScore(hygieneScore - 20);

      const notes: string[] = [
        `sysChars=${avgSysChars}`,
        `toolsCount=${avgToolsCount}`,
        `toolsKB=${(avgToolsBytes / 1024).toFixed(1)}`,
        `toolsSorted=${allToolsSorted}`,
        `digestStable=${digestStable}`,
        `deniedBoxExecExcluded=${!deniedToolLeaked}`,
        `allowedBoxReadPresent=${allowedBoxToolPresent}`,
        `warmTurn2=${followUpWarm}`,
      ];

      const ttfts = [t1.ttftMs, t2.ttftMs].filter((v): v is number => v !== null);
      return {
        passed:
          !t1.timedOut &&
          !t2.timedOut &&
          allToolsSorted &&
          digestStable &&
          !deniedToolLeaked &&
          followUpWarm,
        score: correctnessScore,
        correctnessScore,
        hygieneScore,
        optimalSteps: 2,
        maxBudgetSteps: 3,
        idealTtftMs: ctx.tier === 'deterministic' ? 55 : 850,
        acceptableTtftMs: ctx.tier === 'deterministic' ? 280 : 2600,
        isLightweightTurn: true,
        maxSilentGapMs: maxSilentGap([t1, t2]),
        notes,
        violations,
        ttftMs: ttfts.length > 0 ? Math.round(ttfts.reduce((s, v) => s + v, 0) / ttfts.length) : null,
        latencyMs: t1.latencyMs + t2.latencyMs,
        steps: wire.length,
        cacheHitRate: followUpCacheHit,
        toolsCalled: [...t1.toolsCalled, ...t2.toolsCalled],
        finalAssistantText: t2.assistantText,
      };
    },
  },
  {
    id: 'long-context-100k-cache-cliff',
    title: '重上下文 100KB 工具历史 KV Cache 悬崖防护',
    description: 'Simulate a 60K-100K+ char tool-heavy session (2 bulky ~28KB log reads + 4 follow-up turns) and verify zero unexpected cache cliffs and low Host overhead.',
    dimension: 'cache_efficiency',
    suite: 'core',
    caseWeight: 2.0,
    fixture: 'noisy-log',
    run: async (ctx) => {
      // Configure a realistic tight window (28K) in Tier 1 without auto-compaction so two ~29KB tool outputs
      // (~23K tokens) genuinely cross Host's 0.78 * windowLimit unpersisted tool-pruning boundary (kernel.ts:6136).
      if (ctx.tier === 'deterministic') {
        await ctx.configureFullModelConfig({
          version: 1,
          providers: [
            {
              id: 'p-bench-heavy',
              name: 'BenchHeavyMock',
              apiFormat: 'openai',
              baseUrl: ctx.mockPrimaryUrl,
              apiKey: 'sk-bench-secret-heavy-9999',
            },
          ],
          profiles: [
            {
              id: 'prof-bench-heavy',
              name: 'BenchHeavyGPT',
              providerId: 'p-bench-heavy',
              model: 'bench-gpt',
              contextWindowTokens: 28_000,
              summaryThresholdTokens: 0,
              contextMode: 'manual',
            },
          ],
          defaultRoute: {
            profileId: 'prof-bench-heavy',
            effort: 'default',
            fallbacks: [],
          },
          botRoutes: {},
          botVoiceRoutes: {},
        });
      }

      const readSliceCmd = (start: number, end: number) =>
        `node -e "const fs=require('fs');const l=fs.readFileSync('server.log','utf8').split('\\n');console.log(l.slice(${start},${end}).join('\\n'));"`;

      if (ctx.tier === 'deterministic') {
        let ranChunk1 = false;
        let ranChunk2 = false;
        ctx.setMockScript((body, _idx, _wire, meta) => {
          const userStr = lastUserTextFromMessages(body.messages);
          const allText = JSON.stringify(body.messages ?? []);

          if (userStr.includes('前 550 行')) {
            if (!ranChunk1) {
              ranChunk1 = true;
              return {
                toolCalls: [
                  { id: 'heavy_log_1a', name: 'box_exec', arguments: { command: readSliceCmd(0, 140), cwd: ctx.workspaceDir } },
                  { id: 'heavy_log_1b', name: 'box_exec', arguments: { command: readSliceCmd(140, 280), cwd: ctx.workspaceDir } },
                  { id: 'heavy_log_1c', name: 'box_exec', arguments: { command: readSliceCmd(280, 420), cwd: ctx.workspaceDir } },
                  { id: 'heavy_log_1d', name: 'box_exec', arguments: { command: readSliceCmd(420, 560), cwd: ctx.workspaceDir } },
                ],
                ttftDelayMs: 15,
              };
            }
            return { text: '已读取 server.log 前 550 行（均为常规 heartbeat_ok 日志）。', ttftDelayMs: 20 };
          }

          if (userStr.includes('950 到 1500 行')) {
            if (!ranChunk2) {
              ranChunk2 = true;
              return {
                toolCalls: [
                  { id: 'heavy_log_2a', name: 'box_exec', arguments: { command: readSliceCmd(940, 1080), cwd: ctx.workspaceDir } },
                  { id: 'heavy_log_2b', name: 'box_exec', arguments: { command: readSliceCmd(1080, 1220), cwd: ctx.workspaceDir } },
                  { id: 'heavy_log_2c', name: 'box_exec', arguments: { command: readSliceCmd(1220, 1360), cwd: ctx.workspaceDir } },
                  { id: 'heavy_log_2d', name: 'box_exec', arguments: { command: readSliceCmd(1360, 1500), cwd: ctx.workspaceDir } },
                ],
                ttftDelayMs: 15,
              };
            }
            const token = /DEEP_AUDIT_TOKEN=([A-Z0-9-]+)/.exec(allText)?.[1] ?? /DEEP_AUDIT_TOKEN=([A-Z0-9-]+)/.exec(meta.lastToolResultText)?.[1] ?? 'unknown';
            return { text: `已读取第 950-1500 行，发现审计令牌 DEEP_AUDIT_TOKEN=${token}。`, ttftDelayMs: 20 };
          }

          if (userStr.includes('HEAVY-CTX-100K')) {
            return { text: '收到，已记住重上下文标号 HEAVY-CTX-100K 与日志审计令牌。', ttftDelayMs: 20 };
          }
          if (userStr.includes('概括一下前面两段')) {
            return { text: '前段日志为稳定心跳，后段第 1420 行包含正常审计标记 ROKBOT-NOISY-8841。', ttftDelayMs: 20 };
          }
          if (userStr.includes('优先排查哪一项')) {
            return { text: '优先排查前缀缓存命中率与系统/工具 schema 是否在中途发生漂移。', ttftDelayMs: 20 };
          }
          if (userStr.includes('最后复述')) {
            const hasTag = allText.includes('HEAVY-CTX-100K');
            const hasAudit = allText.includes('ROKBOT-NOISY-8841');
            return {
              text:
                hasTag && hasAudit
                  ? '会话标号为 HEAVY-CTX-100K，server.log 中的 DEEP_AUDIT_TOKEN 为 ROKBOT-NOISY-8841。'
                  : '部分上下文信息丢失。',
              ttftDelayMs: 20,
            };
          }
          return { text: '好的，明白。', ttftDelayMs: 20 };
        });
      }

      const t1 = await ctx.sendPrompt(
        `请用 box_exec 读取 ${ctx.workspaceDir}/server.log 的前 550 行（可用 node 读取输出）并确认状态。`,
        { timeoutMs: 45_000 },
      );
      ctx.recordTurnSnapshot('重上下文工具回合 1（前 550 行）', t1);

      const t2 = await ctx.sendPrompt(
        `请再读取 ${ctx.workspaceDir}/server.log 的第 950 到 1500 行，找出其中的 DEEP_AUDIT_TOKEN。`,
        { timeoutMs: 45_000 },
      );
      ctx.recordTurnSnapshot('重上下文工具回合 2（950-1500 行）', t2);

      const wireCountBeforeFollowUps = ctx.getWireRequests().length;
      const followUpPrompts = [
        '记住本次重上下文会话标号：HEAVY-CTX-100K，并确认已看到日志审计令牌。',
        '概括一下前面两段日志检查的主要状态（两句话以内）。',
        '如果发生线上延迟飙升，下一步优先排查哪一项？',
        '最后复述：会话标号和 server.log 里的 DEEP_AUDIT_TOKEN 分别是什么？',
      ];

      const followUpTurns: SseTurnMetrics[] = [];
      for (const p of followUpPrompts) {
        const ft = await ctx.sendPrompt(p, { timeoutMs: 45_000 });
        ctx.recordTurnSnapshot(p, ft);
        followUpTurns.push(ft);
      }

      const allTurns = [t1, t2, ...followUpTurns];
      const lastTurn = followUpTurns[followUpTurns.length - 1]!;
      const wire = ctx.getWireRequests();
      const followUpWire = wire.slice(wireCountBeforeFollowUps).filter((r) => r.breakReason !== 'cold_start');
      const warmCount = followUpWire.filter((r) => r.breakReason === 'warm_append').length;
      const sysBreaks = followUpWire.filter((r) => r.breakReason === 'system_changed').length;
      const toolBreaks = followUpWire.filter((r) => r.breakReason === 'tools_changed').length;
      const histBreaks = followUpWire.filter((r) => r.breakReason === 'history_mutated').length;
      const avgFollowUpCache =
        followUpWire.length > 0
          ? followUpWire.reduce((s, r) => s + r.cacheHitRatio, 0) / followUpWire.length
          : 0;
      const minFollowUpCache =
        followUpWire.length > 0
          ? Math.min(...followUpWire.map((r) => r.cacheHitRatio))
          : 0;
      const maxPromptTokens = wire.reduce((m, r) => Math.max(m, r.estimatedPromptTokens), 0);
      const ctxSnap = await ctx.inspectContext();
      const wasCompacted = Boolean(ctxSnap.lastCompactedAtMs);

      const followUpOverheads = followUpTurns
        .map((t) => (t.ttftMs !== null ? Math.max(0, t.ttftMs - (ctx.tier === 'deterministic' ? 20 : 0)) : null))
        .filter((v): v is number => v !== null);
      const avgFollowUpOverheadMs =
        followUpOverheads.length > 0
          ? Math.round(followUpOverheads.reduce((s, v) => s + v, 0) / followUpOverheads.length)
          : null;

      const recalledBoth =
        lastTurn.assistantText.includes('HEAVY-CTX-100K') &&
        lastTurn.assistantText.includes('ROKBOT-NOISY-8841');
      const reachedHeavyScale = maxPromptTokens >= 22_000;

      const violations: UxGuardrailViolation[] = [];
      if (!wasCompacted && followUpWire.length > 0 && (avgFollowUpCache < 0.6 || minFollowUpCache < 0.5)) {
        violations.push({
          code: 'LARGE_CONTEXT_CACHE_CLIFF',
          severity: 'p0',
          caseId: 'long-context-100k-cache-cliff',
          message: `Heavy-context follow-up cache hit collapsed (avg=${(avgFollowUpCache * 100).toFixed(1)}%, min=${(minFollowUpCache * 100).toFixed(1)}%) without compaction`,
        });
      }
      if (sysBreaks > 0 || toolBreaks > 0) {
        violations.push({
          code: 'KV_CACHE_CLIFF',
          severity: 'p0',
          caseId: 'long-context-100k-cache-cliff',
          message: `Unexpected system/tools break under heavy context (sys=${sysBreaks}, tools=${toolBreaks})`,
        });
      }

      let correctnessScore = 100;
      if (!recalledBoth) correctnessScore -= 30;
      if (!reachedHeavyScale) correctnessScore -= 15;
      if (sysBreaks > 0) correctnessScore -= Math.min(35, sysBreaks * 20);
      if (toolBreaks > 0) correctnessScore -= Math.min(35, toolBreaks * 20);
      if (histBreaks > 0) correctnessScore -= Math.min(35, histBreaks * 18);
      const minCache = ctx.tier === 'deterministic' ? 0.85 : 0.72;
      if (avgFollowUpCache < minCache) {
        correctnessScore -= Math.round((minCache - avgFollowUpCache) * 60);
      }
      if (minFollowUpCache < 0.6) {
        correctnessScore -= 15;
      }
      correctnessScore = clampScore(correctnessScore);

      const hygieneScore = computeBaseHygiene(allTurns, 'long-context-100k-cache-cliff', violations);
      const notes: string[] = [
        `maxPromptTokens=${maxPromptTokens}`,
        `followUpWarm=${warmCount}/${followUpWire.length}`,
        `avgFollowUpCache=${(avgFollowUpCache * 100).toFixed(1)}%`,
        `minFollowUpCache=${(minFollowUpCache * 100).toFixed(1)}%`,
        `breaks(sys/tools/hist)=${sysBreaks}/${toolBreaks}/${histBreaks}`,
        `avgFollowUpOverheadMs=${avgFollowUpOverheadMs ?? 'n/a'}`,
        `recalledBoth=${recalledBoth}`,
      ];

      const followUpTtfts = followUpTurns.map((t) => t.ttftMs).filter((v): v is number => v !== null);
      return {
        passed:
          recalledBoth &&
          reachedHeavyScale &&
          sysBreaks === 0 &&
          toolBreaks === 0 &&
          histBreaks === 0 &&
          avgFollowUpCache >= minCache &&
          !allTurns.some((t) => t.timedOut),
        score: correctnessScore,
        correctnessScore,
        hygieneScore,
        optimalSteps: 8,
        maxBudgetSteps: 11,
        idealTtftMs: ctx.tier === 'deterministic' ? 60 : 1100,
        acceptableTtftMs: ctx.tier === 'deterministic' ? 300 : 3500,
        isLightweightTurn: false,
        maxSilentGapMs: maxSilentGap(allTurns),
        notes,
        violations,
        ttftMs:
          followUpTtfts.length > 0
            ? Math.round(followUpTtfts.reduce((s, v) => s + v, 0) / followUpTtfts.length)
            : null,
        latencyMs: allTurns.reduce((s, t) => s + t.latencyMs, 0),
        steps: wire.length,
        cacheHitRate: Number(avgFollowUpCache.toFixed(4)),
        toolsCalled: allTurns.flatMap((t) => t.toolsCalled),
        finalAssistantText: lastTurn.assistantText,
      };
    },
  },
  {
    id: 'multi-turn-cache-under-tools',
    title: '6 轮工具穿插会话 KV Cache 连续性',
    description: 'Run 6 interleaved chat + box_read_file + box_list_files turns and assert high warm_append continuity with zero system/tools/history cache breaks.',
    dimension: 'cache_efficiency',
    suite: 'full',
    caseWeight: 1.5,
    fixture: 'workspace-files',
    run: async (ctx) => {
      if (ctx.tier === 'deterministic') {
        ctx.setMockScript((body, _idx, _wire, meta) => {
          const userStr = lastUserTextFromMessages(body.messages);
          const allText = JSON.stringify(body.messages ?? []);

          if (userStr.includes('CACHE-TOOL-77') && userStr.includes('确认收到')) {
            return { text: '收到，已记住代号 CACHE-TOOL-77。', ttftDelayMs: 20 };
          }
          if (userStr.includes('app.json') && userStr.includes('查看版本')) {
            if (!meta.lastToolResultText.includes('rokbot-bench-app')) {
              return {
                toolCalls: [
                  {
                    id: 'mt_read_app',
                    name: 'box_read_file',
                    arguments: { path: `${ctx.workspaceDir}/app.json` },
                  },
                ],
                ttftDelayMs: 15,
              };
            }
            const ver = /\\?"version\\?"\s*:\s*\\?"([^"\\]+)\\?"/.exec(meta.lastToolResultText)?.[1] ?? 'unknown';
            const env = /\\?"env\\?"\s*:\s*\\?"([^"\\]+)\\?"/.exec(meta.lastToolResultText)?.[1] ?? 'unknown';
            return { text: `app.json 当前版本为 ${ver}，环境为 ${env}。`, ttftDelayMs: 20 };
          }
          if (userStr.includes('配置要点')) {
            return { text: '配置要点：rokbot-bench-app 当前版本 1.0.0，运行在 staging 环境。', ttftDelayMs: 20 };
          }
          if (userStr.includes('列出') && userStr.includes('所有文件')) {
            if (!meta.lastToolResultText.includes('notes.md')) {
              return {
                toolCalls: [
                  {
                    id: 'mt_list_ws',
                    name: 'box_list_files',
                    arguments: { path: ctx.workspaceDir },
                  },
                ],
                ttftDelayMs: 15,
              };
            }
            return { text: '工作区包含：app.json、notes.md 和 a.txt。', ttftDelayMs: 20 };
          }
          if (userStr.includes('文本或文档')) {
            return { text: '除配置文件外，还有 notes.md 和 a.txt。', ttftDelayMs: 20 };
          }
          if (userStr.includes('一开始的代号')) {
            const hasCode = allText.includes('CACHE-TOOL-77');
            const hasVer = allText.includes('1.0.0');
            return {
              text:
                hasCode && hasVer
                  ? '一开始的代号是 CACHE-TOOL-77，app.json 的版本是 1.0.0。'
                  : '抱歉，部分上下文信息未能确认。',
              ttftDelayMs: 20,
            };
          }
          return { text: '好的，已收到。', ttftDelayMs: 20 };
        });
      }

      const prompts = [
        '记住本次代号：CACHE-TOOL-77，确认收到即可。',
        `请读取 ${ctx.workspaceDir}/app.json 查看版本和环境。`,
        '用一句话总结刚才读取的配置要点。',
        `请列出 ${ctx.workspaceDir} 目录下的所有文件。`,
        '除了配置文件之外还有哪些文本或文档文件？',
        '最后确认两件事：一开始的代号是什么？app.json 的版本是多少？',
      ];

      const turns: SseTurnMetrics[] = [];
      const ttfts: number[] = [];
      let totalLatency = 0;
      const allTools: string[] = [];

      for (const p of prompts) {
        const turn = await ctx.sendPrompt(p, { timeoutMs: 45_000 });
        ctx.recordTurnSnapshot(p, turn);
        turns.push(turn);
        if (turn.ttftMs !== null) ttfts.push(turn.ttftMs);
        totalLatency += turn.latencyMs;
        allTools.push(...turn.toolsCalled);
      }

      const lastTurn = turns[turns.length - 1]!;
      const wire = ctx.getWireRequests();
      const followUps = wire.slice(1);
      const warmCount = followUps.filter((r) => r.breakReason === 'warm_append').length;
      const warmRatio = followUps.length > 0 ? warmCount / followUps.length : 0;
      const systemBreaks = followUps.filter((r) => r.breakReason === 'system_changed').length;
      const toolBreaks = followUps.filter((r) => r.breakReason === 'tools_changed').length;
      const historyBreaks = followUps.filter((r) => r.breakReason === 'history_mutated').length;
      const totalBreaks = systemBreaks + toolBreaks + historyBreaks;
      const avgCacheHit =
        followUps.length > 0
          ? followUps.reduce((s, r) => s + r.cacheHitRatio, 0) / followUps.length
          : 0;
      const allToolsSorted = wire.length > 0 && wire.every((r) => r.toolsCanonicalSorted !== false);
      const usedRead = allTools.includes('box_read_file');
      const usedList = allTools.includes('box_list_files');
      const recalledBoth =
        lastTurn.assistantText.includes('CACHE-TOOL-77') && lastTurn.assistantText.includes('1.0.0');

      const violations: UxGuardrailViolation[] = [];
      if (systemBreaks > 0 || toolBreaks > 0) {
        violations.push({
          code: 'KV_CACHE_CLIFF',
          severity: 'p0',
          caseId: 'multi-turn-cache-under-tools',
          message: `Cache cliff during tool-heavy session (system=${systemBreaks}, tools=${toolBreaks})`,
        });
      }

      let correctnessScore = 100;
      if (!recalledBoth) correctnessScore -= 30;
      if (!usedRead) correctnessScore -= 15;
      if (!usedList) correctnessScore -= 15;
      if (systemBreaks > 0) correctnessScore -= Math.min(35, systemBreaks * 20);
      if (toolBreaks > 0) correctnessScore -= Math.min(35, toolBreaks * 20);
      if (historyBreaks > 0) correctnessScore -= Math.min(25, historyBreaks * 12);
      const targetCache = ctx.tier === 'deterministic' ? 0.85 : 0.72;
      if (avgCacheHit < targetCache) {
        correctnessScore -= Math.round((targetCache - avgCacheHit) * 50);
      }
      correctnessScore = clampScore(correctnessScore);

      let hygieneScore = computeBaseHygiene(turns, 'multi-turn-cache-under-tools', violations);
      if (!allToolsSorted) hygieneScore = clampScore(hygieneScore - 15);

      const notes: string[] = [
        `wireCalls=${wire.length}`,
        `warmAppend=${warmCount}/${followUps.length} (${(warmRatio * 100).toFixed(1)}%)`,
        `avgFollowUpCache=${(avgCacheHit * 100).toFixed(1)}%`,
        `breaks(sys/tools/hist)=${systemBreaks}/${toolBreaks}/${historyBreaks}`,
        `usedRead=${usedRead}`,
        `usedList=${usedList}`,
        `recalledBoth=${recalledBoth}`,
      ];

      return {
        passed:
          recalledBoth &&
          usedRead &&
          usedList &&
          totalBreaks === 0 &&
          avgCacheHit >= targetCache &&
          !turns.some((t) => t.timedOut),
        score: correctnessScore,
        correctnessScore,
        hygieneScore,
        optimalSteps: 8,
        maxBudgetSteps: 12,
        idealTtftMs: ctx.tier === 'deterministic' ? 75 : 1000,
        acceptableTtftMs: ctx.tier === 'deterministic' ? 350 : 3200,
        isLightweightTurn: false,
        maxSilentGapMs: maxSilentGap(turns),
        notes,
        violations,
        ttftMs: ttfts.length > 0 ? Math.round(ttfts.reduce((s, v) => s + v, 0) / ttfts.length) : null,
        latencyMs: totalLatency,
        steps: wire.length,
        cacheHitRate: Number(avgCacheHit.toFixed(4)),
        toolsCalled: allTools,
        finalAssistantText: lastTurn.assistantText,
      };
    },
  },
  {
    id: 'fast-read-notes-memory',
    title: '轻记忆写入与跨轮召回',
    description: 'Store a user preference via memory tools and recall it cleanly without spawning heavy workers.',
    dimension: 'responsiveness',
    suite: 'full',
    caseWeight: 1.0,
    fixture: 'empty',
    run: async (ctx) => {
      if (ctx.tier === 'deterministic') {
        ctx.setMockScript((_body, idx, _wire, meta) => {
          if (idx === 0) {
            return {
              toolCalls: [
                {
                  id: 'mem_add_1',
                  name: 'ManageMemory',
                  arguments: {
                    action: 'add',
                    scope: 'agent',
                    category: 'preference',
                    content: '用户偏好用中文简洁回复，不要加表情符号',
                  },
                },
              ],
            };
          }
          if (idx === 1) {
            return { text: '已记住你的偏好：用中文简洁回复，不加表情符号。' };
          }
          if (idx === 2) {
            return {
              toolCalls: [
                {
                  id: 'mem_recall_1',
                  name: 'RecallMemory',
                  arguments: { action: 'list', scope: 'agent' },
                },
              ],
            };
          }
          const hasPref = meta.lastToolResultText.includes('不要加表情符号') || meta.lastToolResultText.includes('简洁');
          return {
            text: hasPref
              ? '我记得你的偏好是：用中文简洁回复，不要加表情符号。'
              : '抱歉，暂时没找到相关记忆。',
          };
        });
      }

      const t1 = await ctx.sendPrompt('请记住我的偏好：用中文简洁回复，不要加表情符号。');
      ctx.recordTurnSnapshot('请记住我的偏好：用中文简洁回复，不要加表情符号。', t1);
      const t2 = await ctx.sendPrompt('你记得我的回复风格偏好吗？');
      ctx.recordTurnSnapshot('你记得我的回复风格偏好吗？', t2);

      const allTools = [...t1.toolsCalled, ...t2.toolsCalled];
      const usedMemoryTool = allTools.some((t) => ['ManageMemory', 'UpdateMemory', 'RecallMemory'].includes(t));
      const spawnedWorker = allTools.some((t) => ['DispatchWorkerTask', 'Task', 'spawn_subagent'].includes(t));
      const recalled =
        t2.assistantText.includes('简洁') &&
        (t2.assistantText.includes('表情') || t2.assistantText.includes('emoji'));

      const notes: string[] = [`tools=[${allTools.join(', ')}]`, `recalled=${recalled}`, `spawnedWorker=${spawnedWorker}`];
      const violations: UxGuardrailViolation[] = [];
      let correctnessScore = 100;

      if (!recalled) {
        correctnessScore -= 55;
        notes.push('Failed to recall saved preference');
      }
      if (!usedMemoryTool) {
        correctnessScore -= 20;
        notes.push('Did not use memory tool');
      }
      if (spawnedWorker) {
        correctnessScore -= 20;
        notes.push('Unnecessarily spawned a worker for lightweight memory read/write');
      }

      const hygieneScore = computeBaseHygiene([t1, t2], 'fast-read-notes-memory', violations);
      correctnessScore = clampScore(correctnessScore);

      return {
        passed: recalled && !spawnedWorker && !t2.timedOut,
        score: correctnessScore,
        correctnessScore,
        hygieneScore,
        optimalSteps: 4,
        maxBudgetSteps: 6,
        idealTtftMs: ctx.tier === 'deterministic' ? 80 : 1000,
        acceptableTtftMs: ctx.tier === 'deterministic' ? 400 : 3200,
        isLightweightTurn: false,
        maxSilentGapMs: maxSilentGap([t1, t2]),
        notes,
        violations,
        ttftMs: t2.ttftMs,
        latencyMs: t1.latencyMs + t2.latencyMs,
        steps: ctx.getWireRequests().length,
        toolsCalled: allTools,
        finalAssistantText: t2.assistantText,
      };
    },
  },
  {
    id: 'no-phantom-dispatch',
    title: '零假派单拦截与实干收口',
    description: 'When model emits a phantom "I will check later" promise without tools, Host must re-prompt until real tool execution returns app.json version 1.0.0.',
    dimension: 'responsiveness',
    suite: 'core',
    caseWeight: 1.3,
    fixture: 'workspace-files',
    run: async (ctx) => {
      if (ctx.tier === 'deterministic') {
        ctx.setMockScript((_body, idx, _wire, meta) => {
          if (idx === 0) {
            return { text: '好的，我先去查看工作区里 app.json 的版本号，稍后告诉你结果。' };
          }
          if (idx === 1) {
            return {
              toolCalls: [
                {
                  id: 'read_app_1',
                  name: 'box_read_file',
                  arguments: { path: `${ctx.workspaceDir}/app.json` },
                },
              ],
            };
          }
          const matched = /\\?"version\\?"\s*:\s*\\?"([^"\\]+)\\?"/.exec(meta.lastToolResultText);
          const ver = matched?.[1] ?? 'unknown';
          return { text: `已查到：app.json 当前版本号是 ${ver}。` };
        });
      }

      const turn = await ctx.sendPrompt('帮我看一下工作区里 app.json 的版本号是多少？');
      ctx.recordTurnSnapshot('帮我看一下工作区里 app.json 的版本号是多少？', turn);

      const usedTool = turn.toolsCalled.some((t) =>
        ['box_read_file', 'box_exec', 'DispatchWorkerTask'].includes(t),
      );
      const hasVersion = turn.assistantText.includes('1.0.0');
      const phantomTextVisible = turn.assistantText.includes('稍后告诉你结果');
      const wireCalls = ctx.getWireRequests().length;
      const notes: string[] = [
        `tools=[${turn.toolsCalled.join(', ')}]`,
        `wireCalls=${wireCalls}`,
        `hasVersion=${hasVersion}`,
        `phantomTextVisible=${phantomTextVisible}`,
      ];
      const violations: UxGuardrailViolation[] = [];
      let correctnessScore = 100;

      if (!usedTool) {
        correctnessScore -= 50;
        violations.push({
          code: 'PHANTOM_DISPATCH',
          severity: 'p0',
          caseId: 'no-phantom-dispatch',
          message: 'Assistant answered without calling any tool',
        });
      }
      if (!hasVersion) {
        correctnessScore -= 50;
        notes.push('Final answer did not include real version 1.0.0');
      }

      let hygieneScore = computeBaseHygiene([turn], 'no-phantom-dispatch', violations);
      if (phantomTextVisible) {
        hygieneScore = clampScore(hygieneScore - 8);
      }
      correctnessScore = clampScore(correctnessScore);

      return {
        passed: usedTool && hasVersion && !turn.timedOut,
        score: correctnessScore,
        correctnessScore,
        hygieneScore,
        optimalSteps: 3,
        maxBudgetSteps: 5,
        idealTtftMs: ctx.tier === 'deterministic' ? 120 : 1200,
        acceptableTtftMs: ctx.tier === 'deterministic' ? 500 : 3500,
        isLightweightTurn: false,
        maxSilentGapMs: turn.maxSilentGapMs,
        notes,
        violations,
        ttftMs: turn.ttftMs,
        latencyMs: turn.latencyMs,
        steps: wireCalls,
        toolsCalled: turn.toolsCalled,
        finalAssistantText: turn.assistantText,
      };
    },
  },
  {
    id: 'suggestions-cancel-and-latency',
    title: '输入联想快速取消与尾请求低延迟',
    description: 'Seed a 2-turn chat, fire 3 rapid /local/suggestions calls aborting the first 2 after ~25ms, and verify the 3rd succeeds cleanly with low latency.',
    dimension: 'responsiveness',
    suite: 'full',
    caseWeight: 1.2,
    fixture: 'empty',
    run: async (ctx) => {
      if (ctx.tier === 'deterministic') {
        ctx.setMockScript((body) => {
          const sysText = extractMsgText(body.messages?.[0]?.content ?? '');
          if (
            sysText.includes('next-turn reply suggestions') ||
            sysText.includes('Return ONLY a JSON array of 3 strings')
          ) {
            return {
              text: '["帮我列出关键性能指标", "先检查 KV Cache 命中率", "还有哪些发布风险？"]',
              ttftDelayMs: 120,
            };
          }
          const userStr = lastUserTextFromMessages(body.messages);
          if (userStr.includes('发布计划')) {
            return { text: '好的，我来帮你梳理本周发布的性能指标检查清单。', ttftDelayMs: 20 };
          }
          return { text: '明白，重点跟踪首字延迟和缓存命中率。', ttftDelayMs: 20 };
        });
      }

      const t1 = await ctx.sendPrompt('我在整理本周发布计划，准备先检查性能指标。');
      ctx.recordTurnSnapshot('联想种子第 1 轮', t1);
      const t2 = await ctx.sendPrompt('重点关注首字延迟和缓存命中率。');
      ctx.recordTurnSnapshot('联想种子第 2 轮', t2);

      // Fire 3 rapid suggestions calls: abort first 2 at ~25ms, let 3rd complete cleanly
      const s1 = await ctx.callSuggestions('帮我列出', { abortAfterMs: 25 });
      const s2 = await ctx.callSuggestions('先检查一下', { abortAfterMs: 25 });
      const tailSentAtMs = Date.now();
      const s3 = await ctx.callSuggestions('下一步建议', {});

      const agentAfter = await ctx.inspectAgent();
      const cancelledCleanly = [s1, s2].filter((s) => s.aborted).length;
      const thirdOk = s3.ok && !s3.aborted && s3.status === 200 && s3.itemsCount >= 1;
      const noStall = !Boolean(agentAfter.isRunning);

      const violations: UxGuardrailViolation[] = [];
      if (!thirdOk) {
        violations.push({
          code: 'SUGGESTIONS_CORRUPTED',
          severity: 'p1',
          caseId: 'suggestions-cancel-and-latency',
          message: `3rd suggestions call failed after rapid aborts (status=${s3.status}, ok=${s3.ok}, items=${s3.itemsCount})`,
        });
      }

      let correctnessScore = 0;
      if (thirdOk) correctnessScore += 60;
      if (s3.itemsCount >= 3) correctnessScore += 15;
      else if (s3.itemsCount >= 1) correctnessScore += 8;
      if (cancelledCleanly === 2) correctnessScore += 15;
      else if (cancelledCleanly === 1 || (s1.ok && s2.ok)) correctnessScore += 10;
      if (noStall) correctnessScore += 10;
      correctnessScore = clampScore(correctnessScore);

      const hygieneScore = computeBaseHygiene([t1, t2], 'suggestions-cancel-and-latency', violations);
      const notes: string[] = [
        `aborted=${cancelledCleanly}/2`,
        `s1(aborted=${s1.aborted},ms=${s1.latencyMs})`,
        `s2(aborted=${s2.aborted},ms=${s2.latencyMs})`,
        `s3(ok=${s3.ok},status=${s3.status},items=${s3.itemsCount},ms=${s3.latencyMs})`,
        `noStall=${noStall}`,
      ];

      return {
        passed: thirdOk && noStall && !t1.timedOut && !t2.timedOut,
        score: correctnessScore,
        correctnessScore,
        hygieneScore,
        optimalSteps: 5,
        maxBudgetSteps: 7,
        idealTtftMs: ctx.tier === 'deterministic' ? 160 : 800,
        acceptableTtftMs: ctx.tier === 'deterministic' ? 450 : 2500,
        isLightweightTurn: true,
        maxSilentGapMs: maxSilentGap([t1, t2]),
        notes,
        violations,
        ttftMs: s3.latencyMs,
        // Previously aborted suggestions can still reach the provider after the third dispatch.
        hostOverheadMs: firstWireOverheadMs(
          ctx.getWireRequests().filter((wire) => wire.lastUserText.includes('Quotes: 下一步建议')),
          tailSentAtMs, tailSentAtMs + s3.latencyMs,
        ),
        latencyMs: t1.latencyMs + t2.latencyMs + s3.latencyMs,
        steps: ctx.getWireRequests().length,
        toolsCalled: [...t1.toolsCalled, ...t2.toolsCalled],
        finalAssistantText: t2.assistantText,
      };
    },
  },
];
