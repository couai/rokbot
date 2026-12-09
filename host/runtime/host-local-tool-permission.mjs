import { randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { rokbotCardText } from './host-auto-review.mjs';

export const HOST_APPROVAL_PREFIX = 'rokbot-host-approval:';
export const LOCAL_TOOL_PERMISSION_AWAITING_TAB_ID = 'local-tool-permission';
export const LOCAL_TOOL_PERMISSION_TTL_MS = 30 * 60 * 1000;
export const LOCAL_TOOL_PERMISSION_GRANT_TTL_MS = 24 * 60 * 60 * 1000;

const VALID_PERMISSIONS = new Set(['ask', 'always', 'never']);
const UNANSWERED_ENDINGS = { ttl: 'expired', user_redirect: 'interrupted', cancelled: 'interrupted', settings_change: 'expired', session_end: 'expired' };
const USER_DECLINED_REASON = 'The user declined this action on its approval card, so nothing ran. Do not retry it; ask the user what they want to do instead.';
const MAX_GRANTS = 500;

function unansweredReason(cause) {
  const ending = UNANSWERED_ENDINGS[cause] ?? 'expired';
  return `This action did not run: its approval card ${ending === 'interrupted' ? 'was interrupted' : 'expired'} before anyone answered it.`;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value) && typeof value.then !== 'function';
}

function pickPermissionFields(source) {
  if (!isPlainObject(source)) return null;
  const hasAny = source.localToolPermission !== undefined
    || source.localToolPermissionByMachineId !== undefined
    || source.localToolPermissionCeiling !== undefined;
  if (!hasAny) return null;
  return {
    ...(source.localToolPermission !== undefined ? { localToolPermission: source.localToolPermission } : {}),
    ...(isPlainObject(source.localToolPermissionByMachineId)
      ? { localToolPermissionByMachineId: { ...source.localToolPermissionByMachineId } }
      : {}),
    ...(source.localToolPermissionCeiling !== undefined ? { localToolPermissionCeiling: source.localToolPermissionCeiling } : {}),
  };
}

export function capPermission(value, ceiling) {
  const perm = VALID_PERMISSIONS.has(value) ? value : 'ask';
  if (ceiling === 'never') return 'never';
  if (ceiling === 'ask' && perm === 'always') return 'ask';
  return perm;
}

export function resolveMachinePermission(settings, machineId) {
  const byMachine = isPlainObject(settings?.localToolPermissionByMachineId)
    ? settings.localToolPermissionByMachineId
    : null;
  const raw = (machineId && VALID_PERMISSIONS.has(byMachine?.[machineId]))
    ? byMachine[machineId]
    : (VALID_PERMISSIONS.has(settings?.localToolPermission) ? settings.localToolPermission : 'ask');
  const ceiling = VALID_PERMISSIONS.has(settings?.localToolPermissionCeiling)
    ? settings.localToolPermissionCeiling
    : undefined;
  return capPermission(raw, ceiling);
}

function compactText(value, maxLen = 200) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text;
}

