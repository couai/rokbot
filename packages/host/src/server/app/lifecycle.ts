import type { Server } from 'node:http';
import type { TeachRecordingService } from '../../kernel/teach.js';
import { DEFAULT_MAX_RESUME_ATTEMPTS, recoverInterruptedRuns } from '../../kernel/turn-continuity.js';
import type { AgyRemoteEventBridge } from '../../plugins/agy-remote.js';
import type { CodingWorkbenchEventBridge } from '../../plugins/coding-workbench-remote.js';
import type { CompactionArchiveRestoreReport } from '../../storage/db.js';
import { pruneRetentionDataAsync, runCheckpointAndVacuum, runIntegrityCheck } from '../../storage/maintenance.js';
import { buildExternalAdminMediaResolver } from '../admin-media-config.js';
import {
  registerExternalAdminMediaResolver,
  registerExternalOAuthResolver,
  unregisterExternalAdminMediaResolver,
  unregisterExternalOAuthResolver,
} from '../external-services.js';
import type { HttpServices } from './context.js';

interface LifecycleServices extends Pick<HttpServices,
  | 'db' | 'bus' | 'kernel' | 'scheduler' | 'updates' | 'tailcat' | 'connectors'
  | 'modelOAuth' | 'workbenchRuntime' | 'agyRuntime' | 'voice' | 'localExec' | 'boxManager' | 'router'
> {
  readonly httpServer: Server;
  readonly teach: TeachRecordingService;
  readonly agyBridge: AgyRemoteEventBridge;
  readonly workbenchBridge: CodingWorkbenchEventBridge;
}

export class HostLifecycle {
  private readonly oauthResolverToken: symbol;
  private readonly mediaResolverToken: symbol;
  private readonly host: string;
  private readonly requestedPort: number;
  private maintenanceTimer: ReturnType<typeof setInterval> | null = null;
  private readonly recoveryTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly recoveryResumeDelayMs: number;
  private actualPort = 0;

  constructor(
    private readonly services: LifecycleServices,
    opts: { host?: string; port?: number; recoveryResumeDelayMs?: number },
  ) {
    this.host = opts.host ?? '127.0.0.1';
    this.requestedPort = opts.port ?? 18990;
    this.recoveryResumeDelayMs = opts.recoveryResumeDelayMs ?? 1500;
    this.oauthResolverToken = registerExternalOAuthResolver(services.db.dataDir, (accountId, opts) =>
      services.modelOAuth.resolveAccessTokenWithMeta(accountId, opts),
    );
    this.mediaResolverToken = registerExternalAdminMediaResolver(
      services.db.dataDir,
      buildExternalAdminMediaResolver(services.db),
    );
  }

  get port(): number {
    return this.actualPort;
  }

  get url(): string {
    const addr = this.host === '0.0.0.0' || this.host === '::' ? '127.0.0.1' : this.host;
    return `http://${addr}:${this.actualPort}`;
  }

  /** Makes chat history that older auto-compaction checkpoints hid visible again; see HostDatabase. */
  private restoreCompactionArchivedEntries(): void {
    const { db } = this.services;
    let report: CompactionArchiveRestoreReport;
    try {
      report = db.restoreCompactionArchivedEntries();
    } catch (err) {
      console.warn(
        `[rokbot-host] Could not restore entries hidden by old compaction checkpoints: ${(err as Error)?.message ?? err}`,
      );
      return;
    }
    if (report.restoredEntries > 0) {
      console.log(
        `[rokbot-host] Restored ${report.restoredEntries} entries hidden by old compaction checkpoints` +
          (report.keptSupersededEntries > 0 ? ` (${report.keptSupersededEntries} superseded entries left hidden)` : ''),
      );
    }
    if (report.ambiguousAgents.length > 0) {
      console.warn(
        `[rokbot-host] Left ${report.ambiguousAgents.length} conversation(s) untouched: hidden entries below a compaction boundary could not be attributed unambiguously (${report.ambiguousAgents.slice(0, 5).join(', ')}${report.ambiguousAgents.length > 5 ? ', …' : ''})`,
      );
    }
  }

