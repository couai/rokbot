import { spawn } from 'node:child_process';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { LocalPermissionStore } from './local-permissions.js';

export interface LocalExecRequest {
  command: string;
  args?: string[];
  cwd?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  env?: Record<string, string>;
  approvalId?: string;
}

export interface LocalExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
}

export class SensitivePathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SensitivePathError';
  }
}

const SENSITIVE_HOME_SEGMENTS = [
  '.ssh',
  '.gnupg',
  '.aws',
  '.kube',
  '.docker',
  '.config/gcloud',
  '.npmrc',
  '.netrc',
  '.git-credentials',
  'Library/Keychains',
  'Library/Application Support/RokBot',
  'AppData/Roaming/RokBot',
];

const SENSITIVE_SYSTEM_ROOTS = [
  '/etc/shadow',
  '/etc/sudoers',
  '/etc/ssh',
  '/private/etc/shadow',
  '/private/etc/sudoers',
  '/private/etc/ssh',
  '/System',
  'C:\\Windows\\System32\\config',
];

const SENSITIVE_BASENAMES = new Set([
  '.env',
  '.env.local',
  '.env.production',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'credentials.json',
  'accounts.json',
  'secrets.json',
]);

const SHELL_EXECUTABLES = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'csh',
  'tcsh',
  'fish',
  'cmd',
  'cmd.exe',
  'powershell',
  'powershell.exe',
  'pwsh',
  'pwsh.exe',
]);

const INTERPRETER_EXECUTABLES = new Set([
  'node',
  'nodejs',
  'python',
  'python2',
  'python3',
  'ruby',
  'perl',
  'php',
  'osascript',
  'deno',
  'bun',
  'tsx',
]);

const DANGEROUS_ENV_KEYS = new Set([
  'BASH_ENV',
  'ENV',
  'CDPATH',
  'NODE_OPTIONS',
  'PYTHONSTARTUP',
  'PERL5OPT',
  'RUBYOPT',
  'LD_PRELOAD',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
]);

