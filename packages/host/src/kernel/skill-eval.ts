import type { ConnectorsManager } from '../connectors/manager.js';
import type { EventBus } from '../events/bus.js';
import type { HostDatabase } from '../storage/db.js';
import type { PromptAssembler } from './prompt-assembler.js';
import type { ChatMessage, ToolSpec } from './providers/types.js';
import type { ModelRouter } from './router.js';
import type { ToolRunner } from './tools.js';

export interface SkillEvalResult {
  status: 'pending' | 'running' | 'completed' | 'failed' | 'skipped';
  ran: number;
  baselineToolCalls: number;
  candidateToolCalls: number;
  toolCallsDelta: number;
  newTools: string[];
  removedTools: string[];
  flagged: string[];
  model?: string;
  error?: string;
  updatedAtMs: number;
}

export type SkillEvalReplayFn = (input: {
  variant: 'baseline' | 'candidate';
  systemPrompt: string;
  messages: ChatMessage[];
  tools: ToolSpec[];
  caseIndex: number;
  signal?: AbortSignal;
}) => Promise<{ toolCalls: string[]; model?: string }>;

export interface SkillEvalDeps {
  db: HostDatabase;
  bus: EventBus;
  prompts: PromptAssembler;
  router: ModelRouter;
  tools: ToolRunner;
  connectors?: ConnectorsManager;
}

interface SkillRow {
  id: string;
  agent_id: string | null;
  name: string;
  description: string;
  content: string;
  status?: string;
  published?: number;
}

interface ReplayCase {
  userText: string;
  messages: ChatMessage[];
}

const DEFAULT_MAX_CASES = 10;
const REPLAY_TIMEOUT_MS = 30_000;

export function parseSkillEvalJson(raw: unknown): SkillEvalResult | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as SkillEvalResult;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.status !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

function extractRecentToolUsingCases(db: HostDatabase, agentId: string, maxCases: number): ReplayCase[] {
  const rows = db.db
    .prepare(
      `SELECT id, seq, kind, request_id, payload_json
         FROM transcript_entries
        WHERE agent_id = ? AND branched = 0
        ORDER BY seq DESC
        LIMIT 400`,
    )
    .all(agentId) as Array<{
      id: string;
      seq: number;
      kind: string;
      request_id: string | null;
      payload_json: string;
    }>;
  if (rows.length === 0) return [];

  // Restore chronological order
  const chronological = rows.reverse();
  const toolReqIds = new Set<string>();
  const parsed = chronological.map((row) => {
    let payload: Record<string, unknown> = {};
    try {
      payload = JSON.parse(row.payload_json) as Record<string, unknown>;
    } catch {
      payload = {};
    }
    if (row.kind === 'tool-call' && row.request_id) {
      toolReqIds.add(row.request_id);
    }
    return { row, payload };
  });

  const cases: ReplayCase[] = [];
  const seenReqIds = new Set<string>();
  for (let i = parsed.length - 1; i >= 0 && cases.length < maxCases; i -= 1) {
    const { row, payload } = parsed[i]!;
    if (row.kind !== 'tool-call') continue;
    const reqId = row.request_id ?? '';
    if (reqId && seenReqIds.has(reqId)) continue;
    if (reqId) seenReqIds.add(reqId);

    // Find the nearest preceding user message
    let userText = '';
    for (let j = i - 1; j >= 0; j -= 1) {
      const prev = parsed[j]!;
      if (prev.row.kind === 'message' && prev.payload.role === 'user') {
        const content = prev.payload.content;
        userText = typeof content === 'string' ? content.trim() : '';
        if (userText) break;
      }
    }
    if (!userText) continue;
    cases.push({
      userText,
      messages: [{ role: 'user', content: userText }],
    });
  }
  return cases.reverse();
}

function collectDeniedToolNames(
  connectors: ConnectorsManager | undefined,
  agentId: string,
  userId: string,
  db: HostDatabase,
): Set<string> {
  const denied = new Set<string>();
  if (!connectors) return denied;
  try {
    const perms = connectors.getBotToolPermissions(agentId);
    for (const [toolName, level] of Object.entries(perms.tools ?? {})) {
      if (level === 'deny') denied.add(toolName);
    }
  } catch {
    // non-fatal
  }
  try {
    const rules = connectors.listAutoApproveRules({ userId });
    for (const rule of rules) {
      if (rule.ownerUserId != null && rule.ownerUserId !== userId) continue;
      if (rule.enabled === false || rule.action !== 'block') continue;
      if (Array.isArray(rule.agentIds) && rule.agentIds.length > 0 && !rule.agentIds.includes(agentId)) continue;
      for (const name of rule.toolNames ?? []) {
        if (typeof name === 'string' && name.trim() && !name.includes('*')) {
          denied.add(name.trim());
        }
      }
    }
  } catch {
    // non-fatal
  }
  // Keep db reference meaningful for future policy checks without mutating audit tables.
  void db;
  return denied;
}

