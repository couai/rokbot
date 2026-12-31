import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary } from '@rokbot/protocol';
import { CalendarEventCard } from '@/components/chat/cards/CalendarEventCard';
import { McpAppCard } from '@/components/chat/cards/McpAppCard';
import { LibrarySubTab } from '@/components/detail/BotDetailSubTabs';
import { PluginSandboxedDrawer, parseSafePluginDrawerUrl } from '@/components/plugins/PluginSlotRenderer';
import { SearchDialog } from '@/components/workspace/SearchDialog';
import { TasksThreadsHubModal } from '@/components/workspace/TasksThreadsHubModal';
import {
  clearLegacyMediaBlobCache,
  getLegacyBlobCacheStatsForTesting,
  loadAttachmentBlobUrlViaChunks,
  setLegacyBlobCacheLimitsForTesting,
} from '@/lib/legacy-media-fallback';
import {
  dispatchRokBotOAuthCallbackUrl,
  launchConnectorOAuthFlow,
  launchOAuthPopupFlow,
} from '@/lib/oauth-flow';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';
import { DESKTOP_BRIDGE_VERSION } from '@/transport/desktop-bridge';

function makeAgent(id: string, name: string, patch: Record<string, unknown> = {}): AgentSummary {
  return {
    id,
    name,
    title: 'Assistant',
    isGroup: false,
    isRunning: false,
    isComposingMessage: false,
    hasUnread: false,
    unreadCount: 0,
    lastActivityAt: 1000,
    lastViewedAt: 1000,
    ...patch,
  } as AgentSummary;
}

