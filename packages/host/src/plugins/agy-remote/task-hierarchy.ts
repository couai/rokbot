import type { AgyConnectRpcFn } from '../agy-remote-client.js';
import { compactSummary } from '../agy-remote-client/formatting.js';

export interface AgyConversationHierarchy {
  parentConversationId?: string;
  rootConversationId?: string;
}

export interface RunningNonDaemonStepsResult {
  count: number;
  labels: string[];
}

export interface MainTaskActiveSubtasksResult {
  hasActiveSubtasks: boolean;
  activeChildCount: number;
  activeBgStepCount: number;
  detail?: string;
}

const NON_TOOL_STEP_TYPES = new Set([
  'CORTEX_STEP_TYPE_USER_INPUT',
  'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
  'CORTEX_STEP_TYPE_SYSTEM_MESSAGE',
  'CORTEX_STEP_TYPE_CHECKPOINT',
  'CORTEX_STEP_TYPE_EPHEMERAL_MESSAGE',
]);

const DAEMON_JSON_RE = /"[Ii]sDaemon"\s*:\s*true\b/;

function nonEmptyString(value: unknown): string {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

export function extractHierarchyFromObject(obj?: Record<string, unknown>): AgyConversationHierarchy {
  if (!obj || typeof obj !== 'object') return {};
  const meta =
    obj.metadata && typeof obj.metadata === 'object' ? (obj.metadata as Record<string, unknown>) : undefined;
  const parentConversationId =
    nonEmptyString(obj.parentConversationId) ||
    nonEmptyString(obj.parentCascadeId) ||
    nonEmptyString(obj.parentTrajectoryId) ||
    nonEmptyString(meta?.parentConversationId);
  const rootConversationId =
    nonEmptyString(obj.rootConversationId) ||
    nonEmptyString(obj.rootCascadeId) ||
    nonEmptyString(meta?.rootConversationId);
  return {
    ...(parentConversationId ? { parentConversationId } : {}),
    ...(rootConversationId ? { rootConversationId } : {}),
  };
}

export function isChildConversation(
  conversationId: string,
  meta?: AgyConversationHierarchy,
): boolean {
  const cleanId = conversationId.trim();
  if (!meta) return false;
  if (meta.parentConversationId && meta.parentConversationId !== cleanId) return true;
  if (meta.rootConversationId && meta.rootConversationId !== cleanId) return true;
  return false;
}

export function hasDaemonFlag(value: unknown, depth = 0): boolean {
  if (depth > 5 || value === null || value === undefined) return false;
  if (typeof value === 'string') {
    return DAEMON_JSON_RE.test(value);
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasDaemonFlag(item, depth + 1));
  }
  if (typeof value !== 'object') return false;
  const rec = value as Record<string, unknown>;
  if (rec.isDaemon === true || rec.IsDaemon === true) return true;
  const keys = ['args', 'arguments', 'command', 'runCommand', 'schedule', 'generic', 'input', 'metadata', 'toolCall'];
  for (const key of keys) {
    if (key in rec && hasDaemonFlag(rec[key], depth + 1)) {
      return true;
    }
  }
  return false;
}

function extractToolCallId(step: Record<string, unknown>): string {
  const meta =
    step.metadata && typeof step.metadata === 'object' ? (step.metadata as Record<string, unknown>) : undefined;
  const metaToolCall =
    meta?.toolCall && typeof meta.toolCall === 'object' ? (meta.toolCall as Record<string, unknown>) : undefined;
  const generic =
    step.generic && typeof step.generic === 'object' ? (step.generic as Record<string, unknown>) : undefined;
  const runCommand =
    step.runCommand && typeof step.runCommand === 'object' ? (step.runCommand as Record<string, unknown>) : undefined;
  return (
    nonEmptyString(step.toolCallId) ||
    nonEmptyString(metaToolCall?.id) ||
    nonEmptyString(generic?.toolCallId) ||
    nonEmptyString(runCommand?.toolCallId)
  );
}

