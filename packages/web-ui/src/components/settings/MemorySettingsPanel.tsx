import React, { useCallback, useEffect, useState } from 'react';
import { Brain, ExternalLink, Loader2, RefreshCw, Sparkles } from 'lucide-react';
import { bi } from '@/lib/i18n';
import { getSafeHttpUrl } from '@/lib/url-safety';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { getDesktopBridge, openHostAdminUrl } from '@/transport/desktop-bridge';
import { api, type BotMemoryEntry, type BotMemoryResponse } from '@/transport/api-client';
import { MarkdownDocumentEditor } from '@/components/common/MarkdownDocumentEditor';
import { StructuredMemoryList } from '@/components/common/StructuredMemoryList';

export const MemorySettingsPanel: React.FC = () => {
  const lang = useSessionStore((s) => s.lang);
  const activeAccount = useSessionStore((s) => s.activeAccount);
  const isAdmin = (activeAccount?.user?.role ?? 'member') === 'admin';
  const pushToast = useUiStore((s) => s.pushToast);

  const [content, setContent] = useState('');
  const [savedContent, setSavedContent] = useState('');
  const [entries, setEntries] = useState<BotMemoryEntry[]>([]);
  const [meta, setMeta] = useState<BotMemoryResponse['settings']>();
  const [budget, setBudget] = useState<{ usedChars: number; budgetChars: number; usagePct: number } | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [dreaming, setDreaming] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.getUserMemory();
      setContent(res.content ?? '');
      setSavedContent(res.content ?? '');
      setEntries(res.entries ?? []);
      setMeta(res.settings);
      if (typeof res.budgetChars === 'number' && typeof res.usedChars === 'number') {
        setBudget({
          usedChars: res.usedChars,
          budgetChars: res.budgetChars,
          usagePct: typeof res.usagePct === 'number' ? res.usagePct : Math.round((res.usedChars / Math.max(1, res.budgetChars)) * 100),
        });
      } else {
        setBudget(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : bi('读取共享记忆失败', 'Failed to load shared memory', lang));
    } finally {
      setLoading(false);
    }
  }, [lang]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const onMemUpdated = (ev: Event) => {
      const detail = (ev as CustomEvent<{ scope?: string }>).detail;
      if (!detail || detail.scope === 'user' || !detail.scope) {
        void load();
      }
    };
    window.addEventListener('rokbot:memory-updated', onMemUpdated);
    return () => window.removeEventListener('rokbot:memory-updated', onMemUpdated);
  }, [load]);

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    try {
      const res = await api.updateUserMemory(content);
      setContent(res.content ?? content);
      setSavedContent(res.content ?? content);
      if (Array.isArray(res.entries)) setEntries(res.entries);
      pushToast(bi('共享用户记忆已保存', 'Shared user memory saved', lang), 'success');
    } catch (err) {
      const msg = err instanceof Error ? err.message : bi('保存失败', 'Failed to save', lang);
      setError(msg);
      pushToast(msg, 'danger');
    } finally {
      setSaving(false);
    }
  };

  const handleDream = async () => {
    setDreaming(true);
    try {
      const res = await api.runMemoryDream();
      await load();
      pushToast(
        bi(
          `整理完成：扫描 ${res.scannedAgents} 个 Bot，归档 ${res.archived} 条`,
          `Auto Dream complete: ${res.scannedAgents} Bots scanned, ${res.archived} archived`,
          lang,
        ),
        'success',
      );
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Dream failed', 'danger');
    } finally {
      setDreaming(false);
    }
  };

  const adminMemoryUrl = activeAccount?.gatewayUrl
    ? getSafeHttpUrl(`${activeAccount.gatewayUrl.replace(/\/+$/, '')}/admin/#memory`) ?? undefined
    : undefined;

  return (
    <div data-testid="settings-panel-memory" data-setting-item-id="memory.shared" className="space-y-4">
      <div className="p-4 rounded-[18px] bg-[var(--rok-bg-card)] border border-[var(--rok-border)] space-y-3">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2">
            <Brain className="w-4 h-4 text-[var(--rok-text-primary)]" />
            <span className="text-[14px] font-semibold">
              {bi('共享长期记忆 (Shared Memory)', 'Shared Long-Term Memory', lang)}
            </span>
          </div>
          <div className="flex items-center gap-1.5 flex-wrap">
            <button
              type="button"
              data-testid="shared-memory-dream-btn"
              disabled={dreaming}
              onClick={() => void handleDream()}
              className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[11.5px] font-medium inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
            >
              {dreaming ? <Loader2 className="w-3 h-3 animate-spin" /> : <Sparkles className="w-3 h-3" />}
              <span>{bi('立即整理', 'Auto Dream', lang)}</span>
            </button>
            <button
              type="button"
              data-testid="shared-memory-reload-btn"
              disabled={loading}
              onClick={() => void load()}
              className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[11.5px] font-medium inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
              <span>{bi('刷新', 'Reload', lang)}</span>
            </button>
          </div>
        </div>

        <div className="text-[12px] text-[var(--rok-text-secondary)] flex items-center justify-between gap-2 flex-wrap">
          <span>
            {bi(
              '跨所有 Bot 共享的个人画像、沟通偏好与全局规则；UI 所见即注入模型的全部内容，AI 可按 ID 精准增删改查。',
              'Shared across all your Bots. What you see here is exactly what is injected; AI can list, edit, archive, and remove items transparently.',
              lang,
            )}
          </span>
          <div className="flex items-center gap-2 flex-wrap">
            {budget && (
              <span
                data-testid="shared-memory-budget"
                className={`text-[11px] px-2 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)] font-mono ${
                  budget.usagePct >= 85 ? 'text-[var(--rok-warning)]' : 'text-[var(--rok-text-muted)]'
                }`}
              >
                {budget.usedChars}/{budget.budgetChars} chars
              </span>
            )}
            {meta && (
              <span className="text-[11px] px-2 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)] font-mono">
                {meta.enabled ? bi('自动提炼已开', 'Auto-extract ON', lang) : bi('显式管理模式', 'Explicit-first', lang)}
                {meta.externalProviderKind && meta.externalProviderKind !== 'none'
                  ? ` · ${meta.externalProviderLabel || meta.externalProviderKind}`
                  : ''}
              </span>
            )}
          </div>
        </div>

        {isAdmin && (getDesktopBridge() || adminMemoryUrl) && (
          <a
            href={adminMemoryUrl || '#'}
            target="_blank"
            rel="noopener noreferrer"
            data-testid="memory-open-admin-link"
            onClick={(e) => {
              e.preventDefault();
              void openHostAdminUrl(activeAccount?.gatewayUrl, '#memory');
            }}
            className="inline-flex items-center gap-1 text-[11.5px] text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] underline underline-offset-2"
          >
            <ExternalLink className="w-3 h-3" />
            <span>
              {bi(
                '前往 Host 管理后台配置预算、防毒防火墙与外部记忆插件（Mem0 / Supermemory / Honcho / Hindsight / HTTP / Plugin / MCP）',
                'Configure budgets, Write Guard & external memory plugins in Host Admin',
                lang,
              )}
            </span>
          </a>
        )}

        {error && (
          <div className="px-2.5 py-1.5 rounded-lg bg-[var(--rok-danger)]/10 text-[11.5px] text-[var(--rok-danger)]">
            {error}
          </div>
        )}

        <MarkdownDocumentEditor
          value={content}
          onChange={setContent}
          savedValue={savedContent}
          loading={loading}
          saving={saving}
          rows={6}
          textareaTestId="shared-memory-textarea"
          saveBtnTestId="shared-memory-save-btn"
          saveLabel={bi('保存共享记忆', 'Save Shared Memory', lang)}
          onSave={() => void handleSave()}
          placeholder={bi(
            '例如：我更喜欢简洁的中文回复、我的时区是 Asia/Shanghai…',
            'e.g. Prefer concise replies, timezone Asia/Shanghai…',
            lang,
          )}
        />

        <StructuredMemoryList
          scope="user"
          entries={entries}
          onRefresh={() => void load()}
          testIdPrefix="shared-memory"
        />
      </div>
    </div>
  );
};
