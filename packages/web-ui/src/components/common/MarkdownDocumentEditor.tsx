import React, { useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  Copy,
  Edit3,
  Eye,
  History,
  Info,
  Loader2,
  RotateCcw,
  Save,
} from 'lucide-react';
import type { BotMemoryEntry } from '@/transport/api-client';
import { copyTextToClipboard } from '@/lib/clipboard';
import { bi } from '@/lib/i18n';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { MarkdownContent } from '@/components/chat/MarkdownContent';

export interface MarkdownDocumentEditorProps {
  value: string;
  onChange: (next: string) => void;
  savedValue?: string;
  placeholder?: string;
  readOnly?: boolean;
  readOnlyNotice?: string;
  loading?: boolean;
  saving?: boolean;
  maxLength?: number;
  rows?: number;
  textareaTestId?: string;
  saveBtnTestId?: string;
  saveLabel?: string;
  showSaveButton?: boolean;
  onSave?: () => void;
  entries?: Array<BotMemoryEntry & { date?: string; title?: string }>;
  defaultMode?: 'edit' | 'preview';
  minHeightClass?: string;
  autoFocus?: boolean;
}

interface ToolbarSnippet {
  key: string;
  label: string;
  titleZh: string;
  titleEn: string;
  prefix: string;
  suffix?: string;
  placeholder?: string;
  lineStart?: boolean;
}

const TOOLBAR_SNIPPETS: ToolbarSnippet[] = [
  { key: 'h2', label: 'H2', titleZh: '二级标题', titleEn: 'Heading', prefix: '## ', lineStart: true },
  { key: 'bold', label: 'B', titleZh: '粗体', titleEn: 'Bold', prefix: '**', suffix: '**', placeholder: 'bold' },
  { key: 'italic', label: 'I', titleZh: '斜体', titleEn: 'Italic', prefix: '*', suffix: '*', placeholder: 'italic' },
  { key: 'list', label: '•', titleZh: '无序列表', titleEn: 'List', prefix: '- ', lineStart: true },
  { key: 'todo', label: '☐', titleZh: '待办事项', titleEn: 'Checklist', prefix: '- [ ] ', lineStart: true },
  { key: 'code', label: '` `', titleZh: '行内代码', titleEn: 'Inline code', prefix: '`', suffix: '`', placeholder: 'code' },
  { key: 'codeblock', label: '```', titleZh: '代码块', titleEn: 'Code block', prefix: '\n```\n', suffix: '\n```\n', placeholder: 'code' },
  { key: 'quote', label: '❝', titleZh: '引用', titleEn: 'Quote', prefix: '> ', lineStart: true },
];

