import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { probeCodexCli } from './codex-bridge.js';
import { probeClaudeCli, runClaudeStreamTurn } from './claude-code.js';
import { CodexAppServerClient, discoverCodexModels, normalizeEffort } from './codex-app-server.js';
import { AcpAgentClient, probeAcpEngines, type AcpMcpInjectionConfig } from './acp-client.js';
import { WorkbenchStore } from './store.js';
import type {
  WorkbenchApprovalDecision,
  WorkbenchApprovalRequest,
  WorkbenchBrowseResult,
  WorkbenchDiffFile,
  WorkbenchEngineId,
  WorkbenchEngineInfo,
  WorkbenchEvent,
  WorkbenchItem,
  WorkbenchPermissionMode,
  WorkbenchProject,
  WorkbenchSnapshot,
  WorkbenchThread,
} from './types.js';
import {
  browseDirectory,
  commitGitChanges,
  createGitWorktree,
  detectGitRepo,
  discardGitFile,
  getGitDiff,
  removeGitWorktree,
  runOneShotCommand,
} from './workspace.js';

export type {
  WorkbenchBrowseResult,
  WorkbenchDiffFile,
  WorkbenchEvent,
  WorkbenchProject,
  WorkbenchSnapshot,
  WorkbenchThread,
};

interface ActiveCodexSession {
  client: CodexAppServerClient;
  turnId?: string;
}

interface PendingApprovalEntry {
  resolve: (decision: WorkbenchApprovalDecision) => void;
  threadId: string;
  itemId: string;
}

export class CodingWorkbenchService {
  private readonly store: WorkbenchStore;
  private readonly codexSessions = new Map<string, ActiveCodexSession>();
  private readonly acpSessions = new Map<
    string,
    { client: AcpAgentClient; engine: WorkbenchEngineId; asstId: string; reasonId: string }
  >();
  private readonly claudeCancels = new Map<string, () => void>();
  private readonly pendingApprovals = new Map<string, PendingApprovalEntry>();
  private cachedEngines: WorkbenchEngineInfo[] | null = null;
  private cachedAcpArgs = new Map<string, string[]>();

  constructor(
    dataDir: string,
    private readonly emitEvent: (event: WorkbenchEvent) => void,
    private readonly options?: {
      codexExecutable?: string;
      codexArgs?: string[];
      agyExecutable?: string;
      acpCommand?: string;
      getMcpInjectionConfig?: () => Promise<AcpMcpInjectionConfig | null>;
    },
  ) {
    this.store = new WorkbenchStore(path.join(dataDir, 'coding-workbench.json'));
  }

  async detectEngines(force = false): Promise<WorkbenchEngineInfo[]> {
    if (this.cachedEngines && !force) return this.cachedEngines;
    const [codexProbe, codexModels, claudeInfo, acpProbed] = await Promise.all([
      this.options?.codexExecutable
        ? Promise.resolve({ available: true, path: this.options.codexExecutable })
        : probeCodexCli(),
      discoverCodexModels(),
      probeClaudeCli(),
      probeAcpEngines({
        customAgyPath: this.options?.agyExecutable,
        customAcpCommand: this.options?.acpCommand,
      }),
    ]);
    const codexInfo: WorkbenchEngineInfo = {
      id: 'codex',
      name: 'Codex',
      available: codexProbe.available,
      executable: codexProbe.path,
      defaultModel: codexModels.defaultModel,
      defaultEffort: codexModels.defaultEffort,
      models: codexModels.models,
    };
    this.cachedAcpArgs.set('agy', acpProbed.agy.defaultArgs);
    this.cachedAcpArgs.set('acp', acpProbed.acp.defaultArgs);
    const agyInfo: WorkbenchEngineInfo = {
      id: 'agy',
      name: acpProbed.agy.name,
      available: acpProbed.agy.available,
      executable: acpProbed.agy.executable,
      models: acpProbed.agy.models,
    };
    const acpInfo: WorkbenchEngineInfo = {
      id: 'acp',
      name: acpProbed.acp.name,
      available: acpProbed.acp.available,
      executable: acpProbed.acp.executable,
      models: acpProbed.acp.models,
    };
    this.cachedEngines = [codexInfo, claudeInfo, agyInfo, acpInfo];
    return this.cachedEngines;
  }

