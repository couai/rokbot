import { escapeHtml } from '../kernel/oauth-providers.js';
import { renderLivingLogoSvg } from './admin-ui-svg.js';
import { PRE_PAINT_THEME_SCRIPT } from './admin-ui.js';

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

function safeJsonForScript(obj: unknown): string {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

const EYE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
const EYE_OFF_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';
const SUN_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>';
const MOON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>';

const INVITE_STYLES = `
:root {
  color-scheme: light;
  --bg-paper: #FCFCFC;
  --bg-card: #FFFFFF;
  --bg-surface-2: #F2F2F7;
  --text-primary: #141414;
  --text-secondary: #6E6E73;
  --text-muted: #8E8E93;
  --border: #E5E5EA;
  --accent: #141414;
  --accent-text: #FFFFFF;
  --success: #16A34A;
  --success-bg: rgba(22, 163, 74, 0.12);
  --warning: #D97706;
  --warning-bg: rgba(217, 119, 6, 0.12);
  --danger: #DC2626;
  --danger-bg: rgba(220, 38, 38, 0.10);
  --info: #2563EB;
  --info-bg: rgba(37, 99, 235, 0.10);
  --shadow-ambient: rgba(0, 0, 0, 0.08);
  --radius-card: 24px;
  --radius-input: 12px;
  --radius-pill: 999px;
}

[data-theme="dark"] {
  color-scheme: dark;
  --bg-paper: #141414;
  --bg-card: #1E1E22;
  --bg-surface-2: #2C2C32;
  --text-primary: #F5F5F7;
  --text-secondary: #A1A1AA;
  --text-muted: #71717A;
  --border: #303038;
  --accent: #F5F5F7;
  --accent-text: #141414;
  --success: #4ADE80;
  --success-bg: rgba(74, 222, 128, 0.14);
  --warning: #FBBF24;
  --warning-bg: rgba(251, 191, 36, 0.14);
  --danger: #F87171;
  --danger-bg: rgba(248, 113, 113, 0.14);
  --info: #60A5FA;
  --info-bg: rgba(96, 165, 250, 0.14);
  --shadow-ambient: rgba(0, 0, 0, 0.36);
}

*, *::before, *::after {
  box-sizing: border-box;
}

html, body {
  margin: 0;
  padding: 0;
  min-height: 100%;
  background-color: var(--bg-paper);
  color: var(--text-primary);
  font: 14px/1.5 -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  -webkit-font-smoothing: antialiased;
}

a {
  color: inherit;
  text-decoration: none;
}

button, input, select {
  font: inherit;
  color: inherit;
}

.hidden {
  display: none !important;
}

.auth-screen {
  min-height: 100vh;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 72px 16px 32px;
  background-color: var(--bg-paper);
  background-image:
    radial-gradient(circle at 50% 18%, rgba(6, 182, 212, 0.14), transparent 52%),
    radial-gradient(circle at 80% 82%, rgba(37, 99, 235, 0.08), transparent 48%);
  position: relative;
}

.auth-topbar {
  position: fixed;
  top: 18px;
  right: 20px;
  display: flex;
  align-items: center;
  gap: 8px;
  z-index: 10;
}

.pill-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: var(--radius-pill);
  border: 1px solid var(--border);
  background-color: var(--bg-card);
  color: var(--text-primary);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  transition: border-color 140ms ease, background-color 140ms ease;
}

.pill-btn:hover {
  background-color: var(--bg-surface-2);
}

.lang-select {
  appearance: none;
  padding: 6px 26px 6px 12px;
  border-radius: var(--radius-pill);
  border: 1px solid var(--border);
  background-color: var(--bg-card);
  color: var(--text-primary);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  outline: none;
  background-image: linear-gradient(45deg, transparent 50%, var(--text-secondary) 50%), linear-gradient(135deg, var(--text-secondary) 50%, transparent 50%);
  background-position: calc(100% - 14px) 52%, calc(100% - 9px) 52%;
  background-size: 5px 5px, 5px 5px;
  background-repeat: no-repeat;
}

.auth-card {
  width: 100%;
  max-width: 440px;
  background-color: var(--bg-card);
  border: 1px solid var(--border);
  border-radius: var(--radius-card);
  padding: 32px 28px 26px;
  box-shadow: 0 22px 60px var(--shadow-ambient);
}

.auth-brand {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  margin-bottom: 20px;
}

.auth-brand h1 {
  margin: 14px 0 6px;
  font-size: 22px;
  font-weight: 700;
  letter-spacing: -0.02em;
  word-break: break-word;
}

.auth-brand p {
  margin: 0;
  font-size: 13px;
  color: var(--text-secondary);
}

.meta-pills {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 6px;
  margin-top: 12px;
}

.badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 10px;
  border-radius: var(--radius-pill);
  font-size: 11.5px;
  font-weight: 600;
  background-color: var(--bg-surface-2);
  color: var(--text-secondary);
  max-width: 100%;
  overflow-wrap: anywhere;
}

.badge-info {
  background-color: var(--info-bg);
  color: var(--info);
}

.badge-success {
  background-color: var(--success-bg);
  color: var(--success);
}

.badge-warning {
  background-color: var(--warning-bg);
  color: var(--warning);
}

.badge-danger {
  background-color: var(--danger-bg);
  color: var(--danger);
}

.field-group {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-bottom: 14px;
}

.field-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary);
}

.input-wrap {
  position: relative;
  display: flex;
  align-items: center;
}

.input {
  width: 100%;
  padding: 9px 12px;
  border-radius: var(--radius-input);
  border: 1px solid var(--border);
  background-color: var(--bg-surface-2);
  color: var(--text-primary);
  outline: none;
  transition: border-color 140ms ease, background-color 140ms ease;
}

.input:focus {
  border-color: var(--accent);
  background-color: var(--bg-card);
}

.input.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12.5px;
}

.pw-toggle {
  position: absolute;
  right: 8px;
  background: transparent;
  border: 0;
  padding: 4px 6px;
  border-radius: 8px;
  color: var(--text-muted);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
}

.pw-toggle:hover {
  color: var(--text-primary);
}

.pw-strength {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 2px;
  min-height: 16px;
}

.pw-strength-bar {
  flex: 1;
  display: flex;
  gap: 4px;
}

.pw-strength-seg {
  height: 4px;
  flex: 1;
  border-radius: 999px;
  background-color: var(--border);
  transition: background-color 160ms ease;
}

.pw-strength-seg.weak { background-color: var(--danger); }
.pw-strength-seg.medium { background-color: var(--warning); }
.pw-strength-seg.strong { background-color: var(--success); }

.pw-strength-label {
  font-size: 11px;
  font-weight: 600;
  min-width: 34px;
  text-align: right;
  color: var(--text-muted);
}

.pw-strength-label.weak { color: var(--danger); }
.pw-strength-label.medium { color: var(--warning); }
.pw-strength-label.strong { color: var(--success); }

.alert-box {
  border-radius: var(--radius-input);
  padding: 10px 12px;
  font-size: 12.5px;
  margin-bottom: 14px;
  background-color: var(--danger-bg);
  color: var(--danger);
  border: 1px solid rgba(220, 38, 38, 0.22);
  word-break: break-word;
}

.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  border: 0;
  border-radius: var(--radius-pill);
  background-color: var(--accent);
  color: var(--accent-text);
  padding: 10px 18px;
  font-size: 13.5px;
  font-weight: 600;
  cursor: pointer;
  transition: opacity 140ms ease, transform 80ms ease;
}

.btn:hover:not(:disabled) {
  opacity: 0.92;
}

.btn:active:not(:disabled) {
  transform: scale(0.99);
}

.btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.btn-full {
  width: 100%;
  height: 42px;
}

.btn-secondary {
  background-color: var(--bg-surface-2);
  color: var(--text-primary);
  border: 1px solid var(--border);
}

.btn-sm {
  padding: 7px 14px;
  font-size: 12.5px;
}

.connect-box {
  margin-top: 18px;
  padding: 14px;
  border-radius: 16px;
  background-color: var(--bg-surface-2);
  border: 1px solid var(--border);
}

.connect-box-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary);
  margin-bottom: 8px;
}

.copy-row {
  display: flex;
  gap: 8px;
  align-items: center;
}

.copy-row .input {
  flex: 1;
  background-color: var(--bg-card);
  padding: 7px 10px;
}

.connect-actions {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 10px;
}

.auth-footer {
  margin-top: 20px;
  padding-top: 16px;
  border-top: 1px solid var(--border);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-size: 12.5px;
  color: var(--text-secondary);
  flex-wrap: wrap;
}

.auth-footer a {
  color: var(--text-primary);
  font-weight: 600;
  text-decoration: underline;
}

.subtle-link {
  display: block;
  text-align: center;
  margin-top: 12px;
  font-size: 12.5px;
  color: var(--text-secondary);
}

.subtle-link:hover {
  color: var(--text-primary);
  text-decoration: underline;
}

.error-state {
  text-align: center;
  padding: 6px 0 4px;
}

.error-state p {
  color: var(--text-secondary);
  font-size: 13.5px;
  margin: 0 0 20px;
  line-height: 1.6;
}

.rok-living-logo {
  display: block;
}

@keyframes rok-breathe {
  0%, 100% { transform: scale(1); }
  50% { transform: scale(1.03); }
}

.rok-logo-breathe {
  transform-origin: 512px 512px;
  animation: rok-breathe 4.2s ease-in-out infinite;
}

@keyframes rok-orbit {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}

.rok-logo-orbit {
  transform-origin: 512px 512px;
  animation: rok-orbit 18s linear infinite;
}

@media (prefers-reduced-motion: reduce) {
  .rok-logo-breathe,
  .rok-logo-orbit {
    animation: none;
  }
}
`;

const INVALID_COPY: Record<
  InviteInvalidReason,
  { badgeCls: string; badgeZh: string; badgeEn: string; titleZh: string; titleEn: string; descZh: string; descEn: string }
> = {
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
};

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
    const info = INVALID_COPY[opts.resolution.reason];
    bodyInner = `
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
    const primaryHref = opts.webClientAvailable ? '/web/' : '/web/login';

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

      <form id="inviteForm" novalidate>
        <div class="field-group">
          <label class="field-label" for="invUsername" id="lblUsername">用户名</label>
          <input class="input" id="invUsername" name="username" required minlength="1" maxlength="64" autocomplete="username" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="输入用户名（例如：alice）" />
        </div>
        <div class="field-group">
          <label class="field-label" for="invDisplayName" id="lblDisplayName">显示名称（可选）</label>
          <input class="input" id="invDisplayName" name="displayName" maxlength="80" autocomplete="name" placeholder="例如：Alice" />
        </div>
        <div class="field-group">
          <label class="field-label" for="invPassword" id="lblPassword">登录密码</label>
          <div class="input-wrap">
            <input class="input" id="invPassword" type="password" name="password" required minlength="8" maxlength="128" autocomplete="new-password" placeholder="至少 8 位字符" style="padding-right:38px" />
            <button type="button" class="pw-toggle" id="togglePw" aria-label="Toggle password">${EYE_SVG}</button>
          </div>
          <div class="pw-strength" id="pwStrength">
            <div class="pw-strength-bar">
              <div class="pw-strength-seg" id="pwSeg1"></div>
              <div class="pw-strength-seg" id="pwSeg2"></div>
              <div class="pw-strength-seg" id="pwSeg3"></div>
            </div>
            <span class="pw-strength-label" id="pwStrengthLabel"></span>
          </div>
        </div>
        <div class="field-group">
          <label class="field-label" for="invConfirmPassword" id="lblConfirmPassword">确认密码</label>
          <div class="input-wrap">
            <input class="input" id="invConfirmPassword" type="password" name="confirmPassword" required minlength="8" maxlength="128" autocomplete="new-password" placeholder="再次输入登录密码" style="padding-right:38px" />
            <button type="button" class="pw-toggle" id="toggleConfirmPw" aria-label="Toggle confirm password">${EYE_SVG}</button>
          </div>
        </div>
        <div class="alert-box hidden" id="invError" role="alert"></div>
        <button type="submit" class="btn btn-full" id="invSubmitBtn">创建账号并加入</button>
      </form>

      <section id="invSuccess" class="hidden" aria-live="polite">
        <div style="text-align:center;margin-bottom:16px">
          <span class="badge badge-success" id="successBadge">账号已创建</span>
          <p id="successText" style="margin:10px 0 0;font-size:13.5px;color:var(--text-secondary);line-height:1.6"></p>
        </div>
        <a class="btn btn-full" id="successPrimaryBtn" href="${primaryHref}">${opts.webClientAvailable ? '立即进入工作区' : '前往网页版登录'}</a>
        <div class="connect-box">
          <div class="connect-box-title" id="connectBoxTitle">在桌面端或移动端登录</div>
          <div class="copy-row">
            <input class="input mono" id="hostOriginInput" readonly value="${safeOrigin}" />
            <button type="button" class="btn btn-secondary btn-sm" id="copyHostBtn">复制</button>
          </div>
          <div class="connect-actions">
            <a class="btn btn-secondary btn-sm" id="openAppBtn" href="${safeDeepLink}">在 RokBot 客户端中打开</a>
          </div>
        </div>
        <a class="subtle-link hidden" id="switchAccountLink" href="/web/login">使用其他账号登录 (/web/login)</a>
      </section>

      <div class="auth-footer" id="inviteFooter">
        <span id="footerHint">已有账号？</span>
        <a href="/web/login" id="footerLoginLink">前往登录 (/web/login) →</a>
      </div>`;
  }

  const clientScript = `
(function () {
  var CFG = ${safeJsonForScript(bootstrap)};
  var INVALID_TEXT = ${safeJsonForScript(INVALID_COPY)};

  var lang = (function () {
    try {
      var saved = localStorage.getItem('rokbot_invite_lang');
      if (saved === 'zh' || saved === 'en') return saved;
    } catch (e) {}
    return /^zh/i.test(navigator.language || '') ? 'zh' : 'en';
  })();

  function t(zh, en) {
    return lang === 'zh' ? zh : en;
  }

  function currentTheme() {
    return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
  }

  function updateThemeBtn() {
    var btn = document.getElementById('themeToggleBtn');
    if (!btn) return;
    var dark = currentTheme() === 'dark';
    btn.innerHTML = (dark ? CFG.icons.sun : CFG.icons.moon) + '<span>' + (dark ? t('浅色', 'Light') : t('深色', 'Dark')) + '</span>';
  }

  function toggleTheme() {
    var next = currentTheme() === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    document.documentElement.style.colorScheme = next;
    document.documentElement.style.background = next === 'dark' ? '#141414' : '#FCFCFC';
    try { localStorage.setItem('rokbot_admin_theme', next); } catch (e) {}
    updateThemeBtn();
  }

  function setText(id, val) {
    var el = document.getElementById(id);
    if (el) el.textContent = val;
  }

  function setPlaceholder(id, val) {
    var el = document.getElementById(id);
    if (el) el.placeholder = val;
  }

  function formatExpiry(ms) {
    if (!ms) return '';
    try {
      var d = new Date(ms);
      var locale = lang === 'zh' ? 'zh-CN' : 'en-US';
      var s = d.toLocaleString(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
      return t('有效期至 ' + s, 'Expires ' + s);
    } catch (e) {
      return '';
    }
  }

  function computeStrength(pw) {
    var s = String(pw || '');
    if (!s) return { score: 0, cls: '', label: '' };
    var classes = 0;
    if (/[a-z]/.test(s)) classes++;
    if (/[A-Z]/.test(s)) classes++;
    if (/[0-9]/.test(s)) classes++;
    if (/[^A-Za-z0-9]/.test(s)) classes++;
    var score = 1;
    if (s.length >= 8 && (classes >= 2 || s.length >= 10)) score = 2;
    if (s.length >= 10 && classes >= 3) score = 3;
    else if (s.length >= 14 && classes >= 2) score = 3;
    if (s.length < 8) score = 1;
    if (score === 1) return { score: 1, cls: 'weak', label: t('弱', 'Weak') };
    if (score === 2) return { score: 2, cls: 'medium', label: t('中', 'Fair') };
    return { score: 3, cls: 'strong', label: t('强', 'Strong') };
  }

  function updateStrength() {
    var pwEl = document.getElementById('invPassword');
    var st = computeStrength(pwEl ? pwEl.value : '');
    for (var i = 1; i <= 3; i++) {
      var seg = document.getElementById('pwSeg' + i);
      if (seg) seg.className = 'pw-strength-seg' + (i <= st.score ? ' ' + st.cls : '');
    }
    var lbl = document.getElementById('pwStrengthLabel');
    if (lbl) {
      lbl.className = 'pw-strength-label' + (st.cls ? ' ' + st.cls : '');
      lbl.textContent = st.label;
    }
  }

  function translateError(raw, status) {
    var msg = String(raw || '').toLowerCase();
    if (status === 429 || msg.indexOf('too many') >= 0) {
      return t('请求过于频繁，请稍后再试。', 'Too many attempts. Please wait a moment and try again.');
    }
    if (msg.indexOf('username already exists') >= 0) {
      return t('该用户名已被占用，请换一个用户名。', 'That username is already taken. Please choose another.');
    }
    if (msg.indexOf('username must be') >= 0) {
      return t('用户名长度需在 1 到 64 个字符之间。', 'Username must be between 1 and 64 characters.');
    }
    if (msg.indexOf('password must be') >= 0) {
      return t('密码长度需在 8 到 128 个字符之间。', 'Password must be between 8 and 128 characters.');
    }
    if (msg.indexOf('revoked') >= 0) {
      return t('此邀请链接已被撤销，无法继续注册。', 'This invite link has been revoked.');
    }
    if (msg.indexOf('expired') >= 0) {
      return t('此邀请链接已过期，请联系管理员重新发送。', 'This invite link has expired. Please ask your admin for a new one.');
    }
    if (msg.indexOf('usage limit') >= 0) {
      return t('此邀请链接已达使用上限。', 'This invite link has reached its usage limit.');
    }
    if (msg.indexOf('invite not found') >= 0) {
      return t('找不到此邀请链接。', 'Invite link not found.');
    }
    if (raw) return String(raw);
    return t('注册失败（HTTP ' + status + '），请稍后重试。', 'Sign-up failed (HTTP ' + status + '). Please try again.');
  }

  var lastSuccessUser = null;
  var lastAutoLoggedIn = false;

  function updateSuccessCopy() {
    if (!lastSuccessUser) return;
    setText('successBadge', t('账号已创建', 'Account Created'));
    var roleText = lastSuccessUser.role === 'admin' ? t('管理员', 'Admin') : t('普通成员', 'Member');
    setText(
      'successText',
      t(
        '账号 @' + lastSuccessUser.username + '（' + roleText + '）已准备就绪。',
        'Account @' + lastSuccessUser.username + ' (' + roleText + ') is ready.',
      ),
    );
    var primaryBtn = document.getElementById('successPrimaryBtn');
    var switchLink = document.getElementById('switchAccountLink');
    if (lastAutoLoggedIn && CFG.webClientAvailable) {
      if (primaryBtn) {
        primaryBtn.href = '/web/';
        primaryBtn.textContent = t('立即进入工作区', 'Open Workspace');
      }
      if (switchLink) {
        switchLink.classList.remove('hidden');
        switchLink.textContent = t('使用其他账号登录 (/web/login)', 'Sign in with another account (/web/login)');
      }
    } else {
      if (primaryBtn) {
        primaryBtn.href = '/web/login';
        primaryBtn.textContent = t('前往网页版登录', 'Go to Web Login');
      }
      if (switchLink) switchLink.classList.add('hidden');
    }
    setText('connectBoxTitle', t('在桌面端或移动端登录', 'Connect Desktop or Mobile App'));
    setText('copyHostBtn', t('复制', 'Copy'));
    setText('openAppBtn', t('在 RokBot 客户端中打开', 'Open in RokBot App'));
  }

  function applyLang() {
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
    var sel = document.getElementById('langSelect');
    if (sel) sel.value = lang;
    updateThemeBtn();

    if (!CFG.valid) {
      var info = INVALID_TEXT[CFG.reason] || INVALID_TEXT.not_found;
      document.title = t('邀请链接不可用 · RokBot', 'Invite Unavailable · RokBot');
      setText('invalidBadge', t(info.badgeZh, info.badgeEn));
      setText('invalidTitle', t(info.titleZh, info.titleEn));
      setText('invalidDesc', t(info.descZh, info.descEn));
      setText('invalidLoginBtn', t('已有账号？前往登录', 'Already have an account? Sign in'));
      return;
    }

    document.title = t('加入 ' + CFG.hostName + ' · RokBot', 'Join ' + CFG.hostName + ' · RokBot');
    setText('inviteTitle', t('加入 ' + CFG.hostName, 'Join ' + CFG.hostName));
    setText('inviteSubtitle', t('设置你的账号与密码以加入此 RokBot 主机', 'Create your account to join this RokBot Host'));
    setText('metaRole', CFG.role === 'admin' ? t('管理员', 'Admin') : t('普通成员', 'Member'));
    if (CFG.maxUses > 1) {
      setText('metaUses', t('剩余 ' + CFG.remainingUses + ' / ' + CFG.maxUses + ' 次', CFG.remainingUses + ' / ' + CFG.maxUses + ' uses left'));
    }
    if (CFG.expiresAtMs) {
      var expEl = document.getElementById('metaExpires');
      if (expEl) {
        var expText = formatExpiry(CFG.expiresAtMs);
        if (expText) {
          expEl.textContent = expText;
          expEl.classList.remove('hidden');
        }
      }
    }
    setText('lblUsername', t('用户名', 'Username'));
    setPlaceholder('invUsername', t('输入用户名（例如：alice）', 'Enter username (e.g. alice)'));
    setText('lblDisplayName', t('显示名称（可选）', 'Display Name (optional)'));
    setPlaceholder('invDisplayName', t('例如：Alice', 'e.g. Alice'));
    setText('lblPassword', t('登录密码', 'Password'));
    setPlaceholder('invPassword', t('至少 8 位字符', 'At least 8 characters'));
    setText('lblConfirmPassword', t('确认密码', 'Confirm Password'));
    setPlaceholder('invConfirmPassword', t('再次输入登录密码', 'Re-enter your password'));
    var submitBtn = document.getElementById('invSubmitBtn');
    if (submitBtn && !submitBtn.disabled) {
      submitBtn.textContent = t('创建账号并加入', 'Create Account & Join');
    }
    setText('footerHint', t('已有账号？', 'Already have an account?'));
    setText('footerLoginLink', t('前往登录 (/web/login) →', 'Sign in (/web/login) →'));
    updateStrength();
    updateSuccessCopy();
  }

  function showError(msg) {
    var box = document.getElementById('invError');
    if (!box) return;
    if (!msg) {
      box.textContent = '';
      box.classList.add('hidden');
      return;
    }
    box.textContent = msg;
    box.classList.remove('hidden');
  }

  function bindPwToggle(btnId, inputId) {
    var btn = document.getElementById(btnId);
    var inp = document.getElementById(inputId);
    if (!btn || !inp) return;
    btn.onclick = function () {
      var show = inp.type === 'password';
      inp.type = show ? 'text' : 'password';
      btn.innerHTML = show ? CFG.icons.eyeOff : CFG.icons.eye;
      inp.focus();
    };
  }

  var themeBtn = document.getElementById('themeToggleBtn');
  if (themeBtn) themeBtn.onclick = toggleTheme;

  var langSel = document.getElementById('langSelect');
  if (langSel) {
    langSel.onchange = function () {
      lang = this.value === 'en' ? 'en' : 'zh';
      try { localStorage.setItem('rokbot_invite_lang', lang); } catch (e) {}
      applyLang();
    };
  }

  bindPwToggle('togglePw', 'invPassword');
  bindPwToggle('toggleConfirmPw', 'invConfirmPassword');

  var pwInput = document.getElementById('invPassword');
  if (pwInput) pwInput.oninput = updateStrength;

  var copyBtn = document.getElementById('copyHostBtn');
  if (copyBtn) {
    copyBtn.onclick = function () {
      var val = CFG.publicOrigin;
      var done = function () {
        copyBtn.textContent = t('已复制', 'Copied');
        setTimeout(function () { copyBtn.textContent = t('复制', 'Copy'); }, 1800);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(val).then(done).catch(function () {
          var inp = document.getElementById('hostOriginInput');
          if (inp) { inp.select(); try { document.execCommand('copy'); } catch (e) {} done(); }
        });
      } else {
        var inp = document.getElementById('hostOriginInput');
        if (inp) { inp.select(); try { document.execCommand('copy'); } catch (e) {} done(); }
      }
    };
  }

  var form = document.getElementById('inviteForm');
  if (form) {
    form.onsubmit = async function (e) {
      e.preventDefault();
      showError('');
      var usernameEl = document.getElementById('invUsername');
      var displayEl = document.getElementById('invDisplayName');
      var passEl = document.getElementById('invPassword');
      var confirmEl = document.getElementById('invConfirmPassword');
      var submitBtn = document.getElementById('invSubmitBtn');

      var username = usernameEl ? usernameEl.value.trim() : '';
      var displayName = displayEl ? displayEl.value.trim() : '';
      var password = passEl ? passEl.value : '';
      var confirmPassword = confirmEl ? confirmEl.value : '';

      if (!username || username.length > 64) {
        showError(t('请输入 1 到 64 个字符的用户名。', 'Please enter a username (1–64 characters).'));
        if (usernameEl) usernameEl.focus();
        return;
      }
      if (password.length < 8 || password.length > 128) {
        showError(t('密码长度需在 8 到 128 个字符之间。', 'Password must be between 8 and 128 characters.'));
        if (passEl) passEl.focus();
        return;
      }
      if (password !== confirmPassword) {
        showError(t('两次输入的密码不一致。', 'Passwords do not match.'));
        if (confirmEl) confirmEl.focus();
        return;
      }

      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = t('正在创建账号…', 'Creating account…');
      }

      try {
        var res = await fetch('/api/public/invites/' + encodeURIComponent(CFG.token) + '/accept', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            username: username,
            displayName: displayName || undefined,
            password: password,
            autoLogin: true,
            deviceName: 'Web Browser'
          })
        });
        var data = await res.json().catch(function () { return null; });
        if (!res.ok) {
          throw { status: res.status, message: data && data.error ? data.error : '' };
        }
        lastSuccessUser = (data && data.user) || { username: username, role: CFG.role };
        lastAutoLoggedIn = Boolean(data && data.autoLoggedIn);
        form.classList.add('hidden');
        var footer = document.getElementById('inviteFooter');
        if (footer) footer.classList.add('hidden');
        var successEl = document.getElementById('invSuccess');
        if (successEl) successEl.classList.remove('hidden');
        updateSuccessCopy();
      } catch (err) {
        var status = (err && typeof err.status === 'number') ? err.status : 0;
        var rawMsg = (err && err.message) ? err.message : '';
        showError(status ? translateError(rawMsg, status) : t('网络请求失败，请检查连接后重试。', 'Network error. Please check your connection and try again.'));
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = t('创建账号并加入', 'Create Account & Join');
        }
      }
    };
  }

  applyLang();
})();
`;

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex, nofollow" />
  <meta property="og:title" content="${pageTitle}" />
  <meta property="og:description" content="${ogDesc}" />
  <meta property="og:type" content="website" />
  <title>${pageTitle}</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
  <link rel="shortcut icon" href="/favicon.ico" />
  <script>${PRE_PAINT_THEME_SCRIPT}</script>
  <style>${INVITE_STYLES}</style>
</head>
<body>
  <div class="auth-screen">
    <div class="auth-topbar">
      <button type="button" class="pill-btn" id="themeToggleBtn"></button>
      <select class="lang-select" id="langSelect" aria-label="Language">
        <option value="zh">中文</option>
        <option value="en">English</option>
      </select>
    </div>
    <main class="auth-card">
      ${bodyInner}
    </main>
  </div>
  <script>${clientScript}</script>
</body>
</html>`;
}
