import http from 'node:http';
import https from 'node:https';

export const DEFAULT_AGY_MOUNT_PREFIX = '/plugins/agy-remote';
export const AGY_MAX_IMAGES_PER_MESSAGE = 8;
export const AGY_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const AGY_MAX_TOTAL_IMAGE_BYTES = 20 * 1024 * 1024;
export const AGY_SUPPORTED_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/svg+xml',
]);

const PROBE_TIMEOUT_MS = 1_500;
const RPC_TIMEOUT_MS = 8_000;
const MEDIA_RPC_TIMEOUT_MS = 30_000;
const SYSTEM_PROJECT_IDS = new Set(['default-cli-project', 'outside-of-project']);

export interface AgyImageMediaInput {
  mimeType: string;
  dataBase64: string;
  fileName?: string;
  sizeBytes?: number;
}

export function sniffAgyImageMime(buf: Buffer): string | null {
  if (!buf || buf.length < 4) return null;
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buf.length >= 6 &&
    buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) && buf[5] === 0x61
  ) {
    return 'image/gif';
  }
  if (
    buf.length >= 12 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'image/webp';
  }
  const head = buf.subarray(0, Math.min(buf.length, 512)).toString('utf8').trimStart().toLowerCase();
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) {
    return 'image/svg+xml';
  }
  return null;
}

export function detectAgyImageMime(buf: Buffer, fileNameOrPath?: string): { ok: true; mimeType: string } | { ok: false; error: string } {
  const sniffed = sniffAgyImageMime(buf);
  if (sniffed && AGY_SUPPORTED_IMAGE_MIMES.has(sniffed)) {
    return { ok: true, mimeType: sniffed };
  }
  const label = fileNameOrPath ? `"${fileNameOrPath}"` : 'image';
  const extMatch = typeof fileNameOrPath === 'string' ? /\.([a-z0-9]+)$/i.exec(fileNameOrPath.trim()) : null;
  const extNote = extMatch?.[1] ? ` (extension .${extMatch[1].toLowerCase()})` : '';
  return {
    ok: false,
    error: `Unsupported or invalid image file ${label}${extNote}: supported formats are PNG, JPEG, WebP, GIF, and SVG`,
  };
}

export function buildAgyMediaPayload(
  images: AgyImageMediaInput[] | undefined,
): Array<{ mimeType: string; inlineData: string; description?: string }> {
  if (!images || images.length === 0) return [];
  if (images.length > AGY_MAX_IMAGES_PER_MESSAGE) {
    throw new Error(
      `Too many images (${images.length} > max ${AGY_MAX_IMAGES_PER_MESSAGE} per message)`,
    );
  }
  let totalBytes = 0;
  return images.map((img, idx) => {
    const rawMime = String(img?.mimeType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    const mimeType = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
    if (!AGY_SUPPORTED_IMAGE_MIMES.has(mimeType)) {
      throw new Error(
        `images[${idx}] has unsupported MIME type "${rawMime || 'unknown'}" (supported: PNG, JPEG, WebP, GIF, SVG)`,
      );
    }
    const cleanB64 = String(img?.dataBase64 ?? '').replace(/\s+/g, '');
    if (!cleanB64) {
      throw new Error(`images[${idx}] has empty base64 image data`);
    }
    const approxBytes =
      typeof img.sizeBytes === 'number' && Number.isFinite(img.sizeBytes) && img.sizeBytes > 0
        ? img.sizeBytes
        : Buffer.from(cleanB64, 'base64').length;
    if (approxBytes <= 0) {
      throw new Error(`images[${idx}] decoded to empty image data`);
    }
    if (approxBytes > AGY_MAX_IMAGE_BYTES) {
      throw new Error(
        `images[${idx}]${img.fileName ? ` (${img.fileName})` : ''} exceeds ${Math.round(AGY_MAX_IMAGE_BYTES / (1024 * 1024))} MiB per-image limit (${(approxBytes / (1024 * 1024)).toFixed(2)} MiB)`,
      );
    }
    totalBytes += approxBytes;
    if (totalBytes > AGY_MAX_TOTAL_IMAGE_BYTES) {
      throw new Error(
        `Total image size exceeds ${Math.round(AGY_MAX_TOTAL_IMAGE_BYTES / (1024 * 1024))} MiB limit (${(totalBytes / (1024 * 1024)).toFixed(2)} MiB)`,
      );
    }
    const desc = typeof img.fileName === 'string' && img.fileName.trim() ? img.fileName.trim().slice(0, 200) : '';
    return {
      mimeType,
      inlineData: cleanB64,
      ...(desc ? { description: desc } : {}),
    };
  });
}

const ALLOWED_LAN_HOST_RE =
  /^(?:127\.0\.0\.1|localhost|::1|\[::1\]|host\.docker\.internal|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|[a-z0-9][a-z0-9.-]*\.(?:local|lan))$/i;

export interface NormalizedAgyUpstream {
  origin: string;
  projectId: string;
}

export interface AgyHttpJsonResult {
  status: number;
  data: Record<string, unknown>;
  contentType?: string;
}

export interface AgyHealthRaw {
  online: true;
  upstreamUrl: string;
  hubOnline: boolean;
  hubPid: number | null;
  runningCount: number;
  caffeinate: { enabled: boolean; pid: number | null; since: number | null };
  version: string | null;
}

export interface AgyProjectInfo {
  id: string;
  name: string;
  folders: string[];
  defaultBranch: string | null;
  isSystemBucket: boolean;
  url: string;
}

export interface AgyConversationSummary {
  id: string;
  title: string;
  summary: string;
  projectId: string | null;
  projectName: string | null;
  workspace: string | null;
  runState: string;
  cascadeStatus: string | null;
  isRunning: boolean;
  waitingForUser: boolean;
  stepCount: number | null;
  createTime: string | null;
  updateTime: string;
  archived: boolean;
  pinned: boolean;
  starred: boolean;
  tags: string[];
  url: string;
}

export interface AgyCompactTask {
  id: string;
  title: string;
  projectId: string | null;
  projectName: string | null;
  workspace: string | null;
  stepCount: number | null;
  updateTime: string;
  waitingForUser: boolean;
  isRunning: boolean;
  url: string;
}

export interface AgyEnrichedHealth extends AgyHealthRaw {
  waitingCount?: number;
  runningTasks: AgyCompactTask[];
  waitingTasks: AgyCompactTask[];
  recentTasks: AgyCompactTask[];
  enrichmentWarning?: string;
}

export interface AgyPendingInteraction {
  stepIndex: number;
  trajectoryId: string | null;
  type: string;
  status: string;
  requestedInteraction: unknown;
  summary: string;
}

export interface AgyConversationMessage {
  role: 'user' | 'assistant' | 'tool';
  stepIndex: number;
  createdAt: string | null;
  text?: string;
  imageCount?: number;
  tool?: string;
  status?: string;
  summary?: string;
}

export interface AgyConversationDetail extends AgyConversationSummary {
  totalSteps: number;
  trajectoryId: string | null;
  latestReply: string;
  pendingInteractions: AgyPendingInteraction[];
  messages: AgyConversationMessage[];
}

export interface ConnectRpcError extends Error {
  status?: number;
  rpcCode?: string;
}

/**
 * Normalize an AGY Remote upstream URL input.
 * Accepts an http/https loopback, Docker-internal, or LAN URL, optionally carrying `?project=<id>`.
 * Returns `{ origin, projectId }` or `null` when invalid / disallowed.
 */
export function normalizeAgyUpstreamInput(raw: string | undefined | null): NormalizedAgyUpstream | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'auto') return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.username || u.password) return null;
    const host = u.hostname.toLowerCase();
    if (!ALLOWED_LAN_HOST_RE.test(host)) return null;
    const origin = `${u.protocol}//${u.host}`;
    const rawProject = u.searchParams.get('project')?.trim() || '';
    const projectId = rawProject && /^[A-Za-z0-9._-]{1,128}$/.test(rawProject) ? rawProject : '';
    return { origin, projectId };
  } catch {
    return null;
  }
}

