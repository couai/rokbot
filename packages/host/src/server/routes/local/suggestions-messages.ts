
import { isEntryDeletable } from '@rokbot/protocol';

import { isUserVoiceHabitCandidate } from '../../../kernel/kernel.js';
import { stripThinkTagBlocks } from '../../../kernel/providers/think-tag-filter.js';

import { badRequest, HttpError, notFound, readJson, sendJson } from '../../../util/http.js';
import { sha256Hex, uuid } from '../../../util/ids.js';

import { enforceMemberMediaQuota, suggestionsMemoryCache, sanitizeUserVoiceText, getUserSuggestionsSettings, buildSmartSuggestions, buildSmartCompletion, normalizeDeletableText, type LocalRouteContext } from './helpers.js';

export async function handleLocalSuggestionsMessagesRoutes(ctx: LocalRouteContext): Promise<boolean> {
  const { req, res, url, pathname, method, auth, deps } = ctx;

  /* ------------------------- 10-21. Suggestions ------------------------- */
  if (pathname === '/local/suggestions' && method === 'POST') {
    enforceMemberMediaQuota(deps.db, auth, 'suggestions');
    const body = (await readJson(req, 128 * 1024)) as Record<string, unknown>;
    const agentId = String(body.agentId ?? '');
    const agentRec = agentId ? deps.auth.assertAgentAccess(auth, agentId) : null;
    const requestId = typeof body.requestId === 'string' ? body.requestId : uuid();
    const lang = typeof body.locale === 'string' && body.locale.trim() ? body.locale.trim() : 'en';
    const quotes = Array.isArray(body.quotes) ? body.quotes.map(String).filter(Boolean).slice(0, 8) : [];
    const cfg = getUserSuggestionsSettings(deps.db, auth.user.id);
    const phrases = cfg.quickPhrases;

    // Extract recent transcript context + lastEntryId for cache key
    const tail = agentId ? deps.db.getTranscriptTail(agentId, undefined, 12).entries : [];
    const lastEntryId =
      (typeof body.lastEntryId === 'string' && body.lastEntryId.trim()) ||
      (tail.length > 0 ? String(tail[tail.length - 1]?.id ?? '') : '');
    const lastContextText = tail
      .slice(-4)
      .map((e) => {
        if (e.kind === 'message') return String((e as { content?: string }).content ?? '');
        if (e.kind === 'send-message') {
          const m = (e as { message?: Record<string, unknown> }).message;
          return String(m?.content ?? m?.text ?? '');
        }
        return '';
      })
      .filter(Boolean)
      .join(' ');
    const quoteHash = sha256Hex(quotes.join('\0')).slice(0, 12);
    const cacheKey = `${auth.user.id}:${agentId}:${lastEntryId}:${quoteHash}:${lang}`;

    if (body.prefetch === true) {
      if (cfg.enabled && cfg.aiEnabled && !(agentRec?.isRunning || agentRec?.isComposingMessage)) {
        const computed = buildSmartSuggestions(lang, agentRec, lastContextText, quotes);
        suggestionsMemoryCache.set(cacheKey, { expiresAtMs: Date.now() + 5 * 60_000, aiSuggestions: computed });
        if (!deps.router.isDemoForced() && deps.router.hasRealConfiguredKey()) {
          void (async () => {
            try {
              let raw = '';
              for await (const { event } of deps.router.streamWithFallback(
                agentId || 'main',
                {
                  messages: [
                    {
                      role: 'system',
                      content: `Generate 3 concise next-turn reply suggestions written in the USER's voice (what the user might type next, NOT assistant offers). Language: ${lang}. Return ONLY a JSON array of 3 strings.`,
                    },
                    { role: 'user', content: `Recent context:\n${lastContextText || '(new conversation)'}\nQuotes: ${quotes.join('; ')}` },
                  ],
                  signal: AbortSignal.timeout(4000),
                },
                'suggestions',
              )) {
                if (event.type === 'discard-prefix-as-reasoning') raw = '';
                else if (event.type === 'text') raw += event.delta;
              }
              const m = /\[[\s\S]*\]/.exec(stripThinkTagBlocks(raw));
              if (m) {
                const arr = JSON.parse(m[0]) as unknown[];
                const cleaned = arr.map((x) => sanitizeUserVoiceText(String(x ?? ''))).filter(Boolean).slice(0, 3);
                if (cleaned.length > 0) {
                  suggestionsMemoryCache.set(cacheKey, { expiresAtMs: Date.now() + 5 * 60_000, aiSuggestions: cleaned });
                }
              }
            } catch {
              // ignore background prefetch errors
            }
          })();
        }
      }
      sendJson(res, 202, { accepted: true, agentId, requestId });
      return true;
    }

    const habits = cfg.learningEnabled ? deps.db.listSuggestionHabits(auth.user.id, agentId || undefined, 60) : [];
    const frequentSuggestions = cfg.learningEnabled
      ? habits
          .filter((h) => h.sendCount + h.tapCount > h.dismissCount)
          .map((h) => h.text)
          .slice(0, 5)
      : [];
    const completionCandidates = cfg.learningEnabled ? habits.map((h) => h.text).slice(0, 60) : [];

    const isBusy = Boolean(agentRec && (agentRec.isRunning || agentRec.isComposingMessage));
    let aiSuggestions: string[] = [];
    let source = 'disabled';
    let cached = false;

    if (!cfg.enabled) {
      source = 'disabled';
    } else if (isBusy) {
      source = 'busy';
    } else if (cfg.aiEnabled) {
      const hit = suggestionsMemoryCache.get(cacheKey);
      if (hit && hit.expiresAtMs > Date.now()) {
        aiSuggestions = hit.aiSuggestions;
        cached = true;
      } else {
        if (!deps.router.isDemoForced() && deps.router.hasRealConfiguredKey()) {
          try {
            let raw = '';
            for await (const { event } of deps.router.streamWithFallback(
              agentId || 'main',
              {
                messages: [
                  {
                    role: 'system',
                    content: `Generate 3 concise next-turn reply suggestions written in the USER's voice (what the user might type next, NOT assistant offers). Language: ${lang}. Return ONLY a JSON array of 3 strings.`,
                  },
                  { role: 'user', content: `Recent context:\n${lastContextText || '(new conversation)'}\nQuotes: ${quotes.join('; ')}` },
                ],
                signal: AbortSignal.timeout(4000),
              },
              'suggestions',
            )) {
              if (event.type === 'discard-prefix-as-reasoning') raw = '';
              else if (event.type === 'text') raw += event.delta;
            }
            const m = /\[[\s\S]*\]/.exec(stripThinkTagBlocks(raw));
            if (m) {
              const arr = JSON.parse(m[0]) as unknown[];
              aiSuggestions = arr.map((x) => sanitizeUserVoiceText(String(x ?? ''))).filter(Boolean).slice(0, 3);
            }
          } catch {
            aiSuggestions = [];
          }
        }
        if (aiSuggestions.length === 0) {
          aiSuggestions = buildSmartSuggestions(lang, agentRec, lastContextText, quotes);
        }
        suggestionsMemoryCache.set(cacheKey, { expiresAtMs: Date.now() + 5 * 60_000, aiSuggestions });
      }
      source = 'model';
    } else {
      source = 'phrases-only';
    }

    const items = [
      ...phrases.map((p) => ({ type: 'phrase' as const, id: p.id, text: p.text })),
      ...frequentSuggestions.map((t) => ({ type: 'frequent' as const, text: t })),
      ...aiSuggestions.map((t) => ({ type: 'ai' as const, text: t })),
    ];

    sendJson(res, 200, {
      enabled: cfg.enabled,
      aiEnabled: cfg.aiEnabled,
      quickPhrases: phrases,
      aiSuggestions,
      frequentSuggestions,
      completionCandidates,
      learningEnabled: cfg.learningEnabled,
      localCompletionEnabled: cfg.localCompletionEnabled,
      suggestions: items.map((i) => i.text),
      items,
      source,
      cached,
      lang,
      agentId,
      requestId,
      historyId: uuid(),
    });
    return true;
  }

  if (pathname === '/local/suggestions/complete' && method === 'POST') {
    enforceMemberMediaQuota(deps.db, auth, 'suggestions');
    const ac = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) ac.abort();
    };
    res.once('close', onClose);
    try {
      const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
      const agentId = typeof body.agentId === 'string' ? body.agentId : '';
      if (agentId) deps.auth.assertAgentAccess(auth, agentId);
      const text = String(body.text ?? '');
      const lang = typeof body.locale === 'string' && body.locale.trim() ? body.locale.trim() : 'en';
      const cfg = getUserSuggestionsSettings(deps.db, auth.user.id);

      if (!cfg.enabled || !cfg.completionEnabled) {
        sendJson(res, 200, {
          enabled: false,
          text,
          completion: '',
          source: 'disabled',
          cached: false,
          lang,
        });
        return true;
      }

      if (text.trim().length < 2) {
        sendJson(res, 200, {
          enabled: true,
          text,
          completion: '',
          source: 'too-short',
          cached: false,
          lang,
        });
        return true;
      }

      if (ac.signal.aborted) return true;

      const habits = cfg.learningEnabled ? deps.db.listSuggestionHabits(auth.user.id, agentId || undefined, 60) : [];
      const habitTexts = habits.map((h) => h.text);
      let completion = '';
      let source = '';
      if (cfg.localCompletionEnabled) {
        const lower = text.trim().toLowerCase();
        for (const h of habitTexts) {
          if (h.toLowerCase().startsWith(lower) && h.length > text.trim().length) {
            const suffix = h.slice(text.trim().length);
            if (suffix.trim()) {
              completion = suffix;
              source = 'habit';
              break;
            }
          }
        }
      }
      if (!completion && !deps.router.isDemoForced() && deps.router.hasRealConfiguredKey()) {
        try {
          let raw = '';
          const sig = AbortSignal.any([ac.signal, AbortSignal.timeout(4000)]);
          for await (const { event } of deps.router.streamWithFallback(
            agentId || 'main',
            {
              messages: [
                {
                  role: 'system',
                  content: `Complete the user's partial message draft in the user's voice (${lang}). Output ONLY the short continuation suffix to append directly after their text (no quotes, no explanation).`,
                },
                { role: 'user', content: text },
              ],
              signal: sig,
            },
            'suggestions',
          )) {
            if (event.type === 'discard-prefix-as-reasoning') raw = '';
            else if (event.type === 'text') raw += event.delta;
          }
          const suffix = stripThinkTagBlocks(raw).replace(/[\r\n]+/g, ' ').slice(0, 80);
          if (suffix.trim() && isUserVoiceHabitCandidate(text.trim() + suffix)) {
            completion = suffix;
            source = 'model';
          }
        } catch {
          completion = '';
        }
      }
      if (!completion) {
        const fb = buildSmartCompletion(text, lang, habitTexts, cfg.localCompletionEnabled);
        completion = fb.completion;
        source = fb.source;
      }
      sendJson(res, 200, {
        enabled: true,
        text,
        completion,
        source,
        cached: false,
        lang,
      });
      return true;
    } finally {
      res.off('close', onClose);
    }
  }

  if (pathname === '/local/suggestions/settings' && (method === 'GET' || method === 'PUT')) {
    const scope = `suggestions:${auth.user.id}`;
    const cur = getUserSuggestionsSettings(deps.db, auth.user.id);
    if (method === 'GET') {
      sendJson(res, 200, cur);
      return true;
    }
    const patch = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const next = { ...cur };
    if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
    if (typeof patch.aiEnabled === 'boolean') next.aiEnabled = patch.aiEnabled;
    if (typeof patch.completionEnabled === 'boolean') next.completionEnabled = patch.completionEnabled;
    if (typeof patch.learningEnabled === 'boolean') next.learningEnabled = patch.learningEnabled;
    if (typeof patch.localCompletionEnabled === 'boolean') next.localCompletionEnabled = patch.localCompletionEnabled;
    if (patch.quickPhrases !== undefined) {
      if (!Array.isArray(patch.quickPhrases)) throw badRequest('quickPhrases must be an array');
      if (patch.quickPhrases.length > 50) throw badRequest('quickPhrases max count is 50');
      const seenTexts = new Set<string>();
      const cleaned: { id: string; text: string }[] = [];
      for (const item of patch.quickPhrases) {
        if (!item || typeof item !== 'object') continue;
        const p = item as Record<string, unknown>;
        const text = typeof p.text === 'string' ? p.text.replace(/\s+/g, ' ').trim() : '';
        if (!text || text.length > 200) throw badRequest('quickPhrase text must be 1..200 chars');
        const key = text.toLowerCase();
        if (seenTexts.has(key)) continue;
        seenTexts.add(key);
        const id = typeof p.id === 'string' && p.id.trim() ? p.id.trim() : `qp-${uuid().slice(0, 8)}`;
        cleaned.push({ id, text });
      }
      next.quickPhrases = cleaned;
    }
    next.updatedAt = new Date().toISOString();
    deps.db.setJsonScope(scope, next);
    sendJson(res, 200, next);
    return true;
  }

  if (pathname === '/local/suggestions/phrases' && method === 'GET') {
    const cur = getUserSuggestionsSettings(deps.db, auth.user.id);
    sendJson(res, 200, { ok: true, quickPhrases: cur.quickPhrases, updatedAt: cur.updatedAt });
    return true;
  }

  if (pathname === '/local/suggestions/phrases' && method === 'POST') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const text = String(body.text ?? '').replace(/\s+/g, ' ').trim();
    if (!text) throw badRequest('phrase text required');
    if (text.length > 200) throw badRequest('phrase text must be <= 200 chars');
    const scope = `suggestions:${auth.user.id}`;
    const cur = getUserSuggestionsSettings(deps.db, auth.user.id);
    if (cur.quickPhrases.length >= 50) throw badRequest('maximum 50 quick phrases reached');
    if (cur.quickPhrases.some((p) => p.text.toLowerCase() === text.toLowerCase())) {
      throw new HttpError(409, 'duplicate quick phrase');
    }
    const phrase = { id: `qp-${uuid().slice(0, 8)}`, text };
    const phrases = [...cur.quickPhrases, phrase];
    const updatedAt = new Date().toISOString();
    deps.db.setJsonScope(scope, { ...cur, quickPhrases: phrases, updatedAt });
    sendJson(res, 200, { ok: true, phrase, quickPhrases: phrases, updatedAt });
    return true;
  }

  if (pathname === '/local/suggestions/phrases/reorder' && (method === 'PUT' || method === 'POST')) {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    if (!Array.isArray(body.ids) || body.ids.length > 50) {
      throw badRequest('ids must be an array of up to 50 phrase ids');
    }
    const ids = body.ids.map(String);
    const scope = `suggestions:${auth.user.id}`;
    const cur = getUserSuggestionsSettings(deps.db, auth.user.id);
    const phrases = cur.quickPhrases;
    const byId = new Map(phrases.map((p) => [p.id, p]));
    const reordered = ids.map((id) => byId.get(id)).filter((p): p is { id: string; text: string } => Boolean(p));
    for (const p of phrases) {
      if (!ids.includes(p.id)) reordered.push(p);
    }
    const updatedAt = new Date().toISOString();
    deps.db.setJsonScope(scope, { ...cur, quickPhrases: reordered, updatedAt });
    sendJson(res, 200, { ok: true, quickPhrases: reordered, updatedAt });
    return true;
  }

  const phraseMatch = /^\/local\/suggestions\/phrases\/([^/]+)$/.exec(pathname);
  if (phraseMatch) {
    const id = decodeURIComponent(phraseMatch[1]!);
    const scope = `suggestions:${auth.user.id}`;
    const cur = getUserSuggestionsSettings(deps.db, auth.user.id);
    const phrases = [...cur.quickPhrases];
    const idx = phrases.findIndex((p) => p.id === id);
    if (idx === -1) throw notFound(`quick phrase not found: ${id}`);
    if (method === 'DELETE') {
      const filtered = phrases.filter((p) => p.id !== id);
      const updatedAt = new Date().toISOString();
      deps.db.setJsonScope(scope, { ...cur, quickPhrases: filtered, updatedAt });
      sendJson(res, 200, { ok: true, quickPhrases: filtered, updatedAt });
      return true;
    }
    if (method === 'PUT' || method === 'PATCH') {
      const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
      const text = String(body.text ?? '').replace(/\s+/g, ' ').trim();
      if (!text || text.length > 200) throw badRequest('phrase text must be 1..200 chars');
      if (phrases.some((p, i) => i !== idx && p.text.toLowerCase() === text.toLowerCase())) {
        throw new HttpError(409, 'duplicate quick phrase');
      }
      const updated = phrases.map((p) => (p.id === id ? { ...p, text } : p));
      const updatedAt = new Date().toISOString();
      deps.db.setJsonScope(scope, { ...cur, quickPhrases: updated, updatedAt });
      sendJson(res, 200, { ok: true, quickPhrases: updated, updatedAt });
      return true;
    }
  }

  if (pathname === '/local/suggestions/feedback' && method === 'POST') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const cfg = getUserSuggestionsSettings(deps.db, auth.user.id);
    const action = body.action === 'dismiss' ? 'dismiss' : 'tap';
    const agentId = typeof body.agentId === 'string' ? body.agentId : '';
    if (agentId) deps.auth.assertAgentAccess(auth, agentId);
    let recordedCount = 0;
    if (cfg.learningEnabled) {
      if (typeof body.text === 'string' && isUserVoiceHabitCandidate(body.text)) {
        deps.db.recordSuggestionHabit(auth.user.id, agentId, body.text, action);
        recordedCount += 1;
      }
      if (action === 'dismiss' && Array.isArray(body.shown)) {
        for (const s of body.shown.slice(0, 10)) {
          if (typeof s === 'string' && isUserVoiceHabitCandidate(s)) {
            deps.db.recordSuggestionHabit(auth.user.id, agentId, s, 'dismiss');
            recordedCount += 1;
          }
        }
      }
    }
    sendJson(res, 200, { ok: true, recorded: true, recordedCount });
    return true;
  }

  if (pathname === '/local/suggestions/habits' && method === 'GET') {
    const agentId = url.searchParams.get('agentId') ?? undefined;
    if (agentId) deps.auth.assertAgentAccess(auth, agentId);
    const items = deps.db.listSuggestionHabits(auth.user.id, agentId);
    sendJson(res, 200, { ok: true, items, total: items.length });
    return true;
  }

  if ((pathname === '/local/suggestions/habits' && method === 'DELETE') || (pathname === '/local/suggestions/habits/clear' && method === 'POST')) {
    deps.db.clearSuggestionHabits(auth.user.id);
    sendJson(res, 200, { ok: true, cleared: true });
    return true;
  }

  /* ---------------------- 22-24. Messages & Delete ---------------------- */
  if (pathname === '/local/messages' && method === 'GET') {
    const agentId = url.searchParams.get('agentId') ?? '';
    const limit = Math.max(1, Math.min(500, Number(url.searchParams.get('limit') ?? '200') || 200));
    deps.auth.assertAgentAccess(auth, agentId);
    const all = deps.db.getTranscriptTail(agentId, undefined, 500).entries;
    const deletable = all
      .filter((e) => isEntryDeletable(e))
      .reverse()
      .slice(0, limit)
      .map((e) => {
        const norm = normalizeDeletableText(e);
        return {
          id: e.id,
          kind: e.kind,
          role: norm.role,
          text: norm.text,
          timestampMs: e.timestampMs,
          ...(e.senderName ? { senderName: e.senderName } : {}),
        };
      });
    sendJson(res, 200, { ok: true, agentId, messages: deletable });
    return true;
  }

  if (pathname === '/local/messages/list' && method === 'POST') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const agentId = String(body.agentId ?? '');
    const limit = Math.max(1, Math.min(500, Number(body.limit ?? 200) || 200));
    deps.auth.assertAgentAccess(auth, agentId);
    const all = deps.db.getTranscriptTail(agentId, undefined, 500).entries;
    const deletable = all
      .filter((e) => isEntryDeletable(e))
      .reverse()
      .slice(0, limit)
      .map((e) => {
        const norm = normalizeDeletableText(e);
        return {
          id: e.id,
          kind: e.kind,
          role: norm.role,
          text: norm.text,
          timestampMs: e.timestampMs,
          ...(e.senderName ? { senderName: e.senderName } : {}),
        };
      });
    sendJson(res, 200, { ok: true, agentId, messages: deletable });
    return true;
  }

  if (pathname === '/local/messages/delete' && method === 'POST') {
    const body = (await readJson(req, 128 * 1024)) as Record<string, unknown>;
    const agentId = String(body.agentId ?? '');
    const rec = deps.auth.assertAgentAccess(auth, agentId);
    const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
    if (ids.length < 1 || ids.length > 500) {
      throw badRequest('ids must contain 1..500 entries');
    }
    const allowedIds: string[] = [];
    for (const id of ids) {
      const entry = deps.db.getTranscriptEntry(agentId, id);
      if (entry && isEntryDeletable(entry)) allowedIds.push(id);
    }
    const deletedIds = deps.db.deleteTranscriptEntries(agentId, allowedIds);
    if (deletedIds.length > 0) {
      deps.kernel.invalidateSentPrefixState(agentId);
    }
    const remainingCount = deps.db.countTranscriptEntries(agentId);
    const updatedRec = deps.db.recomputeLastActivityAt(agentId) ?? rec;

    if (deletedIds.length > 0) {
      deps.bus.publish(
        'transcript',
        { type: 'removed', agentId, entryIds: deletedIds },
        { ownerUserId: rec.ownerUserId, agentId },
      );
    }
    deps.bus.publish(
      'agent-upserted',
      { activeAgentId: agentId, agent: deps.db.toAgentSummary(updatedRec, false) },
      { ownerUserId: updatedRec.ownerUserId, agentId },
    );
    sendJson(res, 200, { ok: true, agentId, deletedIds, remainingCount });
    return true;
  }

  if (pathname === '/local/messages/edit' && method === 'POST') {
    const body = (await readJson(req, 300 * 1024)) as Record<string, unknown>;
    const result = await deps.rpc.dispatch('editMessage', body, auth, req);
    sendJson(res, 200, result);
    return true;
  }

  if (pathname === '/local/messages/regenerate' && method === 'POST') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const result = await deps.rpc.dispatch('regenerateMessage', body, auth, req);
    sendJson(res, 200, result);
    return true;
  }

  const msgEditMatch = /^\/local\/messages\/([^/]+)$/.exec(pathname);
  if (msgEditMatch && (method === 'PATCH' || method === 'PUT')) {
    const entryId = decodeURIComponent(msgEditMatch[1]!);
    const body = (await readJson(req, 300 * 1024)) as Record<string, unknown>;
    const result = await deps.rpc.dispatch('editMessage', { ...body, entryId }, auth, req);
    sendJson(res, 200, result);
    return true;
  }

  if (pathname === '/local/conversations/branch' && method === 'POST') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const result = await deps.rpc.dispatch('branchConversation', body, auth, req);
    sendJson(res, 200, result);
    return true;
  }

  return false;
}
