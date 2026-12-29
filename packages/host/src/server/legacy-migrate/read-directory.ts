import { createDecipheriv } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { badRequest } from '../../util/http.js';
import { uuid } from '../../util/ids.js';
import { extractTarFileToDir } from '../../util/tar.js';
import { emptyBundle, isPlainObject, type LegacyHostMigrationBundle, type LegacyMigrationSourceKind } from './bundle.js';
import { parseModelEnvToRouting } from './model-routing.js';
import { readLegacyAgents } from './read-agents.js';
import { readMemoryDir, safeReadJson, safeReadText } from './read-files.js';

function unsealLegacyConnectorValue(keyBuf: Buffer | null, value: unknown): Record<string, unknown> | null {
  if (!value) return null;
  if (!keyBuf) return null;
  if (!isPlainObject(value)) return null;
  if (typeof value.iv !== 'string' || typeof value.tag !== 'string' || typeof value.data !== 'string') return null;
  try {
    const decipher = createDecipheriv('aes-256-gcm', keyBuf, Buffer.from(value.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(value.tag, 'base64'));
    const dec = Buffer.concat([decipher.update(Buffer.from(value.data, 'base64')), decipher.final()]);
    const parsed = JSON.parse(dec.toString('utf8')) as unknown;
    return isPlainObject(parsed) ? parsed : { value: parsed };
  } catch {
    return null;
  }
}

/**
 * Parses a legacy RokBot Host data directory, `backup.py` directory (containing `manifest.json` +
 * `*_host-data.tar.gz`), or direct `runtime/host-data/` directory.
 */
export async function parseLegacyDataDirectory(
  inputDir: string,
  opts: {
    sourceKind?: LegacyMigrationSourceKind;
    includeTranscripts?: boolean;
    includeAttachments?: boolean;
    includeUsage?: boolean;
    tempDirsToCleanup?: string[];
  } = {},
): Promise<LegacyHostMigrationBundle> {
  const absDir = path.resolve(inputDir);
  if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
    throw badRequest(`legacy data directory not found: ${absDir}`);
  }
  const bundle = emptyBundle(opts.sourceKind ?? 'directory');
  const includeTranscripts = opts.includeTranscripts !== false;
  const includeAttachments = opts.includeAttachments !== false;
  const includeUsage = Boolean(opts.includeUsage);

  // Detect backup.py directory layout: manifest.json + *_host-data.tar.gz
  let dataDir = absDir;
  const manifestObj = safeReadJson(path.join(absDir, 'manifest.json'));
  if (isPlainObject(manifestObj) && Array.isArray(manifestObj.volumes)) {
    const hostVol = manifestObj.volumes.find(
      (v) => isPlainObject(v) && (v.suffix === 'host-data' || String(v.file ?? '').includes('host-data')),
    ) as Record<string, unknown> | undefined;
    if (hostVol && typeof hostVol.file === 'string') {
      const archivePath = path.join(absDir, path.basename(hostVol.file));
      if (fs.existsSync(archivePath)) {
        const innerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-backuppy-extract-'));
        opts.tempDirsToCleanup?.push(innerDir);
        await extractTarFileToDir(archivePath, innerDir);
        dataDir = innerDir;
      }
    }
  }

  // Handle single top-level wrapper folder (e.g. from zip/tar archive)
  const hasRootMarkers = (d: string) =>
    fs.existsSync(path.join(d, 'model.env')) ||
    fs.existsSync(path.join(d, 'auth.json')) ||
    fs.existsSync(path.join(d, 'runtime', 'host-data')) ||
    fs.existsSync(path.join(d, 'agents'));
  if (!hasRootMarkers(dataDir)) {
    const entries = fs.readdirSync(dataDir);
    if (entries.length === 1) {
      const sub = path.join(dataDir, entries[0]!);
      if (fs.statSync(sub).isDirectory() && hasRootMarkers(sub)) {
        dataDir = sub;
      }
    }
  }

  const hostDataDir = fs.existsSync(path.join(dataDir, 'runtime', 'host-data'))
    ? path.join(dataDir, 'runtime', 'host-data')
    : dataDir;

  readServices(dataDir, bundle);
  readUsers(dataDir, bundle);
  const { tenantsObj, ownerByAgent } = readTenants(dataDir, hostDataDir);
  readUserMemories(hostDataDir, bundle);

  // Pre-load host-data/settings.json so blank-draft filtering never skips pinned/sectioned agents.
  const hostDataSettings = safeReadJson(path.join(hostDataDir, 'settings.json'));
  readLegacyAgents(hostDataDir, bundle, ownerByAgent, hostDataSettings, { includeTranscripts, includeAttachments });

  readSkills(dataDir, hostDataDir, bundle);
  readConnectors(dataDir, bundle);
  readRulesAndWebhooks(dataDir, hostDataDir, bundle);
  readCanvases(dataDir, bundle);
  readSettings(dataDir, bundle, hostDataSettings, tenantsObj);

  // Optional usage/*.jsonl
  if (includeUsage) {
    const usageDir = path.join(dataDir, 'usage');
    if (fs.existsSync(usageDir) && fs.statSync(usageDir).isDirectory()) {
      for (const f of fs.readdirSync(usageDir).filter((n) => n.endsWith('.jsonl')).sort()) {
        const text = safeReadText(path.join(usageDir, f));
        for (const line of text.split(/\r?\n/)) {
          if (!line.trim()) continue;
          try {
            const parsed = JSON.parse(line) as unknown;
            if (isPlainObject(parsed)) bundle.usage.push(parsed);
          } catch {
            // ignore
          }
        }
      }
      if (bundle.usage.length > 300_000) bundle.usage.splice(0, bundle.usage.length - 300_000);
    }
  }

  return bundle;
}

