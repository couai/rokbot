import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  damerauLevenshtein,
  findFuzzyHighlightRanges,
  fuzzyScoreFields,
  fuzzyScoreTerm,
} from '@/lib/fuzzy-search';
import {
  searchSettingsItems,
  type SettingsSearchContext,
} from '@/lib/settings-search';
import { SearchDialog } from '@/components/workspace/SearchDialog';
import { SettingsModal } from '@/components/settings/SettingsModal';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

const ADMIN_DESKTOP_CTX: SettingsSearchContext = {
  isMember: false,
  isAdmin: true,
  isDesktop: true,
  codingWorkbenchEnabled: true,
};

const MEMBER_WEB_CTX: SettingsSearchContext = {
  isMember: true,
  isAdmin: false,
  isDesktop: false,
  codingWorkbenchEnabled: false,
};

describe('fuzzy-search core scoring & highlights', () => {
  it('ranks exact > prefix > word-boundary > substring > subsequence > typo', () => {
    const exact = fuzzyScoreTerm('Time zone', 'time zone');
    const prefix = fuzzyScoreTerm('Time zone settings', 'time');
    const boundary = fuzzyScoreTerm('Set time zone', 'zone');
    const sub = fuzzyScoreTerm('Mytimezone', 'zone');
    const compact = fuzzyScoreTerm('Time zone', 'timezone');
    const acronym = fuzzyScoreTerm('Time Zone', 'tz');
    const typo = fuzzyScoreTerm('Notification', 'notfication');

    expect(exact).toBeGreaterThan(prefix);
    expect(prefix).toBeGreaterThan(boundary);
    expect(boundary).toBeGreaterThan(sub);
    expect(compact).toBeGreaterThan(acronym);
    expect(acronym).toBeGreaterThan(0);
    expect(typo).toBeGreaterThan(0);
    expect(damerauLevenshtein('tehme', 'theme', 1)).toBe(1);
    expect(fuzzyScoreTerm('Appearance', 'zzz-no-hit')).toBe(0);
  });

  it('supports CJK subsequences and space-insensitive matching', () => {
    expect(fuzzyScoreTerm('开启流式回答', '流回答')).toBeGreaterThan(0);
    expect(fuzzyScoreTerm('免打扰时段', '免打时')).toBeGreaterThan(0);
    expect(fuzzyScoreTerm('自动审查', '自审查')).toBeGreaterThan(0);
    expect(fuzzyScoreTerm('开机自动启动', '开自启')).toBeGreaterThan(0);
    expect(fuzzyScoreTerm('在聊天中使用 Bot 主题色', 'bot主题色')).toBeGreaterThan(0);
  });

  it('returns clean merged highlight ranges for exact and subsequence matches', () => {
    const exactRanges = findFuzzyHighlightRanges('Time zone', 'zone');
    expect(exactRanges).toEqual([[5, 8]]);

    const subRanges = findFuzzyHighlightRanges('开启流式回答', '流回答');
    expect(subRanges).toEqual([
      [2, 2],
      [4, 5],
    ]);

    expect(findFuzzyHighlightRanges('Appearance', 'zzz')).toEqual([]);
  });

  it('awards primary-title bonus in fuzzyScoreFields', () => {
    const inTitle = fuzzyScoreFields(
      [
        { text: 'Dark theme', weight: 4 },
        { text: 'General options', weight: 1 },
      ],
      'dark',
    );
    const onlyInDesc = fuzzyScoreFields(
      [
        { text: 'General options', weight: 4 },
        { text: 'Dark theme', weight: 1 },
      ],
      'dark',
    );
    expect(inTitle).toBeGreaterThan(onlyInDesc);
  });
});

