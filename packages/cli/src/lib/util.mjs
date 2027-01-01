import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

export class CliError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.name = 'CliError';
    this.exitCode = exitCode;
  }
}

export function fail(message, exitCode = 1) {
  throw new CliError(message, exitCode);
}

export function out(...lines) {
  for (const line of lines) {
    process.stdout.write(`${line}\n`);
  }
}

export function err(...lines) {
  for (const line of lines) {
    process.stderr.write(`${line}\n`);
  }
}

export function expandHome(p) {
  if (!p) return p;
  const s = String(p);
  if (s === '~') return os.homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) {
    return path.join(os.homedir(), s.slice(2));
  }
  return s;
}

export function defaultHome(env = process.env) {
  const raw = env.ROKBOT_HOME?.trim();
  return raw ? path.resolve(expandHome(raw)) : path.join(os.homedir(), 'rokbot');
}

export function ensurePrivateDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dirPath, 0o700);
  } catch {
    // ignore on platforms without POSIX chmod
  }
  return dirPath;
}

export function writePrivateFile(filePath, content) {
  ensurePrivateDir(path.dirname(filePath));
  const tmp = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, content, { mode: 0o600, flag: 'wx' });
    try {
      fs.chmodSync(tmp, 0o600);
    } catch {
      // ignore
    }
    fs.renameSync(tmp, filePath);
    return filePath;
  } catch (err) {
    if (err?.code !== 'EEXIST') {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // best-effort cleanup
      }
    }
    throw err;
  }
}

function isUnixPathToken(match, offset, full) {
  if (match.includes('+')) return false;
  let start = offset;
  while (start > 0 && /[A-Za-z0-9._/-]/.test(full[start - 1])) {
    start -= 1;
  }
  const expanded = full.slice(start, offset + match.length);
  if (!expanded.startsWith('/')) return false;
  const segments = expanded.split('/').filter(Boolean);
  return segments.length >= 2 && segments.every((seg) => seg.length < 48);
}

export function redactSecrets(raw) {
  return String(raw ?? '')
    .replace(/(nodekey|discokey|privkey|nlpub|tc)[:A-Za-z0-9_-]{20,}/gi, '$1:<redacted>')
    .replace(/(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{16,}|Bearer\s+[A-Za-z0-9._-]{16,})/gi, '<redacted>')
    .replace(/[A-Za-z0-9+/_-]{48,}/g, (match, offset, full) => (
      isUnixPathToken(match, offset, full) ? match : '<redacted>'
    ));
}

export function maskSecretValue(val) {
  const s = String(val ?? '');
  if (!s) return '(unset)';
  if (s.length <= 8) return '••••';
  return `${s.slice(0, 4)}…${s.slice(-4)}`;
}

export function commandExists(cmd) {
  const res = spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd], {
    stdio: 'ignore',
  });
  return res.status === 0;
}

export function capture(cmd, args = [], opts = {}) {
  const isWinBatch = process.platform === 'win32' && /\.(cmd|bat)$/i.test(String(cmd));
  const execCmd = isWinBatch ? (process.env.ComSpec || 'cmd.exe') : cmd;
  const execArgs = isWinBatch ? ['/d', '/s', '/c', String(cmd), ...args] : args;
  const res = spawnSync(execCmd, execArgs, {
    encoding: 'utf8',
    timeout: opts.timeout ?? 60_000,
    input: opts.input,
    cwd: opts.cwd,
    env: opts.env ?? process.env,
    maxBuffer: opts.maxBuffer ?? 16 * 1024 * 1024,
  });
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    error: res.error,
  };
}

export function parsePort(raw, flagName = '--port') {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const n = Number.parseInt(String(raw), 10);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    fail(`${flagName} 必须是 1–65535 之间的整数`, 2);
  }
  return n;
}

export function parseFlags(argv = [], spec = {}) {
  const values = {};
  const positionals = [];
  const rest = [];
  let afterTerminator = false;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (afterTerminator) {
      rest.push(token);
      continue;
    }
    if (token === '--') {
      afterTerminator = true;
      continue;
    }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      const name = eq >= 0 ? token.slice(2, eq) : token.slice(2);
      const inlineVal = eq >= 0 ? token.slice(eq + 1) : undefined;
      const def = spec[name];
      if (def?.type === 'boolean') {
        values[name] = inlineVal === undefined ? true : !['0', 'false', 'no', 'off'].includes(inlineVal.toLowerCase());
      } else if (def?.type === 'string') {
        if (inlineVal !== undefined) {
          values[name] = inlineVal;
        } else if (i + 1 < argv.length) {
          values[name] = argv[++i];
        } else {
          fail(`选项 --${name} 缺少参数值`, 2);
        }
      } else if (name === 'home' || name === 'url' || name === 'json' || name === 'yes' || name === 'help') {
        if (name === 'json' || name === 'yes' || name === 'help') {
          values[name] = true;
        } else if (inlineVal !== undefined) {
          values[name] = inlineVal;
        } else if (i + 1 < argv.length) {
          values[name] = argv[++i];
        } else {
          fail(`选项 --${name} 缺少参数值`, 2);
        }
      } else {
        if (inlineVal !== undefined) values[name] = inlineVal;
        else values[name] = true;
      }
      continue;
    }
    if (token === '-y') {
      values.yes = true;
      continue;
    }
    if (token === '-h') {
      values.help = true;
      continue;
    }
    if (token === '-f' && spec.follow?.type === 'boolean') {
      values.follow = true;
      continue;
    }
    positionals.push(token);
  }
  return { values, positionals, rest };
}

