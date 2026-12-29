import type { AgentSummary, HostSettings, TolerantTranscriptEntry } from '@rokbot/protocol';
import type { SoundName } from '@/transport/desktop-bridge';

/**
 * Deterministic 16-hex hostId per UX_SPEC §9 (`rb:<hostId>:` namespace).
 * Uses two independent 32-bit FNV-1a passes so it runs synchronously in all environments.
 */
export function computeHostId(gatewayUrl: string, deviceId: string): string {
  const input = `${gatewayUrl.replace(/\/+$/, '')}\n${deviceId}`;
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c ^ ((i + 1) & 0xff);
    h2 = Math.imul(h2, 0x01000193);
  }
  const p1 = (h1 >>> 0).toString(16).padStart(8, '0');
  const p2 = (h2 >>> 0).toString(16).padStart(8, '0');
  return `${p1}${p2}`;
}

export interface HomeSnapshot {
  v: 1;
  savedAt: number;
  agents: AgentSummary[];
  hostSettings: Partial<HostSettings>;
  profile?: {
    displayName?: string;
    username?: string;
    avatarUrl?: string | null;
    avatarDataUrl?: string | null;
  };
}

export interface DraftAttachment {
  id: string;
  name: string;
  size: number;
  mimeType: string;
  committedPath?: string;
  previewDataUrl?: string;
  uploadProgress?: number;
  status: 'uploading' | 'ready' | 'error';
  error?: string;
}

export interface AgentDraft {
  /** Persisted before POST so a reload can retry this exact draft idempotently. */
  clientNonce?: string;
  text: string;
  quote?: { entryId: string; excerpt: string; authorName?: string };
  attachments: DraftAttachment[];
  updatedAt: number;
}

export interface OutboxItem {
  id: string;
  agentId: string;
  clientNonce: string;
  prompt: string;
  attachmentPaths: string[];
  attachmentNames: string[];
  replyTo?: string;
  attempts: number;
  nextAttemptAt: number;
  lastError?: string;
  permanentError?: boolean;
  /** A 409 means status for this nonce may refer to a different payload. */
  nonceConflict?: boolean;
  createdAt: number;
}

export interface SectionCollapseState {
  pending: boolean;
  running: boolean;
  unread: boolean;
  read: boolean;
  custom: Record<string, boolean>;
}

export interface StoredBrowserAccount {
  id: string;
  gatewayUrl: string;
  deviceId: string;
  clientDeviceId?: string;
  token?: string;
  label: string;
  user?: { id: string; username: string; displayName: string; role: 'admin' | 'member' } | null;
  adminTrusted?: boolean;
  pairedAt: number;
}

const MAX_TAIL_CHATS = 30;
const MAX_TAIL_ENTRIES = 80;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

function safeGetItem(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeSetItem(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // QuotaExceeded or private browsing; ignore gracefully
  }
}

function safeRemoveItem(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // ignore
  }
}

function readJson<T>(key: string): T | null {
  const raw = safeGetItem(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    safeSetItem(key, JSON.stringify(value));
  } catch {
    // ignore
  }
}

export function generateAccountClientDeviceId(): string {
  const bytes = new Uint8Array(12);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `web-acct-${hex}`;
}

export function getOrCreateClientDeviceId(): string {
  const key = 'rb:global:clientDeviceId';
  const existing = safeGetItem(key);
  if (existing && existing.length >= 8) return existing;
  const created = generateAccountClientDeviceId();
  safeSetItem(key, created);
  return created;
}

// Browser multi-account persistence
const ACCOUNTS_KEY = 'rb:global:accounts';
const ACTIVE_ACCOUNT_KEY = 'rb:global:lastHostId';

export function loadBrowserAccounts(): StoredBrowserAccount[] {
  const list = readJson<StoredBrowserAccount[]>(ACCOUNTS_KEY);
  return Array.isArray(list) ? list : [];
}

export function saveBrowserAccounts(accounts: StoredBrowserAccount[]): void {
  writeJson(ACCOUNTS_KEY, accounts);
}

export function loadLastAccountId(): string | null {
  return safeGetItem(ACTIVE_ACCOUNT_KEY);
}

export function saveLastAccountId(id: string | null): void {
  if (id) safeSetItem(ACTIVE_ACCOUNT_KEY, id);
  else safeRemoveItem(ACTIVE_ACCOUNT_KEY);
}

// Host-scoped cache helpers
export class HostLocalCache {
  readonly prefix: string;

  constructor(readonly hostId: string) {
    this.prefix = `rb:${hostId}:`;
  }

  private k(suffix: string): string {
    return `${this.prefix}${suffix}`;
  }

