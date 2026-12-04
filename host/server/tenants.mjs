import { randomBytes } from "node:crypto";
import {
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  utimes,
} from "node:fs/promises";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { validateAgentId } from "./library.mjs";
import { JsonStore, readJson, writePrivate } from "./storage.mjs";
import { check, HttpError } from "./security.mjs";

export const DEFAULT_TENANT_ID = "default";
export const PRIMARY_USER_ID = "default";
export const VALID_ROLES = new Set(["admin", "member"]);
export const VALID_USER_ID_RE = /^[a-z0-9][a-z0-9_-]{1,62}$/;
export const VALID_TENANT_ID_RE = /^[a-z0-9][a-z0-9_-]{1,62}$/;
export const VALID_USERNAME_RE = /^[a-zA-Z0-9._-]{2,32}$/;
export const VALID_OWNER_AGENT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export const BOX_QUOTA_PRESETS = Object.freeze({
  standard: Object.freeze({ id: "standard", label: "2核 4G", cpus: 2, memoryMb: 4096 }),
  high: Object.freeze({ id: "high", label: "4核 8G", cpus: 4, memoryMb: 8192 }),
});
export const DEFAULT_BOX_QUOTA = BOX_QUOTA_PRESETS.standard;
export const DEFAULT_BOX_IDLE_STOP_MINUTES = 30;
const ALLOWED_BOX_TIERS = new Map([
  ["2:4096", BOX_QUOTA_PRESETS.standard],
  ["4:8192", BOX_QUOTA_PRESETS.high],
]);

export function validateBoxConfig(input = {}, previous = null) {
  check(input && typeof input === "object" && !Array.isArray(input), 400, "Box 配置无效");
  check(
    input.image === undefined || input.image === null || input.image === "",
    400,
    "Box 镜像由 Host 统一指定，不允许用户或单账号自选镜像",
  );
  const base = previous && typeof previous === "object"
    ? {
        preset: previous.preset ?? DEFAULT_BOX_QUOTA.id,
        cpus: previous.cpus ?? DEFAULT_BOX_QUOTA.cpus,
        memoryMb: previous.memoryMb ?? DEFAULT_BOX_QUOTA.memoryMb,
        idleStopMinutes: previous.idleStopMinutes ?? DEFAULT_BOX_IDLE_STOP_MINUTES,
        enabled: previous.enabled !== false,
      }
    : {
        preset: DEFAULT_BOX_QUOTA.id,
        cpus: DEFAULT_BOX_QUOTA.cpus,
        memoryMb: DEFAULT_BOX_QUOTA.memoryMb,
        idleStopMinutes: DEFAULT_BOX_IDLE_STOP_MINUTES,
        enabled: true,
      };

  let cpus = base.cpus;
  let memoryMb = base.memoryMb;
  let preset = base.preset;

  if (input.preset !== undefined) {
    check(typeof input.preset === "string" && Object.hasOwn(BOX_QUOTA_PRESETS, input.preset), 400, "Box 规格仅支持 standard（2核4G）或 high（4核8G）");
    const chosen = BOX_QUOTA_PRESETS[input.preset];
    preset = chosen.id;
    cpus = chosen.cpus;
    memoryMb = chosen.memoryMb;
  }
  if (input.cpus !== undefined || input.memoryMb !== undefined) {
    const nextCpus = input.cpus !== undefined ? Number(input.cpus) : cpus;
    const nextMemoryMb = input.memoryMb !== undefined ? Number(input.memoryMb) : memoryMb;
    const matched = ALLOWED_BOX_TIERS.get(`${nextCpus}:${nextMemoryMb}`);
    check(matched, 400, "Box CPU/内存仅支持 2核4G（2/4096）或 4核8G（4/8192）");
    preset = matched.id;
    cpus = matched.cpus;
    memoryMb = matched.memoryMb;
  }

  let idleStopMinutes = base.idleStopMinutes;
  if (input.idleStopMinutes !== undefined) {
    const mins = Number(input.idleStopMinutes);
    check(Number.isInteger(mins) && mins >= 5 && mins <= 1440, 400, "空闲自动停止时间需为 5–1440 分钟");
    idleStopMinutes = mins;
  }

  let enabled = base.enabled;
  if (input.enabled !== undefined) {
    check(typeof input.enabled === "boolean", 400, "Box 启用状态无效");
    enabled = input.enabled;
  }

  return {
    preset,
    cpus,
    memoryMb,
    idleStopMinutes,
    enabled,
    onDemand: true,
  };
}

export const TENANT_BOX_MODES = Object.freeze(["shared", "per-user", "advanced"]);
export const TENANT_BOX_ADVANCED_PROVIDERS = Object.freeze(["local-docker", "external"]);
export const DEFAULT_SHARED_BOX_IMAGE = "rokbot-box:latest";
export const SAFE_BOX_IMAGE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{1,254}$/;
export const TENANT_BOX_LIMITS = Object.freeze({
  sharedCpuMin: 0.5,
  sharedCpuMax: 64,
  sharedMemoryMbMin: 512,
  sharedMemoryMbMax: 131072,
  idleStopMin: 5,
  idleStopMax: 1440,
  maxRunningMin: 1,
  maxRunningMax: 256,
  maxOverrides: 500,
});

export function sanitizeBoxServiceUrl(url, label = "Box 服务地址") {
  if (url === undefined || url === null) return null;
  check(typeof url === "string", 400, `${label}必须是字符串`);
  const raw = url.trim();
  if (!raw) return null;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new HttpError(400, `${label}不是有效的 HTTP(S) 地址`);
  }
  check(
    (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      !parsed.username &&
      !parsed.password &&
      !parsed.search &&
      !parsed.hash,
    400,
    `${label}只能是 HTTP(S) 地址且不能包含账号、查询参数或锚点`,
  );
  return raw.replace(/\/+$/, "");
}

function safeDefaultImage(defaultImage) {
  const candidate = typeof defaultImage === "string" ? defaultImage.trim() : "";
  return candidate && SAFE_BOX_IMAGE_RE.test(candidate) ? candidate : DEFAULT_SHARED_BOX_IMAGE;
}

export function envDefaultBoxImage(env = process.env) {
  return safeDefaultImage(
    env?.ROKBOT_BOX_IMAGE || env?.GROKBOT_BOX_IMAGE || DEFAULT_SHARED_BOX_IMAGE,
  );
}

export function envBoxManagerUrl(env = process.env) {
  const raw = env?.ROKBOT_BOX_MANAGER_URL || env?.GROKBOT_BOX_MANAGER_URL || "";
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    return sanitizeBoxServiceUrl(raw, "ROKBOT_BOX_MANAGER_URL");
  } catch {
    return null;
  }
}

function resolveFallbackManagerUrl(url) {
  if (typeof url !== "string" || !url.trim()) return null;
  try {
    return sanitizeBoxServiceUrl(url, "ROKBOT_BOX_MANAGER_URL");
  } catch {
    return null;
  }
}

function checkAllowedKeys(obj, allowed, label) {
  const allowedSet = new Set(allowed);
  const unknown = Object.keys(obj).filter((key) => !allowedSet.has(key));
  check(
    unknown.length === 0,
    400,
    `${label} 包含未知字段：${unknown.join(", ")}（允许的键：${allowed.join("、")}）`,
  );
}

export function defaultTenantBoxSettings({ defaultImage = DEFAULT_SHARED_BOX_IMAGE } = {}) {
  return {
    mode: "per-user",
    shared: {
      image: safeDefaultImage(defaultImage),
      cpuLimit: 4,
      memoryMb: 8192,
      idleStopMinutes: 60,
    },
    perUser: {
      defaultPreset: "standard",
      maxRunning: 8,
    },
    advanced: {
      provider: "local-docker",
      externalUrl: null,
      pool: {
        maxContainers: 8,
        defaultPreset: "standard",
      },
      perUserOverrides: {},
    },
  };
}