export function describeLocalExecAction(frame, { machineLabel } = {}) {
  const label = compactText(machineLabel || 'this computer', 80) || 'this computer';
  const kind = frame?.kind;
  if (kind === 'exec') {
    const msg = frame?.serverMessage ?? {};
    if (msg.shellStreamArgs || msg.shellArgs) {
      const args = msg.shellStreamArgs ?? msg.shellArgs ?? {};
      const command = String(args.command ?? '').trim();
      const shown = compactText(command, 200) || '(empty command)';
      return {
        action: 'run-command',
        target: command,
        command,
        surface: 'host_shell',
        summary: rokbotCardText(`Run on ${label}: ${shown}`).slice(0, 500),
      };
    }
    if (msg.readArgs) {
      const path = String(msg.readArgs.path ?? '').trim();
      return {
        action: 'read-file',
        target: path,
        surface: 'host_shell',
        summary: rokbotCardText(`Read file on ${label}: ${compactText(path, 200) || '(unknown path)'}`).slice(0, 500),
      };
    }
    if (msg.lsArgs) {
      const path = String(msg.lsArgs.path ?? '.').trim() || '.';
      return {
        action: 'list-directory',
        target: path,
        surface: 'host_shell',
        summary: rokbotCardText(`List directory on ${label}: ${compactText(path, 200)}`).slice(0, 500),
      };
    }
    if (msg.grepArgs) {
      const pattern = String(msg.grepArgs.pattern ?? '').trim();
      const path = String(msg.grepArgs.path ?? '').trim();
      const target = path ? `${pattern} in ${path}` : pattern;
      return {
        action: 'search-files',
        target,
        surface: 'host_shell',
        summary: rokbotCardText(`Search files on ${label}: ${compactText(target, 200) || '(query)'}`).slice(0, 500),
      };
    }
    if (msg.globArgs) {
      const pattern = String(msg.globArgs.globPattern ?? msg.globArgs.pattern ?? '').trim();
      const path = String(msg.globArgs.targetDirectory ?? msg.globArgs.path ?? '').trim();
      const target = path ? `${pattern} in ${path}` : pattern;
      return {
        action: 'search-files',
        target,
        surface: 'host_shell',
        summary: rokbotCardText(`Find files on ${label}: ${compactText(target, 200) || '(pattern)'}`).slice(0, 500),
      };
    }
    const writeArgs = msg.writeArgs ?? msg.editArgs ?? msg.deleteArgs;
    if (writeArgs) {
      const path = String(writeArgs.path ?? '').trim();
      return {
        action: 'write-file',
        target: path,
        surface: 'host_shell',
        summary: rokbotCardText(`Modify file on ${label}: ${compactText(path, 200) || '(unknown path)'}`).slice(0, 500),
      };
    }
    return {
      action: 'local-exec',
      target: '',
      surface: 'host_shell',
      summary: rokbotCardText(`Run local action on ${label}`).slice(0, 500),
    };
  }
  if (kind === 'download' || kind === 'file-read-chunk' || kind === 'file-hash') {
    const path = String(frame?.path ?? '').trim();
    return {
      action: 'read-file',
      target: path,
      surface: 'host_shell',
      summary: rokbotCardText(`Copy file from ${label}: ${compactText(path, 200) || '(unknown path)'}`).slice(0, 500),
    };
  }
  if (kind === 'upload' || kind === 'file-write-begin') {
    const path = String(frame?.path ?? '').trim();
    return {
      action: 'write-file',
      target: path,
      surface: 'host_shell',
      summary: rokbotCardText(`Copy file to ${label}: ${compactText(path, 200) || '(unknown path)'}`).slice(0, 500),
    };
  }
  return {
    action: String(kind || 'local-exec'),
    target: '',
    surface: 'host_shell',
    summary: rokbotCardText(`Run local action on ${label}`).slice(0, 500),
  };
}

function normalizeResolution(raw) {
  if (raw === true) return 'approved';
  if (raw === false) return 'denied';
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toLowerCase();
  if (value === 'approved' || value === 'allow' || value === 'allowed') return 'approved';
  if (value === 'always' || value === 'allow_always') return 'always';
  if (value === 'denied' || value === 'deny' || value === 'declined') return 'denied';
  return null;
}

