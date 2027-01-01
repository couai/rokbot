import crypto from 'node:crypto';
import type { EventBus } from '../events/bus.js';
import type { ToolExecutionResult } from '../kernel/tools/result.js';
import type { HostDatabase } from '../storage/db.js';
import { badRequest, forbidden, notFound } from '../util/http.js';
import { normalizePluginPermissions } from './types.js';

const SCOPE_KEY = 'plugin_triggers';
const HISTORY_SCOPE_KEY = 'plugin_triggers_history';
export const MAX_TRIGGERS = 500;
export const MAX_TRIGGERS_PER_USER = 50;
const MAX_HISTORY = 200;
const DEFAULT_COOLDOWN_MS = 30_000;
const DEFAULT_MAX_COOLDOWN_ENTRIES = 2000;
const DEFAULT_COOLDOWN_IDLE_TTL_MS = 24 * 60 * 60 * 1000;
const VALID_ACTIONS = new Set<TriggerAction>(['wake', 'notify', 'both']);
const PLUGIN_ID_RE = /^(\*|[a-z0-9][a-z0-9_-]{0,63})$/i;
const AGENT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export type TriggerAction = 'wake' | 'notify' | 'both';

export interface InstalledPluginPermissionSnapshot {
  id: string;
  enabled: boolean;
  thirdParty: boolean;
  source?: string;
  permissions?: unknown;
  events?: string[];
}

export type PluginLookupFn = (pluginId: string) => InstalledPluginPermissionSnapshot | null;

export interface PluginTriggerRecord {
  id: string;
  name: string;
  ownerUserId: string;
  pluginId: string;
  events: string[];
  enabled: boolean;
  action: TriggerAction;
  agentId: string;
  agentName: string;
  promptTemplate: string;
  titleTemplate: string;
  projectId: string;
  conversationId: string;
  dataFilter: Record<string, unknown>;
  oneShot: boolean;
  cooldownMs: number;
  createdAt: string;
  updatedAt: string;
  lastFiredAt: string | null;
  firedCount: number;
  expiresAt?: string | null;
}

export interface PluginTriggerHistoryEntry {
  id: string;
  ts: number;
  ownerUserId?: string;
  pluginId: string;
  event: string;
  triggerId?: string;
  triggerName?: string;
  agentId?: string | null;
  action?: TriggerAction;
  ok: boolean;
  reason?: string;
  title?: string;
  summary?: string;
  results?: Record<string, unknown>;
}

interface PluginTriggerStore {
  version: 1;
  triggers: PluginTriggerRecord[];
  defaultAgentByPlugin: Record<string, string | Record<string, string>>;
}

interface PluginTriggerHistoryStore {
  version: 1;
  history: PluginTriggerHistoryEntry[];
}

export interface PluginTriggerMeta {
  id?: string;
  builtin?: boolean;
  name?: string;
  events?: string[];
  permissions?: {
    botWake?: boolean;
    notifications?: boolean;
  };
}

export interface PluginTriggerEnrichedContext {
  title?: string;
  summary?: string;
  body?: string;
  promptContext?: string;
  projectId?: string;
  conversationId?: string;
}

export type PluginTriggerEnricher = (input: {
  event: string;
  data: Record<string, unknown>;
  pluginId: string;
}) => PluginTriggerEnrichedContext | Promise<PluginTriggerEnrichedContext | null> | null;

export type WakeBotFn = (
  agentId: string,
  ownerUserId: string,
  prompt: string,
  meta?: { source?: string },
) => Promise<{ ok: boolean; reason?: string }>;

export interface PluginTriggerInput {
  id?: string;
  name?: string;
  pluginId?: string;
  events?: string[] | string;
  event?: string;
  enabled?: boolean;
  action?: string;
  mode?: string;
  agentId?: string;
  agentName?: string;
  promptTemplate?: string;
  titleTemplate?: string;
  projectId?: string;
  projectName?: string;
  conversationId?: string;
  titleContains?: string;
  minElapsedSec?: number;
  dataFilter?: Record<string, unknown>;
  oneShot?: boolean;
  cooldownMs?: number;
  expiresAt?: string | number | null;
  ttlMs?: number;
}

export interface PluginEventEnvelope {
  pluginId: string;
  event: string;
  data?: Record<string, unknown>;
  ownerUserId?: string;
  ts?: number;
  explicitConversationOnly?: boolean;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function clampString(value: unknown, maxLen = 2000): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLen);
}

function parseExpiresAt(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) throw badRequest('Invalid trigger expiresAt');
    return new Date(raw).toISOString();
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const ms = Date.parse(trimmed);
    if (!Number.isFinite(ms)) throw badRequest('Invalid trigger expiresAt');
    return new Date(ms).toISOString();
  }
  throw badRequest('Invalid trigger expiresAt');
}

function parseExpiresAtMs(trigger: PluginTriggerRecord): number | null {
  const raw = trigger.expiresAt ?? (trigger as unknown as { expiresAtMs?: unknown }).expiresAtMs;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw.trim());
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function isTriggerExpired(trigger: PluginTriggerRecord, nowMs: number): boolean {
  const expMs = parseExpiresAtMs(trigger);
  return expMs !== null && expMs <= nowMs;
}

function isTriggerCompletedOneShot(trigger: PluginTriggerRecord): boolean {
  return Boolean(trigger.oneShot && !trigger.enabled && (Number(trigger.firedCount ?? 0) > 0 || trigger.lastFiredAt !== null));
}

function isTriggerActive(trigger: PluginTriggerRecord, nowMs: number): boolean {
  return !isTriggerExpired(trigger, nowMs) && !isTriggerCompletedOneShot(trigger);
}

function normalizeTriggerEvents(rawEvents: unknown): string[] {
  if (Array.isArray(rawEvents)) {
    const out = rawEvents
      .filter((e): e is string => typeof e === 'string' && e.trim().length > 0)
      .map((e) => e.trim())
      .slice(0, 16);
    return out.length > 0 ? out : ['*'];
  }
  if (typeof rawEvents === 'string' && rawEvents.trim()) return [rawEvents.trim()];
  return ['*'];
}

function renderTemplate(template: string, vars: Record<string, unknown>): string {
  if (!template) return '';
  return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_m, key: string) => {
    const parts = key.split('.');
    let cur: unknown = vars;
    for (const part of parts) {
      if (cur == null || typeof cur !== 'object') return '';
      cur = (cur as Record<string, unknown>)[part];
    }
    if (cur == null) return '';
    return typeof cur === 'object' ? JSON.stringify(cur) : String(cur);
  });
}

function matchesDataFilter(filter: Record<string, unknown>, data: Record<string, unknown>): boolean {
  if (!filter || Object.keys(filter).length === 0) return true;
  for (const [k, expected] of Object.entries(filter)) {
    if (k === 'agentName' || k === 'createdByAgentId' || k === 'minElapsedSec') continue;
    if (expected === undefined || expected === null || expected === '') continue;
    const actual = data[k];
    if (expected === actual) continue;
    if (
      typeof expected === 'string' &&
      typeof actual === 'string' &&
      actual.toLowerCase().includes(expected.toLowerCase())
    ) {
      continue;
    }
    return false;
  }
  return true;
}