function normalizeOverrideEntry(value) {
  if (typeof value === "string") {
    return Object.hasOwn(BOX_QUOTA_PRESETS, value) ? value : null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const out = {};
  if (typeof value.preset === "string" && Object.hasOwn(BOX_QUOTA_PRESETS, value.preset)) {
    out.preset = value.preset;
  }
  if (typeof value.dedicatedHost === "string") {
    try {
      const sanitized = sanitizeBoxServiceUrl(value.dedicatedHost);
      if (sanitized) out.dedicatedHost = sanitized;
    } catch { /* ignore invalid legacy value during normalization */ }
  }
  return Object.keys(out).length > 0 ? out : null;
}

export function normalizeTenantBoxSettings(
  stored,
  { defaultImage = DEFAULT_SHARED_BOX_IMAGE, envManagerUrl = envBoxManagerUrl() } = {},
) {
  const defaults = defaultTenantBoxSettings({ defaultImage });
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) {
    return defaults;
  }

  const mode = TENANT_BOX_MODES.includes(stored.mode) ? stored.mode : defaults.mode;

  const sharedIn = stored.shared && typeof stored.shared === "object" && !Array.isArray(stored.shared)
    ? stored.shared
    : {};
  const sharedImage =
    typeof sharedIn.image === "string" && SAFE_BOX_IMAGE_RE.test(sharedIn.image.trim())
      ? sharedIn.image.trim()
      : defaults.shared.image;
  const cpuNum = Number(sharedIn.cpuLimit);
  const sharedCpu =
    Number.isFinite(cpuNum) &&
    cpuNum >= TENANT_BOX_LIMITS.sharedCpuMin &&
    cpuNum <= TENANT_BOX_LIMITS.sharedCpuMax
      ? cpuNum
      : defaults.shared.cpuLimit;
  const memNum = Number(sharedIn.memoryMb);
  const sharedMem =
    Number.isInteger(memNum) &&
    memNum >= TENANT_BOX_LIMITS.sharedMemoryMbMin &&
    memNum <= TENANT_BOX_LIMITS.sharedMemoryMbMax
      ? memNum
      : defaults.shared.memoryMb;
  const idleNum = Number(sharedIn.idleStopMinutes);
  const sharedIdle =
    Number.isInteger(idleNum) &&
    idleNum >= TENANT_BOX_LIMITS.idleStopMin &&
    idleNum <= TENANT_BOX_LIMITS.idleStopMax
      ? idleNum
      : defaults.shared.idleStopMinutes;

  const perUserIn = stored.perUser && typeof stored.perUser === "object" && !Array.isArray(stored.perUser)
    ? stored.perUser
    : {};
  const perUserPreset =
    typeof perUserIn.defaultPreset === "string" && Object.hasOwn(BOX_QUOTA_PRESETS, perUserIn.defaultPreset)
      ? perUserIn.defaultPreset
      : defaults.perUser.defaultPreset;
  const maxRunNum = Number(perUserIn.maxRunning);
  const perUserMaxRunning =
    Number.isInteger(maxRunNum) &&
    maxRunNum >= TENANT_BOX_LIMITS.maxRunningMin &&
    maxRunNum <= TENANT_BOX_LIMITS.maxRunningMax
      ? maxRunNum
      : defaults.perUser.maxRunning;

  const advIn = stored.advanced && typeof stored.advanced === "object" && !Array.isArray(stored.advanced)
    ? stored.advanced
    : {};
  let provider = TENANT_BOX_ADVANCED_PROVIDERS.includes(advIn.provider)
    ? advIn.provider
    : defaults.advanced.provider;
  let externalUrl = null;
  if (typeof advIn.externalUrl === "string") {
    try {
      externalUrl = sanitizeBoxServiceUrl(advIn.externalUrl);
    } catch {
      externalUrl = null;
    }
  }
  const fallbackManagerUrl = resolveFallbackManagerUrl(envManagerUrl);
  if (provider === "external" && !externalUrl && !fallbackManagerUrl) {
    provider = "local-docker";
  }
  const poolIn = advIn.pool && typeof advIn.pool === "object" && !Array.isArray(advIn.pool)
    ? advIn.pool
    : {};
  const poolMaxNum = Number(poolIn.maxContainers);
  const poolMaxContainers =
    Number.isInteger(poolMaxNum) &&
    poolMaxNum >= TENANT_BOX_LIMITS.maxRunningMin &&
    poolMaxNum <= TENANT_BOX_LIMITS.maxRunningMax
      ? poolMaxNum
      : defaults.advanced.pool.maxContainers;
  const poolDefaultPreset =
    typeof poolIn.defaultPreset === "string" && Object.hasOwn(BOX_QUOTA_PRESETS, poolIn.defaultPreset)
      ? poolIn.defaultPreset
      : defaults.advanced.pool.defaultPreset;

  const perUserOverrides = {};
  if (
    advIn.perUserOverrides &&
    typeof advIn.perUserOverrides === "object" &&
    !Array.isArray(advIn.perUserOverrides)
  ) {
    for (const [uid, entry] of Object.entries(advIn.perUserOverrides)) {
      if (!VALID_USER_ID_RE.test(uid)) continue;
      const normalized = normalizeOverrideEntry(entry);
      if (normalized) perUserOverrides[uid] = normalized;
    }
  }

  return {
    mode,
    shared: {
      image: sharedImage,
      cpuLimit: sharedCpu,
      memoryMb: sharedMem,
      idleStopMinutes: sharedIdle,
    },
    perUser: {
      defaultPreset: perUserPreset,
      maxRunning: perUserMaxRunning,
    },
    advanced: {
      provider,
      externalUrl,
      pool: {
        maxContainers: poolMaxContainers,
        defaultPreset: poolDefaultPreset,
      },
      perUserOverrides,
    },
  };
}

