import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { HttpError } from '../../util/http.js';
import { estimateTextTokens } from '../engine/context-cache-tracker.js';
import { ROKBOT_APP_UI_SKILL_ID } from './app-ui.js';
import { buildBasePromptForRole } from './role-templates.js';
import { normalizePromptLocale, PROMPT_ROLES, type PromptLocale, type PromptRole } from './types.js';

export function promptDigest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function promptId(role: PromptRole, original: string): string {
  return `${role}-${promptDigest(original).slice(0, 24)}`;
}

export function validatePromptContent(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.trim().length === 0 ||
    Buffer.byteLength(value, 'utf8') > 200_000 ||
    value.includes('\0')
  ) {
    throw new HttpError(400, 'Invalid prompt content');
  }
  return value;
}

export interface PromptCatalogEntry {
  id: string;
  role: PromptRole;
  original: string;
  digest: string;
  observedAt: number;
  observed: boolean;
  source: string;
}

interface PromptRevision {
  number: number;
  at: number;
  digest: string;
  action: 'edit' | 'restore-original' | 'restore-previous';
  content: string;
}

interface RoleOverrideEntry {
  revisions: PromptRevision[];
  basedOnDigest?: string;
}

interface PromptSettingsFile {
  version: 1;
  locale?: PromptLocale;
  entries: Record<string, { revisions: PromptRevision[] }>;
  roleOverrides?: Partial<Record<PromptRole, RoleOverrideEntry>>;
}

function clonePromptSettings(settings: PromptSettingsFile): PromptSettingsFile {
  const entries: PromptSettingsFile['entries'] = {};
  for (const [k, v] of Object.entries(settings.entries)) {
    if (v && Array.isArray(v.revisions)) {
      entries[k] = { revisions: v.revisions.map((r) => ({ ...r })) };
    }
  }
  let roleOverrides: PromptSettingsFile['roleOverrides'];
  if (settings.roleOverrides) {
    roleOverrides = {};
    for (const [role, entry] of Object.entries(settings.roleOverrides) as Array<[PromptRole, RoleOverrideEntry | undefined]>) {
      if (entry && Array.isArray(entry.revisions)) {
        roleOverrides[role] = {
          revisions: entry.revisions.map((r) => ({ ...r })),
          ...(entry.basedOnDigest !== undefined ? { basedOnDigest: entry.basedOnDigest } : {}),
        };
      }
    }
  }
  return {
    version: settings.version,
    ...(settings.locale !== undefined ? { locale: settings.locale } : {}),
    entries,
    ...(roleOverrides ? { roleOverrides } : {}),
  };
}

export function inspectPromptGuardrailWarnings(role: PromptRole, content: string): string[] {
  if (role !== 'parent') return [];
  const warnings: string[] = [];
  if (!content.includes(ROKBOT_APP_UI_SKILL_ID) && !content.includes('rokbot://app/v1/settings/')) {
    warnings.push('Missing app UI/settings link guidance (rokbot-app-ui or rokbot://app/v1/settings/).');
  }
  if (!/(?:approval|审批)/i.test(content)) {
    warnings.push('Missing approval/auto-review safety guidance (approval / 审批).');
  }
  if (!/(?:api key|password|token|密钥|密码)/i.test(content)) {
    warnings.push('Missing credential protection rule (API key / password / token / 密钥).');
  }
  return warnings;
}

// Only the bundled, unadapted text is invariant across deployments. Read
// overrides and apply live capabilities on every assembly, even on cache hits.
const bundledPrompts = new Map<string, { original: string; originalDigest: string; id: string }>();

export function bundledPrompt(role: PromptRole, locale: PromptLocale) {
  const key = `${locale}:${role}`;
  let entry = bundledPrompts.get(key);
  if (!entry) {
    const original = buildBasePromptForRole(role, undefined, { locale });
    entry = { original, originalDigest: promptDigest(original), id: promptId(role, original) };
    bundledPrompts.set(key, entry);
  }
  return entry;
}

export class PromptSettingsStore {
  readonly catalogPath: string;
  readonly settingsPath: string;

  private settingsCache: { key: string; settings: PromptSettingsFile } | null = null;

  constructor(private readonly dataDir: string) {
    this.catalogPath = path.join(this.dataDir, 'prompt-catalog.json');
    this.settingsPath = path.join(this.dataDir, 'prompt-settings.json');
    this.ensureCatalog();
  }

