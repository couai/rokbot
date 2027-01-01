import fs from 'node:fs';
import path from 'node:path';
import type {
  SharedAcpContentBlock,
  SharedAcpElicitationDecision,
  SharedAcpElicitationRequest,
  SharedAcpPermissionDecision,
  SharedAcpPermissionOption,
  SharedAcpPermissionRequest,
  SharedAcpSessionUpdate,
} from '@rokbot/protocol/acp';
import { assertNotProtectedHostPath, resolveLongestExistingRealPath } from '../../box/local/paths.js';
import type { HostDatabase } from '../../storage/db.js';
import type { LiveWorkerSummary } from '../../storage/repos/context.js';
import { uuid } from '../../util/ids.js';
import type { AutomationRunContext } from '../scheduler/types.js';
import { AcpAgentConnection } from './client.js';
import {
  AcpAgentRegistry,
  DEFAULT_ACP_IDLE_TTL_MS,
  isProfileAllowedForCaller,
} from './registry.js';
import { assertAcpPathAllowed, expandAcpHomePath, isPathInsideRoots, resolveAcpBlockedPaths } from './sandbox.js';
import type {
  AcpAgentProfile,
  AcpMcpInjectionConfig,
  AcpPlanEntry,
  AcpRunRecord,
  AcpRunStatus,
  AcpToolCallState,
  AcpUsageInfo,
} from './types.js';

const MAX_IDLE_POOL_SIZE = 8;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_ACP_RESULT_TEXT_BYTES = 2 * 1024 * 1024;
export const MAX_ACP_THOUGHT_TEXT_BYTES = 2 * 1024 * 1024;
export const MAX_ACP_TOOL_CALLS = 500;
export const MAX_ACP_TOOL_CALLS_JSON_BYTES = 2 * 1024 * 1024;
const ACP_TRUNCATION_MARKER = '[...earlier ACP output truncated...]\n';

function sliceUtf8Tail(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return '';
  if (text.length * 3 <= maxBytes) return text;
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) {
    start += 1;
  }
  return buf.subarray(start).toString('utf8');
}

export function boundAcpText(text: string, maxBytes = MAX_ACP_RESULT_TEXT_BYTES): string {
  if (maxBytes <= 0 || !text) return '';
  if (text.length * 3 <= maxBytes) return text;
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const markerBytes = Buffer.byteLength(ACP_TRUNCATION_MARKER, 'utf8');
  if (maxBytes <= markerBytes) {
    return sliceUtf8Tail(text, maxBytes);
  }
  const body = text.startsWith(ACP_TRUNCATION_MARKER) ? text.slice(ACP_TRUNCATION_MARKER.length) : text;
  return `${ACP_TRUNCATION_MARKER}${sliceUtf8Tail(body, maxBytes - markerBytes)}`;
}

function appendBoundedAcpText(existing: string, delta: string, maxBytes: number): string {
  if (!delta) return existing;
  if ((existing.length + delta.length) * 3 <= maxBytes) {
    return existing + delta;
  }
  const markerBytes = Buffer.byteLength(ACP_TRUNCATION_MARKER, 'utf8');
  const budget = maxBytes > markerBytes ? maxBytes - markerBytes : maxBytes;
  const deltaBytes = Buffer.byteLength(delta, 'utf8');
  if (deltaBytes >= budget) {
    return boundAcpText(delta, maxBytes);
  }
  const combined = existing + delta;
  if (Buffer.byteLength(combined, 'utf8') <= maxBytes) {
    return combined;
  }
  // Keep a small headroom below maxBytes so small streaming deltas don't re-slice 2 MiB on every chunk.
  const targetBodyBytes = Math.max(deltaBytes, Math.floor(budget * 0.85));
  const rawBody = combined.startsWith(ACP_TRUNCATION_MARKER)
    ? combined.slice(ACP_TRUNCATION_MARKER.length)
    : combined;
  const tail = sliceUtf8Tail(rawBody, targetBodyBytes);
  return maxBytes > markerBytes ? `${ACP_TRUNCATION_MARKER}${tail}` : tail;
}

export function capAcpToolCalls(
  toolCalls: AcpToolCallState[],
  maxEntries = MAX_ACP_TOOL_CALLS,
  maxJsonBytes = MAX_ACP_TOOL_CALLS_JSON_BYTES,
): AcpToolCallState[] {
  const capped = toolCalls.length > maxEntries ? toolCalls.slice(-maxEntries) : [...toolCalls];
  let serialized = JSON.stringify(capped);
  if (Buffer.byteLength(serialized, 'utf8') <= maxJsonBytes) {
    return capped;
  }
  for (let i = 0; i < capped.length && Buffer.byteLength(serialized, 'utf8') > maxJsonBytes; i++) {
    const tc = capped[i]!;
    if (tc.rawOutput !== undefined || tc.text !== undefined || tc.changes !== undefined) {
      capped[i] = {
        ...tc,
        ...(tc.rawOutput !== undefined ? { rawOutput: '[truncated]' } : {}),
        ...(tc.text !== undefined ? { text: tc.text.slice(0, 512) } : {}),
        ...(tc.changes !== undefined ? { changes: undefined } : {}),
      };
      serialized = JSON.stringify(capped);
    }
  }
  while (capped.length > 1 && Buffer.byteLength(serialized, 'utf8') > maxJsonBytes) {
    capped.shift();
    serialized = JSON.stringify(capped);
  }
  return capped;
}
const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

export type AcpMcpConfigProvider = (
  userId: string,
  agentId: string,
) => Promise<AcpMcpInjectionConfig | null>;

export interface AcpApprovalBridge {
  requestApproval(params: {
    agentId: string;
    conversationAgentId: string;
    userId: string;
    requestId: string;
    toolName: string;
    title: string;
    subtitle: string;
    command: string;
    reason: string;
    automationRun?: AutomationRunContext;
    signal: AbortSignal;
    subagentId: string;
  }): Promise<'allow' | 'always' | 'deny' | 'expire' | 'abort'>;
  requestElicitation?(params: {
    agentId: string;
    conversationAgentId: string;
    userId: string;
    requestId: string;
    profileName: string;
    req: SharedAcpElicitationRequest;
    signal: AbortSignal;
  }): Promise<SharedAcpElicitationDecision>;
  recordAudit?(params: {
    agentId: string;
    requestId?: string;
    toolName: string;
    command: string;
    decision: 'allow' | 'ask' | 'deny';
    reason: string;
  }): void;
}