  // Home snapshot (UX_SPEC §9.1)
  readHomeSnapshot(): { snapshot: HomeSnapshot; isStale7d: boolean } | null {
    const snap = readJson<HomeSnapshot>(this.k('home'));
    if (!snap || snap.v !== 1 || !Array.isArray(snap.agents)) return null;
    const isStale7d = Date.now() - snap.savedAt > SEVEN_DAYS_MS;
    return { snapshot: snap, isStale7d };
  }

  writeHomeSnapshot(snap: Omit<HomeSnapshot, 'v' | 'savedAt'>): void {
    const slimAgents = snap.agents.map((a) => ({
      ...a,
      avatarDataUrl:
        typeof a.avatarDataUrl === 'string' && a.avatarDataUrl.length < 12_000
          ? a.avatarDataUrl
          : null,
    }));
    const safeProfile = snap.profile
      ? {
          ...snap.profile,
          avatarDataUrl:
            typeof snap.profile.avatarDataUrl === 'string' &&
            snap.profile.avatarDataUrl.length < 150_000
              ? snap.profile.avatarDataUrl
              : null,
        }
      : undefined;
    const payload: HomeSnapshot = {
      v: 1,
      savedAt: Date.now(),
      agents: slimAgents,
      hostSettings: snap.hostSettings,
      profile: safeProfile,
    };
    writeJson(this.k('home'), payload);
  }

  readLastSelectedAgentId(): string | null {
    const id = safeGetItem(this.k('lastSelectedAgentId'));
    return id && id.trim() ? id.trim() : null;
  }

  writeLastSelectedAgentId(agentId: string | null): void {
    if (agentId && agentId.trim()) {
      safeSetItem(this.k('lastSelectedAgentId'), agentId.trim());
    } else {
      safeRemoveItem(this.k('lastSelectedAgentId'));
    }
  }

  readRecentTranscriptTails(limit = 10): Record<string, TolerantTranscriptEntry[]> {
    const out: Record<string, TolerantTranscriptEntry[]> = {};
    const lru = readJson<string[]>(this.k('tail_lru')) ?? [];
    for (const id of lru.slice(0, Math.max(0, limit))) {
      if (!id) continue;
      const entries = this.readTranscriptTail(id);
      if (entries) {
        out[id] = entries;
      }
    }
    return out;
  }

  // Per-chat tail cache (LRU 30 chats max, 80 entries max)
  readTranscriptTail(agentId: string): TolerantTranscriptEntry[] | null {
    const data = readJson<{ savedAt: number; entries: TolerantTranscriptEntry[] }>(
      this.k(`tail:${agentId}`),
    );
    if (!data || !Array.isArray(data.entries)) return null;
    return data.entries;
  }

  writeTranscriptTail(agentId: string, entries: TolerantTranscriptEntry[]): void {
    const trimmed = entries.slice(-MAX_TAIL_ENTRIES);
    writeJson(this.k(`tail:${agentId}`), { savedAt: Date.now(), entries: trimmed });
    const lruKey = this.k('tail_lru');
    const prev = readJson<string[]>(lruKey) ?? [];
    const next = [agentId, ...prev.filter((id) => id !== agentId)];
    if (next.length > MAX_TAIL_CHATS) {
      const evicted = next.splice(MAX_TAIL_CHATS);
      for (const id of evicted) {
        safeRemoveItem(this.k(`tail:${id}`));
      }
    }
    writeJson(lruKey, next);
  }

  // Per-agent draft (UX_SPEC §9.2)
  readDraft(agentId: string): AgentDraft | null {
    const d = readJson<AgentDraft>(this.k(`draft:${agentId}`));
    if (!d || typeof d.text !== 'string') return null;
    return d;
  }

  writeDraft(agentId: string, draft: AgentDraft | null): void {
    if (
      !draft ||
      (draft.text.trim().length === 0 && draft.attachments.length === 0 && !draft.quote)
    ) {
      safeRemoveItem(this.k(`draft:${agentId}`));
      return;
    }
    // Strip large inline base64 previews if needed; keep metadata
    const sanitized: AgentDraft = {
      ...draft,
      attachments: draft.attachments.map((att) => ({
        ...att,
        previewDataUrl:
          att.previewDataUrl && att.previewDataUrl.length < 100_000 ? att.previewDataUrl : undefined,
      })),
    };
    writeJson(this.k(`draft:${agentId}`), sanitized);
  }

