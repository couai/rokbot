import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { extractEntryAttachments, resolveLegacyAttachmentFallbackText } from '@/lib/entry-attachments';
import { formatTokenShort } from '@/lib/usage-palette';
import { TranscriptEntryCard } from '@/components/chat/TranscriptEntryCard';
import { WorkspacePage } from '@/components/workspace/WorkspacePage';
import { api, resetTransportForTesting } from '@/transport';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';

describe('R47 desktop chat parity, images, sidebar drag-collapse, and token abbreviation', () => {
  beforeEach(() => {
    cleanup();
    vi.restoreAllMocks();
    localStorage.clear();

    useSessionStore.setState({
      authenticated: true,
      lang: 'zh',
      activeAccount: {
        id: 'acc-1',
        gatewayUrl: 'http://127.0.0.1:18990',
        deviceId: 'dev-1',
        label: 'Host',
        pairedAt: 1,
        user: { id: 'u1', username: 'admin', displayName: 'IKUN', role: 'admin' },
      },
      hostSettings: {
        mainAgentId: 'bot-1',
        botColorInChatEnabled: false,
        pinnedAgentIds: [],
        sidebarSections: [],
        notifications: { isEnabled: true },
      },
      trays: [],
      boxDiskPressure: null,
    });

    useRosterStore.setState({
      agents: [
        {
          id: 'bot-1',
          name: '琉璃剧场',
          title: '',
          description: '',
          avatarColor: '#EA580C',
          isGroup: false,
          isRunning: false,
          isComposingMessage: false,
          isHiddenFromSidebar: false,
          hasUnread: false,
          unreadCount: 0,
        } as never,
      ],
      selectedAgentId: 'bot-1',
    });

    useUiStore.setState({
      route: 'workspace',
      sidebarCollapsed: false,
      sidebarWidth: 280,
      rightPanelOpen: false,
      rightPanelTab: 'detail',
      botColorInChatEnabled: false,
    });

    resetTransportForTesting({
      mode: 'browser',
      lastEventId: undefined,
      routeType: 'direct',
      init: vi.fn(async () => null),
      listAccounts: vi.fn(async () => []),
      getActiveAccount: vi.fn(async () => null),
      pair: vi.fn(),
      switchAccount: vi.fn(),
      removeAccount: vi.fn(),
      setAdminPassword: vi.fn(),
      request: vi.fn(async () => ({ status: 200, headers: {}, data: {} as never })),
      rpc: vi.fn(async () => ({} as never)),
      subscribeEvents: vi.fn(() => () => undefined),
      assetUrl: (p) => p,
      saveFile: vi.fn(async () => null),
    });
  });

  const originalInnerWidth = window.innerWidth;

  afterEach(() => {
    cleanup();
    Object.defineProperty(window, 'innerWidth', {
      writable: true,
      configurable: true,
      value: originalInnerWidth,
    });
  });

  it('extractEntryAttachments handles legacy Host direct send-message images, singular image, selectedImages, and plain web url skip', () => {
    const legacyDirect = extractEntryAttachments({
      kind: 'send-message',
      id: 'm1',
      message: {
        type: 'image',
        path: '/tmp/login-qr.png',
        mimeType: 'image/png',
        fileName: 'login-qr.png',
      },
    });
    expect(legacyDirect).toHaveLength(1);
    expect(legacyDirect[0]).toMatchObject({
      kind: 'image',
      path: '/tmp/login-qr.png',
      name: 'login-qr.png',
      mimeType: 'image/png',
    });

    const singularImage = extractEntryAttachments({
      kind: 'send-message',
      id: 'm2',
      message: {
        type: 'text',
        image: { url: 'data:image/png;base64,AAAA', name: 'qr.png' },
      },
    });
    expect(singularImage).toHaveLength(1);
    expect(singularImage[0]).toMatchObject({
      kind: 'image',
      url: 'data:image/png;base64,AAAA',
      name: 'qr.png',
    });

    const selectedImages = extractEntryAttachments({
      kind: 'message',
      id: 'm3',
      selectedImages: ['/tmp/shot.jpg'],
    });
    expect(selectedImages).toHaveLength(1);
    expect(selectedImages[0]).toMatchObject({
      kind: 'image',
      path: '/tmp/shot.jpg',
    });

    const plainWebAttachmentEntry = {
      kind: 'send-message',
      id: 'm4',
      message: {
        type: 'attachment',
        url: 'https://example.com/article',
      },
    };
    const webExtracted = extractEntryAttachments(plainWebAttachmentEntry);
    expect(webExtracted).toHaveLength(0);
    expect(resolveLegacyAttachmentFallbackText(plainWebAttachmentEntry, webExtracted)).toBe(
      'https://example.com/article',
    );
  });

  it('formatTokenShort abbreviates context window and usage token numbers cleanly', () => {
    expect(formatTokenShort(0)).toBe('0');
    expect(formatTokenShort(850)).toBe('850');
    expect(formatTokenShort(9100)).toBe('9.1K');
    expect(formatTokenShort(7200)).toBe('7.2K');
    expect(formatTokenShort(196000)).toBe('196K');
    expect(formatTokenShort(500548)).toBe('501K');
    expect(formatTokenShort(1048576)).toBe('1M');
    expect(formatTokenShort(366000000)).toBe('366M');
  });

  it('renders neutral assistant bubble (no rok-bot-tint) with inline code pill and loads legacy send-message QR image with object-contain', async () => {
    const readImgSpy = vi
      .spyOn(api, 'readAttachmentImage')
      .mockResolvedValue({ dataUrl: 'data:image/png;base64,iVBORw0KGgo=' });

    const entry = {
      kind: 'send-message',
      id: 'qr-msg-1',
      timestampMs: Date.now(),
      message: {
        type: 'image',
        content: '扫这个新码，选商户号 `1105350459`。',
        path: '/tmp/wechat-qr.png',
        mimeType: 'image/png',
        fileName: 'wechat-qr.png',
      },
    };

    const { container } = render(
      <TranscriptEntryCard
        agentId="bot-1"
        item={{ kind: 'entry', entry: entry as never }}
        allEntries={[entry as never]}
        allImages={[]}
        showAuthorHeader={false}
        onOpenToolDrawer={() => undefined}
      />,
    );

    expect(container.querySelector('.rok-bot-tint')).toBeNull();
    expect(container.querySelector('[data-bot-color]')).toBeNull();

    const inlineCode = container.querySelector('.rok-prose code');
    expect(inlineCode).not.toBeNull();
    expect(inlineCode?.textContent).toBe('1105350459');

    await waitFor(() => {
      expect(readImgSpy).toHaveBeenCalledWith('/tmp/wechat-qr.png', 'bot-1');
      const img = container.querySelector('img[alt="wechat-qr.png"]');
      expect(img).not.toBeNull();
      expect(img?.getAttribute('src')).toBe('data:image/png;base64,iVBORw0KGgo=');
      expect(img?.className).toContain('object-contain');
    });
  });

  it('auto-collapses sidebar when dragged narrow and re-expands when dragged right', () => {
    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 1280 });
    vi.spyOn(api, 'listAgents').mockResolvedValue(useRosterStore.getState().agents);
    vi.spyOn(api, 'getHostSettings').mockResolvedValue(useSessionStore.getState().hostSettings);

    render(<WorkspacePage />);
    expect(screen.queryByTestId('sidebar-rail-toggle-btn')).not.toBeInTheDocument();

    const handle = screen.getByTestId('sidebar-resize-handle');
    fireEvent.mouseDown(handle, { clientX: 280 });
    // Drag narrow below 175px -> auto-collapse
    fireEvent.mouseMove(window, { clientX: 120 });
    expect(screen.getByTestId('sidebar-collapsed-rail')).toBeInTheDocument();

    // Drag back right past 175px -> auto-expand
    fireEvent.mouseMove(window, { clientX: 290 });
    fireEvent.mouseUp(window);
    expect(screen.getByTestId('sidebar')).toBeInTheDocument();
    expect(screen.getByTestId('workspace-chat-column').className).toContain('min-w-[424px]');
  });

  it('keeps sidebar resize handle usable at 900px (< 1024px) for resize, drag-collapse, and double-click toggle (#475)', () => {
    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 900 });
    vi.spyOn(api, 'listAgents').mockResolvedValue(useRosterStore.getState().agents);
    vi.spyOn(api, 'getHostSettings').mockResolvedValue(useSessionStore.getState().hostSettings);

    render(<WorkspacePage />);
    const pane = screen.getByTestId('sidebar-pane');
    const handle = screen.getByTestId('sidebar-resize-handle');
    expect(pane.style.width).toBe('280px');

    fireEvent.mouseDown(handle, { clientX: 280 });
    fireEvent.mouseMove(window, { clientX: 330 });
    fireEvent.mouseUp(window);
    expect(useUiStore.getState().sidebarWidth).toBe(330);
    expect(pane.style.width).toBe('330px');

    fireEvent.mouseDown(handle, { clientX: 330 });
    fireEvent.mouseMove(window, { clientX: 120 });
    fireEvent.mouseUp(window);
    expect(screen.getByTestId('sidebar-collapsed-rail')).toBeInTheDocument();

    fireEvent.doubleClick(handle);
    expect(screen.getByTestId('sidebar')).toBeInTheDocument();
  });

  it('clamps rendered and dragged sidebar width at 700px without overwriting stored width on render (#475)', () => {
    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 700 });
    useUiStore.setState({ sidebarWidth: 340, sidebarCollapsed: false });
    vi.spyOn(api, 'listAgents').mockResolvedValue(useRosterStore.getState().agents);
    vi.spyOn(api, 'getHostSettings').mockResolvedValue(useSessionStore.getState().hostSettings);

    render(<WorkspacePage />);
    const pane = screen.getByTestId('sidebar-pane');
    const handle = screen.getByTestId('sidebar-resize-handle');
    // 700 - 424 = 276px max allowed rendered width; stored width stays 340 until user drags.
    expect(pane.style.width).toBe('276px');
    expect(useUiStore.getState().sidebarWidth).toBe(340);

    fireEvent.mouseDown(handle, { clientX: 276 });
    fireEvent.mouseMove(window, { clientX: 400 });
    fireEvent.mouseUp(window);
    expect(useUiStore.getState().sidebarWidth).toBe(276);
    expect(pane.style.width).toBe('276px');
  });

  it('clamps sidebar width to 220px floor at 620px while keeping resize handle visible (#475)', () => {
    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 620 });
    useUiStore.setState({ sidebarWidth: 280, sidebarCollapsed: false });
    vi.spyOn(api, 'listAgents').mockResolvedValue(useRosterStore.getState().agents);
    vi.spyOn(api, 'getHostSettings').mockResolvedValue(useSessionStore.getState().hostSettings);

    render(<WorkspacePage />);
    const pane = screen.getByTestId('sidebar-pane');
    expect(screen.getByTestId('sidebar-resize-handle')).toBeInTheDocument();
    expect(pane.style.width).toBe('220px');
    expect(useUiStore.getState().sidebarWidth).toBe(280);
    expect(screen.getByTestId('workspace-chat-column').className).toContain('min-w-0');
    expect(screen.getByTestId('workspace-chat-column').className).not.toContain('min-w-[424px]');
  });
});
