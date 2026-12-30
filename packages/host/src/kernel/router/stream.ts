import type { ScenarioKey } from '@rokbot/protocol';
import type { HostDatabase } from '../../storage/db.js';
import {
  computeRetryBackoffMs,
  isRetryableRateLimitOrOverload,
  resolveMaxRetryAfterMs,
  resolveMaxTransientRetries,
  resolveRetryBudget,
} from '../engine/retry-policy.js';
import { isInputTokenLimitError, isQuotaExhaustedError } from '../providers/model-errors.js';
import {
  ProviderError,
  type LlmProvider,
  type ProviderAdaptationState,
  type StreamEvent,
  type StreamRequest,
} from '../providers/types.js';
import { resolveActiveProviderCredentials, type ProviderRuntime } from '../router-credentials.js';
import { acquireProviderSlot, applyUserQuota, releaseSlot } from './quota.js';
import type { ResolvedCandidate, RouteState, RoutingLogEntry, TurnRouteSnapshot } from './types.js';

export const MAX_ROUTE_COOLDOWN_MS = 5 * 60 * 1000;

interface StreamContext extends RouteState {
  db: HostDatabase;
  runtime: ProviderRuntime;
  opts: { transientRetryDelaysMs?: number[] };
  activeUserRequests: Map<string, number>;
  activeProviderRequests: Map<string, number>;
  isDemoForced(): boolean;
  getAdaptationState(apiFormat: string, baseUrl: string, model: string): ProviderAdaptationState;
  buildProviderForCandidate(
    cand: ResolvedCandidate,
    forceRefresh: boolean,
    reqCtx: { agentId: string; metadata?: Record<string, unknown> },
  ): Promise<LlmProvider>;
  recordObservedContextCeiling(cand: ResolvedCandidate, errorMessage: string, maxTokens?: number): void;
  recordLog(entry: RoutingLogEntry): void;
  trimRoutePins(): void;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function* streamWithFallback(
  ctx: StreamContext,
  resolved: ResolvedCandidate[],
  agentId: string,
  req: Omit<StreamRequest, 'model' | 'effort'> & { effort?: string },
  scenario?: ScenarioKey,
  selectMessagesForProvider?: (maxImages?: number) => StreamRequest['messages'],
  routeSnapshot?: TurnRouteSnapshot,
): AsyncGenerator<{ event: StreamEvent; candidate: ResolvedCandidate }, void, void> {
  const userQuota = applyUserQuota(ctx.db, ctx.activeUserRequests, agentId, resolved);
  const { ownerUserId, acquiredUserSlot } = userQuota;
  let { candidates } = userQuota;
  let acquiredProviderId: string | null = null;

  const pinKey = `${agentId}:${scenario ?? 'chat'}`;
  // Removing this identity on reset also fences a late completion for a
  // deleted agent, even if a new stream has since reused the same key.
  const users = ctx.routePinUsers.get(pinKey) ?? { active: 0 };
  users.active++;
  ctx.routePinUsers.set(pinKey, users);
  let lastError: unknown;

  try {
    for (let i = 0; i < candidates.length; i++) {
      const cand = candidates[i]!;
      const slot = acquireProviderSlot(ctx.db, ctx.activeProviderRequests, cand);
      if (slot instanceof ProviderError) {
        lastError = slot;
        continue;
      }
      acquiredProviderId = slot;
      let emittedVisibleOutput = false;
      let yieldedSpeculativeTool = false;
      let strippedParams = false;
      let retriedOAuth = false;
      let transientRetries = 0;
      const resetSpeculative = () => {
        if (!yieldedSpeculativeTool) return;
        yieldedSpeculativeTool = false;
        req.onSpeculativeToolsReset?.();
      };
      const retryDelays = ctx.opts.transientRetryDelaysMs ?? [350, 1000];
      let activeProvider: LlmProvider | null = null;
      const activeCred = cand.providerConfig ? resolveActiveProviderCredentials(cand.providerConfig) : undefined;
      const adaptation = activeCred
        ? ctx.getAdaptationState(activeCred.apiFormat, activeCred.baseUrl, cand.model)
        : undefined;
      attemptLoop: while (true) {
        try {
          if (!activeProvider) {
            activeProvider = await ctx.buildProviderForCandidate(cand, false, {
              agentId,
              metadata: req.metadata,
            });
          }
          const effectiveMaxOutput =
            req.maxOutputTokens ??
            cand.providerConfig?.modelMaxOutputTokens?.[cand.model] ??
            cand.providerConfig?.defaultMaxOutputTokens;
          const effectiveIdleTimeout = req.idleTimeoutMs ?? cand.providerConfig?.timeoutMs;
          const maxImagesLimit =
            cand.providerConfig?.modelMaxImagesPerRequest?.[cand.model] ??
            cand.providerConfig?.defaultMaxImagesPerRequest;
          const stripImagesForTextOnly = cand.visionCapability === 'unsupported';
          const effectiveMessages = (() => {
            // Planned requests own the final image selection, including on failover.
            const baseMessages = selectMessagesForProvider
              ? selectMessagesForProvider(stripImagesForTextOnly ? undefined : maxImagesLimit)
              : req.messages;
            if (stripImagesForTextOnly) {
              const droppedNote = '[Image omitted: model does not support vision]';
              let changed = false;
              const stripped = baseMessages.map((m) => {
                if (m.role !== 'user' || !m.images || m.images.length === 0) return m;
                changed = true;
                const { images: _images, ...rest } = m;
                return {
                  ...rest,
                  content: m.content ? `${m.content}\n${droppedNote}` : droppedNote,
                };
              });
              return changed ? stripped : baseMessages;
            }
            if (selectMessagesForProvider || !maxImagesLimit || maxImagesLimit <= 0) return baseMessages;
            let remaining = maxImagesLimit;
            const out = baseMessages.slice();
            for (let mi = out.length - 1; mi >= 0; mi--) {
              const m = out[mi]!;
              if (m.role !== 'user' || !m.images || m.images.length === 0) continue;
              if (remaining <= 0) {
                const droppedNote = '[Earlier image omitted due to request image limit]';
                out[mi] = {
                  ...m,
                  images: undefined,
                  content: m.content ? `${m.content}\n${droppedNote}` : droppedNote,
                };
              } else if (m.images.length > remaining) {
                out[mi] = { ...m, images: m.images.slice(-remaining) };
                remaining = 0;
              } else {
                remaining -= m.images.length;
              }
            }
            return out;
          })();
          // Buffer hidden pre-visible events (reasoning, signature, usage) until first text/tool-call/done
          // so retries/fallbacks never leak duplicate reasoning or double-counted usage downstream.
          const bufferedEvents: StreamEvent[] = [];
          const targetEffort = strippedParams ? 'default' : (req.effort ?? cand.effort);
          for await (const event of activeProvider.stream({
            ...req,
            messages: effectiveMessages,
            model: cand.model,
            effort: targetEffort,
            ...(strippedParams ? { temperature: undefined } : {}),
            ...(cand.efforts ? { efforts: cand.efforts } : {}),
            ...(adaptation ? { providerAdaptation: adaptation } : {}),
            ...(effectiveMaxOutput ? { maxOutputTokens: effectiveMaxOutput } : {}),
            ...(effectiveIdleTimeout ? { idleTimeoutMs: effectiveIdleTimeout } : {}),
            promptCache: req.promptCache ?? true,
            statelessReasoning: req.statelessReasoning ?? true,
          })) {
            if (!emittedVisibleOutput) {
              if (event.type === 'text' || event.type === 'done' || (event.type === 'tool-call' && !req.onSpeculativeToolsReset)) {
                emittedVisibleOutput = true;
                yieldedSpeculativeTool = false;
                for (const prevEv of bufferedEvents) {
                  yield { event: prevEv, candidate: cand };
                }
                bufferedEvents.length = 0;
                yield { event, candidate: cand };
              } else if (event.type === 'tool-call') {
                // Tool calls before text/done remain speculative prefetches until text delivery or stream completion.
                yieldedSpeculativeTool = true;
                yield { event, candidate: cand };
              } else if (event.type === 'discard-prefix-as-reasoning') {
                // No visible text has been forwarded yet during pre-visible buffering.
              } else {
                bufferedEvents.push(event);
              }
            } else {
              yield { event, candidate: cand };
            }
          }
          if (bufferedEvents.length > 0) {
            for (const prevEv of bufferedEvents) {
              yield { event: prevEv, candidate: cand };
            }
            bufferedEvents.length = 0;
          }
          ctx.providerCooldownUntil.delete(cand.providerId);
          ctx.routeCooldownUntil.delete(cand.profileId);
          if (req.metadata?.sidecar !== true && ctx.routePinUsers.get(pinKey) === users) {
            ctx.pinnedCandidate.delete(pinKey);
            ctx.pinnedCandidate.set(pinKey, {
              profileId: cand.profileId,
              primaryProfileId:
                routeSnapshot?.orderedItems[0]?.profileId ?? candidates[0]?.profileId ?? cand.profileId,
              expiresAtMs: Date.now() + 5 * 60_000,
            });
          }
          ctx.recordLog({
            atMs: Date.now(),
            agentId,
            scenario,
            profileId: cand.profileId,
            providerId: cand.providerId,
            model: cand.model,
            attempt: i + 1,
            ok: true,
          });
          return;
        } catch (err) {
          lastError = err;
          const errMsg = err instanceof Error ? err.message : String(err);
          const status = err instanceof ProviderError ? err.status : null;
          const code = err instanceof ProviderError ? err.code : undefined;
          const retryAfter = err instanceof ProviderError ? err.retryAfterMs : undefined;

          // Learn observed provider context ceilings from overflow errors.
          if (
            isInputTokenLimitError({ status, code, message: errMsg })
          ) {
            ctx.recordObservedContextCeiling(cand, errMsg, req.maxOutputTokens);
          }

          // OAuth 401 forced refresh + retry once before visible output starts
          if (
            activeProvider !== null &&
            !emittedVisibleOutput &&
            !retriedOAuth &&
            status === 401 &&
            !ctx.isDemoForced() &&
            cand.providerConfig?.authType === 'oauth' &&
            cand.providerConfig?.oauthAccountId &&
            ctx.runtime.oauthManager
          ) {
            retriedOAuth = true;
            try {
              activeProvider = await ctx.buildProviderForCandidate(cand, true, {
                agentId,
                metadata: req.metadata,
              });
              resetSpeculative();
              continue attemptLoop;
            } catch (refreshErr) {
              lastError = refreshErr;
            }
          }
          // Adaptive unsupported-param drop (only when the error explicitly names effort/temperature, never unrelated params)
          if (
            !emittedVisibleOutput &&
            !strippedParams &&
            status === 400 &&
            /(?:unsupported|unknown|invalid)[^\n]*(?:reasoning_effort|reasoning\.effort|\beffort\b|\btemperature\b)/i.test(errMsg) &&
            !/reasoning\.summary/i.test(errMsg)
          ) {
            strippedParams = true;
            resetSpeculative();
            continue attemptLoop;
          }

          // Transient TLS / socket disconnect / stream reset or last-resort 429/5xx auto-retry before surfacing error
          if (!emittedVisibleOutput && !req.signal?.aborted) {
            const isQuotaErrLocal = isQuotaExhaustedError({ status, code, message: errMsg });
            const isTransientNetwork = err instanceof ProviderError && err.retryable && status === null;
            const isTransientLastResort =
              err instanceof ProviderError &&
              isRetryableRateLimitOrOverload({
                status,
                code,
                retryable: err.retryable,
                isQuotaErr: isQuotaErrLocal,
              }) &&
              i + 1 >= candidates.length;
            const budget = resolveRetryBudget(scenario, req.retryBudget);
            const maxTransientRetries = isTransientNetwork
              ? retryDelays.length
              : isTransientLastResort
                ? resolveMaxTransientRetries(budget)
                : 0;
            if (transientRetries < maxTransientRetries) {
              const delayMs = isTransientLastResort
                ? computeRetryBackoffMs({
                    attempt: transientRetries,
                    retryAfterMs: retryAfter,
                    maxRetryAfterMs: resolveMaxRetryAfterMs(budget),
                    budget,
                  })
                : (retryDelays[transientRetries] ?? 500);
              transientRetries += 1;
              let retryNotified = false;
              if (delayMs >= 400 && !req.signal?.aborted) {
                try {
                  req.onRetryDelay?.({ attempt: transientRetries, delayMs, status });
                  retryNotified = true;
                } catch {
                  // progress notifications must never block retry backoff
                }
              }
              try {
                await sleepAbortable(delayMs, req.signal);
              } finally {
                if (retryNotified) {
                  try {
                    req.onRetrySettled?.();
                  } catch {
                    // cleanup errors must never mask retry recovery or abort errors
                  }
                }
              }
              if (!req.signal?.aborted) {
                resetSpeculative();
                continue attemptLoop;
              }
            }
          }

          const isQuotaErr = isQuotaExhaustedError({ status, code, message: errMsg });
          const now = Date.now();
          if (isQuotaErr) {
            ctx.providerCooldownUntil.set(cand.providerId, now + MAX_ROUTE_COOLDOWN_MS);
            // Skip subsequent candidates sharing the exact same exhausted API key.
            const exhaustedKey = cand.providerConfig?.apiKey;
            if (exhaustedKey) {
              const before = candidates.slice(0, i + 1);
              const later = candidates.slice(i + 1).filter((item) => item.providerConfig?.apiKey !== exhaustedKey);
              candidates = [...before, ...later];
            }
          } else if (
            status === 429 ||
            status === 503 ||
            status === 529 ||
            code === 'overloaded_error'
          ) {
            const waitMs =
              retryAfter !== undefined && Number.isFinite(retryAfter) && retryAfter > 0
                ? Math.min(retryAfter, MAX_ROUTE_COOLDOWN_MS)
                : 15_000;
            ctx.routeCooldownUntil.set(cand.profileId, now + waitMs);
            ctx.providerCooldownUntil.set(cand.providerId, now + waitMs);
          } else if (status !== null && status >= 500) {
            ctx.routeCooldownUntil.set(cand.profileId, now + 15_000);
          } else if (status === 401 || status === 402 || status === 403) {
            ctx.providerCooldownUntil.set(cand.providerId, now + 60_000);
          }

          ctx.recordLog({
            atMs: now,
            agentId,
            scenario,
            profileId: cand.profileId,
            providerId: cand.providerId,
            model: cand.model,
            attempt: i + 1,
            ok: false,
            error: errMsg,
          });
          const retryable = err instanceof ProviderError ? err.retryable : false;
          const canFallback =
            retryable ||
            isQuotaErr ||
            status === 401 ||
            status === 402 ||
            status === 403 ||
            status === 404;
          if (!emittedVisibleOutput && canFallback && i + 1 < candidates.length && !req.signal?.aborted) {
            const backoffMs = Math.min(150, 30 * 2 ** i);
            await sleepAbortable(backoffMs, req.signal);
            if (!req.signal?.aborted) {
              resetSpeculative();
              break attemptLoop;
            }
          }
          throw lastError;
        }
      }
      if (acquiredProviderId) {
        releaseSlot(ctx.activeProviderRequests, acquiredProviderId);
        acquiredProviderId = null;
      }
    }

    if (lastError) throw lastError;
  } finally {
    if (--users.active === 0 && ctx.routePinUsers.get(pinKey) === users) ctx.routePinUsers.delete(pinKey);
    ctx.trimRoutePins();
    if (acquiredProviderId) releaseSlot(ctx.activeProviderRequests, acquiredProviderId);
    if (acquiredUserSlot && ownerUserId) releaseSlot(ctx.activeUserRequests, ownerUserId);
  }
}
