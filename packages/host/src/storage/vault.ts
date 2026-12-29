import { uuid } from '../util/ids.js';
import { decryptVaultSecret, encryptVaultSecret } from '../util/vault-crypto.js';
import type { HostDatabase } from './db.js';

export const VALID_ENV_VAR_RE = /^[A-Z_][A-Z0-9_]*$/i;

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