describe('oauth-flow security hardening', () => {
  beforeEach(() => {
    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      activeAccount: {
        id: 'acc-1',
        label: 'Host',
        gatewayUrl: 'https://host.rokbot.example',
        deviceId: 'd1',
        pairedAt: 1,
      },
    });
  });

  afterEach(() => {
    cleanup();
    delete (window as { rokbotDesktop?: unknown }).rokbotDesktop;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('rejects non-http(s) authUrl before opening popup or external browser', async () => {
    const openSpy = vi.spyOn(window, 'open').mockReturnValue({ closed: false, close: vi.fn() } as unknown as Window);
    const openExternalSpy = vi.fn().mockResolvedValue(undefined);
    window.rokbotDesktop = { version: DESKTOP_BRIDGE_VERSION, app: { openExternal: openExternalSpy } } as never;

    for (const badUrl of ['javascript:alert(1)', 'data:text/html,<script>1</script>', 'file:///etc/passwd', '/oauth/start', '']) {
      const popupRes = await launchOAuthPopupFlow(badUrl, 'st-1', 50);
      expect(popupRes.status).toBe('error');

      const connRes = await launchConnectorOAuthFlow({
        authUrl: badUrl,
        expectedState: 'st-1',
        timeoutMs: 50,
      });
      expect(connRes.status).toBe('error');
    }

    expect(openSpy).not.toHaveBeenCalled();
    expect(openExternalSpy).not.toHaveBeenCalled();
  });

  it('enforces event.source === popup, known origin, and fail-closed expectedState', async () => {
    vi.useFakeTimers();
    const fakePopup = { closed: false, close: vi.fn() } as unknown as Window;
    const otherWindow = { closed: false, close: vi.fn() } as unknown as Window;
    vi.spyOn(window, 'open').mockReturnValue(fakePopup);

    const flowPromise = launchOAuthPopupFlow(
      'https://auth.example.com/authorize?redirect_uri=https%3A%2F%2Fhost.rokbot.example%2Foauth%2Fcallback',
      'expected-state-123',
      500,
    );

    // 1) Wrong source window -> ignored
    window.dispatchEvent(
      new MessageEvent('message', {
        source: otherWindow,
        origin: 'https://host.rokbot.example',
        data: { type: 'rokbot-oauth-callback', code: 'evil-code', state: 'expected-state-123' },
      }),
    );

    // 2) Correct source but untrusted origin -> ignored
    window.dispatchEvent(
      new MessageEvent('message', {
        source: fakePopup,
        origin: 'https://evil.example.com',
        data: { type: 'rokbot-oauth-callback', code: 'evil-origin-code', state: 'expected-state-123' },
      }),
    );

    // 3) Correct source + opaque 'null' origin -> ignored
    window.dispatchEvent(
      new MessageEvent('message', {
        source: fakePopup,
        origin: 'null',
        data: { type: 'rokbot-oauth-callback', code: 'null-origin-code', state: 'expected-state-123' },
      }),
    );

    // 4) Correct source + known origin, but MISSING state when expectedState is set -> fail closed (ignored)
    window.dispatchEvent(
      new MessageEvent('message', {
        source: fakePopup,
        origin: 'https://host.rokbot.example',
        data: { type: 'rokbot-oauth-callback', code: 'no-state-code' },
      }),
    );

    // 5) Correct source + known origin, but MISMATCHED state -> ignored
    window.dispatchEvent(
      new MessageEvent('message', {
        source: fakePopup,
        origin: 'https://host.rokbot.example',
        data: { type: 'rokbot-oauth-callback', code: 'wrong-state-code', state: 'other' },
      }),
    );

    // 6) CustomEvent without matching state -> ignored
    dispatchRokBotOAuthCallbackUrl('rokbot://oauth/callback?code=missing-state');

    // None of the above should settle the flow; now send legitimate callback with matching source, origin, and state
    window.dispatchEvent(
      new MessageEvent('message', {
        source: fakePopup,
        origin: 'https://host.rokbot.example',
        data: { type: 'rokbot-oauth-callback', code: 'good-code', state: 'expected-state-123' },
      }),
    );

    const res = await flowPromise;
    expect(res.status).toBe('completed');
    expect(res.payload?.code).toBe('good-code');
    expect(res.payload?.state).toBe('expected-state-123');
  });

  it('ignores window message events in launchConnectorOAuthFlow when openedExternal is used (popup === null)', async () => {
    vi.useFakeTimers();
    const openExternalSpy = vi.fn().mockResolvedValue(undefined);
    window.rokbotDesktop = {
      version: DESKTOP_BRIDGE_VERSION,
      app: { openExternal: openExternalSpy },
    } as never;

    const flowPromise = launchConnectorOAuthFlow({
      authUrl: 'https://auth.example.com/authorize',
      expectedState: 'st-ext',
      timeoutMs: 200,
    });

    await act(async () => {
      await Promise.resolve();
    });

    // Forged postMessage when popup is null must be ignored
    window.dispatchEvent(
      new MessageEvent('message', {
        source: window,
        origin: window.location.origin,
        data: { type: 'rokbot-oauth-callback', code: 'forged', state: 'st-ext' },
      }),
    );

    // Let timeout elapse -> must time out rather than accepting forged message
    await act(async () => {
      vi.advanceTimersByTime(250);
    });
    const res = await flowPromise;
    expect(openExternalSpy).toHaveBeenCalledWith('https://auth.example.com/authorize');
    expect(res.status).toBe('error');
    expect(res.error).toBe('OAuth timed out');
  });
});

