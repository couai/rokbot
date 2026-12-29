import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary, SendPromptResponse } from '@rokbot/protocol';
import { VirtuosoMockContext } from 'react-virtuoso';
import { TranscriptList } from '@/components/chat/TranscriptList';
import { Composer } from '@/components/chat/Composer';
import { HostLocalCache } from '@/storage/local-cache';
import { resetChatRuntime, useChatStore } from '@/stores/chat-store';
import { useOutboxStore } from '@/stores/outbox-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { api, TransportError } from '@/transport';

const bot = { id: 'alpha', name: 'Alpha', isRunning: false, isGroup: false } as AgentSummary;
const cache = new HostLocalCache('ack-tests');
const sent = vi.fn();

function deferredAdmission() {
  let resolve!: (response: SendPromptResponse) => void;
  const result = new Promise<SendPromptResponse>((r) => { resolve = r; });
  return { result, resolve };
}

describe('Composer admission and retry', () => {
  beforeEach(() => {
    localStorage.clear();
    sent.mockClear();
    window.addEventListener('rokbot:user-sent', sent);
    useSessionStore.setState({ cache, lang: 'en', hostId: cache.hostId });
    useRosterStore.setState({ agents: [bot], selectedAgentId: bot.id, draftPreviews: {} });
    useChatStore.setState({ draftByAgent: {}, entriesByAgent: {}, optimisticByAgent: {}, userSentSeqByAgent: {} });
    useOutboxStore.setState({ items: [], processing: false, pendingKeys: new Set() });
    vi.spyOn(api, 'clearAgentDraft').mockResolvedValue(undefined);
    vi.spyOn(api, 'saveAgentDraft').mockResolvedValue(undefined);
    vi.spyOn(api, 'promptAcceptanceStatus').mockResolvedValue({ accepted: false });
  });

  afterEach(() => {
    cleanup();
    window.removeEventListener('rokbot:user-sent', sent);
    resetChatRuntime();
    for (const item of useOutboxStore.getState().items) useOutboxStore.getState().discardItem(item.id);
    vi.restoreAllMocks();
  });

  it('shows pending, retains the draft and defers callbacks, steering acknowledgement and sent events until admission', async () => {
    const ack = deferredAdmission();
    const onSent = vi.fn();
    const post = vi.spyOn(api, 'sendPrompt').mockReturnValue(ack.result);
    vi.spyOn(api, 'getSuggestions').mockResolvedValue({ enabled: false } as never);
    vi.spyOn(api, 'listPlugins').mockResolvedValue({ ok: true, machines: [] });
    render(<Composer agent={{ ...bot, isRunning: true }} onSent={onSent} />);
    const input = screen.getByTestId('composer-input');
    fireEvent.change(input, { target: { value: 'Check this' } });
    fireEvent.click(screen.getByTestId('composer-send-btn'));
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(post).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Sending' })).toBeDisabled();
    expect(input).toHaveValue('Check this');
    expect(cache.readDraft(bot.id)).toMatchObject({ text: 'Check this', clientNonce: post.mock.calls[0]![0].clientNonce });
    expect(screen.queryByTestId('composer-steer-ack')).toBeNull();
    expect(api.clearAgentDraft).not.toHaveBeenCalled();
    expect(onSent).not.toHaveBeenCalled();
    expect(sent).not.toHaveBeenCalled();
    expect(useChatStore.getState().userSentSeqByAgent[bot.id]).toBeUndefined();
    expect(useRosterStore.getState().agents[0]?.isRunning).toBe(false);

    await act(async () => ack.resolve({ accepted: true }));
    expect(input).toHaveValue('');
    expect(cache.readDraft(bot.id)).toBeNull();
    expect(api.clearAgentDraft).toHaveBeenCalledOnce();
    expect(screen.getByTestId('composer-steer-ack')).toBeInTheDocument();
    expect(onSent).toHaveBeenCalledOnce();
    expect(sent).toHaveBeenCalledOnce();
    expect(useChatStore.getState().userSentSeqByAgent[bot.id]).toBe(1);
  });

  it('shows a pending bubble before admission and never offers to cancel an unconfirmed queued message', async () => {
    const ack = deferredAdmission();
    const post = vi.spyOn(api, 'sendPrompt').mockReturnValue(ack.result);
    useRosterStore.setState({ agents: [{ ...bot, isRunning: true }] });
    const chat = useChatStore.getState();
    chat.setDraftText(bot.id, 'next');
    const pending = chat.sendMessage(bot.id);
    const nonce = post.mock.calls[0]![0].clientNonce;
    render(
      <VirtuosoMockContext.Provider value={{ viewportHeight: 800, itemHeight: 80 }}>
        <TranscriptList agentId={bot.id} isGroup={false} onOpenToolDrawer={vi.fn()} />
      </VirtuosoMockContext.Provider>,
    );
    expect(await screen.findByText('Sending…')).toBeInTheDocument();
    expect(screen.queryByTestId('chat-queued-divider')).toBeNull();
    expect(screen.queryByTestId(`cancel-queued-${nonce}`)).toBeNull();
    await act(async () => { ack.resolve({ accepted: true }); await pending; });
    expect(await screen.findByTestId('chat-queued-divider')).toBeInTheDocument();
    expect(screen.queryByText('Sending…')).toBeNull();
  });

  it('replaces the failure controls with a pending retry, sharing one request across outbox and Composer', async () => {
    const ack = deferredAdmission();
    const post = vi.spyOn(api, 'sendPrompt')
      .mockRejectedValueOnce(new TransportError('Conflict', 409)).mockReturnValue(ack.result);
    const chat = useChatStore.getState();
    chat.setDraftText(bot.id, 'retry me');
    await chat.sendMessage(bot.id);
    const nonce = post.mock.calls[0]![0].clientNonce;
    render(
      <VirtuosoMockContext.Provider value={{ viewportHeight: 800, itemHeight: 80 }}>
        <TranscriptList agentId={bot.id} isGroup={false} onOpenToolDrawer={vi.fn()} />
      </VirtuosoMockContext.Provider>,
    );
    fireEvent.click(await screen.findByTestId(`outbox-retry-${nonce}`));
    expect(await screen.findByText('Retrying…')).toBeInTheDocument();
    expect(screen.queryByText('Conflict')).toBeNull();
    expect(screen.queryByTestId(`outbox-retry-${nonce}`)).toBeNull();
    expect(await chat.sendMessage(bot.id)).toBe(false);
    expect(post).toHaveBeenCalledTimes(2);
    await act(async () => ack.resolve({ accepted: true }));
    expect(screen.queryByText('Retrying…')).toBeNull();
    expect(sent).toHaveBeenCalledOnce();
  });

  it('never treats status for a conflicting nonce as admission, including on retry', async () => {
    const onSent = vi.fn();
    const conflict = new TransportError('Payload conflict', 409);
    vi.mocked(api.promptAcceptanceStatus).mockResolvedValue({ accepted: true });
    vi.spyOn(api, 'getSuggestions').mockResolvedValue({ enabled: false } as never);
    vi.spyOn(api, 'listPlugins').mockResolvedValue({ ok: true, machines: [] });
    const post = vi.spyOn(api, 'sendPrompt').mockRejectedValueOnce(conflict).mockResolvedValue({ accepted: true });
    render(<Composer agent={{ ...bot, isRunning: true }} onSent={onSent} />);
    const input = screen.getByTestId('composer-input');
    fireEvent.change(input, { target: { value: 'Retain me' } });
    fireEvent.click(screen.getByTestId('composer-send-btn'));
    const retry = await screen.findByRole('button', { name: 'Retry send' });
    expect(input).toHaveValue('Retain me');
    expect(onSent).not.toHaveBeenCalled();
    expect(screen.queryByTestId('composer-steer-ack')).toBeNull();
    expect(useOutboxStore.getState().items[0]).toMatchObject({ nonceConflict: true, nextAttemptAt: 0 });
    fireEvent.click(retry);
    await waitFor(() => expect(onSent).toHaveBeenCalledOnce());
    expect(api.promptAcceptanceStatus).not.toHaveBeenCalled();
    expect(post.mock.calls[1]![0]).toEqual(post.mock.calls[0]![0]);
    expect(input).toHaveValue('');
    expect(useOutboxStore.getState().items).toHaveLength(0);
  });

  it.each([new TransportError('Unavailable', 503), new TypeError('Network unavailable')])(
    'persists quoted text, ordered attachments and nonce across failed attempts, reload and manual retry (%s)',
    async (error) => {
      const post = vi.spyOn(api, 'sendPrompt').mockRejectedValueOnce(error).mockRejectedValueOnce(error)
        .mockResolvedValue({ accepted: true });
      const chat = useChatStore.getState();
      chat.setDraftText(bot.id, 'body');
      chat.setQuote(bot.id, { entryId: 'e1', excerpt: 'one\ntwo' });
      chat.addDraftAttachment(bot.id, {
        id: 'file', name: 'a.pdf', status: 'ready', committedPath: '/a.pdf', mimeType: 'application/pdf', size: 24,
      });
      expect(await chat.sendMessage(bot.id)).toBe(false);
      const request = post.mock.calls[0]![0];
      expect(request).toMatchObject({
        prompt: '> one\n> two\n\nbody', replyTo: 'e1', attachmentNames: ['a.pdf'], attachmentPaths: ['/a.pdf'],
      });
      expect(chat.getDraft(bot.id)).toMatchObject({ text: 'body', quote: { entryId: 'e1' }, clientNonce: request.clientNonce });
      expect(useChatStore.getState().optimisticByAgent[bot.id]).toHaveLength(0);
      expect(api.clearAgentDraft).not.toHaveBeenCalled();
      expect(sent).not.toHaveBeenCalled();

      useChatStore.setState({ draftByAgent: {} });
      useOutboxStore.getState().hydrate();
      chat.hydrateFromCache(bot.id);
      expect(await chat.sendMessage(bot.id)).toBe(false);
      expect(useOutboxStore.getState().items).toHaveLength(1);
      expect(await chat.sendMessage(bot.id)).toBe(true);
      expect(post.mock.calls.map(([body]) => body)).toEqual([request, request, request]);
      expect(sent).toHaveBeenCalledOnce();
      expect(useOutboxStore.getState().items).toHaveLength(0);
      expect(cache.readDraft(bot.id)).toBeNull();
    },
  );

  it('isolates the same nonce in different agents during submission and retry', async () => {
    const draft = { text: 'same', attachments: [], updatedAt: Date.now(), clientNonce: 'shared' };
    useChatStore.setState({ draftByAgent: { alpha: draft, beta: draft } });
    const post = vi.spyOn(api, 'sendPrompt').mockRejectedValue(new TransportError('Conflict', 409));
    const chat = useChatStore.getState();
    expect(await Promise.all([chat.sendMessage('alpha'), chat.sendMessage('beta')])).toEqual([false, false]);
    expect(post).toHaveBeenCalledTimes(2);
    expect(new Set(useOutboxStore.getState().items.map((item) => item.id)).size).toBe(2);
    post.mockResolvedValue({ accepted: true });
    expect(await chat.sendMessage('beta')).toBe(true);
    expect(useOutboxStore.getState().items.map((item) => item.agentId)).toEqual(['alpha']);
    expect(chat.getDraft('alpha')).toEqual(draft);
    expect(chat.getDraft('beta').text).toBe('');
  });

  it('preserves edits made while sending and allocates a new nonce for the edited payload', async () => {
    const ack = deferredAdmission();
    const post = vi.spyOn(api, 'sendPrompt').mockReturnValueOnce(ack.result).mockResolvedValue({ accepted: true });
    const chat = useChatStore.getState();
    chat.setDraftText(bot.id, 'first');
    const pending = chat.sendMessage(bot.id);
    // A live transcript echo can remove the optimistic bubble before the POST completes.
    useChatStore.setState({ optimisticByAgent: {} });
    expect(await chat.sendMessage(bot.id)).toBe(false);
    expect(post).toHaveBeenCalledOnce();
    chat.setDraftText(bot.id, 'second');
    ack.resolve({ accepted: true });
    expect(await pending).toBe(true);
    expect(chat.getDraft(bot.id).text).toBe('second');
    expect(api.clearAgentDraft).not.toHaveBeenCalled();
    expect(await chat.sendMessage(bot.id)).toBe(true);
    expect(post.mock.calls[1]![0].clientNonce).not.toBe(post.mock.calls[0]![0].clientNonce);
    expect(sent).toHaveBeenCalledTimes(2);
  });

  it('keeps an explicit negative acknowledgement recoverable and clears only the matching draft on background acceptance', async () => {
    const post = vi.spyOn(api, 'sendPrompt').mockResolvedValue({ accepted: false, ok: true });
    const chat = useChatStore.getState();
    chat.setDraftText(bot.id, 'check response');
    expect(await chat.sendMessage(bot.id)).toBe(false);
    expect(chat.getDraft(bot.id).text).toBe('check response');
    expect(sent).not.toHaveBeenCalled();
    vi.mocked(api.promptAcceptanceStatus).mockResolvedValue({ accepted: true });
    await useOutboxStore.getState().retryAllOnReconnect();
    expect(post).toHaveBeenCalledOnce();
    expect(sent).toHaveBeenCalledOnce();
    expect(chat.getDraft(bot.id).text).toBe('');
    expect(cache.readDraft(bot.id)).toBeNull();
  });

  it('resolves a lost POST response from a positive Host status without queueing or resending', async () => {
    const post = vi.spyOn(api, 'sendPrompt').mockRejectedValue(new TypeError('Response lost'));
    vi.mocked(api.promptAcceptanceStatus).mockResolvedValue({ accepted: true });
    const chat = useChatStore.getState();
    chat.setDraftText(bot.id, 'once only');
    expect(await chat.sendMessage(bot.id)).toBe(true);
    expect(api.promptAcceptanceStatus).toHaveBeenCalledWith(post.mock.calls[0]![0].clientNonce, bot.id);
    expect(useOutboxStore.getState().items).toHaveLength(0);
    expect(sent).toHaveBeenCalledOnce();
    expect(chat.getDraft(bot.id).text).toBe('');
  });
});
