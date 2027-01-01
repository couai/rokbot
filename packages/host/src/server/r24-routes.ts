import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuthContext } from '../auth/service.js';
import type { AgentRecord, HostDatabase } from '../storage/db.js';
import { normalizeAvatarStyle } from '../storage/db.js';
import { VALID_ENV_VAR_RE, mapVaultSecretRow, sanitizeEnvVarName, stripTemplateSecrets, upsertVaultSecret } from '../storage/vault.js';
import { badRequest, conflict, forbidden, notFound, readJson, sendJson } from '../util/http.js';
import { computeUnifiedDiff } from '../util/diff.js';
import { newToken, uuid } from '../util/ids.js';
import { decryptVaultSecret, encryptVaultSecret } from '../util/vault-crypto.js';
import type { LocalDeps } from './route-deps.js';
import { organicColorFor, organicShapeFor } from './rpc/agents.js';

const MAX_TEMPLATE_IMPORT_SKILLS = 100;
const MAX_TEMPLATE_IMPORT_SKILL_BYTES = 256 * 1024;

export { getDecryptedEnvForAgent, mapVaultSecretRow, sanitizeEnvVarName, stripTemplateSecrets, upsertVaultSecret } from '../storage/vault.js';

export function exportAgentTemplatePayload(db: HostDatabase, agentId: string, meta?: { name?: string; description?: string }) {
  const ag = db.getAgentRecord(agentId);
  if (!ag) return null;
  const skillRows = db.db
    .prepare("SELECT name, description, content FROM skills WHERE agent_id = ? AND status = 'active' ORDER BY created_at_ms ASC")
    .all(agentId) as Record<string, unknown>[];
  const autoRows = db.db
    .prepare('SELECT name, prompt, trigger_type, cron, time_zone, schedule_meta_json, event_trigger_json FROM automations WHERE agent_id = ? ORDER BY created_at_ms ASC')
    .all(agentId) as Record<string, unknown>[];
  const connRows = db.db
    .prepare('SELECT id FROM connectors WHERE enabled = 1')
    .all() as { id: string }[];

  return stripTemplateSecrets({
    name: meta?.name?.trim() || `${ag.name} Template`,
    title: ag.title,
    description: meta?.description ?? ag.description,
    avatarStyle: ag.avatarStyle ?? 'orb',
    avatarShape: ag.avatarShape,
    avatarColor: ag.avatarColor,
    instructions: ag.instructions ?? '',
    skills: skillRows.map((s) => ({
      name: String(s.name),
      description: String(s.description ?? ''),
      content: String(s.content ?? ''),
    })),
    connectors: connRows.map((c) => String(c.id)),
    automations: autoRows.map((a) => ({
      name: String(a.name),
      prompt: String(a.prompt),
      triggerType: String(a.trigger_type ?? 'cron'),
      ...(a.cron ? { cron: String(a.cron) } : {}),
      ...(a.time_zone ? { timeZone: String(a.time_zone) } : {}),
    })),
  });
}

function mapTemplateRow(r: Record<string, unknown>, origin: string) {
  let payload: Record<string, unknown> = {};
  try {
    payload = JSON.parse(String(r.payload_json ?? '{}')) as Record<string, unknown>;
  } catch {
    payload = {};
  }
  const shareId = r.share_id ? String(r.share_id) : undefined;
  return {
    ...payload,
    id: String(r.id),
    ...(shareId ? { shareId } : {}),
    name: String(r.name),
    title: String(r.title ?? ''),
    description: String(r.description ?? ''),
    public: Boolean(r.is_public),
    ...(Boolean(r.is_public) && shareId ? { shareUrl: `${origin}/templates/${encodeURIComponent(shareId)}` } : {}),
    createdAtMs: Number(r.created_at_ms),
    updatedAtMs: Number(r.updated_at_ms),
  };
}

export function mapSkillReviewRow(r: Record<string, unknown>) {
  const isGlobal = Boolean(r.is_global_skill) || (r.skill_id != null && r.skill_scope === 'global');
  return {
    id: String(r.id),
    skillId: r.skill_id ? String(r.skill_id) : null,
    agentId: String(r.agent_id),
    ...(typeof r.agent_name === 'string' && r.agent_name ? { agentName: r.agent_name } : {}),
    skillName: String(r.skill_name),
    description: String(r.description ?? ''),
    proposedContent: String(r.proposed_content),
    previousContent: String(r.previous_content ?? ''),
    reason: String(r.reason ?? ''),
    authorType: String(r.author_type ?? 'agent'),
    turnId: r.turn_id ? String(r.turn_id) : null,
    status: String(r.status ?? 'pending'),
    isGlobal,
    scope: isGlobal ? ('global' as const) : ('agent' as const),
    createdAtMs: Number(r.created_at_ms),
    resolvedAtMs: r.resolved_at_ms !== null && r.resolved_at_ms !== undefined ? Number(r.resolved_at_ms) : null,
  };
}

export function createSkillReviewProposal(
  deps: { db: HostDatabase; bus: LocalDeps['bus'] },
  params: {
    agentId: string;
    skillId?: string | null;
    skillName: string;
    description?: string;
    proposedContent: string;
    reason?: string;
    authorType?: string;
    turnId?: string | null;
    actorUserId?: string;
    actorRole?: 'admin' | 'member';
  },
) {
  const now = Date.now();
  const id = `srev-${uuid().slice(0, 12)}`;
  let existingSkill: Record<string, unknown> | undefined;
  if (params.skillId) {
    existingSkill = deps.db.db.prepare('SELECT * FROM skills WHERE id = ?').get(params.skillId) as Record<string, unknown> | undefined;
    if (existingSkill) {
      const skillAgentId = existingSkill.agent_id ? String(existingSkill.agent_id) : null;
      if (skillAgentId) {
        const skAgent = deps.db.getAgentRecord(skillAgentId);
        if (!skAgent || (params.actorUserId && skAgent.ownerUserId !== params.actorUserId && params.actorRole !== 'admin')) {
          throw forbidden('access denied to target skill');
        }
        if (skillAgentId !== params.agentId && params.actorRole !== 'admin') {
          throw forbidden('skill does not belong to target agent');
        }
      } else if (params.actorRole && params.actorRole !== 'admin') {
        throw forbidden('admin permission required to propose edits to global skill');
      }
    }
  }
  if (!existingSkill) {
    if (!params.actorRole || params.actorRole === 'admin') {
      existingSkill = deps.db.db
        .prepare(
          `SELECT * FROM skills
           WHERE name = ? AND (agent_id = ? OR agent_id IS NULL)
           ORDER BY CASE WHEN agent_id = ? THEN 0 ELSE 1 END, published DESC, updated_at_ms DESC
           LIMIT 1`,
        )
        .get(params.skillName, params.agentId, params.agentId) as Record<string, unknown> | undefined;
    } else {
      existingSkill = deps.db.db
        .prepare('SELECT * FROM skills WHERE agent_id = ? AND name = ?')
        .get(params.agentId, params.skillName) as Record<string, unknown> | undefined;
    }
  }
  const resolvedSkillId = existingSkill ? String(existingSkill.id) : null;
  const previousContent = existingSkill ? String(existingSkill.content ?? '') : '';

  deps.db.db
    .prepare(
      `INSERT INTO skill_reviews (id, skill_id, agent_id, skill_name, description, proposed_content, previous_content, reason, author_type, turn_id, status, created_at_ms, resolved_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL)`,
    )
    .run(
      id,
      resolvedSkillId,
      params.agentId,
      params.skillName.trim() || 'Skill',
      params.description ?? (existingSkill ? String(existingSkill.description ?? '') : ''),
      params.proposedContent,
      previousContent,
      params.reason ?? '',
      params.authorType ?? 'agent',
      params.turnId ?? null,
      now,
    );
  const row = deps.db.db
    .prepare(
      `SELECT sr.*, CASE WHEN sr.skill_id IS NOT NULL AND s.agent_id IS NULL THEN 1 ELSE 0 END AS is_global_skill, g.name AS agent_name
       FROM skill_reviews sr
       LEFT JOIN skills s ON s.id = sr.skill_id
       LEFT JOIN agents g ON g.id = sr.agent_id
       WHERE sr.id = ?`,
    )
    .get(id) as Record<string, unknown>;
  const review = mapSkillReviewRow(row);
  const ag = deps.db.getAgentRecord(params.agentId);
  const ownerUserId = ag?.ownerUserId;
  deps.bus.publish(
    'skills-review',
    { agentId: params.agentId, reviewId: id, status: 'pending', isGlobal: review.isGlobal, scope: review.scope },
    { ownerUserId, agentId: params.agentId },
  );
  if (ownerUserId) {
    const actItem = deps.db.createActivityItem({
      userId: ownerUserId,
      agentId: params.agentId,
      kind: 'skills-review',
      title: review.isGlobal ? `[Global] Skill review pending: ${review.skillName}` : `Skill review pending: ${review.skillName}`,
      body: review.reason || review.description || 'Skill proposal awaiting review',
      payload: { reviewId: id, skillId: resolvedSkillId, isGlobal: review.isGlobal, scope: review.scope },
    });
    deps.bus.publish(
      'activity-inbox',
      { action: 'created', itemId: actItem.id, agentId: params.agentId },
      { ownerUserId, agentId: params.agentId },
    );
  }
  return review;
}