function normalizeForCompare(p: string): string {
  const resolved = path.resolve(p).replace(/\\/g, '/');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Canonicalizes `targetPath` via `fs.realpathSync`, walking up to the nearest
 * existing ancestor (and following dangling symlinks) when leaf segments do not exist yet.
 */
export function realpathNearestSync(targetPath: string, depth = 0): string {
  const resolved = path.resolve(targetPath);
  if (depth > 40) return resolved;
  const suffix: string[] = [];
  let current = resolved;

  while (true) {
    try {
      const real = fsSync.realpathSync(current);
      return suffix.length === 0 ? real : path.join(real, ...suffix.reverse());
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return resolved;
      }
      // Follow dangling symlinks so links pointing into non-existent sensitive files still resolve.
      try {
        const lst = fsSync.lstatSync(current);
        if (lst.isSymbolicLink()) {
          const linkTarget = fsSync.readlinkSync(current);
          const nextTarget = path.resolve(path.dirname(current), linkTarget);
          const resolvedLink = realpathNearestSync(nextTarget, depth + 1);
          return suffix.length === 0 ? resolvedLink : path.join(resolvedLink, ...suffix.reverse());
        }
      } catch {
        // Not a symlink; keep walking up ancestors.
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      suffix.push(path.basename(current));
      current = parent;
    }
  }
}

export function isSensitivePath(
  candidate: string,
  options?: { homeDir?: string; userDataDir?: string; exemptRoots?: readonly string[] },
): boolean {
  if (!candidate || typeof candidate !== 'string') return false;
  if (candidate.includes('\0')) return true;

  const homeDir = normalizeForCompare(options?.homeDir ?? os.homedir());
  const norm = normalizeForCompare(candidate);

  const isExempt = (options?.exemptRoots ?? []).some((root) => {
    const r = normalizeForCompare(root);
    return norm === r || norm.startsWith(`${r}/`);
  });

  if (options?.userDataDir && !isExempt) {
    const ud = normalizeForCompare(options.userDataDir);
    if (norm === ud || norm.startsWith(`${ud}/`)) {
      return true;
    }
  }

  for (const seg of SENSITIVE_HOME_SEGMENTS) {
    const full = `${homeDir}/${seg.replace(/\\/g, '/')}`;
    const cmpFull = process.platform === 'win32' ? full.toLowerCase() : full;
    if (norm === cmpFull || norm.startsWith(`${cmpFull}/`)) {
      return true;
    }
  }

  for (const sysRoot of SENSITIVE_SYSTEM_ROOTS) {
    const cmpSys = process.platform === 'win32' ? sysRoot.replace(/\\/g, '/').toLowerCase() : sysRoot;
    if (norm === cmpSys || norm.startsWith(`${cmpSys}/`)) {
      return true;
    }
  }

  const base = path.posix.basename(norm);
  if (SENSITIVE_BASENAMES.has(base)) {
    return true;
  }

  return false;
}

export function isSensitiveCanonical(
  candidate: string,
  rawOptions: { homeDir?: string; userDataDir?: string; exemptRoots?: readonly string[] } | undefined,
  realOptions: { homeDir?: string; userDataDir?: string; exemptRoots?: readonly string[] },
): boolean {
  if (isSensitivePath(candidate, rawOptions) || isSensitivePath(candidate, realOptions)) {
    return true;
  }
  const canonical = realpathNearestSync(candidate);
  return isSensitivePath(canonical, rawOptions) || isSensitivePath(canonical, realOptions);
}

function expandHomeAndFileUrl(raw: string, homeDir: string): string {
  let cleaned = raw;
  if (cleaned.startsWith('file://')) {
    try {
      cleaned = fileURLToPath(cleaned);
    } catch {
      // keep raw
    }
  }
  if (cleaned === '~' || cleaned === '$HOME' || cleaned === '${HOME}') {
    return homeDir;
  }
  if (cleaned.startsWith('~/') || cleaned.startsWith('~\\')) {
    return path.join(homeDir, cleaned.slice(2));
  }
  if (cleaned.startsWith('$HOME/') || cleaned.startsWith('$HOME\\')) {
    return path.join(homeDir, cleaned.slice('$HOME/'.length));
  }
  if (cleaned.startsWith('${HOME}/') || cleaned.startsWith('${HOME}\\')) {
    return path.join(homeDir, cleaned.slice('${HOME}/'.length));
  }
  if (/^%USERPROFILE%[\\/]/i.test(cleaned)) {
    return path.join(homeDir, cleaned.slice('%USERPROFILE%/'.length));
  }
  if (/^%HOME%[\\/]/i.test(cleaned)) {
    return path.join(homeDir, cleaned.slice('%HOME%/'.length));
  }
  return cleaned;
}

function dequoteAndUnescapeShellPiece(piece: string): string[] {
  const variants = new Set<string>();
  const trimmed = piece.replace(/^['"]|['"]$/g, '').replace(/[;,)]+$/, '');
  if (!trimmed) return [];
  variants.add(trimmed);
  // Strip interior quotes used for shell obfuscation (e.g. ~/.s"s"h/id_rsa -> ~/.ssh/id_rsa).
  const noQuotes = trimmed.replace(/['"]/g, '');
  if (noQuotes) variants.add(noQuotes);
  // On POSIX (or forward-slash tokens), also check backslash-unescaped form (e.g. ~/.s\sh -> ~/.ssh).
  if (process.platform !== 'win32' && !/^[A-Za-z]:\\/.test(noQuotes) && !noQuotes.startsWith('~\\')) {
    const unescaped = noQuotes.replace(/\\(.)/g, '$1');
    if (unescaped) variants.add(unescaped);
  }
  return [...variants];
}

function splitShellAware(input: string): string[] {
  const out: string[] = [];
  const rawParts = input
    .split(/[\s|&;<>()]+/)
    .map((s) => s.replace(/[;,)]+$/, ''))
    .filter(Boolean);

  for (const part of rawParts) {
    for (const v of dequoteAndUnescapeShellPiece(part)) {
      out.push(v);
      const eqIdx = v.indexOf('=');
      if (eqIdx > 0 && eqIdx < v.length - 1) {
        const rhs = v.slice(eqIdx + 1);
        for (const rv of dequoteAndUnescapeShellPiece(rhs)) {
          out.push(rv);
        }
      }
      // Handle glued short flags such as -i~/.ssh/config or -f/etc/shadow.
      const shortFlagMatch = /^-[A-Za-z]([~/.$%\\].+)$/.exec(v);
      if (shortFlagMatch?.[1]) {
        out.push(shortFlagMatch[1]);
      }
    }
  }
  return out;
}

function extractPathTokens(command: string, args: readonly string[], cwd: string, homeDir: string): string[] {
  const tokens: string[] = [];
  const rawPieces = [command, ...args].flatMap((item) => splitShellAware(item));

  for (const piece of rawPieces) {
    const expanded = expandHomeAndFileUrl(piece, homeDir);
    if (!expanded) continue;
    if (expanded.includes('\0')) {
      tokens.push(expanded);
      continue;
    }
    const resolved =
      path.isAbsolute(expanded) || /^[A-Za-z]:[\\/]/.test(expanded)
        ? path.resolve(expanded)
        : path.resolve(cwd, expanded);
    tokens.push(resolved);
  }
  return tokens;
}

function containsSensitiveLiteral(text: string): boolean {
  const lower = text.replace(/\\/g, '/').toLowerCase();
  for (const seg of SENSITIVE_HOME_SEGMENTS) {
    const normSeg = seg.replace(/\\/g, '/').toLowerCase();
    if (lower.includes(normSeg)) return true;
  }
  for (const sysRoot of SENSITIVE_SYSTEM_ROOTS) {
    const normSys = sysRoot.replace(/\\/g, '/').toLowerCase();
    if (lower.includes(normSys)) return true;
  }
  for (const base of SENSITIVE_BASENAMES) {
    if (new RegExp(`(^|[/\\\\'"\\s])${base.replace(/\./g, '\\.')}($|[/\\\\'"\\s])`, 'i').test(lower)) {
      return true;
    }
  }
  return false;
}

function normalizeInlineScript(script: string): string {
  // Decode \xHH and \uHHHH / \u{H...} escapes and collapse adjacent string literal concatenation.
  let normalized = script
    .replace(/\\x([0-9a-fA-F]{2})/g, (_m, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/\\u\{([0-9a-fA-F]+)\}/g, (_m, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
  // Collapse 'a' + 'b', "a" + "b", or Python/C adjacent literals 'a' 'b'.
  for (let i = 0; i < 4; i += 1) {
    const next = normalized
      .replace(/'\s*(?:\+\s*)?'/g, '')
      .replace(/"\s*(?:\+\s*)?"/g, '');
    if (next === normalized) break;
    normalized = next;
  }
  return normalized;
}

function globTokenToMatcher(globPattern: string): RegExp {
  const norm = globPattern.replace(/\\/g, '/');
  let re = '^';
  for (let i = 0; i < norm.length; i += 1) {
    const ch = norm[i]!;
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        re += '.*';
        i += 1;
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else if (ch === '[') {
      const closeIdx = norm.indexOf(']', i + 1);
      if (closeIdx > i + 1) {
        let body = norm.slice(i + 1, closeIdx);
        if (body.startsWith('!')) body = `^${body.slice(1)}`;
        re += `[${body.replace(/\\/g, '\\\\')}]`;
        i = closeIdx;
      } else {
        re += '\\[';
      }
    } else if (/[.+^${}()|\\]/.test(ch)) {
      re += `\\${ch}`;
    } else {
      re += ch;
    }
  }
  return new RegExp(`${re}$`, process.platform === 'win32' ? 'i' : '');
}

function hasGlobWildcard(token: string): boolean {
  return /[*?]/.test(token) || /\[[^\]]+\]/.test(token);
}

function isSensitiveGlobToken(
  rawPiece: string,
  cwd: string,
  homeDir: string,
  rawOptions: { homeDir?: string; userDataDir?: string; exemptRoots?: readonly string[] } | undefined,
  realOptions: { homeDir: string; userDataDir?: string; exemptRoots?: readonly string[] },
): boolean {
  const expanded = expandHomeAndFileUrl(rawPiece, homeDir);
  if (!expanded || !hasGlobWildcard(expanded)) return false;

  const resolved =
    path.isAbsolute(expanded) || /^[A-Za-z]:[\\/]/.test(expanded)
      ? path.resolve(expanded)
      : path.resolve(cwd, expanded);

  // 1. Check non-wildcard directory prefix (catches e.g. ~/.ssh/* and symlink-dir/*).
  const normExpanded = expanded.replace(/\\/g, '/');
  const normResolved = resolved.replace(/\\/g, '/');
  const firstWildIdx = normResolved.search(/[*?[]/);
  if (firstWildIdx > 0) {
    const slashBefore = normResolved.lastIndexOf('/', firstWildIdx);
    if (slashBefore >= 0) {
      const prefix = normResolved.slice(0, slashBefore) || '/';
      if (isSensitiveCanonical(prefix, rawOptions, realOptions)) {
        return true;
      }
    }
  }

  // 2. Match resolved glob pattern against all protected roots/segments.
  let matcher: RegExp;
  try {
    matcher = globTokenToMatcher(normResolved);
  } catch {
    return true;
  }

  const protectedTargets: string[] = [];
  const homeCandidates = new Set([normalizeForCompare(homeDir), normalizeForCompare(realOptions.homeDir)]);
  for (const h of homeCandidates) {
    for (const seg of SENSITIVE_HOME_SEGMENTS) {
      const full = `${h}/${seg.replace(/\\/g, '/')}`;
      protectedTargets.push(full, `${full}/id_rsa`, `${full}/credentials`);
    }
  }
  for (const sysRoot of SENSITIVE_SYSTEM_ROOTS) {
    const normSys = sysRoot.replace(/\\/g, '/');
    protectedTargets.push(normSys, `${normSys}/x`);
  }
  if (rawOptions?.userDataDir) {
    const ud = normalizeForCompare(rawOptions.userDataDir);
    protectedTargets.push(ud, `${ud}/accounts.json`);
  }
  if (realOptions.userDataDir) {
    const rud = normalizeForCompare(realOptions.userDataDir);
    protectedTargets.push(rud, `${rud}/accounts.json`);
  }

  for (const target of protectedTargets) {
    if (matcher.test(target)) return true;
  }

  // 3. Check basename wildcard against sensitive basenames (while allowing bare `*` or `*.ts` in safe workdirs).
  const basePattern = path.posix.basename(normExpanded);
  if (hasGlobWildcard(basePattern) && basePattern !== '*' && basePattern !== '**') {
    try {
      const baseRe = globTokenToMatcher(basePattern);
      const startsWithWildcard = basePattern.startsWith('*') || basePattern.startsWith('?');
      for (const base of SENSITIVE_BASENAMES) {
        if (startsWithWildcard && base.startsWith('.')) continue;
        if (baseRe.test(base)) return true;
      }
    } catch {
      return true;
    }
  }

  return false;
}

export function assertSafeShellInvocation(
  args: readonly string[],
  options?: { cwd?: string; homeDir?: string; userDataDir?: string; exemptRoots?: readonly string[] },
): void {
  const joined = args.join(' ');
  // Block dynamic shell constructs that evade static path inspection.
  const hasCommandSub = /\$\([^)]*\)|`[^`]*`|<\(|>\(|\$'|\$"|\{[^},]+,[^}]+\}/.test(joined);
  const hasEvalOrSource = /(?:^|[;&|\s])(?:eval|source|\.)\s+/.test(joined);
  const hasNonHomeVar = /\$(?!HOME\b|\{HOME\})[A-Za-z_{@]/.test(joined);
  const hasWinPctVar = /%(?!USERPROFILE%|HOME%)[A-Za-z_][A-Za-z0-9_]*%/i.test(joined);
  if (hasCommandSub || hasEvalOrSource || hasNonHomeVar || hasWinPctVar || containsSensitiveLiteral(joined)) {
    throw new SensitivePathError('Shell command uses dynamic expansion or references a protected path');
  }

  const homeDir = options?.homeDir ?? os.homedir();
  const cwd = options?.cwd ? path.resolve(expandHomeAndFileUrl(options.cwd, homeDir)) : homeDir;
  const rawOptions = { homeDir, userDataDir: options?.userDataDir, exemptRoots: options?.exemptRoots };
  const realOptions = {
    homeDir: realpathNearestSync(homeDir),
    ...(options?.userDataDir ? { userDataDir: realpathNearestSync(options.userDataDir) } : {}),
    ...(options?.exemptRoots ? { exemptRoots: options.exemptRoots.map((r) => realpathNearestSync(r)) } : {}),
  };
  for (const piece of splitShellAware(joined)) {
    if (isSensitiveGlobToken(piece, cwd, homeDir, rawOptions, realOptions)) {
      throw new SensitivePathError('Shell command uses wildcard matching a protected path');
    }
  }
}

function assertInlineScriptBodySafe(script: string): void {
  const normalized = normalizeInlineScript(script);
  if (containsSensitiveLiteral(script) || containsSensitiveLiteral(normalized)) {
    throw new SensitivePathError('Inline script references a protected path');
  }
  const usesDynamicDecoder =
    /\b(?:fromCharCode|chr|atob|Buffer\.from|b64decode|eval|exec)\s*\(/i.test(normalized);
  const accessesFsOrHome =
    /\b(?:readFile|readFileSync|createReadStream|open|readdir|readdirSync|homedir|expanduser|Path)\b|\b(?:HOME|USERPROFILE)\b/.test(
      normalized,
    );
  if (usesDynamicDecoder && accessesFsOrHome) {
    throw new SensitivePathError('Inline script uses obfuscated filesystem/home access');
  }
}

export function assertSafeInlineInterpreter(
  args: readonly string[],
  options?: {
    execBase?: string;
    cwd?: string;
    homeDir?: string;
    userDataDir?: string;
    exemptRoots?: readonly string[];
  },
): void {
  const execBase = options?.execBase?.toLowerCase() ?? '';
  const inlineFlags = new Set(['-e', '-c', '-E', '--eval', '-p', '--print']);
  if (execBase === 'php') inlineFlags.add('-r');
  const preloadFlags = new Set(['--require', '--import', '--loader', '--experimental-loader']);
  if (execBase !== 'php') preloadFlags.add('-r');
  if (execBase === 'perl' || execBase === '') preloadFlags.add('-M');

  const homeDir = options?.homeDir ?? os.homedir();
  const cwd = options?.cwd ? path.resolve(expandHomeAndFileUrl(options.cwd, homeDir)) : homeDir;
  const rawOptions = { homeDir, userDataDir: options?.userDataDir, exemptRoots: options?.exemptRoots };
  const realOptions = {
    homeDir: realpathNearestSync(homeDir),
    ...(options?.userDataDir ? { userDataDir: realpathNearestSync(options.userDataDir) } : {}),
    ...(options?.exemptRoots ? { exemptRoots: options.exemptRoots.map((r) => realpathNearestSync(r)) } : {}),
  };

  const checkPreloadTarget = (target: string) => {
    const trimmed = target.trim();
    if (!trimmed) return;
    if (/^(?:data|javascript):/i.test(trimmed)) {
      throw new SensitivePathError('Interpreter preload flag cannot use data: or javascript: URI');
    }
    if (containsSensitiveLiteral(trimmed)) {
      throw new SensitivePathError('Interpreter preload flag references a protected path');
    }
    const expanded = expandHomeAndFileUrl(trimmed, homeDir);
    const resolved =
      path.isAbsolute(expanded) || /^[A-Za-z]:[\\/]/.test(expanded)
        ? path.resolve(expanded)
        : path.resolve(cwd, expanded);
    if (isSensitiveCanonical(resolved, rawOptions, realOptions)) {
      throw new SensitivePathError(`Interpreter preload flag targets a protected path: ${resolved}`);
    }
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    let script = '';
    let preloadTarget = '';

    if (inlineFlags.has(arg) && i + 1 < args.length) {
      script = args[i + 1]!;
      i += 1;
    } else if (arg.startsWith('--eval=') || arg.startsWith('--print=')) {
      script = arg.slice(arg.indexOf('=') + 1);
    } else if (/^-(?:e|c|E|p).+/.test(arg) || (execBase === 'php' && /^-r.+/.test(arg))) {
      script = arg.slice(2);
    } else if (preloadFlags.has(arg) && i + 1 < args.length) {
      preloadTarget = args[i + 1]!;
      i += 1;
    } else if (
      arg.startsWith('--require=') ||
      arg.startsWith('--import=') ||
      arg.startsWith('--loader=') ||
      arg.startsWith('--experimental-loader=')
    ) {
      preloadTarget = arg.slice(arg.indexOf('=') + 1);
    } else if ((execBase !== 'php' && /^-r.+/.test(arg)) || ((execBase === 'perl' || execBase === '') && /^-M.+/.test(arg))) {
      preloadTarget = arg.slice(2);
    }

    if (script) {
      assertInlineScriptBodySafe(script);
    }
    if (preloadTarget) {
      checkPreloadTarget(preloadTarget);
    }
  }
}

function parsePlainCommandLine(cmd: string): { command: string; args: string[] } {
  if (/[\r\n\0|&;<>()$`*?{}[\]]/.test(cmd)) {
    throw new Error('Shell metacharacters are not allowed without explicit executable and args array');
  }
  const tokens: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (quote) {
    throw new Error('Unterminated quote in command');
  }
  if (cur.length > 0) {
    tokens.push(cur);
  }
  if (tokens.length === 0) {
    throw new Error('Command must be non-empty');
  }
  return { command: tokens[0]!, args: tokens.slice(1) };
}

const WRAPPER_EXECUTABLES = new Set(['env', 'timeout', 'nice', 'nohup', 'time', 'command']);

function splitEnvSplitString(raw: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur.length > 0) tokens.push(cur);
  return tokens;
}

/**
 * Unwraps common POSIX wrapper commands (`env`, `timeout`, `nice`, `nohup`, `time`, `command`)
 * so shell and inline-interpreter safety checks still apply to the inner executable and its args.
 */
export function unwrapWrapperCommand(
  command: string,
  args: readonly string[],
): { command: string; execBase: string; args: string[] } {
  let currentCmd = command;
  let currentArgs = [...args];

  for (let depth = 0; depth < 8; depth += 1) {
    const base = path.basename(currentCmd).toLowerCase();
    if (!WRAPPER_EXECUTABLES.has(base) || currentArgs.length === 0) {
      return { command: currentCmd, execBase: base, args: currentArgs };
    }

    let idx = 0;
    let endOfOptions = false;
    let durationConsumed = base !== 'timeout';

    while (idx < currentArgs.length) {
      const arg = currentArgs[idx]!;
      if (!endOfOptions && arg === '--') {
        endOfOptions = true;
        idx += 1;
        continue;
      }

      if (!endOfOptions && arg.startsWith('-') && arg.length > 1) {
        if (base === 'env') {
          if (arg === '-u' || arg === '--unset' || arg === '-C' || arg === '--chdir' || arg === '-P' || arg === '-a' || arg === '--argv0') {
            idx += 2;
            continue;
          }
          if (arg === '-S' || arg === '--split-string' || arg.startsWith('--split-string=')) {
            const splitRaw = arg.startsWith('--split-string=')
              ? arg.slice('--split-string='.length)
              : (currentArgs[idx + 1] ?? '');
            const step = arg.startsWith('--split-string=') ? 1 : 2;
            const splitTokens = splitEnvSplitString(splitRaw);
            currentArgs = [...splitTokens, ...currentArgs.slice(idx + step)];
            idx = 0;
            continue;
          }
          idx += 1;
          continue;
        }
        if (base === 'timeout') {
          if (arg === '-s' || arg === '--signal' || arg === '-k' || arg === '--kill-after') {
            idx += 2;
            continue;
          }
          idx += 1;
          continue;
        }
        if (base === 'nice') {
          if (arg === '-n' || arg === '--adjustment') {
            idx += 2;
            continue;
          }
          idx += 1;
          continue;
        }
        if (base === 'time') {
          if (arg === '-f' || arg === '--format' || arg === '-o' || arg === '--output') {
            idx += 2;
            continue;
          }
          idx += 1;
          continue;
        }
        // nohup / command flags (e.g. -p, -v, -V) take no separate argument
        idx += 1;
        continue;
      }

      if (base === 'env' && /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) {
        const key = arg.slice(0, arg.indexOf('=')).toUpperCase();
        if (DANGEROUS_ENV_KEYS.has(key)) {
          throw new SensitivePathError(`Setting protected environment variable is blocked: ${key}`);
        }
        idx += 1;
        continue;
      }

      if (base === 'timeout' && !durationConsumed) {
        durationConsumed = true;
        idx += 1;
        continue;
      }

      break;
    }

    if (idx >= currentArgs.length) {
      return { command: currentCmd, execBase: base, args: currentArgs };
    }
    currentCmd = currentArgs[idx]!;
    currentArgs = currentArgs.slice(idx + 1);
  }

  return {
    command: currentCmd,
    execBase: path.basename(currentCmd).toLowerCase(),
    args: currentArgs,
  };
}

export function sanitizeChildEnv(reqEnv?: Record<string, string>): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!DANGEROUS_ENV_KEYS.has(k.toUpperCase())) {
      merged[k] = v;
    }
  }
  if (reqEnv) {
    for (const [k, v] of Object.entries(reqEnv)) {
      if (!DANGEROUS_ENV_KEYS.has(k.toUpperCase())) {
        merged[k] = v;
      }
    }
  }
  return merged;
}

