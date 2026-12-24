import { z } from 'zod';

export const SecretScopeSchema = z.enum(['global', 'agent']);
export type SecretScope = z.infer<typeof SecretScopeSchema>;

export const SecretMetadataSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  scope: SecretScopeSchema.default('global'),
  agentId: z.string().nullable().optional(),
  envVarName: z.string().nullable().optional(),
  description: z.string().default(''),
  hasValue: z.boolean().default(true),
  createdAtMs: z.number().nonnegative(),
  updatedAtMs: z.number().nonnegative(),
}).passthrough();
export type SecretMetadata = z.infer<typeof SecretMetadataSchema>;

export const ListSecretsResponseSchema = z.object({
  ok: z.boolean().default(true),
  secrets: z.array(SecretMetadataSchema),
}).passthrough();
export type ListSecretsResponse = z.infer<typeof ListSecretsResponseSchema>;

export const CreateSecretRequestSchema = z.object({
  name: z.string().trim().min(1).max(160),
  value: z.string().min(1).max(65536),
  scope: SecretScopeSchema.default('global'),
  agentId: z.string().min(1).optional(),
  envVarName: z.string().trim().regex(/^[A-Z_][A-Z0-9_]*$/i, 'Invalid env var name').optional(),
  description: z.string().max(500).optional(),
});
export type CreateSecretRequest = z.infer<typeof CreateSecretRequestSchema>;

export const UpdateSecretRequestSchema = z.object({
  name: z.string().trim().min(1).max(160).optional(),
  value: z.string().min(1).max(65536).optional(),
  scope: SecretScopeSchema.optional(),
  agentId: z.string().min(1).nullable().optional(),
  envVarName: z.string().trim().regex(/^[A-Z_][A-Z0-9_]*$/i, 'Invalid env var name').nullable().optional(),
  description: z.string().max(500).optional(),
});
export type UpdateSecretRequest = z.infer<typeof UpdateSecretRequestSchema>;

export const RevealSecretResponseSchema = z.object({
  ok: z.boolean(),
  secret: SecretMetadataSchema,
  value: z.string(),
}).passthrough();
export type RevealSecretResponse = z.infer<typeof RevealSecretResponseSchema>;

export const SecretMutationResponseSchema = z.object({
  ok: z.boolean(),
  secret: SecretMetadataSchema,
}).passthrough();
export type SecretMutationResponse = z.infer<typeof SecretMutationResponseSchema>;
