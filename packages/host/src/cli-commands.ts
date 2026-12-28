import fs from 'node:fs';
import type { ModelProfile, ModelProvider } from '@rokbot/protocol';
import { AuthService } from './auth/service.js';
import type { BoxMode, BoxRuntimeConfig } from './box/client.js';
import { createHostServer } from './server/app.js';
import { HostDatabase } from './storage/db.js';
import { HttpError } from './util/http.js';

function defaultDataDir(): string {
  return process.env.ROKBOT_DATA_DIR ?? './.data';
}

function readStdinTrimmed(): string {
  try {
    const raw = fs.readFileSync(0, 'utf8');
    return raw.replace(/[\r\n]+$/, '');
  } catch {
    return '';
  }
}

function parseBoolOnOff(raw: string, flagName: string): boolean {
  const v = raw.trim().toLowerCase();
  if (v === 'on' || v === 'true' || v === '1' || v === 'yes') return true;
  if (v === 'off' || v === 'false' || v === '0' || v === 'no') return false;
  throw new Error(`Invalid value for ${flagName}: ${raw} (expected on|off)`);
}

function slugifyId(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'custom';
}

function hasPlaintextFlag(argv: string[], flag: string): boolean {
  return argv.some((a) => a === flag || a.startsWith(`${flag}=`));
}

function readFlagValue(argv: string[], idx: number, flag: string): { value: string; nextIdx: number } {
  const cur = argv[idx]!;
  if (cur.startsWith(`${flag}=`)) {
    return { value: cur.slice(flag.length + 1), nextIdx: idx };
  }
  if (idx + 1 < argv.length) {
    return { value: argv[idx + 1]!, nextIdx: idx + 1 };
  }
  throw new Error(`Missing value for ${flag}`);
}

function fail(msg: string, exitCode: number, asJson = false): never {
  if (asJson) {
    console.log(JSON.stringify({ ok: false, error: msg }));
  } else {
    console.error(`[rokbot-host] Error: ${msg}`);
  }
  process.exit(exitCode);
}

function readGlobalHostSettingsRaw(db: HostDatabase): Record<string, unknown> {
  const row = db.db
    .prepare('SELECT settings_json FROM host_settings WHERE scope = ?')
    .get('global') as { settings_json: string } | undefined;
  if (!row?.settings_json) return {};
  try {
    return JSON.parse(row.settings_json) as Record<string, unknown>;
  } catch {
    return {};
  }
}

