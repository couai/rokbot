import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { formatNotificationBannerBody } from '@rokbot/protocol';
import type {
  DesktopNotificationPreferences,
  DesktopPlatform,
  HostEvent,
  SoundName,
} from '../shared/desktop-bridge.js';
import { resolveSoundAssetPath, resolveUnpackedSoundAssetPath, VALID_SOUND_NAMES } from './sound-assets.js';

export const DEFAULT_NOTIFICATION_PREFS: DesktopNotificationPreferences = {
  enabled: true,
  playSound: true,
  sound: 'ping-1-open-blip',
  frequency: 'every-reply',
  showBadge: true,
};

export interface NotificationDecision {
  kind: 'agent-done' | 'needs-input' | 'reply' | 'notification';
  agentId?: string;
  deepLink?: string;
  messageId?: string;
  title: string;
  body: string;
  urgency: 'normal' | 'critical';
  playSound: boolean;
  sound: SoundName;
  silentOsNotification: true;
}

interface AgentObservedState {
  name: string;
  isRunning: boolean;
  awaitingInput: boolean;
  lastActivityAtMs: number;
  lastMessageId: string | null;
  lastMessageAtMs: number | null;
  isHiddenFromSidebar: boolean;
  notificationsEnabled: boolean;
}

export function extractDeepLinkFromNotificationPayload(
  obj: Record<string, unknown>,
  depth = 0,
): string | undefined {
  for (const key of ['deepLink', 'deep_link', 'url']) {
    const raw = obj[key];
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
  }
  if (depth < 1) {
    for (const nestedKey of ['notification', 'data', 'payload', 'meta']) {
      const nested = obj[nestedKey];
      if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
        const hit = extractDeepLinkFromNotificationPayload(nested as Record<string, unknown>, depth + 1);
        if (hit) return hit;
      }
    }
  }
  return undefined;
}

export function extractAgentIdFromNotificationPayload(
  obj: Record<string, unknown>,
  depth = 0,
): string | undefined {
  for (const key of ['agentId', 'botId', 'agent_id', 'bot_id']) {
    const raw = obj[key];
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (trimmed && trimmed.toLowerCase() !== 'system') return trimmed;
    }
  }
  for (const key of ['deepLink', 'deep_link', 'url']) {
    const raw = obj[key];
    if (typeof raw === 'string') {
      const m = /agent\/([^/?#]+)/i.exec(raw);
      if (m?.[1]) {
        let decoded = m[1].trim();
        try {
          decoded = decodeURIComponent(m[1]).trim();
        } catch {
          // keep raw trimmed value
        }
        if (decoded && decoded.toLowerCase() !== 'system') return decoded;
      }
    }
  }
  if (depth < 1) {
    for (const nestedKey of ['notification', 'data', 'payload', 'meta']) {
      const nested = obj[nestedKey];
      if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
        const hit = extractAgentIdFromNotificationPayload(nested as Record<string, unknown>, depth + 1);
        if (hit) return hit;
      }
    }
  }
  return undefined;
}

function normalizeNotificationPrefs(
  base: DesktopNotificationPreferences,
  patch: Partial<DesktopNotificationPreferences>,
): DesktopNotificationPreferences {
  const out: DesktopNotificationPreferences = {
    enabled: typeof patch.enabled === 'boolean' ? patch.enabled : base.enabled,
    playSound: typeof patch.playSound === 'boolean' ? patch.playSound : base.playSound,
    sound:
      typeof patch.sound === 'string' && VALID_SOUND_NAMES.has(patch.sound as SoundName)
        ? (patch.sound as SoundName)
        : base.sound,
    frequency:
      patch.frequency === 'task-complete' || patch.frequency === 'every-reply'
        ? patch.frequency
        : base.frequency,
    showBadge: typeof patch.showBadge === 'boolean' ? patch.showBadge : base.showBadge ?? true,
  };
  const nextPath =
    patch.customSoundPath === undefined ? base.customSoundPath : patch.customSoundPath;
  const nextName =
    patch.customSoundName === undefined ? base.customSoundName : patch.customSoundName;
  if (typeof nextPath === 'string' && nextPath.trim()) {
    out.customSoundPath = nextPath.trim();
  }
  if (typeof nextName === 'string' && nextName.trim()) {
    out.customSoundName = nextName.trim();
  }
  return out;
}

