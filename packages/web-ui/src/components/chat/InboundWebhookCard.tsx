import React, { useEffect, useState } from 'react';
import { Check, ChevronDown, ChevronRight, Copy, Webhook } from 'lucide-react';
import { copyTextToClipboard } from '@/lib/clipboard';
import { bi } from '@/lib/i18n';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';

export interface ParsedInboundWebhook {
  leadPrompt: string;
  rawPayload: string;
  prettyPayload: string;
  isJson: boolean;
  eventType?: string;
  status?: string;
  taskId?: string;
  summary?: string;
  lineCount: number;
}

const WEBHOOK_MARKER_RE = /(?:^|\r?\n)\[Inbound Webhook Payload\]\s*\r?\n([\s\S]+)$/;

function pickNonEmptyString(obj: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
    if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  }
  return undefined;
}

/**
 * Parses an automation/external `[Inbound Webhook Payload]` message so the chat
 * transcript renders a compact, collapsible event card instead of a giant raw
 * black user bubble.
 */
export function parseInboundWebhookPayload(raw: string): ParsedInboundWebhook | null {
  if (!raw || !raw.includes('[Inbound Webhook Payload]')) return null;
  const match = WEBHOOK_MARKER_RE.exec(raw);
  if (!match) return null;

  const rawPayload = (match[1] ?? '').trim();
  if (!rawPayload) return null;
  const leadPrompt = raw.slice(0, match.index).trim();

  let isJson = false;
  let prettyPayload = rawPayload;
  let eventType: string | undefined;
  let status: string | undefined;
  let taskId: string | undefined;
  let summary: string | undefined;

  try {
    const parsed: unknown = JSON.parse(rawPayload);
    if (parsed && typeof parsed === 'object') {
      isJson = true;
      prettyPayload = JSON.stringify(parsed, null, 2);
      if (!Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        eventType = pickNonEmptyString(rec, ['type', 'event', 'eventType', 'action', 'kind']);
        status = pickNonEmptyString(rec, ['status', 'state', 'outcome', 'result']);
        taskId = pickNonEmptyString(rec, ['taskId', 'jobId', 'runId', 'id']);
        summary = pickNonEmptyString(rec, ['summary', 'message', 'title']);
      }
    }
  } catch {
    // Non-JSON text payload — keep rawPayload verbatim.
  }

  const lineCount = prettyPayload.split(/\r?\n/).length;
  return {
    leadPrompt,
    rawPayload,
    prettyPayload,
    isJson,
    eventType,
    status,
    taskId,
    summary,
    lineCount,
  };
}

function statusBadgeTone(status?: string): string {
  const s = (status ?? '').toLowerCase();
  if (!s) return 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)]';
  if (/^(ok|success|succeeded|completed|done|passed|healthy)$/.test(s)) {
    return 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300';
  }
  if (/^(fail|failed|error|errored|rejected|aborted|timeout|timed_out|cancelled|canceled)$/.test(s)) {
    return 'bg-[var(--rok-danger)]/12 text-[var(--rok-danger)]';
  }
  return 'bg-[var(--rok-blue-accent)]/12 text-[var(--rok-blue-accent)]';
}

export interface InboundWebhookCardProps {
  webhook: ParsedInboundWebhook;
  highlightQuery?: string;
}

