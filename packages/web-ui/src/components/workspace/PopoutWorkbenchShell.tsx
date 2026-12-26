import React, { useEffect, useState } from 'react';
import { AppWindow, Code2, Globe, Pin, PinOff } from 'lucide-react';
import { bi } from '@/lib/i18n';
import { useSessionStore } from '@/stores/session-store';
import { startRealtimeSync, stopRealtimeSync } from '@/stores/sse-coordinator';
import { getDesktopBridge, isMacDesktopFrameless, isWindowsDesktopOverlay } from '@/transport/desktop-bridge';
import { PluginWorkbenchHub } from '@/components/plugins/PluginWorkbenchHub';

export interface PopoutWorkbenchShellProps {
  tabId: string;
  initialTitle?: string;
  initialMachineId?: string;
}

export const PopoutWorkbenchShell: React.FC<PopoutWorkbenchShellProps> = ({
  tabId,
  initialTitle,
  initialMachineId,
}) => {
  const lang = useSessionStore((s) => s.lang);
  const refreshHostContext = useSessionStore((s) => s.refreshHostContext);
  const [activeTabId, setActiveTabId] = useState(tabId || 'coding-workbench');
  const [pinned, setPinned] = useState(true);

  useEffect(() => {
    void refreshHostContext();
    const unsub = startRealtimeSync();
    return () => {
      unsub();
      stopRealtimeSync();
    };
  }, [refreshHostContext]);

  useEffect(() => {
    const b = getDesktopBridge();
    if (!b?.window?.getAlwaysOnTop) return;
    void b.window
      .getAlwaysOnTop()
      .then((v) => setPinned(Boolean(v)))
      .catch(() => undefined);
  }, []);

  const togglePin = () => {
    const b = getDesktopBridge();
    const next = !pinned;
    setPinned(next);
    if (b?.window?.setAlwaysOnTop) {
      void b.window
        .setAlwaysOnTop(next)
        .then((actual) => setPinned(Boolean(actual)))
        .catch(() => setPinned(!next));
    }
  };

  const framelessMac = isMacDesktopFrameless();
  const winOverlay = isWindowsDesktopOverlay();
  const resolvedLabel =
    activeTabId === 'coding-workbench'
      ? bi('编码工作台', 'Coding Workbench', lang)
      : activeTabId === 'agy-remote'
        ? bi('Antigravity 远程', 'Antigravity Remote', lang)
        : initialTitle || activeTabId;

  return (
    <div
      data-testid="workbench-popout-shell"
      className="h-screen w-screen flex flex-col bg-[var(--rok-bg-paper)] text-[var(--rok-text-primary)] overflow-hidden"
    >
      <header
        className={`rok-titlebar-drag h-11 border-b border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)] flex items-center justify-between gap-2 shrink-0 ${
          framelessMac ? 'pl-[78px]' : 'pl-3'
        } ${winOverlay ? 'pr-[148px]' : 'pr-3'}`}
      >
        <div className="rok-titlebar-no-drag flex items-center gap-2 min-w-0">
          <span className="text-[13px] font-semibold truncate">{resolvedLabel}</span>
          <div className="hidden sm:flex items-center gap-1 ml-1">
            <button
              type="button"
              data-testid="workbench-popout-switch-coding"
              onClick={() => setActiveTabId('coding-workbench')}
              className={`h-6 px-2.5 rounded-full text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer transition ${
                activeTabId === 'coding-workbench'
                  ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)]'
                  : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)]'
              }`}
            >
              <Code2 className="w-3 h-3" />
              <span>{bi('编码工作台', 'Coding', lang)}</span>
            </button>
            <button
              type="button"
              data-testid="workbench-popout-switch-agy"
              onClick={() => setActiveTabId('agy-remote')}
              className={`h-6 px-2.5 rounded-full text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer transition ${
                activeTabId === 'agy-remote'
                  ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)]'
                  : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)]'
              }`}
            >
              <Globe className="w-3 h-3" />
              <span>{bi('Antigravity', 'Antigravity', lang)}</span>
            </button>
          </div>
        </div>

        <div className="rok-titlebar-no-drag flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            data-testid="workbench-popout-pin-btn"
            aria-pressed={pinned}
            onClick={togglePin}
            title={pinned ? bi('取消置顶', 'Unpin window', lang) : bi('置顶悬浮', 'Pin on top', lang)}
            className={`h-7 px-2.5 rounded-full border text-[11.5px] font-medium inline-flex items-center gap-1 cursor-pointer transition ${
              pinned
                ? 'border-[var(--rok-blue-accent)]/40 bg-[var(--rok-blue-accent)]/12 text-[var(--rok-blue-accent)]'
                : 'border-[var(--rok-border)] bg-[var(--rok-bg-paper)] text-[var(--rok-text-secondary)] hover:bg-[var(--rok-bg-surface-2)]'
            }`}
          >
            {pinned ? <Pin className="w-3 h-3" /> : <PinOff className="w-3 h-3" />}
            <span>{pinned ? bi('已置顶', 'Pinned', lang) : bi('置顶', 'Pin', lang)}</span>
          </button>
          <button
            type="button"
            data-testid="workbench-popout-main-btn"
            onClick={() => void getDesktopBridge()?.window?.show?.()}
            title={bi('回到主窗口', 'Open main window', lang)}
            className="h-7 px-2.5 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-paper)] hover:bg-[var(--rok-bg-surface-2)] text-[11.5px] font-medium inline-flex items-center gap-1 text-[var(--rok-text-secondary)] cursor-pointer transition"
          >
            <AppWindow className="w-3 h-3" />
            <span className="hidden sm:inline">{bi('主窗口', 'Main', lang)}</span>
          </button>
        </div>
      </header>

      <div className="flex-1 min-h-0 flex">
        <PluginWorkbenchHub standaloneTabId={activeTabId} initialMachineId={initialMachineId} />
      </div>
    </div>
  );
};