export class NotificationPreferencesStore {
  private readonly filePath: string;
  private prefs: DesktopNotificationPreferences = { ...DEFAULT_NOTIFICATION_PREFS };
  private loaded = false;
  private loadPromise: Promise<DesktopNotificationPreferences> | null = null;
  private persistChain: Promise<void> = Promise.resolve();

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  async load(): Promise<DesktopNotificationPreferences> {
    if (this.loaded) return { ...this.prefs };
    if (this.loadPromise) return this.loadPromise;
    this.loadPromise = (async () => {
      try {
        const raw = await fs.readFile(this.filePath, 'utf8');
        const parsed = JSON.parse(raw) as Partial<DesktopNotificationPreferences>;
        if (parsed && typeof parsed === 'object') {
          this.prefs = normalizeNotificationPrefs(DEFAULT_NOTIFICATION_PREFS, parsed);
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== 'ENOENT') {
          // Ignore corrupt file and fall back to defaults.
        }
      }
      this.loaded = true;
      return { ...this.prefs };
    })();
    try {
      return await this.loadPromise;
    } finally {
      this.loadPromise = null;
    }
  }

  getSync(): DesktopNotificationPreferences {
    return { ...this.prefs };
  }

  async update(patch: Partial<DesktopNotificationPreferences>): Promise<DesktopNotificationPreferences> {
    await this.load();
    this.prefs = normalizeNotificationPrefs(this.prefs, patch);
    const snapshot = { ...this.prefs };
    await this.persist();
    return snapshot;
  }

  private persist(): Promise<void> {
    const run = this.persistChain.then(() => this.persistOnce());
    this.persistChain = run.catch(() => {});
    return run;
  }

  private async persistOnce(): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    try {
      await fs.writeFile(tmp, JSON.stringify(this.prefs, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      await fs.rename(tmp, this.filePath);
    } catch (err) {
      await fs.unlink(tmp).catch(() => {});
      throw err;
    }
  }
}

export interface NotificationDeciderOptions {
  prefs?: Partial<DesktopNotificationPreferences>;
  doneThrottleMs?: number;
  maxSeenPerAgent?: number;
  nowFn?: () => number;
  isWindowFocusedFn?: () => boolean;
}

/**
 * Deterministic main-process NotificationDecider:
 * - Tracks actively viewed agent & window focus state (`setViewingAgent`, `setWindowFocused`).
 * - Suppresses alerts when actively viewing that agent in a focused window.
 * - Dedupes by `messageId` (256-entry ring per agent).
 * - Throttles `agent-done` per agent (5s window).
 * - Elevates `needs-input` (`pendingAction` / `awaitingUserResponse`) as critical without done-throttle suppression.
 */
export class NotificationDecider {
  private prefs: DesktopNotificationPreferences;
  private readonly doneThrottleMs: number;
  private readonly maxSeenPerAgent: number;
  private readonly nowFn: () => number;
  private readonly isWindowFocusedFn?: () => boolean;

  private viewingAgentId: string | null = null;
  private viewingAgentName: string | null = null;
  private windowFocused = true;
  private bootedAtMs: number;
  private hasSeenInitialRoster = false;

  private readonly seenIdsByAgent = new Map<string, string[]>();
  private readonly lastDoneAtByAgent = new Map<string, number>();
  private readonly agentSnapshots = new Map<string, AgentObservedState>();

