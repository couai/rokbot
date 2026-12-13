// Self-hosted implementations of upstream Android 1.31.0 aiserver.v1.* RPCs:
// - SearchGrokBotTranscripts (#3 full-history search)
// - AcceptGrokBotAutomationSuggestion (#4 automation suggestions)
// - List/Add/Update/Remove skills + ListGrokBotSkillRevisions / RevertGrokBotSkill (#5)
// - RemoveGrokBotAgentReferenceItem (#6)
// - DashboardService Canvas/Pages + RunGrokBotAgentAutomationFromPage (#8)
// - AppPublishService/* (#9)
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { canvasPublicPath, canvasView, canvasVisibility, isCanvasId } from './canvas-store.mjs';
import { check, HttpError, jsonBody, sendJson } from './security.mjs';
import { readJson, writePrivate } from './storage.mjs';

const AGENT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const PAGE_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,60}[a-z0-9])?$/;

function toWireCanvasVisibility(visibility) {
  return visibility === 'public' ? 'CANVAS_VISIBILITY_PUBLIC' : 'CANVAS_VISIBILITY_PRIVATE';
}

function fromWireCanvasVisibility(wire) {
  return wire === 'CANVAS_VISIBILITY_PUBLIC' || wire === 'public' ? 'public' : 'private';
}

function mapSkillRow(w) {
  return {
    id: String(w?.id ?? w?.name ?? ''),
    name: String(w?.name ?? ''),
    description: String(w?.description ?? ''),
    content: String(w?.body ?? w?.content ?? ''),
    body: String(w?.body ?? w?.content ?? ''),
    updatedAtMs: String(w?.updatedAtMs ?? 0),
    ...(w?.lastUsedAtMs ? { lastUsedAtMs: String(w.lastUsedAtMs) } : {}),
  };
}

function extractWorkflowList(res) {
  if (Array.isArray(res)) return res;
  if (Array.isArray(res?.workflows)) return res.workflows;
  if (Array.isArray(res?.items)) return res.items;
  return [];
}

function extractTranscriptEntries(res) {
  if (Array.isArray(res)) return res;
  if (Array.isArray(res?.entries)) return res.entries;
  if (Array.isArray(res?.transcript?.entries)) return res.transcript.entries;
  return [];
}

function normalizeEntryText(entry) {
  if (!entry || typeof entry !== 'object') return '';
  if (typeof entry.text === 'string') return entry.text;
  if (typeof entry.message === 'string') return entry.message;
  if (typeof entry.content === 'string') return entry.content;
  if (Array.isArray(entry.content)) {
    return entry.content.map(c => (typeof c === 'string' ? c : c?.text ?? '')).filter(Boolean).join(' ');
  }
  return '';
}

function buildSnippet(text, query) {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!query) return clean.slice(0, 140);
  const idx = clean.toLowerCase().indexOf(query.toLowerCase());
  if (idx === -1) return clean.slice(0, 140);
  const start = Math.max(0, idx - 32);
  const end = Math.min(clean.length, idx + query.length + 72);
  return `${start > 0 ? '…' : ''}${clean.slice(start, end)}${end < clean.length ? '…' : ''}`;
}

export class MobileUpstreamRpcs {
  constructor({
    dataDir,
    canvasStore,
    skillRevisions,
    localApps,
    hostCall,
    device,
    connections,
    limiter,
    canAccessAgent,
    userPermissionsFor,
    origin,
    publicOrigin,
  } = {}) {
    this.dataDir = dataDir;
    this.canvasStore = canvasStore;
    this.skillRevisions = skillRevisions;
    this.localApps = localApps;
    this.hostCall = hostCall;
    this.device = device;
    this.connections = connections;
    this.limiter = limiter;
    this.canAccessAgent = canAccessAgent;
    this.userPermissionsFor = userPermissionsFor;
    this.origin = origin;
    this.publicOrigin = publicOrigin;
    this.slugsFile = join(dataDir, 'canvases', 'page-slugs.json');
    this.slugTail = Promise.resolve();
  }