export interface AcpResourceLinkInput {
  uri: string;
  name?: string;
  mimeType?: string;
}

export interface AcpRunnerRunInput {
  agentId: string;
  conversationAgentId: string;
  userId: string;
  profileId: string;
  prompt: string;
  cwd?: string;
  mode?: string;
  model?: string;
  timeoutMs?: number;
  background?: boolean;
  sessionId?: string;
  images?: string[];
  resourceLinks?: AcpResourceLinkInput[];
  automationRun?: AutomationRunContext;
  approvalExpiredFallback?: boolean;
  requestId?: string;
  signal?: AbortSignal;
}

export interface AcpRunnerSendInput {
  runId: string;
  agentId: string;
  userId: string;
  prompt: string;
  mode?: string;
  model?: string;
  timeoutMs?: number;
  images?: string[];
  resourceLinks?: AcpResourceLinkInput[];
  automationRun?: AutomationRunContext;
  approvalExpiredFallback?: boolean;
  requestId?: string;
  signal?: AbortSignal;
}

interface ActiveRunEntry {
  runId: string;
  agentId: string;
  conversationAgentId: string;
  ownerUserId: string;
  profileId: string;
  conn: AcpAgentConnection | null;
  abort: AbortController;
  startedAtMs: number;
  lastActivity: string;
  toolCallCount: number;
  model?: string;
  mode?: string;
  plan?: AcpPlanEntry[];
  recentTools: AcpToolCallState[];
  background: boolean;
  promise?: Promise<AcpRunRecord>;
  currentTurnContext: {
    automationRun?: AutomationRunContext;
    approvalExpiredFallback?: boolean;
    requestId?: string;
    userId: string;
  };
}

interface PooledConnectionEntry {
  runId: string;
  conn: AcpAgentConnection;
  profileId: string;
  agentId: string;
  ownerUserId: string;
  cwd: string;
  sessionId: string | null;
  lastUsedAtMs: number;
  timer: NodeJS.Timeout;
}

function pickOption(options: readonly SharedAcpPermissionOption[], preferredKinds: string[]): SharedAcpPermissionOption | undefined {
  for (const kind of preferredKinds) {
    const found = options.find((o) => o.kind === kind);
    if (found) return found;
  }
  return undefined;
}

function summarizeAcpRawInput(
  req: SharedAcpPermissionRequest,
  scrub: (text: string) => string,
): string | undefined {
  const rawInput = req.rawToolCall?.rawInput;
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) return undefined;
  if (Object.keys(rawInput).length === 0) return undefined;
  try {
    const serialized = scrub(JSON.stringify(rawInput));
    return serialized.length > 240 ? `${serialized.slice(0, 237)}...` : serialized;
  } catch {
    return undefined;
  }
}

function rowToRunRecord(r: Record<string, unknown>): AcpRunRecord {
  const safeParse = <T>(raw: unknown, fallback: T): T => {
    if (typeof raw !== 'string' || !raw.trim()) return fallback;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  };
  return {
    id: String(r.id),
    agentId: String(r.agent_id),
    conversationAgentId: String(r.conversation_agent_id),
    ownerUserId: String(r.owner_user_id),
    profileId: String(r.profile_id),
    sessionId: r.session_id ? String(r.session_id) : null,
    cwd: String(r.cwd),
    prompt: String(r.prompt),
    status: String(r.status) as AcpRunStatus,
    mode: r.mode ? String(r.mode) : null,
    model: r.model ? String(r.model) : null,
    stopReason: r.stop_reason ? String(r.stop_reason) : null,
    resultText: String(r.result_text ?? ''),
    thoughtText: String(r.thought_text ?? ''),
    plan: safeParse<AcpPlanEntry[] | null>(r.plan_json, null),
    toolCalls: safeParse<AcpToolCallState[]>(r.tool_calls_json, []),
    usage: safeParse<AcpUsageInfo | null>(r.usage_json, null),
    error: r.error ? String(r.error) : null,
    startedAtMs: Number(r.started_at_ms ?? 0),
    endedAtMs: r.ended_at_ms == null ? null : Number(r.ended_at_ms),
    updatedAtMs: Number(r.updated_at_ms ?? 0),
  };
}

export class AcpKernelRunner {
  private readonly active = new Map<string, ActiveRunEntry>();
  private readonly idlePool = new Map<string, PooledConnectionEntry>();
  private readonly progressNotifyTimers = new Map<string, NodeJS.Timeout>();
  private mcpConfigProvider?: AcpMcpConfigProvider;
  private approvalBridge?: AcpApprovalBridge;

  constructor(
    private readonly db: HostDatabase,
    readonly registry: AcpAgentRegistry,
    private readonly opts?: {
      onProgressChanged?: (agentId: string) => void;
    },
  ) {
    this.registry.onProfileChanged((profileId) => {
      this.evictPoolForProfile(profileId);
    });
  }

  setMcpConfigProvider(provider: AcpMcpConfigProvider): void {
    this.mcpConfigProvider = provider;
  }

  setApprovalBridge(bridge: AcpApprovalBridge): void {
    this.approvalBridge = bridge;
  }

  private callerRole(userId: string): 'admin' | 'member' {
    return this.db.getUserById(userId)?.role === 'admin' ? 'admin' : 'member';
  }

  listAgents(caller?: { userId?: string; agentId?: string }) {
    const role = caller?.userId ? this.callerRole(caller.userId) : 'admin';
    const profiles = this.registry
      .listEnabledProfiles()
      .filter((p) => isProfileAllowedForCaller(p, { role, agentId: caller?.agentId }));
    return {
      agents: profiles.map((p) => ({
        id: p.id,
        name: p.name,
        description: p.description ?? '',
        sandbox: p.sandbox,
        accessScope: p.accessScope ?? 'admin',
        defaultMode: p.defaultMode ?? null,
        defaultModel: p.defaultModel ?? null,
        allowedCwds: p.allowedCwds ?? null,
        presetId: p.presetId ?? null,
      })),
      presets: this.registry.listPresets(),
    };
  }