export function isAllowedUpstreamUrl(raw: string | undefined | null): string | null {
  return normalizeAgyUpstreamInput(raw)?.origin ?? null;
}

function stripFileScheme(uri: unknown): string {
  if (typeof uri !== 'string' || !uri) return '';
  if (uri.startsWith('file://')) {
    try {
      return decodeURIComponent(new URL(uri).pathname);
    } catch {
      return uri.slice('file://'.length);
    }
  }
  return uri;
}

function folderBasename(p: string): string {
  if (!p) return '';
  const cleaned = p.replace(/\/+$/, '');
  const idx = cleaned.lastIndexOf('/');
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
}

function clipText(text: unknown, maxChars = 1500): string {
  const s = String(text ?? '').trim();
  if (!s || s.length <= maxChars) return s;
  return `${s.slice(0, Math.max(0, maxChars - 1))}…`;
}

function compactSummary(text: unknown, maxChars = 80): string {
  return clipText(String(text ?? '').replace(/\s+/g, ' '), maxChars);
}

function safeTimestampMs(value: unknown): number {
  if (!value) return 0;
  const ms = Date.parse(String(value));
  return Number.isFinite(ms) ? ms : 0;
}

function parseJsonResponse(
  text: string,
  statusCode: number,
  targetUrl: string,
): { parsed: Record<string, unknown> | null; isHtml: boolean; parseError?: string } {
  const trimmed = text.trim();
  if (!trimmed) return { parsed: {}, isHtml: false };
  if (/^<!doctype html|^<html/i.test(trimmed)) return { parsed: null, isHtml: true };
  try {
    const val = JSON.parse(trimmed) as unknown;
    return {
      parsed: val && typeof val === 'object' && !Array.isArray(val)
        ? (val as Record<string, unknown>)
        : { value: val },
      isHtml: false,
    };
  } catch {
    return {
      parsed: null,
      isHtml: false,
      parseError: `Invalid JSON from ${targetUrl} (HTTP ${statusCode})`,
    };
  }
}

export function httpGetJson(
  baseUrl: string,
  reqPath: string,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<AgyHttpJsonResult> {
  return new Promise((resolve, reject) => {
    const u = new URL(reqPath, baseUrl);
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        method: 'GET',
        timeout: timeoutMs,
        headers: { Accept: 'application/json' },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const status = res.statusCode ?? 0;
          const { parsed, isHtml, parseError } = parseJsonResponse(text, status, u.toString());
          if (status === 503 && isHtml) {
            reject(new Error('Antigravity desktop hub is offline'));
            return;
          }
          if (parseError) {
            reject(new Error(parseError));
            return;
          }
          if (isHtml) {
            reject(new Error(`Unexpected HTML response from ${u.pathname} (HTTP ${status})`));
            return;
          }
          resolve({ status, data: parsed ?? {} });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('probe timeout')));
    req.on('error', reject);
    req.end();
  });
}