  async getSnapshot(): Promise<WorkbenchSnapshot> {
    await this.store.load();
    const engines = await this.detectEngines();
    return {
      engines,
      projects: this.store.getProjects(),
      threads: this.store.getThreads(),
    };
  }

  async browseDirectory(dirPath?: string): Promise<WorkbenchBrowseResult> {
    return browseDirectory(dirPath);
  }

  async addProject(dirPath: string): Promise<WorkbenchProject> {
    await this.store.load();
    const resolved = path.resolve(dirPath.trim());
    const st = await fs.stat(resolved);
    if (!st.isDirectory()) throw new Error('Selected path is not a directory');
    const git = await detectGitRepo(resolved);
    const project: WorkbenchProject = {
      id: crypto.randomBytes(6).toString('hex'),
      name: path.basename(resolved) || resolved,
      path: resolved,
      isGitRepo: git.isGitRepo,
      branch: git.branch,
      addedAt: Date.now(),
    };
    this.store.upsertProject(project);
    await this.store.save();
    return project;
  }

  async removeProject(projectId: string): Promise<void> {
    await this.store.load();
    this.store.removeProject(projectId);
    await this.store.save();
  }

  async createThread(input: {
    projectId: string;
    title?: string;
    engine?: WorkbenchEngineId;
    model?: string;
    effort?: string;
    permissionMode?: WorkbenchPermissionMode;
    useWorktree?: boolean;
    branch?: string;
  }): Promise<WorkbenchThread> {
    await this.store.load();
    const project = this.store.getProjects().find((p) => p.id === input.projectId);
    if (!project) throw new Error('Project not found');
    const shortId = crypto.randomBytes(4).toString('hex');
    let cwd = project.path;
    let worktreePath: string | undefined;
    let branch = project.branch;

    if (input.useWorktree && project.isGitRepo) {
      const wt = await createGitWorktree(project.path, shortId, input.branch);
      cwd = wt.worktreePath;
      worktreePath = wt.worktreePath;
      branch = wt.branch;
    }

    const now = Date.now();
    const thread: WorkbenchThread = {
      id: crypto.randomBytes(8).toString('hex'),
      projectId: project.id,
      title: input.title?.trim() || branch || `任务 ${shortId}`,
      cwd,
      worktreePath,
      branch,
      engine:
        input.engine === 'claude' || input.engine === 'agy' || input.engine === 'acp'
          ? input.engine
          : 'codex',
      model: input.model?.trim() || undefined,
      effort: normalizeEffort(input.effort),
      permissionMode: input.permissionMode ?? 'acceptEdits',
      status: 'idle',
      items: [],
      pendingApprovals: [],
      createdAt: now,
      updatedAt: now,
    };
    this.store.upsertThread(thread);
    await this.store.save();
    return thread;
  }

  async deleteThread(threadId: string): Promise<void> {
    await this.store.load();
    const thread = this.store.getThread(threadId);
    const project = thread ? this.store.getProjects().find((p) => p.id === thread.projectId) : undefined;
    await this.interruptThread(threadId);
    const activeCodex = this.codexSessions.get(threadId);
    if (activeCodex) {
      activeCodex.client.close();
      this.codexSessions.delete(threadId);
    }
    const activeAcp = this.acpSessions.get(threadId);
    if (activeAcp) {
      activeAcp.client.close();
      this.acpSessions.delete(threadId);
    }
    if (thread?.worktreePath) {
      const resolvedWt = path.resolve(thread.worktreePath);
      const resolvedProj = project ? path.resolve(project.path) : '';
      const isDedicatedWorktree =
        path.basename(path.dirname(resolvedWt)) === '.rokbot-worktrees' &&
        (!resolvedProj || resolvedWt !== resolvedProj);
      if (isDedicatedWorktree) {
        const repoPath = resolvedProj || path.dirname(path.dirname(resolvedWt));
        await removeGitWorktree(repoPath, resolvedWt, thread.branch).catch(() => {});
      }
    }
    this.store.removeThread(threadId);
    await this.store.save();
  }

