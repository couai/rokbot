import type { AgyTunnelHub, AgyTunnelSession } from '../agy-tunnel.js';
import { assertConnectRpcResponse, createHttpConnectRpc, RPC_TIMEOUT_MS, type AgyConnectRpcFn } from '../agy-remote-client/transport.js';

/** Keep each operation bound to the resolved user's session. Only the paired
 * desktop can authenticate to its loopback proxy; never replay writes over HTTP. */
export function createTargetRpc(
  target: { kind: 'http'; url: string } | { kind: 'tunnel'; session: AgyTunnelSession },
  tunnelHub?: AgyTunnelHub,
): AgyConnectRpcFn {
  if (target.kind === 'http') return createHttpConnectRpc(target.url);
  return async (servicePath, payload = {}, timeoutMs = RPC_TIMEOUT_MS) => {
    if (!tunnelHub) throw new Error('AGY tunnel runtime unavailable');
    const res = await tunnelHub.fetchJson(
      target.session, 'POST', servicePath, payload, timeoutMs, { 'connect-protocol-version': '1' },
    );
    return assertConnectRpcResponse(servicePath, res.status, res.data);
  };
}
