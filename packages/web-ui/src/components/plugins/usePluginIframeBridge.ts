import { useEffect, type RefObject } from 'react';
import { api } from '@/transport';

export interface PluginBridgeRequestMessage {
  type: 'rokbot:plugin:request';
  id: string;
  method: 'context.get' | 'state.get' | 'state.list' | 'state.set' | 'state.delete' | 'action.execute';
  params?: Record<string, unknown>;
}

export function usePluginIframeBridge(opts: {
  iframeRef: RefObject<HTMLIFrameElement | null>;
  pluginId: string;
  agentId?: string | null;
  theme?: 'light' | 'dark';
  lang?: string;
  enabled?: boolean;
}): void {
  const { iframeRef, pluginId, agentId, theme = 'light', lang = 'zh', enabled = true } = opts;

  useEffect(() => {
    if (!enabled || !pluginId) return;

    const handleMessage = (event: MessageEvent) => {
      const iframeWin = iframeRef.current?.contentWindow;
      if (!iframeWin || event.source !== iframeWin) return;
      const data = event.data as Partial<PluginBridgeRequestMessage> | null | undefined;
      if (!data || typeof data !== 'object' || data.type !== 'rokbot:plugin:request') return;
      if (typeof data.id !== 'string' || !data.id || typeof data.method !== 'string') return;

      // Opaque-origin sandboxed iframes (without allow-same-origin) report origin === 'null'.
      // Target '*' ONLY after strict event.source === iframeWin verification.
      const replyOrigin = event.origin && event.origin !== 'null' ? event.origin : '*';
      const reply = (payload: { ok: true; result: unknown } | { ok: false; error: string }) => {
        try {
          iframeWin.postMessage({ type: 'rokbot:plugin:response', id: data.id, ...payload }, replyOrigin);
        } catch {
          // iframe may have unmounted mid-flight
        }
      };

      // Always bind strictly to the parent-owned pluginId; ignore any pluginId sent by the iframe.
      const params = data.params && typeof data.params === 'object' ? data.params : {};
      const requestedScope = params.scope === 'agent' ? 'agent' : 'user';
      const resolvedAgentId =
        typeof params.agentId === 'string' && params.agentId.trim()
          ? params.agentId.trim()
          : (agentId?.trim() || undefined);

      void (async () => {
        switch (data.method) {
          case 'context.get':
            reply({
              ok: true,
              result: { pluginId, agentId: agentId ?? null, theme, lang },
            });
            return;
          case 'state.get': {
            const key = typeof params.key === 'string' ? params.key : '';
            const res = await api.getPluginState(pluginId, key, {
              scope: requestedScope,
              ...(requestedScope === 'agent' && resolvedAgentId ? { agentId: resolvedAgentId } : {}),
            });
            reply({ ok: true, result: res });
            return;
          }
          case 'state.list': {
            const res = await api.listPluginState(pluginId, {
              scope: requestedScope,
              ...(requestedScope === 'agent' && resolvedAgentId ? { agentId: resolvedAgentId } : {}),
              ...(typeof params.prefix === 'string' ? { prefix: params.prefix } : {}),
              ...(typeof params.limit === 'number' ? { limit: params.limit } : {}),
            });
            reply({ ok: true, result: res });
            return;
          }
          case 'state.set': {
            const key = typeof params.key === 'string' ? params.key : '';
            const res = await api.setPluginState(pluginId, key, params.value, {
              scope: requestedScope,
              ...(requestedScope === 'agent' && resolvedAgentId ? { agentId: resolvedAgentId } : {}),
            });
            reply({ ok: true, result: res });
            return;
          }
          case 'state.delete': {
            const key = typeof params.key === 'string' ? params.key : '';
            const res = await api.deletePluginState(pluginId, key, {
              scope: requestedScope,
              ...(requestedScope === 'agent' && resolvedAgentId ? { agentId: resolvedAgentId } : {}),
            });
            reply({ ok: true, result: res });
            return;
          }
          case 'action.execute': {
            const res = await api.executePluginAction(pluginId, {
              actionId: typeof params.actionId === 'string' ? params.actionId : undefined,
              slotId: typeof params.slotId === 'string' ? params.slotId : undefined,
              agentId: resolvedAgentId,
              payload:
                params.payload && typeof params.payload === 'object' && !Array.isArray(params.payload)
                  ? (params.payload as Record<string, unknown>)
                  : undefined,
            });
            reply({ ok: true, result: res });
            return;
          }
          default:
            reply({ ok: false, error: `Unsupported plugin bridge method: ${String(data.method)}` });
        }
      })().catch((err) => {
        reply({ ok: false, error: err instanceof Error ? err.message : String(err) });
      });
    };

    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [agentId, enabled, iframeRef, lang, pluginId, theme]);
}
