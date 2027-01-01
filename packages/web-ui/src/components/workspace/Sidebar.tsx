import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { resolvePopoverPlacement } from '../../lib/popover-placement';
import {
  AlertTriangle,
  ArrowDown,
  ArrowDownToLine,
  ArrowUp,
  AudioLines,
  Bell,
  BellOff,
  Bot,
  Check,
  CheckCheck,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  Film,
  Image as ImageIcon,
  Layers,
  LayoutGrid,
  ListChecks,
  ListPlus,
  LogOut,
  MailCheck,
  MoreHorizontal,
  PanelLeft,
  Paperclip,
  Pencil,
  Phone,
  Pin,
  Plus,
  RotateCw,
  Search,
  Settings,
  Sparkles,
  Square,
  Star,
  Terminal,
  Trash2,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import type { AgentSummary, SidebarSection } from '@rokbot/protocol';
import { getDesktopBridge, isMacDesktopFrameless } from '@/transport/desktop-bridge';
import {
  bi,
  type Lang,
  parseRichPreviewDisplaySegments,
  parseSidebarRichPreview,
  type PreviewMediaBadge,
} from '@/lib/i18n';
import { isAdminAccount } from '@/lib/permissions';
import { focusInputElement, requestComposerFocus } from '@/lib/desktop-focus';
import { prefetchAgentSuggestions } from '@/lib/suggestions-cache';
import { humanizeProgressText } from '@/components/chat/BotActivityRow';
import {
  buildOfficialBotSections,
  classifyAgentGroup,
  groupAgentsForSidebar,
  selectPinnedAgentsForSidebar,
  useRosterStore,
  type RosterGroupKey,
} from '@/stores/roster-store';
import { useChatStore } from '@/stores/chat-store';
import { promptKey, useOutboxStore } from '@/stores/outbox-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';
import { RokBotLivingAvatar } from '@/components/common/LivingAvatar';
import { RokBotLivingLogo } from '@/components/common/LivingLogo';
import { Modal } from '@/components/common/Modal';
import { usePluginRuntime } from '@/components/plugins/PluginSlotRenderer';

const MAX_SECTION_TITLE_LEN = 32;

const SidebarCollapsible: React.FC<{ open: boolean; children: React.ReactNode }> = ({ open, children }) => {
  const [mounted, setMounted] = useState(open);
  const [animOpen, setAnimOpen] = useState(open);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (open) {
      setMounted(true);
      const rId = requestAnimationFrame(() => {
        requestAnimationFrame(() => setAnimOpen(true));
      });
      return () => cancelAnimationFrame(rId);
    }
    setAnimOpen(false);
    timerRef.current = setTimeout(() => {
      setMounted(false);
      timerRef.current = null;
    }, 340);
    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [open]);

  if (!open && !mounted) return null;

  return (
    <div className="rok-accordion" data-open={open && animOpen ? 'true' : 'false'}>
      <div className="rok-accordion-inner">{children}</div>
    </div>
  );
};

const GROUP_TITLES: Record<RosterGroupKey, { zh: string; en: string }> = {
  pending: { zh: '待处理', en: 'Needs attention' },
  running: { zh: '进行中', en: 'In progress' },
  unread: { zh: '未读', en: 'Unread' },
  read: { zh: '已读', en: 'Read' },
};

const TypingDots: React.FC<{ testId?: string }> = ({ testId }) => (
  <span
    data-testid={testId}
    aria-hidden="true"
    className="inline-flex items-center gap-[2.5px] shrink-0 text-[var(--rok-text-muted)]"
  >
    <span className="w-1 h-1 rounded-full bg-current rok-typing-dot-1" />
    <span className="w-1 h-1 rounded-full bg-current rok-typing-dot-2" />
    <span className="w-1 h-1 rounded-full bg-current rok-typing-dot-3" />
  </span>
);

const EMPTY_MEMBER_AGENTS: AgentSummary[] = [];

const RichPreviewText: React.FC<{ text: string }> = React.memo(({ text }) => {
  const segments = React.useMemo(() => parseRichPreviewDisplaySegments(text, true), [text]);
  if (segments.length === 0) return <>{text}</>;
  return (
    <>
      {segments.map((seg, idx) => {
        if (seg.kind === 'bold') {
          return (
            <strong key={idx} className="font-semibold text-[var(--rok-text-primary)]">
              {seg.text}
            </strong>
          );
        }
        if (seg.kind === 'italic') {
          return (
            <em key={idx} className="italic">
              {seg.text}
            </em>
          );
        }
        if (seg.kind === 'code') {
          return (
            <code
              key={idx}
              className="px-1 py-[0.5px] rounded bg-[var(--rok-bg-surface-2)] font-mono text-[11px] text-[var(--rok-text-primary)]"
            >
              {seg.text}
            </code>
          );
        }
        if (seg.kind === 'strike') {
          return (
            <s key={idx} className="line-through opacity-75">
              {seg.text}
            </s>
          );
        }
        if (seg.kind === 'tag') {
          return (
            <span
              key={idx}
              data-testid="sidebar-preview-tone-tag"
              className="inline-block px-1 py-0 mx-0.5 rounded-[4px] bg-[#1c1c1c09] dark:bg-white/[0.08] text-[10.5px] italic text-[var(--rok-text-secondary)]"
            >
              {seg.text}
            </span>
          );
        }
        return <React.Fragment key={idx}>{seg.text}</React.Fragment>;
      })}
    </>
  );
});
RichPreviewText.displayName = 'RichPreviewText';

const PreviewMediaPill: React.FC<{
  badge: PreviewMediaBadge;
  lang: import('@/lib/i18n').Lang;
}> = ({ badge, lang }) => {
  const label =
    badge.kind === 'voice'
      ? bi('语音', 'Voice', lang)
      : badge.kind === 'voice-call'
        ? bi('通话', 'Call', lang)
        : badge.kind === 'image'
          ? bi('图片', 'Photo', lang)
          : badge.kind === 'video'
            ? bi('视频', 'Video', lang)
            : bi('文件', 'File', lang);
  const Icon =
    badge.kind === 'voice'
      ? AudioLines
      : badge.kind === 'voice-call'
        ? Phone
        : badge.kind === 'image'
          ? ImageIcon
          : badge.kind === 'video'
            ? Film
            : Paperclip;
  return (
    <span
      data-testid="sidebar-preview-media-badge"
      data-media-kind={badge.kind}
      className="inline-flex items-center gap-[3px] px-[5px] h-[16px] rounded-[5px] bg-[#1c1c1c0c] dark:bg-white/[0.10] text-[10.5px] font-medium text-[var(--rok-text-primary)] shrink-0"
    >
      <Icon className="w-[10.5px] h-[10.5px] shrink-0 opacity-80" />
      <span>{badge.count && badge.count > 1 ? `${label} ×${badge.count}` : label}</span>
    </span>
  );
};

const TASK_COUNTER_SUMMARY_RE =
  /^\d+\s*\/\s*\d+\s+tasks?\s+done(?:\s*\(\d+\s+for\s+review\))?$/i;
const GENERIC_PROGRESS_SUMMARY_RE =
  /^(?:working|idle|waiting|running|blocked|\d+\s+background\s+workers?\s+running)$/i;

export function formatRunningSidebarProgress(
  agent: Pick<AgentSummary, 'activeProgress' | 'isComposingMessage' | 'lastMessagePreview'>,
  lang: import('@/lib/i18n').Lang,
): string {
  const progress = agent.activeProgress as
    | {
        currentStep?: string;
        summary?: string;
        title?: string;
        runningWorkers?: number;
        runningJobs?: number;
        workersPreview?: Array<{ title?: string; activity?: string }>;
      }
    | null
    | undefined;
  const bgWorkers =
    typeof progress?.runningWorkers === 'number' && Number.isFinite(progress.runningWorkers) && progress.runningWorkers > 0
      ? Math.floor(progress.runningWorkers)
      : 0;
  const bgJobs =
    typeof progress?.runningJobs === 'number' && Number.isFinite(progress.runningJobs) && progress.runningJobs > 0
      ? Math.floor(progress.runningJobs)
      : 0;
  const bgCount = bgWorkers + bgJobs;
  const rawCandidate = (progress?.currentStep || progress?.title || progress?.summary || '').trim();
  const meaningful =
    rawCandidate &&
    !TASK_COUNTER_SUMMARY_RE.test(rawCandidate) &&
    !GENERIC_PROGRESS_SUMMARY_RE.test(rawCandidate)
      ? humanizeProgressText(rawCandidate, lang, {
          preserveEllipsis: /^[A-Za-z][A-Za-z0-9_.:-]*$/.test(rawCandidate),
        }) || rawCandidate
      : '';
  if (bgCount > 0) {
    const firstPreview = progress?.workersPreview?.[0];
    const workerRaw = (firstPreview?.activity || firstPreview?.title || '').trim();
    const workerText = workerRaw ? humanizeProgressText(workerRaw, lang) || workerRaw : meaningful;
    return workerText
      ? bi(`${bgCount} 个子代理 · ${workerText}`, `${bgCount} worker(s) · ${workerText}`, lang)
      : bi(`${bgCount} 个子代理工作中`, `${bgCount} worker(s) active`, lang);
  }
  if (meaningful) {
    return meaningful;
  }
  if (agent.isComposingMessage) {
    return bi('正在输入回复…', 'Replying…', lang);
  }
  const preview = (agent.lastMessagePreview ?? '').trim();
  if (preview) {
    return /(?:…|\.\.\.)$/.test(preview) ? preview : `${preview}…`;
  }
  return bi('正在处理…', 'Working…', lang);
}

function renderPreviewText(
  agent: AgentSummary,
  groupKey: RosterGroupKey,
  draftText: string | undefined,
  authorName: string | undefined,
  lang: import('@/lib/i18n').Lang,
): {
  draft?: boolean;
  authorPrefix?: string;
  mediaBadge?: PreviewMediaBadge;
  toneTags: string[];
  text: string;
} {
  if (draftText) {
    const parsedDraft = parseSidebarRichPreview({ text: draftText });
    return {
      draft: true,
      mediaBadge: parsedDraft.mediaBadge,
      toneTags: parsedDraft.toneTags,
      text: parsedDraft.text || draftText.trim(),
    };
  }

  let parsed: ReturnType<typeof parseSidebarRichPreview>;
  if (groupKey === 'pending') {
    const fallback =
      agent.pendingAction?.kind === 'approval'
        ? bi('需要你的审批授权', 'Approval requested', lang)
        : bi('等待你的回复', 'Waiting for your reply', lang);
    parsed = parseSidebarRichPreview({
      text: agent.lastMessagePreview || fallback,
    });
    if (!parsed.text && !parsed.mediaBadge) {
      parsed = { toneTags: [], text: fallback };
    }
  } else if (groupKey === 'running') {
    const runningText = formatRunningSidebarProgress(agent, lang);
    parsed = parseSidebarRichPreview({ text: runningText });
    if (!parsed.text && !parsed.mediaBadge) {
      parsed = { toneTags: [], text: runningText };
    }
  } else if (agent.lastEntry) {
    parsed = parseSidebarRichPreview({
      lastEntry: agent.lastEntry,
      lastMessagePreview: agent.lastMessagePreview,
    });
  } else {
    const fallback = agent.lastMessagePreview || agent.title || bi('开始新对话', 'Start a conversation', lang);
    parsed = parseSidebarRichPreview({ text: fallback });
    if (!parsed.text && !parsed.mediaBadge) {
      parsed = { toneTags: [], text: fallback };
    }
  }

  const authorPrefix = agent.isGroup && authorName ? `${authorName}:` : undefined;
  return {
    ...(authorPrefix ? { authorPrefix } : {}),
    ...(parsed.mediaBadge ? { mediaBadge: parsed.mediaBadge } : {}),
    toneTags: parsed.toneTags,
    text: parsed.text,
  };
}

interface SidebarPinnedTileProps {
  agent: AgentSummary;
  isSelected: boolean;
  isMain: boolean;
  isCompact: boolean;
  offline: boolean;
  memberAgents: AgentSummary[];
  tileSize: number;
  lang: import('@/lib/i18n').Lang;
  onSelect: (agentId: string) => void;
  onHoverPrefetch: (agentId: string) => void;
  onCancelHoverPrefetch: () => void;
  onPressPrefetch: (agent: AgentSummary) => void;
  onContextMenuOpen: (agent: AgentSummary, x: number, y: number) => void;
}

const SidebarPinnedTile: React.FC<SidebarPinnedTileProps> = React.memo(({
  agent,
  isSelected,
  isMain,
  isCompact,
  offline,
  memberAgents,
  tileSize,
  lang,
  onSelect,
  onHoverPrefetch,
  onCancelHoverPrefetch,
  onPressPrefetch,
  onContextMenuOpen,
}) => {
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressFiredRef = useRef(false);
  const groupKey = classifyAgentGroup(agent);
  const isUnread = agent.hasUnread || (agent.unreadCount ?? 0) > 0;

  useEffect(() => {
    return () => {
      if (longPressTimerRef.current) {
        clearTimeout(longPressTimerRef.current);
        longPressTimerRef.current = null;
      }
    };
  }, []);

  return (
    <div
      data-testid={`sidebar-agent-${agent.id}`}
      role="button"
      tabIndex={0}
      draggable={!isCompact}
      onDragStart={(e) => {
        e.stopPropagation();
        e.dataTransfer?.setData('text/plain', agent.id);
      }}
      onPointerEnter={(e) => {
        if (e.pointerType !== 'touch') onHoverPrefetch(agent.id);
      }}
      onPointerLeave={onCancelHoverPrefetch}
      onPointerDown={(e) => {
        if (e.pointerType !== 'touch') onPressPrefetch(agent);
      }}
      onClick={() => {
        if (longPressTimerRef.current) {
          clearTimeout(longPressTimerRef.current);
          longPressTimerRef.current = null;
        }
        if (longPressFiredRef.current) {
          longPressFiredRef.current = false;
          return;
        }
        onSelect(agent.id);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelect(agent.id);
        }
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        onContextMenuOpen(agent, e.clientX, e.clientY);
      }}
      onTouchStart={(e) => {
        if (longPressTimerRef.current) {
          clearTimeout(longPressTimerRef.current);
          longPressTimerRef.current = null;
        }
        longPressFiredRef.current = false;
        const touch = e.touches[0];
        if (!touch) return;
        const { clientX, clientY } = touch;
        longPressTimerRef.current = setTimeout(() => {
          longPressTimerRef.current = null;
          longPressFiredRef.current = true;
          onContextMenuOpen(agent, clientX, clientY);
        }, 450);
      }}
      onTouchEnd={() => {
        if (longPressTimerRef.current) {
          clearTimeout(longPressTimerRef.current);
          longPressTimerRef.current = null;
        }
      }}
      onTouchCancel={() => {
        if (longPressTimerRef.current) {
          clearTimeout(longPressTimerRef.current);
          longPressTimerRef.current = null;
        }
      }}
      onTouchMove={() => {
        if (longPressTimerRef.current) {
          clearTimeout(longPressTimerRef.current);
          longPressTimerRef.current = null;
        }
      }}
      className={`w-full max-w-[104px] mx-auto rounded-[14px] px-2 py-3 flex flex-col items-center justify-center gap-1.5 cursor-pointer transition-colors relative ${
        isSelected
          ? 'bg-[#1c1c1c14] dark:bg-white/10'
          : 'hover:bg-[#1c1c1c0a] dark:hover:bg-white/6'
      }`}
    >
      <div className="relative">
        <RokBotLivingAvatar
          id={agent.id}
          name={agent.name}
          avatarStyle={(agent as { avatarStyle?: string }).avatarStyle}
          avatarShape={(agent as { avatarShape?: string }).avatarShape}
          avatarColor={(agent as { avatarColor?: string }).avatarColor}
          avatarUrl={agent.avatarUrl}
          avatarDataUrl={agent.avatarDataUrl}
          avatarVersion={(agent as { avatarVersion?: string | number | null }).avatarVersion}
          isGroup={agent.isGroup}
          memberAgents={memberAgents}
          showRunningDot={false}
          showPendingDot={groupKey === 'pending'}
          livingState={groupKey === 'running' || agent.isRunning || agent.isComposingMessage ? 'working' : undefined}
          idleAnimated={false}
          dimmed={offline}
          size={tileSize}
          className="max-w-full h-auto"
        />
        {isMain && (
          <span
            data-testid={`sidebar-main-badge-${agent.id}`}
            title={bi('主要 Bot', 'Main Bot', lang)}
            className="absolute -top-0.5 -right-0.5 w-5 h-5 rounded-full bg-amber-400 text-[#0B0B0B] ring-2 ring-[var(--rok-surface-sidebar)] flex items-center justify-center shadow-sm"
          >
            <Star className="w-2.5 h-2.5 fill-current" />
          </span>
        )}
        {isUnread && groupKey !== 'running' && groupKey !== 'pending' && (
          <span
            data-testid={`sidebar-unread-dot-${agent.id}`}
            className="absolute bottom-0 right-0 w-2.5 h-2.5 rounded-full bg-[var(--rok-blue-accent)] ring-2 ring-[var(--rok-surface-sidebar)]"
          />
        )}
      </div>
      <span className="flex items-center justify-center gap-1 max-w-full px-1">
        <span className="text-[12.5px] font-normal text-[#141416] dark:text-[#F3F4F6] truncate text-center">
          {agent.name}
        </span>
      </span>
    </div>
  );
});
SidebarPinnedTile.displayName = 'SidebarPinnedTile';

interface SidebarAgentRowProps {
  agent: AgentSummary;
  groupKey: RosterGroupKey;
  isSelected: boolean;
  isMain: boolean;
  isCompact: boolean;
  offline: boolean;
  multiSelectMode: boolean;
  isBatchSelected: boolean;
  draftText: string | undefined;
  authorName: string | undefined;
  memberAgents: AgentSummary[];
  lang: import('@/lib/i18n').Lang;
  onSelect: (agentId: string) => void;
  onHoverPrefetch: (agentId: string) => void;
  onCancelHoverPrefetch: () => void;
  onPressPrefetch: (agent: AgentSummary) => void;
  onContextMenuOpen: (agent: AgentSummary, x: number, y: number) => void;
}

