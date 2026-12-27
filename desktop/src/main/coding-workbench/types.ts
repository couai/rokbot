export type WorkbenchEngineId = 'codex' | 'claude' | 'agy' | 'acp';

export type WorkbenchPermissionMode = 'default' | 'acceptEdits' | 'plan' | 'fullAccess';

export type WorkbenchEffort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';

export type WorkbenchApprovalDecision = 'accept' | 'acceptForSession' | 'decline';

export interface WorkbenchModelOption {
  id: string;
  name: string;
  isDefault?: boolean;
}

export interface WorkbenchEngineInfo {
  id: WorkbenchEngineId;
  name: string;
  available: boolean;
  executable?: string;
  version?: string;
  defaultModel?: string;
  defaultEffort?: string;
  models: WorkbenchModelOption[];
}

export interface WorkbenchCustomPaths {
  codexPath?: string;
  claudePath?: string;
  agyPath?: string;
  acpCommand?: string;
}

export interface WorkbenchProject {
  id: string;
  name: string;
  path: string;
  isGitRepo: boolean;
  branch?: string;
  addedAt: number;
}

export interface WorkbenchImageAttachment {
  name?: string;
  mimeType: string;
  dataBase64: string;
}

export interface WorkbenchStoredImage {
  name?: string;
  mimeType: string;
  fileName: string;
  url: string;
  sizeBytes: number;
}

export interface WorkbenchCheckpoint {
  id: string;
  turnIndex: number;
  label: string;
  treeHash: string;
  headCommit?: string;
  createdAt: number;
}

export interface WorkbenchUserInputOption {
  label: string;
  description?: string;
}

export interface WorkbenchUserInputQuestion {
  id: string;
  header?: string;
  question: string;
  isOther?: boolean;
  isSecret?: boolean;
  options?: WorkbenchUserInputOption[] | null;
}

export interface WorkbenchApprovalResponse {
  decision: WorkbenchApprovalDecision;
  answers?: Record<string, string>;
}

export interface WorkbenchLocalSession {
  id: string;
  engine: WorkbenchEngineId;
  title: string;
  cwd?: string;
  branch?: string;
  updatedAt: string;
  filePath: string;
  messageCount?: number;
}

export type WorkbenchItemKind =
  | 'user'
  | 'assistant'
  | 'reasoning'
  | 'command'
  | 'file_change'
  | 'approval'
  | 'error'
  | 'system';

export interface WorkbenchItem {
  id: string;
  kind: WorkbenchItemKind;
  text: string;
  title?: string;
  status?: string;
  command?: string;
  exitCode?: number;
  changes?: Array<{ path: string; kind?: string; diff?: string }>;
  approvalId?: string;
  approvalKind?: WorkbenchApprovalRequest['kind'];
  approvalDecision?: WorkbenchApprovalDecision;
  questions?: WorkbenchUserInputQuestion[];
  answers?: Record<string, string>;
  images?: Array<{ name?: string; mimeType: string; url?: string }>;
  checkpointId?: string;
  createdAt: number;
}

export interface WorkbenchApprovalRequest {
  id: string;
  threadId: string;
  kind: 'command' | 'file_change' | 'permissions' | 'user_input';
  title: string;
  detail: string;
  command?: string;
  filePath?: string;
  cwd?: string;
  questions?: WorkbenchUserInputQuestion[];
  createdAt: number;
}

export interface WorkbenchThread {
  id: string;
  projectId: string;
  title: string;
  cwd: string;
  worktreePath?: string;
  branch?: string;
  engine: WorkbenchEngineId;
  model?: string;
  effort?: WorkbenchEffort;
  permissionMode: WorkbenchPermissionMode;
  externalSessionId?: string;
  externalSessionIds?: Partial<Record<WorkbenchEngineId, string>>;
  importedFrom?: string;
  checkpoints?: WorkbenchCheckpoint[];
  status: 'idle' | 'running' | 'awaiting_approval' | 'completed' | 'failed' | 'interrupted';
  items: WorkbenchItem[];
  pendingApprovals: WorkbenchApprovalRequest[];
  createdAt: number;
  updatedAt: number;
}

export interface WorkbenchDiffFile {
  path: string;
  status: 'M' | 'A' | 'D' | 'R' | '?' | string;
  additions: number;
  deletions: number;
  patch: string;
}

export interface WorkbenchDiffSummary {
  branch?: string;
  ahead: number;
  behind: number;
  files: WorkbenchDiffFile[];
}

export interface WorkbenchReviewCommentInput {
  filePath: string;
  startLine: number;
  endLine?: number;
  side?: 'new' | 'old';
  codeExcerpt?: string;
  comment: string;
  engine?: WorkbenchEngineId;
  model?: string;
  effort?: string;
  permissionMode?: WorkbenchPermissionMode;
}

export interface WorkbenchSnapshot {
  engines: WorkbenchEngineInfo[];
  customPaths?: WorkbenchCustomPaths;
  projects: WorkbenchProject[];
  threads: WorkbenchThread[];
}

export interface WorkbenchEvent {
  type:
    | 'thread_updated'
    | 'item_upsert'
    | 'item_delta'
    | 'approval_requested'
    | 'approval_resolved'
    | 'turn_completed'
    | 'error'
    | 'engines_updated';
  threadId: string;
  thread?: Partial<WorkbenchThread>;
  item?: WorkbenchItem;
  itemId?: string;
  delta?: string;
  approval?: WorkbenchApprovalRequest;
  approvalId?: string;
  decision?: WorkbenchApprovalDecision;
  answers?: Record<string, string>;
  status?: WorkbenchThread['status'];
  error?: string;
  engines?: WorkbenchEngineInfo[];
}

export interface WorkbenchLifecycleEvent {
  kind: 'task_done' | 'waiting_for_user';
  threadId: string;
  title: string;
  projectId: string;
  projectName?: string;
  branch?: string;
  engine: WorkbenchEngineId;
  elapsedSec?: number;
  latestReply?: string;
  approvalId?: string;
  approvalTitle?: string;
  approvalDetail?: string;
}