  async sendTurn(input: {
    threadId: string;
    prompt: string;
    engine?: WorkbenchEngineId;
    model?: string;
    effort?: string;
    permissionMode?: WorkbenchPermissionMode;
  }): Promise<void> {
    await this.store.load();
    const thread = this.store.getThread(input.threadId);
    if (!thread) throw new Error('Thread not found');
    const prompt = input.prompt.trim();
    if (!prompt) throw new Error('Prompt is required');
    if (thread.status === 'running') throw new Error('A turn is already running on this thread');

    if (input.engine) thread.engine = input.engine;
    if (input.model !== undefined) thread.model = input.model.trim() || undefined;
    if (input.effort !== undefined) thread.effort = normalizeEffort(input.effort);
    if (input.permissionMode) thread.permissionMode = input.permissionMode;

    const userItem: WorkbenchItem = {
      id: `user-${crypto.randomBytes(5).toString('hex')}`,
      kind: 'user',
      text: prompt,
      createdAt: Date.now(),
    };
    this.appendItem(thread, userItem);
    thread.status = 'running';
    thread.updatedAt = Date.now();
    if (thread.items.filter((i) => i.kind === 'user').length === 1 && thread.title.startsWith('任务 ')) {
      thread.title = prompt.slice(0, 48);
    }
    await this.store.save();
    this.emitThreadPatch(thread);

    const engines = await this.detectEngines();
    if (thread.engine === 'agy' || thread.engine === 'acp') {
      const info = engines.find((e) => e.id === thread.engine);
      if (!info?.available || !info.executable) {
        this.failThread(
          thread,
          thread.engine === 'agy'
            ? '未检测到本机 Antigravity CLI (agy)'
            : '未检测到可用的 ACP Agent CLI',
        );
        return;
      }
      await this.startAcpTurn(thread, info.executable, this.cachedAcpArgs.get(thread.engine) ?? [], prompt);
      return;
    }
    if (thread.engine === 'claude') {
      const claude = engines.find((e) => e.id === 'claude');
      if (!claude?.available || !claude.executable) {
        this.failThread(thread, '未检测到本机 Claude Code CLI (claude)');
        return;
      }
      this.startClaudeTurn(thread, claude.executable, prompt);
      return;
    }

    const codex = engines.find((e) => e.id === 'codex');
    if (!codex?.available || !codex.executable) {
      this.failThread(thread, '未检测到本机 Codex CLI (codex)');
      return;
    }
    await this.startCodexTurn(thread, codex.executable, prompt);
  }

  private async startCodexTurn(thread: WorkbenchThread, executable: string, prompt: string): Promise<void> {
    let session = this.codexSessions.get(thread.id);
    if (!session) {
      const client = new CodexAppServerClient({
        executable,
        args: this.options?.codexArgs,
        cwd: thread.cwd,
        callbacks: {
          onNotification: (msg) => this.handleCodexNotification(thread.id, msg),
          onApprovalRequest: (req) => this.handleApprovalRequest(thread.id, req),
          onExit: (err) => {
            this.codexSessions.delete(thread.id);
            const t = this.store.getThread(thread.id);
            if (t && (t.status === 'running' || t.status === 'awaiting_approval')) {
              this.failThread(t, err?.message || 'Codex 进程意外退出');
            }
          },
        },
      });
      await client.start();
      session = { client };
      this.codexSessions.set(thread.id, session);
    }

    try {
      const extThreadId = await session.client.startThread({
        cwd: thread.cwd,
        permissionMode: thread.permissionMode,
        model: thread.model,
        externalSessionId: thread.externalSessionId,
      });
      thread.externalSessionId = extThreadId;
      await this.store.save();
      const turnId = await session.client.startTurn({
        threadId: extThreadId,
        cwd: thread.cwd,
        prompt,
        permissionMode: thread.permissionMode,
        model: thread.model,
        effort: thread.effort,
      });
      session.turnId = turnId;
    } catch (err) {
      this.failThread(thread, err instanceof Error ? err.message : String(err));
    }
  }