export async function runAdminCli(argv: string[]): Promise<void> {
  const sub = argv[0] && !argv[0].startsWith('-') ? argv[0] : 'status';
  const args = argv[0] && !argv[0].startsWith('-') ? argv.slice(1) : argv;
  const wantJson = args.includes('--json');

  if (args.includes('--help') || args.includes('-h') || sub === 'help') {
    console.log(
      [
        'Usage: rokbot-host admin <command> [options]',
        '',
        'Commands:',
        '  status        Show admin initialization and setup-token status',
        '  setup         Initialize the first admin account offline (requires ROKBOT_ADMIN_PASSWORD or --password-stdin)',
        '  reset         Reset admin password offline and clear all admin sessions (requires ROKBOT_ADMIN_PASSWORD or --password-stdin)',
        '  setup-token   Print (or --regenerate) the first-run setup token',
        '',
        'Options:',
        '  --data <dir>           Host data directory (default: ROKBOT_DATA_DIR or ./.data)',
        '  --username <user>      Admin username',
        '  --display-name <name>  Admin display name (for setup)',
        '  --password-stdin       Read password from stdin (plaintext --password is refused)',
        '  --regenerate           Generate a fresh setup token (for setup-token)',
        '  --json                 Output JSON',
      ].join('\n'),
    );
    return;
  }

  if (hasPlaintextFlag(args, '--password')) {
    console.error('[rokbot-host] Error: plaintext --password flag is refused for security. Use ROKBOT_ADMIN_PASSWORD env or --password-stdin.');
    process.exit(2);
  }

  let dataDir = defaultDataDir();
  let username: string | undefined;
  let displayName: string | undefined;
  let passwordStdin = false;
  let regenerate = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--data' || a.startsWith('--data=')) {
      const r = readFlagValue(args, i, '--data');
      dataDir = r.value;
      i = r.nextIdx;
    } else if (a === '--username' || a.startsWith('--username=')) {
      const r = readFlagValue(args, i, '--username');
      username = r.value;
      i = r.nextIdx;
    } else if (a === '--display-name' || a.startsWith('--display-name=')) {
      const r = readFlagValue(args, i, '--display-name');
      displayName = r.value;
      i = r.nextIdx;
    } else if (a === '--password-stdin') {
      passwordStdin = true;
    } else if (a === '--regenerate') {
      regenerate = true;
    } else if (a === '--json') {
      // handled above
    } else {
      console.error(`[rokbot-host] Error: unknown option for admin ${sub}: ${a}`);
      process.exit(2);
    }
  }

  const db = new HostDatabase(dataDir);
  const auth = new AuthService(db);
  let exitCode = 0;
  try {
    if (sub === 'status') {
      const initialized = auth.isInitialized();
      const admin = db.getFirstAdminUser();
      const setupTokenPath = auth.getSetupTokenPath();
      const setupTokenExists = fs.existsSync(setupTokenPath);
      const out = {
        ok: true,
        initialized,
        username: admin?.username ?? null,
        setupTokenExists,
        setupTokenPath,
      };
      if (wantJson) {
        console.log(JSON.stringify(out, null, 2));
      } else {
        console.log(`Initialized: ${initialized ? 'yes' : 'no'}`);
        console.log(`Admin User:  ${admin ? `@${admin.username} (${admin.displayName})` : '(none)'}`);
        console.log(`Setup Token: ${setupTokenExists ? `present (${setupTokenPath})` : 'absent'}`);
      }
      return;
    }

    if (sub === 'setup-token') {
      if (auth.isInitialized()) {
        const msg = 'host is already initialized; setup token is not applicable';
        if (wantJson) console.log(JSON.stringify({ ok: false, error: msg }));
        else console.error(`[rokbot-host] Error: ${msg}`);
        exitCode = 1;
        return;
      }
      const token = regenerate ? auth.regenerateSetupToken() : auth.getOrCreateSetupToken();
      const setupTokenPath = auth.getSetupTokenPath();
      if (wantJson) {
        console.log(JSON.stringify({ ok: true, token, setupTokenPath, regenerated: regenerate }, null, 2));
      } else {
        console.log(token);
      }
      return;
    }

    if (sub === 'setup' || sub === 'reset') {
      const password = passwordStdin ? readStdinTrimmed() : (process.env.ROKBOT_ADMIN_PASSWORD ?? '');
      if (!password) {
        const msg = 'password required: pass --password-stdin or set ROKBOT_ADMIN_PASSWORD';
        if (wantJson) console.log(JSON.stringify({ ok: false, error: msg }));
        else console.error(`[rokbot-host] Error: ${msg}`);
        exitCode = 2;
        return;
      }
      try {
        if (sub === 'setup') {
          const user = auth.setupFirstRun({
            username: username ?? 'admin',
            displayName: displayName ?? 'Admin',
            password,
          });
          if (wantJson) {
            console.log(
              JSON.stringify(
                {
                  ok: true,
                  initialized: true,
                  user: { id: user.id, username: user.username, displayName: user.displayName, role: user.role },
                },
                null,
                2,
              ),
            );
          } else {
            console.log(`[rokbot-host] Admin account initialized: @${user.username}`);
          }
          return;
        }
        const res = auth.resetAdminPassword(password, username);
        if (wantJson) {
          console.log(JSON.stringify({ ok: true, username: res.username, clearedSessions: res.clearedSessions }, null, 2));
        } else {
          console.log(
            `[rokbot-host] Password reset for @${res.username} (cleared ${res.clearedSessions} admin session(s))`,
          );
        }
        return;
      } catch (err) {
        const msg = err instanceof HttpError || err instanceof Error ? err.message : String(err);
        if (wantJson) console.log(JSON.stringify({ ok: false, error: msg }));
        else console.error(`[rokbot-host] Error: ${msg}`);
        exitCode = 1;
        return;
      }
    }

    const msg = `unknown admin subcommand: ${sub} (expected status|setup|reset|setup-token)`;
    if (wantJson) console.log(JSON.stringify({ ok: false, error: msg }));
    else console.error(`[rokbot-host] Error: ${msg}`);
    exitCode = 2;
  } finally {
    db.close();
  }
  if (exitCode !== 0) process.exit(exitCode);
}

