import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  LocalToolApprovalRecord,
  LocalToolPermissionMode,
  LocalToolStandingGrant,
} from '../shared/desktop-bridge.js';

export const DEFAULT_APPROVAL_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_STANDING_GRANT_TTL_MS = 24 * 60 * 60 * 1000;
export const HOST_APPROVAL_PREFIX = 'rokbot-host-approval:';
const MAX_CONSUMED_HOST_APPROVALS = 1000;

export function isHostApprovalToken(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.startsWith(HOST_APPROVAL_PREFIX) &&
    value.slice(HOST_APPROVAL_PREFIX.length).trim().length > 0
  );
}

export function rememberConsumedApproval(set: Set<string>, approvalId: string): boolean {
  if (set.has(approvalId)) return false;
  set.add(approvalId);
  while (set.size > MAX_CONSUMED_HOST_APPROVALS) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
  return true;
}

export const MUTATING_CUA_ACTIONS: ReadonlySet<string> = new Set([
  'cua_mouse_move',
  'cua_click',
  'cua_double_click',
  'cua_right_click',
  'cua_drag',
  'cua_scroll',
  'cua_type_text',
  'cua_hotkey',
  'cua_launch_app',
  'cua_focus_window',
  'cua_clipboard_write',
  'cua_local_exec',
  'cua_batch',
  'cua_act',
  'computer_act',
  'cua_ax_press',
  'cua_driver_call',
  'computer_driver',
]);

export class LocalToolDeniedError extends Error {
  readonly code: 'LOCAL_TOOL_DENIED' | 'LOCAL_TOOL_APPROVAL_REQUIRED';
  readonly tool: string;
  readonly permission: LocalToolPermissionMode;

  constructor(
    code: 'LOCAL_TOOL_DENIED' | 'LOCAL_TOOL_APPROVAL_REQUIRED',
    message: string,
    tool: string,
    permission: LocalToolPermissionMode,
  ) {
    super(message);
    this.name = 'LocalToolDeniedError';
    this.code = code;
    this.tool = tool;
    this.permission = permission;
  }
}

interface SettingsFile {
  version: 1;
  permission: LocalToolPermissionMode;
  updatedAtMs: number;
}

interface ApprovalsFile {
  version: 1;
  approvals: LocalToolApprovalRecord[];
}

interface RetirementsFile {
  version: 1;
  retiredIds: string[];
}

interface StandingGrantsFile {
  version: 1;
  grants: LocalToolStandingGrant[];
}

export interface LocalPermissionStoreOptions {
  /** Directory `<userData>/local-exec`. */
  baseDir: string;
  defaultPermission?: LocalToolPermissionMode;
  nowFn?: () => number;
}

function isValidMode(v: unknown): v is LocalToolPermissionMode {
  return v === 'ask' || v === 'always' || v === 'never';
}

async function writeAtomicJson(filePath: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  await fs.rename(tmp, filePath);
}

async function readJsonSafe<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw) as T;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return null;
    return null;
  }
}

/**
 * Atomic, 0o600-persisted Local Tool & CUA permission policy store:
 * `<userData>/local-exec/{settings,approvals,retirements,standing-grants}.json`
 */
export class LocalPermissionStore {
  private readonly baseDir: string;
  private readonly nowFn: () => number;
  private permission: LocalToolPermissionMode;
  private approvals: LocalToolApprovalRecord[] = [];
  private retiredIds = new Set<string>();
  private grants: LocalToolStandingGrant[] = [];
  private loaded = false;
  private loadPromise: Promise<void> | null = null;

  constructor(options: LocalPermissionStoreOptions) {
    this.baseDir = options.baseDir;
    this.permission = options.defaultPermission ?? 'ask';
    this.nowFn = options.nowFn ?? (() => Date.now());
  }

  get settingsPath(): string {
    return path.join(this.baseDir, 'settings.json');
  }
  get approvalsPath(): string {
    return path.join(this.baseDir, 'approvals.json');
  }
  get retirementsPath(): string {
    return path.join(this.baseDir, 'retirements.json');
  }
  get standingGrantsPath(): string {
    return path.join(this.baseDir, 'standing-grants.json');
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    if (this.loadPromise) return this.loadPromise;
    this.loadPromise = (async () => {
      const settings = await readJsonSafe<Partial<SettingsFile>>(this.settingsPath);
      if (settings && isValidMode(settings.permission)) {
        this.permission = settings.permission;
      }

      const approvals = await readJsonSafe<Partial<ApprovalsFile>>(this.approvalsPath);
      if (approvals && Array.isArray(approvals.approvals)) {
        this.approvals = approvals.approvals.filter(
          (a): a is LocalToolApprovalRecord =>
            Boolean(a && typeof a.id === 'string' && typeof a.tool === 'string'),
        );
      }

      const retirements = await readJsonSafe<Partial<RetirementsFile>>(this.retirementsPath);
      if (retirements && Array.isArray(retirements.retiredIds)) {
        this.retiredIds = new Set(retirements.retiredIds.filter((x): x is string => typeof x === 'string'));
      }

      const standing = await readJsonSafe<Partial<StandingGrantsFile>>(this.standingGrantsPath);
      if (standing && Array.isArray(standing.grants)) {
        this.grants = standing.grants.filter(
          (g): g is LocalToolStandingGrant =>
            Boolean(g && typeof g.id === 'string' && typeof g.tool === 'string'),
        );
      }

      this.loaded = true;
    })();
    try {
      await this.loadPromise;
    } finally {
      this.loadPromise = null;
    }
  }