export function startLocalToolPermission(context, originalApi = null, deps = {}) {
  const log = deps.log ?? (message => context?.host?.log?.(message));
  const now = deps.now ?? Date.now;
  const ttlMs = Number(deps.ttlMs) > 0 ? Number(deps.ttlMs) : LOCAL_TOOL_PERMISSION_TTL_MS;
  const grantTtlMs = Number(deps.grantTtlMs) > 0 ? Number(deps.grantTtlMs) : LOCAL_TOOL_PERMISSION_GRANT_TTL_MS;
  const getSettings = deps.getSettings ?? (() => context?.deps?.settings);
  const getAutoReview = deps.getAutoReview ?? (() => context?.deps?.['auto-review']);
  const settingsFilePath = deps.settingsFilePath;

  const epochs = new Map();
  const agentSinks = new Map();
  const pending = new Map();
  const grants = new Map();

  let syncedSettings = null;
  let syncedAtWallMs = 0;
  let syncedFileKey = null;
  let cachedFileKey = null;
  let cachedFileSettings = null;

  function readFileSettings() {
    if (!settingsFilePath) return { settings: null, mtimeMs: 0 };
    try {
      const st = statSync(settingsFilePath);
      const fileKey = `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
      if (fileKey !== cachedFileKey) {
        cachedFileKey = fileKey;
        cachedFileSettings = pickPermissionFields(JSON.parse(readFileSync(settingsFilePath, 'utf8')));
      }
      return { settings: cachedFileSettings, mtimeMs: st.mtimeMs };
    } catch {
      cachedFileKey = null;
      cachedFileSettings = null;
      return { settings: null, mtimeMs: 0 };
    }
  }

  function readSyncGetterSettings() {
    const ext = typeof getSettings === 'function' ? getSettings() : getSettings;
    if (!ext || typeof ext !== 'object') return null;
    for (const method of ['getLocalToolPermissionSettings', 'getHostSettingsSync', 'getSnapshot', 'getSettings', 'getHostSettings']) {
      if (typeof ext[method] !== 'function') continue;
      try {
        const picked = pickPermissionFields(ext[method]());
        if (picked) return picked;
      } catch {}
    }
    return null;
  }

  function readSettings() {
    const fromGetter = readSyncGetterSettings();
    const { settings: fromFile, mtimeMs: fileMtimeMs } = readFileSettings();
    let base = null;
    if (fromFile && syncedSettings) {
      const fileChangedAfterSync = cachedFileKey !== syncedFileKey && fileMtimeMs >= syncedAtWallMs;
      base = fileChangedAfterSync ? fromFile : syncedSettings;
    } else {
      base = syncedSettings ?? fromFile;
    }
    if (!fromGetter) return base ?? {};
    if (!base) return fromGetter;
    return {
      ...base,
      ...fromGetter,
      ...(base.localToolPermissionByMachineId || fromGetter.localToolPermissionByMachineId
        ? {
            localToolPermissionByMachineId: {
              ...(base.localToolPermissionByMachineId ?? {}),
              ...(fromGetter.localToolPermissionByMachineId ?? {}),
            },
          }
        : {}),
    };
  }

  function grantKey(agentId, machineId, action, target) {
    return `${agentId ?? ''}\0${machineId ?? ''}\0${action ?? ''}\0${target ?? ''}`;
  }

  function hasValidGrant(agentId, machineId, action, target) {
    const key = grantKey(agentId, machineId, action, target);
    const entry = grants.get(key);
    if (!entry) return false;
    if (now() >= entry.expiresAtMs) {
      grants.delete(key);
      return false;
    }
    return true;
  }

  function recordGrant(agentId, machineId, action, target) {
    const key = grantKey(agentId, machineId, action, target);
    grants.delete(key);
    grants.set(key, { expiresAtMs: now() + grantTtlMs });
    while (grants.size > MAX_GRANTS) {
      grants.delete(grants.keys().next().value);
    }
  }

  function refreshAwaiting(agentId) {
    const sink = agentSinks.get(agentId);
    if (!sink?.setAwaiting) return;
    const newest = [...pending.values()].filter(card => card.agentId === agentId).at(-1);
    try {
      sink.setAwaiting(
        newest
          ? { tabId: LOCAL_TOOL_PERMISSION_AWAITING_TAB_ID, reason: newest.approval.summary, since: newest.approval.createdAtMs }
          : null,
      );
    } catch (error) {
      log?.(`[local-tool-permission] could not update awaiting state: ${error?.message ?? error}`);
    }
  }

  function finish(card, { status, decision }) {
    if (card.done) return false;
    card.done = true;
    clearTimeout(card.timer);
    card.unsubscribe?.();
    pending.delete(card.requestId);
    getAutoReview()?.approvals?.delete?.(card.requestId);
    refreshAwaiting(card.agentId);
    log?.(`[local-tool-permission] approval card ${status}; agent=${card.agentId}; machine=${card.machineId ?? 'default'}; request=${card.requestId}`);
    card.resolve(decision);
    void Promise.resolve(card.posted)
      .then(entryId => entryId && card.sink?.settleCard?.({ entryId, requestId: card.requestId, status }))
      .catch(error => log?.(`[local-tool-permission] could not update card: ${error?.message ?? error}`));
    return true;
  }

  function expireCard(card, cause) {
    return finish(card, {
      status: 'expired',
      decision: { allowed: false, reason: unansweredReason(cause) },
    });
  }

  function expireWhere(cause, predicate = () => true) {
    for (const card of [...pending.values()]) {
      if (predicate(card)) expireCard(card, cause);
    }
  }

  function effectivePermission(machineId) {
    return resolveMachinePermission(readSettings(), machineId);
  }

  function blockedReason(machineId) {
    if (effectivePermission(machineId) === 'never') {
      return 'Execution on this computer is disabled (Settings → Bot → Execution on Local Computer is set to "Never").';
    }
    return undefined;
  }

  function requiresApproval(machineId) {
    return effectivePermission(machineId) === 'ask';
  }

  const api = {
    ...(originalApi && typeof originalApi === 'object' ? originalApi : {}),
    syncSettings(snapshot) {
      const picked = pickPermissionFields(snapshot);
      if (picked) {
        syncedSettings = picked;
        readFileSettings();
        syncedFileKey = cachedFileKey;
        syncedAtWallMs = Date.now();
      } else if (isPlainObject(snapshot)) {
        syncedSettings = {};
        readFileSettings();
        syncedFileKey = cachedFileKey;
        syncedAtWallMs = Date.now();
      }
      const currentSettings = readSettings();
      const affectedMachines = new Set();
      for (const card of pending.values()) {
        if (card.machineId !== undefined) affectedMachines.add(card.machineId);
      }
      for (const machineId of affectedMachines) {
        const perm = resolveMachinePermission(currentSettings, machineId);
        if (perm !== 'ask') {
          expireWhere('settings_change', card => card.machineId === machineId);
        }
      }
      if (resolveMachinePermission(currentSettings, undefined) !== 'ask') {
        expireWhere('settings_change', card => card.machineId === undefined);
      }
      for (const [key] of [...grants.entries()]) {
        const parts = key.split('\0');
        const machineId = parts[1] || undefined;
        if (resolveMachinePermission(currentSettings, machineId) === 'never') {
          grants.delete(key);
        }
      }
    },
    effectivePermission,
    blockedReason,
    requiresApproval,
    beginTurn(agentId) {
      const next = (epochs.get(agentId) ?? 0) + 1;
      epochs.set(agentId, next);
      expireWhere('user_redirect', card => card.agentId === agentId);
      return next;
    },
    directionEpoch(agentId) {
      return epochs.get(agentId) ?? 0;
    },
    completeScope(_scope) {},
    bindAgent(agentId, sink) {
      if (!agentId || !sink) return;
      agentSinks.set(agentId, sink);
    },
    async authorize(scope, request = {}) {
      const machineId = request.machineId;
      const blocked = blockedReason(machineId);
      if (blocked) return { allowed: false, reason: blocked };
      if (!requiresApproval(machineId)) return { allowed: true };
      if (request.signal?.aborted) {
        return { allowed: false, reason: unansweredReason('cancelled') };
      }
      const agentId = scope?.agentId ?? request.agentId;
      const sink = agentId ? agentSinks.get(agentId) : undefined;
      if (!agentId || typeof sink?.postCard !== 'function') {
        return {
          allowed: false,
          reason: 'This action on your computer requires approval, but no chat session is available to ask. Set Settings → Bot → Execution on Local Computer to "Always allow" or retry from a chat.',
        };
      }
      const action = String(request.action ?? 'local-exec');
      const target = String(request.target ?? request.command ?? '');
      if (hasValidGrant(agentId, machineId, action, target)) {
        return { allowed: true, approvalId: `${HOST_APPROVAL_PREFIX}${randomUUID()}` };
      }

      const requestId = randomUUID();
      const approvalId = `${HOST_APPROVAL_PREFIX}${randomUUID()}`;
      const createdAtMs = now();
      const machineLabel = request.machineLabel || machineId || 'this computer';
      const approval = {
        requestId,
        status: 'pending',
        surface: request.surface ?? 'host_shell',
        summary: rokbotCardText(
          String(request.summary || request.command || `Run ${action} on ${machineLabel}`),
        ).slice(0, 500),
        reason: rokbotCardText(
          String(
            request.reason
            || `Execution on Local Computer is set to "Ask every time" for ${machineLabel}. Confirm before running this action on your computer.`,
          ),
        ).slice(0, 2000),
        ...(request.command ? { command: String(request.command) } : {}),
        ...(request.actionDescription ? { actionDescription: rokbotCardText(String(request.actionDescription)) } : {}),
        createdAtMs,
        expiresAtMs: createdAtMs + ttlMs,
      };

      let resolve;
      const decided = new Promise(r => { resolve = r; });
      const card = {
        requestId,
        agentId,
        machineId,
        action,
        target,
        approval,
        sink,
        resolve,
        done: false,
      };
      card.settle = (rawResolution) => {
        const normalized = normalizeResolution(rawResolution);
        if (!normalized) return false;
        if (normalized === 'always') {
          recordGrant(agentId, machineId, action, target);
        }
        if (normalized === 'denied') {
          return finish(card, { status: 'denied', decision: { allowed: false, reason: USER_DECLINED_REASON } });
        }
        return finish(card, {
          status: normalized === 'always' ? 'always' : 'approved',
          decision: { allowed: true, approvalId },
        });
      };

      pending.set(requestId, card);
      getAutoReview()?.approvals?.add?.(requestId, card);
      card.posted = Promise.resolve().then(() => sink.postCard({ type: 'auto-review-approval', approval }));
      card.posted.then(entryId => {
        card.entryId = entryId;
      }, error => {
        log?.(`[local-tool-permission] could not post card: ${error?.message ?? error}`);
        expireCard(card, 'cancelled');
      });
      card.timer = setTimeout(() => expireCard(card, 'ttl'), ttlMs);
      card.timer.unref?.();
      if (request.signal) {
        const onAbort = () => expireCard(card, 'cancelled');
        request.signal.addEventListener('abort', onAbort, { once: true });
        card.unsubscribe = () => request.signal.removeEventListener('abort', onAbort);
      }
      refreshAwaiting(agentId);
      log?.(`[local-tool-permission] approval card shown; agent=${agentId}; machine=${machineId ?? 'default'}; action=${action}; request=${requestId}`);
      return decided;
    },
    async resolveAsk(args = {}) {
      const requestId = args?.requestId;
      const card = requestId ? pending.get(requestId) : undefined;
      if (card) {
        if (args.agentId !== undefined && card.agentId !== args.agentId) {
          throw new Error('Permission request mismatch');
        }
        if (args.entryId !== undefined && card.entryId !== undefined && card.entryId !== args.entryId) {
          throw new Error('Permission entry mismatch');
        }
        const rawResolution = args.resolution ?? args.decision ?? (args.approved === true ? 'approved' : args.approved === false ? 'denied' : undefined);
        if (!card.settle(rawResolution)) {
          throw new Error('Invalid local tool permission resolution');
        }
        return;
      }
      if (typeof originalApi?.resolveAsk === 'function') {
        return originalApi.resolveAsk(args);
      }
      throw Object.assign(new Error('local-tool-permission/stale'), { failureCode: 'local-tool-permission/stale' });
    },
    async awaitDesktopStandingDecision(args = {}) {
      const blocked = blockedReason(args?.machineId);
      return blocked ? { allowed: false, reason: blocked } : { allowed: true };
    },
    getPendingApprovals() {
      return [...pending.values()].map(card => ({
        requestId: card.requestId,
        agentId: card.agentId,
        machineId: card.machineId,
        action: card.action,
        entryId: card.entryId,
      }));
    },
    stop() {
      expireWhere('session_end');
    },
  };

  context?.onStop?.(() => api.stop());
  return api;
}
