import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { AgentSummary, TolerantTranscriptEntry } from '@rokbot/protocol';
import * as permissions from '@/lib/permissions';

vi.mock('react-virtuoso', () => {
  const ReactActual = require('react');
  return {
    Virtuoso: ReactActual.forwardRef((props: Record<string, unknown>, ref: React.Ref<unknown>) => {
      ReactActual.useImperativeHandle(ref, () => ({ scrollToIndex: vi.fn() }));
      const data = (props.data as unknown[]) ?? [];
      const itemContent = props.itemContent as (idx: number, item: unknown) => React.ReactNode;
      const firstItemIndex = (props.firstItemIndex as number) ?? 0;
      return ReactActual.createElement(
        'div',
        { 'data-testid': 'mock-virtuoso' },
        data.map((item, i) =>
          ReactActual.createElement(ReactActual.Fragment, { key: i }, itemContent(firstItemIndex + i, item)),
        ),
      );
    }),
  };
});
import {
  STRICT_HTML_SANDBOX_CSP,
  buildSandboxedHtmlDocument,
} from '@/components/chat/AttachmentPreview';
import { audioPlaybackCoordinator } from '@/components/chat/AudioWaveformBubble';
import { TranscriptList } from '@/components/chat/TranscriptList';
import {
  clearPluginRuntimeCacheForTesting,
} from '@/components/plugins/PluginSlotRenderer';
import { PluginWorkbenchHub } from '@/components/plugins/PluginWorkbenchHub';
import { McpBridgeSettingsPanel } from '@/components/settings/McpBridgeSettingsPanel';
import { MemorySettingsPanel } from '@/components/settings/MemorySettingsPanel';
import { StageViewerPane } from '@/components/stage/StageViewers';
import { Sidebar } from '@/components/workspace/Sidebar';
import { resetChatRuntime, useChatStore } from '@/stores/chat-store';
import { useOutboxStore } from '@/stores/outbox-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api, type PluginRuntimePayload } from '@/transport';
import { DESKTOP_BRIDGE_VERSION } from '@/transport/desktop-bridge';

function makeAgent(id: string, name: string, extra: Partial<AgentSummary> = {}): AgentSummary {
  return {
    id,
    name,
    isRunning: false,
    isComposingMessage: false,
    unreadCount: 0,
    lastMessagePreview: null,
    lastActivityAt: 1_700_000_000_000,
    ...extra,
  } as AgentSummary;
}

function makeRuntime(overrides: Partial<PluginRuntimePayload> = {}): PluginRuntimePayload {
  return {
    ok: true,
    themeTokens: {},
    slots: {
      'home.banner': [],
      'chat.banner': [],
      'chat.header.actions': [],
      'chat.composer.actions': [],
      'chat.message.actions': [],
      'botDetail.sections': [],
      'computer.node.card': [],
      'settings.panel': [],
      'workspace.workbench': [],
      'message.card': [],
    },
    workbenchTabs: [],
    slashCommands: [],
    tools: [],
    plugins: [],
    ...overrides,
  };
}

