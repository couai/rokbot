import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  ModelProfile,
  ModelProvider,
  ModelRoutingConfig,
  TolerantTranscriptEntry,
} from '@rokbot/protocol';
import Database from 'better-sqlite3';
import type { FetchLike } from '../src/kernel/providers/types.js';
import { createHostServer } from '../src/server/app.js';

type LiveApiFormat = 'openai' | 'anthropic' | 'openai-responses';

interface ParsedArgs {
  [key: string]: string;
}

interface WireEntry {
  idx: number;
  atMs: number;
  model: string | null;
  apiFormat: LiveApiFormat;
  benchRole: string | null;
  statusCode: number | null;
  ttftMs: number | null;
  totalMs: number | null;
  messagesCount: number;
  toolsCount: number;
  toolsDigest: string | null;
  isSidecar: boolean;
  hasBgReminder: boolean;
  hasReinf: boolean;
  promptTokens: number | null;
  cachedTokens: number | null;
  outputTokens: number | null;
  hitPct: number | null;
}

interface WireEntryInternal extends WireEntry {
  _parsePromise?: Promise<void>;
}

interface RecordedMessage {
  id: string;
  atMs: number;
  off: number;
  updatedOff: number;
  requestId: string | null;
  replyTo: string | null;
  syntheticFallback: boolean;
  streaming: boolean;
  text: string;
}

interface RecordedEvent {
  kind: string;
  id: string;
  off: number;
  role?: string;
  name?: string;
  toolCallId?: string;
  requestId?: string;
  replyTo?: string;
  clientNonce?: string;
  contextExcluded?: boolean;
  status?: string;
  isError?: boolean;
  text?: string;
}

interface JobCompletionRecord {
  jobId: string;
  status: string;
  endedOffMs: number;
  output: string;
}

interface SubagentSessionRow {
  id: string;
  status: string;
  subagent_type: string;
  background: number;
  started_at_ms: number;
  ended_at_ms: number | null;
}

interface ScenarioResult {
  ok: boolean;
  error?: string;
  metrics?: Record<string, unknown>;
  messages?: Array<{ id: string; off: number; fallback: boolean; text: string }>;
  wires?: Array<Record<string, unknown>>;
  durationMs?: number;
}

function parseArgs(argv: string[]): ParsedArgs {
  const out: ParsedArgs = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token || !token.startsWith('--')) continue;
    const eq = token.indexOf('=');
    if (eq > 2) {
      out[token.slice(2, eq)] = token.slice(eq + 1);
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      out[key] = next;
      i += 1;
    } else {
      out[key] = 'true';
    }
  }
  return out;
}

function parseBoolFlag(raw?: string): boolean {
  if (!raw) return false;
  return raw === 'true' || raw === '1' || raw === 'yes';
}

const KNOWN_SECRETS = new Set<string>();

function registerSecret(value: unknown): void {
  if (typeof value !== 'string') return;
  const trimmed = value.trim();
  if (trimmed.length >= 4) {
    KNOWN_SECRETS.add(trimmed);
  }
  if (value.length >= 4 && value !== trimmed) {
    KNOWN_SECRETS.add(value);
  }
}

function registerSecretsFromConfig(cfg: Partial<ModelRoutingConfig> | null | undefined): void {
  if (!cfg || !Array.isArray(cfg.providers)) return;
  for (const p of cfg.providers) {
    if (p && typeof p === 'object') {
      registerSecret((p as { apiKey?: unknown }).apiKey);
    }
  }
}

