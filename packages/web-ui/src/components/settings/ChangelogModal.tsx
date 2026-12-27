import React, { useEffect, useMemo, useState } from 'react';
import { Sparkles, X } from 'lucide-react';
import { isChineseLocale, normalizeLocaleCode } from '@rokbot/protocol';
import { bi } from '@/lib/i18n';
import {
  BUILTIN_CHANGELOG,
  fetchRemoteChangelogRelease,
  filterBulletsForPlatform,
  mergeChangelog,
  type ChangelogPlatform,
  type ChangelogRelease,
} from '@/lib/changelog';
import { getDesktopBridge } from '@/transport/desktop-bridge';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';

export interface ChangelogListProps {
  maxInitial?: number;
  latestRemoteNotes?: string | null;
  latestRemoteNotesZh?: string | null;
  latestRemoteNotesEn?: string | null;
  latestRemoteNotesByLocale?: Record<string, string> | null;
  latestRemoteVersion?: string | null;
  compact?: boolean;
  platform?: ChangelogPlatform;
}

export function detectChangelogPlatform(): ChangelogPlatform {
  const b = getDesktopBridge();
  if (b?.platform === 'win32') return 'win';
  if (b?.platform === 'darwin') return 'mac';
  if (b?.platform === 'linux') return 'linux';
  return 'web';
}

