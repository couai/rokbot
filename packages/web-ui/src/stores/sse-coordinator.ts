import { formatNotificationBannerBody, resolveLocalizedReleaseNotes, sanitizeReleaseNotesByLocale } from '@rokbot/protocol';
import { openPluginDeepLink, parsePluginDeepLink } from '@/lib/plugin-deeplink';
import { playNotificationSound } from '@/lib/sounds';
import { api } from '@/transport';
import { getDesktopBridge, type Unsub } from '@/transport/desktop-bridge';
import { syncRosterFromTranscriptEntry, useChatStore } from './chat-store';
import { useOutboxStore } from './outbox-store';
import { classifyAgentGroup, isAgentActivelyViewed, useRosterStore } from './roster-store';
import { sanitizeDiskPressure, useSessionStore } from './session-store';
import { useUiStore } from './ui-store';

export const INITIAL_CONNECT_GRACE_MS = 2_500;

let activeUnsub: Unsub | null = null;
let resumeUnsub: Unsub | null = null;
let focusCleanup: (() => void) | null = null;
let storeUnsubRoster: (() => void) | null = null;
let storeUnsubSession: (() => void) | null = null;
let initialConnectGraceTimer: ReturnType<typeof setTimeout> | null = null;
let lastMarkReadSentAt = 0;
let activeIncomingCallWebNotif: { callId: string; notif: Notification } | null = null;

function clearInitialConnectGraceTimer(): void {
  if (initialConnectGraceTimer) {
    clearTimeout(initialConnectGraceTimer);
    initialConnectGraceTimer = null;
  }
}

function closeIncomingCallWebNotif(callId?: string): void {
  if (!activeIncomingCallWebNotif) return;
  if (callId && activeIncomingCallWebNotif.callId !== callId) return;
  try {
    activeIncomingCallWebNotif.notif.close();
  } catch {
    // ignore
  }
  activeIncomingCallWebNotif = null;
}

function markViewedAgentReadDebounced(agentId: string): void {
  const now = Date.now();
  if (now - lastMarkReadSentAt < 600) return;
  lastMarkReadSentAt = now;
  void api.markAgentRead?.(agentId)?.catch?.(() => undefined);
}