  listDraftPreviews(): Record<string, string> {
    const out: Record<string, string> = {};
    const draftPrefix = this.k('draft:');
    try {
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        if (!key || !key.startsWith(draftPrefix)) continue;
        const agentId = key.slice(draftPrefix.length);
        const d = readJson<AgentDraft>(key);
        if (d && (d.text.trim().length > 0 || d.attachments.length > 0)) {
          out[agentId] = d.text.trim() || `[${d.attachments.length}]`;
        }
      }
    } catch {
      // ignore
    }
    return out;
  }

  purgeAgent(agentId: string): void {
    safeRemoveItem(this.k(`draft:${agentId}`));
    safeRemoveItem(this.k(`tail:${agentId}`));
    const outbox = this.readOutbox().filter((i) => i.agentId !== agentId);
    this.writeOutbox(outbox);
  }

  // Failed-send retry queue (UX_SPEC §9.3)
  readOutbox(): OutboxItem[] {
    const items = readJson<OutboxItem[]>(this.k('outbox'));
    return Array.isArray(items) ? items : [];
  }

  writeOutbox(items: OutboxItem[]): void {
    writeJson(this.k('outbox'), items);
  }

  // Section collapse memory (UX_SPEC §9.4)
  readSections(readCount = 0): SectionCollapseState {
    const stored = readJson<Partial<SectionCollapseState>>(this.k('sections'));
    return {
      pending: stored?.pending ?? false,
      running: stored?.running ?? false,
      unread: stored?.unread ?? false,
      read: stored?.read ?? readCount > 20,
      custom: stored?.custom ?? {},
    };
  }

  writeSections(state: SectionCollapseState): void {
    writeJson(this.k('sections'), state);
    const collapsedIds = Object.entries(state.custom ?? {})
      .filter(([, collapsed]) => Boolean(collapsed))
      .map(([id]) => id);
    writeJson(this.k('collapsedSectionIds'), collapsedIds);
  }

  readCollapsedSectionIds(): string[] {
    const list = readJson<string[]>(this.k('collapsedSectionIds'));
    return Array.isArray(list) ? list : [];
  }

  // Per-host list arrangement (migrating legacy global key on first read)
  readListArrangement(): 'official' | 'lastMessage' {
    const perHost = safeGetItem(this.k('listArrangement'));
    if (perHost === 'official' || perHost === 'lastMessage') return perHost;
    const legacy = safeGetItem('rokbot.listArrangement') ?? safeGetItem('rokbot.listArrangement.v1');
    if (legacy === 'official' || legacy === 'lastMessage') {
      safeSetItem(this.k('listArrangement'), legacy);
      return legacy;
    }
    return 'official';
  }

  writeListArrangement(mode: 'official' | 'lastMessage'): void {
    safeSetItem(this.k('listArrangement'), mode);
    safeSetItem('rokbot.listArrangement', mode);
  }

  // Right panel open state (UX_SPEC §9.5)
  readRightPanelOpen(): boolean {
    const val = safeGetItem(this.k('rightPanelOpen'));
    return val === null ? true : val === '1';
  }

  writeRightPanelOpen(open: boolean): void {
    safeSetItem(this.k('rightPanelOpen'), open ? '1' : '0');
  }

  // Notification sound & haptics prefs
  readSoundPref(): SoundName {
    const v = safeGetItem(this.k('soundId')) as SoundName | null;
    return v ?? 'ping-1-open-blip';
  }

  writeSoundPref(id: SoundName): void {
    safeSetItem(this.k('soundId'), id);
  }

  readCustomSound(): { name: string; dataUrl: string } | null {
    const raw = safeGetItem(this.k('customSound'));
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as { name?: unknown; dataUrl?: unknown };
      if (typeof parsed.name === 'string' && typeof parsed.dataUrl === 'string' && parsed.dataUrl.startsWith('data:')) {
        return { name: parsed.name, dataUrl: parsed.dataUrl };
      }
    } catch {
      // ignore
    }
    return null;
  }

  writeCustomSound(val: { name: string; dataUrl: string } | null): boolean {
    if (!val) {
      safeSetItem(this.k('customSound'), '');
      return true;
    }
    try {
      localStorage.setItem(this.k('customSound'), JSON.stringify(val));
      return true;
    } catch {
      return false;
    }
  }

  readPlayNotificationSound(): boolean {
    const v = safeGetItem(this.k('playSound'));
    return v === null ? true : v === '1';
  }

  writePlayNotificationSound(enabled: boolean): void {
    safeSetItem(this.k('playSound'), enabled ? '1' : '0');
  }

  readHapticsEnabled(): boolean {
    const v = safeGetItem(this.k('haptics'));
    return v === null ? true : v === '1';
  }

  writeHapticsEnabled(enabled: boolean): void {
    safeSetItem(this.k('haptics'), enabled ? '1' : '0');
  }

  clearAll(): void {
    try {
      const keys: string[] = [];
      for (let i = 0; i < localStorage.length; i += 1) {
        const k = localStorage.key(i);
        if (k && k.startsWith(this.prefix)) keys.push(k);
      }
      for (const k of keys) localStorage.removeItem(k);
    } catch {
      // ignore
    }
  }
}
