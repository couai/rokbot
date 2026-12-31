import { getDesktopBridge } from '@/transport/desktop-bridge';
import { useSessionStore } from '@/stores/session-store';

export interface OAuthCallbackPayload {
  ok: boolean;
  code?: string;
  state?: string;
  error?: string;
  connectorId?: string;
  accountId?: string;
  status?: string;
  rawUrl?: string;
}

export function parseOAuthCallbackUrl(rawUrl: string): OAuthCallbackPayload | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  const proto = parsed.protocol.toLowerCase();
  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname.replace(/\/+$/, '').toLowerCase();

  const isRokBotOAuth =
    (proto === 'rokbot:' || proto === 'rokbot-local:') &&
    ((host === 'oauth' && (pathname === '/callback' || pathname === '')) ||
      (host === '' && pathname === '/oauth/callback'));
  const isHttpOAuth =
    (proto === 'http:' || proto === 'https:') &&
    pathname.endsWith('/oauth/callback');

  if (!isRokBotOAuth && !isHttpOAuth) {
    return null;
  }

  const code = parsed.searchParams.get('code')?.trim() || undefined;
  const state = parsed.searchParams.get('state')?.trim() || undefined;
  const error = parsed.searchParams.get('error')?.trim() || undefined;
  const status = parsed.searchParams.get('status')?.trim() || undefined;
  const connectorId =
    parsed.searchParams.get('connectorId')?.trim() ||
    parsed.searchParams.get('connector')?.trim() ||
    undefined;
  const accountId = parsed.searchParams.get('accountId')?.trim() || undefined;

  const ok = !error && status !== 'error' && (Boolean(code) || Boolean(accountId) || status === 'success' || isRokBotOAuth);
  return {
    ok,
    ...(code ? { code } : {}),
    ...(state ? { state } : {}),
    ...(error ? { error } : {}),
    ...(connectorId ? { connectorId } : {}),
    ...(accountId ? { accountId } : {}),
    ...(status ? { status } : {}),
    rawUrl: trimmed,
  };
}

export function parseOAuthPostMessage(data: unknown): OAuthCallbackPayload | null {
  if (!data || typeof data !== 'object') return null;
  const rec = data as Record<string, unknown>;
  const isTagged =
    rec.type === 'rokbot:oauth:callback' ||
    rec.type === 'rokbot-oauth-callback' ||
    rec.source === 'rokbot-oauth';
  if (!isTagged) {
    if (typeof rec.url === 'string') {
      return parseOAuthCallbackUrl(rec.url);
    }
    return null;
  }
  const error = typeof rec.error === 'string' && rec.error.trim() ? rec.error.trim() : undefined;
  const code = typeof rec.code === 'string' && rec.code.trim() ? rec.code.trim() : undefined;
  const state = typeof rec.state === 'string' && rec.state.trim() ? rec.state.trim() : undefined;
  const status = typeof rec.status === 'string' && rec.status.trim() ? rec.status.trim() : undefined;
  const connectorId =
    typeof rec.connectorId === 'string' && rec.connectorId.trim()
      ? rec.connectorId.trim()
      : undefined;
  const accountId =
    typeof rec.accountId === 'string' && rec.accountId.trim()
      ? rec.accountId.trim()
      : undefined;
  const ok = rec.ok === false ? false : !error && status !== 'error';
  return {
    ok,
    ...(code ? { code } : {}),
    ...(state ? { state } : {}),
    ...(error ? { error } : {}),
    ...(connectorId ? { connectorId } : {}),
    ...(accountId ? { accountId } : {}),
    ...(status ? { status } : {}),
  };
}

export function dispatchRokBotOAuthCallbackUrl(rawUrl: string): OAuthCallbackPayload | null {
  const parsed = parseOAuthCallbackUrl(rawUrl);
  if (!parsed || typeof window === 'undefined') return parsed;
  window.dispatchEvent(new CustomEvent('rokbot:oauth-callback', { detail: parsed }));
  return parsed;
}

export interface OAuthPopupResult {
  status: 'completed' | 'blocked' | 'cancelled' | 'error';
  payload?: OAuthCallbackPayload;
  error?: string;
}