export class PluginTriggerEngine {
  private readonly enrichers = new Map<string, PluginTriggerEnricher>();
  private readonly pluginMeta = new Map<string, PluginTriggerMeta>();
  private readonly cooldowns = new Map<string, number>();
  private readonly triggerLocks = new Map<string, Promise<void>>();
  private readonly triggerRevisions = new Map<string, number>();
  private triggerRevisionSeq = 0;
  private readonly changeListeners = new Set<(affectedAgentIds: string[]) => void>();
  private legacyHistoryChecked = false;
  private readonly now: () => number;
  private readonly maxCooldownEntries: number;
  private readonly cooldownIdleTtlMs: number;
  private bus?: EventBus;
  private wakeBotFn?: WakeBotFn;
  private pluginLookup?: PluginLookupFn;

  constructor(
    private readonly db: HostDatabase,
    opts: {
      bus?: EventBus;
      wakeBot?: WakeBotFn;
      pluginLookup?: PluginLookupFn;
      now?: () => number;
      maxCooldownEntries?: number;
      cooldownIdleTtlMs?: number;
    } = {},
  ) {
    this.bus = opts.bus;
    this.wakeBotFn = opts.wakeBot;
    this.pluginLookup = opts.pluginLookup;
    this.now = opts.now ?? (() => Date.now());
    this.maxCooldownEntries =
      typeof opts.maxCooldownEntries === 'number' && Number.isFinite(opts.maxCooldownEntries)
        ? Math.max(1, Math.floor(opts.maxCooldownEntries))
        : DEFAULT_MAX_COOLDOWN_ENTRIES;
    this.cooldownIdleTtlMs =
      typeof opts.cooldownIdleTtlMs === 'number' && Number.isFinite(opts.cooldownIdleTtlMs)
        ? Math.max(0, Math.floor(opts.cooldownIdleTtlMs))
        : DEFAULT_COOLDOWN_IDLE_TTL_MS;
  }

