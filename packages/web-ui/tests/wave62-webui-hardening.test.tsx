import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary, TolerantTranscriptEntry } from '@rokbot/protocol';
import { Modal, hasOpenModal } from '@/components/common/Modal';
import {
  MarkdownContent,
  findSafeStreamingSplitEnd,
} from '@/components/chat/MarkdownContent';
import { PluginSandboxedDrawer } from '@/components/plugins/PluginSlotRenderer';
import { WorkspacePage, hasOpenOverlay } from '@/components/workspace/WorkspacePage';
import { resetChatRuntime, useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { DESKTOP_BRIDGE_VERSION } from '@/transport/desktop-bridge';
import { api } from '@/transport';

function makeAgent(id: string, name = id): AgentSummary {
  return {
    id,
    name,
    isGroup: false,
    isRunning: false,
    isComposingMessage: false,
    hasUnread: false,
    unreadCount: 0,
    lastMessageTimestampMs: 1_700_000_000_000,
    lastMessagePreview: 'Ready',
  } as unknown as AgentSummary;
}

function makeMessageEntry(id: string, seq: number, text: string): TolerantTranscriptEntry {
  return {
    id,
    seq,
    kind: 'message',
    role: 'assistant',
    timestampMs: 1_700_000_000_000 + seq,
    text,
    blocks: [{ type: 'text', text }],
  } as unknown as TolerantTranscriptEntry;
}

describe('Wave 62 Web UI hardening', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    resetChatRuntime();
    useSessionStore.setState({
      lang: 'en',
      appearance: 'light',
      authenticated: true,
      activeAccount: {
        id: 'acct-w62',
        label: 'Wave62 Host',
        gatewayUrl: 'https://host.rokbot.example',
        token: 'tok-w62',
        deviceId: 'dev-w62',
        pairedAt: 1,
      },
      trays: [],
      boxDiskPressure: null,
      hostSettings: {},
    } as never);
    useRosterStore.setState({
      agents: [makeAgent('bot-1', 'Alpha'), makeAgent('bot-2', 'Beta')],
      selectedAgentId: 'bot-1',
    });
    useChatStore.setState({
      entriesByAgent: {},
      optimisticByAgent: {},
      multiSelectMode: false,
      selectedEntryIds: [],
    });
    useUiStore.setState({
      route: 'workspace',
      workspaceMode: 'chat',
      rightPanelOpen: false,
      sidebarCollapsed: false,
      settingsOpen: false,
      connectorsOpen: false,
      computerModal: null,
      pluginStudioOpen: false,
      newBotOpen: false,
      newGroupOpen: false,
      searchOpen: false,
      shortcutsOpen: false,
      traysOpen: false,
      tasksHubOpen: false,
      templatesOpen: false,
      notificationsOpen: false,
      accountSwitcherOpen: false,
      onboardingOpen: false,
      changelogOpen: false,
      hiddenDrawerOpen: false,
      pluginDrawer: null,
      lightbox: null,
      agentExchangeTarget: null,
      pendingIncomingCallId: null,
      voiceCallFeedback: null,
      toolDrawerEntry: null,
      toasts: [],
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete (window as unknown as { rokbot?: unknown }).rokbot;
  });

  describe('1. P1 #4: Stacked Modal Escape closes only topmost layer', () => {
    it('closes only the topmost modal on Escape, stops immediate propagation, and preserves stack order across parent re-renders', () => {
      const outerClose1 = vi.fn();
      const outerClose2 = vi.fn();
      const innerClose = vi.fn();
      const extraWindowListener = vi.fn();

      const { rerender } = render(
        <>
          <Modal open={true} onClose={outerClose1} testId="modal-outer" title="Outer">
            <div>Outer body</div>
          </Modal>
          <Modal open={true} onClose={innerClose} testId="modal-inner" title="Inner">
            <div>Inner body</div>
          </Modal>
        </>,
      );

      expect(hasOpenModal()).toBe(true);

      // Re-render outer modal with a new onClose identity while inner is open:
      // inner must stay topmost on openModalStack.
      rerender(
        <>
          <Modal open={true} onClose={outerClose2} testId="modal-outer" title="Outer">
            <div>Outer body updated</div>
          </Modal>
          <Modal open={true} onClose={innerClose} testId="modal-inner" title="Inner">
            <div>Inner body</div>
          </Modal>
        </>,
      );

      window.addEventListener('keydown', extraWindowListener);
      try {
        const esc1 = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
        window.dispatchEvent(esc1);

        expect(innerClose).toHaveBeenCalledTimes(1);
        expect(outerClose1).not.toHaveBeenCalled();
        expect(outerClose2).not.toHaveBeenCalled();
        expect(extraWindowListener).not.toHaveBeenCalled();

        // Now close inner modal; next Escape should close outer modal.
        rerender(
          <>
            <Modal open={true} onClose={outerClose2} testId="modal-outer" title="Outer">
              <div>Outer body updated</div>
            </Modal>
            <Modal open={false} onClose={innerClose} testId="modal-inner" title="Inner">
              <div>Inner body</div>
            </Modal>
          </>,
        );

        const esc2 = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
        window.dispatchEvent(esc2);

        expect(outerClose2).toHaveBeenCalledTimes(1);
        expect(extraWindowListener).not.toHaveBeenCalled();
      } finally {
        window.removeEventListener('keydown', extraWindowListener);
      }

      // Unmount all modals -> stack is empty
      cleanup();
      expect(hasOpenModal()).toBe(false);
    });

    it('blocks lower modals when topmost modal has closeDisabled=true', () => {
      const outerClose = vi.fn();
      const innerClose = vi.fn();

      render(
        <>
          <Modal open={true} onClose={outerClose} testId="modal-outer-2" title="Outer">
            <div>Outer</div>
          </Modal>
          <Modal open={true} closeDisabled={true} onClose={innerClose} testId="modal-inner-2" title="Inner">
            <div>Inner</div>
          </Modal>
        </>,
      );

      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(innerClose).not.toHaveBeenCalled();
      expect(outerClose).not.toHaveBeenCalled();
    });
  });

  describe('2. P2 #7: Guard WorkspacePage global shortcuts when overlays/modals are open', () => {
    function setupWorkspaceStubs() {
      vi.spyOn(useSessionStore.getState(), 'refreshHostContext').mockResolvedValue(undefined);
      vi.spyOn(useRosterStore.getState(), 'loadAgents').mockResolvedValue(undefined as never);
      vi.spyOn(api.transport, 'subscribeEvents').mockReturnValue(() => undefined);
    }

    it('skips shortcuts on e.defaultPrevented or when overlays/modals are open, and preserves normal shortcuts when clear', () => {
      setupWorkspaceStubs();
      render(<WorkspacePage />);

      // Baseline: when no overlay is open, Cmd+K, Cmd+B, and Escape (multiSelect) work normally.
      expect(hasOpenOverlay(useUiStore.getState())).toBe(false);

      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', metaKey: true, bubbles: true, cancelable: true }));
      });
      expect(useUiStore.getState().sidebarCollapsed).toBe(true);

      act(() => {
        useChatStore.setState({ multiSelectMode: true });
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(useChatStore.getState().multiSelectMode).toBe(false);

      // Guard 1: e.defaultPrevented stops WorkspacePage shortcuts
      const prevented = new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true, cancelable: true });
      prevented.preventDefault();
      act(() => {
        window.dispatchEvent(prevented);
      });
      expect(useUiStore.getState().searchOpen).toBe(false);

      // Guard 2: blocking store overlay (e.g. settingsOpen) suppresses global shortcuts & multiSelect Escape
      act(() => {
        useUiStore.setState({ settingsOpen: true, sidebarCollapsed: false });
        useChatStore.setState({ multiSelectMode: true });
      });
      expect(hasOpenOverlay(useUiStore.getState())).toBe(true);

      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true, cancelable: true }));
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', metaKey: true, bubbles: true, cancelable: true }));
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', metaKey: true, bubbles: true, cancelable: true }));
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(useUiStore.getState().searchOpen).toBe(false);
      expect(useUiStore.getState().newBotOpen).toBe(false);
      expect(useUiStore.getState().sidebarCollapsed).toBe(false);
      expect(useChatStore.getState().multiSelectMode).toBe(true);

      // Guard 3: shortcutsOpen blocks Cmd+K, while Escape still dismisses shortcutsOpen itself
      act(() => {
        useUiStore.setState({ settingsOpen: false, shortcutsOpen: true });
      });
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true, cancelable: true }));
      });
      expect(useUiStore.getState().searchOpen).toBe(false);

      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(useUiStore.getState().shortcutsOpen).toBe(false);

      // Now clear -> Cmd+K works again
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true, cancelable: true }));
      });
      expect(useUiStore.getState().searchOpen).toBe(true);
    });

    it('detects standalone Modal open via hasOpenOverlay', () => {
      setupWorkspaceStubs();
      render(
        <>
          <WorkspacePage />
          <Modal open={true} onClose={vi.fn()} title="Confirm">
            <div>Confirm</div>
          </Modal>
        </>,
      );

      expect(hasOpenOverlay(useUiStore.getState())).toBe(true);
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', metaKey: true, bubbles: true, cancelable: true }));
      });
      expect(useUiStore.getState().newBotOpen).toBe(false);
    });
  });

  describe('3. P2 #8: PluginSandboxedDrawer Escape dismissal & Electron external URL resolution', () => {
    it('dismisses on Escape only when no Modal or Lightbox is stacked on top', () => {
      useUiStore.setState({
        pluginDrawer: {
          pluginId: 'agy-remote',
          title: 'AGY Remote',
          url: 'https://host.rokbot.example/plugins/agy-remote/?ticket=t1',
        },
      });
      const onModalClose = vi.fn();

      const { rerender } = render(
        <>
          <PluginSandboxedDrawer />
          <Modal open={true} onClose={onModalClose} title="Top Modal">
            <div>Confirm action</div>
          </Modal>
        </>,
      );

      // First Escape closes only the topmost Modal; drawer stays open
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(onModalClose).toHaveBeenCalledTimes(1);
      expect(useUiStore.getState().pluginDrawer).not.toBeNull();

      // Close modal, then Escape dismisses PluginSandboxedDrawer
      rerender(
        <>
          <PluginSandboxedDrawer />
          <Modal open={false} onClose={onModalClose} title="Top Modal">
            <div>Confirm action</div>
          </Modal>
        </>,
      );

      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(useUiStore.getState().pluginDrawer).toBeNull();
    });

    it('resolves external <a href> clicks via openResolvedPluginUrlExternally in Electron desktop mode and browser mode', async () => {
      const openExternalSpy = vi.fn().mockResolvedValue(undefined);
      (window as unknown as { rokbot?: unknown }).rokbot = {
        version: DESKTOP_BRIDGE_VERSION,
        app: { openExternal: openExternalSpy },
      };

      const origResolve = api.transport.resolvePluginUiUrl;
      const resolveSpy = vi
        .fn()
        .mockResolvedValue('http://127.0.0.1:18996/plugins/agy-remote/?ticket=t1');
      api.transport.resolvePluginUiUrl = resolveSpy;

      try {
        useUiStore.setState({
          pluginDrawer: {
            pluginId: 'agy-remote',
            title: 'AGY Remote',
            url: '/plugins/agy-remote/?ticket=t1',
          },
        });

        render(<PluginSandboxedDrawer />);
        const link = screen.getByTestId('plugin-drawer-external-link');
        const ev = new MouseEvent('click', { bubbles: true, cancelable: true });
        fireEvent(link, ev);
        expect(ev.defaultPrevented).toBe(true);

        await waitFor(() => {
          expect(resolveSpy).toHaveBeenCalledWith('/plugins/agy-remote/?ticket=t1');
          expect(openExternalSpy).toHaveBeenCalledWith(
            'http://127.0.0.1:18996/plugins/agy-remote/?ticket=t1',
          );
        });

        // Browser mode (no desktop bridge): uses window.open + resolved URL
        delete (window as unknown as { rokbot?: unknown }).rokbot;
        const replaceSpy = vi.fn();
        const closeSpy = vi.fn();
        const openSpy = vi.spyOn(window, 'open').mockReturnValue({
          opener: {},
          location: { replace: replaceSpy, href: '' },
          close: closeSpy,
        } as unknown as Window);

        fireEvent.click(link);
        await waitFor(() => {
          expect(openSpy).toHaveBeenCalledWith('about:blank', '_blank');
          expect(replaceSpy).toHaveBeenCalledWith(
            'http://127.0.0.1:18996/plugins/agy-remote/?ticket=t1',
          );
          expect(closeSpy).not.toHaveBeenCalled();
        });
      } finally {
        api.transport.resolvePluginUiUrl = origResolve;
      }
    });
  });

  describe('4. P2 #9: MarkdownContent streaming split think-tag edge cases', () => {
    it('does not clear inThinkCloseTag on mismatched closing think tags inside findSafeStreamingSplitEnd', () => {
      const body = 'x'.repeat(650);
      const mismatched = `<think>${body}\n\n</thought>\n\n${body}\n\ntail`;
      expect(findSafeStreamingSplitEnd(mismatched, 600, mismatched.length - 10)).toBe(-1);

      const matched = `<think>${body}\n\n</thought>\n\n</THINK   >\n\n${'y'.repeat(100)}`;
      const split = findSafeStreamingSplitEnd(matched, 600, matched.length - 10);
      expect(split).toBeGreaterThan(600);
      expect(matched.slice(0, split)).toContain('</THINK   >');
    });

    it('handles streaming close tags with >32 chars of whitespace without splitting mid-tag', () => {
      const visibleIntro = 'v'.repeat(650);
      const hiddenThought = 'h'.repeat(700);
      const spacedClosePrefix = `${visibleIntro}\n\n<think>${hiddenThought}\n\n</think${' '.repeat(45)}`;
      const completed = `${spacedClosePrefix}>\n\nFinal visible answer`;

      const { rerender, container } = render(
        <MarkdownContent content={spacedClosePrefix} streaming={true} />,
      );
      expect(container.textContent).toContain('vvvv');
      expect(container.textContent).not.toContain('hhhh');

      rerender(<MarkdownContent content={completed} streaming={true} />);
      expect(container.textContent).toContain('vvvv');
      expect(container.textContent).toContain('Final visible answer');
      expect(container.textContent).not.toContain('hhhh');
      expect(container.textContent).not.toContain('</think');

      // Also verify prefill-opened orphan </think   > across >1200 total streaming chars
      const orphanPrefix = `${'a'.repeat(700)}</think${' '.repeat(45)}`;
      const orphanCompleted = `${orphanPrefix}>\n\n${'b'.repeat(600)}`;
      const { rerender: rerenderOrphan, container: orphanContainer } = render(
        <MarkdownContent content={orphanPrefix} streaming={true} />,
      );
      rerenderOrphan(<MarkdownContent content={orphanCompleted} streaming={true} />);
      expect(orphanContainer.textContent).toContain('bbbb');
      expect(orphanContainer.textContent).not.toContain('aaaa');
      expect(orphanContainer.textContent).not.toContain('</think');
    });
  });

  describe('5. P2 #10: chat-store flushDeltaBuffer reverse scan on tail updates', () => {
    it('updates tail streaming entry cleanly in long histories via reverse scan while preserving reactions', () => {
      vi.useFakeTimers();
      const history: TolerantTranscriptEntry[] = [];
      for (let i = 0; i < 600; i += 1) {
        history.push(makeMessageEntry(`msg-${i}`, i + 1, `Message ${i}`));
      }
      history[599] = {
        ...history[599]!,
        reactions: [{ emoji: '👍', count: 1, byMe: true }],
      } as TolerantTranscriptEntry;

      useChatStore.setState({
        entriesByAgent: { 'bot-1': history },
      });

      act(() => {
        useChatStore.getState().queueStreamingEntry(
          'bot-1',
          'updated',
          makeMessageEntry('msg-599', 600, 'Message 599 updated tail'),
        );
        vi.advanceTimersByTime(100);
      });

      const updated = useChatStore.getState().entriesByAgent['bot-1']!;
      expect(updated).toHaveLength(600);
      expect(updated[599]!.text).toBe('Message 599 updated tail');
      expect((updated[599] as { reactions?: unknown[] }).reactions).toEqual([
        { emoji: '👍', count: 1, byMe: true },
      ]);
    });
  });
});
