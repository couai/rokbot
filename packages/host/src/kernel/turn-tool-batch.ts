import fs from 'node:fs';
import path from 'node:path';
import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import type { BoxManager } from '../box/client.js';
import type { ConnectorsManager } from '../connectors/manager.js';
import { uuid } from '../util/ids.js';
import { classifyAutoReviewAction, type AutoReviewCacheEntry } from './auto-review.js';
import type { ChatHistory } from './chat-history.js';
import {
  awaitToolCallTurn, DeferredInteractionPauseError, executeToolBatch, formatSemanticToolStep,
  formatUserFacingLiveStepDetail, recordToolCallOrder, summarizeTaskIntent, summarizeToolDetail,
  ToolJournalPersistenceError, withToolExecutionTimeoutSuspended,
  type ExecutedToolOutcome, type ToolBatchResult, type ToolBatchStepResult,
  type ToolExecutionJournal, type ToolSpillStore, type ToolTimeoutSuspension, type TurnStateHandle,
  type TurnSteerController, type TurnSteerHandle, type TurnVerificationTracker, type WorkingStateProjector,
} from './engine/index.js';
import type { ChatMessage, ToolCall } from './providers/types.js';
import type { ModelRouter } from './router.js';
import {
  buildActionSignature,
  computeAutomationApprovalExpiresAtMs,
  detectAnomalousInstructions,
  isReadOnlyBoxCommand,
  type ToolExecutionResult,
} from './tools.js';
import { isToolDeniedByRolePolicy } from './tools/role-policy.js';
import {
  capToolResultContent, capToolResultContentAsync, journalFailure, journaledToolResult, interruptedToolReceipt,
  type ToolResultCompressor, type ToolResultPublisher,
} from './tool-results.js';
import type { TurnAttachments, VisionFrame } from './turn-attachments.js';
import type { PendingWorkLedger } from './turn-continuity.js';
import type { TurnDelivery } from './turn-delivery.js';
import type { TurnGeneration } from './turn-lifecycle.js';
import type { StepTools } from './turn-step-tools.js';
import { pathAccessApprovalReview } from './path-access-approval.js';
import {
  pauseToolBatch, type PendingApproval, type ReviewMetadata, type ToolInteraction, type ToolPauseDeps,
} from './turn-tool-pause.js';

export interface TurnToolBatchDeps extends ToolPauseDeps {
  boxManager: BoxManager;
  connectors?: ConnectorsManager;
  router: ModelRouter;
  autoReviewCache: Map<string, AutoReviewCacheEntry>;
  toolJournal: ToolExecutionJournal;
  turnSteer: TurnSteerController;
  history: ChatHistory;
  pendingWorkLedger: PendingWorkLedger;
  results: ToolResultPublisher;
  publishToolArtifacts: ToolResultPublisher['publishToolArtifacts'];
  prewarmHeicForToolResult?: TurnAttachments['prewarmHeicForToolResult'];
  collectVisionFrames: TurnAttachments['collectVisionFrames'];
  toolSpills: ToolSpillStore;
  /** Optional model-backed compression for tool output above the semantic threshold. */
  compressToolResult?: ToolResultCompressor;
  workingState: WorkingStateProjector;
}

interface ToolStep extends ToolInteraction {
  turn: TurnGeneration;
  stepSignal: AbortSignal;
  turnState: TurnStateHandle;
  steerHandle: TurnSteerHandle | null;
  turnTaskIntent: string;
  pendingWorkKey?: string;
  toolCallCount: number;
  messages: ChatMessage[];
  toolCalls: ToolCall[];
  stepTools: StepTools;
  timeoutSuspension: ToolTimeoutSuspension;
  delivery: TurnDelivery;
  verificationTracker: TurnVerificationTracker;
  onActivateDeferredTools?: (names: string[]) => void;
}

type ToolOutcomePayload =
  | {
      kind: 'executed';
      tcEntry: TolerantTranscriptEntry;
      execRes: ToolExecutionResult;
      prepared?: {
        prewarmed: boolean;
        cappedContent: string;
      };
    }
  | {
      kind: 'blocked';
      reason: string;
      output?: Record<string, unknown>;
    };

export type TurnToolResult = ToolBatchResult<ToolOutcomePayload>;

type LiveGroupToolEntry = {
  ownerTag: string;
  stepIndex: number;
  toolName: string;
  detail?: string;
  title: string;
  semanticLabel: string;
  startedAtMs: number;
};

// Keyed on shared HostDatabase instance so per-speaker deps wrappers share concurrent group state
const ACTIVE_GROUP_TOOL_BATCHES = new WeakMap<object, Map<string, Map<string, LiveGroupToolEntry>>>();
const ACTIVE_PROGRESS_COALESCE_MS = 40;

export interface ActiveProgressLiveStep {
  ownerTag?: string;
  stepIndex: number;
  toolName?: string;
  detail?: string;
  startedAtMs: number;
}

function isIncomingLiveStepStale(existing: unknown, incoming: ActiveProgressLiveStep): boolean {
  if (!existing || typeof existing !== 'object') return false;
  const ex = existing as { startedAtMs?: unknown; stepIndex?: unknown };
  const exStarted = typeof ex.startedAtMs === 'number' && Number.isFinite(ex.startedAtMs) ? ex.startedAtMs : 0;
  const exStep = typeof ex.stepIndex === 'number' && Number.isFinite(ex.stepIndex) ? ex.stepIndex : 0;
  if (exStarted > incoming.startedAtMs) return true;
  if (exStarted === incoming.startedAtMs && exStep > incoming.stepIndex) return true;
  return false;
}

/**
 * Shared synchronous RMW helper for `agent.activeProgress` so concurrent tool batches
 * and retry handlers never clobber `liveStep`, `retryStep`, or `needs_you` state.
 */
export function patchAgentActiveProgress(
  deps: { db: ToolPauseDeps['db']; bus: ToolPauseDeps['bus'] },
  params: {
    agentId: string;
    ownerUserId: string;
    requireRunning?: boolean;
    mutate: (
      cur: NonNullable<ReturnType<ToolPauseDeps['db']['getAgentRecord']>>,
      curAp: Record<string, unknown> | null,
    ) => {
      activeProgress: Record<string, unknown> | null;
      recompute?: boolean;
      publish?: boolean;
    } | null;
  },
): { updated: ReturnType<ToolPauseDeps['db']['getAgentRecord']>; recomputed?: Record<string, unknown> | null } | null {
  if (!deps.db.db.open) return null;
  const cur = deps.db.getAgentRecord(params.agentId);
  if (!cur) return null;
  if (params.requireRunning && !cur.isRunning) return null;
  const curAp =
    cur.activeProgress && typeof cur.activeProgress === 'object'
      ? (cur.activeProgress as Record<string, unknown>)
      : null;
  const plan = params.mutate(cur, curAp);
  if (!plan) return null;
  const updated = deps.db.updateAgentFields(params.agentId, { activeProgress: plan.activeProgress });
  let recomputed: Record<string, unknown> | null | undefined;
  if (plan.recompute) {
    recomputed = deps.db.recomputeActiveProgress(params.agentId);
  }
  const toPublish = plan.recompute ? deps.db.getAgentRecord(params.agentId) : updated;
  if (plan.publish && toPublish && (!plan.recompute || recomputed !== undefined)) {
    deps.bus.publish(
      'agent-upserted',
      { agent: deps.db.toAgentSummary(toPublish, false) },
      { ownerUserId: params.ownerUserId, agentId: params.agentId },
    );
  }
  return { updated: toPublish, recomputed };
}

const CONCURRENT_MUTATING_FILE_TOOLS = new Set([
  'box_write_file',
  'box_edit_file',
  'box_apply_patch',
  'box_mkdir',
  'box_apply_edits',
]);

export const AUTO_REVIEW_LLM_FILE_TOOLS = new Set([
  'box_write_file',
  'box_edit_file',
  'box_apply_patch',
  'box_apply_edits',
]);

interface PathAccess {
  path: string;
  mode: 'read' | 'write';
  subtree: boolean;
}