function extractToolCallHints(tc: Record<string, unknown>): string[] {
  const hints: string[] = [];
  const collect = (val: unknown, depth: number) => {
    if (depth > 3 || val === null || val === undefined) return;
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed.length >= 6) {
        hints.push(trimmed);
        // Handle JSON-encoded tool args
        if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
          try {
            const parsed = JSON.parse(trimmed) as unknown;
            collect(parsed, depth + 1);
          } catch {
            // ignore non-JSON strings
          }
        }
      }
      return;
    }
    if (typeof val === 'object' && !Array.isArray(val)) {
      const rec = val as Record<string, unknown>;
      for (const k of ['CommandLine', 'commandLine', 'command', 'Prompt', 'prompt', 'toolSummary', 'summary', 'args', 'arguments']) {
        if (k in rec) collect(rec[k], depth + 1);
      }
    }
  };
  collect(tc, 0);
  return hints;
}

function extractStepLabelAndTexts(step: Record<string, unknown>): { label: string; texts: string[] } {
  const rc =
    step.runCommand && typeof step.runCommand === 'object' ? (step.runCommand as Record<string, unknown>) : undefined;
  const gen =
    step.generic && typeof step.generic === 'object' ? (step.generic as Record<string, unknown>) : undefined;
  const texts: string[] = [];
  for (const raw of [rc?.toolSummary, rc?.commandLine, rc?.command, gen?.summary, gen?.toolName, gen?.description]) {
    const s = nonEmptyString(raw);
    if (s) texts.push(s);
  }
  const labelRaw =
    nonEmptyString(rc?.toolSummary) ||
    nonEmptyString(rc?.commandLine) ||
    nonEmptyString(gen?.summary) ||
    nonEmptyString(gen?.toolName) ||
    String(step.type ?? '').replace(/^CORTEX_STEP_TYPE_/, '').toLowerCase() ||
    'background task';
  return {
    label: compactSummary(labelRaw, 60),
    texts,
  };
}

export function detectRunningNonDaemonSteps(
  steps: Array<Record<string, unknown>>,
): RunningNonDaemonStepsResult {
  const daemonToolCallIds = new Set<string>();
  const plannerInfo = new Map<number, { allDaemon: boolean; daemonHints: string[] }>();

  // Pass 1: gather daemon tool calls from PLANNER_RESPONSE steps.
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (!step || typeof step !== 'object') continue;
    if (String(step.type ?? '') !== 'CORTEX_STEP_TYPE_PLANNER_RESPONSE') continue;
    const pr =
      step.plannerResponse && typeof step.plannerResponse === 'object'
        ? (step.plannerResponse as Record<string, unknown>)
        : undefined;
    const toolCalls = Array.isArray(pr?.toolCalls) ? (pr.toolCalls as Array<Record<string, unknown>>) : [];
    if (toolCalls.length === 0) {
      plannerInfo.set(i, { allDaemon: false, daemonHints: [] });
      continue;
    }
    let daemonCount = 0;
    const daemonHints: string[] = [];
    for (const tc of toolCalls) {
      if (!tc || typeof tc !== 'object') continue;
      if (hasDaemonFlag(tc)) {
        daemonCount += 1;
        const id = nonEmptyString(tc.id) || nonEmptyString(tc.toolCallId);
        if (id) daemonToolCallIds.add(id);
        daemonHints.push(...extractToolCallHints(tc));
      }
    }
    plannerInfo.set(i, {
      allDaemon: daemonCount > 0 && daemonCount === toolCalls.length,
      daemonHints,
    });
  }

  // Pass 2: inspect currently running tool steps and exclude daemon invocations.
  const labels: string[] = [];
  let count = 0;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (!step || typeof step !== 'object') continue;
    const status = String(step.status ?? '').toUpperCase();
    if (status !== 'CORTEX_STEP_STATUS_RUNNING' && status !== 'RUNNING') continue;
    const type = String(step.type ?? '');
    if (!type || NON_TOOL_STEP_TYPES.has(type)) continue;

    if (hasDaemonFlag(step)) continue;
    const tcId = extractToolCallId(step);
    if (tcId && daemonToolCallIds.has(tcId)) continue;

    const { label, texts } = extractStepLabelAndTexts(step);
    // Check nearest preceding PLANNER_RESPONSE (skipping sibling tool steps).
    let matchedDaemonPlanner = false;
    for (let j = i - 1; j >= 0; j--) {
      const prev = steps[j];
      if (!prev || typeof prev !== 'object') continue;
      const prevType = String(prev.type ?? '');
      if (prevType === 'CORTEX_STEP_TYPE_USER_INPUT') break;
      if (prevType === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE') {
        const info = plannerInfo.get(j);
        if (info?.allDaemon) {
          matchedDaemonPlanner = true;
        } else if (info && info.daemonHints.length > 0 && texts.length > 0) {
          matchedDaemonPlanner = texts.some((txt) =>
            info.daemonHints.some((hint) => hint === txt || hint.includes(txt) || txt.includes(hint)),
          );
        }
        break;
      }
    }
    if (matchedDaemonPlanner) continue;

    count += 1;
    if (label && labels.length < 4) {
      labels.push(label);
    }
  }

  return { count, labels };
}

