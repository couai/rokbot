import type { HostDatabase } from '../../storage/db.js';
import { ProviderError } from '../providers/types.js';
import type { ResolvedCandidate } from './types.js';

export function applyUserQuota(
  db: HostDatabase,
  activeUserRequests: Map<string, number>,
  agentId: string,
  candidates: ResolvedCandidate[],
) {
  const ownerAgent = db.getAgentRecord(agentId);
  const ownerUserId = ownerAgent?.ownerUserId;
  const ownerUser = ownerUserId ? db.getUserById(ownerUserId) : null;
  const isAdmin = ownerUser?.role === 'admin';
  let acquiredUserSlot = false;

  if (ownerUserId) {
    const quota = db.getUserQuota(ownerUserId);
    if (!quota.enabled && !isAdmin) {
      throw new ProviderError('Account model quota is disabled by administrator', 429, false);
    }
    if (!isAdmin) {
      if (quota.allowedProfileIds && quota.allowedProfileIds.length > 0) {
        candidates = candidates.filter((c) => quota.allowedProfileIds!.includes(c.profileId));
      }
      if (quota.allowedProviderIds && quota.allowedProviderIds.length > 0) {
        candidates = candidates.filter((c) => quota.allowedProviderIds!.includes(c.providerId));
      }
      if (candidates.length === 0) {
        throw new ProviderError('No permitted model profile available for this account quota', 403, false);
      }
    }
    const nowMs = Date.now();
    if (quota.dailySpendLimitUsd !== null || quota.dailyTokenLimit !== null) {
      const daily = db.getUserSpendAndTokens(ownerUserId, nowMs - 86_400_000);
      if (quota.dailySpendLimitUsd !== null && daily.spendUsd >= quota.dailySpendLimitUsd) {
        throw new ProviderError(`Daily spend limit reached ($${quota.dailySpendLimitUsd.toFixed(2)})`, 429, false);
      }
      if (quota.dailyTokenLimit !== null && daily.totalTokens >= quota.dailyTokenLimit) {
        throw new ProviderError(`Daily token limit reached (${quota.dailyTokenLimit})`, 429, false);
      }
    }
    if (quota.monthlySpendLimitUsd !== null) {
      const monthly = db.getUserSpendAndTokens(ownerUserId, nowMs - 30 * 86_400_000);
      if (monthly.spendUsd >= quota.monthlySpendLimitUsd) {
        throw new ProviderError(`Monthly spend limit reached ($${quota.monthlySpendLimitUsd.toFixed(2)})`, 429, false);
      }
    }
    if (quota.concurrencyLimit !== null && quota.concurrencyLimit > 0) {
      const cur = activeUserRequests.get(ownerUserId) ?? 0;
      if (cur >= quota.concurrencyLimit) {
        throw new ProviderError(`Account concurrency limit reached (${quota.concurrencyLimit})`, 429, true);
      }
      activeUserRequests.set(ownerUserId, cur + 1);
      acquiredUserSlot = true;
    }
  }
  return { candidates, ownerUserId, acquiredUserSlot };
}

export function acquireProviderSlot(
  db: HostDatabase,
  activeProviderRequests: Map<string, number>,
  cand: ResolvedCandidate,
): ProviderError | string | null {
  const activeKeyObj = cand.providerConfig?.apiKeys?.find((k) => k.active) ?? cand.providerConfig?.apiKeys?.[0];
  if (activeKeyObj?.spendLimitUsd && activeKeyObj.spendLimitUsd > 0) {
    const provSpend = db.getProviderSpendUsd(cand.providerId, Date.now() - 30 * 86_400_000);
    if (provSpend >= activeKeyObj.spendLimitUsd) {
      return new ProviderError(`Provider key spend limit reached ($${activeKeyObj.spendLimitUsd.toFixed(2)})`, 429, false, cand.providerId);
    }
  }
  if (activeKeyObj?.concurrencyLimit && activeKeyObj.concurrencyLimit > 0) {
    const curProv = activeProviderRequests.get(cand.providerId) ?? 0;
    if (curProv >= activeKeyObj.concurrencyLimit) {
      return new ProviderError(`Provider key concurrency limit reached (${activeKeyObj.concurrencyLimit})`, 429, true, cand.providerId);
    }
    activeProviderRequests.set(cand.providerId, curProv + 1);
    return cand.providerId;
  }
  return null;
}

export function releaseSlot(activeRequests: Map<string, number>, id: string): void {
  const next = (activeRequests.get(id) ?? 1) - 1;
  if (next <= 0) activeRequests.delete(id);
  else activeRequests.set(id, next);
}