export function httpPostJson(
  baseUrl: string,
  reqPath: string,
  bodyObj: unknown,
  timeoutMs = 4_000,
  extraHeaders: Record<string, string> = {},
): Promise<AgyHttpJsonResult> {
  return new Promise((resolve, reject) => {
    const u = new URL(reqPath, baseUrl);
    const payload = Buffer.from(JSON.stringify(bodyObj ?? {}), 'utf8');
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        method: 'POST',
        timeout: timeoutMs,
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'Content-Length': String(payload.length),
          ...extraHeaders,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const status = res.statusCode ?? 0;
          const { parsed, isHtml } = parseJsonResponse(text, status, u.toString());
          if (isHtml) {
            resolve({
              status,
              data: { raw: text, isHtml: true },
              contentType: String(res.headers['content-type'] ?? ''),
            });
            return;
          }
          resolve({
            status,
            data: parsed ?? { raw: text },
            contentType: String(res.headers['content-type'] ?? ''),
          });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('request timeout')));
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

export type AgyConnectRpcFn = (
  servicePath: string,
  payload?: Record<string, unknown>,
  timeoutMs?: number,
) => Promise<Record<string, unknown>>;

/**
 * Validate a Connect-RPC JSON response from HTTP or Tunnel transport and throw
 * a normalized ConnectRpcError on non-2xx or HTML offline responses.
 */
export function assertConnectRpcResponse(
  servicePath: string,
  status: number,
  data: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const rawText = typeof data?.raw === 'string' ? data.raw.trim() : '';
  const isHtml = Boolean(data?.isHtml) || (rawText.length > 0 && /^<!doctype html|^<html/i.test(rawText));
  if (status === 503 || isHtml) {
    const err = new Error('Antigravity desktop hub is offline') as ConnectRpcError;
    err.status = status || 503;
    throw err;
  }
  if (status < 200 || status >= 300) {
    const code = typeof data?.code === 'string' ? data.code : '';
    const msg =
      typeof data?.message === 'string'
        ? data.message
        : typeof data?.error === 'string'
          ? data.error
          : rawText || `HTTP ${status}`;
    const detail = code && !msg.includes(code) ? `${code}: ${msg}` : msg;
    const err = new Error(`Antigravity RPC ${servicePath} failed: ${detail}`) as ConnectRpcError;
    err.status = status;
    if (code) err.rpcCode = code;
    throw err;
  }
  return data ?? {};
}

export function createHttpConnectRpc(baseUrl: string): AgyConnectRpcFn {
  return (servicePath, payload = {}, timeoutMs = RPC_TIMEOUT_MS) =>
    callConnectRpc(baseUrl, servicePath, payload, timeoutMs);
}

export async function callConnectRpc(
  baseUrl: string,
  servicePath: string,
  payload: Record<string, unknown> = {},
  timeoutMs = RPC_TIMEOUT_MS,
): Promise<Record<string, unknown>> {
  const res = await httpPostJson(baseUrl, servicePath, payload, timeoutMs, {
    'Connect-Protocol-Version': '1',
  });
  return assertConnectRpcResponse(servicePath, res.status, res.data);
}

export async function fetchAgyHealthRaw(baseUrl: string, timeoutMs = 2_500): Promise<AgyHealthRaw> {
  const res = await httpGetJson(baseUrl, '/__agy_health', timeoutMs);
  if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`);
  const caff = (res.data?.caffeinate ?? {}) as Record<string, unknown>;
  return {
    online: true,
    upstreamUrl: baseUrl,
    hubOnline: Boolean(res.data?.hubOnline),
    hubPid: typeof res.data?.hubPid === 'number' ? res.data.hubPid : null,
    runningCount: typeof res.data?.runningCount === 'number' ? res.data.runningCount : 0,
    caffeinate: {
      enabled: Boolean(caff.enabled),
      pid: typeof caff.pid === 'number' ? caff.pid : null,
      since: typeof caff.since === 'number' ? caff.since : null,
    },
    version: typeof res.data?.version === 'string' ? res.data.version : null,
  };
}

function normalizeProject(raw: Record<string, unknown>, idFallback: string, mountPrefix: string): AgyProjectInfo {
  const id = String(raw?.id || idFallback || '').trim();
  const resources = (
    (raw?.projectResources as Record<string, unknown> | undefined)?.resources ?? []
  ) as Array<Record<string, unknown>>;
  const folders: string[] = [];
  let defaultBranch = '';
  for (const r of Array.isArray(resources) ? resources : []) {
    const gf = (r?.gitFolder ?? r?.folder ?? null) as Record<string, unknown> | null;
    if (gf?.folderUri) {
      const p = stripFileScheme(gf.folderUri);
      if (p && !folders.includes(p)) folders.push(p);
    }
    if (!defaultBranch && typeof gf?.defaultBranch === 'string' && gf.defaultBranch) {
      defaultBranch = gf.defaultBranch;
    }
  }
  const name = String(raw?.name || (folders[0] ? folderBasename(folders[0]) : id) || id).trim();
  return {
    id,
    name,
    folders,
    defaultBranch: defaultBranch || null,
    isSystemBucket: SYSTEM_PROJECT_IDS.has(id),
    url: `${mountPrefix}/?project=${encodeURIComponent(id)}`,
  };
}

export async function listAgyProjectsWithRpc(
  rpc: AgyConnectRpcFn,
  opts: { mountPrefix?: string } = {},
): Promise<AgyProjectInfo[]> {
  const mountPrefix = opts.mountPrefix ?? DEFAULT_AGY_MOUNT_PREFIX;
  const listed = await rpc('/exa.language_server_pb.LanguageServerService/ListProjects', {});
  const ids = Array.isArray(listed?.projectIds)
    ? listed.projectIds.filter((x): x is string => typeof x === 'string' && x.length > 0)
    : [];
  if (ids.length === 0) return [];

  let projectsRaw: Array<Record<string, unknown>> = [];
  try {
    const read = await rpc('/exa.language_server_pb.LanguageServerService/ReadProjects', { ids });
    if (Array.isArray(read?.projects)) {
      projectsRaw = read.projects as Array<Record<string, unknown>>;
    }
  } catch {
    const settled = await Promise.allSettled(
      ids.map((id) => rpc('/exa.language_server_pb.LanguageServerService/ReadProject', { id })),
    );
    projectsRaw = settled.map((item, idx) =>
      item.status === 'fulfilled' && item.value?.project && typeof item.value.project === 'object'
        ? (item.value.project as Record<string, unknown>)
        : { id: ids[idx]! },
    );
  }

  const byId = new Map<string, AgyProjectInfo>();
  for (const raw of projectsRaw) {
    const norm = normalizeProject(raw, String(raw?.id ?? ''), mountPrefix);
    if (norm.id) byId.set(norm.id, norm);
  }
  const result = ids.map((id) => byId.get(id) ?? normalizeProject({ id }, id, mountPrefix));
  return result.sort((a, b) => {
    if (a.isSystemBucket !== b.isSystemBucket) return a.isSystemBucket ? 1 : -1;
    return a.name.localeCompare(b.name);
  });
}

export async function listAgyProjects(
  baseUrl: string,
  opts: { mountPrefix?: string } = {},
): Promise<AgyProjectInfo[]> {
  return listAgyProjectsWithRpc(createHttpConnectRpc(baseUrl), opts);
}

export async function resolveAgyProjectId(
  baseUrl: string,
  opts: { projectId?: string; projectName?: string; defaultProjectId?: string } = {},
): Promise<string | undefined> {
  const explicitId = typeof opts.projectId === 'string' ? opts.projectId.trim() : '';
  if (explicitId) return explicitId;
  const query = typeof opts.projectName === 'string' ? opts.projectName.trim() : '';
  if (query) {
    const qLow = query.toLowerCase();
    const projects = await listAgyProjects(baseUrl);
    const byId = projects.find((p) => p.id.toLowerCase() === qLow);
    if (byId) return byId.id;
    const byExactName = projects.find((p) => p.name.toLowerCase() === qLow);
    if (byExactName) return byExactName.id;
    const byBasename = projects.find((p) => p.folders.some((f) => folderBasename(f).toLowerCase() === qLow));
    if (byBasename) return byBasename.id;
    const bySub = projects.find(
      (p) => p.name.toLowerCase().includes(qLow) || p.folders.some((f) => f.toLowerCase().includes(qLow)),
    );
    if (bySub) return bySub.id;
    throw new Error(`Project not found matching "${query}"`);
  }
  const fallback = typeof opts.defaultProjectId === 'string' ? opts.defaultProjectId.trim() : '';
  return fallback || undefined;
}

export async function getAllCascadeTrajectoriesWithRpc(
  rpc: AgyConnectRpcFn,
  timeoutMs = RPC_TIMEOUT_MS,
): Promise<Record<string, Record<string, unknown>>> {
  const res = await rpc(
    '/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories',
    {},
    timeoutMs,
  );
  return res?.trajectorySummaries && typeof res.trajectorySummaries === 'object'
    ? (res.trajectorySummaries as Record<string, Record<string, unknown>>)
    : {};
}

export async function getAllCascadeTrajectories(
  baseUrl: string,
  timeoutMs = RPC_TIMEOUT_MS,
): Promise<Record<string, Record<string, unknown>>> {
  return getAllCascadeTrajectoriesWithRpc(createHttpConnectRpc(baseUrl), timeoutMs);
}

/**
 * Resolve `projectId`, `projectName`, `title`, and `workspace` for a conversation
 * over any Connect-RPC transport (HTTP or Tunnel) so trigger events carry full metadata.
 */
export async function resolveAgyConversationProjectMeta(
  rpc: AgyConnectRpcFn,
  opts: {
    conversationId: string;
    title?: string;
    workspace?: string;
    projectId?: string;
    projectName?: string;
    projects?: AgyProjectInfo[];
    mountPrefix?: string;
  },
): Promise<{
  projectId?: string;
  projectName?: string;
  title?: string;
  workspace?: string;
  projects?: AgyProjectInfo[];
}> {
  const convId = String(opts.conversationId || '').trim();
  let projectId = typeof opts.projectId === 'string' ? opts.projectId.trim() : '';
  let projectName = typeof opts.projectName === 'string' ? opts.projectName.trim() : '';
  let title = typeof opts.title === 'string' ? opts.title.trim() : '';
  const workspace = typeof opts.workspace === 'string' ? opts.workspace.trim() : '';
  let projects = opts.projects;

  const extractConvFields = (conv: Record<string, unknown> | undefined) => {
    if (!conv || typeof conv !== 'object') return;
    const target = (conv.conversation && typeof conv.conversation === 'object'
      ? conv.conversation
      : conv) as Record<string, unknown>;
    const meta = (target.metadata ?? {}) as Record<string, unknown>;
    const ann = (target.annotations ?? {}) as Record<string, unknown>;
    const st = (target.state ?? {}) as Record<string, unknown>;
    if (!projectId && typeof meta.projectId === 'string' && meta.projectId.trim()) {
      projectId = meta.projectId.trim();
    }
    if (!title) {
      const candidate = String(ann.title || st.summary || '').trim();
      if (candidate) title = compactSummary(candidate, 100);
    }
  };

  if (convId && (!projectId || !title)) {
    try {
      const conv = await rpc('/product.v1.ConversationService/GetConversation', { conversationId: convId }, 3_500);
      extractConvFields(conv);
    } catch {
      // fallback to ListConversations below
    }
    if (!projectId) {
      try {
        const listed = await rpc(
          '/product.v1.ConversationService/ListConversations',
          { pageSize: 40, includeArchived: true },
          3_500,
        );
        const items = Array.isArray(listed?.conversations)
          ? (listed.conversations as Array<Record<string, unknown>>)
          : [];
        const matched = items.find((c) => String(c?.id || '').trim() === convId);
        extractConvFields(matched);
      } catch {
        // best-effort fallback
      }
    }
  }

  if (!projectName || (!projectId && workspace)) {
    if (!projects) {
      try {
        projects = await listAgyProjectsWithRpc(rpc, { mountPrefix: opts.mountPrefix });
      } catch {
        projects = undefined;
      }
    }
    if (projects && projects.length > 0) {
      if (projectId) {
        const byId = projects.find((p) => p.id === projectId);
        if (byId?.name) projectName = byId.name;
      }
      if (!projectId && workspace) {
        const normWs = workspace.replace(/\/+$/, '');
        const byFolder = projects.find((p) =>
          p.folders.some((f) => {
            const nf = f.replace(/\/+$/, '');
            return nf === normWs || normWs.startsWith(`${nf}/`);
          }),
        );
        if (byFolder) {
          projectId = byFolder.id;
          if (!projectName && byFolder.name) projectName = byFolder.name;
        }
      }
    }
    if (!projectName && workspace) {
      projectName = folderBasename(workspace);
    }
  }

  return {
    ...(projectId ? { projectId } : {}),
    ...(projectName ? { projectName } : {}),
    ...(title ? { title } : {}),
    ...(workspace ? { workspace } : {}),
    ...(projects ? { projects } : {}),
  };
}

function normalizeConversationItem(
  conv: Record<string, unknown>,
  traj: Record<string, unknown> | undefined,
  projectMap: Map<string, AgyProjectInfo>,
  mountPrefix: string,
): AgyConversationSummary {
  const id = String(conv?.id || '').trim();
  const metadata = (conv?.metadata ?? {}) as Record<string, unknown>;
  const state = (conv?.state ?? {}) as Record<string, unknown>;
  const annotations = (conv?.annotations ?? {}) as Record<string, unknown>;
  const projectId = String(metadata.projectId || '').trim();
  const projectName = projectId ? projectMap.get(projectId)?.name || '' : '';
  const runState = String(state.runState || 'RUN_STATE_IDLE');
  const cascadeStatus = String(traj?.status || '');
  const title = compactSummary(annotations.title || state.summary || traj?.summary || '未命名对话', 100);
  const summary = compactSummary(state.summary || traj?.summary || '', 240);
  const workspaces = Array.isArray(traj?.workspaces) ? (traj.workspaces as Array<Record<string, unknown>>) : [];
  const workspace = stripFileScheme(workspaces[0]?.workspaceFolderAbsoluteUri);
  const isRunning = runState === 'RUN_STATE_RUNNING' || cascadeStatus === 'CASCADE_RUN_STATUS_RUNNING';
  const waitingForUser = cascadeStatus === 'CASCADE_RUN_STATUS_WAITING_FOR_USER';
  const tags = Array.isArray(annotations.tags)
    ? (annotations.tags as string[])
    : Array.isArray(metadata.tags)
      ? (metadata.tags as string[])
      : [];
  return {
    id,
    title,
    summary,
    projectId: projectId || null,
    projectName: projectName || null,
    workspace: workspace || null,
    runState,
    cascadeStatus: cascadeStatus || null,
    isRunning,
    waitingForUser,
    stepCount: typeof traj?.stepCount === 'number' ? traj.stepCount : null,
    createTime: (typeof metadata.createTime === 'string' ? metadata.createTime : null)
      ?? (typeof traj?.createdTime === 'string' ? traj.createdTime : null),
    updateTime: String(state.updateTime || traj?.lastModifiedTime || ''),
    archived: Boolean(annotations.archived),
    pinned: Boolean(annotations.pinned),
    starred: Boolean(annotations.starred),
    tags,
    url: `${mountPrefix}/c/${encodeURIComponent(id)}`,
  };
}

export async function listAgyConversations(
  baseUrl: string,
  opts: {
    projectId?: string;
    projectName?: string;
    defaultProjectId?: string;
    status?: string;
    query?: string;
    includeArchived?: boolean;
    limit?: number;
    mountPrefix?: string;
  } = {},
): Promise<AgyConversationSummary[]> {
  const mountPrefix = opts.mountPrefix ?? DEFAULT_AGY_MOUNT_PREFIX;
  const safeLimit = Math.max(1, Math.min(100, Number.isFinite(Number(opts.limit)) ? Math.floor(Number(opts.limit)) : 20));
  const resolvedProjectId =
    opts.projectId || opts.projectName
      ? await resolveAgyProjectId(baseUrl, {
          projectId: opts.projectId,
          projectName: opts.projectName,
          defaultProjectId: opts.defaultProjectId,
        })
      : undefined;

  const listBody: Record<string, unknown> = {
    pageSize: Math.min(100, Math.max(safeLimit * 3, 40)),
    includeArchived: Boolean(opts.includeArchived),
    ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
  };

  const [convRes, trajRes, projectsRes] = await Promise.allSettled([
    callConnectRpc(baseUrl, '/product.v1.ConversationService/ListConversations', listBody),
    getAllCascadeTrajectories(baseUrl),
    listAgyProjects(baseUrl, { mountPrefix }),
  ]);

  if (convRes.status === 'rejected') {
    throw convRes.reason;
  }

  const rawList = Array.isArray(convRes.value?.conversations)
    ? (convRes.value.conversations as Array<Record<string, unknown>>)
    : [];
  const trajMap = trajRes.status === 'fulfilled' ? trajRes.value : {};
  const projectMap = new Map(
    (projectsRes.status === 'fulfilled' ? projectsRes.value : []).map((p) => [p.id, p]),
  );

  const normalized = rawList
    .filter((c) => c?.id)
    .map((c) => normalizeConversationItem(c, trajMap[String(c.id)], projectMap, mountPrefix));

  const statusFilter = String(opts.status || 'all').trim().toLowerCase();
  const qLow = String(opts.query || '').trim().toLowerCase();

  const filtered = normalized.filter((item) => {
    if (statusFilter === 'running' && !item.isRunning) return false;
    if (statusFilter === 'waiting' && !item.waitingForUser) return false;
    if (statusFilter === 'active' && !(item.isRunning || item.waitingForUser)) return false;
    if (statusFilter === 'idle' && (item.isRunning || item.waitingForUser)) return false;
    if (qLow) {
      const hay = `${item.id} ${item.title} ${item.summary} ${item.projectName ?? ''} ${item.workspace ?? ''}`.toLowerCase();
      if (!hay.includes(qLow)) return false;
    }
    return true;
  });

  filtered.sort((a, b) => {
    const rankA = a.waitingForUser ? 2 : a.isRunning ? 1 : 0;
    const rankB = b.waitingForUser ? 2 : b.isRunning ? 1 : 0;
    if (rankB !== rankA) return rankB - rankA;
    return safeTimestampMs(b.updateTime) - safeTimestampMs(a.updateTime);
  });

  return filtered.slice(0, safeLimit);
}

function compactTask(item: AgyConversationSummary): AgyCompactTask {
  return {
    id: item.id,
    title: item.title,
    projectId: item.projectId,
    projectName: item.projectName,
    workspace: item.workspace,
    stepCount: item.stepCount,
    updateTime: item.updateTime,
    waitingForUser: item.waitingForUser,
    isRunning: item.isRunning,
    url: item.url,
  };
}

export async function getAgyEnrichedStatus(
  baseUrl: string,
  opts: { mountPrefix?: string } = {},
): Promise<AgyEnrichedHealth> {
  const mountPrefix = opts.mountPrefix ?? DEFAULT_AGY_MOUNT_PREFIX;
  const health = await fetchAgyHealthRaw(baseUrl);
  if (!health.hubOnline) {
    return {
      ...health,
      waitingCount: 0,
      runningTasks: [],
      waitingTasks: [],
      recentTasks: [],
    };
  }
  try {
    const tasks = await listAgyConversations(baseUrl, { status: 'all', limit: 30, mountPrefix });
    const runningTasks = tasks.filter((t) => t.isRunning).map(compactTask);
    const waitingTasks = tasks.filter((t) => t.waitingForUser).map(compactTask);
    const recentTasks = tasks.slice(0, 5).map(compactTask);
    return {
      ...health,
      runningCount: Math.max(health.runningCount, runningTasks.length),
      waitingCount: waitingTasks.length,
      runningTasks,
      waitingTasks,
      recentTasks,
    };
  } catch (err) {
    return {
      ...health,
      waitingCount: 0,
      runningTasks: [],
      waitingTasks: [],
      recentTasks: [],
      enrichmentWarning: err instanceof Error ? err.message : String(err),
    };
  }
}

function summarizeToolStep(step: Record<string, unknown>): { tool: string; status: string; summary: string } {
  const type = String(step?.type || '');
  const status = String(step?.status || '');
  const rc = step?.runCommand as Record<string, unknown> | undefined;
  if (rc) {
    const cmd = rc.commandLine || rc.command || rc.toolSummary || '';
    return { tool: 'run_command', status, summary: compactSummary(cmd, 140) };
  }
  const vf = step?.viewFile as Record<string, unknown> | undefined;
  if (vf) return { tool: 'view_file', status, summary: compactSummary(vf.absolutePath || vf.path || '', 140) };
  const wf = step?.writeToFile as Record<string, unknown> | undefined;
  if (wf) return { tool: 'write_file', status, summary: compactSummary(wf.targetFile || wf.path || '', 140) };
  const rf = step?.replaceFileContent as Record<string, unknown> | undefined;
  if (rf) return { tool: 'edit_file', status, summary: compactSummary(rf.targetFile || rf.path || '', 140) };
  const gen = step?.generic as Record<string, unknown> | undefined;
  if (gen?.toolName) return { tool: String(gen.toolName), status, summary: compactSummary(gen.summary || '', 140) };
  return { tool: type.replace(/^CORTEX_STEP_TYPE_/, '').toLowerCase() || 'tool', status, summary: '' };
}

function summarizeInteraction(step: Record<string, unknown>): string {
  const ri = (step?.requestedInteraction as Record<string, unknown> | undefined)?.interaction as
    | Record<string, unknown>
    | undefined;
  const perm = ri?.permission as Record<string, unknown> | undefined;
  if (perm) return compactSummary(perm.reason || perm.command || perm.target || '需要授权操作', 180);
  const ask = ri?.askQuestion as Record<string, unknown> | undefined;
  if (ask) {
    const qs = Array.isArray(ask.questions) ? (ask.questions as Array<Record<string, unknown>>) : [];
    const first = qs[0]?.question || qs[0]?.prompt || '等待用户回答问题';
    return compactSummary(first, 180);
  }
  const rc = step?.runCommand as Record<string, unknown> | undefined;
  if (rc?.commandLine) return compactSummary(`等待执行命令确认: ${String(rc.commandLine)}`, 180);
  return compactSummary(String(step?.type ?? '').replace(/^CORTEX_STEP_TYPE_/, '') || '等待用户操作', 180);
}

export async function getAgyConversationDetail(
  baseUrl: string,
  conversationId: string,
  opts: {
    maxMessages?: number;
    includeTools?: boolean;
    maxCharsPerMessage?: number;
    mountPrefix?: string;
  } = {},
): Promise<AgyConversationDetail> {
  const cleanId = String(conversationId || '').trim();
  if (!cleanId) throw new Error('conversationId is required');
  const mountPrefix = opts.mountPrefix ?? DEFAULT_AGY_MOUNT_PREFIX;
  const includeTools = opts.includeTools !== false;
  const safeMaxMessages = Math.max(
    1,
    Math.min(50, Number.isFinite(Number(opts.maxMessages)) ? Math.floor(Number(opts.maxMessages)) : 12),
  );
  const safeMaxChars = Math.max(
    100,
    Math.min(8000, Number.isFinite(Number(opts.maxCharsPerMessage)) ? Math.floor(Number(opts.maxCharsPerMessage)) : 1500),
  );

  const [convRes, stepsRes, trajRes, projectsRes] = await Promise.allSettled([
    callConnectRpc(baseUrl, '/product.v1.ConversationService/GetConversation', { conversationId: cleanId }),
    callConnectRpc(baseUrl, '/exa.language_server_pb.LanguageServerService/GetCascadeTrajectorySteps', {
      cascadeId: cleanId,
      stepOffset: 0,
    }),
    getAllCascadeTrajectories(baseUrl),
    listAgyProjects(baseUrl, { mountPrefix }),
  ]);

  if (convRes.status === 'rejected' && stepsRes.status === 'rejected') {
    throw convRes.reason;
  }

  const conv = convRes.status === 'fulfilled' ? convRes.value : { id: cleanId };
  const trajMap = trajRes.status === 'fulfilled' ? trajRes.value : {};
  const traj = trajMap[cleanId];
  const projectMap = new Map(
    (projectsRes.status === 'fulfilled' ? projectsRes.value : []).map((p) => [p.id, p]),
  );
  const meta = normalizeConversationItem(conv, traj, projectMap, mountPrefix);

  const steps =
    stepsRes.status === 'fulfilled' && Array.isArray(stepsRes.value?.steps)
      ? (stepsRes.value.steps as Array<Record<string, unknown>>)
      : [];

  const extracted: AgyConversationMessage[] = [];
  const pendingInteractions: AgyPendingInteraction[] = [];
  let latestReply = '';

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (!step || typeof step !== 'object') continue;
    const type = String(step.type || '');
    const status = String(step.status || '');
    const stepMeta = step.metadata as Record<string, unknown> | undefined;
    const createdAt = typeof stepMeta?.createdAt === 'string' ? stepMeta.createdAt : null;
    const srcInfo = stepMeta?.sourceTrajectoryStepInfo as Record<string, unknown> | undefined;
    const trajectoryId =
      (typeof srcInfo?.trajectoryId === 'string' ? srcInfo.trajectoryId : null)
      ?? (typeof traj?.trajectoryId === 'string' ? traj.trajectoryId : null);

    if (status.includes('WAITING') || step.requestedInteraction) {
      pendingInteractions.push({
        stepIndex: i,
        trajectoryId,
        type,
        status,
        requestedInteraction: step.requestedInteraction ?? null,
        summary: summarizeInteraction(step),
      });
    }

    if (type === 'CORTEX_STEP_TYPE_USER_INPUT') {
      const ui = step.userInput as Record<string, unknown> | undefined;
      const items = Array.isArray(ui?.items) ? (ui.items as Array<Record<string, unknown>>) : [];
      const media = Array.isArray(ui?.media) ? (ui.media as Array<Record<string, unknown>>) : [];
      const text = items
        .map((it) => (typeof it?.text === 'string' ? it.text : ''))
        .filter(Boolean)
        .join('\n')
        .trim();
      const imageLabels = media
        .map((m) => String(m?.description || m?.displayName || m?.mimeType || 'image').trim())
        .filter(Boolean);
      const displayText = text || (imageLabels.length > 0 ? imageLabels.map((l) => `[image: ${l}]`).join(' ') : '');
      if (displayText) {
        extracted.push({
          role: 'user',
          stepIndex: i,
          createdAt,
          text: clipText(displayText, safeMaxChars),
          ...(media.length > 0 ? { imageCount: media.length } : {}),
        });
      }
      continue;
    }

    if (type === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE') {
      const pr = step.plannerResponse as Record<string, unknown> | undefined;
      const reply = String(pr?.modifiedResponse || pr?.response || '').trim();
      if (reply) {
        latestReply = reply;
        extracted.push({ role: 'assistant', stepIndex: i, createdAt, text: clipText(reply, safeMaxChars) });
      }
      continue;
    }

    if (includeTools && type && type !== 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE') {
      const toolInfo = summarizeToolStep(step);
      extracted.push({
        role: 'tool',
        stepIndex: i,
        createdAt,
        tool: toolInfo.tool,
        status: toolInfo.status,
        summary: toolInfo.summary,
      });
    }
  }

  return {
    ...meta,
    totalSteps: steps.length || meta.stepCount || 0,
    trajectoryId: typeof traj?.trajectoryId === 'string' ? traj.trajectoryId : null,
    latestReply: clipText(latestReply, safeMaxChars),
    pendingInteractions,
    messages: extracted.slice(-safeMaxMessages),
  };
}

export async function createAgyTask(
  baseUrl: string,
  opts: {
    prompt?: string;
    images?: AgyImageMediaInput[];
    projectId?: string;
    projectName?: string;
    defaultProjectId?: string;
    title?: string;
    model?: string;
    tags?: string[];
    environmentId?: string;
    mountPrefix?: string;
  } = {},
): Promise<{
  ok: true;
  id: string;
  title: string;
  projectId: string | null;
  projectName: string | null;
  runState: string;
  imageCount?: number;
  url: string;
}> {
  const mountPrefix = opts.mountPrefix ?? DEFAULT_AGY_MOUNT_PREFIX;
  const cleanPrompt = typeof opts.prompt === 'string' ? opts.prompt.trim() : '';
  const mediaPayload = buildAgyMediaPayload(opts.images);
  const hasImages = mediaPayload.length > 0;
  const resolvedProjectId = await resolveAgyProjectId(baseUrl, {
    projectId: opts.projectId,
    projectName: opts.projectName,
    defaultProjectId: opts.defaultProjectId,
  });
  // Antigravity's CreateConversation currently returns 501 for inline media prompt parts.
  // When images are attached, create the conversation without prompt first, then dispatch
  // text + inline media via LanguageServerService/SendUserCascadeMessage.
  const body: Record<string, unknown> = {
    ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
    ...(typeof opts.environmentId === 'string' && opts.environmentId.trim()
      ? { environmentId: opts.environmentId.trim() }
      : {}),
    ...(typeof opts.title === 'string' && opts.title.trim() ? { title: opts.title.trim().slice(0, 120) } : {}),
    ...(typeof opts.model === 'string' && opts.model.trim() ? { model: opts.model.trim() } : {}),
    ...(Array.isArray(opts.tags) && opts.tags.length > 0
      ? { tags: opts.tags.filter((t) => typeof t === 'string' && t.trim()).map((t) => t.trim().slice(0, 32)).slice(0, 16) }
      : {}),
    ...(!hasImages && cleanPrompt ? { prompt: [{ text: cleanPrompt }] } : {}),
  };

  const res = await callConnectRpc(baseUrl, '/product.v1.ConversationService/CreateConversation', body, 15_000);
  const conv = (res?.conversation && typeof res.conversation === 'object'
    ? res.conversation
    : res) as Record<string, unknown>;
  const id = String(conv?.id || '').trim();
  if (!id) throw new Error('Antigravity CreateConversation returned no conversation id');

  if (hasImages) {
    try {
      await callConnectRpc(
        baseUrl,
        '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage',
        {
          cascadeId: id,
          items: cleanPrompt ? [{ text: cleanPrompt }] : [],
          media: mediaPayload,
        },
        MEDIA_RPC_TIMEOUT_MS,
      );
    } catch (err) {
      await callConnectRpc(baseUrl, '/product.v1.ConversationService/DeleteConversation', { conversationId: id }, 5_000).catch(
        () => undefined,
      );
      throw err;
    }
  }

  let projName: string | null = null;
  if (resolvedProjectId) {
    try {
      const projects = await listAgyProjects(baseUrl, { mountPrefix });
      projName = projects.find((p) => p.id === resolvedProjectId)?.name ?? null;
    } catch {}
  }

  const ann = (conv?.annotations ?? {}) as Record<string, unknown>;
  const st = (conv?.state ?? {}) as Record<string, unknown>;
  const meta = (conv?.metadata ?? {}) as Record<string, unknown>;
  return {
    ok: true,
    id,
    title: compactSummary(ann.title || opts.title || st.summary || cleanPrompt || '新任务', 100),
    projectId: (typeof meta.projectId === 'string' && meta.projectId) || resolvedProjectId || null,
    projectName: projName,
    runState: hasImages ? 'RUN_STATE_RUNNING' : String(st.runState || (cleanPrompt ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE')),
    ...(hasImages ? { imageCount: mediaPayload.length } : {}),
    url: `${mountPrefix}/c/${encodeURIComponent(id)}`,
  };
}

export async function sendAgyMessage(
  baseUrl: string,
  opts: {
    conversationId: string;
    prompt?: string;
    images?: AgyImageMediaInput[];
    cascadeConfig?: Record<string, unknown>;
    mountPrefix?: string;
  },
): Promise<{ ok: true; conversationId: string; imageCount?: number; url: string }> {
  const mountPrefix = opts.mountPrefix ?? DEFAULT_AGY_MOUNT_PREFIX;
  const cleanId = String(opts.conversationId || '').trim();
  const cleanPrompt = typeof opts.prompt === 'string' ? opts.prompt.trim() : '';
  const mediaPayload = buildAgyMediaPayload(opts.images);
  if (!cleanId) throw new Error('conversationId is required');
  if (!cleanPrompt && mediaPayload.length === 0) throw new Error('prompt or images is required');

  const body: Record<string, unknown> = {
    cascadeId: cleanId,
    items: cleanPrompt ? [{ text: cleanPrompt }] : [],
    ...(mediaPayload.length > 0 ? { media: mediaPayload } : {}),
    ...(opts.cascadeConfig && typeof opts.cascadeConfig === 'object' ? { cascadeConfig: opts.cascadeConfig } : {}),
  };
  await callConnectRpc(
    baseUrl,
    '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage',
    body,
    mediaPayload.length > 0 ? MEDIA_RPC_TIMEOUT_MS : 15_000,
  );
  return {
    ok: true,
    conversationId: cleanId,
    ...(mediaPayload.length > 0 ? { imageCount: mediaPayload.length } : {}),
    url: `${mountPrefix}/c/${encodeURIComponent(cleanId)}`,
  };
}

export async function cancelAgyTask(
  baseUrl: string,
  opts: { conversationId: string; killBackgroundTasks?: boolean; force?: boolean },
): Promise<{ ok: true; conversationId: string; forced: boolean }> {
  const cleanId = String(opts.conversationId || '').trim();
  if (!cleanId) throw new Error('conversationId is required');
  if (opts.force) {
    await callConnectRpc(baseUrl, '/exa.language_server_pb.LanguageServerService/ForceStopCascadeTree', {
      conversationId: cleanId,
    });
    return { ok: true, conversationId: cleanId, forced: true };
  }
  await callConnectRpc(baseUrl, '/exa.language_server_pb.LanguageServerService/CancelCascadeInvocation', {
    cascadeId: cleanId,
    killBackgroundTasks: opts.killBackgroundTasks !== false,
  });
  return { ok: true, conversationId: cleanId, forced: false };
}

export async function updateAgyConversation(
  baseUrl: string,
  opts: {
    conversationId: string;
    title?: string;
    archived?: boolean;
    pinned?: boolean;
    starred?: boolean;
    tags?: string[];
  },
): Promise<{ ok: true; conversationId: string; annotations: Record<string, unknown> }> {
  const cleanId = String(opts.conversationId || '').trim();
  if (!cleanId) throw new Error('conversationId is required');
  const annotations: Record<string, unknown> = {};
  if (typeof opts.title === 'string') annotations.title = opts.title.trim().slice(0, 120);
  if (typeof opts.archived === 'boolean') annotations.archived = opts.archived;
  if (typeof opts.pinned === 'boolean') annotations.pinned = opts.pinned;
  if (typeof opts.starred === 'boolean') annotations.starred = opts.starred;
  if (Array.isArray(opts.tags)) {
    annotations.tags = opts.tags
      .filter((t) => typeof t === 'string' && t.trim())
      .map((t) => t.trim().slice(0, 32))
      .slice(0, 16);
  }
  if (Object.keys(annotations).length === 0) {
    throw new Error('At least one annotation field must be provided');
  }
  const conv = await callConnectRpc(baseUrl, '/product.v1.ConversationService/UpdateConversation', {
    conversationId: cleanId,
    annotations,
  });
  return {
    ok: true,
    conversationId: cleanId,
    annotations: (conv?.annotations && typeof conv.annotations === 'object'
      ? conv.annotations
      : annotations) as Record<string, unknown>,
  };
}

export async function respondAgyInteraction(
  baseUrl: string,
  opts: {
    conversationId: string;
    trajectoryId?: string;
    stepIndex?: number;
    kind?: 'permission' | 'ask_question';
    allow?: boolean;
    scope?: string;
    denyReason?: string;
    responses?: unknown[];
    cancelled?: boolean;
  },
): Promise<{ ok: true; conversationId: string; trajectoryId: string; stepIndex: number; kind: 'permission' | 'ask_question' }> {
  const cleanId = String(opts.conversationId || '').trim();
  if (!cleanId) throw new Error('conversationId is required');

  let resolvedTrajectoryId = typeof opts.trajectoryId === 'string' ? opts.trajectoryId.trim() : '';
  let resolvedStepIndex = Number.isInteger(opts.stepIndex) ? (opts.stepIndex as number) : null;

  if (!resolvedTrajectoryId || resolvedStepIndex === null) {
    const detail = await getAgyConversationDetail(baseUrl, cleanId, { maxMessages: 4, includeTools: false });
    const latestPending = detail.pendingInteractions.at(-1);
    if (!latestPending) {
      throw new Error(`No pending interaction found for conversation ${cleanId}`);
    }
    if (!resolvedTrajectoryId) resolvedTrajectoryId = latestPending.trajectoryId || detail.trajectoryId || '';
    if (resolvedStepIndex === null) resolvedStepIndex = latestPending.stepIndex;
  }

  if (!resolvedTrajectoryId) {
    throw new Error(`Could not resolve trajectoryId for conversation ${cleanId}`);
  }

  const normalizedKind = opts.kind === 'ask_question' ? 'ask_question' : 'permission';
  const interaction: Record<string, unknown> = {
    trajectoryId: resolvedTrajectoryId,
    stepIndex: resolvedStepIndex,
    ...(normalizedKind === 'ask_question'
      ? {
          askQuestion: {
            responses: Array.isArray(opts.responses) ? opts.responses : [],
            cancelled: Boolean(opts.cancelled),
          },
        }
      : {
          permission: {
            allow: Boolean(opts.allow ?? true),
            scope: typeof opts.scope === 'string' && opts.scope ? opts.scope : 'PERMISSION_SCOPE_ONCE',
            ...(opts.denyReason ? { userDenyInstruction: String(opts.denyReason) } : {}),
          },
        }),
  };

  await callConnectRpc(baseUrl, '/exa.language_server_pb.LanguageServerService/HandleCascadeUserInteraction', {
    cascadeId: cleanId,
    interaction,
  });

  return {
    ok: true,
    conversationId: cleanId,
    trajectoryId: resolvedTrajectoryId,
    stepIndex: resolvedStepIndex,
    kind: normalizedKind,
  };
}
