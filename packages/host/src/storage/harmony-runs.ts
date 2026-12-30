import { randomUUID } from 'node:crypto';
import type { AgentTaskRow } from './db-types.js';
import type { BoundOperation, JsonScopes, SqliteStore } from './repos/context.js';
import type { getTranscriptTail } from './repos/transcript.js';

type HarmonyRunReader = SqliteStore & Pick<JsonScopes, 'getJsonScope'>;

interface HarmonyRunStore extends SqliteStore, JsonScopes {
  getTranscriptTail: BoundOperation<typeof getTranscriptTail>;
  listAgentTasks(agentId: string): AgentTaskRow[];
}

type Step = { title: string; status: 'pending' | 'in_progress' | 'completed' };
export type HarmonyRunOutcome = 'completed' | 'incomplete' | 'interrupted' | 'failed';
export interface HarmonyRun {
  runId: string;
  source: 'user' | 'other';
  title: string;
  startedAtMs: number;
  endedAtMs?: number;
  state: 'running' | 'ended';
  outcome?: HarmonyRunOutcome;
  plan: { steps: Step[] };
}

export const harmonyRunScope = (agentId: string) => `harmony:runs:${agentId}`;

export function hasHarmonyDevice(db: SqliteStore, ownerId: string): boolean {
  return Boolean(db.db.prepare(
    "SELECT 1 FROM devices JOIN users ON users.id = devices.user_id " +
    "WHERE devices.user_id = ? AND revoked_at_ms IS NULL " +
    "AND (platform = 'harmonyos' OR client_kind = 'harmonyos') " +
    "AND (admin_trusted = 1 OR users.role = 'member') LIMIT 1",
  ).get(ownerId));
}

export function recentHarmonyRuns(db: HarmonyRunReader, agentId: string) {
  return db.getJsonScope<HarmonyRun[]>(harmonyRunScope(agentId), []);
}

function runTasks(tasks: AgentTaskRow[], run: HarmonyRun) {
  return tasks.filter((task) => task.updatedAtMs >= run.startedAtMs &&
    (run.endedAtMs === undefined || task.updatedAtMs <= run.endedAtMs));
}

function runSteps(tasks: AgentTaskRow[]): Step[] {
  return tasks.filter((task) => task.status !== 'canceled').slice(0, 40).map((task) => ({
    title: task.title,
    status: task.done || task.status === 'done' ? 'completed' : task.status === 'in_progress' ? 'in_progress' : 'pending',
  }));
}

export function recordHarmonyRunState(
  db: HarmonyRunStore, ownerId: string, agentId: string, running: boolean, outcome?: HarmonyRunOutcome,
) {
  if (!hasHarmonyDevice(db, ownerId)) return;
  const runs = recentHarmonyRuns(db, agentId);
  const latest = runs[0];
  const now = Date.now();
  if (running) {
    if (latest?.state === 'running') {
      runs[0] = { ...latest, state: 'ended', endedAtMs: now, outcome: 'interrupted' };
    }
    const userMessage = db.getTranscriptTail(agentId, undefined, 8).entries.findLast((entry) =>
      entry.kind === 'message' && entry.role === 'user' && (entry.timestampMs ?? 0) >= now - 2000);
    const title = userMessage?.kind === 'message' && typeof userMessage.content === 'string'
      ? userMessage.content.replace(/\s+/g, ' ').trim().slice(0, 120) : '';
    const run: HarmonyRun = { runId: randomUUID(), source: title ? 'user' : 'other', title,
      startedAtMs: now, state: 'running', plan: { steps: [] } };
    db.setJsonScope(harmonyRunScope(agentId), [run, ...runs].slice(0, 50));
  } else if (latest?.state === 'running') {
    const steps = runSteps(runTasks(db.listAgentTasks(agentId), latest));
    const ended: HarmonyRun = { ...latest, endedAtMs: now, state: 'ended', plan: { steps },
      outcome: outcome === 'failed' || outcome === 'interrupted' ? outcome :
        steps.some((step) => step.status !== 'completed') ? 'incomplete' : outcome ?? 'completed' };
    db.setJsonScope(harmonyRunScope(agentId), [ended, ...runs.slice(1)]);
  }
}

export function harmonyRunSnapshot(db: HarmonyRunReader, ownerId: string, agentId: string, tasks: AgentTaskRow[]) {
  if (!hasHarmonyDevice(db, ownerId)) return {};
  const latest = recentHarmonyRuns(db, agentId)[0];
  if (!latest) return {};
  const currentTasks = runTasks(tasks, latest);
  const run = latest.state === 'running' ? { ...latest, plan: { steps: runSteps(currentTasks) } } : latest;
  return { run, runTasks: currentTasks };
}