export const ChangelogList: React.FC<ChangelogListProps> = ({
  maxInitial,
  latestRemoteNotes,
  latestRemoteNotesZh,
  latestRemoteNotesEn,
  latestRemoteNotesByLocale,
  latestRemoteVersion,
  compact = false,
  platform,
}) => {
  const resolvedPlatform = platform ?? detectChangelogPlatform();
  const lang = useSessionStore((s) => s.lang);
  const [remoteRelease, setRemoteRelease] = useState<ChangelogRelease | null>(null);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void fetchRemoteChangelogRelease(undefined, resolvedPlatform).then((res) => {
      if (!cancelled && res) {
        setRemoteRelease(res);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [resolvedPlatform]);

  const releases = useMemo(() => {
    const splitLines = (raw: string | null | undefined) =>
      raw
        ? filterBulletsForPlatform(
            raw
              .split(/\r?\n|;\s+|；/)
              .map((l) => l.replace(/^\s*(?:[-*•]|\d+[.)、])\s*/, '').trim())
              .filter(Boolean),
            resolvedPlatform,
          )
        : [];
    const fallbackLines = splitLines(latestRemoteNotes);
    const zhLines = splitLines(
      latestRemoteNotesZh || latestRemoteNotesByLocale?.['zh-CN'] || latestRemoteNotesByLocale?.zh,
    );
    const enLines = splitLines(latestRemoteNotesEn || latestRemoteNotesByLocale?.en);
    const effectiveZh = zhLines.length > 0 ? zhLines : fallbackLines.length > 0 ? fallbackLines : enLines;
    const effectiveEn = enLines.length > 0 ? enLines : fallbackLines.length > 0 ? fallbackLines : zhLines;
    const highlightsByLocale: Record<string, string[]> = {};
    if (latestRemoteNotesByLocale && typeof latestRemoteNotesByLocale === 'object') {
      for (const [loc, text] of Object.entries(latestRemoteNotesByLocale)) {
        const b = splitLines(text);
        if (b.length > 0) highlightsByLocale[loc] = b;
      }
    }
    const manualRemote: ChangelogRelease | null =
      latestRemoteVersion && (effectiveZh.length > 0 || effectiveEn.length > 0)
        ? {
            version: latestRemoteVersion.trim().replace(/^v/i, ''),
            date: '',
            highlightsZh: effectiveZh,
            highlightsEn: effectiveEn,
            ...(Object.keys(highlightsByLocale).length > 0 ? { highlightsByLocale } : {}),
          }
        : remoteRelease;
    return mergeChangelog(manualRemote, BUILTIN_CHANGELOG, resolvedPlatform);
  }, [
    latestRemoteNotes,
    latestRemoteNotesZh,
    latestRemoteNotesEn,
    latestRemoteNotesByLocale,
    latestRemoteVersion,
    remoteRelease,
    resolvedPlatform,
  ]);

  const canToggle = Boolean(maxInitial && releases.length > maxInitial);
  const visible = canToggle && !expanded ? releases.slice(0, maxInitial) : releases;
  const normalizedLang = normalizeLocaleCode(lang);

  return (
    <div data-testid="changelog-list" className={compact ? 'space-y-2.5' : 'space-y-3'}>
      {visible.map((rel, idx) => {
        const byLocaleHit = rel.highlightsByLocale?.[normalizedLang];
        const bullets =
          byLocaleHit && byLocaleHit.length > 0
            ? byLocaleHit
            : isChineseLocale(lang)
              ? rel.highlightsZh
              : rel.highlightsEn;
        return (
          <div
            key={rel.version}
            data-testid={`changelog-entry-${rel.version}`}
            className={`${
              compact ? 'p-3 rounded-[12px]' : 'p-4 rounded-[14px]'
            } bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border-subtle)] space-y-2`}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <span className="text-[13px] font-semibold font-mono text-[var(--rok-text-primary)]">
                  v{rel.version}
                </span>
                {idx === 0 && (
                  <span className="h-4.5 px-1.5 rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-border)] text-[10px] font-medium text-[var(--rok-text-secondary)] inline-flex items-center">
                    {bi('最新', 'Latest', lang)}
                  </span>
                )}
              </div>
              {rel.date && (
                <span className="text-[11px] font-mono text-[var(--rok-text-muted)] shrink-0">
                  {rel.date}
                </span>
              )}
            </div>
            <ul className="space-y-1 text-[12px] leading-relaxed text-[var(--rok-text-secondary)] list-disc pl-4">
              {bullets.map((line, bIdx) => (
                <li key={bIdx}>{line}</li>
              ))}
            </ul>
          </div>
        );
      })}

      {canToggle && (
        <button
          type="button"
          data-testid="changelog-toggle-all-btn"
          onClick={() => setExpanded((prev) => !prev)}
          className="text-[11.5px] font-medium text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] cursor-pointer transition"
        >
          {expanded
            ? bi('收起历史版本', 'Show less', lang)
            : bi(`查看全部历史版本 (${releases.length})`, `View all releases (${releases.length})`, lang)}
        </button>
      )}
    </div>
  );
};

export const ChangelogModal: React.FC = () => {
  const open = useUiStore((s) => s.changelogOpen);
  const setChangelogOpen = useUiStore((s) => s.setChangelogOpen);
  const openSettings = useUiStore((s) => s.openSettings);
  const lang = useSessionStore((s) => s.lang);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setChangelogOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, setChangelogOpen]);

  if (!open) return null;

  return (
    <div
      data-testid="changelog-modal"
      className="rok-modal-backdrop rok-titlebar-no-drag fixed inset-0 z-50 bg-black/32 flex items-end sm:items-center justify-center sm:p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) setChangelogOpen(false);
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        className="rok-modal-pop w-full sm:w-[560px] max-w-[94vw] max-h-[82vh] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] rounded-t-[24px] sm:rounded-[22px] shadow-2xl flex flex-col overflow-hidden"
      >
        <div className="px-5 sm:px-6 py-4 border-b border-[var(--rok-border-subtle)] flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <Sparkles className="w-4 h-4 text-[var(--rok-text-secondary)] shrink-0" />
            <h2 className="text-[16px] font-bold text-[var(--rok-text-primary)] truncate">
              {bi('更新日志', 'Changelog', lang)}
            </h2>
          </div>
          <button
            type="button"
            data-testid="changelog-close-btn"
            onClick={() => setChangelogOpen(false)}
            aria-label={bi('关闭更新日志', 'Close changelog', lang)}
            className="w-8 h-8 rounded-full flex items-center justify-center text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] hover:bg-[var(--rok-bg-surface-2)] cursor-pointer transition shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-5 sm:px-6 py-4">
          <ChangelogList />
        </div>

        <div className="px-5 sm:px-6 py-3 border-t border-[var(--rok-border-subtle)] flex items-center justify-end gap-2 shrink-0">
          <button
            type="button"
            data-testid="changelog-open-updates-btn"
            onClick={() => {
              setChangelogOpen(false);
              openSettings('updates');
            }}
            className="h-8 px-4 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-xs font-medium cursor-pointer hover:opacity-90 transition"
          >
            {bi('检查更新', 'Check for updates', lang)}
          </button>
        </div>
      </div>
    </div>
  );
};
