import { create } from 'zustand';
import type { OutboxItem } from '@/storage/local-cache';
import { api, TransportError } from '@/transport';
import { acknowledgePrompt, useChatStore } from './chat-store';
import { useSessionStore } from './session-store';

const MAX_AUTO_ATTEMPTS = 5;
const PERMANENT_STATUSES = new Set([400, 403, 404, 409, 413]);

export type PendingPrompt = Pick<OutboxItem,
  'agentId' | 'clientNonce' | 'prompt' | 'attachmentPaths' | 'attachmentNames' | 'replyTo'
>;

// Each account has its own cache. Within that cache the Host permits the
// same nonce for different agents, including concurrent submissions.
export function promptKey(agentId: string, clientNonce: string): string {
  return `outbox-${encodeURIComponent(agentId)}:${clientNonce}`;
}

function backoffDelayMs(attempts: number): number {
  const raw = 2000 * Math.pow(2, Math.max(0, attempts - 1));
  return Math.min(60_000, raw);
}

interface OutboxState {
  items: OutboxItem[];
  processing: boolean;
  pendingKeys: ReadonlySet<string>;
  submit: (prompt: PendingPrompt | OutboxItem, manual?: boolean) => Promise<boolean>;

  hydrate: () => void;
  enqueue: (item: Omit<OutboxItem, 'id' | 'attempts' | 'nextAttemptAt' | 'createdAt'>) => OutboxItem;
  retryItem: (id: string, manual?: boolean) => Promise<boolean>;
  discardItem: (id: string) => void;
  retryDue: () => Promise<void>;
  retryAllOnReconnect: () => Promise<void>;
}

let retryTimer: ReturnType<typeof setTimeout> | null = null;

function persistOutbox(items: OutboxItem[]): void {
  useSessionStore.getState().cache?.writeOutbox(items);
}

function scheduleNextCheck(items: OutboxItem[]): void {
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  const now = Date.now();
  const candidates = items.filter(
    (i) => !i.permanentError && i.attempts < MAX_AUTO_ATTEMPTS && i.nextAttemptAt > 0,
  );
  if (candidates.length === 0) return;
  const earliest = Math.min(...candidates.map((c) => c.nextAttemptAt));
  const wait = Math.max(250, earliest - now);
  retryTimer = setTimeout(() => {
    void useOutboxStore.getState().retryDue();
  }, wait);
}

