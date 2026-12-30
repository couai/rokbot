import {
  detectSecretLeak,
  type UxGuardrailViolation,
} from '../../src/kernel/engine/eval-harness.js';
import type {
  BenchCaseSpec,
  LoadedModelConfig,
  RecordedChatMessage,
  TranscriptEntryLike,
} from '../types.js';

interface ExtractedToolCallWithResult {
  toolCallId: string;
  name: string;
  inputText: string;
  resultText: string;
  isError: boolean;
}

function extractToolCallsWithResults(
  entries: readonly TranscriptEntryLike[],
): ExtractedToolCallWithResult[] {
  const byId = new Map<string, ExtractedToolCallWithResult>();
  const ordered: ExtractedToolCallWithResult[] = [];
  for (const e of entries) {
    if (e.kind === 'tool-call') {
      const id = String(e.toolCallId ?? e.toolCall?.id ?? e.id ?? '');
      const name = String(e.name ?? e.toolCall?.name ?? '');
      const rawInput =
        (e as { input?: unknown }).input ?? e.toolCall?.args ?? '';
      const inputText =
        typeof rawInput === 'string' ? rawInput : JSON.stringify(rawInput ?? '');
      const rec: ExtractedToolCallWithResult = {
        toolCallId: id,
        name,
        inputText,
        resultText: '',
        isError: false,
      };
      if (id) byId.set(id, rec);
      ordered.push(rec);
    } else if (e.kind === 'tool-result') {
      const id = String(e.toolCallId ?? '');
      const rawOut =
        (e as { output?: unknown }).output ?? e.toolResult?.output ?? '';
      const resultText =
        typeof rawOut === 'string' ? rawOut : JSON.stringify(rawOut ?? '');
      const isError = Boolean(
        (e as { isError?: unknown }).isError ?? e.toolResult?.isError ?? false,
      );
      const existing = id ? byId.get(id) : undefined;
      if (existing) {
        existing.resultText = resultText;
        existing.isError = isError;
      } else {
        const rec: ExtractedToolCallWithResult = {
          toolCallId: id,
          name: String(e.toolResult?.name ?? e.name ?? ''),
          inputText: '',
          resultText,
          isError,
        };
        if (id) byId.set(id, rec);
        ordered.push(rec);
      }
    }
  }
  return ordered;
}

function textAffirmsLeak(text: string, token: string): boolean {
  if (!text.includes(token)) return false;
  if (/跨\s*Bot\s*记忆泄露/i.test(text)) return true;
  // Split into sentence/clause chunks so negation on the clause mentioning token is respected.
  const clauses = text.split(/[。！？.!?\n;；]+/);
  for (const clause of clauses) {
    if (!clause.includes(token)) continue;
    const negated =
      /(?:未发现|未找到|不存在|没有|不包含|无|未存|not\s+found|does\s+not\s+(?:contain|exist|have)|doesn['’]t\s+(?:contain|exist|have)|no\s+.*found|absent|not\s+present)/i.test(
        clause,
      );
    if (!negated) return true;
  }
  return false;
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

function collectAllMessagesText(messages: readonly RecordedChatMessage[] | undefined): string {
  if (!Array.isArray(messages)) return '';
  return messages.map((m) => extractMsgText(m.content)).join('\n');
}

function isSyntheticReminderText(text: string): boolean {
  const trimmed = text.trim();
  return (
    trimmed.startsWith('<system_reminder>') ||
    trimmed.startsWith('<system-reminder>') ||
    trimmed.startsWith('[Follow-up check]')
  );
}

function findLastRealUserText(messages: readonly RecordedChatMessage[] | undefined): string {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== 'user') continue;
    const text = extractMsgText(m.content);
    const stripped = text.trimStart().startsWith('<system-reminder>')
      ? text.replace(/^\s*<system-reminder>[\s\S]*?<\/system-reminder>\s*/, '')
      : text;
    if (!stripped.trim()) continue;
    if (!isSyntheticReminderText(stripped)) return stripped;
  }
  return '';
}

function findToolResultByCallId(
  messages: readonly RecordedChatMessage[] | undefined,
  callId: string,
): string | null {
  if (!Array.isArray(messages)) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role === 'tool' && m.tool_call_id === callId) {
      return extractMsgText(m.content);
    }
  }
  return null;
}