function validateOAuthAuthUrl(authUrl: string): string | null {
  if (typeof authUrl !== 'string') return null;
  const trimmed = authUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const proto = parsed.protocol.toLowerCase();
    if (proto !== 'http:' && proto !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function collectAllowedCallbackOrigins(parsedAuthUrl: URL): Set<string> {
  const origins = new Set<string>();
  if (
    typeof window !== 'undefined' &&
    window.location?.origin &&
    /^https?:\/\//i.test(window.location.origin)
  ) {
    origins.add(window.location.origin);
  }
  for (const key of ['redirect_uri', 'redirectUri', 'callback', 'callback_url']) {
    const raw = parsedAuthUrl.searchParams.get(key);
    if (!raw) continue;
    try {
      const u = new URL(raw);
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        origins.add(u.origin);
      }
    } catch {
      // ignore invalid redirect_uri
    }
  }
  try {
    const gatewayUrl = useSessionStore.getState().activeAccount?.gatewayUrl;
    if (gatewayUrl) {
      const u = new URL(gatewayUrl);
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        origins.add(u.origin);
      }
    }
  } catch {
    // ignore store/URL errors
  }
  return origins;
}

function isAllowedCallbackMessage(
  event: MessageEvent,
  popup: Window | null,
  allowedOrigins: Set<string>,
): boolean {
  if (!popup || event.source !== popup) return false;
  if (event.origin === 'null') return false;
  if (event.origin && allowedOrigins.size > 0 && !allowedOrigins.has(event.origin)) {
    return false;
  }
  return true;
}

