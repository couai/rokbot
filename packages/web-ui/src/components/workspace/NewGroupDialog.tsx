import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Search, X } from 'lucide-react';
import { bi } from '@/lib/i18n';
import { focusInputElement } from '@/lib/desktop-focus';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { RokBotLivingAvatar } from '@/components/common/LivingAvatar';
import { Modal } from '@/components/common/Modal';

const MAX_GROUP_BOTS = 6;
const MIN_GROUP_BOTS = 2;

export const NewGroupDialog: React.FC = () => {
  const open = useUiStore((s) => s.newGroupOpen);
  const setOpen = useUiStore((s) => s.setNewGroupOpen);
  const pushToast = useUiStore((s) => s.pushToast);
  const lang = useSessionStore((s) => s.lang);
  const agents = useRosterStore((s) => s.agents);
  const createGroup = useRosterStore((s) => s.createGroup);

  const [step, setStep] = useState<'members' | 'name'>('members');
  const [name, setName] = useState('');
  const [memberQuery, setMemberQuery] = useState('');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const groupNameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open || step !== 'name') return;
    const raf = requestAnimationFrame(() => {
      focusInputElement(groupNameInputRef.current, { moveCaretToEnd: true });
    });
    return () => cancelAnimationFrame(raf);
  }, [open, step]);

  useEffect(() => {
    if (!open) {
      setStep('members');
      setName('');
      setMemberQuery('');
      setSelectedIds([]);
    }
  }, [open]);

  const eligibleBots = useMemo(() => agents.filter((a) => !a.isGroup), [agents]);

  const filteredBots = useMemo(() => {
    const q = memberQuery.trim().toLowerCase();
    if (!q) return eligibleBots;
    return eligibleBots.filter(
      (b) =>
        b.name.toLowerCase().includes(q) ||
        (b.title ?? '').toLowerCase().includes(q),
    );
  }, [eligibleBots, memberQuery]);

  const selectedMembers = useMemo(
    () =>
      selectedIds
        .map((id) => eligibleBots.find((b) => b.id === id))
        .filter((b): b is NonNullable<typeof b> => Boolean(b)),
    [eligibleBots, selectedIds],
  );

  const toggleId = (id: string) => {
    if (saving) return;
    setSelectedIds((prev) => {
      if (prev.includes(id)) return prev.filter((x) => x !== id);
      if (prev.length >= MAX_GROUP_BOTS) {
        pushToast(bi('群聊最多选择 6 个 Bot', 'Maximum 6 bots per group', lang), 'warning');
        return prev;
      }
      return [...prev, id];
    });
  };

  const handleClose = () => {
    if (saving) return;
    setOpen(false);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving || selectedIds.length < MIN_GROUP_BOTS) return;
    if (step === 'members') {
      setStep('name');
      return;
    }
    setSaving(true);
    try {
      await createGroup({
        ...(name.trim() ? { name: name.trim() } : {}),
        memberAgentIds: selectedIds,
      });
      setStep('members');
      setName('');
      setMemberQuery('');
      setSelectedIds([]);
      setOpen(false);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Create group failed', 'danger');
    } finally {
      setSaving(false);
    }
  };

  const defaultGroupLabel = selectedMembers.map((m) => m.name).join('、') || bi('新建群组', 'New Group', lang);

  return (
    <Modal
      open={open}
      onClose={handleClose}
      closeDisabled={saving}
      title={
        step === 'members'
          ? bi('选择群成员', 'Select Group Members', lang)
          : bi('命名群聊', 'Name Group Chat', lang)
      }
      testId="new-group-dialog"
    >
      <form onSubmit={handleSubmit} className="p-4 space-y-4">
        {step === 'members' ? (
          <>
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <span className="text-[13px] font-semibold text-[var(--rok-text-secondary)]">
                  {bi('选择至少 2 个成员 Bot', 'Select at least 2 member Bots', lang)}
                </span>
                <span
                  data-testid="new-group-count"
                  className="text-[12px] font-mono text-[var(--rok-text-muted)]"
                >
                  {selectedIds.length}/{MAX_GROUP_BOTS}
                </span>
              </div>

              {/* Searchable member filter */}
              <div className="mb-2 flex items-center gap-2 h-9 px-3 rounded-[var(--rok-radius-input)] bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border-subtle)] focus-within:ring-2 focus-within:ring-[var(--rok-blue-accent)]">
                <Search className="w-3.5 h-3.5 text-[var(--rok-text-muted)] shrink-0" />
                <input
                  data-testid="new-group-member-search"
                  type="text"
                  value={memberQuery}
                  onChange={(e) => setMemberQuery(e.target.value)}
                  placeholder={bi('搜索成员 Bot…', 'Search member Bots…', lang)}
                  className="flex-1 min-w-0 bg-transparent text-[13.5px] text-[var(--rok-text-primary)] outline-none placeholder:text-[var(--rok-text-muted)]"
                />
                {memberQuery && (
                  <button
                    type="button"
                    data-testid="new-group-member-search-clear"
                    onClick={() => setMemberQuery('')}
                    aria-label={bi('清除搜索', 'Clear search', lang)}
                    className="w-4 h-4 rounded-full flex items-center justify-center text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] cursor-pointer"
                  >
                    <X className="w-3 h-3" />
                  </button>
                )}
              </div>

              <div className="max-h-60 overflow-y-auto border border-[var(--rok-border)] rounded-[14px] divide-y divide-[var(--rok-border)]">
                {filteredBots.length === 0 ? (
                  <div className="p-4 text-center text-[13px] text-[var(--rok-text-muted)]">
                    {eligibleBots.length === 0
                      ? bi('暂无可用 Bot，请先创建 Bot', 'No Bots available yet', lang)
                      : bi('没有匹配的 Bot', 'No matching Bots', lang)}
                  </div>
                ) : (
                  filteredBots.map((bot) => {
                    const checked = selectedIds.includes(bot.id);
                    return (
                      <button
                        key={bot.id}
                        type="button"
                        data-testid={`new-group-member-${bot.id}`}
                        onClick={() => toggleId(bot.id)}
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
                          size={36}
                        />
                        <div className="flex-1 min-w-0">
                          <div className="text-[14px] font-medium truncate">{bot.name}</div>
                          {bot.title && (
                            <div className="text-[12px] text-[var(--rok-text-muted)] truncate">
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

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                disabled={saving}
                onClick={handleClose}
                className="h-9 px-4 rounded-full bg-[var(--rok-bg-surface-2)] text-[14px] font-medium disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
              >
                {bi('取消', 'Cancel', lang)}
              </button>
              <button
                type="button"
                data-testid="new-group-next-btn"
                disabled={saving || selectedIds.length < MIN_GROUP_BOTS}
                onClick={() => {
                  if (selectedIds.length >= MIN_GROUP_BOTS) setStep('name');
                }}
                className="h-9 px-5 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[14px] font-semibold disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
              >
                {bi('下一步', 'Next', lang)}
              </button>
            </div>
          </>
        ) : (
          <>
            {/* Step 2: ChannelAvatarPreview + optional group name + Skip vs Create CTA */}
            <div className="flex flex-col items-center gap-2 py-2">
              <div
                data-testid="new-group-avatar-preview"
                className="rounded-[24px] bg-[var(--rok-bg-surface-2)] p-4 flex flex-col items-center gap-2"
              >
                <RokBotLivingAvatar
                  id="new-group-preview"
                  name={name.trim() || defaultGroupLabel}
                  isGroup
                  memberAgents={selectedMembers}
                  size={76}
                />
              </div>
              <div className="text-[12px] text-[var(--rok-text-muted)] text-center max-w-xs truncate">
                {bi(
                  `${selectedMembers.length} 位成员：${selectedMembers.map((m) => m.name).join('、')}`,
                  `${selectedMembers.length} members: ${selectedMembers.map((m) => m.name).join(', ')}`,
                  lang,
                )}
              </div>
            </div>

            <div>
              <label className="block text-[13px] font-semibold text-[var(--rok-text-secondary)] mb-1">
                {bi('群名称（可选，留空将跳过并使用成员名）', 'Group name (optional)', lang)}
              </label>
              <input
                ref={groupNameInputRef}
                data-testid="new-group-name-input"
                type="text"
                autoFocus
                disabled={saving}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={bi('例如：产品研发组', 'e.g. Engineering Squad', lang)}
                className="w-full h-10 px-3 rounded-[var(--rok-radius-input)] bg-[var(--rok-bg-surface-2)] text-[14.5px] outline-none focus:ring-2 focus:ring-[var(--rok-blue-accent)]"
              />
            </div>

            <div className="flex items-center justify-between gap-2 pt-2">
              <button
                type="button"
                data-testid="new-group-back-btn"
                disabled={saving}
                onClick={() => setStep('members')}
                className="h-9 px-4 rounded-full bg-[var(--rok-bg-surface-2)] text-[14px] font-medium disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
              >
                {bi('上一步', 'Back', lang)}
              </button>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={saving}
                  onClick={handleClose}
                  className="h-9 px-4 rounded-full bg-[var(--rok-bg-surface-2)] text-[14px] font-medium disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
                >
                  {bi('取消', 'Cancel', lang)}
                </button>
                <button
                  type="submit"
                  data-testid="new-group-submit-btn"
                  disabled={saving || selectedIds.length < MIN_GROUP_BOTS}
                  className="h-9 px-5 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[14px] font-semibold disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
                >
                  {saving
                    ? bi('创建中…', 'Creating…', lang)
                    : name.trim().length > 0
                      ? bi('创建', 'Create', lang)
                      : bi('跳过', 'Skip', lang)}
                </button>
              </div>
            </div>
          </>
        )}
      </form>
    </Modal>
  );
};
