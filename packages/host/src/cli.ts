#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isMainThread } from 'node:worker_threads';
import type { BoxMode } from './box/client.js';
import { runAdminCli, runConfigCli, runDoctorCli } from './cli-commands.js';
import { installModelRejectionGuard } from './kernel/engine/model-rejection-guard.js';
import { createHostServer } from './server/app.js';
import { compileCanvasTsx } from './server/canvas-compiler.js';
import {
  buildLegacyMigrationPreview,
  importLegacyHostBundle,
  parseLegacyArchiveFile,
  parseLegacyDataDirectory,
  pullFromLegacyHost,
  type LegacyConflictStrategy,
} from './server/legacy-migrate.js';
import { newToken } from './util/ids.js';
import { writePidFileIfConfigured } from './util/pid-file.js';

function parseArgs(argv: string[]) {
  const envAdminPassword = process.env.ROKBOT_ADMIN_PASSWORD;
  const opts: {
    port: number;
    host: string;
    dataDir: string;
    webDistDir?: string;
    adminPassword?: string;
    autoInit: boolean;
    demo: boolean;
    boxMode?: BoxMode;
    hostBoxWorkspaceDir?: string;
    hostBoxAllowedRoots?: string[];
    hostBoxFullFs?: boolean;
    hostBoxGuiEnabled?: boolean;
    hostBoxVncUrl?: string;
    hostBoxVncUsername?: string;
    hostBoxVncPassword?: string;
  } = {
    port: Number(process.env.PORT ?? '18990'),
    host: process.env.HOST ?? '127.0.0.1',
    dataDir: process.env.ROKBOT_DATA_DIR ?? './.data',
    webDistDir: process.env.ROKBOT_WEB_DIST,
    adminPassword: envAdminPassword,
    autoInit: Boolean(envAdminPassword && envAdminPassword.length > 0),
    demo: process.env.ROKBOT_DEMO_LLM !== '0',
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--port' && argv[i + 1]) opts.port = Number(argv[++i]);
    else if (a === '--host' && argv[i + 1]) opts.host = argv[++i]!;
    else if (a === '--data' && argv[i + 1]) opts.dataDir = argv[++i]!;
    else if (a === '--web-dist' && argv[i + 1]) opts.webDistDir = argv[++i]!;
    else if (a === '--admin-password' && argv[i + 1]) {
      opts.adminPassword = argv[++i]!;
      opts.autoInit = true;
    } else if (a === '--box-mode' && argv[i + 1]) {
      const m = argv[++i]!.trim().toLowerCase();
      if (m === 'local' || m === 'remote' || m === 'host' || m === 'none') opts.boxMode = m;
    } else if (a === '--host-box-workspace' && argv[i + 1]) {
      opts.hostBoxWorkspaceDir = argv[++i]!;
    } else if (a === '--host-box-roots' && argv[i + 1]) {
      opts.hostBoxAllowedRoots = argv[++i]!
        .split(path.delimiter)
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (a === '--host-box-full-fs') {
      opts.hostBoxFullFs = true;
    } else if (a === '--host-box-gui' && argv[i + 1]) {
      const g = argv[++i]!.trim().toLowerCase();
      opts.hostBoxGuiEnabled = g !== 'off' && g !== 'false' && g !== '0';
    } else if (a === '--host-box-vnc-url' && argv[i + 1]) {
      opts.hostBoxVncUrl = argv[++i]!;
    } else if (a === '--host-box-vnc-username' && argv[i + 1]) {
      opts.hostBoxVncUsername = argv[++i]!;
    } else if (a === '--host-box-vnc-password' && argv[i + 1]) {
      opts.hostBoxVncPassword = argv[++i]!;
    } else if (a === '--auto-init') opts.autoInit = true;
    else if (a === '--no-auto-init') opts.autoInit = false;
    else if (a === '--demo') opts.demo = true;
    else if (a === '--help' || a === '-h') {
      console.log(
        [
          'Usage: rokbot-host [subcommand] [options]',
          '',
          'Subcommands:',
          '  admin <status|setup|reset|setup-token>  Manage admin account offline',
          '  config <show|model|box|network>         Inspect or update Host configuration',
          '  doctor [--data <dir>] [--json]          Run Host health diagnostics',
          '  migrate-legacy                          Import data from a legacy Host',
          '',
          'Server options:',
          '  --port 18990 --host 127.0.0.1 --data ./.data --web-dist <dir>',
          '  --admin-password <pw>   Explicitly auto-init admin on first run',
          '  --auto-init             Auto-generate admin password on first run',
          '  --no-auto-init          Wait for WebUI or CLI setup (default)',
          '  --box-mode remote|host|none --host-box-workspace <dir> --host-box-roots <paths>',
          '  --host-box-full-fs --host-box-gui auto|on|off --host-box-vnc-url <url> --demo',
        ].join('\n'),
      );
      process.exit(0);
    }
  }
  return opts;
}

async function runMigrateLegacyCli(argv: string[]) {
  let fromPath = '';
  let fromUrl = '';
  let username: string | undefined;
  let password = '';
  let dataDir = process.env.ROKBOT_DATA_DIR ?? './.data';
  let conflictStrategy: LegacyConflictStrategy = 'merge';
  let dryRun = false;
  let includeTranscripts = true;
  let includeAttachments = true;
  let includeUsage = false;
  let pauseImportedAutomations = true;
  let preservePrimaryPassword = false;
  let includeDevices = false;
  let rewriteDockerInternalHost = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--from' && argv[i + 1]) fromPath = argv[++i]!;
    else if (a === '--from-url' && argv[i + 1]) fromUrl = argv[++i]!;
    else if (a === '--username' && argv[i + 1]) username = argv[++i]!;
    else if (a === '--password' && argv[i + 1]) password = argv[++i]!;
    else if (a === '--data' && argv[i + 1]) dataDir = argv[++i]!;
    else if (a === '--conflict' && argv[i + 1]) {
      const c = argv[++i]!.toLowerCase();
      if (c === 'merge' || c === 'overwrite' || c === 'skip') conflictStrategy = c;
    } else if (a === '--dry-run') dryRun = true;
    else if (a === '--no-transcripts') includeTranscripts = false;
    else if (a === '--no-attachments') includeAttachments = false;
    else if (a === '--include-usage') includeUsage = true;
    else if (a === '--activate-automations') pauseImportedAutomations = false;
    else if (a === '--preserve-primary-password') preservePrimaryPassword = true;
    else if (a === '--include-devices') includeDevices = true;
    else if (a === '--rewrite-docker-host') rewriteDockerInternalHost = true;
    else if (a === '--help' || a === '-h') {
      console.log(
        [
          'Usage: rokbot-host migrate-legacy (--from <path> | --from-url <url> --password <pw> [--username <user>]) [options]',
          '',
          'Source options:',
          '  --from <path>                Legacy data directory, backup.py directory, .tgz/.tar.gz/.zip archive, or bundle JSON',
          '  --from-url <url>             Pull online from a running legacy Host (full export or compat fallback)',
          '  --username <user>            Admin username for --from-url (default: auto)',
          '  --password <pw>              Admin password for --from-url',
          '',
          'Target & conflict options:',
          '  --data <dir>                 Target Host data directory (default: ROKBOT_DATA_DIR or ./.data)',
          '  --conflict merge|overwrite|skip  Conflict resolution strategy (default: merge)',
          '  --dry-run                    Parse and print preview summary without writing to target DB',
          '',
          'Data scope & compatibility flags:',
          '  --no-transcripts             Skip importing chat transcript entries',
          '  --no-attachments             Skip copying attachments and assets',
          '  --include-usage              Import historical usage/*.jsonl records (preserves original IDs & timestamps)',
          '  --preserve-primary-password  Copy legacy primary admin scrypt password hash to target primary admin',
          '  --include-devices            Import active non-revoked paired device token hashes',
          '  --rewrite-docker-host        Rewrite http(s)://host.docker.internal:* URLs to 127.0.0.1:* (recommended for host mode)',
          '  --activate-automations       Keep imported automation enabled states (default pauses all imported automations)',
          '',
          'Recommended zero-downtime migration (legacy Docker -> native Host):',
          '  rokbot-host migrate-legacy --from ./legacy-snapshot/data --data /path/to/data \\',
          '    --conflict overwrite --include-usage --preserve-primary-password \\',
          '    --include-devices --rewrite-docker-host',
          '',
          'Full guide: docs/MIGRATION.md',
        ].join('\n'),
      );
      process.exit(0);
    }
  }

  if (!fromPath && !fromUrl) {
    console.error('[rokbot-host] Error: specify --from <archive-or-dir> or --from-url <url> --password <pw>');
    process.exit(1);
  }

  const tempDirs: string[] = [];
  try {
    const bundle = fromUrl
      ? await (async () => {
          const r = await pullFromLegacyHost({
            baseUrl: fromUrl,
            username,
            password,
            includeCredentials: true,
            includeTranscripts,
            includeAttachments,
            includeUsage,
          });
          tempDirs.push(...r.tempDirs);
          return r.bundle;
        })()
      : await (async () => {
          const abs = path.resolve(fromPath);
          const st = fs.statSync(abs);
          if (st.isDirectory()) {
            return parseLegacyDataDirectory(abs, {
              includeTranscripts,
              includeAttachments,
              includeUsage,
              tempDirsToCleanup: tempDirs,
            });
          }
          const r = await parseLegacyArchiveFile(abs, path.basename(abs), {
            includeTranscripts,
            includeAttachments,
            includeUsage,
          });
          tempDirs.push(...r.tempDirs);
          return r.bundle;
        })();

    const preview = buildLegacyMigrationPreview('cli-preview', bundle);
    if (dryRun) {
      console.log(JSON.stringify({ dryRun: true, preview }, null, 2));
      return;
    }

    const server = createHostServer({
      port: 0,
      host: '127.0.0.1',
      dataDir,
    });
    try {
      if (!server.auth.isInitialized()) {
        const pw = process.env.ROKBOT_ADMIN_PASSWORD || newToken().slice(0, 16);
        server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: pw });
        console.log(`[rokbot-host] Initialized admin account: username=admin`);
      }
      const primaryUsername = bundle.users.find((u) => u.isPrimary || u.id === 'default')?.username ?? 'admin';
      const adminUser =
        server.db.getUserByUsername(primaryUsername) ??
        server.db.getUserByUsername('admin') ??
        server.db.getFirstAdminUser();
      if (!adminUser) {
        throw new Error('No admin user found in target database');
      }
      const result = importLegacyHostBundle(
        {
          db: server.db,
          auth: server.auth,
          bus: server.bus,
          router: server.router,
          kernel: server.kernel,
          modelOAuth: server.modelOAuth,
          hotReloadConfig: (scope, changedAgentId) => server.hotReloadConfig(scope, changedAgentId),
          boxManager: server.boxManager,
          scheduler: server.scheduler,
          connectors: server.connectors,
          cuaRelay: server.cuaRelay,
          attachments: server.attachments,
        },
        adminUser.id,
        bundle,
        {
          conflictStrategy,
          pauseImportedAutomations,
          preservePrimaryPassword,
          includeDevices,
          rewriteDockerInternalHost,
        },
      );

      // Compile imported canvases that have source_tsx but empty html
      const pendingCanvases = server.db.db
        .prepare(
          "SELECT id, title, source_tsx, html FROM canvases WHERE source_tsx IS NOT NULL AND TRIM(source_tsx) != '' AND (html IS NULL OR TRIM(html) = '')",
        )
        .all() as Array<{ id: string; title: string; source_tsx: string; html: string | null }>;
      let canvasesCompiled = 0;
      const canvasCompileErrors: string[] = [];
      const updateCanvasHtml = server.db.db.prepare('UPDATE canvases SET html = ? WHERE id = ?');
      for (const c of pendingCanvases) {
        try {
          const compiled = await compileCanvasTsx(c.source_tsx, c.title || 'Canvas');
          if (compiled?.html) {
            updateCanvasHtml.run(compiled.html, c.id);
            canvasesCompiled += 1;
          }
        } catch (err) {
          const msg = `Canvas ${c.id} (${c.title}) 编译失败: ${err instanceof Error ? err.message : String(err)}`;
          canvasCompileErrors.push(msg);
          result.warnings.push(msg);
        }
      }

      console.log(
        JSON.stringify(
          {
            ok: true,
            preview: { sourceKind: preview.sourceKind, counts: preview.counts },
            result,
            canvasesCompiled,
            ...(canvasCompileErrors.length > 0 ? { canvasCompileErrors } : {}),
          },
          null,
          2,
        ),
      );
    } finally {
      await server.stop().catch(() => {});
    }
  } finally {
    for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
  }
}