  constructor(options: NotificationDeciderOptions = {}) {
    this.prefs = {
      ...DEFAULT_NOTIFICATION_PREFS,
      ...(options.prefs ?? {}),
    };
    this.doneThrottleMs = Math.max(0, options.doneThrottleMs ?? 5000);
    this.maxSeenPerAgent = Math.max(16, options.maxSeenPerAgent ?? 256);
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.isWindowFocusedFn = options.isWindowFocusedFn;
    this.bootedAtMs = this.nowFn();
  }

  getPreferences(): DesktopNotificationPreferences {
    return { ...this.prefs };
  }

  setPreferences(patch: Partial<DesktopNotificationPreferences>): DesktopNotificationPreferences {
    this.prefs = normalizeNotificationPrefs(this.prefs, patch);
    return this.getPreferences();
  }

  resolveAgentIdByName(name?: string | null): string | undefined {
    const target = typeof name === 'string' ? name.trim() : '';
    if (!target) return undefined;
    for (const [id, snap] of this.agentSnapshots.entries()) {
      if (snap.name.trim() === target) return id;
    }
    const lower = target.toLowerCase();
    for (const [id, snap] of this.agentSnapshots.entries()) {
      if (snap.name.trim().toLowerCase() === lower) return id;
    }
    const sepChars = new Set([' ', '·', ':', '：', '-', '—']);
    let bestId: string | undefined;
    let bestLen = 0;
    for (const [id, snap] of this.agentSnapshots.entries()) {
      const normName = snap.name.trim().toLowerCase();
      if (!normName || normName.length <= bestLen) continue;
      if (lower.startsWith(normName) && lower.length > normName.length) {
        const nextCh = lower[normName.length]!;
        if (sepChars.has(nextCh)) {
          bestId = id;
          bestLen = normName.length;
        }
      }
    }
    return bestId;
  }

  registerAgentNames(entries: Array<{ id: string; name: string }>): void {
    for (const entry of entries) {
      const id = typeof entry.id === 'string' ? entry.id.trim() : '';
      const name = typeof entry.name === 'string' ? entry.name.trim() : '';
      if (!id || !name) continue;
      const existing = this.agentSnapshots.get(id);
      if (existing) {
        existing.name = name;
      } else {
        this.agentSnapshots.set(id, {
          name,
          isRunning: false,
          awaitingInput: false,
          lastActivityAtMs: 0,
          lastMessageId: null,
          lastMessageAtMs: null,
          isHiddenFromSidebar: false,
          notificationsEnabled: true,
        });
      }
      if (id === this.viewingAgentId) {
        this.viewingAgentName = name;
      }
    }
  }

  setViewingAgent(agentId: string | null, agentName?: string | null): void {
    const cleanId = typeof agentId === 'string' && agentId.trim() ? agentId.trim() : null;
    this.viewingAgentId = cleanId;
    if (!cleanId) {
      this.viewingAgentName = null;
      return;
    }
    const explicit = typeof agentName === 'string' && agentName.trim() ? agentName.trim() : null;
    this.viewingAgentName = explicit ?? this.agentSnapshots.get(cleanId)?.name ?? null;
  }

  getViewingAgent(): string | null {
    return this.viewingAgentId;
  }

  setWindowFocused(focused: boolean): void {
    this.windowFocused = Boolean(focused);
  }

  isWindowFocused(): boolean {
    return this.windowFocused;
  }

  resetAccountState(): void {
    this.seenIdsByAgent.clear();
    this.lastDoneAtByAgent.clear();
    this.agentSnapshots.clear();
    this.viewingAgentId = null;
    this.viewingAgentName = null;
    this.hasSeenInitialRoster = false;
    this.bootedAtMs = this.nowFn();
  }

  markStreamConnected(): void {
    this.bootedAtMs = this.nowFn();
    this.hasSeenInitialRoster = false;
  }