export async function runConfigCli(argv: string[]): Promise<void> {
  const sub = argv[0] && !argv[0].startsWith('-') ? argv[0] : 'show';
  const args = argv[0] && !argv[0].startsWith('-') ? argv.slice(1) : argv;
  const wantJson = args.includes('--json');

  if (args.includes('--help') || args.includes('-h') || sub === 'help') {
    console.log(
      [
        'Usage: rokbot-host config <command> [options]',
        '',
        'Commands:',
        '  show      Show redacted summary of model_routing, box_config, and tenant_settings',
        '  model     Add/update an LLM provider & profile (use --api-key-stdin or ROKBOT_MODEL_API_KEY)',
        '  box       Configure box runtime mode and endpoints',
        '  network   Configure time zone, public URL, and local tool permission',
        '',
        'Common options:',
        '  --data <dir>   Host data directory (default: ROKBOT_DATA_DIR or ./.data)',
        '  --json         Output JSON',
        '',
        'config model options:',
        '  --provider-name <name>   Display name for provider',
        '  --provider-id <id>       Explicit provider id',
        '  --api-format <fmt>       openai | openai-responses | anthropic',
        '  --base-url <url>         Provider API base URL',
        '  --model <id>             Model identifier',
        '  --api-key-stdin          Read API key from stdin (plaintext --api-key is refused)',
        '  --set-default            Set this profile as defaultRoute',
        '',
        'config box options:',
        '  --mode <none|host|remote>',
        '  --workspace <dir>',
        '  --roots <colon-paths>',
        '  --full-fs <on|off>',
        '  --gui <on|off>',
        '  --vnc-url <url>',
        '  --remote-exec-url <url>',
        '  --remote-window-url <url>',
        '  --remote-vnc-url <url>',
        '  --remote-desktop-vnc-url <url>',
        '  --remote-token-stdin     Read remote box token from stdin',
        '  --doctor                 Run boxManager.doctor("main") after updating',
        '',
        'config network options:',
        '  --time-zone <tz>',
        '  --public-url <url>',
        '  --local-tool-permission <ask|always|never>',
      ].join('\n'),
    );
    return;
  }

  if (sub === 'model' && hasPlaintextFlag(args, '--api-key')) {
    console.error('[rokbot-host] Error: plaintext --api-key flag is refused for security. Use ROKBOT_MODEL_API_KEY env or --api-key-stdin.');
    process.exit(2);
  }

  let dataDir = defaultDataDir();
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--data' || a.startsWith('--data=')) {
      const r = readFlagValue(args, i, '--data');
      dataDir = r.value;
      i = r.nextIdx;
    }
  }

  if (sub === 'show') {
    const db = new HostDatabase(dataDir);
    try {
      const modelRow = db.getModelConfigRow();
      const redactedModel = {
        version: modelRow.config.version,
        revision: modelRow.revision,
        providers: modelRow.config.providers.map((p) => ({
          id: p.id,
          name: p.name,
          apiFormat: p.apiFormat,
          baseUrl: p.baseUrl,
          hasApiKey: p.baseUrl === 'demo://local' ? true : Boolean(p.apiKey && p.apiKey.trim()),
          ...(p.authType ? { authType: p.authType } : {}),
        })),
        profiles: modelRow.config.profiles,
        defaultRoute: modelRow.config.defaultRoute,
      };
      const rawBox = db.getJsonScope<Partial<BoxRuntimeConfig>>('box_config', {});
      const { remoteToken, ...boxRest } = rawBox;
      const boxSummary = {
        ...boxRest,
        hasRemoteToken: Boolean(remoteToken && String(remoteToken).trim()),
      };
      const admin = db.getFirstAdminUser();
      const tenantSettings = admin ? db.getHostSettings(admin.id) : readGlobalHostSettingsRaw(db);
      const out = {
        ok: true,
        dataDir: db.dataDir,
        model_routing: redactedModel,
        box_config: boxSummary,
        tenant_settings: tenantSettings,
      };
      if (wantJson) {
        console.log(JSON.stringify(out, null, 2));
      } else {
        console.log(`Data Dir: ${db.dataDir}`);
        console.log(`Model Routing: ${redactedModel.providers.length} provider(s), ${redactedModel.profiles.length} profile(s), default=${redactedModel.defaultRoute?.profileId ?? '(none)'}`);
        for (const p of redactedModel.providers) {
          console.log(`  - ${p.id} (${p.name}) [${p.apiFormat}] ${p.baseUrl} key=${p.hasApiKey ? 'yes' : 'no'}`);
        }
        console.log(`Box Config: mode=${String(boxSummary.mode ?? process.env.ROKBOT_BOX_MODE ?? 'remote')} remoteToken=${boxSummary.hasRemoteToken ? 'yes' : 'no'}`);
        const ts = tenantSettings as Record<string, unknown>;
        console.log(
          `Tenant Settings: timeZone=${String(ts.userTimeZone ?? 'Asia/Shanghai')} publicUrl=${String(ts.publicUrl ?? '(unset)')} localToolPermission=${String(ts.localToolPermission ?? 'ask')}`,
        );
      }
      return;
    } finally {
      db.close();
    }
  }

  if (sub === 'model') {
    let providerName: string | undefined;
    let providerId: string | undefined;
    let apiFormat: 'openai' | 'openai-responses' | 'anthropic' | undefined;
    let baseUrl: string | undefined;
    let modelName: string | undefined;
    let apiKeyStdin = false;
    let setDefault = false;

    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (a === '--data' || a.startsWith('--data=')) {
        i = readFlagValue(args, i, '--data').nextIdx;
      } else if (a === '--provider-name' || a.startsWith('--provider-name=')) {
        const r = readFlagValue(args, i, '--provider-name');
        providerName = r.value;
        i = r.nextIdx;
      } else if (a === '--provider-id' || a.startsWith('--provider-id=')) {
        const r = readFlagValue(args, i, '--provider-id');
        providerId = r.value;
        i = r.nextIdx;
      } else if (a === '--api-format' || a.startsWith('--api-format=')) {
        const r = readFlagValue(args, i, '--api-format');
        const fmt = r.value.trim();
        if (fmt !== 'openai' && fmt !== 'openai-responses' && fmt !== 'anthropic') {
          fail(`invalid --api-format: ${fmt} (expected openai|openai-responses|anthropic)`, 2, wantJson);
        }
        apiFormat = fmt;
        i = r.nextIdx;
      } else if (a === '--base-url' || a.startsWith('--base-url=')) {
        const r = readFlagValue(args, i, '--base-url');
        baseUrl = r.value.trim();
        i = r.nextIdx;
      } else if (a === '--model' || a.startsWith('--model=')) {
        const r = readFlagValue(args, i, '--model');
        modelName = r.value.trim();
        i = r.nextIdx;
      } else if (a === '--api-key-stdin') {
        apiKeyStdin = true;
      } else if (a === '--set-default') {
        setDefault = true;
      } else if (a === '--json') {
        // handled above
      } else {
        fail(`unknown option for config model: ${a}`, 2, wantJson);
      }
    }

    const apiKey = apiKeyStdin ? readStdinTrimmed() : (process.env.ROKBOT_MODEL_API_KEY ?? '');
    if (!baseUrl && !modelName) {
      fail('specify at least --base-url and --model', 2, wantJson);
    }

    const db = new HostDatabase(dataDir);
    try {
      const resolvedName = (providerName ?? '').trim() || 'Custom Provider';
      const resolvedId = (providerId ?? '').trim() || `prov-${slugifyId(resolvedName)}`;
      const resolvedFormat = apiFormat ?? 'openai';
      const resolvedBaseUrl = (baseUrl ?? '').trim() || (resolvedFormat === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.openai.com/v1');
      const resolvedModel = (modelName ?? '').trim();

      const updated = db.mutateModelConfig((cfg) => {
        const existingProv = cfg.providers.find((p) => p.id === resolvedId);
        let provider: ModelProvider;
        if (existingProv) {
          existingProv.name = providerName ? resolvedName : existingProv.name;
          existingProv.apiFormat = apiFormat ?? existingProv.apiFormat;
          existingProv.baseUrl = baseUrl ? resolvedBaseUrl : existingProv.baseUrl;
          if (apiKey) existingProv.apiKey = apiKey;
          provider = existingProv;
        } else {
          provider = {
            id: resolvedId,
            name: resolvedName,
            apiFormat: resolvedFormat,
            baseUrl: resolvedBaseUrl,
            ...(apiKey ? { apiKey } : {}),
          };
          cfg.providers.push(provider);
        }

        let profileId: string | null = null;
        if (resolvedModel) {
          const existingProf = cfg.profiles.find(
            (pr) => pr.providerId === provider.id && pr.model === resolvedModel,
          );
          if (existingProf) {
            profileId = existingProf.id;
          } else {
            profileId = `prof-${slugifyId(resolvedId)}-${slugifyId(resolvedModel)}`.slice(0, 64);
            if (cfg.profiles.some((pr) => pr.id === profileId)) {
              profileId = `${profileId}-${Date.now().toString(36).slice(-4)}`;
            }
            const newProfile: ModelProfile = {
              id: profileId,
              name: `${resolvedName} / ${resolvedModel}`,
              providerId: provider.id,
              model: resolvedModel,
              efforts: ['low', 'medium', 'high'],
            };
            cfg.profiles.push(newProfile);
          }
          if (setDefault) {
            cfg.defaultRoute = {
              profileId,
              effort: 'medium',
              fallbacks: [],
            };
          }
        }
        return {
          config: cfg,
          result: {
            providerId: provider.id,
            providerName: provider.name,
            apiFormat: provider.apiFormat,
            baseUrl: provider.baseUrl,
            hasApiKey: Boolean(provider.apiKey && provider.apiKey.trim()),
            profileId,
            model: resolvedModel || null,
            isDefault: Boolean(setDefault && profileId && cfg.defaultRoute?.profileId === profileId),
          },
        };
      });

      const out = { ok: true, revision: updated.revision, ...updated.result };
      if (wantJson) {
        console.log(JSON.stringify(out, null, 2));
      } else {
        console.log(
          `[rokbot-host] Saved provider=${out.providerId} format=${out.apiFormat} model=${out.model ?? '(unchanged)'} key=${out.hasApiKey ? 'yes' : 'no'} default=${out.isDefault ? 'yes' : 'no'}`,
        );
      }
      return;
    } finally {
      db.close();
    }
  }

  if (sub === 'box') {
    const patch: Partial<BoxRuntimeConfig> = {};
    let runDoctor = false;
    let remoteTokenStdin = false;

    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (a === '--data' || a.startsWith('--data=')) {
        i = readFlagValue(args, i, '--data').nextIdx;
      } else if (a === '--mode' || a.startsWith('--mode=')) {
        const r = readFlagValue(args, i, '--mode');
        const m = r.value.trim().toLowerCase();
        if (m !== 'none' && m !== 'host' && m !== 'remote') {
          fail(`invalid --mode: ${m} (expected none|host|remote)`, 2, wantJson);
        }
        patch.mode = m as BoxMode;
        i = r.nextIdx;
      } else if (a === '--workspace' || a.startsWith('--workspace=')) {
        const r = readFlagValue(args, i, '--workspace');
        patch.hostWorkspaceDir = r.value;
        i = r.nextIdx;
      } else if (a === '--workspace-isolation' || a.startsWith('--workspace-isolation=')) {
        const r = readFlagValue(args, i, '--workspace-isolation');
        const iso = r.value.trim().toLowerCase();
        if (iso !== 'shared' && iso !== 'isolated') {
          fail(`invalid --workspace-isolation: ${iso} (expected shared|isolated)`, 2, wantJson);
        }
        patch.hostWorkspaceIsolation = iso;
        i = r.nextIdx;
      } else if (a === '--roots' || a.startsWith('--roots=')) {
        const r = readFlagValue(args, i, '--roots');
        patch.hostAllowedRoots = r.value.split(':').map((s) => s.trim()).filter(Boolean);
        i = r.nextIdx;
      } else if (a === '--full-fs' || a.startsWith('--full-fs=')) {
        const r = readFlagValue(args, i, '--full-fs');
        patch.hostFullFs = parseBoolOnOff(r.value, '--full-fs');
        i = r.nextIdx;
      } else if (a === '--gui' || a.startsWith('--gui=')) {
        const r = readFlagValue(args, i, '--gui');
        patch.hostGuiEnabled = parseBoolOnOff(r.value, '--gui');
        i = r.nextIdx;
      } else if (a === '--vnc-url' || a.startsWith('--vnc-url=')) {
        const r = readFlagValue(args, i, '--vnc-url');
        patch.hostVncUrl = r.value;
        i = r.nextIdx;
      } else if (a === '--remote-exec-url' || a.startsWith('--remote-exec-url=')) {
        const r = readFlagValue(args, i, '--remote-exec-url');
        patch.remoteExecUrl = r.value;
        i = r.nextIdx;
      } else if (a === '--remote-window-url' || a.startsWith('--remote-window-url=')) {
        const r = readFlagValue(args, i, '--remote-window-url');
        patch.remoteWindowUrl = r.value;
        i = r.nextIdx;
      } else if (a === '--remote-vnc-url' || a.startsWith('--remote-vnc-url=')) {
        const r = readFlagValue(args, i, '--remote-vnc-url');
        patch.remoteVncUrl = r.value;
        i = r.nextIdx;
      } else if (a === '--remote-desktop-vnc-url' || a.startsWith('--remote-desktop-vnc-url=')) {
        const r = readFlagValue(args, i, '--remote-desktop-vnc-url');
        patch.remoteDesktopVncUrl = r.value;
        i = r.nextIdx;
      } else if (a === '--remote-token-stdin') {
        remoteTokenStdin = true;
      } else if (a === '--doctor') {
        runDoctor = true;
      } else if (a === '--json') {
        // handled above
      } else {
        fail(`unknown option for config box: ${a}`, 2, wantJson);
      }
    }

    if (remoteTokenStdin) {
      patch.remoteToken = readStdinTrimmed();
    } else if (process.env.ROKBOT_BOX_TOKEN) {
      patch.remoteToken = process.env.ROKBOT_BOX_TOKEN;
    }

    const server = createHostServer({ port: 0, host: '127.0.0.1', dataDir });
    try {
      if (Object.keys(patch).length > 0) {
        server.boxManager.updateConfig(patch);
      }
      const config = server.boxManager.getPublicConfig();
      const doctor = runDoctor ? await server.boxManager.doctor('main') : undefined;
      const out = { ok: true, mode: config.mode, config, ...(doctor ? { doctor } : {}) };
      if (wantJson) {
        console.log(JSON.stringify(out, null, 2));
      } else {
        console.log(`[rokbot-host] Box config updated: mode=${config.mode} workspace=${config.hostWorkspaceDir} fullFs=${config.hostFullFs} gui=${config.hostGuiEnabled}`);
        if (doctor) {
          console.log(`[rokbot-host] Box doctor: ${doctor.ok ? 'OK' : 'WARN'} ${JSON.stringify(doctor)}`);
        }
      }
      return;
    } finally {
      await server.stop().catch(() => {});
    }
  }

  if (sub === 'network') {
    const patch: Record<string, unknown> = {};
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (a === '--data' || a.startsWith('--data=')) {
        i = readFlagValue(args, i, '--data').nextIdx;
      } else if (a === '--time-zone' || a.startsWith('--time-zone=')) {
        const r = readFlagValue(args, i, '--time-zone');
        patch.userTimeZone = r.value.trim();
        i = r.nextIdx;
      } else if (a === '--public-url' || a.startsWith('--public-url=')) {
        const r = readFlagValue(args, i, '--public-url');
        patch.publicUrl = r.value.trim().replace(/\/+$/, '');
        i = r.nextIdx;
      } else if (a === '--local-tool-permission' || a.startsWith('--local-tool-permission=')) {
        const r = readFlagValue(args, i, '--local-tool-permission');
        const perm = r.value.trim().toLowerCase();
        if (perm !== 'ask' && perm !== 'always' && perm !== 'never') {
          fail(`invalid --local-tool-permission: ${perm} (expected ask|always|never)`, 2, wantJson);
        }
        patch.localToolPermission = perm;
        i = r.nextIdx;
      } else if (a === '--json') {
        // handled above
      } else {
        fail(`unknown option for config network: ${a}`, 2, wantJson);
      }
    }

    const db = new HostDatabase(dataDir);
    try {
      const admin = db.getFirstAdminUser();
      let settings: Record<string, unknown>;
      if (admin) {
        settings = db.setHostSettings(admin.id, 'admin', patch).settings as Record<string, unknown>;
      } else {
        const existing = readGlobalHostSettingsRaw(db);
        const merged = { ...existing, ...patch };
        db.db
          .prepare(
            'INSERT INTO host_settings (scope, settings_json, updated_at_ms) VALUES (?, ?, ?) ON CONFLICT(scope) DO UPDATE SET settings_json = excluded.settings_json, updated_at_ms = excluded.updated_at_ms',
          )
          .run('global', JSON.stringify(merged), Date.now());
        settings = merged;
      }
      if (wantJson) {
        console.log(JSON.stringify({ ok: true, updated: patch, tenant_settings: settings }, null, 2));
      } else {
        console.log(
          `[rokbot-host] Network settings updated: timeZone=${String(settings.userTimeZone ?? 'Asia/Shanghai')} publicUrl=${String(settings.publicUrl ?? '(unset)')} localToolPermission=${String(settings.localToolPermission ?? 'ask')}`,
        );
      }
      return;
    } finally {
      db.close();
    }
  }

  fail(`unknown config subcommand: ${sub} (expected show|model|box|network)`, 2, wantJson);
}

