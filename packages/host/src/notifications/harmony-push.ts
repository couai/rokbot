import { constants, createPrivateKey, sign } from 'node:crypto';
import type { FetchLike } from '../kernel/providers/types.js';
import type { HostDatabase } from '../storage/db.js';
import { badRequest } from '../util/http.js';
import { decryptVaultSecret, encryptVaultSecret, type EncryptedSecretBlob } from '../util/vault-crypto.js';
import type { PushDispatchResult, PushPayload } from './push.js';

interface HuaweiAccount { projectId: string; keyId: string; subAccount: string; privateKey: string }
const CONFIG_KEY = 'harmony:push-config';
const TOKEN_AUDIENCE = 'https://oauth-login.cloud.huawei.com/oauth2/v3/token';

export function setHuaweiAccount(db: HostDatabase, raw: unknown): void {
  if (raw === null) {
    db.setJsonScope(CONFIG_KEY, null);
    return;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw badRequest('invalid Huawei service account');
  const account = raw as Record<string, unknown>;
  const projectId = String(account.projectId ?? account.project_id ?? '').trim();
  const keyId = String(account.keyId ?? account.key_id ?? '').trim();
  const subAccount = String(account.subAccount ?? account.sub_account ?? account.client_id ?? '').trim();
  const privateKey = String(account.privateKey ?? account.private_key ?? '').trim();
  if (!/^[A-Za-z0-9_-]{4,128}$/.test(projectId) || !/^[A-Za-z0-9_-]{4,128}$/.test(keyId) ||
      !/^[A-Za-z0-9_.@-]{4,128}$/.test(subAccount) || !privateKey || privateKey.length > 16384) {
    throw badRequest('invalid Huawei service account fields');
  }
  try {
    if (createPrivateKey(privateKey).asymmetricKeyType !== 'rsa') throw new Error('not RSA');
  } catch {
    throw badRequest('invalid Huawei service account RSA key');
  }
  db.setJsonScope(CONFIG_KEY, encryptVaultSecret(db.dataDir, JSON.stringify({ projectId, keyId, subAccount, privateKey })));
}

export function hasHuaweiAccount(db: HostDatabase): boolean {
  return Boolean(db.getJsonScope<EncryptedSecretBlob | null>(CONFIG_KEY, null));
}

export async function dispatchHuawei(
  db: HostDatabase, fetchImpl: FetchLike, token: unknown, msg: PushPayload,
): Promise<PushDispatchResult> {
  const config = db.getJsonScope<EncryptedSecretBlob | null>(CONFIG_KEY, null);
  const result = { provider: 'huawei' as const, delivered: false, configured: Boolean(config) };
  if (!config || typeof token !== 'string' || !token) return { ...result, error: 'Huawei Push Kit is not configured' };
  try {
    const account = JSON.parse(decryptVaultSecret(db.dataDir, config)) as HuaweiAccount;
    const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const iat = Math.floor(Date.now() / 1000);
    const jwtBody = b64({ alg: 'PS256', typ: 'JWT', kid: account.keyId }) + '.' +
      b64({ iss: account.subAccount, aud: TOKEN_AUDIENCE, iat, exp: iat + 3600 });
    const signature = sign('sha256', Buffer.from(jwtBody), { key: account.privateKey,
      padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST }).toString('base64url');
    const agentId = msg.agentId && /^[A-Za-z0-9_-]{1,128}$/.test(msg.agentId) ? msg.agentId : null;
    const uri = agentId ? `rokbot-local://agent/${agentId}` : null;
    const response = await fetchImpl(`https://push-api.cloud.huawei.com/v3/${account.projectId}/messages:send`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${jwtBody}.${signature}`, 'push-type': '0' },
      body: JSON.stringify({
        payload: { notification: {
          category: 'IM', title: (msg.title || 'RokBot').slice(0, 120), body: msg.body.slice(0, 500),
          clickAction: { ...(uri ? { actionType: 1, uri } : { actionType: 0 }), data: {
            notificationId: msg.notificationId, eventId: msg.notificationId, type: msg.type,
            ...(uri ? { agentId, deepLink: uri } : {}),
          } },
        } },
        target: { token: [token] },
        pushOptions: { ttl: 86400 },
      }),
    });
    const reply = await response.json().catch(() => null) as { code?: string } | null;
    const delivered = response.ok && reply?.code === '80000000';
    return { ...result, delivered, statusCode: response.status, ...(delivered ? {} : { error: 'Huawei Push Kit rejected delivery' }) };
  } catch {
    return { ...result, error: 'Huawei Push Kit connection failed' };
  }
}
