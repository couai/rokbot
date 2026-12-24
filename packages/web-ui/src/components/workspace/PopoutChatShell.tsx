import React, { useEffect, useState } from 'react';
import { Minimize2, X } from 'lucide-react';
import { bi } from '@/lib/i18n';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { startRealtimeSync, stopRealtimeSync } from '@/stores/sse-coordinator';
import { getDesktopBridge, isMacDesktopFrameless } from '@/transport/desktop-bridge';
import { ChatPane } from '@/components/chat/ChatPane';
import { HiddenCallButton, VoiceCallHostContext, VoiceCallOverlay } from '@/components/chat/VoiceCallOverlay';

export const PopoutChatShell: React.FC<{ agentId: string }> = ({ agentId }) => {
  const lang = useSessionStore((s) => s.lang);
  const hydrateFromCache = useRosterStore((s) => s.hydrateFromCache);
  const loadAgents = useRosterStore((s) => s.loadAgents);
  const selectAgent = useRosterStore((s) => s.selectAgent);
  const refreshHostContext = useSessionStore((s) => s.refreshHostContext);

  useEffect(() => {
    hydrateFromCache();
    selectAgent(agentId);
    void Promise.all([refreshHostContext(), loadAgents()]).then(() => {
      selectAgent(agentId);
    });
    const unsub = startRealtimeSync();
    return () => {
      unsub();
      stopRealtimeSync();
    };
  }, [agentId, hydrateFromCache, loadAgents, refreshHostContext, selectAgent]);

  const bridge = getDesktopBridge();
  const framelessMac = isMacDesktopFrameless();
  const [isFullscreen, setIsFullscreen] = useState<boolean>(() =>
    Boolean(bridge?.bootSnapshot?.windowState?.isFullscreen),
  );

  useEffect(() => {
    const b = getDesktopBridge();
    if (!b?.window) return;
    let active = true;
    void b.window.getState?.().then((st) => {
      if (active) setIsFullscreen(Boolean(st.isFullscreen));
    }).catch(() => {});
    const unsub = b.window.onWindowStateChanged?.((st) => {
      setIsFullscreen(Boolean(st.isFullscreen));
    });
    return () => {
      active = false;
      unsub?.();
    };
  }, []);

  return (
    <VoiceCallHostContext.Provider value={true}>
      <div
        data-testid="popout-chat-shell"
        className="h-full w-full flex flex-col bg-[var(--rok-surface-pane)] text-[var(--rok-text-primary)] overflow-hidden"
      >
        <div
          className={`h-11 px-3 border-b border-[var(--rok-border-subtle)] rok-tier-chrome flex items-center justify-between text-[12px] shrink-0 ${
            framelessMac && !isFullscreen ? 'rok-titlebar-drag rok-desktop-frameless-pad' : 'rok-titlebar-drag'
          }`}
        >
          <span className="font-semibold truncate">
            {bi('独立会话窗口', 'Popout Chat', lang)}
          </span>
          <div className="rok-titlebar-no-drag flex items-center gap-1.5">
            <HiddenCallButton />
            {bridge?.window && !framelessMac && (
              <>
                <button
                  type="button"
                  onClick={() => bridge.window.minimize()}
                  className="w-6 h-6 rounded-full hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-center cursor-pointer"
                >
                  <Minimize2 className="w-3 h-3" />
                </button>
                <button
                  type="button"
                  onClick={() => bridge.window.close()}
                  className="w-6 h-6 rounded-full hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-center cursor-pointer"
                >
                  <X className="w-3 h-3" />
                </button>
              </>
            )}
          </div>
        </div>
        <div className="flex-1 min-h-0 flex">
          <ChatPane />
        </div>
        <VoiceCallOverlay />
      </div>
    </VoiceCallHostContext.Provider>
  );
};
