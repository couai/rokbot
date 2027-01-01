import fs from 'node:fs';
import { BoxdError, type BoxdExecRequest } from '../boxd-types.js';
import {
  classifyShellCommandSafety,
  detectMacosTccShellAccess,
  resolveHostSandboxMode,
  sandboxRuntimePath,
  wrapCommandWithOsSandbox,
  wrapCommandWithOsSandboxAsync,
} from '../os-sandbox.js';
import { resolveLongestExistingRealPath, resolveLongestExistingRealPathAsync } from './paths.js';
import type { HostLocalBoxConfig } from './types.js';

const SCRUBBED_HOST_ENV_KEYS = [
  'ROKBOT_ADMIN_PASSWORD',
  'ROKBOT_VAULT_KEY',
  'ROKBOT_VAULT_MASTER_KEY',
  'ROKBOT_BOX_TOKEN',
  'BOXD_TOKEN',
];

export function sanitizeHostChildEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (SCRUBBED_HOST_ENV_KEYS.includes(k)) continue;
    if (/^ROKBOT_.*(KEY|SECRET|TOKEN|PASSWORD)$/i.test(k)) continue;
    out[k] = v;
  }
  return out;
}

export function buildChildEnv(
  cfg: HostLocalBoxConfig,
  resolvePath: (input: string) => string,
  extra: Record<string, string> | undefined,
  confined: boolean,
): NodeJS.ProcessEnv {
  const confinedHome = confined ? resolvePath('/home/box') : undefined;
  return assembleChildEnv(cfg, extra, confined, confinedHome);
}

export async function buildChildEnvAsync(
  cfg: HostLocalBoxConfig,
  resolvePathAsync: (input: string) => Promise<string>,
  extra: Record<string, string> | undefined,
  confined: boolean,
): Promise<NodeJS.ProcessEnv> {
  const confinedHome = confined ? await resolvePathAsync('/home/box') : undefined;
  return assembleChildEnv(cfg, extra, confined, confinedHome);
}

function assembleChildEnv(
  cfg: HostLocalBoxConfig,
  extra: Record<string, string> | undefined,
  confined: boolean,
  confinedHome: string | undefined,
): NodeJS.ProcessEnv {
  // A scoped child should not inherit Host credentials or a user-level startup script.
  const env: NodeJS.ProcessEnv = confined
    ? { PATH: process.env.PATH, LANG: process.env.LANG, LC_ALL: process.env.LC_ALL, TZ: process.env.TZ }
    : sanitizeHostChildEnv(process.env);
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (!SCRUBBED_HOST_ENV_KEYS.includes(k) && !/^ROKBOT_.*(KEY|SECRET|TOKEN|PASSWORD)$/i.test(k)) {
        env[k] = String(v);
      }
    }
  }
  env.ROKBOT_WORKSPACE = cfg.workspaceRoot;
  env.ROKBOT_BOX_MODE = 'host';
  if (confined) {
    // Keep temporary files private to this agent. Ignore session overrides of these
    // paths and dynamic loader variables that could affect the sandbox launcher.
    const home = confinedHome ?? cfg.agentHomeDir;
    env.PATH = sandboxRuntimePath(env.PATH);
    env.HOME = home;
    env.TMPDIR = env.TMP = env.TEMP = home;
    for (const key of Object.keys(env)) {
      if (/^(?:DYLD_|LD_|GCONV_PATH$|GLIBC_TUNABLES$)/.test(key)) delete env[key];
    }
  } else {
    env.HOME ||= cfg.agentHomeDir;
  }
  return env;
}

interface LaunchContext {
  cfg: HostLocalBoxConfig;
  allowedRoots: readonly string[];
  blockedPaths: readonly string[];
  resolvePath(input: string): string;
  buildChildEnv(extra: Record<string, string> | undefined, confined: boolean): NodeJS.ProcessEnv;
}

interface LaunchContextAsync {
  cfg: HostLocalBoxConfig;
  allowedRoots: readonly string[];
  blockedPaths: readonly string[];
  resolvePathAsync(input: string): Promise<string>;
  buildChildEnvAsync(extra: Record<string, string> | undefined, confined: boolean): Promise<NodeJS.ProcessEnv>;
}