describe('PluginSandboxedDrawer URL validation & isInteractiveApp restriction', () => {
  afterEach(() => {
    cleanup();
    useUiStore.setState({ pluginDrawer: null });
    vi.restoreAllMocks();
  });

  it('parseSafePluginDrawerUrl allows http(s) and /plugin-ui/ or /plugins/ paths and rejects dangerous schemes', () => {
    expect(parseSafePluginDrawerUrl('https://host.example/plugins/agy-remote/?t=1')?.pathname).toBe(
      '/plugins/agy-remote/',
    );
    expect(parseSafePluginDrawerUrl('/plugin-ui/notes/index.html')?.pathname).toBe('/plugin-ui/notes/index.html');
    expect(parseSafePluginDrawerUrl('/plugins/agy-remote/')?.pathname).toBe('/plugins/agy-remote/');

    expect(parseSafePluginDrawerUrl('javascript:alert(1)')).toBeNull();
    expect(parseSafePluginDrawerUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(parseSafePluginDrawerUrl('//evil.com/plugins/agy-remote/')).toBeNull();
    expect(parseSafePluginDrawerUrl('/plugins/../secret')).toBeNull();
    expect(parseSafePluginDrawerUrl('/arbitrary/path')).toBeNull();
  });

  it('rejects unsafe drawer.url without rendering iframe or external anchor', () => {
    useUiStore.setState({
      pluginDrawer: {
        pluginId: 'agy-remote',
        title: 'Evil Drawer',
        url: 'javascript:alert(document.domain)',
      },
    });
    render(<PluginSandboxedDrawer />);

    expect(screen.getByTestId('plugin-drawer-invalid-url')).toBeInTheDocument();
    expect(screen.queryByTestId('plugin-interactive-iframe')).not.toBeInTheDocument();
    expect(screen.queryByTestId('plugin-sandboxed-iframe')).not.toBeInTheDocument();
    expect(document.querySelector('a[href]')).toBeNull();
  });

  it('does not elevate to interactive iframe via substring match or mismatched pluginId', () => {
    // Substring match in query param on agy-remote pluginId -> MUST stay sandboxed
    useUiStore.setState({
      pluginDrawer: {
        pluginId: 'agy-remote',
        title: 'Spoofed Query',
        url: 'https://evil.example/?next=/plugins/agy-remote/',
      },
    });
    const { rerender } = render(<PluginSandboxedDrawer />);
    const sandboxed1 = screen.getByTestId('plugin-sandboxed-iframe') as HTMLIFrameElement;
    expect(sandboxed1.getAttribute('sandbox')).toBe('allow-scripts allow-forms');
    expect(screen.queryByTestId('plugin-interactive-iframe')).not.toBeInTheDocument();

    // Non-agy-remote pluginId with /plugins/agy-remote/ path -> MUST stay sandboxed
    act(() => {
      useUiStore.setState({
        pluginDrawer: {
          pluginId: 'other-plugin',
          title: 'Other Plugin',
          url: 'https://host.example/plugins/agy-remote/',
        },
      });
    });
    rerender(<PluginSandboxedDrawer />);
    const sandboxed2 = screen.getByTestId('plugin-sandboxed-iframe') as HTMLIFrameElement;
    expect(sandboxed2.getAttribute('sandbox')).toBe('allow-scripts allow-forms');
    expect(screen.queryByTestId('plugin-interactive-iframe')).not.toBeInTheDocument();
  });
});

describe('Card and Library link URL safety', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('CalendarEventCard gates meetingUrl on http/https/mailto and blocks javascript:/data:', () => {
    const { rerender } = render(
      <CalendarEventCard data={{ title: 'Sync', meetingUrl: 'javascript:alert(1)' }} />,
    );
    expect(screen.queryByRole('link')).not.toBeInTheDocument();

    rerender(<CalendarEventCard data={{ title: 'Sync', meetingUrl: 'data:text/html,<h1>x</h1>' }} />);
    expect(screen.queryByRole('link')).not.toBeInTheDocument();

    rerender(<CalendarEventCard data={{ title: 'Sync', meetingUrl: 'https://meet.example.com/abc' }} />);
    expect(screen.getByRole('link')).toHaveAttribute('href', 'https://meet.example.com/abc');

    rerender(<CalendarEventCard data={{ title: 'Sync', meetingUrl: 'mailto:team@example.com' }} />);
    expect(screen.getByRole('link')).toHaveAttribute('href', 'mailto:team@example.com');
  });

  it('McpAppCard gates url on http/https and strips unsafe urls from anchor and Stage action', () => {
    const openStageSpy = vi.fn();
    useUiStore.setState({ openStageItem: openStageSpy });

    const { rerender } = render(
      <McpAppCard data={{ appName: 'Bad App', url: 'javascript:alert(1)' }} />,
    );
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(screen.queryByTestId('mcp-app-open-stage-btn')).not.toBeInTheDocument();

    rerender(<McpAppCard data={{ appName: 'Data App', url: 'data:text/html,hi' }} />);
    expect(screen.queryByRole('link')).not.toBeInTheDocument();

    rerender(<McpAppCard data={{ appName: 'Good App', url: 'https://mcp.example.com/app' }} />);
    const link = screen.getByRole('link');
    expect(link).toHaveAttribute('href', 'https://mcp.example.com/app');
    fireEvent.click(screen.getByTestId('mcp-app-open-stage-btn'));
    expect(openStageSpy).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'https://mcp.example.com/app' }),
    );
  });

  it('LibrarySubTab renders safe links as anchors, neutralizes unsafe links, and blocks unsafe link creation', async () => {
    vi.spyOn(api, 'listLibraryFiles').mockResolvedValue({ files: [], totalBytes: 0, canEdit: true });
    vi.spyOn(api, 'listUnifiedLibrary').mockResolvedValue({ ok: true, items: [] });
    vi.spyOn(api, 'listLibraryPages').mockResolvedValue({ ok: true, pages: [] });
    vi.spyOn(api, 'listLibraryLinks').mockResolvedValue({
      ok: true,
      links: [
        { id: 'lk-safe', agentId: 'b1', url: 'https://rokbot.ai', title: 'Safe Site', description: '', hostname: 'rokbot.ai', siteName: '', createdAtMs: 1 },
        { id: 'lk-xss', agentId: 'b1', url: 'javascript:alert(1)', title: 'Evil Link', description: '', hostname: '', siteName: '', createdAtMs: 2 },
      ],
    });
    const createLinkSpy = vi.spyOn(api, 'createLibraryLink').mockResolvedValue({ ok: true } as never);

    render(<LibrarySubTab agentId="b1" />);

    await waitFor(() => expect(screen.getByTestId('library-link-row-lk-safe')).toBeInTheDocument());
    const safeAnchor = screen.getByTestId('library-link-row-lk-safe').querySelector('a');
    expect(safeAnchor).toHaveAttribute('href', 'https://rokbot.ai/');

    const unsafeRow = screen.getByTestId('library-link-row-lk-xss');
    expect(unsafeRow.querySelector('a')).toBeNull();
    expect(unsafeRow).toHaveTextContent('Evil Link');

    fireEvent.click(screen.getByTestId('library-add-link-btn'));
    fireEvent.change(screen.getByTestId('library-link-url-input'), {
      target: { value: 'javascript:alert(2)' },
    });
    fireEvent.submit(screen.getByTestId('library-new-link-form'));
    expect(createLinkSpy).not.toHaveBeenCalled();
  });
});

