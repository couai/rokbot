import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type McpClientToolId =
  | 'antigravity'
  | 'claude-code'
  | 'codex'
  | 'cursor'
  | 'windsurf'
  | 'gemini-cli'
  | 'vscode'
  | 'opencode';

export interface McpClientToolDefinition {
  id: McpClientToolId;
  name: string;
  description: { zh: string; en: string };
  format: 'antigravity-plugin' | 'json' | 'toml';
  configRelative: string;
}

export interface DetectedMcpClient {
  id: McpClientToolId;
  name: string;
  description: { zh: string; en: string };
  detected: boolean;
  installed: boolean;
  configPath: string;
  mode: 'http' | 'stdio' | null;
  endpointUrl: string | null;
  cliCommand?: string;
}

export interface InstallMcpClientOptions {
  toolId: McpClientToolId;
  mcpUrl: string;
  token: string;
  mode?: 'http' | 'stdio';
  cliCommand?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

const ROKBOT_TOML_BEGIN = '# BEGIN ROKBOT MCP';
const ROKBOT_TOML_END = '# END ROKBOT MCP';

export const MCP_TOOL_DEFINITIONS: readonly McpClientToolDefinition[] = [
  {
    id: 'antigravity',
    name: 'Antigravity',
    description: {
      zh: '作为独立插件安装到 ~/.gemini/config/plugins/rokbot-bridge/（含交接协作规则）',
      en: 'Installs isolated plugin at ~/.gemini/config/plugins/rokbot-bridge/ with handoff rules',
    },
    format: 'antigravity-plugin',
    configRelative: '.gemini/config/plugins/rokbot-bridge/mcp_config.json',
  },
  {
    id: 'claude-code',
    name: 'Claude Code',
    description: { zh: '写入 ~/.claude.json 的 mcpServers.rokbot', en: 'Merges mcpServers.rokbot into ~/.claude.json' },
    format: 'json',
    configRelative: '.claude.json',
  },
  {
    id: 'codex',
    name: 'Codex CLI',
    description: { zh: '写入 ~/.codex/config.toml 的 [mcp_servers.rokbot]', en: 'Upserts [mcp_servers.rokbot] in ~/.codex/config.toml' },
    format: 'toml',
    configRelative: '.codex/config.toml',
  },
  {
    id: 'cursor',
    name: 'Cursor',
    description: { zh: '写入 ~/.cursor/mcp.json', en: 'Merges mcpServers.rokbot into ~/.cursor/mcp.json' },
    format: 'json',
    configRelative: '.cursor/mcp.json',
  },
  {
    id: 'windsurf',
    name: 'Windsurf',
    description: { zh: '写入 ~/.codeium/windsurf/mcp_config.json', en: 'Merges mcpServers.rokbot into Windsurf config' },
    format: 'json',
    configRelative: '.codeium/windsurf/mcp_config.json',
  },
  {
    id: 'gemini-cli',
    name: 'Gemini CLI',
    description: { zh: '写入 ~/.gemini/settings.json', en: 'Merges mcpServers.rokbot into ~/.gemini/settings.json' },
    format: 'json',
    configRelative: '.gemini/settings.json',
  },
  {
    id: 'vscode',
    name: 'VS Code',
    description: { zh: '写入用户目录 mcp.json (servers.rokbot)', en: 'Merges servers.rokbot into VS Code user mcp.json' },
    format: 'json',
    configRelative: 'Code/User/mcp.json',
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    description: { zh: '写入 ~/.config/opencode/opencode.json', en: 'Merges mcp.rokbot into opencode.json' },
    format: 'json',
    configRelative: '.config/opencode/opencode.json',
  },
] as const;

const ANTIGRAVITY_BRIDGE_RULES_MD = `# RokBot MCP Bridge

When a user prompt includes \`[RokBot Handoff: <handoffId> ...]\` or references a RokBot conversation:

1. Immediately call \`rokbot_handoff_get(handoffId: "<handoffId>")\` (or \`"latest"\`) to fetch the full conversation history, clicked message, and attachment list.
2. If attachments (screenshots, specs, PDFs) are listed, call \`rokbot_attachment_read\` as needed before designing or implementing changes.
3. If you need earlier chat context or user preferences, call \`rokbot_chat_read\`, \`rokbot_chat_search\`, or \`rokbot_memory_search\`.
4. When you need user confirmation or a decision on RokBot mobile/desktop, call \`rokbot_ask_user\` with clear options.
5. Once the task is finished, call \`rokbot_handoff_complete(handoffId: "<handoffId>", summary: "...", details: "...", artifacts: [...])\` so the result is written back to the original RokBot chat and the user is notified.
`;

function resolveVscodeMcpPath(homeDir: string, env: NodeJS.ProcessEnv): string {
  if (process.platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support', 'Code', 'User', 'mcp.json');
  }
  if (process.platform === 'win32') {
    const appData = env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');
    return path.join(appData, 'Code', 'User', 'mcp.json');
  }
  const xdg = env.XDG_CONFIG_HOME || path.join(homeDir, '.config');
  return path.join(xdg, 'Code', 'User', 'mcp.json');
}

export function resolveClientConfigPath(
  toolId: McpClientToolId,
  homeDir = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  switch (toolId) {
    case 'antigravity':
      return path.join(homeDir, '.gemini', 'config', 'plugins', 'rokbot-bridge', 'mcp_config.json');
    case 'claude-code':
      return path.join(homeDir, '.claude.json');
    case 'codex': {
      const codexHome = env.CODEX_HOME?.trim() || path.join(homeDir, '.codex');
      return path.join(codexHome, 'config.toml');
    }
    case 'cursor':
      return path.join(homeDir, '.cursor', 'mcp.json');
    case 'windsurf':
      return path.join(homeDir, '.codeium', 'windsurf', 'mcp_config.json');
    case 'gemini-cli':
      return path.join(homeDir, '.gemini', 'settings.json');
    case 'vscode':
      return resolveVscodeMcpPath(homeDir, env);
    case 'opencode': {
      const xdg = env.XDG_CONFIG_HOME || path.join(homeDir, '.config');
      return path.join(xdg, 'opencode', 'opencode.json');
    }
  }
}

function isClientDirDetected(toolId: McpClientToolId, homeDir: string, env: NodeJS.ProcessEnv): boolean {
  const cfgPath = resolveClientConfigPath(toolId, homeDir, env);
  if (fs.existsSync(cfgPath)) return true;
  switch (toolId) {
    case 'antigravity':
      return fs.existsSync(path.join(homeDir, '.gemini', 'config')) || fs.existsSync(path.join(homeDir, '.gemini', 'antigravity'));
    case 'claude-code':
      return fs.existsSync(path.join(homeDir, '.claude')) || fs.existsSync(path.join(homeDir, '.claude.json'));
    case 'codex':
      return fs.existsSync(env.CODEX_HOME?.trim() || path.join(homeDir, '.codex'));
    case 'cursor':
      return fs.existsSync(path.join(homeDir, '.cursor'));
    case 'windsurf':
      return fs.existsSync(path.join(homeDir, '.codeium', 'windsurf'));
    case 'gemini-cli':
      return fs.existsSync(path.join(homeDir, '.gemini'));
    case 'vscode':
    case 'opencode':
      return fs.existsSync(path.dirname(cfgPath));
  }
}

function redactRokbotSecretsInBackup(raw: string): string {
  return raw
    .replace(/("(?:Authorization|authorization)"\s*:\s*")Bearer\s+[^"\\\r\n]+(")/g, '$1Bearer [REDACTED]$2')
    .replace(/("(?:Authorization|authorization)"\s*=\s*")Bearer\s+[^"\\\r\n]+(")/g, '$1Bearer [REDACTED]$2')
    .replace(/("ROKBOT_MCP_TOKEN"\s*:\s*")[^"\\\r\n]+(")/g, '$1[REDACTED]$2')
    .replace(/(\bROKBOT_MCP_TOKEN\s*=\s*")[^"\\\r\n]+(")/g, '$1[REDACTED]$2');
}

function atomicWriteFile(
  filePath: string,
  content: string,
  mode = 0o600,
  opts?: { skipBackup?: boolean; redactRokbotSecrets?: boolean },
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (!opts?.skipBackup && fs.existsSync(filePath)) {
    const bakPath = `${filePath}.bak`;
    try {
      try {
        const st = fs.lstatSync(bakPath);
        if (st.isSymbolicLink()) {
          fs.unlinkSync(bakPath);
        } else {
          fs.chmodSync(bakPath, mode);
        }
      } catch {}
      if (opts?.redactRokbotSecrets) {
        const prev = fs.readFileSync(filePath, 'utf8');
        const redacted = redactRokbotSecretsInBackup(prev);
        const bakTmp = `${bakPath}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`;
        try {
          fs.writeFileSync(bakTmp, redacted, { encoding: 'utf8', mode, flag: 'wx' });
          try { fs.chmodSync(bakTmp, mode); } catch {}
          fs.renameSync(bakTmp, bakPath);
          try { fs.chmodSync(bakPath, mode); } catch {}
        } catch (err) {
          try { fs.unlinkSync(bakTmp); } catch {}
          throw err;
        }
      } else {
        fs.copyFileSync(filePath, bakPath);
        fs.chmodSync(bakPath, mode);
      }
    } catch {
      // best effort backup
    }
  }
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', mode, flag: 'wx' });
    try { fs.chmodSync(tmp, mode); } catch {}
    fs.renameSync(tmp, filePath);
    try { fs.chmodSync(filePath, mode); } catch {}
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

export function stripJsonc(raw: string): string {
  const out: string[] = [];
  let inStr = false;
  let escape = false;
  let pendingCommaIdx = -1;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    const next = raw[i + 1];
    if (inStr) {
      out.push(ch);
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      pendingCommaIdx = -1;
      out.push(ch);
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < raw.length && raw[i] !== '\n') i++;
      if (i < raw.length) out.push('\n');
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i++;
      i++;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      out.push(ch);
      continue;
    }
    if ((ch === '}' || ch === ']') && pendingCommaIdx >= 0) {
      out[pendingCommaIdx] = '';
      pendingCommaIdx = -1;
      out.push(ch);
      continue;
    }
    if (ch === ',') {
      pendingCommaIdx = out.length;
      out.push(ch);
      continue;
    }
    pendingCommaIdx = -1;
    out.push(ch);
  }
  return out.join('');
}

function readJsonObject(filePath: string, opts?: { strict?: boolean }): Record<string, unknown> {
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(stripJsonc(raw)) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    if (opts?.strict) {
      throw new Error(`Expected JSON object in ${filePath}`);
    }
    return {};
  } catch (err) {
    if (opts?.strict) {
      throw new Error(
        `Refusing to overwrite malformed config ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return {};
  }
}

function jsonRootKeyForTool(toolId: McpClientToolId): string {
  if (toolId === 'vscode') return 'servers';
  if (toolId === 'opencode') return 'mcp';
  return 'mcpServers';
}

function buildEntryForTool(
  toolId: McpClientToolId,
  mcpUrl: string,
  token: string,
  mode: 'http' | 'stdio' = 'http',
  cliCommand = 'rokbot',
): Record<string, unknown> {
  if (mode === 'stdio') {
    const args = ['mcp', 'serve', '--url', mcpUrl];
    const env = { ROKBOT_MCP_TOKEN: token };
    if (toolId === 'opencode') return { type: 'local', command: [cliCommand, ...args], environment: env };
    if (toolId === 'vscode') return { type: 'stdio', command: cliCommand, args, env };
    return { command: cliCommand, args, env };
  }
  const headers = { Authorization: `Bearer ${token}` };
  switch (toolId) {
    case 'antigravity':
    case 'cursor':
      return { url: mcpUrl, headers };
    case 'claude-code':
    case 'vscode':
      return { type: 'http', url: mcpUrl, headers };
    case 'windsurf':
      return { serverUrl: mcpUrl, headers };
    case 'gemini-cli':
      return { httpUrl: mcpUrl, headers };
    case 'opencode':
      return { type: 'remote', url: mcpUrl, headers };
    case 'codex':
      return { url: mcpUrl, http_headers: headers };
  }
}

export function tomlEscape(value: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new Error('Invalid newline or NUL character in TOML configuration value');
  }
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/[\u0000-\u001f\u007f]/g, (ch) => {
      switch (ch) {
        case '\b':
          return '\\b';
        case '\t':
          return '\\t';
        case '\f':
          return '\\f';
        default:
          return `\\u${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`;
      }
    });
}

function buildCodexTomlBlock(mcpUrl: string, token: string, mode: 'http' | 'stdio', cliCommand = 'rokbot'): string {
  if (mode === 'stdio') {
    return [
      ROKBOT_TOML_BEGIN,
      '[mcp_servers.rokbot]',
      `command = "${tomlEscape(cliCommand)}"`,
      `args = ["mcp", "serve", "--url", "${tomlEscape(mcpUrl)}"]`,
      '',
      '[mcp_servers.rokbot.env]',
      `ROKBOT_MCP_TOKEN = "${tomlEscape(token)}"`,
      ROKBOT_TOML_END,
    ].join('\n');
  }
  return [
    ROKBOT_TOML_BEGIN,
    '[mcp_servers.rokbot]',
    `url = "${tomlEscape(mcpUrl)}"`,
    '',
    '[mcp_servers.rokbot.http_headers]',
    `"Authorization" = "Bearer ${tomlEscape(token)}"`,
    ROKBOT_TOML_END,
  ].join('\n');
}

type TomlMultilineState = '"""' | "'''" | null;

function parseTomlTableHeader(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('[')) return null;
  const isArray = trimmed.startsWith('[[');
  const openLen = isArray ? 2 : 1;
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  let closeIdx = -1;
  for (let i = openLen; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (isArray) {
      if (ch === ']' && trimmed[i + 1] === ']') {
        closeIdx = i;
        break;
      }
    } else if (ch === ']') {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx < 0) return null;
  const after = trimmed.slice(closeIdx + openLen).trim();
  if (after && !after.startsWith('#')) return null;
  const inner = trimmed.slice(openLen, closeIdx).trim();
  return inner || null;
}

function parseTomlKeySegments(headerInner: string): string[] | null {
  const segments: string[] = [];
  let i = 0;
  const s = headerInner.trim();
  while (i < s.length) {
    while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i++;
    if (i >= s.length) break;
    let seg = '';
    if (s[i] === '"') {
      i++;
      let esc = false;
      while (i < s.length) {
        const ch = s[i++]!;
        if (esc) {
          seg += ch;
          esc = false;
        } else if (ch === '\\') {
          esc = true;
        } else if (ch === '"') {
          break;
        } else {
          seg += ch;
        }
      }
    } else if (s[i] === "'") {
      i++;
      while (i < s.length && s[i] !== "'") seg += s[i++]!;
      if (s[i] === "'") i++;
    } else {
      while (i < s.length && s[i] !== '.' && s[i] !== ' ' && s[i] !== '\t') seg += s[i++]!;
    }
    segments.push(seg);
    while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i++;
    if (i < s.length) {
      if (s[i] !== '.') return null;
      i++;
    }
  }
  return segments;
}

function isRokbotCodexTable(headerInner: string): boolean {
  const segs = parseTomlKeySegments(headerInner);
  return Boolean(segs && segs.length >= 2 && segs[0] === 'mcp_servers' && segs[1] === 'rokbot');
}

function scanTomlLine(
  line: string,
  multilineState: TomlMultilineState,
): { startsInMultiline: boolean; nextMultilineState: TomlMultilineState; code: string } {
  const startsInMultiline = multilineState !== null;
  let state: TomlMultilineState = multilineState;
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  let commentIdx = -1;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (state === '"""') {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (line.startsWith('"""', i)) {
        let q = 3;
        while (q < 5 && line[i + q] === '"') q++;
        i += q - 1;
        state = null;
      }
      continue;
    }
    if (state === "'''") {
      if (line.startsWith("'''", i)) {
        let q = 3;
        while (q < 5 && line[i + q] === "'") q++;
        i += q - 1;
        state = null;
      }
      continue;
    }
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '#') {
      commentIdx = i;
      break;
    }
    if (line.startsWith('"""', i)) {
      state = '"""';
      i += 2;
      continue;
    }
    if (line.startsWith("'''", i)) {
      state = "'''";
      i += 2;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    }
  }

  const code = commentIdx >= 0 ? line.slice(0, commentIdx) : line;
  return { startsInMultiline, nextMultilineState: state, code };
}

function unescapeTomlDoubleString(raw: string): string {
  return raw.replace(/\\(.)/g, (_m, ch: string) => {
    switch (ch) {
      case 'n':
        return '\n';
      case 'r':
        return '\r';
      case 't':
        return '\t';
      case '\\':
        return '\\';
      case '"':
        return '"';
      default:
        return ch;
    }
  });
}

export function stripCodexManagedBlock(raw: string): string {
  const re = new RegExp(`\\r?\\n?${ROKBOT_TOML_BEGIN}[\\s\\S]*?${ROKBOT_TOML_END}\\r?\\n?`, 'g');
  let changed = false;
  const afterMarkers = raw.replace(re, () => {
    changed = true;
    return '\n';
  });

  const lines = afterMarkers.split(/\r?\n/);
  const kept: string[] = [];
  let skippingRokbotSection = false;
  let multilineState: TomlMultilineState = null;
  for (const line of lines) {
    const { startsInMultiline, nextMultilineState } = scanTomlLine(line, multilineState);
    multilineState = nextMultilineState;

    const tableHeader = startsInMultiline ? null : parseTomlTableHeader(line);
    if (tableHeader !== null) {
      if (isRokbotCodexTable(tableHeader)) {
        skippingRokbotSection = true;
        changed = true;
        continue;
      }
      skippingRokbotSection = false;
    }
    if (skippingRokbotSection) {
      changed = true;
      continue;
    }
    kept.push(line);
  }

  if (!changed) {
    return raw.trimEnd();
  }
  return kept.join('\n').replace(/^\n+/, '').replace(/\n{3,}/g, '\n\n').trimEnd();
}

export function detectCodexTomlConfig(raw: string): {
  installed: boolean;
  mode: 'http' | 'stdio' | null;
  endpointUrl: string | null;
} {
  const lines = raw.split(/\r?\n/);
  let multilineState: TomlMultilineState = null;
  let installed = false;
  let inRokbotRoot = false;
  const rokbotRootCodeLines: string[] = [];

  for (const line of lines) {
    const { startsInMultiline, nextMultilineState, code } = scanTomlLine(line, multilineState);
    multilineState = nextMultilineState;

    if (!startsInMultiline) {
      const tableHeader = parseTomlTableHeader(line);
      if (tableHeader !== null) {
        const segs = parseTomlKeySegments(tableHeader);
        if (isRokbotCodexTable(tableHeader)) {
          installed = true;
          inRokbotRoot = Boolean(segs && segs.length === 2);
        } else {
          inRokbotRoot = false;
        }
        continue;
      }
      if (inRokbotRoot) {
        rokbotRootCodeLines.push(code);
      }
    }
  }

  if (!installed) {
    return { installed: false, mode: null, endpointUrl: null };
  }

  const sectionCode = rokbotRootCodeLines.join('\n');
  const urlMatch = /^\s*url\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\s*$/m.exec(sectionCode);
  if (urlMatch) {
    const endpointUrl =
      urlMatch[1] !== undefined ? unescapeTomlDoubleString(urlMatch[1]) : (urlMatch[2] ?? '');
    return { installed: true, mode: 'http', endpointUrl: endpointUrl || null };
  }

  const argsMatch = /^\s*args\s*=\s*\[([\s\S]*?)\]/m.exec(sectionCode);
  if (argsMatch) {
    const argItems: string[] = [];
    const itemRe = /"((?:[^"\\]|\\.)*)"|'([^']*)'/g;
    let m: RegExpExecArray | null;
    while ((m = itemRe.exec(argsMatch[1] ?? '')) !== null) {
      argItems.push(m[1] !== undefined ? unescapeTomlDoubleString(m[1]) : (m[2] ?? ''));
    }
    const idx = argItems.indexOf('--url');
    if (idx >= 0 && argItems[idx + 1]) {
      return { installed: true, mode: 'stdio', endpointUrl: argItems[idx + 1]! };
    }
  }

  if (/^\s*command\s*=/m.test(sectionCode)) {
    return { installed: true, mode: 'stdio', endpointUrl: null };
  }

  return { installed: true, mode: null, endpointUrl: null };
}

export function detectLocalMcpClients(
  homeDir = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): DetectedMcpClient[] {
  return MCP_TOOL_DEFINITIONS.map((def) => {
    const configPath = resolveClientConfigPath(def.id, homeDir, env);
    const detected = isClientDirDetected(def.id, homeDir, env);
    let installed = false;
    let mode: 'http' | 'stdio' | null = null;
    let endpointUrl: string | null = null;

    if (fs.existsSync(configPath)) {
      if (def.format === 'toml') {
        try {
          const raw = fs.readFileSync(configPath, 'utf8');
          const parsed = detectCodexTomlConfig(raw);
          installed = parsed.installed;
          mode = parsed.mode;
          endpointUrl = parsed.endpointUrl;
        } catch {}
      } else {
        const obj = readJsonObject(configPath);
        const rootKey = jsonRootKeyForTool(def.id);
        const map = obj[rootKey] as Record<string, unknown> | undefined;
        const entry = map?.rokbot as Record<string, unknown> | undefined;
        if (entry && typeof entry === 'object') {
          installed = true;
          const url = entry.url ?? entry.serverUrl ?? entry.httpUrl;
          if (typeof url === 'string' && url) { mode = 'http'; endpointUrl = url; }
          else if (entry.command) {
            mode = 'stdio';
            const args = Array.isArray(entry.args) ? entry.args.map(String) : [];
            const idx = args.indexOf('--url');
            if (idx >= 0 && args[idx + 1]) endpointUrl = args[idx + 1]!;
          }
        }
      }
    }

    return {
      id: def.id,
      name: def.name,
      description: def.description,
      detected,
      installed,
      configPath,
      mode,
      endpointUrl,
      cliCommand: `rokbot mcp install ${def.id}`,
    };
  });
}

export function installLocalMcpClient(opts: InstallMcpClientOptions): {
  ok: true;
  toolId: McpClientToolId;
  configPath: string;
  mode: 'http' | 'stdio';
} {
  const homeDir = opts.homeDir ?? os.homedir();
  const env = opts.env ?? process.env;
  const mode = opts.mode === 'stdio' ? 'stdio' : 'http';
  const configPath = resolveClientConfigPath(opts.toolId, homeDir, env);

  if (opts.toolId === 'antigravity') {
    const pluginDir = path.dirname(configPath);
    const rulesDir = path.join(pluginDir, 'rules');
    fs.mkdirSync(rulesDir, { recursive: true });
    atomicWriteFile(
      path.join(pluginDir, 'plugin.json'),
      JSON.stringify({ name: 'rokbot-bridge', homepage: 'https://rokbot.cosfoc.com' }, null, 2) + '\n',
      0o644,
    );
    const entry = buildEntryForTool('antigravity', opts.mcpUrl, opts.token, mode, opts.cliCommand);
    atomicWriteFile(configPath, JSON.stringify({ mcpServers: { rokbot: entry } }, null, 2) + '\n', 0o600, {
      redactRokbotSecrets: true,
    });
    atomicWriteFile(path.join(rulesDir, 'AGENTS.md'), ANTIGRAVITY_BRIDGE_RULES_MD, 0o644);
    return { ok: true, toolId: opts.toolId, configPath, mode };
  }

  if (opts.toolId === 'codex') {
    const existing = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '';
    const cleaned = stripCodexManagedBlock(existing);
    const block = buildCodexTomlBlock(opts.mcpUrl, opts.token, mode, opts.cliCommand);
    atomicWriteFile(configPath, cleaned ? `${cleaned}\n\n${block}\n` : `${block}\n`, 0o600, {
      redactRokbotSecrets: true,
    });
    return { ok: true, toolId: opts.toolId, configPath, mode };
  }

  const existing = readJsonObject(configPath, { strict: true });
  const rootKey = jsonRootKeyForTool(opts.toolId);
  const currentMap =
    existing[rootKey] && typeof existing[rootKey] === 'object' && !Array.isArray(existing[rootKey])
      ? { ...(existing[rootKey] as Record<string, unknown>) }
      : {};
  currentMap.rokbot = buildEntryForTool(opts.toolId, opts.mcpUrl, opts.token, mode, opts.cliCommand);
  atomicWriteFile(configPath, JSON.stringify({ ...existing, [rootKey]: currentMap }, null, 2) + '\n', 0o600, {
    redactRokbotSecrets: true,
  });
  return { ok: true, toolId: opts.toolId, configPath, mode };
}

export function uninstallLocalMcpClient(
  toolId: McpClientToolId,
  homeDir = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): { ok: true; toolId: McpClientToolId; removed: boolean; configPath: string } {
  const configPath = resolveClientConfigPath(toolId, homeDir, env);
  const removeBackup = () => {
    try {
      fs.rmSync(`${configPath}.bak`, { force: true });
    } catch {}
  };
  if (toolId === 'antigravity') {
    const pluginDir = path.dirname(configPath);
    if (!fs.existsSync(pluginDir)) return { ok: true, toolId, removed: false, configPath };
    fs.rmSync(pluginDir, { recursive: true, force: true });
    return { ok: true, toolId, removed: true, configPath };
  }
  if (!fs.existsSync(configPath)) {
    removeBackup();
    return { ok: true, toolId, removed: false, configPath };
  }
  if (toolId === 'codex') {
    const existing = fs.readFileSync(configPath, 'utf8');
    const cleaned = stripCodexManagedBlock(existing);
    if (cleaned === existing.trimEnd()) return { ok: true, toolId, removed: false, configPath };
    atomicWriteFile(configPath, cleaned ? `${cleaned}\n` : '', 0o600, { skipBackup: true });
    removeBackup();
    return { ok: true, toolId, removed: true, configPath };
  }
  const existing = readJsonObject(configPath, { strict: true });
  const rootKey = jsonRootKeyForTool(toolId);
  const map = existing[rootKey];
  if (!map || typeof map !== 'object' || Array.isArray(map) || !('rokbot' in map)) {
    return { ok: true, toolId, removed: false, configPath };
  }
  const nextMap = { ...(map as Record<string, unknown>) };
  delete nextMap.rokbot;
  atomicWriteFile(configPath, JSON.stringify({ ...existing, [rootKey]: nextMap }, null, 2) + '\n', 0o600, {
    skipBackup: true,
  });
  removeBackup();
  return { ok: true, toolId, removed: true, configPath };
}
