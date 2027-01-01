import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { probeCodexCli } from '../codex-bridge.js';
import {
  assertSafeShellCommand,
  expandHomeAndFileUrl,
  INTERPRETER_EXECUTABLES,
  isSensitiveCanonical,
  isSensitivePath,
  realpathNearestSync,
  SensitivePathError,
  SHELL_EXECUTABLES,
  splitEnvSplitString,
  unwrapWrapperCommand,
  WRAPPER_EXECUTABLES,
} from '../local-exec.js';
import { LocalPermissionStore } from '../local-permissions.js';
import { probeClaudeCli, runClaudeStreamTurn } from './claude-code.js';
import { AcpAgentClient, probeAcpEngines, type AcpMcpInjectionConfig } from './acp-client.js';
import {
  CodexAppServerClient,
  discoverCodexModels,
  discoverLocalCodexSessions,
  normalizeEffort,
  readLocalCodexSessionPreview,
} from './codex-app-server.js';
import { WorkbenchPtyManager, type PtyClientListener } from './pty-manager.js';
import { WorkbenchStore } from './store.js';
import type {
  WorkbenchApprovalDecision,
  WorkbenchApprovalRequest,
  WorkbenchApprovalResponse,
  WorkbenchCheckpoint,
  WorkbenchCustomPaths,
  WorkbenchDiffFile,
  WorkbenchDiffSummary,
  WorkbenchEngineId,
  WorkbenchEngineInfo,
  WorkbenchEvent,
  WorkbenchImageAttachment,
  WorkbenchItem,
  WorkbenchLifecycleEvent,
  WorkbenchLocalSession,
  WorkbenchPermissionMode,
  WorkbenchProject,
  WorkbenchReviewCommentInput,
  WorkbenchSnapshot,
  WorkbenchStoredImage,
  WorkbenchThread,
} from './types.js';
import {
  browseLocalDirectory,
  commitGitChanges,
  createGitCheckpoint,
  createGitPullRequest,
  createGitWorktree,
  detectGitRepo,
  discardGitFile,
  getGitDiff,
  getGitDiffSummary,
  listGitBranches,
  openPathInApp,
  pushGitBranch,
  removeGitWorktree,
  revertToGitCheckpoint,
  runOneShotCommand,
} from './workspace.js';

export type {
  WorkbenchEvent,
  WorkbenchSnapshot,
  WorkbenchThread,
  WorkbenchProject,
  WorkbenchDiffFile,
  WorkbenchDiffSummary,
  WorkbenchCheckpoint,
  WorkbenchLocalSession,
  WorkbenchLifecycleEvent,
  WorkbenchImageAttachment,
  WorkbenchCustomPaths,
};

const MAX_IMAGES_PER_TURN = 8;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_CHECKPOINTS_PER_THREAD = 30;
const DISALLOWED_CLI_SCRIPT_EXT_RE =
  /\.(?:sh|bash|zsh|dash|ksh|csh|tcsh|fish|ps1|psm1|psd1|py|pyw|rb|pl|php|vbs|vbe|jse|wsf|wsh|scpt|applescript|js|mjs|cjs|ts)$/i;

const ALLOWED_IMAGE_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/svg+xml': '.svg',
};

function sanitizeImageFileName(raw: string | undefined, mimeType: string): string {
  const ext = ALLOWED_IMAGE_EXT[mimeType.toLowerCase()] ?? '.png';
  const base = path
    .basename(raw || 'image')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/\.[^.]+$/, '')
    .slice(0, 40) || 'image';
  return `${Date.now()}-${crypto.randomBytes(3).toString('hex')}-${base}${ext}`;
}

interface ActiveCodexSession {
  client: CodexAppServerClient;
  turnId?: string;
}

interface PendingApprovalEntry {
  resolve: (response: WorkbenchApprovalResponse) => void;
  threadId: string;
  itemId: string;
  rpcId: string | number;
}

export interface CodingWorkbenchServiceOptions {
  codexExecutable?: string;
  codexArgs?: string[];
  agyExecutable?: string;
  acpCommand?: string;
  worktreesBaseDir?: string;
  mediaBaseDir?: string;
  getMcpInjectionConfig?: () => Promise<AcpMcpInjectionConfig | null>;
  onLifecycleEvent?: (event: WorkbenchLifecycleEvent) => void;
  permissionStore?: LocalPermissionStore;
  userDataDir?: string;
  homeDir?: string;
}

export class CodingWorkbenchService {
  private readonly store: WorkbenchStore;
  private readonly worktreesBaseDir: string;
  private readonly mediaBaseDir: string;
  private readonly codexSessions = new Map<string, ActiveCodexSession>();
  private readonly acpSessions = new Map<
    string,
    { client: AcpAgentClient; engine: WorkbenchEngineId; asstId: string; reasonId: string }
  >();
  private readonly claudeCancels = new Map<string, () => void>();
  private readonly pendingApprovals = new Map<string, PendingApprovalEntry>();
  private readonly turnStartedAt = new Map<string, number>();
  private readonly eventListeners = new Set<(event: WorkbenchEvent) => void>();
  private readonly permissionStore: LocalPermissionStore;
  private cachedEngines: WorkbenchEngineInfo[] | null = null;
  private cachedAcpArgs = new Map<string, string[]>();
  readonly ptyManager = new WorkbenchPtyManager();

  constructor(
    private readonly dataDir: string,
    private readonly emitEvent: (event: WorkbenchEvent) => void,
    private readonly options?: CodingWorkbenchServiceOptions,
  ) {
    this.store = new WorkbenchStore(path.join(dataDir, 'coding-workbench.json'));
    this.worktreesBaseDir = options?.worktreesBaseDir ?? path.join(dataDir, 'workbench-worktrees');
    this.mediaBaseDir = options?.mediaBaseDir ?? path.join(dataDir, 'workbench-media');
    this.permissionStore =
      options?.permissionStore ??
      new LocalPermissionStore({
        baseDir: path.join(dataDir, 'local-exec'),
        defaultPermission: 'ask',
      });
  }

