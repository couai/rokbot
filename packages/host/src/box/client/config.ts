import fs from 'node:fs';
import path from 'node:path';
import type { HostDatabase } from '../../storage/db.js';
import type { BoxMode } from '@rokbot/protocol';
import { HttpError } from '../../util/http.js';
import type { BoxRuntimeConfig, HostWorkspaceIsolationMode } from './types.js';

const DOCKER_INTERNAL_BOX_HOSTS = new Set(['box', 'rokbot-box']);

export function isDockerInternalBoxUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return DOCKER_INTERNAL_BOX_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function resolveStoredOrEnvBoxUrl(
  storedVal: unknown,
  optVal: unknown,
  envVal: unknown,
  runningInDocker = fs.existsSync('/.dockerenv'),
): string {
  const nonEmpty = (v: unknown): string | undefined =>
    typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
  const stored = nonEmpty(storedVal);
  const opt = nonEmpty(optVal);
  const env = nonEmpty(envVal);
  if (!runningInDocker && stored && isDockerInternalBoxUrl(stored)) {
    const reachableFallback =
      (opt && !isDockerInternalBoxUrl(opt) ? opt : undefined) ??
      (env && !isDockerInternalBoxUrl(env) ? env : undefined);
    if (reachableFallback) return reachableFallback;
  }
  return stored ?? opt ?? env ?? '';
}

function normalizeMode(raw: unknown): BoxMode | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim().toLowerCase();
  if (v === 'local' || v === 'compose' || v === 'builtin') return 'local';
  if (v === 'remote' || v === 'host' || v === 'none') return v;
  if (v === 'disabled' || v === 'off' || v === 'no-box' || v === 'nobox') return 'none';
  if (v === 'self') return 'host';
  return null;
}

function normalizeWorkspaceIsolation(raw: unknown): HostWorkspaceIsolationMode | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim().toLowerCase();
  if (v === 'isolated' || v === 'per-agent' || v === 'per_agent' || v === '1' || v === 'true' || v === 'on') {
    return 'isolated';
  }
  if (v === 'shared' || v === '0' || v === 'false' || v === 'off') {
    return 'shared';
  }
  return null;
}

interface BoxDefaults extends Partial<Pick<BoxRuntimeConfig,
  'hostWorkspaceDir' | 'hostWorkspaceIsolation' | 'hostAllowedRoots' | 'hostFullFs' |
  'hostGuiEnabled' | 'hostVncUrl' | 'hostVncUsername' | 'hostVncPassword'
>> {
  boxMode?: BoxMode;
  defaultExecUrl?: string;
  defaultWindowUrl?: string;
  defaultVncUrl?: string;
  defaultDesktopVncUrl?: string;
  defaultBoxToken?: string;
}

export function readBoxConfig(db: HostDatabase, opts: BoxDefaults): BoxRuntimeConfig {
  const stored = db.getJsonScope<Partial<BoxRuntimeConfig> | null>('box_config', null) ?? {};
  const envMode = normalizeMode(process.env.ROKBOT_BOX_MODE);
  const storedMode = normalizeMode(stored.mode);
  const optMode = normalizeMode(opts.boxMode);
  const mode: BoxMode = storedMode ?? optMode ?? envMode ?? 'remote';

  const envRoots = (process.env.ROKBOT_HOST_BOX_ROOTS ?? '')
    .split(path.delimiter)
    .map((s) => s.trim())
    .filter(Boolean);
  // An explicit empty list revokes grants under the startup roots.
  const hostAllowedRoots =
    Array.isArray(stored.hostAllowedRoots)
      ? stored.hostAllowedRoots.map(String).filter(Boolean)
      : opts.hostAllowedRoots ?? envRoots;

  const envFullFs = process.env.ROKBOT_HOST_BOX_FULL_FS === '1' || process.env.ROKBOT_HOST_BOX_FULL_FS === 'true';
  const envIsolation = normalizeWorkspaceIsolation(process.env.ROKBOT_HOST_PER_AGENT_WORKSPACE);
  const storedIsolation = normalizeWorkspaceIsolation(stored.hostWorkspaceIsolation);
  const optIsolation = normalizeWorkspaceIsolation(opts.hostWorkspaceIsolation);
  const hostWorkspaceIsolation: HostWorkspaceIsolationMode = storedIsolation ?? optIsolation ?? envIsolation ?? 'shared';
  const envGuiRaw = (process.env.ROKBOT_HOST_BOX_GUI ?? '').trim().toLowerCase();
  const envGuiEnabled = envGuiRaw ? envGuiRaw !== '0' && envGuiRaw !== 'false' && envGuiRaw !== 'off' : true;

  const nonEmptyUrl = (v: unknown): string | undefined =>
    typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
  const nonEmptyToken = (v: unknown): string | undefined =>
    typeof v === 'string' && v.trim() !== '' ? v : undefined;
  const runningInDocker = fs.existsSync('/.dockerenv');
  const resolveUrl = (storedVal: unknown, optVal: unknown, envVal: unknown): string =>
    resolveStoredOrEnvBoxUrl(storedVal, optVal, envVal, runningInDocker);

  return {
    mode,
    remoteExecUrl: resolveUrl(stored.remoteExecUrl, opts.defaultExecUrl, process.env.ROKBOT_BOX_EXEC_URL),
    remoteWindowUrl: resolveUrl(stored.remoteWindowUrl, opts.defaultWindowUrl, process.env.ROKBOT_BOX_WINDOW_URL),
    remoteVncUrl: resolveUrl(
      stored.remoteVncUrl,
      opts.defaultVncUrl,
      nonEmptyUrl(process.env.ROKBOT_BOX_VNC_URL) ?? process.env.ROKBOT_BOX_NOVNC_URL,
    ),
    remoteDesktopVncUrl: resolveUrl(
      stored.remoteDesktopVncUrl,
      opts.defaultDesktopVncUrl,
      process.env.ROKBOT_BOX_DESKTOP_VNC_URL,
    ),
    remoteToken:
      nonEmptyToken(stored.remoteToken) ??
      nonEmptyToken(opts.defaultBoxToken) ??
      nonEmptyToken(process.env.ROKBOT_BOX_TOKEN) ??
      '',
    hostWorkspaceDir: (typeof stored.hostWorkspaceDir === 'string' && stored.hostWorkspaceDir.trim())
      ? stored.hostWorkspaceDir.trim()
      : (opts.hostWorkspaceDir || process.env.ROKBOT_HOST_BOX_WORKSPACE || path.join(db.dataDir, 'host-workspace')),
    hostWorkspaceIsolation,
    hostAllowedRoots,
    hostFullFs: typeof stored.hostFullFs === 'boolean'
      ? stored.hostFullFs
      : (opts.hostFullFs ?? envFullFs),
    hostGuiEnabled: typeof stored.hostGuiEnabled === 'boolean'
      ? stored.hostGuiEnabled
      : (opts.hostGuiEnabled ?? envGuiEnabled),
    hostVncUrl:
      nonEmptyUrl(stored.hostVncUrl) ??
      nonEmptyUrl(opts.hostVncUrl) ??
      nonEmptyUrl(process.env.ROKBOT_HOST_BOX_VNC_URL) ??
      '',
    hostVncUsername:
      nonEmptyUrl(stored.hostVncUsername) ??
      nonEmptyUrl(opts.hostVncUsername) ??
      nonEmptyUrl(process.env.ROKBOT_HOST_BOX_VNC_USERNAME) ??
      '',
    hostVncPassword:
      nonEmptyToken(stored.hostVncPassword) ??
      nonEmptyToken(opts.hostVncPassword) ??
      nonEmptyToken(process.env.ROKBOT_HOST_BOX_VNC_PASSWORD) ??
      '',
  };
}

