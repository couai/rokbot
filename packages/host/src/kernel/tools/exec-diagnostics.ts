import {
  authorizeDiagnosticToolCall,
  buildBotIsolatedUsageDiagnostic,
  isDiagnosticToolName,
} from '../diagnostics/grants.js';
import { listDiagnosticAlerts } from '../diagnostics/alerts.js';
import { getPluginAndConnectorHealth } from '../diagnostics/health-errors.js';
import { listDiagnosticReports } from '../diagnostics/reports.js';
import { queryTurnDiagnostics } from '../diagnostics/turn-telemetry.js';
import type { ToolExecutionResult, ToolExecOpts, ToolRunnerAccess } from './types.js';

export async function execDiagnosticsTool(
  runner: ToolRunnerAccess,
  agentId: string,
  userId: string,
  _convId: string,
  toolName: string,
  args: Record<string, unknown>,
  opts?: ToolExecOpts,
): Promise<ToolExecutionResult | null> {
  if (!isDiagnosticToolName(toolName)) {
    return null;
  }

  // Server-side permission enforcement: checks active non-expired/non-revoked grant,
  // cross-bot, cross-user, and cross-scenario isolation, and records security audit.
  const decision = authorizeDiagnosticToolCall(runner.db, {
    agentId,
    userId,
    toolName,
    activeScenario: opts?.scenario ?? null,
    requestedScenario: typeof args.scenario === 'string' ? args.scenario : null,
    requestedAgentId: typeof args.agentId === 'string' ? args.agentId : null,
    requestedUserId: typeof args.userId === 'string' ? args.userId : null,
    audit: true,
  });

  if (!decision.allowed) {
    return {
      output: {
        ok: false,
        code: decision.code,
        error: decision.reason,
      },
      isError: true,
    };
  }

  if (toolName === 'DiagnoseUsage') {
    const range = typeof args.range === 'string' ? args.range : '7d';
    const timeZone = typeof args.timeZone === 'string' && args.timeZone.trim() ? args.timeZone.trim() : undefined;
    const summary = buildBotIsolatedUsageDiagnostic(runner.db, {
      agentId: decision.scopedAgentId,
      userId: decision.scopedUserId,
      allowedScenarios: decision.effectiveScenarios,
      range,
      timeZone,
    });
    return {
      output: {
        ...summary,
        grant: {
          id: decision.grant.id,
          preset: decision.grant.preset,
          expiresAtMs: decision.grant.expiresAtMs,
        },
      },
    };
  }

  if (toolName === 'DiagnoseLatencyAndCache') {
    const range = typeof args.range === 'string' ? args.range : '7d';
    const nowMs = Date.now();
    const sinceMs =
      range === 'today'
        ? nowMs - 24 * 3600_000
        : range === '30d'
          ? nowMs - 30 * 86_400_000
          : range === 'all'
            ? undefined
            : nowMs - 7 * 86_400_000;
    const limitRaw = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.floor(args.limit) : 25;
    const limit = Math.max(1, Math.min(50, limitRaw));
    const report = queryTurnDiagnostics(runner.db, {
      agentId: decision.scopedAgentId,
      userId: decision.scopedUserId,
      allowedScenarios: decision.effectiveScenarios,
      sinceMs,
      limit,
    });
    return {
      output: {
        ...report,
        isolation: {
          botId: decision.scopedAgentId,
          userId: decision.scopedUserId,
          scenarios: decision.effectiveScenarios ?? 'all_authorized',
          rawDataAccess: false,
        },
        grant: {
          id: decision.grant.id,
          preset: decision.grant.preset,
          expiresAtMs: decision.grant.expiresAtMs,
        },
      },
    };
  }

  if (toolName === 'DiagnoseSystemHealth') {
    const range = typeof args.range === 'string' ? args.range : '7d';
    const nowMs = Date.now();
    const sinceMs =
      range === 'today'
        ? nowMs - 24 * 3600_000
        : range === '30d'
          ? nowMs - 30 * 86_400_000
          : nowMs - 7 * 86_400_000;
    const health = getPluginAndConnectorHealth(runner.db, {
      userId: decision.scopedUserId,
      role: 'member',
      agentId: decision.scopedAgentId,
      allowedScenarios: decision.effectiveScenarios,
      sinceMs,
    });
    const alerts = listDiagnosticAlerts(runner.db, {
      agentId: decision.scopedAgentId,
      userId: decision.scopedUserId,
      includeGlobal: false,
      limit: 20,
    });
    const reports = decision.grant.scopes.includes('reports:read')
      ? listDiagnosticReports(runner.db, {
          agentId: decision.scopedAgentId,
          userId: decision.scopedUserId,
          includeGlobal: false,
          limit: 5,
        }).map((r) => ({
          id: r.id,
          reportType: r.reportType,
          periodKey: r.periodKey,
          hostVersion: r.hostVersion,
          outboundPolicy: r.outboundPolicy,
          outboundDispatched: r.outboundDispatched,
          summary: r.summary,
          createdAtMs: r.createdAtMs,
        }))
      : [];
    return {
      output: {
        ok: true,
        isolation: {
          botId: decision.scopedAgentId,
          userId: decision.scopedUserId,
          scenarios: decision.effectiveScenarios ?? 'all_authorized',
          rawDataAccess: false,
        },
        grant: {
          id: decision.grant.id,
          preset: decision.grant.preset,
          expiresAtMs: decision.grant.expiresAtMs,
        },
        summary: health.summary,
        errorStratification: health.errorStratification,
        plugins: health.items,
        alerts,
        reports,
      },
    };
  }

  return null;
}
