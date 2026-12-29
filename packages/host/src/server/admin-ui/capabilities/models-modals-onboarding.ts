export const ADMIN_UI_CAP_MODELS_MODALS_ONBOARDING_JS = `
  function openMagpiePluginAuthModal(providerId, displayName) {
    var activeSessionId = null;
    var pollTimer = null;
    var closed = false;
    var selectedMethodIdx = 0;
    var methods = [];

    var stopPolling = function () {
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    };

    var body =
      '<div id="mpAuthRoot">' +
      '<div id="mpAuthErr" class="hidden" role="alert" style="margin-bottom:10px;padding:9px 11px;border-radius:10px;border:1px solid rgba(220,38,38,0.28);color:var(--danger);background:var(--danger-bg);font-size:12.5px"></div>' +
      '<div id="mpAuthContent" style="font-size:13px;color:var(--text-secondary)">' + esc(t('正在读取插件登录方式...', 'Loading plugin sign-in methods...')) + '</div>' +
      '</div>';

    openModal('Magpie · ' + (displayName || providerId), body, function (close) {
      var origClose = close;
      var wrappedClose = function () {
        closed = true;
        stopPolling();
        if (activeSessionId) {
          api('/model/magpie-plugins/auth/sessions/' + encodeURIComponent(activeSessionId) + '/cancel', { method: 'POST', body: '{}' }).catch(function () {});
          activeSessionId = null;
        }
        origClose();
      };
      var closeBtn = document.getElementById('modalCloseBtn');
      var backdrop = document.getElementById('modalBackdrop');
      if (closeBtn) closeBtn.onclick = wrappedClose;
      bindModalBackdropClose(backdrop, wrappedClose);

      var setErr = function (msg) {
        var el = document.getElementById('mpAuthErr');
        if (!el) return;
        if (msg) { el.textContent = String(msg); el.classList.remove('hidden'); }
        else { el.textContent = ''; el.classList.add('hidden'); }
      };

      var onAuthCompleted = async function () {
        stopPolling();
        activeSessionId = null;
        toast(t('已成功接入 Magpie 插件: ', 'Connected Magpie plugin: ') + (displayName || providerId), 'success');
        await loadModels();
        origClose();
        render();
      };

      var renderMethodForm = function () {
        var content = document.getElementById('mpAuthContent');
        if (!content || closed) return;
        if (!methods || methods.length === 0) {
          content.innerHTML = '<div style="padding:12px 0;color:var(--text-muted)">' + esc(t('该插件未声明可用登录方式。', 'This plugin does not declare any sign-in methods.')) + '</div>';
          return;
        }
        var cur = methods[selectedMethodIdx] || methods[0];
        var tabsHtml = methods.length > 1
          ? '<div class="row" style="gap:6px;flex-wrap:wrap;margin-bottom:12px">' + methods.map(function (m, idx) {
              return '<button type="button" class="btn ' + (idx === selectedMethodIdx ? 'btn-sm' : 'btn-secondary btn-sm') + '" data-mp-method-idx="' + idx + '">' + esc(m.label || m.type) + '</button>';
            }).join('') + '</div>'
          : '<div style="margin-bottom:10px;font-weight:600;color:var(--text-primary)">' + esc(cur.label || cur.type) + '</div>';

        var promptsHtml = (cur.prompts || []).map(function (pr) {
          if (pr.type === 'select' && Array.isArray(pr.options)) {
            return (
              '<div class="field-group"><label class="field-label">' + esc(pr.message || pr.key) + '</label>' +
              '<select class="select" data-mp-prompt-key="' + esc(pr.key) + '">' +
              pr.options.map(function (o) {
                return '<option value="' + esc(o.value) + '">' + esc(o.label || o.value) + '</option>';
              }).join('') +
              '</select></div>'
            );
          }
          return (
            '<div class="field-group"><label class="field-label">' + esc(pr.message || pr.key) + '</label>' +
            '<input class="input" type="' + (pr.type === 'password' ? 'password' : 'text') + '" data-mp-prompt-key="' + esc(pr.key) + '" placeholder="' + esc(pr.placeholder || '') + '" />' +
            '</div>'
          );
        }).join('');

        content.innerHTML =
          tabsHtml +
          '<form id="mpAuthStartForm">' +
          promptsHtml +
          '<div class="row" style="justify-content:flex-end;gap:8px;margin-top:12px">' +
          '<button type="submit" class="btn btn-sm" id="mpAuthSubmitBtn">' + esc(cur.type === 'api' ? t('保存并接入', 'Save & Connect') : t('开始授权', 'Start Sign-in')) + '</button>' +
          '</div>' +
          '</form>';

        enhanceCustomControls(content);
        var tabBtns = content.querySelectorAll('[data-mp-method-idx]');
        for (var i = 0; i < tabBtns.length; i++) {
          tabBtns[i].onclick = function () {
            selectedMethodIdx = Number(this.getAttribute('data-mp-method-idx') || 0);
            renderMethodForm();
          };
        }

        var form = document.getElementById('mpAuthStartForm');
        if (form) {
          form.onsubmit = async function (ev) {
            ev.preventDefault();
            setErr('');
            var inputs = {};
            var fields = form.querySelectorAll('[data-mp-prompt-key]');
            for (var fi = 0; fi < fields.length; fi++) {
              inputs[fields[fi].getAttribute('data-mp-prompt-key')] = fields[fi].value;
            }
            var subBtn = document.getElementById('mpAuthSubmitBtn');
            if (subBtn) subBtn.disabled = true;
            try {
              var res = await api('/model/magpie-plugins/providers/' + encodeURIComponent(providerId) + '/auth/start', {
                method: 'POST',
                body: JSON.stringify({ methodIndex: selectedMethodIdx, inputs: inputs })
              });
              if (closed) return;
              if (res.status === 'completed') {
                await onAuthCompleted();
                return;
              }
              activeSessionId = res.sessionId;
              var linkHtml = res.url
                ? '<div class="row" style="gap:8px;margin:10px 0">' +
                  '<a class="btn btn-sm" href="' + esc(res.url) + '" target="_blank" rel="noopener">' + esc(t('打开授权页面', 'Open Authorization Page')) + '</a>' +
                  '<button type="button" class="btn btn-secondary btn-sm" id="mpCopyAuthUrl">' + esc(t('复制链接', 'Copy Link')) + '</button>' +
                  '</div>'
                : '';
              var instrHtml = res.instructions
                ? '<div style="font-size:12px;color:var(--text-secondary);white-space:pre-wrap;margin-bottom:10px">' + esc(res.instructions) + '</div>'
                : '';

              if (res.mode === 'code') {
                content.innerHTML =
                  '<div class="oauth-step-card">' +
                  instrHtml + linkHtml +
                  '<div class="field-group"><label class="field-label">' + esc(t('粘贴授权码 / 回调链接', 'Paste authorization code or callback URL')) + '</label>' +
                  '<input class="input mono" id="mpAuthCodeInput" placeholder="code / callback URL" /></div>' +
                  '<div class="row" style="justify-content:flex-end;gap:8px;margin-top:8px">' +
                  '<button type="button" class="btn btn-sm" id="mpCompleteCodeBtn">' + esc(t('提交完成授权', 'Complete Sign-in')) + '</button>' +
                  '</div></div>';
                var compBtn = document.getElementById('mpCompleteCodeBtn');
                if (compBtn) {
                  compBtn.onclick = async function () {
                    var codeVal = (document.getElementById('mpAuthCodeInput') && document.getElementById('mpAuthCodeInput').value.trim()) || '';
                    compBtn.disabled = true;
                    setErr('');
                    try {
                      await api('/model/magpie-plugins/auth/sessions/' + encodeURIComponent(activeSessionId) + '/complete', {
                        method: 'POST',
                        body: JSON.stringify({ code: codeVal })
                      });
                      await onAuthCompleted();
                    } catch (e2) {
                      setErr((e2 && e2.message) || t('提交失败', 'Submit failed'));
                    } finally {
                      compBtn.disabled = false;
                    }
                  };
                }
              } else {
                content.innerHTML =
                  '<div class="oauth-step-card">' +
                  instrHtml + linkHtml +
                  '<div style="font-size:12px;color:var(--text-muted)">' + esc(t('正在等待授权完成（每 2 秒自动检测）...', 'Waiting for authorization completion (polling every 2s)...')) + '</div>' +
                  '</div>';
                pollTimer = setInterval(async function () {
                  if (closed || !activeSessionId) return;
                  try {
                    var st = await api('/model/magpie-plugins/auth/sessions/' + encodeURIComponent(activeSessionId));
                    if (st.status === 'completed') {
                      await onAuthCompleted();
                    } else if (st.status === 'error') {
                      stopPolling();
                      setErr(st.error || t('授权失败', 'Authorization failed'));
                    }
                  } catch (e3) {
                    stopPolling();
                  }
                }, 2000);
              }
              var copyBtn = document.getElementById('mpCopyAuthUrl');
              if (copyBtn && res.url) {
                copyBtn.onclick = function () {
                  if (navigator.clipboard) navigator.clipboard.writeText(res.url).then(function () { toast(t('已复制授权链接', 'Link copied'), 'success'); });
                };
              }
            } catch (err) {
              setErr((err && err.message) || t('启动授权失败', 'Failed to start authorization'));
            } finally {
              if (subBtn) subBtn.disabled = false;
            }
          };
        }
      };

      (async function () {
        try {
          var mRes = await api('/model/magpie-plugins/providers/' + encodeURIComponent(providerId) + '/methods');
          if (closed) return;
          methods = mRes.methods || [];
          renderMethodForm();
        } catch (err) {
          setErr((err && err.message) || t('读取插件登录方式失败', 'Failed to load sign-in methods'));
        }
      })();
    });
  }

  function openOAuthOnboardingModal(tpl) {
    var isCustom = tpl.oauthProviderId === 'custom-oauth';
    var advExpanded = isCustom;
    var body =
      '<div id="oauthWizardWrap">' +
      '<div id="oaModalError" class="hidden" role="alert" style="margin-bottom:10px;padding:9px 11px;border-radius:10px;border:1px solid rgba(220,38,38,0.28);color:var(--danger,#dc2626);background:var(--danger-bg,rgba(220,38,38,0.08));font-size:12.5px"></div>' +
      '<div id="oauthPendingBox" class="' + (isCustom ? 'hidden' : '') + '">' +
      (!isCustom ? '<div style="padding:18px 8px;text-align:center;color:var(--text-secondary);font-size:13px">' + esc(t('正在创建授权会话...', 'Preparing authorization session...')) + '</div>' : '') +
      '</div>' +
      (isCustom
        ? ''
        : '<div style="margin-top:8px"><button type="button" class="oauth-adv-toggle" id="oaToggleAdvBtn">' + renderOAuthAdvToggleInner(false) + '</button></div>') +
      '<form id="oauthStartForm" class="' + (isCustom ? '' : 'hidden') + '" style="margin-top:10px">' +
      '<div class="field-group"><label class="field-label">' + esc(t('服务商显示名称', 'Provider Name')) + '</label><input class="input" id="oaProvName" value="' + esc(tpl.displayName) + '" required /></div>' +
      (isCustom
        ? '<div class="row"><div class="field-group" style="flex:1"><label class="field-label">' + esc(t('授权流程', 'Flow Type')) + '</label><select class="select" id="oaFlowType"><option value="pkce">PKCE (S256)</option><option value="device">Device Code (RFC 8628)</option></select></div>' +
          '<div class="field-group" style="flex:1"><label class="field-label">' + esc(t('协议格式', 'API Format')) + '</label><select class="select" id="oaApiFormat"><option value="openai">openai</option><option value="openai-responses">openai-responses</option><option value="anthropic">anthropic</option></select></div></div>' +
          '<div class="field-group"><label class="field-label">Base URL</label><input class="input mono" id="oaBaseUrl" placeholder="https://api.example.com/v1" required /></div>' +
          '<div class="field-group"><label class="field-label">Auth / Device URL</label><input class="input mono" id="oaAuthUrl" placeholder="https://auth.example.com/oauth/authorize" required /></div>' +
          '<div class="field-group"><label class="field-label">Token URL</label><input class="input mono" id="oaTokenUrl" placeholder="https://auth.example.com/oauth/token" required /></div>' +
          '<div class="field-group"><label class="field-label">Client ID</label><input class="input mono" id="oaClientId" required /></div>' +
          '<div class="field-group"><label class="field-label">Redirect URI (' + esc(t('可选', 'optional')) + ')</label><input class="input mono" id="oaRedirectUri" placeholder="https://your-host/oauth/callback" /></div>'
        : '<div class="field-group"><label class="field-label">Client ID (' + esc(t('可选覆盖', 'optional override')) + ')</label><input class="input mono" id="oaClientId" placeholder="' + esc(t('留空使用内置官方客户端', 'Leave blank to use built-in client')) + '" /></div>' +
          '<div class="field-group"><label class="field-label">Redirect URI (' + esc(t('可选覆盖', 'optional override')) + ')</label><input class="input mono" id="oaRedirectUri" placeholder="' + esc(t('留空使用默认回调地址', 'Leave blank for default callback')) + '" /></div>' +
          '<div class="field-group"><label class="field-label">Base URL (' + esc(t('可选覆盖', 'optional override')) + ')</label><input class="input mono" id="oaBaseUrl" placeholder="' + esc(tpl.defaultBaseUrl || '') + '" /></div>') +
      (tpl.supportsClientSecret
        ? '<div class="field-group"><label class="field-label">Client Secret (' + esc(t('可选', 'optional')) + ')</label><input class="input" id="oaClientSecret" type="password" /></div>'
        : '') +
      '<div class="row" style="justify-content:flex-end;margin-top:12px"><button type="submit" class="btn btn-sm">' + esc(isCustom ? t('开始 OAuth 授权', 'Start Authorization') : t('重新生成授权', 'Restart Authorization')) + '</button></div>' +
      '</form>' +
      '</div>';

    var pollTimer = null;
    var onMsg = null;
    var closed = false;
    var setModalError = function (msg) {
      var errEl = document.getElementById('oaModalError');
      if (!errEl) return;
      if (msg) {
        errEl.textContent = String(msg);
        errEl.classList.remove('hidden');
      } else {
        errEl.textContent = '';
        errEl.classList.add('hidden');
      }
    };
    var stopMonitors = function () {
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
      if (onMsg) { window.removeEventListener('message', onMsg); onMsg = null; }
    };

    openModal('OAuth · ' + cleanOAuthDisplayName(tpl.displayName, tpl.oauthProviderId), body, function (close) {
      var backdrop = document.getElementById('modalBackdrop');
      var closeBtn = document.getElementById('modalCloseBtn');
      var origClose = close;
      var wrappedClose = function () { closed = true; stopMonitors(); origClose(); };
      if (closeBtn) closeBtn.onclick = wrappedClose;
      bindModalBackdropClose(backdrop, wrappedClose);

      var advBtn = document.getElementById('oaToggleAdvBtn');
      if (advBtn) {
        advBtn.onclick = function () {
          advExpanded = !advExpanded;
          var formEl = document.getElementById('oauthStartForm');
          if (formEl) formEl.classList.toggle('hidden', !advExpanded);
          advBtn.innerHTML = renderOAuthAdvToggleInner(advExpanded);
          if (advExpanded) enhanceCustomControls(formEl);
        };
      }

      var startOAuthFlow = async function () {
        stopMonitors();
        setModalError('');
        var payload = {
          oauthProviderId: tpl.oauthProviderId,
          providerName: (document.getElementById('oaProvName') && document.getElementById('oaProvName').value.trim()) || tpl.displayName,
          autoCreateProfiles: true
        };
        var cidEl = document.getElementById('oaClientId');
        if (cidEl && cidEl.value.trim()) payload.clientId = cidEl.value.trim();
        var csEl = document.getElementById('oaClientSecret');
        if (csEl && csEl.value.trim()) payload.clientSecret = csEl.value.trim();
        var ruEl = document.getElementById('oaRedirectUri');
        if (ruEl && ruEl.value.trim()) payload.redirectUri = ruEl.value.trim();
        var buEl = document.getElementById('oaBaseUrl');
        if (buEl && buEl.value.trim()) payload.baseUrl = buEl.value.trim();
        if (isCustom) {
          payload.flowType = document.getElementById('oaFlowType').value;
          payload.apiFormat = document.getElementById('oaApiFormat').value;
          payload.authUrl = document.getElementById('oaAuthUrl').value.trim();
          payload.tokenUrl = document.getElementById('oaTokenUrl').value.trim();
        }
        try {
          var res = await api('/model/oauth/start', { method: 'POST', body: JSON.stringify(payload) });
          if (closed) return;
          var box = document.getElementById('oauthPendingBox');
          if (!box) return;
          box.classList.remove('hidden');
          if (isCustom) {
            document.getElementById('oauthStartForm').classList.add('hidden');
          } else if (advExpanded) {
            advExpanded = false;
            document.getElementById('oauthStartForm').classList.add('hidden');
            if (advBtn) advBtn.innerHTML = renderOAuthAdvToggleInner(false);
          }

          if (res.flow === 'cursor-poll') {
            box.innerHTML =
              '<div class="oauth-step-card">' +
              '<div style="font-size:12.5px;font-weight:600;margin-bottom:8px">' + esc(t('1. 打开 Cursor 登录页面', '1. Open Cursor sign-in page')) + '</div>' +
              '<div class="row" style="gap:8px;margin-bottom:10px">' +
              '<a class="btn btn-sm" href="' + esc(res.authorizeUrl) + '" target="_blank" rel="noopener">' + esc(t('打开 Cursor 登录', 'Open Cursor Sign-in')) + '</a>' +
              '<button type="button" class="btn btn-secondary btn-sm" id="oaCopyAuthUrl">' + esc(t('复制链接', 'Copy Link')) + '</button>' +
              '</div>' +
              '<span id="oaPollStatus" style="font-size:12px;color:var(--text-secondary)">' + esc(t('等待浏览器登录 Cursor 自动完成...', 'Waiting for Cursor browser sign-in...')) + '</span>' +
              '</div>' +
              '<div class="oauth-step-card">' +
              '<div style="font-size:12.5px;font-weight:600;margin-bottom:6px">' + esc(t('2. 或粘贴 Cursor API Key (key_...) / Access Token', '2. Or paste Cursor API Key (key_...) / Access Token')) + '</div>' +
              '<form id="oauthCursorTokenForm">' +
              '<div class="field-group" style="margin-bottom:10px"><input class="input mono" id="oaCursorTokenInput" placeholder="key_... / eyJ..." required /></div>' +
              '<div class="row" style="justify-content:flex-end"><button type="submit" class="btn btn-sm">' + esc(t('提交并连接', 'Connect')) + '</button></div>' +
              '</form></div>';
            var cpCurBtn = document.getElementById('oaCopyAuthUrl');
            if (cpCurBtn) cpCurBtn.onclick = function () { copyText(res.authorizeUrl); };
            document.getElementById('oauthCursorTokenForm').onsubmit = async function (ev) {
              ev.preventDefault();
              setModalError('');
              var rawTok = (document.getElementById('oaCursorTokenInput').value || '').trim();
              try {
                await api('/model/oauth/complete', {
                  method: 'POST',
                  body: JSON.stringify({ sessionId: res.sessionId, token: rawTok })
                });
                wrappedClose();
                toast(t('Cursor 接入成功', 'Cursor connected'), 'success');
                await loadModels();
                render();
              } catch (errCur) {
                var msgCur = (errCur && errCur.message) || t('Cursor 接入失败', 'Cursor connection failed');
                setModalError(msgCur);
                toast(msgCur, 'danger');
              }
            };
          } else if (res.flow === 'device') {
            box.innerHTML =
              '<div class="oauth-step-card">' +
              '<div style="font-size:12.5px;color:var(--text-secondary);margin-bottom:8px">' + esc(t('1. 打开授权页面并输入以下设备验证码：', '1. Open the verification page and enter this code:')) + '</div>' +
              '<div class="row" style="gap:8px;margin-bottom:12px"><div class="oauth-code-box">' + esc(res.userCode) + '</div><button type="button" class="btn btn-secondary btn-sm" id="oaCopyUserCode">' + esc(t('复制验证码', 'Copy Code')) + '</button></div>' +
              '<div class="row" style="gap:8px">' +
              '<a class="btn btn-sm" href="' + esc(res.verificationUriComplete || res.verificationUri) + '" target="_blank" rel="noopener">' + esc(t('打开授权页面', 'Open Verification Page')) + '</a>' +
              '<span id="oaPollStatus" style="font-size:12px;color:var(--text-secondary)">' + esc(t('等待授权确认中...', 'Waiting for authorization...')) + '</span>' +
              '</div></div>';
            var cpBtn = document.getElementById('oaCopyUserCode');
            if (cpBtn) cpBtn.onclick = function () { copyText(res.userCode); };
          } else {
            var hintHtml = '';
            if (res.loopbackListening) {
              hintHtml = '<div class="oauth-hint-bar ok"><span>&#10003;</span><span>' +
                esc(t('本地回调端口已就绪 (', 'Local callback ready (') + res.redirectUri + t(')，本机浏览器授权后将自动完成。如在远程机器操作，请复制浏览器跳转后的完整地址粘贴到下方。', '). In remote browsers, paste the redirected URL below.')) +
                '</span></div>';
            } else if (tpl.oauthProviderId === 'anthropic-claude') {
              hintHtml = '<div class="oauth-hint-bar"><span>&#8505;</span><span>' +
                esc(t('授权后 Anthropic 页面将显示 code#state，点击复制并粘贴到下方即可完成。', 'After authorizing, Anthropic displays code#state. Copy and paste it below.')) +
                '</span></div>';
            }
            box.innerHTML =
              hintHtml +
              '<div class="oauth-step-card">' +
              '<div style="font-size:12.5px;font-weight:600;margin-bottom:8px">' + esc(t('1. 前往浏览器完成登录授权', '1. Complete sign-in in your browser')) + '</div>' +
              '<div class="row" style="gap:8px">' +
              '<a class="btn btn-sm" href="' + esc(res.authorizeUrl) + '" target="_blank" rel="noopener">' + esc(t('打开授权页面', 'Open Authorization Page')) + '</a>' +
              '<button type="button" class="btn btn-secondary btn-sm" id="oaCopyAuthUrl">' + esc(t('复制授权链接', 'Copy Link')) + '</button>' +
              '</div></div>' +
              '<div class="oauth-step-card">' +
              '<div style="font-size:12.5px;font-weight:600;margin-bottom:6px">' + esc(t('2. 自动回调或手动粘贴', '2. Auto-callback or manual paste')) + '</div>' +
              '<div style="font-size:12px;color:var(--text-secondary);margin-bottom:8px">' + esc(t('粘贴跳转后的完整 URL（含 ?code=...&state=...）或授权码（支持 Claude code#state）：', 'Paste full callback URL or authorization code (supports Claude code#state):')) + '</div>' +
              '<form id="oauthCompleteForm">' +
              '<div class="field-group" style="margin-bottom:10px"><input class="input mono" id="oaManualInput" placeholder="' + esc(tpl.oauthProviderId === 'anthropic-claude' ? 'code#state' : (res.redirectUri || 'http://localhost:1455/auth/callback') + '?code=...&state=...') + '" required /></div>' +
              '<div class="row" style="justify-content:space-between"><span id="oaPollStatus" style="font-size:12px;color:var(--text-muted)">' + esc(t('监听回调中...', 'Waiting for callback...')) + '</span><button type="submit" class="btn btn-sm">' + esc(t('完成授权', 'Complete OAuth')) + '</button></div>' +
              '</form></div>';
            var cpUrlBtn = document.getElementById('oaCopyAuthUrl');
            if (cpUrlBtn) cpUrlBtn.onclick = function () { copyText(res.authorizeUrl); };
            document.getElementById('oauthCompleteForm').onsubmit = async function (ev) {
              ev.preventDefault();
              setModalError('');
              var rawVal = document.getElementById('oaManualInput').value.trim();
              var bodyComplete = { sessionId: res.sessionId };
              if (rawVal.indexOf('http://') === 0 || rawVal.indexOf('https://') === 0 || rawVal.indexOf('code=') !== -1) {
                bodyComplete.callbackUrl = rawVal;
              } else {
                bodyComplete.code = rawVal;
              }
              try {
                await api('/model/oauth/complete', { method: 'POST', body: JSON.stringify(bodyComplete) });
                wrappedClose();
                toast(t('OAuth 接入成功', 'OAuth connected'), 'success');
                await loadModels();
                render();
              } catch (err2) {
                var msg2 = (err2 && err2.message) || t('OAuth 完成失败', 'OAuth completion failed');
                setModalError(msg2);
                toast(msg2, 'danger');
              }
            };
          }

          onMsg = async function (msgEv) {
            if (msgEv && msgEv.data && msgEv.data.type === 'rokbot-model-oauth-callback' && msgEv.data.ok) {
              wrappedClose();
              toast(t('OAuth 自动回调成功', 'OAuth connected via callback'), 'success');
              await loadModels();
              render();
            }
          };
          window.addEventListener('message', onMsg);

          var intervalMs = Math.max(2000, Number(res.intervalSec || 2) * 1000);
          pollTimer = setInterval(async function () {
            try {
              var st = await api('/model/oauth/sessions/' + encodeURIComponent(res.sessionId));
              if (st.status === 'completed') {
                wrappedClose();
                toast(t('OAuth 授权已完成', 'OAuth connected'), 'success');
                await loadModels();
                render();
              } else if (st.status === 'failed' || st.status === 'expired') {
                stopMonitors();
                var errTxt = st.error || st.status;
                var stEl = document.getElementById('oaPollStatus');
                if (stEl) stEl.textContent = errTxt;
                setModalError(errTxt);
              }
            } catch (pollErr) {}
          }, intervalMs);
        } catch (err) {
          var msg = (err && err.message) || t('OAuth 启动失败', 'OAuth start failed');
          var pbox = document.getElementById('oauthPendingBox');
          if (!isCustom && /clientId is required/i.test(msg)) {
            setModalError('');
            advExpanded = true;
            var formEl = document.getElementById('oauthStartForm');
            if (formEl) {
              formEl.classList.remove('hidden');
              enhanceCustomControls(formEl);
            }
            if (advBtn) advBtn.innerHTML = renderOAuthAdvToggleInner(true);
            if (pbox) {
              pbox.classList.remove('hidden');
              pbox.innerHTML =
                '<div class="oauth-hint-bar"><span>&#8505;</span><span>' +
                esc(
                  tpl.oauthProviderId === 'google-gemini'
                    ? t(
                        '请填写 Google Cloud 桌面端 OAuth Client ID 与 Client Secret（或在 Host 环境变量设置 GEMINI_OAUTH_CLIENT_ID / GEMINI_OAUTH_CLIENT_SECRET），授权回调 URI 请配置为 http://localhost:8085/oauth2callback',
                        'Enter your Google Desktop OAuth Client ID & Client Secret (or set GEMINI_OAUTH_CLIENT_ID / GEMINI_OAUTH_CLIENT_SECRET on Host). Authorized redirect URI: http://localhost:8085/oauth2callback'
                      )
                    : t('请填写 OAuth Client ID 后点击重试。', 'Enter your OAuth Client ID below and retry.')
                ) +
                '</span></div>';
            }
            var cidFocus = document.getElementById('oaClientId');
            if (cidFocus) cidFocus.focus();
            return;
          }
          setModalError(msg);
          if (pbox) {
            pbox.innerHTML = '<div style="padding:8px 0;font-size:12.5px;color:var(--text-secondary)">' + esc(t('可展开下方高级设置检查参数后重试。', 'Open Advanced settings below to adjust parameters and retry.')) + '</div>';
          }
          toast(msg, 'danger');
        }
      };

      document.getElementById('oauthStartForm').onsubmit = function (e) {
        e.preventDefault();
        void startOAuthFlow();
      };

      if (!isCustom) {
        void startOAuthFlow();
      }
    });
  }

  function openCustomProviderPluginModal() {
    var sampleJson = JSON.stringify({
      schemaVersion: 1,
      id: 'my-custom-provider',
      name: 'My Provider',
      nameZh: '我的自定义服务商',
      version: '1.0.0',
      category: 'custom',
      description: 'OpenAI-compatible custom endpoint',
      authType: 'api-key',
      apiFormat: 'openai',
      baseUrl: 'https://api.example.com/v1',
      defaultModels: ['gpt-4o-mini']
    }, null, 2);
    var body =
      '<form id="customProvPluginForm">' +
      '<div class="field-group"><label class="field-label">' + esc(t('方式一：从 HTTPS Manifest URL 安装', 'Option 1: Install from HTTPS Manifest URL')) + '</label>' +
      '<input class="input mono" id="cppUrl" placeholder="https://example.com/provider-plugin.json" /></div>' +
      '<div class="field-group"><label class="field-label">' + esc(t('方式二：粘贴插件 JSON Manifest（URL 留空时生效）', 'Option 2: Paste Plugin JSON Manifest')) + '</label>' +
      '<textarea class="textarea mono" id="cppJson" style="min-height:190px;font-size:11.5px">' + esc(sampleJson) + '</textarea></div>' +
      '<div class="row" style="justify-content:flex-end;margin-top:12px"><button type="submit" class="btn btn-sm">' + esc(t('校验并安装', 'Validate & Install')) + '</button></div>' +
      '</form>';
    openModal(t('安装自定义提供商插件', 'Install Custom Provider Plugin'), body, function (close) {
      document.getElementById('customProvPluginForm').onsubmit = async function (e) {
        e.preventDefault();
        var urlVal = (document.getElementById('cppUrl').value || '').trim();
        var jsonVal = (document.getElementById('cppJson').value || '').trim();
        try {
          var payload;
          if (urlVal) {
            payload = { url: urlVal };
          } else {
            payload = { manifest: JSON.parse(jsonVal) };
          }
          await api('/model/provider-plugins/install', { method: 'POST', body: JSON.stringify(payload) });
          close();
          toast(t('自定义插件已安装', 'Custom provider plugin installed'), 'success');
          await loadModels();
          render();
        } catch (err) {
          toast(err.message || t('安装失败，请检查 JSON 或 URL', 'Install failed'), 'danger');
        }
      };
    });
  }

  function providerPresetVariants(preset) {
    return [preset].concat((state.providerCatalog || []).filter(function (item) { return item.variantOf === preset.id; }));
  }

  function connectedPresetProvider(preset, providers) {
    return providers.find(function (p) {
      if (p.id === ('prov-' + preset.id) || p.id === preset.id) return true;
      return preset.baseUrl && p.baseUrl && p.baseUrl.replace(/\\/+$/, '').toLowerCase() === preset.baseUrl.replace(/\\/+$/, '').toLowerCase();
    });
  }

  function openPresetConnection(preset) {
    var providers = (state.modelResp && state.modelResp.config && state.modelResp.config.providers) || [];
    var matched = connectedPresetProvider(preset, providers);
    if (matched) openProviderDetailModal(matched.id);
    else openQuickConnectModal(preset);
  }

  function openPresetVariants(variants) {
    var providers = (state.modelResp && state.modelResp.config && state.modelResp.config.providers) || [];
    var body = variants.map(function (item, i) {
      var connected = connectedPresetProvider(item, providers);
      return '<button type="button" class="btn btn-secondary" data-preset-choice="' + i + '" style="display:block;width:100%;height:auto;text-align:left;white-space:normal;padding:12px;margin-bottom:8px">' +
        '<span class="row" style="justify-content:space-between"><strong>' + esc(t(item.nameZh || item.name, item.name)) + '</strong>' +
        '<span class="badge">' + esc(connected ? t('已接入 · 管理', 'Connected · Manage') : t('接入', 'Connect')) + '</span></span>' +
        '<span style="display:block;margin-top:6px;font-size:12px;color:var(--text-secondary)">' + esc(t(item.descriptionZh, item.description)) + '</span>' +
        '<span class="mono" style="display:block;margin-top:5px;font-size:11px;overflow-wrap:anywhere">' + esc(item.baseUrl) + '</span></button>';
    }).join('');
    openModal(t('选择接入方式', 'Choose a connection'), body, function (close) {
      document.querySelectorAll('[data-preset-choice]').forEach(function (button) {
        button.onclick = function () {
          var chosen = variants[Number(button.getAttribute('data-preset-choice'))];
          close();
          openPresetConnection(chosen);
        };
      });
    });
  }

  function openQuickConnectModal(preset) {
    var modelsList = preset.models || preset.defaultModels || [];
    var mediaModelsList = Array.isArray(preset.mediaModels) ? preset.mediaModels : [];
    var decisionModelsList = mediaModelsList.filter(function (mm) { return mm && mm.modality === 'decision'; });
    var nonDecisionMediaList = mediaModelsList.filter(function (mm) { return mm && mm.modality !== 'decision'; });
    var isDecisionOnly = modelsList.length === 0 && decisionModelsList.length > 0 && nonDecisionMediaList.length === 0;
    var isMediaOnly = modelsList.length === 0 && nonDecisionMediaList.length > 0 && !isDecisionOnly;
    var modelOpts = modelsList.map(function (m) {
      return '<option value="' + esc(m) + '">' + esc(m) + '</option>';
    }).join('');
    var decisionOpts = decisionModelsList.map(function (mm) {
      return '<option value="' + esc(mm.id) + '">' + esc((mm.displayName || mm.id) + ' (' + mm.id + ')') + '</option>';
    }).join('');
    var primaryMedia = nonDecisionMediaList[0] || null;
    var primaryDecision = decisionModelsList[0] || null;
    var providers = (state.modelResp && state.modelResp.config && state.modelResp.config.providers) || [];
    var existingProv = providers.find(function (p) { return p.id === ('prov-' + preset.id) || p.id === preset.id; });
    var keyPlaceholder = preset.requiresKey !== false
      ? (existingProv && existingProv.hasApiKey ? t('已配置（留空保持不变）', 'Configured (leave blank to keep)') : 'sk-... / API Key')
      : t('本地/免费模型无需 API Key（可留空）', 'Optional for local/free servers');
    var keyRequired = (preset.requiresKey !== false) && !(existingProv && existingProv.hasApiKey);
    var docsLink = preset.docsUrl || preset.apiKeyUrl || preset.websiteUrl || '';
    var titleLabel = t(preset.nameZh || preset.name, preset.name);

    var mediaPillsHtml = isMediaOnly
      ? '<div class="field-group"><label class="field-label">' + esc(t('内置语音 / 媒体模型', 'Built-in Voice / Media Models')) + '</label>' +
        '<div class="media-model-chips">' + nonDecisionMediaList.map(function (mm) {
          return '<span class="media-model-chip active" style="cursor:default">' + esc(mm.modality.toUpperCase() + ' · ' + mm.id) + '</span>';
        }).join('') + '</div></div>'
      : '';

    var decisionSectionHtml = isDecisionOnly
      ? ('<div class="field-group"><label class="field-label">' + esc(t('决策 / 重排模型 (Decision Model)', 'Decision / Rerank Model')) + '</label>' +
        '<select class="select mono" id="qcDecisionModel">' + decisionOpts + '</select></div>' +
        '<div class="field-group"><label class="row" style="gap:10px;font-size:12.5px">' + switchHtml('qcApplyDecisionGate', true) + '<span>' + esc(t('接入后立即设为快速决策门控 (decisionGate)', 'Set as Decision Gate (decisionGate) after connect')) + '</span></label></div>')
      : ((!isMediaOnly && decisionModelsList.length > 0)
          ? ('<div class="field-group" style="padding:10px 12px;border-radius:10px;background:var(--bg-subtle);border:1px solid var(--border-subtle)">' +
            '<label class="field-label" style="margin-bottom:6px">' + esc(t('内置决策 / 审核模型（可选）', 'Built-in Decision / Guardrail Model (optional)')) + '</label>' +
            '<select class="select mono" id="qcDecisionModel" style="margin-bottom:8px">' + decisionOpts + '</select>' +
            '<label class="row" style="gap:10px;font-size:12px">' + switchHtml('qcApplyDecisionGate', false) + '<span>' + esc(t('同时接入内置决策模型并设为快速决策门控 (decisionGate)', 'Also connect and bind as Decision Gate (decisionGate)')) + '</span></label>' +
            '</div>')
          : '');

    var body =
      '<div class="row" style="gap:10px;align-items:center;margin-bottom:12px">' +
      renderProviderIcon(preset.iconKey || preset.id, 26, preset.iconSvg || '') +
      '<div style="min-width:0;flex:1">' +
      '<div style="font-size:12.5px;color:var(--text-secondary)">' + esc(t(preset.descriptionZh || preset.description || '', preset.description || '')) + '</div>' +
      '<div class="row" style="gap:8px;margin-top:3px"><span class="mono" style="font-size:11px;color:var(--text-muted)">' + esc(preset.baseUrl) + '</span>' +
      (docsLink ? '<a class="mq-ext-link" href="' + esc(docsLink) + '" target="_blank" rel="noopener">' + esc(t('获取 API Key ↗', 'Get API Key ↗')) + '</a>' : '') +
      '</div></div></div>' +
      '<form id="quickConnectForm">' +
      '<div class="field-group"><label class="field-label">Base URL</label><input class="input mono" id="qcBaseUrl" value="' + esc(preset.baseUrl || '') + '" required /></div>' +
      (isMediaOnly
        ? mediaPillsHtml
        : isDecisionOnly
          ? ''
          : ('<div class="field-group"><label class="field-label">' + esc(t('初始模型 (Model)', 'Starter Model')) + '</label>' +
            (modelOpts ? '<select class="select mono" id="qcModel">' + modelOpts + '</select>' : '<input class="input mono" id="qcModel" placeholder="model-id" required />') +
            '</div>')) +
      '<div class="field-group"><label class="field-label">API Key</label><div class="row" style="gap:8px;flex-wrap:nowrap"><input class="input mono" id="qcApiKey" type="password" autocomplete="new-password" style="flex:1" placeholder="' + esc(keyPlaceholder) + '"' + (keyRequired ? ' required' : '') + ' /><button type="button" class="btn btn-ghost btn-xs" id="qcToggleKeyVisBtn" style="flex-shrink:0">' + esc(t('显示', 'Show')) + '</button></div></div>' +
      (isMediaOnly
        ? '<div class="field-group"><label class="row" style="gap:10px;font-size:12.5px">' + switchHtml('qcApplyMediaDefault', true) + '<span>' + esc(t('接入后立即设为默认 ' + (primaryMedia ? primaryMedia.modality.toUpperCase() : '媒体') + ' 服务', 'Set as default ' + (primaryMedia ? primaryMedia.modality.toUpperCase() : 'media') + ' provider')) + '</span></label></div>'
        : isDecisionOnly
          ? decisionSectionHtml
          : ('<div class="field-group"><label class="row" style="gap:10px;font-size:12.5px">' + switchHtml('qcAutoSync', true) + '<span>' + esc(t('接入后自动同步最新模型列表', 'Auto-sync model list after connect')) + '</span></label></div>' +
            '<div class="field-group"><label class="row" style="gap:10px;font-size:12.5px">' + switchHtml('qcSetAsDefault', false) + '<span>' + esc(t('设为当前默认主模型 (不勾选则保留现有默认路由)', 'Set as default primary model (preserves existing defaultRoute if off)')) + '</span></label></div>' +
            decisionSectionHtml)) +
      '<div class="row" style="justify-content:flex-end;margin-top:14px"><button type="submit" class="btn btn-sm">' + esc(t('立即接入', 'Connect Now')) + '</button></div>' +
      '</form>';

    openModal(t('接入: ', 'Connect: ') + titleLabel, body, function (close) {
      var qcKeyToggle = document.getElementById('qcToggleKeyVisBtn');
      var qcKeyInp = document.getElementById('qcApiKey');
      if (qcKeyToggle && qcKeyInp) {
        qcKeyToggle.onclick = function () {
          var show = qcKeyInp.type === 'password';
          qcKeyInp.type = show ? 'text' : 'password';
          qcKeyToggle.textContent = show ? t('隐藏', 'Hide') : t('显示', 'Show');
        };
      }
      document.getElementById('quickConnectForm').onsubmit = async function (e) {
        e.preventDefault();
        var modelEl = document.getElementById('qcModel');
        var model = modelEl ? modelEl.value : '';
        var decModelEl = document.getElementById('qcDecisionModel');
        var decModel = decModelEl ? decModelEl.value : (primaryDecision ? primaryDecision.id : '');
        var baseUrl = (document.getElementById('qcBaseUrl') && document.getElementById('qcBaseUrl').value.trim()) || preset.baseUrl;
        var apiKey = cleanApiKeyInput(document.getElementById('qcApiKey').value);
        if (apiKey && isLikelyUrlAsApiKey(apiKey)) {
          return toast(t('API Key 不能是网址，请粘贴有效的 API 密钥 (例如 sk-or-v1-...)', 'API Key cannot be a URL'), 'warning');
        }
        var autoSync = Boolean(document.getElementById('qcAutoSync') && document.getElementById('qcAutoSync').checked);
        var setAsDefault = Boolean(document.getElementById('qcSetAsDefault') && document.getElementById('qcSetAsDefault').checked);
        var applyMediaDef = Boolean(document.getElementById('qcApplyMediaDefault') && document.getElementById('qcApplyMediaDefault').checked);
        var applyDecisionGate = Boolean(document.getElementById('qcApplyDecisionGate') && document.getElementById('qcApplyDecisionGate').checked);
        try {
          var payload = {
            presetId: preset.id,
            baseUrl: baseUrl || undefined,
            apiKey: apiKey || undefined,
            setAsDefault: (isMediaOnly || isDecisionOnly) ? false : setAsDefault,
            autoSync: (isMediaOnly || isDecisionOnly) ? false : autoSync
          };
          if (isMediaOnly || isDecisionOnly) {
            payload.models = [];
          } else {
            payload.model = model;
          }
          if (isDecisionOnly) {
            payload.decisionModel = decModel || undefined;
            payload.setAsDecisionGate = applyDecisionGate;
          } else if (applyDecisionGate && decModel) {
            payload.decisionModel = decModel;
            payload.setAsDecisionGate = true;
          }
          var res = await api('/models/quick-connect', {
            method: 'POST',
            body: JSON.stringify(payload)
          });
          if (isMediaOnly && applyMediaDef && primaryMedia && res.providerId) {
            await api('/model/providers/' + encodeURIComponent(res.providerId) + '/set-media-default', {
              method: 'POST',
              body: JSON.stringify({ target: primaryMedia.modality, model: primaryMedia.id })
            }).catch(function () {});
          }
          state.modelResp = {
            ok: true,
            config: res.config,
            configured: res.configured,
            reload: res.reload,
            syncedCatalogs: res.syncedCatalogs || state.syncedCatalogs || {}
          };
          if (res.syncedCatalogs) state.syncedCatalogs = res.syncedCatalogs;
          close();
          toast(t('服务商接入成功: ', 'Connected: ') + titleLabel + (model ? (' (' + model + ')') : (decModel && isDecisionOnly ? (' · ' + decModel) : (primaryMedia ? (' · ' + primaryMedia.id) : ''))) + (res.decisionGateChanged ? (' · ' + t('已设为决策门控', 'Decision Gate set')) : '') + (res.syncedModelsCount ? (' · ' + res.syncedModelsCount + t(' 个模型', ' models')) : ''), 'success');
          await loadModels();
          render();
          if (res.providerId && (preset.id === 'openrouter-free' || preset.id === 'openrouter' || String(preset.baseUrl || '').indexOf('openrouter.ai') !== -1)) {
            openProviderDetailModal(res.providerId);
          }
        } catch (err) { toast(err.message, 'danger'); }
      };
    });
  }

`;
