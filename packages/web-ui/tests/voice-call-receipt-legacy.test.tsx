import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import {
  VoiceCallReceiptCard,
  clearVoiceCallCacheForTesting,
  normalizeVoiceCallReceipt,
} from '@/components/chat/VoiceCallReceiptCard';
import { mergeTranscriptEntries } from '@/stores/chat-store';
import { useSessionStore } from '@/stores/session-store';
import { api } from '@/transport';
import { RokBotApi } from '@/transport/api-client';
import type { RokBotTransport } from '@/transport/transport';

beforeEach(() => {
  clearVoiceCallCacheForTesting();
  useSessionStore.setState({
    initialized: true,
    authenticated: true,
    hostId: 'legacy-host',
    lang: 'zh',
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Legacy Host voice call receipt support', () => {
  it('parses nested call metadata (durationMs=77000) and derives startedAtMs', () => {
    const endedAtMs = 1_735_000_077_000;
    const entry = {
      kind: 'voice-call',
      id: 'voice-call-abc-123',
      timestampMs: endedAtMs,
      call: {
        callId: 'abc-123',
        realtimeConversationId: null,
        durationMs: 77_000,
        endedAtMs,
        ending: 'hung-up',
        turnCount: 2,
      },
    } as unknown as TolerantTranscriptEntry;

    const normalized = normalizeVoiceCallReceipt(entry);
    expect(normalized.callId).toBe('abc-123');
    expect(normalized.durationMs).toBe(77_000);
    expect(normalized.endedAtMs).toBe(endedAtMs);
    expect(normalized.startedAtMs).toBe(endedAtMs - 77_000);
    expect(normalized.turnCount).toBe(2);
    expect(normalized.ending).toBe('hung-up');
    expect(normalized.turns).toEqual([]);
  });

  it('renders 语音通话 · 01:17 (NOT 语音通话未接通) and lazily fetches getVoiceCall with caching', async () => {
    const spy = vi.spyOn(api, 'getVoiceCall').mockResolvedValue({
      callId: 'abc-123',
      startedAtMs: 1_735_000_000_000,
      endedAtMs: 1_735_000_077_000,
      durationMs: 77_000,
      ending: 'hung-up',
      turns: [
        { id: 't1', speaker: 'user', text: '你好', atMs: 1_735_000_005_000 },
        { id: 't2', speaker: 'assistant', text: '你好！有什么可以帮你的？', atMs: 1_735_000_008_000 },
      ],
    });

    const entry = {
      kind: 'voice-call',
      id: 'voice-call-abc-123',
      timestampMs: 1_735_000_077_000,
      call: {
        callId: 'abc-123',
        durationMs: 77_000,
        endedAtMs: 1_735_000_077_000,
        ending: 'hung-up',
        turnCount: 2,
      },
    } as unknown as TolerantTranscriptEntry;

    render(<VoiceCallReceiptCard agentId="agent-1" entry={entry} />);

    const toggle = screen.getByTestId('voice-call-toggle-voice-call-abc-123');
    expect(toggle.textContent).toContain('语音通话');
    expect(toggle.textContent).toContain('01:17');
    expect(toggle.textContent).not.toContain('语音通话未接通');
    expect(spy).not.toHaveBeenCalled();

    fireEvent.click(toggle);

    await waitFor(() => {
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith('agent-1', 'abc-123');
      expect(screen.getByText('你好')).toBeTruthy();
      expect(screen.getByText('你好！有什么可以帮你的？')).toBeTruthy();
    });

    // Collapse and re-expand: should reuse in-memory cache without re-fetching
    fireEvent.click(screen.getByTestId('voice-call-close-voice-call-abc-123'));
    fireEvent.click(screen.getByTestId('voice-call-toggle-voice-call-abc-123'));
    await waitFor(() => {
      expect(screen.getByText('你好')).toBeTruthy();
    });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('normalizes both Legacy Host direct response and Native Host { active, lastCall } wrapper', async () => {
    const rpc = vi.fn();
    const client = new RokBotApi({ rpc } as unknown as RokBotTransport);

    rpc.mockResolvedValueOnce({
      callId: 'legacy-1',
      durationMs: 15_000,
      turns: [{ id: 't1', speaker: 'user', text: 'hi', atMs: 100 }],
    });
    const legacy = await client.getVoiceCall('a1', 'legacy-1');
    expect(rpc).toHaveBeenCalledWith('getVoiceCall', { id: 'a1', callId: 'legacy-1' });
    expect(legacy?.callId).toBe('legacy-1');

    rpc.mockResolvedValueOnce({
      active: false,
      lastCall: { id: 'native-1', durationMs: 20_000, turns: [{ id: 't2', speaker: 'assistant', text: 'ok' }] },
    });
    const nativeMatch = await client.getVoiceCall('a1', 'native-1');
    expect(nativeMatch?.id).toBe('native-1');

    rpc.mockResolvedValueOnce({
      active: false,
      lastCall: { id: 'other-call', durationMs: 20_000, turns: [] },
    });
    const nativeMismatch = await client.getVoiceCall('a1', 'native-1');
    expect(nativeMismatch).toBeNull();

    rpc.mockResolvedValueOnce(null);
    const missing = await client.getVoiceCall('a1', 'missing');
    expect(missing).toBeNull();
  });

  it('deduplicates optimistic opt-vcall receipt against Legacy Host nested call.callId', () => {
    const optimistic = {
      id: 'opt-vcall-abc-123',
      kind: 'voice-call',
      callId: 'abc-123',
      timestampMs: 1000,
    } as unknown as TolerantTranscriptEntry;
    const server = {
      id: 'voice-call-abc-123',
      kind: 'voice-call',
      timestampMs: 2000,
      call: {
        callId: 'abc-123',
        durationMs: 77_000,
        endedAtMs: 2000,
        ending: 'hung-up',
        turnCount: 2,
      },
    } as unknown as TolerantTranscriptEntry;

    const merged = mergeTranscriptEntries([optimistic], [server], 'upsert');
    expect(merged).toHaveLength(1);
    expect(merged[0]?.id).toBe('voice-call-abc-123');
  });

  it('animates card, body, feedback chrome, and close button smoothly and handles rapid toggle', async () => {
    vi.useFakeTimers();
    try {
      const entry = {
        kind: 'voice-call',
        id: 'voice-call-anim-1',
        timestampMs: 1_735_000_057_000,
        call: {
          callId: 'anim-1',
          durationMs: 57_000,
          endedAtMs: 1_735_000_057_000,
          ending: 'hung-up',
          turns: [{ id: 't1', speaker: 'user', text: '喂喂喂？', atMs: 1_735_000_005_000 }],
        },
      } as unknown as TolerantTranscriptEntry;

      render(<VoiceCallReceiptCard agentId="agent-1" entry={entry} />);

      const receiptEl = screen.getByTestId('voice-call-receipt-voice-call-anim-1');
      const cardEl = receiptEl.querySelector('.rok-voice-receipt-card') as HTMLElement;
      const toggle = screen.getByTestId('voice-call-toggle-voice-call-anim-1');

      expect(cardEl.getAttribute('data-open')).toBe('false');
      expect(receiptEl.querySelector('.rok-voice-receipt-body')).toBeNull();

      // Expand -> all morph elements immediately open
      fireEvent.click(toggle);
      expect(cardEl.getAttribute('data-open')).toBe('true');
      expect(receiptEl.querySelector('.rok-voice-receipt-body')?.getAttribute('data-open')).toBe('true');
      expect(receiptEl.querySelector('.rok-voice-receipt-chrome')?.getAttribute('data-open')).toBe('true');
      expect(receiptEl.querySelector('.rok-voice-receipt-close')?.getAttribute('data-open')).toBe('true');

      // Collapse -> card, body, chrome, close all transition to closed immediately while staying mounted during fade
      fireEvent.click(screen.getByTestId('voice-call-close-voice-call-anim-1'));
      expect(cardEl.getAttribute('data-open')).toBe('false');
      expect(receiptEl.querySelector('.rok-voice-receipt-body')?.getAttribute('data-open')).toBe('false');
      expect(receiptEl.querySelector('.rok-voice-receipt-chrome')?.getAttribute('data-open')).toBe('false');
      expect(receiptEl.querySelector('.rok-voice-receipt-close')?.getAttribute('data-open')).toBe('false');
      expect(toggle.getAttribute('aria-expanded')).toBe('false');

      // After settle timer completes, body unmounts cleanly
      vi.advanceTimersByTime(320);
      await Promise.resolve();
      // Rapid re-expand before/after settle must stay open and cancel any pending collapse
      fireEvent.click(toggle);
      fireEvent.click(screen.getByTestId('voice-call-close-voice-call-anim-1'));
      vi.advanceTimersByTime(100);
      fireEvent.click(toggle);
      vi.advanceTimersByTime(500);

      expect(cardEl.getAttribute('data-open')).toBe('true');
      expect(toggle.getAttribute('aria-expanded')).toBe('true');
      expect(screen.getByTestId('voice-call-turns-voice-call-anim-1')).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });
});
