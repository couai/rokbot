import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { sanitizeReleaseNotesByLocale } from '@rokbot/protocol';
import type { EventBus } from '../events/bus.js';
import type { FetchLike } from '../kernel/providers/types.js';
import type { HostUpdatesService } from '../server/updates.js';
import type { HostDatabase } from '../storage/db.js';
import { badRequest, HttpError } from '../util/http.js';
import type { BoxManager } from './client.js';

export interface BoxUpdaterConfig {
  upstreamImage: string;
  containerName: string;
  autoCheck: boolean;
  updatedAt: string;
}

export interface ParsedImageRef {
  raw: string;
  registry: string;
  registryHost: string;
  repository: string;
  tag: string;
  digest: string | null;
  isLocalOnly: boolean;
}

export interface BoxUpdateStatus {
  configuredImage: string;
  containerName: string | null;
  containerId: string | null;
  containerFound: boolean;
  boxReachable: boolean;
  dockerSocketPath: string | null;
  dockerSocketAvailable: boolean;
  currentImage: string | null;
  currentImageId: string | null;
  currentDigest: string | null;
  digestCheckUnavailable: boolean;
  localTagImageId: string | null;
  currentBoxdVersion: string | null;
  currentImageVersion: string | null;
  remoteDigest: string | null;
  latestVersion: string | null;
  latestImage: string | null;
  releaseNotes: string | null;
  releaseNotesZh?: string | null;
  releaseNotesEn?: string | null;
  releaseNotesByLocale?: Record<string, string> | null;
  publishedAt: string | null;
  updateAvailable: boolean;
  updateReason:
    | 'upstream_image_digest_changed'
    | 'local_image_rebuilt'
    | 'cloud_manifest_update'
    | null;
  canAutoApply: boolean;
  unavailableReason: string | null;
  manualCommand: string;
  lastError: string | null;
  checkedAt: string | null;
  isLocalOnlyTag: boolean;
}

export interface ApplyBoxUpdateResult {
  ok: true;
  containerName: string;
  targetImage: string;
  previousImageId: string | null;
  newImageId: string | null;
  newDigest: string | null;
  pulled: boolean;
  rolledBack: boolean;
  updatedAt: string;
}

interface DockerContainerSummary {
  Id: string;
  Names?: string[];
  Image?: string;
  ImageID?: string;
  State?: string;
  Status?: string;
  Labels?: Record<string, string>;
}

export interface DockerImageConfig {
  Env?: string[] | null;
  Cmd?: string[] | null;
  Entrypoint?: string[] | null;
  [key: string]: unknown;
}

export interface DockerContainerConfig {
  Image?: string;
  Hostname?: string;
  Env?: string[] | null;
  Cmd?: string[] | null;
  Entrypoint?: string[] | null;
  Labels?: Record<string, string>;
  [key: string]: unknown;
}

export interface DockerContainerInspect {
  Id: string;
  Name: string;
  Image: string;
  State?: { Running?: boolean; Status?: string; Health?: { Status?: string } };
  Config?: DockerContainerConfig;
  HostConfig?: Record<string, unknown>;
  NetworkSettings?: {
    Networks?: Record<string, Record<string, unknown>>;
  };
}

interface DockerImageInspect {
  Id: string;
  RepoTags?: string[];
  RepoDigests?: string[];
  Config?: DockerImageConfig;
}

export type DockerRequestFn = (
  method: string,
  apiPath: string,
  opts?: { body?: unknown; timeoutMs?: number; rawStream?: boolean },
) => Promise<{ status: number; text: string }>;

const STRIPPED_BAKED_ENV_NAMES = new Set(['BOXD_IMAGE_VERSION', 'BOXD_IMAGE_DIGEST']);

function isStrippedBakedEnv(entry: string): boolean {
  const eqIdx = entry.indexOf('=');
  const key = eqIdx >= 0 ? entry.slice(0, eqIdx) : entry;
  return STRIPPED_BAKED_ENV_NAMES.has(key);
}

function stringArraysEqual(
  a: readonly string[] | null | undefined,
  b: readonly string[] | null | undefined,
): boolean {
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isDocker2xx(status: number): boolean {
  return status >= 200 && status < 300;
}

function isDockerStartOrStopOk(status: number): boolean {
  return isDocker2xx(status) || status === 304;
}

function isDockerDeleteOk(status: number): boolean {
  return isDocker2xx(status) || status === 404;
}

export function buildRecreatedContainerConfig(
  oldInsp: Pick<DockerContainerInspect, 'Id' | 'Config'>,
  targetImage: string,
  oldImageConfig?: DockerImageConfig | null,
): Record<string, unknown> {
  const nextConfig: Record<string, unknown> = {
    ...(oldInsp.Config ?? {}),
    Image: targetImage,
  };

  if (Array.isArray(oldInsp.Config?.Env)) {
    const oldImageEnvSet = new Set(Array.isArray(oldImageConfig?.Env) ? oldImageConfig.Env : []);
    const filteredEnv = oldInsp.Config.Env.filter(
      (entry) => !isStrippedBakedEnv(entry) && !oldImageEnvSet.has(entry),
    );
    if (filteredEnv.length > 0) {
      nextConfig.Env = filteredEnv;
    } else {
      delete nextConfig.Env;
    }
  }

  const autoHostname = oldInsp.Id ? oldInsp.Id.slice(0, 12) : '';
  if (autoHostname && typeof nextConfig.Hostname === 'string' && nextConfig.Hostname === autoHostname) {
    delete nextConfig.Hostname;
  }

  if (stringArraysEqual(oldInsp.Config?.Cmd, oldImageConfig?.Cmd)) {
    delete nextConfig.Cmd;
  }
  if (stringArraysEqual(oldInsp.Config?.Entrypoint, oldImageConfig?.Entrypoint)) {
    delete nextConfig.Entrypoint;
  }

  return nextConfig;
}

interface PersistedBoxUpdaterState {
  lastAppliedDigest?: string | null;
  lastAppliedImageId?: string | null;
  lastAppliedVersion?: string | null;
  lastAppliedAt?: string | null;
  lastStatus?: BoxUpdateStatus | null;
}

const OCI_MANIFEST_ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

function stripUnixPrefix(raw?: string): string {
  if (!raw) return '';
  const s = raw.trim();
  if (s.startsWith('unix://')) return s.slice('unix://'.length);
  return '';
}

function compareSemver(a: string, b: string): number {
  const clean = (v: string) =>
    v
      .trim()
      .replace(/^v/i, '')
      .split('-')[0]
      ?.split('.')
      .map((n) => Number.parseInt(n, 10) || 0) ?? [0, 0, 0];
  const pa = clean(a);
  const pb = clean(b);
  for (let i = 0; i < 3; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da !== db) return da > db ? 1 : -1;
  }
  return 0;
}