export async function runDoctorCli(argv: string[]): Promise<void> {
  const wantJson = argv.includes('--json');
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log('Usage: rokbot-host doctor [--data <dir>] [--json]');
    return;
  }

  let dataDir = defaultDataDir();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--data' || a.startsWith('--data=')) {
      const r = readFlagValue(argv, i, '--data');
      dataDir = r.value;
      i = r.nextIdx;
    } else if (a === '--json') {
      // handled above
    } else {
      fail(`unknown option for doctor: ${a}`, 2, wantJson);
    }
  }

  const nodeVersion = process.versions.node;
  const nodeMajor = Number(nodeVersion.split('.')[0] ?? 0);
  const nodeOk = Number.isFinite(nodeMajor) && nodeMajor >= 22;

  const server = createHostServer({ port: 0, host: '127.0.0.1', dataDir });
  try {
    const integrityRows = server.db.db.pragma('integrity_check') as Array<{ integrity_check?: string }>;
    const integrityMessages = integrityRows.map((r) => String(r.integrity_check ?? Object.values(r)[0] ?? 'ok'));
    const sqliteOk = integrityMessages.length === 1 && integrityMessages[0]?.toLowerCase() === 'ok';

    const initialized = server.auth.isInitialized();
    const admin = server.db.getFirstAdminUser();
    const realKeyConfigured = server.router.hasRealConfiguredKey();
    const demoForced = server.router.isDemoForced();
    const modelMode = !demoForced && realKeyConfigured ? 'real' : 'demo';
    const boxDoctor = await server.boxManager.doctor('main');
    const overallOk = nodeOk && sqliteOk;

    const report = {
      ok: overallOk,
      dataDir: server.db.dataDir,
      checks: {
        node: { ok: nodeOk, version: process.version, required: '>=22' },
        sqlite: { ok: sqliteOk, messages: integrityMessages },
        admin: {
          ok: initialized,
          initialized,
          username: admin?.username ?? null,
          setupTokenExists: fs.existsSync(server.auth.getSetupTokenPath()),
        },
        model: {
          ok: modelMode === 'real',
          mode: modelMode,
          realKeyConfigured,
          demoForced,
        },
        box: boxDoctor,
      },
    };

    if (wantJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`[doctor] Node.js:   ${nodeOk ? 'OK' : 'FAIL'} (${process.version}, required >=22)`);
      console.log(`[doctor] SQLite:    ${sqliteOk ? 'OK' : 'FAIL'} (${integrityMessages.join(', ')})`);
      console.log(
        `[doctor] Admin:     ${initialized ? `OK (@${admin?.username ?? 'admin'})` : 'PENDING (not initialized — run rokbot-host admin setup or WebUI setup)'}`,
      );
      console.log(
        `[doctor] Model:     ${modelMode === 'real' ? 'Real' : 'Demo'} (realKey=${realKeyConfigured ? 'yes' : 'no'}, demoForced=${demoForced ? 'yes' : 'no'})`,
      );
      console.log(
        `[doctor] Box:       ${boxDoctor.ok ? 'OK' : 'WARN'} mode=${String(boxDoctor.mode ?? server.boxManager.getMode())}`,
      );
    }

    if (!overallOk) process.exitCode = 1;
  } finally {
    await server.stop().catch(() => {});
  }
}
