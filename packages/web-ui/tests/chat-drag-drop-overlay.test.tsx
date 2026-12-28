import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ChatPane } from '@/components/chat/ChatPane';
import { Composer } from '@/components/chat/Composer';
import { clearPluginRuntimeCacheForTesting } from '@/components/plugins/PluginSlotRenderer';
import { useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useUiStore } from '@/stores/ui-store';
import { api, DESKTOP_BRIDGE_VERSION } from '@/transport';

const originalDesktop = typeof window !== 'undefined' ? window.rokbotDesktop : undefined;
const originalOpenChat = useChatStore.getState().openChat;

function makeFileDataTransfer(files: File[]) {
  return {
    types: ['Files'],
    files,
    items: files.map((f) => ({
      kind: 'file',
      type: f.type,
      getAsFile: () => f,
    })),
    dropEffect: 'none',
    getData: () => '',
    setData: () => {},
  };
}

function makeBot(id = 'bot-1', name = 'Alpha') {
  return { id, name, isGroup: false } as never;
}

describe('ChatPane & Composer drag-and-drop overlay regression', () => {
  beforeEach(() => {
    window.rokbotDesktop = {
      version: DESKTOP_BRIDGE_VERSION,
      platform: 'win32',
      bootSnapshot: {
        platform: 'win32',
        windowState: { isFullscreen: false },
      },
      files: {
        getPathForFile: () => '',
      },
    } as never;

    useRosterStore.setState({
      selectedAgentId: 'bot-1',
      agents: [makeBot('bot-1', 'Alpha')],
    });
    useChatStore.setState({
      entriesByAgent: { 'bot-1': [] },
      draftByAgent: {},
      multiSelectMode: false,
      openChat: vi.fn().mockResolvedValue(undefined),
    });
    useUiStore.setState({
      workspaceMode: 'chat',
      voiceCallAgentId: null,
      voiceCallPhase: 'idle',
      rightPanelOpen: false,
      mobileView: 'chat',
    });

    vi.spyOn(api, 'getSuggestions').mockResolvedValue({
      enabled: false,
      aiEnabled: false,
      quickPhrases: [],
      aiSuggestions: [],
      frequentSuggestions: [],
      suggestions: [],
      items: [],
      source: 'disabled',
      cached: false,
      lang: 'zh',
      agentId: 'bot-1',
      requestId: 'r1',
      historyId: 'h1',
    });
    vi.spyOn(api, 'listPlugins').mockResolvedValue({ ok: true, machines: [] });
    vi.spyOn(api, 'getPluginRuntime').mockResolvedValue({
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
    });
  });

  afterEach(() => {
    cleanup();
    clearPluginRuntimeCacheForTesting();
    vi.restoreAllMocks();
    window.rokbotDesktop = originalDesktop;
    useRosterStore.setState({ agents: [], selectedAgentId: null });
    useChatStore.setState({ entriesByAgent: {}, draftByAgent: {}, openChat: originalOpenChat });
  });

  it('clears chat-drop-overlay and uploads exactly once when dropping onto composer-container or composer-input', async () => {
    const uploadChunkSpy = vi
      .spyOn(api, 'uploadAttachmentChunk')
      .mockResolvedValue({ committedPath: '/tmp/hello.txt', offset: 5, complete: true } as never);

    render(<ChatPane />);
    const pane = screen.getByTestId('chat-pane');
    const composer = screen.getByTestId('composer-container');
    const input = screen.getByTestId('composer-input');

    // Case A: drop onto composer-container
    const fileA = new File(['hello'], 'hello.txt', { type: 'text/plain' });
    const dtA = makeFileDataTransfer([fileA]);
    fireEvent.dragEnter(pane, { dataTransfer: dtA });
    expect(screen.getByTestId('chat-drop-overlay')).toBeTruthy();

    fireEvent.dragOver(composer, { dataTransfer: dtA });
    fireEvent.drop(composer, { dataTransfer: dtA });

    expect(screen.queryByTestId('chat-drop-overlay')).toBeNull();
    await waitFor(() => {
      expect(uploadChunkSpy).toHaveBeenCalledTimes(1);
    });
    expect(uploadChunkSpy.mock.calls[0]?.[0]?.filename).toBe('hello.txt');

    // Case B: drop directly onto composer-input textarea
    uploadChunkSpy.mockClear();
    const fileB = new File(['world!'], 'world.txt', { type: 'text/plain' });
    const dtB = makeFileDataTransfer([fileB]);
    fireEvent.dragEnter(pane, { dataTransfer: dtB });
    expect(screen.getByTestId('chat-drop-overlay')).toBeTruthy();

    fireEvent.dragOver(input, { dataTransfer: dtB });
    fireEvent.drop(input, { dataTransfer: dtB });

    expect(screen.queryByTestId('chat-drop-overlay')).toBeNull();
    await waitFor(() => {
      expect(uploadChunkSpy).toHaveBeenCalledTimes(1);
    });
    expect(uploadChunkSpy.mock.calls[0]?.[0]?.filename).toBe('world.txt');
  });

  it('clears chat-drop-overlay and uploads exactly once when dropping onto the upper ChatPane area', async () => {
    const uploadChunkSpy = vi
      .spyOn(api, 'uploadAttachmentChunk')
      .mockResolvedValue({ committedPath: '/tmp/top.txt', offset: 3, complete: true } as never);

    render(<ChatPane />);
    const pane = screen.getByTestId('chat-pane');
    const file = new File(['top'], 'top.txt', { type: 'text/plain' });
    const dt = makeFileDataTransfer([file]);

    fireEvent.dragEnter(pane, { dataTransfer: dt });
    expect(screen.getByTestId('chat-drop-overlay')).toBeTruthy();

    fireEvent.dragOver(pane, { dataTransfer: dt });
    fireEvent.drop(pane, { dataTransfer: dt });

    expect(screen.queryByTestId('chat-drop-overlay')).toBeNull();
    await waitFor(() => {
      expect(uploadChunkSpy).toHaveBeenCalledTimes(1);
    });
    expect(uploadChunkSpy.mock.calls[0]?.[0]?.filename).toBe('top.txt');
  });

  it('lets external file drops on a staged attachment tile clear the overlay and upload once', async () => {
    const uploadChunkSpy = vi
      .spyOn(api, 'uploadAttachmentChunk')
      .mockResolvedValue({ committedPath: '/tmp/new.txt', offset: 3, complete: true } as never);

    useChatStore.getState().addDraftAttachment('bot-1', {
      id: 'att-existing',
      name: 'existing.txt',
      size: 10,
      mimeType: 'text/plain',
      uploadProgress: 100,
      status: 'ready',
      committedPath: '/tmp/existing.txt',
    });

    render(<ChatPane />);
    const pane = screen.getByTestId('chat-pane');
    const tile = screen.getByTestId('composer-attachment-att-existing');
    const file = new File(['new'], 'new.txt', { type: 'text/plain' });
    const dt = makeFileDataTransfer([file]);

    fireEvent.dragEnter(pane, { dataTransfer: dt });
    expect(screen.getByTestId('chat-drop-overlay')).toBeTruthy();

    fireEvent.dragOver(tile, { dataTransfer: dt });
    fireEvent.drop(tile, { dataTransfer: dt });

    expect(screen.queryByTestId('chat-drop-overlay')).toBeNull();
    await waitFor(() => {
      expect(uploadChunkSpy).toHaveBeenCalledTimes(1);
    });
    expect(uploadChunkSpy.mock.calls[0]?.[0]?.filename).toBe('new.txt');
  });

  it('resets stuck overlay on outside dragleave, Escape, dragend, blur, or window drop even after multiple dragenter events', () => {
    render(<ChatPane />);
    const pane = screen.getByTestId('chat-pane');
    const dt = makeFileDataTransfer([]);

    const outside = document.createElement('div');
    document.body.appendChild(outside);
    try {
      // Outside relatedTarget (use MouseEvent because jsdom lacks DragEvent)
      fireEvent.dragEnter(pane, { dataTransfer: dt });
      fireEvent.dragEnter(pane, { dataTransfer: dt });
      expect(screen.getByTestId('chat-drop-overlay')).toBeTruthy();
      fireEvent(pane, new MouseEvent('dragleave', { bubbles: true, relatedTarget: outside }));
      expect(screen.queryByTestId('chat-drop-overlay')).toBeNull();

      // Escape
      fireEvent.dragEnter(pane, { dataTransfer: dt });
      fireEvent.dragEnter(pane, { dataTransfer: dt });
      expect(screen.getByTestId('chat-drop-overlay')).toBeTruthy();
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(screen.queryByTestId('chat-drop-overlay')).toBeNull();

      // Window dragend
      fireEvent.dragEnter(pane, { dataTransfer: dt });
      fireEvent.dragEnter(pane, { dataTransfer: dt });
      expect(screen.getByTestId('chat-drop-overlay')).toBeTruthy();
      act(() => {
        window.dispatchEvent(new Event('dragend'));
      });
      expect(screen.queryByTestId('chat-drop-overlay')).toBeNull();

      // Window blur
      fireEvent.dragEnter(pane, { dataTransfer: dt });
      expect(screen.getByTestId('chat-drop-overlay')).toBeTruthy();
      act(() => {
        window.dispatchEvent(new Event('blur'));
      });
      expect(screen.queryByTestId('chat-drop-overlay')).toBeNull();

      // Window drop outside pane
      fireEvent.dragEnter(pane, { dataTransfer: dt });
      expect(screen.getByTestId('chat-drop-overlay')).toBeTruthy();
      act(() => {
        outside.dispatchEvent(new Event('drop', { bubbles: true }));
      });
      expect(screen.queryByTestId('chat-drop-overlay')).toBeNull();
    } finally {
      outside.remove();
    }
  });

  it('supports dropped files and clears drag-over highlight in standalone Composer', async () => {
    const uploadChunkSpy = vi
      .spyOn(api, 'uploadAttachmentChunk')
      .mockResolvedValue({ committedPath: '/tmp/solo.txt', offset: 4, complete: true } as never);

    render(<Composer agent={makeBot('bot-1', 'Alpha')} />);
    const composer = screen.getByTestId('composer-container');
    const file = new File(['solo'], 'solo.txt', { type: 'text/plain' });
    const dt = makeFileDataTransfer([file]);

    fireEvent.dragOver(composer, { dataTransfer: dt });
    expect(composer.className).toContain('bg-[var(--rok-blue-accent)]/8');

    fireEvent.drop(composer, { dataTransfer: dt });
    expect(composer.className).not.toContain('bg-[var(--rok-blue-accent)]/8');

    await waitFor(() => {
      expect(uploadChunkSpy).toHaveBeenCalledTimes(1);
    });
    expect(uploadChunkSpy.mock.calls[0]?.[0]?.filename).toBe('solo.txt');
  });
});
