import React, { useEffect, useState } from 'react';
import {
  Activity,
  ArrowUpRight,
  Bell,
  BellOff,
  CheckCircle2,
  CheckCheck,
  RotateCw,
  Send,
  Trash2,
} from 'lucide-react';
import { bi, formatListTime, stripMarkdownForPreview } from '@/lib/i18n';
import { openPluginDeepLink, parsePluginDeepLink } from '@/lib/plugin-deeplink';
import { api, getDesktopBridge, type ActivityInboxItem } from '@/transport';
import { playNotificationSound } from '@/lib/sounds';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { resolveNotificationAgentId } from '@/stores/sse-coordinator';
import { useUiStore } from '@/stores/ui-store';
import { Modal } from '@/components/common/Modal';
import { RokBotSwitch } from '@/components/common/RokBotSwitch';

/** Resolve the chat a notification points at (explicit agentId, deep link, or title fallback). */
export function notificationAgentId(n: { agentId?: string; deepLink?: string; title?: string }): string | null {
  return resolveNotificationAgentId(n);
}

function resolveActivityAgentId(item: ActivityInboxItem): string | null {
  if (item.agentId) return item.agentId;
  const p = item.payload;
  if (p && typeof p.agentId === 'string' && p.agentId) return p.agentId;
  return null;
}

function resolveActivityAutomationId(item: ActivityInboxItem): string | null {
  const p = item.payload;
  if (!p) return null;
  if (typeof p.automationId === 'string' && p.automationId) return p.automationId;
  if (typeof p.routineId === 'string' && p.routineId) return p.routineId;
  return null;
}