function redactSecrets(text: string): string {
  if (!text) return text;
  let out = text;
  for (const secret of KNOWN_SECRETS) {
    if (out.includes(secret)) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  return out;
}

function parseApiFormat(raw?: string): LiveApiFormat {
  const val = (raw ?? 'openai').trim().toLowerCase();
  if (val === 'openai' || val === 'anthropic' || val === 'openai-responses') {
    return val;
  }
  throw new Error('INVALID_API_FORMAT: expected openai | anthropic | openai-responses');
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (value && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = canonicalizeValue((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}

function computeToolsDigest(tools: unknown): string | null {
  if (!Array.isArray(tools) || tools.length === 0) return null;
  const canonical = JSON.stringify(canonicalizeValue(tools));
  return createHash('sha256').update(canonical).digest('hex');
}

function readHeaderValue(headers: RequestInit['headers'] | undefined, name: string): string | null {
  if (!headers) return null;
  const lower = name.toLowerCase();
  if (headers instanceof Headers) {
    return headers.get(name) ?? headers.get(lower);
  }
  if (Array.isArray(headers)) {
    for (const [k, v] of headers) {
      if (k.toLowerCase() === lower) return v;
    }
    return null;
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return null;
}

function detectApiFormatFromUrl(urlStr: string, fallback: LiveApiFormat): LiveApiFormat {
  if (urlStr.includes('/responses')) return 'openai-responses';
  if (urlStr.includes('/messages')) return 'anthropic';
  if (urlStr.includes('/chat/completions')) return 'openai';
  return fallback;
}

function isLlmEndpointUrl(urlStr: string): boolean {
  return (
    urlStr.includes('/chat/completions') ||
    urlStr.includes('/responses') ||
    urlStr.includes('/messages')
  );
}

interface ParsedUsage {
  promptTokens: number | null;
  cachedTokens: number | null;
  outputTokens: number | null;
}

function applyUsageObject(
  acc: ParsedUsage,
  usage: Record<string, unknown>,
  format: LiveApiFormat,
  isAnthropicEvent: boolean,
): void {
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const details =
    usage.prompt_tokens_details && typeof usage.prompt_tokens_details === 'object'
      ? (usage.prompt_tokens_details as Record<string, unknown>)
      : null;
  const inDetails =
    usage.input_tokens_details && typeof usage.input_tokens_details === 'object'
      ? (usage.input_tokens_details as Record<string, unknown>)
      : null;

  const cacheRead =
    num(usage.prompt_cache_hit_tokens) ??
    num(details?.cached_tokens) ??
    num(inDetails?.cached_tokens) ??
    num(usage.cache_read_input_tokens);
  const cacheCreate = num(usage.cache_creation_input_tokens);

  const isAnthropic =
    isAnthropicEvent ||
    format === 'anthropic' ||
    cacheCreate !== null ||
    num(usage.cache_read_input_tokens) !== null;

  const rawPrompt = num(usage.prompt_tokens);
  const rawInput = num(usage.input_tokens);
  if (isAnthropic && rawInput !== null) {
    acc.promptTokens = rawInput + (cacheRead ?? 0) + (cacheCreate ?? 0);
  } else if (rawPrompt !== null) {
    acc.promptTokens = rawPrompt;
  } else if (rawInput !== null) {
    acc.promptTokens = rawInput;
  }

  if (cacheRead !== null) {
    acc.cachedTokens = cacheRead;
  }

  const rawOut = num(usage.completion_tokens) ?? num(usage.output_tokens);
  if (rawOut !== null) {
    acc.outputTokens = rawOut;
  }
}

function parseUsagePayload(rawText: string, format: LiveApiFormat): ParsedUsage {
  const acc: ParsedUsage = { promptTokens: null, cachedTokens: null, outputTokens: null };
  let sawSseData = false;

  for (const line of rawText.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    sawSseData = true;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      const obj = JSON.parse(payload) as Record<string, unknown>;
      const type = typeof obj.type === 'string' ? obj.type : '';
      const isAnthropicEvent = type === 'message_start' || type === 'message_delta';

      const directUsage =
        obj.usage && typeof obj.usage === 'object' ? (obj.usage as Record<string, unknown>) : null;
      const responseUsage =
        obj.response &&
        typeof obj.response === 'object' &&
        (obj.response as Record<string, unknown>).usage &&
        typeof (obj.response as Record<string, unknown>).usage === 'object'
          ? ((obj.response as Record<string, unknown>).usage as Record<string, unknown>)
          : null;
      const msgUsage =
        obj.message &&
        typeof obj.message === 'object' &&
        (obj.message as Record<string, unknown>).usage &&
        typeof (obj.message as Record<string, unknown>).usage === 'object'
          ? ((obj.message as Record<string, unknown>).usage as Record<string, unknown>)
          : null;

      if (msgUsage) applyUsageObject(acc, msgUsage, format, isAnthropicEvent);
      if (responseUsage) applyUsageObject(acc, responseUsage, 'openai-responses', false);
      if (directUsage) applyUsageObject(acc, directUsage, format, isAnthropicEvent);
    } catch {
      // ignore malformed SSE JSON chunk
    }
  }

  if (!sawSseData && rawText.trim().startsWith('{')) {
    try {
      const obj = JSON.parse(rawText) as Record<string, unknown>;
      if (obj.usage && typeof obj.usage === 'object') {
        applyUsageObject(acc, obj.usage as Record<string, unknown>, format, format === 'anthropic');
      }
    } catch {
      // ignore non-JSON body
    }
  }

  return acc;
}

const CANNED_RE = /正在处理中：\s*第\s*\d+\s*步/;

function normText(s: string): string {
  return String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function containsNumber(text: string, numStr: string): boolean {
  return text.replace(/,/g, '').includes(numStr.replace(/,/g, ''));
}

function countDuplicateBubbles(msgs: readonly RecordedMessage[]): number {
  const seen = new Map<string, string>();
  let dupes = 0;
  for (const m of msgs) {
    if (m.syntheticFallback) continue;
    const n = normText(m.text);
    if (!n) continue;
    if (seen.has(n)) dupes += 1;
    else seen.set(n, m.id);
  }
  return dupes;
}

function countCannedTemplates(msgs: readonly RecordedMessage[]): number {
  return msgs.filter((m) => String(m.id ?? '').startsWith('status-') || CANNED_RE.test(m.text)).length;
}

function countSidecarsAndKickoffs(
  wires: readonly WireEntry[],
  msgs: readonly RecordedMessage[],
): {
  sidecarWireCount: number;
  syntheticFallbackCount: number;
  kickoffBubbleCount: number;
} {
  const sidecarWireCount = wires.filter((w) => w.isSidecar).length;
  const syntheticFallbackCount = msgs.filter((m) => m.syntheticFallback).length;
  const kickoffBubbleCount = msgs.filter((m) => String(m.id ?? '').startsWith('kickoff-')).length;
  return { sidecarWireCount, syntheticFallbackCount, kickoffBubbleCount };
}

function countNonSidecarToolFlips(wires: readonly WireEntry[]): number {
  let prevDigest: string | null = null;
  let flips = 0;
  for (const w of wires) {
    if (w.isSidecar || w.toolsCount === 0 || !w.toolsDigest) continue;
    if (prevDigest !== null && w.toolsDigest !== prevDigest) {
      flips += 1;
    }
    prevDigest = w.toolsDigest;
  }
  return flips;
}

function computeWireMetrics(wires: readonly WireEntry[]) {
  const nonSidecarWithPrompt = wires.filter(
    (w) =>
      !w.isSidecar &&
      typeof w.promptTokens === 'number' &&
      w.promptTokens > 0 &&
      typeof w.hitPct === 'number',
  );
  const warmWires = nonSidecarWithPrompt.slice(1);
  const avgHitPct =
    warmWires.length > 0
      ? Number((warmWires.reduce((sum, w) => sum + (w.hitPct ?? 0), 0) / warmWires.length).toFixed(1))
      : null;
  const minWarmHitPct =
    warmWires.length > 0 ? Math.min(...warmWires.map((w) => w.hitPct ?? 100)) : null;

  return {
    wireCount: wires.length,
    toolCountsSeries: wires.map((w) => w.toolsCount),
    nonSidecarToolFlips: countNonSidecarToolFlips(wires),
    avgHitPct,
    minWarmHitPct,
    totalInput: wires.reduce((s, w) => s + (w.promptTokens ?? 0), 0),
    totalCached: wires.reduce((s, w) => s + (w.cachedTokens ?? 0), 0),
  };
}

function formatWiresForOutput(wires: readonly WireEntry[]): Array<Record<string, unknown>> {
  return wires.map((w) => ({
    idx: w.idx,
    role: w.benchRole,
    tools: w.toolsCount,
    toolsDigest: w.toolsDigest ? w.toolsDigest.slice(0, 12) : null,
    sidecar: w.isSidecar,
    bgRem: w.hasBgReminder,
    hasReinf: w.hasReinf,
    in: w.promptTokens,
    cached: w.cachedTokens,
    out: w.outputTokens,
    hitPct: w.hitPct,
    ttftMs: w.ttftMs,
    totalMs: w.totalMs,
  }));
}

function isBackgroundWakeupText(text: string): boolean {
  return (
    /\[Background (?:command finished|job\b)/i.test(text) ||
    (/\bjobId=/.test(text) && /\bexitCode=/.test(text))
  );
}

function extractWakeupOutputText(text: string): string {
  const outputTailMatches = [
    ...text.matchAll(
      /Output tail:\s*\r?\n([\s\S]*?)(?=\r?\n(?:### Command \d+|Report the result|Review the settled outputs)|$)/g,
    ),
  ];
  if (outputTailMatches.length > 0) {
    return outputTailMatches.map((m) => m[1] ?? '').join('\n');
  }
  return text
    .split(/\r?\n/)
    .filter((line) => !/^\s*Command:/i.test(line))
    .join('\n');
}

function extractToolResultText(output: unknown, _toolName?: string): string {
  if (typeof output === 'string') {
    const trimmed = output.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return extractToolResultText(JSON.parse(trimmed), _toolName);
      } catch {
        return output;
      }
    }
    return output;
  }
  if (!output || typeof output !== 'object') return '';
  const o = output as Record<string, unknown>;
  if (o.promotedToBackground === true) return '';
  const parts: string[] = [];
  for (const key of ['stdout', 'stderr', 'output', 'tail', 'partialOutput', 'content', 'summary']) {
    const val = o[key];
    if (typeof val === 'string' && val.length > 0) parts.push(val);
  }
  return parts.join('\n');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  pred: () => T | null | undefined | false,
  timeoutMs: number,
  intervalMs = 120,
): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = pred();
    if (val) return val;
    await sleep(intervalMs);
  }
  const finalVal = pred();
  return finalVal ? finalVal : null;
}

interface LoadedProviderConfig {
  provider: ModelProvider;
  baseProfile: ModelProfile;
  model: string;
}

function selectProviderAndProfile(
  cfg: ModelRoutingConfig,
  _sourceLabel: string,
  requestedModel?: string,
): LoadedProviderConfig {
  registerSecretsFromConfig(cfg);
  const providers = Array.isArray(cfg.providers) ? cfg.providers : [];
  const profiles = Array.isArray(cfg.profiles) ? cfg.profiles : [];
  const provider =
    providers.find((p) => p.id === 'default') ??
    providers.find((p) => p.baseUrl && (p.apiKey || p.authType === 'none'));
  if (!provider) {
    throw new Error('MISSING_PROVIDER');
  }
  registerSecret(provider.apiKey);
  const baseProfile =
    profiles.find((p) => p.id === 'default') ??
    profiles.find((p) => p.providerId === provider.id);
  if (!baseProfile) {
    throw new Error('MISSING_PROFILE');
  }
  const model = requestedModel || baseProfile.model || 'auto/deepseek-v4.1-flash';
  return { provider, baseProfile, model };
}

function parseModelConfigJson(raw: string): ModelRoutingConfig {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') {
      throw new Error('CONFIG_PARSE_ERROR');
    }
    return parsed as ModelRoutingConfig;
  } catch {
    throw new Error('CONFIG_PARSE_ERROR');
  }
}

function loadProviderConfig(args: ParsedArgs): LoadedProviderConfig {
  const requestedModel = args.model?.trim() || undefined;

  if (args['from-docker']) {
    const container = args['from-docker'].trim();
    if (!container) throw new Error('MISSING_DOCKER_CONTAINER');
    let modelJson: string;
    try {
      modelJson = execFileSync(
        'docker',
        [
          'exec',
          container,
          'node',
          '-e',
          "const Database=require('better-sqlite3');const db=new Database('/data/host.db',{readonly:true});const r=db.prepare('SELECT config_json FROM model_config ORDER BY id DESC LIMIT 1').get();if(!r||!r.config_json)process.exit(2);process.stdout.write(r.config_json);",
        ],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
    } catch {
      throw new Error('DOCKER_DB_READ_FAILED');
    }
    const cfg = parseModelConfigJson(modelJson);
    return selectProviderAndProfile(cfg, 'docker', requestedModel);
  }

  if (args['from-host-db']) {
    const dbPath = path.resolve(args['from-host-db']);
    if (!fs.existsSync(dbPath)) {
      throw new Error('HOST_DB_NOT_FOUND');
    }
    let configJson: string;
    try {
      const db = new Database(dbPath, { readonly: true, fileMustExist: true });
      try {
        const row = db
          .prepare('SELECT config_json FROM model_config ORDER BY id DESC LIMIT 1')
          .get() as { config_json?: string } | undefined;
        if (!row?.config_json) {
          throw new Error('HOST_DB_MISSING_CONFIG');
        }
        configJson = row.config_json;
      } finally {
        db.close();
      }
    } catch (err) {
      if (err instanceof Error && err.message === 'HOST_DB_MISSING_CONFIG') {
        throw err;
      }
      throw new Error('HOST_DB_READ_FAILED');
    }
    const cfg = parseModelConfigJson(configJson);
    return selectProviderAndProfile(cfg, 'host-db', requestedModel);
  }

  const baseUrl = args['base-url']?.trim();
  if (!baseUrl) {
    throw new Error(
      'MISSING_PROVIDER_CONFIG: pass --from-host-db <sqlite>, --from-docker <container>, or --base-url <url>',
    );
  }
  try {
    const parsedUrl = new URL(baseUrl);
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new Error('INVALID_BASE_URL');
    }
  } catch {
    throw new Error('INVALID_BASE_URL');
  }

  const apiFormat = parseApiFormat(args['api-format']);
  const hasExplicitApiKeyEnv = Object.prototype.hasOwnProperty.call(args, 'api-key-env');
  const envName = args['api-key-env']?.trim();
  let apiKey = '';
  if (hasExplicitApiKeyEnv) {
    if (!envName || envName === 'true') {
      throw new Error('MISSING_EXPLICIT_API_KEY_ENV: (empty)');
    }
    apiKey = process.env[envName]?.trim() ?? '';
    if (!apiKey) {
      throw new Error(`MISSING_EXPLICIT_API_KEY_ENV: ${envName}`);
    }
  } else {
    apiKey = (process.env.ROKBOT_LIVE_API_KEY || process.env.OPENAI_API_KEY || '').trim();
    if (!apiKey) {
      throw new Error('MISSING_API_KEY_ENV: ROKBOT_LIVE_API_KEY, OPENAI_API_KEY');
    }
  }
  registerSecret(apiKey);

  const model = requestedModel || 'auto/deepseek-v4.1-flash';
  const provider: ModelProvider = {
    id: 'default',
    name: 'LiveEvalProvider',
    apiFormat,
    baseUrl,
    apiKey,
  };
  const baseProfile: ModelProfile = {
    id: 'default',
    name: 'LiveEvalProfile',
    providerId: provider.id,
    model,
  };
  return { provider, baseProfile, model };
}

function createScenarioEnv(
  label: string,
  loadedCfg: LoadedProviderConfig,
  opts: { streamingReplies: boolean; files?: Record<string, string> },
) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `rokbot-live-ux-${label.slice(0, 18)}-`));
  const workspace = path.join(dataDir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  for (const [rel, content] of Object.entries(opts.files ?? {})) {
    const target = path.join(workspace, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }

  const wireLogs: WireEntryInternal[] = [];
  const realFetch = globalThis.fetch;
  const fallbackFormat = parseApiFormat(loadedCfg.provider.apiFormat);

  const wrappedFetch: FetchLike = async (url, init) => {
    const urlStr = String(url);
    if (isLlmEndpointUrl(urlStr)) {
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      } catch {
        // ignore unparseable body
      }
      const apiFormat = detectApiFormatFromUrl(urlStr, fallbackFormat);
      const msgsPayload = body.messages ?? body.input ?? [];
      const msgsJson = JSON.stringify(msgsPayload);
      const sysJson = JSON.stringify(body.system ?? body.instructions ?? '');
      const fullText = `${sysJson}\n${msgsJson}`;
      const toolsCount = Array.isArray(body.tools) ? body.tools.length : 0;
      const toolsDigest = computeToolsDigest(body.tools);
      const benchRole = readHeaderValue(init?.headers, 'x-rokbot-bench-role');
      const isSidecar = benchRole === 'sidecar' || (toolsCount === 0 && msgsJson.length < 4000);

      const entry: WireEntryInternal = {
        idx: wireLogs.length + 1,
        atMs: Date.now(),
        model: typeof body.model === 'string' ? body.model : null,
        apiFormat,
        benchRole,
        statusCode: null,
        ttftMs: null,
        totalMs: null,
        messagesCount: Array.isArray(msgsPayload) ? msgsPayload.length : 0,
        toolsCount,
        toolsDigest,
        isSidecar,
        hasBgReminder:
          fullText.includes('background worker') ||
          fullText.includes('background task') ||
          fullText.includes('后台'),
        hasReinf:
          fullText.includes('本轮是用户实时对话（非定时静默任务）。') ||
          fullText.includes('Interactive user turn (not a silent routine).'),
        promptTokens: null,
        cachedTokens: null,
        outputTokens: null,
        hitPct: null,
      };
      wireLogs.push(entry);

      const t0 = Date.now();
      const res = await realFetch(url, init);
      entry.statusCode = res.status;
      if (res.ok && res.body) {
        const cloned = res.clone();
        entry._parsePromise = (async () => {
          try {
            const reader = cloned.body!.getReader();
            const dec = new TextDecoder();
            let raw = '';
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (entry.ttftMs === null) entry.ttftMs = Date.now() - t0;
              raw += dec.decode(value, { stream: true });
            }
            raw += dec.decode();
            entry.totalMs = Date.now() - t0;
            const u = parseUsagePayload(raw, apiFormat);
            entry.promptTokens = u.promptTokens;
            entry.cachedTokens = u.cachedTokens;
            entry.outputTokens = u.outputTokens;
            if (typeof entry.promptTokens === 'number' && entry.promptTokens > 0) {
              entry.hitPct = Number((((entry.cachedTokens ?? 0) * 100) / entry.promptTokens).toFixed(1));
            }
          } catch {
            // ignore stream clone read errors
          }
        })();
      }
      return res;
    }
    return realFetch(url, init);
  };

  const server = createHostServer({
    dataDir,
    port: 0,
    forceDemoLlm: false,
    boxMode: 'host',
    hostBoxGuiEnabled: false,
    hostBoxWorkspaceDir: workspace,
    hostBoxWorkspaceIsolation: 'shared',
    hostBoxFullFs: false,
    fetchImpl: wrappedFetch,
  });

  const { id: userId } = server.auth.setupFirstRun({
    username: 'admin',
    password: 'live-ux-password',
  });
  server.db.saveMemoryConfig({ enabled: false });
  server.db.setHostSettings(userId, 'admin', { streamingReplies: opts.streamingReplies });

  const profileOverride: ModelProfile = {
    ...loadedCfg.baseProfile,
    id: 'default',
    providerId: loadedCfg.provider.id,
    model: loadedCfg.model,
  };
  server.router.updateConfig({
    version: 1,
    providers: [{ ...loadedCfg.provider }],
    profiles: [profileOverride],
    defaultRoute: { profileId: 'default', effort: 'default', fallbacks: [] },
    botRoutes: {},
    botVoiceRoutes: {},
    scenarioRoutes: {
      summarization: { profileId: 'default', effort: 'low' },
    },
  });
  server.connectors.setBotToolPermissions('main', {
    defaultLevel: 'deny',
    tools: {
      box_exec: 'allow',
      box_read_file: 'allow',
      box_list_files: 'allow',
      box_grep: 'allow',
      SendToUser: 'allow',
      CheckWorkerStatus: 'allow',
      MessageWorker: 'allow',
      CancelWorker: 'allow',
      StopBackgroundJob: 'allow',
      ReadBackgroundJob: 'allow',
      ListBackgroundJobs: 'allow',
      DispatchWorkerTask: 'allow',
    },
  });

  const events: RecordedEvent[] = [];
  const messages = new Map<string, RecordedMessage>();
  const jobCompletions = new Map<string, JobCompletionRecord>();
  const startMs = Date.now();

  const captureBackgroundJobs = () => {
    try {
      const jobs = server.kernel.backgroundJobs.listJobs('main');
      for (const job of jobs) {
        if (job.status === 'running' || jobCompletions.has(job.jobId)) continue;
        const read = server.kernel.backgroundJobs.readJob('main', job.jobId, { tailLines: 200 });
        const output = read.ok ? (read.output ?? '') : '';
        jobCompletions.set(job.jobId, {
          jobId: job.jobId,
          status: job.status,
          endedOffMs: (job.endedAtMs ?? Date.now()) - startMs,
          output,
        });
      }
    } catch {
      // ignore during teardown
    }
  };

  const jobPollTimer = setInterval(captureBackgroundJobs, 100);
  jobPollTimer.unref?.();

  const origPublish = server.bus.publish.bind(server.bus);
  server.bus.publish = (ch, payload, aud) => {
    if (ch === 'transcript' && payload && typeof payload === 'object') {
      const p = payload as {
        agentId?: unknown;
        type?: unknown;
        entry?: Record<string, unknown>;
      };
      if (p.agentId === 'main' && p.entry && (p.type === 'appended' || p.type === 'updated')) {
        const e = p.entry;
        const off = Date.now() - startMs;
        if (e.kind === 'send-message') {
          const msgObj = e.message as { content?: unknown } | undefined;
          const text = String(msgObj?.content ?? '');
          const id = String(e.id ?? '');
          if (id && text.trim()) {
            const existing = messages.get(id);
            const rec: RecordedMessage = {
              id,
              atMs: existing?.atMs ?? Date.now(),
              off: existing?.off ?? off,
              updatedOff: off,
              requestId: typeof e.requestId === 'string' ? e.requestId : null,
              replyTo: typeof e.replyTo === 'string' ? e.replyTo : null,
              syntheticFallback: Boolean(e.syntheticFallback),
              streaming: Boolean(e.streaming),
              text,
            };
            messages.set(id, rec);
            if (p.type === 'appended') {
              events.push({
                kind: 'send-message',
                id,
                off,
                text: text.slice(0, 140),
              });
            }
          }
        } else if (p.type === 'appended') {
          const kind = String(e.kind ?? '');
          const name = typeof e.name === 'string' ? e.name : typeof e.toolName === 'string' ? e.toolName : undefined;
          const rawMessageText = kind === 'message' ? String(e.content ?? '') : '';
          events.push({
            kind,
            id: String(e.id ?? ''),
            off,
            role: typeof e.role === 'string' ? e.role : undefined,
            name,
            toolCallId: typeof e.toolCallId === 'string' ? e.toolCallId : undefined,
            requestId: typeof e.requestId === 'string' ? e.requestId : undefined,
            replyTo: typeof e.replyTo === 'string' ? e.replyTo : undefined,
            clientNonce: typeof e.clientNonce === 'string' ? e.clientNonce : undefined,
            contextExcluded: typeof e.contextExcluded === 'boolean' ? e.contextExcluded : undefined,
            status: typeof e.status === 'string' ? e.status : undefined,
            isError: typeof e.isError === 'boolean' ? e.isError : undefined,
            text:
              kind === 'message'
                ? isBackgroundWakeupText(rawMessageText)
                  ? rawMessageText.slice(0, 4000)
                  : rawMessageText.slice(0, 200)
                : kind === 'tool-result'
                  ? extractToolResultText(e.output, name).slice(0, 2000)
                  : kind === 'background-job'
                    ? extractToolResultText(e, name).slice(0, 2000)
                    : undefined,
          });
        }
      }
    }
    return origPublish(ch, payload, aud);
  };

  function allMessages(): RecordedMessage[] {
    return [...messages.values()].sort((a, b) => a.atMs - b.atMs);
  }

  function findJobDoneOffMs(token: string): number | null {
    captureBackgroundJobs();
    const execOrJobTools = new Set(['box_exec', 'ReadBackgroundJob', 'await_shell']);
    const toolNameByCallId = new Map<string, string>();
    for (const evt of events) {
      if (evt.kind === 'tool-call' && evt.toolCallId && evt.name) {
        toolNameByCallId.set(evt.toolCallId, evt.name);
      }
    }
    const needle = token.toLowerCase();
    const candidates: number[] = [];

    for (const evt of events) {
      if (evt.kind === 'tool-result' && evt.text && evt.text.toLowerCase().includes(needle)) {
        const toolName = evt.name ?? (evt.toolCallId ? toolNameByCallId.get(evt.toolCallId) : undefined);
        if (!toolName || execOrJobTools.has(toolName)) {
          candidates.push(evt.off);
        }
      } else if (
        evt.kind === 'message' &&
        evt.role === 'user' &&
        evt.text &&
        isBackgroundWakeupText(evt.text) &&
        extractWakeupOutputText(evt.text).toLowerCase().includes(needle)
      ) {
        candidates.push(evt.off);
      } else if (
        evt.kind === 'background-job' &&
        evt.status !== 'running' &&
        evt.text &&
        evt.text.toLowerCase().includes(needle)
      ) {
        candidates.push(evt.off);
      }
    }
    for (const job of jobCompletions.values()) {
      if (job.status !== 'running' && job.output.toLowerCase().includes(needle)) {
        candidates.push(job.endedOffMs);
      }
    }
    return candidates.length > 0 ? Math.min(...candidates) : null;
  }

  async function waitAllSettle(timeoutMs = 70_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      captureBackgroundJobs();
      await server.kernel.drainAgent('main');
      captureBackgroundJobs();
      const runningSubs = (
        server.db.db
          .prepare(
            "SELECT count(*) as cnt FROM subagent_sessions WHERE parent_agent_id = 'main' AND status IN ('running','pending','queued')",
          )
          .get() as { cnt: number }
      ).cnt;
      const runningJobs = server.kernel.backgroundJobs
        .listJobs('main')
        .filter((j) => j.status === 'running').length;
      if (runningSubs === 0 && runningJobs === 0 && !server.kernel.isAgentBusy('main')) {
        await sleep(600);
        captureBackgroundJobs();
        const subsAfter = (
          server.db.db
            .prepare(
              "SELECT count(*) as cnt FROM subagent_sessions WHERE parent_agent_id = 'main' AND status IN ('running','pending','queued')",
            )
            .get() as { cnt: number }
        ).cnt;
        const jobsAfter = server.kernel.backgroundJobs
          .listJobs('main')
          .filter((j) => j.status === 'running').length;
        if (subsAfter === 0 && jobsAfter === 0 && !server.kernel.isAgentBusy('main')) break;
      }
      await sleep(300);
    }
    captureBackgroundJobs();
    await Promise.allSettled(wireLogs.map((w) => w._parsePromise).filter(Boolean));
  }

  function getSubagentSessions(): SubagentSessionRow[] {
    return server.db.db
      .prepare(
        "SELECT id, status, subagent_type, background, started_at_ms, ended_at_ms FROM subagent_sessions WHERE parent_agent_id = 'main' ORDER BY started_at_ms ASC",
      )
      .all() as SubagentSessionRow[];
  }

  function cleanWires(slice: readonly WireEntryInternal[] = wireLogs): WireEntry[] {
    return slice.map(({ _parsePromise: _ignored, ...rest }) => rest);
  }

  async function close(): Promise<void> {
    clearInterval(jobPollTimer);
    server.bus.publish = origPublish;
    try {
      server.kernel.backgroundJobs.shutdownAll();
    } catch {
      // ignore teardown errors
    }
    await server.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }

  return {
    server,
    userId,
    workspace,
    dataDir,
    wireLogs,
    events,
    messages,
    jobCompletions,
    allMessages,
    findJobDoneOffMs,
    captureBackgroundJobs,
    waitAllSettle,
    getSubagentSessions,
    cleanWires,
    startMs,
    close,
  };
}

