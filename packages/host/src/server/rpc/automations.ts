import { isValidCron, type AutomationScheduler } from '../../kernel/scheduler.js';
import { badRequest, notFound, optBool, optStr, str, type Args } from '../../util/http.js';
import type { RpcCall } from './context.js';

type AutomationCall = RpcCall<{ scheduler: AutomationScheduler }>;

export function getAgentAutomations({ deps, method, args, auth }: AutomationCall): unknown {
  const id = str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  return deps.scheduler.listForAgent(id);
}

export function listAllAutomations({ deps, auth }: AutomationCall): unknown {
  return deps.scheduler.listAll(auth.user.id);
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