describe('settings-search catalog & visibility gating', () => {
  it('matches fuzzy English typos, acronyms, CJK subsequences, and pinyin aliases', () => {
    expect(searchSettingsItems('tehme', ADMIN_DESKTOP_CTX, 'en').some((h) => h.entry.id === 'appearance.theme')).toBe(true);
    expect(searchSettingsItems('notfication', ADMIN_DESKTOP_CTX, 'en').some((h) => h.entry.section === 'notifications')).toBe(true);
    expect(searchSettingsItems('langauge', ADMIN_DESKTOP_CTX, 'en').some((h) => h.entry.id === 'appearance.language')).toBe(true);
    expect(searchSettingsItems('streming', ADMIN_DESKTOP_CTX, 'en').some((h) => h.entry.id === 'suggestions.streaming')).toBe(true);

    expect(searchSettingsItems('tmzn', ADMIN_DESKTOP_CTX, 'en').some((h) => h.entry.id === 'account.timezone')).toBe(true);
    expect(searchSettingsItems('drkmd', ADMIN_DESKTOP_CTX, 'en').some((h) => h.entry.id === 'appearance.theme')).toBe(true);
    expect(searchSettingsItems('hwac', ADMIN_DESKTOP_CTX, 'en').some((h) => h.entry.id === 'account.hw-accel')).toBe(true);
    expect(searchSettingsItems('autoreview', ADMIN_DESKTOP_CTX, 'en').some((h) => h.entry.section === 'autoreview')).toBe(true);

    expect(searchSettingsItems('流回答', ADMIN_DESKTOP_CTX, 'zh').some((h) => h.entry.id === 'suggestions.streaming')).toBe(true);
    expect(searchSettingsItems('免打时', ADMIN_DESKTOP_CTX, 'zh').some((h) => h.entry.id === 'proactive.quiet-hours')).toBe(true);
    expect(searchSettingsItems('自审查', ADMIN_DESKTOP_CTX, 'zh').some((h) => h.entry.section === 'autoreview')).toBe(true);
    expect(searchSettingsItems('开自启', ADMIN_DESKTOP_CTX, 'zh').some((h) => h.entry.id === 'account.open-at-login')).toBe(true);

    expect(searchSettingsItems('zhuti', ADMIN_DESKTOP_CTX, 'zh').some((h) => h.entry.id === 'appearance.theme')).toBe(true);
    expect(searchSettingsItems('shiqu', ADMIN_DESKTOP_CTX, 'zh').some((h) => h.entry.id === 'account.timezone')).toBe(true);
    expect(searchSettingsItems('miyao', ADMIN_DESKTOP_CTX, 'zh').some((h) => h.entry.section === 'vault')).toBe(true);
    expect(searchSettingsItems('tishiyin', ADMIN_DESKTOP_CTX, 'zh').some((h) => h.entry.id === 'notifications.sounds')).toBe(true);

    expect(searchSettingsItems('zzz-no-hit-xyz', ADMIN_DESKTOP_CTX, 'zh')).toEqual([]);
  });

  it('enforces Admin vs Member, Web vs Desktop, and plugin gating', () => {
    const memberWeb = searchSettingsItems('', MEMBER_WEB_CTX, 'zh').map((h) => h.entry.id);
    expect(memberWeb).not.toContain('models');
    expect(memberWeb).not.toContain('autoreview');
    expect(memberWeb).not.toContain('migrate');
    expect(memberWeb).not.toContain('diagnostics');
    expect(memberWeb).not.toContain('connectors');
    expect(memberWeb).not.toContain('coding-workbench');
    expect(memberWeb).not.toContain('computers');
    expect(memberWeb).toContain('vault');
    expect(memberWeb).toContain('appearance');

    // Desktop-only items hidden on Web
    expect(searchSettingsItems('开自启', MEMBER_WEB_CTX, 'zh')).toEqual([]);
    expect(searchSettingsItems('hwac', MEMBER_WEB_CTX, 'en')).toEqual([]);

    // Admin-only items hidden for non-admin
    expect(searchSettingsItems('高危命令', { ...ADMIN_DESKTOP_CTX, isAdmin: false }, 'zh').some((h) => h.entry.id === 'autoreview.high-risk')).toBe(false);
    expect(searchSettingsItems('高危命令', ADMIN_DESKTOP_CTX, 'zh').some((h) => h.entry.id === 'autoreview.high-risk')).toBe(true);

    // Hardcoded coding-workbench settings section has been removed in favor of plugin workbench
    expect(searchSettingsItems('codex', { ...ADMIN_DESKTOP_CTX, codingWorkbenchEnabled: false }, 'en').some((h) => h.entry.id === 'coding-workbench')).toBe(false);
    expect(searchSettingsItems('codex', ADMIN_DESKTOP_CTX, 'en').some((h) => h.entry.id === 'coding-workbench')).toBe(false);
  });
});

