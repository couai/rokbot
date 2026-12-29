export interface AccountTokenRequest {
  userId: string;
  connectorId: string;
  accountId: string;
}

/** The two OAuth operations needed when running a connector request. */
export interface AccountTokenRefresher {
  ensureFreshAccountToken(params: AccountTokenRequest): Promise<void>;
  refreshAccountToken(params: AccountTokenRequest): Promise<{ ok: true; expiresAtMs: number }>;
}