  getLocale(): PromptLocale {
    return this.resolveLocale(this.readSettings());
  }

  private resolveLocale(settings: PromptSettingsFile): PromptLocale {
    return normalizePromptLocale(settings.locale) ?? normalizePromptLocale(process.env.ROKBOT_PROMPT_LOCALE) ?? 'en';
  }

  setLocale(locale: PromptLocale): { locale: PromptLocale } {
    const normalized = normalizePromptLocale(locale);
    if (!normalized) {
      throw new HttpError(400, 'locale must be en or zh');
    }
    const settings = this.readSettings();
    settings.locale = normalized;
    this.writeSettings(settings);
    this.ensureCatalog();
    return { locale: normalized };
  }

  ensureCatalog(): PromptCatalogEntry[] {
    let catalog: { version: number; entries: PromptCatalogEntry[] } = { version: 1, entries: [] };
    try {
      if (fs.existsSync(this.catalogPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.catalogPath, 'utf8')) as {
          version?: number;
          entries?: PromptCatalogEntry[];
        };
        if (parsed.version === 1 && Array.isArray(parsed.entries)) {
          catalog = { version: 1, entries: parsed.entries };
        }
      }
    } catch {
      catalog = { version: 1, entries: [] };
    }

    let dirty = !fs.existsSync(this.catalogPath);
    const now = Date.now();
    const activeLocale = this.getLocale();
    for (const locale of activeLocale === 'en' ? (['en'] as const) : (['en', activeLocale] as const)) {
      for (const role of PROMPT_ROLES) {
        const { original, originalDigest, id } = bundledPrompt(role, locale);
        const existing = catalog.entries.find((e) => e.id === id);
        if (!existing) {
          catalog.entries.push({
            id,
            role,
            original,
            digest: originalDigest,
            observedAt: now,
            observed: true,
            source: locale === 'zh' ? 'host-native · system-prompt-assembly (zh)' : 'host-native · system-prompt-assembly',
          });
          dirty = true;
        }
      }
    }