function readServices(dataDir: string, bundle: LegacyHostMigrationBundle): void {
  // model.env
  const modelEnvRaw = safeReadText(path.join(dataDir, 'model.env'));
  if (modelEnvRaw) {
    bundle.modelRouting = parseModelEnvToRouting(modelEnvRaw, bundle.warnings);
    if (bundle.modelRouting?.providers.some((p) => Boolean(p.apiKey))) {
      bundle.includesCredentials = true;
    }
  }

  // External services (voice.json, speech.json, media.json, web-services.json)
  for (const [key, fname] of [
    ['voice', 'voice.json'],
    ['speech', 'speech.json'],
    ['media', 'media.json'],
    ['webServices', 'web-services.json'],
  ] as const) {
    const obj = safeReadJson(path.join(dataDir, fname));
    if (isPlainObject(obj)) {
      bundle.externalServices[key] = obj;
    }
  }
}

function readUsers(dataDir: string, bundle: LegacyHostMigrationBundle): void {
  // auth.json stores the legacy scrypt salt and hash separately.
  const authObj = safeReadJson(path.join(dataDir, 'auth.json'));
  if (isPlainObject(authObj)) {
    const users = Array.isArray(authObj.users) ? authObj.users : [];
    if (users.length > 0) {
      for (const u of users) {
        if (!isPlainObject(u)) continue;
        const ph = isPlainObject(u.passwordHash) ? u.passwordHash : null;
        bundle.users.push({
          id: String(u.id ?? 'default'),
          username: String(u.username ?? 'admin'),
          displayName: String(u.displayName ?? u.username ?? 'Admin'),
          role: u.role === 'admin' ? 'admin' : 'member',
          disabled: Boolean(u.disabled),
          isPrimary: Boolean(u.isPrimary),
          createdAt: typeof u.createdAt === 'string' ? u.createdAt : null,
          ...(ph && typeof ph.salt === 'string' && typeof ph.hash === 'string'
            ? { passwordScrypt: { salt: ph.salt, hash: ph.hash } }
            : {}),
        });
      }
      if (bundle.users.some((u) => Boolean(u.passwordScrypt))) bundle.includesCredentials = true;
    } else if (isPlainObject(authObj.admin) && typeof authObj.admin.salt === 'string' && typeof authObj.admin.hash === 'string') {
      bundle.users.push({
        id: 'default',
        username: 'admin',
        displayName: 'Admin',
        role: 'admin',
        disabled: false,
        isPrimary: true,
        passwordScrypt: { salt: authObj.admin.salt, hash: authObj.admin.hash },
      });
      bundle.includesCredentials = true;
    }
    const rawDevices = Array.isArray(authObj.devices) ? authObj.devices : [];
    const devices: Array<Record<string, unknown>> = [];
    for (const d of rawDevices) {
      if (!isPlainObject(d)) continue;
      if (d.revokedAt) continue;
      if (typeof d.hash !== 'string' || !d.hash.trim()) continue;
      devices.push(d);
    }
    bundle.devices = devices;
  }

  // User profiles (user-profile.json + tenants/<uid>/profile.json)
  const userProfiles: Record<string, Record<string, unknown>> = {};
  const rootUserProfile = safeReadJson(path.join(dataDir, 'user-profile.json'));
  if (isPlainObject(rootUserProfile)) {
    userProfiles.default = rootUserProfile;
  }
  const tenantsProfileRoot = path.join(dataDir, 'tenants');
  if (fs.existsSync(tenantsProfileRoot) && fs.statSync(tenantsProfileRoot).isDirectory()) {
    for (const tenantName of fs.readdirSync(tenantsProfileRoot)) {
      const tp = safeReadJson(path.join(tenantsProfileRoot, tenantName, 'profile.json'));
      if (isPlainObject(tp)) userProfiles[tenantName] = tp;
    }
  }
  bundle.userProfiles = userProfiles;
}

