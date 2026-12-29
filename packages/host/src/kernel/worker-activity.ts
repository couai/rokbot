/** Mutable progress shared by worker execution, completion callbacks and the live UI. */
export class WorkerActivity {
  readonly backgroundWakeSkip = new Set<string>();
  readonly lastStickyWorkerByConv = new Map<
    string,
    { subagentId: string; summary: string; settledAtMs: number; worktreePath?: string }
  >();
  readonly subagentLiveActivity = new Map<
    string,
    { activity: string; toolName: string; startedAtMs: number }
  >();
  readonly workerChangedFiles = new Map<string, string[]>();
}

/** Voice workers have independent sticky sessions and completion notices. */
export class VoiceActivity {
  readonly voiceDispatchedAgents = new Map<string, { task: string; atMs: number }>();
  readonly lastStickyVoiceWorkerByConv = new Map<
    string,
    { subagentId: string; summary: string; settledAtMs: number; worktreePath?: string }
  >();
  readonly recentVoiceWorkerOutcomesByAgent = new Map<
    string,
    Array<{
      subagentId: string;
      task: string;
      status: 'done' | 'error' | 'aborted';
      summary: string;
      atMs: number;
    }>
  >();
  onVoiceMainThreadNotice?: (notice: {
    agentId: string;
    userId: string;
    kind: 'approval-needed' | 'task-completed' | 'task-failed';
    summary: string;
    subagentId?: string;
    origin?: 'voice' | 'main';
  }) => void;
}
