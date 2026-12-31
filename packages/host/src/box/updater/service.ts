import type { EventBus } from '../../events/bus.js';
import type { FetchLike } from '../../kernel/providers/types.js';
import type { HostUpdatesService } from '../../server/updates.js';
import type { HostDatabase } from '../../storage/db.js';
import { HttpError } from '../../util/http.js';
import type { BoxManager } from '../client.js';
import { assertBoxCanUpdate, finishBoxUpdate, reportBoxRollback } from './apply.js';
import { buildContainerCreateBody } from './container-config.js';
import {
  assertImagePulled,
  imagePullPath,
  isDocker2xx,
  isDockerDeleteOk,
  isDockerStartOrStopOk,
  requestDockerSocket,
  resolveDockerSocketPath,
  selectBoxContainer,
} from './docker.js';
import { fetchUpstreamImageDigest, normalizeDigest, parseImageRef } from './registry.js';
import { buildBoxUpdateStatus, readBoxManifest } from './status.js';
import type {
  ApplyBoxUpdateResult,
  BoxUpdaterConfig,
  BoxUpdateStatus,
  DockerContainerInspect,
  DockerContainerSummary,
  DockerImageConfig,
  DockerImageInspect,
  DockerRequestFn,
  PersistedBoxUpdaterState,
} from './types.js';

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
    return resolveDockerSocketPath(this.opts);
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
    return requestDockerSocket(socketPath, method, apiPath, opts);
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
    return selectBoxContainer(listRes.data, cfg.containerName);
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
      timer.unref?.();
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
    const manifest = readBoxManifest(this.updates.getCachedManifest('box'));

    const configuredImage =
      opts.image?.trim() ||
      cfg.upstreamImage ||
      manifest.latestImageRaw ||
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
    let remoteDigest: string | null = manifest.manifestDigestRaw;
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

    const status = buildBoxUpdateStatus({
      cfg,
      manifest,
      persisted,
      boxdHealth,
      socketPath,
      dockerSocketAvailable,
      containerFound,
      containerId,
      containerName,
      currentImage,
      currentImageId,
      currentRepoDigests,
      localTagImageId,
      configuredImage,
      remoteDigest,
      lastError,
      isLocalOnly: parsedRef.isLocalOnly,
      opts: this.opts,
      buildManualCommand: (image, name) => this.buildManualCommand(image, name),
    });
    this.cachedStatus = status;
    this.cachedAtMs = Date.now();
    this.saveState({ ...persisted, lastStatus: status });
    return status;
  }

  private async pullImage(socketPath: string, imageRef: string): Promise<void> {
    const apiPath = imagePullPath(imageRef);
    const res = await this.dockerRequest(socketPath, 'POST', apiPath, {
      timeoutMs: 10 * 60_000,
      rawStream: true,
    });
    assertImagePulled(res);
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
      this.bus.publish('box-updating', payload, { adminOnly: true });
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
    assertBoxCanUpdate(status);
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

    const createBody = buildContainerCreateBody(oldInsp, targetImage, oldImageConfig);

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

      reportBoxRollback(
        err,
        { origName, backupName, renamedToBackup, renameRestored, oldStarted, rollbackErrors },
        (event) => this.publishBoxUpdateEvent(event),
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

    return finishBoxUpdate(
      { origName, targetImage, previousImageId, newImageId, newDigest, pulled, status },
      {
        saveState: (state) => this.saveState(state),
        invalidateCache: () => { this.cachedAtMs = 0; },
        publish: (event) => this.publishBoxUpdateEvent(event),
      },
    );
  }
}
