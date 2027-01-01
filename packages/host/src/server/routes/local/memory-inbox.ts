import { evaluateMemoryWrite } from '../../../kernel/engine/memory-guard.js';
import { toExternalRetainItem } from '../../../kernel/engine/memory-manager.js';
import { getDecryptedEnvForAgent } from '../../../storage/vault.js';
import { badRequest, forbidden, notFound, readJson, sendJson } from '../../../util/http.js';
import type { LocalRouteContext } from './helpers.js';

function loadVaultPlaintexts(db: LocalRouteContext['deps']['db'], userId: string, agentId = ''): string[] {
  try {
    return getDecryptedEnvForAgent(db, userId, agentId).plaintexts;
  } catch {
    return [];
  }
}

function invalidateUserPromptBaselines(deps: LocalRouteContext['deps'], userId: string): void {
  deps.db.clearPromptBaselinesForUser(userId);
  for (const ag of deps.db.listOwnedAgentRecords?.(userId) ?? []) {
    deps.kernel?.invalidateSentPrefixState?.(ag.id);
  }
}

export async function handleLocalMemoryInboxRoutes(ctx: LocalRouteContext): Promise<boolean> {
  const { req, res, url, pathname, method, auth, deps } = ctx;

  /* ---------------------- Shared Memory & Prompt Settings ---------------------- */
  if (pathname === '/local/memory/providers' && method === 'GET') {
    const extCfg = deps.db.getMemoryConfigPublic().externalProvider;
    const providers = deps.kernel.memoryManager.listAvailableProviders({
      userId: auth.user.id,
      role: auth.user.role,
    });
    sendJson(res, 200, {
      ok: true,
      providers,
      activeKind: extCfg.provider,
      activeLabel: deps.kernel.memoryManager.getActiveProviderLabel(extCfg),
    });
    return true;
  }

  if (pathname === '/local/memory') {
    if (method === 'GET') {
      const mem = await deps.db.getUserMemoryAsync(auth.user.id);
      const items = deps.db.listMemoryItems({
        owners: [{ scope: 'user', ownerId: auth.user.id }],
        status: 'all',
        limit: 200,
      });
      const activeCount = items.filter((i) => i.status === 'active').length;
      const archivedCount = items.filter((i) => i.status === 'archived' || i.status === 'superseded').length;
      const pubCfg = deps.db.getMemoryConfigPublic();
      const budget = deps.kernel.memoryEngine.getScopeBudgetStatus('user', auth.user.id, mem.content);
      sendJson(res, 200, {
        ok: true,
        userId: auth.user.id,
        content: mem.content,
        entries: items,
        activeCount,
        archivedCount,
        budgetChars: budget.budgetChars,
        usedChars: budget.usedChars,
        usagePct: budget.usagePct,
        externalProviderKind: pubCfg.externalProvider.provider,
        externalProviderLabel: deps.kernel.memoryManager.getActiveProviderLabel(pubCfg.externalProvider),
        settings: {
          enabled: pubCfg.enabled,
          autoDreamEnabled: pubCfg.autoDreamEnabled,
          writeGuardEnabled: pubCfg.writeGuardEnabled,
          externalProviderKind: pubCfg.externalProvider.provider,
          externalProviderMode: pubCfg.externalProvider.mode,
          externalProviderLabel: deps.kernel.memoryManager.getActiveProviderLabel(pubCfg.externalProvider),
        },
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
        const vaultPlaintexts = loadVaultPlaintexts(deps.db, auth.user.id);
        const verdict = evaluateMemoryWrite({ content, source: 'manual', vaultPlaintexts, enforceAntiPoisoning: false });
        if (!verdict.allowed) {
          sendJson(res, 400, { ok: false, error: verdict.code ?? 'rejected', reason: verdict.reason, hint: verdict.hint });
          return true;
        }
        nextContent = verdict.sanitizedContent;
      }
      const saved = await deps.db.setUserMemoryAsync(auth.user.id, nextContent);
      const diff = deps.kernel.memoryEngine.reconcileMarkdownToItems('user', auth.user.id, nextContent, 'manual');
      void deps.kernel.memoryManager?.syncLocalMemoryDelta({
        userId: auth.user.id,
        scope: 'user',
        forgotten: diff.archivedItems.map((i) => ({ itemId: i.id, content: i.content })),
        retained: diff.retainedItems.map(toExternalRetainItem),
      });
      invalidateUserPromptBaselines(deps, auth.user.id);
      deps.bus.publish('memory-updated', { userId: auth.user.id, scope: 'user', action: 'replace' }, { ownerUserId: auth.user.id });
      const items = deps.db.listMemoryItems({
        owners: [{ scope: 'user', ownerId: auth.user.id }],
        status: 'all',
        limit: 200,
      });
      const budget = deps.kernel.memoryEngine.getScopeBudgetStatus('user', auth.user.id, saved.content);
      const pubCfg = deps.db.getMemoryConfigPublic();
      sendJson(res, 200, {
        ok: true,
        userId: auth.user.id,
        content: saved.content,
        entries: items,
        activeCount: items.filter((i) => i.status === 'active').length,
        archivedCount: items.filter((i) => i.status === 'archived' || i.status === 'superseded').length,
        budgetChars: budget.budgetChars,
        usedChars: budget.usedChars,
        usagePct: budget.usagePct,
        externalProviderKind: pubCfg.externalProvider.provider,
        externalProviderLabel: deps.kernel.memoryManager.getActiveProviderLabel(pubCfg.externalProvider),
        updatedAtMs: saved.updatedAtMs,
      });
      return true;
    }
  }

  if (pathname === '/local/memory/dream' && method === 'POST') {
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const agentId = typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : undefined;
    if (agentId) deps.auth.assertAgentAccess(auth, agentId);
    const result = await deps.kernel.memoryExtractor.runDreamConsolidation({
      agentId,
      userId: auth.user.id,
      force: body.force !== false,
    });
    sendJson(res, 200, result);
    return true;
  }

  if (pathname === '/local/memory/items') {
    if (method === 'GET') {
      const scopeParam = url.searchParams.get('scope');
      const agentId = url.searchParams.get('agentId');
      const statusParam = url.searchParams.get('status') ?? 'all';
      const categoryParam = url.searchParams.get('category') ?? undefined;
      const limit = Math.min(300, Math.max(1, Number(url.searchParams.get('limit') ?? 200) || 200));
      const owners: Array<{ scope: 'agent' | 'user'; ownerId: string }> = [];
      if (agentId) {
        deps.auth.assertAgentAccess(auth, agentId);
        if (scopeParam !== 'user') owners.push({ scope: 'agent', ownerId: agentId });
      }
      if (scopeParam !== 'agent' || !agentId) {
        owners.push({ scope: 'user', ownerId: auth.user.id });
      }
      const items = deps.db.listMemoryItems({
        owners,
        status: statusParam === 'active' || statusParam === 'archived' || statusParam === 'superseded' || statusParam === 'rejected'
          ? statusParam
          : 'all',
        category: categoryParam,
        limit,
      });
      sendJson(res, 200, { ok: true, items });
      return true;
    }
    if (method === 'POST') {
      const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
      const content = typeof body.content === 'string' ? body.content.trim() : '';
      if (!content) throw badRequest('content is required');
      const scope: 'agent' | 'user' = body.scope === 'user' ? 'user' : 'agent';
      const agentId = typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : '';
      if (scope === 'agent') {
        if (!agentId) throw badRequest('agentId is required for agent-scoped memory item');
        deps.auth.assertAgentAccess(auth, agentId);
      }
      const vaultPlaintexts = loadVaultPlaintexts(deps.db, auth.user.id, scope === 'agent' ? agentId : '');
      const rawTitle = typeof body.title === 'string' ? body.title : '';
      const verdict = evaluateMemoryWrite({
        content,
        title: rawTitle,
        source: 'manual',
        vaultPlaintexts,
        enforceAntiPoisoning: false,
      });
      if (!verdict.allowed) {
        sendJson(res, 400, { ok: false, error: verdict.code ?? 'rejected', reason: verdict.reason, hint: verdict.hint });
        return true;
      }
      const validCats = new Set(['profile', 'preference', 'feedback', 'project', 'fact', 'reference']);
      const category = typeof body.category === 'string' && validCats.has(body.category)
        ? (body.category as 'profile' | 'preference' | 'feedback' | 'project' | 'fact' | 'reference')
        : scope === 'user' ? 'preference' : 'fact';
      const ownerId = scope === 'user' ? auth.user.id : agentId;
      const item = deps.kernel.memoryEngine.upsertItem({
        scope,
        ownerId,
        category,
        title: verdict.sanitizedTitle,
        content: verdict.sanitizedContent,
        tags: Array.isArray(body.tags) ? body.tags.filter((t): t is string => typeof t === 'string') : [],
        importance: typeof body.importance === 'number' ? body.importance : 1.0,
        confidence: 1.0,
        pinned: Boolean(body.pinned),
        source: 'manual',
      });
      if (item) {
        deps.kernel.memoryEngine.materializeItemsToMarkdown(scope, ownerId, { added: item.content });
        void deps.kernel.memoryManager?.syncLocalMemoryDelta({
          agentId: scope === 'agent' ? ownerId : undefined,
          userId: auth.user.id,
          scope,
          retained: [toExternalRetainItem(item)],
        });
        deps.bus.publish(
          'memory-updated',
          { agentId: scope === 'agent' ? ownerId : undefined, userId: auth.user.id, scope, action: 'add' },
          { ownerUserId: auth.user.id, ...(scope === 'agent' ? { agentId: ownerId } : {}) },
        );
      }
      sendJson(res, 201, { ok: true, item });
      return true;
    }
  }

  const memItemMatch = /^\/local\/memory\/items\/([^/]+)$/.exec(pathname);
  if (memItemMatch) {
    const itemId = decodeURIComponent(memItemMatch[1]!);
    const existing = deps.db.getMemoryItemById(itemId);
    if (!existing) throw notFound(`memory item not found: ${itemId}`);
    if (existing.scope === 'user') {
      if (existing.ownerId !== auth.user.id && auth.user.role !== 'admin') throw forbidden('access denied');
    } else {
      deps.auth.assertAgentAccess(auth, existing.ownerId);
    }
    if (method === 'PATCH' || method === 'PUT') {
      const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
      let nextContent: string | undefined;
      if (typeof body.content === 'string' && body.content.trim()) {
        const vaultPlaintexts = loadVaultPlaintexts(
          deps.db,
          existing.scope === 'user' ? existing.ownerId : auth.user.id,
          existing.scope === 'agent' ? existing.ownerId : '',
        );
        const verdict = evaluateMemoryWrite({
          content: body.content,
          source: 'manual',
          vaultPlaintexts,
          enforceAntiPoisoning: false,
        });
        if (!verdict.allowed) {
          sendJson(res, 400, { ok: false, error: verdict.code ?? 'rejected', reason: verdict.reason, hint: verdict.hint });
          return true;
        }
        nextContent = verdict.sanitizedContent ?? body.content.trim();
      }
      const validCats = new Set(['profile', 'preference', 'feedback', 'project', 'fact', 'reference']);
      const validStatuses = new Set(['active', 'superseded', 'archived', 'rejected']);
      const updated = deps.db.updateMemoryItem(itemId, {
        ...(typeof body.title === 'string' ? { title: body.title } : {}),
        ...(nextContent ? { content: nextContent } : {}),
        ...(typeof body.category === 'string' && validCats.has(body.category)
          ? { category: body.category as 'profile' | 'preference' | 'feedback' | 'project' | 'fact' | 'reference' }
          : {}),
        ...(typeof body.status === 'string' && validStatuses.has(body.status)
          ? { status: body.status as 'active' | 'superseded' | 'archived' | 'rejected' }
          : {}),
        ...(Array.isArray(body.tags) ? { tags: body.tags.filter((t): t is string => typeof t === 'string') } : {}),
        ...(typeof body.importance === 'number' ? { importance: body.importance } : {}),
        ...(typeof body.pinned === 'boolean' ? { pinned: body.pinned } : {}),
      });
      if (updated) {
        const targetUserId = existing.scope === 'user' ? existing.ownerId : auth.user.id;
        const targetAgentId = existing.scope === 'agent' ? existing.ownerId : undefined;
        if (updated.status === 'archived' || updated.status === 'superseded' || updated.status === 'rejected') {
          deps.kernel.memoryEngine.materializeItemsToMarkdown(existing.scope, existing.ownerId, { removed: existing.content });
          void deps.kernel.memoryManager?.syncLocalMemoryDelta({
            agentId: targetAgentId,
            userId: targetUserId,
            scope: existing.scope,
            forgotten: [{ itemId: existing.id, content: existing.content }],
          });
        } else if (existing.status !== 'active' && updated.status === 'active') {
          deps.kernel.memoryEngine.materializeItemsToMarkdown(existing.scope, existing.ownerId, { added: updated.content });
          void deps.kernel.memoryManager?.syncLocalMemoryDelta({
            agentId: targetAgentId,
            userId: targetUserId,
            scope: existing.scope,
            ...(nextContent && nextContent !== existing.content
              ? { forgotten: [{ itemId: existing.id, content: existing.content }] }
              : {}),
            retained: [toExternalRetainItem(updated)],
          });
        } else if (nextContent && nextContent !== existing.content) {
          deps.kernel.memoryEngine.materializeItemsToMarkdown(existing.scope, existing.ownerId, {
            replaced: { oldContent: existing.content, newContent: updated.content },
          });
          void deps.kernel.memoryManager?.syncLocalMemoryDelta({
            agentId: targetAgentId,
            userId: targetUserId,
            scope: existing.scope,
            forgotten: [{ itemId: existing.id, content: existing.content }],
            retained: [toExternalRetainItem(updated)],
          });
        }
        if (existing.scope === 'user') invalidateUserPromptBaselines(deps, existing.ownerId);
        else {
          deps.db.clearPromptBaselines(existing.ownerId);
          deps.kernel?.invalidateSentPrefixState?.(existing.ownerId);
        }
        deps.bus.publish(
          'memory-updated',
          { agentId: existing.scope === 'agent' ? existing.ownerId : undefined, userId: auth.user.id, scope: existing.scope, action: 'update' },
          { ownerUserId: auth.user.id, ...(existing.scope === 'agent' ? { agentId: existing.ownerId } : {}) },
        );
      }
      sendJson(res, 200, { ok: true, item: updated });
      return true;
    }
    if (method === 'DELETE') {
      deps.db.deleteMemoryItem(itemId);
      deps.kernel.memoryEngine.materializeItemsToMarkdown(existing.scope, existing.ownerId, { removed: existing.content });
      if (existing.scope === 'user') invalidateUserPromptBaselines(deps, existing.ownerId);
      else {
        deps.db.clearPromptBaselines(existing.ownerId);
        deps.kernel?.invalidateSentPrefixState?.(existing.ownerId);
      }
      void deps.kernel.memoryManager.propagateForget({
        agentId: existing.scope === 'agent' ? existing.ownerId : undefined,
        userId: auth.user.id,
        scope: existing.scope,
        itemId: existing.id,
        content: existing.content,
      });
      deps.bus.publish(
        'memory-updated',
        { agentId: existing.scope === 'agent' ? existing.ownerId : undefined, userId: auth.user.id, scope: existing.scope, action: 'delete' },
        { ownerUserId: auth.user.id, ...(existing.scope === 'agent' ? { agentId: existing.ownerId } : {}) },
      );
      sendJson(res, 200, { ok: true, id: itemId });
      return true;
    }
  }

  if (pathname === '/local/prompts' && method === 'GET') {
    const store = deps.kernel.prompts.settingsStore;
    sendJson(res, 200, { ok: true, locale: store.getLocale(), prompts: store.list() });
    return true;
  }

  if (pathname === '/local/prompts/locale' && method === 'PUT') {
    if (auth.user.role !== 'admin' && !auth.hasAdminStepUp) {
      throw forbidden('admin authorization required');
    }
    const body = (await readJson(req, 16 * 1024)) as Record<string, unknown>;
    const raw = typeof body.locale === 'string' ? body.locale.trim().toLowerCase() : '';
    if (raw !== 'en' && raw !== 'zh') {
      throw badRequest('locale must be en or zh');
    }
    const store = deps.kernel.prompts.settingsStore;
    const saved = store.setLocale(raw);
    sendJson(res, 200, { ok: true, locale: saved.locale, prompts: store.list() });
    return true;
  }

  const promptItemMatch = /^\/local\/prompts\/([^/]+)$/.exec(pathname);
  if (promptItemMatch) {
    const id = decodeURIComponent(promptItemMatch[1]!);
    if (method === 'GET') {
      const includePresets = url.searchParams.get('includePresets') === '1';
      sendJson(res, 200, { ok: true, ...deps.kernel.prompts.settingsStore.get(id, { includePresets }) });
      return true;
    }
    if (method === 'PUT') {
      if (auth.user.role !== 'admin' && !auth.hasAdminStepUp) {
        throw forbidden('admin authorization required');
      }
      const body = (await readJson(req, 256 * 1024)) as Record<string, unknown>;
      const saved = deps.kernel.prompts.settingsStore.save(id, body);
      sendJson(res, 200, { ok: true, ...saved });
      return true;
    }
  }

  /* ---------------------- Activity Inbox ---------------------- */
  if (pathname === '/local/activity-inbox' && method === 'GET') {
    const rawStatus = url.searchParams.get('status')?.trim() || undefined;
    if (
      rawStatus !== undefined &&
      rawStatus !== 'unread' &&
      rawStatus !== 'read' &&
      rawStatus !== 'resolved' &&
      rawStatus !== 'unresolved'
    ) {
      throw badRequest(`invalid activity status filter: ${rawStatus}`);
    }
    const agentId = url.searchParams.get('agentId')?.trim() || undefined;
    if (agentId) {
      deps.auth.assertAgentAccess(auth, agentId);
    }
    const rawLimit = url.searchParams.get('limit');
    const limit = rawLimit ? Math.max(1, Math.min(200, Number(rawLimit) || 50)) : 50;
    const items = deps.db.listActivityInbox(auth.user.id, { status: rawStatus, agentId, limit });
    let unreadCount: number;
    if (rawStatus === 'unread' && !agentId && items.length < limit) {
      unreadCount = items.length;
    } else if (rawStatus === undefined && !agentId && items.length < limit) {
      unreadCount = items.filter((item) => item.status === 'unread').length;
    } else {
      const row = deps.db.db
        .prepare("SELECT COUNT(*) AS cnt FROM activity_inbox WHERE user_id = ? AND status = 'unread'")
        .get(auth.user.id) as { cnt?: number } | undefined;
      unreadCount = Number(row?.cnt ?? 0);
    }
    sendJson(res, 200, { ok: true, items, unreadCount });
    return true;
  }

  if (pathname === '/local/activity-inbox/read-all' && method === 'POST') {
    const updated = deps.db.markActivityRead(auth.user.id);
    if (updated > 0) {
      deps.bus.publish(
        'activity-inbox',
        { action: 'read-all' },
        { ownerUserId: auth.user.id },
      );
    }
    sendJson(res, 200, { ok: true, updated });
    return true;
  }

  const activityStateMatch = /^\/local\/activity-inbox\/([^/]+)\/state$/.exec(pathname);
  if (activityStateMatch && method === 'POST') {
    const itemId = decodeURIComponent(activityStateMatch[1]!);
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const rawState = typeof body.state === 'string' ? body.state.trim() : '';
    if (rawState !== 'unread' && rawState !== 'read' && rawState !== 'resolved') {
      throw badRequest('state must be unread, read, or resolved');
    }
    const resolution = typeof body.resolution === 'string' ? body.resolution.trim().slice(0, 500) : undefined;
    const item = deps.db.setActivityItemState(auth.user.id, itemId, rawState, resolution);
    if (!item) {
      throw notFound(`activity item not found: ${itemId}`);
    }
    deps.bus.publish(
      'activity-inbox',
      { action: 'updated', itemId: item.id, agentId: item.agentId },
      { ownerUserId: auth.user.id, ...(item.agentId ? { agentId: item.agentId } : {}) },
    );
    sendJson(res, 200, { ok: true, item });
    return true;
  }


  return false;
}
