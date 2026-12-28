import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BOT_AVATAR_STYLES } from '@rokbot/design-tokens';
import type { AgentSummary } from '@rokbot/protocol';
import {
  ALL_AVATAR_SHAPES,
  AVATAR_SHAPE_PATHS,
  CANONICAL_AVATAR_COLORS,
  getAvatarShapePath,
  PICKER_AVATAR_SHAPES,
  resolveAvatarColorHex,
  resolveAvatarShape,
  type OrganicAvatarShapeId,
} from '@/lib/avatar-shapes';
import { RokBotLivingAvatar, resolveAvatarStyle } from '@/components/common/LivingAvatar';
import {
  RokBotApi,
  extractMemoryFromContextItems,
  normalizeSuggestionUpdatedAt,
} from '@/transport/api-client';
import { api } from '@/transport';
import { useUiStore } from '@/stores/ui-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { AppearanceSettingsPanel } from '@/components/settings/SettingsPanelsA';
import { MarkdownContent } from '@/components/chat/MarkdownContent';
import type { RokBotTransport } from '@/transport/transport';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function makeMockTransport() {
  const rpc = vi.fn().mockResolvedValue({});
  const request = vi.fn().mockResolvedValue({ data: {} });
  const transport = {
    mode: 'browser',
    routeType: 'direct',
    assetUrl: (p: string) => (p.startsWith('http') || p.startsWith('data:') ? p : `http://host${p}`),
    rpc,
    request,
    saveFile: vi.fn(),
    init: vi.fn(),
    pair: vi.fn(),
    listAccounts: vi.fn(),
    getActiveAccount: vi.fn(),
    switchAccount: vi.fn(),
    removeAccount: vi.fn(),
    openEventStream: vi.fn(),
    onConnectionState: vi.fn(),
  } as unknown as RokBotTransport;
  return { transport, rpc, request };
}

function makeMember(id: string, name: string): AgentSummary {
  return {
    id,
    name,
    title: '',
    description: '',
    role: 'assistant',
    createdAtMs: 1,
    updatedAtMs: 1,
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
    lastActivityAt: 0,
    awaitingUserResponse: null,
    notificationsEnabled: false,
    notifyOnUpdatesEnabled: true,
    isHiddenFromSidebar: false,
    origin: 'user',
    isGroup: false,
    memberIds: [],
  };
}

