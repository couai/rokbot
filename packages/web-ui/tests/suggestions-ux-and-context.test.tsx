import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary, TolerantTranscriptEntry } from '@rokbot/protocol';
import { Composer } from '@/components/chat/Composer';
import { SuggestionsSettingsPanel } from '@/components/settings/SettingsPanelsB';
import { clearClientSuggestionsCache, prefetchAgentSuggestions } from '@/lib/suggestions-cache';
import { useChatStore } from '@/stores/chat-store';
import { useOutboxStore } from '@/stores/outbox-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

function makeAgent(id: string, name: string, extra?: Partial<AgentSummary>): AgentSummary {
  return {
    id,
    name,
    title: name,
    description: `${name} assistant`,
    isMain: false,
    isGroup: false,
    isRunning: false,
    isComposingMessage: false,
    unreadCount: 0,
    hasUnread: false,
    lastActivityAtMs: Date.now(),
    ...extra,
  } as AgentSummary;
}

describe('Smart Input Suggestions UX, context invalidation, gestures & preview', () => {
  beforeEach(() => {
    localStorage.clear();
    clearClientSuggestionsCache();
    useSessionStore.setState({
      hostId: 'host-ux-test',
      lang: 'zh',
      connectionState: 'open',
    });
    useChatStore.setState({
      entriesByAgent: {},
      optimisticByAgent: {},
      draftByAgent: {},
    });
    useOutboxStore.setState({ items: [], pendingKeys: new Set() });
    useUiStore.setState({
      composerSuggestionsVisible: false,
      suggestionsDisplayStyle: 'popover',
      voiceCallAgentId: null,
      pendingComposerQuote: null,
    });
    vi.restoreAllMocks();
  });

  it('refreshes on streaming settlement, message edit, quote change, and clears stale chips on Bot switch', async () => {
    const botA = makeAgent('bot-a', 'BotA');
    const botB = makeAgent('bot-b', 'BotB');
    useRosterStore.setState({ agents: [botA, botB] });
    useChatStore.setState({
      entriesByAgent: {
        'bot-a': [
          {
            id: 'm-1',
            kind: 'message',
            role: 'assistant',
            content: '正在生成',
            isStreaming: true,
            timestampMs: 1000,
          } as unknown as TolerantTranscriptEntry,
        ],
        'bot-b': [
          {
            id: 'b-1',
            kind: 'message',
            role: 'assistant',
            content: 'Bot B ready',
            timestampMs: 2000,
          } as unknown as TolerantTranscriptEntry,
        ],
      },
    });

    vi.spyOn(api, 'listPlugins').mockResolvedValue({ ok: true, machines: [] });
    const sugSpy = vi.spyOn(api, 'getSuggestions').mockImplementation(async (body) => {
      if (body.agentId === 'bot-b') {
        return {
          enabled: true,
          aiEnabled: true,
          quickPhrases: [],
          aiSuggestions: ['BotB exclusive chip'],
          frequentSuggestions: [],
          suggestions: [],
          items: [],
          source: 'model',
          cached: false,
          lang: 'zh',
          agentId: 'bot-b',
          requestId: 'rb',
          historyId: 'hb',
        };
      }
      if (body.quotes && body.quotes.length > 0) {
        return {
          enabled: true,
          aiEnabled: true,
          quickPhrases: [],
          aiSuggestions: ['解释一下这段引用'],
          frequentSuggestions: [],
          suggestions: [],
          items: [],
          source: 'model',
          cached: false,
          lang: 'zh',
          agentId: 'bot-a',
          requestId: 'rq',
          historyId: 'hq',
        };
      }
      return {
        enabled: true,
        aiEnabled: true,
        quickPhrases: [],
        aiSuggestions: ['BotA settled chip'],
        frequentSuggestions: [],
        suggestions: [],
        items: [],
        source: 'model',
        cached: false,
        lang: 'zh',
        agentId: 'bot-a',
        requestId: 'ra',
        historyId: 'ha',
      };
    });

    const { rerender } = render(<Composer agent={botA} />);
    const input = screen.getByTestId('composer-input');
    fireEvent.focus(input);

    // While last entry is streaming, does not fire settled suggestions fetch yet
    expect(sugSpy).not.toHaveBeenCalled();

    // Streaming settles in-place (same entry ID m-1, isStreaming -> false) -> immediately fetches
    act(() => {
      useChatStore.setState({
        entriesByAgent: {
          ...useChatStore.getState().entriesByAgent,
          'bot-a': [
            {
              id: 'm-1',
              kind: 'message',
              role: 'assistant',
              content: '已完成完整分析，请查看第 3 项结论。',
              isStreaming: false,
              timestampMs: 1000,
            } as unknown as TolerantTranscriptEntry,
          ],
        },
      });
    });

    await waitFor(() => expect(screen.getByTestId('suggestion-chip-0')).toHaveTextContent('BotA settled chip'));

    // Adding a quote passes quotes to API and updates chips
    act(() => {
      useChatStore.getState().setQuote('bot-a', { entryId: 'm-1', excerpt: '第 3 项结论' });
    });
    await waitFor(() => expect(screen.getByTestId('suggestion-chip-0')).toHaveTextContent('解释一下这段引用'));
    expect(sugSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        agentId: 'bot-a',
        quotes: [{ id: 'm-1', text: '第 3 项结论' }],
      }),
    );

    // Switching Bot immediately clears BotA chips and loads BotB chips
    rerender(<Composer agent={botB} />);
    expect(screen.queryByText('解释一下这段引用')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('suggestion-chip-0')).toHaveTextContent('BotB exclusive chip'));
  });

  it('renders a lightweight upward select listbox with full wrapped text, keyboard navigation, inline send/remove, refresh, and gestures', async () => {
    const bot = makeAgent('bot-ux', 'UXBot');
    useRosterStore.setState({ agents: [bot] });

    const longText = '这是一条非常长的智能输入建议，用来验证在向上弹出的轻量选择框里可以直接完整阅读而不会被截断丢失核心信息';
    const sugSpy = vi
      .spyOn(api, 'getSuggestions')
      .mockResolvedValueOnce({
        enabled: true,
        aiEnabled: true,
        quickPhrases: [{ id: 'qp1', text: '总结一下' }],
        aiSuggestions: [longText, '补充测试用例', '检查边界条件'],
        frequentSuggestions: [],
        suggestions: [],
        items: [],
        source: 'model',
        cached: false,
        lang: 'zh',
        agentId: 'bot-ux',
        requestId: 'r1',
        historyId: 'h1',
      })
      .mockResolvedValueOnce({
        enabled: true,
        aiEnabled: true,
        quickPhrases: [{ id: 'qp1', text: '总结一下' }],
        aiSuggestions: ['换一批后的新建议 A', '换一批后的新建议 B'],
        frequentSuggestions: [],
        suggestions: [],
        items: [],
        source: 'model',
        cached: false,
        lang: 'zh',
        agentId: 'bot-ux',
        requestId: 'r2',
        historyId: 'h2',
      });
    vi.spyOn(api, 'listPlugins').mockResolvedValue({ ok: true, machines: [] });
    vi.spyOn(api, 'sendSuggestionFeedback').mockResolvedValue(undefined);
    const sendSpy = vi.spyOn(api, 'sendPrompt').mockResolvedValue({ ok: true, runId: 'run-ux' } as never);

    render(<Composer agent={bot} />);
    const input = screen.getByTestId('composer-input') as HTMLTextAreaElement;
    fireEvent.focus(input);

    await waitFor(() => expect(screen.getByTestId('suggestion-chip-1')).toHaveTextContent(longText));

    // 1. Upward select listbox with full wrapped text (no truncate)
    const bar = screen.getByTestId('suggestions-bar');
    expect(bar).toHaveAttribute('role', 'listbox');
    const longOption = screen.getByTestId('suggestion-chip-1');
    expect(longOption).toHaveAttribute('role', 'option');
    expect(longOption.innerHTML).toContain('whitespace-normal');
    expect(longOption.innerHTML).not.toContain('truncate');

    // 2. Keyboard navigation: ArrowDown twice highlights AI option 1, Enter fills without sending
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(screen.getByTestId('suggestion-chip-0')).toHaveAttribute('data-suggestion-highlighted', 'true');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(screen.getByTestId('suggestion-chip-1')).toHaveAttribute('data-suggestion-highlighted', 'true');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(sendSpy).not.toHaveBeenCalled();
    expect(input.value).toBe(longText);
    expect(screen.getByTestId('suggestion-chip-1')).toHaveAttribute('data-suggestion-filled', 'true');

    // Undo restores empty draft
    fireEvent.click(screen.getByTestId('suggestions-undo-btn'));
    expect(input.value).toBe('');

    // Clicking AI option fills without sending; Undo restores empty draft
    fireEvent.click(screen.getByTestId('suggestion-chip-1'));
    expect(sendSpy).not.toHaveBeenCalled();
    expect(input.value).toBe(longText);
    fireEvent.click(screen.getByTestId('suggestions-undo-btn'));
    expect(input.value).toBe('');

    // Single-clicking quick phrase sends directly (and does not show redundant inline send icon)
    expect(screen.queryByTestId('suggestion-send-0')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('suggestion-chip-0'));
    await waitFor(() =>
      expect(sendSpy).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: 'bot-ux', prompt: '总结一下' }),
      ),
    );
    expect(input.value).toBe('');

    // Re-focus so suggestions reappear for inline AI direct-send / remove / swipe / refresh / dismiss checks
    fireEvent.focus(input);
    await waitFor(() => expect(screen.getByTestId('suggestions-bar')).toBeInTheDocument());

    // 3. Inline direct-send button on AI option sends that option immediately
    fireEvent.click(screen.getByTestId('suggestion-send-2'));
    await waitFor(() =>
      expect(sendSpy).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: 'bot-ux', prompt: '补充测试用例' }),
      ),
    );
    expect(input.value).toBe('');

    // Re-focus so suggestions reappear for remove / swipe / refresh / dismiss checks
    fireEvent.focus(input);
    await waitFor(() => expect(screen.getByTestId('suggestions-bar')).toBeInTheDocument());

    // Inline remove button removes single option
    const removeBtn = screen.getByTestId('suggestion-remove-1');
    fireEvent.click(removeBtn);
    expect(screen.queryByText(longText)).not.toBeInTheDocument();

    // Touch swipe-left on remaining option removes that single option
    const dispatchTouchPointer = (target: Element, type: string, clientX: number, clientY: number) => {
      const ev = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY, button: 0 });
      Object.defineProperty(ev, 'pointerType', { value: 'touch' });
      fireEvent(target, ev);
    };
    const lastOption = screen.getByTestId('suggestion-chip-1');
    expect(lastOption).toHaveTextContent('检查边界条件');
    dispatchTouchPointer(lastOption, 'pointerdown', 200, 120);
    dispatchTouchPointer(lastOption, 'pointermove', 150, 122);
    dispatchTouchPointer(lastOption, 'pointerup', 150, 122);
    expect(screen.queryByText('检查边界条件')).not.toBeInTheDocument();

    // 4. Refresh button calls API with refresh: true and excludeSuggestions
    // ('补充测试用例' was already sent & removed from suggestions by step 3)
    fireEvent.click(screen.getByTestId('suggestions-refresh-btn'));
    await waitFor(() => expect(screen.getByText('换一批后的新建议 A')).toBeInTheDocument());
    expect(sugSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        agentId: 'bot-ux',
        refresh: true,
        excludeSuggestions: [longText, '检查边界条件'],
      }),
    );

    // 5. Touch swipe-down on popup header dismisses the popup
    const header = screen.getByTestId('suggestions-header');
    dispatchTouchPointer(header, 'pointerdown', 120, 100);
    dispatchTouchPointer(header, 'pointermove', 120, 145);
    dispatchTouchPointer(header, 'pointerup', 120, 145);
    expect(screen.queryByTestId('suggestions-bar')).not.toBeInTheDocument();

    // 6. Re-focus and dismiss with Escape key
    fireEvent.focus(input);
    await waitFor(() => expect(screen.getByTestId('suggestions-bar')).toBeInTheDocument());
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByTestId('suggestions-bar')).not.toBeInTheDocument();
  });

  it('switches between upward popover and horizontal strip from Settings and updates Composer live', async () => {
    const bot = makeAgent('bot-style', 'StyleBot');
    useRosterStore.setState({ agents: [bot] });
    vi.spyOn(api, 'getSuggestionsSettings').mockResolvedValue({
      enabled: true,
      aiEnabled: true,
      completionEnabled: true,
      learningEnabled: true,
      localCompletionEnabled: true,
      displayStyle: 'popover',
      quickPhrases: [{ id: 'qp1', text: '总结一下' }],
      updatedAt: null,
    });
    const updateSpy = vi.spyOn(api, 'updateSuggestionsSettings').mockImplementation(async (patch) => ({
      enabled: true,
      aiEnabled: true,
      completionEnabled: true,
      learningEnabled: true,
      localCompletionEnabled: true,
      displayStyle: patch.displayStyle ?? 'popover',
      quickPhrases: [{ id: 'qp1', text: '总结一下' }],
      updatedAt: new Date().toISOString(),
    }));
    vi.spyOn(api, 'getSuggestions').mockResolvedValue({
      enabled: true,
      aiEnabled: true,
      quickPhrases: [{ id: 'qp1', text: '总结一下' }],
      aiSuggestions: ['查看错误日志', '补充单元测试'],
      frequentSuggestions: [],
      suggestions: [],
      items: [],
      source: 'model',
      cached: false,
      lang: 'zh',
      agentId: 'bot-style',
      requestId: 'rs',
      historyId: 'hs',
    });
    vi.spyOn(api, 'listPlugins').mockResolvedValue({ ok: true, machines: [] });
    vi.spyOn(api, 'sendSuggestionFeedback').mockResolvedValue(undefined);
    const sendSpy = vi.spyOn(api, 'sendPrompt').mockResolvedValue({ ok: true, runId: 'run-s' } as never);

    render(
      <>
        <SuggestionsSettingsPanel />
        <Composer agent={bot} />
      </>,
    );

    await waitFor(() => expect(screen.getByTestId('suggestions-display-style-control')).toBeInTheDocument());
    expect(screen.getByTestId('suggestions-style-popover')).toHaveAttribute('aria-pressed', 'true');

    // Focus Composer -> defaults to upward popover
    const input = screen.getByTestId('composer-input') as HTMLTextAreaElement;
    fireEvent.focus(input);
    await waitFor(() =>
      expect(screen.getByTestId('suggestions-bar')).toHaveAttribute('data-suggestions-style', 'popover'),
    );

    // Switch to horizontal strip in Settings -> persists and updates Composer live
    fireEvent.click(screen.getByTestId('suggestions-style-strip'));
    expect(updateSpy).toHaveBeenCalledWith({ displayStyle: 'strip' });
    await waitFor(() =>
      expect(screen.getByTestId('suggestions-bar')).toHaveAttribute('data-suggestions-style', 'strip'),
    );
    expect(useUiStore.getState().suggestionsDisplayStyle).toBe('strip');

    // In strip mode, click still fills draft without auto-sending and shows Undo
    fireEvent.click(screen.getByTestId('suggestion-chip-1'));
    expect(sendSpy).not.toHaveBeenCalled();
    expect(input.value).toBe('查看错误日志');
    expect(screen.getByTestId('suggestions-undo-btn')).toBeInTheDocument();

    // Switching back to popover immediately restores upward listbox
    act(() => {
      useUiStore.getState().setSuggestionsDisplayStyle('popover');
    });
    await waitFor(() => {
      const bar = screen.getByTestId('suggestions-bar');
      expect(bar).toHaveAttribute('data-suggestions-style', 'popover');
      expect(bar).toHaveAttribute('role', 'listbox');
    });
  });

  it('saves and resets custom AI suggestion & completion prompts in SuggestionsSettingsPanel', async () => {
    vi.spyOn(api, 'getSuggestionsSettings').mockResolvedValue({
      enabled: true,
      aiEnabled: true,
      completionEnabled: true,
      learningEnabled: true,
      localCompletionEnabled: true,
      displayStyle: 'popover',
      aiPrompt: '',
      completionPrompt: '',
      tenantAiPrompt: 'Host default focus',
      tenantCompletionPrompt: '',
      effectiveAiPrompt: 'Host default focus',
      effectiveCompletionPrompt: '',
      quickPhrases: [],
      updatedAt: null,
    });
    const updateSpy = vi.spyOn(api, 'updateSuggestionsSettings').mockImplementation(async (patch) => ({
      enabled: true,
      aiEnabled: true,
      completionEnabled: true,
      learningEnabled: true,
      localCompletionEnabled: true,
      displayStyle: 'popover',
      aiPrompt: patch.aiPrompt ?? '',
      completionPrompt: patch.completionPrompt ?? '',
      tenantAiPrompt: 'Host default focus',
      tenantCompletionPrompt: '',
      effectiveAiPrompt: patch.aiPrompt || 'Host default focus',
      effectiveCompletionPrompt: patch.completionPrompt || '',
      quickPhrases: [],
      updatedAt: new Date().toISOString(),
    }));

    const eventSpy = vi.fn();
    window.addEventListener('rokbot:suggestions-settings-changed', eventSpy);
    try {
      render(<SuggestionsSettingsPanel />);
      await waitFor(() => expect(screen.getByTestId('settings-suggestions-prompts-card')).toBeInTheDocument());
      const aiInput = screen.getByTestId('suggestions-ai-prompt-input') as HTMLTextAreaElement;
      const compInput = screen.getByTestId('suggestions-completion-prompt-input') as HTMLTextAreaElement;
      expect(aiInput.placeholder).toContain('Host default focus');

      fireEvent.change(aiInput, { target: { value: 'Be concise and technical' } });
      fireEvent.change(compInput, { target: { value: 'Short verb phrases' } });
      fireEvent.click(screen.getByTestId('suggestions-prompts-save-btn'));

      await waitFor(() =>
        expect(updateSpy).toHaveBeenCalledWith({
          aiPrompt: 'Be concise and technical',
          completionPrompt: 'Short verb phrases',
        }),
      );
      expect(eventSpy).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByTestId('suggestions-prompts-reset-btn'));
      await waitFor(() =>
        expect(updateSpy).toHaveBeenLastCalledWith({
          aiPrompt: '',
          completionPrompt: '',
        }),
      );
      expect(aiInput.value).toBe('');
      expect(compInput.value).toBe('');
    } finally {
      window.removeEventListener('rokbot:suggestions-settings-changed', eventSpy);
    }
  });

  it('restores cached suggestions immediately on revisiting a Bot without empty shimmer popup and deduplicates prefetch calls', async () => {
    const botA = makeAgent('bot-cache-a', 'CacheBotA');
    const botB = makeAgent('bot-cache-b', 'CacheBotB');
    useRosterStore.setState({ agents: [botA, botB] });
    vi.spyOn(api, 'listPlugins').mockResolvedValue({ ok: true, machines: [] });

    const sugSpy = vi.spyOn(api, 'getSuggestions').mockImplementation(async (body) => {
      if (body.prefetch) {
        return { accepted: true, cached: false } as never;
      }
      if (body.agentId === 'bot-cache-a') {
        return {
          enabled: true,
          aiEnabled: true,
          quickPhrases: [],
          aiSuggestions: ['BotA cached chip'],
          frequentSuggestions: [],
          suggestions: [],
          items: [],
          source: 'model',
          cached: false,
          lang: 'zh',
          agentId: 'bot-cache-a',
          requestId: 'rca',
          historyId: 'hca',
        };
      }
      // Keep BotB pending briefly to confirm no empty skeleton bar pops up
      await new Promise((r) => setTimeout(r, 250));
      return {
        enabled: true,
        aiEnabled: true,
        quickPhrases: [],
        aiSuggestions: ['BotB arrived chip'],
        frequentSuggestions: [],
        suggestions: [],
        items: [],
        source: 'model',
        cached: false,
        lang: 'zh',
        agentId: 'bot-cache-b',
        requestId: 'rcb',
        historyId: 'hcb',
      };
    });

    const { rerender } = render(<Composer agent={botA} />);
    const input = screen.getByTestId('composer-input');
    fireEvent.focus(input);
    await waitFor(() => expect(screen.getByTestId('suggestion-chip-0')).toHaveTextContent('BotA cached chip'));

    // Switch to BotB while pending: BotA chip clears immediately and NO empty shimmer popup opens
    rerender(<Composer agent={botB} />);
    expect(screen.queryByText('BotA cached chip')).not.toBeInTheDocument();
    expect(screen.queryByTestId('suggestions-bar')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('suggestion-chip-0')).toHaveTextContent('BotB arrived chip'));

    // Switch back to BotA: restores instantaneously from client cache with ZERO extra getSuggestions call
    const callsBeforeReturn = sugSpy.mock.calls.length;
    rerender(<Composer agent={botA} />);
    expect(screen.getByTestId('suggestion-chip-0')).toHaveTextContent('BotA cached chip');
    expect(sugSpy.mock.calls.length).toBe(callsBeforeReturn);

    // Prefetch dedupes repeated calls for same (agentId, activitySig, lang)
    const callsBeforePrefetch = sugSpy.mock.calls.length;
    prefetchAgentSuggestions({ agentId: 'bot-cache-b', activitySig: '100', lang: 'zh', isBusy: false });
    prefetchAgentSuggestions({ agentId: 'bot-cache-b', activitySig: '100', lang: 'zh', isBusy: false });
    prefetchAgentSuggestions({ agentId: 'bot-cache-b', activitySig: '100', lang: 'zh', isBusy: true });
    expect(sugSpy.mock.calls.length).toBe(callsBeforePrefetch + 1);
    expect(sugSpy).toHaveBeenLastCalledWith({ agentId: 'bot-cache-b', locale: 'zh', prefetch: true });
  });
});
