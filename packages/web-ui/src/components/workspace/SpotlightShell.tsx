import React, { useEffect, useState } from 'react';
import { RokBotSelect } from '@/components/common/RokBotSelect';
import { ArrowUp, Loader2, Sparkles, X } from 'lucide-react';
import { bi } from '@/lib/i18n';
import { generateNonce } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';
import { getDesktopBridge } from '@/transport/desktop-bridge';

export const SpotlightShell: React.FC = () => {
  const lang = useSessionStore((s) => s.lang);
  const hostSettings = useSessionStore((s) => s.hostSettings);
  const refreshHostContext = useSessionStore((s) => s.refreshHostContext);
  const loadModelSummary = useSessionStore((s) => s.loadModelSummary);
  const agents = useRosterStore((s) => s.agents);
  const loadAgents = useRosterStore((s) => s.loadAgents);
  const pushToast = useUiStore((s) => s.pushToast);

  const [prompt, setPrompt] = useState('');
  const [targetAgentId, setTargetAgentId] = useState('');
  const [sending, setSending] = useState(false);

  useEffect(() => {
    void Promise.all([refreshHostContext(), loadAgents(), loadModelSummary()]);
  }, [refreshHostContext, loadAgents, loadModelSummary]);

  const selectedAgent = agents.find((a) => a.id === targetAgentId) ?? null;

  useEffect(() => {
    if (targetAgentId) return;
    const main = hostSettings.mainAgentId || agents.find((a) => !a.isGroup)?.id || '';
    if (main) setTargetAgentId(main);
  }, [agents, hostSettings.mainAgentId, targetAgentId]);

  const dismissSpotlight = () => {
    const bridge = getDesktopBridge();
    if (bridge?.window?.hideSpotlight) {
      void bridge.window.hideSpotlight();
    } else if (bridge?.hideSpotlight) {
      void bridge.hideSpotlight();
    } else if (typeof window !== 'undefined' && window.opener && typeof window.close === 'function') {
      window.close();
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!prompt.trim() || !targetAgentId || sending) return;
    setSending(true);
    try {
      await api.sendPrompt({
        agentId: targetAgentId,
        prompt: prompt.trim(),
        clientNonce: generateNonce(),
      });
      setPrompt('');
      pushToast(bi('已发送到 Bot', 'Sent to Bot', lang), 'success');
      const bridge = getDesktopBridge();
      if (bridge?.window?.openPopout) {
        await bridge.window.openPopout(targetAgentId);
      }
      dismissSpotlight();
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Send failed', 'danger');
    } finally {
      setSending(false);
    }
  };

  return (
    <div
      data-testid="spotlight-shell"
      className="h-full w-full flex items-center justify-center p-4 bg-transparent"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          dismissSpotlight();
        }
      }}
    >
      <form
        onSubmit={handleSubmit}
        className="w-full max-w-xl rounded-[22px] bg-[#FFFFFF] dark:bg-[#1E1E22] text-[var(--rok-text-primary)] shadow-[var(--rok-shadow-floating)] p-3.5 space-y-2.5 border border-[var(--rok-hairline-strong)]"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <Sparkles className="w-4 h-4 text-[var(--rok-blue-accent)] shrink-0" />
            <RokBotSelect
              size="pill"
              testId="spotlight-agent-select"
              value={targetAgentId}
              options={agents
                .filter((a) => !a.isHiddenFromSidebar)
                .map((a) => ({ value: a.id, label: a.name }))}
              onChange={(val) => setTargetAgentId(val)}
              className="max-w-[160px]"
            />
          </div>
          <button
            type="button"
            data-testid="spotlight-close-btn"
            onClick={dismissSpotlight}
            className="w-7 h-7 rounded-full hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-center cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="flex items-center gap-2">
          <input
            type="text"
            autoFocus
            data-testid="spotlight-prompt-input"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder={bi('快速向 Bot 提问或下达指令… (Esc 关闭)', 'Quick prompt to your Bot… (Esc to dismiss)', lang)}
            className="flex-1 min-w-0 h-10 px-3 rounded-[14px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] text-[14px] outline-none"
          />
          <button
            type="submit"
            data-testid="spotlight-send-btn"
            disabled={!prompt.trim() || !targetAgentId || sending}
            className="w-10 h-10 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] flex items-center justify-center disabled:opacity-40 cursor-pointer shrink-0"
          >
            {sending ? <Loader2 className="w-4 h-4 animate-spin" /> : <ArrowUp className="w-4 h-4" />}
          </button>
        </div>
      </form>
    </div>
  );
};