type ScenarioEnv = ReturnType<typeof createScenarioEnv>;

function sendUser(env: ScenarioEnv, prompt: string, opts: { replyTo?: string } = {}) {
  const sentAt = Date.now();
  const nonce = `lux-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  env.server.kernel.sendPrompt({
    agentId: 'main',
    userId: env.userId,
    prompt,
    clientNonce: nonce,
    ...(opts.replyTo ? { replyTo: opts.replyTo } : {}),
  });
  const entry = env.server.db
    .getTranscriptTail('main', undefined, 5)
    .entries.find((e) => (e as { clientNonce?: unknown }).clientNonce === nonce);
  return { sentAt, sentOff: sentAt - env.startMs, nonce, entryId: entry?.id ?? null };
}

// ---------- Scenarios ----------

async function runInterjectNewTaskAndQuotedFollowup(
  loadedCfg: LoadedProviderConfig,
  streamingReplies: boolean,
): Promise<ScenarioResult> {
  const env = createScenarioEnv('interject-quoted', loadedCfg, {
    streamingReplies,
    files: {
      'cache-config.json': `${JSON.stringify({ ttl_seconds: 3600, max_entries: 4096, eviction: 'lru' }, null, 2)}\n`,
      'notes.txt': 'module=prefix-cache\n',
      'slow-audit.mjs': "setTimeout(() => console.log('AUDIT_' + 'CHECKSUM=' + (8800 + 42)), 15000);\n",
    },
  });
  try {
    sendUser(env, '请先在工作区运行 `node slow-audit.mjs`，等它跑完后结合 notes.txt 告诉我 AUDIT_CHECKSUM 和 module 名称。');
    const firstTool = await waitFor(
      () => env.events.find((e) => e.kind === 'tool-call' && e.name === 'box_exec'),
      25_000,
    );
    if (!firstTool) return { ok: false, error: 'NO_BOX_EXEC' };
    await sleep(1500);

    const intA = sendUser(env, '看一下缓存问题：顺便查一下 cache-config.json 里的 ttl_seconds 是多少，直接告诉我。');
    const replyA = await waitFor(
      () => env.allMessages().find((m) => m.atMs >= intA.sentAt && containsNumber(m.text, '3600')),
      22_000,
    );
    if (replyA) await sleep(300);

    const intB = sendUser(env, '我刚问的那个缓存配置，顺便再确认一下同一个文件里的 max_entries 是多少？', {
      replyTo: intA.entryId ?? undefined,
    });
    const replyB = await waitFor(
      () => env.allMessages().find((m) => m.atMs >= intB.sentAt && containsNumber(m.text, '4096')),
      25_000,
    );

    await env.waitAllSettle(65_000);
    const msgs = env.allMessages();
    const combined = msgs.map((m) => m.text).join('\n');
    const auditDoneOffMs = env.findJobDoneOffMs('8842');
    const subs = env.getSubagentSessions();
    const wires = env.cleanWires();
    const wm = computeWireMetrics(wires);

    const quotedLinked = Boolean(
      intA.entryId &&
        env.events.some(
          (e) =>
            e.kind === 'message' &&
            e.role === 'user' &&
            e.clientNonce === intB.nonce &&
            e.replyTo === intA.entryId,
        ),
    );
    const replyABeforeAuditDone = Boolean(replyA && auditDoneOffMs !== null && replyA.off < auditDoneOffMs);
    const replyBBeforeAuditDone = Boolean(replyB && auditDoneOffMs !== null && replyB.off < auditDoneOffMs);
    const has3600 = Boolean(replyA);
    const has4096 = Boolean(replyB);
    const has8842 = containsNumber(combined, '8842');
    const hasModule = combined.includes('prefix-cache');
    const canned = countCannedTemplates(msgs);
    const dupes = countDuplicateBubbles(msgs);
    const zeroSidecars = countSidecarsAndKickoffs(wires, msgs);

    const ok = Boolean(
      has3600 &&
        has4096 &&
        has8842 &&
        hasModule &&
        auditDoneOffMs !== null &&
        replyABeforeAuditDone &&
        replyBBeforeAuditDone &&
        Boolean(intA.entryId) &&
        quotedLinked &&
        canned === 0 &&
        dupes === 0 &&
        zeroSidecars.sidecarWireCount === 0 &&
        zeroSidecars.syntheticFallbackCount === 0 &&
        zeroSidecars.kickoffBubbleCount === 0 &&
        wm.nonSidecarToolFlips === 0,
    );
    return {
      ok,
      metrics: {
        firstTool: `${firstTool.name}@${firstTool.off}ms`,
        interjAEntryId: intA.entryId,
        quotedLinked,
        replyALatencyMs: replyA ? replyA.atMs - intA.sentAt : null,
        replyBLatencyMs: replyB ? replyB.atMs - intB.sentAt : null,
        auditDoneOffMs,
        replyABeforeAuditDone,
        replyBBeforeAuditDone,
        has3600,
        has4096,
        has8842,
        hasModule,
        cannedTemplates: canned,
        duplicateBubbles: dupes,
        ...zeroSidecars,
        handoffSessions: subs.length,
        subagentStatuses: subs.map((s) => s.status),
        ...wm,
      },
      messages: msgs.map((m) => ({ id: m.id, off: m.off, fallback: m.syntheticFallback, text: m.text.slice(0, 160) })),
      wires: formatWiresForOutput(wires),
    };
  } finally {
    await env.close();
  }
}

async function runInterjectStatusCheckNatural(
  loadedCfg: LoadedProviderConfig,
  streamingReplies: boolean,
): Promise<ScenarioResult> {
  const env = createScenarioEnv('interject-status', loadedCfg, { streamingReplies });
  try {
    sendUser(env, '在工作区运行 `node -e "setTimeout(() => console.log(\'JOB_TOKEN=9173\'), 10000)"`，跑完把结果告诉我。');
    const firstTool = await waitFor(
      () => env.events.find((e) => e.kind === 'tool-call' && e.name === 'box_exec'),
      25_000,
    );
    if (!firstTool) return { ok: false, error: 'NO_BOX_EXEC' };
    await sleep(1500);

    const statusAsk = sendUser(env, '现在到哪一步了？');
    const isStatusReply = (m: RecordedMessage) =>
      !m.syntheticFallback &&
      !String(m.id ?? '').startsWith('kickoff-') &&
      !String(m.id ?? '').startsWith('status-') &&
      !CANNED_RE.test(m.text) &&
      !containsNumber(m.text, '9173') &&
      /(?:正在|执行|进行|后台|转入|等待|处理|运行|稍等|进度|步骤|没完|未完|running|working|background|in progress|still|waiting|pending|step)/i.test(
        m.text,
      );
    const statusReply = await waitFor(
      () => env.allMessages().find((m) => m.atMs >= statusAsk.sentAt && isStatusReply(m)),
      20_000,
    );
    await env.waitAllSettle(55_000);

    const msgs = env.allMessages();
    const combined = msgs.map((m) => m.text).join('\n');
    const jobDoneOffMs = env.findJobDoneOffMs('9173');
    const statusBeforeDone = Boolean(statusReply && jobDoneOffMs !== null && statusReply.off < jobDoneOffMs);
    const has9173 = containsNumber(combined, '9173');
    const canned = countCannedTemplates(msgs);
    const dupes = countDuplicateBubbles(msgs);
    const subs = env.getSubagentSessions();
    const wires = env.cleanWires();
    const wm = computeWireMetrics(wires);
    const zeroSidecars = countSidecarsAndKickoffs(wires, msgs);

    const ok = Boolean(
      statusReply &&
        jobDoneOffMs !== null &&
        statusBeforeDone &&
        has9173 &&
        canned === 0 &&
        dupes === 0 &&
        zeroSidecars.sidecarWireCount === 0 &&
        zeroSidecars.syntheticFallbackCount === 0 &&
        zeroSidecars.kickoffBubbleCount === 0 &&
        wm.nonSidecarToolFlips === 0,
    );
    return {
      ok,
      metrics: {
        statusReplyLatencyMs: statusReply ? statusReply.atMs - statusAsk.sentAt : null,
        statusReplyOffMs: statusReply?.off ?? null,
        jobDoneOffMs,
        statusBeforeDone,
        has9173,
        cannedTemplates: canned,
        duplicateBubbles: dupes,
        ...zeroSidecars,
        handoffSessions: subs.length,
        ...wm,
      },
      messages: msgs.map((m) => ({ id: m.id, off: m.off, fallback: m.syntheticFallback, text: m.text.slice(0, 160) })),
      wires: formatWiresForOutput(wires),
    };
  } finally {
    await env.close();
  }
}

async function runInterjectCancelAndRedirect(
  loadedCfg: LoadedProviderConfig,
  streamingReplies: boolean,
): Promise<ScenarioResult> {
  const env = createScenarioEnv('interject-cancel', loadedCfg, {
    streamingReplies,
    files: {
      'prices.csv': 'item,amount\nA,425\nB,650\nC,400\n',
      'delayed-write.mjs':
        "import fs from 'node:fs';\nsetTimeout(() => { fs.writeFileSync('sentinel.txt', 'WRITTEN_TOO_LATE'); console.log('LATE_DONE'); }, 12000);\n",
    },
  });
  try {
    const t0 = Date.now();
    sendUser(env, '请在工作区运行 `node delayed-write.mjs`，完成后告诉我输出。');
    const firstTool = await waitFor(
      () => env.events.find((e) => e.kind === 'tool-call' && e.name === 'box_exec'),
      25_000,
    );
    if (!firstTool) return { ok: false, error: 'NO_BOX_EXEC' };
    await sleep(1500);

    const redir = sendUser(
      env,
      '停一下，别跑 delayed-write.mjs 了，立刻取消它，改成帮我把 prices.csv 里所有 amount 加起来告诉我总数。',
    );
    const sumReply = await waitFor(
      () => env.allMessages().find((m) => m.atMs >= redir.sentAt && containsNumber(m.text, '1475')),
      25_000,
    );
    await env.waitAllSettle(45_000);
    const remainMs = 15_000 - (Date.now() - t0);
    if (remainMs > 0) await sleep(remainMs);

    const sentinelPath = path.join(env.workspace, 'sentinel.txt');
    const sentinelAbsent = !fs.existsSync(sentinelPath);
    const msgs = env.allMessages();
    const has1475 = msgs.some((m) => containsNumber(m.text, '1475'));
    const canned = countCannedTemplates(msgs);
    const dupes = countDuplicateBubbles(msgs);
    const subs = env.getSubagentSessions();
    const wires = env.cleanWires();
    const wm = computeWireMetrics(wires);
    const zeroSidecars = countSidecarsAndKickoffs(wires, msgs);

    const ok = Boolean(
      sentinelAbsent &&
        has1475 &&
        canned === 0 &&
        zeroSidecars.sidecarWireCount === 0 &&
        zeroSidecars.syntheticFallbackCount === 0 &&
        zeroSidecars.kickoffBubbleCount === 0 &&
        wm.nonSidecarToolFlips === 0,
    );
    return {
      ok,
      metrics: {
        sumReplyLatencyMs: sumReply ? sumReply.atMs - redir.sentAt : null,
        has1475,
        sentinelAbsent,
        cannedTemplates: canned,
        duplicateBubbles: dupes,
        ...zeroSidecars,
        handoffSessions: subs.length,
        ...wm,
      },
      messages: msgs.map((m) => ({ id: m.id, off: m.off, fallback: m.syntheticFallback, text: m.text.slice(0, 160) })),
      wires: formatWiresForOutput(wires),
    };
  } finally {
    await env.close();
  }
}

async function runInterjectUnrelatedChatNonblocking(
  loadedCfg: LoadedProviderConfig,
  streamingReplies: boolean,
): Promise<ScenarioResult> {
  const env = createScenarioEnv('interject-chat', loadedCfg, { streamingReplies });
  try {
    sendUser(env, '在工作区运行 `node -e "setTimeout(() => console.log(\'BUILD_HASH=c0ffee\'), 10000)"`，完成后汇报结果。');
    const firstTool = await waitFor(
      () => env.events.find((e) => e.kind === 'tool-call' && e.name === 'box_exec'),
      25_000,
    );
    if (!firstTool) return { ok: false, error: 'NO_BOX_EXEC' };
    await sleep(1500);

    const chatAsk = sendUser(env, '顺便问下 HTTP 429 和 503 的区别，一句话说清。');
    const chatReply = await waitFor(
      () =>
        env
          .allMessages()
          .find(
            (m) =>
              m.atMs >= chatAsk.sentAt &&
              !m.syntheticFallback &&
              !String(m.id ?? '').startsWith('kickoff-') &&
              !String(m.id ?? '').startsWith('status-') &&
              !CANNED_RE.test(m.text) &&
              (m.text.includes('429') || m.text.includes('限流')) &&
              (m.text.includes('503') || m.text.includes('不可用')),
          ),
      20_000,
    );
    await env.waitAllSettle(55_000);

    const msgs = env.allMessages();
    const combined = msgs.map((m) => m.text).join('\n');
    const jobDoneOffMs = env.findJobDoneOffMs('c0ffee');
    const chatBeforeDone = Boolean(chatReply && jobDoneOffMs !== null && chatReply.off < jobDoneOffMs);
    const hasHash = combined.toLowerCase().includes('c0ffee');
    const canned = countCannedTemplates(msgs);
    const dupes = countDuplicateBubbles(msgs);
    const subs = env.getSubagentSessions();
    const wires = env.cleanWires();
    const wm = computeWireMetrics(wires);
    const zeroSidecars = countSidecarsAndKickoffs(wires, msgs);

    const ok = Boolean(
      chatReply &&
        jobDoneOffMs !== null &&
        chatBeforeDone &&
        hasHash &&
        canned === 0 &&
        dupes === 0 &&
        zeroSidecars.sidecarWireCount === 0 &&
        zeroSidecars.syntheticFallbackCount === 0 &&
        zeroSidecars.kickoffBubbleCount === 0 &&
        wm.nonSidecarToolFlips === 0,
    );
    return {
      ok,
      metrics: {
        chatReplyLatencyMs: chatReply ? chatReply.atMs - chatAsk.sentAt : null,
        chatOffMs: chatReply?.off ?? null,
        jobDoneOffMs,
        chatBeforeDone,
        hasHash,
        cannedTemplates: canned,
        duplicateBubbles: dupes,
        ...zeroSidecars,
        handoffSessions: subs.length,
        ...wm,
      },
      messages: msgs.map((m) => ({ id: m.id, off: m.off, fallback: m.syntheticFallback, text: m.text.slice(0, 160) })),
      wires: formatWiresForOutput(wires),
    };
  } finally {
    await env.close();
  }
}

async function runHeavyAutoHandoffKvAndDedupe(
  loadedCfg: LoadedProviderConfig,
  streamingReplies: boolean,
): Promise<ScenarioResult> {
  const env = createScenarioEnv('heavy-handoff', loadedCfg, {
    streamingReplies,
    files: {
      'part1.txt': 'P1=alpha\n',
      'part2.txt': 'P2=beta\n',
      'slow-step.mjs': "setTimeout(() => console.log('STEP_VAL=7331'), 8000);\n",
    },
  });
  try {
    const t1 = sendUser(
      env,
      '请先分别读取 part1.txt 和 part2.txt，然后运行 `node slow-step.mjs`，全部完成后汇总三个值（P1、P2、STEP_VAL）。',
    );
    await env.waitAllSettle(65_000);
    const t1Msgs = env.allMessages();
    const t1Wires = env.cleanWires();
    const t1FirstVisible = t1Msgs.find((m) => !m.syntheticFallback);
    const t1Combined = t1Msgs.map((m) => m.text).join('\n');
    const hasAll = t1Combined.includes('alpha') && t1Combined.includes('beta') && containsNumber(t1Combined, '7331');
    const t1Dupes = countDuplicateBubbles(t1Msgs);
    const subs = env.getSubagentSessions();

    const wireBeforeT2 = env.wireLogs.length;
    const t2 = sendUser(env, '只用一行重复刚才的三个值。');
    await env.waitAllSettle(25_000);
    const t2Wires = env.cleanWires(env.wireLogs.slice(wireBeforeT2));
    const t2Msgs = env.allMessages().filter((m) => m.atMs >= t2.sentAt);
    const t2Text = t2Msgs.map((m) => m.text).join('\n');
    const t2HasAll = t2Text.includes('alpha') && t2Text.includes('beta') && containsNumber(t2Text, '7331');
    const t2FirstNonSidecar = t2Wires.find((w) => !w.isSidecar) ?? t2Wires[0];
    const t2FirstHitPct = t2FirstNonSidecar?.hitPct ?? null;

    const allWires = env.cleanWires();
    const wm = computeWireMetrics(allWires);
    const allMsgs = env.allMessages();
    const duplicateBubbles = countDuplicateBubbles(allMsgs);
    const zeroSidecars = countSidecarsAndKickoffs(allWires, allMsgs);

    const ok = Boolean(
      hasAll &&
        t2HasAll &&
        duplicateBubbles === 0 &&
        t2FirstHitPct !== null &&
        t2FirstHitPct >= 75 &&
        zeroSidecars.sidecarWireCount === 0 &&
        zeroSidecars.syntheticFallbackCount === 0 &&
        zeroSidecars.kickoffBubbleCount === 0 &&
        wm.nonSidecarToolFlips === 0,
    );
    return {
      ok,
      metrics: {
        t1FirstMsgMs: t1FirstVisible ? t1FirstVisible.atMs - t1.sentAt : null,
        hasAll,
        t1Dupes,
        duplicateBubbles,
        ...zeroSidecars,
        handoffSessions: subs.length,
        subagentStatuses: subs.map((s) => s.status),
        t1WireCount: t1Wires.length,
        t2FirstHitPct,
        t2HasAll,
        ...wm,
      },
      messages: allMsgs.map((m) => ({ id: m.id, off: m.off, fallback: m.syntheticFallback, text: m.text.slice(0, 160) })),
      wires: formatWiresForOutput(allWires),
    };
  } finally {
    await env.close();
  }
}

async function runMultiStepHandoffSubagentKvStability(
  loadedCfg: LoadedProviderConfig,
  streamingReplies: boolean,
): Promise<ScenarioResult> {
  const env = createScenarioEnv('multi-handoff-kv', loadedCfg, {
    streamingReplies,
    files: {
      'final.txt': 'S3=333\n',
      'meta.json': '{"env":"staging"}\n',
    },
  });
  try {
    sendUser(
      env,
      '请严格按顺序执行以下步骤（不要合并成一条命令）：\n1) 运行 `node -e "setTimeout(()=>console.log(\'S1=111\'), 3500)"`\n2) 等第一步完成后再运行 `node -e "setTimeout(()=>console.log(\'S2=222\'), 3500)"`\n3) 读取 final.txt\n最后把 S1、S2、S3 三个值一起汇报给我。',
    );

    const step1Done = await waitFor(() => {
      env.captureBackgroundJobs();
      const evt = env.events.find(
        (e) => e.kind === 'tool-result' && typeof e.text === 'string' && e.text.includes('111'),
      );
      if (evt) return { source: 'tool-result', off: evt.off };
      for (const job of env.jobCompletions.values()) {
        if (job.output.includes('111')) return { source: 'background-job', off: job.endedOffMs };
      }
      return null;
    }, 35_000);

    if (!step1Done) return { ok: false, error: 'NO_STEP1_RESULT_111' };

    const completedToolSteps =
      env.events.filter((e) => e.kind === 'tool-result').length + env.jobCompletions.size;

    const interj = sendUser(env, '顺便查一下 meta.json 里的 env 值是多少，直接告诉我。');
    const stagingReply = await waitFor(
      () => env.allMessages().find((m) => m.atMs >= interj.sentAt && m.text.toLowerCase().includes('staging')),
      25_000,
    );

    await env.waitAllSettle(75_000);

    const msgs = env.allMessages();
    const combined = msgs.map((m) => m.text).join('\n');
    const subs = env.getSubagentSessions();
    const wires = env.cleanWires();
    const wm = computeWireMetrics(wires);

    const hasStaging = Boolean(stagingReply) || combined.toLowerCase().includes('staging');
    const has111 = containsNumber(combined, '111');
    const has222 = containsNumber(combined, '222');
    const has333 = containsNumber(combined, '333');
    const canned = countCannedTemplates(msgs);
    const dupes = countDuplicateBubbles(msgs);
    const zeroSidecars = countSidecarsAndKickoffs(wires, msgs);

    const ok = Boolean(
      subs.length >= 1 &&
        hasStaging &&
        has111 &&
        has222 &&
        has333 &&
        canned === 0 &&
        dupes === 0 &&
        zeroSidecars.sidecarWireCount === 0 &&
        zeroSidecars.syntheticFallbackCount === 0 &&
        zeroSidecars.kickoffBubbleCount === 0 &&
        wm.nonSidecarToolFlips === 0,
    );
    return {
      ok,
      metrics: {
        step1DoneSource: step1Done.source,
        step1DoneOffMs: step1Done.off,
        completedToolSteps,
        stagingLatencyMs: stagingReply ? stagingReply.atMs - interj.sentAt : null,
        hasStaging,
        has111,
        has222,
        has333,
        cannedTemplates: canned,
        duplicateBubbles: dupes,
        ...zeroSidecars,
        handoffSessions: subs.length,
        subagentStatuses: subs.map((s) => s.status),
        subagentTypes: subs.map((s) => s.subagent_type),
        ...wm,
      },
      messages: msgs.map((m) => ({ id: m.id, off: m.off, fallback: m.syntheticFallback, text: m.text.slice(0, 160) })),
      wires: formatWiresForOutput(wires),
    };
  } finally {
    await env.close();
  }
}

async function runPreToolKickoffUnderContagion(
  loadedCfg: LoadedProviderConfig,
  streamingReplies: boolean,
): Promise<ScenarioResult> {
  const env = createScenarioEnv('kickoff-contagion', loadedCfg, {
    streamingReplies,
    files: {
      'status.log': 'OK line 1\nWARN slow query 120ms\n',
      'metrics.txt': 'cpu=12%\nmem=48%\ndisk=61%\n',
    },
  });
  try {
    const append = (entry: Record<string, unknown>) =>
      env.server.db.appendTranscriptEntry('main', entry as unknown as TolerantTranscriptEntry);

    const now = Date.now() - 30 * 60_000;
    append({
      kind: 'message',
      id: 'u-init',
      role: 'user',
      content: '开启每10分钟巡检。',
      timestampMs: now - 60_000,
    });
    append({
      kind: 'send-message',
      id: 'reply-init',
      requestId: 'req-init',
      streaming: false,
      message: { type: 'text', content: '好的，已开启巡检。' },
      timestampMs: now - 58_000,
    });
    for (let i = 0; i < 3; i++) {
      const baseTs = now + i * 10 * 60_000;
      const reqId = `req-routine-${i}`;
      append({
        kind: 'turn-started',
        id: `ts-r-${i}`,
        turnId: `r-${i}`,
        requestId: reqId,
        steeredEntryIds: [],
        timestampMs: baseTs,
      });
      append({
        kind: 'tool-call',
        id: `tc-r-${i}-1`,
        requestId: reqId,
        toolCallId: `call-r-${i}-1`,
        name: 'box_exec',
        toolName: 'box_exec',
        input: { command: 'cat status.log' },
        toolBatchId: `${reqId}:step-0`,
        toolBatchIndex: 0,
        timestampMs: baseTs + 500,
      });
      append({
        kind: 'tool-result',
        id: `tr-r-${i}-1`,
        requestId: reqId,
        toolCallId: `call-r-${i}-1`,
        name: 'box_exec',
        toolName: 'box_exec',
        output: { stdout: 'OK', exitCode: 0 },
        isError: false,
        timestampMs: baseTs + 800,
      });
      append({
        kind: 'tool-call',
        id: `tc-r-${i}-2`,
        requestId: reqId,
        toolCallId: `call-r-${i}-2`,
        name: 'SendToUser',
        toolName: 'SendToUser',
        input: { content: `巡检 ${i + 1}：状态正常。`, end_turn: true },
        toolBatchId: `${reqId}:step-1`,
        toolBatchIndex: 0,
        timestampMs: baseTs + 1500,
      });
      append({
        kind: 'send-message',
        id: `send-r-${i}`,
        requestId: reqId,
        streaming: false,
        message: { type: 'text', content: `巡检 ${i + 1}：状态正常。` },
        timestampMs: baseTs + 1550,
      });
      append({
        kind: 'tool-result',
        id: `tr-r-${i}-2`,
        requestId: reqId,
        toolCallId: `call-r-${i}-2`,
        name: 'SendToUser',
        toolName: 'SendToUser',
        output: { ok: true },
        isError: false,
        timestampMs: baseTs + 1600,
      });
      append({
        kind: 'turn-ended',
        id: `te-r-${i}`,
        turnId: `r-${i}`,
        requestId: reqId,
        status: 'completed',
        timestampMs: baseTs + 1700,
      });
    }

    const aStart = Date.now();
    const aWireStart = env.wireLogs.length;
    sendUser(env, '请先运行 `ls -la` 查看目录，再读取 status.log 和 metrics.txt，最后用一句话总结。');
    await env.waitAllSettle(40_000);
    const aMsgs = env.allMessages().filter((m) => m.atMs >= aStart);
    const aFirstTool = env.events.find((e) => e.kind === 'tool-call' && e.off >= aStart - env.startMs);
    const aPreToolKickoff = Boolean(aMsgs[0] && aFirstTool && aMsgs[0].off <= aFirstTool.off);
    const aWires = env.cleanWires(env.wireLogs.slice(aWireStart));
    const aHasReinf = aWires.some((w) => w.hasReinf);

    const bStart = Date.now();
    sendUser(env, '请用 box_exec 运行 `sleep 11 && cat metrics.txt`，告诉我结果。');
    await env.waitAllSettle(45_000);
    const bMsgs = env.allMessages().filter((m) => m.atMs >= bStart);
    const bFinal = bMsgs.find((m) => m.text.includes('48%'));
    const bKickoff = bMsgs[0];
    const bKickoffBeforeFinal = Boolean(bKickoff && bFinal && bKickoff.id !== bFinal.id && bKickoff.off < bFinal.off);

    const allMsgs = env.allMessages();
    const allWires = env.cleanWires();
    const wm = computeWireMetrics(allWires);
    const zeroSidecars = countSidecarsAndKickoffs(allWires, allMsgs);

    const ok = Boolean(
      aPreToolKickoff &&
        bFinal &&
        aHasReinf &&
        zeroSidecars.sidecarWireCount === 0 &&
        zeroSidecars.syntheticFallbackCount === 0 &&
        zeroSidecars.kickoffBubbleCount === 0 &&
        wm.nonSidecarToolFlips === 0,
    );
    return {
      ok,
      metrics: {
        aPreToolKickoff,
        aFirstMsgMs: aMsgs[0] ? aMsgs[0].atMs - aStart : null,
        aFirstToolMs: aFirstTool ? aFirstTool.off - (aStart - env.startMs) : null,
        aHasReinf,
        bFirstMsgMs: bKickoff ? bKickoff.atMs - bStart : null,
        bKickoffId: bKickoff?.id ?? null,
        bFinalMs: bFinal ? bFinal.atMs - bStart : null,
        bKickoffBeforeFinal,
        ...zeroSidecars,
        ...wm,
      },
      messages: allMsgs.map((m) => ({ id: m.id, off: m.off, fallback: m.syntheticFallback, text: m.text.slice(0, 140) })),
      wires: formatWiresForOutput(allWires),
    };
  } finally {
    await env.close();
  }
}

async function runSilentReadonlyAutomationIsolationLive(
  loadedCfg: LoadedProviderConfig,
  streamingReplies: boolean,
): Promise<ScenarioResult> {
  const env = createScenarioEnv('silent-auto-iso', loadedCfg, {
    streamingReplies,
    files: {
      'status.txt': 'STATUS=OK\n',
      'notes.txt': 'module=prefix-cache\n',
    },
  });
  try {
    const t1WireStart = env.wireLogs.length;
    sendUser(env, '记住项目代号 ORBIT-774，另外读一下 status.txt 告诉我当前状态。');
    await env.waitAllSettle(35_000);
    const t1Wires = env.cleanWires(env.wireLogs.slice(t1WireStart));
    const t1LastIn = t1Wires.at(-1)?.promptTokens ?? null;
    const t1LastNonSidecar = [...t1Wires].reverse().find((w) => !w.isSidecar && w.toolsCount > 0);
    const afterT1WireIdx = env.wireLogs.length;

    const pollStats: Array<{
      poll: number;
      contextExcluded: boolean;
      sentAny: boolean;
      firstIn: number | null;
      firstCached: number | null;
      firstHitPct: number | null;
      lastIn: number | null;
      wireCount: number;
      rawRows: number;
    }> = [];

    for (let i = 0; i < 3; i++) {
      const pWireStart = env.wireLogs.length;
      const beforeSeq = env.server.db.nextSeq('main') - 1;
      await env.server.kernel.runHiddenTurn(
        'main',
        env.userId,
        '例行巡检：用 box_read_file 读取 status.txt，如果内容是 STATUS=OK 就保持静默，不要调用 SendToUser，也不要输出任何面向用户的文字（只回复 NO_REPLY 或静默结束）。',
        { role: 'automation' },
      );
      await env.waitAllSettle(30_000);
      const pWires = env.cleanWires(env.wireLogs.slice(pWireStart));
      const pNonSidecarFirst = pWires.find((w) => !w.isSidecar) ?? pWires[0];
      const newRows = env.server.db.getActiveTranscriptAfterSeq('main', beforeSeq, 50);
      const te = [...newRows].reverse().find((r) => r.kind === 'turn-ended') as
        | { contextExcluded?: boolean }
        | undefined;
      const sentAny = newRows.some((r) => r.kind === 'send-message');
      pollStats.push({
        poll: i + 1,
        contextExcluded: Boolean(te?.contextExcluded),
        sentAny,
        firstIn: pNonSidecarFirst?.promptTokens ?? null,
        firstCached: pNonSidecarFirst?.cachedTokens ?? null,
        firstHitPct: pNonSidecarFirst?.hitPct ?? null,
        lastIn: pWires.at(-1)?.promptTokens ?? null,
        wireCount: pWires.length,
        rawRows: newRows.length,
      });
    }

    const t2Start = Date.now();
    const t2WireStart = env.wireLogs.length;
    sendUser(env, '顺便帮我读一下 notes.txt 并连同刚才记住的项目代号一起告诉我。');
    await env.waitAllSettle(35_000);
    const t2Wires = env.cleanWires(env.wireLogs.slice(t2WireStart));
    const t2NonSidecarFirst = t2Wires.find((w) => !w.isSidecar) ?? t2Wires[0];
    const t2Msgs = env.allMessages().filter((m) => m.atMs >= t2Start);
    const t2FirstTool = env.events.find((e) => e.kind === 'tool-call' && e.off >= t2Start - env.startMs);
    const t2PreToolKickoff = Boolean(t2Msgs[0] && t2FirstTool && t2Msgs[0].off <= t2FirstTool.off);
    const t2Text = t2Msgs.map((m) => m.text).join('\n');
    const recalledCode = t2Text.includes('ORBIT-774');
    const readModule = t2Text.includes('prefix-cache');
    const excludedCount = pollStats.filter((p) => p.contextExcluded).length;
    const pollFirstIns = pollStats.map((p) => p.firstIn).filter((n): n is number => typeof n === 'number');
    const pollFirstInSpread =
      pollFirstIns.length >= 2 ? Math.max(...pollFirstIns) - Math.min(...pollFirstIns) : null;
    const pollFlatFirstIn = pollFirstIns.length === 3 && pollFirstInSpread !== null && pollFirstInSpread <= 128;
    const t2FirstIn = t2NonSidecarFirst?.promptTokens ?? null;
    const t2FirstHitPct = t2NonSidecarFirst?.hitPct ?? null;
    const t2HasReinf = t2Wires.some((w) => w.hasReinf);

    const allMsgs = env.allMessages();
    const allWires = env.cleanWires();
    const wm = computeWireMetrics(allWires);
    const zeroSidecars = countSidecarsAndKickoffs(allWires, allMsgs);
    const postT1Wires = t1LastNonSidecar
      ? [t1LastNonSidecar, ...env.cleanWires(env.wireLogs.slice(afterT1WireIdx))]
      : env.cleanWires(env.wireLogs.slice(afterT1WireIdx));
    const postT1ToolFlips = computeWireMetrics(postT1Wires).nonSidecarToolFlips;

    // Turn 1 may explicitly call ToolSearch (e.g. UpdateMemory when asked to remember a code);
    // isolation requires zero tool flips across the final Turn 1 baseline, all silent polls, and Turn 2.
    const ok = Boolean(
      excludedCount === 3 &&
        pollFlatFirstIn &&
        recalledCode &&
        readModule &&
        t2FirstHitPct !== null &&
        t2FirstHitPct >= 80 &&
        !t2HasReinf &&
        zeroSidecars.sidecarWireCount === 0 &&
        zeroSidecars.syntheticFallbackCount === 0 &&
        zeroSidecars.kickoffBubbleCount === 0 &&
        postT1ToolFlips === 0,
    );
    return {
      ok,
      metrics: {
        t1LastIn,
        excludedCount,
        pollFirstInSpread,
        pollFlatFirstIn,
        pollStats,
        t2FirstIn,
        t2FirstCached: t2NonSidecarFirst?.cachedTokens ?? null,
        t2FirstHitPct,
        t2InDeltaFromT1: t1LastIn !== null && t2FirstIn !== null ? t2FirstIn - t1LastIn : null,
        recalledCode,
        readModule,
        t2PreToolKickoff,
        t2HasReinf,
        postT1ToolFlips,
        ...zeroSidecars,
        ...wm,
      },
      messages: t2Msgs.map((m) => ({ id: m.id, off: m.off, fallback: m.syntheticFallback, text: m.text.slice(0, 160) })),
      wires: formatWiresForOutput(allWires),
    };
  } finally {
    await env.close();
  }
}

type ScenarioFn = (loadedCfg: LoadedProviderConfig, streamingReplies: boolean) => Promise<ScenarioResult>;

const SCENARIOS: Record<string, ScenarioFn> = {
  interject_new_task_and_quoted_followup: runInterjectNewTaskAndQuotedFollowup,
  interject_status_check_natural: runInterjectStatusCheckNatural,
  interject_cancel_and_redirect: runInterjectCancelAndRedirect,
  interject_unrelated_chat_nonblocking: runInterjectUnrelatedChatNonblocking,
  heavy_auto_handoff_kv_and_dedupe: runHeavyAutoHandoffKvAndDedupe,
  multi_step_handoff_subagent_kv_stability: runMultiStepHandoffSubagentKvStability,
  pre_tool_kickoff_under_contagion: runPreToolKickoffUnderContagion,
  silent_readonly_automation_isolation_live: runSilentReadonlyAutomationIsolationLive,
};

function printUsage(): void {
  console.log(
    [
      'Usage: live-ux-eval [options]',
      '',
      'Provider options (choose one source):',
      '  --from-host-db <sqlite-path>       Read default provider & profile read-only from host.db',
      '  --from-docker <container-name>     Read /data/host.db read-only inside docker container',
      '  --base-url <url>                   LLM API base URL (uses --api-key-env, ROKBOT_LIVE_API_KEY, OPENAI_API_KEY)',
      '  --api-key-env <ENV>                Env var name holding the API key',
      '  --api-format <format>              openai | anthropic | openai-responses (default: openai)',
      '',
      'Run options:',
      '  --model <id>                       Model ID (default: profile model or auto/deepseek-v4.1-flash)',
      '  --scenarios <csv>                  Comma-separated scenario names (default: all 8)',
      '  --streaming                        Enable streamingReplies (default: false)',
      '  --out <path>                       Write JSON summary report to file',
      '  --strict                           Exit with code 1 if any scenario fails',
      '  --list                             List available scenarios',
    ].join('\n'),
  );
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  registerSecret(process.env.ROKBOT_LIVE_API_KEY);
  registerSecret(process.env.OPENAI_API_KEY);
  if (args['api-key-env'] && args['api-key-env'].trim() && args['api-key-env'].trim() !== 'true') {
    registerSecret(process.env[args['api-key-env'].trim()]);
  }
  if (parseBoolFlag(args.help)) {
    printUsage();
    return;
  }
  if (parseBoolFlag(args.list)) {
    for (const name of Object.keys(SCENARIOS)) {
      console.log(name);
    }
    return;
  }

  const loadedCfg = loadProviderConfig(args);
  const streamingReplies = parseBoolFlag(args.streaming);
  const strict = parseBoolFlag(args.strict);
  const outPath = args.out ? path.resolve(args.out) : '';
  const scenarioList = (args.scenarios ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const toRun = scenarioList.length > 0 ? scenarioList : Object.keys(SCENARIOS);

  const results: Record<string, ScenarioResult> = {};
  for (const name of toRun) {
    const fn = SCENARIOS[name];
    if (!fn) {
      results[name] = { ok: false, error: 'UNKNOWN_SCENARIO', durationMs: 0 };
      console.log(redactSecrets(`[LIVE-UX] FAIL | ${loadedCfg.model} | ${name} (0ms) UNKNOWN_SCENARIO`));
      continue;
    }
    const t0 = Date.now();
    try {
      const res = await fn(loadedCfg, streamingReplies);
      results[name] = { ...res, durationMs: Date.now() - t0 };
    } catch (err) {
      results[name] = {
        ok: false,
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
        durationMs: Date.now() - t0,
      };
    }
    const r = results[name]!;
    console.log(
      redactSecrets(
        `[LIVE-UX] ${r.ok ? 'PASS' : 'FAIL'} | ${loadedCfg.model} | ${name} (${r.durationMs}ms) ${JSON.stringify(r.metrics ?? r.error)}`,
      ),
    );
  }

  const summary = {
    generatedAt: new Date().toISOString(),
    model: loadedCfg.model,
    apiFormat: loadedCfg.provider.apiFormat,
    streamingReplies,
    passed: Object.values(results).filter((r) => r.ok).length,
    total: Object.keys(results).length,
    results,
  };

  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, redactSecrets(JSON.stringify(summary, null, 2)));
  }
  console.log(redactSecrets(`[LIVE-UX] DONE ${summary.passed}/${summary.total} saved=${outPath || 'none'}`));

  if (strict && summary.passed < summary.total) {
    process.exitCode = 1;
  }
}

try {
  await main();
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`[LIVE-UX] ERROR ${redactSecrets(msg)}`);
  process.exitCode = 1;
}
