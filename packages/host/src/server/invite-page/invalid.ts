import { escapeHtml } from '../../kernel/oauth-providers.js';

interface InvalidInviteCopy {
  badgeCls: string;
  badgeZh: string;
  badgeEn: string;
  titleZh: string;
  titleEn: string;
  descZh: string;
  descEn: string;
}

export const INVALID_COPY = {
  not_found: {
    badgeCls: 'badge-danger',
    badgeZh: '链接无效',
    badgeEn: 'Invalid Link',
    titleZh: '找不到此邀请链接',
    titleEn: 'Invite link not found',
    descZh: '该邀请链接不存在或已损坏。请确认复制完整，或联系主机管理员重新发送邀请链接。',
    descEn: 'This invite link does not exist or is incomplete. Check the full URL or ask your Host admin for a new invite.',
  },
  revoked: {
    badgeCls: 'badge-danger',
    badgeZh: '已撤销',
    badgeEn: 'Revoked',
    titleZh: '此邀请链接已被撤销',
    titleEn: 'Invite link revoked',
    descZh: '主机管理员已撤销此邀请链接，无法再用于注册新账号。请联系管理员获取新链接。',
    descEn: 'A Host administrator has revoked this invite link. Please request a new invite link to join.',
  },
  expired: {
    badgeCls: 'badge-warning',
    badgeZh: '已过期',
    badgeEn: 'Expired',
    titleZh: '此邀请链接已过期',
    titleEn: 'Invite link expired',
    descZh: '该邀请链接已超过有效期，无法继续使用。请联系主机管理员重新生成邀请链接。',
    descEn: 'This invite link has passed its expiration time. Please ask your Host admin to generate a fresh invite.',
  },
  exhausted: {
    badgeCls: 'badge-warning',
    badgeZh: '已用完',
    badgeEn: 'Limit Reached',
    titleZh: '此邀请链接已达使用上限',
    titleEn: 'Usage limit reached',
    descZh: '该邀请链接的可注册人数已满。如果你需要新账号，请联系主机管理员获取新的邀请链接。',
    descEn: 'This invite link has already reached its maximum number of uses. Please ask your Host admin for another link.',
  },
} satisfies Record<string, InvalidInviteCopy>;

export function renderInvalidInvite(reason: keyof typeof INVALID_COPY, logoSvg: string): string {
  const info = INVALID_COPY[reason];
  return `
      <div class="auth-brand">
        ${logoSvg}
        <div class="meta-pills">
          <span class="badge ${info.badgeCls}" id="invalidBadge">${escapeHtml(info.badgeZh)}</span>
        </div>
        <h1 id="invalidTitle">${escapeHtml(info.titleZh)}</h1>
      </div>
      <div class="error-state">
        <p id="invalidDesc">${escapeHtml(info.descZh)}</p>
        <a class="btn btn-full" id="invalidLoginBtn" href="/web/login">已有账号？前往登录</a>
      </div>`;
}