async function waitForHandoffPid(): Promise<void> {
  const raw = process.env.ROKBOT_HANDOFF_WAIT_PID;
  const oldPid = raw ? Number.parseInt(raw, 10) : 0;
  if (!Number.isFinite(oldPid) || oldPid <= 0 || oldPid === process.pid) return;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      process.kill(oldPid, 0);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ESRCH') return;
      return;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function main() {
  const cmd = process.argv[2];
  if (cmd === 'migrate-legacy') {
    await runMigrateLegacyCli(process.argv.slice(3));
    return;
  }
  if (cmd === 'admin') {
    await runAdminCli(process.argv.slice(3));
    return;
  }
  if (cmd === 'config') {
    await runConfigCli(process.argv.slice(3));
    return;
  }
  if (cmd === 'doctor') {
    await runDoctorCli(process.argv.slice(3));
    return;
  }
  await waitForHandoffPid();
  const opts = parseArgs(process.argv.slice(2));
  let serverRef: ReturnType<typeof createHostServer> | null = null;
  let restartScheduled = false;
  const stopServerBounded = async (timeoutMs = 8_000): Promise<void> => {
    const srv = serverRef;
    if (!srv) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        srv.stop(),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            console.warn(`[rokbot-host] Graceful shutdown exceeded ${timeoutMs}ms; forcing exit.`);
            resolve();
          }, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } catch {
      // ensure handoff / exit continues
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  /** Graceful restart: stop the HTTP server, re-exec the same entry point, exit the current process. */
  const scheduleHostRestart = (nextScriptPath?: string): boolean => {
    if (restartScheduled) return false;
    restartScheduled = true;
    // Give the HTTP response (and audit write) ~350ms to flush before tearing down,
    // mirroring the delay used by applyHostBundle for the self-update restart.
    const timer = setTimeout(() => {
    void (async () => {
      await stopServerBounded();
      const supervised = Boolean(process.env.INVOCATION_ID || process.env.ROKBOT_SUPERVISED === '1' || process.pid === 1);
      if (!supervised) {
        try {
          const nextEntry =
            nextScriptPath && fs.existsSync(nextScriptPath)
              ? [nextScriptPath, ...process.argv.slice(2)]
              : process.argv.slice(1);
          const child = spawn(process.execPath, nextEntry, {
            detached: true,
            stdio: 'inherit',
            cwd: process.cwd(),
            env: { ...process.env, ROKBOT_HANDOFF_WAIT_PID: String(process.pid) },
          });
          if (child.pid) writePidFileIfConfigured(child.pid);
          child.unref();
        } catch (err) {
          console.error('[rokbot-host] Failed to spawn Host process on restart:', err);
        }
      }
      process.exit(0);
    })();
    }, 350);
    timer.unref?.();
    return true;
  };

  const server = createHostServer({
    port: opts.port,
    host: opts.host,
    dataDir: opts.dataDir,
    webDistDir: opts.webDistDir,
    boxMode: opts.boxMode,
    hostBoxWorkspaceDir: opts.hostBoxWorkspaceDir,
    hostBoxAllowedRoots: opts.hostBoxAllowedRoots,
    hostBoxFullFs: opts.hostBoxFullFs,
    hostBoxGuiEnabled: opts.hostBoxGuiEnabled,
    hostBoxVncUrl: opts.hostBoxVncUrl,
    hostBoxVncUsername: opts.hostBoxVncUsername,
    hostBoxVncPassword: opts.hostBoxVncPassword,
    forceDemoLlm: opts.demo && !process.env.ROKBOT_DEMO_LLM ? undefined : opts.demo,
    onHostUpdatedRestart: (info) => {
      console.log(`[rokbot-host] Seamless self-update applied (v${info.previousVersion ?? '?'} -> v${info.version}), restarting…`);
      scheduleHostRestart(info.activeScriptPath);
    },
    onHostRestartRequest: () => {
      console.log('[rokbot-host] Restart requested from admin UI; restarting…');
      scheduleHostRestart();
    },
  });
  serverRef = server;

  if (opts.autoInit && !server.auth.isInitialized()) {
    const pw = opts.adminPassword || newToken().slice(0, 16);
    const admin = server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: pw });
    const source = opts.adminPassword
      ? 'configured via ROKBOT_ADMIN_PASSWORD/--admin-password'
      : 'auto-generated (reset with "rokbot admin reset")';
    console.log(`[rokbot-host] Initialized admin account: username=${admin.username} password=[REDACTED] (${source})`);
  }

  await server.start(true);
  writePidFileIfConfigured(process.pid);
  installModelRejectionGuard();

  const adminUser = server.db.getFirstAdminUser();
  const publicUrl = (process.env.ROKBOT_PUBLIC_URL?.trim() || server.url).replace(/\/+$/, '');
  console.log(`[rokbot-host] Listening on ${server.url} (public=${publicUrl}, data=${server.db.dataDir})`);
  console.log(`[rokbot-host] Web UI: ${publicUrl}/web/ | Admin Console: ${publicUrl}/admin/`);
  console.log(
    `[rokbot-host] Demo LLM: ${server.router.isDemoForced() || !server.router.hasRealConfiguredKey() ? 'ON' : 'OFF'}`,
  );
  const boxMode = server.boxManager.getMode();
  if (boxMode === 'none') {
    console.log('[rokbot-host] Box Mode: none (Cloud Computer disabled)');
  } else if (boxMode === 'host') {
    const cfg = server.boxManager.getConfig();
    console.log(
      `[rokbot-host] Box Mode: host (deployment machine) workspace=${cfg.hostWorkspaceDir} fullFs=${cfg.hostFullFs} gui=${cfg.hostGuiEnabled} vnc=${cfg.hostVncUrl || 'disabled'}${cfg.hostVncUrl && cfg.hostVncPassword ? ' (auto-auth)' : ''}`,
    );
  } else if (boxMode === 'local') {
    const boxEndpoint = server.boxManager.getDefaultEndpoint();
    if (boxEndpoint) {
      const desktopVnc = server.boxManager.getRemoteVncOrigin('desktop') ?? boxEndpoint.vncBaseUrl ?? 'disabled';
      console.log(
        `[rokbot-host] Box Mode: local exec=${boxEndpoint.execBaseUrl} window=${boxEndpoint.windowBaseUrl} vnc=${desktopVnc}`,
      );
    } else {
      console.log('[rokbot-host] Box Mode: local (unconfigured — set ROKBOT_BOX_EXEC_URL or switch to host/none)');
    }
  } else {
    const boxEndpoint = server.boxManager.getDefaultEndpoint();
    if (boxEndpoint) {
      const desktopVnc = server.boxManager.getRemoteVncOrigin('desktop') ?? boxEndpoint.vncBaseUrl ?? 'disabled';
      console.log(
        `[rokbot-host] Box Mode: remote exec=${boxEndpoint.execBaseUrl} window=${boxEndpoint.windowBaseUrl} vnc=${desktopVnc}`,
      );
    } else {
      console.log('[rokbot-host] Box Mode: remote (unconfigured — set ROKBOT_BOX_EXEC_URL or switch to host/none)');
    }
  }
  if (adminUser) {
    console.log(`[rokbot-host] Account sign-in ready for @${adminUser.username}`);
  } else {
    const setupToken = server.auth.getOrCreateSetupToken();
    console.log('');
    console.log('============================================================');
    console.log('  RokBot Host First-Run Setup Required');
    console.log(`  Setup Token:  ${setupToken}`);
    console.log(`  WebUI Setup:  ${publicUrl}/admin/#/setup?token=${setupToken}`);
    console.log(`  Remote Admin: ${publicUrl}/admin/ (setup token required)`);
    console.log('  CLI Setup:    rokbot admin  |  rokbot config');
    console.log('============================================================');
    console.log('');
  }

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    await stopServerBounded();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

if (isMainThread) {
  main().catch((err) => {
    console.error('[rokbot-host] Fatal error:', err);
    process.exit(1);
  });
}
