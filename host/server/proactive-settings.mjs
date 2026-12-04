import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PROACTIVE_STYLES } from '../runtime/proactive-persona.mjs';
import { check } from './security.mjs';
import { readJson, writePrivate } from './storage.mjs';
import { PRIMARY_USER_ID, VALID_USER_ID_RE } from './tenants.mjs';

export const PROACTIVE_MODES = Object.freeze(['off', 'task_only', 'full']);
export const BOT_PROACTIVE_MODES = Object.freeze(['inherit', ...PROACTIVE_MODES]);

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const AGENT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export function defaultProactiveSettings() {
  return {
    version: 1,
    defaults: {
      enabled: true,
      mode: 'full',
      personaAdapt: true,
      quietHours: {
        enabled: true,
        start: '22:30',
        end: '08:00',
        timeZone: '',
      },
      maxDailyPerBot: 3,
      minIntervalMinutes: 60,
      checkInIntervalMinutes: 120,
      milestoneReportMinutes: 5,
      backoffAfterUnanswered: 2,
    },
    bots: {},
    updatedAt: null,
  };
}

function clampInt(value, fallback, { min, max }) {
  if (value === undefined || value === null || value === '') return fallback;
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function normalizeQuietHours(raw, fallback = defaultProactiveSettings().defaults.quietHours) {
  if (raw == null || typeof raw !== 'object') return { ...fallback };
  const start = typeof raw.start === 'string' && TIME_RE.test(raw.start.trim()) ? raw.start.trim() : fallback.start;
  const end = typeof raw.end === 'string' && TIME_RE.test(raw.end.trim()) ? raw.end.trim() : fallback.end;
  let timeZone = typeof raw.timeZone === 'string' ? raw.timeZone.trim().slice(0, 80) : (fallback.timeZone ?? '');
  if (timeZone) {
    try { Intl.DateTimeFormat('en-US', { timeZone }).format(0); } catch { timeZone = ''; }
  }
  return {
    enabled: raw.enabled === undefined ? Boolean(fallback.enabled) : Boolean(raw.enabled),
    start,
    end,
    timeZone,
  };
}

export function validateProactiveSettings(raw = {}) {
  check(raw != null && typeof raw === 'object' && !Array.isArray(raw), 400, '主动互动配置格式无效');
  const base = defaultProactiveSettings();
  const d = raw.defaults && typeof raw.defaults === 'object' ? raw.defaults : {};
  const defaults = {
    enabled: d.enabled === undefined ? base.defaults.enabled : Boolean(d.enabled),
    mode: PROACTIVE_MODES.includes(d.mode) ? d.mode : base.defaults.mode,
    personaAdapt: d.personaAdapt === undefined ? base.defaults.personaAdapt : Boolean(d.personaAdapt),
    quietHours: normalizeQuietHours(d.quietHours, base.defaults.quietHours),
    maxDailyPerBot: clampInt(d.maxDailyPerBot, base.defaults.maxDailyPerBot, { min: 1, max: 50 }),
    minIntervalMinutes: clampInt(d.minIntervalMinutes, base.defaults.minIntervalMinutes, { min: 5, max: 1440 }),
    checkInIntervalMinutes: clampInt(d.checkInIntervalMinutes, base.defaults.checkInIntervalMinutes, { min: 10, max: 2880 }),
    milestoneReportMinutes: clampInt(d.milestoneReportMinutes, base.defaults.milestoneReportMinutes, { min: 1, max: 120 }),
    backoffAfterUnanswered: clampInt(d.backoffAfterUnanswered, base.defaults.backoffAfterUnanswered, { min: 1, max: 20 }),
  };

  const bots = {};
  const rawBots = raw.bots && typeof raw.bots === 'object' && !Array.isArray(raw.bots) ? raw.bots : {};
  for (const [agentId, entry] of Object.entries(rawBots)) {
    check(AGENT_ID_RE.test(agentId), 400, `Bot ID 无效: ${agentId}`);
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const mode = BOT_PROACTIVE_MODES.includes(entry.mode) ? entry.mode : 'inherit';
    const styleOverride = PROACTIVE_STYLES.includes(entry.styleOverride) ? entry.styleOverride : 'auto';
    const customHint = typeof entry.customHint === 'string' ? entry.customHint.trim().slice(0, 500) : '';
    const botCfg = {
      ...(typeof entry.enabled === 'boolean' ? { enabled: entry.enabled } : {}),
      mode,
      ...(typeof entry.personaAdapt === 'boolean' ? { personaAdapt: entry.personaAdapt } : {}),
      styleOverride,
      ...(entry.quietHours && typeof entry.quietHours === 'object'
        ? { quietHours: normalizeQuietHours(entry.quietHours, defaults.quietHours) }
        : {}),
      ...(entry.maxDaily != null && entry.maxDaily !== ''
        ? { maxDaily: clampInt(entry.maxDaily, defaults.maxDailyPerBot, { min: 1, max: 50 }) }
        : {}),
      ...(entry.checkInIntervalMinutes != null && entry.checkInIntervalMinutes !== ''
        ? { checkInIntervalMinutes: clampInt(entry.checkInIntervalMinutes, defaults.checkInIntervalMinutes, { min: 10, max: 2880 }) }
        : {}),
      ...(customHint ? { customHint } : {}),
    };
    bots[agentId] = botCfg;
  }

  return {
    version: 1,
    defaults,
    bots,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
  };
}

export function resolveEffectiveBotProactiveConfig(settings, agentId) {
  const normalized = settings?.defaults ? settings : defaultProactiveSettings();
  const d = normalized.defaults;
  const b = (agentId && normalized.bots?.[agentId]) ? normalized.bots[agentId] : {};
  const mode = !d.enabled && b.enabled !== true
    ? 'off'
    : (b.enabled === false
        ? 'off'
        : (b.mode && b.mode !== 'inherit' ? b.mode : d.mode));
  return {
    enabled: mode !== 'off',
    mode,
    personaAdapt: typeof b.personaAdapt === 'boolean' ? b.personaAdapt : d.personaAdapt,
    styleOverride: PROACTIVE_STYLES.includes(b.styleOverride) ? b.styleOverride : 'auto',
    quietHours: b.quietHours ?? d.quietHours,
    maxDaily: b.maxDaily ?? d.maxDailyPerBot,
    minIntervalMinutes: d.minIntervalMinutes,
    checkInIntervalMinutes: b.checkInIntervalMinutes ?? d.checkInIntervalMinutes,
    milestoneReportMinutes: d.milestoneReportMinutes,
    backoffAfterUnanswered: d.backoffAfterUnanswered,
    customHint: b.customHint ?? '',
  };
}

function parseMinutesOfDay(hhmm) {
  const m = TIME_RE.exec(String(hhmm ?? '').trim());
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

function minutesOfDayAt(nowMs, timeZone) {
  const date = new Date(nowMs);
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone,
        hour12: false,
        hour: '2-digit',
        minute: '2-digit',
      }).formatToParts(date);
      const h = Number(parts.find((p) => p.type === 'hour')?.value ?? '0') % 24;
      const min = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
      if (Number.isFinite(h) && Number.isFinite(min)) return h * 60 + min;
    } catch {}
  }
  return date.getHours() * 60 + date.getMinutes();
}

