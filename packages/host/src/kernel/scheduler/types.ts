import type { InboundWebhookHeaders } from './webhook-headers.js';

export type AutomationTriggerType = 'cron' | 'webhook' | 'event' | 'manual' | 'plugin';

export type AutomationUnattendedPolicy = 'ask' | 'allow-read-only' | 'allow-all' | 'skip';

export const AUTOMATION_UNATTENDED_POLICIES: readonly AutomationUnattendedPolicy[] = [
  'ask',
  'allow-read-only',
  'allow-all',
  'skip',
] as const;

export function normalizeUnattendedPolicy(raw: unknown): AutomationUnattendedPolicy {
  return raw === 'allow-read-only' || raw === 'allow-all' || raw === 'skip' ? raw : 'ask';
}

export interface AutomationRunContext {
  runId: string;
  automationId: string;
  automationName: string;
  trigger?: 'cron' | 'webhook' | 'manual' | 'event';
  startedAtMs: number;
  runTimeoutMs: number;
  unattendedPolicy: AutomationUnattendedPolicy;
  extraAllowedTools?: string[];
  ownerUserId?: string;
  ownerRole?: 'admin' | 'member';
}

export interface AutomationTriggerPayloadContext {
  rawBody?: string;
  parsed?: unknown;
  contentType?: string;
  sourceIp?: string | null;
}

export type AutomationSummaryRecord = {
  id: string;
  agentId: string;
  name: string;
  triggerType: AutomationTriggerType;
  schedule: { kind: AutomationTriggerType; cron?: string; timeZone?: string };
  cron: string;
  timeZone?: string;
  scheduleMeta?: Record<string, unknown>;
  triggerPresentation?: string;
  triggerDescription?: string;
  eventTrigger?: Record<string, unknown>;
  deliveryTarget?: string;
  unattendedPolicy?: AutomationUnattendedPolicy;
  extraAllowedTools?: string[];
  pluginId?: string;
  pluginPayload?: Record<string, unknown>;
  enabled: boolean;
  prompt: string;
  lastRunAt?: number;
  lastRunAtMs: number | null;
  nextRunAt?: number;
  nextRunAtMs: number | null;
  lastStatus: 'ok' | 'error' | 'running' | null;
  webhook?: { id: string; url?: string; hasSecret?: boolean };
};

export interface AutomationWebhookCredentialResult extends InboundWebhookHeaders {
  automationId: string;
  webhookId: string;
  url: string;
  webhookUrl: string;
  targetUrl: string;
  headers: Record<string, string>;
  secret: string;
  key: string;
  header: string;
  hasSecret: true;
}

export type AutomationTriggerFn = (
  agentId: string,
  prompt: string,
  automationId: string,
  runContext?: AutomationRunContext,
) => Promise<string | void>;

export type PluginScheduleFireHandler = (evt: {
  pluginId: string;
  automationId: string;
  agentId: string;
  ownerUserId: string;
  name: string;
  payload: Record<string, unknown>;
  isOneShot: boolean;
}) => Promise<void>;