function resolveExecCommandSpecs(req: BoxdExecRequest): { argv: string[]; mode: ReturnType<typeof resolveHostSandboxMode> | 'read-only' | undefined } {
  const rawCmd = Array.isArray(req.cmd) ? req.cmd.join(' ') : String(req.cmd ?? '');
  const tccCheck = detectMacosTccShellAccess(rawCmd);
  if (tccCheck.blocked) {
    throw new BoxdError(403, 'path_forbidden', tccCheck.reason ?? 'Blocked macOS TCC-protected path access');
  }
  const argv = Array.isArray(req.cmd)
    ? req.cmd.map(String)
    : process.platform === 'win32'
      ? [process.env.ComSpec || 'cmd.exe', '/c', req.cmd]
      : ['/bin/sh', '-c', req.cmd];
  if (!argv[0]) throw new BoxdError(400, 'bad_request', 'Empty command array');
  const mode = req.sandbox ??
    (resolveHostSandboxMode() === 'off' &&
     process.env.ROKBOT_HOST_SANDBOX_AUTO_READONLY === '1' &&
     typeof req.cmd === 'string' && classifyShellCommandSafety(req.cmd).readOnly
      ? 'read-only'
      : undefined);
  return { argv, mode };
}

export function prepareExec(ctx: LaunchContext, req: BoxdExecRequest, opts: { managed?: boolean }) {
  const { argv, mode } = resolveExecCommandSpecs(req);
  const cwd = ctx.resolvePath(req.cwd?.trim() || ctx.cfg.workspaceRoot);
  // Roots were canonicalized when the client was created. Never follow a root
  // replaced with a symlink between launches into a newly granted directory.
  if (!ctx.cfg.fullFs && ctx.allowedRoots.some((r) => resolveLongestExistingRealPath(r) !== r)) {
    throw new BoxdError(403, 'path_forbidden', 'Workspace access denied: allowed root changed');
  }
  const workspaceRoot = ctx.resolvePath(ctx.cfg.workspaceRoot);
  const wrapped = wrapCommandWithOsSandbox(argv[0]!, argv.slice(1), {
    mode,
    workspaceRoot,
    allowedRoots: ctx.allowedRoots,
    blockedPaths: ctx.blockedPaths,
    fullFs: ctx.cfg.fullFs,
  });
  const env = ctx.buildChildEnv(req.env, wrapped.applied);
  // Managed jobs report spawn failure for an explicit nonexistent cwd.
  if (!opts.managed || !req.cwd || cwd === workspaceRoot) fs.mkdirSync(cwd, { recursive: true });
  return { cmd: wrapped.cmd, args: wrapped.args, cwd, env };
}

export async function prepareExecAsync(ctx: LaunchContextAsync, req: BoxdExecRequest, opts: { managed?: boolean }) {
  const { argv, mode } = resolveExecCommandSpecs(req);
  const [cwd, workspaceRoot, rootsChanged] = await Promise.all([
    ctx.resolvePathAsync(req.cwd?.trim() || ctx.cfg.workspaceRoot),
    ctx.resolvePathAsync(ctx.cfg.workspaceRoot),
    ctx.cfg.fullFs
      ? Promise.resolve(false)
      : Promise.all(ctx.allowedRoots.map((r) => resolveLongestExistingRealPathAsync(r))).then((resolved) =>
          resolved.some((real, idx) => real !== ctx.allowedRoots[idx]),
        ),
  ]);
  if (rootsChanged) {
    throw new BoxdError(403, 'path_forbidden', 'Workspace access denied: allowed root changed');
  }
  const wrapped = await wrapCommandWithOsSandboxAsync(argv[0]!, argv.slice(1), {
    mode,
    workspaceRoot,
    allowedRoots: ctx.allowedRoots,
    blockedPaths: ctx.blockedPaths,
    fullFs: ctx.cfg.fullFs,
  });
  const env = await ctx.buildChildEnvAsync(req.env, wrapped.applied);
  if (!opts.managed || !req.cwd || cwd === workspaceRoot) {
    await fs.promises.mkdir(cwd, { recursive: true });
  }
  return { cmd: wrapped.cmd, args: wrapped.args, cwd, env };
}
