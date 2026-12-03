import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { check, HttpError } from "../server/security.mjs";
import {
  BOX_QUOTA_PRESETS,
  DEFAULT_BOX_QUOTA,
  defaultTenantBoxSettings,
  normalizeTenantBoxSettings,
  sanitizeBoxServiceUrl,
  validateUserId,
} from "../server/tenants.mjs";

const DEFAULT_BOX_IMAGE = "rokbot-box:latest";
const DEFAULT_CONTAINER_PREFIX = "rokbot-tenant-box";
const DEFAULT_NETWORK_PREFIX = "rokbot-tenant-net";
const SAFE_IMAGE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{1,254}$/;
const PROBE_TTL_MS = 15_000;

export function sanitizeManagerUrl(url) {
  return sanitizeBoxServiceUrl(url, "ROKBOT_BOX_MANAGER_URL");
}

export function classifyDockerError(error, boxImage = DEFAULT_BOX_IMAGE) {
  const text = `${error?.stderr || ""} ${error?.message || ""}`.trim();
  if (error?.code === "ENOENT" || (/\bENOENT\b|not found/i.test(text) && /spawn docker/i.test(text))) {
    return {
      status: 503,
      reasonCode: "docker-cli-missing",
      expectedInContainer: true,
      message:
        "默认容器部署下 Host 未内置 Docker CLI，也不直接控制宿主机 Docker，属于正常安全默认状态；因此暂不能直接启停每用户独立 Box。如需开启，可选：(1) 在 host/release/docker-compose.images.yml 中取消注释 Docker socket 挂载并换用含 Docker CLI 的 Host 镜像（构建时传 --with-docker-cli / WITH_DOCKER_CLI=1）；(2) 配置外部 Box 管理服务（ROKBOT_BOX_MANAGER_URL）；(3) 在宿主机以源码模式运行 Host。",
      remediation:
        "按需任选其一：(1) 在 docker-compose.images.yml 中启用 Docker socket 挂载并改用 WITH_DOCKER_CLI=1 构建的 Host 镜像；(2) 配置 ROKBOT_BOX_MANAGER_URL 指向外部 Box 管理服务；(3) 在宿主机源码模式运行。详见 docs/multi-tenant-troubleshooting.md。",
    };
  }
  if (/permission denied|EACCES/i.test(text)) {
    return {
      status: 503,
      reasonCode: "docker-socket-permission",
      expectedInContainer: false,
      message:
        "Host 无权限访问 Docker socket（permission denied），无法管理每用户独立 Box。请检查容器用户对 /var/run/docker.sock 的权限，或改用外部 Box 管理服务（ROKBOT_BOX_MANAGER_URL）。",
      remediation:
        "调整 /var/run/docker.sock 访问权限，或改用 ROKBOT_BOX_MANAGER_URL 外部管理服务。",
    };
  }
  if (
    /cannot connect to the docker daemon|is the docker daemon running|connect: no such file or directory|dial unix/i.test(
      text,
    )
  ) {
    return {
      status: 503,
      reasonCode: "docker-daemon-unreachable",
      expectedInContainer: false,
      message:
        "无法连接 Docker 守护进程（未挂载 /var/run/docker.sock 或 Docker 未运行），无法启停每用户独立 Box。请确认 Docker 正在运行并按文档挂载 socket，或配置外部 Box 管理服务（ROKBOT_BOX_MANAGER_URL）。",
      remediation:
        "确认宿主机 Docker 守护进程正在运行并挂载 /var/run/docker.sock，或配置 ROKBOT_BOX_MANAGER_URL。",
    };
  }
  if (/unable to find image|no such image|pull access denied|manifest unknown/i.test(text)) {
    return {
      status: 503,
      reasonCode: "box-image-missing",
      expectedInContainer: false,
      message: `找不到 Box 镜像（${boxImage}），请先在宿主机拉取或构建该镜像，并核对 .env 中的 ROKBOT_BOX_IMAGE 配置。`,
      remediation: `在宿主机确认 docker image inspect ${boxImage} 存在，并检查 .env 中的 ROKBOT_BOX_IMAGE。`,
    };
  }
  return {
    status: 503,
    reasonCode: "docker-error",
    expectedInContainer: false,
    message: text
      ? `Box 容器操作失败（${text.slice(0, 180)}）。请检查 Docker 环境与 Host 日志。`
      : "Box 容器操作失败，请检查 Docker 环境与 Host 日志。",
    remediation: "查看 Host 服务日志并核对 Docker 与 ROKBOT_BOX_IMAGE 配置。",
  };
}

function defaultDockerRunner(args, { timeoutMs = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      "docker",
      args,
      { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          const err = new Error(
            `docker ${args[0] ?? ""} failed: ${(stderr || error.message || "").trim()}`,
          );
          err.code = error.code;
          err.stdout = stdout;
          err.stderr = stderr;
          return reject(err);
        }
        resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      },
    );
  });
}

export function sanitizeBoxImage(image) {
  const value = String(image ?? "").trim() || DEFAULT_BOX_IMAGE;
  check(SAFE_IMAGE_RE.test(value), 400, "Host Box 镜像名称无效");
  return value;
}

export function sharedUserUid(userId) {
  const safeId = validateUserId(userId);
  const hash = createHash("sha256").update(safeId).digest().readUInt32BE(0);
  return 20000 + (hash % 40000);
}

export function sharedBoxNames({
  containerPrefix = DEFAULT_CONTAINER_PREFIX,
  networkPrefix = DEFAULT_NETWORK_PREFIX,
} = {}) {
  return {
    containerName: `${containerPrefix}-shared`,
    networkName: `${networkPrefix}-shared`,
    volumeName: `${containerPrefix}-shared-data`,
  };
}

export function tenantBoxNames(userId, { containerPrefix = DEFAULT_CONTAINER_PREFIX, networkPrefix = DEFAULT_NETWORK_PREFIX } = {}) {
  const safeId = validateUserId(userId);
  const slug = safeId.replace(/[^a-z0-9-]/gi, "-").toLowerCase();
  return {
    containerName: `${containerPrefix}-${slug}`,
    networkName: `${networkPrefix}-${slug}`,
  };
}