export function validateTenantBoxSettings(
  input = {},
  previous = null,
  { defaultImage = DEFAULT_SHARED_BOX_IMAGE, envManagerUrl = envBoxManagerUrl() } = {},
) {
  check(input && typeof input === "object" && !Array.isArray(input), 400, "tenantBox 配置无效");
  checkAllowedKeys(input, ["mode", "shared", "perUser", "advanced"], "tenantBox");
  const base = normalizeTenantBoxSettings(previous, { defaultImage, envManagerUrl });

  let mode = base.mode;
  if (input.mode !== undefined) {
    check(
      typeof input.mode === "string" && TENANT_BOX_MODES.includes(input.mode),
      400,
      "Box 分配模式仅支持 shared、per-user 或 advanced",
    );
    mode = input.mode;
  }

  const shared = { ...base.shared };
  if (input.shared !== undefined) {
    check(input.shared && typeof input.shared === "object" && !Array.isArray(input.shared), 400, "shared 配置格式无效");
    checkAllowedKeys(input.shared, ["image", "cpuLimit", "memoryMb", "idleStopMinutes"], "shared");
    if (input.shared.image !== undefined) {
      if (input.shared.image === null || input.shared.image === "") {
        shared.image = safeDefaultImage(defaultImage);
      } else {
        check(typeof input.shared.image === "string", 400, "共享 Box 镜像名称无效");
        const trimmed = input.shared.image.trim();
        if (!trimmed) {
          shared.image = safeDefaultImage(defaultImage);
        } else {
          check(SAFE_BOX_IMAGE_RE.test(trimmed), 400, "共享 Box 镜像名称无效");
          shared.image = trimmed;
        }
      }
    }
    if (input.shared.cpuLimit !== undefined) {
      const cpu = Number(input.shared.cpuLimit);
      check(
        Number.isFinite(cpu) &&
          cpu >= TENANT_BOX_LIMITS.sharedCpuMin &&
          cpu <= TENANT_BOX_LIMITS.sharedCpuMax,
        400,
        `共享 Box CPU 配额需在 ${TENANT_BOX_LIMITS.sharedCpuMin}–${TENANT_BOX_LIMITS.sharedCpuMax} 核之间`,
      );
      shared.cpuLimit = cpu;
    }
    if (input.shared.memoryMb !== undefined) {
      const mem = Number(input.shared.memoryMb);
      check(
        Number.isInteger(mem) &&
          mem >= TENANT_BOX_LIMITS.sharedMemoryMbMin &&
          mem <= TENANT_BOX_LIMITS.sharedMemoryMbMax,
        400,
        `共享 Box 内存配额需为 ${TENANT_BOX_LIMITS.sharedMemoryMbMin}–${TENANT_BOX_LIMITS.sharedMemoryMbMax} MiB 的整数`,
      );
      shared.memoryMb = mem;
    }
    if (input.shared.idleStopMinutes !== undefined) {
      const mins = Number(input.shared.idleStopMinutes);
      check(
        Number.isInteger(mins) &&
          mins >= TENANT_BOX_LIMITS.idleStopMin &&
          mins <= TENANT_BOX_LIMITS.idleStopMax,
        400,
        `共享 Box 空闲自动停止时间需为 ${TENANT_BOX_LIMITS.idleStopMin}–${TENANT_BOX_LIMITS.idleStopMax} 分钟`,
      );
      shared.idleStopMinutes = mins;
    }
  }

  const perUser = { ...base.perUser };
  if (input.perUser !== undefined) {
    check(input.perUser && typeof input.perUser === "object" && !Array.isArray(input.perUser), 400, "perUser 配置格式无效");
    checkAllowedKeys(input.perUser, ["defaultPreset", "maxRunning"], "perUser");
    if (input.perUser.defaultPreset !== undefined) {
      check(
        typeof input.perUser.defaultPreset === "string" && Object.hasOwn(BOX_QUOTA_PRESETS, input.perUser.defaultPreset),
        400,
        "每用户默认 Box 规格仅支持 standard 或 high",
      );
      perUser.defaultPreset = input.perUser.defaultPreset;
    }
    if (input.perUser.maxRunning !== undefined) {
      const maxRun = Number(input.perUser.maxRunning);
      check(
        Number.isInteger(maxRun) &&
          maxRun >= TENANT_BOX_LIMITS.maxRunningMin &&
          maxRun <= TENANT_BOX_LIMITS.maxRunningMax,
        400,
        `每用户模式最大并发容器数需为 ${TENANT_BOX_LIMITS.maxRunningMin}–${TENANT_BOX_LIMITS.maxRunningMax} 的整数`,
      );
      perUser.maxRunning = maxRun;
    }
  }

  const advanced = {
    provider: base.advanced.provider,
    externalUrl: base.advanced.externalUrl,
    pool: { ...base.advanced.pool },
    perUserOverrides: structuredClone(base.advanced.perUserOverrides),
  };
  if (input.advanced !== undefined) {
    check(input.advanced && typeof input.advanced === "object" && !Array.isArray(input.advanced), 400, "advanced 配置格式无效");
    checkAllowedKeys(input.advanced, ["provider", "externalUrl", "pool", "perUserOverrides"], "advanced");
    if (input.advanced.provider !== undefined) {
      check(
        typeof input.advanced.provider === "string" &&
          TENANT_BOX_ADVANCED_PROVIDERS.includes(input.advanced.provider),
        400,
        "进阶模式 provider 仅支持 local-docker 或 external",
      );
      advanced.provider = input.advanced.provider;
    }
    if (input.advanced.externalUrl !== undefined) {
      advanced.externalUrl = sanitizeBoxServiceUrl(
        input.advanced.externalUrl,
        "进阶模式 externalUrl",
      );
    }
    if (input.advanced.pool !== undefined) {
      check(
        input.advanced.pool && typeof input.advanced.pool === "object" && !Array.isArray(input.advanced.pool),
        400,
        "advanced.pool 配置格式无效",
      );
      checkAllowedKeys(input.advanced.pool, ["maxContainers", "defaultPreset"], "advanced.pool");
      if (input.advanced.pool.maxContainers !== undefined) {
        const maxC = Number(input.advanced.pool.maxContainers);
        check(
          Number.isInteger(maxC) &&
            maxC >= TENANT_BOX_LIMITS.maxRunningMin &&
            maxC <= TENANT_BOX_LIMITS.maxRunningMax,
          400,
          `进阶模式容器池上限需为 ${TENANT_BOX_LIMITS.maxRunningMin}–${TENANT_BOX_LIMITS.maxRunningMax} 的整数`,
        );
        advanced.pool.maxContainers = maxC;
      }
      if (input.advanced.pool.defaultPreset !== undefined) {
        check(
          typeof input.advanced.pool.defaultPreset === "string" &&
            Object.hasOwn(BOX_QUOTA_PRESETS, input.advanced.pool.defaultPreset),
          400,
          "进阶模式默认 Box 规格仅支持 standard 或 high",
        );
        advanced.pool.defaultPreset = input.advanced.pool.defaultPreset;
      }
    }
    if (input.advanced.perUserOverrides !== undefined) {
      const overridesIn = input.advanced.perUserOverrides;
      check(
        overridesIn && typeof overridesIn === "object" && !Array.isArray(overridesIn),
        400,
        "perUserOverrides 必须是 userId 映射对象",
      );
      const entries = Object.entries(overridesIn);
      check(
        entries.length <= TENANT_BOX_LIMITS.maxOverrides,
        400,
        `perUserOverrides 最多支持 ${TENANT_BOX_LIMITS.maxOverrides} 条记录`,
      );
      const nextOverrides = {};
      for (const [uid, val] of entries) {
        validateUserId(uid);
        if (typeof val === "string") {
          check(
            Object.hasOwn(BOX_QUOTA_PRESETS, val),
            400,
            `用户 ${uid} 的覆盖规格无效，仅支持 standard 或 high`,
          );
          nextOverrides[uid] = val;
        } else {
          check(
            val && typeof val === "object" && !Array.isArray(val),
            400,
            `用户 ${uid} 的覆盖配置无效`,
          );
          const allowedKeys = new Set(["preset", "dedicatedHost"]);
          for (const key of Object.keys(val)) {
            check(allowedKeys.has(key), 400, `用户 ${uid} 的覆盖配置包含未知字段：${key}`);
          }
          const normalized = {};
          if (val.preset !== undefined && val.preset !== null) {
            check(
              typeof val.preset === "string" && Object.hasOwn(BOX_QUOTA_PRESETS, val.preset),
              400,
              `用户 ${uid} 的覆盖规格无效，仅支持 standard 或 high`,
            );
            normalized.preset = val.preset;
          }
          if (val.dedicatedHost !== undefined) {
            const hostUrl = sanitizeBoxServiceUrl(
              val.dedicatedHost,
              `用户 ${uid} 的独立主机地址`,
            );
            if (hostUrl) normalized.dedicatedHost = hostUrl;
          }
          check(
            Object.keys(normalized).length > 0,
            400,
            `用户 ${uid} 的覆盖配置至少需指定 preset 或 dedicatedHost`,
          );
          nextOverrides[uid] = normalized;
        }
      }
      advanced.perUserOverrides = nextOverrides;
    }
  }

  if (advanced.provider === "external") {
    const fallbackManagerUrl = resolveFallbackManagerUrl(envManagerUrl);
    check(
      Boolean(advanced.externalUrl || fallbackManagerUrl),
      400,
      "advanced.provider 为 external 时必须配置 externalUrl 或设置 ROKBOT_BOX_MANAGER_URL",
    );
  }

  return {
    mode,
    shared,
    perUser,
    advanced,
  };
}

