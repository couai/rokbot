import { create } from 'zustand';
import type { OutboxItem } from '@/storage/local-cache';
import { api, TransportError } from '@/transport';
import { useSessionStore } from './session-store';

const MAX_AUTO_ATTEMPTS = 5;
const PERMANENT_STATUSES = new Set([400, 403, 404, 413]);

function backoffDelayMs(attempts: number): number {
  const raw = 2000 * Math.pow(2, Math.max(0, attempts - 1));
  return Math.min(60_000, raw);
}

interface OutboxState {
  items: OutboxItem[];
  processing: boolean;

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

  hydrate: () => {
    const cache = useSessionStore.getState().cache;
    const items = cache ? cache.readOutbox() : [];
    set({ items });
    scheduleNextCheck(items);
  },

  enqueue: (input) => {
    const item: OutboxItem = {
      ...input,
      id: `outbox-${input.clientNonce}`,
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

    try {
      // 1. Check idempotent promptAcceptanceStatus before resending
      let alreadyAccepted = false;
      try {
        const status = await api.promptAcceptanceStatus(target.clientNonce, target.agentId);
        if (status?.accepted) {
          alreadyAccepted = true;
        }
      } catch (err) {
        if (!(err instanceof TransportError && err.status === 404)) {
          throw err;
        }
      }

      // 2. Resend with same clientNonce if Host did not accept yet
      if (!alreadyAccepted) {
        await api.sendPrompt({
          agentId: target.agentId,
          clientNonce: target.clientNonce,
          prompt: target.prompt,
          ...(target.attachmentPaths.length > 0
            ? {
                attachmentPaths: target.attachmentPaths,
                attachmentNames: target.attachmentNames,
              }
            : {}),
          ...(target.replyTo ? { replyTo: target.replyTo } : {}),
        });
      }

      const next = get().items.filter((i) => i.id !== id);
      set({ items: next });
      persistOutbox(next);
      scheduleNextCheck(next);
      return true;
    } catch (err) {
      const status = err instanceof TransportError ? err.status : 0;
      const permanent = PERMANENT_STATUSES.has(status);
      const message = err instanceof Error ? err.message : 'Send failed';
      const next = get().items.map((i) => {
        if (i.id !== id) return i;
        const attempts = manual ? i.attempts : i.attempts + 1;
        return {
          ...i,
          attempts,
          permanentError: permanent || attempts >= MAX_AUTO_ATTEMPTS,
          nextAttemptAt: permanent || attempts >= MAX_AUTO_ATTEMPTS ? 0 : Date.now() + backoffDelayMs(attempts),
          lastError: message,
        };
      });
      set({ items: next });
      persistOutbox(next);
      scheduleNextCheck(next);
      return false;
    }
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
