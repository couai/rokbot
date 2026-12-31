import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ConnectorsCenterContent, ConnectorsModal } from '@/components/workspace/ConnectorsModal';
import { RichDomainCard } from '@/components/chat/cards/RichDomainCard';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

describe('Connectors OAuth UX, Gateways Tab, Hot Reload & In-Chat Auth Card', () => {
  beforeEach(() => {
    useSessionStore.setState({
      lang: 'zh',
      activeAccount: {
        id: 'acc-admin',
        gatewayUrl: 'http://127.0.0.1:18990',
        username: 'admin',
        role: 'admin',
        token: 'tok-1',
      } as never,
    });
    useRosterStore.setState({
      agents: [{ id: 'bot-1', name: 'Helper' } as never],
      selectedAgentId: 'bot-1',
    });
    useUiStore.setState({
      connectorsOpen: true,
      connectorsTab: 'catalog',
      pluginRuntimeRevision: 0,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('preserves custom HTTP MCP credentials through JSON/form editing and omits blank secrets on PATCH', async () => {
    const existing = {
      id: 'private-mcp', name: 'Internal', kind: 'mcp-http', enabled: true, url: 'https://mcp.example.org',
      accounts: [], disabledTools: [], status: 'auth-required' as const,
    };
    vi.spyOn(api, 'getConnectorsCatalog').mockResolvedValue([]);
    vi.spyOn(api, 'listConnectors').mockResolvedValue([existing]);
    vi.spyOn(api, 'listConnectorAccounts').mockResolvedValue([]);
    vi.spyOn(api, 'getComputers').mockResolvedValue({ available: true, computers: [] });
    const install = vi.spyOn(api, 'installConnector').mockResolvedValue(existing);
    const update = vi.spyOn(api, 'updateConnector').mockResolvedValue(existing);
    render(<ConnectorsModal />);
    await userEvent.click(screen.getByText('MCP'));
    await userEvent.click(screen.getByTestId('custom-mcp-mode-json'));
    const auth = { bearerToken: 'private-token' };
    const headers = { 'X-API-Key': 'private-key' };
    fireEvent.change(screen.getByTestId('custom-mcp-json-input'), { target: { value: 'private-token' } });
    await userEvent.click(screen.getByTestId('custom-mcp-submit-btn'));
    expect(install).not.toHaveBeenCalled();
    expect(useUiStore.getState().toasts.at(-1)?.message).toBe('MCP 配置 JSON 无效');
    fireEvent.change(screen.getByTestId('custom-mcp-json-input'), {
      target: { value: JSON.stringify({ name: 'New', kind: existing.kind, url: existing.url, auth, config: { headers } }) },
    });
    await userEvent.click(screen.getByTestId('custom-mcp-mode-form'));
    expect(screen.getByTestId('custom-mcp-token-input')).toHaveValue(auth.bearerToken);
    await userEvent.click(screen.getByTestId('custom-mcp-mode-json'));
    await userEvent.click(screen.getByTestId('custom-mcp-submit-btn'));
    expect(install).toHaveBeenCalledWith(expect.objectContaining({ auth, headers }));

    await userEvent.click(await screen.findByTestId('custom-mcp-edit-private-mcp'));
    expect(screen.getByTestId('custom-mcp-token-input')).toHaveValue('');
    expect(screen.getByTestId('custom-mcp-headers-input')).toHaveValue('');
    await userEvent.click(screen.getByTestId('custom-mcp-submit-btn'));
    expect(update).toHaveBeenCalledWith(existing.id, { name: existing.name, url: existing.url });
  });

  it('opens centered ConnectorAuthModal with copyable Redirect URI & Feishu credentials tab and submits real credentials', async () => {
    vi.spyOn(api, 'getConnectorsCatalog').mockResolvedValue([
      {
        id: 'google-calendar',
        name: 'Google Calendar',
        description: 'Events & meetings',
        category: 'office',
        transport: 'oauth',
        authType: 'oauth',
        connectionMode: 'gateway',
        composioToolkit: 'googlecalendar',
        oauthProvider: {
          authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
          tokenUrl: 'https://oauth2.googleapis.com/token',
          scopes: ['https://www.googleapis.com/auth/calendar.events'],
        },
      },
      {
        id: 'feishu',
        name: 'Feishu / Lark',
        description: 'Feishu docs & messages',
        category: 'comm',
        transport: 'oauth',
        authType: 'oauth',
        connectionMode: 'app-secret',
        authFields: [
          { key: 'appId', label: 'App ID', labelZh: 'App ID', type: 'text', required: true },
          { key: 'appSecret', label: 'App Secret', labelZh: 'App Secret', type: 'password', required: true },
        ],
      },
    ]);
    vi.spyOn(api, 'listConnectors').mockResolvedValue([]);
    vi.spyOn(api, 'listConnectorAccounts').mockResolvedValue([]);
    vi.spyOn(api, 'getComputers').mockResolvedValue({ available: true, computers: [] });
    const gwSpy = vi.spyOn(api, 'getConnectorGateways').mockResolvedValue({
      ok: true,
      composio: { configured: false, enabled: false, baseUrl: 'https://backend.composio.dev/api/v3.1', source: 'none' },
    });
    vi.spyOn(api, 'listConnectorPlugins').mockResolvedValue({ ok: true, revision: 1, packs: [], connectors: [] });
    vi.spyOn(api, 'getBotToolPermissions').mockResolvedValue({
      agentId: 'bot-1',
      defaultLevel: 'ask',
      tools: {},
      connectors: {},
    });
    vi.spyOn(api, 'beginConnectorOAuth').mockResolvedValue({
      ok: true,
      status: 'setup_required',
      needsSetup: true,
      connectorId: 'google-calendar',
      name: 'Google Calendar',
      redirectUri: 'http://127.0.0.1:18990/oauth/callback',
      authMethods: ['composio', 'oauth-app'],
      composioToolkit: 'googlecalendar',
      composioConfigured: false,
      defaults: {
        authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
        tokenUrl: 'https://oauth2.googleapis.com/token',
      },
    });
    const connectSpy = vi.spyOn(api, 'connectConnectorAccount').mockResolvedValue({
      id: 'acct-fs',
      connectorId: 'feishu',
      label: 'Feishu / Lark Account',
      status: 'active',
      health: { connectorId: 'feishu', ok: true, status: 'healthy', checkedAtMs: Date.now() },
    } as never);

    render(<ConnectorsModal />);
    await waitFor(() => expect(screen.getByTestId('connector-connect-google-calendar')).toBeInTheDocument());

    // Clicking Google Calendar Authorize opens centered ConnectorAuthModal with Redirect URI
    await userEvent.click(screen.getByTestId('connector-connect-google-calendar'));
    await waitFor(() => expect(screen.getByTestId('connector-auth-modal')).toBeInTheDocument());
    expect(screen.getByTestId('connector-oauth-redirect-uri')).toHaveValue('http://127.0.0.1:18990/oauth/callback');
    await userEvent.click(screen.getByTestId('connector-auth-modal-close'));

    // Clicking Feishu Authorize opens credentials tab directly and submits real appId/appSecret
    await userEvent.click(screen.getByTestId('connector-connect-feishu'));
    await waitFor(() => expect(screen.getByTestId('connector-cred-field-appId')).toBeInTheDocument());
    await userEvent.type(screen.getByTestId('connector-cred-field-appId'), 'cli_test');
    await userEvent.type(screen.getByTestId('connector-cred-field-appSecret'), 'sec_test');
    await userEvent.click(screen.getByTestId('connector-cred-submit-btn'));

    await waitFor(() => {
      expect(connectSpy).toHaveBeenCalledWith(
        'feishu',
        expect.objectContaining({
          appId: 'cli_test',
          appSecret: 'sec_test',
          verify: true,
        }),
      );
    });
  });

  it('uses desktop openExternal + status polling and avoids duplicate connectConnectorAccount when accountId is returned', async () => {
    const openExternal = vi.fn().mockResolvedValue(undefined);
    (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop = {
      version: 1,
      app: { openExternal },
    };

    vi.spyOn(api, 'getConnectorsCatalog').mockResolvedValue([
      {
        id: 'notion',
        name: 'Notion',
        description: 'Workspace docs',
        category: 'office',
        transport: 'streamable-http',
        authType: 'oauth',
        connectionMode: 'remote-mcp-oauth',
        mcpEndpointUrl: 'https://mcp.notion.com/mcp',
      },
    ]);
    vi.spyOn(api, 'listConnectors').mockResolvedValue([]);
    vi.spyOn(api, 'listConnectorAccounts').mockResolvedValue([]);
    vi.spyOn(api, 'getComputers').mockResolvedValue({ available: true, computers: [] });
    const gwSpy = vi.spyOn(api, 'getConnectorGateways').mockResolvedValue({
      ok: true,
      composio: { configured: false, enabled: false, baseUrl: 'https://backend.composio.dev/api/v3.1', source: 'none' },
    });
    vi.spyOn(api, 'listConnectorPlugins').mockResolvedValue({ ok: true, revision: 1, packs: [], connectors: [] });
    vi.spyOn(api, 'getBotToolPermissions').mockResolvedValue({
      agentId: 'bot-1',
      defaultLevel: 'ask',
      tools: {},
      connectors: {},
    });
    vi.spyOn(api, 'beginConnectorOAuth').mockResolvedValue({
      ok: true,
      strategy: 'mcp-dcr',
      authorizeUrl: 'https://auth.notion.com/authorize?state=st-poll-1',
      state: 'st-poll-1',
    });
    const statusSpy = vi.spyOn(api, 'getConnectorOAuthStatus').mockResolvedValue({
      ok: true,
      state: 'st-poll-1',
      connectorId: 'notion',
      status: 'completed',
      accountId: 'acct-notion-99',
    });
    const connectSpy = vi.spyOn(api, 'connectConnectorAccount');

    try {
      render(<ConnectorsModal />);
      await waitFor(() => expect(screen.getByTestId('connector-connect-notion')).toBeInTheDocument());
      await userEvent.click(screen.getByTestId('connector-connect-notion'));

      await waitFor(() => expect(openExternal).toHaveBeenCalledWith('https://auth.notion.com/authorize?state=st-poll-1'));
      await waitFor(() => expect(statusSpy).toHaveBeenCalledWith('st-poll-1'), { timeout: 3500 });
      await waitFor(() => expect(screen.queryByTestId('connector-auth-modal')).not.toBeInTheDocument());
      expect(connectSpy).not.toHaveBeenCalled();
    } finally {
      delete (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop;
    }
  });

  it('saves/tests Composio gateway and hot-reloads connector plugins from Gateways tab', async () => {
    vi.spyOn(api, 'getConnectorsCatalog').mockResolvedValue([]);
    vi.spyOn(api, 'listConnectors').mockResolvedValue([]);
    vi.spyOn(api, 'listConnectorAccounts').mockResolvedValue([]);
    vi.spyOn(api, 'getComputers').mockResolvedValue({ available: true, computers: [] });
    const gwSpy = vi.spyOn(api, 'getConnectorGateways').mockResolvedValue({
      ok: true,
      composio: { configured: false, enabled: false, baseUrl: 'https://backend.composio.dev/api/v3.1', source: 'none' },
    });
    vi.spyOn(api, 'listConnectorPlugins').mockResolvedValue({
      ok: true,
      revision: 2,
      packs: [
        {
          id: 'crmx-pack',
          name: 'CRM X Pack',
          version: '1.0.0',
          source: 'disk',
          connectorCount: 1,
          connectorIds: ['crmx'],
          loadedAtMs: Date.now(),
        },
      ],
      connectors: [],
    });
    vi.spyOn(api, 'getBotToolPermissions').mockResolvedValue({
      agentId: 'bot-1',
      defaultLevel: 'ask',
      tools: {},
      connectors: {},
    });
    const saveGwSpy = vi.spyOn(api, 'saveComposioGateway').mockImplementation(async () => {
      const configuredStatus = {
        configured: true,
        enabled: true,
        baseUrl: 'https://backend.composio.dev/api/v3.1',
        source: 'db' as const,
        apiKeyMasked: 'ak_t...1234',
      };
      gwSpy.mockResolvedValue({ ok: true, composio: configuredStatus });
      return { ok: true, composio: configuredStatus };
    });
    const testGwSpy = vi.spyOn(api, 'testComposioGateway').mockResolvedValue({ ok: true, latencyMs: 42 });
    const reloadSpy = vi.spyOn(api, 'reloadConnectorPlugins').mockResolvedValue({
      ok: true,
      revision: 3,
      packs: [],
      dynamicConnectorCount: 1,
      catalogCount: 38,
    });

    useUiStore.setState({ connectorsTab: 'gateways' });
    render(<ConnectorsModal />);
    await waitFor(() => expect(screen.getByTestId('connectors-gateways-tab')).toBeInTheDocument());

    await userEvent.type(screen.getByTestId('composio-apikey-input'), 'ak_test_key_1234');
    await userEvent.click(screen.getByTestId('composio-save-btn'));
    await waitFor(() =>
      expect(saveGwSpy).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'ak_test_key_1234', enabled: true })),
    );

    await waitFor(() => expect(screen.getByTestId('composio-test-btn')).not.toBeDisabled());
    await userEvent.click(screen.getByTestId('composio-test-btn'));
    await waitFor(() => expect(testGwSpy).toHaveBeenCalled());

    await userEvent.click(screen.getByTestId('connectors-hot-reload-btn'));
    await waitFor(() => expect(reloadSpy).toHaveBeenCalled());
  });

  it('renders ConnectorAuthCard via RichDomainCard and launches ConnectorAuthModal', async () => {
    vi.spyOn(api, 'listConnectorAccounts').mockResolvedValue([]);
    vi.spyOn(api, 'getConnectorsCatalog').mockResolvedValue([
      {
        id: 'notion',
        name: 'Notion',
        description: 'Docs & databases',
        category: 'office',
        transport: 'streamable-http',
        authType: 'oauth',
        connectionMode: 'remote-mcp-oauth',
      },
    ]);
    vi.spyOn(api, 'beginConnectorOAuth').mockResolvedValue({
      ok: true,
      status: 'setup_required',
      needsSetup: true,
      connectorId: 'notion',
      name: 'Notion',
      redirectUri: 'http://127.0.0.1:18990/oauth/callback',
    });

    render(
      <RichDomainCard
        cardType="connector-auth"
        title="Notion"
        subtitle="Connect Notion to search pages"
        data={{ connectorId: 'notion', name: 'Notion', status: 'auth-required', connectionMode: 'remote-mcp-oauth' }}
      />,
    );

    expect(screen.getByTestId('connector-auth-card-notion')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('connector-auth-card-btn-notion'));
    await waitFor(() => expect(screen.getByTestId('connector-auth-modal')).toBeInTheDocument());
  });

  it('uses single-column catalog rows when embedded, md:grid-cols-2 in modal, title tooltips, and badge on description row (#737)', async () => {
    vi.spyOn(api, 'getConnectorsCatalog').mockResolvedValue([
      {
        id: 'confluence',
        name: 'Confluence',
        description: 'Search Confluence pages & spaces',
        category: 'office',
        transport: 'streamable-http',
        authType: 'oauth',
        connectionMode: 'remote-mcp-oauth',
        mcpEndpointUrl: 'https://mcp.atlassian.com/v1/mcp',
      },
    ]);
    vi.spyOn(api, 'listConnectors').mockResolvedValue([]);
    vi.spyOn(api, 'listConnectorAccounts').mockResolvedValue([]);
    vi.spyOn(api, 'getComputers').mockResolvedValue({ available: true, computers: [] });
    vi.spyOn(api, 'getConnectorGateways').mockResolvedValue({
      ok: true,
      composio: { configured: false, enabled: false, baseUrl: 'https://backend.composio.dev/api/v3.1', source: 'none' },
    });
    vi.spyOn(api, 'listConnectorPlugins').mockResolvedValue({ ok: true, revision: 1, packs: [], connectors: [] });
    vi.spyOn(api, 'getBotToolPermissions').mockResolvedValue({
      agentId: 'bot-1',
      defaultLevel: 'ask',
      tools: {},
      connectors: {},
    });

    const { unmount } = render(<ConnectorsCenterContent embedded />);
    await waitFor(() => expect(screen.getByTestId('connector-card-confluence')).toBeInTheDocument());

    const embeddedGrid = screen.getByTestId('connectors-catalog-grid');
    expect(embeddedGrid).toHaveClass('grid-cols-1');
    expect(embeddedGrid).not.toHaveClass('sm:grid-cols-2');
    expect(embeddedGrid).not.toHaveClass('md:grid-cols-2');

    const nameEl = screen.getByText('Confluence');
    const descEl = screen.getByText('Search Confluence pages & spaces');
    const badgeEl = screen.getByText('MCP 一键');
    expect(nameEl).toHaveAttribute('title', 'Confluence');
    expect(descEl).toHaveAttribute('title', 'Search Confluence pages & spaces');
    expect(badgeEl.parentElement).not.toBe(nameEl.parentElement);
    expect(badgeEl.parentElement).toBe(descEl.parentElement);

    unmount();
    render(<ConnectorsModal />);
    await waitFor(() => expect(screen.getByTestId('connector-card-confluence')).toBeInTheDocument());

    const modalGrid = screen.getByTestId('connectors-catalog-grid');
    expect(modalGrid).toHaveClass('grid-cols-1');
    expect(modalGrid).toHaveClass('md:grid-cols-2');
    expect(modalGrid).not.toHaveClass('sm:grid-cols-2');
  });
});
