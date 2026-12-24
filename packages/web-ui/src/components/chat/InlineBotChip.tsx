import React from 'react';
import { Users } from 'lucide-react';
import type { AgentSummary } from '@rokbot/protocol';
import { resolveAvatarColorHex } from '@/lib/avatar-shapes';
import { bi } from '@/lib/i18n';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { RokBotLivingAvatar } from '@/components/common/LivingAvatar';

export function renderHighlightedText(segment: string, query?: string): React.ReactNode {
  const q = query?.trim();
  if (!q) return segment;
  const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(${escaped})`, 'gi');
  if (!re.test(segment)) return segment;
  return segment.split(re).map((chunk, i) =>
    chunk.toLowerCase() === q.toLowerCase() ? (
      <mark
        key={i}
        data-testid="chat-find-mark"
        className="bg-[#FEF08A] dark:bg-[#854D0E]/70 text-inherit rounded-[3px] px-0.5"
      >
        {chunk}
      </mark>
    ) : (
      <React.Fragment key={i}>{chunk}</React.Fragment>
    ),
  );
}

export const InlineBotChip: React.FC<{
  agent: AgentSummary;
  inUserBubble?: boolean;
}> = ({ agent, inUserBubble = false }) => {
  const selectAgent = useRosterStore((s) => s.selectAgent);
  const hex = resolveAvatarColorHex(
    (agent as { avatarColor?: string }).avatarColor,
    agent.id,
  );

  return (
    <button
      type="button"
      data-testid={`mention-chip-${agent.id}`}
      onClick={(e) => {
        e.stopPropagation();
        selectAgent(agent.id);
      }}
      style={
        inUserBubble
          ? { backgroundColor: 'rgba(255, 255, 255, 0.16)' }
          : { color: hex }
      }
      className={`inline-flex items-center gap-1 px-1 py-[1px] mx-0.5 rounded-full align-baseline text-[13.5px] font-medium cursor-pointer transition active:opacity-60 ${
        inUserBubble
          ? 'text-current hover:opacity-85'
          : 'hover:bg-black/[0.05] dark:hover:bg-white/[0.08]'
      }`}
    >
      <RokBotLivingAvatar
        id={agent.id}
        name={agent.name}
        avatarStyle={(agent as { avatarStyle?: string }).avatarStyle}
        avatarShape={(agent as { avatarShape?: string }).avatarShape}
        avatarColor={(agent as { avatarColor?: string }).avatarColor}
        avatarUrl={agent.avatarUrl}
        avatarDataUrl={agent.avatarDataUrl}
        size={15}
      />
      <span>{agent.name}</span>
    </button>
  );
};

export const InlineEveryoneChip: React.FC<{ inUserBubble?: boolean }> = ({
  inUserBubble = false,
}) => {
  const lang = useSessionStore((s) => s.lang);
  return (
    <span
      data-testid="mention-chip-everyone"
      className={`inline-flex items-center gap-1 px-1.5 py-[1px] mx-0.5 rounded-full align-baseline text-[13.5px] font-medium ${
        inUserBubble
          ? 'bg-white/16 text-current'
          : 'bg-[var(--rok-blue-accent)]/10 text-[var(--rok-blue-accent)]'
      }`}
    >
      <Users className="w-3.5 h-3.5 shrink-0" />
      <span>{bi('所有人', 'everyone', lang)}</span>
    </span>
  );
};

const BARE_URL_RE = /(https?:\/\/[^\s<>)"'`]+)/gi;

function renderTextSegmentWithOptionalUrls(
  segment: string,
  query: string | undefined,
  linkifyUrls: boolean,
  inUserBubble: boolean,
): React.ReactNode {
  if (!linkifyUrls || !segment.includes('http')) {
    return renderHighlightedText(segment, query);
  }
  const parts: React.ReactNode[] = [];
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let keyIdx = 0;
  BARE_URL_RE.lastIndex = 0;
  while ((match = BARE_URL_RE.exec(segment)) !== null) {
    const rawUrl = match[1]!;
    const cleaned = rawUrl.replace(/[.,;:!?]+$/, '');
    const trailing = rawUrl.slice(cleaned.length);
    if (match.index > lastIdx) {
      parts.push(
        <React.Fragment key={`ut-${keyIdx++}`}>
          {renderHighlightedText(segment.slice(lastIdx, match.index), query)}
        </React.Fragment>,
      );
    }
    parts.push(
      <a
        key={`ua-${keyIdx++}`}
        href={cleaned}
        target="_blank"
        rel="noopener noreferrer"
        data-testid="bare-url-link"
        onClick={(e) => e.stopPropagation()}
        className={`underline underline-offset-[3px] decoration-current/35 hover:decoration-current/75 break-all transition-opacity hover:opacity-80 active:opacity-60 ${
          inUserBubble ? 'text-current' : 'text-inherit font-medium'
        }`}
      >
        {renderHighlightedText(cleaned, query)}
      </a>,
    );
    if (trailing) {
      parts.push(
        <React.Fragment key={`utr-${keyIdx++}`}>
          {renderHighlightedText(trailing, query)}
        </React.Fragment>,
      );
    }
    lastIdx = BARE_URL_RE.lastIndex;
  }
  if (lastIdx === 0) return renderHighlightedText(segment, query);
  if (lastIdx < segment.length) {
    parts.push(
      <React.Fragment key={`ut-${keyIdx++}`}>
        {renderHighlightedText(segment.slice(lastIdx), query)}
      </React.Fragment>,
    );
  }
  return <>{parts}</>;
}