const SidebarAgentRow: React.FC<SidebarAgentRowProps> = React.memo(({
  agent,
  groupKey,
  isSelected,
  isMain,
  isCompact,
  offline,
  multiSelectMode,
  isBatchSelected,
  draftText,
  authorName,
  memberAgents,
  lang,
  onSelect,
  onHoverPrefetch,
  onCancelHoverPrefetch,
  onPressPrefetch,
  onContextMenuOpen,
}) => {
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressFiredRef = useRef(false);
  const isUnread =
    groupKey === 'unread' || agent.hasUnread || (agent.unreadCount ?? 0) > 0;

  useEffect(() => {
    return () => {
      if (longPressTimerRef.current) {
        clearTimeout(longPressTimerRef.current);
        longPressTimerRef.current = null;
      }
    };
  }, []);
  const preview = useMemo(
    () => renderPreviewText(agent, groupKey, draftText, authorName, lang),
    [agent, groupKey, draftText, authorName, lang],
  );

  return (
    <div
      data-testid={`sidebar-agent-${agent.id}`}
      role="button"
      tabIndex={0}
      draggable={!isCompact}
      onDragStart={(e) => {
        e.stopPropagation();
        e.dataTransfer?.setData('text/plain', agent.id);
      }}
      onPointerEnter={(e) => {
        if (e.pointerType !== 'touch') onHoverPrefetch(agent.id);
      }}
      onPointerLeave={onCancelHoverPrefetch}
      onPointerDown={(e) => {
        if (e.pointerType !== 'touch') onPressPrefetch(agent);
      }}
      onClick={() => {
        if (longPressTimerRef.current) {
          clearTimeout(longPressTimerRef.current);
          longPressTimerRef.current = null;
        }
        if (longPressFiredRef.current) {
          longPressFiredRef.current = false;
          return;
        }
        onSelect(agent.id);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelect(agent.id);
        }
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        onContextMenuOpen(agent, e.clientX, e.clientY);
      }}
      onTouchStart={(e) => {
        if (longPressTimerRef.current) {
          clearTimeout(longPressTimerRef.current);
          longPressTimerRef.current = null;
        }
        longPressFiredRef.current = false;
        const touch = e.touches[0];
        if (!touch) return;
        const { clientX, clientY } = touch;
        longPressTimerRef.current = setTimeout(() => {
          longPressTimerRef.current = null;
          longPressFiredRef.current = true;
          onContextMenuOpen(agent, clientX, clientY);
        }, 450);
      }}
      onTouchEnd={() => {
        if (longPressTimerRef.current) {
          clearTimeout(longPressTimerRef.current);
          longPressTimerRef.current = null;
        }
      }}
      onTouchCancel={() => {
        if (longPressTimerRef.current) {
          clearTimeout(longPressTimerRef.current);
          longPressTimerRef.current = null;
        }
      }}
      onTouchMove={() => {
        if (longPressTimerRef.current) {
          clearTimeout(longPressTimerRef.current);
          longPressTimerRef.current = null;
        }
      }}
      className={`rok-sidebar-row mx-1 px-2.5 py-2 rounded-[12px] flex items-center gap-2.5 cursor-pointer transition-colors ${
        isSelected
          ? 'bg-[#1c1c1c14] dark:bg-white/10'
          : 'hover:bg-[#1c1c1c0a] dark:hover:bg-white/6'
      }`}
    >
      {multiSelectMode && (
        <span
          data-testid={`sidebar-batch-checkbox-${agent.id}`}
          className="shrink-0 text-[var(--rok-blue-accent)]"
        >
          {isBatchSelected ? (
            <CheckSquare className="w-4 h-4" />
          ) : (
            <Square className="w-4 h-4 text-[var(--rok-text-muted)]" />
          )}
        </span>
      )}
      <div className="relative shrink-0">
        <RokBotLivingAvatar
          id={agent.id}
          name={agent.name}
          avatarStyle={(agent as { avatarStyle?: string }).avatarStyle}
          avatarShape={(agent as { avatarShape?: string }).avatarShape}
          avatarColor={(agent as { avatarColor?: string }).avatarColor}
          avatarUrl={agent.avatarUrl}
          avatarDataUrl={agent.avatarDataUrl}
          avatarVersion={(agent as { avatarVersion?: string | number | null }).avatarVersion}
          isGroup={agent.isGroup}
          memberAgents={memberAgents}
          showRunningDot={false}
          showPendingDot={groupKey === 'pending'}
          livingState={groupKey === 'running' || agent.isRunning || agent.isComposingMessage ? 'working' : undefined}
          idleAnimated={false}
          dimmed={offline}
          size={36}
        />
        {isMain && (
          <span
            data-testid={`sidebar-main-badge-${agent.id}`}
            title={bi('主要 Bot', 'Main Bot', lang)}
            className="absolute -top-0.5 -right-0.5 w-4 h-4 rounded-full bg-amber-400 text-[#0B0B0B] ring-2 ring-[var(--rok-surface-sidebar)] flex items-center justify-center"
          >
            <Star className="w-2.5 h-2.5 fill-current" />
          </span>
        )}
      </div>

      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="text-[13.5px] font-normal truncate text-[#141416] dark:text-[#F3F4F6]">
            {agent.name}
          </span>
        </div>
        <p className="flex items-center gap-1 min-w-0 text-[12px] leading-[17px] text-[#5A5E66] dark:text-[#A4A8B2] mt-0.5">
          {preview.draft && (
            <span
              data-testid="sidebar-preview-draft-badge"
              className="inline-flex items-center px-[5px] h-[16px] rounded-[5px] bg-[var(--rok-danger)]/10 text-[var(--rok-danger)] text-[10.5px] font-medium shrink-0"
            >
              {bi('草稿', 'Draft', lang)}
            </span>
          )}
          {preview.authorPrefix && (
            <span
              className={`shrink-0 max-w-[38%] truncate ${
                groupKey === 'pending' ? 'text-[var(--rok-warning)] font-medium' : ''
              }`}
            >
              {preview.authorPrefix}
            </span>
          )}
          {preview.mediaBadge && <PreviewMediaPill badge={preview.mediaBadge} lang={lang} />}
          {preview.toneTags.map((tone, idx) => (
            <span
              key={`${tone}-${idx}`}
              data-testid="sidebar-preview-tone-tag"
              className="inline-flex items-center px-[4.5px] h-[15px] rounded-[4px] bg-[#1c1c1c08] dark:bg-white/[0.07] text-[10.5px] italic text-[var(--rok-text-secondary)] shrink-0"
            >
              {tone}
            </span>
          ))}
          {preview.text && (
            <span className="truncate min-w-0 flex-1">
              <RichPreviewText text={preview.text} />
            </span>
          )}
        </p>
      </div>

      {groupKey === 'pending' && (
        <span className="w-2 h-2 rounded-full bg-[var(--rok-warning)] shrink-0" />
      )}
      {isUnread && groupKey !== 'pending' && groupKey !== 'running' && (
        <span
          data-testid={`sidebar-unread-dot-${agent.id}`}
          className="w-2 h-2 rounded-full bg-[#1084FE] shrink-0"
        />
      )}
    </div>
  );
});
SidebarAgentRow.displayName = 'SidebarAgentRow';

const SidebarCuaReadyDot = React.memo<{ isAdmin: boolean }>(({ isAdmin }) => {
  const cuaReady = useUiStore((s) => Boolean(s.cuaStatus?.enabled && !s.cuaStatus.emergencyStopped));
  if (!isAdmin || !cuaReady) return null;
  return (
    <span
      title="CUA Ready"
      className="absolute top-1.5 right-1.5 w-1.5 h-1.5 rounded-full bg-[var(--rok-success)]"
    />
  );
});
SidebarCuaReadyDot.displayName = 'SidebarCuaReadyDot';

const SidebarTraysButton = React.memo<{
  variant: 'rail' | 'header';
  lang: Lang;
  onOpen: () => void;
}>(({ variant, lang, onOpen }) => {
  const trayCount = useSessionStore((s) => s.trays.length);
  if (trayCount === 0) return null;
  if (variant === 'rail') {
    return (
      <button
        type="button"
        data-testid="sidebar-trays-btn"
        onClick={onOpen}
        title={bi('异常托盘中心', 'Failures & Trays', lang)}
        className="w-9 h-9 rounded-full bg-amber-500/15 text-amber-600 dark:text-amber-300 flex items-center justify-center cursor-pointer"
      >
        <AlertTriangle className="w-4 h-4" />
      </button>
    );
  }
  return (
    <button
      type="button"
      data-testid="sidebar-trays-btn"
      onClick={onOpen}
      aria-label={bi('异常与托盘通知', 'Failures & Trays', lang)}
      title={bi('异常与托盘通知', 'Failures & Trays', lang)}
      className="rok-titlebar-no-drag h-7 px-2 rounded-full bg-amber-500/15 hover:bg-amber-500/25 text-amber-700 dark:text-amber-300 flex items-center gap-1 text-[11px] font-semibold transition cursor-pointer"
    >
      <AlertTriangle className="w-3.5 h-3.5" />
      <span>{trayCount}</span>
    </button>
  );
});
SidebarTraysButton.displayName = 'SidebarTraysButton';

const SidebarUpdateAccountRow = React.memo<{
  lang: Lang;
  onClick: () => void;
}>(({ lang, onClick }) => {
  const visible = useUiStore((s) => Boolean(s.appUpdateNotice && !s.appUpdateNotice.dismissed));
  const isWebPlatform = useUiStore((s) => s.appUpdateNotice?.platform === 'web');
  if (!visible) return null;
  return (
    <button
      type="button"
      data-testid="sidebar-account-update-row"
      onClick={onClick}
      className="mx-1.5 my-1 px-2.5 py-2 w-[calc(100%-12px)] rounded-[10px] bg-[#E8F3FF] dark:bg-[#1084FE]/20 flex items-center justify-between gap-2 text-left cursor-pointer hover:opacity-95 transition"
    >
      <span className="text-[12.5px] font-semibold text-[#1084FE]">
        {bi('发现新版本', 'Update available', lang)}
      </span>
      <span className="h-6 px-2.5 rounded-full bg-[#1084FE] text-white text-[11px] font-semibold inline-flex items-center shrink-0">
        {!getDesktopBridge() && isWebPlatform
          ? bi('更新', 'Update', lang)
          : bi('安装', 'Install', lang)}
      </span>
    </button>
  );
});
SidebarUpdateAccountRow.displayName = 'SidebarUpdateAccountRow';

const SidebarUpdateDownloadButton = React.memo<{
  lang: Lang;
  onOpenUpdates: () => void;
}>(({ lang, onOpenUpdates }) => {
  const appUpdateNotice = useUiStore((s) => s.appUpdateNotice);
  if (!appUpdateNotice || appUpdateNotice.dismissed) return null;
  return (
    <button
      type="button"
      data-testid="sidebar-update-download-btn"
      onClick={onOpenUpdates}
      aria-label={bi(
        `发现新版本 v${appUpdateNotice.versionName}`,
        `Update v${appUpdateNotice.versionName} available`,
        lang,
      )}
      title={bi(
        `发现新版本 v${appUpdateNotice.versionName} · 点击下载更新`,
        `Update v${appUpdateNotice.versionName} available · Click to update`,
        lang,
      )}
      className="w-7 h-7 rounded-full bg-[#1084FE] hover:bg-[#0B73E0] text-white flex items-center justify-center shadow-sm transition cursor-pointer shrink-0"
    >
      <ArrowDownToLine className="w-3.5 h-3.5" />
    </button>
  );
});
SidebarUpdateDownloadButton.displayName = 'SidebarUpdateDownloadButton';