describe('legacy-media-fallback LRU cache & Object URL revocation', () => {
  let origCreateObjectURL: typeof URL.createObjectURL;
  let origRevokeObjectURL: typeof URL.revokeObjectURL;
  let revokedUrls: string[];
  let seq: number;

  beforeEach(() => {
    clearLegacyMediaBlobCache();
    setLegacyBlobCacheLimitsForTesting({ maxEntries: 2, maxBytes: 12 });
    origCreateObjectURL = URL.createObjectURL;
    origRevokeObjectURL = URL.revokeObjectURL;
    revokedUrls = [];
    seq = 0;

    URL.createObjectURL = vi.fn(() => {
      seq += 1;
      return `blob:legacy/${seq}`;
    });
    URL.revokeObjectURL = vi.fn((url: string) => {
      revokedUrls.push(url);
    });
    useSessionStore.setState({ authenticated: true, hostId: 'h1', activeAccount: null });
  });

  afterEach(() => {
    clearLegacyMediaBlobCache();
    setLegacyBlobCacheLimitsForTesting();
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
    vi.restoreAllMocks();
  });

  it('evicts LRU entries by entry count and total bytes while revoking Object URLs, and clears on logout', async () => {
    const chunk5 = btoa('12345'); // 5 bytes
    const chunk6 = btoa('123456'); // 6 bytes
    vi.spyOn(api, 'readAttachmentChunk').mockImplementation(async (_agentId, path) => {
      const b64 = path.includes('six') ? chunk6 : chunk5;
      const len = path.includes('six') ? 6 : 5;
      return { bytesBase64: b64, totalSize: len, mime: 'video/mp4' } as never;
    });

    // Insert 2 entries (5 + 5 = 10 bytes <= 12)
    const u1 = await loadAttachmentBlobUrlViaChunks('a1', '/tmp/one.mp4');
    const u2 = await loadAttachmentBlobUrlViaChunks('a1', '/tmp/two.mp4');
    expect(u1).toBe('blob:legacy/1');
    expect(u2).toBe('blob:legacy/2');
    expect(getLegacyBlobCacheStatsForTesting()).toEqual({ entries: 2, totalBytes: 10 });

    // Touch u1 so u2 becomes LRU
    const u1Hit = await loadAttachmentBlobUrlViaChunks('a1', '/tmp/one.mp4');
    expect(u1Hit).toBe('blob:legacy/1');

    // Insert u3 (6 bytes) -> exceeds maxEntries (2) and maxBytes (12); u2 must be evicted & revoked
    const u3 = await loadAttachmentBlobUrlViaChunks('a1', '/tmp/six.mp4');
    expect(u3).toBe('blob:legacy/3');
    expect(revokedUrls).toContain('blob:legacy/2');
    expect(revokedUrls).not.toContain('blob:legacy/1');
    expect(getLegacyBlobCacheStatsForTesting()).toEqual({ entries: 2, totalBytes: 11 });

    // Trigger logout via session store -> wired cleanup revokes remaining cached URLs
    act(() => {
      useSessionStore.setState({ authenticated: false });
    });
    expect(revokedUrls).toContain('blob:legacy/1');
    expect(revokedUrls).toContain('blob:legacy/3');
    expect(getLegacyBlobCacheStatsForTesting()).toEqual({ entries: 0, totalBytes: 0 });
  });
});