  async #readSlugs() {
    const data = await readJson(this.slugsFile, {});
    return data && typeof data === 'object' ? data : {};
  }

  async #setSlug(canvasId, slug) {
    const task = this.slugTail.then(async () => {
      await mkdir(join(this.dataDir, 'canvases'), { recursive: true, mode: 0o700 });
      const map = await this.#readSlugs();
      for (const [k, v] of Object.entries(map)) {
        if (k === slug && v !== canvasId) throw new HttpError(409, 'Page slug already in use');
        if (v === canvasId && k !== slug) delete map[k];
      }
      if (slug) map[slug] = canvasId;
      await writePrivate(this.slugsFile, JSON.stringify(map, null, 2) + '\n');
      return map;
    });
    this.slugTail = task.catch(() => {});
    return task;
  }

  async #slugForCanvas(canvasId) {
    const map = await this.#readSlugs();
    for (const [slug, cid] of Object.entries(map)) {
      if (cid === canvasId) return slug;
    }
    return '';
  }

  async #requireCanvas(userId, rawCanvasId) {
    const canvasId = String(rawCanvasId ?? '').trim().toLowerCase();
    check(isCanvasId(canvasId), 404, '画布不存在');
    const meta = await this.canvasStore.readMeta(canvasId);
    check(meta, 404, '画布不存在');
    if (meta.agentId) check(this.canAccessAgent(userId, meta.agentId), 404, '画布不存在');
    return meta;
  }

  async #canvasMetadata(meta, request, { web = false, mainOrigin = '' } = {}) {
    const reqOrigin = this.origin(request, web);
    const pubOrigin = (await this.publicOrigin?.(mainOrigin)) || reqOrigin;
    const view = canvasView(meta, reqOrigin);
    const slug = (await this.#slugForCanvas(meta.id)) || meta.token || '';
    const pageUrl = canvasVisibility(meta) === 'public'
      ? `${pubOrigin.replace(/\/+$/, '')}${canvasPublicPath(meta)}`
      : view.appUrl;
    return {
      storeId: 'rokbot',
      canvasId: meta.id,
      title: meta.title || 'Canvas',
      visibility: toWireCanvasVisibility(canvasVisibility(meta)),
      pageSlug: slug,
      pageUrl,
      createdAtMs: String(meta.createdAtMs ?? 0),
      updatedAtMs: String(meta.updatedAtMs ?? 0),
    };
  }

  #assertAgent(userId, agentId) {
    const clean = typeof agentId === 'string' ? agentId.trim() : '';
    check(AGENT_ID_RE.test(clean), 400, 'Bot ID 无效');
    check(this.canAccessAgent(userId, clean), 404, 'Bot 不存在');
    return clean;
  }

  async #searchTranscripts(found, input) {
    const query = String(input?.query ?? '').trim();
    const target = String(input?.target ?? '');
    const limit = Math.min(Math.max(Number.parseInt(input?.limit ?? 30, 10) || 30, 1), 100);
    const beforeSeq = input?.beforeSeq !== undefined && input.beforeSeq !== '' ? Number(input.beforeSeq) : null;
    if (!query) return { messageMatches: [], fileMatches: [], complete: true };

    const agentIds = [];
    if (typeof input?.agentId === 'string' && input.agentId.trim()) {
      agentIds.push(this.#assertAgent(found.userId, input.agentId));
    } else {
      const rows = await this.hostCall('listAgents', {}).catch(() => []);
      for (const row of Array.isArray(rows) ? rows : []) {
        if (row?.id && this.canAccessAgent(found.userId, row.id)) agentIds.push(row.id);
      }
    }

    const qLower = query.toLowerCase();
    const messageMatches = [];
    for (const aid of agentIds) {
      let result = null;
      try {
        result = await this.hostCall('searchConversation', { agentId: aid, query, limit });
      } catch {
        result = null;
      }
      if (result && Array.isArray(result.matches)) {
        for (const m of result.matches) {
          const seq = Number(m.seq ?? 0);
          if (beforeSeq !== null && Number.isFinite(beforeSeq) && seq >= beforeSeq) continue;
          messageMatches.push({
            agentId: aid,
            entryId: String(m.entryId ?? m.id ?? ''),
            seq,
            role: m.role === 'user' ? 'user' : 'assistant',
            timestampMs: Number(m.timestampMs ?? 0),
            snippet: String(m.snippet ?? m.text ?? ''),
          });
        }
        continue;
      }
      // Fallback: scan recent tail entries directly
      const tail = await this.hostCall('getAgentTranscriptTail', { id: aid, limit: 200 }).catch(() => ({ entries: [] }));
      const entries = extractTranscriptEntries(tail);
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        const seq = Number(entry.seq ?? i + 1);
        if (beforeSeq !== null && Number.isFinite(beforeSeq) && seq >= beforeSeq) continue;
        const text = normalizeEntryText(entry);
        if (!text || !text.toLowerCase().includes(qLower)) continue;
        messageMatches.push({
          agentId: aid,
          entryId: String(entry.id ?? entry.entryId ?? `e_${seq}`),
          seq,
          role: entry.role === 'user' ? 'user' : 'assistant',
          timestampMs: Number(entry.timestampMs ?? entry.createdAtMs ?? 0),
          snippet: buildSnippet(text, query),
        });
        if (messageMatches.length >= limit) break;
      }
      if (messageMatches.length >= limit) break;
    }

    if (target.includes('FILES')) {
      return { messageMatches: [], fileMatches: [], complete: true };
    }
    return { messageMatches: messageMatches.slice(0, limit), fileMatches: [], complete: true };
  }

  async #acceptAutomationSuggestion(found, input) {
    const agentId = this.#assertAgent(found.userId, input?.agentId);
    check(this.userPermissionsFor(found).automations !== false, 403, '管理员已关闭该账号的自动化任务权限');
    const entryId = typeof input?.entryId === 'string' ? input.entryId.trim() : '';
    check(entryId.length > 0 && entryId.length <= 256, 400, 'Invalid entryId');
    try {
      const res = await this.hostCall('acceptAutomationSuggestion', { id: agentId, entryId });
      const raw = String(res?.status ?? res?.result ?? '').toLowerCase();
      let result = 'GROK_BOT_AUTOMATION_SUGGESTION_ACCEPT_RESULT_ADDED';
      if (raw.includes('already')) result = 'GROK_BOT_AUTOMATION_SUGGESTION_ACCEPT_RESULT_ALREADY_ADDED';
      else if (raw.includes('not_offered') || raw.includes('not-offered') || res?.offered === false) {
        result = 'GROK_BOT_AUTOMATION_SUGGESTION_ACCEPT_RESULT_NOT_OFFERED';
      }
      return {
        result,
        automationId: String(res?.automationId ?? res?.automation?.id ?? ''),
        message: String(res?.message ?? ''),
      };
    } catch (error) {
      if (error?.status === 404) {
        return {
          result: 'GROK_BOT_AUTOMATION_SUGGESTION_ACCEPT_RESULT_NOT_OFFERED',
          automationId: '',
          message: error.message || '',
        };
      }
      throw error;
    }
  }

  async #botPluginRowsResponse(agentId, extra = {}) {
    const references = await this.skillRevisions.listReferences(agentId);
    return {
      marketplace: null,
      plugins: [],
      references,
      ...extra,
    };
  }

  async #handleSkillRpc(found, method, input) {
    if (method === 'ListGrokBotUserSkills') {
      return { skills: [], heldOnBox: false };
    }
    const agentId = this.#assertAgent(found.userId, input?.agentId);
    if (method === 'ListGrokBotAgentSkills') {
      const workflows = extractWorkflowList(await this.hostCall('getAgentWorkflows', { id: agentId }).catch(() => []));
      return { skills: workflows.map(mapSkillRow) };
    }
    if (method === 'AddGrokBotAgentSkill') {
      const content = typeof input?.content === 'string' ? input.content : '';
      const name = typeof input?.name === 'string' && input.name.trim() ? input.name.trim() : `skill-${Date.now()}`;
      const description = typeof input?.description === 'string' ? input.description.trim() : '';
      check(content.length > 0 && content.length <= 256 * 1024, 400, 'Invalid skill content');
      const created = await this.hostCall('createAgentWorkflow', {
        id: agentId,
        spec: { name, description, body: content, trigger: null },
      });
      await this.skillRevisions.recordRevision({
        agentId,
        name,
        author: 'user',
        before: null,
        after: { content, description },
        created: true,
      });
      const skill = mapSkillRow(created?.workflow ?? created ?? { name, description, body: content, updatedAtMs: Date.now() });
      return this.#botPluginRowsResponse(agentId, { skill });
    }
    if (method === 'UpdateGrokBotAgentSkill') {
      const name = typeof input?.name === 'string' ? input.name.trim() : '';
      const content = typeof input?.content === 'string' ? input.content : '';
      check(name.length > 0, 400, 'Missing skill name');
      check(content.length <= 256 * 1024, 400, 'Skill content too large');
      const workflows = extractWorkflowList(await this.hostCall('getAgentWorkflows', { id: agentId }).catch(() => []));
      const current = workflows.find(w => w?.name === name || w?.id === name);
      check(current, 404, 'Skill not found');
      const description = input?.description !== undefined ? String(input.description) : String(current.description ?? '');
      const updated = await this.hostCall('updateAgentWorkflow', {
        id: agentId,
        workflowId: current.id ?? name,
        spec: { name: current.name ?? name, description, body: content, trigger: current.trigger ?? null },
      });
      await this.skillRevisions.recordRevision({
        agentId,
        name: current.name ?? name,
        author: 'user',
        before: { content: String(current.body ?? current.content ?? ''), description: String(current.description ?? '') },
        after: { content, description },
      });
      const skill = mapSkillRow(updated?.workflow ?? updated ?? { name, description, body: content, updatedAtMs: Date.now() });
      return this.#botPluginRowsResponse(agentId, { skill });
    }
    if (method === 'RemoveGrokBotAgentSkill') {
      const name = typeof input?.name === 'string' ? input.name.trim() : '';
      check(name.length > 0, 400, 'Missing skill name');
      const workflows = extractWorkflowList(await this.hostCall('getAgentWorkflows', { id: agentId }).catch(() => []));
      const current = workflows.find(w => w?.name === name || w?.id === name);
      if (current) {
        await this.skillRevisions.recordRevision({
          agentId,
          name: current.name ?? name,
          author: 'user',
          before: { content: String(current.body ?? current.content ?? ''), description: String(current.description ?? '') },
          after: null,
        });
        await this.hostCall('deleteAgentWorkflow', { id: agentId, workflowId: current.id ?? name });
      }
      return this.#botPluginRowsResponse(agentId);
    }
    if (method === 'ListGrokBotSkillRevisions') {
      const name = typeof input?.name === 'string' ? input.name.trim() : '';
      check(name.length > 0, 400, 'Missing skill name');
      return this.skillRevisions.listRevisions(agentId, name);
    }
    if (method === 'RevertGrokBotSkill') {
      const name = typeof input?.name === 'string' ? input.name.trim() : '';
      const revisionId = typeof input?.revisionId === 'string' ? input.revisionId.trim() : '';
      check(name.length > 0 && revisionId.length > 0, 400, 'Missing revisionId');
      const rev = await this.skillRevisions.getRevision(agentId, name, revisionId);
      check(rev, 404, 'Skill revision not found');
      const workflows = extractWorkflowList(await this.hostCall('getAgentWorkflows', { id: agentId }).catch(() => []));
      const current = workflows.find(w => w?.name === name || w?.id === name);
      const before = current
        ? { content: String(current.body ?? current.content ?? ''), description: String(current.description ?? '') }
        : null;

      // Reverting an initial creation or deletion entry with no prior body removes the skill;
      // otherwise restore rev.replaced (before that edit) or rev.content.
      if (rev.created && !rev.replaced) {
        if (current) {
          await this.hostCall('deleteAgentWorkflow', { id: agentId, workflowId: current.id ?? name });
        }
        await this.skillRevisions.recordRevision({ agentId, name, author: 'user', before, after: null, rolledBack: true });
        return { skill: null, removed: true };
      }
      const targetBody = rev.replaced ? rev.replaced.content : rev.content;
      const targetDesc = rev.replaced ? rev.replaced.description : rev.description;
      let saved;
      if (current) {
        saved = await this.hostCall('updateAgentWorkflow', {
          id: agentId,
          workflowId: current.id ?? name,
          spec: { name, description: targetDesc, body: targetBody, trigger: current.trigger ?? null },
        });
      } else {
        saved = await this.hostCall('createAgentWorkflow', {
          id: agentId,
          spec: { name, description: targetDesc, body: targetBody, trigger: null },
        });
      }
      await this.skillRevisions.recordRevision({
        agentId,
        name,
        author: 'user',
        before,
        after: { content: targetBody, description: targetDesc },
        rolledBack: true,
      });
      return {
        skill: mapSkillRow(saved?.workflow ?? saved ?? { name, description: targetDesc, body: targetBody, updatedAtMs: Date.now() }),
        removed: false,
      };
    }
    if (method === 'RemoveGrokBotAgentReferenceItem') {
      const itemId = typeof input?.itemId === 'string' ? input.itemId.trim() : '';
      check(itemId.length > 0, 400, 'Missing itemId');
      await this.skillRevisions.removeReferenceItem(agentId, itemId);
      return this.#botPluginRowsResponse(agentId);
    }
    throw new HttpError(404, 'Skill RPC not found');
  }

  async #handleCanvasRpc(found, request, method, input, ctx = {}) {
    if (method === 'ListUserCanvases') {
      const all = await this.canvasStore.list();
      const visible = [];
      for (const meta of all) {
        if (!meta.agentId || this.canAccessAgent(found.userId, meta.agentId)) {
          visible.push(await this.#canvasMetadata(meta, request, ctx));
        }
      }
      const pageSize = Math.min(Math.max(Number(input?.pageSize) || 50, 1), 200);
      return { storeId: 'rokbot', canvases: visible.slice(0, pageSize), nextPageToken: '' };
    }
    if (method === 'ResolvePageAddress') {
      const rawSlug = String(input?.slug ?? '').trim();
      check(rawSlug.length > 0, 400, 'Missing page slug');
      const slugs = await this.#readSlugs();
      let cid = Object.hasOwn(slugs, rawSlug) ? slugs[rawSlug] : null;
      if (!cid) {
        const byTok = await this.canvasStore.byAnyToken(rawSlug);
        cid = byTok?.id ?? (isCanvasId(rawSlug) ? rawSlug.toLowerCase() : null);
      }
      const meta = cid ? await this.canvasStore.readMeta(cid) : null;
      check(meta && (!meta.agentId || this.canAccessAgent(found.userId, meta.agentId)), 404, '画布不存在');
      return { storeId: 'rokbot', canvasId: meta.id };
    }
    if (method === 'RunGrokBotAgentAutomationFromPage') {
      const agentId = this.#assertAgent(found.userId, input?.agentId);
      check(this.userPermissionsFor(found).automations !== false, 403, '管理员已关闭该账号的自动化任务权限');
      const automationId = typeof input?.automationId === 'string' ? input.automationId.trim() : '';
      check(automationId.length > 0, 400, 'Invalid automationId');
      const res = await this.hostCall('runAgentAutomationNow', { id: agentId, automationId });
      return { runId: String(res?.runId ?? res?.id ?? `run_${Date.now()}`) };
    }

    const meta = await this.#requireCanvas(found.userId, input?.canvasId);
    if (method === 'ReportGrokBotPageOpened') return {};
    if (method === 'GetCanvasMetadata') {
      return { metadata: await this.#canvasMetadata(meta, request, ctx) };
    }
    if (method === 'GetCanvasPayload') {
      let bundle = '';
      try { bundle = await this.canvasStore.readBundle(meta.id); } catch { bundle = ''; }
      const renderBundleGzip = bundle ? gzipSync(Buffer.from(bundle, 'utf8')).toString('base64') : '';
      return {
        metadata: await this.#canvasMetadata(meta, request, ctx),
        renderBundleGzip,
        dataJson: Buffer.from('{}', 'utf8').toString('base64'),
        assets: [],
        visualizationRuntimes: [],
      };
    }
    if (method === 'SetCanvasVisibility') {
      const nextVis = fromWireCanvasVisibility(input?.visibility);
      if (nextVis === 'public') {
        check(this.userPermissionsFor(found).sharing !== false, 403, '管理员已关闭该账号的公开分享权限');
      }
      const updated = await this.canvasStore.setVisibility(meta.id, nextVis);
      const md = await this.#canvasMetadata(updated, request, ctx);
      return {
        visibility: toWireCanvasVisibility(nextVis),
        pageUrl: md.pageUrl,
        pageSlug: md.pageSlug,
      };
    }
    if (method === 'SetPageAddress') {
      const slug = String(input?.slug ?? '').trim().toLowerCase();
      check(PAGE_SLUG_RE.test(slug), 400, 'Invalid page slug');
      await this.#setSlug(meta.id, slug);
      const md = await this.#canvasMetadata(meta, request, ctx);
      return { slug, pageUrl: md.pageUrl };
    }
    if (method === 'RefreshCanvasSources') {
      return {
        sourcesJson: '{}',
        readsAwaitingConsent: [],
        declarationsDigest: '',
        consentTeamId: '0',
      };
    }
    if (method === 'RunCanvasConnectorAction') {
      const tool = typeof input?.tool === 'string' ? input.tool.trim() : '';
      const aid = typeof input?.agentId === 'string' && input.agentId.trim()
        ? this.#assertAgent(found.userId, input.agentId)
        : meta.agentId;
      if (!aid || !tool) {
        return { outcome: 'OUTCOME_NOT_CONNECTED', detail: 'No connected Bot/tool for action', asOf: '', resultJson: '' };
      }
      try {
        let parsedArgs = {};
        if (typeof input?.slotValueJson === 'string' && input.slotValueJson.trim()) {
          parsedArgs = JSON.parse(input.slotValueJson);
        }
        const out = await this.hostCall('callMcpAppTool', { agentId: aid, name: tool, arguments: parsedArgs });
        return {
          outcome: 'OUTCOME_DONE',
          detail: '',
          asOf: String(Date.now()),
          resultJson: JSON.stringify(out ?? {}),
          resultTooLarge: false,
        };
      } catch (error) {
        return {
          outcome: 'OUTCOME_FAILED',
          detail: error?.message || 'Action failed',
          asOf: String(Date.now()),
          resultJson: '',
          connectorError: error?.message || 'Action failed',
        };
      }
    }
    throw new HttpError(404, 'Canvas RPC not found');
  }

  async #handleAppPublishRpc(found, request, method, input, { web = false } = {}) {
    const reqOrigin = this.origin(request, web);
    const userId = found.userId ?? 'default';
    if (method === 'PublishApp') {
      return this.localApps.publish({
        userId,
        slug: input?.slug,
        archiveTarGzBase64: input?.archiveTarGz,
        visibility: input?.visibility,
        bcId: input?.bcId,
        projectDir: input?.projectDir,
        commitSha: input?.commitSha,
        dirty: input?.dirty,
        redeploy: input?.redeploy === true,
        apex: input?.apex,
        origin: reqOrigin,
      });
    }
    if (method === 'ListApps') {
      return this.localApps.list({ userId, bcId: input?.bcId || '', origin: reqOrigin });
    }
    if (method === 'GetPublishStatus') {
      return this.localApps.getPublishStatus({ userId, publishId: input?.publishId, origin: reqOrigin });
    }
    if (method === 'UpdateApp') {
      return this.localApps.updateApp({
        userId,
        slug: input?.slug,
        newSlug: input?.newSlug,
        visibility: input?.visibility,
        muteRedeployPrompts: input?.muteRedeployPrompts,
        requireConfirmationForUpdates: input?.requireConfirmationForUpdates,
        origin: reqOrigin,
      });
    }
    if (method === 'ListPublishProposals') {
      return this.localApps.listProposals({ userId, bcId: input?.bcId || '' });
    }
    if (method === 'ConfirmPublishProposal') {
      return this.localApps.confirmProposal({
        userId,
        proposalId: input?.proposalId,
        slug: input?.slug,
        visibility: input?.visibility,
        origin: reqOrigin,
      });
    }
    if (method === 'DismissPublishProposal') {
      return this.localApps.dismissProposal({ userId, proposalId: input?.proposalId });
    }
    throw new HttpError(404, 'AppPublish RPC not found');
  }

  /** Attempts to handle an upstream 1.31.0 RPC route; returns true if handled, false otherwise. */
  async route(request, response, path, ctx = {}) {
    const { web = false, mainOrigin = '' } = ctx;
    const grokPrefix = '/aiserver.v1.GrokBotService/';
    const dashPrefix = '/aiserver.v1.DashboardService/';
    const appPrefix = '/aiserver.v1.AppPublishService/';

    if (path === `${grokPrefix}SearchGrokBotTranscripts`) {
      const found = this.device(request, web);
      this.limiter.check(`search-transcripts:${found.id}`, 60);
      this.connections.track(found.id, response);
      check(request.method === 'POST', 405, '不支持的请求方法');
      const input = await jsonBody(request, 64 * 1024, { allowEmpty: true });
      return sendJson(response, 200, await this.#searchTranscripts(found, input)), true;
    }

    if (path === `${grokPrefix}AcceptGrokBotAutomationSuggestion`) {
      const found = this.device(request, web);
      this.limiter.check(`accept-suggestion:${found.id}`, 30);
      this.connections.track(found.id, response);
      check(request.method === 'POST', 405, '不支持的请求方法');
      const input = await jsonBody(request, 64 * 1024, { allowEmpty: true });
      return sendJson(response, 200, await this.#acceptAutomationSuggestion(found, input)), true;
    }

    const skillMethods = new Set([
      'ListGrokBotAgentSkills',
      'ListGrokBotUserSkills',
      'AddGrokBotAgentSkill',
      'UpdateGrokBotAgentSkill',
      'RemoveGrokBotAgentSkill',
      'ListGrokBotSkillRevisions',
      'RevertGrokBotSkill',
      'RemoveGrokBotAgentReferenceItem',
    ]);
    if (path.startsWith(grokPrefix) && skillMethods.has(path.slice(grokPrefix.length))) {
      const method = path.slice(grokPrefix.length);
      const found = this.device(request, web);
      this.limiter.check(`skills:${found.id}`, 60);
      this.connections.track(found.id, response);
      check(request.method === 'POST', 405, '不支持的请求方法');
      const input = await jsonBody(request, 512 * 1024, { allowEmpty: true });
      return sendJson(response, 200, await this.#handleSkillRpc(found, method, input)), true;
    }

    const canvasGrokMethods = new Set(['RunGrokBotAgentAutomationFromPage', 'ReportGrokBotPageOpened']);
    const canvasDashMethods = new Set([
      'ResolvePageAddress', 'SetPageAddress', 'GetCanvasMetadata', 'GetCanvasPayload',
      'ListUserCanvases', 'SetCanvasVisibility', 'RefreshCanvasSources', 'RunCanvasConnectorAction',
    ]);
    const isCanvasGrok = path.startsWith(grokPrefix) && canvasGrokMethods.has(path.slice(grokPrefix.length));
    const isCanvasDash = path.startsWith(dashPrefix) && canvasDashMethods.has(path.slice(dashPrefix.length));
    if (isCanvasGrok || isCanvasDash) {
      const method = path.slice((isCanvasGrok ? grokPrefix : dashPrefix).length);
      const found = this.device(request, web);
      this.limiter.check(`canvas-rpc:${found.id}`, 120);
      this.connections.track(found.id, response);
      check(request.method === 'POST', 405, '不支持的请求方法');
      const input = await jsonBody(request, 256 * 1024, { allowEmpty: true });
      return sendJson(response, 200, await this.#handleCanvasRpc(found, request, method, input, { web, mainOrigin })), true;
    }

    const appMethods = new Set([
      'PublishApp', 'ListApps', 'GetPublishStatus', 'UpdateApp',
      'ListPublishProposals', 'ConfirmPublishProposal', 'DismissPublishProposal',
    ]);
    if (path.startsWith(appPrefix) && appMethods.has(path.slice(appPrefix.length))) {
      const method = path.slice(appPrefix.length);
      const found = this.device(request, web);
      this.limiter.check(`app-publish:${found.id}`, 30);
      this.connections.track(found.id, response);
      check(request.method === 'POST', 405, '不支持的请求方法');
      const input = await jsonBody(request, 14 * 1024 * 1024, { allowEmpty: true });
      return sendJson(response, 200, await this.#handleAppPublishRpc(found, request, method, input, { web })), true;
    }

    return false;
  }
}