describe('SearchDialog + SettingsModal fuzzy jump integration', () => {
  beforeEach(() => {
    useSessionStore.setState({
      lang: 'zh',
      authenticated: true,
      activeAccount: {
        id: 'acc-1',
        label: 'Local Host',
        gatewayUrl: 'http://localhost:18990',
        deviceId: 'dev-1',
        user: { id: 'u-1', username: 'admin', displayName: 'Admin', role: 'admin' },
      } as never,
    });
    useRosterStore.setState({ agents: [], selectedAgentId: null });
    useUiStore.setState({
      searchOpen: true,
      settingsOpen: false,
      settingsSection: 'account',
      settingsHighlightId: null,
      settingsHighlightSeq: 0,
    });
    vi.spyOn(api, 'searchMessages').mockResolvedValue({ ok: true, bots: [], matches: [], items: [] });
    vi.spyOn(api, 'searchMedia').mockResolvedValue({ items: [] });
    vi.spyOn(api, 'getSuggestionsSettings').mockResolvedValue({
      enabled: true,
      aiEnabled: true,
      completionEnabled: true,
      localCompletionEnabled: true,
      learningEnabled: true,
      quickPhrases: [],
    } as never);
    vi.spyOn(api, 'getPluginRuntime').mockResolvedValue({
      enabledPlugins: [],
      slots: [],
      workbenchTabs: [],
    } as never);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('shows fuzzy Settings matches in All tab & Settings tab and jumps + highlights target item', async () => {
    const scrollIntoViewMock = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewMock;

    render(
      <>
        <SearchDialog />
        <SettingsModal />
      </>,
    );

    expect(screen.getByTestId('search-tab-settings')).toBeInTheDocument();

    const input = screen.getByTestId('search-dialog-input');
    await userEvent.type(input, '流回答');

    await waitFor(() => {
      expect(screen.getByTestId('search-all-settings-section')).toBeInTheDocument();
      expect(screen.getByTestId('search-setting-hit-suggestions.streaming')).toBeInTheDocument();
    });

    // Click the setting hit -> closes SearchDialog, opens SettingsModal on suggestions, highlights streaming card
    await userEvent.click(screen.getByTestId('search-setting-hit-suggestions.streaming'));

    await waitFor(() => {
      expect(useUiStore.getState().searchOpen).toBe(false);
      expect(useUiStore.getState().settingsOpen).toBe(true);
      expect(useUiStore.getState().settingsSection).toBe('suggestions');
      const target = document.querySelector('[data-setting-item-id="suggestions.streaming"]');
      expect(target).not.toBeNull();
      expect(target?.getAttribute('data-setting-highlighted')).toBe('true');
    });
    expect(scrollIntoViewMock).toHaveBeenCalled();

    // Test Settings tab empty query & Enter keyboard activation
    fireEvent.click(screen.getByTestId('settings-close-btn'));
    useUiStore.setState({ searchOpen: true });
    await waitFor(() => expect(screen.getByTestId('search-tab-settings')).toBeInTheDocument());
    await userEvent.click(screen.getByTestId('search-tab-settings'));
    await userEvent.click(screen.getByTestId('search-clear-btn'));
    expect(screen.getByTestId('search-settings-section')).toBeInTheDocument();
    expect(screen.getByTestId('search-setting-hit-appearance')).toBeInTheDocument();

    const input2 = screen.getByTestId('search-dialog-input');
    await userEvent.type(input2, 'zhuti');
    await waitFor(() => {
      expect(screen.getByTestId('search-setting-hit-appearance.theme')).toBeInTheDocument();
    });
    fireEvent.keyDown(input2, { key: 'Enter' });

    await waitFor(() => {
      expect(useUiStore.getState().settingsOpen).toBe(true);
      expect(useUiStore.getState().settingsSection).toBe('appearance');
    });
  });

  it('shows empty state in Settings tab for unmatched noise query', async () => {
    render(<SearchDialog />);
    await userEvent.click(screen.getByTestId('search-tab-settings'));
    await userEvent.type(screen.getByTestId('search-dialog-input'), 'zzz-no-hit-xyz');
    expect(screen.getByTestId('search-settings-section')).toHaveTextContent('未找到匹配的设置项');
  });
});