  private handleCodexNotification(
    threadId: string,
    msg: { method: string; params?: Record<string, unknown> },
  ): void {
    const thread = this.store.getThread(threadId);
    if (!thread) return;
    const p = msg.params ?? {};

    if (msg.method === 'turn/started') {
      const session = this.codexSessions.get(threadId);
      const turn = p.turn as { id?: string } | undefined;
      if (session && turn?.id) session.turnId = turn.id;
      thread.status = 'running';
      thread.updatedAt = Date.now();
      this.emitThreadPatch(thread);
      return;
    }

    if (msg.method === 'item/agentMessage/delta') {
      const delta = String(p.delta ?? p.text ?? '');
      const itemId = String(p.itemId ?? `asst-${threadId}-stream`);
      if (!delta) return;
      let existing = thread.items.find((i) => i.id === itemId);
      if (!existing) {
        existing = { id: itemId, kind: 'assistant', text: '', status: 'streaming', createdAt: Date.now() };
        this.appendItem(thread, existing);
      }
      existing.text += delta;
      thread.updatedAt = Date.now();
      this.emitEvent({ type: 'item_delta', threadId, itemId, delta });
      return;
    }

    if (msg.method.startsWith('item/reasoning/')) {
      const delta = String(p.delta ?? p.text ?? '');
      const itemId = String(p.itemId ?? `reason-${threadId}-stream`);
      if (!delta) return;
      let existing = thread.items.find((i) => i.id === itemId);
      if (!existing) {
        existing = { id: itemId, kind: 'reasoning', text: '', status: 'streaming', createdAt: Date.now() };
        this.appendItem(thread, existing);
      }
      existing.text += delta;
      this.emitEvent({ type: 'item_delta', threadId, itemId, delta });
      return;
    }

    if (msg.method === 'item/started' && p.item && typeof p.item === 'object') {
      const raw = p.item as Record<string, unknown>;
      const id = String(raw.id ?? `item-${crypto.randomBytes(4).toString('hex')}`);
      if (raw.type === 'commandExecution' || raw.type === 'mcpToolCall' || raw.type === 'toolCall') {
        const item: WorkbenchItem = {
          id,
          kind: 'command',
          title: String(raw.command ?? raw.tool ?? raw.name ?? raw.type),
          command: raw.command ? String(raw.command) : undefined,
          text: '',
          status: 'running',
          createdAt: Date.now(),
        };
        this.upsertItem(thread, item);
      }
      return;
    }

    if (msg.method === 'item/completed' && p.item && typeof p.item === 'object') {
      const raw = p.item as Record<string, unknown>;
      const id = String(raw.id ?? `item-${crypto.randomBytes(4).toString('hex')}`);
      if (raw.type === 'agentMessage') {
        const item: WorkbenchItem = {
          id,
          kind: 'assistant',
          text: String(raw.text ?? ''),
          status: 'completed',
          createdAt: Date.now(),
        };
        this.upsertItem(thread, item);
      } else if (raw.type === 'reasoning') {
        const text = Array.isArray(raw.summary)
          ? raw.summary.map(String).join('\n')
          : String(raw.text ?? raw.summary ?? '');
        if (text) {
          this.upsertItem(thread, { id, kind: 'reasoning', text, status: 'completed', createdAt: Date.now() });
        }
      } else if (raw.type === 'commandExecution') {
        this.upsertItem(thread, {
          id,
          kind: 'command',
          title: String(raw.command ?? 'command'),
          command: raw.command ? String(raw.command) : undefined,
          text: String(raw.aggregatedOutput ?? raw.output ?? ''),
          status: String(raw.status ?? 'completed'),
          exitCode: typeof raw.exitCode === 'number' ? raw.exitCode : undefined,
          createdAt: Date.now(),
        });
      } else if (raw.type === 'fileChange') {
        const changes = Array.isArray(raw.changes)
          ? raw.changes.map((c) => {
              const obj = c as Record<string, unknown>;
              return {
                path: String(obj.path ?? ''),
                kind: obj.kind ? String(obj.kind) : undefined,
                diff: obj.diff ? String(obj.diff) : undefined,
              };
            })
          : [];
        this.upsertItem(thread, {
          id,
          kind: 'file_change',
          title: `修改 ${changes.length} 个文件`,
          text: changes.map((c) => c.path).join('\n'),
          changes,
          status: String(raw.status ?? 'completed'),
          createdAt: Date.now(),
        });
      }
      return;
    }

    if (msg.method === 'turn/completed') {
      const turn = (p.turn ?? {}) as { status?: string; error?: { message?: string } };
      const status: WorkbenchThread['status'] =
        turn.status === 'interrupted' ? 'interrupted' : turn.status === 'failed' ? 'failed' : 'completed';
      thread.status = status;
      thread.updatedAt = Date.now();
      thread.pendingApprovals = [];
      if (turn.error?.message) {
        this.appendItem(thread, {
          id: `err-${crypto.randomBytes(4).toString('hex')}`,
          kind: 'error',
          text: turn.error.message,
          createdAt: Date.now(),
        });
      }
      void this.store.save();
      this.emitEvent({ type: 'turn_completed', threadId, status, error: turn.error?.message });
      this.emitThreadPatch(thread);
      return;
    }

    if (msg.method === 'error') {
      const errObj = p.error as { message?: string } | undefined;
      const message = errObj?.message ?? String(p.message ?? 'Codex error');
      this.appendItem(thread, {
        id: `err-${crypto.randomBytes(4).toString('hex')}`,
        kind: 'error',
        text: message,
        createdAt: Date.now(),
      });
      this.emitEvent({ type: 'error', threadId, error: message });
    }
  }