    if (dirty) {
      catalog.entries = catalog.entries.slice(-100);
      fs.mkdirSync(this.dataDir, { recursive: true });
      fs.writeFileSync(this.catalogPath, JSON.stringify(catalog, null, 2), 'utf8');
    }
    return catalog.entries;
  }

  private readSettings(): PromptSettingsFile {
    let cacheKey = 'missing';
    try {
      const st = fs.statSync(this.settingsPath);
      cacheKey = `${st.mtimeMs}:${st.size}:${st.ctimeMs}:${st.ino}`;
    } catch {
      this.settingsCache = { key: 'missing', settings: { version: 1, entries: {} } };
      return { version: 1, entries: {} };
    }
    if (this.settingsCache && this.settingsCache.key === cacheKey) {
      return clonePromptSettings(this.settingsCache.settings);
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.settingsPath, 'utf8')) as PromptSettingsFile;
      if (parsed && parsed.version === 1 && parsed.entries && typeof parsed.entries === 'object') {
        this.settingsCache = { key: cacheKey, settings: clonePromptSettings(parsed) };
        return clonePromptSettings(parsed);
      }
    } catch {
      // fall back to empty settings
    }
    return { version: 1, entries: {} };
  }

  private writeSettings(settings: PromptSettingsFile): void {
    this.settingsCache = null;
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.writeFileSync(this.settingsPath, JSON.stringify(settings, null, 2), 'utf8');
  }

  private resolveRoleOverride(
    settings: PromptSettingsFile,
    role: PromptRole,
    currentOriginalId: string,
  ): { revisions: PromptRevision[]; basedOnDigest?: string } | null {
    const byRole = settings.roleOverrides?.[role];
    if (byRole && Array.isArray(byRole.revisions) && byRole.revisions.length > 0) {
      return byRole;
    }
    const byLegacyId = settings.entries[currentOriginalId];
    if (byLegacyId && Array.isArray(byLegacyId.revisions) && byLegacyId.revisions.length > 0) {
      return { revisions: byLegacyId.revisions };
    }
    const prefix = `${role}-`;
    let bestKey: string | null = null;
    let bestRevisions: PromptRevision[] | null = null;
    let bestAt = -1;
    let bestRev = -1;
    for (const [key, entry] of Object.entries(settings.entries)) {
      if (!key.startsWith(prefix) || !entry || !Array.isArray(entry.revisions) || entry.revisions.length === 0) {
        continue;
      }
      const tail = entry.revisions.at(-1)!;
      const tailAt = typeof tail.at === 'number' ? tail.at : 0;
      const tailNum = typeof tail.number === 'number' ? tail.number : 0;
      if (!bestRevisions || tailAt > bestAt || (tailAt === bestAt && tailNum > bestRev)) {
        bestKey = key;
        bestRevisions = entry.revisions;
        bestAt = tailAt;
        bestRev = tailNum;
      }
    }
    if (bestKey && bestRevisions) {
      return {
        revisions: bestRevisions,
        basedOnDigest: bestKey.slice(prefix.length),
      };
    }
    return null;
  }

  private resolveRoleAndOriginal(idOrRole: string): PromptCatalogEntry {
    const locale = this.getLocale();
    if (PROMPT_ROLES.includes(idOrRole as PromptRole)) {
      const role = idOrRole as PromptRole;
      const original = buildBasePromptForRole(role, undefined, { locale });
      const id = promptId(role, original);
      const found = this.ensureCatalog().find((item) => item.id === id);
      if (found) return found;
      return {
        id,
        role,
        original,
        digest: promptDigest(original),
        observedAt: Date.now(),
        observed: true,
        source: locale === 'zh' ? 'host-native · system-prompt-assembly (zh)' : 'host-native · system-prompt-assembly',
      };
    }
    const match = this.ensureCatalog().find((item) => item.id === idOrRole);
    if (match) return match;
    const legacyRole = PROMPT_ROLES.find((role) => idOrRole.startsWith(`${role}-`));
    if (legacyRole) {
      const settings = this.readSettings();
      const hasLegacyOverride =
        Boolean(settings.entries[idOrRole]?.revisions?.length) ||
        Boolean(settings.roleOverrides?.[legacyRole]?.revisions?.length);
      if (hasLegacyOverride) {
        return this.resolveRoleAndOriginal(legacyRole);
      }
    }
    throw new HttpError(404, 'Prompt not found');
  }

  getActiveBasePrompt(role: PromptRole): {
    id: string;
    role: PromptRole;
    locale: PromptLocale;
    content: string;
    revision: number;
    modified: boolean;
    basedOnDigest: string;
    upstreamUpdated: boolean;
  } {
    const settings = this.readSettings();
    const locale = this.resolveLocale(settings);
    const { original, originalDigest, id } = bundledPrompt(role, locale);
    const override = this.resolveRoleOverride(settings, role, id);
    const current = override?.revisions.at(-1);
    if (current && current.action !== 'restore-original' && typeof current.content === 'string') {
      try {
        validatePromptContent(current.content);
        const modified = current.content !== original;
        const basedOnDigest = override?.basedOnDigest ?? originalDigest;
        return {
          id,
          role,
          locale,
          content: current.content,
          revision: current.number,
          modified,
          basedOnDigest,
          upstreamUpdated: Boolean(modified && override?.basedOnDigest && override.basedOnDigest !== originalDigest),
        };
      } catch {
        // ignore corrupted revision
      }
    }
    return {
      id,
      role,
      locale,
      content: original,
      revision: current?.number ?? 0,
      modified: false,
      basedOnDigest: originalDigest,
      upstreamUpdated: false,
    };
  }

  list() {
    const locale = this.getLocale();
    const catalog = this.ensureCatalog();
    const settings = this.readSettings();
    return PROMPT_ROLES.map((role) => {
      const original = buildBasePromptForRole(role, undefined, { locale });
      const id = promptId(role, original);
      const originalDigest = promptDigest(original);
      const item = catalog.find((e) => e.id === id) ?? {
        id,
        role,
        original,
        digest: originalDigest,
        observedAt: Date.now(),
        observed: true,
        source: locale === 'zh' ? 'host-native · system-prompt-assembly (zh)' : 'host-native · system-prompt-assembly',
      };
      const override = this.resolveRoleOverride(settings, role, id);
      const current = override?.revisions.at(-1);
      const isRestored = current?.action === 'restore-original';
      const content = !isRestored && current ? current.content : original;
      const modified = Boolean(!isRestored && current && current.content !== original);
      const upstreamUpdated = Boolean(modified && override?.basedOnDigest && override.basedOnDigest !== originalDigest);
      return {
        id: item.id,
        role: item.role,
        locale,
        digest: item.digest,
        observedAt: item.observedAt,
        observed: item.observed,
        source: item.source,
        revision: current?.number ?? 0,
        modified,
        upstreamUpdated,
        charCount: content.length,
        estimatedTokens: estimateTextTokens(content),
        warnings: inspectPromptGuardrailWarnings(role, content),
      };
    });
  }

  get(idOrRole: string, opts?: { includePresets?: boolean }) {
    const original = this.resolveRoleAndOriginal(idOrRole);
    const locale = this.getLocale();
    const settings = this.readSettings();
    const override = this.resolveRoleOverride(settings, original.role, original.id);
    const revisions = override?.revisions ?? [];
    const current = revisions.at(-1);
    const isRestored = current?.action === 'restore-original';
    const content = !isRestored && current ? current.content : original.original;
    const modified = Boolean(!isRestored && current && current.content !== original.original);
    const upstreamUpdated = Boolean(modified && override?.basedOnDigest && override.basedOnDigest !== original.digest);
    return {
      ...original,
      locale,
      revision: current?.number ?? 0,
      modified,
      upstreamUpdated,
      charCount: content.length,
      estimatedTokens: estimateTextTokens(content),
      warnings: inspectPromptGuardrailWarnings(original.role, content),
      content,
      previous:
        revisions.length > 1
          ? { ...revisions.at(-2)! }
          : current
            ? { number: 0, content: original.original, action: 'original' as const }
            : null,
      revisions: revisions.map(({ content: _content, ...meta }) => meta),
      ...(opts?.includePresets
        ? {
            presets: {
              en: buildBasePromptForRole(original.role, undefined, { locale: 'en' }),
              zh: buildBasePromptForRole(original.role, undefined, { locale: 'zh' }),
            },
          }
        : {}),
    };
  }

  save(
    idOrRole: string,
    input: {
      content?: unknown;
      digest?: unknown;
      expectedRevision?: unknown;
      restore?: unknown;
      preset?: unknown;
    },
  ) {
    const original = this.resolveRoleAndOriginal(idOrRole);
    const role = original.role;

    if (input.digest !== undefined && input.digest !== original.digest) {
      throw new HttpError(409, 'The original prompt changed; reload before saving');
    }

    const settings = this.readSettings();
    const existing = this.resolveRoleOverride(settings, role, original.id) ?? { revisions: [] };
    const revisions = [...existing.revisions];
    const current = revisions.at(-1);
    const currentRev = current?.number ?? 0;

    if (input.expectedRevision !== undefined && input.expectedRevision !== currentRev) {
      throw new HttpError(409, 'The prompt changed; reload before saving');
    }

    let nextContent: string;
    let action: PromptRevision['action'] = 'edit';
    if (input.restore === 'original') {
      nextContent = original.original;
      action = 'restore-original';
    } else if (input.restore === 'previous') {
      if (!current) throw new HttpError(409, 'No previous version');
      nextContent = revisions.at(-2)?.content ?? original.original;
      action = 'restore-previous';
    } else if (input.restore !== undefined) {
      throw new HttpError(400, 'Invalid restore target');
    } else if (input.preset !== undefined) {
      const presetLocale = normalizePromptLocale(input.preset);
      if (!presetLocale) throw new HttpError(400, 'Invalid preset locale');
      nextContent = buildBasePromptForRole(role, undefined, { locale: presetLocale });
      action = 'edit';
    } else {
      nextContent = validatePromptContent(input.content);
    }

    const currentEffectiveContent =
      current && current.action !== 'restore-original' ? current.content : original.original;
    if (nextContent !== currentEffectiveContent || (action === 'restore-original' && current && current.action !== 'restore-original')) {
      const revision: PromptRevision = {
        number: currentRev + 1,
        at: Date.now(),
        digest: promptDigest(nextContent),
        action,
        content: nextContent,
      };
      revisions.push(revision);
      const trimmed = revisions.slice(-30);
      settings.roleOverrides = settings.roleOverrides ?? {};
      settings.roleOverrides[role] = {
        revisions: trimmed,
        basedOnDigest: original.digest,
      };
      settings.entries[original.id] = { revisions: trimmed };
      this.writeSettings(settings);
    }

    return this.get(original.id);
  }
}