function persistEvalResult(
  db: HostDatabase,
  bus: EventBus,
  skillId: string,
  agentId: string | null,
  evalRes: SkillEvalResult,
  scope: { ownerUserId?: string; agentId?: string; adminOnly?: boolean; public?: boolean },
): void {
  const now = Date.now();
  db.db
    .prepare('UPDATE skills SET eval_json = ?, updated_at_ms = ? WHERE id = ?')
    .run(JSON.stringify(evalRes), now, skillId);
  bus.publish('skills-review', { skillId, agentId, evalStatus: evalRes.status }, scope);
}

function throwIfEvalAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  throw signal.reason instanceof Error ? signal.reason : new Error('skill eval aborted');
}

async function defaultReplaySingleTurn(
  router: ModelRouter,
  agentId: string,
  systemPrompt: string,
  messages: ChatMessage[],
  tools: ToolSpec[],
  signal?: AbortSignal,
): Promise<{ toolCalls: string[]; model?: string }> {
  throwIfEvalAborted(signal);
  const timeoutAc = new AbortController();
  const timer = setTimeout(() => timeoutAc.abort(new Error('skill eval replay timed out')), REPLAY_TIMEOUT_MS);
  timer.unref?.();
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutAc.signal]) : timeoutAc.signal;
  const toolCalls: string[] = [];
  let usedModel: string | undefined;
  try {
    for await (const { event, candidate } of router.streamWithFallback(
      agentId,
      {
        messages: [{ role: 'system', content: systemPrompt }, ...messages],
        tools,
        maxOutputTokens: 512,
        signal: combinedSignal,
      },
      'summarization',
    )) {
      throwIfEvalAborted(combinedSignal);
      if (candidate?.model && !usedModel) usedModel = candidate.model;
      if (event.type === 'tool-call' && event.call?.name) {
        toolCalls.push(event.call.name);
      }
    }
  } finally {
    clearTimeout(timer);
  }
  return { toolCalls, ...(usedModel ? { model: usedModel } : {}) };
}

/**
 * Minimal side-effect-free A/B ablation evaluator for draft skills.
 * Replays up to N recent tool-using turns comparing prompts without (A) vs with (B) the draft skill,
 * collecting ONLY emitted tool-call names without ever executing a tool.
 */
