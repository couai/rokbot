import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clampLightboxInteractivePan, LightboxModal } from '@/components/chat/LightboxModal';
import { BotDetailPanel } from '@/components/detail/BotDetailPanel';
import { AccountSettingsPanel, NotificationsSettingsPanel } from '@/components/settings/SettingsPanelsA';
import { AutoReviewSettingsPanel } from '@/components/settings/SettingsPanelsB';
import { computeUnreadBadgeCount } from '@/stores/sse-coordinator';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api, DESKTOP_BRIDGE_VERSION } from '@/transport';

describe('R51 Desktop Polish: Notifications, Context Bar, and Lightbox Drag/Click', () => {
  const originalDesktop = window.rokbotDesktop;

  beforeEach(() => {
    window.localStorage.clear();
    useSessionStore.setState({
      lang: 'zh',
      hostId: 'h-r51',
      hostSettings: {
        pinnedAgentIds: [],
        sidebarSections: [],
        notifications: { isEnabled: false },
        playNotificationSound: true,
        botColorInChatEnabled: false,
        localToolPermission: 'ask',
      },
    });
    useUiStore.setState({
      rightPanelOpen: true,
      rightPanelTab: 'detail',
      toasts: [],
      lightbox: null,
    });
  });

  afterEach(() => {
    window.rokbotDesktop = originalDesktop;
    vi.restoreAllMocks();
  });

  it('scales BotDetailPanel overview context bar strictly to used/total even when breakdown contains remaining', async () => {
    useRosterStore.setState({
      selectedAgentId: 'bot-ctx',
      agents: [{ id: 'bot-ctx', name: 'CtxBot', isGroup: false } as never],
    });
    vi.spyOn(api, 'getContextDetail').mockResolvedValue({
      usedTokens: 335000,
      contextWindowTokens: 1000000,
      breakdown: {
        remaining: 665000,
        system: 200000,
        conversation: 135000,
      },
    } as never);
    vi.spyOn(api, 'getUsageReport').mockResolvedValue({ totals: { total: 0, requests: 0 }, dimensions: {} } as never);
    vi.spyOn(api, 'getModelSummary').mockResolvedValue({ ok: true, profiles: [], botRoutes: {} } as never);

    render(<BotDetailPanel />);

    const fill = await screen.findByTestId('detail-context-fill');
    expect(fill.style.width).toBe('33.5%');
  });

  it('allows dragging images in LightboxModal (including 100% small images) and marks header/modal no-drag', async () => {
    expect(clampLightboxInteractivePan(120, -80, 1, 250, 250, 1200, 800)).toEqual({ x: 120, y: -80 });
    expect(clampLightboxInteractivePan(999, -999, 1, 250, 250, 1200, 800)).toEqual({ x: 475, y: -275 });
    expect(clampLightboxInteractivePan(999, -999, 2, 600, 400, 1000, 600)).toEqual({ x: 100, y: -100 });
    expect(clampLightboxInteractivePan(Number.NaN, 10, 1, 250, 250, 1200, 800)).toEqual({ x: 0, y: 0 });

    useUiStore.getState().openLightbox(
      [{ id: 'qr-1', name: 'qr.png', src: 'data:image/png;base64,iVBORw0KGgo=' }],
      0,
    );

    render(<LightboxModal />);
    const modal = screen.getByTestId('lightbox-modal');
    const header = screen.getByTestId('lightbox-header');
    const viewport = screen.getByTestId('lightbox-viewport');
    expect(modal.className).toContain('rok-titlebar-no-drag');
    expect(header.className).toContain('rok-titlebar-no-drag');

    const img = screen.getByAltText('qr.png');
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 1200,
      bottom: 800,
      width: 1200,
      height: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);
    Object.defineProperty(img, 'clientWidth', { configurable: true, value: 250 });
    Object.defineProperty(img, 'clientHeight', { configurable: true, value: 250 });

    const dispatchPtr = (type: string, clientX: number, clientY: number) => {
      const ev = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX, clientY });
      Object.defineProperty(ev, 'pointerId', { value: 1 });
      Object.defineProperty(ev, 'pointerType', { value: 'mouse' });
      act(() => {
        img.dispatchEvent(ev);
      });
    };
    dispatchPtr('pointerdown', 400, 300);
    dispatchPtr('pointermove', 480, 350);
    dispatchPtr('pointerup', 480, 350);

    expect(img.style.transform).toContain('translate3d(80px, 50px, 0)');
  });

  it('hides haptics & browser notif permission on Desktop, keeps toggle ON on legacy host, and forces test alert', async () => {
    const showMock = vi.fn(async () => undefined);
    const setPrefsMock = vi.fn(async (p) => ({
      enabled: p.enabled ?? true,
      playSound: true,
      sound: 'ping-1-open-blip',
      frequency: 'every-reply',
      showBadge: true,
    }));
    window.rokbotDesktop = {
      version: DESKTOP_BRIDGE_VERSION,
      platform: 'win32',
      notify: {
        show: showMock,
        playSound: vi.fn(async () => undefined),
        setBadge: vi.fn(async () => undefined),
        getPermission: vi.fn(async () => 'granted'),
        getPreferences: vi.fn(async () => ({
          enabled: false,
          playSound: true,
          sound: 'ping-1-open-blip',
          frequency: 'every-reply',
          showBadge: true,
        })),
        setPreferences: setPrefsMock,
      },
    } as never;

    // Simulate legacy host omitting `notifications` in setHostSettings response
    vi.spyOn(api, 'setHostSettings').mockResolvedValue({
      pinnedAgentIds: [],
      sidebarSections: [],
    } as never);
    vi.spyOn(api, 'getNotificationSettings').mockResolvedValue({ frequency: 'every-reply' });
    vi.spyOn(api, 'testPush').mockRejectedValue(Object.assign(new Error('页面不存在'), { status: 404 }));
    vi.spyOn(api, 'sendTestNotification').mockRejectedValue(Object.assign(new Error('页面不存在'), { status: 404 }));

    render(<NotificationsSettingsPanel />);

    expect(screen.queryByText('触感反馈')).not.toBeInTheDocument();
    expect(screen.queryByText(/浏览器通知权限/)).not.toBeInTheDocument();

    const toggle = screen.getByTestId('settings-notifications-enabled-switch');
    fireEvent.click(toggle);

    await waitFor(() => {
      expect(useSessionStore.getState().hostSettings.notifications?.isEnabled).toBe(true);
    });
    expect(setPrefsMock).toHaveBeenCalledWith({ enabled: true });

    fireEvent.click(screen.getByTestId('settings-send-test-push-btn'));
    await waitFor(() => {
      expect(showMock).toHaveBeenCalledWith(expect.objectContaining({ force: true }));
    });
  });

  it('computes taskbar badge count solely from visible unread/pending bots, not stale notifications', () => {
    useRosterStore.setState({
      agents: [
        { id: 'b1', name: '通用 bot', hasUnread: false, unreadCount: 0 } as never,
        { id: 'b2', name: '统计分析', hasUnread: false, unreadCount: 0 } as never,
      ],
    });
    useSessionStore.setState({
      unreadNotificationCount: 5,
      activityInboxUnreadCount: 3,
    });
    expect(computeUnreadBadgeCount()).toBe(0);

    useRosterStore.setState({
      agents: [
        { id: 'b1', name: '通用 bot', hasUnread: true, unreadCount: 2 } as never,
        { id: 'b2', name: '统计分析', hasUnread: false, unreadCount: 0 } as never,
      ],
    });
    expect(computeUnreadBadgeCount()).toBe(1);
  });

  it('renders prominent Desktop Startup card with working open-at-login switch', async () => {
    const setOpenAtLoginMock = vi.fn(async (v: boolean) => v);
    window.rokbotDesktop = {
      version: DESKTOP_BRIDGE_VERSION,
      platform: 'win32',
      app: {
        getOpenAtLogin: vi.fn(async () => false),
        setOpenAtLogin: setOpenAtLoginMock,
        getRuntimePreferences: vi.fn(async () => ({
          spellCheckEnabled: true,
          hardwareAccelerationEnabled: true,
        })),
      },
    } as never;

    render(<AccountSettingsPanel />);

    expect(screen.getByTestId('settings-desktop-startup-section')).toBeInTheDocument();
    const sw = screen.getByTestId('settings-open-at-login-switch');
    fireEvent.click(sw);

    await waitFor(() => {
      expect(setOpenAtLoginMock).toHaveBeenCalledWith(true);
    });
  });

  it('shows high-risk command approval switch only to admins and persists false when toggled off', async () => {
    const setHostSettingsSpy = vi.spyOn(api, 'setHostSettings').mockResolvedValue({
      ...useSessionStore.getState().hostSettings,
      highRiskCommandApprovalEnabled: false,
    });

    // Member account must NOT see the switch
    useSessionStore.setState({
      activeAccount: { user: { id: 'm1', username: 'member', role: 'member' } } as never,
    });
    const { unmount } = render(<AutoReviewSettingsPanel />);
    expect(screen.queryByTestId('settings-high-risk-approval-switch')).not.toBeInTheDocument();
    unmount();

    // Admin account sees the switch and toggling calls setHostSettings
    useSessionStore.setState({
      activeAccount: { user: { id: 'a1', username: 'admin', role: 'admin' } } as never,
    });
    render(<AutoReviewSettingsPanel />);
    const sw = screen.getByTestId('settings-high-risk-approval-switch');
    expect(sw).toBeInTheDocument();
    fireEvent.click(sw);
    await waitFor(() => {
      expect(setHostSettingsSpy).toHaveBeenCalledWith({ highRiskCommandApprovalEnabled: false });
    });
  });
});
