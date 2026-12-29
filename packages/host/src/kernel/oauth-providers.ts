import type { ModelProfile, OAuthAccountSummary, OAuthProviderCatalogItem } from '@rokbot/protocol';
import type { HostDatabase } from '../storage/db.js';
import { notFound } from '../util/http.js';
import { extractChatGptAccountIdFromToken } from './model-catalog.js';
import { OAuthAccounts } from './oauth/accounts.js';
import { getProviderTemplate, listProviderCatalog, type OAuthProviderTemplate } from './oauth/catalog.js';
import { OAuthLoopbackListeners } from './oauth/loopback.js';
import { OAuthTokenRefresh } from './oauth/refresh.js';
import { OAuthSessions } from './oauth/sessions.js';
import type {
  CompleteModelOAuthInput,
  ModelOAuthManagerOptions,
  OAuthSessionContext,
  StartModelOAuthInput,
} from './oauth/session-context.js';
import type { FetchLike } from './providers/types.js';

export { MODEL_OAUTH_PROVIDERS, type OAuthProviderTemplate } from './oauth/catalog.js';
export { OAuthTransientError } from './oauth/tokens.js';
export type { CompleteModelOAuthInput, ModelOAuthManagerOptions, StartModelOAuthInput } from './oauth/session-context.js';
export {
  escapeHtml,
  isLoopbackHostname,
  normalizeApiFormat,
  sanitizeOAuthErrorMessage,
  validateOAuthRedirectUri,
  validateOAuthUrl,
} from './oauth/validation.js';

export class ModelOAuthManager {
  private readonly accounts: OAuthAccounts;
  private readonly loopback: OAuthLoopbackListeners;
  private readonly sessions: OAuthSessions;
  private readonly tokens: OAuthTokenRefresh;

  constructor(
    private readonly db: HostDatabase,
    fetchImpl: FetchLike = globalThis.fetch as FetchLike,
    opts: ModelOAuthManagerOptions = {},
  ) {
    const session: OAuthSessionContext = {
      db,
      fetchImpl,
      onAccountConnected: opts.onAccountConnected,
      getTemplate: (id) => this.getTemplate(id),
      getAccountSummary: (id) => this.getAccountSummary(id),
    };
    this.accounts = new OAuthAccounts(db, session.getTemplate);
    this.loopback = new OAuthLoopbackListeners(db, (input) => this.completeCallbackOrManual(input), opts);
    this.sessions = new OAuthSessions(session, this.loopback);
    this.tokens = new OAuthTokenRefresh(db, fetchImpl, session.getTemplate);
  }

  close(): void {
    this.loopback.close();
  }

  getTemplate(oauthProviderId: string): OAuthProviderTemplate {
    return getProviderTemplate(this.db, oauthProviderId);
  }

  listCatalog(): { catalog: OAuthProviderCatalogItem[]; accounts: OAuthAccountSummary[] } {
    return { catalog: listProviderCatalog(), accounts: this.listAccounts() };
  }

  listAccounts(): OAuthAccountSummary[] {
    return this.accounts.listAccounts();
  }

  getAccountSummary(accountId: string): OAuthAccountSummary | null {
    return this.accounts.getAccountSummary(accountId);
  }

  hasConnectedAccount(accountId: string): boolean {
    return this.accounts.hasConnectedAccount(accountId);
  }

  isModelOAuthState(state: string): boolean {
    return this.sessions.isModelOAuthState(state);
  }

  startSession(input: StartModelOAuthInput): Promise<Record<string, unknown>> {
    return this.sessions.startSession(input);
  }

  getSessionStatus(sessionId: string): Promise<Record<string, unknown>> {
    return this.sessions.getSessionStatus(sessionId);
  }

  completeCallbackOrManual(input: CompleteModelOAuthInput): Promise<{
    ok: true;
    sessionId: string;
    status: 'completed';
    providerId: string;
    account: OAuthAccountSummary;
    profilesCreated: ModelProfile[];
    oauthProviderId: string;
  }> {
    return this.sessions.completeCallbackOrManual(input);
  }

  resolveAccessToken(accountId: string, opts: { forceRefresh?: boolean } = {}): Promise<string> {
    return this.tokens.resolveAccessToken(accountId, opts);
  }

  async refreshAccount(accountId: string): Promise<OAuthAccountSummary> {
    await this.resolveAccessToken(accountId, { forceRefresh: true });
    const summary = this.getAccountSummary(accountId);
    if (!summary) throw notFound(`OAuth account not found: ${accountId}`);
    return summary;
  }

  async resolveAccessTokenWithMeta(
    accountId: string,
    opts: { forceRefresh?: boolean } = {},
  ): Promise<{
    token: string;
    oauthProviderId: string;
    providerId: string;
    chatgptAccountId: string | null;
    accountLabel: string;
  }> {
    const token = await this.resolveAccessToken(accountId, opts);
    const row = this.db.db
      .prepare('SELECT oauth_provider_id, provider_id, chatgpt_account_id, account_label FROM model_oauth_accounts WHERE id = ?')
      .get(accountId) as Record<string, unknown> | undefined;
    if (!row) throw notFound(`OAuth account not found: ${accountId}`);
    const storedAcctId =
      typeof row.chatgpt_account_id === 'string' && row.chatgpt_account_id.trim()
        ? row.chatgpt_account_id.trim()
        : null;
    const derivedAcctId =
      storedAcctId ||
      (String(row.oauth_provider_id) === 'openai-codex' ? extractChatGptAccountIdFromToken(token) : null);
    return {
      token,
      oauthProviderId: String(row.oauth_provider_id),
      providerId: String(row.provider_id),
      chatgptAccountId: derivedAcctId,
      accountLabel: String(row.account_label ?? ''),
    };
  }

  getRawGitHubTokenForAccount(accountId: string): string | null {
    return this.accounts.getRawGitHubTokenForAccount(accountId);
  }

  activateAccount(accountId: string): OAuthAccountSummary {
    return this.accounts.activateAccount(accountId);
  }

  updateAccountPolicy(accountId: string, policyPatch: Record<string, unknown>): OAuthAccountSummary {
    return this.accounts.updateAccountPolicy(accountId, policyPatch);
  }

  exportAccountPayload(accountId: string): Record<string, unknown> {
    return this.accounts.exportAccountPayload(accountId);
  }

  importAccountPayload(
    payload: Record<string, unknown>,
    _adminUserId: string,
  ): { account: OAuthAccountSummary; providerId: string } {
    return this.accounts.importAccountPayload(payload, _adminUserId);
  }

  upsertExternalPluginAccount(input: {
    oauthProviderId: string;
    providerDisplayName: string;
    providerBaseUrl: string;
    apiFormat: 'openai' | 'openai-responses' | 'anthropic';
    accessToken: string;
    refreshToken?: string;
    expiresAtMs?: number;
    accountEmail?: string;
    planType?: string;
    defaultModels?: string[];
  }): { account: OAuthAccountSummary; providerId: string } {
    return this.accounts.upsertExternalPluginAccount(input);
  }

  deleteAccount(accountId: string, removeProvider = false): { ok: true; id: string } {
    return this.accounts.deleteAccount(accountId, removeProvider);
  }

  syncMissingAccountsInModelConfig(): void {
    this.accounts.syncMissingAccountsInModelConfig();
  }
}