function normalizeDigest(raw?: string | null): string | null {
  if (!raw) return null;
  const s = raw.trim().toLowerCase();
  const atIdx = s.lastIndexOf('@');
  const d = atIdx >= 0 ? s.slice(atIdx + 1) : s;
  return /^sha256:[a-f0-9]{12,}$/.test(d) ? d : null;
}

export function parseImageRef(rawInput: string): ParsedImageRef {
  const raw = rawInput.trim();
  if (!raw) {
    return {
      raw: 'rokbot/box:local',
      registry: 'https://registry-1.docker.io',
      registryHost: 'registry-1.docker.io',
      repository: 'rokbot/box',
      tag: 'local',
      digest: null,
      isLocalOnly: true,
    };
  }

  let refPart = raw;
  let digest: string | null = null;
  const atIdx = raw.indexOf('@');
  if (atIdx > 0) {
    refPart = raw.slice(0, atIdx);
    digest = normalizeDigest(raw.slice(atIdx + 1));
  }

  const lastSlash = refPart.lastIndexOf('/');
  const lastColon = refPart.lastIndexOf(':');
  let namePart = refPart;
  let tag = 'latest';
  if (lastColon > lastSlash) {
    namePart = refPart.slice(0, lastColon);
    tag = refPart.slice(lastColon + 1) || 'latest';
  }

  let registryHost = 'registry-1.docker.io';
  let repository = namePart;
  let hasExplicitRegistry = false;

  const firstSlash = namePart.indexOf('/');
  if (firstSlash > 0) {
    const firstSeg = namePart.slice(0, firstSlash);
    if (firstSeg.includes('.') || firstSeg.includes(':') || firstSeg === 'localhost') {
      registryHost = firstSeg;
      repository = namePart.slice(firstSlash + 1);
      hasExplicitRegistry = true;
    }
  } else if (!namePart.includes('/')) {
    repository = `library/${namePart}`;
  }

  const isLocalHost =
    registryHost === 'localhost' ||
    registryHost.startsWith('localhost:') ||
    registryHost.startsWith('127.0.0.1');
  const isLocalOnly =
    isLocalHost || (!hasExplicitRegistry && (tag === 'local' || tag === 'dev'));

  const scheme = isLocalHost ? 'http' : 'https';
  return {
    raw,
    registry: `${scheme}://${registryHost}`,
    registryHost,
    repository,
    tag,
    digest,
    isLocalOnly,
  };
}

function parseBearerChallenge(header: string): { realm: string; service?: string; scope?: string } | null {
  if (!header || !/^bearer\s+/i.test(header.trim())) return null;
  const params: Record<string, string> = {};
  const re = /([a-zA-Z0-9_-]+)="([^"]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(header)) !== null) {
    params[m[1]!.toLowerCase()] = m[2]!;
  }
  if (!params.realm) return null;
  return { realm: params.realm, service: params.service, scope: params.scope };
}

export async function fetchUpstreamImageDigest(
  imageRef: string,
  fetchImpl: FetchLike = globalThis.fetch as FetchLike,
  opts: { registryBaseOverride?: string; authHeader?: string; timeoutMs?: number } = {},
): Promise<{ digest: string | null; contentType: string | null; status: number }> {
  const parsed = parseImageRef(imageRef);
  const baseUrl = (opts.registryBaseOverride || parsed.registry).replace(/\/+$/, '');
  const refTarget = parsed.digest || parsed.tag;
  const manifestUrl = `${baseUrl}/v2/${parsed.repository}/manifests/${encodeURIComponent(refTarget)}`;
  const timeoutMs = opts.timeoutMs ?? 10_000;

  const requestManifest = async (method: 'HEAD' | 'GET', bearer?: string) => {
    const headers: Record<string, string> = { Accept: OCI_MANIFEST_ACCEPT };
    if (bearer) {
      headers.Authorization = `Bearer ${bearer}`;
    } else if (opts.authHeader) {
      headers.Authorization = opts.authHeader;
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      return await fetchImpl(manifestUrl, { method, headers, signal: ctrl.signal });
    } finally {
      clearTimeout(timer);
    }
  };

  let resp = await requestManifest('HEAD');
  if (resp.status === 401) {
    const wwwAuth = resp.headers.get('www-authenticate') ?? '';
    const challenge = parseBearerChallenge(wwwAuth);
    if (!challenge) {
      return { digest: null, contentType: null, status: 401 };
    }
    const tokenUrl = new URL(challenge.realm);
    if (challenge.service) tokenUrl.searchParams.set('service', challenge.service);
    if (challenge.scope) tokenUrl.searchParams.set('scope', challenge.scope);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let tokenResp: Response;
    try {
      const tokHeaders: Record<string, string> = { Accept: 'application/json' };
      if (opts.authHeader) tokHeaders.Authorization = opts.authHeader;
      tokenResp = await fetchImpl(tokenUrl.toString(), { method: 'GET', headers: tokHeaders, signal: ctrl.signal });
    } finally {
      clearTimeout(timer);
    }
    if (!tokenResp.ok) {
      return { digest: null, contentType: null, status: tokenResp.status };
    }
    const tokJson = (await tokenResp.json()) as { token?: string; access_token?: string };
    const token = tokJson.token || tokJson.access_token || '';
    if (!token) {
      return { digest: null, contentType: null, status: 401 };
    }
    resp = await requestManifest('HEAD', token);
    if (resp.ok && !resp.headers.get('docker-content-digest')) {
      resp = await requestManifest('GET', token);
    }
  } else if (resp.ok && !resp.headers.get('docker-content-digest')) {
    resp = await requestManifest('GET');
  }

  if (!resp.ok) {
    return { digest: null, contentType: null, status: resp.status };
  }
  const digest = normalizeDigest(resp.headers.get('docker-content-digest'));
  return {
    digest,
    contentType: resp.headers.get('content-type'),
    status: resp.status,
  };
}

