import { INVALID_COPY } from './invalid.js';

function safeJsonForScript(obj: unknown): string {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function renderInviteClientScript(bootstrap: object): string {
  return `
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
}
