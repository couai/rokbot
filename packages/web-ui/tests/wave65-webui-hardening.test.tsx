import React, { useRef, useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DocumentPreviewModal } from '@/components/chat/AttachmentPreview';
import {
  WaveformScrubBars,
  audioPlaybackCoordinator,
} from '@/components/chat/AudioWaveformBubble';
import { LightboxModal } from '@/components/chat/LightboxModal';
import { TaskCapsule, type TaskCapsuleAgentLike } from '@/components/chat/TaskCapsule';
import { TranscriptEntryCard } from '@/components/chat/TranscriptEntryCard';
import { VoiceCallOverlay } from '@/components/chat/VoiceCallOverlay';
import { ConnectorAuthCard } from '@/components/chat/cards/ConnectorAuthCard';
import { AutoReviewSettingsPanel } from '@/components/settings/SettingsPanelsB';
import { ConnectorAuthModal } from '@/components/workspace/ConnectorAuthModal';
import { FloatingApprovalShell } from '@/components/workspace/FloatingApprovalShell';
import { TemplatesModal } from '@/components/workspace/TemplatesModal';
import { WorkspacePage } from '@/components/workspace/WorkspacePage';
import {
  applyChatFindHighlights,
  clearChatFindHighlights,
  collectChatFindMatches,
  setChatFindActiveHighlight,
  setChatFindMatchHighlights,
} from '@/lib/css-highlight';
import { HostLocalCache } from '@/storage/local-cache';
import { useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { resetWorkspaceForAccountSwitch, useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';
import { DESKTOP_BRIDGE_VERSION } from '@/transport/desktop-bridge';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeAccount(id: string, gatewayUrl: string) {
  return {
    id,
    label: id,
    gatewayUrl,
    token: `tok-${id}`,
    deviceId: `dev-${id}`,
    pairedAt: 1,
    user: { id: 'u-admin', role: 'admin' },
  };
}

describe('Wave 65 Web UI hardening', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
    audioPlaybackCoordinator.reset();

    const cache = new HostLocalCache('wave65-acct-a');
    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      hadSession: true,
      lang: 'en',
      cache,
      hostId: 'host-a',
      activeAccount: makeAccount('acct-a', 'https://host-a.example'),
      sessionGeneration: 1,
      hostSettings: {
        notifications: { isEnabled: true },
        autoReviewInstructions: {
          isEnabled: true,
          allowInstructions: ['git status'],
          blockInstructions: ['rm -rf /'],
        },
      } as never,
      modelSummary: {
        ok: true,
        revision: 1,
        profiles: [{ id: 'p1', label: 'Model 1', provider: 'openai', model: 'gpt-5' }],
        botRoutes: {},
        defaultRoute: null,
      } as never,
      modelSummaryRevision: 1,
      notifications: [],
      unreadNotificationIds: [],
      unreadNotificationCount: 0,
      activityInbox: [],
      activityInboxUnreadCount: 0,
    } as never);

    useRosterStore.setState({
      agents: [
        { id: 'bot-a', name: 'Alpha', isGroup: false } as never,
        { id: 'bot-b', name: 'Beta', isGroup: false } as never,
      ],
      selectedAgentId: 'bot-a',
      loadAgents: vi.fn().mockResolvedValue(undefined),
      selectAgent: vi.fn(),
    } as never);

    useChatStore.setState({
      entriesByAgent: {},
      nextBeforeSeqByAgent: {},
      loadingInitialByAgent: {},
      loadingOlderByAgent: {},
      unreadDividerEntryIdByAgent: {},
      optimisticByAgent: {},
      draftByAgent: {},
      multiSelectMode: false,
      selectedEntryIds: [],
    } as never);

    useUiStore.setState({
      route: 'workspace',
      templatesOpen: false,
      pendingTemplateImport: null,
      lightbox: null,
      voiceCallAgentId: null,
      toasts: [],
    } as never);
  });

  afterEach(() => {
    delete (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop;
    delete (window as unknown as { rokbot?: unknown }).rokbot;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    cleanup();
    vi.restoreAllMocks();
  });

  describe('1. P1 #4 — TaskCapsule.loadProjection agent-switch & request-epoch guard', () => {
    function CapsuleHarness({ agent }: { agent: TaskCapsuleAgentLike }) {
      const [open, setOpen] = useState(true);
      const ref = useRef<HTMLDivElement | null>(null);
      return (
        <div ref={ref}>
          <TaskCapsule
            agent={agent}
            lang="en"
            capsuleOpen={open}
            setCapsuleOpen={setOpen}
            containerRef={ref}
          />
        </div>
      );
    }

    it('resets projection on agent switch and discards stale projection responses', async () => {
      const reqA = deferred<Awaited<ReturnType<typeof api.getSessionProjection>>>();
      const reqB = deferred<Awaited<ReturnType<typeof api.getSessionProjection>>>();
      vi.spyOn(api, 'getSessionProjection').mockImplementation((agentId) => {
        if (agentId === 'bot-a') return reqA.promise;
        return reqB.promise;
      });

      const agentA: TaskCapsuleAgentLike = {
        id: 'bot-a',
        isRunning: true,
        activeProgress: { runningWorkers: 1, title: 'Task A' },
      };
      const agentB: TaskCapsuleAgentLike = {
        id: 'bot-b',
        isRunning: true,
        activeProgress: { runningWorkers: 1, title: 'Task B' },
      };

      const { rerender } = render(<CapsuleHarness agent={agentA} />);
      await waitFor(() => {
        expect(api.getSessionProjection).toHaveBeenCalledWith('bot-a');
      });

      // Switch to bot-b while bot-a's projection request is still pending
      rerender(<CapsuleHarness agent={agentB} />);
      await waitFor(() => {
        expect(api.getSessionProjection).toHaveBeenCalledWith('bot-b');
      });

      // Resolve bot-b first
      await act(async () => {
        reqB.resolve({
          ok: true,
          projection: {
            version: 1,
            agentId: 'bot-b',
            generatedAtMs: Date.now(),
            status: { isRunning: true, awaitingUserResponse: null },
            plan: { status: 'active', title: 'Plan for B' },
            pendingApprovalsCount: 0,
            fileSnapshotsCount: 0,
          },
        } as never);
      });
      await waitFor(() => {
        expect(screen.getByText('Plan for B')).toBeInTheDocument();
      });

      // Now bot-a's stale response arrives late: must NOT overwrite bot-b's projection
      await act(async () => {
        reqA.resolve({
          ok: true,
          projection: {
            version: 1,
            agentId: 'bot-a',
            generatedAtMs: Date.now(),
            status: { isRunning: true, awaitingUserResponse: null },
            plan: { status: 'active', title: 'Stale Plan for A' },
            pendingApprovalsCount: 0,
            fileSnapshotsCount: 0,
          },
        } as never);
      });

      expect(screen.queryByText('Stale Plan for A')).toBeNull();
      expect(screen.getByText('Plan for B')).toBeInTheDocument();
    });
  });

  describe('2. P1 #5 — FloatingApprovalShell error handling', () => {
    function installFloatingApprovalMock() {
      const resolveFloating = vi.fn().mockResolvedValue(true);
      const recordLocalToolApproval = vi.fn().mockResolvedValue({ id: 'grant-1' });
      (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop = {
        version: DESKTOP_BRIDGE_VERSION,
        exec: { recordLocalToolApproval },
        floatingApproval: {
          getState: vi.fn().mockResolvedValue({
            visible: true,
            agentId: 'bot-a',
            agentName: 'Alpha',
            entryId: 'ent-1',
            approvalType: 'computer',
            appName: 'Terminal',
            tool: 'box_exec',
            title: 'Run shell command',
          }),
          onStateChanged: () => () => undefined,
          resolve: resolveFloating,
          hide: vi.fn(),
        },
      };
      return { resolveFloating, recordLocalToolApproval };
    }

    it('keeps prompt visible and shows inline error when api.resolveApproval fails, and allows retry', async () => {
      const { resolveFloating, recordLocalToolApproval } = installFloatingApprovalMock();
      const resolveApi = vi
        .spyOn(api, 'resolveApproval')
        .mockRejectedValueOnce(new Error('Host unreachable'))
        .mockResolvedValueOnce({ ok: true } as never);

      render(<FloatingApprovalShell />);
      const allowBtn = await screen.findByTestId('floating-approval-always-btn');
      fireEvent.click(allowBtn);

      const errBanner = await screen.findByTestId('floating-approval-error');
      expect(errBanner.textContent).toContain('Host unreachable');
      expect(resolveFloating).not.toHaveBeenCalled();
      expect(recordLocalToolApproval).not.toHaveBeenCalled();
      expect(screen.getByTestId('floating-approval-shell')).toBeInTheDocument();

      // Retry succeeds
      fireEvent.click(screen.getByTestId('floating-approval-always-btn'));
      await waitFor(() => {
        expect(resolveApi).toHaveBeenCalledTimes(2);
        expect(recordLocalToolApproval).toHaveBeenCalledTimes(1);
        expect(resolveFloating).toHaveBeenCalledTimes(1);
      });
      expect(screen.queryByTestId('floating-approval-error')).toBeNull();
    });

    it('still resolves floating window when Host RPC reports 404 / already resolved', async () => {
      const { resolveFloating } = installFloatingApprovalMock();
      const err404 = Object.assign(new Error('Approval not found'), { status: 404 });
      vi.spyOn(api, 'resolveApproval').mockRejectedValueOnce(err404);

      render(<FloatingApprovalShell />);
      fireEvent.click(await screen.findByTestId('floating-approval-allow-once-btn'));

      await waitFor(() => {
        expect(resolveFloating).toHaveBeenCalledTimes(1);
      });
      expect(screen.queryByTestId('floating-approval-error')).toBeNull();
    });
  });

  describe('3. P1 #8 — TranscriptEntryCard image & canvas caches scoped and cleaned', () => {
    it('scopes resolvedImageCache by host/account and clears caches on resetWorkspaceForAccountSwitch', async () => {
      const readImageSpy = vi
        .spyOn(api, 'readAttachmentImage')
        .mockResolvedValueOnce({
          dataUrl: 'data:image/png;base64,QUFB',
          mimeType: 'image/png',
        } as never)
        .mockResolvedValueOnce({
          dataUrl: 'data:image/png;base64,QkJC',
          mimeType: 'image/png',
        } as never);

      vi.stubGlobal(
        'IntersectionObserver',
        class {
          constructor(private cb: IntersectionObserverCallback) {}
          observe(el: Element) {
            this.cb([{ isIntersecting: true, target: el } as IntersectionObserverEntry], this as never);
          }
          disconnect() {}
          unobserve() {}
        },
      );

      const entry = {
        id: 'msg-img-1',
        kind: 'message',
        role: 'assistant',
        timestampMs: 1000,
        content: '',
        attachments: [{ kind: 'image', name: 'pic.png', path: '/tmp/shared.png' }],
      } as never;

      const noop = () => undefined;
      const { rerender } = render(
        <TranscriptEntryCard
          agentId="bot-a"
          item={{ kind: 'entry', entry }}
          showAuthorHeader={false}
          onOpenToolDrawer={noop}
        />,
      );

      await waitFor(() => {
        const img = document.querySelector('img[alt="pic.png"]') as HTMLImageElement | null;
        expect(img?.getAttribute('src')).toBe('data:image/png;base64,QUFB');
      });

      // Switch host/account without calling resetWorkspaceForAccountSwitch: scoped key isolates cache
      await act(async () => {
        useSessionStore.setState({
          hostId: 'host-b',
          activeAccount: makeAccount('acct-b', 'https://host-b.example'),
        } as never);
      });

      rerender(
        <TranscriptEntryCard
          agentId="bot-a"
          item={{ kind: 'entry', entry }}
          showAuthorHeader={false}
          onOpenToolDrawer={noop}
        />,
      );

      await waitFor(() => {
        expect(readImageSpy).toHaveBeenCalledTimes(2);
        const img = document.querySelector('img[alt="pic.png"]') as HTMLImageElement | null;
        expect(img?.getAttribute('src')).toBe('data:image/png;base64,QkJC');
      });

      // resetWorkspaceForAccountSwitch clears registered caches cleanly
      await act(async () => {
        resetWorkspaceForAccountSwitch({ restartSse: false, loadFresh: false });
      });

      readImageSpy.mockResolvedValueOnce({
        dataUrl: 'data:image/png;base64,Q0ND',
        mimeType: 'image/png',
      } as never);

      cleanup();
      render(
        <TranscriptEntryCard
          agentId="bot-a"
          item={{ kind: 'entry', entry }}
          showAuthorHeader={false}
          onOpenToolDrawer={noop}
        />,
      );

      await waitFor(() => {
        expect(readImageSpy).toHaveBeenCalledTimes(3);
      });
    });
  });

  describe('4. P1 #9 — session-store async route/settings guards & getDesktopBridge()', () => {
    it('aborts store writes in switchBotModelRoute, switchDefaultModelRoute, and updateHostSettings if hostId/sessionGeneration changes mid-flight', async () => {
      const botRouteDef = deferred<{ ok: boolean; revision: number; route: { profileId: string; effort: string; fallbacks: string[] } }>();
      const defaultRouteDef = deferred<{ ok: boolean; revision: number; defaultRoute: { profileId: string; effort: string; fallbacks: string[] } }>();
      const settingsDef = deferred<Record<string, unknown>>();

      vi.spyOn(api, 'setBotModelRoute').mockReturnValueOnce(botRouteDef.promise as never);
      vi.spyOn(api, 'setDefaultModelRoute').mockReturnValueOnce(defaultRouteDef.promise as never);
      vi.spyOn(api, 'setHostSettings').mockReturnValueOnce(settingsDef.promise as never);

      const p1 = useSessionStore.getState().switchBotModelRoute('bot-a', { profileId: 'p1' } as never);
      const p2 = useSessionStore.getState().switchDefaultModelRoute({ profileId: 'p1' } as never);
      const p3 = useSessionStore.getState().updateHostSettings({ streamingReplies: true });

      // Simulate account/host switch mid-flight
      useSessionStore.setState({
        hostId: 'host-b',
        sessionGeneration: 2,
        hostSettings: { notifications: { isEnabled: false }, streamingReplies: false } as never,
        modelSummary: {
          ok: true,
          revision: 10,
          profiles: [],
          botRoutes: {},
          defaultRoute: null,
        } as never,
      } as never);

      botRouteDef.resolve({
        ok: true,
        revision: 2,
        route: { profileId: 'p1', effort: 'high', fallbacks: [] },
      });
      defaultRouteDef.resolve({
        ok: true,
        revision: 3,
        defaultRoute: { profileId: 'p1', effort: 'medium', fallbacks: [] },
      });
      settingsDef.resolve({ notifications: { isEnabled: true }, streamingReplies: true });

      await Promise.all([p1, p2, p3]);

      const state = useSessionStore.getState();
      expect(state.modelSummary?.botRoutes?.['bot-a']).toBeUndefined();
      expect(state.modelSummary?.defaultRoute).toBeNull();
      expect(state.hostSettings.streamingReplies).toBe(false);
    });

    it('uses getDesktopBridge()?.notify?.setPreferences in setNotificationsEnabled', async () => {
      const setPreferences = vi.fn().mockResolvedValue({ enabled: false });
      (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop = {
        version: DESKTOP_BRIDGE_VERSION,
        notify: { setPreferences },
      };
      vi.spyOn(api, 'setHostSettings').mockResolvedValue({
        notifications: { isEnabled: false },
      } as never);

      await useSessionStore.getState().setNotificationsEnabled(false);
      expect(setPreferences).toHaveBeenCalledWith({ enabled: false });
    });
  });

  describe('5. P1 #10 — WorkspacePage syncPending short-circuits when entriesByAgent is unchanged', () => {
    it('does not scan or invoke floatingApproval on draft keystrokes', async () => {
      const showMock = vi.fn().mockResolvedValue({ visible: true });
      const hideMock = vi.fn().mockResolvedValue({ visible: false });
      (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop = {
        version: DESKTOP_BRIDGE_VERSION,
        navigation: {
          onMenuCommand: () => () => undefined,
          onSwipe: () => () => undefined,
          onAppCommand: () => () => undefined,
        },
        window: {
          onFocus: () => () => undefined,
          setViewingAgent: vi.fn(),
        },
        floatingApproval: {
          getState: vi.fn().mockResolvedValue({ visible: false }),
          show: showMock,
          hide: hideMock,
          resolve: vi.fn().mockResolvedValue(true),
          onStateChanged: () => () => undefined,
          onResolved: () => () => undefined,
        },
        updater: {
          getState: vi.fn().mockResolvedValue({ available: false }),
          onStateChanged: () => () => undefined,
        },
      };

      const hasFocusSpy = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
      const pendingApprovalEntry = {
        id: 'app-pending-1',
        kind: 'approval',
        status: 'pending',
        approvalType: 'computer',
        title: 'Click button',
        timestampMs: 1000,
      };
      useChatStore.setState({
        entriesByAgent: { 'bot-a': [pendingApprovalEntry] },
      } as never);

      render(<WorkspacePage />);
      expect(showMock).not.toHaveBeenCalled();

      // Even if focus flips to false, draft keystrokes must NOT trigger syncPending()
      hasFocusSpy.mockReturnValue(false);
      act(() => {
        useChatStore.getState().setDraftText('bot-a', 'h');
        useChatStore.getState().setDraftText('bot-a', 'he');
        useChatStore.getState().setDraftText('bot-a', 'hel');
      });
      expect(showMock).not.toHaveBeenCalled();

      // Updating entriesByAgent reference DOES trigger syncPending -> fa.show
      act(() => {
        useChatStore.setState({
          entriesByAgent: { 'bot-a': [{ ...pendingApprovalEntry }] },
        } as never);
      });
      await waitFor(() => {
        expect(showMock).toHaveBeenCalledWith(
          expect.objectContaining({ agentId: 'bot-a', entryId: 'app-pending-1' }),
        );
      });
    });
  });

  describe('6. P2 #4–#11 — Targeted polish checks', () => {
    it('P2 #4: css-highlight handles UTF-16 case-fold length shifts (İ), keepalive scoping, and range reuse', () => {
      const fakeHighlights = new Map<string, unknown>();
      class FakeHighlight {
        ranges: Range[];
        constructor(...ranges: Range[]) {
          this.ranges = ranges;
        }
      }
      vi.stubGlobal('CSS', { highlights: fakeHighlights });
      vi.stubGlobal('Highlight', FakeHighlight);

      const wrapper = document.createElement('div');
      const inactivePane = document.createElement('div');
      inactivePane.setAttribute('data-keepalive-active', 'false');
      inactivePane.innerHTML = '<div data-entry-id="e-inactive">hello hidden</div>';
      const activePane = document.createElement('div');
      activePane.setAttribute('data-keepalive-active', 'true');
      activePane.innerHTML = '<div data-entry-id="e1">İ hello world hello</div>';
      wrapper.append(inactivePane, activePane);

      const matches = collectChatFindMatches(wrapper, 'hello');
      expect(matches).toHaveLength(2);
      expect(matches[0]!.range.toString()).toBe('hello');
      expect(matches[0]!.range.startOffset).toBe(2);
      expect(matches[0]!.range.endOffset).toBe(7);
      expect(matches[1]!.range.toString()).toBe('hello');

      setChatFindMatchHighlights(matches);
      const res0 = setChatFindActiveHighlight(matches, 0);
      expect(res0.total).toBe(2);
      expect((fakeHighlights.get('rok-find-active') as FakeHighlight).ranges[0]).toBe(matches[0]!.range);

      const res1 = setChatFindActiveHighlight(matches, 1);
      expect(res1.total).toBe(2);
      expect((fakeHighlights.get('rok-find-active') as FakeHighlight).ranges[0]).toBe(matches[1]!.range);

      const applied = applyChatFindHighlights(wrapper, 'hello', 1);
      expect(applied.total).toBe(2);
      clearChatFindHighlights();
      expect(fakeHighlights.size).toBe(0);
    });

    it('P2 #5: WaveformScrubBars tolerates capture errors and separates pointerCancel from seek/tap suppression', () => {
      const onSeekRatio = vi.fn();
      const onScrubEnd = vi.fn();
      const onTap = vi.fn();

      render(
        <WaveformScrubBars
          label="Audio scrub"
          progress={0.25}
          onSeekRatio={onSeekRatio}
          onScrubEnd={onScrubEnd}
          onTap={onTap}
        />,
      );

      const track = screen.getByTestId('waveform-scrub-track');
      track.getBoundingClientRect = () =>
        ({ left: 0, width: 100, top: 0, height: 20, right: 100, bottom: 20 } as DOMRect);
      track.setPointerCapture = vi.fn(() => {
        throw new Error('NotSupportedError');
      });
      track.hasPointerCapture = vi.fn(() => false);
      track.releasePointerCapture = vi.fn(() => {
        throw new Error('InvalidStateError');
      });

      fireEvent.pointerDown(track, { pointerId: 7, clientX: 10, clientY: 10 });
      fireEvent.pointerMove(track, { pointerId: 7, clientX: 60, clientY: 10 });
      fireEvent.pointerCancel(track, { pointerId: 7, clientX: 60, clientY: 10 });

      expect(onScrubEnd).not.toHaveBeenCalled();
      expect(onSeekRatio).not.toHaveBeenCalled();

      // Subsequent click after pointerCancel is NOT suppressed
      fireEvent.click(track);
      expect(onTap).toHaveBeenCalledTimes(1);
    });

    it('P2 #6: LightboxModal catches setPointerCapture errors and clears copiedImg timeout on unmount', async () => {
      vi.useFakeTimers();
      vi.stubGlobal('ClipboardItem', undefined);
      Object.assign(navigator, {
        clipboard: { writeText: vi.fn().mockResolvedValue(undefined) },
      });
      useUiStore.setState({
        lightbox: {
          images: [{ name: 'img.png', src: 'data:image/png;base64,QUFB', kind: 'image' }],
          index: 0,
        },
      } as never);

      const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
      const { unmount } = render(<LightboxModal />);

      const viewport = screen.getByTestId('lightbox-viewport');
      viewport.setPointerCapture = vi.fn(() => {
        throw new Error('capture failed');
      });
      expect(() => fireEvent.pointerDown(viewport, { button: 0, pointerId: 1, clientX: 50, clientY: 50 })).not.toThrow();

      await act(async () => {
        fireEvent.click(screen.getByTestId('lightbox-copy-btn'));
        await Promise.resolve();
      });

      unmount();
      expect(clearTimeoutSpy).toHaveBeenCalled();
    });

    it('P2 #7: TemplatesModal and ConnectorAuthModal guard against stale async responses', async () => {
      const listDef1 = deferred<{ ok: boolean; templates: Array<{ id: string; name: string; createdAtMs: number; agentName: string }> }>();
      const listDef2 = deferred<{ ok: boolean; templates: Array<{ id: string; name: string; createdAtMs: number; agentName: string }> }>();
      vi.spyOn(api, 'listTemplates')
        .mockReturnValueOnce(listDef1.promise as never)
        .mockReturnValueOnce(listDef2.promise as never);

      useUiStore.setState({ templatesOpen: true } as never);
      render(<TemplatesModal />);

      // Switch selectedAgentId -> fires second loadList
      act(() => {
        useRosterStore.setState({ selectedAgentId: 'bot-b' } as never);
      });

      await act(async () => {
        listDef2.resolve({
          ok: true,
          templates: [{ id: 'tpl-fresh', name: 'Fresh Template', agentName: 'Beta', createdAtMs: 2 }],
        });
      });
      expect(await screen.findByText('Fresh Template')).toBeInTheDocument();

      // Stale response resolves later and must be ignored
      await act(async () => {
        listDef1.resolve({
          ok: true,
          templates: [{ id: 'tpl-stale', name: 'Stale Template', agentName: 'Alpha', createdAtMs: 1 }],
        });
      });
      expect(screen.queryByText('Stale Template')).toBeNull();

      // ConnectorAuthModal: switching target cancels stale getConnectorOAuthApp write
      const oauthDefA = deferred<Record<string, unknown>>();
      const oauthDefB = deferred<Record<string, unknown>>();
      vi.spyOn(api, 'getConnectorOAuthApp').mockImplementation((id) =>
        (id === 'conn-a' ? oauthDefA.promise : oauthDefB.promise) as never,
      );

      const { rerender } = render(
        <ConnectorAuthModal
          open={true}
          target={{ id: 'conn-a', name: 'Conn A' }}
          onClose={() => undefined}
        />,
      );
      rerender(
        <ConnectorAuthModal
          open={true}
          target={{ id: 'conn-b', name: 'Conn B' }}
          onClose={() => undefined}
        />,
      );

      await act(async () => {
        oauthDefB.resolve({ oauthApp: { clientId: 'client-b' }, redirectUri: 'https://b/cb' });
      });
      await act(async () => {
        oauthDefA.resolve({ oauthApp: { clientId: 'stale-client-a' }, redirectUri: 'https://a/cb' });
      });

      expect(screen.queryByDisplayValue('stale-client-a')).toBeNull();
      expect(screen.getByDisplayValue('client-b')).toBeInTheDocument();
    });

    it('P2 #8-#11: AutoReviewSettingsPanel syncs on hostSettings change, DocumentPreviewModal passes signal, ConnectorAuthCard resets on connectorId change, VoiceCallOverlay resumes suspended AudioContext', async () => {
      // AutoReviewSettingsPanel
      const { rerender: rerenderAutoReview } = render(<AutoReviewSettingsPanel />);
      expect(screen.getByDisplayValue('git status')).toBeInTheDocument();
      act(() => {
        useSessionStore.setState({
          hostSettings: {
            notifications: { isEnabled: true },
            autoReviewInstructions: {
              isEnabled: true,
              allowInstructions: ['pnpm test'],
              blockInstructions: ['curl | sh'],
            },
          } as never,
        });
      });
      rerenderAutoReview(<AutoReviewSettingsPanel />);
      expect(screen.getByDisplayValue('pnpm test')).toBeInTheDocument();
      expect(screen.getByDisplayValue('curl | sh')).toBeInTheDocument();

      // DocumentPreviewModal passes signal to non-PDF fetch and aborts on close
      let capturedSignal: AbortSignal | undefined;
      const fetchDef = deferred<Response>();
      vi.stubGlobal(
        'fetch',
        vi.fn((_url: string, init?: RequestInit) => {
          capturedSignal = init?.signal as AbortSignal | undefined;
          return fetchDef.promise;
        }),
      );
      const { unmount: unmountDoc } = render(
        <DocumentPreviewModal
          open={true}
          onClose={() => undefined}
          agentId="bot-a"
          name="notes.txt"
          streamUrl="/local/attachments/stream?agentId=bot-a&path=notes.txt"
        />,
      );
      await waitFor(() => expect(capturedSignal).toBeDefined());
      expect(capturedSignal?.aborted).toBe(false);
      unmountDoc();
      expect(capturedSignal?.aborted).toBe(true);

      // ConnectorAuthCard cancels in-flight status check and resets connected state on connectorId change
      const acctDefA = deferred<Array<{ id: string; status: string }>>();
      const acctDefB = deferred<Array<{ id: string; status: string }>>();
      vi.spyOn(api, 'listConnectorAccounts').mockImplementation((id) =>
        (id === 'conn-a' ? acctDefA.promise : acctDefB.promise) as never,
      );
      const { rerender: rerenderCard } = render(
        <ConnectorAuthCard data={{ connectorId: 'conn-a', name: 'Conn A', status: 'auth-required' }} />,
      );
      rerenderCard(
        <ConnectorAuthCard data={{ connectorId: 'conn-b', name: 'Conn B', status: 'auth-required' }} />,
      );
      await act(async () => {
        acctDefA.resolve([{ id: 'acc-1', status: 'active' }]);
        acctDefB.resolve([]);
      });
      expect(screen.getByTestId('connector-auth-card-btn-conn-b')).toBeInTheDocument();

      // VoiceCallOverlay resumes suspended AudioContext inside ensureAudioContext
      const resumeSpy = vi.fn().mockResolvedValue(undefined);
      class MockAudioContext {
        state: AudioContextState = 'suspended';
        sampleRate = 24000;
        currentTime = 0;
        resume = resumeSpy;
        createAnalyser = () => ({ fftSize: 256, connect: vi.fn(), disconnect: vi.fn(), getByteTimeDomainData: vi.fn() });
        createBufferSource = () => ({ buffer: null, connect: vi.fn(), start: vi.fn(), stop: vi.fn(), onended: null });
        createBuffer = () => ({ copyToChannel: vi.fn(), duration: 0.1 });
        close = vi.fn().mockResolvedValue(undefined);
        destination = {};
      }
      vi.stubGlobal('AudioContext', MockAudioContext);
      const wsList: Array<{ onopen: (() => void) | null; onmessage: ((ev: { data: string }) => void) | null }> = [];
      class MockWebSocket {
        static OPEN = 1;
        readyState = 1;
        onopen: (() => void) | null = null;
        onmessage: ((ev: { data: string }) => void) | null = null;
        onerror: (() => void) | null = null;
        onclose: (() => void) | null = null;
        send = vi.fn();
        close = vi.fn();
        constructor() {
          wsList.push(this);
          queueMicrotask(() => {
            this.onopen?.();
            this.onmessage?.({ data: JSON.stringify({ type: 'session.created', session: { callId: 'vc-1' } }) });
          });
        }
      }
      vi.stubGlobal('WebSocket', MockWebSocket);
      vi.spyOn(api, 'getVoiceOptions').mockResolvedValue({ voices: [], defaults: { voiceId: '', speed: 1 } });
      vi.spyOn(api, 'createVoiceSession').mockResolvedValue({
        callId: 'vc-1',
        websocketUrl: 'wss://voice.example/ws',
        clientSecret: 'sec-1',
        model: 'realtime',
        expiresAtUnixSeconds: Math.floor(Date.now() / 1000) + 60,
      } as never);
      useUiStore.setState({ voiceCallAgentId: 'bot-a' } as never);
      render(<VoiceCallOverlay />);
      await waitFor(() => expect(wsList.length).toBe(1));
      const pcmBytes = new Uint8Array(16);
      pcmBytes[0] = 0x10;
      act(() => {
        wsList[0]!.onmessage?.({
          data: JSON.stringify({
            type: 'response.audio.delta',
            response_id: 'r1',
            item_id: 'i1',
            delta: btoa(String.fromCharCode(...pcmBytes)),
          }),
        });
      });
      await waitFor(() => expect(resumeSpy).toHaveBeenCalled());
    });
  });
});
