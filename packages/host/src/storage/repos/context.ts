import type Database from 'better-sqlite3';
import type { AgentRecord } from '../db-types.js';

export interface SqliteStore {
  readonly db: Database.Database;
}

// The facade binds the repository's first parameter. Keep every remaining
// argument and result tied to the operation that defines it.
export type BoundOperation<F> = F extends (self: never, ...args: infer A) => infer R
  ? (...args: A) => R
  : never;

export interface JsonScopes {
  getJsonScope<T>(scope: string, fallback: T): T;
  setJsonScope(scope: string, value: unknown, opts?: { requireWrite?: boolean }): void;
}

export interface AgentRecords {
  getAgentRecord(id: string): AgentRecord | null;
  updateAgentFields(id: string, patch: Partial<AgentRecord>): AgentRecord | null;
}

export interface LiveWorkerSummary {
  kind: string;
  workId: string;
  title: string;
  status: string;
  elapsedMs: number;
  toolCallCount: number;
  lastActivity: string;
  stalled: boolean;
  model?: string;
  startedAtMs?: number;
  background?: boolean;
  acpProfileId?: string;
  acpMode?: string;
  acpPlan?: Array<{ content: string; status?: string; priority?: string }>;
  acpRecentTools?: Array<{ title: string; kind?: string; status?: string }>;
}

export interface ProgressHooks {
  onTaskCompleted?: (agentId: string, task: { id: string; title: string; status: string }) => void;

  getLiveWorkersForAgent?: (agentId: string) => LiveWorkerSummary[];

  getLiveBackgroundJobsForAgent?: (agentId: string) => Array<{
    jobId: string;
    agentId: string;
    command: string;
    intent?: string;
    status: string;
    startedAtMs: number;
    endedAtMs?: number;
    exitCode?: number | null;
    outputBytes?: number;
    cwd?: string;
    pid?: number;
  }>;

  getLiveStepForAgent?: (agentId: string) => {
    stepIndex: number;
    toolName?: string;
    detail?: string;
    label?: string;
    taskSummary?: string;
    startedAtMs: number;
  } | null;
}