describe('RokBotApi R7 endpoints and suggestion updatedAt normalization', () => {
  it('exposes all R7 search, voice replay, profile, phrases, message mutation, and link preview methods', async () => {
    const { transport, rpc, request } = makeMockTransport();
    const client = new RokBotApi(transport);

    rpc.mockResolvedValueOnce({ ok: true, query: 'hello', bots: [], matches: [{ entryId: 'e1', snippet: 'hello', timestampMs: 1 }], items: [{ entryId: 'e1', snippet: 'hello', timestampMs: 1 }] });
    const sm = await client.searchMessages({ query: 'hello', limit: 20 });
    expect(rpc).toHaveBeenCalledWith('searchMessages', { query: 'hello', limit: 20 });
    expect(sm.items).toHaveLength(1);

    rpc.mockResolvedValueOnce({ ok: true, items: [{ entryId: 'e2', snippet: 'hit', timestampMs: 2 }] });
    const sc = await client.searchConversation('bot-1', 'hit', 42);
    expect(rpc).toHaveBeenCalledWith('searchConversation', { agentId: 'bot-1', query: 'hit', beforeSeq: 42 });
    expect(sc.items[0]?.entryId).toBe('e2');

    request.mockResolvedValueOnce({ data: { ok: true, audioBase64: 'AAAA', mimeType: 'audio/wav', source: 'cache' } });
    const rep = await client.replayVoiceTurn({
      agentId: 'bot-1',
      speaker: 'assistant',
      text: 'Hi',
      voice: { voiceId: 'alloy', speed: 1.2 },
      callId: 'c1',
    });
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'POST',
        path: '/local/voice/replay',
        body: { agentId: 'bot-1', speaker: 'assistant', text: 'Hi', voice: { voiceId: 'alloy', speed: 1.2 }, callId: 'c1' },
      }),
    );
    expect(rep.audioBase64).toBe('AAAA');

    request.mockResolvedValueOnce({ data: { displayName: 'Alice', avatarDataUrl: null } });
    await client.updateProfile({ displayName: 'Alice' });
    expect(request).toHaveBeenCalledWith({
      method: 'PUT',
      path: '/local/profile',
      body: { displayName: 'Alice' },
    });

    request.mockResolvedValueOnce({ data: { ok: true } });
    await client.deleteProfileAvatar();
    expect(request).toHaveBeenCalledWith({ method: 'DELETE', path: '/local/profile/avatar' });

    request.mockResolvedValueOnce({ data: {} });
    await client.changePassword('oldpass', 'newpass');
    expect(request).toHaveBeenCalledWith({
      method: 'POST',
      path: '/local/account/password',
      body: { currentPassword: 'oldpass', newPassword: 'newpass' },
    });

    request.mockResolvedValueOnce({ data: { quickPhrases: [{ id: 'p1', text: 'Updated' }], updatedAt: 1734000000000 } });
    const qp = await client.updateQuickPhrase('p1', 'Updated');
    expect(request).toHaveBeenCalledWith({
      method: 'PUT',
      path: '/local/suggestions/phrases/p1',
      body: { text: 'Updated' },
    });
    expect(qp.updatedAt).toBe(new Date(1734000000000).toISOString());

    request.mockResolvedValueOnce({ data: { quickPhrases: [], updatedAt: '2026-12-13T00:00:00.000Z' } });
    const reordered = await client.reorderQuickPhrases(['p2', 'p1']);
    expect(reordered.updatedAt).toBe('2026-12-13T00:00:00.000Z');

    request.mockResolvedValueOnce({ data: {} });
    await client.clearSuggestionHabits();
    expect(request).toHaveBeenCalledWith({
      method: 'POST',
      path: '/local/suggestions/habits/clear',
      body: {},
    });

    rpc.mockResolvedValueOnce({ ok: true, agentId: 'bot-1', entry: { id: 'e1', kind: 'message' }, rerun: true, branchedIds: ['e2'] });
    await client.editMessage('bot-1', 'e1', 'Edited text', true);
    expect(rpc).toHaveBeenCalledWith('editMessage', {
      agentId: 'bot-1',
      entryId: 'e1',
      content: 'Edited text',
      rerun: true,
    });

    rpc.mockResolvedValueOnce({ ok: true, accepted: true, agentId: 'bot-1', branchedIds: ['e2'] });
    await client.regenerateMessage('bot-1', 'e2');
    expect(rpc).toHaveBeenCalledWith('regenerateMessage', { agentId: 'bot-1', entryId: 'e2' });

    rpc.mockResolvedValueOnce({ ok: true, agent: makeMember('b-new', 'Branch'), transcript: [], branchedFrom: { agentId: 'bot-1', entryId: 'e2' } });
    await client.branchConversation('bot-1', 'e2', 'My Branch');
    expect(rpc).toHaveBeenCalledWith('branchConversation', {
      id: 'bot-1',
      toEntryId: 'e2',
      name: 'My Branch',
    });

    request.mockResolvedValueOnce({
      data: {
        ok: true,
        cached: false,
        preview: {
          url: 'https://example.com',
          canonicalUrl: 'https://example.com',
          title: 'Example',
          description: 'Desc',
          siteName: 'Example',
          hostname: 'example.com',
          imageDataUrl: null,
          faviconDataUrl: null,
          fetchedAt: 1,
        },
      },
    });
    const lp = await client.getLinkPreview('https://example.com');
    expect(request).toHaveBeenCalledWith({
      method: 'POST',
      path: '/local/link-preview',
      body: { url: 'https://example.com' },
    });
    expect(lp.preview?.title).toBe('Example');
  });

  it('normalizes both ISO-8601 string and numeric epoch updatedAt in suggestion payloads', async () => {
    expect(normalizeSuggestionUpdatedAt('2026-12-13T10:00:00.000Z')).toBe('2026-12-13T10:00:00.000Z');
    expect(normalizeSuggestionUpdatedAt(1734000000000)).toBe(new Date(1734000000000).toISOString());
    expect(normalizeSuggestionUpdatedAt(1734000000)).toBe(new Date(1734000000 * 1000).toISOString());
    expect(normalizeSuggestionUpdatedAt(null)).toBeNull();

    const { transport, request } = makeMockTransport();
    const client = new RokBotApi(transport);
    request.mockResolvedValueOnce({
      data: {
        enabled: true,
        aiEnabled: true,
        completionEnabled: true,
        learningEnabled: true,
        localCompletionEnabled: false,
        quickPhrases: [],
        updatedAt: 1734000000000,
      },
    });
    const settings = await client.getSuggestionsSettings();
    expect(settings.updatedAt).toBe(new Date(1734000000000).toISOString());
  });
});

