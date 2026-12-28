import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { RoutinesSubTab } from '@/components/detail/BotDetailSubTabs';
import { clearBotDetailCache } from '@/lib/bot-detail-cache';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

/**
 * Deleting a routine used to leave its card on screen: after DELETE the UI
 * called load() without force, and the 20s SWR detail cache served the old
 * list again. The row must disappear immediately and the list must be refetched.
 */
describe('RoutinesSubTab: deleted routine is removed from the list', () => {
  beforeEach(() => {
    clearBotDetailCache();
    vi.restoreAllMocks();
    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      hostId: 'host-routines',
      lang: 'en',
      appearance: 'light',
      cache: null,
    });
    useRosterStore.setState({ agents: [], selectedAgentId: null });
    useUiStore.setState({ toasts: [], rightPanelTab: 'detail', rightPanelOpen: true });
  });

  afterEach(() => {
    cleanup();
  });

  it('hides the deleted routine card right after confirming delete', async () => {
    const routine = {
      id: 'auto-1',
      agentId: 'bot-1',
      name: 'WhatsApp Title dashboard',
      prompt: 'Update the dashboard',
      enabled: false,
      triggerType: 'cron',
      cron: '0 12 * * *',
      schedule: { kind: 'cron', cron: '0 12 * * *' },
    };
    const list = vi
      .spyOn(api, 'getAgentAutomations')
      .mockResolvedValueOnce([routine as never])
      .mockResolvedValue([] as never);
    vi.spyOn(api, 'deleteAgentAutomation').mockResolvedValue(null as never);

    render(<RoutinesSubTab agentId="bot-1" />);
    const card = await screen.findByTestId('routine-item-auto-1');
    expect(card).toBeTruthy();

    fireEvent.click(card);
    fireEvent.click(await screen.findByTestId('routine-action-delete'));
    fireEvent.click(await screen.findByTestId('routine-delete-confirm-btn'));

    await waitFor(() => {
      expect(screen.queryByTestId('routine-item-auto-1')).toBeNull();
    });
    expect(list.mock.calls.length).toBeGreaterThanOrEqual(2);
  });
});
