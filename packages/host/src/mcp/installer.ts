import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { badRequest } from '../util/http.js';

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

export const ANTIGRAVITY_BRIDGE_RULES_MD = `# RokBot MCP Bridge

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

function isClientDirDetected(
  toolId: McpClientToolId,
  homeDir: string,
  env: NodeJS.ProcessEnv,
): boolean {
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
      return fs.existsSync(path.dirname(cfgPath));
    case 'opencode':
      return fs.existsSync(path.dirname(cfgPath));
  }
}

function validateMcpUrl(rawUrl: string): string {
  if (typeof rawUrl !== 'string' || /[\r\n\0]/.test(rawUrl)) {
    throw badRequest('Invalid mcpUrl: control characters are not allowed');
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw badRequest('Invalid mcpUrl: URL is required');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw badRequest('Invalid mcpUrl: malformed URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw badRequest(`Invalid mcpUrl: unsupported protocol "${parsed.protocol}" (http/https required)`);
  }
  if (!parsed.hostname) {
    throw badRequest('Invalid mcpUrl: missing hostname');
  }
  return trimmed;
}

function atomicWriteFile(filePath: string, content: string, mode = 0o600): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (fs.existsSync(filePath)) {
    const bakPath = `${filePath}.bak`;
    try {
      const existingBytes = fs.readFileSync(filePath);
      fs.writeFileSync(bakPath, existingBytes, { mode: 0o600 });
      try {
        fs.chmodSync(bakPath, 0o600);
      } catch {
        // ignore on platforms without POSIX chmod
      }
    } catch {
      // best effort backup
    }
  }
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, content, { encoding: 'utf8', mode });
  try {
    fs.chmodSync(tmp, mode);
  } catch {
    // ignore on platforms without POSIX chmod
  }
  fs.renameSync(tmp, filePath);
  try {
    fs.chmodSync(filePath, mode);
  } catch {
    // ignore
  }
}

function stripJsonc(raw: string): string {
  let out = '';
  let inStr = false;
  let escape = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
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
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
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
    if (toolId === 'opencode') {
      return { type: 'local', command: [cliCommand, ...args], environment: env };
    }
    if (toolId === 'vscode') {
      return { type: 'stdio', command: cliCommand, args, env };
    }
    return { command: cliCommand, args, env };
  }

  const headers = { Authorization: `Bearer ${token}` };
  switch (toolId) {
    case 'antigravity':
      return { url: mcpUrl, headers };
    case 'claude-code':
      return { type: 'http', url: mcpUrl, headers };
    case 'cursor':
      return { url: mcpUrl, headers };
    case 'windsurf':
      return { serverUrl: mcpUrl, headers };
    case 'gemini-cli':
      return { httpUrl: mcpUrl, headers };
    case 'vscode':
      return { type: 'http', url: mcpUrl, headers };
    case 'opencode':
      return { type: 'remote', url: mcpUrl, headers };
    case 'codex':
      return { url: mcpUrl, http_headers: headers };
  }
}

function jsonRootKeyForTool(toolId: McpClientToolId): string {
  if (toolId === 'vscode') return 'servers';
  if (toolId === 'opencode') return 'mcp';
  return 'mcpServers';
}

function tomlEscape(value: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new Error('Invalid newline or NUL character in TOML configuration value');
  }
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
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

function stripCodexManagedBlock(raw: string): string {
  const re = new RegExp(`\\n?${ROKBOT_TOML_BEGIN}[\\s\\S]*?${ROKBOT_TOML_END}\\n?`, 'g');
  return raw.replace(re, '\n').replace(/\n{3,}/g, '\n\n').trimEnd();
}

export function buildToolSnippet(
  toolId: McpClientToolId,
  mcpUrl: string,
  token = '<YOUR_MCP_TOKEN>',
  mode: 'http' | 'stdio' = 'http',
): { config: string; cliCommand?: string; format: 'json' | 'toml' } {
  const validMcpUrl = validateMcpUrl(mcpUrl);
  if (toolId === 'codex') {
    return {
      format: 'toml',
      config: buildCodexTomlBlock(validMcpUrl, token, mode),
      cliCommand: `rokbot mcp install codex --url "${validMcpUrl}"`,
    };
  }
  const rootKey = jsonRootKeyForTool(toolId);
  const entry = buildEntryForTool(toolId, validMcpUrl, token, mode);
  const cliCommand =
    toolId === 'claude-code' && mode === 'http'
      ? `claude mcp add --transport http rokbot "${validMcpUrl}" --header "Authorization: Bearer ${token}"`
      : `rokbot mcp install ${toolId} --url "${validMcpUrl}"`;
  return {
    format: 'json',
    config: JSON.stringify({ [rootKey]: { rokbot: entry } }, null, 2),
    cliCommand,
  };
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
          if (raw.includes('[mcp_servers.rokbot]')) {
            installed = true;
            const urlMatch = /url\s*=\s*"([^"]+)"/.exec(
              raw.slice(raw.indexOf('[mcp_servers.rokbot]')),
            );
            const argUrlMatch = /"--url",\s*"([^"]+)"/.exec(
              raw.slice(raw.indexOf('[mcp_servers.rokbot]')),
            );
            if (urlMatch?.[1]) {
              mode = 'http';
              endpointUrl = urlMatch[1];
            } else if (argUrlMatch?.[1]) {
              mode = 'stdio';
              endpointUrl = argUrlMatch[1];
            }
          }
        } catch {
          // ignore
        }
      } else {
        const obj = readJsonObject(configPath);
        const rootKey = jsonRootKeyForTool(def.id);
        const map = obj[rootKey] as Record<string, unknown> | undefined;
        const entry = map?.rokbot as Record<string, unknown> | undefined;
        if (entry && typeof entry === 'object') {
          installed = true;
          const url = entry.url ?? entry.serverUrl ?? entry.httpUrl;
          if (typeof url === 'string' && url) {
            mode = 'http';
            endpointUrl = url;
          } else if (entry.command) {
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
  const validMcpUrl = validateMcpUrl(opts.mcpUrl);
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
      JSON.stringify(
        {
          name: 'rokbot-bridge',
          homepage: 'https://rokbot.cosfoc.com',
        },
        null,
        2,
      ) + '\n',
      0o644,
    );
    const entry = buildEntryForTool('antigravity', validMcpUrl, opts.token, mode, opts.cliCommand);
    atomicWriteFile(
      configPath,
      JSON.stringify({ mcpServers: { rokbot: entry } }, null, 2) + '\n',
      0o600,
    );
    atomicWriteFile(
      path.join(rulesDir, 'AGENTS.md'),
      ANTIGRAVITY_BRIDGE_RULES_MD,
      0o644,
    );
    return { ok: true, toolId: opts.toolId, configPath, mode };
  }

  if (opts.toolId === 'codex') {
    const existing = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '';
    const cleaned = stripCodexManagedBlock(existing);
    const block = buildCodexTomlBlock(validMcpUrl, opts.token, mode, opts.cliCommand);
    const next = cleaned ? `${cleaned}\n\n${block}\n` : `${block}\n`;
    atomicWriteFile(configPath, next, 0o600);
    return { ok: true, toolId: opts.toolId, configPath, mode };
  }

  const existing = readJsonObject(configPath, { strict: true });
  const rootKey = jsonRootKeyForTool(opts.toolId);
  const currentMap =
    existing[rootKey] && typeof existing[rootKey] === 'object' && !Array.isArray(existing[rootKey])
      ? { ...(existing[rootKey] as Record<string, unknown>) }
      : {};
  currentMap.rokbot = buildEntryForTool(opts.toolId, validMcpUrl, opts.token, mode, opts.cliCommand);
  const next = { ...existing, [rootKey]: currentMap };
  atomicWriteFile(configPath, JSON.stringify(next, null, 2) + '\n', 0o600);
  return { ok: true, toolId: opts.toolId, configPath, mode };
}

export function uninstallLocalMcpClient(
  toolId: McpClientToolId,
  homeDir = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): { ok: true; toolId: McpClientToolId; removed: boolean; configPath: string } {
  const configPath = resolveClientConfigPath(toolId, homeDir, env);
  if (toolId === 'antigravity') {
    const pluginDir = path.dirname(configPath);
    if (!fs.existsSync(pluginDir)) {
      return { ok: true, toolId, removed: false, configPath };
    }
    fs.rmSync(pluginDir, { recursive: true, force: true });
    return { ok: true, toolId, removed: true, configPath };
  }

  if (!fs.existsSync(configPath)) {
    return { ok: true, toolId, removed: false, configPath };
  }

  if (toolId === 'codex') {
    const existing = fs.readFileSync(configPath, 'utf8');
    const cleaned = stripCodexManagedBlock(existing);
    if (cleaned === existing.trimEnd()) {
      return { ok: true, toolId, removed: false, configPath };
    }
    atomicWriteFile(configPath, cleaned ? `${cleaned}\n` : '', 0o600);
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
  const next = { ...existing, [rootKey]: nextMap };
  atomicWriteFile(configPath, JSON.stringify(next, null, 2) + '\n', 0o600);
  return { ok: true, toolId, removed: true, configPath };
}
