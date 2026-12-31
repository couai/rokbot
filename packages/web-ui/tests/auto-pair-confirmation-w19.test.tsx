import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App, { applyDesktopDeepLink } from '@/App';
import { LoginPage } from '@/components/login/LoginPage';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { DESKTOP_BRIDGE_VERSION, type DesktopDeepLink } from '@/transport/desktop-bridge';

describe('W19 auto-pair confirmation & untrusted URL/deep-link hardening', () => {
  const originalPair = useSessionStore.getState().pair;
  const originalInitSession = useSessionStore.getState().initSession;
  const originalRefreshHostContext = useSessionStore.getState().refreshHostContext;
  const originalLoadAgents = useRosterStore.getState().loadAgents;

  beforeEach(() => {
    window.history.replaceState({}, '', '/');
    delete (window as { rokbotDesktop?: unknown }).rokbotDesktop;
    document.documentElement.removeAttribute('data-theme');
    document.documentElement.classList.remove('dark');

    useSessionStore.setState({
      initialized: true,
      authenticated: false,
      activeAccount: null,
      accounts: [],
      savedAccounts: [],
      lang: 'en',
      appearance: 'light',
    });
    useUiStore.setState({
      route: 'login',
      pendingConnectLink: null,
      connectorsOpen: false,
      settingsOpen: false,
      toasts: [],
    });
  });

  afterEach(() => {
    cleanup();
    window.history.replaceState({}, '', '/');
    delete (window as { rokbotDesktop?: unknown }).rokbotDesktop;
    useSessionStore.setState({
      pair: originalPair,
      initSession: originalInitSession,
      refreshHostContext: originalRefreshHostContext,
    });
    useRosterStore.setState({ loadAgents: originalLoadAgents });
    vi.restoreAllMocks();
  });

  it('prefills ?url=&password=&auto=1 without calling pair() until the user clicks Confirm & Connect', async () => {
    const pairSpy = vi.fn().mockResolvedValue({
      id: 'acc-1',
      gatewayUrl: 'https://untrusted.example.com',
      deviceId: 'dev-1',
      label: 'Untrusted',
      pairedAt: 1,
    });
    const refreshSpy = vi.fn().mockResolvedValue(undefined);
    const loadAgentsSpy = vi.fn().mockResolvedValue(undefined);
    useSessionStore.setState({ pair: pairSpy, refreshHostContext: refreshSpy });
    useRosterStore.setState({ loadAgents: loadAgentsSpy });

    window.history.replaceState(
      {},
      '',
      '/?url=https%3A%2F%2Funtrusted.example.com&username=alice&password=secret-pass&auto=1',
    );

    render(<LoginPage />);

    expect(screen.getByTestId('login-connect-confirm-banner')).toBeInTheDocument();
    expect(screen.getByTestId('login-connect-confirm-url')).toHaveTextContent(
      'https://untrusted.example.com',
    );
    expect((screen.getByTestId('login-host-input') as HTMLInputElement).value).toBe(
      'https://untrusted.example.com',
    );
    expect((screen.getByTestId('login-username-input') as HTMLInputElement).value).toBe('alice');
    expect((screen.getByTestId('login-password-input') as HTMLInputElement).value).toBe(
      'secret-pass',
    );
    expect(pairSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('login-connect-confirm-btn'));

    await waitFor(() => {
      expect(pairSpy).toHaveBeenCalledTimes(1);
    });
    expect(pairSpy).toHaveBeenCalledWith({
      gatewayUrl: 'https://untrusted.example.com',
      username: 'alice',
      password: 'secret-pass',
      preferTailcat: false,
    });
    expect(refreshSpy).toHaveBeenCalledTimes(1);
    expect(loadAgentsSpy).toHaveBeenCalledTimes(1);
  });

  it('prefills ?connect=rokbot-local://...&auto=1 without auto-pairing and supports cancelling or confirming', async () => {
    const pairSpy = vi.fn().mockResolvedValue({
      id: 'acc-2',
      gatewayUrl: 'https://host.example.com:18080',
      deviceId: 'dev-2',
      label: 'Host',
      pairedAt: 1,
    });
    const refreshSpy = vi.fn().mockResolvedValue(undefined);
    const loadAgentsSpy = vi.fn().mockResolvedValue(undefined);
    useSessionStore.setState({ pair: pairSpy, refreshHostContext: refreshSpy });
    useRosterStore.setState({ loadAgents: loadAgentsSpy });

    const connectUri =
      'rokbot-local://connect?url=https%3A%2F%2Fhost.example.com%3A18080&username=alice&password=secret-pass&auto=1&tab=connectors&theme=dark';
    window.history.replaceState({}, '', `/?connect=${encodeURIComponent(connectUri)}`);

    const first = render(<LoginPage />);

    expect(screen.getByTestId('login-connect-confirm-banner')).toBeInTheDocument();
    expect(screen.getByTestId('login-connect-confirm-url')).toHaveTextContent(
      'https://host.example.com:18080',
    );
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(pairSpy).not.toHaveBeenCalled();

    // Dismissing clears the prefilled untrusted fields without calling pair()
    fireEvent.click(screen.getByTestId('login-connect-cancel-btn'));
    expect(screen.queryByTestId('login-connect-confirm-banner')).not.toBeInTheDocument();
    expect((screen.getByTestId('login-host-input') as HTMLInputElement).value).toBe(
      window.location.origin,
    );
    expect((screen.getByTestId('login-username-input') as HTMLInputElement).value).toBe('');
    expect((screen.getByTestId('login-password-input') as HTMLInputElement).value).toBe('');
    expect(pairSpy).not.toHaveBeenCalled();
    first.unmount();

    // Re-mounting with ?connect=... and explicitly confirming invokes pair() and opens requested tab
    window.history.replaceState({}, '', `/?connect=${encodeURIComponent(connectUri)}`);
    render(<LoginPage />);
    expect(pairSpy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('login-connect-confirm-btn'));

    await waitFor(() => {
      expect(pairSpy).toHaveBeenCalledTimes(1);
    });
    expect(pairSpy).toHaveBeenCalledWith({
      gatewayUrl: 'https://host.example.com:18080',
      username: 'alice',
      password: 'secret-pass',
      preferTailcat: false,
    });
    await waitFor(() => {
      expect(useUiStore.getState().connectorsOpen).toBe(true);
      expect(useUiStore.getState().connectorsTab).toBe('catalog');
    });
  });

  it('requires explicit confirmation for desktop rokbot-local://connect deep links with auto=1', async () => {
    const pairSpy = vi.fn().mockResolvedValue({
      id: 'acc-3',
      gatewayUrl: 'https://deep.example.com',
      deviceId: 'dev-3',
      label: 'Deep',
      pairedAt: 1,
    });
    const refreshSpy = vi.fn().mockResolvedValue(undefined);
    const loadAgentsSpy = vi.fn().mockResolvedValue(undefined);
    useSessionStore.setState({ pair: pairSpy, refreshHostContext: refreshSpy });
    useRosterStore.setState({ loadAgents: loadAgentsSpy });

    const actions = {
      setAppearance: vi.fn(),
      setPendingConnectLink: vi.fn((link: ReturnType<typeof useUiStore.getState>['pendingConnectLink']) =>
        useUiStore.setState({ pendingConnectLink: link }),
      ),
      setRoute: vi.fn((route: 'login' | 'workspace') => useUiStore.setState({ route })),
      openConnectors: vi.fn(),
      openSettings: vi.fn(),
    };

    const deepLink: DesktopDeepLink = {
      kind: 'connect',
      url: 'https://deep.example.com',
      username: 'bob',
      password: 'deep-password',
      auto: true,
      tab: 'settings',
      theme: 'dark',
    };

    applyDesktopDeepLink(deepLink, actions);

    expect(pairSpy).not.toHaveBeenCalled();
    expect(actions.setAppearance).toHaveBeenCalledWith('dark');
    expect(actions.setPendingConnectLink).toHaveBeenCalledWith(deepLink);
    expect(actions.setRoute).toHaveBeenCalledWith('login');

    // Also test live deep-link listener while LoginPage is mounted
    const holder: { onDeepLink?: (link: DesktopDeepLink) => void } = {};
    window.rokbotDesktop = {
      version: DESKTOP_BRIDGE_VERSION,
      navigation: {
        onDeepLink: (cb: (link: DesktopDeepLink) => void) => {
          holder.onDeepLink = cb;
          return () => {
            holder.onDeepLink = undefined;
          };
        },
      },
    } as never;

    render(<LoginPage />);

    expect(screen.getByTestId('login-connect-confirm-banner')).toBeInTheDocument();
    expect((screen.getByTestId('login-host-input') as HTMLInputElement).value).toBe(
      'https://deep.example.com',
    );
    expect((screen.getByTestId('login-username-input') as HTMLInputElement).value).toBe('bob');
    expect((screen.getByTestId('login-password-input') as HTMLInputElement).value).toBe(
      'deep-password',
    );
    expect(pairSpy).not.toHaveBeenCalled();

    // Deliver another connect deep link while LoginPage is open: still must not auto-pair
    act(() => {
      holder.onDeepLink?.({
        kind: 'connect',
        url: 'https://second-deep.example.com',
        password: 'second-password',
        auto: true,
        tab: 'settings',
      });
    });

    await waitFor(() => {
      expect((screen.getByTestId('login-host-input') as HTMLInputElement).value).toBe(
        'https://second-deep.example.com',
      );
    });
    expect(pairSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('login-connect-confirm-btn'));

    await waitFor(() => {
      expect(pairSpy).toHaveBeenCalledTimes(1);
    });
    expect(pairSpy).toHaveBeenCalledWith({
      gatewayUrl: 'https://second-deep.example.com',
      username: 'admin',
      password: 'second-password',
      preferTailcat: true,
    });
    await waitFor(() => {
      expect(useUiStore.getState().settingsOpen).toBe(true);
      expect(useUiStore.getState().settingsSection).toBe('account');
    });
  });

  it('routes App to LoginPage confirmation instead of auto-pairing when mounted with ?url=...&auto=1', async () => {
    const pairSpy = vi.fn().mockResolvedValue({
      id: 'acc-4',
      gatewayUrl: 'https://app-test.example.com',
      deviceId: 'dev-4',
      label: 'AppTest',
      pairedAt: 1,
    });
    const initSessionSpy = vi.fn().mockResolvedValue(null);
    useSessionStore.setState({
      initialized: true,
      authenticated: false,
      pair: pairSpy,
      initSession: initSessionSpy,
    });

    window.history.replaceState(
      {},
      '',
      '/?url=https%3A%2F%2Fapp-test.example.com&password=pw123&auto=1',
    );

    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId('login-connect-confirm-banner')).toBeInTheDocument();
    });
    expect(screen.getByTestId('login-connect-confirm-url')).toHaveTextContent(
      'https://app-test.example.com',
    );
    expect(pairSpy).not.toHaveBeenCalled();
  });

  it('rejects non-http(s)/non-tailcat URLs in ?url=, ?connect=, and applyDesktopDeepLink', () => {
    const pairSpy = vi.fn();
    useSessionStore.setState({ pair: pairSpy });

    const actions = {
      setAppearance: vi.fn(),
      setPendingConnectLink: vi.fn(),
      setRoute: vi.fn(),
      openConnectors: vi.fn(),
      openSettings: vi.fn(),
    };

    applyDesktopDeepLink(
      {
        kind: 'connect',
        url: 'javascript:alert(1)',
        password: 'pw',
        auto: true,
      },
      actions,
    );
    expect(actions.setPendingConnectLink).not.toHaveBeenCalled();
    expect(actions.setRoute).not.toHaveBeenCalled();
    expect(pairSpy).not.toHaveBeenCalled();

    window.history.replaceState({}, '', '/?url=javascript%3Aalert(1)&password=pw&auto=1');
    const first = render(<LoginPage />);
    expect(screen.queryByTestId('login-connect-confirm-banner')).not.toBeInTheDocument();
    expect(pairSpy).not.toHaveBeenCalled();
    first.unmount();

    window.history.replaceState(
      {},
      '',
      `/?connect=${encodeURIComponent('rokbot-local://connect?url=javascript:alert(1)&password=pw&auto=1')}`,
    );
    render(<LoginPage />);
    expect(screen.queryByTestId('login-connect-confirm-banner')).not.toBeInTheDocument();
    expect(pairSpy).not.toHaveBeenCalled();
  });
});
