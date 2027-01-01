import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PluginStudioModal } from '@/components/plugins/PluginStudioModal';
import { McpBridgeSettingsPanel } from '@/components/settings/McpBridgeSettingsPanel';
import { RoutinesSubTab } from '@/components/detail/BotDetailSubTabs';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

describe('Issue #671: Web UI parity (Plugin Studio v3, ACP entry & unattendedPolicy)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useSessionStore.setState({
      lang: 'en',
      activeAccount: {
        id: 'acc-admin',
        label: 'Admin',
        gatewayUrl: 'http://127.0.0.1:18990',
        token: 'tok',
        user: { id: 'u1', username: 'admin', displayName: 'Admin', role: 'admin' },
      } as never,
    });
  });

  it('A1: exposes v3 builder sub-tabs and defaults JSON template to agent-notes', async () => {
    useUiStore.setState({ pluginStudioOpen: true });
    const createSpy = vi.spyOn(api, 'createCustomPlugin').mockResolvedValue({ ok: true } as never);

    render(<PluginStudioModal />);
    expect(screen.getByTestId('studio-tab-basic')).toBeInTheDocument();
    expect(screen.getByTestId('studio-tab-tools')).toBeInTheDocument();
    expect(screen.getByTestId('studio-tab-state-schedules')).toBeInTheDocument();
    expect(screen.getByTestId('studio-tab-permissions')).toBeInTheDocument();

    // Check JSON tab defaults to agent-notes template
    fireEvent.click(screen.getByTestId('studio-mode-json'));
    const jsonVal = (screen.getByTestId('studio-json-textarea') as HTMLTextAreaElement).value;
    expect(jsonVal).toContain('"agent-notes"');
    expect(jsonVal).toContain('"apiVersion": 3');

    // Switch back to Builder, add a tool, and verify generated manifest carries apiVersion: 3 & tools[]
    fireEvent.click(screen.getByTestId('studio-mode-builder'));
    fireEvent.click(screen.getByTestId('studio-tab-tools'));
    fireEvent.click(screen.getByTestId('studio-add-tool-btn'));
    fireEvent.click(screen.getByTestId('studio-submit-btn'));

    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1));
    const submitted = createSpy.mock.calls[0]![0]!.manifest as Record<string, unknown>;
    expect(submitted.apiVersion).toBe(3);
    expect(Array.isArray(submitted.tools)).toBe(true);
    expect((submitted.tools as unknown[]).length).toBe(1);
    expect(submitted.permissions as string[]).toContain('state:read');
    expect(submitted.permissions as string[]).toContain('tools:register');
  });

  it('B1: renders read-only ACP Agents section in MCP & Coding Bridge settings and gates Admin link', async () => {
    vi.spyOn(api, 'getMcpStatus').mockResolvedValue({
      enabled: true,
      endpointUrl: 'http://127.0.0.1:18990/mcp',
      serverName: 'rokbot',
      capabilities: { toolCount: 8, resourceCount: 2, resourceTemplateCount: 1, promptCount: 3 },
      toolDefinitions: [],
      tokensCount: 0,
    } as never);
    vi.spyOn(api, 'listMcpTokens').mockResolvedValue([]);
    vi.spyOn(api, 'listMcpHandoffs').mockResolvedValue([]);
    vi.spyOn(api, 'detectHostMcpClients').mockResolvedValue({ clients: [] } as never);
    vi.spyOn(api, 'listAcpAgents').mockResolvedValue({
      ok: true,
      canConfigure: true,
      agents: [
        {
          id: 'claude-code',
          name: 'Claude Code (ACP)',
          sandbox: 'workspace-write',
          accessScope: 'all',
          defaultModel: 'claude-sonnet',
        },
      ],
    });

    const { unmount } = render(<McpBridgeSettingsPanel />);
    await waitFor(() => expect(screen.getByText('Claude Code (ACP)')).toBeInTheDocument());
    expect(screen.getByTestId('acp-agents-settings-section')).toBeInTheDocument();
    expect(screen.getByTestId('acp-open-admin-link')).toHaveAttribute(
      'href',
      'http://127.0.0.1:18990/admin/#/execution',
    );
    unmount();

    // Member account should not see Configure in Admin link
    useSessionStore.setState({
      activeAccount: {
        id: 'acc-member',
        label: 'Member',
        gatewayUrl: 'http://127.0.0.1:18990',
        token: 'tok-m',
        user: { id: 'u2', username: 'member', displayName: 'Member', role: 'member' },
      } as never,
    });
    vi.spyOn(api, 'listAcpAgents').mockResolvedValue({ ok: true, canConfigure: false, agents: [] });
    render(<McpBridgeSettingsPanel />);
    await waitFor(() => expect(screen.getByTestId('acp-agents-settings-section')).toBeInTheDocument());
    expect(screen.queryByTestId('acp-open-admin-link')).not.toBeInTheDocument();
  });

  it('C1: exposes unattendedPolicy selector in RoutinesSubTab with role-scoped allow-all labels and warnings', async () => {
    vi.spyOn(api, 'getAgentAutomations').mockResolvedValue([]);
    const createSpy = vi.spyOn(api, 'createAgentAutomation').mockResolvedValue({
      id: 'auto-new',
      agentId: 'bot-1',
      name: 'Nightly Check',
      cron: '0 9 * * *',
      prompt: 'Check',
      enabled: true,
      unattendedPolicy: 'allow-read-only',
    } as never);

    const { unmount } = render(<RoutinesSubTab agentId="bot-1" />);
    fireEvent.click(screen.getByRole('button', { name: /add|new|\+/i }));
    await waitFor(() => expect(screen.getByTestId('routine-unattended-policy-select')).toBeInTheDocument());

    // Admin sees admin allow-all option and risk warning when selected
    fireEvent.click(screen.getByTestId('routine-unattended-policy-select'));
    await waitFor(() => expect(screen.getByText(/Allow all \(admin only\)|全部放行（仅管理员）/i)).toBeInTheDocument());
    fireEvent.click(screen.getByText(/Allow all \(admin only\)|全部放行（仅管理员）/i));
    await waitFor(() => expect(screen.getByTestId('routine-unattended-policy-risk-warning')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('routine-unattended-policy-select'));
    await waitFor(() => expect(screen.getByText(/allow-read-only/i)).toBeInTheDocument());
    fireEvent.click(screen.getByText(/allow-read-only/i));
    expect(screen.queryByTestId('routine-unattended-policy-risk-warning')).not.toBeInTheDocument();

    fireEvent.change(screen.getByTestId('routine-name-input'), { target: { value: 'Nightly Check' } });
    fireEvent.change(screen.getByTestId('routine-prompt-input'), { target: { value: 'Check' } });
    fireEvent.click(screen.getByTestId('routine-submit-btn'));
    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1));
    expect(createSpy.mock.calls[0]![1].unattendedPolicy).toBe('allow-read-only');

    // Detail view shows unattendedPolicy card and Edit persists updated policy
    const updateSpy = vi.spyOn(api, 'updateAgentAutomation').mockResolvedValue({
      id: 'auto-new',
      agentId: 'bot-1',
      name: 'Nightly Check',
      cron: '0 9 * * *',
      prompt: 'Check',
      enabled: true,
      unattendedPolicy: 'skip',
    } as never);
    fireEvent.click(screen.getByTestId('routine-item-auto-new'));
    await waitFor(() => expect(screen.getByTestId('routine-detail-policy-card')).toBeInTheDocument());
    expect(screen.getByTestId('routine-detail-policy-card')).toHaveTextContent(/allow-read-only/i);
    fireEvent.click(screen.getByTestId('routine-detail-policy-edit-btn'));
    await waitFor(() => expect(screen.getByTestId('routine-unattended-policy-select')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('routine-unattended-policy-select'));
    await waitFor(() => expect(screen.getByText(/skip —/i)).toBeInTheDocument());
    fireEvent.click(screen.getByText(/skip —/i));
    fireEvent.click(screen.getByTestId('routine-submit-btn'));
    await waitFor(() => expect(updateSpy).toHaveBeenCalledTimes(1));
    expect(updateSpy.mock.calls[0]![2].unattendedPolicy).toBe('skip');
    unmount();

    // Member DOES see allow-all with personal/standard tools label and exclusion warning
    useSessionStore.setState({
      activeAccount: {
        id: 'acc-member',
        label: 'Member',
        gatewayUrl: 'http://127.0.0.1:18990',
        token: 'tok-m',
        user: { id: 'u2', username: 'member', displayName: 'Member', role: 'member' },
      } as never,
    });
    createSpy.mockClear();
    createSpy.mockResolvedValue({
      id: 'auto-member-all',
      agentId: 'bot-1',
      name: 'Member Routine',
      cron: '0 9 * * *',
      prompt: 'Check personal inbox',
      enabled: true,
      unattendedPolicy: 'allow-all',
    } as never);
    render(<RoutinesSubTab agentId="bot-1" />);
    fireEvent.click(screen.getByRole('button', { name: /add|new|\+/i }));
    await waitFor(() => expect(screen.getByTestId('routine-unattended-policy-select')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('routine-unattended-policy-select'));
    await waitFor(() =>
      expect(screen.getByText(/Auto-allow \(personal & standard tools\)|自动放行（仅个人与常规工具）/i)).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByText(/Auto-allow \(personal & standard tools\)|自动放行（仅个人与常规工具）/i));
    await waitFor(() => expect(screen.getByTestId('routine-unattended-policy-risk-warning')).toBeInTheDocument());
    expect(screen.getByTestId('routine-unattended-policy-risk-warning')).toHaveTextContent(
      /admin-shared connectors|管理员共享连接器/i,
    );
    fireEvent.change(screen.getByTestId('routine-name-input'), { target: { value: 'Member Routine' } });
    fireEvent.change(screen.getByTestId('routine-prompt-input'), { target: { value: 'Check personal inbox' } });
    fireEvent.click(screen.getByTestId('routine-submit-btn'));
    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1));
    expect(createSpy.mock.calls[0]![1].unattendedPolicy).toBe('allow-all');
  });
});
