import { upsertVaultSecret } from '../../storage/vault.js';
import { badRequest, notFound, optStr, str } from '../../util/http.js';
import type { RpcCall } from './context.js';

export async function resolveAutoReviewApproval({ deps, method, args, auth }: RpcCall): Promise<unknown> {
  const agentId = str(args, 'agentId', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, agentId);
  const entryId = str(args, 'entryId', method, { min: 1 });
  const rawVal =
    typeof args.decision === 'string' && args.decision.trim()
      ? args.decision.trim()
      : typeof args.resolution === 'string' && args.resolution.trim()
        ? args.resolution.trim()
        : '';
  const decision =
    rawVal === 'approved' || rawVal === 'allowed' || rawVal === 'allow-once' || rawVal === 'allow'
      ? 'allow'
      : rawVal === 'denied' || rawVal === 'skipped' || rawVal === 'never' || rawVal === 'deny'
        ? 'deny'
        : rawVal === 'always' || rawVal === 'always_this_bot' || rawVal === 'always_all_team_bots'
          ? 'always'
          : '';
  if (!decision) {
    throw badRequest(`${method}: args.decision: must be allow|deny|always`);
  }
  await deps.kernel.resolveApproval({ agentId, entryId, decision });
  return null;
}

export async function resolvePermission({ deps, method, args, auth }: RpcCall): Promise<unknown> {
  const agentId = str(args, 'agentId', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, agentId);
  const entryId = str(args, 'entryId', method, { min: 1 });
  const rawVal =
    typeof args.decision === 'string' && args.decision.trim()
      ? args.decision.trim()
      : typeof args.resolution === 'string' && args.resolution.trim()
        ? args.resolution.trim()
        : '';
  const decision =
    rawVal === 'allow-once' || rawVal === 'approved' || rawVal === 'allowed'
      ? 'allow-once'
      : rawVal === 'allow'
        ? 'allow'
        : rawVal === 'denied' || rawVal === 'skipped' || rawVal === 'never' || rawVal === 'deny'
          ? 'deny'
          : rawVal === 'always' || rawVal === 'always_this_bot' || rawVal === 'always_all_team_bots'
            ? 'always'
            : '';
  if (!decision) {
    throw badRequest(`${method}: args.decision: must be allow-once|deny|always`);
  }
  await deps.kernel.resolveApproval({
    agentId,
    entryId,
    decision,
  });
  return null;
}

export async function resolveApproval({ deps, method, args, auth }: RpcCall): Promise<unknown> {
  const agentId = str(args, 'agentId', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, agentId);
  const entryId = str(args, 'entryId', method, { min: 1 });
  const decision = str(args, 'decision', method, { min: 1 });
  if (!['allow', 'allow-once', 'deny', 'always'].includes(decision)) {
    throw badRequest(`${method}: args.decision: must be allow|allow-once|deny|always`);
  }
  await deps.kernel.resolveApproval({
    agentId,
    entryId,
    decision: decision as 'allow' | 'allow-once' | 'deny' | 'always',
  });
  return null;
}

export function submitUserForm({ deps, method, args, auth }: RpcCall): unknown {
  const agentId = str(args, 'agentId', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, agentId);
  const entryId = str(args, 'entryId', method, { min: 1 });
  const values =
    args.values && typeof args.values === 'object' && !Array.isArray(args.values)
      ? (args.values as Record<string, unknown>)
      : {};
  deps.kernel.submitUserForm(agentId, entryId, values);
  return null;
}

export function dismissUserForm({ deps, method, args, auth }: RpcCall): unknown {
  const agentId = str(args, 'agentId', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, agentId);
  const entryId = str(args, 'entryId', method, { min: 1 });
  deps.kernel.dismissUserForm(agentId, entryId);
  return null;
}

export function respondToWidget({ deps, method, args, auth }: RpcCall): unknown {
  const agentId = str(args, 'agentId', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, agentId);
  const entryId = str(args, 'entryId', method, { min: 1 });
  deps.kernel.respondToWidget(agentId, entryId, args.value ?? null);
  return null;
}

export function dismissWidget({ deps, method, args, auth }: RpcCall): unknown {
  const agentId = str(args, 'agentId', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, agentId);
  const entryId = str(args, 'entryId', method, { min: 1 });
  deps.kernel.dismissWidget(agentId, entryId);
  return null;
}

export function getPendingCards({ deps, method, args, auth }: RpcCall): unknown {
  const agentId = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, agentId);
  const targetKind = method === 'getPendingForms' ? 'user-form' : 'widget';
  const tail = deps.db.getTranscriptTail(agentId, undefined, 200).entries;
  const pending = tail.filter((e) => {
    if (e.kind !== 'send-message') return false;
    const sm = e as {
      message?: { type?: string };
      formResolution?: unknown;
      respondedValue?: unknown;
      widgetDismissed?: boolean;
    };
    return (
      sm.message?.type === targetKind &&
      sm.formResolution == null &&
      sm.respondedValue == null &&
      !sm.widgetDismissed
    );
  });
  return { ok: true, items: pending };
}

export function storeSecret({ deps, method, args, auth }: RpcCall): unknown {
  const agentId = optStr(args, 'agentId', method);
  if (agentId) deps.auth.assertAgentAccess(auth, agentId);
  const entryId = optStr(args, 'entryId', method);
  const value = str(args, 'value', method);
  const secretName = optStr(args, 'name', method) ?? (entryId ? `credential-${entryId.slice(0, 8)}` : 'credential');
  upsertVaultSecret(deps.db, {
    userId: auth.user.id,
    name: secretName,
    value,
    scope: agentId ? 'agent' : 'global',
    agentId: agentId ?? null,
    envVarName: optStr(args, 'envVarName', method) ?? null,
  });
  if (agentId && entryId) {
    const entry = deps.db.getTranscriptEntry(agentId, entryId);
    if (!entry || entry.kind !== 'send-message') throw notFound(`entry not found: ${entryId}`);
    const updated = deps.db.updateTranscriptEntry(agentId, {
      ...entry,
      credentialResolution: { status: 'submitted', hasValue: value.length > 0, submittedAtMs: Date.now() },
    });
    deps.bus.publish('transcript', { type: 'updated', agentId, entry: updated }, { ownerUserId: auth.user.id, agentId });
  }
  return null;
}
