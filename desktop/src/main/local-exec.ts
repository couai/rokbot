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

export const SHELL_EXECUTABLES = new Set([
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

export const INTERPRETER_EXECUTABLES = new Set([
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
  'IFS',
  'NODE_OPTIONS',
  'NODE_PATH',
  'PYTHONSTARTUP',
  'PYTHONPATH',
  'PYTHONHOME',
  'PERL5OPT',
  'PERL5LIB',
  'RUBYOPT',
  'RUBYLIB',
  'ZDOTDIR',
  'SHELLOPTS',
  'BASHOPTS',
  'PS4',
  'GIT_SSH_COMMAND',
  'GIT_PROXY_COMMAND',
  'GIT_EXEC_PATH',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_EXTERNAL_DIFF',
  'OPENSSL_CONF',
  'OPENSSL_ENGINES',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'LD_AUDIT',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
]);

const BUILTIN_EVAL_COMMANDS = new Set(['eval', 'source', '.']);

function isDangerousEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  return isSensitiveEnvKeyExact(upper);
}

function isSensitiveEnvKeyExact(upper: string): boolean {
  return DANGEROUS_ENV_KEYS.has(upper) || upper.startsWith('LD_') || upper.startsWith('DYLD_');
}

function isBlockedEnvOverrideKey(key: string): boolean {
  const upper = key.toUpperCase();
  return isSensitiveEnvKeyExact(upper) || upper === 'HOME' || upper === 'USERPROFILE' || upper === 'PATH';
}

function assertSafeUnwrappedHead(execBase: string): void {
  if (BUILTIN_EVAL_COMMANDS.has(execBase)) {
    throw new SensitivePathError(`Shell eval/source builtin is blocked: ${execBase}`);
  }
}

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

export function expandHomeAndFileUrl(raw: string, homeDir: string): string {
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
  const rawParts = stripPosixLineContinuations(input)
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

function extractPathTokens(
  command: string,
  args: readonly string[],
  cwd: string,
  homeDir: string,
  options?: { isWindowsShell?: boolean },
): string[] {
  const tokens: string[] = [];
  const rawPieces = [command, ...args].flatMap((item) => splitShellAware(item));

  for (const piece of rawPieces) {
    let expanded = expandHomeAndFileUrl(piece, homeDir);
    if (!expanded) continue;
    if (options?.isWindowsShell && process.platform !== 'win32' && !/^[A-Za-z]:[\\/]/.test(expanded)) {
      expanded = expanded.replace(/\\/g, '/');
    }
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

/**
 * Collapses `cmd.exe` caret escapes (`^`) outside double quotes and empty-quote
 * obfuscation (`""`) so path/shell inspection sees the effective command text.
 */
export function normalizeCmdExeCommand(text: string): string {
  let out = '';
  let inDoubleQuote = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (!inDoubleQuote && ch === '^') {
      if (text[i + 1] === '\r' && text[i + 2] === '\n') {
        i += 2;
        continue;
      }
      if (text[i + 1] === '\n') {
        i += 1;
        continue;
      }
      if (i + 1 < text.length) {
        out += text[i + 1]!;
        i += 1;
        continue;
      }
    }
    if (ch === '"') {
      inDoubleQuote = !inDoubleQuote;
    }
    out += ch;
  }
  return out.replace(/""/g, '');
}

function containsSensitiveLiteral(text: string): boolean {
  const lower = stripPosixLineContinuations(text).replace(/\\/g, '/').toLowerCase();
  for (const seg of SENSITIVE_HOME_SEGMENTS) {
    const normSeg = seg.replace(/\\/g, '/').toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(?:^|[^a-z0-9_.-])${normSeg}(?:$|[^a-z0-9_.-])`, 'i').test(lower)) {
      return true;
    }
  }
  for (const sysRoot of SENSITIVE_SYSTEM_ROOTS) {
    const normSys = sysRoot.replace(/\\/g, '/').toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(?:^|[^a-z0-9_.-])${normSys}(?:$|[^a-z0-9_.-])`, 'i').test(lower)) {
      return true;
    }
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
  const extractQuotedItems = (rawList: string): string[] | null => {
    const items: string[] = [];
    const parts = rawList.split(',');
    for (const part of parts) {
      const m = /^\s*(['"])([^'"]*)\1\s*$/.exec(part);
      if (!m) return null;
      items.push(m[2]!);
    }
    return items.length > 0 ? items : null;
  };
  // Collapse 'a' + 'b', "a" + "b", PHP 'a' . 'b', or Python/C adjacent literals 'a' 'b',
  // and resolve literal array/path joins (e.g. ['/etc','shadow'].join('/'), '/'.join([...]), -join '/').
  for (let i = 0; i < 4; i += 1) {
    let next = normalized
      .replace(/'\s*(?:[+.]\s*)?'/g, '')
      .replace(/"\s*(?:[+.]\s*)?"/g, '');
    next = next
      .replace(
        /\[\s*((?:['"][^'"]*['"]\s*,\s*)*['"][^'"]*['"])\s*\]\s*\.join\s*\(\s*(['"])([^'"]*)\2\s*\)/gi,
        (_m, list: string, quote: string, sep: string) => {
          const items = extractQuotedItems(list);
          return items ? `${quote}${items.join(sep)}${quote}` : _m;
        },
      )
      .replace(
        /(['"])([^'"]*)\1\s*\.join\s*\(\s*\[\s*((?:['"][^'"]*['"]\s*,\s*)*['"][^'"]*['"])\s*\]\s*\)/gi,
        (_m, quote: string, sep: string, list: string) => {
          const items = extractQuotedItems(list);
          return items ? `${quote}${items.join(sep)}${quote}` : _m;
        },
      )
      .replace(
        /@?\(\s*((?:['"][^'"]*['"]\s*,\s*)*['"][^'"]*['"])\s*\)\s*-join\s*(['"])([^'"]*)\2/gi,
        (_m, list: string, quote: string, sep: string) => {
          const items = extractQuotedItems(list);
          return items ? `${quote}${items.join(sep)}${quote}` : _m;
        },
      )
      .replace(
        /-join\s*@?\(\s*((?:['"][^'"]*['"]\s*,\s*)*['"][^'"]*['"])\s*\)/gi,
        (_m, list: string) => {
          const items = extractQuotedItems(list);
          return items ? `'${items.join('')}'` : _m;
        },
      )
      .replace(
        /(?:\b(?:os\.)?path\.join|\bPath\.Combine|Path\]::Combine)\s*\(\s*((?:['"][^'"]*['"]\s*,\s*)*['"][^'"]*['"])\s*\)/gi,
        (_m, list: string) => {
          const items = extractQuotedItems(list);
          return items ? `'${items.join('/')}'` : _m;
        },
      );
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

function isPowerShellExecBase(execBase?: string): boolean {
  const lower = execBase?.toLowerCase() ?? '';
  return lower === 'powershell' || lower === 'powershell.exe' || lower === 'pwsh' || lower === 'pwsh.exe';
}

const POWERSHELL_ENCODED_FLAG_RE =
  /^[-/]{1,2}(e|ec|en|enc|enco|encod|encode|encoded|encodedc|encodedco|encodedcom|encodedcomm|encodedcomma|encodedcomman|encodedcommand)(?:[:=](.*))?$/i;

function decodePowerShellEncodedCommand(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) {
    throw new SensitivePathError('Malformed base64 payload in PowerShell -EncodedCommand');
  }
  const buf = Buffer.from(trimmed, 'base64');
  if (buf.length === 0 || buf.length % 2 !== 0 || buf.toString('base64') !== trimmed) {
    throw new SensitivePathError('Malformed base64 payload in PowerShell -EncodedCommand');
  }
  const decoded = buf.toString('utf16le');
  if (!decoded.trim() || decoded.includes('\0')) {
    throw new SensitivePathError('Invalid UTF-16LE payload in PowerShell -EncodedCommand');
  }
  return decoded;
}

function extractPowerShellEncodedPayloads(
  args: readonly string[],
  execBase?: string,
): string[] {
  const payloads: string[] = [];
  const isPs = isPowerShellExecBase(execBase);
  const hasExplicitNonPs = Boolean(execBase) && !isPs;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    const match = POWERSHELL_ENCODED_FLAG_RE.exec(arg);
    if (!match) continue;
    const flag = match[1]!.toLowerCase();
    const inlineVal = match[2];

    if (hasExplicitNonPs && (flag === 'e' || flag === 'ec' || flag === 'en')) {
      continue;
    }

    if (!isPs && execBase === undefined && (flag === 'e' || flag === 'ec' || flag === 'en') && inlineVal === undefined) {
      const next = args[i + 1];
      if (next === undefined) {
        throw new SensitivePathError(`PowerShell -${flag} flag is missing a payload`);
      }
      if (next.startsWith('-') || /\.(?:sh|bash|zsh|ksh|fish|csh|tcsh)$/i.test(next)) {
        continue;
      }
    }

    if (inlineVal !== undefined) {
      if (!inlineVal.trim()) {
        throw new SensitivePathError(`PowerShell -${flag} flag is missing a payload`);
      }
      payloads.push(inlineVal);
    } else {
      const next = args[i + 1];
      if (next === undefined || !next.trim()) {
        throw new SensitivePathError(`PowerShell -${flag} flag is missing a payload`);
      }
      payloads.push(next);
      i += 1;
    }
  }
  return payloads;
}

const LEADING_SHELL_PREFIX_KEYWORDS = new Set([
  '!',
  'builtin',
  'if',
  'then',
  'elif',
  'else',
  'while',
  'until',
  'do',
  'coproc',
  'noglob',
  'nocorrect',
]);

function stripLeadingShellPrefixes(rawTokens: readonly string[]): string[] {
  const tokens = [...rawTokens];
  let strippedBrace = false;
  let strippedParen = false;
  while (tokens.length > 0) {
    const tok = tokens[0]!;
    if (tok === '{') {
      strippedBrace = true;
      tokens.shift();
      continue;
    }
    if (tok === '(') {
      strippedParen = true;
      tokens.shift();
      continue;
    }
    if (tok === 'builtin') {
      tokens.shift();
      while (tokens.length > 0 && /^[-+][A-Za-z]+$/.test(tokens[0]!)) {
        tokens.shift();
      }
      if (tokens[0] === '--') {
        tokens.shift();
      }
      continue;
    }
    if (LEADING_SHELL_PREFIX_KEYWORDS.has(tok)) {
      tokens.shift();
      continue;
    }
    if (tok.startsWith('{') && !tok.includes(',')) {
      strippedBrace = true;
      tokens[0] = tok.slice(1);
      if (!tokens[0]) tokens.shift();
      continue;
    }
    if (tok.startsWith('(')) {
      strippedParen = true;
      tokens[0] = tok.slice(1);
      if (!tokens[0]) tokens.shift();
      continue;
    }
    if (tok === 'exec') {
      tokens.shift();
      let stopAfterExec = false;
      while (tokens.length > 0) {
        const flag = tokens[0]!;
        if (flag === '--') {
          tokens.shift();
          stopAfterExec = true;
          break;
        }
        if (/^-[cl]+$/.test(flag)) {
          tokens.shift();
          continue;
        }
        if (/^-[cl]*a$/.test(flag)) {
          tokens.shift();
          if (tokens.length > 0) {
            tokens.shift();
          }
          continue;
        }
        if (/^-[cl]*a.+$/.test(flag)) {
          tokens.shift();
          continue;
        }
        break;
      }
      if (stopAfterExec) break;
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      const key = tok.slice(0, tok.indexOf('=')).toUpperCase();
      if (isBlockedEnvOverrideKey(key)) {
        throw new SensitivePathError(`Setting protected environment variable is blocked: ${key}`);
      }
      tokens.shift();
      continue;
    }
    if (/^[-/][A-Za-z-]+$/.test(tok)) {
      tokens.shift();
      continue;
    }
    break;
  }
  while (tokens.length > 0) {
    const last = tokens[tokens.length - 1]!;
    if (last === '}' || last === ')') {
      tokens.pop();
      continue;
    }
    if (strippedBrace && last.endsWith('}') && !last.includes('{')) {
      const trimmed = last.slice(0, -1);
      if (trimmed) tokens[tokens.length - 1] = trimmed;
      else tokens.pop();
      strippedBrace = false;
      continue;
    }
    if (strippedParen && last.endsWith(')') && !last.includes('(')) {
      const trimmed = last.slice(0, -1);
      if (trimmed) tokens[tokens.length - 1] = trimmed;
      else tokens.pop();
      strippedParen = false;
      continue;
    }
    break;
  }
  return tokens;
}

function stripPowerShellEncodedArgs(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    const match = POWERSHELL_ENCODED_FLAG_RE.exec(arg);
    if (match) {
      if (match[2] === undefined && i + 1 < args.length) {
        i += 1;
      }
      continue;
    }
    out.push(arg);
  }
  return out;
}

function hasUnquotedBacktick(text: string): boolean {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inSingle) {
      if (ch === "'") {
        if (text[i + 1] === "'") {
          i += 1;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (inDouble) {
      if (ch === '`') {
        return true;
      }
      if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === '`') {
      return true;
    }
  }
  return false;
}

function extractPowerShellPlainScriptText(plainArgs: readonly string[]): string {
  return extractShellScriptBodyForScan(plainArgs, false, true);
}

function parseHeredocRedir(
  text: string,
  idx: number,
): { delim: string; stripTabs: boolean; quoted: boolean; endIdx: number } | null {
  if (text[idx] !== '<' || text[idx + 1] !== '<' || text[idx + 2] === '<' || text[idx + 2] === '(') {
    return null;
  }
  let pos = idx + 2;
  let stripTabs = false;
  if (text[pos] === '-') {
    stripTabs = true;
    pos += 1;
  }
  while (pos < text.length && (text[pos] === ' ' || text[pos] === '\t')) {
    pos += 1;
  }
  let delim = '';
  let quoted = false;
  let q: "'" | '"' | "$'" | null = null;
  while (pos < text.length) {
    const c = text[pos]!;
    if (q) {
      if (q === "$'" && c === '\\' && pos + 1 < text.length) {
        const esc = text[pos + 1]!;
        if (esc === 'x' || esc === 'X') {
          const hex = /^[0-9a-fA-F]{1,2}/.exec(text.slice(pos + 2))?.[0];
          if (hex) {
            delim += String.fromCharCode(Number.parseInt(hex, 16));
            pos += 2 + hex.length;
            continue;
          }
        } else if (esc === 'u' || esc === 'U') {
          const maxLen = esc === 'u' ? 4 : 8;
          const hex = new RegExp(`^[0-9a-fA-F]{1,${maxLen}}`).exec(text.slice(pos + 2))?.[0];
          if (hex) {
            const cp = Number.parseInt(hex, 16);
            if (cp <= 0x10ffff) {
              delim += String.fromCodePoint(cp);
              pos += 2 + hex.length;
              continue;
            }
          }
        } else if (/[0-7]/.test(esc)) {
          const oct = /^[0-7]{1,3}/.exec(text.slice(pos + 1))?.[0]!;
          delim += String.fromCharCode(Number.parseInt(oct, 8) & 0xff);
          pos += 1 + oct.length;
          continue;
        } else if (esc === 'c' && pos + 2 < text.length) {
          delim += String.fromCharCode(text.charCodeAt(pos + 2) & 0x1f);
          pos += 3;
          continue;
        }
        const ansiMap: Record<string, string> = {
          a: '\x07',
          b: '\b',
          e: '\x1b',
          E: '\x1b',
          f: '\f',
          n: '\n',
          r: '\r',
          t: '\t',
          v: '\v',
          '\\': '\\',
          "'": "'",
          '"': '"',
          '?': '?',
        };
        delim += ansiMap[esc] ?? `\\${esc}`;
        pos += 2;
        continue;
      }
      if (q === '"' && c === '\\' && pos + 1 < text.length) {
        delim += text[pos + 1]!;
        pos += 2;
        continue;
      }
      if ((q === "$'" && c === "'") || c === q) {
        q = null;
        pos += 1;
        continue;
      }
      delim += c;
      pos += 1;
      continue;
    }
    if (/[\s;|&()<>]/.test(c)) break;
    if (c === '$' && text[pos + 1] === "'") {
      quoted = true;
      q = "$'";
      pos += 2;
      continue;
    }
    if (c === "'" || c === '"') {
      quoted = true;
      q = c;
      pos += 1;
      continue;
    }
    if (c === '\\' && pos + 1 < text.length) {
      quoted = true;
      delim += text[pos + 1]!;
      pos += 2;
      continue;
    }
    delim += c;
    pos += 1;
  }
  if (q !== null || !delim) return null;
  return { delim, stripTabs, quoted, endIdx: pos };
}

function consumeHeredocBodiesInStrip(
  text: string,
  startPos: number,
  pendingHeredocs: Array<{ delim: string; stripTabs: boolean; quoted: boolean }>,
  emit: (chunk: string) => void,
): number {
  let pos = startPos;
  while (pendingHeredocs.length > 0 && pos < text.length) {
    const hd = pendingHeredocs.shift()!;
    while (pos < text.length) {
      const nlIdx = text.indexOf('\n', pos);
      const lineEnd = nlIdx === -1 ? text.length : nlIdx;
      const rawLine = text.slice(pos, lineEnd);
      const lineNoCr = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      const cmpLine = hd.stripTabs ? lineNoCr.replace(/^\t+/, '') : lineNoCr;
      const hasNl = nlIdx !== -1;
      if (cmpLine === hd.delim) {
        emit(rawLine + (hasNl ? '\n' : ''));
        pos = hasNl ? nlIdx + 1 : text.length;
        break;
      }
      if (!hd.quoted && hasNl && lineNoCr.endsWith('\\')) {
        let trailingSlashes = 0;
        for (let k = lineNoCr.length - 1; k >= 0 && lineNoCr[k] === '\\'; k -= 1) {
          trailingSlashes += 1;
        }
        if (trailingSlashes % 2 === 1) {
          emit(lineNoCr.slice(0, -1));
          pos = nlIdx + 1;
          continue;
        }
      }
      emit(rawLine + (hasNl ? '\n' : ''));
      pos = hasNl ? nlIdx + 1 : text.length;
    }
  }
  pendingHeredocs.length = 0;
  return pos - 1;
}

function stripPosixLineContinuations(text: string): string {
  if (!text.includes('\\\n') && !text.includes('\\\r\n')) {
    return text;
  }
  let out = '';
  let quote: "'" | '"' | null = null;
  const pendingHeredocs: Array<{ delim: string; stripTabs: boolean; quoted: boolean }> = [];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      out += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') {
        if (text[i + 1] === '\n') {
          i += 1;
          continue;
        }
        if (text[i + 1] === '\r' && text[i + 2] === '\n') {
          i += 2;
          continue;
        }
        if (i + 1 < text.length) {
          out += ch + text[i + 1]!;
          i += 1;
          continue;
        }
      } else if (ch === '"') {
        quote = null;
      }
      out += ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /[\s;|&({]/.test(text[i - 1]!))) {
      while (i < text.length && text[i] !== '\n') {
        out += text[i]!;
        i += 1;
      }
      if (i < text.length) {
        out += text[i]!;
        if (pendingHeredocs.length > 0) {
          i = consumeHeredocBodiesInStrip(text, i + 1, pendingHeredocs, (chunk) => {
            out += chunk;
          });
        }
      }
      continue;
    }
    if (ch === '\\') {
      if (text[i + 1] === '\n') {
        i += 1;
        continue;
      }
      if (text[i + 1] === '\r' && text[i + 2] === '\n') {
        i += 2;
        continue;
      }
      if (i + 1 < text.length) {
        out += ch + text[i + 1]!;
        i += 1;
        continue;
      }
      out += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === '<') {
      const hd = parseHeredocRedir(text, i);
      if (hd) {
        pendingHeredocs.push({ delim: hd.delim, stripTabs: hd.stripTabs, quoted: hd.quoted });
        out += text.slice(i, hd.endIdx);
        i = hd.endIdx - 1;
        continue;
      }
    }
    out += ch;
    if (ch === '\n' && pendingHeredocs.length > 0) {
      i = consumeHeredocBodiesInStrip(text, i + 1, pendingHeredocs, (chunk) => {
        out += chunk;
      });
    }
  }
  return out;
}

function collectShellSegments(script: string): string[] {
  const src = stripPosixLineContinuations(script);
  const seen = new Set<string>();
  const addSegment = (raw: string) => {
    const trimmed = raw.trim();
    if (trimmed) seen.add(trimmed);
  };

  // Raw delimiter split catches commands following unbalanced quotes or # comments.
  for (const seg of src.split(/(?:&&|\|\||[;\r\n|&])/)) {
    addSegment(seg);
  }

  // Quote-aware top-level split preserves quoted inline interpreter bodies (e.g. node -e "a; b").
  let cur = '';
  let quote: '"' | "'" | null = null;
  let inComment = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]!;
    if (inComment) {
      if (ch === '\r' || ch === '\n') {
        inComment = false;
        addSegment(cur);
        cur = '';
      }
      continue;
    }
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < src.length) {
        cur += ch + src[i + 1]!;
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      cur += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < src.length && process.platform !== 'win32') {
      cur += ch + src[i + 1]!;
      i += 1;
      continue;
    }
    if (ch === '#' && (cur.length === 0 || /\s$/.test(cur))) {
      inComment = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '\r' || ch === '\n' || ch === ';' || ch === '|' || ch === '&') {
      addSegment(cur);
      cur = '';
      if ((ch === '|' || ch === '&') && src[i + 1] === ch) {
        i += 1;
      }
      continue;
    }
    cur += ch;
  }
  addSegment(cur);

  return [...seen];
}

function splitTopLevelShellStatements(script: string): string[] {
  const src = stripPosixLineContinuations(script);
  const statements: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let inComment = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]!;
    if (inComment) {
      if (ch === '\r' || ch === '\n') {
        inComment = false;
        if (cur.trim()) statements.push(cur);
        cur = '';
      }
      continue;
    }
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < src.length) {
        cur += ch + src[i + 1]!;
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      cur += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < src.length && process.platform !== 'win32') {
      cur += ch + src[i + 1]!;
      i += 1;
      continue;
    }
    if (ch === '#' && (cur.length === 0 || /\s$/.test(cur))) {
      inComment = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (
      ch === '\r' ||
      ch === '\n' ||
      ch === ';' ||
      ((ch === '&' || ch === '|') && src[i + 1] === ch)
    ) {
      if (cur.trim()) statements.push(cur);
      cur = '';
      if ((ch === '&' || ch === '|') && src[i + 1] === ch) {
        i += 1;
      }
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) statements.push(cur);
  return statements;
}

function splitUnquotedPipes(statement: string): string[] {
  const parts: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < statement.length; i += 1) {
    const ch = statement[i]!;
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < statement.length) {
        cur += ch + statement[i + 1]!;
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      cur += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < statement.length && process.platform !== 'win32') {
      cur += ch + statement[i + 1]!;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '|') {
      if (cur.trim()) parts.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur);
  return parts;
}

function hasUnquotedHereDocOrString(statement: string): boolean {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < statement.length; i += 1) {
    const ch = statement[i]!;
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < statement.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '\\' && i + 1 < statement.length && process.platform !== 'win32') {
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '<' && statement[i + 1] === '<') {
      return true;
    }
  }
  return false;
}

function isShellOrInterpreterHead(tokens: readonly string[]): boolean {
  if (tokens.length === 0) return false;
  const unwrapped = unwrapWrapperCommand(tokens[0]!, tokens.slice(1));
  return (
    SHELL_EXECUTABLES.has(unwrapped.execBase) ||
    INTERPRETER_EXECUTABLES.has(unwrapped.execBase) ||
    BUILTIN_EVAL_COMMANDS.has(unwrapped.execBase)
  );
}

function hasHereDocOrStringTargetingShellOrInterpreter(script: string): boolean {
  for (const stmt of splitTopLevelShellStatements(script)) {
    if (!hasUnquotedHereDocOrString(stmt)) continue;
    for (const seg of splitUnquotedPipes(stmt)) {
      const rawTokens = splitEnvSplitString(seg);
      const stripped = stripLeadingShellPrefixes(rawTokens);
      if (isShellOrInterpreterHead(stripped)) {
        return true;
      }
      // Also handle redirection-first syntax such as `<<< 'cat ~/.ssh/id_rsa' bash` or `0<<<'...' sh`.
      const withoutRedirs: string[] = [];
      for (let i = 0; i < stripped.length; i += 1) {
        const tok = stripped[i]!;
        if (/^(?:\d+)?<<<?$/.test(tok)) {
          i += 1;
          continue;
        }
        if (/^(?:\d+)?<<<?/.test(tok)) {
          continue;
        }
        withoutRedirs.push(tok);
      }
      if (withoutRedirs.length > 0 && isShellOrInterpreterHead(stripLeadingShellPrefixes(withoutRedirs))) {
        return true;
      }
    }
  }
  return false;
}

function checkEmbeddedPowerShellSegments(
  script: string,
  options: {
    cwd?: string;
    homeDir?: string;
    userDataDir?: string;
    exemptRoots?: readonly string[];
    depth: number;
    isWindowsShell?: boolean;
  },
): void {
  if (options.depth > 5) {
    throw new SensitivePathError('Nested encoded shell command depth exceeded');
  }
  for (const trimmedSeg of collectShellSegments(script)) {
    const splitOpts = options.isWindowsShell ? { unescapeBackslashes: false } : undefined;
    let tokens = stripLeadingShellPrefixes(splitEnvSplitString(trimmedSeg, splitOpts));
    if (tokens.length === 1 && /\s/.test(tokens[0]!)) {
      tokens = stripLeadingShellPrefixes(splitEnvSplitString(tokens[0]!, splitOpts));
    }
    if (tokens.length === 0) continue;
    const unwrapped = unwrapWrapperCommand(tokens[0]!, tokens.slice(1));
    assertSafeUnwrappedHead(unwrapped.execBase);
    if (tokens.length < 2 && unwrapped.args.length === 0) continue;
    if (SHELL_EXECUTABLES.has(unwrapped.execBase) && unwrapped.args.length > 0) {
      assertSafeShellInvocation(unwrapped.args, {
        ...options,
        execBase: unwrapped.execBase,
      });
    }
    if (INTERPRETER_EXECUTABLES.has(unwrapped.execBase) && unwrapped.args.length > 0) {
      assertSafeInlineInterpreter(unwrapped.args, {
        ...options,
        execBase: unwrapped.execBase,
      });
    }
  }
}

export function assertSafeShellInvocation(
  args: readonly string[],
  options?: {
    cwd?: string;
    homeDir?: string;
    userDataDir?: string;
    exemptRoots?: readonly string[];
    execBase?: string;
    depth?: number;
  },
): void {
  const depth = options?.depth ?? 0;
  if (depth > 5) {
    throw new SensitivePathError('Nested encoded shell command depth exceeded');
  }

  const homeDir = options?.homeDir ?? os.homedir();
  const cwd = options?.cwd ? path.resolve(expandHomeAndFileUrl(options.cwd, homeDir)) : homeDir;
  const rawOptions = { homeDir, userDataDir: options?.userDataDir, exemptRoots: options?.exemptRoots };
  const realOptions = {
    homeDir: realpathNearestSync(homeDir),
    ...(options?.userDataDir ? { userDataDir: realpathNearestSync(options.userDataDir) } : {}),
    ...(options?.exemptRoots ? { exemptRoots: options.exemptRoots.map((r) => realpathNearestSync(r)) } : {}),
  };

  const encodedPayloads = extractPowerShellEncodedPayloads(args, options?.execBase);
  if (encodedPayloads.length > 0) {
    for (const encoded of encodedPayloads) {
      const decoded = decodePowerShellEncodedCommand(encoded);
      const backtickCollapsed = decoded.replace(/`([A-Za-z0-9_./\\-])/g, '$1');
      assertInlineScriptBodySafe(decoded);
      if (backtickCollapsed !== decoded) {
        assertInlineScriptBodySafe(backtickCollapsed);
      }
      assertSafeShellInvocation([decoded], {
        cwd,
        homeDir,
        userDataDir: options?.userDataDir,
        exemptRoots: options?.exemptRoots,
        execBase: 'powershell',
        depth: depth + 1,
      });
      for (const candidate of backtickCollapsed !== decoded ? [decoded, backtickCollapsed] : [decoded]) {
        for (const tok of extractPathTokens('powershell', [candidate], cwd, homeDir, { isWindowsShell: true })) {
          if (isSensitiveCanonical(tok, rawOptions, realOptions)) {
            throw new SensitivePathError(`Access to sensitive path is blocked: ${tok}`);
          }
        }
      }
      checkEmbeddedPowerShellSegments(decoded, {
        cwd,
        homeDir,
        userDataDir: options?.userDataDir,
        exemptRoots: options?.exemptRoots,
        depth: depth + 1,
        isWindowsShell: true,
      });
    }
  }

  const isPowerShell = isPowerShellExecBase(options?.execBase);
  if (isPowerShell) {
    const plainArgs = stripPowerShellEncodedArgs(args);
    for (const arg of plainArgs) {
      if (hasUnquotedBacktick(arg)) {
        throw new SensitivePathError('PowerShell command uses unquoted backtick escape');
      }
    }
    if (plainArgs.length > 0) {
      const plainJoined = extractPowerShellPlainScriptText(plainArgs);
      const backtickCollapsed = plainJoined.replace(/`([A-Za-z0-9_./\\-])/g, '$1');
      assertInlineScriptBodySafe(plainJoined);
      if (backtickCollapsed !== plainJoined) {
        assertInlineScriptBodySafe(backtickCollapsed);
      }
      for (const candidate of backtickCollapsed !== plainJoined ? [plainJoined, backtickCollapsed] : [plainJoined]) {
        if (containsSensitiveLiteral(candidate)) {
          throw new SensitivePathError('PowerShell command references a protected path');
        }
        for (const tok of extractPathTokens('powershell', [candidate], cwd, homeDir, { isWindowsShell: true })) {
          if (isSensitiveCanonical(tok, rawOptions, realOptions)) {
            throw new SensitivePathError(`Access to sensitive path is blocked: ${tok}`);
          }
        }
      }
      if (encodedPayloads.length === 0) {
        checkEmbeddedPowerShellSegments(backtickCollapsed, {
          cwd,
          homeDir,
          userDataDir: options?.userDataDir,
          exemptRoots: options?.exemptRoots,
          depth: depth + 1,
          isWindowsShell: true,
        });
      }
    }
  }

  const joined = args.join(' ');
  const isCmdExe = options?.execBase?.toLowerCase().replace(/\.exe$/i, '') === 'cmd';
  const scriptForScan = extractShellScriptBodyForScan(args, isCmdExe, isPowerShell);
  const cmdNormalized = isCmdExe ? normalizeCmdExeCommand(scriptForScan) : scriptForScan;
  // Block dynamic shell constructs that evade static path inspection (quote-aware POSIX scanning).
  if (
    hasDynamicShellConstructs(scriptForScan, { isCmdExe }) ||
    (isCmdExe && cmdNormalized !== scriptForScan && hasDynamicShellConstructs(cmdNormalized, { isCmdExe: true })) ||
    containsSensitiveLiteral(joined) ||
    (isCmdExe &&
      (containsSensitiveLiteral(cmdNormalized) ||
        containsSensitiveLiteral(cmdNormalized.replace(/"/g, ''))))
  ) {
    throw new SensitivePathError('Shell command uses dynamic expansion or references a protected path');
  }

  if (isCmdExe) {
    for (const tok of extractPathTokens('cmd.exe', [scriptForScan, cmdNormalized], cwd, homeDir, {
      isWindowsShell: true,
    })) {
      if (isSensitiveCanonical(tok, rawOptions, realOptions)) {
        throw new SensitivePathError(`Access to sensitive path is blocked: ${tok}`);
      }
    }
  }

  if (!isPowerShell) {
    if (hasHereDocOrStringTargetingShellOrInterpreter(joined)) {
      throw new SensitivePathError('Shell command uses heredoc or here-string targeting a shell or interpreter');
    }
    for (const arg of args) {
      if (!arg.startsWith('-') && hasHereDocOrStringTargetingShellOrInterpreter(arg)) {
        throw new SensitivePathError('Shell command uses heredoc or here-string targeting a shell or interpreter');
      }
    }
  }

  for (const piece of splitShellAware(isCmdExe ? cmdNormalized : joined)) {
    if (isSensitiveGlobToken(piece, cwd, homeDir, rawOptions, realOptions)) {
      throw new SensitivePathError('Shell command uses wildcard matching a protected path');
    }
  }

  if (!isPowerShell) {
    checkEmbeddedPowerShellSegments(isCmdExe ? cmdNormalized : joined, {
      cwd,
      homeDir,
      userDataDir: options?.userDataDir,
      exemptRoots: options?.exemptRoots,
      depth: depth + 1,
      isWindowsShell: isCmdExe,
    });
  }
}

const COMMAND_PREFIX_KEYWORDS = new Set([
  'command',
  'builtin',
  'exec',
  'time',
  'noglob',
  'nocorrect',
  'coproc',
]);

const COMMAND_POSITION_KEYWORDS = new Set([
  'if',
  'then',
  'elif',
  'else',
  'while',
  'until',
  'do',
  '!',
  'time',
  'coproc',
  'noglob',
  'nocorrect',
  'command',
  'builtin',
  'exec',
]);

function extractShellScriptBodyForScan(
  args: readonly string[],
  isCmdExe: boolean,
  isPowerShell = false,
): string {
  if (isCmdExe) {
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      if (/^\/[cCkK]$/i.test(arg)) {
        return args.slice(i + 1).join(' ');
      }
      if (/^\/[cCkK]:/.test(arg)) {
        return [arg.slice(3), ...args.slice(i + 1)].join(' ');
      }
    }
    return args.join(' ');
  }
  if (isPowerShell) {
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      if (/^[-/](?:c|co|com|comm|comma|comman|command)$/i.test(arg)) {
        return args.slice(i + 1).join(' ');
      }
      const inlineCmd = /^[-/](?:c|co|com|comm|comma|comman|command)[:=](.*)$/i.exec(arg);
      if (inlineCmd) {
        return [inlineCmd[1]!, ...args.slice(i + 1)].join(' ');
      }
      if (
        /^[-/](?:ExecutionPolicy|ep|InputFormat|if|OutputFormat|of|WindowStyle|w|WorkingDirectory|wd|SettingsFile)$/i.test(
          arg,
        )
      ) {
        i += 1;
        continue;
      }
      if (arg.startsWith('-') || arg.startsWith('/')) {
        continue;
      }
      return args.slice(i).join(' ');
    }
    return args.join(' ');
  }
  const extraScanParts: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--' || arg === '-') {
      return [...extraScanParts, ...args.slice(i + 1)].join(' ');
    }
    if ((arg.startsWith('-') || arg.startsWith('+')) && arg.length > 1) {
      if (/^--(?:rcfile|init-file)=/i.test(arg)) {
        const val = arg.slice(arg.indexOf('=') + 1);
        if (val) extraScanParts.push(val);
        continue;
      }
      if ((arg === '--rcfile' || arg === '--init-file') && i + 1 < args.length) {
        extraScanParts.push(args[i + 1]!);
        i += 1;
        continue;
      }
      if (/^[-+][A-Za-z]+$/.test(arg)) {
        let hasC = false;
        let argSkip = 0;
        for (let j = 1; j < arg.length; j += 1) {
          const flag = arg[j]!;
          if (flag === 'o' || flag === 'O') {
            argSkip += 1;
          } else if (arg.startsWith('-') && flag === 'c') {
            hasC = true;
          }
        }
        i += argSkip;
        if (hasC) {
          return [...extraScanParts, ...args.slice(i + 1)].join(' ');
        }
        continue;
      }
      continue;
    }
    return [...extraScanParts, ...args.slice(i)].join(' ');
  }
  return extraScanParts.join(' ');
}

function hasUnquotedHeredocDynamicExpansion(line: string): boolean {
  for (let j = 0; j < line.length; j += 1) {
    const c = line[j]!;
    if (c === '\\' && j + 1 < line.length) {
      j += 1;
      continue;
    }
    if (c === '`') return true;
    if (c === '$') {
      if (line[j + 1] === '(') return true;
      const rest = line.slice(j);
      if (/^\$(?!HOME\b|\{HOME\})[A-Za-z_{@]/.test(rest)) {
        return true;
      }
    }
  }
  return false;
}

function consumeHeredocBodiesForDynamicScan(
  src: string,
  startPos: number,
  pendingHeredocs: Array<{ delim: string; stripTabs: boolean; quoted: boolean }>,
): number {
  let pos = startPos;
  while (pendingHeredocs.length > 0 && pos < src.length) {
    const hd = pendingHeredocs.shift()!;
    while (pos < src.length) {
      const nlIdx = src.indexOf('\n', pos);
      const lineEnd = nlIdx === -1 ? src.length : nlIdx;
      const rawLine = src.slice(pos, lineEnd);
      const lineNoCr = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      const cmpLine = hd.stripTabs ? lineNoCr.replace(/^\t+/, '') : lineNoCr;
      pos = nlIdx === -1 ? src.length : nlIdx + 1;
      if (cmpLine === hd.delim) {
        break;
      }
      if (!hd.quoted && hasUnquotedHeredocDynamicExpansion(lineNoCr)) {
        return -1;
      }
    }
  }
  pendingHeredocs.length = 0;
  return pos - 1;
}

function hasUnescapedBraceSequenceRange(raw: string): boolean {
  for (let k = 0; k < raw.length; k += 1) {
    if (raw[k] === '\\') {
      k += 1;
      continue;
    }
    if (
      k > 0 &&
      k + 2 < raw.length &&
      raw[k] === '.' &&
      raw[k + 1] === '.' &&
      /[A-Za-z0-9_-]/.test(raw[k - 1]!) &&
      /[A-Za-z0-9_-]/.test(raw[k + 2]!)
    ) {
      return true;
    }
  }
  return false;
}

function hasDynamicShellConstructs(text: string, options: { isCmdExe: boolean }): boolean {
  const src = options.isCmdExe ? text : stripPosixLineContinuations(text);
  let quote: "'" | '"' | null = null;
  let inComment = false;
  let inCommandPosition = true;
  let commandPrefix: string | null = null;
  let skipNextWordAsPrefixArg = false;
  let restoreCommandPosAfterQuote = false;
  const braceStack: Array<{ hasComma: boolean; hasSequence: boolean; hasSpace: boolean }> = [];
  const pendingHeredocs: Array<{ delim: string; stripTabs: boolean; quoted: boolean }> = [];

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]!;

    if (inComment) {
      if (ch === '\n' || ch === '\r') {
        inComment = false;
        inCommandPosition = true;
        commandPrefix = null;
        skipNextWordAsPrefixArg = false;
        if (!options.isCmdExe && ch === '\n' && pendingHeredocs.length > 0) {
          const nextIdx = consumeHeredocBodiesForDynamicScan(src, i + 1, pendingHeredocs);
          if (nextIdx === -1) return true;
          i = nextIdx;
        }
      }
      continue;
    }

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
        if (restoreCommandPosAfterQuote) {
          inCommandPosition = true;
          restoreCommandPosAfterQuote = false;
        }
      } else if (options.isCmdExe && ch === '%') {
        const rest = src.slice(i);
        if (/^%(?!(?:USERPROFILE|HOME)%)[A-Za-z_][A-Za-z0-9_]*(?:[:~][^%\r\n]*)?%/i.test(rest)) {
          return true;
        }
      }
      continue;
    }

    if (quote === '"') {
      if (ch === '\\' && !options.isCmdExe && i + 1 < src.length) {
        i += 1;
        continue;
      }
      if (ch === '"') {
        quote = null;
        if (restoreCommandPosAfterQuote) {
          inCommandPosition = true;
          restoreCommandPosAfterQuote = false;
        }
        continue;
      }
      if (ch === '`') {
        return true;
      }
      if (ch === '$') {
        if (src[i + 1] === '(') return true;
        const rest = src.slice(i);
        if (/^\$(?!HOME\b|\{HOME\})[A-Za-z_{@]/.test(rest)) {
          return true;
        }
      }
      if (ch === '%') {
        const rest = src.slice(i);
        if (/^%(?!(?:USERPROFILE|HOME)%)[A-Za-z_][A-Za-z0-9_]*(?:[:~][^%\r\n]*)?%/i.test(rest)) {
          return true;
        }
      }
      continue;
    }

    if (!options.isCmdExe && ch === '#' && (i === 0 || /[\s;|&({]/.test(src[i - 1]!))) {
      inComment = true;
      continue;
    }

    if (ch === "'" && !options.isCmdExe) {
      quote = "'";
      if (skipNextWordAsPrefixArg) {
        restoreCommandPosAfterQuote = true;
        skipNextWordAsPrefixArg = false;
      } else {
        commandPrefix = null;
      }
      inCommandPosition = false;
      continue;
    }
    if (ch === '"') {
      quote = '"';
      if (skipNextWordAsPrefixArg) {
        restoreCommandPosAfterQuote = true;
        skipNextWordAsPrefixArg = false;
      } else {
        commandPrefix = null;
      }
      inCommandPosition = false;
      continue;
    }

    if (ch === '`') {
      return true;
    }
    if (ch === '$' && (src[i + 1] === "'" || src[i + 1] === '"' || src[i + 1] === '(')) {
      return true;
    }
    if ((ch === '<' || ch === '>') && src[i + 1] === '(') {
      return true;
    }
    if (ch === '$') {
      const rest = src.slice(i);
      if (/^\$(?!HOME\b|\{HOME\})[A-Za-z_{@]/.test(rest)) {
        return true;
      }
    }
    if (ch === '%') {
      const rest = src.slice(i);
      if (/^%(?!(?:USERPROFILE|HOME)%)[A-Za-z_][A-Za-z0-9_]*(?:[:~][^%\r\n]*)?%/i.test(rest)) {
        return true;
      }
    }

    if (!options.isCmdExe && ch === '<') {
      const hd = parseHeredocRedir(src, i);
      if (hd) {
        pendingHeredocs.push({ delim: hd.delim, stripTabs: hd.stripTabs, quoted: hd.quoted });
        inCommandPosition = false;
        commandPrefix = null;
        skipNextWordAsPrefixArg = false;
        i = hd.endIdx - 1;
        continue;
      }
    }

    if (ch === '<' || ch === '>') {
      inCommandPosition = false;
      commandPrefix = null;
      skipNextWordAsPrefixArg = false;
      continue;
    }

    if (ch === '{') {
      braceStack.push({ hasComma: false, hasSequence: false, hasSpace: false });
      inCommandPosition = true;
      commandPrefix = null;
      skipNextWordAsPrefixArg = false;
      continue;
    }
    if (ch === ',') {
      if (braceStack.length > 0) {
        const top = braceStack[braceStack.length - 1]!;
        if (!top.hasSpace) {
          top.hasComma = true;
        }
      } else {
        inCommandPosition = false;
        commandPrefix = null;
        skipNextWordAsPrefixArg = false;
      }
      continue;
    }
    if (ch === '}') {
      if (braceStack.length > 0) {
        const top = braceStack.pop()!;
        if ((top.hasComma && !top.hasSpace) || top.hasSequence) return true;
      } else {
        inCommandPosition = false;
        commandPrefix = null;
        skipNextWordAsPrefixArg = false;
      }
      continue;
    }

    if (/\s/.test(ch)) {
      if (braceStack.length > 0) {
        braceStack[braceStack.length - 1]!.hasSpace = true;
      }
      if (ch === '\n' || ch === '\r') {
        inCommandPosition = true;
        commandPrefix = null;
        skipNextWordAsPrefixArg = false;
        if (!options.isCmdExe && ch === '\n' && pendingHeredocs.length > 0) {
          const nextIdx = consumeHeredocBodiesForDynamicScan(src, i + 1, pendingHeredocs);
          if (nextIdx === -1) return true;
          i = nextIdx;
        }
      }
      continue;
    }
    if (ch === ';' || ch === '&' || ch === '|' || ch === '(') {
      inCommandPosition = true;
      commandPrefix = null;
      skipNextWordAsPrefixArg = false;
      continue;
    }
    if (ch === ')') {
      inCommandPosition = false;
      commandPrefix = null;
      skipNextWordAsPrefixArg = false;
      continue;
    }

    if (inCommandPosition) {
      let end = i;
      while (end < src.length) {
        const c = src[end]!;
        if (/[\s;|&(){}<>,'"`$]/.test(c)) break;
        if (!options.isCmdExe && c === '\\' && end + 1 < src.length) {
          end += 2;
          continue;
        }
        end += 1;
      }
      if (end === i) {
        inCommandPosition = false;
        commandPrefix = null;
        skipNextWordAsPrefixArg = false;
        continue;
      }
      const rawWord = src.slice(i, end);
      const word = options.isCmdExe ? rawWord : rawWord.replace(/\\(.)/g, '$1');
      if (skipNextWordAsPrefixArg) {
        skipNextWordAsPrefixArg = false;
        inCommandPosition = true;
        i = end - 1;
        continue;
      }
      if (word === 'eval' || word === 'source' || word === '.') {
        return true;
      }
      if (!options.isCmdExe && braceStack.length > 0) {
        const top = braceStack[braceStack.length - 1]!;
        if (!top.hasSpace && hasUnescapedBraceSequenceRange(rawWord)) {
          top.hasSequence = true;
        }
      }
      if (commandPrefix !== null && !options.isCmdExe) {
        if (word === '--') {
          commandPrefix = null;
          inCommandPosition = true;
          i = end - 1;
          continue;
        }
        if (/^[-+]/.test(word)) {
          if (
            (commandPrefix === 'exec' && /^-[cl]*a$/.test(word)) ||
            (commandPrefix === 'time' &&
              (word === '-f' || word === '--format' || word === '-o' || word === '--output'))
          ) {
            skipNextWordAsPrefixArg = true;
          }
          inCommandPosition = true;
          i = end - 1;
          continue;
        }
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*=$/.test(word) && (src[end] === "'" || src[end] === '"')) {
        restoreCommandPosAfterQuote = true;
        inCommandPosition = true;
        commandPrefix = null;
      } else if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word) || COMMAND_POSITION_KEYWORDS.has(word)) {
        inCommandPosition = true;
        commandPrefix = COMMAND_PREFIX_KEYWORDS.has(word) ? word : null;
      } else {
        inCommandPosition = false;
        commandPrefix = null;
      }
      i = end - 1;
      continue;
    }

    if (!options.isCmdExe && ch === '\\' && i + 1 < src.length) {
      i += 1;
      continue;
    }

    if (
      !options.isCmdExe &&
      braceStack.length > 0 &&
      ch === '.' &&
      src[i + 1] === '.' &&
      i > 0 &&
      i + 2 < src.length &&
      /[A-Za-z0-9_-]/.test(src[i - 1]!) &&
      /[A-Za-z0-9_-]/.test(src[i + 2]!)
    ) {
      const top = braceStack[braceStack.length - 1]!;
      if (!top.hasSpace) {
        top.hasSequence = true;
      }
    }
  }

  if (quote !== null) {
    return true;
  }
  return false;
}

const FS_CALL_OPEN_RE =
  /\b(?:readFile|readfile|readFileSync|readTextFile|readTextFileSync|file_get_contents|fopen|createReadStream|open|readdir|readdirSync|Path|ReadAllText|ReadAllBytes|ReadLines)\s*\(|\b(?:File|IO)\.(?:read|binread|readlines|open)\s*\(/g;

function extractFsCallArgumentBodies(script: string): string[] {
  const bodies: string[] = [];
  FS_CALL_OPEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FS_CALL_OPEN_RE.exec(script)) !== null) {
    const openIdx = match.index + match[0].length - 1;
    let depth = 1;
    let quote: "'" | '"' | '`' | null = null;
    let endIdx = script.length;
    for (let i = openIdx + 1; i < script.length; i += 1) {
      const ch = script[i]!;
      if (quote) {
        if (ch === '\\' && i + 1 < script.length) {
          i += 1;
          continue;
        }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') {
        quote = ch;
        continue;
      }
      if (ch === '(') depth += 1;
      else if (ch === ')') {
        depth -= 1;
        if (depth === 0) {
          endIdx = i;
          break;
        }
      }
    }
    bodies.push(script.slice(openIdx + 1, endIdx));
  }
  return bodies;
}

function splitFirstTopLevelArg(argsBody: string): string {
  let depth = 0;
  let quote: "'" | '"' | '`' | null = null;
  for (let i = 0; i < argsBody.length; i += 1) {
    const ch = argsBody[i]!;
    if (quote) {
      if (ch === '\\' && i + 1 < argsBody.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      return argsBody.slice(0, i).trim();
    }
  }
  return argsBody.trim();
}

function isPlainStringLiteralExpr(expr: string): boolean {
  if (/^(['"])(?:\\[\s\S]|(?!\1)[^\\])*\1$/.test(expr)) return true;
  if (/^`(?:\\[\s\S]|[^`$\\])*`$/.test(expr)) return true;
  return false;
}

function hasNonLiteralOrPathJoin(script: string): boolean {
  if (/\b(?:(?:os\.)?path\.join|Path\.Combine)\s*\(|Path\]::Combine\s*\(/i.test(script)) {
    return true;
  }
  const joinRe = /\.join\s*\(/gi;
  let m: RegExpExecArray | null;
  while ((m = joinRe.exec(script)) !== null) {
    const openIdx = m.index + m[0].length - 1;
    let depth = 1;
    let quote: "'" | '"' | '`' | null = null;
    let endIdx = script.length;
    for (let i = openIdx + 1; i < script.length; i += 1) {
      const ch = script[i]!;
      if (quote) {
        if (ch === '\\' && i + 1 < script.length) {
          i += 1;
          continue;
        }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') {
        quote = ch;
        continue;
      }
      if (ch === '(') depth += 1;
      else if (ch === ')') {
        depth -= 1;
        if (depth === 0) {
          endIdx = i;
          break;
        }
      }
    }
    const arg = script.slice(openIdx + 1, endIdx).trim();
    // Path separators ('', '/', '\\', '\\\\') or non-literal args (e.g. '.join(sep)', "'/'.join(p)") are suspect
    const litMatch = /^(['"])((?:\\[\s\S]|(?!\1)[^\\])*)\1$/.exec(arg);
    if (!litMatch) return true;
    const sep = litMatch[2]!;
    if (sep === '' || sep === '/' || sep === '\\' || sep === '\\\\') {
      return true;
    }
  }
  if (/-join\s*(?:['"](?:\\{1,2}|\/)?['"]|(?![\s'"])\S+)/i.test(script)) {
    return true;
  }
  return false;
}

function assertInlineScriptBodySafe(script: string): void {
  const normalized = normalizeInlineScript(script);
  if (containsSensitiveLiteral(script) || containsSensitiveLiteral(normalized)) {
    throw new SensitivePathError('Inline script references a protected path');
  }
  const usesDynamicDecoder =
    /\b(?:fromCharCode|chr|atob|Buffer\.from|b64decode|base64_decode|FromBase64String|eval|exec)\s*\(/i.test(
      normalized,
    ) ||
    /\.\s*chr\b/i.test(normalized) ||
    /\b(?:Invoke-Expression|iex)\b/i.test(normalized) ||
    /\[(?:System\.)?Char(?:\[\])?\]/i.test(normalized) ||
    /\[(?:System\.)?Text\.Encoding\]::/i.test(normalized) ||
    /\[[^\]]*\]\s*\.join\s*\(\s*['"][\\/]?['"]\s*\)|['"][\\/]?['"]\s*\.join\s*\(\s*\[[^\]]*\]\s*\)|-join\s*['"][\\/]?['"]/i.test(
      normalized,
    );
  const usesObfuscatedCodeExec =
    /\b(?:Invoke-Expression|iex)\b/i.test(normalized) &&
    (/(?:\[(?:System\.)?Text\.Encoding\]::|FromBase64String|\[(?:System\.)?Char(?:\[\])?\]|\bchr\s*\(|\bfromCharCode\s*\()/i.test(
      normalized,
    ) ||
      /(?:\$HOME\b|\$\{HOME\}|\$env:|['"]\s*\+|\+\s*['"]|\s-f\b|\s-join\b|\.join\s*\()/i.test(
        normalized,
      ) ||
      /\b(?:gc|cat|type|Get-Content|Get-Item|Get-ChildItem|ReadAllText|ReadAllBytes|ReadLines)\b/i.test(
        normalized,
      ));
  const accessesFsOrHome =
    /\b(?:readFile|readfile|readFileSync|readTextFile|readTextFileSync|file_get_contents|fopen|createReadStream|open|readdir|readdirSync|homedir|expanduser|Path|Get-Content|Get-Item|Get-ChildItem|ReadAllText|ReadAllBytes|ReadLines)\b|\b(?:File|IO)\.(?:read|binread|readlines|open)\b|\b(?:HOME|USERPROFILE)\b/.test(
      normalized,
    );

  let usesDynamicPathConstruction = false;
  if (accessesFsOrHome) {
    const fsArgBodies = extractFsCallArgumentBodies(normalized);
    let hasNonLiteralFsArg = false;
    let hasFsCallDynamicExpr = false;
    for (const body of fsArgBodies) {
      if (!body) continue;
      const firstArg = splitFirstTopLevelArg(body);
      if (firstArg && !isPlainStringLiteralExpr(firstArg)) {
        hasNonLiteralFsArg = true;
      }
      if (
        /\.join\s*\(|\b(?:(?:os\.)?path\.join|Path\.Combine)\s*\(|Path\]::Combine\s*\(/i.test(body) ||
        /`[^`]*\$\{[^}]+\}[^`]*`/.test(body) ||
        /(?:^|[^+])\+[^+]|(?:['"]|\$[A-Za-z_][A-Za-z0-9_]*)\s*\.\s*(?:['"]|\$[A-Za-z_])/.test(body)
      ) {
        hasFsCallDynamicExpr = true;
      }
    }

    // Also check PowerShell cmdlet invocations (Get-Content / Get-Item / Get-ChildItem)
    const psCmdletRe = /\b(?:Get-Content|Get-Item|Get-ChildItem)\s+([^\r\n;|]+)/gi;
    let psMatch: RegExpExecArray | null;
    while ((psMatch = psCmdletRe.exec(normalized)) !== null) {
      const cmdArg = psMatch[1]!.trim();
      const isPlainUnquotedPath = /^[A-Za-z0-9_./\\:-]+$/.test(cmdArg);
      if (cmdArg && !isPlainStringLiteralExpr(cmdArg) && !isPlainUnquotedPath) {
        hasNonLiteralFsArg = true;
        if (/[+$]|-join\b|Path\.Combine|Path\]::Combine/i.test(cmdArg)) {
          hasFsCallDynamicExpr = true;
        }
      }
    }

    const hasSlashTemplate =
      /`[^`]*[\\/][^`]*\$\{[^}]+\}[^`]*`|`[^`]*\$\{[^}]+\}[^`]*[\\/][^`]*`/.test(normalized);
    const hasSlashConcat =
      /['"][^'"]*[\\/][^'"]*['"]\s*(?:\+|\.(?=\s*(?:\$|[A-Za-z_])))|(?:\+|\.(?=\s*['"]))\s*['"][^'"]*[\\/][^'"]*['"]/.test(
        normalized,
      );
    const hasStringVarConcatOrTemplate =
      /\$\{[^}]+\}/.test(normalized) ||
      /[A-Za-z0-9_$\])'"]\s*\+\s*(?:\$|[A-Za-z_['"])/.test(normalized) ||
      /(?:\$[A-Za-z_][A-Za-z0-9_]*|['"])\s*\.\s*(?:\$[A-Za-z_][A-Za-z0-9_]*|['"])/.test(
        normalized,
      ) ||
      /[A-Za-z0-9_$\])'"]\s+\.\s+(?:\$|[A-Za-z_['"])/.test(normalized);

    usesDynamicPathConstruction =
      hasFsCallDynamicExpr ||
      hasNonLiteralOrPathJoin(normalized) ||
      hasSlashTemplate ||
      hasSlashConcat ||
      (hasNonLiteralFsArg && hasStringVarConcatOrTemplate);
  }

  if (((usesDynamicDecoder || usesDynamicPathConstruction) && accessesFsOrHome) || usesObfuscatedCodeExec) {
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
  const execBase = (options?.execBase?.toLowerCase() ?? '').replace(/\.(?:exe|cmd|bat)$/i, '');
  const inlineChars = new Set(['e', 'c', 'E', 'p']);
  if (execBase === 'php') {
    inlineChars.add('r');
    inlineChars.add('B');
    inlineChars.add('R');
  }
  const preloadChars = new Set<string>();
  if (execBase !== 'php') preloadChars.add('r');
  if (execBase === 'perl' || execBase === '') {
    preloadChars.add('M');
    preloadChars.add('m');
  }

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

  const denoValueFlags = new Set([
    '--config',
    '--import-map',
    '--lock',
    '--log-level',
    '--cert',
    '--env-file',
    '--preload',
    '--eval-file',
    '--ext',
    '--location',
    '--seed',
    '--v8-flags',
    '--reload',
    '-c',
  ]);
  const longPreloadPrefixes = [
    '--require=',
    '--import=',
    '--loader=',
    '--experimental-loader=',
    '--preload=',
    '--eval-file=',
  ];
  const longPreloadFlags = new Set([
    '--require',
    '--import',
    '--loader',
    '--experimental-loader',
    '--preload',
    '--eval-file',
  ]);

  let afterDoubleDash = false;
  let sawPrintFlag = false;
  let denoSubcommand: string | null = null;
  let inDenoEval = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    let script = '';
    let preloadTarget = '';

    if (afterDoubleDash) {
      if (inDenoEval || sawPrintFlag) {
        assertInlineScriptBodySafe(arg);
      }
      continue;
    }

    if (arg === '--') {
      afterDoubleDash = true;
      continue;
    }

    if (arg.startsWith('--')) {
      if (arg.startsWith('--eval=') || arg.startsWith('--print=')) {
        script = arg.slice(arg.indexOf('=') + 1);
      } else if (arg === '--eval') {
        if (i + 1 >= args.length) {
          throw new SensitivePathError('Interpreter --eval flag is missing a payload');
        }
        script = args[i + 1]!;
        i += 1;
      } else if (arg === '--print') {
        if (i + 1 < args.length && !args[i + 1]!.startsWith('-')) {
          script = args[i + 1]!;
          i += 1;
        } else {
          sawPrintFlag = true;
        }
      } else if (longPreloadPrefixes.some((p) => arg.startsWith(p))) {
        preloadTarget = arg.slice(arg.indexOf('=') + 1);
      } else if (longPreloadFlags.has(arg)) {
        if (i + 1 < args.length) {
          preloadTarget = args[i + 1]!;
          i += 1;
        }
      } else if (/^--(?:eval|exec|command)(?:[-_]|=|$)/i.test(arg)) {
        const eqIdx = arg.indexOf('=');
        if (eqIdx > 0) {
          script = arg.slice(eqIdx + 1);
        } else if (i + 1 < args.length && !args[i + 1]!.startsWith('-')) {
          script = args[i + 1]!;
          i += 1;
        } else {
          throw new SensitivePathError(`Unsupported inline-capable interpreter flag: ${arg}`);
        }
      } else if (execBase === 'deno' && denoValueFlags.has(arg) && i + 1 < args.length) {
        i += 1;
      }
    } else if (/^-[A-Za-z]/.test(arg)) {
      for (let j = 1; j < arg.length; j += 1) {
        const ch = arg[j]!;
        if (!/[A-Za-z]/.test(ch)) break;
        const trailing = arg.slice(j + 1);
        if (inlineChars.has(ch)) {
          if (ch === 'p' && trailing && /^[eEcEr]+/.test(trailing)) {
            sawPrintFlag = true;
            continue;
          }
          if (trailing) {
            script = trailing;
            break;
          }
          if (ch === 'p' && i + 1 < args.length && args[i + 1]!.startsWith('-')) {
            sawPrintFlag = true;
            break;
          }
          if (i + 1 < args.length) {
            script = args[i + 1]!;
            i += 1;
            break;
          }
          if (ch !== 'p') {
            throw new SensitivePathError(`Interpreter -${ch} flag is missing a payload`);
          }
          break;
        }
        if (preloadChars.has(ch)) {
          if (trailing) {
            preloadTarget = trailing;
          } else if (i + 1 < args.length) {
            preloadTarget = args[i + 1]!;
            i += 1;
          }
          break;
        }
      }
    } else if (execBase === 'deno') {
      if (denoSubcommand === null) {
        denoSubcommand = arg.toLowerCase();
        if (denoSubcommand === 'eval') {
          inDenoEval = true;
        }
      } else if (inDenoEval) {
        script = arg;
      }
    } else if (sawPrintFlag) {
      script = arg;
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

export const WRAPPER_EXECUTABLES = new Set([
  'env',
  'timeout',
  'nice',
  'nohup',
  'time',
  'command',
  'stdbuf',
  'arch',
  'setsid',
  'script',
  'caffeinate',
]);

export function splitEnvSplitString(
  raw: string,
  options?: { unescapeBackslashes?: boolean },
): string[] {
  const src = stripPosixLineContinuations(raw);
  const tokens: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  const allowPosixUnescape = options?.unescapeBackslashes ?? process.platform !== 'win32';
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]!;
    if (quote) {
      if (quote === '"' && ch === '\\' && src[i + 1] === '"') {
        cur += '"';
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (
      allowPosixUnescape &&
      ch === '\\' &&
      i + 1 < src.length &&
      !/^[A-Za-z]:(?:$|\\)/.test(cur) &&
      !/^~(?:$|\\)/.test(cur)
    ) {
      cur += src[i + 1]!;
      i += 1;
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

function execBasename(cmdPath: string): string {
  if (/^[A-Za-z]:[\\/]|^\\\\/.test(cmdPath) || (process.platform !== 'win32' && cmdPath.includes('\\') && !cmdPath.includes('/'))) {
    return path.win32.basename(cmdPath).toLowerCase();
  }
  return path.basename(cmdPath).toLowerCase();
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
    const base = execBasename(currentCmd);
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
          if (
            arg === '-u' ||
            arg === '--unset' ||
            arg === '-C' ||
            arg === '--chdir' ||
            arg === '-P' ||
            arg === '-a' ||
            arg === '--argv0' ||
            /^-[A-Za-z]*[uCPa]$/.test(arg)
          ) {
            idx += 2;
            continue;
          }
          const combinedShortSMatch = /^-[A-Za-z]*S(.*)$/.exec(arg);
          if (combinedShortSMatch || arg === '--split-string' || arg.startsWith('--split-string=')) {
            const inlineVal = arg.startsWith('--split-string=')
              ? arg.slice('--split-string='.length)
              : combinedShortSMatch?.[1];
            const hasInline =
              arg.startsWith('--split-string=') ||
              Boolean(combinedShortSMatch && combinedShortSMatch[1]!.length > 0);
            const splitRaw = hasInline ? (inlineVal ?? '') : (currentArgs[idx + 1] ?? '');
            const step = hasInline ? 1 : 2;
            const splitTokens = splitEnvSplitString(splitRaw, { unescapeBackslashes: true });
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
        if (base === 'stdbuf') {
          if (
            arg === '-i' ||
            arg === '--input' ||
            arg === '-o' ||
            arg === '--output' ||
            arg === '-e' ||
            arg === '--error'
          ) {
            idx += 2;
            continue;
          }
          idx += 1;
          continue;
        }
        if (base === 'arch') {
          if (arg === '-e' && idx + 1 < currentArgs.length) {
            const kv = currentArgs[idx + 1]!;
            const eq = kv.indexOf('=');
            const envKey = (eq > 0 ? kv.slice(0, eq) : kv).toUpperCase();
            if (isBlockedEnvOverrideKey(envKey)) {
              throw new SensitivePathError(`Setting protected environment variable is blocked: ${envKey}`);
            }
            idx += 2;
            continue;
          }
          if (arg === '-arch' || arg === '-d') {
            idx += 2;
            continue;
          }
          idx += 1;
          continue;
        }
        if (base === 'caffeinate') {
          if (/^-[A-Za-z]*[tw]$/.test(arg)) {
            idx += 2;
            continue;
          }
          idx += 1;
          continue;
        }
        if (base === 'script') {
          const inlineCmdMatch = /^-[A-Za-z]*c(.*)$/.exec(arg);
          if (inlineCmdMatch || arg === '--command' || arg.startsWith('--command=')) {
            const hasInline =
              arg.startsWith('--command=') || Boolean(inlineCmdMatch && inlineCmdMatch[1]!.length > 0);
            const cmdStr = arg.startsWith('--command=')
              ? arg.slice('--command='.length)
              : hasInline
                ? inlineCmdMatch![1]!
                : (currentArgs[idx + 1] ?? '');
            return {
              command: 'sh',
              execBase: 'sh',
              args: ['-c', cmdStr],
            };
          }
          if (
            arg === '-t' ||
            arg === '-T' ||
            arg === '-I' ||
            arg === '-O' ||
            arg === '-B' ||
            arg === '--log-in' ||
            arg === '--log-out' ||
            arg === '--log-timing' ||
            arg === '--logging-format'
          ) {
            idx += 2;
            continue;
          }
          idx += 1;
          continue;
        }
        // nohup / command / setsid flags (e.g. -p, -v, -V, -c, -f, -w) take no separate argument
        idx += 1;
        continue;
      }

      if (base === 'env' && /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) {
        const key = arg.slice(0, arg.indexOf('=')).toUpperCase();
        if (isBlockedEnvOverrideKey(key)) {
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

      if (base === 'script') {
        // BSD/macOS `script [options] <file> [command ...]` treats first positional arg as output file.
        if (idx + 1 < currentArgs.length) {
          idx += 1;
        } else {
          return { command: currentCmd, execBase: base, args: currentArgs };
        }
      }

      break;
    }

    if (idx >= currentArgs.length) {
      return { command: currentCmd, execBase: base, args: currentArgs };
    }
    currentCmd = currentArgs[idx]!;
    currentArgs = currentArgs.slice(idx + 1);
  }

  const finalBase = execBasename(currentCmd);
  if (WRAPPER_EXECUTABLES.has(finalBase)) {
    throw new SensitivePathError('Wrapper command nesting depth exceeded');
  }

  return {
    command: currentCmd,
    execBase: finalBase,
    args: currentArgs,
  };
}

export function sanitizeChildEnv(reqEnv?: Record<string, string>): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!isDangerousEnvKey(k)) {
      merged[k] = v;
    }
  }
  if (reqEnv) {
    for (const [k, v] of Object.entries(reqEnv)) {
      if (!isBlockedEnvOverrideKey(k)) {
        merged[k] = v;
      }
    }
  }
  return merged;
}

export function assertSafeShellCommand(params: {
  command: string;
  cwd: string;
  shellKind?: 'sh' | 'powershell' | 'cmd';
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
  const shellKind = params.shellKind ?? 'sh';
  const isWindowsShell = shellKind === 'powershell' || shellKind === 'cmd';
  const invocation =
    shellKind === 'powershell'
      ? {
          cmd: 'powershell.exe',
          execBase: 'powershell.exe',
          args: ['-NoProfile', '-NonInteractive', '-Command', params.command] as const,
        }
      : shellKind === 'cmd'
        ? {
            cmd: 'cmd.exe',
            execBase: 'cmd.exe',
            args: ['/d', '/s', '/c', params.command] as const,
          }
        : {
            cmd: '/bin/sh',
            execBase: 'sh',
            args: ['-c', params.command] as const,
          };

  assertSafeShellInvocation(invocation.args, {
    execBase: invocation.execBase,
    cwd,
    homeDir,
    userDataDir: params.userDataDir,
    exemptRoots: params.exemptRoots,
  });

  const commandForScan = shellKind === 'cmd' ? normalizeCmdExeCommand(params.command) : params.command;
  const pathCheckArgs =
    shellKind === 'cmd' && commandForScan !== params.command
      ? [...invocation.args, commandForScan]
      : invocation.args;
  for (const tok of extractPathTokens(invocation.cmd, pathCheckArgs, cwd, homeDir, { isWindowsShell })) {
    if (isSensitiveCanonical(tok, rawOptions, realOptions)) {
      throw new SensitivePathError(`Access to sensitive path is blocked: ${tok}`);
    }
  }
  const splitOpts = isWindowsShell ? { unescapeBackslashes: false } : undefined;
  for (const trimmedSeg of collectShellSegments(commandForScan)) {
    let tokens = stripLeadingShellPrefixes(splitEnvSplitString(trimmedSeg.replace(/[*?[\]]/g, ''), splitOpts));
    if (tokens.length === 1 && /\s/.test(tokens[0]!)) {
      tokens = stripLeadingShellPrefixes(splitEnvSplitString(tokens[0]!, splitOpts));
    }
    if (tokens.length === 0) continue;
    const unwrapped = unwrapWrapperCommand(tokens[0]!, tokens.slice(1));
    assertSafeUnwrappedHead(unwrapped.execBase);
    if (SHELL_EXECUTABLES.has(unwrapped.execBase) && unwrapped.args.length > 0) {
      assertSafeShellInvocation(unwrapped.args, {
        execBase: unwrapped.execBase,
        cwd,
        homeDir,
        userDataDir: params.userDataDir,
        exemptRoots: params.exemptRoots,
        depth: 1,
      });
    }
    if (INTERPRETER_EXECUTABLES.has(unwrapped.execBase) && unwrapped.args.length > 0) {
      assertSafeInlineInterpreter(unwrapped.args, {
        execBase: unwrapped.execBase,
        cwd,
        homeDir,
        userDataDir: params.userDataDir,
        exemptRoots: params.exemptRoots,
      });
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
  assertSafeUnwrappedHead(unwrapped.execBase);
  if (SHELL_EXECUTABLES.has(unwrapped.execBase) && unwrapped.args.length > 0) {
    assertSafeShellInvocation(unwrapped.args, {
      execBase: unwrapped.execBase,
      cwd,
      homeDir,
      userDataDir: options?.userDataDir,
    });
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
