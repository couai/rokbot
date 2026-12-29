import { badRequest, notFound, optBool, optStr, str, strArray } from '../../util/http.js';
import type { RpcCall } from './context.js';

export function sendPrompt({ deps, method, args, auth }: RpcCall): unknown {
  const agentId = str(args, 'agentId', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, agentId);
  const clientNonce = str(args, 'clientNonce', method, { min: 1 });
  const prompt = optStr(args, 'prompt', method) ?? '';
  const attachmentPaths = args.attachmentPaths !== undefined ? strArray(args, 'attachmentPaths', method) : undefined;
  const attachmentNames = args.attachmentNames !== undefined ? strArray(args, 'attachmentNames', method) : undefined;
  const replyTo = optStr(args, 'replyTo', method) ?? optStr(args, 'replyToId', method);
  const directAddressedAcceptance = optBool(args, 'directAddressedAcceptance', method);
  return deps.kernel.sendPrompt({
    agentId,
    userId: auth.user.id,
    clientNonce,
    prompt,
    attachmentPaths,
    attachmentNames,
    replyTo,
    directAddressedAcceptance,
    clearDraft: true,
  });
}

export function promptAcceptanceStatus({ deps, method, args, auth }: RpcCall): unknown {
  const agentId = optStr(args, 'agentId', method);
  if (agentId) deps.auth.assertAgentAccess(auth, agentId);
  const clientNonce = str(args, 'clientNonce', method, { min: 1 });
  const st = deps.kernel.getPromptAcceptanceStatus(clientNonce, auth.user.id, agentId);
  if (!st) throw notFound(`unknown clientNonce: ${clientNonce}`);
  return st;
}

export function interruptAgentRun({ deps, method, args, auth }: RpcCall): unknown {
  const id = str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  return deps.kernel.interruptAgentRun(id);
}

export function getSessionProjection({ deps, method, args, auth }: RpcCall): unknown {
  const agentId = optStr(args, 'agentId', method) ?? optStr(args, 'id', method);
  if (!agentId) throw badRequest(`${method}: args.agentId: must be non-empty string`);
  deps.auth.assertAgentAccess(auth, agentId);
  return { ok: true, projection: deps.kernel.getSessionProjection(agentId) };
}

export function cancelActiveTool({ deps, method, args, auth }: RpcCall): unknown {
  const agentId = optStr(args, 'agentId', method) ?? optStr(args, 'id', method);
  if (!agentId) throw badRequest(`${method}: args.agentId: must be non-empty string`);
  deps.auth.assertAgentAccess(auth, agentId);
  return deps.kernel.cancelActiveTool(agentId);
}

export function stopBackgroundJob({ deps, method, args, auth }: RpcCall): unknown {
  const agentId = optStr(args, 'agentId', method) ?? optStr(args, 'id', method);
  const jobId = str(args, 'jobId', method, { min: 1 });
  if (!agentId) throw badRequest(`${method}: args.agentId: must be non-empty string`);
  deps.auth.assertAgentAccess(auth, agentId);
  return deps.kernel.stopBackgroundJob(agentId, jobId);
}

export async function resolvePlanMode({ deps, method, args, auth }: RpcCall): Promise<unknown> {
  const agentId = optStr(args, 'agentId', method) ?? optStr(args, 'id', method);
  if (!agentId) throw badRequest(`${method}: args.agentId: must be non-empty string`);
  deps.auth.assertAgentAccess(auth, agentId);
  const rawDecision = str(args, 'decision', method, { min: 1 });
  const decision =
    rawDecision === 'approve' || rawDecision === 'reject' || rawDecision === 'exit'
      ? rawDecision
      : null;
  if (!decision) {
    throw badRequest(`${method}: args.decision: must be approve, reject, or exit`);
  }
  const feedback = optStr(args, 'feedback', method) ?? '';
  return await deps.kernel.resolvePlanDecision(agentId, auth.user.id, decision, feedback);
}

export function controlAgentGoal({ deps, method, args, auth }: RpcCall): unknown {
  const agentId = optStr(args, 'agentId', method) ?? optStr(args, 'id', method);
  if (!agentId) throw badRequest(`${method}: args.agentId: must be non-empty string`);
  deps.auth.assertAgentAccess(auth, agentId);
  const rawAction = str(args, 'action', method, { min: 1 });
  const action =
    rawAction === 'pause' || rawAction === 'resume' || rawAction === 'clear'
      ? rawAction
      : null;
  if (!action) {
    throw badRequest(`${method}: args.action: must be pause, resume, or clear`);
  }
  return deps.kernel.controlGoal(agentId, action);
}

export function kickstartAgent({ deps, method, args, auth }: RpcCall): unknown {
  const id = optStr(args, 'id', method) ?? optStr(args, 'agentId', method);
  if (!id) throw badRequest(`${method}: args.id: must be non-empty string`);
  deps.auth.assertAgentAccess(auth, id);
  return deps.kernel.scheduleOnboarding(id, auth.user.id, { force: true });
}

export function getSubagents({ deps, method, args, auth }: RpcCall): unknown {
  const id = str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  return { items: deps.kernel.listSubagents(id) };
}

export function stopSubagent({ deps, method, args, auth }: RpcCall): unknown {
  const agentId = optStr(args, 'agentId', method) ?? optStr(args, 'id', method);
  const subagentId = str(args, 'subagentId', method, { min: 1 });
  if (!agentId) throw badRequest(`${method}: args.agentId: must be non-empty string`);
  deps.auth.assertAgentAccess(auth, agentId);
  const reason = optStr(args, 'reason', method) ?? 'Stopped by user';
  const stopped = deps.kernel.stopSubagent(subagentId, reason, agentId);
  return { ok: true, stopped };
}
