import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary } from '@rokbot/protocol';
import { LightboxModal } from '@/components/chat/LightboxModal';
import { PluginMarketplacePanel } from '@/components/plugins/PluginMarketplacePanel';
import { NewBotDialog } from '@/components/workspace/NewBotDialog';
import { Sidebar } from '@/components/workspace/Sidebar';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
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
    isGroup: false,
    hasUnread: false,
    unreadCount: 0,
    isActive: false,
    ...patch,
  } as AgentSummary;
}

describe('Round 3 Track B Parity (B1–B3)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      hadSession: true,
      lang: 'en',
      activeAccount: {
        id: 'acc-admin',
        gatewayUrl: 'http://127.0.0.1:18990',
        deviceId: 'dev-1',
        label: 'Admin',
        pairedAt: 1,
        user: { id: 'u1', username: 'admin', displayName: 'Admin', role: 'admin' },
      },
      hostSettings: {
        pinnedAgentIds: [],
        sidebarSections: [],
        notifications: { isEnabled: true },
      } as never,
      trays: [],
      unreadNotificationCount: 0,
    });
    useRosterStore.setState({
      agents: [
        makeAgent('bot-1', 'Alpha', { hasUnread: true, unreadCount: 2 }),
        makeAgent('bot-2', 'Beta'),
        makeAgent('grp-1', 'GroupChat', { isGroup: true }),
        makeAgent('hid-1', 'HiddenBot', { isHiddenFromSidebar: true }),
      ],
      selectedAgentId: 'bot-1',
      listArrangement: 'lastMessage',
    });
    useUiStore.setState({
      lightbox: null,
      newBotOpen: false,
      toasts: [],
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('B1: api.readAttachmentImage forwards optional agentId and LightboxModal forwards image to chosen target bot', async () => {
    const rpcSpy = vi.spyOn(api.transport, 'rpc').mockImplementation(async (method, args) => {
      if (method === 'readAttachmentImage') {
        return { dataUrl: 'data:image/png;base64,iVBORw0KGgo=' };
      }
      if (method === 'uploadAttachment') {
        return { path: '/uploads/fwd.png' };
      }
      if (method === 'sendPrompt') {
        return { accepted: true, messageId: 'm1' };
      }
      return { args };
    });

    await api.readAttachmentImage('/att/a.png', 'bot-1');
    expect(rpcSpy).toHaveBeenCalledWith('readAttachmentImage', {
      path: '/att/a.png',
      agentId: 'bot-1',
    });

    useUiStore.setState({
      lightbox: {
        index: 0,
        images: [
          {
            id: 'img-1',
            src: 'data:image/png;base64,AQID',
            name: 'photo.png',
            path: '/att/photo.png',
            agentId: 'bot-1',
          },
        ],
      },
    });

    render(<LightboxModal />);
    fireEvent.click(screen.getByTestId('lightbox-forward-btn'));
    expect(screen.getByTestId('lightbox-forward-popover')).toBeInTheDocument();

    // Hidden and group bots are excluded from target list
    expect(screen.getByTestId('lightbox-forward-target-bot-2')).toBeInTheDocument();
    expect(screen.queryByTestId('lightbox-forward-target-grp-1')).toBeNull();
    expect(screen.queryByTestId('lightbox-forward-target-hid-1')).toBeNull();

    fireEvent.change(screen.getByTestId('lightbox-forward-caption'), {
      target: { value: 'Check this chart' },
    });
    fireEvent.click(screen.getByTestId('lightbox-forward-target-bot-2'));

    await waitFor(() => {
      expect(rpcSpy).toHaveBeenCalledWith(
        'uploadAttachment',
        expect.objectContaining({
          agentId: 'bot-2',
          filename: 'photo.png',
          bytesBase64: 'AQID',
        }),
        expect.anything(),
      );
    });
    expect(rpcSpy).toHaveBeenCalledWith(
      'sendPrompt',
      expect.objectContaining({
        agentId: 'bot-2',
        prompt: 'Check this chart',
        attachmentPaths: ['/uploads/fwd.png'],
        attachmentNames: ['photo.png'],
      }),
    );
  });

  it('B2: Sidebar supports Mark all read (POST /local/agents/read-all) and Duplicate Bot context menu action', async () => {
    const reqSpy = vi.spyOn(api.transport, 'request').mockResolvedValue({
      status: 200,
      headers: {},
      data: { ok: true, cleared: 1 },
    });
    const dupAgent = makeAgent('bot-1-copy', 'Alpha Copy');
    const dupSpy = vi.spyOn(api, 'duplicateAgent').mockResolvedValue({ agent: dupAgent });
    vi.spyOn(api, 'listAgents').mockResolvedValue([
      makeAgent('bot-1', 'Alpha'),
      makeAgent('bot-2', 'Beta'),
      dupAgent,
    ]);

    render(<Sidebar />);

    // Top-left header has no inline mark-all-read button; right-click bell opens menu with it
    expect(screen.queryByTestId('sidebar-mark-all-read')).not.toBeInTheDocument();
    const bellBtn = screen.getByTestId('sidebar-notifications-btn');
    fireEvent.contextMenu(bellBtn, { clientX: 80, clientY: 36 });
    const markAllBtn = await screen.findByTestId('sidebar-mark-all-read');
    fireEvent.click(markAllBtn);

    await waitFor(() => {
      expect(reqSpy).toHaveBeenCalledWith(
        expect.objectContaining({ method: 'POST', path: '/local/agents/read-all' }),
      );
    });
    expect(useRosterStore.getState().agents.every((a) => !a.hasUnread)).toBe(true);

    // Open context menu on bot-1 row and trigger Duplicate Bot
    const botRow = screen.getByTestId('sidebar-agent-bot-1');
    fireEvent.contextMenu(botRow, { clientX: 40, clientY: 80 });
    const dupMenuBtn = await screen.findByTestId('sidebar-menu-duplicate');
    fireEvent.click(dupMenuBtn);

    await waitFor(() => {
      expect(dupSpy).toHaveBeenCalledWith('bot-1');
    });
    expect(useRosterStore.getState().selectedAgentId).toBe('bot-1-copy');
  });

  it('B3a: NewBotDialog shows full living bot avatars in shape cells, omits global style picker, and pins bottom footer', async () => {
    const createBotSpy = vi.spyOn(api, 'createAgent').mockResolvedValue({
      agent: makeAgent('bot-custom-1', 'SQL Helper'),
      transcript: [],
    });

    useUiStore.setState({ newBotOpen: true });
    render(<NewBotDialog />);

    expect(screen.queryByTestId('new-bot-styles')).not.toBeInTheDocument();
    expect(screen.queryByTestId('new-bot-templates')).not.toBeInTheDocument();
    expect(screen.queryByTestId('new-bot-host-templates')).not.toBeInTheDocument();
    expect(screen.getByTestId('new-bot-scroll-body').contains(screen.getByTestId('new-bot-footer'))).toBe(false);
    // Shape buttons display full RokBotLivingAvatar widgets rather than bare outlines
    expect(screen.getByTestId('new-bot-shapes').querySelectorAll('[data-living-state]').length).toBeGreaterThanOrEqual(6);

    fireEvent.change(screen.getByTestId('new-bot-name-input'), {
      target: { value: 'SQL Helper' },
    });
    expect((screen.getByTestId('new-bot-name-input') as HTMLInputElement).value).toBe('SQL Helper');
    fireEvent.click(screen.getByTestId('new-bot-submit-btn'));

    await waitFor(() => {
      expect(createBotSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'SQL Helper',
        }),
      );
      expect(createBotSpy.mock.calls[0]![0]).not.toHaveProperty('avatarStyle');
    });
  });

  it('B3b: PluginMarketplacePanel validates URL/required fields inline and supports Reset defaults', async () => {
    vi.spyOn(api, 'getPluginMarketplace').mockResolvedValue({
      items: [
        {
          id: 'webhook-notifier',
          name: { en: 'Webhook Notifier', zh: 'Webhook 通知' },
          description: { en: 'Send webhooks', zh: '发送 Webhook' },
          version: '1.0.0',
          author: 'RokBot',
          icon: 'plug',
          category: 'automation',
          installed: true,
          enabled: true,
          configSchema: [
            {
              key: 'webhookUrl',
              label: { en: 'Webhook URL', zh: 'Webhook 地址' },
              type: 'string',
              defaultValue: 'https://example.com/hook',
              required: true,
            } as never,
          ],
        },
      ],
    } as never);
    vi.spyOn(api, 'listPlugins').mockResolvedValue({
      machines: [
        {
          machineId: 'local',
          plugins: [
            {
              id: 'webhook-notifier',
              enabled: true,
              config: { webhookUrl: 'https://example.com/hook' },
            },
          ],
        },
      ],
    } as never);
    vi.spyOn(api, 'listConnectors').mockResolvedValue([]);
    vi.spyOn(api, 'listConnectorAccounts').mockResolvedValue([]);
    const updateSpy = vi.spyOn(api, 'updatePluginConfig').mockResolvedValue({ ok: true } as never);

    render(<PluginMarketplacePanel />);
    const configBtn = await screen.findByTestId('plugin-config-btn-webhook-notifier');
    fireEvent.click(configBtn);

    const input = screen.getByTestId('plugin-config-input-webhook-notifier-webhookUrl') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'not-a-valid-url' } });
    fireEvent.click(screen.getByTestId('plugin-config-save-webhook-notifier'));

    expect(
      screen.getByTestId('plugin-config-error-webhook-notifier-webhookUrl'),
    ).toBeInTheDocument();
    expect(updateSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('plugin-config-reset-webhook-notifier'));
    expect(input.value).toBe('https://example.com/hook');
    expect(screen.queryByTestId('plugin-config-error-webhook-notifier-webhookUrl')).toBeNull();

    fireEvent.click(screen.getByTestId('plugin-config-save-webhook-notifier'));
    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledWith('webhook-notifier', {
        webhookUrl: 'https://example.com/hook',
      });
    });
  });
});
