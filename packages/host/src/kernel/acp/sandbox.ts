import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sanitizeHostChildEnv } from '../../box/local/launch.js';
import { assertNotProtectedHostPath, resolveLongestExistingRealPath } from '../../box/local/paths.js';
import { sandboxRuntimePath, wrapCommandWithOsSandbox } from '../../box/os-sandbox.js';
import { stripParentAgentEnv } from '../../plugins/coding-workbench/codex-app-server.js';
import type { HostDatabase } from '../../storage/db.js';
import { decryptVaultSecret, scrubSecrets } from '../../util/vault-crypto.js';
import type { AcpSandboxMode } from './types.js';

const SCRUBBED_OVERRIDE_KEY_RE = /^ROKBOT_.*(KEY|SECRET|TOKEN|PASSWORD)$/i;
const VAULT_REF_RE = /\{\{vault:([A-Za-z0-9._-]+)\}\}/g;

const EXPLICIT_BLOCKED_ENV_KEYS = new Set([
  'ROKBOT_ADMIN_PASSWORD',
  'ROKBOT_VAULT_KEY',
  'ROKBOT_VAULT_MASTER_KEY',
  'ROKBOT_BOX_TOKEN',
  'BOXD_TOKEN',
]);

export function sanitizeAcpChildEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  executable?: string,
): Record<string, string> {
  const sanitized = sanitizeHostChildEnv(stripParentAgentEnv(baseEnv));
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(sanitized)) {
    if (v === undefined) continue;
    if (EXPLICIT_BLOCKED_ENV_KEYS.has(k) || SCRUBBED_OVERRIDE_KEY_RE.test(k)) continue;
    out[k] = v;
  }
  if (process.platform !== 'win32') {
    const parts: string[] = [];
    if (executable) {
      const dir = path.dirname(executable);
      if (dir && dir !== '.') parts.push(dir);
    }
    parts.push(path.join(os.homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin');
    if (out.PATH) parts.push(out.PATH);
    out.PATH = [...new Set(parts.filter(Boolean))].join(':');
  }
  return out;
}

export interface ResolvedAcpEnvResult {
  env: Record<string, string>;
  plaintexts: string[];
  scrubOutput: (text: string) => string;
}

/**
 * Resolves `{{vault:<name>}}` placeholders strictly within the authorized caller's
 * own Vault scope (global + optional matching agent_id). Never resolves another user's secrets.
 */
export function resolveAcpProfileEnv(params: {
  db?: HostDatabase;
  userId?: string;
  agentId?: string;
  baseEnv?: NodeJS.ProcessEnv;
  profileEnv?: Record<string, string>;
  executable?: string;
  confined?: boolean;
}): ResolvedAcpEnvResult {
  const env = sanitizeAcpChildEnv(params.baseEnv ?? process.env, params.executable);
  const plaintexts: string[] = [];

  let vaultByName: Map<string, string> | null = null;
  const loadCallerVault = (): Map<string, string> => {
    if (vaultByName) return vaultByName;
    vaultByName = new Map();
    if (!params.db || !params.userId) return vaultByName;
    try {
      const rows = params.db.db
        .prepare(
          `SELECT name, env_var_name, cipher_text, iv, auth_tag
           FROM vault_secrets
           WHERE user_id = ? AND (scope = 'global' OR (? IS NOT NULL AND agent_id = ?))
           ORDER BY CASE WHEN scope = 'agent' THEN 1 ELSE 0 END ASC, updated_at_ms ASC`,
        )
        .all(params.userId, params.agentId ?? null, params.agentId ?? null) as Record<string, unknown>[];
      for (const r of rows) {
        try {
          const val = decryptVaultSecret(params.db.dataDir, {
            cipherText: String(r.cipher_text),
            iv: String(r.iv),
            authTag: String(r.auth_tag),
          });
          if (!val) continue;
          const name = String(r.name ?? '').trim();
          if (name) vaultByName.set(name, val);
          const envVar = r.env_var_name ? String(r.env_var_name).trim() : '';
          if (envVar) vaultByName.set(envVar, val);
        } catch {
          // skip undecryptable rows
        }
      }
    } catch {
      // ignore if vault_secrets unavailable
    }
    return vaultByName;
  };

  if (params.profileEnv && typeof params.profileEnv === 'object') {
    for (const [k, rawVal] of Object.entries(params.profileEnv)) {
      if (!k || EXPLICIT_BLOCKED_ENV_KEYS.has(k) || SCRUBBED_OVERRIDE_KEY_RE.test(k)) continue;
      const valStr = String(rawVal ?? '');
      const resolved = valStr.replace(VAULT_REF_RE, (_full, refName: string) => {
        const map = loadCallerVault();
        const found = map.get(refName);
        if (found !== undefined) {
          plaintexts.push(found);
          return found;
        }
        return '';
      });
      env[k] = resolved;
    }
  }

  if (params.confined) {
    env.PATH = sandboxRuntimePath(env.PATH);
    for (const key of Object.keys(env)) {
      if (/^(?:DYLD_|LD_|GCONV_PATH$|GLIBC_TUNABLES$)/.test(key)) delete env[key];
    }
  }

  const scrubOutput = (text: string): string =>
    plaintexts.length > 0 ? scrubSecrets(text, plaintexts) : text;

  return { env, plaintexts, scrubOutput };
}

export function resolveAcpBlockedPaths(hostDataDir?: string): string[] {
  if (!hostDataDir) return [];
  const names = [
    'host.db',
    'host.db-wal',
    'host.db-shm',
    'host.sqlite',
    'host.sqlite-wal',
    'host.sqlite-shm',
    '.vault-key',
    'vault.key',
  ];
  return [...new Set(names.map((n) => resolveLongestExistingRealPath(path.join(hostDataDir, n))))];
}

export function isPathInsideRoots(candidate: string, roots: readonly string[]): boolean {
  if (!candidate || roots.length === 0) return false;
  const primaryRoot = path.resolve(roots[0]!);
  const absCand = path.resolve(primaryRoot, candidate);
  const realCand = resolveLongestExistingRealPath(absCand);
  for (const r of roots) {
    const absRoot = path.resolve(r);
    const realRoot = resolveLongestExistingRealPath(absRoot);
    const withinAbs =
      process.platform === 'win32'
        ? absCand.toLowerCase() === absRoot.toLowerCase() ||
          absCand.toLowerCase().startsWith((absRoot.endsWith(path.sep) ? absRoot : absRoot + path.sep).toLowerCase())
        : absCand === absRoot || absCand.startsWith(absRoot.endsWith(path.sep) ? absRoot : absRoot + path.sep);
    const withinReal =
      process.platform === 'win32'
        ? realCand.toLowerCase() === realRoot.toLowerCase() ||
          realCand.toLowerCase().startsWith((realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep).toLowerCase())
        : realCand === realRoot || realCand.startsWith(realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep);
    if (withinAbs && withinReal) return true;
  }
  return false;
}

export function assertAcpPathAllowed(
  candidate: string,
  roots: readonly string[],
  blockedPaths: readonly string[],
): string {
  if (!candidate || !candidate.trim()) {
    throw new Error('Path is required');
  }
  const primaryRoot = path.resolve(roots[0]!);
  const absCand = path.resolve(primaryRoot, candidate);
  const realCand = resolveLongestExistingRealPath(absCand);
  assertNotProtectedHostPath(realCand, blockedPaths);
  if (!isPathInsideRoots(candidate, roots)) {
    throw new Error('Path outside workspace root');
  }
  return realCand;
}

function quoteWinCmdArg(arg: string): string {
  if (!/[\s"&|<>^()]/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '""')}"`;
}

export function expandAcpHomePath(raw: string): string {
  const s = raw.trim();
  if (s === '~') return os.homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(os.homedir(), s.slice(2));
  return s;
}

export function prepareAcpSpawnCommand(
  executable: string,
  args: string[],
  opts: {
    sandbox: AcpSandboxMode;
    cwd: string;
    allowedCwds?: readonly string[];
    extraReadPaths?: readonly string[];
    extraWritePaths?: readonly string[];
    hostDataDir?: string;
    blockedPaths?: readonly string[];
  },
): { command: string; args: string[]; sandboxApplied: boolean } {
  let cmd = executable;
  let cmdArgs = [...args];

  // Quote Windows .cmd/.bat shims cleanly without exposing arbitrary shell syntax
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(cmd)) {
    cmdArgs = ['/d', '/s', '/c', [quoteWinCmdArg(cmd), ...cmdArgs.map(quoteWinCmdArg)].join(' ')];
    cmd = process.env.ComSpec || 'cmd.exe';
  }

  if (opts.sandbox === 'none') {
    return { command: cmd, args: cmdArgs, sandboxApplied: false };
  }

  const canonicalize = (raw: string): string => {
    const abs = path.resolve(expandAcpHomePath(raw));
    try {
      return fs.existsSync(abs) ? fs.realpathSync.native(abs) : resolveLongestExistingRealPath(abs);
    } catch {
      return abs;
    }
  };
  const canonicalRoots = [
    ...new Set(
      [opts.cwd, ...(opts.allowedCwds ?? []), ...(opts.extraWritePaths ?? [])]
        .filter((r): r is string => Boolean(r && r.trim()))
        .map(canonicalize),
    ),
  ];
  const canonicalExtraRead = [
    ...new Set(
      (opts.extraReadPaths ?? [])
        .filter((r): r is string => Boolean(r && r.trim()))
        .map(canonicalize),
    ),
  ];
  const blocked = opts.blockedPaths ?? resolveAcpBlockedPaths(opts.hostDataDir);
  // Fail-closed: reject extra paths overlapping protected Host files.
  for (const p of [...canonicalRoots, ...canonicalExtraRead]) {
    if (blocked.some((b) => p === b || p.startsWith(b + path.sep) || b.startsWith(p + path.sep))) {
      throw new Error('Workspace access denied: ACP sandbox path overlaps protected Host data');
    }
  }
  const wrapped = wrapCommandWithOsSandbox(cmd, cmdArgs, {
    mode: opts.sandbox,
    workspaceRoot: canonicalRoots[0],
    allowedRoots: canonicalRoots,
    extraReadPaths: canonicalExtraRead,
    blockedPaths: blocked,
    fullFs: false,
  });
  return { command: wrapped.cmd, args: wrapped.args, sandboxApplied: wrapped.applied };
}
