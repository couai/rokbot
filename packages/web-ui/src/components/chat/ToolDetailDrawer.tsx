import React, { useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronRight,
  Copy,
  ListTree,
  Loader2,
  Terminal,
  Wrench,
  X,
} from 'lucide-react';
import type {
  TolerantTranscriptEntry,
  ToolCallTranscriptEntry,
  ToolResultTranscriptEntry,
} from '@rokbot/protocol';
import { copyTextToClipboard } from '@/lib/clipboard';
import { bi, formatExactClock } from '@/lib/i18n';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';

interface ToolDetailDrawerProps {
  toolCall: ToolCallTranscriptEntry | null;
  toolResult?: ToolResultTranscriptEntry | null;
  onClose: () => void;
}

function parseToolExecOutput(output: unknown): {
  exitCode?: number;
  stdout?: string;
  stderr?: string;
} | null {
  let obj: Record<string, unknown> | null = null;
  if (output && typeof output === 'object' && !Array.isArray(output)) {
    obj = output as Record<string, unknown>;
  } else if (typeof output === 'string') {
    const t = output.trim();
    if (t.startsWith('{') && t.endsWith('}') && (t.includes('"exitCode"') || t.includes('"stderr"') || t.includes('"stdout"'))) {
      try {
        const parsed = JSON.parse(t);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          obj = parsed as Record<string, unknown>;
        }
      } catch {
        // ignore
      }
    }
  }
  if (!obj || !('exitCode' in obj || 'stderr' in obj || 'stdout' in obj)) return null;
  return {
    exitCode: typeof obj.exitCode === 'number' ? obj.exitCode : undefined,
    stdout: typeof obj.stdout === 'string' ? obj.stdout : undefined,
    stderr: typeof obj.stderr === 'string' ? obj.stderr : undefined,
  };
}