  private resolveRunCwd(profile: AcpAgentProfile, agentId: string, requestedCwd?: string): string {
    const defaultAgentWorkspace = path.join(this.db.agentsDir, agentId, 'workspace');
    const expandedAllowed = (profile.allowedCwds ?? []).map((r) => expandAcpHomePath(r)).filter(Boolean);
    const trimmedRequested = requestedCwd?.trim() ? expandAcpHomePath(requestedCwd.trim()) : '';
    const candidate = trimmedRequested || expandedAllowed[0] || defaultAgentWorkspace;
    const resolved = path.resolve(candidate);
    const realResolved = resolveLongestExistingRealPath(resolved);
    const blocked = resolveAcpBlockedPaths(this.db.dataDir, {
      agentsDir: this.db.agentsDir,
      currentAgentId: agentId,
    });
    assertNotProtectedHostPath(realResolved, blocked);

    const realAgentsDir = resolveLongestExistingRealPath(this.db.agentsDir);
    const realCurrentAgentDir = resolveLongestExistingRealPath(path.join(this.db.agentsDir, agentId));
    if (
      isPathInsideRoots(realResolved, [realAgentsDir]) &&
      !isPathInsideRoots(realResolved, [realCurrentAgentDir])
    ) {
      throw new Error(`Requested cwd "${requestedCwd ?? candidate}" is outside current agent directory`);
    }

    if (blocked.some((b) => isPathInsideRoots(b, [realResolved]))) {
      throw new Error(`Requested cwd "${requestedCwd ?? candidate}" overlaps protected Host data`);
    }

    if (expandedAllowed.length > 0) {
      if (!isPathInsideRoots(resolved, expandedAllowed)) {
        throw new Error(`Requested cwd "${requestedCwd ?? candidate}" is outside profile allowedCwds`);
      }
    } else if (!isPathInsideRoots(resolved, [defaultAgentWorkspace])) {
      throw new Error(`Requested cwd "${requestedCwd ?? candidate}" is outside default agent workspace`);
    }
    fs.mkdirSync(resolved, { recursive: true });
    return resolved;
  }

  /**
   * Intentionally stateless/memoryless (`memoryCapabilityFor('acp')`): ACP runs only receive
   * explicit prompt/image/resource blocks without host durable memory or extraction.
   */
  private buildPromptBlocks(params: {
    prompt: string;
    cwd: string;
    profile: AcpAgentProfile;
    agentId: string;
    images?: string[];
    resourceLinks?: AcpResourceLinkInput[];
  }): SharedAcpContentBlock[] {
    const blocks: SharedAcpContentBlock[] = [{ type: 'text', text: params.prompt }];
    if (params.images && params.images.length > 0) {
      const attachmentsDir = path.join(this.db.agentsDir, params.agentId, 'attachments');
      const expandedAllowed = (params.profile.allowedCwds ?? []).map((r) => expandAcpHomePath(r)).filter(Boolean);
      const allowedRoots = [params.cwd, ...expandedAllowed, attachmentsDir].filter(Boolean);
      const blocked = resolveAcpBlockedPaths(this.db.dataDir, {
        agentsDir: this.db.agentsDir,
        currentAgentId: params.agentId,
      });
      for (const rawPath of params.images) {
        const clean = rawPath.trim();
        if (!clean) continue;
        const abs = assertAcpPathAllowed(clean, allowedRoots, blocked);
        const ext = path.extname(abs).toLowerCase();
        const mimeType = IMAGE_MIME_BY_EXT[ext];
        if (!mimeType) {
          throw new Error(`Unsupported ACP image type: ${ext || '(none)'}`);
        }
        const stat = fs.statSync(abs);
        if (stat.size > MAX_IMAGE_BYTES) {
          throw new Error(`ACP image exceeds 5 MiB limit: ${path.basename(abs)}`);
        }
        const data = fs.readFileSync(abs).toString('base64');
        blocks.push({ type: 'image', data, mimeType });
      }
    }
    if (params.resourceLinks && params.resourceLinks.length > 0) {
      for (const link of params.resourceLinks) {
        if (!link?.uri?.trim()) continue;
        blocks.push({
          type: 'resource_link',
          uri: link.uri.trim(),
          ...(link.name ? { name: link.name } : {}),
          ...(link.mimeType ? { mimeType: link.mimeType } : {}),
        });
      }
    }
    return blocks;
  }

  private parkConnection(runId: string, entry: ActiveRunEntry, profile: AcpAgentProfile, cwd: string, sessionId: string | null): void {
    const conn = entry.conn;
    if (!conn) return;
    const ttlMs = profile.idleTtlMs === undefined ? DEFAULT_ACP_IDLE_TTL_MS : profile.idleTtlMs;
    if (!ttlMs || ttlMs <= 0 || !conn.isAlive) {
      conn.close();
      return;
    }
    this.evictPoolEntry(runId);
    while (this.idlePool.size >= MAX_IDLE_POOL_SIZE) {
      const oldestKey = this.idlePool.keys().next().value;
      if (!oldestKey) break;
      this.evictPoolEntry(oldestKey);
    }
    const timer = setTimeout(() => {
      this.evictPoolEntry(runId);
    }, ttlMs);
    timer.unref?.();
    this.idlePool.set(runId, {
      runId,
      conn,
      profileId: profile.id,
      agentId: entry.agentId,
      ownerUserId: entry.ownerUserId,
      cwd,
      sessionId,
      lastUsedAtMs: Date.now(),
      timer,
    });
  }

  private releaseActiveEntry(entry: ActiveRunEntry): void {
    if (this.active.get(entry.runId) === entry) {
      this.active.delete(entry.runId);
    }
  }

  private takePooledConnection(runId: string, profileId: string, cwd: string): AcpAgentConnection | null {
    const pooled = this.idlePool.get(runId);
    if (!pooled) return null;
    clearTimeout(pooled.timer);
    this.idlePool.delete(runId);
    if (!pooled.conn.isAlive || pooled.profileId !== profileId || pooled.cwd !== cwd) {
      pooled.conn.close();
      return null;
    }
    return pooled.conn;
  }

  private evictPoolEntry(runId: string): void {
    const pooled = this.idlePool.get(runId);
    if (!pooled) return;
    clearTimeout(pooled.timer);
    this.idlePool.delete(runId);
    pooled.conn.close();
  }

  private evictPoolForProfile(profileId: string): void {
    for (const [runId, pooled] of [...this.idlePool.entries()]) {
      if (pooled.profileId === profileId) {
        this.evictPoolEntry(runId);
      }
    }
  }