interface PathNormContext {
  workspaceRoots: string[];
  agentHomeRoots: string[];
  hostWorkspaceRoot?: string;
  hostAgentHomeRoot?: string;
  hostRootsActive: boolean;
  realpathCache: Map<string, string | null | false>;
  caseInsensitive: boolean;
}

function normalizePosixLikePath(raw: string): string {
  const slashed = raw.trim().replace(/\\/g, '/');
  let norm: string;
  if (/^[A-Za-z]:\//.test(slashed)) {
    norm = `${slashed[0]!.toLowerCase()}:${path.posix.normalize(slashed.slice(2))}`;
  } else {
    norm = path.posix.normalize(slashed);
  }
  if (norm.length > 1 && !/^[a-z]:\/$/.test(norm)) {
    norm = norm.replace(/\/+$/, '') || '/';
  }
  return norm;
}

function isMissingFsEntry(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

async function pathExistsAsync(targetPath: string): Promise<boolean> {
  try {
    await fs.promises.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function resolveLongestExistingRealPathCachedAsync(
  targetPath: string,
  ctx: PathNormContext,
): Promise<string> {
  const abs = path.resolve(targetPath);
  const parts: string[] = [];
  let cur = abs;
  while (true) {
    if (ctx.realpathCache.has(cur)) {
      const cached = ctx.realpathCache.get(cur);
      if (cached === false) {
        return normalizePosixLikePath(targetPath);
      }
      if (typeof cached === 'string') {
        return parts.length > 0 ? normalizePosixLikePath(path.posix.join(cached, ...parts.reverse())) : cached;
      }
    } else {
      let st: fs.Stats | null = null;
      try {
        st = await fs.promises.lstat(cur);
      } catch (err) {
        if (!isMissingFsEntry(err)) {
          ctx.realpathCache.set(cur, false);
          return normalizePosixLikePath(targetPath);
        }
      }
      if (st) {
        try {
          const real = normalizePosixLikePath(await fs.promises.realpath(cur));
          ctx.realpathCache.set(cur, real);
          return parts.length > 0 ? normalizePosixLikePath(path.posix.join(real, ...parts.reverse())) : real;
        } catch {
          ctx.realpathCache.set(cur, false);
          return normalizePosixLikePath(targetPath);
        }
      }
      ctx.realpathCache.set(cur, null);
    }
    const parent = path.dirname(cur);
    if (parent === cur) return normalizePosixLikePath(abs);
    parts.push(path.basename(cur));
    cur = parent;
  }
}

function resolveLongestExistingRealPathCached(targetPath: string, ctx: PathNormContext): string {
  const abs = path.resolve(targetPath);
  const parts: string[] = [];
  let cur = abs;
  while (true) {
    if (ctx.realpathCache.has(cur)) {
      const cached = ctx.realpathCache.get(cur);
      if (cached === false) {
        return normalizePosixLikePath(targetPath);
      }
      if (typeof cached === 'string') {
        return parts.length > 0 ? normalizePosixLikePath(path.posix.join(cached, ...parts.reverse())) : cached;
      }
    } else {
      const st = fs.lstatSync(cur, { throwIfNoEntry: false });
      if (st) {
        try {
          const real = normalizePosixLikePath(fs.realpathSync.native(cur));
          ctx.realpathCache.set(cur, real);
          return parts.length > 0 ? normalizePosixLikePath(path.posix.join(real, ...parts.reverse())) : real;
        } catch {
          ctx.realpathCache.set(cur, false);
          return normalizePosixLikePath(targetPath);
        }
      }
      ctx.realpathCache.set(cur, null);
    }
    const parent = path.dirname(cur);
    if (parent === cur) return normalizePosixLikePath(abs);
    parts.push(path.basename(cur));
    cur = parent;
  }
}

async function buildPathNormContext(
  deps: TurnToolBatchDeps,
  speakerId: string,
  userId: string,
): Promise<PathNormContext> {
  const workspaceRoots: string[] = [];
  const agentHomeRoots: string[] = [];
  const realpathCache = new Map<string, string | null | false>();
  let caseInsensitive = process.platform === 'win32';
  let resolvedBoxKind: string | undefined;
  try {
    const resolvedBox = deps.boxManager?.resolveBoxForAgent?.(speakerId, userId);
    resolvedBoxKind = resolvedBox?.kind;
    if (resolvedBoxKind === 'host' && (process.platform === 'win32' || process.platform === 'darwin')) {
      caseInsensitive = true;
    }
  } catch {
    // mocked boxManager in unit tests
  }
  let hostWorkspaceRoot: string | undefined;
  let hostAgentHomeRoot: string | undefined;
  let hostRootsActive = resolvedBoxKind === 'host';
  try {
    const ws = deps.boxManager?.resolveHostWorkspaceForAgent?.(speakerId);
    if (!hostRootsActive && resolvedBoxKind === undefined) {
      const [wsExists, homeExists] = await Promise.all([
        ws?.workspaceRoot?.trim() ? pathExistsAsync(ws.workspaceRoot) : Promise.resolve(false),
        ws?.agentHomeDir?.trim() ? pathExistsAsync(ws.agentHomeDir) : Promise.resolve(false),
      ]);
      if (wsExists || homeExists) {
        hostRootsActive = true;
      }
    }
    const addVariants = async (raw: string | undefined, target: string[]): Promise<string | undefined> => {
      if (!raw || !raw.trim()) return undefined;
      const norm = normalizePosixLikePath(raw);
      if (norm && !target.includes(norm)) target.push(norm);
      try {
        const real = normalizePosixLikePath(await fs.promises.realpath(raw));
        if (real && !target.includes(real)) target.push(real);
        return real || norm;
      } catch {
        if (hostRootsActive) {
          const longest = await resolveLongestExistingRealPathCachedAsync(raw, {
            workspaceRoots,
            agentHomeRoots,
            hostRootsActive,
            realpathCache,
            caseInsensitive,
          });
          if (longest && !target.includes(longest)) target.push(longest);
          return longest || norm;
        }
        return norm;
      }
    };
    [hostWorkspaceRoot, hostAgentHomeRoot] = await Promise.all([
      addVariants(ws?.workspaceRoot, workspaceRoots),
      addVariants(ws?.agentHomeDir, agentHomeRoots),
    ]);
  } catch {
    // mocked boxManager in unit tests
  }
  return {
    workspaceRoots,
    agentHomeRoots,
    hostWorkspaceRoot,
    hostAgentHomeRoot,
    hostRootsActive,
    realpathCache,
    caseInsensitive,
  };
}

function collectHostCandidateForPath(raw: unknown, ctx: PathNormContext, isGlob = false): string | null {
  if (typeof raw !== 'string') return null;
  let trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\0')) return null;
  if (isGlob) {
    const slashed = trimmed.replace(/\\/g, '/');
    if (slashed.split('/').includes('..')) return null;
    const parts = slashed.split('/');
    const wildcardIdx = parts.findIndex((seg) => /[*?[\]{}]/.test(seg));
    if (wildcardIdx >= 0) {
      const prefix = parts.slice(0, wildcardIdx).join('/');
      trimmed = prefix || (slashed.startsWith('/') ? '/' : '.');
    }
  }
  const slashed = trimmed.replace(/\\/g, '/');
  if (/^[A-Za-z]:(?![/])/.test(slashed)) return null;
  let canonical: string;
  if (slashed === '.' || slashed === './') {
    canonical = '/workspace';
  } else if (slashed.startsWith('/') || /^[A-Za-z]:\//.test(slashed)) {
    canonical = normalizePosixLikePath(slashed);
  } else {
    const joined = path.posix.normalize(slashed);
    if (joined === '..' || joined.startsWith('../')) return null;
    canonical = joined === '.' ? '/workspace' : `/workspace/${joined}`;
  }
  canonical = mapRootAliases(canonical, ctx);
  if (canonical === '/workspace' && ctx.hostWorkspaceRoot) return ctx.hostWorkspaceRoot;
  if (canonical.startsWith('/workspace/') && ctx.hostWorkspaceRoot) {
    const rel = canonical.slice('/workspace/'.length);
    return ctx.hostWorkspaceRoot === '/' ? `/${rel}` : `${ctx.hostWorkspaceRoot}/${rel}`;
  }
  if (canonical === '/home/box' && ctx.hostAgentHomeRoot) return ctx.hostAgentHomeRoot;
  if (canonical.startsWith('/home/box/') && ctx.hostAgentHomeRoot) {
    const rel = canonical.slice('/home/box/'.length);
    return ctx.hostAgentHomeRoot === '/' ? `/${rel}` : `${ctx.hostAgentHomeRoot}/${rel}`;
  }
  if (
    (canonical.startsWith('/') || /^[A-Za-z]:\//.test(canonical)) &&
    canonical !== '/workspace' &&
    !canonical.startsWith('/workspace/') &&
    canonical !== '/home/box' &&
    !canonical.startsWith('/home/box/')
  ) {
    return canonical;
  }
  return null;
}

async function prewarmPathNormContext(toolCalls: readonly ToolCall[], ctx: PathNormContext): Promise<void> {
  if (!ctx.hostRootsActive || toolCalls.length === 0) return;
  const candidates = new Set<string>();
  const add = (raw: unknown, isGlob = false) => {
    const cand = collectHostCandidateForPath(raw, ctx, isGlob);
    if (cand) candidates.add(cand);
  };
  for (const tc of toolCalls) {
    const args = tc.arguments ?? {};
    switch (tc.name) {
      case 'box_write_file':
      case 'box_edit_file':
      case 'box_mkdir':
      case 'box_read_file':
        add(args.path);
        break;
      case 'box_apply_patch':
      case 'box_apply_edits':
        if (Array.isArray(args.edits)) {
          for (const edit of args.edits) {
            if (edit && typeof edit === 'object' && !Array.isArray(edit)) {
              add((edit as { path?: unknown }).path);
            }
          }
        }
        break;
      case 'box_read_files':
        if (Array.isArray(args.paths)) {
          for (const entry of args.paths) {
            add(entry, typeof entry === 'string' && /[*?]/.test(entry));
          }
        }
        break;
      case 'box_list_files':
      case 'box_grep':
        add(typeof args.path === 'string' && args.path.trim() ? args.path : '/workspace');
        break;
      case 'box_glob':
        add(typeof args.path === 'string' && args.path.trim() ? args.path : '/workspace');
        break;
    }
  }
  if (candidates.size === 0) return;
  await Promise.all([...candidates].map((c) => resolveLongestExistingRealPathCachedAsync(c, ctx)));
}

function mapRootAliases(canonical: string, ctx: PathNormContext): string {
  const cmp = (p: string) => (ctx.caseInsensitive ? p.toLowerCase() : p);
  const canonicalCmp = cmp(canonical);

  for (const wsRoot of ctx.workspaceRoots) {
    const rootCmp = cmp(wsRoot);
    if (canonicalCmp === rootCmp) {
      return '/workspace';
    }
    const prefix = rootCmp === '/' ? '/' : `${rootCmp}/`;
    if (canonicalCmp.startsWith(prefix)) {
      const sliceAt = wsRoot === '/' ? 1 : wsRoot.length + 1;
      return `/workspace/${canonical.slice(sliceAt)}`;
    }
  }
  for (const homeRoot of ctx.agentHomeRoots) {
    const rootCmp = cmp(homeRoot);
    if (canonicalCmp === rootCmp) {
      return '/home/box';
    }
    const prefix = rootCmp === '/' ? '/' : `${rootCmp}/`;
    if (canonicalCmp.startsWith(prefix)) {
      const sliceAt = homeRoot === '/' ? 1 : homeRoot.length + 1;
      return `/home/box/${canonical.slice(sliceAt)}`;
    }
  }
  return canonical;
}

function normalizeFileToolPath(raw: unknown, ctx: PathNormContext): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\0')) return null;
  const slashed = trimmed.replace(/\\/g, '/');
  if (/^[A-Za-z]:(?![/])/.test(slashed)) return null;

  let canonical: string;
  if (slashed === '.' || slashed === './') {
    canonical = '/workspace';
  } else if (slashed.startsWith('/') || /^[A-Za-z]:\//.test(slashed)) {
    canonical = normalizePosixLikePath(slashed);
  } else {
    const joined = path.posix.normalize(slashed);
    if (joined === '..' || joined.startsWith('../')) return null;
    canonical = joined === '.' ? '/workspace' : `/workspace/${joined}`;
  }

  canonical = mapRootAliases(canonical, ctx);

  if (ctx.hostRootsActive) {
    let hostCandidate: string | null = null;
    if (canonical === '/workspace' && ctx.hostWorkspaceRoot) {
      hostCandidate = ctx.hostWorkspaceRoot;
    } else if (canonical.startsWith('/workspace/') && ctx.hostWorkspaceRoot) {
      const rel = canonical.slice('/workspace/'.length);
      hostCandidate = ctx.hostWorkspaceRoot === '/' ? `/${rel}` : `${ctx.hostWorkspaceRoot}/${rel}`;
    } else if (canonical === '/home/box' && ctx.hostAgentHomeRoot) {
      hostCandidate = ctx.hostAgentHomeRoot;
    } else if (canonical.startsWith('/home/box/') && ctx.hostAgentHomeRoot) {
      const rel = canonical.slice('/home/box/'.length);
      hostCandidate = ctx.hostAgentHomeRoot === '/' ? `/${rel}` : `${ctx.hostAgentHomeRoot}/${rel}`;
    } else if (
      (canonical.startsWith('/') || /^[A-Za-z]:\//.test(canonical)) &&
      canonical !== '/workspace' &&
      !canonical.startsWith('/workspace/') &&
      canonical !== '/home/box' &&
      !canonical.startsWith('/home/box/')
    ) {
      hostCandidate = canonical;
    }
    if (hostCandidate) {
      const resolvedHost = resolveLongestExistingRealPathCached(hostCandidate, ctx);
      canonical = mapRootAliases(resolvedHost, ctx);
    }
  }

  if (canonical === '/workspace/.' || canonical === '/workspace/') return '/workspace';
  if (canonical.split('/').includes('..')) return null;
  return ctx.caseInsensitive ? canonical.toLowerCase() : canonical;
}

function globStaticPrefix(raw: unknown, ctx: PathNormContext): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const slashed = raw.trim().replace(/\\/g, '/');
  if (slashed.split('/').includes('..')) return null;
  const parts = slashed.split('/');
  const wildcardIdx = parts.findIndex((seg) => /[*?[\]{}]/.test(seg));
  if (wildcardIdx < 0) return normalizeFileToolPath(raw, ctx);
  const prefix = parts.slice(0, wildcardIdx).join('/');
  if (!prefix) return slashed.startsWith('/') ? '/' : '/workspace';
  return normalizeFileToolPath(prefix, ctx);
}

function extractToolPathAccess(
  tc: ToolCall,
  isReadOnly: boolean,
  ctx: PathNormContext,
): PathAccess[] | null {
  const args = tc.arguments ?? {};
  switch (tc.name) {
    case 'box_write_file':
    case 'box_edit_file': {
      const p = normalizeFileToolPath(args.path, ctx);
      return p ? [{ path: p, mode: 'write', subtree: false }] : null;
    }
    case 'box_mkdir': {
      const p = normalizeFileToolPath(args.path, ctx);
      return p ? [{ path: p, mode: 'write', subtree: true }] : null;
    }
    case 'box_apply_patch':
    case 'box_apply_edits': {
      if (!Array.isArray(args.edits) || args.edits.length === 0) return null;
      const seen = new Set<string>();
      const out: PathAccess[] = [];
      for (const edit of args.edits) {
        if (!edit || typeof edit !== 'object' || Array.isArray(edit)) return null;
        const p = normalizeFileToolPath((edit as { path?: unknown }).path, ctx);
        if (!p) return null;
        if (!seen.has(p)) {
          seen.add(p);
          out.push({ path: p, mode: 'write', subtree: false });
        }
      }
      return out.length > 0 ? out : null;
    }
    case 'box_read_file': {
      const p = normalizeFileToolPath(args.path, ctx);
      return p ? [{ path: p, mode: 'read', subtree: false }] : null;
    }
    case 'box_read_files': {
      if (!Array.isArray(args.paths) || args.paths.length === 0) return null;
      const out: PathAccess[] = [];
      for (const entry of args.paths) {
        if (typeof entry !== 'string' || !entry.trim()) return null;
        const hasGlob = /[*?]/.test(entry);
        const p = hasGlob ? globStaticPrefix(entry, ctx) : normalizeFileToolPath(entry, ctx);
        if (!p) return null;
        out.push({ path: p, mode: 'read', subtree: hasGlob });
      }
      return out;
    }
    case 'box_list_files':
    case 'box_grep': {
      const rawPath = typeof args.path === 'string' && args.path.trim() ? args.path : '/workspace';
      const p = normalizeFileToolPath(rawPath, ctx);
      return p ? [{ path: p, mode: 'read', subtree: true }] : null;
    }
    case 'box_glob': {
      const pattern = typeof args.pattern === 'string' ? args.pattern.trim() : '';
      if (!pattern || pattern.replace(/\\/g, '/').split('/').includes('..')) return null;
      const rawBase = typeof args.path === 'string' && args.path.trim() ? args.path : '/workspace';
      const p = normalizeFileToolPath(rawBase, ctx);
      return p ? [{ path: p, mode: 'read', subtree: true }] : null;
    }
    default:
      return isReadOnly ? [] : null;
  }
}

function pathPrefixOverlap(p1: string, p2: string): boolean {
  if (p1 === p2) return true;
  const pre1 = p1 === '/' ? '/' : `${p1}/`;
  const pre2 = p2 === '/' ? '/' : `${p2}/`;
  return p2.startsWith(pre1) || p1.startsWith(pre2);
}

function pathAccessesConflict(a: PathAccess, b: PathAccess): boolean {
  if (a.mode === 'read' && b.mode === 'read') return false;
  return pathPrefixOverlap(a.path, b.path);
}

function getGroupBatchesForDb(db: object): Map<string, Map<string, LiveGroupToolEntry>> {
  let map = ACTIVE_GROUP_TOOL_BATCHES.get(db);
  if (!map) {
    map = new Map();
    ACTIVE_GROUP_TOOL_BATCHES.set(db, map);
  }
  return map;
}

/**
 * One assistant batch. Keep the generation wait in the caller's try/finally:
 * a pivot can release that wait while a non-cooperative tool is still settling.
 * Every late callback checks both generation ownership and the composed step signal.
 */
export function createTurnToolBatch(deps: TurnToolBatchDeps, step: ToolStep) {
  const {
    conversation, speaker, requestId, userId, author, turn, stepSignal, turnState, steerHandle, turnTaskIntent,
    pendingWorkKey, messages, toolCalls, stepTools, timeoutSuspension,
    delivery, verificationTracker,
  } = step;
  const convId = conversation.id;
  const groupOwner = author ? { groupSpeakerId: author.id } : {};
  const { signal } = turn;
  const visionFrames: VisionFrame[] = [];
  const pendingApprovalMetaById = new Map<string, PendingApproval>();
  const journalTurnId = `${requestId}:step-${turnState.stepIndex}`;
  const batchPosition = (tc: ToolCall) => toolCalls.length > 1
    ? { toolBatchId: journalTurnId, toolBatchIndex: toolCalls.indexOf(tc) }
    : {};
  const releaseOrder = recordToolCallOrder(
    toolCalls.map((tc) => ({ toolCallId: tc.id, toolName: tc.name })),
  );
  const toolOutcomeOkById = new Map<string, boolean>();
  const toolOutcomeRawById = new Map<string, Record<string, unknown>>();
  const toolMessageStart = messages.length;
  const openCalls = new Map<string, TolerantTranscriptEntry>();
  const committedOutcomes = new Map<string, { tc: ToolCall; execRes: ToolExecutionResult }>();
  let interrupted = false;
  const assertStepLive = () => {
    turn.assertLive();
    stepSignal.throwIfAborted();
  };

  const groupBatches = getGroupBatchesForDb(deps.db as object);
  const batchOwnerTag = `batch:${speaker.id}:${requestId}:${turnState.stepIndex}`;
  const isTrustedReadOnly = (tc: ToolCall) =>
    stepTools.isTrustedReadOnly ? stepTools.isTrustedReadOnly(tc) : stepTools.isReadOnly(tc);

  let batchDisposed = false;
  let anyPublishedToGroup = false;
  let lastProgressPublishAtMs = 0;
  let pendingProgress: { tc: ToolCall; toolDetail: string; semanticLabel: string } | null = null;
  let progressFlushTimer: ReturnType<typeof setTimeout> | undefined;
  const pendingClearedGroupKeys = new Set<string>();
  let pendingGroupRemovedAny = false;
  let groupClearMicrotaskScheduled = false;
  let groupClearTimer: ReturnType<typeof setTimeout> | undefined;

  function clearGroupCallEntries(removedKeys: ReadonlySet<string>, preRemovedAny = false): void {
    if (steerHandle || !deps.db.db.open || removedKeys.size === 0) return;
    const convMap = groupBatches.get(convId);
    let removedAny = preRemovedAny;
    if (convMap) {
      for (const k of removedKeys) {
        if (convMap.delete(k)) removedAny = true;
      }
      if (convMap.size === 0) groupBatches.delete(convId);
    }
    const remainingSibling = convMap && convMap.size > 0
      ? Array.from(convMap.values()).pop()
      : undefined;
    const res = patchAgentActiveProgress(deps, {
      agentId: convId,
      ownerUserId: conversation.ownerUserId,
      mutate: (_cur, curAp) => {
        const curLive = curAp?.liveStep as { ownerTag?: unknown } | undefined;
        const curOwnerTag = typeof curLive?.ownerTag === 'string' ? curLive.ownerTag : '';
        const ownedCurrent = curOwnerTag ? removedKeys.has(curOwnerTag) : false;
        if (!removedAny && !ownedCurrent) return null;
        if (remainingSibling) {
          if (!curAp || (!ownedCurrent && curLive)) return null;
          const nextLive: ActiveProgressLiveStep = {
            ownerTag: remainingSibling.ownerTag,
            stepIndex: remainingSibling.stepIndex,
            toolName: remainingSibling.toolName,
            ...(remainingSibling.detail ? { detail: remainingSibling.detail } : {}),
            startedAtMs: remainingSibling.startedAtMs,
          };
          if (!ownedCurrent && isIncomingLiveStepStale(curLive, nextLive)) return null;
          return {
            activeProgress: {
              ...curAp,
              currentStep:
                curAp.kind === 'needs_you' && typeof curAp.currentStep === 'string' && curAp.currentStep
                  ? curAp.currentStep
                  : remainingSibling.semanticLabel,
              liveStep: nextLive,
            },
            recompute: true,
            publish: true,
          };
        }
        if (ownedCurrent && curAp) {
          const cleaned = { ...curAp };
          delete cleaned.liveStep;
          return { activeProgress: cleaned, recompute: true, publish: true };
        }
        return null;
      },
    });
    if (res && remainingSibling && res.recomputed !== undefined) {
      lastProgressPublishAtMs = Date.now();
    }
  }

  function flushGroupCallClears(): void {
    if (groupClearTimer) {
      clearTimeout(groupClearTimer);
      groupClearTimer = undefined;
    }
    if (pendingClearedGroupKeys.size === 0) return;
    const keys = new Set(pendingClearedGroupKeys);
    const preRemoved = pendingGroupRemovedAny;
    pendingClearedGroupKeys.clear();
    pendingGroupRemovedAny = false;
    clearGroupCallEntries(keys, preRemoved);
  }

  function scheduleGroupCallClear(callKey: string): void {
    if (steerHandle || !deps.db.db.open) return;
    const convMap = groupBatches.get(convId);
    if (convMap) {
      if (convMap.delete(callKey)) pendingGroupRemovedAny = true;
      if (convMap.size === 0) groupBatches.delete(convId);
    }
    pendingClearedGroupKeys.add(callKey);
    if (batchDisposed) {
      flushGroupCallClears();
      return;
    }
    if (toolCalls.length <= 1) {
      if (!groupClearMicrotaskScheduled) {
        groupClearMicrotaskScheduled = true;
        queueMicrotask(() => {
          groupClearMicrotaskScheduled = false;
          flushGroupCallClears();
        });
      }
      return;
    }
    if (!groupClearTimer) {
      groupClearTimer = setTimeout(() => {
        groupClearTimer = undefined;
        flushGroupCallClears();
      }, ACTIVE_PROGRESS_COALESCE_MS);
      groupClearTimer.unref?.();
    }
  }

  function flushActiveProgressNow(
    tc: ToolCall,
    toolDetail: string,
    semanticLabel: string,
    resolvedTitleOverride?: string,
    startedAtMsOverride?: number,
  ): void {
    lastProgressPublishAtMs = Date.now();
    if (!steerHandle) {
      if (groupClearTimer) {
        clearTimeout(groupClearTimer);
        groupClearTimer = undefined;
      }
      // Earlier finished calls in this batch are already removed from convMap and superseded as liveStep owner.
      pendingClearedGroupKeys.clear();
      pendingGroupRemovedAny = false;
    }
    patchAgentActiveProgress(deps, {
      agentId: convId,
      ownerUserId: conversation.ownerUserId,
      requireRunning: true,
      mutate: (_curForProg, curAp) => {
        const prevAp = curAp ?? {};
        const runningWorkers = (deps.db.getLiveWorkersForAgent?.(convId) ?? []).length;
        const runningJobs = (deps.db.getLiveBackgroundJobsForAgent?.(convId) ?? []).filter(
          (j) => j.status === 'running',
        ).length;
        const hasBg = runningWorkers + runningJobs > 0;
        const prevKind = typeof prevAp.kind === 'string' ? prevAp.kind : undefined;
        const nextKind =
          prevKind === 'needs_you' || prevKind === 'workers' || prevKind === 'goal'
            ? prevKind
            : hasBg
              ? 'workers'
              : 'live_step';
        const GENERIC_TITLES = new Set([
          'Working',
          '处理中',
          '执行操作',
          '执行命令',
          '运行脚本',
          '分析与处理数据',
        ]);
        const prevTitle = typeof prevAp.title === 'string' ? prevAp.title.trim() : '';
        const resolvedTitle =
          resolvedTitleOverride ??
          ((prevAp.goalStatus === 'active' &&
          typeof prevAp.goalObjective === 'string' &&
          prevAp.goalObjective.trim()
            ? summarizeTaskIntent(prevAp.goalObjective, 44) || prevAp.goalObjective.trim()
            : '') ||
            ((prevAp.planStatus === 'planning' || prevAp.planStatus === 'awaiting_approval') &&
            typeof prevAp.planTitle === 'string' &&
            prevAp.planTitle.trim()
              ? prevAp.planTitle.trim()
              : '') ||
            turnTaskIntent ||
            (prevTitle && !GENERIC_TITLES.has(prevTitle) ? prevTitle : '') ||
            semanticLabel);
        const callKey = `${batchOwnerTag}:${tc.id}`;
        const existingGroupEntry = !steerHandle ? groupBatches.get(convId)?.get(callKey) : undefined;
        const nextLiveStep: ActiveProgressLiveStep = {
          ...(!steerHandle ? { ownerTag: callKey } : {}),
          stepIndex: turnState.stepIndex + 1,
          toolName: tc.name,
          ...(toolDetail ? { detail: toolDetail } : {}),
          startedAtMs: startedAtMsOverride ?? existingGroupEntry?.startedAtMs ?? Date.now(),
        };
        if (isIncomingLiveStepStale(prevAp.liveStep, nextLiveStep)) {
          return null;
        }
        const preserveBlockedText = prevKind === 'needs_you';
        const nextCurrentStep =
          preserveBlockedText && typeof prevAp.currentStep === 'string' && prevAp.currentStep
            ? prevAp.currentStep
            : semanticLabel;
        const nextSummary =
          preserveBlockedText && typeof prevAp.summary === 'string' && prevAp.summary
            ? prevAp.summary
            : resolvedTitle || semanticLabel;
        return {
          activeProgress: {
            ...prevAp,
            phase: prevKind === 'needs_you' ? 'blocked' : 'working',
            kind: nextKind,
            lane: hasBg ? 'hybrid' : 'main',
            runningWorkers,
            ...(runningJobs > 0 ? { runningJobs } : {}),
            title: resolvedTitle,
            currentStep: nextCurrentStep,
            summary: nextSummary,
            liveStep: nextLiveStep,
          },
          publish: true,
        };
      },
    });
  }

  function flushPendingProgressIfLive(): void {
    if (batchDisposed || !pendingProgress) return;
    try {
      assertStepLive();
    } catch {
      pendingProgress = null;
      return;
    }
    if (progressFlushTimer) {
      clearTimeout(progressFlushTimer);
      progressFlushTimer = undefined;
    }
    const next = pendingProgress;
    pendingProgress = null;
    flushActiveProgressNow(next.tc, next.toolDetail, next.semanticLabel);
  }

  function publishActiveProgress(tc: ToolCall, toolDetail: string, semanticLabel: string): void {
    if (!steerHandle) {
      anyPublishedToGroup = true;
      const callKey = `${batchOwnerTag}:${tc.id}`;
      let convMap = groupBatches.get(convId);
      if (!convMap) {
        convMap = new Map();
        groupBatches.set(convId, convMap);
      }
      convMap.set(callKey, {
        ownerTag: callKey,
        stepIndex: turnState.stepIndex + 1,
        toolName: tc.name,
        ...(toolDetail ? { detail: toolDetail } : {}),
        title: turnTaskIntent || semanticLabel,
        semanticLabel,
        startedAtMs: Date.now(),
      });
    }

    if (toolCalls.length <= 1 || lastProgressPublishAtMs === 0) {
      flushActiveProgressNow(tc, toolDetail, semanticLabel);
      return;
    }

    pendingProgress = { tc, toolDetail, semanticLabel };
    const elapsed = Date.now() - lastProgressPublishAtMs;
    if (elapsed >= ACTIVE_PROGRESS_COALESCE_MS) {
      flushPendingProgressIfLive();
      return;
    }
    if (!progressFlushTimer) {
      progressFlushTimer = setTimeout(() => {
        progressFlushTimer = undefined;
        flushPendingProgressIfLive();
      }, Math.max(1, ACTIVE_PROGRESS_COALESCE_MS - elapsed));
      progressFlushTimer.unref?.();
    }
  }

  async function executeOne(tc: ToolCall): Promise<ToolBatchStepResult<ToolOutcomePayload>> {
    assertStepLive();
    const doneOrder = await awaitToolCallTurn(tc.id, stepSignal);
    try {
      assertStepLive();
      if (tc.name === 'emit_user_form' || tc.name === 'emit_widget') {
        return { status: 'paused', kind: tc.name === 'emit_widget' ? 'widget' : 'user-form' };
      }

      if (isToolDeniedByRolePolicy(tc.name, step.role, step.automationRun, tc.arguments)) {
        const denyReason = 'Tool not available in automation runs';
        deps.connectors?.recordAudit({
          agentId: speaker.id,
          requestId,
          toolName: tc.name,
          command: JSON.stringify(tc.arguments),
          decision: 'deny',
          reason: `${denyReason} (role policy)`,
        });
        deps.db.recordSecurityAudit({
          eventType: 'automation.tool_denied',
          actorUserId: userId,
          targetId: speaker.id,
          outcome: 'deny',
          detail: {
            toolName: tc.name,
            requestId,
            automationId: step.automationRun?.automationId ?? null,
            automationName: step.automationRun?.automationName ?? null,
          },
        });
        return {
          status: 'completed',
          outcome: {
            toolCall: tc,
            index: 0,
            result: {
              kind: 'blocked',
              reason: denyReason,
              output: { error: denyReason, blockedByRolePolicy: true },
            },
            isError: true,
            classification: 'permission',
          },
        };
      }

      let review = stepTools.checkAutoReview(tc);
      let reviewMeta: ReviewMetadata | undefined;
      const isWorkspaceDirChange =
        (tc.name === 'CreateAgent' || tc.name === 'UpdateAgent') &&
        Object.prototype.hasOwnProperty.call(tc.arguments, 'workspaceDir') &&
        tc.arguments.workspaceDir !== undefined;
      const isAnomalousInstructionsChange =
        (tc.name === 'CreateAgent' || tc.name === 'UpdateAgent' || tc.name === 'UpdateProfile') &&
        detectAnomalousInstructions(tc.arguments?.instructions) !== null;
      const automationRun = step.automationRun;
      const unattendedPolicy = automationRun?.unattendedPolicy ?? 'ask';
      if (
        review.required &&
        !review.blocked &&
        automationRun &&
        tc.name !== 'request_approval' &&
        !isWorkspaceDirChange &&
        !isAnomalousInstructionsChange
      ) {
        if (unattendedPolicy === 'allow-read-only') {
          const isReadOnlyCall =
            isTrustedReadOnly(tc) ||
            ((tc.name === 'box_exec' || tc.name === 'await_shell') &&
              isReadOnlyBoxCommand(String(tc.arguments?.command ?? '')));
          if (isReadOnlyCall) {
            review = { ...review, required: false };
            deps.connectors?.recordAudit({
              agentId: speaker.id,
              requestId,
              toolName: tc.name,
              command: JSON.stringify(tc.arguments),
              decision: 'allow',
              reason: `Allowed by routine unattendedPolicy (allow-read-only: ${automationRun.automationName})`,
            });
          }
        } else if (unattendedPolicy === 'allow-all') {
          const ownerRole: 'admin' | 'member' =
            automationRun.ownerRole === 'admin' || automationRun.ownerRole === 'member'
              ? automationRun.ownerRole
              : deps.db.getUserById(automationRun.ownerUserId ?? userId)?.role === 'admin'
                ? 'admin'
                : 'member';
          if (ownerRole === 'admin') {
            review = { ...review, required: false };
            deps.connectors?.recordAudit({
              agentId: speaker.id,
              requestId,
              toolName: tc.name,
              command: JSON.stringify(tc.arguments),
              decision: 'allow',
              reason: `Allowed by admin routine unattendedPolicy (allow-all: ${automationRun.automationName})`,
            });
          } else {
            const exclusion = stepTools.getMemberAllowAllExclusion
              ? stepTools.getMemberAllowAllExclusion(tc)
              : 'privileged or shared tool';
            if (!exclusion) {
              review = { ...review, required: false };
              deps.connectors?.recordAudit({
                agentId: speaker.id,
                requestId,
                toolName: tc.name,
                command: JSON.stringify(tc.arguments),
                decision: 'allow',
                reason: `Allowed by owner routine unattendedPolicy (allow-all, personal/standard tools only: ${automationRun.automationName})`,
              });
            } else {
              const baseReason = review.reason ? `${review.reason}. ` : '';
              review = {
                ...review,
                reason: `${baseReason}Routine uses owner allow-all (personal & standard tools only); ${exclusion} still requires manual confirmation.`,
              };
              deps.connectors?.recordAudit({
                agentId: speaker.id,
                requestId,
                toolName: tc.name,
                command: JSON.stringify(tc.arguments),
                decision: 'ask',
                reason: `Not auto-allowed by owner routine unattendedPolicy (allow-all, personal/standard tools only; ${exclusion}: ${automationRun.automationName})`,
              });
            }
          }
        }
      }
      const isReadOnlyBoxGui =
        tc.name === 'box_gui_action' &&
        !Array.isArray(tc.arguments?.actions) &&
        ['screen', 'windows', 'active_window', 'ui_tree'].includes(String(tc.arguments?.action ?? ''));
      if (
        !review.required &&
        !review.blocked &&
        (tc.name === 'box_exec' ||
          tc.name === 'await_shell' ||
          AUTO_REVIEW_LLM_FILE_TOOLS.has(tc.name) ||
          (tc.name === 'box_gui_action' && !isReadOnlyBoxGui))
      ) {
        const llmReview = await withToolExecutionTimeoutSuspended(timeoutSuspension, () =>
          classifyAutoReviewAction({
            db: deps.db,
            connectors: deps.connectors,
            router: deps.router,
            agentId: speaker.id,
            userId,
            toolName: tc.name,
            args: tc.arguments,
            signal: stepSignal,
            cache: deps.autoReviewCache,
          }),
        );
        assertStepLive();
        if (llmReview.decision === 'block') {
          review = {
            required: false,
            blocked: true,
            approvalType: 'auto-review-approval',
            actionSignature: '',
            reason: llmReview.reason,
          };
        } else if (llmReview.source === 'heuristic' || llmReview.source === 'llm') {
          review = {
            required: llmReview.decision === 'ask',
            blocked: false,
            approvalType: 'auto-review-approval',
            actionSignature: buildActionSignature(tc.name, tc.arguments),
            reason: llmReview.reason,
          };
          reviewMeta = {
            ...(llmReview.blockedEffect ? { blockedEffect: llmReview.blockedEffect } : {}),
            ...(llmReview.actionDescription ? { actionDescription: llmReview.actionDescription } : {}),
            ...(llmReview.proposedAllowRule ? { proposedAllowRule: llmReview.proposedAllowRule } : {}),
            ...(llmReview.proposedAllowRuleReplaces
              ? { proposedAllowRuleReplaces: llmReview.proposedAllowRuleReplaces }
              : {}),
            ...(llmReview.appliedRules && llmReview.appliedRules.length > 0
              ? { appliedRules: llmReview.appliedRules }
              : {}),
          };
        }
      }

      // Path-access approval runs AFTER auto-review, so a blocked/high-risk
      // command can never be downgraded to a plain path-access prompt.
      if (!review.required && !review.blocked) {
        const pathReview = pathAccessApprovalReview(deps, speaker.id, userId, tc.name, tc.arguments);
        if (pathReview) review = pathReview;
      }

      if (review.blocked) {
        return {
          status: 'completed',
          outcome: {
            toolCall: tc,
            index: 0,
            result: { kind: 'blocked', reason: review.reason ?? 'Blocked' },
            isError: true,
            classification: 'permission',
          },
        };
      }

      if (review.required) {
        if (step.approvalExpiredFallback || automationRun?.unattendedPolicy === 'skip') {
          const skipReason = step.approvalExpiredFallback
            ? `Approval already expired during routine "${automationRun?.automationName ?? 'Routine'}"; skipping "${tc.name}" without re-prompting.`
            : `Approval required for "${tc.name}", skipped under unattended automation policy (unattendedPolicy="skip", routine: "${automationRun!.automationName}").`;
          return {
            status: 'completed',
            outcome: {
              toolCall: tc,
              index: 0,
              result: {
                kind: 'blocked',
                reason: skipReason,
                output: {
                  error: skipReason,
                  skippedByUnattendedPolicy: !step.approvalExpiredFallback,
                  approvalExpiredFallback: Boolean(step.approvalExpiredFallback),
                  requiresApproval: true,
                  routineName: automationRun?.automationName,
                  originalReason: review.reason ?? 'Requires approval',
                },
              },
              isError: true,
              classification: 'permission',
            },
          };
        }
        if (!isTrustedReadOnly(tc)) {
          try {
            const prior = await deps.toolJournal.run({
              conversationId: convId,
              turnId: journalTurnId,
              toolCallId: tc.id,
              toolName: tc.name,
              args: tc.arguments,
              isDeferred: (e) => e instanceof DeferredInteractionPauseError,
              execute: async () => {
                throw new DeferredInteractionPauseError({
                  kind: 'approval', pausedToolCallId: tc.id,
                });
              },
            });
            if (prior.status === 'unknown') {
              return {
                status: 'completed',
                outcome: {
                  toolCall: tc, index: 0, isError: true, classification: 'unknown',
                  result: { kind: 'blocked', reason: prior.value.message, output: {
                    error: prior.value.message, executionStatus: 'unknown', automaticReplayBlocked: true,
                  } },
                },
              };
            }
          } catch (err) {
            if (err instanceof ToolJournalPersistenceError) {
              return {
                status: 'completed',
                outcome: {
                  toolCall: tc, index: 0, isError: true, classification: 'environment',
                  result: { kind: 'blocked', reason: err.message, output: journalFailure(err) },
                },
              };
            }
            if (!(err instanceof DeferredInteractionPauseError)) throw err;
          }
        }
        assertStepLive();
        const now = Date.now();
        pendingApprovalMetaById.set(tc.id, {
          cardId: `apr-${uuid().slice(0, 12)}`,
          tc,
          approvalType: review.approvalType,
          actionSignature: review.actionSignature,
          reason: review.reason ?? String(tc.arguments.reason ?? ''),
          expiresAtMs: computeAutomationApprovalExpiresAtMs(now, automationRun),
          now,
          ...(reviewMeta ?? {}),
        });
        return { status: 'paused', kind: 'approval' };
      }

      const tcEntry = deps.db.appendTranscriptEntry(convId, {
        kind: 'tool-call',
        ...groupOwner,
        id: `tc-${uuid().slice(0, 12)}`,
        toolCallId: tc.id,
        ...batchPosition(tc),
        name: tc.name,
        input: tc.arguments,
        status: 'running',
        requestId,
        timestampMs: Date.now(),
      });
      openCalls.set(tc.id, tcEntry);
      deps.bus.publish(
        'transcript',
        { type: 'appended', agentId: convId, entry: tcEntry },
        { ownerUserId: conversation.ownerUserId, agentId: convId },
      );
      assertStepLive();

      const toolAbort = new AbortController();
      const onStepAbort = () => {
        if (!toolAbort.signal.aborted) {
          toolAbort.abort(stepSignal.reason);
        }
      };
      if (stepSignal.aborted) {
        onStepAbort();
      } else {
        stepSignal.addEventListener('abort', onStepAbort, { once: true });
      }
      const toolDetail = summarizeToolDetail(tc.name, tc.arguments);
      const semanticLabel = formatSemanticToolStep(tc.name, toolDetail, 'zh', tc.arguments);
      const liveStepDetail = formatUserFacingLiveStepDetail(
        tc.name,
        tc.arguments,
        toolDetail,
        semanticLabel,
        'zh',
      );
      if (steerHandle) {
        deps.turnSteer.setActiveTool(convId, steerHandle, {
          toolCallId: tc.id,
          toolName: tc.name,
          ...(liveStepDetail ? { detail: liveStepDetail } : {}),
          label: semanticLabel,
          startedAtMs: Date.now(),
          stepIndex: turnState.stepIndex + 1,
          cancel: () => {
            if (toolAbort.signal.aborted) return false;
            toolAbort.abort(new Error('Interrupted by user mid-turn directive'));
            return true;
          },
        });
      }
      publishActiveProgress(tc, liveStepDetail, semanticLabel);

      let execRes: ToolExecutionResult;
      try {
        assertStepLive();
        if (!isTrustedReadOnly(tc)) {
          execRes = await journaledToolResult(deps.toolJournal.run<ToolExecutionResult>({
            conversationId: convId,
            turnId: journalTurnId,
            toolCallId: tc.id,
            toolName: tc.name,
            args: tc.arguments,
            signal: toolAbort.signal,
            execute: () => stepTools.executeApproved(tc, toolAbort.signal),
          }), () => toolAbort.signal.aborted && !signal.aborted && !stepSignal.aborted);
        } else {
          execRes = await stepTools.read(tc, toolAbort.signal);
        }
      } catch (err) {
        if (toolAbort.signal.aborted && !signal.aborted && !stepSignal.aborted) {
          execRes = {
            output: {
              ok: false,
              cancelledByUserSteer: true,
              error:
                'This tool call was interrupted immediately because the user sent a stop/redirect directive. Read the user message next and adjust your approach.',
            },
            isError: true,
          };
        } else if (
          (err instanceof Error && err.name === 'AbortError') ||
          err instanceof DeferredInteractionPauseError
        ) {
          throw err;
        } else {
          execRes = {
            output: {
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            },
            isError: true,
          };
        }
      } finally {
        stepSignal.removeEventListener('abort', onStepAbort);
        if (pendingProgress?.tc.id === tc.id) {
          pendingProgress = null;
        }
        if (steerHandle) {
          deps.turnSteer.clearActiveTool(convId, steerHandle, tc.id);
        } else {
          scheduleGroupCallClear(`${batchOwnerTag}:${tc.id}`);
        }
      }
      return {
        status: 'completed',
        outcome: {
          toolCall: tc,
          index: 0,
          result: { kind: 'executed', tcEntry, execRes },
          isError: Boolean(execRes.isError),
          classification: execRes.isError ? 'unknown' : 'none',
        },
      };
    } finally {
      doneOrder();
    }
  }

  async function prepareOutcome(outcome: ExecutedToolOutcome<ToolOutcomePayload>): Promise<void> {
    if (outcome.result.kind !== 'executed' || interrupted || stepSignal.aborted) return;
    const { execRes } = outcome.result;
    const tc = outcome.toolCall;
    const [, cappedContent] = await Promise.all([
      deps.prewarmHeicForToolResult?.(execRes),
      capToolResultContentAsync(execRes.output, {
        spillStore: deps.toolSpills,
        agentId: convId,
        toolName: tc.name,
        isError: Boolean(execRes.isError),
        signal: stepSignal,
        compress: deps.compressToolResult,
      }),
    ]);
    outcome.result.prepared = { prewarmed: true, cappedContent };
  }

  async function onOutcome(outcome: ExecutedToolOutcome<ToolOutcomePayload>): Promise<void> {
    assertStepLive();
    const tc = outcome.toolCall;
    if (outcome.result.kind === 'blocked') {
      const tcEntry = deps.db.appendTranscriptEntry(convId, {
        kind: 'tool-call',
        ...groupOwner,
        id: `tc-${uuid().slice(0, 12)}`,
        toolCallId: tc.id,
        ...batchPosition(tc),
        name: tc.name,
        input: tc.arguments,
        status: 'error',
        requestId,
        timestampMs: Date.now(),
      });
      const trEntry = deps.db.appendTranscriptEntry(convId, {
        kind: 'tool-result',
        ...groupOwner,
        id: `tr-${uuid().slice(0, 12)}`,
        toolCallId: tc.id,
        output: outcome.result.output ?? { error: outcome.result.reason },
        isError: true,
        requestId,
        timestampMs: Date.now(),
      });
      deps.bus.publish(
        'transcript',
        { type: 'appended', agentId: convId, entry: tcEntry },
        { ownerUserId: conversation.ownerUserId, agentId: convId },
      );
      deps.bus.publish(
        'transcript',
        { type: 'appended', agentId: convId, entry: trEntry },
        { ownerUserId: conversation.ownerUserId, agentId: convId },
      );
      messages.push({
        role: 'tool',
        toolCallId: tc.id,
        name: tc.name,
        content: capToolResultContent(outcome.result.output ?? { error: outcome.result.reason }),
        isError: true,
      });
      return;
    }

    const { tcEntry, execRes } = outcome.result;
    toolOutcomeOkById.set(tc.id, !execRes.isError);
    if (execRes.output && typeof execRes.output === 'object' && !Array.isArray(execRes.output)) {
      toolOutcomeRawById.set(tc.id, execRes.output as Record<string, unknown>);
    }
    const tcDone = deps.db.updateTranscriptEntry(convId, {
      ...tcEntry,
      status: execRes.isError ? 'error' : 'done',
    });
    const trEntry = deps.db.appendTranscriptEntry(convId, {
      kind: 'tool-result',
      ...groupOwner,
      id: `tr-${uuid().slice(0, 12)}`,
      toolCallId: tc.id,
      output: execRes.output as Record<string, unknown>,
      isError: Boolean(execRes.isError),
      requestId,
      timestampMs: Date.now(),
    });
    if (tc.name === 'ToolSearch' && !execRes.isError) {
      const names = toolOutcomeRawById.get(tc.id)?.activated;
      if (Array.isArray(names)) {
        if (step.onActivateDeferredTools) {
          step.onActivateDeferredTools(names);
        } else {
          deps.history.activateDeferredTools(convId, names, speaker.id !== convId ? speaker.id : undefined);
        }
      }
    }
    openCalls.delete(tc.id);
    // Record committed DB outcome & synchronous state updates before any async hooks so a late
    // stepSignal abort/pivot never leaves DB transcript and in-memory messages out of sync.
    committedOutcomes.set(tc.id, { tc, execRes });
    delivery.recordToolResult(tc, execRes);
    deps.workingState.observeToolOutcome(
      convId,
      tc.name,
      tc.arguments,
      Boolean(execRes.isError),
      execRes.output,
      speaker.id !== convId ? speaker.id : undefined,
    );
    verificationTracker.recordToolCall(tc.name, tc.arguments, Boolean(execRes.isError));
    deps.bus.publish(
      'transcript',
      { type: 'updated', agentId: convId, entry: tcDone },
      { ownerUserId: conversation.ownerUserId, agentId: convId },
    );
    deps.bus.publish(
      'transcript',
      { type: 'appended', agentId: convId, entry: trEntry },
      { ownerUserId: conversation.ownerUserId, agentId: convId },
    );
    assertStepLive();
    if (pendingWorkKey) {
      deps.pendingWorkLedger.updateTurnProgress(pendingWorkKey, {
        lastActivity: tc.name,
        toolCallCount: step.toolCallCount,
      });
    }

    const prepared = outcome.result.prepared;
    await Promise.all([
      deps.publishToolArtifacts(convId, conversation.ownerUserId, requestId, execRes, author, stepSignal),
      prepared?.prewarmed ? undefined : deps.prewarmHeicForToolResult?.(execRes),
    ]);
    if (interrupted) return;
    assertStepLive();
    const collectedVision = deps.collectVisionFrames(execRes);
    if (collectedVision.length > 0) {
      visionFrames.push(...collectedVision);
    }

    const cappedLiveToolOut =
      prepared?.cappedContent ??
      (await capToolResultContentAsync(execRes.output, {
        spillStore: deps.toolSpills,
        agentId: convId,
        toolName: tc.name,
        isError: Boolean(execRes.isError),
        signal: stepSignal,
        compress: deps.compressToolResult,
      }));
    if (interrupted) return;
    assertStepLive();
    messages.push({
      role: 'tool',
      toolCallId: tc.id,
      name: tc.name,
      content: cappedLiveToolOut,
      isError: execRes.isError,
    });
  }

  function interrupt(pivoted: boolean): void {
    interrupted = true;
    // Close already published calls without ever observing their late result.
    // A pivot continues this conversation, so give the model a well-formed
    // tool response for every remaining sibling, including unstarted calls.
    const receipt = interruptedToolReceipt(pivoted);
    for (const [toolCallId, entry] of openCalls) {
      if (steerHandle) deps.turnSteer.clearActiveTool(convId, steerHandle, toolCallId);
      deps.results.closeInterruptedCall(convId, conversation.ownerUserId, requestId, toolCallId, entry, receipt);
    }
    if (signal.aborted || !pivoted) return;
    const answered = new Set(messages.slice(toolMessageStart).flatMap((m) => m.role === 'tool' ? [m.toolCallId] : []));
    for (const tc of toolCalls) {
      if (answered.has(tc.id)) continue;
      const committed = committedOutcomes.get(tc.id);
      if (committed) {
        messages.push({
          role: 'tool',
          toolCallId: tc.id,
          name: tc.name,
          content: capToolResultContent(committed.execRes.output),
          isError: committed.execRes.isError,
        });
      } else {
        messages.push({ role: 'tool', toolCallId: tc.id, name: tc.name, content: JSON.stringify(receipt), isError: true });
      }
    }
  }

  function mightRequireAutoReviewPause(tc: ToolCall): boolean {
    if (!AUTO_REVIEW_LLM_FILE_TOOLS.has(tc.name)) return false;
    try {
      const settings = deps.db?.getHostSettings?.(userId);
      const instr = settings?.autoReviewInstructions;
      if (!instr?.isEnabled) return false;
      const allowLen = Array.isArray(instr.allowInstructions) ? instr.allowInstructions.length : 0;
      const blockLen = Array.isArray(instr.blockInstructions) ? instr.blockInstructions.length : 0;
      if (allowLen === 0 && blockLen === 0) return false;
      if (deps.router?.isDemoForced?.() || !deps.router?.hasRealConfiguredKey?.()) return false;
      return true;
    } catch {
      return false;
    }
  }

  return {
    visionFrames, toolOutcomeOkById, toolOutcomeRawById, assertStepLive, interrupt,
    run: () => turn.waitForTools(stepSignal, async () => {
      const pathNormCtx = await buildPathNormContext(deps, speaker.id, userId);
      await prewarmPathNormContext(toolCalls, pathNormCtx);
      return executeToolBatch<ToolOutcomePayload>(toolCalls, {
        maxConcurrency: 8,
        isConcurrentSafe: (tc) => {
          const readOnly = isTrustedReadOnly(tc);
          const disjointMutating = !readOnly && CONCURRENT_MUTATING_FILE_TOOLS.has(tc.name);
          if (!readOnly && !disjointMutating) return false;
          if (isToolDeniedByRolePolicy(tc.name, step.role, step.automationRun)) return false;
          const pre = stepTools.checkAutoReview(tc);
          if (pre.required || pre.blocked) return false;
          if (pathAccessApprovalReview(deps, speaker.id, userId, tc.name, tc.arguments)) return false;
          if (disjointMutating) {
            if (mightRequireAutoReviewPause(tc)) return false;
            const access = extractToolPathAccess(tc, false, pathNormCtx);
            if (!access || access.length === 0) return false;
          }
          return true;
        },
        canShareConcurrentBatch: (batch, candidate) => {
          const candReadOnly = isTrustedReadOnly(candidate);
          if (candReadOnly && batch.every((existing) => isTrustedReadOnly(existing))) {
            return true;
          }
          const candAccess = extractToolPathAccess(candidate, candReadOnly, pathNormCtx);
          if (candAccess === null) return false;
          if (!candReadOnly && candAccess.length === 0) return false;
          for (const existing of batch) {
            const exReadOnly = isTrustedReadOnly(existing);
            const exAccess = extractToolPathAccess(existing, exReadOnly, pathNormCtx);
            if (exAccess === null) return false;
            for (const a of exAccess) {
              for (const b of candAccess) {
                if (pathAccessesConflict(a, b)) return false;
              }
            }
          }
          return true;
        },
        executeOne,
        prepareOutcome,
        onOutcome,
      });
    }),
    dispose() {
      batchDisposed = true;
      if (progressFlushTimer) {
        clearTimeout(progressFlushTimer);
        progressFlushTimer = undefined;
      }
      if (groupClearTimer) {
        clearTimeout(groupClearTimer);
        groupClearTimer = undefined;
      }
      pendingProgress = null;
      stepTools.discardAll();
      for (const tc of toolCalls) {
        releaseOrder(tc.id);
      }
      if (!steerHandle && anyPublishedToGroup) {
        for (const tc of toolCalls) {
          pendingClearedGroupKeys.add(`${batchOwnerTag}:${tc.id}`);
        }
        flushGroupCallClears();
      }
    },
    pause(result: Extract<TurnToolResult, { paused: true }>) {
      pauseToolBatch(deps, step, result, journalTurnId, pendingApprovalMetaById);
    },
  };
}
