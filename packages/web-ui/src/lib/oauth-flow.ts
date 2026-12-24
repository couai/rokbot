export interface OAuthCallbackPayload {
  ok: boolean;
  code?: string;
  state?: string;
  error?: string;
  connectorId?: string;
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

  const ok = !error && status !== 'error' && (Boolean(code) || status === 'success' || isRokBotOAuth);
  return {
    ok,
    ...(code ? { code } : {}),
    ...(state ? { state } : {}),
    ...(error ? { error } : {}),
    ...(connectorId ? { connectorId } : {}),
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
  const ok = rec.ok === false ? false : !error && status !== 'error';
  return {
    ok,
    ...(code ? { code } : {}),
    ...(state ? { state } : {}),
    ...(error ? { error } : {}),
    ...(connectorId ? { connectorId } : {}),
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

export function launchOAuthPopupFlow(
  authUrl: string,
  expectedState?: string,
  timeoutMs = 120_000,
): Promise<OAuthPopupResult> {
  if (typeof window === 'undefined' || typeof window.open !== 'function') {
    return Promise.resolve({ status: 'blocked', error: 'Popup window unavailable' });
  }

  const popup = window.open(
    authUrl,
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
      if (expectedState && payload.state && payload.state !== expectedState) return;
      if (!payload.ok) {
        finish({ status: 'error', payload, error: payload.error || 'OAuth authorization failed' });
      } else {
        finish({ status: 'completed', payload });
      }
    };

    const onMessage = (event: MessageEvent) => {
      handlePayload(parseOAuthPostMessage(event.data));
    };

    const onCustomCallback = (event: CustomEvent<OAuthCallbackPayload | string>) => {
      const detail = event.detail;
      if (typeof detail === 'string') {
        handlePayload(parseOAuthCallbackUrl(detail));
      } else {
        handlePayload(detail ?? null);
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