const SidebarInner: React.FC<{ isCompact?: boolean }> = ({ isCompact = false }) => {
  const lang = useSessionStore((s) => s.lang);
  const profile = useSessionStore((s) => s.profile);
  const accounts = useSessionStore((s) => s.accounts);
  const activeAccount = useSessionStore((s) => s.activeAccount);
  const switchAccount = useSessionStore((s) => s.switchAccount);
  const refreshHostContext = useSessionStore((s) => s.refreshHostContext);
  const hostSettings = useSessionStore((s) => s.hostSettings);
  const updateHostSettings = useSessionStore((s) => s.updateHostSettings);
  const needsModel = useSessionStore((s) => s.needsModel);
  const unreadNotificationCount = useSessionStore((s) => s.unreadNotificationCount);

  const agents = useRosterStore((s) => s.agents);
  const selectedAgentId = useRosterStore((s) => s.selectedAgentId);
  const collapsedSections = useRosterStore((s) => s.collapsedSections);
  const draftPreviews = useRosterStore((s) => s.draftPreviews);
  const offline = useRosterStore((s) => s.offline);
  const snapshotStale = useRosterStore((s) => s.snapshotStale);
  const sidebarFilter = useRosterStore((s) => s.sidebarFilter);
  const setSidebarFilter = useRosterStore((s) => s.setSidebarFilter);
  const listArrangement = useRosterStore((s) => s.listArrangement);
  const setListArrangement = useRosterStore((s) => s.setListArrangement);
  const toggleListArrangement = useRosterStore((s) => s.toggleListArrangement);
  const markAllAgentsRead = useRosterStore((s) => s.markAllAgentsRead);
  const upsertAgent = useRosterStore((s) => s.upsertAgent);
  const selectAgent = useRosterStore((s) => s.selectAgent);
  const toggleSection = useRosterStore((s) => s.toggleSection);
  const toggleCustomSection = useRosterStore((s) => s.toggleCustomSection);
  const pruneCustomSectionCollapse = useRosterStore((s) => s.pruneCustomSectionCollapse);
  const togglePin = useRosterStore((s) => s.togglePin);
  const loadAgents = useRosterStore((s) => s.loadAgents);
  const deleteAgents = useRosterStore((s) => s.deleteAgents);
  const isAdmin = isAdminAccount(activeAccount);

  const openSettings = useUiStore((s) => s.openSettings);
  const setChangelogOpen = useUiStore((s) => s.setChangelogOpen);
  const setRoute = useUiStore((s) => s.setRoute);
  const openConnectors = useUiStore((s) => s.openConnectors);
  const workspaceMode = useUiStore((s) => s.workspaceMode);
  const openWorkbenchTab = useUiStore((s) => s.openWorkbenchTab);
  const closeWorkbench = useUiStore((s) => s.closeWorkbench);
  const setAccountSwitcherOpen = useUiStore((s) => s.setAccountSwitcherOpen);
  const setNewBotOpen = useUiStore((s) => s.setNewBotOpen);
  const setNewGroupOpen = useUiStore((s) => s.setNewGroupOpen);
  const setSearchOpen = useUiStore((s) => s.setSearchOpen);
  const setNotificationsOpen = useUiStore((s) => s.setNotificationsOpen);
  const sidebarCollapsed = useUiStore((s) => s.sidebarCollapsed);
  const toggleSidebarCollapsed = useUiStore((s) => s.toggleSidebarCollapsed);
  const hiddenDrawerOpen = useUiStore((s) => s.hiddenDrawerOpen);
  const setHiddenDrawerOpen = useUiStore((s) => s.setHiddenDrawerOpen);
  const setTraysOpen = useUiStore((s) => s.setTraysOpen);
  const setTasksHubOpen = useUiStore((s) => s.setTasksHubOpen);
  const { runtime: pluginRuntime } = usePluginRuntime(undefined, { trackLoading: false });
  const workbenchTabs = pluginRuntime?.workbenchTabs ?? [];
  const pushToast = useUiStore((s) => s.pushToast);
  const handleOpenTrays = useCallback(() => setTraysOpen(true), [setTraysOpen]);
  const handleOpenUpdates = useCallback(() => openSettings('updates'), [openSettings]);
  const handleOpenUpdateFromMenu = useCallback(() => {
    setAccountMenuOpen(false);
    openSettings('updates');
  }, [openSettings]);

  // Collapsed-rail gaze: only the nearest avatar's eyes track the pointer.
  const railAvatarElsRef = useRef<Record<string, HTMLDivElement | null>>({});
  const railGazeRafRef = useRef<number | null>(null);
  const railGazePendingRef = useRef<{ x: number; y: number } | null>(null);
  const [railGaze, setRailGaze] = useState<Record<string, { x: number; y: number }>>({});
  // Rail hover/focus preview: show the bot's last message snippet next to its avatar.
  const [railHover, setRailHover] = useState<{
    agentId: string;
    top: number;
    name: string;
    preview: string;
  } | null>(null);

  const resetRailGaze = useCallback(() => {
    railGazePendingRef.current = null;
    if (railGazeRafRef.current != null) {
      window.cancelAnimationFrame(railGazeRafRef.current);
      railGazeRafRef.current = null;
    }
    setRailGaze((prev) => (Object.keys(prev).length === 0 ? prev : {}));
  }, []);

  const handleRailPointerMove = useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      if (
        typeof window !== 'undefined' &&
        window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches
      ) {
        resetRailGaze();
        return;
      }
      railGazePendingRef.current = { x: e.clientX, y: e.clientY };
      if (railGazeRafRef.current != null) return;
      railGazeRafRef.current = window.requestAnimationFrame(() => {
        railGazeRafRef.current = null;
        const pt = railGazePendingRef.current;
        if (!pt) return;
        // Only the avatar closest to the pointer reacts; every other bot stays neutral.
        let nearestId: string | null = null;
        let nearestDist = Number.POSITIVE_INFINITY;
        let nearestDx = 0;
        let nearestDy = 0;
        for (const [id, el] of Object.entries(railAvatarElsRef.current)) {
          if (!el) continue;
          const r = el.getBoundingClientRect();
          const dx = pt.x - (r.left + r.width / 2);
          const dy = pt.y - (r.top + r.height / 2);
          const dist = Math.hypot(dx, dy);
          if (dist < nearestDist) {
            nearestDist = dist;
            nearestId = id;
            nearestDx = dx;
            nearestDy = dy;
          }
        }
        setRailGaze((prev) => {
          const next: Record<string, { x: number; y: number }> = {};
          // Proximity: far-away pointer (outside the rail column) -> nobody reacts.
          if (nearestId && nearestDist <= 90) {
            const d = nearestDist || 1;
            const reach = Math.min(1, nearestDist / 60);
            next[nearestId] = {
              x: Math.round((nearestDx / d) * reach * 100) / 100,
              y: Math.round((nearestDy / d) * reach * 100) / 100,
            };
          }
          const prevKeys = Object.keys(prev);
          const nextKeys = Object.keys(next);
          if (prevKeys.length === nextKeys.length) {
            if (nextKeys.length === 0) return prev;
            const k = nextKeys[0]!;
            const a = prev[k];
            const b = next[k]!;
            if (a && Math.abs(a.x - b.x) <= 0.01 && Math.abs(a.y - b.y) <= 0.01) return prev;
          }
          return next;
        });
      });
    },
    [resetRailGaze],
  );

  useEffect(() => {
    if (!sidebarCollapsed || isCompact) {
      resetRailGaze();
      setRailHover(null);
    }
  }, [sidebarCollapsed, isCompact, resetRailGaze]);

  useEffect(
    () => () => {
      railGazePendingRef.current = null;
      if (railGazeRafRef.current != null) {
        window.cancelAnimationFrame(railGazeRafRef.current);
        railGazeRafRef.current = null;
      }
    },
    [],
  );

  const isGrouped = listArrangement === 'lastMessage';
  const handleToggleArrangement = () => {
    const next = toggleListArrangement();
    pushToast(
      next === 'lastMessage'
        ? bi(
            '会话列表：待处理 → 进行中 → 未读 → 已读，按最后消息排序',
            'Chat list: Needs attention → In progress → Unread → Read, sorted by last message',
            lang,
          )
        : bi('会话列表：默认 BOT 分组', 'Chat list: Default Bot groups', lang),
      'info',
    );
  };

  const [newMenuOpen, setNewMenuOpen] = useState(false);
  const newMenuContainerRef = useRef<HTMLDivElement>(null);
  const [outboxOpen, setOutboxOpen] = useState(false);
  const outboxContainerRef = useRef<HTMLDivElement>(null);
  const outboxItems = useOutboxStore((s) => s.items);
  const pendingRetries = useOutboxStore((s) => s.items.length ? s.pendingKeys : undefined);
  const failedOutboxItems = useMemo(
    () =>
      outboxItems.filter(
        (item) => !pendingRetries?.has(promptKey(item.agentId, item.clientNonce)) &&
          (Boolean(item.permanentError) || item.attempts > 1 || Boolean(item.lastError)),
      ),
    [outboxItems, pendingRetries],
  );
  const [filterOpen, setFilterOpen] = useState(false);
  const [menuAgent, setMenuAgent] = useState<{ agent: AgentSummary; x: number; y: number } | null>(
    null,
  );
  const [bellMenu, setBellMenu] = useState<{ x: number; y: number } | null>(null);
  const [menuClosing, setMenuClosing] = useState(false);
  const menuCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoverPrefetchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoverSuggestionPrefetchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (hoverPrefetchTimerRef.current) {
        clearTimeout(hoverPrefetchTimerRef.current);
        hoverPrefetchTimerRef.current = null;
      }
      if (hoverSuggestionPrefetchTimerRef.current) {
        clearTimeout(hoverSuggestionPrefetchTimerRef.current);
        hoverSuggestionPrefetchTimerRef.current = null;
      }
    };
  }, []);

  const scheduleHoverPrefetch = useCallback(
    (agentId: string) => {
      if (hoverPrefetchTimerRef.current) {
        clearTimeout(hoverPrefetchTimerRef.current);
        hoverPrefetchTimerRef.current = null;
      }
      if (hoverSuggestionPrefetchTimerRef.current) {
        clearTimeout(hoverSuggestionPrefetchTimerRef.current);
        hoverSuggestionPrefetchTimerRef.current = null;
      }
      if (!agentId || agentId === selectedAgentId) return;
      hoverPrefetchTimerRef.current = setTimeout(() => {
        hoverPrefetchTimerRef.current = null;
        void useChatStore.getState().prefetchChat(agentId);
      }, 90);
      hoverSuggestionPrefetchTimerRef.current = setTimeout(() => {
        hoverSuggestionPrefetchTimerRef.current = null;
        const target = useRosterStore.getState().agents.find((a) => a.id === agentId);
        if (!target || target.isRunning || target.isComposingMessage) return;
        const activitySig = target.lastMessageAt ?? target.updatedAt ?? '';
        if (!activitySig) return;
        prefetchAgentSuggestions({
          agentId,
          activitySig,
          lang: useSessionStore.getState().lang,
          isBusy: Boolean(target.isRunning || target.isComposingMessage),
        });
      }, 320);
    },
    [selectedAgentId],
  );

  const cancelHoverPrefetch = useCallback(() => {
    if (hoverPrefetchTimerRef.current) {
      clearTimeout(hoverPrefetchTimerRef.current);
      hoverPrefetchTimerRef.current = null;
    }
    if (hoverSuggestionPrefetchTimerRef.current) {
      clearTimeout(hoverSuggestionPrefetchTimerRef.current);
      hoverSuggestionPrefetchTimerRef.current = null;
    }
  }, []);

  const eagerPrefetchOnPress = useCallback((target: AgentSummary) => {
    cancelHoverPrefetch();
    useChatStore.getState().primeFromCache(target.id, target);
    void useChatStore.getState().prefetchChat(target.id);
    if (!target.isRunning && !target.isComposingMessage) {
      const activitySig = target.lastMessageAt ?? target.updatedAt ?? '';
      if (activitySig) {
        prefetchAgentSuggestions({
          agentId: target.id,
          activitySig,
          lang: useSessionStore.getState().lang,
          isBusy: false,
        });
      }
    }
  }, [cancelHoverPrefetch]);
  const contextMenuRef = useRef<HTMLDivElement>(null);
  const contextMenuTriggerRef = useRef<HTMLElement | null>(null);
  const [menuPos, setMenuPos] = useState<{ left: number; top: number }>({ left: 8, top: 8 });
  const [moveGroupOpen, setMoveGroupOpen] = useState(false);
  const [confirmDeleteAgent, setConfirmDeleteAgent] = useState<AgentSummary | null>(null);
  const confirmDeleteDialogRef = useRef<HTMLDivElement>(null);
  const confirmDeleteCancelBtnRef = useRef<HTMLButtonElement>(null);
  const confirmDeleteTriggerRef = useRef<HTMLElement | null>(null);
  const wasConfirmDeleteOpenRef = useRef(false);
  const [newSectionOpen, setNewSectionOpen] = useState(false);
  const newSectionInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!newSectionOpen) return;
    const raf = requestAnimationFrame(() => {
      focusInputElement(newSectionInputRef.current);
    });
    return () => cancelAnimationFrame(raf);
  }, [newSectionOpen]);
  const [newSectionName, setNewSectionName] = useState('');
  const [newSectionAgentIds, setNewSectionAgentIds] = useState<string[]>([]);
  const [savingSection, setSavingSection] = useState(false);
  const [editingSectionId, setEditingSectionId] = useState<string | null>(null);
  const [editingSectionName, setEditingSectionName] = useState('');
  const [sectionMenuId, setSectionMenuId] = useState<string | null>(null);
  // Section drag-and-drop reordering state (custom sidebar sections)
  const [draggingSectionId, setDraggingSectionId] = useState<string | null>(null);
  const [sectionDropHint, setSectionDropHint] = useState<{ id: string; pos: 'before' | 'after' } | null>(null);
  const sectionMenuRef = useRef<HTMLDivElement | null>(null);
  const sidebarListRef = useRef<HTMLDivElement | null>(null);
  const [sectionMenuPlacement, setSectionMenuPlacement] = useState<Record<string, 'up' | 'down'>>({});

  useEffect(() => {
    if (!sectionMenuId) return;
    const onPointerDown = (ev: MouseEvent) => {
      if (sectionMenuRef.current && ev.target instanceof Node && !sectionMenuRef.current.contains(ev.target)) {
        setSectionMenuId(null);
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setSectionMenuId(null);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [sectionMenuId]);
  useLayoutEffect(() => {
    if (!sectionMenuId) return;
    const menuEl = sectionMenuRef.current;
    const containerEl = sidebarListRef.current;
    if (!menuEl || !containerEl) return;
    const anchorEl = menuEl.parentElement;
    if (!anchorEl) return;
    const a = anchorEl.getBoundingClientRect();
    const c = containerEl.getBoundingClientRect();
    const placement = resolvePopoverPlacement({
      anchorTop: a.top,
      anchorBottom: a.bottom,
      containerTop: c.top,
      containerBottom: c.bottom,
      menuHeight: menuEl.getBoundingClientRect().height,
    });
    setSectionMenuPlacement((prev) => (prev[sectionMenuId] === placement ? prev : { ...prev, [sectionMenuId]: placement }));
  }, [sectionMenuId]);
  const [editBotsSection, setEditBotsSection] = useState<SidebarSection | null>(null);
  const [editBotsAgentIds, setEditBotsAgentIds] = useState<string[]>([]);
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const [switchingAccountId, setSwitchingAccountId] = useState<string | null>(null);
  const [pendingDropOver, setPendingDropOver] = useState(false);
  const [pinnedDropOver, setPinnedDropOver] = useState(false);
  const [multiSelectMode, setMultiSelectMode] = useState(false);
  const [selectedBatchIds, setSelectedBatchIds] = useState<string[]>([]);
  const [batchBusy, setBatchBusy] = useState(false);
  const pinnedIds = hostSettings.pinnedAgentIds ?? [];
  const sidebarSections: SidebarSection[] = hostSettings.sidebarSections ?? [];
  const mainAgentId = hostSettings.mainAgentId ?? null;
  const hiddenAgents = useMemo(() => agents.filter((a) => a.isHiddenFromSidebar), [agents]);
  const visibleAgents = useMemo(() => agents.filter((a) => !a.isHiddenFromSidebar), [agents]);
  const unreadBotCount = useMemo(
    () =>
      agents.filter((a) => {
        if (a.isHiddenFromSidebar) return false;
        const g = classifyAgentGroup(a);
        return g === 'unread' || g === 'pending';
      }).length,
    [agents],
  );
  const [framelessMacState, setFramelessMacState] = useState<boolean>(() => isMacDesktopFrameless());
  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge?.window) return;
    void bridge.window.getState?.()?.then((s) => setFramelessMacState(isMacDesktopFrameless(s)));
    const unsub = bridge.window.onWindowStateChanged?.((s) => {
      setFramelessMacState(isMacDesktopFrameless(s));
    });
    return () => {
      unsub?.();
    };
  }, []);
  const framelessMac = framelessMacState;

  const toggleBatchId = useCallback((id: string) => {
    setSelectedBatchIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }, []);

  const isAgentMain = useCallback(
    (agent: AgentSummary) =>
      Boolean((agent as { isMain?: boolean }).isMain) || (Boolean(mainAgentId) && agent.id === mainAgentId),
    [mainAgentId],
  );

  const handleBatchPin = async () => {
    if (selectedBatchIds.length === 0 || batchBusy) return;
    setBatchBusy(true);
    try {
      for (const id of selectedBatchIds) {
        if (!pinnedIds.includes(id)) {
          await togglePin(id);
        }
      }
      pushToast(bi(`已置顶 ${selectedBatchIds.length} 个 Bot`, `Pinned ${selectedBatchIds.length} bots`, lang), 'success');
      setMultiSelectMode(false);
      setSelectedBatchIds([]);
    } finally {
      setBatchBusy(false);
    }
  };

  const handleBatchHide = async () => {
    if (selectedBatchIds.length === 0 || batchBusy) return;
    setBatchBusy(true);
    try {
      await Promise.all(selectedBatchIds.map((id) => api.setAgentHiddenFromSidebar(id, true)));
      await loadAgents();
      pushToast(bi(`已隐藏 ${selectedBatchIds.length} 个 Bot`, `Hidden ${selectedBatchIds.length} bots`, lang), 'info');
      setMultiSelectMode(false);
      setSelectedBatchIds([]);
    } finally {
      setBatchBusy(false);
    }
  };

  const handleBatchDelete = async () => {
    if (selectedBatchIds.length === 0 || batchBusy) return;
    const visibleSelectedIds = getVisibleBatchAgentIds();
    if (visibleSelectedIds.length === 0) {
      setSelectedBatchIds([]);
      return;
    }
    if (visibleSelectedIds.length !== selectedBatchIds.length) {
      setSelectedBatchIds(visibleSelectedIds);
    }
    setBatchBusy(true);
    try {
      await deleteAgents(visibleSelectedIds);
      pushToast(bi(`已删除 ${visibleSelectedIds.length} 个 Bot`, `Deleted ${visibleSelectedIds.length} bots`, lang), 'success');
      setMultiSelectMode(false);
      setSelectedBatchIds([]);
    } finally {
      setBatchBusy(false);
    }
  };

  const openContextMenu = useCallback(
    (agent: AgentSummary, x: number, y: number, triggerEl?: HTMLElement | null) => {
      if (menuCloseTimerRef.current) {
        clearTimeout(menuCloseTimerRef.current);
        menuCloseTimerRef.current = null;
      }
      contextMenuTriggerRef.current =
        triggerEl ??
        (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null);
      setMenuClosing(false);
      setMoveGroupOpen(false);
      setBellMenu(null);
      const vw = typeof window !== 'undefined' ? window.innerWidth : 400;
      const vh = typeof window !== 'undefined' ? window.innerHeight : 600;
      setMenuPos({
        left: Math.max(8, Math.min(x, vw - 204)),
        top: Math.max(8, Math.min(y, vh - 248)),
      });
      setMenuAgent({ agent, x, y });
    },
    [],
  );

  const closeContextMenu = useCallback((immediate = false, restoreFocus = false) => {
    if (menuCloseTimerRef.current) {
      clearTimeout(menuCloseTimerRef.current);
      menuCloseTimerRef.current = null;
    }
    const trigger = contextMenuTriggerRef.current;
    if (trigger && !trigger.isConnected) {
      contextMenuTriggerRef.current = null;
    } else if (restoreFocus && trigger && trigger.isConnected) {
      trigger.focus();
    }
    if (immediate) {
      setMenuClosing(false);
      setMenuAgent(null);
      return;
    }
    setMenuClosing(true);
    menuCloseTimerRef.current = setTimeout(() => {
      menuCloseTimerRef.current = null;
      setMenuClosing(false);
      setMenuAgent(null);
    }, 130);
  }, []);

  useEffect(() => {
    return () => {
      if (menuCloseTimerRef.current) clearTimeout(menuCloseTimerRef.current);
    };
  }, []);

  // Click-outside + Escape handling for desktop '+' dropdown
  useEffect(() => {
    if (!newMenuOpen || isCompact) return;
    const onPointerDown = (e: MouseEvent) => {
      const container = newMenuContainerRef.current;
      if (container && !container.contains(e.target as Node)) {
        setNewMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setNewMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [newMenuOpen, isCompact]);

  // Click-outside + Escape handling for failed outbox popover
  useEffect(() => {
    if (!outboxOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const container = outboxContainerRef.current;
      if (container && !container.contains(e.target as Node)) {
        setOutboxOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOutboxOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [outboxOpen]);

  const prevSidebarLayoutRef = useRef({ sidebarCollapsed, isCompact });
  useEffect(() => {
    const prev = prevSidebarLayoutRef.current;
    prevSidebarLayoutRef.current = { sidebarCollapsed, isCompact };
    if (prev.sidebarCollapsed === sidebarCollapsed && prev.isCompact === isCompact) return;
    if (contextMenuTriggerRef.current && !contextMenuTriggerRef.current.isConnected) {
      contextMenuTriggerRef.current = null;
    }
    if (confirmDeleteTriggerRef.current && !confirmDeleteTriggerRef.current.isConnected) {
      confirmDeleteTriggerRef.current = null;
    }
  }, [sidebarCollapsed, isCompact]);

  // Focus management, Escape close (with focus restore), Tab trap, and Arrow nav for row context menu
  useEffect(() => {
    if (!menuAgent || menuClosing) return;
    const getLiveMenu = () => {
      const el = contextMenuRef.current;
      return el && el.isConnected ? el : null;
    };
    const getItems = (menuEl: HTMLDivElement | null) =>
      menuEl
        ? Array.from(
            menuEl.querySelectorAll<HTMLElement>(
              'button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
            ),
          )
        : [];
    const initialMenu = getLiveMenu();
    if (initialMenu && !initialMenu.contains(document.activeElement)) {
      getItems(initialMenu)[0]?.focus();
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeContextMenu(false, true);
        return;
      }
      const menuEl = getLiveMenu();
      if (!menuEl) return;
      const items = getItems(menuEl);
      if (items.length === 0) return;
      const activeIdx = items.indexOf(document.activeElement as HTMLElement);
      if (e.key === 'Tab') {
        e.preventDefault();
        const nextIdx =
          activeIdx === -1
            ? e.shiftKey
              ? items.length - 1
              : 0
            : (activeIdx + (e.shiftKey ? -1 : 1) + items.length) % items.length;
        items[nextIdx]?.focus();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        const nextIdx = activeIdx === -1 ? 0 : (activeIdx + 1) % items.length;
        items[nextIdx]?.focus();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        const nextIdx =
          activeIdx === -1 ? items.length - 1 : (activeIdx - 1 + items.length) % items.length;
        items[nextIdx]?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [menuAgent, menuClosing, closeContextMenu, sidebarCollapsed, isCompact]);

  // Focus management, Escape cancel, Tab trap, and focus restore for delete confirmation dialog
  useEffect(() => {
    if (confirmDeleteAgent) {
      if (!wasConfirmDeleteOpenRef.current) {
        if (!confirmDeleteTriggerRef.current && document.activeElement instanceof HTMLElement) {
          confirmDeleteTriggerRef.current = document.activeElement;
        }
        wasConfirmDeleteOpenRef.current = true;
      }
      const dialogEl =
        confirmDeleteDialogRef.current && confirmDeleteDialogRef.current.isConnected
          ? confirmDeleteDialogRef.current
          : null;
      const cancelBtn =
        confirmDeleteCancelBtnRef.current && confirmDeleteCancelBtnRef.current.isConnected
          ? confirmDeleteCancelBtnRef.current
          : null;
      if (cancelBtn) {
        cancelBtn.focus();
      } else if (dialogEl) {
        dialogEl.focus();
      }
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          setConfirmDeleteAgent(null);
          return;
        }
        const liveDialog = confirmDeleteDialogRef.current;
        if (e.key === 'Tab' && liveDialog && liveDialog.isConnected) {
          const focusables = Array.from(
            liveDialog.querySelectorAll<HTMLElement>(
              'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
            ),
          );
          if (focusables.length === 0) {
            e.preventDefault();
            liveDialog.focus();
            return;
          }
          const first = focusables[0]!;
          const last = focusables[focusables.length - 1]!;
          const active = document.activeElement;
          if (!liveDialog.contains(active)) {
            e.preventDefault();
            (e.shiftKey ? last : first).focus();
          } else if (e.shiftKey && active === first) {
            e.preventDefault();
            last.focus();
          } else if (!e.shiftKey && active === last) {
            e.preventDefault();
            first.focus();
          }
        }
      };
      window.addEventListener('keydown', onKeyDown, true);
      return () => window.removeEventListener('keydown', onKeyDown, true);
    }
    if (wasConfirmDeleteOpenRef.current) {
      wasConfirmDeleteOpenRef.current = false;
      const trigger = confirmDeleteTriggerRef.current;
      confirmDeleteTriggerRef.current = null;
      if (trigger && trigger.isConnected) {
        trigger.focus();
      }
    }
    return undefined;
  }, [confirmDeleteAgent, sidebarCollapsed, isCompact]);

  useEffect(() => {
    if (!bellMenu) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setBellMenu(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [bellMenu]);

  // Clamp context menu within viewport (accounting for expanded Move to Group submenu)
  useLayoutEffect(() => {
    if (!menuAgent) return;
    const vw = typeof window !== 'undefined' ? window.innerWidth : 400;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 600;
    const el = contextMenuRef.current;
    const estimatedSubmenuH = moveGroupOpen
      ? Math.min(200, 44 + sidebarSections.length * 34)
      : 0;
    const menuW = el && el.offsetWidth > 0 ? el.offsetWidth : 196;
    const menuH =
      el && el.offsetHeight > 0 ? el.offsetHeight : 240 + estimatedSubmenuH;
    setMenuPos({
      left: Math.max(8, Math.min(menuAgent.x, vw - menuW - 8)),
      top: Math.max(8, Math.min(menuAgent.y, vh - menuH - 8)),
    });
  }, [menuAgent, moveGroupOpen, sidebarSections.length, sidebarCollapsed, isCompact]);

  const agentMap = useMemo(() => {
    const m = new Map<string, AgentSummary>();
    for (const a of agents) m.set(a.id, a);
    return m;
  }, [agents]);

  const groupMembersByAgentId = useMemo(() => {
    const m = new Map<string, AgentSummary[]>();
    for (const a of agents) {
      if (!a.isGroup) continue;
      const members = (a.memberIds ?? [])
        .map((id) => agentMap.get(id))
        .filter((x): x is AgentSummary => Boolean(x));
      m.set(a.id, members.length > 0 ? members : EMPTY_MEMBER_AGENTS);
    }
    return m;
  }, [agents, agentMap]);

  const selectedBatchIdSet = useMemo(() => new Set(selectedBatchIds), [selectedBatchIds]);

  const handleRowSelect = useCallback(
    (agentId: string) => {
      if (multiSelectMode) {
        toggleBatchId(agentId);
        return;
      }
      selectAgent(agentId);
      requestComposerFocus();
    },
    [multiSelectMode, selectAgent, toggleBatchId],
  );

  const pinnedAgents = useMemo(
    () => selectPinnedAgentsForSidebar(agents, pinnedIds, sidebarFilter),
    [agents, pinnedIds, sidebarFilter],
  );

  const grouped = useMemo(
    () =>
      isGrouped
        ? groupAgentsForSidebar(agents, pinnedIds, sidebarFilter)
        : { pending: [], running: [], unread: [], read: [] },
    [isGrouped, agents, pinnedIds, sidebarFilter],
  );

  const officialSections = useMemo(
    () =>
      !isGrouped
        ? buildOfficialBotSections(agents, pinnedIds, sidebarSections, sidebarFilter)
        : { pinned: [], custom: [], others: [] },
    [isGrouped, agents, pinnedIds, sidebarSections, sidebarFilter],
  );
  const pinnedIdSet = useMemo(
    () => new Set(pinnedAgents.map((a) => a.id)),
    [pinnedAgents],
  );

  const totalVisible = isGrouped
    ? grouped.pending.length + grouped.running.length + grouped.unread.length + grouped.read.length
    : pinnedAgents.length +
      officialSections.custom.reduce((sum, s) => sum + s.items.length, 0) +
      officialSections.others.length;

  const expandSectionsForAgentIds = useCallback(
    (targetIds: string[]) => {
      if (targetIds.length === 0) return;
      const idSet = new Set(targetIds);
      const unpinnedTargets = agents.filter(
        (a) => idSet.has(a.id) && !a.isHiddenFromSidebar && !pinnedIds.includes(a.id),
      );
      if (unpinnedTargets.length === 0) return;
      if (isGrouped) {
        const groupsToExpand = new Set<RosterGroupKey>();
        for (const agent of unpinnedTargets) {
          const gKey = classifyAgentGroup(agent);
          if (collapsedSections[gKey]) groupsToExpand.add(gKey);
        }
        for (const gKey of groupsToExpand) {
          toggleSection(gKey);
        }
        return;
      }
      const unpinnedIdSet = new Set(unpinnedTargets.map((a) => a.id));
      const inCustom = new Set<string>();
      for (const section of sidebarSections) {
        const memberIds = section.agentIds ?? [];
        const matches = memberIds.some((id) => unpinnedIdSet.has(id));
        if (!matches) continue;
        for (const id of memberIds) {
          if (unpinnedIdSet.has(id)) inCustom.add(id);
        }
        const hostCollapsed =
          Boolean(section.collapsed) ||
          Boolean(hostSettings.collapsedSectionIds?.includes(section.id));
        const secCollapsed = collapsedSections.custom?.[section.id] ?? hostCollapsed;
        if (secCollapsed) {
          toggleCustomSection(section.id, true);
        }
      }
      const hasOthers = unpinnedTargets.some((a) => !inCustom.has(a.id));
      if (hasOthers && collapsedSections.custom?.['__others__']) {
        toggleCustomSection('__others__', true);
      }
    },
    [
      agents,
      collapsedSections,
      hostSettings.collapsedSectionIds,
      isGrouped,
      pinnedIds,
      sidebarSections,
      toggleCustomSection,
      toggleSection,
    ],
  );

  const getVisibleBatchAgentIds = useCallback(() => {
    const visibleIds = new Set<string>();
    for (const a of pinnedAgents) visibleIds.add(a.id);
    if (isGrouped) {
      for (const gKey of ['pending', 'running', 'unread', 'read'] as RosterGroupKey[]) {
        if (collapsedSections[gKey]) continue;
        for (const a of grouped[gKey]) {
          if (!pinnedIdSet.has(a.id)) visibleIds.add(a.id);
        }
      }
    } else {
      for (const { section, items } of officialSections.custom) {
        const hostCollapsed =
          Boolean(section.collapsed) ||
          Boolean(hostSettings.collapsedSectionIds?.includes(section.id));
        const secCollapsed = collapsedSections.custom?.[section.id] ?? hostCollapsed;
        if (secCollapsed) continue;
        for (const a of items) visibleIds.add(a.id);
      }
      if (!collapsedSections.custom?.['__others__']) {
        for (const a of officialSections.others) visibleIds.add(a.id);
      }
    }
    return selectedBatchIds.filter((id) => visibleIds.has(id));
  }, [
    collapsedSections,
    grouped,
    hostSettings.collapsedSectionIds,
    isGrouped,
    officialSections,
    pinnedAgents,
    pinnedIdSet,
    selectedBatchIds,
  ]);

  const openNewSectionModal = (initialAgentIds: string[] = []) => {
    setNewSectionName('');
    setNewSectionAgentIds(initialAgentIds);
    setNewSectionOpen(true);
  };

  const handleCreateSection = async (e: React.FormEvent) => {
    e.preventDefault();
    const title = newSectionName.trim().slice(0, MAX_SECTION_TITLE_LEN);
    if (!title) return;
    setSavingSection(true);
    try {
      const nextSection: SidebarSection = {
        id: `sec-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        name: title,
        title,
        agentIds: newSectionAgentIds,
        collapsed: false,
      };
      const nextSections = [...sidebarSections, nextSection];
      await updateHostSettings({ sidebarSections: nextSections });
      if (listArrangement !== 'official') {
        setListArrangement('official');
      }
      setNewSectionOpen(false);
      setNewSectionName('');
      setNewSectionAgentIds([]);
      pushToast(bi(`已创建分组「${title}」`, `Created section "${title}"`, lang), 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('创建分组失败', 'Failed to create section', lang), 'danger');
    } finally {
      setSavingSection(false);
    }
  };

  const handleRenameSection = async (sectionId: string) => {
    const title = editingSectionName.trim().slice(0, MAX_SECTION_TITLE_LEN);
    setEditingSectionId(null);
    if (!title) return;
    const nextSections = sidebarSections.map((s) =>
      s.id === sectionId ? { ...s, name: title, title } : s,
    );
    try {
      await updateHostSettings({ sidebarSections: nextSections });
      pushToast(bi('分组已重命名', 'Section renamed', lang), 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('重命名失败', 'Rename failed', lang), 'danger');
    }
  };

  const handleDeleteSection = async (section: SidebarSection) => {
    const nextSections = sidebarSections.filter((s) => s.id !== section.id);
    setSectionMenuId(null);
    try {
      await updateHostSettings({ sidebarSections: nextSections });
      pruneCustomSectionCollapse(section.id);
      pushToast(
        bi(`已删除分组「${section.name || section.title || ''}」`, `Deleted section`, lang),
        'info',
      );
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('删除失败', 'Delete failed', lang), 'danger');
    }
  };

  const handleMoveSection = async (sectionId: string, direction: 'up' | 'down') => {
    const idx = sidebarSections.findIndex((s) => s.id === sectionId);
    if (idx === -1) return;
    const targetIdx = direction === 'up' ? idx - 1 : idx + 1;
    if (targetIdx < 0 || targetIdx >= sidebarSections.length) return;
    const nextSections = [...sidebarSections];
    const [moved] = nextSections.splice(idx, 1);
    nextSections.splice(targetIdx, 0, moved!);
    setSectionMenuId(null);
    try {
      await updateHostSettings({ sidebarSections: nextSections });
      pushToast(
        direction === 'up'
          ? bi('分组已上移', 'Section moved up', lang)
          : bi('分组已下移', 'Section moved down', lang),
        'success',
      );
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('排序失败', 'Reorder failed', lang), 'danger');
    }
  };

  // Drag-and-drop reorder: drop a custom section before/after another one.
  const handleDropSection = async (draggedId: string, targetId: string, pos: 'before' | 'after') => {
    setSectionDropHint(null);
    setDraggingSectionId(null);
    if (!draggedId || draggedId === targetId) return;
    const from = sidebarSections.findIndex((s) => s.id === draggedId);
    if (from === -1) return;
    const nextSections = [...sidebarSections];
    const [moved] = nextSections.splice(from, 1);
    const targetIdx = nextSections.findIndex((s) => s.id === targetId);
    if (targetIdx === -1 || !moved) return;
    nextSections.splice(pos === 'before' ? targetIdx : targetIdx + 1, 0, moved);
    if (nextSections.every((s, i) => s.id === sidebarSections[i]?.id)) return;
    try {
      await updateHostSettings({ sidebarSections: nextSections });
      pushToast(bi('分组顺序已更新', 'Section order updated', lang), 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('排序失败', 'Reorder failed', lang), 'danger');
    }
  };

  const openEditSectionBots = (section: SidebarSection) => {
    setSectionMenuId(null);
    setEditBotsSection(section);
    setEditBotsAgentIds([...(section.agentIds ?? [])]);
  };

  const handleSaveEditSectionBots = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editBotsSection) return;
    setSavingSection(true);
    try {
      const nextSections = sidebarSections.map((s) =>
        s.id === editBotsSection.id ? { ...s, agentIds: editBotsAgentIds } : s,
      );
      await updateHostSettings({ sidebarSections: nextSections });
      setEditBotsSection(null);
      pushToast(bi('分组 Bot 列表已更新', 'Section Bots updated', lang), 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('更新失败', 'Update failed', lang), 'danger');
    } finally {
      setSavingSection(false);
    }
  };

  const handleQuickSwitchAccount = async (accountId: string) => {
    if (accountId === activeAccount?.id) {
      setAccountMenuOpen(false);
      return;
    }
    setSwitchingAccountId(accountId);
    try {
      await switchAccount(accountId);
      setAccountMenuOpen(false);
      void Promise.all([refreshHostContext(), loadAgents()]);
      pushToast(bi('已切换账号', 'Switched account', lang), 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('切换失败', 'Switch failed', lang), 'danger');
    } finally {
      setSwitchingAccountId(null);
    }
  };

  const handleToggleAgentInSection = async (agentId: string, sectionId: string) => {
    const target = sidebarSections.find((s) => s.id === sectionId);
    if (!target) return;
    const exists = (target.agentIds ?? []).includes(agentId);
    const nextSections = sidebarSections.map((s) => {
      if (s.id !== sectionId) return s;
      const cur = s.agentIds ?? [];
      return {
        ...s,
        agentIds: exists ? cur.filter((id) => id !== agentId) : [...cur, agentId],
      };
    });
    try {
      await updateHostSettings({ sidebarSections: nextSections });
      const secName = target.name || target.title || '';
      pushToast(
        exists
          ? bi(`已从「${secName}」移除`, `Removed from "${secName}"`, lang)
          : bi(`已移入「${secName}」`, `Moved to "${secName}"`, lang),
        'success',
      );
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('更新分组失败', 'Failed to update section', lang), 'danger');
    }
  };

  const handleRemoveAgentFromAllSections = async (agentId: string) => {
    const nextSections = sidebarSections.map((s) => ({
      ...s,
      agentIds: (s.agentIds ?? []).filter((id) => id !== agentId),
    }));
    try {
      await updateHostSettings({ sidebarSections: nextSections });
      pushToast(bi('已移回「其他 Bot」', 'Moved back to All Bots', lang), 'info');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('更新分组失败', 'Failed to update section', lang), 'danger');
    }
  };

  const renderPinnedTile = (agent: AgentSummary) => (
    <SidebarPinnedTile
      key={agent.id}
      agent={agent}
      isSelected={agent.id === selectedAgentId}
      isMain={isAgentMain(agent)}
      isCompact={isCompact}
      offline={offline}
      memberAgents={groupMembersByAgentId.get(agent.id) ?? EMPTY_MEMBER_AGENTS}
      tileSize={pinnedAgents.length >= 4 ? 56 : 80}
      lang={lang}
      onSelect={handleRowSelect}
      onHoverPrefetch={scheduleHoverPrefetch}
      onCancelHoverPrefetch={cancelHoverPrefetch}
      onPressPrefetch={eagerPrefetchOnPress}
      onContextMenuOpen={openContextMenu}
    />
  );

  const renderAgentRow = (agent: AgentSummary, groupKey: RosterGroupKey) => (
    <SidebarAgentRow
      key={agent.id}
      agent={agent}
      groupKey={groupKey}
      isSelected={agent.id === selectedAgentId}
      isMain={isAgentMain(agent)}
      isCompact={isCompact}
      offline={offline}
      multiSelectMode={multiSelectMode}
      isBatchSelected={selectedBatchIdSet.has(agent.id)}
      draftText={draftPreviews[agent.id]}
      authorName={agent.isGroup && agent.lastMessageAuthorId ? agentMap.get(agent.lastMessageAuthorId)?.name : undefined}
      memberAgents={groupMembersByAgentId.get(agent.id) ?? EMPTY_MEMBER_AGENTS}
      lang={lang}
      onSelect={handleRowSelect}
      onHoverPrefetch={scheduleHoverPrefetch}
      onCancelHoverPrefetch={cancelHoverPrefetch}
      onPressPrefetch={eagerPrefetchOnPress}
      onContextMenuOpen={openContextMenu}
    />
  );

  const userName = profile.displayName || activeAccount?.user?.displayName || 'RokBot';
  const userInitial = (userName.trim()[0] || 'R').toUpperCase();

  const contextMenuNode = menuAgent && (
    <div
      className="fixed inset-0 z-50"
      onClick={() => closeContextMenu()}
      onContextMenu={(e) => {
        e.preventDefault();
        closeContextMenu();
      }}
    >
      <div
        ref={contextMenuRef}
        role="menu"
        aria-label={bi(`${menuAgent.agent.name} 操作菜单`, `${menuAgent.agent.name} actions`, lang)}
        tabIndex={-1}
        data-testid="sidebar-context-menu"
        data-state={menuClosing ? 'closing' : 'open'}
        style={{
          left: menuPos.left,
          top: menuPos.top,
          '--rok-pop-origin': '0% 0%',
        } as React.CSSProperties}
        className={`rok-menu-opaque fixed w-48 max-h-[calc(100vh-16px)] overflow-y-auto rounded-[14px] py-1.5 text-[14px] ${
          menuClosing ? 'rok-pop-spring-exit pointer-events-none' : 'rok-pop-spring'
        }`}
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          onClick={() => {
            void togglePin(menuAgent.agent.id);
            closeContextMenu();
          }}
          className="w-full px-3.5 py-2 flex items-center gap-2.5 hover:bg-[var(--rok-bg-surface-2)] text-left cursor-pointer"
        >
          <Pin className="w-4 h-4" />
          <span>
            {pinnedIds.includes(menuAgent.agent.id)
              ? bi('取消置顶', 'Unpin', lang)
              : bi('置顶', 'Pin', lang)}
          </span>
        </button>
        <button
          type="button"
          data-testid="sidebar-menu-move-group"
          onClick={() => setMoveGroupOpen((o) => !o)}
          className="w-full px-3.5 py-2 flex items-center justify-between gap-2 hover:bg-[var(--rok-bg-surface-2)] text-left cursor-pointer"
        >
          <span className="flex items-center gap-2.5">
            <Layers className="w-4 h-4" />
            <span>{bi('移入分组', 'Move to Group', lang)}</span>
          </span>
          <ChevronRight
            className={`w-3.5 h-3.5 text-[var(--rok-text-muted)] transition-transform ${
              moveGroupOpen ? 'rotate-90' : ''
            }`}
          />
        </button>
        {moveGroupOpen && (
          <div
            data-testid="sidebar-menu-move-group-list"
            className="mx-2 my-1 py-1 max-h-44 overflow-y-auto rounded-[10px] bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border-subtle)] space-y-0.5 text-[13px]"
          >
            {sidebarSections.map((sec) => {
              const inSec = (sec.agentIds ?? []).includes(menuAgent.agent.id);
              const secLabel = sec.name || sec.title || bi('未命名分组', 'Untitled', lang);
              return (
                <button
                  key={sec.id}
                  type="button"
                  data-testid={`sidebar-move-to-section-${sec.id}`}
                  onClick={() => {
                    void handleToggleAgentInSection(menuAgent.agent.id, sec.id);
                    closeContextMenu();
                    setMoveGroupOpen(false);
                  }}
                  className="w-full px-2.5 py-1.5 flex items-center justify-between gap-2 hover:bg-[var(--rok-bg-surface-2)] text-left cursor-pointer"
                >
                  <span className="truncate">{secLabel}</span>
                  {inSec && <Check className="w-3.5 h-3.5 text-[var(--rok-blue-accent)] shrink-0" />}
                </button>
              );
            })}
            {sidebarSections.some((s) => (s.agentIds ?? []).includes(menuAgent.agent.id)) && (
              <button
                type="button"
                data-testid="sidebar-move-to-others"
                onClick={() => {
                  void handleRemoveAgentFromAllSections(menuAgent.agent.id);
                  closeContextMenu();
                  setMoveGroupOpen(false);
                }}
                className="w-full px-2.5 py-1.5 text-left text-[var(--rok-text-secondary)] hover:bg-[var(--rok-bg-surface-2)] cursor-pointer"
              >
                {bi('移回其他 Bot', 'Move to All Bots', lang)}
              </button>
            )}
            <button
              type="button"
              data-testid="sidebar-move-new-section"
              onClick={() => {
                const targetId = menuAgent.agent.id;
                closeContextMenu(true);
                setMoveGroupOpen(false);
                openNewSectionModal([targetId]);
              }}
              className="w-full px-2.5 py-1.5 flex items-center gap-1.5 text-[var(--rok-blue-accent)] font-medium hover:bg-[var(--rok-bg-surface-2)] text-left cursor-pointer"
            >
              <ListPlus className="w-3.5 h-3.5 shrink-0" />
              <span>{bi('新建分组…', 'New Section…', lang)}</span>
            </button>
          </div>
        )}
        <button
          type="button"
          onClick={() => {
            const isUnread =
              menuAgent.agent.hasUnread || (menuAgent.agent.unreadCount ?? 0) > 0;
            void (isUnread
              ? api.markAgentRead(menuAgent.agent.id)
              : api.setAgentUnread(menuAgent.agent.id, true)
            ).then(() => loadAgents());
            closeContextMenu();
          }}
          className="w-full px-3.5 py-2 flex items-center gap-2.5 hover:bg-[var(--rok-bg-surface-2)] text-left"
        >
          <MailCheck className="w-4 h-4" />
          <span>
            {menuAgent.agent.hasUnread || (menuAgent.agent.unreadCount ?? 0) > 0
              ? bi('标为已读', 'Mark read', lang)
              : bi('标为未读', 'Mark unread', lang)}
          </span>
        </button>
        <button
          type="button"
          onClick={() => {
            const next = !menuAgent.agent.notifyOnUpdatesEnabled;
            void api
              .setAgentNotifyOnUpdates(menuAgent.agent.id, next)
              .then(() => loadAgents());
            closeContextMenu();
          }}
          className="w-full px-3.5 py-2 flex items-center gap-2.5 hover:bg-[var(--rok-bg-surface-2)] text-left"
        >
          {menuAgent.agent.notifyOnUpdatesEnabled ? (
            <BellOff className="w-4 h-4" />
          ) : (
            <Bell className="w-4 h-4" />
          )}
          <span>
            {menuAgent.agent.notifyOnUpdatesEnabled
              ? bi('静音通知', 'Mute notifications', lang)
              : bi('开启通知', 'Enable notifications', lang)}
          </span>
        </button>
        <button
          type="button"
          data-testid="sidebar-menu-set-main"
          onClick={() => {
            const targetId = isAgentMain(menuAgent.agent) ? null : menuAgent.agent.id;
            void api
              .setMainAgent(targetId)
              .then(async () => {
                await Promise.all([refreshHostContext(), loadAgents()]);
                pushToast(
                  targetId
                    ? bi(`已将 ${menuAgent.agent.name} 设为主要 Bot`, `Set ${menuAgent.agent.name} as Main Bot`, lang)
                    : bi('已取消主要 Bot 标记', 'Cleared Main Bot', lang),
                  'success',
                );
              })
              .catch((err) => pushToast(err instanceof Error ? err.message : 'Failed', 'danger'));
            closeContextMenu();
          }}
          className="w-full px-3.5 py-2 flex items-center gap-2.5 hover:bg-[var(--rok-bg-surface-2)] text-left"
        >
          <Star className={`w-4 h-4 ${isAgentMain(menuAgent.agent) ? 'text-amber-500 fill-current' : ''}`} />
          <span>
            {isAgentMain(menuAgent.agent)
              ? bi('取消主要 Bot', 'Unset Main Bot', lang)
              : bi('设为主要 Bot', 'Set as Main Bot', lang)}
          </span>
        </button>
        {!menuAgent.agent.isGroup && (
          <button
            type="button"
            data-testid="sidebar-menu-duplicate"
            onClick={() => {
              const target = menuAgent.agent;
              void api
                .duplicateAgent(target.id)
                .then(async (res) => {
                  if (res?.agent) {
                    upsertAgent(res.agent);
                    selectAgent(res.agent.id);
                  }
                  await loadAgents();
                  pushToast(
                    bi(`已复制 ${target.name}`, `Duplicated ${target.name}`, lang),
                    'success',
                  );
                })
                .catch((err) =>
                  pushToast(err instanceof Error ? err.message : 'Duplicate failed', 'danger'),
                );
              closeContextMenu();
            }}
            className="w-full px-3.5 py-2 flex items-center gap-2.5 hover:bg-[var(--rok-bg-surface-2)] text-left"
          >
            <Copy className="w-4 h-4" />
            <span>{bi('复制 Bot', 'Duplicate Bot', lang)}</span>
          </button>
        )}
        <button
          type="button"
          data-testid="sidebar-menu-popout"
          onClick={() => {
            const targetId = menuAgent.agent.id;
            const bridge = getDesktopBridge();
            if (bridge?.window?.openPopout) {
              void bridge.window.openPopout(targetId);
            } else if (bridge?.openPopout) {
              void bridge.openPopout(targetId);
            } else if (typeof window !== 'undefined') {
              window.open(
                `?popout=1&agentId=${encodeURIComponent(targetId)}`,
                '_blank',
                'width=520,height=720,noopener,noreferrer',
              );
            }
            closeContextMenu();
          }}
          className="w-full px-3.5 py-2 flex items-center gap-2.5 hover:bg-[var(--rok-bg-surface-2)] text-left"
        >
          <ExternalLink className="w-4 h-4" />
          <span>{bi('独立窗口打开', 'Open Popout', lang)}</span>
        </button>
        <button
          type="button"
          data-testid="sidebar-menu-multi-select"
          onClick={() => {
            const targetId = menuAgent.agent.id;
            if (sidebarCollapsed && !isCompact) {
              if (sidebarFilter) setSidebarFilter('');
              setFilterOpen(false);
              toggleSidebarCollapsed();
            }
            expandSectionsForAgentIds([targetId]);
            setMultiSelectMode(true);
            setSelectedBatchIds([targetId]);
            closeContextMenu();
          }}
          className="w-full px-3.5 py-2 flex items-center gap-2.5 hover:bg-[var(--rok-bg-surface-2)] text-left"
        >
          <CheckSquare className="w-4 h-4" />
          <span>{bi('多选批量操作', 'Multi-select', lang)}</span>
        </button>
        <button
          type="button"
          onClick={() => {
            void api
              .setAgentHiddenFromSidebar(menuAgent.agent.id, true)
              .then(() => loadAgents());
            closeContextMenu();
          }}
          className="w-full px-3.5 py-2 flex items-center gap-2.5 hover:bg-[var(--rok-bg-surface-2)] text-left"
        >
          <EyeOff className="w-4 h-4" />
          <span>{bi('从列表隐藏', 'Hide', lang)}</span>
        </button>
        <div className="my-1 border-t border-[var(--rok-border)]" />
        <button
          type="button"
          onClick={() => {
            confirmDeleteTriggerRef.current = contextMenuTriggerRef.current;
            setConfirmDeleteAgent(menuAgent.agent);
            closeContextMenu(true);
          }}
          className="w-full px-3.5 py-2 flex items-center gap-2.5 text-[var(--rok-danger)] hover:bg-[var(--rok-danger)]/10 text-left"
        >
          <Trash2 className="w-4 h-4" />
          <span>{bi('删除', 'Delete', lang)}</span>
        </button>
      </div>
    </div>
  );

  const confirmDeleteNode = confirmDeleteAgent && (
    <div
      className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4"
      onClick={() => setConfirmDeleteAgent(null)}
    >
      <div
        ref={confirmDeleteDialogRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="sidebar-delete-dialog-title"
        aria-describedby="sidebar-delete-dialog-desc"
        data-testid="sidebar-delete-dialog"
        tabIndex={-1}
        className="w-full max-w-sm bg-[var(--rok-bg-card)] border border-[var(--rok-border)] rounded-[20px] p-5 space-y-4 outline-none"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 id="sidebar-delete-dialog-title" className="text-[17px] font-semibold">
          {bi(`删除 ${confirmDeleteAgent.name}？`, `Delete ${confirmDeleteAgent.name}?`, lang)}
        </h3>
        <p id="sidebar-delete-dialog-desc" className="text-[14px] text-[var(--rok-text-secondary)]">
          {bi(
            '此操作将永久移除该 Bot 及其会话记录。',
            'This permanently removes this Bot and its conversation history.',
            lang,
          )}
        </p>
        <div className="flex justify-end gap-2">
          <button
            ref={confirmDeleteCancelBtnRef}
            type="button"
            onClick={() => setConfirmDeleteAgent(null)}
            className="h-9 px-4 rounded-full bg-[var(--rok-bg-surface-2)] text-[14px] font-medium"
          >
            {bi('取消', 'Cancel', lang)}
          </button>
          <button
            type="button"
            onClick={() => {
              const target = confirmDeleteAgent;
              confirmDeleteTriggerRef.current = null;
              setConfirmDeleteAgent(null);
              void deleteAgents([target.id]).catch((err) => {
                pushToast(err instanceof Error ? err.message : 'Delete failed', 'danger');
              });
            }}
            className="h-9 px-4 rounded-full bg-[var(--rok-danger)] text-white text-[14px] font-semibold"
          >
            {bi('删除', 'Delete', lang)}
          </button>
        </div>
      </div>
    </div>
  );

  const newSectionModalNode = newSectionOpen ? (
    <Modal
      open={newSectionOpen}
      onClose={() => setNewSectionOpen(false)}
      title={bi('新建分组', 'New Section', lang)}
      testId="new-section-modal"
    >
      <form onSubmit={handleCreateSection} className="p-4 space-y-4">
        <div>
          <label className="block text-[13px] font-semibold text-[var(--rok-text-secondary)] mb-1">
            {bi('分组名称 *', 'Section name *', lang)}
          </label>
          <input
            ref={newSectionInputRef}
            data-testid="new-section-name-input"
            type="text"
            autoFocus
            required
            maxLength={MAX_SECTION_TITLE_LEN}
            value={newSectionName}
            onChange={(e) => setNewSectionName(e.target.value.slice(0, MAX_SECTION_TITLE_LEN))}
            placeholder={bi('例如：研发助手、日常协作', 'e.g. Engineering, Daily Ops', lang)}
            className="w-full h-10 px-3 rounded-[var(--rok-radius-input)] bg-[var(--rok-bg-surface-2)] text-[14.5px] outline-none focus:ring-2 focus:ring-[var(--rok-blue-accent)]"
          />
          <div className="mt-1 text-right text-[11px] font-mono text-[var(--rok-text-muted)]">
            {newSectionName.length}/{MAX_SECTION_TITLE_LEN}
          </div>
        </div>

        <div>
          <div className="flex items-center justify-between mb-1.5">
            <span className="text-[13px] font-semibold text-[var(--rok-text-secondary)]">
              {bi('选择包含的 Bot（可选）', 'Select Bots to include (optional)', lang)}
            </span>
            <span className="text-[12px] font-mono text-[var(--rok-text-muted)]">
              {newSectionAgentIds.length}
            </span>
          </div>
          <div className="max-h-56 overflow-y-auto border border-[var(--rok-border)] rounded-[14px] divide-y divide-[var(--rok-border)]">
            {agents.filter((a) => !a.isHiddenFromSidebar).length === 0 ? (
              <div className="p-4 text-center text-[13px] text-[var(--rok-text-muted)]">
                {bi('暂无可添加的 Bot', 'No Bots available', lang)}
              </div>
            ) : (
              agents
                .filter((a) => !a.isHiddenFromSidebar)
                .map((bot) => {
                  const checked = newSectionAgentIds.includes(bot.id);
                  const members = bot.isGroup
                    ? (bot.memberIds ?? [])
                        .map((id) => agentMap.get(id))
                        .filter((x): x is AgentSummary => Boolean(x))
                    : [];
                  return (
                    <button
                      key={bot.id}
                      type="button"
                      data-testid={`new-section-bot-${bot.id}`}
                      onClick={() =>
                        setNewSectionAgentIds((prev) =>
                          prev.includes(bot.id)
                            ? prev.filter((id) => id !== bot.id)
                            : [...prev, bot.id],
                        )
                      }
                      className="w-full px-3 py-2.5 flex items-center gap-3 hover:bg-[var(--rok-bg-surface-2)]/60 text-left cursor-pointer"
                    >
                      <RokBotLivingAvatar
                        id={bot.id}
                        name={bot.name}
                        avatarStyle={(bot as { avatarStyle?: string }).avatarStyle}
                        avatarShape={(bot as { avatarShape?: string }).avatarShape}
                        avatarColor={(bot as { avatarColor?: string }).avatarColor}
                        avatarUrl={bot.avatarUrl}
                        avatarDataUrl={bot.avatarDataUrl}
                        isGroup={bot.isGroup}
                        memberAgents={members}
                        idleAnimated={false}
                        size={32}
                      />
                      <div className="flex-1 min-w-0">
                        <div className="text-[13.5px] font-medium truncate">{bot.name}</div>
                        {bot.title && (
                          <div className="text-[11.5px] text-[var(--rok-text-muted)] truncate">
                            {bot.title}
                          </div>
                        )}
                      </div>
                      <div
                        className={`w-5 h-5 rounded-full border flex items-center justify-center shrink-0 ${
                          checked
                            ? 'bg-[var(--rok-accent)] border-[var(--rok-accent)] text-[var(--rok-accent-text)]'
                            : 'border-[var(--rok-border)]'
                        }`}
                      >
                        {checked && <Check className="w-3.5 h-3.5" />}
                      </div>
                    </button>
                  );
                })
            )}
          </div>
        </div>

        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={() => setNewSectionOpen(false)}
            className="h-9 px-4 rounded-full bg-[var(--rok-bg-surface-2)] text-[14px] font-medium cursor-pointer"
          >
            {bi('取消', 'Cancel', lang)}
          </button>
          <button
            type="submit"
            data-testid="new-section-submit-btn"
            disabled={savingSection || !newSectionName.trim()}
            className="h-9 px-5 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[14px] font-semibold disabled:opacity-40 cursor-pointer"
          >
            {savingSection ? bi('保存中…', 'Saving…', lang) : bi('创建分组', 'Create Section', lang)}
          </button>
        </div>
      </form>
    </Modal>
  ) : null;

  if (sidebarCollapsed && !isCompact) {
    const activeRailHover =
      railHover && visibleAgents.some((a) => a.id === railHover.agentId) ? railHover : null;
    return (
      <>
        <aside
          data-testid="sidebar-collapsed-rail"
          className="w-[88px] h-full flex flex-col items-center rok-tier-sidebar border-r border-[#1c1c1c0f] dark:border-[var(--rok-border-subtle)] select-none relative"
          onPointerMove={handleRailPointerMove}
          onPointerLeave={() => {
            resetRailGaze();
            setRailHover(null);
          }}
        >
          <div
            className={`w-full flex flex-col items-center gap-2 pb-2 shrink-0 ${
              getDesktopBridge() ? 'rok-titlebar-drag' : ''
            } ${framelessMac ? 'pt-[44px]' : 'pt-3'}`}
          >
            <button
              type="button"
              data-testid="sidebar-rail-toggle-btn"
              onClick={toggleSidebarCollapsed}
              title={bi('展开侧边栏 (⌘B)', 'Expand sidebar (⌘B)', lang)}
              aria-label={bi('展开侧边栏', 'Expand sidebar', lang)}
              className="rok-titlebar-no-drag w-9 h-9 rounded-full hover:bg-[#1c1c1c0f] dark:hover:bg-white/10 flex items-center justify-center cursor-pointer transition-colors"
            >
              <PanelLeft className="w-4 h-4 text-[var(--rok-text-primary)]" />
            </button>
            <button
              type="button"
              data-testid="sidebar-search-toggle-btn"
              onClick={() => setSearchOpen(true)}
              title={bi('搜索 (⌘K)', 'Search (⌘K)', lang)}
              className="rok-titlebar-no-drag w-9 h-9 rounded-full bg-[#1c1c1c0d] hover:bg-[#1c1c1c17] dark:bg-white/10 dark:hover:bg-white/15 flex items-center justify-center cursor-pointer"
            >
              <Search className="w-4 h-4 text-[var(--rok-text-primary)]" />
            </button>
          </div>

          <div
            onScroll={() => setRailHover(null)}
            className="flex-1 w-full overflow-y-auto rok-no-scrollbar px-2 py-1 space-y-2 flex flex-col items-center"
          >
            {visibleAgents.map((agent) => {
              const gKey = classifyAgentGroup(agent);
              const selected = agent.id === selectedAgentId;
              const railUnread = agent.hasUnread || (agent.unreadCount ?? 0) > 0;
              const showHoverFor = (el: HTMLElement) => {
                const preview = (agent.lastMessagePreview ?? '').trim();
                if (!preview) return;
                const r = el.getBoundingClientRect();
                setRailHover({ agentId: agent.id, top: r.top, name: agent.name, preview });
              };
              return (
                <button
                  key={agent.id}
                  type="button"
                  data-testid={`sidebar-agent-${agent.id}`}
                  aria-describedby={
                    activeRailHover?.agentId === agent.id ? 'sidebar-rail-hover-preview' : undefined
                  }
                  onClick={() => {
                    setRailHover(null);
                    selectAgent(agent.id);
                    requestComposerFocus();
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setRailHover(null);
                    const rect = e.currentTarget.getBoundingClientRect();
                    const x = e.clientX || rect.right - 8;
                    const y = e.clientY || rect.top + 8;
                    openContextMenu(agent, x, y, e.currentTarget);
                  }}
                  onKeyDown={(e) => {
                    if ((e.shiftKey && e.key === 'F10') || e.key === 'ContextMenu') {
                      e.preventDefault();
                      setRailHover(null);
                      const rect = e.currentTarget.getBoundingClientRect();
                      openContextMenu(agent, rect.right - 8, rect.top + 8, e.currentTarget);
                    }
                  }}
                  onMouseEnter={(e) => showHoverFor(e.currentTarget)}
                  onMouseLeave={() => setRailHover((h) => (h?.agentId === agent.id ? null : h))}
                  onFocus={(e) => showHoverFor(e.currentTarget)}
                  onBlur={() => setRailHover((h) => (h?.agentId === agent.id ? null : h))}
                  title={agent.name}
                  className={`relative w-[68px] py-1.5 rounded-[14px] flex flex-col items-center gap-1 transition cursor-pointer ${
                    selected
                      ? 'bg-[#1c1c1c16] dark:bg-white/14'
                      : 'hover:bg-[#1c1c1c0a] dark:hover:bg-white/6'
                  }`}
                >
                  <div
                    className="relative"
                    ref={(el) => {
                      if (el) {
                        railAvatarElsRef.current[agent.id] = el;
                      } else {
                        delete railAvatarElsRef.current[agent.id];
                      }
                    }}
                  >
                    <RokBotLivingAvatar
                      id={agent.id}
                      name={agent.name}
                      avatarStyle={(agent as { avatarStyle?: string }).avatarStyle}
                      avatarShape={(agent as { avatarShape?: string }).avatarShape}
                      avatarColor={(agent as { avatarColor?: string }).avatarColor}
                      avatarUrl={agent.avatarUrl}
                      avatarDataUrl={agent.avatarDataUrl}
                      avatarVersion={(agent as { avatarVersion?: string | number | null }).avatarVersion}
                      isGroup={agent.isGroup}
                      showRunningDot={false}
                      showPendingDot={gKey === 'pending'}
                      livingState={gKey === 'running' || agent.isRunning || agent.isComposingMessage ? 'working' : undefined}
                      idleAnimated={false}
                      dimmed={offline}
                      lookAt={railGaze[agent.id] ?? null}
                      size={42}
                    />
                    {isAgentMain(agent) && (
                      <span
                        data-testid={`sidebar-main-badge-${agent.id}`}
                        className="absolute -top-0.5 -right-0.5 w-4 h-4 rounded-full bg-amber-400 text-[#0B0B0B] ring-2 ring-[var(--rok-surface-sidebar)] flex items-center justify-center"
                      >
                        <Star className="w-2.5 h-2.5 fill-current" />
                      </span>
                    )}
                    {railUnread && gKey !== 'pending' && gKey !== 'running' && (
                      <span
                        data-testid={`sidebar-rail-unread-dot-${agent.id}`}
                        aria-hidden="true"
                        className="absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full bg-[#1084FE] ring-2 ring-[var(--rok-surface-sidebar)]"
                      />
                    )}
                  </div>
                  <span className="text-[10.5px] font-normal leading-tight truncate max-w-[64px] text-[#141416] dark:text-[#F3F4F6]">
                    {agent.name}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="w-full py-2.5 flex flex-col items-center gap-1.5 border-t border-[var(--rok-border-subtle)] shrink-0">
            <SidebarTraysButton variant="rail" lang={lang} onOpen={handleOpenTrays} />
            <button
              type="button"
              data-testid="sidebar-new-bot-btn"
              onClick={() => setNewBotOpen(true)}
              title={bi('新建 Bot (⌘N)', 'New Bot (⌘N)', lang)}
              className="w-9 h-9 rounded-full bg-[#1c1c1c0d] hover:bg-[#1c1c1c17] dark:bg-white/10 flex items-center justify-center cursor-pointer"
            >
              <Plus className="w-4 h-4 text-[var(--rok-text-primary)]" />
            </button>
            <button
              type="button"
              data-testid="sidebar-open-settings-btn"
              onClick={() => openSettings('account')}
              title={bi('设置', 'Settings', lang)}
              className="w-9 h-9 rounded-full hover:bg-[#1c1c1c0d] dark:hover:bg-white/10 flex items-center justify-center cursor-pointer"
            >
              <Settings className="w-4 h-4 text-[var(--rok-text-secondary)]" />
            </button>
          </div>
        </aside>
        {contextMenuNode}
        {confirmDeleteNode}
        {newSectionModalNode}
        {activeRailHover && (
          <div
            id="sidebar-rail-hover-preview"
            role="tooltip"
            data-testid="sidebar-rail-hover-preview"
            style={{
              top: Math.max(
                8,
                Math.min(
                  activeRailHover.top,
                  (typeof window !== 'undefined' ? window.innerHeight : 600) - 90,
                ),
              ),
            }}
            className="fixed left-[96px] z-50 w-[264px] rounded-[16px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)] shadow-[var(--rok-shadow-popover)] px-3.5 py-2.5 pointer-events-none"
          >
            <div className="text-[13px] font-semibold text-[var(--rok-text-primary)] truncate">
              {activeRailHover.name}
            </div>
            <div className="mt-0.5 text-[12.5px] leading-[18px] text-[var(--rok-text-secondary)] line-clamp-2 break-words">
              {activeRailHover.preview}
            </div>
          </div>
        )}
      </>
    );
  }

  return (
    <aside
      data-testid="sidebar"
      className="h-full flex flex-col rok-tier-sidebar bg-[var(--rok-surface-sidebar)] border-r border-[var(--rok-border-subtle)] select-none relative"
    >
      {/* Clean single-row 44px toolbar (shares macOS traffic-light row via pl-[78px]) */}
      <div
        className={`h-11 pr-3 flex items-center justify-between gap-1 shrink-0 relative ${
          getDesktopBridge() ? 'rok-titlebar-drag' : ''
        } ${framelessMac ? 'pl-[78px]' : 'pl-3'}`}
      >
        <div className="flex items-center gap-1">
          <button
            type="button"
            data-testid="sidebar-collapse-btn"
            onClick={toggleSidebarCollapsed}
            aria-label={bi('收起侧边栏', 'Collapse sidebar', lang)}
            title={bi('收起侧边栏 (⌘B)', 'Collapse sidebar (⌘B)', lang)}
            className="rok-titlebar-no-drag w-8 h-8 rounded-full hover:bg-[#1c1c1c0f] dark:hover:bg-white/10 flex items-center justify-center transition cursor-pointer"
          >
            <PanelLeft className="w-4 h-4 text-[var(--rok-text-secondary)]" />
          </button>
          <SidebarTraysButton variant="header" lang={lang} onOpen={handleOpenTrays} />
          {failedOutboxItems.length > 0 && (
            <div ref={outboxContainerRef} className="relative">
              <button
                type="button"
                data-testid="sidebar-outbox-badge"
                onClick={() => setOutboxOpen((v) => !v)}
                aria-expanded={outboxOpen}
                aria-label={bi('待重发失败消息', 'Failed outbox messages', lang)}
                title={bi('待重发失败消息', 'Failed outbox messages', lang)}
                className="rok-titlebar-no-drag h-7 px-2 rounded-full bg-[var(--rok-danger)]/14 hover:bg-[var(--rok-danger)]/22 text-[var(--rok-danger)] flex items-center gap-1 text-[11px] font-semibold transition cursor-pointer"
              >
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                <span className="tabular-nums">{failedOutboxItems.length}</span>
              </button>
              {outboxOpen && (
                <div
                  data-testid="sidebar-outbox-popover"
                  className="rok-titlebar-no-drag rok-pop-glass rok-popover-spring absolute left-0 top-9 w-72 rounded-[16px] p-2.5 z-50 bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] shadow-[var(--rok-shadow-popover)] space-y-2"
                >
                  <div className="flex items-center justify-between gap-2 px-1">
                    <span className="text-[11.5px] font-semibold text-[var(--rok-text-primary)]">
                      {bi(
                        `发送失败 (${failedOutboxItems.length})`,
                        `Failed Sends (${failedOutboxItems.length})`,
                        lang,
                      )}
                    </span>
                    <button
                      type="button"
                      data-testid="sidebar-outbox-retry-all"
                      onClick={() => {
                        void (async () => {
                          for (const it of failedOutboxItems) {
                            await useOutboxStore.getState().retryItem(it.id, true);
                          }
                          if (useOutboxStore.getState().items.length === 0) {
                            setOutboxOpen(false);
                          }
                        })();
                      }}
                      className="h-6 px-2.5 rounded-full bg-[var(--rok-blue-accent)]/12 hover:bg-[var(--rok-blue-accent)]/20 text-[var(--rok-blue-accent)] text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer"
                    >
                      <RotateCw className="w-3 h-3" />
                      <span>{bi('全部重试', 'Retry All', lang)}</span>
                    </button>
                  </div>
                  <div className="max-h-60 overflow-y-auto divide-y divide-[var(--rok-border-subtle)]">
                    {failedOutboxItems.map((item) => {
                      const targetBot = agentMap.get(item.agentId);
                      return (
                        <div
                          key={item.id}
                          data-testid={`sidebar-outbox-item-${item.id}`}
                          className="py-2 px-1 space-y-1.5"
                        >
                          <button
                            type="button"
                            onClick={() => {
                              selectAgent(item.agentId);
                              setOutboxOpen(false);
                            }}
                            className="w-full text-left cursor-pointer hover:opacity-80"
                          >
                            <div className="text-[12px] font-semibold text-[var(--rok-text-primary)] truncate">
                              {targetBot?.name || item.agentId}
                            </div>
                            <div className="text-[11.5px] text-[var(--rok-text-secondary)] truncate">
                              {item.prompt || bi('[附件]', '[Attachment]', lang)}
                            </div>
                            {item.lastError && (
                              <div className="text-[10.5px] text-[var(--rok-danger)] truncate">
                                {item.lastError}
                              </div>
                            )}
                          </button>
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              data-testid={`sidebar-outbox-retry-${item.id}`}
                              onClick={() => void useOutboxStore.getState().retryItem(item.id, true)}
                              className="h-6 px-2 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer"
                            >
                              <RotateCw className="w-2.5 h-2.5" />
                              <span>{bi('重试', 'Retry', lang)}</span>
                            </button>
                            <button
                              type="button"
                              data-testid={`sidebar-outbox-discard-${item.id}`}
                              onClick={() => useOutboxStore.getState().discardItem(item.id)}
                              className="h-6 px-2 rounded-full hover:bg-[var(--rok-danger)]/12 text-[var(--rok-danger)] text-[11px] font-medium cursor-pointer"
                            >
                              {bi('丢弃', 'Discard', lang)}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center gap-0.5">
        <button
          type="button"
          data-testid="sidebar-notifications-btn"
          data-arrangement={listArrangement}
          aria-pressed={isGrouped}
          onClick={(e) => {
            if (e.shiftKey) {
              e.preventDefault();
              setNotificationsOpen(true);
              return;
            }
            handleToggleArrangement();
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            closeContextMenu(true);
            setBellMenu({ x: e.clientX, y: e.clientY });
          }}
          aria-label={
            isGrouped
              ? bi('会话列表：按状态分组（点击切回 BOT 分组，右键全部已读或打开通知中心）', 'Chat list: grouped by status (click for Bot groups, right-click for Mark all read or Notifications)', lang)
              : bi('会话列表：默认 BOT 分组（点击按状态分组，右键全部已读或打开通知中心）', 'Chat list: default Bot groups (click to group by status, right-click for Mark all read or Notifications)', lang)
          }
          title={
            isGrouped
              ? bi('按状态分组 · 点击切回 BOT 分组 · 右键全部已读/通知中心', 'Grouped by status · Click for Bot groups · Right-click for Mark all read / Notifications', lang)
              : bi('默认 BOT 分组 · 点击按状态分组 · 右键全部已读/通知中心', 'Default Bot groups · Click to group by status · Right-click for Mark all read / Notifications', lang)
          }
          className={`rok-titlebar-no-drag w-8 h-8 rounded-full flex items-center justify-center relative transition-colors cursor-pointer ${
            isGrouped
              ? 'bg-[#1c1c1c0f] dark:bg-white/12'
              : 'hover:bg-[#1c1c1c0f] dark:hover:bg-white/10'
          }`}
        >
          <Bell
            className={`w-4 h-4 ${
              isGrouped
                ? 'text-[var(--rok-text-primary)]'
                : 'text-[var(--rok-text-secondary)]'
            }`}
          />
          {unreadNotificationCount > 0 && (
            <span
              data-testid="sidebar-notifications-dot"
              aria-hidden="true"
              className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-[var(--rok-blue-accent)] ring-1 ring-[var(--rok-surface-sidebar)]"
            />
          )}
        </button>

        <button
          type="button"
          data-testid="sidebar-search-toggle-btn"
          onClick={() => setSearchOpen(true)}
          onContextMenu={(e) => {
            e.preventDefault();
            setFilterOpen((o) => !o);
          }}
          aria-label={bi('搜索 (⌘K)', 'Search (⌘K)', lang)}
          title={bi('搜索 (⌘K)', 'Search (⌘K)', lang)}
          className={`rok-titlebar-no-drag w-8 h-8 rounded-full hover:bg-[#1c1c1c0f] dark:hover:bg-white/10 flex items-center justify-center transition cursor-pointer ${
            filterOpen || sidebarFilter ? 'ring-1 ring-[var(--rok-blue-accent)]' : ''
          }`}
        >
          <Search className="w-4 h-4 text-[var(--rok-text-secondary)]" />
        </button>

        <div ref={newMenuContainerRef} className="relative">
          <button
            type="button"
            data-testid="sidebar-new-btn"
            onClick={() => setNewMenuOpen((o) => !o)}
            aria-label={bi('新建', 'New', lang)}
            aria-expanded={newMenuOpen}
            className="rok-titlebar-no-drag w-8 h-8 rounded-full hover:bg-[#1c1c1c0f] dark:hover:bg-white/10 flex items-center justify-center transition cursor-pointer"
          >
            <Plus className="w-4 h-4 text-[var(--rok-text-secondary)]" />
          </button>

          {!isCompact && newMenuOpen && (
            <div
              data-testid="sidebar-new-dropdown"
              style={{ '--rok-pop-origin': '100% 0%' } as React.CSSProperties}
              className="rok-titlebar-no-drag rok-spring-pop origin-top-right absolute right-0 top-10 w-48 bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] rounded-[16px] shadow-[var(--rok-shadow-popover)] py-1.5 z-40 text-[13.5px]"
            >
              <button
                type="button"
                data-testid="sidebar-new-bot-btn"
                onClick={() => {
                  setNewMenuOpen(false);
                  setNewBotOpen(true);
                }}
                className="w-full px-3.5 py-2 flex items-center gap-2.5 hover:bg-[var(--rok-bg-surface-2)] text-left cursor-pointer"
              >
                <Bot className="w-4 h-4 text-[var(--rok-text-secondary)]" />
                <span className="font-medium">{bi('新建 Bot', 'New Bot', lang)}</span>
              </button>
              <button
                type="button"
                data-testid="sidebar-new-group-btn"
                onClick={() => {
                  setNewMenuOpen(false);
                  setNewGroupOpen(true);
                }}
                className="w-full px-3.5 py-2 flex items-center gap-2.5 hover:bg-[var(--rok-bg-surface-2)] text-left cursor-pointer"
              >
                <Users className="w-4 h-4 text-[var(--rok-text-secondary)]" />
                <span className="font-medium">{bi('新建群组', 'New Group', lang)}</span>
              </button>
              <div className="my-1 border-t border-[var(--rok-border-subtle)]" />
              <button
                type="button"
                data-testid="sidebar-new-section-btn"
                onClick={() => {
                  setNewMenuOpen(false);
                  openNewSectionModal();
                }}
                className="w-full px-3.5 py-2 flex items-center gap-2.5 hover:bg-[var(--rok-bg-surface-2)] text-left cursor-pointer"
              >
                <ListPlus className="w-4 h-4 text-[var(--rok-text-secondary)]" />
                <span className="font-medium">{bi('新建分组', 'New Section', lang)}</span>
              </button>
              <button
                type="button"
                data-testid="sidebar-tasks-hub-btn"
                onClick={() => {
                  setNewMenuOpen(false);
                  setTasksHubOpen(true);
                }}
                className="w-full px-3.5 py-2 flex items-center gap-2.5 hover:bg-[var(--rok-bg-surface-2)] text-left cursor-pointer"
              >
                <ListChecks className="w-4 h-4 text-[var(--rok-text-secondary)]" />
                <span className="font-medium">{bi('任务与线程中心', 'Tasks & Threads', lang)}</span>
              </button>
            </div>
          )}
        </div>
        </div>
      </div>

      {/* Inline filter bar (collapsible or visible when active) */}
      {(filterOpen || sidebarFilter) && (
        <div className="px-3 pb-2">
          <div className="flex items-center gap-2 h-8 px-3 rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-border)]">
            <Search className="w-3.5 h-3.5 text-[var(--rok-text-muted)] shrink-0" />
            <input
              type="search"
              data-testid="sidebar-search-input"
              value={sidebarFilter}
              onChange={(e) => setSidebarFilter(e.target.value)}
              placeholder={bi('筛选对话…', 'Filter chats…', lang)}
              className="flex-1 min-w-0 bg-transparent text-[13px] outline-none placeholder:text-[var(--rok-text-muted)]"
            />
            <button
              type="button"
              data-testid="sidebar-global-search-btn"
              onClick={() => setSearchOpen(true)}
              className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] cursor-pointer"
            >
              {bi('全文', 'All', lang)}
            </button>
          </div>
        </div>
      )}

      {/* Offline / needsModel banners */}
      {(offline || snapshotStale) && (
        <div
          data-testid="sidebar-offline-banner"
          className="mx-3 mb-2 px-3 py-1.5 rounded-[12px] bg-[var(--rok-warning)]/12 border border-[var(--rok-warning)]/30 text-[12px] flex items-center justify-between"
        >
          <span className="text-[var(--rok-warning)] font-medium">
            {bi('未连接到 Host', 'Not connected to Host', lang)}
          </span>
          <button
            type="button"
            onClick={() => void loadAgents()}
            className="text-[12px] font-semibold underline text-[var(--rok-text-primary)] cursor-pointer"
          >
            {bi('重试', 'Retry', lang)}
          </button>
        </div>
      )}

      {needsModel && (
        <div
          data-testid="sidebar-needs-model-banner"
          className="mx-3 mb-2 px-3 py-2 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border)] flex items-center justify-between gap-2"
        >
          <span className="text-[12px] font-medium text-[var(--rok-text-primary)]">
            {bi('尚未配置模型', 'Model not configured', lang)}
          </span>
          <button
            type="button"
            onClick={() => openSettings('models')}
            className="px-2.5 py-1 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[11px] font-semibold cursor-pointer"
          >
            {bi('去配置', 'Configure', lang)}
          </button>
        </div>
      )}

      {/* Sidebar list: standalone top PinnedTileGrid + 4-status grouping ('lastMessage') OR BOT 分组 ('official') */}
      <div ref={sidebarListRef} className="rok-sidebar-scroller flex-1 overflow-y-auto rok-no-scrollbar px-2 pb-20 sm:pb-2">
        {totalVisible === 0 && (isGrouped || sidebarSections.length === 0 || Boolean(sidebarFilter)) ? (
          <div
            data-testid="sidebar-empty"
            className="flex flex-col items-center justify-center text-center py-14 px-5"
          >
            <RokBotLivingLogo state="idle" size={52} className="mb-3 opacity-85" />
            <p className="text-[14.5px] font-medium text-[var(--rok-text-secondary)] mb-3">
              {sidebarFilter
                ? bi('没有匹配的会话', 'No matching chats', lang)
                : bi('还没有 Bot', 'No Bots yet', lang)}
            </p>
            {!sidebarFilter && (
              <button
                type="button"
                onClick={() => setNewBotOpen(true)}
                className="h-9 px-5 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[13px] font-semibold cursor-pointer"
              >
                {bi('新建 Bot', 'New Bot', lang)}
              </button>
            )}
          </div>
        ) : (
          <>
            {pinnedAgents.length > 0 && (
              <section
                data-testid="sidebar-section-pinned"
                onDragOver={(e) => {
                  e.preventDefault();
                  setPinnedDropOver(true);
                }}
                onDragLeave={() => setPinnedDropOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setPinnedDropOver(false);
                  const id = e.dataTransfer?.getData('text/plain');
                  if (id && !pinnedIds.includes(id)) {
                    void togglePin(id);
                  }
                }}
                className={`mb-1 pt-1 rounded-[14px] transition-colors ${
                  pinnedDropOver ? 'bg-[#1c1c1c0a] dark:bg-white/6' : ''
                }`}
              >
                <div
                  data-testid="sidebar-pinned-grid"
                  data-cols={Math.min(4, Math.max(1, pinnedAgents.length))}
                  style={{
                    gridTemplateColumns: `repeat(${Math.min(4, Math.max(1, pinnedAgents.length))}, minmax(0, 104px))`,
                  }}
                  className="grid justify-center gap-2 px-1 pb-2"
                >
                  {pinnedAgents.map(renderPinnedTile)}
                </div>
              </section>
            )}

            {isGrouped ? (
              <>
                {(['pending', 'running', 'unread', 'read'] as RosterGroupKey[]).map((groupKey) => {
                  const items = grouped[groupKey].filter((a) => !pinnedIdSet.has(a.id));
                  if (items.length === 0) return null;
                  const isPendingDropZone = groupKey === 'pending';
                  const collapsed = collapsedSections[groupKey];
                  const label = bi(GROUP_TITLES[groupKey].zh, GROUP_TITLES[groupKey].en, lang);

                  return (
                    <section
                      key={groupKey}
                      data-testid={`sidebar-group-${groupKey}`}
                      onDragOver={
                        isPendingDropZone
                          ? (e) => {
                              e.preventDefault();
                              setPendingDropOver(true);
                            }
                          : undefined
                      }
                      onDragLeave={isPendingDropZone ? () => setPendingDropOver(false) : undefined}
                      onDrop={
                        isPendingDropZone
                          ? (e) => {
                              e.preventDefault();
                              setPendingDropOver(false);
                              const droppedId = e.dataTransfer?.getData('text/plain');
                              if (droppedId) {
                                void api
                                  .setAgentUnread(droppedId, true)
                                  .then(() => loadAgents())
                                  .catch(() => undefined);
                              }
                            }
                          : undefined
                      }
                      className={`mb-1 rounded-[12px] transition-colors ${
                        isPendingDropZone && pendingDropOver ? 'bg-[#1c1c1c0a] dark:bg-white/6' : ''
                      }`}
                    >
                      <button
                        type="button"
                        data-testid={`sidebar-group-toggle-${groupKey}`}
                        aria-expanded={!collapsed}
                        title={label}
                        onClick={() => toggleSection(groupKey)}
                        className="w-full min-w-0 flex items-center gap-1.5 px-2.5 pt-2.5 pb-1 text-left text-[12px] font-medium text-[#8e8e93] hover:text-[var(--rok-text-primary)] cursor-pointer"
                      >
                        <span className="truncate whitespace-nowrap min-w-0">
                          {label}
                          {collapsed && items.length > 0 ? ` · ${items.length}` : ''}
                        </span>
                        {items.length > 0 && (
                          <ChevronDown
                            className={`w-3.5 h-3.5 shrink-0 transition-transform duration-200 ${
                              collapsed ? '-rotate-90' : ''
                            }`}
                          />
                        )}
                      </button>

                      <SidebarCollapsible open={!collapsed}>
                        <div className="space-y-0.5">
                          {items.length > 0 ? (
                            items.map((agent) => renderAgentRow(agent, groupKey))
                          ) : (
                            <div
                              data-testid="sidebar-pending-drop-hint"
                              className={`mx-1 px-2.5 py-2 rounded-[12px] text-[12.5px] text-[#8e8e93] transition ${
                                pendingDropOver ? 'bg-[#1c1c1c10] text-[var(--rok-text-primary)]' : ''
                              }`}
                            >
                              {bi('将 Bot 拖到这里', 'Drag a Bot here', lang)}
                            </div>
                          )}
                        </div>
                      </SidebarCollapsible>
                    </section>
                  );
                })}
              </>
            ) : (
              <div data-testid="sidebar-official-groups" className="space-y-1 pt-0.5">

            {/* Custom Bot Sections from hostSettings.sidebarSections */}
            {officialSections.custom.map(({ section, items }, secIndex) => {
              if (sidebarFilter && items.length === 0) return null;
              const hostCollapsed =
                Boolean(section.collapsed) ||
                Boolean(hostSettings.collapsedSectionIds?.includes(section.id));
              const secCollapsed = collapsedSections.custom?.[section.id] ?? hostCollapsed;
              const secLabel = section.name || section.title || bi('未命名分组', 'Untitled', lang);
              const isEditing = editingSectionId === section.id;
              const isMenuOpen = sectionMenuId === section.id;
              const isFirst = secIndex === 0;
              const isLast = secIndex === officialSections.custom.length - 1;
              const secHasUnread = items.some(
                (a) => classifyAgentGroup(a) === 'unread' || a.hasUnread || (a.unreadCount ?? 0) > 0,
              );

              return (
                <section
                  key={section.id}
                  data-testid={`sidebar-section-${section.id}`}
                  onDragOver={(e) => {
                    if (!draggingSectionId || draggingSectionId === section.id) return;
                    const types = e.dataTransfer?.types ? Array.from(e.dataTransfer.types) : [];
                    if (!types.includes('application/x-rok-section')) return;
                    e.preventDefault();
                    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
                    const rect = e.currentTarget.getBoundingClientRect();
                    const pos: 'before' | 'after' = e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
                    setSectionDropHint((cur) => (cur && cur.id === section.id && cur.pos === pos ? cur : { id: section.id, pos }));
                  }}
                  onDragLeave={(e) => {
                    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
                    setSectionDropHint((cur) => (cur && cur.id === section.id ? null : cur));
                  }}
                  onDrop={(e) => {
                    const draggedId = e.dataTransfer?.getData('application/x-rok-section');
                    if (!draggedId) return;
                    e.preventDefault();
                    const rect = e.currentTarget.getBoundingClientRect();
                    const fallbackPos: 'before' | 'after' = e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
                    const pos = sectionDropHint && sectionDropHint.id === section.id ? sectionDropHint.pos : fallbackPos;
                    void handleDropSection(draggedId, section.id, pos);
                  }}
                  className={`mb-1 relative transition-colors rounded-[10px] ${
                    draggingSectionId === section.id ? 'opacity-50' : ''
                  } ${
                    sectionDropHint && sectionDropHint.id === section.id
                      ? sectionDropHint.pos === 'before'
                        ? 'before:content-[""] before:absolute before:left-2 before:right-2 before:top-0 before:h-[2px] before:rounded-full before:bg-[var(--rok-blue-accent)]'
                        : 'after:content-[""] after:absolute after:left-2 after:right-2 after:bottom-0 after:h-[2px] after:rounded-full after:bg-[var(--rok-blue-accent)]'
                      : ''
                  }`}
                >
                  <div
                    data-testid={`sidebar-section-header-${section.id}`}
                    draggable={!isEditing}
                    onDragStart={(e) => {
                      if (isEditing) return;
                      e.dataTransfer?.setData('application/x-rok-section', section.id);
                      if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
                      setDraggingSectionId(section.id);
                      setSectionMenuId(null);
                    }}
                    onDragEnd={() => {
                      setDraggingSectionId(null);
                      setSectionDropHint(null);
                    }}
                    className="group/sec relative flex items-center justify-between gap-1 px-2.5 pt-2 pb-1 min-w-0"
                  >
                    {isEditing ? (
                      <form
                        className="flex-1 flex items-center gap-1 min-w-0"
                        onSubmit={(e) => {
                          e.preventDefault();
                          void handleRenameSection(section.id);
                        }}
                      >
                        <input
                          type="text"
                          data-testid={`sidebar-section-rename-input-${section.id}`}
                          maxLength={MAX_SECTION_TITLE_LEN}
                          value={editingSectionName}
                          onChange={(e) => setEditingSectionName(e.target.value.slice(0, MAX_SECTION_TITLE_LEN))}
                          onKeyDown={(e) => {
                            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                            if (e.key === 'Escape') setEditingSectionId(null);
                          }}
                          autoFocus
                          className="flex-1 min-w-0 h-6 px-2 rounded-md bg-[var(--rok-bg-card)] border border-[var(--rok-blue-accent)] text-[12px] text-[var(--rok-text-primary)] outline-none"
                        />
                        <button
                          type="submit"
                          aria-label={bi('保存', 'Save', lang)}
                          className="w-5 h-5 rounded hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-center text-[var(--rok-blue-accent)] cursor-pointer shrink-0"
                        >
                          <Check className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => setEditingSectionId(null)}
                          aria-label={bi('取消', 'Cancel', lang)}
                          className="w-5 h-5 rounded hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-center text-[var(--rok-text-muted)] cursor-pointer shrink-0"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </form>
                    ) : (
                      <>
                        <button
                          type="button"
                          data-testid={`sidebar-section-toggle-${section.id}`}
                          aria-expanded={!secCollapsed}
                          title={secLabel}
                          onClick={() => toggleCustomSection(section.id, secCollapsed)}
                          onContextMenu={(e) => {
                            e.preventDefault();
                            setSectionMenuId((cur) => (cur === section.id ? null : section.id));
                          }}
                          className="flex-1 min-w-0 flex items-center gap-1.5 text-left text-[12px] font-semibold text-[#686D76] dark:text-[#9CA3AF] hover:text-[var(--rok-text-primary)] cursor-pointer"
                        >
                          <ChevronDown
                            className={`w-3.5 h-3.5 shrink-0 transition-transform duration-200 ${
                              secCollapsed ? '-rotate-90' : ''
                            }`}
                          />
                          <span className="truncate whitespace-nowrap min-w-0" title={secLabel}>
                            {secLabel}
                          </span>
                          <span
                            data-testid={`sidebar-section-count-${section.id}`}
                            className="text-[11px] font-mono px-1.5 py-0 rounded-full bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)] shrink-0 whitespace-nowrap"
                          >
                            {items.length}
                          </span>
                          {secCollapsed && secHasUnread && (
                            <span
                              data-testid={`sidebar-section-unread-dot-${section.id}`}
                              title={bi('有未读消息', 'Unread messages', lang)}
                              className="rok-running-pulse w-1.5 h-1.5 rounded-full bg-[#1084FE] shrink-0"
                            />
                          )}
                        </button>
                        <div className="flex items-center gap-0.5 opacity-70 sm:opacity-0 sm:group-hover/sec:opacity-100 focus-within:opacity-100 transition-opacity shrink-0">
                          <button
                            type="button"
                            data-testid={`sidebar-section-rename-${section.id}`}
                            onClick={() => {
                              setSectionMenuId(null);
                              setEditingSectionId(section.id);
                              setEditingSectionName(secLabel.slice(0, MAX_SECTION_TITLE_LEN));
                            }}
                            title={bi('重命名分组', 'Rename section', lang)}
                            aria-label={bi('重命名分组', 'Rename section', lang)}
                            className="w-5 h-5 rounded hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-center text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] cursor-pointer"
                          >
                            <Pencil className="w-3 h-3" />
                          </button>
                          <button
                            type="button"
                            data-testid={`sidebar-section-more-${section.id}`}
                            onClick={() =>
                              setSectionMenuId((cur) => (cur === section.id ? null : section.id))
                            }
                            title={bi('更多分组操作', 'More section actions', lang)}
                            aria-label={bi('更多分组操作', 'More section actions', lang)}
                            className="w-5 h-5 rounded hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-center text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] cursor-pointer"
                          >
                            <MoreHorizontal className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            data-testid={`sidebar-section-delete-${section.id}`}
                            onClick={() => void handleDeleteSection(section)}
                            title={bi('删除分组', 'Delete section', lang)}
                            aria-label={bi('删除分组', 'Delete section', lang)}
                            className="w-5 h-5 rounded hover:bg-[var(--rok-danger)]/10 flex items-center justify-center text-[var(--rok-text-muted)] hover:text-[var(--rok-danger)] cursor-pointer"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        </div>
                      </>
                    )}
                  {isMenuOpen && (
                    <div
                      ref={sectionMenuRef}
                      data-testid={`sidebar-section-menu-${section.id}`}
                      onMouseLeave={() => setSectionMenuId(null)}
                      className={`rok-popover-spring absolute right-2 z-30 w-44 bg-[var(--rok-bg-card)] border border-[var(--rok-border)] rounded-[12px] shadow-xl py-1 text-[12.5px] ${
                        sectionMenuPlacement[section.id] === 'up' ? 'bottom-full mb-1' : 'top-full mt-1'
                      }`}
                    >
                      <button
                        type="button"
                        data-testid={`sidebar-section-edit-bots-${section.id}`}
                        onClick={() => openEditSectionBots(section)}
                        className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-[var(--rok-bg-surface-2)] text-left cursor-pointer"
                      >
                        <ListChecks className="w-3.5 h-3.5 text-[var(--rok-text-secondary)]" />
                        <span>{bi('管理分组 Bot', 'Edit Bots in section', lang)}</span>
                      </button>
                      <button
                        type="button"
                        data-testid={`sidebar-section-move-up-${section.id}`}
                        disabled={isFirst}
                        onClick={() => void handleMoveSection(section.id, 'up')}
                        className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-[var(--rok-bg-surface-2)] text-left cursor-pointer disabled:opacity-40 disabled:cursor-default"
                      >
                        <ArrowUp className="w-3.5 h-3.5 text-[var(--rok-text-secondary)]" />
                        <span>{bi('上移分组', 'Move up', lang)}</span>
                      </button>
                      <button
                        type="button"
                        data-testid={`sidebar-section-move-down-${section.id}`}
                        disabled={isLast}
                        onClick={() => void handleMoveSection(section.id, 'down')}
                        className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-[var(--rok-bg-surface-2)] text-left cursor-pointer disabled:opacity-40 disabled:cursor-default"
                      >
                        <ArrowDown className="w-3.5 h-3.5 text-[var(--rok-text-secondary)]" />
                        <span>{bi('下移分组', 'Move down', lang)}</span>
                      </button>
                      <div className="my-1 border-t border-[var(--rok-border-subtle)]" />
                      <button
                        type="button"
                        onClick={() => {
                          setSectionMenuId(null);
                          setEditingSectionId(section.id);
                          setEditingSectionName(secLabel.slice(0, MAX_SECTION_TITLE_LEN));
                        }}
                        className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-[var(--rok-bg-surface-2)] text-left cursor-pointer"
                      >
                        <Pencil className="w-3.5 h-3.5 text-[var(--rok-text-secondary)]" />
                        <span>{bi('重命名分组', 'Rename section', lang)}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDeleteSection(section)}
                        className="w-full px-3 py-1.5 flex items-center gap-2 text-[var(--rok-danger)] hover:bg-[var(--rok-danger)]/10 text-left cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        <span>{bi('删除分组', 'Delete section', lang)}</span>
                      </button>
                    </div>
                  )}
                  </div>

                  <SidebarCollapsible open={!secCollapsed}>
                    <div className="space-y-0.5">
                      {items.length > 0 ? (
                        items.map((agent) =>
                          renderAgentRow(agent, classifyAgentGroup(agent)),
                        )
                      ) : (
                        <button
                          type="button"
                          data-testid={`sidebar-section-empty-add-${section.id}`}
                          onClick={() => openEditSectionBots(section)}
                          className="w-full px-3 py-2 text-left text-[11.5px] text-[var(--rok-text-muted)] hover:text-[var(--rok-blue-accent)] hover:bg-[var(--rok-bg-surface-2)]/50 rounded-[10px] transition cursor-pointer"
                        >
                          {bi('+ 点击添加 Bot 到此分组', '+ Tap to add Bots to section', lang)}
                        </button>
                      )}
                    </div>
                  </SidebarCollapsible>
                </section>
              );
            })}

            {/* Other / Ungrouped Bots section */}
            {officialSections.others.length > 0 && (() => {
              const othersCollapsed = Boolean(collapsedSections.custom?.['__others__']);
              const othersHasUnread = officialSections.others.some(
                (a) => classifyAgentGroup(a) === 'unread' || a.hasUnread || (a.unreadCount ?? 0) > 0,
              );
              const hasTopSections =
                pinnedAgents.length > 0 || officialSections.custom.length > 0;
              const othersLabel = hasTopSections
                ? bi('其他 Bot', 'All Bots', lang)
                : bi('全部 Bot', 'All Bots', lang);
              return (
                <section data-testid="sidebar-section-others" className="mb-1">
                  <button
                    type="button"
                    data-testid="sidebar-section-toggle-others"
                    aria-expanded={!othersCollapsed}
                    title={othersLabel}
                    onClick={() => toggleCustomSection('__others__', othersCollapsed)}
                    className="w-full min-w-0 flex items-center justify-between gap-1.5 px-2.5 pt-2 pb-1 text-left text-[12px] font-semibold text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] cursor-pointer"
                  >
                    <span className="flex items-center gap-1.5 min-w-0">
                      <span className="truncate whitespace-nowrap min-w-0" title={othersLabel}>
                        {othersLabel}
                      </span>
                      <span className="text-[11px] font-mono px-1.5 py-0 rounded-full bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)] shrink-0 whitespace-nowrap">
                        {officialSections.others.length}
                      </span>
                      {othersCollapsed && othersHasUnread && (
                        <span
                          data-testid="sidebar-section-unread-dot-others"
                          title={bi('有未读消息', 'Unread messages', lang)}
                          className="rok-running-pulse w-1.5 h-1.5 rounded-full bg-[#1084FE] shrink-0"
                        />
                      )}
                    </span>
                    <ChevronDown
                      className={`w-3.5 h-3.5 shrink-0 transition-transform duration-200 ${
                        othersCollapsed ? '-rotate-90' : ''
                      }`}
                    />
                  </button>
                  <SidebarCollapsible open={!othersCollapsed}>
                    <div className="space-y-0.5">
                      {officialSections.others.map((agent) =>
                        renderAgentRow(agent, classifyAgentGroup(agent)),
                      )}
                    </div>
                  </SidebarCollapsible>
                </section>
              );
            })()}
              </div>
            )}
          </>
        )}
        {hiddenAgents.length > 0 && (
          <div className="px-2 pt-2">
            <button
              type="button"
              data-testid="sidebar-hidden-bots-btn"
              onClick={() => setHiddenDrawerOpen(true)}
              className="w-full h-8 px-2.5 rounded-[10px] flex items-center justify-between text-[12px] text-[var(--rok-text-secondary)] hover:bg-[#1c1c1c0a] dark:hover:bg-white/10 cursor-pointer"
            >
              <span className="flex items-center gap-1.5">
                <EyeOff className="w-3.5 h-3.5" />
                <span>{bi('已隐藏 Bot', 'Hidden Bots', lang)}</span>
              </span>
              <span className="text-[11px] font-mono px-1.5 rounded-full bg-[var(--rok-bg-surface-2)]">
                {hiddenAgents.length}
              </span>
            </button>
          </div>
        )}
      </div>

      {multiSelectMode && (
        <div
          data-testid="sidebar-batch-bar"
          className="mx-2 mb-1.5 px-2.5 py-2 rounded-[12px] bg-[var(--rok-surface-elevated)] border border-[var(--rok-hairline-ring)] shadow-sm flex items-center justify-between gap-1.5 text-[12px] shrink-0"
        >
          <span className="font-semibold truncate">
            {bi(`已选 ${selectedBatchIds.length}`, `${selectedBatchIds.length} selected`, lang)}
          </span>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              data-testid="sidebar-batch-pin-btn"
              disabled={selectedBatchIds.length === 0 || batchBusy}
              onClick={() => void handleBatchPin()}
              className="h-7 px-2 rounded-[8px] bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] font-medium disabled:opacity-40 cursor-pointer"
            >
              {bi('置顶', 'Pin', lang)}
            </button>
            <button
              type="button"
              data-testid="sidebar-batch-hide-btn"
              disabled={selectedBatchIds.length === 0 || batchBusy}
              onClick={() => void handleBatchHide()}
              className="h-7 px-2 rounded-[8px] bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] font-medium disabled:opacity-40 cursor-pointer"
            >
              {bi('隐藏', 'Hide', lang)}
            </button>
            <button
              type="button"
              data-testid="sidebar-batch-delete-btn"
              disabled={selectedBatchIds.length === 0 || batchBusy}
              onClick={() => void handleBatchDelete()}
              className="h-7 px-2 rounded-[8px] bg-[var(--rok-danger)]/15 text-[var(--rok-danger)] font-medium disabled:opacity-40 cursor-pointer"
            >
              {bi('删除', 'Delete', lang)}
            </button>
            <button
              type="button"
              data-testid="sidebar-batch-cancel-btn"
              onClick={() => {
                setMultiSelectMode(false);
                setSelectedBatchIds([]);
              }}
              aria-label={bi('取消多选', 'Cancel multi-select', lang)}
              className="w-7 h-7 rounded-[8px] hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-center cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Bottom footer: [32px User Avatar + Name -> AccountSwitcher] + [Settings] + [Apps icon] */}
      <div className="h-[52px] px-3 bg-[var(--rok-surface-sidebar)] border-t border-[var(--rok-border-subtle)] flex items-center justify-between gap-2 shrink-0 relative">
        <button
          type="button"
          data-testid="sidebar-settings-btn"
          onClick={() => setAccountMenuOpen((v) => !v)}
          onContextMenu={(e) => {
            e.preventDefault();
            setAccountMenuOpen(true);
          }}
          aria-expanded={accountMenuOpen}
          aria-label={bi('切换账号与个人资料', 'Switch account & profile', lang)}
          title={bi('账号菜单', 'Account menu', lang)}
          className="flex items-center gap-2.5 min-w-0 py-1 px-1 rounded-[10px] hover:bg-[#1c1c1c0a] dark:hover:bg-white/10 transition cursor-pointer"
        >
          <span className="w-8 h-8 rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] flex items-center justify-center text-[12px] font-bold text-[var(--rok-text-primary)] shrink-0 overflow-hidden">
            {profile.avatarDataUrl ? (
              <img
                src={profile.avatarDataUrl}
                alt={userName}
                width={32}
                height={32}
                decoding="async"
                loading="lazy"
                className="w-full h-full object-cover"
              />
            ) : (
              userInitial
            )}
          </span>
          <span className="text-[13.5px] font-medium text-[var(--rok-text-primary)] truncate">
            {userName}
          </span>
        </button>

        {accountMenuOpen && (
          <>
            <div
              className="fixed inset-0 z-40"
              onClick={() => setAccountMenuOpen(false)}
            />
            <div
              data-testid="sidebar-account-popover"
              className="rok-menu-opaque absolute left-3 bottom-14 z-50 w-56 rounded-[14px] overflow-hidden text-[13px] py-1"
            >
              <SidebarUpdateAccountRow lang={lang} onClick={handleOpenUpdateFromMenu} />

              <button
                type="button"
                data-testid="sidebar-account-changelog-btn"
                onClick={() => {
                  setAccountMenuOpen(false);
                  setChangelogOpen(true);
                }}
                className="w-full px-3.5 py-2 flex items-center gap-2.5 hover:bg-[var(--rok-bg-surface-2)] text-left cursor-pointer text-[var(--rok-text-primary)]"
              >
                <Sparkles className="w-4 h-4 text-[var(--rok-text-secondary)]" />
                <span>{bi('更新日志', 'Changelog', lang)}</span>
              </button>

              <button
                type="button"
                data-testid="sidebar-account-settings-btn"
                onClick={() => {
                  setAccountMenuOpen(false);
                  openSettings('account');
                }}
                className="w-full px-3.5 py-2 flex items-center gap-2.5 hover:bg-[var(--rok-bg-surface-2)] text-left cursor-pointer text-[var(--rok-text-primary)]"
              >
                <Settings className="w-4 h-4 text-[var(--rok-text-secondary)]" />
                <span>{bi('设置', 'Settings', lang)}</span>
              </button>

              <div className="my-1 border-t border-[var(--rok-border-subtle)]" />

              {accounts.length > 1 && (
                <div className="py-0.5 max-h-40 overflow-y-auto border-b border-[var(--rok-border-subtle)] mb-1">
                  <div className="px-3.5 py-1 text-[10.5px] font-semibold text-[var(--rok-text-muted)]">
                    {bi('切换账号', 'Switch Account', lang)}
                  </div>
                  {accounts.map((acc) => {
                    const isCurrent = acc.id === activeAccount?.id;
                    return (
                      <button
                        key={acc.id}
                        type="button"
                        data-testid={`sidebar-switch-account-${acc.id}`}
                        disabled={switchingAccountId === acc.id}
                        onClick={() => void handleQuickSwitchAccount(acc.id)}
                        className="w-full px-3.5 py-1.5 flex items-center justify-between gap-2 hover:bg-[var(--rok-bg-surface-2)] text-left cursor-pointer"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="text-[12.5px] font-medium truncate">{acc.label}</div>
                          <div className="text-[11px] text-[var(--rok-text-muted)] truncate">
                            {acc.user?.username ? `@${acc.user.username}` : acc.gatewayUrl}
                          </div>
                        </div>
                        {isCurrent && (
                          <Check className="w-3.5 h-3.5 text-[var(--rok-text-primary)] shrink-0" />
                        )}
                      </button>
                    );
                  })}
                </div>
              )}

              <button
                type="button"
                data-testid="sidebar-account-add-btn"
                onClick={() => {
                  setAccountMenuOpen(false);
                  setAccountSwitcherOpen(true);
                }}
                className="w-full px-3.5 py-2 flex items-center gap-2.5 hover:bg-[var(--rok-bg-surface-2)] text-left cursor-pointer text-[var(--rok-text-primary)]"
              >
                <UserPlus className="w-4 h-4 text-[var(--rok-text-secondary)]" />
                <span>{bi('账户与连接', 'Accounts & Host', lang)}</span>
              </button>

              <button
                type="button"
                data-testid="sidebar-account-logout-btn"
                onClick={() => {
                  setAccountMenuOpen(false);
                  setRoute('login');
                }}
                className="w-full px-3.5 py-2 flex items-center gap-2.5 hover:bg-[var(--rok-bg-surface-2)] text-left cursor-pointer text-[var(--rok-text-secondary)]"
              >
                <LogOut className="w-4 h-4" />
                <span>{bi('退出登录', 'Sign out', lang)}</span>
              </button>
            </div>
          </>
        )}

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            data-testid="sidebar-open-settings-btn"
            onClick={() => openSettings('account')}
            aria-label={bi('设置', 'Settings', lang)}
            title={bi('设置', 'Settings', lang)}
            className="w-8 h-8 rounded-[10px] flex items-center justify-center text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] hover:bg-[#1c1c1c0d] dark:hover:bg-white/10 transition cursor-pointer shrink-0"
          >
            <Settings className="w-4 h-4" />
          </button>

          {workbenchTabs.length > 0 && (
            <button
              type="button"
              data-testid="sidebar-workbench-btn"
              onClick={() =>
                workspaceMode === 'workbench'
                  ? closeWorkbench()
                  : openWorkbenchTab(workbenchTabs[0]!.id)
              }
              aria-label={bi('工作台', 'Workbench', lang)}
              title={bi('工作台', 'Workbench', lang)}
              className={`w-8 h-8 rounded-[10px] flex items-center justify-center transition cursor-pointer shrink-0 ${
                workspaceMode === 'workbench'
                  ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)]'
                  : 'text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] hover:bg-[#1c1c1c0d] dark:hover:bg-white/10'
              }`}
            >
              <Terminal className="w-4 h-4" />
            </button>
          )}

          <button
            type="button"
            data-testid="sidebar-connectors-btn"
            onClick={() => openConnectors('catalog')}
            aria-label={bi('连接应用', 'Connectors', lang)}
            title={bi('连接应用', 'Connectors', lang)}
            className="w-8 h-8 rounded-[10px] flex items-center justify-center text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] hover:bg-[#1c1c1c0d] dark:hover:bg-white/10 transition cursor-pointer relative shrink-0"
          >
            <LayoutGrid className="w-4 h-4" />
            <SidebarCuaReadyDot isAdmin={isAdmin} />
          </button>

          <SidebarUpdateDownloadButton lang={lang} onOpenUpdates={handleOpenUpdates} />
        </div>
      </div>

      {/* Mobile New sheet */}
      {isCompact && newMenuOpen && (
        <div
          className="fixed inset-0 z-50 bg-black/40 flex items-end"
          onClick={() => setNewMenuOpen(false)}
        >
          <div
            className="w-full bg-[var(--rok-bg-card)] rounded-t-[28px] p-4 pb-8 space-y-2 border-t border-[var(--rok-border)]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="w-10 h-1 rounded-full bg-[var(--rok-border)] mx-auto mb-3" />
            <h3 className="text-[17px] font-bold px-2 mb-2">{bi('新建', 'New', lang)}</h3>
            <button
              type="button"
              data-testid="sidebar-new-bot-btn"
              onClick={() => {
                setNewMenuOpen(false);
                setNewBotOpen(true);
              }}
              className="w-full flex items-center gap-3 p-3 rounded-[16px] hover:bg-[var(--rok-bg-surface-2)] text-left"
            >
              <div className="w-11 h-11 rounded-full border border-[var(--rok-border)] flex items-center justify-center">
                <Bot className="w-5 h-5" />
              </div>
              <div>
                <div className="font-semibold text-[15px]">{bi('新建 Bot', 'New Bot', lang)}</div>
                <div className="text-[13px] text-[var(--rok-text-secondary)]">
                  {bi('创建一个新的专属 AI 助手', 'Create a new personal AI assistant', lang)}
                </div>
              </div>
            </button>
            <button
              type="button"
              data-testid="sidebar-new-group-btn"
              onClick={() => {
                setNewMenuOpen(false);
                setNewGroupOpen(true);
              }}
              className="w-full flex items-center gap-3 p-3 rounded-[16px] hover:bg-[var(--rok-bg-surface-2)] text-left"
            >
              <div className="w-11 h-11 rounded-full border border-[var(--rok-border)] flex items-center justify-center">
                <Users className="w-5 h-5" />
              </div>
              <div>
                <div className="font-semibold text-[15px]">{bi('新建群组', 'New Group', lang)}</div>
                <div className="text-[13px] text-[var(--rok-text-secondary)]">
                  {bi('拉多个 Bot 在同一群聊中协作', 'Bring several Bots into one group chat', lang)}
                </div>
              </div>
            </button>
            <button
              type="button"
              data-testid="sidebar-new-section-btn"
              onClick={() => {
                setNewMenuOpen(false);
                openNewSectionModal();
              }}
              className="w-full flex items-center gap-3 p-3 rounded-[16px] hover:bg-[var(--rok-bg-surface-2)] text-left"
            >
              <div className="w-11 h-11 rounded-full border border-[var(--rok-border)] flex items-center justify-center">
                <ListPlus className="w-5 h-5" />
              </div>
              <div>
                <div className="font-semibold text-[15px]">{bi('新建分组', 'New Section', lang)}</div>
                <div className="text-[13px] text-[var(--rok-text-secondary)]">
                  {bi('创建自定义 Bot 侧栏分组', 'Organize Bots into custom sidebar sections', lang)}
                </div>
              </div>
            </button>
          </div>
        </div>
      )}

      {/* Row context menu */}
      {contextMenuNode}

      {/* Bell right-click context menu (Mark all read & Notifications) */}
      {bellMenu && (
        <div
          className="fixed inset-0 z-[65]"
          onClick={() => setBellMenu(null)}
          onContextMenu={(e) => {
            e.preventDefault();
            setBellMenu(null);
          }}
        >
          <div
            data-testid="sidebar-bell-context-menu"
            style={{
              left: Math.max(
                8,
                Math.min(
                  bellMenu.x,
                  (typeof window !== 'undefined' ? window.innerWidth : 400) - 200,
                ),
              ),
              top: Math.max(
                8,
                Math.min(
                  bellMenu.y,
                  (typeof window !== 'undefined' ? window.innerHeight : 600) - 108,
                ),
              ),
              '--rok-pop-origin': '0% 0%',
            } as React.CSSProperties}
            className="rok-menu-opaque rok-pop-spring fixed w-48 rounded-[14px] py-1.5 text-[13.5px]"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              data-testid="sidebar-mark-all-read"
              onClick={() => {
                setBellMenu(null);
                void markAllAgentsRead()
                  .then(() =>
                    pushToast(bi('已全部标为已读', 'Marked all read', lang), 'success'),
                  )
                  .catch((err) =>
                    pushToast(err instanceof Error ? err.message : 'Failed', 'danger'),
                  );
              }}
              className="w-full px-3.5 py-2 flex items-center gap-2.5 hover:bg-[var(--rok-bg-surface-2)] text-left cursor-pointer text-[var(--rok-text-primary)]"
            >
              <CheckCheck className="w-4 h-4 shrink-0" />
              <span>{bi('全部已读', 'Mark all read', lang)}</span>
              {unreadBotCount > 0 && (
                <span className="ml-auto px-1.5 py-0.5 rounded-full bg-[var(--rok-blue-accent)]/12 text-[var(--rok-blue-accent)] text-[11px] font-semibold tabular-nums">
                  {unreadBotCount}
                </span>
              )}
            </button>
            <button
              type="button"
              data-testid="sidebar-bell-open-notifications"
              onClick={() => {
                setBellMenu(null);
                setNotificationsOpen(true);
              }}
              className="w-full px-3.5 py-2 flex items-center gap-2.5 hover:bg-[var(--rok-bg-surface-2)] text-left cursor-pointer text-[var(--rok-text-primary)]"
            >
              <Bell className="w-4 h-4 shrink-0" />
              <span>{bi('通知中心', 'Notifications', lang)}</span>
              {unreadNotificationCount > 0 && (
                <span className="ml-auto px-1.5 py-0.5 rounded-full bg-[var(--rok-blue-accent)]/12 text-[var(--rok-blue-accent)] text-[11px] font-semibold tabular-nums">
                  {unreadNotificationCount}
                </span>
              )}
            </button>
          </div>
        </div>
      )}

      {/* Delete confirmation */}
      {confirmDeleteNode}
      {/* New Custom Bot Section Modal */}
      {newSectionModalNode}

      {/* Edit Bots in Custom Section Modal */}
      {Boolean(editBotsSection) && (
      <Modal
        open={Boolean(editBotsSection)}
        onClose={() => setEditBotsSection(null)}
        title={
          editBotsSection
            ? bi(
                `管理分组 Bot · ${editBotsSection.name || editBotsSection.title || ''}`,
                `Edit Bots · ${editBotsSection.name || editBotsSection.title || ''}`,
                lang,
              )
            : bi('管理分组 Bot', 'Edit Bots in section', lang)
        }
        testId="edit-section-bots-modal"
      >
        <form onSubmit={handleSaveEditSectionBots} className="p-4 space-y-4">
          <div className="flex items-center justify-between">
            <span className="text-[13px] font-semibold text-[var(--rok-text-secondary)]">
              {bi('勾选要包含在此分组的 Bot', 'Select Bots included in this section', lang)}
            </span>
            <span className="text-[12px] font-mono text-[var(--rok-text-muted)]">
              {editBotsAgentIds.length}
            </span>
          </div>

          <div className="max-h-64 overflow-y-auto border border-[var(--rok-border)] rounded-[14px] divide-y divide-[var(--rok-border)]">
            {agents.filter((a) => !a.isHiddenFromSidebar).length === 0 ? (
              <div className="p-4 text-center text-[13px] text-[var(--rok-text-muted)]">
                {bi('暂无可添加的 Bot', 'No Bots available', lang)}
              </div>
            ) : (
              agents
                .filter((a) => !a.isHiddenFromSidebar)
                .map((bot) => {
                  const checked = editBotsAgentIds.includes(bot.id);
                  const members = bot.isGroup
                    ? (bot.memberIds ?? [])
                        .map((id) => agentMap.get(id))
                        .filter((x): x is AgentSummary => Boolean(x))
                    : [];
                  return (
                    <button
                      key={bot.id}
                      type="button"
                      data-testid={`edit-section-bot-${bot.id}`}
                      onClick={() =>
                        setEditBotsAgentIds((prev) =>
                          prev.includes(bot.id)
                            ? prev.filter((id) => id !== bot.id)
                            : [...prev, bot.id],
                        )
                      }
                      className="w-full px-3 py-2.5 flex items-center gap-3 hover:bg-[var(--rok-bg-surface-2)]/60 text-left cursor-pointer"
                    >
                      <RokBotLivingAvatar
                        id={bot.id}
                        name={bot.name}
                        avatarStyle={(bot as { avatarStyle?: string }).avatarStyle}
                        avatarShape={(bot as { avatarShape?: string }).avatarShape}
                        avatarColor={(bot as { avatarColor?: string }).avatarColor}
                        avatarUrl={bot.avatarUrl}
                        avatarDataUrl={bot.avatarDataUrl}
                        isGroup={bot.isGroup}
                        memberAgents={members}
                        idleAnimated={false}
                        size={32}
                      />
                      <div className="flex-1 min-w-0">
                        <div className="text-[13.5px] font-medium truncate">{bot.name}</div>
                        {bot.title && (
                          <div className="text-[11.5px] text-[var(--rok-text-muted)] truncate">
                            {bot.title}
                          </div>
                        )}
                      </div>
                      <div
                        className={`w-5 h-5 rounded-full border flex items-center justify-center shrink-0 ${
                          checked
                            ? 'bg-[var(--rok-accent)] border-[var(--rok-accent)] text-[var(--rok-accent-text)]'
                            : 'border-[var(--rok-border)]'
                        }`}
                      >
                        {checked && <Check className="w-3.5 h-3.5" />}
                      </div>
                    </button>
                  );
                })
            )}
          </div>

          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={() => setEditBotsSection(null)}
              className="h-9 px-4 rounded-full bg-[var(--rok-bg-surface-2)] text-[14px] font-medium cursor-pointer"
            >
              {bi('取消', 'Cancel', lang)}
            </button>
            <button
              type="submit"
              data-testid="edit-section-bots-save-btn"
              disabled={savingSection}
              className="h-9 px-5 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[14px] font-semibold disabled:opacity-40 cursor-pointer"
            >
              {savingSection ? bi('保存中…', 'Saving…', lang) : bi('保存', 'Save', lang)}
            </button>
          </div>
        </form>
      </Modal>
      )}

      {hiddenDrawerOpen && (
      <Modal
        open={hiddenDrawerOpen}
        onClose={() => setHiddenDrawerOpen(false)}
        title={bi('已隐藏的 Bot', 'Hidden Bots', lang)}
        maxWidthClass="max-w-md"
      >
        <div data-testid="hidden-bots-drawer" className="p-4 space-y-2.5">
          {hiddenAgents.length === 0 ? (
            <p className="text-[13px] text-[var(--rok-text-muted)] text-center py-6">
              {bi('当前没有被隐藏的 Bot', 'No hidden bots right now', lang)}
            </p>
          ) : (
            hiddenAgents.map((agent) => (
              <div
                key={agent.id}
                className="flex items-center justify-between gap-3 px-3 py-2 rounded-[12px] bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border-subtle)]"
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <RokBotLivingAvatar id={agent.id} name={agent.name} idleAnimated={false} size={32} />
                  <div className="min-w-0">
                    <div className="text-[13.5px] font-normal text-[#141416] dark:text-[#F3F4F6] truncate">{agent.name}</div>
                    {typeof agent.subtitle === 'string' && agent.subtitle && (
                      <div className="text-[11.5px] text-[var(--rok-text-muted)] truncate">
                        {agent.subtitle}
                      </div>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  data-testid={`hidden-bot-unhide-${agent.id}`}
                  onClick={() => {
                    void api
                      .setAgentHiddenFromSidebar(agent.id, false)
                      .then(async () => {
                        await loadAgents();
                        pushToast(bi(`已恢复 ${agent.name}`, `Restored ${agent.name}`, lang), 'success');
                      });
                  }}
                  className="h-8 px-3 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[12px] font-medium flex items-center gap-1 shrink-0 cursor-pointer"
                >
                  <Eye className="w-3.5 h-3.5" />
                  <span>{bi('恢复', 'Unhide', lang)}</span>
                </button>
              </div>
            ))
          )}
        </div>
      </Modal>
      )}
    </aside>
  );
};

export const Sidebar = React.memo(SidebarInner);
Sidebar.displayName = 'Sidebar';