/**
 * Manages tenant execution desktop containers (boxes) across configurable modes:
 * - `shared`: single shared container with per-user POSIX UID + 0700 directory isolation under `/data/users/<id>`.
 * - `per-user`: on-demand per-user containers with dedicated bridge networks and CPU/RAM quotas.
 * - `advanced`: pool-managed local or external boxes with per-user overrides and capacity queueing.
 */
export class TenantBoxManager {
  constructor({
    tenants,
    tenantBox = null,
    boxImage = process.env.ROKBOT_BOX_IMAGE || process.env.GROKBOT_BOX_IMAGE || DEFAULT_BOX_IMAGE,
    docker,
    managerUrl = process.env.ROKBOT_BOX_MANAGER_URL || process.env.GROKBOT_BOX_MANAGER_URL || "",
    managerToken = process.env.ROKBOT_BOX_MANAGER_TOKEN || process.env.GROKBOT_BOX_MANAGER_TOKEN || "",
    fetchImpl = fetch,
    now = () => Date.now(),
    containerPrefix = DEFAULT_CONTAINER_PREFIX,
    networkPrefix = DEFAULT_NETWORK_PREFIX,
    sweepIntervalMs = 60_000,
    log = (msg) => console.log(`[tenant-box] ${msg}`),
  } = {}) {
    this.tenants = tenants;
    this.boxImage = sanitizeBoxImage(boxImage);
    this.localSettings = normalizeTenantBoxSettings(tenantBox, { defaultImage: this.boxImage });
    this.usingCustomDocker = typeof docker === "function";
    this.docker = docker ?? defaultDockerRunner;
    this.managerUrl = sanitizeManagerUrl(managerUrl);
    this.managerToken = String(managerToken ?? "").trim();
    this.fetchImpl = fetchImpl;
    this.mode = this.managerUrl ? "remote" : "docker";
    this.now = now;
    this.containerPrefix = containerPrefix;
    this.networkPrefix = networkPrefix;
    this.sweepIntervalMs = sweepIntervalMs;
    this.log = log;
    this.runtime = new Map();
    this.inFlight = new Map();
    this.sharedRuntime = null;
    this.sharedInFlight = null;
    this.sharedUsers = new Map();
    this.waitQueue = [];
    this.waiters = new Map();
    this.draining = null;
    this.drainRequested = false;
    this.probeCache = null;
    this.transitionTail = Promise.resolve();
    this.sweepTimer = null;
  }

  getSettings() {
    if (this.tenants && typeof this.tenants.tenantBoxSettings === "function") {
      return this.tenants.tenantBoxSettings({ defaultImage: this.boxImage });
    }
    return this.localSettings;
  }

  setLocalSettings(next) {
    this.localSettings = normalizeTenantBoxSettings(next, { defaultImage: this.boxImage });
    return this.localSettings;
  }

  async probeAvailability({ force = false } = {}) {
    const settings = this.getSettings();
    const isExternal =
      (settings.mode === "advanced" && settings.advanced.provider === "external") ||
      (settings.mode === "per-user" && Boolean(this.managerUrl));

    if (isExternal) {
      const url =
        settings.mode === "advanced"
          ? settings.advanced.externalUrl || this.managerUrl
          : this.managerUrl;
      if (!url) {
        return {
          mode: "remote",
          boxMode: settings.mode,
          provider: "external",
          available: false,
          managerUrl: null,
          reasonCode: "external-url-missing",
          expectedInContainer: false,
          message: "未配置外部 Box 管理服务地址（externalUrl / ROKBOT_BOX_MANAGER_URL）。",
          remediation: "请在配置中填写 externalUrl 或设置环境变量 ROKBOT_BOX_MANAGER_URL。",
        };
      }
      return {
        mode: "remote",
        boxMode: settings.mode,
        provider: "external",
        available: true,
        managerUrl: url,
        reasonCode: null,
        expectedInContainer: false,
        message: null,
        remediation: null,
      };
    }

    if (this.usingCustomDocker) {
      return {
        mode: "docker",
        boxMode: settings.mode,
        provider: "local-docker",
        available: true,
        reasonCode: null,
        expectedInContainer: false,
        message: null,
        remediation: null,
      };
    }

    const now = this.now();
    if (!force && this.probeCache && now - this.probeCache.at < PROBE_TTL_MS && this.probeCache.boxMode === settings.mode) {
      return this.probeCache.value;
    }

    const targetImage =
      settings.mode === "shared"
        ? sanitizeBoxImage(settings.shared.image || this.boxImage)
        : this.boxImage;

    let value;
    try {
      const { stdout } = await this.docker(["version", "--format", "{{.Server.Version}}"], { timeoutMs: 3_000 });
      value = {
        mode: "docker",
        boxMode: settings.mode,
        provider: "local-docker",
        available: true,
        dockerVersion: stdout.trim() || null,
        reasonCode: null,
        expectedInContainer: false,
        message: null,
        remediation: null,
      };
    } catch (error) {
      const info = classifyDockerError(error, targetImage);
      value = {
        mode: "docker",
        boxMode: settings.mode,
        provider: "local-docker",
        available: false,
        dockerVersion: null,
        reasonCode: info.reasonCode,
        expectedInContainer: Boolean(info.expectedInContainer),
        message: info.message,
        remediation: info.remediation,
      };
    }
    this.probeCache = { at: now, boxMode: settings.mode, value };
    return value;
  }

