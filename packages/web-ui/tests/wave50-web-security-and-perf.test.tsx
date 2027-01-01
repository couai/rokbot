import React, { Profiler } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { AgentSummary, TolerantTranscriptEntry } from '@rokbot/protocol';
import {
  DocumentPreviewModal,
  STRICT_HTML_SANDBOX_CSP,
  buildSandboxedHtmlDocument,
} from '@/components/chat/AttachmentPreview';
import { audioPlaybackCoordinator } from '@/components/chat/AudioWaveformBubble';
import { Composer } from '@/components/chat/Composer';
import { TranscriptEntryCard } from '@/components/chat/TranscriptEntryCard';
import { TranscriptList } from '@/components/chat/TranscriptList';
import {
  PluginSandboxedDrawer,
  clearPluginRuntimeCacheForTesting,
  usePluginRuntime,
} from '@/components/plugins/PluginSlotRenderer';
import { PluginWorkbenchHub } from '@/components/plugins/PluginWorkbenchHub';
import { StageViewerPane } from '@/components/stage/StageViewers';
import { SpotlightShell } from '@/components/workspace/SpotlightShell';
import * as legacyMediaFallback from '@/lib/legacy-media-fallback';
import { useChatStore } from '@/stores/chat-store';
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

function makeVoiceMemoEntry(
  id: string,
  seq: number,
  opts: { url?: string; liveStreamUrl?: string; audioStatus?: string },
): TolerantTranscriptEntry {
  return {
    id,
    seq,
    kind: 'message',
    role: 'assistant',
    content: '',
    timestampMs: 1_700_000_000_000 + seq * 1000,
    voiceMemo: true,
    attachments: [
      {
        kind: 'audio',
        name: `${id}.mp3`,
        mimeType: 'audio/mpeg',
        voiceMemo: true,
        ...(opts.url ? { url: opts.url } : {}),
        ...(opts.liveStreamUrl ? { liveStreamUrl: opts.liveStreamUrl } : {}),
        ...(opts.audioStatus ? { audioStatus: opts.audioStatus } : {}),
      },
    ],
  } as unknown as TolerantTranscriptEntry;
}

