import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import type { AgentSummary, TolerantTranscriptEntry } from '@rokbot/protocol';

vi.mock('react-virtuoso', async () => {
  const ReactActual = await import('react');
  return {
    Virtuoso: ReactActual.forwardRef((props: Record<string, unknown>, _ref: React.Ref<unknown>) => {
      const data = (props.data as unknown[]) ?? [];
      const itemContent = props.itemContent as (idx: number, item: unknown) => React.ReactNode;
      const firstItemIndex = (props.firstItemIndex as number) ?? 0;
      return ReactActual.createElement(
        'div',
        { 'data-testid': 'virtuoso-item-list' },
        data.map((item, i) =>
          ReactActual.createElement(
            ReactActual.Fragment,
            { key: i },
            itemContent(firstItemIndex + i, item),
          ),
        ),
      );
    }),
  };
});
import {
  normalizeInlineRichPreview,
  parseInlineRichSegments,
  parseRichPreviewDisplaySegments,
  parseSidebarRichPreview,
  stripMarkdownForPreview,
} from '@/lib/i18n';
import { Sidebar } from '@/components/workspace/Sidebar';
import {
  MarkdownContent,
  escapeNonUrlLinkReferenceDefinitions,
} from '@/components/chat/MarkdownContent';
import { TranscriptList } from '@/components/chat/TranscriptList';
import {
  extractTranscriptEntryPreview,
  syncRosterFromTranscriptEntry,
  useChatStore,
} from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';

function makeAgent(id: string, name: string, overrides: Partial<AgentSummary> = {}): AgentSummary {
  return {
    id,
    name,
    title: '',
    description: '',
    role: 'assistant',
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_000_000,
    isActive: false,
    isRunning: false,
    isComposingMessage: false,
    lastEntry: null,
    lastMessageId: null,
    lastMessagePreview: null,
    lastMessagePreviewSource: null,
    lastMessageAuthorId: null,
    lastMessageAt: 1_700_000_000_000,
    newestEntryId: null,
    hasUnread: false,
    unreadCount: 0,
    lastViewedAt: 1_700_000_000_000,
    lastActivityAt: 1_700_000_000_000,
    awaitingUserResponse: null,
    notificationsEnabled: false,
    notifyOnUpdatesEnabled: true,
    isHiddenFromSidebar: false,
    origin: 'user',
    isGroup: false,
    memberIds: [],
    ...overrides,
  };
}

