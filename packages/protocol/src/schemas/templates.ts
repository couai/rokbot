import { z } from 'zod';
import { BotAvatarStyleSchema } from './agent.js';

export const BotTemplateSkillStubSchema = z.object({
  name: z.string().min(1).max(200),
  description: z.string().max(2000).default(''),
  content: z.string().max(256 * 1024).default(''),
}).passthrough();

export const BotTemplateAutomationStubSchema = z.object({
  name: z.string().min(1).max(200),
  prompt: z.string().max(32 * 1024).default(''),
  triggerType: z.string().max(64).default('cron'),
  cron: z.string().max(128).optional(),
  timeZone: z.string().max(128).optional(),
  scheduleMeta: z.record(z.string(), z.unknown()).optional(),
  eventTrigger: z.record(z.string(), z.unknown()).optional(),
}).passthrough();

export const BotTemplateSchema = z.object({
  id: z.string().min(1).max(256),
  shareId: z.string().min(1).max(256).optional(),
  name: z.string().min(1).max(200),
  title: z.string().max(200).default(''),
  description: z.string().max(4000).default(''),
  avatarStyle: BotAvatarStyleSchema.optional(),
  avatarShape: z.string().max(40).optional(),
  avatarColor: z.string().max(40).optional(),
  avatarUrl: z.string().max(2048).nullable().optional(),
  systemPrompt: z.string().max(64 * 1024).optional(),
  instructions: z.string().max(64 * 1024).optional(),
  skills: z.array(BotTemplateSkillStubSchema).max(100).default([]),
  connectors: z.array(z.string().max(128)).max(100).default([]),
  automations: z.array(BotTemplateAutomationStubSchema).max(100).default([]),
  authorId: z.string().max(256).optional(),
  authorName: z.string().max(200).optional(),
  public: z.boolean().default(false),
  createdAtMs: z.number().nonnegative().finite(),
  updatedAtMs: z.number().nonnegative().finite(),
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
  templateId: z.string().min(1).max(256).optional(),
  shareId: z.string().min(1).max(256).optional(),
  template: BotTemplateSchema.partial().optional(),
  name: z.string().trim().min(1).max(120).optional(),
});
export type ImportBotTemplateRequest = z.infer<typeof ImportBotTemplateRequestSchema>;