  private handleApprovalRequest(
    threadId: string,
    req: {
      id: string | number;
      kind: 'command' | 'file_change';
      title: string;
      detail: string;
      command?: string;
      filePath?: string;
      cwd?: string;
    },
  ): Promise<WorkbenchApprovalDecision> {
    const thread = this.store.getThread(threadId);
    if (!thread) return Promise.resolve('decline');
    const approvalId = String(req.id);
    const approval: WorkbenchApprovalRequest = {
      id: approvalId,
      threadId,
      kind: req.kind,
      title: req.title,
      detail: req.detail,
      command: req.command,
      filePath: req.filePath,
      cwd: req.cwd,
      createdAt: Date.now(),
    };
    const itemId = `approval-${approvalId}`;
    this.appendItem(thread, {
      id: itemId,
      kind: 'approval',
      title: req.title,
      text: req.detail,
      command: req.command,
      approvalId,
      status: 'pending',
      createdAt: approval.createdAt,
    });
    thread.pendingApprovals.push(approval);
    thread.status = 'awaiting_approval';
    thread.updatedAt = Date.now();

    return new Promise((resolve) => {
      this.pendingApprovals.set(approvalId, { resolve, threadId, itemId });
      this.emitEvent({ type: 'approval_requested', threadId, approval });
      this.emitThreadPatch(thread);
    });
  }

