import fs from 'node:fs';
import path from 'node:path';
import type { BotAvatarStyle } from '@rokbot/protocol';
import { normalizeAvatarStyle, type AgentRecord } from '../../storage/db.js';
import { stripTemplateSecrets } from '../../storage/vault.js';
import {
  badRequest,
  forbidden,
  HttpError,
  notFound,
  optBool,
  optStr,
  str,
  strArray,
  type Args,
} from '../../util/http.js';
import { uuid } from '../../util/ids.js';
import { removeSharedBrowserStoreForAgent } from '../shared-browser-sync.js';
import type { RpcCall } from './context.js';

const ORGANIC_SHAPES = ['blob', 'cloud', 'hex', 'heart', 'star', 'tile'] as const;
const ORGANIC_COLORS = ['#3B82F6', '#8B5CF6', '#EC4899', '#F59E0B', '#10B981', '#06B6D4', '#EF4444'] as const;

function nameHash(name: string): number {
  let h = 2166136261;
  for (let i = 0; i < name.length; i++) {
    h ^= name.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function organicShapeFor(name: string): string {
  return ORGANIC_SHAPES[nameHash(name) % ORGANIC_SHAPES.length]!;
}

export function organicColorFor(name: string): string {
  // Different mix so shape and color are not locked to each other.
  return ORGANIC_COLORS[(nameHash(`color:${name}`) >>> 3) % ORGANIC_COLORS.length]!;
}

type Dispatch = (method: string, body: unknown, auth: RpcCall['auth'], req: RpcCall['req']) => Promise<unknown>;

export function listAgents({ deps, method, args, auth, slim }: RpcCall): unknown {
  if (optStr(args, 'viewAsUserId', method)?.trim()) {
    throw forbidden(`${method}: cross-tenant bot inspection is disabled to protect user privacy`);
  }
  const recs = deps.db.listAgentRecordsForUser(auth.user.id, auth.user.role);
  return recs.map((r) => deps.db.toAgentSummary(r, slim));
}

export function countAgents({ deps, method, args, auth }: RpcCall): unknown {
  if (optStr(args, 'viewAsUserId', method)?.trim()) {
    throw forbidden(`${method}: cross-tenant bot inspection is disabled to protect user privacy`);
  }
  return deps.db.listAgentRecordsForUser(auth.user.id, auth.user.role).length;
}

export function getAgent({ deps, method, args, auth, slim }: RpcCall): unknown {
  const id = str(args, 'id', method, { min: 1 });
  if (optStr(args, 'viewAsUserId', method)?.trim()) {
    throw forbidden(`${method}: cross-tenant bot inspection is disabled to protect user privacy`);
  }
  const rec = deps.auth.assertAgentAccess(auth, id);
  return deps.db.toAgentSummary(rec, slim);
}

export function createAgent({ deps, method, args, auth, slim }: RpcCall): unknown {
  const name = str(args, 'name', method, { min: 1, max: 120 }).trim();
  if (!name) throw badRequest(`${method}: args.name: must be non-empty string`);
  const title = optStr(args, 'title', method, { max: 200 }) ?? '';
  const description = optStr(args, 'description', method, { max: 1000 }) ?? '';
  const instructions = optStr(args, 'instructions', method, { max: 32000 }) ?? '';
  const avatarShape = optStr(args, 'avatarShape', method, { min: 1, max: 40 }) ?? organicShapeFor(name);
  const avatarColor = optStr(args, 'avatarColor', method, { min: 1, max: 40 }) ?? organicColorFor(name);
  const explicitAvatarStyle = optStr(args, 'avatarStyle', method);
  const defaultStyleRaw = deps.db.getHostSettings(auth.user.id).defaultBotAvatarStyle;
  const avatarStyle = normalizeAvatarStyle(
    explicitAvatarStyle ?? (typeof defaultStyleRaw === 'string' ? defaultStyleRaw : undefined),
  );
  const isIntroductionSuppressed = optBool(args, 'isIntroductionSuppressed', method);
  const isKickstartRequested = optBool(args, 'isKickstartRequested', method);
  const now = Date.now();
  const id = `bot-${uuid().slice(0, 12)}`;
  const rec: AgentRecord = {
    id,
    ownerUserId: auth.user.id,
    name,
    title,
    description,
    instructions,
    role: 'assistant',
    avatarPath: null,
    avatarVersion: 1,
    avatarShape,
    avatarColor,
    avatarStyle,
    isActive: false,
    isRunning: false,
    isComposingMessage: false,
    hasUnread: false,
    unreadCount: 0,
    lastViewedAtMs: now,
    lastActivityAtMs: now,
    awaitingUserResponse: null,
    activeProgress: null,
    notificationsEnabled: true,
    notifyOnUpdatesEnabled: true,
    isHiddenFromSidebar: false,
    origin: 'user',
    isGroup: false,
    voice: {},
    createdAtMs: now,
    updatedAtMs: now,
  };
  deps.db.insertAgent(rec);
  const summary = deps.db.toAgentSummary(rec, slim);
  deps.bus.publish(
    'agent-upserted',
    { activeAgentId: id, agent: summary },
    { ownerUserId: auth.user.id, agentId: id },
  );
  if (isIntroductionSuppressed === true) {
    deps.kernel.suppressOnboarding(id);
  } else if (isKickstartRequested !== false) {
    deps.kernel.scheduleOnboarding(id, auth.user.id, { force: isKickstartRequested === true });
  }
  return { agent: summary, transcript: [] };
}

export async function createAgentFromTemplate(
  { deps, method, args, auth, req }: RpcCall,
  dispatch: Dispatch,
): Promise<unknown> {
  const BUILTIN_TEMPLATE_PRESETS: Record<
    string,
    { name: string; title: string; description: string; instructions: string }
  > = {
    general: {
      name: 'General Assistant',
      title: 'All-round Assistant',
      description: 'Versatile everyday assistant for questions, planning, and tasks.',
      instructions:
        'You are a helpful, concise, and reliable all-round assistant. Clarify ambiguity when needed and give actionable answers.',
    },
    'code-review': {
      name: 'Code Reviewer',
      title: 'Code Review Specialist',
      description: 'Reviews diffs for bugs, security risks, edge cases, and maintainability.',
      instructions:
        'You are an expert code reviewer. Focus on correctness, security vulnerabilities, race conditions, error handling, and test coverage. Prioritize concrete, high-signal feedback.',
    },
    writing: {
      name: 'Writing Polisher',
      title: 'Editorial & Writing Coach',
      description: 'Refines clarity, tone, structure, and grammar across drafts.',
      instructions:
        'You are a skilled editor and writing coach. Improve clarity, flow, and conciseness while preserving the author’s voice and intent.',
    },
    research: {
      name: 'Research Analyst',
      title: 'Deep Research Analyst',
      description: 'Synthesizes findings, compares trade-offs, and structures evidence.',
      instructions:
        'You are a thorough research analyst. Break complex topics into structured comparisons, state assumptions explicitly, and distinguish verified facts from hypotheses.',
    },
  };
  const tplId = optStr(args, 'templateId', method) ?? optStr(args, 'agentId', method) ?? 'template';
  const tplRow = deps.db.db
    .prepare('SELECT * FROM bot_templates WHERE (id = ? OR share_id = ?) AND (user_id = ? OR is_public = 1)')
    .get(tplId, tplId, auth.user.id) as Record<string, unknown> | undefined;
  let payload: Record<string, unknown> | null = null;
  if (tplRow) {
    try {
      payload = stripTemplateSecrets(JSON.parse(String(tplRow.payload_json ?? '{}')) as Record<string, unknown>);
    } catch {
      payload = null;
    }
  } else if (BUILTIN_TEMPLATE_PRESETS[tplId]) {
    payload = BUILTIN_TEMPLATE_PRESETS[tplId]!;
  }
  const name = optStr(args, 'name', method) ?? (payload?.name ? String(payload.name) : `Bot (${tplId})`);
  const isIntroductionSuppressed = optBool(args, 'isIntroductionSuppressed', method);
  const isKickstartRequested = optBool(args, 'isKickstartRequested', method);
  const created = (await dispatch(
    'createAgent',
    {
      name,
      title: payload?.title ? String(payload.title) : 'From template',
      description: payload?.description ? String(payload.description) : '',
      instructions: payload?.instructions ? String(payload.instructions) : '',
      ...(payload?.avatarShape ? { avatarShape: String(payload.avatarShape) } : {}),
      ...(payload?.avatarColor ? { avatarColor: String(payload.avatarColor) } : {}),
      ...(payload?.avatarStyle ? { avatarStyle: String(payload.avatarStyle) } : {}),
      isKickstartRequested: false,
    },
    auth,
    req,
  )) as { agent: { id: string } };
  if (payload && Array.isArray(payload.skills)) {
    const now = Date.now();
    for (const sk of payload.skills) {
      if (!sk || typeof sk !== 'object') continue;
      const srec = sk as Record<string, unknown>;
      const skId = uuid();
      deps.db.db
        .prepare('INSERT INTO skills (id, agent_id, name, description, content, published_by_user_id, published, version, author_type, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, 0, 1, \'template\', ?, ?)')
        .run(skId, created.agent.id, String(srec.name ?? 'Skill'), String(srec.description ?? ''), String(srec.content ?? ''), auth.user.id, now, now);
    }
  }
  if (isIntroductionSuppressed === true) {
    deps.kernel.suppressOnboarding(created.agent.id);
  } else if (isKickstartRequested !== false) {
    deps.kernel.scheduleOnboarding(created.agent.id, auth.user.id, { force: isKickstartRequested === true });
  }
  return created;
}

export function duplicateAgent({ deps, method, args, auth, req }: RpcCall, dispatch: Dispatch): unknown {
  const id = str(args, 'id', method, { min: 1 });
  const src = deps.auth.assertAgentAccess(auth, id);
  const copyName = `${src.name.length > 115 ? src.name.slice(0, 115).trimEnd() : src.name} Copy`;
  return dispatch(
    'createAgent',
    {
      name: copyName,
      title: src.title,
      description: src.description,
      instructions: src.instructions ?? '',
      avatarShape: src.avatarShape,
      avatarColor: src.avatarColor,
      avatarStyle: src.avatarStyle,
    },
    auth,
    req,
  );
}

export function updateAgent({ deps, method, args, auth, slim }: RpcCall): unknown {
  const id = str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  const profileRaw = args.profile;
  const patch: Partial<AgentRecord> = {};
  if (profileRaw && typeof profileRaw === 'object' && !Array.isArray(profileRaw)) {
    const profile = profileRaw as Args;
    if (profile.name !== undefined) patch.name = str(profile, 'name', `${method}.profile`, { min: 1, max: 120 });
    if (profile.title !== undefined) patch.title = str(profile, 'title', `${method}.profile`, { max: 200 });
    if (profile.description !== undefined) patch.description = str(profile, 'description', `${method}.profile`, { max: 1000 });
    if (profile.instructions !== undefined) patch.instructions = str(profile, 'instructions', `${method}.profile`, { max: 32000 });
    if (profile.avatarShape !== undefined) patch.avatarShape = str(profile, 'avatarShape', `${method}.profile`, { min: 1, max: 40 });
    if (profile.avatarColor !== undefined) patch.avatarColor = str(profile, 'avatarColor', `${method}.profile`, { min: 1, max: 40 });
    if (profile.avatarStyle !== undefined) patch.avatarStyle = normalizeAvatarStyle(str(profile, 'avatarStyle', `${method}.profile`));
    // Silently ignore stale `executionMode` from legacy callers.
  } else if (args.avatarStyle === undefined && args.executionMode === undefined) {
    throw badRequest(`${method}: args.profile: must be object`);
  }
  if (args.avatarStyle !== undefined) {
    patch.avatarStyle = normalizeAvatarStyle(str(args, 'avatarStyle', method));
  }
  // Silently ignore stale top-level `args.executionMode` from legacy callers.
  const updated = deps.db.updateAgentFields(id, patch)!;
  const summary = deps.db.toAgentSummary(updated, slim);
  deps.bus.publish(
    'agent-upserted',
    { activeAgentId: id, agent: summary },
    { ownerUserId: updated.ownerUserId, agentId: id },
  );
  return summary;
}

export function setAvatarStyle({ deps, method, args, auth, slim }: RpcCall): unknown {
  const id = optStr(args, 'id', method) ?? str(args, 'agentId', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  const avatarStyle = normalizeAvatarStyle(str(args, 'avatarStyle', method, { min: 1 }));
  const updated = deps.db.updateAgentFields(id, { avatarStyle: avatarStyle as BotAvatarStyle })!;
  const summary = deps.db.toAgentSummary(updated, slim);
  deps.bus.publish(
    'agent-upserted',
    { activeAgentId: id, agent: summary },
    { ownerUserId: updated.ownerUserId, agentId: id },
  );
  return summary;
}

function isSupportedAvatarMagic(buf: Buffer): boolean {
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return true; // PNG
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return true; // JPEG
  }
  if (buf.length >= 6) {
    const head6 = buf.subarray(0, 6).toString('ascii');
    if (head6 === 'GIF87a' || head6 === 'GIF89a') return true;
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return true;
  }
  return false;
}

export function setAgentAvatarBytes({ deps, method, args, auth, slim }: RpcCall): unknown {
  const id = str(args, 'id', method, { min: 1 });
  const rec = deps.auth.assertAgentAccess(auth, id);
  const pngBase64 = str(args, 'pngBase64', method);
  let avatarPath = rec.avatarPath;
  if (pngBase64.trim().length === 0) {
    if (avatarPath && fs.existsSync(avatarPath)) fs.unlinkSync(avatarPath);
    avatarPath = null;
  } else {
    const trimmed = pngBase64.trim();
    const cleaned = trimmed.replace(/^data:image\/(?:png|jpeg|jpg|webp|gif);base64,/i, '');
    if (cleaned.startsWith('data:')) {
      throw badRequest(`${method}: args.pngBase64: unsupported image data URI`);
    }
    const buf = Buffer.from(cleaned, 'base64');
    if (buf.length > 5 * 1024 * 1024) throw new HttpError(413, 'avatar exceeds 5 MB');
    if (!isSupportedAvatarMagic(buf)) {
      throw badRequest(`${method}: args.pngBase64: must be valid PNG, JPEG, WebP, or GIF image bytes`);
    }
    const dir = path.join(deps.db.agentsDir, id);
    fs.mkdirSync(dir, { recursive: true });
    avatarPath = path.join(dir, 'avatar.png');
    fs.writeFileSync(avatarPath, buf);
  }
  const updated = deps.db.updateAgentFields(id, {
    avatarPath,
    avatarVersion: rec.avatarVersion + 1,
  })!;
  const fullSummary = deps.db.toAgentSummary(updated, false);
  deps.bus.publish(
    'agent-upserted',
    { activeAgentId: id, agent: fullSummary },
    { ownerUserId: updated.ownerUserId, agentId: id },
  );
  return slim ? { ...fullSummary, avatarDataUrl: null } : fullSummary;
}

export function deleteAgents({ deps, method, args, auth }: RpcCall): unknown {
  const ids = strArray(args, 'ids', method);
  const accessible: string[] = [];
  const ownerById = new Map<string, string>();
  const forkIdByAgent = new Map<string, number>();
  for (const id of ids) {
    const rec = deps.db.canUserAccessAgent(auth.user.id, auth.user.role, id);
    if (rec) {
      accessible.push(id);
      ownerById.set(id, rec.ownerUserId);
      try {
        const row = deps.db.db
          .prepare('SELECT fork_id FROM boxes WHERE agent_id = ?')
          .get(id) as { fork_id?: number | null } | undefined;
        if (typeof row?.fork_id === 'number' && Number.isFinite(row.fork_id)) {
          forkIdByAgent.set(id, row.fork_id);
        }
      } catch {
        // ignore if boxes table is unavailable
      }
    }
  }
  for (const id of accessible) {
    deps.kernel.interruptAgentRun(id, { discardSteers: true });
  }
  const deletedIds = deps.db.deleteAgents(accessible);
  const affectedOwners = new Set<string>();
  const boxManager = (deps as {
    boxManager?: {
      cleanupDeletedAgent?: (agentId: string, opts?: { ownerUserId?: string; forkId?: number }) => Promise<void>;
    };
  }).boxManager;
  for (const id of deletedIds) {
    const ownerUserId = ownerById.get(id) ?? auth.user.id;
    affectedOwners.add(ownerUserId);
    deps.kernel.resetAgentRuntime(id, { deleted: true });
    void boxManager?.cleanupDeletedAgent?.(id, { ownerUserId, forkId: forkIdByAgent.get(id) });
    removeSharedBrowserStoreForAgent(deps.db.dataDir, ownerUserId, id);
    deps.bus.publish('agent-deleted', { id }, { ownerUserId });
  }
  for (const ownerUserId of affectedOwners) {
    deps.bus.publishAgentsSnapshot(ownerUserId);
  }
  return { ok: true, deletedIds };
}

export function createGroup({ deps, method, args, auth, slim }: RpcCall): unknown {
  const memberAgentIds = strArray(args, 'memberAgentIds', method);
  const uniqueIds = [...new Set(memberAgentIds.map((m) => m.trim()).filter(Boolean))];
  if (uniqueIds.length < 2 || uniqueIds.length > 6) {
    throw badRequest(`${method}: args.memberAgentIds: must contain 2..6 distinct bot ids`);
  }
  const members: AgentRecord[] = [];
  for (const mid of uniqueIds) {
    const m = deps.auth.assertAgentAccess(auth, mid);
    if (m.isGroup) throw badRequest(`${method}: group members cannot be groups (${mid})`);
    members.push(m);
  }
  const rawName = optStr(args, 'name', method, { max: 120 })?.trim();
  const name = rawName && rawName.length > 0 ? rawName : members.map((m) => m.name).join(', ').slice(0, 120);
  const description = optStr(args, 'description', method, { max: 1000 }) ?? '';
  const now = Date.now();
  const id = `grp-${uuid().slice(0, 12)}`;
  const rec: AgentRecord = {
    id,
    ownerUserId: auth.user.id,
    name,
    title: 'Group Chat',
    description,
    role: 'assistant',
    avatarPath: null,
    avatarVersion: 1,
    avatarShape: optStr(args, 'avatarShape', method, { min: 1, max: 40 }) ?? organicShapeFor(name),
    avatarColor: optStr(args, 'avatarColor', method, { min: 1, max: 40 }) ?? organicColorFor(name),
    avatarStyle: normalizeAvatarStyle(optStr(args, 'avatarStyle', method) ?? 'orb'),
    isActive: false,
    isRunning: false,
    isComposingMessage: false,
    hasUnread: false,
    unreadCount: 0,
    lastViewedAtMs: now,
    lastActivityAtMs: now,
    awaitingUserResponse: null,
    activeProgress: null,
    notificationsEnabled: true,
    notifyOnUpdatesEnabled: true,
    isHiddenFromSidebar: false,
    origin: 'user',
    isGroup: true,
    voice: {},
    createdAtMs: now,
    updatedAtMs: now,
  };
  deps.db.insertAgent(rec, uniqueIds);
  const fullSummary = deps.db.toAgentSummary(rec, false);
  deps.bus.publish('agent-upserted', { activeAgentId: id, agent: fullSummary }, { ownerUserId: auth.user.id, agentId: id });
  return { agent: slim ? { ...fullSummary, avatarDataUrl: null } : fullSummary, transcript: [] };
}

export function setGroupMembers({ deps, method, args, auth, slim }: RpcCall): unknown {
  const id = str(args, 'id', method, { min: 1 });
  const grp = deps.auth.assertAgentAccess(auth, id);
  if (!grp.isGroup) throw notFound(`group not found: ${id}`);
  const memberAgentIds = strArray(args, 'memberAgentIds', method);
  const uniqueIds = [...new Set(memberAgentIds.map((m) => m.trim()).filter(Boolean))];
  if (uniqueIds.length < 2 || uniqueIds.length > 6) {
    throw badRequest(`${method}: args.memberAgentIds: must contain 2..6 distinct bot ids`);
  }
  for (const mid of uniqueIds) {
    const m = deps.auth.assertAgentAccess(auth, mid);
    if (m.isGroup) throw badRequest(`${method}: group members cannot be groups (${mid})`);
  }
  deps.db.setGroupMembers(id, uniqueIds);
  const updated = deps.db.getAgentRecord(id)!;
  const fullSummary = deps.db.toAgentSummary(updated, false);
  deps.bus.publish('agent-upserted', { activeAgentId: id, agent: fullSummary }, { ownerUserId: updated.ownerUserId, agentId: id });
  return { agent: slim ? { ...fullSummary, avatarDataUrl: null } : fullSummary };
}

export function setAgentInstructions({ deps, method, args, auth, slim }: RpcCall): unknown {
  const id = optStr(args, 'id', method) ?? str(args, 'agentId', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  const instructions = optStr(args, 'instructions', method, { max: 32000 }) ?? '';
  const updated = deps.db.updateAgentFields(id, { instructions })!;
  return { ok: true, agent: deps.db.toAgentSummary(updated, slim) };
}

export function listBotTemplates({ deps, auth }: RpcCall): unknown {
  const rows = deps.db.db
    .prepare('SELECT id, share_id, name, title, description, payload_json, is_public, created_at_ms, updated_at_ms FROM bot_templates WHERE user_id = ? OR is_public = 1 ORDER BY updated_at_ms DESC')
    .all(auth.user.id) as Record<string, unknown>[];
  return {
    templates: rows.map((r) => ({
      id: String(r.id),
      ...(r.share_id ? { shareId: String(r.share_id) } : {}),
      name: String(r.name),
      title: String(r.title ?? ''),
      description: String(r.description ?? ''),
      public: Boolean(r.is_public),
      createdAtMs: Number(r.created_at_ms),
      updatedAtMs: Number(r.updated_at_ms),
    })),
  };
}

export async function getAgentAvatar({ deps, method, args, auth }: RpcCall): Promise<unknown> {
  const id = str(args, 'id', method, { min: 1 });
  const rec = deps.auth.assertAgentAccess(auth, id);
  if (rec.avatarPath) {
    try {
      const buf = await fs.promises.readFile(rec.avatarPath);
      return { dataUrl: `data:image/png;base64,${buf.toString('base64')}` };
    } catch {
      return { dataUrl: null };
    }
  }
  return { dataUrl: null };
}
