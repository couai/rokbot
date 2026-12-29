import { randomBytes } from 'node:crypto';
import { uuid } from '../../util/ids.js';
import { isPlainObject, VALID_ID_RE } from './bundle.js';
import type { LegacyImportContext } from './import-context.js';

export function importUsers(ctx: LegacyImportContext): ReadonlyMap<string, string> {
  const { deps, actorUserId, bundle, opts, wants, conflictStrategy, now, restored, bumpSkip } = ctx;

  // Users (map old primary admin -> current actorUserId so operator never locks out)
  const userIdMap = new Map<string, string>();
  userIdMap.set('default', actorUserId);
  if (wants('users')) {
    for (const u of bundle.users) {
      if (u.isPrimary || u.id === 'default') {
        userIdMap.set(u.id, actorUserId);
        if (opts.preservePrimaryPassword && u.passwordScrypt?.salt && u.passwordScrypt?.hash) {
          const nextHash = `scrypt$n=32768$${u.passwordScrypt.salt}$${u.passwordScrypt.hash}`;
          deps.db.db
            .prepare('UPDATE users SET password_hash = ?, updated_at_ms = ? WHERE id = ?')
            .run(nextHash, now, actorUserId);
        }
        continue;
      }
      const existingById = deps.db.getUserById(u.id);
      const existingByName = deps.db.getUserByUsername(u.username);
      if (existingById || existingByName) {
        const target = existingById ?? existingByName!;
        userIdMap.set(u.id, target.id);
        bumpSkip('users');
        continue;
      }
      const passwordHash =
        u.passwordScrypt?.salt && u.passwordScrypt?.hash
          ? `scrypt$n=32768$${u.passwordScrypt.salt}$${u.passwordScrypt.hash}`
          : u.passwordHash
            ? u.passwordHash
            : `scrypt$n=32768$${randomBytes(16).toString('hex')}$${randomBytes(64).toString('hex')}`;
      const newUid = VALID_ID_RE.test(u.id) ? u.id : `usr-${uuid().slice(0, 10)}`;
      deps.db.insertUser({
        id: newUid,
        username: u.username,
        displayName: u.displayName || u.username,
        role: u.role === 'admin' ? 'admin' : 'member',
        passwordHash,
        avatarDataUrl: null,
        createdAtMs: u.createdAt ? Date.parse(u.createdAt) || now : now,
        updatedAtMs: now,
      });
      userIdMap.set(u.id, newUid);
      restored.users += 1;
    }
  }

  // User profiles (display_name + avatar_data_url)
  if (wants('users') && bundle.userProfiles && isPlainObject(bundle.userProfiles)) {
    for (const [oldUid, prof] of Object.entries(bundle.userProfiles)) {
      if (!isPlainObject(prof)) continue;
      const targetUid = userIdMap.get(oldUid) ?? (oldUid === 'default' ? actorUserId : null);
      if (!targetUid) continue;
      const curUser = deps.db.getUserById(targetUid);
      if (!curUser) continue;
      const displayName =
        typeof prof.displayName === 'string' && prof.displayName.trim()
          ? prof.displayName.trim().slice(0, 80)
          : curUser.displayName;
      const avatarDataUrl =
        typeof prof.avatarDataUrl === 'string' && prof.avatarDataUrl.startsWith('data:image/')
          ? prof.avatarDataUrl
          : curUser.avatarDataUrl;
      deps.db.db
        .prepare('UPDATE users SET display_name = ?, avatar_data_url = ?, updated_at_ms = ? WHERE id = ?')
        .run(displayName, avatarDataUrl, now, targetUid);
    }
  }

  // Active paired devices (optional)
  if (opts.includeDevices && Array.isArray(bundle.devices) && bundle.devices.length > 0) {
    const insertDeviceStmt = deps.db.db.prepare(
      `INSERT OR IGNORE INTO devices (
         id, user_id, device_name, platform, client_kind, client_device_id,
         bundle_id, app_version, token_hash, admin_trusted, push_capable,
         push_config_json, revoked_at_ms, created_at_ms, last_seen_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
    );
    const txDevices = deps.db.db.transaction(() => {
      for (const d of bundle.devices ?? []) {
        if (!isPlainObject(d) || d.revokedAt) continue;
        const tokenHash = typeof d.hash === 'string' ? d.hash.trim() : '';
        if (!tokenHash) continue;
        const id = typeof d.id === 'string' && d.id.trim() ? d.id.trim() : uuid();
        const ownerId =
          typeof d.userId === 'string' && userIdMap.has(d.userId)
            ? userIdMap.get(d.userId)!
            : actorUserId;
        const ownerRow = deps.db.getUserById(ownerId);
        const rawPlat = typeof d.platform === 'string' ? d.platform.toLowerCase() : 'desktop';
        const platform = ['desktop', 'android', 'ios', 'web'].includes(rawPlat) ? rawPlat : 'desktop';
        const clientKind = typeof d.clientKind === 'string' && d.clientKind.trim() ? d.clientKind.trim() : platform;
        const clientDeviceId =
          typeof d.clientDeviceId === 'string' && d.clientDeviceId.trim() ? d.clientDeviceId.trim() : id;
        const deviceName =
          typeof d.name === 'string' && d.name.trim() ? d.name.trim().slice(0, 80) : id;
        const createdAtMs = typeof d.createdAt === 'string' ? Date.parse(d.createdAt) || now : now;
        const lastSeenAtMs = typeof d.lastSeenAt === 'string' ? Date.parse(d.lastSeenAt) || createdAtMs : createdAtMs;
        const res = insertDeviceStmt.run(
          id,
          ownerId,
          deviceName,
          platform,
          clientKind,
          clientDeviceId,
          typeof d.bundleId === 'string' ? d.bundleId : '',
          typeof d.appVersion === 'string' ? d.appVersion : '',
          tokenHash,
          ownerRow?.role === 'admin' ? 1 : 0,
          d.pushCapable ? 1 : 0,
          JSON.stringify(isPlainObject(d.pushConfig) ? d.pushConfig : { provider: 'none' }),
          createdAtMs,
          lastSeenAtMs,
        );
        if (res.changes > 0) restored.devices += 1;
      }
    });
    txDevices();
  }

  // User memories
  if (wants('memories')) {
    for (const [oldUid, content] of Object.entries(bundle.userMemories)) {
      if (!content.trim()) continue;
      const targetUid = userIdMap.get(oldUid) ?? actorUserId;
      const cur = deps.db.getUserMemory(targetUid).content;
      if (conflictStrategy === 'skip' && cur.trim()) {
        bumpSkip('memories');
        continue;
      }
      const next =
        conflictStrategy === 'overwrite' || !cur.trim()
          ? content.trim()
          : cur.includes(content.trim())
            ? cur
            : `${cur.trim()}\n\n${content.trim()}`;
      if (next !== cur) {
        deps.db.setUserMemory(targetUid, next);
        restored.memories += 1;
      }
    }
  }

  return userIdMap;
}
