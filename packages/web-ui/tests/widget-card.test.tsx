import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FormTranscriptEntry } from '@rokbot/protocol';
import { TranscriptEntryCard } from '@/components/chat/TranscriptEntryCard';
import { useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';
import { DESKTOP_BRIDGE_VERSION, type RokBotDesktopBridge } from '@/transport/desktop-bridge';
import { DesktopTransport } from '@/transport/desktop-transport';

function makeWidgetEntry(patch: Partial<FormTranscriptEntry> = {}): FormTranscriptEntry {
  return {
    id: 'widget-entry-1',
    seq: 1,
    timestampMs: 1000,
    kind: 'form',
    requestId: 'req-1',
    formType: 'widget',
    prompt: '请选择方案',
    fields: [],
    options: [{ label: '方案 A' }, { label: 'Red', value: 'I pick red' }, { label: 'Empty', value: '' }],
    status: 'pending',
    resolved: false,
    ...patch,
  };
}

function renderFormCard(entry: FormTranscriptEntry) {
  useChatStore.setState({
    entriesByAgent: { 'bot-1': [entry] },
  });
  return render(
    <TranscriptEntryCard
      agentId="bot-1"
      item={{ kind: 'entry', entry }}
      allEntries={[entry]}
      allImages={[]}
      showAuthorHeader={false}
      onOpenToolDrawer={vi.fn()}
    />,
  );
}

describe('FormCard widget interactions', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      accounts: [],
      lang: 'zh',
      appearance: 'light',
      hostSettings: { pinnedAgentIds: [], sidebarSections: [], notifications: { isEnabled: false } },
      cache: null,
    });
    useRosterStore.setState({ agents: [] });
    useUiStore.setState({ toasts: [] });
    useChatStore.setState({
      entriesByAgent: {},
      multiSelectMode: false,
      selectedEntryIds: [],
    });
  });

  it('sends a string label when option object omits value', async () => {
    const spy = vi.spyOn(api, 'respondToWidget').mockResolvedValue(null);
    const entry = makeWidgetEntry();
    renderFormCard(entry);

    fireEvent.click(screen.getByRole('button', { name: '方案 A' }));

    await waitFor(() => {
      expect(spy).toHaveBeenCalledWith('bot-1', 'widget-entry-1', '方案 A');
    });
    const updated = useChatStore.getState().entriesByAgent['bot-1']?.[0];
    expect(updated?.kind === 'form' && updated.resolved).toBe(true);
  });

  it('sends explicit value when option provides non-empty value and falls back to label when value is empty', async () => {
    const spy = vi.spyOn(api, 'respondToWidget').mockResolvedValue(null);

    const first = renderFormCard(makeWidgetEntry({ id: 'w-val' }));
    fireEvent.click(screen.getByRole('button', { name: 'Red' }));
    await waitFor(() => {
      expect(spy).toHaveBeenCalledWith('bot-1', 'w-val', 'I pick red');
    });
    first.unmount();

    renderFormCard(makeWidgetEntry({ id: 'w-empty' }));
    fireEvent.click(screen.getByRole('button', { name: 'Empty' }));
    await waitFor(() => {
      expect(spy).toHaveBeenCalledWith('bot-1', 'w-empty', 'Empty');
    });
  });

  it('normalises object value passed directly to api.respondToWidget', async () => {
    const rpcMock = vi.fn().mockResolvedValue({ accepted: true });
    const origRpc = api.transport.rpc;
    api.transport.rpc = rpcMock;
    try {
      await api.respondToWidget('bot-1', 'e-1', { label: 'Option Only Label' });
      expect(rpcMock).toHaveBeenCalledWith('respondToWidget', {
        agentId: 'bot-1',
        entryId: 'e-1',
        value: 'Option Only Label',
      });
    } finally {
      api.transport.rpc = origRpc;
    }
  });

  it('rolls back resolved state and shows danger toast when respondToWidget rejects', async () => {
    vi.spyOn(api, 'respondToWidget').mockRejectedValue(new Error('HTTP 400 invalid value'));
    renderFormCard(makeWidgetEntry());

    fireEvent.click(screen.getByRole('button', { name: '方案 A' }));

    await waitFor(() => {
      const toasts = useUiStore.getState().toasts;
      expect(toasts.some((t) => t.tone === 'danger' && t.message.includes('HTTP 400 invalid value'))).toBe(
        true,
      );
    });

    const entryAfter = useChatStore.getState().entriesByAgent['bot-1']?.[0];
    expect(entryAfter?.kind === 'form' && entryAfter.resolved).toBe(false);
    expect(screen.getByRole('button', { name: '方案 A' })).toBeInTheDocument();
  });

  it('rolls back resolved state when Host returns { accepted: false }', async () => {
    vi.spyOn(api, 'respondToWidget').mockResolvedValue({ accepted: false });
    const refreshSpy = vi.spyOn(useChatStore.getState(), 'refreshTail').mockResolvedValue();
    renderFormCard(makeWidgetEntry());

    fireEvent.click(screen.getByRole('button', { name: '方案 A' }));

    await waitFor(() => {
      const toasts = useUiStore.getState().toasts;
      expect(toasts.some((t) => t.tone === 'danger')).toBe(true);
    });

    const entryAfter = useChatStore.getState().entriesByAgent['bot-1']?.[0];
    expect(entryAfter?.kind === 'form' && entryAfter.resolved).toBe(false);
    expect(refreshSpy).toHaveBeenCalledWith('bot-1');
  });

  it('supports multiSelect widgets and joins selected values with newline', async () => {
    const spy = vi.spyOn(api, 'respondToWidget').mockResolvedValue(null);
    const entry = makeWidgetEntry({
      id: 'w-multi',
      multiSelect: true,
      options: [{ label: 'Alpha' }, { label: 'Beta', value: 'b-val' }, { label: 'Gamma' }],
    });
    renderFormCard(entry);

    fireEvent.click(screen.getByRole('button', { name: 'Alpha' }));
    fireEvent.click(screen.getByRole('button', { name: 'Beta' }));
    expect(spy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '提交' }));
    await waitFor(() => {
      expect(spy).toHaveBeenCalledWith('bot-1', 'w-multi', 'Alpha\nb-val');
    });
  });

  it('supports multi-step widgets and formats combined answer as Host expects', async () => {
    const spy = vi.spyOn(api, 'respondToWidget').mockResolvedValue(null);
    const entry = makeWidgetEntry({
      id: 'w-steps',
      prompt: 'Trip',
      options: [],
      steps: [
        { prompt: 'Where?', options: [{ label: 'Paris' }, { label: 'Rome' }] },
        { prompt: 'When?', options: [{ label: 'May' }, { label: 'June' }] },
      ],
    });
    renderFormCard(entry);

    expect(screen.getByText('1 / 2')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Rome' }));
    expect(spy).not.toHaveBeenCalled();

    expect(screen.getByText('2 / 2')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'June' }));

    await waitFor(() => {
      expect(spy).toHaveBeenCalledWith('bot-1', 'w-steps', 'Where?\nRome\n\nWhen?\nJune');
    });
  });

  it('strips Electron IPC wrapper prefix in DesktopTransport.rpc', async () => {
    const bridge: RokBotDesktopBridge = {
      version: DESKTOP_BRIDGE_VERSION,
      platform: 'darwin',
      app: { info: vi.fn(), checkForUpdates: vi.fn(), openExternal: vi.fn() },
      accounts: {
        list: vi.fn().mockResolvedValue([]),
        active: vi.fn().mockResolvedValue(null),
        pair: vi.fn(),
        switchTo: vi.fn(),
        remove: vi.fn(),
        onChanged: vi.fn(() => () => {}),
      },
      host: {
        request: vi.fn(),
        rpc: vi
          .fn()
          .mockRejectedValue(
            new Error("Error invoking remote method 'rokbot:host:rpc': HostBridgeError: RPC respondToWidget failed (400)"),
          ),
        events: vi.fn(() => () => {}),
        onConnection: vi.fn(() => () => {}),
        assetUrl: (p) => p,
      },
      notify: { show: vi.fn(), playSound: vi.fn(), setBadge: vi.fn() },
      window: { minimize: vi.fn(), toggleMaximize: vi.fn(), close: vi.fn(), onFocus: vi.fn(() => () => {}) },
      navigation: { onDeepLink: vi.fn(() => () => {}), onMenuCommand: vi.fn(() => () => {}) },
      files: { save: vi.fn() },
      exec: { run: vi.fn() },
      plugins: { list: vi.fn(), callTool: vi.fn(), runAction: vi.fn() },
      codex: { status: vi.fn() },
      canvas: { urlFor: (a, c) => `rokbot-canvas://${a}/${c}` },
    };

    const transport = new DesktopTransport(bridge);
    await expect(transport.rpc('respondToWidget', {})).rejects.toThrow(
      /^RPC respondToWidget failed \(400\)$/,
    );
  });
});