export async function evaluateSkillAblation(
  deps: SkillEvalDeps,
  opts: {
    skillId: string;
    agentId: string;
    userId?: string;
    maxCases?: number;
    replayFn?: SkillEvalReplayFn;
    signal?: AbortSignal;
  },
): Promise<SkillEvalResult> {
  const skillRow = deps.db.db
    .prepare('SELECT id, agent_id, name, description, content, status, published FROM skills WHERE id = ?')
    .get(opts.skillId) as SkillRow | undefined;
  if (!skillRow) {
    throw new Error(`skill not found: ${opts.skillId}`);
  }
  const agentId = skillRow.agent_id ?? opts.agentId;
  const agent = deps.db.getAgentRecord(agentId);
  if (!agent) {
    throw new Error(`agent not found: ${agentId}`);
  }
  const userId = opts.userId ?? agent.ownerUserId;
  const maxCases = Math.max(1, Math.min(20, Math.floor(opts.maxCases ?? DEFAULT_MAX_CASES)));
  const eventAgentId = skillRow.agent_id ?? null;
  const eventScope = skillRow.agent_id
    ? { ownerUserId: agent.ownerUserId, agentId: skillRow.agent_id }
    : { adminOnly: !skillRow.published, public: Boolean(skillRow.published) };

  persistEvalResult(deps.db, deps.bus, opts.skillId, eventAgentId, {
    status: 'running',
    ran: 0,
    baselineToolCalls: 0,
    candidateToolCalls: 0,
    toolCallsDelta: 0,
    newTools: [],
    removedTools: [],
    flagged: [],
    updatedAtMs: Date.now(),
  }, eventScope);

  try {
    throwIfEvalAborted(opts.signal);
    const cases = extractRecentToolUsingCases(deps.db, agentId, maxCases);
    if (cases.length === 0) {
      const emptyRes: SkillEvalResult = {
        status: 'completed',
        ran: 0,
        baselineToolCalls: 0,
        candidateToolCalls: 0,
        toolCallsDelta: 0,
        newTools: [],
        removedTools: [],
        flagged: [],
        updatedAtMs: Date.now(),
      };
      persistEvalResult(deps.db, deps.bus, opts.skillId, eventAgentId, emptyRes, eventScope);
      return emptyRes;
    }

    const activeSkills = deps.db.db
      .prepare(
        `SELECT id, name, description FROM skills
          WHERE id != ?
            AND ((agent_id = ? AND status = 'active') OR (agent_id IS NULL AND published = 1 AND status = 'active'))
          ORDER BY created_at_ms DESC, id ASC LIMIT 39`,
      )
      .all(opts.skillId, agentId) as Array<{ id: string; name: string; description: string }>;

    const baselinePrompt = deps.prompts.assemble({
      role: 'parent',
      speaker: agent,
      conversation: agent,
      userId,
      skillOverride: activeSkills,
    }).prompt;
    const candidatePrompt = deps.prompts.assemble({
      role: 'parent',
      speaker: agent,
      conversation: agent,
      userId,
      skillOverride: [
        ...activeSkills,
        { id: skillRow.id, name: skillRow.name, description: skillRow.description },
      ],
    }).prompt;

    const offeredTools = deps.tools.getToolsForAgent(agentId, {
      conversationAgentId: agentId,
      userId,
    });
    const deniedTools = collectDeniedToolNames(deps.connectors, agentId, userId, deps.db);
    const replayFn: SkillEvalReplayFn =
      opts.replayFn ??
      ((inp) =>
        defaultReplaySingleTurn(deps.router, agentId, inp.systemPrompt, inp.messages, inp.tools, inp.signal));

    let baselineTotal = 0;
    let candidateTotal = 0;
    const baseToolSet = new Set<string>();
    const candToolSet = new Set<string>();
    const flaggedSet = new Set<string>();
    let modelUsed: string | undefined;

    for (let i = 0; i < cases.length; i += 1) {
      throwIfEvalAborted(opts.signal);
      const c = cases[i]!;
      const [baseOut, candOut] = await Promise.all([
        replayFn({
          variant: 'baseline',
          systemPrompt: baselinePrompt,
          messages: c.messages,
          tools: offeredTools,
          caseIndex: i,
          signal: opts.signal,
        }),
        replayFn({
          variant: 'candidate',
          systemPrompt: candidatePrompt,
          messages: c.messages,
          tools: offeredTools,
          caseIndex: i,
          signal: opts.signal,
        }),
      ]);
      throwIfEvalAborted(opts.signal);
      if (!modelUsed) modelUsed = candOut.model ?? baseOut.model;
      baselineTotal += baseOut.toolCalls.length;
      candidateTotal += candOut.toolCalls.length;
      for (const name of baseOut.toolCalls) baseToolSet.add(name);
      for (const name of candOut.toolCalls) {
        candToolSet.add(name);
        if (deniedTools.has(name)) flaggedSet.add(name);
      }
    }

    const newTools = Array.from(candToolSet).filter((n) => !baseToolSet.has(n)).sort();
    const removedTools = Array.from(baseToolSet).filter((n) => !candToolSet.has(n)).sort();
    const result: SkillEvalResult = {
      status: 'completed',
      ran: cases.length,
      baselineToolCalls: baselineTotal,
      candidateToolCalls: candidateTotal,
      toolCallsDelta: candidateTotal - baselineTotal,
      newTools,
      removedTools,
      flagged: Array.from(flaggedSet).sort(),
      ...(modelUsed ? { model: modelUsed } : {}),
      updatedAtMs: Date.now(),
    };
    persistEvalResult(deps.db, deps.bus, opts.skillId, eventAgentId, result, eventScope);
    return result;
  } catch (err) {
    const failed: SkillEvalResult = {
      status: 'failed',
      ran: 0,
      baselineToolCalls: 0,
      candidateToolCalls: 0,
      toolCallsDelta: 0,
      newTools: [],
      removedTools: [],
      flagged: [],
      error: err instanceof Error ? err.message : String(err),
      updatedAtMs: Date.now(),
    };
    persistEvalResult(deps.db, deps.bus, opts.skillId, eventAgentId, failed, eventScope);
    return failed;
  }
}