  subscribe(listener: (event: WorkbenchEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  private emit(event: WorkbenchEvent): void {
    try {
      this.emitEvent(event);
    } catch {
      // ignore listener errors
    }
    for (const listener of this.eventListeners) {
      try {
        listener(event);
      } catch {
        // ignore listener errors
      }
    }
  }

  private emitLifecycle(ev: WorkbenchLifecycleEvent): void {
    try {
      this.options?.onLifecycleEvent?.(ev);
    } catch {
      // ignore
    }
  }

  private getPathGuardOptions(): {
    homeDir: string;
    userDataDir: string;
    rawOptions: { homeDir: string; userDataDir: string; exemptRoots: readonly string[] };
    realOptions: { homeDir: string; userDataDir: string; exemptRoots: readonly string[] };
  } {
    const homeDir = this.options?.homeDir ?? os.homedir();
    const userDataDir = this.options?.userDataDir ?? this.dataDir;
    const exemptRoots = [this.worktreesBaseDir];
    return {
      homeDir,
      userDataDir,
      rawOptions: { homeDir, userDataDir, exemptRoots },
      realOptions: {
        homeDir: realpathNearestSync(homeDir),
        userDataDir: realpathNearestSync(userDataDir),
        exemptRoots: exemptRoots.map((r) => realpathNearestSync(r)),
      },
    };
  }

  private assertPathNotSensitive(targetPath: string, messagePrefix = 'Access to sensitive path is blocked'): string {
    const { homeDir, rawOptions, realOptions } = this.getPathGuardOptions();
    const expanded = expandHomeAndFileUrl(targetPath.trim(), homeDir);
    const resolved = path.resolve(expanded);
    if (isSensitiveCanonical(resolved, rawOptions, realOptions)) {
      throw new SensitivePathError(`${messagePrefix}: ${resolved}`);
    }
    return resolved;
  }

  private validateCustomBinaryPath(rawPath: string | undefined, label: string): string | undefined {
    const trimmed = typeof rawPath === 'string' ? rawPath.trim() : '';
    if (!trimmed) return undefined;
    if (trimmed.length > 2048 || /[\r\n\0|&;<>()$`*?{}[\]'"]/.test(trimmed)) {
      throw new SensitivePathError(`Invalid ${label} path: unsafe characters are not allowed`);
    }
    const { homeDir, rawOptions, realOptions } = this.getPathGuardOptions();
    const expanded = expandHomeAndFileUrl(trimmed, homeDir);
    if (/\s/.test(trimmed)) {
      let isExistingFile = false;
      try {
        isExistingFile = fsSync.statSync(expanded).isFile();
      } catch {
        isExistingFile = false;
      }
      if (!isExistingFile) {
        throw new SensitivePathError(`Invalid ${label} path: arguments or whitespace are not allowed`);
      }
    }
    if (isSensitivePath(trimmed, rawOptions) || isSensitivePath(trimmed, realOptions)) {
      throw new SensitivePathError(`${label} path is protected: ${trimmed}`);
    }
    if (
      trimmed.includes('/') ||
      trimmed.includes('\\') ||
      trimmed.startsWith('~') ||
      trimmed.startsWith('$') ||
      trimmed.startsWith('%') ||
      trimmed.startsWith('file://')
    ) {
      const resolved = path.resolve(expanded);
      if (isSensitiveCanonical(resolved, rawOptions, realOptions)) {
        throw new SensitivePathError(`${label} path is protected: ${resolved}`);
      }
    }
    const base = path.basename(trimmed).toLowerCase();
    const realBase = path.basename(realpathNearestSync(expanded)).toLowerCase();
    if (
      SHELL_EXECUTABLES.has(base) ||
      INTERPRETER_EXECUTABLES.has(base) ||
      WRAPPER_EXECUTABLES.has(base) ||
      SHELL_EXECUTABLES.has(realBase) ||
      INTERPRETER_EXECUTABLES.has(realBase) ||
      WRAPPER_EXECUTABLES.has(realBase) ||
      DISALLOWED_CLI_SCRIPT_EXT_RE.test(trimmed)
    ) {
      throw new SensitivePathError(`Disallowed ${label} executable: ${trimmed}`);
    }
    return trimmed;
  }

  private validateCustomAcpCommand(rawCommand: string | undefined): string | undefined {
    const trimmed = typeof rawCommand === 'string' ? rawCommand.trim() : '';
    if (!trimmed) return undefined;
    if (trimmed.length > 2048 || /[\r\n\0|&;<>()$`*?{}[\]]/.test(trimmed)) {
      throw new SensitivePathError('Invalid acpCommand: shell metacharacters are not allowed');
    }
    const { homeDir, userDataDir, rawOptions, realOptions } = this.getPathGuardOptions();
    assertSafeShellCommand({
      command: trimmed,
      cwd: homeDir,
      homeDir,
      userDataDir,
      exemptRoots: [this.worktreesBaseDir],
    });
    const tokens = splitEnvSplitString(trimmed);
    if (tokens.length === 0) {
      throw new SensitivePathError('Invalid acpCommand: command must be non-empty');
    }
    const unwrapped = unwrapWrapperCommand(tokens[0]!, tokens.slice(1));
    if (
      SHELL_EXECUTABLES.has(unwrapped.execBase) ||
      INTERPRETER_EXECUTABLES.has(unwrapped.execBase) ||
      WRAPPER_EXECUTABLES.has(unwrapped.execBase) ||
      DISALLOWED_CLI_SCRIPT_EXT_RE.test(unwrapped.command)
    ) {
      throw new SensitivePathError(`Disallowed acpCommand executable: ${unwrapped.command}`);
    }
    for (const tok of tokens) {
      const expanded = expandHomeAndFileUrl(tok, homeDir);
      if (isSensitivePath(tok, rawOptions) || isSensitivePath(tok, realOptions)) {
        throw new SensitivePathError(`acpCommand references protected path: ${tok}`);
      }
      if (
        tok.includes('/') ||
        tok.includes('\\') ||
        tok.startsWith('~') ||
        tok.startsWith('$') ||
        tok.startsWith('%') ||
        tok.startsWith('file://')
      ) {
        const resolved = path.resolve(expanded);
        if (isSensitiveCanonical(resolved, rawOptions, realOptions)) {
          throw new SensitivePathError(`acpCommand references protected path: ${resolved}`);
        }
      }
    }
    return trimmed;
  }

  getCustomCliPaths(): WorkbenchCustomPaths {
    return this.store.getCustomPaths();
  }

  async setCustomCliPaths(
    paths: WorkbenchCustomPaths,
    options?: { approvalId?: string },
  ): Promise<WorkbenchEngineInfo[]> {
    const sanitized: WorkbenchCustomPaths = {
      ...(paths.codexPath !== undefined ? { codexPath: this.validateCustomBinaryPath(paths.codexPath, 'codexPath') } : {}),
      ...(paths.claudePath !== undefined ? { claudePath: this.validateCustomBinaryPath(paths.claudePath, 'claudePath') } : {}),
      ...(paths.agyPath !== undefined ? { agyPath: this.validateCustomBinaryPath(paths.agyPath, 'agyPath') } : {}),
      ...(paths.acpCommand !== undefined ? { acpCommand: this.validateCustomAcpCommand(paths.acpCommand) } : {}),
    };
    const targetSummary = JSON.stringify(sanitized);
    await this.permissionStore.checkAndConsume({
      tool: 'workbench.setEnginePaths',
      target: targetSummary,
      isMutating: true,
      approvalId: options?.approvalId,
    });
    await this.store.load();
    this.store.setCustomPaths(sanitized);
    await this.store.save();
    const engines = await this.detectEngines(true);
    this.emit({ type: 'engines_updated', threadId: '', engines });
    return engines;
  }

  async authorizeTerminalAttach(
    threadId: string,
    options?: { approvalId?: string },
  ): Promise<WorkbenchThread> {
    await this.store.load();
    const thread = this.store.getThread(threadId);
    if (!thread) {
      throw Object.assign(new Error('Thread not found'), { status: 404 });
    }
    this.assertPathNotSensitive(thread.cwd, 'Terminal working directory is protected');
    await this.permissionStore.checkAndConsume({
      tool: 'workbench.terminal',
      target: thread.cwd,
      isMutating: true,
      approvalId: options?.approvalId,
    });
    return thread;
  }

  async attachTerminal(
    threadId: string,
    cols: number,
    rows: number,
    listener: PtyClientListener,
    options?: { approvalId?: string },
  ) {
    const thread = await this.authorizeTerminalAttach(threadId, options);
    return this.ptyManager.attach(thread.id, thread.cwd, cols, rows, listener);
  }

  async detectEngines(force = false): Promise<WorkbenchEngineInfo[]> {
    await this.store.load();
    if (this.cachedEngines && !force) return this.cachedEngines;
    const customPaths = this.store.getCustomPaths();
    const [codexProbe, codexModels, claudeInfo, acpProbed] = await Promise.all([
      this.options?.codexExecutable
        ? Promise.resolve({ available: true, path: this.options.codexExecutable, version: undefined })
        : probeCodexCli({ customPath: customPaths.codexPath }),
      discoverCodexModels(),
      probeClaudeCli({ customPath: customPaths.claudePath }),
      probeAcpEngines({
        customAgyPath: customPaths.agyPath ?? this.options?.agyExecutable,
        customAcpCommand: customPaths.acpCommand ?? this.options?.acpCommand,
      }),
    ]);
    const codexInfo: WorkbenchEngineInfo = {
      id: 'codex',
      name: 'Codex',
      available: codexProbe.available,
      executable: codexProbe.path,
      version: codexProbe.version,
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
      customPaths: this.store.getCustomPaths(),
      projects: this.store.getProjects(),
      threads: this.store.getThreads(),
    };
  }

  getRuntimeSummary(): {
    engines: { codex: boolean; claude: boolean; agy: boolean; acp: boolean };
    runningCount: number;
    waitingCount: number;
  } {
    const codex = this.cachedEngines?.find((e) => e.id === 'codex')?.available ?? false;
    const claude = this.cachedEngines?.find((e) => e.id === 'claude')?.available ?? false;
    const agy = this.cachedEngines?.find((e) => e.id === 'agy')?.available ?? false;
    const acp = this.cachedEngines?.find((e) => e.id === 'acp')?.available ?? false;
    let runningCount = 0;
    let waitingCount = 0;
    for (const t of this.store.getThreads()) {
      if (t.status === 'running') runningCount += 1;
      else if (t.status === 'awaiting_approval') waitingCount += 1;
    }
    return { engines: { codex, claude, agy, acp }, runningCount, waitingCount };
  }

  async browseDirectory(dirPath?: string) {
    const { homeDir, userDataDir } = this.getPathGuardOptions();
    return browseLocalDirectory(dirPath, {
      homeDir,
      userDataDir,
      exemptRoots: [this.worktreesBaseDir],
    });
  }

  async listBranches(projectId: string): Promise<{ current?: string; branches: string[] }> {
    await this.store.load();
    const project = this.store.getProjects().find((p) => p.id === projectId);
    if (!project) throw new Error('Project not found');
    return listGitBranches(project.path);
  }

  async addProject(dirPath: string): Promise<WorkbenchProject> {
    await this.store.load();
    const trimmed = dirPath.trim();
    if (!trimmed) throw new Error('Project path is required');
    const resolved = this.assertPathNotSensitive(trimmed, 'Project path is protected');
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
    baseBranch?: string;
  }): Promise<WorkbenchThread> {
    await this.store.load();
    const project = this.store.getProjects().find((p) => p.id === input.projectId);
    if (!project) throw new Error('Project not found');
    this.assertPathNotSensitive(project.path, 'Project path is protected');
    const shortId = crypto.randomBytes(4).toString('hex');
    let cwd = project.path;
    let worktreePath: string | undefined;
    let branch = project.branch;

    if (input.useWorktree && project.isGitRepo) {
      const wt = await createGitWorktree(project.path, shortId, input.branch, {
        baseBranch: input.baseBranch,
        worktreesBaseDir: this.worktreesBaseDir,
      });
      cwd = wt.worktreePath;
      worktreePath = wt.worktreePath;
      branch = wt.branch;
    }
    this.assertPathNotSensitive(cwd, 'Thread working directory is protected');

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
      externalSessionIds: {},
      checkpoints: [],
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

  async updateThread(
    threadId: string,
    patch: {
      title?: string;
      engine?: WorkbenchEngineId;
      model?: string;
      effort?: string;
      permissionMode?: WorkbenchPermissionMode;
    },
  ): Promise<WorkbenchThread> {
    await this.store.load();
    const thread = this.store.getThread(threadId);
    if (!thread) throw new Error('Thread not found');
    if (patch.title !== undefined && patch.title.trim()) {
      thread.title = patch.title.trim().slice(0, 120);
    }
    if (patch.engine && patch.engine !== thread.engine) {
      if (!thread.externalSessionIds) thread.externalSessionIds = {};
      if (thread.externalSessionId) {
        thread.externalSessionIds[thread.engine] = thread.externalSessionId;
      }
      thread.engine =
        patch.engine === 'claude' || patch.engine === 'agy' || patch.engine === 'acp'
          ? patch.engine
          : 'codex';
      thread.externalSessionId = thread.externalSessionIds[thread.engine];
    }
    if (patch.model !== undefined) {
      thread.model = patch.model.trim() || undefined;
    }
    if (patch.effort !== undefined) {
      thread.effort = normalizeEffort(patch.effort);
    }
    if (patch.permissionMode) {
      thread.permissionMode = patch.permissionMode;
    }
    thread.updatedAt = Date.now();
    await this.store.save();
    this.emitThreadPatch(thread);
    return thread;
  }

  async deleteThread(
    threadId: string,
    options?: { cleanupWorktree?: boolean; deleteBranch?: boolean },
  ): Promise<void> {
    await this.store.load();
    const thread = this.store.getThread(threadId);
    await this.interruptThread(threadId);
    this.ptyManager.closeThread(threadId);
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
    if (thread?.worktreePath && options?.cleanupWorktree) {
      const project = this.store.getProjects().find((p) => p.id === thread.projectId);
      if (project) {
        await removeGitWorktree(project.path, thread.worktreePath, {
          branch: thread.branch,
          deleteBranch: Boolean(options.deleteBranch),
        }).catch(() => {});
      }
    }
    this.store.removeThread(threadId);
    await this.store.save();
  }

  private async persistImages(
    threadId: string,
    images: WorkbenchImageAttachment[] | undefined,
  ): Promise<Array<WorkbenchStoredImage & { filePath: string }>> {
    if (!Array.isArray(images) || images.length === 0) return [];
    if (images.length > MAX_IMAGES_PER_TURN) {
      throw new Error(`Too many images (max ${MAX_IMAGES_PER_TURN} per turn)`);
    }
    const dir = path.join(this.mediaBaseDir, threadId);
    await fs.mkdir(dir, { recursive: true });
    const out: Array<WorkbenchStoredImage & { filePath: string }> = [];
    for (const img of images) {
      const mimeType = String(img.mimeType || 'image/png').toLowerCase().trim();
      if (!ALLOWED_IMAGE_EXT[mimeType]) {
        throw new Error(`Unsupported image MIME type: ${mimeType}`);
      }
      const cleanB64 = String(img.dataBase64 || '').replace(/^data:[^;]+;base64,/i, '').trim();
      const bytes = Buffer.from(cleanB64, 'base64');
      if (bytes.length === 0) continue;
      if (bytes.length > MAX_IMAGE_BYTES) {
        throw new Error(`Image "${img.name || 'image'}" exceeds 10 MiB limit`);
      }
      const fileName = sanitizeImageFileName(img.name, mimeType);
      const filePath = path.join(dir, fileName);
      await fs.writeFile(filePath, bytes);
      out.push({
        name: img.name,
        mimeType,
        fileName,
        filePath,
        url: `/api/media/${encodeURIComponent(threadId)}/${encodeURIComponent(fileName)}`,
        sizeBytes: bytes.length,
      });
    }
    return out;
  }

  async getMediaFile(threadId: string, fileName: string): Promise<{ bytes: Buffer; mimeType: string } | null> {
    const safeThread = threadId.replace(/[^a-zA-Z0-9_-]/g, '');
    const safeName = path.basename(fileName);
    if (!safeThread || !safeName || safeName.includes('..')) return null;
    const target = path.resolve(this.mediaBaseDir, safeThread, safeName);
    const root = path.resolve(this.mediaBaseDir);
    if (!target.startsWith(root + path.sep)) return null;
    try {
      const bytes = await fs.readFile(target);
      const ext = path.extname(safeName).toLowerCase();
      const mimeType =
        ext === '.jpg' || ext === '.jpeg'
          ? 'image/jpeg'
          : ext === '.webp'
            ? 'image/webp'
            : ext === '.gif'
              ? 'image/gif'
              : ext === '.svg'
                ? 'image/svg+xml'
                : 'image/png';
      return { bytes, mimeType };
    } catch {
      return null;
    }
  }

  private buildHandoffPromptIfNeeded(thread: WorkbenchThread, prompt: string): string {
    const hasEngineSession = Boolean(
      thread.externalSessionIds?.[thread.engine] || (thread.externalSessionId && !thread.importedFrom),
    );
    if (hasEngineSession || thread.items.length <= 1) return prompt;
    const recent = thread.items
      .filter((i) => i.kind === 'user' || i.kind === 'assistant')
      .slice(-8)
      .map((i) => `${i.kind === 'user' ? 'User' : 'Assistant'}: ${i.text.slice(0, 600)}`)
      .join('\n\n');
    if (!recent) return prompt;
    return `Previous conversation context in this thread:\n---\n${recent}\n---\n\nContinue with this request:\n${prompt}`;
  }

  async sendTurn(input: {
    threadId: string;
    prompt: string;
    images?: WorkbenchImageAttachment[];
    engine?: WorkbenchEngineId;
    model?: string;
    effort?: string;
    permissionMode?: WorkbenchPermissionMode;
  }): Promise<void> {
    await this.store.load();
    const thread = this.store.getThread(input.threadId);
    if (!thread) throw new Error('Thread not found');
    const rawPrompt = String(input.prompt ?? '').trim();
    const hasImages = Array.isArray(input.images) && input.images.length > 0;
    if (!rawPrompt && !hasImages) throw new Error('Prompt or image is required');
    if (thread.status === 'running') throw new Error('A turn is already running on this thread');
    if (thread.status === 'awaiting_approval') {
      throw new Error('An approval request is pending on this thread; resolve or interrupt it before sending a turn');
    }

    // Cross-engine handoff: save previous engine session ID before switching
    if (input.engine && input.engine !== thread.engine) {
      if (!thread.externalSessionIds) thread.externalSessionIds = {};
      if (thread.externalSessionId) {
        thread.externalSessionIds[thread.engine] = thread.externalSessionId;
      }
      thread.engine = input.engine;
      thread.externalSessionId = thread.externalSessionIds[input.engine];
    }
    if (input.model !== undefined) thread.model = input.model.trim() || undefined;
    if (input.effort !== undefined) thread.effort = normalizeEffort(input.effort);
    if (input.permissionMode) thread.permissionMode = input.permissionMode;

    const storedImages = await this.persistImages(thread.id, input.images);

    // Auto-create pre-turn Git checkpoint (non-fatal if not a git repo)
    let checkpointId: string | undefined;
    const turnIndex = thread.items.filter((i) => i.kind === 'user').length + 1;
    const cpId = `cp-${turnIndex}-${crypto.randomBytes(3).toString('hex')}`;
    const cpData = await createGitCheckpoint(thread.cwd, thread.id, cpId);
    if (cpData) {
      checkpointId = cpId;
      const cp: WorkbenchCheckpoint = {
        id: cpId,
        turnIndex,
        label: (rawPrompt || 'Image turn').slice(0, 48),
        treeHash: cpData.treeHash,
        headCommit: cpData.headCommit,
        createdAt: Date.now(),
      };
      thread.checkpoints = [...(thread.checkpoints ?? []), cp].slice(-MAX_CHECKPOINTS_PER_THREAD);
    }

    const userItem: WorkbenchItem = {
      id: `user-${crypto.randomBytes(5).toString('hex')}`,
      kind: 'user',
      text: rawPrompt || '（发送了图片）',
      ...(storedImages.length > 0
        ? { images: storedImages.map((im) => ({ name: im.name, mimeType: im.mimeType, url: im.url })) }
        : {}),
      ...(checkpointId ? { checkpointId } : {}),
      createdAt: Date.now(),
    };
    this.appendItem(thread, userItem);
    thread.status = 'running';
    thread.updatedAt = Date.now();
    this.turnStartedAt.set(thread.id, Date.now());
    if (thread.items.filter((i) => i.kind === 'user').length === 1 && thread.title.startsWith('任务 ')) {
      thread.title = (rawPrompt || '图片任务').slice(0, 48);
    }
    await this.store.save();
    this.emitThreadPatch(thread);

    const effectivePrompt = this.buildHandoffPromptIfNeeded(thread, rawPrompt);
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
      await this.startAcpTurn(thread, info.executable, this.cachedAcpArgs.get(thread.engine) ?? [], effectivePrompt);
      return;
    }
    if (thread.engine === 'claude') {
      const claude = engines.find((e) => e.id === 'claude');
      if (!claude?.available || !claude.executable) {
        this.failThread(thread, '未检测到本机 Claude Code CLI (claude)');
        return;
      }
      this.startClaudeTurn(thread, claude.executable, effectivePrompt, storedImages);
      return;
    }

    const codex = engines.find((e) => e.id === 'codex');
    if (!codex?.available || !codex.executable) {
      this.failThread(thread, '未检测到本机 Codex CLI (codex)');
      return;
    }
    await this.startCodexTurn(thread, codex.executable, effectivePrompt, storedImages);
  }

  private async startCodexTurn(
    thread: WorkbenchThread,
    executable: string,
    prompt: string,
    images: Array<{ filePath: string }>,
  ): Promise<void> {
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
      try {
        await client.start();
      } catch (err) {
        this.failThread(thread, err instanceof Error ? err.message : String(err));
        return;
      }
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
      if (!thread.externalSessionIds) thread.externalSessionIds = {};
      thread.externalSessionIds.codex = extThreadId;
      await this.store.save();
      const turnId = await session.client.startTurn({
        threadId: extThreadId,
        cwd: thread.cwd,
        prompt,
        images,
        permissionMode: thread.permissionMode,
        model: thread.model,
        effort: thread.effort,
      });
      session.turnId = turnId;
    } catch (err) {
      this.failThread(thread, err instanceof Error ? err.message : String(err));
    }
  }