export const InboundWebhookCard: React.FC<InboundWebhookCardProps> = ({
  webhook,
  highlightQuery,
}) => {
  const lang = useSessionStore((s) => s.lang);
  const query = (highlightQuery ?? '').trim().toLowerCase();
  const queryMatchesBody = Boolean(
    query &&
      (webhook.prettyPayload.toLowerCase().includes(query) ||
        webhook.leadPrompt.toLowerCase().includes(query)),
  );
  const [expanded, setExpanded] = useState(queryMatchesBody);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (queryMatchesBody) setExpanded(true);
  }, [queryMatchesBody]);

  const handleCopy = (e: React.MouseEvent) => {
    e.stopPropagation();
    void copyTextToClipboard(webhook.prettyPayload)
      .then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1500);
      })
      .catch(() => {
        useUiStore.getState().pushToast(bi('复制失败', 'Copy failed', lang), 'danger');
      });
  };

  const titleLabel = webhook.eventType || bi('Webhook 事件', 'Webhook Event', lang);
  const previewText = webhook.leadPrompt || webhook.summary || '';

  return (
    <div
      data-testid="inbound-webhook-card"
      className="w-full max-w-[560px] rounded-[16px] border border-[var(--rok-border)] bg-[var(--rok-bg-card)] text-[var(--rok-text-primary)] shadow-[var(--rok-shadow-subtle)] overflow-hidden text-left"
    >
      <div className="flex items-center justify-between gap-2 px-3 py-2.5">
        <button
          type="button"
          data-testid="inbound-webhook-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
          className="flex-1 min-w-0 flex items-center gap-2 text-left cursor-pointer group"
        >
          <span className="w-6 h-6 rounded-full bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] flex items-center justify-center shrink-0">
            <Webhook className="w-3.5 h-3.5" aria-hidden="true" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 flex-wrap">
              <span className="text-[11px] font-semibold uppercase tracking-wide text-[var(--rok-text-muted)]">
                Webhook
              </span>
              <span className="text-[12.5px] font-semibold text-[var(--rok-text-primary)] truncate">
                {titleLabel}
              </span>
              {webhook.status && (
                <span
                  data-testid="inbound-webhook-status"
                  className={`px-1.5 py-0.5 rounded-full text-[10.5px] font-medium leading-none ${statusBadgeTone(webhook.status)}`}
                >
                  {webhook.status}
                </span>
              )}
              {webhook.taskId && (
                <span className="text-[11px] font-mono text-[var(--rok-text-muted)] truncate max-w-[180px]">
                  {webhook.taskId}
                </span>
              )}
            </div>
            {!expanded && previewText && (
              <div className="mt-0.5 text-[12px] text-[var(--rok-text-secondary)] line-clamp-1 break-all">
                {previewText}
              </div>
            )}
          </div>
          <span className="text-[11px] text-[var(--rok-text-muted)] shrink-0 tabular-nums">
            {bi(`${webhook.lineCount} 行`, `${webhook.lineCount} lines`, lang)}
          </span>
          {expanded ? (
            <ChevronDown className="w-3.5 h-3.5 text-[var(--rok-text-muted)] shrink-0" aria-hidden="true" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5 text-[var(--rok-text-muted)] shrink-0" aria-hidden="true" />
          )}
        </button>

        <button
          type="button"
          data-testid="inbound-webhook-copy-btn"
          onClick={handleCopy}
          title={bi('复制 Payload', 'Copy payload', lang)}
          aria-label={bi('复制 Payload', 'Copy payload', lang)}
          className="w-7 h-7 rounded-full inline-flex items-center justify-center text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] hover:bg-[var(--rok-bg-surface-2)] transition cursor-pointer shrink-0"
        >
          {copied ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
        </button>
      </div>

      {expanded && (
        <div
          data-testid="inbound-webhook-body"
          className="border-t border-[var(--rok-border-subtle)] bg-[var(--rok-bg-surface-2)]/55 px-3 py-2.5 space-y-2"
        >
          {webhook.leadPrompt && (
            <div className="text-[12.5px] text-[var(--rok-text-secondary)] whitespace-pre-wrap break-words">
              {webhook.leadPrompt}
            </div>
          )}
          <pre className="m-0 max-h-[360px] overflow-auto rounded-[10px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)] px-3 py-2 text-[11.5px] leading-[1.5] font-mono text-[var(--rok-text-primary)] whitespace-pre-wrap break-words">
            {webhook.prettyPayload}
          </pre>
        </div>
      )}
    </div>
  );
};