describe('Wave 50-W: Web UI security, lifecycle, and streaming perf fixes', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clearPluginRuntimeCacheForTesting();
    audioPlaybackCoordinator.reset();
    delete (window as { rokbotDesktop?: unknown }).rokbotDesktop;
    useSessionStore.setState({
      authenticated: true,
      lang: 'en',
      appearance: 'light',
      activeAccount: null,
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
    });
    useChatStore.setState({
      entriesByAgent: {},
      draftByAgent: {},
      multiSelectMode: false,
      selectedEntryIds: [],
    });
    useUiStore.setState({
      workspaceMode: 'chat',
      activeWorkbenchTabId: null,
      mountedWorkbenchTabs: [],
      workbenchParams: {},
      pluginDrawer: null,
      pluginRuntimeRevision: 0,
      botColorInChatEnabled: false,
    });
  });

  afterEach(() => {
    cleanup();
    clearPluginRuntimeCacheForTesting();
    audioPlaybackCoordinator.reset();
    delete (window as { rokbotDesktop?: unknown }).rokbotDesktop;
    vi.restoreAllMocks();
  });

  describe('P0-4 & P1-7: Plugin iframe bridge origin gating & opaque-sandbox postMessage targetOrigin', () => {
    it('blocks external https:// plugin drawer iframes from calling state.* / action.execute while allowing same-host /plugins/... routes', async () => {
      const getStateSpy = vi.spyOn(api, 'getPluginState').mockResolvedValue({
        ok: true,
        found: true,
        key: 'notes',
        scope: 'agent',
        agentId: null,
        value: 'secret',
      });
      const execSpy = vi.spyOn(api, 'executePluginAction').mockResolvedValue({ ok: true });

      useSessionStore.setState({
        activeAccount: {
          id: 'acc-1',
          gatewayUrl: 'https://my-host.rokbot.example',
          deviceId: 'dev-1',
          label: 'Host',
          user: { id: 'u1', username: 'admin', displayName: 'Admin', role: 'admin' },
          pairedAt: 1,
        },
      });

      // 1. External https:// URL (even with /plugins/ path!) must NOT enable usePluginIframeBridge
      useUiStore.setState({
        pluginDrawer: {
          pluginId: 'agent-notes',
          title: 'Untrusted External',
          url: 'https://evil.example/plugins/agent-notes/?ticket=t1',
        },
      });
      const { rerender } = render(<PluginSandboxedDrawer />);
      const extIframe = screen.getByTestId('plugin-sandboxed-iframe') as HTMLIFrameElement;
      const extPostMessage = vi.fn();
      Object.defineProperty(extIframe, 'contentWindow', {
        value: { postMessage: extPostMessage },
        configurable: true,
      });

      await act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', {
            origin: 'null',
            source: extIframe.contentWindow,
            data: { type: 'rokbot:plugin:request', id: 'ext-1', method: 'state.get', params: { key: 'notes' } },
          }),
        );
        window.dispatchEvent(
          new MessageEvent('message', {
            origin: 'null',
            source: extIframe.contentWindow,
            data: {
              type: 'rokbot:plugin:request',
              id: 'ext-2',
              method: 'action.execute',
              params: { actionId: 'steal' },
            },
          }),
        );
      });

      expect(getStateSpy).not.toHaveBeenCalled();
      expect(execSpy).not.toHaveBeenCalled();
      expect(extPostMessage).not.toHaveBeenCalled();

      // 2. Trusted same-host relative /plugins/... route MUST enable the bridge
      act(() => {
        useUiStore.setState({
          pluginDrawer: {
            pluginId: 'agent-notes',
            title: 'Trusted Relative',
            url: '/plugins/agent-notes/?ticket=t1',
          },
        });
      });
      rerender(<PluginSandboxedDrawer />);
      const trustedIframe = screen.getByTestId('plugin-sandboxed-iframe') as HTMLIFrameElement;
      const trustedPostMessage = vi.fn();
      Object.defineProperty(trustedIframe, 'contentWindow', {
        value: { postMessage: trustedPostMessage },
        configurable: true,
      });

      await act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', {
            origin: 'null',
            source: trustedIframe.contentWindow,
            data: { type: 'rokbot:plugin:request', id: 'ok-1', method: 'state.get', params: { key: 'notes' } },
          }),
        );
      });

      await waitFor(() => {
        expect(getStateSpy).toHaveBeenCalledWith('agent-notes', 'notes', {
          scope: 'user',
        });
      });
      expect(trustedPostMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'rokbot:plugin:response', id: 'ok-1', ok: true }),
        '*',
      );
    });

    it('blocks external https:// WorkbenchIframePane from bridge and uses targetOrigin="*" for opaque sandboxed UI notifications', async () => {
      const getStateSpy = vi.spyOn(api, 'getPluginState').mockResolvedValue({
        ok: true,
        found: true,
        key: 'k',
        scope: 'user',
        agentId: null,
        value: 'v',
      });
      vi.spyOn(api, 'issuePluginUiTicket').mockRejectedValue(new Error('no ticket'));

      vi.spyOn(api, 'getPluginRuntime').mockResolvedValue(
        makeRuntime({
          workbenchTabs: [
            {
              id: 'ext-wb',
              pluginId: 'ext-plugin',
              title: { zh: 'External WB', en: 'External WB' },
              renderMode: 'iframe',
              uiPath: 'https://evil.example/plugins/ext-plugin/',
            },
            {
              id: 'local-wb',
              pluginId: 'local-plugin',
              title: { zh: 'Local WB', en: 'Local WB' },
              renderMode: 'iframe',
              uiPath: '/plugins/local-plugin/',
            },
          ],
          plugins: [
            { id: 'ext-plugin', enabled: true } as never,
            { id: 'local-plugin', enabled: true } as never,
          ],
        }),
      );

      useUiStore.getState().openWorkbenchTab('ext-wb');
      render(<PluginWorkbenchHub />);

      const extIframe = (await screen.findByTitle('External WB')) as HTMLIFrameElement;
      expect(extIframe.getAttribute('sandbox')).not.toContain('allow-same-origin');
      const extPostMessage = vi.fn();
      Object.defineProperty(extIframe, 'contentWindow', {
        value: { postMessage: extPostMessage },
        configurable: true,
      });

      await act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', {
            origin: 'null',
            source: extIframe.contentWindow,
            data: { type: 'rokbot:plugin:request', id: 'wb-ext-1', method: 'state.get', params: { key: 'k' } },
          }),
        );
      });
      expect(getStateSpy).not.toHaveBeenCalled();

      // Switch to same-host /plugins/local-plugin/ tab -> bridge allowed + notifications use targetOrigin '*'
      fireEvent.click(screen.getByTestId('workbench-tab-local-wb'));
      const localIframe = (await screen.findByTitle('Local WB')) as HTMLIFrameElement;
      expect(localIframe.getAttribute('sandbox')).not.toContain('allow-same-origin');
      const localPostMessage = vi.fn();
      Object.defineProperty(localIframe, 'contentWindow', {
        value: { postMessage: localPostMessage },
        configurable: true,
      });

      fireEvent.load(localIframe);
      expect(localPostMessage).toHaveBeenCalledWith(
        { type: 'rokbot:theme', theme: 'light', lang: 'en' },
        '*',
      );

      act(() => {
        useUiStore.getState().openWorkbenchTab('local-wb', { prompt: 'Prefill me', handoffId: 'h-1' });
      });
      await waitFor(() => {
        expect(localPostMessage).toHaveBeenCalledWith(
          expect.objectContaining({ type: 'rokbot:prefill-prompt', prompt: 'Prefill me', handoffId: 'h-1' }),
          '*',
        );
      });

      await act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', {
            origin: 'null',
            source: localIframe.contentWindow,
            data: { type: 'rokbot:plugin:request', id: 'wb-ok-1', method: 'state.get', params: { key: 'k' } },
          }),
        );
      });
      await waitFor(() => {
        expect(getStateSpy).toHaveBeenCalledWith('local-plugin', 'k', { scope: 'user' });
      });
    });
  });

  describe('P1-8 & P1-9: <meta http-equiv="refresh"> stripping & DocumentPreviewModal PDF blob: cleanup', () => {
    it('strips <meta http-equiv="refresh"> in AttachmentPreview (DOMParser + fallback) and StageViewers (HTML + SVG)', () => {
      const maliciousHtml =
        '<!doctype html><html><head><meta http-equiv="refresh" content="0;url=https://evil.example"><meta http-equiv=\'REFRESH\' content="1;url=https://evil.example"><meta http-equiv=refresh content="2;url=https://evil.example"></head><body><p>Safe</p></body></html>';

      // DOMParser path
      const docWithDomParser = buildSandboxedHtmlDocument(maliciousHtml, {
        csp: STRICT_HTML_SANDBOX_CSP,
        stripScriptsAndHandlers: true,
      });
      expect(docWithDomParser.toLowerCase()).not.toContain('http-equiv="refresh"');
      expect(docWithDomParser.toLowerCase()).not.toContain('http-equiv=refresh');
      expect(docWithDomParser).toContain('Safe');

      // Fallback path when DOMParser is unavailable
      const origDOMParser = globalThis.DOMParser;
      Object.defineProperty(globalThis, 'DOMParser', { value: undefined, configurable: true });
      try {
        const docFallback = buildSandboxedHtmlDocument(maliciousHtml, {
          csp: STRICT_HTML_SANDBOX_CSP,
          stripScriptsAndHandlers: true,
        });
        expect(docFallback.toLowerCase()).not.toContain('refresh');
        expect(docFallback).toContain('Safe');
      } finally {
        Object.defineProperty(globalThis, 'DOMParser', { value: origDOMParser, configurable: true });
      }

      // StageViewerPane HTML
      const { rerender } = render(
        <StageViewerPane
          item={{
            id: 'stage-html-refresh',
            kind: 'canvas',
            language: 'html',
            title: 'HTML Refresh',
            content: maliciousHtml,
          }}
        />,
      );
      const htmlFrame = screen.getByTitle('HTML Refresh') as HTMLIFrameElement;
      expect(htmlFrame.getAttribute('srcdoc')?.toLowerCase()).not.toContain('http-equiv="refresh"');
      expect(htmlFrame.getAttribute('srcdoc')?.toLowerCase()).not.toContain('http-equiv=refresh');

      // StageViewerPane SVG
      rerender(
        <StageViewerPane
          item={{
            id: 'stage-svg-refresh',
            kind: 'svg',
            title: 'SVG Refresh',
            content:
              '<svg xmlns="http://www.w3.org/2000/svg"><meta http-equiv="refresh" content="0;url=https://evil.example"><circle cx="5" cy="5" r="4"/></svg>',
          }}
        />,
      );
      const svgFrame = screen.getByTitle('SVG Refresh') as HTMLIFrameElement;
      expect(svgFrame.getAttribute('srcdoc')?.toLowerCase()).not.toContain('http-equiv="refresh"');
      expect(svgFrame.getAttribute('srcdoc')).toContain('<circle');
    });

    it('revokes DocumentPreviewModal secondary PDF fallback blob: URL on unmount and mid-flight cancel', async () => {
      const createdUrls: string[] = [];
      let urlSeq = 0;
      const createSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
        const u = `blob:pdf-${++urlSeq}`;
        createdUrls.push(u);
        return u;
      });
      const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);

      vi.spyOn(legacyMediaFallback, 'loadAttachmentBlobUrlViaChunks').mockRejectedValue(
        new Error('chunk helper unavailable'),
      );
      const validPdfB64 = btoa('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n');

      // 1. Secondary fallback succeeds while mounted -> revokes on unmount
      vi.spyOn(api, 'readAttachmentChunk').mockResolvedValue({
        bytesBase64: validPdfB64,
        eof: true,
        nextOffset: 24,
        totalBytes: 24,
      } as never);

      const { unmount } = render(
        <DocumentPreviewModal
          open={true}
          onClose={vi.fn()}
          agentId="bot-a"
          name="doc.pdf"
          mimeType="application/pdf"
          path="/tmp/doc.pdf"
          lang="en"
        />,
      );

      await waitFor(() => {
        expect(createSpy).toHaveBeenCalledTimes(1);
      });
      expect(revokeSpy).not.toHaveBeenCalled();
      unmount();
      expect(revokeSpy).toHaveBeenCalledWith(createdUrls[0]);

      // 2. Unmounts while secondary fallback readAttachmentChunk is still awaiting -> revokes immediately upon resolve
      let resolveChunk!: (v: unknown) => void;
      vi.spyOn(api, 'readAttachmentChunk').mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveChunk = resolve;
          }) as never,
      );
      createSpy.mockClear();
      revokeSpy.mockClear();

      const { unmount: unmountCancelled } = render(
        <DocumentPreviewModal
          open={true}
          onClose={vi.fn()}
          agentId="bot-a"
          name="doc2.pdf"
          mimeType="application/pdf"
          path="/tmp/doc2.pdf"
          lang="en"
        />,
      );

      await waitFor(() => {
        expect(typeof resolveChunk).toBe('function');
      });
      unmountCancelled();

      await act(async () => {
        resolveChunk({ bytesBase64: validPdfB64, eof: true, nextOffset: 24, totalBytes: 24 });
        await Promise.resolve();
      });

      expect(createSpy).not.toHaveBeenCalled();
      expect(revokeSpy).not.toHaveBeenCalled();

      // 3. loadAttachmentBlobUrlViaChunks resolves after unmount -> revokes returned chunkUrl immediately
      let resolveChunkUrl!: (u: string) => void;
      vi.spyOn(legacyMediaFallback, 'loadAttachmentBlobUrlViaChunks').mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveChunkUrl = resolve;
          }),
      );
      const { unmount: unmountChunkCancel } = render(
        <DocumentPreviewModal
          open={true}
          onClose={vi.fn()}
          agentId="bot-a"
          name="doc3.pdf"
          mimeType="application/pdf"
          path="/tmp/doc3.pdf"
          lang="en"
        />,
      );
      await waitFor(() => {
        expect(typeof resolveChunkUrl).toBe('function');
      });
      unmountChunkCancel();
      await act(async () => {
        resolveChunkUrl('blob:chunk-pdf-late');
        await Promise.resolve();
      });
      expect(revokeSpy).toHaveBeenCalledWith('blob:chunk-pdf-late');
    });
  });

  describe('P1-13: Per-instance audio consumer tracking across SpotlightShell & background ChatPane', () => {
    it('preserves background inactive TranscriptList audio gating after SpotlightShell mounts and unmounts for the same agentId', async () => {
      const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
      vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);

      audioPlaybackCoordinator.setAutoAdvanceEnabled(true);
      useChatStore.setState({
        entriesByAgent: {
          'bot-a': [makeVoiceMemoEntry('vm-bg-1', 1, { url: '/audio/bg-1.mp3', audioStatus: 'ready' })],
        },
      });

      // Background keep-alive ChatPane TranscriptList for bot-a (isActive={false})
      render(
        <TranscriptList
          agentId="bot-a"
          isGroup={false}
          isActive={false}
          onOpenToolDrawer={vi.fn()}
        />,
      );

      // SpotlightShell mounts its own TranscriptList for bot-a, then closes & unmounts
      (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop = {
        version: DESKTOP_BRIDGE_VERSION,
        window: { hideSpotlight: vi.fn().mockResolvedValue(undefined) },
        spotlight: {
          getPrefs: vi.fn().mockResolvedValue({ holdPickKey: 'Alt' }),
          resize: vi.fn().mockResolvedValue(undefined),
          setIgnoreMouse: vi.fn().mockResolvedValue(undefined),
        },
      };
      vi.spyOn(api, 'sendPrompt').mockResolvedValue({ accepted: true } as never);

      const { unmount: unmountSpotlight } = render(<SpotlightShell />);
      const input = await screen.findByTestId('composer-input');
      fireEvent.change(input, { target: { value: 'hi' } });
      fireEvent.click(screen.getByTestId('composer-send-btn'));
      await waitFor(() => {
        expect(screen.getByTestId('spotlight-transcript')).toBeInTheDocument();
      });

      unmountSpotlight();
      playSpy.mockClear();

      // Background SSE delivers a new streaming voice memo for bot-a -> MUST NOT auto-play!
      act(() => {
        useChatStore.setState({
          entriesByAgent: {
            'bot-a': [
              makeVoiceMemoEntry('vm-bg-1', 1, { url: '/audio/bg-1.mp3', audioStatus: 'ready' }),
              makeVoiceMemoEntry('vm-bg-2', 2, {
                liveStreamUrl: '/audio/bg-2-live.mp3',
                audioStatus: 'synthesizing',
              }),
            ],
          },
        });
      });

      expect(playSpy).not.toHaveBeenCalled();
      expect(audioPlaybackCoordinator.getActiveId()).toBeNull();
    });
  });

  describe('Perf-14 & Perf-15: usePluginRuntime read-only stability, hostSettings narrowing & Composer mention gating', () => {
    it('read-only usePluginRuntime consumers skip loading re-renders and TranscriptEntryCard ignores unrelated hostSettings changes', async () => {
      let resolveRuntime!: (v: PluginRuntimePayload) => void;
      vi.spyOn(api, 'getPluginRuntime').mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveRuntime = resolve;
          }),
      );

      const readOnlyRenderSpy = vi.fn();
      const ReadOnlyProbe: React.FC = () => {
        const { runtime, loading } = usePluginRuntime('bot-a', { trackLoading: false });
        readOnlyRenderSpy(loading, runtime !== null);
        return <div data-testid="ro-probe">{runtime ? 'ready' : 'empty'}</div>;
      };

      const cardRenderSpy = vi.fn();
      const entry = {
        id: 'msg-perf-1',
        seq: 1,
        kind: 'message',
        role: 'assistant',
        content: 'Hello world',
        timestampMs: 1_700_000_000_000,
      } as unknown as TolerantTranscriptEntry;

      render(
        <>
          <ReadOnlyProbe />
          <Profiler id="card-perf" onRender={cardRenderSpy}>
            <TranscriptEntryCard
              agentId="bot-a"
              item={{ kind: 'entry', entry }}
              isGroup={false}
              showAuthorHeader={false}
              onOpenToolDrawer={vi.fn()}
            />
          </Profiler>
        </>,
      );

      await waitFor(() => {
        expect(typeof resolveRuntime).toBe('function');
      });

      // While cold-cache fetch is in-flight, trackLoading: false must NOT trigger a loading=true render
      expect(readOnlyRenderSpy).toHaveBeenCalledTimes(1);
      expect(readOnlyRenderSpy).toHaveBeenLastCalledWith(false, false);
      const cardRendersBeforeResolve = cardRenderSpy.mock.calls.length;
      expect(cardRendersBeforeResolve).toBe(1);

      await act(async () => {
        resolveRuntime(makeRuntime());
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(screen.getByTestId('ro-probe')).toHaveTextContent('ready');
      });
      // Single update when data lands (2 total renders, never 3)
      expect(readOnlyRenderSpy).toHaveBeenCalledTimes(2);
      expect(cardRenderSpy).toHaveBeenCalledTimes(cardRendersBeforeResolve + 1);

      const rendersAfterRuntime = cardRenderSpy.mock.calls.length;

      // Mutate unrelated hostSettings fields -> TranscriptEntryCard must NOT re-render
      act(() => {
        useSessionStore.setState((s) => ({
          hostSettings: {
            ...s.hostSettings,
            localToolPermission: 'always',
            streamingReplies: true,
            notifications: { isEnabled: false },
          },
        }));
      });
      expect(cardRenderSpy).toHaveBeenCalledTimes(rendersAfterRuntime);
    });

    it('Composer does not scan s.agents or re-render on streaming ticks when draft contains an email @ (mentionQuery === null)', async () => {
      const renderSpy = vi.fn();
      const agentA = makeAgent('bot-a', 'Alpha');
      const agentB = makeAgent('bot-b', 'Beta');

      useChatStore.setState({
        draftByAgent: {
          'bot-a': {
            text: 'send email to alice@example.com please',
            attachments: [],
            updatedAt: 1_700_000_000_000,
          },
        },
      });

      render(
        <Profiler id="composer-email-prof" onRender={renderSpy}>
          <Composer agent={agentA} />
        </Profiler>,
      );

      const baselineRenders = renderSpy.mock.calls.length;
      const mapSpy = vi.fn();
      const trackedAgents = [agentA, agentB];
      Object.defineProperty(trackedAgents, 'map', {
        value: (...args: unknown[]) => {
          mapSpy();
          return Array.prototype.map.apply(trackedAgents, args as [never]);
        },
      });

      // Simulate 400ms streaming progress ticks updating roster agents while email @ draft is present
      for (let i = 1; i <= 4; i += 1) {
        act(() => {
          useRosterStore.setState({
            agents: trackedAgents,
          });
        });
      }

      expect(mapSpy).not.toHaveBeenCalled();
      expect(renderSpy).toHaveBeenCalledTimes(baselineRenders);

      // Opening real mention trigger still populates mention popover
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement;
      const nextText = 'send email to alice@example.com @';
      fireEvent.change(input, {
        target: { value: nextText, selectionStart: nextText.length, selectionEnd: nextText.length },
      });
      await waitFor(() => {
        expect(screen.getByTestId('composer-mention-menu')).toBeInTheDocument();
        expect(screen.getByTestId('composer-mention-option-bot-b')).toHaveTextContent('Beta');
      });
    });
  });
});