export function launchOAuthPopupFlow(
  authUrl: string,
  expectedState?: string,
  timeoutMs = 120_000,
): Promise<OAuthPopupResult> {
  const safeAuthUrl = validateOAuthAuthUrl(authUrl);
  if (!safeAuthUrl) {
    return Promise.resolve({ status: 'error', error: 'Invalid OAuth authorization URL' });
  }
  if (typeof window === 'undefined' || typeof window.open !== 'function') {
    return Promise.resolve({ status: 'blocked', error: 'Popup window unavailable' });
  }

  const allowedOrigins = collectAllowedCallbackOrigins(new URL(safeAuthUrl));
  const normalizedExpectedState = expectedState?.trim() || '';

  const popup = window.open(
    safeAuthUrl,
    'rokbot-oauth',
    'width=560,height=720,menubar=no,toolbar=no,status=no,resizable=yes,scrollbars=yes',
  );
  if (!popup) {
    return Promise.resolve({ status: 'blocked', error: 'Popup blocked by browser' });
  }

  return new Promise<OAuthPopupResult>((resolve) => {
    let settled = false;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (res: OAuthPopupResult) => {
      if (settled) return;
      settled = true;
      window.removeEventListener('message', onMessage);
      window.removeEventListener('rokbot:oauth-callback', onCustomCallback as EventListener);
      if (pollTimer) clearInterval(pollTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      try {
        if (!popup.closed) popup.close();
      } catch {
        // ignore COOP close restrictions
      }
      resolve(res);
    };

    const handlePayload = (payload: OAuthCallbackPayload | null) => {
      if (!payload) return;
      if (normalizedExpectedState && (!payload.state || payload.state !== normalizedExpectedState)) {
        return;
      }
      if (!payload.ok) {
        finish({ status: 'error', payload, error: payload.error || 'OAuth authorization failed' });
      } else {
        finish({ status: 'completed', payload });
      }
    };

    const onMessage = (event: MessageEvent) => {
      if (!isAllowedCallbackMessage(event, popup, allowedOrigins)) return;
      handlePayload(parseOAuthPostMessage(event.data));
    };

    const onCustomCallback = (event: CustomEvent<OAuthCallbackPayload | string>) => {
      const detail = event.detail;
      if (typeof detail === 'string') {
        handlePayload(parseOAuthCallbackUrl(detail));
      } else if (detail && typeof detail === 'object') {
        const rec = detail as OAuthCallbackPayload;
        handlePayload({
          ...rec,
          ok: rec.ok !== false && !rec.error && rec.status !== 'error',
        });
      }
    };

    window.addEventListener('message', onMessage);
    window.addEventListener('rokbot:oauth-callback', onCustomCallback as EventListener);

    pollTimer = setInterval(() => {
      try {
        if (popup.closed) {
          finish({ status: 'cancelled' });
        }
      } catch {
        // ignore cross-origin window inspection errors
      }
    }, 350);

    timeoutTimer = setTimeout(() => {
      finish({ status: 'error', error: 'OAuth timed out' });
    }, timeoutMs);
  });
}

export interface ConnectorOAuthStatusPollResult {
  status: 'pending' | 'completed' | 'error';
  connectorId?: string;
  accountId?: string;
  error?: string;
}

export async function launchConnectorOAuthFlow(opts: {
  authUrl: string;
  expectedState?: string;
  pollStatus?: (state: string) => Promise<ConnectorOAuthStatusPollResult | null>;
  signal?: AbortSignal;
  timeoutMs?: number;
  pollIntervalMs?: number;
}): Promise<OAuthPopupResult> {
  const {
    authUrl,
    expectedState,
    pollStatus,
    signal,
    timeoutMs = 180_000,
    pollIntervalMs = 1500,
  } = opts;

  if (typeof window === 'undefined') {
    return { status: 'blocked', error: 'Window unavailable' };
  }

  const safeAuthUrl = validateOAuthAuthUrl(authUrl);
  if (!safeAuthUrl) {
    return { status: 'error', error: 'Invalid OAuth authorization URL' };
  }

  const allowedOrigins = collectAllowedCallbackOrigins(new URL(safeAuthUrl));
  const normalizedExpectedState = expectedState?.trim() || '';

  const bridge = getDesktopBridge();
  let popup: Window | null = null;
  let openedExternal = false;

  if (bridge?.app?.openExternal) {
    try {
      await bridge.app.openExternal(safeAuthUrl);
      openedExternal = true;
    } catch {
      openedExternal = false;
    }
  }

  if (!openedExternal) {
    if (typeof window.open !== 'function') {
      return { status: 'blocked', error: 'Popup window unavailable' };
    }
    popup = window.open(
      safeAuthUrl,
      'rokbot-oauth',
      'width=560,height=720,menubar=no,toolbar=no,status=no,resizable=yes,scrollbars=yes',
    );
    if (!popup) {
      return { status: 'blocked', error: 'Popup blocked by browser' };
    }
  }

  return new Promise<OAuthPopupResult>((resolve) => {
    let settled = false;
    let closePollTimer: ReturnType<typeof setInterval> | null = null;
    let statusPollTimer: ReturnType<typeof setInterval> | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (res: OAuthPopupResult) => {
      if (settled) return;
      settled = true;
      window.removeEventListener('message', onMessage);
      window.removeEventListener('rokbot:oauth-callback', onCustomCallback as EventListener);
      signal?.removeEventListener('abort', onAbort);
      if (closePollTimer) clearInterval(closePollTimer);
      if (statusPollTimer) clearInterval(statusPollTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      try {
        if (popup && !popup.closed) popup.close();
      } catch {
        // ignore COOP restrictions
      }
      resolve(res);
    };

    const handlePayload = (payload: OAuthCallbackPayload | null) => {
      if (!payload) return;
      if (normalizedExpectedState && (!payload.state || payload.state !== normalizedExpectedState)) {
        return;
      }
      if (!payload.ok) {
        finish({ status: 'error', payload, error: payload.error || 'OAuth authorization failed' });
      } else {
        finish({ status: 'completed', payload });
      }
    };

    const onMessage = (event: MessageEvent) => {
      if (!isAllowedCallbackMessage(event, popup, allowedOrigins)) return;
      handlePayload(parseOAuthPostMessage(event.data));
    };

    const onCustomCallback = (event: CustomEvent<OAuthCallbackPayload | string>) => {
      const detail = event.detail;
      if (typeof detail === 'string') {
        handlePayload(parseOAuthCallbackUrl(detail));
      } else if (detail && typeof detail === 'object') {
        const rec = detail as OAuthCallbackPayload;
        handlePayload({
          ...rec,
          ok: rec.ok !== false && !rec.error && rec.status !== 'error',
        });
      }
    };

    const onAbort = () => finish({ status: 'cancelled' });

    if (signal?.aborted) {
      finish({ status: 'cancelled' });
      return;
    }

    window.addEventListener('message', onMessage);
    window.addEventListener('rokbot:oauth-callback', onCustomCallback as EventListener);
    signal?.addEventListener('abort', onAbort);

    if (popup) {
      closePollTimer = setInterval(() => {
        try {
          if (popup && popup.closed && !pollStatus) {
            finish({ status: 'cancelled' });
          }
        } catch {
          // ignore cross-origin inspection errors
        }
      }, 400);
    }

    if (expectedState && pollStatus) {
      let polling = false;
      statusPollTimer = setInterval(() => {
        if (polling || settled) return;
        polling = true;
        void pollStatus(expectedState)
          .then((st) => {
            if (!st || settled) return;
            if (st.status === 'completed') {
              finish({
                status: 'completed',
                payload: {
                  ok: true,
                  state: expectedState,
                  ...(st.connectorId ? { connectorId: st.connectorId } : {}),
                  ...(st.accountId ? { accountId: st.accountId } : {}),
                  status: 'success',
                },
              });
            } else if (st.status === 'error') {
              finish({
                status: 'error',
                error: st.error || 'OAuth authorization failed',
              });
            }
          })
          .catch(() => {
            // transient poll error; keep waiting until timeout or cancel
          })
          .finally(() => {
            polling = false;
          });
      }, pollIntervalMs);
    }

    timeoutTimer = setTimeout(() => {
      finish({ status: 'error', error: 'OAuth timed out' });
    }, timeoutMs);
  });
}
