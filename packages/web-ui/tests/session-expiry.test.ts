import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '@/transport';
import { startRealtimeSync, stopRealtimeSync } from '@/stores/sse-coordinator';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';

type Handlers = {
  onAuthError?: (s: number) => void;
  onConnection?: (s: { stream: string; state: string }) => void;
};

describe('spurious "session expired" toast', () => {
  let handlers: Handlers = {};
  beforeEach(() => {
    stopRealtimeSync();
    useUiStore.setState({ toasts: [] });
    useSessionStore.setState({ authenticated: true, hadSession: false });
    vi.spyOn(api.transport, 'subscribeEvents').mockImplementation(((h: Handlers) => {
      handlers = h;
      return () => undefined;
    }) as never);
    vi.spyOn(useSessionStore.getState(), 'logout').mockResolvedValue();
  });

  it('stays silent when the very first stream attempt is 401 (never had a session)', () => {
    startRealtimeSync();
    handlers.onAuthError?.(401);
    expect(useUiStore.getState().toasts).toHaveLength(0);
  });

  it('toasts when a previously live session expires', () => {
    startRealtimeSync();
    handlers.onConnection?.({ stream: 'events', state: 'open' });
    expect(useSessionStore.getState().hadSession).toBe(true);
    handlers.onAuthError?.(401);
    expect(useUiStore.getState().toasts).toHaveLength(1);
    expect(useUiStore.getState().toasts[0]!.message).toContain('认证已过期');
    expect(useSessionStore.getState().hadSession).toBe(false);
  });
});
