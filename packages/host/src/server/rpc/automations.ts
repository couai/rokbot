import { AUTOMATION_UNATTENDED_POLICIES, isValidCron, type AutomationScheduler, type AutomationUnattendedPolicy } from '../../kernel/scheduler.js';
import { normalizeExtraAllowedTools } from '../../kernel/tools/role-policy.js';
import { badRequest, forbidden, notFound, optBool, optStr, str, type Args } from '../../util/http.js';
import type { RpcCall } from './context.js';

function parseRpcUnattendedPolicy(
  auto: Args,
  scope: string,
  role: 'admin' | 'member',
): AutomationUnattendedPolicy | undefined {
  const raw = optStr(auto, 'unattendedPolicy', scope);
  if (raw === undefined) return undefined;
  if (!AUTOMATION_UNATTENDED_POLICIES.includes(raw as AutomationUnattendedPolicy)) {
    throw badRequest(`${scope}.unattendedPolicy: must be ask|allow-read-only|allow-all|skip`);
  }
  if (raw === 'allow-all' && role !== 'admin') {
    throw forbidden('admin permission required for unattendedPolicy=allow-all');
  }
  return raw as AutomationUnattendedPolicy;
}

function parseRpcExtraAllowedTools(
  auto: Args,
  scope: string,
  role: 'admin' | 'member',
): string[] | undefined {
  const raw = auto.extraAllowedTools;
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    throw badRequest(`${scope}.extraAllowedTools: must be an array of tool names`);
  }
  const normalized = normalizeExtraAllowedTools(raw);
  if (normalized.length > 0 && role !== 'admin') {
    throw forbidden('admin permission required for extraAllowedTools');
  }
  return normalized;
}

type AutomationCall = RpcCall<{ scheduler: AutomationScheduler }>;

export function getAgentAutomations({ deps, method, args, auth }: AutomationCall): unknown {
  const id = str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  return deps.scheduler.listForAgent(id, { includePlugin: args.includePlugin === true });
}

export function listAllAutomations({ deps, args, auth }: AutomationCall): unknown {
  return deps.scheduler.listAll(auth.user.id, { includePlugin: args.includePlugin === true });
}

export function createAgentAutomation({ deps, method, args, auth }: AutomationCall): unknown {
  const id = str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  const hasNested = Boolean(args.automation && typeof args.automation === 'object' && !Array.isArray(args.automation));
  const auto = hasNested ? (args.automation as Args) : args;
  const scope = hasNested ? `${method}.automation` : method;
  const rawSchedule = auto.schedule && typeof auto.schedule === 'object' && !Array.isArray(auto.schedule)
    ? (auto.schedule as Args)
    : undefined;
  const rawTrigger =
    optStr(auto, 'triggerType', scope) ??
    (rawSchedule ? optStr(rawSchedule, 'kind', `${scope}.schedule`) : undefined);
  if (rawTrigger !== undefined && rawTrigger !== 'cron' && rawTrigger !== 'webhook' && rawTrigger !== 'event' && rawTrigger !== 'manual') {
    throw badRequest(`${scope}.triggerType: must be cron|webhook|event|manual`);
  }
  const triggerType = (rawTrigger ?? 'cron') as 'cron' | 'webhook' | 'event' | 'manual';
  const name = str(auto, 'name', scope, { min: 1 });
  const timeZone = optStr(auto, 'timeZone', scope) ?? (rawSchedule ? optStr(rawSchedule, 'timeZone', `${scope}.schedule`) : undefined);
  const cron =
    triggerType !== 'cron'
      ? ''
      : (optStr(auto, 'cron', scope) ??
          (rawSchedule ? optStr(rawSchedule, 'cron', `${scope}.schedule`) : undefined) ??
          '').trim();
  if (triggerType === 'cron' && (!cron || !isValidCron(cron))) {
    throw badRequest(`${method}: invalid cron expression`);
  }
  const prompt = str(auto, 'prompt', scope, { min: 1 });
  const enabled = optBool(auto, 'enabled', scope);
  const unattendedPolicy = parseRpcUnattendedPolicy(auto, scope, auth.user.role);
  const extraAllowedTools = parseRpcExtraAllowedTools(auto, scope, auth.user.role);
  return deps.scheduler.createAutomation(id, {
    name,
    triggerType,
    cron,
    timeZone,
    ...(auto.scheduleMeta && typeof auto.scheduleMeta === 'object' && !Array.isArray(auto.scheduleMeta)
      ? { scheduleMeta: auto.scheduleMeta as Record<string, unknown> }
      : {}),
    triggerPresentation: optStr(auto, 'triggerPresentation', scope),
    triggerDescription: optStr(auto, 'triggerDescription', scope),
    ...(auto.eventTrigger && typeof auto.eventTrigger === 'object' && !Array.isArray(auto.eventTrigger)
      ? { eventTrigger: auto.eventTrigger as Record<string, unknown> }
      : {}),
    deliveryTarget: optStr(auto, 'deliveryTarget', scope),
    unattendedPolicy,
    extraAllowedTools,
    prompt,
    enabled,
  });
}