  private async persistSettings(): Promise<void> {
    await writeAtomicJson(this.settingsPath, {
      version: 1,
      permission: this.permission,
      updatedAtMs: this.nowFn(),
    } satisfies SettingsFile);
  }

  private async persistApprovals(): Promise<void> {
    await writeAtomicJson(this.approvalsPath, {
      version: 1,
      approvals: this.approvals,
    } satisfies ApprovalsFile);
  }

  private async persistRetirements(): Promise<void> {
    // Keep last 1000 retired ids bounded
    const list = Array.from(this.retiredIds).slice(-1000);
    this.retiredIds = new Set(list);
    await writeAtomicJson(this.retirementsPath, {
      version: 1,
      retiredIds: list,
    } satisfies RetirementsFile);
  }

  private async persistStandingGrants(): Promise<void> {
    await writeAtomicJson(this.standingGrantsPath, {
      version: 1,
      grants: this.grants,
    } satisfies StandingGrantsFile);
  }

  private pruneExpired(): boolean {
    const now = this.nowFn();
    const prevA = this.approvals.length;
    const prevG = this.grants.length;
    this.approvals = this.approvals.filter((a) => !a.used && a.expiresAtMs > now && !this.retiredIds.has(a.id));
    this.grants = this.grants.filter((g) => g.expiresAtMs > now && !this.retiredIds.has(g.id));
    return this.approvals.length !== prevA || this.grants.length !== prevG;
  }

  async getPermission(): Promise<LocalToolPermissionMode> {
    await this.load();
    return this.permission;
  }

  async setPermission(mode: LocalToolPermissionMode): Promise<LocalToolPermissionMode> {
    if (!isValidMode(mode)) {
      throw new Error(`Invalid local tool permission mode: ${String(mode)}`);
    }
    await this.load();
    this.permission = mode;
    await this.persistSettings();
    return this.permission;
  }

  async recordApproval(input: {
    id?: string;
    tool: string;
    target?: string;
    appName?: string;
    ttlMs?: number;
    standing?: boolean;
    scope?: string;
  }): Promise<LocalToolApprovalRecord | LocalToolStandingGrant> {
    await this.load();
    if (input.standing) {
      return this.recordStandingGrant({
        id: input.id,
        tool: input.tool,
        scope: input.scope ?? input.target,
        appName: input.appName,
        ttlMs: input.ttlMs,
      });
    }
    const id = input.id?.trim() || `apr-${crypto.randomBytes(8).toString('hex')}`;
    if (this.retiredIds.has(id)) {
      throw new Error(`Approval id is already retired: ${id}`);
    }
    const now = this.nowFn();
    const ttl = Math.max(1000, Math.min(24 * 60 * 60 * 1000, input.ttlMs ?? DEFAULT_APPROVAL_TTL_MS));
    const rec: LocalToolApprovalRecord = {
      id,
      tool: input.tool.trim(),
      ...(input.target ? { target: input.target } : {}),
      ...(input.appName ? { appName: input.appName } : {}),
      createdAtMs: now,
      expiresAtMs: now + ttl,
      used: false,
    };
    this.approvals = this.approvals.filter((a) => a.id !== id);
    this.approvals.push(rec);
    await this.persistApprovals();
    return rec;
  }

  async recordStandingGrant(input: {
    id?: string;
    tool: string;
    scope?: string;
    appName?: string;
    ttlMs?: number;
  }): Promise<LocalToolStandingGrant> {
    await this.load();
    const id = input.id?.trim() || `grant-${crypto.randomBytes(8).toString('hex')}`;
    const now = this.nowFn();
    const ttl = Math.max(1000, Math.min(30 * 24 * 60 * 60 * 1000, input.ttlMs ?? DEFAULT_STANDING_GRANT_TTL_MS));
    const grant: LocalToolStandingGrant = {
      id,
      tool: input.tool.trim(),
      ...(input.scope ? { scope: input.scope } : {}),
      ...(input.appName ? { appName: input.appName } : {}),
      createdAtMs: now,
      expiresAtMs: now + ttl,
    };
    this.retiredIds.delete(id);
    this.grants = this.grants.filter((g) => g.id !== id);
    this.grants.push(grant);
    await this.persistStandingGrants();
    return grant;
  }

