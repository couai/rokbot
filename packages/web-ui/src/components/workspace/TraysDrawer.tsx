import React, { useEffect, useState } from 'react';
import { AlertTriangle, CheckCheck, RefreshCw, Trash2, X } from 'lucide-react';
import { bi, formatListTime } from '@/lib/i18n';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';
import { Modal } from '@/components/common/Modal';

export const TraysDrawer: React.FC = () => {
  const open = useUiStore((s) => s.traysOpen);
  const setOpen = useUiStore((s) => s.setTraysOpen);
  const pushToast = useUiStore((s) => s.pushToast);
  const lang = useSessionStore((s) => s.lang);
  const trays = useSessionStore((s) => s.trays);
  const dismissTray = useSessionStore((s) => s.dismissTray);

  const [loading, setLoading] = useState(false);

  const refresh = async () => {
    setLoading(true);
    try {
      const res = await api.listTrays();
      if (Array.isArray(res?.trays)) {
        useSessionStore.setState({ trays: res.trays });
      }
    } catch {
      // keep store trays
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    void refresh();
  }, [open]);

  const handleClearAll = async () => {
    try {
      await api.clearTrays();
      useSessionStore.setState({ trays: [] });
      pushToast(bi('已清空异常托盘', 'Cleared all trays', lang), 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Clear failed', 'danger');
    }
  };

  return (
    <Modal
      open={open}
      onClose={() => setOpen(false)}
      title={bi('异常与托盘通知中心', 'Failures & Trays Center', lang)}
      maxWidthClass="max-w-lg"
    >
      <div data-testid="trays-drawer" className="p-4 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[12.5px] text-[var(--rok-text-secondary)]">
            {bi(`共 ${trays.length} 条系统提示`, `${trays.length} active tray items`, lang)}
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              data-testid="trays-refresh-btn"
              onClick={() => void refresh()}
              className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[12px] flex items-center gap-1 cursor-pointer"
            >
              <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
              <span>{bi('刷新', 'Refresh', lang)}</span>
            </button>
            {trays.length > 0 && (
              <button
                type="button"
                data-testid="trays-clear-all-btn"
                onClick={() => void handleClearAll()}
                className="h-7 px-2.5 rounded-full bg-[var(--rok-danger)]/12 text-[var(--rok-danger)] text-[12px] font-medium flex items-center gap-1 cursor-pointer"
              >
                <Trash2 className="w-3 h-3" />
                <span>{bi('全部清除', 'Clear All', lang)}</span>
              </button>
            )}
          </div>
        </div>

        {trays.length === 0 ? (
          <div className="py-10 text-center space-y-2 text-[var(--rok-text-muted)]">
            <CheckCheck className="w-8 h-8 mx-auto text-[var(--rok-success)] opacity-80" />
            <div className="text-[13px]">{bi('当前没有异常或未处理托盘消息', 'All clear — no active trays', lang)}</div>
          </div>
        ) : (
          <div className="space-y-2 max-h-[55vh] overflow-y-auto">
            {trays.map((t) => {
              const trayRec = t as { id: string; title?: string; message?: string; level?: string; createdAtMs?: number };
              return (
                <div
                  key={trayRec.id}
                  data-testid={`tray-item-${trayRec.id}`}
                  className="p-3 rounded-[14px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-surface-2)]/60 flex items-start justify-between gap-3"
                >
                  <div className="flex items-start gap-2.5 min-w-0">
                    <AlertTriangle
                      className={`w-4 h-4 mt-0.5 shrink-0 ${
                        trayRec.level === 'error'
                          ? 'text-[var(--rok-danger)]'
                          : 'text-[var(--rok-warning)]'
                      }`}
                    />
                    <div className="min-w-0">
                      <div className="text-[13px] font-semibold truncate">
                        {trayRec.title || bi('系统告警', 'System Alert', lang)}
                      </div>
                      {trayRec.message && (
                        <div className="text-[12.5px] text-[var(--rok-text-secondary)] mt-0.5 break-words">
                          {trayRec.message}
                        </div>
                      )}
                      {trayRec.createdAtMs && (
                        <div className="text-[11px] text-[var(--rok-text-muted)] mt-1">
                          {formatListTime(trayRec.createdAtMs, lang)}
                        </div>
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    data-testid={`tray-dismiss-${trayRec.id}`}
                    onClick={() => void dismissTray(trayRec.id)}
                    aria-label={bi('忽略', 'Dismiss', lang)}
                    className="w-7 h-7 rounded-full hover:bg-[var(--rok-bg-card)] flex items-center justify-center text-[var(--rok-text-muted)] cursor-pointer shrink-0"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </Modal>
  );
};