  resolveApproval(approvalId: string, decision: WorkbenchApprovalDecision): boolean {
    const entry = this.pendingApprovals.get(approvalId);
    if (!entry) return false;
    this.pendingApprovals.delete(approvalId);
    const thread = this.store.getThread(entry.threadId);
    if (thread) {
      thread.pendingApprovals = thread.pendingApprovals.filter((a) => a.id !== approvalId);
      const item = thread.items.find((i) => i.id === entry.itemId);
      if (item) {
        item.approvalDecision = decision;
        item.status = decision === 'decline' ? 'declined' : 'approved';
        this.emitEvent({ type: 'item_upsert', threadId: thread.id, item });
      }
      if (thread.pendingApprovals.length === 0 && thread.status === 'awaiting_approval') {
        thread.status = 'running';
      }
      thread.updatedAt = Date.now();
      this.emitEvent({ type: 'approval_resolved', threadId: thread.id, approvalId, decision });
      this.emitThreadPatch(thread);
    }
    entry.resolve(decision);
    return true;
  }

  private startClaudeTurn(thread: WorkbenchThread, executable: string, prompt: string): void {
    const asstId = `asst-${crypto.randomBytes(4).toString('hex')}`;
    const handle = runClaudeStreamTurn({
      executable,
      cwd: thread.cwd,
      prompt,
      permissionMode: thread.permissionMode,
      model: thread.model,
      externalSessionId: thread.externalSessionId,
      callbacks: {
        onSessionId: (id) => {
          thread.externalSessionId = id;
        },
        onTextDelta: (text) => {
          let existing = thread.items.find((i) => i.id === asstId);
          if (!existing) {
            existing = { id: asstId, kind: 'assistant', text: '', status: 'streaming', createdAt: Date.now() };
            this.appendItem(thread, existing);
          }
          existing.text += text;
          this.emitEvent({ type: 'item_delta', threadId: thread.id, itemId: asstId, delta: text });
        },
        onToolUse: (name, detail) => {
          this.appendItem(thread, {
            id: `tool-${crypto.randomBytes(4).toString('hex')}`,
            kind: 'command',
            title: name,
            text: detail,
            status: 'completed',
            createdAt: Date.now(),
          });
        },
        onComplete: (status, error) => {
          this.claudeCancels.delete(thread.id);
          thread.status = status;
          thread.updatedAt = Date.now();
          if (error) {
            this.appendItem(thread, {
              id: `err-${crypto.randomBytes(4).toString('hex')}`,
              kind: 'error',
              text: error,
              createdAt: Date.now(),
            });
          }
          void this.store.save();
          this.emitEvent({ type: 'turn_completed', threadId: thread.id, status, error });
          this.emitThreadPatch(thread);
        },
      },
    });
    this.claudeCancels.set(thread.id, handle.cancel);
  }

