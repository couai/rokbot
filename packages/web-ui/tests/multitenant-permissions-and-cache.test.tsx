import React from 'react';
import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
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
import { ChatPane } from '@/components/chat/ChatPane';
import { Sidebar } from '@/components/workspace/Sidebar';

describe('Multi-Tenant Phase 4: Fail-Closed Permissions, Cache Isolation & Strict Bot Privacy', () => {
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

  it('3. resetWorkspaceForAccountSwitch clears roster, selected agent, and caches', () => {
    setActiveDetailCacheScope('host-a');
    setBotDetailCache('agent:a1:context', { secret: true });
    useRosterStore.setState({
      agents: [{ id: 'a1', name: 'Alice Bot', isGroup: false } as never],
      selectedAgentId: 'a1',
    });

    resetWorkspaceForAccountSwitch({ restartSse: false });

    expect(useRosterStore.getState().agents).toEqual([]);
    expect(useRosterStore.getState().selectedAgentId).toBeNull();
    expect(getBotDetailCacheValue('agent:a1:context')).toBeUndefined();
  });

  it('4. does not render any tenant switcher or read-only banner for admin in Sidebar', () => {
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
      agents: [{ id: 'bot-admin', name: 'My Bot', isGroup: false, ownerUsername: 'admin' } as never],
      selectedAgentId: 'bot-admin',
    });

    render(<Sidebar />);
    expect(screen.queryByTestId('admin-tenant-switcher')).toBeNull();
    expect(screen.queryByTestId('readonly-tenant-banner')).toBeNull();
  });

  it('5. renders Composer directly with no tenant inspection banner in ChatPane for admin', () => {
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
      agents: [{ id: 'bot-admin', name: 'My Bot', isGroup: false, ownerUsername: 'admin' } as never],
      selectedAgentId: 'bot-admin',
    });

    render(<ChatPane />);
    expect(screen.queryByTestId('chat-readonly-tenant-banner')).toBeNull();
    expect(screen.queryByTestId('chat-readonly-composer-notice')).toBeNull();
    expect(screen.getByTestId('composer-container')).toBeTruthy();
  });
});
