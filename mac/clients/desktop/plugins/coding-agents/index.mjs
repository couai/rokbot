import { createHash, randomUUID } from 'node:crypto';
import { access, mkdir, open as openFile, readdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import {
  normalizePermissionMode,
  validateProjectDir,
} from './adapters/base.mjs';
import {
  ANTIGRAVITY_APP,
  createAntigravitySessionAdapter,
  detectAntigravity,
  discoverAntigravityModels,
  findAntigravity,
} from './adapters/antigravity-adapter.mjs';
import {
  CLAUDE_APP,
  createClaudeSessionAdapter,
  detectClaude,
  discoverClaudeModels,
  findClaude,
} from './adapters/claude-adapter.mjs';
import {
  CODEX_APP,
  createCodexSessionAdapter,
  detectCodex,
  discoverCodexModels,
  findCodex,
} from './adapters/codex-adapter.mjs';
import {
  listAntigravityExternalSessions,
  listClaudeExternalSessions,
  readAntigravityExternalTimeline,
  readClaudeExternalTimeline,
} from './external-sessions.mjs';
import { discoverAllCliTools, discoverCliTools } from './cli-tools.mjs';
import { createWorktreeTerminalManager } from './terminal.mjs';
import {
  collectGitDiff,
  createWorktree,
  discoverRepos,
  getRepoRoot,
  gitCommit,
  gitDiscard,
  gitLog,
  gitPush,
  gitStage,
  gitUnstage,
  isGitRepo,
  removeWorktree,
} from './worktree.mjs';

export const CODING_AGENTS_PLUGIN_ID = 'coding-agents';

const MAX_TIMELINE_EVENTS = 400;
const DELTA_BATCH_MS = 50;
const ACTIVE_STATES = new Set(['starting', 'running', 'needs_approval', 'needs_input']);
const VALID_ENGINES = new Set(['antigravity', 'claude', 'codex']);

const ENGINE_APPS = Object.freeze({
  antigravity: { bundleId: ANTIGRAVITY_APP.bundleId, name: ANTIGRAVITY_APP.name },
  claude: { bundleId: CLAUDE_APP.bundleId, name: CLAUDE_APP.name },
  codex: { bundleId: CODEX_APP.bundleId, name: CODEX_APP.name },
});

const PLUGIN_DESCRIPTOR = Object.freeze({
  id: CODING_AGENTS_PLUGIN_ID,
  name: 'Coding Agents',
  description: 'Orchestrate local Antigravity, Claude Code & Codex with Git Worktree and Workbench GUI',
  icon: 'terminal',
  category: 'development',
  experimental: true,
  defaultEnabled: false,
  slot: 'coding-agent',
  priority: 100,
  platforms: Object.freeze(['darwin', 'win32', 'linux']),
  ui: Object.freeze({
    path: '/plugin-ui/coding-agents/',
    title: 'Coding Agents Workbench',
  }),
  actions: Object.freeze([
    Object.freeze({ id: 'refresh-engines', label: 'Detect CLIs' }),
  ]),
});

const schema = (properties, required = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});

const ENGINE_PROP = {
  type: 'string',
  enum: ['antigravity', 'claude', 'codex'],
  description: 'Local coding agent engine to use.',
};

const PERMISSION_PROP = {
  type: 'string',
  enum: ['default', 'acceptEdits', 'plan'],
  description: 'Permission mode for edits and tool approvals.',
};

function makeTool(name, description, inputSchema) {
  const hints = { pluginId: CODING_AGENTS_PLUGIN_ID };
  if (name === 'coding_diff') hints.pruningPolicy = 'ephemeral-snapshot';
  return { name, description, inputSchema, hints };
}

export const codingAgentTools = Object.freeze([
  makeTool(
    'coding_engines',
    'Detect available local coding engines (Antigravity, Claude Code, Codex) and their binary paths.',
    schema({ refresh: { type: 'boolean', description: 'Force re-detection of local CLI binaries.' } }),
  ),
  makeTool(
    'coding_start',
    'Start a new local coding agent session (optionally in an isolated Git worktree) and run a prompt. Returns `session.workbenchUrl`; include that URL as a Markdown link (e.g. `[打开编码工作台](workbenchUrl)`) in your reply so the user sees an interactive task card to watch, approve, or take over.',
    schema({
      engine: ENGINE_PROP,
      prompt: { type: 'string', description: 'Initial coding task prompt.' },
      cwd: { type: 'string', description: 'Existing absolute project directory path.' },
      worktree: { type: 'boolean', description: 'Create an isolated Git worktree for this session.' },
      branch: { type: 'string', description: 'Optional Git branch name when worktree is true.' },
      permissionMode: PERMISSION_PROP,
      model: { type: 'string', description: 'Optional model override.' },
      title: { type: 'string', description: 'Optional human-readable session title.' },
      waitMs: { type: 'integer', minimum: 0, maximum: 25000, description: 'Optional milliseconds to wait for progress.' },
    }, ['prompt']),
  ),
  makeTool(
    'coding_status',
    'Get current status, pending approvals/input, and timeline summary for a coding session.',
    schema({
      sessionId: { type: 'string', description: 'Coding session ID.' },
      waitMs: { type: 'integer', minimum: 0, maximum: 25000, description: 'Wait up to 25s for a state change.' },
    }, ['sessionId']),
  ),
  makeTool(
    'coding_send',
    'Send a follow-up prompt to a coding session, optionally switching engines in the same workspace. Include `session.workbenchUrl` as a Markdown link when replying so the user can open the interactive workbench card.',
    schema({
      sessionId: { type: 'string', description: 'Coding session ID.' },
      prompt: { type: 'string', description: 'Prompt text to send.' },
      engine: ENGINE_PROP,
      permissionMode: PERMISSION_PROP,
      model: { type: 'string', description: 'Optional model override.' },
      waitMs: { type: 'integer', minimum: 0, maximum: 25000, description: 'Optional milliseconds to wait for progress.' },
    }, ['sessionId', 'prompt']),
  ),
  makeTool(
    'coding_approve',
    'Approve or deny a pending permission request or answer a pending user input prompt.',
    schema({
      sessionId: { type: 'string', description: 'Coding session ID.' },
      requestId: { type: 'string', description: 'Pending request ID.' },
      decision: { type: 'string', enum: ['allow', 'allow_session', 'deny'], description: 'Approval decision.' },
      optionId: { type: 'string', description: 'Optional ACP optionId when selecting a specific option.' },
      answers: {
        type: 'object',
        additionalProperties: { type: 'array', items: { type: 'string' } },
        description: 'Answers keyed by question ID for pending input requests.',
      },
    }, ['sessionId']),
  ),
  makeTool(
    'coding_diff',
    'Collect Git diff and untracked file previews for a coding session workspace.',
    schema({
      sessionId: { type: 'string', description: 'Coding session ID.' },
      maxBytes: { type: 'integer', minimum: 1024, maximum: 1048576, description: 'Maximum diff bytes to return.' },
    }, ['sessionId']),
  ),
  makeTool(
    'coding_cancel',
    'Cancel the currently running turn in a coding session.',
    schema({
      sessionId: { type: 'string', description: 'Coding session ID.' },
    }, ['sessionId']),
  ),
  makeTool(
    'coding_list',
    'List coding sessions created by this Bot.',
    schema({
      engine: ENGINE_PROP,
      status: { type: 'string', description: 'Optional status filter.' },
    }),
  ),
]);

const text = value => typeof value === 'string' && value.trim().length > 0;
const outcome = value => ({
  status: 'done',
  outputJson: JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(value) }] }),
});

function isNonPublicHost(hostname) {
  let host = String(hostname ?? '').trim().toLowerCase();
  if (!host) return true;
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (
    host === 'localhost'
    || host === '::1'
    || host.endsWith('.local')
    || host.endsWith('.lan')
    || host.endsWith('.internal')
  ) {
    return true;
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale
  }
  if (/^(fe80|fc[0-9a-f]{2}|fd[0-9a-f]{2}):/i.test(host)) return true;
  return false;
}

