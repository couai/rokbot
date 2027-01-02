export const ADMIN_UI_SETUP_JS = `
  var _setupDraft = {
    username: 'admin',
    displayName: 'Admin',
    modelMode: 'apikey',
    presetId: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    apiFormat: 'openai',
    apiKey: '',
    model: 'gpt-4o',
    testResult: null,
    testBusy: false,
    hostWorkspaceDir: '',
    hostFullFs: false,
    remoteExecUrl: '',
    remoteToken: ''
  };

  function computePasswordStrength(pw) {
    var s = String(pw || '');
    if (!s) return { score: 0, label: '', cls: '' };
    var classes = 0;
    if (/[a-z]/.test(s)) classes++;
    if (/[A-Z]/.test(s)) classes++;
    if (/[0-9]/.test(s)) classes++;
    if (/[^A-Za-z0-9]/.test(s)) classes++;

    var score = 1;
    if (s.length >= 6 && (classes >= 2 || s.length >= 10)) score = 2;
    if (s.length >= 10 && classes >= 3) score = 3;
    else if (s.length >= 14 && classes >= 2) score = 3;

    if (score === 1) return { score: 1, label: t('弱', 'Weak'), cls: 'weak' };
    if (score === 2) return { score: 2, label: t('中', 'Fair'), cls: 'medium' };
    return { score: 3, label: t('强', 'Strong'), cls: 'strong' };
  }

  function _renderPwStrengthInner(pw) {
    var st = computePasswordStrength(pw);
    var segs = '';
    for (var i = 1; i <= 3; i++) {
      var segCls = i <= st.score ? (' ' + st.cls) : '';
      segs += '<div class="pw-strength-seg' + segCls + '"></div>';
    }
    return (
      '<div class="pw-strength-bar">' + segs + '</div>' +
      '<span class="pw-strength-label ' + st.cls + '">' + esc(st.label) + '</span>'
    );
  }

  /* ==================== LOGIN SCREEN ==================== */
  function renderLoginScreen() {
    var dark = effectiveTheme() === 'dark';
    var isSetup = !state.initialized;
    if (isSetup) {
      return renderSetupWizard();
    }
    return (
      '<div class="auth-screen">' +
      '<div class="auth-topbar">' +
      '<button type="button" class="pill-btn" id="loginThemeBtn">' +
      RokBotSvg.icon(dark ? 'sun' : 'moon', 14) + '<span>' + (dark ? t('浅色', 'Light') : t('深色', 'Dark')) + '</span>' +
      '</button>' +
      langSelectHtml('loginLangSelect') +
      '</div>' +
      '<div class="auth-card">' +
      '<div class="auth-brand">' +
      RokBotSvg.livingLogo(68, 'login-logo', true) +
      '<h1>' + t('RokBot Host 管理台', 'RokBot Host Admin') + '</h1>' +
      '<p>' + t('登录主机控制台管理模型、连接器与安全策略', 'Sign in to manage models, connectors & security') + '</p>' +
      '</div>' +
      '<form id="authForm">' +
      '<div class="field-group">' +
      '<label class="field-label">' + t('用户名', 'Username') + '</label>' +
      '<input class="input" id="loginUsername" value="' + esc(_setupDraft.username || 'admin') + '" autocomplete="username" required />' +
      '</div>' +
      '<div class="field-group">' +
      '<label class="field-label">' + t('密码', 'Password') + '</label>' +
      '<div class="input-wrap">' +
      '<input class="input" id="loginPassword" type="' + (state.showLoginPw ? 'text' : 'password') + '" placeholder="' + t('输入管理员密码', 'Enter password') + '" autocomplete="current-password" style="padding-right:38px" required />' +
      '<button type="button" class="pw-toggle" id="toggleLoginPw" aria-label="Toggle password">' + RokBotSvg.icon(state.showLoginPw ? 'eyeOff' : 'eye', 16) + '</button>' +
      '</div>' +
      '</div>' +
      '<div id="authError" style="color:var(--danger);font-size:12.5px;min-height:18px;margin-bottom:8px"></div>' +
      '<button type="submit" class="btn btn-pill" style="width:100%;height:42px">' + t('登录管理台', 'Sign In') + '</button>' +
      '</form>' +
      '<div class="auth-footer">' +
      '<span class="badge">' + esc((state.status && state.status.hostVersion) || '0.1.10-native') + '</span>' +
      '<a href="/web/" style="color:var(--text-primary);font-weight:600;text-decoration:underline">' + t('打开工作区 (/web/) →', 'Open Workspace (/web/) →') + '</a>' +
      '</div>' +
      '</div>' +
      '</div>'
    );
  }

  function bindLoginEvents() {
    if (!state.initialized) {
      bindSetupWizardEvents();
      return;
    }
    var themeBtn = document.getElementById('loginThemeBtn');
    if (themeBtn) themeBtn.onclick = toggleTheme;
    var langSel = document.getElementById('loginLangSelect');
    if (langSel) langSel.onchange = function () { void setLang(this.value); };
    var userEl = document.getElementById('loginUsername');
    if (userEl) userEl.oninput = function () { _setupDraft.username = this.value; };
    var pwBtn = document.getElementById('toggleLoginPw');
    if (pwBtn) pwBtn.onclick = function () {
      var pwEl = document.getElementById('loginPassword');
      state.showLoginPw = !state.showLoginPw;
      if (pwEl) pwEl.type = state.showLoginPw ? 'text' : 'password';
      pwBtn.innerHTML = RokBotSvg.icon(state.showLoginPw ? 'eyeOff' : 'eye', 16);
      if (pwEl) pwEl.focus();
    };
    var form = document.getElementById('authForm');
    if (form) form.onsubmit = async function (e) {
      e.preventDefault();
      var errEl = document.getElementById('authError');
      if (errEl) errEl.textContent = '';
      var username = (document.getElementById('loginUsername') && document.getElementById('loginUsername').value.trim()) || 'admin';
      var password = (document.getElementById('loginPassword') && document.getElementById('loginPassword').value) || '';
      try {
        await api('/login', {
          method: 'POST',
          body: JSON.stringify({ username: username, password: password })
        });
        if (typeof boot === 'function') await boot();
      } catch (err) {
        if (errEl) errEl.textContent = (err && err.message) || t('登录失败，请检查账号或密码', 'Sign in failed');
      }
    };
  }

  /* ==================== 4-STEP SETUP WIZARD ==================== */
  function _renderSetupStepper(step) {
    var steps = [
      { num: 1, zh: '创建管理员', en: 'Admin Account' },
      { num: 2, zh: '接入对话模型', en: 'Connect Model' },
      { num: 3, zh: '选择执行环境', en: 'Execution Env' },
      { num: 4, zh: '迁移与完成', en: 'Finish' }
    ];
    var html = '<div class="setup-stepper" role="navigation" aria-label="Setup steps">';
    for (var i = 0; i < steps.length; i++) {
      var s = steps[i];
      var isDone = s.num < step;
      var isAct = s.num === step;
      var cls = 'setup-step' + (isAct ? ' active' : '') + (isDone ? ' done' : '');
      var numContent = isDone ? RokBotSvg.icon('check', 13) : String(s.num);
      html += '<div class="' + cls + '"><span class="setup-step-num">' + numContent + '</span><span>' + esc(t(s.zh, s.en)) + '</span></div>';
      if (i < steps.length - 1) {
        html += '<div class="setup-step-line' + (isDone ? ' done' : '') + '"></div>';
      }
    }
    html += '</div>';
    return html;
  }

  function _renderSetupStep1() {
    var meta = state.sessionMeta || {};
    var tokenVerified = Boolean(meta.isLocalRequest && !meta.setupTokenRequired);
    var tokenFieldHtml = tokenVerified
      ? '<div class="setup-token-ok">' + RokBotSvg.icon('check', 14) + '<span>' + t('本机已自动核验', 'Localhost verified automatically') + '</span></div>'
      : '<div class="field-group">' +
        '<label class="field-label">' + t('一次性初始化令牌 (Setup Token)', 'One-time Setup Token') + '</label>' +
        '<input class="input mono" id="setupTokenInput" value="' + esc(state.setupToken || '') + '" placeholder="RBK-XXXX-XXXX-XXXX" autocomplete="off" required />' +
        '<div style="font-size:11.5px;color:var(--text-muted)">' + t('请从主机终端启动日志或运行 rokbot admin 查看初始化令牌', 'Check Host startup logs or run rokbot admin to obtain the token.') + '</div>' +
        '</div>';

    return (
      '<div class="setup-card">' +
      '<div class="setup-card-head">' +
      '<h1>' + t('创建管理员账号', 'Create Administrator Account') + '</h1>' +
      '<p>' + t('完成本机控制台初始化，启用远程控制、模型路由与多成员客户端登录', 'Initialize your Host console to enable remote control, model routing & client sign-in.') + '</p>' +
      '</div>' +
      tokenFieldHtml +
      '<form id="setupStep1Form">' +
      '<div class="grid-2">' +
      '<div class="field-group">' +
      '<label class="field-label">' + t('用户名', 'Username') + '</label>' +
      '<input class="input" id="setupUsername" value="' + esc(_setupDraft.username || 'admin') + '" autocomplete="username" required />' +
      '</div>' +
      '<div class="field-group">' +
      '<label class="field-label">' + t('显示名称', 'Display Name') + '</label>' +
      '<input class="input" id="setupDisplayName" value="' + esc(_setupDraft.displayName || 'Admin') + '" required />' +
      '</div>' +
      '</div>' +
      '<div class="field-group">' +
      '<label class="field-label">' + t('管理员密码', 'Password') + '</label>' +
      '<div class="input-wrap">' +
      '<input class="input" id="setupPassword" type="' + (state.showLoginPw ? 'text' : 'password') + '" placeholder="' + t('至少 6 位，建议混合大小写、数字与符号', 'At least 6 chars; mix case, digits & symbols') + '" autocomplete="new-password" style="padding-right:38px" required />' +
      '<button type="button" class="pw-toggle" id="toggleSetupPw" aria-label="Toggle password">' + RokBotSvg.icon(state.showLoginPw ? 'eyeOff' : 'eye', 16) + '</button>' +
      '</div>' +
      '<div class="pw-strength" id="setupPwStrength">' + _renderPwStrengthInner('') + '</div>' +
      '</div>' +
      '<div class="field-group">' +
      '<label class="field-label">' + t('确认密码', 'Confirm Password') + '</label>' +
      '<div class="input-wrap">' +
      '<input class="input" id="setupPasswordConfirm" type="' + (state.showLoginPw ? 'text' : 'password') + '" placeholder="' + t('再次输入管理员密码', 'Re-enter password') + '" autocomplete="new-password" style="padding-right:38px" required />' +
      '<button type="button" class="pw-toggle" id="toggleSetupPwConfirm" aria-label="Toggle confirm password">' + RokBotSvg.icon(state.showLoginPw ? 'eyeOff' : 'eye', 16) + '</button>' +
      '</div>' +
      '</div>' +
      '<div id="setupStep1Error" style="color:var(--danger);font-size:12.5px;min-height:18px;margin-bottom:10px"></div>' +
      '<button type="submit" class="btn btn-pill" id="setupStep1Submit" style="width:100%;height:42px">' + t('创建管理员并继续 →', 'Create Admin & Continue →') + '</button>' +
      '</form>' +
      '</div>' +
      '<div class="cli-hint-bar">' +
      RokBotSvg.icon('terminal', 14) +
      '<span>' + t('更习惯命令行？在终端运行', 'Prefer the CLI? Run') + '</span>' +
      '<span class="setup-inline-code">rokbot admin</span>' +
      '<span>' + t('或', 'or') + '</span>' +
      '<span class="setup-inline-code">rokbot config</span>' +
      '<span>' + t('也可完成配置', 'in your terminal.') + '</span>' +
      '</div>'
    );
  }

  function _renderSetupStep2() {
    var mode = _setupDraft.modelMode || 'apikey';
    var presets = PROVIDER_PRESETS.filter(function (p) { return p.id !== 'ollama'; });
    var presetPills = presets.map(function (p) {
      var act = _setupDraft.presetId === p.id;
      return '<button type="button" class="pill-btn' + (act ? ' active' : '') + '" data-setup-preset="' + esc(p.id) + '">' + esc(p.label) + '</button>';
    }).join('');

    var modeTabs =
      '<div class="subtab-bar" style="margin-bottom:16px">' +
      '<button type="button" class="subtab-btn' + (mode === 'apikey' ? ' active' : '') + '" data-setup-model-mode="apikey">' + t('API Key 接入', 'API Key') + '</button>' +
      '<button type="button" class="subtab-btn' + (mode === 'oauth' ? ' active' : '') + '" data-setup-model-mode="oauth">' + t('OAuth 订阅登录', 'OAuth Sign-in') + '</button>' +
      '<button type="button" class="subtab-btn' + (mode === 'ollama' ? ' active' : '') + '" data-setup-model-mode="ollama">' + t('本地 Ollama', 'Local Ollama') + '</button>' +
      '</div>';

    var bodyHtml = '';
    if (mode === 'oauth') {
      bodyHtml =
        '<div style="padding:18px;border-radius:16px;background:var(--bg-sidebar);border:1px solid var(--border);margin-bottom:16px">' +
        '<div class="row" style="gap:10px;margin-bottom:8px">' +
        RokBotSvg.icon('sparkles', 18) +
        '<strong>' + t('通过浏览器 OAuth 快速授权订阅账号', 'Quickly authorize with your OAuth subscription') + '</strong>' +
        '</div>' +
        '<p style="margin:0 0 14px;font-size:13px;color:var(--text-secondary)">' + t('支持 ChatGPT Codex、GitHub Copilot、Gemini CLI 等官方授权流程。你也可以先跳过并在管理台「模型」页随时配置。', 'Supports ChatGPT Codex, GitHub Copilot, Gemini CLI & more. You can also skip now and authorize anytime in Models.') + '</p>' +
        '<button type="button" class="btn btn-secondary btn-pill" id="setupJumpOAuthBtn">' + t('前往 OAuth 授权页面 →', 'Open OAuth Authorization →') + '</button>' +
        '</div>';
    } else {
      bodyHtml =
        (mode === 'apikey' ? '<div class="setup-preset-pills">' + presetPills + '</div>' : '') +
        '<div class="field-group">' +
        '<label class="field-label">' + t('接口地址 (Base URL)', 'Base URL') + '</label>' +
        '<input class="input mono" id="setupModelBaseUrl" value="' + esc(_setupDraft.baseUrl || '') + '" placeholder="https://api.openai.com/v1" />' +
        '</div>' +
        '<div class="grid-2">' +
        '<div class="field-group">' +
        '<label class="field-label">' + t('模型名称 (Model)', 'Model ID') + '</label>' +
        '<input class="input mono" id="setupModelId" value="' + esc(_setupDraft.model || '') + '" placeholder="gpt-4o" />' +
        '</div>' +
        '<div class="field-group">' +
        '<label class="field-label">' + t('协议格式', 'API Format') + '</label>' +
        '<select class="select" id="setupModelFormat">' +
        '<option value="openai"' + (_setupDraft.apiFormat === 'openai' ? ' selected' : '') + '>OpenAI Compatible</option>' +
        '<option value="anthropic"' + (_setupDraft.apiFormat === 'anthropic' ? ' selected' : '') + '>Anthropic Messages</option>' +
        '<option value="openai-responses"' + (_setupDraft.apiFormat === 'openai-responses' ? ' selected' : '') + '>OpenAI Responses</option>' +
        '</select>' +
        '</div>' +
        '</div>' +
        (mode === 'apikey'
          ? '<div class="field-group">' +
            '<label class="field-label">' + t('API Key', 'API Key') + '</label>' +
            '<input class="input mono" id="setupModelApiKey" type="password" value="' + esc(_setupDraft.apiKey || '') + '" placeholder="sk-..." autocomplete="off" />' +
            '</div>'
          : '<div style="font-size:12.5px;color:var(--text-secondary);padding:10px 12px;border-radius:12px;background:var(--bg-surface-2);margin-bottom:14px">' +
            t('本地 Ollama 默认无需 API Key，请确保本机已启动 Ollama 服务。', 'Local Ollama requires no API Key. Ensure Ollama is running locally.') +
            '</div>');
    }

    var testHtml = '';
    if (_setupDraft.testResult) {
      var tr = _setupDraft.testResult;
      testHtml = tr.ok
        ? '<div class="inline-test-result ok">' + RokBotSvg.icon('check', 14) + '<span class="badge badge-success">' + esc(String(tr.latencyMs || 0)) + 'ms</span><span>' + esc(String(tr.replyPreview || tr.reply || t('连接成功', 'Connected')).slice(0, 80)) + '</span></div>'
        : '<div class="inline-test-result err">' + RokBotSvg.icon('alert', 14) + '<span>' + esc(tr.error || tr.message || t('测试失败', 'Test failed')) + '</span></div>';
    }

    return (
      '<div class="setup-card wide">' +
      '<div class="setup-card-head">' +
      '<h1>' + t('接入对话模型', 'Connect a Chat Model') + '</h1>' +
      '<p>' + t('为你的 Bot 配置默认主力模型；你也可以先跳过，使用内置 Demo 模式立即体验', 'Configure your primary model, or skip for now and try Demo mode.') + '</p>' +
      '</div>' +
      modeTabs +
      bodyHtml +
      testHtml +
      '<div id="setupStep2Error" style="color:var(--danger);font-size:12.5px;min-height:18px;margin-top:8px"></div>' +
      '<div class="row" style="margin-top:12px;justify-content:space-between;gap:10px">' +
      '<button type="button" class="btn btn-ghost btn-pill" id="setupSkipModelBtn">' + t('跳过，先用 Demo 模式体验', 'Skip, try Demo mode') + '</button>' +
      '<div class="row" style="gap:8px">' +
      (mode !== 'oauth'
        ? '<button type="button" class="btn btn-secondary btn-pill" id="setupTestModelBtn"' + (_setupDraft.testBusy ? ' disabled' : '') + '>' + (_setupDraft.testBusy ? t('测试中...', 'Testing...') : t('测试连接', 'Test')) + '</button>'
        : '') +
      '<button type="button" class="btn btn-pill" id="setupSaveModelBtn">' + t('保存并继续 →', 'Save & Continue →') + '</button>' +
      '</div>' +
      '</div>' +
      '</div>'
    );
  }

  function _renderSetupStep3() {
    var mode = state.setupBoxMode || 'host';
    var cards = [
      {
        id: 'none',
        icon: 'shield',
        badge: t('最安全', 'Safest'),
        title: t('纯对话模式 (None)', 'Chat Only (None)'),
        desc: t('禁用终端与文件系统工具，适合纯知识问答与轻量客服。', 'Disables shell & filesystem tools. Ideal for chat-only bots.')
      },
      {
        id: 'host',
        icon: 'terminal',
        badge: t('推荐', 'Recommended'),
        title: t('本机工作区 (Host)', 'Local Host (Host)'),
        desc: t('在本机受控工作区目录内运行命令与文件操作。', 'Runs commands & files inside a scoped local workspace.')
      },
      {
        id: 'local',
        icon: 'box',
        badge: t('隔离', 'Isolated'),
        title: t('本机 / 容器 Box (Local)', 'Local / Container Box'),
        desc: t('连接本机内置或独立容器 boxd 沙箱，支持后续扩展 Instabox 与多节点。', 'Connects the built-in local or container boxd sandbox, extendable with Instabox & multi-node Boxes.')
      }
    ];

    var cardsHtml = '<div class="mode-cards-grid">' + cards.map(function (c) {
      var sel = mode === c.id;
      return (
        '<button type="button" class="mode-card' + (sel ? ' selected' : '') + '" data-setup-box-mode="' + esc(c.id) + '">' +
        '<span class="mode-card-badge">' + esc(c.badge) + '</span>' +
        '<span class="icon-tile">' + RokBotSvg.icon(c.icon, 18) + '</span>' +
        '<strong style="font-size:14px;color:var(--text-primary)">' + esc(c.title) + '</strong>' +
        '<span style="font-size:12.5px;color:var(--text-secondary);line-height:1.45">' + esc(c.desc) + '</span>' +
        '</button>'
      );
    }).join('') + '</div>';

    var extraHtml = '';
    if (mode === 'host') {
      extraHtml =
        '<div class="field-group">' +
        '<label class="field-label">' + t('默认工作区目录（留空使用系统默认）', 'Workspace Directory (optional)') + '</label>' +
        '<input class="input mono" id="setupBoxWorkspace" value="' + esc(_setupDraft.hostWorkspaceDir || '') + '" placeholder="~/rokbot-workspace" />' +
        '</div>' +
        '<div class="row" style="justify-content:space-between;padding:10px 14px;border-radius:12px;background:var(--bg-surface-2);border:1px solid var(--border-subtle)">' +
        '<div>' +
        '<div style="font-size:13px;font-weight:600">' + t('允许访问完整文件系统 (hostFullFs)', 'Allow Full Filesystem (hostFullFs)') + '</div>' +
        '<div style="font-size:12px;color:var(--text-secondary)">' + t('仅在个人可信主机上开启，否则建议限制在工作区内', 'Only enable on trusted personal hosts.') + '</div>' +
        '</div>' +
        switchHtml('setupBoxFullFs', Boolean(_setupDraft.hostFullFs), '') +
        '</div>' +
        (_setupDraft.hostFullFs
          ? '<div class="danger-callout">' + RokBotSvg.icon('alert', 16) + '<div><strong>' + t('安全提示：', 'Security Notice: ') + '</strong>' + t('开启后 Bot 可读写当前系统用户有权访问的全部目录，请配合自动审批规则谨慎使用。', 'Bots will be able to access all files permitted by the OS user.') + '</div></div>'
          : '');
    } else if (mode === 'local' || mode === 'remote') {
      extraHtml =
        '<div class="grid-2">' +
        '<div class="field-group">' +
        '<label class="field-label">' + t('本机 / 容器 Box Exec URL', 'Box Exec URL') + '</label>' +
        '<input class="input mono" id="setupBoxRemoteUrl" value="' + esc(_setupDraft.remoteExecUrl || '') + '" placeholder="http://box-native:1337" />' +
        '</div>' +
        '<div class="field-group">' +
        '<label class="field-label">' + t('访问令牌 (可选)', 'Access Token (optional)') + '</label>' +
        '<input class="input mono" id="setupBoxRemoteToken" type="password" value="' + esc(_setupDraft.remoteToken || '') + '" placeholder="Bearer token" />' +
        '</div>' +
        '</div>';
    }

    return (
      '<div class="setup-card wide">' +
      '<div class="setup-card-head">' +
      '<h1>' + t('选择执行环境', 'Choose Execution Environment') + '</h1>' +
      '<p>' + t('决定 Bot 执行命令行、代码与文件操作时的隔离边界，之后可在「执行环境」页面随时调整', 'Choose how Bot tools are isolated. You can change this anytime in Execution Env.') + '</p>' +
      '</div>' +
      cardsHtml +
      extraHtml +
      '<div id="setupStep3Error" style="color:var(--danger);font-size:12.5px;min-height:18px;margin-top:10px"></div>' +
      '<div class="row" style="margin-top:10px;justify-content:space-between">' +
      '<button type="button" class="btn btn-secondary btn-pill" id="setupBackTo2Btn">' + t('← 返回上一步', '← Back') + '</button>' +
      '<button type="button" class="btn btn-pill" id="setupSaveBoxBtn">' + t('保存并继续 →', 'Save & Continue →') + '</button>' +
      '</div>' +
      '</div>'
    );
  }

  function _renderSetupStep4() {
    var publicUrl = (state.sessionMeta && state.sessionMeta.publicUrl) || window.location.origin;
    var connectUri = 'rokbot-local://connect?url=' + encodeURIComponent(publicUrl);
    return (
      '<div class="setup-card wide">' +
      '<div class="setup-card-head">' +
      '<div class="setup-token-ok" style="margin-bottom:10px">' + RokBotSvg.icon('check', 14) + '<span>' + t('Host 初始化完成', 'Host Ready') + '</span></div>' +
      '<h1>' + t('迁移与开始使用', 'Migrate & Launch') + '</h1>' +
      '<p>' + t('扫描二维码连接桌面或移动端客户端，或从旧版 RokBot Host 一键迁移数据', 'Scan to connect your desktop or mobile client, or migrate from a legacy Host.') + '</p>' +
      '</div>' +
      '<div class="setup-finish-grid">' +
      '<div>' +
      '<div style="font-size:12px;font-weight:600;color:var(--text-secondary);margin-bottom:6px">' + t('客户端连接地址', 'Client Connection URL') + '</div>' +
      '<div class="row" style="gap:8px;margin-bottom:10px">' +
      '<span class="setup-inline-code" style="font-size:12.5px;padding:6px 10px" data-private="1">' + esc(publicUrl) + '</span>' +
      '<button type="button" class="btn btn-secondary btn-sm btn-pill" id="setupCopyUrlBtn">' + RokBotSvg.icon('copy', 13) + '<span>' + t('复制', 'Copy') + '</span></button>' +
      '</div>' +
      '<div style="font-size:12.5px;color:var(--text-secondary)">' + t('客户端请使用管理员或成员账号密码登录。', 'Sign in on clients with your admin or member credentials.') + '</div>' +
      '</div>' +
      '<div class="qr-box">' + (RokBotSvg.qrSvg(connectUri, 136) || '<div style="width:136px;height:136px;display:flex;align-items:center;justify-content:center;text-align:center;font-size:11.5px;color:var(--text-muted);padding:10px">' + t('地址过长，请直接复制链接', 'URL too long for QR; copy link instead') + '</div>') + '</div>' +
      '</div>' +
      '<div class="card" style="background:var(--bg-sidebar);margin-bottom:18px;display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap">' +
      '<div>' +
      '<strong style="font-size:14px">' + t('已有旧版 Host 数据？', 'Coming from a legacy Host?') + '</strong>' +
      '<div style="font-size:12.5px;color:var(--text-secondary);margin-top:2px">' + t('一键导入历史会话、Bot 人格与模型配置，安全只读预览后写入', 'Import conversations, Bot personas & model settings with preview.') + '</div>' +
      '</div>' +
      '<button type="button" class="btn btn-secondary btn-pill" id="setupMigrateBtn">' + t('从旧版 Host 一键迁移', 'Migrate from Legacy Host') + '</button>' +
      '</div>' +
      '<div class="row" style="justify-content:flex-end;gap:10px">' +
      '<a href="/web/" class="btn btn-secondary btn-pill">' + t('打开工作区 (/web/)', 'Open Workspace (/web/)') + '</a>' +
      '<button type="button" class="btn btn-pill" id="setupEnterAdminBtn">' + t('进入 Host 管理台', 'Enter Admin Console') + '</button>' +
      '</div>' +
      '</div>'
    );
  }

  function renderSetupWizard() {
    var dark = effectiveTheme() === 'dark';
    var step = Math.max(1, Math.min(4, Number(state.setupStep || 1)));
    var contentHtml = step === 1 ? _renderSetupStep1()
      : step === 2 ? _renderSetupStep2()
      : step === 3 ? _renderSetupStep3()
      : _renderSetupStep4();

    var mascotsHtml =
      '<div class="setup-mascot-layer" aria-hidden="true">' +
      '<div class="setup-mascot setup-mascot-tl">' + RokBotSvg.botAvatar('orb', '#06B6D4', 86, 'blob') + '</div>' +
      '<div class="setup-mascot setup-mascot-tr">' + RokBotSvg.botAvatar('antenna', '#7C3AED', 74, 'cloud') + '</div>' +
      '<div class="setup-mascot setup-mascot-bl">' + RokBotSvg.botAvatar('visor', '#F97316', 78, 'tile') + '</div>' +
      '<div class="setup-mascot setup-mascot-br">' + RokBotSvg.botAvatar('chassis', '#10B981', 82, 'hex') + '</div>' +
      '</div>';

    return (
      '<div class="setup-screen">' +
      mascotsHtml +
      '<header class="setup-topbar">' +
      '<div class="setup-topbar-brand">' +
      RokBotSvg.livingLogo(32, 'setup-logo', true) +
      '<span>' + t('RokBot Host 初始化', 'RokBot Host Setup') + '</span>' +
      '<span class="badge">' + esc((state.status && state.status.hostVersion) || '0.1.10-native') + '</span>' +
      '</div>' +
      '<div class="setup-topbar-actions">' +
      '<button type="button" class="pill-btn" id="setupThemeBtn">' +
      RokBotSvg.icon(dark ? 'sun' : 'moon', 14) + '<span>' + (dark ? t('浅色', 'Light') : t('深色', 'Dark')) + '</span>' +
      '</button>' +
      langSelectHtml('setupLangSelect') +
      '</div>' +
      '</header>' +
      '<main class="setup-body">' +
      _renderSetupStepper(step) +
      contentHtml +
      '</main>' +
      '</div>'
    );
  }

  function _syncSetupModelDraftFromDom() {
    var bEl = document.getElementById('setupModelBaseUrl');
    var mEl = document.getElementById('setupModelId');
    var fEl = document.getElementById('setupModelFormat');
    var kEl = document.getElementById('setupModelApiKey');
    if (bEl) _setupDraft.baseUrl = bEl.value.trim();
    if (mEl) _setupDraft.model = mEl.value.trim();
    if (fEl) _setupDraft.apiFormat = fEl.value;
    if (kEl) _setupDraft.apiKey = kEl.value;
  }

  function _syncSetupBoxDraftFromDom() {
    var wsEl = document.getElementById('setupBoxWorkspace');
    var ffEl = document.getElementById('setupBoxFullFs');
    var ruEl = document.getElementById('setupBoxRemoteUrl');
    var rtEl = document.getElementById('setupBoxRemoteToken');
    if (wsEl) _setupDraft.hostWorkspaceDir = wsEl.value.trim();
    if (ffEl) _setupDraft.hostFullFs = Boolean(ffEl.checked);
    if (ruEl) _setupDraft.remoteExecUrl = ruEl.value.trim();
    if (rtEl) _setupDraft.remoteToken = rtEl.value;
  }

  function bindSetupWizardEvents() {
    var themeBtn = document.getElementById('setupThemeBtn');
    if (themeBtn) themeBtn.onclick = function () {
      _syncSetupModelDraftFromDom();
      _syncSetupBoxDraftFromDom();
      toggleTheme();
    };
    var langSel = document.getElementById('setupLangSelect');
    if (langSel) langSel.onchange = function () {
      _syncSetupModelDraftFromDom();
      _syncSetupBoxDraftFromDom();
      void setLang(this.value);
    };

    var step = Math.max(1, Math.min(4, Number(state.setupStep || 1)));

    if (step === 1) {
      var tokEl = document.getElementById('setupTokenInput');
      if (tokEl) tokEl.oninput = function () { state.setupToken = this.value; };
      var uEl = document.getElementById('setupUsername');
      if (uEl) uEl.oninput = function () { _setupDraft.username = this.value; };
      var dnEl = document.getElementById('setupDisplayName');
      if (dnEl) dnEl.oninput = function () { _setupDraft.displayName = this.value; };

      var pwEl = document.getElementById('setupPassword');
      var strengthEl = document.getElementById('setupPwStrength');
      if (pwEl && strengthEl) {
        pwEl.oninput = function () {
          strengthEl.innerHTML = _renderPwStrengthInner(this.value);
        };
      }

      var toggleBoth = function () {
        state.showLoginPw = !state.showLoginPw;
        var p1 = document.getElementById('setupPassword');
        var p2 = document.getElementById('setupPasswordConfirm');
        var b1 = document.getElementById('toggleSetupPw');
        var b2 = document.getElementById('toggleSetupPwConfirm');
        var ic = RokBotSvg.icon(state.showLoginPw ? 'eyeOff' : 'eye', 16);
        if (p1) p1.type = state.showLoginPw ? 'text' : 'password';
        if (p2) p2.type = state.showLoginPw ? 'text' : 'password';
        if (b1) b1.innerHTML = ic;
        if (b2) b2.innerHTML = ic;
      };
      var pwBtn1 = document.getElementById('toggleSetupPw');
      if (pwBtn1) pwBtn1.onclick = toggleBoth;
      var pwBtn2 = document.getElementById('toggleSetupPwConfirm');
      if (pwBtn2) pwBtn2.onclick = toggleBoth;

      var form = document.getElementById('setupStep1Form');
      if (form) form.onsubmit = async function (e) {
        e.preventDefault();
        var errEl = document.getElementById('setupStep1Error');
        if (errEl) errEl.textContent = '';
        var username = (document.getElementById('setupUsername') && document.getElementById('setupUsername').value.trim()) || 'admin';
        var displayName = (document.getElementById('setupDisplayName') && document.getElementById('setupDisplayName').value.trim()) || 'Admin';
        var password = (document.getElementById('setupPassword') && document.getElementById('setupPassword').value) || '';
        var confirmPw = (document.getElementById('setupPasswordConfirm') && document.getElementById('setupPasswordConfirm').value) || '';
        var tokenInput = document.getElementById('setupTokenInput');
        var setupToken = tokenInput ? tokenInput.value.trim() : (state.setupToken || '');

        if (password.length < 6) {
          if (errEl) errEl.textContent = t('密码长度至少需要 6 位', 'Password must be at least 6 characters.');
          return;
        }
        if (password !== confirmPw) {
          if (errEl) errEl.textContent = t('两次输入的密码不一致', 'Passwords do not match.');
          return;
        }

        var submitBtn = document.getElementById('setupStep1Submit');
        if (submitBtn) submitBtn.disabled = true;
        try {
          await api('/setup', {
            method: 'POST',
            body: JSON.stringify({
              username: username,
              displayName: displayName,
              password: password,
              setupToken: setupToken
            })
          });
          state.initialized = true;
          state.authenticated = true;
          state.setupWizardActive = true;
          state.setupStep = 2;

          var res = await Promise.all([
            api('/session').catch(function () { return null; }),
            api('/overview').catch(function () { return null; }),
            api('/model').catch(function () { return null; }),
            api('/box/config').catch(function () { return null; })
          ]);
          if (res[0]) {
            state.user = res[0].user || state.user;
            state.sessionMeta = Object.assign({}, state.sessionMeta, {
              publicUrl: res[0].publicUrl || window.location.origin,
              webLoginUrl: res[0].webLoginUrl || '/web/login',
              webClientAvailable: res[0].webClientAvailable !== false,
              isLocalRequest: res[0].isLocalRequest !== false,
              setupTokenRequired: Boolean(res[0].setupTokenRequired)
            });
          }
          if (res[1]) state.overview = res[1];
          if (res[2]) state.modelResp = res[2];
          if (res[3]) {
            state.boxConfig = res[3];
            if (res[3].mode) state.setupBoxMode = res[3].mode;
          }
          if (typeof render === 'function') render();
        } catch (err) {
          if (submitBtn) submitBtn.disabled = false;
          if (errEl) errEl.textContent = (err && err.message) || t('初始化失败', 'Setup failed');
        }
      };
      return;
    }

    if (step === 2) {
      var modeBtns = document.querySelectorAll('[data-setup-model-mode]');
      for (var i = 0; i < modeBtns.length; i++) {
        modeBtns[i].onclick = function () {
          _syncSetupModelDraftFromDom();
          var nextMode = this.getAttribute('data-setup-model-mode');
          _setupDraft.modelMode = nextMode;
          _setupDraft.testResult = null;
          if (nextMode === 'ollama') {
            _setupDraft.presetId = 'ollama';
            _setupDraft.baseUrl = 'http://127.0.0.1:11434/v1';
            _setupDraft.apiFormat = 'openai';
            _setupDraft.model = 'qwen2.5:14b';
            _setupDraft.apiKey = '';
          } else if (nextMode === 'apikey' && _setupDraft.presetId === 'ollama') {
            _setupDraft.presetId = 'openai';
            _setupDraft.baseUrl = 'https://api.openai.com/v1';
            _setupDraft.apiFormat = 'openai';
            _setupDraft.model = 'gpt-4o';
          }
          if (typeof render === 'function') render();
        };
      }

      var presetBtns = document.querySelectorAll('[data-setup-preset]');
      for (var j = 0; j < presetBtns.length; j++) {
        presetBtns[j].onclick = function () {
          _syncSetupModelDraftFromDom();
          var pid = this.getAttribute('data-setup-preset');
          var preset = PROVIDER_PRESETS.find(function (p) { return p.id === pid; });
          if (preset) {
            _setupDraft.presetId = preset.id;
            _setupDraft.baseUrl = preset.baseUrl;
            _setupDraft.apiFormat = preset.apiFormat;
            _setupDraft.model = preset.defaultModel;
            _setupDraft.testResult = null;
          }
          if (typeof render === 'function') render();
        };
      }

      var oauthBtn = document.getElementById('setupJumpOAuthBtn');
      if (oauthBtn) oauthBtn.onclick = function () {
        state.setupWizardActive = false;
        navigate('models', 'oauth');
      };

      var skipBtn = document.getElementById('setupSkipModelBtn');
      if (skipBtn) skipBtn.onclick = function () {
        state.setupStep = 3;
        if (typeof render === 'function') render();
      };

      var testBtn = document.getElementById('setupTestModelBtn');
      if (testBtn) testBtn.onclick = async function () {
        _syncSetupModelDraftFromDom();
        var errEl = document.getElementById('setupStep2Error');
        if (errEl) errEl.textContent = '';
        _setupDraft.testBusy = true;
        _setupDraft.testResult = null;
        if (typeof render === 'function') render();
        try {
          var res = await api('/model/test', {
            method: 'POST',
            body: JSON.stringify({
              apiFormat: _setupDraft.apiFormat || 'openai',
              baseUrl: _setupDraft.baseUrl,
              apiKey: _setupDraft.modelMode === 'ollama' ? '' : _setupDraft.apiKey,
              model: _setupDraft.model
            })
          });
          _setupDraft.testResult = res;
        } catch (err) {
          _setupDraft.testResult = { ok: false, error: (err && err.message) || t('测试失败', 'Test failed') };
        }
        _setupDraft.testBusy = false;
        if (typeof render === 'function') render();
      };

      var saveModelBtn = document.getElementById('setupSaveModelBtn');
      if (saveModelBtn) saveModelBtn.onclick = async function () {
        _syncSetupModelDraftFromDom();
        if (_setupDraft.modelMode === 'oauth') {
          state.setupStep = 3;
          if (typeof render === 'function') render();
          return;
        }
        var errEl = document.getElementById('setupStep2Error');
        if (errEl) errEl.textContent = '';
        if (!_setupDraft.baseUrl || !_setupDraft.model) {
          if (errEl) errEl.textContent = t('请填写 Base URL 和模型名称', 'Please enter Base URL and Model ID.');
          return;
        }
        if (_setupDraft.modelMode === 'apikey' && !_setupDraft.apiKey.trim()) {
          if (errEl) errEl.textContent = t('请填写 API Key，或点击左下角跳过先体验 Demo 模式', 'Please enter an API Key or skip to try Demo mode.');
          return;
        }
        saveModelBtn.disabled = true;
        try {
          var cur = state.modelResp || await api('/model').catch(function () { return null; });
          var cfg = (cur && cur.config) ? JSON.parse(JSON.stringify(cur.config)) : { version: 1, providers: [], profiles: [], defaultRoute: { profileId: '', effort: 'default', fallbacks: [] }, scenarioRoutes: {} };
          var presetLabel = (_setupDraft.modelMode === 'ollama' ? 'Ollama' : ((PROVIDER_PRESETS.find(function (p) { return p.id === _setupDraft.presetId; }) || {}).label || 'Custom'));
          var provId = 'prov-setup-' + (_setupDraft.presetId || 'custom');
          var profId = 'prof-setup-' + (_setupDraft.presetId || 'custom');

          var existingProvIdx = cfg.providers.findIndex(function (p) { return p.id === provId; });
          var provObj = {
            id: provId,
            name: presetLabel,
            apiFormat: _setupDraft.apiFormat || 'openai',
            baseUrl: _setupDraft.baseUrl,
            apiKey: _setupDraft.modelMode === 'ollama' ? '' : _setupDraft.apiKey.trim()
          };
          if (existingProvIdx >= 0) cfg.providers[existingProvIdx] = provObj;
          else cfg.providers.push(provObj);

          var lk = await api('/model/pricing/lookup?model=' + encodeURIComponent(_setupDraft.model) + '&providerId=' + encodeURIComponent(provId)).catch(function () { return null; });
          var inferredEfforts = (lk && Array.isArray(lk.efforts) && lk.efforts.length > 0)
            ? ['default'].concat(lk.efforts.filter(function (e) { return e !== 'default'; }))
            : ['low', 'medium', 'high'];
          var existingProfIdx = cfg.profiles.findIndex(function (p) { return p.id === profId; });
          var profObj = {
            id: profId,
            name: presetLabel + ' · ' + _setupDraft.model,
            providerId: provId,
            model: _setupDraft.model,
            efforts: inferredEfforts
          };
          if (lk && typeof lk.contextWindowTokens === 'number' && lk.contextWindowTokens >= 1024) {
            profObj.contextWindowTokens = lk.contextWindowTokens;
            if (typeof lk.summaryThresholdTokens === 'number' && lk.summaryThresholdTokens > 0) {
              profObj.summaryThresholdTokens = lk.summaryThresholdTokens;
            }
          }
          if (existingProfIdx >= 0) cfg.profiles[existingProfIdx] = profObj;
          else cfg.profiles.push(profObj);

          cfg.defaultRoute = Object.assign({}, cfg.defaultRoute || {}, { profileId: profId, effort: 'default' });
          var saved = await api('/model', { method: 'PUT', body: JSON.stringify(cfg) });
          state.modelResp = saved;
          toast(t('默认模型已保存', 'Default model saved'), 'success');
          state.setupStep = 3;
          if (typeof render === 'function') render();
        } catch (err) {
          saveModelBtn.disabled = false;
          if (errEl) errEl.textContent = (err && err.message) || t('保存模型失败', 'Failed to save model');
        }
      };
      return;
    }

    if (step === 3) {
      var boxBtns = document.querySelectorAll('[data-setup-box-mode]');
      for (var k = 0; k < boxBtns.length; k++) {
        boxBtns[k].onclick = function () {
          _syncSetupBoxDraftFromDom();
          state.setupBoxMode = this.getAttribute('data-setup-box-mode') || 'host';
          if (typeof render === 'function') render();
        };
      }
      var ffToggle = document.getElementById('setupBoxFullFs');
      if (ffToggle) ffToggle.onchange = function () {
        _syncSetupBoxDraftFromDom();
        _setupDraft.hostFullFs = Boolean(this.checked);
        if (typeof render === 'function') render();
      };
      var backBtn = document.getElementById('setupBackTo2Btn');
      if (backBtn) backBtn.onclick = function () {
        _syncSetupBoxDraftFromDom();
        state.setupStep = 2;
        if (typeof render === 'function') render();
      };
      var saveBoxBtn = document.getElementById('setupSaveBoxBtn');
      if (saveBoxBtn) saveBoxBtn.onclick = async function () {
        _syncSetupBoxDraftFromDom();
        var errEl = document.getElementById('setupStep3Error');
        if (errEl) errEl.textContent = '';
        var mode = state.setupBoxMode || 'host';
        var payload = {
          mode: mode,
          hostWorkspaceDir: _setupDraft.hostWorkspaceDir || '',
          hostFullFs: Boolean(_setupDraft.hostFullFs),
          remoteExecUrl: _setupDraft.remoteExecUrl || ''
        };
        if (_setupDraft.remoteToken && _setupDraft.remoteToken.trim()) {
          payload.remoteToken = _setupDraft.remoteToken.trim();
        }
        saveBoxBtn.disabled = true;
        try {
          state.boxConfig = await api('/box/config', { method: 'PUT', body: JSON.stringify(payload) });
          toast(t('执行环境已保存', 'Execution environment saved'), 'success');
          state.setupStep = 4;
          if (typeof render === 'function') render();
        } catch (err) {
          saveBoxBtn.disabled = false;
          if (errEl) errEl.textContent = (err && err.message) || t('保存失败', 'Failed to save');
        }
      };
      return;
    }

    if (step === 4) {
      var copyBtn = document.getElementById('setupCopyUrlBtn');
      if (copyBtn) copyBtn.onclick = function () {
        var pub = (state.sessionMeta && state.sessionMeta.publicUrl) || window.location.origin;
        void copyText(pub);
      };
      var migBtn = document.getElementById('setupMigrateBtn');
      if (migBtn) migBtn.onclick = function () {
        state.setupWizardActive = false;
        navigate('diagnostics', 'migrate');
      };
      var enterBtn = document.getElementById('setupEnterAdminBtn');
      if (enterBtn) enterBtn.onclick = function () {
        state.setupWizardActive = false;
        navigate('overview');
      };
    }
  }
`;