  private extractEventTimestampMs(obj: Record<string, unknown>): number | null {
    for (const key of ['createdAtMs', 'timestampMs', 'timestamp', 'createdAt', 'at', 'sentAt']) {
      const raw = obj[key];
      if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
        return raw < 1e12 ? raw * 1000 : raw;
      }
      if (typeof raw === 'string' && raw.trim()) {
        const parsed = Date.parse(raw);
        if (Number.isFinite(parsed) && parsed > 0) return parsed;
      }
    }
    return null;
  }

  private recordSeenMessage(agentKey: string, messageId: string): boolean {
    let ring = this.seenIdsByAgent.get(agentKey);
    if (!ring) {
      ring = [];
      this.seenIdsByAgent.set(agentKey, ring);
    }
    if (ring.includes(messageId)) {
      return false;
    }
    ring.push(messageId);
    if (ring.length > this.maxSeenPerAgent) {
      ring.splice(0, ring.length - this.maxSeenPerAgent);
    }
    return true;
  }

  private isSuppressedOnScreen(agentId?: string, title?: string): boolean {
    const focused = this.isWindowFocusedFn ? this.isWindowFocusedFn() : this.windowFocused;
    if (!focused) return false;
    if (agentId && this.viewingAgentId && this.viewingAgentId === agentId) return true;
    if (title && this.viewingAgentName) {
      const normTitle = title.trim().toLowerCase();
      const normViewing = this.viewingAgentName.trim().toLowerCase();
      if (
        normViewing &&
        (normTitle === normViewing ||
          normTitle.startsWith(`${normViewing} `) ||
          normTitle.startsWith(`${normViewing}·`) ||
          normTitle.startsWith(`${normViewing}:`) ||
          normTitle.startsWith(`${normViewing}-`))
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Evaluates a direct notification candidate (e.g. from `notify.show` or SSE).
   */
  decide(candidate: {
    kind: NotificationDecision['kind'];
    agentId?: string;
    deepLink?: string;
    messageId?: string;
    title: string;
    body?: string;
    isHiddenFromSidebar?: boolean;
    notificationsEnabled?: boolean;
    readAtLatestActivity?: boolean;
    soundOverride?: SoundName | null;
    forceSilent?: boolean;
  }): NotificationDecision | null {
    if (!this.prefs.enabled) return null;
    if (candidate.isHiddenFromSidebar) return null;
    if (candidate.notificationsEnabled === false) return null;

    const isNeedsInput = candidate.kind === 'needs-input';
    if (this.isSuppressedOnScreen(candidate.agentId, candidate.title)) {
      return null;
    }
    const currentlyFocused = this.isWindowFocusedFn ? this.isWindowFocusedFn() : this.windowFocused;
    if (currentlyFocused && candidate.readAtLatestActivity && !isNeedsInput) {
      return null;
    }
    if (this.prefs.frequency === 'task-complete' && candidate.kind === 'reply') {
      return null;
    }

    const agentKey = candidate.agentId || '__global__';
    if (candidate.messageId) {
      if (!this.recordSeenMessage(agentKey, candidate.messageId)) {
        return null;
      }
    }

    const now = this.nowFn();
    if (candidate.kind === 'agent-done' && this.doneThrottleMs > 0) {
      const last = this.lastDoneAtByAgent.get(agentKey);
      if (last !== undefined && now - last < this.doneThrottleMs) {
        return null;
      }
      this.lastDoneAtByAgent.set(agentKey, now);
    }

    const sound =
      candidate.soundOverride && VALID_SOUND_NAMES.has(candidate.soundOverride)
        ? candidate.soundOverride
        : this.prefs.sound;

    return {
      kind: candidate.kind,
      agentId: candidate.agentId,
      ...(candidate.deepLink ? { deepLink: candidate.deepLink } : {}),
      messageId: candidate.messageId,
      title: candidate.title,
      body: formatNotificationBannerBody(candidate.body),
      urgency: isNeedsInput ? 'critical' : 'normal',
      playSound: !candidate.forceSilent && this.prefs.playSound,
      sound,
      silentOsNotification: true,
    };
  }

  /**
   * Evaluates an incoming Host SSE event (`events` or `notifications` stream) and returns zero or more notifications to show.
   */
  evaluateHostEvent(stream: 'events' | 'notifications', event: HostEvent): NotificationDecision[] {
    const payload = event.payload;
    if (!payload || typeof payload !== 'object') return [];
    const obj = payload as Record<string, unknown>;

    // Handle live notification-settings updates from Host
    if (
      event.channel === 'notification-settings' ||
      event.event === 'notification-settings' ||
      obj.type === 'notification-settings'
    ) {
      const freq = obj.frequency === 'task-complete' || obj.frequency === 'every-reply' ? obj.frequency : undefined;
      const enabled = typeof obj.isEnabled === 'boolean' ? obj.isEnabled : typeof obj.enabled === 'boolean' ? obj.enabled : undefined;
      this.setPreferences({
        ...(freq ? { frequency: freq } : {}),
        ...(enabled !== undefined ? { enabled } : {}),
      });
      return [];
    }

    if (stream === 'notifications') {
      const messageId =
        typeof obj.messageId === 'string'
          ? obj.messageId
          : typeof obj.id === 'string'
            ? obj.id
            : event.id;
      const rawKind = String(obj.kind ?? obj.type ?? event.event ?? 'notification').toLowerCase();
      if (rawKind === 'incoming-call') {
        return [];
      }
      const isNeedsInput =
        rawKind.includes('needs-input') ||
        rawKind.includes('needs_input') ||
        rawKind.includes('approval') ||
        rawKind.includes('awaiting') ||
        Boolean(obj.pendingAction) ||
        Boolean(obj.awaitingUserResponse);
      const isDone = rawKind.includes('done') || rawKind.includes('complete');
      const kind: NotificationDecision['kind'] = isNeedsInput
        ? 'needs-input'
        : isDone
          ? 'agent-done'
          : 'notification';

      const agentName = typeof obj.agentName === 'string' && obj.agentName ? obj.agentName : 'RokBot';
      const title =
        typeof obj.title === 'string' && obj.title.trim()
          ? obj.title.trim()
          : isNeedsInput
            ? `${agentName} needs your input`
            : agentName;
      const body =
        typeof obj.body === 'string'
          ? obj.body
          : typeof obj.message === 'string'
            ? obj.message
            : isNeedsInput
              ? `${agentName} is waiting for your confirmation.`
              : '';
      const deepLink = extractDeepLinkFromNotificationPayload(obj);
      const agentId =
        extractAgentIdFromNotificationPayload(obj) ??
        this.resolveAgentIdByName(agentName) ??
        this.resolveAgentIdByName(title);

      // Suppress historical/read/replayed notifications emitted on fresh install or reconnect.
      if (obj.read === true || obj.isRead === true || obj.replayed === true || obj.historical === true) {
        if (messageId) this.recordSeenMessage(agentId ?? '__global__', messageId);
        return [];
      }
      const eventTs = this.extractEventTimestampMs(obj);
      if (eventTs !== null && eventTs < this.bootedAtMs - 15_000) {
        if (messageId) this.recordSeenMessage(agentId ?? '__global__', messageId);
        return [];
      }

      const decision = this.decide({
        kind,
        agentId,
        deepLink,
        messageId,
        title,
        body,
        isHiddenFromSidebar: Boolean(obj.isHiddenFromSidebar),
        notificationsEnabled: obj.notificationsEnabled !== false,
      });
      return decision ? [decision] : [];
    }

    // `events` stream: observe agent transitions (`agents` / `agent-upserted`)
    if (event.channel === 'agents' || event.channel === 'agent-upserted' || event.event === 'agent-upserted') {
      const rawAgents: Record<string, unknown>[] = Array.isArray(obj.agents)
        ? (obj.agents.filter((a): a is Record<string, unknown> => Boolean(a && typeof a === 'object')))
        : obj.agent && typeof obj.agent === 'object'
          ? [obj.agent as Record<string, unknown>]
          : typeof obj.id === 'string'
            ? [obj]
            : [];

      const isInitialRosterSnapshot = !this.hasSeenInitialRoster && Array.isArray(obj.agents);
      if (isInitialRosterSnapshot) {
        this.hasSeenInitialRoster = true;
      }
      const decisions: NotificationDecision[] = [];
      for (const ag of rawAgents) {
        const id = typeof ag.id === 'string' ? ag.id : '';
        if (!id) continue;
        const name = typeof ag.name === 'string' && ag.name.trim() ? ag.name.trim() : id;
        const isRunning = Boolean(ag.isRunning);
        const awaitingInput = Boolean(ag.awaitingUserResponse || ag.pendingAction);
        const lastActivityAtMs =
          typeof ag.lastActivityAt === 'number'
            ? ag.lastActivityAt
            : typeof ag.lastActivityAtMs === 'number'
              ? ag.lastActivityAtMs
              : 0;
        const lastViewedAtMs =
          typeof ag.lastViewedAt === 'number'
            ? ag.lastViewedAt
            : typeof ag.lastViewedAtMs === 'number'
              ? ag.lastViewedAtMs
              : 0;
        const hasUnread = Boolean(ag.hasUnread) || Number(ag.unreadCount ?? 0) > 0;
        const hasMsgMeta = 'lastMessageId' in ag || 'lastMessageAt' in ag;
        const lastMessageId = typeof ag.lastMessageId === 'string' && ag.lastMessageId ? ag.lastMessageId : null;
        const lastMessageAtMs =
          typeof ag.lastMessageAt === 'number' && Number.isFinite(ag.lastMessageAt) ? ag.lastMessageAt : null;
        const lastMessagePreviewSource =
          typeof ag.lastMessagePreviewSource === 'string' ? ag.lastMessagePreviewSource : null;
        const isHiddenFromSidebar = Boolean(ag.isHiddenFromSidebar);
        const notificationsEnabled = ag.notificationsEnabled !== false;
        const readAtLatestActivity = !hasUnread && lastViewedAtMs >= lastActivityAtMs && lastActivityAtMs > 0;

        const prev = this.agentSnapshots.get(id);
        this.agentSnapshots.set(id, {
          name,
          isRunning,
          awaitingInput,
          lastActivityAtMs,
          lastMessageId,
          lastMessageAtMs,
          isHiddenFromSidebar,
          notificationsEnabled,
        });

        // Do not flood desktop toasts for pre-existing pending bots on initial roster hydration.
        if (isInitialRosterSnapshot) {
          continue;
        }

        // Elevate needs-input transition immediately
        if (awaitingInput && (!prev || !prev.awaitingInput)) {
          const reason =
            typeof ag.awaitingUserResponse === 'string' && ag.awaitingUserResponse.trim()
              ? ag.awaitingUserResponse.trim()
              : `${name} needs your input`;
          const d = this.decide({
            kind: 'needs-input',
            agentId: id,
            messageId: `needs-input:${id}:${lastActivityAtMs || this.nowFn()}`,
            title: `${name} needs your input`,
            body: reason,
            isHiddenFromSidebar,
            notificationsEnabled,
          });
          if (d) decisions.push(d);
          continue;
        }

        // Detect run completion (`isRunning: true -> false`)
        if (prev && prev.isRunning && !isRunning) {
          const unchangedMessage =
            hasMsgMeta &&
            !hasUnread &&
            lastMessageId === prev.lastMessageId &&
            (lastMessageAtMs ?? 0) <= (prev.lastMessageAtMs ?? 0);
          const userOnlyTail = lastMessagePreviewSource === 'user' && !hasUnread;
          if (unchangedMessage || userOnlyTail) {
            continue;
          }
          const preview =
            typeof ag.lastMessagePreview === 'string' && ag.lastMessagePreview.trim()
              ? ag.lastMessagePreview.trim()
              : 'Task completed';
          const d = this.decide({
            kind: 'agent-done',
            agentId: id,
            messageId: `done:${id}:${lastActivityAtMs || this.nowFn()}`,
            title: name,
            body: preview,
            isHiddenFromSidebar,
            notificationsEnabled,
            readAtLatestActivity,
          });
          if (d) decisions.push(d);
        }
      }
      return decisions;
    }

    return [];
  }
}

export type SpawnLike = typeof spawn;

/**
 * Plays a selected notification WAV natively from the Electron main process
 * (`afplay` on macOS, PowerShell `Media.SoundPlayer` on Windows, `paplay`/`aplay` on Linux).
 * Returns `true` when playback was dispatched natively, or `false` so callers may fall back to WebAudio.
 */
export async function playSoundNative(
  soundsDir: string,
  soundName: SoundName,
  platform: DesktopPlatform = process.platform === 'darwin'
    ? 'darwin'
    : process.platform === 'win32'
      ? 'win32'
      : 'linux',
  spawnImpl: SpawnLike = spawn,
  customSoundPath?: string | null,
): Promise<boolean> {
  let audioPath: string;
  if (soundName === 'custom') {
    const cleanCustom = typeof customSoundPath === 'string' ? customSoundPath.trim() : '';
    if (!cleanCustom) {
      audioPath = resolveUnpackedSoundAssetPath(soundsDir, 'ping-1-open-blip');
    } else {
      const ext = path.extname(cleanCustom).slice(1).toLowerCase();
      // PowerShell Media.SoundPlayer only supports WAV; let Chromium renderer <audio> play mp3/m4a/ogg/flac.
      if (platform === 'win32' && ext !== 'wav') {
        return false;
      }
      if (platform === 'linux' && ext !== 'wav' && ext !== 'ogg') {
        return false;
      }
      audioPath = cleanCustom;
    }
  } else {
    audioPath = resolveUnpackedSoundAssetPath(soundsDir, soundName);
  }
  const asarMarker = `${path.sep}app.asar${path.sep}`;
  if (audioPath.includes(asarMarker) && !audioPath.includes(`${path.sep}app.asar.unpacked${path.sep}`)) {
    return false;
  }
  try {
    await fs.access(audioPath);
  } catch {
    return false;
  }

  const tryCommand = (cmd: string, args: string[]): Promise<boolean> =>
    new Promise((resolve) => {
      try {
        const child = spawnImpl(cmd, args, {
          stdio: 'ignore',
          windowsHide: true,
        });
        let settled = false;
        let quickExitTimer: ReturnType<typeof setTimeout> | null = null;
        const finish = (ok: boolean) => {
          if (settled) return;
          settled = true;
          if (quickExitTimer) clearTimeout(quickExitTimer);
          resolve(ok);
        };
        child.once('error', () => finish(false));
        child.once('exit', (code) => {
          if (!settled) {
            finish(code === 0);
          }
        });
        child.once('spawn', () => {
          try {
            child.unref();
          } catch {
            // ignore
          }
          // Wait briefly in case the OS player immediately exits non-zero (e.g. corrupt/locked file)
          quickExitTimer = setTimeout(() => finish(true), 25);
          quickExitTimer.unref?.();
        });
      } catch {
        resolve(false);
      }
    });

  if (platform === 'darwin') {
    return tryCommand('afplay', [audioPath]);
  }
  if (platform === 'win32') {
    const escaped = audioPath.replace(/'/g, "''");
    return tryCommand('powershell', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `(New-Object Media.SoundPlayer '${escaped}').PlaySync()`,
    ]);
  }
  const okPaplay = await tryCommand('paplay', [audioPath]);
  if (okPaplay) return true;
  return tryCommand('aplay', ['-q', audioPath]);
}

/* --------------------- Crisp 16x16 Windows Overlay Badge PNG --------------------- */

const CRC32_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    tbl[n] = c >>> 0;
  }
  return tbl;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

// Crisp 3x5 bitmap glyphs for digits 0..9 and '+'
const GLYPHS_3X5: Record<string, readonly string[]> = {
  '0': ['111', '101', '101', '101', '111'],
  '1': ['010', '110', '010', '010', '111'],
  '2': ['111', '001', '111', '100', '111'],
  '3': ['111', '001', '111', '001', '111'],
  '4': ['101', '101', '111', '001', '001'],
  '5': ['111', '100', '111', '001', '111'],
  '6': ['111', '100', '111', '101', '111'],
  '7': ['111', '001', '010', '010', '010'],
  '8': ['111', '101', '111', '101', '111'],
  '9': ['111', '101', '111', '001', '111'],
  '+': ['000', '010', '111', '010', '000'],
};

/**
 * Generates a crisp 16×16 RGBA PNG circular badge image for Windows `BrowserWindow.setOverlayIcon`.
 * Returns `null` when `count <= 0` so callers pass `null` to clear the overlay icon.
 */
export function renderWindowsBadgeOverlayPng(count: number): Buffer | null {
  const safeCount = Number.isFinite(count) ? Math.floor(count) : 0;
  if (safeCount <= 0) return null;

  const size = 16;
  const pixels = Buffer.alloc(size * size * 4);
  const cx = 7.5;
  const cy = 7.5;
  const outerR = 7.5;
  const innerR = 6.7;

  // Draw crisp anti-aliased red circular badge with subtle white outer edge
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const dist = Math.hypot(x - cx, y - cy);
      if (dist > outerR + 0.5) continue;
      const idx = (y * size + x) * 4;
      const alpha = dist <= outerR - 0.5 ? 255 : Math.max(0, Math.min(255, Math.round((outerR + 0.5 - dist) * 255)));
      if (dist > innerR) {
        // Subtle crisp white border
        pixels[idx] = 255;
        pixels[idx + 1] = 255;
        pixels[idx + 2] = 255;
        pixels[idx + 3] = Math.round(alpha * 0.85);
      } else {
        // RokBot alert red (#EF4444)
        pixels[idx] = 239;
        pixels[idx + 1] = 68;
        pixels[idx + 2] = 68;
        pixels[idx + 3] = alpha;
      }
    }
  }