describe('Sidebar rich previews, SSE attachment transcripts & voice echo guards', () => {
  beforeEach(() => {
    useSessionStore.setState({ lang: 'zh' });
    useRosterStore.setState({
      agents: [],
      selectedAgentId: null,
      draftPreviews: {},
      listArrangement: 'lastMessage',
      sidebarFilter: '',
    });
  });

  it('parses [Voice note]: [轻快]... and [小声呢喃]... into media badges, tone tags, and rich text', () => {
    expect(
      parseSidebarRichPreview({
        lastEntry: { kind: 'text', text: '[Voice note]: [轻快]第二条来了，听听看' },
      }),
    ).toEqual({
      mediaBadge: { kind: 'voice' },
      toneTags: ['轻快'],
      text: '第二条来了，听听看',
    });

    expect(
      parseSidebarRichPreview({
        lastEntry: { kind: 'text', text: '[小声呢喃] 对不起嘛……刚才是我' },
      }),
    ).toEqual({
      toneTags: ['小声呢喃'],
      text: '对不起嘛……刚才是我',
    });

    expect(
      parseSidebarRichPreview({
        lastEntry: { kind: 'attachment', count: 1, kinds: [{ kind: 'audio', count: 1 }] },
        lastMessagePreview: '[轻快]第二条来了，听听看',
      }),
    ).toEqual({
      mediaBadge: { kind: 'voice' },
      toneTags: ['轻快'],
      text: '第二条来了，听听看',
    });

    expect(
      parseSidebarRichPreview({
        lastEntry: { kind: 'attachment', count: 2, kinds: [{ kind: 'image', count: 2 }] },
        lastMessagePreview: '7 张实机配图',
      }),
    ).toEqual({
      mediaBadge: { kind: 'image', count: 2 },
      toneTags: [],
      text: '7 张实机配图',
    });

    // Does NOT treat numeric/date/code brackets as tone tags
    expect(
      parseSidebarRichPreview({
        lastEntry: { kind: 'text', text: '[2026-12-28] [1] 发布完成' },
      }),
    ).toEqual({
      toneTags: [],
      text: '[2026-12-28] [1] 发布完成',
    });
  });

  it('normalizes <think>, <br>, truncated links, _italic_, ***bold italic***, and inline tone tags', () => {
    expect(normalizeInlineRichPreview('<think>内部推理</think>**重点**<br>查看 [文档](https://example.com/lo')).toBe(
      '**重点** 查看 文档',
    );
    expect(parseInlineRichSegments('使用 _斜体_ 和 ***加粗***')).toEqual([
      { kind: 'text', text: '使用 ' },
      { kind: 'italic', text: '斜体' },
      { kind: 'text', text: ' 和 ' },
      { kind: 'bold', text: '加粗' },
    ]);
    expect(parseRichPreviewDisplaySegments('刚才 `code [轻快]` 然后 [温柔]晚安 [whispering]好梦')).toEqual([
      { kind: 'text', text: '刚才 ' },
      { kind: 'code', text: 'code [轻快]' },
      { kind: 'text', text: ' 然后 ' },
      { kind: 'tag', text: '温柔' },
      { kind: 'text', text: '晚安 ' },
      { kind: 'tag', text: 'whispering' },
      { kind: 'text', text: '好梦' },
    ]);
    expect(stripMarkdownForPreview('<think>x</think>[Voice note]: [轻快]**你好**<br>[详情](https://ex.com')).toBe(
      '你好 详情',
    );
  });

  it('renders media pill, tone tag pill, and inline markdown in Sidebar rows', () => {
    const qwen = makeAgent('qwen', '本地qwen4', {
      lastEntry: { kind: 'text', text: '[Voice note]: [轻快]第二条来了，听听看' },
      lastMessagePreview: '[Voice note]: [轻快]第二条来了，听听看',
    });
    const whisper = makeAgent('whisper', '色色', {
      lastEntry: { kind: 'text', text: '[小声呢喃] 对不起嘛……刚才是我' },
      lastMessagePreview: '[小声呢喃] 对不起嘛……刚才是我',
    });
    const imgBot = makeAgent('img', '小红书', {
      lastEntry: { kind: 'attachment', count: 3, kinds: [{ kind: 'image', count: 3 }] },
      lastMessagePreview: '**实机配图** 已发送',
    });
    useRosterStore.setState({ agents: [qwen, whisper, imgBot] });

    render(<Sidebar />);

    const qwenRow = screen.getByTestId('sidebar-agent-qwen');
    expect(within(qwenRow).getByTestId('sidebar-preview-media-badge')).toHaveTextContent('语音');
    expect(within(qwenRow).getByTestId('sidebar-preview-tone-tag')).toHaveTextContent('轻快');
    expect(qwenRow).toHaveTextContent('第二条来了，听听看');
    expect(qwenRow).not.toHaveTextContent('[Voice note]');
    expect(qwenRow).not.toHaveTextContent('[轻快]');

    const whisperRow = screen.getByTestId('sidebar-agent-whisper');
    expect(within(whisperRow).getByTestId('sidebar-preview-tone-tag')).toHaveTextContent('小声呢喃');
    expect(whisperRow).toHaveTextContent('对不起嘛……刚才是我');

    const imgRow = screen.getByTestId('sidebar-agent-img');
    expect(within(imgRow).getByTestId('sidebar-preview-media-badge')).toHaveTextContent('图片 ×3');
    expect(imgRow).toHaveTextContent('实机配图 已发送');
  });

  it('extractTranscriptEntryPreview preserves voice transcript and filename on live SSE attachment updates', () => {
    const voiceEntry = {
      id: 'v-1',
      kind: 'send-message',
      timestampMs: 1_700_000_050_000,
      voice_memo: true,
      message: {
        type: 'voice',
        voice_memo: true,
        content: '',
        attachments: [
          {
            kind: 'audio',
            fileName: 'v-1.mp3',
            mimeType: 'audio/mpeg',
            transcript: '[轻快]第二条来了',
          },
        ],
      },
    } as TolerantTranscriptEntry;

    expect(extractTranscriptEntryPreview(voiceEntry)).toEqual({
      text: '[轻快]第二条来了',
      lastEntry: { kind: 'attachment', count: 1, kinds: [{ kind: 'audio', count: 1 }] },
      isUser: false,
      authorId: null,
    });

    const bot = makeAgent('qwen', '本地qwen4');
    useRosterStore.setState({ agents: [bot] });
    syncRosterFromTranscriptEntry('qwen', voiceEntry, { isViewed: true, eventType: 'appended' });
    const updated = useRosterStore.getState().agents[0]!;
    expect(updated.lastEntry).toEqual({
      kind: 'attachment',
      count: 1,
      kinds: [{ kind: 'audio', count: 1 }],
    });
    expect(updated.lastMessagePreview).toBe('[轻快]第二条来了');
  });

  it('escapes non-URL link reference definitions in MarkdownContent while preserving real reference links', () => {
    const nonUrl = '[Voice note]: [轻快]第二条来了，听听看';
    expect(escapeNonUrlLinkReferenceDefinitions(nonUrl)).toBe('\\[Voice note\\]: [轻快]第二条来了，听听看');

    const { container } = render(<MarkdownContent content={nonUrl} />);
    expect(container.textContent).toContain('[Voice note]: [轻快]第二条来了，听听看');

    const realRef = '详见 [官网][site]\n\n[site]: https://example.com';
    expect(escapeNonUrlLinkReferenceDefinitions(realRef)).toBe(realRef);

    const inCode = '```\n[标签]: 中文正文\n```';
    expect(escapeNonUrlLinkReferenceDefinitions(inCode)).toBe(inCode);
  });

  it('suppresses already-persisted phantom [Voice note] echo rows directly following a matching voice memo', () => {
    const entries: TolerantTranscriptEntry[] = [
      {
        id: 'voice-1',
        kind: 'send-message',
        timestampMs: 1_700_000_010_000,
        voice_memo: true,
        message: {
          type: 'voice',
          voice_memo: true,
          content: '',
          attachments: [
            {
              kind: 'audio',
              fileName: 'voice-1.mp3',
              mimeType: 'audio/mpeg',
              transcript: '[轻快]第二条来了',
              audioStatus: 'ready',
            },
          ],
        },
      } as TolerantTranscriptEntry,
      {
        id: 'echo-1',
        kind: 'send-message',
        timestampMs: 1_700_000_011_000,
        message: {
          type: 'text',
          content: '[Voice note]: [轻快]第二条来了',
        },
      } as TolerantTranscriptEntry,
      {
        id: 'summary-1',
        kind: 'send-message',
        timestampMs: 1_700_000_012_000,
        message: {
          type: 'text',
          content: '测试报告：TTS 合成正常。',
        },
      } as TolerantTranscriptEntry,
    ];

    useChatStore.setState({
      entriesByAgent: { qwen: entries },
      optimisticByAgent: {},
      nextBeforeSeqByAgent: { qwen: null },
    });

    render(
      <TranscriptList
        agentId="qwen"
        agentName="本地qwen4"
        isRunning={false}
        isComposingMessage={false}
        needsUser={false}
        isGroup={false}
        onOpenToolDrawer={() => undefined}
      />,
    );

    expect(screen.getByTestId('transcript-entry-voice-1')).toBeInTheDocument();
    expect(screen.queryByTestId('transcript-entry-echo-1')).not.toBeInTheDocument();
    expect(screen.getByTestId('transcript-entry-summary-1')).toBeInTheDocument();
  });
});