describe('Wave 51-W: Web UI hardening, lifecycle, and perf fixes', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clearPluginRuntimeCacheForTesting();
    audioPlaybackCoordinator.reset();
    resetChatRuntime();
    delete (window as { rokbotDesktop?: unknown }).rokbotDesktop;

    useSessionStore.setState({
      authenticated: true,
      lang: 'en',
      appearance: 'light',
      activeAccount: {
        id: 'acc-admin',
        gatewayUrl: 'https://split-host.rokbot.test',
        deviceId: 'dev-1',
        label: 'Split Host',
        user: { id: 'u1', username: 'admin', displayName: 'Admin', role: 'admin' },
        pairedAt: 1,
      },
      trays: [],
      hostSettings: {
        pinnedAgentIds: [],
        sidebarSections: [],
        notifications: { isEnabled: true },
        playNotificationSound: true,
        botColorInChatEnabled: false,
        streamingReplies: false,
        localToolPermission: 'ask',
        highRiskCommandApprovalEnabled: true,
        userTimeZoneOverride: false,
      },
    });
    useRosterStore.setState({
      selectedAgentId: 'bot-a',
      agents: [makeAgent('bot-a', 'Alpha'), makeAgent('bot-b', 'Beta')],
      collapsedSections: {} as never,
      draftPreviews: {},
    });
    useChatStore.setState({
      entriesByAgent: {},
      nextBeforeSeqByAgent: {},
      loadingInitialByAgent: {},
      openingWindowByAgent: {},
      loadingOlderByAgent: {},
      unreadDividerEntryIdByAgent: {},
      optimisticByAgent: {},
      userSentSeqByAgent: {},
      draftByAgent: {},
      multiSelectMode: false,
      selectedEntryIds: [],
    });
    useOutboxStore.setState({ items: [], pendingKeys: new Set() });
    useUiStore.setState({
      workspaceMode: 'chat',
      activeWorkbenchTabId: null,
      mountedWorkbenchTabs: [],
      workbenchParams: {},
      pluginDrawer: null,
      pluginRuntimeRevision: 0,
      cuaStatus: null,
      appUpdateNotice: null,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    clearPluginRuntimeCacheForTesting();
    audioPlaybackCoordinator.reset();
    resetChatRuntime();
    delete (window as { rokbotDesktop?: unknown }).rokbotDesktop;
    vi.restoreAllMocks();
  });

  describe('P0-4: First-party interactive workbench allow-same-origin vs third-party opaque sandbox', () => {
    it('grants allow-same-origin + exact targetOrigin for agy-remote & coding-workbench while keeping third-party plugins opaque', async () => {
      vi.spyOn(api, 'listAgyMachines').mockResolvedValue([
        {
          machineId: 'mbp-1',
          label: 'MBP',
          platform: 'darwin',
          hubOnline: true,
          hubPid: 1,
          hubPort: 5000,
          runningCount: 0,
          tailcatLink: null,
          lanUrl: null,
          source: 'tunnel',
          caffeinate: { enabled: false, pid: null, since: null },
        },
      ]);
      vi.spyOn(api, 'issuePluginUiTicket').mockImplementation(async (pluginId: string) => ({
        ok: true,
        ticket: `tk-${pluginId}`,
        uiUrl: `/plugins/${pluginId}/?ticket=tk-${pluginId}`,
      }));
      vi.spyOn(api, 'getPluginRuntime').mockResolvedValue(
        makeRuntime({
          workbenchTabs: [
            {
              id: 'agy-remote',
              pluginId: 'agy-remote',
              title: { zh: 'Antigravity 远程', en: 'Antigravity Remote' },
              renderMode: 'iframe',
              uiPath: '/plugins/agy-remote/',
            },
            {
              id: 'coding-wb',
              pluginId: 'coding-workbench',
              title: { zh: '编程工作台', en: 'Coding Workbench' },
              renderMode: 'iframe',
              uiPath: '/plugins/coding-workbench/',
            },
            {
              id: 'third-party-wb',
              pluginId: 'third-party-plugin',
              title: { zh: '第三方插件', en: 'Third Party Plugin' },
              renderMode: 'iframe',
              uiPath: '/plugins/third-party-plugin/',
            },
          ],
          plugins: [
            { id: 'agy-remote', enabled: true } as never,
            { id: 'coding-workbench', enabled: true } as never,
            { id: 'third-party-plugin', enabled: true } as never,
          ],
        }),
      );

      const origResolve = api.transport.resolvePluginUiUrl;
      api.transport.resolvePluginUiUrl = vi.fn(async (raw: string) => `http://127.0.0.1:18996${raw}`);

      try {
        useUiStore.getState().openWorkbenchTab('agy-remote', { machineId: 'mbp-1' });
        render(<PluginWorkbenchHub />);

        const agyFrame = (await screen.findByTitle('Antigravity Remote')) as HTMLIFrameElement;
        const agySandbox = agyFrame.getAttribute('sandbox') ?? '';
        expect(agySandbox).toContain('allow-same-origin');
        expect(agySandbox).toContain('allow-scripts');
        expect(agySandbox).toContain('allow-storage-access-by-user-activation');
        expect(agySandbox).toContain('allow-popups-to-escape-sandbox');

        const agyPostMessage = vi.fn();
        Object.defineProperty(agyFrame, 'contentWindow', {
          value: { postMessage: agyPostMessage },
          configurable: true,
        });
        fireEvent.load(agyFrame);
        expect(agyPostMessage).toHaveBeenCalledWith(
          { type: 'rokbot:theme', theme: 'light', lang: 'en' },
          'http://127.0.0.1:18996',
        );

        // coding-workbench also gets allow-same-origin and exact targetOrigin
        fireEvent.click(screen.getByTestId('workbench-tab-coding-wb'));
        const codingFrame = (await screen.findByTitle('Coding Workbench')) as HTMLIFrameElement;
        const codingSandbox = codingFrame.getAttribute('sandbox') ?? '';
        expect(codingSandbox).toContain('allow-same-origin');
        expect(codingSandbox).toContain('allow-storage-access-by-user-activation');

        const codingPostMessage = vi.fn();
        Object.defineProperty(codingFrame, 'contentWindow', {
          value: { postMessage: codingPostMessage },
          configurable: true,
        });
        fireEvent.load(codingFrame);
        expect(codingPostMessage).toHaveBeenCalledWith(
          { type: 'rokbot:theme', theme: 'light', lang: 'en' },
          'http://127.0.0.1:18996',
        );

        // Third-party plugin MUST remain opaque without allow-same-origin and use '*'
        fireEvent.click(screen.getByTestId('workbench-tab-third-party-wb'));
        const tpFrame = (await screen.findByTitle('Third Party Plugin')) as HTMLIFrameElement;
        expect(tpFrame.getAttribute('sandbox')).toBe('allow-scripts allow-forms');
        expect(tpFrame.getAttribute('sandbox')).not.toContain('allow-same-origin');

        const tpPostMessage = vi.fn();
        Object.defineProperty(tpFrame, 'contentWindow', {
          value: { postMessage: tpPostMessage },
          configurable: true,
        });
        fireEvent.load(tpFrame);
        expect(tpPostMessage).toHaveBeenCalledWith(
          { type: 'rokbot:theme', theme: 'light', lang: 'en' },
          '*',
        );
      } finally {
        api.transport.resolvePluginUiUrl = origResolve;
      }
    });
  });

  describe('P1-10: McpBridgeSettingsPanel & MemorySettingsPanel openHostAdminUrl routing', () => {
    it('routes admin links via openHostAdminUrl for split-origin Web UI and Electron Desktop', async () => {
      vi.spyOn(api, 'getMcpStatus').mockResolvedValue({
        enabled: true,
        endpointUrl: 'https://split-host.rokbot.test/mcp',
        serverName: 'rokbot',
        capabilities: { toolCount: 1, resourceCount: 0, resourceTemplateCount: 0, promptCount: 0 },
        toolDefinitions: [],
        tokensCount: 0,
      } as never);
      vi.spyOn(api, 'listMcpTokens').mockResolvedValue([]);
      vi.spyOn(api, 'listMcpHandoffs').mockResolvedValue([]);
      vi.spyOn(api, 'detectHostMcpClients').mockResolvedValue({ clients: [] } as never);
      vi.spyOn(api, 'listAcpAgents').mockResolvedValue({ ok: true, canConfigure: true, agents: [] });
      vi.spyOn(api, 'getUserMemory').mockResolvedValue({
        content: 'prefs',
        entries: [],
        budgetChars: 1000,
        usedChars: 5,
        usagePct: 1,
      });

      const winOpenSpy = vi.spyOn(window, 'open').mockImplementation(() => null);

      const { unmount: unmountMcp } = render(<McpBridgeSettingsPanel />);
      const acpLink = await screen.findByTestId('acp-open-admin-link');
      expect(acpLink).toHaveAttribute('href', 'https://split-host.rokbot.test/admin/#/execution');

      fireEvent.click(acpLink);
      expect(winOpenSpy).toHaveBeenCalledWith(
        'https://split-host.rokbot.test/admin/#/execution',
        '_blank',
        'noopener,noreferrer',
      );
      unmountMcp();

      winOpenSpy.mockClear();
      const { unmount: unmountMem } = render(<MemorySettingsPanel />);
      const memLink = await screen.findByTestId('memory-open-admin-link');
      expect(memLink).toHaveAttribute('href', 'https://split-host.rokbot.test/admin/#memory');

      fireEvent.click(memLink);
      expect(winOpenSpy).toHaveBeenCalledWith(
        'https://split-host.rokbot.test/admin/#memory',
        '_blank',
        'noopener,noreferrer',
      );

      // Electron Desktop bridge takes precedence over window.open
      const openHostAdminSpy = vi.fn().mockResolvedValue(true);
      (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop = {
        version: DESKTOP_BRIDGE_VERSION,
        openHostAdmin: openHostAdminSpy,
      };
      winOpenSpy.mockClear();
      fireEvent.click(memLink);
      expect(openHostAdminSpy).toHaveBeenCalledTimes(1);
      expect(winOpenSpy).not.toHaveBeenCalled();
      unmountMem();
    });
  });

  describe('P1-11: Control-char URI scheme bypass & DOM-based SVG sanitization', () => {
    it('blocks control-character obfuscated javascript:/vbscript: and data: HTML/SVG navigation attrs while allowing safe media data:', () => {
      const html = [
        '<a id="tab-js" href="java&#x09;script:alert(1)">tab-js</a>',
        '<a id="ctrl-vb" href="&#x01;vb&#x0a;script:msgbox(1)">ctrl-vb</a>',
        '<a id="data-html" href="da&#x09;ta:text/html,&lt;script&gt;alert(1)&lt;/script&gt;">data-html</a>',
        '<button id="btn-form" formaction="data:image/svg+xml,&lt;svg onload=alert(1)&gt;">go</button>',
        '<svg><use id="svg-use" xlink:href="data:image/svg+xml,#x"></use></svg>',
        '<img id="safe-img" src="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=">',
        '<a id="safe-dl" href="data:image/png;base64,iVBORw0KGgo=">dl</a>',
      ].join('');

      const out = buildSandboxedHtmlDocument(html, {
        csp: STRICT_HTML_SANDBOX_CSP,
        stripScriptsAndHandlers: true,
      });
      const parsed = new DOMParser().parseFromString(out, 'text/html');

      expect(parsed.getElementById('tab-js')?.getAttribute('href')).toBe('#');
      expect(parsed.getElementById('ctrl-vb')?.getAttribute('href')).toBe('#');
      expect(parsed.getElementById('data-html')?.getAttribute('href')).toBe('#');
      expect(parsed.getElementById('btn-form')?.getAttribute('formaction')).toBe('#');
      expect(parsed.getElementById('svg-use')?.getAttribute('xlink:href')).toBe('#');
      expect(parsed.getElementById('safe-img')?.getAttribute('src')).toBe(
        'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
      );
      expect(parsed.getElementById('safe-dl')?.getAttribute('href')).toBe(
        'data:image/png;base64,iVBORw0KGgo=',
      );
    });

    it('routes StageViewerPane SVG preview through DOM sanitization to strip scripts, handlers, foreignObject, and control-char URIs', () => {
      const evilSvg = [
        '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)">',
        '<script>alert(1)</script>',
        '<foreignObject><body><iframe src="https://evil.example"></iframe></body></foreignObject>',
        '<a id="svg-js" href="java&#x09;script:alert(2)"><circle cx="5" cy="5" r="4"/></a>',
        '<a id="svg-data" xlink:href="data:text/html,&lt;script&gt;alert(3)&lt;/script&gt;"><rect width="4" height="4"/></a>',
        '</svg>',
      ].join('');

      render(
        <StageViewerPane
          item={{
            id: 'stage-svg-hardening',
            kind: 'svg',
            title: 'Hardened SVG',
            content: evilSvg,
          }}
        />,
      );

      const frame = screen.getByTestId('stage-svg-sandbox-iframe') as HTMLIFrameElement;
      const srcDoc = frame.getAttribute('srcdoc') ?? '';
      const parsed = new DOMParser().parseFromString(srcDoc, 'text/html');

      expect(parsed.querySelector('script')).toBeNull();
      expect(parsed.querySelector('foreignobject')).toBeNull();
      expect(parsed.querySelector('iframe')).toBeNull();
      expect(parsed.querySelector('svg')?.getAttribute('onload')).toBeNull();
      expect(parsed.getElementById('svg-js')?.getAttribute('href')).toBe('#');
      expect(parsed.getElementById('svg-data')?.getAttribute('xlink:href')).toBe('#');
      expect(parsed.querySelector('circle')).not.toBeNull();
    });
  });

  describe('P1-12: Inactive TranscriptList mount effect ordering before AudioWaveformBubble attachBubble', () => {
    it('registers isActive={false} before child AudioWaveformBubble attachBubble so background streaming voice memos never auto-play', () => {
      const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
      vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
      const setActiveSpy = vi.spyOn(audioPlaybackCoordinator, 'setAgentActive');
      const attachSpy = vi.spyOn(audioPlaybackCoordinator, 'attachBubble');

      audioPlaybackCoordinator.setAutoAdvanceEnabled(true);
      useChatStore.setState({
        entriesByAgent: {
          'bot-b': [
            {
              id: 'vm-live-bg',
              seq: 1,
              kind: 'message',
              role: 'assistant',
              content: '',
              timestampMs: 1_700_000_001_000,
              voiceMemo: true,
              attachments: [
                {
                  kind: 'audio',
                  name: 'vm-live-bg.mp3',
                  mimeType: 'audio/mpeg',
                  voiceMemo: true,
                  liveStreamUrl: '/audio/vm-live-bg.mp3',
                  audioStatus: 'synthesizing',
                },
              ],
            } as unknown as TolerantTranscriptEntry,
          ],
        },
      });

      render(
        <TranscriptList
          agentId="bot-b"
          isGroup={false}
          isActive={false}
          onOpenToolDrawer={vi.fn()}
        />,
      );

      expect(setActiveSpy).toHaveBeenCalled();
      expect(attachSpy).toHaveBeenCalled();
      const firstInactiveCallOrder = setActiveSpy.mock.invocationCallOrder[0]!;
      const firstAttachCallOrder = attachSpy.mock.invocationCallOrder[0]!;
      expect(firstInactiveCallOrder).toBeLessThan(firstAttachCallOrder);
      expect(playSpy).not.toHaveBeenCalled();
      expect(audioPlaybackCoordinator.getActiveId()).toBeNull();
    });
  });

  describe('Perf-13: chat-store appended+updated coalescing & skipped dead reasoning scan', () => {
    it('coalesces appended+updated pairs with matching entry.id and skips O(N) reasoning .map() scan on finalized messages', () => {
      vi.useFakeTimers();

      const existingEntries: TolerantTranscriptEntry[] = [
        { id: 'hist-1', seq: 1, kind: 'message', role: 'user', content: 'hi', timestampMs: 1000 },
        { id: 'hist-2', seq: 2, kind: 'message', role: 'assistant', content: 'hello', timestampMs: 2000 },
      ] as TolerantTranscriptEntry[];

      const mapSpy = vi.fn();
      const trackedExisting = [...existingEntries];
      Object.defineProperty(trackedExisting, 'map', {
        value: (...args: unknown[]) => {
          mapSpy();
          return Array.prototype.map.apply(trackedExisting, args as [never]);
        },
      });

      useChatStore.setState({
        entriesByAgent: { 'bot-a': trackedExisting },
      });

      let storeUpdateCount = 0;
      const unsub = useChatStore.subscribe(() => {
        storeUpdateCount += 1;
      });

      const chat = useChatStore.getState();
      // Queue appended + updated for the same streaming entry id, then finalized update in same batch
      chat.queueStreamingEntry('bot-a', 'appended', {
        id: 'stream-1',
        seq: 3,
        kind: 'message',
        role: 'assistant',
        content: 'Hel',
        isStreaming: true,
        timestampMs: 3000,
      } as TolerantTranscriptEntry);
      chat.queueStreamingEntry('bot-a', 'updated', {
        id: 'stream-1',
        seq: 3,
        kind: 'message',
        role: 'assistant',
        content: 'Hello final!',
        isStreaming: false,
        timestampMs: 3000,
      } as TolerantTranscriptEntry);

      // Spy on array copies after flush starts; track calls to entriesByAgent['bot-a']
      const findIndexSpy = vi.spyOn(Array.prototype, 'findIndex');

      act(() => {
        vi.advanceTimersByTime(100);
      });

      unsub();

      // Store updated once for the entire batch and coalesced appended+updated to 1 upsert
      expect(storeUpdateCount).toBe(1);
      const streamFindCalls = findIndexSpy.mock.calls.length;
      expect(streamFindCalls).toBeLessThanOrEqual(2);
      // Dead O(N) reasoning .map() scan on existing entries must NOT run
      expect(mapSpy).not.toHaveBeenCalled();

      const resultEntries = useChatStore.getState().entriesByAgent['bot-a'] ?? [];
      expect(resultEntries.map((e) => e.id)).toEqual(['hist-1', 'hist-2', 'stream-1']);
      expect((resultEntries[2] as { content?: string }).content).toBe('Hello final!');
    });
  });

  describe('Perf-14: Sidebar volatile badge leaf isolation', () => {
    it('updates CUA Ready dot, trays badge, and appUpdateNotice button without re-rendering root Sidebar', async () => {
      const runtimeSpy = vi.spyOn(api, 'getPluginRuntime').mockResolvedValue(makeRuntime());
      const sidebarInnerRenderSpy = vi.spyOn(permissions, 'isAdminAccount');

      render(<Sidebar />);

      await waitFor(() => {
        expect(runtimeSpy).toHaveBeenCalled();
      });
      await act(async () => {
        await Promise.resolve();
      });

      const baselineRenders = sidebarInnerRenderSpy.mock.calls.length;
      expect(baselineRenders).toBeGreaterThanOrEqual(1);
      expect(screen.queryByTitle('CUA Ready')).not.toBeInTheDocument();
      expect(screen.queryByTestId('sidebar-trays-btn')).not.toBeInTheDocument();
      expect(screen.queryByTestId('sidebar-update-download-btn')).not.toBeInTheDocument();

      act(() => {
        useUiStore.setState({
          cuaStatus: {
            enabled: true,
            emergencyStopped: false,
            activeCount: 1,
            updatedAtMs: Date.now(),
          } as never,
        });
      });
      expect(screen.getByTitle('CUA Ready')).toBeInTheDocument();
      expect(sidebarInnerRenderSpy).toHaveBeenCalledTimes(baselineRenders);

      act(() => {
        useSessionStore.setState({
          trays: [{ id: 'tray-1', kind: 'error', title: 'Tool failed', createdAtMs: Date.now() } as never],
        });
      });
      expect(screen.getByTestId('sidebar-trays-btn')).toHaveTextContent('1');
      expect(sidebarInnerRenderSpy).toHaveBeenCalledTimes(baselineRenders);

      act(() => {
        useUiStore.setState({
          appUpdateNotice: {
            versionName: '9.9.9',
            platform: 'web',
            dismissed: false,
          } as never,
        });
      });
      expect(screen.getByTestId('sidebar-update-download-btn')).toBeInTheDocument();
      expect(sidebarInnerRenderSpy).toHaveBeenCalledTimes(baselineRenders);
    });
  });
});