export const MarkdownDocumentEditor: React.FC<MarkdownDocumentEditorProps> = ({
  value,
  onChange,
  savedValue,
  placeholder,
  readOnly = false,
  readOnlyNotice,
  loading = false,
  saving = false,
  maxLength,
  rows = 6,
  textareaTestId,
  saveBtnTestId,
  saveLabel,
  showSaveButton = true,
  onSave,
  entries = [],
  defaultMode = 'edit',
  minHeightClass = 'min-h-[140px]',
  autoFocus = false,
}) => {
  const lang = useSessionStore((s) => s.lang);
  const [mode, setMode] = useState<'edit' | 'preview'>(readOnly ? 'preview' : defaultMode);
  const [copied, setCopied] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const effectiveMode = readOnly ? 'preview' : mode;
  const dirty = savedValue !== undefined ? value !== savedValue : false;
  const lineCount = value.length === 0 ? 0 : value.split('\n').length;

  const applySnippet = (snippet: ToolbarSnippet) => {
    const el = textareaRef.current;
    const start = el?.selectionStart ?? value.length;
    const end = el?.selectionEnd ?? value.length;
    const selected = value.slice(start, end);
    let next = value;
    let nextSelStart = start;
    let nextSelEnd = end;

    if (snippet.lineStart && selected.length === 0) {
      const prevNl = value.lastIndexOf('\n', Math.max(0, start - 1));
      const insertPos = start === 0 ? 0 : prevNl >= 0 ? prevNl + 1 : 0;
      next = value.slice(0, insertPos) + snippet.prefix + value.slice(insertPos);
      nextSelStart = start + snippet.prefix.length;
      nextSelEnd = nextSelStart;
    } else if (selected.length > 0) {
      const rep = `${snippet.prefix}${selected}${snippet.suffix ?? ''}`;
      next = value.slice(0, start) + rep + value.slice(end);
      nextSelStart = start + snippet.prefix.length;
      nextSelEnd = nextSelStart + selected.length;
    } else {
      const ph = snippet.placeholder ?? '';
      const rep = `${snippet.prefix}${ph}${snippet.suffix ?? ''}`;
      next = value.slice(0, start) + rep + value.slice(end);
      nextSelStart = start + snippet.prefix.length;
      nextSelEnd = nextSelStart + ph.length;
    }

    if (maxLength && next.length > maxLength) {
      next = next.slice(0, maxLength);
    }
    onChange(next);
    requestAnimationFrame(() => {
      if (textareaRef.current) {
        textareaRef.current.focus();
        textareaRef.current.setSelectionRange(nextSelStart, nextSelEnd);
      }
    });
  };

  const handleCopy = async () => {
    if (!value) return;
    try {
      await copyTextToClipboard(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch {
      useUiStore.getState().pushToast(bi('复制失败', 'Copy failed', lang), 'danger');
    }
  };

  return (
    <div className="space-y-2">
      {/* Mode toggle + compact actions */}
      <div className="flex items-center justify-between gap-2 flex-wrap">
        {!readOnly ? (
          <div className="inline-flex items-center gap-0.5 p-0.5 rounded-full bg-[var(--rok-bg-surface-2)]">
            <button
              type="button"
              onClick={() => setMode('edit')}
              className={`h-6 px-2.5 rounded-full text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer transition ${
                effectiveMode === 'edit'
                  ? 'bg-[var(--rok-bg-card)] text-[var(--rok-text-primary)] shadow-xs'
                  : 'text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)]'
              }`}
            >
              <Edit3 className="w-3 h-3" />
              <span>{bi('编辑', 'Edit', lang)}</span>
            </button>
            <button
              type="button"
              data-testid="md-editor-mode-preview"
              onClick={() => setMode('preview')}
              className={`h-6 px-2.5 rounded-full text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer transition ${
                effectiveMode === 'preview'
                  ? 'bg-[var(--rok-bg-card)] text-[var(--rok-text-primary)] shadow-xs'
                  : 'text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)]'
              }`}
            >
              <Eye className="w-3 h-3" />
              <span>{bi('预览', 'Preview', lang)}</span>
            </button>
          </div>
        ) : (
          <span className="inline-flex items-center gap-1 text-[11px] text-[var(--rok-text-muted)]">
            <Eye className="w-3 h-3" />
            <span>{bi('Markdown 只读预览', 'Markdown preview (read-only)', lang)}</span>
          </span>
        )}

        <div className="flex items-center gap-1">
          {dirty && savedValue !== undefined && !readOnly && (
            <button
              type="button"
              onClick={() => onChange(savedValue)}
              className="h-6 px-2 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] text-[11px] text-[var(--rok-text-secondary)] inline-flex items-center gap-1 cursor-pointer"
            >
              <RotateCcw className="w-3 h-3" />
              <span>{bi('还原', 'Revert', lang)}</span>
            </button>
          )}
          <button
            type="button"
            disabled={!value}
            onClick={() => void handleCopy()}
            className="h-6 px-2 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] text-[11px] text-[var(--rok-text-secondary)] inline-flex items-center gap-1 cursor-pointer disabled:opacity-40"
          >
            {copied ? <Check className="w-3 h-3 text-[var(--rok-success)]" /> : <Copy className="w-3 h-3" />}
            <span>{copied ? bi('已复制', 'Copied', lang) : bi('复制', 'Copy', lang)}</span>
          </button>
        </div>
      </div>

      {readOnly && readOnlyNotice && (
        <div className="px-2.5 py-2 rounded-[10px] bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border-subtle)] text-[11.5px] text-[var(--rok-text-secondary)] flex items-start gap-2">
          <Info className="w-3.5 h-3.5 shrink-0 mt-0.5 text-[var(--rok-text-muted)]" />
          <span>{readOnlyNotice}</span>
        </div>
      )}

      {effectiveMode === 'edit' && !readOnly && (
        <div className="flex items-center gap-1 overflow-x-auto rok-no-scrollbar pb-0.5">
          {TOOLBAR_SNIPPETS.map((sn) => (
            <button
              key={sn.key}
              type="button"
              disabled={loading || saving}
              title={bi(sn.titleZh, sn.titleEn, lang)}
              onClick={() => applySnippet(sn)}
              className="h-6 px-2 rounded-[7px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] text-[11px] font-mono font-semibold text-[var(--rok-text-primary)] shrink-0 cursor-pointer disabled:opacity-40 transition"
            >
              {sn.label}
            </button>
          ))}
        </div>
      )}

      {effectiveMode === 'preview' ? (
        <div
          data-testid="md-editor-preview"
          className={`w-full p-3 rounded-[11px] bg-[var(--rok-bg-surface-2)]/60 border border-[var(--rok-border-subtle)] text-[13px] overflow-y-auto max-h-[380px] ${minHeightClass}`}
        >
          {value.trim() ? (
            <MarkdownContent content={value} />
          ) : (
            <div className="text-[12.5px] text-[var(--rok-text-muted)] py-4 text-center">
              {placeholder || bi('暂无内容', 'Nothing here yet', lang)}
            </div>
          )}
        </div>
      ) : (
        <textarea
          ref={textareaRef}
          rows={rows}
          autoFocus={autoFocus}
          data-testid={textareaTestId}
          value={value}
          onChange={(e) => {
            const next = maxLength ? e.target.value.slice(0, maxLength) : e.target.value;
            onChange(next);
          }}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's' && onSave && !saving && !loading && dirty) {
              e.preventDefault();
              onSave();
            }
          }}
          disabled={loading || saving}
          placeholder={placeholder}
          className={`w-full p-2.5 rounded-[11px] bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border-subtle)] text-[12.5px] font-mono leading-relaxed outline-none focus:ring-2 focus:ring-[var(--rok-accent)] ${minHeightClass}`}
        />
      )}

      {entries.length > 0 && (
        <div className="rounded-[11px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-paper)] overflow-hidden">
          <button
            type="button"
            onClick={() => setLogsOpen((o) => !o)}
            className="w-full px-3 py-2 flex items-center justify-between text-[12px] font-semibold text-[var(--rok-text-secondary)] hover:bg-[var(--rok-bg-surface-2)]/50 cursor-pointer"
          >
            <span className="inline-flex items-center gap-1.5">
              <History className="w-3.5 h-3.5" />
              <span>{bi(`记忆日志 (${entries.length})`, `Memory Logs (${entries.length})`, lang)}</span>
            </span>
            <ChevronDown className={`w-3.5 h-3.5 transition-transform ${logsOpen ? 'rotate-180' : ''}`} />
          </button>
          {logsOpen && (
            <div className="px-3 pb-3 pt-1 border-t border-[var(--rok-border-subtle)] space-y-2.5 max-h-[260px] overflow-y-auto">
              {entries.map((entry, idx) => (
                <div key={entry.id ?? idx} className="space-y-1">
                  {(entry.title || entry.date) && (
                    <div className="text-[11px] font-semibold text-[var(--rok-text-muted)] font-mono">
                      {entry.title || entry.date}
                    </div>
                  )}
                  <MarkdownContent content={entry.content} />
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] text-[var(--rok-text-muted)] font-mono tabular-nums">
          {value.length} {bi('字符', 'chars', lang)} · {lineCount} {bi('行', 'lines', lang)}
        </span>
        {showSaveButton && onSave && !readOnly && (
          <button
            type="button"
            data-testid={saveBtnTestId}
            disabled={saving || loading || (savedValue !== undefined && !dirty)}
            onClick={onSave}
            className="h-8 px-3.5 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[12px] font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-45"
          >
            {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
            <span>
              {saving
                ? bi('保存中…', 'Saving…', lang)
                : saveLabel || bi('保存', 'Save', lang)}
            </span>
          </button>
        )}
      </div>
    </div>
  );
};
