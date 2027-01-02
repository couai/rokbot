import { EffortLevelSchema, RouteFallbackSchema, type EffortLevel, type ModelRoute, type RouteFallback, type ScenarioRoute } from '@rokbot/protocol';
import { HostLocalBoxClient } from '../../../box/host-local-box.js';
import { cleanAllowedHosts, syncSharedBrowserInContainerBox, syncSharedBrowserOnHost, validateSharedBrowserPayload } from '../../shared-browser-sync.js';
import { ConnectorsManager } from '../../../connectors/manager.js';
import { assertCallerCanSetBotToolPermissions } from '../../../connectors/manager/permissions.js';
import { resolveEffectiveProactiveCallEnabled } from '../../../kernel/proactive.js';
import { evaluateMemoryWrite } from '../../../kernel/engine/memory-guard.js';
import { toExternalRetainItem } from '../../../kernel/engine/memory-manager.js';
import { normalizeAvatarStyle, type AgentRecord } from '../../../storage/db.js';
import { getDecryptedEnvForAgent } from '../../../storage/vault.js';
import { badRequest, forbidden, HttpError, notFound, readJson, sendJson } from '../../../util/http.js';
import { truncateUtf16Safe } from '../../../util/text-safe.js';
import { inferPersonaArchetype, type LocalRouteContext } from './helpers.js';
import { readProactiveBotRow, upsertProactiveBotRow } from '../../proactive-bot-helpers.js';

const PROACTIVE_HISTORY_PREVIEW_MAX_CHARS = 512;