export function isInteractive() {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

export function openBrowser(url, { platform = process.platform, spawnImpl = spawn } = {}) {
  const raw = String(url ?? '').trim();
  if (!raw || /[\u0000-\u001f\u007f]/.test(raw)) return false;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }
  const safeUrl = parsed.href;
  try {
    let cmd;
    let args;
    const spawnOpts = { stdio: 'ignore', detached: true };
    if (platform === 'darwin') {
      cmd = 'open';
      args = [safeUrl];
    } else if (platform === 'win32') {
      cmd = 'powershell';
      args = [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Start-Process -FilePath '${safeUrl.replace(/'/g, "''")}'`,
      ];
      spawnOpts.windowsHide = true;
    } else {
      cmd = 'xdg-open';
      args = [safeUrl];
    }
    const child = spawnImpl(cmd, args, spawnOpts);
    child?.on?.('error', () => {});
    child?.unref?.();
    return true;
  } catch {
    return false;
  }
}

export function checkPortOpen(host, port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

export async function ask(prompt, fallback = '') {
  if (!isInteractive()) return fallback;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const suffix = fallback ? ` [${fallback}]` : '';
  return new Promise((resolve) => {
    rl.question(`${prompt}${suffix}: `, (ans) => {
      rl.close();
      const trimmed = ans.trim();
      resolve(trimmed || fallback);
    });
  });
}

export async function askHidden(prompt) {
  if (!isInteractive()) return '';
  return new Promise((resolve) => {
    const stdin = process.stdin;
    process.stdout.write(`${prompt}: `);
    let buf = '';
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    const onData = (chunk) => {
      const s = chunk.toString('utf8');
      for (const ch of s) {
        if (ch === '\r' || ch === '\n') {
          cleanup();
          process.stdout.write('\n');
          resolve(buf);
          return;
        }
        if (ch === '\u0003') {
          cleanup();
          process.stdout.write('\n');
          process.exit(130);
        }
        if (ch === '\u007f' || ch === '\b') {
          buf = buf.slice(0, -1);
          continue;
        }
        buf += ch;
      }
    };
    const cleanup = () => {
      stdin.off('data', onData);
      stdin.setRawMode(Boolean(wasRaw));
      stdin.pause();
    };
    stdin.on('data', onData);
  });
}

export async function confirm(prompt, defaultYes = true) {
  if (!isInteractive()) return defaultYes;
  const hint = defaultYes ? 'Y/n' : 'y/N';
  const ans = (await ask(`${prompt} (${hint})`, '')).toLowerCase();
  if (!ans) return defaultYes;
  return ans === 'y' || ans === 'yes' || ans === '1';
}

export async function choose(prompt, options, defaultValue) {
  if (!isInteractive()) return defaultValue ?? options[0]?.value;
  out(prompt);
  options.forEach((opt, idx) => {
    const mark = opt.value === defaultValue ? '*' : ' ';
    out(`  ${mark} ${idx + 1}. ${opt.label}`);
  });
  const defIdx = Math.max(0, options.findIndex((o) => o.value === defaultValue)) + 1;
  const raw = await ask('选择编号', String(defIdx));
  const idx = Number.parseInt(raw, 10) - 1;
  if (Number.isInteger(idx) && options[idx]) return options[idx].value;
  return defaultValue ?? options[0]?.value;
}

export function fmtBytes(bytes) {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export function parseSimpleEnv(text) {
  const values = {};
  for (const raw of String(text || '').replace(/\r/g, '').split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(raw);
    if (!m) continue;
    let val = m[2].trim();
    if (val.length >= 2 && (val[0] === '"' || val[0] === "'") && val.at(-1) === val[0]) {
      val = val.slice(1, -1);
    } else {
      val = val.replace(/\s+#.*$/, '');
    }
    values[m[1]] = val;
  }
  return values;
}

export function readStdinTrimmed() {
  try {
    return fs.readFileSync(0, 'utf8').replace(/[\r\n]+$/, '').trim();
  } catch {
    return '';
  }
}

export function safeJsonParse(raw, fallback = null) {
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}