export class BoxUpdaterService {
  private readonly fetchImpl: FetchLike;
  private applyInFlight: Promise<ApplyBoxUpdateResult> | null = null;
  private cachedStatus: BoxUpdateStatus | null = null;
  private cachedAtMs = 0;

  constructor(
    private readonly db: HostDatabase,
    private readonly bus: EventBus,
    private readonly boxManager: BoxManager,
    private readonly updates: HostUpdatesService,
    private readonly opts: {
      fetchImpl?: FetchLike;
      dockerSocketPath?: string;
      dockerRequestFn?: DockerRequestFn;
      registryBaseOverride?: string;
      healthTimeoutMs?: number;
      healthCheckFn?: () => Promise<{ ok: boolean; version?: string; imageVersion?: string; imageDigest?: string }>;
    } = {},
  ) {
    this.fetchImpl = opts.fetchImpl ?? (globalThis.fetch as FetchLike);
  }

  getConfig(): BoxUpdaterConfig {
    const raw = this.db.getJsonScope<Partial<BoxUpdaterConfig>>('box_updater_config', {});
    const nonEmpty = (v: unknown): string | undefined =>
      typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
    return {
      upstreamImage: nonEmpty(raw.upstreamImage) ?? nonEmpty(process.env.ROKBOT_BOX_UPSTREAM_IMAGE) ?? '',
      containerName: nonEmpty(raw.containerName) ?? nonEmpty(process.env.ROKBOT_BOX_CONTAINER) ?? '',
      autoCheck: raw.autoCheck !== false,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date(0).toISOString(),
    };
  }

  updateConfig(patch: Partial<BoxUpdaterConfig>): BoxUpdaterConfig {
    const cur = this.getConfig();
    const next: BoxUpdaterConfig = {
      upstreamImage:
        typeof patch.upstreamImage === 'string' ? patch.upstreamImage.trim() : cur.upstreamImage,
      containerName:
        typeof patch.containerName === 'string' ? patch.containerName.trim() : cur.containerName,
      autoCheck: typeof patch.autoCheck === 'boolean' ? patch.autoCheck : cur.autoCheck,
      updatedAt: new Date().toISOString(),
    };
    this.db.setJsonScope('box_updater_config', next);
    this.cachedAtMs = 0;
    return next;
  }

  private loadState(): PersistedBoxUpdaterState {
    return this.db.getJsonScope<PersistedBoxUpdaterState>('box_updater_state', {});
  }

  private saveState(state: PersistedBoxUpdaterState): void {
    this.db.setJsonScope('box_updater_state', state);
  }

  private resolveDockerSocketPath(): string | null {
    if (this.opts.dockerRequestFn) {
      return this.opts.dockerSocketPath || 'mock://docker';
    }
    if (this.opts.dockerSocketPath) {
      return fs.existsSync(this.opts.dockerSocketPath) ? this.opts.dockerSocketPath : null;
    }
    const home = os.homedir();
    const candidates = [
      process.env.ROKBOT_DOCKER_SOCKET?.trim() || '',
      stripUnixPrefix(process.env.DOCKER_HOST),
      '/var/run/docker.sock',
      path.join(home, '.colima/default/docker.sock'),
      path.join(home, '.orbstack/run/docker.sock'),
      path.join(home, '.docker/run/docker.sock'),
    ].filter(Boolean);
    for (const c of candidates) {
      try {
        if (fs.existsSync(c)) return c;
      } catch {
        // ignore
      }
    }
    return null;
  }