describe('LivingAvatar & avatar-shapes R7 parity', () => {
  it('keeps official style distinct from orb and supports all 20 picker shapes + 12 canonical colors', () => {
    expect(resolveAvatarStyle('official')).toBe('official');
    expect(resolveAvatarStyle('OFFICIAL')).toBe('official');
    expect(resolveAvatarStyle('chassis')).toBe('chassis');

    const expected20: OrganicAvatarShapeId[] = [
      'blob',
      'cloud',
      'square',
      'sparkle',
      'clover',
      'heart',
      'flower',
      'teardrop',
      'tablet',
      'wedge',
      'house',
      'star',
      'hex',
      'squircle',
      'pebble',
      'shield',
      'gem',
      'dome',
      'leaf',
      'egg',
    ];
    expect(PICKER_AVATAR_SHAPES).toHaveLength(20);
    expect(ALL_AVATAR_SHAPES).toHaveLength(21);
    const pickerPaths = new Set(PICKER_AVATAR_SHAPES.map((s) => s.path));
    expect(pickerPaths.size).toBe(20);
    for (const id of [...expected20, 'tile' as OrganicAvatarShapeId]) {
      const resolved = resolveAvatarShape(id);
      expect(resolved?.id).toBe(id);
      expect(getAvatarShapePath(id)).toBe(AVATAR_SHAPE_PATHS[id]);
    }
    expect(resolveAvatarShape('squircle')?.id).toBe('squircle');
    expect(resolveAvatarShape('pebble')?.id).toBe('pebble');
    expect(resolveAvatarShape('rounded')?.id).toBe('tile');
    // Distinct silhouettes for previously collapsed shapes
    expect(AVATAR_SHAPE_PATHS.clover).not.toBe(AVATAR_SHAPE_PATHS.cloud);
    expect(AVATAR_SHAPE_PATHS.sparkle).not.toBe(AVATAR_SHAPE_PATHS.star);
    expect(AVATAR_SHAPE_PATHS.flower).not.toBe(AVATAR_SHAPE_PATHS.star);
    expect(AVATAR_SHAPE_PATHS.tablet).not.toBe(AVATAR_SHAPE_PATHS.tile);
    expect(AVATAR_SHAPE_PATHS.teardrop).not.toBe(AVATAR_SHAPE_PATHS.blob);

    // 12 canonical named colors + Tailwind hex compat
    expect(Object.keys(CANONICAL_AVATAR_COLORS)).toHaveLength(12);
    for (const [name, hex] of Object.entries(CANONICAL_AVATAR_COLORS)) {
      expect(resolveAvatarColorHex(name)).toBe(hex);
    }
    expect(resolveAvatarColorHex('#2563eb')).toBe('#2563EB');
    expect(resolveAvatarColorHex('#0f8')).toBe('#00FF88');
    expect(resolveAvatarColorHex('#1084fecc')).toBe('#1084FE');
  });

  it('renders custom avatarUrl/avatarDataUrl BEFORE 2x2 group mosaic and falls back to mosaic on error', () => {
    const members = [makeMember('m1', 'A'), makeMember('m2', 'B')];
    render(
      <RokBotLivingAvatar
        id="grp-custom"
        name="Design Group"
        isGroup
        memberAgents={members}
        avatarStyle="official"
        avatarShape="clover"
        avatarDataUrl="data:image/png;base64,iVBORw0KGgo="
        size={48}
      />,
    );

    expect(screen.getByTestId('group-avatar-custom-grp-custom')).toBeInTheDocument();
    expect(screen.queryByTestId('group-avatar-grp-custom')).not.toBeInTheDocument();
    const img = screen.getByAltText('Design Group');
    expect(img).toBeInTheDocument();

    // If custom image fails to load, gracefully falls back to 2x2 group mosaic
    fireEvent.error(img);
    expect(screen.getByTestId('group-avatar-grp-custom')).toBeInTheDocument();
  });

  it('renders Grok Bot style WITHOUT orbital star dot, matches Fluid Orb flat fill, and deduplicates identical toasts', () => {
    const officialMeta = BOT_AVATAR_STYLES.find((s) => s.id === 'official');
    expect(officialMeta?.nameZh).toBe('Grok Bot 样式');
    expect(officialMeta?.nameEn).toBe('Grok Bot Style');
    expect(officialMeta?.nameZh).not.toContain('官方原版');

    const { container } = render(
      <RokBotLivingAvatar
        id="bot-official"
        name="Official Bot"
        avatarStyle="official"
        avatarColor="#1084FE"
        size={48}
      />,
    );
    const { container: orbContainer } = render(
      <RokBotLivingAvatar
        id="bot-orb"
        name="Orb Bot"
        avatarStyle="orb"
        avatarColor="#1084FE"
        size={48}
      />,
    );
    expect(container.querySelector('.rok-orb-satellite')).toBeNull();
    expect(container.querySelector('path[fill="#1084FE"]')).toBeTruthy();
    expect(orbContainer.querySelector('path[fill="#1084FE"]')).toBeTruthy();
    expect(orbContainer.querySelector('.rok-orb-core-drift')).toBeNull();
    expect(orbContainer.querySelector('.rok-orb-specular')).toBeNull();

    useUiStore.setState({ toasts: [] });
    useUiStore.getState().pushToast('Bot 图标风格已更新', 'success');
    useUiStore.getState().pushToast('Bot 图标风格已更新', 'success');
    expect(useUiStore.getState().toasts).toHaveLength(1);
    useUiStore.setState({ toasts: [] });
  });

  it('extracts memory from broadened XML tags, markdown headings, and tagged items', () => {
    expect(
      extractMemoryFromContextItems([
        { category: 'system', content: '<user_memory source="disk">Prefers TypeScript</user_memory>' },
      ]),
    ).toContain('Prefers TypeScript');
    expect(
      extractMemoryFromContextItems([
        { category: 'developer', content: '## Shared User Memory\nLives in Shanghai\n\n## Tools\nRead' },
      ]),
    ).toContain('Lives in Shanghai');
    expect(
      extractMemoryFromContextItems([
        { category: 'system', content: '## 用户画像\n喜欢简洁回复' },
      ]),
    ).toContain('喜欢简洁回复');
  });

  it('shows hover preview card for links without default Globe icon and renders real favicon when present', async () => {
    const previewSpy = vi.spyOn(api, 'getLinkPreview').mockResolvedValue({
      ok: true,
      cached: false,
      preview: {
        url: 'https://example-docs.dev/guide',
        canonicalUrl: 'https://example-docs.dev/guide',
        title: 'Example Docs Guide',
        description: 'Clear documentation for developers',
        siteName: 'Example Docs',
        hostname: 'example-docs.dev',
        imageDataUrl: null,
        faviconDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
        fetchedAt: Date.now(),
      },
    });
    try {
      render(<MarkdownContent content="[Docs](https://example-docs.dev/guide)" />);
      const link = screen.getByRole('link', { name: /Docs/i });
      fireEvent.mouseEnter(link);
      await waitFor(() => {
        expect(screen.getByTestId('link-hover-preview-card')).toBeInTheDocument();
      });
      expect(screen.getByText('Example Docs Guide')).toBeInTheDocument();
      expect(screen.getByTestId('link-hover-favicon')).toBeInTheDocument();
      expect(screen.getByTestId('link-inline-favicon')).toBeInTheDocument();
    } finally {
      previewSpy.mockRestore();
    }
  });

  it('persists official Grok Bot style to Host settings and agents without reverting to orb', async () => {
    const bot = {
      id: 'bot-off-1',
      name: 'Grok Tester',
      title: '',
      description: '',
      avatarStyle: 'orb',
      isGroup: false,
      createdAtMs: 1000,
      updatedAtMs: 1000,
    } as AgentSummary;

    useUiStore.setState({ defaultBotAvatarStyle: 'orb', toasts: [] });
    useRosterStore.setState({ agents: [bot], selectedAgentId: bot.id });
    const prevHostSettings = useSessionStore.getState().hostSettings;
    useSessionStore.setState({
      hostSettings: { ...prevHostSettings, defaultBotAvatarStyle: 'orb' },
    });

    const setSettingsSpy = vi
      .spyOn(api, 'setHostSettings')
      .mockResolvedValue({ ...prevHostSettings, defaultBotAvatarStyle: 'official' });
    const setStyleSpy = vi
      .spyOn(api, 'setAgentAvatarStyle')
      .mockResolvedValue({ ...bot, avatarStyle: 'official' } as AgentSummary);

    render(<AppearanceSettingsPanel />);
    fireEvent.click(screen.getByTestId('general-bot-style-official'));

    await waitFor(() => {
      expect(setSettingsSpy).toHaveBeenCalledWith({ defaultBotAvatarStyle: 'official' });
      expect(setStyleSpy).toHaveBeenCalledWith('bot-off-1', 'official');
    });

    expect(useUiStore.getState().defaultBotAvatarStyle).toBe('official');
    expect(useRosterStore.getState().agents[0]?.avatarStyle).toBe('official');
  });
});
