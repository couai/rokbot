import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuthContext } from '../auth/service.js';
import type { HostDatabase } from '../storage/db.js';
import { normalizeAvatarStyle } from '../storage/db.js';
import { badRequest, conflict, forbidden, notFound, readJson, sendJson } from '../util/http.js';
import { computeUnifiedDiff } from '../util/diff.js';
import { newToken, uuid } from '../util/ids.js';
import { decryptVaultSecret, encryptVaultSecret } from '../util/vault-crypto.js';
import type { LocalDeps } from './local-routes.js';

const VALID_ENV_VAR_RE = /^[A-Z_][A-Z0-9_]*$/i;

export function sanitizeEnvVarName(name: string): string {
  const cleaned = name
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!cleaned) return '';
  return /^[0-9]/.test(cleaned) ? `_${cleaned}` : cleaned;
}

export function mapVaultSecretRow(r: Record<string, unknown>) {
  return {
    id: String(r.id),
    name: String(r.name),
    scope: r.scope === 'agent' ? 'agent' : 'global',
    agentId: r.agent_id ? String(r.agent_id) : null,
    envVarName: r.env_var_name ? String(r.env_var_name) : null,
    description: String(r.description ?? ''),
    hasValue: true,
    createdAtMs: Number(r.created_at_ms),
    updatedAtMs: Number(r.updated_at_ms),
  };
}