export async function handleLocalAgentsRoutes(ctx: LocalRouteContext): Promise<boolean> {
  const { req, res, pathname, method, auth, deps } = ctx;

  /* ---------------------- Agents List, Get, Bulk Read & PATCH, Model, Memory, Tool Permissions, Voice Nudge & Proactive ---------------------- */
  if (pathname === '/local/agents' && method === 'GET') {
    const slim = req.headers['x-sand-slim-avatars'] === '1';
    const recs = deps.db.listAgentRecordsForUser(auth.user.id, auth.user.role);
    const agents = await deps.db.toAgentSummariesAsync(recs, slim);
    sendJson(res, 200, { ok: true, agents });
    return true;
  }

  if (pathname === '/local/agents/read-all' && method === 'POST') {
    const resRpc = (await deps.rpc.dispatch('markAllAgentsRead', {}, auth, req)) as { ok: true; cleared: number };
    sendJson(res, 200, resRpc);
    return true;
  }

  const sharedBrowserMatch = /^\/local\/agents\/([^/]+)\/box\/shared-browser\/(export|import)$/.exec(pathname);
  if (sharedBrowserMatch && method === 'POST') {
    const agentId = decodeURIComponent(sharedBrowserMatch[1]!);
    const action = sharedBrowserMatch[2]! as 'export' | 'import';
    deps.auth.assertAgentAccess(auth, agentId);
    const body = (await readJson(req, action === 'import' ? 6 * 1024 * 1024 : 64 * 1024)) as Record<string, unknown>;

    let cleanedHosts: string[];
    try {
      cleanedHosts = cleanAllowedHosts(body.allowedHosts);
    } catch (err) {
      throw badRequest(err instanceof Error ? err.message : 'invalid allowedHosts');
    }

    const boxClient = deps.boxManager.getClientForAgent(agentId, auth.user.id);
    if (!boxClient) {
      throw new HttpError(409, 'box is not available for this agent');
    }

    if (action === 'export') {
      try {
        const result =
          boxClient instanceof HostLocalBoxClient
            ? await syncSharedBrowserOnHost({
                action: 'export',
                hostDataDir: deps.db.dataDir,
                agentId,
                ownerUserId: auth.user.id,
                allowedHosts: cleanedHosts,
                guiAvailable: boxClient.getGuiCapability().available,
              })
            : await syncSharedBrowserInContainerBox(boxClient, 'export', { allowedHosts: cleanedHosts });
        sendJson(res, 200, result);
        return true;
      } catch (err) {
        throw new HttpError(502, (err instanceof Error ? err.message : 'shared browser export failed').slice(0, 500));
      }
    }

    let validated;
    try {
      validated = validateSharedBrowserPayload({
        allowedHosts: cleanedHosts,
        cookies: body.cookies,
        storage: body.storage,
      });
    } catch (err) {
      throw badRequest(err instanceof Error ? err.message : 'invalid shared browser payload');
    }

    try {
      const result =
        boxClient instanceof HostLocalBoxClient
          ? await syncSharedBrowserOnHost({
              action: 'import',
              hostDataDir: deps.db.dataDir,
              agentId,
              ownerUserId: auth.user.id,
              allowedHosts: validated.allowedHosts,
              cookies: validated.cookies,
              storage: validated.storage,
              guiAvailable: boxClient.getGuiCapability().available,
            })
          : await syncSharedBrowserInContainerBox(boxClient, 'import', validated);
      sendJson(res, 200, result);
      return true;
    } catch (err) {
      throw new HttpError(502, (err instanceof Error ? err.message : 'shared browser import failed').slice(0, 500));
    }
  }

  const agentSubMatch = /^\/local\/agents\/([^/]+)(\/model|\/voice-model|\/review-model|\/memory(?:\/extract|\/settings)?|\/tool-permissions|\/diagnostic-grant(?:\/revoke)?|\/voice-nudge|\/proactive-call|\/draft|\/proactive(?:\/test)?)?$/.exec(pathname);
  if (agentSubMatch) {
    const agentId = decodeURIComponent(agentSubMatch[1]!);
    const sub = agentSubMatch[2] ?? '';
    const rec = deps.auth.assertAgentAccess(auth, agentId);

    if (sub === '/model' && (method === 'POST' || method === 'PUT')) {
      if (rec.isGroup) {
        throw badRequest("Group chats inherit the speaking bot's model route");
      }
      const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
      if (!('profileId' in body)) {
        throw badRequest('profileId is required (string or null)');
      }
      const profileId =
        body.profileId === null
          ? null
          : typeof body.profileId === 'string'
            ? body.profileId.trim()
            : undefined;
      if (profileId === undefined || profileId === '') {
        throw badRequest('profileId must be a non-empty string or null');
      }

      let effort: EffortLevel = 'default';
      if (body.effort !== undefined) {
        const parsedEffort = EffortLevelSchema.safeParse(body.effort);
        if (!parsedEffort.success) {
          throw badRequest(`invalid effort level: ${String(body.effort)}`);
        }
        effort = parsedEffort.data;
      }

      let fallbacks: RouteFallback[] = [];
      if (body.fallbacks !== undefined) {
        if (!Array.isArray(body.fallbacks) || body.fallbacks.length > 12) {
          throw badRequest('fallbacks must be an array of at most 12 items');
        }
        fallbacks = body.fallbacks.map((fb) => {
          const parsedFb = RouteFallbackSchema.safeParse(fb);
          if (!parsedFb.success) {
            throw badRequest('invalid fallback route entry');
          }
          return parsedFb.data;
        });
      }

      const wasBusy = deps.kernel.isAgentBusy(agentId);

      const mutated = deps.db.mutateModelConfig<ModelRoute | null>((cfg) => {
        if (profileId !== null && !cfg.profiles.some((p) => p.id === profileId)) {
          throw badRequest(`unknown profileId: ${profileId}`);
        }
        for (const fb of fallbacks) {
          if (!cfg.profiles.some((p) => p.id === fb.profileId)) {
            throw badRequest(`unknown fallback profileId: ${fb.profileId}`);
          }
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
            if (quota.allowedProviderIds && quota.allowedProviderIds.length > 0 && !quota.allowedProviderIds.includes(prof.providerId)) {
              throw forbidden(`model provider "${prof.providerId}" is not permitted for this account`);
            }
          };
          if (profileId !== null) checkProfileAllowed(profileId);
          for (const fb of fallbacks) checkProfileAllowed(fb.profileId);
        }
        cfg.botRoutes = cfg.botRoutes ?? {};
        if (profileId === null) {
          delete cfg.botRoutes[agentId];
          return { config: cfg, result: null };
        }
        const prevRoute = cfg.botRoutes[agentId];
        const nextRoute: ModelRoute = {
          profileId,
          effort: body.effort !== undefined ? effort : prevRoute?.effort ?? 'default',
          fallbacks: body.fallbacks !== undefined ? fallbacks : prevRoute?.fallbacks ?? [],
        };
        cfg.botRoutes[agentId] = nextRoute;
        return { config: cfg, result: nextRoute };
      });

      const revision = String(mutated.revision);
      if (!wasBusy) {
        deps.hotReloadConfig?.('models', agentId);
        deps.bus.publish(
          'agent-upserted',
          { activeAgentId: agentId, agent: await deps.db.toAgentSummaryAsync(rec, false) },
          { ownerUserId: rec.ownerUserId, agentId },
        );
        sendJson(res, 200, {
          ok: true,
          agentId,
          applied: 'immediate',
          wasBusy: false,
          route: mutated.result,
          revision,
        });
      } else {
        deps.bus.publish('model-config', {
          revision,
          updatedAt: mutated.updatedAt,
          changedAgentId: agentId,
          scope: 'models',
        });
        sendJson(res, 200, {
          ok: true,
          agentId,
          applied: 'next_turn',
          wasBusy: true,
          route: mutated.result,
          revision,
        });
      }
      return true;
    }

    if (sub === '/voice-model' && method === 'POST') {
      const rec = deps.db.getAgentRecord(agentId);
      if (!rec) throw notFound(`agent not found: ${agentId}`);
      if (rec.ownerUserId !== auth.user.id && auth.user.role !== 'admin') {
        throw forbidden('cannot configure voice model for another user bot');
      }
      const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
      if (!('profileId' in body)) {
        throw badRequest('profileId is required (string or null)');
      }
      const profileId =
        body.profileId === null
          ? null
          : typeof body.profileId === 'string'
            ? body.profileId.trim()
            : undefined;
      if (profileId === undefined || profileId === '') {
        throw badRequest('profileId must be a non-empty string or null');
      }
      let effort: EffortLevel = 'default';
      if (body.effort !== undefined) {
        const parsedEffort = EffortLevelSchema.safeParse(body.effort);
        if (!parsedEffort.success) {
          throw badRequest(`invalid effort level: ${String(body.effort)}`);
        }
        effort = parsedEffort.data;
      }

      const mutated = deps.db.mutateModelConfig<ScenarioRoute | null>((cfg) => {
        if (profileId !== null && !cfg.profiles.some((p) => p.id === profileId)) {
          throw badRequest(`unknown profileId: ${profileId}`);
        }
        if (auth.user.role !== 'admin') {
          const quota = deps.db.getUserQuota(auth.user.id);
          if (!quota.enabled) {
            throw forbidden('account model usage is disabled by administrator');
          }
          if (profileId !== null) {
            const prof = cfg.profiles.find((p) => p.id === profileId);
            if (prof) {
              if (quota.allowedProfileIds && quota.allowedProfileIds.length > 0 && !quota.allowedProfileIds.includes(profileId)) {
                throw forbidden(`model profile "${profileId}" is not permitted for this account`);
              }
              if (quota.allowedProviderIds && quota.allowedProviderIds.length > 0 && !quota.allowedProviderIds.includes(prof.providerId)) {
                throw forbidden(`model provider "${prof.providerId}" is not permitted for this account`);
              }
            }
          }
        }
        cfg.botVoiceRoutes = cfg.botVoiceRoutes ?? {};
        if (profileId === null) {
          delete cfg.botVoiceRoutes[agentId];
          return { config: cfg, result: null };
        }
        const prevRoute = cfg.botVoiceRoutes[agentId];
        const nextRoute: ScenarioRoute = {
          profileId,
          effort: body.effort !== undefined ? effort : prevRoute?.effort ?? 'default',
        };
        cfg.botVoiceRoutes[agentId] = nextRoute;
        return { config: cfg, result: nextRoute };
      });

      const revision = String(mutated.revision);
      deps.hotReloadConfig?.('models', agentId);
      deps.bus.publish('model-config', {
        revision,
        updatedAt: mutated.updatedAt,
        changedAgentId: agentId,
        scope: 'models',
      });
      sendJson(res, 200, {
        ok: true,
        agentId,
        route: mutated.result,
        revision,
      });
      return true;
    }

    if (sub === '/review-model' && method === 'POST') {
      const rec = deps.db.getAgentRecord(agentId);
      if (!rec) throw notFound(`agent not found: ${agentId}`);
      if (rec.ownerUserId !== auth.user.id && auth.user.role !== 'admin') {
        throw forbidden('cannot configure review model for another user bot');
      }
      const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
      if (!('profileId' in body)) {
        throw badRequest('profileId is required (string or null)');
      }
      const profileId =
        body.profileId === null
          ? null
          : typeof body.profileId === 'string'
            ? body.profileId.trim()
            : undefined;
      if (profileId === undefined || profileId === '') {
        throw badRequest('profileId must be a non-empty string or null');
      }
      let effort: EffortLevel = 'default';
      if (body.effort !== undefined) {
        const parsedEffort = EffortLevelSchema.safeParse(body.effort);
        if (!parsedEffort.success) {
          throw badRequest(`invalid effort level: ${String(body.effort)}`);
        }
        effort = parsedEffort.data;
      }
      const mutated = deps.db.mutateModelConfig<ScenarioRoute | null>((cfg) => {
        if (profileId !== null && !cfg.profiles.some((p) => p.id === profileId)) {
          throw badRequest(`unknown profileId: ${profileId}`);
        }
        if (auth.user.role !== 'admin') {
          const quota = deps.db.getUserQuota(auth.user.id);
          if (!quota.enabled) {
            throw forbidden('account model usage is disabled by administrator');
          }
          if (profileId !== null) {
            const prof = cfg.profiles.find((p) => p.id === profileId);
            if (prof) {
              if (quota.allowedProfileIds && quota.allowedProfileIds.length > 0 && !quota.allowedProfileIds.includes(profileId)) {
                throw forbidden(`model profile "${profileId}" is not permitted for this account`);
              }
              if (quota.allowedProviderIds && quota.allowedProviderIds.length > 0 && !quota.allowedProviderIds.includes(prof.providerId)) {
                throw forbidden(`model provider "${prof.providerId}" is not permitted for this account`);
              }
            }
          }
        }
        cfg.botReviewRoutes = cfg.botReviewRoutes ?? {};
        if (profileId === null) {
          delete cfg.botReviewRoutes[agentId];
          return { config: cfg, result: null };
        }
        const prevRoute = cfg.botReviewRoutes[agentId];
        const nextRoute: ScenarioRoute = {
          profileId,
          effort: body.effort !== undefined ? effort : prevRoute?.effort ?? 'default',
        };
        cfg.botReviewRoutes[agentId] = nextRoute;
        return { config: cfg, result: nextRoute };
      });
      const revision = String(mutated.revision);
      deps.hotReloadConfig?.('models', agentId);
      deps.bus.publish('model-config', {
        revision,
        updatedAt: mutated.updatedAt,
        changedAgentId: agentId,
        scope: 'models',
      });
      sendJson(res, 200, { ok: true, agentId, route: mutated.result, revision });
      return true;
    }

    if (sub === '/memory') {
      if (method === 'GET') {
        const mem = await deps.db.getAgentMemoryAsync(agentId);
        const items = deps.db.listMemoryItems({
          owners: [{ scope: 'agent', ownerId: agentId }],
          status: 'all',
          limit: 200,
        });
        const cursor = deps.db.getMemoryExtractionCursor(agentId);
        const activeCount = items.filter((i) => i.status === 'active').length;
        const archivedCount = items.filter((i) => i.status === 'archived' || i.status === 'superseded').length;
        const budget = deps.kernel.memoryEngine.getScopeBudgetStatus('agent', agentId, mem.content);
        const policy = deps.db.getAgentMemoryPolicy(agentId);
        const pubCfg = deps.db.getMemoryConfigPublic();
        sendJson(res, 200, {
          ok: true,
          agentId,
          content: mem.content,
          entries: items,
          activeCount,
          archivedCount,
          budgetChars: budget.budgetChars,
          usedChars: budget.usedChars,
          usagePct: budget.usagePct,
          learnEnabled: policy.learnEnabled,
          policy,
          externalProviderKind: pubCfg.externalProvider.provider,
          externalProviderLabel: deps.kernel.memoryManager.getActiveProviderLabel(pubCfg.externalProvider),
          lastExtractedAtMs: cursor.lastExtractedAtMs || null,
          lastDreamAtMs: cursor.lastDreamAtMs || null,
          updatedAtMs: mem.updatedAtMs,
        });
        return true;
      }
      if (method === 'PUT' || method === 'POST' || method === 'PATCH') {
        const body = (await readJson(req, 512 * 1024)) as Record<string, unknown>;
        const content = typeof body.content === 'string' ? body.content : typeof body.memory === 'string' ? body.memory : null;
        if (content === null) throw badRequest('content must be a string');
        let nextContent = content;
        if (content.trim()) {
          let vaultPlaintexts: string[] = [];
          try {
            vaultPlaintexts = getDecryptedEnvForAgent(deps.db, auth.user.id, agentId).plaintexts;
          } catch {
            vaultPlaintexts = [];
          }
          const verdict = evaluateMemoryWrite({
            content,
            source: 'manual',
            vaultPlaintexts,
            enforceAntiPoisoning: false,
          });
          if (!verdict.allowed) {
            sendJson(res, 400, { ok: false, error: verdict.code ?? 'rejected', reason: verdict.reason, hint: verdict.hint });
            return true;
          }
          nextContent = verdict.sanitizedContent;
        }
        const saved = await deps.db.setAgentMemoryAsync(agentId, nextContent);
        const diff = deps.kernel.memoryEngine.reconcileMarkdownToItems('agent', agentId, nextContent, 'manual');
        void deps.kernel.memoryManager?.syncLocalMemoryDelta({
          agentId,
          userId: auth.user.id,
          scope: 'agent',
          forgotten: diff.archivedItems.map((i) => ({ itemId: i.id, content: i.content })),
          retained: diff.retainedItems.map(toExternalRetainItem),
        });
        deps.db.clearPromptBaselines(agentId);
        deps.kernel?.invalidateSentPrefixState?.(agentId);
        deps.bus.publish('memory-updated', { agentId, userId: auth.user.id, scope: 'agent', action: 'replace' }, { ownerUserId: auth.user.id, agentId });
        const items = deps.db.listMemoryItems({
          owners: [{ scope: 'agent', ownerId: agentId }],
          status: 'all',
          limit: 200,
        });
        const cursor = deps.db.getMemoryExtractionCursor(agentId);
        const budget = deps.kernel.memoryEngine.getScopeBudgetStatus('agent', agentId, saved.content);
        const policy = deps.db.getAgentMemoryPolicy(agentId);
        const pubCfg = deps.db.getMemoryConfigPublic();
        sendJson(res, 200, {
          ok: true,
          agentId,
          content: saved.content,
          entries: items,
          activeCount: items.filter((i) => i.status === 'active').length,
          archivedCount: items.filter((i) => i.status === 'archived' || i.status === 'superseded').length,
          budgetChars: budget.budgetChars,
          usedChars: budget.usedChars,
          usagePct: budget.usagePct,
          learnEnabled: policy.learnEnabled,
          policy,
          externalProviderKind: pubCfg.externalProvider.provider,
          externalProviderLabel: deps.kernel.memoryManager.getActiveProviderLabel(pubCfg.externalProvider),
          lastExtractedAtMs: cursor.lastExtractedAtMs || null,
          lastDreamAtMs: cursor.lastDreamAtMs || null,
          updatedAtMs: saved.updatedAtMs,
        });
        return true;
      }
    }

    if (sub === '/memory/extract' && method === 'POST') {
      const result = await deps.kernel.memoryExtractor.extractIncrementalForAgent(agentId, {
        force: true,
        source: 'manual_extract',
      });
      sendJson(res, 200, result);
      return true;
    }

    if (sub === '/memory/settings' && (method === 'PATCH' || method === 'PUT')) {
      const body = (await readJson(req, 16 * 1024)) as Record<string, unknown>;
      const patch: Partial<{ learnEnabled: boolean; sharedMemoryAccess: 'read_write' | 'read_only' | 'disabled'; externalProviderEnabled: boolean }> = {};
      if (body.learnEnabled !== undefined) {
        if (typeof body.learnEnabled !== 'boolean') throw badRequest('learnEnabled must be a boolean');
        patch.learnEnabled = body.learnEnabled;
      }
      if (body.sharedMemoryAccess !== undefined) {
        if (body.sharedMemoryAccess !== 'read_write' && body.sharedMemoryAccess !== 'read_only' && body.sharedMemoryAccess !== 'disabled') {
          throw badRequest('sharedMemoryAccess must be read_write, read_only, or disabled');
        }
        patch.sharedMemoryAccess = body.sharedMemoryAccess;
      }
      if (body.externalProviderEnabled !== undefined) {
        if (typeof body.externalProviderEnabled !== 'boolean') throw badRequest('externalProviderEnabled must be a boolean');
        patch.externalProviderEnabled = body.externalProviderEnabled;
      }
      if (Object.keys(patch).length === 0) {
        throw badRequest('at least one memory setting field is required');
      }
      const policy = deps.db.setAgentMemoryPolicy(agentId, patch);
      if (patch.sharedMemoryAccess !== undefined) {
        deps.db.clearPromptBaselines(agentId);
        deps.kernel?.invalidateSentPrefixState?.(agentId);
      }
      deps.bus.publish('memory-updated', { agentId, userId: auth.user.id, scope: 'agent', action: 'policy' }, { ownerUserId: auth.user.id, agentId });
      sendJson(res, 200, { ok: true, agentId, learnEnabled: policy.learnEnabled, policy });
      return true;
    }

    if (!sub && method === 'GET') {
      const slim = req.headers['x-sand-slim-avatars'] === '1';
      const agent = await deps.db.toAgentSummaryAsync(rec, slim);
      sendJson(res, 200, { ok: true, agent });
      return true;
    }

    if (!sub && method === 'PATCH') {
      const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
      const patch: Partial<AgentRecord> = {};
      if (typeof body.name === 'string' && body.name.trim()) patch.name = body.name.trim();
      if (typeof body.title === 'string') patch.title = body.title;
      if (typeof body.description === 'string') patch.description = body.description;
      if (typeof body.instructions === 'string') patch.instructions = body.instructions;
      if (typeof body.avatarShape === 'string') patch.avatarShape = body.avatarShape;
      if (typeof body.avatarColor === 'string') patch.avatarColor = body.avatarColor;
      if (typeof body.avatarStyle === 'string') patch.avatarStyle = normalizeAvatarStyle(body.avatarStyle);
      const updated = deps.db.updateAgentFields(agentId, patch)!;
      const summary = await deps.db.toAgentSummaryAsync(updated, false);
      deps.bus.publish('agent-upserted', { activeAgentId: agentId, agent: summary }, { ownerUserId: updated.ownerUserId, agentId });
      sendJson(res, 200, { ok: true, agent: summary });
      return true;
    }

    if (sub === '/tool-permissions') {
      if (method === 'GET') {
        sendJson(res, 200, deps.connectors.getBotToolPermissions(agentId));
        return true;
      }
      if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
        const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
        const patch = body as Parameters<ConnectorsManager['setBotToolPermissions']>[1];
        assertCallerCanSetBotToolPermissions(deps.db, auth.user.role, patch);
        sendJson(
          res,
          200,
          deps.connectors.setBotToolPermissions(agentId, patch),
        );
        return true;
      }
    }

    if (sub === '/diagnostic-grant' || sub === '/diagnostic-grant/revoke') {
      throw forbidden('Admin permission required to access or manage diagnostic grants');
    }

    if (sub === '/draft') {
      const draftScope = `draft:${auth.user.id}:${agentId}`;
      if (method === 'GET') {
        const draft = deps.db.getJsonScope<{ text?: string; replyTo?: string | null; updatedAtMs?: number }>(
          draftScope,
          { text: '', replyTo: null, updatedAtMs: 0 },
        );
        sendJson(res, 200, {
          ok: true,
          agentId,
          text: draft.text ?? '',
          replyTo: draft.replyTo ?? null,
          updatedAtMs: draft.updatedAtMs ?? 0,
        });
        return true;
      }
      if (method === 'PUT') {
        const body = (await readJson(req, 128 * 1024)) as Record<string, unknown>;
        if (typeof body.text !== 'string') {
          throw badRequest('text must be a string');
        }
        if (Buffer.byteLength(body.text, 'utf8') > 64 * 1024) {
          throw badRequest('draft text exceeds 64 KB');
        }
        if (body.replyTo !== undefined && body.replyTo !== null && typeof body.replyTo !== 'string') {
          throw badRequest('replyTo must be a string or null');
        }
        const replyTo =
          typeof body.replyTo === 'string' && body.replyTo.trim()
            ? body.replyTo.trim().slice(0, 256)
            : null;
        const draft = {
          agentId,
          text: body.text,
          replyTo,
          updatedAtMs: Date.now(),
        };
        deps.db.setJsonScope(draftScope, draft);
        sendJson(res, 200, { ok: true, draft });
        return true;
      }
      if (method === 'DELETE') {
        deps.db.setJsonScope(draftScope, {
          agentId,
          text: '',
          replyTo: null,
          updatedAtMs: Date.now(),
        });
        sendJson(res, 200, { ok: true, agentId });
        return true;
      }
    }

    if (sub === '/voice-nudge' && method === 'POST') {
      if (rec.isGroup) {
        throw badRequest('Voice nudge is only supported for individual bots');
      }
      const body = (await readJson(req, 16 * 1024)) as Record<string, unknown>;
      const rawReason = typeof body.reason === 'string' ? body.reason.trim() : 'nudge';
      if (rawReason.length > 120) {
        throw badRequest('reason must be at most 120 characters');
      }
      const reason = rawReason || 'nudge';
      let label: string | undefined;
      if (body.label !== undefined) {
        if (typeof body.label !== 'string') throw badRequest('label must be a string');
        const trimmedLabel = body.label.trim();
        if (trimmedLabel.length > 120) throw badRequest('label must be at most 120 characters');
        if (trimmedLabel) label = trimmedLabel;
      }
      let callId: string | undefined;
      if (body.callId !== undefined) {
        if (typeof body.callId !== 'string') throw badRequest('callId must be a string');
        const trimmedCallId = body.callId.trim();
        if (trimmedCallId.length > 128) throw badRequest('callId must be at most 128 characters');
        if (trimmedCallId) callId = trimmedCallId;
      }
      deps.bus.publish(
        'voice-call-nudge',
        {
          agentId,
          ...(callId ? { callId } : {}),
          reason,
          ...(label ? { label } : {}),
        },
        { ownerUserId: auth.user.id, agentId },
      );
      sendJson(res, 200, {
        ok: true,
        agentId,
        reason,
        ...(label ? { label } : {}),
        ...(callId ? { callId } : {}),
      });
      return true;
    }

    if (sub === '/proactive-call' && method === 'POST') {
      if (rec.isGroup) {
        throw badRequest('Proactive voice calls are only supported for individual bots');
      }
      const body = (await readJson(req, 16 * 1024)) as Record<string, unknown>;
      const isTest = body.test === true;
      if (!isTest && !resolveEffectiveProactiveCallEnabled(deps.db, agentId, auth.user.id)) {
        throw new HttpError(403, 'Proactive Bot calls are disabled in settings');
      }
      const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : undefined;
      const openingLine =
        typeof body.openingLine === 'string' && body.openingLine.trim()
          ? body.openingLine.trim()
          : undefined;
      const urgent = body.urgent === true;
      const result = deps.voice.initiateIncomingCall({
        agentId,
        userId: auth.user.id,
        reason: reason ?? (isTest ? `${rec.name} 正在向你发起测试通话` : undefined),
        openingLine: openingLine ?? (isTest ? `你好，我是 ${rec.name}，这是一次主动来电测试，有什么我可以帮你的吗？` : undefined),
        urgent,
      });
      if (!result.ok) {
        throw new HttpError(result.status, result.error);
      }
      sendJson(res, 200, { ok: true, call: result.call });
      return true;
    }

    if (sub === '/proactive') {
      if (method === 'GET') {
        const cfg = readProactiveBotRow(deps.db, agentId);
        sendJson(res, 200, {
          ok: true,
          config: cfg ?? {
            agentId,
            enabled: false,
            mode: 'inherit',
            styleOverride: 'auto',
            proactiveCallMode: 'inherit',
            cooldownMinutes: 60,
            quietHours: { mode: 'inherit', enabled: true },
            customHint: '',
            topics: [],
            maxDailyMessages: 5,
          },
        });
        return true;
      }
      if (method === 'PUT' || method === 'PATCH') {
        const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
        const updated = upsertProactiveBotRow(deps.db, agentId, body);
        sendJson(res, 200, { ok: true, agentId, config: updated, updatedAtMs: updated.updatedAtMs });
        return true;
      }
    }

    if (sub === '/proactive/test' && method === 'POST') {
      const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
      const botCfg = readProactiveBotRow(deps.db, agentId, { includeDegradation: false });
      const persona = inferPersonaArchetype(rec, botCfg?.styleOverride !== 'auto' ? botCfg?.styleOverride : undefined);
      const rawPreview =
        (typeof body.promptHint === 'string' && body.promptHint.trim()) ||
        (typeof body.hint === 'string' && body.hint.trim()) ||
        (typeof body.prompt === 'string' && body.prompt.trim()) ||
        `Proactive test from ${rec.name}`;
      const preview = truncateUtf16Safe(rawPreview, PROACTIVE_HISTORY_PREVIEW_MAX_CHARS);
      const decision: 'sent' | 'silent' | 'superseded' = rec.isRunning ? 'superseded' : 'sent';
      const atMs = Date.now();
      const histKey = `proactive_history:${auth.user.id}`;
      const curHist = deps.db.getJsonScope<Record<string, unknown>[]>(histKey, []);
      curHist.unshift({
        agentId,
        botName: rec.name,
        trigger: 'manual',
        archetype: persona.archetype,
        decision,
        preview,
        manualTest: true,
        atMs,
      });
      deps.db.setJsonScope(histKey, curHist.slice(0, 100));
      if (decision === 'sent') {
        deps.rpc.internalLocalApplicationRpc('rokbot.proactive.trigger', { agentId, promptHint: rawPreview }, auth);
      }
      sendJson(res, 200, { ok: true, agentId, decision, preview, archetype: persona.archetype, atMs });
      return true;
    }
  }


  return false;
}