describe('SearchDialog & TasksThreadsHubModal fetch stability', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useSessionStore.setState({ lang: 'en', authenticated: true });
    useUiStore.setState({ searchOpen: false, tasksHubOpen: false, taskProgressRevision: 0 });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('SearchDialog pools per-agent routine fetches (concurrency <= 4), shares promise across keystrokes, and aborts on close', async () => {
    const manyAgents = Array.from({ length: 9 }, (_, i) => makeAgent(`b-${i}`, `Bot ${i}`));
    useRosterStore.setState({ agents: manyAgents, selectedAgentId: 'b-0' });
    useUiStore.setState({ searchOpen: true });

    let inFlight = 0;
    let maxInFlight = 0;
    const resolvers: Array<() => void> = [];
    const autoSpy = vi.spyOn(api, 'getAgentAutomations').mockImplementation(
      () =>
        new Promise((resolve) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          resolvers.push(() => {
            inFlight -= 1;
            resolve([]);
          });
        }),
    );
    vi.spyOn(api, 'searchMessages').mockResolvedValue({ ok: true, bots: [], items: [], matches: [] });
    vi.spyOn(api, 'searchMedia').mockResolvedValue({ items: [] });

    render(<SearchDialog />);
    const input = screen.getByTestId('search-dialog-input');

    // Rapid typing across multiple keystrokes
    fireEvent.change(input, { target: { value: 'a' } });
    await act(async () => {
      vi.advanceTimersByTime(190);
    });
    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(autoSpy).toHaveBeenCalledTimes(4);

    // Type again while first routine batch is still in-flight -> must share promise, not start new wave
    fireEvent.change(input, { target: { value: 'ab' } });
    await act(async () => {
      vi.advanceTimersByTime(190);
    });
    expect(autoSpy).toHaveBeenCalledTimes(4);

    // Close dialog -> AbortController cancels remaining queued agents so they never start
    act(() => {
      useUiStore.setState({ searchOpen: false });
    });
    await act(async () => {
      while (resolvers.length > 0) {
        resolvers.shift()?.();
      }
      await Promise.resolve();
    });
    expect(autoSpy).toHaveBeenCalledTimes(4);
  });

  it('TasksThreadsHubModal avoids agents churn, avoids double-fetching listThreads, and ignores cancelled responses', async () => {
    const bot1 = makeAgent('bot-1', 'Alpha');
    const bot2 = makeAgent('bot-2', 'Beta');
    useRosterStore.setState({ agents: [bot1, bot2], selectedAgentId: 'bot-1' });
    useUiStore.setState({ tasksHubOpen: true });

    let resolveTasks!: (val: unknown) => void;
    const tasksSpy = vi.spyOn(api, 'getTasksOverview').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveTasks = resolve;
        }) as never,
    );
    const threadsSpy = vi.spyOn(api, 'listThreads').mockResolvedValue({
      ok: true,
      threads: [{ id: 'th-1', title: 'Thread 1', messageCount: 2, updatedAtMs: 1000 }],
    } as never);

    render(<TasksThreadsHubModal />);
    expect(tasksSpy).toHaveBeenCalledTimes(1);

    // Updating agents array reference in roster store must NOT re-trigger getTasksOverview
    act(() => {
      useRosterStore.setState({
        agents: [makeAgent('bot-1', 'Alpha', { isRunning: true }), makeAgent('bot-2', 'Beta')],
      });
    });
    expect(tasksSpy).toHaveBeenCalledTimes(1);

    // Resolve initial tasks fetch
    await act(async () => {
      resolveTasks({ ok: true, items: [{ id: 't-1', agentId: 'bot-1', title: 'Task 1', status: 'active' }] });
      await Promise.resolve();
    });
    expect(screen.getByTestId('hub-task-row-t-1')).toBeInTheDocument();

    // Switch to Threads tab -> derives initial effectiveThreadAgentId and fetches listThreads ONCE
    fireEvent.click(screen.getByTestId('hub-tab-threads'));
    await act(async () => {
      await Promise.resolve();
    });
    expect(threadsSpy).toHaveBeenCalledTimes(1);
    expect(threadsSpy).toHaveBeenCalledWith('bot-1');

    // Roster agents churn while on Threads tab must NOT re-trigger listThreads
    act(() => {
      useRosterStore.setState({
        agents: [makeAgent('bot-1', 'Alpha', { unreadCount: 1 }), makeAgent('bot-2', 'Beta')],
      });
    });
    expect(threadsSpy).toHaveBeenCalledTimes(1);

    // Close modal while a new tasks fetch is in-flight -> stale write is ignored
    let resolveStaleTasks!: (val: unknown) => void;
    tasksSpy.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStaleTasks = resolve;
        }) as never,
    );
    fireEvent.click(screen.getByTestId('hub-tab-tasks'));
    expect(tasksSpy).toHaveBeenCalledTimes(2);
    act(() => {
      useUiStore.setState({ tasksHubOpen: false });
    });
    await act(async () => {
      resolveStaleTasks({ ok: true, items: [{ id: 't-stale', agentId: 'bot-1', title: 'Stale' }] });
      await Promise.resolve();
    });
    expect(screen.queryByTestId('hub-task-row-t-stale')).not.toBeInTheDocument();
  });
});