export async function inspectMainTaskActiveSubtasks(
  rpc: AgyConnectRpcFn,
  opts: {
    conversationId: string;
    trajMap?: Record<string, Record<string, unknown>>;
    stepCount?: number | null;
    knownRunningChildIds?: Iterable<string>;
    timeoutMs?: number;
  },
): Promise<MainTaskActiveSubtasksResult> {
  const convId = opts.conversationId.trim();
  const timeoutMs = opts.timeoutMs ?? 3_500;
  const activeChildIds = new Set<string>();
  if (opts.knownRunningChildIds) {
    for (const id of opts.knownRunningChildIds) {
      if (id && id !== convId) activeChildIds.add(id);
    }
  }

  if (!convId) {
    return {
      hasActiveSubtasks: activeChildIds.size > 0,
      activeChildCount: activeChildIds.size,
      activeBgStepCount: 0,
    };
  }

  const stepOffset =
    typeof opts.stepCount === 'number' && Number.isFinite(opts.stepCount) && opts.stepCount > 100
      ? Math.max(0, Math.floor(opts.stepCount) - 100)
      : 0;

  const [childrenRes, stepsRes] = await Promise.allSettled([
    rpc('/product.v1.ConversationService/ListConversations', { parentConversationId: convId, pageSize: 50 }, timeoutMs),
    rpc(
      '/exa.language_server_pb.LanguageServerService/GetCascadeTrajectorySteps',
      { cascadeId: convId, stepOffset },
      timeoutMs,
    ),
  ]);

  if (childrenRes.status === 'fulfilled') {
    const rawList = Array.isArray(childrenRes.value?.conversations)
      ? (childrenRes.value.conversations as Array<Record<string, unknown>>)
      : [];
    for (const c of rawList) {
      if (!c || typeof c !== 'object') continue;
      const cid = nonEmptyString(c.id);
      if (!cid || cid === convId) continue;
      const meta = extractHierarchyFromObject(c);
      // Verify strictly client-side so mocks ignoring parentConversationId cannot trigger false positives.
      if (meta.parentConversationId !== convId && meta.rootConversationId !== convId) continue;
      const state = c.state && typeof c.state === 'object' ? (c.state as Record<string, unknown>) : undefined;
      const runState = String(state?.runState ?? '');
      const trajStatus = String(opts.trajMap?.[cid]?.status ?? '');
      if (
        runState === 'RUN_STATE_RUNNING' ||
        runState === 'RUN_STATE_CANCELLING' ||
        trajStatus === 'CASCADE_RUN_STATUS_RUNNING' ||
        trajStatus === 'CASCADE_RUN_STATUS_WAITING_FOR_USER'
      ) {
        activeChildIds.add(cid);
      }
    }
  }

  let activeBgStepCount = 0;
  let stepLabels: string[] = [];
  if (stepsRes.status === 'fulfilled' && Array.isArray(stepsRes.value?.steps)) {
    const detected = detectRunningNonDaemonSteps(stepsRes.value.steps as Array<Record<string, unknown>>);
    activeBgStepCount = detected.count;
    stepLabels = detected.labels;
  }

  const activeChildCount = activeChildIds.size;
  const hasActiveSubtasks = activeChildCount > 0 || activeBgStepCount > 0;
  const detailParts: string[] = [];
  if (activeChildCount > 0) detailParts.push(`${activeChildCount} child task(s)`);
  if (activeBgStepCount > 0) {
    detailParts.push(stepLabels.length > 0 ? stepLabels[0]! : `${activeBgStepCount} background step(s)`);
  }

  return {
    hasActiveSubtasks,
    activeChildCount,
    activeBgStepCount,
    ...(detailParts.length > 0 ? { detail: detailParts.join(' · ') } : {}),
  };
}
