import { EYE_SVG } from './icons.js';

export function renderInviteForm(
  opts: { webClientAvailable: boolean },
  safeOrigin: string,
  safeDeepLink: string,
): string {
  const primaryHref = opts.webClientAvailable ? '/web/' : '/web/login';
  return `<form id="inviteForm" novalidate>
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