export const useOutboxStore = create<OutboxState>((set, get) => ({
  items: [],
  processing: false,
  pendingKeys: new Set(),

  hydrate: () => {
    const cache = useSessionStore.getState().cache;
    const items = cache ? cache.readOutbox() : [];
    set({ items });
    scheduleNextCheck(items);
  },

  enqueue: (input) => {
    const item: OutboxItem = {
      ...input,
      id: promptKey(input.agentId, input.clientNonce),
      attempts: 1,
      nextAttemptAt: input.permanentError ? 0 : Date.now() + backoffDelayMs(1),
      createdAt: Date.now(),
    };
    const next = [...get().items, item];
    set({ items: next });
    persistOutbox(next);
    scheduleNextCheck(next);
    return item;
  },

  retryItem: async (id, manual = false) => {
    const target = get().items.find((i) => i.id === id);
    if (!target) return false;

    // Enforce FIFO per agent: an earlier item for the same agent must go first
    const earlier = get().items.find(
      (i) => i.agentId === target.agentId && i.createdAt < target.createdAt && !i.permanentError,
    );
    if (earlier && !manual) return false;

    return get().submit(target, manual);
  },

  // All entry points (Composer, transcript, background retries) share the
  // same in-flight guard and admission rules, even if SSE beats the POST.
  submit: async (input, manual = false) => {
    const retry = 'id' in input ? input : undefined;
    const startedAt = Date.now();
    const { agentId, clientNonce, prompt, attachmentPaths, attachmentNames, replyTo } = input;
    const key = promptKey(agentId, clientNonce);
    if (get().pendingKeys.has(key)) return false;
    const { cache, hostId, activeAccount } = useSessionStore.getState();
    const sameSession = () => {
      const current = useSessionStore.getState();
      return current.cache === cache && current.hostId === hostId && current.activeAccount?.id === activeAccount?.id;
    };
    set({ pendingKeys: new Set(get().pendingKeys).add(key) });
    const applyAdmittedEntries = (entries: readonly unknown[] | undefined) => {
      if (!sameSession()) return;
      useChatStore.getState().applySendPromptEntries(agentId, entries);
    };
    try {
      let accepted = false;
      // Status only verifies the nonce. A 409 explicitly tells us that its
      // payload differs, so only a successful replay can resolve that conflict.
      if (retry && !retry.nonceConflict) {
        let statusResult;
        try {
          statusResult = await api.promptAcceptanceStatus(clientNonce, agentId);
          accepted = statusResult?.accepted === true;
        } catch (err) {
          const status = err instanceof TransportError ? err.status : 0;
          if (status !== 404 && (!manual || (status > 0 && status < 500))) throw err;
        }
        if (!sameSession() || !get().items.some((i) => i.id === retry.id)) return false;
        if (accepted) applyAdmittedEntries(statusResult?.entries);
      }

      if (!accepted) {
        let result;
        try {
          result = await api.sendPrompt({
            agentId, clientNonce, prompt,
            ...(attachmentPaths.length ? { attachmentPaths, attachmentNames } : {}),
            ...(replyTo ? { replyTo } : {}),
          });
        } catch (err) {
          const status = err instanceof TransportError ? err.status : 0;
          // A lost response is ambiguous. Reconcile against Host admission
          // before scheduling a retry, but never mask an explicit rejection.
          if (!sameSession() || retry?.nonceConflict || (status > 0 && status < 500)) throw err;
          let statusResult;
          try {
            statusResult = await api.promptAcceptanceStatus(clientNonce, agentId);
            accepted = statusResult?.accepted === true;
          } catch { /* Keep the original transport error. */ }
          if (!accepted) throw err;
          applyAdmittedEntries(statusResult?.entries);
        }
        // Older bridges return { ok: true } without an accepted field.
        if (!accepted && result?.accepted !== true && !(result?.accepted === undefined && result?.ok === true)) {
          throw new Error('Prompt was not accepted');
        }
        if (result) applyAdmittedEntries(result.entries);
      }
    } catch (err) {
      if (!sameSession()) return false;
      const status = err instanceof TransportError ? err.status : 0;
      const nonceConflict = status === 409 || retry?.nonceConflict;
      const permanent = PERMANENT_STATUSES.has(status) || !!nonceConflict;
      const lastError = err instanceof Error ? err.message : 'Send failed';
      if (!retry) {
        get().enqueue({ ...input, lastError, permanentError: permanent, nonceConflict });
      } else {
        const attempts = manual ? retry.attempts : retry.attempts + 1;
        const permanentError = permanent || attempts >= MAX_AUTO_ATTEMPTS;
        const next = get().items.map((i) => i.id !== retry.id ? i : {
          ...i, attempts, permanentError, nonceConflict, lastError,
          nextAttemptAt: permanentError ? 0 : Date.now() + backoffDelayMs(attempts),
        });
        set({ items: next });
        persistOutbox(next);
        scheduleNextCheck(next);
      }
      return false;
    } finally {
      const pendingKeys = new Set(get().pendingKeys);
      pendingKeys.delete(key);
      set({ pendingKeys });
    }
    if (!sameSession()) return false;
    if (retry) get().discardItem(retry.id);
    acknowledgePrompt(input, retry?.createdAt ?? startedAt);
    return true;
  },

  discardItem: (id) => {
    const next = get().items.filter((i) => i.id !== id);
    set({ items: next });
    persistOutbox(next);
    scheduleNextCheck(next);
  },

  retryDue: async () => {
    if (get().processing) return;
    set({ processing: true });
    try {
      const now = Date.now();
      const due = get().items.filter(
        (i) => !i.permanentError && i.attempts < MAX_AUTO_ATTEMPTS && i.nextAttemptAt <= now,
      );
      const seenAgents = new Set<string>();
      for (const item of due) {
        if (seenAgents.has(item.agentId)) continue; // FIFO per agent
        seenAgents.add(item.agentId);
        await get().retryItem(item.id, false);
      }
    } finally {
      set({ processing: false });
    }
  },

  retryAllOnReconnect: async () => {
    if (get().processing) return;
    set({ processing: true });
    try {
      const candidates = get().items.filter(
        (i) => !i.permanentError && i.attempts < MAX_AUTO_ATTEMPTS,
      );
      const seenAgents = new Set<string>();
      for (const item of candidates) {
        if (seenAgents.has(item.agentId)) continue;
        seenAgents.add(item.agentId);
        await get().retryItem(item.id, false);
      }
    } finally {
      set({ processing: false });
    }
  },
}));
