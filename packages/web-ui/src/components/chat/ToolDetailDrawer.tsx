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

interface ParsedAcpRunSummary {
  profileId?: string;
  status?: string;
  mode?: string;
  stopReason?: string;
  model?: string;
  plan?: Array<{ content: string; status?: string; priority?: string }>;
  toolCalls?: Array<{
    toolCallId?: string;
    title?: string;
    name?: string;
    kind?: string;
    status?: string;
    locations?: Array<{ path: string; line?: number }>;
  }>;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cachedTokens?: number;
    costUsd?: number;
    currency?: string;
  };
}

const ACP_RUN_TOOL_NAMES = new Set(['acp_run', 'acp_send', 'acp_status']);

function parseAcpRunOutput(toolName: string, output: unknown): ParsedAcpRunSummary | null {
  if (!ACP_RUN_TOOL_NAMES.has(toolName)) return null;
  let obj: Record<string, unknown> | null = null;
  if (output && typeof output === 'object' && !Array.isArray(output)) {
    obj = output as Record<string, unknown>;
  } else if (typeof output === 'string') {
    const t = output.trim();
    if (t.startsWith('{') && t.endsWith('}') && t.includes('"run"')) {
      try {
        const parsed = JSON.parse(t);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          obj = parsed as Record<string, unknown>;
        }
      } catch {
        return null;
      }
    }
  }
  const run = obj?.run;
  if (!run || typeof run !== 'object' || Array.isArray(run)) return null;
  const r = run as Record<string, unknown>;
  const plan = Array.isArray(r.plan)
    ? r.plan
        .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === 'object' && typeof (p as Record<string, unknown>).content === 'string'))
        .map((p) => ({
          content: String(p.content),
          ...(typeof p.status === 'string' ? { status: p.status } : {}),
          ...(typeof p.priority === 'string' ? { priority: p.priority } : {}),
        }))
    : undefined;
  const toolCalls = Array.isArray(r.toolCalls)
    ? r.toolCalls
        .filter((tc): tc is Record<string, unknown> => Boolean(tc && typeof tc === 'object'))
        .map((tc) => ({
          ...(typeof tc.toolCallId === 'string' ? { toolCallId: tc.toolCallId } : {}),
          ...(typeof tc.title === 'string' ? { title: tc.title } : {}),
          ...(typeof tc.name === 'string' ? { name: tc.name } : {}),
          ...(typeof tc.kind === 'string' ? { kind: tc.kind } : {}),
          ...(typeof tc.status === 'string' ? { status: tc.status } : {}),
          ...(Array.isArray(tc.locations)
            ? {
                locations: tc.locations
                  .filter((l): l is Record<string, unknown> => Boolean(l && typeof l === 'object' && typeof (l as Record<string, unknown>).path === 'string'))
                  .map((l) => ({
                    path: String(l.path),
                    ...(typeof l.line === 'number' ? { line: l.line } : {}),
                  })),
              }
            : {}),
        }))
    : undefined;
  const rawUsage = r.usage && typeof r.usage === 'object' && !Array.isArray(r.usage)
    ? (r.usage as Record<string, unknown>)
    : null;
  const usage = rawUsage
    ? {
        ...(typeof rawUsage.inputTokens === 'number' ? { inputTokens: rawUsage.inputTokens } : {}),
        ...(typeof rawUsage.outputTokens === 'number' ? { outputTokens: rawUsage.outputTokens } : {}),
        ...(typeof rawUsage.cachedTokens === 'number' ? { cachedTokens: rawUsage.cachedTokens } : {}),
        ...(typeof rawUsage.costUsd === 'number' ? { costUsd: rawUsage.costUsd } : {}),
        ...(typeof rawUsage.currency === 'string' ? { currency: rawUsage.currency } : {}),
      }
    : undefined;
  return {
    ...(typeof r.profileId === 'string' ? { profileId: r.profileId } : {}),
    ...(typeof r.status === 'string' ? { status: r.status } : {}),
    ...(typeof r.mode === 'string' ? { mode: r.mode } : {}),
    ...(typeof r.stopReason === 'string' ? { stopReason: r.stopReason } : {}),
    ...(typeof r.model === 'string' ? { model: r.model } : {}),
    ...(plan && plan.length > 0 ? { plan } : {}),
    ...(toolCalls && toolCalls.length > 0 ? { toolCalls } : {}),
    ...(usage && Object.keys(usage).length > 0 ? { usage } : {}),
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
  const parsedAcpRun = toolResult ? parseAcpRunOutput(name, toolResult.output) : null;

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
            <div className="space-y-4">
              {parsedAcpRun && (
                <div
                  data-testid="tool-drawer-acp-summary"
                  className="rounded-[12px] border border-[var(--rok-border)] bg-[var(--rok-bg-surface-2)]/60 p-3 space-y-3"
                >
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                    <span className="px-1.5 py-0.5 rounded-full bg-[var(--rok-blue-accent)]/15 text-[var(--rok-blue-accent)] font-semibold">
                      ACP
                    </span>
                    {parsedAcpRun.profileId && (
                      <span className="px-2 py-0.5 rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] font-medium text-[var(--rok-text-primary)]">
                        {parsedAcpRun.profileId}
                      </span>
                    )}
                    {parsedAcpRun.status && (
                      <span
                        className={`px-2 py-0.5 rounded-full font-medium ${
                          parsedAcpRun.status === 'completed'
                            ? 'bg-[var(--rok-success)]/15 text-[var(--rok-success)]'
                            : parsedAcpRun.status === 'failed'
                              ? 'bg-[var(--rok-danger)]/15 text-[var(--rok-danger)]'
                              : 'bg-[var(--rok-blue-accent)]/12 text-[var(--rok-blue-accent)]'
                        }`}
                      >
                        {parsedAcpRun.status}
                      </span>
                    )}
                    {parsedAcpRun.mode && (
                      <span className="px-2 py-0.5 rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] font-mono text-[var(--rok-text-secondary)]">
                        {parsedAcpRun.mode}
                      </span>
                    )}
                    {parsedAcpRun.stopReason && (
                      <span className="px-2 py-0.5 rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] font-mono text-[var(--rok-text-muted)]">
                        {parsedAcpRun.stopReason}
                      </span>
                    )}
                    {parsedAcpRun.model && (
                      <span className="px-2 py-0.5 rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] font-mono text-[var(--rok-text-muted)]">
                        {parsedAcpRun.model}
                      </span>
                    )}
                  </div>

                  {parsedAcpRun.plan && parsedAcpRun.plan.length > 0 && (
                    <div className="space-y-1">
                      <div className="text-[11px] font-bold text-[var(--rok-text-secondary)] uppercase">
                        {bi('计划', 'Plan', lang)}
                      </div>
                      <div className="space-y-1">
                        {parsedAcpRun.plan.map((item, idx) => {
                          const s = (item.status ?? '').toLowerCase();
                          const isDone = s === 'completed' || s === 'done';
                          const isActive = s === 'in_progress' || s === 'active' || s === 'running';
                          return (
                            <div
                              key={`acp-plan-${idx}`}
                              className="flex items-start gap-1.5 text-[12px] text-[var(--rok-text-primary)]"
                            >
                              {isDone ? (
                                <CheckCircle2 className="w-3.5 h-3.5 text-[var(--rok-success)] shrink-0 mt-0.5" />
                              ) : isActive ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--rok-blue-accent)] shrink-0 mt-0.5" />
                              ) : (
                                <span className="w-3.5 h-3.5 inline-flex items-center justify-center shrink-0 mt-0.5 text-[var(--rok-text-muted)]">
                                  ○
                                </span>
                              )}
                              <span className={isDone ? 'line-through opacity-75' : ''}>{item.content}</span>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {parsedAcpRun.toolCalls && parsedAcpRun.toolCalls.length > 0 && (
                    <div className="space-y-1">
                      <div className="text-[11px] font-bold text-[var(--rok-text-secondary)] uppercase">
                        {bi('工具调用', 'Tool Calls', lang)}
                      </div>
                      <div className="space-y-1.5">
                        {parsedAcpRun.toolCalls.map((tc, idx) => (
                          <div
                            key={tc.toolCallId ?? `acp-tc-${idx}`}
                            className="rounded-lg bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] px-2.5 py-1.5 text-[11.5px] space-y-0.5"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-medium text-[var(--rok-text-primary)] truncate">
                                {tc.title || tc.name || tc.toolCallId || 'Tool call'}
                              </span>
                              <div className="flex items-center gap-1 shrink-0 text-[10px]">
                                {tc.kind && (
                                  <span className="px-1.5 py-0.5 rounded bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)]">
                                    {tc.kind}
                                  </span>
                                )}
                                {tc.status && (
                                  <span
                                    className={`px-1.5 py-0.5 rounded ${
                                      tc.status === 'completed'
                                        ? 'bg-[var(--rok-success)]/15 text-[var(--rok-success)]'
                                        : tc.status === 'failed' || tc.status === 'error'
                                          ? 'bg-[var(--rok-danger)]/15 text-[var(--rok-danger)]'
                                          : 'bg-[var(--rok-blue-accent)]/12 text-[var(--rok-blue-accent)]'
                                    }`}
                                  >
                                    {tc.status}
                                  </span>
                                )}
                              </div>
                            </div>
                            {tc.locations && tc.locations.length > 0 && (
                              <div className="flex flex-wrap gap-1.5 text-[10.5px] font-mono text-[var(--rok-text-muted)]">
                                {tc.locations.map((loc, li) => (
                                  <span key={`loc-${li}`}>
                                    {loc.path}
                                    {typeof loc.line === 'number' ? `:${loc.line}` : ''}
                                  </span>
                                ))}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {parsedAcpRun.usage && (
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-2 border-t border-[var(--rok-border-subtle)] text-[11px] font-mono text-[var(--rok-text-secondary)]">
                      {parsedAcpRun.usage.inputTokens !== undefined && (
                        <span>in {parsedAcpRun.usage.inputTokens}</span>
                      )}
                      {parsedAcpRun.usage.outputTokens !== undefined && (
                        <span>out {parsedAcpRun.usage.outputTokens}</span>
                      )}
                      {parsedAcpRun.usage.cachedTokens !== undefined && (
                        <span>cached {parsedAcpRun.usage.cachedTokens}</span>
                      )}
                      {parsedAcpRun.usage.costUsd !== undefined && (
                        <span className="font-semibold text-[var(--rok-text-primary)]">
                          ${parsedAcpRun.usage.costUsd.toFixed(4)}
                          {parsedAcpRun.usage.currency && parsedAcpRun.usage.currency !== 'USD'
                            ? ` ${parsedAcpRun.usage.currency}`
                            : ''}
                        </span>
                      )}
                    </div>
                  )}
                </div>
              )}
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
