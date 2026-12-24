import React, { useState } from 'react';
import { RokBotCheckbox } from '@/components/common/RokBotCheckbox';
import { Check, Plus, Trash2, UserPlus } from 'lucide-react';
import { bi } from '@/lib/i18n';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { getDesktopBridge } from '@/transport/desktop-bridge';
import { Avatar } from './Avatar';
import { Modal } from './Modal';

function defaultHostUrl(): string {
  if (typeof window !== 'undefined' && window.location.protocol.startsWith('http')) {
    return window.location.origin;
  }
  return 'http://192.168.31.169:18990';
}

export const AccountSwitcherModal: React.FC = () => {
  const open = useUiStore((s) => s.accountSwitcherOpen);
  const setOpen = useUiStore((s) => s.setAccountSwitcherOpen);
  const setRoute = useUiStore((s) => s.setRoute);
  const closeSettings = useUiStore((s) => s.closeSettings);
  const pushToast = useUiStore((s) => s.pushToast);

  const lang = useSessionStore((s) => s.lang);
  const accounts = useSessionStore((s) => s.accounts);
  const savedAccounts = useSessionStore((s) => s.savedAccounts);
  const activeAccount = useSessionStore((s) => s.activeAccount);
  const profile = useSessionStore((s) => s.profile);
  const switchAccount = useSessionStore((s) => s.switchAccount);
  const removeAccount = useSessionStore((s) => s.removeAccount);
  const pair = useSessionStore((s) => s.pair);
  const refreshHostContext = useSessionStore((s) => s.refreshHostContext);

  const [addOpen, setAddOpen] = useState(false);
  const [hostUrl, setHostUrl] = useState(() => activeAccount?.gatewayUrl || defaultHostUrl());
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const isDesktop = Boolean(getDesktopBridge());
  const [preferTailcat, setPreferTailcat] = useState(isDesktop);
  const [submitting, setSubmitting] = useState(false);
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [removeTarget, setRemoveTarget] = useState<{ id: string; label: string } | null>(null);

  const displayList = savedAccounts.length > 0 ? savedAccounts : accounts;

  const handleClose = () => {
    setAddOpen(false);
    setError(null);
    setOpen(false);
  };

  const handleSwitch = async (id: string) => {
    if (id === activeAccount?.id) {
      handleClose();
      return;
    }
    setSwitchingId(id);
    setError(null);
    try {
      await switchAccount(id);
      pushToast(bi('已切换账号', 'Switched account', lang), 'success');
      handleClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : bi('切换账号失败', 'Failed to switch account', lang));
    } finally {
      setSwitchingId(null);
    }
  };

  const handleAddAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedHost = hostUrl.trim();
    if (!trimmedHost || !password) {
      setError(bi('请输入 Host 地址和密码', 'Please enter Host URL and password', lang));
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await pair({
        gatewayUrl: trimmedHost,
        password,
        preferTailcat: /^tailcat:\/\/connect\//i.test(trimmedHost) || /^tc[A-Za-z0-9_-]{30,16384}$/.test(trimmedHost) ? true : preferTailcat,
        ...(username.trim() ? { username: username.trim() } : {}),
      });
      await Promise.all([refreshHostContext(), useRosterStore.getState().loadAgents()]);
      setUsername('');
      setPassword('');
      setAddOpen(false);
      pushToast(bi('已添加并切换到新账号', 'Added & switched account', lang), 'success');
      handleClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : bi('登录失败', 'Sign in failed', lang));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={handleClose}
      title={bi('账号切换与管理', 'Switch or Add Account', lang)}
      testId="account-switcher-modal"
    >
      <div className="p-4 space-y-4">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold text-[var(--rok-text-muted)]">
            {bi(`已保存账号 (${displayList.length})`, `Saved Accounts (${displayList.length})`, lang)}
          </span>
          <button
            type="button"
            data-testid="switcher-add-account-btn"
            onClick={() => {
              setError(null);
              setHostUrl(activeAccount?.gatewayUrl || defaultHostUrl());
              setAddOpen((v) => !v);
            }}
            className="h-8 px-3 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-xs font-semibold inline-flex items-center gap-1 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>{bi('添加账号', 'Add Account', lang)}</span>
          </button>
        </div>

        {error && (
          <div
            role="alert"
            className="px-3 py-2 rounded-[10px] bg-[var(--rok-danger)]/10 text-xs text-[var(--rok-danger)] font-medium"
          >
            {error}
          </div>
        )}

        {addOpen && (
          <form
            data-testid="switcher-add-account-form"
            onSubmit={handleAddAccount}
            className="p-3.5 rounded-[14px] bg-[var(--rok-bg-surface-2)]/70 border border-[var(--rok-border-subtle)] space-y-2.5"
          >
            <div className="text-xs font-semibold text-[var(--rok-text-secondary)]">
              {bi('登录新账号（保留现有已保存账号）', 'Sign in to another account (keeps existing accounts)', lang)}
            </div>
            <input
              type="text"
              inputMode="url"
              required
              autoFocus
              data-testid="switcher-add-host-input"
              value={hostUrl}
              onChange={(e) => {
                const v = e.target.value;
                setHostUrl(v);
                if (/^tailcat:\/\/connect\//i.test(v.trim()) || /^tc[A-Za-z0-9_-]{30,16384}$/.test(v.trim())) {
                  setPreferTailcat(true);
                }
              }}
              placeholder={
                isDesktop
                  ? bi('https://host.example.com 或 tailcat://...', 'https://host.example.com or tailcat://...', lang)
                  : bi('https://host.example.com', 'https://host.example.com', lang)
              }
              className="w-full h-9 px-3 rounded-[10px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] text-sm outline-none"
            />
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <input
                type="text"
                data-testid="switcher-add-username-input"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder={bi('用户名（如 admin）', 'Username', lang)}
                className="h-9 px-3 rounded-[10px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] text-sm outline-none"
              />
              <input
                type="password"
                required
                data-testid="switcher-add-password-input"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={bi('密码', 'Password', lang)}
                className="h-9 px-3 rounded-[10px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] text-sm outline-none"
              />
            </div>
            {isDesktop && (
              <label className="flex items-center gap-2 text-[12px] text-[var(--rok-text-secondary)] cursor-pointer select-none pt-0.5">
                <RokBotCheckbox
                  testId="switcher-add-tailcat-checkbox"
                  checked={preferTailcat || /^tailcat:\/\/connect\//i.test(hostUrl.trim()) || /^tc[A-Za-z0-9_-]{30,16384}$/.test(hostUrl.trim())}
                  onChange={(checked) => setPreferTailcat(checked)}
                />
                <span>{bi('尝试 Tailcat 连接（不可用时自动回退）', 'Try Tailcat connection (auto-fallback if unavailable)', lang)}</span>
              </label>
            )}
            <div className="flex items-center justify-between gap-2 pt-1">
              <button
                type="button"
                data-testid="switcher-open-login-page-btn"
                onClick={() => {
                  handleClose();
                  closeSettings();
                  setRoute('login');
                }}
                className="text-xs text-[var(--rok-text-primary)] hover:underline cursor-pointer inline-flex items-center gap-1"
              >
                <UserPlus className="w-3.5 h-3.5" />
                <span>{bi('打开登录页', 'Open full login page', lang)}</span>
              </button>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setAddOpen(false)}
                  className="h-8 px-3 rounded-full bg-[var(--rok-bg-card)] text-xs font-medium cursor-pointer"
                >
                  {bi('取消', 'Cancel', lang)}
                </button>
                <button
                  type="submit"
                  data-testid="switcher-add-submit-btn"
                  disabled={submitting || !hostUrl.trim() || !password}
                  className="h-8 px-3.5 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-xs font-semibold disabled:opacity-40 cursor-pointer"
                >
                  {submitting ? bi('登录中…', 'Signing in…', lang) : bi('登录并切换', 'Sign in & switch', lang)}
                </button>
              </div>
            </div>
          </form>
        )}

        {displayList.length === 0 ? (
          <div className="py-6 text-center text-sm text-[var(--rok-text-muted)]">
            {bi('暂无已保存账号', 'No saved accounts yet', lang)}
          </div>
        ) : (
          <div className="divide-y divide-[var(--rok-border-subtle)] rounded-[14px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-paper)] overflow-hidden">
            {displayList.map((acc) => {
              const isActive = acc.id === activeAccount?.id;
              const avatarUrl = isActive
                ? profile.avatarDataUrl ?? null
                : (acc as { avatarDataUrl?: string | null }).avatarDataUrl ?? null;
              const displayName =
                (isActive && profile.displayName) || acc.user?.displayName || acc.label || 'RokBot';
              return (
                <div
                  key={acc.id}
                  data-testid={`switcher-account-row-${acc.id}`}
                  className={`px-3.5 py-2.5 flex items-center justify-between gap-2.5 ${
                    isActive ? 'bg-[var(--rok-bg-card)]' : 'hover:bg-[var(--rok-bg-surface-2)]/40'
                  }`}
                >
                  <button
                    type="button"
                    data-testid={`switcher-select-${acc.id}`}
                    disabled={switchingId === acc.id}
                    onClick={() => void handleSwitch(acc.id)}
                    className="flex-1 min-w-0 flex items-center gap-3 text-left cursor-pointer"
                  >
                    <Avatar
                      id={acc.deviceId || acc.id}
                      name={displayName}
                      avatarDataUrl={avatarUrl}
                      size={36}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="text-[13.5px] font-semibold truncate">{displayName}</span>
                        {acc.user?.role && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] shrink-0">
                            {acc.user.role === 'admin'
                              ? bi('管理员', 'Admin', lang)
                              : bi('成员', 'Member', lang)}
                          </span>
                        )}
                      </div>
                      <div className="text-[11.5px] text-[var(--rok-text-muted)] truncate">
                        {acc.user?.username ? `@${acc.user.username} · ` : ''}
                        {acc.gatewayUrl}
                      </div>
                    </div>
                  </button>

                  <div className="flex items-center gap-1.5 shrink-0">
                    {isActive ? (
                      <span
                        data-testid={`switcher-active-badge-${acc.id}`}
                        className="h-7 px-2.5 rounded-full bg-[var(--rok-success)]/12 text-[var(--rok-success)] text-xs font-semibold inline-flex items-center gap-1"
                      >
                        <Check className="w-3.5 h-3.5" />
                        <span>{bi('当前', 'Active', lang)}</span>
                      </span>
                    ) : (
                      <button
                        type="button"
                        data-testid={`switcher-switch-btn-${acc.id}`}
                        disabled={switchingId === acc.id}
                        onClick={() => void handleSwitch(acc.id)}
                        className="h-7 px-3 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] text-xs font-semibold cursor-pointer"
                      >
                        {switchingId === acc.id ? '…' : bi('切换', 'Switch', lang)}
                      </button>
                    )}
                    <button
                      type="button"
                      data-testid={`switcher-remove-${acc.id}`}
                      onClick={() => setRemoveTarget({ id: acc.id, label: displayName })}
                      aria-label={bi('移除账号', 'Remove account', lang)}
                      title={bi('移除账号', 'Remove account', lang)}
                      className="w-7 h-7 rounded-full flex items-center justify-center text-[var(--rok-text-muted)] hover:text-[var(--rok-danger)] hover:bg-[var(--rok-danger)]/10 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Confirm Remove Account Modal */}
      <Modal
        open={Boolean(removeTarget)}
        onClose={() => setRemoveTarget(null)}
        title={bi('移除账号', 'Remove Account', lang)}
        maxWidthClass="max-w-sm"
        testId="switcher-confirm-remove-modal"
      >
        <div className="p-4 space-y-4">
          <p className="text-sm text-[var(--rok-text-secondary)] m-0">
            {bi(
              `确定要移除已保存账号“${removeTarget?.label ?? ''}”吗？`,
              `Remove saved account "${removeTarget?.label ?? ''}"?`,
              lang,
            )}
          </p>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              data-testid="switcher-confirm-remove-cancel-btn"
              onClick={() => setRemoveTarget(null)}
              className="h-9 px-4 rounded-full bg-[var(--rok-bg-surface-2)] text-xs font-semibold cursor-pointer"
            >
              {bi('取消', 'Cancel', lang)}
            </button>
            <button
              type="button"
              data-testid="switcher-confirm-remove-confirm-btn"
              onClick={() => {
                const target = removeTarget;
                setRemoveTarget(null);
                if (target) {
                  void removeAccount(target.id).then(() =>
                    pushToast(bi('已移除账号', 'Account removed', lang), 'info'),
                  );
                }
              }}
              className="h-9 px-4 rounded-full bg-[var(--rok-danger)] text-white text-xs font-semibold cursor-pointer"
            >
              {bi('确认移除', 'Remove', lang)}
            </button>
          </div>
        </div>
      </Modal>
    </Modal>
  );
};