export function applySkillReviewDecision(
  deps: { db: HostDatabase; bus: LocalDeps['bus'] },
  reviewId: string,
  decision: 'approved' | 'rejected',
  userId: string,
  actorRole: 'admin' | 'member' = 'member',
) {
  const { review, agentId, skillId } = deps.db.db.transaction(() => {
    const row = deps.db.db.prepare('SELECT * FROM skill_reviews WHERE id = ?').get(reviewId) as Record<string, unknown> | undefined;
    if (!row) throw notFound(`skill review not found: ${reviewId}`);
    if (String(row.status) !== 'pending') {
      throw conflict('skill review already resolved');
    }
    const now = Date.now();
    const rowAgentId = String(row.agent_id);
    const skillName = String(row.skill_name);
    const proposedContent = String(row.proposed_content);
    const desc = String(row.description ?? '');

    let resolvedSkillId = row.skill_id ? String(row.skill_id) : null;
    if (decision === 'approved') {
      if (resolvedSkillId) {
        const skillRow = deps.db.db.prepare('SELECT * FROM skills WHERE id = ?').get(resolvedSkillId) as Record<string, unknown> | undefined;
        if (skillRow) {
          const skillAgentId = skillRow.agent_id ? String(skillRow.agent_id) : null;
          if (skillAgentId) {
            const skAg = deps.db.getAgentRecord(skillAgentId);
            if (!skAg || (skAg.ownerUserId !== userId && actorRole !== 'admin')) {
              throw forbidden('access denied to target skill');
            }
            if (skillAgentId !== rowAgentId && actorRole !== 'admin') {
              throw forbidden('skill does not belong to review agent');
            }
          } else if (actorRole !== 'admin') {
            throw forbidden('admin permission required to modify global skill');
          }
          const nextVer = Number(skillRow.version ?? 1) + 1;
          deps.db.db
            .prepare('UPDATE skills SET content = ?, description = ?, version = ?, author_type = ?, turn_id = ?, updated_at_ms = ? WHERE id = ?')
            .run(proposedContent, desc || String(skillRow.description ?? ''), nextVer, String(row.author_type ?? 'agent'), row.turn_id ? String(row.turn_id) : null, now, resolvedSkillId);
          deps.db.db
            .prepare('INSERT INTO skill_revisions (id, skill_id, version, content, summary, author_id, published, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
            .run(uuid(), resolvedSkillId, nextVer, proposedContent, String(row.reason || 'Approved skill proposal'), userId, Number(skillRow.published ?? 0), now);
        } else {
          resolvedSkillId = null;
        }
      }
      if (!resolvedSkillId) {
        resolvedSkillId = uuid();
        deps.db.db
          .prepare(
            'INSERT INTO skills (id, agent_id, name, description, content, published_by_user_id, published, version, author_type, turn_id, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, 0, 1, ?, ?, ?, ?)',
          )
          .run(resolvedSkillId, rowAgentId, skillName, desc, proposedContent, userId, String(row.author_type ?? 'agent'), row.turn_id ? String(row.turn_id) : null, now, now);
        deps.db.db
          .prepare('INSERT INTO skill_revisions (id, skill_id, version, content, summary, author_id, published, created_at_ms) VALUES (?, ?, 1, ?, ?, ?, 0, ?)')
          .run(uuid(), resolvedSkillId, proposedContent, String(row.reason || 'Approved new skill'), userId, now);
      }
    }

    const updateRes = deps.db.db
      .prepare("UPDATE skill_reviews SET status = ?, skill_id = COALESCE(?, skill_id), resolved_at_ms = ? WHERE id = ? AND status = 'pending'")
      .run(decision, resolvedSkillId, now, reviewId);
    if (updateRes.changes !== 1) {
      throw conflict('skill review already resolved');
    }
    const updated = deps.db.db
      .prepare(
        `SELECT sr.*, CASE WHEN sr.skill_id IS NOT NULL AND s.agent_id IS NULL THEN 1 ELSE 0 END AS is_global_skill, g.name AS agent_name
         FROM skill_reviews sr
         LEFT JOIN skills s ON s.id = sr.skill_id
         LEFT JOIN agents g ON g.id = sr.agent_id
         WHERE sr.id = ?`,
      )
      .get(reviewId) as Record<string, unknown>;
    return {
      review: mapSkillReviewRow(updated),
      agentId: rowAgentId,
      skillId: resolvedSkillId,
    };
  })();

  const ag = deps.db.getAgentRecord(agentId);
  const ownerUserId = ag?.ownerUserId ?? userId;
  deps.bus.publish(
    'skills-review',
    { agentId, reviewId, status: decision, skillId, isGlobal: review.isGlobal, scope: review.scope },
    { ownerUserId, agentId },
  );
  if (ownerUserId) {
    const inboxItems = deps.db.listActivityInbox(ownerUserId, { agentId, limit: 200 });
    for (const item of inboxItems) {
      if (item.status !== 'resolved' && item.payload?.reviewId === reviewId) {
        if (deps.db.resolveActivityItem(ownerUserId, item.id, decision)) {
          deps.bus.publish(
            'activity-inbox',
            { action: 'updated', itemId: item.id, agentId },
            { ownerUserId, agentId },
          );
        }
      }
    }
  }
  return review;
}

export async function handleR24ParityRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  pathname: string,
  method: string,
  origin: string,
  auth: AuthContext,
  deps: LocalDeps,
): Promise<boolean> {
  /* ---------------------- 1. Encrypted Vault Secrets ---------------------- */
  if (pathname === '/local/secrets' && method === 'GET') {
    const scope = url.searchParams.get('scope');
    const agentId = url.searchParams.get('agentId');
    if (agentId) deps.auth.assertAgentAccess(auth, agentId);
    const clauses = ['user_id = ?'];
    const params: unknown[] = [auth.user.id];
    if (scope === 'global' || scope === 'agent') {
      clauses.push('scope = ?');
      params.push(scope);
    }
    if (agentId) {
      clauses.push('(scope = \'global\' OR agent_id = ?)');
      params.push(agentId);
    }
    const rows = deps.db.db
      .prepare(`SELECT * FROM vault_secrets WHERE ${clauses.join(' AND ')} ORDER BY updated_at_ms DESC`)
      .all(...params) as Record<string, unknown>[];
    sendJson(res, 200, { ok: true, secrets: rows.map(mapVaultSecretRow) });
    return true;
  }

  if (pathname === '/local/secrets' && method === 'POST') {
    const body = (await readJson(req, 128 * 1024)) as Record<string, unknown>;
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const value = typeof body.value === 'string' ? body.value : '';
    if (!name) throw badRequest('secret name is required');
    if (!value) throw badRequest('secret value is required');
    const scope = body.scope === 'agent' ? 'agent' : 'global';
    const agentId = typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : null;
    if (scope === 'agent') {
      if (!agentId) throw badRequest('agentId is required for agent-scoped secret');
      deps.auth.assertAgentAccess(auth, agentId);
    }
    if (typeof body.envVarName === 'string' && body.envVarName.trim() && !VALID_ENV_VAR_RE.test(body.envVarName.trim())) {
      throw badRequest('invalid envVarName');
    }
    const secret = upsertVaultSecret(deps.db, {
      userId: auth.user.id,
      name,
      value,
      scope,
      agentId,
      envVarName: typeof body.envVarName === 'string' ? body.envVarName.trim() : undefined,
      description: typeof body.description === 'string' ? body.description : '',
    });
    sendJson(res, 201, { ok: true, secret });
    return true;
  }

  const secretMatch = /^\/local\/secrets\/([^/]+)(\/reveal)?$/.exec(pathname);
  if (secretMatch) {
    const secretId = decodeURIComponent(secretMatch[1]!);
    const sub = secretMatch[2] ?? '';
    const row = deps.db.db
      .prepare('SELECT * FROM vault_secrets WHERE id = ? AND user_id = ?')
      .get(secretId, auth.user.id) as Record<string, unknown> | undefined;
    if (!row) throw notFound(`secret not found: ${secretId}`);

    if (sub === '/reveal' && method === 'POST') {
      const value = decryptVaultSecret(deps.db.dataDir, {
        cipherText: String(row.cipher_text),
        iv: String(row.iv),
        authTag: String(row.auth_tag),
      });
      sendJson(res, 200, { ok: true, secret: mapVaultSecretRow(row), value });
      return true;
    }

    if (!sub && (method === 'PATCH' || method === 'PUT')) {
      const body = (await readJson(req, 128 * 1024)) as Record<string, unknown>;
      const now = Date.now();
      const nextName = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : String(row.name);
      const nextScope = body.scope === 'agent' ? 'agent' : body.scope === 'global' ? 'global' : (row.scope === 'agent' ? 'agent' : 'global');
      const nextAgentId =
        nextScope === 'global'
          ? null
          : typeof body.agentId === 'string' && body.agentId.trim()
            ? body.agentId.trim()
            : row.agent_id
              ? String(row.agent_id)
              : null;
      if (nextScope === 'agent' && !nextAgentId) {
        throw badRequest('agentId is required for agent-scoped secret');
      }
      if (nextAgentId) deps.auth.assertAgentAccess(auth, nextAgentId);
      if (typeof body.envVarName === 'string' && body.envVarName.trim() && !VALID_ENV_VAR_RE.test(body.envVarName.trim())) {
        throw badRequest('invalid envVarName');
      }
      const duplicate = deps.db.db
        .prepare("SELECT id FROM vault_secrets WHERE user_id = ? AND name = ? AND COALESCE(agent_id, '') = COALESCE(?, '') AND id != ?")
        .get(auth.user.id, nextName, nextAgentId, secretId) as { id: string } | undefined;
      if (duplicate) {
        throw conflict(`secret already exists in this scope: ${nextName}`);
      }
      const nextEnv =
        body.envVarName === null
          ? null
          : typeof body.envVarName === 'string'
            ? body.envVarName.trim()
              ? sanitizeEnvVarName(body.envVarName)
              : null
            : row.env_var_name
              ? String(row.env_var_name)
              : null;
      const nextDesc = typeof body.description === 'string' ? body.description : String(row.description ?? '');
      let cipherText = String(row.cipher_text);
      let iv = String(row.iv);
      let authTag = String(row.auth_tag);
      let keyVersion = Number(row.key_version ?? 1);
      if (typeof body.value === 'string' && body.value.length > 0) {
        const enc = encryptVaultSecret(deps.db.dataDir, body.value);
        cipherText = enc.cipherText;
        iv = enc.iv;
        authTag = enc.authTag;
        keyVersion = enc.keyVersion;
      }
      deps.db.db
        .prepare(
          `UPDATE vault_secrets
           SET name = ?, scope = ?, agent_id = ?, env_var_name = ?, description = ?, cipher_text = ?, iv = ?, auth_tag = ?, key_version = ?, updated_at_ms = ?
           WHERE id = ? AND user_id = ?`,
        )
        .run(nextName, nextScope, nextAgentId, nextEnv, nextDesc, cipherText, iv, authTag, keyVersion, now, secretId, auth.user.id);
      const updated = deps.db.db.prepare('SELECT * FROM vault_secrets WHERE id = ?').get(secretId) as Record<string, unknown>;
      sendJson(res, 200, { ok: true, secret: mapVaultSecretRow(updated) });
      return true;
    }

    if (!sub && method === 'DELETE') {
      deps.db.db.prepare('DELETE FROM vault_secrets WHERE id = ? AND user_id = ?').run(secretId, auth.user.id);
      sendJson(res, 200, { ok: true, id: secretId });
      return true;
    }
  }

  /* ---------------------- 2. Main Bot Designation ---------------------- */
  if (pathname === '/local/main-agent') {
    if (method === 'GET') {
      sendJson(res, 200, { ok: true, mainAgentId: deps.db.getMainAgentId(auth.user.id) });
      return true;
    }
    if (method === 'PUT' || method === 'POST') {
      const body = (await readJson(req, 16 * 1024)) as Record<string, unknown>;
      const rawId = body.agentId === null ? null : typeof body.agentId === 'string' ? body.agentId.trim() : undefined;
      if (rawId === undefined) throw badRequest('agentId must be string or null');
      if (rawId) {
        const rec = deps.auth.assertAgentAccess(auth, rawId);
        if (rec.isGroup) throw badRequest('group chats cannot be marked as main bot');
      }
      deps.db.setMainAgentId(auth.user.id, rawId);
      deps.bus.publish('host-settings', { fields: ['mainAgentId'] }, { ownerUserId: auth.user.id });
      const agents = deps.db.listAgentRecordsForUser(auth.user.id, auth.user.role).map((a) => deps.db.toAgentSummary(a, true));
      deps.bus.publish('agents', { agents }, { ownerUserId: auth.user.id });
      sendJson(res, 200, { ok: true, mainAgentId: deps.db.getMainAgentId(auth.user.id) });
      return true;
    }
  }

  /* ---------------------- 3. Trays / Failures Center ---------------------- */
  if (pathname === '/local/trays' && method === 'GET') {
    const trays = deps.db.listTrays(auth.user.id);
    sendJson(res, 200, { ok: true, trays });
    return true;
  }

  const trayDismissMatch = /^\/local\/trays\/([^/]+)\/dismiss$/.exec(pathname);
  if (trayDismissMatch && method === 'POST') {
    const trayId = decodeURIComponent(trayDismissMatch[1]!);
    deps.db.dismissTray(auth.user.id, trayId);
    deps.bus.publish('tray', { trays: deps.db.listTrays(auth.user.id) }, { ownerUserId: auth.user.id });
    sendJson(res, 200, { ok: true, id: trayId });
    return true;
  }

  if (pathname === '/local/trays' && method === 'DELETE') {
    deps.db.clearTrays(auth.user.id);
    deps.bus.publish('tray', { trays: [] }, { ownerUserId: auth.user.id });
    sendJson(res, 200, { ok: true });
    return true;
  }

  /* ---------------------- 4. Skills Diff & Review Queue ---------------------- */
  if (pathname === '/local/skills/reviews') {
    if (method === 'GET') {
      const agentId = url.searchParams.get('agentId');
      const status = url.searchParams.get('status');
      if (agentId) deps.auth.assertAgentAccess(auth, agentId);
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (agentId) {
        clauses.push('sr.agent_id = ?');
        params.push(agentId);
      } else {
        clauses.push('g.owner_user_id = ?');
        params.push(auth.user.id);
      }
      if (status) {
        clauses.push('sr.status = ?');
        params.push(status);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const rows = deps.db.db
        .prepare(
          `SELECT sr.*, CASE WHEN sr.skill_id IS NOT NULL AND s.agent_id IS NULL THEN 1 ELSE 0 END AS is_global_skill, g.name AS agent_name
           FROM skill_reviews sr
           JOIN agents g ON g.id = sr.agent_id
           LEFT JOIN skills s ON s.id = sr.skill_id
           ${where}
           ORDER BY sr.created_at_ms DESC LIMIT 200`,
        )
        .all(...params) as Record<string, unknown>[];
      sendJson(res, 200, { ok: true, reviews: rows.map(mapSkillReviewRow) });
      return true;
    }
    if (method === 'POST') {
      const body = (await readJson(req, 256 * 1024)) as Record<string, unknown>;
      const agentId = typeof body.agentId === 'string' ? body.agentId : '';
      deps.auth.assertAgentAccess(auth, agentId);
      const skillName = typeof body.skillName === 'string' ? body.skillName.trim() : '';
      const proposedContent = typeof body.proposedContent === 'string' ? body.proposedContent : '';
      if (!skillName) throw badRequest('skillName is required');
      const review = createSkillReviewProposal(deps, {
        agentId,
        skillId: typeof body.skillId === 'string' ? body.skillId : null,
        skillName,
        description: typeof body.description === 'string' ? body.description : undefined,
        proposedContent,
        reason: typeof body.reason === 'string' ? body.reason : undefined,
        authorType: typeof body.authorType === 'string' ? body.authorType : 'agent',
        turnId: typeof body.turnId === 'string' ? body.turnId : null,
        actorUserId: auth.user.id,
        actorRole: auth.user.role,
      });
      sendJson(res, 201, { ok: true, review });
      return true;
    }
  }

  const skillReviewActionMatch = /^\/local\/skills\/reviews\/([^/]+)\/(approve|reject)$/.exec(pathname);
  if (skillReviewActionMatch && method === 'POST') {
    const reviewId = decodeURIComponent(skillReviewActionMatch[1]!);
    const action = skillReviewActionMatch[2] === 'approve' ? 'approved' : 'rejected';
    const existing = deps.db.db.prepare('SELECT agent_id FROM skill_reviews WHERE id = ?').get(reviewId) as { agent_id: string } | undefined;
    if (!existing) throw notFound(`skill review not found: ${reviewId}`);
    deps.auth.assertAgentAccess(auth, existing.agent_id);
    const review = applySkillReviewDecision(deps, reviewId, action, auth.user.id, auth.user.role);
    sendJson(res, 200, { ok: true, review });
    return true;
  }

  const skillDiffMatch = /^\/local\/skills\/([^/]+)\/diff$/.exec(pathname);
  if (skillDiffMatch && method === 'GET') {
    const skillId = decodeURIComponent(skillDiffMatch[1]!);
    const skillRow = deps.db.db.prepare('SELECT * FROM skills WHERE id = ?').get(skillId) as Record<string, unknown> | undefined;
    if (!skillRow) throw notFound(`skill not found: ${skillId}`);
    if (skillRow.agent_id) {
      deps.auth.assertAgentAccess(auth, String(skillRow.agent_id));
    } else if (!skillRow.published && auth.user.role !== 'admin' && skillRow.published_by_user_id !== auth.user.id) {
      throw notFound(`skill not found: ${skillId}`);
    }
    const revs = deps.db.db
      .prepare('SELECT version, content FROM skill_revisions WHERE skill_id = ? ORDER BY version DESC')
      .all(skillId) as { version: number; content: string }[];
    const toParam = Number(url.searchParams.get('toVersion') ?? '');
    const fromParam = Number(url.searchParams.get('fromVersion') ?? '');
    const toRev = Number.isFinite(toParam) && toParam > 0 ? revs.find((r) => r.version === toParam) : revs[0];
    const fromRev = Number.isFinite(fromParam) && fromParam >= 0
      ? revs.find((r) => r.version === fromParam)
      : revs[1] ?? { version: 0, content: '' };
    const toVersion = toRev?.version ?? Number(skillRow.version ?? 1);
    const toContent = toRev?.content ?? String(skillRow.content ?? '');
    const fromVersion = fromRev?.version ?? Math.max(0, toVersion - 1);
    const fromContent = fromRev?.content ?? '';
    sendJson(res, 200, {
      ok: true,
      skillId,
      fromVersion,
      toVersion,
      fromContent,
      toContent,
      diffUnified: computeUnifiedDiff(fromContent, toContent),
    });
    return true;
  }

  /* ---------------------- 5. Library Links, Pages & Unified ---------------------- */
  if (pathname === '/local/library/links') {
    if (method === 'GET') {
      const agentId = url.searchParams.get('agentId') ?? '';
      if (agentId) deps.auth.assertAgentAccess(auth, agentId);
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') ?? 50) || 50));
      const cursor = Math.max(0, Math.floor(Number(url.searchParams.get('cursor') ?? 0) || 0));
      const rows = agentId
        ? (deps.db.db
            .prepare('SELECT * FROM library_links WHERE agent_id = ? ORDER BY created_at_ms DESC, id ASC LIMIT ? OFFSET ?')
            .all(agentId, limit + 1, cursor) as Record<string, unknown>[])
        : (deps.db.db
            .prepare('SELECT * FROM library_links WHERE user_id = ? ORDER BY created_at_ms DESC, id ASC LIMIT ? OFFSET ?')
            .all(auth.user.id, limit + 1, cursor) as Record<string, unknown>[]);
      const hasMore = rows.length > limit;
      const slice = hasMore ? rows.slice(0, limit) : rows;
      const nextCursor = hasMore ? String(cursor + slice.length) : null;
      sendJson(res, 200, {
        ok: true,
        links: slice.map((r) => ({
          id: String(r.id),
          agentId: String(r.agent_id),
          url: String(r.url),
          title: String(r.title ?? ''),
          description: String(r.description ?? ''),
          hostname: String(r.hostname ?? ''),
          siteName: String(r.site_name ?? ''),
          faviconDataUrl: r.favicon_data_url ? String(r.favicon_data_url) : null,
          imageDataUrl: r.image_data_url ? String(r.image_data_url) : null,
          sourceEntryId: r.source_entry_id ? String(r.source_entry_id) : null,
          createdAtMs: Number(r.created_at_ms),
        })),
        nextCursor,
      });
      return true;
    }
    if (method === 'POST') {
      const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
      const agentId = typeof body.agentId === 'string' ? body.agentId : '';
      deps.auth.assertAgentAccess(auth, agentId);
      const rawUrl = typeof body.url === 'string' ? body.url.trim() : '';
      if (!rawUrl) throw badRequest('url is required');
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(rawUrl);
      } catch {
        throw badRequest('invalid url');
      }
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        throw badRequest('url must use http:// or https://');
      }
      const hostname = parsedUrl.hostname;
      let title = typeof body.title === 'string' ? body.title.trim() : '';
      let description = typeof body.description === 'string' ? body.description.trim() : '';
      let siteName = hostname;
      let faviconDataUrl: string | null = null;
      let imageDataUrl: string | null = null;
      try {
        const unfurl = await deps.linkPreview.unfurl({ url: rawUrl, userId: auth.user.id, cacheOnly: true });
        if (unfurl.preview) {
          title = title || unfurl.preview.title;
          description = description || unfurl.preview.description;
          siteName = unfurl.preview.siteName || hostname;
          faviconDataUrl = unfurl.preview.faviconDataUrl;
          imageDataUrl = unfurl.preview.imageDataUrl;
        }
      } catch {
        // fallback to submitted fields
      }
      const id = `lnk-${uuid().slice(0, 12)}`;
      const now = Date.now();
      deps.db.db
        .prepare(
          `INSERT INTO library_links (id, agent_id, user_id, url, title, description, hostname, site_name, favicon_data_url, image_data_url, source_entry_id, created_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          agentId,
          auth.user.id,
          rawUrl,
          title || rawUrl,
          description,
          hostname,
          siteName,
          faviconDataUrl,
          imageDataUrl,
          typeof body.sourceEntryId === 'string' ? body.sourceEntryId : null,
          now,
        );
      sendJson(res, 201, {
        ok: true,
        link: {
          id,
          agentId,
          url: rawUrl,
          title: title || rawUrl,
          description,
          hostname,
          siteName,
          faviconDataUrl,
          imageDataUrl,
          sourceEntryId: typeof body.sourceEntryId === 'string' ? body.sourceEntryId : null,
          createdAtMs: now,
        },
      });
      return true;
    }
  }

  const linkDelMatch = /^\/local\/library\/links\/([^/]+)$/.exec(pathname);
  if (linkDelMatch && method === 'DELETE') {
    const id = decodeURIComponent(linkDelMatch[1]!);
    const existing = deps.db.db.prepare('SELECT agent_id FROM library_links WHERE id = ?').get(id) as { agent_id: string } | undefined;
    if (!existing) throw notFound(`link not found: ${id}`);
    deps.auth.assertAgentAccess(auth, existing.agent_id);
    deps.db.db.prepare('DELETE FROM library_links WHERE id = ?').run(id);
    sendJson(res, 200, { ok: true, id });
    return true;
  }

  if (pathname === '/local/library/pages') {
    if (method === 'GET') {
      const agentId = url.searchParams.get('agentId') ?? '';
      if (agentId) deps.auth.assertAgentAccess(auth, agentId);
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') ?? 50) || 50));
      const cursor = Math.max(0, Math.floor(Number(url.searchParams.get('cursor') ?? 0) || 0));
      const rows = agentId
        ? (deps.db.db
            .prepare('SELECT * FROM library_pages WHERE agent_id = ? ORDER BY updated_at_ms DESC, id ASC LIMIT ? OFFSET ?')
            .all(agentId, limit + 1, cursor) as Record<string, unknown>[])
        : (deps.db.db
            .prepare('SELECT * FROM library_pages WHERE user_id = ? ORDER BY updated_at_ms DESC, id ASC LIMIT ? OFFSET ?')
            .all(auth.user.id, limit + 1, cursor) as Record<string, unknown>[]);
      const hasMore = rows.length > limit;
      const slice = hasMore ? rows.slice(0, limit) : rows;
      const nextCursor = hasMore ? String(cursor + slice.length) : null;
      sendJson(res, 200, {
        ok: true,
        pages: slice.map((r) => ({
          id: String(r.id),
          agentId: String(r.agent_id),
          slug: String(r.slug),
          title: String(r.title),
          content: String(r.content ?? ''),
          public: Boolean(r.is_public),
          publicUrl: r.is_public && r.public_token ? `${origin}/canvas/${String(r.public_token)}` : null,
          createdAtMs: Number(r.created_at_ms),
          updatedAtMs: Number(r.updated_at_ms),
        })),
        nextCursor,
      });
      return true;
    }
    if (method === 'POST') {
      const body = (await readJson(req, 512 * 1024)) as Record<string, unknown>;
      const agentId = typeof body.agentId === 'string' ? body.agentId : '';
      deps.auth.assertAgentAccess(auth, agentId);
      const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim() : 'Untitled Page';
      const slug =
        typeof body.slug === 'string' && body.slug.trim()
          ? body.slug.trim().toLowerCase().replace(/[^a-z0-9-_]+/g, '-')
          : title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || `page-${uuid().slice(0, 6)}`;
      const content = typeof body.content === 'string' ? body.content : '';
      const isPublic = body.public === true;
      const publicToken = isPublic ? newToken() : null;
      const id = `pg-${uuid().slice(0, 12)}`;
      const now = Date.now();
      deps.db.db
        .prepare(
          `INSERT INTO library_pages (id, agent_id, user_id, slug, title, content, is_public, public_token, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, agentId, auth.user.id, slug, title, content, isPublic ? 1 : 0, publicToken, now, now);
      sendJson(res, 201, {
        ok: true,
        page: { id, agentId, slug, title, content, public: isPublic, publicUrl: publicToken ? `${origin}/canvas/${publicToken}` : null, createdAtMs: now, updatedAtMs: now },
      });
      return true;
    }
  }

  const pageMatch = /^\/local\/library\/pages\/([^/]+)$/.exec(pathname);
  if (pageMatch) {
    const id = decodeURIComponent(pageMatch[1]!);
    const existing = deps.db.db.prepare('SELECT * FROM library_pages WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!existing) throw notFound(`page not found: ${id}`);
    deps.auth.assertAgentAccess(auth, String(existing.agent_id));
    if (method === 'PATCH' || method === 'PUT') {
      const body = (await readJson(req, 512 * 1024)) as Record<string, unknown>;
      const now = Date.now();
      const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim() : String(existing.title);
      const content = typeof body.content === 'string' ? body.content : String(existing.content ?? '');
      deps.db.db.prepare('UPDATE library_pages SET title = ?, content = ?, updated_at_ms = ? WHERE id = ?').run(title, content, now, id);
      sendJson(res, 200, { ok: true, id, title, content, updatedAtMs: now });
      return true;
    }
    if (method === 'DELETE') {
      deps.db.db.prepare('DELETE FROM library_pages WHERE id = ?').run(id);
      sendJson(res, 200, { ok: true, id });
      return true;
    }
  }

  if (pathname === '/local/library' && method === 'GET') {
    const agentId = url.searchParams.get('agentId') ?? '';
    if (agentId) deps.auth.assertAgentAccess(auth, agentId);
    const kind = (url.searchParams.get('kind') ?? 'all').toLowerCase();
    const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
    const sort = url.searchParams.get('sort') ?? 'recent';
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') ?? 50) || 50));
    const cursor = Math.max(0, Math.floor(Number(url.searchParams.get('cursor') ?? 0) || 0));

    const agentWhere = (alias?: string) => {
      const col = alias ? `${alias}.agent_id` : 'agent_id';
      return agentId ? `${col} = ?` : `${col} IN (SELECT id FROM agents WHERE owner_user_id = ?)`;
    };
    const agentParam = agentId || auth.user.id;

    const countRows = deps.db.db
      .prepare(
        `SELECT kind, COUNT(*) AS cnt FROM (
           SELECT 'file' AS kind FROM library_files WHERE ${agentWhere()}
           UNION ALL
           SELECT 'doc' AS kind FROM library_docs WHERE ${agentWhere()}
           UNION ALL
           SELECT 'canvas' AS kind FROM canvases WHERE ${agentWhere()}
           UNION ALL
           SELECT 'link' AS kind FROM library_links WHERE ${agentWhere()}
           UNION ALL
           SELECT 'page' AS kind FROM library_pages WHERE ${agentWhere()}
         )
         GROUP BY kind`,
      )
      .all(agentParam, agentParam, agentParam, agentParam, agentParam) as Array<{ kind: string; cnt: number }>;

    const counts: Record<string, number> = { all: 0, file: 0, doc: 0, canvas: 0, link: 0, page: 0 };
    for (const r of countRows) {
      const k = String(r.kind);
      const cnt = Number(r.cnt ?? 0);
      counts[k] = cnt;
      counts.all = (counts.all ?? 0) + cnt;
    }

    const validKinds = new Set(['file', 'doc', 'canvas', 'link', 'page']);
    if (kind !== 'all' && !validKinds.has(kind)) {
      sendJson(res, 200, { ok: true, items: [], counts, nextCursor: null });
      return true;
    }

    const unionParts: string[] = [];
    const unionParams: unknown[] = [];

    if (kind === 'all' || kind === 'file') {
      unionParts.push(`
        SELECT
          f.name AS id,
          'file' AS kind,
          f.agent_id AS agent_id,
          f.name AS title,
          f.content_type AS subtitle,
          EXISTS (SELECT 1 FROM library_pins p WHERE p.agent_id = f.agent_id AND p.target_kind = 'file' AND p.target_id = f.name) AS pinned,
          f.content_type AS mime_type,
          f.size_bytes AS size_bytes,
          '/local/files/content?agentId=' || f.agent_id || '&name=' || f.name AS url,
          NULL AS public_token,
          0 AS is_public,
          f.updated_at_ms AS created_at_ms,
          f.updated_at_ms AS updated_at_ms
        FROM library_files f
        WHERE ${agentWhere('f')}`);
      unionParams.push(agentParam);
    }
    if (kind === 'all' || kind === 'doc') {
      unionParts.push(`
        SELECT
          d.id AS id,
          'doc' AS kind,
          d.agent_id AS agent_id,
          d.title AS title,
          d.format AS subtitle,
          EXISTS (SELECT 1 FROM library_pins p WHERE p.agent_id = d.agent_id AND p.target_kind = 'doc' AND p.target_id = d.id) AS pinned,
          NULL AS mime_type,
          NULL AS size_bytes,
          NULL AS url,
          NULL AS public_token,
          0 AS is_public,
          d.created_at_ms AS created_at_ms,
          d.updated_at_ms AS updated_at_ms
        FROM library_docs d
        WHERE ${agentWhere('d')}`);
      unionParams.push(agentParam);
    }
    if (kind === 'all' || kind === 'canvas') {
      unionParts.push(`
        SELECT
          c.id AS id,
          'canvas' AS kind,
          c.agent_id AS agent_id,
          c.title AS title,
          c.visibility AS subtitle,
          EXISTS (SELECT 1 FROM library_pins p WHERE p.agent_id = c.agent_id AND p.target_kind = 'canvas' AND p.target_id = c.id) AS pinned,
          NULL AS mime_type,
          NULL AS size_bytes,
          '/canvas/app/' || c.id AS url,
          NULL AS public_token,
          0 AS is_public,
          c.created_at_ms AS created_at_ms,
          c.updated_at_ms AS updated_at_ms
        FROM canvases c
        WHERE ${agentWhere('c')}`);
      unionParams.push(agentParam);
    }
    if (kind === 'all' || kind === 'link') {
      unionParts.push(`
        SELECT
          l.id AS id,
          'link' AS kind,
          l.agent_id AS agent_id,
          CASE WHEN l.title != '' THEN l.title ELSE l.url END AS title,
          l.hostname AS subtitle,
          EXISTS (SELECT 1 FROM library_pins p WHERE p.agent_id = l.agent_id AND p.target_kind = 'link' AND p.target_id = l.id) AS pinned,
          NULL AS mime_type,
          NULL AS size_bytes,
          l.url AS url,
          NULL AS public_token,
          0 AS is_public,
          l.created_at_ms AS created_at_ms,
          l.created_at_ms AS updated_at_ms
        FROM library_links l
        WHERE ${agentWhere('l')}`);
      unionParams.push(agentParam);
    }
    if (kind === 'all' || kind === 'page') {
      unionParts.push(`
        SELECT
          pg.id AS id,
          'page' AS kind,
          pg.agent_id AS agent_id,
          pg.title AS title,
          pg.slug AS subtitle,
          0 AS pinned,
          NULL AS mime_type,
          NULL AS size_bytes,
          CASE WHEN pg.is_public = 1 AND pg.public_token IS NOT NULL THEN '/canvas/' || pg.public_token ELSE NULL END AS url,
          pg.public_token AS public_token,
          pg.is_public AS is_public,
          pg.created_at_ms AS created_at_ms,
          pg.updated_at_ms AS updated_at_ms
        FROM library_pages pg
        WHERE ${agentWhere('pg')}`);
      unionParams.push(agentParam);
    }

    let qClause = '';
    if (q) {
      const escapedQ = q.replace(/[\\%_]/g, '\\$&');
      const likePattern = `%${escapedQ}%`;
      qClause = `WHERE (LOWER(title) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(subtitle, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(url, '')) LIKE ? ESCAPE '\\')`;
      unionParams.push(likePattern, likePattern, likePattern);
    }

    const orderClause =
      sort === 'title' || sort === 'name'
        ? 'ORDER BY title COLLATE NOCASE ASC, updated_at_ms DESC, id ASC'
        : sort === 'pinned'
          ? 'ORDER BY pinned DESC, updated_at_ms DESC, id ASC'
          : 'ORDER BY updated_at_ms DESC, id ASC';

    unionParams.push(limit + 1, cursor);

    const rows = deps.db.db
      .prepare(`SELECT * FROM (${unionParts.join('\nUNION ALL\n')}) ${qClause} ${orderClause} LIMIT ? OFFSET ?`)
      .all(...unionParams) as Record<string, unknown>[];

    const hasMore = rows.length > limit;
    const sliceRows = hasMore ? rows.slice(0, limit) : rows;
    const items = sliceRows.map((r) => {
      const itemKind = String(r.kind);
      const id = String(r.id);
      const aid = String(r.agent_id);
      const base = {
        id,
        kind: itemKind,
        agentId: aid,
        title: String(r.title ?? ''),
        subtitle: String(r.subtitle ?? ''),
        pinned: Boolean(r.pinned),
        createdAtMs: Number(r.created_at_ms),
        updatedAtMs: Number(r.updated_at_ms),
      };
      if (itemKind === 'file') {
        return {
          ...base,
          mimeType: String(r.mime_type ?? ''),
          sizeBytes: Number(r.size_bytes ?? 0),
          url: `${origin}/local/files/content?agentId=${encodeURIComponent(aid)}&name=${encodeURIComponent(id)}`,
        };
      }
      if (itemKind === 'canvas') {
        return {
          ...base,
          url: `${origin}/canvas/app/${encodeURIComponent(id)}`,
        };
      }
      if (itemKind === 'link') {
        return {
          ...base,
          url: String(r.url ?? ''),
        };
      }
      if (itemKind === 'page') {
        return {
          ...base,
          url: r.is_public && r.public_token ? `${origin}/canvas/${String(r.public_token)}` : null,
        };
      }
      return base;
    });

    const nextCursor = hasMore ? String(cursor + items.length) : null;
    sendJson(res, 200, { ok: true, items, counts, nextCursor });
    return true;
  }

  /* ---------------------- 6. Bot Templates Export / Import / Delete ---------------------- */
  if (pathname === '/local/templates' && method === 'GET') {
    const rows = deps.db.db
      .prepare('SELECT * FROM bot_templates WHERE user_id = ? OR is_public = 1 ORDER BY updated_at_ms DESC')
      .all(auth.user.id) as Record<string, unknown>[];
    sendJson(res, 200, { ok: true, templates: rows.map((r) => mapTemplateRow(r, origin)) });
    return true;
  }

  if (pathname === '/local/templates/export' && method === 'POST') {
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const agentId = typeof body.agentId === 'string' ? body.agentId : '';
    deps.auth.assertAgentAccess(auth, agentId);
    const payload = exportAgentTemplatePayload(deps.db, agentId, {
      name: typeof body.name === 'string' ? body.name : undefined,
      description: typeof body.description === 'string' ? body.description : undefined,
    });
    if (!payload) throw notFound(`agent not found: ${agentId}`);
    const id = `tpl-${uuid().slice(0, 12)}`;
    const isPublic = body.public === true;
    const shareId = `sh-${uuid().slice(0, 12)}`;
    const now = Date.now();
    deps.db.db
      .prepare(
        `INSERT INTO bot_templates (id, share_id, user_id, name, title, description, payload_json, is_public, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        shareId,
        auth.user.id,
        String(payload.name),
        String(payload.title ?? ''),
        String(payload.description ?? ''),
        JSON.stringify(payload),
        isPublic ? 1 : 0,
        now,
        now,
      );
    const row = deps.db.db.prepare('SELECT * FROM bot_templates WHERE id = ?').get(id) as Record<string, unknown>;
    const template = mapTemplateRow(row, origin);
    sendJson(res, 201, { ok: true, template, ...(template.shareUrl ? { shareUrl: template.shareUrl } : {}) });
    return true;
  }

  if (pathname === '/local/templates/import' && method === 'POST') {
    const body = (await readJson(req, 512 * 1024)) as Record<string, unknown>;
    let spec: Record<string, unknown> | null = null;
    if (typeof body.templateId === 'string' && body.templateId.trim()) {
      const r = deps.db.db
        .prepare('SELECT * FROM bot_templates WHERE id = ? AND (user_id = ? OR is_public = 1)')
        .get(body.templateId.trim(), auth.user.id) as Record<string, unknown> | undefined;
      if (r) spec = mapTemplateRow(r, origin);
    } else if (typeof body.shareId === 'string' && body.shareId.trim()) {
      const r = deps.db.db
        .prepare('SELECT * FROM bot_templates WHERE share_id = ? AND (user_id = ? OR is_public = 1)')
        .get(body.shareId.trim(), auth.user.id) as Record<string, unknown> | undefined;
      if (r) spec = mapTemplateRow(r, origin);
    } else if (body.template && typeof body.template === 'object') {
      spec = stripTemplateSecrets(body.template as Record<string, unknown>);
    }
    if (!spec) throw notFound('template not found');

    const name = (typeof body.name === 'string' && body.name.trim() ? body.name.trim() : String(spec.name ?? 'Imported Bot')).slice(0, 120);
    if (!name) throw badRequest('bot name is required');

    const rawSkills = Array.isArray(spec.skills) ? spec.skills : [];
    if (rawSkills.length > MAX_TEMPLATE_IMPORT_SKILLS) {
      throw badRequest(`too many template skills (max ${MAX_TEMPLATE_IMPORT_SKILLS})`);
    }
    const validatedSkills: Array<{ name: string; description: string; content: string }> = [];
    for (const sk of rawSkills) {
      if (!sk || typeof sk !== 'object') continue;
      const rec = sk as Record<string, unknown>;
      const skName = String(rec.name ?? 'Skill').trim() || 'Skill';
      const skDesc = String(rec.description ?? '');
      const skContent = String(rec.content ?? '');
      if (Buffer.byteLength(skContent, 'utf8') > MAX_TEMPLATE_IMPORT_SKILL_BYTES) {
        throw badRequest(`template skill ${skName} exceeds ${MAX_TEMPLATE_IMPORT_SKILL_BYTES} bytes`);
      }
      validatedSkills.push({ name: skName, description: skDesc, content: skContent });
    }

    const now = Date.now();
    const newAgentId = `bot-${uuid().slice(0, 12)}`;
    const defaultStyleRaw = deps.db.getHostSettings(auth.user.id).defaultBotAvatarStyle;
    const avatarStyle = normalizeAvatarStyle(
      typeof spec.avatarStyle === 'string'
        ? spec.avatarStyle
        : typeof defaultStyleRaw === 'string'
          ? defaultStyleRaw
          : undefined,
    );
    const rec: AgentRecord = {
      id: newAgentId,
      ownerUserId: auth.user.id,
      name,
      title: typeof spec.title === 'string' ? spec.title : '',
      description: typeof spec.description === 'string' ? spec.description : '',
      instructions: typeof spec.instructions === 'string' ? spec.instructions : '',
      role: 'assistant',
      avatarPath: null,
      avatarVersion: 1,
      avatarShape: typeof spec.avatarShape === 'string' ? spec.avatarShape : organicShapeFor(name),
      avatarColor: typeof spec.avatarColor === 'string' ? spec.avatarColor : organicColorFor(name),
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

    const runImportTx = deps.db.db.transaction(() => {
      deps.db.insertAgent(rec);
      const insertSkillStmt = deps.db.db.prepare(
        "INSERT INTO skills (id, agent_id, name, description, content, published_by_user_id, published, version, author_type, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, 0, 1, 'template', ?, ?)",
      );
      const insertRevStmt = deps.db.db.prepare(
        "INSERT INTO skill_revisions (id, skill_id, version, content, summary, author_id, published, created_at_ms) VALUES (?, ?, 1, ?, 'Imported from template', ?, 0, ?)",
      );
      for (const sk of validatedSkills) {
        const skId = uuid();
        insertSkillStmt.run(skId, newAgentId, sk.name, sk.description, sk.content, auth.user.id, now, now);
        insertRevStmt.run(uuid(), skId, sk.content, auth.user.id, now);
      }
    });
    runImportTx();

    const summary = deps.db.toAgentSummary(rec, false);
    deps.bus.publish(
      'agent-upserted',
      { activeAgentId: newAgentId, agent: summary },
      { ownerUserId: auth.user.id, agentId: newAgentId },
    );
    deps.kernel.scheduleOnboarding(newAgentId, auth.user.id, { force: false });

    sendJson(res, 201, { ok: true, agent: summary, transcript: [] });
    return true;
  }

  const tplDelMatch = /^\/local\/templates\/([^/]+)$/.exec(pathname);
  if (tplDelMatch && method === 'DELETE') {
    const id = decodeURIComponent(tplDelMatch[1]!);
    const row = deps.db.db.prepare('SELECT id, user_id FROM bot_templates WHERE id = ?').get(id) as { id: string; user_id: string } | undefined;
    if (!row) throw notFound(`template not found: ${id}`);
    if (row.user_id !== auth.user.id && auth.user.role !== 'admin') throw notFound(`template not found: ${id}`);
    deps.db.db.prepare('DELETE FROM bot_templates WHERE id = ?').run(id);
    sendJson(res, 200, { ok: true, id });
    return true;
  }

  /* ---------------------- 7. Tasks Seen & Threads Hub ---------------------- */
  if (pathname === '/local/tasks/seen' && method === 'POST') {
    const body = (await readJson(req, 16 * 1024)) as Record<string, unknown>;
    const agentId = typeof body.agentId === 'string' ? body.agentId.trim() : '';
    const now = Date.now();
    if (agentId) {
      deps.auth.assertAgentAccess(auth, agentId);
      deps.db.db.prepare('UPDATE agent_tasks SET read = 1, updated_at_ms = ? WHERE agent_id = ? AND read = 0').run(now, agentId);
      deps.db.db.prepare('UPDATE agents SET has_unread = 0, unread_count = 0 WHERE id = ?').run(agentId);
    } else {
      const agents = deps.db.listAgentRecordsForUser(auth.user.id, auth.user.role);
      for (const ag of agents) {
        deps.db.db.prepare('UPDATE agent_tasks SET read = 1, updated_at_ms = ? WHERE agent_id = ? AND read = 0').run(now, ag.id);
      }
    }
    sendJson(res, 200, { ok: true, seenAtMs: now });
    return true;
  }

  if (pathname === '/local/threads' && method === 'GET') {
    const agentId = url.searchParams.get('agentId') ?? '';
    if (agentId) deps.auth.assertAgentAccess(auth, agentId);
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') ?? 50) || 50));
    const cursor = Math.max(0, Math.floor(Number(url.searchParams.get('cursor') ?? 0) || 0));

    const rows = deps.db.db
      .prepare(
        `SELECT
           r.reply_to AS root_id,
           r.agent_id AS agent_id,
           ag.name AS agent_name,
           ag.updated_at_ms AS agent_updated_at_ms,
           COUNT(*) AS reply_count,
           MAX(r.timestamp_ms) AS last_reply_at_ms,
           root.payload_json AS root_payload_json
         FROM transcript_entries r
         JOIN agents ag ON ag.id = r.agent_id
         LEFT JOIN transcript_entries root
           ON root.agent_id = r.agent_id
           AND root.id = r.reply_to
           AND root.kind NOT IN ('reasoning', 'thinking', 'runtime-context')
         WHERE ${agentId ? 'r.agent_id = ?' : 'ag.owner_user_id = ?'}
           AND r.reply_to IS NOT NULL
           AND r.reply_to != ''
           AND r.kind NOT IN ('reasoning', 'thinking', 'runtime-context')
         GROUP BY r.agent_id, r.reply_to
         ORDER BY COALESCE(NULLIF(MAX(r.timestamp_ms), 0), ag.updated_at_ms) DESC, r.reply_to ASC
         LIMIT ? OFFSET ?`,
      )
      .all(agentId || auth.user.id, limit + 1, cursor) as Record<string, unknown>[];

    const hasMore = rows.length > limit;
    const slice = hasMore ? rows.slice(0, limit) : rows;
    const threads = slice.map((r) => {
      let rootPreview = '';
      if (typeof r.root_payload_json === 'string' && r.root_payload_json) {
        try {
          const root = JSON.parse(r.root_payload_json) as { content?: unknown; message?: { content?: unknown } };
          rootPreview = String(root?.content ?? root?.message?.content ?? '').slice(0, 140);
        } catch {
          rootPreview = '';
        }
      }
      return {
        rootEntryId: String(r.root_id),
        agentId: String(r.agent_id),
        agentName: String(r.agent_name),
        rootPreview,
        replyCount: Number(r.reply_count ?? 0),
        unreadCount: 0,
        lastReplyAtMs: Number(r.last_reply_at_ms) || Number(r.agent_updated_at_ms),
      };
    });
    const nextCursor = hasMore ? String(cursor + threads.length) : null;
    sendJson(res, 200, { ok: true, threads, nextCursor });
    return true;
  }

  /* ---------------------- 8. Voice Live Checkpoints, Lookup & Transfer ---------------------- */
  if (pathname === '/local/voice/record' && method === 'POST') {
    const body = (await readJson(req, 4 * 1024 * 1024)) as Record<string, unknown>;
    const resData = await deps.rpc.dispatch('recordVoiceCall', body, auth, req);
    sendJson(res, 200, resData);
    return true;
  }

  const voiceCallLookupMatch = /^\/local\/voice\/calls\/([^/]+)$/.exec(pathname);
  if (voiceCallLookupMatch && method === 'GET') {
    const callId = decodeURIComponent(voiceCallLookupMatch[1]!);
    const row = deps.db.db.prepare('SELECT * FROM voice_calls WHERE id = ?').get(callId) as Record<string, unknown> | undefined;
    if (!row) throw notFound(`voice call not found: ${callId}`);
    deps.auth.assertAgentAccess(auth, String(row.agent_id));
    let turns: unknown[] = [];
    try {
      turns = JSON.parse(String(row.turns_json ?? '[]')) as unknown[];
    } catch {
      turns = [];
    }
    sendJson(res, 200, {
      ok: true,
      call: {
        id: String(row.id),
        agentId: String(row.agent_id),
        userId: String(row.user_id),
        startedAtMs: Number(row.started_at_ms),
        endedAtMs: row.ended_at_ms !== null && row.ended_at_ms !== undefined ? Number(row.ended_at_ms) : null,
        durationMs: Number(row.duration_ms ?? 0),
        status: String(row.status),
        turns,
        summary: String(row.summary ?? ''),
        receiptEntryId: row.receipt_entry_id ? String(row.receipt_entry_id) : null,
        transferredFromAgentId: row.transferred_from_agent_id ? String(row.transferred_from_agent_id) : null,
        transferredToAgentId: row.transferred_to_agent_id ? String(row.transferred_to_agent_id) : null,
      },
    });
    return true;
  }

  if (pathname === '/local/voice/transfer' && method === 'POST') {
    const body = (await readJson(req, 256 * 1024)) as Record<string, unknown>;
    const callId = typeof body.callId === 'string' ? body.callId.trim() : '';
    const fromAgentId = typeof body.fromAgentId === 'string' ? body.fromAgentId.trim() : '';
    const toAgentId = typeof body.toAgentId === 'string' ? body.toAgentId.trim() : '';
    if (!callId || !fromAgentId || !toAgentId) throw badRequest('callId, fromAgentId, and toAgentId are required');
    deps.auth.assertAgentAccess(auth, fromAgentId);
    const targetRec = deps.auth.assertAgentAccess(auth, toAgentId);
    if (targetRec.isGroup) throw badRequest('Cannot transfer voice call to a group chat');
    const result = deps.voice.transferActiveCall({
      callId,
      userId: auth.user.id,
      fromAgentId,
      toAgentId,
      toAgentName: targetRec.name,
      reason: typeof body.reason === 'string' ? body.reason : undefined,
      turns: Array.isArray(body.turns) ? (body.turns as Record<string, unknown>[]) : undefined,
    });
    sendJson(res, 200, result);
    return true;
  }

  return false;
}

export { conflict };
