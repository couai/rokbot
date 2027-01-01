import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useSessionStore } from '@/stores/session-store';
import { api } from '@/transport/api-client';
import { ContextSubTab } from '@/components/detail/BotDetailSubTabs';
import { StructuredMemoryList } from '@/components/common/StructuredMemoryList';
import { MemorySettingsPanel } from '@/components/settings/MemorySettingsPanel';

describe('Memory v2 Web UI panels', () => {
  beforeEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useSessionStore.setState({
      lang: 'zh',
      activeAccount: {
        id: 'acc-1',
        gatewayUrl: 'http://127.0.0.1:18990',
        token: 'tok-1',
        user: { id: 'u1', username: 'admin', displayName: 'Admin', role: 'admin' },
      } as never,
    });
  });

  it('ContextSubTab bot-memory-panel handles Active/Archive tabs, auto-learn toggle, extract/dream, add/edit/pin/archive/delete', async () => {
    const entries = [
      { id: 'm1', scope: 'agent' as const, category: 'fact' as const, status: 'active' as const, content: 'Uses pnpm workspaces', pinned: false, source: 'auto_extract' },
      { id: 'm2', scope: 'agent' as const, category: 'project' as const, status: 'archived' as const, content: 'Old note', pinned: false, source: 'auto_extract' },
    ];

    vi.spyOn(api, 'getContextDetail').mockResolvedValue({
      agentId: 'bot-1',
      sections: [],
      totalChars: 0,
      estimatedTokens: 0,
    } as never);
    const getMemSpy = vi.spyOn(api, 'getAgentMemory').mockResolvedValue({
      content: '# Manual profile',
      entries,
      activeCount: 1,
      archivedCount: 1,
      budgetChars: 3000,
      usedChars: 42,
      usagePct: 1,
      learnEnabled: false,
      policy: { learnEnabled: false, sharedMemoryAccess: 'read_write', externalProviderEnabled: true },
      externalProviderKind: 'http_custom',
      externalProviderLabel: 'Custom HTTP',
    });
    const toggleSpy = vi.spyOn(api, 'setAgentMemoryLearnEnabled').mockResolvedValue({ ok: true, agentId: 'bot-1', learnEnabled: true });
    const policySpy = vi.spyOn(api, 'updateAgentMemoryPolicy').mockResolvedValue({
      ok: true,
      agentId: 'bot-1',
      learnEnabled: false,
      policy: { learnEnabled: false, sharedMemoryAccess: 'read_only', externalProviderEnabled: false },
    });
    const extractSpy = vi.spyOn(api, 'extractAgentMemoryNow').mockResolvedValue({ ok: true, added: 1, superseded: 0, reinforced: 0, archived: 0 });
    const dreamSpy = vi.spyOn(api, 'runMemoryDream').mockResolvedValue({ ok: true, scannedAgents: 1, merged: 0, superseded: 0, archived: 1 });
    const createSpy = vi.spyOn(api, 'createMemoryItem').mockResolvedValue({ ok: true, item: { id: 'm3', scope: 'agent', category: 'fact', status: 'active', content: 'New fact' } });
    const updateSpy = vi.spyOn(api, 'updateMemoryItem').mockResolvedValue({ ok: true, item: { ...entries[0]!, pinned: true } });
    const deleteSpy = vi.spyOn(api, 'deleteMemoryItem').mockResolvedValue({ ok: true, id: 'm1' });

    render(<ContextSubTab agentId="bot-1" />);

    await waitFor(() => {
      expect(screen.getByTestId('bot-memory-panel')).toBeTruthy();
      expect(screen.getByText('Uses pnpm workspaces')).toBeTruthy();
    });

    // Auto-learn toggle
    fireEvent.click(screen.getByTestId('bot-memory-learn-toggle'));
    await waitFor(() => expect(toggleSpy).toHaveBeenCalledWith('bot-1', true));

    // Shared memory access policy & external provider toggle & budget display
    expect(screen.getByTestId('bot-memory-budget').textContent).toContain('42/3000');
    fireEvent.change(screen.getByTestId('bot-memory-shared-access'), { target: { value: 'read_only' } });
    await waitFor(() => expect(policySpy).toHaveBeenCalledWith('bot-1', { sharedMemoryAccess: 'read_only' }));
    fireEvent.click(screen.getByTestId('bot-memory-ext-toggle'));
    await waitFor(() => expect(policySpy).toHaveBeenCalledWith('bot-1', { externalProviderEnabled: false }));

    // Live SSE memory-updated event triggers refresh
    const callsBefore = getMemSpy.mock.calls.length;
    window.dispatchEvent(new CustomEvent('rokbot:memory-updated', { detail: { agentId: 'bot-1' } }));
    await waitFor(() => expect(getMemSpy.mock.calls.length).toBeGreaterThan(callsBefore));

    // Extract & Dream
    fireEvent.click(screen.getByTestId('bot-memory-extract-btn'));
    await waitFor(() => expect(extractSpy).toHaveBeenCalledWith('bot-1'));

    fireEvent.click(screen.getByTestId('bot-memory-dream-btn'));
    await waitFor(() => expect(dreamSpy).toHaveBeenCalledWith('bot-1'));

    // Add item
    fireEvent.click(screen.getByTestId('bot-memory-add-item-btn'));
    fireEvent.change(screen.getByTestId('bot-memory-add-item-input'), { target: { value: 'New fact' } });
    fireEvent.click(screen.getByTestId('bot-memory-add-item-submit'));
    await waitFor(() =>
      expect(createSpy).toHaveBeenCalledWith(expect.objectContaining({ scope: 'agent', agentId: 'bot-1', content: 'New fact' })),
    );

    // Pin & Edit & Archive & Delete
    fireEvent.click(screen.getByTestId('bot-memory-pin-m1'));
    await waitFor(() => expect(updateSpy).toHaveBeenCalledWith('m1', { pinned: true }));

    fireEvent.click(screen.getByTestId('bot-memory-edit-m1'));
    fireEvent.change(screen.getByTestId('bot-memory-edit-input-m1'), { target: { value: 'Updated fact' } });
    fireEvent.click(screen.getByTestId('bot-memory-edit-save-m1'));
    await waitFor(() =>
      expect(updateSpy).toHaveBeenCalledWith('m1', expect.objectContaining({ content: 'Updated fact' })),
    );

    fireEvent.click(screen.getByTestId('bot-memory-archive-m1'));
    await waitFor(() => expect(updateSpy).toHaveBeenCalledWith('m1', { status: 'archived' }));

    fireEvent.click(screen.getByTestId('bot-memory-delete-m1'));
    await waitFor(() => expect(deleteSpy).toHaveBeenCalledWith('m1'));

    // Switch to Archive tab
    fireEvent.click(screen.getByTestId('bot-memory-tab-archived'));
    expect(screen.getByText('Old note')).toBeTruthy();
    fireEvent.click(screen.getByTestId('bot-memory-restore-m2'));
    await waitFor(() => expect(updateSpy).toHaveBeenCalledWith('m2', { status: 'active' }));

    expect(getMemSpy).toHaveBeenCalled();
  });

  it('MemorySettingsPanel loads shared user memory, saves markdown, runs Auto Dream, and shows Admin link', async () => {
    vi.spyOn(api, 'getUserMemory').mockResolvedValue({
      content: 'Prefer concise replies',
      entries: [
        { id: 'u1', scope: 'user', category: 'preference', status: 'active', content: 'Timezone Asia/Shanghai', pinned: true },
      ],
      budgetChars: 2000,
      usedChars: 44,
      usagePct: 2,
      settings: { enabled: false, externalProviderKind: 'mem0', externalProviderLabel: 'Mem0' },
    });
    const saveSpy = vi.spyOn(api, 'updateUserMemory').mockResolvedValue({
      content: 'Updated user memory',
      entries: [],
    });
    const dreamSpy = vi.spyOn(api, 'runMemoryDream').mockResolvedValue({
      ok: true,
      scannedAgents: 2,
      merged: 1,
      superseded: 0,
      archived: 1,
    });

    render(<MemorySettingsPanel />);

    await waitFor(() => {
      expect(screen.getByTestId('settings-panel-memory')).toBeTruthy();
      expect(screen.getByText('Timezone Asia/Shanghai')).toBeTruthy();
      expect(screen.getByTestId('shared-memory-budget').textContent).toContain('44/2000');
      expect(screen.getByText(/显式管理模式.*Mem0/)).toBeTruthy();
    });

    fireEvent.change(screen.getByTestId('shared-memory-textarea'), { target: { value: 'Updated user memory' } });
    fireEvent.click(screen.getByTestId('shared-memory-save-btn'));
    await waitFor(() => expect(saveSpy).toHaveBeenCalledWith('Updated user memory'));

    fireEvent.click(screen.getByTestId('shared-memory-dream-btn'));
    await waitFor(() => expect(dreamSpy).toHaveBeenCalled());
  });

  it('StructuredMemoryList renders worker_summary source label in zh and en (#803)', () => {
    const entries = [
      {
        id: 'm-worker-1',
        scope: 'agent' as const,
        category: 'fact' as const,
        status: 'active' as const,
        content: 'Staging Redis cluster is at redis-staging.internal:6380',
        pinned: false,
        source: 'worker_summary',
      },
    ];
    useSessionStore.setState({ lang: 'zh' });
    const { rerender } = render(
      <StructuredMemoryList scope="agent" agentId="bot-1" entries={entries} onRefresh={() => {}} />,
    );
    expect(screen.getByText('子任务沉淀')).toBeTruthy();

    useSessionStore.setState({ lang: 'en' });
    rerender(
      <StructuredMemoryList scope="agent" agentId="bot-1" entries={entries} onRefresh={() => {}} />,
    );
    expect(screen.getByText('worker')).toBeTruthy();
  });
});