function readTenants(dataDir: string, hostDataDir: string) {
  // tenants.json & tenants/bot-owners.json for agent ownership
  const ownerByAgent = new Map<string, string>();
  const applyOwnerMap = (obj: unknown) => {
    if (!isPlainObject(obj)) return;
    for (const key of ['botOwners', 'agentOwners', 'owners', 'agents']) {
      const m = obj[key];
      if (!isPlainObject(m)) continue;
      for (const [aid, owner] of Object.entries(m)) {
        if (typeof owner === 'string' && owner.trim()) {
          ownerByAgent.set(aid, owner.trim());
        } else if (isPlainObject(owner)) {
          const oid =
            typeof owner.ownerId === 'string' && owner.ownerId.trim()
              ? owner.ownerId.trim()
              : typeof owner.userId === 'string' && owner.userId.trim()
                ? owner.userId.trim()
                : '';
          if (oid) ownerByAgent.set(aid, oid);
        }
      }
    }
  };
  const tenantsObj =
    safeReadJson(path.join(dataDir, 'tenants.json')) ??
    safeReadJson(path.join(hostDataDir, 'tenants.json'));
  applyOwnerMap(tenantsObj);
  const tenantsObjAlt = safeReadJson(path.join(hostDataDir, 'tenants.json'));
  if (tenantsObjAlt && tenantsObjAlt !== tenantsObj) applyOwnerMap(tenantsObjAlt);
  const botOwnersObj = safeReadJson(path.join(hostDataDir, 'tenants', 'bot-owners.json'));
  applyOwnerMap(botOwnersObj);
  return { tenantsObj, ownerByAgent };
}

function readUserMemories(hostDataDir: string, bundle: LegacyHostMigrationBundle): void {
  // user-memory
  const primaryMem = [
    safeReadText(path.join(hostDataDir, 'USER.md')).trim(),
    readMemoryDir(path.join(hostDataDir, 'user-memory')),
  ]
    .filter(Boolean)
    .join('\n\n')
    .trim();
  if (primaryMem) bundle.userMemories.default = primaryMem;
  const tenantsMemRoot = path.join(hostDataDir, 'tenants');
  if (fs.existsSync(tenantsMemRoot) && fs.statSync(tenantsMemRoot).isDirectory()) {
    for (const tenantName of fs.readdirSync(tenantsMemRoot)) {
      const tm = readMemoryDir(path.join(tenantsMemRoot, tenantName, 'user-memory'));
      if (tm) bundle.userMemories[tenantName] = tm;
    }
  }
}

function readSkills(dataDir: string, hostDataDir: string, bundle: LegacyHostMigrationBundle): void {
  // Catalog entries take precedence over managed skills, which take precedence over workflows.
  const skillCatalog = safeReadJson(path.join(dataDir, 'skill-catalog.json'));
  if (isPlainObject(skillCatalog) && Array.isArray(skillCatalog.skills)) {
    for (const s of skillCatalog.skills) {
      if (!isPlainObject(s)) continue;
      bundle.skills.push({
        id: String(s.id ?? uuid().slice(0, 10)),
        name: String(s.name ?? s.id ?? 'Skill'),
        description: String(s.description ?? ''),
        content: typeof s.current === 'string' ? s.current : typeof s.baseline === 'string' ? s.baseline : '',
        enabled: s.enabled !== false,
        source: String(s.source ?? 'host'),
      });
    }
  }
  for (const [source, root] of [
    ['managed', path.join(hostDataDir, 'managed-skills', 'skills')],
    ['workflow', path.join(hostDataDir, 'workflows')],
  ] as const) {
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) continue;
    for (const dirName of fs.readdirSync(root).sort()) {
      const skillMd = path.join(root, dirName, 'SKILL.md');
      if (!fs.existsSync(skillMd)) continue;
      const content = safeReadText(skillMd);
      if (!content.trim()) continue;
      if (!bundle.skills.some((s) => s.id === dirName || s.name === dirName)) {
        bundle.skills.push({
          id: dirName,
          name: dirName,
          description: '',
          content,
          enabled: true,
          source,
        });
      }
    }
  }
}

