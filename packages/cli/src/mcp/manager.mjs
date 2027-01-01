import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const ROKBOT_TOML_BEGIN = '# BEGIN ROKBOT MCP';
const ROKBOT_TOML_END = '# END ROKBOT MCP';

export const MCP_TOOL_DEFINITIONS = [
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
];

export const VALID_TOOL_IDS = new Set(MCP_TOOL_DEFINITIONS.map((d) => d.id));

const ANTIGRAVITY_BRIDGE_RULES_MD = `# RokBot MCP Bridge

When a user prompt includes \`[RokBot Handoff: <handoffId> ...]\` or references a RokBot conversation:

1. Immediately call \`rokbot_handoff_get(handoffId: "<handoffId>")\` (or \`"latest"\`) to fetch the full conversation history, clicked message, and attachment list.
2. If attachments (screenshots, specs, PDFs) are listed, call \`rokbot_attachment_read\` as needed before designing or implementing changes.
3. If you need earlier chat context or user preferences, call \`rokbot_chat_read\`, \`rokbot_chat_search\`, or \`rokbot_memory_search\`.
4. When you need user confirmation or a decision on RokBot mobile/desktop, call \`rokbot_ask_user\` with clear options.
5. Once the task is finished, call \`rokbot_handoff_complete(handoffId: "<handoffId>", summary: "...", details: "...", artifacts: [...])\` so the result is written back to the original RokBot chat and the user is notified.
`;

export const MCP_HELP = `用法：rokbot mcp <子命令> [选项]

子命令：
  status [--json]                                  查看 Host MCP 状态与本机 8 大编程工具接入情况
  install [tool|all] [--url U] [--token T] [--stdio] [--allow-raw-token]
                                                   自动写入 MCP 配置（不指定 tool 默认检测并列出）
  uninstall [tool|all]                             卸载 RokBot MCP 配置（不影响其他已装 MCP）
  print-config [tool] [--url U] [--token T] [--stdio]
                                                   打印可直接粘贴的配置片段与 CLI 命令
  serve [--url U] [--token T]                      启动 Stdio <-> Streamable HTTP MCP 零依赖桥接器

支持的 tool：${MCP_TOOL_DEFINITIONS.map((d) => d.id).join(', ')}`;

function resolveVscodeMcpPath(homeDir, env) {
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

export function resolveClientConfigPath(toolId, homeDir = os.homedir(), env = process.env) {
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
    default:
      throw new Error(`Unsupported MCP client toolId: ${toolId}`);
  }
}

function isClientDirDetected(toolId, homeDir, env) {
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
    default:
      return false;
  }
}

function writeTempAndRename(filePath, data, mode = 0o600) {
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, data, { encoding: typeof data === 'string' ? 'utf8' : undefined, mode, flag: 'wx' });
    try { fs.chmodSync(tmp, mode); } catch {}
    fs.renameSync(tmp, filePath);
    try { fs.chmodSync(filePath, mode); } catch {}
  } catch (err) {
    if (err?.code !== 'EEXIST') {
      try { fs.unlinkSync(tmp); } catch {}
    }
    throw err;
  }
}

function atomicWriteFile(filePath, content, mode = 0o600, { backup = true } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (backup && fs.existsSync(filePath)) {
    const bakPath = `${filePath}.bak`;
    try {
      const existingBytes = fs.readFileSync(filePath);
      writeTempAndRename(bakPath, existingBytes, mode);
    } catch {}
  }
  writeTempAndRename(filePath, content, mode);
}

function nextNonTriviaJsoncChar(raw, startIdx) {
  let j = startIdx;
  while (j < raw.length) {
    const c = raw[j];
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
      j++;
      continue;
    }
    if (c === '/' && raw[j + 1] === '/') {
      j += 2;
      while (j < raw.length && raw[j] !== '\n') j++;
      continue;
    }
    if (c === '/' && raw[j + 1] === '*') {
      j += 2;
      while (j < raw.length && !(raw[j] === '*' && raw[j + 1] === '/')) j++;
      j = Math.min(j + 2, raw.length);
      continue;
    }
    return c;
  }
  return '';
}