  async requestManager(baseUrl, path, body) {
    const cleanBase = sanitizeManagerUrl(baseUrl);
    check(cleanBase, 503, "未配置外部 Box 管理服务地址（ROKBOT_BOX_MANAGER_URL / externalUrl）");
    const headers = { "content-type": "application/json" };
    if (this.managerToken) headers.authorization = `Bearer ${this.managerToken}`;
    let res;
    try {
      res = await this.fetchImpl(`${cleanBase}${path}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body ?? {}),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      throw new HttpError(
        503,
        `无法连接外部 Box 管理服务（${cleanBase}）：${error?.message ?? error}`,
        { appCode: "tenant-box-unavailable" },
      );
    }
    const text = await res.text().catch(() => "");
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!res.ok) {
      const reason =
        (typeof data?.error === "string" ? data.error : data?.error?.error) ||
        data?.message ||
        text.trim() ||
        `HTTP ${res.status}`;
      throw new HttpError(503, `外部 Box 管理服务返回失败（${reason}）。`, {
        appCode: "tenant-box-unavailable",
      });
    }
    return data ?? {};
  }

  namesFor(userId) {
    return tenantBoxNames(userId, {
      containerPrefix: this.containerPrefix,
      networkPrefix: this.networkPrefix,
    });
  }

  sharedNames() {
    return sharedBoxNames({
      containerPrefix: this.containerPrefix,
      networkPrefix: this.networkPrefix,
    });
  }

  sharedUserContext(userId) {
    const safeId = validateUserId(userId);
    const uid = sharedUserUid(safeId);
    const { containerName } = this.sharedNames();
    const workdir = `/data/users/${safeId}`;
    return {
      userId: safeId,
      containerName,
      workdir,
      uid,
      gid: uid,
      execPrefix: ["exec", "--user", `${uid}:${uid}`, "-w", workdir, containerName],
    };
  }

  quotaFor(userId) {
    const safeId = validateUserId(userId);
    if (this.tenants && typeof this.tenants.boxConfigForUser === "function") {
      return this.tenants.boxConfigForUser(safeId);
    }
    const settings = this.getSettings();
    const defaultPreset =
      settings.mode === "advanced"
        ? settings.advanced?.pool?.defaultPreset
        : settings.perUser?.defaultPreset;
    const presetObj = BOX_QUOTA_PRESETS[defaultPreset] ?? DEFAULT_BOX_QUOTA;
    return { ...presetObj, idleStopMinutes: 30, enabled: true, onDemand: true, updatedAt: null };
  }

  resolveUserPlan(userId) {
    const safeId = validateUserId(userId);
    const settings = this.getSettings();
    const baseQuota = this.quotaFor(safeId);

    if (settings.mode === "shared") {
      const memGb = Math.round((settings.shared.memoryMb / 1024) * 10) / 10;
      return {
        effectiveMode: "shared",
        provider: "shared-docker",
        targetUrl: null,
        dedicatedHost: null,
        override: null,
        consumesPoolSlot: false,
        maxContainers: 1,
        quota: {
          preset: "shared",
          label: `${settings.shared.cpuLimit}核 ${memGb}G（共享）`,
          cpus: settings.shared.cpuLimit,
          memoryMb: settings.shared.memoryMb,
          idleStopMinutes: settings.shared.idleStopMinutes,
          enabled: baseQuota.enabled !== false,
        },
      };
    }

    if (settings.mode === "per-user") {
      const provider = this.managerUrl ? "external" : "local-docker";
      return {
        effectiveMode: "per-user",
        provider,
        targetUrl: this.managerUrl || null,
        dedicatedHost: null,
        override: null,
        consumesPoolSlot: true,
        maxContainers: settings.perUser?.maxRunning ?? 8,
        quota: baseQuota,
      };
    }

    const override = settings.advanced?.perUserOverrides?.[safeId] ?? null;
    const overridePreset =
      typeof override === "string"
        ? override
        : override && typeof override === "object"
          ? override.preset ?? null
          : null;
    let quota = baseQuota;
    if (overridePreset && Object.hasOwn(BOX_QUOTA_PRESETS, overridePreset)) {
      const chosen = BOX_QUOTA_PRESETS[overridePreset];
      quota = {
        ...baseQuota,
        preset: chosen.id,
        cpus: chosen.cpus,
        memoryMb: chosen.memoryMb,
      };
    }
    const dedicatedHost =
      override && typeof override === "object" && override.dedicatedHost
        ? override.dedicatedHost
        : null;
    if (dedicatedHost) {
      return {
        effectiveMode: "advanced",
        provider: "dedicated-host",
        targetUrl: dedicatedHost,
        dedicatedHost,
        override,
        consumesPoolSlot: false,
        maxContainers: settings.advanced?.pool?.maxContainers ?? 8,
        quota,
      };
    }
    const provider = settings.advanced?.provider === "external" ? "external" : "local-docker";
    const targetUrl =
      provider === "external"
        ? settings.advanced?.externalUrl || this.managerUrl || null
        : null;
    return {
      effectiveMode: "advanced",
      provider,
      targetUrl,
      dedicatedHost: null,
      override,
      consumesPoolSlot: true,
      maxContainers: settings.advanced?.pool?.maxContainers ?? 8,
      quota,
    };
  }

  activePoolCount() {
    let count = 0;
    for (const entry of this.runtime.values()) {
      if ((entry.state === "running" || entry.state === "starting") && entry.consumesPoolSlot !== false) {
        count += 1;
      }
    }
    return count;
  }

  queuePositionFor(userId) {
    const idx = this.waitQueue.indexOf(userId);
    return idx >= 0 ? idx + 1 : null;
  }

  queueStatus() {
    const settings = this.getSettings();
    const maxContainers =
      settings.mode === "advanced"
        ? settings.advanced.pool.maxContainers
        : settings.mode === "per-user"
          ? settings.perUser.maxRunning
          : 1;
    const runningCount = this.activePoolCount();
    return this.waitQueue.map((uid, idx) => ({
      userId: uid,
      position: idx + 1,
      totalQueued: this.waitQueue.length,
      runningCount,
      maxContainers,
      queuedAt: this.runtime.get(uid)?.queuedAt ?? null,
    }));
  }

  statusForUser(userId) {
    const safeId = validateUserId(userId);
    const settings = this.getSettings();
    const plan = this.resolveUserPlan(safeId);
    const quota = plan.quota;

    if (settings.mode === "shared") {
      const { containerName, networkName, volumeName } = this.sharedNames();
      const ctx = this.sharedUserContext(safeId);
      const sharedState = this.sharedRuntime;
      const userEntry = this.sharedUsers.get(safeId);
      const sharedImage = sanitizeBoxImage(settings.shared.image || this.boxImage);
      return {
        userId: safeId,
        mode: "docker",
        effectiveMode: "shared",
        provider: "shared-docker",
        shared: true,
        state: sharedState?.state ?? "stopped",
        onDemand: true,
        resident: false,
        containerName,
        networkName,
        volumeName,
        workdir: ctx.workdir,
        isolation: {
          strategy: "per-user-uid-dir",
          rootMode: "0711",
          dirMode: "0700",
          uid: ctx.uid,
          gid: ctx.gid,
          workdir: ctx.workdir,
        },
        image: sharedImage,
        imageLockedToHost: true,
        endpoint: null,
        port: null,
        override: null,
        dedicatedHost: null,
        queue: null,
        quota,
        startedAt: sharedState?.startedAt ?? null,
        lastActivityAt: userEntry?.lastActivityAt ?? sharedState?.lastActivityAt ?? null,
        appliedQuota: sharedState?.appliedQuota ?? null,
        error: sharedState?.error ?? null,
      };
    }

    const { containerName, networkName } = this.namesFor(safeId);
    const state = this.runtime.get(safeId);
    const pos = this.queuePositionFor(safeId);
    const queue =
      state?.state === "queued" && pos !== null
        ? {
            queued: true,
            position: pos,
            totalQueued: this.waitQueue.length,
            runningCount: this.activePoolCount(),
            maxContainers: plan.maxContainers,
            queuedAt: state.queuedAt ?? null,
          }
        : null;
    return {
      userId: safeId,
      mode: (state?.targetUrl ?? plan.targetUrl) ? "remote" : "docker",
      effectiveMode: plan.effectiveMode,
      provider: state?.provider ?? plan.provider,
      shared: false,
      state: state?.state ?? "stopped",
      onDemand: true,
      resident: false,
      containerName: state?.containerName ?? containerName,
      networkName: state?.networkName ?? networkName,
      workdir: "/workspace",
      image: this.boxImage,
      imageLockedToHost: true,
      endpoint: state?.endpoint ?? null,
      port: state?.port ?? null,
      override: plan.override,
      dedicatedHost: plan.dedicatedHost,
      queue,
      quota: {
        preset: quota.preset,
        label: BOX_QUOTA_PRESETS[quota.preset]?.label ?? `${quota.cpus}核 ${Math.round(quota.memoryMb / 1024)}G`,
        cpus: quota.cpus,
        memoryMb: quota.memoryMb,
        idleStopMinutes: quota.idleStopMinutes,
        enabled: quota.enabled !== false,
      },
      startedAt: state?.startedAt ?? null,
      lastActivityAt: state?.lastActivityAt ?? null,
      appliedQuota: state?.appliedQuota ?? null,
      error: state?.error ?? null,
    };
  }

  summary() {
    const settings = this.getSettings();
    const { containerName, networkName, volumeName } = this.sharedNames();
    const runningCount =
      settings.mode === "shared"
        ? this.sharedRuntime?.state === "running"
          ? 1
          : 0
        : this.activePoolCount();
    const maxRunning =
      settings.mode === "advanced"
        ? settings.advanced.pool.maxContainers
        : settings.mode === "per-user"
          ? settings.perUser.maxRunning
          : 1;
    const provider =
      settings.mode === "shared"
        ? "shared-docker"
        : settings.mode === "advanced"
          ? settings.advanced.provider
          : this.managerUrl
            ? "external"
            : "local-docker";
    return {
      mode: settings.mode,
      provider,
      runningCount,
      maxRunning,
      queuedCount: settings.mode === "shared" ? 0 : this.waitQueue.length,
      queue: settings.mode === "shared" ? [] : this.queueStatus(),
      shared: {
        containerName,
        networkName,
        volumeName,
        state: this.sharedRuntime?.state ?? "stopped",
        image: sanitizeBoxImage(settings.shared.image || this.boxImage),
        cpuLimit: settings.shared.cpuLimit,
        memoryMb: settings.shared.memoryMb,
        idleStopMinutes: settings.shared.idleStopMinutes,
        activeUsers: [...this.sharedUsers.keys()],
        startedAt: this.sharedRuntime?.startedAt ?? null,
        lastActivityAt: this.sharedRuntime?.lastActivityAt ?? null,
      },
    };
  }

  listStatuses(userIds = []) {
    return userIds.map((id) => this.statusForUser(id));
  }

  touchBox(userId) {
    const safeId = validateUserId(userId);
    const settings = this.getSettings();
    if (settings.mode === "shared") {
      if (this.sharedRuntime && this.sharedRuntime.state === "running") {
        const ts = this.now();
        const iso = new Date(ts).toISOString();
        this.sharedRuntime.lastActivityAt = iso;
        this.sharedRuntime.lastActivityMs = ts;
        const userEntry = this.sharedUsers.get(safeId);
        if (userEntry) {
          userEntry.lastActivityAt = iso;
          userEntry.lastActivityMs = ts;
        }
      }
      return;
    }
    const entry = this.runtime.get(safeId);
    if (entry && entry.state === "running") {
      entry.lastActivityAt = new Date(this.now()).toISOString();
      entry.lastActivityMs = this.now();
    }
  }

  async ensureSharedNetwork() {
    const { networkName } = this.sharedNames();
    try {
      await this.docker(["network", "inspect", networkName]);
      return networkName;
    } catch {
      await this.docker([
        "network",
        "create",
        "--driver",
        "bridge",
        "--label",
        "rokbot.managed=1",
        "--label",
        "rokbot.mode=shared",
        networkName,
      ]);
      return networkName;
    }
  }

  buildSharedRunArgs(sharedCfg) {
    const { containerName, networkName, volumeName } = this.sharedNames();
    const sharedImage = sanitizeBoxImage(sharedCfg.image || this.boxImage);
    return [
      "run",
      "-d",
      "--rm",
      "--restart=no",
      "--name",
      containerName,
      "--network",
      networkName,
      "--cpus",
      String(sharedCfg.cpuLimit),
      "--memory",
      `${sharedCfg.memoryMb}m`,
      "--label",
      "rokbot.managed=1",
      "--label",
      "rokbot.on_demand=1",
      "--label",
      "rokbot.mode=shared",
      "--label",
      `rokbot.cpus=${sharedCfg.cpuLimit}`,
      "--label",
      `rokbot.memory_mb=${sharedCfg.memoryMb}`,
      "--label",
      `rokbot.image=${sharedImage}`,
      "-e",
      "ROKBOT_BOX_MODE=shared",
      "-v",
      `${volumeName}:/data/users`,
      sharedImage,
    ];
  }

  async ensureSharedUserDir(userId) {
    const ctx = this.sharedUserContext(userId);
    await this.docker([
      "exec",
      "-u",
      "0:0",
      ctx.containerName,
      "sh",
      "-c",
      'mkdir -p /data/users && chmod 0711 /data/users && mkdir -p "$1" && chown "$2:$2" "$1" && chmod 0700 "$1"',
      "--",
      ctx.workdir,
      String(ctx.uid),
    ]);
    return ctx;
  }

  async ensureSharedBox(userId, settings) {
    const safeId = validateUserId(userId);
    const sharedCfg = settings.shared;
    const sharedImage = sanitizeBoxImage(sharedCfg.image || this.boxImage);

    const launchIfNeeded = async () => {
      if (
        this.sharedRuntime?.state === "running" &&
        this.sharedRuntime.image === sharedImage &&
        this.sharedRuntime.cpuLimit === sharedCfg.cpuLimit &&
        this.sharedRuntime.memoryMb === sharedCfg.memoryMb
      ) {
        return;
      }
      if (this.sharedInFlight) {
        await this.sharedInFlight;
        return;
      }
      const task = (async () => {
        const { containerName } = this.sharedNames();
        this.sharedRuntime = {
          state: "starting",
          startedAt: null,
          lastActivityAt: null,
          lastActivityMs: this.now(),
          appliedQuota: null,
          image: sharedImage,
          cpuLimit: sharedCfg.cpuLimit,
          memoryMb: sharedCfg.memoryMb,
          error: null,
        };
        try {
          await this.ensureSharedNetwork();
          await this.docker(["rm", "-f", containerName]).catch(() => {});
          await this.docker(this.buildSharedRunArgs(sharedCfg));
          const ts = this.now();
          const iso = new Date(ts).toISOString();
          this.sharedRuntime = {
            state: "running",
            startedAt: iso,
            lastActivityAt: iso,
            lastActivityMs: ts,
            appliedQuota: {
              preset: "shared",
              cpus: sharedCfg.cpuLimit,
              memoryMb: sharedCfg.memoryMb,
            },
            image: sharedImage,
            cpuLimit: sharedCfg.cpuLimit,
            memoryMb: sharedCfg.memoryMb,
            error: null,
          };
          this.sharedUsers.clear();
        } catch (error) {
          const translated =
            error instanceof HttpError
              ? error
              : (() => {
                  const info = classifyDockerError(error, sharedImage);
                  return new HttpError(info.status, info.message, {
                    appCode: "tenant-box-unavailable",
                  });
                })();
          this.sharedRuntime = {
            state: "error",
            startedAt: null,
            lastActivityAt: null,
            lastActivityMs: this.now(),
            appliedQuota: null,
            image: sharedImage,
            cpuLimit: sharedCfg.cpuLimit,
            memoryMb: sharedCfg.memoryMb,
            error: translated.message ?? "启动共享 Box 失败",
          };
          throw translated;
        } finally {
          this.sharedInFlight = null;
        }
      })();
      this.sharedInFlight = task;
      await task;
    };

    await launchIfNeeded();
    if (!this.sharedUsers.has(safeId)) {
      const ctx = await this.ensureSharedUserDir(safeId);
      const ts = this.now();
      const iso = new Date(ts).toISOString();
      this.sharedUsers.set(safeId, {
        uid: ctx.uid,
        gid: ctx.gid,
        workdir: ctx.workdir,
        attachedAt: iso,
        lastActivityAt: iso,
        lastActivityMs: ts,
      });
    }
    this.touchBox(safeId);
    return this.statusForUser(safeId);
  }

  async stopSharedBox({ removeNetwork = false, removeVolume = false } = {}) {
    const { containerName, networkName, volumeName } = this.sharedNames();
    await this.docker(["rm", "-f", containerName]).catch(() => {});
    if (removeNetwork) {
      await this.docker(["network", "rm", networkName]).catch(() => {});
    }
    if (removeVolume) {
      await this.docker(["volume", "rm", "-f", volumeName]).catch(() => {});
    }
    this.sharedUsers.clear();
    this.sharedRuntime = {
      state: "stopped",
      startedAt: null,
      lastActivityAt: null,
      lastActivityMs: 0,
      appliedQuota: null,
      image: sanitizeBoxImage(this.getSettings().shared.image || this.boxImage),
      cpuLimit: null,
      memoryMb: null,
      error: null,
    };
  }

  async ensureNetwork(userId) {
    const safeId = validateUserId(userId);
    const { networkName } = this.namesFor(safeId);
    try {
      await this.docker(["network", "inspect", networkName]);
      return networkName;
    } catch {
      await this.docker([
        "network",
        "create",
        "--driver",
        "bridge",
        "--label",
        "rokbot.managed=1",
        "--label",
        `rokbot.user=${safeId}`,
        networkName,
      ]);
      return networkName;
    }
  }

  buildRunArgs(userId, quota) {
    const safeId = validateUserId(userId);
    const { containerName, networkName } = this.namesFor(safeId);
    const workspaceDir = this.tenants?.userBoxWorkspaceDir?.(safeId) ?? null;
    const args = [
      "run",
      "-d",
      "--rm",
      "--restart=no",
      "--name",
      containerName,
      "--network",
      networkName,
      "--cpus",
      String(quota.cpus),
      "--memory",
      `${quota.memoryMb}m`,
      "--label",
      "rokbot.managed=1",
      "--label",
      "rokbot.on_demand=1",
      "--label",
      `rokbot.user=${safeId}`,
      "--label",
      `rokbot.cpus=${quota.cpus}`,
      "--label",
      `rokbot.memory_mb=${quota.memoryMb}`,
      "--label",
      `rokbot.image=${this.boxImage}`,
      "-e",
      `ROKBOT_TENANT_USER=${safeId}`,
    ];
    if (workspaceDir) {
      args.push("-v", `${workspaceDir}:/workspace`);
    }
    args.push(this.boxImage);
    return args;
  }

  launchUserBox(safeId, plan) {
    const quota = plan.quota;
    const { containerName, networkName } = this.namesFor(safeId);
    this.runtime.set(safeId, {
      state: "starting",
      startedAt: null,
      lastActivityAt: null,
      lastActivityMs: this.now(),
      appliedQuota: null,
      image: this.boxImage,
      containerName,
      networkName,
      endpoint: null,
      port: null,
      provider: plan.provider,
      targetUrl: plan.targetUrl,
      consumesPoolSlot: plan.consumesPoolSlot,
      error: null,
    });

    const task = (async () => {
      try {
        let resolvedContainer = containerName;
        let resolvedNetwork = networkName;
        let endpoint = null;
        let port = null;

        if (this.tenants?.userBoxWorkspaceDir) {
          await mkdir(this.tenants.userBoxWorkspaceDir(safeId), {
            recursive: true,
            mode: 0o700,
          });
        }

        if (plan.targetUrl) {
          const remote = await this.requestManager(
            plan.targetUrl,
            `/boxes/${encodeURIComponent(safeId)}/start`,
            {
              userId: safeId,
              containerName,
              networkName,
              image: this.boxImage,
              effectiveMode: plan.effectiveMode,
              dedicatedHost: plan.dedicatedHost,
              quota: {
                preset: quota.preset,
                cpus: quota.cpus,
                memoryMb: quota.memoryMb,
                idleStopMinutes: quota.idleStopMinutes,
              },
              workspaceDir: this.tenants?.userBoxWorkspaceDir?.(safeId) ?? null,
            },
          );
          if (typeof remote?.endpoint === "string" && remote.endpoint.trim()) {
            endpoint = remote.endpoint.trim();
          }
          if (Number.isInteger(Number(remote?.port)) && Number(remote.port) > 0) {
            port = Number(remote.port);
          }
          if (typeof remote?.containerName === "string" && remote.containerName.trim()) {
            resolvedContainer = remote.containerName.trim();
          }
          if (typeof remote?.networkName === "string" && remote.networkName.trim()) {
            resolvedNetwork = remote.networkName.trim();
          }
        } else {
          await this.ensureNetwork(safeId);
          // Remove any stale container with the same name before launching cleanly with current quota.
          await this.docker(["rm", "-f", containerName]).catch(() => {});
          const runArgs = this.buildRunArgs(safeId, quota);
          await this.docker(runArgs);
        }

        const ts = this.now();
        const iso = new Date(ts).toISOString();
        this.runtime.set(safeId, {
          state: "running",
          startedAt: iso,
          lastActivityAt: iso,
          lastActivityMs: ts,
          appliedQuota: { preset: quota.preset, cpus: quota.cpus, memoryMb: quota.memoryMb },
          image: this.boxImage,
          containerName: resolvedContainer,
          networkName: resolvedNetwork,
          endpoint,
          port,
          provider: plan.provider,
          targetUrl: plan.targetUrl,
          consumesPoolSlot: plan.consumesPoolSlot,
          error: null,
        });
        return this.statusForUser(safeId);
      } catch (error) {
        const translated =
          error instanceof HttpError
            ? error
            : (() => {
                const info = classifyDockerError(error, this.boxImage);
                return new HttpError(info.status, info.message, {
                  appCode: "tenant-box-unavailable",
                });
              })();
        this.runtime.set(safeId, {
          state: "error",
          startedAt: null,
          lastActivityAt: null,
          lastActivityMs: this.now(),
          appliedQuota: null,
          image: this.boxImage,
          containerName,
          networkName,
          endpoint: null,
          port: null,
          provider: plan.provider,
          targetUrl: plan.targetUrl,
          consumesPoolSlot: false,
          error: translated.message ?? "启动 Box 失败",
        });
        void this.drainQueue().catch(() => {});
        throw translated;
      } finally {
        this.inFlight.delete(safeId);
      }
    })();

    this.inFlight.set(safeId, task);
    return task;
  }

  enqueueWaiter(safeId) {
    return new Promise((resolve, reject) => {
      const list = this.waiters.get(safeId) ?? [];
      list.push({ resolve, reject });
      this.waiters.set(safeId, list);
    });
  }

  settleWaiters(safeId, { value = null, error = null } = {}) {
    const list = this.waiters.get(safeId);
    if (!list) return;
    this.waiters.delete(safeId);
    for (const waiter of list) {
      if (error) waiter.reject(error);
      else waiter.resolve(value);
    }
  }

  drainQueue() {
    if (this.draining) {
      this.drainRequested = true;
      return this.draining;
    }
    let settled = false;
    const run = (async () => {
      try {
        do {
          this.drainRequested = false;
          while (this.waitQueue.length > 0) {
            const settings = this.getSettings();
            if (settings.mode === "shared") break;
            const nextId = this.waitQueue[0];
            const plan = this.resolveUserPlan(nextId);
            if (plan.consumesPoolSlot && this.activePoolCount() >= plan.maxContainers) {
              break;
            }
            this.waitQueue.shift();
            if (plan.quota.enabled === false) {
              this.runtime.set(nextId, {
                state: "stopped",
                startedAt: null,
                lastActivityAt: null,
                lastActivityMs: 0,
                appliedQuota: null,
                image: this.boxImage,
                ...this.namesFor(nextId),
                endpoint: null,
                port: null,
                provider: plan.provider,
                targetUrl: plan.targetUrl,
                consumesPoolSlot: false,
                error: null,
              });
              this.settleWaiters(nextId, {
                error: new HttpError(403, "当前用户的 Box 执行容器已被管理员禁用"),
              });
              continue;
            }
            try {
              const box = await this.launchUserBox(nextId, plan);
              this.settleWaiters(nextId, { value: box });
            } catch (error) {
              this.settleWaiters(nextId, { error });
            }
          }
        } while (this.drainRequested);
      } finally {
        settled = true;
        this.draining = null;
      }
    })();
    if (!settled) this.draining = run;
    return run;
  }

  async ensureBox(userId, { wait = false } = {}) {
    const safeId = validateUserId(userId);
    const settings = this.getSettings();
    if (settings.mode === "shared") {
      const quota = this.quotaFor(safeId);
      check(quota.enabled !== false, 403, "当前用户的 Box 执行容器已被管理员禁用");
      return this.ensureSharedBox(safeId, settings);
    }

    const plan = this.resolveUserPlan(safeId);
    const quota = plan.quota;
    check(quota.enabled !== false, 403, "当前用户的 Box 执行容器已被管理员禁用");

    const existing = this.runtime.get(safeId);
    if (
      existing?.state === "running" &&
      existing.appliedQuota?.cpus === quota.cpus &&
      existing.appliedQuota?.memoryMb === quota.memoryMb &&
      existing.image === this.boxImage &&
      existing.provider === plan.provider &&
      existing.targetUrl === plan.targetUrl
    ) {
      this.touchBox(safeId);
      return this.statusForUser(safeId);
    }

    if (this.inFlight.has(safeId)) {
      return this.inFlight.get(safeId);
    }

    const holdsSlot =
      existing &&
      (existing.state === "running" || existing.state === "starting") &&
      existing.consumesPoolSlot !== false;

    if (plan.consumesPoolSlot && !holdsSlot && this.activePoolCount() >= plan.maxContainers) {
      if (!this.waitQueue.includes(safeId)) {
        this.waitQueue.push(safeId);
      }
      const ts = this.now();
      this.runtime.set(safeId, {
        state: "queued",
        queuedAt: existing?.state === "queued" && existing.queuedAt ? existing.queuedAt : new Date(ts).toISOString(),
        queuedAtMs: existing?.state === "queued" && existing.queuedAtMs ? existing.queuedAtMs : ts,
        startedAt: null,
        lastActivityAt: null,
        lastActivityMs: ts,
        appliedQuota: null,
        image: this.boxImage,
        ...this.namesFor(safeId),
        endpoint: null,
        port: null,
        provider: plan.provider,
        targetUrl: plan.targetUrl,
        consumesPoolSlot: false,
        error: null,
      });
      if (wait) {
        return this.enqueueWaiter(safeId);
      }
      return this.statusForUser(safeId);
    }

    const qIdx = this.waitQueue.indexOf(safeId);
    if (qIdx >= 0) this.waitQueue.splice(qIdx, 1);

    return this.launchUserBox(safeId, plan);
  }

  async stopBox(userId, { removeNetwork = false, userOnly = false } = {}) {
    const safeId = validateUserId(userId);
    const settings = this.getSettings();
    if (settings.mode === "shared") {
      if (userOnly) {
        this.sharedUsers.delete(safeId);
        if (this.sharedRuntime?.state === "running") {
          const ctx = this.sharedUserContext(safeId);
          await this.docker([
            "exec",
            "-u",
            "0:0",
            ctx.containerName,
            "sh",
            "-c",
            'rm -rf "$1"',
            "--",
            ctx.workdir,
          ]).catch(() => {});
        }
        return this.statusForUser(safeId);
      }
      await this.stopSharedBox({ removeNetwork });
      return this.statusForUser(safeId);
    }

    const qIdx = this.waitQueue.indexOf(safeId);
    if (qIdx >= 0) this.waitQueue.splice(qIdx, 1);
    this.settleWaiters(safeId, { error: new HttpError(409, "Box 启动排队已取消") });

    const existing = this.runtime.get(safeId);
    const plan = this.resolveUserPlan(safeId);
    const { containerName, networkName } = this.namesFor(safeId);
    const resolvedContainer = existing?.containerName ?? containerName;
    const resolvedNetwork = existing?.networkName ?? networkName;
    const targetUrl = existing?.targetUrl ?? plan.targetUrl;

    if (targetUrl) {
      await this.requestManager(targetUrl, `/boxes/${encodeURIComponent(safeId)}/stop`, {
        userId: safeId,
        containerName: resolvedContainer,
        networkName: resolvedNetwork,
        removeNetwork: Boolean(removeNetwork),
      });
    } else {
      await this.docker(["rm", "-f", resolvedContainer]).catch(() => {});
      if (removeNetwork) {
        await this.docker(["network", "rm", resolvedNetwork]).catch(() => {});
      }
    }

    this.runtime.set(safeId, {
      state: "stopped",
      startedAt: null,
      lastActivityAt: null,
      lastActivityMs: 0,
      appliedQuota: null,
      image: this.boxImage,
      containerName,
      networkName,
      endpoint: null,
      port: null,
      provider: plan.provider,
      targetUrl: plan.targetUrl,
      consumesPoolSlot: false,
      error: null,
    });
    await this.drainQueue().catch(() => {});
    return this.statusForUser(safeId);
  }

  async stopTrackedEntry(uid, entry, { removeNetwork = true } = {}) {
    const { containerName, networkName } = this.namesFor(uid);
    const resolvedContainer = entry?.containerName ?? containerName;
    const resolvedNetwork = entry?.networkName ?? networkName;
    if (entry?.targetUrl) {
      await this.requestManager(entry.targetUrl, `/boxes/${encodeURIComponent(uid)}/stop`, {
        userId: uid,
        containerName: resolvedContainer,
        networkName: resolvedNetwork,
        removeNetwork: Boolean(removeNetwork),
      }).catch(() => {});
    } else {
      await this.docker(["rm", "-f", resolvedContainer]).catch(() => {});
      if (removeNetwork) {
        await this.docker(["network", "rm", resolvedNetwork]).catch(() => {});
      }
    }
    this.runtime.set(uid, {
      state: "stopped",
      startedAt: null,
      lastActivityAt: null,
      lastActivityMs: 0,
      appliedQuota: null,
      image: this.boxImage,
      containerName,
      networkName,
      endpoint: null,
      port: null,
      error: null,
    });
    return { containerName: resolvedContainer, networkName: resolvedNetwork };
  }

  cancelAllQueued(reason = "Box 模式已切换，排队已取消") {
    const cancelled = [...this.waitQueue];
    this.waitQueue.length = 0;
    for (const uid of cancelled) {
      this.settleWaiters(uid, { error: new HttpError(409, reason) });
      const { containerName, networkName } = this.namesFor(uid);
      this.runtime.set(uid, {
        state: "stopped",
        startedAt: null,
        lastActivityAt: null,
        lastActivityMs: 0,
        appliedQuota: null,
        image: this.boxImage,
        containerName,
        networkName,
        endpoint: null,
        port: null,
        error: null,
      });
    }
    return cancelled;
  }

  async applySettings(nextSettings, prevSettings = null) {
    const run = this.transitionTail.then(async () => {
      const prev = prevSettings
        ? normalizeTenantBoxSettings(prevSettings, { defaultImage: this.boxImage })
        : this.getSettings();
      const next = normalizeTenantBoxSettings(nextSettings, { defaultImage: this.boxImage });
      this.localSettings = next;
      this.probeCache = null;

      const stoppedContainers = [];
      const removedNetworks = [];
      let cancelledQueued = [];

      if (prev.mode !== "shared" && next.mode === "shared") {
        cancelledQueued = this.cancelAllQueued("已切换到共享 Box 模式，排队已取消");
        for (const [uid, entry] of [...this.runtime.entries()]) {
          if (entry.state === "running" || entry.state === "starting") {
            const stopped = await this.stopTrackedEntry(uid, entry, { removeNetwork: true });
            stoppedContainers.push(stopped.containerName);
            removedNetworks.push(stopped.networkName);
          }
        }
      } else if (prev.mode === "shared" && next.mode !== "shared") {
        const { containerName, networkName } = this.sharedNames();
        const wasActive =
          this.sharedRuntime?.state === "running" || this.sharedRuntime?.state === "starting";
        await this.stopSharedBox({ removeNetwork: true });
        if (wasActive) stoppedContainers.push(containerName);
        removedNetworks.push(networkName);
      } else if (prev.mode === "shared" && next.mode === "shared") {
        const specChanged =
          prev.shared.image !== next.shared.image ||
          prev.shared.cpuLimit !== next.shared.cpuLimit ||
          prev.shared.memoryMb !== next.shared.memoryMb;
        if (specChanged && this.sharedRuntime?.state === "running") {
          const { containerName } = this.sharedNames();
          await this.stopSharedBox({ removeNetwork: false });
          stoppedContainers.push(containerName);
        }
      } else {
        const providerChanged =
          prev.advanced.provider !== next.advanced.provider ||
          prev.advanced.externalUrl !== next.advanced.externalUrl;
        if (providerChanged) {
          cancelledQueued = this.cancelAllQueued("Box 提供方已变更，排队已取消");
        }
        for (const [uid, entry] of [...this.runtime.entries()]) {
          if (entry.state !== "running" && entry.state !== "starting") continue;
          const nextPlan = this.resolveUserPlan(uid);
          if (entry.provider !== nextPlan.provider || entry.targetUrl !== nextPlan.targetUrl) {
            const stopped = await this.stopTrackedEntry(uid, entry, { removeNetwork: true });
            stoppedContainers.push(stopped.containerName);
            removedNetworks.push(stopped.networkName);
          }
        }
        await this.drainQueue().catch(() => {});
      }

      return {
        modeChanged: prev.mode !== next.mode,
        fromMode: prev.mode,
        toMode: next.mode,
        stoppedContainers,
        removedNetworks,
        cancelledQueued,
      };
    });
    this.transitionTail = run.catch(() => {});
    return run;
  }

  async sweepIdleBoxes() {
    const settings = this.getSettings();
    const currentMs = this.now();
    if (settings.mode === "shared") {
      if (this.sharedRuntime?.state !== "running") return [];
      const idleLimitMs = (settings.shared.idleStopMinutes ?? 60) * 60_000;
      if (currentMs - (this.sharedRuntime.lastActivityMs ?? 0) >= idleLimitMs) {
        try {
          await this.stopSharedBox({ removeNetwork: false });
          return ["shared"];
        } catch (error) {
          this.log(`idle stop failed for shared box: ${error?.message ?? error}`);
        }
      }
      return [];
    }

    const stopped = [];
    for (const [userId, entry] of [...this.runtime.entries()]) {
      if (entry.state !== "running") continue;
      const quota = this.quotaFor(userId);
      const idleLimitMs = (quota.idleStopMinutes ?? 30) * 60_000;
      if (currentMs - (entry.lastActivityMs ?? 0) >= idleLimitMs) {
        try {
          await this.stopBox(userId, { removeNetwork: false });
          stopped.push(userId);
        } catch (error) {
          this.log(`idle stop failed for ${userId}: ${error?.message ?? error}`);
        }
      }
    }
    return stopped;
  }

  startIdleSweeper() {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => {
      void this.sweepIdleBoxes().catch(() => {});
    }, this.sweepIntervalMs);
    this.sweepTimer.unref?.();
  }

  stopIdleSweeper() {
    if (!this.sweepTimer) return;
    clearInterval(this.sweepTimer);
    this.sweepTimer = null;
  }
}
