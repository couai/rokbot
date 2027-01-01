import { useEffect, type RefObject } from 'react';
import { api } from '@/transport';

const DEFAULT_LOCAL_HOST_ORIGIN = 'http://127.0.0.1:18990';

function isTrustedPluginUiPathname(pathname: string): boolean {
  return pathname.startsWith('/plugins/') || pathname.startsWith('/plugin-ui/');
}

export function isTrustedPluginBridgeUrl(
  rawUrl: string | null | undefined,
  hostGatewayUrl?: string | null,
): boolean {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\u0000-\u001F\u007F\\]/.test(trimmed)) return false;

  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//')) return false;
    try {
      const parsed = new URL(trimmed, 'https://rokbot.local');
      const hasTraversal = parsed.pathname.split('/').some((seg) => seg === '..');
      return !hasTraversal && isTrustedPluginUiPathname(parsed.pathname);
    } catch {
      return false;
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  const proto = parsed.protocol.toLowerCase();
  if (proto !== 'http:' && proto !== 'https:') return false;
  const hasTraversal = parsed.pathname.split('/').some((seg) => seg === '..');
  if (hasTraversal || !isTrustedPluginUiPathname(parsed.pathname)) return false;

  const trustedOrigins = new Set<string>();
  if (typeof window !== 'undefined' && window.location?.href) {
    try {
      const pageOrigin = new URL(window.location.href).origin;
      if (pageOrigin && pageOrigin !== 'null') trustedOrigins.add(pageOrigin);
    } catch {
      // ignore invalid window.location
    }
  }
  if (typeof hostGatewayUrl === 'string' && hostGatewayUrl.trim()) {
    try {
      const gw = new URL(hostGatewayUrl.trim());
      const gwProto = gw.protocol.toLowerCase();
      if (gwProto === 'http:' || gwProto === 'https:') {
        trustedOrigins.add(gw.origin);
      }
    } catch {
      // ignore invalid gatewayUrl
    }
  } else {
    trustedOrigins.add(DEFAULT_LOCAL_HOST_ORIGIN);
  }

  return trustedOrigins.has(parsed.origin);
}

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
  iframeUrl?: string | null;
  hostGatewayUrl?: string | null;
}): void {
  const {
    iframeRef,
    pluginId,
    agentId,
    theme = 'light',
    lang = 'zh',
    enabled = true,
    iframeUrl,
    hostGatewayUrl,
  } = opts;
  const urlTrusted = iframeUrl === undefined ? true : isTrustedPluginBridgeUrl(iframeUrl, hostGatewayUrl);

  useEffect(() => {
    if (!enabled || !urlTrusted || !pluginId) return;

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
  }, [agentId, enabled, iframeRef, lang, pluginId, theme, urlTrusted]);
}
