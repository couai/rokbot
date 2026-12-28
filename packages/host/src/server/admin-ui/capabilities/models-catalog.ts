export const ADMIN_UI_CAP_MODELS_CATALOG_JS = `
  /* ========================== 2. MODELS & ROUTING PAGE ========================== */
  async function loadModels() {
    var tasks = [
      api('/model'),
      api('/models/presets').catch(function () { return { presets: [] }; }),
      api('/model/oauth/catalog').catch(function () { return { catalog: [], accounts: [] }; }),
      api('/model/oauth/quotas').catch(function () { return { cards: [] }; }),
      api('/media-config').catch(function () { return { config: {} }; }),
      api('/model/providers/catalog').catch(function () { return { subscriptions: [], commonProviders: [], installedPlugins: [], pluginMarketplace: [] }; }),
      api('/tenant-settings').catch(function () { return {}; }),
      api('/prompts').catch(function () { return { locale: 'en', prompts: [] }; })
    ];
    if (!state.bots || state.bots.length === 0) {
      tasks.push(api('/agents').catch(function () { return { agents: [] }; }));
    }
    var results = await Promise.all(tasks);
    state.modelResp = results[0];
    state.syncedCatalogs = (results[0] && results[0].syncedCatalogs) || {};
    state.modelPresets = results[1].presets || [];
    state.oauthCatalog = results[2].catalog || [];
    state.oauthAccounts = results[2].accounts || [];
    state.oauthQuotas = (results[3] && results[3].cards) || [];
    if (results[4] && results[4].config) {
      state.mediaConfig = results[4].config;
    }
    if (results[5]) {
      state.providerCatalog = results[5].commonProviders || [];
      state.subscriptionCatalog = results[5].subscriptions || [];
      state.installedProviderPlugins = results[5].installedPlugins || [];
      state.providerPluginMarketplace = results[5].pluginMarketplace || [];
      state.magpieInstalledPlugins = results[5].magpieInstalledPlugins || [];
      state.magpieMarketplace = results[5].magpieMarketplace || [];
    }
    state.tenantSettings = results[6] || state.tenantSettings || {};
    if (results[7]) {
      state.promptsResp = results[7];
    }
    if (results[8] && Array.isArray(results[8].agents)) {
      state.bots = results[8].agents;
    }
    if (state.routingLogOpen) {
      var logRes = await api('/model/routing-log').catch(function () { return { entries: [] }; });
      state.routingLog = logRes.entries || [];
    }
  }

  function resolveUiVendorGroup(model) {
    if (model && model.vendor) return model.vendor;
    var id = String((model && model.id) || '').replace(/^~/, '').toLowerCase();
    var slash = id.indexOf('/');
    if (slash <= 0) return t('其他', 'Other');
    var pfx = id.slice(0, slash);
    var map = {
      google: 'Google',
      'z-ai': '智谱',
      zhipu: '智谱',
      thudm: '智谱',
      anthropic: 'Anthropic',
      openai: 'OpenAI',
      deepseek: 'DeepSeek',
      'meta-llama': 'Meta',
      meta: 'Meta',
      qwen: 'Qwen',
      'x-ai': 'xAI',
      mistralai: 'Mistral',
      moonshotai: 'Moonshot',
      minimax: 'MiniMax',
      bytedance: '字节跳动',
      'bytedance-seed': '字节跳动',
      'black-forest-labs': 'FLUX',
      elevenlabs: 'ElevenLabs',
      resembleai: 'Resemble AI',
      tencent: '腾讯',
      sourceful: 'Sourceful',
      recraft: 'Recraft',
      inworld: 'Inworld'
    };
    return map[pfx] || t('其他', 'Other');
  }

  function isUiOpenRouterProvider(p) {
    var hay = (((p && p.id) || '') + ' ' + ((p && p.name) || '') + ' ' + ((p && p.baseUrl) || '')).toLowerCase();
    return hay.indexOf('openrouter.ai') !== -1 || hay.indexOf('openrouter') !== -1;
  }

  function isUiModelFree(m) {
    if (!m) return false;
    var low = String(m.id || '').toLowerCase();
    return Boolean(m.isFree || low.indexOf(':free') !== -1 || low.indexOf('-free') !== -1 || low === 'openrouter/free');
  }

  function getProviderMediaEnabledIds(p, mod, allModItems, curSec) {
    if (p && p.enabledMediaModels && Array.isArray(p.enabledMediaModels[mod])) {
      return p.enabledMediaModels[mod].slice();
    }
    if (isUiOpenRouterProvider(p)) {
      return (allModItems || []).map(function (m) { return m.id; });
    }
    if (curSec && curSec.enabled !== false && curSec.providerId === (p && p.id) && curSec.model) {
      var match = (allModItems || []).some(function (m) { return m.id === curSec.model; });
      if (match) return [curSec.model];
    }
    return [];
  }

  function isUiDecisionModelId(id) {
    var bare = String(id || '').trim().toLowerCase().replace(/^[^/]+\\//, '');
    return bare.indexOf('gemini-decision') === 0 ||
      bare.indexOf('-decision-') !== -1 ||
      /-decision$/.test(bare) ||
      bare.indexOf('omni-moderation') === 0 ||
      bare.indexOf('text-moderation') === 0 ||
      bare.indexOf('-moderation') !== -1 ||
      bare === 'jev-latest' ||
      bare.indexOf('jev-') === 0 ||
      bare.indexOf('llama-guard') !== -1 ||
      bare.indexOf('shieldgemma') !== -1 ||
      bare.indexOf('rerank') !== -1;
  }

  function cleanApiKeyInput(val) {
    return String(val || '').trim().replace(/^bearer\\s+/i, '').trim();
  }

  function isLikelyUrlAsApiKey(val) {
    return /^https?:\\/\\//i.test(cleanApiKeyInput(val));
  }

  function getProviderCatalogByModality(pid, cfg) {
    var providers = (cfg && cfg.providers) || [];
    var profiles = (cfg && cfg.profiles) || [];
    var syncedMap = state.syncedCatalogs || (state.modelResp && state.modelResp.syncedCatalogs) || {};
    var prov = providers.find(function (x) { return x.id === pid; }) || null;
    var provProfiles = profiles.filter(function (pr) { return pr.providerId === pid; });
    var catEntry = syncedMap[pid] || { models: [], syncedAtMs: 0, source: 'fallback' };
    var allCatModels = Array.isArray(catEntry.models) ? catEntry.models : [];

    var profKey = provProfiles.map(function (pr) { return pr.id + ':' + pr.model + ':' + (pr.contextWindowTokens || 0); }).join('|');
    var catLen = Array.isArray(state.providerCatalog) ? state.providerCatalog.length : 0;
    var provBaseKey = prov ? String(prov.baseUrl || '') : '';
    state._provCatCache = state._provCatCache || {};
    var cached = state._provCatCache[pid];
    if (
      cached &&
      cached.modelsRef === catEntry.models &&
      cached.modelsLen === allCatModels.length &&
      cached.profKey === profKey &&
      cached.catLen === catLen &&
      cached.provBaseKey === provBaseKey
    ) {
      return cached.result;
    }

    var nonChatCatIds = {};
    allCatModels.forEach(function (m) {
      if (m && m.modality && m.modality !== 'chat') nonChatCatIds[m.id] = true;
    });
    var chatModels = allCatModels.filter(function (m) { return (!m.modality || m.modality === 'chat') && !isUiDecisionModelId(m.id); });
    var seenChat = {};
    chatModels.forEach(function (m) { seenChat[m.id] = true; });
    var decisionModels = allCatModels.filter(function (m) { return m.modality === 'decision'; });
    var seenDecision = {};
    decisionModels.forEach(function (m) { seenDecision[m.id] = true; });

    if (prov && Array.isArray(state.providerCatalog)) {
      var provBaseLow = String(prov.baseUrl || '').replace(/\\/+$/, '').toLowerCase();
      var provHost = '';
      try { provHost = new URL(prov.baseUrl || '').hostname.toLowerCase(); } catch (e) {}
      var matchedPreset = state.providerCatalog.find(function (item) {
        if (!item) return false;
        if (prov.id === ('prov-' + item.id) || prov.id === item.id) return true;
        if (item.baseUrl && provBaseLow && item.baseUrl.replace(/\\/+$/, '').toLowerCase() === provBaseLow) return true;
        if (provHost && item.baseUrl) {
          try {
            var ih = new URL(item.baseUrl).hostname.toLowerCase();
            if (ih && ih !== 'your-relay.example.com' && ih !== 'your_resource.openai.azure.com' && ih === provHost) return true;
          } catch (e2) {}
        }
        return false;
      });
      if (matchedPreset && Array.isArray(matchedPreset.mediaModels)) {
        matchedPreset.mediaModels.forEach(function (mm) {
          if (mm && mm.modality === 'decision' && mm.id && !seenDecision[mm.id]) {
            seenDecision[mm.id] = true;
            decisionModels.push({
              id: mm.id,
              displayName: mm.displayName || mm.id,
              modality: 'decision',
              source: 'builtin'
            });
          }
        });
      }
    }

    provProfiles.forEach(function (pr) {
      if (isUiDecisionModelId(pr.model)) {
        if (!seenDecision[pr.model]) {
          seenDecision[pr.model] = true;
          decisionModels.push({
            id: pr.model,
            displayName: pr.model,
            modality: 'decision',
            family: pr.model.replace(/-\\d{8}$/, ''),
            source: 'manual'
          });
        }
        return;
      }
      if (!seenChat[pr.model] && !nonChatCatIds[pr.model]) {
        seenChat[pr.model] = true;
        chatModels.push({
          id: pr.model,
          displayName: pr.model,
          modality: 'chat',
          contextWindowTokens: pr.contextWindowTokens || 128000,
          efforts: pr.efforts || [],
          family: pr.model.replace(/-\\d{8}$/, ''),
          isFree: isUiModelFree({ id: pr.model }),
          source: 'manual'
        });
      }
    });

    var result = {
      prov: prov,
      provProfiles: provProfiles,
      catEntry: catEntry,
      chat: chatModels,
      decision: decisionModels,
      image: allCatModels.filter(function (m) { return m.modality === 'image'; }),
      video: allCatModels.filter(function (m) { return m.modality === 'video'; }),
      tts: allCatModels.filter(function (m) { return m.modality === 'tts'; }),
      stt: allCatModels.filter(function (m) { return m.modality === 'stt'; }),
      realtime: allCatModels.filter(function (m) { return m.modality === 'realtime'; })
    };
    state._provCatCache[pid] = {
      modelsRef: catEntry.models,
      modelsLen: allCatModels.length,
      profKey: profKey,
      catLen: catLen,
      provBaseKey: provBaseKey,
      result: result
    };
    return result;
  }

  function modalitySearchAliases(mod) {
    if (mod === 'decision') return 'decision guardrail moderation classifier rerank 决策 审核 路由 重排';
    if (mod === 'image') return 'image img 图像 图片 生图';
    if (mod === 'video') return 'video vid 视频 生成视频';
    if (mod === 'tts') return 'tts speech audio voice 语音 合成 朗读';
    if (mod === 'stt') return 'stt asr transcription audio voice 语音 识别 转写';
    if (mod === 'realtime') return 'realtime live audio voice 实时 语音';
    return 'chat text llm 对话 文字 语言';
  }

  function filterProviderModelsList(items, opts) {
    var list = (items || []).slice();
    var filter = (opts && opts.filter) || 'provider';
    var searchQ = String((opts && opts.searchQ) || '').trim().toLowerCase();
    var isSelectedFn = (opts && opts.isSelectedFn) || function () { return false; };
    var modHint = (opts && opts.modality) || 'chat';
    var modAlias = modalitySearchAliases(modHint);

    if (filter === 'selected') {
      list = list.filter(function (m) { return Boolean(isSelectedFn(m)); });
    } else if (filter === 'latest') {
      var famSeen = {};
      list = list.filter(function (m) {
        var fam = m.family || m.id;
        if (famSeen[fam]) return false;
        famSeen[fam] = true;
        return true;
      });
    } else if (filter === 'free') {
      list = list.filter(isUiModelFree);
    }
    if (searchQ) {
      list = list.filter(function (m) {
        var hay = (
          String(m.displayName || '') + ' ' +
          String(m.id || '') + ' ' +
          String(m.vendor || '') + ' ' +
          modAlias
        ).toLowerCase();
        return hay.indexOf(searchQ) !== -1;
      });
    }
    return list;
  }

  function parsePerModelTokenSpec(raw) {
    var out = { defaultVal: 0, perModel: {} };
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
        if (dv > 0) out.defaultVal = dv;
      }
    }
    return out;
  }

  function formatPerModelTokenSpec(defVal, perMap) {
    var parts = [];
    if (defVal > 0) {
      parts.push(defVal >= 1000000 && defVal % 1000000 === 0 ? ((defVal / 1000000) + 'm') : (defVal >= 1024 && defVal % 1024 === 0 ? (Math.round(defVal / 1024) + 'k') : String(defVal)));
    }
    if (perMap && typeof perMap === 'object') {
      Object.keys(perMap).forEach(function (k) {
        var v = Number(perMap[k]);
        if (v > 0) {
          parts.push(k + '=' + (v >= 1000000 && v % 1000000 === 0 ? ((v / 1000000) + 'm') : (v >= 1024 && v % 1024 === 0 ? (Math.round(v / 1024) + 'k') : String(v))));
        }
      });
    }
    return parts.join(', ');
  }

  function parsePerModelIntSpec(raw) {
    var out = { defaultVal: 0, perModel: {} };
    var parts = String(raw || '').split(/[,;\\n]+/);
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i].trim();
      if (!p) continue;
      var eq = p.indexOf('=');
      if (eq > 0) {
        var mk = p.slice(0, eq).trim();
        var mv = Math.round(Number(p.slice(eq + 1).trim()));
        if (mk && mv > 0) out.perModel[mk] = mv;
      } else {
        var dv = Math.round(Number(p));
        if (dv > 0) out.defaultVal = dv;
      }
    }
    return out;
  }

  function formatPerModelIntSpec(defVal, perMap) {
    var parts = [];
    if (defVal > 0) parts.push(String(defVal));
    if (perMap && typeof perMap === 'object') {
      Object.keys(perMap).forEach(function (k) {
        var v = Math.round(Number(perMap[k]));
        if (v > 0) parts.push(k + '=' + v);
      });
    }
    return parts.join(', ');
  }

  function renderProviderProfileRowHtml(pr, profiles, defRoute) {
    var isDefault = defRoute && defRoute.profileId === pr.id;
    var testRes = state.profileTestResults[pr.id];
    var testBadge = '';
    if (testRes) {
      testBadge = testRes.ok
        ? '<span class="badge badge-success">' + esc(String(testRes.latencyMs || 0)) + 'ms</span>'
        : '<span class="badge badge-danger">' + esc(t('失败', 'Failed')) + '</span>';
    }
    var ctxK = fmtShortCtx(pr.contextWindowTokens || 128000);
    return (
      '<div class="model-profile-row' + (isDefault ? ' is-default' : '') + '">' +
      '<div class="row" style="gap:10px;min-width:0;flex:1;cursor:pointer" data-default-profile="' + esc(pr.id) + '">' +
      '<span class="model-radio' + (isDefault ? ' checked' : '') + '"></span>' +
      '<div style="min-width:0;flex:1">' +
      '<div class="row" style="gap:6px"><strong>' + esc(pr.name) + '</strong><span class="badge mono">' + esc(pr.model) + '</span><span class="badge">' + ctxK + '</span>' + testBadge + '</div>' +
      (testRes && !testRes.ok ? '<div style="font-size:11.5px;color:var(--danger);margin-top:2px">' + esc(testRes.error || 'Error') + '</div>' : '') +
      '</div>' +
      '</div>' +
      '<div class="row" style="gap:6px">' +
      '<button type="button" class="btn btn-secondary btn-sm" data-test-profile="' + esc(pr.id) + '">' + esc(t('测试', 'Test')) + '</button>' +
      '<button type="button" class="btn btn-ghost btn-sm" data-edit-profile="' + esc(pr.id) + '">' + esc(t('编辑', 'Edit')) + '</button>' +
      (profiles.length > 1 ? '<button type="button" class="btn btn-danger btn-sm" data-del-profile="' + esc(pr.id) + '">' + esc(t('删除', 'Delete')) + '</button>' : '') +
      '</div>' +
      '</div>'
    );
  }

  function renderProviderAccountsInnerHtml(p, cfg) {
    var oauthAccounts = state.oauthAccounts || [];
    var oauthQuotas = state.oauthQuotas || [];
    var addKeyOpenMap = state.providerAddKeyOpen || {};
    var editKeyMap = state.providerEditKeyId || {};
    var creditsMap = state.providerCredits || {};
    var isOR = isUiOpenRouterProvider(p);
    var isDemo = p.baseUrl === 'demo://local';
    var isOAuth = p.authType === 'oauth';
    var linkedAccts = isOAuth ? oauthAccounts.filter(function (a) { return a.providerId === p.id; }) : [];

    if (isOAuth && p.oauthProviderId) {
      var acctRowsHtml = linkedAccts.map(function (acc) {
        var qCard = oauthQuotas.find(function (c) { return c.accountId === acc.id; }) || null;
        var primaryW = qCard && qCard.windows && qCard.windows.length > 0
          ? qCard.windows.slice().sort(function (a, b) { return (b.spanSec || 0) - (a.spanSec || 0); })[0]
          : null;
        var inlineBarHtml = '';
        if (primaryW && !primaryW.unlimited) {
          var uPct = Math.max(0, Math.min(100, Number(primaryW.usedPercent || 0)));
          var fCls = 'mq-bar-fill' + (uPct >= 95 ? ' crit' : (uPct >= 80 ? ' warn' : ''));
          var tick = typeof primaryW.elapsedPercent === 'number'
            ? '<span class="mq-pace-tick" style="left:' + Math.max(1, Math.min(99, primaryW.elapsedPercent)) + '%"></span>'
            : '';
          inlineBarHtml =
            '<div class="mq-inline-bar">' +
            '<span>' + esc(t(primaryW.labelZh || primaryW.name, primaryW.name)) + '</span>' +
            '<div class="mq-bar-track"><div class="' + fCls + '" style="width:' + uPct + '%"></div>' + tick + '</div>' +
            '<span><strong>' + esc(t('已用 ', 'Used ') + Math.round(uPct) + '%') + '</strong>' + (primaryW.resetsAtMs ? (' · ' + esc(fmtResetDate(primaryW.resetsAtMs).split(' · ')[1] || '')) : '') + '</span>' +
            '</div>';
        }
        var isAct = acc.isActive !== false && p.oauthAccountId === acc.id;
        return (
          '<div class="mq-acct-row">' +
          '<div class="row" style="gap:10px;align-items:flex-start;min-width:0;flex:1;flex-wrap:nowrap">' +
          '<button type="button" class="mq-acct-check' + (isAct ? ' active' : '') + '" data-oauth-activate="' + esc(acc.id) + '" title="' + esc(t('设为当前使用账号', 'Set active account')) + '">&#10003;</button>' +
          '<div style="min-width:0;flex:1">' +
          '<div class="row" style="gap:7px;flex-wrap:wrap">' +
          '<strong style="font-size:13px">' + esc(acc.accountLabel) + '</strong>' +
          (acc.planType ? '<span class="badge">' + esc(acc.planType) + '</span>' : '') +
          '<button type="button" class="mq-icon-btn" style="width:24px;height:24px" data-oauth-refresh="' + esc(acc.id) + '" title="' + esc(t('刷新令牌', 'Refresh token')) + '">' + REFRESH_SVG + '</button>' +
          '</div>' +
          inlineBarHtml +
          '</div>' +
          '</div>' +
          '<div class="row" style="gap:6px;flex-shrink:0">' +
          (isAct
            ? '<span class="badge badge-success">' + esc(t('使用中', 'Active')) + '</span>'
            : '<button type="button" class="btn btn-secondary btn-xs" data-oauth-activate="' + esc(acc.id) + '">' + esc(t('切换', 'Use')) + '</button>') +
          '<button type="button" class="btn btn-ghost btn-xs" style="color:var(--danger)" data-oauth-disconnect="' + esc(acc.id) + '">' + esc(t('移除', 'Remove')) + '</button>' +
          '</div>' +
          '</div>'
        );
      }).join('');

      var cleanName = cleanOAuthDisplayName(p.name, p.oauthProviderId);
      return (
        acctRowsHtml +
        '<button type="button" class="mq-acct-action" data-oauth-start="' + esc(p.oauthProviderId) + '"><span>&#65291;</span><span>' + esc(t('添加另一个 ' + cleanName + ' 账号', 'Add another ' + cleanName + ' account')) + '</span></button>' +
        '<button type="button" class="mq-acct-action" data-oauth-import-for="' + esc(p.id) + '"><span>&#65291;</span><span>' + esc(t('从文件导入账号...', 'Import account from JSON...')) + '</span></button>' +
        '<button type="button" class="mq-acct-action" data-oauth-remote="' + esc(p.oauthProviderId) + '"><span>&#65291;</span><span>' + esc(t('在另一台电脑上登录...', 'Sign in on another computer...')) + '</span></button>' +
        (linkedAccts[0] ? '<button type="button" class="mq-acct-action" data-oauth-export="' + esc(linkedAccts[0].id) + '"><span>&#8593;</span><span>' + esc(t('导出账号到文件...', 'Export account to JSON...')) + '</span></button>' : '')
      );
    }

    if (isDemo) return '';

    var keyList = (Array.isArray(p.apiKeys) && p.apiKeys.length > 0)
      ? p.apiKeys
      : (p.hasApiKey
          ? [{ id: 'key-primary', keyPreview: p.keyPreview || '****', hasApiKey: true, protocol: 'any', active: true }]
          : []);
    var activeKeyIdx = keyList.findIndex(function (x) { return x && x.active === true; });
    if (activeKeyIdx < 0 && keyList.length > 0) activeKeyIdx = 0;

    var credInfo = creditsMap[p.id] || null;
    var credPillHtml = credInfo
      ? (credInfo.loading
          ? '<span class="badge">' + esc(t('查询中...', 'Checking...')) + '</span>'
          : (credInfo.ok
              ? '<span class="mq-credits-pill">' + esc(t('剩余 $', 'Left $') + Number(credInfo.remainingCredits || 0).toFixed(2) + t(' · 已用 $', ' · Used $') + Number(credInfo.totalUsage || 0).toFixed(2)) + '</span>'
              : '<span class="badge badge-danger" title="' + esc(credInfo.error || '') + '">' + esc(t('查询失败', 'Error')) + '</span>'))
      : '';
    var editingKeyId = editKeyMap[p.id] || '';

    var keyRowsHtml = keyList.map(function (ke, kIdx) {
      var isActKey = kIdx === activeKeyIdx;
      var concTxt = ke.concurrencyLimit > 0 ? (t('并发 ', 'Conc ') + ke.concurrencyLimit) : t('并发不限', 'Unlimited conc');
      var spendTxt = ke.spendLimitUsd > 0 ? (t('上限 $', 'Limit $') + ke.spendLimitUsd) : t('无消费上限', 'No spend cap');
      var protoVal = ke.protocol || 'any';
      var previewText = ke.keyPreview || (ke.hasApiKey ? '****' : t('未设置', 'Unset'));
      var looksLikeUrl = /^https?(?:\\.\\.\\.|[:\\/])/i.test(previewText);
      var isEditingThis = editingKeyId === ke.id;
      var editInputId = 'editApiKeyVal_' + p.id + '_' + ke.id;

      var warnHtml = looksLikeUrl
        ? '<div class="mq-key-warn-row">' + esc(t('当前存储的值疑似网址而非 API Key，请点击编辑图标替换为有效密钥（例如 sk-or-v1-...）。', 'Stored value looks like a URL instead of an API key. Click edit to replace it.')) + '</div>'
        : '';
      var credErrHtml = (isOR && isActKey && credInfo && !credInfo.loading && !credInfo.ok && credInfo.error)
        ? '<div class="mq-key-err-row">' + esc(t('余额查询失败：', 'Credits check failed: ') + String(credInfo.error).slice(0, 160)) + '</div>'
        : '';
      var editFormHtml = isEditingThis
        ? '<div class="mq-key-inline-form">' +
          '<div class="row" style="gap:7px;flex-wrap:wrap;align-items:center">' +
          '<input class="input mono" id="' + esc(editInputId) + '" name="rokbot_edit_key_' + esc(p.id) + '_' + esc(ke.id) + '" type="password" autocomplete="new-password" style="flex:1;min-width:190px;height:30px;font-size:12px" placeholder="' + esc(t('粘贴新 API Key（如 sk-or-v1-...），留空保持原密钥', 'Paste new API key, leave blank to keep')) + '" />' +
          '<button type="button" class="btn btn-ghost btn-xs" data-toggle-secret-vis="' + esc(editInputId) + '">' + esc(t('显示', 'Show')) + '</button>' +
          '<input class="input" id="editApiKeyLabel_' + esc(p.id) + '_' + esc(ke.id) + '" style="width:110px;height:30px;font-size:12px" value="' + esc(ke.label || '') + '" placeholder="' + esc(t('备注（可选）', 'Label')) + '" />' +
          '<select class="select" id="editApiKeyProto_' + esc(p.id) + '_' + esc(ke.id) + '" style="width:112px;height:30px;font-size:11.5px">' +
          [['any', t('任意协议', 'Any')], ['openai', 'OpenAI'], ['anthropic', 'Anthropic'], ['openai-responses', 'Responses']].map(function (opt) {
            return '<option value="' + opt[0] + '"' + (protoVal === opt[0] ? ' selected' : '') + '>' + esc(opt[1]) + '</option>';
          }).join('') +
          '</select>' +
          '</div>' +
          '<div class="row" style="gap:7px;flex-wrap:wrap;justify-content:space-between">' +
          '<div class="row" style="gap:7px">' +
          '<input class="input" id="editApiKeyConc_' + esc(p.id) + '_' + esc(ke.id) + '" type="number" min="0" style="width:115px;height:28px;font-size:11.5px" value="' + esc(ke.concurrencyLimit > 0 ? String(ke.concurrencyLimit) : '') + '" placeholder="' + esc(t('并发限制(0不限)', 'Conc (0=unlim)')) + '" />' +
          '<input class="input" id="editApiKeySpend_' + esc(p.id) + '_' + esc(ke.id) + '" type="number" min="0" step="0.5" style="width:120px;height:28px;font-size:11.5px" value="' + esc(ke.spendLimitUsd > 0 ? String(ke.spendLimitUsd) : '') + '" placeholder="' + esc(t('消费上限($)', 'Spend cap ($)')) + '" />' +
          '</div>' +
          '<div class="row" style="gap:6px">' +
          '<button type="button" class="btn btn-secondary btn-xs" data-cancel-edit-key="' + esc(p.id) + '">' + esc(t('取消', 'Cancel')) + '</button>' +
          '<button type="button" class="btn btn-xs" data-submit-edit-key="' + esc(p.id) + '" data-key-id="' + esc(ke.id) + '">' + esc(t('保存密钥', 'Save Key')) + '</button>' +
          '</div></div></div>'
        : '';

      return (
        '<div class="mq-key-row">' +
        '<button type="button" class="mq-acct-check' + (isActKey ? ' active' : '') + '" data-key-activate="' + esc(p.id) + '" data-key-id="' + esc(ke.id) + '" title="' + esc(t('设为当前使用密钥', 'Use this key')) + '">&#10003;</button>' +
        '<strong class="mono" style="font-size:12.5px' + (looksLikeUrl ? ';color:var(--danger)' : '') + '">' + esc(previewText) + '</strong>' +
        (looksLikeUrl ? '<span class="badge badge-danger">' + esc(t('疑似误填网址，请点击编辑填入 API Key', 'Looks like URL — edit key')) + '</span>' : '') +
        (ke.label ? '<span class="badge">' + esc(ke.label) + '</span>' : '') +
        '<button type="button" class="mq-icon-btn" style="width:22px;height:22px" data-key-copy="' + esc(ke.keyPreview || '') + '" title="' + esc(t('复制掩码标识', 'Copy mask')) + '">&#128203;</button>' +
        '<button type="button" class="mq-icon-btn" style="width:22px;height:22px" data-edit-key-inline="' + esc(p.id) + '" data-key-id="' + esc(ke.id) + '" title="' + esc(t('编辑密钥', 'Edit key')) + '">&#9998;</button>' +
        '<select class="select mq-key-proto-select" data-select-compact="1" data-key-protocol="' + esc(p.id) + '" data-key-id="' + esc(ke.id) + '">' +
        [['any', t('任意协议', 'Any protocol')], ['openai', 'OpenAI'], ['anthropic', 'Anthropic'], ['openai-responses', 'Responses']].map(function (opt) {
          return '<option value="' + opt[0] + '"' + (protoVal === opt[0] ? ' selected' : '') + '>' + esc(opt[1]) + '</option>';
        }).join('') +
        '</select>' +
        '<span class="mq-key-meta-tag">' + esc(concTxt) + '</span>' +
        '<span class="mq-key-meta-tag">' + esc(spendTxt) + '</span>' +
        '<span class="spacer"></span>' +
        (isOR && isActKey ? credPillHtml : '') +
        (isOR && isActKey ? '<button type="button" class="btn btn-secondary btn-xs" data-check-or-credits="' + esc(p.id) + '" data-key-id="' + esc(ke.id) + '">' + esc(t('查询余额', 'Credits')) + '</button>' : '') +
        (isActKey ? '<span class="badge badge-success">' + esc(t('使用中', 'Active')) + '</span>' : '<button type="button" class="btn btn-secondary btn-xs" data-key-activate="' + esc(p.id) + '" data-key-id="' + esc(ke.id) + '">' + esc(t('切换', 'Use')) + '</button>') +
        (keyList.length > 1 ? '<button type="button" class="btn btn-ghost btn-xs" style="color:var(--danger)" data-key-del="' + esc(p.id) + '" data-key-id="' + esc(ke.id) + '">&times;</button>' : '') +
        '</div>' +
        warnHtml +
        credErrHtml +
        editFormHtml
      );
    }).join('');

    var isAddKeyOpen = Boolean(addKeyOpenMap[p.id]);
    var addKeyInputId = 'newApiKeyVal_' + p.id;
    var addKeyFormHtml = isAddKeyOpen
      ? '<div class="mq-key-inline-form">' +
        '<div class="row" style="gap:7px;flex-wrap:wrap;align-items:center">' +
        '<input class="input mono" id="' + esc(addKeyInputId) + '" name="rokbot_add_key_' + esc(p.id) + '" type="password" autocomplete="new-password" style="flex:1;min-width:180px;height:30px;font-size:12px" placeholder="sk-or-v1-..." />' +
        '<button type="button" class="btn btn-ghost btn-xs" data-toggle-secret-vis="' + esc(addKeyInputId) + '">' + esc(t('显示', 'Show')) + '</button>' +
        '<input class="input" id="newApiKeyLabel_' + esc(p.id) + '" style="width:110px;height:30px;font-size:12px" placeholder="' + esc(t('备注（可选）', 'Label')) + '" />' +
        '<select class="select" id="newApiKeyProto_' + esc(p.id) + '" style="width:108px;height:30px;font-size:11.5px">' +
        '<option value="any">' + esc(t('任意协议', 'Any')) + '</option><option value="openai">OpenAI</option><option value="anthropic">Anthropic</option><option value="openai-responses">Responses</option></select>' +
        '</div>' +
        '<div class="row" style="gap:7px;flex-wrap:wrap;justify-content:space-between">' +
        '<div class="row" style="gap:7px">' +
        '<input class="input" id="newApiKeyConc_' + esc(p.id) + '" type="number" min="0" style="width:110px;height:28px;font-size:11.5px" placeholder="' + esc(t('并发限制(0不限)', 'Conc (0=unlim)')) + '" />' +
        '<input class="input" id="newApiKeySpend_' + esc(p.id) + '" type="number" min="0" step="0.5" style="width:120px;height:28px;font-size:11.5px" placeholder="' + esc(t('消费上限($)', 'Spend cap ($)')) + '" />' +
        '</div>' +
        '<div class="row" style="gap:6px">' +
        '<button type="button" class="btn btn-secondary btn-xs" data-toggle-add-key="' + esc(p.id) + '">' + esc(t('取消', 'Cancel')) + '</button>' +
        '<button type="button" class="btn btn-xs" data-submit-add-key="' + esc(p.id) + '">' + esc(t('添加密钥', 'Add Key')) + '</button>' +
        '</div></div></div>'
      : '';

    return (
      (keyRowsHtml || '<div class="mq-key-row" style="color:var(--text-muted);font-size:12px">' + esc(t('尚未添加 API 密钥，点击下方添加。', 'No API key added yet. Click below to add one.')) + '</div>') +
      addKeyFormHtml +
      '<button type="button" class="mq-acct-action" data-toggle-add-key="' + esc(p.id) + '"><span>&#65291;</span><span>' + esc(t('添加另一个密钥', 'Add another API key')) + '</span></button>'
    );
  }

`;
