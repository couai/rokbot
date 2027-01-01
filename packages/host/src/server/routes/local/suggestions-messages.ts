
import { isEntryDeletable, type TolerantTranscriptEntry } from '@rokbot/protocol';

import { isUserVoiceHabitCandidate } from '../../../kernel/kernel.js';
import { stripThinkTagBlocks } from '../../../kernel/providers/think-tag-filter.js';
import { capVoiceReasoningEffort } from '../../../kernel/voice-tools.js';

import { badRequest, HttpError, notFound, readJson, sendJson } from '../../../util/http.js';
import { sha256Hex, uuid } from '../../../util/ids.js';

import {
  enforceMemberMediaQuota,
  getSuggestionsCacheEntry,
  setSuggestionsCacheEntry,
  getLastAgentSuggestionsEntry,
  setLastAgentSuggestionsEntry,
  inFlightSuggestionPromises,
  getUserSuggestionsSettings,
  buildSmartSuggestions,
  buildSmartCompletion,
  normalizeDeletableText,
  normalizeSuggestionQuotes,
  normalizeQuickPhrasesList,
  validateSuggestionPromptInput,
  hashSuggestionPrompt,
  extractSuggestionContext,
  buildSuggestionPromptMessages,
  buildCompletionPromptMessages,
  parseSuggestionArray,
  type LocalRouteContext,
} from './helpers.js';

function resolveLowLatencySuggestionEffort(deps: LocalRouteContext['deps'], agentId: string): string | undefined {
  try {
    const { config } = deps.db.getModelConfigRow();
    const scRoute = config.scenarioRoutes?.suggestions;
    const hasExplicitEffort =
      Boolean(scRoute?.profileId) &&
      Boolean(scRoute?.effort) &&
      scRoute?.effort !== 'default';
    if (hasExplicitEffort) {
      return scRoute?.effort;
    }
    const candidates = deps.router.resolveCandidates(agentId || 'main', 'suggestions');
    const primary = candidates[0];
    if (!primary) return undefined;
    return capVoiceReasoningEffort(primary.effort, primary.efforts, false);
  } catch {
    return undefined;
  }
}

const sharedSuggestionMeta = new WeakMap<
  Promise<{ aiSuggestions: string[]; source: 'model' | 'fallback' }>,
  { ac: AbortController; listeners: number; prefetch: boolean }
>();

