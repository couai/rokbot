import type { TransportAccount } from '@/transport';

/**
 * Fail-closed admin check: returns true only when the active account explicitly
 * carries the `admin` role. Missing/unknown roles and `adminTrusted` alone return false.
 */
export function isAdminAccount(
  account: (Pick<TransportAccount, 'user'> & { role?: string; adminTrusted?: boolean }) | null | undefined,
): boolean {
  const role = (account?.user?.role ?? account?.role)?.toLowerCase();
  return role === 'admin';
}

/** True whenever the active account is not explicitly an `admin` (fail-closed). */
export function isMemberAccount(
  account: (Pick<TransportAccount, 'user'> & { role?: string; adminTrusted?: boolean }) | null | undefined,
): boolean {
  return !isAdminAccount(account);
}