export const NotificationsDrawer: React.FC = () => {
  const open = useUiStore((s) => s.notificationsOpen);
  const setOpen = useUiStore((s) => s.setNotificationsOpen);
  const pushToast = useUiStore((s) => s.pushToast);
  const lang = useSessionStore((s) => s.lang);
  const activeAccountId = useSessionStore((s) => s.activeAccount?.id ?? null);
  const notifications = useSessionStore((s) => s.notifications);
  const unreadIds = useSessionStore((s) => s.unreadNotificationIds);
  const unreadCount = useSessionStore((s) => s.unreadNotificationCount);
  const activityInbox = useSessionStore((s) => s.activityInbox);
  const activityUnreadCount = useSessionStore((s) => s.activityInboxUnreadCount);
  const enabled = useSessionStore((s) => s.hostSettings.notifications?.isEnabled ?? true);
  const clearUnread = useSessionStore((s) => s.clearUnreadNotifications);
  const markRead = useSessionStore((s) => s.markNotificationRead);
  const clearAll = useSessionStore((s) => s.clearNotifications);
  const setEnabled = useSessionStore((s) => s.setNotificationsEnabled);
  const loadActivityInbox = useSessionStore((s) => s.loadActivityInbox);
  const markAllActivityRead = useSessionStore((s) => s.markAllActivityInboxRead);
  const setActivityState = useSessionStore((s) => s.setActivityInboxState);
  const rerunAutomationFromCard = useSessionStore((s) => s.rerunAutomationFromCard);
  const selectAgent = useRosterStore((s) => s.selectAgent);
  const selectedAgentId = useRosterStore((s) => s.selectedAgentId);

  const [activeTab, setActiveTab] = useState<'notifications' | 'activity'>('notifications');
  const [busyItemId, setBusyItemId] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const expectedAccountId = useSessionStore.getState().activeAccount?.id ?? null;
    void loadActivityInbox().catch(() => undefined);
    const bridge = getDesktopBridge();
    if (bridge?.notify?.getPreferences) {
      void bridge.notify
        .getPreferences()
        .then((prefs) => {
          if (cancelled) return;
          const session = useSessionStore.getState();
          if ((session.activeAccount?.id ?? null) !== expectedAccountId) return;
          if (typeof prefs?.enabled === 'boolean') {
            const cur = session.hostSettings;
            session.setHostSettingsLocal({
              ...cur,
              notifications: { ...cur.notifications, isEnabled: prefs.enabled },
            });
          }
        })
        .catch(() => undefined);
    }
    return () => {
      cancelled = true;
    };
  }, [open, loadActivityInbox, activeAccountId]);

  const unread = new Set(unreadIds);
  const fail = (err: unknown, fallback: string) =>
    pushToast(err instanceof Error ? err.message : fallback, 'danger');

  const btnCls =
    'h-8 px-3 rounded-full bg-[var(--rok-bg-surface-2)] text-[12.5px] font-medium flex items-center gap-1.5 cursor-pointer transition-colors hover:bg-[var(--rok-border)] disabled:opacity-40 disabled:cursor-default';

  return (
    <Modal
      open={open}
      onClose={() => setOpen(false)}
      title={bi('通知记录', 'Notifications', lang)}
      testId="notifications-modal"
    >
      {/* Segmented Notifications | Activity tabs */}
      <div className="px-4 py-2.5 border-b border-[var(--rok-border)] flex items-center gap-1.5 bg-[var(--rok-bg-paper)]">
        <div
          role="tablist"
          aria-label={bi('通知与动态分组', 'Notifications and Activity tabs', lang)}
          className="inline-flex items-center p-0.5 rounded-full bg-[var(--rok-bg-surface-2)] w-full"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'notifications'}
            data-testid="notifications-tab-notifications"
            onClick={() => setActiveTab('notifications')}
            className={`flex-1 h-7 px-3 rounded-full text-[12.5px] font-semibold inline-flex items-center justify-center gap-1.5 transition cursor-pointer ${
              activeTab === 'notifications'
                ? 'bg-[var(--rok-bg-card)] text-[var(--rok-text-primary)] shadow-xs'
                : 'text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)]'
            }`}
          >
            <Bell className="w-3.5 h-3.5" />
            <span>{bi('通知', 'Notifications', lang)}</span>
            {unreadCount > 0 && (
              <span
                data-testid="notifications-tab-badge"
                className="px-1.5 py-0 rounded-full text-[10px] font-bold bg-[var(--rok-blue-accent)] text-white tabular-nums"
              >
                {unreadCount}
              </span>
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'activity'}
            data-testid="notifications-tab-activity"
            onClick={() => {
              setActiveTab('activity');
              void loadActivityInbox().catch(() => undefined);
            }}
            className={`flex-1 h-7 px-3 rounded-full text-[12.5px] font-semibold inline-flex items-center justify-center gap-1.5 transition cursor-pointer ${
              activeTab === 'activity'
                ? 'bg-[var(--rok-bg-card)] text-[var(--rok-text-primary)] shadow-xs'
                : 'text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)]'
            }`}
          >
            <Activity className="w-3.5 h-3.5" />
            <span>{bi('动态收件箱', 'Activity', lang)}</span>
            {activityUnreadCount > 0 && (
              <span
                data-testid="activity-tab-badge"
                className="px-1.5 py-0 rounded-full text-[10px] font-bold bg-[var(--rok-warning)] text-white tabular-nums"
              >
                {activityUnreadCount}
              </span>
            )}
          </button>
        </div>
      </div>

      {activeTab === 'notifications' ? (
        <>
          {/* Master toggle */}
          <div className="px-4 py-3 flex items-center justify-between gap-3 border-b border-[var(--rok-border)]">
            <div className="flex items-center gap-2.5 min-w-0">
              {enabled ? (
                <Bell className="w-4 h-4 text-[var(--rok-text-primary)]" />
              ) : (
                <BellOff className="w-4 h-4 text-[var(--rok-text-muted)]" />
              )}
              <div className="min-w-0">
                <div className="text-[14px] font-semibold">
                  {bi('接收通知', 'Notifications', lang)}
                </div>
                <div className="text-[12px] text-[var(--rok-text-muted)] truncate">
                  {enabled
                    ? bi('新消息将提醒你', 'You will be alerted to new replies', lang)
                    : bi('已静音，不会提示', 'Muted — no alerts', lang)}
                </div>
              </div>
            </div>
            <RokBotSwitch
              checked={enabled}
              testId="notifications-master-switch"
              ariaLabel={bi('接收通知', 'Notifications', lang)}
              onChange={(v) => void setEnabled(v).catch((e) => fail(e, 'Update failed'))}
            />
          </div>

          {/* Actions */}
          <div className="px-4 py-2.5 flex flex-wrap items-center gap-2 border-b border-[var(--rok-border)]">
            <button
              type="button"
              data-testid="notifications-mark-all-read"
              disabled={unreadCount === 0 && unreadIds.length === 0}
              onClick={() => {
                clearUnread();
                void api.markNotificationsReadAll().catch(() => undefined);
              }}
              className={btnCls}
            >
              <CheckCheck className="w-3.5 h-3.5" />
              {bi('全部已读', 'Mark all read', lang)}
            </button>
            <button
              type="button"
              data-testid="notifications-clear"
              disabled={notifications.length === 0}
              onClick={() => void clearAll().catch((e) => fail(e, 'Clear failed'))}
              className={btnCls}
            >
              <Trash2 className="w-3.5 h-3.5" />
              {bi('清空', 'Clear', lang)}
            </button>
            <button
              type="button"
              data-testid="notifications-send-test"
              onClick={() => {
                void (async () => {
                  const bridge = getDesktopBridge();
                  const soundId = useSessionStore.getState().soundId;
                  let delivered = false;
                  try {
                    await api.sendTestNotification(selectedAgentId ?? undefined);
                    delivered = true;
                  } catch {
                    try {
                      await api.testPush(selectedAgentId ?? undefined);
                      delivered = true;
                    } catch {
                      // Legacy host may return 404 for /notifications/test and /local/device/push/test
                    }
                  }
                  if (bridge?.notify?.show) {
                    try {
                      await bridge.notify.show({
                        title: bi('RokBot 测试通知', 'RokBot Test Notification', lang),
                        body: bi('通知与提示音工作正常，点击可回到应用', 'Notifications and sound are working properly', lang),
                        agentId: selectedAgentId ?? undefined,
                        messageId: `test-${Date.now()}`,
                        sound: soundId,
                        force: true,
                      });
                      delivered = true;
                    } catch {
                      // ignore desktop bridge error
                    }
                  } else {
                    try {
                      if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
                        const webNotif = new Notification(bi('RokBot 测试通知', 'RokBot Test Notification', lang), {
                          body: bi('通知与提示音工作正常', 'Notifications and sound are working properly', lang),
                        });
                        webNotif.onclick = () => {
                          if (typeof window !== 'undefined') window.focus();
                          if (selectedAgentId) {
                            useRosterStore.getState().selectAgent(selectedAgentId);
                          }
                          webNotif.close();
                        };
                      }
                      void playNotificationSound(soundId);
                      delivered = true;
                    } catch {
                      // ignore
                    }
                  }
                  if (delivered) {
                    pushToast(bi('测试通知已发送', 'Test notification sent', lang), 'success');
                  } else {
                    fail(new Error(bi('发送测试通知失败', 'Test failed', lang)), 'Test failed');
                  }
                })();
              }}
              className={`${btnCls} ml-auto`}
            >
              <Send className="w-3.5 h-3.5" />
              {bi('发送测试通知', 'Send test', lang)}
            </button>
          </div>

          <div className="rok-popover-spring divide-y divide-[var(--rok-border)] max-h-[55vh] overflow-y-auto">
            {notifications.length === 0 ? (
              <div className="py-12 flex flex-col items-center justify-center text-[var(--rok-text-muted)]">
                <Bell className="w-8 h-8 mb-2 opacity-50" />
                <span className="text-[14px]">{bi('暂无通知', 'No notifications yet', lang)}</span>
              </div>
            ) : (
              notifications.map((n) => {
                const target = notificationAgentId(n);
                const isUnread = unread.has(n.id);
                return (
                  <button
                    key={n.id}
                    type="button"
                    data-testid={`notification-item-${n.id}`}
                    onClick={() => {
                      markRead(n.id);
                      const pluginLink =
                        parsePluginDeepLink(n.deepLink) ||
                        (n.agentId?.toLowerCase() === 'agy-remote'
                          ? { pluginId: 'agy-remote', tabId: 'agy-remote', query: {} }
                          : null);
                      if (pluginLink) {
                        openPluginDeepLink(pluginLink);
                      } else if (target) {
                        selectAgent(target);
                      }
                      setOpen(false);
                    }}
                    className="w-full px-4 py-3 text-left hover:bg-[var(--rok-bg-surface-2)]/60 transition cursor-pointer flex gap-2.5"
                  >
                    <span
                      className={`mt-1.5 w-2 h-2 rounded-full shrink-0 ${
                        isUnread ? 'bg-[var(--rok-blue-accent)]' : 'bg-transparent'
                      }`}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center justify-between gap-2">
                        <span className={`text-[14.5px] ${isUnread ? 'font-semibold' : 'font-medium'}`}>
                          {n.title}
                        </span>
                        <span className="text-[12px] text-[var(--rok-text-muted)] shrink-0">
                          {formatListTime(Date.parse(n.createdAt), lang)}
                        </span>
                      </span>
                      <span className="block text-[13.5px] text-[var(--rok-text-secondary)] mt-0.5 line-clamp-2">
                        {stripMarkdownForPreview(n.body) || n.body}
                      </span>
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </>
      ) : (
        <div data-testid="activity-inbox-panel" className="rok-popover-spring">
          {/* Activity Actions */}
          <div className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 border-b border-[var(--rok-border)]">
            <span className="text-[12px] text-[var(--rok-text-muted)]">
              {bi(
                `${activityUnreadCount} 条未读动态`,
                `${activityUnreadCount} unread activity item${activityUnreadCount === 1 ? '' : 's'}`,
                lang,
              )}
            </span>
            <button
              type="button"
              data-testid="activity-mark-all-read"
              disabled={activityUnreadCount === 0}
              onClick={() =>
                void markAllActivityRead()
                  .then(() => pushToast(bi('动态已全部标为已读', 'All activity marked read', lang), 'success'))
                  .catch((e) => fail(e, 'Mark all read failed'))
              }
              className={btnCls}
            >
              <CheckCheck className="w-3.5 h-3.5" />
              {bi('全部已读', 'Mark all read', lang)}
            </button>
          </div>

          <div className="divide-y divide-[var(--rok-border)] max-h-[55vh] overflow-y-auto">
            {activityInbox.length === 0 ? (
              <div className="py-12 flex flex-col items-center justify-center text-[var(--rok-text-muted)]">
                <Activity className="w-8 h-8 mb-2 opacity-50" />
                <span className="text-[14px]">{bi('暂无动态记录', 'No activity items yet', lang)}</span>
              </div>
            ) : (
              activityInbox.map((item) => {
                const targetAgent = resolveActivityAgentId(item);
                const automationId = resolveActivityAutomationId(item);
                const isUnread = item.status === 'unread';
                const isResolved = item.status === 'resolved';
                const isPendingChip =
                  !isResolved &&
                  (item.kind === 'skills-review' ||
                    item.kind === 'approval-needed' ||
                    item.payload?.status === 'pending');
                const statusLabel = isResolved
                  ? bi('已解决', 'resolved', lang)
                  : isPendingChip
                    ? bi('待处理', 'pending', lang)
                    : isUnread
                      ? bi('未读', 'unread', lang)
                      : bi('已读', 'read', lang);
                const isBusy = busyItemId === item.id;
                return (
                  <div
                    key={item.id}
                    data-testid={`activity-item-${item.id}`}
                    className="px-4 py-3 flex gap-2.5 hover:bg-[var(--rok-bg-surface-2)]/40 transition"
                  >
                    <span
                      className={`mt-1.5 w-2 h-2 rounded-full shrink-0 ${
                        isUnread
                          ? 'bg-[var(--rok-blue-accent)]'
                          : isResolved
                            ? 'bg-[var(--rok-success)]'
                            : 'bg-transparent'
                      }`}
                    />
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className={`text-[14px] truncate ${isUnread ? 'font-semibold' : 'font-medium'}`}>
                            {item.title}
                          </span>
                          <span
                            data-testid={`activity-status-${item.id}`}
                            className={`px-1.5 py-0 rounded-full text-[10px] font-semibold shrink-0 ${
                              isResolved
                                ? 'bg-[var(--rok-success)]/12 text-[var(--rok-success)]'
                                : isPendingChip || isUnread
                                  ? 'bg-[var(--rok-warning)]/14 text-[var(--rok-warning)]'
                                  : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)]'
                            }`}
                          >
                            {statusLabel}
                          </span>
                        </div>
                        <span className="text-[11.5px] text-[var(--rok-text-muted)] shrink-0">
                          {formatListTime(item.createdAtMs, lang)}
                        </span>
                      </div>
                      {item.body && (
                        <p className="text-[13px] text-[var(--rok-text-secondary)] line-clamp-2">
                          {stripMarkdownForPreview(item.body) || item.body}
                        </p>
                      )}
                      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                        {!isResolved && (
                          <button
                            type="button"
                            data-testid={`activity-resolve-${item.id}`}
                            disabled={isBusy}
                            onClick={() => {
                              setBusyItemId(item.id);
                              void setActivityState(item.id, 'resolved')
                                .then(() => pushToast(bi('已标记为解决', 'Marked resolved', lang), 'success'))
                                .catch((e) => fail(e, 'Resolve failed'))
                                .finally(() => setBusyItemId(null));
                            }}
                            className="h-6 px-2.5 rounded-full bg-[var(--rok-success)]/12 hover:bg-[var(--rok-success)]/20 text-[var(--rok-success)] text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer disabled:opacity-45"
                          >
                            <CheckCircle2 className="w-3 h-3" />
                            <span>{bi('解决', 'Resolve', lang)}</span>
                          </button>
                        )}
                        {automationId && (
                          <button
                            type="button"
                            data-testid={`activity-rerun-${item.id}`}
                            disabled={isBusy}
                            onClick={() => {
                              setBusyItemId(item.id);
                              void rerunAutomationFromCard(automationId, item.id)
                                .then(() => pushToast(bi('已重新触发运行', 'Automation rerun queued', lang), 'success'))
                                .catch((e) => fail(e, 'Rerun failed'))
                                .finally(() => setBusyItemId(null));
                            }}
                            className="h-6 px-2.5 rounded-full bg-[var(--rok-blue-accent)]/12 hover:bg-[var(--rok-blue-accent)]/20 text-[var(--rok-blue-accent)] text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer disabled:opacity-45"
                          >
                            <RotateCw className="w-3 h-3" />
                            <span>{bi('重跑', 'Rerun', lang)}</span>
                          </button>
                        )}
                        {(() => {
                          const rawDl =
                            typeof item.payload?.deepLink === 'string'
                              ? item.payload.deepLink
                              : undefined;
                          const pluginLink =
                            parsePluginDeepLink(rawDl) ||
                            (item.agentId?.toLowerCase() === 'agy-remote'
                              ? { pluginId: 'agy-remote', tabId: 'agy-remote', query: {} }
                              : null);
                          if (pluginLink) {
                            return (
                              <button
                                type="button"
                                data-testid={`activity-open-plugin-${item.id}`}
                                onClick={() => {
                                  openPluginDeepLink(pluginLink);
                                  setOpen(false);
                                }}
                                className="h-6 px-2.5 rounded-full bg-[var(--rok-blue-accent)]/12 hover:bg-[var(--rok-blue-accent)]/20 text-[var(--rok-blue-accent)] text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer"
                              >
                                <span>{bi('打开工作台', 'Open', lang)}</span>
                                <ArrowUpRight className="w-3 h-3" />
                              </button>
                            );
                          }
                          if (!targetAgent) return null;
                          return (
                            <button
                              type="button"
                              data-testid={`activity-jump-${item.id}`}
                              onClick={() => {
                                selectAgent(targetAgent);
                                setOpen(false);
                              }}
                              className="h-6 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] text-[var(--rok-text-primary)] text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer"
                            >
                              <span>{bi('前往 Bot', 'Jump to Bot', lang)}</span>
                              <ArrowUpRight className="w-3 h-3" />
                            </button>
                          );
                        })()}
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}
    </Modal>
  );
};
