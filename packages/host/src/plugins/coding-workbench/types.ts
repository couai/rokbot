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
  defaultModel?: string;
  defaultEffort?: string;
  models: WorkbenchModelOption[];
}

export interface WorkbenchProject {
  id: string;
  name: string;
  path: string;
  isGitRepo: boolean;
  branch?: string;
  addedAt: number;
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
  approvalDecision?: WorkbenchApprovalDecision;
  createdAt: number;
}

export interface WorkbenchApprovalRequest {
  id: string;
  threadId: string;
  kind: 'command' | 'file_change';
  title: string;
  detail: string;
  command?: string;
  filePath?: string;
  cwd?: string;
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

export interface WorkbenchSnapshot {
  engines: WorkbenchEngineInfo[];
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
    | 'error';
  threadId: string;
  thread?: Partial<WorkbenchThread>;
  item?: WorkbenchItem;
  itemId?: string;
  delta?: string;
  approval?: WorkbenchApprovalRequest;
  approvalId?: string;
  decision?: WorkbenchApprovalDecision;
  status?: WorkbenchThread['status'];
  error?: string;
}

export interface WorkbenchMachineInfo {
  machineId: string;
  label: string;
  platform: string;
  source: 'desktop' | 'host';
  online: boolean;
}

export interface WorkbenchBrowseEntry {
  name: string;
  path: string;
  isGitRepo: boolean;
  branch?: string;
}

export interface WorkbenchBrowseResult {
  path: string;
  parent: string;
  entries: WorkbenchBrowseEntry[];
}
