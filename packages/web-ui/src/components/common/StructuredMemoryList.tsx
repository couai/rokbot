import React, { useState } from 'react';
import { Archive, Check, Pencil, Pin, Plus, RotateCcw, Trash2, X } from 'lucide-react';
import type { BotMemoryEntry } from '@/transport/api-client';
import { bi } from '@/lib/i18n';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

const CATEGORY_LABELS: Record<NonNullable<BotMemoryEntry['category']>, { zh: string; en: string }> = {
  profile: { zh: '画像', en: 'Profile' },
  preference: { zh: '偏好', en: 'Preference' },
  feedback: { zh: '反馈', en: 'Feedback' },
  project: { zh: '项目', en: 'Project' },
  fact: { zh: '事实', en: 'Fact' },
  reference: { zh: '引用', en: 'Reference' },
};

const SOURCE_LABELS: Record<string, { zh: string; en: string }> = {
  manual: { zh: '手动', en: 'manual' },
  tool: { zh: '对话工具', en: 'tool' },
  auto_extract: { zh: '自动提炼', en: 'auto' },
  'auto-consolidation': { zh: '自动提炼', en: 'auto' },
  pre_compaction: { zh: '压缩前刷盘', en: 'pre-compact' },
  dream_consolidation: { zh: 'Auto Dream', en: 'dream' },
  manual_extract: { zh: '手动提炼', en: 'extract' },
  worker_summary: { zh: '子任务沉淀', en: 'worker' },
};

interface StructuredMemoryListProps {
  scope: 'agent' | 'user';
  agentId?: string;
  entries: BotMemoryEntry[];
  onRefresh: () => void;
  testIdPrefix?: string;
}