export async function handleLocalSuggestionsMessagesRoutes(ctx: LocalRouteContext): Promise<boolean> {
  const { req, res, url, pathname, method, auth, deps } = ctx;

  /* ------------------------- 10-21. Suggestions ------------------------- */
  if (pathname === '/local/suggestions' && method === 'POST') {
    const ac = new AbortController();
    let sharedEntry: { ac: AbortController; listeners: number; prefetch: boolean } | null = null;
    const onClose = () => {
      if (res.writableEnded) return;
      ac.abort();
      if (sharedEntry) {
        sharedEntry.listeners = Math.max(0, sharedEntry.listeners - 1);
        if (sharedEntry.listeners === 0 && !sharedEntry.prefetch) {
          sharedEntry.ac.abort();
        }
      }
    };
    req.once('aborted', onClose);
    res.once('close', onClose);
    const body = (await readJson(req, 128 * 1024)) as Record<string, unknown>;
    const isPrefetchRequest = body.prefetch === true;
    const agentId = String(body.agentId ?? '');
    const agentRec = agentId ? deps.auth.assertAgentAccess(auth, agentId) : null;
    const requestId = typeof body.requestId === 'string' ? body.requestId : uuid();
    const lang = typeof body.locale === 'string' && body.locale.trim() ? body.locale.trim() : 'en';
    const quotes = normalizeSuggestionQuotes(body.quotes);
    const forceRefresh = body.refresh === true || body.force === true;
    const allowStale = body.allowStale === true;
    const excludeSuggestions = Array.isArray(body.excludeSuggestions)
      ? body.excludeSuggestions.map(String).map((s) => s.trim()).filter(Boolean).slice(0, 8)
      : [];
    const cfg = getUserSuggestionsSettings(deps.db, auth.user.id);
    const phrases = cfg.quickPhrases;

    // Extract recent dialogue turns (skipping tool calls/branched entries) & content-aware digest for cache key
    const tail = agentId ? deps.db.getTranscriptTail(agentId, undefined, 24).entries : [];
    const extracted = extractSuggestionContext(tail, body.recentMessages);
    const lastEntryId =
      extracted.lastDialogueId ||
      (typeof body.lastEntryId === 'string' && body.lastEntryId.trim()) ||
      (tail.length > 0 ? String(tail[tail.length - 1]?.id ?? '') : '');
    const quoteHash = sha256Hex(quotes.map((q) => `${q.id}:${q.text}`).join('\0')).slice(0, 12);
    const contextDigest = sha256Hex(
      `${extracted.lastDialogueDigest}\0${extracted.formattedTranscript}\0${quoteHash}`,
    ).slice(0, 16);
    const promptHash = hashSuggestionPrompt(cfg.effectiveAiPrompt);
    const cacheKey = `${auth.user.id}:${agentId}:${lastEntryId}:${contextDigest}:${lang}:${promptHash}`;
    const lastAgentKey = `${auth.user.id}:${agentId}:${lang}:${promptHash}`;

    // Short-circuit prefetch cache hits BEFORE charging member media quota or launching LLM calls.
    if (isPrefetchRequest && !forceRefresh) {
      const existingHit = getSuggestionsCacheEntry(cacheKey);
      if (existingHit && (existingHit.source ?? 'model') === 'model') {
        req.removeListener('aborted', onClose);
        res.removeListener('close', onClose);
        sendJson(res, 202, { accepted: true, cached: true, agentId, requestId });
        return true;
      }
    }

    enforceMemberMediaQuota(deps.db, auth, 'suggestions');
    const hasRealModel = !deps.router.isDemoForced() && deps.router.hasRealConfiguredKey();
    const lowLatencyEffort = resolveLowLatencySuggestionEffort(deps, agentId);

    const runSuggestionGeneration = async (
      excludes: string[],
      allowFallbackCache: boolean,
      genSignal: AbortSignal = ac.signal,
    ): Promise<{ aiSuggestions: string[]; source: 'model' | 'fallback' }> => {
      let aiSuggestions: string[] = [];
      let source: 'model' | 'fallback' = 'model';
      if (hasRealModel) {
        try {
          let raw = '';
          const messages = buildSuggestionPromptMessages({
            lang,
            agent: agentRec,
            transcript: extracted.formattedTranscript,
            quotes,
            excludeSuggestions: excludes,
            customPrompt: cfg.effectiveAiPrompt,
          });
          for await (const { event } of deps.router.streamWithFallback(
            agentId || 'main',
            {
              messages,
              maxOutputTokens: 320,
              ...(lowLatencyEffort ? { effort: lowLatencyEffort } : {}),
              signal: AbortSignal.any([AbortSignal.timeout(8000), genSignal]),
            },
            'suggestions',
          )) {
            if (event.type === 'discard-prefix-as-reasoning') raw = '';
            else if (event.type === 'text') raw += event.delta;
          }
          aiSuggestions = parseSuggestionArray(stripThinkTagBlocks(raw));
        } catch {
          aiSuggestions = [];
        }
      }
      if (genSignal.aborted) {
        return { aiSuggestions: [], source: 'fallback' };
      }
      if (aiSuggestions.length === 0) {
        aiSuggestions = buildSmartSuggestions(lang, agentRec, extracted.plainContextText, quotes);
        source = hasRealModel ? 'fallback' : 'model';
      }
      if (source === 'model' || allowFallbackCache) {
        setSuggestionsCacheEntry(cacheKey, {
          aiSuggestions,
          source,
        });
      }
      if (source === 'model' && quotes.length === 0 && aiSuggestions.length > 0) {
        setLastAgentSuggestionsEntry(lastAgentKey, {
          aiSuggestions,
          contextDigest,
          lastEntryId,
          updatedAtMs: Date.now(),
        });
      }
      return { aiSuggestions, source };
    };

    const getOrStartSharedGeneration = (isPrefetch: boolean) => {
      const existing = inFlightSuggestionPromises.get(cacheKey);
      const existingMeta = existing ? sharedSuggestionMeta.get(existing) : undefined;
      if (existing && (!existingMeta || !existingMeta.ac.signal.aborted)) {
        if (existingMeta) {
          if (isPrefetch) {
            existingMeta.prefetch = true;
          } else {
            existingMeta.listeners += 1;
            sharedEntry = existingMeta;
          }
        }
        return existing;
      }
      const sharedAc = new AbortController();
      const meta = { ac: sharedAc, listeners: isPrefetch ? 0 : 1, prefetch: isPrefetch };
      const promise = runSuggestionGeneration([], false, sharedAc.signal).finally(() => {
        if (inFlightSuggestionPromises.get(cacheKey) === promise) {
          inFlightSuggestionPromises.delete(cacheKey);
        }
      });
      sharedSuggestionMeta.set(promise, meta);
      if (!isPrefetch) sharedEntry = meta;
      inFlightSuggestionPromises.set(cacheKey, promise);
      return promise;
    };

    if (body.prefetch === true) {
      if (cfg.enabled && cfg.aiEnabled && !(agentRec?.isRunning || agentRec?.isComposingMessage)) {
        if (!hasRealModel) {
          const computed = buildSmartSuggestions(lang, agentRec, extracted.plainContextText, quotes);
          setSuggestionsCacheEntry(cacheKey, {
            aiSuggestions: computed,
            source: 'model',
          });
        } else {
          // Do not poison cache with generic fallback before real LLM generation completes.
          void getOrStartSharedGeneration(true).catch(() => undefined);
        }
      }
      res.removeListener('close', onClose);
      sendJson(res, 202, { accepted: true, agentId, requestId });
      return true;
    }

    const habits = cfg.enabled && cfg.learningEnabled ? deps.db.listSuggestionHabits(auth.user.id, agentId || undefined, 60) : [];
    const frequentSuggestions = cfg.enabled && cfg.learningEnabled
      ? habits
          .filter((h) => h.sendCount + h.tapCount > h.dismissCount)
          .map((h) => h.text)
          .slice(0, 5)
      : [];
    const completionCandidates = cfg.enabled && cfg.learningEnabled ? habits.map((h) => h.text).slice(0, 60) : [];

    const isBusy = Boolean(agentRec && (agentRec.isRunning || agentRec.isComposingMessage));
    let aiSuggestions: string[] = [];
    let source = 'disabled';
    let cached = false;
    let stale = false;
    let refreshing = false;

    try {
      if (!cfg.enabled) {
        source = 'disabled';
      } else if (isBusy) {
        source = 'busy';
      } else if (cfg.aiEnabled) {
        const hit = getSuggestionsCacheEntry(cacheKey);
        if (!forceRefresh && hit && (hit.source ?? 'model') === 'model') {
          aiSuggestions = hit.aiSuggestions;
          cached = true;
          source = hit.source ?? 'model';
        } else if (forceRefresh) {
          const effectiveExcludes =
            excludeSuggestions.length > 0 ? excludeSuggestions : (hit?.aiSuggestions ?? []);
          const generated = await runSuggestionGeneration(effectiveExcludes, false, ac.signal);
          aiSuggestions = generated.aiSuggestions;
          source = generated.source;
        } else if (allowStale && quotes.length === 0) {
          const staleHit = getLastAgentSuggestionsEntry(lastAgentKey);
          if (staleHit && staleHit.aiSuggestions.length > 0) {
            aiSuggestions = staleHit.aiSuggestions;
            cached = true;
            stale = true;
            refreshing = true;
            source = 'model';
            void getOrStartSharedGeneration(true).catch(() => undefined);
          } else {
            const generated = await getOrStartSharedGeneration(false);
            aiSuggestions = generated.aiSuggestions;
            source = generated.source;
          }
        } else {
          const generated = await getOrStartSharedGeneration(false);
          aiSuggestions = generated.aiSuggestions;
          source = generated.source;
        }
      } else {
        source = 'phrases-only';
      }
    } finally {
      req.removeListener('aborted', onClose);
      res.removeListener('close', onClose);
    }

    if (ac.signal.aborted || res.writableEnded) {
      return true;
    }

    const items = cfg.enabled
      ? [
          ...phrases.map((p) => ({ type: 'phrase' as const, id: p.id, text: p.text })),
          ...frequentSuggestions.map((t) => ({ type: 'frequent' as const, text: t })),
          ...aiSuggestions.map((t) => ({ type: 'ai' as const, text: t })),
        ]
      : [];

    sendJson(res, 200, {
      enabled: cfg.enabled,
      aiEnabled: cfg.aiEnabled,
      runningChipsEnabled: cfg.runningChipsEnabled,
      quickPhrases: cfg.enabled ? phrases : [],
      aiSuggestions,
      frequentSuggestions,
      completionCandidates,
      learningEnabled: cfg.learningEnabled,
      localCompletionEnabled: cfg.localCompletionEnabled,
      displayStyle: cfg.displayStyle,
      suggestions: items.map((i) => i.text),
      items,
      source,
      cached,
      ...(stale ? { stale: true } : {}),
      ...(refreshing ? { refreshing: true } : {}),
      lang,
      agentId,
      requestId,
      historyId: uuid(),
      contextDigest,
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
          const compEffort = resolveLowLatencySuggestionEffort(deps, agentId);
          for await (const { event } of deps.router.streamWithFallback(
            agentId || 'main',
            {
              messages: buildCompletionPromptMessages({
                lang,
                text,
                customPrompt: cfg.effectiveCompletionPrompt,
              }),
              maxOutputTokens: 120,
              ...(compEffort ? { effort: compEffort } : {}),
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
    const rawStored = deps.db.getJsonScope<Record<string, unknown>>(scope, {});
    const nextStored: Record<string, unknown> = {
      ...rawStored,
      enabled: cur.enabled,
      aiEnabled: cur.aiEnabled,
      completionEnabled: cur.completionEnabled,
      learningEnabled: cur.learningEnabled,
      localCompletionEnabled: cur.localCompletionEnabled,
      runningChipsEnabled: cur.runningChipsEnabled,
      quickPhrases: cur.quickPhrases,
      aiPrompt: cur.aiPrompt,
      completionPrompt: cur.completionPrompt,
    };
    if (
      rawStored.displayStyleExplicit === true &&
      (rawStored.displayStyle === 'popover' || rawStored.displayStyle === 'strip')
    ) {
      nextStored.displayStyle = rawStored.displayStyle;
      nextStored.displayStyleExplicit = true;
    } else if (rawStored.displayStyle === 'strip') {
      nextStored.displayStyle = 'strip';
      delete nextStored.displayStyleExplicit;
    } else {
      delete nextStored.displayStyle;
      delete nextStored.displayStyleExplicit;
    }
    if (typeof patch.enabled === 'boolean') nextStored.enabled = patch.enabled;
    if (typeof patch.aiEnabled === 'boolean') nextStored.aiEnabled = patch.aiEnabled;
    if (typeof patch.completionEnabled === 'boolean') nextStored.completionEnabled = patch.completionEnabled;
    if (typeof patch.learningEnabled === 'boolean') nextStored.learningEnabled = patch.learningEnabled;
    if (typeof patch.localCompletionEnabled === 'boolean') nextStored.localCompletionEnabled = patch.localCompletionEnabled;
    if (typeof patch.runningChipsEnabled === 'boolean') nextStored.runningChipsEnabled = patch.runningChipsEnabled;
    if (patch.displayStyle !== undefined) {
      if (patch.displayStyle !== 'popover' && patch.displayStyle !== 'strip') {
        throw badRequest("displayStyle must be 'popover' or 'strip'");
      }
      nextStored.displayStyle = patch.displayStyle;
      nextStored.displayStyleExplicit = true;
    }
    if (patch.aiPrompt !== undefined) {
      nextStored.aiPrompt = validateSuggestionPromptInput(patch.aiPrompt, 'aiPrompt') ?? '';
    }
    if (patch.completionPrompt !== undefined) {
      nextStored.completionPrompt = validateSuggestionPromptInput(patch.completionPrompt, 'completionPrompt') ?? '';
    }
    if (patch.quickPhrases !== undefined) {
      nextStored.quickPhrases = normalizeQuickPhrasesList(patch.quickPhrases);
    }
    nextStored.updatedAt = new Date().toISOString();
    deps.db.setJsonScope(scope, nextStored);
    sendJson(res, 200, getUserSuggestionsSettings(deps.db, auth.user.id));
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
    const uniqueIds = Array.from(new Set(ids));
    const entryById = new Map<string, TolerantTranscriptEntry>();
    const CHUNK_SIZE = 250;
    for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
      const chunk = uniqueIds.slice(i, i + CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = deps.db.db
        .prepare(`SELECT id, payload_json FROM transcript_entries WHERE agent_id = ? AND id IN (${placeholders})`)
        .all(agentId, ...chunk) as Array<{ id: string; payload_json: string }>;
      for (const r of rows) {
        try {
          const parsed = JSON.parse(r.payload_json) as TolerantTranscriptEntry | null;
          if (parsed) entryById.set(r.id, parsed);
        } catch {
          // ignore malformed payload_json
        }
      }
    }
    const allowedIds: string[] = [];
    for (const id of uniqueIds) {
      const entry = entryById.get(id);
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
      { activeAgentId: agentId, agent: await deps.db.toAgentSummaryAsync(updatedRec, false) },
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