  async start(startScheduler = true): Promise<void> {
    const { db, bus, kernel, httpServer } = this.services;
    const integrity = runIntegrityCheck(db.db);
    if (!integrity.ok) {
      db.recordSecurityAudit({
        eventType: 'db_integrity_check_failed',
        outcome: 'error',
        detail: { messages: integrity.messages },
      });
    }
    this.restoreCompactionArchivedEntries();
    const normalizedContextModes = this.services.router.normalizeLegacyContextModes();
    if (normalizedContextModes > 0) {
      console.log(`[rokbot-host] Marked ${normalizedContextModes} legacy model profile(s) with an explicit context mode (a zero threshold becomes manual)`);
    }
    // Settles approval cards that expired while the Host was down and keeps watching the rest.
    kernel.approvalExpiry.start();
    const maxBindAttempts = process.env.ROKBOT_HANDOFF_WAIT_PID ? 60 : 1;
    let lastBindErr: unknown = null;
    for (let attempt = 0; attempt < maxBindAttempts; attempt++) {
      try {
        await new Promise<void>((resolve, reject) => {
          httpServer.once('error', reject);
          httpServer.listen(this.requestedPort, this.host, () => {
            httpServer.off('error', reject);
            const addr = httpServer.address();
            this.actualPort = typeof addr === 'object' && addr ? addr.port : this.requestedPort;
            resolve();
          });
        });
        lastBindErr = null;
        break;
      } catch (err) {
        lastBindErr = err;
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'EADDRINUSE' && attempt < maxBindAttempts - 1) {
          await new Promise((r) => setTimeout(r, 150));
          continue;
        }
        throw err;
      }
    }
    if (lastBindErr) throw lastBindErr;
    if (startScheduler) {
      recoverInterruptedRuns(db, bus, {
        ledger: kernel.pendingWorkLedger,
        resumeAgent: ({ agentId, userId, prompt, role, resumeAttempts, interruptedEntries }) => {
          // A group resumes with the members that were working. A turn cut off before it had speakers
          // is routed by the mentions in its prompt instead.
          const groupSpeakerIds = interruptedEntries.some((e) => e.kind === 'turn' && !e.speakerIds)
            ? []
            : [...new Set(interruptedEntries.flatMap((e) => e.speakerIds ?? []))];
          const recoveredAtMs = Date.now();
          const trigger = () => {
            if (!db.db.open || kernel.pendingWorkLedger.shuttingDown) return;
            // A pending user admission is a durable obligation. Queue it even if
            // another turn arrived while the recovery timer was outstanding.
            if (this.recoveryResumeDelayMs > 0 && !interruptedEntries.some((e) => e.admitted)) {
              const newerUser = db.db
                .prepare(
                  "SELECT 1 FROM transcript_entries WHERE agent_id = ? AND branched = 0 AND kind = 'message' AND timestamp_ms > ? AND payload_json LIKE '%\"role\":\"user\"%' LIMIT 1",
                )
                .get(agentId, recoveredAtMs);
              if (newerUser || kernel.isAgentBusy(agentId)) {
                kernel.pendingWorkLedger.finishRecovery(interruptedEntries);
                return;
              }
            }
            console.log(
              `[rokbot-host] Resuming interrupted work for agent ${agentId} (attempt ${resumeAttempts}/${DEFAULT_MAX_RESUME_ATTEMPTS})`,
            );
            void kernel.runHiddenTurn(agentId, userId, prompt, {
              role,
              resumeAttempts,
              recoveredEntries: interruptedEntries,
              ...(groupSpeakerIds.length > 0 ? { groupSpeakerIds } : {}),
            }).catch((err) => console.warn(`[rokbot-host] Failed to resume ${agentId}:`, err));
          };
          const maxAttempts = Math.max(0, ...interruptedEntries.map((e) => e.resumeAttempts ?? 0));
          const isFirstAdmittedRecovery =
            interruptedEntries.some((e) => e.admitted) && maxAttempts === 0;
          if (this.recoveryResumeDelayMs <= 0 || isFirstAdmittedRecovery) {
            trigger();
            return;
          }
          const t = setTimeout(() => {
            this.recoveryTimers.delete(t);
            trigger();
          }, this.recoveryResumeDelayMs);
          t.unref?.();
          this.recoveryTimers.add(t);
        },
      });
      kernel.setAutoOnboardingEnabled(true);
      kernel.backgroundWatchdog.start();
      kernel.idleCompaction.start();
      kernel.memoryScheduler.start();
      kernel.diagnosticScheduler.start();
      this.services.scheduler.start();
      kernel.proactive.start();
      this.services.updates.start();
      this.services.agyBridge.start();
    }
    await this.services.tailcat.start(`127.0.0.1:${this.actualPort}`).catch(() => {});
    if (!this.maintenanceTimer) {
      let maintenanceRunning = false;
      this.maintenanceTimer = setInterval(() => {
        if (maintenanceRunning) return;
        maintenanceRunning = true;
        void (async () => {
          try {
            if (!db.db.open) return;
            await pruneRetentionDataAsync(db.db);
            if (db.db.open) {
              runCheckpointAndVacuum(db.db, 256, 'PASSIVE');
            }
          } catch {
            // ignore periodic maintenance failure
          } finally {
            maintenanceRunning = false;
          }
        })();
      }, 30 * 60 * 1000);
      this.maintenanceTimer.unref?.();
    }
  }

  async stop(): Promise<void> {
    const { db, bus, kernel, httpServer } = this.services;
    for (const t of this.recoveryTimers) {
      clearTimeout(t);
    }
    this.recoveryTimers.clear();
    if (this.maintenanceTimer) {
      clearInterval(this.maintenanceTimer);
      this.maintenanceTimer = null;
    }
    kernel.setAutoOnboardingEnabled(false);
    this.services.scheduler.stop();
    kernel.proactive.stop();
    kernel.backgroundWatchdog.stop();
    kernel.memoryScheduler.stop();
    kernel.memoryExtractor.stop();
    kernel.diagnosticScheduler.stop();
    this.services.teach.disposeAll();
    this.services.connectors.close();
    this.services.updates.stop();
    this.services.agyBridge.stop();
    this.services.workbenchBridge.stop();
    await this.services.tailcat.close().catch(() => {});
    this.services.modelOAuth.close();
    unregisterExternalOAuthResolver(db.dataDir, this.oauthResolverToken);
    unregisterExternalAdminMediaResolver(db.dataDir, this.mediaResolverToken);
    this.services.workbenchRuntime.tunnelHub.closeAll();
    this.services.agyRuntime.tunnelHub.closeAll();
    this.services.agyRuntime.tailcatForwarder.closeAll();
    await this.services.workbenchRuntime.localProxy?.stop();
    await this.services.agyRuntime.localProxy.stop();
    await kernel.acpRunner.shutdown().catch(() => {});
    await kernel.stopAll();
    bus.closeAll();
    this.services.voice.closeAll();
    this.services.localExec.closeAll();
    try {
      runCheckpointAndVacuum(db.db);
    } catch {
      // ignore on shutdown
    }
    await new Promise<void>((resolve) => {
      if (!httpServer.listening) {
        resolve();
        return;
      }
      let settled = false;
      let forceCloseTimer: ReturnType<typeof setTimeout> | null = null;
      let hardTimeout: ReturnType<typeof setTimeout> | null = null;
      const done = () => {
        if (settled) return;
        settled = true;
        if (forceCloseTimer) clearTimeout(forceCloseTimer);
        if (hardTimeout) clearTimeout(hardTimeout);
        resolve();
      };
      httpServer.close(done);
      // Drop idle keep-alive sockets (e.g. reverse proxy pools) immediately so
      // seamless self-update restarts cannot deadlock waiting on open sockets.
      httpServer.closeIdleConnections?.();
      forceCloseTimer = setTimeout(() => {
        httpServer.closeAllConnections?.();
      }, 250);
      forceCloseTimer.unref?.();
      hardTimeout = setTimeout(done, 3_000);
      hardTimeout.unref?.();
    });
    this.services.boxManager.releaseAllHostClients();
    db.close();
  }
}