  private async startAcpTurn(
    thread: WorkbenchThread,
    executable: string,
    args: string[],
    prompt: string,
  ): Promise<void> {
    let session = this.acpSessions.get(thread.id);
    if (session && session.engine !== thread.engine) {
      session.client.close();
      this.acpSessions.delete(thread.id);
      session = undefined;
    }
    const nextAsstId = `asst-${crypto.randomBytes(4).toString('hex')}`;
    const nextReasonId = `reason-${crypto.randomBytes(4).toString('hex')}`;
    if (session) {
      session.asstId = nextAsstId;
      session.reasonId = nextReasonId;
    } else {
      const mcpConfig = this.options?.getMcpInjectionConfig
        ? await this.options.getMcpInjectionConfig().catch(() => null)
        : null;
      const sessionEntry: { client: AcpAgentClient; engine: WorkbenchEngineId; asstId: string; reasonId: string } = {
        client: null as unknown as AcpAgentClient,
        engine: thread.engine,
        asstId: nextAsstId,
        reasonId: nextReasonId,
      };
      const client = new AcpAgentClient({
        executable,
        args,
        cwd: thread.cwd,
        permissionMode: thread.permissionMode,
        mcpConfig,
        callbacks: {
          onTextDelta: (text) => {
            const t = this.store.getThread(thread.id);
            if (!t) return;
            const itemId = sessionEntry.asstId;
            let existing = t.items.find((i) => i.id === itemId);
            if (!existing) {
              existing = { id: itemId, kind: 'assistant', text: '', status: 'streaming', createdAt: Date.now() };
              this.appendItem(t, existing);
            }
            existing.text += text;
            this.emitEvent({ type: 'item_delta', threadId: t.id, itemId, delta: text });
          },
          onThoughtDelta: (text) => {
            const t = this.store.getThread(thread.id);
            if (!t) return;
            const itemId = sessionEntry.reasonId;
            let existing = t.items.find((i) => i.id === itemId);
            if (!existing) {
              existing = { id: itemId, kind: 'reasoning', text: '', status: 'streaming', createdAt: Date.now() };
              this.appendItem(t, existing);
            }
            existing.text += text;
            this.emitEvent({ type: 'item_delta', threadId: t.id, itemId, delta: text });
          },
          onToolCall: (update) => {
            const t = this.store.getThread(thread.id);
            if (!t) return;
            const kind =
              update.changes && update.changes.length > 0
                ? 'file_change'
                : update.kind === 'edit' || update.kind === 'delete'
                  ? 'file_change'
                  : 'command';
            this.upsertItem(t, {
              id: `acp-${update.toolCallId}`,
              kind,
              title: update.title || update.command || 'ACP tool',
              command: update.command,
              text: update.text || update.command || '',
              status: update.status || 'in_progress',
              ...(update.changes ? { changes: update.changes } : {}),
              createdAt: Date.now(),
            });
          },
          onApprovalRequest: (req) => this.handleApprovalRequest(thread.id, req),
          onExit: (err) => {
            this.acpSessions.delete(thread.id);
            const t = this.store.getThread(thread.id);
            if (t && (t.status === 'running' || t.status === 'awaiting_approval')) {
              this.failThread(t, err?.message || 'ACP 进程意外退出');
            }
          },
        },
      });
      try {
        await client.start();
      } catch (err) {
        this.failThread(thread, err instanceof Error ? err.message : String(err));
        return;
      }
      sessionEntry.client = client;
      session = sessionEntry;
      this.acpSessions.set(thread.id, session);
    }

    try {
      const sid = await session.client.ensureSession(thread.cwd, thread.externalSessionId);
      thread.externalSessionId = sid;
      await this.store.save();
      await session.client.promptTurn(prompt);
      const t = this.store.getThread(thread.id);
      if (t && (t.status === 'running' || t.status === 'awaiting_approval')) {
        t.status = 'completed';
        t.updatedAt = Date.now();
        void this.store.save();
        this.emitEvent({ type: 'turn_completed', threadId: t.id, status: 'completed' });
        this.emitThreadPatch(t);
      }
    } catch (err) {
      const t = this.store.getThread(thread.id);
      if (t && t.status !== 'interrupted') {
        this.failThread(t, err instanceof Error ? err.message : String(err));
      }
    }
  }

  async interruptThread(threadId: string): Promise<void> {
    const claudeCancel = this.claudeCancels.get(threadId);
    if (claudeCancel) {
      claudeCancel();
      this.claudeCancels.delete(threadId);
    }
    const acp = this.acpSessions.get(threadId);
    if (acp) {
      acp.client.cancel();
    }
    const codex = this.codexSessions.get(threadId);
    const thread = this.store.getThread(threadId);
    if (codex && thread?.externalSessionId && codex.turnId) {
      await codex.client.interruptTurn(thread.externalSessionId, codex.turnId);
    }
    for (const [id, entry] of this.pendingApprovals) {
      if (entry.threadId === threadId) {
        this.resolveApproval(id, 'decline');
      }
    }
    if (thread && (thread.status === 'running' || thread.status === 'awaiting_approval')) {
      thread.status = 'interrupted';
      thread.updatedAt = Date.now();
      await this.store.save();
      this.emitThreadPatch(thread);
    }
  }

