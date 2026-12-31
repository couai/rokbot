import type { ToolExecutionResult, ToolExecOpts, ToolRunnerAccess } from './types.js';

export const MIN_ACP_TIMEOUT_MS = 5_000;
export const MAX_ACP_TIMEOUT_MS = 3_600_000;

export const ACP_KERNEL_TOOL_NAMES = new Set([
  'acp_list_agents',
  'acp_run',
  'acp_send',
  'acp_status',
  'acp_cancel',
]);

type ParsedTimeoutMs = { ok: true; value: number | undefined } | { ok: false; error: string };

/** Validate optional ACP timeoutMs and clamp finite positive durations to [5_000, 3_600_000] ms. */
function parseAcpTimeoutMs(raw: unknown): ParsedTimeoutMs {
  if (raw === undefined) {
    return { ok: true, value: undefined };
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return {
      ok: false,
      error: `timeoutMs must be a finite positive number in milliseconds (clamped to ${MIN_ACP_TIMEOUT_MS}..${MAX_ACP_TIMEOUT_MS})`,
    };
  }
  return {
    ok: true,
    value: Math.max(MIN_ACP_TIMEOUT_MS, Math.min(MAX_ACP_TIMEOUT_MS, Math.floor(raw))),
  };
}

export async function execAcpTool(
  runner: ToolRunnerAccess,
  agentId: string,
  userId: string,
  convId: string,
  toolName: string,
  args: Record<string, unknown>,
  opts?: ToolExecOpts,
): Promise<ToolExecutionResult | null> {
  if (!ACP_KERNEL_TOOL_NAMES.has(toolName)) return null;
  const acp = runner.getHooks().acpRunner;
  if (!acp) {
    return {
      output: { ok: false, error: 'Kernel ACP runtime is not available on this Host.' },
      isError: true,
    };
  }

  try {
    if (toolName === 'acp_list_agents') {
      const list = acp.listAgents({ userId, agentId });
      return { output: { ok: true, ...list } };
    }

    if (toolName === 'acp_run') {
      const profileId = String(args.profileId ?? args.agent ?? '').trim();
      const prompt = String(args.prompt ?? '').trim();
      if (!profileId) {
        return { output: { ok: false, error: 'profileId is required' }, isError: true };
      }
      if (!prompt) {
        return { output: { ok: false, error: 'prompt is required' }, isError: true };
      }
      const parsedTimeout = parseAcpTimeoutMs(args.timeoutMs);
      if (!parsedTimeout.ok) {
        return { output: { ok: false, error: parsedTimeout.error }, isError: true };
      }
      const timeoutMs = parsedTimeout.value;
      const images = Array.isArray(args.images) ? args.images.map(String).filter(Boolean) : undefined;
      const resourceLinks = Array.isArray(args.resourceLinks)
        ? args.resourceLinks
            .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object' && typeof (r as Record<string, unknown>).uri === 'string'))
            .map((r) => ({
              uri: String(r.uri),
              ...(typeof r.name === 'string' ? { name: r.name } : {}),
              ...(typeof r.mimeType === 'string' ? { mimeType: r.mimeType } : {}),
            }))
        : undefined;
      const run = await acp.run({
        agentId,
        conversationAgentId: convId,
        userId,
        profileId,
        prompt,
        cwd: typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : undefined,
        mode: typeof args.mode === 'string' && args.mode.trim() ? args.mode.trim() : undefined,
        model: typeof args.model === 'string' && args.model.trim() ? args.model.trim() : undefined,
        timeoutMs,
        background: args.background === true,
        sessionId: typeof args.sessionId === 'string' && args.sessionId.trim() ? args.sessionId.trim() : undefined,
        ...(images && images.length > 0 ? { images } : {}),
        ...(resourceLinks && resourceLinks.length > 0 ? { resourceLinks } : {}),
        automationRun: opts?.automationRun,
        approvalExpiredFallback: opts?.approvalExpiredFallback,
        requestId: opts?.requestId,
        signal: opts?.signal,
      });
      return {
        output: {
          ok: run.status !== 'failed',
          run,
        },
        ...(run.status === 'failed' ? { isError: true } : {}),
      };
    }

    if (toolName === 'acp_send') {
      const runId = String(args.runId ?? '').trim();
      const prompt = String(args.prompt ?? '').trim();
      if (!runId) {
        return { output: { ok: false, error: 'runId is required' }, isError: true };
      }
      if (!prompt) {
        return { output: { ok: false, error: 'prompt is required' }, isError: true };
      }
      const parsedTimeout = parseAcpTimeoutMs(args.timeoutMs);
      if (!parsedTimeout.ok) {
        return { output: { ok: false, error: parsedTimeout.error }, isError: true };
      }
      const timeoutMs = parsedTimeout.value;
      const images = Array.isArray(args.images) ? args.images.map(String).filter(Boolean) : undefined;
      const resourceLinks = Array.isArray(args.resourceLinks)
        ? args.resourceLinks
            .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object' && typeof (r as Record<string, unknown>).uri === 'string'))
            .map((r) => ({
              uri: String(r.uri),
              ...(typeof r.name === 'string' ? { name: r.name } : {}),
              ...(typeof r.mimeType === 'string' ? { mimeType: r.mimeType } : {}),
            }))
        : undefined;
      const run = await acp.send({
        runId,
        agentId,
        userId,
        prompt,
        mode: typeof args.mode === 'string' && args.mode.trim() ? args.mode.trim() : undefined,
        model: typeof args.model === 'string' && args.model.trim() ? args.model.trim() : undefined,
        timeoutMs,
        ...(images && images.length > 0 ? { images } : {}),
        ...(resourceLinks && resourceLinks.length > 0 ? { resourceLinks } : {}),
        automationRun: opts?.automationRun,
        approvalExpiredFallback: opts?.approvalExpiredFallback,
        requestId: opts?.requestId,
        signal: opts?.signal,
      });
      return {
        output: {
          ok: run.status !== 'failed',
          run,
        },
        ...(run.status === 'failed' ? { isError: true } : {}),
      };
    }

    if (toolName === 'acp_status') {
      const runId = typeof args.runId === 'string' && args.runId.trim() ? args.runId.trim() : undefined;
      const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? args.limit : undefined;
      const res = acp.status({ runId, agentId, userId, limit });
      return { output: { ok: true, ...res } };
    }

    if (toolName === 'acp_cancel') {
      const runId = String(args.runId ?? '').trim();
      if (!runId) {
        return { output: { ok: false, error: 'runId is required' }, isError: true };
      }
      const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : undefined;
      const res = acp.cancel({ runId, agentId, userId, reason });
      return { output: res };
    }
  } catch (err) {
    return {
      output: { ok: false, error: err instanceof Error ? err.message : String(err) },
      isError: true,
    };
  }
  return null;
}