const VALID_USER_POLICY_EFFORTS = new Set([
  "default",
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
const VALID_PROFILE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export const DEFAULT_USER_PERMISSIONS = Object.freeze({
  virtualComputer: true,
  createBots: true,
  maxBots: null, // null = unlimited, or integer 1..200
  automations: true,
  voice: true,
  sharing: true,
  allowModelSwitch: false,
});

export const DEFAULT_USER_MODEL_POLICY = Object.freeze({
  profileId: null, // null = follow Host default
  effort: "default", // "default" | "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"
  allowedProfileIds: null, // null = unrestricted, or non-empty string[] allowlist
});

const USER_PERMISSION_BOOLEANS = [
  "virtualComputer",
  "createBots",
  "automations",
  "voice",
  "sharing",
  "allowModelSwitch",
];

export function validateUserPermissions(input = {}, previous = null) {
  check(
    input && typeof input === "object" && !Array.isArray(input),
    400,
    "用户权限配置无效",
  );
  checkAllowedKeys(input, Object.keys(DEFAULT_USER_PERMISSIONS), "permissions");
  const prev = previous && typeof previous === "object" && !Array.isArray(previous) ? previous : {};
  const out = { ...DEFAULT_USER_PERMISSIONS };
  for (const key of USER_PERMISSION_BOOLEANS) {
    if (typeof prev[key] === "boolean") out[key] = prev[key];
  }
  if (Number.isInteger(prev.maxBots) && prev.maxBots >= 1 && prev.maxBots <= 200) {
    out.maxBots = prev.maxBots;
  }

  for (const key of USER_PERMISSION_BOOLEANS) {
    if (input[key] !== undefined) {
      check(typeof input[key] === "boolean", 400, `permissions.${key} 必须是布尔值`);
      out[key] = input[key];
    }
  }
  if (input.maxBots !== undefined) {
    if (input.maxBots === null || input.maxBots === "") {
      out.maxBots = null;
    } else {
      const parsed = Number(input.maxBots);
      check(
        typeof input.maxBots !== "boolean" &&
          Number.isInteger(parsed) &&
          parsed >= 1 &&
          parsed <= 200,
        400,
        "maxBots 必须为 null 或 1–200 的整数",
      );
      out.maxBots = parsed;
    }
  }
  return out;
}

export function validateUserModelPolicy(input = {}, previous = null) {
  check(
    input && typeof input === "object" && !Array.isArray(input),
    400,
    "用户模型策略无效",
  );
  checkAllowedKeys(input, Object.keys(DEFAULT_USER_MODEL_POLICY), "model");
  const prev = previous && typeof previous === "object" && !Array.isArray(previous) ? previous : {};
  const out = {
    profileId:
      typeof prev.profileId === "string" && VALID_PROFILE_ID_RE.test(prev.profileId)
        ? prev.profileId
        : DEFAULT_USER_MODEL_POLICY.profileId,
    effort:
      typeof prev.effort === "string" && VALID_USER_POLICY_EFFORTS.has(prev.effort)
        ? prev.effort
        : DEFAULT_USER_MODEL_POLICY.effort,
    allowedProfileIds: Array.isArray(prev.allowedProfileIds)
      ? (() => {
          const valid = [...new Set(prev.allowedProfileIds.filter((id) => typeof id === "string" && VALID_PROFILE_ID_RE.test(id)))];
          return valid.length > 0 ? valid : null;
        })()
      : null,
  };

  if (input.profileId !== undefined) {
    if (input.profileId === null || input.profileId === "") {
      out.profileId = null;
    } else {
      check(
        typeof input.profileId === "string" && VALID_PROFILE_ID_RE.test(input.profileId.trim()),
        400,
        "model.profileId 无效",
      );
      out.profileId = input.profileId.trim();
    }
  }

  if (input.effort !== undefined) {
    if (input.effort === null || input.effort === "") {
      out.effort = "default";
    } else {
      check(
        typeof input.effort === "string" && VALID_USER_POLICY_EFFORTS.has(input.effort),
        400,
        "model.effort 无效",
      );
      out.effort = input.effort;
    }
  }

  if (input.allowedProfileIds !== undefined) {
    if (input.allowedProfileIds === null) {
      out.allowedProfileIds = null;
    } else {
      check(
        Array.isArray(input.allowedProfileIds),
        400,
        "model.allowedProfileIds 必须是数组或 null",
      );
      const normalized = [];
      const seen = new Set();
      for (const item of input.allowedProfileIds) {
        check(
          typeof item === "string" && VALID_PROFILE_ID_RE.test(item.trim()),
          400,
          "model.allowedProfileIds 包含无效的模型配置 ID",
        );
        const trimmed = item.trim();
        if (!seen.has(trimmed)) {
          seen.add(trimmed);
          normalized.push(trimmed);
        }
      }
      out.allowedProfileIds = normalized.length > 0 ? normalized : null;
    }
  }
  return out;
}

export function validateUserPolicy(input = {}, previous = null) {
  check(
    input && typeof input === "object" && !Array.isArray(input),
    400,
    "用户策略配置无效",
  );
  checkAllowedKeys(input, ["permissions", "model", "updatedAt"], "policy");
  const prev = previous && typeof previous === "object" && !Array.isArray(previous) ? previous : {};
  return {
    permissions: input.permissions !== undefined
      ? validateUserPermissions(input.permissions, prev.permissions ?? null)
      : validateUserPermissions({}, prev.permissions ?? null),
    model: input.model !== undefined
      ? validateUserModelPolicy(input.model, prev.model ?? null)
      : validateUserModelPolicy({}, prev.model ?? null),
  };
}

const emptyTenants = () => ({
  version: 1,
  defaultTenantId: DEFAULT_TENANT_ID,
  primaryUserId: PRIMARY_USER_ID,
  botOwners: {},
  userBoxes: {},
  userSettings: {},
  userPolicies: {},
  tenantBox: null,
  migration: null,
});

export function validateUserId(value) {
  check(
    typeof value === "string" && VALID_USER_ID_RE.test(value),
    400,
    "用户 ID 无效",
  );
  return value;
}

export function validateTenantId(value) {
  check(
    typeof value === "string" && VALID_TENANT_ID_RE.test(value),
    400,
    "租户 ID 无效",
  );
  return value;
}

export function validateUsername(value) {
  check(typeof value === "string", 400, "用户名无效");
  const trimmed = value.trim();
  check(
    VALID_USERNAME_RE.test(trimmed),
    400,
    "用户名需为 2–32 位字母、数字、点、下划线或连字符",
  );
  return trimmed;
}

export function safeTenantSubpath(baseDir, userId, ...parts) {
  const safeId = validateUserId(userId);
  const root = resolve(baseDir, "tenants", safeId);
  const target = resolve(root, ...parts);
  const rel = relative(root, target);
  check(
    rel === "" || (!rel.startsWith("..") && !isAbsolute(rel)),
    403,
    "租户路径越界",
  );
  return target;
}

const TEMP_NAME_RE = /\.[a-f0-9]{16}\.tmp$/;
const COPIED_TIME_SLACK_MS = 1;

/**
 * Copies one file so that the destination either does not exist or is complete: a process killed
 * half-way leaves a temporary name the next run ignores, never a truncated file under the real
 * name that "copy if missing" would then keep. The modification time is carried over (to the
 * millisecond, which is what utimes can set): the library index recognises a file by its size and
 * time, and a rollback compares times to tell what changed after the migration.
 */
async function copyFilePreserving(src, dst, info) {
  const temporary = `${dst}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    await copyFile(src, temporary);
    await utimes(temporary, info.atime, info.mtime);
    await rename(temporary, dst);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

async function copyTreeIfMissing(srcDir, dstDir, copiedFiles = [], skippedLinks = []) {
  let entries;
  try {
    entries = await readdir(srcDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return copiedFiles;
    throw error;
  }
  await mkdir(dstDir, { recursive: true, mode: 0o700 });
  for (const entry of entries) {
    if (TEMP_NAME_RE.test(entry.name)) continue;
    const src = join(srcDir, entry.name);
    const dst = join(dstDir, entry.name);
    const info = await lstat(src);
    if (info.isSymbolicLink()) {
      // Not followed: the target may be outside the data directory. Reported, so it is not lost silently.
      skippedLinks.push(src);
      continue;
    }
    if (info.isDirectory()) {
      await copyTreeIfMissing(src, dst, copiedFiles, skippedLinks);
      continue;
    }
    if (!info.isFile()) continue;
    const exists = await stat(dst).then(() => true, () => false);
    if (!exists) {
      await mkdir(dirname(dst), { recursive: true, mode: 0o700 });
      await copyFilePreserving(src, dst, info);
      copiedFiles.push(src);
    }
  }
  return copiedFiles;
}

/**
 * The library index recognises a file by its size and modification time. A copy carries the time
 * only to the millisecond, so each entry that described the legacy file is pointed at the time
 * its copy really has; without this every migrated file loses its stored content type.
 */
async function libraryIndexForCopies(index, legacyLibraryDir, tenantLibraryDir) {
  if (!index || !Array.isArray(index.files)) return index;
  const files = [];
  for (const item of index.files) {
    let next = item;
    const named =
      item &&
      typeof item.agentId === "string" &&
      VALID_OWNER_AGENT_ID_RE.test(item.agentId) &&
      typeof item.name === "string" &&
      item.name !== "" &&
      item.name !== "." &&
      item.name !== ".." &&
      !/[\\/\0]/.test(item.name);
    if (named) {
      const [legacy, copy] = await Promise.all([
        stat(join(legacyLibraryDir, item.agentId, item.name)).catch(() => null),
        stat(join(tenantLibraryDir, item.agentId, item.name)).catch(() => null),
      ]);
      if (
        legacy?.isFile() &&
        copy?.isFile() &&
        item.sizeBytes === legacy.size &&
        item.updatedAtMs === legacy.mtimeMs &&
        copy.size === legacy.size
      ) {
        next = { ...item, updatedAtMs: copy.mtimeMs };
      }
    }
    files.push(next);
  }
  return { ...index, files };
}

async function mergeTreeInto(
  srcDir,
  dstDir,
  { conflictRoot = null, conflictStats = null, relPrefix = "", skippedLinks = null } = {},
) {
  let entries;
  try {
    entries = await readdir(srcDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return 0;
    throw error;
  }
  let merged = 0;
  for (const entry of entries) {
    if (TEMP_NAME_RE.test(entry.name)) continue;
    const src = join(srcDir, entry.name);
    const dst = join(dstDir, entry.name);
    const nextRel = relPrefix ? join(relPrefix, entry.name) : entry.name;
    const info = await lstat(src);
    if (info.isSymbolicLink()) {
      if (skippedLinks) skippedLinks.push(src);
      continue;
    }
    if (info.isDirectory()) {
      merged += await mergeTreeInto(src, dst, {
        conflictRoot,
        conflictStats,
        relPrefix: nextRel,
        skippedLinks,
      });
      continue;
    }
    if (!info.isFile()) continue;
    const dstInfo = await stat(dst).catch(() => null);
    if (conflictRoot && dstInfo) {
      if (dstInfo.isFile() && dstInfo.size === info.size) {
        const [srcBytes, dstBytes] = await Promise.all([readFile(src), readFile(dst)]);
        if (Buffer.compare(srcBytes, dstBytes) === 0) continue;
      }
      const conflictDst = join(conflictRoot, nextRel);
      const conflictInfo = await stat(conflictDst).catch(() => null);
      if (!conflictInfo || info.mtimeMs - conflictInfo.mtimeMs > COPIED_TIME_SLACK_MS) {
        await mkdir(dirname(conflictDst), { recursive: true, mode: 0o700 });
        await copyFilePreserving(src, conflictDst, info);
        merged++;
        if (conflictStats) conflictStats.count++;
      }
      continue;
    }
    // An untouched copy has its source's time rounded to the millisecond, so it can read as a
    // fraction of a millisecond newer. Only a file written after that counts as changed.
    if (!dstInfo || info.mtimeMs - dstInfo.mtimeMs > COPIED_TIME_SLACK_MS) {
      await mkdir(dirname(dst), { recursive: true, mode: 0o700 });
      await copyFilePreserving(src, dst, info);
      merged++;
    }
  }
  return merged;
}

/**
 * Manages per-user directory isolation, Bot ownership records, and reversible legacy migration.
 */
export class TenantStore {
  constructor(dataDir, { hostDataDir = join(dataDir, "host-data"), defaultBoxImage = null } = {}) {
    this.dataDir = resolve(dataDir);
    this.hostDataDir = resolve(hostDataDir);
    this.defaultBoxImage = defaultBoxImage;
    this.store = new JsonStore(join(this.dataDir, "tenants.json"), emptyTenants());
    this.migrationLogPath = join(this.dataDir, "tenants-migration.json");
    this.ownersMirrorPath = join(this.hostDataDir, "tenants", "bot-owners.json");
    this.ownersTail = Promise.resolve();
  }

  _defaultBoxImage() {
    return safeDefaultImage(
      this.defaultBoxImage ||
        process.env.ROKBOT_BOX_IMAGE ||
        process.env.GROKBOT_BOX_IMAGE ||
        DEFAULT_SHARED_BOX_IMAGE,
    );
  }

  /**
   * One ownership change at a time, and never a record the runtime's mirror does not have: the
   * gateway reads tenants.json, the runtime reads the mirror to pick the user memory a Bot uses.
   * If the mirror cannot be written the change is taken back, so the two never disagree about
   * whose Bot it is.
   */
  changeOwners(mutator) {
    const run = this.ownersTail.then(async () => {
      const before = structuredClone(this.store.value.botOwners ?? {});
      const result = await this.store.mutate(mutator);
      try {
        await this.syncOwnersMirror();
      } catch (error) {
        await this.store.mutate((state) => {
          state.botOwners = before;
        }).catch(() => {});
        throw error;
      }
      return result;
    });
    this.ownersTail = run.catch(() => {});
    return run;
  }

  get defaultTenantId() {
    return this.store.value.defaultTenantId || DEFAULT_TENANT_ID;
  }

  get primaryUserId() {
    return this.store.value.primaryUserId || PRIMARY_USER_ID;
  }

  userDataDir(userId) {
    return safeTenantSubpath(this.dataDir, userId);
  }

  userHostDir(userId) {
    return safeTenantSubpath(this.hostDataDir, userId);
  }

  userMemoryDir(userId) {
    return safeTenantSubpath(this.hostDataDir, userId, "user-memory");
  }

  userLibraryDir(userId) {
    return safeTenantSubpath(this.dataDir, userId, "library");
  }

  userProfileFile(userId) {
    return safeTenantSubpath(this.dataDir, userId, "profile.json");
  }

  userBoxWorkspaceDir(userId) {
    return safeTenantSubpath(this.hostDataDir, userId, "box-workspace");
  }

  tenantBoxSettings({ defaultImage = this._defaultBoxImage(), envManagerUrl = envBoxManagerUrl() } = {}) {
    return normalizeTenantBoxSettings(this.store.value.tenantBox, { defaultImage, envManagerUrl });
  }

  async setTenantBoxSettings(
    patch,
    { defaultImage = this._defaultBoxImage(), envManagerUrl = envBoxManagerUrl() } = {},
  ) {
    let saved;
    await this.store.mutate((state) => {
      const next = validateTenantBoxSettings(patch, state.tenantBox ?? null, {
        defaultImage,
        envManagerUrl,
      });
      state.tenantBox = next;
      saved = structuredClone(next);
    });
    return saved;
  }

  hasExplicitBoxConfig(userId) {
    const safeId = validateUserId(userId);
    return Boolean(this.store.value.userBoxes?.[safeId]);
  }

  boxConfigForUser(userId) {
    const safeId = validateUserId(userId);
    const saved = this.store.value.userBoxes?.[safeId] ?? null;
    if (!saved) {
      const settings = this.tenantBoxSettings();
      const defaultPreset =
        settings.mode === "advanced"
          ? settings.advanced.pool.defaultPreset
          : settings.perUser.defaultPreset;
      const preset = Object.hasOwn(BOX_QUOTA_PRESETS, defaultPreset)
        ? defaultPreset
        : DEFAULT_BOX_QUOTA.id;
      return {
        ...validateBoxConfig({ preset }, null),
        updatedAt: null,
      };
    }
    const normalized = validateBoxConfig({}, saved);
    return {
      ...normalized,
      updatedAt: saved?.updatedAt ?? null,
    };
  }

  async setBoxConfigForUser(userId, patch) {
    const safeId = validateUserId(userId);
    let saved;
    await this.store.mutate((state) => {
      state.userBoxes ??= {};
      const next = validateBoxConfig(patch, state.userBoxes[safeId] ?? null);
      saved = {
        ...next,
        updatedAt: new Date().toISOString(),
      };
      state.userBoxes[safeId] = saved;
    });
    return saved;
  }

  allBoxConfigs() {
    const out = {};
    for (const [uid, cfg] of Object.entries(this.store.value.userBoxes ?? {})) {
      if (VALID_USER_ID_RE.test(uid)) {
        out[uid] = { ...validateBoxConfig({}, cfg), updatedAt: cfg?.updatedAt ?? null };
      }
    }
    return out;
  }

  userHostSettings(userId) {
    const safeId = validateUserId(userId);
    const saved = this.store.value.userSettings?.[safeId];
    return saved && typeof saved === "object" && !Array.isArray(saved)
      ? structuredClone(saved)
      : {};
  }

  async saveUserHostSettings(userId, patch, allowedKeys) {
    const safeId = validateUserId(userId);
    check(patch && typeof patch === "object" && !Array.isArray(patch), 400, "配置格式无效");
    let merged;
    await this.store.mutate((state) => {
      state.userSettings ??= {};
      const current =
        state.userSettings[safeId] && typeof state.userSettings[safeId] === "object"
          ? { ...state.userSettings[safeId] }
          : {};
      for (const [key, value] of Object.entries(patch)) {
        if (allowedKeys && !allowedKeys.has(key)) continue;
        current[key] = structuredClone(value);
      }
      state.userSettings[safeId] = current;
      merged = structuredClone(current);
    });
    return merged;
  }

  policyForUser(userId) {
    const safeId = validateUserId(userId);
    const saved = this.store.value.userPolicies?.[safeId] ?? null;
    let normalized;
    try {
      normalized = validateUserPolicy({}, saved);
    } catch {
      normalized = {
        permissions: { ...DEFAULT_USER_PERMISSIONS },
        model: { ...DEFAULT_USER_MODEL_POLICY },
      };
    }
    return {
      ...normalized,
      updatedAt: saved?.updatedAt ?? null,
    };
  }

  async setPolicyForUser(userId, patch) {
    const safeId = validateUserId(userId);
    let saved;
    await this.store.mutate((state) => {
      state.userPolicies ??= {};
      const next = validateUserPolicy(patch, state.userPolicies[safeId] ?? null);
      saved = {
        ...next,
        updatedAt: new Date().toISOString(),
      };
      state.userPolicies[safeId] = saved;
    });
    await this.syncOwnersMirror();
    return structuredClone(saved);
  }

  async ensureUserWorkspace(userId, tenantId = DEFAULT_TENANT_ID) {
    const safeUserId = validateUserId(userId);
    const safeTenantId = validateTenantId(tenantId);
    const uDataDir = this.userDataDir(safeUserId);
    const uHostDir = this.userHostDir(safeUserId);
    const uMemDir = this.userMemoryDir(safeUserId);
    await mkdir(uDataDir, { recursive: true, mode: 0o700 });
    await mkdir(join(uMemDir, "log"), { recursive: true, mode: 0o700 });
    const metaPath = join(uHostDir, "meta.json");
    const existing = await readJson(metaPath, null);
    if (!existing) {
      await writePrivate(
        metaPath,
        `${JSON.stringify({ userId: safeUserId, tenantId: safeTenantId, createdAt: new Date().toISOString() }, null, 2)}\n`,
      );
    }
    return { userDataDir: uDataDir, userHostDir: uHostDir, userMemoryDir: uMemDir };
  }

  async syncOwnersMirror() {
    await mkdir(dirname(this.ownersMirrorPath), { recursive: true, mode: 0o700 });
    const payload = {
      version: 1,
      primaryUserId: this.primaryUserId,
      botOwners: this.store.value.botOwners ?? {},
      userPolicies: this.store.value.userPolicies ?? {},
      updatedAt: new Date().toISOString(),
    };
    await writePrivate(this.ownersMirrorPath, `${JSON.stringify(payload, null, 2)}\n`);
  }

  ownerOf(agentId) {
    if (typeof agentId !== "string" || !agentId) return null;
    return this.store.value.botOwners?.[agentId]?.ownerId ?? null;
  }

  canAccessAgent(userId, agentId) {
    if (typeof userId !== "string" || !VALID_USER_ID_RE.test(userId)) return false;
    if (typeof agentId !== "string" || !VALID_OWNER_AGENT_ID_RE.test(agentId)) return false;
    const owner = this.ownerOf(agentId);
    if (owner) return owner === userId;
    return userId === this.primaryUserId;
  }

  agentIdsForUser(userId) {
    const ids = new Set();
    if (typeof userId !== "string" || !VALID_USER_ID_RE.test(userId)) return ids;
    for (const [agentId, info] of Object.entries(this.store.value.botOwners ?? {})) {
      if (info?.ownerId === userId) ids.add(agentId);
    }
    return ids;
  }

  agentCountOwnedByOthers(userId) {
    let count = 0;
    for (const info of Object.values(this.store.value.botOwners ?? {})) {
      if (info?.ownerId && info.ownerId !== userId) count += 1;
    }
    return count;
  }

  async assignAgentOwner(agentId, ownerId, tenantId = DEFAULT_TENANT_ID, { migrated = false } = {}) {
    check(typeof agentId === "string" && VALID_OWNER_AGENT_ID_RE.test(agentId), 400, "Bot ID 无效");
    const safeOwnerId = validateUserId(ownerId);
    const safeTenantId = validateTenantId(tenantId);
    await this.ensureUserWorkspace(safeOwnerId, safeTenantId);
    await this.changeOwners((state) => {
      state.botOwners ??= {};
      state.botOwners[agentId] = {
        ownerId: safeOwnerId,
        tenantId: safeTenantId,
        createdAt: state.botOwners[agentId]?.createdAt ?? new Date().toISOString(),
        ...(migrated ? { migrated: true } : {}),
      };
    });
  }

  async ensureLegacyAgentOwners(agentIds) {
    if (!Array.isArray(agentIds) || agentIds.length === 0) return;
    await this.changeOwners((state) => {
      state.botOwners ??= {};
      const now = new Date().toISOString();
      for (const id of agentIds) {
        if (typeof id !== "string" || !VALID_OWNER_AGENT_ID_RE.test(id)) continue;
        if (!state.botOwners[id]) {
          state.botOwners[id] = {
            ownerId: state.primaryUserId || PRIMARY_USER_ID,
            tenantId: state.defaultTenantId || DEFAULT_TENANT_ID,
            createdAt: now,
            migrated: true,
          };
        }
      }
    });
  }

  async removeAgents(ids) {
    if (!Array.isArray(ids) || ids.length === 0) return;
    await this.changeOwners((state) => {
      state.botOwners ??= {};
      for (const id of ids) {
        if (Object.hasOwn(state.botOwners, id)) delete state.botOwners[id];
      }
    });
  }

  async removeUserWorkspace(userId) {
    if (userId === this.primaryUserId) return;
    const safeId = validateUserId(userId);
    await this.store.mutate((state) => {
      if (state.userBoxes && Object.hasOwn(state.userBoxes, safeId)) {
        delete state.userBoxes[safeId];
      }
      if (state.userSettings && Object.hasOwn(state.userSettings, safeId)) {
        delete state.userSettings[safeId];
      }
      if (state.userPolicies && Object.hasOwn(state.userPolicies, safeId)) {
        delete state.userPolicies[safeId];
      }
      if (
        state.tenantBox?.advanced?.perUserOverrides &&
        Object.hasOwn(state.tenantBox.advanced.perUserOverrides, safeId)
      ) {
        delete state.tenantBox.advanced.perUserOverrides[safeId];
      }
    });
    await this.syncOwnersMirror();
    await rm(this.userDataDir(safeId), { recursive: true, force: true });
    await rm(this.userHostDir(safeId), { recursive: true, force: true });
  }

  async discoverTenantUserIds() {
    const ids = new Set([this.primaryUserId]);
    for (const parent of [join(this.hostDataDir, "tenants"), join(this.dataDir, "tenants")]) {
      const entries = await readdir(parent, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (entry.isDirectory() && VALID_USER_ID_RE.test(entry.name)) {
          ids.add(entry.name);
        }
      }
    }
    for (const info of Object.values(this.store.value.botOwners ?? {})) {
      if (typeof info?.ownerId === "string" && VALID_USER_ID_RE.test(info.ownerId)) {
        ids.add(info.ownerId);
      }
    }
    const others = [...ids].filter((id) => id !== this.primaryUserId).sort();
    return [this.primaryUserId, ...others];
  }

  async load() {
    await this.store.load();
    await this.ensureUserWorkspace(this.primaryUserId, this.defaultTenantId);
    const status = this.store.value.migration?.status ?? null;
    if (status === "rolled_back") {
      // Respect an explicit rollback across restarts until the operator explicitly re-migrates.
      await this.syncOwnersMirror();
    } else if (status !== "completed") {
      await this.migrateLegacyData();
    } else {
      // Written on every start, not only when missing: a process that died between the record and
      // the mirror leaves the runtime resolving a Bot to the wrong user's memory until this runs.
      await this.syncOwnersMirror();
    }
    const currentBox = this.store.value.tenantBox;
    const hasSavedSharedImage =
      typeof currentBox?.shared?.image === "string" && currentBox.shared.image.trim().length > 0;
    if (!currentBox || typeof currentBox !== "object" || Array.isArray(currentBox) || !hasSavedSharedImage) {
      const defaultImage = this._defaultBoxImage();
      await this.store.mutate((state) => {
        state.tenantBox = normalizeTenantBoxSettings(state.tenantBox ?? null, { defaultImage });
      });
    }
    return this;
  }

  async migrateLegacyData({ mergeNewer = false } = {}) {
    const primaryUserId = this.primaryUserId;
    const defaultTenantId = this.defaultTenantId;
    await this.ensureUserWorkspace(primaryUserId, defaultTenantId);

    const legacyAgentsDir = join(this.hostDataDir, "agents");
    const discoveredAgents = [];
    const agentEntries = await readdir(legacyAgentsDir, { withFileTypes: true }).catch(() => []);
    for (const entry of agentEntries) {
      if (entry.isDirectory() && VALID_OWNER_AGENT_ID_RE.test(entry.name)) {
        discoveredAgents.push(entry.name);
      }
    }

    const skippedLinks = [];
    const legacyMemoryDir = join(this.hostDataDir, "user-memory");
    const copiedUserMemoryCount = mergeNewer
      ? await mergeTreeInto(legacyMemoryDir, this.userMemoryDir(primaryUserId), { skippedLinks })
      : (await copyTreeIfMissing(legacyMemoryDir, this.userMemoryDir(primaryUserId), [], skippedLinks)).length;

    const legacyLibraryDir = join(this.dataDir, "library");
    const copiedLibraryFilesCount = mergeNewer
      ? await mergeTreeInto(legacyLibraryDir, this.userLibraryDir(primaryUserId), { skippedLinks })
      : (await copyTreeIfMissing(legacyLibraryDir, this.userLibraryDir(primaryUserId), [], skippedLinks)).length;

    const legacyLibraryIndex = await readJson(join(this.dataDir, "library-index.json"), null);
    const tenantLibraryIndexPath = join(this.userDataDir(primaryUserId), "library-index.json");
    const tenantLibraryIndexExists = await stat(tenantLibraryIndexPath).then(() => true, () => false);
    if (legacyLibraryIndex && (!tenantLibraryIndexExists || mergeNewer)) {
      const index = await libraryIndexForCopies(
        legacyLibraryIndex,
        legacyLibraryDir,
        this.userLibraryDir(primaryUserId),
      );
      if (mergeNewer && tenantLibraryIndexExists) {
        const existingIndex = await readJson(tenantLibraryIndexPath, { version: 1, files: [] });
        const byKey = new Map();
        for (const item of existingIndex?.files ?? []) {
          if (item?.agentId && item?.name) byKey.set(`${item.agentId}\0${item.name}`, item);
        }
        for (const item of index?.files ?? []) {
          if (item?.agentId && item?.name) byKey.set(`${item.agentId}\0${item.name}`, item);
        }
        await writePrivate(tenantLibraryIndexPath, `${JSON.stringify({ version: 1, files: [...byKey.values()] })}\n`);
      } else {
        await writePrivate(tenantLibraryIndexPath, `${JSON.stringify(index)}\n`);
      }
    }
    if (skippedLinks.length > 0) {
      console.warn(
        `[tenants] migration left ${skippedLinks.length} symbolic link(s) in place; see tenants-migration.json`,
      );
    }

    // The primary user's profile is not copied: Profile keeps it in user-profile.json, where the
    // single-user version reads it too.

    const migratedAt = new Date().toISOString();
    const migratedAgentIds = [];
    await this.store.mutate((state) => {
      state.botOwners ??= {};
      for (const agentId of discoveredAgents) {
        if (!state.botOwners[agentId]) {
          state.botOwners[agentId] = {
            ownerId: primaryUserId,
            tenantId: defaultTenantId,
            createdAt: migratedAt,
            migrated: true,
          };
          migratedAgentIds.push(agentId);
        }
      }
      state.migration = {
        version: 1,
        status: "completed",
        migratedAt,
        rolledBackAt: null,
        primaryUserId,
        migratedAgentIds,
      };
    });

    await writePrivate(
      this.migrationLogPath,
      `${JSON.stringify({
        version: 1,
        status: "completed",
        migratedAt,
        primaryUserId,
        defaultTenantId,
        migratedAgentIds,
        copiedUserMemoryCount,
        copiedLibraryFilesCount,
        legacyPathsPreserved: true,
        // Symbolic links are not followed and stay where they were, at the legacy path.
        skippedSymbolicLinks: skippedLinks.slice(0, 200),
        skippedSymbolicLinkCount: skippedLinks.length,
      }, null, 2)}\n`,
    );
    await this.syncOwnersMirror();
    return this.store.value.migration;
  }

  async rollbackMigration() {
    const primaryUserId = this.primaryUserId;
    const userIds = await this.discoverTenantUserIds();
    const legacyMemoryDir = join(this.hostDataDir, "user-memory");
    const legacyLibraryDir = join(this.dataDir, "library");
    const legacyNotesDir = join(this.dataDir, "notes");
    const legacyIndexPath = join(this.dataDir, "library-index.json");

    let mergedMemoryTotal = 0;
    let mergedLibraryTotal = 0;
    let mergedNotesTotal = 0;
    const users = [];

    const legacyIndex = await readJson(legacyIndexPath, { version: 1, files: [] });
    const indexByKey = new Map();
    for (const item of legacyIndex.files ?? []) {
      if (item?.agentId && item?.name) indexByKey.set(`${item.agentId}\0${item.name}`, item);
    }
    let indexChanged = false;

    for (const uid of userIds) {
      const isPrimary = uid === primaryUserId;
      const conflictStats = { count: 0 };
      const mergedMemoryFiles = await mergeTreeInto(
        this.userMemoryDir(uid),
        legacyMemoryDir,
        isPrimary
          ? {}
          : { conflictRoot: join(legacyMemoryDir, `merged-from-${uid}`), conflictStats },
      );
      const mergedLibraryFiles = await mergeTreeInto(
        this.userLibraryDir(uid),
        legacyLibraryDir,
      );
      const mergedNotesFiles = await mergeTreeInto(
        join(this.userDataDir(uid), "notes"),
        legacyNotesDir,
        isPrimary
          ? {}
          : { conflictRoot: join(legacyNotesDir, `merged-from-${uid}`), conflictStats },
      );

      const tenantLibraryIndex = await readJson(join(this.userDataDir(uid), "library-index.json"), null);
      if (tenantLibraryIndex) {
        for (const item of tenantLibraryIndex.files ?? []) {
          if (item?.agentId && item?.name) {
            indexByKey.set(`${item.agentId}\0${item.name}`, item);
            indexChanged = true;
          }
        }
      }

      mergedMemoryTotal += mergedMemoryFiles;
      mergedLibraryTotal += mergedLibraryFiles;
      mergedNotesTotal += mergedNotesFiles;
      users.push({
        userId: uid,
        isPrimary,
        mergedMemoryFiles,
        mergedLibraryFiles,
        mergedNotesFiles,
        conflictFiles: conflictStats.count,
      });
    }

    if (indexChanged) {
      await writePrivate(legacyIndexPath, `${JSON.stringify({ version: 1, files: [...indexByKey.values()] })}\n`);
    }

    // user-profile.json is left alone: it is the primary user's live profile on both versions, and
    // an earlier build's snapshot of it under tenants/ is older than what the user has saved since.

    const rolledBackAt = new Date().toISOString();
    await this.store.mutate((state) => {
      for (const [agentId, info] of Object.entries(state.botOwners ?? {})) {
        if (info?.migrated) delete state.botOwners[agentId];
      }
      state.migration = {
        ...(state.migration ?? { version: 1 }),
        status: "rolled_back",
        rolledBackAt,
      };
    });
    await writePrivate(
      this.migrationLogPath,
      `${JSON.stringify({
        version: 1,
        status: "rolled_back",
        rolledBackAt,
        mergedMemoryFiles: mergedMemoryTotal,
        mergedLibraryFiles: mergedLibraryTotal,
        mergedNotesFiles: mergedNotesTotal,
        users,
      }, null, 2)}\n`,
    );
    await this.syncOwnersMirror();
    return {
      status: "rolled_back",
      rolledBackAt,
      mergedMemoryFiles: mergedMemoryTotal,
      mergedLibraryFiles: mergedLibraryTotal,
      mergedNotesFiles: mergedNotesTotal,
      users,
    };
  }
}

const ownerMirrorCache = new Map();

function readOwnersMirrorSync(hostDataDir) {
  if (!hostDataDir) return null;
  const mirrorPath = join(resolve(hostDataDir), "tenants", "bot-owners.json");
  let info;
  try {
    info = statSync(mirrorPath);
  } catch {
    ownerMirrorCache.delete(mirrorPath);
    return null;
  }
  let cached = ownerMirrorCache.get(mirrorPath);
  if (!cached || cached.mtimeMs !== info.mtimeMs || cached.size !== info.size) {
    try {
      const parsed = JSON.parse(readFileSync(mirrorPath, "utf8"));
      cached = {
        mtimeMs: info.mtimeMs,
        size: info.size,
        primaryUserId: parsed?.primaryUserId || PRIMARY_USER_ID,
        botOwners: parsed?.botOwners && typeof parsed.botOwners === "object" ? parsed.botOwners : {},
        userPolicies: parsed?.userPolicies && typeof parsed.userPolicies === "object" ? parsed.userPolicies : {},
      };
      ownerMirrorCache.set(mirrorPath, cached);
    } catch {
      return null;
    }
  }
  return cached;
}

/**
 * Synchronous helper for host/runtime to resolve an agent's ownerId from bot-owners.json.
 * Returns null if multi-tenant mirror has not been initialized.
 */
export function readAgentOwnerSync(hostDataDir, agentId) {
  if (!hostDataDir || typeof agentId !== "string" || !agentId) return null;
  const cached = readOwnersMirrorSync(hostDataDir);
  if (!cached) return null;
  const owner = cached.botOwners[agentId]?.ownerId;
  if (typeof owner === "string" && VALID_USER_ID_RE.test(owner)) return owner;
  return cached.primaryUserId;
}

/**
 * Synchronous helper for host/runtime to resolve an agent's owner policy (permissions + model)
 * from bot-owners.json. Returns null if multi-tenant mirror has not been initialized.
 */
export function readAgentUserPolicySync(hostDataDir, agentId) {
  if (!hostDataDir || typeof agentId !== "string" || !agentId) return null;
  const cached = readOwnersMirrorSync(hostDataDir);
  if (!cached) return null;
  const rawOwner = cached.botOwners[agentId]?.ownerId;
  const ownerId =
    typeof rawOwner === "string" && VALID_USER_ID_RE.test(rawOwner)
      ? rawOwner
      : cached.primaryUserId;
  const isPrimary = ownerId === cached.primaryUserId;
  let policy;
  try {
    policy = validateUserPolicy({}, cached.userPolicies?.[ownerId] ?? null);
  } catch {
    policy = {
      permissions: { ...DEFAULT_USER_PERMISSIONS },
      model: { ...DEFAULT_USER_MODEL_POLICY },
    };
  }
  return {
    ownerId,
    isPrimary,
    permissions: policy.permissions,
    model: policy.model,
  };
}

/**
 * Resolves the user-memory directory for a given agent, isolating per ownerId when enabled.
 */
export function resolveUserMemoryDirSync(hostDataDir, agentId, { userId } = {}) {
  const root = resolve(hostDataDir);
  if (typeof userId === "string" && VALID_USER_ID_RE.test(userId)) {
    return join(root, "tenants", userId, "user-memory");
  }
  const ownerId = readAgentOwnerSync(root, agentId);
  if (ownerId) {
    return join(root, "tenants", ownerId, "user-memory");
  }
  const defaultTenantDir = join(root, "tenants", PRIMARY_USER_ID, "user-memory");
  if (existsSync(defaultTenantDir)) {
    return defaultTenantDir;
  }
  return join(root, "user-memory");
}
