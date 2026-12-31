import type { ScenarioKey, ScenarioRoute } from '@rokbot/protocol';
import type { HostDatabase } from '../../storage/db.js';
import type { ResolvedCandidate, TurnRouteSnapshot } from './types.js';

export function resolveVoiceCallRoute(db: HostDatabase, agentId: string): {
  mode: 'bot-voice' | 'global-voice' | 'bot-default';
  route: ScenarioRoute | null;
  hasDedicatedRoute: boolean;
} {
  const { config } = db.getModelConfigRow();
  const validProfileIds = new Set(config.profiles.map((p) => p.id));
  const botVoice = config.botVoiceRoutes?.[agentId];
  if (botVoice?.profileId && validProfileIds.has(botVoice.profileId)) {
    return { mode: 'bot-voice', route: botVoice, hasDedicatedRoute: true };
  }
  const globalVoice = config.scenarioRoutes?.voiceCall;
  if (globalVoice?.profileId && validProfileIds.has(globalVoice.profileId)) {
    return { mode: 'global-voice', route: globalVoice, hasDedicatedRoute: true };
  }
  return { mode: 'bot-default', route: null, hasDedicatedRoute: false };
}

export function resolveReviewRoute(db: HostDatabase, agentId: string): {
  mode: 'bot-review' | 'global-review' | 'bot-default';
  route: ScenarioRoute | null;
  hasDedicatedRoute: boolean;
} {
  const { config } = db.getModelConfigRow();
  const validProfileIds = new Set(config.profiles.map((p) => p.id));
  const botReview = config.botReviewRoutes?.[agentId];
  if (botReview?.profileId && validProfileIds.has(botReview.profileId)) {
    return { mode: 'bot-review', route: botReview, hasDedicatedRoute: true };
  }
  const globalReview = config.scenarioRoutes?.review;
  if (globalReview?.profileId && validProfileIds.has(globalReview.profileId)) {
    return { mode: 'global-review', route: globalReview, hasDedicatedRoute: true };
  }
  return { mode: 'bot-default', route: null, hasDedicatedRoute: false };
}

export function snapshotRoute(
  db: HostDatabase,
  agentId: string,
  scenario: ScenarioKey | undefined,
  resolveVoice: (agentId: string) => { route: ScenarioRoute | null },
): TurnRouteSnapshot {
  const { config, revision } = db.getModelConfigRow();
  const validProfileIds = new Set(config.profiles.map((p) => p.id));
  let scRoute: ScenarioRoute | undefined;
  if (scenario === 'voiceCall') {
    scRoute = resolveVoice(agentId).route ?? undefined;
  } else if (scenario === 'review') {
    scRoute = resolveReviewRoute(db, agentId).route ?? undefined;
  } else if (scenario) {
    // Compaction is the more specific twin of summarization; when it has no
    // dedicated route, borrow the summarization route (never the reverse).
    const candidateSc =
      config.scenarioRoutes?.[scenario] ??
      (scenario === 'compaction' ? config.scenarioRoutes?.summarization : undefined);
    if (candidateSc?.profileId && validProfileIds.has(candidateSc.profileId)) {
      scRoute = candidateSc;
    }
  }
  const baseRoute = config.botRoutes?.[agentId] ?? config.defaultRoute;
  const route = scRoute
    ? {
        profileId: scRoute.profileId,
        effort: scRoute.effort,
        fallbacks: baseRoute ? [{ profileId: baseRoute.profileId, effort: baseRoute.effort }, ...(baseRoute.fallbacks ?? [])] : [],
      }
    : baseRoute;

  const seenProfile = new Set<string>();
  const orderedItems: { profileId: string; effort: string }[] = [];
  if (route) {
    const pushOrdered = (profileId: string, effort: string) => {
      if (seenProfile.has(profileId)) return;
      seenProfile.add(profileId);
      orderedItems.push({ profileId, effort });
    };
    pushOrdered(route.profileId, route.effort || 'default');
    for (const f of route.fallbacks ?? []) {
      pushOrdered(f.profileId, f.effort || route.effort || 'default');
    }
  }
  return { agentId, scenario, revision, orderedItems };
}

export function firstEnabledCandidate(
  router: { resolveCandidates(agentId: string, scenario?: ScenarioKey): ResolvedCandidate[] },
  agentId: string,
  scenarios: Array<ScenarioKey | undefined>,
  requireVision: boolean,
): ResolvedCandidate | null {
  for (const sc of scenarios) {
    const cands = router.resolveCandidates(agentId, sc);
    for (const cand of cands) {
      if (
        (!requireVision || cand.supportsVision === true) &&
        cand.providerId !== 'prov-demo' &&
        cand.providerConfig?.enabled !== false &&
        cand.providerConfig?.baseUrl !== 'demo://local'
      ) {
        return cand;
      }
    }
  }
  return null;
}