export function stripJsonc(raw) {
  let out = '';
  let inStr = false;
  let escape = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (inStr) {
      out += ch;
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < raw.length && raw[i] !== '\n') i++;
      if (i < raw.length) out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i++;
      i++;
      continue;
    }
    if (ch === ',') {
      const lookahead = nextNonTriviaJsoncChar(raw, i + 1);
      if (lookahead === '}' || lookahead === ']') {
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function readJsonObject(filePath, opts) {
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(stripJsonc(raw));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    if (opts && opts.strict) {
      throw new Error(`Expected JSON object in ${filePath}`);
    }
    return {};
  } catch (err) {
    if (opts && opts.strict) {
      throw new Error(`Refusing to overwrite malformed config ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
    }
    return {};
  }
}

function jsonRootKeyForTool(toolId) {
  if (toolId === 'vscode') return 'servers';
  if (toolId === 'opencode') return 'mcp';
  return 'mcpServers';
}

export function tomlEscape(value) {
  const s = String(value);
  if (/[\u0000-\u001f\u007f]/.test(s)) {
    throw new Error('Invalid control character in TOML configuration value');
  }
  return s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function buildEntryForTool(toolId, mcpUrl, token, mode = 'http', cliCommand = 'rokbot') {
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
    default:
      return { url: mcpUrl, headers };
  }
}

function buildCodexTomlBlock(mcpUrl, token, mode = 'http', cliCommand = 'rokbot') {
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

function parseTomlTableHeader(line) {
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

function parseTomlKeySegments(headerInner) {
  const segments = [];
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
        const ch = s[i++];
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
      while (i < s.length && s[i] !== "'") seg += s[i++];
      if (s[i] === "'") i++;
    } else {
      while (i < s.length && s[i] !== '.' && s[i] !== ' ' && s[i] !== '\t') seg += s[i++];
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

function isRokbotCodexTable(headerInner) {
  const segs = parseTomlKeySegments(headerInner);
  return Boolean(segs && segs.length >= 2 && segs[0] === 'mcp_servers' && segs[1] === 'rokbot');
}

function scanTomlLine(line, multilineState) {
  const startsInMultiline = multilineState !== null;
  let state = multilineState;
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

function unescapeTomlDoubleString(raw) {
  return raw.replace(/\\(.)/g, (_, ch) => {
    switch (ch) {
      case 'n': return '\n';
      case 'r': return '\r';
      case 't': return '\t';
      case '\\': return '\\';
      case '"': return '"';
      default: return ch;
    }
  });
}

function stripCodexManagedBlock(raw) {
  const re = new RegExp(`\\r?\\n?${ROKBOT_TOML_BEGIN}[\\s\\S]*?${ROKBOT_TOML_END}\\r?\\n?`, 'g');
  let changed = false;
  const afterMarkers = raw.replace(re, () => {
    changed = true;
    return '\n';
  });

  const lines = afterMarkers.split(/\r?\n/);
  const kept = [];
  let skippingRokbotSection = false;
  let multilineState = null;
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

function detectCodexTomlConfig(raw) {
  const lines = raw.split(/\r?\n/);
  let multilineState = null;
  let installed = false;
  let inRokbotRoot = false;
  const rokbotRootCodeLines = [];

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
    const endpointUrl = urlMatch[1] !== undefined ? unescapeTomlDoubleString(urlMatch[1]) : urlMatch[2];
    return { installed: true, mode: 'http', endpointUrl: endpointUrl || null };
  }

  const argsMatch = /^\s*args\s*=\s*\[([\s\S]*?)\]/m.exec(sectionCode);
  if (argsMatch) {
    const argItems = [];
    const itemRe = /"((?:[^"\\]|\\.)*)"|'([^']*)'/g;
    let m;
    while ((m = itemRe.exec(argsMatch[1])) !== null) {
      argItems.push(m[1] !== undefined ? unescapeTomlDoubleString(m[1]) : m[2]);
    }
    const idx = argItems.indexOf('--url');
    if (idx >= 0 && argItems[idx + 1]) {
      return { installed: true, mode: 'stdio', endpointUrl: argItems[idx + 1] };
    }
  }

  if (/^\s*command\s*=/m.test(sectionCode)) {
    return { installed: true, mode: 'stdio', endpointUrl: null };
  }

  return { installed: true, mode: null, endpointUrl: null };
}

export function buildToolSnippet(toolId, mcpUrl, token = '<YOUR_MCP_TOKEN>', mode = 'http') {
  if (toolId === 'codex') {
    return {
      format: 'toml',
      config: buildCodexTomlBlock(mcpUrl, token, mode),
      cliCommand: `rokbot mcp install codex --url "${mcpUrl}"`,
    };
  }
  const rootKey = jsonRootKeyForTool(toolId);
  const entry = buildEntryForTool(toolId, mcpUrl, token, mode);
  const cliCommand =
    toolId === 'claude-code' && mode === 'http'
      ? `claude mcp add --transport http rokbot "${mcpUrl}" --header "Authorization: Bearer ${token}"`
      : `rokbot mcp install ${toolId} --url "${mcpUrl}"`;
  return {
    format: 'json',
    config: JSON.stringify({ [rootKey]: { rokbot: entry } }, null, 2),
    cliCommand,
  };
}

export function detectLocalMcpClients(homeDir = os.homedir(), env = process.env) {
  return MCP_TOOL_DEFINITIONS.map((def) => {
    const configPath = resolveClientConfigPath(def.id, homeDir, env);
    const detected = isClientDirDetected(def.id, homeDir, env);
    let installed = false;
    let mode = null;
    let endpointUrl = null;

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
        const map = obj[rootKey];
        const entry = map && typeof map === 'object' ? map.rokbot : null;
        if (entry && typeof entry === 'object') {
          installed = true;
          const url = entry.url ?? entry.serverUrl ?? entry.httpUrl;
          if (typeof url === 'string' && url) { mode = 'http'; endpointUrl = url; }
          else if (entry.command) {
            mode = 'stdio';
            const args = Array.isArray(entry.args) ? entry.args.map(String) : [];
            const idx = args.indexOf('--url');
            if (idx >= 0 && args[idx + 1]) endpointUrl = args[idx + 1];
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

export function installLocalMcpClient({
  toolId,
  mcpUrl,
  token,
  mode = 'http',
  cliCommand = 'rokbot',
  homeDir = os.homedir(),
  env = process.env,
}) {
  if (!VALID_TOOL_IDS.has(toolId)) throw new Error(`Unsupported MCP client toolId: ${toolId}`);
  const effectiveMode = mode === 'stdio' ? 'stdio' : 'http';
  const configPath = resolveClientConfigPath(toolId, homeDir, env);

  if (toolId === 'antigravity') {
    const pluginDir = path.dirname(configPath);
    const rulesDir = path.join(pluginDir, 'rules');
    fs.mkdirSync(rulesDir, { recursive: true });
    atomicWriteFile(
      path.join(pluginDir, 'plugin.json'),
      JSON.stringify({ name: 'rokbot-bridge', homepage: 'https://rokbot.cosfoc.com' }, null, 2) + '\n',
      0o644,
    );
    const entry = buildEntryForTool('antigravity', mcpUrl, token, effectiveMode, cliCommand);
    atomicWriteFile(configPath, JSON.stringify({ mcpServers: { rokbot: entry } }, null, 2) + '\n', 0o600);
    atomicWriteFile(path.join(rulesDir, 'AGENTS.md'), ANTIGRAVITY_BRIDGE_RULES_MD, 0o644);
    return { ok: true, toolId, configPath, mode: effectiveMode };
  }

  if (toolId === 'codex') {
    const existing = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '';
    const cleaned = stripCodexManagedBlock(existing);
    const block = buildCodexTomlBlock(mcpUrl, token, effectiveMode, cliCommand);
    atomicWriteFile(configPath, cleaned ? `${cleaned}\n\n${block}\n` : `${block}\n`, 0o600);
    return { ok: true, toolId, configPath, mode: effectiveMode };
  }

  const existing = readJsonObject(configPath, { strict: true });
  const rootKey = jsonRootKeyForTool(toolId);
  const currentMap =
    existing[rootKey] && typeof existing[rootKey] === 'object' && !Array.isArray(existing[rootKey])
      ? { ...existing[rootKey] }
      : {};
  currentMap.rokbot = buildEntryForTool(toolId, mcpUrl, token, effectiveMode, cliCommand);
  atomicWriteFile(configPath, JSON.stringify({ ...existing, [rootKey]: currentMap }, null, 2) + '\n', 0o600);
  return { ok: true, toolId, configPath, mode: effectiveMode };
}

export function uninstallLocalMcpClient(toolId, homeDir = os.homedir(), env = process.env) {
  if (!VALID_TOOL_IDS.has(toolId)) throw new Error(`Unsupported MCP client toolId: ${toolId}`);
  const configPath = resolveClientConfigPath(toolId, homeDir, env);
  if (toolId === 'antigravity') {
    const pluginDir = path.dirname(configPath);
    if (!fs.existsSync(pluginDir)) return { ok: true, toolId, removed: false, configPath };
    fs.rmSync(pluginDir, { recursive: true, force: true });
    return { ok: true, toolId, removed: true, configPath };
  }
  if (!fs.existsSync(configPath)) return { ok: true, toolId, removed: false, configPath };
  if (toolId === 'codex') {
    const existing = fs.readFileSync(configPath, 'utf8');
    const cleaned = stripCodexManagedBlock(existing);
    if (cleaned === existing.trimEnd()) return { ok: true, toolId, removed: false, configPath };
    atomicWriteFile(configPath, cleaned ? `${cleaned}\n` : '', 0o600, { backup: false });
    fs.rmSync(`${configPath}.bak`, { force: true });
    return { ok: true, toolId, removed: true, configPath };
  }
  const existing = readJsonObject(configPath, { strict: true });
  const rootKey = jsonRootKeyForTool(toolId);
  const map = existing[rootKey];
  if (!map || typeof map !== 'object' || Array.isArray(map) || !('rokbot' in map)) {
    return { ok: true, toolId, removed: false, configPath };
  }
  const nextMap = { ...map };
  delete nextMap.rokbot;
  atomicWriteFile(configPath, JSON.stringify({ ...existing, [rootKey]: nextMap }, null, 2) + '\n', 0o600, { backup: false });
  fs.rmSync(`${configPath}.bak`, { force: true });
  return { ok: true, toolId, removed: true, configPath };
}

function normalizeMcpUrl(rawUrl) {
  const cleaned = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!cleaned) return 'http://127.0.0.1:18990/mcp';
  return cleaned.endsWith('/mcp') ? cleaned : `${cleaned}/mcp`;
}

const DEFAULT_STDIO_BRIDGE_TIMEOUT_MS = 60_000;
const DEFAULT_STDIO_BRIDGE_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

function raceWithAbortSignal(promise, signal, timeoutMs) {
  if (!signal) return promise;
  let onAbort;
  const abortPromise = new Promise((_, reject) => {
    const makeErr = () =>
      signal.reason instanceof Error
        ? signal.reason
        : new Error(`MCP bridge request timed out after ${timeoutMs}ms`);
    if (signal.aborted) {
      reject(makeErr());
      return;
    }
    onAbort = () => reject(makeErr());
    signal.addEventListener('abort', onAbort, { once: true });
  });
  return Promise.race([promise, abortPromise]).finally(() => {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  });
}

function assertContentLengthWithinCap(res, maxBytes) {
  const rawLen = res.headers?.get?.('content-length');
  if (rawLen === null || rawLen === undefined || rawLen === '') return;
  const contentLength = Number(rawLen);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    res.body?.cancel?.().catch?.(() => {});
    throw new Error(`MCP response exceeded maximum size of ${maxBytes} bytes`);
  }
}

async function readBoundedResponseText(res, signal, timeoutMs, maxBytes) {
  assertContentLengthWithinCap(res, maxBytes);
  if (!res.body || typeof res.body.getReader !== 'function') {
    const text = await raceWithAbortSignal(res.text(), signal, timeoutMs);
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error(`MCP response exceeded maximum size of ${maxBytes} bytes`);
    }
    return text;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let totalBytes = 0;
  let out = '';
  let finished = false;
  try {
    while (true) {
      const { value, done } = await raceWithAbortSignal(reader.read(), signal, timeoutMs);
      if (done) {
        finished = true;
        break;
      }
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        throw new Error(`MCP response exceeded maximum size of ${maxBytes} bytes`);
      }
      out += decoder.decode(value, { stream: true });
    }
    out += decoder.decode();
    return out;
  } finally {
    if (!finished) {
      await reader.cancel().catch(() => {});
    }
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
}

async function streamBoundedSseLines(res, signal, timeoutMs, maxBytes, onDataLine) {
  assertContentLengthWithinCap(res, maxBytes);
  const emitSseLine = (line) => {
    const normalized = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (normalized.startsWith('data:')) {
      const payload = normalized.slice(5).trim();
      if (payload) onDataLine(payload);
    }
  };
  if (!res.body || typeof res.body.getReader !== 'function') {
    const text = await raceWithAbortSignal(res.text(), signal, timeoutMs);
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error(`MCP response exceeded maximum size of ${maxBytes} bytes`);
    }
    if (!text.trim()) return;
    for (const line of text.split(/\r?\n/)) {
      emitSseLine(line);
    }
    return;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let totalBytes = 0;
  let buffer = '';
  let finished = false;
  try {
    while (true) {
      const { value, done } = await raceWithAbortSignal(reader.read(), signal, timeoutMs);
      if (done) {
        finished = true;
        break;
      }
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        throw new Error(`MCP response exceeded maximum size of ${maxBytes} bytes`);
      }
      buffer += decoder.decode(value, { stream: true });
      let nlIdx;
      while ((nlIdx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nlIdx);
        buffer = buffer.slice(nlIdx + 1);
        emitSseLine(line);
      }
    }
    buffer += decoder.decode();
    if (buffer) {
      for (const line of buffer.split(/\r?\n/)) {
        emitSseLine(line);
      }
    }
  } finally {
    if (!finished) {
      await reader.cancel().catch(() => {});
    }
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
}

/**
 * Zero-dependency Stdio <-> Streamable HTTP MCP bridge.
 * Reads newline-delimited JSON-RPC 2.0 messages from input stream, forwards each
 * over HTTP POST with Bearer auth and Mcp-Session-Id persistence, and writes
 * JSON-RPC responses to output stream.
 */
export async function runStdioBridge({
  mcpUrl,
  token,
  input = process.stdin,
  output = process.stdout,
  fetchImpl = globalThis.fetch,
  requestTimeoutMs = Number(process.env.ROKBOT_MCP_TIMEOUT_MS) || DEFAULT_STDIO_BRIDGE_TIMEOUT_MS,
  maxResponseBytes = DEFAULT_STDIO_BRIDGE_MAX_RESPONSE_BYTES,
}) {
  const targetUrl = normalizeMcpUrl(mcpUrl);
  const authToken = String(token || '').trim();
  const timeoutMs = Math.max(1, Number(requestTimeoutMs) || DEFAULT_STDIO_BRIDGE_TIMEOUT_MS);
  const maxBytes = Math.max(1, Number(maxResponseBytes) || DEFAULT_STDIO_BRIDGE_MAX_RESPONSE_BYTES);
  let sessionId = null;

  const writeLine = (objOrStr) => {
    try {
      if (!output || output.destroyed || output.writableEnded || output.writable === false) {
        return false;
      }
      const s = typeof objOrStr === 'string' ? objOrStr : JSON.stringify(objOrStr);
      output.write(`${s}\n`);
      return true;
    } catch {
      return false;
    }
  };

  const forwardLine = async (rawLine) => {
    const trimmed = String(rawLine ?? '').trim();
    if (!trimmed) return;
    let parsedId = null;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && 'id' in parsed) parsedId = parsed.id ?? null;
    } catch {
      writeLine({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }

    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
      ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
    };

    try {
      const signal = AbortSignal.timeout(timeoutMs);
      const res = await raceWithAbortSignal(
        fetchImpl(targetUrl, { method: 'POST', headers, body: trimmed, signal }),
        signal,
        timeoutMs,
      );
      const returnedSession = res.headers?.get?.('mcp-session-id');
      if (returnedSession) sessionId = returnedSession;
      if (res.status === 202 || res.status === 204) {
        await res.body?.cancel?.().catch?.(() => {});
        return;
      }
      const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase();
      if (!res.ok) {
        const text = await readBoundedResponseText(res, signal, timeoutMs, maxBytes);
        let msg = `HTTP ${res.status}`;
        try {
          const errJson = JSON.parse(text);
          if (errJson?.error?.message) msg = errJson.error.message;
          else if (errJson?.error) msg = String(errJson.error);
        } catch {
          if (text) msg = text.slice(0, 240);
        }
        if (parsedId !== null) {
          writeLine({ jsonrpc: '2.0', id: parsedId, error: { code: -32000, message: msg } });
        }
        return;
      }
      if (contentType.includes('text/event-stream')) {
        await streamBoundedSseLines(res, signal, timeoutMs, maxBytes, (payload) => {
          writeLine(payload);
        });
      } else {
        const text = await readBoundedResponseText(res, signal, timeoutMs, maxBytes);
        if (!text.trim()) return;
        writeLine(text.trim());
      }
    } catch (err) {
      if (parsedId !== null) {
        let msg = 'Unknown error';
        try {
          msg = err instanceof Error ? err.message : String(err);
        } catch {
          // ignore error stringification failures
        }
        writeLine({
          jsonrpc: '2.0',
          id: parsedId,
          error: { code: -32000, message: msg },
        });
      }
    }
  };

  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  let chain = Promise.resolve();
  const onOutputError = () => {
    // Absorb async stream write / EPIPE errors so the bridge stays resilient.
  };
  output?.on?.('error', onOutputError);
  try {
    await new Promise((resolve) => {
      rl.on('line', (line) => {
        const runNext = () =>
          Promise.resolve()
            .then(() => forwardLine(line))
            .catch(() => {
              // Keep subsequent lines flowing even if an unexpected error escapes forwardLine.
            });
        chain = chain.then(runNext, runNext);
      });
      rl.on('close', () => {
        chain.then(resolve, resolve);
      });
    });
  } finally {
    output?.removeListener?.('error', onOutputError);
    rl.close();
  }
}

async function mintTokenViaHost(origin, bearerOrClient, toolId, fetchImpl = globalThis.fetch) {
  const url = `${origin.replace(/\/+$/, '')}/local/mcp/tokens`;
  if (typeof bearerOrClient === 'string' && bearerOrClient.trim()) {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${bearerOrClient.trim()}`,
      },
      body: JSON.stringify({ name: `${toolId} (rokbot cli)`, clientKind: toolId }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return typeof data?.token === 'string' && data.token.trim() ? data.token.trim() : null;
  }
  return null;
}

export async function cmdMcp(
  argv,
  {
    parseFlags,
    out,
    err,
    fail,
    resolveOrigin,
    fetchImpl = globalThis.fetch,
    homeDir = os.homedir(),
    env = process.env,
  },
) {
  const sub = argv[0] && !argv[0].startsWith('-') ? argv[0] : 'status';
  const rest = argv[0] && !argv[0].startsWith('-') ? argv.slice(1) : argv;
  const { values, positionals } = parseFlags(rest, {
    url: { type: 'string' },
    token: { type: 'string' },
    stdio: { type: 'boolean' },
    'allow-raw-token': { type: 'boolean' },
    json: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  });

  if (values.help || sub === 'help') {
    out(MCP_HELP);
    return 0;
  }

  const origin = await resolveOrigin(values);
  const mcpUrl = normalizeMcpUrl(values.url || origin);
  const rawToken = String(values.token || env.ROKBOT_MCP_TOKEN || '').trim();
  const mode = values.stdio ? 'stdio' : 'http';

  if (sub === 'serve') {
    await runStdioBridge({ mcpUrl, token: rawToken });
    return 0;
  }

  if (sub === 'status') {
    const clients = detectLocalMcpClients(homeDir, env);
    let hostReachable = false;
    try {
      const r = await fetchImpl(`${origin.replace(/\/+$/, '')}/health`, { signal: AbortSignal.timeout(2000) });
      hostReachable = r.ok;
    } catch {}
    if (values.json) {
      out(JSON.stringify({ ok: true, mcpUrl, hostReachable, clients }, null, 2));
      return 0;
    }
    out(`RokBot MCP Endpoint: ${mcpUrl} (${hostReachable ? 'Host 在线' : 'Host 未探测到'})`);
    out('');
    for (const c of clients) {
      const mark = c.installed ? '已接入' : c.detected ? '已检测' : '未安装';
      out(`  [${mark}] ${c.name.padEnd(13)} ${c.id.padEnd(12)} ${c.configPath}`);
    }
    return 0;
  }

  if (sub === 'print-config') {
    const toolId = positionals[0] || 'antigravity';
    if (!VALID_TOOL_IDS.has(toolId)) fail(`不支持的 tool：${toolId}（支持：${[...VALID_TOOL_IDS].join(', ')}）`, 2);
    const snippet = buildToolSnippet(toolId, mcpUrl, rawToken || '<YOUR_MCP_TOKEN>', mode);
    out(`# ${toolId} (${snippet.format})`);
    out(snippet.config);
    if (snippet.cliCommand) {
      out('');
      out(`# CLI 快捷命令:`);
      out(snippet.cliCommand);
    }
    return 0;
  }

  if (sub === 'install') {
    const target = positionals[0] || '';
    if (!target) fail(`请指定要安装的 tool 或 all（支持：${[...VALID_TOOL_IDS].join(', ')}, all）`, 2);
    const clients = detectLocalMcpClients(homeDir, env);
    const targets = target === 'all' ? clients.filter((c) => c.detected).map((c) => c.id) : [target];
    if (targets.length === 0) {
      fail(`未检测到已安装的编程工具。你也可以手动指定 tool，如：rokbot mcp install antigravity`, 1);
    }
    for (const tid of targets) {
      if (!VALID_TOOL_IDS.has(tid)) fail(`不支持的 tool：${tid}（支持：${[...VALID_TOOL_IDS].join(', ')}）`, 2);
      let tok = rawToken;
      if (tok && !tok.startsWith('rbk_mcp_')) {
        const minted = await mintTokenViaHost(origin, tok, tid, fetchImpl).catch(() => null);
        if (minted) {
          tok = minted;
        } else if (!values['allow-raw-token']) {
          fail(
            `无法使用提供的令牌从 Host (${origin}) 换取专用 MCP Token（rbk_mcp_*）；已拒绝将原始令牌明文写入本地客户端配置。请传入 rbk_mcp_* 令牌、确保 Host 在线可签发，或显式传入 --allow-raw-token。`,
            1,
          );
        }
      }
      if (!tok) {
        fail(`缺少 MCP Token。请在 RokBot 设置 → MCP 与编程工具 中生成令牌，或传入 --token <TOKEN> / 设置 ROKBOT_MCP_TOKEN。`, 2);
      }
      const res = installLocalMcpClient({ toolId: tid, mcpUrl, token: tok, mode, homeDir, env });
      out(`[installed] ${tid} -> ${res.configPath} (${res.mode})`);
    }
    return 0;
  }

  if (sub === 'uninstall') {
    const target = positionals[0] || '';
    if (!target) fail(`请指定要卸载的 tool 或 all（支持：${[...VALID_TOOL_IDS].join(', ')}, all）`, 2);
    const targets = target === 'all' ? [...VALID_TOOL_IDS] : [target];
    for (const tid of targets) {
      if (!VALID_TOOL_IDS.has(tid)) fail(`不支持的 tool：${tid}`, 2);
      const res = uninstallLocalMcpClient(tid, homeDir, env);
      out(res.removed ? `[removed] ${tid} (${res.configPath})` : `[skip] ${tid} 未安装`);
    }
    return 0;
  }

  err(MCP_HELP);
  return 2;
}