  private async withTriggerLock<T>(triggerId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.triggerLocks.get(triggerId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(
      () => current,
      () => current,
    );
    this.triggerLocks.set(triggerId, tail);
    try {
      await prev;
      return await fn();
    } finally {
      release();
      if (this.triggerLocks.get(triggerId) === tail) {
        this.triggerLocks.delete(triggerId);
      }
    }
  }

  private pruneExpiredCooldowns(nowMs: number, scanAll = false): void {
    if (this.cooldowns.size === 0) return;
    for (const [key, ts] of this.cooldowns) {
      if (nowMs - ts >= this.cooldownIdleTtlMs) {
        this.cooldowns.delete(key);
      } else if (!scanAll) {
        break;
      }
    }
  }

  private isOnCooldown(cooldownKey: string, cooldownMs: number, nowMs: number): boolean {
    const prev = this.cooldowns.get(cooldownKey);
    if (prev === undefined) return false;
    if (nowMs - prev >= this.cooldownIdleTtlMs) {
      this.cooldowns.delete(cooldownKey);
      return false;
    }
    return cooldownMs > 0 && nowMs - prev < cooldownMs;
  }

  private recordCooldown(cooldownKey: string, nowMs: number): void {
    this.pruneExpiredCooldowns(nowMs, this.cooldowns.size >= this.maxCooldownEntries);
    this.cooldowns.delete(cooldownKey);
    this.cooldowns.set(cooldownKey, nowMs);
    while (this.cooldowns.size > this.maxCooldownEntries) {
      const oldestKey = this.cooldowns.keys().next().value;
      if (oldestKey === undefined) break;
      this.cooldowns.delete(oldestKey);
    }
  }

  attachBus(bus: EventBus): void {
    this.bus = bus;
  }

  setWakeBot(fn: WakeBotFn): void {
    this.wakeBotFn = fn;
  }

  setPluginLookup(fn: PluginLookupFn): void {
    this.pluginLookup = fn;
  }

  onChange(listener: (affectedAgentIds: string[]) => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  private notifyChange(agentIds: Array<string | undefined | null>): void {
    if (this.changeListeners.size === 0) return;
    const unique = Array.from(new Set(agentIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)));
    for (const listener of this.changeListeners) {
      try {
        listener(unique);
      } catch {
        // non-fatal listener error
      }
    }
  }

  private readStoreRaw(): Partial<PluginTriggerStore> & { history?: unknown } {
    return this.db.getJsonScope<Partial<PluginTriggerStore> & { history?: unknown }>(SCOPE_KEY, {});
  }

  private readStore(): PluginTriggerStore {
    const raw = this.readStoreRaw();
    return {
      version: 1,
      triggers: Array.isArray(raw?.triggers) ? raw.triggers.slice(0, MAX_TRIGGERS) : [],
      defaultAgentByPlugin: isPlainObject(raw?.defaultAgentByPlugin)
        ? (raw.defaultAgentByPlugin as Record<string, string | Record<string, string>>)
        : {},
    };
  }

  private mergeLegacyHistoryEntries(
    current: PluginTriggerHistoryEntry[],
    legacy: PluginTriggerHistoryEntry[],
  ): PluginTriggerHistoryEntry[] {
    if (legacy.length === 0) return current.slice(-MAX_HISTORY);
    const seenIds = new Set(current.map((h) => h.id));
    const missingLegacy = legacy.filter((h) => h && typeof h === 'object' && !seenIds.has(h.id));
    if (missingLegacy.length === 0) return current.slice(-MAX_HISTORY);
    return [...missingLegacy, ...current].slice(-MAX_HISTORY);
  }

  private migrateLegacyHistoryList(legacy: PluginTriggerHistoryEntry[]): void {
    const rawHist = this.db.getJsonScope<Partial<PluginTriggerHistoryStore>>(HISTORY_SCOPE_KEY, {});
    const current = Array.isArray(rawHist?.history) ? rawHist.history : [];
    const merged = this.mergeLegacyHistoryEntries(current, legacy);
    this.writeHistoryStore({ version: 1, history: merged });
    this.legacyHistoryChecked = true;
  }

  private readHistoryStore(): PluginTriggerHistoryStore {
    const rawHist = this.db.getJsonScope<Partial<PluginTriggerHistoryStore>>(HISTORY_SCOPE_KEY, {});
    let history = Array.isArray(rawHist?.history) ? rawHist.history.slice(-MAX_HISTORY) : [];
    if (!this.legacyHistoryChecked || !Array.isArray(rawHist?.history)) {
      this.legacyHistoryChecked = true;
      const rawTriggers = this.readStoreRaw();
      if (Array.isArray(rawTriggers?.history) && rawTriggers.history.length > 0) {
        const legacyEntries = rawTriggers.history as PluginTriggerHistoryEntry[];
        history = this.mergeLegacyHistoryEntries(history, legacyEntries);
        this.db.db.transaction(() => {
          this.writeHistoryStore({ version: 1, history });
          this.writeStore({
            version: 1,
            triggers: Array.isArray(rawTriggers.triggers) ? rawTriggers.triggers.slice(0, MAX_TRIGGERS) : [],
            defaultAgentByPlugin: isPlainObject(rawTriggers.defaultAgentByPlugin)
              ? (rawTriggers.defaultAgentByPlugin as Record<string, string | Record<string, string>>)
              : {},
          });
        })();
      }
    }
    return { version: 1, history };
  }

  private writeHistoryStore(historyStore: PluginTriggerHistoryStore): void {
    this.db.setJsonScope(HISTORY_SCOPE_KEY, {
      version: 1,
      history: historyStore.history.slice(-MAX_HISTORY),
    });
  }

  private resolveDefaultAgentForPlugin(
    store: PluginTriggerStore,
    ownerUserId: string,
    pluginId: string,
    ownerRole: 'admin' | 'member' = 'member',
  ): string {
    if (!ownerUserId || !pluginId) return '';
    const map = store.defaultAgentByPlugin;
    if (!isPlainObject(map)) return '';

    const compositeKey = `${ownerUserId}:${pluginId}`;
    const nestedBucket = map[ownerUserId];
    const nestedAgentId = isPlainObject(nestedBucket) ? clampString(nestedBucket[pluginId], 128) : '';
    const compositeAgentId = typeof map[compositeKey] === 'string' ? clampString(map[compositeKey], 128) : '';
    const scopedCandidate = nestedAgentId || compositeAgentId;
    if (scopedCandidate) {
      if (!AGENT_ID_RE.test(scopedCandidate)) return '';
      return this.db.canUserAccessAgent(ownerUserId, ownerRole, scopedCandidate) ? scopedCandidate : '';
    }

    // Backward-compatible legacy flat key fallback ONLY when the owner owns/can access the agent.
    const legacyCandidate = typeof map[pluginId] === 'string' ? clampString(map[pluginId], 128) : '';
    if (legacyCandidate && AGENT_ID_RE.test(legacyCandidate)) {
      return this.db.canUserAccessAgent(ownerUserId, ownerRole, legacyCandidate) ? legacyCandidate : '';
    }
    return '';
  }

  setDefaultAgentForPlugin(ownerUserId: string, pluginId: string, agentId: string): void {
    const uid = clampString(ownerUserId, 128);
    const pid = clampString(pluginId, 64).toLowerCase();
    const aid = clampString(agentId, 128);
    if (!uid || !pid || !PLUGIN_ID_RE.test(pid)) {
      throw badRequest('Invalid ownerUserId or pluginId');
    }
    if (!aid) {
      this.mutateStore((store) => {
        delete store.defaultAgentByPlugin[`${uid}:${pid}`];
        const bucket = store.defaultAgentByPlugin[uid];
        if (isPlainObject(bucket)) {
          delete bucket[pid];
          if (Object.keys(bucket).length === 0) delete store.defaultAgentByPlugin[uid];
        }
      });
      return;
    }
    if (!AGENT_ID_RE.test(aid)) {
      throw badRequest(`Invalid agentId: ${aid}`);
    }
    const ownerRole = this.db.getUserById(uid)?.role ?? 'member';
    if (!this.db.canUserAccessAgent(uid, ownerRole, aid)) {
      throw forbidden(`Access denied to target bot: ${aid}`);
    }
    this.mutateStore((store) => {
      store.defaultAgentByPlugin[`${uid}:${pid}`] = aid;
    });
  }

  private writeStore(store: PluginTriggerStore): void {
    this.db.setJsonScope(SCOPE_KEY, {
      version: 1,
      triggers: store.triggers.slice(0, MAX_TRIGGERS),
      defaultAgentByPlugin: store.defaultAgentByPlugin,
    });
  }

  private mutateStore<T>(fn: (store: PluginTriggerStore) => T): T {
    return this.db.db.transaction(() => {
      const raw = this.readStoreRaw();
      if (Array.isArray(raw?.history) && raw.history.length > 0) {
        this.migrateLegacyHistoryList(raw.history as PluginTriggerHistoryEntry[]);
      }
      const store: PluginTriggerStore = {
        version: 1,
        triggers: Array.isArray(raw?.triggers) ? raw.triggers.slice(0, MAX_TRIGGERS) : [],
        defaultAgentByPlugin: isPlainObject(raw?.defaultAgentByPlugin)
          ? (raw.defaultAgentByPlugin as Record<string, string | Record<string, string>>)
          : {},
      };
      const result = fn(store);
      this.writeStore(store);
      return result;
    })();
  }

  private pushHistoryEntry(
    entry: Omit<PluginTriggerHistoryEntry, 'id' | 'ts'> & { id?: string; ts?: number },
  ): void {
    const historyStore = this.readHistoryStore();
    historyStore.history.push({
      id: entry.id ?? `h-${crypto.randomUUID().slice(0, 8)}`,
      ts: entry.ts ?? this.now(),
      ...entry,
    });
    if (historyStore.history.length > MAX_HISTORY) {
      historyStore.history.splice(0, historyStore.history.length - MAX_HISTORY);
    }
    this.writeHistoryStore(historyStore);
  }

  private appendHistory(
    entry: Omit<PluginTriggerHistoryEntry, 'id' | 'ts'> & { id?: string; ts?: number },
  ): void {
    this.db.db.transaction(() => {
      this.pushHistoryEntry(entry);
    })();
  }

  private pruneInactiveTriggers(store: PluginTriggerStore, nowMs: number): number {
    const before = store.triggers.length;
    if (before === 0) return 0;
    const kept: PluginTriggerRecord[] = [];
    for (const t of store.triggers) {
      if (isTriggerActive(t, nowMs)) {
        kept.push(t);
      } else {
        this.triggerRevisions.delete(t.id);
      }
    }
    store.triggers = kept;
    return before - store.triggers.length;
  }

  private bumpTriggerRevision(triggerId: string): number {
    const next = ++this.triggerRevisionSeq;
    this.triggerRevisions.set(triggerId, next);
    return next;
  }

  registerEnricher(pluginId: string, fn: PluginTriggerEnricher): () => void {
    const clean = clampString(pluginId, 64).toLowerCase();
    if (!clean) return () => {};
    this.enrichers.set(clean, fn);
    return () => {
      if (this.enrichers.get(clean) === fn) this.enrichers.delete(clean);
    };
  }

  registerPluginMeta(pluginId: string, meta: PluginTriggerMeta): () => void {
    const clean = clampString(pluginId, 64).toLowerCase();
    if (!clean) return () => {};
    this.pluginMeta.set(clean, { ...meta, id: clean });
    return () => {
      this.pluginMeta.delete(clean);
    };
  }

  private canPluginWakeBot(pluginId: string): boolean {
    const cleanId = clampString(pluginId, 64).toLowerCase();
    const installed = this.pluginLookup?.(cleanId) ?? null;
    const meta = this.pluginMeta.get(cleanId);
    if (installed) {
      if (!installed.enabled) return false;
      if (!installed.thirdParty && (installed.source === 'builtin' || meta?.builtin === true)) {
        return true;
      }
      const perms = normalizePluginPermissions(installed.permissions);
      return perms.botWake || meta?.permissions?.botWake === true;
    }
    if (!meta) return false;
    if (meta.builtin === true) return true;
    return meta.permissions?.botWake === true;
  }

  private canPluginNotify(pluginId: string): boolean {
    const cleanId = clampString(pluginId, 64).toLowerCase();
    const installed = this.pluginLookup?.(cleanId) ?? null;
    const meta = this.pluginMeta.get(cleanId);
    if (installed) {
      if (!installed.enabled) return false;
      if (!installed.thirdParty && (installed.source === 'builtin' || meta?.builtin === true)) {
        return true;
      }
      const perms = normalizePluginPermissions(installed.permissions);
      return perms.notifications || meta?.permissions?.notifications === true;
    }
    if (!meta) return false;
    if (meta.builtin === true) return true;
    if (meta.permissions && Object.hasOwn(meta.permissions, 'notifications')) {
      return meta.permissions.notifications === true;
    }
    return true;
  }

  listAvailableBots(
    userId: string,
    role: 'admin' | 'member' = 'member',
  ): Array<{ id: string; name: string; title: string; isGroup: boolean }> {
    const agents = this.db.listAgentRecordsForUser(userId, role);
    return agents.map((a) => ({
      id: a.id,
      name: a.name,
      title: a.title || '',
      isGroup: Boolean(a.isGroup),
    }));
  }

  resolveTargetBot(opts: {
    agentId?: string;
    agentName?: string;
    fallbackAgentId?: string;
    pluginId?: string;
    userId: string;
    role?: 'admin' | 'member';
  }): { agentId: string; agentName: string } {
    const bots = this.listAvailableBots(opts.userId, opts.role ?? 'member');
    const explicitId = clampString(opts.agentId, 128);
    if (explicitId) {
      if (!AGENT_ID_RE.test(explicitId)) throw badRequest(`Invalid agentId: ${explicitId}`);
      const match = bots.find((b) => b.id === explicitId);
      if (!match) {
        throw forbidden(`Access denied to target bot: ${explicitId}`);
      }
      return { agentId: explicitId, agentName: match.name || clampString(opts.agentName, 128) || explicitId };
    }
    const explicitName = clampString(opts.agentName, 128);
    if (explicitName) {
      const qLow = explicitName.toLowerCase();
      const exact = bots.find((b) => b.name.toLowerCase() === qLow);
      if (exact) return { agentId: exact.id, agentName: exact.name };
      const subs = bots.filter((b) => b.name.toLowerCase().includes(qLow));
      if (subs.length === 1) return { agentId: subs[0]!.id, agentName: subs[0]!.name };
      if (subs.length > 1) {
        throw badRequest(`Multiple Bots match "${explicitName}": ${subs.map((s) => `${s.name} (${s.id})`).join(', ')}`);
      }
      throw notFound(`Bot not found matching "${explicitName}"`);
    }
    const store = this.readStore();
    const pluginDefault = opts.pluginId
      ? this.resolveDefaultAgentForPlugin(store, opts.userId, opts.pluginId, opts.role ?? 'member')
      : '';
    const fallback = clampString(opts.fallbackAgentId, 128) || clampString(pluginDefault, 128);
    if (fallback) {
      const match = bots.find((b) => b.id === fallback);
      if (!match) {
        throw forbidden(`Access denied to target bot: ${fallback}`);
      }
      return { agentId: fallback, agentName: match.name || fallback };
    }
    return { agentId: '', agentName: '' };
  }

  private publishNotification(
    userIds: string[],
    opts: { pluginId: string; title: string; body: string; deepLink?: string },
  ): void {
    const ts = this.now();
    const createdAtIso = new Date(ts).toISOString();
    const deepLink = opts.deepLink ?? 'rokbot://plugins';
    const agentId = opts.pluginId || 'plugin-platform';
    for (const uid of userIds) {
      const id = `plg-trg-${crypto.randomUUID()}`;
      try {
        this.db.db
          .prepare(
            `INSERT INTO notifications (id, user_id, agent_id, type, title, body, deep_link, created_at_iso, created_at_ms)
             VALUES (?, ?, ?, 'plugin', ?, ?, ?, ?, ?)`,
          )
          .run(id, uid, agentId, opts.title, opts.body, deepLink, createdAtIso, ts);
      } catch (err) {
        console.warn('[plugin-triggers] Failed to persist notification:', err instanceof Error ? err.message : err);
      }
      this.bus?.publishNotification(uid, {
        id,
        type: 'plugin',
        agentId,
        title: opts.title,
        body: opts.body,
        deepLink,
        createdAt: createdAtIso,
        read: false,
      });
    }
  }

  private sanitizeTrigger(
    input: PluginTriggerInput,
    ownerUserId: string,
    store: PluginTriggerStore,
    existing?: PluginTriggerRecord,
  ): PluginTriggerRecord {
    const pluginId = clampString(input.pluginId ?? existing?.pluginId ?? '*', 64).toLowerCase() || '*';
    if (!PLUGIN_ID_RE.test(pluginId)) throw badRequest(`Invalid trigger pluginId: ${pluginId}`);
    const events = normalizeTriggerEvents(
      input.events ?? (input.event ? [input.event] : existing?.events ?? ['*']),
    );
    const rawAction = clampString(input.action ?? input.mode ?? existing?.action ?? 'wake', 16).toLowerCase() as TriggerAction;
    const action: TriggerAction = VALID_ACTIONS.has(rawAction) ? rawAction : 'wake';
    const agentId =
      input.agentId !== undefined
        ? clampString(input.agentId, 128)
        : existing?.agentId ?? this.resolveDefaultAgentForPlugin(store, ownerUserId, pluginId);
    if (agentId && !AGENT_ID_RE.test(agentId)) throw badRequest(`Invalid trigger agentId: ${agentId}`);
    const dataFilter: Record<string, unknown> = {
      ...(existing?.dataFilter ?? {}),
      ...(isPlainObject(input.dataFilter) ? input.dataFilter : {}),
    };
    if (input.projectName !== undefined) {
      const pn = clampString(input.projectName, 128);
      if (pn) dataFilter.projectName = pn;
      else delete dataFilter.projectName;
    }
    if (input.titleContains !== undefined) {
      const tc = clampString(input.titleContains, 120);
      if (tc) dataFilter.title = tc;
      else delete dataFilter.title;
    }
    if (input.minElapsedSec !== undefined && Number.isFinite(Number(input.minElapsedSec))) {
      dataFilter.minElapsedSec = Math.max(0, Math.min(3600, Math.round(Number(input.minElapsedSec))));
    }
    const cooldownRaw = input.cooldownMs ?? existing?.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    const cooldownMs = Math.max(0, Math.min(24 * 60 * 60 * 1000, Number(cooldownRaw) || 0));
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    let expiresAt: string | null | undefined = existing?.expiresAt;
    if (input.expiresAt !== undefined) {
      expiresAt = parseExpiresAt(input.expiresAt);
    } else if (input.ttlMs !== undefined) {
      if (typeof input.ttlMs !== 'number' || !Number.isFinite(input.ttlMs) || input.ttlMs < 0) {
        throw badRequest('Invalid trigger ttlMs');
      }
      expiresAt = new Date(nowMs + input.ttlMs).toISOString();
    }
    return {
      id: existing?.id ?? (clampString(input.id, 128) || `trg-${crypto.randomUUID().slice(0, 8)}`),
      name: clampString(input.name ?? existing?.name ?? '', 120) || `${pluginId} watcher`,
      ownerUserId: existing?.ownerUserId ?? ownerUserId,
      pluginId,
      events,
      enabled: input.enabled !== undefined ? input.enabled !== false : existing?.enabled ?? true,
      action,
      agentId,
      agentName: clampString(input.agentName ?? existing?.agentName ?? agentId, 128),
      promptTemplate: clampString(input.promptTemplate ?? existing?.promptTemplate ?? '', 4000),
      titleTemplate: clampString(input.titleTemplate ?? existing?.titleTemplate ?? '', 200),
      projectId: input.projectId !== undefined ? clampString(input.projectId, 128) : existing?.projectId ?? '',
      conversationId:
        input.conversationId !== undefined ? clampString(input.conversationId, 128) : existing?.conversationId ?? '',
      dataFilter,
      oneShot: input.oneShot !== undefined ? input.oneShot === true : existing?.oneShot === true,
      cooldownMs,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
      lastFiredAt: existing?.lastFiredAt ?? null,
      firedCount: Number(existing?.firedCount ?? 0),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    };
  }

  private canAccess(recordOwner: string | undefined, userId: string, _role: 'admin' | 'member'): boolean {
    if (!recordOwner) return false;
    return recordOwner === userId;
  }

  listTriggers(opts: { pluginId?: string; userId?: string; role?: 'admin' | 'member' } = {}): PluginTriggerRecord[] {
    const clean = opts.pluginId ? opts.pluginId.trim().toLowerCase() : '';
    const role = opts.role ?? 'member';
    return this.readStore().triggers.filter((t) => {
      if (opts.userId && !this.canAccess(t.ownerUserId, opts.userId, role)) return false;
      if (clean && t.pluginId !== clean && t.pluginId !== '*') return false;
      return true;
    });
  }

  listEnabledTriggers(pluginId?: string): PluginTriggerRecord[] {
    const clean = pluginId ? pluginId.trim().toLowerCase() : '';
    const nowMs = this.now();
    return this.readStore().triggers.filter((t) => {
      if (!t.enabled) return false;
      if (isTriggerExpired(t, nowMs)) return false;
      if (clean && t.pluginId !== clean && t.pluginId !== '*') return false;
      return true;
    });
  }

  getHistory(opts: { pluginId?: string; userId?: string; role?: 'admin' | 'member'; limit?: number } = {}): PluginTriggerHistoryEntry[] {
    const clean = opts.pluginId ? opts.pluginId.trim().toLowerCase() : '';
    const role = opts.role ?? 'member';
    const max = Math.max(0, Math.min(MAX_HISTORY, Number(opts.limit) || 50));
    const items = this.readHistoryStore().history.filter((h) => {
      if (opts.userId && !this.canAccess(h.ownerUserId, opts.userId, role)) return false;
      if (clean && h.pluginId !== clean) return false;
      return true;
    });
    return items.slice(-max).reverse();
  }

  createTrigger(
    input: PluginTriggerInput,
    opts: { userId: string; role?: 'admin' | 'member'; createdByAgentId?: string },
  ): PluginTriggerRecord {
    const role = opts.role ?? 'member';
    const pluginId = clampString(input.pluginId ?? '*', 64).toLowerCase() || '*';
    const resolved =
      input.agentId || input.agentName || opts.createdByAgentId
        ? this.resolveTargetBot({
            agentId: input.agentId,
            agentName: input.agentName,
            fallbackAgentId: opts.createdByAgentId,
            pluginId,
            userId: opts.userId,
            role,
          })
        : { agentId: '', agentName: '' };
    const enrichedInput: PluginTriggerInput = {
      ...input,
      agentId: resolved.agentId || input.agentId,
      agentName: resolved.agentName || input.agentName,
    };

    const outcome = this.mutateStore<{ error?: Error; record?: PluginTriggerRecord; notifyAgents: Array<string | undefined> }>((store) => {
      const nowMs = this.now();
      this.pruneInactiveTriggers(store, nowMs);
      const existingIdx = input.id ? store.triggers.findIndex((t) => t.id === input.id) : -1;
      const isUpdatingExisting = Boolean(
        existingIdx >= 0 && store.triggers[existingIdx]?.ownerUserId === opts.userId,
      );
      if (!isUpdatingExisting) {
        if (store.triggers.length >= MAX_TRIGGERS) {
          return { error: badRequest(`Maximum trigger count (${MAX_TRIGGERS}) reached`), notifyAgents: [] };
        }
        const userTriggerCount = store.triggers.filter((t) => t.ownerUserId === opts.userId).length;
        if (userTriggerCount >= MAX_TRIGGERS_PER_USER) {
          return { error: badRequest(`Maximum trigger count per user (${MAX_TRIGGERS_PER_USER}) reached`), notifyAgents: [] };
        }
      }
      if (existingIdx >= 0) {
        const existing = store.triggers[existingIdx]!;
        if (!this.canAccess(existing.ownerUserId, opts.userId, role)) {
          throw notFound(`Trigger not found: ${input.id}`);
        }
        const updated = this.sanitizeTrigger(enrichedInput, opts.userId, store, existing);
        store.triggers[existingIdx] = updated;
        this.bumpTriggerRevision(updated.id);
        return { record: updated, notifyAgents: [existing.agentId, updated.agentId] };
      }
      const trigger = this.sanitizeTrigger(enrichedInput, opts.userId, store);
      store.triggers.push(trigger);
      this.bumpTriggerRevision(trigger.id);
      return { record: trigger, notifyAgents: [trigger.agentId] };
    });
    if (outcome.error) throw outcome.error;
    this.notifyChange(outcome.notifyAgents);
    return outcome.record!;
  }

  updateTrigger(
    id: string,
    patch: PluginTriggerInput,
    opts: { userId: string; role?: 'admin' | 'member' },
  ): PluginTriggerRecord {
    const role = opts.role ?? 'member';
    const outcome = this.mutateStore<{ updated: PluginTriggerRecord; notifyAgents: Array<string | undefined> }>((store) => {
      const idx = store.triggers.findIndex((t) => t.id === id);
      if (idx < 0) throw notFound(`Trigger not found: ${id}`);
      const existing = store.triggers[idx]!;
      if (!this.canAccess(existing.ownerUserId, opts.userId, role)) throw notFound(`Trigger not found: ${id}`);
      let nextPatch = patch;
      if (patch.agentId !== undefined || patch.agentName !== undefined) {
        const resolved = this.resolveTargetBot({
          agentId: patch.agentId,
          agentName: patch.agentName,
          pluginId: existing.pluginId,
          userId: opts.userId,
          role,
        });
        nextPatch = { ...patch, agentId: resolved.agentId, agentName: resolved.agentName };
      }
      const updated = this.sanitizeTrigger(nextPatch, existing.ownerUserId, store, existing);
      store.triggers[idx] = updated;
      this.bumpTriggerRevision(id);
      return { updated, notifyAgents: [existing.agentId, updated.agentId] };
    });
    this.notifyChange(outcome.notifyAgents);
    return outcome.updated;
  }

  deleteTrigger(id: string, opts: { userId: string; role?: 'admin' | 'member' }): { ok: true; deleted: boolean; id: string } {
    const role = opts.role ?? 'member';
    const existingAgentId = this.mutateStore<string | null>((store) => {
      const idx = store.triggers.findIndex((t) => t.id === id);
      if (idx < 0) return null;
      const existing = store.triggers[idx]!;
      if (!this.canAccess(existing.ownerUserId, opts.userId, role)) throw notFound(`Trigger not found: ${id}`);
      store.triggers.splice(idx, 1);
      this.triggerRevisions.delete(id);
      return existing.agentId;
    });
    if (existingAgentId === null) return { ok: true, deleted: false, id };
    for (const key of this.cooldowns.keys()) {
      if (key.startsWith(`${id}:`)) this.cooldowns.delete(key);
    }
    this.notifyChange([existingAgentId]);
    return { ok: true, deleted: true, id };
  }

  private matchesTrigger(
    trigger: PluginTriggerRecord,
    evt: { pluginId: string; event: string; data: Record<string, unknown>; ownerUserId?: string; explicitConversationOnly?: boolean },
    enriched: PluginTriggerEnrichedContext,
  ): boolean {
    if (!trigger.enabled) return false;
    if (isTriggerExpired(trigger, this.now())) return false;
    // Fail-closed: require explicit matching ownerUserId
    if (!evt.ownerUserId || !trigger.ownerUserId || trigger.ownerUserId !== evt.ownerUserId) return false;
    if (trigger.pluginId !== '*' && trigger.pluginId !== evt.pluginId) return false;
    if (!trigger.events.includes('*') && !trigger.events.includes(evt.event)) return false;
    if (evt.explicitConversationOnly && !trigger.conversationId) return false;
    const projectId =
      (enriched.projectId && enriched.projectId.trim()) ||
      (typeof evt.data.projectId === 'string' ? evt.data.projectId.trim() : '');
    if (trigger.projectId && trigger.projectId !== projectId) return false;
    const convId =
      (enriched.conversationId && enriched.conversationId.trim()) ||
      (typeof evt.data.conversationId === 'string' ? evt.data.conversationId.trim() : '');
    if (trigger.conversationId && trigger.conversationId !== convId) return false;
    const minElapsed = Number(trigger.dataFilter?.minElapsedSec ?? 0);
    if (evt.event === 'task_done' && minElapsed > 0 && typeof evt.data.elapsedSec === 'number') {
      if (evt.data.elapsedSec < minElapsed) return false;
    }
    if (!matchesDataFilter(trigger.dataFilter, evt.data)) return false;
    return true;
  }

  private async executeTrigger(
    trigger: PluginTriggerRecord,
    evt: { pluginId: string; event: string; data: Record<string, unknown> },
    enriched: PluginTriggerEnrichedContext,
    defaultAgentByPlugin: Record<string, string | Record<string, string>>,
    opts: { isManualTest?: boolean } = {},
  ): Promise<{ triggerId: string; ok: boolean; results: Record<string, unknown> }> {
    const vars: Record<string, unknown> = {
      pluginId: evt.pluginId,
      event: evt.event,
      ...evt.data,
      ...enriched,
    };
    const defaultTitle = `[${evt.pluginId}] ${evt.event}`;
    const defaultSummary =
      enriched.summary
      ?? (typeof evt.data.summary === 'string' ? evt.data.summary : undefined)
      ?? (typeof evt.data.message === 'string' ? evt.data.message : undefined)
      ?? (Object.keys(evt.data).length > 0 ? JSON.stringify(evt.data).slice(0, 600) : evt.event);
    const title = renderTemplate(trigger.titleTemplate, vars) || enriched.title || defaultTitle;
    const body = enriched.body || defaultSummary;
    const prompt =
      renderTemplate(trigger.promptTemplate, vars)
      || `插件事件提醒\n插件: ${evt.pluginId}\n事件: ${evt.event}\n详情: ${enriched.promptContext || defaultSummary}\n\n[静默原则：如果该事件不需要向用户汇报或无需回复，请保持完全静默（不要输出任何文字，也不要确认或重复你之前的回复）。]`;

    const results: Record<string, unknown> = {};
    let ok = true;
    const ownerRole = this.db.getUserById(trigger.ownerUserId)?.role ?? 'member';
    const agentId =
      trigger.agentId ||
      this.resolveDefaultAgentForPlugin(
        { version: 1, triggers: [], defaultAgentByPlugin },
        trigger.ownerUserId,
        evt.pluginId,
        ownerRole,
      ) ||
      '';

    // Atomically claim oneShot triggers in the store before awaiting async dispatch
    // so concurrent readers/handlers immediately see enabled=false; roll back only if
    // dispatch fails AND no concurrent user modification/disable occurred during wakeBot.
    let claimedVersion: number | null = null;
    if (trigger.oneShot && !opts.isManualTest) {
      const claimed = this.mutateStore<number | null>((claimStore) => {
        const claimRecord = claimStore.triggers.find((t) => t.id === trigger.id);
        if (!claimRecord || !claimRecord.enabled) return null;
        claimRecord.enabled = false;
        return this.bumpTriggerRevision(trigger.id);
      });
      if (claimed === null) {
        return { triggerId: trigger.id, ok: false, results: { skipped: 'already_claimed' } };
      }
      claimedVersion = claimed;
    }

    if (trigger.action === 'wake' || trigger.action === 'both') {
      if (!opts.isManualTest && !this.canPluginWakeBot(evt.pluginId)) {
        results.wake = { ok: false, reason: 'permission_denied' };
        ok = false;
      } else if (!agentId) {
        results.wake = { ok: false, reason: 'no_target_agent' };
        ok = false;
      } else if (!AGENT_ID_RE.test(agentId) || !this.db.canUserAccessAgent(trigger.ownerUserId, ownerRole, agentId)) {
        results.wake = { ok: false, reason: 'access_denied', agentId };
        ok = false;
      } else if (!this.wakeBotFn) {
        results.wake = { ok: false, reason: 'wake_unavailable', agentId };
        ok = false;
      } else {
        try {
          const res = await this.wakeBotFn(agentId, trigger.ownerUserId, prompt, {
            source: `plugin:${evt.pluginId}:${evt.event}`,
          });
          results.wake = res;
          if (!res.ok) ok = false;
        } catch (err) {
          results.wake = { ok: false, reason: err instanceof Error ? err.message : String(err) };
          ok = false;
        }
      }
    }
    if (trigger.action === 'notify' || trigger.action === 'both') {
      if (!opts.isManualTest && !this.canPluginNotify(evt.pluginId)) {
        results.notify = { ok: false, reason: 'permission_denied' };
        ok = false;
      } else {
        const convId =
          (enriched.conversationId && enriched.conversationId.trim()) ||
          (typeof evt.data.conversationId === 'string' ? evt.data.conversationId.trim() : '');
        const deepLink = convId
          ? `rokbot://plugins/${encodeURIComponent(evt.pluginId)}?c=${encodeURIComponent(convId)}`
          : `rokbot://plugins/${encodeURIComponent(evt.pluginId)}`;
        this.publishNotification([trigger.ownerUserId], {
          pluginId: evt.pluginId,
          title: clampString(title, 160),
          body: clampString(body, 2000),
          deepLink,
        });
        results.notify = { ok: true };
      }
    }

    // Re-read the store after async wake/notify inside an atomic store mutation so concurrent trigger CRUD during runHiddenTurn is preserved.
    const notifiedAgentId = this.db.db.transaction(() => {
      const raw = this.readStoreRaw();
      if (Array.isArray(raw?.history) && raw.history.length > 0) {
        this.migrateLegacyHistoryList(raw.history as PluginTriggerHistoryEntry[]);
      }
      const freshStore: PluginTriggerStore = {
        version: 1,
        triggers: Array.isArray(raw?.triggers) ? raw.triggers.slice(0, MAX_TRIGGERS) : [],
        defaultAgentByPlugin: isPlainObject(raw?.defaultAgentByPlugin)
          ? (raw.defaultAgentByPlugin as Record<string, string | Record<string, string>>)
          : {},
      };
      const existingRecord = freshStore.triggers.find((t) => t.id === trigger.id);
      const targetRecord = existingRecord ?? trigger;
      targetRecord.lastFiredAt = new Date(this.now()).toISOString();
      targetRecord.firedCount = Number(targetRecord.firedCount ?? 0) + 1;
      if (claimedVersion !== null) {
        if (this.triggerRevisions.get(trigger.id) === claimedVersion) {
          targetRecord.enabled = ok ? false : true;
        } else if (ok && targetRecord.oneShot) {
          targetRecord.enabled = false;
        }
      } else if (targetRecord.oneShot && ok) {
        targetRecord.enabled = false;
      }
      if (existingRecord || (Array.isArray(raw?.history) && raw.history.length > 0)) {
        this.writeStore(freshStore);
      }

      this.pushHistoryEntry({
        ownerUserId: trigger.ownerUserId,
        pluginId: evt.pluginId,
        event: evt.event,
        triggerId: trigger.id,
        triggerName: trigger.name,
        agentId: agentId || null,
        action: trigger.action,
        ok,
        title,
        summary: clampString(body, 500),
        results,
      });
      return targetRecord.agentId;
    })();
    this.notifyChange([notifiedAgentId, agentId]);
    if (!ok) {
      console.warn(
        `[plugin-triggers] trigger ${trigger.id} (${trigger.pluginId}:${evt.event}) finished with ok=false: ${JSON.stringify(results)}`,
      );
    }
    return { triggerId: trigger.id, ok, results };
  }

  async handleEvent(rawEvent: PluginEventEnvelope): Promise<{
    ok: boolean;
    reason?: string;
    registeredTrigger?: PluginTriggerRecord;
    fired?: Array<{ triggerId: string; ok: boolean; results: Record<string, unknown> }>;
  }> {
    const pluginId = clampString(rawEvent?.pluginId, 64).toLowerCase();
    const eventName = clampString(rawEvent?.event, 128);
    if (!pluginId || !eventName) return { ok: false, reason: 'missing_plugin_or_event' };
    const data = isPlainObject(rawEvent.data) ? rawEvent.data : {};

    if (eventName === 'trigger.register' || eventName === 'watch_request') {
      const targetPlugin = clampString(data.pluginId || pluginId, 64).toLowerCase();
      const ownerUserId = clampString(rawEvent.ownerUserId, 128);
      if (!ownerUserId) {
        this.appendHistory({
          pluginId,
          event: eventName,
          ok: false,
          reason: 'missing_owner',
          summary: `${eventName} requires explicit ownerUserId`,
        });
        return { ok: false, reason: 'missing_owner' };
      }
      const ownerRole = this.db.getUserById(ownerUserId)?.role ?? 'member';
      const rawEvents =
        data.events ?? (data.event ? [data.event] : eventName === 'watch_request' ? ['task_done', 'waiting_for_user'] : ['*']);
      const trigger = this.createTrigger(
        {
          id: typeof data.id === 'string' ? data.id : undefined,
          name: typeof data.name === 'string' ? data.name : `${targetPlugin} watcher`,
          pluginId: targetPlugin,
          events: rawEvents as string[] | string,
          action: typeof data.action === 'string' ? data.action : 'wake',
          agentId: typeof data.agentId === 'string' ? data.agentId : undefined,
          agentName: typeof data.agentName === 'string' ? data.agentName : undefined,
          promptTemplate: typeof data.promptTemplate === 'string' ? data.promptTemplate : undefined,
          titleTemplate: typeof data.titleTemplate === 'string' ? data.titleTemplate : undefined,
          projectId: typeof data.projectId === 'string' ? data.projectId : undefined,
          conversationId: typeof data.conversationId === 'string' ? data.conversationId : undefined,
          dataFilter: isPlainObject(data.dataFilter) ? data.dataFilter : undefined,
          oneShot: data.oneShot === true,
          cooldownMs: typeof data.cooldownMs === 'number' ? data.cooldownMs : undefined,
          expiresAt: typeof data.expiresAt === 'string' || typeof data.expiresAt === 'number' ? data.expiresAt : undefined,
          ttlMs: typeof data.ttlMs === 'number' ? data.ttlMs : undefined,
        },
        { userId: ownerUserId, role: ownerRole },
      );
      return { ok: true, registeredTrigger: trigger };
    }

    if (eventName === 'bot.wake') {
      const ownerUserId = clampString(rawEvent.ownerUserId, 128);
      if (!ownerUserId) {
        this.appendHistory({
          pluginId,
          event: eventName,
          ok: false,
          reason: 'missing_owner',
          summary: 'bot.wake requires explicit ownerUserId',
        });
        return { ok: false, reason: 'missing_owner' };
      }
      if (!this.canPluginWakeBot(pluginId)) {
        this.appendHistory({
          ownerUserId,
          pluginId,
          event: eventName,
          ok: false,
          reason: 'permission_denied',
          summary: `Plugin ${pluginId} lacks permissions.botWake`,
        });
        return { ok: false, reason: 'permission_denied' };
      }
      const ownerRole = this.db.getUserById(ownerUserId)?.role ?? 'member';
      const explicitAgentId = clampString(data.agentId, 128);
      const agentId =
        explicitAgentId ||
        this.resolveDefaultAgentForPlugin(this.readStore(), ownerUserId, pluginId, ownerRole);
      const prompt = clampString(data.prompt || data.message || '', 16_000);
      if (!agentId || !prompt) return { ok: false, reason: 'invalid_wake_payload' };
      if (!AGENT_ID_RE.test(agentId) || !this.db.canUserAccessAgent(ownerUserId, ownerRole, agentId)) {
        this.appendHistory({
          ownerUserId,
          pluginId,
          event: eventName,
          agentId,
          ok: false,
          reason: 'access_denied',
          summary: clampString(prompt, 300),
        });
        return { ok: false, reason: 'access_denied' };
      }
      const res = this.wakeBotFn
        ? await this.wakeBotFn(agentId, ownerUserId, prompt, { source: `plugin:${pluginId}:bot.wake` })
        : { ok: false, reason: 'wake_unavailable' };
      this.appendHistory({
        ownerUserId,
        pluginId,
        event: eventName,
        agentId,
        ok: res.ok,
        reason: res.reason,
        summary: clampString(prompt, 300),
      });
      return res;
    }

    if (eventName === 'notify') {
      const ownerUserId = clampString(rawEvent.ownerUserId, 128);
      if (!ownerUserId) {
        this.appendHistory({
          pluginId,
          event: eventName,
          ok: false,
          reason: 'missing_owner',
          summary: 'notify requires explicit ownerUserId',
        });
        return { ok: false, reason: 'missing_owner' };
      }
      if (!this.canPluginNotify(pluginId)) {
        this.appendHistory({ ownerUserId, pluginId, event: eventName, ok: false, reason: 'permission_denied' });
        return { ok: false, reason: 'permission_denied' };
      }
      this.publishNotification([ownerUserId], {
        pluginId,
        title: clampString(data.title || `[${pluginId}]`, 160),
        body: clampString(data.body || data.message || '', 2000),
      });
      this.appendHistory({
        ownerUserId,
        pluginId,
        event: eventName,
        ok: true,
        summary: clampString(data.body || data.message || '', 300),
      });
      return { ok: true };
    }

    const enricher = this.enrichers.get(pluginId);
    let enriched: PluginTriggerEnrichedContext = {};
    if (enricher) {
      try {
        const out = await enricher({ event: eventName, data, pluginId });
        if (out && typeof out === 'object') enriched = out;
      } catch (err) {
        console.warn(
          `[plugin-triggers] enricher failed for ${pluginId}:${eventName}:`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }

    const fired: Array<{ triggerId: string; ok: boolean; results: Record<string, unknown> }> = [];
    const candidateIds = this.readStore().triggers
      .filter((trigger) =>
        this.matchesTrigger(
          trigger,
          {
            pluginId,
            event: eventName,
            data,
            ownerUserId: rawEvent.ownerUserId,
            explicitConversationOnly: rawEvent.explicitConversationOnly,
          },
          enriched,
        ),
      )
      .map((trigger) => trigger.id);

    for (const triggerId of candidateIds) {
      const outcome = await this.withTriggerLock(triggerId, async () => {
        // Re-read inside the per-trigger lock so concurrent oneShot/CRUD updates are respected.
        const latestStore = this.readStore();
        const latestTrigger = latestStore.triggers.find((t) => t.id === triggerId);
        if (
          !latestTrigger ||
          !this.matchesTrigger(
            latestTrigger,
            {
              pluginId,
              event: eventName,
              data,
              ownerUserId: rawEvent.ownerUserId,
              explicitConversationOnly: rawEvent.explicitConversationOnly,
            },
            enriched,
          )
        ) {
          return null;
        }
        const convKey =
          (enriched.conversationId && enriched.conversationId.trim()) ||
          (typeof data.conversationId === 'string' ? data.conversationId.trim() : '');
        const cooldownKey = `${latestTrigger.id}:${pluginId}:${eventName}:${convKey}`;
        const tsNow = this.now();
        if (this.isOnCooldown(cooldownKey, latestTrigger.cooldownMs, tsNow)) {
          return null;
        }
        this.recordCooldown(cooldownKey, tsNow);
        return await this.executeTrigger(
          latestTrigger,
          { pluginId, event: eventName, data },
          enriched,
          latestStore.defaultAgentByPlugin,
        );
      });
      if (outcome) fired.push(outcome);
    }
    return { ok: true, fired };
  }

  async testTrigger(
    id: string,
    opts: { userId: string; role?: 'admin' | 'member' },
  ): Promise<{ ok: boolean; triggerId: string; results: Record<string, unknown> }> {
    const role = opts.role ?? 'member';
    return await this.withTriggerLock(id, async () => {
      const store = this.readStore();
      const trigger = store.triggers.find((t) => t.id === id);
      if (!trigger || !this.canAccess(trigger.ownerUserId, opts.userId, role)) {
        throw notFound(`Trigger not found: ${id}`);
      }
      const pluginId = trigger.pluginId === '*' ? 'test-plugin' : trigger.pluginId;
      const event = trigger.events[0] === '*' ? 'test' : trigger.events[0]!;
      return await this.executeTrigger(
        trigger,
        { pluginId, event, data: { test: true, message: `测试触发: ${trigger.name}` } },
        {
          title: `[测试] ${trigger.name}`,
          summary: `来自插件触发器 ${trigger.id} 的手动测试通知。`,
          promptContext: `触发器 ${trigger.name} (${trigger.pluginId}:${trigger.events.join(',')}) 手动测试。`,
        },
        store.defaultAgentByPlugin,
        { isManualTest: true },
      );
    });
  }

  hasRegisteredEvents(): boolean {
    for (const meta of this.pluginMeta.values()) {
      if (Array.isArray(meta.events) && meta.events.length > 0) return true;
    }
    return false;
  }

  hasEventfulPlugins(enabledPlugins: Array<{ events?: string[]; manifest?: { events?: string[] } | null }>): boolean {
    if (this.hasRegisteredEvents()) return true;
    if (this.readStore().triggers.length > 0) return true;
    return enabledPlugins.some((p) => {
      const ev = p.events ?? p.manifest?.events;
      return Array.isArray(ev) && ev.length > 0;
    });
  }

  async executePlatformTool(
    agentId: string,
    userId: string,
    args: Record<string, unknown>,
  ): Promise<ToolExecutionResult> {
    const act = clampString(args.action, 32).toLowerCase();
    try {
      if (act === 'list') {
        const pluginId = typeof args.pluginId === 'string' ? args.pluginId : undefined;
        return { output: { ok: true, triggers: this.listTriggers({ pluginId, userId, role: 'member' }) } };
      }
      if (act === 'history') {
        const pluginId = typeof args.pluginId === 'string' ? args.pluginId : undefined;
        const limit = typeof args.limit === 'number' ? args.limit : 30;
        return { output: { ok: true, history: this.getHistory({ pluginId, userId, role: 'member', limit }) } };
      }
      if (act === 'list_bots') {
        return { output: { ok: true, bots: this.listAvailableBots(userId, 'member') } };
      }
      if (act === 'create') {
        const trigger = this.createTrigger(
          {
            id: typeof args.id === 'string' ? args.id : undefined,
            name: typeof args.name === 'string' ? args.name : undefined,
            pluginId: typeof args.pluginId === 'string' ? args.pluginId : '*',
            events: Array.isArray(args.events)
              ? (args.events as string[])
              : typeof args.event === 'string'
                ? [args.event]
                : ['*'],
            action: typeof args.triggerAction === 'string' ? args.triggerAction : 'wake',
            agentId: typeof args.agentId === 'string' ? args.agentId : undefined,
            agentName: typeof args.agentName === 'string' ? args.agentName : undefined,
            promptTemplate: typeof args.promptTemplate === 'string' ? args.promptTemplate : undefined,
            titleTemplate: typeof args.titleTemplate === 'string' ? args.titleTemplate : undefined,
            projectId: typeof args.projectId === 'string' ? args.projectId : undefined,
            conversationId: typeof args.conversationId === 'string' ? args.conversationId : undefined,
            dataFilter: isPlainObject(args.dataFilter) ? args.dataFilter : undefined,
            oneShot: typeof args.oneShot === 'boolean' ? args.oneShot : undefined,
            enabled: typeof args.enabled === 'boolean' ? args.enabled : undefined,
            cooldownMs: typeof args.cooldownMs === 'number' ? args.cooldownMs : undefined,
            expiresAt: args.expiresAt === null || typeof args.expiresAt === 'string' || typeof args.expiresAt === 'number' ? args.expiresAt : undefined,
            ttlMs: typeof args.ttlMs === 'number' ? args.ttlMs : undefined,
          },
          { userId, createdByAgentId: agentId },
        );
        return { output: { ok: true, trigger } };
      }
      if (act === 'update') {
        const id = clampString(args.id ?? args.triggerId, 128);
        const trigger = this.updateTrigger(
          id,
          {
            ...(typeof args.name === 'string' ? { name: args.name } : {}),
            ...(typeof args.pluginId === 'string' ? { pluginId: args.pluginId } : {}),
            ...(Array.isArray(args.events) ? { events: args.events as string[] } : {}),
            ...(typeof args.event === 'string' ? { events: [args.event] } : {}),
            ...(typeof args.triggerAction === 'string' ? { action: args.triggerAction } : {}),
            ...(typeof args.agentId === 'string' ? { agentId: args.agentId } : {}),
            ...(typeof args.promptTemplate === 'string' ? { promptTemplate: args.promptTemplate } : {}),
            ...(typeof args.titleTemplate === 'string' ? { titleTemplate: args.titleTemplate } : {}),
            ...(typeof args.projectId === 'string' ? { projectId: args.projectId } : {}),
            ...(typeof args.conversationId === 'string' ? { conversationId: args.conversationId } : {}),
            ...(isPlainObject(args.dataFilter) ? { dataFilter: args.dataFilter } : {}),
            ...(typeof args.oneShot === 'boolean' ? { oneShot: args.oneShot } : {}),
            ...(typeof args.enabled === 'boolean' ? { enabled: args.enabled } : {}),
            ...(typeof args.cooldownMs === 'number' ? { cooldownMs: args.cooldownMs } : {}),
            ...(args.expiresAt === null || typeof args.expiresAt === 'string' || typeof args.expiresAt === 'number'
              ? { expiresAt: args.expiresAt }
              : {}),
            ...(typeof args.ttlMs === 'number' ? { ttlMs: args.ttlMs } : {}),
          },
          { userId },
        );
        return { output: { ok: true, trigger } };
      }
      if (act === 'delete') {
        const id = clampString(args.id ?? args.triggerId, 128);
        return { output: this.deleteTrigger(id, { userId }) };
      }
      if (act === 'test') {
        const id = clampString(args.id ?? args.triggerId, 128);
        return { output: await this.testTrigger(id, { userId }) };
      }
      return { output: { ok: false, error: `Unknown trigger action: ${act}` }, isError: true };
    } catch (err) {
      return { output: { ok: false, error: err instanceof Error ? err.message : String(err) }, isError: true };
    }
  }
}