  // Render centered crisp white digits ('1'..'99' or '99+')
  const label = safeCount > 99 ? '99+' : String(safeCount);
  const glyphW = 3;
  const glyphH = 5;
  const gap = 1;
  const totalW = label.length * glyphW + (label.length - 1) * gap;
  const startX = Math.floor((size - totalW) / 2);
  const startY = Math.floor((size - glyphH) / 2);

  for (let gi = 0; gi < label.length; gi += 1) {
    const ch = label[gi]!;
    const rows = GLYPHS_3X5[ch];
    if (!rows) continue;
    const gx = startX + gi * (glyphW + gap);
    for (let ry = 0; ry < glyphH; ry += 1) {
      const row = rows[ry]!;
      for (let rx = 0; rx < glyphW; rx += 1) {
        if (row[rx] !== '1') continue;
        const px = gx + rx;
        const py = startY + ry;
        if (px < 0 || px >= size || py < 0 || py >= size) continue;
        const idx = (py * size + px) * 4;
        pixels[idx] = 255;
        pixels[idx + 1] = 255;
        pixels[idx + 2] = 255;
        pixels[idx + 3] = 255;
      }
    }
  }

  // Encode PNG scanlines (filter byte 0 per row)
  const stride = size * 4;
  const rawScanlines = Buffer.alloc(size * (stride + 1));
  for (let y = 0; y < size; y += 1) {
    const dst = y * (stride + 1);
    rawScanlines[dst] = 0;
    pixels.copy(rawScanlines, dst + 1, y * stride, (y + 1) * stride);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // deflate
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // no interlace

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const idat = zlib.deflateSync(rawScanlines);
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
