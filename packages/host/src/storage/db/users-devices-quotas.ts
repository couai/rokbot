import type { UserRole, UserRow, DeviceRow } from '../db-types.js';
import * as usersDevicesQuotas from '../repos/users-devices-quotas.js';
import type { RepositoryContext } from './repository-context.js';

export const usersDevicesQuotasMethods = {
  countUsers(): number {
    return usersDevicesQuotas.countUsers(this);
  },

  hasAdminUser(): boolean {
    return usersDevicesQuotas.hasAdminUser(this);
  },

  getUserById(id: string): UserRow | null {
    return usersDevicesQuotas.getUserById(this, id);
  },

  getUserByUsername(username: string): UserRow | null {
    return usersDevicesQuotas.getUserByUsername(this, username);
  },

  getFirstAdminUser(): UserRow | null {
    return usersDevicesQuotas.getFirstAdminUser(this);
  },

  listUsers(): UserRow[] {
    return usersDevicesQuotas.listUsers(this);
  },

  insertUser(user: UserRow): void {
    usersDevicesQuotas.insertUser(this, user);
  },

  updateUserProfile(userId: string, patch: { displayName?: string; avatarDataUrl?: string | null }): UserRow | null {
    return usersDevicesQuotas.updateUserProfile(this, userId, patch);
  },

  updateUserPassword(userId: string, passwordHash: string): void {
    usersDevicesQuotas.updateUserPassword(this, userId, passwordHash);
  },

  updateUserAdmin(userId: string, patch: { displayName?: string; role?: UserRole }): UserRow | null {
    return usersDevicesQuotas.updateUserAdmin(this, userId, patch);
  },

  deleteUser(userId: string): boolean {
    return usersDevicesQuotas.deleteUser(this, userId);
  },

  countActiveDevices(): number {
    return usersDevicesQuotas.countActiveDevices(this);
  },

  getDeviceByTokenHash(tokenHash: string): DeviceRow | null {
    return usersDevicesQuotas.getDeviceByTokenHash(this, tokenHash);
  },

  getDeviceById(id: string): DeviceRow | null {
    return usersDevicesQuotas.getDeviceById(this, id);
  },

  findDeviceByInstall(platform: string, clientDeviceId: string, userId: string): DeviceRow | null {
    return usersDevicesQuotas.findDeviceByInstall(this, platform, clientDeviceId, userId);
  },

  upsertDevice(dev: DeviceRow): void {
    usersDevicesQuotas.upsertDevice(this, dev);
  },

  touchDevice(deviceId: string): void {
    usersDevicesQuotas.touchDevice(this, deviceId);
  },

  revokeDevice(deviceId: string): void {
    usersDevicesQuotas.revokeDevice(this, deviceId);
  },

  deleteDevice(deviceId: string): boolean {
    return usersDevicesQuotas.deleteDevice(this, deviceId);
  },

  deleteRevokedDevices(): number {
    return usersDevicesQuotas.deleteRevokedDevices(this);
  },

  revokeOtherDevices(userId: string, exceptDeviceId: string | null): number {
    return usersDevicesQuotas.revokeOtherDevices(this, userId, exceptDeviceId);
  },

  deleteAdminSessionsForUser(userId: string, exceptSessionHash?: string | null): number {
    return usersDevicesQuotas.deleteAdminSessionsForUser(this, userId, exceptSessionHash);
  },

  listDevices(userId?: string): DeviceRow[] {
    return usersDevicesQuotas.listDevices(this, userId);
  },

  getUserQuota(userId: string): {
    userId: string;
    enabled: boolean;
    allowedProfileIds: string[] | null;
    allowedProviderIds: string[] | null;
    dailySpendLimitUsd: number | null;
    monthlySpendLimitUsd: number | null;
    dailyTokenLimit: number | null;
    concurrencyLimit: number | null;
    mediaRpmLimit: number | null;
    updatedAtMs: number;
  } {
    return usersDevicesQuotas.getUserQuota(this, userId);
  },

  setUserQuota(userId: string, patch: {
      enabled?: boolean;
      allowedProfileIds?: string[] | null;
      allowedProviderIds?: string[] | null;
      dailySpendLimitUsd?: number | null;
      monthlySpendLimitUsd?: number | null;
      dailyTokenLimit?: number | null;
      concurrencyLimit?: number | null;
      mediaRpmLimit?: number | null;
    }) {
    return usersDevicesQuotas.setUserQuota(this, userId, patch);
  },

  getUserSpendAndTokens(userId: string, sinceMs: number): { spendUsd: number; totalTokens: number } {
    return usersDevicesQuotas.getUserSpendAndTokens(this, userId, sinceMs);
  },

  getProviderSpendUsd(providerId: string, sinceMs: number): number {
    return usersDevicesQuotas.getProviderSpendUsd(this, providerId, sinceMs);
  },
} satisfies ThisType<RepositoryContext>;