  private getProjectName(projectId: string): string | undefined {
    return this.store.getProjects().find((p) => p.id === projectId)?.name;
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
      this.emit({ type: 'item_delta', threadId, itemId, delta });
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
      this.emit({ type: 'item_delta', threadId, itemId, delta });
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
      this.declineThreadPendingApprovals(thread.id, thread);
      if (turn.error?.message) {
        this.appendItem(thread, {
          id: `err-${crypto.randomBytes(4).toString('hex')}`,
          kind: 'error',
          text: turn.error.message,
          createdAt: Date.now(),
        });
      }
      const startedAt = this.turnStartedAt.get(thread.id);
      this.turnStartedAt.delete(thread.id);
      const elapsedSec = startedAt ? Math.max(0, Math.round((Date.now() - startedAt) / 1000)) : undefined;
      const latestAssistant = [...thread.items].reverse().find((i) => i.kind === 'assistant');

      void this.store.save();
      this.emit({ type: 'turn_completed', threadId, status, error: turn.error?.message });
      this.emitThreadPatch(thread);
      if (status === 'completed' || status === 'failed') {
        this.emitLifecycle({
          kind: 'task_done',
          threadId: thread.id,
          title: thread.title,
          projectId: thread.projectId,
          projectName: this.getProjectName(thread.projectId),
          branch: thread.branch,
          engine: thread.engine,
          elapsedSec,
          latestReply: latestAssistant?.text.slice(0, 400) || turn.error?.message,
        });
      }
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
      this.emit({ type: 'error', threadId, error: message });
    }
  }

  private handleApprovalRequest(
    threadId: string,
    req: {
      id: string | number;
      kind: WorkbenchApprovalRequest['kind'];
      title: string;
      detail: string;
      command?: string;
      filePath?: string;
      cwd?: string;
      questions?: WorkbenchApprovalRequest['questions'];
    },
  ): Promise<WorkbenchApprovalResponse> {
    const thread = this.store.getThread(threadId);
    if (!thread) return Promise.resolve({ decision: 'decline' });
    const rawRpcId = String(req.id);
    const baseApprovalId = `${threadId}:${rawRpcId}`;
    let approvalId = baseApprovalId;
    while (this.pendingApprovals.has(approvalId)) {
      approvalId = `${baseApprovalId}:${crypto.randomBytes(3).toString('hex')}`;
    }
    const approval: WorkbenchApprovalRequest = {
      id: approvalId,
      threadId,
      kind: req.kind,
      title: req.title,
      detail: req.detail,
      command: req.command,
      filePath: req.filePath,
      cwd: req.cwd,
      ...(req.questions ? { questions: req.questions } : {}),
      createdAt: Date.now(),
    };
    const itemId = `approval-${approvalId}`;
    this.appendItem(thread, {
      id: itemId,
      kind: 'approval',
      approvalKind: req.kind,
      title: req.title,
      text: req.detail,
      command: req.command,
      approvalId,
      ...(req.questions ? { questions: req.questions } : {}),
      status: 'pending',
      createdAt: approval.createdAt,
    });
    thread.pendingApprovals.push(approval);
    thread.status = 'awaiting_approval';
    thread.updatedAt = Date.now();

    return new Promise((resolve) => {
      this.pendingApprovals.set(approvalId, { resolve, threadId, itemId, rpcId: req.id });
      this.emit({ type: 'approval_requested', threadId, approval });
      this.emitThreadPatch(thread);
      this.emitLifecycle({
        kind: 'waiting_for_user',
        threadId: thread.id,
        title: thread.title,
        projectId: thread.projectId,
        projectName: this.getProjectName(thread.projectId),
        branch: thread.branch,
        engine: thread.engine,
        approvalId,
        approvalTitle: req.title,
        approvalDetail: req.detail.slice(0, 300),
      });
    });
  }

  resolveApproval(
    approvalId: string,
    decision: WorkbenchApprovalDecision,
    answers?: Record<string, string>,
  ): boolean {
    const entry = this.pendingApprovals.get(approvalId);
    if (!entry) return false;
    this.pendingApprovals.delete(approvalId);
    const thread = this.store.getThread(entry.threadId);
    if (thread) {
      thread.pendingApprovals = thread.pendingApprovals.filter((a) => a.id !== approvalId);
      const item = thread.items.find((i) => i.id === entry.itemId);
      if (item) {
        item.approvalDecision = decision;
        if (answers) item.answers = answers;
        item.status = decision === 'decline' ? 'declined' : 'approved';
        this.emit({ type: 'item_upsert', threadId: thread.id, item });
      }
      if (thread.pendingApprovals.length === 0 && thread.status === 'awaiting_approval') {
        thread.status = 'running';
      }
      thread.updatedAt = Date.now();
      this.emit({ type: 'approval_resolved', threadId: thread.id, approvalId, decision, answers });
      this.emitThreadPatch(thread);
    }
    entry.resolve({ decision, answers });
    return true;
  }

  private startClaudeTurn(
    thread: WorkbenchThread,
    executable: string,
    prompt: string,
    images: Array<{ filePath: string; name?: string }>,
  ): void {
    const asstId = `asst-${crypto.randomBytes(4).toString('hex')}`;
    const reasonId = `reason-${crypto.randomBytes(4).toString('hex')}`;
    const handle = runClaudeStreamTurn({
      executable,
      cwd: thread.cwd,
      prompt,
      images,
      permissionMode: thread.permissionMode,
      model: thread.model,
      externalSessionId: thread.externalSessionId,
      callbacks: {
        onSessionId: (id) => {
          thread.externalSessionId = id;
          if (!thread.externalSessionIds) thread.externalSessionIds = {};
          thread.externalSessionIds.claude = id;
        },
        onTextDelta: (text) => {
          let existing = thread.items.find((i) => i.id === asstId);
          if (!existing) {
            existing = { id: asstId, kind: 'assistant', text: '', status: 'streaming', createdAt: Date.now() };
            this.appendItem(thread, existing);
          }
          existing.text += text;
          this.emit({ type: 'item_delta', threadId: thread.id, itemId: asstId, delta: text });
        },
        onReasoningDelta: (text) => {
          let existing = thread.items.find((i) => i.id === reasonId);
          if (!existing) {
            existing = { id: reasonId, kind: 'reasoning', text: '', status: 'streaming', createdAt: Date.now() };
            this.appendItem(thread, existing);
          }
          existing.text += text;
          this.emit({ type: 'item_delta', threadId: thread.id, itemId: reasonId, delta: text });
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
          this.declineThreadPendingApprovals(thread.id, thread);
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
          const startedAt = this.turnStartedAt.get(thread.id);
          this.turnStartedAt.delete(thread.id);
          const elapsedSec = startedAt ? Math.max(0, Math.round((Date.now() - startedAt) / 1000)) : undefined;
          const latestAssistant = [...thread.items].reverse().find((i) => i.kind === 'assistant');

          void this.store.save();
          this.emit({ type: 'turn_completed', threadId: thread.id, status, error });
          this.emitThreadPatch(thread);
          if (status === 'completed' || status === 'failed') {
            this.emitLifecycle({
              kind: 'task_done',
              threadId: thread.id,
              title: thread.title,
              projectId: thread.projectId,
              projectName: this.getProjectName(thread.projectId),
              branch: thread.branch,
              engine: thread.engine,
              elapsedSec,
              latestReply: latestAssistant?.text.slice(0, 400) || error,
            });
          }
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
            this.emit({ type: 'item_delta', threadId: t.id, itemId, delta: text });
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
            this.emit({ type: 'item_delta', threadId: t.id, itemId, delta: text });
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
          onApprovalRequest: async (req) => (await this.handleApprovalRequest(thread.id, req)).decision,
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
      if (!thread.externalSessionIds) thread.externalSessionIds = {};
      thread.externalSessionIds[thread.engine] = sid;
      await this.store.save();
      await session.client.promptTurn(prompt);
      const t = this.store.getThread(thread.id);
      if (t && (t.status === 'running' || t.status === 'awaiting_approval')) {
        this.declineThreadPendingApprovals(t.id, t);
        t.status = 'completed';
        t.updatedAt = Date.now();
        const startedAt = this.turnStartedAt.get(t.id);
        this.turnStartedAt.delete(t.id);
        const elapsedSec = startedAt ? Math.max(0, Math.round((Date.now() - startedAt) / 1000)) : undefined;
        const latestAssistant = [...t.items].reverse().find((i) => i.kind === 'assistant');
        void this.store.save();
        this.emit({ type: 'turn_completed', threadId: t.id, status: 'completed' });
        this.emitThreadPatch(t);
        this.emitLifecycle({
          kind: 'task_done',
          threadId: t.id,
          title: t.title,
          projectId: t.projectId,
          projectName: this.getProjectName(t.projectId),
          branch: t.branch,
          engine: t.engine,
          elapsedSec,
          latestReply: latestAssistant?.text.slice(0, 400),
        });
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
    this.declineThreadPendingApprovals(threadId, thread);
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

  async getDiffSummary(threadId: string): Promise<WorkbenchDiffSummary> {
    await this.store.load();
    const thread = this.store.getThread(threadId);
    if (!thread) throw new Error('Thread not found');
    return getGitDiffSummary(thread.cwd);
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

  async push(threadId: string, setUpstream = true): Promise<{ branch: string; output: string }> {
    await this.store.load();
    const thread = this.store.getThread(threadId);
    if (!thread) throw new Error('Thread not found');
    return pushGitBranch(thread.cwd, setUpstream);
  }

  async createPr(
    threadId: string,
    input: { title: string; body?: string; base?: string; draft?: boolean },
  ): Promise<{ url?: string; output: string }> {
    await this.store.load();
    const thread = this.store.getThread(threadId);
    if (!thread) throw new Error('Thread not found');
    return createGitPullRequest(thread.cwd, input);
  }

  async listCheckpoints(threadId: string): Promise<WorkbenchCheckpoint[]> {
    await this.store.load();
    const thread = this.store.getThread(threadId);
    if (!thread) throw new Error('Thread not found');
    return [...(thread.checkpoints ?? [])];
  }

  async revertCheckpoint(threadId: string, checkpointId: string): Promise<WorkbenchThread> {
    await this.store.load();
    const thread = this.store.getThread(threadId);
    if (!thread) throw new Error('Thread not found');
    if (thread.status === 'running') {
      throw new Error('Cannot revert while a turn is running');
    }
    if (thread.status === 'awaiting_approval') {
      throw new Error('Cannot revert while an approval request is pending');
    }
    const cp = (thread.checkpoints ?? []).find((c) => c.id === checkpointId);
    if (!cp) throw new Error('Checkpoint not found');
    await revertToGitCheckpoint(thread.cwd, cp.treeHash);

    this.appendItem(thread, {
      id: `sys-${crypto.randomBytes(4).toString('hex')}`,
      kind: 'system',
      title: '已回滚检查点',
      text: `工作区已回滚到第 ${cp.turnIndex} 轮之前的快照：${cp.label}`,
      createdAt: Date.now(),
    });
    thread.updatedAt = Date.now();
    await this.store.save();
    this.emitThreadPatch(thread);
    return thread;
  }

  async sendReviewComment(threadId: string, input: WorkbenchReviewCommentInput): Promise<void> {
    const end = input.endLine && input.endLine >= input.startLine ? input.endLine : input.startLine;
    const range = end > input.startLine ? `L${input.startLine}-L${end}` : `L${input.startLine}`;
    const excerpt = input.codeExcerpt?.trim() ? `\n\`\`\`\n${input.codeExcerpt.trim().slice(0, 1200)}\n\`\`\`\n` : '\n';
    const prompt = `Code review comment on \`${input.filePath}\` (${range}, ${input.side ?? 'new'} side):${excerpt}${input.comment.trim()}\n\nPlease address this review comment directly.`;
    await this.sendTurn({
      threadId,
      prompt,
      engine: input.engine,
      model: input.model,
      effort: input.effort,
      permissionMode: input.permissionMode,
    });
  }

  async openIn(threadId: string, target: 'cursor' | 'vscode' | 'finder' | 'terminal'): Promise<void> {
    await this.store.load();
    const thread = this.store.getThread(threadId);
    if (!thread) throw new Error('Thread not found');
    this.assertPathNotSensitive(thread.cwd, 'Thread working directory is protected');
    await openPathInApp(thread.cwd, target);
  }

  async listLocalSessions(limit = 40): Promise<WorkbenchLocalSession[]> {
    return discoverLocalCodexSessions({ limit });
  }

  async importLocalSession(sessionId: string): Promise<WorkbenchThread> {
    await this.store.load();
    const sessions = await discoverLocalCodexSessions({ limit: 150 });
    const match = sessions.find((s) => s.id === sessionId);
    if (!match) throw new Error('Local Codex session not found');

    const preview = await readLocalCodexSessionPreview(match.filePath, 100);
    const cwd = preview.cwd || match.cwd || process.cwd();
    this.assertPathNotSensitive(cwd, 'Imported session directory is protected');

    // Ensure a matching project exists
    let project = this.store.getProjects().find((p) => p.path === cwd);
    if (!project) {
      try {
        project = await this.addProject(cwd);
      } catch (err) {
        if (err instanceof SensitivePathError) throw err;
        const git = await detectGitRepo(cwd);
        project = {
          id: crypto.randomBytes(6).toString('hex'),
          name: path.basename(cwd) || cwd,
          path: cwd,
          isGitRepo: git.isGitRepo,
          branch: git.branch ?? preview.branch ?? match.branch,
          addedAt: Date.now(),
        };
        this.store.upsertProject(project);
      }
    }

    const now = Date.now();
    const thread: WorkbenchThread = {
      id: crypto.randomBytes(8).toString('hex'),
      projectId: project.id,
      title: match.title,
      cwd,
      branch: preview.branch ?? match.branch ?? project.branch,
      engine: 'codex',
      permissionMode: 'acceptEdits',
      externalSessionId: match.id,
      externalSessionIds: { codex: match.id },
      importedFrom: match.filePath,
      checkpoints: [],
      status: 'idle',
      items: preview.items,
      pendingApprovals: [],
      createdAt: now,
      updatedAt: now,
    };
    this.store.upsertThread(thread);
    await this.store.save();
    return thread;
  }

  async runCommand(
    threadId: string,
    command: string,
    options?: { approvalId?: string; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<{ stdout: string; stderr: string; exitCode: number; item: WorkbenchItem }> {
    await this.store.load();
    const thread = this.store.getThread(threadId);
    if (!thread) throw new Error('Thread not found');
    const trimmed = command.trim();
    if (!trimmed) throw new Error('Command is required');

    const userDataDir = this.options?.userDataDir ?? this.dataDir;
    assertSafeShellCommand({
      command: trimmed,
      cwd: thread.cwd,
      shellKind: process.platform === 'win32' ? 'cmd' : 'sh',
      homeDir: this.options?.homeDir,
      userDataDir,
      exemptRoots: [this.worktreesBaseDir],
    });

    await this.permissionStore.checkAndConsume({
      tool: 'workbench.runCommand',
      target: trimmed,
      approvalId: options?.approvalId,
      isMutating: true,
    });

    const result = await runOneShotCommand(thread.cwd, trimmed, options?.timeoutMs, options?.signal);
    const item: WorkbenchItem = {
      id: `cmd-${crypto.randomBytes(4).toString('hex')}`,
      kind: 'command',
      title: trimmed,
      command: trimmed,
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
    this.emit({ type: 'item_upsert', threadId: thread.id, item });
  }

  private upsertItem(thread: WorkbenchThread, item: WorkbenchItem): void {
    const idx = thread.items.findIndex((i) => i.id === item.id);
    if (idx >= 0) thread.items[idx] = { ...thread.items[idx], ...item };
    else thread.items.push(item);
    if (thread.items.length > 500) {
      thread.items = thread.items.slice(-500);
    }
    this.emit({ type: 'item_upsert', threadId: thread.id, item });
  }

  private declineThreadPendingApprovals(threadId: string, thread?: WorkbenchThread): void {
    const targetThread = thread ?? this.store.getThread(threadId);
    for (const [id, entry] of [...this.pendingApprovals.entries()]) {
      if (entry.threadId !== threadId) continue;
      this.pendingApprovals.delete(id);
      if (targetThread) {
        const item = targetThread.items.find((i) => i.id === entry.itemId);
        if (item && item.status === 'pending') {
          item.approvalDecision = 'decline';
          item.status = 'declined';
          this.emit({ type: 'item_upsert', threadId: targetThread.id, item });
        }
      }
      this.emit({ type: 'approval_resolved', threadId, approvalId: id, decision: 'decline' });
      entry.resolve({ decision: 'decline' });
    }
    if (targetThread) {
      targetThread.pendingApprovals = [];
    }
  }

  private failThread(thread: WorkbenchThread, message: string): void {
    this.declineThreadPendingApprovals(thread.id, thread);
    thread.status = 'failed';
    thread.updatedAt = Date.now();
    this.turnStartedAt.delete(thread.id);
    this.appendItem(thread, {
      id: `err-${crypto.randomBytes(4).toString('hex')}`,
      kind: 'error',
      text: message,
      createdAt: Date.now(),
    });
    void this.store.save();
    this.emit({ type: 'turn_completed', threadId: thread.id, status: 'failed', error: message });
    this.emitThreadPatch(thread);
  }

  private emitThreadPatch(thread: WorkbenchThread): void {
    this.emit({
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
        checkpoints: thread.checkpoints,
        pendingApprovals: thread.pendingApprovals,
        updatedAt: thread.updatedAt,
      },
    });
  }

  resetForAccountSwitch(): void {
    for (const id of [...this.pendingApprovals.keys()]) {
      this.resolveApproval(id, 'decline');
    }
    this.dispose();
    this.turnStartedAt.clear();
    let changed = false;
    for (const thread of this.store.getThreads()) {
      if (thread.status === 'running' || thread.status === 'awaiting_approval') {
        thread.status = 'interrupted';
        thread.pendingApprovals = [];
        thread.updatedAt = Date.now();
        changed = true;
        this.emitThreadPatch(thread);
      }
    }
    if (changed) {
      void this.store.save().catch(() => undefined);
    }
  }

  dispose(): void {
    this.ptyManager.dispose();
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
    const pendingThreadIds = new Set([...this.pendingApprovals.values()].map((e) => e.threadId));
    for (const threadId of pendingThreadIds) {
      this.declineThreadPendingApprovals(threadId);
    }
    this.pendingApprovals.clear();
  }
}
