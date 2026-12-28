import React from 'react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import {
  InboundWebhookCard,
  parseInboundWebhookPayload,
} from '@/components/chat/InboundWebhookCard';
import { TranscriptEntryCard } from '@/components/chat/TranscriptEntryCard';
import { ChatPane } from '@/components/chat/ChatPane';
import { useRosterStore } from '@/stores/roster-store';
import { useChatStore } from '@/stores/chat-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

const SAMPLE_WEBHOOK = `[Inbound Webhook Payload]
{
  "type": "worker.completed",
  "taskId": "t-20261228020147-aa1b6c",
  "status": "completed",
  "summary": "LOCAL_SHA=5c6dd7a API_STATUS=ok",
  "finishedAt": "2026-12-28T02:02:29.551Z"
}`;

describe('InboundWebhookCard & floating header action pill', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useSessionStore.setState({ lang: 'zh-CN' });
  });

  it('parses standalone JSON, automation-prefixed JSON, and plain-text webhook payloads', () => {
    const parsed = parseInboundWebhookPayload(SAMPLE_WEBHOOK);
    expect(parsed).not.toBeNull();
    expect(parsed?.isJson).toBe(true);
    expect(parsed?.eventType).toBe('worker.completed');
    expect(parsed?.status).toBe('completed');
    expect(parsed?.taskId).toBe('t-20261228020147-aa1b6c');
    expect(parsed?.summary).toBe('LOCAL_SHA=5c6dd7a API_STATUS=ok');
    expect(parsed?.leadPrompt).toBe('');
    expect(parsed?.lineCount).toBeGreaterThan(5);

    const prefixed = parseInboundWebhookPayload(`检查部署结果\n\n${SAMPLE_WEBHOOK}`);
    expect(prefixed?.leadPrompt).toBe('检查部署结果');
    expect(prefixed?.eventType).toBe('worker.completed');

    const plainText = parseInboundWebhookPayload('[Inbound Webhook Payload]\nplain text body');
    expect(plainText?.isJson).toBe(false);
    expect(plainText?.prettyPayload).toBe('plain text body');

    expect(parseInboundWebhookPayload('普通用户消息')).toBeNull();
  });

  it('renders InboundWebhookCard collapsed by default, toggles payload on click, and auto-expands for search matches', () => {
    const parsed = parseInboundWebhookPayload(SAMPLE_WEBHOOK)!;
    const { rerender } = render(<InboundWebhookCard webhook={parsed} />);

    expect(screen.getByTestId('inbound-webhook-card')).toBeInTheDocument();
    expect(screen.getByTestId('inbound-webhook-status')).toHaveTextContent('completed');
    expect(screen.queryByTestId('inbound-webhook-body')).toBeNull();

    fireEvent.click(screen.getByTestId('inbound-webhook-toggle'));
    expect(screen.getByTestId('inbound-webhook-body')).toBeInTheDocument();
    expect(screen.getByTestId('inbound-webhook-body').textContent).toContain('worker.completed');

    fireEvent.click(screen.getByTestId('inbound-webhook-toggle'));
    expect(screen.queryByTestId('inbound-webhook-body')).toBeNull();

    rerender(<InboundWebhookCard webhook={parsed} highlightQuery="aa1b6c" />);
    expect(screen.getByTestId('inbound-webhook-body')).toBeInTheDocument();
  });

  it('renders a collapsible webhook card instead of a solid black user bubble in TranscriptEntryCard', () => {
    const entry = {
      id: 'entry-webhook-1',
      seq: 1,
      kind: 'message' as const,
      role: 'user' as const,
      content: SAMPLE_WEBHOOK,
      timestampMs: Date.now(),
    };
    const { container } = render(
      <TranscriptEntryCard
        agentId="bot-t"
        item={{ kind: 'entry', entry }}
        allEntries={[entry]}
        allImages={[]}
        showAuthorHeader={false}
        onOpenToolDrawer={() => {}}
      />,
    );

    expect(screen.getByTestId('inbound-webhook-card')).toBeInTheDocument();
    expect(container.querySelector('.rok-user-bubble')).toBeNull();
  });

  it('wraps right-side chat header action buttons in a frosted rok-header-pill for legibility over dark bubbles', () => {
    vi.spyOn(api, 'getSuggestionsSettings').mockResolvedValue({} as never);
    useRosterStore.setState({
      agents: [
        {
          id: 'bot-t',
          name: '小T',
          isGroup: false,
          isRunning: false,
          unreadCount: 0,
        } as never,
      ],
      selectedAgentId: 'bot-t',
    });
    useChatStore.setState({
      entriesByAgent: { 'bot-t': [] },
      multiSelectMode: false,
    });
    useUiStore.setState({
      rightPanelOpen: false,
      voiceCallAgentId: null,
    });

    render(<ChatPane />);

    const pill = screen.getByTestId('chat-header-actions-pill');
    expect(pill.className).toContain('rok-header-pill');
    expect(pill.contains(screen.getByTestId('chat-search-btn'))).toBe(true);
    expect(pill.contains(screen.getByTestId('chat-more-btn'))).toBe(true);
    expect(pill.contains(screen.getByTestId('chat-header-phone-btn'))).toBe(true);
    expect(pill.contains(screen.getByTestId('chat-detail-toggle-btn'))).toBe(true);
  });
});
