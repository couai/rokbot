import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary, ModelRoutingConfig, UsageReportResponse } from '@rokbot/protocol';
import { GOLDEN_MODEL_ROUTING, GOLDEN_USAGE_REPORT } from '@rokbot/protocol/fixtures';
import { ChatPane } from '@/components/chat/ChatPane';
import { Composer } from '@/components/chat/Composer';
import { LightboxModal } from '@/components/chat/LightboxModal';
import {
  MarkdownContent,
  normalizeCodeLanguage,
  normalizeStreamingMarkdown,
} from '@/components/chat/MarkdownContent';
import { TranscriptEntryCard } from '@/components/chat/TranscriptEntryCard';
import { RokBotLivingAvatar } from '@/components/common/LivingAvatar';
import { RokBotLivingLogo } from '@/components/common/LivingLogo';
import { AccountSwitcherModal } from '@/components/common/AccountSwitcherModal';
import { OnboardingTour } from '@/components/common/OnboardingTour';
import { RokBotSwitch } from '@/components/common/RokBotSwitch';
import { BotDetailPanel } from '@/components/detail/BotDetailPanel';
import { LoginPage } from '@/components/login/LoginPage';
import { PluginMarketplacePanel } from '@/components/plugins/PluginMarketplacePanel';
import {
  PluginSlotRenderer,
  resetAppliedPluginThemeTokensForTesting,
} from '@/components/plugins/PluginSlotRenderer';
import { PluginStudioModal } from '@/components/plugins/PluginStudioModal';
import { SettingsModal } from '@/components/settings/SettingsModal';
import { ModelsSettingsPanel } from '@/components/settings/SettingsPanelsA';
import { ConnectorsModal } from '@/components/workspace/ConnectorsModal';
import { NewGroupDialog } from '@/components/workspace/NewGroupDialog';
import { Sidebar } from '@/components/workspace/Sidebar';
import { WorkspacePage } from '@/components/workspace/WorkspacePage';
import { useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import {
  dedupeAccountsByHostAndUser,
  readSavedAccountsFromStorage,
  SAVED_ACCOUNTS_STORAGE_KEY,
  useSessionStore,
} from '@/stores/session-store';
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
    lastEntry: { kind: 'text', text: 'Latest reply' },
    lastMessageId: null,
    lastMessagePreview: 'Latest reply',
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

describe('UI components', () => {
  beforeEach(() => {
    localStorage.clear();
    useSessionStore.setState({
      initialized: true,
      authenticated: false,
      accounts: [],
      activeAccount: {
        id: 'acc-admin',
        gatewayUrl: 'http://127.0.0.1:18990',
        deviceId: 'dev-1',
        label: 'Admin',
        pairedAt: 1,
        user: { id: 'u1', username: 'admin', displayName: 'Admin', role: 'admin' },
      },
      lang: 'zh',
      appearance: 'light',
      hostSettings: { pinnedAgentIds: [], sidebarSections: [], notifications: { isEnabled: false } },
    });
  });

  it('renders password-only LoginPage with theme toggle, password visibility, and zero pairing-code UI', async () => {
    const pairSpy = vi.fn().mockResolvedValue({
      id: 'h1',
      gatewayUrl: 'http://127.0.0.1:18081',
      deviceId: 'd1',
      label: 'Host',
      pairedAt: 1,
    });
    useSessionStore.setState({ pair: pairSpy });

    render(<LoginPage />);
    expect(screen.getByTestId('login-page')).toBeInTheDocument();
    expect(screen.getByTestId('welcome-ambient-glow').className).toContain('z-0');
    expect(screen.getByTestId('welcome-mascots-layer').className).toContain('z-10');
    expect(screen.queryByTestId('login-code-input')).not.toBeInTheDocument();
    expect(screen.queryByTestId('login-mode-code')).not.toBeInTheDocument();
    expect(screen.queryByTestId('login-mode-pairing-key')).not.toBeInTheDocument();
    expect(screen.queryByTestId('login-pairing-key-input')).not.toBeInTheDocument();
    expect(screen.queryByTestId('login-health-pill')).not.toBeInTheDocument();
    expect(screen.queryByTestId('login-tailcat-checkbox')).not.toBeInTheDocument();

    const userInput = screen.getByTestId('login-username-input') as HTMLInputElement;
    const passInput = screen.getByTestId('login-password-input') as HTMLInputElement;
    expect(passInput.type).toBe('password');
    await userEvent.click(screen.getByTestId('login-password-toggle'));
    expect(passInput.type).toBe('text');

    await userEvent.type(userInput, 'alice');
    await userEvent.type(passInput, 'secret123');
    await userEvent.click(screen.getByTestId('login-submit-btn'));

    expect(pairSpy).toHaveBeenCalledWith({
      gatewayUrl: window.location.origin,
      username: 'alice',
      password: 'secret123',
      preferTailcat: false,
    });

    await userEvent.click(screen.getByTestId('login-theme-btn'));
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
  });

  it('renders Sidebar 4 collapsible groups and enforces max 6 bots in NewGroupDialog', async () => {
    const bots = Array.from({ length: 7 }, (_, i) =>
      makeAgent(`bot-${i + 1}`, `Bot ${i + 1}`, {
        pendingAction: i === 0 ? { kind: 'approval', since: 1, entryId: 'e1' } : undefined,
        isRunning: i === 1,
        hasUnread: i === 2,
      }),
    );

    useRosterStore.setState({
      agents: bots,
      selectedAgentId: 'bot-1',
      listArrangement: 'lastMessage',
      collapsedSections: { pending: false, running: false, unread: false, read: false, custom: {} },
      draftPreviews: { 'bot-4': 'unsent note' },
    });
    useUiStore.setState({ newGroupOpen: true, notificationsOpen: false, toasts: [] });

    render(
      <>
        <Sidebar />
        <NewGroupDialog />
      </>,
    );

    const bellBtn = screen.getByTestId('sidebar-notifications-btn');
    expect(bellBtn).toHaveAttribute('data-arrangement', 'lastMessage');
    expect(bellBtn).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('sidebar-group-pending')).toBeInTheDocument();
    expect(screen.getByTestId('sidebar-group-running')).toBeInTheDocument();
    expect(screen.getByTestId('sidebar-group-unread')).toBeInTheDocument();
    expect(screen.getByTestId('sidebar-group-read')).toBeInTheDocument();
    expect(screen.getByTestId('sidebar-unread-dot-bot-3')).toBeInTheDocument();

    // Collapse read section -> shows count badge
    await userEvent.click(screen.getByTestId('sidebar-group-toggle-read'));
    expect(screen.getByTestId('sidebar-group-toggle-read')).toHaveTextContent('已读 · 4');

    // Single click on Bell toggles BOT grouping ('official') arrangement & persists in localStorage
    await userEvent.click(bellBtn);
    expect(bellBtn).toHaveAttribute('data-arrangement', 'official');
    expect(bellBtn).toHaveAttribute('aria-pressed', 'false');
    expect(localStorage.getItem('rokbot.listArrangement')).toBe('official');
    expect(screen.getByTestId('sidebar-official-groups')).toBeInTheDocument();
    expect(screen.queryByTestId('sidebar-group-pending')).not.toBeInTheDocument();
    expect(useUiStore.getState().toasts.some((t) => t.message === '会话列表：默认 BOT 分组')).toBe(true);

    // Single click again restores grouped ('lastMessage') arrangement
    await userEvent.click(bellBtn);
    expect(bellBtn).toHaveAttribute('data-arrangement', 'lastMessage');
    expect(localStorage.getItem('rokbot.listArrangement')).toBe('lastMessage');
    expect(screen.getByTestId('sidebar-group-pending')).toBeInTheDocument();
    expect(
      useUiStore
        .getState()
        .toasts.some((t) => t.message === '会话列表：待处理 → 进行中 → 未读 → 已读，按最后消息排序'),
    ).toBe(true);

    // Right-click on Bell opens opaque context menu with Mark all read + Notifications
    fireEvent.contextMenu(bellBtn);
    fireEvent.click(await screen.findByTestId('sidebar-bell-open-notifications'));
    expect(useUiStore.getState().notificationsOpen).toBe(true);
    useUiStore.setState({ notificationsOpen: false });

    // Shift+click on Bell also opens NotificationsDrawer without toggling arrangement
    fireEvent.click(bellBtn, { shiftKey: true });
    expect(useUiStore.getState().notificationsOpen).toBe(true);
    expect(bellBtn).toHaveAttribute('data-arrangement', 'lastMessage');

    // Try selecting 7 bots in NewGroupDialog -> capped at 6/6
    for (let i = 1; i <= 7; i += 1) {
      await userEvent.click(screen.getByTestId(`new-group-member-bot-${i}`));
    }
    expect(screen.getByTestId('new-group-count')).toHaveTextContent('6/6');
  });

  it('renders approval card with countdown + actions and handles resolveApproval', async () => {
    const resolveSpy = vi.spyOn(useChatStore.getState(), 'resolveApproval').mockResolvedValue();

    render(
      <TranscriptEntryCard
        agentId="bot-1"
        allEntries={[]}
        allImages={[]}
        showAuthorHeader={false}
        onOpenToolDrawer={() => {}}
        item={{
          kind: 'entry',
          entry: {
            id: 'apr-1',
            kind: 'approval',
            requestId: 'req-1',
            approvalType: 'auto-review-approval',
            status: 'pending',
            title: 'Your Desktop',
            subtitle: 'Use your desktop',
            command: 'git push origin main',
            expiresAtMs: Date.now() + 125_000,
            timestampMs: Date.now(),
          },
        }}
      />,
    );

    expect(screen.getByTestId('approval-card-apr-1')).toBeInTheDocument();
    expect(screen.getByTestId('approval-countdown-apr-1')).toBeInTheDocument();

    await userEvent.click(screen.getByTestId('approval-allow-apr-1'));
    expect(resolveSpy).toHaveBeenCalledWith('bot-1', 'apr-1', 'auto-review-approval', 'allow-once', 'req-1');
    resolveSpy.mockRestore();
  });

  it('renders Composer with suggestions, send<->stop switch, and @ / menus', async () => {
    const sugSpy = vi.spyOn(api, 'getSuggestions').mockResolvedValue({
      enabled: true,
      aiEnabled: true,
      quickPhrases: [{ id: 'q1', text: '总结一下' }],
      aiSuggestions: ['下一步怎么做？'],
      frequentSuggestions: [],
      completionCandidates: [],
      learningEnabled: false,
      localCompletionEnabled: false,
      suggestions: ['总结一下'],
      items: [],
      source: 'model',
      cached: false,
      lang: 'zh',
      agentId: 'bot-1',
      requestId: 'req-1',
      historyId: 'hist-1',
    });
    const plugSpy = vi.spyOn(api, 'listPlugins').mockResolvedValue({
      ok: true,
      machines: [
        {
          machineId: 'm1',
          hostname: 'local',
          platform: 'darwin',
          connected: true,
          plugins: [{ id: 'github', name: 'GitHub', description: 'PRs', version: '1.0', enabled: true, running: true, hasUi: false }],
        },
      ],
    });
    const compSpy = vi.spyOn(api, 'getInlineCompletion').mockResolvedValue({
      enabled: false,
      text: '',
      completion: '',
      source: 'disabled',
      cached: false,
    });

    const bot = makeAgent('bot-1', 'Coder', { isRunning: true });
    useRosterStore.setState({ agents: [bot, makeAgent('bot-2', 'Reviewer')] });

    render(<Composer agent={bot} />);

    // Running + empty -> Stop button visible; focus composer to surface focus-gated suggestions
    expect(screen.getByTestId('composer-stop-btn')).toBeInTheDocument();
    const input = screen.getByTestId('composer-input');
    fireEvent.focus(input);
    await waitFor(() => expect(screen.getByText('总结一下')).toBeInTheDocument());

    // Typing `@` shows mention menu; Stop remains accessible while typing during isRunning
    fireEvent.change(input, { target: { value: '@Rev' } });
    expect(screen.getByTestId('composer-mention-menu')).toBeInTheDocument();
    expect(screen.getByTestId('composer-send-btn')).toBeInTheDocument();
    expect(screen.getByTestId('composer-stop-btn')).toBeInTheDocument();

    // Typing `/` shows plugin slash menu
    fireEvent.change(input, { target: { value: '/git' } });
    expect(screen.getByTestId('composer-slash-menu')).toBeInTheDocument();

    // Idle + empty -> shows ONLY mic dictation button (no composer-voice-wave-btn)
    fireEvent.change(input, { target: { value: '' } });
    const idleBot = makeAgent('bot-idle', 'IdleBot', { isRunning: false });
    useUiStore.setState({ voiceCallAgentId: null });
    render(<Composer agent={idleBot} />);
    expect(screen.getByTestId('composer-mic-btn')).toBeInTheDocument();
    expect(screen.queryByTestId('composer-voice-wave-btn')).not.toBeInTheDocument();

    sugSpy.mockRestore();
    plugSpy.mockRestore();
    compSpy.mockRestore();
  });

  it('renders 2-pane SettingsModal with General style chooser, 6 scenario routes, usage SVG chart, 5 sounds, and Computers', async () => {
    const modelCfg: ModelRoutingConfig = {
      ...(GOLDEN_MODEL_ROUTING.config as ModelRoutingConfig),
    };
    const modelSpy = vi.spyOn(api, 'getModelConfig').mockResolvedValue({
      ok: true,
      config: modelCfg,
      configured: true,
      needsModel: false,
      reload: { revision: '1', status: 'applied', error: null, updatedAt: new Date().toISOString() },
      canConfigureModel: true,
    });
    const usageSpy = vi
      .spyOn(api, 'getUsageReport')
      .mockResolvedValue(GOLDEN_USAGE_REPORT as UsageReportResponse);
    const compSpy = vi
      .spyOn(api, 'getComputers')
      .mockResolvedValue({ available: true, computers: [] });

    useUiStore.setState({ settingsOpen: true, settingsSection: 'account' });

    render(<SettingsModal />);
    const prefGroup = screen.getByTestId('settings-group-preferences');
    const prefButtons = Array.from(prefGroup.querySelectorAll('button[data-testid^="settings-nav-"]'));
    expect(prefButtons.map((b) => b.getAttribute('data-testid'))).toEqual([
      'settings-nav-account',
      'settings-nav-appearance',
      'settings-nav-suggestions',
      'settings-nav-proactive',
      'settings-nav-notifications',
    ]);

    await userEvent.click(screen.getByTestId('settings-nav-appearance'));
    expect(screen.getByTestId('general-bot-style-grid')).toBeInTheDocument();
    expect(screen.getByTestId('settings-list-arrangement-switch')).toBeInTheDocument();
    expect(screen.getByTestId('appearance-preview-card-light')).toBeInTheDocument();

    await userEvent.click(screen.getByTestId('settings-nav-suggestions'));
    expect(screen.getByTestId('settings-streaming-replies-switch')).toBeInTheDocument();

    await userEvent.click(screen.getByTestId('settings-nav-models'));
    await waitFor(() => expect(screen.getByTestId('models-scenario-routes')).toBeInTheDocument());
    expect(screen.getByTestId('scenario-route-suggestions')).toBeInTheDocument();
    expect(screen.getByTestId('scenario-route-summarization')).toBeInTheDocument();
    expect(screen.getByTestId('scenario-route-memoryExtraction')).toBeInTheDocument();
    expect(screen.getByTestId('scenario-route-autoReview')).toBeInTheDocument();
    expect(screen.getByTestId('scenario-route-decisionGate')).toBeInTheDocument();
    expect(screen.getByTestId('scenario-route-subagent')).toBeInTheDocument();
    expect(screen.getByTestId('scenario-route-automation')).toBeInTheDocument();
    expect(screen.getByTestId('scenario-route-voiceCall')).toBeInTheDocument();

    await userEvent.click(screen.getByTestId('settings-nav-usage'));
    await waitFor(() => expect(screen.getByTestId('usage-svg-chart')).toBeInTheDocument());

    await userEvent.click(screen.getByTestId('settings-nav-notifications'));
    expect(screen.getByTestId('settings-sounds-list')).toBeInTheDocument();
    expect(screen.getByTestId('sound-preview-ping-1-open-blip')).toBeInTheDocument();
    expect(screen.getByTestId('sound-preview-ping-5-chime-b')).toBeInTheDocument();

    await userEvent.click(screen.getByTestId('settings-nav-computers'));
    await waitFor(() => expect(screen.getByTestId('settings-panel-computers')).toBeInTheDocument());
    expect(screen.getByTestId('computers-local-tool-perm-select')).toBeInTheDocument();

    modelSpy.mockRestore();
    usageSpy.mockRestore();
    compSpy.mockRestore();
  });

  it('resolves LightboxModal path images via readAttachmentImage, allows index 0 nav, and closes on Escape', async () => {
    const readImgSpy = vi
      .spyOn(api, 'readAttachmentImage')
      .mockResolvedValue({ dataUrl: 'data:image/png;base64,iVBORw0KGgo=' });

    useUiStore.setState({
      lightbox: {
        index: 1,
        images: [
          { id: 'img-0', name: 'first.png', path: '/tmp/a/first.png', src: '' },
          { id: 'img-1', name: 'second.png', path: '/tmp/a/second.png', src: '' },
        ],
      },
    });

    render(<LightboxModal />);
    const dialog = screen.getByRole('dialog');
    expect(dialog).toBeInTheDocument();
    expect(dialog).toHaveTextContent('second.png (2/2)');

    await waitFor(() => expect(readImgSpy).toHaveBeenCalledWith('/tmp/a/second.png'));
    await waitFor(() => {
      const img = screen.getByAltText('second.png') as HTMLImageElement;
      expect(img.src).toContain('data:image/png;base64');
    });

    // Navigate back to index 0
    await userEvent.click(screen.getByTestId('lightbox-prev-btn'));
    expect(screen.getByRole('dialog')).toHaveTextContent('first.png (1/2)');
    await waitFor(() => expect(readImgSpy).toHaveBeenCalledWith('/tmp/a/first.png'));

    // Escape closes LightboxModal
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(useUiStore.getState().lightbox).toBeNull();
    readImgSpy.mockRestore();
  });

  it('renders RokBotSwitch, RokBotLivingLogo, and RokBotLivingAvatar (orb #1 default + 2x2 group)', async () => {
    const onChange = vi.fn();
    render(
      <>
        <RokBotSwitch checked={false} onChange={onChange} testId="unit-switch" />
        <RokBotLivingLogo state="thinking" size={48} />
        <RokBotLivingAvatar id="b1" name="OrbBot" size={40} />
        <RokBotLivingAvatar
          id="g1"
          name="Team"
          isGroup
          memberAgents={[makeAgent('m1', 'A'), makeAgent('m2', 'B'), makeAgent('m3', 'C')]}
          size={40}
        />
      </>,
    );

    const sw = screen.getByTestId('unit-switch');
    expect(sw).toHaveAttribute('aria-checked', 'false');
    await userEvent.click(sw);
    expect(onChange).toHaveBeenCalledWith(true);

    expect(screen.getByTestId('rokbot-living-logo')).toHaveAttribute('data-logo-state', 'thinking');
    const orbAvatar = screen.getByTestId('living-avatar-orb');
    expect(orbAvatar).toBeInTheDocument();
    expect(orbAvatar).toHaveAttribute('data-avatar-shape', 'blob');
    expect(orbAvatar.querySelector('svg')).toHaveAttribute('viewBox', '0 0 100 100');
    expect(orbAvatar.innerHTML).not.toContain('rotate(-24)');
    expect(orbAvatar.innerHTML).not.toContain('rok-living-orbit');
    expect(orbAvatar.innerHTML).toContain('width="12" height="26.4"');
    expect(orbAvatar.innerHTML).not.toContain('rok-orb-core-drift');
    expect(orbAvatar.innerHTML).not.toContain('rok-orb-specular');
    expect(orbAvatar.innerHTML).not.toContain('-orb-fluid');
    expect(orbAvatar.innerHTML).toContain('rok-orb-satellite');
    expect(screen.getByTestId('group-avatar-g1')).toBeInTheDocument();
  });

  it('renders MarkdownContent elevated GFM table card, code block aliases, and streaming fence guard', () => {
    expect(normalizeCodeLanguage('ts')).toBe('typescript');
    expect(normalizeCodeLanguage('py')).toBe('python');
    expect(normalizeStreamingMarkdown('```ts\nconst x = 1', true)).toBe('```ts\nconst x = 1\n```');

    render(
      <MarkdownContent
        content={
          '| Item | Status |\n| --- | --- |\n| Disk | 61% |\n\n```ts\nconst ok = true;\n```'
        }
      />,
    );

    expect(screen.getByTestId('markdown-table-card')).toBeInTheDocument();
    expect(screen.getByTestId('markdown-code-block')).toBeInTheDocument();
  });

  it('renders single-column BotDetailPanel with context compact CTA and model/subpage drill-downs', async () => {
    const bot = makeAgent('bot-1', 'Coder');
    useRosterStore.setState({ agents: [bot], selectedAgentId: 'bot-1' });
    useUiStore.setState({ rightPanelTab: 'detail', rightPanelOpen: true });

    const modelSpy = vi.spyOn(api, 'getModelConfig').mockResolvedValue({
      ok: true,
      config: GOLDEN_MODEL_ROUTING.config as ModelRoutingConfig,
      configured: true,
      needsModel: false,
      reload: { revision: '1', status: 'applied', error: null, updatedAt: new Date().toISOString() },
      canConfigureModel: true,
    });
    const styleSpy = vi.spyOn(api, 'setAgentAvatarStyle').mockResolvedValue({
      ...bot,
      avatarStyle: 'antenna',
    } as AgentSummary);
    const boxSpy = vi.spyOn(api, 'getForeverBoxStatus').mockResolvedValue({
      agentId: 'bot-1',
      state: 'stopped',
      vncUrl: null,
    });
    const ctxSpy = vi.spyOn(api, 'getContextDetail').mockResolvedValue({
      agentId: 'bot-1',
      usedTokens: 12000,
      remainingTokens: 116000,
      contextWindowTokens: 128000,
    });
    const compactSpy = vi.spyOn(api, 'compactContext').mockResolvedValue({ ok: true });

    render(<BotDetailPanel />);

    expect(screen.queryByTestId('detail-tab-detail')).not.toBeInTheDocument();
    expect(screen.getByTestId('detail-nav-persona')).toBeInTheDocument();
    expect(screen.getByTestId('detail-nav-model')).toBeInTheDocument();
    expect(screen.getByTestId('detail-nav-usage')).toBeInTheDocument();
    expect(screen.getByTestId('detail-compact-context-btn')).toHaveTextContent('压缩');
    expect(screen.getByTestId('detail-nav-context')).toBeInTheDocument();
    expect(screen.getByTestId('detail-tab-files')).toBeInTheDocument();
    expect(screen.getByTestId('detail-tab-tools')).toBeInTheDocument();
    expect(screen.getByTestId('detail-tab-skills')).toBeInTheDocument();
    expect(screen.getByTestId('detail-tab-routines')).toBeInTheDocument();
    expect(screen.getByTestId('detail-tab-notifications')).toBeInTheDocument();
    expect(screen.getByTestId('detail-tab-memory')).toBeInTheDocument();
    expect(screen.getByTestId('detail-tab-computer')).toBeInTheDocument();
    expect(screen.getByTestId('detail-tab-computer')).toHaveTextContent('电脑');

    await userEvent.click(screen.getByTestId('detail-compact-context-btn'));
    await waitFor(() => expect(compactSpy).toHaveBeenCalledWith('bot-1', true));

    // Drill down into Model sub-view (avatar picker intentionally removed in Round 27)
    await userEvent.click(screen.getByTestId('detail-nav-model'));
    expect(screen.getByTestId('detail-model-subview')).toBeInTheDocument();
    expect(screen.queryByTestId('detail-avatar-style-picker')).not.toBeInTheDocument();

    // Back returns to root Bot 详情 view
    await userEvent.click(screen.getByTestId('detail-subview-back-btn'));
    expect(screen.getByTestId('detail-nav-model')).toBeInTheDocument();

    // Drill down into Context Window Inspector
    await userEvent.click(screen.getByTestId('detail-nav-context'));
    expect(screen.getByTestId('detail-context-subview')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('detail-subview-back-btn'));

    modelSpy.mockRestore();
    styleSpy.mockRestore();
    boxSpy.mockRestore();
    ctxSpy.mockRestore();
    compactSpy.mockRestore();
  });

  it('renders ConnectorsModal cleanly for MCP & OAuth apps without legacy cua-driver plugin card', async () => {
    const bot = makeAgent('bot-1', 'Coder');
    useRosterStore.setState({ agents: [bot], selectedAgentId: 'bot-1' });
    useUiStore.setState({ connectorsOpen: true, connectorsTab: 'catalog' });

    const catSpy = vi.spyOn(api, 'getConnectorsCatalog').mockResolvedValue([]);
    const listSpy = vi.spyOn(api, 'listConnectors').mockResolvedValue([]);
    const accSpy = vi.spyOn(api, 'listConnectorAccounts').mockResolvedValue([]);
    const compSpy = vi.spyOn(api, 'getComputers').mockResolvedValue({ available: true, computers: [] });
    const permSpy = vi.spyOn(api, 'getBotToolPermissions').mockResolvedValue({
      agentId: 'bot-1',
      defaultLevel: 'ask',
      tools: {},
      connectors: {},
    });

    render(<ConnectorsModal />);

    expect(screen.getByTestId('connectors-modal')).toBeInTheDocument();
    expect(screen.queryByTestId('connectors-cua-card')).not.toBeInTheDocument();
    expect(screen.queryByTestId('connectors-tab-cua')).not.toBeInTheDocument();
    expect(screen.getByTestId('connector-card-mcp-filesystem')).toBeInTheDocument();
    expect(screen.getByTestId('connector-cat-office')).toBeInTheDocument();

    catSpy.mockRestore();
    listSpy.mockRestore();
    accSpy.mockRestore();
    compSpy.mockRestore();
    permSpy.mockRestore();
  });

  it('supports custom BOT sidebarSections create, rename, move-to-group, and delete in official mode', async () => {
    const bots = [
      makeAgent('bot-1', '研发助手'),
      makeAgent('bot-2', '运维值班'),
      makeAgent('bot-3', '设计搭档'),
    ];
    const updateSettingsSpy = vi.fn().mockImplementation(async (patch) => {
      const cur = useSessionStore.getState().hostSettings;
      useSessionStore.setState({ hostSettings: { ...cur, ...patch } });
    });

    useSessionStore.setState({
      hostSettings: {
        pinnedAgentIds: ['bot-1'],
        sidebarSections: [{ id: 'sec-1', name: '核心团队', agentIds: ['bot-2'] }],
        notifications: { isEnabled: false },
      },
      updateHostSettings: updateSettingsSpy,
    });
    useRosterStore.setState({
      agents: bots,
      selectedAgentId: 'bot-1',
      listArrangement: 'official',
      collapsedSections: { pending: false, running: false, unread: false, read: false, custom: {} },
    });

    render(<Sidebar />);

    expect(screen.getByTestId('sidebar-official-groups')).toBeInTheDocument();
    expect(screen.getByTestId('sidebar-section-pinned')).toBeInTheDocument();
    expect(screen.getByTestId('sidebar-section-sec-1')).toBeInTheDocument();
    expect(screen.getByTestId('sidebar-section-others')).toBeInTheDocument();
    expect(screen.getByTestId('sidebar-section-count-sec-1')).toHaveTextContent('1');

    // Open + menu -> 新建分组 modal -> create new section
    await userEvent.click(screen.getByTestId('sidebar-new-btn'));
    await userEvent.click(screen.getByTestId('sidebar-new-section-btn'));
    expect(screen.getByTestId('new-section-modal')).toBeInTheDocument();
    await userEvent.type(screen.getByTestId('new-section-name-input'), '日常协作');
    await userEvent.click(screen.getByTestId('new-section-bot-bot-3'));
    await userEvent.click(screen.getByTestId('new-section-submit-btn'));

    await waitFor(() => expect(updateSettingsSpy).toHaveBeenCalled());
    const latestSections = useSessionStore.getState().hostSettings.sidebarSections ?? [];
    expect(latestSections.some((s) => s.name === '日常协作' && s.agentIds.includes('bot-3'))).toBe(true);

    // Context menu -> Move to Group on bot-3
    fireEvent.contextMenu(screen.getByTestId('sidebar-agent-bot-3'));
    await userEvent.click(screen.getByTestId('sidebar-menu-move-group'));
    await userEvent.click(screen.getByTestId('sidebar-move-to-section-sec-1'));
    await waitFor(() => {
      const sec1 = (useSessionStore.getState().hostSettings.sidebarSections ?? []).find(
        (s) => s.id === 'sec-1',
      );
      expect(sec1?.agentIds).toContain('bot-3');
    });

    // Inline rename sec-1
    await userEvent.click(screen.getByTestId('sidebar-section-rename-sec-1'));
    const renameInput = screen.getByTestId('sidebar-section-rename-input-sec-1');
    await userEvent.clear(renameInput);
    await userEvent.type(renameInput, '核心研发{enter}');
    await waitFor(() => {
      const sec1 = (useSessionStore.getState().hostSettings.sidebarSections ?? []).find(
        (s) => s.id === 'sec-1',
      );
      expect(sec1?.name).toBe('核心研发');
    });

    // Delete sec-1
    await userEvent.click(screen.getByTestId('sidebar-section-delete-sec-1'));
    await waitFor(() => {
      const remaining = useSessionStore.getState().hostSettings.sidebarSections ?? [];
      expect(remaining.some((s) => s.id === 'sec-1')).toBe(false);
    });
  });

  it('renders Group Chat member attribution and Composer quick @Member strip', async () => {
    const m1 = makeAgent('m1', '研发助手', { avatarShape: 'hex', avatarColor: '#2563EB' });
    const m2 = makeAgent('m2', '运维助手', { avatarShape: 'cloud', avatarColor: '#7C3AED' });
    const grp = makeAgent('grp-1', '发布协作群', { isGroup: true, memberIds: ['m1', 'm2'] });

    useRosterStore.setState({ agents: [grp, m1, m2], selectedAgentId: 'grp-1' });
    useChatStore.setState({ draftByAgent: {} });

    const sugSpy = vi.spyOn(api, 'getSuggestions').mockResolvedValue({
      enabled: false,
      aiEnabled: false,
      quickPhrases: [],
      aiSuggestions: [],
      frequentSuggestions: [],
      completionCandidates: [],
      learningEnabled: false,
      localCompletionEnabled: false,
      suggestions: [],
      items: [],
      source: 'disabled',
      cached: false,
      lang: 'zh',
      agentId: 'grp-1',
      requestId: 'r1',
      historyId: 'h1',
    });
    const plugSpy = vi.spyOn(api, 'listPlugins').mockResolvedValue({ ok: true, machines: [] });

    render(
      <>
        <TranscriptEntryCard
          agentId="grp-1"
          isGroup
          allEntries={[]}
          allImages={[]}
          showAuthorHeader
          onOpenToolDrawer={() => {}}
          item={{
            kind: 'entry',
            entry: {
              id: 'msg-g1',
              kind: 'message',
              role: 'assistant',
              content: '桌面端与网页端已升至 1.7.0',
              author: { id: 'm1', name: '研发助手' },
              timestampMs: Date.now(),
            } as unknown as import('@rokbot/protocol').TolerantTranscriptEntry,
          }}
        />
        <Composer agent={grp} />
      </>,
    );

    expect(screen.getByTestId('group-speaker-avatar-m1')).toBeInTheDocument();
    expect(screen.getByTestId('group-speaker-header')).toHaveTextContent('研发助手');
    expect(
      screen.getByTestId('group-speaker-header').contains(screen.getByTestId('group-speaker-avatar-m1')),
    ).toBe(true);
    expect(screen.queryByTestId('composer-group-mention-strip')).not.toBeInTheDocument();

    sugSpy.mockRestore();
    plugSpy.mockRestore();
  });

  it('renders floating VoiceCallOverlay inside ChatPane without hiding chat or composer, and opens settings/transcript', async () => {
    const bot = makeAgent('bot-v1', '研发助手');
    useRosterStore.setState({ agents: [bot], selectedAgentId: 'bot-v1' });
    useUiStore.setState({ voiceCallAgentId: 'bot-v1' });
    useChatStore.setState({
      entriesByAgent: { 'bot-v1': [] },
      draftByAgent: {},
      openChat: vi.fn().mockResolvedValue(undefined),
    });

    const optsSpy = vi.spyOn(api, 'getVoiceOptions').mockResolvedValue({
      voices: [
        { id: 'gentle-female', name: '温柔女声' },
        { id: 'calm-narrator', name: '沉稳解说' },
      ],
      speeds: [0.75, 1.0, 1.25, 1.5],
      defaults: { voiceId: '', speed: 1.0 },
    });
    const prefSpy = vi.spyOn(api, 'updateVoicePreference').mockResolvedValue(undefined);
    const sentFrames: string[] = [];
    const origWs = globalThis.WebSocket;
    class FakeWebSocket {
      static OPEN = 1;
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      constructor() {
        setTimeout(() => this.onopen?.(), 0);
      }
      send(data: string) {
        sentFrames.push(data);
      }
      close() {
        this.readyState = 3;
      }
    }
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWebSocket;
    const sessSpy = vi.spyOn(api, 'createVoiceSession').mockResolvedValue({
      websocketUrl: 'ws://127.0.0.1:18081/local/voice/ws',
      clientSecret: 'sec-123',
      expiresAt: Date.now() + 60_000,
    } as unknown as import('@rokbot/protocol').VoiceSessionResponse);
    const sugSpy = vi.spyOn(api, 'getSuggestions').mockResolvedValue({
      enabled: false,
      aiEnabled: false,
      quickPhrases: [],
      aiSuggestions: [],
      frequentSuggestions: [],
      completionCandidates: [],
      learningEnabled: false,
      localCompletionEnabled: false,
      suggestions: [],
      items: [],
      source: 'disabled',
      cached: false,
      lang: 'zh',
      agentId: 'bot-v1',
      requestId: 'r1',
      historyId: 'h1',
    });
    const plugSpy = vi.spyOn(api, 'listPlugins').mockResolvedValue({ ok: true, machines: [] });

    render(<ChatPane />);

    const overlay = screen.getByTestId('voice-call-overlay');
    expect(overlay).toBeInTheDocument();
    // Must be floating pointer-events-none overlay (NEVER opaque fixed inset-0)
    expect(overlay.className).toContain('pointer-events-none');
    expect(overlay.className).not.toContain('inset-0');
    // Chat transcript & Composer remain visible and interactive underneath!
    expect(screen.getByTestId('transcript-list')).toBeInTheDocument();
    expect(screen.getByTestId('composer-input')).toBeInTheDocument();

    // Expanded modal shows conversation inline without needing a separate transcript button
    expect(screen.queryByTestId('voice-call-transcript-btn')).not.toBeInTheDocument();

    // Open Call Settings drawer (hero shrinks cleanly while settings are open)
    await userEvent.click(screen.getByTestId('voice-call-settings-btn'));
    expect(screen.getByTestId('voice-call-settings-panel')).toBeInTheDocument();
    expect(screen.getByTestId('voice-call-hero')).toHaveAttribute('data-compact', 'true');
    expect(screen.getByTestId('voice-pill-auto')).toHaveTextContent('自动 (按 Bot 匹配)');
    await userEvent.click(screen.getByTestId('voice-speed-reset-btn'));
    expect(prefSpy).toHaveBeenCalled();

    // Close Call Settings -> hero expands back until conversation content arrives
    await userEvent.click(screen.getByTestId('voice-call-settings-btn'));
    expect(screen.getByTestId('voice-call-hero')).toHaveAttribute('data-compact', 'false');

    // Send text over active Voice WebSocket -> hero collapses & message appears inline directly
    await userEvent.type(screen.getByTestId('voice-call-send-input'), '发版进度如何');
    await userEvent.click(screen.getByTestId('voice-call-send-btn'));
    await waitFor(() => {
      expect(
        sentFrames.some((f) => f.includes('conversation.item.create') && f.includes('发版进度如何')),
      ).toBe(true);
    });
    expect(screen.getByTestId('voice-call-hero')).toHaveAttribute('data-compact', 'true');
    expect(screen.getByTestId('voice-call-transcript-panel')).toHaveTextContent('发版进度如何');

    // Minimized floating island still retains the transcript drawer toggle button
    await userEvent.click(screen.getByTestId('voice-call-minimize-btn'));
    expect(screen.getByTestId('voice-call-island')).toBeInTheDocument();
    expect(screen.getByTestId('voice-call-transcript-btn')).toBeInTheDocument();

    (globalThis as unknown as { WebSocket: unknown }).WebSocket = origWs;
    optsSpy.mockRestore();
    prefSpy.mockRestore();
    sessSpy.mockRestore();
    sugSpy.mockRestore();
    plugSpy.mockRestore();
  });

  it('resets LivingAvatar imgFailed when avatarUrl/avatarDataUrl changes and supports all 4 Avatar Studio flows', async () => {
    // 1. LivingAvatar resets imgFailed when new avatarDataUrl/avatarUrl arrives
    const { rerender } = render(
      <RokBotLivingAvatar
        id="av-1"
        name="Ava"
        avatarUrl="/avatars/broken.png"
        size={48}
      />,
    );
    const brokenImg = screen.getByAltText('Ava');
    fireEvent.error(brokenImg);
    // Falls back to living SVG when image fails
    expect(screen.queryByAltText('Ava')).not.toBeInTheDocument();

    // Updating avatarDataUrl resets imgFailed so new image renders immediately
    rerender(
      <RokBotLivingAvatar
        id="av-1"
        name="Ava"
        avatarDataUrl="data:image/png;base64,iVBORw0KGgo="
        size={48}
      />,
    );
    expect(screen.getByAltText('Ava')).toBeInTheDocument();

    // 2. Full Avatar Studio modal flows in BotDetailPanel
    const bot = makeAgent('bot-av', 'AvatarBot', {
      avatarUrl: '/avatars/bot-av.png',
      avatarShape: 'blob',
      avatarColor: '#2563EB',
    });
    useRosterStore.setState({ agents: [bot], selectedAgentId: 'bot-av' });
    useUiStore.setState({ rightPanelTab: 'detail', rightPanelOpen: true });

    const modelSpy = vi.spyOn(api, 'getModelConfig').mockResolvedValue({
      ok: true,
      config: GOLDEN_MODEL_ROUTING.config as ModelRoutingConfig,
      configured: true,
      needsModel: false,
      reload: { revision: '1', status: 'applied', error: null, updatedAt: new Date().toISOString() },
      canConfigureModel: true,
    });
    const updateAgentSpy = vi
      .spyOn(api, 'updateAgent')
      .mockImplementation(async (_id, patch) => ({ ...bot, ...patch }) as AgentSummary);
    const genSpy = vi.spyOn(api, 'generateAvatar').mockResolvedValue({
      imageBase64: 'iVBORw0KGgo=',
      dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
    });
    const setBytesSpy = vi
      .spyOn(api, 'setAgentAvatarBytes')
      .mockImplementation(async (_id, b64) => ({
        ...bot,
        avatarUrl: b64 ? '/avatars/bot-av.png?v=2' : null,
        avatarDataUrl: b64 ? `data:image/png;base64,${b64}` : null,
      }));

    render(<BotDetailPanel />);
    await userEvent.click(screen.getByTestId('detail-avatar-studio-btn'));
    expect(screen.getByTestId('avatar-studio-modal')).toBeInTheDocument();

    // Flow 1: Custom organic shape & color
    await userEvent.click(screen.getByTestId('avatar-studio-shape-hex'));
    await waitFor(() => expect(updateAgentSpy).toHaveBeenCalledWith('bot-av', { avatarShape: 'hex' }));
    await userEvent.click(screen.getByTestId('avatar-studio-color-7C3AED'));
    await waitFor(() =>
      expect(updateAgentSpy).toHaveBeenCalledWith('bot-av', { avatarColor: '#7C3AED' }),
    );

    // Flow 3: AI generate with preset chip + apply (switch to AI tab)
    await userEvent.click(screen.getByTestId('avatar-studio-tab-ai'));
    await userEvent.click(screen.getByTestId('avatar-preset-cyber-engineer'));
    expect((screen.getByTestId('avatar-studio-prompt-input') as HTMLInputElement).value).toContain(
      '赛博',
    );
    await userEvent.click(screen.getByTestId('avatar-studio-generate-btn'));
    await waitFor(() => expect(screen.getByTestId('avatar-studio-preview-img')).toBeInTheDocument());
    await userEvent.click(screen.getByTestId('avatar-studio-apply-btn'));
    await waitFor(() => expect(setBytesSpy).toHaveBeenCalledWith('bot-av', 'iVBORw0KGgo='));

    // Flow 4: Reopen and Clear custom avatar -> restores living Bot
    await userEvent.click(screen.getByTestId('detail-avatar-studio-btn'));
    await userEvent.click(screen.getByTestId('avatar-studio-clear-btn'));
    await waitFor(() => expect(setBytesSpy).toHaveBeenCalledWith('bot-av', ''));

    modelSpy.mockRestore();
    updateAgentSpy.mockRestore();
    genSpy.mockRestore();
    setBytesSpy.mockRestore();
  });

  it('Round 16/20: enforces zero /health probe on LoginPage, 4-group Settings IA without webhooks/presets, and ModelsSettingsPanel with Test Default Model + Host Admin note', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    render(<LoginPage />);
    await userEvent.click(screen.getByTestId('welcome-get-started-btn'));
    expect(screen.queryByTestId('login-health-pill')).not.toBeInTheDocument();
    const healthCalls = fetchSpy.mock.calls.filter((c) => String(c[0]).includes('/health'));
    expect(healthCalls.length).toBe(0);
    fetchSpy.mockRestore();

    const modelSpy = vi.spyOn(api, 'getModelConfig').mockResolvedValue({
      ok: true,
      config: GOLDEN_MODEL_ROUTING.config as ModelRoutingConfig,
      configured: true,
      needsModel: false,
      reload: { revision: '1', status: 'applied', error: null, updatedAt: new Date().toISOString() },
      canConfigureModel: true,
    });
    const testModelSpy = vi.spyOn(api, 'testModelConfig').mockResolvedValue({
      ok: true,
      profileId: 'prof-default',
      model: 'gpt-5.2',
      reply: 'OK',
      latencyMs: 42,
      message: '模型接口已完成真实请求',
    });

    useSessionStore.setState({
      activeAccount: {
        id: 'acc-admin',
        gatewayUrl: 'http://127.0.0.1:18081',
        deviceId: 'dev-admin',
        label: 'Local Host',
        user: { id: 'u1', username: 'admin', displayName: 'Admin', role: 'admin' },
        pairedAt: 1000,
      },
    });
    useUiStore.setState({ settingsOpen: true, settingsSection: 'account' });
    const { unmount } = render(<SettingsModal />);

    // Removed global webhooks nav item; redesigned 4-group nav items present
    expect(screen.queryByTestId('settings-nav-webhooks')).not.toBeInTheDocument();
    expect(screen.getByTestId('settings-group-preferences')).toBeInTheDocument();
    expect(screen.getByTestId('settings-group-models-safety')).toBeInTheDocument();
    expect(screen.getByTestId('settings-group-extensions')).toBeInTheDocument();
    expect(screen.getByTestId('settings-group-system')).toBeInTheDocument();
    expect(screen.getByTestId('settings-nav-account')).toBeInTheDocument();
    expect(screen.getByTestId('settings-nav-models')).toBeInTheDocument();
    expect(screen.getByTestId('settings-nav-autoreview')).toBeInTheDocument();
    expect(screen.getByTestId('settings-group-models-safety').querySelector('[data-testid="settings-nav-vault"]')).toBeInTheDocument();
    expect(screen.getByTestId('settings-nav-plugins')).toBeInTheDocument();
    expect(screen.getByTestId('settings-nav-connectors')).toBeInTheDocument();
    expect(screen.getByTestId('settings-nav-diagnostics')).toBeInTheDocument();
    expect(screen.getByTestId('settings-nav-updates')).toBeInTheDocument();
    expect(screen.getByTestId('settings-pane-subtitle')).toBeInTheDocument();

    await userEvent.click(screen.getByTestId('settings-nav-vault'));
    expect(screen.getByTestId('settings-panel-vault')).toBeInTheDocument();
    expect(screen.getByTestId('vault-secrets-panel')).toBeInTheDocument();

    await userEvent.click(screen.getByTestId('settings-nav-models'));
    await waitFor(() => expect(screen.getByTestId('models-default-route-select')).toBeInTheDocument());
    expect(screen.getByTestId('models-current-status')).toBeInTheDocument();
    expect(screen.getByTestId('models-host-admin-note')).toBeInTheDocument();
    expect(screen.getByTestId('models-host-admin-link')).toHaveAttribute(
      'href',
      'http://127.0.0.1:18081/admin/',
    );
    expect(screen.queryByTestId('free-model-presets-strip')).not.toBeInTheDocument();
    expect(screen.queryByText(/免费 \/ 本地模型一键接入/)).not.toBeInTheDocument();
    // Zero "测试连接" button in ModelsSettingsPanel
    expect(screen.queryByText('测试连接')).not.toBeInTheDocument();

    await userEvent.click(screen.getByTestId('models-test-default-btn'));
    await waitFor(() => expect(testModelSpy).toHaveBeenCalled());
    expect(screen.getByTestId('models-test-result')).toHaveTextContent('42ms');
    unmount();

    // Member account hides admin-only nav items in SettingsModal and sees explanatory text inside ModelsSettingsPanel
    useSessionStore.setState({
      activeAccount: {
        id: 'acc-member',
        gatewayUrl: 'http://127.0.0.1:18081',
        deviceId: 'dev-member',
        label: 'Local Host',
        user: { id: 'u2', username: 'bob', displayName: 'Bob', role: 'member' },
        pairedAt: 1000,
      },
    });
    useUiStore.setState({ settingsOpen: true, settingsSection: 'account' });
    const { unmount: unmountMemberModal } = render(<SettingsModal />);
    expect(screen.queryByTestId('settings-nav-models')).not.toBeInTheDocument();
    expect(screen.queryByTestId('settings-nav-autoreview')).not.toBeInTheDocument();
    expect(screen.getByTestId('settings-group-models-safety').querySelector('[data-testid="settings-nav-vault"]')).toBeInTheDocument();
    expect(screen.queryByTestId('settings-nav-diagnostics')).not.toBeInTheDocument();
    expect(screen.queryByTestId('settings-nav-migrate')).not.toBeInTheDocument();
    expect(screen.queryByTestId('settings-open-host-admin-btn')).not.toBeInTheDocument();
    unmountMemberModal();

    render(<ModelsSettingsPanel />);
    await waitFor(() => expect(screen.getByTestId('models-host-admin-note')).toBeInTheDocument());
    expect(screen.queryByTestId('models-host-admin-link')).not.toBeInTheDocument();
    expect(screen.getByTestId('models-host-admin-member-hint')).toBeInTheDocument();

    modelSpy.mockRestore();
    testModelSpy.mockRestore();
  });

  it('Round 16: supports Multi-Account SavedAccount store + AccountSwitcherModal atomic switch & add account', async () => {
    const acc1 = {
      id: 'acc-1',
      gatewayUrl: 'http://host1:18081',
      deviceId: 'dev-1',
      label: 'Alice',
      user: { id: 'u1', username: 'alice', displayName: 'Alice', role: 'admin' as const },
      pairedAt: 100,
    };
    const acc2 = {
      id: 'acc-2',
      gatewayUrl: 'http://host2:18081',
      deviceId: 'dev-2',
      label: 'Bob',
      user: { id: 'u2', username: 'bob', displayName: 'Bob', role: 'member' as const },
      pairedAt: 200,
    };
    const switchTransportSpy = vi.spyOn(api.transport, 'switchAccount').mockResolvedValue(acc2);
    const listTransportSpy = vi.spyOn(api.transport, 'listAccounts').mockResolvedValue([acc1, acc2]);
    const loadAgentsSpy = vi.spyOn(useRosterStore.getState(), 'loadAgents').mockResolvedValue();
    const refreshSpy = vi.spyOn(useSessionStore.getState(), 'refreshHostContext').mockResolvedValue();

    useRosterStore.setState({
      agents: [makeAgent('bot-old', 'OldBot')],
      selectedAgentId: 'bot-old',
    });
    useChatStore.setState({
      entriesByAgent: { 'bot-old': [] },
    });
    useSessionStore.setState({
      authenticated: true,
      accounts: [acc1, acc2],
      savedAccounts: [acc1, acc2],
      activeAccount: acc1,
    });
    useUiStore.setState({ accountSwitcherOpen: true });

    render(<AccountSwitcherModal />);
    expect(screen.getByTestId('account-switcher-modal')).toBeInTheDocument();
    expect(screen.getByTestId('switcher-active-badge-acc-1')).toBeInTheDocument();

    await userEvent.click(screen.getByTestId('switcher-switch-btn-acc-2'));
    await waitFor(() => expect(switchTransportSpy).toHaveBeenCalledWith('acc-2'));
    expect(useSessionStore.getState().activeAccount?.id).toBe('acc-2');
    expect(useChatStore.getState().entriesByAgent).toEqual({});
    expect(localStorage.getItem(SAVED_ACCOUNTS_STORAGE_KEY)).toContain('acc-2');

    // Reopen and verify + 添加账号 inline form
    useUiStore.setState({ accountSwitcherOpen: true });
    await waitFor(() =>
      expect(screen.getByTestId('switcher-add-account-btn')).toBeInTheDocument(),
    );
    await userEvent.click(screen.getByTestId('switcher-add-account-btn'));
    expect(screen.getByTestId('switcher-add-account-form')).toBeInTheDocument();

    switchTransportSpy.mockRestore();
    listTransportSpy.mockRestore();
    loadAgentsSpy.mockRestore();
    refreshSpy.mockRestore();
  });

  it('Round 16/19 & Wave 1: BotDetailPanel omits upfront Computer card, botDetail.sections & standalone Webhook tab, mounts Routine Detail with conditional Webhook', async () => {
    const bot = makeAgent('bot-r16', 'Automator');
    useRosterStore.setState({ agents: [bot], selectedAgentId: 'bot-r16' });
    useUiStore.setState({ rightPanelTab: 'detail', rightPanelOpen: true });

    vi.spyOn(api, 'getModelConfig').mockResolvedValue({
      ok: true,
      config: GOLDEN_MODEL_ROUTING.config as ModelRoutingConfig,
      configured: true,
      needsModel: false,
      reload: { revision: '1', status: 'applied', error: null, updatedAt: new Date().toISOString() },
      canConfigureModel: true,
    });
    vi.spyOn(api, 'getContextDetail').mockResolvedValue({
      agentId: 'bot-r16',
      usedTokens: 1000,
      remainingTokens: 127000,
      contextWindowTokens: 128000,
    });
    vi.spyOn(api, 'getUsageReport').mockResolvedValue(GOLDEN_USAGE_REPORT as UsageReportResponse);
    vi.spyOn(api, 'getPluginRuntime').mockResolvedValue({
      ok: true,
      themeTokens: {},
      slots: {
        'home.banner': [],
        'chat.banner': [],
        'chat.header.actions': [],
        'chat.composer.actions': [],
        'botDetail.sections': [
          {
            pluginId: 'workspace-metrics',
            pluginName: { zh: '工作区实时指标', en: 'Workspace Metrics' },
            slotDefId: 'metrics-bot',
            slot: 'botDetail.sections',
            title: { zh: 'Bot 运行指标', en: 'Bot Telemetry' },
            kind: 'widget',
            widget: {
              type: 'stat_grid',
              items: [{ label: { zh: '消息数', en: 'Messages' }, value: 42 }],
            },
          },
        ],
        'settings.panel': [],
        'message.card': [],
      },
      slashCommands: [],
      tools: [],
      plugins: [],
    });

    const listAutomationsSpy = vi.spyOn(api, 'getAgentAutomations').mockResolvedValue([]);
    const createAutomationSpy = vi.spyOn(api, 'createAgentAutomation').mockResolvedValue({
      id: 'auto-wh-1',
      agentId: 'bot-r16',
      name: 'CI Build Hook',
      prompt: 'Summarize CI failure',
      enabled: true,
      triggerType: 'webhook',
      schedule: { kind: 'webhook' },
      cron: '',
      webhook: { id: 'wh-1' },
    });
    const credSpy = vi.spyOn(api, 'getAutomationWebhookCredential').mockResolvedValue({
      automationId: 'auto-wh-1',
      webhookId: 'wh-1',
      url: '/webhooks/trigger/wh-1',
      webhookUrl: '/webhooks/trigger/wh-1',
      secret: 'sec_bearer_token_123',
      key: 'sec_bearer_token_123',
      header: 'Authorization: Bearer sec_bearer_token_123',
      hasSecret: true,
    });

    render(<BotDetailPanel />);
    expect(screen.queryByTestId('bot-screen-preview-card')).not.toBeInTheDocument();
    expect(screen.getByTestId('detail-tab-computer')).toBeInTheDocument();
    expect(screen.queryByTestId('detail-tab-webhook')).not.toBeInTheDocument();
    expect(screen.getByTestId('detail-tab-routines')).toBeInTheDocument();
    expect(screen.queryByTestId('plugin-slot-botDetail.sections')).not.toBeInTheDocument();
    expect(screen.queryByText('42')).not.toBeInTheDocument();

    // Drill down into Routines (例行任务) and create a Webhook-triggered routine
    await userEvent.click(screen.getByTestId('detail-tab-routines'));
    await waitFor(() => expect(listAutomationsSpy).toHaveBeenCalledWith('bot-r16'));
    await userEvent.click(screen.getByTestId('routine-create-btn'));
    await userEvent.type(screen.getByTestId('routine-name-input'), 'CI Build Hook');
    await userEvent.click(screen.getByTestId('routine-trigger-webhook'));
    expect(screen.queryByTestId('routine-cron-input')).not.toBeInTheDocument();
    await userEvent.type(screen.getByTestId('routine-prompt-input'), 'Summarize CI failure');
    await userEvent.click(screen.getByTestId('routine-submit-btn'));

    await waitFor(() => expect(createAutomationSpy).toHaveBeenCalled());
    // Transitions straight into RoutineDetail and renders conditional Webhook card with Authorization: Bearer
    await waitFor(() => expect(screen.getByTestId('routine-detail')).toBeInTheDocument());
    await waitFor(() => expect(credSpy).toHaveBeenCalledWith('bot-r16', 'auto-wh-1'));
    expect(screen.getByTestId('routine-webhook-card')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('routine-webhook-toggle-header'));
    expect(screen.getByTestId('routine-webhook-header')).toHaveTextContent(
      'Authorization: Bearer sec_bearer_token_123',
    );
    expect(screen.getByTestId('routine-action-toggle')).toBeInTheDocument();
    expect(screen.getByTestId('routine-action-test')).toBeInTheDocument();
    expect(screen.getByTestId('routine-action-edit')).toBeInTheDocument();
    expect(screen.getByTestId('routine-action-delete')).toBeInTheDocument();

    vi.restoreAllMocks();
  });

  it('Round 16: PluginSlotRenderer applies and restores themeTokens, Marketplace excludes mcp-*, Studio & Onboarding work', async () => {
    resetAppliedPluginThemeTokensForTesting();
    useSessionStore.setState({ authenticated: true });

    const runtimeSpy = vi
      .spyOn(api, 'getPluginRuntime')
      .mockResolvedValueOnce({
        ok: true,
        themeTokens: { '--rok-blue-accent': '#0EA5E9' },
        slots: {
          'home.banner': [],
          'chat.banner': [
            {
              pluginId: 'ui-aurora-theme',
              pluginName: { zh: '极光主题引擎', en: 'Aurora UI Theme' },
              slotDefId: 'aurora-chat-banner',
              slot: 'chat.banner',
              title: { zh: '极光主题已开启', en: 'Aurora Active' },
              kind: 'badge',
              badgeText: { zh: '极光冰蓝', en: 'Aurora Cyan' },
              actionId: 'cycle-preset',
            },
          ],
          'chat.header.actions': [],
          'chat.composer.actions': [],
          'botDetail.sections': [],
          'settings.panel': [],
          'message.card': [],
        },
        slashCommands: [],
        tools: [],
        plugins: [],
      })
      .mockResolvedValueOnce({
        ok: true,
        themeTokens: {},
        slots: {
          'home.banner': [],
          'chat.banner': [],
          'chat.header.actions': [],
          'chat.composer.actions': [],
          'botDetail.sections': [],
          'settings.panel': [],
          'message.card': [],
        },
        slashCommands: [],
        tools: [],
        plugins: [],
      });

    const actionSpy = vi.spyOn(api, 'executePluginAction').mockResolvedValue({
      ok: true,
      toast: { zh: '已切换预设', en: 'Preset cycled' },
    });

    render(<PluginSlotRenderer slot="chat.banner" />);
    await waitFor(() =>
      expect(document.documentElement.style.getPropertyValue('--rok-blue-accent')).toBe('#0EA5E9'),
    );
    await userEvent.click(screen.getByTestId('plugin-slot-item-ui-aurora-theme-aurora-chat-banner'));
    await waitFor(() => expect(actionSpy).toHaveBeenCalledWith('ui-aurora-theme', expect.any(Object)));
    // Second runtime call returns empty themeTokens -> cleanly restored!
    await waitFor(() =>
      expect(document.documentElement.style.getPropertyValue('--rok-blue-accent')).toBe(''),
    );

    // Marketplace filters out mcp-* duplicates
    vi.spyOn(api, 'getPluginMarketplace').mockResolvedValue({
      ok: true,
      items: [
        {
          id: 'markdown-exporter',
          name: { zh: 'Markdown 会话导出', en: 'Markdown Exporter' },
          description: { zh: '导出对话', en: 'Export transcript' },
          version: '1.0.0',
          author: 'RokBot',
          icon: 'download',
          category: 'productivity',
          installed: false,
          enabled: false,
        },
        {
          id: 'mcp-filesystem',
          name: 'Filesystem MCP',
          description: 'MCP stub',
          version: '1.0.0',
          author: 'RokBot',
          icon: 'plug',
          category: 'local',
        },
      ],
    });
    vi.spyOn(api, 'listPlugins').mockResolvedValue({ ok: true, machines: [] });
    const createCustomSpy = vi.spyOn(api, 'createCustomPlugin').mockResolvedValue({
      ok: true,
      id: 'custom-helper',
      plugin: {} as never,
    });

    useUiStore.setState({ pluginStudioOpen: true, onboardingOpen: true });
    render(
      <>
        <PluginMarketplacePanel />
        <PluginStudioModal />
        <OnboardingTour />
      </>,
    );

    await waitFor(() => expect(screen.getByTestId('plugin-card-markdown-exporter')).toBeInTheDocument());
    expect(screen.queryByTestId('plugin-card-mcp-filesystem')).not.toBeInTheDocument();

    // Custom plugin studio submit
    await userEvent.click(screen.getByTestId('studio-submit-btn'));
    await waitFor(() => expect(createCustomSpy).toHaveBeenCalled());

    // Onboarding tour skip
    expect(screen.getByTestId('onboarding-tour-modal')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('onboarding-skip-btn'));
    expect(useUiStore.getState().onboardingOpen).toBe(false);

    runtimeSpy.mockRestore();
    actionSpy.mockRestore();
    vi.restoreAllMocks();
  });

  it('Round 18/20: deduplicates savedAccounts on hydration/persist and in LoginPage, renders redesigned SettingsModal without presets/webhooks, wraps progress cleanly, and dedupes plugin toasts', async () => {
    // 1. Saved accounts hydration & normalization deduplication (keeps most recent lastUsedAtMs)
    const olderAdmin = {
      id: 'acc-old',
      gatewayUrl: 'http://localhost:18990/',
      deviceId: 'dev-old',
      label: 'Admin Old',
      user: { id: 'u-admin', username: 'Admin', displayName: 'Admin', role: 'admin' as const },
      pairedAt: 1000,
      lastUsedAtMs: 2000,
    };
    const newerAdmin = {
      id: 'acc-new',
      gatewayUrl: 'HTTP://LOCALHOST:18990 ',
      deviceId: 'dev-new',
      label: 'Admin',
      user: { id: 'u-admin', username: ' admin ', displayName: 'Admin', role: 'admin' as const },
      pairedAt: 1500,
      lastUsedAtMs: 5000,
    };
    const memberBob = {
      id: 'acc-bob',
      gatewayUrl: 'http://localhost:18990',
      deviceId: 'dev-bob',
      label: 'Bob',
      user: { id: 'u-bob', username: 'bob', displayName: 'Bob', role: 'member' as const },
      pairedAt: 3000,
      lastUsedAtMs: 3000,
    };
    localStorage.setItem(
      SAVED_ACCOUNTS_STORAGE_KEY,
      JSON.stringify([olderAdmin, newerAdmin, memberBob]),
    );
    const hydrated = readSavedAccountsFromStorage();
    expect(hydrated.map((a) => a.id)).toEqual(['acc-new', 'acc-bob']);
    expect(JSON.parse(localStorage.getItem(SAVED_ACCOUNTS_STORAGE_KEY) || '[]')).toHaveLength(2);

    const storeHydrated = useSessionStore.getState().hydrateSavedAccounts();
    expect(storeHydrated.map((a) => a.id)).toEqual(['acc-new', 'acc-bob']);

    // Dedupe on pair/persist
    expect(dedupeAccountsByHostAndUser([olderAdmin, newerAdmin]).map((a) => a.id)).toEqual(['acc-new']);

    // LoginPage renders deduplicated saved host accounts (1 instead of 2 for same host + @admin)
    useSessionStore.setState({ accounts: [olderAdmin, newerAdmin], savedAccounts: [olderAdmin, newerAdmin] });
    render(<LoginPage />);
    await userEvent.click(screen.getByTestId('welcome-get-started-btn'));
    expect(screen.getByTestId('login-account-list')).toHaveTextContent('已保存的 Host 账号 (1)');
    expect(screen.getByTestId('login-saved-account-acc-new')).toBeInTheDocument();
    expect(screen.queryByTestId('login-saved-account-acc-old')).not.toBeInTheDocument();

    // 2. SettingsModal omits global webhooks & free-model-presets-strip and renders redesigned 4-group IA
    useSessionStore.setState({ activeAccount: newerAdmin });
    vi.spyOn(api, 'getModelConfig').mockResolvedValue({
      ok: true,
      config: GOLDEN_MODEL_ROUTING.config as ModelRoutingConfig,
      configured: true,
      needsModel: false,
      reload: { revision: '1', status: 'applied', error: null, updatedAt: new Date().toISOString() },
      canConfigureModel: true,
    });
    useUiStore.setState({ settingsOpen: true, settingsSection: 'models' });
    render(<SettingsModal />);
    await waitFor(() => expect(screen.getByTestId('models-default-route-select')).toBeInTheDocument());
    expect(screen.queryByTestId('settings-nav-webhooks')).not.toBeInTheDocument();
    expect(screen.queryByTestId('free-model-presets-strip')).not.toBeInTheDocument();
    expect(screen.queryByText(/免费 \/ 本地模型一键接入/)).not.toBeInTheDocument();
    expect(screen.queryByText('测试连接')).not.toBeInTheDocument();
    expect(screen.getByTestId('settings-nav-account')).toBeInTheDocument();
    expect(screen.getByTestId('settings-nav-models')).toBeInTheDocument();
    expect(screen.getByTestId('settings-nav-autoreview')).toBeInTheDocument();
    expect(screen.getByTestId('settings-nav-plugins')).toBeInTheDocument();
    expect(screen.getByTestId('settings-nav-connectors')).toBeInTheDocument();
    expect(screen.getByTestId('settings-nav-diagnostics')).toBeInTheDocument();
    expect(screen.getByTestId('settings-nav-updates')).toBeInTheDocument();
    expect(screen.getByTestId('models-host-admin-note')).toBeInTheDocument();

    // 3. Narrow progress widget wrap + duplicate install toast dedupe
    useSessionStore.setState({ authenticated: true });
    vi.spyOn(api, 'getPluginRuntime').mockResolvedValue({
      ok: true,
      themeTokens: {},
      slots: {
        'home.banner': [
          {
            pluginId: 'workspace-metrics',
            pluginName: { zh: '工作区实时指标', en: 'Workspace Metrics' },
            slotDefId: 'metrics-goal',
            slot: 'home.banner',
            title: { zh: '消息目标', en: 'Message Goal' },
            kind: 'widget',
            widget: {
              type: 'progress',
              label: { zh: '对话消息目标', en: 'Message Goal' },
              value: 50,
              max: 50,
              unit: 'msgs',
            },
          },
        ],
        'chat.banner': [],
        'chat.header.actions': [],
        'chat.composer.actions': [],
        'botDetail.sections': [],
        'settings.panel': [],
        'message.card': [],
      },
      slashCommands: [],
      tools: [],
      plugins: [],
    });

    render(<PluginSlotRenderer slot="home.banner" />);
    const progressHeader = await waitFor(() =>
      screen.getByTestId('plugin-widget-progress-header-metrics-goal'),
    );
    expect(progressHeader.className).toContain('flex-wrap');
    expect(progressHeader.className).toContain('items-baseline');
    expect(screen.getByText('对话消息目标').className).toContain('whitespace-nowrap');

    // Rapid install of two plugins fires only one "插件已安装并启用" toast
    useUiStore.setState({ toasts: [] });
    vi.spyOn(api, 'getPluginMarketplace').mockResolvedValue({
      ok: true,
      items: [
        {
          id: 'p1',
          name: { zh: '插件一', en: 'Plugin 1' },
          description: 'Desc 1',
          version: '1.0.0',
          author: 'RokBot',
          icon: 'sparkles',
          category: 'ui',
          installed: false,
          enabled: false,
        },
        {
          id: 'p2',
          name: { zh: '插件二', en: 'Plugin 2' },
          description: 'Desc 2',
          version: '1.0.0',
          author: 'RokBot',
          icon: 'sparkles',
          category: 'ui',
          installed: false,
          enabled: false,
        },
      ],
    });
    vi.spyOn(api, 'listPlugins').mockResolvedValue({ ok: true, machines: [] });
    vi.spyOn(api, 'installPlugin').mockResolvedValue(undefined);

    render(<PluginMarketplacePanel />);
    const btn1 = await waitFor(() => screen.getByTestId('plugin-install-p1'));
    const btn2 = screen.getByTestId('plugin-install-p2');
    await userEvent.click(btn1);
    await userEvent.click(btn2);
    await waitFor(() => {
      const installToasts = useUiStore
        .getState()
        .toasts.filter((t) => t.message === '插件已安装并启用');
      expect(installToasts).toHaveLength(1);
    });

    vi.restoreAllMocks();
  });

  it('Round 19: Sidebar omits home.banner, ChatPane omits chat.banner (keeps chat.header.actions), and WorkspacePage does not auto-popup OnboardingTour', async () => {
    const bot = makeAgent('bot-r19', 'PureBot');
    useRosterStore.setState({
      agents: [bot],
      selectedAgentId: 'bot-r19',
      hydrateFromCache: vi.fn(),
      loadAgents: vi.fn().mockResolvedValue(undefined),
    });
    useChatStore.setState({
      entriesByAgent: { 'bot-r19': [] },
      draftByAgent: {},
      openChat: vi.fn().mockResolvedValue(undefined),
    });
    useUiStore.setState({ onboardingOpen: false, rightPanelOpen: false });
    useSessionStore.setState({
      authenticated: true,
      activeAccount: {
        id: 'acc-r19',
        gatewayUrl: 'http://localhost:18990',
        deviceId: 'dev-r19',
        label: 'Admin',
        user: { id: 'u-admin', username: 'admin', displayName: 'Admin', role: 'admin' },
        pairedAt: 1000,
      },
      refreshHostContext: vi.fn().mockResolvedValue(undefined),
    });

    vi.spyOn(api.transport, 'subscribeEvents').mockReturnValue(() => undefined);
    vi.spyOn(api, 'listPlugins').mockResolvedValue({ ok: true, machines: [] });
    vi.spyOn(api, 'getSuggestions').mockResolvedValue({
      enabled: false,
      aiEnabled: false,
      quickPhrases: [],
      aiSuggestions: [],
      frequentSuggestions: [],
      completionCandidates: [],
      learningEnabled: false,
      localCompletionEnabled: false,
      suggestions: [],
      items: [],
      source: 'disabled',
      cached: false,
      lang: 'zh',
      agentId: 'bot-r19',
      requestId: 'r19',
      historyId: 'h19',
    });
    vi.spyOn(api, 'getPluginRuntime').mockResolvedValue({
      ok: true,
      themeTokens: {},
      slots: {
        'home.banner': [
          {
            pluginId: 'workspace-metrics',
            pluginName: { zh: '工作区实时指标', en: 'Workspace Metrics' },
            slotDefId: 'metrics-home',
            slot: 'home.banner',
            title: { zh: '工作区概览', en: 'Overview' },
            kind: 'widget',
            widget: { type: 'stat_grid', items: [{ label: { zh: '消息', en: 'Msgs' }, value: 99 }] },
          },
        ],
        'chat.banner': [
          {
            pluginId: 'ui-aurora-theme',
            pluginName: { zh: '极光主题引擎', en: 'Aurora UI Theme' },
            slotDefId: 'aurora-chat-banner',
            slot: 'chat.banner',
            title: { zh: '极光主题已开启', en: 'Aurora Active' },
            kind: 'badge',
            badgeText: { zh: '极光冰蓝', en: 'Aurora Cyan' },
          },
        ],
        'chat.header.actions': [
          {
            pluginId: 'markdown-exporter',
            pluginName: { zh: '导出 Markdown', en: 'Export Markdown' },
            slotDefId: 'export-md',
            slot: 'chat.header.actions',
            title: { zh: '导出', en: 'Export' },
            kind: 'button',
            actionId: 'export',
          },
        ],
        'chat.composer.actions': [],
        'botDetail.sections': [],
        'settings.panel': [],
        'message.card': [],
      },
      slashCommands: [],
      tools: [],
      plugins: [],
    });

    const { unmount } = render(
      <>
        <Sidebar />
        <ChatPane />
      </>,
    );

    await waitFor(() => expect(screen.getByTestId('plugin-slot-chat.header.actions')).toBeInTheDocument());
    expect(screen.queryByTestId('plugin-slot-home.banner')).not.toBeInTheDocument();
    expect(screen.queryByTestId('plugin-slot-chat.banner')).not.toBeInTheDocument();
    expect(screen.queryByText('工作区概览')).not.toBeInTheDocument();
    expect(screen.queryByText('极光主题已开启')).not.toBeInTheDocument();
    unmount();

    // WorkspacePage must NOT auto-popup OnboardingTour even when onboarding is uncompleted
    render(<WorkspacePage />);
    expect(screen.getByTestId('workspace-page')).toBeInTheDocument();
    expect(useUiStore.getState().onboardingOpen).toBe(false);
    expect(screen.queryByTestId('onboarding-tour-modal')).not.toBeInTheDocument();

    // Replayable on demand (e.g. from Settings -> About)
    useUiStore.getState().setOnboardingOpen(true);
    await waitFor(() => expect(screen.getByTestId('onboarding-tour-modal')).toBeInTheDocument());

    vi.restoreAllMocks();
  });

  it('supports livingState variants (thinking/searching/waiting/spawning/finished/failed), poke cycle, and omits Bell numeric badge', async () => {
    const { rerender } = render(
      <RokBotLivingAvatar id="bot-v10" name="V10" livingState="thinking" size={40} />,
    );
    expect(screen.getByTestId('living-avatar-orb')).toHaveAttribute('data-living-state', 'thinking');
    expect(screen.getByTestId('living-face-thinking')).toBeInTheDocument();

    rerender(<RokBotLivingAvatar id="bot-v10" name="V10" livingState="searching" size={40} />);
    expect(screen.getByTestId('living-face-searching')).toBeInTheDocument();

    rerender(<RokBotLivingAvatar id="bot-v10" name="V10" livingState="waiting" size={40} />);
    expect(screen.getByTestId('living-face-waiting')).toBeInTheDocument();

    rerender(<RokBotLivingAvatar id="bot-v10" name="V10" livingState="spawning" size={40} />);
    expect(screen.getByTestId('living-face-spawning')).toBeInTheDocument();

    rerender(<RokBotLivingAvatar id="bot-v10" name="V10" livingState="finished" size={40} />);
    expect(screen.getByTestId('living-face-finished')).toBeInTheDocument();

    rerender(<RokBotLivingAvatar id="bot-v10" name="V10" livingState="failed" size={40} />);
    expect(screen.getByTestId('living-face-failed')).toBeInTheDocument();

    // Poke cycles spin -> bounce -> nod
    rerender(<RokBotLivingAvatar id="bot-v10" name="V10" livingState="idle" pokeTrigger={1} size={40} />);
    expect(screen.getByTestId('living-avatar-orb')).toHaveAttribute('data-poke-effect', 'spin');

    rerender(<RokBotLivingAvatar id="bot-v10" name="V10" livingState="idle" pokeTrigger={2} size={40} />);
    expect(screen.getByTestId('living-avatar-orb')).toHaveAttribute('data-poke-effect', 'bounce');

    rerender(<RokBotLivingAvatar id="bot-v10" name="V10" livingState="idle" pokeTrigger={3} size={40} />);
    expect(screen.getByTestId('living-avatar-orb')).toHaveAttribute('data-poke-effect', 'nod');

    // Bell button has no numeric counter badge even when unreadNotificationCount > 0
    useSessionStore.setState({ unreadNotificationCount: 12, unreadNotificationIds: ['n-1'] });
    useRosterStore.setState({ agents: [makeAgent('a1', 'Bot')], selectedAgentId: null });
    render(<Sidebar />);
    const bell = screen.getByTestId('sidebar-notifications-btn');
    expect(bell).not.toHaveTextContent('12');
    expect(bell).not.toHaveTextContent('99+');
  });
});