  private dockerRequest(
    socketPath: string,
    method: string,
    apiPath: string,
    opts: { body?: unknown; timeoutMs?: number; rawStream?: boolean } = {},
  ): Promise<{ status: number; text: string }> {
    if (this.opts.dockerRequestFn) {
      return this.opts.dockerRequestFn(method, apiPath, opts);
    }
    return new Promise((resolve, reject) => {
      const payload = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
      const req = http.request(
        {
          socketPath,
          method,
          path: apiPath,
          headers: payload
            ? {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload),
              }
            : undefined,
          timeout: opts.timeoutMs ?? 20_000,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => {
            chunks.push(chunk);
          });
          res.on('end', () => {
            resolve({
              status: res.statusCode ?? 0,
              text: Buffer.concat(chunks).toString('utf8'),
            });
          });
          res.on('error', reject);
        },
      );
      req.on('timeout', () => {
        req.destroy(new Error(`Docker Engine API timeout: ${method} ${apiPath}`));
      });
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  private async dockerJson<T>(
    socketPath: string,
    method: string,
    apiPath: string,
    body?: unknown,
    timeoutMs?: number,
  ): Promise<{ status: number; data: T | null; text: string }> {
    const res = await this.dockerRequest(socketPath, method, apiPath, { body, timeoutMs });
    if (!res.text.trim()) return { status: res.status, data: null, text: '' };
    try {
      return { status: res.status, data: JSON.parse(res.text) as T, text: res.text };
    } catch {
      return { status: res.status, data: null, text: res.text };
    }
  }

  private async findBoxContainer(socketPath: string): Promise<DockerContainerSummary | null> {
    const cfg = this.getConfig();
    const listRes = await this.dockerJson<DockerContainerSummary[]>(
      socketPath,
      'GET',
      '/containers/json?all=1',
    );
    if (listRes.status < 200 || listRes.status >= 300 || !Array.isArray(listRes.data)) {
      return null;
    }
    const items = listRes.data;
    const normName = (c: DockerContainerSummary) => (c.Names?.[0] || '').replace(/^\/+/, '');
    const preferred = cfg.containerName || process.env.ROKBOT_BOX_CONTAINER?.trim() || '';
    if (preferred) {
      const exact = items.find((c) => normName(c) === preferred);
      if (exact) return exact;
    }
    const byName = items.find((c) => {
      const n = normName(c);
      return n === 'rokbot-box' || n === 'rokbot-box-native';
    });
    if (byName) return byName;
    const byLabel = items.find((c) => {
      const svc = c.Labels?.['com.docker.compose.service'] || '';
      return svc === 'box' || svc.startsWith('box-');
    });
    return byLabel ?? null;
  }

  private async probeBoxdHealth(): Promise<{
    ok: boolean;
    version?: string;
    imageVersion?: string;
    imageDigest?: string;
  }> {
    if (this.opts.healthCheckFn) {
      return await this.opts.healthCheckFn();
    }
    try {
      const cfg = this.boxManager.getConfig();
      const def = this.boxManager.getDefaultEndpoint();
      const execUrl = (def?.execBaseUrl || cfg.remoteExecUrl || '').trim().replace(/\/+$/, '');
      if (!execUrl || cfg.mode === 'none' || cfg.mode === 'host') {
        return { ok: false };
      }
      const headers: Record<string, string> = {};
      const token = def?.token || cfg.remoteToken;
      if (token) headers.Authorization = `Bearer ${token}`;
      if (def?.edgeCookie) headers.Cookie = def.edgeCookie;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 3_000);
      let resp: Response;
      try {
        resp = await this.fetchImpl(`${execUrl}/health`, { method: 'GET', headers, signal: ctrl.signal });
      } finally {
        clearTimeout(timer);
      }
      if (!resp.ok) return { ok: false };
      const j = (await resp.json()) as {
        ready?: boolean;
        version?: string;
        imageVersion?: string;
        imageDigest?: string;
      };
      return {
        ok: j.ready !== false,
        version: typeof j.version === 'string' ? j.version : undefined,
        imageVersion: typeof j.imageVersion === 'string' ? j.imageVersion : undefined,
        imageDigest: typeof j.imageDigest === 'string' ? j.imageDigest : undefined,
      };
    } catch {
      return { ok: false };
    }
  }

  private buildManualCommand(imageRef: string, containerName: string | null): string {
    const cName = containerName || 'rokbot-box';
    const parsed = parseImageRef(imageRef);
    if (parsed.isLocalOnly) {
      return `docker compose -f box/docker-compose.yml build box && docker compose -f box/docker-compose.yml up -d --no-deps --force-recreate box`;
    }
    return `docker pull ${imageRef} && docker compose up -d --no-deps --force-recreate box # 或重建容器 ${cName}`;
  }

  async getStatus(opts: { refresh?: boolean } = {}): Promise<BoxUpdateStatus> {
    if (!opts.refresh && this.cachedStatus && Date.now() - this.cachedAtMs < 30_000) {
      return this.cachedStatus;
    }
    return await this.checkForUpdates({ refresh: opts.refresh ?? false });
  }

