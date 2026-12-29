import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelOAuthManager, OAuthTransientError } from '../src/kernel/oauth-providers.js';
import type { FetchLike } from '../src/kernel/providers/types.js';
import { HostDatabase } from '../src/storage/db.js';

describe('model OAuth session lifecycle', () => {
  let db: HostDatabase;
  let manager: ModelOAuthManager;
  const exchange = vi.fn<FetchLike>();
  const onAccountConnected = vi.fn();
  const input = {
    oauthProviderId: 'openai-codex', adminUserId: 'admin', origin: 'http://localhost',
    clientSecret: 'test-secret', autoCreateProfiles: false,
  };

  beforeEach(() => {
    exchange.mockReset();
    onAccountConnected.mockReset();
    db = new HostDatabase(fs.mkdtempSync(path.join(os.tmpdir(), 'model-oauth-')));
    manager = new ModelOAuthManager(db, exchange, { enableLoopbackListeners: false, onAccountConnected });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    manager.close();
    db.close();
    fs.rmSync(db.dataDir, { recursive: true, force: true });
  });

  it('expires pending PKCE sessions, scrubs their secrets and prunes state after the grace period', async () => {
    const session = await manager.startSession(input);
    const sessionId = String(session.sessionId);
    const state = String(session.state);
    const secrets = db.db.prepare('SELECT code_verifier, client_secret_enc FROM model_oauth_sessions WHERE session_id = ?');
    expect(secrets.get(sessionId)).toEqual({ code_verifier: expect.any(String), client_secret_enc: expect.any(String) });

    const expires = Number(session.expiresAtMs);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(expires - 1);
    await expect(manager.getSessionStatus(sessionId)).resolves.toMatchObject({ status: 'pending', state });
    clock.mockReturnValue(expires);
    await expect(manager.getSessionStatus(sessionId)).resolves.toMatchObject({ status: 'expired' });
    await expect(manager.completeCallbackOrManual({ state, code: 'late' })).rejects.toMatchObject({ status: 409 });
    expect(exchange).not.toHaveBeenCalled();

    await manager.startSession(input);
    expect(secrets.get(sessionId)).toEqual({ code_verifier: null, client_secret_enc: null });
    expect(manager.isModelOAuthState(state)).toBe(true);
    clock.mockReturnValue(expires + 60_001);
    await manager.startSession(input);
    expect(manager.isModelOAuthState(state)).toBe(false);
    await expect(manager.getSessionStatus(sessionId)).rejects.toMatchObject({ status: 404 });
  });

  it('keeps a claimed callback single-use while polling and commits even if account sync fails', async () => {
    const response = Promise.withResolvers<Response>();
    exchange.mockReturnValueOnce(response.promise);
    onAccountConnected.mockRejectedValueOnce(new Error('sync unavailable'));
    const session = await manager.startSession(input);
    const sessionId = String(session.sessionId);
    const callback = { state: String(session.state), code: 'test-code' };

    const completion = manager.completeCallbackOrManual(callback);
    await expect(manager.getSessionStatus(sessionId)).resolves.toEqual({ ok: true, sessionId, flow: 'pkce', status: 'pending' });
    await expect(manager.completeCallbackOrManual(callback)).rejects.toMatchObject({ status: 409 });
    expect(exchange).toHaveBeenCalledOnce();
    response.resolve(Response.json({ access_token: 'test-access-token' }));
    const { account, providerId, oauthProviderId } = await completion;
    expect(onAccountConnected).toHaveBeenCalledExactlyOnceWith({ accountId: account.id, providerId, oauthProviderId });
    await expect(manager.getSessionStatus(sessionId)).resolves.toMatchObject({ status: 'completed', account });
    await expect(manager.resolveAccessToken(account.id)).resolves.toBe('test-access-token');
  });

  it('shares a failed refresh, then releases the lock and uses the rotated refresh token', async () => {
    exchange
      .mockResolvedValueOnce(Response.json({ access_token: 'access-1', refresh_token: 'refresh-1' }))
      .mockResolvedValueOnce(new Response('rate limited', { status: 429 }))
      .mockResolvedValueOnce(Response.json({ access_token: 'access-2', refresh_token: 'refresh-2' }))
      .mockResolvedValueOnce(Response.json({ access_token: 'access-3' }));
    const session = await manager.startSession(input);
    const { account } = await manager.completeCallbackOrManual({ state: String(session.state), code: 'test-code' });
    const refresh = () => manager.resolveAccessToken(account.id, { forceRefresh: true });

    const failures = await Promise.allSettled([refresh(), refresh()]);
    for (const failure of failures) {
      expect(failure).toMatchObject({ status: 'rejected', reason: expect.any(OAuthTransientError) });
    }
    expect(exchange).toHaveBeenCalledTimes(2);
    expect(manager.getAccountSummary(account.id)?.status).toBe('connected');
    await expect(refresh()).resolves.toBe('access-2');
    await expect(refresh()).resolves.toBe('access-3');
    const tokens = exchange.mock.calls.slice(1).map(([, init]) => new URLSearchParams(String(init.body)).get('refresh_token'));
    expect(tokens).toEqual(['refresh-1', 'refresh-1', 'refresh-2']);
  });
});
