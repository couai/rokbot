export const ADMIN_UI_CAP_MODELS_MODALS_CONFIG_JS = `
  function parseTokenShorthand(raw) {
    var s = String(raw || '').trim().toLowerCase();
    if (!s) return 0;
    var m = /^(\\d+(?:\\.\\d+)?)\\s*([km]?)$/.exec(s);
    if (!m) return 0;
    var n = Number(m[1]);
    if (!isFinite(n) || n <= 0) return 0;
    if (m[2] === 'm') return Math.round(n * 1000000);
    if (m[2] === 'k') return Math.round(n * 1000);
    return Math.round(n);
  }

  function parseMaxOutputSpec(raw) {
    var out = { defaultMax: 0, perModel: {} };
    var parts = String(raw || '').split(/[,;\\n]+/);
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i].trim();
      if (!p) continue;
      var eq = p.indexOf('=');
      if (eq > 0) {
        var mk = p.slice(0, eq).trim();
        var mv = parseTokenShorthand(p.slice(eq + 1));
        if (mk && mv > 0) out.perModel[mk] = mv;
      } else {
        var dv = parseTokenShorthand(p);
        if (dv > 0) out.defaultMax = dv;
      }
    }
    return out;
  }

  function formatMaxOutputSpec(prov) {
    if (!prov) return '';
    var parts = [];
    if (prov.defaultMaxOutputTokens > 0) {
      var d = prov.defaultMaxOutputTokens;
      parts.push(d >= 1024 && d % 1024 === 0 ? (Math.round(d / 1024) + 'k') : String(d));
    }
    var pm = prov.modelMaxOutputTokens;
    if (pm && typeof pm === 'object') {
      Object.keys(pm).forEach(function (k) {
        var v = Number(pm[k]);
        if (v > 0) parts.push(k + '=' + (v >= 1024 && v % 1024 === 0 ? (Math.round(v / 1024) + 'k') : String(v)));
      });
    }
    return parts.join(', ');
  }

  function parseProviderHeadersText(raw) {
    var out = {};
    var lines = String(raw || '').split(/\\r?\\n/);
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].trim();
      if (!line) continue;
      var idx = line.indexOf(':');
      if (idx <= 0) continue;
      var k = line.slice(0, idx).trim();
      var v = line.slice(idx + 1).trim();
      if (k && v) out[k] = v;
    }
    return out;
  }

  function formatProviderHeadersText(hdrs) {
    if (!hdrs || typeof hdrs !== 'object') return '';
    return Object.keys(hdrs).map(function (k) { return k + ': ' + hdrs[k]; }).join('\\n');
  }

  function openProviderModal(existing, modalOpts) {
    modalOpts = modalOpts || {};
    var reopenDetailId = (!modalOpts.onSaved && existing && state.activeProviderDetailId === existing.id) ? existing.id : null;
    var closedBySave = false;
    var reopenTimer = null;
    var scheduleReopen = function () {
      if (!reopenDetailId || reopenTimer) return;
      reopenTimer = setTimeout(function () {
        reopenTimer = null;
        openProviderDetailModal(reopenDetailId);
      }, 0);
    };
    var curFmt = existing ? (existing.apiFormat || 'openai') : 'openai';
    var curIconKey = (existing && existing.iconKey) || (existing ? resolveModelBrandKey(existing.name, existing.baseUrl, existing.oauthProviderId || '') : '');
    var curIconDataUrl = (existing && existing.iconDataUrl) || '';
    var curExtraEps = (existing && existing.extraEndpoints) || {};
    var curProfiles = existing ? ((state.modelResp && state.modelResp.config && state.modelResp.config.profiles) || []).filter(function (pr) { return pr.providerId === existing.id; }) : [];
    var initModelsStr = curProfiles.map(function (pr) { return pr.model; }).join(', ');
    var allProfs = (state.modelResp && state.modelResp.config && state.modelResp.config.profiles) || [];
    var iconMap = (typeof window !== 'undefined' && window.ROKBOT_PROVIDER_ICONS) || {};
    var builtinKeys = Object.keys(iconMap).slice(0, 36);

    var curCtxLabel = (existing && existing.defaultContextWindowTokens)
      ? (existing.defaultContextWindowTokens >= 1000000 && existing.defaultContextWindowTokens % 1000000 === 0 ? ((existing.defaultContextWindowTokens / 1000000) + 'm') : (Math.round(existing.defaultContextWindowTokens / 1000) + 'k'))
      : '';

    var titleHtml =
      '<div class="row" style="gap:9px;align-items:center">' +
      '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" style="color:var(--text-secondary)"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></svg>' +
      '<strong style="font-size:15.5px">' + esc(existing ? t('编辑供应商', 'Edit Provider') : t('自定义供应商', 'Custom Provider')) + '</strong>' +
      '</div>';

    var body =
      '<form id="providerModalForm" class="mq-form-grid">' +

      '<div class="mq-form-row">' +
      '<div class="mq-form-row-label">' + esc(t('名称', 'Name')) + '</div>' +
      '<div class="mq-form-row-body">' +
      '<input class="input" id="pmName" value="' + esc(existing ? existing.name : '') + '" placeholder="' + esc(t('例如 My Relay', 'e.g. My Relay')) + '" required />' +
      '</div>' +
      '</div>' +

      '<div class="mq-form-row">' +
      '<div class="mq-form-row-label">Base URL</div>' +
      '<div class="mq-form-row-body">' +
      '<div class="mq-seg-group" id="pmFormatSeg">' +
      [
        ['openai', t('OpenAI 兼容', 'OpenAI')],
        ['openai-responses', 'OpenAI Responses'],
        ['anthropic', t('Anthropic 兼容', 'Anthropic')],
        ['gemini', t('Gemini 兼容', 'Gemini')]
      ].map(function (entry) {
        return '<button type="button" class="mq-seg-btn' + (curFmt === entry[0] ? ' active' : '') + '" data-pm-fmt="' + entry[0] + '">' + esc(entry[1]) + '</button>';
      }).join('') +
      '</div>' +
      '<input type="hidden" id="pmFormat" value="' + esc(curFmt) + '" />' +
      '<input class="input mono" id="pmBaseUrl" value="' + esc(existing ? existing.baseUrl : '') + '" placeholder="https://.../v1" required />' +
      '<div class="row" style="gap:6px;flex-wrap:wrap">' +
      '<button type="button" class="btn btn-secondary btn-xs" id="pmDetectProtocolBtn" style="height:30px">' + esc(t('检测协议', 'Detect Protocol')) + '</button>' +
      '<input class="input mono" id="pmProbeModel" style="flex:1;min-width:150px;height:30px;font-size:12px" placeholder="' + esc(t('试用的模型 · 留空则自动挑选', 'Probe model (optional)')) + '" />' +
      '<button type="button" class="btn btn-secondary btn-xs" id="pmTestSelectedModelsBtn" style="height:30px">' + esc(t('逐个检测已选模型', 'Test Models')) + '</button>' +
      '</div>' +
      '<div id="pmDetectResultSlot" class="mq-probe-chips"></div>' +
      '</div>' +
      '</div>' +

      '<div class="mq-form-row">' +
      '<div class="mq-form-row-label">' + esc(t('API 密钥', 'API Key')) + '</div>' +
      '<div class="mq-form-row-body">' +
      '<div class="row" style="gap:8px;flex-wrap:nowrap">' +
      '<input class="input mono" id="pmApiKey" type="password" style="flex:1" autocomplete="new-password" placeholder="' + esc(existing && existing.hasApiKey ? t('已配置（留空保持原密钥）', 'Configured (leave blank to keep)') : t('粘贴 API 密钥', 'Paste API key')) + '" />' +
      '<button type="button" class="btn btn-ghost btn-xs" id="pmToggleKeyVisBtn" style="flex-shrink:0">' + esc(t('显示', 'Show')) + '</button>' +
      '</div>' +
      '</div>' +
      '</div>' +

      '<div class="mq-form-row">' +
      '<div class="mq-form-row-label">' + esc(t('图标', 'Icon')) + '</div>' +
      '<div class="mq-form-row-body">' +
      '<div class="row" style="gap:8px;flex-wrap:wrap;align-items:center">' +
      '<span class="mq-icon-preview-box" id="pmIconPreview">' + renderProviderIcon(curIconKey || 'custom', 22, curIconDataUrl) + '</span>' +
      '<button type="button" class="btn btn-secondary btn-xs" id="pmUploadIconBtn">' + esc(t('选择图片...', 'Upload...')) + '</button>' +
      '<input type="file" id="pmIconFileInput" accept="image/*" class="hidden" data-no-enhance="1" />' +
      '<button type="button" class="btn btn-secondary btn-xs" id="pmFetchIconBtn">' + esc(t('获取图标', 'Fetch Icon')) + '</button>' +
      '<button type="button" class="btn btn-secondary btn-xs" id="pmBuiltinIconBtn">' + esc(t('内置图标', 'Built-in')) + '</button>' +
      ((curIconDataUrl || curIconKey) ? '<button type="button" class="btn btn-ghost btn-xs" id="pmClearIconBtn">' + esc(t('清除', 'Clear')) + '</button>' : '') +
      '</div>' +
      '<div id="pmBuiltinIconGrid" class="mq-builtin-icon-grid hidden">' +
      builtinKeys.map(function (bk) {
        return '<button type="button" class="mq-builtin-icon-btn' + (curIconKey === bk && !curIconDataUrl ? ' active' : '') + '" data-pm-pick-icon="' + esc(bk) + '" title="' + esc(bk) + '">' + renderProviderIcon(bk, 18) + '</button>';
      }).join('') +
      '</div>' +
      '</div>' +
      '</div>' +

      '<div class="mq-form-row">' +
      '<div class="mq-form-row-label">' + esc(t('模型', 'Models')) + '</div>' +
      '<div class="mq-form-row-body">' +
      '<div class="row" style="gap:8px;flex-wrap:nowrap">' +
      '<input class="input mono" id="pmModelsInput" style="flex:1" value="' + esc(initModelsStr) + '" placeholder="' + esc(t('模型 ID，逗号分隔 · 例如 gpt-5.4, gemini-decision-1, rerank-v3.5', 'Model IDs, comma-separated (supports chat, decision, rerank)')) + '" />' +
      '<button type="button" class="btn btn-secondary btn-xs" id="pmFetchModelsBtn" style="flex-shrink:0;height:34px">' + esc(t('获取模型', 'Fetch Models')) + '</button>' +
      '</div>' +
      '<div style="margin-top:4px">' + checkboxHtml('pmBindDecisionGate', false, esc(t('如包含决策 / 审核 / 重排模型，保存后自动设为快速决策门控 (decisionGate)', 'If decision/moderation/rerank model included, bind as Decision Gate on save'))) + '</div>' +
      '<div id="pmFetchedModelsSlot" style="display:flex;flex-wrap:wrap;gap:5px;max-height:140px;overflow-y:auto"></div>' +
      '</div>' +
      '</div>' +

      '<div style="display:flex;flex-direction:column;gap:8px;padding-top:4px">' +
      '<button type="button" class="mq-collapse-trigger" id="pmAdvToggle"><span>' + esc(t('高级', 'Advanced')) + '</span><span id="pmAdvChev">' + CHEV_DOWN_SVG + '</span></button>' +
      '<div id="pmAdvBody" class="mq-collapse-body hidden">' +
      '<div class="row" style="gap:10px;flex-wrap:wrap">' +
      '<div class="field-group" style="margin:0;flex:1;min-width:180px"><label class="field-label">' + esc(t('上下文窗口', 'Context Window')) + '</label>' +
      '<input class="input mono" id="pmAdvCtx" value="' + esc(curCtxLabel) + '" placeholder="128k / 1m" />' +
      '<div class="mq-ctx-pills" style="margin-top:5px">' +
      ['128k', '200k', '256k', '400k', '512k', '1m'].map(function (c) {
        return '<button type="button" class="mq-ctx-pill" data-pm-ctx-pill="' + c + '">' + c.toUpperCase() + '</button>';
      }).join('') + '</div></div>' +
      '<div class="field-group" style="margin:0;flex:1;min-width:200px"><label class="field-label">' + esc(t('最大输出', 'Max Output')) + '</label>' +
      '<input class="input mono" id="pmAdvMaxOut" value="' + esc(formatMaxOutputSpec(existing)) + '" placeholder="' + esc(t('如 32k，或 gpt-5.4=128k', 'e.g. 32k, or gpt-5.4=128k')) + '" />' +
      '<div class="mq-ctx-pills" style="margin-top:5px">' +
      ['8k', '16k', '32k', '64k', '128k'].map(function (m) {
        return '<button type="button" class="mq-ctx-pill" data-pm-maxout-pill="' + m + '">' + m.toUpperCase() + '</button>';
      }).join('') + '</div></div>' +
      '</div>' +
      '<div class="field-group" style="margin:0"><label class="field-label">' + esc(t('自定义请求头（每行 Key: Value）', 'Custom Headers (Key: Value per line)')) + '</label>' +
      '<textarea class="textarea mono" id="pmAdvHeaders" rows="2" style="font-size:11.5px;min-height:54px" placeholder="X-Custom-Header: value">' + esc(formatProviderHeadersText(existing && existing.headers)) + '</textarea></div>' +
      '<div class="row" style="gap:10px;flex-wrap:wrap">' +
      '<div class="field-group" style="margin:0;width:130px"><label class="field-label">' + esc(t('超时（秒）', 'Timeout (sec)')) + '</label><input class="input mono" id="pmAdvTimeoutSec" type="number" min="5" max="600" placeholder="120" value="' + esc(existing && existing.timeoutMs ? String(Math.round(existing.timeoutMs / 1000)) : '') + '" /></div>' +
      '<div class="field-group" style="margin:0;flex:1;min-width:170px"><label class="field-label">' + esc(t('备用模型档案', 'Fallback Profile')) + '</label><select class="select" id="pmAdvFallback">' +
      '<option value="">' + esc(t('无', 'None')) + '</option>' +
      allProfs.filter(function (pr) { return !existing || pr.providerId !== existing.id; }).map(function (pr) {
        return '<option value="' + esc(pr.id) + '"' + (existing && existing.fallbackProfileId === pr.id ? ' selected' : '') + '>' + esc(pr.name + ' (' + pr.model + ')') + '</option>';
      }).join('') +
      '</select></div>' +
      '<div class="field-group" style="margin:0;flex:1;min-width:160px"><label class="field-label">' + esc(t('官网 URL', 'Website URL')) + '</label><input class="input mono" id="pmAdvWebsite" placeholder="https://..." value="' + esc((existing && existing.websiteUrl) || '') + '" /></div>' +
      '</div>' +
      '<div class="row" style="gap:16px;flex-wrap:wrap">' +
      checkboxHtml('pmAdvOnlyRouting', Boolean(existing && existing.onlyViaRouting), esc(t('只通过路由分组使用', 'Only use via routing groups'))) +
      checkboxHtml('pmAdvEnabled', !existing || existing.enabled !== false, esc(t('启用该供应商', 'Enable provider'))) +
      '</div>' +
      '</div>' +

      '<button type="button" class="mq-collapse-trigger" id="pmMoreEpToggle"><span>' + esc(t('更多端点', 'More Endpoints')) + '</span><span id="pmMoreEpChev">' + CHEV_DOWN_SVG + '</span></button>' +
      '<div id="pmMoreEpBody" class="mq-collapse-body hidden">' +
      '<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:8px">' +
      '<div class="field-group" style="margin:0"><label class="field-label">OpenAI Chat URL</label><input class="input mono" id="pmEpOpenai" placeholder="https://.../v1" value="' + esc(curExtraEps.openai || '') + '" /></div>' +
      '<div class="field-group" style="margin:0"><label class="field-label">OpenAI Responses URL</label><input class="input mono" id="pmEpResponses" placeholder="https://.../v1" value="' + esc(curExtraEps['openai-responses'] || '') + '" /></div>' +
      '<div class="field-group" style="margin:0"><label class="field-label">Anthropic URL</label><input class="input mono" id="pmEpAnthropic" placeholder="https://..." value="' + esc(curExtraEps.anthropic || '') + '" /></div>' +
      '<div class="field-group" style="margin:0"><label class="field-label">Decision / Rerank URL</label><input class="input mono" id="pmEpDecision" placeholder="https://.../rerank" value="' + esc(curExtraEps.decision || '') + '" /></div>' +
      '<div class="field-group" style="margin:0"><label class="field-label">Image URL</label><input class="input mono" id="pmEpImage" placeholder="https://.../v1/images/generations" value="' + esc(curExtraEps.image || '') + '" /></div>' +
      '<div class="field-group" style="margin:0"><label class="field-label">Video URL</label><input class="input mono" id="pmEpVideo" placeholder="https://.../v1/videos" value="' + esc(curExtraEps.video || '') + '" /></div>' +
      '<div class="field-group" style="margin:0"><label class="field-label">STT URL</label><input class="input mono" id="pmEpStt" placeholder="https://.../v1/audio/transcriptions" value="' + esc(curExtraEps.stt || '') + '" /></div>' +
      '<div class="field-group" style="margin:0"><label class="field-label">TTS URL</label><input class="input mono" id="pmEpTts" placeholder="https://.../v1/audio/speech" value="' + esc(curExtraEps.tts || '') + '" /></div>' +
      '<div class="field-group" style="margin:0"><label class="field-label">Realtime WS URL</label><input class="input mono" id="pmEpRealtime" placeholder="wss://.../v1/realtime" value="' + esc(curExtraEps.realtime || '') + '" /></div>' +
      '<div class="field-group" style="margin:0"><label class="field-label">Web Search URL</label><input class="input mono" id="pmEpWebSearch" placeholder="https://.../search" value="' + esc(curExtraEps.webSearch || '') + '" /></div>' +
      '</div>' +
      '</div>' +
      '</div>' +

      '<div class="row" style="justify-content:flex-end;gap:8px;margin-top:8px;padding-top:12px;border-top:1px solid var(--border-subtle)">' +
      '<button type="button" class="btn btn-secondary btn-sm" id="pmCancelBtn">' + esc(t('取消', 'Cancel')) + '</button>' +
      '<button type="submit" class="btn btn-sm">' + esc(existing ? t('保存', 'Save') : t('添加', 'Add')) + '</button>' +
      '</div>' +
      '</form>';

    openModal(existing ? t('编辑供应商', 'Edit Provider') : t('自定义供应商', 'Custom Provider'), body, function (close) {
      var selectedIconKey = curIconKey;
      var selectedIconDataUrl = curIconDataUrl;
      var refreshIconPreview = function () {
        var box = document.getElementById('pmIconPreview');
        if (box) box.innerHTML = renderProviderIcon(selectedIconKey || 'custom', 22, selectedIconDataUrl);
      };

      var cancelBtn = document.getElementById('pmCancelBtn');
      if (cancelBtn) cancelBtn.onclick = close;

      var setFmt = function (fmt) {
        var hid = document.getElementById('pmFormat');
        if (hid) hid.value = fmt === 'gemini' ? 'openai' : fmt;
        var segs = document.querySelectorAll('[data-pm-fmt]');
        for (var i = 0; i < segs.length; i++) {
          segs[i].classList.toggle('active', segs[i].getAttribute('data-pm-fmt') === fmt);
        }
      };
      var segBtns = document.querySelectorAll('[data-pm-fmt]');
      for (var si = 0; si < segBtns.length; si++) {
        segBtns[si].onclick = function () {
          var f = this.getAttribute('data-pm-fmt') || 'openai';
          setFmt(f);
        };
      }

      var keyToggle = document.getElementById('pmToggleKeyVisBtn');
      var keyInp = document.getElementById('pmApiKey');
      if (keyToggle && keyInp) {
        keyToggle.onclick = function () {
          var show = keyInp.type === 'password';
          keyInp.type = show ? 'text' : 'password';
          keyToggle.textContent = show ? t('隐藏', 'Hide') : t('显示', 'Show');
        };
      }

      var toggleCollapse = function (btnId, bodyId, chevId) {
        var btn = document.getElementById(btnId);
        var panel = document.getElementById(bodyId);
        var chev = document.getElementById(chevId);
        if (!btn || !panel) return;
        btn.onclick = function () {
          var willOpen = panel.classList.contains('hidden');
          panel.classList.toggle('hidden', !willOpen);
          if (chev) chev.innerHTML = willOpen ? CHEV_UP_SVG : CHEV_DOWN_SVG;
        };
      };
      toggleCollapse('pmAdvToggle', 'pmAdvBody', 'pmAdvChev');
      toggleCollapse('pmMoreEpToggle', 'pmMoreEpBody', 'pmMoreEpChev');

      var ctxPills = document.querySelectorAll('[data-pm-ctx-pill]');
      for (var cp = 0; cp < ctxPills.length; cp++) {
        ctxPills[cp].onclick = function () {
          var inp = document.getElementById('pmAdvCtx');
          if (inp) inp.value = this.getAttribute('data-pm-ctx-pill') || '';
        };
      }
      var moPills = document.querySelectorAll('[data-pm-maxout-pill]');
      for (var mp = 0; mp < moPills.length; mp++) {
        moPills[mp].onclick = function () {
          var inp = document.getElementById('pmAdvMaxOut');
          if (inp) inp.value = this.getAttribute('data-pm-maxout-pill') || '';
        };
      }

      var upBtn = document.getElementById('pmUploadIconBtn');
      var upInp = document.getElementById('pmIconFileInput');
      if (upBtn && upInp) {
        upBtn.onclick = function () { upInp.click(); };
        upInp.onchange = function () {
          var f = upInp.files && upInp.files[0];
          if (!f) return;
          if (f.size > 48 * 1024) {
            toast(t('图标文件需小于 48KB', 'Icon file must be under 48KB'), 'warning');
            return;
          }
          var rd = new FileReader();
          rd.onload = function () {
            selectedIconDataUrl = String(rd.result || '');
            refreshIconPreview();
          };
          rd.readAsDataURL(f);
          upInp.value = '';
        };
      }

      var fetchIconBtn = document.getElementById('pmFetchIconBtn');
      if (fetchIconBtn) {
        fetchIconBtn.onclick = async function () {
          var bu = document.getElementById('pmBaseUrl').value.trim();
          if (!bu) return toast(t('请先填写 Base URL', 'Enter Base URL first'), 'warning');
          fetchIconBtn.disabled = true;
          try {
            var res = await api('/model/providers/fetch-icon', { method: 'POST', body: JSON.stringify({ baseUrl: bu }) });
            if (res && res.ok && res.dataUrl) {
              selectedIconDataUrl = res.dataUrl;
              refreshIconPreview();
              toast(t('已获取网站图标', 'Fetched favicon'), 'success');
            } else {
              toast((res && res.error) || t('未获取到图标', 'Favicon not found'), 'warning');
            }
          } catch (err) {
            toast((err && err.message) || t('获取图标失败', 'Failed to fetch icon'), 'danger');
          } finally {
            fetchIconBtn.disabled = false;
          }
        };
      }

      var biBtn = document.getElementById('pmBuiltinIconBtn');
      var biGrid = document.getElementById('pmBuiltinIconGrid');
      if (biBtn && biGrid) {
        biBtn.onclick = function () { biGrid.classList.toggle('hidden'); };
        var biPickers = biGrid.querySelectorAll('[data-pm-pick-icon]');
        for (var bkIdx = 0; bkIdx < biPickers.length; bkIdx++) {
          biPickers[bkIdx].onclick = function () {
            selectedIconKey = this.getAttribute('data-pm-pick-icon') || '';
            selectedIconDataUrl = '';
            refreshIconPreview();
            for (var j = 0; j < biPickers.length; j++) biPickers[j].classList.toggle('active', biPickers[j] === this);
            biGrid.classList.add('hidden');
          };
        }
      }

      var clrIconBtn = document.getElementById('pmClearIconBtn');
      if (clrIconBtn) {
        clrIconBtn.onclick = function () {
          selectedIconKey = '';
          selectedIconDataUrl = '';
          refreshIconPreview();
        };
      }

      var renderModelPickChips = function (list) {
        var slot = document.getElementById('pmFetchedModelsSlot');
        if (!slot) return;
        var mInp = document.getElementById('pmModelsInput');
        var curList = (mInp ? mInp.value : '').split(/[,;\\n]+/).map(function (s) { return s.trim(); }).filter(Boolean);
        var curSet = {};
        curList.forEach(function (id) { curSet[id] = true; });
        slot.innerHTML = (list || []).slice(0, 60).map(function (mid) {
          return '<button type="button" class="mq-model-pick-chip' + (curSet[mid] ? ' active' : '') + '" data-pm-toggle-model="' + esc(mid) + '">' + (curSet[mid] ? '&#10003; ' : '+ ') + esc(mid) + '</button>';
        }).join('');
        var chips = slot.querySelectorAll('[data-pm-toggle-model]');
        for (var ci = 0; ci < chips.length; ci++) {
          chips[ci].onclick = function () {
            var mid = this.getAttribute('data-pm-toggle-model') || '';
            var inp = document.getElementById('pmModelsInput');
            if (!inp || !mid) return;
            var arr = inp.value.split(/[,;\\n]+/).map(function (s) { return s.trim(); }).filter(Boolean);
            var pos = arr.indexOf(mid);
            if (pos >= 0) arr.splice(pos, 1);
            else arr.push(mid);
            inp.value = arr.join(', ');
            renderModelPickChips(list);
          };
        }
      };

      var detectBtn = document.getElementById('pmDetectProtocolBtn');
      if (detectBtn) {
        detectBtn.onclick = async function () {
          var bu = document.getElementById('pmBaseUrl').value.trim();
          if (!bu) return toast(t('请先填写 Base URL', 'Enter Base URL first'), 'warning');
          var slot = document.getElementById('pmDetectResultSlot');
          if (slot) slot.innerHTML = '<span class="mq-probe-chip">' + esc(t('检测中...', 'Detecting...')) + '</span>';
          detectBtn.disabled = true;
          try {
            var res = await api('/model/providers/detect-protocol', {
              method: 'POST',
              body: JSON.stringify({
                baseUrl: bu,
                apiKey: document.getElementById('pmApiKey').value.trim() || undefined,
                providerId: existing ? existing.id : undefined,
                model: document.getElementById('pmProbeModel').value.trim() || undefined,
                headers: parseProviderHeadersText(document.getElementById('pmAdvHeaders').value)
              })
            });
            if (res && res.detectedFormat) {
              setFmt(res.detectedFormat);
            }
            if (slot) {
              slot.innerHTML = (res.results || []).map(function (r) {
                return '<span class="mq-probe-chip ' + (r.ok ? 'ok' : 'err') + '" title="' + esc(r.error || '') + '">' + esc(r.format + ' ' + (r.ok ? (r.latencyMs + 'ms') : ('HTTP ' + r.status))) + '</span>';
              }).join('');
            }
            if (res && Array.isArray(res.discoveredModels) && res.discoveredModels.length > 0) {
              renderModelPickChips(res.discoveredModels);
            }
            if (res && res.detectedFormat) toast(t('检测到协议：' + res.detectedFormat, 'Detected: ' + res.detectedFormat), 'success');
          } catch (err) {
            if (slot) slot.innerHTML = '<span class="mq-probe-chip err">' + esc((err && err.message) || 'Error') + '</span>';
          } finally {
            detectBtn.disabled = false;
          }
        };
      }

      var fetchModelsBtn = document.getElementById('pmFetchModelsBtn');
      if (fetchModelsBtn) {
        fetchModelsBtn.onclick = async function () {
          var bu = document.getElementById('pmBaseUrl').value.trim();
          if (!bu) return toast(t('请先填写 Base URL', 'Enter Base URL first'), 'warning');
          fetchModelsBtn.disabled = true;
          try {
            var res = await api('/model/sync', {
              method: 'POST',
              body: JSON.stringify({
                providerId: existing ? existing.id : undefined,
                apiFormat: document.getElementById('pmFormat').value || 'openai',
                baseUrl: bu,
                apiKey: document.getElementById('pmApiKey').value.trim() || undefined,
                autoImportChatProfiles: false
              })
            });
            var list = (res && res.models) ? res.models.map(function (m) { return typeof m === 'string' ? m : m.id; }).filter(Boolean) : [];
            if (list.length > 0) {
              renderModelPickChips(list);
              toast(t('获取到 ' + list.length + ' 个模型，点击即可加入', 'Fetched ' + list.length + ' models'), 'success');
            } else {
              toast(t('未获取到模型列表', 'No models returned'), 'warning');
            }
          } catch (err) {
            toast((err && err.message) || t('获取模型失败', 'Fetch models failed'), 'danger');
          } finally {
            fetchModelsBtn.disabled = false;
          }
        };
      }

      var testModelsBtn = document.getElementById('pmTestSelectedModelsBtn');
      if (testModelsBtn) {
        testModelsBtn.onclick = async function () {
          var bu = document.getElementById('pmBaseUrl').value.trim();
          if (!bu) return toast(t('请先填写 Base URL', 'Enter Base URL first'), 'warning');
          var rawMs = document.getElementById('pmModelsInput').value.split(/[,;\\n]+/).map(function (s) { return s.trim(); }).filter(Boolean);
          var probeM = document.getElementById('pmProbeModel').value.trim();
          var list = probeM ? [probeM] : rawMs;
          if (list.length === 0) return toast(t('请先输入要检测的模型 ID', 'Enter at least one model ID to test'), 'warning');
          var slot = document.getElementById('pmDetectResultSlot');
          if (slot) slot.innerHTML = '<span class="mq-probe-chip">' + esc(t('正在检测 ' + list.length + ' 个模型...', 'Testing ' + list.length + ' models...')) + '</span>';
          testModelsBtn.disabled = true;
          var inlineEps = {};
          [['openai', 'pmEpOpenai'], ['openai-responses', 'pmEpResponses'], ['anthropic', 'pmEpAnthropic'], ['decision', 'pmEpDecision'], ['image', 'pmEpImage'], ['video', 'pmEpVideo'], ['stt', 'pmEpStt'], ['tts', 'pmEpTts'], ['realtime', 'pmEpRealtime'], ['webSearch', 'pmEpWebSearch']].forEach(function (pair) {
            var ev = document.getElementById(pair[1]) ? document.getElementById(pair[1]).value.trim() : '';
            if (ev) inlineEps[pair[0]] = ev;
          });
          try {
            var res = await api('/model/providers/test-models', {
              method: 'POST',
              body: JSON.stringify({
                baseUrl: bu,
                apiFormat: document.getElementById('pmFormat').value || 'openai',
                apiKey: document.getElementById('pmApiKey').value.trim() || undefined,
                providerId: existing ? existing.id : undefined,
                models: list,
                headers: parseProviderHeadersText(document.getElementById('pmAdvHeaders').value),
                extraEndpoints: Object.keys(inlineEps).length > 0 ? inlineEps : undefined
              })
            });
            if (slot) {
              slot.innerHTML = (res.results || []).map(function (r) {
                return '<span class="mq-probe-chip ' + (r.ok ? 'ok' : 'err') + '" title="' + esc(r.error || '') + '">' + esc(r.model + ' ' + (r.ok ? (r.latencyMs + 'ms') : ('HTTP ' + r.status))) + '</span>';
              }).join('');
            }
          } catch (err) {
            if (slot) slot.innerHTML = '<span class="mq-probe-chip err">' + esc((err && err.message) || 'Error') + '</span>';
          } finally {
            testModelsBtn.disabled = false;
          }
        };
      }

      document.getElementById('providerModalForm').onsubmit = async function (e) {
        e.preventDefault();
        var cfg = JSON.parse(JSON.stringify(state.modelResp.config));
        var name = document.getElementById('pmName').value.trim();
        var apiFormat = document.getElementById('pmFormat').value || 'openai';
        var baseUrl = document.getElementById('pmBaseUrl').value.trim();
        var apiKey = cleanApiKeyInput(document.getElementById('pmApiKey').value);
        if (apiKey && isLikelyUrlAsApiKey(apiKey)) {
          return toast(t('API Key 不能是网址，请粘贴有效的 API 密钥 (例如 sk-or-v1-...)', 'API Key cannot be a URL'), 'warning');
        }
        var provId = existing ? existing.id : ('prov-' + Date.now().toString(36));
        var parsedCtx = parseTokenShorthand(document.getElementById('pmAdvCtx').value);
        var moSpec = parseMaxOutputSpec(document.getElementById('pmAdvMaxOut').value);
        var hdrs = parseProviderHeadersText(document.getElementById('pmAdvHeaders').value);
        var tSec = Number(document.getElementById('pmAdvTimeoutSec').value || 0);
        var nextEps = {};
        [['openai', 'pmEpOpenai'], ['openai-responses', 'pmEpResponses'], ['anthropic', 'pmEpAnthropic'], ['decision', 'pmEpDecision'], ['image', 'pmEpImage'], ['video', 'pmEpVideo'], ['stt', 'pmEpStt'], ['tts', 'pmEpTts'], ['realtime', 'pmEpRealtime'], ['webSearch', 'pmEpWebSearch']].forEach(function (pair) {
          var v = document.getElementById(pair[1]) ? document.getElementById(pair[1]).value.trim() : '';
          if (v) nextEps[pair[0]] = v;
        });

        var nextProv = Object.assign({}, existing || {}, {
          id: provId,
          name: name,
          apiFormat: apiFormat,
          baseUrl: baseUrl,
          enabled: document.getElementById('pmAdvEnabled').checked,
          onlyViaRouting: document.getElementById('pmAdvOnlyRouting').checked,
          fallbackProfileId: document.getElementById('pmAdvFallback').value.trim() || '',
          websiteUrl: document.getElementById('pmAdvWebsite').value.trim() || undefined,
          iconKey: selectedIconKey || '',
          iconDataUrl: selectedIconDataUrl || '',
          defaultContextWindowTokens: parsedCtx || 0,
          defaultMaxOutputTokens: moSpec.defaultMax || 0,
          modelMaxOutputTokens: Object.keys(moSpec.perModel).length > 0 ? moSpec.perModel : null,
          headers: Object.keys(hdrs).length > 0 ? hdrs : null,
          extraEndpoints: Object.keys(nextEps).length > 0 ? nextEps : null,
          timeoutMs: tSec > 0 ? Math.round(tSec * 1000) : 0
        });
        if (apiKey) {
          nextProv.apiKey = apiKey;
          delete nextProv.keyPreview;
          if (Array.isArray(nextProv.apiKeys) && nextProv.apiKeys.length > 0) {
            var actIdx = nextProv.apiKeys.findIndex(function (k) { return k && k.active !== false; });
            if (actIdx < 0) actIdx = 0;
            nextProv.apiKeys = nextProv.apiKeys.map(function (k, idx) {
              if (idx !== actIdx) return k;
              var updated = Object.assign({}, k, { apiKey: apiKey });
              delete updated.keyPreview;
              return updated;
            });
          }
        }

        if (existing) {
          cfg.providers = cfg.providers.map(function (p) { return p.id === provId ? nextProv : p; });
        } else {
          cfg.providers.push(nextProv);
        }

        var modelIds = document.getElementById('pmModelsInput').value.split(/[,;\\n]+/).map(function (s) { return s.trim(); }).filter(Boolean);
        var existingModelSet = {};
        cfg.profiles.forEach(function (pr) { if (pr.providerId === provId) existingModelSet[pr.model] = true; });
        modelIds.forEach(function (mid) {
          if (!existingModelSet[mid]) {
            existingModelSet[mid] = true;
            var ctxTok = parsedCtx || 128000;
            var liveEffPM = getCatalogModelEfforts(provId, mid);
            var profEffPM = liveEffPM ? ['default'].concat(liveEffPM.filter(function (e) { return e !== 'default'; })) : ['default', 'low', 'medium', 'high'];
            cfg.profiles.push({
              id: 'prof-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6),
              name: name + ' · ' + mid,
              providerId: provId,
              model: mid,
              efforts: profEffPM,
              contextWindowTokens: ctxTok,
              summaryThresholdTokens: Math.round(ctxTok * 0.75)
            });
          }
        });

        var bindDecEl = document.getElementById('pmBindDecisionGate');
        if (bindDecEl && bindDecEl.checked) {
          var decMid = modelIds.find(function (mid) { return isUiDecisionModelId(mid); });
          var matchedProf = decMid ? cfg.profiles.find(function (pr) { return pr.providerId === provId && pr.model === decMid; }) : null;
          if (matchedProf) {
            cfg.scenarioRoutes = Object.assign({}, cfg.scenarioRoutes || {}, {
              decisionGate: { profileId: matchedProf.id, effort: 'default' }
            });
          }
        }

        try {
          var saveRes = await api('/model', { method: 'PUT', body: JSON.stringify(cfg) });
          var prevCatalogs = state.syncedCatalogs || (state.modelResp && state.modelResp.syncedCatalogs) || {};
          if (saveRes && saveRes.syncedCatalogs) state.syncedCatalogs = saveRes.syncedCatalogs;
          state.modelResp = (saveRes && !saveRes.syncedCatalogs) ? Object.assign({}, saveRes, { syncedCatalogs: prevCatalogs }) : saveRes;
          if (apiKey) {
            if (state.providerCredits) delete state.providerCredits[provId];
            if (state.providerLastTestResult) delete state.providerLastTestResult[provId];
          }
          closedBySave = true;
          close();
          toast(existing ? t('供应商已保存', 'Provider saved') : t('已添加自定义供应商', 'Custom provider added'), 'success');
          if (typeof modalOpts.onSaved === 'function') {
            modalOpts.onSaved(nextProv, saveRes);
          } else {
            render();
            if (reopenDetailId) openProviderDetailModal(reopenDetailId);
          }
        } catch (err) { toast(err.message, 'danger'); }
      };
    }, { wide: true, titleHtml: titleHtml, onClose: function () { if (!closedBySave) scheduleReopen(); } });
  }

  function openQuickModelTuningModal(profileId) {
    var cfg = state.modelResp && state.modelResp.config;
    var prof = cfg && (cfg.profiles || []).find(function (p) { return p.id === profileId; });
    if (!prof) return;
    var curCtx = Number(prof.contextWindowTokens || 0);
    var curSum = Number(prof.summaryThresholdTokens || (curCtx ? Math.round(curCtx * 0.75) : 0));
    var curPrice = prof.pricing || { input: '', output: '', cacheRead: '', cacheWrite: '', currency: 'USD', source: '' };
    var presetHtml = [64000, 128000, 200000, 256000, 400000, 512000, 1000000, 2000000].map(function (cv) {
      var lbl = cv >= 1000000 ? ((cv / 1000000) + 'M') : (Math.round(cv / 1000) + 'K');
      return '<button type="button" class="mq-ctx-pill' + (curCtx === cv ? ' active' : '') + '" data-qt-ctx="' + cv + '">' + lbl + '</button>';
    }).join('');
    var body =
      '<form id="qtModalForm">' +
      '<div style="font-size:12px;color:var(--text-muted);margin-bottom:10px">' + esc(prof.name) + ' · <span class="mono">' + esc(prof.model) + '</span>' +
      (curPrice.source ? (' <span class="badge">' + esc(priceSourceLabel(curPrice.source)) + '</span>') : '') + '</div>' +
      '<div class="field-group"><label class="field-label">' + esc(t('上下文窗口快捷预设', 'Context Window Presets')) + '</label><div class="mq-ctx-pills">' + presetHtml + '</div></div>' +
      '<div class="row" style="gap:10px;margin-bottom:12px;align-items:flex-end">' +
      '<div class="field-group" style="margin:0;flex:1"><label class="field-label">' + esc(t('上下文窗口 (支持 128k / 1m)', 'Context Window')) + '</label><input class="input mono" id="qtCtx" value="' + esc(curCtx ? String(curCtx) : '') + '" placeholder="1048576" /></div>' +
      '<div class="field-group" style="margin:0;flex:1"><label class="field-label">' + esc(t('自动压缩阈值', 'Compaction Threshold')) + '</label><input class="input mono" id="qtSum" value="' + esc(curSum ? String(curSum) : '') + '" placeholder="400000" /></div>' +
      '<div class="field-group" style="margin:0;flex-shrink:0"><label class="field-label">' + esc(t('压缩模式', 'Compaction')) + '</label>' + contextModeSelectHtml('qtMode', contextModeOf(prof)) + '</div>' +
      '</div>' +
      '<div id="qtModeHint" style="margin-bottom:12px">' + contextModeHintHtml(prof) + '</div>' +
      '<div style="font-size:12px;font-weight:600;color:var(--text-secondary);margin-bottom:6px">' + esc(t('价格配置 ($ / 1M Tokens)', 'Pricing ($ / 1M Tokens)')) + '</div>' +
      '<div class="row" style="gap:8px;margin-bottom:12px">' +
      '<div class="field-group" style="margin:0;flex:1"><label class="field-label">' + esc(t('输入', 'Input')) + '</label><input class="input mono" id="qtPriceIn" type="number" step="any" min="0" value="' + esc(curPrice.input != null ? String(curPrice.input) : '') + '" /></div>' +
      '<div class="field-group" style="margin:0;flex:1"><label class="field-label">' + esc(t('输出', 'Output')) + '</label><input class="input mono" id="qtPriceOut" type="number" step="any" min="0" value="' + esc(curPrice.output != null ? String(curPrice.output) : '') + '" /></div>' +
      '<div class="field-group" style="margin:0;flex:1"><label class="field-label">' + esc(t('缓存读', 'Cache R')) + '</label><input class="input mono" id="qtPriceCR" type="number" step="any" min="0" value="' + esc(curPrice.cacheRead != null ? String(curPrice.cacheRead) : '') + '" /></div>' +
      '<div class="field-group" style="margin:0;flex:1"><label class="field-label">' + esc(t('缓存写', 'Cache W')) + '</label><input class="input mono" id="qtPriceCW" type="number" step="any" min="0" value="' + esc(curPrice.cacheWrite != null ? String(curPrice.cacheWrite) : '') + '" /></div>' +
      '</div>' +
      '<div class="row" style="justify-content:space-between;gap:8px">' +
      '<button type="button" class="btn btn-secondary btn-sm" id="qtResetPriceBtn">' + esc(t('恢复参考价', 'Reset Ref Price')) + '</button>' +
      '<div class="row" style="gap:8px"><button type="submit" class="btn btn-sm">' + esc(t('保存生效', 'Save & Apply')) + '</button></div>' +
      '</div>' +
      '</form>';
    openModal(t('快速调整模型规格与价格', 'Quick Model Context & Pricing'), body, function (close) {
      bindContextModeInputs(document.getElementById('qtMode'), document.getElementById('qtSum'), document.getElementById('qtModeHint'));
      var btns = document.querySelectorAll('[data-qt-ctx]');
      for (var i = 0; i < btns.length; i++) {
        btns[i].onclick = function () {
          var v = Number(this.getAttribute('data-qt-ctx') || 0);
          if (!v) return;
          document.getElementById('qtCtx').value = String(v);
          document.getElementById('qtSum').value = String(Math.round(v * 0.75));
          for (var j = 0; j < btns.length; j++) btns[j].classList.toggle('active', btns[j] === this);
        };
      }
      var rBtn = document.getElementById('qtResetPriceBtn');
      if (rBtn) rBtn.onclick = async function () {
        try {
          var res = await api('/model/profiles/' + encodeURIComponent(profileId), { method: 'PATCH', body: JSON.stringify({ resetPricing: true }) });
          if (res.config) state.modelResp = Object.assign({}, state.modelResp, res);
          toast(t('已恢复参考价', 'Reference pricing restored'), 'info');
          close();
          if (state.activeProviderDetailId) refreshProviderDetailModal(state.activeProviderDetailId, async function (c) { state.modelResp = await api('/model', { method: 'PUT', body: JSON.stringify(c) }); });
          render();
        } catch (err) { toast((err && err.message) || t('恢复失败', 'Reset failed'), 'danger'); }
      };
      document.getElementById('qtModalForm').onsubmit = async function (e) {
        e.preventDefault();
        var ctxVal = parseTokenShorthand(document.getElementById('qtCtx').value);
        var sumVal = parseTokenShorthand(document.getElementById('qtSum').value);
        var qtMode = (document.getElementById('qtMode') || {}).value || contextModeOf(prof);
        var patch = { contextMode: qtMode };
        if (ctxVal > 0) patch.contextWindowTokens = ctxVal;
        // While inheriting, the profile keeps its own threshold; the global default decides at runtime.
        if (qtMode !== 'inherit' && sumVal > 0) patch.summaryThresholdTokens = sumVal;
        var pin = document.getElementById('qtPriceIn').value.trim();
        var pout = document.getElementById('qtPriceOut').value.trim();
        if (pin !== '' && pout !== '') {
          var pObj = { input: Number(pin), output: Number(pout), currency: 'USD', source: 'custom' };
          var pcr = document.getElementById('qtPriceCR').value.trim();
          var pcw = document.getElementById('qtPriceCW').value.trim();
          if (pcr !== '' && Number.isFinite(Number(pcr))) pObj.cacheRead = Number(pcr);
          if (pcw !== '' && Number.isFinite(Number(pcw))) pObj.cacheWrite = Number(pcw);
          patch.pricing = pObj;
        }
        try {
          var res = await api('/model/profiles/' + encodeURIComponent(profileId), { method: 'PATCH', body: JSON.stringify(patch) });
          if (res.config) state.modelResp = Object.assign({}, state.modelResp, res);
          if (res.syncedCatalogs) state.syncedCatalogs = res.syncedCatalogs;
          toast(t('已保存模型规格与价格', 'Model context & pricing saved'), 'success');
          close();
          if (state.activeProviderDetailId) {
            var pdmEl = document.getElementById('providerDetailModalContent');
            if (pdmEl) refreshProviderDetailModal(state.activeProviderDetailId, async function (c) { state.modelResp = await api('/model', { method: 'PUT', body: JSON.stringify(c) }); });
          }
          render();
        } catch (err) { toast((err && err.message) || t('保存失败', 'Save failed'), 'danger'); }
      };
    });
  }

  function openProfileModal(existing, defaultProviderId) {
    var providers = state.modelResp.config.providers || [];
    var chosenProvId = (existing && existing.providerId) || defaultProviderId || (providers[0] && providers[0].id) || '';
    var curCtx = (existing && existing.contextWindowTokens) || 128000;
    var curSum = (existing && existing.summaryThresholdTokens) || Math.round(curCtx * 0.75);
    var curPrice = (existing && existing.pricing) || null;
    var ctxChips = [64, 128, 200, 256, 400, 512, 1000, 2000].map(function (k) {
      return '<button type="button" class="pill-btn" data-ctx-k="' + k + '">' + (k >= 1000 ? ((k / 1000) + 'M') : (k + 'K')) + '</button>';
    }).join('');
    var body =
      '<form id="profileModalForm">' +
      '<div class="field-group"><label class="field-label">' + esc(t('所属模型服务', 'Provider')) + '</label><select class="select" id="prfProvider">' +
      providers.map(function (p) { return '<option value="' + esc(p.id) + '"' + (p.id === chosenProvId ? ' selected' : '') + '>' + esc(p.name) + '</option>'; }).join('') +
      '</select></div>' +
      '<div class="field-group"><label class="field-label">' + esc(t('档案显示名称', 'Profile Name')) + '</label><input class="input" id="prfName" value="' + esc(existing ? existing.name : '') + '" placeholder="GPT-4o / Claude Sonnet" required /></div>' +
      '<div class="field-group"><label class="field-label">Model ID</label><input class="input mono" id="prfModel" value="' + esc(existing ? existing.model : '') + '" placeholder="gpt-4o" required /></div>' +
      '<div class="field-group"><div class="row" style="justify-content:space-between;margin-bottom:6px;flex-wrap:wrap;gap:4px"><label class="field-label" style="margin:0">' + esc(t('上下文窗口 (Tokens)', 'Context Window')) + '</label><div class="row" style="gap:4px;flex-wrap:wrap">' + ctxChips + '</div></div>' +
      '<div class="row" style="gap:8px">' + contextModeSelectHtml('prfMode', existing ? contextModeOf(existing) : 'inherit', ' title="' + esc(t('压缩模式', 'Compaction mode')) + '"') + '<input class="input mono" id="prfCtx" style="flex:1" value="' + esc(String(curCtx)) + '" placeholder="128000 / 1m" /><input class="input mono" id="prfSum" style="flex:1" value="' + esc(String(curSum)) + '" placeholder="96000 / 400k" title="' + esc(t('自动摘要阈值', 'Summary threshold')) + '" /></div>' +
      '<div id="prfModeHint" style="margin-top:6px">' + contextModeHintHtml(existing) + '</div></div>' +
      '<div class="field-group"><div class="row" style="justify-content:space-between;margin-bottom:6px"><label class="field-label" style="margin:0">' + esc(t('价格 ($ / 1M Tokens，留空自动使用参考价)', 'Pricing ($ / 1M Tokens)')) + '</label>' +
      '<span class="badge" id="prfPriceSrcBadge">' + esc(curPrice ? priceSourceLabel(curPrice.source) : t('自动参考价', 'Auto ref')) + '</span></div>' +
      '<div class="row" style="gap:6px">' +
      '<input class="input mono" id="prfPriceIn" type="number" step="any" min="0" style="flex:1" placeholder="' + esc(t('输入', 'In')) + '" value="' + esc(curPrice && curPrice.input != null ? String(curPrice.input) : '') + '" />' +
      '<input class="input mono" id="prfPriceOut" type="number" step="any" min="0" style="flex:1" placeholder="' + esc(t('输出', 'Out')) + '" value="' + esc(curPrice && curPrice.output != null ? String(curPrice.output) : '') + '" />' +
      '<input class="input mono" id="prfPriceCR" type="number" step="any" min="0" style="flex:1" placeholder="' + esc(t('缓存读', 'CacheR')) + '" value="' + esc(curPrice && curPrice.cacheRead != null ? String(curPrice.cacheRead) : '') + '" />' +
      '<input class="input mono" id="prfPriceCW" type="number" step="any" min="0" style="flex:1" placeholder="' + esc(t('缓存写', 'CacheW')) + '" value="' + esc(curPrice && curPrice.cacheWrite != null ? String(curPrice.cacheWrite) : '') + '" />' +
      '</div></div>' +
      '<div class="row" style="justify-content:flex-end;margin-top:16px"><button type="submit" class="btn">' + esc(existing ? t('保存修改', 'Save Changes') : t('添加档案', 'Add Profile')) + '</button></div>' +
      '</form>';
    openModal(existing ? t('编辑模型档案', 'Edit Model Profile') : t('添加模型档案', 'Add Model Profile'), body, function (close) {
      bindContextModeInputs(document.getElementById('prfMode'), document.getElementById('prfSum'), document.getElementById('prfModeHint'));
      var chipBtns = document.querySelectorAll('[data-ctx-k]');
      for (var ci = 0; ci < chipBtns.length; ci++) {
        chipBtns[ci].onclick = function () {
          var k = Number(this.getAttribute('data-ctx-k') || 128);
          var tokens = k * 1000;
          document.getElementById('prfCtx').value = String(tokens);
          document.getElementById('prfSum').value = String(Math.round(tokens * 0.75));
        };
      }
      var prfModelInp = document.getElementById('prfModel');
      var prfPriceDirty = Boolean(curPrice && curPrice.source === 'custom');
      ['prfPriceIn', 'prfPriceOut', 'prfPriceCR', 'prfPriceCW'].forEach(function (fid) {
        var el = document.getElementById(fid);
        if (el) el.oninput = function () { prfPriceDirty = true; };
      });
      if (prfModelInp) prfModelInp.onblur = async function () {
        var mid = prfModelInp.value.trim();
        if (!mid) return;
        try {
          var pid = document.getElementById('prfProvider').value || '';
          var lk = await api('/model/pricing/lookup?model=' + encodeURIComponent(mid) + '&providerId=' + encodeURIComponent(pid));
          if (!lk || !lk.ok) return;
          if (!existing && lk.contextWindowTokens) {
            document.getElementById('prfCtx').value = String(lk.contextWindowTokens);
            document.getElementById('prfSum').value = String(Math.round(lk.contextWindowTokens * 0.75));
          }
          if (!prfPriceDirty && lk.pricing) {
            document.getElementById('prfPriceIn').value = String(lk.pricing.input);
            document.getElementById('prfPriceOut').value = String(lk.pricing.output);
            document.getElementById('prfPriceCR').value = lk.pricing.cacheRead != null ? String(lk.pricing.cacheRead) : '';
            document.getElementById('prfPriceCW').value = lk.pricing.cacheWrite != null ? String(lk.pricing.cacheWrite) : '';
            var bEl = document.getElementById('prfPriceSrcBadge');
            if (bEl) bEl.textContent = priceSourceLabel(lk.pricing.source);
          }
        } catch (e) { /* ignore */ }
      };
      document.getElementById('profileModalForm').onsubmit = async function (e) {
        e.preventDefault();
        var cfg = JSON.parse(JSON.stringify(state.modelResp.config));
        var ctxVal = parseTokenShorthand(document.getElementById('prfCtx').value) || 128000;
        var sumVal = parseTokenShorthand(document.getElementById('prfSum').value) || Math.round(ctxVal * 0.75);
        var liveEffPr = getCatalogModelEfforts(document.getElementById('prfProvider').value, document.getElementById('prfModel').value.trim());
        var profEffPr = (existing && existing.efforts) || (liveEffPr ? ['default'].concat(liveEffPr.filter(function (e) { return e !== 'default'; })) : ['default', 'low', 'medium', 'high']);
        // New profiles inherit the global compaction defaults; the stored threshold is only a fallback.
        var prfMode = (document.getElementById('prfMode') || {}).value || 'inherit';
        var nextItem = {
          id: existing ? existing.id : ('prof-' + Date.now().toString(36)),
          name: document.getElementById('prfName').value.trim(),
          providerId: document.getElementById('prfProvider').value,
          model: document.getElementById('prfModel').value.trim(),
          efforts: profEffPr,
          contextMode: prfMode,
          contextWindowTokens: ctxVal,
          summaryThresholdTokens: sumVal
        };
        var pInRaw = document.getElementById('prfPriceIn').value.trim();
        var pOutRaw = document.getElementById('prfPriceOut').value.trim();
        if (prfPriceDirty && pInRaw !== '' && pOutRaw !== '') {
          nextItem.pricing = { input: Number(pInRaw), output: Number(pOutRaw), currency: 'USD', source: 'custom' };
          var pCrRaw = document.getElementById('prfPriceCR').value.trim();
          var pCwRaw = document.getElementById('prfPriceCW').value.trim();
          if (pCrRaw !== '' && Number.isFinite(Number(pCrRaw))) nextItem.pricing.cacheRead = Number(pCrRaw);
          if (pCwRaw !== '' && Number.isFinite(Number(pCwRaw))) nextItem.pricing.cacheWrite = Number(pCwRaw);
        } else if (existing && existing.pricing && existing.pricing.source === 'custom' && pInRaw === '' && pOutRaw === '') {
          nextItem.pricing = null;
        }
        if (existing) {
          cfg.profiles = cfg.profiles.map(function (p) { return p.id === existing.id ? nextItem : p; });
        } else {
          cfg.profiles.push(nextItem);
        }
        try {
          state.modelResp = await api('/model', { method: 'PUT', body: JSON.stringify(cfg) });
          close();
          toast(existing ? t('模型档案已保存', 'Profile updated') : t('模型档案已添加', 'Profile added'), 'success');
          render();
        } catch (err) { toast(err.message, 'danger'); }
      };
    });
  }

  function openSyncedModelsModal(providerId, modelIds) {
    var allIds = (modelIds || []).slice(0, 300);
    var renderChips = function (query) {
      var q = String(query || '').trim().toLowerCase();
      var filtered = q ? allIds.filter(function (m) { return String(m).toLowerCase().indexOf(q) !== -1; }) : allIds;
      if (filtered.length === 0) {
        return '<div style="font-size:12.5px;color:var(--text-muted);padding:12px 0">' + esc(t('没有匹配的模型', 'No matching models')) + '</div>';
      }
      return filtered.map(function (m) {
        return '<button type="button" class="tool-chip" data-quick-add-model="' + esc(m) + '">+ ' + esc(m) + '</button>';
      }).join('');
    };
    var totalNote = (modelIds && modelIds.length > 300)
      ? t('显示前 300 / ' + modelIds.length + ' 个模型，支持关键词检索', 'Showing first 300 / ' + modelIds.length + ' models')
      : t('共 ' + allIds.length + ' 个模型，点击即可添加到档案', allIds.length + ' models synced. Click to add as profile.');
    var body =
      '<div class="field-group" style="margin-bottom:10px">' +
      '<input class="input" id="syncedModelsSearch" placeholder="' + esc(t('筛选模型 ID (例如 gpt-4o / claude / deepseek)...', 'Filter model ID...')) + '" />' +
      '<div style="font-size:11.5px;color:var(--text-muted);margin-top:4px">' + esc(totalNote) + '</div>' +
      '</div>' +
      '<div class="tool-chips" id="syncedModelsChips" style="max-height:360px;overflow-y:auto">' + renderChips('') + '</div>';

    openModal(t('已同步模型列表 (点击添加到档案)', 'Synced Models (click to add profile)'), body, function (close) {
      var bindAddButtons = function () {
        var btns = document.querySelectorAll('[data-quick-add-model]');
        for (var i = 0; i < btns.length; i++) {
          btns[i].onclick = async function () {
            var mid = this.getAttribute('data-quick-add-model');
            var cfg = JSON.parse(JSON.stringify(state.modelResp.config));
            var liveEffQ = getCatalogModelEfforts(providerId, mid);
            var profEffQ = liveEffQ ? ['default'].concat(liveEffQ.filter(function (e) { return e !== 'default'; })) : ['default', 'low', 'medium', 'high'];
            var syncedMapQ = state.syncedCatalogs || (state.modelResp && state.modelResp.syncedCatalogs) || {};
            var syncedModelsQ = (syncedMapQ[providerId] && syncedMapQ[providerId].models) || [];
            var syncedMetaQ = syncedModelsQ.find(function (m) { return m && m.id === mid; });
            var newProfQ = { id: 'prof-' + Date.now().toString(36), name: mid, providerId: providerId, model: mid, efforts: profEffQ };
            if (syncedMetaQ && syncedMetaQ.contextWindowTokens >= 1024) {
              newProfQ.contextWindowTokens = syncedMetaQ.contextWindowTokens;
            }
            cfg.profiles.push(newProfQ);
            try {
              state.modelResp = await api('/model', { method: 'PUT', body: JSON.stringify(cfg) });
              close();
              toast(t('已添加模型档案: ', 'Added profile: ') + mid, 'success');
              render();
            } catch (err) { toast(err.message, 'danger'); }
          };
        }
      };
      bindAddButtons();
      var searchIn = document.getElementById('syncedModelsSearch');
      if (searchIn) {
        var syncingComp = false;
        var applyFilter = function () {
          renderPartial('syncedModelsChips', renderChips(searchIn.value), bindAddButtons);
        };
        searchIn.addEventListener('compositionstart', function () { syncingComp = true; });
        searchIn.addEventListener('compositionend', function () { syncingComp = false; applyFilter(); });
        searchIn.oninput = function () { if (!syncingComp) applyFilter(); };
      }
    });
  }

`;
