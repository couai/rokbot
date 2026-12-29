import { escapeHtml } from '../kernel/oauth-providers.js';
import { renderLivingLogoSvg } from './admin-ui-svg.js';
import { renderInviteClientScript } from './invite-page/client-script.js';
import { renderInviteDocument } from './invite-page/document.js';
import { renderInviteForm } from './invite-page/form.js';
import { EYE_OFF_SVG, EYE_SVG, MOON_SVG, SUN_SVG } from './invite-page/icons.js';
import { renderInvalidInvite } from './invite-page/invalid.js';

export interface InviteTokenRecord {
  id: string;
  token: string;
  label?: string;
  role?: 'admin' | 'member';
  maxUses?: number;
  uses?: number;
  expiresAtMs?: number | null;
  revokedAtMs?: number | null;
  createdAtMs: number;
}

export type InviteInvalidReason = 'not_found' | 'revoked' | 'expired' | 'exhausted';

export type InviteResolution =
  | {
      ok: true;
      invite: InviteTokenRecord;
      role: 'admin' | 'member';
      label: string;
      maxUses: number;
      uses: number;
      remainingUses: number;
    }
  | {
      ok: false;
      reason: InviteInvalidReason;
      status: 404 | 410;
      message: string;
    };

export interface InvitePageRenderOptions {
  token: string;
  hostName: string;
  publicOrigin: string;
  webClientAvailable: boolean;
  resolution: InviteResolution;
}

export function resolveInviteToken(
  invites: readonly InviteTokenRecord[],
  token: string,
  nowMs = Date.now(),
): InviteResolution {
  const inv = invites.find((i) => i.token === token);
  if (!inv) {
    return {
      ok: false,
      reason: 'not_found',
      status: 404,
      message: 'invite not found',
    };
  }
  if (inv.revokedAtMs) {
    return {
      ok: false,
      reason: 'revoked',
      status: 410,
      message: 'invite has been revoked',
    };
  }
  if (inv.expiresAtMs && inv.expiresAtMs <= nowMs) {
    return {
      ok: false,
      reason: 'expired',
      status: 410,
      message: 'invite has expired',
    };
  }
  const maxUses = typeof inv.maxUses === 'number' && inv.maxUses > 0 ? inv.maxUses : 1;
  const uses = typeof inv.uses === 'number' && inv.uses > 0 ? inv.uses : 0;
  if (typeof inv.maxUses === 'number' && inv.maxUses > 0 && uses >= inv.maxUses) {
    return {
      ok: false,
      reason: 'exhausted',
      status: 410,
      message: 'invite has reached its usage limit',
    };
  }
  return {
    ok: true,
    invite: inv,
    role: inv.role === 'admin' ? 'admin' : 'member',
    label: typeof inv.label === 'string' && inv.label.trim() ? inv.label.trim() : 'Account Invite',
    maxUses,
    uses,
    remainingUses: Math.max(0, maxUses - uses),
  };
}

export function renderInvitePageHtml(opts: InvitePageRenderOptions): string {
  const safeHostName = escapeHtml(opts.hostName || 'RokBot Host');
  const safeOrigin = escapeHtml(opts.publicOrigin);
  const deepLink = `rokbot-local://connect?url=${encodeURIComponent(opts.publicOrigin)}`;
  const safeDeepLink = escapeHtml(deepLink);
  const logoSvg = renderLivingLogoSvg(64, 'invite-logo', true);

  const pageTitle = opts.resolution.ok
    ? `加入 ${safeHostName} · RokBot`
    : `邀请链接不可用 · RokBot`;
  const ogDesc = opts.resolution.ok
    ? `你受邀加入 ${safeHostName}，点击打开页面创建你的 RokBot 账号。`
    : `该 RokBot 邀请链接已失效或不存在。`;

  const bootstrap = {
    token: opts.token,
    hostName: opts.hostName || 'RokBot Host',
    publicOrigin: opts.publicOrigin,
    deepLink,
    webClientAvailable: opts.webClientAvailable,
    valid: opts.resolution.ok,
    reason: opts.resolution.ok ? null : opts.resolution.reason,
    role: opts.resolution.ok ? opts.resolution.role : null,
    label: opts.resolution.ok ? opts.resolution.label : null,
    expiresAtMs: opts.resolution.ok ? (opts.resolution.invite.expiresAtMs ?? null) : null,
    maxUses: opts.resolution.ok ? opts.resolution.maxUses : 0,
    remainingUses: opts.resolution.ok ? opts.resolution.remainingUses : 0,
    icons: {
      eye: EYE_SVG,
      eyeOff: EYE_OFF_SVG,
      sun: SUN_SVG,
      moon: MOON_SVG,
    },
  };

  let bodyInner: string;
  if (!opts.resolution.ok) {
    bodyInner = renderInvalidInvite(opts.resolution.reason, logoSvg);
  } else {
    const res = opts.resolution;
    const hasCustomLabel = res.label && res.label !== 'Account Invite';
    const roleBadgeCls = res.role === 'admin' ? 'badge badge-info' : 'badge badge-success';
    const roleLabelZh = res.role === 'admin' ? '管理员' : '普通成员';
    const usesPill =
      res.maxUses > 1
        ? `<span class="badge" id="metaUses">剩余 ${res.remainingUses} / ${res.maxUses} 次</span>`
        : '';
    const labelPill = hasCustomLabel
      ? `<span class="badge" id="metaLabel">${escapeHtml(res.label)}</span>`
      : '';
    const expiresPill = res.invite.expiresAtMs
      ? `<span class="badge hidden" id="metaExpires"></span>`
      : '';

    bodyInner = `
      <div class="auth-brand">
        ${logoSvg}
        <h1 id="inviteTitle">加入 ${safeHostName}</h1>
        <p id="inviteSubtitle">设置你的账号与密码以加入此 RokBot 主机</p>
        <div class="meta-pills">
          <span class="${roleBadgeCls}" id="metaRole">${roleLabelZh}</span>
          ${labelPill}
          ${usesPill}
          ${expiresPill}
        </div>
      </div>

      ${renderInviteForm(opts, safeOrigin, safeDeepLink)}`;
  }

  const clientScript = renderInviteClientScript(bootstrap);
  return renderInviteDocument({ pageTitle, ogDesc, bodyInner, clientScript });
}