export const StructuredMemoryList: React.FC<StructuredMemoryListProps> = ({
  scope,
  agentId,
  entries,
  onRefresh,
  testIdPrefix = 'memory',
}) => {
  const lang = useSessionStore((s) => s.lang);
  const pushToast = useUiStore((s) => s.pushToast);

  const [tab, setTab] = useState<'active' | 'archived'>('active');
  const [adding, setAdding] = useState(false);
  const [newContent, setNewContent] = useState('');
  const [newCategory, setNewCategory] = useState<NonNullable<BotMemoryEntry['category']>>(
    scope === 'user' ? 'preference' : 'fact',
  );
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editContent, setEditContent] = useState('');
  const [editCategory, setEditCategory] = useState<NonNullable<BotMemoryEntry['category']>>('fact');
  const [busyId, setBusyId] = useState<string | null>(null);

  const activeItems = entries.filter((e) => (e.status ?? 'active') === 'active');
  const archivedItems = entries.filter((e) => e.status === 'archived' || e.status === 'superseded');
  const visible = tab === 'active' ? activeItems : archivedItems;

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newContent.trim()) return;
    setBusyId('__add__');
    try {
      await api.createMemoryItem({
        scope,
        ...(scope === 'agent' && agentId ? { agentId } : {}),
        category: newCategory,
        content: newContent.trim(),
      });
      setNewContent('');
      setAdding(false);
      onRefresh();
      pushToast(bi('已添加记忆条目', 'Memory item added', lang), 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Add failed', 'danger');
    } finally {
      setBusyId(null);
    }
  };

  const handleSaveEdit = async (id: string) => {
    if (!editContent.trim()) return;
    setBusyId(id);
    try {
      await api.updateMemoryItem(id, {
        content: editContent.trim(),
        category: editCategory,
      });
      setEditingId(null);
      onRefresh();
      pushToast(bi('已更新记忆条目', 'Memory item updated', lang), 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Update failed', 'danger');
    } finally {
      setBusyId(null);
    }
  };

  const handleTogglePin = async (item: BotMemoryEntry) => {
    if (!item.id) return;
    setBusyId(item.id);
    try {
      await api.updateMemoryItem(item.id, { pinned: !item.pinned });
      onRefresh();
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Update failed', 'danger');
    } finally {
      setBusyId(null);
    }
  };

  const handleSetStatus = async (item: BotMemoryEntry, status: 'active' | 'archived') => {
    if (!item.id) return;
    setBusyId(item.id);
    try {
      await api.updateMemoryItem(item.id, { status });
      onRefresh();
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Update failed', 'danger');
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (item: BotMemoryEntry) => {
    if (!item.id) return;
    setBusyId(item.id);
    try {
      await api.deleteMemoryItem(item.id);
      onRefresh();
      pushToast(bi('已删除记忆条目', 'Memory item deleted', lang), 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Delete failed', 'danger');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div data-testid={`${testIdPrefix}-structured-list`} className="space-y-2 pt-2 border-t border-[var(--rok-border-subtle)]">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="inline-flex items-center gap-1 p-0.5 rounded-full bg-[var(--rok-bg-surface-2)]">
          <button
            type="button"
            data-testid={`${testIdPrefix}-tab-active`}
            onClick={() => setTab('active')}
            className={`h-6 px-2.5 rounded-full text-[11px] font-semibold cursor-pointer ${
              tab === 'active'
                ? 'bg-[var(--rok-bg-card)] text-[var(--rok-text-primary)] shadow-xs'
                : 'text-[var(--rok-text-muted)]'
            }`}
          >
            {bi(`活跃 (${activeItems.length})`, `Active (${activeItems.length})`, lang)}
          </button>
          <button
            type="button"
            data-testid={`${testIdPrefix}-tab-archived`}
            onClick={() => setTab('archived')}
            className={`h-6 px-2.5 rounded-full text-[11px] font-semibold cursor-pointer ${
              tab === 'archived'
                ? 'bg-[var(--rok-bg-card)] text-[var(--rok-text-primary)] shadow-xs'
                : 'text-[var(--rok-text-muted)]'
            }`}
          >
            {bi(`归档 (${archivedItems.length})`, `Archive (${archivedItems.length})`, lang)}
          </button>
        </div>
        <button
          type="button"
          data-testid={`${testIdPrefix}-add-item-btn`}
          onClick={() => setAdding((v) => !v)}
          className="h-6 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-ripple)] text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer"
        >
          <Plus className="w-3 h-3" />
          <span>{bi('新增条目', 'Add Item', lang)}</span>
        </button>
      </div>

      {adding && (
        <form
          data-testid={`${testIdPrefix}-add-item-form`}
          onSubmit={handleAdd}
          className="p-2.5 rounded-[10px] border border-[var(--rok-border)] bg-[var(--rok-bg-surface-2)]/60 space-y-2"
        >
          <div className="flex items-center gap-2">
            <select
              value={newCategory}
              onChange={(e) => setNewCategory(e.target.value as NonNullable<BotMemoryEntry['category']>)}
              className="h-7 px-2 rounded-lg bg-[var(--rok-bg-card)] border border-[var(--rok-border)] text-[11.5px]"
            >
              {(Object.keys(CATEGORY_LABELS) as Array<NonNullable<BotMemoryEntry['category']>>).map((c) => (
                <option key={c} value={c}>
                  {bi(CATEGORY_LABELS[c].zh, CATEGORY_LABELS[c].en, lang)}
                </option>
              ))}
            </select>
            <input
              type="text"
              autoFocus
              value={newContent}
              onChange={(e) => setNewContent(e.target.value)}
              data-testid={`${testIdPrefix}-add-item-input`}
              placeholder={bi('输入一条长期记忆事实或规则…', 'Enter a durable fact or rule…', lang)}
              className="flex-1 h-7 px-2.5 rounded-lg bg-[var(--rok-bg-card)] border border-[var(--rok-border)] text-[12px] outline-none"
            />
          </div>
          <div className="flex justify-end gap-1.5">
            <button
              type="button"
              onClick={() => setAdding(false)}
              className="h-6 px-2.5 rounded-full bg-[var(--rok-bg-card)] text-[11px] cursor-pointer"
            >
              {bi('取消', 'Cancel', lang)}
            </button>
            <button
              type="submit"
              data-testid={`${testIdPrefix}-add-item-submit`}
              disabled={busyId === '__add__' || !newContent.trim()}
              className="h-6 px-3 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[11px] font-semibold cursor-pointer disabled:opacity-50"
            >
              {bi('添加', 'Add', lang)}
            </button>
          </div>
        </form>
      )}

      {visible.length === 0 ? (
        <div className="py-3 text-center text-[11.5px] text-[var(--rok-text-muted)] rounded-[10px] border border-dashed border-[var(--rok-border)]">
          {tab === 'active'
            ? bi('暂无活跃记忆条目。可手动新增，或让 AI 通过 ManageMemory 记录。', 'No active memory entries yet. Add one manually or ask the Bot to remember it.', lang)
            : bi('暂无已归档或被替代的历史条目', 'No archived or superseded entries', lang)}
        </div>
      ) : (
        <div className="space-y-1.5 max-h-[280px] overflow-y-auto pr-0.5">
          {visible.map((item) => {
            const id = item.id ?? '';
            const cat = (item.category ?? 'fact') as NonNullable<BotMemoryEntry['category']>;
            const catMeta = CATEGORY_LABELS[cat] ?? CATEGORY_LABELS.fact;
            const srcMeta = item.source ? SOURCE_LABELS[item.source] : undefined;
            const isEditing = editingId === id && id.length > 0;

            return (
              <div
                key={id || item.content}
                data-testid={`${testIdPrefix}-item-${id}`}
                className="p-2.5 rounded-[10px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-paper)] space-y-1.5"
              >
                {isEditing ? (
                  <div className="space-y-1.5">
                    <div className="flex items-center gap-1.5">
                      <select
                        value={editCategory}
                        onChange={(e) => setEditCategory(e.target.value as NonNullable<BotMemoryEntry['category']>)}
                        className="h-7 px-2 rounded-lg bg-[var(--rok-bg-card)] border border-[var(--rok-border)] text-[11px]"
                      >
                        {(Object.keys(CATEGORY_LABELS) as Array<NonNullable<BotMemoryEntry['category']>>).map((c) => (
                          <option key={c} value={c}>
                            {bi(CATEGORY_LABELS[c].zh, CATEGORY_LABELS[c].en, lang)}
                          </option>
                        ))}
                      </select>
                      <input
                        type="text"
                        value={editContent}
                        onChange={(e) => setEditContent(e.target.value)}
                        data-testid={`${testIdPrefix}-edit-input-${id}`}
                        className="flex-1 h-7 px-2 rounded-lg bg-[var(--rok-bg-card)] border border-[var(--rok-border)] text-[12px] outline-none"
                      />
                    </div>
                    <div className="flex justify-end gap-1">
                      <button
                        type="button"
                        onClick={() => setEditingId(null)}
                        className="h-6 px-2 rounded-full bg-[var(--rok-bg-surface-2)] text-[11px] inline-flex items-center gap-0.5 cursor-pointer"
                      >
                        <X className="w-3 h-3" />
                        <span>{bi('取消', 'Cancel', lang)}</span>
                      </button>
                      <button
                        type="button"
                        data-testid={`${testIdPrefix}-edit-save-${id}`}
                        disabled={busyId === id}
                        onClick={() => void handleSaveEdit(id)}
                        className="h-6 px-2.5 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[11px] font-semibold inline-flex items-center gap-0.5 cursor-pointer"
                      >
                        <Check className="w-3 h-3" />
                        <span>{bi('保存', 'Save', lang)}</span>
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 space-y-1">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)]">
                          {bi(catMeta.zh, catMeta.en, lang)}
                        </span>
                        {id && (
                          <span className="text-[9.5px] font-mono px-1 py-0.5 rounded bg-[var(--rok-bg-surface-2)]/70 text-[var(--rok-text-muted)]">
                            {id}
                          </span>
                        )}
                        {item.pinned && (
                          <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-[var(--rok-accent)]/12 text-[var(--rok-text-primary)]">
                            {bi('置顶', 'Pinned', lang)}
                          </span>
                        )}
                        {item.status === 'superseded' && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--rok-warning)]/15 text-[var(--rok-warning)]">
                            {bi('已替代', 'Superseded', lang)}
                          </span>
                        )}
                        {srcMeta && (
                          <span className="text-[10px] text-[var(--rok-text-muted)]">
                            {bi(srcMeta.zh, srcMeta.en, lang)}
                          </span>
                        )}
                        {(item.evidenceCount ?? 1) > 1 && (
                          <span className="text-[10px] font-mono text-[var(--rok-text-muted)]">
                            ×{item.evidenceCount}
                          </span>
                        )}
                      </div>
                      <div className="text-[12px] text-[var(--rok-text-primary)] leading-snug break-words">
                        {item.content}
                      </div>
                    </div>
                    {id && (
                      <div className="flex items-center gap-0.5 shrink-0">
                        {tab === 'active' ? (
                          <>
                            <button
                              type="button"
                              title={item.pinned ? bi('取消置顶', 'Unpin', lang) : bi('置顶', 'Pin', lang)}
                              data-testid={`${testIdPrefix}-pin-${id}`}
                              disabled={busyId === id}
                              onClick={() => void handleTogglePin(item)}
                              className={`w-6 h-6 rounded-full hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-center cursor-pointer ${
                                item.pinned ? 'text-[var(--rok-text-primary)]' : 'text-[var(--rok-text-muted)]'
                              }`}
                            >
                              <Pin className="w-3 h-3" />
                            </button>
                            <button
                              type="button"
                              title={bi('编辑', 'Edit', lang)}
                              data-testid={`${testIdPrefix}-edit-${id}`}
                              disabled={busyId === id}
                              onClick={() => {
                                setEditingId(id);
                                setEditContent(item.content);
                                setEditCategory(cat);
                              }}
                              className="w-6 h-6 rounded-full hover:bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)] flex items-center justify-center cursor-pointer"
                            >
                              <Pencil className="w-3 h-3" />
                            </button>
                            <button
                              type="button"
                              title={bi('移入归档', 'Archive', lang)}
                              data-testid={`${testIdPrefix}-archive-${id}`}
                              disabled={busyId === id}
                              onClick={() => void handleSetStatus(item, 'archived')}
                              className="w-6 h-6 rounded-full hover:bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)] flex items-center justify-center cursor-pointer"
                            >
                              <Archive className="w-3 h-3" />
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            title={bi('恢复为活跃', 'Restore', lang)}
                            data-testid={`${testIdPrefix}-restore-${id}`}
                            disabled={busyId === id}
                            onClick={() => void handleSetStatus(item, 'active')}
                            className="w-6 h-6 rounded-full hover:bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] flex items-center justify-center cursor-pointer"
                          >
                            <RotateCcw className="w-3 h-3" />
                          </button>
                        )}
                        <button
                          type="button"
                          title={bi('删除', 'Delete', lang)}
                          data-testid={`${testIdPrefix}-delete-${id}`}
                          disabled={busyId === id}
                          onClick={() => void handleDelete(item)}
                          className="w-6 h-6 rounded-full hover:bg-[var(--rok-danger)]/12 text-[var(--rok-danger)] flex items-center justify-center cursor-pointer"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