export const ToolDetailDrawer: React.FC<ToolDetailDrawerProps> = ({
  toolCall,
  toolResult,
  onClose,
}) => {
  const lang = useSessionStore((s) => s.lang);
  const [copiedKey, setCopiedKey] = useState<'input' | 'cmd' | 'output' | null>(null);
  if (!toolCall) return null;

  const name = toolCall.name ?? toolCall.toolName ?? toolCall.title ?? 'Tool';
  const status = toolResult?.isError ? 'error' : toolCall.status ?? (toolResult ? 'done' : 'running');
  const inputJson = JSON.stringify(toolCall.input ?? {}, null, 2);
  const commandStr =
    typeof toolCall.input?.command === 'string'
      ? toolCall.input.command
      : typeof toolCall.input?.cmd === 'string'
        ? toolCall.input.cmd
        : null;
  const outputText = toolResult
    ? typeof toolResult.output === 'string'
      ? toolResult.output
      : JSON.stringify(toolResult.output ?? toolResult.error ?? '', null, 2)
    : '';
  const parsedExec = toolResult ? parseToolExecOutput(toolResult.output) : null;

  const copyText = async (key: 'input' | 'cmd' | 'output', text: string) => {
    try {
      await copyTextToClipboard(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1400);
    } catch {
      useUiStore.getState().pushToast(bi('复制失败', 'Copy failed', lang), 'danger');
    }
  };

  return (
    <div
      data-testid="tool-detail-drawer"
      className="rok-modal-backdrop rok-titlebar-no-drag fixed inset-0 z-50 bg-black/40 flex justify-end"
      onClick={onClose}
    >
      <div
        className="rok-drawer-right w-full max-w-lg h-full bg-[var(--rok-bg-card)] border-l border-[var(--rok-border)] flex flex-col shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-4 py-3 border-b border-[var(--rok-border)] bg-[var(--rok-bg-header)] flex items-center justify-between">
          <div className="flex items-center gap-2 min-w-0">
            <Wrench className="w-4 h-4 text-[var(--rok-text-secondary)] shrink-0" />
            <span className="font-semibold text-[15px] truncate">{name}</span>
            {status === 'running' || status === 'pending' ? (
              <Loader2 className="w-4 h-4 animate-spin text-[var(--rok-blue-accent)]" />
            ) : status === 'error' || status === 'failed' ? (
              <AlertCircle className="w-4 h-4 text-[var(--rok-danger)]" />
            ) : (
              <CheckCircle2 className="w-4 h-4 text-[var(--rok-success)]" />
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="rok-circle-btn !w-8 !h-8"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-4 space-y-4">
          {commandStr && (
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <span className="text-[12px] font-bold text-[var(--rok-text-secondary)] uppercase flex items-center gap-1.5">
                  <Terminal className="w-3.5 h-3.5" />
                  {bi('命令', 'Command', lang)}
                </span>
                <button
                  type="button"
                  data-testid="tool-drawer-copy-command"
                  onClick={() => void copyText('cmd', commandStr)}
                  className="h-6 px-2 rounded-full bg-[var(--rok-bg-surface-2)] text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer hover:opacity-85"
                >
                  {copiedKey === 'cmd' ? <Check className="w-3 h-3 text-[var(--rok-success)]" /> : <Copy className="w-3 h-3" />}
                  <span>{copiedKey === 'cmd' ? bi('已复制', 'Copied', lang) : bi('复制命令', 'Copy command', lang)}</span>
                </button>
              </div>
              <pre className="p-3 rounded-[12px] bg-[var(--rok-bg-code-block)] text-[var(--rok-code-command)] text-[12.5px] font-mono overflow-x-auto whitespace-pre-wrap break-all m-0">
                {commandStr}
              </pre>
            </div>
          )}

          <div>
            <div className="flex items-center justify-between mb-1.5">
              <span className="text-[12px] font-bold text-[var(--rok-text-secondary)] uppercase">
                {bi('输入参数', 'Input', lang)}
              </span>
              <button
                type="button"
                data-testid="tool-drawer-copy-input"
                onClick={() => void copyText('input', inputJson)}
                className="h-6 px-2 rounded-full bg-[var(--rok-bg-surface-2)] text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer hover:opacity-85"
              >
                {copiedKey === 'input' ? <Check className="w-3 h-3 text-[var(--rok-success)]" /> : <Copy className="w-3 h-3" />}
                <span>{copiedKey === 'input' ? bi('已复制', 'Copied', lang) : bi('复制 JSON', 'Copy JSON', lang)}</span>
              </button>
            </div>
            <pre className="p-3 rounded-[12px] bg-[var(--rok-bg-surface-2)] text-[12.5px] font-mono overflow-x-auto whitespace-pre-wrap break-all m-0">
              {inputJson}
            </pre>
          </div>

          {toolResult && (
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <div className="flex items-center gap-2">
                  <span className="text-[12px] font-bold text-[var(--rok-text-secondary)] uppercase">
                    {toolResult.isError ? bi('错误输出', 'Error Output', lang) : bi('输出结果', 'Output', lang)}
                  </span>
                  {parsedExec?.exitCode !== undefined && (
                    <span
                      data-testid="tool-drawer-exit-code"
                      className={`text-[10.5px] px-1.5 py-0.5 rounded-full font-mono font-semibold ${
                        parsedExec.exitCode === 0
                          ? 'bg-[var(--rok-success)]/15 text-[var(--rok-success)]'
                          : 'bg-[var(--rok-danger)]/15 text-[var(--rok-danger)]'
                      }`}
                    >
                      exit {parsedExec.exitCode}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  {toolResult.durationMs !== undefined && (
                    <span className="text-[11.5px] text-[var(--rok-text-muted)] font-mono">
                      {toolResult.durationMs} ms
                    </span>
                  )}
                  <button
                    type="button"
                    data-testid="tool-drawer-copy-output"
                    onClick={() => void copyText('output', outputText)}
                    className="h-6 px-2 rounded-full bg-[var(--rok-bg-surface-2)] text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer hover:opacity-85"
                  >
                    {copiedKey === 'output' ? <Check className="w-3 h-3 text-[var(--rok-success)]" /> : <Copy className="w-3 h-3" />}
                    <span>{copiedKey === 'output' ? bi('已复制', 'Copied', lang) : bi('复制 JSON', 'Copy JSON', lang)}</span>
                  </button>
                </div>
              </div>
              {parsedExec && (parsedExec.stdout || parsedExec.stderr) ? (
                <div className="space-y-2">
                  {parsedExec.stdout && (
                    <pre className="p-3 rounded-[12px] bg-[var(--rok-bg-surface-2)] text-[12.5px] font-mono overflow-x-auto whitespace-pre-wrap break-all m-0">
                      {parsedExec.stdout}
                    </pre>
                  )}
                  {parsedExec.stderr && (
                    <pre
                      data-testid="tool-drawer-stderr"
                      className="p-3 rounded-[12px] bg-[var(--rok-danger)]/10 text-[var(--rok-danger)] text-[12.5px] font-mono overflow-x-auto whitespace-pre-wrap break-all m-0"
                    >
                      {parsedExec.stderr}
                    </pre>
                  )}
                </div>
              ) : (
                <pre
                  className={`p-3 rounded-[12px] text-[12.5px] font-mono overflow-x-auto whitespace-pre-wrap break-all m-0 ${
                    toolResult.isError
                      ? 'bg-[var(--rok-danger)]/10 text-[var(--rok-danger)]'
                      : 'bg-[var(--rok-bg-surface-2)]'
                  }`}
                >
                  {outputText}
                </pre>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export interface RunInspectorStep {
  call: ToolCallTranscriptEntry;
  result?: ToolResultTranscriptEntry;
}

export interface RunInspectorDrawerProps {
  open: boolean;
  onClose: () => void;
  steps: RunInspectorStep[];
  entries: TolerantTranscriptEntry[];
  onInspectTool: (call: ToolCallTranscriptEntry, result?: ToolResultTranscriptEntry) => void;
  onJumpToEntry: (entryId: string) => void;
}

export const RunInspectorDrawer: React.FC<RunInspectorDrawerProps> = ({
  open,
  onClose,
  steps,
  entries,
  onInspectTool,
  onJumpToEntry,
}) => {
  const lang = useSessionStore((s) => s.lang);
  const [tab, setTab] = useState<'steps' | 'outline'>('steps');

  if (!open) return null;

  const outlineItems = entries
    .filter((e) => e.kind === 'message' || e.kind === 'send-message')
    .map((e) => {
      const rec = e as {
        id?: string;
        role?: string;
        content?: string;
        timestampMs?: number;
        message?: { content?: string; text?: string };
      };
      const text = (rec.content ?? rec.message?.content ?? rec.message?.text ?? '').trim();
      const firstLine = text.split('\n').find((l) => l.trim()) ?? '';
      return {
        id: rec.id ?? '',
        isUser: rec.role === 'user',
        title: firstLine.replace(/^#+\s*/, '').slice(0, 80),
        timestampMs: rec.timestampMs,
      };
    })
    .filter((item) => item.id && item.title);

  return (
    <div
      data-testid="run-inspector-drawer"
      className="rok-modal-backdrop fixed inset-0 z-50 bg-black/40 flex justify-end"
      onClick={onClose}
    >
      <div
        className="rok-drawer-right w-full max-w-md h-full bg-[var(--rok-bg-card)] border-l border-[var(--rok-border)] flex flex-col shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-4 py-3 border-b border-[var(--rok-border)] bg-[var(--rok-bg-header)] flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <ListTree className="w-4 h-4 text-[var(--rok-blue-accent)] shrink-0" />
            <span className="font-semibold text-[15px] truncate">
              {bi('大纲与运行记录', 'Outline & Run Inspector', lang)}
            </span>
          </div>
          <button
            type="button"
            data-testid="run-inspector-close"
            onClick={onClose}
            aria-label={bi('关闭', 'Close', lang)}
            className="rok-circle-btn !w-8 !h-8"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="px-4 pt-3 flex items-center gap-1.5 border-b border-[var(--rok-border-subtle)] pb-2.5">
          <button
            type="button"
            data-testid="inspector-tab-steps"
            onClick={() => setTab('steps')}
            className={`h-7 px-3 rounded-full text-[12px] font-semibold cursor-pointer transition ${
              tab === 'steps'
                ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)]'
                : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)]'
            }`}
          >
            {bi(`工具步骤 (${steps.length})`, `Tool Steps (${steps.length})`, lang)}
          </button>
          <button
            type="button"
            data-testid="inspector-tab-outline"
            onClick={() => setTab('outline')}
            className={`h-7 px-3 rounded-full text-[12px] font-semibold cursor-pointer transition ${
              tab === 'outline'
                ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)]'
                : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)]'
            }`}
          >
            {bi(`对话大纲 (${outlineItems.length})`, `Outline (${outlineItems.length})`, lang)}
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-3.5 space-y-2">
          {tab === 'steps' ? (
            steps.length === 0 ? (
              <div className="py-12 text-center text-[13px] text-[var(--rok-text-muted)]">
                {bi('本会话暂无工具调用记录', 'No tool steps in this conversation', lang)}
              </div>
            ) : (
              steps.map(({ call, result }, idx) => {
                const name = call.name ?? call.toolName ?? call.title ?? 'tool';
                const hasErr = Boolean(result?.isError || call.status === 'error' || call.status === 'failed');
                const isRun = !result && (call.status === 'running' || call.status === 'pending');
                return (
                  <button
                    key={call.id || idx}
                    type="button"
                    data-testid={`inspector-tool-row-${call.id}`}
                    onClick={() => onInspectTool(call, result)}
                    className="w-full px-3 py-2.5 rounded-[12px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] hover:bg-[var(--rok-bg-surface-2)]/70 flex items-center justify-between gap-2 text-left cursor-pointer transition"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <Wrench className="w-3.5 h-3.5 text-[var(--rok-text-muted)] shrink-0" />
                      <div className="min-w-0">
                        <div className="text-[13px] font-mono font-medium truncate text-[var(--rok-text-primary)]">
                          {name}
                        </div>
                        <div className="text-[11px] text-[var(--rok-text-muted)] tabular-nums">
                          {call.timestampMs ? formatExactClock(call.timestampMs) : ''}
                          {result?.durationMs !== undefined ? ` · ${result.durationMs} ms` : ''}
                        </div>
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {isRun ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--rok-blue-accent)]" />
                      ) : hasErr ? (
                        <AlertCircle className="w-3.5 h-3.5 text-[var(--rok-danger)]" />
                      ) : (
                        <CheckCircle2 className="w-3.5 h-3.5 text-[var(--rok-success)]" />
                      )}
                      <ChevronRight className="w-3.5 h-3.5 text-[var(--rok-text-muted)]" />
                    </div>
                  </button>
                );
              })
            )
          ) : outlineItems.length === 0 ? (
            <div className="py-12 text-center text-[13px] text-[var(--rok-text-muted)]">
              {bi('暂无大纲条目', 'No outline items', lang)}
            </div>
          ) : (
            outlineItems.map((item) => (
              <button
                key={item.id}
                type="button"
                data-testid={`inspector-outline-row-${item.id}`}
                onClick={() => {
                  onJumpToEntry(item.id);
                  onClose();
                }}
                className="w-full px-3 py-2 rounded-[12px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] hover:bg-[var(--rok-bg-surface-2)]/70 flex items-center justify-between gap-2 text-left cursor-pointer transition"
              >
                <div className="min-w-0">
                  <span className="text-[10.5px] font-semibold uppercase tracking-wide text-[var(--rok-text-muted)] mr-1.5">
                    {item.isUser ? bi('你', 'You', lang) : 'Bot'}
                  </span>
                  <span className="text-[13px] text-[var(--rok-text-primary)] truncate">
                    {item.title}
                  </span>
                </div>
                {item.timestampMs && (
                  <span className="text-[11px] text-[var(--rok-text-muted)] tabular-nums shrink-0">
                    {formatExactClock(item.timestampMs)}
                  </span>
                )}
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
};