export function assertSafeShellCommand(params: {
  command: string;
  cwd: string;
  homeDir?: string;
  userDataDir?: string;
  exemptRoots?: readonly string[];
}): void {
  const homeDir = params.homeDir ?? os.homedir();
  const rawOptions = { homeDir, userDataDir: params.userDataDir, exemptRoots: params.exemptRoots };
  const realOptions = {
    homeDir: realpathNearestSync(homeDir),
    ...(params.userDataDir ? { userDataDir: realpathNearestSync(params.userDataDir) } : {}),
    ...(params.exemptRoots ? { exemptRoots: params.exemptRoots.map((r) => realpathNearestSync(r)) } : {}),
  };
  const cwd = path.resolve(expandHomeAndFileUrl(params.cwd, homeDir));
  if (isSensitiveCanonical(cwd, rawOptions, realOptions)) {
    throw new SensitivePathError(`Working directory is protected: ${cwd}`);
  }
  assertSafeShellInvocation(['-c', params.command], {
    cwd,
    homeDir,
    userDataDir: params.userDataDir,
    exemptRoots: params.exemptRoots,
  });
  for (const tok of extractPathTokens('/bin/sh', ['-c', params.command], cwd, homeDir)) {
    if (isSensitiveCanonical(tok, rawOptions, realOptions)) {
      throw new SensitivePathError(`Access to sensitive path is blocked: ${tok}`);
    }
  }
  for (const segment of params.command.split(/(?:&&|\|\||[;|&])/)) {
    const trimmedSeg = segment.trim();
    if (!trimmedSeg) continue;
    try {
      const parsed = parsePlainCommandLine(trimmedSeg.replace(/[*?[\]]/g, ''));
      const unwrapped = unwrapWrapperCommand(parsed.command, parsed.args);
      if (INTERPRETER_EXECUTABLES.has(unwrapped.execBase) && unwrapped.args.length > 0) {
        assertSafeInlineInterpreter(unwrapped.args, {
          execBase: unwrapped.execBase,
          cwd,
          homeDir,
          userDataDir: params.userDataDir,
          exemptRoots: params.exemptRoots,
        });
      }
    } catch (err) {
      if (err instanceof SensitivePathError) throw err;
    }
  }
}