export function updateAgentAutomation({ deps, method, args, auth }: AutomationCall): unknown {
  const id = str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  const hasNested = Boolean(args.automation && typeof args.automation === 'object' && !Array.isArray(args.automation));
  const auto = hasNested ? (args.automation as Args) : args;
  const scope = hasNested ? `${method}.automation` : method;
  const automationId = hasNested
    ? (optStr(auto, 'id', scope) ?? optStr(args, 'automationId', method))
    : optStr(args, 'automationId', method);
  if (!automationId) throw badRequest(`${method}: missing automation id`);
  const rawSchedule = auto.schedule && typeof auto.schedule === 'object' && !Array.isArray(auto.schedule)
    ? (auto.schedule as Args)
    : undefined;
  const rawTrigger =
    optStr(auto, 'triggerType', scope) ??
    (rawSchedule ? optStr(rawSchedule, 'kind', `${scope}.schedule`) : undefined);
  if (rawTrigger !== undefined && rawTrigger !== 'cron' && rawTrigger !== 'webhook' && rawTrigger !== 'event' && rawTrigger !== 'manual') {
    throw badRequest(`${scope}.triggerType: must be cron|webhook|event|manual`);
  }
  const triggerType = rawTrigger as 'cron' | 'webhook' | 'event' | 'manual' | undefined;
  const timeZone = optStr(auto, 'timeZone', scope) ?? (rawSchedule ? optStr(rawSchedule, 'timeZone', `${scope}.schedule`) : undefined);
  const cron =
    optStr(auto, 'cron', scope) ??
    (rawSchedule ? optStr(rawSchedule, 'cron', `${scope}.schedule`) : undefined);
  if ((triggerType === undefined || triggerType === 'cron') && cron !== undefined && cron.trim().length > 0 && !isValidCron(cron)) {
    throw badRequest(`${method}: invalid cron expression`);
  }
  const unattendedPolicy = parseRpcUnattendedPolicy(auto, scope, auth.user.role);
  const extraAllowedTools = parseRpcExtraAllowedTools(auto, scope, auth.user.role);
  const updated = deps.scheduler.updateAutomation(id, automationId, {
    name: optStr(auto, 'name', scope),
    triggerType,
    cron,
    timeZone,
    ...(auto.scheduleMeta && typeof auto.scheduleMeta === 'object' && !Array.isArray(auto.scheduleMeta)
      ? { scheduleMeta: auto.scheduleMeta as Record<string, unknown> }
      : {}),
    triggerPresentation: optStr(auto, 'triggerPresentation', scope),
    triggerDescription: optStr(auto, 'triggerDescription', scope),
    ...(auto.eventTrigger && typeof auto.eventTrigger === 'object' && !Array.isArray(auto.eventTrigger)
      ? { eventTrigger: auto.eventTrigger as Record<string, unknown> }
      : {}),
    deliveryTarget: optStr(auto, 'deliveryTarget', scope),
    unattendedPolicy,
    extraAllowedTools,
    prompt: optStr(auto, 'prompt', scope),
    enabled: optBool(auto, 'enabled', scope),
  });
  if (!updated) throw notFound(`automation not found: ${automationId}`);
  return updated;
}

export function deleteAgentAutomation({ deps, method, args, auth }: AutomationCall): unknown {
  const id = str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  const automationId = str(args, 'automationId', method, { min: 1 });
  deps.scheduler.deleteAutomation(id, automationId);
  return null;
}

export function setAgentAutomationEnabled({ deps, method, args, auth }: AutomationCall): unknown {
  const id = str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  const automationId = str(args, 'automationId', method, { min: 1 });
  const enabled = optBool(args, 'enabled', method);
  if (enabled === undefined) throw badRequest(`${method}: args.enabled: must be boolean`);
  deps.scheduler.updateAutomation(id, automationId, { enabled });
  return null;
}

export async function triggerAutomation({ deps, method, args, auth }: AutomationCall): Promise<unknown> {
  const id = str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  const automationId = str(args, 'automationId', method, { min: 1 });
  const triggerLabel = optStr(args, 'triggerLabel', method);
  const ok = await deps.scheduler.triggerNow(id, automationId, undefined, triggerLabel);
  if (!ok) throw notFound(`automation not found: ${automationId}`);
  return null;
}

export function getAutomationWebhookCredential({ deps, method, args, auth }: AutomationCall): unknown {
  const id = str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  const automationId = str(args, 'automationId', method, { min: 1 });
  const cred = deps.scheduler.getWebhookCredential(id, automationId);
  if (!cred) throw notFound(`webhook not found for automation: ${automationId}`);
  return cred;
}

export function rotateAutomationWebhookSecret({ deps, method, args, auth }: AutomationCall): unknown {
  const id = str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  const automationId = str(args, 'automationId', method, { min: 1 });
  const cred = deps.scheduler.rotateWebhookSecret(id, automationId);
  if (!cred) throw notFound(`webhook not found for automation: ${automationId}`);
  return cred;
}