  async checkForUpdates(opts: { refresh?: boolean; image?: string } = {}): Promise<BoxUpdateStatus> {
    const cfg = this.getConfig();
    const persisted = this.loadState();
    const socketPath = this.resolveDockerSocketPath();
    let dockerSocketAvailable = false;
    let containerFound = false;
    let containerName: string | null = null;
    let containerId: string | null = null;
    let currentImage: string | null = null;
    let currentImageId: string | null = null;
    let currentRepoDigests: string[] = [];
    let localTagImageId: string | null = null;
    let lastError: string | null = null;

    if (socketPath) {
      try {
        const ping = await this.dockerRequest(socketPath, 'GET', '/_ping', { timeoutMs: 4_000 });
        dockerSocketAvailable = ping.status >= 200 && ping.status < 300;
        if (dockerSocketAvailable) {
          const boxCtr = await this.findBoxContainer(socketPath);
          if (boxCtr) {
            containerFound = true;
            containerId = boxCtr.Id;
            containerName = (boxCtr.Names?.[0] || '').replace(/^\/+/, '') || null;
            currentImage = boxCtr.Image || null;
            currentImageId = boxCtr.ImageID || null;
            const insp = await this.dockerJson<DockerContainerInspect>(
              socketPath,
              'GET',
              `/containers/${encodeURIComponent(boxCtr.Id)}/json`,
            );
            if (insp.data) {
              currentImage = (insp.data.Config?.Image as string | undefined) || currentImage;
              currentImageId = insp.data.Image || currentImageId;
            }
            if (currentImageId) {
              const imgInsp = await this.dockerJson<DockerImageInspect>(
                socketPath,
                'GET',
                `/images/${encodeURIComponent(currentImageId)}/json`,
              );
              if (imgInsp.data && Array.isArray(imgInsp.data.RepoDigests)) {
                currentRepoDigests = imgInsp.data.RepoDigests;
              }
            }
          }
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }

    const boxdHealth = await this.probeBoxdHealth();
    const boxManifest = this.updates.getCachedManifest('box');
    const manifestLatestObj =
      boxManifest?.latest && typeof boxManifest.latest === 'object'
        ? (boxManifest.latest as Record<string, unknown>)
        : null;
    const latestVersionRaw =
      (typeof boxManifest?.version === 'string' && boxManifest.version) ||
      (typeof boxManifest?.versionName === 'string' && boxManifest.versionName) ||
      (typeof manifestLatestObj?.version === 'string' && manifestLatestObj.version) ||
      null;
    const latestImageRaw =
      (typeof boxManifest?.image === 'string' && boxManifest.image) ||
      (typeof manifestLatestObj?.image === 'string' && manifestLatestObj.image) ||
      null;
    const manifestDigestRaw =
      normalizeDigest(typeof boxManifest?.imageDigest === 'string' ? boxManifest.imageDigest : null) ||
      normalizeDigest(typeof manifestLatestObj?.imageDigest === 'string' ? manifestLatestObj.imageDigest : null);
    const releaseNotes =
      (typeof boxManifest?.releaseNotes === 'string' && boxManifest.releaseNotes) ||
      (typeof boxManifest?.notes === 'string' && boxManifest.notes) ||
      (typeof manifestLatestObj?.notes === 'string' && manifestLatestObj.notes) ||
      null;
    const releaseNotesZh =
      (typeof boxManifest?.releaseNotesZh === 'string' && boxManifest.releaseNotesZh) ||
      (typeof manifestLatestObj?.releaseNotesZh === 'string' && manifestLatestObj.releaseNotesZh) ||
      null;
    const releaseNotesEn =
      (typeof boxManifest?.releaseNotesEn === 'string' && boxManifest.releaseNotesEn) ||
      (typeof manifestLatestObj?.releaseNotesEn === 'string' && manifestLatestObj.releaseNotesEn) ||
      null;
    const releaseNotesByLocale =
      sanitizeReleaseNotesByLocale(boxManifest?.releaseNotesByLocale ?? manifestLatestObj?.releaseNotesByLocale) ??
      null;
    const publishedAt =
      (typeof boxManifest?.publishedAt === 'string' && boxManifest.publishedAt) ||
      (typeof manifestLatestObj?.publishedAt === 'string' && manifestLatestObj.publishedAt) ||
      null;

    const configuredImage =
      opts.image?.trim() ||
      cfg.upstreamImage ||
      latestImageRaw ||
      currentImage ||
      process.env.ROKBOT_BOX_IMAGE?.trim() ||
      'rokbot/box:local';

    if (dockerSocketAvailable && configuredImage) {
      try {
        const tagInsp = await this.dockerJson<DockerImageInspect>(
          socketPath!,
          'GET',
          `/images/${encodeURIComponent(configuredImage)}/json`,
        );
        if (tagInsp.status >= 200 && tagInsp.status < 300 && tagInsp.data?.Id) {
          localTagImageId = tagInsp.data.Id;
        }
      } catch {
        // ignore missing local tag
      }
    }

    const parsedRef = parseImageRef(configuredImage);
    let remoteDigest: string | null = manifestDigestRaw;
    if (!parsedRef.isLocalOnly || this.opts.registryBaseOverride) {
      try {
        const regAuth = process.env.ROKBOT_BOX_REGISTRY_AUTH?.trim() || undefined;
        const regRes = await fetchUpstreamImageDigest(configuredImage, this.fetchImpl, {
          registryBaseOverride: this.opts.registryBaseOverride,
          authHeader: regAuth,
        });
        if (regRes.digest) {
          remoteDigest = regRes.digest;
        } else if (regRes.status >= 400 && !lastError) {
          lastError = `Registry check returned HTTP ${regRes.status} for ${configuredImage}`;
        }
      } catch (err) {
        if (!lastError) {
          lastError = err instanceof Error ? err.message : String(err);
        }
      }
    }

    const normalizedRepoDigests = currentRepoDigests
      .map((d) => normalizeDigest(d))
      .filter((d): d is string => Boolean(d));
    const currentDigest =
      normalizedRepoDigests[0] ||
      normalizeDigest(boxdHealth.imageDigest) ||
      normalizeDigest(persisted.lastAppliedDigest) ||
      null;
    const digestCheckUnavailable = Boolean(
      remoteDigest && normalizedRepoDigests.length === 0 && currentDigest === null,
    );
    const switchedToUpstreamImage = Boolean(
      remoteDigest &&
        containerFound &&
        normalizedRepoDigests.length === 0 &&
        currentDigest === null &&
        currentImage &&
        currentImage !== configuredImage,
    );
    const digestMatchesUpstream = Boolean(
      remoteDigest &&
        !switchedToUpstreamImage &&
        ((normalizedRepoDigests.length > 0 && normalizedRepoDigests.includes(remoteDigest)) ||
          (normalizedRepoDigests.length === 0 && currentDigest !== null && currentDigest === remoteDigest)),
    );

    let updateAvailable = false;
    let updateReason: BoxUpdateStatus['updateReason'] = null;

    if (
      remoteDigest &&
      !digestMatchesUpstream &&
      (normalizedRepoDigests.length > 0 || currentDigest !== null || switchedToUpstreamImage)
    ) {
      updateAvailable = true;
      updateReason = 'upstream_image_digest_changed';
    } else if (
      localTagImageId &&
      currentImageId &&
      localTagImageId !== currentImageId
    ) {
      updateAvailable = true;
      updateReason = 'local_image_rebuilt';
    } else if (
      !digestMatchesUpstream &&
      latestVersionRaw &&
      ((boxdHealth.imageVersion && compareSemver(latestVersionRaw, boxdHealth.imageVersion) > 0) ||
        (!boxdHealth.imageVersion &&
          persisted.lastAppliedVersion &&
          compareSemver(latestVersionRaw, persisted.lastAppliedVersion) > 0))
    ) {
      updateAvailable = true;
      updateReason = 'cloud_manifest_update';
    }

    const configuredContainerName = cfg.containerName || null;
    const reportedContainerName = dockerSocketAvailable
      ? containerName
      : (containerName ?? configuredContainerName);
    const canAutoApply = dockerSocketAvailable && containerFound;
    let unavailableReason: string | null = null;
    if (!dockerSocketAvailable) {
      unavailableReason = '未检测到 Docker Socket（可在容器挂载 /var/run/docker.sock:/var/run/docker.sock 开启一键更新）';
    } else if (!containerFound) {
      unavailableReason = '未找到正在运行的本地 Box 容器';
    }

    const status: BoxUpdateStatus = {
      configuredImage,
      containerName: reportedContainerName,
      containerId,
      containerFound,
      boxReachable: boxdHealth.ok,
      dockerSocketPath: socketPath,
      dockerSocketAvailable,
      currentImage,
      currentImageId,
      currentDigest,
      digestCheckUnavailable,
      localTagImageId,
      currentBoxdVersion: boxdHealth.version ?? null,
      currentImageVersion: boxdHealth.imageVersion ?? persisted.lastAppliedVersion ?? null,
      remoteDigest,
      latestVersion: latestVersionRaw,
      latestImage: cfg.upstreamImage ? configuredImage : (latestImageRaw ?? (remoteDigest ? configuredImage : null)),
      releaseNotes,
      releaseNotesZh,
      releaseNotesEn,
      releaseNotesByLocale,
      publishedAt,
      updateAvailable,
      updateReason,
      canAutoApply,
      unavailableReason,
      manualCommand: this.buildManualCommand(configuredImage, containerName ?? configuredContainerName),
      lastError,
      checkedAt: new Date().toISOString(),
      isLocalOnlyTag: parsedRef.isLocalOnly && !this.opts.registryBaseOverride,
    };

    this.cachedStatus = status;
    this.cachedAtMs = Date.now();
    this.saveState({ ...persisted, lastStatus: status });
    return status;
  }

  private async pullImage(socketPath: string, imageRef: string): Promise<void> {
    const parsed = parseImageRef(imageRef);
    const slashIdx = imageRef.indexOf('/');
    const hasCustomReg =
      slashIdx > 0 &&
      (imageRef.slice(0, slashIdx).includes('.') ||
        imageRef.slice(0, slashIdx).includes(':') ||
        imageRef.slice(0, slashIdx) === 'localhost');
    const fromImage = hasCustomReg
      ? `${parsed.registryHost}/${parsed.repository}`
      : parsed.repository.replace(/^library\//, '');
    const apiPath = parsed.digest
      ? `/images/create?fromImage=${encodeURIComponent(fromImage)}@${encodeURIComponent(parsed.digest)}`
      : `/images/create?fromImage=${encodeURIComponent(fromImage)}&tag=${encodeURIComponent(parsed.tag)}`;
    const res = await this.dockerRequest(socketPath, 'POST', apiPath, {
      timeoutMs: 10 * 60_000,
    });
    if (res.status < 200 || res.status >= 300) {
      throw new HttpError(502, `Docker pull failed (HTTP ${res.status}): ${res.text.slice(0, 300)}`);
    }
    if (res.text.includes('"errorDetail"') || res.text.includes('"error":')) {
      const lines = res.text.trim().split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          const parsedLine = JSON.parse(lines[i]!) as { error?: string; errorDetail?: { message?: string } };
          if (parsedLine.error || parsedLine.errorDetail?.message) {
            throw new HttpError(502, `Docker pull error: ${parsedLine.errorDetail?.message || parsedLine.error}`);
          }
        } catch (err) {
          if (err instanceof HttpError) throw err;
        }
      }
    }
  }

  async applyBoxUpdate(opts: { image?: string; force?: boolean; pull?: boolean } = {}): Promise<ApplyBoxUpdateResult> {
    if (this.applyInFlight) {
      return await this.applyInFlight;
    }
    const task = this.applyBoxUpdateInternal(opts);
    this.applyInFlight = task;
    try {
      return await task;
    } finally {
      this.applyInFlight = null;
    }
  }

  private publishBoxUpdateEvent(payload: Record<string, unknown>): void {
    try {
      this.bus.publish('box-updating', payload);
    } catch (err) {
      console.warn(
        '[rokbot-host] box updater: failed to publish box-updating event:',
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  private async applyBoxUpdateInternal(opts: {
    image?: string;
    force?: boolean;
    pull?: boolean;
  }): Promise<ApplyBoxUpdateResult> {
    const status = await this.checkForUpdates({ refresh: true, image: opts.image });
    if (!status.dockerSocketAvailable || !status.dockerSocketPath) {
      throw badRequest(status.unavailableReason || 'Docker socket unavailable for Box update');
    }
    if (!status.containerFound || !status.containerId || !status.containerName) {
      throw badRequest('No local Box container found to update');
    }
    const socketPath = status.dockerSocketPath;
    const updaterCfg = this.getConfig();
    const targetImage = opts.image?.trim() || updaterCfg.upstreamImage || status.latestImage || status.configuredImage;
    const parsedRef = parseImageRef(targetImage);
    let pulled = false;

    if (opts.pull !== false && (!parsedRef.isLocalOnly || this.opts.registryBaseOverride)) {
      await this.pullImage(socketPath, targetImage);
      pulled = true;
    }

    const inspRes = await this.dockerJson<DockerContainerInspect>(
      socketPath,
      'GET',
      `/containers/${encodeURIComponent(status.containerId)}/json`,
    );
    if (!isDocker2xx(inspRes.status) || !inspRes.data) {
      throw new HttpError(502, `Failed to inspect Box container ${status.containerName}`);
    }
    const oldInsp = inspRes.data;
    const previousImageId = oldInsp.Image || status.currentImageId;
    const origName = oldInsp.Name.replace(/^\/+/, '') || status.containerName;
    const backupName = `${origName}-bak-${Date.now()}`;

    let oldImageConfig: DockerImageConfig | null = null;
    if (previousImageId) {
      try {
        const oldImgInsp = await this.dockerJson<DockerImageInspect>(
          socketPath,
          'GET',
          `/images/${encodeURIComponent(previousImageId)}/json`,
        );
        if (isDocker2xx(oldImgInsp.status) && oldImgInsp.data?.Config) {
          oldImageConfig = oldImgInsp.data.Config;
        }
      } catch {
        // Best-effort: fall back to stripping baked BOXD_IMAGE_* vars only.
      }
    }

    const newConfig = buildRecreatedContainerConfig(oldInsp, targetImage, oldImageConfig);
    // Preserve mounts, binds, port bindings, shm, restart policy, extra hosts, resource limits.
    const hostConfig: Record<string, unknown> = { ...(oldInsp.HostConfig ?? {}) };
    const networks = oldInsp.NetworkSettings?.Networks ?? {};
    const endpointsConfig: Record<string, Record<string, unknown>> = {};
    for (const [netName, netVal] of Object.entries(networks)) {
      endpointsConfig[netName] = {
        ...(Array.isArray(netVal.Aliases) ? { Aliases: netVal.Aliases } : {}),
        ...(netVal.IPAMConfig ? { IPAMConfig: netVal.IPAMConfig } : {}),
      };
    }
    const createBody: Record<string, unknown> = {
      ...newConfig,
      HostConfig: hostConfig,
      ...(Object.keys(endpointsConfig).length > 0
        ? { NetworkingConfig: { EndpointsConfig: endpointsConfig } }
        : {}),
    };

    this.publishBoxUpdateEvent({
      phase: 'recreating',
      containerName: origName,
      targetImage,
      at: new Date().toISOString(),
    });

    const stopRes = await this.dockerRequest(
      socketPath,
      'POST',
      `/containers/${encodeURIComponent(oldInsp.Id)}/stop?t=10`,
      { timeoutMs: 25_000 },
    );
    if (!isDockerStartOrStopOk(stopRes.status)) {
      throw new HttpError(502, `Failed to stop old Box container (HTTP ${stopRes.status})`);
    }

    let renamedToBackup = false;
    let newContainerId: string | null = null;
    try {
      const renRes = await this.dockerRequest(
        socketPath,
        'POST',
        `/containers/${encodeURIComponent(oldInsp.Id)}/rename?name=${encodeURIComponent(backupName)}`,
      );
      if (!isDocker2xx(renRes.status)) {
        throw new Error(`Failed to rename old Box container (HTTP ${renRes.status})`);
      }
      renamedToBackup = true;

      const createRes = await this.dockerJson<{ Id?: string; message?: string }>(
        socketPath,
        'POST',
        `/containers/create?name=${encodeURIComponent(origName)}`,
        createBody,
      );
      if (!isDocker2xx(createRes.status) || !createRes.data?.Id) {
        throw new Error(createRes.data?.message || `Docker create failed (HTTP ${createRes.status})`);
      }
      newContainerId = createRes.data.Id;

      const startRes = await this.dockerRequest(
        socketPath,
        'POST',
        `/containers/${encodeURIComponent(newContainerId)}/start`,
      );
      if (!isDockerStartOrStopOk(startRes.status)) {
        throw new Error(`Docker start failed (HTTP ${startRes.status})`);
      }

      const healthDeadline = Date.now() + (this.opts.healthTimeoutMs ?? 30_000);
      let healthy = false;
      while (Date.now() < healthDeadline) {
        const h = await this.probeBoxdHealth();
        if (h.ok) {
          healthy = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 500));
      }
      if (!healthy) {
        throw new Error('New Box container failed health check within timeout');
      }
    } catch (err) {
      const rollbackErrors: string[] = [];

      // Remove failed container. If create timed out after Docker created it (newContainerId is null),
      // clean up origName only after the backup container has been renamed away.
      const cleanupTarget = newContainerId ?? (renamedToBackup ? origName : null);
      if (cleanupTarget) {
        try {
          const delRes = await this.dockerRequest(
            socketPath,
            'DELETE',
            `/containers/${encodeURIComponent(cleanupTarget)}?force=1`,
          );
          if (!isDockerDeleteOk(delRes.status)) {
            rollbackErrors.push(`delete ${cleanupTarget} failed (HTTP ${delRes.status})`);
          }
        } catch (delErr) {
          rollbackErrors.push(
            `delete ${cleanupTarget} error: ${delErr instanceof Error ? delErr.message : String(delErr)}`,
          );
        }
      }

      let renameRestored = !renamedToBackup;
      if (renamedToBackup) {
        try {
          const restoreRenRes = await this.dockerRequest(
            socketPath,
            'POST',
            `/containers/${encodeURIComponent(oldInsp.Id)}/rename?name=${encodeURIComponent(origName)}`,
          );
          if (isDocker2xx(restoreRenRes.status)) {
            renameRestored = true;
          } else {
            rollbackErrors.push(
              `restore rename ${oldInsp.Id} to ${origName} failed (HTTP ${restoreRenRes.status})`,
            );
          }
        } catch (renErr) {
          rollbackErrors.push(
            `restore rename error: ${renErr instanceof Error ? renErr.message : String(renErr)}`,
          );
        }
      }

      let oldStarted = false;
      try {
        const restoreStartRes = await this.dockerRequest(
          socketPath,
          'POST',
          `/containers/${encodeURIComponent(oldInsp.Id)}/start`,
        );
        if (isDockerStartOrStopOk(restoreStartRes.status)) {
          oldStarted = true;
        } else {
          rollbackErrors.push(`restore start ${oldInsp.Id} failed (HTTP ${restoreStartRes.status})`);
        }
      } catch (startErr) {
        rollbackErrors.push(
          `restore start error: ${startErr instanceof Error ? startErr.message : String(startErr)}`,
        );
      }

      const msg = err instanceof Error ? err.message : String(err);
      const rollbackSucceeded = renameRestored && oldStarted && rollbackErrors.length === 0;
      if (rollbackSucceeded) {
        this.publishBoxUpdateEvent({
          phase: 'rolled_back',
          containerName: origName,
          error: msg,
          at: new Date().toISOString(),
        });
        throw new HttpError(502, `Box 镜像更新失败（已自动回滚至旧版 Box 容器）: ${msg}`);
      }

      const rollbackDetail = rollbackErrors.join('; ');
      console.warn(
        `[rokbot-host] box updater: rollback failed for ${origName}${renamedToBackup ? ` (backup ${backupName})` : ''}: ${rollbackDetail}`,
      );
      this.publishBoxUpdateEvent({
        phase: 'rollback_failed',
        containerName: origName,
        ...(renamedToBackup ? { backupContainerName: backupName } : {}),
        error: msg,
        rollbackError: rollbackDetail,
        at: new Date().toISOString(),
      });
      throw new HttpError(
        502,
        `Box 镜像更新失败且自动回滚失败（原容器${renamedToBackup ? `备份名 ${backupName}` : ` ${origName}`}，请手动检查 Docker 容器）: ${msg}; rollback: ${rollbackDetail}`,
      );
    }

    // Commit point reached: new container is healthy. Never roll back below this line.
    let newImageId: string | null = null;
    let newDigest: string | null = status.remoteDigest;
    try {
      const newInsp = await this.dockerJson<DockerContainerInspect>(
        socketPath,
        'GET',
        `/containers/${encodeURIComponent(newContainerId)}/json`,
      );
      newImageId = newInsp.data?.Image ?? null;
      if (newImageId) {
        const imgInsp = await this.dockerJson<DockerImageInspect>(
          socketPath,
          'GET',
          `/images/${encodeURIComponent(newImageId)}/json`,
        );
        const firstDigest = imgInsp.data?.RepoDigests?.[0];
        if (firstDigest) {
          newDigest = normalizeDigest(firstDigest) ?? newDigest;
        }
      }
    } catch (inspectErr) {
      console.warn(
        `[rokbot-host] box updater: post-commit inspect failed for ${newContainerId}:`,
        inspectErr instanceof Error ? inspectErr.message : String(inspectErr),
      );
    }

    try {
      const delBackupRes = await this.dockerRequest(
        socketPath,
        'DELETE',
        `/containers/${encodeURIComponent(oldInsp.Id)}?force=1`,
      );
      if (!isDockerDeleteOk(delBackupRes.status)) {
        console.warn(
          `[rokbot-host] box updater: failed to delete backup container ${backupName} (${oldInsp.Id}): HTTP ${delBackupRes.status}`,
        );
      }
    } catch (delErr) {
      console.warn(
        `[rokbot-host] box updater: error deleting backup container ${backupName} (${oldInsp.Id}):`,
        delErr instanceof Error ? delErr.message : String(delErr),
      );
    }

    const updatedAt = new Date().toISOString();
    try {
      this.saveState({
        lastAppliedDigest: newDigest,
        lastAppliedImageId: newImageId,
        lastAppliedVersion: status.latestVersion ?? status.currentImageVersion ?? null,
        lastAppliedAt: updatedAt,
        lastStatus: null,
      });
    } catch (saveErr) {
      console.warn(
        '[rokbot-host] box updater: failed to persist updater state after update:',
        saveErr instanceof Error ? saveErr.message : String(saveErr),
      );
    }
    this.cachedAtMs = 0;

    this.publishBoxUpdateEvent({
      phase: 'updated',
      containerName: origName,
      targetImage,
      newImageId,
      newDigest,
      at: updatedAt,
    });

    return {
      ok: true,
      containerName: origName,
      targetImage,
      previousImageId,
      newImageId,
      newDigest,
      pulled,
      rolledBack: false,
      updatedAt,
    };
  }
}
