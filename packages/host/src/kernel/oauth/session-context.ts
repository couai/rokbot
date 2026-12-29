import type { OAuthAccountSummary } from '@rokbot/protocol';
import type { HostDatabase } from '../../storage/db.js';
import type { FetchLike } from '../providers/types.js';
import type { OAuthProviderTemplate } from './catalog.js';

export const SESSION_TTL_MS = 15 * 60 * 1000;

export interface StartModelOAuthInput {
  oauthProviderId: string;
  adminUserId: string;
  origin: string;
  providerId?: string;
  providerName?: string;
  baseUrl?: string;
  apiFormat?: string;
  clientId?: string;
  clientSecret?: string;
  authUrl?: string;
  tokenUrl?: string;
  exchangeUrl?: string;
  flowType?: 'pkce' | 'device';
  scopes?: string[];
  redirectUri?: string;
  autoCreateProfiles?: boolean;
  models?: string[];
}

export interface CompleteModelOAuthInput {
  sessionId?: string;
  state?: string;
  code?: string;
  callbackUrl?: string;
  token?: string;
  accountLabel?: string;
  adminUserId?: string;
  models?: string[];
}

export interface ModelOAuthManagerOptions {
  onCompleted?: () => void;
  onAccountConnected?: (info: {
    accountId: string;
    providerId: string;
    oauthProviderId: string;
  }) => Promise<void> | void;
  enableLoopbackListeners?: boolean;
}

// Each manager owns its integrations. Lookups use the manager's public methods
// so plugin templates and account changes are read at the time of use.
export interface OAuthSessionContext {
  readonly db: HostDatabase;
  readonly fetchImpl: FetchLike;
  readonly onAccountConnected?: ModelOAuthManagerOptions['onAccountConnected'];
  getTemplate(oauthProviderId: string): OAuthProviderTemplate;
  getAccountSummary(accountId: string): OAuthAccountSummary | null;
}