export function isInsideQuietHours(quietHours, nowMs = Date.now(), fallbackTimeZone = '') {
  if (!quietHours?.enabled) return false;
  const startMin = parseMinutesOfDay(quietHours.start);
  const endMin = parseMinutesOfDay(quietHours.end);
  if (startMin === null || endMin === null || startMin === endMin) return false;
  const tz = quietHours.timeZone || fallbackTimeZone || '';
  const current = minutesOfDayAt(nowMs, tz);
  if (startMin < endMin) {
    return current >= startMin && current < endMin;
  }
  return current >= startMin || current < endMin;
}

export function proactiveSettingsPath(dataDir, userId = PRIMARY_USER_ID) {
  if (!userId || userId === PRIMARY_USER_ID || !VALID_USER_ID_RE.test(userId)) {
    return join(dataDir, 'proactive-settings.json');
  }
  return join(dataDir, 'tenants', userId, 'proactive-settings.json');
}

export async function readProactiveSettings(dataDir, userId = PRIMARY_USER_ID) {
  const path = proactiveSettingsPath(dataDir, userId);
  const stored = await readJson(path, null);
  if (!stored) return defaultProactiveSettings();
  try {
    return validateProactiveSettings(stored);
  } catch {
    return defaultProactiveSettings();
  }
}

export async function writeProactiveSettings(dataDir, nextSettings, userId = PRIMARY_USER_ID) {
  const validated = validateProactiveSettings({ ...nextSettings, updatedAt: new Date().toISOString() });
  const path = proactiveSettingsPath(dataDir, userId);
  await writePrivate(path, `${JSON.stringify(validated, null, 2)}\n`);
  return validated;
}

/**
 * Synchronous reader used by the Host runtime scheduler across primary + tenant users.
 */
export function readAllProactiveSettingsSync(dataDir) {
  const byUser = new Map();
  const readOne = (userId) => {
    const file = proactiveSettingsPath(dataDir, userId);
    try {
      if (!existsSync(file)) return defaultProactiveSettings();
      return validateProactiveSettings(JSON.parse(readFileSync(file, 'utf8')));
    } catch {
      return defaultProactiveSettings();
    }
  };
  byUser.set(PRIMARY_USER_ID, readOne(PRIMARY_USER_ID));
  const tenantsRoot = join(dataDir, 'tenants');
  try {
    if (existsSync(tenantsRoot)) {
      for (const entry of readdirSync(tenantsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || !VALID_USER_ID_RE.test(entry.name)) continue;
        const tenantFile = proactiveSettingsPath(dataDir, entry.name);
        if (existsSync(tenantFile)) byUser.set(entry.name, readOne(entry.name));
      }
    }
  } catch {}
  return byUser;
}