  async listStandingGrants(): Promise<LocalToolStandingGrant[]> {
    await this.load();
    if (this.pruneExpired()) {
      await Promise.all([this.persistApprovals(), this.persistStandingGrants()]);
    }
    return this.grants.map((g) => ({ ...g }));
  }

  async clearApprovals(): Promise<{ clearedApprovals: number; clearedGrants: number }> {
    await this.load();
    const clearedApprovals = this.approvals.length;
    const clearedGrants = this.grants.length;
    for (const a of this.approvals) this.retiredIds.add(a.id);
    for (const g of this.grants) this.retiredIds.add(g.id);
    this.approvals = [];
    this.grants = [];
    await Promise.all([
      this.persistApprovals(),
      this.persistStandingGrants(),
      this.persistRetirements(),
    ]);
    return { clearedApprovals, clearedGrants };
  }

  /**
   * Persistently consumes a one-shot Host approval token (`rokbot-host-approval:*`)
   * in `retirements.json` so restarting Desktop cannot replay an in-window token.
   */
  async consumeHostApprovalToken(id: string): Promise<boolean> {
    if (!isHostApprovalToken(id)) return false;
    await this.load();
    if (this.retiredIds.has(id)) {
      return false;
    }
    this.retiredIds.add(id);
    await this.persistRetirements();
    return true;
  }

  /**
   * Checks permission policy (`ask | always | never`) and consumes a matching one-shot approval if needed.
   */
  async checkAndConsume(req: {
    tool: string;
    target?: string;
    appName?: string;
    approvalId?: string;
    isReadOnlyMeta?: boolean;
    isMutating?: boolean;
  }): Promise<{ allowed: true; via: 'always' | 'read-only' | 'approval' | 'standing-grant' }> {
    await this.load();
    const tool = req.tool.trim();
    const isMutating = req.isMutating !== false;

    if (this.permission === 'never') {
      if (req.isReadOnlyMeta) {
        return { allowed: true, via: 'read-only' };
      }
      throw new LocalToolDeniedError(
        'LOCAL_TOOL_DENIED',
        `Local tool execution blocked by policy (permission=never): ${tool}`,
        tool,
        'never',
      );
    }

    if (this.permission === 'always') {
      return { allowed: true, via: 'always' };
    }

    // permission === 'ask'
    if (!isMutating || req.isReadOnlyMeta) {
      return { allowed: true, via: 'read-only' };
    }

    const pruned = this.pruneExpired();
    if (pruned) {
      await Promise.all([this.persistApprovals(), this.persistStandingGrants()]);
    }

    // 1. Check standing grants
    const matchedGrant = this.grants.find((g) => {
      if (this.retiredIds.has(g.id)) return false;
      if (g.tool !== '*' && g.tool !== tool) return false;
      if (g.appName && req.appName && g.appName.toLowerCase() !== req.appName.toLowerCase()) return false;
      if (g.appName && !req.appName) return false;
      if (g.scope && req.target && !req.target.startsWith(g.scope)) return false;
      if (g.scope && !req.target) return false;
      return true;
    });
    if (matchedGrant) {
      return { allowed: true, via: 'standing-grant' };
    }

    // 2. Check one-shot approvals
    const matchedApproval = this.approvals.find((a) => {
      if (a.used || this.retiredIds.has(a.id)) return false;
      if (req.approvalId && a.id !== req.approvalId) return false;
      if (a.tool !== '*' && a.tool !== tool) return false;
      if (a.target && req.target && a.target !== req.target) return false;
      if (a.target && !req.target) return false;
      if (a.appName && req.appName && a.appName.toLowerCase() !== req.appName.toLowerCase()) return false;
      if (a.appName && !req.appName) return false;
      return true;
    });
    if (matchedApproval) {
      matchedApproval.used = true;
      this.retiredIds.add(matchedApproval.id);
      this.approvals = this.approvals.filter((a) => a.id !== matchedApproval.id);
      await Promise.all([this.persistApprovals(), this.persistRetirements()]);
      return { allowed: true, via: 'approval' };
    }

    throw new LocalToolDeniedError(
      'LOCAL_TOOL_APPROVAL_REQUIRED',
      `Approval required for local tool action (permission=ask): ${tool}`,
      tool,
      'ask',
    );
  }
}
