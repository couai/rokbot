import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary, ModelSummaryResponse } from '@rokbot/protocol';
import { clampLightboxPan, LightboxModal } from '@/components/chat/LightboxModal';
import { splitMarkdownTableSegments } from '@/components/chat/MarkdownContent';
import { QuickModelSwitcher } from '@/components/chat/QuickModelSwitcher';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

function makeAgent(id: string, name: string, patch: Partial<AgentSummary> = {}): AgentSummary {
  return {
    id,
    name,
    title: 'Assistant',
    description: '',
    role: 'assistant',
    createdAtMs: 1000,
    updatedAtMs: 1000,
    isActive: false,
    isRunning: false,
    isComposingMessage: false,
    lastEntry: null,
    lastMessageId: null,
    lastMessagePreview: null,
    lastMessagePreviewSource: null,
    lastMessageAuthorId: null,
    newestEntryId: null,
    hasUnread: false,
    unreadCount: 0,
    lastViewedAt: 0,
    lastActivityAt: 1000,
    awaitingUserResponse: null,
    notificationsEnabled: false,
    notifyOnUpdatesEnabled: true,
    isHiddenFromSidebar: false,
    origin: 'user',
    isGroup: false,
    memberIds: [],
    ...patch,
  };
}

describe('Gate 2 Empirical Challenger R2 Web UI Probes', () => {
  beforeEach(() => {
    localStorage.clear();
    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      hostId: 'host-chal-r2',
      lang: 'en',
      appearance: 'light',
      modelSummary: {
        ok: true,
        revision: '1',
        defaultRoute: { profileId: 'prof-1', effort: 'turbo' as never, fallbacks: [] },
        botRoutes: {},
        profiles: [
          {
            id: 'prof-1',
            name: 'Model One',
            providerId: 'prov-1',
            providerName: 'Provider 1',
            model: 'model-1',
            authType: 'api-key',
            efforts: ['default', 'low', 'medium', 'high'],
            contextWindowTokens: 128000,
          },
          {
            id: 'prof-2',
            name: 'Model Two',
            providerId: 'prov-1',
            providerName: 'Provider 1',
            model: 'model-2',
            authType: 'oauth',
            efforts: ['default', 'high'],
            contextWindowTokens: 200000,
          },
        ],
        canEditDefaultRoute: true,
      } satisfies ModelSummaryResponse,
    });
    useUiStore.setState({ toasts: [], lightbox: null });
    useRosterStore.setState({ agents: [], selectedAgentId: null });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('QuickModelSwitcher handles unknown effort, group chat disabled state, and rapid clicks cleanly', async () => {
    const bot = makeAgent('bot-1', 'BotOne');
    const grp = makeAgent('grp-1', 'GroupOne', { isGroup: true, memberIds: ['bot-1'] });

    let resolveSwitch!: (v: unknown) => void;
    const setBotSpy = vi.spyOn(api, 'setBotModelRoute').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSwitch = resolve as (v: unknown) => void;
        }),
    );

    const { rerender } = render(<QuickModelSwitcher agent={bot} />);
    expect(screen.getByTestId('quick-model-effort-badge')).toHaveTextContent('turbo');

    await userEvent.click(screen.getByTestId('quick-model-switcher'));
    // Trigger switch and immediately try clicking again while switching=true
    const prof2Btn = screen.getByTestId('quick-model-profile-prof-2');
    fireEvent.click(prof2Btn);
    fireEvent.click(prof2Btn);
    expect(setBotSpy).toHaveBeenCalledTimes(1);

    resolveSwitch({
      ok: true,
      agentId: 'bot-1',
      applied: 'immediate',
      wasBusy: false,
      route: { profileId: 'prof-2', effort: 'default', fallbacks: [] },
      revision: '2',
    });
    await waitFor(() => expect(screen.getByTestId('quick-model-apply-notice')).toBeInTheDocument());

    // Group chat disables switcher
    rerender(<QuickModelSwitcher agent={grp} />);
    expect(screen.getByTestId('quick-model-switcher')).toBeDisabled();
  });

  it('LightboxModal clampLightboxPan handles extreme resize, zero-size, NaN/Infinity, and small-image bounds', () => {
    expect(clampLightboxPan(500, -500, 1, 800, 600, 1000, 800)).toEqual({ x: 0, y: 0 });
    expect(clampLightboxPan(500, -500, 5, 100, 100, 1000, 1000)).toEqual({ x: 0, y: 0 });
    expect(clampLightboxPan(Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 3, 800, 600, 1000, 800)).toEqual({
      x: 700,
      y: -500,
    });
    expect(clampLightboxPan(Number.NaN, Number.NaN, 3, 800, 600, 1000, 800)).toEqual({ x: 0, y: 0 });
    expect(clampLightboxPan(100, 100, 2, 0, 0, 0, 0)).toEqual({ x: 0, y: 0 });
  });

  it('MarkdownContent splitMarkdownTableSegments handles nested backtick fences containing tables', () => {
    const nestedFenceWithTable = [
      '````markdown',
      '```',
      '| col1 | col2 |',
      '| --- | --- |',
      '| a | b |',
      '```',
      '````',
    ].join('\n');
    const segs = splitMarkdownTableSegments(nestedFenceWithTable);
    expect(segs).toHaveLength(1);
    expect(segs[0]?.type).toBe('markdown');
  });
});