export function resolveNotificationAgentId(n: { agentId?: string; deepLink?: string; title?: string }): string | null {
  if (n.agentId) return n.agentId;
  const m = n.deepLink ? /agent\/([^/?#]+)/.exec(n.deepLink) : null;
  if (m) return decodeURIComponent(m[1]!);
  if (typeof n.title === 'string' && n.title.trim()) {
    const normTitle = n.title.trim().toLowerCase();
    const agents = useRosterStore.getState().agents;
    for (const a of agents) {
      const an = (a.name || '').trim().toLowerCase();
      if (
        an &&
        (normTitle === an ||
          normTitle.startsWith(`${an} `) ||
          normTitle.startsWith(`${an}·`) ||
          normTitle.startsWith(`${an}:`) ||
          normTitle.startsWith(`${an}-`))
      ) {
        return a.id;
      }
    }
  }
  return null;
}

export function computeUnreadBadgeCount(): number {
  const agents = useRosterStore.getState().agents;
  return agents.filter((a) => {
    if (a.isHiddenFromSidebar) return false;
    const g = classifyAgentGroup(a);
    return g === 'pending' || g === 'unread';
  }).length;
}

let lastBadgeCount: number | null = null;
let lastDocTitle: string | null = null;
const ROSTER_STREAM_SYNC_THROTTLE_MS = 400;
const RECONNECT_RECOVERY_COOLDOWN_MS = 1_500;
const pendingRosterSyncs = new Map<
  string,
  { entry: Parameters<typeof syncRosterFromTranscriptEntry>[1]; isViewed: boolean }
>();
const rosterSyncTimers = new Map<string, ReturnType<typeof setTimeout>>();

function clearPendingRosterSync(agentId: string): void {
  const timer = rosterSyncTimers.get(agentId);
  if (timer) {
    clearTimeout(timer);
    rosterSyncTimers.delete(agentId);
  }
  pendingRosterSyncs.delete(agentId);
}

function flushRosterSync(agentId: string): void {
  const timer = rosterSyncTimers.get(agentId);
  if (timer) {
    clearTimeout(timer);
    rosterSyncTimers.delete(agentId);
  }
  const pending = pendingRosterSyncs.get(agentId);
  if (pending) {
    pendingRosterSyncs.delete(agentId);
    syncRosterFromTranscriptEntry(agentId, pending.entry, {
      isViewed: pending.isViewed,
      eventType: 'updated',
    });
  }
}

export function getPendingRosterSyncCountForTests(): number {
  return rosterSyncTimers.size + pendingRosterSyncs.size;
}

function clearPendingRosterSyncs(): void {
  for (const timer of rosterSyncTimers.values()) {
    clearTimeout(timer);
  }
  rosterSyncTimers.clear();
  pendingRosterSyncs.clear();
}

export function resetUnreadBadgeMemoForTests(): void {
  lastBadgeCount = null;
  lastDocTitle = null;
}

export function syncUnreadBadge(explicitCount?: number): void {
  const count = Math.max(0, explicitCount ?? computeUnreadBadgeCount());
  const nextTitle = count > 0 ? `(${count > 99 ? '99+' : count}) RokBot` : 'RokBot';
  if (typeof document !== 'undefined' && lastDocTitle !== nextTitle) {
    lastDocTitle = nextTitle;
    document.title = nextTitle;
  }
  if (lastBadgeCount === count) return;
  lastBadgeCount = count;
  const bridge = getDesktopBridge();
  if (bridge?.notify?.setBadge) {
    void Promise.resolve(bridge.notify.setBadge(count)).catch(() => undefined);
  }
}

export function isRealtimeSyncActive(): boolean {
  return activeUnsub !== null;
}

export function startRealtimeSync(opts?: { isReconnect?: boolean }): Unsub {
  stopRealtimeSync();

  let hasOpenedOnce = Boolean(opts?.isReconnect);
  let wasClosed = Boolean(opts?.isReconnect);
  let disposed = false;
  let lastReconnectRecoveryAt: number | null = null;
  let lastResumeRefreshAt: number | null = null;
  const streamStartedAtMs = Date.now();

  const runReconnectRecovery = () => {
    const now = Date.now();
    if (
      lastReconnectRecoveryAt !== null &&
      now - lastReconnectRecoveryAt < RECONNECT_RECOVERY_COOLDOWN_MS
    ) {
      return;
    }
    lastReconnectRecoveryAt = now;
    lastResumeRefreshAt = now;
    void useRosterStore.getState().loadAgents();
    void useSessionStore.getState().loadModelSummary();
    void useSessionStore.getState().loadActivityInbox().catch(() => undefined);
    const selected = useRosterStore.getState().selectedAgentId;
    if (selected) {
      void useChatStore.getState().refreshTail(selected);
    }
    void useOutboxStore.getState().retryAllOnReconnect();
  };

  const unsub = api.transport.subscribeEvents({
    onConnection: (status) => {
      if (status.stream !== 'events') return;
      const isRetry = typeof status.retryInMs === 'number' && status.retryInMs >= 0;
      if (status.state === 'open') {
        clearInitialConnectGraceTimer();
        hasOpenedOnce = true;
        useSessionStore.getState().setConnectionState('open');
      } else if (status.state === 'connecting') {
        if (!hasOpenedOnce && !isRetry) {
          useSessionStore.getState().setConnectionState('connecting', { isInitialConnecting: true });
          if (!initialConnectGraceTimer) {
            initialConnectGraceTimer = setTimeout(() => {
              initialConnectGraceTimer = null;
              if (disposed || hasOpenedOnce) return;
              if (useSessionStore.getState().connectionState === 'connecting') {
                useSessionStore.getState().setConnectionState('connecting', { isInitialConnecting: false });
              }
            }, INITIAL_CONNECT_GRACE_MS);
          }
        } else {
          clearInitialConnectGraceTimer();
          useSessionStore.getState().setConnectionState('connecting', { isInitialConnecting: false });
        }
      } else {
        clearInitialConnectGraceTimer();
        useSessionStore.getState().setConnectionState(status.state);
      }
      if (status.state === 'open') {
        // A live authenticated stream proves the session is real: a later 401 is a true expiry.
        useSessionStore.getState().markSessionActive();
        void api
          .getActiveIncomingCall()
          .then((res) => {
            const call = res?.call as Record<string, unknown> | null | undefined;
            if (!call || typeof call.callId !== 'string' || typeof call.agentId !== 'string') return;
            if (call.status !== 'ringing') return;
            const ui = useUiStore.getState();
            if (ui.voiceCallPhase !== 'idle') return;
            useSessionStore.getState().setIncomingCall({
              callId: call.callId,
              agentId: call.agentId,
              agentName: typeof call.agentName === 'string' ? call.agentName : undefined,
              agentTitle: typeof call.agentTitle === 'string' ? call.agentTitle : undefined,
              avatarColor: typeof call.avatarColor === 'string' ? call.avatarColor : undefined,
              avatarShape: typeof call.avatarShape === 'string' ? call.avatarShape : undefined,
              avatarStyle: typeof call.avatarStyle === 'string' ? call.avatarStyle : undefined,
              avatarUrl: typeof call.avatarUrl === 'string' ? call.avatarUrl : null,
              reason: typeof call.reason === 'string' ? call.reason : undefined,
              openingLine: typeof call.openingLine === 'string' ? call.openingLine : undefined,
              urgent: call.urgent === true,
              createdAtMs: typeof call.createdAtMs === 'number' ? call.createdAtMs : Date.now(),
              expiresAtMs: typeof call.expiresAtMs === 'number' ? call.expiresAtMs : Date.now() + 45_000,
            });
          })
          .catch(() => undefined);
      }
      if (status.state === 'open' && wasClosed) {
        wasClosed = false;
        runReconnectRecovery();
      } else if (status.state === 'closed' || isRetry || (status.state === 'connecting' && hasOpenedOnce)) {
        wasClosed = true;
      }
    },

    onAuthError: () => {
      const session = useSessionStore.getState();
      // Only announce expiry when an authenticated session actually existed. A stale/absent
      // credential on first boot must quietly land on the login screen without a flash toast.
      if (session.hadSession && session.authenticated) {
        useUiStore.getState().pushToast('认证已过期，请重新登录 / Session expired', 'warning');
      }
      useSessionStore.setState({ hadSession: false });
      void session.logout(false);
    },

    onNotification: (notif) => {
      if (notif.type === 'incoming-call') {
        return;
      }
      const session = useSessionStore.getState();
      const notificationsEnabled = session.hostSettings.notifications?.isEnabled !== false;
      const playSound =
        session.playNotificationSound && session.hostSettings.playNotificationSound !== false;
      const notifAgentId = resolveNotificationAgentId(notif);
      const selectedAgentId = useRosterStore.getState().selectedAgentId;
      const isDocFocused =
        typeof document !== 'undefined' &&
        !document.hidden &&
        (typeof document.hasFocus !== 'function' || document.hasFocus());
      const isViewingTarget =
        notif.type !== 'test' &&
        Boolean(notifAgentId) &&
        selectedAgentId === notifAgentId &&
        isDocFocused;

      if (isViewingTarget || !notificationsEnabled) {
        if (isViewingTarget) {
          void api.transport
            .request({
              method: 'POST',
              path: `/notifications/${encodeURIComponent(notif.id)}/read`,
              body: {},
            })
            .catch(() => undefined);
        }
        return;
      }

      let notifForStore = notif;
      if (notif.type === 'update') {
        const extra = notif as unknown as {
          targetPlatform?: string;
          versionName?: string;
          versionCode?: number;
          downloadUrl?: string;
          releaseNotes?: string;
          releaseNotesZh?: string;
          releaseNotesEn?: string;
          releaseNotesByLocale?: Record<string, string>;
        };
        const notesByLocale = sanitizeReleaseNotesByLocale(extra.releaseNotesByLocale);
        const uiLang = useSessionStore.getState().lang;
        const localizedNotes = resolveLocalizedReleaseNotes(
          {
            releaseNotes: extra.releaseNotes,
            releaseNotesZh: extra.releaseNotesZh,
            releaseNotesEn: extra.releaseNotesEn,
            releaseNotesByLocale: notesByLocale,
          },
          uiLang,
        );
        if (localizedNotes && (extra.releaseNotesZh || extra.releaseNotesEn || notesByLocale)) {
          notifForStore = { ...notif, body: localizedNotes.slice(0, 160) };
        }
        const b = getDesktopBridge();
        const myPlatform =
          b?.platform === 'win32'
            ? 'win'
            : b?.platform === 'linux'
              ? 'linux'
              : b
                ? 'mac'
                : 'web';
        const target = (extra.targetPlatform || 'all').trim().toLowerCase();
        const platformMatches =
          target === 'all' ||
          target === myPlatform ||
          (myPlatform === 'win' && target === 'windows') ||
          (myPlatform === 'mac' && target === 'macos');
        // Ignore legacy Host upstream v1.x.x notices on RokBot 0.x desktop tracks
        const isLegacyUpstream =
          typeof extra.versionName === 'string' && /^v?1\./i.test(extra.versionName.trim());
        if (extra.versionName && platformMatches && !isLegacyUpstream) {
          useUiStore.getState().setAppUpdateNotice({
            platform: target,
            versionName: extra.versionName,
            versionCode: extra.versionCode,
            downloadUrl: extra.downloadUrl,
            releaseNotes: extra.releaseNotes || notif.body,
            ...(typeof extra.releaseNotesZh === 'string' && extra.releaseNotesZh.trim()
              ? { releaseNotesZh: extra.releaseNotesZh.trim() }
              : {}),
            ...(typeof extra.releaseNotesEn === 'string' && extra.releaseNotesEn.trim()
              ? { releaseNotesEn: extra.releaseNotesEn.trim() }
              : {}),
            ...(notesByLocale ? { releaseNotesByLocale: notesByLocale } : {}),
            source: 'push',
          });
        }
        useUiStore.getState().bumpUpdatesRevision();
        if (b?.updater?.check) {
          void b.updater.check().catch(() => undefined);
        }
      }

      session.pushNotification(notifForStore);
      syncUnreadBadge();

      const bridge = getDesktopBridge();
      const rawNotifTs = (notif as { createdAtMs?: number; timestampMs?: number; createdAt?: number | string }).createdAtMs
        ?? (notif as { timestampMs?: number }).timestampMs
        ?? (notif as { createdAt?: number | string }).createdAt;
      const notifTs =
        typeof rawNotifTs === 'number' && Number.isFinite(rawNotifTs)
          ? (rawNotifTs < 1e12 ? rawNotifTs * 1000 : rawNotifTs)
          : typeof rawNotifTs === 'string'
            ? (Number.isFinite(Date.parse(rawNotifTs)) ? Date.parse(rawNotifTs) : null)
            : null;
      const isStaleHistorical = notifTs !== null && notifTs < streamStartedAtMs - 15_000;
      if (bridge?.notify?.show || isStaleHistorical) {
        // Main-process NotificationDecider handles live notifications natively in Electron;
        // also suppress browser banners/sounds for historical notifications replayed on connect.
      } else {
        if (playSound) {
          void playNotificationSound(session.soundId);
        }
        if (
          (!isDocFocused || notif.type === 'test') &&
          typeof Notification !== 'undefined' &&
          Notification.permission === 'granted'
        ) {
          try {
            const webNotif = new Notification(notif.title || 'RokBot', {
              body: formatNotificationBannerBody(notif.body),
              tag: notif.id,
            });
            webNotif.onclick = () => {
              if (typeof window !== 'undefined') window.focus();
              const pluginLink =
                parsePluginDeepLink(notif.deepLink) ||
                (notif.agentId?.toLowerCase() === 'agy-remote'
                  ? { pluginId: 'agy-remote', tabId: 'agy-remote', query: {} }
                  : null);
              if (pluginLink) {
                openPluginDeepLink(pluginLink);
              } else if (notifAgentId) {
                useRosterStore.getState().selectAgent(notifAgentId);
              }
              webNotif.close();
            };
          } catch {
            // ignore Notification constructor errors in restricted browsers
          }
        }
      }
    },

    onEvent: (env) => {
      if (useSessionStore.getState().connectionState !== 'open') {
        hasOpenedOnce = true;
        clearInitialConnectGraceTimer();
        useSessionStore.getState().setConnectionState('open');
        useSessionStore.getState().markSessionActive();
      }
      switch (env.channel) {
        case 'agents': {
          const incoming = env.payload.agents;
          useRosterStore.getState().replaceAgents(incoming);
          const selectedId = useRosterStore.getState().selectedAgentId;
          if (selectedId && isAgentActivelyViewed(selectedId)) {
            const rawMatch = incoming.find((a) => a.id === selectedId);
            if (
              rawMatch &&
              (rawMatch.hasUnread ||
                (rawMatch.unreadCount ?? 0) > 0 ||
                (rawMatch.lastMessageAt ?? 0) > (rawMatch.lastViewedAt ?? 0))
            ) {
              markViewedAgentReadDebounced(selectedId);
            }
          }
          syncUnreadBadge();
          break;
        }
        case 'agent-upserted': {
          const incomingAgent = env.payload.agent;
          if (
            isAgentActivelyViewed(incomingAgent.id) &&
            (incomingAgent.hasUnread ||
              (incomingAgent.unreadCount ?? 0) > 0 ||
              (incomingAgent.lastMessageAt ?? 0) > (incomingAgent.lastViewedAt ?? 0))
          ) {
            useRosterStore.getState().upsertAgent({
              ...incomingAgent,
              hasUnread: false,
              unreadCount: 0,
              lastViewedAt: Math.max(Date.now(), incomingAgent.lastViewedAt ?? 0, incomingAgent.lastMessageAt ?? 0),
            });
            markViewedAgentReadDebounced(incomingAgent.id);
          } else {
            useRosterStore.getState().upsertAgent(incomingAgent);
          }
          syncUnreadBadge();
          break;
        }
        case 'agent-deleted': {
          clearPendingRosterSync(env.payload.id);
          useRosterStore.getState().removeAgent(env.payload.id);
          syncUnreadBadge();
          break;
        }
        case 'memory-updated': {
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('rokbot:memory-updated', { detail: env.payload }));
          }
          break;
        }
        case 'transcript': {
          const p = env.payload;
          if (p.type === 'appended' || p.type === 'updated') {
            useChatStore.getState().queueStreamingEntry(p.agentId, p.type, p.entry);
            const viewed = isAgentActivelyViewed(p.agentId);
            const isImmediateKind =
              p.type === 'appended' ||
              p.entry.kind === 'turn-started' ||
              p.entry.kind === 'turn-ended';
            if (isImmediateKind) {
              clearPendingRosterSync(p.agentId);
              syncRosterFromTranscriptEntry(p.agentId, p.entry, {
                isViewed: viewed,
                eventType: p.type,
              });
            } else {
              pendingRosterSyncs.set(p.agentId, { entry: p.entry, isViewed: viewed });
              if (!rosterSyncTimers.has(p.agentId)) {
                rosterSyncTimers.set(
                  p.agentId,
                  setTimeout(() => flushRosterSync(p.agentId), ROSTER_STREAM_SYNC_THROTTLE_MS),
                );
              }
            }
            if (p.type === 'appended' && viewed) {
              markViewedAgentReadDebounced(p.agentId);
              syncUnreadBadge();
            } else if (p.type === 'appended') {
              syncUnreadBadge();
            }
          } else if (p.type === 'snapshot') {
            useChatStore.getState().applyTranscriptSnapshot(p.activeAgentId, p.entries, p.nextBeforeSeq);
          } else if (p.type === 'removed') {
            useChatStore.getState().applyTranscriptRemoved(p.agentId, p.entryIds);
          }
          break;
        }
        case 'reasoning': {
          useChatStore
            .getState()
            .queueReasoningDelta(env.payload.agentId, env.payload.entryId, env.payload.delta);
          const cur = useRosterStore.getState().agents.find((a) => a.id === env.payload.agentId);
          if (cur && !cur.isRunning) {
            useRosterStore.getState().upsertAgent({ ...cur, isRunning: true });
          }
          break;
        }
        case 'agent-run': {
          const status = String(env.payload.status ?? '').toLowerCase();
          const cur = useRosterStore.getState().agents.find((a) => a.id === env.payload.agentId);
          if (cur) {
            if (['running', 'started', 'in_progress', 'working', 'thinking'].includes(status)) {
              if (!cur.isRunning) {
                useRosterStore.getState().upsertAgent({ ...cur, isRunning: true });
              }
            } else if (['completed', 'done', 'finished', 'failed', 'error', 'cancelled', 'aborted', 'idle'].includes(status)) {
              if (cur.isRunning || cur.isComposingMessage) {
                useRosterStore.getState().upsertAgent({ ...cur, isRunning: false, isComposingMessage: false });
              }
            }
          }
          break;
        }
        case 'agent-state': {
          const status = String(env.payload.status ?? '').toLowerCase();
          const cur = useRosterStore.getState().agents.find((a) => a.id === env.payload.agentId);
          if (cur) {
            if (['running', 'working', 'thinking', 'composing'].includes(status)) {
              const composing = status === 'composing';
              if (!cur.isRunning || cur.isComposingMessage !== composing) {
                useRosterStore.getState().upsertAgent({ ...cur, isRunning: true, isComposingMessage: composing });
              }
            } else if (['idle', 'done', 'completed', 'error'].includes(status)) {
              if (cur.isRunning || cur.isComposingMessage) {
                useRosterStore.getState().upsertAgent({ ...cur, isRunning: false, isComposingMessage: false });
              }
            }
          }
          break;
        }
        case 'host-settings': {
          if ('fields' in env.payload) {
            const fields = Array.isArray(env.payload.fields) ? env.payload.fields : [];
            if (fields.includes('updates')) {
              useUiStore.getState().bumpUpdatesRevision();
            }
            const expectedAccountId = useSessionStore.getState().activeAccount?.id ?? null;
            const expectedSessionGen = useSessionStore.getState().sessionGeneration ?? 0;
            void api
              .getHostSettings()
              .then((s) => {
                const cur = useSessionStore.getState();
                if (
                  (cur.activeAccount?.id ?? null) !== expectedAccountId ||
                  (cur.sessionGeneration ?? 0) !== expectedSessionGen
                ) {
                  return;
                }
                cur.setHostSettingsLocal(s);
              })
              .catch(() => undefined);
          } else {
            useSessionStore.getState().setHostSettingsLocal(env.payload);
          }
          break;
        }
        case 'model-config': {
          void useSessionStore.getState().loadModelSummary();
          break;
        }
        case 'box-disk-pressure': {
          useSessionStore.getState().setBoxDiskPressure(sanitizeDiskPressure(env.payload));
          break;
        }
        case 'tray': {
          const expectedAccountId = useSessionStore.getState().activeAccount?.id ?? null;
          const expectedSessionGen = useSessionStore.getState().sessionGeneration ?? 0;
          void api
            .getTrays()
            .then((trays) => {
              const cur = useSessionStore.getState();
              if (
                (cur.activeAccount?.id ?? null) !== expectedAccountId ||
                (cur.sessionGeneration ?? 0) !== expectedSessionGen
              ) {
                return;
              }
              useSessionStore.setState({ trays: Array.isArray(trays) ? trays : [] });
            })
            .catch(() => undefined);
          break;
        }
        case 'forever-box': {
          const agentId = env.payload?.agentId;
          if (typeof agentId === 'string' && agentId) {
            useUiStore.getState().bumpForeverBoxRevision(agentId);
          }
          break;
        }
        case 'skills-review': {
          useUiStore.getState().bumpSkillsReviewRevision();
          break;
        }
        case 'voice-transfer': {
          const toAgentId = env.payload?.toAgentId;
          const greeting = env.payload?.handoffGreeting;
          const ui = useUiStore.getState();
          if (typeof toAgentId === 'string' && toAgentId && ui.voiceCallAgentId) {
            ui.setVoiceCallAgentId(toAgentId);
            ui.setVoiceCallMeta({ voiceCallPhase: 'live' });
            ui.pushToast(
              typeof greeting === 'string' && greeting
                ? greeting
                : `已转接通话 / Call transferred`,
              'info',
            );
          }
          break;
        }
        case 'activity-inbox': {
          void useSessionStore
            .getState()
            .loadActivityInbox()
            .then(() => syncUnreadBadge())
            .catch(() => undefined);
          break;
        }
        case 'voice-call-nudge': {
          const p = (env.payload ?? {}) as {
            agentId?: unknown;
            callId?: unknown;
            reason?: unknown;
            label?: unknown;
          };
          const agentId = typeof p.agentId === 'string' && p.agentId ? p.agentId : null;
          if (!agentId) break;
          const callId = typeof p.callId === 'string' && p.callId ? p.callId : undefined;
          const reason = typeof p.reason === 'string' && p.reason ? p.reason : undefined;
          const label = typeof p.label === 'string' && p.label ? p.label : undefined;
          const ui = useUiStore.getState();
          const alreadyInCallWithBot = ui.voiceCallAgentId === agentId && ui.voiceCallPhase !== 'idle';
          const matchesActiveCallId = Boolean(callId && ui.voiceCallFeedback?.callId === callId);
          if (alreadyInCallWithBot || matchesActiveCallId) {
            break;
          }
          useSessionStore.getState().setVoiceCallNudge({
            agentId,
            ...(callId ? { callId } : {}),
            ...(reason ? { reason } : {}),
            ...(label ? { label } : {}),
          });
          break;
        }
        case 'incoming-call': {
          const p = (env.payload ?? {}) as Record<string, unknown>;
          const action = typeof p.action === 'string' ? p.action : '';
          const callId = typeof p.callId === 'string' ? p.callId : '';
          const agentId = typeof p.agentId === 'string' ? p.agentId : '';
          if (!callId) break;
          if (action === 'ringing' && agentId) {
            const ui = useUiStore.getState();
            if (ui.voiceCallPhase !== 'idle') break;
            const agentName = typeof p.agentName === 'string' && p.agentName.trim() ? p.agentName.trim() : 'RokBot';
            const reason = typeof p.reason === 'string' && p.reason.trim() ? p.reason.trim() : undefined;
            useSessionStore.getState().setIncomingCall({
              callId,
              agentId,
              agentName: typeof p.agentName === 'string' ? p.agentName : undefined,
              agentTitle: typeof p.agentTitle === 'string' ? p.agentTitle : undefined,
              avatarColor: typeof p.avatarColor === 'string' ? p.avatarColor : undefined,
              avatarShape: typeof p.avatarShape === 'string' ? p.avatarShape : undefined,
              avatarStyle: typeof p.avatarStyle === 'string' ? p.avatarStyle : undefined,
              avatarUrl: typeof p.avatarUrl === 'string' ? p.avatarUrl : null,
              reason,
              openingLine: typeof p.openingLine === 'string' ? p.openingLine : undefined,
              urgent: p.urgent === true,
              createdAtMs: typeof p.createdAtMs === 'number' ? p.createdAtMs : Date.now(),
              expiresAtMs: typeof p.expiresAtMs === 'number' ? p.expiresAtMs : Date.now() + 45_000,
            });
            const isElectron = Boolean(getDesktopBridge()?.notify?.show);
            const isHiddenOrUnfocused =
              typeof document !== 'undefined' &&
              (document.hidden || (typeof document.hasFocus === 'function' && !document.hasFocus()));
            if (
              !isElectron &&
              isHiddenOrUnfocused &&
              typeof Notification !== 'undefined' &&
              Notification.permission === 'granted'
            ) {
              closeIncomingCallWebNotif();
              try {
                const webNotif = new Notification(agentName, {
                  body: formatNotificationBannerBody(reason, '正在向你发起语音来电') || '正在向你发起语音来电',
                  tag: `incoming-call-${callId}`,
                  requireInteraction: true,
                });
                webNotif.onclick = () => {
                  if (typeof window !== 'undefined') window.focus();
                  webNotif.close();
                };
                activeIncomingCallWebNotif = { callId, notif: webNotif };
              } catch {
                // ignore Notification constructor errors in restricted browsers
              }
            }
          } else if (
            action === 'accepted' ||
            action === 'declined' ||
            action === 'missed' ||
            action === 'cancelled'
          ) {
            closeIncomingCallWebNotif(callId);
            useSessionStore.getState().clearIncomingCall(callId);
          }
          break;
        }
        default: {
          const rawChannel = (env as { channel?: string }).channel;
          if (rawChannel === 'task-progress') {
            const p = ((env as { payload?: unknown }).payload ?? {}) as {
              agentId?: unknown;
              snapshot?: { activeProgress?: unknown } | unknown;
              activeProgress?: unknown;
            };
            const agentId = typeof p.agentId === 'string' ? p.agentId : '';
            const snap = p.snapshot && typeof p.snapshot === 'object' ? (p.snapshot as Record<string, unknown>) : null;
            const nextProgress = snap && 'activeProgress' in snap ? snap.activeProgress : p.activeProgress;
            if (agentId && (nextProgress !== undefined)) {
              const normalizedProgress = (nextProgress ?? null) as ReturnType<typeof useRosterStore.getState>['agents'][number]['activeProgress'];
              const curAgent = useRosterStore.getState().agents.find((a) => a.id === agentId);
              if (curAgent) {
                const prevProgress = curAgent.activeProgress ?? null;
                let progressEqual = Object.is(prevProgress, normalizedProgress);
                if (
                  !progressEqual &&
                  prevProgress !== null &&
                  normalizedProgress !== null &&
                  typeof prevProgress === 'object' &&
                  typeof normalizedProgress === 'object'
                ) {
                  try {
                    progressEqual = JSON.stringify(prevProgress) === JSON.stringify(normalizedProgress);
                  } catch {
                    progressEqual = false;
                  }
                }
                if (!progressEqual) {
                  useRosterStore.setState((s) => ({
                    agents: s.agents.map((a) =>
                      a.id === agentId ? { ...a, activeProgress: normalizedProgress } : a,
                    ),
                  }));
                }
              }
            }
            useUiStore.getState().bumpTaskProgressRevision();
          } else if (rawChannel === 'notifications-read') {
            useSessionStore.getState().clearUnreadNotifications();
            syncUnreadBadge();
          } else if (rawChannel === 'app-update') {
            const p = ((env as { payload?: unknown }).payload ?? {}) as {
              platform?: unknown;
              versionName?: unknown;
              versionCode?: unknown;
              downloadUrl?: unknown;
              releaseNotes?: unknown;
              releaseNotesZh?: unknown;
              releaseNotesEn?: unknown;
              releaseNotesByLocale?: unknown;
              deltaCount?: unknown;
            };
            const notesByLocale = sanitizeReleaseNotesByLocale(p.releaseNotesByLocale);
            const versionName = typeof p.versionName === 'string' ? p.versionName.trim() : '';
            const platform = typeof p.platform === 'string' ? p.platform.trim().toLowerCase() : 'all';
            const b = getDesktopBridge();
            const myPlatform =
              b?.platform === 'win32'
                ? 'win'
                : b?.platform === 'linux'
                  ? 'linux'
                  : b
                    ? 'mac'
                    : 'web';
            const platformMatches =
              platform === 'all' ||
              platform === myPlatform ||
              (myPlatform === 'win' && platform === 'windows') ||
              (myPlatform === 'mac' && platform === 'macos');
            const isLegacyUpstream = /^v?1\./i.test(versionName);
            if (versionName && platformMatches && !isLegacyUpstream) {
              useUiStore.getState().setAppUpdateNotice({
                platform,
                versionName,
                ...(typeof p.versionCode === 'number' ? { versionCode: p.versionCode } : {}),
                ...(typeof p.downloadUrl === 'string' ? { downloadUrl: p.downloadUrl } : {}),
                ...(typeof p.releaseNotes === 'string' ? { releaseNotes: p.releaseNotes } : {}),
                ...(typeof p.releaseNotesZh === 'string' && p.releaseNotesZh.trim()
                  ? { releaseNotesZh: p.releaseNotesZh.trim() }
                  : {}),
                ...(typeof p.releaseNotesEn === 'string' && p.releaseNotesEn.trim()
                  ? { releaseNotesEn: p.releaseNotesEn.trim() }
                  : {}),
                ...(notesByLocale ? { releaseNotesByLocale: notesByLocale } : {}),
                ...(typeof p.deltaCount === 'number' ? { deltaCount: p.deltaCount } : {}),
                source: 'push',
              });
            }
            useUiStore.getState().bumpUpdatesRevision();
            if (b?.updater?.check) {
              void b.updater.check().catch(() => undefined);
            }
          } else if (
            rawChannel === 'desktop-update-status' ||
            rawChannel === 'host-updating' ||
            rawChannel === 'web-updated'
          ) {
            useUiStore.getState().bumpUpdatesRevision();
          }
          break;
        }
      }
    },
  });

  storeUnsubRoster = useRosterStore.subscribe((state, prev) => {
    if (state.agents !== prev.agents) {
      syncUnreadBadge();
    }
  });
  storeUnsubSession = useSessionStore.subscribe((state, prev) => {
    if (
      state.unreadNotificationCount !== prev.unreadNotificationCount ||
      state.activityInboxUnreadCount !== prev.activityInboxUnreadCount
    ) {
      syncUnreadBadge();
    }
  });
  syncUnreadBadge();

  const bridge = getDesktopBridge();
  if (bridge?.power?.onResume) {
    resumeUnsub = bridge.power.onResume(() => {
      runReconnectRecovery();
    });
  }

  let wasHiddenOrBlurred = false;
  let hiddenOrBlurredAtMs = 0;
  const triggerResumeTailRefresh = (selectedId: string | null, awayMs: number) => {
    const now = Date.now();
    if (
      lastResumeRefreshAt !== null &&
      now - lastResumeRefreshAt < RECONNECT_RECOVERY_COOLDOWN_MS
    ) {
      return;
    }
    lastResumeRefreshAt = now;
    if (selectedId) {
      void useChatStore.getState().refreshTail(selectedId);
    }
    if (awayMs >= 5_000 || useSessionStore.getState().connectionState !== 'open') {
      lastReconnectRecoveryAt = now;
      void useRosterStore.getState().loadAgents();
      void useSessionStore.getState().loadModelSummary();
      void useSessionStore.getState().loadActivityInbox().catch(() => undefined);
      void useOutboxStore.getState().retryAllOnReconnect();
    }
  };
  const clearViewedOnActivate = (ev?: Event) => {
    if (ev?.type === 'visibilitychange' && document.visibilityState !== 'visible') {
      if (!wasHiddenOrBlurred) {
        hiddenOrBlurredAtMs = Date.now();
      }
      wasHiddenOrBlurred = true;
      return;
    }
    const returningFromHidden = wasHiddenOrBlurred || ev?.type === 'focus';
    const awayMs = hiddenOrBlurredAtMs > 0 ? Date.now() - hiddenOrBlurredAtMs : 0;
    if (document.visibilityState === 'visible') {
      wasHiddenOrBlurred = false;
      hiddenOrBlurredAtMs = 0;
    }
    const selectedId = useRosterStore.getState().selectedAgentId;
    if (returningFromHidden) {
      triggerResumeTailRefresh(selectedId && isAgentActivelyViewed(selectedId) ? selectedId : null, awayMs);
    }
    if (!selectedId || !isAgentActivelyViewed(selectedId)) return;
    const cur = useRosterStore.getState().agents.find((a) => a.id === selectedId);
    if (cur) {
      useRosterStore.getState().upsertAgent({
        ...cur,
        hasUnread: false,
        unreadCount: 0,
        lastViewedAt: Math.max(Date.now(), cur.lastViewedAt ?? 0, cur.lastMessageAt ?? 0),
      });
      useSessionStore.getState().clearAgentNotifications(selectedId, cur.name);
      if (
        cur.hasUnread ||
        (cur.unreadCount ?? 0) > 0 ||
        (cur.lastMessageAt ?? 0) > (cur.lastViewedAt ?? 0)
      ) {
        markViewedAgentReadDebounced(selectedId);
      }
    } else {
      useSessionStore.getState().clearAgentNotifications(selectedId);
    }
    syncUnreadBadge();
  };
  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    window.addEventListener('focus', clearViewedOnActivate);
    document.addEventListener('visibilitychange', clearViewedOnActivate);
    focusCleanup = () => {
      window.removeEventListener('focus', clearViewedOnActivate);
      document.removeEventListener('visibilitychange', clearViewedOnActivate);
    };
  }

  const wrappedUnsub: Unsub = () => {
    if (disposed) return;
    disposed = true;
    clearInitialConnectGraceTimer();
    unsub();
  };

  activeUnsub = wrappedUnsub;
  return wrappedUnsub;
}

export function stopRealtimeSync(): void {
  closeIncomingCallWebNotif();
  clearPendingRosterSyncs();
  clearInitialConnectGraceTimer();
  lastBadgeCount = null;
  lastDocTitle = null;
  if (focusCleanup) {
    focusCleanup();
    focusCleanup = null;
  }
  if (resumeUnsub) {
    resumeUnsub();
    resumeUnsub = null;
  }
  if (storeUnsubRoster) {
    storeUnsubRoster();
    storeUnsubRoster = null;
  }
  if (storeUnsubSession) {
    storeUnsubSession();
    storeUnsubSession = null;
  }
  if (activeUnsub) {
    activeUnsub();
    activeUnsub = null;
  }
}