export function patchBoxConfig(
  current: BoxRuntimeConfig,
  patch: Partial<BoxRuntimeConfig> & { clearHostVncPassword?: boolean },
): BoxRuntimeConfig {
  const nextMode = patch.mode !== undefined ? normalizeMode(patch.mode) : current.mode;
  if (!nextMode) {
    throw new HttpError(400, 'Invalid box mode (expected local, remote, host, or none)');
  }
  const nextToken =
    typeof patch.remoteToken === 'string' &&
    patch.remoteToken.trim() !== '' &&
    patch.remoteToken.trim() !== '••••••••'
      ? patch.remoteToken
      : current.remoteToken;
  const nextHostVncPassword = patch.clearHostVncPassword
    ? ''
    : typeof patch.hostVncPassword === 'string' &&
        patch.hostVncPassword !== '' &&
        patch.hostVncPassword !== '••••••••'
      ? patch.hostVncPassword
      : current.hostVncPassword;

  let nextWorkspaceIsolation = current.hostWorkspaceIsolation;
  if (patch.hostWorkspaceIsolation !== undefined) {
    const normalizedIsolation = normalizeWorkspaceIsolation(patch.hostWorkspaceIsolation);
    if (!normalizedIsolation) {
      throw new HttpError(400, 'Invalid hostWorkspaceIsolation (expected shared or isolated)');
    }
    nextWorkspaceIsolation = normalizedIsolation;
  }

  return {
    mode: nextMode,
    remoteExecUrl: typeof patch.remoteExecUrl === 'string' ? patch.remoteExecUrl.trim() : current.remoteExecUrl,
    remoteWindowUrl: typeof patch.remoteWindowUrl === 'string' ? patch.remoteWindowUrl.trim() : current.remoteWindowUrl,
    remoteVncUrl: typeof patch.remoteVncUrl === 'string' ? patch.remoteVncUrl.trim() : current.remoteVncUrl,
    remoteDesktopVncUrl:
      typeof patch.remoteDesktopVncUrl === 'string' ? patch.remoteDesktopVncUrl.trim() : current.remoteDesktopVncUrl,
    remoteToken: nextToken,
    hostWorkspaceDir:
      typeof patch.hostWorkspaceDir === 'string' && patch.hostWorkspaceDir.trim()
        ? patch.hostWorkspaceDir.trim()
        : current.hostWorkspaceDir,
    hostWorkspaceIsolation: nextWorkspaceIsolation,
    hostAllowedRoots: Array.isArray(patch.hostAllowedRoots)
      ? patch.hostAllowedRoots.map((s) => String(s).trim()).filter(Boolean)
      : current.hostAllowedRoots,
    hostFullFs: typeof patch.hostFullFs === 'boolean' ? patch.hostFullFs : current.hostFullFs,
    hostGuiEnabled: typeof patch.hostGuiEnabled === 'boolean' ? patch.hostGuiEnabled : current.hostGuiEnabled,
    hostVncUrl: typeof patch.hostVncUrl === 'string' ? patch.hostVncUrl.trim() : current.hostVncUrl,
    hostVncUsername:
      typeof patch.hostVncUsername === 'string' ? patch.hostVncUsername.trim() : current.hostVncUsername,
    hostVncPassword: nextHostVncPassword,
  };
}
