import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary } from '@rokbot/protocol';
import { IncomingCallModal } from '@/components/chat/IncomingCallModal';
import { ProactiveSettingsPanel } from '@/components/settings/SettingsPanelsB';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { startRealtimeSync, stopRealtimeSync } from '@/stores/sse-coordinator';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

function makeAgent(id = 'bot-call-1', name = 'Nova'): AgentSummary {
  return {
    id,
    name,
    title: 'AI Assistant',
    avatarColor: '#3B82F6',
    avatarShape: 'orb',
    isGroup: false,
    isRunning: false,
    isComposingMessage: false,
    unreadCount: 0,
    hasUnread: false,
    notifyOnUpdatesEnabled: true,
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_000_000,
  } as AgentSummary;
}

describe('Proactive Bot Calls UI', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      lang: 'zh',
      incomingCall: null,
    });
    useRosterStore.setState({ agents: [makeAgent()], selectedAgentId: 'bot-call-1' });
    useUiStore.setState({
      voiceCallAgentId: null,
      voiceCallPhase: 'idle',
      pendingIncomingCallId: null,
      toasts: [],
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('defaults proactive call switch to OFF and saves { defaults: { proactiveCallEnabled: true } }', async () => {
    vi.spyOn(api, 'getProactiveSettings').mockResolvedValue({
      ok: true,
      settings: {
        defaults: {
          enabled: true,
          mode: 'full',
          personaAdapt: true,
          proactiveCallEnabled: false,
          quietHours: { enabled: true, start: '22:30', end: '08:00' },
          maxDailyPerBot: 3,
          minIntervalMinutes: 60,
        },
        bots: {},
      },
      bots: [],
    });
    vi.spyOn(api, 'getProactiveHistory').mockResolvedValue({ items: [] });
    const updateSpy = vi.spyOn(api, 'updateProactiveSettings').mockResolvedValue({
      ok: true,
      settings: {
        defaults: {
          enabled: true,
          mode: 'full',
          personaAdapt: true,
          proactiveCallEnabled: true,
          quietHours: { enabled: true, start: '22:30', end: '08:00' },
          maxDailyPerBot: 3,
          minIntervalMinutes: 60,
        },
        bots: {},
      },
      bots: [],
    });

    render(<ProactiveSettingsPanel />);
    const sw = await screen.findByTestId('proactive-call-switch');
    expect(sw.getAttribute('aria-checked')).toBe('false');

    fireEvent.click(sw);
    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledWith({ defaults: { proactiveCallEnabled: true } });
    });
  });

  it('renders IncomingCallModal and dispatches accept / decline responses', async () => {
    const respondSpy = vi.spyOn(api, 'respondIncomingCall').mockResolvedValue({ ok: true, status: 'accepted' });

    useSessionStore.getState().setIncomingCall({
      callId: 'inc-test-1',
      agentId: 'bot-call-1',
      agentName: 'Nova',
      agentTitle: 'AI Assistant',
      reason: '部署已完成，请确认是否切换流量',
      urgent: true,
      createdAtMs: Date.now(),
      expiresAtMs: Date.now() + 45_000,
    });

    render(<IncomingCallModal />);
    expect(await screen.findByTestId('incoming-call-modal')).toBeTruthy();
    expect(screen.getByText('Nova')).toBeTruthy();
    expect(screen.getByText('部署已完成，请确认是否切换流量')).toBeTruthy();

    fireEvent.click(screen.getByTestId('incoming-call-accept'));
    await waitFor(() => {
      expect(respondSpy).toHaveBeenCalledWith('inc-test-1', 'accept');
      expect(useUiStore.getState().pendingIncomingCallId).toBe('inc-test-1');
      expect(useUiStore.getState().voiceCallAgentId).toBe('bot-call-1');
      expect(useSessionStore.getState().incomingCall).toBeNull();
    });

    // Test decline
    respondSpy.mockClear();
    useUiStore.setState({ voiceCallAgentId: null, voiceCallPhase: 'idle', pendingIncomingCallId: null });
    useSessionStore.getState().setIncomingCall({
      callId: 'inc-test-2',
      agentId: 'bot-call-1',
      agentName: 'Nova',
      reason: 'Test decline',
      createdAtMs: Date.now(),
      expiresAtMs: Date.now() + 45_000,
    });
    fireEvent.click(await screen.findByTestId('incoming-call-decline'));
    await waitFor(() => {
      expect(respondSpy).toHaveBeenCalledWith('inc-test-2', 'decline');
      expect(useSessionStore.getState().incomingCall).toBeNull();
    });
  });

  it('shows and closes browser Notification for background incoming-call SSE without polluting notifications list', () => {
    let capturedHandlers: {
      onNotification?: (n: Record<string, unknown>) => void;
      onEvent?: (env: { channel: string; payload: Record<string, unknown> }) => void;
    } = {};
    vi.spyOn(api.transport, 'subscribeEvents').mockImplementation((handlers) => {
      capturedHandlers = handlers as typeof capturedHandlers;
      return () => undefined;
    });

    const closeSpy = vi.fn();
    const ctorSpy = vi.fn().mockImplementation(function MockNotification(this: Record<string, unknown>) {
      this.close = closeSpy;
      this.onclick = null;
    });
    Object.assign(ctorSpy, { permission: 'granted' });
    const origNotification = globalThis.Notification;
    const origHidden = Object.getOwnPropertyDescriptor(document, 'hidden');
    (globalThis as unknown as { Notification: unknown }).Notification = ctorSpy;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    useSessionStore.setState({ notifications: [] });

    try {
      startRealtimeSync();
      capturedHandlers.onNotification?.({
        id: 'inc-notif-bg-1',
        type: 'incoming-call',
        agentId: 'bot-call-1',
        title: 'Nova',
        body: 'Urgent call',
        createdAt: new Date().toISOString(),
        deepLink: 'rokbot-local://agent/bot-call-1?incomingCallId=inc-bg-1',
      });
      expect(useSessionStore.getState().notifications).toHaveLength(0);

      capturedHandlers.onEvent?.({
        channel: 'incoming-call',
        payload: {
          action: 'ringing',
          callId: 'inc-bg-1',
          agentId: 'bot-call-1',
          agentName: 'Nova',
          reason: 'Urgent call',
          createdAtMs: Date.now(),
          expiresAtMs: Date.now() + 45_000,
        },
      });
      expect(ctorSpy).toHaveBeenCalledTimes(1);
      expect(ctorSpy).toHaveBeenCalledWith(
        'Nova',
        expect.objectContaining({
          body: 'Urgent call',
          tag: 'incoming-call-inc-bg-1',
          requireInteraction: true,
        }),
      );

      capturedHandlers.onEvent?.({
        channel: 'incoming-call',
        payload: {
          action: 'declined',
          callId: 'inc-bg-1',
          agentId: 'bot-call-1',
        },
      });
      expect(closeSpy).toHaveBeenCalledTimes(1);
    } finally {
      stopRealtimeSync();
      (globalThis as unknown as { Notification: unknown }).Notification = origNotification;
      if (origHidden) {
        Object.defineProperty(document, 'hidden', origHidden);
      } else {
        delete (document as unknown as { hidden?: boolean }).hidden;
      }
    }
  });
});
