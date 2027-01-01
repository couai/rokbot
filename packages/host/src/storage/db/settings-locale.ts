import type { HostSettings, ModelRoutingConfig, SupportedLocale } from '@rokbot/protocol';
import type { UserRole } from '../db-types.js';
import * as settingsLocale from '../repos/settings-locale.js';
import type { RepositoryContext } from './repository-context.js';

export const settingsLocaleMethods = {
  getHostSettings(userId: string): HostSettings {
    return settingsLocale.getHostSettings(this, userId);
  },

  setHostSettings(userId: string, role: UserRole, patch: Record<string, unknown>): { settings: HostSettings; fields: string[]; userScopedOnly: boolean } {
    return settingsLocale.setHostSettings(this, userId, role, patch);
  },

  setDeviceLocale(deviceId: string, rawLocale: string): SupportedLocale {
    return settingsLocale.setDeviceLocale(this, deviceId, rawLocale);
  },

  getDeviceLocale(deviceId: string): SupportedLocale | undefined {
    return settingsLocale.getDeviceLocale(this, deviceId);
  },

  resolveUserPreferredLocale(userId: string, opts?: { deviceId?: string; fallbackLocale?: string }): SupportedLocale {
    return settingsLocale.resolveUserPreferredLocale(this, userId, opts);
  },

  getAgentMemoryPath(agentId: string): string {
    return settingsLocale.getAgentMemoryPath(this, agentId);
  },

  getUserMemoryPath(userId?: string): string {
    return settingsLocale.getUserMemoryPath(this, userId);
  },

  getAgentMemory(agentId: string): { agentId: string; content: string; updatedAtMs: number } {
    return settingsLocale.getAgentMemory(this, agentId);
  },

  getAgentMemoryAsync(agentId: string): Promise<{ agentId: string; content: string; updatedAtMs: number }> {
    return settingsLocale.getAgentMemoryAsync(this, agentId);
  },

  setAgentMemory(agentId: string, content: string): { agentId: string; content: string; updatedAtMs: number } {
    return settingsLocale.setAgentMemory(this, agentId, content);
  },

  setAgentMemoryAsync(agentId: string, content: string): Promise<{ agentId: string; content: string; updatedAtMs: number }> {
    return settingsLocale.setAgentMemoryAsync(this, agentId, content);
  },

  getUserMemory(userId: string): { userId: string; content: string; updatedAtMs: number } {
    return settingsLocale.getUserMemory(this, userId);
  },

  getUserMemoryAsync(userId: string): Promise<{ userId: string; content: string; updatedAtMs: number }> {
    return settingsLocale.getUserMemoryAsync(this, userId);
  },

  setUserMemory(userId: string, content: string): { userId: string; content: string; updatedAtMs: number } {
    return settingsLocale.setUserMemory(this, userId, content);
  },

  setUserMemoryAsync(userId: string, content: string): Promise<{ userId: string; content: string; updatedAtMs: number }> {
    return settingsLocale.setUserMemoryAsync(this, userId, content);
  },

  setJsonScope(scope: string, val: unknown, opts?: { requireWrite?: boolean }): void {
    settingsLocale.setJsonScope(this, scope, val, opts);
  },

  getModelConfigRow(): {
    config: ModelRoutingConfig;
    revision: number;
    status: string;
    error: string | null;
    updatedAt: string;
  } {
    return settingsLocale.getModelConfigRow(this);
  },

  saveModelConfig(config: ModelRoutingConfig, status = 'ok', error: string | null = null): {
    revision: number;
    status: string;
    error: string | null;
    updatedAt: string;
  } {
    return settingsLocale.saveModelConfig(this, config, status, error);
  },

  mutateModelConfig<T = void>(updater: (config: ModelRoutingConfig) => {
      config: ModelRoutingConfig;
      result?: T;
      status?: string;
      error?: string | null;
    }): {
    revision: number;
    status: string;
    error: string | null;
    updatedAt: string;
    config: ModelRoutingConfig;
    result: T;
  } {
    return settingsLocale.mutateModelConfig(this, updater);
  },
} satisfies ThisType<RepositoryContext>;