  async getDiff(threadId: string): Promise<WorkbenchDiffFile[]> {
    await this.store.load();
    const thread = this.store.getThread(threadId);
    if (!thread) throw new Error('Thread not found');
    return getGitDiff(thread.cwd);
  }

  async discardFile(threadId: string, filePath: string): Promise<WorkbenchDiffFile[]> {
    await this.store.load();
    const thread = this.store.getThread(threadId);
    if (!thread) throw new Error('Thread not found');
    await discardGitFile(thread.cwd, filePath);
    return getGitDiff(thread.cwd);
  }

  async commit(threadId: string, message: string): Promise<{ commit: string }> {
    await this.store.load();
    const thread = this.store.getThread(threadId);
    if (!thread) throw new Error('Thread not found');
    return commitGitChanges(thread.cwd, message);
  }

  async runCommand(
    threadId: string,
    command: string,
  ): Promise<{ stdout: string; stderr: string; exitCode: number; item: WorkbenchItem }> {
    await this.store.load();
    const thread = this.store.getThread(threadId);
    if (!thread) throw new Error('Thread not found');
    const result = await runOneShotCommand(thread.cwd, command);
    const item: WorkbenchItem = {
      id: `cmd-${crypto.randomBytes(4).toString('hex')}`,
      kind: 'command',
      title: command,
      command,
      text: [result.stdout, result.stderr].filter(Boolean).join('\n'),
      exitCode: result.exitCode,
      status: result.exitCode === 0 ? 'completed' : 'failed',
      createdAt: Date.now(),
    };
    this.appendItem(thread, item);
    await this.store.save();
    return { ...result, item };
  }

  private appendItem(thread: WorkbenchThread, item: WorkbenchItem): void {
    thread.items.push(item);
    if (thread.items.length > 500) {
      thread.items = thread.items.slice(-500);
    }
    this.emitEvent({ type: 'item_upsert', threadId: thread.id, item });
  }

  private upsertItem(thread: WorkbenchThread, item: WorkbenchItem): void {
    const idx = thread.items.findIndex((i) => i.id === item.id);
    if (idx >= 0) thread.items[idx] = { ...thread.items[idx], ...item };
    else thread.items.push(item);
    if (thread.items.length > 500) {
      thread.items = thread.items.slice(-500);
    }
    this.emitEvent({ type: 'item_upsert', threadId: thread.id, item });
  }

  private failThread(thread: WorkbenchThread, message: string): void {
    thread.status = 'failed';
    thread.updatedAt = Date.now();
    this.appendItem(thread, {
      id: `err-${crypto.randomBytes(4).toString('hex')}`,
      kind: 'error',
      text: message,
      createdAt: Date.now(),
    });
    void this.store.save();
    this.emitEvent({ type: 'turn_completed', threadId: thread.id, status: 'failed', error: message });
    this.emitThreadPatch(thread);
  }

  private emitThreadPatch(thread: WorkbenchThread): void {
    this.emitEvent({
      type: 'thread_updated',
      threadId: thread.id,
      thread: {
        id: thread.id,
        title: thread.title,
        status: thread.status,
        engine: thread.engine,
        model: thread.model,
        effort: thread.effort,
        permissionMode: thread.permissionMode,
        externalSessionId: thread.externalSessionId,
        pendingApprovals: thread.pendingApprovals,
        updatedAt: thread.updatedAt,
      },
    });
  }

  dispose(): void {
    for (const [, session] of this.codexSessions) {
      session.client.close();
    }
    this.codexSessions.clear();
    for (const [, session] of this.acpSessions) {
      session.client.close();
    }
    this.acpSessions.clear();
    for (const [, cancel] of this.claudeCancels) {
      cancel();
    }
    this.claudeCancels.clear();
    this.pendingApprovals.clear();
  }
}
