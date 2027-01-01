import React, { useEffect, useState } from 'react';
import { CheckCircle2, Loader2, ShieldCheck } from 'lucide-react';
import type { ConnectorCatalogItem } from '@rokbot/protocol';
import { ConnectorAuthModal, type ConnectorAuthModalTarget } from '@/components/workspace/ConnectorAuthModal';
import { ConnectorIconTile } from '@/components/workspace/ConnectorIconTile';
import { bi } from '@/lib/i18n';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

export interface ConnectorAuthCardData {
  connectorId?: string;
  name?: string;
  description?: string;
  connectionMode?: string;
  composioToolkit?: string;
  status?: string;
  reason?: string;
}

export const ConnectorAuthCard: React.FC<{
  title?: string;
  subtitle?: string;
  data: ConnectorAuthCardData;
}> = ({ title, subtitle, data }) => {
  const lang = useSessionStore((s) => s.lang);
  const openConnectors = useUiStore((s) => s.openConnectors);
  const pushToast = useUiStore((s) => s.pushToast);

  const connectorId = (data.connectorId || '').trim();
  const displayName = data.name || title || connectorId || 'App';
  const reason = data.reason || subtitle || data.description || '';

  const [connected, setConnected] = useState(data.status === 'connected');
  const [busy, setBusy] = useState(false);
  const [authTarget, setAuthTarget] = useState<ConnectorAuthModalTarget | null>(null);
  const [catalogItem, setCatalogItem] = useState<ConnectorCatalogItem | null>(null);

  useEffect(() => {
    setConnected(data.status === 'connected');
    setCatalogItem(null);
    setAuthTarget(null);
    if (!connectorId) return;
    let cancelled = false;
    const checkStatus = () => {
      void api
        .listConnectorAccounts(connectorId)
        .then((accts) => {
          if (!cancelled && accts.some((a) => a.status === 'active')) {
            setConnected(true);
          }
        })
        .catch(() => {
          // connector not installed yet
        });
    };
    checkStatus();
    const onUpdated = (evt: Event) => {
      const detail = (evt as CustomEvent<{ connectorId?: string }>).detail;
      if (!detail?.connectorId || detail.connectorId === connectorId) {
        checkStatus();
      }
    };
    window.addEventListener('rokbot:connectors-updated', onUpdated);
    return () => {
      cancelled = true;
      window.removeEventListener('rokbot:connectors-updated', onUpdated);
    };
  }, [connectorId, data.status]);

  const handleAuthorize = async () => {
    if (!connectorId) return;
    setBusy(true);
    try {
      let item: ConnectorCatalogItem | null = catalogItem;
      if (!item) {
        const list = await api.getConnectorsCatalog().catch(() => []);
        item = list.find((c) => c.id === connectorId) ?? null;
        if (item) setCatalogItem(item);
      }
      const beginRes = await api.beginConnectorOAuth(connectorId, {
        label: `${displayName} Account`,
        returnTo: 'client',
      });
      const authUrl = beginRes?.authorizeUrl || beginRes?.authUrl || beginRes?.url;
      if (!authUrl && beginRes?.account) {
        setConnected(true);
        window.dispatchEvent(new CustomEvent('rokbot:connectors-updated', { detail: { connectorId } }));
        pushToast(bi(`已授权连接 ${displayName}`, `Connected ${displayName}`, lang), 'success');
        return;
      }
      setAuthTarget({
        id: connectorId,
        name: displayName,
        catalogItem: item,
        setupInfo: beginRes,
        initialAuthUrl: authUrl,
        initialState: beginRes?.state,
      });
    } catch {
      setAuthTarget({
        id: connectorId,
        name: displayName,
        catalogItem,
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div
        data-testid={`connector-auth-card-${connectorId || 'app'}`}
        className="rok-tier-elevated rounded-[18px] p-3.5 w-full max-w-[380px] text-[var(--rok-text-primary)] space-y-2.5"
      >
        <div className="flex items-center gap-3">
          <ConnectorIconTile id={connectorId || displayName} name={displayName} size="md" />
          <div className="min-w-0 flex-1">
            <div className="text-[14px] font-semibold truncate">{displayName}</div>
            {reason && (
              <div className="text-[12px] text-[var(--rok-text-secondary)] line-clamp-2 mt-0.5">
                {reason}
              </div>
            )}
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 pt-0.5">
          {connected ? (
            <span
              data-testid={`connector-auth-card-connected-${connectorId || 'app'}`}
              className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--rok-success)]"
            >
              <CheckCircle2 className="w-4 h-4" />
              <span>{bi('已授权连接', 'Connected', lang)}</span>
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 text-[11px] text-[var(--rok-text-muted)]">
              <ShieldCheck className="w-3.5 h-3.5" />
              <span>
                {data.connectionMode === 'remote-mcp-oauth'
                  ? 'Remote MCP OAuth'
                  : data.composioToolkit
                    ? 'OAuth / Composio'
                    : bi('需要授权', 'Auth required', lang)}
              </span>
            </span>
          )}

          {!connected && (
            <button
              type="button"
              disabled={busy || !connectorId}
              data-testid={`connector-auth-card-btn-${connectorId || 'app'}`}
              onClick={() => void handleAuthorize()}
              className="h-8 px-3.5 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              <span>{bi('立即授权', 'Authorize', lang)}</span>
            </button>
          )}
        </div>
      </div>

      <ConnectorAuthModal
        open={Boolean(authTarget)}
        target={authTarget}
        onClose={() => setAuthTarget(null)}
        onConnected={() => setConnected(true)}
        onOpenGateways={() => openConnectors('gateways')}
      />
    </>
  );
};