function validPublicOrigin(rawUrl) {
  if (!text(rawUrl)) return '';
  try {
    const parsed = new URL(String(rawUrl).trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (isNonPublicHost(parsed.hostname)) return '';
    return parsed.origin;
  } catch {
    return '';
  }
}

const WORKSPACE_SKIP_DIRS = new Set(['.git', 'node_modules', '.next', 'dist', 'build', '.cache']);
const MAX_WORKSPACE_FILES = 400;
const MAX_READ_FILE_BYTES = 128 * 1024;
const MAX_BROWSE_DIRS = 200;

async function pathExists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function browseDirectories({ dir, home = homedir(), includeHidden = false } = {}) {
  const realHome = await realpath(home).catch(() => path.resolve(home));
  const candidateRoots = [
    { label: 'workspace', dir: path.join(realHome, 'workspace') },
    { label: 'Projects', dir: path.join(realHome, 'Projects') },
    { label: 'Desktop', dir: path.join(realHome, 'Desktop') },
    { label: 'Documents', dir: path.join(realHome, 'Documents') },
    { label: 'Home', dir: realHome },
  ];
  const roots = [];
  const seenRoots = new Set();
  for (const r of candidateRoots) {
    try {
      const resolvedRoot = await realpath(r.dir);
      if (seenRoots.has(resolvedRoot)) continue;
      const st = await stat(resolvedRoot);
      if (!st.isDirectory()) continue;
      seenRoots.add(resolvedRoot);
      roots.push({ label: r.label, path: resolvedRoot });
    } catch {}
  }

  let initialTarget = typeof dir === 'string' && dir.trim() ? dir.trim() : '';
  if (!initialTarget) {
    initialTarget = roots[0]?.path || realHome;
  }

  let resolved = await realpath(initialTarget);
  const dirStat = await stat(resolved);
  if (!dirStat.isDirectory()) {
    resolved = path.dirname(resolved);
  }

  const parsedRoot = path.parse(resolved).root;
  const parentDir = resolved === parsedRoot ? null : path.dirname(resolved);
  const canSelectCurrent = resolved !== parsedRoot && resolved !== home && resolved !== realHome;
  const currentIsGit = await isGitRepo(resolved);

  let rawEntries = [];
  try {
    rawEntries = await readdir(resolved, { withFileTypes: true });
  } catch (err) {
    throw new Error(`Cannot read directory: ${err.message}`);
  }

  const subdirs = [];
  for (const entry of rawEntries) {
    if (!entry.isDirectory()) continue;
    if (!includeHidden && entry.name.startsWith('.')) continue;
    if (WORKSPACE_SKIP_DIRS.has(entry.name)) continue;
    subdirs.push(entry.name);
  }
  subdirs.sort((a, b) => a.localeCompare(b));

  const entries = [];
  for (const name of subdirs.slice(0, MAX_BROWSE_DIRS)) {
    const entryPath = path.join(resolved, name);
    const isGit = await pathExists(path.join(entryPath, '.git'));
    entries.push({ name, path: entryPath, isGit });
  }
  entries.sort((a, b) => (a.isGit === b.isGit ? a.name.localeCompare(b.name) : (a.isGit ? -1 : 1)));

  return {
    currentDir: resolved,
    parentDir,
    home: realHome,
    canSelectCurrent,
    currentIsGit,
    roots,
    entries,
    truncated: subdirs.length > MAX_BROWSE_DIRS,
  };
}

async function listWorkspaceFiles(cwd, { prefix = '', limit = MAX_WORKSPACE_FILES } = {}) {
  const safeLimit = Math.min(MAX_WORKSPACE_FILES, Math.max(1, Number(limit) || MAX_WORKSPACE_FILES));
  const cleanPrefix = typeof prefix === 'string' ? prefix.replace(/^\/+|\/+$/g, '') : '';
  const startDir = cleanPrefix ? path.resolve(cwd, cleanPrefix) : path.resolve(cwd);
  const relBase = path.relative(path.resolve(cwd), startDir);
  if (relBase.startsWith('..') || path.isAbsolute(relBase)) {
    throw new Error('Prefix path escapes workspace');
  }
  const files = [];
  const queue = [startDir];
  while (queue.length > 0 && files.length < safeLimit) {
    const dir = queue.shift();
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : (a.isDirectory() ? -1 : 1)));
    for (const entry of entries) {
      if (files.length >= safeLimit) break;
      if (WORKSPACE_SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(cwd, full).split(path.sep).join('/');
      if (entry.isDirectory()) {
        files.push({ path: rel, type: 'dir' });
        queue.push(full);
      } else if (entry.isFile()) {
        files.push({ path: rel, type: 'file' });
      }
    }
  }
  return { cwd, files, truncated: files.length >= safeLimit };
}

async function readWorkspaceFile(cwd, relPath, { maxBytes = MAX_READ_FILE_BYTES } = {}) {
  if (typeof relPath !== 'string' || !relPath.trim()) throw new Error('File path is required');
  if (path.isAbsolute(relPath)) throw new Error('File path must be relative to workspace');
  const rootDir = path.resolve(cwd);
  const full = path.resolve(rootDir, relPath);
  const rel = path.relative(rootDir, full);
  if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('File path escapes workspace');
  }
  const info = await stat(full);
  if (!info.isFile()) throw new Error('Target is not a file');
  const cap = Math.min(MAX_READ_FILE_BYTES, Math.max(1024, Number(maxBytes) || MAX_READ_FILE_BYTES));
  const fh = await openFile(full, 'r');
  try {
    const toRead = Math.min(info.size, cap);
    const buf = Buffer.alloc(toRead);
    const { bytesRead } = await fh.read(buf, 0, toRead, 0);
    const slice = buf.subarray(0, bytesRead);
    const binary = slice.includes(0);
    return {
      path: rel.split(path.sep).join('/'),
      size: info.size,
      binary,
      truncated: info.size > cap,
      content: binary ? '' : slice.toString('utf8'),
    };
  } finally {
    await fh.close();
  }
}

/**
 * Create the Local Coding Agents plugin instance.
 */