function createAbortError(signal?: AbortSignal, fallbackMessage = 'Local command aborted'): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === 'string' && reason.trim() ? reason : fallbackMessage);
  err.name = 'AbortError';
  return err;
}

/**
 * Guards `cwd` and path-like arguments against credential / OS-secret locations before spawning.
 * Always spawns with `shell: false` to eliminate implicit shell injection.
 */
export async function executeLocalCommand(
  req: LocalExecRequest,
  options?: {
    homeDir?: string;
    userDataDir?: string;
    permissionStore?: LocalPermissionStore;
    signal?: AbortSignal;
  },
  signalArg?: AbortSignal,
): Promise<LocalExecResult> {
  const signal = signalArg ?? options?.signal;
  if (signal?.aborted) {
    throw createAbortError(signal, 'Local command aborted before launch');
  }

  const rawCmd = req.command?.trim();
  if (!rawCmd) {
    throw new Error('Command must be non-empty');
  }

  let cmd = rawCmd;
  let args = Array.isArray(req.args) ? [...req.args] : [];
  if (!Array.isArray(req.args) && /\s/.test(rawCmd) && !fsSync.existsSync(rawCmd)) {
    const parsed = parsePlainCommandLine(rawCmd);
    cmd = parsed.command;
    args = parsed.args;
  } else if (args.length === 0 && /[\r\n\0|&;<>()$`]/.test(cmd)) {
    throw new Error('Shell metacharacters are not allowed in executable name');
  }

  const homeDir = options?.homeDir ?? os.homedir();
  const realOptions = {
    homeDir: realpathNearestSync(homeDir),
    ...(options?.userDataDir ? { userDataDir: realpathNearestSync(options.userDataDir) } : {}),
  };

  const expandedCwd = req.cwd ? expandHomeAndFileUrl(req.cwd, homeDir) : homeDir;
  const cwd = path.resolve(expandedCwd);
  if (isSensitiveCanonical(cwd, options, realOptions)) {
    throw new SensitivePathError(`Working directory is protected: ${cwd}`);
  }

  const unwrapped = unwrapWrapperCommand(cmd, args);
  if (SHELL_EXECUTABLES.has(unwrapped.execBase) && unwrapped.args.length > 0) {
    assertSafeShellInvocation(unwrapped.args, { cwd, homeDir, userDataDir: options?.userDataDir });
  }
  if (INTERPRETER_EXECUTABLES.has(unwrapped.execBase) && unwrapped.args.length > 0) {
    assertSafeInlineInterpreter(unwrapped.args, {
      execBase: unwrapped.execBase,
      cwd,
      homeDir,
      userDataDir: options?.userDataDir,
    });
  }

  for (const tok of extractPathTokens(cmd, args, cwd, homeDir)) {
    if (isSensitiveCanonical(tok, options, realOptions)) {
      throw new SensitivePathError(`Access to sensitive path is blocked: ${tok}`);
    }
  }

  if (options?.permissionStore) {
    await options.permissionStore.checkAndConsume({
      tool: 'exec.run',
      target: cmd,
      approvalId: req.approvalId,
      isMutating: true,
    });
    if (signal?.aborted) {
      throw createAbortError(signal, 'Local command aborted before launch');
    }
  }

  const timeoutMs = Math.min(Math.max(req.timeoutMs ?? 30_000, 100), 300_000);
  const maxBytes = Math.min(Math.max(req.maxOutputBytes ?? 512 * 1024, 1024), 4 * 1024 * 1024);

  const useDetachedGroup = process.platform !== 'win32';
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      shell: false,
      detached: useDetachedGroup,
      env: sanitizeChildEnv(req.env),
      windowsHide: true,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalBytes = 0;
    let truncated = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let escalationTimer: ReturnType<typeof setTimeout> | null = null;

    const append = (list: Buffer[], chunk: Buffer) => {
      if (totalBytes >= maxBytes) {
        truncated = true;
        return;
      }
      const remaining = maxBytes - totalBytes;
      if (chunk.length > remaining) {
        list.push(chunk.subarray(0, remaining));
        totalBytes = maxBytes;
        truncated = true;
      } else {
        list.push(chunk);
        totalBytes += chunk.length;
      }
    };

    child.stdout?.on('data', (d: Buffer) => append(stdoutChunks, d));
    child.stderr?.on('data', (d: Buffer) => append(stderrChunks, d));

    const killTree = (sig: NodeJS.Signals) => {
      if (useDetachedGroup && typeof child.pid === 'number' && child.pid > 0) {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch {
          // fall through to direct child.kill
        }
      }
      try {
        child.kill(sig);
      } catch {
        // ignore
      }
    };

    const terminateWithEscalation = () => {
      killTree('SIGTERM');
      if (!escalationTimer) {
        escalationTimer = setTimeout(() => {
          escalationTimer = null;
          killTree('SIGKILL');
        }, 1500);
        escalationTimer.unref?.();
      }
    };

    const cleanup = () => {
      clearTimeout(timer);
      if (escalationTimer) {
        clearTimeout(escalationTimer);
        escalationTimer = null;
      }
      signal?.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      if (settled || aborted) return;
      aborted = true;
      clearTimeout(timer);
      terminateWithEscalation();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminateWithEscalation();
    }, timeoutMs);

    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(aborted ? createAbortError(signal) : err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (aborted) {
        reject(createAbortError(signal));
        return;
      }
      resolve({
        exitCode: code,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        timedOut,
        truncated,
      });
    });
  });
}