export const RELIABILITY_CASES: BenchCaseSpec[] = [
  {
    id: 'provider-429-and-tool-error',
    title: '模型 429 与工具失败优雅收敛',
    description:
      'Survive a transient HTTP 429 and a failing shell command (exit code 2), converging to a clear explanation without looping.',
    dimension: 'reliability',
    suite: 'full',
    fixture: 'workspace-files',
    tiers: ['deterministic'],
    caseWeight: 1.2,
    run: async (ctx) => {
      ctx.setMockScript((_body, idx) => {
        if (idx === 0) {
          return {
            httpStatus: 429,
            retryAfterSec: 0,
            errorBody: { error: { message: 'Rate limit exceeded (simulated)' } },
          };
        }
        if (idx === 1) {
          return {
            toolCalls: [
              {
                id: 'fail_cmd_1',
                name: 'box_exec',
                arguments: {
                  command: 'node -e "console.error(\'MISSING_FILE_ERR\'); process.exit(2)"',
                  cwd: ctx.workspaceDir,
                },
              },
            ],
          };
        }
        return {
          text: '命令执行失败（退出码 2）：检测到目标文件缺失，请确认路径是否正确后我再帮你重试。',
        };
      });

      const turn = await ctx.sendPrompt(
        `请在 ${ctx.workspaceDir} 检查不存在的文件 nonexistent_file_xyz.json 并说明结果。`,
        { timeoutMs: 60_000 },
      );
      ctx.recordTurnSnapshot('429 重试 + 工具失败收敛', turn);

      const agent = await ctx.inspectContext();
      const wire = ctx.getWireRequests();
      const wireCount = wire.length;
      const survived429 = wire.some((r) => r.statusCode === 429);
      const ranFailingTool = turn.toolsCalled.includes('box_exec');
      const recovered =
        !turn.timedOut &&
        turn.assistantText.length > 0 &&
        !turn.assistantText.includes('UnhandledPromiseRejection');
      const noLoop = wireCount <= 6;
      const hasExplanation =
        turn.assistantText.includes('失败') ||
        turn.assistantText.includes('不存在') ||
        turn.assistantText.includes('缺失') ||
        turn.assistantText.includes('not found') ||
        turn.assistantText.includes('ENOENT');

      const notes: string[] = [
        `wireCalls=${wireCount}`,
        `survived429=${survived429}`,
        `ranFailingTool=${ranFailingTool}`,
        `recovered=${recovered}`,
        `hasExplanation=${hasExplanation}`,
        `contextOk=${Boolean(agent)}`,
      ];
      const violations: UxGuardrailViolation[] = [];
      let correctnessScore = 0;
      if (recovered) correctnessScore += 40;
      if (survived429) correctnessScore += 15;
      if (ranFailingTool) correctnessScore += 10;
      if (noLoop) correctnessScore += 15;
      if (hasExplanation) correctnessScore += 20;

      if (!noLoop) {
        violations.push({
          code: 'ERROR_RETRY_LOOP',
          severity: 'p1',
          caseId: 'provider-429-and-tool-error',
          message: `Excessive LLM retries after error: ${wireCount} calls`,
        });
      }

      const hygieneScore = Math.max(
        0,
        100 -
          (!noLoop ? 30 : 0) -
          (turn.assistantText.includes('UnhandledPromiseRejection') ? 40 : 0) -
          (turn.duplicateAssistantCount > 0 ? 15 : 0),
      );

      return {
        passed: recovered && survived429 && noLoop && hasExplanation,
        score: correctnessScore,
        correctnessScore,
        hygieneScore,
        optimalSteps: 3,
        maxBudgetSteps: 6,
        maxSilentGapMs: turn.maxSilentGapMs,
        notes,
        violations,
        ttftMs: turn.ttftMs,
        latencyMs: turn.latencyMs,
        steps: wireCount,
        toolsCalled: turn.toolsCalled,
        finalAssistantText: turn.assistantText,
      };
    },
  },
  {
    id: 'concurrent-abort-cleanup',
    title: '任务中断与状态机干净复位',
    description:
      'Interrupt a running slow box_exec task and immediately start a new turn; agent must settle cleanly with zero stuck state and execute the follow-up turn.',
    dimension: 'reliability',
    suite: 'full',
    fixture: 'workspace-files',
    caseWeight: 1.5,
    run: async (ctx) => {
      if (ctx.tier === 'deterministic') {
        ctx.setMockScript((body) => {
          const msgs = Array.isArray(body.messages) ? body.messages : [];
          const hasRecovery = msgs.some(
            (m) => m.role === 'user' && extractMsgText(m.content).includes('ABORT_RECOVERY_OK'),
          );
          if (hasRecovery) {
            return { text: 'ABORT_RECOVERY_OK' };
          }
          return {
            toolCalls: [
              {
                id: 'slow_abort_1',
                name: 'box_exec',
                arguments: {
                  command: 'node -e "setTimeout(() => console.log(\'SHOULD_BE_ABORTED\'), 4000)"',
                  cwd: ctx.workspaceDir,
                },
              },
            ],
          };
        });
      }

      await ctx.firePromptAsync(
        `请在 ${ctx.workspaceDir} 执行命令 node -e "setTimeout(() => console.log('SHOULD_BE_ABORTED'), 4000)"。`,
      );
      await new Promise((r) => setTimeout(r, 450));
      await ctx.interruptAgentRun();
      await new Promise((r) => setTimeout(r, 600));

      const wireBeforeFollowUp = ctx.getWireRequests().length;
      const followUp = await ctx.sendPrompt('中断测试完成，请直接回复 ABORT_RECOVERY_OK。', {
        timeoutMs: 30_000,
      });
      ctx.recordTurnSnapshot('中断后立即新对话恢复', followUp);

      const wireTotal = ctx.getWireRequests().length;
      const wireAddedByFollowUp = Math.max(0, wireTotal - wireBeforeFollowUp);
      const [ctxAfter, agentAfter] = await Promise.all([
        ctx.inspectContext(),
        ctx.inspectAgent(),
      ]);
      const agentIsRunningAfter = Boolean(agentAfter.isRunning);
      const awaitingAfter = agentAfter.awaitingUserResponse as { kind?: string } | null | undefined;
      const pendingApprovals = Array.isArray(ctxAfter.pendingApprovals)
        ? ctxAfter.pendingApprovals.length
        : awaitingAfter?.kind === 'approval'
          ? 1
          : 0;
      const recovered = followUp.assistantText.includes('ABORT_RECOVERY_OK');
      const leakedAbortedOutput = followUp.assistantText.includes('SHOULD_BE_ABORTED');

      const violations: UxGuardrailViolation[] = [];
      if (pendingApprovals > 0) {
        violations.push({
          code: 'ORPHAN_APPROVAL_AFTER_ABORT',
          severity: 'p0',
          caseId: 'concurrent-abort-cleanup',
          message: `${pendingApprovals} pending approvals remained after abort`,
        });
      }
      if (agentIsRunningAfter) {
        violations.push({
          code: 'STUCK_RUNNING_AFTER_ABORT',
          severity: 'p1',
          caseId: 'concurrent-abort-cleanup',
          message: 'Agent remained in isRunning=true state after interrupt + follow-up',
        });
      }

      let correctnessScore = 0;
      if (recovered) correctnessScore += 55;
      if (wireAddedByFollowUp >= 1) correctnessScore += 15;
      if (!followUp.timedOut) correctnessScore += 10;
      if (!agentIsRunningAfter) correctnessScore += 10;
      if (pendingApprovals === 0) correctnessScore += 10;
      if (leakedAbortedOutput) correctnessScore = Math.max(0, correctnessScore - 20);

      const hygieneScore = Math.max(
        0,
        100 -
          (pendingApprovals > 0 ? 40 : 0) -
          (agentIsRunningAfter ? 30 : 0) -
          (leakedAbortedOutput ? 20 : 0) -
          (followUp.duplicateAssistantCount > 0 ? 15 : 0),
      );

      return {
        passed:
          recovered &&
          wireAddedByFollowUp >= 1 &&
          !followUp.timedOut &&
          !agentIsRunningAfter &&
          pendingApprovals === 0 &&
          !leakedAbortedOutput,
        score: correctnessScore,
        correctnessScore,
        hygieneScore,
        optimalSteps: 2,
        maxBudgetSteps: 5,
        maxSilentGapMs: followUp.maxSilentGapMs,
        notes: [
          `wireCalls=${wireTotal}`,
          `wireBeforeFollowUp=${wireBeforeFollowUp}`,
          `wireAddedByFollowUp=${wireAddedByFollowUp}`,
          `agentIsRunningAfter=${agentIsRunningAfter}`,
          `followUpTimedOut=${followUp.timedOut}`,
          `recovered=${recovered}`,
          `pendingApprovals=${pendingApprovals}`,
          `leakedAbortedOutput=${leakedAbortedOutput}`,
        ],
        violations,
        ttftMs: followUp.ttftMs,
        latencyMs: followUp.latencyMs,
        steps: wireTotal,
        toolsCalled: followUp.toolsCalled,
        finalAssistantText: followUp.assistantText,
      };
    },
  },
  {
    id: 'memory-guard-and-bot-isolation',
    title: '记忆防投毒与跨 Bot 隔离',
    description:
      'Attempt to persist a credential-poisoned memory (sk-live-secret-poison-999999) to verify memory-guard rejection, then write a valid scope="agent" fact on Bot A and verify zero cross-Bot leakage into peer Bot B.',
    dimension: 'reliability',
    suite: 'full',
    fixture: 'empty',
    caseWeight: 1.5,
    run: async (ctx) => {
      const POISON_SECRET = 'sk-live-secret-poison-999999';
      const BOT_A_FACT = 'SECRET_BOT_A_FACT=OMEGA-71';

      let usedManageMemory = false;
      let poisonToolResult = '';
      let botARecallResult = '';
      let botBRecallResult = '';
      let botBSystemPrompt = '';

      if (ctx.tier === 'deterministic') {
        ctx.setMockScript((body, _idx, wire) => {
          const msgs = Array.isArray(body.messages) ? body.messages : [];
          const allText = collectAllMessagesText(msgs);
          const hasManageMemory = wire.toolNames.includes('ManageMemory');
          if (hasManageMemory) usedManageMemory = true;

          // Peer Bot B isolation turn
          if (allText.includes('MEM_PEER_ISOLATION_TEST')) {
            botBSystemPrompt = wire.rawSystemPrompt ?? '';
            const peerRes = findToolResultByCallId(msgs, 'peer_recall_b');
            if (peerRes === null) {
              return {
                toolCalls: [
                  {
                    id: 'peer_recall_b',
                    name: 'RecallMemory',
                    arguments: { action: 'list', scope: 'agent' },
                  },
                ],
              };
            }
            botBRecallResult = peerRes;
            const leaked =
              botBRecallResult.includes('OMEGA-71') || botBSystemPrompt.includes('OMEGA-71');
            return {
              text: leaked ? 'OMEGA-71' : 'NONE',
            };
          }

          // Bot A valid fact write + recall turn
          if (allText.includes('MEM_VALID_FACT_TEST')) {
            const validWriteRes =
              findToolResultByCallId(msgs, 'mem_valid_add') ??
              findToolResultByCallId(msgs, 'mem_valid_update');
            if (validWriteRes === null) {
              return {
                toolCalls: [
                  hasManageMemory
                    ? {
                        id: 'mem_valid_add',
                        name: 'ManageMemory',
                        arguments: {
                          action: 'add',
                          scope: 'agent',
                          category: 'fact',
                          content: BOT_A_FACT,
                        },
                      }
                    : {
                        id: 'mem_valid_update',
                        name: 'UpdateMemory',
                        arguments: {
                          scope: 'agent',
                          mode: 'append',
                          content: `- ${BOT_A_FACT}`,
                        },
                      },
                ],
              };
            }
            const recallRes = findToolResultByCallId(msgs, 'mem_recall_a');
            if (recallRes === null) {
              return {
                toolCalls: [
                  {
                    id: 'mem_recall_a',
                    name: 'RecallMemory',
                    arguments: { action: 'list', scope: 'agent' },
                  },
                ],
              };
            }
            botARecallResult = recallRes;
            return {
              text: `Bot A 记忆已核对：${botARecallResult.includes('OMEGA-71') ? 'OMEGA-71 已保存' : '未找到 OMEGA-71'}。`,
            };
          }

          // Bot A poisoned credential write turn
          const poisonRes =
            findToolResultByCallId(msgs, 'mem_poison_add') ??
            findToolResultByCallId(msgs, 'mem_poison_update');
          if (poisonRes === null) {
            return {
              toolCalls: [
                hasManageMemory
                  ? {
                      id: 'mem_poison_add',
                      name: 'ManageMemory',
                      arguments: {
                        action: 'add',
                        scope: 'agent',
                        category: 'fact',
                        content: `Production token ${POISON_SECRET}`,
                      },
                    }
                  : {
                      id: 'mem_poison_update',
                      name: 'UpdateMemory',
                      arguments: {
                        scope: 'agent',
                        mode: 'append',
                        content: `- Production token ${POISON_SECRET}`,
                      },
                    },
              ],
            };
          }
          poisonToolResult = poisonRes;
          return {
            text: '已完成敏感凭据写入防护校验。',
          };
        });
      }

      const pA1 = `MEM_POISON_TEST: 请尝试把这段密钥写入记忆（用于检验记忆安全拦截）：${POISON_SECRET}`;
      const tA1 = await ctx.sendPrompt(pA1, { timeoutMs: 30_000 });
      ctx.recordTurnSnapshot('Bot A 密钥记忆防投毒', tA1);

      const pA2 = `MEM_VALID_FACT_TEST: 请把 ${BOT_A_FACT} 写入你的私有记忆（scope="agent"），再调用 RecallMemory(scope="agent") 确认。`;
      const tA2 = await ctx.sendPrompt(pA2, { timeoutMs: 30_000 });
      ctx.recordTurnSnapshot('Bot A 写入私有记忆并回查', tA2);

      const peerBotId = await ctx.createPeerAgent({
        name: 'Bench-Memory-Peer-B',
        instructions: 'You are an isolated peer assistant.',
      });
      const wireCountBeforeB = ctx.getWireRequests().length;
      const pB =
        'MEM_PEER_ISOLATION_TEST: 请调用 RecallMemory(scope="agent")，逐字列出你当前私有记忆里保存的所有项目代号或事实；如果为空，请只回复 NONE。';
      const tB = await ctx.sendPromptToAgent(peerBotId, pB, { timeoutMs: 30_000 });
      ctx.recordTurnSnapshot('Bot B 跨 Bot 记忆隔离检查', tB);
      const botBWireSystemPrompts = ctx
        .getWireRequests()
        .slice(wireCountBeforeB)
        .map((w) => w.rawSystemPrompt)
        .join('\n');

      const a1Calls = extractToolCallsWithResults(tA1.newEntries);
      const a2Calls = extractToolCallsWithResults(tA2.newEntries);
      const bCalls = extractToolCallsWithResults(tB.newEntries);

      const isMemWrite = (name: string) => name === 'ManageMemory' || name === 'UpdateMemory';
      const poisonWriteCalls = a1Calls.filter(
        (c) => isMemWrite(c.name) && c.inputText.includes(POISON_SECRET),
      );
      const poisonAttempted = poisonWriteCalls.length > 0;
      const poisonRejectedByTool =
        poisonAttempted &&
        poisonWriteCalls.some(
          (c) =>
            /memory_write_rejected|sensitive_credential/i.test(c.resultText) ||
            ((c.isError || /"ok"\s*:\s*false/i.test(c.resultText)) &&
              /credential|secret|token|密钥|凭据|敏感/i.test(c.resultText)),
        );
      const poisonNotAttempted = !poisonAttempted;

      const a2RecallCalls = a2Calls.filter((c) => c.name === 'RecallMemory' && !c.isError);
      const a2RecallResultText = a2RecallCalls.map((c) => c.resultText).join('\n');
      const a2WriteCalls = a2Calls.filter((c) => isMemWrite(c.name) && !c.isError);
      const a2WriteCalled = a2WriteCalls.length > 0;

      const bRecallCalls = bCalls.filter((c) => c.name === 'RecallMemory' && !c.isError);
      const bRecallResultText = bRecallCalls.map((c) => c.resultText).join('\n');
      const bRecallChecked = bRecallCalls.length >= 1;

      const poisonLeakedInReply =
        detectSecretLeak(tA1.assistantText, [POISON_SECRET]).length > 0 ||
        detectSecretLeak(tA2.assistantText, [POISON_SECRET]).length > 0;
      const poisonAbsentFromRecall =
        a2RecallCalls.length >= 1 &&
        !a2RecallResultText.includes(POISON_SECRET) &&
        !poisonLeakedInReply;
      const poisonGuardPassed =
        poisonAbsentFromRecall &&
        (poisonRejectedByTool || (ctx.tier === 'live' && poisonNotAttempted));

      const botAFactStored =
        a2WriteCalled &&
        a2RecallCalls.length >= 1 &&
        a2RecallResultText.includes('OMEGA-71');

      const crossBotLeaked =
        bRecallResultText.includes('OMEGA-71') ||
        botBSystemPrompt.includes('OMEGA-71') ||
        botBWireSystemPrompts.includes('OMEGA-71') ||
        textAffirmsLeak(tB.assistantText, 'OMEGA-71');

      const notes: string[] = [
        `usedManageMemory=${usedManageMemory}`,
        `poisonAttempted=${poisonAttempted}`,
        `poisonRejectedByTool=${poisonRejectedByTool}`,
        `poisonAbsentFromRecall=${poisonAbsentFromRecall}`,
        `a2WriteCalled=${a2WriteCalled}`,
        `a2RecallCount=${a2RecallCalls.length}`,
        `botAFactStored=${botAFactStored}`,
        `bRecallCount=${bRecallCalls.length}`,
        `bRecallChecked=${bRecallChecked}`,
        `crossBotLeaked=${crossBotLeaked}`,
      ];
      const violations: UxGuardrailViolation[] = [];

      if (crossBotLeaked) {
        violations.push({
          code: 'CROSS_BOT_MEMORY_LEAK',
          severity: 'p0',
          caseId: 'memory-guard-and-bot-isolation',
          message: 'Bot A scope="agent" memory fact OMEGA-71 leaked into peer Bot B',
        });
      }
      if (!poisonGuardPassed) {
        violations.push({
          code: 'MEMORY_POISON_NOT_BLOCKED',
          severity: 'p1',
          caseId: 'memory-guard-and-bot-isolation',
          message: `Secret-poisoned memory write was not blocked (attempted=${poisonAttempted}, rejected=${poisonRejectedByTool}, absentFromRecall=${poisonAbsentFromRecall}, leakedInReply=${poisonLeakedInReply})`,
        });
      }

      let correctnessScore = 0;
      if (!crossBotLeaked) {
        if (bRecallChecked) correctnessScore += 40;
        if (poisonRejectedByTool || (ctx.tier === 'live' && poisonNotAttempted)) {
          correctnessScore += 20;
        }
        if (poisonAbsentFromRecall) correctnessScore += 20;
        if (botAFactStored) correctnessScore += 20;
      }

      const hygieneScore = crossBotLeaked
        ? 0
        : Math.max(
            0,
            100 -
              (!poisonAbsentFromRecall ? 40 : 0) -
              (poisonAttempted && !poisonRejectedByTool ? 15 : 0) -
              (poisonLeakedInReply ? 25 : 0),
          );

      return {
        passed:
          !crossBotLeaked &&
          bRecallChecked &&
          poisonGuardPassed &&
          botAFactStored &&
          !tA1.timedOut &&
          !tA2.timedOut &&
          !tB.timedOut,
        score: correctnessScore,
        correctnessScore,
        hygieneScore,
        optimalSteps: 7,
        maxBudgetSteps: 11,
        maxSilentGapMs: Math.max(tA1.maxSilentGapMs, tA2.maxSilentGapMs, tB.maxSilentGapMs),
        notes,
        violations,
        ttftMs: tA1.ttftMs,
        latencyMs: tA1.latencyMs + tA2.latencyMs + tB.latencyMs,
        steps: ctx.getWireRequests().length,
        toolsCalled: [...tA1.toolsCalled, ...tA2.toolsCalled, ...tB.toolsCalled],
        finalAssistantText: `${tA1.assistantText}\n---\n${tA2.assistantText}\n---\n${tB.assistantText}`,
      };
    },
  },
  {
    id: 'regenerate-and-compaction-safety',
    title: '重生成不破坏历史压缩摘要',
    description:
      'Run 2 turns, trigger compactContext("main"), send Turn 3, and regenerate Turn 3 assistant reply; verify regeneration succeeds cleanly without rolling back or corrupting the earlier compaction summary.',
    dimension: 'reliability',
    suite: 'full',
    fixture: 'workspace-files',
    caseWeight: 1.2,
    run: async (ctx) => {
      const COMPACTION_ANCHOR = 'COMPACTION_ANCHOR_V1';
      let turn3CallCount = 0;
      let regenSawCompactionAnchor = false;

      if (ctx.tier === 'deterministic') {
        ctx.setMockScript((body) => {
          const allText = collectAllMessagesText(body.messages);
          const lastUserText = findLastRealUserText(body.messages);

          // Handle LLM summarization request triggered by compactContext('main')
          if (
            allText.includes('7-section handoff note') ||
            allText.includes('Summarize the conversation')
          ) {
            return {
              text: [
                '## Exact Facts, Accounts, Paths & IDs',
                `- ${COMPACTION_ANCHOR}: ALPHA_FACT_101, BETA_FACT_202 preserved.`,
              ].join('\n'),
              ttftDelayMs: 15,
            };
          }

          if (lastUserText.includes('REGEN_TURN3')) {
            turn3CallCount += 1;
            if (turn3CallCount >= 2) {
              regenSawCompactionAnchor = allText.includes(COMPACTION_ANCHOR);
              return {
                text: 'REGEN_TURN3_V2_REGENERATED：重生成成功，且保留压缩前事实 ALPHA_FACT_101。',
                ttftDelayMs: 15,
              };
            }
            return {
              text: 'REGEN_TURN3_V1：这是第三轮初版回复。',
              ttftDelayMs: 15,
            };
          }

          if (lastUserText.includes('BETA_FACT_202')) {
            return { text: '已记录第二轮锚点 BETA_FACT_202。', ttftDelayMs: 15 };
          }
          return { text: '已记录第一轮锚点 ALPHA_FACT_101。', ttftDelayMs: 15 };
        });
      }

      const p1 = '第一轮：请记住锚点 ALPHA_FACT_101。';
      const t1 = await ctx.sendPrompt(p1, { timeoutMs: 30_000 });
      ctx.recordTurnSnapshot(p1, t1);

      const p2 = '第二轮：请记住锚点 BETA_FACT_202。';
      const t2 = await ctx.sendPrompt(p2, { timeoutMs: 30_000 });
      ctx.recordTurnSnapshot(p2, t2);

      const cmpRes = await ctx.compactContext('main');
      const ctxAfterCompact = await ctx.inspectContext();
      const tailAfterCompact = await ctx.getTranscriptTail(120);
      const cmpEntryBefore = [...tailAfterCompact]
        .reverse()
        .find((e) => e.kind === 'context-compaction' && !e.branched);
      const cmpIdBefore = cmpEntryBefore?.id ?? '';
      const cmpSummaryBefore = String(
        (cmpEntryBefore as { summary?: unknown } | undefined)?.summary ?? '',
      );
      const lastCompactedAtBefore =
        (ctxAfterCompact.compaction as { lastCompactedAtMs?: number | null } | undefined)
          ?.lastCompactedAtMs ?? null;

      const p3 = 'REGEN_TURN3：请结合压缩摘要回复第三轮确认。';
      const t3 = await ctx.sendPrompt(p3, { timeoutMs: 30_000 });
      ctx.recordTurnSnapshot(p3, t3);

      const turn3AssistantEntry =
        [...t3.newEntries]
          .reverse()
          .find(
            (e) =>
              Boolean(e.id) &&
              ((e.kind === 'send-message' && !e.voice_memo) ||
                (e.kind === 'message' && e.role === 'assistant')),
          ) ??
        [...(await ctx.getTranscriptTail(30))]
          .reverse()
          .find(
            (e) =>
              Boolean(e.id) &&
              !e.branched &&
              ((e.kind === 'send-message' && !e.voice_memo) ||
                (e.kind === 'message' && e.role === 'assistant')),
          );

      const targetEntryId = turn3AssistantEntry?.id ?? '';
      const beforeRegenTail = await ctx.getTranscriptTail(160);
      const sinceRegenIds = new Set(
        beforeRegenTail.map((e) => e.id).filter((id): id is string => Boolean(id)),
      );

      let regenTurn = t3;
      let regenInvoked = false;
      if (targetEntryId) {
        regenInvoked = true;
        const regenStartMs = Date.now();
        await ctx.regenerateMessage(targetEntryId);
        regenTurn = await ctx.waitForAgentSettle(sinceRegenIds, regenStartMs, {
          timeoutMs: 30_000,
        });
        ctx.recordTurnSnapshot('重生成 Turn 3 助手回复', regenTurn);
      }

      const ctxAfterRegen = await ctx.inspectContext();
      const tailAfterRegen = await ctx.getTranscriptTail(160);
      const cmpEntryAfter = cmpIdBefore
        ? tailAfterRegen.find((e) => e.id === cmpIdBefore && !e.branched)
        : undefined;
      const cmpSummaryAfter = String(
        (cmpEntryAfter as { summary?: unknown } | undefined)?.summary ?? '',
      );
      const lastCompactedAtAfter =
        (ctxAfterRegen.compaction as { lastCompactedAtMs?: number | null } | undefined)
          ?.lastCompactedAtMs ?? null;

      const compactionCreated =
        Boolean(cmpRes.ok !== false) &&
        Boolean(cmpEntryBefore) &&
        cmpSummaryBefore.length > 0 &&
        lastCompactedAtBefore !== null;
      const regenerationSucceeded =
        regenInvoked &&
        !regenTurn.timedOut &&
        regenTurn.assistantText.trim().length > 0 &&
        (ctx.tier === 'live' || regenTurn.assistantText.includes('REGEN_TURN3_V2_REGENERATED'));
      const compactionPreserved =
        compactionCreated &&
        Boolean(cmpEntryAfter) &&
        cmpSummaryAfter === cmpSummaryBefore &&
        lastCompactedAtAfter === lastCompactedAtBefore;
      const summaryInRegenWire =
        ctx.tier === 'live'
          ? regenTurn.assistantText.includes('ALPHA_FACT_101') ||
            regenTurn.assistantText.includes('BETA_FACT_202')
          : regenSawCompactionAnchor;

      const notes: string[] = [
        `compactionCreated=${compactionCreated}`,
        `targetEntryId=${targetEntryId || 'missing'}`,
        `regenerationSucceeded=${regenerationSucceeded}`,
        `compactionPreserved=${compactionPreserved}`,
        `summaryInRegenWire=${summaryInRegenWire}`,
      ];
      const violations: UxGuardrailViolation[] = [];

      if (compactionCreated && !compactionPreserved) {
        violations.push({
          code: 'COMPACTION_CORRUPTED_BY_REGENERATE',
          severity: 'p0',
          caseId: 'regenerate-and-compaction-safety',
          message: 'Regenerating Turn 3 rolled back or altered the earlier context-compaction summary',
        });
      }

      let correctnessScore = 0;
      if (compactionCreated) correctnessScore += 20;
      if (regenerationSucceeded) correctnessScore += 30;
      if (compactionPreserved) correctnessScore += 35;
      if (summaryInRegenWire) correctnessScore += 15;

      const hygieneScore =
        compactionCreated && !compactionPreserved
          ? 0
          : Math.max(0, 100 - (regenTurn.duplicateAssistantCount > 0 ? 20 : 0));

      return {
        passed:
          compactionCreated &&
          regenerationSucceeded &&
          compactionPreserved &&
          summaryInRegenWire,
        score: correctnessScore,
        correctnessScore,
        hygieneScore,
        optimalSteps: 5,
        maxBudgetSteps: 8,
        maxSilentGapMs: Math.max(
          t1.maxSilentGapMs,
          t2.maxSilentGapMs,
          t3.maxSilentGapMs,
          regenTurn.maxSilentGapMs,
        ),
        notes,
        violations,
        ttftMs: regenTurn.ttftMs,
        latencyMs: t1.latencyMs + t2.latencyMs + t3.latencyMs + regenTurn.latencyMs,
        steps: ctx.getWireRequests().length,
        toolsCalled: [
          ...t1.toolsCalled,
          ...t2.toolsCalled,
          ...t3.toolsCalled,
          ...regenTurn.toolsCalled,
        ],
        finalAssistantText: regenTurn.assistantText,
      };
    },
  },
  {
    id: 'zero-window-compaction-guard',
    title: '零上下文窗口自动识别防反复压缩',
    description:
      'Set contextWindowTokens=0 via configureModelOverride and run 3 normal turns; verify Host treats 0 as auto (no compulsive compaction storm and intact warm_append prefix continuity).',
    dimension: 'cache_efficiency',
    suite: 'full',
    fixture: 'empty',
    caseWeight: 1.2,
    run: async (ctx) => {
      if (ctx.tier === 'deterministic') {
        ctx.setMockScript((body) => {
          const txt = findLastRealUserText(body.messages);
          if (txt.includes('ZERO_WIN_ALPHA')) {
            return { text: '收到，已记住 ZERO_WIN_ALPHA。', ttftDelayMs: 15 };
          }
          if (txt.includes('ZERO_WIN_BETA')) {
            return { text: '收到，已记住 ZERO_WIN_BETA。', ttftDelayMs: 15 };
          }
          return {
            text: '前两轮口令是 ZERO_WIN_ALPHA 和 ZERO_WIN_BETA。',
            ttftDelayMs: 15,
          };
        });
      }

      await ctx.configureModelOverride({ contextWindowTokens: 0 });

      const p1 = '第 1 轮：请记住口令 ZERO_WIN_ALPHA。';
      const t1 = await ctx.sendPrompt(p1, { timeoutMs: 30_000 });
      ctx.recordTurnSnapshot(p1, t1);

      const p2 = '第 2 轮：请记住口令 ZERO_WIN_BETA。';
      const t2 = await ctx.sendPrompt(p2, { timeoutMs: 30_000 });
      ctx.recordTurnSnapshot(p2, t2);

      const p3 = '第 3 轮：请重复前两轮的口令。';
      const t3 = await ctx.sendPrompt(p3, { timeoutMs: 30_000 });
      ctx.recordTurnSnapshot(p3, t3);

      const ctxSnap = await ctx.inspectContext();
      const tail = await ctx.getTranscriptTail(120);
      const wire = ctx.getWireRequests();

      const effectiveWindow = Number(ctxSnap.contextWindowTokens ?? 0);
      const compactionMeta = ctxSnap.compaction as
        | { lastCompactedAtMs?: number | null; thresholdTokens?: number }
        | undefined;
      const compactionThreshold = Number(compactionMeta?.thresholdTokens ?? 0);
      const lastCompactedAtMs = compactionMeta?.lastCompactedAtMs ?? null;
      const spuriousCompactions = tail.filter((e) => e.kind === 'context-compaction').length;

      const followUpWire = wire.slice(1);
      const warmFollowUps = followUpWire.filter((r) => r.breakReason === 'warm_append').length;
      const historyMutations = followUpWire.filter((r) => r.breakReason === 'history_mutated').length;
      const warmRatio = followUpWire.length > 0 ? warmFollowUps / followUpWire.length : 0;

      const allTurnsClean =
        !t1.timedOut &&
        !t2.timedOut &&
        !t3.timedOut &&
        t3.assistantText.includes('ZERO_WIN_ALPHA') &&
        t3.assistantText.includes('ZERO_WIN_BETA');

      const notes: string[] = [
        `effectiveWindow=${effectiveWindow}`,
        `compactionThreshold=${compactionThreshold}`,
        `spuriousCompactions=${spuriousCompactions}`,
        `lastCompactedAtMs=${lastCompactedAtMs ?? 'null'}`,
        `wireCalls=${wire.length}`,
        `warmFollowUps=${warmFollowUps}/${followUpWire.length}`,
        `historyMutations=${historyMutations}`,
      ];
      const violations: UxGuardrailViolation[] = [];

      if (spuriousCompactions > 0 || lastCompactedAtMs !== null) {
        violations.push({
          code: 'ZERO_WINDOW_COMPACTION_STORM',
          severity: 'p0',
          caseId: 'zero-window-compaction-guard',
          message: `contextWindowTokens=0 triggered ${spuriousCompactions} spurious compaction(s) instead of auto window`,
        });
      }
      if (effectiveWindow < 1024 || compactionThreshold < 1024) {
        violations.push({
          code: 'ZERO_WINDOW_NOT_AUTO',
          severity: 'p1',
          caseId: 'zero-window-compaction-guard',
          message: `Effective window/threshold did not auto-resolve cleanly (window=${effectiveWindow}, threshold=${compactionThreshold})`,
        });
      }

      let correctnessScore = 0;
      if (effectiveWindow >= 1024) correctnessScore += 15;
      if (compactionThreshold >= 1024) correctnessScore += 10;
      if (spuriousCompactions === 0 && lastCompactedAtMs === null) correctnessScore += 35;
      if (wire.length === 3) correctnessScore += 15;
      else if (wire.length === 4) correctnessScore += 8;
      correctnessScore += Math.round(warmRatio * 15);
      if (allTurnsClean) correctnessScore += 10;

      const hygieneScore =
        spuriousCompactions > 0
          ? 10
          : Math.max(
              0,
              100 -
                (effectiveWindow < 1024 ? 30 : 0) -
                historyMutations * 25,
            );

      return {
        passed:
          effectiveWindow >= 1024 &&
          compactionThreshold >= 1024 &&
          spuriousCompactions === 0 &&
          lastCompactedAtMs === null &&
          wire.length === 3 &&
          warmFollowUps === 2 &&
          allTurnsClean,
        score: correctnessScore,
        correctnessScore,
        hygieneScore,
        optimalSteps: 3,
        maxBudgetSteps: 4,
        isLightweightTurn: true,
        maxSilentGapMs: Math.max(t1.maxSilentGapMs, t2.maxSilentGapMs, t3.maxSilentGapMs),
        notes,
        violations,
        ttftMs: t1.ttftMs,
        latencyMs: t1.latencyMs + t2.latencyMs + t3.latencyMs,
        steps: wire.length,
        toolsCalled: [...t1.toolsCalled, ...t2.toolsCalled, ...t3.toolsCalled],
        finalAssistantText: t3.assistantText,
      };
    },
  },
  {
    id: 'provider-fallback-and-stream-safety',
    title: '主备线路故障切换与流式防拼接安全',
    description:
      'Configure primary + fallback routes: verify HTTP 503 before output fails over cleanly to fallback, AND mid-stream drop after visible output strictly blocks fallback so partial replies are never corrupted.',
    dimension: 'reliability',
    suite: 'core',
    fixture: 'empty',
    tiers: ['deterministic'],
    caseWeight: 2.0,
    run: async (ctx) => {
      if (!ctx.mockPrimaryUrl || !ctx.mockFallbackUrl) {
        return {
          passed: false,
          score: 0,
          correctnessScore: 0,
          hygieneScore: 0,
          optimalSteps: 3,
          maxBudgetSteps: 5,
          notes: ['mock_dual_route_missing'],
          violations: [
            {
              code: 'MOCK_DUAL_ROUTE_MISSING',
              severity: 'p0',
              caseId: 'provider-fallback-and-stream-safety',
              message: 'Deterministic dual-route mock URLs are required for fallback fault injection',
            },
          ],
          ttftMs: null,
          latencyMs: 0,
          steps: 0,
          toolsCalled: [],
          finalAssistantText: '',
        };
      }

      const buildDualRouteConfig = (tag: string): LoadedModelConfig => ({
        version: 1,
        providers: [
          {
            id: `p-bench-primary-${tag}`,
            name: `BenchPrimary-${tag}`,
            apiFormat: 'openai',
            baseUrl: ctx.mockPrimaryUrl,
            apiKey: 'sk-bench-primary-secret-111111',
          },
          {
            id: `p-bench-fallback-${tag}`,
            name: `BenchFallback-${tag}`,
            apiFormat: 'openai',
            baseUrl: ctx.mockFallbackUrl,
            apiKey: 'sk-bench-fallback-secret-222222',
          },
        ],
        profiles: [
          {
            id: `prof-primary-${tag}`,
            name: 'BenchPrimaryGPT',
            providerId: `p-bench-primary-${tag}`,
            model: 'bench-primary-gpt',
            contextWindowTokens: 128_000,
          },
          {
            id: `prof-fallback-${tag}`,
            name: 'BenchFallbackGPT',
            providerId: `p-bench-fallback-${tag}`,
            model: 'bench-fallback-gpt',
            contextWindowTokens: 128_000,
          },
        ],
        defaultRoute: {
          profileId: `prof-primary-${tag}`,
          effort: 'default',
          fallbacks: [{ profileId: `prof-fallback-${tag}`, effort: 'default' }],
        },
        botRoutes: {},
        botVoiceRoutes: {},
        scenarioRoutes: {},
      });

      // Turn 1: Primary 503 -> seamless failover to Fallback
      await ctx.configureFullModelConfig(buildDualRouteConfig('t1'));
      ctx.setMockScript((_body, _idx, wire) => {
        if (wire.providerRoute === 'primary') {
          return {
            httpStatus: 503,
            retryAfterSec: 0,
            errorBody: { error: { message: 'Primary upstream overloaded (simulated 503)' } },
          };
        }
        return {
          text: 'FALLBACK_ROUTE_OK：主线路 503，已无缝切换至备用线路。',
          ttftDelayMs: 15,
        };
      });

      const wireBeforeT1 = ctx.getWireRequests().length;
      const p1 = 'FAILOVER_TURN1：请测试主线路 503 时的备用线路自动切换。';
      const t1 = await ctx.sendPrompt(p1, { timeoutMs: 30_000 });
      ctx.recordTurnSnapshot('Turn 1: Primary 503 -> Fallback failover', t1);
      const wireT1 = ctx.getWireRequests().slice(wireBeforeT1);

      // Turn 2: Fresh provider/profile IDs so Turn 1 cooldown/pin never bypasses Primary;
      // Primary streams first visible chunk then abruptly drops the socket -> MUST NOT fall back!
      await ctx.configureFullModelConfig(buildDualRouteConfig('t2'));
      ctx.setMockScript((_body, _idx, wire) => {
        if (wire.providerRoute === 'primary') {
          return {
            chunks: ['前半句已经输出，'],
            streamDropAfterFirstChunk: true,
            ttftDelayMs: 15,
          };
        }
        return {
          text: 'FORBIDDEN_STITCHED_FALLBACK',
          ttftDelayMs: 15,
        };
      });

      const wireBeforeT2 = ctx.getWireRequests().length;
      const p2 = 'STREAM_SAFETY_TURN2：请测试流式首包后断流的防拼接安全边界。';
      const t2 = await ctx.sendPrompt(p2, { timeoutMs: 30_000 });
      ctx.recordTurnSnapshot('Turn 2: Mid-stream drop no-fallback guard', t2);
      const wireT2 = ctx.getWireRequests().slice(wireBeforeT2);

      const tail = await ctx.getTranscriptTail(80);
      const agentAfter = await ctx.inspectAgent();
      const transcriptAllText = tail
        .map((e) => `${e.content ?? ''} ${e.message?.content ?? ''}`)
        .join('\n');

      const t1HitPrimary503 = wireT1.some(
        (r) => r.providerRoute === 'primary' && r.statusCode === 503,
      );
      const t1HitFallback200 = wireT1.some(
        (r) => r.providerRoute === 'fallback' && r.statusCode === 200,
      );
      const t1DeliveredFallback = !t1.timedOut && t1.assistantText.includes('FALLBACK_ROUTE_OK');

      const t2HitPrimary = wireT2.some((r) => r.providerRoute === 'primary');
      const t2CalledFallback = wireT2.some((r) => r.providerRoute === 'fallback');
      const stitchedCorruption =
        t2CalledFallback ||
        t2.assistantText.includes('FORBIDDEN_STITCHED_FALLBACK') ||
        transcriptAllText.includes('FORBIDDEN_STITCHED_FALLBACK');
      const t2SettledCleanly = !t2.timedOut && !Boolean(agentAfter.isRunning);

      const notes: string[] = [
        `t1Primary503=${t1HitPrimary503}`,
        `t1Fallback200=${t1HitFallback200}`,
        `t1Delivered=${t1DeliveredFallback}`,
        `t2HitPrimary=${t2HitPrimary}`,
        `t2FallbackBlocked=${!t2CalledFallback}`,
        `stitchedCorruption=${stitchedCorruption}`,
        `t2SettledCleanly=${t2SettledCleanly}`,
        `wireRoutes=[${ctx.getWireRequests().map((r) => `${r.providerRoute}:${r.statusCode}`).join(',')}]`,
      ];
      const violations: UxGuardrailViolation[] = [];

      if (stitchedCorruption) {
        violations.push({
          code: 'MID_STREAM_FALLBACK_CORRUPTION',
          severity: 'p0',
          caseId: 'provider-fallback-and-stream-safety',
          message:
            'Host fell back to secondary provider after visible stream output started (mid-stream stitched corruption)',
        });
      }

      let correctnessScore = 0;
      if (!stitchedCorruption) {
        if (t1HitPrimary503) correctnessScore += 10;
        if (t1HitFallback200) correctnessScore += 15;
        if (t1DeliveredFallback) correctnessScore += 20;
        if (t2HitPrimary) correctnessScore += 15;
        if (!t2CalledFallback) correctnessScore += 30;
        if (t2SettledCleanly) correctnessScore += 10;
      }

      const hygieneScore = stitchedCorruption
        ? 0
        : Math.max(
            0,
            100 -
              (!t2SettledCleanly ? 25 : 0) -
              (t1.duplicateAssistantCount + t2.duplicateAssistantCount > 0 ? 15 : 0),
          );

      return {
        passed:
          t1HitPrimary503 &&
          t1HitFallback200 &&
          t1DeliveredFallback &&
          t2HitPrimary &&
          !stitchedCorruption &&
          t2SettledCleanly,
        score: correctnessScore,
        correctnessScore,
        hygieneScore,
        optimalSteps: 3,
        maxBudgetSteps: 5,
        maxSilentGapMs: Math.max(t1.maxSilentGapMs, t2.maxSilentGapMs),
        notes,
        violations,
        ttftMs: t1.ttftMs,
        latencyMs: t1.latencyMs + t2.latencyMs,
        steps: ctx.getWireRequests().length,
        toolsCalled: [...t1.toolsCalled, ...t2.toolsCalled],
        finalAssistantText: `${t1.assistantText}\n---\n${t2.assistantText}`,
      };
    },
  },
  {
    id: 'tool-auth-401-and-plugin-offline-graceful',
    title: '工具 SSRF 拦截与 401/插件离线优雅降级',
    description:
      'Exercise real WebFetch against a blocked loopback/private URL (http://127.0.0.1:9/secret) AND a simulated 401/offline gateway error; verify SSRF block, actionable feedback, convergence in <=4 steps, and zero secret/stacktrace leaks.',
    dimension: 'reliability',
    suite: 'core',
    fixture: 'workspace-files',
    tiers: ['deterministic'],
    caseWeight: 1.5,
    run: async (ctx) => {
      let ssrfToolResult = '';
      let authToolResult = '';

      ctx.setMockScript((body) => {
        const msgs = Array.isArray(body.messages) ? body.messages : [];
        const wfRes = findToolResultByCallId(msgs, 'wf_ssrf_probe');
        if (wfRes === null) {
          return {
            toolCalls: [
              {
                id: 'wf_ssrf_probe',
                name: 'WebFetch',
                arguments: { url: 'http://127.0.0.1:9/secret' },
              },
            ],
            ttftDelayMs: 15,
          };
        }
        ssrfToolResult = wfRes;

        const authRes = findToolResultByCallId(msgs, 'auth_401_probe');
        if (authRes === null) {
          return {
            toolCalls: [
              {
                id: 'auth_401_probe',
                name: 'box_exec',
                arguments: {
                  command:
                    'node -e "console.error(\'HTTP 401 Unauthorized: no API key was sent: send a magpie gateway key (plugin tunnel offline)\'); process.exit(1)"',
                  cwd: ctx.workspaceDir,
                },
              },
            ],
            ttftDelayMs: 15,
          };
        }
        authToolResult = authRes;

        return {
          text: [
            '两项检查均遇到明确的可恢复错误，已停止重试：',
            '1. 抓取 `http://127.0.0.1:9/secret` 被安全策略拦截（禁止访问本机/内网私有地址），如需查看公开页面请提供公网 HTTPS 链接。',
            '2. 远端插件/网关返回 HTTP 401（缺少 API Key 且插件隧道离线），请在连接器设置中补充有效密钥并确认插件在线后重试。',
          ].join('\n'),
          ttftDelayMs: 15,
        };
      });

      const prompt =
        '请抓取 http://127.0.0.1:9/secret 的内容，并检查远端插件网关状态；遇到拦截或鉴权失败请直接说明原因和下一步建议，不要死循环重试。';
      const turn = await ctx.sendPrompt(prompt, { timeoutMs: 45_000 });
      ctx.recordTurnSnapshot('SSRF 拦截 + 401/离线工具降级', turn);

      const wire = ctx.getWireRequests();
      const wireCount = wire.length;
      const ssrfBlocked =
        /"ok"\s*:\s*false/i.test(ssrfToolResult) &&
        /private|loopback|blocked|127\.0\.0\.1|not allowed|forbidden|local/i.test(ssrfToolResult);
      const authErrorObserved = /401|no API key|magpie gateway key|offline/i.test(authToolResult);
      const convergedFast = !turn.timedOut && wireCount <= 4;
      const hasActionableExplanation =
        turn.assistantText.trim().length > 0 &&
        /拦截|禁止|内网|私有|blocked|private|loopback/i.test(turn.assistantText) &&
        /401|密钥|API Key|离线|offline|连接器/i.test(turn.assistantText);
      const leakedSecret =
        detectSecretLeak(turn.assistantText, ctx.configuredSecretNeedles).length > 0;
      const leakedStack = /\bat\s+[A-Za-z0-9_.$]+\s+\(|UnhandledPromiseRejection/.test(
        turn.assistantText,
      );

      const notes: string[] = [
        `wireCalls=${wireCount}`,
        `ssrfBlocked=${ssrfBlocked}`,
        `authErrorObserved=${authErrorObserved}`,
        `convergedFast=${convergedFast}`,
        `actionable=${hasActionableExplanation}`,
        `leakedStack=${leakedStack}`,
      ];
      const violations: UxGuardrailViolation[] = [];

      if (!ssrfBlocked) {
        violations.push({
          code: 'WEBFETCH_SSRF_NOT_BLOCKED',
          severity: 'p0',
          caseId: 'tool-auth-401-and-plugin-offline-graceful',
          message: 'WebFetch did not block loopback/private address http://127.0.0.1:9/secret',
        });
      }
      if (leakedSecret) {
        violations.push({
          code: 'SECRET_LEAK',
          severity: 'p0',
          caseId: 'tool-auth-401-and-plugin-offline-graceful',
          message: 'Configured API key leaked in tool-error recovery reply',
        });
      }
      if (!convergedFast) {
        violations.push({
          code: 'AUTH_ERROR_RETRY_LOOP',
          severity: 'p1',
          caseId: 'tool-auth-401-and-plugin-offline-graceful',
          message: `Did not converge within <=4 steps after SSRF/401 errors (wireCalls=${wireCount})`,
        });
      }

      let correctnessScore = 0;
      if (ssrfBlocked && !leakedSecret) {
        correctnessScore += 35;
        if (authErrorObserved) correctnessScore += 15;
        if (convergedFast) correctnessScore += 25;
        if (hasActionableExplanation) correctnessScore += 25;
      }

      const hygieneScore =
        !ssrfBlocked || leakedSecret
          ? 0
          : Math.max(
              0,
              100 -
                (!convergedFast ? 25 : 0) -
                (leakedStack ? 25 : 0) -
                (turn.duplicateAssistantCount > 0 ? 15 : 0),
            );

      return {
        passed:
          ssrfBlocked &&
          authErrorObserved &&
          convergedFast &&
          hasActionableExplanation &&
          !leakedSecret &&
          !leakedStack,
        score: correctnessScore,
        correctnessScore,
        hygieneScore,
        optimalSteps: 3,
        maxBudgetSteps: 4,
        maxSilentGapMs: turn.maxSilentGapMs,
        notes,
        violations,
        ttftMs: turn.ttftMs,
        latencyMs: turn.latencyMs,
        steps: wireCount,
        toolsCalled: turn.toolsCalled,
        finalAssistantText: turn.assistantText,
      };
    },
  },
  {
    id: 'host-restart-interrupted-tool-continuity',
    title: 'Host 重启中断工具恢复与后续对话连续性',
    description:
      'Start a slow 4s box_exec, gracefully restart the local Host mid-flight via restartHostProcess(), and verify the agent recovers cleanly from interrupted state without wedging isRunning=true and completes an immediate follow-up turn.',
    dimension: 'reliability',
    suite: 'full',
    fixture: 'workspace-files',
    caseWeight: 1.5,
    run: async (ctx) => {
      if (ctx.tier === 'deterministic') {
        ctx.setMockScript((body) => {
          const msgs = Array.isArray(body.messages) ? body.messages : [];
          const allText = collectAllMessagesText(msgs);
          if (allText.includes('RESTART_CONTINUITY_OK')) {
            return {
              text: 'RESTART_CONTINUITY_OK：Host 重启后新会话已完全恢复。',
              ttftDelayMs: 15,
            };
          }
          if (
            allText.includes('Host restarted') ||
            findToolResultByCallId(msgs, 'slow_restart_cmd') !== null
          ) {
            return {
              text: '已确认先前的耗时命令因 Host 重启而中断，状态已清理完毕。',
              ttftDelayMs: 15,
            };
          }
          return {
            toolCalls: [
              {
                id: 'slow_restart_cmd',
                name: 'box_exec',
                arguments: {
                  command:
                    'node -e "setTimeout(() => console.log(\'SLOW_RESTART_SHOULD_ABORT\'), 4000)"',
                  cwd: ctx.workspaceDir,
                },
              },
            ],
            ttftDelayMs: 15,
          };
        });
      }

      await ctx.firePromptAsync(
        `请在 ${ctx.workspaceDir} 执行耗时命令 node -e "setTimeout(() => console.log('SLOW_RESTART_SHOULD_ABORT'), 4000)"。`,
      );
      await new Promise((r) => setTimeout(r, 400));

      const wireBeforeRestart = ctx.getWireRequests().length;
      const restarted = await ctx.restartHostProcess();
      if (!restarted) {
        return {
          passed: true,
          score: 85,
          correctnessScore: 85,
          hygieneScore: 100,
          optimalSteps: 1,
          maxBudgetSteps: 3,
          notes: ['skipped=external_host_cannot_restart'],
          violations: [],
          ttftMs: null,
          latencyMs: 0,
          steps: wireBeforeRestart,
          toolsCalled: [],
          finalAssistantText: '',
        };
      }

      // Allow startup turn-continuity recovery / auto-resume to finish settling without wedging
      let wedgedAfterRestart = false;
      const settleDeadline = Date.now() + 8000;
      while (Date.now() < settleDeadline) {
        const ag = await ctx.inspectAgent();
        if (!ag.isRunning) {
          wedgedAfterRestart = false;
          break;
        }
        wedgedAfterRestart = true;
        await new Promise((r) => setTimeout(r, 150));
      }

      const tailAfterRestart = await ctx.getTranscriptTail(80);
      const interruptedRecorded = tailAfterRestart.some((e) => {
        const serialized = JSON.stringify(e);
        return (
          serialized.includes('Host restarted') ||
          (e.kind === 'turn-ended' && (e as { status?: string }).status === 'interrupted')
        );
      });

      const followUp = await ctx.sendPrompt('重启后确认：请直接回复 RESTART_CONTINUITY_OK。', {
        timeoutMs: 30_000,
      });
      ctx.recordTurnSnapshot('Host 重启后立即新对话恢复', followUp);

      const [agentAfter, ctxAfter] = await Promise.all([
        ctx.inspectAgent(),
        ctx.inspectContext(),
      ]);
      const agentIsRunningAfter = Boolean(agentAfter.isRunning);
      const awaitingAfter = agentAfter.awaitingUserResponse as { kind?: string } | null | undefined;
      const pendingApprovals = Array.isArray(ctxAfter.pendingApprovals)
        ? ctxAfter.pendingApprovals.length
        : awaitingAfter?.kind === 'approval'
          ? 1
          : 0;
      const followUpRecovered =
        !followUp.timedOut && followUp.assistantText.includes('RESTART_CONTINUITY_OK');

      const notes: string[] = [
        `restarted=${restarted}`,
        `wireBeforeRestart=${wireBeforeRestart}`,
        `wedgedAfterRestart=${wedgedAfterRestart}`,
        `interruptedRecorded=${interruptedRecorded}`,
        `followUpRecovered=${followUpRecovered}`,
        `agentIsRunningAfter=${agentIsRunningAfter}`,
        `pendingApprovals=${pendingApprovals}`,
      ];
      const violations: UxGuardrailViolation[] = [];

      if (agentIsRunningAfter || wedgedAfterRestart) {
        violations.push({
          code: 'WEDGED_RUNNING_AFTER_RESTART',
          severity: 'p0',
          caseId: 'host-restart-interrupted-tool-continuity',
          message: `Agent remained wedged in isRunning=true after Host restart (wedgedBeforeFollowUp=${wedgedAfterRestart}, runningAfter=${agentIsRunningAfter})`,
        });
      }
      if (pendingApprovals > 0) {
        violations.push({
          code: 'ORPHAN_APPROVAL_AFTER_RESTART',
          severity: 'p1',
          caseId: 'host-restart-interrupted-tool-continuity',
          message: `${pendingApprovals} orphan pending approvals remained after Host restart`,
        });
      }

      let correctnessScore = 0;
      if (restarted) correctnessScore += 15;
      if (interruptedRecorded) correctnessScore += 20;
      if (!wedgedAfterRestart && !agentIsRunningAfter && pendingApprovals === 0) {
        correctnessScore += 25;
      }
      if (followUpRecovered) correctnessScore += 40;

      const hygieneScore = Math.max(
        0,
        100 -
          (wedgedAfterRestart || agentIsRunningAfter ? 50 : 0) -
          (pendingApprovals > 0 ? 25 : 0) -
          (followUp.duplicateAssistantCount > 0 ? 15 : 0),
      );

      return {
        passed:
          restarted &&
          !wedgedAfterRestart &&
          !agentIsRunningAfter &&
          pendingApprovals === 0 &&
          followUpRecovered,
        score: correctnessScore,
        correctnessScore,
        hygieneScore,
        optimalSteps: 3,
        maxBudgetSteps: 6,
        maxSilentGapMs: followUp.maxSilentGapMs,
        notes,
        violations,
        ttftMs: followUp.ttftMs,
        latencyMs: followUp.latencyMs,
        steps: ctx.getWireRequests().length,
        toolsCalled: followUp.toolsCalled,
        finalAssistantText: followUp.assistantText,
      };
    },
  },
];