export function createCodingAgentsPlugin(options = {}) {
  const profile = options.profile || path.join(tmpdir(), 'rokbot-coding-agents');
  const config = options.config ?? {};
  const machineId = text(options.machineId)
    ? options.machineId.trim()
    : (text(config.deviceId) ? `${process.platform === 'win32' ? 'win' : process.platform === 'linux' ? 'linux' : 'mac'}-${config.deviceId}` : '');
  const root = options.root || path.join(profile, 'coding-workspaces');
  const decideLocalUse = options.decideLocalUse ?? (async () => ({ kind: 'allow' }));
  const baseEnabled = options.enabled ?? (() => true);
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const platform = options.platform ?? process.platform;

  function buildWorkbenchUrl(session) {
    const params = new URLSearchParams();
    if (session?.id) params.set('session', String(session.id));
    if (machineId) params.set('machine', machineId);
    if (session?.engine) params.set('engine', String(session.engine));
    const origin = validPublicOrigin(config.publicServer)
      || validPublicOrigin(config.server ?? config.address ?? '');
    const suffix = `/plugin-ui/${CODING_AGENTS_PLUGIN_ID}/?${params.toString()}`;
    return `${origin || 'https://rokbot.local'}${suffix}`;
  }

  function summary(session) {
    const repoDir = session.repoDir || session.worktree?.repoDir || session.cwd || null;
    const repoName = session.repoName || (repoDir ? path.basename(repoDir) : null);
    return {
      id: session.id,
      title: session.title,
      engine: session.engine,
      cwd: session.cwd,
      repoDir,
      repoName,
      worktree: session.worktree ?? null,
      worktreePath: session.worktree?.path ?? null,
      worktreeBranch: session.worktree?.branch ?? null,
      diffSummary: session.diffSummary ?? null,
      permissionMode: session.permissionMode,
      model: session.model ?? null,
      effort: session.effort ?? null,
      status: session.status,
      externalSessionId: session.externalSessionId ?? null,
      error: session.error ?? null,
      lastText: session.lastText ?? '',
      timelineCount: Array.isArray(session.timeline) ? session.timeline.length : 0,
      pendingApproval: session.pendingApproval ?? null,
      pendingInput: session.pendingInput ?? null,
      workbenchUrl: buildWorkbenchUrl(session),
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
    };
  }

  function detail(session) {
    return {
      ...summary(session),
      timeline: Array.isArray(session.timeline) ? session.timeline : [],
    };
  }

  let ctxRef = options.ctx ?? null;
  const isPluginEnabled = () => Boolean(baseEnabled()) && (typeof ctxRef?.enabled === 'function' ? Boolean(ctxRef.enabled()) : true);
  const emitEventFn = (eventName, payload) => {
    const fn = ctxRef?.emitEvent ?? options.emitEvent;
    if (typeof fn === 'function') {
      try {
        fn(eventName, payload);
      } catch {}
    }
  };
  const terminalManager = createWorktreeTerminalManager({ emitEvent: emitEventFn });

  async function refreshSessionDiffSummary(session, { maxBytes } = {}) {
    const diff = await collectGitDiff(session.cwd, {
      ...(maxBytes ? { maxBytes } : {}),
    });
    if (diff?.stats) {
      session.diffSummary = { ...diff.stats };
    } else if (Array.isArray(diff?.files)) {
      session.diffSummary = {
        files: diff.files.length,
        additions: diff.files.reduce((acc, f) => acc + (Number(f.additions) || 0), 0),
        deletions: diff.files.reduce((acc, f) => acc + (Number(f.deletions) || 0), 0),
      };
    }
    if (diff?.repoDir && !session.repoDir) {
      session.repoDir = diff.repoDir;
      session.repoName = diff.repoName || path.basename(diff.repoDir);
    }
    return diff;
  }

  const namespace = createHash('sha256')
    .update(`${config.address ?? config.server ?? 'local'}\0${config.deviceId ?? 'default'}`)
    .digest('hex');
  const storeDir = path.join(profile, 'coding-agents', namespace);
  const storeFile = path.join(storeDir, 'sessions.json');
  const worktreeBaseDir = path.join(profile, 'coding-agents', namespace, 'worktrees');

  const sessions = new Map();
  const adapters = new Map();
  const waiters = new Map();
  const pendingApprovals = new Map();
  const pendingInputs = new Map();
  const batchers = new Map();
  const turnRuns = new Map();

  let cachedEngines = null;
  let loadedPromise = null;
  let writeChain = Promise.resolve();
  let closed = false;

  const finders = {
    antigravity: options.findAntigravity ?? options.finders?.antigravity ?? findAntigravity,
    claude: options.findClaude ?? options.finders?.claude ?? findClaude,
    codex: options.findCodex ?? options.finders?.codex ?? findCodex,
  };

  async function detectAllEngines({ refresh = false } = {}) {
    if (cachedEngines && !refresh) return cachedEngines;

    const overrides = options.engines ?? {};
    const [rawAgy, rawClaude, rawCodex] = await Promise.all([
      overrides.antigravity?.executable
        ? Promise.resolve({
            id: 'antigravity',
            name: ANTIGRAVITY_APP.name,
            bundleId: ANTIGRAVITY_APP.bundleId,
            available: true,
            executable: overrides.antigravity.executable,
          })
        : detectAntigravity({ env, home, platform, findExecutable: finders.antigravity }),
      overrides.claude?.executable
        ? Promise.resolve({
            id: 'claude',
            name: CLAUDE_APP.name,
            bundleId: CLAUDE_APP.bundleId,
            available: true,
            executable: overrides.claude.executable,
          })
        : detectClaude({ env, home, platform, findExecutable: finders.claude }),
      overrides.codex?.executable
        ? Promise.resolve({
            id: 'codex',
            name: CODEX_APP.name,
            bundleId: CODEX_APP.bundleId,
            available: true,
            executable: overrides.codex.executable,
          })
        : detectCodex({ env, home, platform, findExecutable: finders.codex }),
    ]);

    const prev = cachedEngines ?? {};
    const skipCliProbe = options.discoverModels === false;
    const [agyModels, claudeModels, codexModels, cliTools] = await Promise.all([
      Array.isArray(overrides.antigravity?.models)
        ? Promise.resolve({ models: overrides.antigravity.models, defaultModel: overrides.antigravity.defaultModel || '' })
        : (skipCliProbe || overrides.antigravity?.executable || !rawAgy.available
            ? Promise.resolve({ models: prev.antigravity?.models ?? [], defaultModel: prev.antigravity?.defaultModel ?? '' })
            : discoverAntigravityModels({ executable: rawAgy.executable, env, force: refresh })),
      Array.isArray(overrides.claude?.models)
        ? Promise.resolve({ models: overrides.claude.models, defaultModel: overrides.claude.defaultModel || '' })
        : (skipCliProbe
            ? Promise.resolve({ models: prev.claude?.models ?? [], defaultModel: prev.claude?.defaultModel ?? '' })
            : discoverClaudeModels({ home, env })),
      Array.isArray(overrides.codex?.models)
        ? Promise.resolve({ models: overrides.codex.models, defaultModel: overrides.codex.defaultModel || '' })
        : (skipCliProbe
            ? Promise.resolve({ models: prev.codex?.models ?? [], defaultModel: prev.codex?.defaultModel ?? '' })
            : discoverCodexModels({ home, env })),
      skipCliProbe && prev.antigravity?.tools
        ? Promise.resolve({
            antigravity: prev.antigravity.tools,
            claude: prev.claude?.tools,
            codex: prev.codex?.tools,
          })
        : discoverAllCliTools({ home, env }).catch(() => ({})),
    ]);

    const antigravity = {
      ...rawAgy,
      models: agyModels.models,
      ...(agyModels.defaultModel ? { defaultModel: agyModels.defaultModel } : {}),
      tools: overrides.antigravity?.tools ?? cliTools.antigravity ?? prev.antigravity?.tools,
    };
    const claude = {
      ...rawClaude,
      models: claudeModels.models,
      ...(claudeModels.defaultModel ? { defaultModel: claudeModels.defaultModel } : {}),
      tools: overrides.claude?.tools ?? cliTools.claude ?? prev.claude?.tools,
    };
    const codex = {
      ...rawCodex,
      models: codexModels.models,
      ...(codexModels.defaultModel ? { defaultModel: codexModels.defaultModel } : {}),
      ...(codexModels.defaultEffort ? { defaultEffort: codexModels.defaultEffort } : {}),
      tools: overrides.codex?.tools ?? cliTools.codex ?? prev.codex?.tools,
    };

    cachedEngines = { antigravity, claude, codex };
    if (refresh) emitEventFn('engines.updated', cachedEngines);
    return cachedEngines;
  }

  async function ensureLoaded() {
    if (loadedPromise) return loadedPromise;
    loadedPromise = (async () => {
      await mkdir(storeDir, { recursive: true, mode: 0o700 });
      try {
        const raw = JSON.parse(await readFile(storeFile, 'utf8'));
        for (const item of raw?.sessions ?? []) {
          if (!item || !text(item.id) || !VALID_ENGINES.has(item.engine) || !text(item.cwd)) continue;
          if (ACTIVE_STATES.has(item.status)) {
            item.status = 'interrupted';
            item.error = item.error || 'Desktop session ended. Send a prompt to resume.';
          }
          delete item.pendingApproval;
          delete item.pendingInput;
          item.timeline = Array.isArray(item.timeline) ? item.timeline.slice(-MAX_TIMELINE_EVENTS) : [];
          sessions.set(item.id, item);
        }
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }
    })();
    return loadedPromise;
  }

  function persist() {
    const snapshot = JSON.stringify({
      version: 1,
      sessions: [...sessions.values()],
    });
    writeChain = writeChain.catch(() => {}).then(async () => {
      await mkdir(storeDir, { recursive: true, mode: 0o700 });
      await writeFile(`${storeFile}.tmp`, snapshot, { mode: 0o600 });
      await rename(`${storeFile}.tmp`, storeFile);
    });
    return writeChain;
  }

  function wakeWaiters(sessionId) {
    for (const wake of waiters.get(sessionId) ?? []) wake();
  }

  function appendTimeline(session, entry) {
    session.timeline.push({
      id: entry.id || randomUUID(),
      timestamp: entry.timestamp || new Date().toISOString(),
      ...entry,
    });
    if (session.timeline.length > MAX_TIMELINE_EVENTS) {
      session.timeline.splice(0, session.timeline.length - MAX_TIMELINE_EVENTS);
    }
  }

  function upsertTimelineToolCall(session, event) {
    const toolId = event.id;
    if (toolId) {
      for (let i = session.timeline.length - 1; i >= 0; i -= 1) {
        const existing = session.timeline[i];
        if (existing.type === 'tool_call' && existing.toolCallId === toolId) {
          existing.status = event.status ?? existing.status;
          if (event.name) existing.name = event.name;
          if (event.title) existing.title = event.title;
          if (event.input !== undefined) existing.input = event.input;
          if (event.output !== undefined) existing.output = event.output;
          if (event.exitCode !== undefined) existing.exitCode = event.exitCode;
          existing.timestamp = new Date().toISOString();
          return;
        }
      }
    }
    appendTimeline(session, {
      type: 'tool_call',
      toolCallId: toolId,
      name: event.name ?? 'tool',
      title: event.title ?? event.name ?? 'Tool call',
      status: event.status ?? 'running',
      input: event.input,
      output: event.output,
      exitCode: event.exitCode,
    });
  }

  function flushBatch(sessionId) {
    const batch = batchers.get(sessionId);
    if (!batch) return;
    if (batch.timer) {
      clearTimeout(batch.timer);
      batch.timer = null;
    }
    if (!batch.type || !batch.text) {
      batch.type = null;
      batch.text = '';
      return;
    }
    const delta = { type: batch.type, text: batch.text };
    batch.type = null;
    batch.text = '';
    const session = sessions.get(sessionId);
    if (session) {
      emitEventFn('session.updated', { session: summary(session), delta });
    }
  }

  function clearBatch(sessionId) {
    const batch = batchers.get(sessionId);
    if (!batch) return;
    if (batch.timer) clearTimeout(batch.timer);
    batchers.delete(sessionId);
  }

  function queueDelta(session, deltaType, chunk) {
    if (!chunk) return;
    let batch = batchers.get(session.id);
    if (!batch) {
      batch = { type: null, text: '', timer: null };
      batchers.set(session.id, batch);
    }
    if (batch.type && batch.type !== deltaType) {
      flushBatch(session.id);
    }
    batch.type = deltaType;
    batch.text += chunk;
    if (!batch.timer) {
      batch.timer = setTimeout(() => {
        flushBatch(session.id);
      }, DELTA_BATCH_MS);
      batch.timer.unref?.();
    }
  }

  function notifyImmediate(session, delta) {
    flushBatch(session.id);
    session.updatedAt = new Date().toISOString();
    wakeWaiters(session.id);
    void persist().catch(() => {});
    emitEventFn('session.updated', { session: summary(session), delta });
    emitEventFn('status.changed', {});
  }

  function updateStreamingMessage(session, roleType, textChunk) {
    const last = session.timeline[session.timeline.length - 1];
    if (last && last.type === roleType && last.streaming) {
      last.text = `${last.text ?? ''}${textChunk}`;
      last.timestamp = new Date().toISOString();
    } else {
      appendTimeline(session, {
        type: roleType,
        text: textChunk,
        streaming: true,
      });
    }
  }

  function finalizeStreamingEntry(session, roleType, fullText) {
    for (let i = session.timeline.length - 1; i >= 0; i -= 1) {
      const item = session.timeline[i];
      if (item.type === roleType && item.streaming) {
        item.streaming = false;
        if (fullText) item.text = fullText;
        item.timestamp = new Date().toISOString();
        return true;
      }
      if (item.type === 'turn_started') break;
    }
    return false;
  }

  async function buildAdapter(session) {
    const existing = adapters.get(session.id);
    if (existing && existing.engine === session.engine) return existing;
    if (existing) {
      await existing.close().catch(() => {});
      adapters.delete(session.id);
    }

    const engines = await detectAllEngines();
    const info = engines[session.engine];
    const override = options.engines?.[session.engine] ?? {};
    const executable = override.executable ?? info?.executable;
    if (!executable) {
      throw new Error(`${ENGINE_APPS[session.engine].name} CLI is not available on this computer`);
    }

    const handleAdapterEvent = event => {
      if (!sessions.has(session.id)) return;
      if (event.externalSessionId) {
        session.externalSessionId = event.externalSessionId;
      }

      if (event.type === 'models_discovered' && event.engine && cachedEngines?.[event.engine]) {
        const cur = cachedEngines[event.engine];
        if (Array.isArray(event.models) && event.models.length > 0) {
          cur.models = event.models;
        }
        if (event.currentModelId) {
          cur.defaultModel = event.currentModelId;
        }
        emitEventFn('engines.updated', cachedEngines);
        return;
      }

      if (event.type === 'commands_discovered' && event.engine && cachedEngines?.[event.engine]) {
        const cur = cachedEngines[event.engine];
        const prevTools = cur.tools && typeof cur.tools === 'object' ? cur.tools : {};
        const nextCmds = Array.isArray(event.commands) && event.commands.length > 0
          ? event.commands
          : (prevTools.commands ?? []);
        const nextMcps = Array.isArray(event.mcpServers) && event.mcpServers.length > 0
          ? event.mcpServers
          : (prevTools.mcpServers ?? []);
        cur.tools = {
          ...prevTools,
          commands: nextCmds,
          mcpServers: nextMcps,
        };
        emitEventFn('engines.updated', cachedEngines);
        return;
      }

      if (event.type === 'turn_started') {
        session.status = 'running';
        session.error = null;
        appendTimeline(session, { type: 'turn_started', turnId: event.turnId });
        notifyImmediate(session, event);
        return;
      }

      if (event.type === 'text_delta') {
        const chunk = String(event.text ?? '');
        if (!chunk) return;
        session.lastText = `${session.lastText ?? ''}${chunk}`.slice(-48000);
        updateStreamingMessage(session, 'assistant_message', chunk);
        session.updatedAt = new Date().toISOString();
        queueDelta(session, 'text_delta', chunk);
        return;
      }

      if (event.type === 'thought_delta') {
        const chunk = String(event.text ?? '');
        if (!chunk) return;
        updateStreamingMessage(session, 'thought', chunk);
        session.updatedAt = new Date().toISOString();
        queueDelta(session, 'thought_delta', chunk);
        return;
      }

      if (event.type === 'assistant_message') {
        const msgText = String(event.text ?? '');
        if (msgText) session.lastText = msgText.slice(-48000);
        if (!finalizeStreamingEntry(session, 'assistant_message', msgText)) {
          appendTimeline(session, { type: 'assistant_message', text: msgText, phase: event.phase });
        }
        notifyImmediate(session, { type: 'assistant_message', text: msgText });
        return;
      }

      if (event.type === 'thought') {
        const thoughtText = String(event.text ?? '');
        if (!finalizeStreamingEntry(session, 'thought', thoughtText)) {
          appendTimeline(session, { type: 'thought', text: thoughtText });
        }
        notifyImmediate(session, { type: 'thought', text: thoughtText });
        return;
      }

      if (event.type === 'tool_call') {
        upsertTimelineToolCall(session, event);
        notifyImmediate(session, event);
        return;
      }

      if (event.type === 'file_change') {
        appendTimeline(session, { type: 'file_change', status: event.status, changes: event.changes ?? [] });
        notifyImmediate(session, event);
        return;
      }

      if (event.type === 'error') {
        session.error = event.message ?? 'Coding agent error';
        appendTimeline(session, { type: 'error', message: session.error });
        notifyImmediate(session, { type: 'error', message: session.error });
        return;
      }

      if (event.type === 'turn_completed') {
        finalizeStreamingEntry(session, 'assistant_message', event.text);
        finalizeStreamingEntry(session, 'thought');
        if (event.text) session.lastText = String(event.text).slice(-48000);
        session.status = event.status === 'completed'
          ? 'completed'
          : (event.status === 'interrupted' ? 'interrupted' : 'failed');
        if (event.error) session.error = event.error;
        delete session.pendingApproval;
        delete session.pendingInput;
        appendTimeline(session, {
          type: 'turn_completed',
          status: session.status,
          error: session.error ?? null,
        });
        notifyImmediate(session, { type: 'turn_completed', status: session.status, error: session.error ?? null });
      }
    };

    const handleApprovalRequest = req => {
      if (closed || !sessions.has(session.id)) return Promise.resolve('deny');
      const approval = {
        id: String(req.id || randomUUID()),
        kind: req.kind ?? 'permission',
        title: req.title ?? 'Approve action',
        detail: req.detail ?? '',
        ...(req.command ? { command: req.command } : {}),
        ...(req.cwd ? { cwd: req.cwd } : {}),
        ...(req.filePath ? { filePath: req.filePath } : {}),
        ...(req.rawInput && typeof req.rawInput === 'object' ? { rawInput: req.rawInput } : {}),
        options: req.options ?? null,
      };
      session.status = 'needs_approval';
      session.pendingApproval = approval;
      appendTimeline(session, {
        type: 'approval_requested',
        requestId: approval.id,
        kind: approval.kind,
        title: approval.title,
        detail: approval.detail,
        ...(approval.command ? { command: approval.command } : {}),
        ...(approval.filePath ? { filePath: approval.filePath } : {}),
      });
      notifyImmediate(session, { type: 'approval_requested', approval });

      return new Promise(resolve => {
        pendingApprovals.set(session.id, {
          id: approval.id,
          resolve,
        });
      });
    };

    const handleInputRequest = (questions, rawParams) => {
      if (closed || !sessions.has(session.id)) return Promise.resolve({});
      const inputReq = {
        id: randomUUID(),
        questions: Array.isArray(questions) ? questions : [],
        rawParams,
      };
      session.status = 'needs_input';
      session.pendingInput = inputReq;
      appendTimeline(session, {
        type: 'input_requested',
        requestId: inputReq.id,
        questions: inputReq.questions,
      });
      notifyImmediate(session, { type: 'input_requested', input: inputReq });

      return new Promise(resolve => {
        pendingInputs.set(session.id, {
          id: inputReq.id,
          resolve,
        });
      });
    };

    const factoryOverride = options.adapterFactories?.[session.engine];
    let adapter;
    if (typeof factoryOverride === 'function') {
      adapter = factoryOverride({
        executable,
        cwd: session.cwd,
        permissionMode: session.permissionMode,
        model: session.model,
        onEvent: handleAdapterEvent,
        onApprovalRequest: handleApprovalRequest,
        onInputRequest: handleInputRequest,
      });
    } else if (session.engine === 'codex') {
      adapter = createCodexSessionAdapter({
        executable,
        cwd: session.cwd,
        permissionMode: session.permissionMode,
        model: session.model,
        effort: session.effort,
        onEvent: handleAdapterEvent,
        onApprovalRequest: handleApprovalRequest,
        onInputRequest: handleInputRequest,
        processFactory: override.processFactory,
        env,
      });
    } else if (session.engine === 'claude') {
      adapter = createClaudeSessionAdapter({
        executable,
        cwd: session.cwd,
        permissionMode: session.permissionMode,
        model: session.model,
        effort: session.effort,
        onEvent: handleAdapterEvent,
        onApprovalRequest: handleApprovalRequest,
        spawnImpl: override.spawnImpl,
        env,
      });
    } else {
      adapter = createAntigravitySessionAdapter({
        executable,
        cwd: session.cwd,
        permissionMode: session.permissionMode,
        model: session.model,
        onEvent: handleAdapterEvent,
        onApprovalRequest: handleApprovalRequest,
        spawnImpl: override.spawnImpl,
        env,
      });
    }

    adapters.set(session.id, adapter);
    return adapter;
  }

  function settlePendingPrompts(sessionId, approvalValue = 'deny', inputValue = {}) {
    const approval = pendingApprovals.get(sessionId);
    if (approval) {
      pendingApprovals.delete(sessionId);
      approval.resolve(approvalValue);
    }
    const input = pendingInputs.get(sessionId);
    if (input) {
      pendingInputs.delete(sessionId);
      input.resolve(inputValue);
    }
  }

  async function resolveDefaultEngine(requestedEngine) {
    if (requestedEngine !== undefined) {
      if (!VALID_ENGINES.has(requestedEngine)) {
        throw new Error(`Unsupported coding engine: ${requestedEngine}`);
      }
      return requestedEngine;
    }
    const engines = await detectAllEngines();
    for (const id of ['claude', 'codex', 'antigravity']) {
      if (engines[id]?.available) return id;
    }
    return 'codex';
  }

  async function waitForSessionChange(session, ms, signal) {
    if ((session.status !== 'starting' && session.status !== 'running') || !ms) return;
    await new Promise((resolve, reject) => {
      const set = waiters.get(session.id) ?? new Set();
      waiters.set(session.id, set);
      const cleanup = () => {
        clearTimeout(timer);
        set.delete(done);
        signal?.removeEventListener('abort', onAbort);
        if (!set.size) waiters.delete(session.id);
      };
      const done = () => {
        cleanup();
        resolve();
      };
      const onAbort = () => {
        cleanup();
        reject(new Error('Status wait cancelled'));
      };
      const timer = setTimeout(done, ms);
      timer.unref?.();
      set.add(done);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
  }

  async function startTurn(session, promptText, { engine, permissionMode, model, effort } = {}) {
    if (closed || !isPluginEnabled()) throw new Error('Coding agents plugin is disabled');
    if (!text(promptText)) throw new Error('A prompt is required');
    if (ACTIVE_STATES.has(session.status)) {
      throw new Error('Session already has an active turn; wait or cancel first');
    }

    if (engine && engine !== session.engine) {
      if (!VALID_ENGINES.has(engine)) {
        throw new Error(`Unsupported coding engine: ${engine}`);
      }
      const oldAdapter = adapters.get(session.id);
      if (oldAdapter) {
        adapters.delete(session.id);
        await oldAdapter.close().catch(() => {});
      }
      session.engine = engine;
      session.externalSessionId = null;
      appendTimeline(session, {
        type: 'system',
        text: `Switched engine to ${engine}`,
      });
    }

    if (permissionMode !== undefined) {
      session.permissionMode = normalizePermissionMode(permissionMode);
    }
    if (model !== undefined) {
      session.model = model || null;
    }
    if (effort !== undefined) {
      session.effort = text(effort) ? effort.trim().toLowerCase() : null;
    }

    session.status = 'starting';
    session.error = null;
    session.lastText = '';
    appendTimeline(session, { type: 'user_message', text: promptText });
    notifyImmediate(session, { type: 'user_message', text: promptText });

    const adapter = await buildAdapter(session);
    const runPromise = (async () => {
      try {
        const result = await adapter.send(promptText, {
          externalSessionId: session.externalSessionId,
          permissionMode: session.permissionMode,
          model: session.model,
          ...(session.effort ? { effort: session.effort } : {}),
        });
        if (result?.externalSessionId) {
          session.externalSessionId = result.externalSessionId;
        }
        if (ACTIVE_STATES.has(session.status)) {
          session.status = result?.status === 'completed'
            ? 'completed'
            : (result?.status === 'interrupted' ? 'interrupted' : 'failed');
          if (result?.error) session.error = result.error;
          if (result?.text) session.lastText = String(result.text).slice(-48000);
          notifyImmediate(session, { type: 'turn_completed', status: session.status, error: session.error ?? null });
        }
        void refreshSessionDiffSummary(session)
          .then(() => {
            if (sessions.has(session.id)) {
              emitEventFn('session.updated', { session: summary(session), delta: { type: 'diff_summary' } });
            }
          })
          .catch(() => {});
      } catch (err) {
        if (ACTIVE_STATES.has(session.status)) {
          session.status = 'failed';
          session.error = err.message;
          appendTimeline(session, { type: 'error', message: err.message });
          notifyImmediate(session, { type: 'error', message: err.message });
        }
      } finally {
        if (turnRuns.get(session.id) === runPromise) {
          turnRuns.delete(session.id);
        }
      }
    })();

    turnRuns.set(session.id, runPromise);
    void runPromise.catch(() => {});
  }

  async function createSession(args = {}, conversationId = null) {
    const engine = await resolveDefaultEngine(args.engine);
    const id = randomUUID();
    let cwd;
    let worktree = null;

    let repoDir = null;
    if (args.cwd !== undefined) {
      const validated = await validateProjectDir(args.cwd);
      const wantsWorktree = Boolean(args.worktree ?? args.useWorktree);
      if (wantsWorktree) {
        worktree = await createWorktree({
          repoDir: validated,
          baseDir: worktreeBaseDir,
          sessionId: id,
          branch: args.branch,
        });
        cwd = worktree.path;
        repoDir = worktree.repoDir;
      } else {
        cwd = validated;
        repoDir = await getRepoRoot(cwd);
      }
    } else {
      cwd = path.join(root, id);
      await mkdir(cwd, { recursive: true, mode: 0o700 });
    }

    const now = new Date().toISOString();
    const resolvedRepoDir = repoDir || cwd;
    const session = {
      id,
      conversationId,
      title: text(args.title) ? args.title.trim() : `${ENGINE_APPS[engine].name} session`,
      engine,
      cwd,
      repoDir: resolvedRepoDir,
      repoName: path.basename(resolvedRepoDir),
      worktree,
      diffSummary: null,
      permissionMode: normalizePermissionMode(args.permissionMode),
      model: text(args.model) ? args.model.trim() : null,
      effort: text(args.effort) ? args.effort.trim().toLowerCase() : null,
      status: 'idle',
      externalSessionId: null,
      error: null,
      lastText: '',
      timeline: [],
      createdAt: now,
      updatedAt: now,
    };

    sessions.set(id, session);
    notifyImmediate(session, { type: 'created' });

    if (text(args.prompt)) {
      await startTurn(session, args.prompt, {
        permissionMode: session.permissionMode,
        model: session.model,
        effort: session.effort,
      });
    }

    return session;
  }

  async function approveSession(session, args = {}) {
    if (session.status === 'needs_input' && pendingInputs.has(session.id)) {
      const pending = pendingInputs.get(session.id);
      if (args.requestId && args.requestId !== pending.id) {
        throw new Error('Pending input request ID mismatch');
      }
      pendingInputs.delete(session.id);
      delete session.pendingInput;
      session.status = 'running';
      appendTimeline(session, { type: 'input_resolved', requestId: pending.id });
      notifyImmediate(session, { type: 'input_resolved' });
      pending.resolve(args.answers ?? {});
      return session;
    }

    const pending = pendingApprovals.get(session.id);
    if (!pending) {
      throw new Error('Session has no pending approval request');
    }
    if (args.requestId && args.requestId !== pending.id) {
      throw new Error('Pending approval request ID mismatch');
    }

    const decision = args.decision === 'allow_session' || args.decision === 'allow'
      ? args.decision
      : (args.optionId ? 'allow' : 'deny');

    pendingApprovals.delete(session.id);
    delete session.pendingApproval;
    session.status = 'running';
    appendTimeline(session, {
      type: 'approval_resolved',
      requestId: pending.id,
      decision,
      optionId: args.optionId ?? null,
    });
    notifyImmediate(session, { type: 'approval_resolved', decision });
    pending.resolve(args.optionId ? { decision, optionId: args.optionId } : decision);
    return session;
  }

  async function cancelSession(session) {
    settlePendingPrompts(session.id, 'deny', {});
    delete session.pendingApproval;
    delete session.pendingInput;
    const adapter = adapters.get(session.id);
    if (adapter) {
      await adapter.cancel().catch(() => {});
    }
    if (ACTIVE_STATES.has(session.status)) {
      session.status = 'interrupted';
      appendTimeline(session, { type: 'turn_completed', status: 'interrupted' });
      notifyImmediate(session, { type: 'turn_completed', status: 'interrupted' });
    }
    return session;
  }

  async function deleteSession(session, { removeWorktreeOnDelete = true } = {}) {
    await cancelSession(session);
    await terminalManager.closeSession(session.id).catch(() => {});
    const adapter = adapters.get(session.id);
    if (adapter) {
      adapters.delete(session.id);
      await adapter.close().catch(() => {});
    }
    clearBatch(session.id);

    if (removeWorktreeOnDelete && session.worktree?.enabled && session.worktree.repoDir && session.worktree.path) {
      await removeWorktree({
        repoDir: session.worktree.repoDir,
        worktreePath: session.worktree.path,
      }).catch(() => {});
    }

    sessions.delete(session.id);
    wakeWaiters(session.id);
    await persist().catch(() => {});
    emitEventFn('session.updated', { session: { id: session.id, deleted: true }, delta: { type: 'deleted' } });
    emitEventFn('status.changed', {});
    return { deleted: true, sessionId: session.id };
  }

  function getSessionOrThrow(sessionId, conversationId = null) {
    if (!text(sessionId)) throw new Error('sessionId is required');
    const session = sessions.get(sessionId);
    if (!session) throw new Error('Coding session not found');
    if (conversationId !== null && session.conversationId !== conversationId) {
      throw new Error('Coding session not found for this Bot');
    }
    return session;
  }

  async function checkEngineAuthorization(request, engine) {
    const app = ENGINE_APPS[engine];
    if (!app) throw new Error(`Unsupported coding engine: ${engine}`);
    const decision = await decideLocalUse({
      approvalId: request.approvalId,
      serverAuthoritative: request.authorizedApp === app.bundleId,
      authorization: { kind: request.authorizedApp === app.bundleId ? 'approval' : 'none' },
      describes: { action: 'use-app', target: app.bundleId, recipient: app.bundleId },
    });
    if (decision.kind === 'ask') return { ask: app };
    if (decision.kind !== 'allow') throw new Error(`${app.name} access declined`);
    return { allowed: true };
  }

  async function initPlugin(ctx) {
    closed = false;
    ctxRef = ctx ?? ctxRef;
    await ensureLoaded();
    const engines = await detectAllEngines();
    return { descriptor: PLUGIN_DESCRIPTOR, engines };
  }

  async function runPluginAction(actionId, args = {}) {
    await ensureLoaded();
    if (actionId === 'refresh-engines') {
      const engines = await detectAllEngines({ refresh: true });
      return { engines };
    }
    throw new Error(`Unknown plugin action: ${actionId}`);
  }

  return {
    ...PLUGIN_DESCRIPTOR,
    descriptor: PLUGIN_DESCRIPTOR,
    tools: codingAgentTools,

    init: initPlugin,
    start: initPlugin,

    getTools() {
      return [...codingAgentTools];
    },

    getStatus() {
      const engines = cachedEngines ?? {};
      const detectedCount = Object.values(engines).filter(item => item?.available).length;
      let activeSessionCount = 0;
      let needsApprovalCount = 0;
      for (const s of sessions.values()) {
        if (s.status === 'running') activeSessionCount += 1;
        else if (s.status === 'needs_approval') {
          activeSessionCount += 1;
          needsApprovalCount += 1;
        }
      }
      return {
        available: !closed && isPluginEnabled(),
        stage: 'ready',
        toolCount: codingAgentTools.length,
        detectedCount,
        engines,
        sessionCount: sessions.size,
        activeSessionCount,
        needsApprovalCount,
      };
    },

    handleAction: runPluginAction,
    runAction: runPluginAction,

    async handleCommand(command, args = {}) {
      await ensureLoaded();
      if (closed) throw new Error('Coding agents plugin is closed');

      if (command === 'engines' || command === 'engines.list') {
        const engines = await detectAllEngines({ refresh: Boolean(args?.refresh) });
        return { engines };
      }
      if (command === 'models.list') {
        const engines = await detectAllEngines({ refresh: Boolean(args?.refresh) });
        const modelsByEngine = {};
        for (const [k, eng] of Object.entries(engines)) {
          modelsByEngine[k] = {
            models: Array.isArray(eng?.models) ? eng.models : [],
            defaultModel: eng?.defaultModel ?? '',
            ...(eng?.defaultEffort ? { defaultEffort: eng.defaultEffort } : {}),
            ...(eng?.tools ? { tools: eng.tools } : {}),
          };
        }
        return { engines, modelsByEngine };
      }
      if (command === 'tools.list') {
        const session = text(args?.sessionId) ? sessions.get(args.sessionId) : null;
        const targetCwd = text(args?.cwd) ? args.cwd.trim() : (session?.cwd || '');
        const reqEng = text(args?.engine) ? args.engine.trim().toLowerCase() : (session?.engine || '');
        if (reqEng && VALID_ENGINES.has(reqEng)) {
          const tools = await discoverCliTools({ engine: reqEng, home, cwd: targetCwd, env });
          if (cachedEngines?.[reqEng]) {
            cachedEngines[reqEng].tools = tools;
          }
          return { engine: reqEng, cwd: targetCwd, tools };
        }
        const toolsByEngine = await discoverAllCliTools({ home, cwd: targetCwd, env });
        return { cwd: targetCwd, toolsByEngine };
      }
      if (command === 'sessions.list') {
        let list = [...sessions.values()];
        if (text(args?.engine)) list = list.filter(s => s.engine === args.engine);
        if (text(args?.status)) list = list.filter(s => s.status === args.status);
        return { sessions: list.map(summary) };
      }
      if (command === 'sessions.get') {
        const session = getSessionOrThrow(args?.sessionId);
        return { session: detail(session) };
      }
      if (command === 'sessions.create') {
        const session = await createSession(args, null);
        if (args?.waitMs) {
          await waitForSessionChange(session, Math.min(25000, Math.max(0, Number(args.waitMs) || 0)));
        }
        return { session: detail(session) };
      }
      if (command === 'sessions.send') {
        const session = getSessionOrThrow(args?.sessionId);
        await startTurn(session, args?.prompt, {
          engine: args?.engine,
          permissionMode: args?.permissionMode,
          model: args?.model,
          effort: args?.effort,
        });
        if (args?.waitMs) {
          await waitForSessionChange(session, Math.min(25000, Math.max(0, Number(args.waitMs) || 0)));
        }
        return { session: detail(session) };
      }
      if (command === 'sessions.approve' || command === 'sessions.answer') {
        const session = getSessionOrThrow(args?.sessionId);
        const normalizedArgs = command === 'sessions.answer' && args?.questionId && !args?.answers
          ? { ...args, answers: { [args.questionId]: [String(args.answer ?? '')] } }
          : args;
        await approveSession(session, normalizedArgs);
        return { session: detail(session) };
      }
      if (command === 'sessions.cancel' || command === 'sessions.interrupt') {
        const session = getSessionOrThrow(args?.sessionId);
        await cancelSession(session);
        return { session: detail(session) };
      }
      if (command === 'sessions.diff') {
        const session = getSessionOrThrow(args?.sessionId);
        const diff = await refreshSessionDiffSummary(session, {
          ...(args?.maxBytes ? { maxBytes: Number(args.maxBytes) } : {}),
        });
        return { sessionId: session.id, ...diff };
      }
      if (command === 'repos.list') {
        const seedDirs = [];
        for (const s of sessions.values()) {
          if (s.repoDir) seedDirs.push(s.repoDir);
          else if (s.worktree?.repoDir) seedDirs.push(s.worktree.repoDir);
          else if (s.cwd) seedDirs.push(s.cwd);
        }
        const repos = await discoverRepos({ seedDirs, home });
        return { repos };
      }
      if (command === 'git.stage') {
        const session = getSessionOrThrow(args?.sessionId);
        const result = await gitStage({ cwd: session.cwd, paths: args?.paths });
        const diff = await refreshSessionDiffSummary(session);
        emitEventFn('session.updated', { session: summary(session), delta: { type: 'diff_summary' } });
        return { ...result, sessionId: session.id, diff };
      }
      if (command === 'git.unstage') {
        const session = getSessionOrThrow(args?.sessionId);
        const result = await gitUnstage({ cwd: session.cwd, paths: args?.paths });
        const diff = await refreshSessionDiffSummary(session);
        emitEventFn('session.updated', { session: summary(session), delta: { type: 'diff_summary' } });
        return { ...result, sessionId: session.id, diff };
      }
      if (command === 'git.discard') {
        const session = getSessionOrThrow(args?.sessionId);
        const result = await gitDiscard({ cwd: session.cwd, filePath: args?.filePath ?? args?.path });
        const diff = await refreshSessionDiffSummary(session);
        emitEventFn('session.updated', { session: summary(session), delta: { type: 'diff_summary' } });
        return { ...result, sessionId: session.id, diff };
      }
      if (command === 'git.commit') {
        const session = getSessionOrThrow(args?.sessionId);
        const result = await gitCommit({
          cwd: session.cwd,
          message: args?.message,
          stageAll: Boolean(args?.stageAll),
        });
        const diff = await refreshSessionDiffSummary(session);
        emitEventFn('session.updated', { session: summary(session), delta: { type: 'diff_summary' } });
        return { ...result, sessionId: session.id, diff };
      }
      if (command === 'git.push') {
        const session = getSessionOrThrow(args?.sessionId);
        const result = await gitPush({ cwd: session.cwd, setUpstream: args?.setUpstream !== false });
        const diff = await refreshSessionDiffSummary(session);
        return { ...result, sessionId: session.id, diff };
      }
      if (command === 'git.log') {
        const session = getSessionOrThrow(args?.sessionId);
        const commits = await gitLog({ cwd: session.cwd, limit: args?.limit });
        return { sessionId: session.id, commits };
      }
      if (command === 'terminal.state') {
        const session = getSessionOrThrow(args?.sessionId);
        return terminalManager.getState(session.id, { cwd: session.cwd });
      }
      if (command === 'terminal.exec') {
        const session = getSessionOrThrow(args?.sessionId);
        return terminalManager.exec(session.id, { cwd: session.cwd, command: args?.command });
      }
      if (command === 'terminal.kill') {
        const session = getSessionOrThrow(args?.sessionId);
        return terminalManager.kill(session.id);
      }
      if (command === 'terminal.clear') {
        const session = getSessionOrThrow(args?.sessionId);
        return terminalManager.clear(session.id, { cwd: session.cwd });
      }
      if (command === 'files.list') {
        const session = getSessionOrThrow(args?.sessionId);
        return listWorkspaceFiles(session.cwd, { prefix: args?.prefix, limit: args?.limit });
      }
      if (command === 'files.read') {
        const session = getSessionOrThrow(args?.sessionId);
        return readWorkspaceFile(session.cwd, args?.path ?? args?.filePath, { maxBytes: args?.maxBytes });
      }
      if (command === 'files.attach') {
        const session = getSessionOrThrow(args?.sessionId);
        const rawB64 = typeof args?.dataBase64 === 'string' ? args.dataBase64.trim() : '';
        if (!rawB64) throw new Error('dataBase64 is required');
        const cleanedB64 = rawB64.replace(/^data:[^;]+;base64,/, '');
        const buf = Buffer.from(cleanedB64, 'base64');
        if (!buf.length || buf.length > Math.floor(1.5 * 1024 * 1024)) {
          throw new Error('Attachment size must be between 1 byte and 1.5 MB');
        }
        const safeSessionId = String(session.id).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'session';
        const rawBase = path.basename(String(args?.name || 'attachment.bin'));
        const safeName = rawBase.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '').slice(0, 80) || 'attachment.bin';
        const attachDir = path.join(profile, 'attachments', safeSessionId);
        await mkdir(attachDir, { recursive: true, mode: 0o700 });
        const savedPath = path.join(attachDir, `${Date.now()}-${safeName}`);
        await writeFile(savedPath, buf, { mode: 0o600 });
        return {
          path: savedPath,
          name: safeName,
          mime: typeof args?.mime === 'string' && args.mime.trim() ? args.mime.trim().slice(0, 80) : 'application/octet-stream',
          size: buf.length,
        };
      }
      if (command === 'fs.dirs') {
        return browseDirectories({
          dir: args?.dir,
          home,
          includeHidden: Boolean(args?.includeHidden),
        });
      }
      if (command === 'external.list') {
        const limit = Math.min(80, Math.max(1, Number(args?.limit) || 40));
        const engines = await detectAllEngines();
        const engineFilter = text(args?.engine) ? String(args.engine).toLowerCase() : null;
        const [claudeList, agyList] = await Promise.all([
          !engineFilter || engineFilter === 'claude'
            ? listClaudeExternalSessions({ home, limit }).catch(() => [])
            : Promise.resolve([]),
          (!engineFilter || engineFilter === 'antigravity') && engines.antigravity?.executable
            ? listAntigravityExternalSessions({
                executable: engines.antigravity.executable,
                env,
                limit,
              }).catch(() => [])
            : Promise.resolve([]),
        ]);
        const checked = await Promise.all(
          [...claudeList, ...agyList].map(async item => ({
            item,
            exists: Boolean(item.cwd && (await pathExists(item.cwd))),
          })),
        );
        const merged = checked
          .filter(x => x.exists)
          .map(({ item }) => {
            const existing = [...sessions.values()].find(
              s => s.engine === item.engine && s.externalSessionId === item.externalSessionId,
            );
            return {
              ...item,
              alreadyImported: Boolean(existing),
              importedSessionId: existing?.id ?? null,
            };
          })
          .sort((a, b) => (Date.parse(b.updatedAt || 0) || 0) - (Date.parse(a.updatedAt || 0) || 0));
        return { sessions: merged };
      }
      if (command === 'external.import') {
        const eng = String(args?.engine ?? '').toLowerCase();
        if (eng !== 'claude' && eng !== 'antigravity') {
          throw new Error('Only claude and antigravity external sessions can be imported');
        }
        const extId = text(args?.externalSessionId) ? args.externalSessionId.trim() : '';
        if (!extId) throw new Error('externalSessionId is required');

        const existing = [...sessions.values()].find(
          s => s.engine === eng && s.externalSessionId === extId,
        );
        if (existing) {
          return { session: detail(existing), alreadyImported: true };
        }

        const validatedCwd = await validateProjectDir(args?.cwd);
        const repoDir = (await getRepoRoot(validatedCwd)) || validatedCwd;
        let timeline = [];
        if (eng === 'claude' && text(args?.filePath)) {
          timeline = await readClaudeExternalTimeline(args.filePath, { home }).catch(() => []);
        } else if (eng === 'antigravity') {
          timeline = await readAntigravityExternalTimeline(extId, { home }).catch(() => []);
        }

        const id = randomUUID();
        const now = new Date().toISOString();
        const branch = text(args?.branch) ? args.branch.trim() : null;
        const session = {
          id,
          conversationId: null,
          title: text(args?.title) ? args.title.trim() : path.basename(validatedCwd),
          engine: eng,
          cwd: validatedCwd,
          repoDir,
          repoName: path.basename(repoDir),
          worktree: branch ? { enabled: false, path: validatedCwd, branch, repoDir } : null,
          diffSummary: null,
          permissionMode: normalizePermissionMode(args?.permissionMode),
          model: null,
          status: 'idle',
          externalSessionId: extId,
          error: null,
          lastText: '',
          timeline: Array.isArray(timeline) ? timeline.slice(-MAX_TIMELINE_EVENTS) : [],
          createdAt: now,
          updatedAt: args?.updatedAt || now,
        };
        sessions.set(id, session);
        notifyImmediate(session, { type: 'created' });
        return { session: detail(session), imported: true };
      }
      if (command === 'sessions.delete') {
        const session = getSessionOrThrow(args?.sessionId);
        return deleteSession(session, { removeWorktreeOnDelete: args?.removeWorktree !== false });
      }
      throw new Error(`Unknown coding-agents command: ${command}`);
    },

    async call(request, { signal } = {}) {
      try {
        await ensureLoaded();
        if (closed || !isPluginEnabled()) throw new Error('Local coding agents execution is disabled');
        if (!text(request?.conversationId)) throw new Error('Bot identity required');
        if (!codingAgentTools.some(t => t.name === request.toolId)) {
          throw new Error(`Unknown coding tool: ${request?.toolId}`);
        }

        const args = request.arguments ?? {};
        const conversationId = request.conversationId;

        if (request.toolId === 'coding_engines') {
          const engines = await detectAllEngines({ refresh: Boolean(args.refresh) });
          return outcome({ engines });
        }

        if (request.toolId === 'coding_list') {
          let list = [...sessions.values()].filter(s => s.conversationId === conversationId);
          if (text(args.engine)) list = list.filter(s => s.engine === args.engine);
          if (text(args.status)) list = list.filter(s => s.status === args.status);
          return outcome({ sessions: list.map(summary) });
        }

        if (request.toolId === 'coding_start') {
          const engine = await resolveDefaultEngine(args.engine);
          const auth = await checkEngineAuthorization(request, engine);
          if (auth.ask) return { status: 'ask', app: auth.ask };
          signal?.throwIfAborted();
          const session = await createSession({ ...args, engine }, conversationId);
          if (args.waitMs) {
            await waitForSessionChange(session, Math.min(25000, Math.max(0, Number(args.waitMs) || 0)), signal);
          }
          return outcome({ session: detail(session) });
        }

        const session = getSessionOrThrow(args.sessionId, conversationId);
        const targetEngine = request.toolId === 'coding_send' && args.engine
          ? await resolveDefaultEngine(args.engine)
          : session.engine;
        const auth = await checkEngineAuthorization(request, targetEngine);
        if (auth.ask) return { status: 'ask', app: auth.ask };
        signal?.throwIfAborted();

        if (request.toolId === 'coding_status') {
          if (args.waitMs) {
            await waitForSessionChange(session, Math.min(25000, Math.max(0, Number(args.waitMs) || 0)), signal);
          }
          return outcome({ session: detail(session) });
        }

        if (request.toolId === 'coding_send') {
          await startTurn(session, args.prompt, {
            engine: args.engine,
            permissionMode: args.permissionMode,
            model: args.model,
          });
          if (args.waitMs) {
            await waitForSessionChange(session, Math.min(25000, Math.max(0, Number(args.waitMs) || 0)), signal);
          }
          return outcome({ session: detail(session) });
        }

        if (request.toolId === 'coding_approve') {
          await approveSession(session, args);
          return outcome({ session: detail(session) });
        }

        if (request.toolId === 'coding_diff') {
          const diff = await collectGitDiff(session.cwd, {
            ...(args.maxBytes ? { maxBytes: Number(args.maxBytes) } : {}),
          });
          return outcome({ sessionId: session.id, ...diff });
        }

        if (request.toolId === 'coding_cancel') {
          await cancelSession(session);
          return outcome({ session: detail(session) });
        }

        throw new Error(`Unhandled tool: ${request.toolId}`);
      } catch (err) {
        return { status: 'failed', error: err.message };
      }
    },

    stop() {
      for (const session of sessions.values()) {
        if (ACTIVE_STATES.has(session.status)) {
          void cancelSession(session).catch(() => {});
        }
      }
    },

    async close() {
      closed = true;
      await terminalManager.closeAll().catch(() => {});
      for (const session of sessions.values()) {
        settlePendingPrompts(session.id, 'deny', {});
        clearBatch(session.id);
      }
      for (const adapter of adapters.values()) {
        await adapter.close().catch(() => {});
      }
      adapters.clear();
      await writeChain.catch(() => {});
    },
  };
}
