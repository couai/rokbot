import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { isAdminAccount, isMemberAccount } from '@/lib/permissions';
import {
  getActiveDetailCacheScope,
  getBotDetailCacheValue,
  setActiveDetailCacheScope,
  setBotDetailCache,
} from '@/lib/bot-detail-cache';
import {
  clearMemoryMediaCacheForTest,
  getActiveMediaCacheScope,
  getMemoryMediaUrl,
  setActiveMediaCacheScope,
  setMemoryMediaUrl,
} from '@/lib/media-cache';
import { resetWorkspaceForAccountSwitch, useSessionStore } from '@/stores/session-store';
import { useRosterStore } from '@/stores/roster-store';
import { api } from '@/transport';
import { ChatPane } from '@/components/chat/ChatPane';

describe('Multi-Tenant Phase 4: Fail-Closed Permissions, Cache Isolation & Admin Tenant Switcher', () => {
  beforeEach(() => {
    clearMemoryMediaCacheForTest();
    setActiveDetailCacheScope('default');
    useSessionStore.setState({
      authenticated: true,
      activeAccount: null,
      hostId: 'host-a',
      lang: 'zh-CN',
    });
    useRosterStore.setState({
      agents: [],
      selectedAgentId: null,
      viewAsUserId: null,
      adminTenants: [],
      sidebarFilter: '',
    });
  });

  it('1. isAdminAccount fails closed for missing, unknown, member, and adminTrusted-only accounts', () => {
    expect(isAdminAccount(null)).toBe(false);
    expect(isAdminAccount(undefined)).toBe(false);
    expect(isAdminAccount({ user: null, adminTrusted: true })).toBe(false);
    expect(isAdminAccount({ user: { id: 'u1', username: 'x', displayName: 'X', role: '' as 'member' }, adminTrusted: true })).toBe(false);
    expect(isAdminAccount({ user: { id: 'u2', username: 'alice', displayName: 'Alice', role: 'member' }, adminTrusted: true })).toBe(false);
    expect(isAdminAccount({ user: { id: 'u3', username: 'admin', displayName: 'Admin', role: 'admin' }, adminTrusted: false })).toBe(true);

    expect(isMemberAccount(null)).toBe(true);
    expect(isMemberAccount({ user: { id: 'u2', username: 'alice', displayName: 'Alice', role: 'member' } })).toBe(true);
    expect(isMemberAccount({ user: { id: 'u3', username: 'admin', displayName: 'Admin', role: 'admin' } })).toBe(false);
  });

  it('2. isolates bot-detail-cache and media-cache across account scopes', () => {
    setActiveDetailCacheScope('acct-a');
    setBotDetailCache('global:connectors', [{ id: 'gmail-a' }]);
    expect(getBotDetailCacheValue('global:connectors')).toEqual([{ id: 'gmail-a' }]);
    expect(getActiveDetailCacheScope()).toBe('acct-a');

    setActiveDetailCacheScope('acct-b');
    expect(getBotDetailCacheValue('global:connectors')).toBeUndefined();

    setActiveMediaCacheScope('acct-a');
    setMemoryMediaUrl('img-1', 'blob:alice');
    expect(getMemoryMediaUrl('img-1')).toBe('blob:alice');
    expect(getActiveMediaCacheScope()).toBe('acct-a');

    setActiveMediaCacheScope('acct-b');
    expect(getMemoryMediaUrl('img-1')).toBeNull();
  });

  it('3. resetWorkspaceForAccountSwitch clears viewAsUserId, adminTenants, and caches', () => {
    setActiveDetailCacheScope('host-a');
    setBotDetailCache('agent:a1:context', { secret: true });
    useRosterStore.setState({
      agents: [{ id: 'a1', name: 'Alice Bot', isGroup: false } as never],
      selectedAgentId: 'a1',
      viewAsUserId: 'u-alice',
      adminTenants: [{ id: 'u-alice', username: 'alice', displayName: 'Alice', role: 'member', botCount: 1 }],
    });

    resetWorkspaceForAccountSwitch({ restartSse: false });

    expect(useRosterStore.getState().viewAsUserId).toBeNull();
    expect(useRosterStore.getState().adminTenants).toEqual([]);
    expect(useRosterStore.getState().agents).toEqual([]);
    expect(getBotDetailCacheValue('agent:a1:context')).toBeUndefined();
  });

  it('4. blocks member from setViewAsUserId and allows admin read-only tenant inspection', async () => {
    const listSpy = vi.spyOn(api, 'listAgents').mockResolvedValue([]);
    useSessionStore.setState({
      activeAccount: {
        id: 'acc-m',
        gatewayUrl: 'http://127.0.0.1:18990',
        deviceId: 'dev-m',
        label: 'Member',
        pairedAt: 1,
        user: { id: 'u-m', username: 'alice', displayName: 'Alice', role: 'member' },
      },
    });
    await act(async () => {
      await useRosterStore.getState().setViewAsUserId('u-other');
    });
    expect(useRosterStore.getState().viewAsUserId).toBeNull();
    expect(listSpy).not.toHaveBeenCalled();

    useSessionStore.setState({
      activeAccount: {
        id: 'acc-a',
        gatewayUrl: 'http://127.0.0.1:18990',
        deviceId: 'dev-a',
        label: 'Admin',
        pairedAt: 1,
        user: { id: 'u-a', username: 'admin', displayName: 'Admin', role: 'admin' },
      },
    });
    await act(async () => {
      await useRosterStore.getState().setViewAsUserId('u-alice');
    });
    expect(useRosterStore.getState().viewAsUserId).toBe('u-alice');
    expect(listSpy).toHaveBeenCalledWith({ viewAsUserId: 'u-alice' });
    listSpy.mockRestore();
  });

  it('5. renders read-only banner and hides Composer when ChatPane is inspecting another tenant', () => {
    useSessionStore.setState({
      activeAccount: {
        id: 'acc-a',
        gatewayUrl: 'http://127.0.0.1:18990',
        deviceId: 'dev-a',
        label: 'Admin',
        pairedAt: 1,
        user: { id: 'u-a', username: 'admin', displayName: 'Admin', role: 'admin' },
      },
    });
    useRosterStore.setState({
      agents: [{ id: 'bot-alice', name: 'Alice Bot', isGroup: false, ownerUsername: 'alice' } as never],
      selectedAgentId: 'bot-alice',
      viewAsUserId: 'u-alice',
      adminTenants: [{ id: 'u-alice', username: 'alice', displayName: 'Alice', role: 'member', botCount: 1 }],
    });

    render(<ChatPane />);
    expect(screen.getByTestId('chat-readonly-tenant-banner')).toBeTruthy();
    expect(screen.getByTestId('chat-readonly-composer-notice')).toBeTruthy();
    expect(screen.queryByTestId('composer-textarea')).toBeNull();
  });
});
