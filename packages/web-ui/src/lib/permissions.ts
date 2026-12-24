import type { TransportAccount } from '@/transport';

/** True only when the active account explicitly carries the non-admin `member` role. */
export function isMemberAccount(account: Pick<TransportAccount, 'user'> | null | undefined): boolean {
  return account?.user?.role?.toLowerCase() === 'member';
}

/**
 * True when the active account has administrative privileges (or when running against
 * a legacy single-user session with no explicit `role`). Always false for `member`.
 */
export function isAdminAccount(
  account: (Pick<TransportAccount, 'user'> & { adminTrusted?: boolean }) | null | undefined,
): boolean {
  if (isMemberAccount(account)) return false;
  const role = account?.user?.role?.toLowerCase();
  return role === 'admin' || account?.adminTrusted === true || !role;
}
