import {
  EffortLevelSchema,
  RouteFallbackSchema,
  type EffortLevel,
  type ModelRoute,
  type RouteFallback,
} from '@rokbot/protocol';
import { badRequest, forbidden, optStr, str } from '../../util/http.js';
import type { HotReloadResult, HotReloadScope } from '../hot-reload.js';
import type { RpcCall } from './context.js';

type ModelRouteCall = RpcCall<{
  hotReloadConfig?: (scope: HotReloadScope, changedAgentId?: string) => HotReloadResult;
}>;

export function setBotModelRoute({ deps, method, args, auth }: ModelRouteCall): unknown {
  const agentId = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
  const rec = deps.auth.assertAgentAccess(auth, agentId);
  if (rec.isGroup) {
    throw badRequest("Group chats inherit the speaking bot's model route");
  }
  if (!('profileId' in args)) {
    throw badRequest(`${method}: profileId is required (string or null)`);
  }
  const profileId =
    args.profileId === null
      ? null
      : typeof args.profileId === 'string'
        ? args.profileId.trim()
        : undefined;
  if (profileId === undefined || profileId === '') {
    throw badRequest(`${method}: profileId must be a non-empty string or null`);
  }
  let effort: EffortLevel = 'default';
  if (args.effort !== undefined) {
    const parsedEffort = EffortLevelSchema.safeParse(args.effort);
    if (!parsedEffort.success) {
      throw badRequest(`${method}: invalid effort level`);
    }
    effort = parsedEffort.data;
  }
  let fallbacks: RouteFallback[] = [];
  if (args.fallbacks !== undefined) {
    if (!Array.isArray(args.fallbacks) || args.fallbacks.length > 12) {
      throw badRequest(`${method}: fallbacks must be an array of at most 12 items`);
    }
    fallbacks = args.fallbacks.map((fb) => {
      const parsedFb = RouteFallbackSchema.safeParse(fb);
      if (!parsedFb.success) throw badRequest(`${method}: invalid fallback route entry`);
      return parsedFb.data;
    });
  }
  const wasBusy = deps.kernel.isAgentBusy(agentId);
  const mutated = deps.db.mutateModelConfig<ModelRoute | null>((cfg) => {
    if (profileId !== null && !cfg.profiles.some((p) => p.id === profileId)) {
      throw badRequest(`unknown profileId: ${profileId}`);
    }
    if (auth.user.role !== 'admin') {
      const quota = deps.db.getUserQuota(auth.user.id);
      if (!quota.enabled) {
        throw forbidden('account model usage is disabled by administrator');
      }
      const checkProfileAllowed = (pid: string) => {
        const prof = cfg.profiles.find((p) => p.id === pid);
        if (!prof) return;
        if (quota.allowedProfileIds && quota.allowedProfileIds.length > 0 && !quota.allowedProfileIds.includes(pid)) {
          throw forbidden(`model profile "${pid}" is not permitted for this account`);
        }
        if (
          quota.allowedProviderIds &&
          quota.allowedProviderIds.length > 0 &&
          !quota.allowedProviderIds.includes(prof.providerId)
        ) {
          throw forbidden(`model provider "${prof.providerId}" is not permitted for this account`);
        }
      };
      if (profileId !== null) checkProfileAllowed(profileId);
      for (const fb of fallbacks) checkProfileAllowed(fb.profileId);
    }
    for (const fb of fallbacks) {
      if (!cfg.profiles.some((p) => p.id === fb.profileId)) {
        throw badRequest(`unknown fallback profileId: ${fb.profileId}`);
      }
    }
    cfg.botRoutes = cfg.botRoutes ?? {};
    if (profileId === null) {
      delete cfg.botRoutes[agentId];
      return { config: cfg, result: null };
    }
    const prevRoute = cfg.botRoutes[agentId];
    const nextRoute: ModelRoute = {
      profileId,
      effort: args.effort !== undefined ? effort : prevRoute?.effort ?? 'default',
      fallbacks: args.fallbacks !== undefined ? fallbacks : prevRoute?.fallbacks ?? [],
    };
    cfg.botRoutes[agentId] = nextRoute;
    return { config: cfg, result: nextRoute };
  });
  const revision = String(mutated.revision);
  if (!wasBusy) {
    deps.hotReloadConfig?.('models', agentId);
    deps.bus.publish(
      'agent-upserted',
      { activeAgentId: agentId, agent: deps.db.toAgentSummary(rec, false) },
      { ownerUserId: rec.ownerUserId, agentId },
    );
    return { ok: true, agentId, applied: 'immediate', wasBusy: false, route: mutated.result, revision };
  }
  deps.bus.publish('model-config', {
    revision,
    updatedAt: mutated.updatedAt,
    changedAgentId: agentId,
    scope: 'models',
  });
  return { ok: true, agentId, applied: 'next_turn', wasBusy: true, route: mutated.result, revision };
}