function readConnectors(dataDir: string, bundle: LegacyHostMigrationBundle): void {
  // Connectors & encryption.key decryption
  const keyPath = path.join(dataDir, 'connectors', 'encryption.key');
  let connKeyBuf: Buffer | null = null;
  if (fs.existsSync(keyPath)) {
    try {
      const raw = fs.readFileSync(keyPath);
      if (raw.length === 32) connKeyBuf = raw;
    } catch {
      connKeyBuf = null;
    }
  }
  const catalogJson = safeReadJson(path.join(dataDir, 'connectors', 'catalog.json'));
  if (isPlainObject(catalogJson)) {
    const rawConns = Array.isArray(catalogJson.connectors) ? catalogJson.connectors : [];
    const states = Array.isArray(catalogJson.states) ? catalogJson.states : [];
    for (const c of rawConns) {
      if (!isPlainObject(c) || c.builtin) continue;
      const stRow = states.find((s) => isPlainObject(s) && s.id === c.id) as Record<string, unknown> | undefined;
      const unsealed =
        unsealLegacyConnectorValue(connKeyBuf, stRow?.sealedCredential) ??
        unsealLegacyConnectorValue(connKeyBuf, c.sealedCredential);
      bundle.connectors.push({
        id: c.id,
        name: c.name,
        description: c.description ?? '',
        transport: c.transport ?? 'streamable-http',
        url: c.url ?? '',
        enabled: c.enabled !== false,
        customInstructions: c.customInstructions ?? '',
        disabledTools: Array.isArray(c.disabledTools) ? c.disabledTools : [],
        tools: Array.isArray(c.tools) ? c.tools : [],
        auth: isPlainObject(c.auth) ? c.auth : { type: 'none' },
        ...(unsealed ? { credentials: unsealed } : {}),
      });
      if (unsealed) bundle.includesCredentials = true;
    }
    const rawOAuthApps = Array.isArray(catalogJson.oauthApps) ? catalogJson.oauthApps : [];
    for (const app of rawOAuthApps) {
      if (!isPlainObject(app)) continue;
      const accts = isPlainObject(app.accounts) && Array.isArray(app.accounts.items) ? app.accounts.items : [];
      bundle.oauthApps.push({
        id: app.id,
        enabled: app.enabled !== false,
        accounts: accts.filter(isPlainObject).map((acct) => {
          const cred = unsealLegacyConnectorValue(connKeyBuf, acct.sealedCredential);
          if (cred) bundle.includesCredentials = true;
          return {
            id: acct.id,
            label: acct.label ?? '',
            email: acct.email ?? null,
            scopes: Array.isArray(acct.scopes) ? acct.scopes : [],
            ...(cred ? { credential: cred } : {}),
          };
        }),
      });
    }
  }
}

function readRulesAndWebhooks(dataDir: string, hostDataDir: string, bundle: LegacyHostMigrationBundle): void {
  // auto-approve-rules.json
  const autoApproveObj =
    safeReadJson(path.join(dataDir, 'auto-approve-rules.json')) ??
    safeReadJson(path.join(hostDataDir, 'auto-approve-rules.json'));
  if (isPlainObject(autoApproveObj)) {
    bundle.autoApprove = {
      mode: typeof autoApproveObj.mode === 'string' ? autoApproveObj.mode : 'off',
      rules: Array.isArray(autoApproveObj.rules) ? autoApproveObj.rules.filter(isPlainObject) : [],
    };
  }

  // webhooks.json & automation-webhooks.json
  const webhooksObj = safeReadJson(path.join(dataDir, 'webhooks.json'));
  if (isPlainObject(webhooksObj) && Array.isArray(webhooksObj.hooks)) {
    for (const h of webhooksObj.hooks) {
      if (isPlainObject(h)) {
        bundle.webhooks.push(h);
        if (typeof h.secret === 'string' || typeof h.key === 'string') bundle.includesCredentials = true;
      }
    }
  }
  const autoHooksObj = safeReadJson(path.join(dataDir, 'automation-webhooks.json'));
  if (isPlainObject(autoHooksObj) && isPlainObject(autoHooksObj.credentials)) {
    bundle.automationWebhookCredentials = autoHooksObj.credentials;
  }
}

