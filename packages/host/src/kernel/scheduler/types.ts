export type AutomationTriggerType = 'cron' | 'webhook' | 'event' | 'manual';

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
  enabled: boolean;
  prompt: string;
  lastRunAt?: number;
  lastRunAtMs: number | null;
  nextRunAt?: number;
  nextRunAtMs: number | null;
  lastStatus: 'ok' | 'error' | 'running' | null;
  webhook?: { id: string; url?: string; hasSecret?: boolean };
};

export interface AutomationWebhookCredentialResult {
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

export type AutomationTriggerFn = (agentId: string, prompt: string, automationId: string) => Promise<string | void>;
