import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary } from '@rokbot/protocol';
import { MarkdownContent } from '@/components/chat/MarkdownContent';
import { StageViewerPane } from '@/components/stage/StageViewers';
import { useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { startRealtimeSync, stopRealtimeSync } from '@/stores/sse-coordinator';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

function makeAgent(id: string, name: string): AgentSummary {
  return {
    id,
    name,
    title: 'Assistant',
    description: '',
    role: 'assistant',
    createdAtMs: 1000,
    updatedAtMs: 1000,
    isGroup: false,
    hasUnread: false,
    unreadCount: 0,
    isActive: false,
  } as AgentSummary;
}

describe('Challenger R2 Web UI Probes: voice-call-nudge Dedupe & Stored XSS Sandboxing', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    stopRealtimeSync();
    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      hadSession: true,
      lang: 'en',
      voiceCallNudge: null,
      activityInbox: [],
      activityInboxUnreadCount: 0,
    });
    useRosterStore.setState({
      agents: [makeAgent('bot-1', 'Alpha'), makeAgent('bot-2', 'Beta')],
      selectedAgentId: 'bot-1',
    });
    useChatStore.setState({ entriesByAgent: { 'bot-1': [], 'bot-2': [] } });
    useUiStore.setState({
      stageItem: null,
      voiceCallAgentId: null,
      voiceCallPhase: 'idle',
      voiceCallFeedback: null,
    });
  });

  afterEach(() => {
    stopRealtimeSync();
    cleanup();
  });

  it('Probe 3 (Web): sse-coordinator suppresses voice-call-nudge when active call matches agentId or callId, and allows when idle', () => {
    let onEventFn: ((env: unknown) => void) | null = null;
    vi.spyOn(api.transport, 'subscribeEvents').mockImplementation((handlers) => {
      onEventFn = handlers.onEvent as unknown as (env: unknown) => void;
      return () => undefined;
    });

    startRealtimeSync();
    expect(onEventFn).not.toBeNull();

    // 1. Active call in connecting phase for bot-1 -> nudge for bot-1 suppressed
    useUiStore.setState({
      voiceCallAgentId: 'bot-1',
      voiceCallPhase: 'connecting',
      voiceCallFeedback: { agentId: 'bot-1', agentName: 'Alpha', callId: 'call-active-1', durationSec: 0 },
    });
    act(() => {
      onEventFn!({
        channel: 'voice-call-nudge',
        payload: { agentId: 'bot-1', callId: 'call-other', reason: 'handoff', label: 'Join' },
      });
    });
    expect(useSessionStore.getState().voiceCallNudge).toBeNull();

    // 2. Active call with callId=call-active-1 -> nudge for bot-2 with SAME callId suppressed
    act(() => {
      onEventFn!({
        channel: 'voice-call-nudge',
        payload: { agentId: 'bot-2', callId: 'call-active-1', reason: 'transfer', label: 'Transfer' },
      });
    });
    expect(useSessionStore.getState().voiceCallNudge).toBeNull();

    // 3. Different agentId & different callId -> accepted
    act(() => {
      onEventFn!({
        channel: 'voice-call-nudge',
        payload: { agentId: 'bot-2', callId: 'call-new-2', reason: 'ready', label: 'Join Beta' },
      });
    });
    expect(useSessionStore.getState().voiceCallNudge).toMatchObject({
      agentId: 'bot-2',
      callId: 'call-new-2',
      reason: 'ready',
      label: 'Join Beta',
    });

    // 4. After call returns to idle, bot-1 nudge is accepted again
    useSessionStore.getState().setVoiceCallNudge(null);
    useUiStore.setState({ voiceCallAgentId: 'bot-1', voiceCallPhase: 'idle', voiceCallFeedback: null });
    act(() => {
      onEventFn!({
        channel: 'voice-call-nudge',
        payload: { agentId: 'bot-1', callId: 'call-new-3', reason: 'ready', label: 'Join Alpha' },
      });
    });
    expect(useSessionStore.getState().voiceCallNudge?.agentId).toBe('bot-1');
  });

  it('Probe 4 (Web): StageViewers enforces strict <iframe sandbox=""> + CSP, zero dangerouslySetInnerHTML, and strips unquoted event handlers', () => {
    const xssPayload =
      '<svg onload=alert(1)><script>alert(1)</script><foreignObject><body onload=alert(1)></foreignObject>';

    const { container } = render(
      <MarkdownContent content={`\`\`\`svg\n${xssPayload}\n\`\`\`\n\n\`\`\`html\n${xssPayload}\n\`\`\``} />,
    );

    const previewBtns = screen.getAllByTestId('code-preview-stage-btn');
    expect(previewBtns).toHaveLength(2);
    // MarkdownContent itself does not inject raw SVG/HTML into DOM
    expect(container.querySelector('foreignObject')).toBeNull();

    // SVG Stage preview
    fireEvent.click(previewBtns[0]!);
    const svgItem = useUiStore.getState().stageItem!;
    cleanup();

    render(<StageViewerPane item={svgItem} />);
    const svgViewer = screen.getByTestId('stage-svg-viewer');
    expect(svgViewer.querySelector('svg')).toBeNull();
    expect(svgViewer.querySelector('script')).toBeNull();
    const svgFrame = screen.getByTestId('stage-svg-sandbox-iframe') as HTMLIFrameElement;
    expect(svgFrame.getAttribute('sandbox')).toBe('');
    expect(svgFrame.getAttribute('sandbox')).not.toContain('allow-scripts');
    expect(svgFrame.getAttribute('sandbox')).not.toContain('allow-same-origin');
    const svgSrcDoc = svgFrame.getAttribute('srcdoc') ?? '';
    expect(svgSrcDoc).toContain("default-src 'none'; style-src 'unsafe-inline'; img-src data:;");
    expect(svgSrcDoc).not.toMatch(/<script/i);
    // Adversarial check: unquoted onload=alert(1) must also be stripped by sanitizer
    expect(svgSrcDoc).not.toMatch(/\bonload\s*=/i);

    // HTML Stage preview
    cleanup();
    render(<MarkdownContent content={`\`\`\`html\n${xssPayload}\n\`\`\``} />);
    fireEvent.click(screen.getByTestId('code-preview-stage-btn'));
    const htmlItem = useUiStore.getState().stageItem!;
    cleanup();

    render(<StageViewerPane item={htmlItem} />);
    const htmlViewer = screen.getByTestId('stage-canvas-viewer');
    expect(htmlViewer.querySelector('svg')).toBeNull();
    expect(htmlViewer.querySelector('script')).toBeNull();
    const htmlFrame = screen.getByTestId('stage-html-sandbox-iframe') as HTMLIFrameElement;
    expect(htmlFrame.getAttribute('sandbox')).toBe('');
    expect(htmlFrame.getAttribute('sandbox')).not.toContain('allow-scripts');
    expect(htmlFrame.getAttribute('sandbox')).not.toContain('allow-same-origin');
    const htmlSrcDoc = htmlFrame.getAttribute('srcdoc') ?? '';
    expect(htmlSrcDoc).toContain("default-src 'none'; style-src 'unsafe-inline'; img-src data:;");
    expect(htmlSrcDoc).not.toMatch(/<script/i);
    expect(htmlSrcDoc).not.toMatch(/\bonload\s*=/i);
  });
});