export function upsertVaultSecret(
  db: HostDatabase,
  params: {
    userId: string;
    name: string;
    value: string;
    scope?: 'global' | 'agent';
    agentId?: string | null;
    envVarName?: string | null;
    description?: string;
  },
) {
  const now = Date.now();
  const scope = params.scope === 'agent' && params.agentId ? 'agent' : 'global';
  const agentId = scope === 'agent' ? (params.agentId ?? null) : null;
  const trimmedName = params.name.trim();
  const envVarName =
    params.envVarName === null
      ? null
      : typeof params.envVarName === 'string' && params.envVarName.trim()
        ? sanitizeEnvVarName(params.envVarName)
        : VALID_ENV_VAR_RE.test(trimmedName)
          ? trimmedName.toUpperCase()
          : null;
  const encrypted = encryptVaultSecret(db.dataDir, params.value);
  const existing = db.db
    .prepare('SELECT id FROM vault_secrets WHERE user_id = ? AND name = ? AND COALESCE(agent_id, \'\') = COALESCE(?, \'\')')
    .get(params.userId, trimmedName, agentId) as { id: string } | undefined;

  if (existing) {
    db.db
      .prepare(
        `UPDATE vault_secrets
         SET scope = ?, agent_id = ?, env_var_name = ?, description = ?, cipher_text = ?, iv = ?, auth_tag = ?, key_version = ?, updated_at_ms = ?
         WHERE id = ?`,
      )
      .run(
        scope,
        agentId,
        envVarName,
        params.description ?? '',
        encrypted.cipherText,
        encrypted.iv,
        encrypted.authTag,
        encrypted.keyVersion,
        now,
        existing.id,
      );
    const row = db.db.prepare('SELECT * FROM vault_secrets WHERE id = ?').get(existing.id) as Record<string, unknown>;
    return mapVaultSecretRow(row);
  }

  const id = `sec-${uuid().slice(0, 12)}`;
  db.db
    .prepare(
      `INSERT INTO vault_secrets (id, user_id, scope, agent_id, name, env_var_name, description, cipher_text, iv, auth_tag, key_version, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      params.userId,
      scope,
      agentId,
      trimmedName,
      envVarName,
      params.description ?? '',
      encrypted.cipherText,
      encrypted.iv,
      encrypted.authTag,
      encrypted.keyVersion,
      now,
      now,
    );
  const row = db.db.prepare('SELECT * FROM vault_secrets WHERE id = ?').get(id) as Record<string, unknown>;
  return mapVaultSecretRow(row);
}

export function getDecryptedEnvForAgent(
  db: HostDatabase,
  userId: string,
  agentId: string,
): { env: Record<string, string>; plaintexts: string[] } {
  const rows = db.db
    .prepare(
      `SELECT scope, agent_id, name, env_var_name, cipher_text, iv, auth_tag
       FROM vault_secrets
       WHERE user_id = ? AND (scope = 'global' OR agent_id = ?)
       ORDER BY CASE WHEN scope = 'agent' THEN 1 ELSE 0 END ASC, updated_at_ms ASC`,
    )
    .all(userId, agentId) as Record<string, unknown>[];

  const env: Record<string, string> = {};
  const plaintexts: string[] = [];
  for (const r of rows) {
    try {
      const value = decryptVaultSecret(db.dataDir, {
        cipherText: String(r.cipher_text),
        iv: String(r.iv),
        authTag: String(r.auth_tag),
      });
      if (value) plaintexts.push(value);
      const envName = r.env_var_name ? String(r.env_var_name).trim() : '';
      if (envName && VALID_ENV_VAR_RE.test(envName)) {
        env[envName] = value;
      }
    } catch {
      // skip undecryptable row cleanly
    }
  }
  return { env, plaintexts };
}

export function stripTemplateSecrets(template: Record<string, unknown>): Record<string, unknown> {
  const blockedKeyRe = /(secret|token|password|apikey|api_key|webhookUrl|authHeader|credentials?|privateKey)/i;
  const clean = (val: unknown): unknown => {
    if (Array.isArray(val)) return val.map(clean);
    if (!val || typeof val !== 'object') return val;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (blockedKeyRe.test(k)) continue;
      out[k] = clean(v);
    }
    return out;
  };
  return clean(template) as Record<string, unknown>;
}

export function exportAgentTemplatePayload(db: HostDatabase, agentId: string, meta?: { name?: string; description?: string }) {
  const ag = db.getAgentRecord(agentId);
  if (!ag) return null;
  const skillRows = db.db
    .prepare('SELECT name, description, content FROM skills WHERE agent_id = ? ORDER BY created_at_ms ASC')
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
  const row = deps.db.db.prepare('SELECT * FROM skill_reviews WHERE id = ?').get(reviewId) as Record<string, unknown> | undefined;
  if (!row) throw notFound(`skill review not found: ${reviewId}`);
  const now = Date.now();
  const agentId = String(row.agent_id);
  const skillName = String(row.skill_name);
  const proposedContent = String(row.proposed_content);
  const desc = String(row.description ?? '');

  let skillId = row.skill_id ? String(row.skill_id) : null;
  if (decision === 'approved') {
    if (skillId) {
      const skillRow = deps.db.db.prepare('SELECT * FROM skills WHERE id = ?').get(skillId) as Record<string, unknown> | undefined;
      if (skillRow) {
        const skillAgentId = skillRow.agent_id ? String(skillRow.agent_id) : null;
        if (skillAgentId) {
          const skAg = deps.db.getAgentRecord(skillAgentId);
          if (!skAg || (skAg.ownerUserId !== userId && actorRole !== 'admin')) {
            throw forbidden('access denied to target skill');
          }
          if (skillAgentId !== agentId && actorRole !== 'admin') {
            throw forbidden('skill does not belong to review agent');
          }
        } else if (actorRole !== 'admin') {
          throw forbidden('admin permission required to modify global skill');
        }
        const nextVer = Number(skillRow.version ?? 1) + 1;
        deps.db.db
          .prepare('UPDATE skills SET content = ?, description = ?, version = ?, author_type = ?, turn_id = ?, updated_at_ms = ? WHERE id = ?')
          .run(proposedContent, desc || String(skillRow.description ?? ''), nextVer, String(row.author_type ?? 'agent'), row.turn_id ? String(row.turn_id) : null, now, skillId);
        deps.db.db
          .prepare('INSERT INTO skill_revisions (id, skill_id, version, content, summary, author_id, published, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(uuid(), skillId, nextVer, proposedContent, String(row.reason || 'Approved skill proposal'), userId, Number(skillRow.published ?? 0), now);
      } else {
        skillId = null;
      }
    }
    if (!skillId) {
      skillId = uuid();
      deps.db.db
        .prepare(
          'INSERT INTO skills (id, agent_id, name, description, content, published_by_user_id, published, version, author_type, turn_id, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, 0, 1, ?, ?, ?, ?)',
        )
        .run(skillId, agentId, skillName, desc, proposedContent, userId, String(row.author_type ?? 'agent'), row.turn_id ? String(row.turn_id) : null, now, now);
      deps.db.db
        .prepare('INSERT INTO skill_revisions (id, skill_id, version, content, summary, author_id, published, created_at_ms) VALUES (?, ?, 1, ?, ?, ?, 0, ?)')
        .run(uuid(), skillId, proposedContent, String(row.reason || 'Approved new skill'), userId, now);
    }
  }

  deps.db.db
    .prepare('UPDATE skill_reviews SET status = ?, skill_id = COALESCE(?, skill_id), resolved_at_ms = ? WHERE id = ?')
    .run(decision, skillId, now, reviewId);
  const updated = deps.db.db
    .prepare(
      `SELECT sr.*, CASE WHEN sr.skill_id IS NOT NULL AND s.agent_id IS NULL THEN 1 ELSE 0 END AS is_global_skill, g.name AS agent_name
       FROM skill_reviews sr
       LEFT JOIN skills s ON s.id = sr.skill_id
       LEFT JOIN agents g ON g.id = sr.agent_id
       WHERE sr.id = ?`,
    )
    .get(reviewId) as Record<string, unknown>;
  const review = mapSkillReviewRow(updated);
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
      const cursor = Number(url.searchParams.get('cursor') ?? 0) || 0;
      const allRows = agentId
        ? (deps.db.db.prepare('SELECT * FROM library_links WHERE agent_id = ? ORDER BY created_at_ms DESC').all(agentId) as Record<string, unknown>[])
        : (deps.db.db.prepare('SELECT * FROM library_links WHERE user_id = ? ORDER BY created_at_ms DESC').all(auth.user.id) as Record<string, unknown>[]);
      const slice = allRows.slice(cursor, cursor + limit);
      const nextCursor = cursor + slice.length < allRows.length ? String(cursor + slice.length) : null;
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
      let hostname = '';
      try {
        hostname = new URL(rawUrl).hostname;
      } catch {
        throw badRequest('invalid url');
      }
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
      const cursor = Number(url.searchParams.get('cursor') ?? 0) || 0;
      const rows = agentId
        ? (deps.db.db.prepare('SELECT * FROM library_pages WHERE agent_id = ? ORDER BY updated_at_ms DESC').all(agentId) as Record<string, unknown>[])
        : (deps.db.db.prepare('SELECT * FROM library_pages WHERE user_id = ? ORDER BY updated_at_ms DESC').all(auth.user.id) as Record<string, unknown>[]);
      const slice = rows.slice(cursor, cursor + limit);
      const nextCursor = cursor + slice.length < rows.length ? String(cursor + slice.length) : null;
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
    const cursor = Number(url.searchParams.get('cursor') ?? 0) || 0;

    const agentList = agentId ? [agentId] : deps.db.listAgentRecordsForUser(auth.user.id, auth.user.role).map((a) => a.id);
    const items: Record<string, unknown>[] = [];
    const pinSet = new Set<string>();
    for (const aid of agentList) {
      for (const pin of deps.db.listLibraryPins(aid)) {
        pinSet.add(`${pin.targetKind}:${pin.targetId}`);
      }
      const filesRes = deps.attachments.listLibraryFiles(aid);
      for (const f of filesRes.files) {
        items.push({
          id: f.name,
          kind: 'file',
          agentId: aid,
          title: f.name,
          subtitle: f.contentType,
          pinned: pinSet.has(`file:${f.name}`),
          mimeType: f.contentType,
          sizeBytes: f.sizeBytes,
          url: `${origin}/local/files/content?agentId=${encodeURIComponent(aid)}&name=${encodeURIComponent(f.name)}`,
          createdAtMs: f.updatedAtMs,
          updatedAtMs: f.updatedAtMs,
        });
      }
      for (const doc of deps.db.listLibraryDocs(aid)) {
        items.push({
          id: doc.id,
          kind: 'doc',
          agentId: aid,
          title: doc.title,
          subtitle: doc.format,
          pinned: pinSet.has(`doc:${doc.id}`),
          createdAtMs: doc.createdAtMs,
          updatedAtMs: doc.updatedAtMs,
        });
      }
      const canvasRows = deps.db.db
        .prepare('SELECT id, title, visibility, public_token, created_at_ms, updated_at_ms FROM canvases WHERE agent_id = ?')
        .all(aid) as Record<string, unknown>[];
      for (const c of canvasRows) {
        items.push({
          id: String(c.id),
          kind: 'canvas',
          agentId: aid,
          title: String(c.title),
          subtitle: String(c.visibility),
          pinned: pinSet.has(`canvas:${String(c.id)}`),
          url: `${origin}/canvas/app/${encodeURIComponent(String(c.id))}`,
          createdAtMs: Number(c.created_at_ms),
          updatedAtMs: Number(c.updated_at_ms),
        });
      }
      const linkRows = deps.db.db
        .prepare('SELECT * FROM library_links WHERE agent_id = ?')
        .all(aid) as Record<string, unknown>[];
      for (const l of linkRows) {
        items.push({
          id: String(l.id),
          kind: 'link',
          agentId: aid,
          title: String(l.title || l.url),
          subtitle: String(l.hostname || ''),
          pinned: pinSet.has(`link:${String(l.id)}`),
          url: String(l.url),
          createdAtMs: Number(l.created_at_ms),
          updatedAtMs: Number(l.created_at_ms),
        });
      }
      const pageRows = deps.db.db
        .prepare('SELECT * FROM library_pages WHERE agent_id = ?')
        .all(aid) as Record<string, unknown>[];
      for (const p of pageRows) {
        items.push({
          id: String(p.id),
          kind: 'page',
          agentId: aid,
          title: String(p.title),
          subtitle: String(p.slug),
          pinned: false,
          url: p.is_public && p.public_token ? `${origin}/canvas/${String(p.public_token)}` : null,
          createdAtMs: Number(p.created_at_ms),
          updatedAtMs: Number(p.updated_at_ms),
        });
      }
    }

    const counts: Record<string, number> = { all: items.length, file: 0, doc: 0, canvas: 0, link: 0, page: 0 };
    for (const it of items) {
      const k = String(it.kind);
      counts[k] = (counts[k] ?? 0) + 1;
    }

    let filtered = items.filter((it) => {
      if (kind !== 'all' && it.kind !== kind) return false;
      if (q) {
        const hay = `${String(it.title)} ${String(it.subtitle ?? '')} ${String(it.url ?? '')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    if (sort === 'title' || sort === 'name') {
      filtered.sort((a, b) => String(a.title).localeCompare(String(b.title)));
    } else if (sort === 'pinned') {
      filtered.sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || Number(b.updatedAtMs) - Number(a.updatedAtMs));
    } else {
      filtered.sort((a, b) => Number(b.updatedAtMs) - Number(a.updatedAtMs));
    }
    const slice = filtered.slice(cursor, cursor + limit);
    const nextCursor = cursor + slice.length < filtered.length ? String(cursor + slice.length) : null;
    sendJson(res, 200, { ok: true, items: slice, counts, nextCursor });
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

    const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : String(spec.name ?? 'Imported Bot');
    const created = (await deps.rpc.dispatch(
      'createAgent',
      {
        name,
        title: typeof spec.title === 'string' ? spec.title : '',
        description: typeof spec.description === 'string' ? spec.description : '',
        instructions: typeof spec.instructions === 'string' ? spec.instructions : '',
        avatarShape: typeof spec.avatarShape === 'string' ? spec.avatarShape : undefined,
        avatarColor: typeof spec.avatarColor === 'string' ? spec.avatarColor : undefined,
        avatarStyle: normalizeAvatarStyle(typeof spec.avatarStyle === 'string' ? spec.avatarStyle : undefined),
      },
      auth,
      req,
    )) as { agent: { id: string } };
    const newAgentId = created.agent.id;
    const now = Date.now();
    if (Array.isArray(spec.skills)) {
      for (const sk of spec.skills) {
        if (!sk || typeof sk !== 'object') continue;
        const rec = sk as Record<string, unknown>;
        const skId = uuid();
        const skName = String(rec.name ?? 'Skill').trim() || 'Skill';
        const skDesc = String(rec.description ?? '');
        const skContent = String(rec.content ?? '');
        deps.db.db
          .prepare('INSERT INTO skills (id, agent_id, name, description, content, published_by_user_id, published, version, author_type, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, 0, 1, \'template\', ?, ?)')
          .run(skId, newAgentId, skName, skDesc, skContent, auth.user.id, now, now);
        deps.db.db
          .prepare('INSERT INTO skill_revisions (id, skill_id, version, content, summary, author_id, published, created_at_ms) VALUES (?, ?, 1, ?, \'Imported from template\', ?, 0, ?)')
          .run(uuid(), skId, skContent, auth.user.id, now);
      }
    }
    sendJson(res, 201, { ok: true, ...created });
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
    const agents = agentId
      ? [deps.auth.assertAgentAccess(auth, agentId)]
      : deps.db.listAgentRecordsForUser(auth.user.id, auth.user.role);
    const threads: Record<string, unknown>[] = [];
    for (const ag of agents) {
      const { entries } = deps.db.getTranscriptTail(ag.id, undefined, 400);
      const replyMap = new Map<string, { count: number; lastAt: number }>();
      const byId = new Map<string, Record<string, unknown>>();
      for (const e of entries) {
        byId.set(String(e.id), e as Record<string, unknown>);
        const replyTo = (e as { replyTo?: string }).replyTo;
        if (replyTo) {
          const cur = replyMap.get(replyTo) ?? { count: 0, lastAt: 0 };
          cur.count += 1;
          cur.lastAt = Math.max(cur.lastAt, Number(e.timestampMs ?? 0));
          replyMap.set(replyTo, cur);
        }
      }
      for (const [rootId, stats] of replyMap.entries()) {
        const root = byId.get(rootId);
        threads.push({
          rootEntryId: rootId,
          agentId: ag.id,
          agentName: ag.name,
          rootPreview: String(root?.content ?? (root?.message as { content?: string } | undefined)?.content ?? '').slice(0, 140),
          replyCount: stats.count,
          unreadCount: 0,
          lastReplyAtMs: stats.lastAt || ag.updatedAtMs,
        });
      }
    }
    threads.sort((a, b) => Number(b.lastReplyAtMs) - Number(a.lastReplyAtMs));
    sendJson(res, 200, { ok: true, threads });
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
