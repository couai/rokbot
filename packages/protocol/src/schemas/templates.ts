import { z } from 'zod';
import { BotAvatarStyleSchema } from './agent.js';

export const BotTemplateSkillStubSchema = z.object({
  name: z.string().min(1),
  description: z.string().default(''),
  content: z.string().default(''),
}).passthrough();

export const BotTemplateAutomationStubSchema = z.object({
  name: z.string().min(1),
  prompt: z.string().default(''),
  triggerType: z.string().default('cron'),
  cron: z.string().optional(),
  timeZone: z.string().optional(),
  scheduleMeta: z.record(z.string(), z.unknown()).optional(),
  eventTrigger: z.record(z.string(), z.unknown()).optional(),
}).passthrough();

export const BotTemplateSchema = z.object({
  id: z.string().min(1),
  shareId: z.string().min(1).optional(),
  name: z.string().min(1),
  title: z.string().default(''),
  description: z.string().default(''),
  avatarStyle: BotAvatarStyleSchema.optional(),
  avatarShape: z.string().optional(),
  avatarColor: z.string().optional(),
  avatarUrl: z.string().nullable().optional(),
  systemPrompt: z.string().optional(),
  instructions: z.string().optional(),
  skills: z.array(BotTemplateSkillStubSchema).default([]),
  connectors: z.array(z.string()).default([]),
  automations: z.array(BotTemplateAutomationStubSchema).default([]),
  authorId: z.string().optional(),
  authorName: z.string().optional(),
  public: z.boolean().default(false),
  createdAtMs: z.number().nonnegative(),
  updatedAtMs: z.number().nonnegative(),
}).passthrough();
export type BotTemplate = z.infer<typeof BotTemplateSchema>;

export const TemplateListResponseSchema = z.object({
  ok: z.boolean().default(true),
  templates: z.array(BotTemplateSchema),
}).passthrough();
export type TemplateListResponse = z.infer<typeof TemplateListResponseSchema>;

export const TemplateDetailResponseSchema = z.object({
  ok: z.boolean().default(true),
  template: BotTemplateSchema,
  shareUrl: z.string().optional(),
}).passthrough();
export type TemplateDetailResponse = z.infer<typeof TemplateDetailResponseSchema>;

export const ExportBotTemplateRequestSchema = z.object({
  agentId: z.string().min(1),
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().max(1000).optional(),
  public: z.boolean().optional(),
});
export type ExportBotTemplateRequest = z.infer<typeof ExportBotTemplateRequestSchema>;

export const ImportBotTemplateRequestSchema = z.object({
  templateId: z.string().min(1).optional(),
  shareId: z.string().min(1).optional(),
  template: BotTemplateSchema.partial().optional(),
  name: z.string().trim().min(1).max(120).optional(),
});
export type ImportBotTemplateRequest = z.infer<typeof ImportBotTemplateRequestSchema>;