  private capRecordForStorage(rec: AcpRunRecord): void {
    rec.resultText = boundAcpText(rec.resultText, MAX_ACP_RESULT_TEXT_BYTES);
    rec.thoughtText = boundAcpText(rec.thoughtText, MAX_ACP_THOUGHT_TEXT_BYTES);
    rec.toolCalls = capAcpToolCalls(rec.toolCalls, MAX_ACP_TOOL_CALLS, MAX_ACP_TOOL_CALLS_JSON_BYTES);
  }

  private insertRun(rec: AcpRunRecord): void {
    this.capRecordForStorage(rec);
    this.db.db
      .prepare(
        `INSERT INTO acp_runs (
          id, agent_id, conversation_agent_id, owner_user_id, profile_id, session_id, cwd, prompt,
          status, mode, model, stop_reason, result_text, thought_text, plan_json, tool_calls_json,
          usage_json, error, started_at_ms, ended_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        rec.id,
        rec.agentId,
        rec.conversationAgentId,
        rec.ownerUserId,
        rec.profileId,
        rec.sessionId,
        rec.cwd,
        rec.prompt,
        rec.status,
        rec.mode,
        rec.model,
        rec.stopReason,
        rec.resultText,
        rec.thoughtText,
        rec.plan ? JSON.stringify(rec.plan) : null,
        JSON.stringify(rec.toolCalls),
        rec.usage ? JSON.stringify(rec.usage) : null,
        rec.error,
        rec.startedAtMs,
        rec.endedAtMs,
        rec.updatedAtMs,
      );
  }

  private updateRun(rec: AcpRunRecord): void {
    this.capRecordForStorage(rec);
    rec.updatedAtMs = Date.now();
    this.db.db
      .prepare(
        `UPDATE acp_runs SET
          session_id = ?, status = ?, mode = ?, model = ?, stop_reason = ?,
          result_text = ?, thought_text = ?, plan_json = ?, tool_calls_json = ?,
          usage_json = ?, error = ?, ended_at_ms = ?, updated_at_ms = ?
         WHERE id = ?`,
      )
      .run(
        rec.sessionId,
        rec.status,
        rec.mode,
        rec.model,
        rec.stopReason,
        rec.resultText,
        rec.thoughtText,
        rec.plan ? JSON.stringify(rec.plan) : null,
        JSON.stringify(rec.toolCalls),
        rec.usage ? JSON.stringify(rec.usage) : null,
        rec.error,
        rec.endedAtMs,
        rec.updatedAtMs,
        rec.id,
      );
  }

  private getRunRow(runId: string): AcpRunRecord | null {
    const row = this.db.db.prepare('SELECT * FROM acp_runs WHERE id = ?').get(runId) as Record<string, unknown> | undefined;
    return row ? rowToRunRecord(row) : null;
  }

  private assertRunOwnership(rec: AcpRunRecord, agentId: string, userId: string): void {
    if (rec.agentId === agentId || rec.ownerUserId === userId) return;
    if (this.callerRole(userId) === 'admin') return;
    throw new Error(`ACP run not found: ${rec.id}`);
  }

  private async handlePermission(
    entry: ActiveRunEntry,
    profile: AcpAgentProfile,
    req: SharedAcpPermissionRequest,
  ): Promise<SharedAcpPermissionDecision> {
    const kind = String(req.kind ?? 'other').toLowerCase();
    const { automationRun, approvalExpiredFallback, requestId, userId } = entry.currentTurnContext;
    const allowOnce = pickOption(req.options, ['allow_once', 'allow_always']) ?? { optionId: 'allow_once' };
    const allowAlways = pickOption(req.options, ['allow_always', 'allow_once']) ?? allowOnce;
    const rejectOnce = pickOption(req.options, ['reject_once', 'reject_always']);
    const rawInputSummary = summarizeAcpRawInput(req, (t) => entry.conn?.scrub(t) ?? t);
    const effectiveCommand = req.command || req.filePath || rawInputSummary || req.detail || req.title;
    const effectiveSubtitle =
      rawInputSummary && !req.detail.includes(rawInputSummary) && !req.command
        ? `${req.detail || req.title} — ${rawInputSummary}`
        : req.detail || req.title;

    // Never auto-allow session/request_permission or fs/write_text_file based on the external agent's
    // self-reported toolCall.kind, even when sandboxApplied is true or unattendedPolicy is allow-read-only.
    // RokBot-handled fs/read_text_file requests are already path-guarded directly in SharedAcpConnection.
    const ownerRole: 'admin' | 'member' = automationRun
      ? (automationRun.ownerRole ?? this.callerRole(userId))
      : this.callerRole(userId);
    if (automationRun) {
      const policy = automationRun.unattendedPolicy ?? 'ask';
      if (policy === 'allow-all' && ownerRole === 'admin') {
        this.approvalBridge?.recordAudit?.({
          agentId: entry.agentId,
          requestId,
          toolName: `acp:${profile.id}`,
          command: effectiveCommand,
          decision: 'allow',
          reason: `Allowed by admin routine unattendedPolicy (allow-all: ${automationRun.automationName})`,
        });
        return { outcome: 'selected', optionId: allowOnce.optionId };
      }
      if (policy === 'allow-all' && ownerRole !== 'admin') {
        this.approvalBridge?.recordAudit?.({
          agentId: entry.agentId,
          requestId,
          toolName: `acp:${profile.id}`,
          command: effectiveCommand,
          decision: 'ask',
          reason: `Not auto-allowed by owner routine unattendedPolicy (allow-all, personal/standard tools only; external ACP action: ${automationRun.automationName})`,
        });
      }
      if (policy === 'skip' || approvalExpiredFallback) {
        this.approvalBridge?.recordAudit?.({
          agentId: entry.agentId,
          requestId,
          toolName: `acp:${profile.id}`,
          command: effectiveCommand,
          decision: 'deny',
          reason: approvalExpiredFallback
            ? `Skipped after expired approval in routine ${automationRun.automationName}`
            : `Skipped by routine unattendedPolicy (skip: ${automationRun.automationName})`,
        });
        return rejectOnce ? { outcome: 'selected', optionId: rejectOnce.optionId } : { outcome: 'cancelled' };
      }
    }

    if (!this.approvalBridge) {
      return rejectOnce ? { outcome: 'selected', optionId: rejectOnce.optionId } : { outcome: 'cancelled' };
    }

    const ownerAllowAllNote =
      automationRun?.unattendedPolicy === 'allow-all' && ownerRole !== 'admin'
        ? ' Routine uses owner allow-all (personal & standard tools only); external ACP actions still require manual confirmation.'
        : '';
    const decision = await this.approvalBridge.requestApproval({
      agentId: entry.agentId,
      conversationAgentId: entry.conversationAgentId,
      userId,
      requestId: requestId ?? entry.runId,
      toolName: `acp:${profile.id}`,
      title: `ACP (${profile.name}): ${req.title}`,
      subtitle: effectiveSubtitle,
      command: effectiveCommand,
      reason: `External ACP agent "${profile.name}" requested ${req.method} (self-reported kind: ${kind}).${ownerAllowAllNote}`,
      automationRun,
      signal: entry.abort.signal,
      subagentId: entry.runId,
    });

    if (decision === 'allow') return { outcome: 'selected', optionId: allowOnce.optionId };
    if (decision === 'always') return { outcome: 'selected', optionId: allowAlways.optionId };
    if (decision === 'deny') {
      return rejectOnce ? { outcome: 'selected', optionId: rejectOnce.optionId } : { outcome: 'cancelled' };
    }
    return { outcome: 'cancelled' };
  }

  private async handleElicitation(
    entry: ActiveRunEntry,
    profile: AcpAgentProfile,
    req: SharedAcpElicitationRequest,
  ): Promise<SharedAcpElicitationDecision> {
    const { automationRun, approvalExpiredFallback, requestId, userId } = entry.currentTurnContext;
    if (automationRun?.unattendedPolicy === 'skip' || approvalExpiredFallback) {
      return { action: 'decline' };
    }
    if (!this.approvalBridge?.requestElicitation) {
      return { action: 'cancel' };
    }
    return this.approvalBridge.requestElicitation({
      agentId: entry.agentId,
      conversationAgentId: entry.conversationAgentId,
      userId,
      requestId: requestId ?? entry.runId,
      profileName: profile.name,
      req,
      signal: entry.abort.signal,
    });
  }

  private scheduleProgressNotify(agentId: string, immediate = false): void {
    const existing = this.progressNotifyTimers.get(agentId);
    if (immediate) {
      if (existing) {
        clearTimeout(existing);
        this.progressNotifyTimers.delete(agentId);
      }
      this.opts?.onProgressChanged?.(agentId);
      return;
    }
    if (existing) return;
    const timer = setTimeout(() => {
      this.progressNotifyTimers.delete(agentId);
      this.opts?.onProgressChanged?.(agentId);
    }, 350);
    timer.unref?.();
    this.progressNotifyTimers.set(agentId, timer);
  }

  private applyUpdate(rec: AcpRunRecord, entry: ActiveRunEntry, update: SharedAcpSessionUpdate): void {
    if (update.type === 'agent_message_chunk') {
      rec.resultText = appendBoundedAcpText(rec.resultText, update.text, MAX_ACP_RESULT_TEXT_BYTES);
      entry.lastActivity = 'Streaming response';
      return;
    }
    if (update.type === 'agent_thought_chunk') {
      rec.thoughtText = appendBoundedAcpText(rec.thoughtText, update.text, MAX_ACP_THOUGHT_TEXT_BYTES);
      entry.lastActivity = 'Thinking';
      return;
    }
    if (update.type === 'tool_call' || update.type === 'tool_call_update') {
      const idx = rec.toolCalls.findIndex((t) => t.toolCallId === update.toolCall.toolCallId);
      const isNew = idx < 0;
      if (idx >= 0) {
        const prev = rec.toolCalls[idx]!;
        rec.toolCalls[idx] = { ...prev, ...update.toolCall };
      } else {
        rec.toolCalls.push(update.toolCall);
        if (rec.toolCalls.length > MAX_ACP_TOOL_CALLS) {
          rec.toolCalls.splice(0, rec.toolCalls.length - MAX_ACP_TOOL_CALLS);
        }
        entry.toolCallCount += 1;
      }
      entry.recentTools = rec.toolCalls.slice(-5);
      entry.lastActivity = update.toolCall.title || update.toolCall.name || update.toolCall.kind || 'Tool call';
      this.scheduleProgressNotify(entry.agentId, isNew);
      return;
    }
    if (update.type === 'plan') {
      rec.plan = update.entries;
      entry.plan = update.entries;
      entry.lastActivity = `Plan updated (${update.entries.length} items)`;
      this.scheduleProgressNotify(entry.agentId, true);
      return;
    }
    if (update.type === 'current_mode_update') {
      rec.mode = update.modeId;
      entry.mode = update.modeId;
      this.scheduleProgressNotify(entry.agentId, false);
      return;
    }
    if (update.type === 'usage_update') {
      rec.usage = { ...(rec.usage ?? {}), ...update.usage };
      return;
    }
    if (update.type === 'notice') {
      entry.lastActivity = update.message.slice(0, 120);
    }
  }

  private scrubRecord(rec: AcpRunRecord, conn: AcpAgentConnection): void {
    rec.resultText = conn.scrub(rec.resultText);
    rec.thoughtText = conn.scrub(rec.thoughtText);
    if (rec.error) rec.error = conn.scrub(rec.error);
    if (rec.plan) {
      rec.plan = rec.plan.map((p) => ({ ...p, content: conn.scrub(p.content) }));
    }
    rec.toolCalls = rec.toolCalls.map((tc) => ({
      ...tc,
      ...(tc.title ? { title: conn.scrub(tc.title) } : {}),
      ...(tc.command ? { command: conn.scrub(tc.command) } : {}),
      ...(tc.text ? { text: conn.scrub(tc.text) } : {}),
    }));
  }

  private recordUsage(rec: AcpRunRecord, profile: AcpAgentProfile): void {
    if (!rec.usage) return;
    const input = rec.usage.inputTokens ?? 0;
    const output = rec.usage.outputTokens ?? 0;
    const cached = rec.usage.cachedTokens ?? 0;
    if (input === 0 && output === 0 && cached === 0 && !rec.usage.costUsd) return;
    try {
      this.db.recordUsage({
        userId: rec.ownerUserId,
        agentId: rec.agentId,
        subagentId: rec.id,
        providerId: 'acp',
        profileId: profile.id,
        model: rec.model ?? profile.defaultModel ?? profile.id,
        kind: 'acp',
        status: rec.status === 'completed' ? 'ok' : rec.status,
        input,
        output,
        cacheRead: cached,
        latencyMs: rec.endedAtMs ? Math.max(0, rec.endedAtMs - rec.startedAtMs) : undefined,
        costUsd: rec.usage.costUsd,
      });
    } catch {
      // non-fatal usage ledger error
    }
  }

  private attachCallbacks(conn: AcpAgentConnection, entry: ActiveRunEntry, profile: AcpAgentProfile, rec: AcpRunRecord): void {
    conn.setCallbacks({
      onUpdate: (u) => this.applyUpdate(rec, entry, u),
      onPermissionRequest: (req) => this.handlePermission(entry, profile, req),
      onElicitationRequest: (req) => this.handleElicitation(entry, profile, req),
      onExit: (err) => {
        if (rec.status === 'running' && err) {
          rec.error = err.message;
        }
      },
    });
  }

  private async createConnection(
    entry: ActiveRunEntry,
    profile: AcpAgentProfile,
    cwd: string,
    rec: AcpRunRecord,
  ): Promise<AcpAgentConnection> {
    let mcpConfig: AcpMcpInjectionConfig | null = null;
    if (profile.injectRokbotMcp !== false && this.mcpConfigProvider) {
      try {
        mcpConfig = await this.mcpConfigProvider(entry.ownerUserId, entry.agentId);
      } catch {
        mcpConfig = null;
      }
    }
    const conn = new AcpAgentConnection({
      executable: profile.command,
      args: profile.args,
      cwd,
      allowedCwds: profile.allowedCwds,
      extraReadPaths: profile.extraReadPaths,
      extraWritePaths: profile.extraWritePaths,
      sandbox: profile.sandbox,
      profileEnv: profile.env,
      db: this.db,
      userId: entry.ownerUserId,
      agentId: entry.agentId,
      hostDataDir: this.db.dataDir,
      agentsDir: this.db.agentsDir,
      currentAgentId: entry.agentId,
      mcpConfig,
    });
    this.attachCallbacks(conn, entry, profile, rec);
    return conn;
  }

  private async executePromptOnEntry(params: {
    entry: ActiveRunEntry;
    rec: AcpRunRecord;
    profile: AcpAgentProfile;
    promptBlocks: SharedAcpContentBlock[];
    mode?: string;
    model?: string;
    timeoutMs?: number;
    sessionId?: string;
    reusedFromPool: boolean;
    signal?: AbortSignal;
  }): Promise<AcpRunRecord> {
    const { entry, rec, profile } = params;
    const conn = entry.conn;
    if (!conn) {
      throw new Error(`ACP connection not initialized for run ${entry.runId}`);
    }
    const onCallerAbort = () => {
      if (!entry.abort.signal.aborted) entry.abort.abort(params.signal?.reason);
    };
    if (params.signal) {
      if (params.signal.aborted) onCallerAbort();
      else params.signal.addEventListener('abort', onCallerAbort, { once: true });
    }
    let keepAliveInPool = false;
    try {
      if (!params.reusedFromPool) {
        await conn.start();
        const sid = await conn.ensureSession(rec.cwd, params.sessionId ?? rec.sessionId ?? undefined);
        rec.sessionId = sid;
      }
      const targetMode = params.mode ?? (!params.reusedFromPool ? profile.defaultMode : undefined);
      if (targetMode) {
        await conn.setMode(targetMode).catch(() => {});
      }
      const targetModel = params.model ?? (!params.reusedFromPool ? profile.defaultModel : undefined);
      if (targetModel) {
        await conn.setModel(targetModel).catch(() => {});
      }
      rec.mode = conn.currentModeId ?? targetMode ?? rec.mode;
      rec.model = conn.currentModelId ?? targetModel ?? rec.model;
      entry.mode = rec.mode ?? undefined;
      entry.model = rec.model ?? undefined;
      this.updateRun(rec);

      const promptRes = await conn.promptTurn(params.promptBlocks, {
        signal: entry.abort.signal,
        timeoutMs: params.timeoutMs ?? profile.timeoutMs ?? 600_000,
        ...(entry.currentTurnContext.requestId ? { meta: { requestId: entry.currentTurnContext.requestId } } : {}),
      });
      rec.stopReason = promptRes.stopReason ?? null;
      if (promptRes.usage) {
        rec.usage = { ...(rec.usage ?? {}), ...promptRes.usage };
      }
      if (entry.abort.signal.aborted || promptRes.stopReason === 'cancelled') {
        rec.status = 'cancelled';
      } else {
        rec.status = 'completed';
        keepAliveInPool = true;
      }
      rec.endedAtMs = Date.now();
      this.scrubRecord(rec, conn);
      this.updateRun(rec);
      this.recordUsage(rec, profile);
      return rec;
    } catch (err) {
      rec.status = entry.abort.signal.aborted ? 'cancelled' : 'failed';
      rec.error = conn.scrub(err instanceof Error ? err.message : String(err));
      rec.endedAtMs = Date.now();
      this.scrubRecord(rec, conn);
      this.updateRun(rec);
      this.recordUsage(rec, profile);
      return rec;
    } finally {
      params.signal?.removeEventListener('abort', onCallerAbort);
      if (keepAliveInPool && conn.isAlive) {
        this.parkConnection(entry.runId, entry, profile, rec.cwd, rec.sessionId);
      } else {
        conn.close();
      }
      this.releaseActiveEntry(entry);
      this.scheduleProgressNotify(entry.agentId, true);
    }
  }

  async run(input: AcpRunnerRunInput): Promise<AcpRunRecord> {
    const profile = this.registry.getProfile(input.profileId);
    const role = this.callerRole(input.userId);
    if (!profile || !isProfileAllowedForCaller(profile, { role, agentId: input.agentId })) {
      throw new Error(`ACP agent profile not found, disabled, or not permitted: ${input.profileId}`);
    }
    const cwd = this.resolveRunCwd(profile, input.agentId, input.cwd);
    const promptBlocks = this.buildPromptBlocks({
      prompt: input.prompt,
      cwd,
      profile,
      agentId: input.agentId,
      images: input.images,
      resourceLinks: input.resourceLinks,
    });
    const now = Date.now();
    const runId = `acp-${uuid().slice(0, 12)}`;
    const rec: AcpRunRecord = {
      id: runId,
      agentId: input.agentId,
      conversationAgentId: input.conversationAgentId,
      ownerUserId: input.userId,
      profileId: profile.id,
      sessionId: input.sessionId ?? null,
      cwd,
      prompt: input.prompt,
      status: 'running',
      mode: input.mode ?? profile.defaultMode ?? null,
      model: input.model ?? profile.defaultModel ?? null,
      stopReason: null,
      resultText: '',
      thoughtText: '',
      plan: null,
      toolCalls: [],
      usage: null,
      error: null,
      startedAtMs: now,
      endedAtMs: null,
      updatedAtMs: now,
    };
    this.insertRun(rec);

    let resolveSettled!: (record: AcpRunRecord) => void;
    let rejectSettled!: (err: unknown) => void;
    const settledPromise = new Promise<AcpRunRecord>((res, rej) => {
      resolveSettled = res;
      rejectSettled = rej;
    });
    settledPromise.catch(() => {});

    const entry: ActiveRunEntry = {
      runId,
      agentId: input.agentId,
      conversationAgentId: input.conversationAgentId,
      ownerUserId: input.userId,
      profileId: profile.id,
      conn: null,
      abort: new AbortController(),
      startedAtMs: now,
      lastActivity: `Starting ${profile.name}`,
      toolCallCount: 0,
      model: rec.model ?? undefined,
      mode: rec.mode ?? undefined,
      recentTools: [],
      background: Boolean(input.background),
      promise: settledPromise,
      currentTurnContext: {
        automationRun: input.automationRun,
        approvalExpiredFallback: input.approvalExpiredFallback,
        requestId: input.requestId,
        userId: input.userId,
      },
    };
    this.active.set(runId, entry);

    try {
      entry.conn = await this.createConnection(entry, profile, cwd, rec);
      if (entry.abort.signal.aborted) {
        entry.conn.close();
        entry.conn = null;
        rec.status = 'cancelled';
        rec.error = rec.error ?? 'Cancelled';
        rec.endedAtMs = Date.now();
        this.updateRun(rec);
        this.releaseActiveEntry(entry);
        this.scheduleProgressNotify(entry.agentId, true);
        resolveSettled(rec);
        return rec;
      }
    } catch (err) {
      entry.conn?.close();
      entry.conn = null;
      rec.status = entry.abort.signal.aborted ? 'cancelled' : 'failed';
      rec.error = err instanceof Error ? err.message : String(err);
      rec.endedAtMs = Date.now();
      this.updateRun(rec);
      this.releaseActiveEntry(entry);
      this.scheduleProgressNotify(entry.agentId, true);
      rejectSettled(err);
      throw err;
    }

    this.scheduleProgressNotify(entry.agentId, true);

    const work = this.executePromptOnEntry({
      entry,
      rec,
      profile,
      promptBlocks,
      mode: input.mode,
      model: input.model,
      timeoutMs: input.timeoutMs,
      sessionId: input.sessionId,
      reusedFromPool: false,
      signal: input.signal,
    }).then(
      (done) => {
        resolveSettled(done);
        return done;
      },
      (err) => {
        rejectSettled(err);
        throw err;
      },
    );
    entry.promise = work;

    if (input.background) return rec;
    return work;
  }

  async send(input: AcpRunnerSendInput): Promise<AcpRunRecord> {
    let existing = this.getRunRow(input.runId);
    if (!existing) throw new Error(`ACP run not found: ${input.runId}`);
    this.assertRunOwnership(existing, input.agentId, input.userId);

    const activeEntry = this.active.get(existing.id);
    if (activeEntry) {
      if (activeEntry.abort.signal.aborted && activeEntry.promise) {
        await activeEntry.promise.catch(() => {});
        if (this.active.has(existing.id)) {
          throw new Error(`ACP run "${existing.id}" is still running; wait for completion or cancel first`);
        }
        existing = this.getRunRow(input.runId) ?? existing;
      } else {
        throw new Error(`ACP run "${existing.id}" is still running; wait for completion or cancel first`);
      }
    }
    if (this.active.has(existing.id)) {
      throw new Error(`ACP run "${existing.id}" is still running; wait for completion or cancel first`);
    }

    const profile = this.registry.getProfile(existing.profileId);
    const role = this.callerRole(input.userId);
    if (!profile || !isProfileAllowedForCaller(profile, { role, agentId: input.agentId })) {
      throw new Error(`ACP agent profile not found, disabled, or not permitted: ${existing.profileId}`);
    }
    const cwd = this.resolveRunCwd(profile, existing.agentId, existing.cwd);
    const promptBlocks = this.buildPromptBlocks({
      prompt: input.prompt,
      cwd,
      profile,
      agentId: existing.agentId,
      images: input.images,
      resourceLinks: input.resourceLinks,
    });

    let resolveSettled!: (record: AcpRunRecord) => void;
    let rejectSettled!: (err: unknown) => void;
    const settledPromise = new Promise<AcpRunRecord>((res, rej) => {
      resolveSettled = res;
      rejectSettled = rej;
    });
    settledPromise.catch(() => {});

    const entry: ActiveRunEntry = {
      runId: existing.id,
      agentId: existing.agentId,
      conversationAgentId: existing.conversationAgentId,
      ownerUserId: existing.ownerUserId,
      profileId: profile.id,
      conn: null,
      abort: new AbortController(),
      startedAtMs: Date.now(),
      lastActivity: `Resuming ${profile.name}`,
      toolCallCount: existing.toolCalls.length,
      model: input.model ?? existing.model ?? undefined,
      mode: input.mode ?? existing.mode ?? undefined,
      plan: existing.plan ?? undefined,
      recentTools: existing.toolCalls.slice(-5),
      background: false,
      promise: settledPromise,
      currentTurnContext: {
        automationRun: input.automationRun,
        approvalExpiredFallback: input.approvalExpiredFallback,
        requestId: input.requestId,
        userId: input.userId,
      },
    };
    // Synchronously reserve in `this.active` before any `await` or DB write.
    this.active.set(existing.id, entry);

    let reusedFromPool = false;
    const prevResult = existing.resultText;
    try {
      const pooled = this.takePooledConnection(existing.id, profile.id, cwd);
      reusedFromPool = Boolean(pooled);
      if (pooled) {
        this.attachCallbacks(pooled, entry, profile, existing);
        entry.conn = pooled;
      } else {
        entry.conn = await this.createConnection(entry, profile, cwd, existing);
      }
      if (entry.abort.signal.aborted) {
        entry.conn?.close();
        entry.conn = null;
        existing.status = 'cancelled';
        existing.error = existing.error ?? 'Cancelled';
        existing.endedAtMs = Date.now();
        this.updateRun(existing);
        this.releaseActiveEntry(entry);
        this.scheduleProgressNotify(entry.agentId, true);
        resolveSettled(existing);
        return existing;
      }

      existing.status = 'running';
      existing.error = null;
      existing.endedAtMs = null;
      existing.resultText = '';
      existing.thoughtText = '';
      existing.prompt = input.prompt;
      this.updateRun(existing);
    } catch (err) {
      entry.conn?.close();
      entry.conn = null;
      this.releaseActiveEntry(entry);
      this.scheduleProgressNotify(entry.agentId, true);
      rejectSettled(err);
      throw err;
    }

    this.scheduleProgressNotify(entry.agentId, true);

    const updated = await this.executePromptOnEntry({
      entry,
      rec: existing,
      profile,
      promptBlocks,
      mode: input.mode,
      model: input.model,
      timeoutMs: input.timeoutMs,
      sessionId: existing.sessionId ?? undefined,
      reusedFromPool,
      signal: input.signal,
    });
    if (!updated.resultText && prevResult && updated.status === 'failed') {
      updated.resultText = prevResult;
    }
    resolveSettled(updated);
    return updated;
  }

  listRuns(opts?: { limit?: number; profileId?: string; agentId?: string; status?: string }): AcpRunRecord[] {
    const lim = Math.max(1, Math.min(200, Math.floor(opts?.limit ?? 50)));
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (opts?.profileId) {
      clauses.push('profile_id = ?');
      params.push(opts.profileId);
    }
    if (opts?.agentId) {
      clauses.push('agent_id = ?');
      params.push(opts.agentId);
    }
    if (opts?.status) {
      clauses.push('status = ?');
      params.push(opts.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(lim);
    const rows = this.db.db
      .prepare(`SELECT * FROM acp_runs ${where} ORDER BY started_at_ms DESC LIMIT ?`)
      .all(...params) as Record<string, unknown>[];
    return rows.map(rowToRunRecord);
  }

  status(params: { runId?: string; agentId: string; userId: string; limit?: number }): {
    run?: AcpRunRecord;
    runs?: AcpRunRecord[];
  } {
    if (params.runId) {
      const rec = this.getRunRow(params.runId);
      if (!rec) throw new Error(`ACP run not found: ${params.runId}`);
      this.assertRunOwnership(rec, params.agentId, params.userId);
      return { run: rec };
    }
    const lim = Math.max(1, Math.min(50, Math.floor(params.limit ?? 15)));
    const rows = this.db.db
      .prepare('SELECT * FROM acp_runs WHERE agent_id = ? ORDER BY started_at_ms DESC LIMIT ?')
      .all(params.agentId, lim) as Record<string, unknown>[];
    return { runs: rows.map(rowToRunRecord) };
  }

  cancel(params: { runId: string; agentId: string; userId: string; reason?: string }): {
    ok: boolean;
    runId: string;
    status: AcpRunStatus;
  } {
    const rec = this.getRunRow(params.runId);
    if (!rec) throw new Error(`ACP run not found: ${params.runId}`);
    this.assertRunOwnership(rec, params.agentId, params.userId);
    this.evictPoolEntry(params.runId);
    const active = this.active.get(params.runId);
    if (active) {
      active.abort.abort(new Error(params.reason ?? 'Cancelled by caller'));
      active.conn?.cancel();
      active.conn?.close();
    }
    if (rec.status === 'running' || active) {
      rec.status = 'cancelled';
      rec.error = params.reason ?? 'Cancelled';
      rec.endedAtMs = Date.now();
      this.updateRun(rec);
    }
    this.scheduleProgressNotify(rec.agentId, true);
    return { ok: true, runId: rec.id, status: rec.status };
  }

  getLiveWorkers(agentId: string): LiveWorkerSummary[] {
    const now = Date.now();
    const out: LiveWorkerSummary[] = [];
    for (const e of this.active.values()) {
      if (e.agentId !== agentId || e.abort.signal.aborted) continue;
      out.push({
        kind: 'acp',
        workId: e.runId,
        title: `ACP: ${e.profileId}`,
        status: 'running',
        elapsedMs: Math.max(0, now - e.startedAtMs),
        toolCallCount: e.toolCallCount,
        lastActivity: e.lastActivity,
        stalled: false,
        model: e.model,
        startedAtMs: e.startedAtMs,
        background: e.background,
        acpProfileId: e.profileId,
        ...(e.mode ? { acpMode: e.mode } : {}),
        ...(e.plan && e.plan.length > 0 ? { acpPlan: e.plan.slice(0, 8) } : {}),
        ...(e.recentTools.length > 0
          ? {
              acpRecentTools: e.recentTools.slice(-5).map((tc) => ({
                title: tc.title || tc.name || tc.toolCallId,
                ...(tc.kind ? { kind: tc.kind } : {}),
                ...(tc.status ? { status: tc.status } : {}),
              })),
            }
          : {}),
      });
    }
    return out;
  }

  async shutdown(): Promise<void> {
    for (const timer of this.progressNotifyTimers.values()) {
      clearTimeout(timer);
    }
    this.progressNotifyTimers.clear();
    for (const runId of [...this.idlePool.keys()]) {
      this.evictPoolEntry(runId);
    }
    const pending: Promise<unknown>[] = [];
    for (const [id, entry] of [...this.active.entries()]) {
      entry.abort.abort(new Error('Host shutting down'));
      entry.conn?.cancel();
      entry.conn?.close();
      if (this.active.get(id) === entry) {
        this.active.delete(id);
      }
      if (entry.promise) pending.push(entry.promise.catch(() => {}));
    }
    if (pending.length > 0) {
      await Promise.race([
        Promise.allSettled(pending),
        new Promise<void>((r) => {
          const t = setTimeout(r, 2000);
          t.unref?.();
        }),
      ]);
    }
  }
}
