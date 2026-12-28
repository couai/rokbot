import React, { useState } from 'react';
import { Check, Copy, Mail, Send } from 'lucide-react';
import { copyTextToClipboard } from '@/lib/clipboard';
import { useUiStore } from '@/stores/ui-store';

export interface DraftMessageData {
  to?: string;
  recipient?: string;
  channel?: string;
  subject?: string;
  body?: string;
  text?: string;
}

export const DraftMessageCard: React.FC<{
  title?: string;
  subtitle?: string;
  data: DraftMessageData;
}> = ({ title, subtitle, data }) => {
  const setPendingComposerQuote = useUiStore((s) => s.setPendingComposerQuote);
  const pushToast = useUiStore((s) => s.pushToast);
  const [copied, setCopied] = useState(false);

  const body = data.body || data.text || '';
  const to = data.to || data.recipient || subtitle || '';

  const handleCopy = async () => {
    if (!body) return;
    try {
      await copyTextToClipboard(body);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
      pushToast('Copied draft message', 'success');
    } catch {
      pushToast('Copy failed', 'danger');
    }
  };

  return (
    <div
      data-testid="rich-card-draft-message"
      className="rok-tier-elevated rounded-[18px] p-4 w-full max-w-[400px] text-[var(--rok-text-primary)] space-y-2.5"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-8 h-8 rounded-[10px] bg-blue-500/12 text-blue-600 dark:text-blue-300 flex items-center justify-center shrink-0">
            <Mail className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <div className="text-[13.5px] font-semibold truncate">{data.subject || title || 'Draft Message'}</div>
            {to && <div className="text-[11.5px] text-[var(--rok-text-muted)] truncate">To: {to}</div>}
          </div>
        </div>
        {data.channel && (
          <span className="text-[10.5px] px-2 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)] font-medium shrink-0">
            {data.channel}
          </span>
        )}
      </div>

      {body && (
        <div className="p-3 rounded-[12px] bg-[var(--rok-bg-surface-2)]/70 text-[13px] leading-relaxed whitespace-pre-wrap">
          {body}
        </div>
      )}

      <div className="flex items-center justify-end gap-1.5 pt-1">
        <button
          type="button"
          onClick={() => void handleCopy()}
          className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[11.5px] font-medium flex items-center gap-1 cursor-pointer"
        >
          {copied ? <Check className="w-3 h-3 text-emerald-500" /> : <Copy className="w-3 h-3" />}
          <span>{copied ? 'Copied' : 'Copy'}</span>
        </button>
        {body && (
          <button
            type="button"
            onClick={() => setPendingComposerQuote(body)}
            className="h-7 px-3 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[11.5px] font-semibold flex items-center gap-1 cursor-pointer"
          >
            <Send className="w-3 h-3" />
            <span>Use Draft</span>
          </button>
        )}
      </div>
    </div>
  );
};