function readCanvases(dataDir: string, bundle: LegacyHostMigrationBundle): void {
  // canvases/*
  const canvasesDir = path.join(dataDir, 'canvases');
  if (fs.existsSync(canvasesDir) && fs.statSync(canvasesDir).isDirectory()) {
    for (const cname of fs.readdirSync(canvasesDir).sort()) {
      const cdir = path.join(canvasesDir, cname);
      if (!fs.statSync(cdir).isDirectory()) continue;
      const meta = safeReadJson(path.join(cdir, 'meta.json'));
      if (!isPlainObject(meta)) continue;
      const bundleJs = safeReadText(path.join(cdir, 'bundle.js'));
      bundle.canvases.push({
        ...meta,
        sourceTsx: safeReadText(path.join(cdir, 'source.canvas.tsx')) || safeReadText(path.join(cdir, 'source.tsx')),
        html: safeReadText(path.join(cdir, 'index.html')) || safeReadText(path.join(cdir, 'bundle.html')),
        ...(bundleJs ? { bundleJs } : {}),
      });
    }
  }
}

function readSettings(
  dataDir: string,
  bundle: LegacyHostMigrationBundle,
  hostDataSettings: unknown,
  tenantsObj: unknown,
): void {
  // proactive-settings.json
  const rootProactive = safeReadJson(path.join(dataDir, 'proactive-settings.json'));
  if (isPlainObject(rootProactive)) bundle.proactive.default = rootProactive;
  const dataTenantsDir = path.join(dataDir, 'tenants');
  if (fs.existsSync(dataTenantsDir) && fs.statSync(dataTenantsDir).isDirectory()) {
    for (const tname of fs.readdirSync(dataTenantsDir)) {
      const tp = safeReadJson(path.join(dataTenantsDir, tname, 'proactive-settings.json'));
      if (isPlainObject(tp)) bundle.proactive[tname] = tp;
    }
  }

  // Settings files
  const settings: Record<string, unknown> = {};
  const profileObj = safeReadJson(path.join(dataDir, 'profile.json'));
  if (profileObj) settings.profile = profileObj;
  const harnessObj =
    safeReadJson(path.join(dataDir, 'harness-settings.json')) ??
    safeReadJson(path.join(dataDir, 'harness.json'));
  if (harnessObj) settings.harness = harnessObj;
  const notifObj = safeReadJson(path.join(dataDir, 'notification-settings.json'));
  if (notifObj) settings.notificationSettings = notifObj;
  const compObj = safeReadJson(path.join(dataDir, 'auto-compaction.json'));
  if (compObj) settings.autoCompaction = compObj;
  const suggObj = safeReadJson(path.join(dataDir, 'suggestions-settings.json'));
  if (suggObj) settings.suggestions = suggObj;
  const promptCat = safeReadJson(path.join(dataDir, 'prompt-catalog.json'));
  if (promptCat) settings.prompts = isPlainObject(promptCat) && promptCat.entries ? promptCat.entries : promptCat;
  if (hostDataSettings) settings.hostDataSettings = hostDataSettings;
  const agentSectionsObj = safeReadJson(path.join(dataDir, 'agent-sections.json'));
  if (agentSectionsObj) settings.agentSections = agentSectionsObj;
  if (isPlainObject(tenantsObj) && isPlainObject(tenantsObj.userSettings)) {
    settings.tenantUserSettings = tenantsObj.userSettings;
  }
  bundle.settings = settings;

  // suggestions-habits.json
  const habitsObj = safeReadJson(path.join(dataDir, 'suggestions-habits.json'));
  if (isPlainObject(habitsObj)) {
    bundle.suggestionHabits = habitsObj;
  }
}