const botChipMatcherCache = new WeakMap<
  readonly AgentSummary[],
  { byLowerName: Map<string, AgentSummary>; regexSource: string }
>();

function getBotChipMatcher(agents: readonly AgentSummary[]) {
  let cached = botChipMatcherCache.get(agents);
  if (!cached) {
    // Sort known agent names longest-first so multi-word names match before prefixes
    const sortedNames = [...agents]
      .filter((a) => a.name && a.name.trim().length > 0)
      .sort((a, b) => b.name.length - a.name.length);
    const byLowerName = new Map<string, AgentSummary>();
    for (const a of sortedNames) {
      byLowerName.set(a.name.toLowerCase(), a);
    }
    const escapedNames = sortedNames.map((a) =>
      a.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
    );
    const patternParts = ['everyone', '所有人', ...escapedNames];
    const regexSource = `(^|[\\s(\\[【"'「（])(@(?:${patternParts.join('|')}))(?=$|[\\s,.;:!?，。；：！？)）\\]】'"\`])`;
    cached = { byLowerName, regexSource };
    botChipMatcherCache.set(agents, cached);
  }
  return cached;
}

/**
 * Splits a plain text string into text fragments (with optional bare URL linkification & search highlighting)
 * and clickable 15px avatar-tinted inline `[Bot]` / `@everyone` chips, preventing email false positives.
 */
export function renderTextWithBotChips(
  text: string,
  agents: readonly AgentSummary[],
  opts?: { highlightQuery?: string; inUserBubble?: boolean; linkifyUrls?: boolean },
): React.ReactNode {
  if (!text) return text;
  const hq = opts?.highlightQuery;
  const inUserBubble = Boolean(opts?.inUserBubble);
  const linkifyUrls = Boolean(opts?.linkifyUrls);

  if (!text.includes('@')) {
    return renderTextSegmentWithOptionalUrls(text, hq, linkifyUrls, inUserBubble);
  }

  const { byLowerName, regexSource } = getBotChipMatcher(agents);
  // Require start of string or whitespace / opening punctuation before @ to prevent email false positives (foo@BotName)
  const re = new RegExp(regexSource, 'gi');

  const out: React.ReactNode[] = [];
  let lastIndex = 0;
  let m: RegExpExecArray | null;
  let keyIdx = 0;

  while ((m = re.exec(text)) !== null) {
    const prefix = m[1] ?? '';
    const token = m[2]!;
    const tokenStart = m.index + prefix.length;
    if (tokenStart > lastIndex) {
      out.push(
        <React.Fragment key={`t-${keyIdx++}`}>
          {renderTextSegmentWithOptionalUrls(text.slice(lastIndex, tokenStart), hq, linkifyUrls, inUserBubble)}
        </React.Fragment>,
      );
    }
    const rawName = token.slice(1).toLowerCase();
    if (rawName === 'everyone' || rawName === '所有人') {
      out.push(<InlineEveryoneChip key={`c-${keyIdx++}`} inUserBubble={inUserBubble} />);
    } else {
      const matched = byLowerName.get(rawName);
      if (matched) {
        out.push(
          <InlineBotChip
            key={`c-${keyIdx++}`}
            agent={matched}
            inUserBubble={inUserBubble}
          />,
        );
      } else {
        out.push(
          <React.Fragment key={`t-${keyIdx++}`}>
            {renderTextSegmentWithOptionalUrls(token, hq, linkifyUrls, inUserBubble)}
          </React.Fragment>,
        );
      }
    }
    lastIndex = re.lastIndex;
  }

  if (lastIndex === 0) {
    return renderTextSegmentWithOptionalUrls(text, hq, linkifyUrls, inUserBubble);
  }
  if (lastIndex < text.length) {
    out.push(
      <React.Fragment key={`t-${keyIdx++}`}>
        {renderTextSegmentWithOptionalUrls(text.slice(lastIndex), hq, linkifyUrls, inUserBubble)}
      </React.Fragment>,
    );
  }
  return <>{out}</>;
}
